import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
});

/** A session whose one run used `millionInputTokens` of Sonnet input: $3 each at list rates. */
const session = (
	id: string,
	millionInputTokens: number,
	metadata: Record<string, unknown> = {},
) =>
	({
		id,
		contextMetadata: metadata,
		runs: [
			{
				id: `${id}-run`,
				usage: {
					inputTokens: millionInputTokens * 1_000_000,
					outputTokens: 0,
					model: "claude-sonnet-5-5",
				},
			},
		],
	}) as never;

async function server() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-orch-budget-"));
	roots.push(root);
	const provider = {
		async *complete() {
			yield { type: "done" as const };
		},
	};
	const instance = new AgentServer(
		provider as never,
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	await (Reflect.get(instance, "recovered") as Promise<unknown>);
	const budget = (parent: unknown, children: unknown[]) =>
		(
			Reflect.get(instance, "orchestrationBudget") as (
				p: unknown,
				c: unknown[],
			) => Promise<
				{ limit: number; spent: number; reached: boolean } | undefined
			>
		).call(instance, parent, children);
	return { instance, budget };
}

describe("an orchestration's spend limit", () => {
	it("adds up the parent and every child, and says when it is reached", async () => {
		const { instance, budget } = await server();
		try {
			const parent = session("p", 1, { orchestrationBudgetUsd: 5 });
			const under = await budget(parent, [session("c1", 0.3)]);
			expect(under?.limit).toBe(5);
			expect(under?.reached).toBe(false);
			expect(under?.spent).toBeGreaterThan(3.5);
			expect(under?.spent).toBeLessThan(4.5);
			// Another child takes it past the limit.
			const over = await budget(parent, [session("c1", 0.3), session("c2", 1)]);
			expect(over?.reached).toBe(true);
			expect(over?.spent).toBeGreaterThan(5);
		} finally {
			await instance.shutdown();
		}
	});

	it("is nothing when the person set no limit", async () => {
		const { instance, budget } = await server();
		try {
			expect(
				await budget(session("p", 10), [session("c", 10)]),
			).toBeUndefined();
			expect(
				await budget(session("p", 10, { orchestrationBudgetUsd: 0 }), []),
			).toBeUndefined();
		} finally {
			await instance.shutdown();
		}
	});

	it("keeps new steps from starting, and tells the orchestrator once", () => {
		const source = readFileSync(
			new URL("../src/server.ts", import.meta.url),
			"utf8",
		);
		// A step that was waiting cannot start (the release path reports why)...
		expect(source).toMatch(
			/const budget = await this\.orchestrationBudget\(parent, children\);\s*if \(budget\?\.reached\)\s*throw new Error\(\s*`the orchestration's spend limit/,
		);
		// ...and a new child cannot be created.
		expect(source).toMatch(
			/The orchestration's spend limit of \$\$\{budget\.limit\} has been reached[\s\S]{0,120}so no new child can start/,
		);
		// Reaching the limit stops the orchestration, from the check-in and as
		// each model call reports its spend.
		expect(source).toMatch(
			/await this\.enforceOrchestrationBudget\(parent, children\)\.catch/,
		);
		expect(source).toMatch(/this\.checkBudgetOfSession\(params\.sessionId\)/);
		expect(source).toMatch(/stopOrchestration\(parent\.id, "budget"\)/);
	});
});

it("enforces the budget before a running child's usage is saved", async () => {
	const { instance, budget } = await server();
	try {
		const parent = session("p", 0, { orchestrationBudgetUsd: 1 });
		const child = session("live", 0);
		(Reflect.get(instance, "liveRunUsage") as Map<string, unknown>).set(
			"live-run",
			{
				sessionId: "live",
				usage: {
					model: "claude-sonnet-5-5",
					inputTokens: 1_000_000,
					outputTokens: 1_000_000,
				},
			},
		);
		const result = await budget(parent, [child]);
		expect(result?.spent).toBe(18);
		expect(result?.reached).toBe(true);
	} finally {
		await instance.shutdown();
	}
});
