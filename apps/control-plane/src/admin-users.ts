import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { StoreError } from "./usage-store.js";

/**
 * Who holds the admin role because an admin added their email on the admin
 * site. The control plane reads the list on every request (from a short cache),
 * so a new admin has the role from their next page load.
 */
const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

export const AdminUsersInput = z
	.object({
		emails: z
			.array(
				z
					.string()
					.trim()
					.toLowerCase()
					.max(254)
					.regex(EMAIL, "not an email address"),
			)
			.max(100),
		/** The version the admin was looking at; a newer one means someone else saved first. */
		expectedVersion: z.number().int().nonnegative().optional(),
	})
	.strict();

export type AdminUsersInputType = z.infer<typeof AdminUsersInput>;

export type AdminUsersRecord = {
	emails: string[];
	/** 0 until an admin saves for the first time. */
	version: number;
	updatedAt?: string;
	updatedBy?: string;
};

export interface AdminUsersRepository {
	get(tenantId: string): Promise<AdminUsersRecord>;
	put(
		tenantId: string,
		actorId: string,
		input: AdminUsersInputType,
	): Promise<AdminUsersRecord>;
}

/** Sorted, with each address once. */
export function normalizeEmails(emails: string[]): string[] {
	return [...new Set(emails.map((email) => email.trim().toLowerCase()))].sort();
}

function summarizeChange(before: string[], after: string[]) {
	return {
		added: after.filter((email) => !before.includes(email)).join(","),
		removed: before.filter((email) => !after.includes(email)).join(","),
		total: after.length,
	};
}

export class PostgresAdminUsers implements AdminUsersRepository {
	constructor(private readonly pool: pg.Pool) {}

	async get(tenantId: string): Promise<AdminUsersRecord> {
		const result = await this.pool.query(
			"SELECT emails,version,updated_at,updated_by FROM admin_users WHERE tenant_id=$1",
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
		input: AdminUsersInputType,
	): Promise<AdminUsersRecord> {
		const emails = normalizeEmails(input.emails);
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[tenantId],
			);
			const current = await client.query(
				"SELECT emails,version FROM admin_users WHERE tenant_id=$1 FOR UPDATE",
				[tenantId],
			);
			const before: string[] = current.rows[0]?.emails ?? [];
			const version: number = current.rows[0]?.version ?? 0;
			if (
				input.expectedVersion !== undefined &&
				input.expectedVersion !== version
			)
				throw new StoreError(409, "admin list version conflict");
			const saved = await client.query(
				`INSERT INTO admin_users(tenant_id,emails,updated_by)
				 VALUES($1,$2::text[],$3)
				 ON CONFLICT (tenant_id) DO UPDATE SET
				   emails=EXCLUDED.emails,updated_by=EXCLUDED.updated_by,
				   version=admin_users.version+1,updated_at=now()
				 RETURNING version,updated_at,updated_by`,
				[tenantId, emails, actorId],
			);
			await client.query(
				`INSERT INTO audit_events
				 (tenant_id,id,actor_id,actor_role,action,resource_type,resource_id,outcome,metadata)
				 VALUES($1,$2,$3,'admin','admin-users.updated','admin-users',$1,'success',$4)`,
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
export class InMemoryAdminUsers implements AdminUsersRepository {
	private readonly records = new Map<string, AdminUsersRecord>();
	readonly audit: Array<{ tenantId: string; actorId: string; change: object }> =
		[];

	async get(tenantId: string): Promise<AdminUsersRecord> {
		return this.records.get(tenantId) ?? { emails: [], version: 0 };
	}

	async put(
		tenantId: string,
		actorId: string,
		input: AdminUsersInputType,
	): Promise<AdminUsersRecord> {
		const before = await this.get(tenantId);
		if (
			input.expectedVersion !== undefined &&
			input.expectedVersion !== before.version
		)
			throw new StoreError(409, "admin list version conflict");
		const emails = normalizeEmails(input.emails);
		const record: AdminUsersRecord = {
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
