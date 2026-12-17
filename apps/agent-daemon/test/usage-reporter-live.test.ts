import { describe, expect, it } from "vitest";
import { eventsOfSavedRun, UsageReporter } from "../src/usage-reporter.js";

describe("reporting a cloud task's model calls as they happen", () => {
	const report = (calls: number) => ({
		runId: "run-1",
		sessionId: "s",
		providerId: "databricks",
		model: "m",
		autoRouted: false,
		escalated: false,
		usage: {
			inputTokens: calls * 10,
			outputTokens: calls,
			calls: Array.from({ length: calls }, (_, index) => ({
				inputTokens: 10,
				outputTokens: 1,
				callId: `c${index}`,
			})),
		},
	});

	it("sends only the calls not yet sent, with the keys the end-of-run report uses", async () => {
		const posted: Array<Record<string, unknown>> = [];
		const reporter = new UsageReporter({
			signedIn: () => true,
			post: async (_path, body) => {
				posted.push(body as Record<string, unknown>);
				return {};
			},
		});
		let sent = reporter.callsFrom(report(1), 0);
		sent = reporter.callsFrom(report(3), sent);
		expect(sent).toBe(3);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(posted.map((event) => event.idempotencyKey)).toEqual([
			"call:run-1:c0",
			"call:run-1:c1",
			"call:run-1:c2",
		]);
		// The report at the end repeats them under the same keys; the server
		// keeps one of each.
		reporter.run(report(3));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(new Set(posted.map((event) => event.idempotencyKey)).size).toBe(3);
	});
});

describe("a saved run's events include what its sub-agents and helpers spent", () => {
	const call = (model: string, input = 1000, output = 100) => ({
		model,
		inputTokens: input,
		outputTokens: output,
		cachedInputTokens: 0,
	});
	const usageOf = (...calls: ReturnType<typeof call>[]) => ({
		...calls[0]!,
		inputTokens: calls.reduce((n, c) => n + c.inputTokens, 0),
		outputTokens: calls.reduce((n, c) => n + c.outputTokens, 0),
		calls,
	});
	const run = {
		id: "run-1",
		startedAt: "2026-11-20T10:00:00.000Z",
		completedAt: "2026-11-20T10:05:00.000Z",
		primaryUsage: usageOf(call("opus"), call("opus")),
		subagentUsages: [
			{
				subagentRunId: "sub-a",
				usage: usageOf(call("sonnet"), call("sonnet"), call("sonnet")),
			},
			{ subagentRunId: "sub-b", usage: usageOf(call("sonnet")) },
		],
		auxiliaryUsages: [{ purpose: "title", usage: usageOf(call("haiku")) }],
	};

	it("sends the chat's own calls, each sub-agent's and the helper's, under their own keys", () => {
		const events = eventsOfSavedRun(run, "chat-1", "databricks");
		expect(events).toHaveLength(2 + 3 + 1 + 1);
		const keys = events.map((event) => event.key);
		expect(new Set(keys).size).toBe(keys.length);
		const bodies = events.map((event) => event.body);
		// every call belongs to the one chat
		expect(new Set(bodies.map((body) => body.chatId)).size).toBe(1);
		// sub-agent calls name their sub-agent; the chat's own and the helper's do not
		expect(bodies.filter((body) => body.subagentId === "sub-a")).toHaveLength(
			3,
		);
		expect(bodies.filter((body) => body.subagentId === "sub-b")).toHaveLength(
			1,
		);
		expect(bodies.filter((body) => body.subagentId === undefined)).toHaveLength(
			3,
		);
		expect(bodies.some((body) => body.runId === "run-1:title:0")).toBe(true);
		// the tokens add up to everything the run spent
		const total =
			run.primaryUsage.inputTokens +
			run.subagentUsages.reduce((n, c) => n + c.usage.inputTokens, 0) +
			run.auxiliaryUsages[0]!.usage.inputTokens;
		expect(events.reduce((n, event) => n + event.inputTokens, 0)).toBe(total);
	});

	it("does not send a combined total as the chat's own as well as its children", () => {
		const combined = usageOf(call("opus"), call("sonnet"), call("sonnet"));
		const events = eventsOfSavedRun(
			{
				id: "run-2",
				startedAt: "2026-11-20T10:00:00.000Z",
				usage: combined,
				subagentUsages: [
					{
						subagentRunId: "sub-c",
						usage: usageOf(call("sonnet"), call("sonnet")),
					},
				],
			},
			"chat-1",
			"databricks",
		);
		// only the sub-agent's two calls: the combined figure has no chat-only part
		expect(events).toHaveLength(2);
		expect(events.every((event) => event.body.subagentId === "sub-c")).toBe(
			true,
		);
		// a run with no children is sent as before
		const plain = eventsOfSavedRun(
			{ id: "run-3", startedAt: "2026-11-20T10:00:00.000Z", usage: combined },
			"chat-1",
			"databricks",
		);
		expect(plain).toHaveLength(3);
	});

	it("skips children that spent nothing", () => {
		const events = eventsOfSavedRun(
			{
				id: "run-4",
				startedAt: "2026-11-20T10:00:00.000Z",
				primaryUsage: usageOf(call("opus")),
				subagentUsages: [
					{ subagentRunId: "idle", usage: usageOf(call("sonnet", 0, 0)) },
				],
			},
			"chat-1",
			"databricks",
		);
		expect(events).toHaveLength(1);
	});
});
