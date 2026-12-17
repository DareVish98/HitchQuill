import { type ModelPrice, priceCall, priceRun } from "@hitchquill/core/pricing";
import { describe, expect, it } from "vitest";
import { approximateCallCostUsd } from "../../agent-daemon/src/run-budget.js";
import { usageMathForTesting } from "./usage-store.js";

// The same calls priced the three ways the product prices them: the daemon (the
// chat panel), the shared run pricing the Library uses, and the control plane's
// stored cost. They must give the same dollars, call for call.

const table: ModelPrice[] = [
	{
		modelPattern: "claude-opus-5",
		serviceTier: "standard",
		inputPerMillion: 5,
		cachedInputPerMillion: 0.5,
		cacheWritePerMillion: 6.25,
		outputPerMillion: 25,
		priority: 1,
		source: "test",
	},
	{
		modelPattern: "gpt-5-6-luna",
		serviceTier: "standard",
		inputPerMillion: 0.2,
		cachedInputPerMillion: 0.02,
		cacheWritePerMillion: 0,
		outputPerMillion: 1.2,
		priority: 1,
		source: "test",
	},
];

const calls = [
	{ model: "claude-opus-5", inputTokens: 1, outputTokens: 0 },
	{
		model: "claude-opus-5",
		inputTokens: 120_000,
		outputTokens: 2_000,
		cachedInputTokens: 100_000,
		cacheWriteTokens: 10_000,
	},
	{
		model: "claude-opus-5",
		inputTokens: 60_000,
		outputTokens: 900,
		cachedInputTokens: 0,
		cacheWriteTokens: 50_000,
		cacheWrite1hTokens: 30_000,
	},
	{
		model: "gpt-5-6-luna",
		inputTokens: 10_000,
		outputTokens: 500,
		cachedInputTokens: 9_000,
	},
	{ model: "claude-opus-5", inputTokens: 999, outputTokens: 1 },
];

function serverMicros(call: (typeof calls)[number]): bigint {
	const row = table.find((entry) => entry.modelPattern === call.model);
	if (!row) throw new Error("no rate");
	const micros = (perMillion: number) => String(Math.round(perMillion * 1e6));
	return usageMathForTesting.tokenCost(
		call.inputTokens,
		call.outputTokens,
		call.cachedInputTokens ?? 0,
		call.cacheWriteTokens ?? 0,
		{
			input_micros_per_million: micros(row.inputPerMillion),
			output_micros_per_million: micros(row.outputPerMillion),
			cache_read_micros_per_million: micros(row.cachedInputPerMillion),
			cache_write_micros_per_million: micros(row.cacheWritePerMillion),
		},
		call.cacheWrite1hTokens ?? 0,
	);
}

describe("one price for every place usage is shown", () => {
	it("prices each call to the same micro-dollar in the daemon, the Library and the server", () => {
		for (const call of calls) {
			const daemon = approximateCallCostUsd(call, call.model, table);
			const shared = priceCall(call, call.model, table).usd;
			const server = Number(serverMicros(call)) / 1_000_000;
			expect(daemon).toBeCloseTo(shared, 9);
			expect(server).toBeCloseTo(shared, 9);
		}
	});

	it("gives a run the same total however it is added up", () => {
		const run = priceRun({ model: "claude-opus-5", calls }, table);
		const server = calls.reduce((sum, call) => sum + serverMicros(call), 0n);
		expect(run.micros).toBe(server);
	});
});
