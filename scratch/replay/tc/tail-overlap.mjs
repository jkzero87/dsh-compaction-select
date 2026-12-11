// Rough: share of full-span checkpoint lines whose distinctive tokens appear only in the kept tail (not in the span).
import fs from "node:fs";
import { foldSurface, foldRequestHeader, deriveEventMessage, SessionSeq } from "@deepseek-ai/dsh-session";
import { buildSummarizationInput } from "./plugin-branch.mjs";
const [, , logPath, seqArg, resultPath] = process.argv;
const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const events = lines.slice(1);
const summary = events.find((e) => e.type === "compaction/summary" && e.data.shadowedSeqs[0] === Number(seqArg));
const start = events.find((e) => e.type === "compaction/start" && e.data.compactionId === summary.data.compactionId);
const prefix = events.slice(0, start.seq); const fold = foldSurface(prefix, []);
const session = { requestHeader: () => foldRequestHeader(prefix), surface: { nodes: fold.nodes }, eventAt: (s) => events[s], deriveEventMessage: (ev) => deriveEventMessage(ev, fold.projectedMessages) };
const input = buildSummarizationInput(session, summary.data.shadowedSeqs.map((s) => SessionSeq(s)));
const str = (m) => JSON.stringify(m.content ?? "") + JSON.stringify(m.toolCalls ?? m.tool_calls ?? "");
const spanText = input.messages.slice(1).map(str).join("\n"); // without the system head
const tailText = input.fullMessages.slice(input.messages.length).map(str).join("\n");
const { text } = JSON.parse(fs.readFileSync(resultPath, "utf8"));
const content = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("##"));
const distinct = (l) => [...new Set((l.match(/[\w./~-]*[./_~][\w./~-]+|\b\d{2,}\b|`[^`]{4,}`/g) ?? []).map((t) => t.replace(/`/g, "")).filter((t) => t.length >= 4))];
let tailOnly = 0, both = 0, spanOnly = 0, neither = 0; const examples = [];
for (const l of content) {
	const toks = distinct(l); const inSpan = toks.filter((t) => spanText.includes(t)).length, inTail = toks.filter((t) => tailText.includes(t)).length;
	if (toks.length === 0 || (inSpan === 0 && inTail === 0)) neither++;
	else if (inSpan === 0) { tailOnly++; if (examples.length < 3) examples.push(l.slice(0, 140)); }
	else if (inTail === 0) spanOnly++; else both++;
}
console.log(`${resultPath}: span msgs ${input.messages.length}, tail msgs ${input.fullMessages.length - input.messages.length}, checkpoint content lines ${content.length}: tail-only ${tailOnly} (${(100 * tailOnly / content.length).toFixed(0)}%), span-only ${spanOnly}, both ${both}, no tokens ${neither}`);
for (const e of examples) console.log("   tail-only e.g.:", e);
