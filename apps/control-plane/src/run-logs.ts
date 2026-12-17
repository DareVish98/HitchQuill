import type pg from "pg";

/** The most one upload may carry. The worker sends far less; this bounds a
 * pod that does not behave. */
export const RUN_LOG_MAX_CHUNK_BYTES = 64_000;
/** What one task keeps: its newest text up to this much. Older text is dropped
 * as new text arrives, so a task that prints a lot cannot grow the table. */
export const RUN_LOG_MAX_BYTES = 4 * 1024 * 1024;
export const RUN_LOG_DEFAULT_RETENTION_DAYS = 7;
export const RUN_LOG_MAX_RETENTION_DAYS = 30;
const MAX_PAGE = 200;
const MAX_MATCHES = 200;

/** Two logs per task: what the agent did and printed, and what the pod itself
 * wrote to its output (what `kubectl logs` shows). Each has its own chunk
 * numbers and its own size limit. */
export type RunLogStream = "activity" | "pod";
export const RUN_LOG_STREAMS: readonly RunLogStream[] = ["activity", "pod"];

export type RunLogChunk = { seq: number; at: string; text: string };
export type RunLogPage = {
	chunks: RunLogChunk[];
	/** Read from here next (the highest seq returned, or the one asked after). */
	next: number;
	/** The oldest kept chunk, 0 when there is none. */
	first: number;
	/** The start of the log was dropped to stay within the size kept per task. */
	truncated: boolean;
};
export type RunLogMatch = { seq: number; at: string; line: string };

export type RunLogAppend = {
	tenantId: string;
	runId: string;
	owner: string;
	chatId?: string;
	/** Which log; "activity" when left out. */
	stream?: RunLogStream;
	commandId: string;
	text: string;
	retentionDays: number;
	now?: Date;
};

/** Every read names the owner: the store itself refuses to return a task's
 * text to anyone else, whatever the route above it does. */
export interface RunLogs {
	append(input: RunLogAppend): Promise<{ duplicate: boolean }>;
	read(
		tenantId: string,
		runId: string,
		owner: string,
		options: {
			after?: number;
			limit?: number;
			tail?: boolean;
			stream?: RunLogStream;
		},
	): Promise<RunLogPage>;
	search(
		tenantId: string,
		runId: string,
		owner: string,
		query: string,
		limit?: number,
		stream?: RunLogStream,
	): Promise<{ matches: RunLogMatch[]; truncated: boolean }>;
	/** Deletes expired text; returns how many chunks went. */
	purge(at: Date, limit?: number): Promise<number>;
}

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

/** The lines of `text` that contain `query`, ignoring case. */
function matchingLines(
	chunks: RunLogChunk[],
	query: string,
	limit: number,
): { matches: RunLogMatch[]; truncated: boolean } {
	const needle = query.toLowerCase();
	const matches: RunLogMatch[] = [];
	for (const chunk of chunks) {
		for (const line of chunk.text.split("\n")) {
			if (!line.toLowerCase().includes(needle)) continue;
			if (matches.length >= limit) return { matches, truncated: true };
			matches.push({
				seq: chunk.seq,
				at: chunk.at,
				line: line.length > 500 ? `${line.slice(0, 497)}...` : line,
			});
		}
	}
	return { matches, truncated: false };
}

export class PostgresRunLogs implements RunLogs {
	constructor(private readonly pool: pg.Pool) {}

	async append(input: RunLogAppend): Promise<{ duplicate: boolean }> {
		const now = input.now ?? new Date();
		const expires = new Date(
			now.getTime() + input.retentionDays * 24 * 60 * 60 * 1_000,
		);
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			// One writer per task, but a retry can overlap the first attempt.
			await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
				`run-log:${input.tenantId}:${input.runId}`,
			]);
			const seen = await client.query(
				"SELECT 1 FROM run_logs WHERE tenant_id=$1 AND run_id=$2 AND command_id=$3",
				[input.tenantId, input.runId, input.commandId],
			);
			if (seen.rowCount) {
				await client.query("COMMIT");
				return { duplicate: true };
			}
			const stream = input.stream ?? "activity";
			// seq is the row's place among all of the task's chunks; n is its
			// place in its own log, which is what the app pages by.
			await client.query(
				`INSERT INTO run_logs
				   (tenant_id,run_id,seq,n,stream,command_id,owner,chat_id,body,bytes,created_at,expires_at)
				 SELECT $1,$2,
				        coalesce(max(seq),0)+1,
				        coalesce(max(n) FILTER (WHERE stream=$10),0)+1,
				        $10,$3,$4,$5,$6,$7,$8,$9
				   FROM run_logs WHERE tenant_id=$1 AND run_id=$2`,
				[
					input.tenantId,
					input.runId,
					input.commandId,
					input.owner,
					input.chatId ?? null,
					input.text,
					byteLength(input.text),
					now,
					expires,
					stream,
				],
			);
			// Keep the newest text of this log that fits; drop what came before it.
			await client.query(
				`DELETE FROM run_logs WHERE tenant_id=$1 AND run_id=$2 AND stream=$4 AND n < (
				   SELECT coalesce(min(n),0) FROM (
				     SELECT n, sum(bytes) OVER (ORDER BY n DESC) AS running
				       FROM run_logs WHERE tenant_id=$1 AND run_id=$2 AND stream=$4
				   ) kept WHERE running <= $3)`,
				[input.tenantId, input.runId, RUN_LOG_MAX_BYTES, stream],
			);
			await client.query("COMMIT");
			return { duplicate: false };
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async read(
		tenantId: string,
		runId: string,
		owner: string,
		options: {
			after?: number;
			limit?: number;
			tail?: boolean;
			stream?: RunLogStream;
		},
	): Promise<RunLogPage> {
		const limit = Math.min(Math.max(options.limit ?? 100, 1), MAX_PAGE);
		const after = options.after ?? 0;
		const stream = options.stream ?? "activity";
		const rows = (
			options.tail
				? await this.pool.query(
						`SELECT n::text AS seq, created_at, body FROM run_logs
						  WHERE tenant_id=$1 AND run_id=$2 AND owner=$3 AND stream=$4
						  ORDER BY n DESC LIMIT $5`,
						[tenantId, runId, owner, stream, limit],
					)
				: await this.pool.query(
						`SELECT n::text AS seq, created_at, body FROM run_logs
						  WHERE tenant_id=$1 AND run_id=$2 AND owner=$3 AND stream=$4 AND n>$5
						  ORDER BY n LIMIT $6`,
						[tenantId, runId, owner, stream, after, limit],
					)
		).rows as Array<{ seq: string; created_at: Date; body: string }>;
		if (options.tail) rows.reverse();
		const first = await this.pool.query(
			`SELECT coalesce(min(n),0)::text AS first FROM run_logs
			  WHERE tenant_id=$1 AND run_id=$2 AND owner=$3 AND stream=$4`,
			[tenantId, runId, owner, stream],
		);
		const firstSeq = Number(first.rows[0]?.first ?? 0);
		const chunks = rows.map((row) => ({
			seq: Number(row.seq),
			at: row.created_at.toISOString(),
			text: row.body,
		}));
		return {
			chunks,
			next: chunks.at(-1)?.seq ?? after,
			first: firstSeq,
			truncated: firstSeq > 1,
		};
	}

	async search(
		tenantId: string,
		runId: string,
		owner: string,
		query: string,
		limit = 50,
		stream: RunLogStream = "activity",
	): Promise<{ matches: RunLogMatch[]; truncated: boolean }> {
		const rows = (
			await this.pool.query(
				`SELECT n::text AS seq, created_at, body FROM run_logs
				  WHERE tenant_id=$1 AND run_id=$2 AND owner=$3 AND stream=$5
				    AND position(lower($4) in lower(body)) > 0
				  ORDER BY n`,
				[tenantId, runId, owner, query, stream],
			)
		).rows as Array<{ seq: string; created_at: Date; body: string }>;
		return matchingLines(
			rows.map((row) => ({
				seq: Number(row.seq),
				at: row.created_at.toISOString(),
				text: row.body,
			})),
			query,
			Math.min(limit, MAX_MATCHES),
		);
	}

	async purge(at: Date, limit = 5_000): Promise<number> {
		const result = await this.pool.query(
			`DELETE FROM run_logs WHERE ctid IN (
			   SELECT ctid FROM run_logs WHERE expires_at<=$1 LIMIT $2)`,
			[at, limit],
		);
		return result.rowCount ?? 0;
	}
}

type MemoryRow = {
	tenantId: string;
	runId: string;
	stream: RunLogStream;
	/** Place within its own log. */
	seq: number;
	commandId: string;
	owner: string;
	text: string;
	bytes: number;
	at: Date;
	expires: Date;
};

export class InMemoryRunLogs implements RunLogs {
	private rows: MemoryRow[] = [];

	async append(input: RunLogAppend) {
		const now = input.now ?? new Date();
		const stream = input.stream ?? "activity";
		const same = this.rows.filter(
			(row) => row.tenantId === input.tenantId && row.runId === input.runId,
		);
		if (same.some((row) => row.commandId === input.commandId))
			return { duplicate: true };
		const mine = same.filter((row) => row.stream === stream);
		this.rows.push({
			tenantId: input.tenantId,
			runId: input.runId,
			stream,
			seq: Math.max(0, ...mine.map((row) => row.seq)) + 1,
			commandId: input.commandId,
			owner: input.owner,
			text: input.text,
			bytes: byteLength(input.text),
			at: now,
			expires: new Date(
				now.getTime() + input.retentionDays * 24 * 60 * 60 * 1_000,
			),
		});
		let running = 0;
		const keep = new Set<number>();
		const all = this.rows
			.filter(
				(row) =>
					row.tenantId === input.tenantId &&
					row.runId === input.runId &&
					row.stream === stream,
			)
			.sort((left, right) => right.seq - left.seq);
		for (const row of all) {
			running += row.bytes;
			if (running <= RUN_LOG_MAX_BYTES) keep.add(row.seq);
		}
		this.rows = this.rows.filter(
			(row) =>
				row.tenantId !== input.tenantId ||
				row.runId !== input.runId ||
				row.stream !== stream ||
				keep.has(row.seq),
		);
		return { duplicate: false };
	}

	private own(
		tenantId: string,
		runId: string,
		owner: string,
		stream: RunLogStream,
	) {
		return this.rows
			.filter(
				(row) =>
					row.tenantId === tenantId &&
					row.runId === runId &&
					row.owner === owner &&
					row.stream === stream,
			)
			.sort((left, right) => left.seq - right.seq);
	}

	async read(
		tenantId: string,
		runId: string,
		owner: string,
		options: {
			after?: number;
			limit?: number;
			tail?: boolean;
			stream?: RunLogStream;
		},
	): Promise<RunLogPage> {
		const limit = Math.min(Math.max(options.limit ?? 100, 1), MAX_PAGE);
		const after = options.after ?? 0;
		const all = this.own(tenantId, runId, owner, options.stream ?? "activity");
		const picked = options.tail
			? all.slice(-limit)
			: all.filter((row) => row.seq > after).slice(0, limit);
		const first = all[0]?.seq ?? 0;
		const chunks = picked.map((row) => ({
			seq: row.seq,
			at: row.at.toISOString(),
			text: row.text,
		}));
		return {
			chunks,
			next: chunks.at(-1)?.seq ?? after,
			first,
			truncated: first > 1,
		};
	}

	async search(
		tenantId: string,
		runId: string,
		owner: string,
		query: string,
		limit = 50,
		stream: RunLogStream = "activity",
	) {
		return matchingLines(
			this.own(tenantId, runId, owner, stream).map((row) => ({
				seq: row.seq,
				at: row.at.toISOString(),
				text: row.text,
			})),
			query,
			Math.min(limit, MAX_MATCHES),
		);
	}

	async purge(at: Date, limit = 5_000) {
		const gone = this.rows
			.filter((row) => row.expires.getTime() <= at.getTime())
			.slice(0, limit);
		this.rows = this.rows.filter((row) => !gone.includes(row));
		return gone.length;
	}
}
