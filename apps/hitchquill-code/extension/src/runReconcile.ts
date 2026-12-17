/**
 * Keeping the chat list and open chats honest about whether a run is going.
 *
 * Events can be late, lost or from another run, and a connection can drop and
 * come back without any status change a window sees. These pure helpers decide
 * when to stop trusting the events and ask the daemon, and what a stuck chat
 * should be settled to.
 */

/** A "running" chat with no event for this long is worth asking the daemon about. */
export const STALE_RUN_MS = 8_000;

/** The runs that already ended, bounded so a long session cannot grow it. */
export class FinishedRuns {
	private readonly ids = new Set<string>();
	private readonly limit: number;

	constructor(limit = 300) {
		this.limit = limit;
	}

	add(runId: string): void {
		this.ids.delete(runId);
		this.ids.add(runId);
		if (this.ids.size > this.limit) {
			const oldest = this.ids.values().next().value;
			if (oldest !== undefined) this.ids.delete(oldest);
		}
	}

	has(runId: string): boolean {
		return this.ids.has(runId);
	}
}

/** True for an event that would make a chat look busy again for a run that has
 * already ended (a late text or tool event, a duplicate message start). Only
 * a run_started opens a new run, and it always has a new id. */
export function isLateEventForFinishedRun(
	eventType: string,
	runId: string,
	finished: { has(runId: string): boolean },
): boolean {
	if (eventType === "done" || eventType === "error") return false;
	if (eventType === "run_started") return false;
	return finished.has(runId);
}

/** Whether a chat the window believes is running should be checked against the
 * daemon now: it says "running" (or "Starting…") but nothing has been heard. */
export function needsDaemonCheck(
	state: { status: string; activity?: string; updatedAt?: number },
	now: number,
): boolean {
	if (state.status !== "running") return false;
	const quiet = now - (state.updatedAt ?? 0);
	return quiet >= STALE_RUN_MS;
}

/** What to settle a chat to once the daemon says no run is going: the outcome
 * of the chat's last run as the saved session records it. */
export function settledOutcome(
	session: { runs?: Array<{ status?: string }> } | undefined,
): "completed" | "failed" {
	const last = session?.runs?.at(-1)?.status;
	return last === "failed" || last === "error" ? "failed" : "completed";
}

/** Counts consecutive "the daemon is not running this chat" answers, so one
 * answer that races a run starting never settles a live chat. */
export class IdleStreaks {
	private readonly counts = new Map<string, number>();

	/** Records an answer; returns true once the chat has been idle `needed` times in a row. */
	note(sessionId: string, active: boolean, needed = 2): boolean {
		if (active) {
			this.counts.delete(sessionId);
			return false;
		}
		const next = (this.counts.get(sessionId) ?? 0) + 1;
		if (next >= needed) {
			this.counts.delete(sessionId);
			return true;
		}
		this.counts.set(sessionId, next);
		return false;
	}

	reset(sessionId: string): void {
		this.counts.delete(sessionId);
	}
}
