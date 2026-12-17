/**
 * Unity Catalog tables HitchQuill reads costs and rates from. A workspace has
 * none of these by default; an organisation that keeps such tables names them
 * (through the app's settings, which the app passes as these variables). An
 * unset table switches its lookup off.
 *
 * - cost history: dated per-model rates (model_name, service_tier,
 *   context_length, request_date, input/cached_input/cache_writes/output
 *   cost per 1M).
 * - model pricing: undated rates by model pattern (model_pattern,
 *   service_tier, input/cache_read/cache_write/output per 1M, priority).
 * - request costs: the calculated cost of each request
 *   (databricks_request_id, model_name, service_tier, total_cost and token
 *   counts).
 */
export type DatabricksCostTables = {
	costHistory: string;
	modelPricing: string;
	requestCosts: string;
};

/** catalog.schema.table, or fewer parts: interpolated into SQL, so nothing else. */
const TABLE_NAME = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){0,2}$/;

function tableName(value: string | undefined): string {
	const trimmed = value?.trim() ?? "";
	return TABLE_NAME.test(trimmed) ? trimmed : "";
}

export function databricksCostTables(
	env: NodeJS.ProcessEnv = process.env,
): DatabricksCostTables {
	return {
		costHistory: tableName(env.HITCHQUILL_DATABRICKS_COST_HISTORY_TABLE),
		modelPricing: tableName(env.HITCHQUILL_DATABRICKS_MODEL_PRICING_TABLE),
		requestCosts: tableName(env.HITCHQUILL_DATABRICKS_REQUEST_COST_TABLE),
	};
}
