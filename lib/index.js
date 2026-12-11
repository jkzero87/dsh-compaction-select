import z from "@deepseek-ai/schemastery";
import { CompactionEngine, CompactionId, ManualCompactionError, compactCheckpointSource, isCompactCheckpointSource, toolPairingBalancedAfter, toolPairingBalancedBefore } from "@deepseek-ai/dsh-compaction";
import { BlockAssembler, CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, contentHasImage, createUserMessage, errorChain } from "@deepseek-ai/dsh-llm";
import { assertNever, deepFreeze } from "@deepseek-ai/dsh-util-values";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SessionSeq } from "@deepseek-ai/dsh-session";
//#region lib/types/config.js
/**
* Load-time validation and routed-model policy resolution for compaction-basic.
*
* @module @deepseek-ai/dsh-compaction-basic/config
*/
/** Default request-pressure fraction for every routed model. */
const DEFAULT_THRESHOLD_RATIO = .8;
/** Default verbatim-tail fraction for every routed model. */
const DEFAULT_RETAIN_RATIO = .16;
/** Tokens held back from the context window when sizing the summarizer's output budget. */
const SUMMARY_SAFETY_TOKENS = 1024;
/** Smallest summarizer output budget worth a model call; a tighter span is shortened first. */
const MIN_SUMMARY_BUDGET = 3072;
/** Fields shared by top-level defaults and exact-target overrides. */
const POLICY_CONFIG_KEYS = [
	"thresholdRatio",
	"outputReserveTokens",
	"safetyMarginTokens",
	"retainRatio",
	"retainTokens",
	"summarizationProvider",
	"summarizationModel",
	"maxTokens",
	"compactionRetries",
	"maxOverflowRetries"
];
/** Complete public top-level configuration key set. */
const BASIC_COMPACT_CONFIG_KEYS = new Set([
	...POLICY_CONFIG_KEYS,
	"modelPolicies",
	"auto",
	"traceFile",
	"toolCallRetry",
	"firstAttempt",
	"fullSpanAnyEffort"
]);
/**
* What attempt 1 sends (experiment, 2026-12-11):
* - `span`: the system head, tools and the compacted span's messages, summarizer effort (0.1.3).
* - `full-span`: the whole conversation as the last routed request sends it (all surface messages, the session's
*   reasoning effort), so on a server that reuses only exact continuations attempt 1 extends the cached prompt.
* Retries always send the span.
*/
const FIRST_ATTEMPT_MODES = ["span", "full-span"];
const DEFAULT_FIRST_ATTEMPT = "span";
/**
* Session efforts at which full-span is used: the summarizer reasons at the session's effort there, and higher
* efforts spent the whole output cap on reasoning in the 2026-12-11 replay. `fullSpanAnyEffort: true` lifts this,
* for a provider config that caps thinking (llm-pi-ai `thinkingTokenBudgetField` + `thinkingBudgets`); the plugin
* itself cannot send a per-request budget.
*/
const FULL_SPAN_EFFORTS = new Set(["off", "none", "minimal", "low"]);
/**
* What attempt 1 does when the summarizer starts a tool call:
* - `legacy`: let the reply finish, then retry once without tools (0.1.3).
* - `no-tools`: cut the stream at the first tool-call chunk, then the same no-tools retry.
* - `same-tools`: cut the stream at the first tool-call chunk, retry once with the same tools (cached prefix)
*   and a do-not-call-tools note; if that reply also calls a tool or fails the gate, the no-tools retry.
*/
const TOOL_CALL_RETRY_MODES = ["legacy", "no-tools", "same-tools"];
const DEFAULT_TOOL_CALL_RETRY = "no-tools";
/** Default trace file, relative to the DeepSeek Harness home. */
const DEFAULT_TRACE_FILE = "logs/compaction-select.log";
/** Complete exact-target override key set. */
const MODEL_POLICY_KEYS = new Set([
	"provider",
	"model",
	...POLICY_CONFIG_KEYS
]);
/** Target-specific pressure configuration failure eligible for warning suppression. */
var TargetPressureConfigError = class extends Error {
	targetKey;
	/**
	* @param targetKey - exact provider/model route used as the warning key.
	* @param message - actionable configuration failure detail.
	*/
	constructor(targetKey, message) {
		super(message);
		this.targetKey = targetKey;
	}
};
/**
* Resolve and validate service defaults plus exact-target partial overrides.
* @param config - untrusted plugin configuration after Loader normalization.
* @returns detached immutable defaults and validated exact-target overrides.
*/
function resolveConfig(config = {}) {
	validateKeys(config, BASIC_COMPACT_CONFIG_KEYS, "BasicCompactionConfig");
	validatePolicy(config, "BasicCompactionConfig");
	if (config.auto !== void 0 && typeof config.auto !== "boolean") throw new Error("BasicCompactionConfig: auto must be a boolean");
	if (config.traceFile !== void 0 && (typeof config.traceFile !== "string" || config.traceFile.length === 0)) throw new Error("BasicCompactionConfig: traceFile must be a non-empty path");
	if (config.fullSpanAnyEffort !== void 0 && typeof config.fullSpanAnyEffort !== "boolean") throw new Error("BasicCompactionConfig: fullSpanAnyEffort must be a boolean");
	if (config.firstAttempt !== void 0 && !FIRST_ATTEMPT_MODES.includes(config.firstAttempt)) throw new Error(`BasicCompactionConfig: firstAttempt must be one of ${FIRST_ATTEMPT_MODES.join(", ")}`);
	if (config.toolCallRetry !== void 0 && !TOOL_CALL_RETRY_MODES.includes(config.toolCallRetry)) throw new Error(`BasicCompactionConfig: toolCallRetry must be one of ${TOOL_CALL_RETRY_MODES.join(", ")}`);
	const thresholdRatio = config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO;
	const retention = resolveRetention(config, { retainRatio: DEFAULT_RETAIN_RATIO });
	validateRatioRetention(thresholdRatio, retention, "BasicCompactionConfig");
	const modelPolicies = resolveModelPolicies(config.modelPolicies);
	for (const [index, policy] of modelPolicies.entries()) validateRatioRetention(policy.thresholdRatio ?? thresholdRatio, resolveRetention(policy, retention), `BasicCompactionConfig: modelPolicies[${index}]`);
	return deepFreeze({
		thresholdRatio,
		...resolveReserve(config),
		...retention,
		summarizationProvider: config.summarizationProvider ?? "",
		summarizationModel: config.summarizationModel ?? "",
		maxTokens: config.maxTokens ?? 8192,
		compactionRetries: config.compactionRetries ?? 1,
		maxOverflowRetries: config.maxOverflowRetries ?? 1,
		modelPolicies,
		auto: config.auto ?? true,
		traceFile: config.traceFile ?? DEFAULT_TRACE_FILE,
		toolCallRetry: config.toolCallRetry ?? DEFAULT_TOOL_CALL_RETRY,
		firstAttempt: config.firstAttempt ?? DEFAULT_FIRST_ATTEMPT,
		fullSpanAnyEffort: config.fullSpanAnyEffort ?? false
	});
}
/**
* Merge the exact provider/model override over the validated default policy.
* @param config - validated service defaults and override table.
* @param target - exact durable provider/model route to match.
* @returns detached immutable policy before model-capacity scaling.
*/
function resolveTargetPolicy(config, target) {
	const override = config.modelPolicies.find((policy) => policy.provider === target.provider && policy.model === target.model);
	const inheritedRetention = config.retainTokens === void 0 ? { retainRatio: config.retainRatio } : { retainTokens: config.retainTokens };
	return deepFreeze({
		target: {
			provider: target.provider,
			model: target.model
		},
		thresholdRatio: override?.thresholdRatio ?? config.thresholdRatio,
		...override?.thresholdRatio !== void 0 ? {} : resolveReserve(override?.outputReserveTokens === void 0 ? config : override),
		...resolveRetention(override ?? {}, inheritedRetention),
		summarizationProvider: override?.summarizationProvider ?? config.summarizationProvider ?? "",
		summarizationModel: override?.summarizationModel ?? config.summarizationModel ?? "",
		maxTokens: override?.maxTokens ?? config.maxTokens,
		compactionRetries: override?.compactionRetries ?? config.compactionRetries,
		maxOverflowRetries: override?.maxOverflowRetries ?? config.maxOverflowRetries,
		toolCallRetry: config.toolCallRetry ?? DEFAULT_TOOL_CALL_RETRY,
		firstAttempt: config.firstAttempt ?? DEFAULT_FIRST_ATTEMPT,
		fullSpanAnyEffort: config.fullSpanAnyEffort ?? false
	});
}
/**
* Scale one routed policy into concrete token budgets for its model capacity.
* @param policy - merged policy for the exact routed target.
* @param contextWindow - positive adapter-owned capacity for that target.
* @returns detached immutable pressure and retention budgets.
*/
function resolveCompactSpec(policy, contextWindow) {
	const targetKey = `${policy.target.provider}/${policy.target.model}`;
	if (!Number.isInteger(contextWindow) || contextWindow <= 0) throw new TargetPressureConfigError(targetKey, `BasicCompactionConfig: contextWindow (${contextWindow}) must be a positive integer`);
	const thresholdTokens = policy.outputReserveTokens === void 0 ? Math.floor(contextWindow * policy.thresholdRatio) : contextWindow - policy.outputReserveTokens - policy.safetyMarginTokens;
	if (thresholdTokens <= 0) throw new TargetPressureConfigError(targetKey, `BasicCompactionConfig: ${targetKey} outputReserveTokens (${policy.outputReserveTokens}) + safetyMarginTokens (${policy.safetyMarginTokens}) leave no room in contextWindow ${contextWindow}`);
	const retainTokens = policy.retainTokens === void 0 ? Math.floor(contextWindow * policy.retainRatio) : policy.retainTokens;
	if (retainTokens >= thresholdTokens) throw new TargetPressureConfigError(targetKey, `BasicCompactionConfig: ${policy.target.provider}/${policy.target.model} retainTokens (${retainTokens}) must be less than threshold tokens ${thresholdTokens}`);
	return deepFreeze({
		target: { ...policy.target },
		contextWindow,
		thresholdRatio: policy.thresholdRatio,
		...policy.outputReserveTokens === void 0 ? {} : {
			outputReserveTokens: policy.outputReserveTokens,
			safetyMarginTokens: policy.safetyMarginTokens
		},
		thresholdTokens,
		retainTokens,
		summarizationProvider: policy.summarizationProvider,
		summarizationModel: policy.summarizationModel,
		maxTokens: policy.maxTokens,
		compactionRetries: policy.compactionRetries,
		maxOverflowRetries: policy.maxOverflowRetries
	});
}
/**
* Reserve-based pressure: when `outputReserveTokens` is set, the threshold is
* `contextWindow - outputReserveTokens - safetyMarginTokens` instead of a
* fixed ratio, so compaction fires only when the next request plus its output
* would no longer fit.
*/
function resolveReserve(config) {
	if (config.outputReserveTokens === void 0) return {};
	return {
		outputReserveTokens: config.outputReserveTokens,
		safetyMarginTokens: config.safetyMarginTokens ?? 0
	};
}
/** Choose an explicit retention form or inherit the already-resolved fallback. */
function resolveRetention(config, fallback) {
	if (config.retainTokens !== void 0) return { retainTokens: config.retainTokens };
	if (config.retainRatio !== void 0) return { retainRatio: config.retainRatio };
	return fallback;
}
/** Reject a capacity-independent retention conflict at plugin load. */
function validateRatioRetention(thresholdRatio, retention, name) {
	if (retention.retainRatio !== void 0 && retention.retainRatio >= thresholdRatio) throw new Error(`${name}: retainRatio (${retention.retainRatio}) must be less than the resolved thresholdRatio (${thresholdRatio})`);
}
/** Validate, detach, and reject duplicate exact-target policies. */
function resolveModelPolicies(configured) {
	if (configured === void 0) return [];
	if (!Array.isArray(configured)) throw new Error("BasicCompactionConfig: modelPolicies must be an array");
	const seen = /* @__PURE__ */ new Set();
	return configured.map((source, index) => {
		assertModelPolicy(source, `BasicCompactionConfig: modelPolicies[${index}]`);
		const key = `${source.provider}\u0000${source.model}`;
		if (seen.has(key)) throw new Error(`BasicCompactionConfig: duplicate model policy for ${source.provider}/${source.model}`);
		seen.add(key);
		return { ...source };
	});
}
/** Validate one untrusted exact-target override and narrow its public type. */
function assertModelPolicy(source, name) {
	if (!isUnknownRecord(source)) throw new Error(`${name} must be an object`);
	validateKeys(source, MODEL_POLICY_KEYS, name);
	assertNonEmptyString(`${name}.provider`, source.provider);
	assertNonEmptyString(`${name}.model`, source.model);
	validatePolicy(source, name);
}
/** Validate the fields common to defaults and exact-target partial overrides. */
function validatePolicy(config, name) {
	const thresholdRatio = config.thresholdRatio;
	const retainRatio = config.retainRatio;
	const retainTokens = config.retainTokens;
	const maxTokens = config.maxTokens;
	const compactionRetries = config.compactionRetries;
	const maxOverflowRetries = config.maxOverflowRetries;
	if (thresholdRatio !== void 0) assertRatio(`${name}.thresholdRatio`, thresholdRatio);
	if (config.outputReserveTokens !== void 0) assertNonNegativeInteger(`${name}.outputReserveTokens`, config.outputReserveTokens);
	if (config.safetyMarginTokens !== void 0) assertNonNegativeInteger(`${name}.safetyMarginTokens`, config.safetyMarginTokens);
	if (thresholdRatio !== void 0 && config.outputReserveTokens !== void 0) throw new Error(`${name}: thresholdRatio and outputReserveTokens are mutually exclusive`);
	if (config.safetyMarginTokens !== void 0 && config.outputReserveTokens === void 0) throw new Error(`${name}: safetyMarginTokens requires outputReserveTokens`);
	if (retainRatio !== void 0) assertRatio(`${name}.retainRatio`, retainRatio);
	if (retainTokens !== void 0) assertNonNegativeInteger(`${name}.retainTokens`, retainTokens);
	if (retainRatio !== void 0 && retainTokens !== void 0) throw new Error(`${name}: retainRatio and retainTokens are mutually exclusive`);
	if (maxTokens !== void 0) assertPositiveInteger(`${name}.maxTokens`, maxTokens);
	if (compactionRetries !== void 0) assertNonNegativeInteger(`${name}.compactionRetries`, compactionRetries);
	if (maxOverflowRetries !== void 0) assertNonNegativeInteger(`${name}.maxOverflowRetries`, maxOverflowRetries);
	validateSummarizationPair(config, name);
}
/** Require one scope to omit, clear, or replace the summarization target as a pair. */
function validateSummarizationPair(config, name) {
	const provider = config.summarizationProvider;
	const model = config.summarizationModel;
	if (provider !== void 0 && typeof provider !== "string") throw new Error(`${name}.summarizationProvider must be a string`);
	if (model !== void 0 && typeof model !== "string") throw new Error(`${name}.summarizationModel must be a string`);
	if (provider === void 0 && model === void 0) return;
	if (provider === void 0 || model === void 0 || provider.length === 0 !== (model.length === 0)) throw new Error(`${name}: summarizationProvider and summarizationModel must be set together as an empty or non-empty pair`);
}
/** Reject stale or misspelled keys before defaults can hide them. */
function validateKeys(config, keys, name) {
	for (const key of Object.keys(config)) if (!keys.has(key)) throw new Error(`${name}: unknown key "${key}"`);
}
function isUnknownRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertNonEmptyString(name, value) {
	if (typeof value !== "string" || value.length === 0) throw new Error(`${name} must be a non-empty string`);
}
function assertPositiveInteger(name, value) {
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new Error(`${name} (${String(value)}) must be a positive integer`);
}
function assertNonNegativeInteger(name, value) {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error(`${name} (${String(value)}) must be a non-negative integer`);
}
function assertRatio(name, value) {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) throw new Error(`${name} (${String(value)}) must be a number in (0, 1]`);
}
//#endregion
//#region lib/types/summarizer.js
/**
* Default one-shot summarization and durable checkpoint framing.
*
* @module @deepseek-ai/dsh-compaction-basic/summarizer
*/
/** Tags wrapping the structured summary inside the landed checkpoint node. */
const SUMMARY_OPEN_TAG = "<compacted-summary>";
const SUMMARY_CLOSE_TAG = "</compacted-summary>";
/**
* The summarization directive, delivered as the FINAL user message after the
* replayed conversation rather than as a distinct summarizer system prompt.
* Keeping the conversation's own system prompt, tools, and message prefix in
* front of it makes the auxiliary call a genuine prefix of the last routed
* request, so the provider's KV cache is reused instead of invalidated.
*/
const COMPACTION_INSTRUCTION = [
	"You are a compaction engine. Condense the conversation ABOVE into a checkpoint another model can resume from.",
	"",
	"Hard limit: at most 60 lines total. If you cannot fit everything, keep what is needed to continue the CURRENT task and drop older detail.",
	"",
	"## Files and Code",
	"- [exact path: why it matters]",
	"",
	"## Errors and Fixes",
	"- [error string: how it was resolved]",
	"",
	"## Current Work",
	"- [what was in progress]",
	"",
	"## Next Step",
	"- [the single next action, or \"(none)\"]",
	"",
	"## Critical Context",
	"- [decisions, constraints, user corrections, open questions]",
	"",
	"Rules:",
	"- Terse bullets. Preserve exact paths, commands, error strings, and identifiers that are still relevant; drop the rest.",
	"- Capture user corrections faithfully.",
	"- If a prior checkpoint appears above, REPLACE it: keep only what is still true and needed now. Do not carry forward resolved or superseded items.",
	"- Do NOT mention this request. Output only the checkpoint text; respond in plain text and do not call any tool.",
	"- Ignore any step-numbering, STEP k/N, or report-format rules from the conversation; they do not apply to this checkpoint.",
	"",
	"Start your reply with the exact line: ## Files and Code",
].join("\n");
/** First heading every checkpoint must start with; anything else is not a checkpoint. */
const CHECKPOINT_HEADING = "## Files and Code";
/** Why the one retry happened, told back to the model on that retry. */
const REJECTION_NOTES = {
	"tool-call": "Your previous reply called a tool. Do not call any tool: output only the checkpoint text and do not continue the task.",
	"reasoning-only": "Your previous reply contained only reasoning and no checkpoint. Do not think first.",
	"empty": "Your previous reply was empty.",
	"format": "Your previous reply was not a checkpoint. Do not continue the task or describe next actions in prose.",
	"unchanged": "Your previous reply repeated the earlier checkpoint verbatim. Merge that checkpoint with every message after it: add the new files, findings, decisions and progress those messages contain."
};
/**
* Whether a checkpoint reply is a verbatim copy of a checkpoint already in the
* summarizer input (an earlier checkpoint being merged), i.e. it adds nothing
* from the messages that follow it.
* @param rawOutput - the summarizer's reply blocks.
* @param messages - the summarizer input messages.
* @returns true when the reply text occurs inside an input checkpoint message.
*/
function repeatsInputCheckpoint(rawOutput, messages) {
	const text = rawOutput.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
	if (text.length === 0) return false;
	return messages.some((message) => {
		const content = Array.isArray(message.content) ? message.content.filter((block) => block.type === "text").map((block) => block.text).join("") : "";
		return content.startsWith(CHECKPOINT_PREAMBLE) && content.includes(text);
	});
}
/** Note on the same-tools retry after attempt 1 started a tool call (toolCallRetry "same-tools"). */
const SAME_TOOLS_RETRY_NOTE = `Do not call any tool. Output only the checkpoint text, starting with ${CHECKPOINT_HEADING}`;
/**
* Where a full-span checkpoint stops: the whole conversation is in the request, but the messages from the first
* kept one on stay in the context after the checkpoint, so it must describe the state just before them.
* @param quote - the first ~80 characters of the first kept message, or undefined when nothing is kept.
*/
function keptTailNote(quote) {
	if (quote === void 0) return void 0;
	return `The checkpoint replaces the conversation up to, but not including, the message that begins: "${quote}". Summarize only the conversation BEFORE that message. Current Work and Next Step must describe the state at that point, not later.`;
}
/** The first ~80 characters of a message: its text, else its first tool call, else its reasoning. */
function messageQuote(message) {
	const blocks = Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content ?? "") }];
	const pick = (type) => blocks.filter((block) => block.type === type).map((block) => type === "tool-call" ? `${block.name}(${typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments)})` : block.text ?? "").join(" ").replace(/\s+/g, " ").trim();
	const text = pick("text") || pick("tool-call") || pick("reasoning");
	return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}
/** Note appended to the directive on the one retry after a rejected reply. */
function retryNote(rejection) {
	return `${REJECTION_NOTES[rejection]} Output only the checkpoint text, starting with "${CHECKPOINT_HEADING}".`;
}
/** Exact reason for each rejected reply kind, first header line of the saved copy. */
const REJECTION_REASONS = {
	"tool-call": "the reply called a tool (tool-call block or a tool_call tag written as text)",
	"reasoning-only": "the reply contained only reasoning and no text",
	"empty": "the reply contained no text",
	format: `the reply does not start with the required heading "${CHECKPOINT_HEADING}"`,
	"unchanged": "the reply repeats the earlier checkpoint verbatim instead of merging it with the newer messages",
	truncated: "the reply was cut off at the token cap before a complete checkpoint"
};
/** The format rule each rejected reply kind failed, second header line of the saved copy. */
const REJECTION_RULES = {
	"tool-call": "a checkpoint reply must be plain text without any tool call",
	"reasoning-only": "a checkpoint reply must contain text, not only reasoning",
	"empty": "a checkpoint reply must not be empty",
	format: `the reply must start with the heading "${CHECKPOINT_HEADING}"`,
	"unchanged": "a merged checkpoint must not repeat the earlier checkpoint verbatim",
	truncated: "the reply must complete within the token cap"
};
/** Text of a summarizer reply, the same view streamSummary rejects on. */
function rejectedTextOf(rawOutput) {
	return rawOutput.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
}
/**
* Keep a rejected summarizer reply on disk for diagnosis: a three-line header
* (exact rejection reason, the format rule it failed, character length) then
* the reply text. The save never fails a compaction: any error, including a
* directory that cannot be created, is caught and the save is skipped.
* @param ctx - context providing the harness home for the rejects directory.
* @param sessionId - the session being compacted.
* @param seq - first seq of the span being compacted.
* @param attempt - 1 for the first attempt, 2 for the no-tools retry.
* @param reason - rejection reason, or `truncated` for a cap-cut reply.
* @param text - the rejected reply's text.
* @returns the saved file's path, or `undefined` when nothing was written.
*/
function saveRejectedSummary(ctx, sessionId, seq, attempt, reason, text) {
	let file;
	try {
		const dir = process.env.DSH_COMPACT_REJECTS_DIR ?? (typeof ctx.dshHomePath === "function" ? path.join(ctx.dshHomePath("logs"), "compaction-rejects") : void 0);
		if (dir === void 0) return void 0;
		file = path.join(dir, `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, "-")}-${seq}-${attempt}.txt`);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(file, `reason: ${reason} (${REJECTION_REASONS[reason] ?? "unknown"})\nrule: ${REJECTION_RULES[reason] ?? "unknown"}\nlength: ${text.length} characters\n${text}\n`);
	} catch {
		return void 0;
	}
	return file;
}
/** The compaction directive as the final user message of the summarizer call, with an optional trailing note. */
function compactionInstructionMessage(note) {
	return createUserMessage({
		content: [{
			type: "text",
			text: note === void 0 ? COMPACTION_INSTRUCTION : `${COMPACTION_INSTRUCTION}\n\n${note}`
		}],
		source: {
			kind: "plugin",
			plugin: "dsh-compaction-basic"
		}
	});
}
/** Framing that makes the replacement user message established context. */
const CHECKPOINT_PREAMBLE = "This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.";
/**
* Run the default cache-reusing `ctx.llm.stream()` summarization call: replay
* the conversation prefix, then append the compaction instruction as the final
* user message so the provider's warm prefix cache is reused.
* @param ctx - context providing the LLM service.
* @param config - resolved backend configuration.
* @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
* @param agent - supplies routed-model history, fallback model, and session id.
* @param signal - optional cancellation forwarded to the adapter.
* @returns safe text-only summary blocks and the exact call envelope and output.
*/
async function summarizeWithLlm(ctx, config, input, agent, signal) {
	const toolCallRetry = config.toolCallRetry ?? DEFAULT_TOOL_CALL_RETRY;
	const abortOnToolCall = toolCallRetry !== "legacy";
	const target = summarizationTarget(config, agent);
	const maxTokens = input.maxTokens ?? config.maxTokens;
	const reasoningEffort = await summarizationEffort(ctx, target, signal);
	const options = {
		provider: target.provider,
		model: target.model,
		messages: [...input.messages, compactionInstructionMessage()],
		...input.tools === void 0 ? {} : { tools: [...input.tools] },
		maxTokens,
		...reasoningEffort === void 0 ? {} : { reasoningEffort },
		sessionId: agent.session.id,
		purpose: "compaction",
		...signal === void 0 ? {} : { signal }
	};
	const diagnostics = {
		reasoningEffort: reasoningEffort ?? null,
		attempts: 1,
		rejections: [],
		rejectedFiles: [],
		toolCallRetry
	};
	const sessionEffort = input.sessionReasoningEffort ?? "default";
	// Only on the session's own route: its effort is one that model takes, and only there can its cache match.
	const sameRoute = input.sessionTarget?.provider === target.provider && input.sessionTarget?.model === target.model;
	const fullSpan = config.firstAttempt === "full-span" && input.fullMessages !== void 0 && sameRoute && (config.fullSpanAnyEffort === true || FULL_SPAN_EFFORTS.has(sessionEffort));
	if (config.firstAttempt === "full-span") diagnostics.firstAttempt = fullSpan ? "full-span" : sameRoute ? `span (session effort ${sessionEffort})` : "span (summarizer route differs from the session's)";
	let attempt = await streamSummary(ctx, fullSpan ? {
		...options,
		messages: [...input.fullMessages, compactionInstructionMessage(keptTailNote(input.keptTailQuote))],
		...input.sessionReasoningEffort == null ? {} : { reasoningEffort: input.sessionReasoningEffort }
	} : options, abortOnToolCall);
	if (attempt.abortedOnToolCall) diagnostics.abortedOnToolCall = [1];
	// A reply that only repeats the checkpoint being merged drops the newer messages: retry it once like a
	// rejected reply. If the retry repeats it again it is committed as before (the span still shrinks).
	if (attempt.rejection === void 0 && attempt.error === void 0 && repeatsInputCheckpoint(attempt.rawOutput, input.messages)) attempt = {
		...attempt,
		rejection: "unchanged"
	};
	if (attempt.rejection !== void 0) {
		const firstRejected = saveRejectedSummary(ctx, agent.session.id, input.spanStartSeq, 1, attempt.rejection, rejectedTextOf(attempt.rawOutput));
		if (firstRejected !== void 0) diagnostics.rejectedFiles.push(firstRejected);
		ctx.logger.warn(`compaction: summarizer output rejected (${attempt.rejection}, finish ${attempt.abortedOnToolCall ? "cut at tool call" : attempt.assembler.finish.kind}); retrying once`);
		const first = attempt.rejection;
		diagnostics.rejections.push(first);
		diagnostics.attempts = 2;
		if (first === "tool-call" && toolCallRetry === "same-tools") {
			// Same tools list, so the request is still a cached prefix of the conversation; only the last message changes.
			diagnostics.sameToolsRetry = true;
			attempt = await streamSummary(ctx, {
				...options,
				messages: [...input.messages, compactionInstructionMessage(SAME_TOOLS_RETRY_NOTE)]
			}, true);
			if (attempt.abortedOnToolCall) diagnostics.abortedOnToolCall.push(2);
			if (attempt.rejection === void 0 && attempt.error === void 0 && repeatsInputCheckpoint(attempt.rawOutput, input.messages)) attempt = {
				...attempt,
				rejection: "unchanged"
			};
			if (attempt.rejection === void 0 && attempt.error === void 0) return llmSummaryResult(attempt, options, maxTokens, diagnostics);
			const reason = attempt.rejection ?? (attempt.error.code === "MAX_TOKENS" ? "truncated" : "error");
			const sameToolsRejected = saveRejectedSummary(ctx, agent.session.id, input.spanStartSeq, 2, reason, rejectedTextOf(attempt.rawOutput));
			if (sameToolsRejected !== void 0) diagnostics.rejectedFiles.push(sameToolsRejected);
			diagnostics.rejections.push(reason);
			diagnostics.attempts = 3;
			ctx.logger.warn(`compaction: same-tools retry rejected (${reason}); retrying without tools`);
		}
		// The retry sends no tool schemas, so the model gets no tool-call format to answer with. The first attempt
		// keeps them to reuse the conversation's cached prefix; the retry gives that up and prefills its whole input.
		diagnostics.retryWithoutTools = true;
		attempt = await streamSummary(ctx, {
			...options,
			messages: [...input.messages, compactionInstructionMessage(retryNote(first))],
			tools: []
		});
		if (attempt.rejection === void 0 && attempt.error === void 0 && first === "unchanged" && repeatsInputCheckpoint(attempt.rawOutput, input.messages)) diagnostics.rejections.push("unchanged-committed");
		if (attempt.rejection !== void 0) {
			const retryRejected = saveRejectedSummary(ctx, agent.session.id, input.spanStartSeq, diagnostics.attempts, attempt.rejection, rejectedTextOf(attempt.rawOutput));
			if (retryRejected !== void 0) diagnostics.rejectedFiles.push(retryRejected);
			diagnostics.rejections.push(attempt.rejection);
			const errorDetail = attempt.error !== void 0 ? ` [${attempt.error.code ?? attempt.error.message}]` : "";
			return mechanicalFallbackCheckpoint(ctx, options, input, maxTokens, diagnostics, `summarizer rejected ${diagnostics.attempts === 3 ? "three times" : "twice"} (${diagnostics.rejections.join(", then ")})${errorDetail}`);
		}
	}
	if (attempt.error !== void 0) {
		if (attempt.error.code === "MAX_TOKENS") {
			const truncatedRejected = saveRejectedSummary(ctx, agent.session.id, input.spanStartSeq, diagnostics.attempts, "truncated", rejectedTextOf(attempt.rawOutput));
			if (truncatedRejected !== void 0) diagnostics.rejectedFiles.push(truncatedRejected);
			return mechanicalFallbackCheckpoint(ctx, options, input, maxTokens, diagnostics, "summarization truncated at the token cap");
		}
		attempt.error.compactionDiagnostics = diagnostics;
		throw attempt.error;
	}
	return llmSummaryResult(attempt, options, maxTokens, diagnostics);
}
/** The committed result of an accepted summarizer reply. */
function llmSummaryResult(attempt, options, maxTokens, diagnostics) {
	const { assembler, rawOutput } = attempt;
	return {
		summary: summaryText(rawOutput),
		rawOutput,
		llmStreamCall: true,
		provider: options.provider,
		model: options.model,
		maxTokens,
		diagnostics,
		...assembler.usage === void 0 ? {} : { usage: assembler.usage }
	};
}
/** Verbatim cap for each user message in a mechanical fallback checkpoint. */
const MECHANICAL_USER_MESSAGE_MAX_CHARS = 500;
/** Cap for the last assistant reply in a mechanical fallback checkpoint. */
const MECHANICAL_LAST_ASSISTANT_MAX_CHARS = 1000;
/** Most file/command entries listed in a mechanical fallback checkpoint. */
const MECHANICAL_LIST_MAX_ENTRIES = 50;
/** Most user messages a mechanical fallback checkpoint keeps: the latest ones. */
const MECHANICAL_USER_MESSAGES_MAX = 50;
/** Text that opens a harness notice delivered as a user message; such notices are not the user's words. */
const HARNESS_NOTICE_PREFIXES = [
	"<system-reminder>",
	"Time sampled",
	"Context compaction removed your todo list"
];
/** Character cap for one listed line (file path, first command line). */
const MECHANICAL_LINE_MAX_CHARS = 200;
/**
* Commit-ready mechanical fallback for the fail-closed summarizer paths
* (double rejection, token-cap truncation): instead of dropping the
* compaction, degrade to a deterministic checkpoint distilled from the span's
* own messages. The span still shrinks — the downstream shrink guard still
* applies — and the durable record carries `mechanical: true` plus the failure
* reason so a later session can tell a fallback from a real summary.
* @param ctx - context providing the logger.
* @param options - the summarizer options actually attempted (provider/model provenance).
* @param input - replayed conversation prefix to mechanically distill.
* @param maxTokens - summarizer output budget that was in effect.
* @param diagnostics - the summarizer-call diagnostics accumulated so far.
* @param reason - human-readable summarizer failure reason.
* @returns a summary result of the same shape a successful summarizer call returns.
*/
function mechanicalFallbackCheckpoint(ctx, options, input, maxTokens, diagnostics, reason) {
	ctx.logger.warn(`compaction: summarizer failed (${reason}); committing mechanical fallback checkpoint`);
	diagnostics.mechanical = true;
	diagnostics.reason = reason;
	const parts = mechanicalCheckpointParts(input.messages);
	const summaryFor = (maxUserMessages) => [{
		type: "text",
		text: mechanicalCheckpointText(parts, reason, maxUserMessages)
	}];
	return {
		summary: summaryFor(MECHANICAL_USER_MESSAGES_MAX),
		llmStreamCall: false,
		provider: options.provider,
		model: options.model,
		maxTokens,
		diagnostics,
		mechanical: true,
		reason,
		mechanicalUserMessages: Math.min(parts.userMessages.length, MECHANICAL_USER_MESSAGES_MAX),
		mechanicalSummaryFor: summaryFor
	};
}
/**
* Collect what a mechanical checkpoint keeps from the span's own messages: the
* latest earlier checkpoint's whole summary, the user's own messages (harness
* notices and earlier checkpoints excluded) up to a per-message cap, file paths
* lifted from tool calls, commands reduced to their first line, and the last
* assistant reply.
* @param messages - replayed conversation prefix (system head first, if any).
* @returns the checkpoint parts, each list in span order.
*/
function mechanicalCheckpointParts(messages) {
	const userMessages = [];
	const files = [];
	const commands = [];
	let previousSummary;
	let lastAssistant;
	for (const message of messages) {
		if (message.role === "system") continue;
		const text = messageText(message);
		if (message.role === "user") {
			const summary = checkpointSummaryText(text);
			if (summary !== void 0) previousSummary = summary;
			else if (text !== "" && !isHarnessNotice(text)) userMessages.push(truncateText(text, MECHANICAL_USER_MESSAGE_MAX_CHARS));
		} else if (message.role === "assistant" && text !== "") lastAssistant = text;
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type !== "tool-call") continue;
			let args;
			try {
				args = JSON.parse(block.arguments);
			} catch {
				continue;
			}
			if (typeof args !== "object" || args === null) continue;
			if (typeof args.file_path === "string" && args.file_path !== "") files.push(`${block.name} ${args.file_path}`);
			if (typeof args.command === "string" && args.command !== "") commands.push(truncateText(args.command.split("\n")[0], MECHANICAL_LINE_MAX_CHARS));
		}
	}
	return {
		previousSummary,
		userMessages,
		files,
		commands,
		lastAssistant
	};
}
/**
* Render a mechanical checkpoint. The earlier checkpoint's summary is always
* kept whole; only the user-message list shrinks, keeping its latest entries.
* Empty sections are omitted.
* @param parts - output of {@link mechanicalCheckpointParts}.
* @param reason - summarizer failure reason for the header.
* @param maxUserMessages - how many of the latest user messages to keep.
* @returns the mechanical checkpoint text.
*/
function mechanicalCheckpointText(parts, reason, maxUserMessages) {
	const { previousSummary, userMessages, files, commands, lastAssistant } = parts;
	const sections = [`mechanical checkpoint (summarizer failed: ${reason})`];
	if (previousSummary !== void 0) sections.push(`Previous checkpoint:\n${previousSummary}`);
	if (userMessages.length > 0 && maxUserMessages > 0) sections.push(`User messages:\n${latestLines(userMessages, maxUserMessages)}`);
	if (files.length > 0) sections.push(`Files read/edited:\n${listLines(dedupEntries(files))}`);
	if (commands.length > 0) sections.push(`Commands (first line):\n${listLines(dedupEntries(commands))}`);
	if (lastAssistant !== void 0) sections.push(`Last assistant text:\n${truncateText(lastAssistant, MECHANICAL_LAST_ASSISTANT_MAX_CHARS)}`);
	return sections.join("\n\n");
}
/** The summary inside a landed checkpoint message's text, or `undefined` when the text is not one. */
function checkpointSummaryText(text) {
	const open = text.indexOf(SUMMARY_OPEN_TAG);
	if (open === -1) return void 0;
	const start = open + SUMMARY_OPEN_TAG.length;
	const close = text.lastIndexOf(SUMMARY_CLOSE_TAG);
	return (close < start ? text.slice(start) : text.slice(start, close)).trim();
}
/** Whether a user-role text is a harness notice rather than the user's own words. */
function isHarnessNotice(text) {
	return HARNESS_NOTICE_PREFIXES.some((prefix) => text.startsWith(prefix));
}
/** Render the latest `max` entries as bullets, counting the omitted earlier ones first. */
function latestLines(entries, max) {
	const kept = entries.slice(-max);
	const omitted = entries.length - kept.length;
	return [...(omitted > 0 ? [`- … ${omitted} earlier omitted`] : []), ...kept.map((entry) => `- ${entry}`)].join("\n");
}
/** Join a message's text blocks (tolerating string content) into one trimmed text. */
function messageText(message) {
	if (typeof message.content === "string") return message.content.trim();
	return message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n").trim();
}
/** Cap text at `max` characters, marking the cut. */
function truncateText(text, max) {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}
/** Render capped list entries as bullets, counting the omitted tail. */
function listLines(entries) {
	const kept = entries.slice(0, MECHANICAL_LIST_MAX_ENTRIES);
	const omitted = entries.length - kept.length;
	return [...kept.map((entry) => `- ${entry}`), ...(omitted > 0 ? [`- … and ${omitted} more`] : [])].join("\n");
}
/** Order-preserving de-duplication for the mechanical checkpoint lists. */
function dedupEntries(entries) {
	return [...new Set(entries)];
}
/**
* Choose the summarizer's reasoning effort: `off` when the target offers it,
* so the output budget goes to the checkpoint rather than to thinking;
* otherwise the provider default.
* @param ctx - context providing the LLM service.
* @param target - exact summarization provider/model.
* @param signal - optional cancellation for capability lookup.
* @returns `"off"`, or `undefined` for the provider default.
*/
async function summarizationEffort(ctx, target, signal) {
	const efforts = (await ctx.llm.resolveModelInfo(target.provider, target.model, signal)).reasoning?.efforts ?? [];
	return efforts.some((effort) => effort.id === "off") ? "off" : void 0;
}
/**
* Whether a checkpoint reply opens with the required heading. Blank lines,
* title lines (any "#" heading other than the required one, e.g. "# Summary"
* or "## Conversation summary"), and the checkpoint opening tag echoed back by
* the model may precede it. The 2026-12-10 speed audit found format rejections
* whose only difference from a checkpoint was such a leading line; the heading
* must still be the first content line, so a reply missing the section stays
* rejected.
* @param text - the reply's text, trimmed.
* @returns true when the first content line is {@link CHECKPOINT_HEADING}.
*/
function opensCheckpoint(text) {
	const lines = text.split("\n");
	let idx = 0;
	while (idx < lines.length) {
		const line = lines[idx].trim();
		if (line.length === 0 || line === SUMMARY_OPEN_TAG || (line.startsWith("#") && !line.startsWith(CHECKPOINT_HEADING))) idx += 1;
		else break;
	}
	return idx < lines.length && lines[idx].startsWith(CHECKPOINT_HEADING);
}
/**
* The rejection reason of a summarizer reply, or `undefined` when the reply is
* a checkpoint. Same order as the checks streamSummary makes: a tool call
* wins, then `reasoning-only`/`empty`, then the `format` rule of
* {@link opensCheckpoint}. Exported for the format tests over the saved
* rejects of 2026-12-10.
* @param text - the reply's text, trimmed.
* @param hasToolCall - a tool-call block, or a tool_call tag written as text.
* @param hasReasoning - the reply carried reasoning blocks.
* @returns the rejection reason, or `undefined`.
*/
function summarizerRejection(text, hasToolCall, hasReasoning) {
	if (hasToolCall) return "tool-call";
	if (text.length === 0) return hasReasoning ? "reasoning-only" : "empty";
	if (!opensCheckpoint(text)) return "format";
	return void 0;
}
/**
* Stream one summarizer call and classify its output. A reply that is not a
* checkpoint gets a `rejection` reason so the caller can retry once:
* `tool-call` (a tool-call block, or a `<tool_call>` written as text — the
* model acting as the agent), `reasoning-only`, `empty`, or `format` (text
* that does not open with {@link CHECKPOINT_HEADING}, leading title lines
* excepted). Such a reply is never committed. A provider failure, or a
* checkpoint cut off at the cap, is returned as `error` with no rejection.
* @param ctx - context providing the LLM service.
* @param options - complete generate options.
* @returns the assembler, its blocks, the fail-closed error, and the rejection reason.
*/
async function streamSummary(ctx, options, abortOnToolCall = false) {
	const assembler = new BlockAssembler();
	let streamedText = "";
	for await (const chunk of ctx.llm.stream(options)) {
		assembler.push(chunk);
		if (!abortOnToolCall) continue;
		if (chunk.type === "text-delta") streamedText += chunk.text;
		// Leaving the loop closes the stream, which cancels the request: a reply that calls a tool is rejected
		// whatever follows, so the retry starts now instead of after the whole tool call is generated.
		if (chunk.type === "block-start" && chunk.blockType === "tool-call" || chunk.type === "tool-call-delta" || chunk.type === "block-end" && chunk.block.type === "tool-call" || streamedText.includes("<tool_call>")) return {
			assembler,
			rawOutput: assembler.blocks(),
			error: void 0,
			rejection: "tool-call",
			abortedOnToolCall: true
		};
	}
	const rawOutput = assembler.blocks();
	const error = finishError(assembler.finish);
	const text = rawOutput.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
	const hasReasoning = rawOutput.some((block) => block.type === "reasoning" && block.text.trim().length > 0);
	let rejection;
	if (error === void 0 || error.code === "MAX_TOKENS") {
		rejection = summarizerRejection(text, rawOutput.some((block) => block.type === "tool-call") || text.includes("<tool_call>"), hasReasoning);
	}
	return {
		assembler,
		rawOutput,
		error,
		rejection
	};
}
/**
* Resolve the summarizer's provider/model: the configured summarization pair,
* else the latest routed request, else the agent's own option pair.
* @param config - resolved backend configuration.
* @param agent - supplies routed-model history and fallback model.
* @returns the exact summarization target.
*/
function summarizationTarget(config, agent) {
	const header = agent.session.requestHeader()?.config;
	const latest = header?.provider && header?.model ? header : void 0;
	const summarizationProvider = config.summarizationProvider ?? "";
	const summarizationModel = config.summarizationModel ?? "";
	const configured = summarizationProvider.length === 0 || summarizationModel.length === 0 ? void 0 : {
		provider: summarizationProvider,
		model: summarizationModel
	};
	const agentTarget = agent.options.provider !== void 0 && agent.options.provider.length > 0 && agent.options.model !== void 0 && agent.options.model.length > 0 ? {
		provider: agent.options.provider,
		model: agent.options.model
	} : void 0;
	const target = configured ?? latest ?? agentTarget;
	if (target === void 0) throw new Error("no provider/model available for summarization: set both BasicCompactionConfig summarization fields, route one request, or set both AgentOptions fields");
	return {
		provider: target.provider,
		model: target.model
	};
}
/**
* Price the summarizer request for one surface span: request overhead outside
* the surface (tool schemas, framing), the system head, the span itself, and
* the appended compaction instruction.
* @param measurement - current measurement whose nodes align with the surface.
* @param headIdx - index of the system head node, or `null` without one.
* @param startIdx - inclusive first span index.
* @param endIdx - inclusive last span index.
* @param instructionTokens - price of the appended instruction message.
* @returns estimated summarizer input tokens.
*/
function summarizerInputTokens(measurement, headIdx, startIdx, endIdx, instructionTokens) {
	let tokens = Math.max(0, measurement.totalTokens - measurement.surfaceTokens) + instructionTokens;
	if (headIdx !== null) tokens += measurement.nodes[headIdx].tokens;
	for (let idx = startIdx; idx <= endIdx; idx += 1) tokens += measurement.nodes[idx].tokens;
	return tokens;
}
/**
* Shorten a selected span from its end until the summarizer has room to
* answer: the window room (contextWindow - input - safety) must reach
* {@link MIN_SUMMARY_BUDGET}. Retaining more of the tail is the only way to
* lower the summarizer's input, so the span shrinks rather than grows.
*
* budget = min(configured maxTokens, window room, span cap), where the span
* cap is the span's price minus the checkpoint framing: a summary longer than
* that cannot pass the shrink guard, so a runaway reply stops at the cap
* instead of running to the configured maximum.
*
* A span whose cap is below {@link MIN_SUMMARY_BUDGET} is too small to hold a
* checkpoint and frees too little to be worth a summarizer call, so it is
* refused (`null`); shortening it further only makes it smaller.
* @param session - session supplying authoritative surface positions.
* @param measurement - current measurement whose nodes align with the surface.
* @param range - inclusive selected span.
* @param limits - summarizer context window and configured output cap.
* @param instructionTokens - price of the appended instruction message.
* @param framingTokens - price of an empty framed checkpoint message.
* @returns the fitted span with its prices and budget, or `null`.
*/
function fitSummaryBudget(session, measurement, range, limits, instructionTokens, framingTokens) {
	const nodes = session.surface.nodes;
	const headIdx = systemHead(session, nodes[0]) === void 0 ? null : 0;
	const startIdx = nodes.indexOf(range.start);
	for (let endIdx = nodes.indexOf(range.end); endIdx >= startIdx; endIdx -= 1) {
		if (!toolPairingBalancedAfter(session, nodes[endIdx])) continue;
		const candidate = {
			start: range.start,
			end: nodes[endIdx]
		};
		if (spanIsSingleCheckpoint(session, candidate)) return null;
		const inputTokens = summarizerInputTokens(measurement, headIdx, startIdx, endIdx, instructionTokens);
		const windowRoom = limits.contextWindow - inputTokens - SUMMARY_SAFETY_TOKENS;
		if (windowRoom < MIN_SUMMARY_BUDGET) continue;
		let spanTokens = 0;
		for (let idx = startIdx; idx <= endIdx; idx += 1) spanTokens += measurement.nodes[idx].tokens;
		const spanCap = spanTokens - framingTokens;
		if (spanCap < MIN_SUMMARY_BUDGET) return null;
		const budget = Math.min(limits.maxTokens, windowRoom, spanCap);
		return {
			range: candidate,
			inputTokens,
			spanTokens,
			spanCap,
			budget,
			limitedBy: budget === spanCap ? "span" : budget === windowRoom ? "window" : "configured"
		};
	}
	return null;
}
/**
* Wrap raw summary blocks in the durable checkpoint framing.
* @param summary - safe text-only model output.
* @returns content for the synthesized replacement user message.
*/
function frameSummary(summary) {
	return [
		{
			type: "text",
			text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}`
		},
		...summary,
		{
			type: "text",
			text: SUMMARY_CLOSE_TAG
		}
	];
}
/** Map a terminal summarization finish to its fail-closed error. */
function finishError(finish) {
	switch (finish.kind) {
		case "error":
		case "aborted": {
			const error = new Error(finish.failure.message);
			error.code = finish.failure.code;
			return error;
		}
		case "max-tokens": {
			const error = /* @__PURE__ */ new Error("summarization truncated at the token cap (incomplete checkpoint)");
			error.code = "MAX_TOKENS";
			return error;
		}
		default: return;
	}
}
/** Reject visual output and keep only text before synthesizing a user message. */
function summaryText(blocks) {
	if (contentHasImage(blocks)) throw new LlmError("compaction summary cannot contain image output", "UNSUPPORTED_CONTENT");
	return blocks.filter((block) => block.type === "text");
}
//#endregion
//#region lib/types/region.js
/**
* Surface retention selection and the shared log-recorded compaction
* transaction for automatic open-turn and manual idle-session compaction.
*
* @module @deepseek-ai/dsh-compaction-basic/region
*/
/**
* Rejects a summary whose replacement boundaries are no longer the ones it was
* built from, distinguished from summarizer and shrink failures so a manual
* caller can report the two causes differently.
*/
var SurfaceChangedError = class extends Error {};
/**
* The `system/message` holding surface node 0, or `undefined` when another
* message-producing event starts the surface.
* @param session - session supplying the log behind the current surface.
* @param headSeq - seq at surface node 0 of a non-empty surface.
* @returns the system head event, or `undefined` without one.
*/
function systemHead(session, headSeq) {
	const head = session.eventAt(headSeq);
	return head.type === "system/message" ? head : void 0;
}
/**
* Resolve the next range starting at the first non-system surface node while
* retaining a priced recent tail and never splitting an assistant
* tool-call/result pair. A `system/message` at surface node 0 is never inside
* the range; without one the range starts at node 0. Earlier checkpoints,
* including those made in the currently open turn, are part of the span, so
* they merge into the next checkpoint instead of piling up; only a span that is
* a single checkpoint is refused, since re-summarizing it alone cannot shrink.
* @param session - session supplying authoritative current surface positions.
* @param measurement - unified pressure and surface measurement from the conversation meter.
* @param retainTokens - minimum recent tail budget retained verbatim.
* @returns the inclusive positional seq range to compact, or `null`.
*/
function selectCompactableRange(session, measurement, retainTokens) {
	const pricedNodes = measurement.nodes;
	if (pricedNodes.length === 0) return null;
	const surfaceNodes = session.surface.nodes;
	if (surfaceNodes.length !== pricedNodes.length || surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)) throw new Error("compaction: token-meter surface does not match the current session surface");
	const firstIdx = systemHead(session, surfaceNodes[0]) === void 0 ? 0 : 1;
	let accumulated = 0;
	let keepFromIdx = pricedNodes.length;
	for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
		accumulated += pricedNodes[index].tokens;
		keepFromIdx = index;
		if (accumulated >= retainTokens) break;
	}
	if (keepFromIdx <= firstIdx) return null;
	while (keepFromIdx > firstIdx) {
		if (toolPairingBalancedBefore(session, surfaceNodes[keepFromIdx])) break;
		keepFromIdx -= 1;
	}
	if (keepFromIdx <= firstIdx) return null;
	const range = {
		start: surfaceNodes[firstIdx],
		end: surfaceNodes[keepFromIdx - 1]
	};
	return spanIsSingleCheckpoint(session, range) ? null : range;
}
/**
* Whether a span is exactly one compaction checkpoint. That span is nothing to
* compact: re-summarizing a lone checkpoint re-emits about the same text and
* cannot pass the shrink guard. Two or more checkpoints merge into one, which
* is a real shrink, so they stay compactable.
* @param session - session supplying authoritative surface positions.
* @param range - inclusive span on the current surface.
* @returns true when the span is a single checkpoint message.
*/
function spanIsSingleCheckpoint(session, range) {
	if (range.start !== range.end) return false;
	const event = session.eventAt(range.start);
	if (event.type !== "user/message") return false;
	const source = session.deriveEventMessage(event)?.source;
	return source !== void 0 && isCompactCheckpointSource(source);
}
/**
* Run the single compaction transaction over one selected positional span.
* Selection and validation are read-only. Idle/log validation and
* `compaction/start` are synchronously adjacent, so the durable opening marker is
* the compaction lock before summarization yields. Every later failure makes
* exactly one `compaction/end` attempt; a failed close deliberately leaves the
* unmatched start detectable.
* @param dependencies - conversation meter and dynamically dispatched summarizer hook.
* @param session - session whose surface is mutated.
* @param start - inclusive first surface-node seq.
* @param end - inclusive last surface-node seq.
* @param agent - agent used by the summarizer.
* @param options - bracket owner, stability rule, and optional durability checkpoint.
* @param signal - optional summarization cancellation signal.
* @returns the successful durable compaction result.
*/
async function compactSurfaceRegion(dependencies, session, start, end, agent, options, signal) {
	if (options.owner === null) signal?.throwIfAborted();
	const selection = validateSurfaceRegion(session, start, end);
	const entryState = inspectCompactionEntryState(session);
	assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, "compaction");
	let owner;
	if (options.owner === null) {
		if (entryState.openTurn !== null) throw new ManualCompactionError("busy", "manual compaction: the session already has an open turn");
		owner = null;
	} else {
		if (entryState.openTurn === null) throw new Error("compactRegion: no open turn — automatic compaction events must be enclosed in a turn");
		owner = entryState.openTurn;
	}
	const compactionId = CompactionId(randomUUID());
	const lifecycle = {
		compactionId,
		...options.sourceCommandId === void 0 ? {} : { sourceCommandId: options.sourceCommandId },
		turn: owner
	};
	const startEvent = session.append("compaction/start", lifecycle);
	const assertStable = options.stability === "whole-surface" ? assertWholeSurfaceUnchanged : assertSelectedSpanStable;
	let failure;
	let flushFailure;
	let result;
	let closed = false;
	let closing = false;
	let stage = "summary";
	let tokensBefore;
	const traceBase = () => ({
		session: session.id,
		trigger: options.trace?.trigger ?? (options.owner === null ? "manual" : "automatic"),
		threshold: options.trace?.threshold ?? "none"
	});
	try {
		const prepared = prepareCompaction(dependencies, session, selection, options.summaryBudget);
		tokensBefore = prepared.measurement.totalTokens;
		const summarized = await summarizeCompaction(dependencies, prepared, agent, compactionId, options.sourceCommandId, signal);
		if (options.owner === null) signal?.throwIfAborted();
		assertStable(dependencies, session, summarized);
		stage = "commit";
		const pending = commitCompactionBody(session, startEvent, summarized);
		closing = true;
		const endEvent = session.append("compaction/end", {
			...lifecycle,
			...summarized.diagnostics?.retryWithoutTools === true ? { retryWithoutTools: true } : {},
			...summarized.mechanical === true ? {
				mechanical: true,
				reason: summarized.reason
			} : {}
		});
		closed = true;
		result = completeCompaction(pending, endEvent);
		const fields = {
			...traceBase(),
			seq: endEvent.seq,
			tokens: dependencies.meter.measure(session).totalTokens,
			before: tokensBefore,
			shadowed: `${summarized.start}-${summarized.end}`
		};
		if (summarized.diagnostics?.retryWithoutTools === true) dependencies.trace?.event("warn", "retry-without-tools", {
			...fields,
			rejections: summarized.diagnostics.rejections.join(","),
			...rejectedFilesField(summarized.diagnostics.rejectedFiles)
		});
		if (summarized.mechanical === true) dependencies.trace?.event("warn", "mechanical", {
			...fields,
			userMessages: summarized.mechanicalUserMessages,
			reason: summarized.reason,
			...rejectedFilesField(summarized.diagnostics?.rejectedFiles)
		});
		dependencies.trace?.event("info", "compacted", fields);
	} catch (error) {
		failure = {
			error,
			stage: closing ? "commit" : stage
		};
		if (!closing) {
			closing = true;
			try {
				const diagnostics = compactionDiagnostics(options.summaryBudget, error?.compactionDiagnostics);
				const failEvent = session.append("compaction/end", {
					...lifecycle,
					error: errorChain(error),
					...error?.compactionDiagnostics?.retryWithoutTools === true ? { retryWithoutTools: true } : {},
					...diagnostics === void 0 ? {} : { diagnostics }
				});
				closed = true;
				const fields = {
					...traceBase(),
					seq: failEvent.seq,
					tokens: dependencies.meter.measure(session).totalTokens,
					shadowed: `${start}-${end}`
				};
				if (error?.compactionDiagnostics?.retryWithoutTools === true) dependencies.trace?.event("warn", "retry-without-tools", {
					...fields,
					rejections: error.compactionDiagnostics.rejections?.join(","),
					...rejectedFilesField(error.compactionDiagnostics.rejectedFiles)
				});
				dependencies.trace?.event("warn", "failed", {
					...fields,
					error: errorChain(error)
				});
			} catch (closeError) {
				failure = {
					error: closeError,
					stage: "commit"
				};
			}
		}
	}
	if (closed && options.flush !== void 0) try {
		await options.flush();
	} catch (error) {
		flushFailure = error;
	}
	if (options.owner === null) signal?.throwIfAborted();
	if (failure !== void 0) {
		if (options.owner === null) throwManualFailure(failure);
		throw failure.error;
	}
	if (flushFailure !== void 0) throw new ManualCompactionError("persistence", "manual compaction durability checkpoint failed", { cause: flushFailure });
	/* v8 ignore next -- every path without a result records and throws a failure above. */
	if (result === void 0) throw new Error("compaction committed without a result");
	return result;
}
/** Classify one closed manual attempt without weakening cancellation precedence. */
function throwManualFailure(failure) {
	if (failure.stage === "commit") throw new ManualCompactionError("commit", "manual compaction did not commit cleanly", { cause: failure.error });
	if (failure.error instanceof SurfaceChangedError) throw new ManualCompactionError("changed", "the compacted history changed during manual compaction", { cause: failure.error });
	throw new ManualCompactionError("summary", "manual compaction could not produce a smaller summary", { cause: failure.error });
}
/**
* Reject a durable unmatched compaction marker unless a later constructor-seed
* boundary proves that its owner belongs to an earlier session lifecycle.
* @param unmatchedCompactionStart - latest unmatched opening marker, if any.
* @param latestEndSeedSeq - newest constructor-seed boundary, if any.
* @param stage - operation label included in the busy diagnostic.
*/
function assertCompactionInactive(unmatchedCompactionStart, latestEndSeedSeq, stage) {
	if (unmatchedCompactionStart === void 0 || latestEndSeedSeq !== void 0 && latestEndSeedSeq > unmatchedCompactionStart.seq) return;
	throw new ManualCompactionError("busy", `${stage}: compaction already in progress; the session compaction lock is already active`);
}
/**
* Recheck the durable compaction lock after an asynchronous policy decision.
* @param session - session whose latest marker state is inspected.
* @param stage - operation label included in the busy diagnostic.
*/
function assertNoActiveCompaction(session, stage) {
	const entryState = inspectCompactionEntryState(session);
	assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, stage);
}
/** Validate one requested surface-position span before asynchronous work begins. */
function validateSurfaceRegion(session, start, end) {
	const nodes = session.surface.nodes;
	const startIdx = nodes.indexOf(start);
	const endIdx = nodes.indexOf(end);
	if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`);
	if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`);
	if (startIdx > endIdx) throw new Error(`compactRegion: start seq ${start} (position ${startIdx}) is after end seq ${end} (position ${endIdx}) on the surface`);
	if (!toolPairingBalancedBefore(session, nodes[startIdx])) throw new Error(`compactRegion: start seq ${start} is not a balanced boundary (would split a step's tool-call/result pair)`);
	if (!toolPairingBalancedAfter(session, nodes[endIdx])) throw new Error(`compactRegion: end seq ${end} is not a balanced boundary (would split a step, or the step is still open)`);
	return {
		start,
		end,
		startIdx,
		endIdx,
		shadowedSeqs: nodes.slice(startIdx, endIdx + 1)
	};
}
/** Snapshot pricing and replay input for a validated surface range; `summaryBudget.maxTokens` caps the summarizer's output. */
function prepareCompaction(dependencies, session, selection, summaryBudget) {
	const input = buildSummarizationInput(session, selection.shadowedSeqs);
	const measurement = dependencies.meter.measure(session);
	const selectedNodes = measurement.nodes.slice(selection.startIdx, selection.endIdx + 1);
	if (selectedNodes.length !== selection.shadowedSeqs.length || selectedNodes.some((node, index) => node.seq !== selection.shadowedSeqs[index])) throw new SurfaceChangedError("compaction: selected surface changed before summarization began");
	return {
		...selection,
		measurement,
		selectedNodes,
		shadowedTokenCount: selectedNodes.reduce((total, node) => total + node.heuristicTokens, 0),
		shadowedRouteTokenCount: selectedNodes.reduce((total, node) => total + node.tokens, 0),
		...summaryBudget === void 0 ? {} : { summaryBudget },
		input: {
			...input,
			spanStartSeq: selection.start,
			...summaryBudget === void 0 ? {} : { maxTokens: summaryBudget.maxTokens }
		}
	};
}
/** Run the summarizer and frame its replacement checkpoint. */
async function summarizeCompaction(dependencies, prepared, agent, compactionId, sourceCommandId, signal) {
	let summaryResult = await dependencies.summarize(prepared.input, agent, signal);
	const frame = (summary) => createUserMessage({
		content: frameSummary(summary),
		source: compactCheckpointSource(compactionId, sourceCommandId)
	});
	let checkpointMessage = frame(summaryResult.summary);
	let framedSummaryTokenCount = dependencies.meter.estimateMessage(checkpointMessage);
	// A mechanical checkpoint that does not fit drops its oldest user messages, never the earlier checkpoint's summary.
	if (summaryResult.mechanical === true && summaryResult.mechanicalSummaryFor !== void 0) {
		for (let keep = summaryResult.mechanicalUserMessages - 1; keep >= 0 && framedSummaryTokenCount >= prepared.shadowedRouteTokenCount; keep -= 1) {
			const summary = summaryResult.mechanicalSummaryFor(keep);
			checkpointMessage = frame(summary);
			framedSummaryTokenCount = dependencies.meter.estimateMessage(checkpointMessage);
			summaryResult = {
				...summaryResult,
				summary,
				mechanicalUserMessages: keep
			};
		}
	}
	if (framedSummaryTokenCount >= prepared.shadowedRouteTokenCount) {
		const error = new Error(`summary is not smaller than the shadowed content (${framedSummaryTokenCount} estimated framed tokens >= ${prepared.shadowedRouteTokenCount})`);
		error.compactionDiagnostics = {
			...summaryResult.diagnostics,
			framedSummaryTokens: framedSummaryTokenCount,
			shadowedRouteTokens: prepared.shadowedRouteTokenCount,
			...summaryResult.usage?.outputTokens === void 0 ? {} : { outputTokens: summaryResult.usage.outputTokens }
		};
		throw error;
	}
	return {
		...prepared,
		...summaryResult,
		checkpointMessage
	};
}
/** Reject a summary prepared against any earlier surface generation. */
function assertWholeSurfaceUnchanged(dependencies, session, prepared) {
	if (!isDeepStrictEqual(dependencies.meter.measure(session).nodes, prepared.measurement.nodes)) throw new SurfaceChangedError("compaction: session surface changed during summarization");
}
/**
* Require only that the selected span remain the same present, contiguous,
* equally priced, balanced replacement target. Nodes added outside it remain
* visible and do not invalidate the summary.
*/
function assertSelectedSpanStable(dependencies, session, prepared) {
	let current;
	try {
		current = validateSurfaceRegion(session, prepared.start, prepared.end);
	} catch (error) {
		throw new SurfaceChangedError("compaction: the selected span is no longer a valid replacement target", { cause: error });
	}
	if (!isDeepStrictEqual([...current.shadowedSeqs], [...prepared.shadowedSeqs])) throw new SurfaceChangedError("compaction: the selected span changed during summarization");
	if (!isDeepStrictEqual(dependencies.meter.measure(session).nodes.slice(current.startIdx, current.endIdx + 1), prepared.selectedNodes)) throw new SurfaceChangedError("compaction: the selected span was rewritten during summarization");
}
/** Append one completed summary record and replacement body without yielding. */
function commitCompactionBody(session, startEvent, summarized) {
	const { start, end, shadowedSeqs, shadowedTokenCount, summary, provider, model, maxTokens, usage, checkpointMessage } = summarized;
	const diagnostics = compactionDiagnostics(summarized.summaryBudget, summarized.diagnostics);
	const callProvenance = summarized.llmStreamCall === true ? {
		rawOutput: summarized.rawOutput,
		llmStreamCall: true
	} : summarized.rawOutput === void 0 ? {} : { rawOutput: summarized.rawOutput };
	const summaryEvent = session.append("compaction/summary", {
		compactionId: startEvent.data.compactionId,
		...startEvent.data.sourceCommandId === void 0 ? {} : { sourceCommandId: startEvent.data.sourceCommandId },
		summary,
		...callProvenance,
		shadowedRange: {
			start,
			end
		},
		shadowedSeqs: [...shadowedSeqs],
		shadowedTokenCount,
		provider,
		model,
		...maxTokens === void 0 ? {} : { maxTokens },
		...usage === void 0 ? {} : { usage },
		...diagnostics === void 0 ? {} : { diagnostics }
	});
	session.append("user/message", checkpointMessage, {
		surfaceOp: {
			op: "replace",
			startSeq: start,
			endSeq: end
		},
		sourceEventSeqs: [
			startEvent.seq,
			summaryEvent.seq,
			...shadowedSeqs
		]
	});
	return {
		compactionId: startEvent.data.compactionId,
		...startEvent.data.sourceCommandId === void 0 ? {} : { sourceCommandId: startEvent.data.sourceCommandId },
		startSeq: startEvent.seq,
		summarySeq: summaryEvent.seq,
		summary,
		shadowedRange: {
			start,
			end
		},
		shadowedSeqs: [...shadowedSeqs],
		shadowedTokenCount
	};
}
/**
* Evidence recorded in the session log (ctx.logger output does not reach the
* web log): the summarizer budget and how it was derived, the reasoning
* effort sent, attempts made, and any rejected replies.
* @param summaryBudget - budget chosen for the span, when one was fitted.
* @param call - summarizer-call diagnostics, when the summarizer reported them.
* @returns a JSON-serializable record, or `undefined` when neither is known.
*/
function compactionDiagnostics(summaryBudget, call) {
	if (summaryBudget === void 0 && call === void 0) return void 0;
	return {
		...summaryBudget === void 0 ? {} : { budget: summaryBudget },
		...call ?? {}
	};
}
/** Attach the successfully appended close event to a pending result. */
function completeCompaction(pending, endEvent) {
	return {
		...pending,
		endSeq: endEvent.seq
	};
}
/**
* Reconstruct the last routed request's cacheable prefix for the shadowed
* region: the system prompt held by the `system/message` at surface node 0,
* the header's tool schemas, then the region's own derived messages in surface
* order. The summarizer appends only the compaction instruction after this, so
* the call is a genuine prefix of the conversation and reuses the provider's
* KV cache. A surface without a system head, or whose head projects to no
* message, contributes no leading system message.
* @param session - session supplying the surface head, request header, and per-node projection.
* @param shadowedSeqs - the surface-node seqs, in order, being compacted.
* @returns the replayed conversation prefix to condense.
*/
function buildSummarizationInput(session, shadowedSeqs) {
	const header = session.requestHeader();
	const head = systemHead(session, session.surface.nodes[0]);
	const system = head === void 0 ? null : session.deriveEventMessage(head);
	const regionMessages = shadowedSeqs.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter((message) => message !== null);
	return {
		...header?.tools === void 0 ? {} : { tools: header.tools },
		messages: system === null ? regionMessages : [system, ...regionMessages],
		// The whole conversation as a routed request sends it, for firstAttempt "full-span", and where its kept tail starts.
		fullMessages: session.surface.nodes.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter((message) => message !== null),
		...keptTailQuoteOf(session, shadowedSeqs),
		...header?.config?.reasoningEffort == null ? {} : { sessionReasoningEffort: header.config.reasoningEffort },
		...header?.config?.provider && header?.config?.model ? { sessionTarget: { provider: header.config.provider, model: header.config.model } } : {}
	};
}
/** The quote of the first surface message after the compacted span, if one projects to a message. */
function keptTailQuoteOf(session, shadowedSeqs) {
	const nodes = session.surface.nodes;
	const after = nodes.indexOf(shadowedSeqs.at(-1));
	for (const seq of after < 0 ? [] : nodes.slice(after + 1)) {
		const message = session.deriveEventMessage(session.eventAt(seq));
		if (message !== null) return { keptTailQuote: messageQuote(message) };
	}
	return {};
}
/** Inspect open-turn, unmatched-compaction, and latest seed-boundary state independently. */
function inspectCompactionEntryState(session) {
	let openTurn = null;
	let openTurnStateKnown = false;
	let unmatchedCompactionStart;
	let compactionEntryStateKnown = false;
	let latestEndSeedSeq;
	for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
		const event = session.eventAt(SessionSeq(seq));
		if (latestEndSeedSeq === void 0 && event.type === "session/end-seed") latestEndSeedSeq = event.seq;
		if (!compactionEntryStateKnown) {
			if (event.type === "compaction/start") {
				unmatchedCompactionStart = event;
				compactionEntryStateKnown = true;
			} else if (event.type === "compaction/end") compactionEntryStateKnown = true;
		}
		if (!openTurnStateKnown) {
			if (event.type === "turn/start") {
				openTurn = event.data.turn;
				openTurnStateKnown = true;
			} else if (event.type === "turn/end") openTurnStateKnown = true;
		}
		if (openTurnStateKnown && compactionEntryStateKnown && latestEndSeedSeq !== void 0) break;
	}
	return {
		openTurn,
		unmatchedCompactionStart,
		latestEndSeedSeq
	};
}
//#endregion
//#region lib/types/index.js
/**
* Basic replay-aware compaction backend.
*
* @module @deepseek-ai/dsh-compaction-basic
*/
/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(session) {
	const config = session.requestHeader()?.config;
	if (config === void 0 || !config.provider || !config.model) return;
	return {
		provider: config.provider,
		model: config.model
	};
}
/** Resolve the conversation target used to select an optional policy override. */
function conversationTarget(agent) {
	const routed = routedTarget(agent.session);
	if (routed !== void 0) return routed;
	if (agent.options.provider === void 0 || agent.options.provider.length === 0 || agent.options.model === void 0 || agent.options.model.length === 0) return void 0;
	return {
		provider: agent.options.provider,
		model: agent.options.model
	};
}
const thresholdRatioSchema = z.number();
const outputReserveTokensSchema = z.number().step(1).min(0);
const safetyMarginTokensSchema = z.number().step(1).min(0);
const retainRatioSchema = z.number();
const retainTokensSchema = z.number().step(1).min(0);
const summarizationProviderSchema = z.string();
const summarizationModelSchema = z.string();
const maxTokensSchema = z.number().step(1).min(1);
const compactionRetriesSchema = z.number().step(1).min(0);
const maxOverflowRetriesSchema = z.number().step(1).min(0);
const modelPolicy = z.object({
	provider: z.string().required(),
	model: z.string().required(),
	thresholdRatio: thresholdRatioSchema,
	outputReserveTokens: outputReserveTokensSchema,
	safetyMarginTokens: safetyMarginTokensSchema,
	retainRatio: retainRatioSchema,
	retainTokens: retainTokensSchema,
	summarizationProvider: summarizationProviderSchema,
	summarizationModel: summarizationModelSchema,
	maxTokens: maxTokensSchema,
	compactionRetries: compactionRetriesSchema,
	maxOverflowRetries: maxOverflowRetriesSchema
});
/**
* Logger plus append-only trace file, one `<ISO time> <LEVEL> [compaction-select] <event> key=value ...` line per
* entry. A failing file write is reported once through the logger and never fails a compaction.
* @param ctx - context providing the logger and, for a relative path, `dshHomePath`.
* @param traceFile - absolute path, or a path relative to the DeepSeek Harness home.
* @returns the resolved file and its `write(level, message)` / `event(level, name, fields)` methods.
*/
function createTrace(ctx, traceFile) {
	let file = traceFile;
	if (!path.isAbsolute(file)) {
		if (typeof ctx.dshHomePath !== "function") throw new TypeError("BasicCompactionConfig: traceFile is relative but the host provides no dshHomePath");
		file = ctx.dshHomePath(file);
	}
	let writeFailed = false;
	const write = (level, message) => {
		const line = `[compaction-select] ${message}`;
		ctx.logger[level](line);
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.appendFileSync(file, `${(/* @__PURE__ */ new Date()).toISOString()} ${level.toUpperCase()} ${line}\n`);
		} catch (error) {
			if (!writeFailed) ctx.logger.warn(`[compaction-select] cannot write trace file ${file}: ${error instanceof Error ? error.message : String(error)}`);
			writeFailed = true;
		}
	};
	return {
		file,
		write,
		event: (level, name, fields) => write(level, `${name} ${traceFields(fields)}`)
	};
}
/** The saved-rejected-replies trace field; omitted entirely when nothing was saved. */
function rejectedFilesField(rejectedFiles) {
	return rejectedFiles?.length > 0 ? { rejectedFiles: rejectedFiles.join(",") } : {};
}
/** Render trace fields as `key=value`, quoting values that contain whitespace or quotes; `undefined` fields are omitted. */
function traceFields(fields) {
	return Object.entries(fields).filter(([, value]) => value !== void 0).map(([key, value]) => {
		const text = String(value);
		return `${key}=${/[\s"]/.test(text) ? JSON.stringify(text) : text}`;
	}).join(" ");
}
/** Seq of the session's last surface node, the position a skip is reported at. */
function lastSurfaceSeq(session) {
	const nodes = session.surface.nodes;
	return nodes.length === 0 ? void 0 : nodes[nodes.length - 1];
}
/**
* Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
* retention, cited source events, and summary-convergence pricing.
*
* `summarize()` is the sole subclass customization hook; the replay and durable
* mutation strategy stays fixed so every pricing decision uses the singleton
* token meter.
*/
var BasicCompactionEngine = class extends CompactionEngine {
	static inject = [
		"llm",
		"tokenMeter",
		"sessions"
	];
	static Config = z.object({
		thresholdRatio: thresholdRatioSchema,
		outputReserveTokens: outputReserveTokensSchema,
		safetyMarginTokens: safetyMarginTokensSchema,
		retainRatio: retainRatioSchema,
		retainTokens: retainTokensSchema,
		summarizationProvider: summarizationProviderSchema,
		summarizationModel: summarizationModelSchema,
		maxTokens: maxTokensSchema,
		compactionRetries: compactionRetriesSchema,
		maxOverflowRetries: maxOverflowRetriesSchema,
		modelPolicies: z.array(modelPolicy),
		auto: z.boolean(),
		traceFile: z.string(),
		toolCallRetry: z.union(TOOL_CALL_RETRY_MODES),
		firstAttempt: z.union(FIRST_ATTEMPT_MODES),
		fullSpanAnyEffort: z.boolean()
	});
	/** Resolved and validated compaction configuration. */
	config;
	/** Append-only trace of compactions, failures, retries, fallbacks, and skips. */
	trace;
	warnedPressureConfigTargets = /* @__PURE__ */ new Set();
	overflowRetries = /* @__PURE__ */ new WeakMap();
	overflowAgents = /* @__PURE__ */ new WeakMap();
	constructor(ctx, config = {}) {
		super(ctx);
		this.config = resolveConfig(config);
		this.trace = createTrace(ctx, this.config.traceFile);
		this.trace.write("info", `loaded trace=${this.trace.file}`);
		if (this.config.auto) this._registerAutomaticCompaction();
	}
	/**
	* Register automatic between-step pressure and model-request overflow
	* recovery. `compactIfNeeded` stays dynamically dispatched so subclass
	* overrides are honored at event time.
	*/
	_registerAutomaticCompaction() {
		const { ctx } = this;
		const logResult = (result, trigger) => {
			ctx.logger.info(`compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes (seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, ~${result.shadowedTokenCount} tokens)`);
		};
		ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
			if (!signal.aborted) try {
				const result = await this.compactIfNeeded(agent, "pressure", signal);
				if (result !== null) logResult(result, "step pressure");
			} catch (error) {
				if (error instanceof TargetPressureConfigError) {
					if (this.warnedPressureConfigTargets.has(error.targetKey)) return next();
					this.warnedPressureConfigTargets.add(error.targetKey);
				}
				const message = error instanceof Error ? error.message : String(error);
				ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`);
			}
			return next();
		});
		ctx.on("agent/status", ({ agent, status }) => {
			if (status === "idle") this.overflowRetries.delete(agent);
		});
		ctx.on("session/event", (session, event) => {
			if (event.type !== "assistant/message") return;
			const agent = this.overflowAgents.get(session);
			if (agent !== void 0) this.overflowRetries.delete(agent);
		});
		ctx.on("agent/request-error", async ({ agent, failure, signal }, next) => {
			if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next();
			this.overflowAgents.set(agent.session, agent);
			const target = routedTarget(agent.session);
			if (target === void 0) return next();
			const policy = resolveTargetPolicy(this.config, target);
			const retries = this.overflowRetries.get(agent) ?? 0;
			if (retries >= policy.maxOverflowRetries) return next();
			const generation = agent.session.surface.replaceGeneration;
			let result;
			try {
				result = await this.compactIfNeeded(agent, "context-overflow", signal);
			} catch (recoveryError) {
				const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
				if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
					ctx.logger.warn(`context-overflow compaction failed after durable surface progress: ${message}; retrying from the replacement surface`);
					this.overflowRetries.set(agent, retries + 1);
					return { kind: "retry" };
				}
				ctx.logger.warn(`context-overflow compaction failed: ${message}; ${signal.aborted ? "cancellation prevents retry" : "preserving the original request error"}`);
				return next();
			}
			if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return next();
			if (result !== null) logResult(result, "context overflow recovery");
			this.overflowRetries.set(agent, retries + 1);
			return { kind: "retry" };
		});
	}
	/**
	* Summarize the replayed conversation region through a direct one-shot
	* `ctx.llm.stream()` call whose prefix reuses the conversation's own system
	* prompt, tools, and messages so the provider's KV cache is not invalidated.
	* Override this sole hook for a template or remote summarizer.
	* @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
	* @param agent - supplies routed-model history, fallback model, and session id.
	* @param signal - optional cancellation forwarded to the adapter.
	* @returns safe text summary blocks and the exact auxiliary call envelope and output;
	* on double rejection or token-cap truncation, a mechanical fallback
	* checkpoint of the same shape (`mechanical: true` plus the failure reason).
	*/
	async summarize(input, agent, signal) {
		const target = conversationTarget(agent);
		const config = target === void 0 ? this.config : resolveTargetPolicy(this.config, target);
		return summarizeWithLlm(this.ctx, config, input, agent, signal);
	}
	/**
	* Compact for replayed step-boundary pressure or one provider-confirmed context
	* overflow. Both triggers price the latest durable routed request envelope;
	* overflow bypasses the normal threshold and retained-tail policy so it can
	* force one useful balanced reduction.
	* @param agent - agent whose latest durable routed request is measured.
	* @param trigger - normal step-boundary pressure or context-overflow recovery.
	* @param signal - live turn cancellation signal forwarded to summarization.
	* @returns the latest summary compaction result, or `null` when no summary ran.
	*/
	async compactIfNeeded(agent, trigger, signal) {
		const target = routedTarget(agent.session);
		if (target === void 0) return null;
		const policy = resolveTargetPolicy(this.config, target);
		const meter = this.ctx.tokenMeter;
		let measurement = meter.measure(agent.session);
		switch (trigger) {
			case "context-overflow": break;
			case "pressure": break;
			/* v8 ignore next -- closed-union exhaustiveness guard */
			default: assertNever(trigger, "compaction trigger");
		}
		const prune = this.ctx.get("toolResultPruner");
		if (trigger === "context-overflow") {
			if (prune !== void 0) {
				prune.pruneSession(agent.session);
				measurement = meter.measure(agent.session);
			}
			const range = selectCompactableRange(agent.session, measurement, 0);
			if (range === null) return null;
			const overflowTrace = {
				trigger: "context-overflow",
				threshold: "overflow"
			};
			const fitted = await this.fitSummaryRange(agent, range, signal, overflowTrace);
			if (fitted === null) return null;
			return this.compactRegion(fitted.range.start, fitted.range.end, agent, signal, fitted.budget, overflowTrace);
		}
		const context = (await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)).context;
		assertNoActiveCompaction(agent.session, "automatic pressure compaction");
		const targetKey = `${target.provider}/${target.model}`;
		if (context === void 0) throw new TargetPressureConfigError(targetKey, `compaction-basic: no context capacity for ${targetKey}; configure contextWindow on that adapter model`);
		const spec = resolveCompactSpec(policy, context.contextWindow);
		if (measurement.totalTokens < spec.thresholdTokens) return null;
		if (prune !== void 0) {
			prune.pruneSession(agent.session);
			measurement = meter.measure(agent.session);
		}
		if (measurement.totalTokens < spec.thresholdTokens) return null;
		const pressureTrace = {
			trigger: "pressure",
			threshold: spec.thresholdTokens
		};
		const traceSkip = (level, reason, attempts) => this.trace.event(level, "skip", {
			session: agent.session.id,
			seq: lastSurfaceSeq(agent.session),
			...pressureTrace,
			tokens: measurement.totalTokens,
			reason,
			attempts
		});
		let result = null;
		for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
			const range = selectCompactableRange(agent.session, measurement, spec.retainTokens);
			const fitted = range === null ? null : await this.fitSummaryRange(agent, range, signal, pressureTrace);
			if (fitted === null) {
				if (result === null) {
					this.ctx.logger.info(`compaction (step pressure): nothing to compact (${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens}; only a single checkpoint or the retained tail remains)`);
					traceSkip("info", "nothing-to-compact", attempt);
					return null;
				}
				this.ctx.logger.warn(`compaction (step pressure): nothing left to compact after ${attempt} attempt(s); stopping retries at ${measurement.totalTokens} estimated tokens (threshold ${spec.thresholdTokens})`);
				traceSkip("warn", "nothing-left", attempt);
				return result;
			}
			result = await this.compactRegion(fitted.range.start, fitted.range.end, agent, signal, fitted.budget, pressureTrace);
			measurement = meter.measure(agent.session);
			if (measurement.totalTokens < spec.thresholdTokens) return result;
		}
		traceSkip("warn", "still-above-threshold", spec.compactionRetries + 1);
		throw new Error(`compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts (${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`);
	}
	/**
	* Compact one inclusive positional range from the agent-owned surface using
	* the effective token meter for all retention and shrink pricing.
	* @param start - inclusive first surface-node seq.
	* @param end - inclusive last surface-node seq.
	* @param agent - owner of the target session, used by the summarizer.
	* @param signal - optional summarization cancellation signal.
	* @param summaryBudget - optional budget record whose `maxTokens` replaces the configured cap.
	* @param trace - optional trigger and threshold written to the trace file with the outcome.
	* @returns the successful durable compaction result.
	*/
	async compactRegion(start, end, agent, signal, summaryBudget, trace) {
		return compactSurfaceRegion(this.regionDependencies(), agent.session, start, end, agent, {
			owner: "current-turn",
			stability: "whole-surface",
			...summaryBudget === void 0 ? {} : { summaryBudget },
			...trace === void 0 ? {} : { trace }
		}, signal);
	}
	/**
	* Size the summarizer's output budget for one selected span and shorten the
	* span when the budget would fall below {@link MIN_SUMMARY_BUDGET}. Logs the
	* computed budget. Without a known context window the configured maxTokens
	* is used unchanged.
	* @param agent - agent whose session and routed policy are used.
	* @param range - inclusive selected span.
	* @param signal - optional cancellation for model-capacity lookup.
	* @param trace - optional trigger and threshold written to the trace file when no span fits.
	* @returns the span to compact with its budget record, or `null` when no balanced prefix fits.
	*/
	async fitSummaryRange(agent, range, signal, trace) {
		const target = conversationTarget(agent);
		const config = target === void 0 ? this.config : resolveTargetPolicy(this.config, target);
		const summaryTarget = summarizationTarget(config, agent);
		const context = (await this.ctx.llm.resolveModelInfo(summaryTarget.provider, summaryTarget.model, signal)).context;
		if (context === void 0) {
			this.ctx.logger.info(`compaction budget: maxTokens=${config.maxTokens} (configured; no context window known for ${summaryTarget.provider}/${summaryTarget.model})`);
			return {
				range,
				budget: {
					maxTokens: config.maxTokens,
					source: "configured",
					configuredMaxTokens: config.maxTokens
				}
			};
		}
		const limits = {
			contextWindow: context.contextWindow,
			maxTokens: config.maxTokens
		};
		const meter = this.ctx.tokenMeter;
		const instructionTokens = meter.estimateMessage(compactionInstructionMessage());
		const framingTokens = meter.estimateMessage(createUserMessage({
			content: frameSummary([]),
			source: {
				kind: "plugin",
				plugin: "compact"
			}
		}));
		const measurement = meter.measure(agent.session);
		const fitted = fitSummaryBudget(agent.session, measurement, range, limits, instructionTokens, framingTokens);
		if (fitted === null) {
			this.ctx.logger.warn(`compaction budget: no balanced span from seq ${range.start} has both window room and a span cap >= ${MIN_SUMMARY_BUDGET} tokens (window ${limits.contextWindow}, safety ${SUMMARY_SAFETY_TOKENS}); skipping`);
			this.trace.event("warn", "skip", {
				session: agent.session.id,
				seq: lastSurfaceSeq(agent.session),
				trigger: trace?.trigger ?? "manual",
				threshold: trace?.threshold ?? "none",
				tokens: measurement.totalTokens,
				reason: "no-balanced-span",
				start: range.start,
				window: limits.contextWindow
			});
			return null;
		}
		const shortened = fitted.range.end === range.end ? "" : `; span shortened to seqs ${fitted.range.start}-${fitted.range.end} (was ${range.start}-${range.end})`;
		this.ctx.logger.info(`compaction budget: maxTokens=${fitted.budget} = min(configured ${limits.maxTokens}, window ${limits.contextWindow} - input ~${fitted.inputTokens} - safety ${SUMMARY_SAFETY_TOKENS}, span ~${fitted.spanTokens} - framing ${framingTokens}) [${fitted.limitedBy}]${shortened}`);
		return {
			range: fitted.range,
			budget: {
				maxTokens: fitted.budget,
				source: "fitted",
				configuredMaxTokens: limits.maxTokens,
				contextWindow: limits.contextWindow,
				inputTokens: fitted.inputTokens,
				safetyTokens: SUMMARY_SAFETY_TOKENS,
				minBudget: MIN_SUMMARY_BUDGET,
				spanTokens: fitted.spanTokens,
				framingTokens,
				spanCap: fitted.spanCap,
				limitedBy: fitted.limitedBy,
				...fitted.range.end === range.end ? {} : { shortenedFrom: {
					start: range.start,
					end: range.end
				} }
			}
		};
	}
	/**
	* Force one useful idle-session compaction below the pressure threshold, and
	* resolve only after its standalone marker pair is durably checkpointed.
	* @param agent - idle agent whose next-turn admission this call reserves.
	* @param signal - cancellation scoped to this compaction request.
	* @param sourceCommandId - initiating command identity for presentation correlation.
	* @returns the committed result, or `null` when no safe useful range exists.
	*/
	compactNow(agent, signal, sourceCommandId) {
		signal.throwIfAborted();
		try {
			return agent.runMaintenance(async (agentSignal) => {
				const operationSignal = AbortSignal.any([agentSignal, signal]);
				try {
					operationSignal.throwIfAborted();
					const range = selectCompactableRange(agent.session, this.ctx.tokenMeter.measure(agent.session), 0);
					const fitted = range === null ? null : await this.fitSummaryRange(agent, range, operationSignal);
					if (fitted === null) {
						this.ctx.logger.info("manual compaction: nothing to compact (empty history, or a single checkpoint)");
						return null;
					}
					return await compactSurfaceRegion(this.regionDependencies(), agent.session, fitted.range.start, fitted.range.end, agent, {
						owner: null,
						stability: "selected-span",
						summaryBudget: fitted.budget,
						...sourceCommandId === void 0 ? {} : { sourceCommandId },
						flush: async () => {
							await this.ctx.sessions.flush(agent.session);
						}
					}, operationSignal);
				} catch (error) {
					if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) throw new ManualCompactionError("cancelled", "manual compaction was cancelled", { cause: error });
					operationSignal.throwIfAborted();
					throw error;
				}
			});
		} catch (error) {
			throw new ManualCompactionError("busy", "manual compaction requires an idle agent with no waking queued work", { cause: error });
		}
	}
	/** Bind the effective token meter and dynamically dispatched summarizer hook. */
	regionDependencies() {
		return {
			meter: this.ctx.tokenMeter,
			summarize: (input, owner, abort) => this.summarize(input, owner, abort),
			trace: this.trace
		};
	}
};
//#endregion
export { BasicCompactionEngine, BasicCompactionEngine as default, summarizerRejection };
