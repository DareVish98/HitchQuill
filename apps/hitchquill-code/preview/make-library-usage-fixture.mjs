// Regenerates preview/library-usage-data.json: a Usage snapshot produced by
// the real UsageTree (src/usage.ts) from synthetic chats shaped like heavy
// agent use (long tool loops re-reading a large cached context).
//   node apps/hitchquill-code/preview/make-library-usage-fixture.mjs
// Deterministic for a given day; the snapshot is relative to "now".
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const source = await readFile(
	new URL("../extension/src/usage.ts", import.meta.url),
	"utf8",
);
const module = { exports: {} };
new Function(
	"require",
	"module",
	"exports",
	transformSync(source, { loader: "ts", format: "cjs", target: "node20" }).code,
)(
	(name) =>
		name === "vscode"
			? {
					EventEmitter: class {
						event = () => {};
						fire() {}
					},
					Uri: { file: (path) => ({ fsPath: path }) },
					workspace: { getConfiguration: () => ({ get: () => "preview" }) },
				}
			: require(name),
	module,
	module.exports,
);
const { UsageTree } = module.exports;

const source_ = "main.billing.model_pricing";
const rate = (modelPattern, input, cached, write, output) => ({
	modelPattern,
	serviceTier: "standard",
	inputPerMillion: input,
	cachedInputPerMillion: cached,
	cacheWritePerMillion: write,
	outputPerMillion: output,
	priority: 1,
	source: source_,
});
const prices = [
	rate("gpt-5-6-sol", 1.25, 0.125, 1.25, 10),
	rate("gpt-5-6-luna", 0.25, 0.025, 0.25, 2),
	rate("claude-opus-5-5", 5, 0.5, 6.25, 25),
];

// mulberry32: small, seeded, good enough for a preview.
let seed = 20261020;
const random = () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
	return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
};
const pick = (items) => items[Math.floor(random() * items.length)];
const home = "/Users/jane/src";
const repos = [
	[`${home}/sample-app`, 0.86],
	[`${home}/Ops.Automation`, 0.1],
	[`${home}/Beacon`, 0.04],
];
const titles = [
	"HitchQuill redesign: Library and Usage",
	"Quick replies epic summary",
	"Investigate flaky usage reconciliation",
	"Agent loop parity with Claude Code",
	"Worktree review flow",
	"Prompt cache regression in tool loop",
	"Databricks cost table backfill",
	"Canvas publish permissions",
	"OpenCode harness model routing",
	"Composer slash suggestions",
];
const prompts = [
	"Consolidate the activity bar into one HitchQuill container and keep every view reachable",
	"Find why the cache hit rate drops after the first tool round and fix it",
	"Rebuild the usage page with a daily chart and cost breakdown",
	"Run the full extension test suite and fix every failure",
	"Review the orchestration board diff and list regressions",
	"Summarize the quick replies epic for the weekly update",
	"Port the agent loop retries to match the Codex behaviour",
	"Explain the reconciliation failures in the audit log",
];

const now = Date.now();
const day = 86_400_000;
const sessionsByRepo = new Map(repos.map(([path]) => [path, []]));
let runCounter = 0;
let requestCounter = 0;
const exactIds = new Set();
for (let chat = 0; chat < 110; chat++) {
	const roll = random();
	const repo =
		roll < repos[0][1]
			? repos[0][0]
			: roll < repos[0][1] + repos[1][1]
				? repos[1][0]
				: repos[2][0];
	const age = Math.floor(random() ** 1.4 * 84) * day + random() * day;
	const created = now - age;
	const session = {
		id: `chat-${chat}`,
		title: titles[chat % titles.length],
		createdAt: new Date(created).toISOString(),
		updatedAt: new Date(created).toISOString(),
		activeModel: "gpt-5-6-sol",
		messages: [],
		runs: [],
	};
	const turns = 2 + Math.floor(random() * 7);
	let at = created;
	for (let turn = 0; turn < turns; turn++) {
		at += (5 + random() * 40) * 60_000;
		if (at > now - 60_000) break;
		const runId = `run-${++runCounter}`;
		const model =
			random() < 0.8
				? "gpt-5-6-sol"
				: random() < 0.85
					? "gpt-5-6-luna"
					: "claude-opus-5-5";
		const callCount = Math.max(1, Math.round(random() ** 1.6 * 46));
		const context = 60_000 + random() ** 1.3 * 420_000;
		const coldCache = random() < 0.07;
		const calls = [];
		for (let index = 0; index < callCount; index++) {
			const input = Math.round(context * (0.7 + (index / callCount) * 0.5));
			const hit = coldCache ? 0.05 + random() * 0.2 : 0.9 + random() * 0.08;
			const cached = Math.round(
				input * (index === 0 ? (turn ? hit * 0.6 : 0) : hit),
			);
			const write =
				model === "claude-opus-5-5" ? Math.round((input - cached) * 0.6) : 0;
			const output = Math.round(400 + random() ** 2 * 9_000);
			const requestId = `req_${++requestCounter}`;
			if (random() < 0.82) exactIds.add(requestId);
			calls.push({
				inputTokens: input,
				outputTokens: output,
				cachedInputTokens: cached,
				...(model === "claude-opus-5-5" ? { cacheWriteTokens: write } : {}),
				reasoningTokens: Math.round(output * 0.4),
				model,
				serviceTier: "default",
				requestId,
			});
		}
		const sum = (field) =>
			calls.reduce((total, call) => total + (call[field] ?? 0), 0);
		const resumed = turn > 0 && random() < 0.12;
		if (!resumed)
			session.messages.push({
				id: `m-${runId}`,
				role: "user",
				content: pick(prompts),
				createdAt: new Date(at).toISOString(),
				runId,
			});
		session.runs.push({
			id: runId,
			sessionId: session.id,
			status: "completed",
			startedAt: new Date(at).toISOString(),
			updatedAt: new Date(at + 60_000).toISOString(),
			completedAt: new Date(at + 60_000).toISOString(),
			usage: {
				inputTokens: sum("inputTokens"),
				outputTokens: sum("outputTokens"),
				cachedInputTokens: sum("cachedInputTokens"),
				reasoningTokens: sum("reasoningTokens"),
				modelCalls: calls.length,
				model,
				calls,
			},
			criteria: [],
			evidence: [],
		});
		at += callCount * 20_000;
	}
	sessionsByRepo.get(repo).push(session);
}

const root = await mkdtemp(join(tmpdir(), "hitchquill-usage-fixture-"));
try {
	const daemons = repos.map(([path]) => ({
		workspaceRoot: path,
		getModelPrices: async () => ({
			prices,
			source: source_,
			asOf: new Date().toISOString(),
		}),
		listSessions: async ({ offset }) =>
			offset ? [] : sessionsByRepo.get(path),
		getTaggedCalls: async () => ({ calls: [] }),
		// Most recent calls match an exact Databricks request cost, a little
		// under the list-rate estimate.
		getRequestCosts: async (_warehouse, ids) => ({
			costs: ids
				.filter((id) => exactIds.has(id))
				.map((id) => {
					for (const sessions of sessionsByRepo.values())
						for (const session of sessions)
							for (const run of session.runs)
								for (const call of run.usage.calls)
									if (call.requestId === id) {
										const rates = prices.find(
											(price) => price.modelPattern === call.model,
										);
										const cost =
											((call.inputTokens -
												call.cachedInputTokens -
												(call.cacheWriteTokens ?? 0)) *
												rates.inputPerMillion +
												call.cachedInputTokens * rates.cachedInputPerMillion +
												(call.cacheWriteTokens ?? 0) *
													rates.cacheWritePerMillion +
												call.outputTokens * rates.outputPerMillion) /
											1_000_000;
										return { requestId: id, costUsd: cost * 0.97 };
									}
					return { requestId: id, costUsd: 0 };
				}),
		}),
	}));
	const tree = new UsageTree(daemons[0], root, async () => daemons);
	await tree.refresh();
	const snapshot = tree.snapshot();
	// Keep the preview light: two chats per workspace, two turns per chat,
	// four calls per turn.
	const trim = (nodes, depth) =>
		nodes.map((node) => ({
			...node,
			children: node.children
				? trim(
						depth === 1
							? node.children.slice(0, 2)
							: depth === 2
								? node.children.slice(0, 2)
								: depth === 3
									? [
											...node.children
												.filter((child) => !child.id.startsWith("call:"))
												.slice(0, -1),
											...node.children
												.filter((child) => child.id.startsWith("call:"))
												.slice(0, 4),
											...node.children.slice(-1),
										]
									: node.children,
						depth + 1,
					)
				: undefined,
		}));
	snapshot.nodes = trim(snapshot.nodes, 0);
	snapshot.months = snapshot.months.slice(0, 3);
	for (const month of snapshot.months) month.days = month.days.slice(0, 12);
	const output = new URL("./library-usage-data.json", import.meta.url);
	await writeFile(output, `${JSON.stringify(snapshot)}\n`);
	// Format like every other tracked file so lint stays clean.
	spawnSync(
		process.execPath,
		[
			fileURLToPath(
				new URL(
					"../../../node_modules/@biomejs/biome/bin/biome",
					import.meta.url,
				),
			),
			"format",
			"--write",
			fileURLToPath(output),
		],
		{ stdio: "ignore" },
	);
	const october = snapshot.ranges["30d"].totals;
	console.log(
		`30d: $${october.costUsd.toFixed(2)} · ${(october.processedTokens / 1e6).toFixed(0)}M tokens · ${october.runs} turns`,
	);
} finally {
	await rm(root, { recursive: true, force: true });
}
