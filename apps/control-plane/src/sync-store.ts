import type pg from "pg";
import type { SecretBox } from "./secret-box.js";

/**
 * One store per person (docs/design/one-store.md): everything HitchQuill
 * keeps for them, so the app on each computer and the cloud workspace behind
 * the browser work from the same chats, folders, tasks and settings.
 *
 * - A **record** is one thing (a chat, a sidebar folder, a task, a setting):
 *   its kind, an id that is the same in every place, a body, who wrote it
 *   last, and a sequence number that grows with every write. A place asks for
 *   what changed since the last sequence it saw.
 * - A **blob** is something too big for a record (a chat's full history, a
 *   big tool result's file), kept by name and replaced in place.
 *
 * Everything a person wrote is sealed with HITCHQUILL_SECRET_KEYS, bound to
 * the person and the row, and read only through the person's own sign-in. In
 * the clear are kinds, ids, sizes, places and times.
 */

export const SYNC_KINDS = [
	"project",
	"chat",
	"folder",
	"task",
	"task-run",
	"setting",
] as const;
export type SyncKind = (typeof SYNC_KINDS)[number];

/** Characters of one record's body. */
export const MAX_RECORD_CHARS = 256 * 1024;
/** Characters of one blob (a chat's history is capped at this too). */
export const MAX_BLOB_CHARS = 12 * 1024 * 1024;
/** Records a person keeps. */
export const MAX_RECORDS_PER_PERSON = 50_000;
/** Characters a person keeps in blobs. */
export const MAX_BLOB_CHARS_PER_PERSON = 4 * 1024 * 1024 * 1024;

type Person = { tenantId: string; userId: string };

export type RecordRow = Person & {
	kind: SyncKind;
	id: string;
	bodySealed?: string;
	deleted: boolean;
	seq: number;
	updatedBy: string;
	updatedAt: Date;
	bytes: number;
};

export type RecordWrite = Omit<RecordRow, "seq">;

export type PutOutcome =
	| { ok: true; seq: number }
	| { ok: false; reason: "stale"; current: RecordRow }
	| { ok: false; reason: "full" };

export interface SyncRecordStore {
	/** Writes the record with the next sequence. With `ifSeq`, only when the
	 * stored one still has that sequence (0: when there is none). */
	put(row: RecordWrite, max: number, ifSeq?: number): Promise<PutOutcome>;
	/** Records written after `since`, oldest first. */
	since(person: Person, since: number, limit: number): Promise<RecordRow[]>;
	get(
		person: Person,
		kind: SyncKind,
		id: string,
	): Promise<RecordRow | undefined>;
	/** The newest sequence the person has (0 with none). */
	latest(person: Person): Promise<number>;
}

export type BlobRow = Person & {
	name: string;
	sealed: string;
	bytes: number;
	updatedBy: string;
	updatedAt: Date;
};

export interface SyncBlobStore {
	/** Keeps it in place of one of that name; false past the person's cap. */
	put(row: BlobRow, maxChars: number): Promise<boolean>;
	get(person: Person, name: string): Promise<BlobRow | undefined>;
	delete(person: Person, name: string): Promise<boolean>;
}

const personKey = (person: Person) => `${person.tenantId}\n${person.userId}`;
const recordKey = (kind: string, id: string) => `${kind}\n${id}`;

export class InMemorySyncRecordStore implements SyncRecordStore {
	private seq = 0;
	private readonly rows = new Map<string, Map<string, RecordRow>>();

	private mine(person: Person) {
		let found = this.rows.get(personKey(person));
		if (!found) {
			found = new Map();
			this.rows.set(personKey(person), found);
		}
		return found;
	}

	async put(row: RecordWrite, max: number, ifSeq?: number) {
		const mine = this.mine(row);
		const key = recordKey(row.kind, row.id);
		const current = mine.get(key);
		if (ifSeq !== undefined && (current?.seq ?? 0) !== ifSeq)
			return {
				ok: false as const,
				reason: "stale" as const,
				current: current ?? { ...row, seq: 0, deleted: true, bytes: 0 },
			};
		if (!current && mine.size >= max)
			return { ok: false as const, reason: "full" as const };
		this.seq += 1;
		mine.set(key, { ...row, seq: this.seq });
		return { ok: true as const, seq: this.seq };
	}

	async since(person: Person, since: number, limit: number) {
		return [...this.mine(person).values()]
			.filter((row) => row.seq > since)
			.sort((a, b) => a.seq - b.seq)
			.slice(0, limit)
			.map((row) => ({ ...row }));
	}

	async get(person: Person, kind: SyncKind, id: string) {
		const row = this.mine(person).get(recordKey(kind, id));
		return row ? { ...row } : undefined;
	}

	async latest(person: Person) {
		let top = 0;
		for (const row of this.mine(person).values()) top = Math.max(top, row.seq);
		return top;
	}
}

export class InMemorySyncBlobStore implements SyncBlobStore {
	private readonly rows = new Map<string, Map<string, BlobRow>>();

	private mine(person: Person) {
		let found = this.rows.get(personKey(person));
		if (!found) {
			found = new Map();
			this.rows.set(personKey(person), found);
		}
		return found;
	}

	async put(row: BlobRow, maxChars: number) {
		const mine = this.mine(row);
		let total = row.bytes;
		for (const [name, other] of mine)
			if (name !== row.name) total += other.bytes;
		if (total > maxChars) return false;
		mine.set(row.name, { ...row });
		return true;
	}

	async get(person: Person, name: string) {
		const row = this.mine(person).get(name);
		return row ? { ...row } : undefined;
	}

	async delete(person: Person, name: string) {
		return this.mine(person).delete(name);
	}
}

type Db = Record<string, unknown>;

function recordFromDb(row: Db): RecordRow {
	return {
		tenantId: row.tenant_id as string,
		userId: row.user_id as string,
		kind: row.kind as SyncKind,
		id: row.record_id as string,
		...(row.body_sealed ? { bodySealed: row.body_sealed as string } : {}),
		deleted: row.deleted === true,
		seq: Number(row.seq),
		updatedBy: row.updated_by as string,
		updatedAt: new Date(row.updated_at as string | Date),
		bytes: Number(row.bytes),
	};
}

export class PostgresSyncRecordStore implements SyncRecordStore {
	constructor(private readonly pool: pg.Pool) {}

	async put(row: RecordWrite, max: number, ifSeq?: number) {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[row.tenantId],
			);
			// One person's writes go one at a time, so `ifSeq` holds.
			await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
				`sync:${row.tenantId}:${row.userId}`,
			]);
			const found = await client.query(
				`SELECT * FROM sync_records
				 WHERE tenant_id=$1 AND user_id=$2 AND kind=$3 AND record_id=$4`,
				[row.tenantId, row.userId, row.kind, row.id],
			);
			const current = found.rows[0] ? recordFromDb(found.rows[0]) : undefined;
			if (ifSeq !== undefined && (current?.seq ?? 0) !== ifSeq) {
				await client.query("ROLLBACK");
				return {
					ok: false as const,
					reason: "stale" as const,
					current: current ?? { ...row, seq: 0, deleted: true, bytes: 0 },
				};
			}
			if (!current) {
				const count = await client.query(
					"SELECT count(*)::int AS n FROM sync_records WHERE tenant_id=$1 AND user_id=$2",
					[row.tenantId, row.userId],
				);
				if (Number(count.rows[0]?.n ?? 0) >= max) {
					await client.query("ROLLBACK");
					return { ok: false as const, reason: "full" as const };
				}
			}
			const written = await client.query(
				`INSERT INTO sync_records (tenant_id,user_id,kind,record_id,body_sealed,deleted,
				   seq,updated_by,updated_at,bytes)
				 VALUES ($1,$2,$3,$4,$5,$6,nextval('sync_records_seq'),$7,$8,$9)
				 ON CONFLICT (tenant_id,user_id,kind,record_id) DO UPDATE SET
				   body_sealed=EXCLUDED.body_sealed, deleted=EXCLUDED.deleted,
				   seq=EXCLUDED.seq, updated_by=EXCLUDED.updated_by,
				   updated_at=EXCLUDED.updated_at, bytes=EXCLUDED.bytes
				 RETURNING seq`,
				[
					row.tenantId,
					row.userId,
					row.kind,
					row.id,
					row.bodySealed ?? null,
					row.deleted,
					row.updatedBy,
					row.updatedAt,
					row.bytes,
				],
			);
			await client.query("COMMIT");
			return { ok: true as const, seq: Number(written.rows[0]?.seq) };
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async since(person: Person, since: number, limit: number) {
		const result = await this.pool.query(
			`SELECT * FROM sync_records WHERE tenant_id=$1 AND user_id=$2 AND seq > $3
			 ORDER BY seq LIMIT $4`,
			[person.tenantId, person.userId, since, limit],
		);
		return result.rows.map(recordFromDb);
	}

	async get(person: Person, kind: SyncKind, id: string) {
		const result = await this.pool.query(
			`SELECT * FROM sync_records
			 WHERE tenant_id=$1 AND user_id=$2 AND kind=$3 AND record_id=$4`,
			[person.tenantId, person.userId, kind, id],
		);
		return result.rows[0] ? recordFromDb(result.rows[0]) : undefined;
	}

	async latest(person: Person) {
		const result = await this.pool.query(
			"SELECT coalesce(max(seq),0) AS top FROM sync_records WHERE tenant_id=$1 AND user_id=$2",
			[person.tenantId, person.userId],
		);
		return Number(result.rows[0]?.top ?? 0);
	}
}

export class PostgresSyncBlobStore implements SyncBlobStore {
	constructor(private readonly pool: pg.Pool) {}

	async put(row: BlobRow, maxChars: number) {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[row.tenantId],
			);
			const used = await client.query(
				`SELECT coalesce(sum(bytes),0)::bigint AS n FROM sync_blobs
				 WHERE tenant_id=$1 AND user_id=$2 AND name <> $3`,
				[row.tenantId, row.userId, row.name],
			);
			if (Number(used.rows[0]?.n ?? 0) + row.bytes > maxChars) {
				await client.query("ROLLBACK");
				return false;
			}
			await client.query(
				`INSERT INTO sync_blobs (tenant_id,user_id,name,body_sealed,bytes,updated_by,updated_at)
				 VALUES ($1,$2,$3,$4,$5,$6,$7)
				 ON CONFLICT (tenant_id,user_id,name) DO UPDATE SET
				   body_sealed=EXCLUDED.body_sealed, bytes=EXCLUDED.bytes,
				   updated_by=EXCLUDED.updated_by, updated_at=EXCLUDED.updated_at`,
				[
					row.tenantId,
					row.userId,
					row.name,
					row.sealed,
					row.bytes,
					row.updatedBy,
					row.updatedAt,
				],
			);
			await client.query("COMMIT");
			return true;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async get(person: Person, name: string) {
		const result = await this.pool.query(
			"SELECT * FROM sync_blobs WHERE tenant_id=$1 AND user_id=$2 AND name=$3",
			[person.tenantId, person.userId, name],
		);
		const row = result.rows[0] as Db | undefined;
		return row
			? {
					tenantId: row.tenant_id as string,
					userId: row.user_id as string,
					name: row.name as string,
					sealed: row.body_sealed as string,
					bytes: Number(row.bytes),
					updatedBy: row.updated_by as string,
					updatedAt: new Date(row.updated_at as string | Date),
				}
			: undefined;
	}

	async delete(person: Person, name: string) {
		const result = await this.pool.query(
			"DELETE FROM sync_blobs WHERE tenant_id=$1 AND user_id=$2 AND name=$3",
			[person.tenantId, person.userId, name],
		);
		return (result.rowCount ?? 0) > 0;
	}
}

/** What the sealing is bound to: whose, and which record or blob. */
const recordAad = (person: Person, kind: string, id: string) =>
	`sync-record\n${personKey(person)}\n${kind}\n${id}`;
const blobAad = (person: Person, name: string) =>
	`sync-blob\n${personKey(person)}\n${name}`;

export type RecordView = {
	kind: SyncKind;
	id: string;
	body: unknown;
	deleted: boolean;
	seq: number;
	by: string;
	updatedAt: string;
};

export type RecordInput = {
	kind: SyncKind;
	id: string;
	body?: unknown;
	deleted?: boolean;
	/** Write only if the stored record still has this sequence (0: none). */
	ifSeq?: number;
};

export type WriteResult =
	| { kind: SyncKind; id: string; seq: number }
	| { kind: SyncKind; id: string; stale: RecordView }
	| { kind: SyncKind; id: string; error: "full" | "too big" };

/** Seals on the way in and opens on the way out; the stores see only
 * sealed text. */
export class SyncService {
	constructor(
		private readonly deps: {
			records: SyncRecordStore;
			blobs: SyncBlobStore;
			box: SecretBox;
			now: () => Date;
			maxRecords?: number;
			maxBlobChars?: number;
		},
	) {}

	private view(row: RecordRow): RecordView | undefined {
		let body: unknown = null;
		if (row.bodySealed)
			try {
				body = JSON.parse(
					this.deps.box.open(row.bodySealed, recordAad(row, row.kind, row.id)),
				);
			} catch {
				// Sealed with a key no longer listed: left out, never thrown.
				return undefined;
			}
		return {
			kind: row.kind,
			id: row.id,
			body,
			deleted: row.deleted,
			seq: row.seq,
			by: row.updatedBy,
			updatedAt: row.updatedAt.toISOString(),
		};
	}

	async write(
		person: Person,
		by: string,
		records: RecordInput[],
	): Promise<WriteResult[]> {
		const out: WriteResult[] = [];
		for (const input of records) {
			const text =
				input.deleted || input.body === undefined
					? undefined
					: JSON.stringify(input.body);
			if (text && text.length > MAX_RECORD_CHARS) {
				out.push({ kind: input.kind, id: input.id, error: "too big" });
				continue;
			}
			const done = await this.deps.records.put(
				{
					...person,
					kind: input.kind,
					id: input.id,
					...(text
						? {
								bodySealed: this.deps.box.seal(
									text,
									recordAad(person, input.kind, input.id),
								),
							}
						: {}),
					deleted: input.deleted === true,
					updatedBy: by,
					updatedAt: this.deps.now(),
					bytes: text?.length ?? 0,
				},
				this.deps.maxRecords ?? MAX_RECORDS_PER_PERSON,
				input.ifSeq,
			);
			if (done.ok) out.push({ kind: input.kind, id: input.id, seq: done.seq });
			else if (done.reason === "full")
				out.push({ kind: input.kind, id: input.id, error: "full" });
			else {
				const stale = this.view(done.current);
				out.push(
					stale
						? { kind: input.kind, id: input.id, stale }
						: { kind: input.kind, id: input.id, error: "full" },
				);
			}
		}
		return out;
	}

	async since(person: Person, since: number, limit: number) {
		const rows = await this.deps.records.since(person, since, limit + 1);
		const views = rows
			.slice(0, limit)
			.map((row) => this.view(row))
			.filter((row): row is RecordView => row !== undefined);
		const last = rows.slice(0, limit).at(-1)?.seq ?? since;
		return {
			records: views,
			next: last,
			more: rows.length > limit,
			latest: await this.deps.records.latest(person),
		};
	}

	async get(person: Person, kind: SyncKind, id: string) {
		const row = await this.deps.records.get(person, kind, id);
		return row ? this.view(row) : undefined;
	}

	async putBlob(
		person: Person,
		by: string,
		name: string,
		content: string,
	): Promise<boolean> {
		return this.deps.blobs.put(
			{
				...person,
				name,
				sealed: this.deps.box.seal(content, blobAad(person, name)),
				bytes: content.length,
				updatedBy: by,
				updatedAt: this.deps.now(),
			},
			this.deps.maxBlobChars ?? MAX_BLOB_CHARS_PER_PERSON,
		);
	}

	async getBlob(person: Person, name: string) {
		const row = await this.deps.blobs.get(person, name);
		if (!row) return undefined;
		return {
			content: this.deps.box.open(row.sealed, blobAad(person, name)),
			by: row.updatedBy,
			updatedAt: row.updatedAt.toISOString(),
		};
	}

	async deleteBlob(person: Person, name: string) {
		return this.deps.blobs.delete(person, name);
	}
}
