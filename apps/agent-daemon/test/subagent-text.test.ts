import { describe, expect, it } from "vitest";
import { SubagentText } from "../src/subagent-text.js";

describe("a sub-agent's answer", () => {
	it("keeps text written before and after a tool call as separate paragraphs", () => {
		const answer = new SubagentText();
		answer.add("I'll check the repo state and look for the output.");
		answer.toolCalled();
		answer.add("## Conclusion\n\nAll good.");
		expect(answer.toString()).toBe(
			"I'll check the repo state and look for the output.\n\n## Conclusion\n\nAll good.",
		);
	});

	it("does not add a gap inside a passage, before any text, or twice", () => {
		const answer = new SubagentText();
		answer.toolCalled();
		answer.add("One ");
		answer.add("sentence.");
		expect(answer.toString()).toBe("One sentence.");
		answer.toolCalled();
		answer.toolCalled();
		answer.add("Next.");
		expect(answer.toString()).toBe("One sentence.\n\nNext.");
	});

	it("respects a line break the model already wrote", () => {
		const answer = new SubagentText();
		answer.add("First.\n");
		answer.toolCalled();
		answer.add("Second.");
		expect(answer.toString()).toBe("First.\n\nSecond.");
		const done = new SubagentText();
		done.add("First.\n\n");
		done.toolCalled();
		done.add("Second.");
		expect(done.toString()).toBe("First.\n\nSecond.");
	});
});
