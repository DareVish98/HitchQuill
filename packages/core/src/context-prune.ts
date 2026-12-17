import { createHash } from "node:crypto";

/**
 * Batched, cache-friendly pruning of tool results inside one run.
 *
 * Re-condensing "everything older than the last three results" on every round
 * rewrites an earlier message each round, which moves the provider's cached
 * prefix boundary back every single call. Instead this keeps earlier messages
 * byte-identical and only rewrites them in a deliberate pass:
 *  - a batch pass when enough stale results have piled up (condenses them in
 *    one go, so the prompt cache is rebuilt once per batch, not per round);
 *  - a threshold pass when the request nears the context window (stubs every
 *    stale, unpinned result).
 * Duplicate outputs are replaced as they arrive, so they never change later.
 *
 * Works on both wire shapes: chat-completions (`role: "tool"` + assistant
 * `tool_calls`) and Responses (`function_call_output` + `function_call`).
 */

type Item = Record<string, unknown>;

export type PruneState = {
	/** Items before this index have had duplicate detection applied. */
	dedupedThrough: number;
	fingerprints: Map<string, number>;
	/** Deliberate passes run so far in this run. */
	passes: number;
	/** A threshold pass already ran; later ones wait for a batch. */
	thresholdPruned: boolean;
	/** Requests made so far in this run: how long it has already gone on. */
	calls: number;
};

export function createPruneState(): PruneState {
	return {
		dedupedThrough: 0,
		fingerprints: new Map(),
		passes: 0,
		thresholdPruned: false,
		calls: 0,
	};
}

export type PruneOptions = {
	/** Model context window in tokens; enables the threshold pass. */
	contextWindow?: number;
	/** Fraction of the window that triggers a threshold pass. */
	thresholdRatio?: number;
	/** Fraction of the window the request must reach again before a second
	 * (or later) threshold pass. Every pass rewrites an early message and so
	 * rebuilds the cache from there, at several times the price of reading it;
	 * re-pruning each time the request crosses the first threshold again
	 * rebuilt it every few calls. */
	resumeRatio?: number;
	/** Most recent tool results that always stay verbatim. */
	keepRecentToolResults?: number;
	/** Stale (older than the recent set) verbatim results that trigger a
	 * batch pass. */
	batchSize?: number;
	/** Characters a batch pass keeps from each stale result. */
	maxStaleLength?: number;
	/** Tool names whose results are never pruned (plans, approvals, user
	 * answers). */
	pinnedTools?: string[];
	/** What writing a token into the prompt cache costs, in multiples of
	 * reading it from the cache's price basis (1.25 for the 5-minute lifetime,
	 * 2 for the 1-hour one). Prices a batch pass against what it saves. */
	writeMultiplier?: number;
	/** The prompt cache has already expired (the last call was longer ago than
	 * its lifetime), so the next request rebuilds the whole prefix whether or
	 * not anything is pruned. A pass costs nothing extra now, which makes this
	 * the moment to prune: a smaller batch is enough, and it need not pay back
	 * a rewrite that is happening anyway. */
	cacheCold?: boolean;
	/** The least a pass must free, in tokens, to be worth rewriting the cache
	 * for. A pass that frees less only moves the cache boundary. */
	minSavedTokens?: number;
	/** Items before this index belong to turns the chat has moved past. On a
	 * cold cache their file reads may be condensed too: every later call would
	 * otherwise re-read them (a resumed chat carried 286K tokens of old tool
	 * output into each of its 312 calls), the rebuild is happening anyway, and
	 * the agent can read a file again if it still needs it. */
	oldTurnsBefore?: number;
	/** Whether a batch pass may run while the cache is warm (default true).
	 * Such a pass rewrites the cache from its first change on and only pays
	 * back over dozens of later calls; measured on real runs it came out about
	 * even, with a few passes losing more than a dollar each. False keeps batch
	 * passes to a cold cache, where the rebuild is happening anyway. */
	warmBatch?: boolean;
};

/** Smallest batch worth pruning on a cold cache. */
const COLD_BATCH = 4;
/** Tokens a pass must free on a cold cache (nothing is rewritten extra, but a
 * pass that frees nothing is noise). */
const COLD_MIN_SAVED_TOKENS = 1_000;
/** Tokens a pass must free when the cache is warm and the window forces it. */
const FORCED_MIN_SAVED_TOKENS = 2_000;

export type PruneEvent = {
	reason: "batch" | "threshold";
	pruned: number;
	savedTokens: number;
	/** Index of the first item that changed (the cache rebuild point). */
	firstChanged: number;
};

const DEFAULT_PINNED = [
	"ask_user",
	"askUser",
	"propose_plan",
	"proposePlan",
	"update_plan",
	"updatePlan",
];

/** Tools whose results are file contents the agent is reading to work on. */
const READ_TOOLS = new Set(["read_file", "readFile"]);

function isToolResult(item: Item): boolean {
	return item.role === "tool" || item.type === "function_call_output";
}

function contentKey(item: Item): "content" | "output" {
	return item.type === "function_call_output" ? "output" : "content";
}

function resultText(item: Item): string | undefined {
	const value = item[contentKey(item)];
	return typeof value === "string" ? value : undefined;
}

function callId(item: Item): string | undefined {
	const value = item.tool_call_id ?? item.call_id;
	return typeof value === "string" ? value : undefined;
}

const ELIDED = "[tool result elided:";
const CONDENSED = "[Older tool output ";
const DUPLICATE = "[Duplicate tool output omitted;";

function alreadyReduced(text: string): boolean {
	return (
		text.startsWith(ELIDED) ||
		text.startsWith(DUPLICATE) ||
		text.includes(`\n\n${CONDENSED}`)
	);
}

function estimate(items: Item[]): number {
	let chars = 0;
	for (const item of items) chars += JSON.stringify(item).length;
	return Math.ceil(chars / 4);
}

/** Tool name + arguments per call id, from assistant tool calls. */
function callIndex(items: Item[]): Map<string, { name: string; args: string }> {
	const calls = new Map<string, { name: string; args: string }>();
	for (const item of items) {
		if (item.type === "function_call" && typeof item.call_id === "string") {
			calls.set(item.call_id, {
				name: String(item.name ?? "tool"),
				args: String(item.arguments ?? ""),
			});
			continue;
		}
		if (!Array.isArray(item.tool_calls)) continue;
		for (const call of item.tool_calls as Array<Record<string, unknown>>) {
			const fn = call.function as Record<string, unknown> | undefined;
			if (typeof call.id === "string")
				calls.set(call.id, {
					name: String(fn?.name ?? "tool"),
					args: String(fn?.arguments ?? ""),
				});
		}
	}
	return calls;
}

function shortArgs(args: string): string {
	const compact = args.replace(/\s+/g, " ").trim();
	return compact.length > 160 ? `${compact.slice(0, 157)}…` : compact;
}

const SAVED_PATH = /Full output saved to (\S+)/;

export function elidedToolResult(
	name: string,
	args: string,
	text: string,
): string {
	const saved = text.match(SAVED_PATH)?.[1];
	return `${ELIDED} ${name} ${shortArgs(args)}; re-run it or read ${saved ?? "the file it inspected"} if the detail is needed]`;
}

/**
 * Applies duplicate detection to newly appended results and, when a trigger
 * fires, one deliberate prune pass. Mutates `items` in place (so later rounds
 * resend exactly the same bytes) and returns the pass, if one ran.
 */
export function pruneToolResults(
	items: Item[],
	state: PruneState,
	options: PruneOptions = {},
): PruneEvent | undefined {
	state.calls++;
	const keepRecent = options.keepRecentToolResults ?? 3;
	const batchSize = options.batchSize ?? 12;
	const maxStale = options.maxStaleLength ?? 300;
	const pinned = new Set(options.pinnedTools ?? DEFAULT_PINNED);
	if (state.dedupedThrough > items.length) {
		// The caller replaced earlier items (history repair): start over.
		state.dedupedThrough = 0;
		state.fingerprints.clear();
	}
	const dedupeCalls = callIndex(items);
	for (let index = state.dedupedThrough; index < items.length; index++) {
		const item = items[index];
		if (!item || !isToolResult(item)) continue;
		const text = resultText(item);
		if (text === undefined || text.length < 200) continue;
		// A plan sent back or a question answered means something where it sits;
		// the same reply twice is two decisions, not a repeat to collapse.
		const producer = dedupeCalls.get(callId(item) ?? "")?.name;
		if (producer && pinned.has(producer)) continue;
		// A failure is kept word for word each time. Collapsed into "identical to
		// an earlier result", the model could not see why the call failed (that
		// earlier result had often been pruned away too) and kept retrying the
		// same call: four ChatTask creates in a row, each answered by a marker.
		if (text.startsWith("Tool failed:")) continue;
		const fingerprint = createHash("sha256")
			.update(text)
			.digest("hex")
			.slice(0, 12);
		if (state.fingerprints.has(fingerprint)) {
			item[contentKey(item)] =
				`${DUPLICATE} identical to earlier result ${fingerprint}. Reuse that observation instead of repeating the same tool call.]`;
		} else state.fingerprints.set(fingerprint, index);
	}
	state.dedupedThrough = items.length;

	const results: number[] = [];
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		if (item && isToolResult(item)) results.push(index);
	}
	const stale = results.slice(0, Math.max(0, results.length - keepRecent));
	const calls = callIndex(items);
	const prunable = stale.filter((index) => {
		const item = items[index] as Item;
		const text = resultText(item);
		if (text === undefined || alreadyReduced(text)) return false;
		const name = calls.get(callId(item) ?? "")?.name;
		return !(name && pinned.has(name));
	});
	const window = options.contextWindow;
	// The least a pass must free, kept in proportion for a small window.
	const scaled = (tokens: number) =>
		window !== undefined && window > 0
			? Math.min(tokens, Math.ceil(window * 0.02))
			: tokens;
	const size = window !== undefined && window > 0 ? estimate(items) : 0;
	const overThreshold =
		window !== undefined &&
		window > 0 &&
		size > window * (options.thresholdRatio ?? 0.6);
	const overResume =
		window !== undefined &&
		window > 0 &&
		size > window * (options.resumeRatio ?? 0.75);
	// A batch pass is about cost, not pressure, so it must never take away what
	// the agent is working from: a file it read stays whole (the threshold pass
	// still elides it when the window really fills, and says what to re-read).
	// Cutting every file to 300 characters after twelve more tool calls left a
	// long investigation unable to see the code it was about to change.
	const oldTurns =
		options.cacheCold && options.oldTurnsBefore !== undefined
			? options.oldTurnsBefore
			: -1;
	const batchCandidates = prunable.filter(
		(index) =>
			(resultText(items[index] as Item)?.length ?? 0) > maxStale &&
			(index < oldTurns ||
				!READ_TOOLS.has(
					calls.get(callId(items[index] as Item) ?? "")?.name ?? "",
				)),
	);
	// Past the threshold, the first pass stubs everything stale; later ones
	// wait until the request has grown to the resume ratio and a handful of new
	// stale results have piled up, so a run that stays near the limit rebuilds
	// its cache in a few big steps, not every few rounds.
	const reason =
		overThreshold &&
		(!state.thresholdPruned ||
			(overResume && prunable.length >= Math.min(batchSize, 6)))
			? "threshold"
			: (options.cacheCold || options.warmBatch !== false) &&
					batchCandidates.length >=
						(options.cacheCold ? Math.min(batchSize, COLD_BATCH) : batchSize)
				? "batch"
				: undefined;
	if (!reason) return undefined;
	const targets = reason === "threshold" ? prunable : batchCandidates;
	if (!targets.length) return undefined;
	if (reason === "batch") {
		// Calls left before the window forces a pass that rewrites the cache
		// anyway: a batch pass only pays back until then.
		const boundary =
			window !== undefined && window > 0
				? window *
					(state.thresholdPruned
						? (options.resumeRatio ?? 0.75)
						: (options.thresholdRatio ?? 0.6))
				: Number.POSITIVE_INFINITY;
		const tokensPerCall = Math.max(1, size / state.calls);
		const callsToBoundary = Math.max(0, (boundary - size) / tokensPerCall);
		if (options.cacheCold) {
			// Nothing extra is rewritten: only whether it frees anything.
			let freed = 0;
			for (const index of targets)
				freed += Math.max(
					0,
					(resultText(items[index] as Item)?.length ?? 0) - maxStale,
				);
			if (freed / 4 < (options.minSavedTokens ?? scaled(COLD_MIN_SAVED_TOKENS)))
				return undefined;
		} else if (!batchPaysBack(items, targets, state, options, callsToBoundary))
			return undefined;
	}
	if (reason === "threshold") {
		// The window forces this pass, but rewriting the cache for results that
		// barely shrink only moves the boundary (a pass that cut 130 results
		// saved 123 tokens and rebuilt the cache for nothing). Weigh what it
		// would free before touching anything.
		let freed = 0;
		for (const index of targets) {
			const item = items[index] as Item;
			const text = resultText(item) ?? "";
			const call = calls.get(callId(item) ?? "");
			const next = elidedToolResult(
				call?.name ?? "tool",
				call?.args ?? "",
				text,
			);
			freed += Math.max(0, text.length - next.length);
		}
		if (freed / 4 < (options.minSavedTokens ?? scaled(FORCED_MIN_SAVED_TOKENS)))
			return undefined;
	}
	let saved = 0;
	let firstChanged = Number.POSITIVE_INFINITY;
	for (const index of targets) {
		const item = items[index] as Item;
		const text = resultText(item) ?? "";
		const call = calls.get(callId(item) ?? "");
		const next =
			reason === "threshold"
				? elidedToolResult(call?.name ?? "tool", call?.args ?? "", text)
				: `${text.slice(0, maxStale)}\n\n${CONDENSED}condensed to keep context bounded. Re-run narrowly only if the omitted detail is needed.]`;
		if (next.length >= text.length) continue;
		saved += text.length - next.length;
		item[contentKey(item)] = next;
		firstChanged = Math.min(firstChanged, index);
	}
	if (!Number.isFinite(firstChanged)) return undefined;
	state.passes++;
	if (reason === "threshold") state.thresholdPruned = true;
	return {
		reason,
		pruned: targets.length,
		savedTokens: Math.ceil(saved / 4),
		firstChanged,
	};
}

/**
 * Whether a batch pass will cost less than it saves. The pass rewrites the
 * cache from its first changed message on: every token after that point is
 * written instead of read. What it saves is reading the dropped tokens on each
 * later call. A run that has already made N requests tends to make about N
 * more, so early in a run a pass rarely pays and later in a long one it
 * nearly always does (a threshold pass, forced by the window, never asks).
 */
function batchPaysBack(
	items: Item[],
	targets: number[],
	state: PruneState,
	options: PruneOptions,
	callsToBoundary: number,
	maxStaleLength = options.maxStaleLength ?? 300,
): boolean {
	const write = options.writeMultiplier ?? 1.25;
	let savedChars = 0;
	for (const index of targets) {
		const text = resultText(items[index] as Item) ?? "";
		savedChars += Math.max(0, text.length - maxStaleLength);
	}
	const first = Math.min(...targets);
	const rewritten = estimate(items.slice(first));
	const saved = savedChars / 4;
	const expectedRemainingCalls = Math.min(state.calls, callsToBoundary);
	return 0.1 * saved * expectedRemainingCalls >= (write - 0.1) * rewritten;
}

/** Characters of an old assistant message that stay when a run is trimmed. */
const TRIM_KEEP_TEXT = 1_500;
/** A file the model read that is this short stays whole in a trim: it costs
 * little to keep and a stub only sends the model back to read it again. */
const TRIM_KEEP_SMALL_READ = 3_000;
/** Longest string argument of an old tool call that stays whole. */
const TRIM_KEEP_ARG = 240;

export type TrimEvent = {
	trimmedResults: number;
	trimmedCalls: number;
	trimmedText: number;
	savedTokens: number;
};

function trimArguments(raw: string): string | undefined {
	if (raw.length <= 600) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return undefined;
	let changed = false;
	const next: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(parsed)) {
		const text =
			typeof value === "string"
				? value
				: value !== null && typeof value === "object"
					? JSON.stringify(value)
					: undefined;
		if (text !== undefined && text.length > TRIM_KEEP_ARG) {
			next[key] =
				`${text.slice(0, TRIM_KEEP_ARG - 40)}… [${text.length - (TRIM_KEEP_ARG - 40)} more characters trimmed to keep the context small]`;
			changed = true;
		} else next[key] = value;
	}
	return changed ? JSON.stringify(next) : undefined;
}

/**
 * A deliberate, deeper pass for a long run, in place of throwing the run away
 * and starting over from a summary. Everything the person said, everything the
 * model said in words, and every pinned result (a question they answered, a
 * plan they approved, the to-do list) stays word for word. What goes is what
 * the model can fetch again: old tool results become a one-line stub saying
 * what to re-run, the large arguments of old tool calls (a file it wrote, a
 * long command) are cut to a stub, and very long old assistant messages are
 * shortened. Only items from `from` on are touched (earlier ones are saved
 * history, handled elsewhere), the last `keepRecentToolResults` results stay
 * whole, and no item is removed, so every call keeps its result and both wire
 * shapes stay valid.
 */
export function trimRunItems(
	items: Item[],
	from: number,
	options: { keepRecentToolResults?: number; pinnedTools?: string[] } = {},
): TrimEvent {
	const pinned = new Set(options.pinnedTools ?? DEFAULT_PINNED);
	const keepRecent = options.keepRecentToolResults ?? 3;
	const calls = callIndex(items);
	const resultIndexes: number[] = [];
	for (let index = from; index < items.length; index++) {
		const item = items[index];
		if (item && isToolResult(item)) resultIndexes.push(index);
	}
	const keepWhole = new Set(resultIndexes.slice(-keepRecent));
	// The last assistant message and what follows it are the live step.
	let lastAssistant = -1;
	for (let index = items.length - 1; index >= from; index--) {
		const candidate = items[index];
		if (
			candidate?.role === "assistant" ||
			candidate?.type === "function_call"
		) {
			lastAssistant = index;
			break;
		}
	}
	const event: TrimEvent = {
		trimmedResults: 0,
		trimmedCalls: 0,
		trimmedText: 0,
		savedTokens: 0,
	};
	let saved = 0;
	for (let index = from; index < items.length; index++) {
		const item = items[index];
		if (!item) continue;
		if (isToolResult(item)) {
			if (keepWhole.has(index)) continue;
			const text = resultText(item);
			if (text === undefined || text.length < 200 || alreadyReduced(text))
				continue;
			const call = calls.get(callId(item) ?? "");
			if (call && pinned.has(call.name)) continue;
			if (
				call &&
				READ_TOOLS.has(call.name) &&
				text.length <= TRIM_KEEP_SMALL_READ
			)
				continue;
			const next = elidedToolResult(
				call?.name ?? "tool",
				call?.args ?? "",
				text,
			);
			if (next.length >= text.length) continue;
			saved += text.length - next.length;
			item[contentKey(item)] = next;
			event.trimmedResults++;
			continue;
		}
		if (index >= lastAssistant) continue;
		if (item.type === "function_call" && typeof item.arguments === "string") {
			if (pinned.has(String(item.name ?? ""))) continue;
			const next = trimArguments(item.arguments);
			if (next === undefined) continue;
			saved += item.arguments.length - next.length;
			item.arguments = next;
			event.trimmedCalls++;
			continue;
		}
		if (item.role !== "assistant") continue;
		if (Array.isArray(item.tool_calls)) {
			for (const call of item.tool_calls as Array<Record<string, unknown>>) {
				const fn = call.function as Record<string, unknown> | undefined;
				if (!fn || typeof fn.arguments !== "string") continue;
				if (pinned.has(String(fn.name ?? ""))) continue;
				const next = trimArguments(fn.arguments);
				if (next === undefined) continue;
				saved += fn.arguments.length - next.length;
				fn.arguments = next;
				event.trimmedCalls++;
			}
		}
		if (
			typeof item.content === "string" &&
			item.content.length > TRIM_KEEP_TEXT * 1.3
		) {
			const next = `${item.content.slice(0, TRIM_KEEP_TEXT)}… [${item.content.length - TRIM_KEEP_TEXT} more characters trimmed to keep the context small]`;
			saved += item.content.length - next.length;
			item.content = next;
			event.trimmedText++;
		}
	}
	event.savedTokens = Math.ceil(saved / 4);
	return event;
}
