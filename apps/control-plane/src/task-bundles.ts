import { randomUUID } from "node:crypto";
import type pg from "pg";

/**
 * The files a cloud task with no repository brings and hands back (see
 * packages/core task-bundle.ts for the format and migration 0027 for the
 * table). Every read names the owner or the run: the store itself refuses to
 * hand a bundle to anyone else, whatever the route above it does.
 */
export type BundleKind = "input" | "outputs";

export type BundleManifestEntry = { path: string; size: number };

export type BundleRecord = {
	id: string;
	tenantId: string;
	owner: string;
	kind: BundleKind;
	runId?: string;
	scheduledTaskId?: string;
	sizeBytes: number;
	uncompressedBytes: number;
	fileCount: number;
	sha256: string;
	/** The first files (paths and sizes), enough for the app to list it. */
	manifest: BundleManifestEntry[];
	createdAt: string;
	/** Absent: kept until its task is deleted. */
	expiresAt?: string;
};

export type BundlePut = {
	tenantId: string;
	owner: string;
	kind: BundleKind;
	/** The run an outputs bundle belongs to (replaces that run's earlier one). */
	runId?: string;
	data: Buffer;
	entries: BundleManifestEntry[];
	uncompressedBytes: number;
	sha256: string;
	expiresAt?: Date;
	now?: Date;
};

/** How many files a stored manifest lists; the count is always exact. */
export const BUNDLE_MANIFEST_LIMIT = 500;

/** How long a bundle is kept when nothing ties it to a scheduled task. */
export const BUNDLE_DEFAULT_RETENTION_DAYS = 30;

/** What one person may have stored in all, so uploads cannot fill the table. */
export const BUNDLE_OWNER_DEFAULT_MAX_BYTES = 500 * 1024 * 1024;

export interface TaskBundles {
	put(input: BundlePut): Promise<BundleRecord>;
	/** What it is, without its bytes; owner-blind (the route checks the run). */
	meta(tenantId: string, id: string): Promise<BundleRecord | undefined>;
	read(
		tenantId: string,
		id: string,
	): Promise<{ record: BundleRecord; data: Buffer } | undefined>;
	readOutputs(
		tenantId: string,
		runId: string,
	): Promise<{ record: BundleRecord; data: Buffer } | undefined>;
	/** Ties an input bundle to a scheduled task: it no longer expires and goes
	 * with the task. False when it is not the owner's input bundle. */
	attach(
		tenantId: string,
		owner: string,
		id: string,
		scheduledTaskId: string,
	): Promise<boolean>;
	remove(tenantId: string, owner: string, id: string): Promise<boolean>;
	removeForTask(tenantId: string, scheduledTaskId: string): Promise<number>;
	/** Bytes the person has stored, input and outputs together. */
	ownerBytes(tenantId: string, owner: string): Promise<number>;
	/** Deletes what has expired; returns how many bundles went. */
	purge(at: Date): Promise<number>;
}

function toRecord(row: Record<string, unknown>): BundleRecord {
	const iso = (value: unknown) =>
		value instanceof Date ? value.toISOString() : String(value);
	return {
		id: String(row.id),
		tenantId: String(row.tenant_id),
		owner: String(row.owner_user_id),
		kind: row.kind as BundleKind,
		...(row.run_id ? { runId: String(row.run_id) } : {}),
		...(row.scheduled_task_id
			? { scheduledTaskId: String(row.scheduled_task_id) }
			: {}),
		sizeBytes: Number(row.size_bytes),
		uncompressedBytes: Number(row.uncompressed_bytes),
		fileCount: Number(row.file_count),
		sha256: String(row.sha256),
		manifest: (row.manifest as BundleManifestEntry[]) ?? [],
		createdAt: iso(row.created_at),
		...(row.expires_at ? { expiresAt: iso(row.expires_at) } : {}),
	};
}

const META_COLUMNS = `tenant_id,id,owner_user_id,kind,run_id,scheduled_task_id,
  size_bytes,uncompressed_bytes,file_count,sha256,manifest,created_at,expires_at`;

export class PostgresTaskBundles implements TaskBundles {
	constructor(private readonly pool: pg.Pool) {}

	async put(input: BundlePut): Promise<BundleRecord> {
		const id = randomUUID();
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[input.tenantId],
			);
			if (input.kind === "outputs" && input.runId)
				await client.query(
					"DELETE FROM task_bundles WHERE tenant_id=$1 AND run_id=$2 AND kind='outputs'",
					[input.tenantId, input.runId],
				);
			const result = await client.query(
				`INSERT INTO task_bundles
				   (tenant_id,id,owner_user_id,kind,run_id,size_bytes,uncompressed_bytes,
				    file_count,sha256,manifest,content,created_at,expires_at)
				 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
				 RETURNING ${META_COLUMNS}`,
				[
					input.tenantId,
					id,
					input.owner,
					input.kind,
					input.runId ?? null,
					input.data.length,
					input.uncompressedBytes,
					input.entries.length,
					input.sha256,
					JSON.stringify(input.entries.slice(0, BUNDLE_MANIFEST_LIMIT)),
					input.data,
					input.now ?? new Date(),
					input.expiresAt ?? null,
				],
			);
			await client.query("COMMIT");
			return toRecord(result.rows[0]);
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async meta(tenantId: string, id: string): Promise<BundleRecord | undefined> {
		const row = (
			await this.pool.query(
				`SELECT ${META_COLUMNS} FROM task_bundles WHERE tenant_id=$1 AND id=$2`,
				[tenantId, id],
			)
		).rows[0];
		return row ? toRecord(row) : undefined;
	}

	async read(tenantId: string, id: string) {
		const row = (
			await this.pool.query(
				`SELECT ${META_COLUMNS},content FROM task_bundles
				  WHERE tenant_id=$1 AND id=$2`,
				[tenantId, id],
			)
		).rows[0];
		return row
			? { record: toRecord(row), data: row.content as Buffer }
			: undefined;
	}

	async readOutputs(tenantId: string, runId: string) {
		const row = (
			await this.pool.query(
				`SELECT ${META_COLUMNS},content FROM task_bundles
				  WHERE tenant_id=$1 AND run_id=$2 AND kind='outputs'`,
				[tenantId, runId],
			)
		).rows[0];
		return row
			? { record: toRecord(row), data: row.content as Buffer }
			: undefined;
	}

	async attach(
		tenantId: string,
		owner: string,
		id: string,
		scheduledTaskId: string,
	): Promise<boolean> {
		const result = await this.pool.query(
			`UPDATE task_bundles SET scheduled_task_id=$4, expires_at=NULL
			  WHERE tenant_id=$1 AND id=$2 AND owner_user_id=$3 AND kind='input'`,
			[tenantId, id, owner, scheduledTaskId],
		);
		return (result.rowCount ?? 0) > 0;
	}

	async remove(tenantId: string, owner: string, id: string): Promise<boolean> {
		const result = await this.pool.query(
			"DELETE FROM task_bundles WHERE tenant_id=$1 AND id=$2 AND owner_user_id=$3",
			[tenantId, id, owner],
		);
		return (result.rowCount ?? 0) > 0;
	}

	async removeForTask(
		tenantId: string,
		scheduledTaskId: string,
	): Promise<number> {
		const result = await this.pool.query(
			"DELETE FROM task_bundles WHERE tenant_id=$1 AND scheduled_task_id=$2",
			[tenantId, scheduledTaskId],
		);
		return result.rowCount ?? 0;
	}

	async ownerBytes(tenantId: string, owner: string): Promise<number> {
		const row = (
			await this.pool.query(
				"SELECT coalesce(sum(size_bytes),0) AS bytes FROM task_bundles WHERE tenant_id=$1 AND owner_user_id=$2",
				[tenantId, owner],
			)
		).rows[0];
		return Number(row?.bytes ?? 0);
	}

	async purge(at: Date): Promise<number> {
		const result = await this.pool.query(
			"DELETE FROM task_bundles WHERE expires_at IS NOT NULL AND expires_at <= $1",
			[at],
		);
		return result.rowCount ?? 0;
	}
}

/** For tests and for a control plane with no database. */
export class InMemoryTaskBundles implements TaskBundles {
	private readonly rows = new Map<
		string,
		{ record: BundleRecord; data: Buffer }
	>();

	private key(tenantId: string, id: string) {
		return `${tenantId}\0${id}`;
	}

	async put(input: BundlePut): Promise<BundleRecord> {
		if (input.kind === "outputs" && input.runId)
			for (const [key, row] of this.rows)
				if (
					row.record.tenantId === input.tenantId &&
					row.record.kind === "outputs" &&
					row.record.runId === input.runId
				)
					this.rows.delete(key);
		const record: BundleRecord = {
			id: randomUUID(),
			tenantId: input.tenantId,
			owner: input.owner,
			kind: input.kind,
			...(input.runId ? { runId: input.runId } : {}),
			sizeBytes: input.data.length,
			uncompressedBytes: input.uncompressedBytes,
			fileCount: input.entries.length,
			sha256: input.sha256,
			manifest: input.entries.slice(0, BUNDLE_MANIFEST_LIMIT),
			createdAt: (input.now ?? new Date()).toISOString(),
			...(input.expiresAt ? { expiresAt: input.expiresAt.toISOString() } : {}),
		};
		this.rows.set(this.key(input.tenantId, record.id), {
			record,
			data: Buffer.from(input.data),
		});
		return record;
	}

	async meta(tenantId: string, id: string) {
		return this.rows.get(this.key(tenantId, id))?.record;
	}

	async read(tenantId: string, id: string) {
		return this.rows.get(this.key(tenantId, id));
	}

	async readOutputs(tenantId: string, runId: string) {
		for (const row of this.rows.values())
			if (
				row.record.tenantId === tenantId &&
				row.record.kind === "outputs" &&
				row.record.runId === runId
			)
				return row;
		return undefined;
	}

	async attach(
		tenantId: string,
		owner: string,
		id: string,
		scheduledTaskId: string,
	) {
		const row = this.rows.get(this.key(tenantId, id));
		if (!row || row.record.owner !== owner || row.record.kind !== "input")
			return false;
		row.record.scheduledTaskId = scheduledTaskId;
		row.record.expiresAt = undefined;
		return true;
	}

	async remove(tenantId: string, owner: string, id: string) {
		const key = this.key(tenantId, id);
		const row = this.rows.get(key);
		if (!row || row.record.owner !== owner) return false;
		this.rows.delete(key);
		return true;
	}

	async removeForTask(tenantId: string, scheduledTaskId: string) {
		let count = 0;
		for (const [key, row] of this.rows)
			if (
				row.record.tenantId === tenantId &&
				row.record.scheduledTaskId === scheduledTaskId
			) {
				this.rows.delete(key);
				count++;
			}
		return count;
	}

	async ownerBytes(tenantId: string, owner: string) {
		let bytes = 0;
		for (const row of this.rows.values())
			if (row.record.tenantId === tenantId && row.record.owner === owner)
				bytes += row.record.sizeBytes;
		return bytes;
	}

	async purge(at: Date) {
		let count = 0;
		for (const [key, row] of this.rows)
			if (
				row.record.expiresAt &&
				Date.parse(row.record.expiresAt) <= at.getTime()
			) {
				this.rows.delete(key);
				count++;
			}
		return count;
	}
}
