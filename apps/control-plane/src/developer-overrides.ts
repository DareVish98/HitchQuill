import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { z } from "zod";
import { AdminUsersInput, normalizeEmails } from "./admin-users.js";
import { StoreError } from "./usage-store.js";

/**
 * People an admin made developers by hand, by email. A business user is one
 * whose Entra groups do not name them a developer; this list is the manual way
 * round that. The control plane keeps it in memory and refreshes it, so the
 * edition is worked out per request without a query.
 */
export const DeveloperOverridesInput: z.ZodType<{
	emails: string[];
	expectedVersion?: number;
}> = AdminUsersInput;

export type DeveloperOverridesInputType = z.infer<
	typeof DeveloperOverridesInput
>;

export type DeveloperOverridesRecord = {
	emails: string[];
	/** 0 until an admin saves for the first time. */
	version: number;
	updatedAt?: string;
	updatedBy?: string;
};

export interface DeveloperOverridesRepository {
	get(tenantId: string): Promise<DeveloperOverridesRecord>;
	put(
		tenantId: string,
		actorId: string,
		input: DeveloperOverridesInputType,
	): Promise<DeveloperOverridesRecord>;
}

function summarizeChange(before: string[], after: string[]) {
	return {
		added: after.filter((email) => !before.includes(email)).join(","),
		removed: before.filter((email) => !after.includes(email)).join(","),
		total: after.length,
	};
}

export class PostgresDeveloperOverrides
	implements DeveloperOverridesRepository
{
	constructor(private readonly pool: pg.Pool) {}

	async get(tenantId: string): Promise<DeveloperOverridesRecord> {
		const result = await this.pool.query(
			"SELECT emails,version,updated_at,updated_by FROM developer_overrides WHERE tenant_id=$1",
			[tenantId],
		);
		const row = result.rows[0];
		if (!row) return { emails: [], version: 0 };
		return {
			emails: row.emails,
			version: row.version,
			updatedAt: new Date(row.updated_at).toISOString(),
			updatedBy: row.updated_by,
		};
	}

	async put(
		tenantId: string,
		actorId: string,
		input: DeveloperOverridesInputType,
	): Promise<DeveloperOverridesRecord> {
		const emails = normalizeEmails(input.emails);
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[tenantId],
			);
			const current = await client.query(
				"SELECT emails,version FROM developer_overrides WHERE tenant_id=$1 FOR UPDATE",
				[tenantId],
			);
			const before: string[] = current.rows[0]?.emails ?? [];
			const version: number = current.rows[0]?.version ?? 0;
			if (
				input.expectedVersion !== undefined &&
				input.expectedVersion !== version
			)
				throw new StoreError(409, "developer list version conflict");
			const saved = await client.query(
				`INSERT INTO developer_overrides(tenant_id,emails,updated_by)
				 VALUES($1,$2::text[],$3)
				 ON CONFLICT (tenant_id) DO UPDATE SET
				   emails=EXCLUDED.emails,updated_by=EXCLUDED.updated_by,
				   version=developer_overrides.version+1,updated_at=now()
				 RETURNING version,updated_at,updated_by`,
				[tenantId, emails, actorId],
			);
			await client.query(
				`INSERT INTO audit_events
				 (tenant_id,id,actor_id,actor_role,action,resource_type,resource_id,outcome,metadata)
				 VALUES($1,$2,$3,'admin','developer-overrides.updated','developer-overrides',$1,'success',$4)`,
				[tenantId, randomUUID(), actorId, summarizeChange(before, emails)],
			);
			await client.query("COMMIT");
			const row = saved.rows[0];
			return {
				emails,
				version: row.version,
				updatedAt: new Date(row.updated_at).toISOString(),
				updatedBy: row.updated_by,
			};
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}
}

/** For tests and local runs without a database. */
export class InMemoryDeveloperOverrides
	implements DeveloperOverridesRepository
{
	private readonly records = new Map<string, DeveloperOverridesRecord>();
	readonly audit: Array<{ tenantId: string; actorId: string; change: object }> =
		[];

	async get(tenantId: string): Promise<DeveloperOverridesRecord> {
		return this.records.get(tenantId) ?? { emails: [], version: 0 };
	}

	async put(
		tenantId: string,
		actorId: string,
		input: DeveloperOverridesInputType,
	): Promise<DeveloperOverridesRecord> {
		const before = await this.get(tenantId);
		if (
			input.expectedVersion !== undefined &&
			input.expectedVersion !== before.version
		)
			throw new StoreError(409, "developer list version conflict");
		const emails = normalizeEmails(input.emails);
		const record: DeveloperOverridesRecord = {
			emails,
			version: before.version + 1,
			updatedAt: new Date().toISOString(),
			updatedBy: actorId,
		};
		this.records.set(tenantId, record);
		this.audit.push({
			tenantId,
			actorId,
			change: summarizeChange(before.emails, emails),
		});
		return record;
	}
}
