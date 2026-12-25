import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
	chatBudgetState,
	chatCostSummary,
	chatCostUsages,
	chatSubagentSpend,
	effectiveChatBudgetUsd,
	runUsageParts,
	subagentSpend,
} from "../src/chat-cost.js";
import { DeterministicFakeProvider } from "../src/provider.js";
import { resetBudgetPrices } from "../src/run-budget.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

beforeEach(() => resetBudgetPrices([]));

const call = (extra: Record<string, unknown> = {}) => ({
	model: "claude-sonnet-4-5",
	inputTokens: 100_000,
	outputTokens: 1_000,
	cachedInputTokens: 90_000,
	cacheWriteTokens: 5_000,
	...extra,
});

describe("chat cost summary", () => {
	it("adds up spend over runs and reports the cache hit rate", () => {
		const usage = { ...call(), model: "claude-sonnet-4-5", calls: [call()] };
		const cost = chatCostSummary([usage, usage, undefined], 5);
		// 2 × (5k uncached·3 + 90k read·0.3 + 5k write·3.75 + 1k out·15) / 1M
		expect(cost.spentUsd).toBeCloseTo(2 * 0.07575, 4);
		expect(cost.budgetUsd).toBe(5);
		expect(cost.calls).toBe(2);
		expect(cost.cacheHitRate).toBeCloseTo(0.9, 5);
		expect(cost.cacheBreaks).toBe(0);
		expect(cost.breakCostUsd).toBe(0);
		expect(cost.approximate).toBe(true);
	});

	it("leaves the hit rate out when the provider reports no cache reads", () => {
		const usage = {
			model: "claude-sonnet-4-5",
			inputTokens: 1_000,
			outputTokens: 10,
			calls: [{ inputTokens: 1_000, outputTokens: 10 }],
		};
		expect(chatCostSummary([usage]).cacheHitRate).toBeUndefined();
		expect(chatCostSummary([usage]).budgetUsd).toBeUndefined();
	});

	it("counts unplanned rebuilds and prices the excess writes, not deliberate prunes", () => {
		const usage = {
			model: "claude-sonnet-4-5",
			inputTokens: 0,
			outputTokens: 0,
			calls: [
				call(),
				call({
					prefixBreak: "tools",
					cacheWriteTokens: 105_000,
					cachedInputTokens: 0,
				}),
				call({
					prefixBreak: "idle",
					cacheWriteTokens: 55_000,
					cachedInputTokens: 0,
				}),
				call({
					prefixBreak: "prune",
					cacheWriteTokens: 55_000,
					cachedInputTokens: 0,
				}),
			],
		};
		const cost = chatCostSummary([usage]);
		expect(cost.cacheBreaks).toBe(2);
		// A normal call writes 5k; excess = 100k and 50k at (3.75 - 0.3) per M.
		expect(cost.breakCostUsd).toBeCloseTo((150_000 * 3.45) / 1_000_000, 4);
	});

	it("takes a chat's own limit over the default, and 0 turns it off", () => {
		expect(effectiveChatBudgetUsd(undefined, 10)).toBe(10);
		expect(effectiveChatBudgetUsd(2, 10)).toBe(2);
		expect(effectiveChatBudgetUsd(0, 10)).toBe(0);
		expect(effectiveChatBudgetUsd(undefined, 0)).toBe(0);
	});

	it("warns at 80% and is over at the limit", () => {
		expect(chatBudgetState(7.9, 10)).toBe("ok");
		expect(chatBudgetState(8, 10)).toBe("warn");
		expect(chatBudgetState(10, 10)).toBe("over");
		expect(chatBudgetState(50, 0)).toBe("ok");
	});
});

/** One model call costing about $3 (1M uncached Sonnet input tokens). */
const BIG = {
	model: "claude-sonnet-4-5",
	inputTokens: 1_000_000,
	outputTokens: 0,
	modelCalls: 1,
	calls: [
		{ model: "claude-sonnet-4-5", inputTokens: 1_000_000, outputTokens: 0 },
	],
};

async function start(budget: number | undefined, runId: string) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-chat-budget-"));
	const messages: Array<Record<string, unknown>> = [];
	const store = new SessionStore(join(root, "sessions.json"));
	const provider = new DeterministicFakeProvider({
		events: [
			{ type: "model_usage", usage: BIG },
			{ type: "text", text: "second step" },
			{ type: "done", usage: BIG },
		],
	});
	const server = new AgentServer(
		provider,
		(message) => messages.push(message as Record<string, unknown>),
		store,
		{ workspaceRoot: root },
	);
	const replies = () => messages;
	const events = () =>
		messages
			.filter((message) => message.method === "session/update")
			.map(
				(message) =>
					(message.params as { event: Record<string, unknown> }).event,
			);
	const prompt = (id: number, run: string, chatBudgetUsd = budget) =>
		server.receive({
			jsonrpc: "2.0",
			id,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: run,
				prompt: "work",
				...(chatBudgetUsd === undefined ? {} : { chatBudgetUsd }),
			},
		});
	await prompt(1, runId);
	return { server, events, replies, prompt, store };
}

describe("chat spend limit in the run loop", () => {
	it("publishes the chat's cost after each model call", async () => {
		const { server, events } = await start(undefined, "r1");
		await waitFor(() => events().some((e) => e.type === "done"), {
			intervalMs: 10,
		});
		const costs = events().filter((e) => e.type === "chat_cost");
		expect(costs.length).toBeGreaterThan(0);
		expect(
			(costs[0] as { cost: { spentUsd: number; budgetUsd?: number } }).cost,
		).toMatchObject({ spentUsd: expect.closeTo(3, 1) });
		expect(
			(costs[0] as { cost: { budgetUsd?: number } }).cost.budgetUsd,
		).toBeUndefined();
		// Nothing has finished yet, so all of it is the run in progress.
		const first = (
			costs[0] as { cost: { spentUsd: number; runningUsd?: number } }
		).cost;
		expect(first.runningUsd).toBeCloseTo(first.spentUsd, 6);
		expect(events().some((e) => e.type === "approval_request")).toBe(false);
		await server.shutdown();
	});

	it("warns at 80% of the limit and keeps going", async () => {
		const { server, events } = await start(3.5, "r1");
		await waitFor(() => events().some((e) => e.type === "done"), {
			intervalMs: 10,
		});
		const warning = events().find(
			(e) => e.type === "notice" && e.kind === "chat_budget",
		);
		expect(warning?.message).toMatch(/of its \$3\.50 limit \(80%\)/);
		expect(events().some((e) => e.type === "approval_request")).toBe(false);
		await server.shutdown();
	});

	it("asks at the limit, and declining stops the run", async () => {
		const { server, events } = await start(2, "r1");
		await waitFor(() => events().some((e) => e.type === "approval_request"), {
			intervalMs: 10,
		});
		const ask = events().find((e) => e.type === "approval_request") as {
			effect: string;
			reason: string;
			requestId: string;
		};
		expect(ask.effect).toBe("budget");
		expect(ask.reason).toMatch(/reaching its \$2\.00 limit/);
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "approval/decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: ask.requestId,
				decision: "deny",
			},
		});
		await waitFor(() => events().some((e) => e.type === "error"), {
			intervalMs: 10,
		});
		expect(events().find((e) => e.type === "error")?.message).toMatch(
			/reached its \$2\.00 spend limit/,
		);
		expect(events().some((e) => e.type === "done")).toBe(false);
		await server.shutdown();
	});

	it("continues when approved, and asks again a full limit later", async () => {
		const { server, events } = await start(2, "r1");
		await waitFor(() => events().some((e) => e.type === "approval_request"), {
			intervalMs: 10,
		});
		const ask = events().find((e) => e.type === "approval_request") as {
			requestId: string;
		};
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "approval/decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: ask.requestId,
				decision: "approve",
			},
		});
		// $3 is under the new $4 limit but over its 80%: a warning, no second ask.
		await waitFor(() => events().some((e) => e.type === "done"), {
			intervalMs: 10,
		});
		expect(events().filter((e) => e.type === "approval_request")).toHaveLength(
			1,
		);
		const cost = events()
			.filter((e) => e.type === "chat_cost")
			.at(-1) as {
			cost: { budgetUsd: number };
		};
		expect(cost.cost.budgetUsd).toBe(4);
		await server.shutdown();
	});

	it("reports the chat's cost when its context usage is asked for later", async () => {
		const { server, events, replies } = await start(10, "r1");
		await waitFor(() => events().some((e) => e.type === "done"), {
			intervalMs: 10,
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 9,
			method: "context/limits/get",
			params: { sessionId: "s1", chatBudgetUsd: 10 },
		});
		await waitFor(() => replies().some((m) => m.id === 9), { intervalMs: 10 });
		const reply = replies().find((m) => m.id === 9) as {
			result: { chatCost: { spentUsd: number; budgetUsd: number } };
		};
		expect(reply.result.chatCost.budgetUsd).toBe(10);
		expect(reply.result.chatCost.spentUsd).toBeGreaterThan(2);
		await server.shutdown();
	});

	it("a limit of 0 on the chat turns the limit off", async () => {
		const { server, events } = await start(0, "r1");
		await waitFor(() => events().some((e) => e.type === "done"), {
			intervalMs: 10,
		});
		expect(events().some((e) => e.type === "approval_request")).toBe(false);
		await server.shutdown();
	});
});

describe("a chat's cost while a run with sub-agents is going", () => {
	const usage = (calls: number) => ({
		...call(),
		calls: Array.from({ length: calls }, () => call()),
	});
	const one = chatCostSummary([usage(1)]).spentUsd;

	it("counts the sub-agents' spend so far, not only the running turn's own", () => {
		const runs = [
			{ id: "done", usage: usage(2) },
			{
				id: "now",
				usage: usage(1),
				subagentUsages: [{ usage: usage(30) }, { usage: usage(20) }],
				auxiliaryUsages: [{ usage: usage(1) }],
			},
		];
		const live = chatCostSummary(chatCostUsages(runs, "now", usage(1)));
		// 2 earlier calls + 1 live + 50 in sub-agents + 1 helper
		expect(live.spentUsd).toBeCloseTo(54 * one, 6);
		expect(live.calls).toBe(54);
		// the old arithmetic: everything but the running run's own call
		const before = chatCostSummary([usage(2), usage(1)]);
		expect(before.calls).toBe(3);
		expect(live.spentUsd).toBeGreaterThan(before.spentUsd * 10);
	});

	it("counts a finished run once, from its saved total", () => {
		const runs = [
			{
				id: "a",
				usage: usage(35),
				subagentUsages: [{ usage: usage(30) }],
			},
		];
		// not the running one: its saved total (which already holds the sub-agents)
		const live = chatCostSummary(chatCostUsages(runs, "other", undefined));
		expect(live.calls).toBe(35);
	});
});

describe("how much of a chat's spend was its sub-agents'", () => {
	const usage = (calls: number) => ({
		...call(),
		calls: Array.from({ length: calls }, () => call()),
	});
	const one = chatCostSummary([usage(1)]).spentUsd;

	it("adds up every run's sub-agents, and none of the chat's own calls", () => {
		const runs = [
			{ usage: usage(3) },
			{ subagentUsages: [{ usage: usage(30) }, { usage: usage(20) }] },
			{ subagentUsages: [{ usage: usage(5) }] },
		];
		const spent = chatSubagentSpend(runs);
		expect(spent.calls).toBe(55);
		expect(spent.usd).toBeCloseTo(55 * one, 6);
		expect(chatSubagentSpend([{ usage: usage(9) }])).toEqual({
			usd: 0,
			calls: 0,
		});
	});

	it("prices one sub-agent from its saved usage", () => {
		const spent = subagentSpend(usage(10));
		expect(spent.calls).toBe(10);
		expect(spent.usd).toBeCloseTo(10 * one, 6);
	});
});

describe("a run's cost, part by part", () => {
	it("prices each part with its own model and cache figures, as the server does", () => {
		// The run's own calls on Opus with their cache; a helper call on Haiku
		// that kept no call list. Merged, the run would lose both.
		const own = {
			...call({ model: "claude-opus-5-5" }),
			calls: [call({ model: "claude-opus-5-5" })],
		};
		const helper = call({ model: "claude-haiku-4-5", cachedInputTokens: 0 });
		const run = {
			id: "r1",
			usage: { inputTokens: 200_000, outputTokens: 2_000 },
			primaryUsage: own,
			auxiliaryUsages: [{ purpose: "title", usage: helper }],
		};
		const parts = runUsageParts(run);
		expect(parts).toEqual([own, helper]);
		expect(chatCostSummary(chatCostUsages([run], undefined)).spentUsd).toBe(
			chatCostSummary([own, helper]).spentUsd,
		);
	});

	it("keeps an older run's merged total when it has nothing else", () => {
		const usage = call();
		expect(runUsageParts({ id: "old", usage })).toEqual([usage]);
	});

	it("fills the run's model in for its own calls", () => {
		const own = { inputTokens: 10, outputTokens: 1 };
		const [part] = runUsageParts({
			id: "r",
			model: "claude-opus-5-5",
			primaryUsage: own,
		});
		expect(part?.model).toBe("claude-opus-5-5");
	});
});
