import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	looksUnfinished,
	OpenAICompatibleProvider,
	toolsForPrompt,
} from "../src/provider.js";

function prompt(overrides: Partial<PromptParams> = {}): PromptParams {
	return {
		sessionId: "s",
		prompt: "hi",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		...overrides,
	} as PromptParams;
}

/** Runs the provider against a scripted model; returns what it asked the
 * daemon to run (`requests`), what the model was told (`toolResults`) and how
 * many model calls were made. */
async function drive(
	turns: Array<{ text?: string; call?: [string, unknown] }>,
) {
	let calls = 0;
	const requestBodies: Array<{
		messages: Array<{ role: string; content: unknown }>;
	}> = [];
	const provider = new OpenAICompatibleProvider(
		{
			kind: "openai-compatible",
			id: "lean",
			baseUrl: "https://api.example.com/v1",
			defaultModel: "code-model",
			auth: { type: "none" },
		},
		async (_url, init) => {
			requestBodies.push(JSON.parse(String(init?.body)));
			const turn = turns[calls++] ?? { text: "done" };
			const delta: Record<string, unknown> = {};
			if (turn.text) delta.content = turn.text;
			if (turn.call)
				delta.tool_calls = [
					{
						index: 0,
						id: `c${calls}`,
						function: {
							name: turn.call[0],
							arguments: JSON.stringify(turn.call[1]),
						},
					},
				];
			return new Response(
				`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`,
				{ status: 200 },
			);
		},
	);
	const stream = provider.complete(prompt(), new AbortController().signal);
	const requests: unknown[] = [];
	let pending: unknown;
	while (true) {
		const step = await stream.next(pending ? "tool output" : undefined);
		pending = undefined;
		if (step.done) break;
		if (step.value.type === "tool_request") {
			requests.push(step.value.request);
			pending = step.value.request;
		}
	}
	return { requests, calls, requestBodies };
}

describe("lean toolset", () => {
	beforeEach(() => {
		process.env.HITCHQUILL_TOOLSET = "lean";
	});
	afterEach(() => {
		delete process.env.HITCHQUILL_TOOLSET;
	});

	it("sends a small core set and lists the rest inside call_tool", () => {
		const tools = toolsForPrompt(prompt());
		const names = tools.map((tool) => tool.function.name);
		expect(names).toEqual(
			expect.arrayContaining([
				"read_file",
				"run",
				"edit_file",
				"write_file",
				"grep_search",
				"call_tool",
			]),
		);
		expect(names).not.toContain("kubectl");
		expect(names).not.toContain("apply_patch");
		expect(names.length).toBeLessThan(14);
		const callTool = tools.find((tool) => tool.function.name === "call_tool");
		expect(callTool?.function.description).toContain("- kubectl(");
		expect(callTool?.function.description).toContain("- web_fetch(");
		// the schemas that stay are a fraction of the full set's size
		const full = (() => {
			process.env.HITCHQUILL_TOOLSET = "full";
			const all = JSON.stringify(toolsForPrompt(prompt())).length;
			process.env.HITCHQUILL_TOOLSET = "lean";
			return all;
		})();
		expect(JSON.stringify(tools).length).toBeLessThan(full / 2);
	});

	it("tells the model what the tools with a longer reach can do, not only their first sentence", () => {
		const index =
			toolsForPrompt(prompt()).find(
				(tool) => tool.function.name === "call_tool",
			)?.function.description ?? "";
		const line = (name: string) =>
			index.split("\n").find((item) => item.startsWith(`- ${name}(`)) ?? "";
		// A model in an ordinary chat once said it could not rename its chat.
		for (const word of ["Rename", "fork", "pin", "archive", "folder"])
			expect(line("ChatTask")).toContain(word);
		expect(line("ci")).toContain("retry");
		// screen only exists on macOS, so the Linux runner has no line for it.
		if (line("screen")) expect(line("screen")).toContain("record");
		expect(line("chat_history")).toContain("cost");
		// Every tool outside the core set is listed, none dropped.
		const listed = [...index.matchAll(/^- (\w+)\(/gm)].map((match) => match[1]);
		const full = (() => {
			process.env.HITCHQUILL_TOOLSET = "full";
			const all = toolsForPrompt(prompt()).map((tool) => tool.function.name);
			process.env.HITCHQUILL_TOOLSET = "lean";
			return all;
		})();
		const direct = toolsForPrompt(prompt()).map((tool) => tool.function.name);
		for (const name of full)
			expect(direct.includes(name) || listed.includes(name)).toBe(true);
	});

	it("does not offer file edits in read-only modes", () => {
		const names = toolsForPrompt(prompt({ mode: "Ask" })).map(
			(tool) => tool.function.name,
		);
		expect(names).not.toContain("edit_file");
		expect(names).not.toContain("write_file");
	});

	it("keeps propose_plan among the direct tools in every writable mode, and not for sub-agents or ask", () => {
		// Plan mode is read-only, and read-only filtering ran twice: the second
		// pass dropped propose_plan, which Plan mode exists to call, leaving it
		// reachable only through call_tool.
		const direct = (overrides: Partial<PromptParams>) =>
			toolsForPrompt(prompt(overrides)).map((tool) => tool.function.name);
		expect(direct({ mode: "Plan" })).toContain("propose_plan");
		expect(direct({})).toContain("propose_plan");
		// An approved plan's agent mode keeps the same tools (the call is
		// refused when it runs); a sub-agent never plans.
		expect(direct({ mode: "Agent" })).toContain("propose_plan");
		expect(direct({ sessionId: "subagent:x" })).not.toContain("propose_plan");
		// Read-only ask mode (side answers) never plans.
		expect(direct({ mode: "Ask" })).not.toContain("propose_plan");
	});

	it("keeps the full set when HITCHQUILL_TOOLSET=full", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		const names = toolsForPrompt(prompt()).map((tool) => tool.function.name);
		expect(names).toContain("apply_patch");
		expect(names).not.toContain("call_tool");
		expect(names).not.toContain("edit_file");
	});

	it("turns edit_file into one atomic batch of exact replacements", async () => {
		const { requests } = await drive([
			{
				call: [
					"edit_file",
					{
						path: "a.js",
						edits: [
							{ oldText: "foo", newText: "bar" },
							{ oldText: "x", newText: "y" },
						],
					},
				],
			},
		]);
		expect(requests[0]).toMatchObject({
			tool: "editBatch",
			edits: [
				{ kind: "searchReplace", path: "a.js", search: "foo", replace: "bar" },
				{ kind: "searchReplace", path: "a.js", search: "x", replace: "y" },
			],
		});
	});

	it("runs a deferred tool through call_tool as that tool", async () => {
		const { requests } = await drive([
			{
				call: [
					"call_tool",
					{
						name: "search_replace",
						args: { path: "a", search: "b", replace: "c" },
					},
				],
			},
		]);
		expect(requests[0]).toMatchObject({
			tool: "searchReplace",
			path: "a",
			search: "b",
			replace: "c",
		});
	});

	it("tells the model to call a core tool directly", async () => {
		const { requests, requestBodies } = await drive([
			{ call: ["call_tool", { name: "glob", args: { pattern: "*.ts" } }] },
			{ text: "ok" },
		]);
		expect(requests).toHaveLength(0);
		expect(String(requestBodies.at(-1)?.messages.at(-1)?.content)).toContain(
			"Call it directly",
		);
	});

	it("runs the tools that carry product features through call_tool", async () => {
		const cases: Array<
			[string, Record<string, unknown>, Record<string, unknown>]
		> = [
			[
				"Task",
				{ description: "explore", subagent_type: "explore", prompt: "find x" },
				{ tool: "task", description: "explore", prompt: "find x" },
			],
			[
				"ask_user",
				{
					question: "Which one?",
					options: ["a", "b"],
					recommended_option: "a",
				},
				{ tool: "askUser" },
			],
			["use_skill", { skill: "review" }, { tool: "useSkill" }],
			["web_fetch", { url: "https://example.com" }, { tool: "webFetch" }],
			[
				"apply_patch",
				{ path: "a.js", patch: "@@ -1 +1 @@\n-a\n+b" },
				{ tool: "applyPatch", path: "a.js" },
			],
		];
		for (const [name, args, expected] of cases) {
			const { requests, requestBodies } = await drive([
				{ call: ["call_tool", { name, args }] },
				{ text: "ok" },
			]);
			expect(
				requests[0],
				`${name}: ${String(requestBodies.at(-1)?.messages.at(-1)?.content).slice(0, 300)}`,
			).toMatchObject(expected);
		}
	});

	it("returns the schema instead of running when args are left out", async () => {
		const { requests, requestBodies } = await drive([
			{ call: ["call_tool", { name: "search_replace" }] },
			{ text: "ok" },
		]);
		expect(requests).toHaveLength(0);
		const last = requestBodies.at(-1)?.messages.at(-1);
		expect(String(last?.content)).toContain("Schema for search_replace");
	});

	it("refuses a tool that is not in the list", async () => {
		const { requests, requestBodies } = await drive([
			{ call: ["call_tool", { name: "does_not_exist", args: { a: 1 } }] },
			{ text: "ok" },
		]);
		expect(requests).toHaveLength(0);
		expect(String(requestBodies.at(-1)?.messages.at(-1)?.content)).toContain(
			"is not available here",
		);
	});
});

describe("a turn that only announces its next step", () => {
	it("is recognized", () => {
		for (const text of [
			"I have the spec and the stub. Writing the implementation now, then I'll add tests and run `npm test`.",
			"The test file is in test/. Next I'll check how compact is used.",
			"Let me read the files first:",
		])
			expect(looksUnfinished(text), text).toBe(true);
	});

	it("is not confused with a finished answer or a question", () => {
		for (const text of [
			"Fixed the median sort and the date rounding. All tests pass.",
			"Which of the two should I change?",
			"",
			"Summary: I changed three files and the suite passes.",
		])
			expect(looksUnfinished(text), text).toBe(false);
	});

	it("is asked once more to make the tool call", async () => {
		const { requests, calls } = await drive([
			{ text: "Now I'll write the implementation." },
			{ call: ["read_file", { path: "a.js" }] },
			{ text: "Done. All tests pass." },
		]);
		expect(requests).toHaveLength(1);
		expect(calls).toBe(3);
	});

	it("is only nudged twice, then the run ends", async () => {
		const { calls } = await drive([
			{ text: "Now I'll do it." },
			{ text: "Now I'll do it." },
			{ text: "Now I'll do it." },
			{ text: "Now I'll do it." },
		]);
		expect(calls).toBe(3);
	});
});

describe("a model request that never answers", () => {
	afterEach(() => {
		delete process.env.HITCHQUILL_MODEL_REQUEST_TIMEOUT_MS;
	});

	it("is retried instead of holding the run", async () => {
		process.env.HITCHQUILL_MODEL_REQUEST_TIMEOUT_MS = "40";
		let calls = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			(_url, init) => {
				calls++;
				if (calls === 1)
					// the first request hangs until the provider gives up on it
					return new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () =>
							reject(new DOMException("aborted", "AbortError")),
						);
					});
				return Promise.resolve(
					new Response(
						JSON.stringify({
							output: [
								{
									type: "message",
									content: [{ type: "output_text", text: "ok" }],
								},
							],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
				);
			},
			async () => undefined,
		);
		const events: Array<{ type: string; kind?: string; reason?: string }> = [];
		for await (const event of provider.complete(
			{
				sessionId: "s",
				prompt: "hi",
				context: [],
				model: "team_gpt-6-luna",
				reasoningEffort: "xhigh",
			} as PromptParams,
			new AbortController().signal,
		))
			events.push(event as { type: string; kind?: string; reason?: string });
		expect(calls).toBe(2);
		expect(
			events.some((e) => e.kind === "provider_retry" && e.reason === "timeout"),
		).toBe(true);
		expect(events.at(-1)?.type).toBe("done");
	});
});

describe("list arguments sent as JSON text", () => {
	it("are read as lists, so a ChatTask create keeps its stages and after", async () => {
		const { buildToolRequest, withListArguments } = await import(
			"../src/provider.js"
		);
		const args = withListArguments({
			action: "create",
			title: "Beacon contract",
			prompt: "Do stage 1",
			stages: '["1. Beacon contract"]',
			after: "[]",
		});
		expect(args.stages).toEqual(["1. Beacon contract"]);
		expect(args.after).toEqual([]);
		const request = buildToolRequest("ChatTask", "x", args) as {
			stages?: string[];
			after?: string[];
		};
		expect(request.stages).toEqual(["1. Beacon contract"]);
		expect(request.after).toEqual([]);
		// Real lists and ordinary text are left as they were.
		const real = { stages: ["1"], prompt: "[not a list" };
		expect(withListArguments(real)).toBe(real);
		expect(withListArguments({ stages: "[oops" }).stages).toBe("[oops");
	});
});
