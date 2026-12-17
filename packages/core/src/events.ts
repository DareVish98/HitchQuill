import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type DurableEvent<T = unknown> = {
	id: string;
	streamId: string;
	sequence: number;
	commandId: string;
	type: string;
	payload: T;
	recordedAt: string;
	previousHash: string;
	hash: string;
};

export type EventPage<T = unknown> = {
	events: DurableEvent<T>[];
	cursor: number;
	nextCursor: number;
	hasMore: boolean;
	gap: { expected: number; actual: number } | null;
};

type EventFile = {
	version: 1;
	events: DurableEvent[];
	commandResults: Record<string, { sequence: number; eventIds: string[] }>;
	snapshots: Record<
		string,
		{ sequence: number; state: unknown; hash: string; recordedAt: string }
	>;
};

const EMPTY: EventFile = {
	version: 1,
	events: [],
	commandResults: {},
	snapshots: {},
};

/** How long events that do not need to be on disk at once may wait for the
 * next write. */
const LAZY_FLUSH_MS = 1_000;

export class DurableEventStore {
	private queue: Promise<unknown> = Promise.resolve();
	// The whole log is one file that is rewritten on every save, and on a busy
	// workspace it is tens of megabytes (about 200 ms of blocked event loop and a
	// full rewrite each time). So saves are shared: callers who arrive while one
	// is running wait for a single follow-up write instead of each starting
	// their own, and events that are only progress notes are written lazily.
	private writing?: Promise<void>;
	private followUp?: Promise<void>;
	private lazyTimer?: ReturnType<typeof setTimeout>;
	private dirty = false;
	// One daemon owns this file. Keep one parsed copy and, importantly, one
	// in-flight read: SubagentManager.list() replays many streams concurrently,
	// and reparsing the full multi-megabyte log once per run exhausted the heap.
	private loaded?: Promise<EventFile>;

	constructor(private readonly path: string) {}

	async append<T>(
		streamId: string,
		commandId: string,
		inputs: Array<{ type: string; payload: T }>,
		options: {
			/** Do not wait for the write: the events are in memory at once and
			 * reach the disk within a second. For progress notes that are not
			 * worth a rewrite of the whole log each. */
			lazy?: boolean;
		} = {},
	): Promise<{ events: DurableEvent<T>[]; duplicate: boolean }> {
		const result = await this.exclusive(async () => {
			const file = await this.load();
			const prior = file.commandResults[commandId];
			if (prior) {
				return {
					events: file.events.filter((event) =>
						prior.eventIds.includes(event.id),
					) as DurableEvent<T>[],
					duplicate: true,
				};
			}
			const stream = file.events.filter((event) => event.streamId === streamId);
			let sequence = stream.at(-1)?.sequence ?? 0;
			let previousHash = stream.at(-1)?.hash ?? "GENESIS";
			const events = inputs.map((input) => {
				const unsigned = {
					id: randomUUID(),
					streamId,
					sequence: ++sequence,
					commandId,
					type: input.type,
					payload: input.payload,
					recordedAt: new Date().toISOString(),
					previousHash,
				};
				const event = { ...unsigned, hash: digest(unsigned) };
				previousHash = event.hash;
				return event;
			});
			file.events.push(...events);
			file.commandResults[commandId] = {
				sequence,
				eventIds: events.map((event) => event.id),
			};
			this.dirty = true;
			return { events, duplicate: false };
		});
		if (result.duplicate) {
			// Recorded by an earlier call that may still be writing.
			await (this.followUp ?? this.writing);
			return result;
		}
		if (options.lazy) this.scheduleFlush();
		else await this.commit();
		return result;
	}

	/** Writes anything still waiting for the disk. */
	async flush(): Promise<void> {
		if (this.dirty) await this.commit();
		else await (this.followUp ?? this.writing);
	}

	async read<T = unknown>(
		streamId: string,
		cursor = 0,
		limit = 100,
	): Promise<EventPage<T>> {
		const events: DurableEvent<T>[] = [];
		const pageSize = Math.max(1, Math.min(limit, 1_000));
		let latest = 0;
		// A completed sub-agent can have thousands of events in a shared log.
		// Collect its page and latest cursor in one pass instead of filtering
		// the entire log twice for every page requested by View output.
		for (const event of (await this.load()).events) {
			if (event.streamId !== streamId) continue;
			latest = event.sequence;
			if (event.sequence > cursor && events.length < pageSize)
				events.push(event as DurableEvent<T>);
		}
		const first = events[0];
		const nextCursor = events.at(-1)?.sequence ?? cursor;
		return {
			events,
			cursor,
			nextCursor,
			hasMore: nextCursor < latest,
			gap:
				first && first.sequence !== cursor + 1
					? { expected: cursor + 1, actual: first.sequence }
					: null,
		};
	}

	async verify(
		streamId: string,
	): Promise<{ valid: boolean; sequence: number }> {
		const events = (await this.load()).events.filter(
			(event) => event.streamId === streamId,
		);
		let previousHash = "GENESIS";
		let sequence = 0;
		for (const event of events) {
			const { hash, ...unsigned } = event;
			if (
				event.sequence !== sequence + 1 ||
				event.previousHash !== previousHash ||
				digest(unsigned) !== hash
			) {
				return { valid: false, sequence };
			}
			sequence = event.sequence;
			previousHash = event.hash;
		}
		return { valid: true, sequence };
	}

	async snapshot<T>(
		streamId: string,
		sequence: number,
		state: T,
	): Promise<void> {
		await this.exclusive(async () => {
			const file = await this.load();
			const verified = await this.verify(streamId);
			if (!verified.valid || sequence > verified.sequence)
				throw new Error("snapshot cursor is not verified");
			file.snapshots[streamId] = {
				sequence,
				state,
				hash: digest({ streamId, sequence, state }),
				recordedAt: new Date().toISOString(),
			};
			this.dirty = true;
		});
		await this.commit();
	}

	async replay<T>(
		streamId: string,
		reducer: (state: T, event: DurableEvent) => T,
		initial: T,
	): Promise<{ state: T; cursor: number }> {
		const file = await this.load();
		const snapshot = file.snapshots[streamId];
		let state = (snapshot?.state as T | undefined) ?? initial;
		let cursor = snapshot?.sequence ?? 0;
		for (const event of file.events) {
			if (event.streamId !== streamId || event.sequence <= cursor) continue;
			if (event.sequence !== cursor + 1)
				throw new Error(
					`event gap: expected ${cursor + 1}, got ${event.sequence}`,
				);
			state = reducer(state, event);
			cursor = event.sequence;
		}
		return { state, cursor };
	}

	private async load(): Promise<EventFile> {
		this.loaded ??= this.loadFromDisk();
		return this.loaded;
	}

	private async loadFromDisk(): Promise<EventFile> {
		try {
			const parsed = JSON.parse(await readFile(this.path, "utf8")) as EventFile;
			return {
				version: 1,
				events: parsed.events ?? [],
				commandResults: parsed.commandResults ?? {},
				snapshots: parsed.snapshots ?? {},
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				return structuredClone(EMPTY);
			throw error;
		}
	}

	/** Resolves once everything appended so far is on disk. */
	private commit(): Promise<void> {
		clearTimeout(this.lazyTimer);
		this.lazyTimer = undefined;
		if (!this.writing) return this.startWrite();
		// A write is running and may have started before this caller's events
		// were added: one follow-up write covers everyone who arrives meanwhile.
		this.followUp ??= this.writing
			.catch(() => undefined)
			.then(() => {
				this.followUp = undefined;
				return this.startWrite();
			});
		return this.followUp;
	}

	private startWrite(): Promise<void> {
		// Everything in memory when the write takes its copy is in it; anything
		// added from here on marks the log dirty again.
		this.dirty = false;
		const run: Promise<void> = this.save().finally(() => {
			if (this.writing === run) this.writing = undefined;
		});
		this.writing = run;
		return run;
	}

	private scheduleFlush(): void {
		if (this.lazyTimer) return;
		this.lazyTimer = setTimeout(() => {
			this.lazyTimer = undefined;
			void this.commit().catch((error) => {
				process.stderr.write(
					`[hitchquill-daemon] failed to write the event log: ${error instanceof Error ? error.message : String(error)}\n`,
				);
			});
		}, LAZY_FLUSH_MS);
		this.lazyTimer.unref();
	}

	private async save(): Promise<void> {
		const file = await this.load();
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(temporary, JSON.stringify(file, null, 2));
		await rename(temporary, this.path);
	}

	private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(operation, operation);
		this.queue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
