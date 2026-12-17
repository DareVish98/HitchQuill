import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { buildSync, transformSync } from "esbuild";
import { pricingModule, usageAuditModule } from "./pricing-module.mjs";

// The chat panel (daemon), the Library's tabs (extension) and the server must
// show the same dollars for the same runs, and a part must never exceed the
// whole it belongs to. These tests hold both ends to that.

const require = createRequire(import.meta.url);
const usage = (() => {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(
			readFileSync(
				new URL("../extension/src/usage.ts", import.meta.url),
				"utf8",
			),
			{ loader: "ts", format: "cjs", target: "node20" },
		).code,
	)(
		(name) =>
			name === "@hitchquill/core/pricing"
				? pricingModule
				: name === "@hitchquill/core/usage-audit"
					? usageAuditModule
					: name === "vscode"
						? {
								EventEmitter: class {
									event = () => {};
									fire() {}
								},
								Uri: { file: (path) => ({ fsPath: path }) },
								workspace: { getConfiguration: () => ({ get: () => "x" }) },
							}
						: name === "./databricksSignInError"
							? { DATABRICKS_SIGN_IN_ERROR: /x/ }
							: require(name),
		module,
		module.exports,
	);
	return module.exports;
})();

// The daemon's chat cost, bundled with the same shared pricing it runs with.
const panel = (() => {
	const built = buildSync({
		entryPoints: [
			new URL("../../agent-daemon/src/chat-cost.ts", import.meta.url).pathname,
		],
		bundle: true,
		platform: "node",
		format: "cjs",
		write: false,
		logLevel: "silent",
	});
	const module = { exports: {} };
	new Function("require", "module", "exports", built.outputFiles[0].text)(
		require,
		module,
		module.exports,
	);
	return module.exports;
})();

const micros = (usd) => Math.round(usd * 1e6);

const TABLE = [
	{
		modelPattern: "claude-opus-5",
		serviceTier: "standard",
		contextLength: "short",
		inputPerMillion: 5,
		cachedInputPerMillion: 0.5,
		cacheWritePerMillion: 6.25,
		outputPerMillion: 25,
		priority: 1,
		source: "test",
	},
	{
		modelPattern: "claude-opus-5",
		serviceTier: "standard",
		contextLength: "long",
		inputPerMillion: 10,
		cachedInputPerMillion: 1,
		cacheWritePerMillion: 12.5,
		outputPerMillion: 37.5,
		priority: 1,
		source: "test",
	},
	{
		modelPattern: "gpt-6-luna",
		serviceTier: "standard",
		contextLength: "short",
		inputPerMillion: 0.2,
		cachedInputPerMillion: 0.02,
		cacheWritePerMillion: 0,
		outputPerMillion: 1.2,
		priority: 1,
		source: "test",
	},
];

/** A saved run the way the Library keeps it: priced by the shared pricing. */
function savedRun(sessionId, runId, startedAt, repository, model, calls) {
	const usageOfRun = {
		inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
		outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
		modelCalls: calls.length,
		model,
		calls: calls.map((call, index) => ({
			...call,
			model,
			callId: `${runId}-${index}`,
		})),
	};
	const run = pricingModule.priceRun(usageOfRun, TABLE, startedAt);
	return {
		version: 1,
		repository,
		sessionId,
		runId,
		title: `chat ${sessionId}`,
		startedAt,
		completedAt: startedAt,
		status: "completed",
		model,
		usage: usageOfRun,
		estimatedCostUsd: run.usd,
		costBasis: "per-call",
		callEstimates: usageOfRun.calls.map((call) => ({
			...call,
			estimatedCostUsd: pricingModule.priceCall(call, model, TABLE, startedAt)
				.usd,
			priceSource: "test",
		})),
		priceSnapshots: [],
	};
}

// Keep the clock after this month's day-2/day-4 fixtures. A real clock on
// the first of a month makes those runs future-dated and the range excludes
// them, while the assertions below still count them.
const now = new Date("2026-11-15T12:00:00.000Z");
const thisMonth = (day, hour = 10) =>
	new Date(
		now.getFullYear(),
		now.getMonth(),
		Math.min(day, 27),
		hour,
	).toISOString();
const lastMonth = (day) =>
	new Date(now.getFullYear(), now.getMonth() - 1, day, 10).toISOString();

const BIG = {
	inputTokens: 300_000,
	outputTokens: 4_000,
	cachedInputTokens: 250_000,
};
const SMALL = { inputTokens: 1, outputTokens: 0 };
const MIXED = {
	inputTokens: 120_000,
	outputTokens: 2_000,
	cachedInputTokens: 100_000,
	cacheWriteTokens: 10_000,
	cacheWrite1hTokens: 10_000,
};
const records = [
	savedRun("a", "a1", thisMonth(2), "/repo/one", "claude-opus-5-5", [
		BIG,
		MIXED,
		SMALL,
	]),
	savedRun("a", "a2", thisMonth(3), "/repo/one", "claude-opus-5-5", [
		MIXED,
		MIXED,
	]),
	savedRun("a", "a0", lastMonth(20), "/repo/one", "claude-opus-5-5", [BIG]),
	savedRun("b", "b1", thisMonth(2, 15), "/repo/one", "gpt-6-luna", [
		{ inputTokens: 10_000, outputTokens: 500, cachedInputTokens: 9_000 },
	]),
	savedRun("c", "c1", thisMonth(4), "/repo/two", "claude-opus-5-5", [MIXED]),
];

test("a run's cost is one whole-micro figure, however the saved total is spelled", () => {
	assert.equal(usage.wholeMicros(0.3690465), 0.369047);
	assert.equal(usage.wholeMicros(0.110301), 0.110301);
	assert.equal(usage.wholeMicros(0.1 + 0.2), 0.3);
	assert.equal(usage.wholeMicros(0), 0);
});

test("every part adds up to its whole, in the month, the repository, the chat and the run", () => {
	const runCost = (record) => micros(usage.bestAvailableCost(record).amount);
	const sum = (list) =>
		list.reduce((total, record) => total + runCost(record), 0);
	const month = records.filter(
		(record) =>
			usage.monthKey(record.startedAt) === usage.monthKey(now.toISOString()),
	);
	const monthTotal = micros(usage.costSummary(month).amount);
	assert.equal(monthTotal, sum(month));
	for (const repository of ["/repo/one", "/repo/two"]) {
		const inRepo = month.filter((record) => record.repository === repository);
		assert.ok(micros(usage.costSummary(inRepo).amount) <= monthTotal);
		for (const sessionId of new Set(inRepo.map((record) => record.sessionId))) {
			const chat = inRepo.filter((record) => record.sessionId === sessionId);
			const chatTotal = micros(usage.costSummary(chat).amount);
			assert.ok(chatTotal <= micros(usage.costSummary(inRepo).amount));
			for (const record of chat) assert.ok(runCost(record) <= chatTotal);
		}
	}
	// Every run has a cost: nothing is left out of a total.
	assert.equal(usage.costSummary(records).pending, 0);
});

test("the usage page's totals, chat rows and the month tree agree to the micro-dollar", () => {
	const facts = records.map((record) => usage.usageRunFact(record, TABLE));
	for (const fact of facts)
		assert.equal(
			micros(fact.costUsd),
			micros(
				usage.bestAvailableCost(records.find((r) => r.runId === fact.runId))
					.amount,
			),
		);
	const summary = usage.summarizeUsageRange(facts, "90d", now);
	const chats = usage.rankChats(facts, 50);
	const inRange = facts.filter(
		(fact) =>
			Date.parse(fact.startedAt) >= now.getTime() - 90 * 86_400_000 &&
			Date.parse(fact.startedAt) <= now.getTime(),
	);
	assert.equal(
		micros(summary.totals.costUsd),
		inRange.reduce((total, fact) => total + micros(fact.costUsd), 0),
	);
	for (const chat of chats)
		assert.ok(micros(chat.costUsd) <= micros(summary.totals.costUsd));
	assert.equal(
		chats.reduce((total, chat) => total + micros(chat.costUsd), 0),
		micros(usage.costSummary(records).amount),
	);
});

test("the chat panel shows exactly what the Library shows for the same runs", () => {
	for (const sessionId of ["a", "b", "c"]) {
		const runs = records.filter((record) => record.sessionId === sessionId);
		const shown = panel.chatCostSummary(
			runs.map((record) => record.usage),
			undefined,
			TABLE,
		);
		assert.equal(
			micros(shown.spentUsd),
			micros(usage.costSummary(runs).amount),
			`chat ${sessionId}`,
		);
	}
});

test("the panel never reads more than the Library for a finished chat, and says when a run is still going", () => {
	// The panel and the Library agree on finished runs (above); a run still in
	// progress is the only extra, and the panel reports it apart.
	const finished = records.filter((record) => record.sessionId === "a");
	const before = panel.chatCostSummary(
		finished.map((record) => record.usage),
		undefined,
		TABLE,
	).spentUsd;
	const libraryTotal = usage.costSummary(finished).amount;
	assert.ok(micros(before) <= micros(libraryTotal));
	const running = {
		inputTokens: 5_000,
		outputTokens: 100,
		modelCalls: 1,
		model: "claude-opus-5-5",
		calls: [
			{ inputTokens: 5_000, outputTokens: 100, model: "claude-opus-5-5" },
		],
	};
	const during = panel.chatCostSummary(
		[...finished.map((record) => record.usage), running],
		undefined,
		TABLE,
	);
	assert.ok(during.spentUsd > before);
	assert.equal(
		micros(during.spentUsd - before),
		micros(pricingModule.priceRun(running, TABLE).usd),
	);
});
