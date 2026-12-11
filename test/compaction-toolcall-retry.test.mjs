/**
 * What attempt 1 does when the summarizer starts a tool call (config toolCallRetry):
 * legacy lets the reply finish and retries without tools; no-tools cuts the stream at the first tool-call chunk
 * and retries without tools; same-tools cuts it and retries once with the same tools (cached prefix) and a
 * do-not-call-tools note, then without tools if that retry fails too.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import BasicCompactionEngine from "../lib/index.js";
import { FAILURES, eventsAfter, hasLog, readLog, replay, reply, startOf } from "./fixtures.mjs";

const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-select-toolcall-"));
const fixture = FAILURES.find((entry) => entry.name === "1624f4db seq1668");
const skip = fixture !== undefined && hasLog(fixture) ? false : "missing fixture log";
const GOOD = "## Files and Code\n- lib/index.js\n## Errors and Fixes\n- none\n## Current Work\n- x\n## Next Step\n- y\n## Critical Context\n- z";

/**
 * Run one compaction where request i gets replies[i]. A "tool-call" reply records whether the stream was read past
 * its first chunk, i.e. whether the plugin cut it.
 */
async function run(replies, extraConfig) {
	const log = readLog(fixture.file);
	const { start, end } = startOf(log.events, fixture.endSeq);
	const readPastFirstToolChunk = [];
	let call = 0;
	const r = replay(log, start.seq, function* (options) {
		const kind = replies[Math.min(call, replies.length - 1)];
		const index = call++;
		if (kind !== "tool-call") return yield* reply(kind, options);
		readPastFirstToolChunk[index] = false;
		yield { type: "block-start", index: 0, blockType: "tool-call" };
		readPastFirstToolChunk[index] = true;
		yield { type: "block-end", index: 0, block: { type: "tool-call", id: "call-1", name: "bash", arguments: "{\"command\":\"ls\"}" } };
		yield { type: "finish", reason: { kind: "tool-calls" } };
	}, path.join(traceDir, `${Object.values(extraConfig).join("-")}-${replies.join("-")}.log`), extraConfig);
	const signal = new AbortController().signal;
	if (end.data.turn === null) await r.engine.compactNow(r.agent, signal, end.data.sourceCommandId);
	else await r.engine.compactIfNeeded(r.agent, "pressure", signal);
	const appended = eventsAfter(r.session, start.seq);
	const summary = appended.find((event) => event.type === "compaction/summary");
	const closed = appended.find((event) => event.type === "compaction/end");
	return { requests: r.adapter.requests.slice(0, call), readPastFirstToolChunk, summary, closed };
}

test("legacy: the tool-call reply is read to the end, then one retry without tools", { skip }, async () => {
	const { requests, readPastFirstToolChunk, summary } = await run(["tool-call", GOOD], { toolCallRetry: "legacy" });
	assert.equal(requests.length, 2);
	assert.ok(requests[0].tools.length > 0);
	assert.deepEqual(requests[1].tools, []);
	assert.equal(readPastFirstToolChunk[0], true);
	assert.equal(summary.data.mechanical, void 0);
	assert.equal(summary.data.llmStreamCall, true);
});

test("no-tools: the stream is cut at the first tool-call chunk, then the retry without tools", { skip }, async () => {
	const { requests, readPastFirstToolChunk, summary } = await run(["tool-call", GOOD], { toolCallRetry: "no-tools" });
	assert.equal(requests.length, 2);
	assert.ok(requests[0].tools.length > 0);
	assert.deepEqual(requests[1].tools, []);
	assert.equal(readPastFirstToolChunk[0], false, "attempt 1 cut at its first tool-call chunk");
	assert.match(requests[1].messages.at(-1).content[0].text, /Your previous reply called a tool/);
	assert.equal(summary.data.llmStreamCall, true);
});

test("same-tools: cut, then one retry with the same tools and the note; success commits it", { skip }, async () => {
	const { requests, readPastFirstToolChunk, summary } = await run(["tool-call", GOOD], { toolCallRetry: "same-tools" });
	assert.equal(requests.length, 2);
	assert.equal(readPastFirstToolChunk[0], false);
	assert.deepEqual(requests[1].tools, requests[0].tools, "same tools list: the request stays a cached prefix");
	assert.deepEqual(requests[1].messages.slice(0, -1), requests[0].messages.slice(0, -1), "only the last message changes");
	assert.match(requests[1].messages.at(-1).content[0].text, /Do not call any tool\. Output only the checkpoint text, starting with ## Files and Code$/);
	assert.equal(summary.data.llmStreamCall, true);
	assert.equal(summary.data.summary.length > 0, true);
});

test("same-tools: a second tool call is cut too and falls back to the retry without tools", { skip }, async () => {
	const { requests, readPastFirstToolChunk, summary } = await run(["tool-call", "tool-call", GOOD], { toolCallRetry: "same-tools" });
	assert.equal(requests.length, 3);
	assert.deepEqual(requests[1].tools, requests[0].tools);
	assert.deepEqual(requests[2].tools, []);
	assert.deepEqual(readPastFirstToolChunk.slice(0, 2), [false, false]);
	assert.match(requests[2].messages.at(-1).content[0].text, /Your previous reply called a tool/);
	assert.equal(summary.data.llmStreamCall, true);
});

test("same-tools: a same-tools reply that fails the gate also falls back; three failures commit the mechanical checkpoint", { skip }, async () => {
	const formatThenGood = await run(["tool-call", "format", GOOD], { toolCallRetry: "same-tools" });
	assert.equal(formatThenGood.requests.length, 3);
	assert.deepEqual(formatThenGood.requests[2].tools, []);
	assert.equal(formatThenGood.summary.data.llmStreamCall, true);
	const allFail = await run(["tool-call", "tool-call", "format"], { toolCallRetry: "same-tools" });
	assert.equal(allFail.requests.length, 3);
	assert.equal(allFail.closed.data.mechanical, true);
	assert.match(allFail.summary.data.summary[0].text, /^mechanical checkpoint \(summarizer failed: summarizer rejected three times \(tool-call, then tool-call, then format\)\)/);
});

test("same-tools: a first reply rejected for anything but a tool call keeps the one retry without tools", { skip }, async () => {
	const { requests } = await run(["format", GOOD], { toolCallRetry: "same-tools" });
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[1].tools, []);
});

test("toolCallRetry rejects an unknown mode", () => {
	assert.throws(() => new BasicCompactionEngine.Config({ toolCallRetry: "sometimes" }));
});
