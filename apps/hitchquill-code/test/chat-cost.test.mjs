import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";
import {
	approvalChoiceLabels,
	chatCostLines,
	formatChatUsd,
	parseChatBudgetInput,
	plainChatCost,
	plainContextRingText,
} from "../extension/media/chat-ui.mjs";
import { pricingModule, usageAuditModule } from "./pricing-module.mjs";

const require = createRequire(import.meta.url);
const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");
const [usageSource, chatTs, chatJs, chatCss, rpcTs, pkg, libraryJs] =
	await Promise.all([
		read("src/usage.ts"),
		read("src/chat.ts"),
		read("media/chat.js"),
		read("media/chat.css"),
		read("src/rpc.ts"),
		read("package.json"),
		read("media/library.js"),
	]);

const compiled = transformSync(usageSource, {
	loader: "ts",
	format: "cjs",
	target: "node20",
}).code;
const mod = { exports: {} };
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
							workspace: { getConfiguration: () => ({ get: () => "x" }) },
						}
					: name === "./databricksSignInError"
						? { DATABRICKS_SIGN_IN_ERROR: /never/ }
						: require(name),
	mod,
	mod.exports,
);
const { usageRunFact, summarizeEfficiency, rankChats, estimateRunCost } =
	mod.exports;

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
];
const close = (actual, expected, epsilon = 1e-6) =>
	assert.ok(
		Math.abs(actual - expected) < epsilon,
		`${actual} is not close to ${expected}`,
	);

const callOf = (extra = {}) => ({
	model: "gpt-5-6-sol",
	inputTokens: 100_000,
	outputTokens: 1_000,
	cachedInputTokens: 90_000,
	cacheWriteTokens: 5_000,
	...extra,
});

const record = (calls, overrides = {}) => {
	const startedAt = overrides.startedAt ?? new Date().toISOString();
	const usage = {
		inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
		outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
		modelCalls: calls.length,
		calls,
	};
	return {
		version: 1,
		sessionId: "s1",
		runId: "r1",
		title: "Chat",
		prompt: "Do it",
		startedAt,
		status: "completed",
		model: "gpt-5-6-sol",
		usage,
		priceSnapshot: null,
		pricingNote: "",
		estimatedCostUsd: estimateRunCost(usage, prices, startedAt),
		costBasis: "per-call",
		callEstimates: calls.map((call) => ({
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
				startedAt,
			),
			priceSource: "inference_costs_v3",
		})),
		...overrides,
	};
};

test("an unplanned cache break is priced at the write-over-read premium on its excess writes", () => {
	const run = usageRunFact(
		record([
			callOf(),
			callOf({
				prefixBreak: "tools",
				cachedInputTokens: 0,
				cacheWriteTokens: 100_000,
			}),
			callOf({
				prefixBreak: "prune",
				cachedInputTokens: 0,
				cacheWriteTokens: 100_000,
			}),
		]),
		prices,
	);
	// A normal call writes 5K; the break wrote 95K more, at (6.25 - 0.50) per M.
	close(run.calls[1].rebuildUsd, (95_000 * 5.75) / 1_000_000);
	// A deliberate prune is not a break and costs nothing here.
	assert.equal(run.calls[2].rebuildUsd ?? 0, 0);
	assert.equal(run.calls[0].rebuildUsd ?? 0, 0);
	const efficiency = summarizeEfficiency(run.calls);
	assert.equal(efficiency.prefixBreaks, 1);
	assert.equal(efficiency.pruneEvents, 1);
	close(efficiency.breakCostUsd, (95_000 * 5.75) / 1_000_000);
});

test("cache expiry between calls counts as a break and is priced too", () => {
	const run = usageRunFact(
		record([
			callOf(),
			callOf({
				prefixBreak: "idle",
				cachedInputTokens: 0,
				cacheWriteTokens: 55_000,
			}),
		]),
		prices,
	);
	const efficiency = summarizeEfficiency(run.calls);
	assert.equal(efficiency.idleMisses, 1);
	close(efficiency.breakCostUsd, (50_000 * 5.75) / 1_000_000);
});

test("calls without writes or a price table add no rebuild cost", () => {
	const noWrites = usageRunFact(
		record([
			callOf({ cacheWriteTokens: undefined }),
			callOf({ prefixBreak: "system", cacheWriteTokens: undefined }),
		]),
		prices,
	);
	assert.equal(summarizeEfficiency(noWrites.calls).breakCostUsd, 0);
	assert.equal(summarizeEfficiency(noWrites.calls).prefixBreaks, 1);
	const unpriced = usageRunFact(
		record([callOf({ prefixBreak: "messages" })]),
		[],
	);
	assert.equal(summarizeEfficiency(unpriced.calls).breakCostUsd, 0);
});

test("chats are ranked by cost with their cache hit rate, breaks and extra cost", () => {
	const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
	const cheap = usageRunFact(
		record([callOf()], {
			sessionId: "cheap",
			runId: "a",
			title: "Cheap chat",
			startedAt: at(30),
		}),
		prices,
	);
	const costly = [
		usageRunFact(
			record([callOf(), callOf({ outputTokens: 20_000 })], {
				sessionId: "costly",
				runId: "b",
				title: "Costly chat",
				startedAt: at(20),
			}),
			prices,
		),
		usageRunFact(
			record(
				[
					callOf({
						prefixBreak: "messages",
						cachedInputTokens: 0,
						cacheWriteTokens: 100_000,
					}),
				],
				{
					sessionId: "costly",
					runId: "c",
					title: "Costly chat",
					startedAt: at(10),
				},
			),
			prices,
		),
	];
	const rows = rankChats([cheap, ...costly]);
	assert.deepEqual(
		rows.map((row) => row.sessionId),
		["costly", "cheap"],
	);
	const [top, other] = rows;
	assert.equal(top.title, "Costly chat");
	assert.equal(top.calls, 3);
	assert.equal(top.cacheBreaks, 1);
	assert.ok(top.breakCostUsd > 0);
	// 90K + 90K + 0 cached of 300K input.
	close(top.cacheHitRate, 180_000 / 300_000);
	assert.equal(other.cacheBreaks, 0);
	assert.equal(other.breakCostUsd, 0);
	assert.equal(rankChats([cheap, ...costly], 1).length, 1);
});

test("the chat popover words spend, limit, cache and breaks", () => {
	assert.equal(chatCostLines(undefined), null);
	assert.equal(
		chatCostLines({ spentUsd: 0, calls: 0, cacheBreaks: 0, breakCostUsd: 0 }),
		null,
	);
	const lines = chatCostLines({
		spentUsd: 4.2,
		budgetUsd: 5,
		calls: 12,
		cacheHitRate: 0.823,
		cacheBreaks: 2,
		breakCostUsd: 0.141,
		approximate: true,
	});
	assert.deepEqual(lines, {
		level: "warn",
		percent: 84,
		spend: "about $4.20 of $5.00 limit",
		cache: "82% of input read from cache",
		subagents: null,
		orchestration: null,
		breaks: "Cache rebuilt 2 times without a plan, about $0.14 extra",
	});
	assert.equal(
		chatCostLines({
			spentUsd: 6,
			budgetUsd: 5,
			calls: 3,
			cacheBreaks: 0,
			breakCostUsd: 0,
		}).level,
		"over",
	);
	const open = chatCostLines({
		spentUsd: 0.004,
		calls: 1,
		cacheBreaks: 1,
		breakCostUsd: 0.001,
	});
	assert.equal(open.level, "ok");
	assert.equal(open.percent, null);
	assert.equal(open.spend, "<$0.01 spent");
	assert.equal(open.cache, null);
	assert.equal(open.breaks, "Cache rebuilt 1 time without a plan");
});

test("limit input: a number, empty for the default, nothing for junk", () => {
	assert.equal(parseChatBudgetInput("5"), 5);
	assert.equal(parseChatBudgetInput(" $2.50 "), 2.5);
	assert.equal(parseChatBudgetInput("0"), 0);
	assert.equal(parseChatBudgetInput(""), null);
	assert.equal(parseChatBudgetInput("   "), null);
	assert.equal(parseChatBudgetInput("abc"), undefined);
	assert.equal(parseChatBudgetInput("-3"), undefined);
	assert.equal(formatChatUsd(0), "$0.00");
	assert.equal(formatChatUsd(12.345), "$12.35");
});

test("the spend-limit approval offers Continue and Stop here", () => {
	assert.deepEqual(approvalChoiceLabels({ effect: "budget" }), {
		allow: "Continue",
		deny: "Stop here",
	});
	// Other approvals are unchanged.
	assert.equal(approvalChoiceLabels({ effect: "network" }).allow, "Allow");
	assert.match(chatJs, /budget: "Spend limit reached\. Continue\?"/);
	assert.match(chatJs, /budget: "This chat reached its spend limit\./);
});

test("the limit is a setting, reaches the daemon, and is editable from the context ring", () => {
	assert.match(pkg, /"hitchquill\.cost\.chatBudgetUsd"/);
	assert.match(rpcTs, /HITCHQUILL_CHAT_BUDGET_USD: String\(/);
	assert.match(
		rpcTs,
		/chatBudgetUsd\?: number,\n(?:\t\t[^\n]*\n)*\t\): Promise<\{/,
	);
	assert.match(rpcTs, /followUpRouterModel,\n\t\t\tchatBudgetUsd,\n/);
	assert.match(
		chatTs,
		/this\.draft\.chatBudgetUsd,\n(?:[^\n]*\n){0,6}?\t{4}\);\n\t\t\tawait draftSaved/,
	);
	assert.match(chatTs, /message\.type === "setChatBudget"/);
	assert.match(chatTs, /type: "chatBudgetChanged"/);
	assert.match(
		chatTs,
		/getContextUsage\(\n\t\t\t\tthis\.sessionId,[\s\S]*?this\.draft\.chatBudgetUsd/,
	);
	// The popover shows the section and keeps it current from live events.
	assert.match(
		chatJs,
		/contextPopover\.append\(head, bar, list, foot, chatCostSection\(\), more\)/,
	);
	assert.match(chatJs, /event\.type === "chat_cost"/);
	assert.match(chatJs, /data\.type === "chatBudgetChanged"/);
	assert.match(chatJs, /type: "setChatBudget", value/);
	assert.match(chatCss, /\.ctx-cost\[data-level="over"\]/);
});

test("the Library shows each chat's cache hit, breaks and the extra they cost", () => {
	assert.match(libraryJs, /function chatsCard\(summary\)/);
	assert.match(
		libraryJs,
		/costKillers\(summary, preview\),\s*chatsCard\(summary\)/,
	);
	assert.match(libraryJs, /text: "Cache breaks"/);
	assert.match(libraryJs, /text: "Extra cost"/);
	assert.match(libraryJs, /breakCostSentence\(efficiency\)/);
});

test("the business popover speaks plainly and keeps the detail one click away", () => {
	const jargon = /token|cache|compact|context|prune/i;
	const none = plainChatCost(undefined, 10);
	assert.equal(none.spend, "Nothing spent yet.");
	assert.equal(none.longChat, null);
	const mid = plainChatCost(
		{ spentUsd: 4.2, budgetUsd: 5, calls: 12, approximate: true },
		30,
	);
	assert.equal(mid.spend, "about $4.20 of $5.00 limit");
	assert.equal(mid.level, "warn");
	assert.equal(mid.percent, 84);
	assert.equal(mid.longChat, null);
	const long = plainChatCost({ spentUsd: 1, calls: 4 }, 50);
	assert.equal(long.spend, "$1.00 spent");
	assert.match(long.longChat, /new chat for a new topic will cost less/);
	for (const text of [
		none.spend,
		mid.spend,
		long.spend,
		long.longChat,
		plainContextRingText(12),
		plainContextRingText(95),
	])
		assert.doesNotMatch(text, jargon, text);
	assert.equal(plainContextRingText(12), "This chat is 12% full.");
	assert.match(plainContextRingText(95), /almost full/);
	assert.match(
		chatJs,
		/BUSINESS && !contextDetail\) return renderPlainContextPopover/,
	);
	assert.match(chatJs, /"Show detail"/);
	assert.match(chatJs, /"Hide detail"/);
	// Developers never get the toggle.
	assert.match(
		chatJs,
		/if \(BUSINESS\) contextPopover\.append\(contextDetailToggle\(true\)\)/,
	);
});

test("a failed or interrupted run offers a plain Restart HitchQuill to business users", () => {
	assert.match(chatJs, /function restartHitchQuillButton\(host\)/);
	assert.match(
		chatJs,
		/BUSINESS \? restartHitchQuillButton\(actions\) : setup/,
	);
	assert.match(chatJs, /type: "restartHitchQuill"/);
	assert.match(chatJs, /Restarting HitchQuill…/);
	// It says what happened afterwards, and never that chats are safe unasked.
	assert.match(chatJs, /function finishRestart\(state, stopped\)/);
	// The interrupted-run notice gets it too, and nothing says "daemon".
	assert.match(chatJs, /actions\.append\(restartHitchQuillButton\(actions\)\)/);
	const block = chatJs.slice(
		chatJs.indexOf("function restartHitchQuillButton"),
		chatJs.indexOf("function restartHitchQuillButton") + 900,
	);
	assert.doesNotMatch(block, /daemon/i);
});

test("a chat's cost says how much of it is a run still in progress", () => {
	const lines = chatCostLines({
		spentUsd: 4.2,
		runningUsd: 0.3,
		calls: 9,
		cacheBreaks: 0,
		breakCostUsd: 0,
	});
	assert.equal(
		lines.spend,
		"$4.20 spent (includes $0.30 for the run in progress)",
	);
	assert.equal(
		chatCostLines({ spentUsd: 4.2, calls: 9, cacheBreaks: 0, breakCostUsd: 0 })
			.spend,
		"$4.20 spent",
	);
});

test("a chat's cost says how much of it the sub-agents spent", async () => {
	const base = { spentUsd: 7.72, calls: 40, cacheBreaks: 0, breakCostUsd: 0 };
	// no sub-agents: no line
	assert.equal(chatCostLines(base)?.subagents, null);
	assert.equal(
		chatCostLines({ ...base, subagentUsd: 0, subagentCalls: 0 })?.subagents,
		null,
	);
	// some: how much of the total, and how many calls
	assert.equal(
		chatCostLines({ ...base, subagentUsd: 5.1, subagentCalls: 31 })?.subagents,
		"Sub-agents: $5.10 of that (31 calls)",
	);
	assert.equal(
		chatCostLines({ ...base, subagentUsd: 0.5, subagentCalls: 1 })?.subagents,
		"Sub-agents: $0.50 of that (1 call)",
	);
	// the popover draws the line between the cache lines and the rebuilds
	const { readFile } = await import("node:fs/promises");
	const page = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(
		page,
		/lines\.subagents,\s*lines\.orchestration,\s*lines\.breaks/,
	);
	// an orchestrator's chat also says what the whole orchestration has cost
	assert.equal(chatCostLines(base)?.orchestration, null);
	assert.equal(
		chatCostLines({
			...base,
			orchestrationUsd: 46.25,
			orchestrationStepsUsd: 41.32,
			orchestrationSteps: 7,
		})?.orchestration,
		"This orchestration in all: $46.25, $41.32 of it in 7 steps",
	);
});

test("a sub-agent's own view shows what it has spent, and keeps it current", async () => {
	const { readFile } = await import("node:fs/promises");
	const host = await readFile(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	// the numbers come from the daemon with the sub-agent, first load and each poll
	assert.match(host, /costUsd: run\.costUsd,\s*modelCalls: run\.modelCalls/);
	assert.match(
		host,
		/costUsd: current\.costUsd,\s*modelCalls: current\.modelCalls/,
	);
	// and the page writes them beside the steps, time and tokens
	assert.match(host, /<span id="stat-cost"><\/span>/);
	assert.match(host, /"Spend <b>"[\s\S]{0,200}formatUsd\(state\.costUsd\)/);
});
