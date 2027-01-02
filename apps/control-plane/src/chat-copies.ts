import type pg from "pg";
import type { SecretBox } from "./secret-box.js";

/**
 * The server's copy of a person's computer chats, and the Library items their
 * places keep in step (docs/design/cloud-workspace.md, "When a computer is
 * off" and "Library, memory and settings").
 *
 * A computer sends each chat's export and summary at the end of a turn, so the
 * browser can show its chats while it is off and carry one on in the cloud.
 * Everything a person wrote is sealed with HITCHQUILL_SECRET_KEYS, bound to
 * the person and the row, and readable only through the person's own
 * sign-in: no admin route reads a copy or an item. In the clear are only ids,
 * sizes and times.
 */

/** Characters of one chat's export (the same cap as moving a chat). */
export const MAX_BUNDLE_CHARS = 12 * 1024 * 1024;
/** Copies a person keeps; past this the least recently updated go. */
export const MAX_COPIES_PER_PERSON = 2_000;
/** Characters of one Library item. */
/** A skill with its files (a big one has JSON data of a few MB). */
export const MAX_ITEM_CHARS = 6 * 1024 * 1024;
/** Library items a person keeps. */
export const MAX_ITEMS_PER_PERSON = 2_000;

export const LIBRARY_KINDS = ["memory", "skill", "agent", "connector"] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];

export type CopySummary = {
	title: string;
	folder: string;
	folderName: string;
	updatedAt: string;
	messages: number;
	lastText?: string;
	branch?: string;
	remote?: string;
	revision?: number;
	by?: string;
};

export type MovedTo = {
	environment: "cloud" | "computer";
	name: string;
	sessionId: string;
	at: string;
};

/** A copy as stored: sealed text and plain sizes and times. */
export type CopyRow = {
	tenantId: string;
	userId: string;
	computerId: string;
	sessionId: string;
	summarySealed: string;
	bundleSealed: string;
	movedSealed?: string;
	bytes: number;
	updatedAt: Date;
};

export type CopyMeta = Omit<CopyRow, "bundleSealed">;

export type ItemRow = {
	tenantId: string;
	userId: string;
	kind: LibraryKind;
	name: string;
	contentSealed?: string;
	deleted: boolean;
	/** When the place that wrote it changed it (last write wins on this). */
	updatedAt: Date;
	updatedBy: string;
	/** When the server took it: what `since` compares, so an item written
	 * with an older clock is still seen by the next pull. */
	syncedAt: Date;
};

type Person = { tenantId: string; userId: string };
type CopyKey = Person & { computerId: string; sessionId: string };
export type CopyFilter = {
	computerId?: string;
	sessionId?: string;
	/** Only chats that were carried on somewhere else. */
	moved?: boolean;
};

export interface ChatCopyStore {
	/** Keeps the copy (a moved mark stays), then drops the person's least
	 * recently updated copies past `max`. */
	put(row: CopyRow, max: number): Promise<void>;
	/** The person's copies, newest first; `only` narrows them to a computer,
	 * a chat or both. */
	list(person: Person, only?: CopyFilter): Promise<CopyMeta[]>;
	get(key: CopyKey): Promise<CopyRow | undefined>;
	delete(key: CopyKey): Promise<boolean>;
	deleteComputer(person: Person, computerId: string): Promise<number>;
	setMoved(key: CopyKey, movedSealed: string): Promise<boolean>;
	/** Every stored copy's key, for key rotation. */
	keys(): Promise<CopyKey[]>;
	/** Puts new sealed text in place of `before`, only if the row still holds
	 * exactly `before` (a copy written meanwhile is left as it is). */
	reseal(key: CopyKey, before: Sealed, after: Sealed): Promise<boolean>;
}

/** A copy's sealed fields. */
export type Sealed = {
	summarySealed: string;
	bundleSealed: string;
	movedSealed?: string;
};

/** A stored item's sealed text, for key rotation. */
export type SealedItem = Person & {
	kind: LibraryKind;
	name: string;
	contentSealed: string;
};

export type ApplyResult = {
	applied: Array<{ kind: LibraryKind; name: string }>;
	stale: ItemRow[];
};

export interface LibraryItemStore {
	/** Items the server took at or after `since` (all without it). */
	list(person: Person, since?: Date): Promise<ItemRow[]>;
	/** Last write wins per item: one is taken only when its updatedAt is
	 * later than the stored one's; the rest come back as `stale` with what
	 * the server has. New items past `max` are refused (`full`). */
	apply(
		person: Person,
		items: ItemRow[],
		max: number,
	): Promise<ApplyResult | { full: true }>;
	/** Every item that has content, for key rotation. */
	sealedItems(): Promise<SealedItem[]>;
	/** Swaps the sealed content only if it is still `before`. */
	resealItem(item: SealedItem, after: string): Promise<boolean>;
}

const copyKey = (key: CopyKey) =>
	`${key.tenantId}\n${key.userId}\n${key.computerId}\n${key.sessionId}`;
const personOf = (key: Person) => `${key.tenantId}\n${key.userId}`;
const itemKey = (row: { kind: string; name: string }) =>
	`${row.kind}\n${row.name}`;

export class InMemoryChatCopyStore implements ChatCopyStore {
	private readonly rows = new Map<string, CopyRow>();

	async put(row: CopyRow, max: number): Promise<void> {
		const key = copyKey(row);
		const old = this.rows.get(key);
		this.rows.set(key, {
			...row,
			...(row.movedSealed
				? {}
				: old?.movedSealed
					? { movedSealed: old.movedSealed }
					: {}),
		});
		const mine = [...this.rows.values()]
			.filter((item) => personOf(item) === personOf(row))
			.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
		for (const extra of mine.slice(max)) this.rows.delete(copyKey(extra));
	}

	async list(person: Person, only: CopyFilter = {}): Promise<CopyMeta[]> {
		return [...this.rows.values()]
			.filter(
				(row) =>
					personOf(row) === personOf(person) &&
					(!only.computerId || row.computerId === only.computerId) &&
					(!only.sessionId || row.sessionId === only.sessionId) &&
					(!only.moved || row.movedSealed !== undefined),
			)
			.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
			.map(({ bundleSealed: _bundle, ...meta }) => meta);
	}

	async get(key: CopyKey) {
		return this.rows.get(copyKey(key));
	}

	async delete(key: CopyKey) {
		return this.rows.delete(copyKey(key));
	}

	async deleteComputer(person: Person, computerId: string) {
		let count = 0;
		for (const [key, row] of this.rows)
			if (personOf(row) === personOf(person) && row.computerId === computerId) {
				this.rows.delete(key);
				count += 1;
			}
		return count;
	}

	async setMoved(key: CopyKey, movedSealed: string) {
		const row = this.rows.get(copyKey(key));
		if (!row) return false;
		row.movedSealed = movedSealed;
		return true;
	}

	async keys(): Promise<CopyKey[]> {
		return [...this.rows.values()].map(
			({ tenantId, userId, computerId, sessionId }) => ({
				tenantId,
				userId,
				computerId,
				sessionId,
			}),
		);
	}

	async reseal(key: CopyKey, before: Sealed, after: Sealed) {
		const row = this.rows.get(copyKey(key));
		if (
			!row ||
			row.summarySealed !== before.summarySealed ||
			row.bundleSealed !== before.bundleSealed ||
			row.movedSealed !== before.movedSealed
		)
			return false;
		row.summarySealed = after.summarySealed;
		row.bundleSealed = after.bundleSealed;
		if (after.movedSealed !== undefined) row.movedSealed = after.movedSealed;
		return true;
	}
}

export class InMemoryLibraryItemStore implements LibraryItemStore {
	private readonly rows = new Map<string, Map<string, ItemRow>>();

	private mine(person: Person) {
		let found = this.rows.get(personOf(person));
		if (!found) {
			found = new Map();
			this.rows.set(personOf(person), found);
		}
		return found;
	}

	async list(person: Person, since?: Date) {
		return [...this.mine(person).values()]
			.filter((row) => !since || row.syncedAt.getTime() >= since.getTime())
			.sort((a, b) => a.syncedAt.getTime() - b.syncedAt.getTime())
			.map((row) => ({ ...row }));
	}

	async apply(person: Person, items: ItemRow[], max: number) {
		const mine = this.mine(person);
		const fresh = new Set(items.map(itemKey).filter((key) => !mine.has(key)));
		if (mine.size + fresh.size > max) return { full: true as const };
		const result: ApplyResult = { applied: [], stale: [] };
		for (const item of items) {
			const stored = mine.get(itemKey(item));
			if (stored && stored.updatedAt.getTime() >= item.updatedAt.getTime()) {
				result.stale.push({ ...stored });
				continue;
			}
			mine.set(itemKey(item), { ...item });
			result.applied.push({ kind: item.kind, name: item.name });
		}
		return result;
	}

	async sealedItems(): Promise<SealedItem[]> {
		const out: SealedItem[] = [];
		for (const mine of this.rows.values())
			for (const row of mine.values())
				if (row.contentSealed)
					out.push({
						tenantId: row.tenantId,
						userId: row.userId,
						kind: row.kind,
						name: row.name,
						contentSealed: row.contentSealed,
					});
		return out;
	}

	async resealItem(item: SealedItem, after: string) {
		const row = this.rows.get(personOf(item))?.get(itemKey(item));
		if (!row || row.contentSealed !== item.contentSealed) return false;
		row.contentSealed = after;
		return true;
	}
}

type Db = Record<string, unknown>;
const date = (value: unknown) => new Date(value as string | Date);

function copyFromDb(row: Db): CopyRow {
	return {
		tenantId: row.tenant_id as string,
		userId: row.user_id as string,
		computerId: row.computer_id as string,
		sessionId: row.session_id as string,
		summarySealed: row.summary_sealed as string,
		bundleSealed: (row.bundle_sealed as string | undefined) ?? "",
		...(row.moved_sealed ? { movedSealed: row.moved_sealed as string } : {}),
		bytes: Number(row.bytes),
		updatedAt: date(row.updated_at),
	};
}

function itemFromDb(row: Db): ItemRow {
	return {
		tenantId: row.tenant_id as string,
		userId: row.user_id as string,
		kind: row.kind as LibraryKind,
		name: row.name as string,
		...(row.content_sealed
			? { contentSealed: row.content_sealed as string }
			: {}),
		deleted: row.deleted === true,
		updatedAt: date(row.updated_at),
		updatedBy: row.updated_by as string,
		syncedAt: date(row.synced_at),
	};
}

export class PostgresChatCopyStore implements ChatCopyStore {
	constructor(private readonly pool: pg.Pool) {}

	async put(row: CopyRow, max: number): Promise<void> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[row.tenantId],
			);
			await client.query(
				`INSERT INTO chat_copies (tenant_id,user_id,computer_id,session_id,summary_sealed,
				   bundle_sealed,moved_sealed,bytes,updated_at)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
				 ON CONFLICT (tenant_id,user_id,computer_id,session_id) DO UPDATE SET
				   summary_sealed=EXCLUDED.summary_sealed,
				   bundle_sealed=EXCLUDED.bundle_sealed,
				   moved_sealed=COALESCE(EXCLUDED.moved_sealed, chat_copies.moved_sealed),
				   bytes=EXCLUDED.bytes,
				   updated_at=EXCLUDED.updated_at`,
				[
					row.tenantId,
					row.userId,
					row.computerId,
					row.sessionId,
					row.summarySealed,
					row.bundleSealed,
					row.movedSealed ?? null,
					row.bytes,
					row.updatedAt,
				],
			);
			await client.query(
				`DELETE FROM chat_copies WHERE tenant_id=$1 AND user_id=$2 AND (computer_id,session_id) IN (
				   SELECT computer_id,session_id FROM chat_copies WHERE tenant_id=$1 AND user_id=$2
				   ORDER BY updated_at DESC OFFSET $3)`,
				[row.tenantId, row.userId, max],
			);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async list(person: Person, only: CopyFilter = {}): Promise<CopyMeta[]> {
		const values = [person.tenantId, person.userId];
		let where = "tenant_id=$1 AND user_id=$2";
		if (only.computerId)
			where += ` AND computer_id=$${values.push(only.computerId)}`;
		if (only.sessionId)
			where += ` AND session_id=$${values.push(only.sessionId)}`;
		if (only.moved) where += " AND moved_sealed IS NOT NULL";
		const result = await this.pool.query(
			`SELECT tenant_id,user_id,computer_id,session_id,summary_sealed,moved_sealed,bytes,updated_at
			 FROM chat_copies WHERE ${where} ORDER BY updated_at DESC`,
			values,
		);
		return result.rows.map((row) => {
			const { bundleSealed: _bundle, ...meta } = copyFromDb(row);
			return meta;
		});
	}

	async get(key: CopyKey) {
		const result = await this.pool.query(
			"SELECT * FROM chat_copies WHERE tenant_id=$1 AND user_id=$2 AND computer_id=$3 AND session_id=$4",
			[key.tenantId, key.userId, key.computerId, key.sessionId],
		);
		return result.rows[0] ? copyFromDb(result.rows[0]) : undefined;
	}

	async delete(key: CopyKey) {
		const result = await this.pool.query(
			"DELETE FROM chat_copies WHERE tenant_id=$1 AND user_id=$2 AND computer_id=$3 AND session_id=$4",
			[key.tenantId, key.userId, key.computerId, key.sessionId],
		);
		return (result.rowCount ?? 0) > 0;
	}

	async deleteComputer(person: Person, computerId: string) {
		const result = await this.pool.query(
			"DELETE FROM chat_copies WHERE tenant_id=$1 AND user_id=$2 AND computer_id=$3",
			[person.tenantId, person.userId, computerId],
		);
		return result.rowCount ?? 0;
	}

	async setMoved(key: CopyKey, movedSealed: string) {
		const result = await this.pool.query(
			`UPDATE chat_copies SET moved_sealed=$5
			 WHERE tenant_id=$1 AND user_id=$2 AND computer_id=$3 AND session_id=$4`,
			[key.tenantId, key.userId, key.computerId, key.sessionId, movedSealed],
		);
		return (result.rowCount ?? 0) > 0;
	}

	async keys(): Promise<CopyKey[]> {
		const result = await this.pool.query(
			"SELECT tenant_id,user_id,computer_id,session_id FROM chat_copies",
		);
		return result.rows.map((row: Db) => ({
			tenantId: row.tenant_id as string,
			userId: row.user_id as string,
			computerId: row.computer_id as string,
			sessionId: row.session_id as string,
		}));
	}

	async reseal(key: CopyKey, before: Sealed, after: Sealed) {
		const result = await this.pool.query(
			`UPDATE chat_copies SET summary_sealed=$5, bundle_sealed=$6,
			   moved_sealed=COALESCE($7, moved_sealed)
			 WHERE tenant_id=$1 AND user_id=$2 AND computer_id=$3 AND session_id=$4
			   AND summary_sealed=$8 AND bundle_sealed=$9
			   AND moved_sealed IS NOT DISTINCT FROM $10`,
			[
				key.tenantId,
				key.userId,
				key.computerId,
				key.sessionId,
				after.summarySealed,
				after.bundleSealed,
				after.movedSealed ?? null,
				before.summarySealed,
				before.bundleSealed,
				before.movedSealed ?? null,
			],
		);
		return (result.rowCount ?? 0) > 0;
	}
}

export class PostgresLibraryItemStore implements LibraryItemStore {
	constructor(private readonly pool: pg.Pool) {}

	async list(person: Person, since?: Date) {
		const result = await this.pool.query(
			`SELECT * FROM library_items WHERE tenant_id=$1 AND user_id=$2
			 AND ($3::timestamptz IS NULL OR synced_at >= $3) ORDER BY synced_at`,
			[person.tenantId, person.userId, since ?? null],
		);
		return result.rows.map(itemFromDb);
	}

	async apply(person: Person, items: ItemRow[], max: number) {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			// One writer per person, so the cap and last-write-wins are exact.
			await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
				`library-items\n${personOf(person)}`,
			]);
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[person.tenantId],
			);
			const existing = await client.query(
				"SELECT kind,name FROM library_items WHERE tenant_id=$1 AND user_id=$2",
				[person.tenantId, person.userId],
			);
			const have = new Set(
				existing.rows.map((row: Db) =>
					itemKey(row as { kind: string; name: string }),
				),
			);
			const fresh = new Set(items.map(itemKey).filter((key) => !have.has(key)));
			if (have.size + fresh.size > max) {
				await client.query("ROLLBACK");
				return { full: true as const };
			}
			const result: ApplyResult = { applied: [], stale: [] };
			for (const item of items) {
				const saved = await client.query(
					`INSERT INTO library_items (tenant_id,user_id,kind,name,content_sealed,deleted,
					   updated_at,updated_by,synced_at)
					 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
					 ON CONFLICT (tenant_id,user_id,kind,name) DO UPDATE SET
					   content_sealed=EXCLUDED.content_sealed, deleted=EXCLUDED.deleted,
					   updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by,
					   synced_at=EXCLUDED.synced_at
					 WHERE library_items.updated_at < EXCLUDED.updated_at
					 RETURNING kind`,
					[
						person.tenantId,
						person.userId,
						item.kind,
						item.name,
						item.contentSealed ?? null,
						item.deleted,
						item.updatedAt,
						item.updatedBy,
						item.syncedAt,
					],
				);
				if (saved.rowCount) {
					result.applied.push({ kind: item.kind, name: item.name });
					continue;
				}
				const stored = await client.query(
					"SELECT * FROM library_items WHERE tenant_id=$1 AND user_id=$2 AND kind=$3 AND name=$4",
					[person.tenantId, person.userId, item.kind, item.name],
				);
				if (stored.rows[0]) result.stale.push(itemFromDb(stored.rows[0]));
			}
			await client.query("COMMIT");
			return result;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async sealedItems(): Promise<SealedItem[]> {
		const result = await this.pool.query(
			`SELECT tenant_id,user_id,kind,name,content_sealed FROM library_items
			 WHERE content_sealed IS NOT NULL`,
		);
		return result.rows.map((row: Db) => ({
			tenantId: row.tenant_id as string,
			userId: row.user_id as string,
			kind: row.kind as LibraryKind,
			name: row.name as string,
			contentSealed: row.content_sealed as string,
		}));
	}

	async resealItem(item: SealedItem, after: string) {
		const result = await this.pool.query(
			`UPDATE library_items SET content_sealed=$5
			 WHERE tenant_id=$1 AND user_id=$2 AND kind=$3 AND name=$4 AND content_sealed=$6`,
			[
				item.tenantId,
				item.userId,
				item.kind,
				item.name,
				after,
				item.contentSealed,
			],
		);
		return (result.rowCount ?? 0) > 0;
	}
}

/** What the sealing is bound to: whose, which row, which field. */
const copyAad = (key: CopyKey, field: "summary" | "bundle" | "moved") =>
	`chat-copy\n${copyKey(key)}\n${field}`;
const itemAad = (person: Person, kind: string, name: string) =>
	`library-item\n${personOf(person)}\n${kind}\n${name}`;

export type CopyView = {
	computerId: string;
	sessionId: string;
	summary: CopySummary;
	updatedAt: string;
	bytes: number;
	movedTo?: MovedTo;
};

export type ItemView = {
	kind: LibraryKind;
	name: string;
	content: string | null;
	deleted: boolean;
	updatedAt: string;
	updatedBy: string;
};

export type ItemInput = {
	kind: LibraryKind;
	name: string;
	content: string | null;
	deleted?: boolean;
	updatedAt: Date;
};

/** Seals on the way in and opens on the way out; the stores see only
 * sealed text. */
export class ChatCopyService {
	constructor(
		private readonly deps: {
			copies: ChatCopyStore;
			items: LibraryItemStore;
			box: SecretBox;
			now: () => Date;
			maxCopies?: number;
			maxItems?: number;
		},
	) {}

	/**
	 * Key rotation (HITCHQUILL_SECRET_REWRAP): every copy and Library item
	 * sealed under an older key is re-wrapped under the active one, without
	 * being opened. Returns how many rows changed.
	 */
	async rewrapAll(): Promise<{
		copies: number;
		items: number;
		failed: number;
	}> {
		const box = this.deps.box;
		let copies = 0;
		let items = 0;
		// A row that does not open under any listed key (sealed with a key
		// already dropped, or damaged) is counted and left; one bad row never
		// stops the rest.
		let failed = 0;
		for (const key of await this.deps.copies.keys()) {
			const row = await this.deps.copies.get(key);
			if (!row) continue;
			const before: Sealed = {
				summarySealed: row.summarySealed,
				bundleSealed: row.bundleSealed,
				...(row.movedSealed ? { movedSealed: row.movedSealed } : {}),
			};
			let after: Sealed;
			try {
				after = {
					summarySealed: box.rewrap(row.summarySealed, copyAad(key, "summary")),
					bundleSealed: box.rewrap(row.bundleSealed, copyAad(key, "bundle")),
					...(row.movedSealed
						? {
								movedSealed: box.rewrap(row.movedSealed, copyAad(key, "moved")),
							}
						: {}),
				};
			} catch {
				failed += 1;
				continue;
			}
			if (
				after.summarySealed === before.summarySealed &&
				after.bundleSealed === before.bundleSealed &&
				after.movedSealed === before.movedSealed
			)
				continue;
			if (await this.deps.copies.reseal(key, before, after)) copies += 1;
		}
		for (const item of await this.deps.items.sealedItems()) {
			let next: string;
			try {
				next = box.rewrap(
					item.contentSealed,
					itemAad(item, item.kind, item.name),
				);
			} catch {
				failed += 1;
				continue;
			}
			if (next === item.contentSealed) continue;
			if (await this.deps.items.resealItem(item, next)) items += 1;
		}
		return { copies, items, failed };
	}

	async put(key: CopyKey, summary: CopySummary, bundle: string): Promise<void> {
		await this.deps.copies.put(
			{
				...key,
				summarySealed: this.deps.box.seal(
					JSON.stringify(summary),
					copyAad(key, "summary"),
				),
				bundleSealed: this.deps.box.seal(bundle, copyAad(key, "bundle")),
				bytes: bundle.length,
				updatedAt: this.deps.now(),
			},
			this.deps.maxCopies ?? MAX_COPIES_PER_PERSON,
		);
	}

	private moved(key: CopyKey, sealed: string | undefined) {
		return sealed
			? (JSON.parse(
					this.deps.box.open(sealed, copyAad(key, "moved")),
				) as MovedTo)
			: undefined;
	}

	async list(person: Person, only?: CopyFilter): Promise<CopyView[]> {
		const out: CopyView[] = [];
		for (const row of await this.deps.copies.list(person, only)) {
			try {
				const movedTo = this.moved(row, row.movedSealed);
				out.push({
					computerId: row.computerId,
					sessionId: row.sessionId,
					summary: JSON.parse(
						this.deps.box.open(row.summarySealed, copyAad(row, "summary")),
					) as CopySummary,
					updatedAt: row.updatedAt.toISOString(),
					bytes: row.bytes,
					...(movedTo ? { movedTo } : {}),
				});
			} catch {
				// A row sealed with a key that is gone: it cannot be shown.
			}
		}
		return out;
	}

	async get(key: CopyKey) {
		const row = await this.deps.copies.get(key);
		if (!row) return undefined;
		const movedTo = this.moved(key, row.movedSealed);
		return {
			summary: JSON.parse(
				this.deps.box.open(row.summarySealed, copyAad(key, "summary")),
			) as CopySummary,
			bundle: JSON.parse(
				this.deps.box.open(row.bundleSealed, copyAad(key, "bundle")),
			) as unknown,
			updatedAt: row.updatedAt.toISOString(),
			...(movedTo ? { movedTo } : {}),
		};
	}

	delete(key: CopyKey) {
		return this.deps.copies.delete(key);
	}

	deleteComputer(person: Person, computerId: string) {
		return this.deps.copies.deleteComputer(person, computerId);
	}

	async setMoved(key: CopyKey, to: Omit<MovedTo, "at">): Promise<boolean> {
		const moved: MovedTo = { ...to, at: this.deps.now().toISOString() };
		return this.deps.copies.setMoved(
			key,
			this.deps.box.seal(JSON.stringify(moved), copyAad(key, "moved")),
		);
	}

	async movedOn(person: Person, computerId: string) {
		const out: Array<{ sessionId: string; to: MovedTo }> = [];
		for (const row of await this.deps.copies.list(person, {
			computerId,
			moved: true,
		})) {
			if (!row.movedSealed) continue;
			try {
				const to = this.moved(row, row.movedSealed);
				if (to) out.push({ sessionId: row.sessionId, to });
			} catch {
				// unreadable: skip
			}
		}
		return out;
	}

	private itemView(person: Person, row: ItemRow): ItemView {
		return {
			kind: row.kind,
			name: row.name,
			content:
				row.deleted || !row.contentSealed
					? null
					: this.deps.box.open(
							row.contentSealed,
							itemAad(person, row.kind, row.name),
						),
			deleted: row.deleted,
			updatedAt: row.updatedAt.toISOString(),
			updatedBy: row.updatedBy,
		};
	}

	async items(person: Person, since?: Date) {
		const now = this.deps.now();
		const items: ItemView[] = [];
		for (const row of await this.deps.items.list(person, since)) {
			try {
				items.push(this.itemView(person, row));
			} catch {
				// unreadable: skip
			}
		}
		return { items, now: now.toISOString() };
	}

	async applyItems(person: Person, from: string, input: ItemInput[]) {
		const syncedAt = this.deps.now();
		const rows: ItemRow[] = input.map((item) => {
			const deleted = item.deleted === true || item.content === null;
			return {
				...person,
				kind: item.kind,
				name: item.name,
				...(deleted
					? {}
					: {
							contentSealed: this.deps.box.seal(
								item.content as string,
								itemAad(person, item.kind, item.name),
							),
						}),
				deleted,
				updatedAt: item.updatedAt,
				updatedBy: from,
				syncedAt,
			};
		});
		const result = await this.deps.items.apply(
			person,
			rows,
			this.deps.maxItems ?? MAX_ITEMS_PER_PERSON,
		);
		if ("full" in result) return result;
		return {
			applied: result.applied,
			stale: result.stale.flatMap((row) => {
				try {
					return [this.itemView(person, row)];
				} catch {
					return [];
				}
			}),
		};
	}
}
