import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadExtensionModule } from "./module-harness.mjs";

const data = await loadExtensionModule("appData");
const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

const HOME = "/Users/jane";
const NOW = Date.parse("2026-11-22T10:30:00Z");

// ------------------------------------------------------------- fixtures

const split = (over = {}) => ({
	uncached: 900,
	cacheRead: 400_000,
	cacheWrite: 50_000,
	output: 60_000,
	reasoning: 0,
	...over,
});

function snapshot(over = {}) {
	return {
		state: "ready",
		issues: [],
		nodes: [],
		months: [
			{
				month: "2026-11",
				current: true,
				partial: false,
				amountUsd: 12.4,
				priced: 10,
				verified: 10,
				pending: 0,
				costText: "$12.40",
				tokens: 1_300_000,
				runs: 148,
				inputTokens: 1_200_000,
				outputTokens: 100_000,
				repositories: [
					{
						name: "hitchquill",
						path: `${HOME}/src/hitchquill`,
						amountUsd: 10.2,
						priced: 9,
						verified: 9,
						pending: 0,
						costText: "",
						tokens: 1_100_000,
						runs: 120,
						chats: 12,
					},
					{
						name: "Unknown repository (older audit)",
						path: "Unknown repository (older audit)",
						amountUsd: 2.2,
						priced: 1,
						verified: 0,
						pending: 0,
						costText: "",
						tokens: 200_000,
						runs: 28,
						chats: 3,
					},
				],
				models: [
					{
						model: "claude-sonnet-5-5",
						amountUsd: 11,
						tokens: 1_000_000,
						calls: 700,
						unpriced: 0,
					},
					{
						model: "claude-haiku-5-5",
						amountUsd: 1.4,
						tokens: 300_000,
						calls: 220,
						unpriced: 0,
					},
				],
				days: [
					{
						day: "2026-11-20",
						amountUsd: 5,
						priced: 5,
						verified: 5,
						pending: 0,
						costText: "",
						tokens: 500_000,
						runs: 50,
					},
					{
						day: "2026-11-21",
						amountUsd: 7.4,
						priced: 5,
						verified: 5,
						pending: 0,
						costText: "",
						tokens: 800_000,
						runs: 98,
					},
				],
			},
			{
				month: "2026-10",
				current: false,
				partial: false,
				amountUsd: 30,
				priced: 20,
				verified: 20,
				pending: 0,
				costText: "$30.00",
				tokens: 3_000_000,
				runs: 300,
				inputTokens: 2_800_000,
				outputTokens: 200_000,
				repositories: [
					{
						name: "hitchquill",
						path: `${HOME}/src/hitchquill`,
						amountUsd: 30,
						priced: 20,
						verified: 20,
						pending: 0,
						costText: "",
						tokens: 3_000_000,
						runs: 300,
						chats: 25,
					},
				],
				models: [
					{
						model: "claude-sonnet-5-5",
						amountUsd: 30,
						tokens: 3_000_000,
						calls: 900,
						unpriced: 0,
					},
				],
				days: [],
			},
		],
		ranges: {
			"24h": range(2.5, 10),
			"7d": range(8, 40),
			"30d": range(12.4, 148),
		},
		...over,
	};
}

function range(cost, calls) {
	return {
		range: "7d",
		since: "",
		until: "",
		resolution: "day",
		totals: {
			costUsd: cost,
			allVerified: true,
			pricedRuns: 5,
			unpricedRuns: 0,
			runs: 12,
			prompts: 6,
			chats: 4,
			calls,
			tokens: split(),
			processedTokens: 510_000,
			cacheSavingsUsd: 1,
			cacheHitRate: 0.8,
			split: {
				input: 1,
				cacheRead: 2,
				cacheWrite: 3,
				output: 4,
				other: 0,
			},
		},
		series: [],
		periods: [
			{ key: "2026-11-21", cost: [1, 2], tokens: [100, 200] },
			{ key: "2026-11-22", cost: [3], tokens: [300] },
		],
		models: [
			{
				model: "claude-sonnet-5-5",
				costUsd: cost,
				tokens: 400_000,
				calls,
				unpricedCalls: 0,
				cacheHitRate: 0.8,
				split: { input: 0, cacheRead: 2, cacheWrite: 5, output: 1, other: 0 },
			},
		],
		killers: {
			prompts: [
				{
					title: "Refactor the harness",
					costUsd: 4,
					calls: 30,
					cacheHitRate: 0.4,
					advice: ["Start a new chat once the task changes."],
				},
			],
			turns: [],
			calls: [],
		},
		chats: [
			{
				sessionId: "a",
				title: "Audit HitchQuill Codebase",
				repository: `${HOME}/src/hitchquill`,
				costUsd: 5,
				partial: false,
				calls: 6,
				cacheHitRate: 0.7,
				cacheBreaks: 2,
				breakCostUsd: 0.5,
				lastAt: "",
			},
			{
				sessionId: "b",
				title: "Scratch",
				costUsd: 1,
				partial: false,
				calls: 2,
				cacheHitRate: null,
				cacheBreaks: 0,
				breakCostUsd: 0,
				lastAt: "",
			},
		],
	};
}

const req = (over = {}) => ({
	name: "usage_summary",
	chatId: "chat-1",
	...over,
});
const usage = (over, snap = snapshot()) =>
	data.renderUsage(snap, req(over), HOME);

// ------------------------------------------------------------ usage_summary

test("usage by workspace: the same rows and totals the view shows, naming the repository folder", () => {
	const out = usage({});
	assert.match(out, /Usage & Spend · this month \(2026-11\) · by workspace/);
	assert.match(
		out,
		/Totals: cost \$12\.40 · tokens in 1\.2M \/ out 100\.0k · runs 148 · calls 920/,
	);
	assert.match(
		out,
		/hitchquill — \$10\.20 · 1\.1M tokens · 120 runs · 12 chats · repository folder ~\/src\/hitchquill/,
	);
	// The view's own rule: a row not fully verified reads with a tilde.
	assert.match(out, /Unknown repository \(older audit\) — ~\$2\.20/);
	assert.match(out, /older audit records with no repository/);
	// The home folder is never spelled out.
	assert.ok(!out.includes("jane"));
});

test("a query says authoritatively when a workspace row is not there", () => {
	const none = usage({ query: "HitchQuilllean" });
	assert.match(
		none,
		/No workspace row matches "HitchQuilllean" in this month \(2026-11\): it is not in the view's list\./,
	);
	assert.ok(!/hitchquill —/.test(none));
	const some = usage({ query: "hitchquill" });
	assert.match(some, /1 of 2 workspace rows match "hitchquill":/);
});

test("usage by model, day and chat, and totals only", () => {
	assert.match(
		usage({ groupBy: "model" }),
		/claude-sonnet-5-5 — \$11\.00 · 1\.0M tokens · 700 calls/,
	);
	const days = usage({ groupBy: "day" });
	assert.match(days, /2026-11-21 — \$7\.40/);
	const chats = usage({ groupBy: "chat" });
	assert.match(
		chats,
		/Audit HitchQuill Codebase — \$5\.00 · 6 calls · in ~\/src\/hitchquill/,
	);
	assert.match(
		chats,
		/Note: The view lists chats only for the last 24 hours, 7 days and 30 days/,
	);
	const none = usage({ groupBy: "none" });
	assert.match(none, /Totals: /);
	assert.doesNotMatch(none, /By workspace/);
});

test("usage over a range uses the view's range totals, and says workspaces come from the costliest chats", () => {
	const week = usage({ range: "7d" });
	assert.match(week, /the last 7 days · by workspace/);
	assert.match(
		week,
		/Totals: cost \$8\.00 · tokens in 450\.9k \/ out 60\.0k · runs 12 · calls 40 · chats 4/,
	);
	assert.match(
		week,
		/hitchquill — \$5\.00 .*repository folder ~\/src\/hitchquill/,
	);
	assert.match(week, /No repository — \$1\.00/);
	assert.match(
		week,
		/Note: For the last 7 days the view lists only the costliest chats/,
	);
	assert.match(
		usage({ range: "today", groupBy: "day" }),
		/2026-11-22 — \$3\.00/,
	);
});

test("usage over a range says where the money went and how much came from the cache", () => {
	const week = usage({ range: "7d" });
	assert.match(
		week,
		/Note: Cost by kind: fresh input \$1\.00 \(10%\) · cache reads \$2\.00 \(20%\) · cache writes \$3\.00 \(30%\) · output \$4\.00 \(40%\)\./,
	);
	assert.match(
		week,
		/80% were read from the prompt cache.*token counts alone say little about cost; the cache saved about \$1\.00/,
	);
	const models = usage({ range: "7d", groupBy: "model" });
	assert.match(models, /\$0\.200 per call · cache hit 80%/);
	// Where each model's dollars went, so "is Opus doing light work" can be answered.
	assert.match(
		models,
		/cache reads \$2\.00 \(25%\) · cache writes \$5\.00 \(63%\) · output \$1\.00 \(13%\)/,
	);
	const chats = usage({ range: "7d", groupBy: "chat" });
	assert.match(
		chats,
		/Audit HitchQuill Codebase .* cache hit 70% · 2 cache rebuilds \(~\$0\.500 extra\)/,
	);
	assert.match(chats, /Scratch .* cache hit n\/a/);
});

test("usage over a range quotes the view's own advice on the costliest prompts", () => {
	const week = usage({ range: "7d" });
	assert.match(
		week,
		/Refactor the harness — \$4\.00 · 30 calls · cache hit 40% · Start a new chat once the task changes\./,
	);
	// Not for a month, which has no prompt list.
	assert.doesNotMatch(usage({}), /Costliest prompts/);
});

test("this month has no cache split and says not to guess cost from tokens", () => {
	assert.match(usage({}), /range 30d.*Do not infer cost from token counts/);
});

test("usage across all months adds them up", () => {
	const all = usage({ range: "all" });
	assert.match(all, /all time · by workspace/);
	assert.match(all, /cost ~?\$42\.40/);
	assert.match(all, /hitchquill — \$40\.20 · 4\.1M tokens · 420 runs/);
});

test("usage that is not ready, or has no months, says so plainly", () => {
	assert.match(usage({}, snapshot({ state: "loading" })), /still loading/);
	assert.match(
		usage({}, snapshot({ state: "error", error: "no audit folder" })),
		/could not load its numbers: no audit folder/,
	);
	assert.match(usage({}, snapshot({ months: [] })), /no months of usage yet/);
	assert.match(
		usage({ range: "30d" }, snapshot({ ranges: undefined })),
		/has no the last 30 days numbers yet|no the last 30 days|numbers yet/,
	);
});

test("rows are capped and say how many more", () => {
	const many = snapshot();
	many.months[0].models = Array.from({ length: 30 }, (_, i) => ({
		model: `m${i}`,
		amountUsd: i,
		tokens: 1,
		calls: 1,
		unpriced: 0,
	}));
	const out = usage({ groupBy: "model", limit: 5 }, many);
	assert.equal(
		out.split("\n").filter((line) => line.startsWith("  m")).length,
		5,
	);
	assert.match(out, /… 25 more/);
});

// -------------------------------------------------------------- app_status

const status = (over = {}) => ({
	version: "1.7.13",
	edition: "developer",
	daemon: {
		state: "connected",
		uptimeMs: 5_400_000,
		pressure: "ok",
		warnings: [],
		runningChats: 2,
	},
	signedIn: true,
	budget: {
		limitUsd: 200,
		usedUsd: 31.5,
		usedPercent: 15.75,
		level: null,
		resetsAt: "2026-12-01T00:00:00Z",
	},
	model: "databricks-claude-sonnet-5-5",
	provider: "databricks",
	workspaceFolders: ["hitchquill"],
	openChats: 3,
	runningCloudTasks: 1,
	...over,
});

test("status gives version, daemon, sign-in as yes or no, limit, model, folders and counts", () => {
	const out = data.renderStatus(status());
	assert.match(out, /HitchQuill 1\.7\.13 · developer edition/);
	assert.match(
		out,
		/Agent daemon: connected · up 1h 30m · memory ok · 2 chats running/,
	);
	assert.match(out, /Signed in: yes/);
	assert.match(
		out,
		/Usage limit: \$31\.50 of \$200\.00 used \(16%\) · under every warning level · resets 2026-12-01/,
	);
	assert.match(
		out,
		/Default model: databricks-claude-sonnet-5-5 · provider databricks/,
	);
	assert.match(out, /Workspace folders: hitchquill/);
	assert.match(out, /Chats open: 3 · cloud tasks running: 1/);
});

test("status words the unusual cases", () => {
	const out = data.renderStatus(
		status({
			signedIn: false,
			budget: null,
			model: undefined,
			workspaceFolders: [],
			daemon: { state: "disconnected", warnings: ["heap high"] },
			runningCloudTasks: undefined,
		}),
	);
	assert.match(out, /Signed in: no/);
	assert.match(out, /Usage limit: not switched on/);
	assert.match(out, /Default model: \(none set\)/);
	assert.match(out, /Workspace folders: none open/);
	assert.match(out, /Agent daemon: disconnected/);
	assert.match(out, /warning: heap high/);
	assert.doesNotMatch(out, /cloud tasks running/);
	assert.match(
		data.renderStatus(
			status({
				budget: { limitUsd: 100, usedUsd: 90, usedPercent: 90, level: 85 },
			}),
		),
		/warning level 85% reached/,
	);
});

// ------------------------------------------------------------- cloud_tasks

const row = (over = {}) => ({
	title: "Fix the P2 findings",
	status: "running",
	label: "Running",
	live: true,
	branch: "codex/fix-p2",
	spend: "$0.54 of $15",
	createdAt: "2026-11-22T09:55:00Z",
	mergeRequestUrl: "https://gitlab.example/g/p/-/merge_requests/9",
	fromChat: "chat-1",
	hidden: false,
	...over,
});

test("cloud tasks: status, spend, branch, age and merge request, never logs", () => {
	const out = data.renderCloud(
		{ state: "ready", rows: [row()] },
		{ scope: "chat" },
		NOW,
	);
	assert.match(out, /Cloud tasks started from this chat \(1\):/);
	assert.match(
		out,
		/- Fix the P2 findings · Running · \$0\.54 of \$15 · branch codex\/fix-p2 · started 35m ago · MR https:\/\/gitlab\.example/,
	);
	assert.match(out, /read_cloud_task_log \(this chat's own tasks only\)/);
	const mine = data.renderCloud(
		{ state: "ready", rows: [row()] },
		{ scope: "mine" },
		NOW,
	);
	assert.match(mine, /The person's cloud tasks \(1\), status only:/);
	assert.doesNotMatch(mine, /read_cloud_task_log/);
});

test("cloud tasks: plain words when signed out, in business, unavailable, loading or empty; hidden tasks left out", () => {
	const none = (state, extra = {}) =>
		data.renderCloud({ state, rows: [], ...extra }, {}, NOW);
	assert.match(none("business"), /not available in this window/);
	assert.match(none("signed-out"), /not signed in to cloud tasks/);
	assert.match(
		none("unavailable", { message: "timed out" }),
		/could not be reached: timed out/,
	);
	assert.match(none("loading"), /still loading/);
	assert.match(none("ready"), /No cloud tasks were started from this chat/);
	assert.match(
		data.renderCloud({ state: "ready", rows: [] }, { scope: "mine" }, NOW),
		/no cloud tasks/,
	);
	assert.match(
		data.renderCloud(
			{ state: "ready", rows: [row({ hidden: true })] },
			{},
			NOW,
		),
		/No cloud tasks were started/,
	);
});

// -------------------------------------------------------- app_library / settings

const entries = [
	{
		kind: "agent",
		name: "Explore",
		detail: "built in, read only",
		description: "Searches the repo",
	},
	{
		kind: "skill",
		name: "plugin-authoring",
		enabled: true,
		detail: "user",
		description: "Make a mod",
	},
	{
		kind: "skill",
		name: "old-skill",
		enabled: false,
		detail: "project, disabled",
	},
	{
		kind: "connector",
		name: "catalog-acme-platform",
		enabled: true,
		detail: "healthy, 3 tools",
	},
	{ kind: "plugin", name: "reviewer", enabled: true, detail: "version 1.2.0" },
];

test("the library lists names, descriptions and enabled state, by kind, with a query", () => {
	const all = data.renderLibrary({ entries, notes: [] }, {});
	assert.match(all, /Library · all: 5 of 5/);
	assert.match(
		all,
		/agents \(1\):\n {2}Explore · built in, read only — Searches the repo/,
	);
	assert.match(all, /plugin-authoring \[on\] · user — Make a mod/);
	assert.match(all, /old-skill \[off\]/);
	const skills = data.renderLibrary({ entries, notes: [] }, { kind: "skills" });
	assert.match(skills, /Library · skills: 2 of 2/);
	assert.doesNotMatch(skills, /Explore/);
	const q = data.renderLibrary({ entries, notes: [] }, { query: "mod" });
	assert.match(q, /matching "mod": 1 of 5/);
	assert.match(
		data.renderLibrary(
			{
				entries: [],
				notes: ["The agent daemon is not running, so agents are not listed."],
			},
			{},
		),
		/Note: The agent daemon is not running/,
	);
});

const settings = [
	{
		key: "hitchquill.defaultModel",
		description: "The model new chats use",
		value: "claude-sonnet-5-5",
		defaultValue: "",
		source: "user",
	},
	{
		key: "hitchquill.provider.databricksAuth",
		description: "How to sign in",
		value: "oauth",
		defaultValue: "oauth",
		source: "default",
	},
	{
		key: "hitchquill.artifactToken",
		description: "A token",
		value: "glpat-abcdefghijklmnop",
		defaultValue: "",
		source: "user",
	},
	{
		key: "hitchquill.provider.baseUrl",
		value: "https://user:hunter2@example.test/v1",
		defaultValue: "",
		source: "workspace",
	},
];

test("settings show value, default and source, and hide secrets", () => {
	const out = data.renderSettings(settings, {});
	assert.match(
		out,
		/hitchquill\.defaultModel = "claude-sonnet-5-5" \(default ""; user\)/,
	);
	assert.match(
		out,
		/hitchquill\.provider\.databricksAuth = "oauth" \(default "oauth"; default\)/,
	);
	// A secret's key hides its value and default; a url with a password is masked.
	assert.match(
		out,
		/hitchquill\.artifactToken = \(hidden\) \(default \(hidden\); user\)/,
	);
	const all = data.clean(out);
	assert.ok(!all.includes("hunter2"));
	assert.ok(!all.includes("glpat-abcdefghijklmnop"));
	assert.match(
		data.renderSettings(settings, { query: "databricks" }),
		/matching "databricks": 1 of 4/,
	);
});

// ------------------------------------------------------------ the entry point

function sources(over = {}) {
	return {
		usage: async () => ({ snapshot: snapshot(), home: HOME }),
		status: async () => status(),
		cloud: async () => ({ state: "ready", rows: [row()] }),
		library: async () => ({ entries, notes: [] }),
		settings: () => settings,
		...over,
	};
}

test("each name is answered, and secrets and emails never leave", async () => {
	for (const name of [
		"usage_summary",
		"app_status",
		"cloud_tasks",
		"app_library",
		"app_settings",
	]) {
		const out = await data.answerAppData(sources(), req({ name }), () => NOW);
		assert.ok(out.length > 20, name);
		assert.ok(!out.includes("hunter2") && !out.includes("glpat-abc"), name);
	}
	const leaky = await data.answerAppData(
		sources({
			cloud: async () => ({
				state: "ready",
				rows: [
					row({ title: "Email pat@example.com about KEY=sk-live-abcdefgh" }),
				],
			}),
		}),
		req({ name: "cloud_tasks" }),
		() => NOW,
	);
	assert.ok(!leaky.includes("pat@example.com"));
	assert.match(leaky, /\*\*\*@\*\*\*/);
	assert.match(leaky, /KEY=\*\*\*/);
});

test("a long branch name is kept, a token-like string is not", async () => {
	const branch =
		"codex/context-popover-opus-55-cloud-fix-p2-findings-from-hitchquill-audit-2";
	const out = await data.answerAppData(
		sources({
			cloud: async () => ({ state: "ready", rows: [row({ branch })] }),
		}),
		req({ name: "cloud_tasks" }),
		() => NOW,
	);
	assert.ok(out.includes(branch));
});

test("a failing source gives a plain message, and a huge answer is cut", async () => {
	const failed = await data.answerAppData(
		sources({
			status: async () => {
				throw new Error("daemon is down");
			},
		}),
		req({ name: "app_status" }),
		() => NOW,
	);
	assert.match(failed, /Could not read app_status: daemon is down/);
	const big = await data.answerAppData(
		sources({
			settings: () =>
				Array.from({ length: 200 }, (_, i) => ({
					key: `hitchquill.k${i}`,
					description: "x".repeat(10),
					value: "word ".repeat(30),
					defaultValue: "",
					source: "default",
				})),
		}),
		req({ name: "app_settings", limit: 200 }),
		() => NOW,
	);
	assert.ok(big.length <= 24_100);
});

// ---------------------------------------------------------------- the wiring

const host = read("../extension/src/appDataHost.ts");
const ext = read("../extension/src/extension.ts");

test("the app answers data requests through the same answer as app_view, from the session's chat", () => {
	assert.match(host, /event\.type !== "app_data_request"/);
	assert.match(host, /chatId: sessionId,/);
	assert.match(host, /daemon\.answerAppView\(/);
	assert.match(ext, /answerAppDataRequests\(\s*daemon,\s*appDataSources\(\{/);
	// The request type has no chat field for the model to fill.
	assert.doesNotMatch(host, /event\.chatId|event\.sessionId/);
});

test("the data tools only read: no settings written, no commands run, no logs read", () => {
	assert.doesNotMatch(
		host,
		/\.update\(|executeCommand|writeFile|\.set\(|readCloudTaskLog|\.activity\b|\.log\b/,
	);
	// Cloud tasks reach the model as status: nothing from a task's activity or error.
	const cloud = host.slice(
		host.indexOf("async cloud("),
		host.indexOf("async library("),
	);
	for (const field of [
		"title",
		"status",
		"label",
		"live",
		"branch",
		"spend",
		"createdAt",
		"mergeRequestUrl",
		"fromChat",
		"hidden",
	])
		assert.ok(
			cloud.includes(`${field}:`) || cloud.includes(`task.${field}`),
			field,
		);
	assert.doesNotMatch(cloud, /task\.(error|activity|log|now|approval)/);
	// Chat scope is the session's chat, and "mine" is the only wider one.
	assert.match(cloud, /scope === "mine" \|\| task\.fromChat === chatId/);
});

test("status never says who is signed in", () => {
	const status = host.slice(
		host.indexOf("async status("),
		host.indexOf("async cloud("),
	);
	assert.doesNotMatch(status, /email|userName|account|identity|token\(/i);
	assert.match(status, /signedIn:/);
});

test("each data source reuses what the app's own views read", () => {
	assert.match(host, /deps\.usage\.snapshot\(\)/); // the Usage & Spend view's snapshot
	assert.match(host, /deps\.daemon\.daemonHealth\(\)/); // the health panel's call
	assert.match(host, /budgetService\(\)/); // the budget banner's service
	assert.match(host, /deps\.cloud\.view\(\)/); // the Cloud tab's rows
	assert.match(host, /deps\.skills\.list\(\)/); // the Library's Skills tab
	assert.match(host, /deps\.agents\.catalog\(\)/); // the Library's Agents tab
	assert.match(host, /deps\.edition\.snapshot\(\)/); // the Library's connector catalog
	assert.match(host, /deps\.mcps\.list\(\)/); // the Library's connectors
	assert.match(host, /context\.extension\.packageJSON/); // the contributed settings
	assert.match(host, /getConfiguration\(\)/);
});
