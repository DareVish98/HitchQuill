import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { chatBudgetState, chatCostSummary } from "../src/chat-cost.js";
import { DeterministicFakeProvider } from "../src/provider.js";
import { resetBudgetPrices } from "../src/run-budget.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

beforeEach(() => resetBudgetPrices([]));

const BIG = {
	model: "claude-sonnet-4-5",
	inputTokens: 1_000_000,
	outputTokens: 0,
	modelCalls: 1,
	calls: [
		{ model: "claude-sonnet-4-5", inputTokens: 1_000_000, outputTokens: 0 },
	],
};

/* A chat's spend limit belongs to the chat. A Resume, a queued follow-up and a
 * child run reach the run loop without a limit of their own; they used to fall
 * back to the workspace default (none), so a chat could walk past its limit by
 * asking again. */

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-budget-carry-"));
	const messages: Array<Record<string, unknown>> = [];
	const server = new AgentServer(
		new DeterministicFakeProvider({
			events: [
				{ type: "model_usage", usage: BIG },
				{ type: "text", text: "step" },
				{ type: "done", usage: BIG },
			],
		}),
		(message) => messages.push(message as Record<string, unknown>),
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	const events = (runId: string) =>
		messages
			.filter((message) => message.method === "session/update")
			.map(
				(message) =>
					message.params as { runId?: string; event: Record<string, unknown> },
			)
			.filter(
				(update) => update.runId === runId || update.event.runId === runId,
			)
			.map((update) => update.event);
	let id = 1;
	const prompt = (runId: string, chatBudgetUsd?: number) =>
		server.receive({
			jsonrpc: "2.0",
			id: id++,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId,
				prompt: "work",
				...(chatBudgetUsd === undefined ? {} : { chatBudgetUsd }),
			},
		});
	const decide = (runId: string, requestId: string, decision: string) =>
		server.receive({
			jsonrpc: "2.0",
			id: id++,
			method: "approval/decide",
			params: { sessionId: "s1", runId, requestId, decision },
		});
	return { server, messages, events, prompt, decide };
}

describe("the chat's limit follows the chat", () => {
	it("applies to a later run that carries no limit of its own", async () => {
		const { server, events, prompt, decide } = await setup();
		await prompt("r1", 2);
		await waitFor(
			() => events("r1").some((event) => event.type === "approval_request"),
			{ intervalMs: 10 },
		);
		const ask = events("r1").find((e) => e.type === "approval_request") as {
			requestId: string;
		};
		await decide("r1", ask.requestId, "approve");
		await waitFor(() => events("r1").some((e) => e.type === "done"), {
			intervalMs: 10,
		});
		// The next run (a Resume or a queued follow-up looks like this to the run
		// loop) has no limit in its parameters. Before: it ran without a question.
		await prompt("r2");
		await waitFor(
			() => events("r2").some((event) => event.type === "approval_request"),
			{ intervalMs: 10, timeoutMs: 5000 },
		);
		const again = events("r2").find((e) => e.type === "approval_request") as {
			effect: string;
			reason: string;
		};
		expect(again.effect).toBe("budget");
		expect(again.reason).toMatch(/limit/);
		await server.shutdown();
	}, 20_000);

	it("a new, lower limit starts afresh instead of adding to what was agreed before", async () => {
		const { server, events, prompt, decide } = await setup();
		await prompt("r1", 2);
		await waitFor(
			() => events("r1").some((e) => e.type === "approval_request"),
			{
				intervalMs: 10,
			},
		);
		const ask = events("r1").find((e) => e.type === "approval_request") as {
			requestId: string;
		};
		await decide("r1", ask.requestId, "approve");
		await waitFor(() => events("r1").some((e) => e.type === "done"), {
			intervalMs: 10,
		});
		// About $3 is spent. With the old $2 approval still counted, a new $1
		// limit would stand at $3 (1 + 2) and read as already used up anyway, so
		// use a limit the old approval would have lifted clear of the spend.
		await prompt("r2", 2.5);
		await waitFor(
			() => events("r2").some((event) => event.type === "approval_request"),
			{ intervalMs: 10, timeoutMs: 5000 },
		);
		const asked = events("r2").find((e) => e.type === "approval_request") as {
			reason: string;
		};
		// The ask is made against $2.50, not $4.50 (2.5 + the earlier 2).
		expect(asked.reason).toMatch(/\$2\.50 limit/);
		await server.shutdown();
	}, 20_000);
});

describe("nonsense usage cannot lift the limit", () => {
	it("counts a NaN total as nothing and says it is an estimate", () => {
		const nonsense = {
			model: "claude-sonnet-4-5",
			inputTokens: Number.NaN,
			outputTokens: Number.NaN,
			calls: [
				{
					inputTokens: Number.NaN,
					outputTokens: 1,
					cachedInputTokens: Number.NaN,
				},
			],
		};
		const cost = chatCostSummary([nonsense], 5);
		expect(Number.isFinite(cost.spentUsd)).toBe(true);
		expect(cost.approximate).toBe(true);
		expect(cost.cacheHitRate).toBeUndefined();
	});

	it("never reports an unreadable total as under the limit", () => {
		expect(chatBudgetState(Number.NaN, 5)).not.toBe("ok");
		expect(chatBudgetState(1, 5)).toBe("ok");
		expect(chatBudgetState(5, 5)).toBe("over");
	});
});
