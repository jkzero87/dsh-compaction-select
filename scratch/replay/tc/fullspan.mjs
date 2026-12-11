// Replay one live compaction on Basalt :8094: warm with the session's last routed request (as live), then run the
// plugin's summarizer with attempt 1 = 0.1.3 (span, effort off) or full-span (whole conversation, session effort).
// Records Basalt's own engine-log lines for every request. Usage: node fullspan.mjs <log.jsonl> <spanStartSeq> <013|full-span> <out.json>
// The API key is read from /home/jkzero/.config/llama/api_key and never printed or logged.
import fs from "node:fs";
import path from "node:path";
import { foldSurface, foldRequestHeader, deriveEventMessage, SessionSeq } from "@deepseek-ai/dsh-session";
import { PiAiAdapter, resolveProfiles } from "../pi/index.mjs";
const [, , logPath, seqArg, arm, outPath] = process.argv;
const ENGINE = "/home/jkzero/.cache/basalt/c574944cd5f5af22/engine.log";
const branch = await import("./plugin-branch.mjs");
const mod = arm === "013" ? await import("./plugin-013.mjs") : branch;
const key = fs.readFileSync("/home/jkzero/.config/llama/api_key", "utf8").trim();
const P = "basalt-qwen4", M = "qwen4-35b-a3b-nvfp4";

// --- session state at compaction start, and the last routed request before it ---
const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const events = lines.slice(1);
const summary = events.find((e) => e.type === "compaction/summary" && e.data.shadowedSeqs[0] === Number(seqArg));
const start = events.find((e) => e.type === "compaction/start" && e.data.compactionId === summary.data.compactionId);
const sessionAt = (cut) => {
	const prefix = events.slice(0, cut);
	const fold = foldSurface(prefix, []);
	return { prefix, fold, session: { requestHeader: () => foldRequestHeader(prefix), surface: { nodes: fold.nodes }, eventAt: (s) => events[s], deriveEventMessage: (ev) => deriveEventMessage(ev, fold.projectedMessages) } };
};
const atStart = sessionAt(start.seq);
// Built with the branch's builder (it also carries fullMessages and the session effort); 0.1.3 reads only tools/messages.
const input = { ...branch.buildSummarizationInput(atStart.session, summary.data.shadowedSeqs.map((s) => SessionSeq(s))), maxTokens: summary.data.maxTokens, spanStartSeq: Number(seqArg) };
const lastReply = events.slice(0, start.seq).findLast((e) => e.type === "assistant/message");
const atLast = sessionAt(lastReply.seq);
const header = foldRequestHeader(atLast.prefix);
const lastRequest = { messages: atLast.fold.nodes.map((s) => deriveEventMessage(events[s], atLast.fold.projectedMessages)).filter((m) => m !== null), tools: header.tools, reasoningEffort: header.config.reasoningEffort, maxTokens: header.config.maxTokens };

// --- adapter, with an observer for usage and reasoning (the stream passes through untouched) ---
const profiles = resolveProfiles({ [P]: { displayName: P, apiKeyEnv: "LLAMACPP_LOCAL_API_KEY", api: "openai-completions", baseURL: "http://127.0.0.1:8094/v1", streamIdleTimeoutMs: 900000, reasoning: "high", compat: { supportsReasoningEffort: true },
	models: [{ id: M, name: M, contextWindow: 131072, maxTokens: 23552, input: ["text", "image"], reasoningEfforts: { off: "off", low: "low", high: "high", xhigh: "xhigh" } }] } }, "deferred");
const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => key, auth: { credentials: { get: async () => undefined, set: async () => {}, delete: async () => {}, list: async () => [] }, authContext: {} } });
const http = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
	if (!String(url).includes("/chat/completions")) return realFetch(url, init);
	const body = JSON.parse(init.body);
	const rec = { messages: body.messages.length, tools: body.tools?.length ?? 0, effort: body.reasoning_effort ?? null, usage: null, reasoningChars: 0, textChars: 0, finish: null, t0: performance.now() };
	http.push(rec);
	const res = await realFetch(url, init);
	if (!res.ok || !res.body) return res;
	let buf = ""; const dec = new TextDecoder();
	const observe = new TransformStream({ transform(chunk, ctl) {
		buf += dec.decode(chunk, { stream: true });
		let i;
		while ((i = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
			if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
			try {
				const j = JSON.parse(line.slice(5));
				if (j.usage) rec.usage = j.usage;
				for (const c of j.choices ?? []) {
					rec.reasoningChars += (c.delta?.reasoning_content ?? c.delta?.reasoning ?? "").length;
					rec.textChars += (c.delta?.content ?? "").length;
					if (c.finish_reason) rec.finish = c.finish_reason;
				}
			} catch {}
		}
		ctl.enqueue(chunk);
	}, flush() { rec.wallMs = Math.round(performance.now() - rec.t0); } });
	return new Response(res.body.pipeThrough(observe), { status: res.status, statusText: res.statusText, headers: res.headers });
};
const engineSize = () => fs.statSync(ENGINE).size;
const engineLinesSince = (offset) => {
	const fd = fs.openSync(ENGINE, "r"); const size = fs.fstatSync(fd).size; const b = Buffer.alloc(size - offset); fs.readSync(fd, b, 0, b.length, offset); fs.closeSync(fd);
	const re = /^(\S+ \S+) basalt serve: prompt (\d+) tokens = (\d+) reused \+ (\d+) read in (\d+) ms .*?, (\d+) generated in (\d+) ms/;
	return b.toString("utf8").split("\n").map((l) => l.match(re)).filter(Boolean).map((m) => ({ at: m[1], prompt: +m[2], reused: +m[3], read: +m[4], prefillMs: +m[5], generated: +m[6], genMs: +m[7] }));
};

// --- warm: the last routed request exactly as live (1 output token: the slot keeps its end-of-prompt checkpoint) ---
const offset = engineSize();
const tw = performance.now();
for await (const _ of adapter.stream({ provider: P, model: M, ...lastRequest, tools: [...lastRequest.tools], maxTokens: 1 })) {}
const warmMs = Math.round(performance.now() - tw);

// --- the plugin's summarizer: 0.1.3 as installed, or the branch with 3a + full-span ---
const logs = [];
const logger = Object.fromEntries(["debug", "info", "warn", "error"].map((l) => [l, (m) => logs.push(`${l}: ${m}`)]));
const caseName = `${path.basename(logPath, ".jsonl").slice(8, 16)}-${seqArg}`;
process.env.DSH_COMPACT_REJECTS_DIR = path.resolve("rejects-fullspan", `${caseName}.${arm}`);
const ctx = { llm: { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "off" }] } }), stream: (o) => adapter.stream({ ...o, provider: P, model: M }) }, logger };
const config = mod.resolveConfig({ summarizationProvider: P, summarizationModel: M, maxTokens: input.maxTokens ?? 8192, ...(arm === "013" ? {} : { toolCallRetry: "no-tools", firstAttempt: "full-span" }) });
const agent = { session: { id: lines[0].id, requestHeader: () => undefined }, options: {} };
const t0 = performance.now();
let result, error;
try { result = await mod.summarizeWithLlm(ctx, config, input, agent, undefined); } catch (e) { error = { message: e.message, code: e.code }; }
const totalMs = Math.round(performance.now() - t0);
await new Promise((r) => setTimeout(r, 1500)); // let the engine log flush its last line
const engine = engineLinesSince(offset);
const text = result?.summary?.filter?.((b) => b.type === "text").map((b) => b.text).join("") ?? "";
const SECTIONS = ["## Files and Code", "## Errors and Fixes", "## Current Work", "## Next Step", "## Critical Context"];
const sectionsPresent = SECTIONS.filter((h) => text.split("\n").some((l) => l.trim().startsWith(h))).length;
const out = { case: caseName, arm, pass: result !== undefined && result.mechanical !== true && error === undefined, mechanical: result?.mechanical === true, error: error ?? null, totalMs, warmMs,
	rejections: result?.diagnostics?.rejections ?? null, attempts: result?.diagnostics?.attempts ?? null, sectionsPresent,
	lastRequest: { messages: lastRequest.messages.length, effort: lastRequest.reasoningEffort, livePromptTokensExpected: null }, spanMessages: input.messages.length, fullMessages: input.fullMessages.length,
	engine, http: http.map(({ t0: _, ...r }) => r), text, logs };
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(out, null, 1));
const a1 = engine[1] ?? {};
console.log(`${caseName} ${arm} warm=${engine[0]?.prompt}/${engine[0]?.reused} | attempt1 prompt=${a1.prompt} reused=${a1.reused} prefill=${a1.prefillMs}ms gen=${a1.generated} reasoningChars=${http[1]?.reasoningChars} | attempts=${out.attempts} rej=${JSON.stringify(out.rejections)} pass=${out.pass} sec=${sectionsPresent} total=${(totalMs / 1000).toFixed(1)}s`);
