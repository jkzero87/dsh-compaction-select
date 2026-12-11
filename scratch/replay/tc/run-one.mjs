// Run the plugin's own summarizeWithLlm for one compaction input against Basalt :8094 and record every attempt.
// Usage: node run-one.mjs <input.json> <013|no-tools|same-tools> <out.json>
// The API key is read from /home/jkzero/.config/llama/api_key and never printed or logged.
import fs from "node:fs";
import path from "node:path";
import { PiAiAdapter, resolveProfiles } from "../pi/index.mjs";
const [, , inputPath, arm, outPath] = process.argv;
const mod = await import(arm === "013" ? "./plugin-013.mjs" : "./plugin-branch.mjs");
const { meta, input } = JSON.parse(fs.readFileSync(inputPath, "utf8"));
const key = fs.readFileSync("/home/jkzero/.config/llama/api_key", "utf8").trim();
const PROVIDER = "basalt-qwen4", MODEL = "qwen4-35b-a3b-nvfp4";
const providers = { [PROVIDER]: { displayName: PROVIDER, apiKeyEnv: "LLAMACPP_LOCAL_API_KEY", api: "openai-completions", baseURL: "http://127.0.0.1:8094/v1", streamIdleTimeoutMs: 900000, reasoning: "high", compat: { supportsReasoningEffort: true },
	models: [{ id: MODEL, name: "Qwen4 35B-A3B NVFP4 · Basalt 128K", contextWindow: 131072, maxTokens: 23552, input: ["text", "image"], reasoningEfforts: { off: "off", low: "low", high: "high", xhigh: "xhigh" } }] } };
const profiles = resolveProfiles(providers, "deferred");
const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => key, auth: { credentials: { get: async () => undefined, set: async () => {}, delete: async () => {}, list: async () => [] }, authContext: {} } });

// Observe each HTTP request: ask llama.cpp for prompt_progress (cached-token count arrives before any output, so
// a cut attempt still reports it) and read usage. The stream passes through untouched; cancelling it cancels the request.
let current;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
	if (!String(url).includes("/chat/completions")) return realFetch(url, init);
	const body = JSON.parse(init.body);
	body.return_progress = true;
	current.http = { tools: body.tools?.length ?? 0, toolChoice: body.tool_choice ?? null, cache: null, total: null, usage: null, timings: null, finish: null, toolCallDeltas: 0 };
	const rec = current.http;
	const res = await realFetch(url, { ...init, body: JSON.stringify(body) });
	if (!res.ok || !res.body) return res;
	let buf = "";
	const dec = new TextDecoder();
	const observe = new TransformStream({ transform(chunk, ctl) {
		buf += dec.decode(chunk, { stream: true });
		let i;
		while ((i = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
			if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
			try {
				const j = JSON.parse(line.slice(5));
				if (j.prompt_progress) { rec.cache = j.prompt_progress.cache; rec.total = j.prompt_progress.total; }
				if (j.usage) rec.usage = j.usage;
				if (j.timings) rec.timings = j.timings;
				for (const c of j.choices ?? []) { if (c.delta?.tool_calls) rec.toolCallDeltas += 1; if (c.finish_reason) rec.finish = c.finish_reason; }
			} catch {}
		}
		ctl.enqueue(chunk);
	} });
	return new Response(res.body.pipeThrough(observe), { status: res.status, statusText: res.statusText, headers: res.headers });
};

const attempts = [];
const llm = {
	resolveModelInfo: async () => ({ reasoning: { efforts: meta.recordedEffort === "off" ? [{ id: "off" }] : [] } }),
	async *stream(options) {
		const a = { n: attempts.length + 1, tools: options.tools?.length ?? 0, lastMessageTail: JSON.stringify(options.messages.at(-1).content).slice(-160), t0: performance.now(), chunks: 0, completed: false };
		attempts.push(a);
		current = a;
		try {
			for await (const chunk of adapter.stream({ ...options, provider: PROVIDER, model: MODEL })) { a.chunks += 1; yield chunk; }
			a.completed = true;
		} finally {
			a.wallMs = Math.round(performance.now() - a.t0);
			delete a.t0;
		}
	},
};
const logs = [];
const logger = Object.fromEntries(["debug", "info", "warn", "error"].map((l) => [l, (m) => logs.push(`${l}: ${m}`)]));
const caseName = path.basename(inputPath, ".json");
process.env.DSH_COMPACT_REJECTS_DIR = path.resolve("rejects", `${caseName}.${arm}`);
const ctx = { llm, logger };
const config = mod.resolveConfig({ summarizationProvider: PROVIDER, summarizationModel: MODEL, maxTokens: meta.maxTokens ?? 8192, ...(arm === "013" ? {} : { toolCallRetry: arm }) });
const agent = { session: { id: meta.sessionId, requestHeader: () => undefined }, options: {} };

// Warm-up: the live attempt 1 is a cached prefix of the conversation's last turn. Prefill the attempt-1 request
// (1 output token) so every arm starts from the same warm cache; not timed.
current = { warm: true };
const warmStart = performance.now();
for await (const _ of adapter.stream({ provider: PROVIDER, model: MODEL, messages: [...input.messages, mod.compactionInstructionMessage()], ...(input.tools ? { tools: [...input.tools] } : {}), maxTokens: 1, ...(meta.recordedEffort === "off" ? { reasoningEffort: "off" } : {}), purpose: "compaction" })) {}
const warm = { wallMs: Math.round(performance.now() - warmStart), cache: current.http?.cache, total: current.http?.total };

const t0 = performance.now();
let result, error;
try { result = await mod.summarizeWithLlm(ctx, config, input, agent, undefined); } catch (e) { error = { message: e.message, code: e.code }; }
const totalMs = Math.round(performance.now() - t0);
const text = result?.summary?.filter?.((b) => b.type === "text").map((b) => b.text).join("") ?? "";
const SECTIONS = ["## Files and Code", "## Errors and Fixes", "## Current Work", "## Next Step", "## Critical Context"];
const lines = text.split("\n").map((l) => l.trim());
const sections = SECTIONS.filter((h) => lines.some((l) => l.startsWith(h)));
const out = { case: caseName, arm, pass: result !== undefined && result.mechanical !== true && error === undefined, mechanical: result?.mechanical === true, error: error ?? null, totalMs, attemptsUsed: attempts.length,
	rejections: result?.diagnostics?.rejections ?? error?.compactionDiagnostics?.rejections ?? null, abortedOnToolCall: result?.diagnostics?.abortedOnToolCall ?? null,
	attempts: attempts.map((a) => ({ n: a.n, tools: a.tools, wallMs: a.wallMs, completed: a.completed, cache: a.http?.cache ?? null, prompt: a.http?.total ?? a.http?.usage?.prompt_tokens ?? null, out: a.http?.usage?.completion_tokens ?? null, finish: a.http?.finish ?? null, toolCallDeltas: a.http?.toolCallDeltas ?? null, noteTail: a.lastMessageTail })),
	warm, sectionsPresent: sections.length, meta, logs, text };
fs.writeFileSync(outPath, JSON.stringify(out, null, 1));
console.log(`${caseName} ${arm} pass=${out.pass} attempts=${out.attemptsUsed} rej=${JSON.stringify(out.rejections)} total=${(totalMs / 1000).toFixed(1)}s per-attempt=${out.attempts.map((a) => `${a.tools}t/${(a.wallMs / 1000).toFixed(1)}s/cache ${a.cache}/${a.prompt}${a.completed ? "" : "/cut"}`).join(" | ")} sec=${sections.length}`);
