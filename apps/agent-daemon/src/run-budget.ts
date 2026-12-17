/**
 * Soft per-run budget (`hitchquill.cost.runBudgetUsd`, HITCHQUILL_RUN_BUDGET_USD).
 * Prices calls with the same Databricks model rate table the Library's Usage
 * tab uses (`hitchquill.provider.databricksSqlWarehouseId`), matched the same
 * way; approximate public list rates per model family are only the fallback
 * for a model the table does not cover (or before it has loaded).
 * Exceeding the budget never stops a run: it posts one warning notice
 * (shown in the chat's status banner).
 */

import {
	familyRates,
	type ModelPrice,
	matchModelPrice,
	priceCall,
	priceRun,
	ratesForCall,
} from "@hitchquill/core/pricing";

/** A Databricks model-rate row, as `ProviderRuntime.listModelPrices` returns.
 * The arithmetic and the matching live in @hitchquill/core/pricing, shared with the
 * Library and the admin figures, so all three price a call identically. */
export type { ModelPrice };
export { matchModelPrice };

let loadedPrices: ModelPrice[] | undefined;
let loadingPrices: Promise<void> | undefined;
let failedAt = 0;
/** After a failed load the table is asked for again, but not on every run. */
const PRICE_RETRY_MS = 60_000;

/** Starts loading the rate table; later calls are no-ops while it loads or once
 * it has loaded. A load that failed (the workspace was briefly unreachable) is
 * tried again after a minute, instead of leaving every cost estimate on list
 * rates until the daemon restarts. */
export function primeBudgetPrices(
	load: () => Promise<ModelPrice[]>,
	now = Date.now(),
): void {
	if (loadingPrices) return;
	if (failedAt && now - failedAt < PRICE_RETRY_MS) return;
	loadingPrices = load()
		.then((prices) => {
			loadedPrices = prices;
			failedAt = 0;
		})
		.catch(() => {
			// Estimates fall back to list rates meanwhile.
			loadedPrices ??= [];
			failedAt = now;
			loadingPrices = undefined;
		});
}

/** The rate table as loaded, for pricing a call the way the run does. */
export function loadedBudgetPrices(): ModelPrice[] | undefined {
	return loadedPrices;
}

/** Test hook. */
export function resetBudgetPrices(prices?: ModelPrice[]): void {
	failedAt = 0;
	loadedPrices = prices;
	loadingPrices = prices ? Promise.resolve() : undefined;
}

type CallUsage = {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	cacheWriteTokens?: number;
	model?: string;
	serviceTier?: string;
	/** Part of cacheWriteTokens written with the 1-hour TTL. */
	cacheWrite1hTokens?: number;
};

/**
 * What a model costs per million tokens in and out, for showing next to the
 * model in a list: the workspace's rate card when it has loaded and covers the
 * model, else the family list rate; nothing for a model neither knows.
 */
export function listedModelRate(
	model: string,
):
	| { input: number; output: number; basis: "billing" | "estimate" }
	| undefined {
	const price = loadedPrices?.length
		? matchModelPrice(model, loadedPrices)
		: null;
	if (price)
		return {
			input: price.inputPerMillion,
			output: price.outputPerMillion,
			basis: "billing",
		};
	const family = familyRates(model);
	return family
		? { input: family.input, output: family.output, basis: "estimate" }
		: undefined;
}

/** Extra US dollars per token of writing a prompt prefix to the cache over
 * reading it back: what each rebuilt token of a broken cache costs. 0 for
 * providers that bill no cache writes. */
export function cacheRebuildPremiumUsd(
	call: CallUsage,
	fallbackModel?: string,
	prices: ModelPrice[] | undefined = loadedPrices,
): number {
	const { rates } = ratesForCall(call, call.model ?? fallbackModel, prices);
	return rates.cacheWrite > 0
		? Math.max(0, rates.cacheWrite - rates.cacheRead) / 1_000_000
		: 0;
}

export function approximateCallCostUsd(
	call: CallUsage,
	fallbackModel?: string,
	prices: ModelPrice[] | undefined = loadedPrices,
): number {
	return priceCall(call, fallbackModel, prices).usd;
}

export function approximateRunCostUsd(usage: {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	cacheWriteTokens?: number;
	model?: string;
	calls?: CallUsage[];
}): number {
	return estimateRunCost(usage).cost;
}

/** Run cost and whether every call was priced from the Databricks table. */
export function estimateRunCost(
	usage: Parameters<typeof approximateRunCostUsd>[0],
	prices: ModelPrice[] | undefined = loadedPrices,
): { cost: number; databricks: boolean } {
	const run = priceRun(usage, prices);
	return { cost: run.usd, databricks: run.listCalls === 0 };
}

export function runBudgetUsd(env: NodeJS.ProcessEnv = process.env): number {
	const value = Number(env.HITCHQUILL_RUN_BUDGET_USD);
	return Number.isFinite(value) && value > 0 ? value : 0;
}

const usd = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 2,
});

const warnedRuns = new Set<string>();

/** The warning to post once a run's estimate crosses the budget, if it just
 * did. `warned` tracks runs already warned. */
export function runBudgetNotice(
	runId: string,
	usage: Parameters<typeof approximateRunCostUsd>[0],
	warned: Set<string> = warnedRuns,
	budget = runBudgetUsd(),
	prices: ModelPrice[] | undefined = loadedPrices,
): { message: string; costUsd: number; budgetUsd: number } | undefined {
	if (!budget || warned.has(runId)) return undefined;
	const { cost, databricks } = estimateRunCost(usage, prices);
	if (cost <= budget) return undefined;
	warned.add(runId);
	if (warned.size > 500) {
		const oldest = warned.values().next().value;
		if (oldest !== undefined) warned.delete(oldest);
	}
	return {
		message: `This run has used about ${usd.format(cost)}, over its ${usd.format(budget)} budget. It keeps running; stop it or narrow the task if that is unexpected. (${databricks ? "Estimate from Databricks model rates" : "Estimate; some calls use list rates"}; change it in hitchquill.cost.runBudgetUsd.)`,
		costUsd: Math.round(cost * 100) / 100,
		budgetUsd: budget,
	};
}

/** Multiple of the budget at which a run is stopped; 0 never stops one. */
export function runBudgetStopMultiple(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const value = Number(env.HITCHQUILL_RUN_BUDGET_STOP_MULTIPLE);
	return Number.isFinite(value) && value >= 1 ? value : 0;
}

/** The reason to stop a run whose estimate has reached the stop multiple of
 * its budget, or undefined while it is still under. */
export function runBudgetStopReason(
	usage: Parameters<typeof approximateRunCostUsd>[0],
	budget = runBudgetUsd(),
	multiple = runBudgetStopMultiple(),
	prices: ModelPrice[] | undefined = loadedPrices,
): string | undefined {
	if (!budget || !multiple) return undefined;
	const { cost } = estimateRunCost(usage, prices);
	if (cost < budget * multiple) return undefined;
	return `Stopped: this run reached about ${usd.format(cost)}, ${multiple}x its ${usd.format(budget)} budget (hitchquill.cost.stopAtBudgetMultiple). Send a message to continue.`;
}
