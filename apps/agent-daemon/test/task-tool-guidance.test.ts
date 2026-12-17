import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toolsForPrompt } from "../src/provider.js";

const task = () => {
	const tools = toolsForPrompt(
		{
			sessionId: "chat",
			mode: "Agent",
			context: [],
		} as unknown as Parameters<typeof toolsForPrompt>[0],
		"Agent",
	);
	const found = tools.find((tool) => tool.function.name === "Task");
	if (!found) throw new Error("no Task tool");
	return found.function as {
		description: string;
		parameters: { properties: Record<string, { description?: string }> };
	};
};

// These check the full Task description, which the default lean toolset shows
// one line of in the call_tool list and the whole of when the model asks for
// the tool's schema.
beforeAll(() => {
	process.env.HITCHQUILL_TOOLSET = "full";
});
afterAll(() => {
	delete process.env.HITCHQUILL_TOOLSET;
});

describe("what the Task tool tells the model about delegating", () => {
	it("uses a worker past about eight calls or for bulky output, for cost", () => {
		const text = task().description;
		expect(text).toContain("much smaller context");
		expect(text).toContain("cheaper model");
		expect(text).toContain("about eight or more tool calls");
		expect(text).toContain("bulky output");
		expect(text).not.toContain("more than a couple of tool calls");
		expect(text).toContain("costs a fraction");
		expect(text).toContain("keeps every later call here cheaper");
	});

	it("routes work to the cheap worker types and away from forks", () => {
		const text = task().description;
		expect(text).toContain("Pick the cheapest type");
		expect(text).toContain("explore for reading, searching and investigating");
		expect(text).toContain("generalPurpose (on your model) only for edits");
		expect(text).toContain("a fork re-reads this whole chat on every step");
		const fork = task().parameters.properties.fork?.description ?? "";
		expect(fork).not.toContain("cheaper and faster");
		expect(fork).toContain("costly once it is long");
	});

	it("keeps doing tiny things itself and keeps the other guards", () => {
		const text = task().description;
		for (const word of [
			"a handful of reads, searches or commands costs less here",
			"a single command",
			"authentication retry",
			"edit the same files",
			"same response",
		])
			expect(text).toContain(word);
	});

	it("says every worker runs in the background and is never waited on", () => {
		const text = task().description;
		expect(text).toContain("Every worker runs in the background");
		expect(text).toContain("comes back to this chat by itself");
		expect(text).toContain("Never wait on a worker");
		expect(text).toContain("do not call wait_for or TaskOutput");
		expect(text).toContain("end your turn with one line");
		// The old wording that let it block on a "bulky" worker is gone.
		expect(text).not.toContain("Waiting for it is fine");
	});

	it("has the start result say the same", async () => {
		const { BACKGROUND_SUBAGENT_STARTED_MESSAGE, NO_TASK_WAIT_MESSAGE } =
			await import("../src/server.js");
		expect(BACKGROUND_SUBAGENT_STARTED_MESSAGE).toContain("Carry on now");
		expect(BACKGROUND_SUBAGENT_STARTED_MESSAGE).toContain("end your turn");
		expect(BACKGROUND_SUBAGENT_STARTED_MESSAGE).toContain(
			"Do not call TaskOutput or wait_for",
		);
		expect(NO_TASK_WAIT_MESSAGE).toContain("Not waiting");
	});

	it("says the flag only picks where a writer works", () => {
		const text = task().parameters.properties.run_in_background?.description;
		expect(text).toContain("runs in the background either way");
		expect(text).toContain("its own worktree");
		expect(text).toContain("directly in this checkout");
	});
});
