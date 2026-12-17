import { createHash } from "node:crypto";

/**
 * Prompt caching for the OpenAI-compatible chat-completions path.
 *
 * Every model (Claude endpoints included) is called through the
 * OpenAI-compatible route, so caching has to be requested in that wire
 * format:
 *  - Claude-family endpoints get Anthropic-style `cache_control` markers on
 *    content parts (the gateway forwards them to the Messages API). Without a
 *    marker Anthropic models never cache, so every tool round re-bills the
 *    whole conversation at the full input rate.
 *  - GPT-family endpoints cache automatically; a stable per-session
 *    `prompt_cache_key` keeps one chat's rounds on the same cache route.
 *
 * Support is detected at run time: when an endpoint rejects a field, the
 * request is retried without it and the downgrade is remembered for that
 * profile + model, so an endpoint that does not understand a marker costs one
 * extra request per daemon lifetime, never a failed run.
 */

export type ModelFamily = "claude" | "gpt" | "other";

export function modelFamily(model: string | undefined): ModelFamily {
	if (!model) return "other";
	if (/claude|anthropic|opus|sonnet|haiku/i.test(model)) return "claude";
	if (/gpt|openai|(^|[_-])o[1-9]([_-]|$)|codex/i.test(model)) return "gpt";
	return "other";
}

export type CacheBreakpointLevel = "full" | "system" | "off";

export type CacheSupport = {
	/** Where Claude cache markers may be placed. */
	breakpoints: CacheBreakpointLevel;
	/** Whether `ttl: "1h"` on a marker is accepted. Unknown until tried. */
	longTtl: boolean;
	/** Whether `prompt_cache_key` is accepted. */
	cacheKey: boolean;
};

const support = new Map<string, CacheSupport & { until: number }>();

function supportKey(profileId: string, model: string | undefined): string {
	return `${profileId}\0${model ?? ""}`;
}

export function cacheSupport(
	profileId: string,
	model: string | undefined,
	now: number = Date.now(),
): CacheSupport {
	const key = supportKey(profileId, model);
	const entry = support.get(key);
	if (entry && entry.until <= now) support.delete(key);
	const live = entry && entry.until > now ? entry : undefined;
	return {
		breakpoints: live?.breakpoints ?? "full",
		longTtl: live?.longTtl ?? true,
		cacheKey: live?.cacheKey ?? true,
	};
}

/** Test hook: forget every remembered downgrade. */
export function resetCacheSupport(): void {
	support.clear();
}

/** What a request actually asked the endpoint for. */
export type CacheRequest = {
	markers: number;
	longTtl: boolean;
	cacheKey: boolean;
};

/** How long a downgrade lasts. A wrong or one-off rejection must not leave a
 * model without prompt caching for the rest of the daemon's life. */
const DOWNGRADE_MS = 10 * 60_000;

export type CacheField = "ttl" | "cacheKey" | "breakpoints";

/**
 * Called with a 400 response body. When it names a cache field this request
 * used, downgrades only that field for the profile + model and returns it so
 * the caller retries once without it. A 400 about anything else (another
 * unsupported parameter, a context limit) never touches caching.
 */
export function recordCacheRejectionField(
	profileId: string,
	model: string | undefined,
	used: CacheRequest,
	status: number,
	body: string,
	now: number = Date.now(),
): CacheField | undefined {
	if (status !== 400 && status !== 422) return undefined;
	const current = cacheSupport(profileId, model, now);
	const next = { ...current };
	let field: CacheField;
	if (used.longTtl && /\bttl\b|\b1h\b/i.test(body)) {
		next.longTtl = false;
		field = "ttl";
	} else if (used.cacheKey && /prompt_cache_key/i.test(body)) {
		next.cacheKey = false;
		field = "cacheKey";
	} else if (used.markers > 0 && /cache_control|cache control/i.test(body)) {
		next.breakpoints = current.breakpoints === "full" ? "system" : "off";
		field = "breakpoints";
	} else return undefined;
	support.set(supportKey(profileId, model), {
		...next,
		until: now + DOWNGRADE_MS,
	});
	return field;
}

export function recordCacheRejection(
	profileId: string,
	model: string | undefined,
	used: CacheRequest,
	status: number,
	body: string,
	now?: number,
): boolean {
	return (
		recordCacheRejectionField(profileId, model, used, status, body, now) !==
		undefined
	);
}

type Message = Record<string, unknown>;

function cacheControl(longTtl: boolean): Record<string, string> {
	return longTtl ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

/** A copy of `message` whose last text part carries a cache marker, or
 * undefined when it has no text content to attach one to. */
function marked(message: Message, control: Record<string, string>) {
	const content = message.content;
	if (typeof content === "string") {
		if (!content) return undefined;
		return {
			...message,
			content: [{ type: "text", text: content, cache_control: control }],
		};
	}
	if (!Array.isArray(content) || content.length === 0) return undefined;
	let target = -1;
	for (let index = content.length - 1; index >= 0; index--) {
		const part = content[index] as Record<string, unknown> | undefined;
		if (part?.type === "text") {
			target = index;
			break;
		}
	}
	if (target < 0) return undefined;
	return {
		...message,
		content: content.map((part, index) =>
			index === target
				? { ...(part as Record<string, unknown>), cache_control: control }
				: part,
		),
	};
}

/**
 * Places at most four Claude cache breakpoints on a copy of the request:
 * after tools + system (one marker on the system message, which follows the
 * tool list in Anthropic's prefix order), on the newest message (the rolling
 * breakpoint the next round reads from), and on the newest message of the
 * previous request so the next lookup still lands within the 20-block
 * lookback after a wide parallel tool round. `messages` is never mutated.
 */
export function applyCacheBreakpoints(
	messages: Message[],
	options: {
		level: CacheBreakpointLevel;
		longTtl: boolean;
		/** The lifetime of the rolling markers on the newest messages, when it
		 * differs from the system marker's. Only ever shorter: Anthropic needs a
		 * longer lifetime to come earlier in the prompt than a shorter one. */
		tailLongTtl?: boolean;
		previousLength?: number;
		/** The last message that is byte-identical to what the previous request
		 * sent, when an earlier message changed (a prune pass, a restart from a
		 * summary). Anthropic looks back only 20 blocks from each marker for a
		 * cached prefix; a change further back than that from every marker finds
		 * nothing and rewrites the whole prompt after the system message. A marker
		 * here lands next to an entry an earlier call wrote, so only what follows
		 * the change is written again. */
		anchorIndex?: number;
		/** A message to keep marked on every call (the end of the history a run
		 * started from), so its entry is read and kept alive rather than
		 * expiring while the run's own tail moves on. Marked last: it gives way
		 * when the four markers are used up. */
		holdIndex?: number;
	},
): { messages: Message[]; markers: number } {
	if (options.level === "off" || messages.length === 0)
		return { messages, markers: 0 };
	const control = cacheControl(options.longTtl);
	const tailControl = cacheControl(
		options.longTtl && (options.tailLongTtl ?? true),
	);
	const next = messages.slice();
	let markers = 0;
	const mark = (index: number): boolean => {
		const message = next[index];
		if (!message || markers >= 4) return false;
		const copy = marked(message, index === 0 ? control : tailControl);
		if (!copy) return false;
		next[index] = copy;
		markers++;
		return true;
	};
	if (next[0]?.role === "system") mark(0);
	if (options.level === "full") {
		const used = new Set<number>([0]);
		const markNearest = (from: number) => {
			for (let index = from; index > 0; index--) {
				if (used.has(index)) return;
				if (mark(index)) {
					used.add(index);
					return;
				}
			}
		};
		markNearest(next.length - 1);
		if (options.anchorIndex !== undefined && options.anchorIndex > 0)
			markNearest(Math.min(options.anchorIndex, next.length - 1));
		else if (
			options.previousLength !== undefined &&
			options.previousLength > 1 &&
			options.previousLength < next.length
		)
			markNearest(options.previousLength - 1);
		if (options.holdIndex !== undefined && options.holdIndex > 0)
			markNearest(Math.min(options.holdIndex, next.length - 1));
	}
	return { messages: next, markers };
}

/** A stable per-chat cache route for GPT-family endpoints. */
export function sessionPromptCacheKey(
	profileId: string,
	sessionId: string | undefined,
	toolsFingerprint: string,
): string | undefined {
	if (!sessionId) return undefined;
	return createHash("sha256")
		.update(`${profileId}\0${sessionId}\0${toolsFingerprint}`)
		.digest("hex")
		.slice(0, 32);
}

type UsageLike = {
	prompt_tokens?: number;
	input_tokens?: number;
	cache_read_input_tokens?: number;
	cache_creation_input_tokens?: number;
	/** Anthropic passthrough: cache writes split by TTL. */
	cache_creation?: {
		ephemeral_5m_input_tokens?: number;
		ephemeral_1h_input_tokens?: number;
	};
	prompt_tokens_details?: {
		cached_tokens?: number;
		cache_read_tokens?: number;
		cache_write_tokens?: number;
		cache_creation_tokens?: number;
		cache_creation_input_tokens?: number;
	};
};

/**
 * Cache reads and writes from any of the usage shapes gateways return:
 * OpenAI (`prompt_tokens_details.cached_tokens`), Anthropic passthrough
 * (`cache_read_input_tokens`, `cache_creation_input_tokens`) or a mix.
 * `inputTokens` is the total prompt size: Anthropic's own count excludes
 * cache reads and writes, so they are added back when the reported prompt
 * count is smaller than the cache parts alone.
 */
export function parseCacheUsage(usage: UsageLike | undefined): {
	inputTokens?: number;
	cachedInputTokens?: number;
	cacheWriteTokens?: number;
	/** Part of cacheWriteTokens written with the 1-hour TTL (billed 2×
	 * input instead of 1.25×). */
	cacheWrite1hTokens?: number;
} {
	if (!usage) return {};
	const details = usage.prompt_tokens_details;
	const read =
		details?.cached_tokens ??
		details?.cache_read_tokens ??
		usage.cache_read_input_tokens;
	const write =
		details?.cache_write_tokens ??
		details?.cache_creation_tokens ??
		details?.cache_creation_input_tokens ??
		usage.cache_creation_input_tokens;
	const reported = usage.prompt_tokens ?? usage.input_tokens;
	const exclusive =
		reported !== undefined &&
		details === undefined &&
		(usage.cache_read_input_tokens !== undefined ||
			usage.cache_creation_input_tokens !== undefined) &&
		(read ?? 0) + (write ?? 0) > reported;
	return {
		...(reported !== undefined
			? {
					inputTokens: exclusive
						? reported + (read ?? 0) + (write ?? 0)
						: reported,
				}
			: {}),
		...(read !== undefined ? { cachedInputTokens: read } : {}),
		...(write !== undefined ? { cacheWriteTokens: write } : {}),
		...(usage.cache_creation?.ephemeral_1h_input_tokens
			? { cacheWrite1hTokens: usage.cache_creation.ephemeral_1h_input_tokens }
			: {}),
	};
}

/* ---------- byte-stable prefix: fingerprint + break detection ---------- */

export type PrefixSegment = "tools" | "system" | "messages" | "prune";

export type PrefixFingerprint = {
	tools: string;
	system: string;
	messages: string[];
};

function digest(value: unknown): string {
	return createHash("sha256")
		.update(typeof value === "string" ? value : JSON.stringify(value))
		.digest("hex")
		.slice(0, 16);
}

/** Hashes of each prefix segment of one request, as sent (minus cache
 * markers, which do not change what the provider caches). */
export function prefixFingerprint(
	tools: unknown,
	messages: Message[],
): PrefixFingerprint {
	const [first, ...rest] = messages;
	const system = first?.role === "system" ? first : undefined;
	return {
		tools: digest(tools ?? []),
		system: digest(system?.content ?? ""),
		messages: (system ? rest : messages).map((message) => digest(message)),
	};
}

/** The request's stable-prefix hash: tools + system. */
export function prefixHash(fingerprint: PrefixFingerprint): string {
	return digest(`${fingerprint.tools}\0${fingerprint.system}`).slice(0, 12);
}

export type PrefixBreak = {
	segment: PrefixSegment;
	/** For `messages`: index (after the system message) of the first message
	 * that differs from the previous request. */
	index?: number;
};

/**
 * Where `next` stopped extending `previous`. Undefined when `next` starts
 * with every byte `previous` sent (the provider can reuse the whole cached
 * prefix). A deliberate prune is reported as `prune` by the caller.
 */
export function detectPrefixBreak(
	previous: PrefixFingerprint | undefined,
	next: PrefixFingerprint,
): PrefixBreak | undefined {
	if (!previous) return undefined;
	if (previous.tools !== next.tools) return { segment: "tools" };
	if (previous.system !== next.system) return { segment: "system" };
	const length = previous.messages.length;
	for (let index = 0; index < length; index++) {
		if (previous.messages[index] !== next.messages[index])
			return { segment: "messages", index };
	}
	return undefined;
}

/* ---------- polling detection (for usage attribution) ---------- */

const POLLING_COMMAND =
	/(^|[\s;&|(])sleep\s+\d|\bwatch\s|\b(?:glab|gh)\s+(?:ci|run|pr|pipeline|mr)\s+(?:status|view|checks|list|get)\b|\bkubectl\s+(?:get|rollout\s+status)\b/;

/** True for a `run` request that sleeps or re-checks a status: the shape of
 * an agent-driven polling loop. */
export function isPollingCommand(command: string, args: string[]): boolean {
	return POLLING_COMMAND.test([command, ...args].join(" "));
}
