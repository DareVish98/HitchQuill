import { describe, expect, it } from "vitest";
import {
	callCostMicros,
	callCostUsd,
	type ModelPrice,
	matchModelPrice,
	priceCall,
	priceRun,
	toMicroRates,
} from "../src/pricing.js";

// The one place a call is priced. These are the numbers the chat panel, the
// Library and the admin figures must all agree on.

const OPUS = { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 };

const row = (over: Partial<ModelPrice> = {}): ModelPrice => ({
	modelPattern: "claude-opus-5-5",
	serviceTier: "standard",
	inputPerMillion: 5,
	cachedInputPerMillion: 0.5,
	cacheWritePerMillion: 6.25,
	outputPerMillion: 25,
	priority: 1,
	source: "table",
	...over,
});

describe("one call's cost", () => {
	it("bills cache reads and writes at their own rates, not also as input", () => {
		// 1M prompt: 400k written, 600k read, nothing uncached.
		expect(
			callCostUsd(OPUS, {
				inputTokens: 1_000_000,
				outputTokens: 0,
				cachedInputTokens: 600_000,
				cacheWriteTokens: 400_000,
			}),
		).toBe(2.8); // 600k x 0.50 + 400k x 6.25
		// Plain input and output.
		expect(
			callCostUsd(OPUS, { inputTokens: 1_000_000, outputTokens: 100_000 }),
		).toBe(7.5); // 1M x 5 + 100k x 25
	});

	it("bills 1-hour cache writes at 1.6x the 5-minute rate", () => {
		const call = {
			inputTokens: 1_000_000,
			outputTokens: 0,
			cachedInputTokens: 600_000,
			cacheWriteTokens: 400_000,
		};
		expect(callCostUsd(OPUS, { ...call, cacheWrite1hTokens: 400_000 })).toBe(
			4.3,
		); // 600k x 0.50 + 400k x 6.25 x 1.6
		expect(callCostUsd(OPUS, { ...call, cacheWrite1hTokens: 100_000 })).toBe(
			3.175,
		);
	});

	it("clamps what cannot be: a 1-hour part larger than the writes, negatives, a partition larger than the prompt", () => {
		const base = {
			inputTokens: 1_000_000,
			outputTokens: 0,
			cachedInputTokens: 600_000,
			cacheWriteTokens: 400_000,
		};
		expect(callCostUsd(OPUS, { ...base, cacheWrite1hTokens: 9e9 })).toBe(4.3);
		expect(callCostUsd(OPUS, { ...base, cacheWrite1hTokens: -5 })).toBe(2.8);
		// Reads and writes that add up to more than the prompt leave no plain
		// input; they are still billed at their own rates.
		expect(
			callCostUsd(OPUS, {
				inputTokens: 1_000,
				outputTokens: 0,
				cachedInputTokens: 800,
				cacheWriteTokens: 800,
			}),
		).toBe(0.0054); // 800 x 0.50/M + 800 x 6.25/M
		expect(
			callCostUsd(OPUS, { inputTokens: Number.NaN, outputTokens: 1 }),
		).toBe(0.000025);
	});

	it("rounds each call up to a whole micro-dollar, so any order of adding gives the same total", () => {
		const micros = toMicroRates(OPUS);
		expect(callCostMicros(micros, { inputTokens: 1, outputTokens: 0 })).toBe(
			5n,
		);
		expect(callCostMicros(micros, { inputTokens: 0, outputTokens: 0 })).toBe(
			0n,
		);
		const calls = Array.from({ length: 50 }, (_, i) => ({
			inputTokens: 1_000 + i,
			outputTokens: 10 + i,
			cachedInputTokens: 200,
			cacheWriteTokens: 50,
		}));
		const forward = calls.reduce(
			(sum, call) => sum + callCostMicros(micros, call),
			0n,
		);
		const backward = [...calls]
			.reverse()
			.reduce((sum, call) => sum + callCostMicros(micros, call), 0n);
		expect(forward).toBe(backward);
	});
});

describe("which rates a call is priced at", () => {
	it("uses the table row, and its long-context row above 272k tokens", () => {
		const prices = [
			row(),
			row({
				contextLength: "long",
				inputPerMillion: 10,
				outputPerMillion: 37.5,
			}),
		];
		const short = priceCall(
			{ inputTokens: 1_000_000 - 800_000, outputTokens: 0 },
			"databricks-claude-opus-5-5",
			prices,
		);
		expect(short.basis).toBe("table");
		expect(short.usd).toBe(1); // 200k x 5
		const long = priceCall(
			{ inputTokens: 300_000, outputTokens: 0 },
			"databricks-claude-opus-5-5",
			prices,
		);
		expect(long.usd).toBe(3); // 300k x 10
	});

	it("never leaves a call unpriced: a model the table lacks is priced at list rates", () => {
		const unknown = priceCall(
			{ inputTokens: 1_000_000, outputTokens: 0 },
			"claude-sonnet-5-5",
			[row()],
		);
		expect(unknown.basis).toBe("list");
		expect(unknown.usd).toBe(3);
		// No table at all (not loaded yet): list rates too, never nothing.
		expect(
			priceCall(
				{ inputTokens: 1_000_000, outputTokens: 0 },
				"claude-opus-5-5",
				undefined,
			).usd,
		).toBe(5);
		// A model nobody knows gets the default rather than being dropped.
		expect(
			priceCall(
				{ inputTokens: 1_000_000, outputTokens: 0 },
				"mystery-model",
				[],
			).usd,
		).toBe(3);
	});

	it("matches a model name the way the Library always has", () => {
		const prices = [row({ modelPattern: "opus-5-5" })];
		for (const name of [
			"databricks-claude-opus-5-5",
			"team_claude-opus-5-5",
			"global.anthropic.claude-opus-5.5",
		])
			expect(matchModelPrice(name, prices)).not.toBeNull();
		expect(matchModelPrice("claude-sonnet-5-5", prices)).toBeNull();
		expect(matchModelPrice(undefined, prices)).toBeNull();
	});
});

describe("a run's cost", () => {
	it("is its calls priced one by one and added, and says how many were at list rates", () => {
		const run = priceRun(
			{
				inputTokens: 400_000,
				outputTokens: 0,
				model: "databricks-claude-opus-5-5",
				modelCalls: 2,
				calls: [
					{ inputTokens: 200_000, outputTokens: 0 },
					{ inputTokens: 200_000, outputTokens: 0, model: "claude-sonnet-5-5" },
				],
			},
			[row()],
		);
		expect(run.usd).toBe(1.6); // 200k x 5 on the table + 200k x 3 at list rates
		expect(run.calls).toBe(2);
		expect(run.listCalls).toBe(1);
		expect(run.aggregateOnly).toBe(false);
	});

	it("is priced from its totals when it has no per-call detail, and says so", () => {
		const run = priceRun(
			{
				inputTokens: 1_000_000,
				outputTokens: 100_000,
				model: "claude-opus-5-5",
				modelCalls: 5,
			},
			[row()],
		);
		expect(run.usd).toBe(7.5);
		expect(run.aggregateOnly).toBe(true);
		// One call with no detail is simply that call.
		expect(
			priceRun(
				{
					inputTokens: 10,
					outputTokens: 1,
					model: "claude-opus-5-5",
					modelCalls: 1,
				},
				[row()],
			).aggregateOnly,
		).toBe(false);
	});
});
