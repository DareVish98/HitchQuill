import { describe, expect, it } from "vitest";
import { longChatHint } from "../src/chat-cost.js";

const none = {} as NodeJS.ProcessEnv;

describe("longChatHint", () => {
	it("stays quiet below both thresholds", () => {
		expect(
			longChatHint({ spentUsd: 9.99, contextTokens: 149_999 }, none),
		).toBeUndefined();
		expect(
			longChatHint({ spentUsd: 0, contextTokens: 0 }, none),
		).toBeUndefined();
	});

	it("hints by context", () => {
		const hint = longChatHint({ spentUsd: 1, contextTokens: 150_000 }, none);
		expect(hint?.level).toBe(1);
		expect(hint?.message).toContain("150k tokens");
		expect(hint?.message).toContain("$1.00");
	});

	it("hints by spend", () => {
		const hint = longChatHint({ spentUsd: 10, contextTokens: 1_000 }, none);
		expect(hint?.level).toBe(1);
		expect(hint?.message).toContain("$10.00");
	});

	it("words the real case plainly", () => {
		const hint = longChatHint({ spentUsd: 42.6, contextTokens: 395_000 }, none);
		expect(hint?.message).toBe(
			"This chat has used about $42.60 and carries about 395k tokens of history, which is resent on every step. Starting a new chat for unrelated work keeps costs down.",
		);
	});

	it("escalates as spend or context doubles, taking the higher level", () => {
		const level = (spentUsd: number, contextTokens: number) =>
			longChatHint({ spentUsd, contextTokens }, none)?.level;
		expect(level(19.99, 0)).toBe(1);
		expect(level(20, 0)).toBe(2);
		expect(level(40, 0)).toBe(3);
		expect(level(0, 299_999)).toBe(1);
		expect(level(0, 300_000)).toBe(2);
		expect(level(0, 600_000)).toBe(3);
		expect(level(42.6, 395_000)).toBe(3);
		expect(level(10, 600_000)).toBe(3);
	});

	it("honours env overrides", () => {
		const env = {
			HITCHQUILL_LONG_CHAT_HINT_USD: "2",
			HITCHQUILL_LONG_CHAT_HINT_TOKENS: "1000",
		} as NodeJS.ProcessEnv;
		expect(longChatHint({ spentUsd: 2, contextTokens: 0 }, env)?.level).toBe(1);
		expect(
			longChatHint({ spentUsd: 0, contextTokens: 2_000 }, env)?.level,
		).toBe(2);
		expect(
			longChatHint({ spentUsd: 1.9, contextTokens: 999 }, env),
		).toBeUndefined();
	});

	it("disables one trigger with 0, and both together", () => {
		const noSpend = { HITCHQUILL_LONG_CHAT_HINT_USD: "0" } as NodeJS.ProcessEnv;
		expect(
			longChatHint({ spentUsd: 500, contextTokens: 1_000 }, noSpend),
		).toBeUndefined();
		expect(
			longChatHint({ spentUsd: 500, contextTokens: 150_000 }, noSpend)?.level,
		).toBe(1);
		const noTokens = {
			HITCHQUILL_LONG_CHAT_HINT_TOKENS: "0",
		} as NodeJS.ProcessEnv;
		expect(
			longChatHint({ spentUsd: 1, contextTokens: 900_000 }, noTokens),
		).toBeUndefined();
		const neither = {
			HITCHQUILL_LONG_CHAT_HINT_USD: "0",
			HITCHQUILL_LONG_CHAT_HINT_TOKENS: "0",
		} as NodeJS.ProcessEnv;
		expect(
			longChatHint({ spentUsd: 500, contextTokens: 900_000 }, neither),
		).toBeUndefined();
	});

	it("falls back to defaults for unreadable env values", () => {
		const env = {
			HITCHQUILL_LONG_CHAT_HINT_USD: "abc",
			HITCHQUILL_LONG_CHAT_HINT_TOKENS: "-5",
		} as NodeJS.ProcessEnv;
		expect(
			longChatHint({ spentUsd: 9, contextTokens: 100_000 }, env),
		).toBeUndefined();
		expect(longChatHint({ spentUsd: 10, contextTokens: 0 }, env)?.level).toBe(
			1,
		);
	});

	it("ignores NaN, infinite and negative inputs", () => {
		expect(
			longChatHint({ spentUsd: Number.NaN, contextTokens: 900_000 }, none),
		).toBeUndefined();
		expect(
			longChatHint({ spentUsd: 50, contextTokens: Number.NaN }, none),
		).toBeUndefined();
		expect(
			longChatHint({ spentUsd: -50, contextTokens: 900_000 }, none),
		).toBeUndefined();
		expect(
			longChatHint({ spentUsd: 50, contextTokens: -1 }, none),
		).toBeUndefined();
		expect(
			longChatHint(
				{ spentUsd: Number.POSITIVE_INFINITY, contextTokens: 0 },
				none,
			),
		).toBeUndefined();
	});
});
