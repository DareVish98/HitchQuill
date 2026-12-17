import { describe, expect, it } from "vitest";
import {
	claudeThinkingSummary,
	reasoningFromContentParts,
} from "../src/provider.js";

describe("Claude thinking summaries", () => {
	it("asks Claude 5.x for summarized thinking, and nothing else", () => {
		expect(claudeThinkingSummary("team_claude-opus-5-5")).toEqual({
			thinking: { type: "adaptive", display: "summarized" },
		});
		expect(claudeThinkingSummary("databricks-claude-sonnet-5-5")).toBeDefined();
		expect(claudeThinkingSummary("databricks-claude-fable-5-2")).toBeDefined();
		expect(claudeThinkingSummary("claude-opus-4-1")).toBeUndefined();
		expect(claudeThinkingSummary("team_gpt-5-5")).toBeUndefined();
		expect(claudeThinkingSummary(undefined)).toBeUndefined();
	});

	it("reads thinking text out of reasoning content parts", () => {
		expect(
			reasoningFromContentParts([
				{
					type: "reasoning",
					summary: [
						{ type: "summary_text", text: "Check the guard. ", signature: "x" },
						{ type: "summary_text", text: "Then the callers." },
					],
				},
				{ type: "text", text: "answer" },
			]),
		).toBe("Check the guard. Then the callers.");
		expect(reasoningFromContentParts("plain string")).toBe("");
		expect(
			reasoningFromContentParts([
				{ type: "reasoning", summary: [{ type: "summary_text", text: "" }] },
			]),
		).toBe("");
	});
});

import { preferLongCacheTtl } from "../src/provider.js";

describe("cache lifetime", () => {
	it("keeps the 1-hour cache for the main chat and the short one for sub-agents", () => {
		expect(preferLongCacheTtl("chat-1")).toBe(true);
		expect(preferLongCacheTtl(undefined)).toBe(true);
		expect(preferLongCacheTtl("subagent:run-9")).toBe(false);
		const previous = process.env.HITCHQUILL_PROMPT_CACHE_TTL;
		process.env.HITCHQUILL_PROMPT_CACHE_TTL = "5m";
		try {
			expect(preferLongCacheTtl("chat-1")).toBe(false);
		} finally {
			if (previous === undefined)
				delete process.env.HITCHQUILL_PROMPT_CACHE_TTL;
			else process.env.HITCHQUILL_PROMPT_CACHE_TTL = previous;
		}
	});
});
