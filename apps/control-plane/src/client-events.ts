import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { AdminRange } from "./admin-usage.js";

/** What the app may say about a crash. Codes only: there is nowhere to put text. */
export const ClientEventInput = z
	.object({
		type: z.enum(["daemon-crash", "daemon-restart-failed", "startup-failed"]),
		appVersion: z.string().regex(/^[A-Za-z0-9_.:-]{1,40}$/),
		edition: z.enum(["business", "developer"]).optional(),
		os: z.string().regex(/^[A-Za-z0-9_.:-]{1,40}$/),
		exitCode: z.number().int().min(-1_000).max(100_000).optional(),
		signal: z
			.string()
			.regex(/^[A-Za-z0-9_]{1,20}$/)
			.optional(),
		phase: z
			.string()
			.regex(/^[A-Za-z0-9_.:-]{1,40}$/)
			.optional(),
		errorCode: z
			.string()
			.regex(/^[A-Za-z0-9_.:-]{1,64}$/)
			.optional(),
		attempt: z.number().int().min(0).max(1_000).optional(),
	})
	.strict();
export type ClientEventInput = z.infer<typeof ClientEventInput>;

export interface ClientEvents {
	record(
		tenantId: string,
		userId: string,
		event: ClientEventInput,
	): Promise<void>;
	health(tenantId: string, range: AdminRange): Promise<unknown>;
}

const num = (value: unknown): number => Number(value ?? 0);

export class PostgresClientEvents implements ClientEvents {
	constructor(private readonly pool: pg.Pool) {}

	async record(tenantId: string, userId: string, event: ClientEventInput) {
		await this.pool.query(
			"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
			[tenantId],
		);
		await this.pool.query(
			`INSERT INTO client_events
			 (tenant_id,id,user_id,type,edition,app_version,os,exit_code,signal,phase,error_code,attempt)
			 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
			[
				tenantId,
				randomUUID(),
				userId,
				event.type,
				event.edition,
				event.appVersion,
				event.os,
				event.exitCode,
				event.signal,
				event.phase,
				event.errorCode,
				event.attempt,
			],
		);
	}

	async health(tenantId: string, range: AdminRange) {
		const args = [tenantId, range.from, range.to];
		const window = "tenant_id=$1 AND occurred_at >= $2 AND occurred_at < $3";
		const [totals, daily, versions, users, signals, latest] = await Promise.all(
			[
				this.pool.query(
					`SELECT count(*)::text events, count(*) FILTER (WHERE type='daemon-crash')::text crashes,
				        count(*) FILTER (WHERE type='startup-failed')::text startup_failures,
				        count(DISTINCT user_id)::text users_affected
				   FROM client_events WHERE ${window}`,
					args,
				),
				this.pool.query(
					`SELECT to_char(date_trunc('day',occurred_at AT TIME ZONE 'UTC'),'YYYY-MM-DD') AS day, count(*)::text events
				   FROM client_events WHERE ${window} GROUP BY 1 ORDER BY 1`,
					args,
				),
				this.pool.query(
					`SELECT app_version, count(*)::text events, count(DISTINCT user_id)::text users
				   FROM client_events WHERE ${window} GROUP BY 1 ORDER BY count(*) DESC LIMIT 20`,
					args,
				),
				this.pool.query(
					`SELECT user_id, count(*)::text events, max(occurred_at) last_seen,
				        (array_agg(edition ORDER BY occurred_at DESC) FILTER (WHERE edition IS NOT NULL))[1] edition
				   FROM client_events WHERE ${window} GROUP BY 1 ORDER BY count(*) DESC LIMIT 50`,
					args,
				),
				this.pool.query(
					`SELECT coalesce(signal,'none') signal, coalesce(exit_code::text,'none') exit_code,
				        coalesce(error_code,'none') error_code, coalesce(phase,'none') phase, count(*)::text events
				   FROM client_events WHERE ${window} GROUP BY 1,2,3,4 ORDER BY count(*) DESC LIMIT 20`,
					args,
				),
				this.pool.query(
					`SELECT occurred_at, user_id, type, app_version, os, exit_code, signal, phase, error_code
				   FROM client_events WHERE ${window} ORDER BY occurred_at DESC LIMIT 25`,
					args,
				),
			],
		);
		const t = totals.rows[0] ?? {};
		return {
			range,
			totals: {
				events: num(t.events),
				crashes: num(t.crashes),
				startupFailures: num(t.startup_failures),
				usersAffected: num(t.users_affected),
			},
			daily: daily.rows.map((r) => ({ day: r.day, events: num(r.events) })),
			versions: versions.rows.map((r) => ({
				appVersion: r.app_version,
				events: num(r.events),
				users: num(r.users),
			})),
			users: users.rows.map((r) => ({
				userId: r.user_id,
				events: num(r.events),
				lastSeen: (r.last_seen as Date).toISOString(),
				edition: r.edition ?? "developer",
			})),
			causes: signals.rows.map((r) => ({
				signal: r.signal,
				exitCode: r.exit_code,
				errorCode: r.error_code,
				phase: r.phase,
				events: num(r.events),
			})),
			latest: latest.rows.map((r) => ({
				at: (r.occurred_at as Date).toISOString(),
				userId: r.user_id,
				type: r.type,
				appVersion: r.app_version,
				os: r.os,
				exitCode: r.exit_code,
				signal: r.signal,
				phase: r.phase,
				errorCode: r.error_code,
			})),
		};
	}
}
