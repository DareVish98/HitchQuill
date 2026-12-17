import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteCall, resetCacheTtlPolicy } from "../src/cache-ttl-policy.js";
import {
	PromptCacheTracker,
	prunePlanningWindow,
} from "../src/prompt-cache-run.js";

const tools = [{ type: "function", function: { name: "read_file" } }];
const messages = () => [
	{ role: "system", content: "system" },
	{ role: "user", content: "hello" },
];

function tracker(preferLongTtl: boolean) {
	return new PromptCacheTracker({
		profileId: "p",
		sessionCacheKeys: false,
		model: "team_claude-opus-5-5",
		sessionId: "chat",
		preferLongTtl,
	});
}

beforeEach(() => resetCacheTtlPolicy());
afterEach(() => vi.useRealTimers());

describe("cache expiry between calls", () => {
	it("names an expired cache as the reason when the prompt did not change", () => {
		vi.useFakeTimers();
		const run = tracker(false);
		run.prepare(messages(), tools);
		run.committed(1_000);
		vi.advanceTimersByTime(60_000);
		expect(run.prepare(messages(), tools).facts.prefixBreak).toBeUndefined();
		run.committed(1_000);
		vi.advanceTimersByTime(6 * 60_000);
		expect(run.prepare(messages(), tools).facts.prefixBreak).toBe("idle");
	});

	it("blames expiry after five minutes for a new chat, whose tail is short", () => {
		vi.useFakeTimers();
		const run = tracker(true);
		run.prepare(messages(), tools);
		run.committed(1_000);
		vi.advanceTimersByTime(6 * 60_000);
		expect(run.prepare(messages(), tools).facts.prefixBreak).toBe("idle");
	});

	it("waits an hour before blaming expiry for a big chat that was left alone", () => {
		vi.useFakeTimers();
		noteCall("chat", Date.now() - 20 * 60_000, 300_000);
		const run = tracker(true);
		run.prepare(messages(), tools);
		run.committed(1_000);
		vi.advanceTimersByTime(30 * 60_000);
		expect(run.prepare(messages(), tools).facts.prefixBreak).toBeUndefined();
		run.committed(1_000);
		vi.advanceTimersByTime(61 * 60_000);
		expect(run.prepare(messages(), tools).facts.prefixBreak).toBe("idle");
	});
});

describe("unexplained cache misses", () => {
	const call = (run: PromptCacheTracker, cached: number | undefined) => {
		const { facts } = run.prepare(messages(), tools);
		const missed = run.missFacts(facts, {
			inputTokens: 50_000,
			...(cached !== undefined ? { cachedInputTokens: cached } : {}),
		});
		run.committed(50_000);
		return missed;
	};

	it("names a rebuild nothing else explains", () => {
		const run = tracker(true);
		call(run, 0);
		expect(call(run, 8_000)).toEqual({ prefixBreak: "miss" });
	});

	it("stays quiet when the cache was read, or the usage did not say", () => {
		const run = tracker(true);
		call(run, 0);
		expect(call(run, 49_000)).toEqual({});
		expect(call(run, undefined)).toEqual({});
	});

	it("leaves a small or first prompt alone", () => {
		const run = tracker(true);
		expect(call(run, 0)).toEqual({});
		const small = tracker(true);
		small.prepare(messages(), tools);
		small.committed(1_000);
		const { facts } = small.prepare(messages(), tools);
		expect(
			small.missFacts(facts, { inputTokens: 1_000, cachedInputTokens: 0 }),
		).toEqual({});
	});
});

describe("pruning window", () => {
	it("caps a million-token window at 200K, unless told otherwise", () => {
		expect(prunePlanningWindow(1_000_000, {})).toBe(200_000);
		expect(prunePlanningWindow(128_000, {})).toBe(128_000);
		expect(prunePlanningWindow(undefined, {})).toBeUndefined();
		expect(
			prunePlanningWindow(1_000_000, { HITCHQUILL_PRUNE_WINDOW_CAP: "0" }),
		).toBe(1_000_000);
		expect(
			prunePlanningWindow(1_000_000, { HITCHQUILL_PRUNE_WINDOW_CAP: "300000" }),
		).toBe(300_000);
	});

	it("prunes a cold 1M-window chat past 120K tokens, and leaves a warm one alone", () => {
		const call = (id: string) => ({
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id,
					type: "function",
					function: { name: "run", arguments: "{}" },
				},
			],
		});
		const big = "x".repeat(40_000);
		const items: Array<Record<string, unknown>> = [
			{ role: "system", content: "system" },
			{ role: "user", content: "go" },
		];
		for (let index = 0; index < 16; index++) {
			items.push(call(`c${index}`), {
				role: "tool",
				tool_call_id: `c${index}`,
				content: `${index}${big}`,
			});
		}
		const make = (session: string) =>
			new PromptCacheTracker({
				profileId: "p",
				sessionCacheKeys: false,
				model: "databricks-claude-sonnet-5-5",
				sessionId: session,
				contextWindow: 1_000_000,
			});
		// The chat's last call was an hour ago: its cache is gone, so the
		// rebuild is free and the pass costs nothing extra.
		noteCall("cold", Date.now() - 2 * 3_600_000, 100_000);
		const cold = make("cold").prepare(structuredClone(items), tools).facts;
		// The rebuild was due anyway, so it is blamed on the expired cache, and
		// the pass is still reported.
		expect(cold.prefixBreak).toBe("idle");
		expect(cold.prunedResults).toBeGreaterThan(0);
		// The last call was a moment ago: pruning would rewrite a warm cache.
		noteCall("warm", Date.now() - 5_000, 100_000);
		expect(
			make("warm").prepare(structuredClone(items), tools).facts.prefixBreak,
		).toBeUndefined();
	});
});

describe("old turns' file reads on a cold cache", () => {
	const chat = () => {
		const items: Array<Record<string, unknown>> = [
			{ role: "system", content: "system" },
		];
		for (let turn = 0; turn < 6; turn++) {
			items.push({ role: "user", content: `turn ${turn}` });
			for (let read = 0; read < 3; read++) {
				const id = `t${turn}r${read}`;
				items.push({
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id,
							type: "function",
							function: { name: "read_file", arguments: `{"path":"${id}"}` },
						},
					],
				});
				items.push({
					role: "tool",
					tool_call_id: id,
					content: `${id}\n${"code\n".repeat(2_000)}`,
				});
			}
			items.push({ role: "assistant", content: `done ${turn}` });
		}
		items.push({ role: "user", content: "now this" });
		return items;
	};
	const make = (session: string) =>
		new PromptCacheTracker({
			profileId: "p",
			sessionCacheKeys: false,
			model: "databricks-claude-sonnet-5-5",
			sessionId: session,
			contextWindow: 1_000_000,
		});
	const condensed = (items: Array<Record<string, unknown>>, id: string) =>
		String(items.find((item) => item.tool_call_id === id)?.content).length <
		1_000;

	it("condenses reads from turns the chat has moved past, and keeps the last two whole", () => {
		noteCall("old-cold", Date.now() - 2 * 3_600_000, 100_000);
		const items = chat();
		make("old-cold").prepare(items, tools);
		expect(condensed(items, "t0r0")).toBe(true);
		expect(condensed(items, "t3r2")).toBe(true);
		expect(condensed(items, "t4r0")).toBe(false);
		expect(condensed(items, "t5r2")).toBe(false);
	});

	it("trusts the lifetime the last call asked for: a 1-hour cache 30 minutes old is warm", () => {
		// Today's policy would pick the short tail for this small chat and call a
		// 30-minute gap cold; the last call asked for an hour, so it is not.
		noteCall("old-hour", Date.now() - 30 * 60_000, 100_000, true);
		const items = chat();
		make("old-hour").prepare(items, tools);
		expect(condensed(items, "t0r0")).toBe(false);
		noteCall("old-short", Date.now() - 30 * 60_000, 100_000, false);
		const short = chat();
		make("old-short").prepare(short, tools);
		expect(condensed(short, "t0r0")).toBe(true);
	});

	it("leaves every read alone while the cache is warm", () => {
		noteCall("old-warm", Date.now() - 5_000, 100_000);
		const items = chat();
		make("old-warm").prepare(items, tools);
		expect(condensed(items, "t0r0")).toBe(false);
	});
});
