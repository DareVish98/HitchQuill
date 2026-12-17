/**
 * What a model call costs: ONE place. The chat panel (the agent daemon), the
 * Library's Usage tab (the extension) and the admin figures (the control plane)
 * each used to price calls with their own copy of this arithmetic, and the
 * copies drifted: one billed 1-hour cache writes at 1.6x and another did not,
 * one dropped a run it could not price and another fell back to list rates. The
 * same person's spend read $9.34, $5.83 and $8.11.
 *
 * Everything here is pure and has no dependencies, so all three can import it.
 * Money is worked out in whole micro-dollars (1 USD = 1,000,000 micros) with
 * integers, so adding calls in a different order, or in a different program,
 * gives the same total.
 */

/** A row of the model rate table as Databricks lists it (US dollars per million). */
export type ModelPrice = {
	modelPattern: string;
	serviceTier: string;
	contextLength?: string;
	effectiveDate?: string;
	inputPerMillion: number;
	cachedInputPerMillion: number;
	cacheWritePerMillion: number;
	outputPerMillion: number;
	priority: number;
	source: string;
};

/** US dollars per million tokens. `cacheWrite` is the 5-minute write rate. */
export type Rates = {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
};

/** Micro-dollars per million tokens, as whole numbers (what the server stores). */
export type MicroRates = {
	input: number | bigint;
	cacheRead: number | bigint;
	cacheWrite: number | bigint;
	output: number | bigint;
};

/** The tokens of one model call. `inputTokens` is the whole prompt: cache reads
 * and cache writes are part of it. */
export type CallTokens = {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	cacheWriteTokens?: number;
	/** The part of `cacheWriteTokens` written with the 1-hour lifetime. */
	cacheWrite1hTokens?: number;
};

/** Prompts longer than this are billed at the long-context rates. */
export const LONG_CONTEXT_INPUT_TOKENS = 272_000;

/** A 1-hour cache write costs 2x the input price against 1.25x for a 5-minute
 * one: 1.6 times the 5-minute write rate. Held as tenths so it stays exact. */
const LONG_WRITE_TENTHS = 16n;

function normalizedTier(tier: string | undefined): string {
	const normalized = tier?.toLowerCase();
	return !normalized || normalized === "default" ? "standard" : normalized;
}

/** The rate row for a model, tier, date and prompt size; null when none covers it. */
export function matchModelPrice<T extends ModelPrice = ModelPrice>(
	model: string | undefined,
	prices: readonly T[],
	serviceTier?: string,
	at?: string,
	inputTokens?: number,
): T | null {
	if (!model) return null;
	const normalized = model.toLowerCase().replace(/[._]/g, "-");
	const date = at?.slice(0, 10) ?? new Date().toISOString().slice(0, 10);
	const contextLength =
		(inputTokens ?? 0) > LONG_CONTEXT_INPUT_TOKENS ? "long" : "short";
	return (
		prices
			.filter(
				(price) =>
					normalizedTier(price.serviceTier) === normalizedTier(serviceTier) &&
					price.modelPattern.toLowerCase() !== "default" &&
					((price.contextLength ?? "short") === contextLength ||
						undatedRate(price)) &&
					(!price.effectiveDate || price.effectiveDate <= date) &&
					normalized.includes(
						price.modelPattern.toLowerCase().replace(/[._]/g, "-"),
					),
			)
			.sort(
				(a, b) =>
					a.priority - b.priority ||
					b.modelPattern.length - a.modelPattern.length ||
					(b.effectiveDate ?? "").localeCompare(a.effectiveDate ?? ""),
			)[0] ?? null
	);
}

/** Approximate public list rates by model family: used for a model the rate
 * table does not cover, so a call is never left out of a total. */
const FAMILY_RATES: Array<[RegExp, Rates]> = [
	[
		/opus[-_]?4[-_.]?[01]\b|opus[-_]?3/i,
		{ input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
	],
	[/opus/i, { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 }],
	[/sonnet/i, { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 }],
	[/haiku/i, { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 }],
	[
		/gpt[\w.-]*nano/i,
		{ input: 0.05, cacheRead: 0.005, cacheWrite: 0, output: 0.4 },
	],
	[
		/gpt[\w.-]*mini/i,
		{ input: 0.25, cacheRead: 0.025, cacheWrite: 0, output: 2 },
	],
	[
		/gpt|codex|o[1-9]/i,
		{ input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10 },
	],
	[/flash/i, { input: 0.3, cacheRead: 0.03, cacheWrite: 0, output: 2.5 }],
	[/gemini/i, { input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10 }],
];

const DEFAULT_RATES: Rates = {
	input: 3,
	cacheRead: 0.3,
	cacheWrite: 3.75,
	output: 15,
};

/** The family list rate for a model, if it is a family HitchQuill knows. */
export function familyRates(model: string): Rates | undefined {
	return FAMILY_RATES.find(([pattern]) => pattern.test(model))?.[1];
}

/** How a call's rates were found: the rate table, or the list-rate fallback. */
export type RateBasis = "table" | "list";

export function ratesOf(price: ModelPrice): Rates {
	return {
		input: price.inputPerMillion,
		cacheRead: price.cachedInputPerMillion,
		cacheWrite: price.cacheWritePerMillion,
		output: price.outputPerMillion,
	};
}

/** The rates for a call: the table row when there is one, else the family list
 * rates, else the default. Never absent, so a call is always priced; `basis`
 * says which it was. */
export function ratesForCall(
	call: CallTokens & { model?: string; serviceTier?: string },
	model: string | undefined,
	prices: readonly ModelPrice[] | undefined,
	at?: string,
): { rates: Rates; basis: RateBasis; price?: ModelPrice } {
	const name = call.model ?? model ?? "";
	const price = prices?.length
		? matchModelPrice(name, prices, call.serviceTier, at, call.inputTokens)
		: null;
	if (price) return { rates: ratesOf(price), basis: "table", price };
	return { rates: familyRates(name) ?? DEFAULT_RATES, basis: "list" };
}

/** Rates in US dollars per million as whole micro-dollars per million. */
export function toMicroRates(rates: Rates): MicroRates {
	return {
		input: Math.round(rates.input * 1_000_000),
		cacheRead: Math.round(rates.cacheRead * 1_000_000),
		cacheWrite: Math.round(rates.cacheWrite * 1_000_000),
		output: Math.round(rates.output * 1_000_000),
	};
}

function tokens(value: number | undefined): bigint {
	const whole = Number.isFinite(value) ? Math.trunc(value as number) : 0;
	return BigInt(Math.max(0, whole));
}

/**
 * The cost of one call in micro-dollars, rounded up to a whole micro. The
 * arithmetic every program shares. A cache read or write is billed at its own
 * rate and so is not also billed as plain input; a 1-hour write costs 1.6x a
 * 5-minute one; a part larger than its whole is clamped, never trusted.
 */
export function callCostMicros(rates: MicroRates, call: CallTokens): bigint {
	const input = tokens(call.inputTokens);
	const output = tokens(call.outputTokens);
	const read = tokens(call.cachedInputTokens);
	const write = tokens(call.cacheWriteTokens);
	let long = tokens(call.cacheWrite1hTokens);
	if (long > write) long = write;
	const uncached = input > read + write ? input - read - write : 0n;
	const writeRate = BigInt(rates.cacheWrite);
	// Tenths of a micro, so the 1.6x premium is exact.
	const tenths =
		10n *
			(uncached * BigInt(rates.input) +
				output * BigInt(rates.output) +
				read * BigInt(rates.cacheRead) +
				write * writeRate) +
		(LONG_WRITE_TENTHS - 10n) * long * writeRate;
	return (tenths + 9_999_999n) / 10_000_000n;
}

/** What one call cost, in US dollars: callCostMicros / 1,000,000. */
export function callCostUsd(rates: Rates, call: CallTokens): number {
	return Number(callCostMicros(toMicroRates(rates), call)) / 1_000_000;
}

/** A call priced: its cost, and whether the rate came from the table. */
export type PricedCall = {
	micros: bigint;
	usd: number;
	basis: RateBasis;
};

export function priceCall(
	call: CallTokens & { model?: string; serviceTier?: string },
	model: string | undefined,
	prices: readonly ModelPrice[] | undefined,
	at?: string,
): PricedCall {
	const { rates, basis } = ratesForCall(call, model, prices, at);
	const micros = callCostMicros(toMicroRates(rates), call);
	return { micros, usd: Number(micros) / 1_000_000, basis };
}

/** A run priced: the sum of its calls, and how many were priced from the table. */
export type PricedRun = {
	micros: bigint;
	usd: number;
	calls: number;
	/** Calls priced at list rates because the table had no row for the model. */
	listCalls: number;
	/** The run reported only its totals, so cache and tier detail is missing and
	 * the figure is a rough one. */
	aggregateOnly: boolean;
};

/**
 * What a run cost: its calls priced one by one and added. A run with no
 * per-call detail is priced as one call from its totals and says so. Never
 * returns "unpriced": a run that used tokens always has a cost, and the fields
 * say how much to trust it.
 */
export function priceRun(
	usage: CallTokens & {
		model?: string;
		modelCalls?: number;
		calls?: Array<CallTokens & { model?: string; serviceTier?: string }>;
	},
	prices: readonly ModelPrice[] | undefined,
	at?: string,
): PricedRun {
	const detailed = usage.calls?.length ? usage.calls : undefined;
	const calls = detailed ?? [usage];
	let micros = 0n;
	let listCalls = 0;
	for (const call of calls) {
		const priced = priceCall(call, usage.model, prices, at);
		micros += priced.micros;
		if (priced.basis === "list") listCalls++;
	}
	return {
		micros,
		usd: Number(micros) / 1_000_000,
		calls: calls.length,
		listCalls,
		aggregateOnly: !detailed && (usage.modelCalls ?? 1) > 1,
	};
}

/**
 * One model, one row: a model has several endpoint names (team_gpt-5_6-sol,
 * databricks-gpt-5-6-sol, gpt-5.6-sol, global.anthropic.claude-sonnet-5-5), and
 * the Usage tab groups by model, not by endpoint. Prices are still looked up by
 * the name the call was made under.
 */
export function usageModelKey(model: string): string {
	const stripped = model
		.replace(/^[a-z][a-z0-9_-]*?[_-](?=claude|gpt)/i, "")
		.replace(/^(?:[a-z]{2,6}\.)?anthropic\.(?=claude)/i, "");
	return /^(?:claude|gpt)[-_.]/i.test(stripped)
		? stripped.replace(/[._]/g, "-").toLowerCase()
		: model;
}

/** A row from the undated model-pricing table (see the daemon's
 * modelPricesStatement): it has no context-length split, so it prices both. */
export function undatedRate(price: {
	effectiveDate?: string;
	priority: number;
}): boolean {
	return price.effectiveDate === "1900-01-01" && price.priority >= 100;
}
