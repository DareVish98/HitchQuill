import { afterAll, describe, expect, it } from "vitest";
import { systemPrompt, toolsForPrompt } from "../src/provider.js";

// Set before the describe blocks below read the tools: the default lean toolset
// shows only one line of Task, and the full text is what is checked here.
process.env.HITCHQUILL_TOOLSET = "full";
afterAll(() => {
	delete process.env.HITCHQUILL_TOOLSET;
});

const tool = (name: string) => {
	const found = toolsForPrompt(
		{
			sessionId: "chat",
			mode: "Agent",
			context: [],
		} as unknown as Parameters<typeof toolsForPrompt>[0],
		"Agent",
	).find((item) => item.function.name === name);
	if (!found) throw new Error(`no ${name} tool`);
	return found.function as { description: string };
};

describe("what the model is told about its to-do list", () => {
	const prompt = systemPrompt("Agent");
	const planTool = tool("update_plan").description;

	it("gives one rule in the system prompt and the tool, not two that disagree", () => {
		// The old pair said "mark items completed immediately" in one place and
		// "do not tick items off one at a time" in the other.
		for (const text of [prompt, planTool]) {
			expect(text).not.toContain("exactly one");
			expect(text).not.toContain("immediately");
			expect(text).not.toContain("Do not tick items off");
		}
		// Both say it is sent inside a response that makes other tool calls.
		expect(prompt).toContain("never as a response of its own");
		expect(planTool).toContain("not on its own");
		// Both agree on when a to-do list is worth keeping.
		expect(prompt).toContain("four or more distinct steps");
		expect(planTool).toContain("four or more steps");
	});

	it("covers work handed to several workers at once", () => {
		expect(prompt).toContain(
			"more than one only when you hand pieces to workers",
		);
		expect(prompt).toContain("mark all of them in_progress");
		expect(prompt).toContain(
			"mark them completed in the response where you act on their results",
		);
		expect(planTool).toContain("only for pieces handed to workers");
	});

	it("ties in_progress to the work being done and keeps the plan across a restart", () => {
		expect(prompt).toContain(
			"the item marked in_progress must be the one you are actually working on",
		);
		expect(prompt).toContain("do not rebuild the list from scratch");
		expect(planTool).toContain(
			"keep in_progress on the item you are actually working on",
		);
		expect(planTool).toContain("keep earlier completed items");
	});

	it("still leaves the end of the run to HitchQuill", () => {
		expect(prompt).toContain(
			"HitchQuill marks the list completed when you finish",
		);
	});
});

describe("what the model is told about handing off work", () => {
	const text = tool("Task").description;

	it("leads with the kinds of work a worker takes and counts independent pieces", () => {
		expect(text.startsWith("Hand a piece of work to a worker")).toBe(true);
		for (const word of [
			"an investigation",
			"a review",
			"one change to implement",
			"a test run",
			"independent pieces",
		])
			expect(text).toContain(word);
	});

	it("keeps the guards against delegating single commands and auth retries", () => {
		for (const word of ["a single command", "authentication retry"])
			expect(text).toContain(word);
	});

	it("names the real tools: Task, TaskOutput and wait_for", () => {
		expect(text).toContain("TaskOutput");
		expect(text).toContain("wait_for");
		expect(tool("TaskOutput").description).toContain("subagent task");
	});
});

describe("what the model is told about exploring and revising a plan", () => {
	const prompt = systemPrompt("plan");

	it("sends exploration to read-only helpers and asks for code to reuse", () => {
		expect(prompt).toContain("subagent_type explore");
		expect(prompt).toContain("run_in_background true");
		expect(prompt).toContain("come back to this chat by themselves");
		expect(prompt).not.toContain("collect the results with TaskOutput");
		expect(prompt).toContain("existing code the change can reuse");
		expect(prompt).toContain(
			"the existing functions it reuses rather than rewrites",
		);
	});

	it("asks for a plan shaped like a reviewed proposal, built on facts", () => {
		for (const text of [
			"## Context",
			"## Recommended approach",
			"## Verification",
			"one approach, not a menu",
			"saw in a tool result",
			"unverified",
			"which existing pattern or layer it extends",
		])
			expect(prompt).toContain(text);
	});

	it("revises with edits, not the whole plan again", () => {
		expect(prompt).toContain("Revise in place");
		const planTool = JSON.stringify(
			toolsForPrompt(
				{
					sessionId: "chat",
					mode: "Plan",
					context: [],
				} as unknown as Parameters<typeof toolsForPrompt>[0],
				"Plan",
			).find((item) => item.function.name === "propose_plan"),
		);
		expect(planTool).toContain("oldText");
		expect(planTool).toContain("not the whole plan again");
	});
});
