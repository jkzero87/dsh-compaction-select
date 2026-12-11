// Where does the prefix cache break between attempt 1 and a retry that changes only the last message?
import fs from "node:fs";
import { PiAiAdapter, resolveProfiles } from "../pi/index.mjs";
import { compactionInstructionMessage } from "./plugin-branch.mjs";
const { meta, input } = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const key = fs.readFileSync("/home/jkzero/.config/llama/api_key", "utf8").trim();
const P = "basalt-qwen4", M = "qwen4-35b-a3b-nvfp4";
const profiles = resolveProfiles({ [P]: { displayName: P, apiKeyEnv: "X", api: "openai-completions", baseURL: "http://127.0.0.1:8094/v1", streamIdleTimeoutMs: 900000, reasoning: "high", compat: { supportsReasoningEffort: true }, models: [{ id: M, name: M, contextWindow: 131072, maxTokens: 23552, input: ["text"], reasoningEfforts: { off: "off", high: "high" } }] } }, "deferred");
const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => key, auth: { credentials: { get: async () => undefined, set: async () => {}, delete: async () => {}, list: async () => [] }, authContext: {} } });
let rec; const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); b.return_progress = true; const r = await realFetch(url, { ...init, body: JSON.stringify(b) }); const t = await r.text(); for (const l of t.split("\n")) { if (!l.startsWith("data:")) continue; try { const j = JSON.parse(l.slice(5)); if (j.prompt_progress) rec = j.prompt_progress; } catch {} } return new Response(t, { status: r.status, headers: r.headers }); };
async function send(label, messages, tools) {
	const t0 = performance.now();
	for await (const _ of adapter.stream({ provider: P, model: M, messages, ...(tools ? { tools: [...tools] } : {}), maxTokens: 1, reasoningEffort: "off", purpose: "compaction" })) {}
	console.log(label.padEnd(34), "cache", rec?.cache, "/", rec?.total, Math.round(performance.now() - t0), "ms");
}
const base = input.messages;
await send("attempt1 (cold or warm)", [...base, compactionInstructionMessage()], input.tools);
await send("attempt1 again", [...base, compactionInstructionMessage()], input.tools);
await send("same-tools retry", [...base, compactionInstructionMessage("Do not call any tool. Output only the checkpoint text, starting with ## Files and Code")], input.tools);
await send("attempt1 again", [...base, compactionInstructionMessage()], input.tools);
await send("conversation only (last turn)", base, input.tools);
await send("attempt1 after last turn", [...base, compactionInstructionMessage()], input.tools);
