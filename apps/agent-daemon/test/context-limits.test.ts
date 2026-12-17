import { describe, expect, it } from "vitest";
import {
	compactsAtWorkingSize,
	contextUsage,
	economyCompactionTokens,
	learnedContextWindow,
	modelLimits,
	resolveContextLimits,
} from "../src/context-limits.js";

describe("model-aware context limits", () => {
	it("recognizes Databricks GPT-6.1 endpoint IDs instead of using 32k fallback", () => {
		const limits = resolveContextLimits("team_gpt-6_1-sol");
		expect(limits.modelContextWindow).toBe(1_050_000);
		expect(limits.modelOutputLimit).toBe(128_000);
		expect(limits.maxInputTokens).toBe(1_050_000 - 32_000);
		expect(limits.explanations).toContain(
			"Model limits came from known-model.",
		);
	});
	it("uses Opus 5.5's published limits for Databricks endpoint aliases", () => {
		for (const id of ["team_claude-opus-5-5", "databricks-claude-opus-5-5"]) {
			const limits = resolveContextLimits(id);
			expect(limits.modelContextWindow).toBe(1_000_000);
			expect(limits.modelOutputLimit).toBe(128_000);
			expect(limits.maxInputTokens).toBe(1_000_000 - 32_000);
			expect(limits.explanations).toContain(
				"Model limits came from known-model.",
			);
		}
	});
	it("compacts early enough to avoid repeatedly filling the provider window", () => {
		const limits = resolveContextLimits("gpt-5.6");
		expect(limits.compactionThresholdPercent).toBe(65);
		// The working-size cap (below) is lower than 65% of this window.
		expect(limits.compactionThresholdTokens).toBe(150_000);
		const uncapped = withEnv("HITCHQUILL_COMPACT_AT_TOKENS", "0", () =>
			resolveContextLimits("gpt-5.6"),
		);
		expect(uncapped.targetPostCompactionTokens).toBe(
			Math.floor(uncapped.modelContextWindow * 0.4),
		);
	});

	describe("compacts a long chat at a working size, whatever the window", () => {
		it("caps the trigger at 150K for a 1M-token model and keeps the summary small", () => {
			const limits = resolveContextLimits("databricks-claude-sonnet-5-5");
			expect(limits.modelContextWindow).toBe(1_000_000);
			expect(limits.compactionThresholdTokens).toBe(150_000);
			expect(limits.targetPostCompactionTokens).toBe(16_000);
			expect(compactsAtWorkingSize(limits)).toBe(true);
		});

		it("leaves a model whose own trigger is already lower alone", () => {
			const limits = resolveContextLimits("qwen2.5-coder");
			expect(limits.compactionThresholdTokens).toBeLessThan(150_000);
			expect(compactsAtWorkingSize(limits)).toBe(false);
		});

		it("never overrides a trigger or a summary size someone set", () => {
			const set = resolveContextLimits("databricks-claude-sonnet-5-5", {
				workspace: { compactionThresholdPercent: 80 },
			});
			expect(set.compactionThresholdTokens).toBeGreaterThan(700_000);
			expect(compactsAtWorkingSize(set)).toBe(false);
			const target = resolveContextLimits("databricks-claude-sonnet-5-5", {
				chat: { targetPostCompactionTokens: 50_000 },
			});
			expect(target.compactionThresholdTokens).toBe(150_000);
			expect(target.targetPostCompactionTokens).toBe(50_000);
		});

		it("does not apply to manual compaction or with HITCHQUILL_COMPACT_AT_TOKENS=0", () => {
			expect(
				compactsAtWorkingSize(
					resolveContextLimits("databricks-claude-sonnet-5-5", {
						chat: { strategy: "manual" },
					}),
				),
			).toBe(false);
			const off = withEnv("HITCHQUILL_COMPACT_AT_TOKENS", "0", () =>
				resolveContextLimits("databricks-claude-sonnet-5-5"),
			);
			expect(off.compactionThresholdTokens).toBeGreaterThan(600_000);
			expect(
				economyCompactionTokens({ HITCHQUILL_COMPACT_AT_TOKENS: "90000" }),
			).toBe(90_000);
			expect(
				economyCompactionTokens({ HITCHQUILL_COMPACT_AT_TOKENS: "nope" }),
			).toBe(150_000);
		});
	});

	it("applies global, workspace, and chat precedence with provenance", () => {
		const limits = resolveContextLimits("qwen2.5-coder", {
			global: { maxInputTokens: 20_000, strategy: "manual" },
			workspace: { maxInputTokens: 18_000, minRecentTurns: 6 },
			chat: { maxInputTokens: 12_000, strategy: "auto" },
		});
		expect(limits.maxInputTokens).toBe(12_000);
		expect(limits.strategy).toBe("auto");
		expect(limits.minRecentTurns).toBe(6);
		expect(limits.sources).toMatchObject({
			maxInputTokens: "chat",
			strategy: "chat",
			minRecentTurns: "workspace",
		});
	});

	it("reserves up to 32k output tokens, never more than the model can produce", () => {
		// 8k used to cut replies off mid-thought for models that can write far more
		expect(
			resolveContextLimits("databricks-claude-haiku-5-5").reservedOutputTokens,
		).toBe(32_000);
		expect(
			resolveContextLimits("databricks-claude-haiku-5-5").maxInputTokens,
		).toBe(1_000_000 - 32_000);
		// a model with a small output limit keeps it
		expect(resolveContextLimits("qwen2.5-coder").reservedOutputTokens).toBe(
			8_192,
		);
	});

	it("recalculates safely when switching between model windows", () => {
		const small = resolveContextLimits("qwen2.5-coder", {
			chat: { maxInputTokens: 300_000, reservedOutputTokens: 64_000 },
		});
		const large = resolveContextLimits("gpt-5.6", {
			chat: { maxInputTokens: 300_000, reservedOutputTokens: 64_000 },
		});
		expect(small.maxInputTokens).toBeLessThan(large.maxInputTokens);
		expect(
			small.maxInputTokens + small.reservedOutputTokens,
		).toBeLessThanOrEqual(small.modelContextWindow);
		expect(large.maxInputTokens).toBe(300_000);
	});

	it("keeps tiny limits valid and reports threshold usage", () => {
		const limits = resolveContextLimits(
			"tiny",
			{
				chat: {
					maxInputTokens: 1,
					reservedOutputTokens: 99,
					targetPostCompactionTokens: 999,
					totalAttachmentTokens: 999,
					perAttachmentTokens: 999,
				},
			},
			{ contextWindow: 2, outputLimit: 1 },
		);
		expect(limits).toMatchObject({
			maxInputTokens: 1,
			reservedOutputTokens: 1,
			compactionThresholdTokens: 1,
			targetPostCompactionTokens: 1,
			totalAttachmentTokens: 1,
			perAttachmentTokens: 1,
		});
		const usage = contextUsage(
			[
				{
					id: "m",
					role: "user",
					content: "x",
					createdAt: new Date(0).toISOString(),
				},
			],
			10,
			limits,
		);
		expect(usage.willCompact).toBe(true);
		expect(usage.attachmentTokens).toBe(1);
		expect(usage.historyUserTokens).toBe(usage.historyTokens);
		expect(usage.historyAssistantTokens).toBe(0);
		expect(usage.historyToolTokens).toBe(0);
	});
});

describe("Claude alias limits", () => {
	it("gives Opus, Sonnet and Haiku 5.5 the confirmed 1M window and 128k output", () => {
		for (const model of [
			"team_claude-opus-5-5",
			"team_claude-sonnet-5-5",
			"databricks-claude-haiku-5-5",
		]) {
			expect(modelLimits(model).contextWindow).toBe(1_000_000);
			expect(modelLimits(model).outputLimit).toBe(128_000);
		}
	});

	it("keeps a 200K window for other Claude 4.x/5.x aliases", () => {
		for (const model of ["claude-opus-4-1", "team_claude-sonnet-5-1"])
			expect(modelLimits(model).contextWindow).toBe(200_000);
	});
});

describe("model windows people actually use", () => {
	it("gives Fable and every other Claude 5 alias a real window, not the old 24k", () => {
		for (const model of [
			"claude-fable-5-1",
			"databricks-claude-fable-5-1",
			"team_claude-fable-5-1",
			"claude-5-1-fable",
		]) {
			expect(modelLimits(model).contextWindow).toBe(200_000);
			expect(modelLimits(model).source).toBe("known-model");
		}
		expect(modelLimits("claude-haiku-4-5").contextWindow).toBe(200_000);
		expect(modelLimits("claude-3-5-haiku").contextWindow).toBe(200_000);
	});

	it("knows the other hosted families", () => {
		expect(modelLimits("databricks-gpt-oss-120b").contextWindow).toBe(131_072);
		expect(modelLimits("databricks-gemini-3-1-pro").contextWindow).toBe(
			1_048_576,
		);
		expect(modelLimits("databricks-gemma-3-12b").contextWindow).toBe(128_000);
		expect(modelLimits("databricks-llama-4-maverick").contextWindow).toBe(
			128_000,
		);
		expect(modelLimits("gpt-6-luna").contextWindow).toBe(1_050_000);
	});

	it("assumes a modern window for a model nobody listed instead of 32k", () => {
		const unknown = modelLimits("some-new-model");
		expect(unknown.contextWindow).toBe(128_000);
		expect(unknown.source).toBe("fallback");
	});

	it("learns the real window from a provider's too-long error", () => {
		expect(
			learnedContextWindow(
				"prompt is too long: 1200000 tokens > 1000000 maximum",
			),
		).toBe(1_000_000);
		expect(
			learnedContextWindow(
				"This model's maximum context length is 131072 tokens. However, you requested 140000",
			),
		).toBe(131_072);
		expect(learnedContextWindow("rate limited")).toBeUndefined();
		expect(learnedContextWindow("maximum context length is 12 tokens")).toBe(
			undefined,
		);
	});
});

function withEnv<T>(name: string, value: string, run: () => T): T {
	const previous = process.env[name];
	process.env[name] = value;
	try {
		return run();
	} finally {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	}
}
