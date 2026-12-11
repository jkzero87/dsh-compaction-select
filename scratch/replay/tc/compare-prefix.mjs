// Read-only: rebuild the last routed request before the 9cf0b6ed compaction and the plugin's attempt-1 request,
// turn both into the HTTP bodies the llm-pi-ai adapter sends (captured locally, nothing reaches Basalt), and diff them.
import fs from "node:fs";
import http from "node:http";
import { foldSurface, foldRequestHeader, deriveEventMessage } from "@deepseek-ai/dsh-session";
import { PiAiAdapter, resolveProfiles } from "../pi/index.mjs";
import { compactionInstructionMessage } from "./plugin-branch.mjs";
const lines = fs.readFileSync("logs/session-9cf0b6ed-56b1-4292-8f70-b1d48fab85c9.jsonl", "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const events = lines.slice(1);
const LAST_ASSISTANT = 562; // reply to the last routed request (Basalt 23:32:43, 106388 tokens)
const prefix = events.slice(0, LAST_ASSISTANT);
const fold = foldSurface(prefix, []);
const header = foldRequestHeader(prefix);
const live = { messages: fold.nodes.map((s) => deriveEventMessage(events[s], fold.projectedMessages)).filter((m) => m !== null), tools: header.tools, reasoningEffort: header.config.reasoningEffort, maxTokens: header.config.maxTokens };
const { input } = JSON.parse(fs.readFileSync("inputs/9cf0b6ed-9.json", "utf8"));
const attempt1 = { messages: [...input.messages, compactionInstructionMessage()], tools: input.tools, reasoningEffort: "off", maxTokens: 8192 };
let captured; const server = http.createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { captured = b; res.writeHead(400, { "content-type": "application/json" }); res.end('{"error":{"message":"captured"}}'); }); });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const P = "basalt-qwen4", M = "qwen4-35b-a3b-nvfp4";
const profiles = resolveProfiles({ [P]: { displayName: P, apiKeyEnv: "X", api: "openai-completions", baseURL: `http://127.0.0.1:${server.address().port}/v1`, streamIdleTimeoutMs: 900000, reasoning: "high", compat: { supportsReasoningEffort: true }, models: [{ id: M, name: M, contextWindow: 131072, maxTokens: 23552, input: ["text", "image"], reasoningEfforts: { off: "off", low: "low", high: "high", xhigh: "xhigh" } }] } }, "deferred");
const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => "capture", auth: { credentials: { get: async () => undefined, set: async () => {}, delete: async () => {}, list: async () => [] }, authContext: {} } });
async function body(o) { captured = undefined; try { for await (const _ of adapter.stream({ provider: P, model: M, ...o, tools: [...o.tools] })) {} } catch {} return JSON.parse(captured); }
const A = await body(live), B = await body(attempt1);
server.close();
fs.writeFileSync("cmp-live.body.json", JSON.stringify(A)); fs.writeFileSync("cmp-attempt1.body.json", JSON.stringify(B));
const keys = [...new Set([...Object.keys(A), ...Object.keys(B)])];
console.log("top-level fields that differ:"); for (const k of keys) if (k !== "messages" && JSON.stringify(A[k]) !== JSON.stringify(B[k])) console.log(" ", k, "live =", JSON.stringify(A[k])?.slice(0, 120), "| attempt1 =", JSON.stringify(B[k])?.slice(0, 120));
console.log("tools identical (same order, bytes):", JSON.stringify(A.tools) === JSON.stringify(B.tools), A.tools?.length, B.tools?.length);
console.log("messages live", A.messages.length, "attempt1", B.messages.length);
const n = Math.min(A.messages.length, B.messages.length);
let i = 0; while (i < n && JSON.stringify(A.messages[i]) === JSON.stringify(B.messages[i])) i++;
console.log("first differing message index:", i);
if (i < n) {
	const a = JSON.stringify(A.messages[i]), b = JSON.stringify(B.messages[i]);
	let j = 0; while (j < a.length && a[j] === b[j]) j++;
	console.log(" live    :", a.slice(Math.max(0, j - 120), j + 200));
	console.log(" attempt1:", b.slice(Math.max(0, j - 120), j + 200));
}
console.log("attempt1 messages 0..n-2 are a prefix of live:", B.messages.slice(0, -1).every((m, k) => JSON.stringify(m) === JSON.stringify(A.messages[k])), "| attempt1 last msg role:", B.messages.at(-1).role, "| live msg at that index role:", A.messages[B.messages.length - 1]?.role);
