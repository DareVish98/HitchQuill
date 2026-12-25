import { chainCandidates } from "@hitchquill/core";
import { describe, expect, it } from "vitest";
import { eventsOfRun, featureOfTool, UsageReporter } from "./usage-reporter.js";

describe("chain routing", () => {
	it("orders models by the routing table and skips models that are unavailable", () => {
		expect(
			chainCandidates({
				availableModels: ["claude-sonnet-5-5", "claude-haiku-5-5", "other"],
				preferences: [
					{ family: "haiku-5", weight: 1 },
					{ family: "opus-5", weight: 1 },
					{ family: "sonnet-5", weight: 1 },
				],
			}),
		).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
	});
});

describe("usage reporter", () => {
	const make = (signedIn = true) => {
		const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
		const reporter = new UsageReporter(
			{
				signedIn: () => signedIn,
				post: async (path, body) => {
					posts.push({ path, body: body as Record<string, unknown> });
				},
			},
			() => new Date("2026-10-23T12:00:00.000Z"),
		);
		return { posts, reporter };
	};
	const settle = () => new Promise((resolve) => setImmediate(resolve));

	it("reports the 1-hour part of cache writes, so the server bills them as the app does", async () => {
		const { posts, reporter } = make();
		reporter.run({
			runId: "run-1h",
			sessionId: "s",
			providerId: "databricks",
			autoRouted: false,
			escalated: false,
			usage: {
				inputTokens: 1000,
				outputTokens: 10,
				calls: [
					{
						inputTokens: 1000,
						outputTokens: 10,
						cachedInputTokens: 600,
						cacheWriteTokens: 400,
						cacheWrite1hTokens: 300,
					},
				],
			},
		});
		await settle();
		expect(posts[0]?.body).toMatchObject({
			cacheReadTokens: 600,
			cacheWriteTokens: 400,
			cacheWrite1hTokens: 300,
		});
	});

	it("tells the server what it priced each call at, and the tier it ran at when it was not the standard one", async () => {
		const prices = [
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
				modelPattern: "claude-opus-5",
				serviceTier: "priority",
				inputPerMillion: 10,
				cachedInputPerMillion: 1,
				cacheWritePerMillion: 12.5,
				outputPerMillion: 50,
				priority: 1,
				source: "test",
			},
		];
		const report = {
			runId: "run-tier",
			sessionId: "s",
			providerId: "databricks",
			autoRouted: false,
			escalated: false,
			usage: {
				inputTokens: 100_000,
				outputTokens: 10_000,
				calls: [
					{
						inputTokens: 100_000,
						outputTokens: 10_000,
						model: "claude-opus-5-5",
					},
					{
						inputTokens: 100_000,
						outputTokens: 10_000,
						model: "claude-opus-5-5",
						serviceTier: "priority",
					},
				],
			},
		};
		const posts: Array<Record<string, unknown>> = [];
		const reporter = new UsageReporter(
			{
				signedIn: () => true,
				post: async (_path, body) => {
					posts.push(body as Record<string, unknown>);
				},
			},
			() => new Date("2026-10-23T12:00:00.000Z"),
			() => prices,
		);
		reporter.run(report);
		await settle();
		// 100K in + 10K out: $0.75 at the standard tier, $1.50 at priority.
		expect(posts.map((post) => post.reportedCostMicros)).toEqual([
			750_000, 1_500_000,
		]);
		expect(posts.map((post) => post.reportedCostBasis)).toEqual([
			"table",
			"table",
		]);
		expect(posts.map((post) => post.serviceTier)).toEqual([
			undefined,
			"priority",
		]);
		// With no rate card loaded the app would only be guessing at list rates,
		// so it sends no price and the server's own rows decide.
		const bare: Array<Record<string, unknown>> = [];
		new UsageReporter(
			{
				signedIn: () => true,
				post: async (_path, body) => {
					bare.push(body as Record<string, unknown>);
				},
			},
			() => new Date("2026-10-23T12:00:00.000Z"),
		).run(report);
		await settle();
		expect(bare).toHaveLength(2);
		// No rate table: the list-rate figure is still sent, marked as such, so
		// the server stores what the chat showed.
		for (const post of bare) {
			expect(post.reportedCostMicros).toEqual(expect.any(Number));
			expect(post.reportedCostBasis).toBe("list");
		}
		// The saved-run replay prices the same calls the same way.
		const replay = eventsOfRun(
			{ ...report, occurredAt: "2026-10-23T12:00:00.000Z" },
			() => prices,
		);
		expect(replay.map((event) => event.reportedCostMicros)).toEqual([
			750_000, 1_500_000,
		]);
		expect(replay.map((event) => event.body.serviceTier)).toEqual([
			undefined,
			"priority",
		]);
	});

	it("gives each call its own time, and a one-call run the run's", async () => {
		const { posts, reporter } = make();
		reporter.run({
			runId: "run-2",
			sessionId: "s",
			providerId: "databricks",
			autoRouted: false,
			escalated: false,
			durationMs: 9000,
			usage: {
				inputTokens: 30,
				outputTokens: 3,
				calls: [
					{ inputTokens: 10, outputTokens: 1, durationMs: 1500.4 },
					{ inputTokens: 20, outputTokens: 2, durationMs: 2500 },
				],
			},
		});
		reporter.run({
			runId: "run-3",
			sessionId: "s",
			providerId: "databricks",
			autoRouted: false,
			escalated: false,
			durationMs: 700,
			usage: { inputTokens: 5, outputTokens: 1 },
		});
		await settle();
		expect(posts.map((post) => post.body.latencyMs)).toEqual([1500, 2500, 700]);
	});

	it("reports one event per model call with counts only", async () => {
		const { posts, reporter } = make();
		reporter.run({
			runId: "run-1",
			sessionId: "session-secret-title",
			providerId: "databricks",
			model: "sonnet-5",
			autoRouted: true,
			escalated: false,
			durationMs: 1200.4,
			usage: {
				inputTokens: 30,
				outputTokens: 10,
				calls: [
					{ inputTokens: 10, outputTokens: 4, callId: "a", model: "haiku-5" },
					{ inputTokens: 20, outputTokens: 6, cachedInputTokens: 5 },
				],
			},
		});
		await settle();
		expect(posts).toHaveLength(2);
		expect(posts[0]?.path).toBe("/v1/usage/events");
		expect(posts[0]?.body).toMatchObject({
			idempotencyKey: "call:run-1:a",
			modelId: "haiku-5",
			actualInputTokens: 10,
			autoRouted: true,
		});
		expect(posts[1]?.body).toMatchObject({
			idempotencyKey: "call:run-1:1",
			modelId: "sonnet-5",
			cacheReadTokens: 5,
		});
		const sent = JSON.stringify(posts);
		expect(sent).not.toContain("session-secret-title");
		expect(posts[0]?.body.chatId).toMatch(/^[a-f0-9]{16}$/);
	});

	it("classifies tools, connectors and skills by name only", () => {
		expect(featureOfTool({ tool: "mcpTool", serverId: "wiki" })).toEqual({
			kind: "mcp",
			id: "wiki",
		});
		expect(
			featureOfTool({
				tool: "readFile",
				path: "/Users/x/.hitchquill/skills/summarise/SKILL.md",
			}),
		).toEqual({ kind: "skill", id: "summarise" });
		expect(featureOfTool({ tool: "readFile", path: "/a/b.ts" })).toEqual({
			kind: "tool",
			id: "readFile",
		});
	});

	it("sends nothing when signed out and never throws on failures", async () => {
		const signedOut = make(false);
		signedOut.reporter.tool({
			runId: "r",
			requestId: "q",
			providerId: "p",
			request: { tool: "run" },
		});
		await settle();
		expect(signedOut.posts).toHaveLength(0);
		const failing = new UsageReporter({
			signedIn: () => true,
			post: async () => {
				throw new Error("offline");
			},
		});
		expect(() =>
			failing.tool({
				runId: "r",
				requestId: "q",
				providerId: "p",
				request: { tool: "run" },
			}),
		).not.toThrow();
		await settle();
	});
});
