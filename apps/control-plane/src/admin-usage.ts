import type pg from "pg";
import { canonicalModelSql, StoreError } from "./usage-store.js";

/**
 * Aggregates for the admin Usage pages. Every query returns counters and
 * identifiers only: never prompts, messages or chat titles, which the control
 * plane does not store.
 */
export type AdminRange = { from: string; to: string };

export interface AdminUsageReader {
	overview(tenantId: string, range: AdminRange): Promise<unknown>;
	users(
		tenantId: string,
		range: AdminRange,
		sort: AdminUserSort,
	): Promise<unknown[]>;
	user(tenantId: string, userId: string, range: AdminRange): Promise<unknown>;
	models(tenantId: string, range: AdminRange): Promise<unknown[]>;
	features(tenantId: string, range: AdminRange): Promise<unknown>;
	/** The newest events across everyone (or one person), counts and identifiers only. */
	activity(
		tenantId: string,
		range: AdminRange,
		options: { userId?: string; limit: number },
	): Promise<unknown[]>;
}

export const ADMIN_USER_SORTS = [
	"cost",
	"tokens",
	"requests",
	"lastActive",
] as const;
export type AdminUserSort = (typeof ADMIN_USER_SORTS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 400;

/** Defaults to the last 30 days; rejects inverted or oversized ranges. */
export function resolveAdminRange(
	query: { from?: string; to?: string },
	now: Date,
): AdminRange {
	const to = query.to ? new Date(query.to) : now;
	const from = query.from
		? new Date(query.from)
		: new Date(to.getTime() - 30 * DAY_MS);
	if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()))
		throw new StoreError(400, "invalid date range");
	if (from >= to)
		throw new StoreError(400, "range start must be before its end");
	if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY_MS)
		throw new StoreError(400, `range may not exceed ${MAX_RANGE_DAYS} days`);
	return { from: from.toISOString(), to: to.toISOString() };
}

const INPUT = "COALESCE(actual_input_tokens,estimated_input_tokens,0)";
const OUTPUT = "COALESCE(actual_output_tokens,estimated_output_tokens,0)";
const BASE = "tenant_id=$1 AND occurred_at >= $2 AND occurred_at < $3";
/** Model calls only: tool-call events carry no tokens and would inflate counts. */
const WINDOW = `${BASE} AND feature_kind IS NULL`;

/** A model call with no price from anywhere: no server rate row and no figure
 * from the app's rate card. A call the app priced from the card is priced. */
const UNPRICED =
	"(price_snapshot_id IS NULL AND reported_cost_basis IS DISTINCT FROM 'table' AND NOT local_model)";

const num = (value: unknown): number => Number(value ?? 0);

/** One model however the gateway spells it, so its calls add up in one row. */
const MODEL = canonicalModelSql("model_id");

export class PostgresAdminUsage implements AdminUsageReader {
	constructor(private readonly pool: pg.Pool) {}

	async overview(tenantId: string, range: AdminRange) {
		const args = [tenantId, range.from, range.to];
		const [totals, daily] = await Promise.all([
			this.pool.query(
				`SELECT COALESCE(sum(cost_micros),0)::text cost_micros,
				        COALESCE(sum(${INPUT}),0)::text input_tokens,
				        COALESCE(sum(${OUTPUT}),0)::text output_tokens,
				        COALESCE(sum(cache_read_tokens),0)::text cached_tokens,
				        count(*)::text requests,
				        count(*) FILTER (WHERE ${UNPRICED})::text unpriced_requests,
				        count(*) FILTER (WHERE reported_cost_basis = 'table')::text reported_calls,
				        count(*) FILTER (WHERE reported_cost_basis = 'table'
				                           AND abs(reported_cost_micros - server_cost_micros) > 1)::text differing_calls,
				        COALESCE(sum(reported_cost_micros - server_cost_micros) FILTER (
				          WHERE reported_cost_basis = 'table'
				            AND abs(reported_cost_micros - server_cost_micros) > 1),0)::text difference_micros,
				        count(DISTINCT user_id)::text active_users
				   FROM usage_events WHERE ${WINDOW}`,
				args,
			),
			this.pool.query(
				`SELECT to_char(date_trunc('day',occurred_at AT TIME ZONE 'UTC'),'YYYY-MM-DD') AS day,
				        COALESCE(sum(cost_micros),0)::text cost_micros,
				        COALESCE(sum(${INPUT}+${OUTPUT}),0)::text tokens,
				        count(*)::text requests,
				        count(DISTINCT user_id)::text active_users
				   FROM usage_events WHERE ${WINDOW}
				  GROUP BY 1 ORDER BY 1`,
				args,
			),
		]);
		const row = totals.rows[0] ?? {};
		const input = num(row.input_tokens);
		const cached = num(row.cached_tokens);
		return {
			range,
			totals: {
				costMicros: String(row.cost_micros ?? "0"),
				inputTokens: input,
				outputTokens: num(row.output_tokens),
				cachedTokens: cached,
				requests: num(row.requests),
				unpricedRequests: num(row.unpriced_requests),
				// Totals above are the app's own prices, from the Databricks rate card.
				// This compares them with what the server's own rate rows would
				// have charged: how many calls were compared, how many differ by
				// more than a millionth of a dollar, and by how much in all (app
				// minus server). Anything but zero says the server's rows have
				// drifted from the card and need re-importing.
				costCheck: {
					comparedCalls: num(row.reported_calls),
					differingCalls: num(row.differing_calls),
					differenceMicros: String(row.difference_micros ?? "0"),
				},
				activeUsers: num(row.active_users),
				cacheHitRate: input + cached > 0 ? cached / (input + cached) : 0,
			},
			daily: daily.rows.map((day) => ({
				day: day.day,
				costMicros: String(day.cost_micros),
				tokens: num(day.tokens),
				requests: num(day.requests),
				activeUsers: num(day.active_users),
			})),
		};
	}

	async users(tenantId: string, range: AdminRange, sort: AdminUserSort) {
		const order = {
			cost: "sum(cost_micros) DESC",
			tokens: `sum(${INPUT}+${OUTPUT}) DESC`,
			requests: "count(*) DESC",
			lastActive: "max(occurred_at) DESC",
		}[sort];
		const result = await this.pool.query(
			`SELECT user_id,
			        COALESCE(sum(cost_micros),0)::text cost_micros,
			        COALESCE(sum(${INPUT}),0)::text input_tokens,
			        COALESCE(sum(${OUTPUT}),0)::text output_tokens,
			        count(*)::text requests,
			        count(*) FILTER (WHERE ${UNPRICED})::text unpriced_requests,
			        max(occurred_at) last_active,
			        (SELECT ${MODEL} FROM usage_events x
			          WHERE ${WINDOW} AND x.user_id=usage_events.user_id
			          GROUP BY 1 ORDER BY sum(cost_micros) DESC, 1 LIMIT 1) top_model,
			        COALESCE(
			          (array_agg(edition ORDER BY occurred_at DESC)
			             FILTER (WHERE edition IS NOT NULL))[1],'developer') edition
			   FROM usage_events WHERE ${WINDOW}
			  GROUP BY user_id ORDER BY ${order}, user_id LIMIT 1000`,
			[tenantId, range.from, range.to],
		);
		return result.rows.map((row) => ({
			userId: row.user_id as string,
			costMicros: String(row.cost_micros),
			inputTokens: num(row.input_tokens),
			outputTokens: num(row.output_tokens),
			requests: num(row.requests),
			unpricedRequests: num(row.unpriced_requests),
			lastActive: (row.last_active as Date).toISOString(),
			topModel: row.top_model as string,
			edition: row.edition as string,
		}));
	}

	async user(tenantId: string, userId: string, range: AdminRange) {
		const args = [tenantId, range.from, range.to, userId];
		const [daily, models, categories, features, activity] = await Promise.all([
			this.pool.query(
				`SELECT to_char(date_trunc('day',occurred_at AT TIME ZONE 'UTC'),'YYYY-MM-DD') AS day,
				        COALESCE(sum(cost_micros),0)::text cost_micros,
				        COALESCE(sum(${INPUT}+${OUTPUT}),0)::text tokens,
				        count(*)::text requests
				   FROM usage_events WHERE ${WINDOW} AND user_id=$4
				  GROUP BY 1 ORDER BY 1`,
				args,
			),
			this.pool.query(
				`SELECT ${MODEL} AS model_id,provider_id,
				        COALESCE(sum(cost_micros),0)::text cost_micros,
				        COALESCE(sum(${INPUT}+${OUTPUT}),0)::text tokens,
				        count(*)::text requests,
				        count(*) FILTER (WHERE ${UNPRICED})::text unpriced_requests
				   FROM usage_events WHERE ${WINDOW} AND user_id=$4
				  GROUP BY 1,2 ORDER BY sum(cost_micros) DESC`,
				args,
			),
			// What the person uses HitchQuill for: the task type, never the request.
			this.pool.query(
				`SELECT COALESCE(task_category,'other') AS category,
				        count(*)::text requests,
				        COALESCE(sum(cost_micros),0)::text cost_micros
				   FROM usage_events WHERE ${WINDOW} AND user_id=$4
				  GROUP BY 1 ORDER BY count(*) DESC`,
				args,
			),
			// Which connectors, skills and tools they lean on, by name and count.
			this.pool.query(
				`SELECT feature_kind, tool_id, count(*)::text calls
				   FROM usage_events
				  WHERE ${BASE} AND feature_kind IS NOT NULL AND user_id=$4
				  GROUP BY 1,2 ORDER BY count(*) DESC LIMIT 20`,
				args,
			),
			// The newest events, as counts and identifiers only (no text).
			this.pool.query(
				`SELECT occurred_at,model_id,task_category,feature_kind,tool_id,
				        auto_routed,escalated,failed,latency_ms,cost_micros,
				        (price_snapshot_id IS NULL AND reported_cost_basis IS DISTINCT FROM 'table' AND NOT local_model AND feature_kind IS NULL) AS unpriced,
				        (${INPUT}+${OUTPUT})::text tokens
				   FROM usage_events WHERE ${BASE} AND feature_kind IS NULL AND user_id=$4
				  ORDER BY occurred_at DESC LIMIT 50`,
				args,
			),
		]);
		return {
			range,
			userId,
			daily: daily.rows.map((day) => ({
				day: day.day,
				costMicros: String(day.cost_micros),
				tokens: num(day.tokens),
				requests: num(day.requests),
			})),
			models: models.rows.map((model) => ({
				modelId: model.model_id,
				providerId: model.provider_id,
				costMicros: String(model.cost_micros),
				tokens: num(model.tokens),
				requests: num(model.requests),
				unpricedRequests: num(model.unpriced_requests),
			})),
			categories: categories.rows.map((row) => ({
				category: row.category as string,
				requests: num(row.requests),
				costMicros: String(row.cost_micros),
			})),
			features: features.rows.map((row) => ({
				kind: row.feature_kind as string,
				id: (row.tool_id as string | null) ?? "unknown",
				calls: num(row.calls),
			})),
			activity: activity.rows.map((row) => ({
				at: new Date(row.occurred_at as string).toISOString(),
				kind: (row.feature_kind as string | null) ?? "model",
				modelId: row.model_id as string,
				...(row.task_category ? { category: row.task_category as string } : {}),
				...(row.tool_id ? { name: row.tool_id as string } : {}),
				tokens: num(row.tokens),
				costMicros: String(row.cost_micros),
				...(row.unpriced ? { priceUnavailable: true } : {}),
				latencyMs: row.latency_ms === null ? null : num(row.latency_ms),
				autoRouted: Boolean(row.auto_routed),
				escalated: Boolean(row.escalated),
				failed: Boolean(row.failed),
			})),
		};
	}

	async activity(
		tenantId: string,
		range: AdminRange,
		options: { userId?: string; limit: number },
	) {
		const result = await this.pool.query(
			`SELECT occurred_at,user_id,edition,model_id,provider_id,task_category,
			        feature_kind,tool_id,source,auto_routed,escalated,failed,latency_ms,
			        cost_micros,cache_read_tokens,
			        (price_snapshot_id IS NULL AND reported_cost_basis IS DISTINCT FROM 'table' AND NOT local_model AND feature_kind IS NULL) AS unpriced,
			        (${INPUT})::text input_tokens,(${OUTPUT})::text output_tokens
			   FROM usage_events
			  WHERE ${BASE} AND feature_kind IS NULL AND ($4::text IS NULL OR user_id=$4)
			  ORDER BY occurred_at DESC LIMIT $5`,
			[tenantId, range.from, range.to, options.userId ?? null, options.limit],
		);
		return result.rows.map((row) => ({
			at: new Date(row.occurred_at as string).toISOString(),
			userId: row.user_id as string,
			...(row.edition ? { edition: row.edition as string } : {}),
			kind: (row.feature_kind as string | null) ?? "model",
			modelId: row.model_id as string,
			providerId: row.provider_id as string,
			...(row.task_category ? { category: row.task_category as string } : {}),
			// `name` is the person's name (added by the route), so the
			// connector, skill or tool is `feature` here.
			...(row.tool_id ? { feature: row.tool_id as string } : {}),
			source: row.source as string,
			inputTokens: num(row.input_tokens),
			outputTokens: num(row.output_tokens),
			cachedTokens: num(row.cache_read_tokens),
			costMicros: String(row.cost_micros),
			// No price for the model: the cost is unknown, not zero.
			...(row.unpriced ? { priceUnavailable: true } : {}),
			latencyMs: row.latency_ms === null ? null : num(row.latency_ms),
			autoRouted: Boolean(row.auto_routed),
			escalated: Boolean(row.escalated),
			failed: Boolean(row.failed),
		}));
	}

	async models(tenantId: string, range: AdminRange) {
		const result = await this.pool.query(
			`SELECT ${MODEL} AS model_id,provider_id,
			        COALESCE(sum(cost_micros),0)::text cost_micros,
			        COALESCE(sum(${INPUT}+${OUTPUT}),0)::text tokens,
			        count(*)::text requests,
			        count(*) FILTER (WHERE ${UNPRICED})::text unpriced_requests,
			        avg(latency_ms) avg_latency_ms,
			        count(*) FILTER (WHERE failed)::text errors,
			        count(*) FILTER (WHERE auto_routed)::text auto_routed,
			        count(*) FILTER (WHERE escalated)::text escalations
			   FROM usage_events WHERE ${WINDOW}
			  GROUP BY 1,2 ORDER BY sum(cost_micros) DESC`,
			[tenantId, range.from, range.to],
		);
		const totalTokens = result.rows.reduce(
			(sum, row) => sum + num(row.tokens),
			0,
		);
		return result.rows.map((row) => {
			const requests = num(row.requests);
			return {
				modelId: row.model_id as string,
				providerId: row.provider_id as string,
				costMicros: String(row.cost_micros),
				tokens: num(row.tokens),
				tokenShare: totalTokens > 0 ? num(row.tokens) / totalTokens : 0,
				requests,
				unpricedRequests: num(row.unpriced_requests),
				avgLatencyMs:
					row.avg_latency_ms === null
						? null
						: Math.round(num(row.avg_latency_ms)),
				errorRate: requests > 0 ? num(row.errors) / requests : 0,
				autoRouteShare: requests > 0 ? num(row.auto_routed) / requests : 0,
				escalations: num(row.escalations),
			};
		});
	}

	async features(tenantId: string, range: AdminRange) {
		const args = [tenantId, range.from, range.to];
		const [editions, top] = await Promise.all([
			this.pool.query(
				`SELECT COALESCE(edition,'developer') edition,
				        COALESCE(sum(cost_micros),0)::text cost_micros,
				        count(*)::text requests,
				        count(DISTINCT user_id)::text users
				   FROM usage_events WHERE ${WINDOW} GROUP BY 1`,
				args,
			),
			this.pool.query(
				`SELECT feature_kind kind,tool_id id,count(*)::text calls,
				        count(DISTINCT user_id)::text users
				   FROM usage_events
				  WHERE ${BASE} AND tool_id IS NOT NULL AND feature_kind IS NOT NULL
				  GROUP BY 1,2 ORDER BY count(*) DESC LIMIT 200`,
				args,
			),
		]);
		const byKind = (kind: string) =>
			top.rows
				.filter((row) => row.kind === kind)
				.slice(0, 10)
				.map((row) => ({
					id: row.id as string,
					calls: num(row.calls),
					users: num(row.users),
				}));
		return {
			range,
			editions: editions.rows.map((row) => ({
				edition: row.edition as string,
				costMicros: String(row.cost_micros),
				requests: num(row.requests),
				users: num(row.users),
			})),
			topMcpServers: byKind("mcp"),
			topSkills: byKind("skill"),
			topTools: byKind("tool"),
		};
	}
}

const CSV_HEADER = [
	"user_id",
	"name",
	"edition",
	"cost_usd",
	"input_tokens",
	"output_tokens",
	"requests",
	"top_model",
	"last_active",
	"unpriced_requests",
];

/** CSV of the per-user table. Cells that start with a formula character are neutralised. */
export function usersCsv(
	users: Array<{
		userId: string;
		name?: string;
		edition: string;
		costMicros: string;
		inputTokens: number;
		outputTokens: number;
		requests: number;
		unpricedRequests?: number;
		topModel: string;
		lastActive: string;
	}>,
): string {
	const cell = (value: unknown) => {
		const text = String(value ?? "");
		const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
		return `"${safe.replaceAll('"', '""')}"`;
	};
	return [
		CSV_HEADER.join(","),
		...users.map((user) =>
			[
				user.userId,
				user.name ?? "",
				user.edition,
				(Number(user.costMicros) / 1_000_000).toFixed(4),
				user.inputTokens,
				user.outputTokens,
				user.requests,
				user.topModel,
				user.lastActive,
				user.unpricedRequests ?? 0,
			]
				.map(cell)
				.join(","),
		),
	].join("\n");
}
