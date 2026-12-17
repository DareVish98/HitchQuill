import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Session, SessionRun } from "@hitchquill/protocol";

/**
 * What a chat cost, kept after the chat is deleted. Deleting a chat removes its
 * history, but not what it spent: before a chat's file goes, one line with its
 * runs' usage (no messages, no prompts) is appended here, and the Usage page
 * counts it with the chats that still exist.
 *
 * Append-only, one JSON object per line, readable by this user only.
 */
export type LedgerEntry = {
	v: 1;
	deletedAt: string;
	session: {
		id: string;
		title: string;
		createdAt: string;
		updatedAt: string;
		activeModel?: string;
		parentSessionId?: string;
	};
	runs: SessionRun[];
};

/** The runs of a session that spent something (finished or not). */
export function spentRuns(session: Session): SessionRun[] {
	return session.runs.filter(
		(run) =>
			run.usage &&
			(run.usage.inputTokens > 0 ||
				run.usage.outputTokens > 0 ||
				(run.usage.calls?.length ?? 0) > 0),
	);
}

export class UsageLedger {
	constructor(private readonly path: string) {}

	/** Records a session's spend. Nothing is written for a chat that spent
	 * nothing. Returns whether a line was written. */
	async record(session: Session, now = new Date()): Promise<boolean> {
		const runs = spentRuns(session);
		if (runs.length === 0) return false;
		const entry: LedgerEntry = {
			v: 1,
			deletedAt: now.toISOString(),
			session: {
				id: session.id,
				title: session.title,
				createdAt: session.createdAt,
				updatedAt: session.updatedAt,
				...(session.activeModel ? { activeModel: session.activeModel } : {}),
				...(session.parentSessionId
					? { parentSessionId: session.parentSessionId }
					: {}),
			},
			// Only what the Usage page reads: no history, no tool output.
			runs: runs.map((run) => ({
				id: run.id,
				sessionId: session.id,
				status: run.status,
				startedAt: run.startedAt,
				updatedAt: run.updatedAt,
				...(run.completedAt ? { completedAt: run.completedAt } : {}),
				...(run.model ? { model: run.model } : {}),
				...(run.usage ? { usage: run.usage } : {}),
				...(run.primaryUsage ? { primaryUsage: run.primaryUsage } : {}),
				...(run.subagentUsages ? { subagentUsages: run.subagentUsages } : {}),
				...(run.auxiliaryUsages
					? { auxiliaryUsages: run.auxiliaryUsages }
					: {}),
				criteria: [],
				evidence: [],
			})) as SessionRun[],
		};
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		await appendFile(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
		return true;
	}

	/** Every deleted chat's spend, one entry per chat (the last line for it
	 * wins), oldest first. A damaged line is skipped, not fatal. */
	async list(): Promise<LedgerEntry[]> {
		let text: string;
		try {
			text = await readFile(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const bySession = new Map<string, LedgerEntry>();
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line) as LedgerEntry;
				if (entry.v === 1 && entry.session?.id && Array.isArray(entry.runs))
					bySession.set(entry.session.id, entry);
			} catch {
				// A half-written line from a crash; the rest still counts.
			}
		}
		return [...bySession.values()];
	}
}
