import {
	createPruneState,
	type PruneEvent,
	type PruneState,
	pruneToolResults,
} from "@hitchquill/core";
import type { ToolRequest as ProtocolToolRequest } from "@hitchquill/protocol";
import {
	lastSentKey,
	lastSentOf,
	lastTailWasLong,
	msSinceLastCall,
	noteCall,
	noteRunStart,
	noteStall,
	rememberLastSent,
	tailCanUseShortTtl,
} from "./cache-ttl-policy.js";
import {
	applyCacheBreakpoints,
	type CacheField,
	type CacheRequest,
	cacheSupport,
	detectPrefixBreak,
	isPollingCommand,
	modelFamily,
	type PrefixFingerprint,
	type PrefixSegment,
	prefixFingerprint,
	prefixHash,
	recordCacheRejectionField,
	sessionPromptCacheKey,
} from "./prompt-cache.js";
import { expectedWaitMs, waitPollsFromResult } from "./wait-tool.js";

type Message = Record<string, unknown>;

/** Per-call facts merged into that call's usage record. */
export type CallEfficiency = {
	prefixHash?: string;
	prefixBreak?: PrefixSegment | "idle" | "miss";
	prefixBreakIndex?: number;
	prefixBreakRole?: string;
	prefixBreakOf?: number;
	cacheMarkers?: number;
	pollingLoop?: boolean;
	prunedResults?: number;
	prunedTokens?: number;
	waitPollsAvoided?: number;
	waitSavedTokens?: number;
};

/** A wait or sleep at least this long asks Claude for the 1-hour cache TTL,
 * so the cached prefix survives until the next call. */
const LONG_WAIT_MS = 5 * 60_000;

/**
 * The window pruning plans against is never larger than this. A model that
 * accepts a million tokens still bills every call for the whole prompt: at
 * 200K tokens that is $0.06 a call to read and over $1 to rebuild, so a run
 * left to grow toward 60% of a 1M window pays for hundreds of thousands of
 * tokens of stale tool output on every round. Pruning at the thresholds of a
 * 200K model keeps the prompt where a long run is still cheap; the pass is the
 * same one smaller models already use. `HITCHQUILL_PRUNE_WINDOW_CAP` overrides it
 * (0 turns the cap off).
 */
const DEFAULT_PRUNE_WINDOW_CAP = 200_000;

export function prunePlanningWindow(
	contextWindow: number | undefined,
	env: NodeJS.ProcessEnv = process.env,
): number | undefined {
	if (!contextWindow) return contextWindow;
	const raw = env.HITCHQUILL_PRUNE_WINDOW_CAP?.trim();
	const cap =
		raw === undefined || raw === "" ? DEFAULT_PRUNE_WINDOW_CAP : Number(raw);
	return Number.isFinite(cap) && cap > 0
		? Math.min(contextWindow, cap)
		: contextWindow;
}

/** How many of the latest turns keep their file reads whole on a cold cache. */
const RECENT_TURNS_KEPT = 2;

/**
 * The index where the turns worth keeping whole begin: the person's message
 * that opened the second-to-last earlier turn. Undefined when the chat is not
 * that long. Only plain user messages count as turns; tool results do not.
 */
export function oldTurnsStart(
	messages: Array<Record<string, unknown>>,
): number | undefined {
	let seen = 0;
	for (let index = messages.length - 1; index > 0; index--) {
		if (messages[index]?.role !== "user") continue;
		seen++;
		// The current turn's message plus the turns kept before it.
		if (seen === RECENT_TURNS_KEPT + 1) return index;
	}
	return undefined;
}

/** A call is a cache miss when it read less than this share of the previous
 * call's prompt, and that prompt was at least this many tokens. */
const MISS_READ_SHARE = 0.5;
const MISS_MIN_PROMPT = 4_000;

/**
 * One run's prompt-cache state for the chat-completions loop: batched
 * pruning, prefix fingerprints and break detection, cache markers / keys,
 * and attribution facts for usage. The provider calls `prepare` before each
 * request, `rejected` on an HTTP error, `committed` after a successful
 * response, and `observe*` around tool calls.
 */
export class PromptCacheTracker {
	private prune: PruneState = createPruneState();
	/** The run restarted from a summary: the next call is a planned break. */
	private restartPending = false;
	private previous: PrefixFingerprint | undefined;
	private pending: PrefixFingerprint | undefined;
	private previousLength: number | undefined;
	private pendingLength: number | undefined;
	private lastRequest: CacheRequest = {
		markers: 0,
		longTtl: false,
		cacheKey: false,
	};
	private longTtl = false;
	/** A long wait made the whole conversation worth caching for an hour. */
	private forcedLong = false;
	/** Whether the last request's rolling markers asked for the long lifetime. */
	private tailLong = true;
	private pollingNext = false;
	private waitPollsAvoided = 0;
	private waitSavedTokens = 0;
	private lastPrune: PruneEvent | undefined;
	private lastInputTokens = 0;
	private lastCommittedAt = 0;

	constructor(
		private readonly options: {
			profileId: string;
			/** Databricks/gateway profiles get a per-session GPT cache key. */
			sessionCacheKeys: boolean;
			model: string | undefined;
			sessionId: string | undefined;
			contextWindow?: number;
			/** A key the provider already sends (api.openai.com). */
			fixedCacheKey?: string;
			/** Ask for the 1-hour cache lifetime from the first call, not only
			 * around long waits: a chat left for a coffee break still reads its
			 * prefix from the cache. Sub-agents stay on the short lifetime. */
			preferLongTtl?: boolean;
			/** The chat's own choice: "5m" or "1h" overrides the policy that
			 * picks the tail's lifetime from how the chat is used. */
			cacheTtl?: "auto" | "5m" | "1h";
			/** A fork of the chat (its compaction summary, a forked sub-agent
			 * sharing its id): reads the chat's cache but is not one of its
			 * turns, so it neither starts a turn in the lifetime policy nor
			 * becomes what the chat's next turn is compared with. */
			fork?: boolean;
		},
	) {
		this.longTtl = options.preferLongTtl === true;
		if (options.cacheTtl === "1h") this.forcedLong = true;
		if (!options.fork) noteRunStart(options.sessionId);
	}

	private crossTurnChecked = false;

	/** Prunes (in place, only when a trigger fires), fingerprints and adds
	 * cache fields. Returns the request messages and extra body fields. */
	/** Where the earlier turns worth keeping whole begin, worked out once from
	 * the history this run started with, so nothing this run reads is ever
	 * counted as an old turn. */
	private oldTurnsBefore: number | undefined;
	private oldTurnsKnown = false;
	/** Whether the last prepared request's rolling tail used the 1-hour
	 * lifetime. */
	private sentTailLong = false;
	/** The last message of the history this run started from. Marked on every
	 * call so its cache entry stays alive: a restart from a summary goes back
	 * to exactly this point. */
	private historyEnd: number | undefined;

	prepare(
		messages: Message[],
		tools: unknown,
	): {
		messages: Message[];
		body: Record<string, unknown>;
		facts: CallEfficiency;
	} {
		if (!this.oldTurnsKnown) {
			this.oldTurnsKnown = true;
			this.oldTurnsBefore = oldTurnsStart(messages);
			this.historyEnd = messages.length - 1;
		}
		// `hitchquill.cost.contextPrune: off` keeps every result whole, so the cost of
		// pruning can be compared with not pruning on a real run.
		// The cache is cold when the last call (in this run, or in an earlier turn
		// of this chat) was longer ago than the lifetime it asked for: the next
		// request rebuilds the prefix anyway, so a prune costs nothing extra.
		const sinceLast = this.lastCommittedAt
			? Date.now() - this.lastCommittedAt
			: msSinceLastCall(this.options.sessionId);
		// What the last request actually asked for decides when its cache
		// expires. Guessing it again from today's policy could call a warm 1-hour
		// cache cold, and a "free" prune would then rebuild the whole chat.
		const lastWasLong = this.lastCommittedAt
			? this.sentTailLong
			: (lastTailWasLong(this.options.sessionId) ??
				(this.longTtl && !tailCanUseShortTtl(this.options.sessionId)));
		const cacheCold =
			sinceLast !== undefined &&
			sinceLast > (lastWasLong ? 3_600_000 : 300_000);
		const pruned =
			process.env.HITCHQUILL_CONTEXT_PRUNE === "off"
				? undefined
				: pruneToolResults(messages, this.prune, {
						cacheCold,
						// Like Claude Code: never rewrite a warm cache to save a little
						// context. Only the window's own limit or an expired cache prunes.
						// HITCHQUILL_PRUNE_WARM=1 brings the warm batch pass back.
						warmBatch: process.env.HITCHQUILL_PRUNE_WARM === "1",
						...(cacheCold && this.oldTurnsBefore !== undefined
							? { oldTurnsBefore: this.oldTurnsBefore }
							: {}),
						// What the rewrite of the cache will cost, to weigh against what
						// the pass saves: the last request's tail lifetime.
						writeMultiplier: this.longTtl && this.tailLong ? 2 : 1.25,
						// The capped window only on a cold cache, where the rebuild is
						// happening anyway. On a warm one a pass rewrites up to the whole
						// prompt at the write price and needs dozens of calls to pay back,
						// so only the model's real window forces it.
						...(this.options.contextWindow
							? {
									contextWindow: cacheCold
										? prunePlanningWindow(this.options.contextWindow)
										: this.options.contextWindow,
								}
							: {}),
					});
		if (pruned) this.lastPrune = pruned;
		const fingerprint = prefixFingerprint(tools, messages);
		const broke = detectPrefixBreak(this.previous, fingerprint);
		// A turn's first call: where it stops matching what the chat last sent.
		// Recorded only (index, role, length; no prefixBreak, so the cost of
		// an expected change such as a compaction is not counted as a break).
		let acrossTurns: CallEfficiency = {};
		if (!this.crossTurnChecked && !this.previous && this.options.sessionId) {
			this.crossTurnChecked = true;
			const sent = lastSentOf(
				lastSentKey(
					this.options.profileId,
					this.options.model,
					this.options.sessionId,
				),
			);
			const changed = sent && detectPrefixBreak(sent, fingerprint);
			if (changed)
				acrossTurns = {
					prefixBreakIndex: changed.index ?? 0,
					prefixBreakOf: sent.messages.length,
					prefixBreakRole:
						changed.segment === "messages"
							? String(
									(messages[0]?.role === "system"
										? messages[(changed.index ?? 0) + 1]
										: messages[changed.index ?? 0]
									)?.role ?? "unknown",
								).slice(0, 24)
							: changed.segment,
				};
		}
		this.pending = fingerprint;
		this.pendingLength = messages.length;
		const family = modelFamily(this.options.model);
		const support = cacheSupport(this.options.profileId, this.options.model);
		noteStall(this.options.sessionId);
		const useLongTtl = this.longTtl && support.longTtl;
		// The system marker keeps the 1-hour lifetime; the rolling tail uses the
		// 5-minute one (cheaper to write) once this chat has shown quick turns.
		const policyLong =
			!useLongTtl ||
			this.forcedLong ||
			!tailCanUseShortTtl(this.options.sessionId);
		// While the cache is warm the tail keeps the lifetime it was written
		// with. Switching it (the policy above changes its mind as a run grows)
		// missed the cached conversation: 37 of 49 switches from 5 minutes to 1
		// hour rewrote the whole chat, 130-305K tokens at twice the input price.
		// The lifetime changes only on a call that rebuilds anyway (the cache
		// expired, or there is no earlier call), or before a long wait, which
		// would outlast the short lifetime regardless.
		const warm = sinceLast !== undefined && !cacheCold;
		this.tailLong =
			warm &&
			!this.forcedLong &&
			process.env.HITCHQUILL_CACHE_TTL_STICKY !== "0"
				? lastWasLong || !useLongTtl
				: policyLong;
		let request = messages;
		let markers = 0;
		if (family === "claude") {
			const applied = applyCacheBreakpoints(messages, {
				level: support.breakpoints,
				longTtl: useLongTtl,
				tailLongTtl: this.tailLong,
				previousLength: this.previousLength,
				// After an earlier message changed, mark the last one that did not.
				...(broke?.segment === "messages" && broke.index !== undefined
					? { anchorIndex: broke.index }
					: {}),
				...(this.historyEnd !== undefined && this.historyEnd > 0
					? { holdIndex: this.historyEnd }
					: {}),
			});
			request = applied.messages;
			markers = applied.markers;
		}
		// Probe (Databricks, 2026-10): Claude endpoints reject prompt_cache_key
		// with a 400 ("Extra inputs are not permitted"), so it is never sent to
		// them; GPT endpoints cache automatically and accept the key.
		const key =
			family === "claude"
				? undefined
				: (this.options.fixedCacheKey ??
					(family === "gpt" && this.options.sessionCacheKeys && support.cacheKey
						? sessionPromptCacheKey(
								this.options.profileId,
								this.options.sessionId,
								fingerprint.tools,
							)
						: undefined));
		// Claude markers say exactly which lifetime was asked for; other
		// families keep the earlier estimate.
		this.sentTailLong =
			family === "claude"
				? markers > 0 && useLongTtl && this.tailLong
				: this.longTtl && this.tailLong;
		this.lastRequest = {
			markers,
			longTtl: markers > 0 && useLongTtl,
			cacheKey: Boolean(key) && !this.options.fixedCacheKey,
		};
		// The cache lifetime ran out since the last call (in this run or an earlier
		// turn of the chat): the next call pays to rebuild the prefix whatever
		// else it does, so that is the reason it is given, even when a prune pass
		// ran on the same call. Blaming the pass for a rebuild that was due anyway
		// made pruning look several times more expensive than it is.
		const idled = !broke && cacheCold;
		const facts: CallEfficiency = {
			prefixHash: prefixHash(fingerprint),
			...acrossTurns,
			...(idled ? { prefixBreak: "idle" as const } : {}),
			...(this.lastPrune
				? {
						...(idled ? {} : { prefixBreak: "prune" as const }),
						prunedResults: this.lastPrune.pruned,
						prunedTokens: this.lastPrune.savedTokens,
					}
				: this.restartPending
					? { prefixBreak: "prune" as const }
					: broke
						? {
								prefixBreak: broke.segment,
								...(broke.index !== undefined
									? {
											prefixBreakIndex: broke.index,
											prefixBreakOf: fingerprint.messages.length,
											prefixBreakRole: String(
												(messages[0]?.role === "system"
													? messages[broke.index + 1]
													: messages[broke.index]
												)?.role ?? "unknown",
											).slice(0, 24),
										}
									: {}),
							}
						: {}),
			...(markers ? { cacheMarkers: markers } : {}),
			...(this.pollingNext ? { pollingLoop: true } : {}),
			...(this.waitPollsAvoided
				? {
						waitPollsAvoided: this.waitPollsAvoided,
						waitSavedTokens: this.waitSavedTokens,
					}
				: {}),
		};
		return {
			messages: request,
			body: key ? { prompt_cache_key: key } : {},
			facts,
		};
	}

	/** An HTTP error for the last prepared request. True when it rejected a
	 * cache field: that field is now disabled and the caller should retry. */
	rejected(status: number, body: string): boolean {
		this.lastRejection = recordCacheRejectionField(
			this.options.profileId,
			this.options.model,
			this.lastRequest,
			status,
			body,
		);
		return this.lastRejection !== undefined;
	}

	/** The cache field the last rejected request disabled. */
	lastRejection?: CacheField;

	/** The prepared request succeeded: it is the baseline for the next one. */
	/** The run replaced its conversation with a summary. Starts the prune
	 * counters again, and reports the next call's prefix change as planned. */
	restarted(): void {
		this.prune = createPruneState();
		this.restartPending = true;
	}

	committed(inputTokens?: number): void {
		this.restartPending = false;
		this.previous = this.pending;
		this.previousLength = this.pendingLength;
		this.lastCommittedAt = Date.now();
		if (this.previous && this.options.sessionId && !this.options.fork)
			rememberLastSent(
				lastSentKey(
					this.options.profileId,
					this.options.model,
					this.options.sessionId,
				),
				this.previous,
			);
		noteCall(
			this.options.sessionId,
			this.lastCommittedAt,
			inputTokens,
			this.sentTailLong,
		);
		this.lastPrune = undefined;
		this.pollingNext = false;
		this.waitPollsAvoided = 0;
		this.waitSavedTokens = 0;
		if (inputTokens) this.lastInputTokens = inputTokens;
	}

	/**
	 * Names a rebuild nothing in the request explains. The prefix was byte-
	 * identical and the cache had not expired, yet the provider read almost none
	 * of the previous prompt: a changed thinking setting, another model, or a
	 * gateway that routed the call elsewhere. Returns the facts to add to the
	 * call's record, or none when the call was explained or read its cache.
	 */
	missFacts(
		facts: CallEfficiency,
		usage: { inputTokens: number; cachedInputTokens?: number },
	): CallEfficiency {
		if (facts.prefixBreak || this.restartPending) return {};
		const previous = this.lastInputTokens;
		if (previous < MISS_MIN_PROMPT || usage.cachedInputTokens === undefined)
			return {};
		return usage.cachedInputTokens < previous * MISS_READ_SHARE
			? { prefixBreak: "miss" }
			: {};
	}

	observeToolRequest(request: ProtocolToolRequest): void {
		if (
			request.tool === "run" &&
			isPollingCommand(request.command, request.args)
		) {
			this.pollingNext = true;
			const sleep = [request.command, ...request.args]
				.join(" ")
				.match(/\bsleep\s+(\d+)/);
			if (sleep && Number(sleep[1]) * 1_000 >= LONG_WAIT_MS) {
				this.longTtl = true;
				this.forcedLong = true;
			}
		}
		if (request.tool === "waitFor" && expectedWaitMs(request) >= LONG_WAIT_MS) {
			this.longTtl = true;
			this.forcedLong = true;
		}
	}

	observeToolResult(request: ProtocolToolRequest, result: string): void {
		if (request.tool !== "waitFor") return;
		const polls = waitPollsFromResult(result);
		if (!polls || polls <= 1) return;
		// Each poll would otherwise have been one model call re-sending the
		// whole context; the wait replaced them with the single next call.
		this.waitPollsAvoided += polls - 1;
		this.waitSavedTokens += (polls - 1) * this.lastInputTokens;
	}
}
