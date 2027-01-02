import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
	type AgentEvent,
	type RunArtifact,
	type RunIdentity,
	type RunLifecycleEvent,
	type RunLifecycleEventKind,
	RunLifecycleEvent as RunLifecycleEventSchema,
	type RunLifecycleStatus,
	type RunProjection,
	RunProjection as RunProjectionSchema,
} from "@hitchquill/protocol";

export const RUN_STORE_SCHEMA_VERSION = 2;

export class RunStoreGapError extends Error {
	constructor(
		readonly expected: number,
		readonly actual: number,
	) {
		super(`run event gap: expected ${expected}, got ${actual}`);
		this.name = "RunStoreGapError";
	}
}

export class RunStoreConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RunStoreConflictError";
	}
}

export class RunStoreEncryptionError extends Error {
	constructor(
		readonly code:
			| "RUN_STORE_KEY_MISSING"
			| "RUN_STORE_KEY_MISMATCH"
			| "RUN_STORE_CONTENT_INVALID",
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "RunStoreEncryptionError";
	}
}

export type RunEventInput = {
	kind: RunLifecycleEventKind;
	identity: RunIdentity;
	payload?: RunLifecycleEvent["payload"];
	recordedAt?: string;
};

export type RunEventPage = {
	events: RunLifecycleEvent[];
	cursor: number;
	nextCursor: number;
	hasMore: boolean;
	gap: { expected: number; actual: number } | null;
};

export type LegacyAgentEventPage = {
	events: Array<{ sequence: number; event: AgentEvent }>;
	nextCursor: number;
	truncatedBefore: number;
};

type EventRow = {
	id: string;
	run_id: string;
	sequence: number;
	command_id: string;
	kind: string;
	project_id: string;
	thread_id: string;
	run_kind: string;
	parent_run_id: string | null;
	task_id: string | null;
	legacy_session_id: string | null;
	recorded_at: string;
	payload: string;
	previous_hash: string;
	hash: string;
};

type IndexRow = {
	run_id: string;
	projection: string;
	sequence: number;
};

const TERMINAL = new Set<RunLifecycleStatus>([
	"completed",
	"failed",
	"cancelled",
]);

/** Where a run stands after its newest event, kept so that the next append
 * does not read, decode and validate what this store itself just wrote. */
type RunHead = { projection: RunProjection; hash: string };

const MAX_CACHED_RUNS = 64;

/** A streamed piece of a reply. Losing the last few to a power cut costs
 * nothing that matters (the transcript is saved on its own), so these do not
 * wait for the disk; the next event of any other kind syncs them too. */
function isStreamedText(input: RunEventInput): boolean {
	return (
		input.kind === "run.output" && input.payload?.agentEvent?.type === "text"
	);
}

/**
 * Versioned, append-only canonical run store.
 *
 * Operational identity/status columns are queryable SQLite indexes. Event
 * payloads and materialized projections are authenticated AES-256-GCM blobs
 * whenever a history key is supplied, keeping transcript-like content out of
 * indexes. A store first opened with a key atomically upgrades existing
 * plaintext rows before recording the key identifier.
 */
export class RunStore {
	private readonly database: DatabaseSync;
	private readonly encryptionKey?: Buffer;
	/** False: new rows are written as plain JSON and `encryptionKey`, if given,
	 * only opens rows an earlier version encrypted. */
	private readonly encryptWrites: boolean;
	private readonly listeners = new Set<
		(events: readonly RunLifecycleEvent[]) => void
	>();
	private closed = false;
	private readonly statements = new Map<string, StatementSync>();
	private readonly heads = new Map<string, RunHead>();
	/** Where an agent event sits in its run's rows: the row after which event
	 * number `index` comes, so the next page of a replay starts there. */
	private readonly pageMarks = new Map<
		string,
		{ index: number; sequence: number }
	>();
	private dataVersion = -1;
	private synchronous: "FULL" | "NORMAL" = "FULL";

	constructor(
		private readonly path: string,
		options: {
			encryptionKey?: string | Uint8Array;
			/** Defaults to true: a key encrypts what is written. Pass false to
			 * write plain JSON; a key then only decrypts older encrypted rows,
			 * which are rewritten as plain JSON in the background. */
			encryptWrites?: boolean;
		} = {},
	) {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		chmodSync(dirname(path), 0o700);
		this.encryptionKey = normalizeKey(options.encryptionKey);
		this.encryptWrites = options.encryptWrites !== false;
		this.database = new DatabaseSync(path);
		this.database.exec("PRAGMA journal_mode = WAL");
		this.database.exec("PRAGMA foreign_keys = ON");
		this.database.exec("PRAGMA synchronous = FULL");
		this.migrate();
		this.initializeEncryption();
		this.secureFiles();
	}

	/** A prepared statement, prepared once. Only for a fixed SQL text. */
	private statement(sql: string): StatementSync {
		let statement = this.statements.get(sql);
		if (!statement) {
			statement = this.database.prepare(sql);
			this.statements.set(sql, statement);
		}
		return statement;
	}

	/** Forgets what is remembered about runs when another connection (a second
	 * daemon on this workspace) has written to the file since. */
	private dropStaleCaches(): void {
		const { data_version: version } = this.statement(
			"PRAGMA data_version",
		).get() as { data_version: number };
		if (version === this.dataVersion) return;
		this.dataVersion = version;
		this.heads.clear();
		this.pageMarks.clear();
	}

	private head(runId: string): RunHead | undefined {
		this.dropStaleCaches();
		const cached = this.heads.get(runId);
		if (cached) return cached;
		const row = this.statement(
			"SELECT run_id, projection, sequence FROM run_index WHERE run_id = ?",
		).get(runId) as IndexRow | undefined;
		if (!row) return undefined;
		const latest = this.latestEvent(runId);
		const projection = RunProjectionSchema.parse(this.decode(row.projection));
		// A projection that is not at the newest event is not a head to build on.
		if (!latest || latest.sequence !== projection.cursor) return undefined;
		const head = { projection, hash: latest.hash };
		this.rememberHead(runId, head);
		return head;
	}

	private rememberHead(runId: string, head: RunHead): void {
		this.heads.delete(runId);
		this.heads.set(runId, head);
		if (this.heads.size > MAX_CACHED_RUNS) {
			const oldest = this.heads.keys().next().value;
			if (oldest !== undefined) this.heads.delete(oldest);
		}
	}

	private setSynchronous(mode: "FULL" | "NORMAL"): void {
		if (this.synchronous === mode) return;
		this.database.exec(`PRAGMA synchronous = ${mode}`);
		this.synchronous = mode;
	}

	get schemaVersion(): number {
		return Number(
			(
				this.database.prepare("PRAGMA user_version").get() as {
					user_version: number;
				}
			).user_version,
		);
	}

	getMetadata(key: string): string | undefined {
		return (
			this.database
				.prepare("SELECT value FROM run_store_meta WHERE key = ?")
				.get(key) as { value: string } | undefined
		)?.value;
	}

	setMetadata(key: string, value: string): void {
		this.database
			.prepare(`
				INSERT INTO run_store_meta (key, value) VALUES (?, ?)
				ON CONFLICT(key) DO UPDATE SET value=excluded.value
			`)
			.run(key, value);
	}

	hasCommandPrefix(prefix: string): boolean {
		return Boolean(
			this.database
				.prepare(
					"SELECT 1 FROM run_commands WHERE command_id LIKE ? ESCAPE '\\' LIMIT 1",
				)
				.get(`${escapeLike(prefix)}%`),
		);
	}

	append(
		commandId: string,
		inputs: readonly RunEventInput[],
		options: { expectedSequence?: number } = {},
	): { events: RunLifecycleEvent[]; duplicate: boolean } {
		if (!commandId.trim()) throw new Error("run command id is required");
		if (inputs.length === 0) return { events: [], duplicate: false };
		const firstInput = inputs[0];
		const runId = firstInput?.identity.runId;
		if (!runId || inputs.some((input) => input.identity.runId !== runId)) {
			throw new Error("one append may only target one run");
		}
		if (!firstInput) throw new Error("run event input is required");

		const prior = this.statement(
			"SELECT event_ids FROM run_commands WHERE run_id = ? AND command_id = ?",
		).get(runId, commandId) as { event_ids: string } | undefined;
		if (prior) {
			const ids = JSON.parse(prior.event_ids) as string[];
			return {
				events: ids.map((id) => this.eventById(id)),
				duplicate: true,
			};
		}

		const head = this.head(runId);
		const latest = head
			? { sequence: head.projection.cursor, hash: head.hash }
			: this.latestEvent(runId);
		let sequence = latest?.sequence ?? 0;
		if (
			options.expectedSequence !== undefined &&
			options.expectedSequence !== sequence
		) {
			throw new RunStoreConflictError(
				`run cursor conflict: expected ${options.expectedSequence}, actual ${sequence}`,
			);
		}
		const existing = head?.projection ?? this.get(runId);
		if (existing) assertSameIdentity(existing.identity, firstInput.identity);

		let previousHash = latest?.hash ?? "GENESIS";
		let projection = existing;
		const events = inputs.map((input) => {
			const unsigned = {
				schemaVersion: 1 as const,
				id: randomUUID(),
				sequence: ++sequence,
				commandId,
				kind: input.kind,
				identity: structuredClone(input.identity),
				recordedAt: input.recordedAt ?? new Date().toISOString(),
				payload: structuredClone(input.payload ?? {}),
				previousHash,
			};
			const event = RunLifecycleEventSchema.parse({
				...unsigned,
				hash: digest(unsigned),
			});
			projection = reduceRunProjection(projection, event);
			previousHash = event.hash;
			return event;
		});
		if (!projection) throw new Error("run projection was not created");

		this.setSynchronous(inputs.every(isStreamedText) ? "NORMAL" : "FULL");
		try {
			this.transaction(() => {
				const insert = this.statement(`
				INSERT INTO run_events (
					id, run_id, sequence, command_id, kind, project_id, thread_id,
					run_kind, parent_run_id, task_id, legacy_session_id, recorded_at,
					payload, previous_hash, hash
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
				for (const event of events) {
					insert.run(
						event.id,
						event.identity.runId,
						event.sequence,
						event.commandId,
						event.kind,
						event.identity.projectId,
						event.identity.threadId,
						event.identity.kind,
						event.identity.parentRunId ?? null,
						event.identity.taskId ?? null,
						event.identity.legacySessionId ?? null,
						event.recordedAt,
						this.encode(event.payload),
						event.previousHash,
						event.hash,
					);
					if (event.payload.artifact)
						this.indexArtifact(event.payload.artifact, runId);
				}
				this.statement(
					"INSERT INTO run_commands (run_id, command_id, event_ids) VALUES (?, ?, ?)",
				).run(
					runId,
					commandId,
					JSON.stringify(events.map((event) => event.id)),
				);
				this.upsertProjection(projection as RunProjection);
			});
		} finally {
			this.setSynchronous("FULL");
		}
		this.rememberHead(runId, { projection, hash: previousHash });

		for (const listener of this.listeners) listener(events);
		return { events, duplicate: false };
	}

	read(runId: string, cursor = 0, limit = 100): RunEventPage {
		const bounded = Math.max(1, Math.min(limit, 10_000));
		const rows = this.database
			.prepare(
				"SELECT * FROM run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence LIMIT ?",
			)
			.all(runId, cursor, bounded) as unknown as EventRow[];
		const events = rows.map((row) => this.rowToEvent(row));
		const first = events[0];
		const nextCursor = events.at(-1)?.sequence ?? cursor;
		const latest = this.latestSequence(runId);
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

	/** Compatibility projection for the pre-RunStore streaming contract. The
	 * cursor counts only AgentEvents, so lifecycle/artifact events cannot create
	 * apparent gaps for older clients. */
	readAgentEvents(
		runId: string,
		cursor = 0,
		limit = 1_000,
		retention = 10_000,
	): LegacyAgentEventPage {
		// The index row already counts a run's agent events, so a page is found
		// from whichever end is nearer and only its own rows are decoded. Reading
		// every row for each page made a long replay quadratic, and a poll that
		// found nothing new as dear as the whole run.
		const head = this.head(runId);
		const total = head?.projection.outputEventCount ?? 0;
		const truncatedBefore = Math.max(0, total - Math.max(1, retention));
		const start = Math.max(cursor, truncatedBefore);
		const wanted = Math.min(
			Math.max(1, Math.min(limit, 10_000)),
			Math.max(0, total - start),
		);
		if (!head || wanted === 0)
			return { events: [], nextCursor: start, truncatedBefore };

		let { index, sequence } = this.pageMark(runId, start);
		if (total - start < start - index) {
			// Nearer the end: step back over the events that follow the page start.
			index = total;
			const newest = this.statement(
				"SELECT * FROM run_events WHERE run_id = ? ORDER BY sequence DESC",
			).iterate(runId) as Iterable<EventRow>;
			for (const row of newest) {
				if (this.agentEventOf(row)) index--;
				sequence = row.sequence - 1;
				if (index === start) break;
			}
		}
		const events: LegacyAgentEventPage["events"] = [];
		const rows = this.statement(
			"SELECT * FROM run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence",
		).iterate(runId, sequence) as Iterable<EventRow>;
		for (const row of rows) {
			sequence = row.sequence;
			if (!this.agentEventOf(row)) continue;
			if (index >= start)
				events.push({
					sequence: index,
					event: this.rowToEvent(row).payload.agentEvent as AgentEvent,
				});
			index++;
			if (events.length >= wanted) break;
		}
		this.pageMarks.delete(runId);
		this.pageMarks.set(runId, { index, sequence });
		if (this.pageMarks.size > MAX_CACHED_RUNS) {
			const oldest = this.pageMarks.keys().next().value;
			if (oldest !== undefined) this.pageMarks.delete(oldest);
		}
		return { events, nextCursor: start + events.length, truncatedBefore };
	}

	private pageMark(
		runId: string,
		start: number,
	): { index: number; sequence: number } {
		const mark = this.pageMarks.get(runId);
		return mark && mark.index <= start ? mark : { index: 0, sequence: 0 };
	}

	private agentEventOf(row: EventRow): unknown {
		return (this.decode(row.payload) as { agentEvent?: unknown }).agentEvent;
	}

	/**
	 * Removes everything recorded for the given chats: their runs' events,
	 * commands, index rows, snapshots and search entries. Called when a chat is
	 * deleted or expires, so the store stops growing with chats nobody can open.
	 * Returns how many events were removed.
	 */
	deleteThreads(threadIds: readonly string[]): number {
		if (!threadIds.length) return 0;
		this.heads.clear();
		this.pageMarks.clear();
		let removedEvents = 0;
		for (let offset = 0; offset < threadIds.length; offset += 200) {
			const chunk = threadIds.slice(offset, offset + 200);
			const marks = chunk.map(() => "?").join(", ");
			removedEvents += this.transaction(() => {
				const runIds = (
					this.database
						.prepare(
							`SELECT run_id AS id FROM run_index WHERE thread_id IN (${marks})
							 UNION SELECT DISTINCT run_id AS id FROM run_events WHERE thread_id IN (${marks})`,
						)
						.all(...chunk, ...chunk) as Array<{ id: string }>
				).map((row) => row.id);
				let events = 0;
				for (let at = 0; at < runIds.length; at += 200) {
					const ids = runIds.slice(at, at + 200);
					const runMarks = ids.map(() => "?").join(", ");
					events += Number(
						this.database
							.prepare(`DELETE FROM run_events WHERE run_id IN (${runMarks})`)
							.run(...ids).changes,
					);
					for (const table of [
						"run_commands",
						"run_index",
						"run_snapshots",
						"run_search",
					])
						this.database
							.prepare(`DELETE FROM ${table} WHERE run_id IN (${runMarks})`)
							.run(...ids);
				}
				return events;
			});
		}
		return removedEvents;
	}

	/** Gives deleted pages back to the file system once a lot of the file is
	 * empty (deleted rows leave it as large as it was). Rewrites the database, so
	 * call it when nothing else is using it. Returns whether it ran. */
	compactIfWasteful(
		options: { minWasteBytes?: number; minRatio?: number } = {},
	): boolean {
		const number = (pragma: string, column: string) =>
			Number(
				(
					this.database.prepare(`PRAGMA ${pragma}`).get() as Record<
						string,
						number
					>
				)[column] ?? 0,
			);
		const pageSize = number("page_size", "page_size");
		const free = number("freelist_count", "freelist_count");
		const total = number("page_count", "page_count");
		if (
			!total ||
			free * pageSize < (options.minWasteBytes ?? 128 * 1024 * 1024)
		)
			return false;
		if (free / total < (options.minRatio ?? 0.3)) return false;
		this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		this.database.exec("VACUUM");
		// The rewritten database sits in the WAL until it is checkpointed back;
		// only then does the file itself get smaller.
		this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		this.secureFiles();
		return true;
	}

	get(runId: string): RunProjection | undefined {
		const head = this.head(runId);
		if (head) return structuredClone(head.projection);
		const row = this.statement(
			"SELECT run_id, projection, sequence FROM run_index WHERE run_id = ?",
		).get(runId) as IndexRow | undefined;
		return row
			? RunProjectionSchema.parse(this.decode(row.projection))
			: undefined;
	}

	list(
		filters: {
			projectId?: string;
			threadId?: string;
			parentRunId?: string;
			status?: RunLifecycleStatus;
			limit?: number;
			offset?: number;
		} = {},
	): RunProjection[] {
		const clauses: string[] = [];
		const values: Array<string | number | null> = [];
		for (const [column, value] of [
			["project_id", filters.projectId],
			["thread_id", filters.threadId],
			["parent_run_id", filters.parentRunId],
			["status", filters.status],
		] as const) {
			if (value !== undefined) {
				clauses.push(`${column} = ?`);
				values.push(value);
			}
		}
		const limit = Math.max(1, Math.min(filters.limit ?? 100, 1_000));
		const offset = Math.max(0, filters.offset ?? 0);
		const rows = this.database
			.prepare(
				`SELECT run_id, projection, sequence FROM run_index ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
			)
			.all(...values, limit, offset) as unknown as IndexRow[];
		return rows.map((row) =>
			RunProjectionSchema.parse(this.decode(row.projection)),
		);
	}

	replay(runId: string): RunProjection | undefined {
		const snapshot = this.database
			.prepare(
				"SELECT sequence, projection, hash FROM run_snapshots WHERE run_id = ?",
			)
			.get(runId) as
			| { sequence: number; projection: string; hash: string }
			| undefined;
		let projection = snapshot
			? RunProjectionSchema.parse(this.decode(snapshot.projection))
			: undefined;
		let cursor = snapshot?.sequence ?? 0;
		if (
			snapshot &&
			snapshot.hash !== digest({ runId, sequence: cursor, projection })
		) {
			throw new RunStoreConflictError("run snapshot integrity check failed");
		}
		while (true) {
			const page = this.read(runId, cursor, 1_000);
			if (page.gap)
				throw new RunStoreGapError(page.gap.expected, page.gap.actual);
			for (const event of page.events) {
				projection = reduceRunProjection(projection, event);
				cursor = event.sequence;
			}
			if (!page.hasMore) break;
		}
		return projection;
	}

	snapshot(runId: string): RunProjection {
		const projection = this.replay(runId);
		if (!projection) throw new Error(`unknown run: ${runId}`);
		const hash = digest({
			runId,
			sequence: projection.cursor,
			projection,
		});
		this.database
			.prepare(`
				INSERT INTO run_snapshots (run_id, sequence, projection, hash, recorded_at)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(run_id) DO UPDATE SET sequence=excluded.sequence,
				projection=excluded.projection, hash=excluded.hash, recorded_at=excluded.recorded_at
			`)
			.run(
				runId,
				projection.cursor,
				this.encode(projection),
				hash,
				new Date().toISOString(),
			);
		return projection;
	}

	verify(runId: string): { valid: boolean; sequence: number } {
		const rows = this.database
			.prepare("SELECT * FROM run_events WHERE run_id = ? ORDER BY sequence")
			.all(runId) as unknown as EventRow[];
		let sequence = 0;
		let previousHash = "GENESIS";
		for (const row of rows) {
			const event = this.rowToEvent(row);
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

	integrityCheck(): { valid: boolean; detail: string } {
		const row = this.database.prepare("PRAGMA integrity_check").get() as {
			integrity_check: string;
		};
		return { valid: row.integrity_check === "ok", detail: row.integrity_check };
	}

	subscribe(
		listener: (events: readonly RunLifecycleEvent[]) => void,
	): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	close(): void {
		if (this.closed) return;
		this.database.close();
		this.closed = true;
	}

	private latestSequence(runId: string): number {
		return Number(
			(
				this.database
					.prepare(
						"SELECT MAX(sequence) AS sequence FROM run_events WHERE run_id = ?",
					)
					.get(runId) as { sequence: number | null }
			).sequence ?? 0,
		);
	}

	private latestEvent(runId: string): RunLifecycleEvent | undefined {
		const row = this.statement(
			"SELECT * FROM run_events WHERE run_id = ? ORDER BY sequence DESC LIMIT 1",
		).get(runId) as EventRow | undefined;
		return row ? this.rowToEvent(row) : undefined;
	}

	private eventById(id: string): RunLifecycleEvent {
		const row = this.database
			.prepare("SELECT * FROM run_events WHERE id = ?")
			.get(id) as EventRow | undefined;
		if (!row)
			throw new RunStoreConflictError(
				`command references missing event: ${id}`,
			);
		return this.rowToEvent(row);
	}

	private rowToEvent(row: EventRow): RunLifecycleEvent {
		return RunLifecycleEventSchema.parse({
			schemaVersion: 1,
			id: row.id,
			sequence: row.sequence,
			commandId: row.command_id,
			kind: row.kind,
			identity: {
				projectId: row.project_id,
				threadId: row.thread_id,
				runId: row.run_id,
				kind: row.run_kind,
				parentRunId: row.parent_run_id ?? undefined,
				taskId: row.task_id ?? undefined,
				legacySessionId: row.legacy_session_id ?? undefined,
			},
			recordedAt: row.recorded_at,
			payload: this.decode(row.payload),
			previousHash: row.previous_hash,
			hash: row.hash,
		});
	}

	private upsertProjection(projection: RunProjection): void {
		const identity = projection.identity;
		this.statement(`
				INSERT INTO run_index (
					run_id, project_id, thread_id, run_kind, parent_run_id, task_id,
					status, created_at, updated_at, completed_at, sequence, projection
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(run_id) DO UPDATE SET
					status=excluded.status, updated_at=excluded.updated_at,
					completed_at=excluded.completed_at, sequence=excluded.sequence,
					projection=excluded.projection
			`).run(
			identity.runId,
			identity.projectId,
			identity.threadId,
			identity.kind,
			identity.parentRunId ?? null,
			identity.taskId ?? null,
			projection.status,
			projection.createdAt,
			projection.updatedAt,
			projection.completedAt ?? null,
			projection.cursor,
			this.encode(projection),
		);
	}

	private indexArtifact(artifact: RunArtifact, runId: string): void {
		// SQLite FTS is plaintext by design. Never trade away encryption at rest
		// for search convenience; encrypted stores retain the FTS schema for
		// compatibility but do not copy labels or URIs into it.
		if (this.encryptionKey && this.encryptWrites) return;
		this.database
			.prepare("DELETE FROM run_search WHERE artifact_id = ?")
			.run(artifact.id);
		this.database
			.prepare(
				"INSERT INTO run_search (artifact_id, run_id, content) VALUES (?, ?, ?)",
			)
			.run(
				artifact.id,
				runId,
				`${artifact.label ?? ""} ${artifact.uri}`.trim(),
			);
	}

	private migrate(): void {
		let version = Number(
			(
				this.database.prepare("PRAGMA user_version").get() as {
					user_version: number;
				}
			).user_version,
		);
		if (version > RUN_STORE_SCHEMA_VERSION) {
			throw new Error(`unsupported run store schema version: ${version}`);
		}
		if (version < 1) {
			this.transaction(() => {
				this.database.exec(`
					CREATE TABLE IF NOT EXISTS run_store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
					CREATE TABLE run_events (
						id TEXT PRIMARY KEY, run_id TEXT NOT NULL, sequence INTEGER NOT NULL,
						command_id TEXT NOT NULL, kind TEXT NOT NULL, project_id TEXT NOT NULL,
						thread_id TEXT NOT NULL, run_kind TEXT NOT NULL,
						parent_run_id TEXT, task_id TEXT, legacy_session_id TEXT,
						recorded_at TEXT NOT NULL, payload TEXT NOT NULL,
						previous_hash TEXT NOT NULL, hash TEXT NOT NULL,
						UNIQUE(run_id, sequence)
					);
					CREATE TABLE run_commands (
						run_id TEXT NOT NULL, command_id TEXT NOT NULL, event_ids TEXT NOT NULL,
						PRIMARY KEY(run_id, command_id)
					);
					CREATE TABLE run_index (
						run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT NOT NULL,
						run_kind TEXT NOT NULL, parent_run_id TEXT, task_id TEXT, status TEXT NOT NULL,
						created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT,
						sequence INTEGER NOT NULL, projection TEXT NOT NULL
					);
					CREATE INDEX run_events_run_sequence ON run_events(run_id, sequence);
					CREATE INDEX run_index_thread_updated ON run_index(thread_id, updated_at DESC);
					CREATE INDEX run_index_parent_updated ON run_index(parent_run_id, updated_at DESC);
					CREATE INDEX run_index_status_updated ON run_index(status, updated_at DESC);
					PRAGMA user_version = 1;
				`);
			});
			version = 1;
		}
		if (version < 2) {
			this.transaction(() => {
				this.database.exec(`
					CREATE TABLE run_snapshots (
						run_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL, projection TEXT NOT NULL,
						hash TEXT NOT NULL, recorded_at TEXT NOT NULL
					);
					CREATE VIRTUAL TABLE run_search USING fts5(artifact_id UNINDEXED, run_id UNINDEXED, content);
					PRAGMA user_version = 2;
				`);
			});
		}
	}

	private initializeEncryption(): void {
		const row = this.database
			.prepare("SELECT value FROM run_store_meta WHERE key = 'content_key_id'")
			.get() as { value: string } | undefined;
		if (row && !this.encryptionKey) {
			throw new RunStoreEncryptionError(
				"RUN_STORE_KEY_MISSING",
				"canonical run history requires its encryption key",
			);
		}
		if (
			row &&
			row.value !== keyId(this.encryptionKey as Buffer) &&
			row.value !== keyId(this.encryptionKey as Buffer, "tandem")
		) {
			throw new RunStoreEncryptionError(
				"RUN_STORE_KEY_MISMATCH",
				"canonical run history key does not match this store",
			);
		}
		if (row && this.encryptionKey && !this.encryptWrites) {
			// Plain from here on: what an earlier version encrypted is rewritten
			// as plain JSON a batch at a time, then the store no longer needs the
			// key at all.
			this.scheduleLegacyDecryption();
		} else if (row && this.encryptionKey) {
			// Stores created before encrypted-search hardening may contain artifact
			// labels or URIs in FTS. Clear them whenever an encrypted store opens.
			this.database.exec("DELETE FROM run_search");
		}
		if (!row && this.encryptionKey && this.encryptWrites) {
			this.transaction(() => {
				for (const table of [
					"run_events",
					"run_index",
					"run_snapshots",
				] as const) {
					const column = table === "run_events" ? "payload" : "projection";
					const key = table === "run_events" ? "id" : "run_id";
					const rows = this.database
						.prepare(`SELECT ${key} AS id, ${column} AS content FROM ${table}`)
						.all() as unknown as Array<{ id: string; content: string }>;
					const update = this.database.prepare(
						`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`,
					);
					for (const item of rows) {
						if (item.content.startsWith("enc1:")) continue;
						update.run(this.encode(JSON.parse(item.content)), item.id);
					}
				}
				this.database.exec("DELETE FROM run_search");
				this.database
					.prepare(
						"INSERT INTO run_store_meta (key, value) VALUES ('content_key_id', ?)",
					)
					.run(keyId(this.encryptionKey as Buffer));
			});
		}
	}

	/**
	 * Rewrites rows an earlier version encrypted as plain JSON, a batch at a
	 * time and yielding to the event loop between batches, so a large database
	 * (hundreds of megabytes) never stalls the daemon. Rows read in the
	 * meantime decode either way. When none are left the key record is dropped
	 * and the store opens without a key from then on. An interrupted run simply
	 * continues at the next start.
	 */
	private scheduleLegacyDecryption(): void {
		const tables = [
			{ table: "run_events", column: "payload" },
			{ table: "run_index", column: "projection" },
			{ table: "run_snapshots", column: "projection" },
		] as const;
		let tableIndex = 0;
		let cursor = 0;
		const step = () => {
			if (this.closed) return;
			try {
				const current = tables[tableIndex];
				if (!current) {
					this.database.exec("DELETE FROM run_search");
					this.database.exec(
						"DELETE FROM run_store_meta WHERE key = 'content_key_id'",
					);
					return;
				}
				const rows = this.database
					.prepare(
						`SELECT rowid AS position, ${current.column} AS content FROM ${current.table} WHERE rowid > ? AND ${current.column} LIKE 'enc1:%' ORDER BY rowid LIMIT 500`,
					)
					.all(cursor) as unknown as Array<{
					position: number;
					content: string;
				}>;
				if (rows.length === 0) {
					tableIndex++;
					cursor = 0;
				} else {
					this.transaction(() => {
						const update = this.database.prepare(
							`UPDATE ${current.table} SET ${current.column} = ? WHERE rowid = ?`,
						);
						for (const row of rows)
							update.run(
								JSON.stringify(this.decode(row.content)),
								row.position,
							);
					});
					cursor = (rows.at(-1) as { position: number }).position;
				}
			} catch (error) {
				// Leave the rest for the next start; every row still reads fine.
				process.stderr.write(
					`[hitchquill-daemon] could not finish rewriting run history as plain JSON: ${error instanceof Error ? error.message : String(error)}\n`,
				);
				return;
			}
			setImmediate(step);
		};
		setImmediate(step);
	}

	private encode(value: unknown): string {
		const plaintext = JSON.stringify(value);
		if (!this.encryptionKey || !this.encryptWrites) return plaintext;
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, iv);
		const ciphertext = Buffer.concat([
			cipher.update(plaintext, "utf8"),
			cipher.final(),
		]);
		return `enc1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${ciphertext.toString("base64")}`;
	}

	private decode(content: string): unknown {
		if (!content.startsWith("enc1:")) return JSON.parse(content);
		if (!this.encryptionKey) {
			throw new RunStoreEncryptionError(
				"RUN_STORE_KEY_MISSING",
				"canonical run history requires its encryption key",
			);
		}
		try {
			const [, encodedIv, encodedTag, encodedCiphertext] = content.split(":");
			const decipher = createDecipheriv(
				"aes-256-gcm",
				this.encryptionKey,
				Buffer.from(encodedIv ?? "", "base64"),
			);
			decipher.setAuthTag(Buffer.from(encodedTag ?? "", "base64"));
			return JSON.parse(
				Buffer.concat([
					decipher.update(Buffer.from(encodedCiphertext ?? "", "base64")),
					decipher.final(),
				]).toString("utf8"),
			);
		} catch (error) {
			throw new RunStoreEncryptionError(
				"RUN_STORE_CONTENT_INVALID",
				"canonical run history failed authentication or validation",
				{ cause: error },
			);
		}
	}

	private transaction<T>(operation: () => T): T {
		this.database.exec("BEGIN IMMEDIATE");
		try {
			const result = operation();
			this.database.exec("COMMIT");
			// The files were made private when the store opened, and SQLite gives
			// a new -wal or -shm the database's own mode: nothing to set here.
			return result;
		} catch (error) {
			this.database.exec("ROLLBACK");
			throw error;
		}
	}

	private secureFiles(): void {
		for (const path of [this.path, `${this.path}-wal`, `${this.path}-shm`]) {
			if (existsSync(path)) chmodSync(path, 0o600);
		}
	}
}

export function reduceRunProjection(
	state: RunProjection | undefined,
	event: RunLifecycleEvent,
): RunProjection {
	if (state && event.sequence <= state.cursor) {
		if (event.sequence === state.cursor && event.hash === state.lastEventHash) {
			return state;
		}
		throw new RunStoreConflictError(
			`out-of-order run event ${event.sequence} after ${state.cursor}`,
		);
	}
	const expected = (state?.cursor ?? 0) + 1;
	if (event.sequence !== expected) {
		throw new RunStoreGapError(expected, event.sequence);
	}
	if (state) assertSameIdentity(state.identity, event.identity);

	const current =
		state ??
		({
			identity: structuredClone(event.identity),
			status: "queued",
			cursor: 0,
			lastEventHash: "GENESIS",
			createdAt: event.recordedAt,
			updatedAt: event.recordedAt,
			artifacts: [],
			childRunIds: [],
			outputEventCount: 0,
		} satisfies RunProjection);
	const next = structuredClone(current);
	const status = statusForKind(event.kind, event.payload.status);
	if (status && status !== next.status) {
		assertTransition(next.status, status);
		next.status = status;
	}
	if (event.kind === "run.artifact-attached" && event.payload.artifact) {
		const index = next.artifacts.findIndex(
			(artifact) => artifact.id === event.payload.artifact?.id,
		);
		if (index >= 0) next.artifacts[index] = event.payload.artifact;
		else next.artifacts.push(event.payload.artifact);
	}
	if (
		event.kind === "run.child-linked" &&
		event.payload.childRunId &&
		!next.childRunIds.includes(event.payload.childRunId)
	) {
		next.childRunIds.push(event.payload.childRunId);
	}
	if (event.payload.agentEvent) next.outputEventCount++;
	if (next.status === "recovering") {
		next.recoveryReason = event.payload.reason;
	} else {
		next.recoveryReason = undefined;
	}
	if (next.status === "failed")
		next.error = event.payload.error ?? "run failed";
	else if (next.status !== "cancelled") next.error = undefined;
	if (TERMINAL.has(next.status)) next.completedAt = event.recordedAt;
	else next.completedAt = undefined;
	next.cursor = event.sequence;
	next.lastEventHash = event.hash;
	next.updatedAt = event.recordedAt;
	return RunProjectionSchema.parse(next);
}

function statusForKind(
	kind: RunLifecycleEventKind,
	explicit?: RunLifecycleStatus,
): RunLifecycleStatus | undefined {
	if (explicit) return explicit;
	switch (kind) {
		case "run.queued":
			return "queued";
		case "run.started":
			return "running";
		case "run.waiting":
			return "waiting";
		case "run.completed":
			return "completed";
		case "run.failed":
			return "failed";
		case "run.cancelled":
			return "cancelled";
		case "run.recovering":
			return "recovering";
		default:
			return undefined;
	}
}

function escapeLike(value: string): string {
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll("%", "\\%")
		.replaceAll("_", "\\_");
}

function assertTransition(
	from: RunLifecycleStatus,
	to: RunLifecycleStatus,
): void {
	const allowed: Record<RunLifecycleStatus, readonly RunLifecycleStatus[]> = {
		// Legacy session-event logs are intentionally tail-bounded during import.
		// When the retained tail begins with an approval request, the canonical
		// projection starts at its synthetic queued genesis and must be allowed to
		// restore that run directly into waiting. New runs still emit run.started
		// before run.waiting; this edge only preserves valid older/truncated history.
		queued: [
			"running",
			"waiting",
			"recovering",
			"completed",
			"cancelled",
			"failed",
		],
		running: ["waiting", "completed", "failed", "cancelled", "recovering"],
		waiting: ["running", "completed", "failed", "cancelled", "recovering"],
		recovering: ["queued", "running", "completed", "failed", "cancelled"],
		completed: [],
		failed: [],
		cancelled: [],
	};
	if (!allowed[from].includes(to)) {
		throw new RunStoreConflictError(
			`invalid run status transition: ${from} -> ${to}`,
		);
	}
}

function assertSameIdentity(left: RunIdentity, right: RunIdentity): void {
	for (const key of [
		"projectId",
		"threadId",
		"runId",
		"kind",
		"parentRunId",
		"taskId",
	] as const) {
		if (left[key] !== right[key]) {
			throw new RunStoreConflictError(`run identity changed at ${key}`);
		}
	}
}

function normalizeKey(value?: string | Uint8Array): Buffer | undefined {
	if (value === undefined) return undefined;
	const bytes =
		typeof value === "string"
			? Buffer.from(value, "base64")
			: Buffer.from(value);
	if (bytes.byteLength === 0) {
		throw new RunStoreEncryptionError(
			"RUN_STORE_KEY_MISSING",
			"canonical run history encryption key is empty",
		);
	}
	return bytes.byteLength === 32
		? bytes
		: createHash("sha256").update(bytes).digest();
}

/** Stores Tandem made hold its name in the key id; same key, so both match. */
function keyId(
	key: Buffer,
	name: "hitchquill" | "tandem" = "hitchquill",
): string {
	return createHash("sha256")
		.update(`${name}-run-store-key-id-v1\0`)
		.update(key)
		.digest("base64url")
		.slice(0, 22);
}

function digest(value: unknown): string {
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.filter(([, child]) => child !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}
