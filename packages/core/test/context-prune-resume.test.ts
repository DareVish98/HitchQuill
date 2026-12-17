import { describe, expect, it } from "vitest";
import { createPruneState, pruneToolResults } from "../src/context-prune.js";

type Item = Record<string, unknown>;

/** A chat-completions exchange: an assistant call and its distinct result. */
function exchange(index: number, chars: number): Item[] {
	return [
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: `call-${index}`,
					type: "function",
					function: { name: "read_file", arguments: `{"path":"f${index}"}` },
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

const WINDOW = 10_000; // tokens
const RESULT_CHARS = 2_000; // ~500 tokens per result

describe("pruning near the context limit", () => {
	it("prunes once at the threshold, then waits for the request to grow", () => {
		const items: Item[] = [];
		const state = createPruneState();
		const options = { contextWindow: WINDOW, batchSize: 50 };
		const passes: number[] = [];
		for (let index = 0; index < 60; index++) {
			items.push(...exchange(index, RESULT_CHARS));
			if (pruneToolResults(items, state, options)) passes.push(index);
		}
		// The first pass is at the 60% threshold; with a 75% resume ratio the
		// next ones come well apart, not every few results.
		expect(passes.length).toBeGreaterThanOrEqual(2);
		expect(passes[0]).toBeLessThan(passes[1] ?? Number.POSITIVE_INFINITY);
		const gaps = passes.slice(1).map((at, i) => at - (passes[i] ?? 0));
		expect(Math.min(...gaps)).toBeGreaterThanOrEqual(6);
	});

	it("rebuilds more often when asked to resume at the first threshold", () => {
		const run = (resumeRatio: number | undefined) => {
			const items: Item[] = [];
			const state = createPruneState();
			let passes = 0;
			for (let index = 0; index < 80; index++) {
				items.push(...exchange(index, RESULT_CHARS));
				if (
					pruneToolResults(items, state, {
						contextWindow: WINDOW,
						batchSize: 50,
						...(resumeRatio === undefined ? {} : { resumeRatio }),
					})
				)
					passes++;
			}
			return passes;
		};
		expect(run(0.6)).toBeGreaterThan(run(undefined));
	});
});

describe("a batch pass and the files the agent read", () => {
	/** An exchange for any tool name. */
	function call(name: string, index: number, chars: number): Item[] {
		return exchange(index, chars).map((item) =>
			Array.isArray(item.tool_calls)
				? {
						...item,
						tool_calls: [
							{
								id: `call-${index}`,
								type: "function",
								function: { name, arguments: `{"n":${index}}` },
							},
						],
					}
				: item,
		);
	}
	const textOf = (item: Item | undefined) => String(item?.content);

	it("leaves file reads whole however many calls follow them", () => {
		const items: Item[] = [{ role: "system", content: "s" }];
		for (let index = 0; index < 30; index++)
			items.push(...call("read_file", index, 2_000));
		const before = JSON.stringify(items);
		expect(pruneToolResults(items, createPruneState())).toBeUndefined();
		expect(JSON.stringify(items)).toBe(before);
	});

	it("still condenses stale search and command output in the same pass", () => {
		const items: Item[] = [{ role: "system", content: "s" }];
		for (let index = 0; index < 24; index++)
			items.push(
				...call(index % 3 === 0 ? "read_file" : "grep_search", index, 2_000),
			);
		// A run that has already made many requests, so a pass will pay back.
		const state = createPruneState();
		state.calls = 100;
		const pass = pruneToolResults(items, state);
		expect(pass?.reason).toBe("batch");
		// Result 0 is a file read, result 1 a search.
		expect(textOf(items[2])).toHaveLength(2_000 + "result 0 ".length);
		expect(textOf(items[4])).toContain("[Older tool output ");
	});

	it("still elides a stale file read when the window really fills", () => {
		const items: Item[] = [{ role: "system", content: "s" }];
		for (let index = 0; index < 8; index++)
			items.push(...call("read_file", index, 2_000));
		const pass = pruneToolResults(items, createPruneState(), {
			contextWindow: 3_000,
		});
		expect(pass?.reason).toBe("threshold");
		expect(textOf(items[2])).toMatch(/^\[tool result elided: read_file/);
	});
});

describe("a batch pass only when it pays back", () => {
	function search(index: number): Item[] {
		return exchange(index, 2_000).map((item) =>
			Array.isArray(item.tool_calls)
				? {
						...item,
						tool_calls: [
							{
								id: `call-${index}`,
								type: "function",
								function: { name: "grep_search", arguments: `{"n":${index}}` },
							},
						],
					}
				: item,
		);
	}
	/** A run that adds one search result per request. */
	function run(
		requests: number,
		options: Parameters<typeof pruneToolResults>[2],
	) {
		const items: Item[] = [{ role: "system", content: "s" }];
		const state = createPruneState();
		let passes = 0;
		for (let index = 0; index < requests; index++) {
			items.push(...search(index));
			if (pruneToolResults(items, state, options)) passes++;
		}
		return passes;
	}

	it("leaves a short run alone: it would not live long enough to recoup the rewrite", () => {
		// Four stale results are enough for a pass here; only the payback rule
		// holds it back early in a run.
		expect(run(10, { batchSize: 4 })).toBe(0);
		expect(run(10, { batchSize: 4, writeMultiplier: 0 })).toBeGreaterThan(0);
	});

	it("prunes a run that has gone on for a long time", () => {
		expect(run(120, {})).toBeGreaterThan(0);
	});

	it("prunes much less often than every dozen results in a long run", () => {
		const passes = run(120, {});
		expect(passes).toBeLessThan(120 / 12);
	});

	it("values a pass less when writing to the cache costs more", () => {
		expect(run(60, { writeMultiplier: 2 })).toBeLessThanOrEqual(
			run(60, { writeMultiplier: 1.25 }),
		);
	});

	it("does not batch-prune just before the window forces a pass of its own", () => {
		// Window 3x the run's size: a threshold pass is a few calls away.
		const near = run(40, { contextWindow: 25_000 });
		const far = run(40, { contextWindow: 10_000_000 });
		expect(near).toBeLessThanOrEqual(far);
	});

	it("still makes the pass the window forces, however short the run", () => {
		const items: Item[] = [{ role: "system", content: "s" }];
		for (let index = 0; index < 8; index++) items.push(...search(index));
		const pass = pruneToolResults(items, createPruneState(), {
			contextWindow: 3_000,
		});
		expect(pass?.reason).toBe("threshold");
	});
});

describe("repeated results from plan tools", () => {
	const call = (id: string, name: string): Item => ({
		role: "assistant",
		content: null,
		tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
	});

	it("are kept whole: the same reply twice is two decisions", () => {
		const reply = `Feedback: handed over to an orchestration. ${"x".repeat(300)}`;
		const items: Item[] = [
			call("a", "propose_plan"),
			{ role: "tool", tool_call_id: "a", content: reply },
			call("b", "propose_plan"),
			{ role: "tool", tool_call_id: "b", content: reply },
			call("c", "read_file"),
			{ role: "tool", tool_call_id: "c", content: reply },
			call("d", "read_file"),
			{ role: "tool", tool_call_id: "d", content: reply },
		];
		pruneToolResults(items, createPruneState(), {});
		expect(items[1]?.content).toBe(reply);
		expect(items[3]?.content).toBe(reply);
		// The same text read twice from an ordinary tool is still a duplicate.
		expect(String(items[7]?.content)).toMatch(/Duplicate tool output omitted/);
	});
});

describe("repeated failures", () => {
	it("keep their message every time, so the model can see why the call failed", () => {
		const failure = `Tool failed: Say which plan stage this child carries out. ${"x".repeat(300)}`;
		const items: Item[] = [];
		for (const id of ["a", "b", "c"])
			items.push(
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id,
							type: "function",
							function: { name: "ChatTask", arguments: "{}" },
						},
					],
				},
				{ role: "tool", tool_call_id: id, content: failure },
			);
		pruneToolResults(items, createPruneState(), {});
		for (const index of [1, 3, 5]) expect(items[index]?.content).toBe(failure);
	});
});
