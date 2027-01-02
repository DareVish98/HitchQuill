import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	callCostMicros,
	LONG_CONTEXT_INPUT_TOKENS,
	ratesForCall,
	toMicroRates,
} from "@hitchquill/core/pricing";
import pg from "pg";
import {
	type PriceAdmin,
	type PriceInput,
	type PriceRow,
	priceMicros,
	samePrice,
} from "./price-admin.js";
import {
	currentLevel,
	DEFAULT_SHARED_LIMITS,
	decideRequest,
	defaultEditionLimits,
	EDITIONS,
	type Edition,
	type EditionLimits,
	editionLimitsFromRow,
	offeredAmounts,
	percentUsed,
	type SharedLimits,
	serializeEditionLimits,
	type UsageLimitsInput,
	type UsageRequestInput,
	warningLevels,
} from "./usage-limits.js";

const { Pool } = pg;

type Db = pg.Pool | pg.PoolClient;

export type UsageEventInput = {
	idempotencyKey: string;
	occurredAt: string;
	userId: string;
	teamId?: string;
	projectId?: string;
	chatId?: string;
	sessionId?: string;
	runId: string;
	subagentId?: string;
	toolId?: string;
	modelId: string;
	providerId: string;
	providerRequestId?: string;
	traceId?: string;
	databricksTraceId?: string;
	source: "agent" | "provider" | "databricks" | "reconciliation";
	localModel: boolean;
	estimatedInputTokens: number;
	estimatedOutputTokens: number;
	actualInputTokens?: number;
	actualOutputTokens?: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** Part of cacheWriteTokens written with the 1-hour TTL (billed above the 5-minute rate). */
	cacheWrite1hTokens?: number;
	/** The tier the call ran at (standard, priority, flex...), when the provider said. */
	serviceTier?: string;
	/** What the app itself priced the call at, in millionths of a dollar. */
	reportedCostMicros?: number;
	/** "table" when the app's figure came from the Databricks rate card, "list"
	 * when it fell back to public list rates. */
	reportedCostBasis?: "table" | "list";
	latencyMs?: number;
	edition?: "business" | "developer";
	taskCategory?: string;
	autoRouted?: boolean;
	escalated?: boolean;
	failed?: boolean;
	featureKind?: "tool" | "mcp" | "skill";
	/** The cloud run this call was made in. Set by the server from the run's
	 * worker, never taken from a client's report. */
	cloudRunId?: string;
};

export type GuardrailInput = {
	idempotencyKey: string;
	runId: string;
	userId: string;
	teamId?: string;
	projectId?: string;
	providerId: string;
	modelId: string;
	localModel: boolean;
	estimatedInputTokens: number;
	estimatedOutputTokens: number;
	/** Part of the input expected to be read from the prompt cache, which is
	 * billed at the cache rate. Without it the whole prompt is priced as new. */
	estimatedCachedInputTokens?: number;
	reservationSeconds: number;
};

/** What a model request really used, to replace the estimate it reserved. */
export type ReservationSettlement = {
	/** The key the reservation was made under (the preflight request's). */
	idempotencyKey: string;
	providerId: string;
	modelId: string;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	cacheWriteTokens: number;
	cacheWrite1hTokens?: number;
	serviceTier?: string;
	/** What the app priced the call at, from the Databricks rate card. */
	reportedCostMicros?: number;
	reportedCostBasis?: "table" | "list";
};

/**
 * A settled reservation stands for real spend that has not been reported yet,
 * so it is kept this long. A run's usage is reported when it ends, and a run
 * can last hours; letting the hold lapse after the original ten minutes would
 * drop real spend out of the total in the middle of the run.
 */
export const SETTLED_RESERVATION_HOLD_SECONDS = 3 * 60 * 60;

export type HarnessUsageReconciliationInput = {
	idempotencyKey: string;
	reservationId: string;
	runId: string;
	userId: string;
	sessionId?: string;
	harnessId: string;
	harnessVersion: string;
	modelId: string;
	traceId: string;
	evidenceDigest: string;
	reportedInputTokens: number;
	reportedOutputTokens: number;
	actualInputTokens: number;
	actualOutputTokens: number;
	providerRequestId?: string;
};

export type BudgetBumpInput = {
	idempotencyKey: string;
	scopeType:
		| "organization"
		| "user"
		| "team"
		| "project"
		| "provider"
		| "model";
	scopeId: string;
	amountMicros: string;
	currency: string;
	periodType: "daily" | "monthly" | "custom";
	reason: string;
	permanent: boolean;
	effectiveAt?: string;
	expiresAt?: string;
};
export type BudgetBumpPolicyDecision = {
	requiredStages: number;
	autoApproval?: {
		ruleId: string;
		ruleVersion: number;
		rationale: string;
		serviceIdentity: string;
	};
};
export type BudgetPolicyInput = {
	id?: string;
	scopeType:
		| "organization"
		| "user"
		| "team"
		| "project"
		| "provider"
		| "model";
	scopeId: string;
	periodType: "daily" | "monthly" | "custom";
	timezone: string;
	periodStart?: string;
	periodEnd?: string;
	softLimitMicros?: string;
	hardLimitMicros?: string;
	perRunLimitMicros?: string;
	requestsPerMinute?: number;
	maxConcurrency?: number;
	approvedModels: string[];
	blockLocalModels: boolean;
	enabled: boolean;
	expectedVersion?: number;
};

const dollarsText = (micros: bigint | string): string => {
	const value = BigInt(micros);
	const whole = value / 1_000_000n;
	const cents = (value % 1_000_000n) / 10_000n;
	return `$${whole.toLocaleString("en-US")}${cents === 0n ? "" : `.${cents.toString().padStart(2, "0")}`}`;
};

/**
 * What approvers are told when a request is waiting: the facts they decide on,
 * and a `text` line a chat webhook can show as it is. `HITCHQUILL_ADMIN_URL` (the
 * admin site's address) adds a link to the queue.
 */
export function approverNotice(input: {
	requestId: string;
	userId: string;
	edition: string;
	amountMicros: string | bigint;
	limitMicros: string | bigint;
	newLimitMicros: string | bigint;
	usedMicros: string | bigint;
	reason: string;
}): Record<string, unknown> {
	const limit = BigInt(input.limitMicros);
	const used = BigInt(input.usedMicros);
	const usedPercent = limit > 0n ? Number((used * 100n) / limit) : 0;
	const base = process.env.HITCHQUILL_ADMIN_URL?.replace(/\/+$/, "");
	const link = base ? `${base}/admin/budgets` : undefined;
	const reason = input.reason.trim().slice(0, 300);
	return {
		requestId: input.requestId,
		actorId: input.userId,
		action: "request",
		edition: input.edition,
		amountMicros: String(input.amountMicros),
		limitMicros: String(input.limitMicros),
		newLimitMicros: String(input.newLimitMicros),
		usedMicros: String(input.usedMicros),
		usedPercent,
		reason,
		...(link ? { link } : {}),
		text:
			`${input.userId} (${input.edition}) asks for ${dollarsText(input.amountMicros)} more usage: ` +
			`${dollarsText(input.limitMicros)} limit, ${usedPercent}% used, would become ${dollarsText(input.newLimitMicros)}.` +
			(reason ? ` "${reason}"` : "") +
			(link ? ` ${link}` : ""),
	};
}

export class UsageStore implements PriceAdmin {
	readonly pool: pg.Pool;
	private readonly ownsPool: boolean;

	constructor(connection: string | pg.Pool) {
		this.ownsPool = typeof connection === "string";
		this.pool =
			typeof connection === "string"
				? new Pool({
						connectionString: connection,
						max: Number(process.env.HITCHQUILL_DATABASE_POOL_SIZE ?? 10),
						connectionTimeoutMillis: Number(
							process.env.HITCHQUILL_DATABASE_CONNECT_TIMEOUT_MS ?? 5_000,
						),
						idleTimeoutMillis: Number(
							process.env.HITCHQUILL_DATABASE_IDLE_TIMEOUT_MS ?? 30_000,
						),
						ssl:
							process.env.HITCHQUILL_DATABASE_SSL === "disable"
								? false
								: { rejectUnauthorized: true },
						application_name: "hitchquill-control-plane",
					})
				: connection;
	}

	async close(): Promise<void> {
		if (this.ownsPool) await this.pool.end();
	}

	async recordAudit(input: {
		tenantId: string;
		actorId: string;
		actorRole: string;
		action: string;
		resourceType: string;
		resourceId: string;
		outcome: string;
		correlationId?: string;
		metadata?: Record<string, string | number | boolean>;
	}): Promise<void> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, input.tenantId);
			await client.query(
				`INSERT INTO audit_events
				 (tenant_id,id,actor_id,actor_role,action,resource_type,resource_id,
				  outcome,correlation_id,metadata)
				 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
				[
					input.tenantId,
					randomUUID(),
					input.actorId,
					input.actorRole,
					input.action,
					input.resourceType,
					input.resourceId,
					input.outcome,
					input.correlationId,
					input.metadata ?? {},
				],
			);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async migrate(): Promise<void> {
		const directory =
			process.env.HITCHQUILL_MIGRATIONS_DIR ??
			join(dirname(fileURLToPath(import.meta.url)), "../migrations");
		const client = await this.pool.connect();
		try {
			await client.query(
				"SELECT pg_advisory_lock(hashtext('hitchquill-control-plane-migrations'))",
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS schema_migrations (
				   version text PRIMARY KEY,
				   applied_at timestamptz NOT NULL DEFAULT now()
				 )`,
			);
			const applied = new Set(
				(
					await client.query<{ version: string }>(
						"SELECT version FROM schema_migrations",
					)
				).rows.map((row) => row.version),
			);
			const files = (await readdir(directory))
				.filter((name) => /^\d+.*\.sql$/.test(name))
				.sort();
			for (const file of files) {
				if (applied.has(file)) continue;
				await client.query(await readFile(join(directory, file), "utf8"));
				await client.query(
					"INSERT INTO schema_migrations(version) VALUES($1) ON CONFLICT DO NOTHING",
					[file],
				);
			}
		} finally {
			await client
				.query(
					"SELECT pg_advisory_unlock(hashtext('hitchquill-control-plane-migrations'))",
				)
				.catch(() => undefined);
			client.release();
		}
	}

	async reconcileMaintenance(): Promise<{
		expiredReservations: number;
		expiredBumps: number;
		deletedUsage: number;
		deletedAudit: number;
	}> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const reservations = await client.query(
				`UPDATE budget_reservations SET status='expired'
				  WHERE status='active' AND expires_at<=now()`,
			);
			const bumps = await client.query<{
				tenant_id: string;
				id: string;
				current_stage: number;
			}>(
				`UPDATE budget_bump_requests SET status='expired',version=version+1,updated_at=now()
				  WHERE status='pending' AND expires_at IS NOT NULL AND expires_at<=now()
				  RETURNING tenant_id,id,current_stage`,
			);
			for (const bump of bumps.rows) {
				await client.query(
					`INSERT INTO budget_bump_actions
					 (tenant_id,id,request_id,actor_id,actor_role,action,stage,comment,metadata)
					 VALUES($1,$2,$3,'service:budget-maintenance','service','expire',$4,
					        'Request expiry reached',$5)`,
					[
						bump.tenant_id,
						randomUUID(),
						bump.id,
						bump.current_stage,
						{ rationale: "request-expiry-reached" },
					],
				);
			}
			await client.query("COMMIT");
			const deletedUsage = await deleteExpiredUsage(client);
			return {
				expiredReservations: reservations.rowCount ?? 0,
				expiredBumps: bumps.rowCount ?? 0,
				deletedUsage,
				// Audit rows are WORM. Destruction must happen through an externally
				// governed archive/partition lifecycle, not the online application role.
				deletedAudit: 0,
			};
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	/**
	 * Which of a person's usage events the server does not have (or has with
	 * fewer tokens than the app does). The app uses it to resend only what was
	 * lost, for example while it was offline or signed out.
	 */
	async reconcile(
		tenantId: string,
		userId: string,
		items: Array<{
			key: string;
			inputTokens: number;
			outputTokens: number;
			cacheWrite1hTokens?: number;
			reportedCostMicros?: number;
			latencyMs?: number;
		}>,
	): Promise<{ missing: string[]; mismatched: string[] }> {
		if (items.length === 0) return { missing: [], mismatched: [] };
		const stored = new Map(
			(
				await this.pool.query<{
					idempotency_key: string;
					input_tokens: string;
					output_tokens: string;
					cache_write_1h_tokens: string;
					reported_cost_micros: string | null;
					latency_ms: number | null;
				}>(
					`SELECT idempotency_key,
					        COALESCE(actual_input_tokens,0)::text input_tokens,
					        COALESCE(actual_output_tokens,0)::text output_tokens,
					        COALESCE(cache_write_1h_tokens,0)::text cache_write_1h_tokens,
					        reported_cost_micros::text reported_cost_micros,
					        latency_ms
					   FROM usage_events
					  WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key = ANY($3::text[])`,
					[tenantId, userId, items.map((item) => item.key)],
				)
			).rows.map((row) => [row.idempotency_key, row]),
		);
		const missing: string[] = [];
		const mismatched: string[] = [];
		for (const item of items) {
			const row = stored.get(item.key);
			if (!row) missing.push(item.key);
			else if (
				Number(row.input_tokens) < item.inputTokens ||
				Number(row.output_tokens) < item.outputTokens ||
				// Calls stored before 1-hour cache writes were counted are sent
				// again so the server prices them the way the app does.
				Number(row.cache_write_1h_tokens) < (item.cacheWrite1hTokens ?? 0) ||
				// Events stored before the app's own price was kept next to the
				// server's are sent once more, so the two can be compared.
				(row.reported_cost_micros === null &&
					item.reportedCostMicros !== undefined) ||
				// The app knows how long it took and the server was never told.
				(row.latency_ms === null && item.latencyMs !== undefined)
			)
				mismatched.push(item.key);
		}
		return { missing, mismatched };
	}

	/**
	 * The coarse first step of reconciliation: the app sends one small summary
	 * per day (or month) and gets back only the buckets where the server has
	 * less than the app does. In the usual case that is none, so a day's check
	 * is one cheap request.
	 */
	async reconcileBuckets(
		tenantId: string,
		userId: string,
		unit: "day" | "month",
		buckets: Array<{
			bucket: string;
			events: number;
			inputTokens: number;
			outputTokens: number;
		}>,
	): Promise<string[]> {
		if (buckets.length === 0) return [];
		const earliest = buckets.map((item) => item.bucket).sort()[0] as string;
		const from = new Date(
			unit === "day"
				? `${earliest}T00:00:00.000Z`
				: `${earliest}-01T00:00:00.000Z`,
		);
		if (Number.isNaN(from.getTime())) throw new StoreError(400, "bad bucket");
		const format = unit === "day" ? "YYYY-MM-DD" : "YYYY-MM";
		const rows = (
			await this.pool.query<{
				bucket: string;
				events: string;
				input_tokens: string;
				output_tokens: string;
			}>(
				`SELECT to_char(date_trunc('${unit}',occurred_at AT TIME ZONE 'UTC'),'${format}') bucket,
				        count(*)::text events,
				        COALESCE(sum(actual_input_tokens),0)::text input_tokens,
				        COALESCE(sum(actual_output_tokens),0)::text output_tokens
				   FROM usage_events
				  WHERE tenant_id=$1 AND user_id=$2 AND occurred_at >= $3
				    AND feature_kind IS NULL
				  GROUP BY 1`,
				[tenantId, userId, from.toISOString()],
			)
		).rows;
		const server = new Map(rows.map((row) => [row.bucket, row]));
		return buckets
			.filter((item) => {
				const row = server.get(item.bucket);
				return (
					!row ||
					Number(row.events) < item.events ||
					Number(row.input_tokens) < item.inputTokens ||
					Number(row.output_tokens) < item.outputTokens
				);
			})
			.map((item) => item.bucket);
	}

	async ingest(tenantId: string, input: UsageEventInput): Promise<object> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			const inputTokens = input.actualInputTokens ?? input.estimatedInputTokens;
			const outputTokens =
				input.actualOutputTokens ?? input.estimatedOutputTokens;
			const serviceTier = normalizedTier(input.serviceTier);
			const price = input.localModel
				? undefined
				: await findPrice(
						client,
						tenantId,
						input.providerId,
						input.modelId,
						input.occurredAt,
						inputTokens,
						serviceTier,
					);
			const priced = input.localModel
				? { cost: 0n, own: 0n }
				: priceEvent(
						price,
						input.modelId,
						{
							inputTokens,
							outputTokens,
							cacheRead: input.cacheReadTokens,
							cacheWrite: input.cacheWriteTokens,
							cacheWrite1h: input.cacheWrite1hTokens ?? 0,
							serviceTier,
						},
						{
							micros: input.reportedCostMicros,
							basis: input.reportedCostBasis,
						},
					);
			const costMicros = priced.cost;
			const id = randomUUID();
			const result = await client.query(
				`INSERT INTO usage_events (
				 tenant_id,id,idempotency_key,occurred_at,user_id,team_id,project_id,chat_id,
				 session_id,run_id,subagent_id,tool_id,model_id,provider_id,provider_request_id,
				 trace_id,databricks_trace_id,source,local_model,estimated_input_tokens,
				 estimated_output_tokens,actual_input_tokens,actual_output_tokens,cache_read_tokens,
				 cache_write_tokens,latency_ms,price_snapshot_id,cost_micros,reconciliation_state,
				 edition,task_category,auto_routed,escalated,failed,feature_kind,cache_write_1h_tokens,
				 service_tier,reported_cost_micros,reported_cost_basis,server_cost_micros,cloud_run_id)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
				 $20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41)
				 ON CONFLICT (tenant_id,user_id,idempotency_key) DO UPDATE SET
				   actual_input_tokens = COALESCE(EXCLUDED.actual_input_tokens, usage_events.actual_input_tokens),
				   actual_output_tokens = COALESCE(EXCLUDED.actual_output_tokens, usage_events.actual_output_tokens),
				   cache_read_tokens = GREATEST(EXCLUDED.cache_read_tokens, usage_events.cache_read_tokens),
				   cache_write_tokens = GREATEST(EXCLUDED.cache_write_tokens, usage_events.cache_write_tokens),
				   cache_write_1h_tokens = GREATEST(EXCLUDED.cache_write_1h_tokens, usage_events.cache_write_1h_tokens),
				   service_tier = COALESCE(EXCLUDED.service_tier, usage_events.service_tier),
				   reported_cost_micros = COALESCE(EXCLUDED.reported_cost_micros, usage_events.reported_cost_micros),
				   reported_cost_basis = COALESCE(EXCLUDED.reported_cost_basis, usage_events.reported_cost_basis),
				   latency_ms = COALESCE(EXCLUDED.latency_ms, usage_events.latency_ms),
				   price_snapshot_id = COALESCE(EXCLUDED.price_snapshot_id, usage_events.price_snapshot_id),
				   cost_micros = GREATEST(EXCLUDED.cost_micros, usage_events.cost_micros),
				   reconciliation_state = CASE
				     WHEN EXCLUDED.actual_input_tokens IS NOT NULL OR EXCLUDED.actual_output_tokens IS NOT NULL
				     THEN 'reconciled' ELSE usage_events.reconciliation_state END,
				   updated_at = now()
				 RETURNING id,idempotency_key,cost_micros,reconciliation_state,
				           (xmax = 0) AS created`,
				[
					tenantId,
					id,
					input.idempotencyKey,
					input.occurredAt,
					input.userId,
					input.teamId,
					input.projectId,
					input.chatId,
					input.sessionId,
					input.runId,
					input.subagentId,
					input.toolId,
					input.modelId,
					input.providerId,
					input.providerRequestId,
					input.traceId,
					input.databricksTraceId,
					input.source,
					input.localModel,
					input.estimatedInputTokens,
					input.estimatedOutputTokens,
					input.actualInputTokens,
					input.actualOutputTokens,
					input.cacheReadTokens,
					input.cacheWriteTokens,
					input.latencyMs,
					price?.id,
					costMicros.toString(),
					input.actualInputTokens !== undefined ||
					input.actualOutputTokens !== undefined
						? "actual"
						: "estimated",
					input.edition,
					input.taskCategory,
					input.autoRouted ?? false,
					input.escalated ?? false,
					input.failed ?? false,
					input.featureKind,
					Math.min(input.cacheWrite1hTokens ?? 0, input.cacheWriteTokens),
					input.serviceTier ? serviceTier : null,
					input.reportedCostMicros ?? null,
					input.reportedCostMicros === undefined
						? null
						: (input.reportedCostBasis ?? "table"),
					priced.own.toString(),
					input.cloudRunId ?? null,
				],
			);
			// A call seen before keeps the larger token counts of the two reports,
			// so its cost is worked out again from what is now stored: the same
			// call always costs the same, however many times or in what order it
			// was reported, and a better report can lower a figure as well as
			// raise it.
			if (!result.rows[0].created && !input.localModel)
				await this.repriceStored(client, tenantId, result.rows[0]);
			await client.query(
				`UPDATE budget_reservations SET status = 'consumed'
				  WHERE tenant_id = $1 AND run_id = $2 AND user_id = $3 AND status = 'active'`,
				[tenantId, input.runId, input.userId],
			);
			await client.query("COMMIT");
			return serializeNumerics(result.rows[0]);
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	/** Prices a stored event again from its stored fields, and updates `row`
	 * (the upsert's answer) to match. */
	private async repriceStored(
		client: pg.PoolClient,
		tenantId: string,
		row: { id: string; cost_micros?: unknown },
	): Promise<void> {
		const stored = (
			await client.query<{
				provider_id: string;
				model_id: string;
				occurred_at: Date;
				input_tokens: string;
				output_tokens: string;
				cache_read_tokens: string;
				cache_write_tokens: string;
				cache_write_1h_tokens: string;
				service_tier: string | null;
				reported_cost_micros: string | null;
				reported_cost_basis: string | null;
			}>(
				`SELECT provider_id,model_id,occurred_at,
				        COALESCE(actual_input_tokens,estimated_input_tokens,0)::text input_tokens,
				        COALESCE(actual_output_tokens,estimated_output_tokens,0)::text output_tokens,
				        cache_read_tokens::text,cache_write_tokens::text,
				        cache_write_1h_tokens::text,service_tier,
				        reported_cost_micros::text,reported_cost_basis
				   FROM usage_events WHERE tenant_id=$1 AND id=$2`,
				[tenantId, row.id],
			)
		).rows[0];
		if (!stored) return;
		const tier = normalizedTier(stored.service_tier ?? undefined);
		const tokens = {
			inputTokens: Number(stored.input_tokens),
			outputTokens: Number(stored.output_tokens),
			cacheRead: Number(stored.cache_read_tokens),
			cacheWrite: Number(stored.cache_write_tokens),
			cacheWrite1h: Number(stored.cache_write_1h_tokens),
			serviceTier: tier,
		};
		const price = await findPrice(
			client,
			tenantId,
			stored.provider_id,
			stored.model_id,
			stored.occurred_at.toISOString(),
			tokens.inputTokens,
			tier,
		);
		const { cost, own } = priceEvent(price, stored.model_id, tokens, {
			micros:
				stored.reported_cost_micros === null
					? undefined
					: Number(stored.reported_cost_micros),
			basis:
				(stored.reported_cost_basis as "table" | "list" | null) ?? undefined,
		});
		await client.query(
			`UPDATE usage_events SET cost_micros=$3, server_cost_micros=$5,
			        price_snapshot_id=$4, updated_at=now()
			  WHERE tenant_id=$1 AND id=$2`,
			[tenantId, row.id, cost.toString(), price?.id ?? null, own.toString()],
		);
		row.cost_micros = cost.toString();
	}

	/**
	 * `context.edition` is the caller's own edition (from their Azure group).
	 * With it, a person with no monthly limit of their own gets the edition's
	 * starting limit, and a switched-off edition has no hard or soft cap at all.
	 * Without it (an operator acting for someone else, older callers) the
	 * policies in the database are all that apply.
	 */
	async preflight(
		tenantId: string,
		input: GuardrailInput,
		context: { edition?: Edition } = {},
	): Promise<object> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
				`${tenantId}:${input.userId}:${input.teamId ?? ""}:${input.projectId ?? ""}`,
			]);
			await client.query(
				`UPDATE budget_reservations SET status = 'expired'
				  WHERE tenant_id = $1 AND status = 'active' AND expires_at <= now()`,
				[tenantId],
			);
			const duplicate = (
				await client.query(
					`SELECT id,reserved_micros,status FROM budget_reservations
					  WHERE tenant_id=$1 AND user_id=$3 AND idempotency_key=$2`,
					[tenantId, input.idempotencyKey, input.userId],
				)
			).rows[0];
			if (duplicate) {
				await client.query("COMMIT");
				return { allowed: true, duplicate: true, reservation: duplicate };
			}
			const policies = (
				await client.query(
					`SELECT * FROM budget_policies
					  WHERE tenant_id=$1 AND enabled
					    AND ((scope_type='organization' AND scope_id=$1)
					      OR (scope_type='user' AND scope_id=$2)
					      OR (scope_type='team' AND scope_id=$3)
					      OR (scope_type='project' AND scope_id=$4)
					      OR (scope_type='provider' AND scope_id=$5)
					      OR (scope_type='model' AND scope_id=$6))
					  ORDER BY hard_limit_micros NULLS LAST`,
					[
						tenantId,
						input.userId,
						input.teamId ?? "",
						input.projectId ?? "",
						input.providerId,
						input.modelId,
					],
				)
			).rows;
			let limitsOff = false;
			if (context.edition) {
				const edition = await this.loadEditionLimits(
					client,
					tenantId,
					context.edition,
				);
				if (!edition.enabled) limitsOff = true;
				else if (
					!policies.some(
						(policy) =>
							policy.scope_type === "user" &&
							policy.scope_id === input.userId &&
							policy.period_type === "monthly" &&
							policy.hard_limit_micros,
					)
				)
					policies.push({
						scope_type: "user",
						scope_id: input.userId,
						period_type: "monthly",
						timezone: edition.timezone,
						period_start: null,
						period_end: null,
						soft_limit_micros: null,
						hard_limit_micros: edition.startingLimitMicros.toString(),
						per_run_limit_micros: null,
						requests_per_minute: null,
						max_concurrency: null,
						approved_models: [],
						block_local_models: false,
					});
			}
			// The lock above is per person, but a team, project, organization,
			// provider or model limit is shared by many people, whose checks would
			// otherwise run side by side and each see room that the other is about
			// to use. Lock each shared scope too, always user lock first and scopes
			// in sorted order, so two requests can never wait on each other.
			const sharedScopes = [
				...new Set(
					policies
						.filter((policy) => policy.scope_type !== "user")
						.map(
							(policy) =>
								`${tenantId}:scope:${policy.scope_type}:${policy.scope_id}`,
						),
				),
			].sort();
			for (const key of sharedScopes)
				await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
			if (
				!input.localModel &&
				policies.some(
					(policy) =>
						policy.approved_models.length > 0 &&
						!policy.approved_models.includes(input.modelId),
				)
			) {
				await client.query("ROLLBACK");
				return { allowed: false, reason: "model_not_approved" };
			}
			if (
				input.localModel &&
				!policies.some((policy) => policy.block_local_models)
			) {
				await client.query("COMMIT");
				return {
					allowed: true,
					localModel: true,
					reservedMicros: "0",
					warnings: [],
				};
			}
			// With an edition (the app asking for its own person), a model with no
			// price is allowed and reserves nothing, because there is no way to count
			// it against a limit: refusing would make every newly released model
			// unusable until someone adds a price. Without one (older callers) an
			// unpriced model is still refused, as before.
			const estimate = await this.estimateCost(
				client,
				tenantId,
				input.providerId,
				input.modelId,
				input.estimatedInputTokens,
				input.estimatedOutputTokens,
				Math.min(
					input.estimatedCachedInputTokens ?? 0,
					input.estimatedInputTokens,
				),
				Boolean(context.edition),
			);
			const estimated = estimate.micros;
			const warnings: string[] = [];
			for (const policy of policies) {
				if (
					policy.per_run_limit_micros &&
					estimated > BigInt(policy.per_run_limit_micros)
				) {
					await client.query("ROLLBACK");
					return { allowed: false, reason: "per_run_cap" };
				}
				const bounds = periodBoundsSql(policy);
				const spent = BigInt(
					(
						await client.query<{ total: string }>(
							`SELECT COALESCE(sum(cost_micros),0)::text AS total
							   FROM usage_events WHERE tenant_id=$1
							    AND occurred_at >= $2 AND occurred_at < $3
							    AND ${scopePredicate(policy.scope_type, 4)}`,
							[tenantId, bounds.start, bounds.end, policy.scope_id],
						)
					).rows[0]?.total ?? "0",
				);
				const active = BigInt(
					(
						await client.query<{ total: string }>(
							`SELECT COALESCE(sum(reserved_micros),0)::text AS total
							   FROM budget_reservations WHERE tenant_id=$1 AND status='active'
							    AND ${reservationScopePredicate(policy.scope_type, 2)}`,
							[tenantId, policy.scope_id],
						)
					).rows[0]?.total ?? "0",
				);
				const projected = spent + active + estimated;
				const approvedBump = BigInt(
					(
						await client.query<{ total: string }>(
							`SELECT COALESCE(sum(amount_micros),0)::text AS total
							   FROM budget_bump_requests
							  WHERE tenant_id=$1 AND status='approved'
							    AND scope_type=$2 AND scope_id=$3 AND period_type=$4
							    AND (effective_at IS NULL OR effective_at<=now())
							    AND (expires_at IS NULL OR expires_at>now())`,
							[
								tenantId,
								policy.scope_type,
								policy.scope_id,
								policy.period_type,
							],
						)
					).rows[0]?.total ?? "0",
				);
				const hard =
					!limitsOff && policy.hard_limit_micros
						? BigInt(policy.hard_limit_micros) + approvedBump
						: undefined;
				if (hard !== undefined && projected > hard) {
					await client.query("ROLLBACK");
					return {
						allowed: false,
						reason: "hard_cap",
						error: "budget_exhausted",
						scopeType: policy.scope_type,
						scopeId: policy.scope_id,
						remainingMicros: (hard - spent - active).toString(),
						// Enough for a client to show the at-limit banner from the
						// refusal alone.
						budget: {
							scopeType: policy.scope_type,
							scopeId: policy.scope_id,
							periodType: policy.period_type,
							limitMicros: hard.toString(),
							usedMicros: (spent + active).toString(),
							usedPercent: percentUsed(spent + active, hard),
							resetsAt: bounds.end,
						},
					};
				}
				const soft =
					!limitsOff && policy.soft_limit_micros
						? BigInt(policy.soft_limit_micros)
						: undefined;
				if (soft !== undefined && projected > soft)
					warnings.push(`soft_cap:${policy.scope_type}:${policy.scope_id}`);
				if (policy.requests_per_minute) {
					const recent = Number(
						(
							await client.query<{ count: string }>(
								`SELECT count(*)::text AS count FROM budget_reservations
								  WHERE tenant_id=$1 AND created_at > now()-interval '1 minute'
								    AND ${reservationScopePredicate(policy.scope_type, 2)}`,
								[tenantId, policy.scope_id],
							)
						).rows[0]?.count ?? "0",
					);
					if (recent >= policy.requests_per_minute) {
						await client.query("ROLLBACK");
						return { allowed: false, reason: "rate_limit" };
					}
				}
				if (policy.max_concurrency) {
					const concurrency = Number(
						(
							await client.query<{ count: string }>(
								`SELECT count(*)::text AS count FROM budget_reservations
								  WHERE tenant_id=$1 AND status='active'
								    AND ${reservationScopePredicate(policy.scope_type, 2)}`,
								[tenantId, policy.scope_id],
							)
						).rows[0]?.count ?? "0",
					);
					if (concurrency >= policy.max_concurrency) {
						await client.query("ROLLBACK");
						return { allowed: false, reason: "concurrency_limit" };
					}
				}
			}
			const reservation = (
				await client.query(
					`INSERT INTO budget_reservations
					 (tenant_id,id,idempotency_key,run_id,user_id,team_id,project_id,provider_id,
					  model_id,reserved_micros,expires_at)
					 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+($11::text||' seconds')::interval)
					 RETURNING id,reserved_micros,expires_at`,
					[
						tenantId,
						randomUUID(),
						input.idempotencyKey,
						input.runId,
						input.userId,
						input.teamId,
						input.projectId,
						input.providerId,
						input.modelId,
						estimated.toString(),
						input.reservationSeconds,
					],
				)
			).rows[0];
			if (warnings.length > 0)
				await client.query(
					`INSERT INTO outbox_events
					 (id,tenant_id,destination,event_type,payload,idempotency_key)
					 VALUES($1,$2,'notification','budget.soft-limit',
					   jsonb_build_object('reservationId',$3::text,'runId',$4::text,
					     'userId',$5::text,'warnings',$6::jsonb),$7)
					 ON CONFLICT (tenant_id,destination,idempotency_key) DO NOTHING`,
					[
						randomUUID(),
						tenantId,
						reservation.id,
						input.runId,
						input.userId,
						JSON.stringify(warnings),
						`budget-soft:${input.userId}:${input.idempotencyKey}`,
					],
				);
			await client.query("COMMIT");
			return {
				allowed: true,
				reservation: serializeNumerics(reservation),
				warnings,
				...(estimate.priced ? {} : { unpriced: true }),
			};
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	/**
	 * Replaces a reservation's estimate with what the call really used, priced
	 * the way ingestion prices it, so a run's reservations add up to its real
	 * spend while it works instead of to a guess. Only the caller's own active
	 * reservation can be settled, and settling again gives the same answer. The
	 * hold is extended (see SETTLED_RESERVATION_HOLD_SECONDS); the run's usage
	 * report still consumes it, so nothing is counted twice. A reservation that
	 * is gone (consumed, expired, never made) is left alone: `settled: false`.
	 */
	async settleReservation(
		tenantId: string,
		userId: string,
		input: ReservationSettlement,
	): Promise<{ settled: boolean; reservedMicros?: string }> {
		const price = await findPrice(
			this.pool,
			tenantId,
			input.providerId,
			input.modelId,
			undefined,
			input.inputTokens,
			normalizedTier(input.serviceTier),
		);
		// Neither a server rate nor the app's figure: the estimate was 0 too, so
		// there is nothing to correct. Otherwise the call is settled at what the
		// app priced it at from the rate card, as its usage report will be.
		const actual =
			price || input.reportedCostMicros !== undefined
				? priceEvent(
						price,
						input.modelId,
						{
							inputTokens: input.inputTokens,
							outputTokens: input.outputTokens,
							cacheRead: Math.min(input.cachedInputTokens, input.inputTokens),
							cacheWrite: input.cacheWriteTokens,
							cacheWrite1h: input.cacheWrite1hTokens ?? 0,
							serviceTier: normalizedTier(input.serviceTier),
						},
						{
							micros: input.reportedCostMicros,
							basis: input.reportedCostBasis,
						},
					).cost
				: 0n;
		const updated = await this.pool.query<{ reserved_micros: string }>(
			`UPDATE budget_reservations
			    SET reserved_micros=$4,
			        expires_at=GREATEST(expires_at, now()+make_interval(secs=>$5))
			  WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key=$3 AND status='active'
			  RETURNING reserved_micros::text`,
			[
				tenantId,
				userId,
				input.idempotencyKey,
				actual.toString(),
				SETTLED_RESERVATION_HOLD_SECONDS,
			],
		);
		const row = updated.rows[0];
		return row
			? { settled: true, reservedMicros: row.reserved_micros }
			: { settled: false };
	}

	// ---- a person's own limit --------------------------------------------------

	/** The edition a person was last seen under, or `fallback` for someone never seen. */
	private async editionOfPerson(
		db: Db,
		tenantId: string,
		userId: string,
		fallback: Edition,
	): Promise<Edition> {
		const row = (
			await db.query<{ edition: string }>(
				`SELECT edition FROM usage_events
				  WHERE tenant_id=$1 AND user_id=$2 AND edition IS NOT NULL
				  ORDER BY occurred_at DESC LIMIT 1`,
				[tenantId, userId],
			)
		).rows[0];
		return row?.edition === "business"
			? "business"
			: row?.edition === "developer"
				? "developer"
				: fallback;
	}

	/**
	 * Where one person stands, and whether the limit is theirs or their edition's.
	 * `limitMicros` is what applies this month: the starting limit (their own, or
	 * the edition's) plus approved bumps.
	 */
	async personLimit(
		tenantId: string,
		userId: string,
		fallbackEdition: Edition,
	): Promise<object> {
		const edition = await this.editionOfPerson(
			this.pool,
			tenantId,
			userId,
			fallbackEdition,
		);
		const state = await this.userLimitState(
			this.pool,
			tenantId,
			userId,
			edition,
		);
		const policy = (
			await this.pool.query<{
				hard_limit_micros: string | null;
				version: number;
			}>(
				`SELECT hard_limit_micros::text, version FROM budget_policies
				  WHERE tenant_id=$1 AND scope_type='user' AND scope_id=$2 AND period_type='monthly'`,
				[tenantId, userId],
			)
		).rows[0];
		const editionStart = (
			await this.loadEditionLimits(this.pool, tenantId, edition)
		).startingLimitMicros;
		return {
			userId,
			edition,
			limitsEnabled: state.enabled,
			/** What the edition gives everyone, whatever this person has. */
			editionStartingLimitMicros: editionStart.toString(),
			/** Their own starting limit, or null when they follow the edition. */
			personalLimitMicros:
				state.source === "user-policy"
					? state.baseLimitMicros.toString()
					: null,
			approvedBumpMicros: state.approvedBumpMicros.toString(),
			limitMicros: state.limitMicros.toString(),
			usedMicros: state.usedMicros.toString(),
			usedPercent: percentUsed(state.usedMicros, state.limitMicros),
			autoApproveMaxLimitMicros:
				state.settings.autoApproveMaxLimitMicros.toString(),
			resetsAt: state.periodEnd,
			version: policy?.version ?? 0,
		};
	}

	/**
	 * Gives one person their own monthly starting limit, or (`null`) puts them
	 * back on their edition's. Only the limit is touched: anything else set on
	 * their policy (a soft limit, approved models, rate limits) is kept, and a
	 * policy that held nothing else is removed when the limit is cleared.
	 */
	async setPersonLimit(
		tenantId: string,
		actorId: string,
		userId: string,
		fallbackEdition: Edition,
		limitMicros: string | null,
		expectedVersion?: number,
	): Promise<object> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			const edition = await this.editionOfPerson(
				client,
				tenantId,
				userId,
				fallbackEdition,
			);
			const row = (
				await client.query(
					`SELECT * FROM budget_policies
					  WHERE tenant_id=$1 AND scope_type='user' AND scope_id=$2 AND period_type='monthly'
					  FOR UPDATE`,
					[tenantId, userId],
				)
			).rows[0];
			if (
				expectedVersion !== undefined &&
				expectedVersion !== (row?.version ?? 0)
			)
				throw new StoreError(409, "personal limit version conflict");
			const before = row?.hard_limit_micros
				? String(row.hard_limit_micros)
				: null;
			if (limitMicros !== null) {
				if (row)
					await client.query(
						`UPDATE budget_policies
						    SET hard_limit_micros=$3, enabled=true, version=version+1, updated_at=now()
						  WHERE tenant_id=$1 AND id=$2`,
						[tenantId, row.id, limitMicros],
					);
				else {
					const settings = await this.loadEditionLimits(
						client,
						tenantId,
						edition,
					);
					await client.query(
						`INSERT INTO budget_policies
						 (tenant_id,id,scope_type,scope_id,period_type,timezone,hard_limit_micros,
						  approved_models,block_local_models,enabled,created_by)
						 VALUES($1,$2,'user',$3,'monthly',$4,$5,'{}',false,true,$6)`,
						[
							tenantId,
							randomUUID(),
							userId,
							settings.timezone,
							limitMicros,
							actorId,
						],
					);
				}
			} else if (row) {
				const holdsMore =
					row.soft_limit_micros !== null ||
					row.per_run_limit_micros !== null ||
					row.requests_per_minute !== null ||
					row.max_concurrency !== null ||
					(row.approved_models?.length ?? 0) > 0 ||
					row.block_local_models === true;
				if (holdsMore)
					await client.query(
						`UPDATE budget_policies
						    SET hard_limit_micros=NULL, version=version+1, updated_at=now()
						  WHERE tenant_id=$1 AND id=$2`,
						[tenantId, row.id],
					);
				else
					await client.query(
						"DELETE FROM budget_policies WHERE tenant_id=$1 AND id=$2",
						[tenantId, row.id],
					);
			}
			await writeAudit(client, {
				tenantId,
				actorId,
				action:
					limitMicros === null
						? "usage-limits.person-limit-cleared"
						: "usage-limits.person-limit-set",
				resourceId: userId,
				metadata: {
					edition,
					...(limitMicros !== null ? { limitMicros } : {}),
					...(before !== null ? { previousLimitMicros: before } : {}),
				},
			});
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
		return this.personLimit(tenantId, userId, fallbackEdition);
	}

	/** Everyone with a limit of their own, so they cannot be forgotten. */
	async listPersonLimits(tenantId: string): Promise<object[]> {
		const result = await this.pool.query(
			`SELECT scope_id AS user_id, hard_limit_micros::text AS limit_micros,
			        version, updated_at
			   FROM budget_policies
			  WHERE tenant_id=$1 AND scope_type='user' AND period_type='monthly'
			    AND enabled AND hard_limit_micros IS NOT NULL
			  ORDER BY updated_at DESC LIMIT 500`,
			[tenantId],
		);
		return result.rows.map((row) => ({
			userId: row.user_id,
			limitMicros: row.limit_micros,
			version: row.version,
			updatedAt: row.updated_at,
		}));
	}

	async reconcileHarnessUsage(
		tenantId: string,
		input: HarnessUsageReconciliationInput,
	): Promise<object> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const existing = (
				await client.query(
					`SELECT * FROM harness_usage_reconciliations
					  WHERE tenant_id=$1 AND user_id=$3 AND idempotency_key=$2`,
					[tenantId, input.idempotencyKey, input.userId],
				)
			).rows[0];
			if (existing) {
				await client.query("COMMIT");
				return serializeNumerics({ ...existing, duplicate: true });
			}
			const reservation = (
				await client.query<{
					id: string;
					run_id: string;
					model_id: string;
					provider_id: string;
					user_id: string;
					reserved_micros: string;
					status: string;
				}>(
					`SELECT id,run_id,model_id,provider_id,user_id,reserved_micros,status
					   FROM budget_reservations
					  WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
					[tenantId, input.reservationId],
				)
			).rows[0];
			if (!reservation)
				throw new StoreError(404, "budget reservation not found");
			if (reservation.run_id !== input.runId)
				throw new StoreError(409, "reservation run does not match usage");
			if (reservation.user_id !== input.userId)
				throw new StoreError(403, "reservation ownership does not match usage");
			if (reservation.model_id !== input.modelId)
				throw new StoreError(409, "reservation model does not match usage");
			if (!["active", "consumed"].includes(reservation.status))
				throw new StoreError(409, "budget reservation is no longer usable");
			const price = (
				await client.query<{
					input_micros_per_million: string;
					output_micros_per_million: string;
					cache_read_micros_per_million: string;
					cache_write_micros_per_million: string;
				}>(
					`SELECT input_micros_per_million,output_micros_per_million,
					        cache_read_micros_per_million,cache_write_micros_per_million
					   FROM price_snapshots
					  WHERE tenant_id=$1 AND provider_id=$2 AND model_id=$3
					    AND effective_at<=now()
					    AND (expires_at IS NULL OR expires_at>now())
					  ORDER BY effective_at DESC LIMIT 1`,
					[tenantId, reservation.provider_id, input.modelId],
				)
			).rows[0];
			if (!price)
				throw new StoreError(
					503,
					"price snapshot unavailable; reconciliation denied",
				);
			const actualCost = tokenCost(
				input.actualInputTokens,
				input.actualOutputTokens,
				0,
				0,
				price,
			);
			const reported = input.reportedInputTokens + input.reportedOutputTokens;
			const actual = input.actualInputTokens + input.actualOutputTokens;
			const variance = Math.abs(actual - reported);
			const fraudSuspected =
				variance > Math.max(256, Math.ceil(reported * 0.2));
			const overage = actualCost > BigInt(reservation.reserved_micros);
			const result = (
				await client.query(
					`INSERT INTO harness_usage_reconciliations (
					   tenant_id,id,idempotency_key,reservation_id,run_id,session_id,
					   harness_id,harness_version,model_id,trace_id,evidence_digest,
					   reported_input_tokens,reported_output_tokens,actual_input_tokens,
					   actual_output_tokens,actual_cost_micros,reserved_micros,overage,
					   fraud_suspected,provider_request_id,user_id)
					 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
					        $17,$18,$19,$20,$21)
					 RETURNING *`,
					[
						tenantId,
						randomUUID(),
						input.idempotencyKey,
						input.reservationId,
						input.runId,
						input.sessionId,
						input.harnessId,
						input.harnessVersion,
						input.modelId,
						input.traceId,
						input.evidenceDigest,
						input.reportedInputTokens,
						input.reportedOutputTokens,
						input.actualInputTokens,
						input.actualOutputTokens,
						actualCost.toString(),
						reservation.reserved_micros,
						overage,
						fraudSuspected,
						input.providerRequestId,
						input.userId,
					],
				)
			).rows[0];
			await client.query(
				`UPDATE budget_reservations SET status='consumed'
				  WHERE tenant_id=$1 AND id=$2`,
				[tenantId, input.reservationId],
			);
			await client.query(
				`INSERT INTO audit_events
				 (tenant_id,id,actor_id,actor_role,action,resource_type,resource_id,
				  outcome,correlation_id,metadata)
				 VALUES($1,$2,'reconciler','system','harness.usage.reconcile',
				        'harness-run',$3,$4,$5,$6)`,
				[
					tenantId,
					randomUUID(),
					input.runId,
					fraudSuspected || overage ? "denied" : "success",
					input.traceId,
					{
						harnessId: input.harnessId,
						harnessVersion: input.harnessVersion,
						reservationId: input.reservationId,
						evidenceDigest: input.evidenceDigest,
						fraudSuspected,
						overage,
					},
				],
			);
			await client.query("COMMIT");
			return serializeNumerics(result);
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async requestBump(
		tenantId: string,
		requesterId: string,
		input: BudgetBumpInput,
		policy: BudgetBumpPolicyDecision,
	): Promise<object> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			const inserted = await client.query(
				`INSERT INTO budget_bump_requests
				 (tenant_id,id,idempotency_key,requester_id,scope_type,scope_id,amount_micros,
				  currency,period_type,reason,permanent,effective_at,expires_at,required_stages)
				 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
				 ON CONFLICT (tenant_id,idempotency_key) DO NOTHING
				 RETURNING *,true AS created`,
				[
					tenantId,
					randomUUID(),
					input.idempotencyKey,
					requesterId,
					input.scopeType,
					input.scopeId,
					input.amountMicros,
					input.currency,
					input.periodType,
					input.reason,
					input.permanent,
					input.effectiveAt,
					input.expiresAt,
					policy.requiredStages,
				],
			);
			const request =
				inserted.rows[0] ??
				(
					await client.query(
						`SELECT *,false AS created FROM budget_bump_requests
						  WHERE tenant_id=$1 AND idempotency_key=$2`,
						[tenantId, input.idempotencyKey],
					)
				).rows[0];
			if (!request || request.requester_id !== requesterId)
				throw new StoreError(409, "budget bump idempotency key conflict");
			if (request.created)
				await client.query(
					`INSERT INTO budget_bump_actions
					 (tenant_id,id,request_id,actor_id,action,stage,comment)
					 VALUES($1,$2,$3,$4,'request',1,$5)`,
					[tenantId, randomUUID(), request.id, requesterId, input.reason],
				);
			if (
				request.created &&
				process.env.HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_URL
			)
				await client.query(
					`INSERT INTO outbox_events
					 (id,tenant_id,destination,event_type,payload,idempotency_key)
					 VALUES($1,$2,'notification','budget-bump.requested',$3,$4)
					 ON CONFLICT DO NOTHING`,
					[
						randomUUID(),
						tenantId,
						{ requestId: request.id, actorId: requesterId, action: "request" },
						`budget-bump:${request.id}:request`,
					],
				);
			let finalRequest = request;
			if (request.created && policy.autoApproval) {
				finalRequest = await transitionBump(client, {
					tenantId,
					request,
					actorId: policy.autoApproval.serviceIdentity,
					actorRole: "service",
					action: "approve",
					comment: policy.autoApproval.rationale,
					completeApproval: true,
					metadata: {
						automatic: true,
						ruleId: policy.autoApproval.ruleId,
						ruleVersion: policy.autoApproval.ruleVersion,
						rationale: policy.autoApproval.rationale,
					},
				});
			}
			await client.query("COMMIT");
			return serializeNumerics(finalRequest);
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async upsertPolicy(
		tenantId: string,
		actorId: string,
		input: BudgetPolicyInput,
	): Promise<object> {
		await this.pool.query(
			`INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING`,
			[tenantId],
		);
		const result = await this.pool.query(
			`INSERT INTO budget_policies
			 (tenant_id,id,scope_type,scope_id,period_type,timezone,period_start,period_end,
			  soft_limit_micros,hard_limit_micros,per_run_limit_micros,requests_per_minute,
			  max_concurrency,approved_models,block_local_models,enabled,created_by)
			 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
			 ON CONFLICT (tenant_id,scope_type,scope_id,period_type) DO UPDATE SET
			   timezone=EXCLUDED.timezone,period_start=EXCLUDED.period_start,
			   period_end=EXCLUDED.period_end,soft_limit_micros=EXCLUDED.soft_limit_micros,
			   hard_limit_micros=EXCLUDED.hard_limit_micros,
			   per_run_limit_micros=EXCLUDED.per_run_limit_micros,
			   requests_per_minute=EXCLUDED.requests_per_minute,
			   max_concurrency=EXCLUDED.max_concurrency,
			   approved_models=EXCLUDED.approved_models,
			   block_local_models=EXCLUDED.block_local_models,enabled=EXCLUDED.enabled,
			   version=budget_policies.version+1,updated_at=now()
			 WHERE $18::integer IS NULL OR budget_policies.version=$18
			 RETURNING *`,
			[
				tenantId,
				input.id ?? randomUUID(),
				input.scopeType,
				input.scopeId,
				input.periodType,
				input.timezone,
				input.periodStart,
				input.periodEnd,
				input.softLimitMicros,
				input.hardLimitMicros,
				input.perRunLimitMicros,
				input.requestsPerMinute,
				input.maxConcurrency,
				input.approvedModels,
				input.blockLocalModels,
				input.enabled,
				actorId,
				input.expectedVersion,
			],
		);
		if (!result.rows[0])
			throw new StoreError(409, "budget policy version conflict");
		return serializeNumerics(result.rows[0]);
	}

	async addPrice(
		tenantId: string,
		actorId: string,
		input: {
			providerId: string;
			modelId: string;
			currency: string;
			inputMicrosPerMillion: string;
			outputMicrosPerMillion: string;
			cacheReadMicrosPerMillion: string;
			cacheWriteMicrosPerMillion: string;
			effectiveAt: string;
			expiresAt?: string;
		},
	): Promise<object> {
		await this.pool.query(
			`INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING`,
			[tenantId],
		);
		const result = await this.pool.query(
			`INSERT INTO price_snapshots
			 (tenant_id,id,provider_id,model_id,currency,input_micros_per_million,
			  output_micros_per_million,cache_read_micros_per_million,
			  cache_write_micros_per_million,effective_at,expires_at,created_by)
			 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
			[
				tenantId,
				randomUUID(),
				input.providerId,
				input.modelId,
				input.currency,
				input.inputMicrosPerMillion,
				input.outputMicrosPerMillion,
				input.cacheReadMicrosPerMillion,
				input.cacheWriteMicrosPerMillion,
				input.effectiveAt,
				input.expiresAt,
				actorId,
			],
		);
		await this.repriceUnpriced(tenantId).catch(() => 0);
		return serializeNumerics(result.rows[0]);
	}

	/**
	 * Gives a price to events stored before their model had one (they show as
	 * $0). Runs whenever prices are added or imported; safe to repeat.
	 */
	/**
	 * A model's first seeded price covers its earlier calls too. Prices are
	 * matched by date, and a price loaded today would otherwise leave every
	 * call made before today unpriced for good. Only prices with no history
	 * (one snapshot for the model) move; a changed price keeps its date.
	 */
	async backdateSeedPrices(tenantId: string): Promise<number> {
		const result = await this.pool.query(
			`UPDATE price_snapshots p SET effective_at=$2
			  WHERE p.tenant_id=$1 AND p.created_by='service:price-seed'
			    AND p.effective_at>$2
			    AND (SELECT count(*) FROM price_snapshots q
			          WHERE q.tenant_id=p.tenant_id AND q.provider_id=p.provider_id
			            AND q.model_id=p.model_id)=1`,
			[tenantId, new Date("2020-01-01T00:00:00Z")],
		);
		return result.rowCount ?? 0;
	}

	async repriceUnpriced(tenantId: string, limit = 20_000): Promise<number> {
		const events = (
			await this.pool.query<{
				id: string;
				provider_id: string;
				model_id: string;
				occurred_at: Date;
				input_tokens: string;
				output_tokens: string;
				cache_read_tokens: string;
				cache_write_tokens: string;
				cache_write_1h_tokens: string;
				service_tier: string | null;
				reported_cost_micros: string | null;
				reported_cost_basis: string | null;
			}>(
				`SELECT id,provider_id,model_id,occurred_at,
				        COALESCE(actual_input_tokens,estimated_input_tokens,0)::text input_tokens,
				        COALESCE(actual_output_tokens,estimated_output_tokens,0)::text output_tokens,
				        cache_read_tokens::text,cache_write_tokens::text,
				        cache_write_1h_tokens::text,service_tier,
				        reported_cost_micros::text,reported_cost_basis
				   FROM usage_events
				  WHERE tenant_id=$1 AND price_snapshot_id IS NULL AND NOT local_model
				    AND feature_kind IS NULL
				  ORDER BY occurred_at DESC LIMIT $2`,
				[tenantId, limit],
			)
		).rows;
		let repriced = 0;
		for (const event of events) {
			const tier = normalizedTier(event.service_tier ?? undefined);
			const price = await findPrice(
				this.pool,
				tenantId,
				event.provider_id,
				event.model_id,
				event.occurred_at.toISOString(),
				Number(event.input_tokens),
				tier,
			);
			if (!price) continue;
			// A figure the app took from the rate card stays the call's cost; the
			// new row sets the server's own figure beside it.
			const { cost, own } = priceEvent(
				price,
				event.model_id,
				{
					inputTokens: Number(event.input_tokens),
					outputTokens: Number(event.output_tokens),
					cacheRead: Number(event.cache_read_tokens),
					cacheWrite: Number(event.cache_write_tokens),
					cacheWrite1h: Number(event.cache_write_1h_tokens),
					serviceTier: tier,
				},
				{
					micros:
						event.reported_cost_micros === null
							? undefined
							: Number(event.reported_cost_micros),
					basis: event.reported_cost_basis ?? undefined,
				},
			);
			const updated = await this.pool.query(
				`UPDATE usage_events SET price_snapshot_id=$3, cost_micros=$4,
				        server_cost_micros=$5, updated_at=now()
				  WHERE tenant_id=$1 AND id=$2 AND price_snapshot_id IS NULL`,
				[tenantId, event.id, price.id, cost.toString(), own.toString()],
			);
			repriced += updated.rowCount ?? 0;
		}
		return repriced;
	}

	/** Current price of every model, in dollars per million tokens. */
	async list(tenantId: string): Promise<PriceRow[]> {
		const result = await this.pool.query(
			`SELECT provider_id,model_id,input_micros_per_million,output_micros_per_million,
			        cache_read_micros_per_million,cache_write_micros_per_million,effective_at,
			        context_length,service_tier
			   FROM price_snapshots
			  WHERE tenant_id=$1 AND effective_at<=now() AND (expires_at IS NULL OR expires_at>now())
			  ORDER BY provider_id,model_id,service_tier,context_length`,
			[tenantId],
		);
		const usd = (value: string) => Number(value) / 1_000_000;
		return result.rows.map((row) => ({
			providerId: row.provider_id,
			modelId: row.model_id,
			inputPerMillion: usd(row.input_micros_per_million),
			outputPerMillion: usd(row.output_micros_per_million),
			cacheReadPerMillion: usd(row.cache_read_micros_per_million),
			cacheWritePerMillion: usd(row.cache_write_micros_per_million),
			effectiveAt: new Date(row.effective_at).toISOString(),
			contextLength: row.context_length,
			serviceTier: row.service_tier,
		}));
	}

	/**
	 * Sets prices in bulk. A changed price ends the current snapshot now and
	 * starts a new one, so past usage keeps the price it was billed at.
	 */
	async importPrices(
		tenantId: string,
		actorId: string,
		items: PriceInput[],
		mode: "replace" | "missing",
	): Promise<{ added: number; changed: number; unchanged: number }> {
		const client = await this.pool.connect();
		const totals = { added: 0, changed: 0, unchanged: 0 };
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
				`prices:${tenantId}`,
			]);
			const seen = new Set<string>();
			for (const item of items) {
				const contextLength = item.contextLength ?? "short";
				const serviceTier = normalizedTier(item.serviceTier);
				const key = `${item.providerId}\u0000${item.modelId}\u0000${contextLength}\u0000${serviceTier}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const current = (
					await client.query(
						`SELECT id,input_micros_per_million,output_micros_per_million,
						        cache_read_micros_per_million,cache_write_micros_per_million
						   FROM price_snapshots
						  WHERE tenant_id=$1 AND provider_id=$2 AND model_id=$3
						    AND context_length=$4 AND service_tier=$5
						    AND effective_at<=now() AND (expires_at IS NULL OR expires_at>now())
						  LIMIT 1`,
						[
							tenantId,
							item.providerId,
							item.modelId,
							contextLength,
							serviceTier,
						],
					)
				).rows[0];
				if (current && (mode === "missing" || samePrice(current, item))) {
					totals.unchanged++;
					continue;
				}
				if (current)
					await client.query(
						`UPDATE price_snapshots SET expires_at=now() WHERE tenant_id=$1 AND id=$2`,
						[tenantId, current.id],
					);
				const next = priceMicros(item);
				await client.query(
					`INSERT INTO price_snapshots
					 (tenant_id,id,provider_id,model_id,currency,input_micros_per_million,
					  output_micros_per_million,cache_read_micros_per_million,
					  cache_write_micros_per_million,effective_at,created_by,
					  context_length,service_tier)
					 VALUES($1,$2,$3,$4,'USD',$5,$6,$7,$8,
					         CASE WHEN $10::boolean THEN now() ELSE '2020-01-01'::timestamptz END,$9,
					         $11,$12)`,
					[
						tenantId,
						randomUUID(),
						item.providerId,
						item.modelId,
						next.input.toString(),
						next.output.toString(),
						next.cacheRead.toString(),
						next.cacheWrite.toString(),
						actorId,
						Boolean(current),
						contextLength,
						serviceTier,
					],
				);
				if (current) totals.changed++;
				else totals.added++;
			}
			await client.query("COMMIT");
			if (totals.added + totals.changed > 0)
				await this.repriceUnpriced(tenantId).catch(() => 0);
			return totals;
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	// ---- usage limits by edition -------------------------------------------

	private async loadEditionLimits(
		db: Db,
		tenantId: string,
		edition: Edition,
	): Promise<EditionLimits & { version: number }> {
		const row = (
			await db.query(
				"SELECT * FROM usage_limit_settings WHERE tenant_id=$1 AND edition=$2",
				[tenantId, edition],
			)
		).rows[0];
		return row
			? { ...editionLimitsFromRow(row), version: row.version }
			: { ...defaultEditionLimits(edition), version: 0 };
	}

	private async loadSharedLimits(
		db: Db,
		tenantId: string,
	): Promise<SharedLimits & { version: number }> {
		const row = (
			await db.query("SELECT * FROM usage_limit_shared WHERE tenant_id=$1", [
				tenantId,
			])
		).rows[0];
		return row
			? {
					firstWarningPercent: row.first_warning_percent,
					secondWarningPercent: row.second_warning_percent,
					showRequestAction: row.show_request_action,
					version: row.version,
				}
			: { ...DEFAULT_SHARED_LIMITS, version: 0 };
	}

	/** Both editions' settings (defaults where none were saved) and the shared warnings. */
	async getUsageLimits(tenantId: string): Promise<object> {
		const [developer, business, shared] = await Promise.all([
			this.loadEditionLimits(this.pool, tenantId, "developer"),
			this.loadEditionLimits(this.pool, tenantId, "business"),
			this.loadSharedLimits(this.pool, tenantId),
		]);
		return {
			developer: {
				...serializeEditionLimits(developer),
				version: developer.version,
			},
			business: {
				...serializeEditionLimits(business),
				version: business.version,
			},
			shared,
		};
	}

	async putUsageLimits(
		tenantId: string,
		actorId: string,
		input: UsageLimitsInput,
	): Promise<object> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			for (const edition of EDITIONS) {
				const patch = input[edition];
				if (!patch) continue;
				const before = await this.loadEditionLimits(client, tenantId, edition);
				if (
					patch.expectedVersion !== undefined &&
					patch.expectedVersion !== before.version
				)
					throw new StoreError(409, "usage limit settings version conflict");
				const saved = await client.query(
					`INSERT INTO usage_limit_settings
					 (tenant_id,edition,enabled,starting_limit_micros,request_amounts_micros,
					  auto_approve_max_limit_micros,min_request_percent,timezone,updated_by)
					 VALUES($1,$2,$3,$4,$5::bigint[],$6,$7,$8,$9)
					 ON CONFLICT (tenant_id,edition) DO UPDATE SET
					   enabled=EXCLUDED.enabled,
					   starting_limit_micros=EXCLUDED.starting_limit_micros,
					   request_amounts_micros=EXCLUDED.request_amounts_micros,
					   auto_approve_max_limit_micros=EXCLUDED.auto_approve_max_limit_micros,
					   min_request_percent=EXCLUDED.min_request_percent,
					   timezone=EXCLUDED.timezone,updated_by=EXCLUDED.updated_by,
					   version=usage_limit_settings.version+1,updated_at=now()
					 WHERE $10::integer IS NULL OR usage_limit_settings.version=$10
					 RETURNING version`,
					[
						tenantId,
						edition,
						patch.enabled,
						patch.startingLimitMicros,
						patch.requestAmountsMicros,
						patch.autoApproveMaxLimitMicros,
						patch.minRequestPercent,
						patch.timezone,
						actorId,
						patch.expectedVersion ?? null,
					],
				);
				if (!saved.rows[0])
					throw new StoreError(409, "usage limit settings version conflict");
				const metadata = {
					edition,
					enabled: patch.enabled,
					startingLimitMicros: patch.startingLimitMicros,
					autoApproveMaxLimitMicros: patch.autoApproveMaxLimitMicros,
					requestAmounts: patch.requestAmountsMicros.join(","),
					minRequestPercent: patch.minRequestPercent,
				};
				await writeAudit(client, {
					tenantId,
					actorId,
					action: "usage-limits.updated",
					resourceId: edition,
					metadata,
				});
				// Turning limits off (unlimited usage) or back on is its own record.
				if (before.enabled !== patch.enabled)
					await writeAudit(client, {
						tenantId,
						actorId,
						action: patch.enabled
							? "usage-limits.enabled"
							: "usage-limits.disabled",
						resourceId: edition,
						metadata: { edition },
					});
			}
			if (input.shared) {
				const before = await this.loadSharedLimits(client, tenantId);
				if (
					input.shared.expectedVersion !== undefined &&
					input.shared.expectedVersion !== before.version
				)
					throw new StoreError(409, "usage limit settings version conflict");
				const saved = await client.query(
					`INSERT INTO usage_limit_shared
					 (tenant_id,first_warning_percent,second_warning_percent,show_request_action,updated_by)
					 VALUES($1,$2,$3,$4,$5)
					 ON CONFLICT (tenant_id) DO UPDATE SET
					   first_warning_percent=EXCLUDED.first_warning_percent,
					   second_warning_percent=EXCLUDED.second_warning_percent,
					   show_request_action=EXCLUDED.show_request_action,
					   updated_by=EXCLUDED.updated_by,
					   version=usage_limit_shared.version+1,updated_at=now()
					 WHERE $6::integer IS NULL OR usage_limit_shared.version=$6
					 RETURNING version`,
					[
						tenantId,
						input.shared.firstWarningPercent,
						input.shared.secondWarningPercent,
						input.shared.showRequestAction,
						actorId,
						input.shared.expectedVersion ?? null,
					],
				);
				if (!saved.rows[0])
					throw new StoreError(409, "usage limit settings version conflict");
				await writeAudit(client, {
					tenantId,
					actorId,
					action: "usage-limits.warnings-updated",
					resourceId: "shared",
					metadata: {
						firstWarningPercent: input.shared.firstWarningPercent ?? "off",
						secondWarningPercent: input.shared.secondWarningPercent ?? "off",
						showRequestAction: input.shared.showRequestAction,
					},
				});
			}
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
		return this.getUsageLimits(tenantId);
	}

	/**
	 * One person's limit this month and how much of it is used: their own
	 * monthly limit if an admin set one, otherwise the edition's starting limit,
	 * plus approved bumps (which end with the month).
	 */
	private async userLimitState(
		db: Db,
		tenantId: string,
		userId: string,
		edition: Edition,
	): Promise<UserLimitState> {
		const settings = await this.loadEditionLimits(db, tenantId, edition);
		const explicit = (
			await db.query(
				`SELECT hard_limit_micros,timezone FROM budget_policies
				  WHERE tenant_id=$1 AND enabled AND scope_type='user' AND scope_id=$2
				    AND period_type='monthly' AND hard_limit_micros IS NOT NULL`,
				[tenantId, userId],
			)
		).rows[0];
		const bounds = periodBoundsSql({
			period_type: "monthly",
			timezone: explicit?.timezone ?? settings.timezone,
		});
		const total = async (sql: string, params: unknown[]): Promise<bigint> =>
			BigInt(
				(await db.query<{ total: string }>(sql, params)).rows[0]?.total ?? "0",
			);
		const spent = await total(
			`SELECT COALESCE(sum(cost_micros),0)::text AS total FROM usage_events
			  WHERE tenant_id=$1 AND user_id=$2 AND occurred_at >= $3 AND occurred_at < $4`,
			[tenantId, userId, bounds.start, bounds.end],
		);
		const reserved = await total(
			`SELECT COALESCE(sum(reserved_micros),0)::text AS total FROM budget_reservations
			  WHERE tenant_id=$1 AND status='active' AND user_id=$2 AND created_at >= $3`,
			[tenantId, userId, bounds.start],
		);
		const approvedBump = await total(
			`SELECT COALESCE(sum(amount_micros),0)::text AS total FROM budget_bump_requests
			  WHERE tenant_id=$1 AND status='approved' AND scope_type='user' AND scope_id=$2
			    AND period_type='monthly'
			    AND (effective_at IS NULL OR effective_at<=now())
			    AND (expires_at IS NULL OR expires_at>now())`,
			[tenantId, userId],
		);
		const base = explicit
			? BigInt(explicit.hard_limit_micros)
			: settings.startingLimitMicros;
		return {
			edition,
			settings,
			enabled: settings.enabled,
			baseLimitMicros: base,
			approvedBumpMicros: approvedBump,
			limitMicros: base + approvedBump,
			spentMicros: spent,
			reservedMicros: reserved,
			usedMicros: spent + reserved,
			periodStart: bounds.start,
			periodEnd: bounds.end,
			source: explicit ? "user-policy" : "edition",
		};
	}

	/** What the app needs to draw its banner, Usage card and request dialog. */
	async budgetStatus(
		tenantId: string,
		userId: string,
		edition: Edition,
	): Promise<object> {
		const state = await this.userLimitState(
			this.pool,
			tenantId,
			userId,
			edition,
		);
		if (!state.enabled) return { enabled: false, edition };
		const shared = await this.loadSharedLimits(this.pool, tenantId);
		const percent = percentUsed(state.usedMicros, state.limitMicros);
		const level = currentLevel(percent, warningLevels(shared));
		const dismissed =
			level !== null &&
			(
				await this.pool.query(
					`SELECT 1 FROM budget_alert_dismissals
					  WHERE tenant_id=$1 AND user_id=$2 AND period_start=$3 AND level_percent=$4`,
					[tenantId, userId, state.periodStart, level],
				)
			).rows.length > 0;
		const pending = (
			await this.pool.query(
				`SELECT id,amount_micros,created_at,version FROM budget_bump_requests
				  WHERE tenant_id=$1 AND requester_id=$2 AND scope_type='user' AND status='pending'
				  ORDER BY created_at DESC LIMIT 1`,
				[tenantId, userId],
			)
		).rows[0];
		return {
			enabled: true,
			edition,
			limitMicros: state.limitMicros.toString(),
			startingLimitMicros: state.baseLimitMicros.toString(),
			usedMicros: state.usedMicros.toString(),
			usedPercent: percent,
			level,
			dismissed,
			periodStart: state.periodStart,
			resetsAt: state.periodEnd,
			showRequestAction: shared.showRequestAction,
			minRequestPercent: state.settings.minRequestPercent,
			pendingRequest: pending
				? {
						id: pending.id,
						amountMicros: String(pending.amount_micros),
						newLimitMicros: (
							state.limitMicros + BigInt(pending.amount_micros)
						).toString(),
						createdAt: pending.created_at,
						version: pending.version,
					}
				: null,
			amounts: offeredAmounts(state.settings, state.limitMicros).map(
				(offer) => ({
					amountMicros: offer.amountMicros.toString(),
					newLimitMicros: offer.newLimitMicros.toString(),
					instant: offer.instant,
				}),
			),
		};
	}

	/** Hide one warning level for the rest of this period. */
	async dismissBudgetAlert(
		tenantId: string,
		userId: string,
		edition: Edition,
		levelPercent: number,
	): Promise<object> {
		const state = await this.userLimitState(
			this.pool,
			tenantId,
			userId,
			edition,
		);
		const shared = await this.loadSharedLimits(this.pool, tenantId);
		if (!state.enabled || !warningLevels(shared).includes(levelPercent))
			throw new StoreError(400, "not a warning level");
		await this.pool.query(
			`INSERT INTO budget_alert_dismissals(tenant_id,user_id,period_start,level_percent)
			 VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
			[tenantId, userId, state.periodStart, levelPercent],
		);
		return {
			dismissed: true,
			level: levelPercent,
			periodStart: state.periodStart,
		};
	}

	/**
	 * A person asks for more usage. The server decides, in order: limits on for
	 * the edition, an amount the edition offers, enough used already, an
	 * existing pending request (returned, never duplicated), then whether the
	 * new limit is within the auto-approve line. A bump always ends with the month.
	 */
	async requestUsageIncrease(
		tenantId: string,
		userId: string,
		edition: Edition,
		input: UsageRequestInput,
		requiredStages: number,
	): Promise<UsageRequestResult> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
				`${tenantId}:usage-request:${userId}`,
			]);
			const existing = (
				await client.query(
					`SELECT * FROM budget_bump_requests WHERE tenant_id=$1 AND idempotency_key=$2`,
					[tenantId, input.idempotencyKey],
				)
			).rows[0];
			if (existing) {
				if (existing.requester_id !== userId)
					throw new StoreError(409, "budget bump idempotency key conflict");
				await client.query("COMMIT");
				return {
					status: 200,
					body: {
						request: serializeNumerics(existing),
						instant: existing.status === "approved",
						duplicate: true,
					},
				};
			}
			const state = await this.userLimitState(
				client,
				tenantId,
				userId,
				edition,
			);
			const amount = BigInt(input.amountMicros);
			const decision = decideRequest(
				state.settings,
				{ limitMicros: state.limitMicros, usedMicros: state.usedMicros },
				amount,
			);
			if (!decision.ok) {
				const refusal = decision.refusal;
				if (refusal.code === "usage_too_low") {
					// No request row and nobody is notified, but repeated tries are visible.
					await writeAudit(client, {
						tenantId,
						actorId: userId,
						actorRole: "user",
						action: "budget-bump.refused",
						resourceId: userId,
						outcome: "denied",
						metadata: {
							edition,
							code: refusal.code,
							usedPercent: refusal.usedPercent,
							minPercent: refusal.minPercent,
							amountMicros: input.amountMicros,
						},
					});
					await client.query("COMMIT");
					return {
						status: 422,
						body: {
							error: refusal.code,
							usedPercent: refusal.usedPercent,
							minPercent: refusal.minPercent,
							remainingMicros: refusal.remainingMicros.toString(),
						},
					};
				}
				await client.query("ROLLBACK");
				return { status: 422, body: { error: refusal.code } };
			}
			const pending = (
				await client.query(
					`SELECT * FROM budget_bump_requests
					  WHERE tenant_id=$1 AND requester_id=$2 AND scope_type='user' AND status='pending'
					  ORDER BY created_at LIMIT 1`,
					[tenantId, userId],
				)
			).rows[0];
			if (pending) {
				await client.query("COMMIT");
				return {
					status: 200,
					body: {
						request: serializeNumerics(pending),
						instant: false,
						duplicate: true,
						existingPending: true,
					},
				};
			}
			const request = (
				await client.query(
					`INSERT INTO budget_bump_requests
					 (tenant_id,id,idempotency_key,requester_id,scope_type,scope_id,amount_micros,
					  currency,period_type,reason,permanent,expires_at,required_stages,edition)
					 VALUES($1,$2,$3,$4,'user',$4,$5,'USD','monthly',$6,false,$7,$8,$9)
					 RETURNING *`,
					[
						tenantId,
						randomUUID(),
						input.idempotencyKey,
						userId,
						input.amountMicros,
						input.reason,
						state.periodEnd,
						requiredStages,
						edition,
					],
				)
			).rows[0];
			await client.query(
				`INSERT INTO budget_bump_actions
				 (tenant_id,id,request_id,actor_id,action,stage,comment)
				 VALUES($1,$2,$3,$4,'request',1,$5)`,
				[tenantId, randomUUID(), request.id, userId, input.reason],
			);
			let finalRequest = request;
			if (decision.instant) {
				const rationale = `New limit is within the ${edition} auto-approve line`;
				finalRequest = await transitionBump(client, {
					tenantId,
					request,
					actorId: "service:usage-limits",
					actorRole: "service",
					action: "approve",
					comment: rationale,
					completeApproval: true,
					metadata: {
						automatic: true,
						ruleId: "edition-ceiling",
						ruleVersion: 1,
						rationale,
						edition,
						newLimitMicros: decision.newLimitMicros.toString(),
					},
				});
			}
			// Approvers hear only about a request that is waiting for them; one
			// approved at once is already settled.
			if (
				!decision.instant &&
				process.env.HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_URL
			)
				await client.query(
					`INSERT INTO outbox_events
					 (id,tenant_id,destination,event_type,payload,idempotency_key)
					 VALUES($1,$2,'notification','budget-bump.requested',$3,$4)
					 ON CONFLICT DO NOTHING`,
					[
						randomUUID(),
						tenantId,
						approverNotice({
							requestId: request.id,
							userId,
							edition,
							amountMicros: input.amountMicros,
							limitMicros: state.limitMicros,
							newLimitMicros: decision.newLimitMicros,
							usedMicros: state.usedMicros,
							reason: input.reason,
						}),
						`budget-bump:${request.id}:request`,
					],
				);
			await client.query("COMMIT");
			return {
				status: 201,
				body: {
					request: serializeNumerics(finalRequest),
					instant: decision.instant,
					newLimitMicros: decision.newLimitMicros.toString(),
					approverIds: configuredApproverIds(),
				},
			};
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async actOnBump(
		tenantId: string,
		requestId: string,
		actorId: string,
		action: "approve" | "deny" | "comment" | "cancel",
		comment: string | undefined,
		expectedVersion: number,
		allowSelfApproval: boolean,
		allowManageOthers = false,
	): Promise<object> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const request = (
				await client.query(
					`SELECT * FROM budget_bump_requests
					  WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
					[tenantId, requestId],
				)
			).rows[0];
			if (!request) throw new StoreError(404, "budget bump not found");
			if (request.version !== expectedVersion)
				throw new StoreError(409, "budget bump version conflict");
			if (
				action === "approve" &&
				request.requester_id === actorId &&
				!allowSelfApproval
			)
				throw new StoreError(403, "self-approval is forbidden");
			if (action === "approve") {
				const priorApproval = await client.query(
					`SELECT 1 FROM budget_bump_actions
					  WHERE tenant_id=$1 AND request_id=$2 AND actor_id=$3 AND action='approve'
					  LIMIT 1`,
					[tenantId, requestId, actorId],
				);
				if (priorApproval.rows[0])
					throw new StoreError(
						403,
						"each approval stage requires a distinct approver",
					);
			}
			if (
				["comment", "cancel"].includes(action) &&
				request.requester_id !== actorId &&
				!allowManageOthers
			)
				throw new StoreError(403, "request ownership required");
			if (action !== "comment" && request.status !== "pending")
				throw new StoreError(409, "budget bump is not pending");
			const updated = await transitionBump(client, {
				tenantId,
				request,
				actorId,
				actorRole: allowManageOthers ? "admin" : "user",
				action,
				comment,
			});
			await client.query("COMMIT");
			return serializeNumerics(updated);
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async listBumpQueue(
		tenantId: string,
		status: "pending" | "all",
	): Promise<object[]> {
		// Waiting requests first, oldest first (the one that has waited longest);
		// then history, newest first and capped so the page stays quick.
		const result = await this.pool.query(
			`${budgetBumpDetailsSql()}
			  WHERE r.tenant_id=$1 ${status === "pending" ? "AND r.status='pending'" : ""}
			  ORDER BY CASE WHEN r.status='pending' THEN 0 ELSE 1 END,
			           CASE WHEN r.status='pending' THEN r.created_at END ASC,
			           r.created_at DESC
			  ${status === "all" ? "LIMIT 200" : ""}`,
			[tenantId],
		);
		const rows = result.rows.map(serializeNumerics) as (Record<
			string,
			unknown
		> & {
			status: string;
			scope_type: string;
			scope_id: string;
			edition?: string;
			amount_micros: string;
		})[];
		// What an approver needs to decide on a person's own request: where they
		// stand now, and what they were already given this month.
		for (const row of rows) {
			if (row.status !== "pending" || row.scope_type !== "user") continue;
			const edition: Edition =
				row.edition === "business" ? "business" : "developer";
			const state = await this.userLimitState(
				this.pool,
				tenantId,
				String(row.scope_id),
				edition,
			);
			const earlier = await this.pool.query<{ amount_micros: string }>(
				`SELECT amount_micros::text FROM budget_bump_requests
				  WHERE tenant_id=$1 AND status='approved' AND scope_type='user' AND scope_id=$2
				    AND period_type='monthly' AND (expires_at IS NULL OR expires_at>now())
				  ORDER BY created_at`,
				[tenantId, row.scope_id],
			);
			row.context = {
				limitMicros: state.limitMicros.toString(),
				startingLimitMicros: state.baseLimitMicros.toString(),
				usedMicros: state.usedMicros.toString(),
				usedPercent: percentUsed(state.usedMicros, state.limitMicros),
				newLimitMicros: (
					state.limitMicros + BigInt(row.amount_micros)
				).toString(),
				earlierApprovedMicros: earlier.rows.map((r) => r.amount_micros),
				resetsAt: state.periodEnd,
				limitsEnabled: state.enabled,
			};
		}
		return rows;
	}

	async listRequesterBumps(
		tenantId: string,
		requesterId: string,
	): Promise<object[]> {
		const result = await this.pool.query(
			`${budgetBumpDetailsSql()}
			  WHERE r.tenant_id=$1 AND r.requester_id=$2
			  ORDER BY r.created_at DESC`,
			[tenantId, requesterId],
		);
		return result.rows.map(serializeNumerics);
	}

	/**
	 * Spend, tokens and the per-model split for one person or everyone. Model
	 * calls only (tool and connector calls carry no tokens and are not a model).
	 * `days` looks back that many days; without it the window is the calendar month.
	 */
	async dashboard(
		tenantId: string,
		userId?: string,
		days?: number,
		monthStart?: string,
	): Promise<object> {
		const parameters: unknown[] = [tenantId];
		let userFilter = "";
		if (userId) {
			parameters.push(userId);
			userFilter = `AND user_id=$${parameters.length}`;
		}
		// `days` is a validated whole number, so it can sit in the text. A month
		// start the asker sent (their local 1st, within the last 32 days) is a
		// parameter; without one the month is UTC's.
		const lookback = days ? Math.min(Math.max(Math.trunc(days), 1), 366) : 0;
		const start = monthStart ? new Date(monthStart) : undefined;
		const startOk =
			start !== undefined &&
			Number.isFinite(start.getTime()) &&
			start.getTime() <= Date.now() + 86_400_000 &&
			start.getTime() >= Date.now() - 32 * 86_400_000;
		if (!lookback && startOk) parameters.push(start.toISOString());
		const sinceFor = (at: number) =>
			lookback
				? `now() - interval '${lookback} days'`
				: startOk
					? `$${at}::timestamptz`
					: "(date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')";
		const since = sinceFor(parameters.length);
		// The refusals have their own parameters: the month start sent goes
		// with them too, or the count (and the whole page) fails.
		const denialParameters: unknown[] = userId
			? [tenantId, userId]
			: [tenantId];
		if (!lookback && startOk) denialParameters.push(start.toISOString());
		const unpriced =
			"count(*) FILTER (WHERE price_snapshot_id IS NULL AND reported_cost_basis IS DISTINCT FROM 'table' AND NOT local_model)::text unpriced_requests";
		const [totals, breakdown, byDay, denials] = await Promise.all([
			this.pool.query(
				`SELECT COALESCE(sum(actual_input_tokens),sum(estimated_input_tokens),0)::text input_tokens,
				        COALESCE(sum(actual_output_tokens),sum(estimated_output_tokens),0)::text output_tokens,
				        COALESCE(sum(cost_micros),0)::text cost_micros,
				        COALESCE(sum(cost_micros) FILTER (WHERE cloud_run_id IS NOT NULL),0)::text cloud_cost_micros,
				        (count(*) FILTER (WHERE cloud_run_id IS NOT NULL))::text cloud_requests,
				        (count(DISTINCT cloud_run_id))::text cloud_runs,
				        ${unpriced}
				   FROM usage_events WHERE tenant_id=$1 ${userFilter}
				    AND feature_kind IS NULL AND occurred_at >= ${since}`,
				parameters,
			),
			this.pool.query(
				`SELECT provider_id,${canonicalModelSql("model_id")} AS model_id,sum(cost_micros)::text cost_micros,
				        count(*)::text requests,
				        COALESCE(sum(actual_input_tokens),sum(estimated_input_tokens),0)::text input_tokens,
				        COALESCE(sum(actual_output_tokens),sum(estimated_output_tokens),0)::text output_tokens,
				        ${unpriced}
				   FROM usage_events WHERE tenant_id=$1 ${userFilter}
				    AND feature_kind IS NULL AND occurred_at >= ${since}
				  GROUP BY provider_id,2 ORDER BY sum(cost_micros) DESC`,
				parameters,
			),
			// One row per UTC day and model, for the daily chart and each model's own.
			this.pool.query(
				`SELECT to_char(date_trunc('day',occurred_at AT TIME ZONE 'UTC'),'YYYY-MM-DD') AS day,
				        provider_id,${canonicalModelSql("model_id")} AS model_id,
				        COALESCE(sum(cost_micros),0)::text cost_micros,
				        count(*)::text requests,
				        (COALESCE(sum(actual_input_tokens),sum(estimated_input_tokens),0)
				         + COALESCE(sum(actual_output_tokens),sum(estimated_output_tokens),0))::text tokens
				   FROM usage_events WHERE tenant_id=$1 ${userFilter}
				    AND feature_kind IS NULL AND occurred_at >= ${since}
				  GROUP BY 1,2,3 ORDER BY 1`,
				parameters,
			),
			// One person's refusals when the figures are theirs, so the share of
			// their calls is theirs too.
			this.pool.query(
				`SELECT count(*)::text count FROM audit_events
				  WHERE tenant_id=$1 AND outcome='denied'
				    ${userId ? "AND actor_id=$2" : ""}
				    AND occurred_at >= ${sinceFor(denialParameters.length)}`,
				denialParameters,
			),
		]);
		const dayRows = byDay.rows as Array<{
			day: string;
			provider_id: string;
			model_id: string;
			cost_micros: string;
			requests: string;
			tokens: string;
		}>;
		const add = (a: string, b: string) => (BigInt(a) + BigInt(b)).toString();
		const perDay = new Map<
			string,
			{ day: string; cost_micros: string; requests: string; tokens: string }
		>();
		for (const row of dayRows) {
			const seen = perDay.get(row.day);
			perDay.set(
				row.day,
				seen
					? {
							day: row.day,
							cost_micros: add(seen.cost_micros, row.cost_micros),
							requests: add(seen.requests, row.requests),
							tokens: add(seen.tokens, row.tokens),
						}
					: {
							day: row.day,
							cost_micros: row.cost_micros,
							requests: row.requests,
							tokens: row.tokens,
						},
			);
		}
		return {
			period: lookback ? `${lookback}d` : "month",
			totals: serializeNumerics(totals.rows[0]),
			breakdown: breakdown.rows.map((row) => {
				const item = serializeNumerics(row) as {
					provider_id: string;
					model_id: string;
				};
				return {
					...item,
					daily: dayRows
						.filter(
							(day) =>
								day.provider_id === item.provider_id &&
								day.model_id === item.model_id,
						)
						.map(({ day, cost_micros, requests, tokens }) => ({
							day,
							cost_micros,
							requests,
							tokens,
						})),
				};
			}),
			daily: [...perDay.values()],
			denials: denials.rows[0]?.count ?? "0",
			privacy:
				"Operational identifiers and counters only; transcript, message, and tool bodies are not stored.",
		};
	}

	async csv(tenantId: string): Promise<string> {
		const rows = (
			await this.pool.query(
				`SELECT occurred_at,user_id,team_id,project_id,run_id,model_id,provider_id,
				        actual_input_tokens,actual_output_tokens,cache_read_tokens,cost_micros,currency
				   FROM usage_events WHERE tenant_id=$1 ORDER BY occurred_at`,
				[tenantId],
			)
		).rows;
		const headers = Object.keys(
			rows[0] ?? {
				occurred_at: "",
				user_id: "",
				team_id: "",
				project_id: "",
				run_id: "",
				model_id: "",
				provider_id: "",
				actual_input_tokens: "",
				actual_output_tokens: "",
				cache_read_tokens: "",
				cost_micros: "",
				currency: "",
			},
		);
		return [
			headers.join(","),
			...rows.map((row) =>
				headers.map((header) => csvCell(row[header])).join(","),
			),
		].join("\n");
	}

	/**
	 * What a call is expected to cost, from the price effective now. The price
	 * is found the same way usage ingestion finds it (the model's name read
	 * through `canonicalModelSql`), so a model priced as `claude-opus-5-5` also
	 * prices `databricks-claude-opus-5-5`; matching on the exact id only used to
	 * refuse those. `cacheReadTokens` are part of the input and billed at the
	 * cache rate. When no price exists the call is either refused (the default)
	 * or, with `allowUnpriced`, allowed at a reserve of 0.
	 */
	private async estimateCost(
		client: pg.PoolClient,
		tenantId: string,
		providerId: string,
		modelId: string,
		inputTokens: number,
		outputTokens: number,
		cacheReadTokens = 0,
		allowUnpriced = false,
	): Promise<{ micros: bigint; priced: boolean }> {
		const price = await findPrice(
			client,
			tenantId,
			providerId,
			modelId,
			undefined,
			inputTokens,
			"standard",
		);
		if (!price) {
			if (allowUnpriced) return { micros: 0n, priced: false };
			throw new StoreError(
				503,
				"price snapshot unavailable; hosted request denied",
			);
		}
		return {
			micros: tokenCost(inputTokens, outputTokens, cacheReadTokens, 0, price),
			priced: true,
		};
	}
}

type UserLimitState = {
	edition: Edition;
	settings: EditionLimits & { version: number };
	enabled: boolean;
	baseLimitMicros: bigint;
	approvedBumpMicros: bigint;
	limitMicros: bigint;
	spentMicros: bigint;
	reservedMicros: bigint;
	usedMicros: bigint;
	periodStart: string;
	periodEnd: string;
	source: "edition" | "user-policy";
};

/** An HTTP answer for a request for more usage. Refusals carry a body the
 * client can read (a code and numbers), not just a message. */
export type UsageRequestResult = {
	status: number;
	body: Record<string, unknown>;
};

async function writeAudit(
	client: pg.PoolClient,
	input: {
		tenantId: string;
		actorId: string;
		actorRole?: "admin" | "user";
		action: string;
		resourceId: string;
		outcome?: string;
		metadata?: Record<string, string | number | boolean>;
	},
): Promise<void> {
	await client.query(
		`INSERT INTO audit_events
		 (tenant_id,id,actor_id,actor_role,action,resource_type,resource_id,outcome,metadata)
		 VALUES($1,$2,$3,$4,$5,'usage-limits',$6,$7,$8)`,
		[
			input.tenantId,
			randomUUID(),
			input.actorId,
			input.actorRole ?? "admin",
			input.action,
			input.resourceId,
			input.outcome ?? "success",
			input.metadata ?? {},
		],
	);
}

function configuredApproverIds(): string[] {
	return (process.env.HITCHQUILL_BUDGET_APPROVER_IDS ?? "")
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
}

type BudgetBumpRow = Record<string, unknown> & {
	id: string;
	status: string;
	current_stage: number;
	required_stages: number;
};

async function transitionBump(
	client: pg.PoolClient,
	input: {
		tenantId: string;
		request: BudgetBumpRow;
		actorId: string;
		actorRole: "user" | "admin" | "service";
		action: "approve" | "deny" | "comment" | "cancel";
		comment?: string;
		completeApproval?: boolean;
		metadata?: Record<string, string | number | boolean>;
	},
): Promise<Record<string, unknown>> {
	let status = input.request.status;
	let stage = input.request.current_stage;
	if (input.action === "deny") status = "denied";
	if (input.action === "cancel") status = "cancelled";
	if (input.action === "approve") {
		if (input.completeApproval || stage >= input.request.required_stages)
			status = "approved";
		else stage++;
	}
	await client.query(
		`INSERT INTO budget_bump_actions
		 (tenant_id,id,request_id,actor_id,actor_role,action,stage,comment,metadata)
		 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
		[
			input.tenantId,
			randomUUID(),
			input.request.id,
			input.actorId,
			input.actorRole,
			input.action,
			input.request.current_stage,
			input.comment,
			input.metadata ?? {},
		],
	);
	const updated = (
		await client.query(
			`UPDATE budget_bump_requests
			    SET status=$3,current_stage=$4,version=version+1,updated_at=now()
			  WHERE tenant_id=$1 AND id=$2 RETURNING *`,
			[input.tenantId, input.request.id, status, stage],
		)
	).rows[0];
	await client.query(
		`INSERT INTO audit_events
		 (tenant_id,id,actor_id,actor_role,action,resource_type,resource_id,
		  outcome,metadata)
		 VALUES($1,$2,$3,$4,$5,'budget-bump',$6,'success',$7)`,
		[
			input.tenantId,
			randomUUID(),
			input.actorId,
			input.actorRole,
			`budget-bump.${input.action}`,
			input.request.id,
			input.metadata ?? {},
		],
	);
	if (process.env.HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_URL)
		await client.query(
			`INSERT INTO outbox_events
			 (id,tenant_id,destination,event_type,payload,idempotency_key)
			 VALUES($1,$2,'notification','budget-bump.changed',$3,$4)
			 ON CONFLICT DO NOTHING`,
			[
				randomUUID(),
				input.tenantId,
				{
					requestId: input.request.id,
					actorId: input.actorId,
					action: input.action,
					status: updated.status,
					version: updated.version,
					...input.metadata,
				},
				`budget-bump:${input.request.id}:${updated.version}`,
			],
		);
	return updated;
}

function budgetBumpDetailsSql(): string {
	return `SELECT r.*,
		COALESCE((
			SELECT jsonb_agg(jsonb_build_object(
				'id',a.id,'actorId',a.actor_id,'actorRole',a.actor_role,
				'action',a.action,'stage',a.stage,'comment',a.comment,
				'metadata',a.metadata,'createdAt',a.created_at
			) ORDER BY a.created_at,CASE WHEN a.action='request' THEN 0 ELSE 1 END,a.id)
			FROM budget_bump_actions a
			WHERE a.tenant_id=r.tenant_id AND a.request_id=r.id
		),'[]'::jsonb) AS actions
		FROM budget_bump_requests r`;
}

export class StoreError extends Error {
	constructor(
		readonly statusCode: number,
		message: string,
	) {
		super(message);
	}
}

/**
 * One model, however the gateway names it: `gpt-6-sol`, `databricks-gpt-6-sol`
 * and a workspace's own `team_gpt-6-sol` are the same model and the
 * same price. SQL form of the comparison, for a column or a typed parameter.
 */
export const canonicalModelSql = (expression: string) =>
	// The gateway reports the model it ran under many spellings: a cloud
	// inference id (`global.anthropic.claude-opus-5-5`), a vendor path
	// (`deepseek-ai/DeepSeek-V4.1-Flash`), dotted versions (`gpt-5.4-2026-03-05`).
	// Cloud and vendor prefixes go, `_` and `.` read as `-`, and so do the
	// gateway's own prefixes, any workspace prefix in front of a known model
	// family (`team-gpt-6-sol`), and a leading `meta-`.
	`regexp_replace(regexp_replace(translate(regexp_replace(regexp_replace(lower(${expression}),'^((global|us|eu|apac|jp|au|us-gov)\\.)?(anthropic|openai|google|meta|amazon|xai)\\.',''),'^[a-z0-9-]+/',''),'_.','--'),'^(databricks-|system-ai-)?(meta-)?',''),'^[a-z0-9-]*-((claude|gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|qwen|mistral|mixtral)([-0-9]|$))','\\1')`;

/**
 * A price applies to a model when its (normalised) name is the model's name or
 * the start of it at a word boundary: `claude-opus-5-5` prices
 * `claude-opus-5-5-20260101` and `claude-opus-5-5-eu`, but not `claude-opus-5-50`.
 * The longest such name wins. `model` is the event's model, `price` a price row's.
 */
const priceMatchSql = (model: string) => {
	const event = canonicalModelSql(model);
	const price = canonicalModelSql("model_id");
	return {
		where: `(model_id = ${model} OR ${price} = ${event} OR starts_with(${event}, ${price} || '-'))`,
		order: `(model_id = ${model}) DESC, length(${price}) DESC, effective_at DESC`,
	};
};

const normalizedTier = (tier?: string | null): string => {
	const value = tier?.trim().toLowerCase();
	return !value || value === "default" ? "standard" : value;
};

type PriceMicros = {
	id?: string;
	input_micros_per_million: string;
	output_micros_per_million: string;
	cache_read_micros_per_million: string;
	cache_write_micros_per_million: string;
};

/**
 * The rate row that covers one call: the model (however the gateway spells
 * it), the service tier it ran at, whether the prompt was long enough for the
 * long-context rates, and the date. `at` is undefined for "now". A long
 * prompt takes the model's long-context row; a model with only an ordinary
 * row has one rate for every prompt size, so that row covers it too, and
 * `exact` says it was not made for the call. No row means the table does not
 * carry the model or tier; callers decide what that means.
 */
async function findPrice(
	db: Db,
	tenantId: string,
	providerId: string,
	modelId: string,
	at: string | undefined,
	inputTokens: number,
	serviceTier: string,
): Promise<FoundPrice | undefined> {
	const match = priceMatchSql("$3::text");
	const row = (
		await db.query<PriceMicros & { id: string; exact: boolean }>(
			`SELECT id,input_micros_per_million,output_micros_per_million,
			        cache_read_micros_per_million,cache_write_micros_per_million,
			        (context_length=$4) AS exact
			   FROM price_snapshots
			  WHERE tenant_id=$1 AND provider_id=$2 AND ${match.where}
			    AND context_length IN ($4,'short') AND service_tier=$5
			    AND effective_at <= COALESCE($6::timestamptz, now())
			    AND (expires_at IS NULL OR expires_at > COALESCE($6::timestamptz, now()))
			  ORDER BY (context_length=$4) DESC, ${match.order} LIMIT 1`,
			[
				tenantId,
				providerId,
				modelId,
				inputTokens > LONG_CONTEXT_INPUT_TOKENS ? "long" : "short",
				serviceTier,
				at ?? null,
			],
		)
	).rows[0];
	return row;
}

type FoundPrice = PriceMicros & { id: string; exact: boolean };

/**
 * What a stored call costs. The rate row decides when there is one. When the
 * table has no row for the call (a model, tier or prompt size it does not
 * carry), the app's own figure is used if it sent one, since the app prices
 * from the full Databricks rate card; with neither, public list rates. A call
 * is never left at $0, which the Library never does either.
 */
function priceEvent(
	price: FoundPrice | undefined,
	modelId: string,
	call: {
		inputTokens: number;
		outputTokens: number;
		cacheRead: number;
		cacheWrite: number;
		cacheWrite1h: number;
		serviceTier: string;
	},
	reported: { micros?: number; basis?: string },
): { cost: bigint; own: bigint } {
	const own = ownCost(price, modelId, call);
	// The app's figure is the call's cost: it is the number the person already
	// saw on the chat and in the Library, priced from the rate card or, without
	// one, from these very rows (GET /v1/prices), so every view agrees. The
	// server's own figure stays beside it (`own`) to show where the two differ.
	// An absurd figure (over 100x the server's) is a bug or tampering, not a
	// rate.
	const fromCard =
		reported.micros !== undefined &&
		Number.isSafeInteger(reported.micros) &&
		reported.micros >= 0 &&
		BigInt(reported.micros) <= own * 100n + 1_000_000n;
	return {
		cost: fromCard ? BigInt(reported.micros as number) : own,
		own,
	};
}

/** What the server's own rate rows say a call costs: the row made for its
 * size and tier, else (a row for ordinary prompts standing in for a long one is
 * still the model's rate) the ordinary row, else public list rates. */
function ownCost(
	price: FoundPrice | undefined,
	modelId: string,
	call: {
		inputTokens: number;
		outputTokens: number;
		cacheRead: number;
		cacheWrite: number;
		cacheWrite1h: number;
	},
): bigint {
	const fromRow = price
		? tokenCost(
				call.inputTokens,
				call.outputTokens,
				call.cacheRead,
				call.cacheWrite,
				price,
				call.cacheWrite1h,
			)
		: undefined;
	if (fromRow !== undefined) return fromRow;
	const tokens = {
		inputTokens: call.inputTokens,
		outputTokens: call.outputTokens,
		cachedInputTokens: call.cacheRead,
		cacheWriteTokens: call.cacheWrite,
		cacheWrite1hTokens: call.cacheWrite1h,
	};
	return callCostMicros(
		toMicroRates(ratesForCall(tokens, modelId, []).rates),
		tokens,
	);
}

function tokenCost(
	input: number,
	output: number,
	cacheRead: number,
	cacheWrite: number,
	price: {
		input_micros_per_million: string;
		output_micros_per_million: string;
		cache_read_micros_per_million: string;
		cache_write_micros_per_million: string;
	},
	cacheWrite1h = 0,
): bigint {
	// The one shared formula (packages/core/src/pricing.ts) prices every call, so
	// the chat panel, the Library and this server cannot drift apart. `input` is
	// the whole prompt: cached tokens are billed at their own rates, and the
	// 1-hour part of a cache write at 1.6x the stored 5-minute rate.
	return callCostMicros(
		{
			input: BigInt(price.input_micros_per_million),
			output: BigInt(price.output_micros_per_million),
			cacheRead: BigInt(price.cache_read_micros_per_million),
			cacheWrite: BigInt(price.cache_write_micros_per_million),
		},
		{
			inputTokens: input,
			outputTokens: output,
			cachedInputTokens: cacheRead,
			cacheWriteTokens: cacheWrite,
			cacheWrite1hTokens: cacheWrite1h,
		},
	);
}

/** Usage past retention goes in short transactions, so a large backlog never
 * holds its locks (or one long snapshot) for the whole delete. */
const USAGE_RETENTION_BATCH = 5_000;
/** Batches one maintenance tick may take; the next tick goes on from there. */
const USAGE_RETENTION_BATCHES_PER_TICK = 20;

/** Deletes expired usage oldest first and returns how many rows went. Call it
 * outside a transaction: each batch commits by itself. */
async function deleteExpiredUsage(client: pg.PoolClient): Promise<number> {
	const days = positiveInteger(
		process.env.HITCHQUILL_USAGE_RETENTION_DAYS,
		400,
	);
	let deleted = 0;
	for (let batch = 0; batch < USAGE_RETENTION_BATCHES_PER_TICK; batch += 1) {
		// Every replica does this each minute: one skips the rows another is
		// already deleting instead of waiting for them.
		const result = await client.query(
			`DELETE FROM usage_events WHERE ctid = ANY(ARRAY(
			   SELECT ctid FROM usage_events
			    WHERE occurred_at < now()-($1::text||' days')::interval
			    ORDER BY occurred_at LIMIT $2
			    FOR UPDATE SKIP LOCKED))`,
			[days, USAGE_RETENTION_BATCH],
		);
		const count = result.rowCount ?? 0;
		deleted += count;
		if (count < USAGE_RETENTION_BATCH) break;
	}
	return deleted;
}

async function ensureTenant(
	client: pg.PoolClient,
	tenantId: string,
): Promise<void> {
	await client.query(
		"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
		[tenantId],
	);
}

function periodBoundsSql(policy: Record<string, unknown>): {
	start: string;
	end: string;
} {
	const now = new Date();
	if (policy.period_type === "custom") {
		if (!policy.period_start || !policy.period_end)
			throw new StoreError(500, "custom budget period is incomplete");
		return {
			start: String(policy.period_start),
			end: String(policy.period_end),
		};
	}
	const timezone = String(policy.timezone ?? "UTC");
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", {
			timeZone: timezone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		})
			.formatToParts(now)
			.filter((part) => part.type !== "literal")
			.map((part) => [part.type, Number(part.value)]),
	) as Record<"year" | "month" | "day", number>;
	if (policy.period_type === "daily") {
		const start = zonedDateToUtc(parts.year, parts.month, parts.day, timezone);
		const tomorrow = new Date(
			Date.UTC(parts.year, parts.month - 1, parts.day + 1),
		);
		const end = zonedDateToUtc(
			tomorrow.getUTCFullYear(),
			tomorrow.getUTCMonth() + 1,
			tomorrow.getUTCDate(),
			timezone,
		);
		return {
			start: start.toISOString(),
			end: end.toISOString(),
		};
	}
	const start = zonedDateToUtc(parts.year, parts.month, 1, timezone);
	const next = new Date(Date.UTC(parts.year, parts.month, 1));
	return {
		start: start.toISOString(),
		end: zonedDateToUtc(
			next.getUTCFullYear(),
			next.getUTCMonth() + 1,
			1,
			timezone,
		).toISOString(),
	};
}

function zonedDateToUtc(
	year: number,
	month: number,
	day: number,
	timezone: string,
): Date {
	let candidate = Date.UTC(year, month - 1, day);
	for (let iteration = 0; iteration < 3; iteration++) {
		const parts = Object.fromEntries(
			new Intl.DateTimeFormat("en-CA", {
				timeZone: timezone,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hourCycle: "h23",
			})
				.formatToParts(new Date(candidate))
				.filter((part) => part.type !== "literal")
				.map((part) => [part.type, Number(part.value)]),
		) as Record<string, number>;
		const represented = Date.UTC(
			parts.year ?? year,
			(parts.month ?? month) - 1,
			parts.day ?? day,
			parts.hour ?? 0,
			parts.minute ?? 0,
			parts.second ?? 0,
		);
		const wanted = Date.UTC(year, month - 1, day);
		candidate += wanted - represented;
	}
	return new Date(candidate);
}

function scopePredicate(scope: string, parameter: number): string {
	if (scope === "organization") return `$${parameter}=$${parameter}`;
	const column: Record<string, string> = {
		user: "user_id",
		team: "team_id",
		project: "project_id",
		provider: "provider_id",
		model: "model_id",
	};
	return `${column[scope] ?? "user_id"}=$${parameter}`;
}

function reservationScopePredicate(scope: string, parameter: number): string {
	if (scope === "organization") return `$${parameter}=$${parameter}`;
	const column: Record<string, string> = {
		user: "user_id",
		team: "team_id",
		project: "project_id",
		provider: "provider_id",
		model: "model_id",
	};
	return `${column[scope] ?? "user_id"}=$${parameter}`;
}

function serializeNumerics<T>(value: T): T {
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>).map(([key, item]) => [
			key,
			typeof item === "bigint" ? item.toString() : item,
		]),
	) as T;
}

function csvCell(value: unknown): string {
	const text = value === null || value === undefined ? "" : String(value);
	return `"${text.replaceAll('"', '""')}"`;
}

function positiveInteger(value: string | undefined, fallback: number): number {
	const parsed = Number(value ?? fallback);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const usageMathForTesting = {
	tokenCost,
	periodBoundsSql,
};
