import { describe, expect, it } from "vitest";
import { contextOverhead } from "../src/context-overhead.js";

describe("context overhead", () => {
	it("sizes the system prompt, tools and the catalogs injected as context", () => {
		const big = "x".repeat(4_000);
		const overhead = contextOverhead({
			systemPrompt: big,
			tools: [{ type: "function", function: { name: "read_file" } }],
			context: [
				{ reason: "repository-instructions", content: big },
				{ reason: "project-knowledge", content: big },
				{ reason: "available-skills", content: big },
				{ reason: "available-custom-agents", content: big },
				{ reason: "mcp-tool-catalog", content: big },
				{ reason: "user-attached", content: big },
			],
		});
		expect(overhead.systemPromptTokens).toBeGreaterThan(500);
		expect(overhead.toolTokens).toBeGreaterThan(0);
		expect(overhead.instructionTokens).toBeGreaterThan(500);
		expect(overhead.knowledgeTokens).toBeGreaterThan(500);
		expect(overhead.skillTokens).toBeGreaterThan(overhead.mcpTokens);
		expect(overhead.mcpTokens).toBeGreaterThan(500);
		// Attachments are counted elsewhere, so they are not overhead.
		expect(
			overhead.instructionTokens +
				overhead.knowledgeTokens +
				overhead.skillTokens +
				overhead.mcpTokens,
		).toBeLessThan(6 * 1_100);
	});
});
