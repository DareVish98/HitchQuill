import { describe, expect, it } from "vitest";
import { trimRunItems } from "../src/context-prune.js";

type Item = Record<string, unknown>;

const big = (n: number) => "x".repeat(n);
const fnOf = (item: Item | undefined): Item =>
	((item?.tool_calls as Item[] | undefined)?.at(0)?.function ?? {}) as Item;

function chatRun(): Item[] {
	return [
		{ role: "system", content: "system" },
		{ role: "user", content: "fix the bug and keep NOVA local" },
		{
			role: "assistant",
			content: "Reading the file.",
			tool_calls: [
				{
					id: "c1",
					type: "function",
					function: {
						name: "read_file",
						arguments: JSON.stringify({ path: "src/a.ts" }),
					},
				},
			],
		},
		{ role: "tool", tool_call_id: "c1", content: big(5_000) },
		{
			role: "assistant",
			content: "Writing it.",
			tool_calls: [
				{
					id: "c2",
					type: "function",
					function: {
						name: "write_file",
						arguments: JSON.stringify({
							path: "src/new.ts",
							content: big(8_000),
						}),
					},
				},
			],
		},
		{ role: "tool", tool_call_id: "c2", content: `wrote ${big(400)}` },
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "c3",
					type: "function",
					function: {
						name: "ask_user",
						arguments: JSON.stringify({ question: big(900) }),
					},
				},
			],
		},
		{ role: "tool", tool_call_id: "c3", content: `Yes, ${big(600)}` },
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "c4",
					type: "function",
					function: { name: "run", arguments: '{"command":"npm test"}' },
				},
			],
		},
		{ role: "tool", tool_call_id: "c4", content: big(3_000) },
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "c5",
					type: "function",
					function: { name: "run", arguments: '{"command":"git status"}' },
				},
			],
		},
		{ role: "tool", tool_call_id: "c5", content: big(3_000) },
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "c6",
					type: "function",
					function: { name: "run", arguments: '{"command":"ls"}' },
				},
			],
		},
		{ role: "tool", tool_call_id: "c6", content: big(3_000) },
	];
}

describe("trimRunItems", () => {
	it("shortens old tool results and large call arguments, and nothing else", () => {
		const items = chatRun();
		const length = items.length;
		const event = trimRunItems(items, 1);
		expect(items).toHaveLength(length);
		expect(event.trimmedResults).toBeGreaterThan(0);
		expect(event.trimmedCalls).toBeGreaterThan(0);
		expect(event.savedTokens).toBeGreaterThan(1_000);
		// what the user said and the model said in words stay as they were
		expect(items[1]?.content).toBe("fix the bug and keep NOVA local");
		expect(items[2]?.content).toBe("Reading the file.");
		// the old read is a stub that says what to re-run
		expect(String(items[3]?.content)).toContain("[tool result elided:");
		expect(String(items[3]?.content)).toContain("src/a.ts");
		// the file the model wrote keeps its path, loses its body, stays valid JSON
		const call = fnOf(items[4]);
		const args = JSON.parse(String(call.arguments));
		expect(args.path).toBe("src/new.ts");
		expect(String(args.content)).toContain("more characters trimmed");
		expect(String(args.content).length).toBeLessThan(300);
	});

	it("keeps a small file read whole but still stubs a large one", () => {
		const items = chatRun();
		items[3] = { ...items[3], content: big(2_500) };
		trimRunItems(items, 1);
		expect(items[3]?.content).toBe(big(2_500));
		const large = chatRun();
		large[3] = { ...large[3], content: big(3_500) };
		trimRunItems(large, 1);
		expect(String(large[3]?.content)).toContain("[tool result elided:");
	});

	it("keeps pinned answers and plans, and the newest results", () => {
		const items = chatRun();
		trimRunItems(items, 1);
		expect(String(items[7]?.content)).toBe(`Yes, ${big(600)}`);
		const ask = fnOf(items[6]);
		expect(JSON.parse(String(ask.arguments)).question).toBe(big(900));
		// the last three results stay whole
		expect(items[9]?.content).toBe(big(3_000));
		expect(items[11]?.content).toBe(big(3_000));
		expect(items[13]?.content).toBe(big(3_000));
	});

	it("leaves everything before `from` alone, and a second pass changes nothing", () => {
		const items = chatRun();
		const before = JSON.stringify(items.slice(0, 5));
		trimRunItems(items, 5);
		expect(JSON.stringify(items.slice(0, 5))).toBe(before);
		const after = JSON.stringify(items);
		const again = trimRunItems(items, 5);
		expect(JSON.stringify(items)).toBe(after);
		expect(again.savedTokens).toBe(0);
	});

	it("shortens a very long old assistant message but not a short one", () => {
		const items = chatRun();
		items[2] = { ...items[2], content: big(6_000) };
		trimRunItems(items, 1);
		expect(String(items[2]?.content).length).toBeLessThan(1_700);
		expect(items[4]?.content).toBe("Writing it.");
	});

	it("works on the Responses shape too", () => {
		const items: Item[] = [
			{ role: "system", content: "system" },
			{ role: "user", content: "do it" },
			{
				type: "function_call",
				call_id: "a",
				name: "write_file",
				arguments: JSON.stringify({ path: "p", content: big(5_000) }),
			},
			{ type: "function_call_output", call_id: "a", output: big(4_000) },
			{
				type: "function_call",
				call_id: "b",
				name: "run",
				arguments: '{"command":"x"}',
			},
			{ type: "function_call_output", call_id: "b", output: big(300) },
			{
				type: "function_call",
				call_id: "c",
				name: "run",
				arguments: '{"command":"y"}',
			},
			{ type: "function_call_output", call_id: "c", output: big(300) },
			{
				type: "function_call",
				call_id: "d",
				name: "run",
				arguments: '{"command":"z"}',
			},
			{ type: "function_call_output", call_id: "d", output: big(300) },
		];
		const event = trimRunItems(items, 1);
		expect(event.trimmedResults).toBe(1);
		expect(event.trimmedCalls).toBe(1);
		expect(String(items[3]?.output)).toContain("[tool result elided:");
		expect(JSON.parse(String(items[2]?.arguments)).path).toBe("p");
		expect(items).toHaveLength(10);
	});
});
