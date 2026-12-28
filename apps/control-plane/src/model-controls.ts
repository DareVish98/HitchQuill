import { randomUUID } from "node:crypto";
import {
	DISABLEABLE_GROUPS,
	MODEL_GROUPS,
	type ModelControls,
	modelGroupOf,
	normalizeModelControls,
} from "@hitchquill/core/model-controls";
import type pg from "pg";
import { z } from "zod";
import { canonicalModelSql, StoreError } from "./usage-store.js";

/**
 * Which models an organisation's people may use, switched off by an admin.
 * Stored per tenant as a deny list; the daemon on each person's computer reads
 * it (`GET /v1/model-controls`) and hides and refuses what is switched off.
 */
export const ModelControlsInput = z
	.object({
		disabledGroups: z
			.array(
				z.string().refine((group) => DISABLEABLE_GROUPS.includes(group), {
					message: "unknown model group",
				}),
			)
			.max(32),
		disabledModels: z.array(z.string().trim().min(1).max(200)).max(500),
		/** The version the admin was looking at; a newer one means someone else saved first. */
		expectedVersion: z.number().int().nonnegative().optional(),
	})
	.strict();

export type ModelControlsInputType = z.infer<typeof ModelControlsInput>;

export type ModelControlsRecord = ModelControls & {
	/** 0 until an admin saves for the first time. */
	version: number;
	updatedAt?: string;
	updatedBy?: string;
};

/** A model the organisation's people have used, for the admin's list. */
export type CatalogModel = {
	/** One spelling per model, however the provider names it. */
	model: string;
	group: string;
	calls: number;
	lastUsedAt?: string;
};

export interface ModelControlsRepository {
	get(tenantId: string): Promise<ModelControlsRecord>;
	put(
		tenantId: string,
		actorId: string,
		input: ModelControlsInputType,
	): Promise<ModelControlsRecord>;
	/** Models seen in the last 90 days of usage, most used first. */
	catalog(tenantId: string): Promise<CatalogModel[]>;
}

/** What the admin screen needs to show the groups without knowing them. */
export function modelGroupsForAdmin() {
	return [
		...MODEL_GROUPS.map(({ key, label, description, openSource }) => ({
			key,
			label,
			description,
			openSource,
		})),
		{
			key: "open-source",
			label: "All open-source",
			description: "Every open-weights family above, switched off together",
			openSource: false,
			umbrella: true,
		},
	];
}

function summarizeChange(
	before: ModelControls,
	after: ModelControls,
): Record<string, string | number> {
	const added = (a: string[], b: string[]) => b.filter((x) => !a.includes(x));
	return {
		groupsOff: after.disabledGroups.length,
		modelsOff: after.disabledModels.length,
		groupsTurnedOff: added(before.disabledGroups, after.disabledGroups)
			.join(",")
			.slice(0, 300),
		groupsTurnedOn: added(after.disabledGroups, before.disabledGroups)
			.join(",")
			.slice(0, 300),
		modelsTurnedOff: added(before.disabledModels, after.disabledModels)
			.join(",")
			.slice(0, 300),
		modelsTurnedOn: added(after.disabledModels, before.disabledModels)
			.join(",")
			.slice(0, 300),
	};
}

export class PostgresModelControls implements ModelControlsRepository {
	constructor(private readonly pool: pg.Pool) {}

	async get(tenantId: string): Promise<ModelControlsRecord> {
		const result = await this.pool.query(
			`SELECT disabled_groups,disabled_models,version,updated_at,updated_by
			 FROM model_controls WHERE tenant_id=$1`,
			[tenantId],
		);
		const row = result.rows[0];
		if (!row) return { disabledGroups: [], disabledModels: [], version: 0 };
		return {
			disabledGroups: row.disabled_groups,
			disabledModels: row.disabled_models,
			version: row.version,
			updatedAt: new Date(row.updated_at).toISOString(),
			updatedBy: row.updated_by,
		};
	}

	async put(
		tenantId: string,
		actorId: string,
		input: ModelControlsInputType,
	): Promise<ModelControlsRecord> {
		const next = normalizeModelControls(input);
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[tenantId],
			);
			const current = await client.query(
				`SELECT disabled_groups,disabled_models,version FROM model_controls
				 WHERE tenant_id=$1 FOR UPDATE`,
				[tenantId],
			);
			const before: ModelControls = current.rows[0]
				? {
						disabledGroups: current.rows[0].disabled_groups,
						disabledModels: current.rows[0].disabled_models,
					}
				: { disabledGroups: [], disabledModels: [] };
			const version: number = current.rows[0]?.version ?? 0;
			if (
				input.expectedVersion !== undefined &&
				input.expectedVersion !== version
			)
				throw new StoreError(409, "model controls version conflict");
			const saved = await client.query(
				`INSERT INTO model_controls(tenant_id,disabled_groups,disabled_models,updated_by)
				 VALUES($1,$2::text[],$3::text[],$4)
				 ON CONFLICT (tenant_id) DO UPDATE SET
				   disabled_groups=EXCLUDED.disabled_groups,
				   disabled_models=EXCLUDED.disabled_models,
				   updated_by=EXCLUDED.updated_by,
				   version=model_controls.version+1,updated_at=now()
				 RETURNING version,updated_at,updated_by`,
				[tenantId, next.disabledGroups, next.disabledModels, actorId],
			);
			await client.query(
				`INSERT INTO audit_events
				 (tenant_id,id,actor_id,actor_role,action,resource_type,resource_id,outcome,metadata)
				 VALUES($1,$2,$3,'admin','model-controls.updated','model-controls',$1,'success',$4)`,
				[tenantId, randomUUID(), actorId, summarizeChange(before, next)],
			);
			await client.query("COMMIT");
			const row = saved.rows[0];
			return {
				...next,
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

	async catalog(tenantId: string): Promise<CatalogModel[]> {
		const result = await this.pool.query(
			`SELECT ${canonicalModelSql("model_id")} AS model,
			        count(*)::int AS calls, max(occurred_at) AS last_used
			 FROM usage_events
			 WHERE tenant_id=$1 AND occurred_at > now() - interval '90 days'
			   AND feature_kind IS NULL
			   AND model_id IS NOT NULL AND model_id NOT IN ('', 'unknown')
			 GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 500`,
			[tenantId],
		);
		return result.rows.map((row) => ({
			model: row.model as string,
			group: modelGroupOf(row.model as string),
			calls: row.calls as number,
			lastUsedAt: new Date(row.last_used).toISOString(),
		}));
	}
}

/** For tests and local runs without a database. */
export class InMemoryModelControls implements ModelControlsRepository {
	private readonly records = new Map<string, ModelControlsRecord>();
	readonly audit: Array<{ tenantId: string; actorId: string; change: object }> =
		[];
	constructor(
		private readonly seenModels: CatalogModel[] = [],
		private readonly now: () => Date = () => new Date(),
	) {}

	async get(tenantId: string): Promise<ModelControlsRecord> {
		return (
			this.records.get(tenantId) ?? {
				disabledGroups: [],
				disabledModels: [],
				version: 0,
			}
		);
	}

	async put(
		tenantId: string,
		actorId: string,
		input: ModelControlsInputType,
	): Promise<ModelControlsRecord> {
		const before = await this.get(tenantId);
		if (
			input.expectedVersion !== undefined &&
			input.expectedVersion !== before.version
		)
			throw new StoreError(409, "model controls version conflict");
		const next = normalizeModelControls(input);
		const record: ModelControlsRecord = {
			...next,
			version: before.version + 1,
			updatedAt: this.now().toISOString(),
			updatedBy: actorId,
		};
		this.records.set(tenantId, record);
		this.audit.push({
			tenantId,
			actorId,
			change: summarizeChange(before, next),
		});
		return record;
	}

	async catalog(): Promise<CatalogModel[]> {
		return this.seenModels;
	}
}
