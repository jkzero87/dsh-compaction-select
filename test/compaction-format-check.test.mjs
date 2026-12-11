/**
 * The format rule over the 33 summarizer rejects the desktop profile saved
 * between 2026-11-26 and 2026-12-10 (speed audit, scratch/speed-audit).
 * Fixtures: test/format-rejects-20261210.json.
 *
 * - 8 title-before-heading rejects: the only difference from a checkpoint was
 *   a leading title/blank line (or the echoed checkpoint tag) before
 *   "## Files and Code". The old rule rejected them; the new rule accepts
 *   them, and every one carries all five required sections.
 * - 16 missing-required-section rejects: no "## Files and Code" heading at
 *   all. They must stay rejected.
 * - 9 tool-call rejects: rejected by the tool-call rule, not the format rule.
 *   They must stay rejected.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { summarizerRejection } from "../lib/index.js";

const FIXTURES = JSON.parse(fs.readFileSync(new URL("./format-rejects-20261210.json", import.meta.url), "utf8"));
const HEADING = "## Files and Code";

/** The rule in force before the fix: the text had to start with the heading. */
const oldVerdict = (text) => text.startsWith(HEADING) ? void 0 : "format";

const byClassification = (name) => FIXTURES.cases.filter((c) => c.classification === name);

test("the 8 title-before-heading rejects were false rejections: old rule rejected, new rule accepts", () => {
	const cases = byClassification("title-before-heading");
	assert.equal(cases.length, 8);
	for (const c of cases) {
		assert.equal(c.recordedReason, "format", c.file);
		assert.equal(oldVerdict(c.text), "format", `${c.file}: the old rule rejected it`);
		assert.equal(summarizerRejection(c.text, false, false), void 0, `${c.file}: accepted now`);
	}
});

test("the 16 missing-required-section rejects stay rejected as format", () => {
	const cases = byClassification("missing-required-section");
	assert.equal(cases.length, 16);
	for (const c of cases) {
		assert.equal(c.recordedReason, "format", c.file);
		assert.equal(oldVerdict(c.text), "format", `${c.file}: the old rule rejected it too`);
		assert.equal(summarizerRejection(c.text, false, false), "format", `${c.file}: still rejected`);
	}
});

test("the 9 tool-call rejects stay rejected by the tool-call rule", () => {
	const cases = byClassification("tool-call");
	assert.equal(cases.length, 9);
	for (const c of cases) {
		assert.equal(c.recordedReason, "tool-call", c.file);
		assert.equal(summarizerRejection(c.text, true, false), "tool-call", `${c.file}: still rejected`);
	}
});

test("before/after over all 33: 33 rejected before the fix, 25 after", () => {
	assert.equal(FIXTURES.cases.length, 33);
	// Before: every saved reject was rejected by the rule in force at the
	// time — the 24 format ones failed the old startsWith rule, the 9
	// tool-call ones failed the tool-call rule.
	const rejectedBefore = FIXTURES.cases.filter((c) => c.recordedReason === "tool-call" || oldVerdict(c.text) === "format").length;
	assert.equal(rejectedBefore, 33);
	const rejectedAfter = FIXTURES.cases.filter((c) => summarizerRejection(c.text, c.recordedReason === "tool-call", false) !== void 0).length;
	assert.equal(rejectedAfter, 25);
});

test("nothing else loosened: order, empties, and title-only replies keep their verdicts", () => {
	assert.equal(summarizerRejection("", false, false), "empty");
	assert.equal(summarizerRejection("", false, true), "reasoning-only");
	assert.equal(summarizerRejection("prose without the heading", false, false), "format");
	assert.equal(summarizerRejection("# Checkpoint", false, false), "format", "a title with no checkpoint is still rejected");
	assert.equal(summarizerRejection("## Task\n- x\n## Files and Code", false, false), "format", "the heading must be the first content line, not anywhere");
	assert.equal(summarizerRejection("## Files and Code\n- x", false, false), void 0);
	assert.equal(summarizerRejection("# Summary\n\n## Files and Code\n- x", false, false), void 0);
	assert.equal(summarizerRejection("<compacted-summary>\n## Files and Code\n- x", false, false), void 0, "the echoed checkpoint tag may lead");
	assert.equal(summarizerRejection("## Files and Code\n- x", true, false), "tool-call", "a tool call wins over format");
});
