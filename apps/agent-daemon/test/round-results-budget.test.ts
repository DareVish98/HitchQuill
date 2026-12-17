import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

// One model response can make many tool calls at once. Each result was bounded
// alone (a read at 25k tokens), but seven of them added 175k tokens that every
// later call paid to read again. A round now has a budget.

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

async function server() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-round-budget-"));
	roots.push(root);
	const instance = new AgentServer(
		{
			async *complete() {
				yield { type: "done" as const };
			},
		} as never,
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	await (Reflect.get(instance, "recovered") as Promise<unknown>);
	const fit = (runId: string, text: string) =>
		(
			instance as unknown as {
				fitRoundBudget(runId: string, text: string): string;
			}
		).fitRoundBudget(runId, text);
	return { instance, fit };
}

describe("a round's tool results have a budget", () => {
	it("lets results through until the round's budget is used, then shortens and says so", async () => {
		const { instance, fit } = await server();
		try {
			const read = "x".repeat(100_000);
			expect(fit("r", read)).toBe(read);
			expect(fit("r", read)).toBe(read);
			const third = fit("r", read);
			expect(third.length).toBeLessThan(5_000);
			expect(third).toMatch(/^x+\n\n\[Shortened to keep this chat cheap:/);
			expect(third).toMatch(/Ask for one smaller piece at a time/);
		} finally {
			await instance.shutdown();
		}
	});

	it("keeps a little of every later result, so none is blank", async () => {
		const { instance, fit } = await server();
		try {
			fit("r", "y".repeat(250_000));
			const next = fit("r", "z".repeat(50_000));
			expect(next.startsWith("z".repeat(2_000))).toBe(true);
		} finally {
			await instance.shutdown();
		}
	});

	it("starts over each round, and each run has its own budget", async () => {
		const { instance, fit } = await server();
		try {
			const big = "x".repeat(150_000);
			expect(fit("a", big)).toBe(big);
			expect(fit("b", big)).toBe(big);
			(
				instance as unknown as {
					roundResultChars: Map<string, number>;
				}
			).roundResultChars.delete("a");
			expect(fit("a", big)).toBe(big);
		} finally {
			await instance.shutdown();
		}
	});

	it("the next round's steering hook is what resets it, and the chat knows the note's wording", async () => {
		const source = await readFile(
			new URL("../src/server.ts", import.meta.url),
			"utf8",
		);
		expect(source).toMatch(
			/A new round starts: the results budget starts over\.\s*this\.roundResultChars\.delete\(params\.runId\)/,
		);
		const chat = await readFile(
			new URL("../../hitchquill-code/extension/media/chat.js", import.meta.url),
			"utf8",
		);
		expect(chat).toContain('"[Shortened to keep this chat cheap:"');
		expect(source).toContain('"[Shortened to keep this chat cheap:"');
	});
});
