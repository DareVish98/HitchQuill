import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	chooseRouting,
	flagSpotChecks,
	summarise,
} from "../scripts/auto-model-benchmark/choose.mjs";
import {
	makeDocument,
	priceFor,
} from "../scripts/auto-model-benchmark/run.mjs";

const tasks = JSON.parse(
	readFileSync(
		new URL("../scripts/auto-model-benchmark/tasks.json", import.meta.url),
		"utf8",
	),
).tasks;

test("the benchmark covers the eight business task types", () => {
	assert.ok(tasks.length >= 80);
	const counts = {};
	for (const task of tasks)
		counts[task.category] = (counts[task.category] ?? 0) + 1;
	assert.deepEqual(Object.keys(counts).sort(), [
		"campaign-review",
		"dashboard",
		"document",
		"plan",
		"presentation",
		"quick-answer",
		"script",
		"spreadsheet",
	]);
	for (const [category, count] of Object.entries(counts))
		assert.ok(count >= 8, `${category} has ${count} tasks`);
	assert.equal(new Set(tasks.map((task) => task.id)).size, tasks.length);
	for (const task of tasks) {
		assert.ok(task.rubric.length > 10, task.id);
		assert.ok(
			["planning", "implementation", "documentation", "exploration"].includes(
				task.general,
			),
			task.id,
		);
	}
});

test("long-document tasks plant the facts their rubrics ask about", () => {
	assert.match(makeDocument("contract"), /net 45[\s\S]*net 30/);
	assert.match(makeDocument("report"), /5\.1M[\s\S]*4\.8M/);
});

const row = (category, model, quality, costUsd) => ({
	category,
	model,
	quality,
	costUsd,
	latencyMs: 1000,
});

test("routing picks the cheapest model within 5% of the best quality", () => {
	const results = [];
	for (let i = 0; i < 4; i++)
		results.push(
			row("exploration", "big", 0.9, 0.05),
			row("exploration", "mid", 0.87, 0.01),
			row("exploration", "tiny", 0.6, 0.001),
		);
	const table = chooseRouting(summarise(results));
	// tiny is too weak; mid is within 5% of big and cheaper, so it leads and big backs it up.
	assert.deepEqual(table.exploration, ["mid", "big"]);
	assert.match(table["exploration:why"], /mid/);
});

test("categories with too few results are left out, errors are ignored", () => {
	const results = [
		row("planning", "a", 0.9, 0.02),
		{ category: "planning", model: "a", error: "HTTP 500" },
	];
	assert.deepEqual(chooseRouting(summarise(results)), {});
});

test("answers the judge was unsure about are flagged for a person", () => {
	const flagged = flagSpotChecks(
		[
			{ id: "a", model: "m", quality: 0.8, needsHuman: true },
			{ id: "b", model: "m", quality: 0.8 },
		],
		{ random: () => 0.99 },
	);
	assert.deepEqual(
		flagged.map((r) => r.id),
		["a"],
	);
});

test("unpriced models are measured but never chosen on cost", () => {
	const results = [];
	for (let i = 0; i < 3; i++)
		results.push(row("script", "priced", 0.8, 0.02), {
			category: "script",
			model: "mystery",
			quality: 0.95,
			latencyMs: 1,
		});
	const table = chooseRouting(summarise(results));
	assert.equal(table.script, undefined);
	assert.deepEqual(table["script:unpriced"], ["mystery"]);
});

test("the longest matching price key wins and unknown models have none", () => {
	const prices = {
		_source: "x",
		"gpt-5": { inputPerMillion: 1, outputPerMillion: 2 },
		"gpt-5-4-mini": { inputPerMillion: 3, outputPerMillion: 4 },
	};
	assert.equal(priceFor(prices, "databricks-gpt-5-4-mini").inputPerMillion, 3);
	assert.equal(priceFor(prices, "databricks-gpt-5-2").inputPerMillion, 1);
	assert.equal(priceFor(prices, "databricks-kimi-k3"), undefined);
});

test("re-costing scales a model's rows by its price change", async () => {
	const { factor, recostRows } = await import(
		"../scripts/auto-model-benchmark/recost.mjs"
	);
	const oldPrices = {
		"claude-opus": { inputPerMillion: 4, outputPerMillion: 20 },
	};
	const newPrices = {
		"claude-opus": { inputPerMillion: 5, outputPerMillion: 25 },
	};
	assert.equal(
		factor(oldPrices, newPrices, "databricks-claude-opus-5-5"),
		1.25,
	);
	const [row] = recostRows(
		[
			{
				model: "databricks-claude-opus-5-5",
				costUsd: 0.04,
				judgeCostUsd: 0.02,
			},
		],
		oldPrices,
		newPrices,
		"databricks-claude-opus-5-5",
	);
	assert.equal(row.costUsd, 0.05);
	assert.equal(row.judgeCostUsd, 0.025);
});

test("a chain is at most three models and ends with the best one", () => {
	const results = [];
	for (let i = 0; i < 4; i++)
		results.push(
			row("plan", "best", 0.9, 0.09),
			row("plan", "a", 0.88, 0.01),
			row("plan", "b", 0.87, 0.02),
			row("plan", "c", 0.87, 0.03),
			row("plan", "d", 0.86, 0.04),
		);
	assert.deepEqual(chooseRouting(summarise(results)).plan, ["a", "b", "best"]);
});

test("deriving rates from billing recovers known prices and ignores noise-free zeros", async () => {
	const { fit } = await import(
		"../scripts/auto-model-benchmark/derive-rates.mjs"
	);
	// Rates of $3 input, $0.30 cache read, $3.75 cache write, $15 output per million.
	const dbuPerToken = (usd) => usd / 1e6 / 0.07;
	const hours = [];
	for (let i = 1; i <= 24; i++) {
		const h = {
			freshIn: 1000 * i + (i % 3) * 5000,
			cacheRead: 40_000 * (i % 5),
			cacheWrite: 7000 * (i % 4),
			out: 300 * ((i * 7) % 11) + 100,
		};
		h.dbu =
			h.freshIn * dbuPerToken(3) +
			h.cacheRead * dbuPerToken(0.3) +
			h.cacheWrite * dbuPerToken(3.75) +
			h.out * dbuPerToken(15);
		hours.push(h);
	}
	const result = fit(hours);
	assert.ok(
		Math.abs(result.inputPerMillion - 3) < 0.05,
		`${result.inputPerMillion}`,
	);
	assert.ok(
		Math.abs(result.outputPerMillion - 15) < 0.05,
		`${result.outputPerMillion}`,
	);
	assert.ok(result.r2 > 0.999);
});

test("a fixed final fallback ends every chain without exceeding three models", () => {
	const results = [];
	for (let i = 0; i < 4; i++)
		results.push(
			row("plan", "best", 0.9, 0.09),
			row("plan", "a", 0.88, 0.01),
			row("plan", "b", 0.87, 0.02),
			row("plan", "safe", 0.85, 0.05),
		);
	const table = chooseRouting(summarise(results), { finalFallback: "safe" });
	assert.deepEqual(table.plan, ["a", "b", "safe"]);
	// A one-model chain still gets the fallback after it.
	const few = [];
	for (let i = 0; i < 4; i++) few.push(row("script", "only", 0.9, 0.01));
	assert.deepEqual(
		chooseRouting(summarise(few), { finalFallback: "safe" }).script,
		["only", "safe"],
	);
});
