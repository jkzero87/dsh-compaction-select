/**
 * firstAttempt "full-span" (experiment): attempt 1 sends the whole conversation at the session's effort, with a
 * note quoting where the kept tail starts, but only when the session's effort is off or low (or fullSpanAnyEffort).
 * Retries always send the span.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FAILURES, hasLog, readLog, replay, reply, startOf } from "./fixtures.mjs";

const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-select-fullspan-"));
const fixture = FAILURES.find((entry) => entry.name === "1624f4db seq1668");
const skip = fixture !== undefined && hasLog(fixture) ? false : "missing fixture log";
const GOOD = "## Files and Code\n- a\n## Errors and Fixes\n- b\n## Current Work\n- c\n## Next Step\n- d\n## Critical Context\n- e";

/** The fixture log with every request header's reasoning effort set to `effort`. */
function withEffort(effort) {
	const log = readLog(fixture.file);
	return { header: log.header, events: log.events.map((event) => event.type === "request/header" ? { ...event, data: { ...event.data, header: { ...event.data.header, config: { ...event.data.header.config, reasoningEffort: effort } } } } : event) };
}

async function run(effort, replies, extraConfig) {
	const log = withEffort(effort);
	const { start, end } = startOf(log.events, fixture.endSeq);
	let call = 0;
	const r = replay(log, start.seq, function* (options) {
		yield* reply(replies[Math.min(call++, replies.length - 1)], options);
	}, path.join(traceDir, `${effort}-${replies.join("-")}.log`), extraConfig, ["off", "low", "high"]);
	const signal = new AbortController().signal;
	if (end.data.turn === null) await r.engine.compactNow(r.agent, signal, end.data.sourceCommandId);
	else await r.engine.compactIfNeeded(r.agent, "pressure", signal);
	return r.adapter.requests.slice(0, call);
}

test("full-span at low effort: whole conversation, session effort, kept-tail note", { skip }, async () => {
	const span = await run("low", [GOOD], { firstAttempt: "span" });
	const [first] = await run("low", [GOOD], { firstAttempt: "full-span" });
	assert.ok(first.messages.length > span[0].messages.length, "attempt 1 carries more than the span");
	assert.deepEqual(first.messages.slice(0, span[0].messages.length - 1), span[0].messages.slice(0, -1), "the span is a prefix of the full conversation");
	assert.equal(first.reasoningEffort, "low");
	assert.deepEqual(first.tools, span[0].tools);
	const note = first.messages.at(-1).content[0].text;
	assert.match(note, /the message that begins: ".+"\. Summarize only the conversation BEFORE that message\. Current Work and Next Step must describe the state at that point, not later\.$/);
	const quote = note.match(/the message that begins: "(.+)"\. Summarize/)[1];
	assert.ok(quote.length <= 81, `quote of ~80 characters: ${quote.length}`);
});

test("full-span at high effort falls back to the span path unless fullSpanAnyEffort", { skip }, async () => {
	const span = await run("high", [GOOD], { firstAttempt: "span" });
	const [gated] = await run("high", [GOOD], { firstAttempt: "full-span" });
	assert.equal(gated.messages.length, span[0].messages.length);
	assert.notEqual(gated.reasoningEffort, "high");
	const [forced] = await run("high", [GOOD], { firstAttempt: "full-span", fullSpanAnyEffort: true });
	assert.ok(forced.messages.length > span[0].messages.length);
	assert.equal(forced.reasoningEffort, "high");
});

test("a rejected full-span attempt retries on the span without tools", { skip }, async () => {
	const span = await run("low", [GOOD], { firstAttempt: "span" });
	const requests = await run("low", ["format", GOOD], { firstAttempt: "full-span" });
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[1].tools, []);
	assert.equal(requests[1].messages.length, span[0].messages.length);
});
