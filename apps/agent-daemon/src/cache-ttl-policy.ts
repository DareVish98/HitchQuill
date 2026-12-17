/**
 * Which prompt-cache lifetime a chat's rolling tail should use.
 *
 * A cache write costs 2x the base input price with the 1-hour lifetime and
 * 1.25x with the 5-minute one, while a read costs the same either way. So the
 * two lifetimes trade off like this:
 *
 *  - The 1-hour tail costs an extra 0.75x on every token the chat writes.
 *  - The 5-minute tail risks a break: if the person is away for more than five
 *    minutes the whole history is written again, about 1.15x its size more
 *    than reading it would have cost.
 *
 * Which is cheaper depends on the chat. A new or small chat has little history
 * to rewrite, so the short tail always wins (a one-off task never pays for an
 * hour it will not use). A big chat has a lot to lose from one break, so even
 * a small chance of one justifies the long tail. The chance comes from the
 * chat's own recent gaps between turns and between calls: a chat that is
 * worked on continuously, or an orchestrator that checks in every thirty
 * seconds, never breaks; one that is regularly left alone often does. A turn
 * that has run for ten minutes was almost certainly left unattended, so it
 * counts as likely to be followed by a break even in a chat with no history.
 *
 * The start of the prompt (system and tools) always keeps the long lifetime,
 * since it rarely changes.
 *
 * A chat's history here is also saved (cache-state-persist.ts) when the daemon
 * turns that on: after a restart the next call still knows the cache it left
 * is warm and which lifetime it asked for, instead of switching lifetimes and
 * missing the cache.
 */
import {
	cacheStateDirectory,
	readCacheState,
	writeCacheState,
} from "./cache-state-persist.js";

/** A gap this short means the next turn would have found a 5-minute cache. */
export const SHORT_GAP_MS = 4 * 60_000;
/** How many recent gaps are looked at. */
export const GAPS_KEPT = 8;
/** A turn that has run this long was most likely left unattended: nobody
 * sits through ten minutes of work, so they are probably not back within five
 * minutes of its end. */
export const UNATTENDED_RUN_MS = 10 * 60_000;
/** The chance of a break once a turn has run that long. */
const UNATTENDED_CHANCE = 0.8;
/** What a break costs, in multiples of the history's size. */
const REWRITE_COST = 1.15;
/** What the long tail costs extra, in multiples of the tokens written. */
const LONG_TAIL_EXTRA = 0.75;
/** How much a turn adds to the prompt before the chat has shown it. */
const DEFAULT_TURN_TOKENS = 20_000;

const MAX_SESSIONS = 500;

type Usage = {
	lastCallAt?: number;
	/** The `lastCallAt` whose gap is already in `gaps`. */
	counted?: number;
	gaps: number[];
	/** When the current turn started. */
	runStartedAt?: number;
	/** The prompt size at the last finished call. */
	promptTokens: number;
	/** The prompt size when the previous turn started. */
	lastTurnStartTokens?: number;
	/** The prompt size at this turn's first call: what it started from. */
	turnBaseline?: number;
	/** What a turn typically adds to the prompt. */
	turnGrowth?: number;
	/** Whether the last call's rolling tail asked for the 1-hour lifetime: what
	 * decides when its cache expires, not what the next call would choose. */
	lastTailLong?: boolean;
};

const sessions = new Map<string, Usage>();
/** Chats already looked for on disk in this daemon. */
const loaded = new Set<string>();

const persistName = (sessionId: string) => `ttl\0${sessionId}`;

/** This chat's history: in memory, else saved by an earlier daemon. */
function known(sessionId: string): Usage | undefined {
	const usage = sessions.get(sessionId);
	if (usage || loaded.has(sessionId)) return usage;
	loaded.add(sessionId);
	const saved = readCacheState<Usage>(persistName(sessionId));
	if (!saved || !Array.isArray(saved.gaps)) return undefined;
	// A turn that was running when the daemon stopped is not running now.
	const restored: Usage = { ...saved, runStartedAt: undefined };
	sessions.set(sessionId, restored);
	return restored;
}

function save(sessionId: string): void {
	writeCacheState(persistName(sessionId), () => sessions.get(sessionId));
}

function usageOf(sessionId: string): Usage {
	let usage = known(sessionId);
	if (!usage) {
		usage = { gaps: [], promptTokens: 0 };
		sessions.set(sessionId, usage);
		while (sessions.size > MAX_SESSIONS) {
			const oldest = sessions.keys().next().value;
			if (oldest === undefined) break;
			sessions.delete(oldest);
		}
	}
	return usage;
}

/** A new turn starts: how long since this chat's last model call. */
export function noteRunStart(
	sessionId: string | undefined,
	now: number = Date.now(),
): void {
	if (!sessionId) return;
	const usage = usageOf(sessionId);
	save(sessionId);
	usage.runStartedAt = now;
	usage.turnBaseline = undefined;
	if (usage.lastCallAt !== undefined) {
		usage.gaps = [...usage.gaps, now - usage.lastCallAt].slice(-GAPS_KEPT);
		usage.counted = usage.lastCallAt;
	}
	if (usage.promptTokens > 0) {
		if (usage.lastTurnStartTokens)
			usage.turnGrowth = smooth(
				usage.turnGrowth,
				usage.promptTokens - usage.lastTurnStartTokens,
			);
		usage.lastTurnStartTokens = usage.promptTokens;
	}
}

function smooth(previous: number | undefined, sample: number): number {
	const value = Math.max(sample, 0);
	return previous === undefined ? value : (previous + value) / 2;
}

/** A model call is about to be sent. A long stall since the last call inside
 * a running turn (a slow build, a long test run) also counts as a break: a
 * 5-minute cache would have expired there too. Quick calls inside a turn are
 * not recorded, or they would crowd out the gaps between turns. */
export function noteStall(
	sessionId: string | undefined,
	now: number = Date.now(),
): void {
	if (!sessionId) return;
	const usage = usageOf(sessionId);
	if (usage.lastCallAt === undefined || usage.counted === usage.lastCallAt)
		return;
	const gap = now - usage.lastCallAt;
	if (gap < SHORT_GAP_MS) return;
	usage.gaps = [...usage.gaps, gap].slice(-GAPS_KEPT);
	usage.counted = usage.lastCallAt;
	save(sessionId);
}

/** A model call finished, with the size of the prompt it sent. */
export function noteCall(
	sessionId: string | undefined,
	now: number = Date.now(),
	promptTokens?: number,
	tailLong?: boolean,
): void {
	if (!sessionId) return;
	const usage = usageOf(sessionId);
	save(sessionId);
	usage.lastCallAt = now;
	if (tailLong !== undefined) usage.lastTailLong = tailLong;
	if (promptTokens) {
		usage.promptTokens = promptTokens;
		usage.turnBaseline ??= promptTokens;
	}
}

/** True when the short tail is the cheaper bet for this chat: what a break
 * would cost (its history, times the chance of a break) is less than what the
 * long tail charges extra on a typical turn. */
export function tailCanUseShortTtl(
	sessionId: string | undefined,
	now: number = Date.now(),
): boolean {
	if (!sessionId) return false;
	const usage = known(sessionId);
	const gaps = usage?.gaps ?? [];
	const breaks = gaps.filter((gap) => gap >= SHORT_GAP_MS).length;
	// A chat with no gaps yet is given a modest chance rather than none, and a
	// chat with many quick gaps a small one rather than zero.
	const unattended =
		usage?.runStartedAt !== undefined &&
		now - usage.runStartedAt >= UNATTENDED_RUN_MS;
	const chanceOfBreak = Math.max(
		(breaks + 0.25) / (gaps.length + 1),
		unattended ? UNATTENDED_CHANCE : 0,
	);
	const history = usage?.promptTokens ?? 0;
	// What a turn adds: the usual size, or what this turn has already added if
	// that is more (one long run, such as building a dashboard, writes far more
	// than a typical turn and should not be judged as a typical one).
	const addedThisTurn = Math.max(
		usage?.turnBaseline === undefined
			? 0
			: (usage.promptTokens ?? 0) - usage.turnBaseline,
		0,
	);
	const turn = Math.max(
		usage?.turnGrowth ?? DEFAULT_TURN_TOKENS,
		addedThisTurn,
		1_000,
	);
	return REWRITE_COST * history * chanceOfBreak < LONG_TAIL_EXTRA * turn;
}

/** How long ago this chat's last model call finished, or undefined when none
 * has in this daemon. Used to tell that its prompt cache has expired. */
export function msSinceLastCall(
	sessionId: string | undefined,
	now: number = Date.now(),
): number | undefined {
	if (!sessionId) return undefined;
	const last = known(sessionId)?.lastCallAt;
	return last === undefined ? undefined : now - last;
}

/**
 * Whether this chat's prompt cache has expired: its last call was longer ago
 * than the lifetime that call asked for. A chat with no call on record counts
 * as expired only while the cache state is saved across restarts (then none
 * on record means none in the last hour); otherwise it is not known.
 */
export function promptCacheExpired(
	sessionId: string,
	now: number = Date.now(),
): boolean {
	const since = msSinceLastCall(sessionId, now);
	if (since === undefined) return cacheStateDirectory() !== undefined;
	// Unknown lifetime: assume the long one, so a warm cache is never called
	// cold.
	const long = lastTailWasLong(sessionId) ?? true;
	return since > (long ? 3_600_000 : 300_000);
}

/** The prompt size of this chat's last finished model call, or 0. */
export function lastPromptTokens(sessionId: string | undefined): number {
	return (sessionId && known(sessionId)?.promptTokens) || 0;
}

/** Whether this chat's last call asked for the 1-hour tail, if known. */
export function lastTailWasLong(
	sessionId: string | undefined,
): boolean | undefined {
	return sessionId ? known(sessionId)?.lastTailLong : undefined;
}

/** Test hook: how many gaps are recorded for a chat. */
export function recordedGaps(sessionId: string): number {
	return sessions.get(sessionId)?.gaps.length ?? 0;
}

/** A request's fingerprint (prompt-cache.ts's PrefixFingerprint). */
type Fingerprint = { tools: string; system: string; messages: string[] };

/**
 * What each chat's last request sent (as a fingerprint), so a turn's first
 * call can say where it stopped matching it: a cross-turn cache rebuild that
 * nothing explained before. Saved with the other cache state across restarts.
 */
const lastSent = new Map<string, Fingerprint>();
const lastSentLoaded = new Set<string>();
const MAX_LAST_SENT = 200;

export function lastSentKey(
	profileId: string,
	model: string | undefined,
	sessionId: string,
): string {
	return `fingerprint\0${profileId}\0${model ?? ""}\0${sessionId}`;
}

export function lastSentOf(key: string): Fingerprint | undefined {
	const known = lastSent.get(key);
	if (known || lastSentLoaded.has(key)) return known;
	lastSentLoaded.add(key);
	const saved = readCacheState<Fingerprint>(key);
	if (!saved || !Array.isArray(saved.messages)) return undefined;
	lastSent.set(key, saved);
	return saved;
}

export function rememberLastSent(key: string, fingerprint: Fingerprint): void {
	lastSentLoaded.add(key);
	lastSent.delete(key);
	lastSent.set(key, fingerprint);
	while (lastSent.size > MAX_LAST_SENT) {
		const oldest = lastSent.keys().next().value;
		if (oldest === undefined) break;
		lastSent.delete(oldest);
	}
	writeCacheState(key, () => lastSent.get(key));
}

/** Test hook: forget every chat's history. */
export function resetCacheTtlPolicy(): void {
	sessions.clear();
	loaded.clear();
	lastSent.clear();
	lastSentLoaded.clear();
}
