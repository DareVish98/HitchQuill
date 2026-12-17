import { describe, expect, it } from "vitest";
import { createPruneState, pruneToolResults } from "../src/context-prune.js";

type Item = Record<string, unknown>;

function exchange(index: number, chars: number, tool = "run_command"): Item[] {
	return [
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: `call-${index}`,
					type: "function",
					function: { name: tool, arguments: `{"n":${index}}` },
				},
			],
		},
		{
			role: "tool",
			tool_call_id: `call-${index}`,
			content: `result ${index} ${"x".repeat(chars)}`,
		},
	];
}

describe("a pass that frees almost nothing does not rebuild the cache", () => {
	it("leaves a window-pressure pass alone when the results are already short", () => {
		// Many short results (~110 chars) over a small window: eliding each saves
		// a handful of characters, so the pass would rewrite the cache for nothing.
		const items: Item[] = [];
		const state = createPruneState();
		for (let index = 0; index < 130; index++)
			items.push(...exchange(index, 100));
		const before = JSON.stringify(items);
		const event = pruneToolResults(items, state, {
			contextWindow: 8_000,
			batchSize: 1_000,
		});
		expect(event).toBeUndefined();
		expect(JSON.stringify(items)).toBe(before);
		expect(state.thresholdPruned).toBe(false);
	});

	it("still prunes at the threshold when it frees real space", () => {
		const items: Item[] = [];
		const state = createPruneState();
		for (let index = 0; index < 40; index++)
			items.push(...exchange(index, 4_000));
		const event = pruneToolResults(items, state, {
			contextWindow: 20_000,
			batchSize: 1_000,
		});
		expect(event?.reason).toBe("threshold");
		expect(event?.savedTokens).toBeGreaterThan(2_000);
	});
});

describe("pruning on a cache that has already expired", () => {
	const build = () => {
		const items: Item[] = [];
		// Five stale results of ~600 tokens each, plus the recent three.
		for (let index = 0; index < 8; index++)
			items.push(...exchange(index, 2_400));
		return items;
	};

	it("waits for a full batch while the cache is warm", () => {
		const event = pruneToolResults(build(), createPruneState(), {
			contextWindow: 1_000_000,
		});
		expect(event).toBeUndefined();
	});

	it("takes a small batch when the cache is cold, since the prefix is rebuilt anyway", () => {
		const items = build();
		const event = pruneToolResults(items, createPruneState(), {
			contextWindow: 1_000_000,
			cacheCold: true,
		});
		expect(event?.reason).toBe("batch");
		expect(event?.pruned).toBe(5);
		expect(event?.savedTokens).toBeGreaterThan(1_000);
	});

	it("still skips a cold pass that frees too little", () => {
		const items: Item[] = [];
		for (let index = 0; index < 8; index++) items.push(...exchange(index, 400));
		const event = pruneToolResults(items, createPruneState(), {
			contextWindow: 1_000_000,
			cacheCold: true,
		});
		expect(event).toBeUndefined();
	});

	it("never cuts a file the agent read, cold or not", () => {
		const items: Item[] = [];
		for (let index = 0; index < 8; index++)
			items.push(...exchange(index, 2_400, "read_file"));
		const event = pruneToolResults(items, createPruneState(), {
			contextWindow: 1_000_000,
			cacheCold: true,
		});
		expect(event).toBeUndefined();
	});
});
