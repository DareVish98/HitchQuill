import type {
	ContextLimitLayers,
	ContextLimits,
	ContextUsage,
	EffectiveContextLimits,
	Message,
} from "@hitchquill/protocol";
import { estimateTokens } from "./session-store.js";

const KNOWN_MODELS: Array<{
	pattern: RegExp;
	contextWindow: number;
	outputLimit: number;
}> = [
	// Official model cards are the fallback when an endpoint does not expose
	// limits in discovery. Keep versioned families ahead of older patterns.
	{
		pattern: /gpt[-_]?6(?:[-_.]?1)?(?:[-_.]|$)/i,
		contextWindow: 1_050_000,
		outputLimit: 128_000,
	},
	// Databricks endpoint names version GPT-5 inconsistently (gpt5, gpt_5,
	// gpt-5_1, gpt-5_6-sol, gpt-5-mini, ...) — matching only literal "gpt-5."
	// or "gpt-5-" missed nearly every real endpoint name and silently fell
	// back to the 32k default window, understating these models' actual
	// (much larger) context by an order of magnitude.
	{
		pattern: /gpt[-_]?5(?:[-_.]|$)/i,
		contextWindow: 400_000,
		outputLimit: 128_000,
	},
	{ pattern: /gpt-4\.1/i, contextWindow: 1_047_576, outputLimit: 32_768 },
	// Databricks aliases (team_claude-opus-5-5, databricks-claude-
	// opus-5-5) otherwise fell back to the 32k default window. Opus, Sonnet
	// and Haiku 5.5 were all confirmed against the endpoint's own validation
	// errors: "prompt is too long: N tokens > 1000000 maximum" and
	// "max_tokens … 128000, which is the maximum allowed".
	{
		pattern: /claude[-_](?:opus|sonnet|haiku)[-_]5[-_.]5(?:[-_.]|$)/i,
		contextWindow: 1_000_000,
		outputLimit: 128_000,
	},
	// Conservative fallbacks for other, unconfirmed Claude 4.x/5.x aliases so they never
	// drop to the default (which compacted real chats to 32 tokens). The family
	// name may be missing or come after the version, and Fable (5.1, ...) is a
	// family of its own: it matched nothing and showed up as a 24k window.
	{
		pattern:
			/claude[-_](?:(?:opus|sonnet|haiku|fable)[-_]?)?[45](?:[-_.]|$)|claude[-_][45][-_.]?\d*[-_](?:opus|sonnet|haiku|fable)/i,
		contextWindow: 200_000,
		outputLimit: 64_000,
	},
	{
		pattern: /claude[-_](?:3|(?:opus|sonnet|haiku)[-_]3)/i,
		contextWindow: 200_000,
		outputLimit: 8_192,
	},
	{
		pattern: /gemini[-_]?(?:2[-_.]5|3)/i,
		contextWindow: 1_048_576,
		outputLimit: 65_536,
	},
	{ pattern: /gpt[-_]?oss/i, contextWindow: 131_072, outputLimit: 32_768 },
	{ pattern: /gpt-4o/i, contextWindow: 128_000, outputLimit: 16_384 },
	{ pattern: /gemma[-_]?3/i, contextWindow: 128_000, outputLimit: 8_192 },
	{ pattern: /qwen.*coder/i, contextWindow: 32_768, outputLimit: 8_192 },
	{ pattern: /llama[-_]?[34]/i, contextWindow: 128_000, outputLimit: 8_192 },
];

// A model nobody listed (or whose endpoint doesn't say) is assumed to be a
// current hosted one. The old 32k guess left a 24k input window, which
// compacted real chats down to a heading and made them unusable; if this is
// too large the provider says so ("prompt is too long: N tokens > M maximum")
// and learnedContextWindow() lowers it from that message.
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_OUTPUT_LIMIT = 8_192;
// How much of a call is reserved for the answer when nothing says otherwise.
// It is also the `max_tokens` of every call. 8k cut a reply off mid-thought
// whenever a model thought and then wrote a whole file in one tool call (Haiku
// 5.5 stalled with "finished without replying (length)"), so ask for more, up
// to what the model can produce.
const DEFAULT_RESERVED_OUTPUT_TOKENS = 32_000;

/** The window a provider's "too long" error states, if it states one:
 * "prompt is too long: 1200000 tokens > 1000000 maximum", "maximum context
 * length is 128000 tokens", "context window of 200000 tokens". */
export function learnedContextWindow(message: string): number | undefined {
	const found =
		/prompt is too long:\s*[\d,]+\s*tokens?\s*>\s*([\d,]+)\s*maximum/i.exec(
			message,
		) ??
		/maximum context length (?:is|of)\s*([\d,]+)\s*tokens?/i.exec(message) ??
		/context (?:window|length) (?:is|of)\s*([\d,]+)\s*tokens?/i.exec(message);
	const value = found?.[1] ? Number(found[1].replace(/,/g, "")) : Number.NaN;
	return Number.isSafeInteger(value) && value >= 4_096 ? value : undefined;
}

export function modelLimits(
	model: string,
	override: {
		contextWindow?: number;
		outputLimit?: number;
		source?: string;
	} = {},
): { contextWindow: number; outputLimit: number; source: string } {
	const known = KNOWN_MODELS.find((entry) => entry.pattern.test(model));
	return {
		contextWindow:
			override.contextWindow ?? known?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
		outputLimit:
			override.outputLimit ?? known?.outputLimit ?? DEFAULT_OUTPUT_LIMIT,
		source:
			override.contextWindow || override.outputLimit
				? (override.source ?? "request")
				: known
					? "known-model"
					: "fallback",
	};
}

/** `sources.compactionThresholdTokens` when the working-size cap set it. */
export const ECONOMY_SOURCE = "economy";
/** Summary size when compacting at the working size. */
const ECONOMY_SUMMARY_TOKENS = 16_000;

/** Where a long chat compacts, whatever the model's window: 150K by default,
 * HITCHQUILL_COMPACT_AT_TOKENS to change it, 0 to compact only near the window. */
export function economyCompactionTokens(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.HITCHQUILL_COMPACT_AT_TOKENS?.trim();
	if (raw === undefined || raw === "") return 150_000;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 150_000;
}

/** Where a chat compacts when its prompt cache has expired: 60K by default,
 * HITCHQUILL_COLD_COMPACT_AT_TOKENS to change it, 0 to turn it off. */
export function coldCompactionTokens(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.HITCHQUILL_COLD_COMPACT_AT_TOKENS?.trim();
	if (raw === undefined || raw === "") return 60_000;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 60_000;
}

/**
 * The limits for a turn that starts on an expired prompt cache. That turn
 * writes everything it sends to the cache again, at up to twice the input
 * price, so a big chat is cheaper compacted first: it writes a summary and
 * the latest turn instead of the whole conversation. Undefined when it does
 * not apply: compaction is off or manual, the user set the trigger, or the
 * trigger is already this low.
 */
export function coldResumeLimits(
	limits: EffectiveContextLimits,
	env: NodeJS.ProcessEnv = process.env,
): EffectiveContextLimits | undefined {
	const at = coldCompactionTokens(env);
	if (
		at <= 0 ||
		limits.strategy !== "auto" ||
		limits.sources.compactionThresholdPercent !== "model-default" ||
		at >= limits.compactionThresholdTokens
	)
		return undefined;
	return {
		...limits,
		compactionThresholdTokens: at,
		targetPostCompactionTokens: Math.min(
			limits.targetPostCompactionTokens,
			limits.sources.targetPostCompactionTokens === "model-default"
				? ECONOMY_SUMMARY_TOKENS
				: at,
		),
		// Fit it like a working-size compaction: well under the trigger, so
		// the next turns do not compact again.
		sources: { ...limits.sources, compactionThresholdTokens: ECONOMY_SOURCE },
	};
}

/** Whether these limits compact at the working size, so compaction also fits
 * the replay well under the trigger (it would fire again every turn if it
 * did not). */
export function compactsAtWorkingSize(limits: {
	sources?: Record<string, string>;
}): boolean {
	return limits.sources?.compactionThresholdTokens === ECONOMY_SOURCE;
}

export function resolveContextLimits(
	model: string,
	layers: Partial<ContextLimitLayers> = {},
	override: {
		contextWindow?: number;
		outputLimit?: number;
		source?: string;
	} = {},
): EffectiveContextLimits {
	const discovered = modelLimits(model, override);
	const defaults: Required<ContextLimits> = {
		maxInputTokens: Math.max(
			1,
			discovered.contextWindow -
				Math.min(DEFAULT_RESERVED_OUTPUT_TOKENS, discovered.outputLimit),
		),
		reservedOutputTokens: Math.min(
			DEFAULT_RESERVED_OUTPUT_TOKENS,
			discovered.outputLimit,
		),
		compactionThresholdPercent: 65,
		targetPostCompactionTokens: Math.max(
			1,
			Math.floor(discovered.contextWindow * 0.4),
		),
		minRecentTurns: 4,
		totalAttachmentTokens: Math.max(
			0,
			Math.floor(discovered.contextWindow * 0.25),
		),
		perAttachmentTokens: Math.max(
			1,
			Math.floor(discovered.contextWindow * 0.08),
		),
		strategy: "auto",
		allowProviderSummaries: false,
	};
	const sources: Record<string, string> = {};
	const merged = { ...defaults };
	for (const [scope, values] of [
		["global", layers.global],
		["workspace", layers.workspace],
		["chat", layers.chat],
	] as const) {
		for (const [key, value] of Object.entries(values ?? {})) {
			if (value !== undefined) {
				(merged as Record<string, unknown>)[key] = value;
				sources[key] = scope;
			}
		}
	}
	for (const key of Object.keys(defaults)) sources[key] ??= "model-default";

	const explanations: string[] = [];
	const reservedOutputTokens = clamp(
		merged.reservedOutputTokens,
		1,
		Math.max(1, Math.min(discovered.outputLimit, discovered.contextWindow - 1)),
	);
	if (reservedOutputTokens !== merged.reservedOutputTokens)
		explanations.push("Output reserve was clamped to the model limits.");
	const available = Math.max(
		1,
		discovered.contextWindow - reservedOutputTokens,
	);
	const maxInputTokens = clamp(merged.maxInputTokens, 1, available);
	if (maxInputTokens !== merged.maxInputTokens)
		explanations.push(
			"Input budget was clamped below the context window and output reserve.",
		);
	const thresholdPercent = clamp(merged.compactionThresholdPercent, 10, 100);
	let compactionThresholdTokens = Math.max(
		1,
		Math.floor((maxInputTokens * thresholdPercent) / 100),
	);
	// Every call re-reads the whole replay from the cache, so a chat that is
	// allowed to grow to 65% of a 1M window re-reads 300K tokens a call. Unless
	// the trigger was set by hand, a long chat compacts at a working size
	// instead, as Claude Code does in its 200K window.
	const economy = economyCompactionTokens();
	if (
		economy > 0 &&
		merged.strategy === "auto" &&
		sources.compactionThresholdPercent === "model-default" &&
		economy < compactionThresholdTokens
	) {
		compactionThresholdTokens = economy;
		sources.compactionThresholdTokens = ECONOMY_SOURCE;
		explanations.push(
			`Long chats compact at ${economy.toLocaleString("en-US")} tokens to keep each call's cost down (HITCHQUILL_COMPACT_AT_TOKENS).`,
		);
	}
	const economyCapped = sources.compactionThresholdTokens === ECONOMY_SOURCE;
	const targetPostCompactionTokens = clamp(
		economyCapped && sources.targetPostCompactionTokens === "model-default"
			? Math.min(merged.targetPostCompactionTokens, ECONOMY_SUMMARY_TOKENS)
			: merged.targetPostCompactionTokens,
		1,
		compactionThresholdTokens,
	);
	if (targetPostCompactionTokens !== merged.targetPostCompactionTokens)
		explanations.push(
			"Compaction target was clamped to the trigger threshold.",
		);
	const totalAttachmentTokens = clamp(
		merged.totalAttachmentTokens,
		0,
		maxInputTokens,
	);
	const perAttachmentTokens = clamp(
		merged.perAttachmentTokens,
		1,
		Math.max(1, totalAttachmentTokens || maxInputTokens),
	);

	return {
		model,
		modelContextWindow: discovered.contextWindow,
		modelOutputLimit: discovered.outputLimit,
		maxInputTokens,
		reservedOutputTokens,
		compactionThresholdPercent: thresholdPercent,
		compactionThresholdTokens,
		targetPostCompactionTokens,
		minRecentTurns: merged.minRecentTurns,
		totalAttachmentTokens,
		perAttachmentTokens,
		strategy: merged.strategy,
		allowProviderSummaries: merged.allowProviderSummaries,
		sources,
		explanations: [
			`Model limits came from ${discovered.source}.`,
			...explanations,
		],
	};
}

export function contextUsage(
	messages: Message[],
	attachmentTokens: number,
	effective: EffectiveContextLimits,
	activeCompactionId?: string,
): ContextUsage {
	const historyTokens = messages.reduce(
		(sum, message) =>
			sum +
			4 +
			estimateTokens(message.content) +
			(message.toolRequest
				? estimateTokens(JSON.stringify(message.toolRequest))
				: 0),
		0,
	);
	const countRole = (role: Message["role"]): number =>
		messages.reduce(
			(sum, message) =>
				message.role === role
					? sum +
						4 +
						estimateTokens(message.content) +
						(message.toolRequest
							? estimateTokens(JSON.stringify(message.toolRequest))
							: 0)
					: sum,
			0,
		);
	const boundedAttachments = Math.min(
		Math.max(0, attachmentTokens),
		effective.totalAttachmentTokens,
	);
	const estimatedInputTokens = historyTokens + boundedAttachments;
	return {
		estimatedInputTokens,
		historyTokens,
		historyUserTokens: countRole("user"),
		historyAssistantTokens: countRole("assistant"),
		historyToolTokens: countRole("tool"),
		attachmentTokens: boundedAttachments,
		availableInputTokens: effective.maxInputTokens,
		thresholdTokens: effective.compactionThresholdTokens,
		percent: (estimatedInputTokens / effective.maxInputTokens) * 100,
		willCompact:
			effective.strategy === "auto" &&
			estimatedInputTokens >= effective.compactionThresholdTokens,
		effective,
		activeCompactionId,
	};
}

function clamp(value: number, minimum: number, maximum: number): number {
	return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}
