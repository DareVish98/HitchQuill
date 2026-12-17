import { describe, expect, it } from "vitest";
import {
	coldResumeLimits,
	compactsAtWorkingSize,
	resolveContextLimits,
} from "../src/context-limits.js";

// What the editor's chat panel sends with each prompt. It used to include
// compactionThresholdPercent (65, or 80 saved by earlier builds), which the
// daemon read as the person's own trigger.
const panel = {
	strategy: "auto" as const,
	targetPostCompactionTokens: 16_000,
	minRecentTurns: 4,
	perAttachmentTokens: 4_000,
	allowProviderSummaries: false,
};

describe("limits the chat panel sends", () => {
	it("compact at the working size, and before a turn on an expired cache", () => {
		const limits = resolveContextLimits("databricks-claude-opus-5-5", {
			chat: panel,
		});
		expect(limits.compactionThresholdTokens).toBe(150_000);
		expect(compactsAtWorkingSize(limits)).toBe(true);
		expect(coldResumeLimits(limits)?.compactionThresholdTokens).toBe(60_000);
	});

	it("with a threshold the person chose, still use it", () => {
		const limits = resolveContextLimits("databricks-claude-opus-5-5", {
			chat: { ...panel, compactionThresholdPercent: 50 },
		});
		expect(compactsAtWorkingSize(limits)).toBe(false);
		expect(coldResumeLimits(limits)).toBeUndefined();
	});
});
