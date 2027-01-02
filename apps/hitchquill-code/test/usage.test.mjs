import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";
import { pricingModule, usageAuditModule } from "./pricing-module.mjs";

// The audit only reconciles runs from the last 35 days, so a fixed date goes stale.
const RECENT_RUN = new Date(Date.now() - 3_600_000).toISOString();

const require = createRequire(import.meta.url);
const source = await readFile(
	new URL("../extension/src/usage.ts", import.meta.url),
	"utf8",
);
const compiled = transformSync(source, {
	loader: "ts",
	format: "cjs",
	target: "node20",
}).code;
const module = { exports: {} };
new Function("require", "module", "exports", compiled)(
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
							workspace: {
								getConfiguration: () => ({ get: () => "0123456789abcdef" }),
							},
						}
					: name === "./databricksSignInError"
						? {
								DATABRICKS_SIGN_IN_ERROR:
									/databricks cli authentication failed|sign[- ]in (?:required|expired)/i,
							}
						: require(name),
	module,
	module.exports,
);
const {
	estimateRunCost,
	startedMs,
	estimateAggregateCost,
	monthKey,
	summarizeUsageMonths,
	splitCallCost,
	cacheHitRate,
	usageRunFact,
	usageNodeMetrics,
	groupPrompts,
	costKillerReason,
	summarizeEfficiency,
	longCacheWriteRate,
	rankCostKillers,
	callGrowth,
	medianOf,
	cacheRebuilds,
	costAdvice,
	friendlyCostAdvice,
	rangePeriods,
	summarizeUsageRange,
	summarizeUsageRanges,
	USAGE_RANGES,
	usageModelKey,
	UsageTree,
} = module.exports;
const prices = [
	{
		currency: "USD",
		effectiveDate: "1900-01-01",
		modelPattern: "gpt-5-6-sol",
		serviceTier: "standard",
		inputPerMillion: 5,
		cachedInputPerMillion: 0.5,
		cacheWritePerMillion: 6.25,
		outputPerMillion: 30,
		priority: 102,
		source: "main.billing.model_pricing",
	},
	{
		currency: "USD",
		effectiveDate: "1900-01-01",
		modelPattern: "gpt-5-6-luna",
		serviceTier: "standard",
		inputPerMillion: 0.2,
		cachedInputPerMillion: 0.02,
		cacheWritePerMillion: 0.25,
		outputPerMillion: 1.2,
		priority: 101,
		source: "main.billing.model_pricing",
	},
];

test("both HitchQuill and Agents usage discover all repository daemons", async () => {
	const extension = await readFile(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	assert.match(extension, /const roots = await discoverCandidateRepoRoots\(\)/);
	assert.match(
		extension,
		/roots\s*\.filter\(\(root\) => root !== primaryRoot\)/,
	);
	assert.match(
		extension,
		/startedWithoutPrimaryWorkspace \? \[\] : \[daemon\]/,
	);
	assert.match(
		extension,
		/if \(!forceAll && !client\.running\) return undefined/,
	);
});
const withPrices = (daemon) => ({
	...daemon,
	getModelPrices: async () => ({
		prices,
		source: "main.billing.model_pricing",
		asOf: new Date().toISOString(),
	}),
});

test("Library usage snapshot carries the tree as plain data and renders it as text", async () => {
	const tree = new UsageTree(withPrices({}), "/tmp/hitchquill-usage-html-test");
	tree.nodes = [
		{
			id: "month:2026-10",
			label: "This month",
			description: "$1.25 | 2K tokens",
			children: [
				{
					id: "chat",
					label: "<script>bad</script>",
					children: [
						{
							id: "prompt",
							label: "Prompt <img src=x>",
							tooltip: 'rate "fallback"',
							command: { command: "vscode.open", title: "Open", arguments: [] },
						},
					],
				},
			],
		},
	];
	const snapshot = tree.snapshot();
	assert.equal(snapshot.nodes[0].children[0].label, "<script>bad</script>");
	const prompt = snapshot.nodes[0].children[0].children[0];
	assert.equal(prompt.actionable, true);
	assert.equal(prompt.command, undefined, "commands stay host-side");
	assert.doesNotThrow(() => JSON.stringify(snapshot));
	// The Library view only ever sets usage labels as text.
	const view = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	assert.doesNotMatch(view, /innerHTML|insertAdjacentHTML|outerHTML/);
	assert.match(
		view,
		/h\("span", \{ class: "lib-tree-label", text: node\.label \}\)/,
	);
	assert.match(view, /act\("usageNode", \{ id: node\.id \}\)/);
});

test("a usage row that could not be read says so and asks again", async () => {
	const view = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	const from = view.indexOf("function usageRunLoading(");
	const to = view.indexOf("function fillUsageRun(");
	assert.ok(from > 0 && to > from);
	const shown = [];
	const asked = [];
	const h = (tag, props, ...children) => ({
		tag,
		props,
		children,
		dataset: { usageRun: props["data-usage-run"] },
		addEventListener(_type, run) {
			this.click = run;
		},
		replaceWith(next) {
			shown[shown.indexOf(this)] = next;
		},
	});
	const page = {
		querySelectorAll: () => shown.filter((row) => row.dataset.usageRun),
	};
	const { usageRunLoading, failUsageRun } = new Function(
		"h",
		"document",
		"act",
		`${view.slice(from, to)}; return { usageRunLoading, failUsageRun };`,
	)(h, page, (action, fields) => asked.push([action, fields]));
	shown.push(usageRunLoading("run:1"), usageRunLoading("run:2"));
	failUsageRun("run:1");
	const [retry] = shown[0].children;
	assert.equal(retry.props.text, "Couldn't load. Try again");
	assert.deepEqual(shown[1].children, ["Loading…"], "others keep waiting");
	retry.click();
	assert.deepEqual(shown[0].children, ["Loading…"]);
	assert.deepEqual(asked, [["usageRun", { id: "run:1" }]]);
});

test("Library usage summary totals months, workspaces, models and days", () => {
	const record = (overrides) => ({
		version: 1,
		sessionId: "s",
		runId: Math.random().toString(36),
		title: "Chat",
		startedAt: "2026-10-05T12:00:00.000Z",
		status: "completed",
		model: "gpt-5-6-sol",
		usage: { inputTokens: 1_000, outputTokens: 100, modelCalls: 1 },
		estimatedCostUsd: 1,
		priceSnapshot: null,
		pricingNote: "",
		...overrides,
	});
	const months = summarizeUsageMonths(
		[
			record({ repository: "/src/sample-app", estimatedCostUsd: 3 }),
			record({ repository: "/src/sample-app", estimatedCostUsd: 2 }),
			record({
				repository: "/src/Beacon",
				estimatedCostUsd: 0.5,
				model: "gpt-5-6-luna",
			}),
			record({
				repository: "/src/Beacon",
				estimatedCostUsd: null,
				startedAt: "2026-09-29T12:00:00.000Z",
			}),
		],
		"2026-10",
	);
	assert.deepEqual(
		months.map((month) => month.month),
		["2026-10", "2026-09"],
	);
	const [october, september] = months;
	assert.equal(october.current, true);
	assert.equal(october.amountUsd, 5.5);
	assert.equal(october.tokens, 3_300);
	assert.deepEqual(
		october.repositories.map((repo) => [repo.name, repo.amountUsd]),
		[
			["sample-app", 5],
			["Beacon", 0.5],
		],
	);
	assert.deepEqual(
		october.models.map((model) => model.model),
		["gpt-5-6-sol", "gpt-5-6-luna"],
	);
	assert.equal(october.days.length, 1);
	// A run with no saved cost is priced again from its tokens, not left out:
	// the month's total always counts every run, and says how many were rough.
	assert.equal(september.pending, 0);
	assert.equal(september.priced, 1);
	assert.equal(september.listRate, 1);
	assert.equal(september.amountUsd, 0.00225); // 1,000 in x $1.25/M + 100 out x $10/M
	assert.equal(summarizeUsageMonths([], "2026-10")[0].runs, 0);
});

test("month display rolls over by local calendar month", () => {
	assert.equal(monthKey("2026-09-28T12:00:00.000Z"), "2026-09");
	assert.equal(monthKey("2026-10-02T12:00:00.000Z"), "2026-10");
});

test("saved usage renders before live Databricks reconciliation", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-usage-preview-"));
	try {
		const dir = join(root, "usage-audit", "v1");
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, `${"a".repeat(64)}.json`),
			JSON.stringify({
				version: 1,
				sessionId: "chat-one",
				runId: "run-one",
				title: "Saved chat",
				prompt: "Saved prompt",
				startedAt: new Date().toISOString(),
				status: "completed",
				usage: { inputTokens: 100, outputTokens: 20, modelCalls: 1 },
				estimatedCostUsd: 0.1,
				pricingNote: "Saved estimate",
			}),
		);
		const tree = new UsageTree(withPrices({}), root);
		const preview = await tree.savedAuditPreview();
		assert.match(preview[0].children[0].children[0].label, /Saved chat/);
		assert.match(
			preview[0].children[0].children[0].children[0].description,
			/\$0\.10/,
		);
		let finishPrices;
		const delayed = new UsageTree(
			{
				getModelPrices: () =>
					new Promise((resolve) => {
						finishPrices = resolve;
					}),
				listSessions: async () => [],
			},
			root,
		);
		const refreshing = delayed.refresh();
		await new Promise((resolve) => setTimeout(resolve, 25));
		assert.match(
			delayed.getChildren()[0].children[0].children[0].label,
			/Saved chat/,
		);
		finishPrices({
			prices,
			source: prices[0].source,
			asOf: new Date().toISOString(),
		});
		await refreshing;
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("prices each HitchQuill model call separately from Databricks standard rates", () => {
	const cost = estimateRunCost(
		{
			model: "team_gpt-5_6-sol",
			inputTokens: 310_000,
			outputTokens: 3_000,
			modelCalls: 2,
			calls: [
				{ inputTokens: 10_000, outputTokens: 1_000, cachedInputTokens: 2_000 },
				{ inputTokens: 300_000, outputTokens: 2_000 },
			],
		},
		prices,
	);
	assert.equal(
		cost,
		(8_000 * 5 + 2_000 * 0.5 + 1_000 * 30 + 300_000 * 5 + 2_000 * 30) /
			1_000_000,
	);
});

test("prices cache reads and writes separately without double-counting reasoning", () => {
	const cost = estimateRunCost(
		{
			model: "team_gpt-5_6-sol",
			inputTokens: 10_000,
			outputTokens: 1_000,
			modelCalls: 1,
			calls: [
				{
					inputTokens: 10_000,
					outputTokens: 1_000,
					cachedInputTokens: 2_000,
					cacheWriteTokens: 500,
					reasoningTokens: 300,
				},
			],
		},
		prices,
	);
	assert.equal(
		cost,
		(7_500 * 5 + 2_000 * 0.5 + 500 * 6.25 + 1_000 * 30) / 1_000_000,
	);
});

test("does not fabricate spend for unknown models or missing call breakdown", () => {
	assert.equal(
		estimateRunCost(
			{
				model: "other-endpoint",
				inputTokens: 10,
				outputTokens: 2,
				modelCalls: 1,
			},
			prices,
		),
		null,
	);
	assert.equal(
		estimateRunCost(
			{
				model: "team_gpt-5_6-sol",
				inputTokens: 500_000,
				outputTokens: 100,
				modelCalls: 2,
			},
			prices,
		),
		null,
	);
});

test("aggregate-only reports get a labelled Databricks-rate estimate", () => {
	assert.equal(
		estimateAggregateCost(
			{
				model: "team_gpt-5_6-sol",
				inputTokens: 500_000,
				outputTokens: 100,
				modelCalls: 2,
			},
			prices,
		),
		2.503,
	);
	assert.equal(
		estimateAggregateCost(
			{
				model: "other-endpoint",
				inputTokens: 500_000,
				outputTokens: 100,
			},
			prices,
		),
		null,
	);
});

test("prices parent and subagent calls using each call's model", () => {
	assert.ok(
		Math.abs(
			estimateRunCost(
				{
					inputTokens: 2_000,
					outputTokens: 200,
					modelCalls: 2,
					calls: [
						{
							model: "team_gpt-5_6-sol",
							inputTokens: 1_000,
							outputTokens: 100,
						},
						{
							model: "team_gpt-5_6-luna",
							inputTokens: 1_000,
							outputTokens: 100,
						},
					],
				},
				prices,
			) -
				(1_000 * 5 + 100 * 30 + 1_000 * 0.2 + 100 * 1.2) / 1_000_000,
		) < 1e-12,
	);
});

test("prices matching aliases but leaves GPT-6 unpriced without a Databricks row", () => {
	assert.equal(
		estimateRunCost(
			{
				model: "databricks-gpt-5-6-sol",
				inputTokens: 1_000,
				outputTokens: 100,
				modelCalls: 1,
				calls: [{ inputTokens: 1_000, outputTokens: 100 }],
			},
			prices,
		),
		0.008,
	);
	assert.equal(
		estimateRunCost(
			{
				model: "team_gpt-5_6-luna",
				inputTokens: 1_000_000,
				outputTokens: 1_000,
				modelCalls: 1,
				calls: [{ inputTokens: 1_000_000, outputTokens: 1_000 }],
			},
			prices,
		),
		0.2012,
	);
	assert.equal(
		estimateRunCost(
			{
				model: "team_gpt-6-sol",
				inputTokens: 10_000,
				outputTokens: 1_000,
				modelCalls: 1,
				calls: [{ inputTokens: 10_000, outputTokens: 1_000 }],
			},
			prices,
		),
		null,
	);
});

test("GPT-6 uses dated Databricks rates for short, long, and fast calls", () => {
	const datedRates = [
		{
			currency: "USD",
			modelPattern: "gpt-6.1-sol",
			serviceTier: "default",
			contextLength: "short",
			effectiveDate: "2026-09-30",
			inputPerMillion: 4,
			cachedInputPerMillion: 0.2,
			cacheWritePerMillion: 5,
			outputPerMillion: 15,
			priority: 0,
			source: "main.billing.cost_history",
		},
		{
			currency: "USD",
			modelPattern: "gpt-6.1-sol",
			serviceTier: "default",
			contextLength: "short",
			effectiveDate: "2026-10-01",
			inputPerMillion: 2,
			cachedInputPerMillion: 0.1,
			cacheWritePerMillion: 2.5,
			outputPerMillion: 10,
			priority: 0,
			source: "main.billing.cost_history",
		},
		{
			currency: "USD",
			modelPattern: "gpt-6.1-sol",
			serviceTier: "default",
			contextLength: "long",
			effectiveDate: "2026-10-01",
			inputPerMillion: 4,
			cachedInputPerMillion: 0.2,
			cacheWritePerMillion: 5,
			outputPerMillion: 15,
			priority: 0,
			source: "main.billing.cost_history",
		},
		{
			currency: "USD",
			modelPattern: "gpt-6-sol",
			serviceTier: "fast",
			contextLength: "short",
			effectiveDate: "2026-09-29",
			inputPerMillion: 4,
			cachedInputPerMillion: 0.4,
			cacheWritePerMillion: 5,
			outputPerMillion: 20,
			priority: 0,
			source: "main.billing.cost_history",
		},
	];
	assert.equal(
		estimateRunCost(
			{
				model: "team_gpt-6_1-sol",
				inputTokens: 10_000,
				outputTokens: 1_000,
				cachedInputTokens: 5_000,
				modelCalls: 1,
				calls: [
					{
						inputTokens: 10_000,
						outputTokens: 1_000,
						cachedInputTokens: 5_000,
					},
				],
			},
			datedRates,
			"2026-10-07T12:00:00Z",
		),
		(5_000 * 2 + 5_000 * 0.1 + 1_000 * 10) / 1_000_000,
	);
	assert.equal(
		estimateRunCost(
			{
				model: "team_gpt-6_1-sol",
				inputTokens: 300_000,
				outputTokens: 1_000,
				modelCalls: 1,
				calls: [{ inputTokens: 300_000, outputTokens: 1_000 }],
			},
			datedRates,
			"2026-10-07T12:00:00Z",
		),
		(300_000 * 4 + 1_000 * 15) / 1_000_000,
	);
	assert.equal(
		estimateRunCost(
			{
				model: "team_gpt-6-sol",
				inputTokens: 1_000,
				outputTokens: 100,
				modelCalls: 1,
				calls: [{ inputTokens: 1_000, outputTokens: 100, serviceTier: "fast" }],
			},
			datedRates,
			"2026-10-07T12:00:00Z",
		),
		0.006,
	);
	assert.equal(
		estimateRunCost(
			{
				model: "team_gpt-6-sol",
				inputTokens: 1_000,
				outputTokens: 100,
				modelCalls: 1,
				calls: [
					{ inputTokens: 1_000, outputTokens: 100, serviceTier: "priority" },
				],
			},
			datedRates,
			"2026-10-07T12:00:00Z",
		),
		null,
	);
	assert.equal(
		estimateRunCost(
			{
				model: "team_gpt-6_1-sol",
				inputTokens: 1000,
				outputTokens: 100,
				modelCalls: 1,
				calls: [{ inputTokens: 1000, outputTokens: 100 }],
			},
			datedRates,
			"2026-09-30T12:00:00Z",
		),
		0.0055,
	);
});

test("a Databricks GPT-6 rate takes precedence over the public fallback for every token bucket", () => {
	const databricksRate = {
		currency: "USD",
		effectiveDate: "1900-01-01",
		modelPattern: "gpt-6-sol",
		serviceTier: "standard",
		inputPerMillion: 3,
		cachedInputPerMillion: 0.3,
		cacheWritePerMillion: 3.75,
		outputPerMillion: 15,
		priority: 101,
		source: "main.billing.model_pricing",
	};
	assert.equal(
		estimateRunCost(
			{
				model: "team_gpt-6-sol",
				inputTokens: 10_000,
				outputTokens: 1_000,
				modelCalls: 1,
				calls: [
					{
						inputTokens: 10_000,
						cachedInputTokens: 2_000,
						cacheWriteTokens: 1_000,
						outputTokens: 1_000,
					},
				],
			},
			[databricksRate],
		),
		(7_000 * 3 + 2_000 * 0.3 + 1_000 * 3.75 + 1_000 * 15) / 1_000_000,
	);
});

test("audit reconciles an exact HitchQuill request with the internal Databricks cost table", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-internal-cost-"));
	try {
		let exactLookups = 0;
		const session = {
			id: "chat",
			title: "Use GPT-6",
			activeModel: "team_gpt-6-sol",
			messages: [{ role: "user", runId: "run", content: "hello" }],
			runs: [
				{
					id: "run",
					status: "completed",
					startedAt: RECENT_RUN,
					usage: {
						model: "team_gpt-6-sol",
						inputTokens: 10000,
						outputTokens: 1000,
						modelCalls: 1,
						calls: [
							{
								model: "team_gpt-6-sol",
								inputTokens: 10000,
								outputTokens: 1000,
								callId: "12345678-1234-1234-1234-123456789abc",
								requestId: "request-123",
							},
						],
					},
				},
			],
		};
		const tree = new UsageTree(
			withPrices({
				listSessions: async () => [session],
				getTaggedCalls: async () => {
					throw new Error(
						"Tagged lookup is unnecessary when the request ID is known",
					);
				},
				getRequestCosts: async () => {
					exactLookups++;
					return {
						costs: [
							{
								requestId: "request-123",
								model: "gpt-6-sol",
								serviceTier: "default",
								costUsd: 0.018,
								inputTokens: 10000,
								cachedInputTokens: 2000,
								cacheWriteTokens: 500,
								outputTokens: 1000,
							},
						],
						source: "costs.requests.inference_costs_v3",
					};
				},
			}),
			root,
		);
		await tree.refresh();
		const dir = join(root, "usage-audit", "v1");
		const [file] = await readdir(dir);
		const audit = JSON.parse(await readFile(join(dir, file), "utf8"));
		assert.equal(audit.estimatedCostUsd, 0.018);
		assert.equal(audit.costBasis, "internal-cost");
		assert.equal(audit.callEstimates[0].cacheWriteTokens, 500);
		assert.match(audit.callEstimates[0].priceSource, /inference_costs_v3/);
		await tree.refresh();
		assert.equal(exactLookups, 1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("partial exact costs remain marked mixed while unmatched calls stay unpriced", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-mixed-cost-"));
	try {
		const usage = {
			model: "team_gpt-6_1-sol",
			inputTokens: 20_000,
			outputTokens: 2_000,
			modelCalls: 2,
			calls: [
				{
					model: "team_gpt-6_1-sol",
					inputTokens: 10_000,
					outputTokens: 1_000,
					requestId: "request-exact",
				},
				{
					model: "team_gpt-6_1-sol",
					inputTokens: 10_000,
					outputTokens: 1_000,
					requestId: "request-pending",
				},
			],
		};
		const tree = new UsageTree(
			withPrices({
				listSessions: async () => [
					{
						id: "chat",
						title: "Mixed costs",
						messages: [{ role: "user", runId: "run", content: "hello" }],
						runs: [
							{
								id: "run",
								status: "completed",
								startedAt: new Date().toISOString(),
								usage,
							},
						],
					},
				],
				getRequestCosts: async () => ({
					costs: [
						{
							requestId: "request-exact",
							model: "gpt-6.1-sol",
							serviceTier: "standard",
							costUsd: 0.018,
						},
					],
					source: "costs.requests.inference_costs_v3",
				}),
			}),
			root,
		);
		await tree.refresh();
		const [file] = await readdir(join(root, "usage-audit", "v1"));
		const audit = JSON.parse(
			await readFile(join(root, "usage-audit", "v1", file), "utf8"),
		);
		assert.equal(audit.costBasis, "mixed");
		assert.equal(audit.callEstimates[0].estimatedCostUsd, 0.018);
		assert.equal(audit.callEstimates[1].estimatedCostUsd, null);
		assert.equal(audit.estimatedCostUsd, null);
		assert.ok(!tree.nodes.some((node) => node.id === "public-rate-fallback"));
		const month = tree
			.getChildren()
			.find(
				(node) => node.id === `month:${monthKey(new Date().toISOString())}`,
			);
		// The exact call keeps its Databricks cost; the one with no matching rate
		// is priced again at list rates and counted as such. The saved record is
		// left as it was: nothing is invented in the audit file.
		assert.match(month.description, /~\$0\.0405 estimated · 1 at list rates/);
		const auditPath = join(root, "usage-audit", "v1", file);
		audit.callEstimates[1].estimatedCostUsd = 0.03;
		audit.callEstimates[1].priceSource = "OpenAI public list rate";
		audit.estimatedCostUsd = 0.048;
		await writeFile(auditPath, JSON.stringify(audit));
		await tree.refresh();
		const preserved = JSON.parse(await readFile(auditPath, "utf8"));
		assert.equal(preserved.callEstimates[0].estimatedCostUsd, 0.018);
		assert.equal(preserved.callEstimates[1].estimatedCostUsd, null);
		assert.equal(preserved.estimatedCostUsd, null);
		assert.equal(preserved.costBasis, "mixed");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Agents usage refresh includes sessions from every discovered repository daemon", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-agents-usage-"));
	try {
		const one = {
			id: "repo-one-chat",
			title: "First repo",
			messages: [{ role: "user", runId: "run-1", content: "First request" }],
			runs: [
				{
					id: "run-1",
					status: "completed",
					startedAt: "2026-09-28T12:00:00Z",
					usage: {
						model: "team_gpt-6-sol",
						inputTokens: 100,
						outputTokens: 10,
						modelCalls: 1,
						calls: [{ inputTokens: 100, outputTokens: 10 }],
					},
				},
			],
		};
		const two = {
			id: "repo-two-chat",
			title: "Second repo",
			messages: [{ role: "user", runId: "run-2", content: "Second request" }],
			runs: [
				{
					id: "run-2",
					status: "completed",
					startedAt: "2026-09-28T13:00:00Z",
					usage: {
						model: "team_gpt-6-luna",
						inputTokens: 200,
						outputTokens: 20,
						modelCalls: 1,
						calls: [{ inputTokens: 200, outputTokens: 20 }],
					},
				},
			],
		};
		const firstDaemon = withPrices({
			workspaceRoot: "/repos/first",
			listSessions: async () => [one],
		});
		const secondDaemon = withPrices({
			workspaceRoot: "/repos/second",
			listSessions: async () => [two],
		});
		const tree = new UsageTree(firstDaemon, root, async () => [
			firstDaemon,
			secondDaemon,
		]);
		await tree.refresh();
		const month = tree
			.getChildren()
			.find((node) => node.id === "month:2026-09");
		assert.deepEqual(
			tree
				.getChildren(month)
				.map((node) => node.label)
				.sort(),
			["first", "second"],
		);
		assert.deepEqual(
			tree
				.getChildren(
					tree.getChildren(month).find((node) => node.label === "first"),
				)
				.map((node) => node.label),
			["First repo"],
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("one unavailable repository does not hide usage from another", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-partial-usage-"));
	try {
		const offline = withPrices({
			workspaceRoot: "/repos/offline",
			listSessions: async () => {
				throw new Error("offline");
			},
		});
		const online = withPrices({
			workspaceRoot: "/repos/online",
			listSessions: async () => [
				{
					id: "online-chat",
					title: "Online chat",
					messages: [],
					runs: [
						{
							id: "run",
							status: "completed",
							startedAt: "2026-09-28T13:00:00Z",
							usage: {
								model: "team_gpt-6-luna",
								inputTokens: 200,
								outputTokens: 20,
								modelCalls: 1,
								calls: [{ inputTokens: 200, outputTokens: 20 }],
							},
						},
					],
				},
			],
		});
		const tree = new UsageTree(offline, root, async () => [offline, online]);
		await tree.refresh();
		const month = tree
			.getChildren()
			.find((node) => node.id === "month:2026-09");
		assert.ok(month);
		assert.ok(tree.getChildren(month).some((node) => node.label === "online"));
		assert.ok(
			tree
				.getChildren(
					tree.getChildren().find((node) => node.id === "pricing-details"),
				)
				.some((node) => node.id === "sync-error"),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an oversized chat does not hide other chats or present a complete monthly total", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-oversized-usage-"));
	try {
		const startedAt = new Date().toISOString();
		const monthId = `month:${monthKey(startedAt)}`;
		const daemon = withPrices({
			workspaceRoot: "/repos/atlas",
			listSessions: async () => {
				throw new Error("bulk session listing must not be used");
			},
			listSessionSummaries: async () => [
				{ id: "oversized", title: "Large chat" },
				{ id: "readable", title: "Recent chat" },
			],
			getSession: async (id) => {
				if (id === "oversized")
					throw new Error("history exceeds safe-read limit");
				return {
					id,
					title: "Recent chat",
					messages: [{ role: "user", runId: "run", content: "recent work" }],
					runs: [
						{
							id: "run",
							status: "completed",
							startedAt,
							usage: {
								model: "team_gpt-5_6-sol",
								inputTokens: 100,
								outputTokens: 10,
								modelCalls: 1,
								calls: [{ inputTokens: 100, outputTokens: 10 }],
							},
						},
					],
				};
			},
		});
		const tree = new UsageTree(daemon, root);
		await tree.refresh();
		const month = tree.getChildren().find((node) => node.id === monthId);
		assert.ok(month);
		assert.match(month.description, /partial.*110 processed tokens/);
		assert.equal(tree.getChildren(month)[0].children[0].label, "Recent chat");
		assert.equal(tree.getChildren()[0].id, monthId);
		const details = tree
			.getChildren()
			.find((node) => node.id === "pricing-details");
		const warning = tree
			.getChildren(details)
			.find((node) => node.id === "sync-error");
		assert.match(warning.tooltip, /Some chats could not be counted/);
		assert.match(warning.tooltip, /oversized/);
		assert.equal((await readdir(join(root, "usage-audit", "v1"))).length, 1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("resolves a missing response-header ID from the exact HitchQuill gateway call tag", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-tagged-cost-"));
	try {
		const callId = "12345678-1234-1234-1234-123456789abc";
		const session = {
			id: "chat",
			title: "Use GPT-6",
			activeModel: "team_gpt-6-sol",
			messages: [{ role: "user", runId: "run", content: "hello" }],
			runs: [
				{
					id: "run",
					status: "completed",
					startedAt: RECENT_RUN,
					usage: {
						model: "team_gpt-6-sol",
						inputTokens: 10000,
						outputTokens: 1000,
						modelCalls: 1,
						calls: [{ inputTokens: 10000, outputTokens: 1000, callId }],
					},
				},
			],
		};
		const tree = new UsageTree(
			withPrices({
				listSessions: async () => [session],
				getTaggedCalls: async () => ({
					calls: [
						{
							callId,
							requestId: "request-123",
							model: "gpt-6-sol",
							serviceTier: "default",
							inputTokens: 10000,
							cachedInputTokens: 2000,
							cacheWriteTokens: 500,
							reasoningTokens: 100,
							outputTokens: 1000,
						},
					],
					source: "system.ai_gateway.usage",
				}),
				getRequestCosts: async () => ({
					costs: [
						{
							requestId: "request-123",
							model: "gpt-6-sol",
							serviceTier: "default",
							costUsd: 0.018,
						},
					],
					source: "costs.requests.inference_costs_v3",
				}),
			}),
			root,
		);
		await tree.refresh();
		const [file] = await readdir(join(root, "usage-audit", "v1"));
		const audit = JSON.parse(
			await readFile(join(root, "usage-audit", "v1", file), "utf8"),
		);
		assert.equal(audit.estimatedCostUsd, 0.018);
		assert.equal(audit.usage.calls[0].requestId, "request-123");
		assert.equal(audit.usage.calls[0].reasoningTokens, 100);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("reconciles a tagged gateway ID when the provider reports a different request ID", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-gateway-cost-"));
	try {
		const callId = "12345678-1234-1234-1234-123456789abc";
		const providerRequestId = "req_12345678123412341234123456789abc";
		const gatewayRequestId = "gateway-123";
		let requestedCosts;
		const tree = new UsageTree(
			withPrices({
				listSessions: async () => [
					{
						id: "chat",
						title: "Gateway cost",
						messages: [],
						runs: [
							{
								id: "run",
								status: "completed",
								startedAt: RECENT_RUN,
								usage: {
									model: "team_gpt-6-sol",
									inputTokens: 10000,
									outputTokens: 1000,
									modelCalls: 1,
									calls: [
										{
											inputTokens: 10000,
											outputTokens: 1000,
											callId,
											requestId: providerRequestId,
										},
									],
								},
							},
						],
					},
				],
				getTaggedCalls: async () => ({
					calls: [
						{
							callId,
							requestId: gatewayRequestId,
							model: "gpt-6-sol",
							serviceTier: "default",
						},
					],
					source: "system.ai_gateway.usage",
				}),
				getRequestCosts: async (_warehouseId, requestIds) => {
					requestedCosts = requestIds;
					return {
						costs: [
							{
								requestId: gatewayRequestId,
								model: "gpt-6-sol",
								serviceTier: "default",
								costUsd: 0.021,
							},
						],
						source: "costs.requests.inference_costs_v3",
					};
				},
			}),
			root,
		);
		await tree.refresh();
		const [file] = await readdir(join(root, "usage-audit", "v1"));
		const audit = JSON.parse(
			await readFile(join(root, "usage-audit", "v1", file), "utf8"),
		);
		assert.deepEqual(requestedCosts, [gatewayRequestId]);
		assert.equal(audit.usage.calls[0].requestId, providerRequestId);
		assert.equal(audit.callEstimates[0].gatewayRequestId, gatewayRequestId);
		assert.equal(audit.costBasis, "internal-cost");
		assert.equal(audit.estimatedCostUsd, 0.021);
		const month = tree
			.getChildren()
			.find((node) => node.id === `month:${monthKey(RECENT_RUN)}`);
		assert.match(month.description, /\$0\.021 Databricks-matched/);
		assert.doesNotMatch(month.description, /pending/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("marks a GPT-6 request unpriced when Databricks lacks a model rate", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-public-fallback-"));
	try {
		const session = {
			id: "chat",
			title: "Use GPT-6",
			activeModel: "team_gpt-6-sol",
			messages: [{ role: "user", runId: "run", content: "hello" }],
			runs: [
				{
					id: "run",
					status: "completed",
					startedAt: "2026-09-28T12:00:00Z",
					usage: {
						model: "team_gpt-6-sol",
						inputTokens: 10000,
						outputTokens: 1000,
						modelCalls: 1,
						calls: [{ inputTokens: 10000, outputTokens: 1000 }],
					},
				},
			],
		};
		const tree = new UsageTree(
			withPrices({ listSessions: async () => [session] }),
			root,
		);
		await tree.refresh();
		const month = tree
			.getChildren()
			.find((node) => node.id === "month:2026-09");
		const chat = tree.getChildren(tree.getChildren(month)[0])[0];
		const prompt = tree.getChildren(chat)[0];
		assert.match(chat.tooltip, /unpriced/);
		assert.doesNotMatch(
			tree.getChildren(prompt).find((node) => node.label === "Model calls")
				.description,
			/public-list fallback/,
		);
		assert.match(
			tree.getChildren(prompt).find((node) => node.label.startsWith("Call 1"))
				.tooltip,
			/No matching Databricks rate/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("migrates an older public-rate audit to the Databricks rate snapshot", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-reprice-"));
	try {
		const dir = join(root, "usage-audit", "v1");
		await mkdir(dir, { recursive: true });
		const path = join(dir, `${"a".repeat(64)}.json`);
		await writeFile(
			path,
			JSON.stringify({
				version: 1,
				sessionId: "old",
				runId: "old-run",
				title: "Old chat",
				startedAt: "2026-09-28T12:00:00Z",
				status: "completed",
				model: "team_gpt-5_6-sol",
				usage: {
					model: "team_gpt-5_6-sol",
					inputTokens: 1_000_000,
					outputTokens: 1_000,
					modelCalls: 1,
				},
				estimatedCostUsd: 4.02,
				priceSnapshot: {
					source: "https://developers.openai.com/api/docs/models/gpt-5.6-sol",
				},
				pricingNote: "Public list rate",
			}),
		);
		const tree = new UsageTree(
			withPrices({ listSessions: async () => [] }),
			root,
		);
		await tree.refresh();
		const record = JSON.parse(await readFile(path, "utf8"));
		assert.equal(record.estimatedCostUsd, 5.03);
		assert.equal(record.priceSnapshot.source, "main.billing.model_pricing");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a failed rate lookup never erases a saved public-rate price", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-keep-price-"));
	try {
		const dir = join(root, "usage-audit", "v1");
		await mkdir(dir, { recursive: true });
		const path = join(dir, `${"b".repeat(64)}.json`);
		await writeFile(
			path,
			JSON.stringify({
				version: 1,
				sessionId: "old",
				runId: "old-run",
				title: "Old chat",
				startedAt: "2026-09-28T12:00:00Z",
				status: "completed",
				model: "team_gpt-5_6-sol",
				usage: {
					model: "team_gpt-5_6-sol",
					inputTokens: 1_000_000,
					outputTokens: 1_000,
					modelCalls: 1,
				},
				estimatedCostUsd: 4.02,
				priceSnapshot: {
					source: "https://developers.openai.com/api/docs/models/gpt-5.6-sol",
				},
				pricingNote: "Public list rate",
			}),
		);
		const tree = new UsageTree(
			{
				listSessions: async () => [],
				getModelPrices: async () => {
					throw new Error(
						'Databricks sign-in expired. Run "Sign in with Databricks" and retry. (400)',
					);
				},
			},
			root,
		);
		await tree.refresh();
		const record = JSON.parse(await readFile(path, "utf8"));
		assert.equal(record.estimatedCostUsd, 4.02);
		assert.equal(record.pricingNote, "Public list rate");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a reload with rates unavailable keeps every saved price", async () => {
	// Right after a reload the per-session pass used to write the unpriced
	// snapshot over each saved record before any guard ran.
	const root = await mkdtemp(join(tmpdir(), "hitchquill-reload-keep-"));
	try {
		const session = {
			id: "session-1",
			title: "Priced chat",
			messages: [{ role: "user", content: "hi", runId: "run-1" }],
			runs: [
				{
					id: "run-1",
					status: "completed",
					startedAt: "2026-09-28T10:00:00Z",
					completedAt: "2026-09-28T10:01:00Z",
					usage: {
						model: "team_gpt-5_6-sol",
						inputTokens: 10_000,
						outputTokens: 100,
						modelCalls: 1,
						calls: [{ inputTokens: 10_000, outputTokens: 100 }],
					},
				},
			],
		};
		await new UsageTree(
			withPrices({ listSessions: async () => [session] }),
			root,
		).refresh();
		const dir = join(root, "usage-audit", "v1");
		const [file] = await readdir(dir);
		const before = JSON.parse(await readFile(join(dir, file), "utf8"));
		assert.equal(before.estimatedCostUsd, 0.053);
		await new UsageTree(
			{
				listSessions: async () => [session],
				getModelPrices: async () => {
					throw new Error(
						'Databricks sign-in expired. Run "Sign in with Databricks" and retry. (400)',
					);
				},
			},
			root,
		).refresh();
		const after = JSON.parse(await readFile(join(dir, file), "utf8"));
		assert.equal(after.estimatedCostUsd, 0.053);
		assert.equal(after.pricingNote, before.pricingNote);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("records and reconciles one request audit, retaining it after source session disappears", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-usage-audit-"));
	try {
		let sessions = [
			{
				id: "session-1",
				title: "Test request",
				messages: [
					{
						role: "user",
						content: "Find the actual prompt for this run",
						runId: "run-1",
					},
				],
				runs: [
					{
						id: "run-1",
						status: "completed",
						startedAt: "2026-09-28T10:00:00Z",
						completedAt: "2026-09-28T10:01:00Z",
						usage: {
							model: "team_gpt-5_6-sol",
							inputTokens: 10_000,
							outputTokens: 100,
							modelCalls: 1,
							calls: [{ inputTokens: 10_000, outputTokens: 100 }],
						},
					},
				],
			},
		];
		const tree = new UsageTree(
			withPrices({ listSessions: async () => sessions }),
			root,
		);
		await tree.refresh();
		const dir = join(root, "usage-audit", "v1");
		const files = await readdir(dir);
		assert.equal(files.length, 1);
		const record = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
		assert.equal(record.runId, "run-1");
		assert.equal(record.prompt, "Find the actual prompt for this run");
		assert.equal(record.estimatedCostUsd, 0.053);
		await writeFile(
			join(dir, files[0]),
			`${JSON.stringify({ ...record, prompt: undefined })}\n`,
		);
		sessions[0].runs[0].usage = {
			...sessions[0].runs[0].usage,
			inputTokens: 20_000,
			calls: [{ inputTokens: 20_000, outputTokens: 100 }],
		};
		await tree.refresh();
		const reconciled = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
		assert.equal(reconciled.prompt, "Find the actual prompt for this run");
		assert.equal(reconciled.usage.inputTokens, 20_000);
		sessions = [];
		await tree.refresh();
		assert.equal((await readdir(dir)).length, 1);
		const month = tree
			.getChildren()
			.find((node) => node.id === "month:2026-09");
		assert.ok(month);
		assert.match(month.description, /estimated.*tokens/);
		const chat = tree.getChildren(tree.getChildren(month)[0])[0];
		assert.equal(chat.id, "chat:2026-09:session-1");
		assert.match(chat.description, /estimated.*tokens/);
		const request = tree.getChildren(chat)[0];
		assert.equal(request.label, "Find the actual prompt for this run");
		assert.match(request.description, /estimated.*tokens/);
		assert.match(request.tooltip, /Find the actual prompt for this run/);
		assert.deepEqual(
			tree.getChildren(request).map((node) => node.label),
			[
				"Token breakdown",
				"Model calls",
				"Cost basis",
				"Call 1 · team_gpt-5_6-sol",
				"Open audit record",
			],
		);
		const offline = new UsageTree(
			withPrices({
				listSessions: async () => {
					throw new Error("daemon offline");
				},
			}),
			root,
		);
		await offline.refresh();
		assert.ok(
			offline.getChildren().some((node) => node.id === "month:2026-09"),
		);
		assert.ok(
			offline
				.getChildren(
					offline.getChildren().find((node) => node.id === "pricing-details"),
				)
				.some((node) => node.id === "sync-error"),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("usage groups prompts under their chat with aggregate cost and token totals", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-usage-tree-"));
	// The 15th of last month: always inside the 90 days the tree keeps.
	const now = new Date();
	const day = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15),
	)
		.toISOString()
		.slice(0, 10);
	const ym = day.slice(0, 7);
	try {
		const run = (id, prompt, startedAt, tokens) => ({
			id,
			status: "completed",
			startedAt,
			usage: {
				inputTokens: tokens,
				outputTokens: 100,
				modelCalls: 2,
			},
			prompt,
		});
		const sessions = [
			{
				id: "chat-a",
				title: "Investigate API",
				activeModel: "team_gpt-5_6-sol",
				messages: [
					{ role: "user", runId: "a-1", content: "First question" },
					{ role: "user", runId: "a-2", content: "Follow-up question" },
				],
				runs: [
					run("a-1", "First question", `${day}T10:00:00Z`, 100_000),
					run("a-2", "Follow-up question", `${day}T11:00:00Z`, 200_000),
				],
			},
			{
				id: "chat-b",
				title: "Review MR",
				activeModel: "team_gpt-5_6-sol",
				messages: [{ role: "user", runId: "b-1", content: "Review this" }],
				runs: [run("b-1", "Review this", `${day}T12:00:00Z`, 50_000)],
			},
		];
		const tree = new UsageTree(
			withPrices({ listSessions: async () => sessions }),
			root,
		);
		await tree.refresh();
		const month = tree.getChildren().find((node) => node.id === `month:${ym}`);
		assert.ok(month);
		const chats = tree.getChildren(tree.getChildren(month)[0]);
		assert.equal(chats.length, 2);
		const first = chats.find((node) => node.id === `chat:${ym}:chat-a`);
		assert.ok(first);
		assert.match(first.description, /estimated.*tokens/);
		const prompts = tree.getChildren(first);
		assert.deepEqual(
			prompts.map((node) => node.label),
			["Follow-up question", "First question"],
		);
		assert.match(prompts[0].description, /estimated.*tokens/);
		// Every level of the audit tree carries the cache columns.
		for (const node of [month, first, prompts[0]]) {
			assert.ok(node.metrics, node.id);
			assert.equal(typeof node.metrics.cacheReadUsd, "number");
			assert.ok("cacheHitRate" in node.metrics);
		}
		assert.equal(month.metrics.tokens, 350_000 + 300);
		const snapshot = tree.snapshot();
		assert.equal(
			snapshot.nodes.find((node) => node.id === `month:${ym}`).metrics.tokens,
			350_300,
		);
		// Aggregate-only runs cannot be split by type: their cost is "Other".
		const range = snapshot.ranges["90d"];
		assert.equal(range.quality.aggregateOnlyRuns, 3);
		assert.ok(range.totals.split.other > 0);
		assert.equal(range.totals.split.cacheRead, 0);
		const files = await readdir(join(root, "usage-audit", "v1"));
		const audit = JSON.parse(
			await readFile(join(root, "usage-audit", "v1", files[0]), "utf8"),
		);
		assert.equal(audit.costBasis, "aggregate");
		assert.equal(audit.modelSource, "chat-selection");
		assert.equal(audit.model, "team_gpt-5_6-sol");
		assert.match(
			audit.pricingNote,
			/Databricks model rate table.*Aggregate tokens/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

/* ---------- cost split, aggregation, cost killers ---------- */

// Claude Opus 4.5 list rates (USD per million): input 5, cache read 0.50,
// cache write (5 min) 6.25, output 25.
const opus = {
	inputPerMillion: 5,
	cachedInputPerMillion: 0.5,
	cacheWritePerMillion: 6.25,
	outputPerMillion: 25,
};
const close = (actual, expected, message) =>
	assert.ok(
		Math.abs(actual - expected) < 1e-9,
		`${message ?? ""} ${actual} ≠ ${expected}`,
	);

test("splits a call's cost into input, cache read, cache write and output at real rates", () => {
	// A typical agent tool round: 400K context, 360K of it read from cache,
	// 20K freshly written, 20K new, 2K output.
	const tokens = {
		uncached: 20_000,
		cacheRead: 360_000,
		cacheWrite: 20_000,
		output: 2_000,
		reasoning: 800,
	};
	const list =
		(20_000 * 5 + 360_000 * 0.5 + 20_000 * 6.25 + 2_000 * 25) / 1_000_000;
	const { split, savingsUsd } = splitCallCost(tokens, opus, list);
	close(split.input, 0.1, "input");
	close(split.cacheRead, 0.18, "cache read");
	close(split.cacheWrite, 0.125, "cache write");
	close(split.output, 0.05, "output");
	assert.equal(split.other, 0);
	close(split.input + split.cacheRead + split.cacheWrite + split.output, list);
	// 360K tokens at $5 instead of $0.50 per million.
	close(savingsUsd, (360_000 * 4.5) / 1_000_000, "savings");
	assert.equal(cacheHitRate(tokens), 0.9);
});

test("an exact Databricks cost keeps the parts proportional and adding up", () => {
	const tokens = {
		uncached: 8_000,
		cacheRead: 2_000,
		cacheWrite: 0,
		output: 1_000,
		reasoning: 0,
	};
	// GPT-5.6 Sol table rates: input 5, cached 0.5, output 30. List = $0.071.
	const sol = {
		inputPerMillion: 5,
		cachedInputPerMillion: 0.5,
		cacheWritePerMillion: 6.25,
		outputPerMillion: 30,
	};
	const exact = 0.0639; // 90% of list.
	const { split, savingsUsd } = splitCallCost(tokens, sol, exact);
	close(split.input, 0.04 * 0.9);
	close(split.cacheRead, 0.001 * 0.9);
	close(split.output, 0.03 * 0.9);
	close(split.input + split.cacheRead + split.cacheWrite + split.output, exact);
	close(savingsUsd, 0.009 * 0.9);
	// Without a model rate the cost is real but cannot be split.
	assert.deepEqual(splitCallCost(tokens, null, 0.5).split, {
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
		other: 0.5,
	});
	assert.equal(splitCallCost(tokens, sol, null).split.other, 0);
	// Cache writes count as misses.
	assert.equal(
		cacheHitRate({ uncached: 0, cacheRead: 1, cacheWrite: 3, output: 0 }),
		0.25,
	);
	assert.equal(
		cacheHitRate({ uncached: 0, cacheRead: 0, cacheWrite: 0, output: 9 }),
		null,
	);
});

const fact = (overrides = {}) => {
	const calls = overrides.calls ?? [
		{
			inputTokens: 100_000,
			outputTokens: 1_000,
			cachedInputTokens: 90_000,
			model: "gpt-5-6-sol",
		},
	];
	const record = {
		version: 1,
		sessionId: "s1",
		runId: "r1",
		title: "Chat",
		prompt: "Do it",
		startedAt: new Date().toISOString(),
		status: "completed",
		model: "gpt-5-6-sol",
		usage: {
			inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
			outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
			modelCalls: calls.length,
			calls,
		},
		priceSnapshot: null,
		pricingNote: "",
		...overrides.record,
	};
	const cost = estimateRunCost(record.usage, prices, record.startedAt);
	record.estimatedCostUsd = cost;
	record.costBasis = "per-call";
	record.callEstimates = calls.map((call) => ({
		model: call.model,
		serviceTier: "standard",
		inputTokens: call.inputTokens,
		outputTokens: call.outputTokens,
		cachedInputTokens: call.cachedInputTokens,
		cacheWriteTokens: call.cacheWriteTokens,
		estimatedCostUsd: estimateRunCost(
			{
				inputTokens: call.inputTokens,
				outputTokens: call.outputTokens,
				modelCalls: 1,
				calls: [call],
			},
			prices,
		),
		priceSource: prices[0].source,
	}));
	Object.assign(record, overrides.after);
	return record;
};

test("a run fact prices each call, splits it, and sums to the run cost", () => {
	const record = fact({
		calls: [
			{
				inputTokens: 100_000,
				outputTokens: 1_000,
				cachedInputTokens: 90_000,
				model: "gpt-5-6-sol",
			},
			{
				inputTokens: 10_000,
				outputTokens: 500,
				cachedInputTokens: 0,
				model: "gpt-5-6-luna",
			},
		],
	});
	const run = usageRunFact(record, prices);
	assert.equal(run.calls.length, 2);
	close(run.costUsd, record.estimatedCostUsd);
	// Sol: 10K × $5 + 90K × $0.50 + 1K × $30; Luna: 10K × $0.20 + 500 × $1.20.
	close(run.calls[0].split.input, 0.05);
	close(run.calls[0].split.cacheRead, 0.045);
	close(run.calls[0].split.output, 0.03);
	close(run.calls[1].split.input, 0.002);
	close(run.split.input + run.split.cacheRead + run.split.output, run.costUsd);
	close(run.savingsUsd, (90_000 * 4.5) / 1_000_000);
	assert.equal(run.calls[0].cacheWriteReported, false);
	// Without the price table the saved snapshot still splits the call.
	const offline = usageRunFact(
		{
			...record,
			priceSnapshots: [
				{ model: "gpt-5-6-sol", price: prices[0] },
				{ model: "gpt-5-6-luna", price: prices[1] },
			],
		},
		[],
	);
	close(offline.split.cacheRead, run.split.cacheRead);
	// One unpriced call keeps the whole run out of the totals.
	const partial = usageRunFact(
		{
			...record,
			callEstimates: [
				record.callEstimates[0],
				{ ...record.callEstimates[1], estimatedCostUsd: null },
			],
		},
		prices,
	);
	// The call with no saved figure is priced again from its tokens, so the
	// run keeps a cost instead of dropping out of the totals.
	close(partial.costUsd, 0.1425);
	// Older aggregate-only records: cost is real but goes to "Other".
	const aggregate = usageRunFact(
		{
			...record,
			usage: { inputTokens: 300_000, outputTokens: 2_000, modelCalls: 3 },
			callEstimates: [],
			estimatedCostUsd: 1.56,
			costBasis: "aggregate",
		},
		prices,
	);
	assert.equal(aggregate.aggregateOnly, true);
	close(aggregate.split.other, 1.56);
	assert.equal(aggregate.split.input, 0);
});

test("turns without their own prompt join the prompt they resumed", () => {
	const at = (minutes) =>
		new Date(
			Date.parse("2026-10-20T10:00:00Z") + minutes * 60_000,
		).toISOString();
	const runs = [
		{ sessionId: "a", runId: "1", prompt: "Fix tests", startedAt: at(0) },
		{ sessionId: "a", runId: "2", startedAt: at(5) },
		{ sessionId: "a", runId: "3", prompt: "Now lint", startedAt: at(9) },
		{ sessionId: "b", runId: "4", startedAt: at(1) },
	];
	const groups = groupPrompts(runs).map((group) =>
		group.map((run) => run.runId),
	);
	assert.deepEqual(groups, [["1", "2"], ["3"], ["4"]]);
});

test("cost killer reasons name the largest cost type in plain language", () => {
	const tokens = (fields) => ({
		uncached: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
		reasoning: 0,
		...fields,
	});
	const split = (fields) => ({
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
		other: 0,
		...fields,
	});
	assert.equal(
		costKillerReason({
			kind: "turn",
			costUsd: 10,
			split: split({ cacheRead: 7.1, input: 1.9, output: 1 }),
			tokens: tokens({ uncached: 600_000, cacheRead: 13_000_000 }),
			calls: 34,
			turns: 1,
		}),
		"Cache read is 71% of this turn's cost: 34 calls re-read a ~400K-token context",
	);
	assert.equal(
		costKillerReason({
			kind: "turn",
			costUsd: 10,
			split: split({ input: 8, cacheRead: 1, output: 1 }),
			tokens: tokens({ uncached: 880_000, cacheRead: 120_000 }),
			calls: 12,
			turns: 1,
		}),
		"Low cache hit rate (12%): the prompt cache expired or the context changed between 12 calls",
	);
	assert.match(
		costKillerReason({
			kind: "call",
			costUsd: 1,
			split: split({ output: 0.62, input: 0.38 }),
			tokens: tokens({
				uncached: 10_000,
				cacheRead: 90_000,
				output: 48_000,
				reasoning: 31_000,
			}),
			calls: 1,
			turns: 1,
		}),
		/^Output is 62% of this call's cost: the model wrote 48K tokens \(31K reasoning\)$/,
	);
	assert.match(
		costKillerReason({
			kind: "prompt",
			costUsd: 2,
			split: split({ cacheWrite: 1.2, input: 0.8 }),
			tokens: tokens({ uncached: 50_000, cacheWrite: 190_000 }),
			calls: 6,
			turns: 2,
		}),
		/^Cache writes are 60% of this prompt's cost: 190K tokens were written to the prompt cache over 6 calls$/,
	);
	assert.match(
		costKillerReason({
			kind: "turn",
			costUsd: 2,
			split: split({ other: 2 }),
			tokens: tokens({ uncached: 1 }),
			calls: 1,
			turns: 1,
		}),
		/aggregate usage/,
	);
	assert.match(
		costKillerReason({
			kind: "turn",
			costUsd: 2,
			split: split({ input: 2 }),
			tokens: tokens({ uncached: 300_000 }),
			calls: 3,
			turns: 1,
			cacheReported: false,
		}),
		/did not report cache use/,
	);
});

test("ranks the most expensive prompts, turns and calls", () => {
	const now = Date.now();
	const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
	const heavy = (inputTokens, cached) => ({
		inputTokens,
		outputTokens: 1_000,
		cachedInputTokens: cached,
		model: "gpt-5-6-sol",
	});
	const runs = [
		fact({
			calls: Array.from({ length: 30 }, () => heavy(400_000, 380_000)),
			record: {
				sessionId: "a",
				runId: "a1",
				prompt: "Refactor",
				startedAt: at(90),
			},
		}),
		// Resumed turn: no prompt, joins "Refactor".
		fact({
			calls: [heavy(300_000, 0)],
			record: {
				sessionId: "a",
				runId: "a2",
				prompt: undefined,
				startedAt: at(60),
			},
		}),
		fact({
			calls: [heavy(50_000, 0)],
			record: {
				sessionId: "b",
				runId: "b1",
				prompt: "Small",
				startedAt: at(30),
			},
		}),
	].map((record) => usageRunFact(record, prices));
	const killers = rankCostKillers(runs);
	assert.deepEqual(
		killers.turns.map((item) => item.runId),
		["a1", "a2", "b1"],
	);
	assert.equal(killers.prompts.length, 2);
	assert.equal(killers.prompts[0].turns, 2);
	assert.equal(killers.prompts[0].calls, 31);
	close(killers.prompts[0].costUsd, runs[0].costUsd + runs[1].costUsd);
	assert.match(killers.prompts[0].reason, /across 2 turns/);
	assert.equal(killers.turns[1].prompt, "Resumed: Refactor");
	assert.equal(killers.turns[0].auditNodeId, "audit:a1");
	// The single 300K uncached call outranks any one cached round.
	assert.equal(killers.calls[0].runId, "a2");
	assert.match(killers.calls[0].reason, /^Low cache hit rate \(0%\)/);
	assert.match(
		killers.turns[0].reason,
		/30 calls re-read a ~400K-token context/,
	);
	assert.ok(killers.turns[0].cacheHitRate > 0.9);
	close(
		killers.turns[0].split.input +
			killers.turns[0].split.cacheRead +
			killers.turns[0].split.output,
		killers.turns[0].costUsd,
	);
});

test("one model is one row whichever endpoint name it was called under", () => {
	assert.equal(usageModelKey("team_gpt-5_6-sol"), "gpt-5-6-sol");
	assert.equal(usageModelKey("databricks-gpt-5-6-sol"), "gpt-5-6-sol");
	assert.equal(usageModelKey("databricks-claude-opus-5-5"), "claude-opus-5-5");
	assert.equal(usageModelKey("team_claude-opus-5-5"), "claude-opus-5-5");
	assert.equal(usageModelKey("gpt-6.1-sol"), "gpt-6-1-sol");
	assert.equal(usageModelKey("gpt-5.6-sol"), usageModelKey("team_gpt-5_6-sol"));
	assert.equal(
		usageModelKey("global.anthropic.claude-sonnet-5-5"),
		"claude-sonnet-5-5",
	);
	assert.equal(
		usageModelKey("us.anthropic.claude-haiku-5-5"),
		"claude-haiku-5-5",
	);
	assert.equal(usageModelKey("my-custom-model"), "my-custom-model");
	assert.equal(usageModelKey("Model not recorded"), "Model not recorded");
	const now = new Date("2026-10-20T15:30:00");
	const at = (hour) => new Date(2026, 9, 20, hour, 0, 0).toISOString();
	const call = (model) => ({
		inputTokens: 10_000,
		outputTokens: 500,
		cachedInputTokens: 9_000,
		model,
	});
	const facts = [
		fact({
			calls: [call("team_gpt-5_6-sol")],
			record: { sessionId: "a", runId: "1", startedAt: at(10) },
		}),
		fact({
			calls: [call("databricks-gpt-5-6-sol")],
			record: { sessionId: "b", runId: "2", startedAt: at(11) },
		}),
	].map((record) => usageRunFact(record, prices));
	const day = summarizeUsageRange(facts, "7d", now, []);
	assert.deepEqual(
		day.models.map((entry) => [entry.model, entry.calls]),
		[["gpt-5-6-sol", 2]],
	);
});

test("ranges aggregate per call, turn, prompt, chat, model and day", () => {
	const now = new Date("2026-10-20T15:30:00");
	const local = (day, hour) => new Date(2026, 9, day, hour, 0, 0).toISOString();
	const call = (model, inputTokens, cached) => ({
		inputTokens,
		outputTokens: 1_000,
		cachedInputTokens: cached,
		model,
	});
	const records = [
		fact({
			calls: [
				call("gpt-5-6-sol", 100_000, 90_000),
				call("gpt-5-6-sol", 100_000, 90_000),
			],
			record: { sessionId: "a", runId: "1", startedAt: local(20, 14) },
		}),
		fact({
			calls: [call("gpt-5-6-luna", 50_000, 0)],
			record: {
				sessionId: "a",
				runId: "2",
				prompt: undefined,
				startedAt: local(20, 15),
			},
		}),
		fact({
			calls: [call("gpt-5-6-sol", 20_000, 0)],
			record: { sessionId: "b", runId: "3", startedAt: local(1, 9) },
		}),
		fact({
			calls: [call("gpt-5-6-sol", 20_000, 0)],
			record: { sessionId: "c", runId: "4", startedAt: local(5, 9) },
			after: { estimatedCostUsd: null },
		}),
	];
	const facts = records.map((record) => usageRunFact(record, prices));
	const week = summarizeUsageRange(facts, "7d", now, ["gpt-5-6-sol"], 2);
	assert.equal(week.resolution, "day");
	assert.equal(week.periods.length, 7);
	assert.equal(week.periods.at(-1).key, "2026-10-20");
	assert.equal(week.totals.runs, 2);
	assert.equal(week.totals.prompts, 1, "the resumed turn joins its prompt");
	assert.equal(week.totals.chats, 1);
	assert.equal(week.totals.calls, 3);
	close(week.totals.costUsd, facts[0].costUsd + facts[1].costUsd);
	assert.deepEqual(
		week.series.map((entry) => entry.key),
		["gpt-5-6-sol", "__other"],
	);
	// Day buckets hold each series' cost, in series order.
	close(week.periods.at(-1).cost[0], facts[0].costUsd);
	close(week.periods.at(-1).cost[1], facts[1].costUsd);
	assert.equal(week.periods.at(-2).cost[0], 0);
	assert.equal(week.periods.at(-1).tokens[0], 202_000);
	close(
		week.models.reduce((sum, model) => sum + model.costShare, 0),
		1,
	);
	assert.equal(week.models[0].model, "gpt-5-6-sol");
	assert.equal(week.totals.tokens.cacheRead, 180_000);
	assert.equal(week.totals.processedTokens, 253_000);
	close(week.totals.cacheHitRate, 180_000 / 250_000);
	close(week.totals.cacheSavingsUsd, (180_000 * 4.5) / 1_000_000);
	assert.equal(week.quality.skippedRecords, 2);
	const month = summarizeUsageRange(facts, "30d", now, ["gpt-5-6-sol"]);
	assert.equal(month.totals.runs, 4);
	assert.equal(month.totals.unpricedRuns, 0);
	assert.equal(month.quality.unpricedRuns, 0);
	// The re-priced run's model is in the rate table, so it is an estimate,
	// not a list-rate guess.
	assert.equal(month.quality.listRateRuns, 0);
	const day = summarizeUsageRange(facts, "24h", now, ["gpt-5-6-sol"]);
	assert.equal(day.resolution, "hour");
	assert.equal(day.periods.length, 24);
	assert.equal(day.totals.runs, 2);
	close(day.periods.at(-2).cost[0], facts[0].costUsd, "14:00 bucket");
	close(day.periods.at(-1).cost[1], facts[1].costUsd, "15:00 bucket");
	// No leftover models: no "Other" series and no empty column for it.
	const solOnly = summarizeUsageRange(facts, "30d", now, [
		"gpt-5-6-sol",
		"gpt-5-6-luna",
	]);
	assert.equal(solOnly.series.length, 2);
	assert.equal(solOnly.periods[0].cost.length, 2);
	const hours = rangePeriods("24h", now);
	assert.equal(new Date(hours.keys.at(-1)).getHours(), 15);
	assert.equal(
		Date.parse(hours.since.toISOString()),
		Date.parse(hours.keys[0]),
	);
});

test("series colours follow the model across ranges, not its rank", () => {
	const now = new Date();
	const ago = (days) =>
		new Date(now.getTime() - days * 86_400_000).toISOString();
	const call = (model, inputTokens) => ({
		inputTokens,
		outputTokens: 100,
		cachedInputTokens: 0,
		model,
	});
	const records = [
		fact({
			calls: [call("gpt-5-6-sol", 900_000)],
			record: { runId: "1", startedAt: ago(40) },
		}),
		fact({
			calls: [call("gpt-5-6-luna", 900_000)],
			record: { runId: "2", startedAt: ago(1) },
		}),
	];
	const { seriesModels, ranges } = summarizeUsageRanges(records, now, prices);
	assert.deepEqual(seriesModels, ["gpt-5-6-sol", "gpt-5-6-luna"]);
	// In 7 days only Luna is active, yet Sol keeps slot 1.
	assert.deepEqual(
		ranges["7d"].series.map((entry) => [entry.key, entry.calls]),
		[
			["gpt-5-6-sol", 0],
			["gpt-5-6-luna", 1],
		],
	);
	assert.deepEqual(Object.keys(ranges), ["24h", "7d", "30d", "month", "90d"]);
});

test("tree metrics total cost, cache read and write cost, hit rate and tokens", () => {
	const runs = [
		{
			costUsd: 2,
			verified: true,
			split: {
				input: 0.5,
				cacheRead: 1,
				cacheWrite: 0.25,
				output: 0.25,
				other: 0,
			},
			tokens: {
				uncached: 10,
				cacheRead: 80,
				cacheWrite: 10,
				output: 5,
				reasoning: 0,
			},
		},
		{
			costUsd: null,
			verified: false,
			split: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
			tokens: {
				uncached: 100,
				cacheRead: 0,
				cacheWrite: 0,
				output: 5,
				reasoning: 0,
			},
		},
	];
	assert.deepEqual(usageNodeMetrics(runs), {
		costUsd: 2,
		approximate: true,
		cacheReadUsd: 1,
		cacheWriteUsd: 0.25,
		cacheHitRate: 80 / 200,
		tokens: 210,
	});
	assert.equal(usageNodeMetrics([runs[1]]).costUsd, null);
	assert.equal(usageNodeMetrics([runs[0]]).approximate, false);
});

test("cost killers name polling loops and prompt-cache prefix breaks", () => {
	const startedAt = "2026-10-20T10:00:00.000Z";
	const call = (fields) => ({
		inputTokens: 400_000,
		outputTokens: 200,
		cachedInputTokens: 0,
		cacheWriteTokens: 0,
		model: "gpt-5-6-sol",
		serviceTier: "standard",
		...fields,
	});
	const record = {
		version: 1,
		sessionId: "chat",
		runId: "run",
		title: "Wait for CI",
		prompt: "Watch the pipeline",
		startedAt,
		status: "completed",
		model: "gpt-5-6-sol",
		usage: {
			inputTokens: 34 * 400_000,
			outputTokens: 34 * 200,
			modelCalls: 34,
			model: "gpt-5-6-sol",
			calls: Array.from({ length: 34 }, (_, index) =>
				call(
					index === 0
						? { prefixHash: "aa" }
						: index === 5
							? { pollingLoop: true, prefixBreak: "system" }
							: index === 9
								? { prefixBreak: "prune", prunedResults: 12 }
								: index === 33
									? { waitPollsAvoided: 40, waitSavedTokens: 16_000_000 }
									: { pollingLoop: true },
				),
			),
		},
		estimatedCostUsd: 17,
		costBasis: "per-call",
		callEstimates: Array.from({ length: 34 }, () => ({
			model: "gpt-5-6-sol",
			serviceTier: "standard",
			inputTokens: 400_000,
			outputTokens: 200,
			estimatedCostUsd: 0.5,
			priceSource: "main.billing.model_pricing",
		})),
		priceSnapshot: null,
		pricingNote: "",
	};
	const fact = usageRunFact(record, prices);
	const efficiency = summarizeEfficiency(fact.calls);
	assert.deepEqual(efficiency, {
		prefixBreaks: 1,
		breakSegments: ["system"],
		pollingCalls: 31,
		pollingTokens: 31 * 400_000,
		pruneEvents: 1,
		idleMisses: 0,
		breakCostUsd: 0,
		waitPollsAvoided: 40,
		waitSavedTokens: 16_000_000,
	});
	const [turn] = rankCostKillers([fact]).turns;
	assert.match(
		turn.reason,
		/^Polling loop: 31 of 34 calls followed a sleep\/status check, each re-sending a ~400K-token context\. wait_for polls inside HitchQuill without model calls$/,
	);
	assert.equal(turn.efficiency.waitPollsAvoided, 40);
	const summary = summarizeUsageRange(
		[fact],
		"24h",
		new Date("2026-10-20T12:00:00.000Z"),
	);
	assert.equal(summary.totals.efficiency.pollingCalls, 31);
	const split = { input: 9, cacheRead: 0, cacheWrite: 0, output: 1, other: 0 };
	assert.match(
		costKillerReason({
			kind: "turn",
			costUsd: 10,
			split,
			tokens: {
				uncached: 900_000,
				cacheRead: 100_000,
				cacheWrite: 0,
				output: 1_000,
				reasoning: 0,
			},
			calls: 10,
			turns: 1,
			efficiency: {
				...efficiency,
				pollingCalls: 0,
				prefixBreaks: 2,
				breakSegments: ["system", "messages"],
			},
		}),
		/The cached prefix broke 2 times \(system prompt, earlier messages changed\), forcing cache rebuilds$/,
	);
});

test("1-hour cache writes are priced at 2x input, 5-minute writes at 1.25x", () => {
	assert.equal(longCacheWriteRate(6.25, { cacheWriteTokens: 100 }), 6.25);
	assert.equal(
		longCacheWriteRate(6.25, {
			cacheWriteTokens: 100,
			cacheWrite1hTokens: 100,
		}),
		10,
	);
	assert.equal(
		longCacheWriteRate(6.25, { cacheWriteTokens: 100, cacheWrite1hTokens: 50 }),
		8.125,
	);
	const cost = estimateRunCost(
		{
			inputTokens: 21_038,
			outputTokens: 0,
			modelCalls: 1,
			model: "gpt-5-6-sol",
			calls: [
				{
					inputTokens: 21_038,
					outputTokens: 0,
					cachedInputTokens: 0,
					cacheWriteTokens: 21_026,
					cacheWrite1hTokens: 21_026,
					model: "gpt-5-6-sol",
					serviceTier: "standard",
				},
			],
		},
		prices,
	);
	assert.ok(Math.abs(cost - (12 * 5 + 21_026 * 10) / 1e6) < 1e-9);
});

test("a cache that expired between calls is counted on its own, not as a prompt change", () => {
	const call = (prefixBreak) => ({
		tokens: { uncached: 10, cacheRead: 0, cacheWrite: 0 },
		efficiency: {
			prefixBreak,
			pollingLoop: false,
			waitPollsAvoided: 0,
			waitSavedTokens: 0,
		},
	});
	const summary = summarizeEfficiency([
		call("idle"),
		call("idle"),
		call(undefined),
	]);
	assert.equal(summary.idleMisses, 2);
	assert.equal(summary.prefixBreaks, 0);
	assert.deepEqual(summary.breakSegments, []);
});

test("time to first token is summarized across timed calls, and absent when nothing was timed", () => {
	const call = (firstTokenMs) => ({
		tokens: { uncached: 10, cacheRead: 0, cacheWrite: 0 },
		efficiency: {
			pollingLoop: false,
			prunedResults: 0,
			waitPollsAvoided: 0,
			waitSavedTokens: 0,
			...(firstTokenMs === undefined ? {} : { firstTokenMs }),
		},
	});
	const summary = summarizeEfficiency([
		call(900),
		call(1_500),
		call(7_200),
		call(undefined),
	]);
	assert.deepEqual(summary.latency, {
		calls: 3,
		medianFirstTokenMs: 1_500,
		slowestFirstTokenMs: 7_200,
	});
	assert.equal(summarizeEfficiency([call(undefined)]).latency, undefined);
});

test("requests sort by when they ran, whatever shape the timestamp has", () => {
	const runs = [
		{ startedAt: "2026-10-22T09:00:00Z" },
		{ startedAt: "2026-10-22T10:30:00.000+01:00" },
		{ startedAt: "2026-10-22T09:45:00.500Z" },
		{ startedAt: "not a time" },
	];
	const newestFirst = [...runs].sort((a, b) => startedMs(b) - startedMs(a));
	// 09:30Z, 09:45:00.5Z and 09:00Z, with the unreadable one last.
	assert.deepEqual(
		newestFirst.map((run) => run.startedAt),
		[
			"2026-10-22T09:45:00.500Z",
			"2026-10-22T10:30:00.000+01:00",
			"2026-10-22T09:00:00Z",
			"not a time",
		],
	);
});

const growthCall = (added, extra = {}) => ({
	index: 0,
	model: "claude-opus-5-5",
	tokens: {
		uncached: 0,
		cacheRead: 100_000,
		cacheWrite: added,
		output: 500,
		reasoning: 0,
	},
	costUsd: 0.5,
	verified: true,
	split: { input: 0, cacheRead: 0.1, cacheWrite: 0.3, output: 0.1, other: 0 },
	savingsUsd: 0,
	cacheReported: true,
	cacheWriteReported: true,
	longWriteTokens: 0,
	efficiency: {
		pollingLoop: false,
		prunedResults: 0,
		waitPollsAvoided: 0,
		waitSavedTokens: 0,
	},
	...extra,
});

test("per-call growth is each call's new tokens, thinned to the tallest", () => {
	assert.deepEqual(
		callGrowth([growthCall(10_000), growthCall(30_000)]).map((p) => p.added),
		[10_000, 30_000],
	);
	const many = Array.from({ length: 200 }, (_, i) =>
		growthCall(i === 120 ? 500_000 : 1_000),
	);
	const thinned = callGrowth(many);
	assert.ok(thinned.length <= 60);
	assert.equal(Math.max(...thinned.map((p) => p.added)), 500_000);
});

test("the median ignores order and averages the middle two", () => {
	assert.equal(medianOf([]), undefined);
	assert.equal(medianOf([5, 1, 3]), 3);
	assert.equal(medianOf([4, 1, 3, 2]), 2.5);
});

test("advice names the call that jumped, the 1-hour writes and the prunes, only when true", () => {
	const growth = [8_000, 9_000, 120_000, 8_500, 9_500].map((added) => ({
		added,
		costUsd: 0.2,
	}));
	const base = {
		kind: "turn",
		costUsd: 5,
		split: { input: 0, cacheRead: 0.5, cacheWrite: 4, output: 0.5, other: 0 },
		tokens: {
			uncached: 0,
			cacheRead: 1_000_000,
			cacheWrite: 400_000,
			output: 5_000,
			reasoning: 0,
		},
		calls: 5,
		longWriteTokens: 360_000,
		growth,
		efficiency: { pruneEvents: 4 },
	};
	const advice = costAdvice(base);
	assert.match(advice[0], /Call 3 added 120K tokens/);
	assert.match(advice[1], /90% of the cache writes used the 1-hour lifetime/);
	assert.match(advice[2], /4 context prunes/);
	// Nothing to say when writes are small, nothing was 1-hour, and nothing pruned.
	assert.deepEqual(
		costAdvice({
			...base,
			split: {
				input: 4,
				cacheRead: 0.5,
				cacheWrite: 0.2,
				output: 0.3,
				other: 0,
			},
			longWriteTokens: 0,
			efficiency: { pruneEvents: 0 },
		}),
		[],
	);
	assert.deepEqual(costAdvice({ ...base, costUsd: 0 }), []);
});

test("a rebuild of the cached chat is named as one, not as new content", () => {
	const call = (cacheWrite, cacheRead) => ({
		tokens: { uncached: 0, cacheRead, cacheWrite, output: 100, reasoning: 0 },
	});
	const calls = [
		call(150_000, 8_000),
		call(2_000, 158_000),
		call(160_000, 8_000),
		call(3_000, 168_000),
	];
	assert.deepEqual(cacheRebuilds(calls), { calls: 1, tokens: 160_000 });
	const advice = costAdvice({
		kind: "turn",
		costUsd: 5,
		split: { input: 0, cacheRead: 1, cacheWrite: 3.5, output: 0.5, other: 0 },
		tokens: {
			uncached: 0,
			cacheRead: 342_000,
			cacheWrite: 315_000,
			output: 400,
			reasoning: 0,
		},
		calls: 4,
		longWriteTokens: 0,
		growth: calls.map((item) => ({
			added: item.tokens.cacheWrite,
			costUsd: 1,
		})),
		rebuilds: cacheRebuilds(calls),
	});
	assert.match(
		advice[0],
		/1 call wrote nearly the whole chat to the cache again \(160K tokens\)/,
	);
	assert.doesNotMatch(advice.join(" "), /large file/);
});

test("a cost killer carries its growth, advice and how it compares with a typical turn", () => {
	const record = (cost) => ({
		sessionId: "s",
		runId: `r${cost}`,
		title: "Chat",
		startedAt: "2026-10-20T10:00:00Z",
		costUsd: cost,
		verified: true,
		split: {
			input: 0,
			cacheRead: 0.1,
			cacheWrite: cost * 0.8,
			output: 0.1,
			other: 0,
		},
		calls: Array.from({ length: 4 }, (_, i) =>
			growthCall(i === 2 ? 90_000 : 5_000, {
				longWriteTokens: i === 2 ? 90_000 : 5_000,
			}),
		),
	});
	const runs = [1, 1, 1, 1, 1, 9].map(record);
	const [top] = rankCostKillers(runs).turns;
	assert.equal(top.costUsd, 9);
	assert.equal(top.versusTypical, 9);
	assert.equal(top.growth.length, 4);
	assert.ok(top.longWriteTokens > 0);
	assert.ok(top.advice.length >= 1);
	// A turn near the median is not called out.
	const rest = rankCostKillers(runs).turns.at(-1);
	assert.equal(rest.versusTypical, undefined);
});

test("business cost advice is plain words a person can act on", () => {
	const base = {
		kind: "turn",
		costUsd: 40,
		split: { input: 30, cacheRead: 5, cacheWrite: 4, output: 1, other: 0 },
		tokens: {
			uncached: 0,
			cacheRead: 1_000_000,
			cacheWrite: 400_000,
			output: 5_000,
			reasoning: 0,
		},
		calls: 202,
	};
	const jargon = /token|cache|context|prune|prefix|wait_for|call\b/i;
	const long = friendlyCostAdvice(base);
	assert.match(long[0], /202 steps/);
	assert.match(long[0], /split it into smaller requests|new chat/);
	const big = friendlyCostAdvice({
		...base,
		calls: 4,
		growth: [
			{ added: 1_000, costUsd: 1 },
			{ added: 120_000, costUsd: 30 },
			{ added: 2_000, costUsd: 1 },
		],
	});
	assert.match(big[0], /very large/);
	const mid = friendlyCostAdvice({ ...base, calls: 10 });
	assert.match(mid[0], /new chat for a new topic/);
	const after = friendlyCostAdvice({
		...base,
		calls: 2,
		efficiency: { idleMisses: 3, pollingCalls: 6 },
	});
	assert.equal(after.length, 2);
	for (const line of [...long, ...big, ...mid, ...after])
		assert.doesNotMatch(line, jargon, line);
	assert.deepEqual(friendlyCostAdvice({ ...base, costUsd: 0 }), []);
	// HitchQuill-side fixes (1-hour cache writes, prunes) are nothing a person does.
	assert.deepEqual(
		friendlyCostAdvice({
			...base,
			calls: 3,
			efficiency: { pruneEvents: 9 },
		}),
		[],
	);
});

test("the business usage page speaks plainly and drops the technical detail", async () => {
	const source = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	const row = source.slice(
		source.indexOf("function businessKillerRow"),
		source.indexOf("function killerRow"),
	);
	assert.match(row, /How to spend less/);
	assert.match(row, /friendlyAdvice/);
	for (const technical of [
		"Cache hit",
		"modelName",
		"growthChart",
		"efficiencySignals",
		"Open audit record",
		"tokens",
	])
		assert.ok(
			!row.includes(technical),
			`${technical} is shown to business users`,
		);
	assert.match(source, /EDITION === "business"\s*\? "prompts"/);
	assert.match(source, /Your most expensive requests/);
});

test("the business usage page keeps only spend, requests and the costliest requests", async () => {
	const source = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	// Cost is the only measure (no Tokens toggle), and the token, cache and
	// per-model sections are left out of the page entirely.
	assert.match(
		source,
		/EDITION !== "business" && state\.usageMetric === "tokens"/,
	);
	assert.match(
		source,
		/EDITION === "business"\s*\? \[costKillers\(summary, preview\)\]\s*: \[\s*totalsRow,\s*typeCard,\s*costKillers\(summary, preview\),\s*chatsCard\(summary\),\s*breakdownTable\(summary, metric, seriesModels\),/,
	);
	assert.match(source, /plural\(totals\.prompts, "request"\)/);
});

test("a chat that spans two months says so, and its month rows add up to its whole", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-two-months-"));
	try {
		const run = (id, startedAt) => ({
			id,
			status: "completed",
			startedAt,
			usage: {
				model: "gpt-5-6-sol",
				inputTokens: 10_000,
				outputTokens: 1_000,
				modelCalls: 1,
				calls: [{ inputTokens: 10_000, outputTokens: 1_000 }],
			},
		});
		const earlier = new Date(Date.now() - 3_600_000);
		const lastMonth = new Date(
			earlier.getFullYear(),
			earlier.getMonth() - 1,
			15,
			12,
		);
		const session = {
			id: "span",
			title: "Spans two months",
			activeModel: "gpt-5-6-sol",
			messages: [
				{ role: "user", runId: "old", content: "first" },
				{ role: "user", runId: "new", content: "second" },
			],
			runs: [run("old", lastMonth.toISOString()), run("new", RECENT_RUN)],
		};
		const tree = new UsageTree(
			withPrices({ listSessions: async () => [session] }),
			root,
		);
		await tree.refresh();
		const chatIn = (key) => {
			const month = tree
				.getChildren()
				.find((node) => node.id === `month:${key}`);
			return tree.getChildren(tree.getChildren(month)[0])[0];
		};
		const current = chatIn(monthKey(RECENT_RUN));
		const before = chatIn(monthKey(lastMonth.toISOString()));
		assert.match(current.tooltip, /across all months/);
		assert.match(before.tooltip, /across all months/);
		// Each month shows only its own run; together they are the whole chat.
		const dollars = (node) => Number(/\$([0-9.]+)/.exec(node.description)[1]);
		assert.ok(dollars(current) > 0);
		assert.equal(
			Math.round((dollars(current) + dollars(before)) * 1e4),
			Math.round(Number(/cost \$([0-9.]+)/.exec(current.tooltip)[1]) * 1e4),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("This month is the calendar month so far, and sums only what ran in it", async () => {
	// 20 October: the 1st to the 20th, twenty days.
	const now = new Date("2026-10-20T15:30:00");
	const month = rangePeriods("month", now);
	assert.equal(month.resolution, "day");
	assert.equal(month.keys.length, 20);
	assert.equal(month.since.getFullYear(), 2026);
	assert.equal(month.since.getMonth(), 9);
	assert.equal(month.since.getDate(), 1);
	assert.equal(month.since.getHours(), 0);
	// The 1st is one day, not a week or a month.
	assert.equal(
		rangePeriods("month", new Date("2026-11-01T09:00:00")).keys.length,
		1,
	);
	// A 31-day month on its last day is 31 days.
	assert.equal(
		rangePeriods("month", new Date("2026-12-31T23:00:00")).keys.length,
		31,
	);

	const local = (monthIndex, day, hour) =>
		new Date(2026, monthIndex, day, hour, 0, 0).toISOString();
	const call = {
		inputTokens: 1000,
		outputTokens: 100,
		cachedInputTokens: 0,
		model: "gpt-5-6-sol",
	};
	const facts = [
		fact({
			calls: [call],
			record: { sessionId: "a", runId: "1", startedAt: local(9, 20, 14) },
		}),
		fact({
			calls: [call],
			record: { sessionId: "b", runId: "2", startedAt: local(9, 1, 0) },
		}),
		// the last day of September is not this month, but is inside 30 days
		fact({
			calls: [call],
			record: { sessionId: "c", runId: "3", startedAt: local(8, 30, 23) },
		}),
	].map((record) => usageRunFact(record, prices));
	const summary = summarizeUsageRange(facts, "month", now, []);
	assert.equal(summary.range, "month");
	assert.equal(summary.totals.runs, 2);
	assert.equal(summarizeUsageRange(facts, "30d", now, []).totals.runs, 3);
	assert.ok(USAGE_RANGES.includes("month"));
	// The tab offers it, between 30 days and 90 days.
	const library = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	assert.match(
		library,
		/\["30d", "30 days"\],\s*\["month", "This month"\],\s*\["90d", "90 days"\]/,
	);
	assert.match(library, /month: "This month"/);
});
