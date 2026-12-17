import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { UsagePoster } from "./usage-reporter.js";

export type LocalUsageEvent = {
	key: string;
	occurredAt: string;
	inputTokens: number;
	outputTokens: number;
	/** Tokens written to the 1-hour cache, which cost more than 5-minute ones. */
	cacheWrite1hTokens?: number;
	/** What this app priced the call at, in millionths of a dollar. */
	reportedCostMicros?: number;
	/** How long the call took, so the server can fill in a time it never got. */
	latencyMs?: number;
	body: Record<string, unknown>;
};

/** A day or month already checked against the server, as
 * "count:input:output:1h-writes:app-price". A day confirmed before the last
 * parts were counted lacks them, so it is looked at once more. */
export type ConfirmedBuckets = Record<string, string>;

export type ReconcileResult = {
	/** Model calls compared with the server. */
	checked: number;
	/** Days or months where the server had less than this computer. */
	differing: number;
	sent: number;
	failed: number;
	signedOut: boolean;
	/** Days and months now known to be complete on the server; keep them for next time. */
	confirmed: ConfirmedBuckets;
};

const RECENT_DAYS = 35;
const BUCKETS_PER_REQUEST = 400;
const KEYS_PER_REQUEST = 500;
const EVENTS_PER_BATCH = 100;

type Bucket = {
	bucket: string;
	events: number;
	inputTokens: number;
	outputTokens: number;
	cacheWrite1hTokens: number;
	reportedCostMicros: number;
};

/**
 * Makes the server's record of this computer's usage match what this computer
 * saved, without creating load. For every day (or month) it has not already
 * confirmed, it asks the server which exact calls are missing and sends them,
 * 100 per request. A day whose calls are all there is remembered, together with
 * how many calls it had, so the next pass skips it until that changes.
 *
 * The server's per-day totals are NOT used to decide what is missing: they add
 * up every computer and every repository a person uses, so a day that one
 * repository's daemon was missing calls for could look complete because another
 * one had sent plenty. Events carry their live keys, so nothing is counted twice.
 */
export class UsageReconciler {
	constructor(
		private readonly poster: UsagePoster,
		private readonly options: {
			now?: () => Date;
			/** Pause between batches so catching up never bursts. */
			paceMs?: number;
		} = {},
	) {}

	async run(
		events: LocalUsageEvent[],
		mode: { recent: boolean },
		confirmedBefore: ConfirmedBuckets = {},
	): Promise<ReconcileResult> {
		const result: ReconcileResult = {
			checked: 0,
			differing: 0,
			sent: 0,
			failed: 0,
			signedOut: false,
			confirmed: { ...confirmedBefore },
		};
		if (!this.poster.signedIn()) return { ...result, signedOut: true };
		const now = (this.options.now ?? (() => new Date()))();
		const cutoff = new Date(now.getTime() - RECENT_DAYS * 86_400_000);
		const day = (event: LocalUsageEvent) => event.occurredAt.slice(0, 10);
		const month = (event: LocalUsageEvent) => event.occurredAt.slice(0, 7);
		const recent = events.filter(
			(event) => new Date(event.occurredAt) >= cutoff,
		);
		const older = mode.recent
			? []
			: events.filter((event) => new Date(event.occurredAt) < cutoff);
		result.checked = recent.length + older.length;
		const wanted: LocalUsageEvent[] = [];
		const signatures = new Map<string, string>();
		for (const [group, bucketOf] of [
			[recent, day],
			[older, month],
		] as const) {
			const buckets = new Map<string, Bucket>();
			for (const event of group) {
				const key = bucketOf(event);
				const entry = buckets.get(key) ?? {
					bucket: key,
					events: 0,
					inputTokens: 0,
					outputTokens: 0,
					cacheWrite1hTokens: 0,
					reportedCostMicros: 0,
				};
				entry.events++;
				entry.inputTokens += event.inputTokens;
				entry.outputTokens += event.outputTokens;
				entry.cacheWrite1hTokens += event.cacheWrite1hTokens ?? 0;
				entry.reportedCostMicros += event.reportedCostMicros ?? 0;
				buckets.set(key, entry);
			}
			for (const entry of buckets.values())
				signatures.set(
					entry.bucket,
					`${entry.events}:${entry.inputTokens}:${entry.outputTokens}:${entry.cacheWrite1hTokens}:${entry.reportedCostMicros}`,
				);
			// Only days that changed since they were last confirmed need a look.
			const unconfirmed = new Set(
				[...buckets.values()]
					.filter(
						(entry) =>
							result.confirmed[entry.bucket] !== signatures.get(entry.bucket),
					)
					.map((entry) => entry.bucket),
			);
			result.differing += unconfirmed.size;
			wanted.push(...group.filter((event) => unconfirmed.has(bucketOf(event))));
		}
		// Which exact calls of those days does the server lack?
		const toSend = new Map<string, LocalUsageEvent>();
		for (let i = 0; i < wanted.length; i += KEYS_PER_REQUEST) {
			if (i > 0) await sleep(Math.min(this.options.paceMs ?? 1_000, 250));
			const chunk = wanted.slice(i, i + KEYS_PER_REQUEST);
			const answer = (await this.poster.post("/v1/usage/reconcile/keys", {
				events: chunk.map((event) => ({
					key: event.key,
					inputTokens: event.inputTokens,
					outputTokens: event.outputTokens,
					...(event.cacheWrite1hTokens
						? { cacheWrite1hTokens: event.cacheWrite1hTokens }
						: {}),
					...(event.reportedCostMicros !== undefined
						? { reportedCostMicros: event.reportedCostMicros }
						: {}),
					...(event.latencyMs !== undefined
						? { latencyMs: event.latencyMs }
						: {}),
				})),
			})) as { missing?: string[]; mismatched?: string[] };
			const lacking = new Set([
				...(answer.missing ?? []),
				...(answer.mismatched ?? []),
			]);
			for (const event of chunk)
				if (lacking.has(event.key)) toSend.set(event.key, event);
		}
		const pending = [...toSend.values()];
		const incomplete = new Set<string>();
		for (let i = 0; i < pending.length; i += EVENTS_PER_BATCH) {
			if (i > 0) await sleep(this.options.paceMs ?? 1_000);
			const batch = pending.slice(i, i + EVENTS_PER_BATCH);
			try {
				const answer = (await this.poster.post("/v1/usage/events/batch", {
					events: batch.map((event) => event.body),
				})) as { accepted?: number; failed?: number };
				result.sent += answer.accepted ?? 0;
				result.failed += answer.failed ?? 0;
				// Part of the batch was refused: its days are not complete yet.
				if ((answer.failed ?? 0) > 0)
					for (const event of batch) {
						incomplete.add(day(event));
						incomplete.add(month(event));
					}
			} catch {
				result.failed += batch.length;
				for (const event of batch) {
					incomplete.add(day(event));
					incomplete.add(month(event));
				}
			}
		}
		// Everything the server lacked for a day is now there: remember it.
		for (const event of wanted)
			for (const bucket of [day(event), month(event)]) {
				const signature = signatures.get(bucket);
				if (signature && !incomplete.has(bucket))
					result.confirmed[bucket] = signature;
			}
		return result;
	}
}

const sleep = (ms: number) =>
	ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : undefined;

/** When this computer last reconciled, so it does at most one pass a day. */
export type ReconcileState = {
	lastRunAt?: string;
	fullDoneAt?: string;
	confirmed?: ConfirmedBuckets;
	/** Which rules the last full pass priced calls by (RECONCILE_VERSION). */
	version?: number;
};

/**
 * Bumped when the way calls are priced or compared changes, so every computer
 * goes through its whole saved history once more and the server's older
 * figures are corrected, not just those of the last 35 days. 2: the shared
 * pricing, 1-hour cache writes, tiers and the app's own rate-card price.
 */
export const RECONCILE_VERSION = 2;

/** Whether the next pass must cover all saved history, not just recent days. */
export function needsFullPass(state: ReconcileState): boolean {
	return (
		!state.fullDoneAt || !state.confirmed || state.version !== RECONCILE_VERSION
	);
}

export async function readReconcileState(
	path: string,
): Promise<ReconcileState> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as ReconcileState;
	} catch {
		return {};
	}
}

export async function writeReconcileState(
	path: string,
	state: ReconcileState,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
	await rename(temporary, path);
}

/** Whether a pass is due: never run, or the last one was over a day ago. */
export function reconcileDue(
	state: ReconcileState,
	now: Date,
	everyMs = 24 * 3_600_000,
): boolean {
	if (!state.lastRunAt) return true;
	// A full pass made under older pricing rules is done again.
	if (state.version !== RECONCILE_VERSION) return true;
	// A pass made before days were remembered cannot be trusted: do it again, in full.
	if (!state.confirmed) return true;
	return now.getTime() - new Date(state.lastRunAt).getTime() >= everyMs;
}
