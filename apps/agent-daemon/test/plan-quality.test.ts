import { describe, expect, it } from "vitest";
import {
	planHasOpenQuestions,
	planShapeProblems,
	planShapeResult,
} from "../src/plan-quality.js";
import { systemPrompt, toolsForPrompt } from "../src/provider.js";

describe("plans that still hold questions", () => {
	it("catches a questions section however it is titled", () => {
		for (const heading of [
			"## Questions before I start",
			"## Open questions",
			"### **Questions**",
			"Questions before I start",
			"Questions:",
		])
			expect(
				planHasOpenQuestions(`## Plan\n- step\n\n${heading}\n1. Scope?`),
			).toBe(true);
	});

	it("catches a closing list of questions with no heading", () => {
		expect(
			planHasOpenQuestions(
				"## Plan\n1. Do it\n\n1. Should this be one MR?\n2. Are the names fine?",
			),
		).toBe(true);
	});

	it("lets a plan of decisions through, even with a question mark in a step", () => {
		expect(
			planHasOpenQuestions(
				"## Context\nAdd tracing.\n\n## Approach\n1. Rewrite `tracing.py`; why is it a no-op? Because the flag defaults off.\n\n## Verification\n- `uv run pytest`",
			),
		).toBe(false);
	});
});

describe("what the model is told about writing a plan", () => {
	it("asks first, then proposes a short plan of decisions", () => {
		const prompt = systemPrompt("plan");
		expect(prompt).toContain(
			"Ask every question that would change the plan before you write it",
		);
		expect(prompt).toContain("never put a question");
		expect(prompt).toContain("Context");
		expect(prompt).toContain("Verification");
		expect(prompt).toContain("roughly one screen");
	});

	it("repeats it on the propose_plan tool", () => {
		const tool = toolsForPrompt(
			{ sessionId: "chat", mode: "plan", context: [] } as unknown as Parameters<
				typeof toolsForPrompt
			>[0],
			"plan",
		).find((item) => item.function.name === "propose_plan");
		expect(JSON.stringify(tool)).toContain("sent back unseen");
	});
});

describe("the shape of a plan", () => {
	const body = (steps: string, tail = "## Verification\n- `yarn test`") =>
		`# Add tracing\n\n## Context\n${"Spans are dropped, so slow runs cannot be diagnosed. ".repeat(12)}\n\n## Recommended approach\n${steps}\n\n${tail}`;
	const step = (
		n: number,
		text = "**Record spans** in `tracing.ts`: reuse `startSpan`.",
	) => `${n}. ${text}`;

	it("lets a short plan and a well-shaped plan through", () => {
		expect(planShapeProblems("## Plan\n1. Do it")).toEqual([]);
		expect(planShapeProblems(body([step(1), step(2)].join("\n")))).toEqual([]);
	});

	it("asks for a verification section", () => {
		const problems = planShapeProblems(body(step(1), ""));
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("Verification");
	});

	it("asks for steps that are not paragraphs, and not too many", () => {
		const long = planShapeProblems(body(step(1, "x".repeat(500))));
		expect(long.join(" ")).toContain("a step is longer");
		const many = planShapeProblems(
			body(Array.from({ length: 10 }, (_, i) => step(i + 1)).join("\n")),
		);
		expect(many.join(" ")).toContain("10 numbered steps");
	});

	it("does not count the verification list as steps", () => {
		const verification = `## Verification\n${Array.from({ length: 12 }, (_, i) => `${i + 1}. \`check ${i}\``).join("\n")}`;
		expect(planShapeProblems(body(step(1), verification))).toEqual([]);
	});

	it("tells the model it can resend unchanged", () => {
		expect(planShapeResult(["it has no ## Verification section"])).toContain(
			"unchanged",
		);
	});
});
