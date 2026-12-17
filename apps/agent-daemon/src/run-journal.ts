import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * A tiny write-ahead journal of the tool calls a run has in flight.
 *
 * The session file already keeps every finished step, but a tool call that a
 * hard crash (out of memory, SIGKILL, power loss) cut off leaves a call with
 * no result, and nothing durable says whether it was still waiting for the
 * user's approval (so it never ran) or already running (so it may have
 * partly finished). This file records exactly that, one JSON line per
 * change, so the next start can settle each orphan call honestly instead of
 * guessing. It is deleted as soon as the run ends or the start has used it.
 */
export type JournalPhase = "running" | "approval" | "done";

export type JournalEntry = {
	runId: string;
	callId: string;
	phase: JournalPhase;
	/** The tail of the call's output so far (running calls only). */
	output?: string;
	at: string;
};

export type JournaledCall = {
	runId: string;
	phase: Exclude<JournalPhase, "done">;
	output?: string;
};

/** The most output kept per call; the journal is a hint, not a log. */
export const JOURNAL_OUTPUT_LIMIT = 4_000;
const OUTPUT_INTERVAL_MS = 2_000;

export class RunJournal {
	private ready: Promise<unknown> | undefined;
	private readonly chains = new Map<string, Promise<void>>();
	private readonly lastOutputAt = new Map<string, number>();

	constructor(private readonly dir: string) {}

	private fileFor(sessionId: string): string {
		return join(this.dir, `${encodeURIComponent(sessionId)}.jsonl`);
	}

	/** Appends one line. Never throws and never blocks the run: the journal
	 * is best effort, and a failed write only costs the next start a hint. */
	record(
		sessionId: string,
		entry: Omit<JournalEntry, "at">,
		now = new Date(),
	): void {
		const key = `${entry.runId}\0${entry.callId}`;
		if (entry.output !== undefined) {
			// Output arrives in many small chunks; keep one line every couple of seconds.
			const last = this.lastOutputAt.get(key) ?? 0;
			if (now.getTime() - last < OUTPUT_INTERVAL_MS) return;
			this.lastOutputAt.set(key, now.getTime());
		}
		if (entry.phase === "done") this.lastOutputAt.delete(key);
		const line = `${JSON.stringify({
			...entry,
			...(entry.output !== undefined
				? { output: entry.output.slice(-JOURNAL_OUTPUT_LIMIT) }
				: {}),
			at: now.toISOString(),
		})}\n`;
		const path = this.fileFor(sessionId);
		const previous = this.chains.get(path) ?? Promise.resolve();
		const next = previous
			.then(async () => {
				this.ready ??= mkdir(this.dir, { recursive: true });
				await this.ready;
				await appendFile(path, line, { mode: 0o600 });
			})
			.catch(() => {
				this.ready = undefined;
			});
		this.chains.set(path, next);
		void next.finally(() => {
			if (this.chains.get(path) === next) this.chains.delete(path);
		});
	}

	/** Waits for queued writes; used before reading and by tests. */
	async settled(): Promise<void> {
		await Promise.all([...this.chains.values()]);
	}

	/** One run of a chat ended while another is still going: retire only this
	 * run's calls, and leave the other run's in-flight calls on record. */
	endRun(sessionId: string, runId: string, now = new Date()): void {
		this.record(sessionId, { runId, callId: "*", phase: "done" }, now);
	}

	/** The run ended: its journal has nothing left to say. */
	async clear(sessionId: string): Promise<void> {
		await this.chains.get(this.fileFor(sessionId));
		await rm(this.fileFor(sessionId), { force: true }).catch(() => undefined);
	}

	/** Every call that was still unfinished when the journals were last
	 * written, by session and call id. A torn last line is ignored. */
	async unfinished(): Promise<Map<string, Map<string, JournaledCall>>> {
		await this.settled();
		const result = new Map<string, Map<string, JournaledCall>>();
		let names: string[];
		try {
			names = await readdir(this.dir);
		} catch {
			return result;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			let sessionId: string;
			try {
				sessionId = decodeURIComponent(name.slice(0, -".jsonl".length));
			} catch {
				continue;
			}
			const calls = new Map<string, JournaledCall>();
			const text = await readFile(join(this.dir, name), "utf8").catch(() => "");
			for (const line of text.split("\n")) {
				if (!line.trim()) continue;
				let entry: JournalEntry;
				try {
					entry = JSON.parse(line) as JournalEntry;
				} catch {
					continue; // a final line cut off by the crash
				}
				if (!entry.callId || !entry.runId) continue;
				if (entry.phase === "done") {
					if (entry.callId === "*") {
						// The whole run ended (see endRun).
						for (const [id, call] of calls)
							if (call.runId === entry.runId) calls.delete(id);
					} else calls.delete(entry.callId);
					continue;
				}
				const earlier = calls.get(entry.callId);
				calls.set(entry.callId, {
					runId: entry.runId,
					phase: entry.phase,
					output: entry.output ?? earlier?.output,
				});
			}
			if (calls.size > 0) result.set(sessionId, calls);
		}
		return result;
	}

	/** Removes every journal; called once the start has settled what they describe. */
	async clearAll(): Promise<void> {
		await this.settled();
		let names: string[] = [];
		try {
			names = await readdir(this.dir);
		} catch {
			return;
		}
		await Promise.all(
			names
				.filter((name) => name.endsWith(".jsonl"))
				.map((name) => rm(join(this.dir, name), { force: true })),
		);
		this.lastOutputAt.clear();
	}
}
