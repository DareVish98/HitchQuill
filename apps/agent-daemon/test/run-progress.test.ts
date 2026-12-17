import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { PromptCacheTracker } from "../src/prompt-cache-run.js";
import {
	looksUnfinished,
	OpenAICompatibleProvider,
	RunProgress,
	toolsForPrompt,
} from "../src/provider.js";

type Turn = {
	text?: string;
	call?: [string, unknown];
	/** Input tokens the model reports for this call (Chat Completions only). */
	input?: number;
};
type Body = {
	messages?: Array<{ role: string; content: unknown }>;
	input?: Array<{ role?: string; type?: string; content?: unknown }>;
};

const promptParams = (extra: Partial<PromptParams> = {}) =>
	({
		sessionId: "s",
		prompt: "fix the bug",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		...extra,
	}) as PromptParams;

async function consume(
	provider: OpenAICompatibleProvider,
	params: PromptParams,
) {
	const events: Array<Record<string, unknown>> = [];
	const stream = provider.complete(params, new AbortController().signal);
	let reply: string | undefined;
	while (true) {
		const step = await stream.next(reply);
		reply = undefined;
		if (step.done) break;
		events.push(step.value as Record<string, unknown>);
		if (step.value.type === "tool_request") reply = "ok";
	}
	return events;
}

/** Chat Completions path against a scripted model. */
async function driveChat(turns: Turn[]) {
	const bodies: Body[] = [];
	const provider = new OpenAICompatibleProvider(
		{
			kind: "openai-compatible",
			id: "progress",
			baseUrl: "https://api.example.com/v1",
			defaultModel: "code-model",
			auth: { type: "none" },
		},
		async (_url, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			const turn = turns[bodies.length - 1] ?? { text: "Finished." };
			const delta: Record<string, unknown> = {};
			if (turn.text) delta.content = turn.text;
			if (turn.call)
				delta.tool_calls = [
					{
						index: 0,
						id: `c${bodies.length}`,
						function: {
							name: turn.call[0],
							arguments: JSON.stringify(turn.call[1]),
						},
					},
				];
			const usage =
				turn.input === undefined
					? {}
					: {
							usage: {
								prompt_tokens: turn.input,
								completion_tokens: 1,
								total_tokens: turn.input + 1,
							},
						};
			return new Response(
				`data: ${JSON.stringify({ choices: [{ delta }], ...usage })}\n\ndata: [DONE]\n\n`,
				{ status: 200 },
			);
		},
		async () => undefined,
	);
	const events = await consume(provider, promptParams());
	return { bodies, events };
}

/** Responses API path (GPT models) against a scripted model. */
async function driveResponses(turns: Turn[]) {
	const bodies: Body[] = [];
	const provider = new OpenAICompatibleProvider(
		{
			kind: "databricks",
			id: "test",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints",
			auth: { type: "databricks-pat", token: "secret-token" },
		},
		async (_url, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			const turn = turns[bodies.length - 1] ?? { text: "Finished." };
			const output: unknown[] = [];
			if (turn.text)
				output.push({
					type: "message",
					content: [{ type: "output_text", text: turn.text }],
				});
			if (turn.call)
				output.push({
					type: "function_call",
					call_id: `c${bodies.length}`,
					name: turn.call[0],
					arguments: JSON.stringify(turn.call[1]),
				});
			return new Response(JSON.stringify({ output }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		},
		async () => undefined,
	);
	const events = await consume(
		provider,
		promptParams({
			model: "team_gpt-6-luna",
			reasoningEffort: "xhigh",
		}),
	);
	return { bodies, events };
}

const edit = (path: string): [string, unknown] => [
	"edit_file",
	{ path, edits: [{ oldText: "a", newText: "b" }] },
];
const text = (body: Body) => JSON.stringify(body.messages ?? body.input ?? []);

for (const [label, drive] of [
	["Chat Completions", driveChat],
	["Responses", driveResponses],
] as const) {
	describe(`${label} path: checking the work before finishing`, () => {
		it("asks for a test run when files were changed and nothing ran since", async () => {
			const { bodies } = await drive([
				{ call: edit("a.js") },
				{ text: "All done." },
				{ call: ["run", { command: "npm test" }] },
				{ text: "Tests pass." },
			]);
			expect(bodies).toHaveLength(4);
			expect(text(bodies[2])).toContain("have not run anything since");
		});

		it("does not ask when a command ran after the last edit", async () => {
			const { bodies } = await drive([
				{ call: edit("a.js") },
				{ call: ["run", { command: "npm test" }] },
				{ text: "Tests pass." },
			]);
			expect(bodies).toHaveLength(3);
		});

		it("does not ask when nothing was changed", async () => {
			const { bodies } = await drive([
				{ call: ["read_file", { path: "a.js" }] },
				{ text: "It returns the sorted list." },
			]);
			expect(bodies).toHaveLength(2);
		});

		it("asks only once", async () => {
			const { bodies } = await drive([
				{ call: edit("a.js") },
				{ text: "Done." },
				{ text: "Done, nothing can be run here." },
			]);
			expect(bodies).toHaveLength(3);
		});

		it("counts an edit made through call_tool", async () => {
			const { bodies } = await drive([
				{
					call: [
						"call_tool",
						{
							name: "apply_patch",
							args: { path: "a.js", patch: "@@ -1 +1 @@\n-a\n+b\n" },
						},
					],
				},
				{ text: "Done." },
				{ text: "Done." },
			]);
			expect(bodies).toHaveLength(3);
			expect(text(bodies[2])).toContain("have not run anything since");
		});
	});

	describe(`${label} path: the tool-call cap`, () => {
		afterEach(() => {
			delete process.env.HITCHQUILL_MAX_TOOL_CALLS;
			delete process.env.HITCHQUILL_RESTART_MODE;
		});

		it("carries what the model found into the restarted run", async () => {
			process.env.HITCHQUILL_MAX_TOOL_CALLS = "3";
			process.env.HITCHQUILL_RESTART_MODE = "summary";
			const { bodies } = await drive([
				{
					text: "Nova runs on this Mac, not on the cluster.",
					call: ["read_file", { path: "a" }],
				},
				{ call: ["read_file", { path: "b" }] },
				{ call: ["run", { command: "npm test" }] },
				{ text: "Done." },
			]);
			const restarted = text(bodies[3]);
			expect(restarted).toContain("Nova runs on this Mac");
			expect(restarted).toContain("do not re-investigate");
		});

		it("trims in place when asked to: nothing is cleared, and the task finishes", async () => {
			process.env.HITCHQUILL_MAX_TOOL_CALLS = "3";
			process.env.HITCHQUILL_RESTART_MODE = "trim";
			const { bodies, events } = await drive([
				{ call: edit("src/a.js") },
				{ call: ["read_file", { path: "src/b.js" }] },
				{ call: ["run", { command: "npm test" }] },
				{ text: "Fixed it and the tests pass." },
			]);
			const notice = events.find(
				(e) => e.type === "notice" && String(e.message).includes("shortened"),
			);
			expect(notice).toBeDefined();
			expect(
				events.some(
					(e) =>
						e.type === "notice" && String(e.message).includes("Restarting"),
				),
			).toBe(false);
			const next = text(bodies[3]);
			// the run is still there, with a note on what was shortened
			expect(next).not.toContain(
				"continuing a task that is already in progress",
			);
			expect(next).toContain("src/a.js");
			expect(next).toContain("src/b.js");
			expect(next).toContain("npm test");
			expect(next).toContain("fix the bug");
			expect(next).toContain("older tool output");
			expect(events.at(-1)?.type).toBe("done");
		});

		it("restarts from a summary instead of stopping, and finishes the task", async () => {
			process.env.HITCHQUILL_MAX_TOOL_CALLS = "3";
			process.env.HITCHQUILL_RESTART_MODE = "summary";
			const { bodies, events } = await drive([
				{ call: edit("src/a.js") },
				{ call: ["read_file", { path: "src/b.js" }] },
				{ call: ["run", { command: "npm test" }] },
				{ text: "Fixed it and the tests pass." },
			]);
			const notice = events.find(
				(e) => e.type === "notice" && String(e.message).includes("Restarting"),
			);
			expect(notice).toBeDefined();
			const restarted = text(bodies[3]);
			expect(restarted).toContain(
				"continuing a task that is already in progress",
			);
			expect(restarted).toContain("src/a.js");
			expect(restarted).toContain("npm test");
			// the earlier calls were dropped from the conversation
			expect(restarted).not.toContain('src/b.js"}');
			expect(restarted).toContain("fix the bug");
			expect(events.at(-1)?.type).toBe("done");
			expect(
				events.some(
					(e) => e.type === "notice" && String(e.message).includes("Stopped"),
				),
			).toBe(false);
		});

		it("stops after two stretches in a row that got nowhere, and keeps the changes", async () => {
			process.env.HITCHQUILL_MAX_TOOL_CALLS = "2";
			process.env.HITCHQUILL_RESTART_MODE = "summary";
			const forever = Array.from({ length: 40 }, (_, i) => ({
				call: ["read_file", { path: `f${i}.js` }] as [string, unknown],
			}));
			const { bodies, events } = await drive(forever);
			expect(bodies).toHaveLength(4);
			expect(
				events.filter(
					(e) =>
						e.type === "notice" && String(e.message).includes("Restarting"),
				),
			).toHaveLength(1);
			expect(
				events.some(
					(e) =>
						e.type === "notice" &&
						String(e.message).includes("changed nothing and ran nothing"),
				),
			).toBe(true);
			expect(events.at(-1)?.type).toBe("done");
		});

		it("keeps restarting for as long as each stretch gets somewhere", async () => {
			process.env.HITCHQUILL_MAX_TOOL_CALLS = "2";
			process.env.HITCHQUILL_RESTART_MODE = "summary";
			const turns: Turn[] = [];
			for (let i = 0; i < 9; i++)
				turns.push(
					{ call: edit(`src/f${i}.js`) },
					{ call: ["run", { command: "npm test" }] },
				);
			turns.push({ text: "All done." });
			const { events } = await drive(turns);
			expect(
				events.filter(
					(e) =>
						e.type === "notice" && String(e.message).includes("Restarting"),
				).length,
			).toBeGreaterThan(3);
			expect(
				events.some(
					(e) => e.type === "notice" && String(e.message).includes("Stopped"),
				),
			).toBe(false);
			expect(events.at(-1)?.type).toBe("done");
		});
	});
}

describe("RunProgress", () => {
	it("lists changed files and recent commands in the summary", () => {
		const progress = new RunProgress();
		progress.record(
			{ name: "edit_file", arguments: JSON.stringify({ path: "src/x.ts" }) },
			"Edited",
			false,
		);
		progress.record(
			{ name: "run", arguments: JSON.stringify({ command: "npm test" }) },
			"Tool failed: exited with 1",
			false,
		);
		const summary = progress.handoff("Working on the parser.");
		expect(summary).toContain("src/x.ts");
		expect(summary).toContain("npm test (failed)");
		expect(summary).toContain("Working on the parser.");
		expect(summary).toContain("What the last calls returned");
		expect(summary).toContain("Tool failed: exited with 1");
		expect(progress.restarts).toBe(1);
	});

	it("replays mid-run user messages and findings across restarts", () => {
		const progress = new RunProgress();
		progress.noteUser("NOVA is local. Beacon is in staging as the CI preview");
		progress.noteSaid("Neither Beacon nor Nova is on the current cluster.");
		progress.handoff("x");
		progress.noteSaid("Gateway answers but /nova hangs.");
		const second = progress.handoff("y");
		expect(second).toContain("NOVA is local. Beacon is in staging");
		expect(second).toContain("Neither Beacon nor Nova is on the current");
		expect(second).toContain("/nova hangs");
	});

	it("keeps only the newest messages and findings", () => {
		const progress = new RunProgress();
		for (let i = 0; i < 40; i++) {
			progress.noteUser(`user-${i}`);
			progress.noteSaid(`said-${i}`);
		}
		const summary = progress.handoff("");
		expect(summary).toContain("user-39");
		expect(summary).toContain("said-39");
		expect(summary).not.toContain("user-0\n");
		expect(summary).not.toContain("said-0\n");
	});

	it("keeps the user's answers and the plan they were shown across restarts", () => {
		const progress = new RunProgress();
		progress.record(
			{
				name: "ask_user",
				arguments: JSON.stringify({ question: "Run speculatively?" }),
			},
			"Yes, whenever the model decides the backend is needed.",
			false,
		);
		progress.record(
			{
				name: "propose_plan",
				arguments: JSON.stringify({
					plan: "1. A store keyed by user and chat\n2. A prepare_deep_dive tool",
				}),
			},
			"The user approved the plan.",
			false,
		);
		progress.handoff("a");
		const second = progress.handoff("b");
		expect(second).toContain("Run speculatively?");
		expect(second).toContain("whenever the model decides the backend");
		expect(second).toContain("1. A store keyed by user and chat");
		expect(second).toContain("prepare_deep_dive");
		expect(second).toContain("The user approved the plan.");
	});

	it("keeps only the newest decisions and bounds a long plan", () => {
		const progress = new RunProgress();
		for (let i = 0; i < 10; i++)
			progress.record(
				{
					name: "ask_user",
					arguments: JSON.stringify({ question: `q${i}` }),
				},
				`a${i}`,
				false,
			);
		progress.record(
			{
				name: "propose_plan",
				arguments: JSON.stringify({ plan: "x".repeat(20_000) }),
			},
			"approved",
			false,
		);
		const summary = progress.handoff("");
		expect(summary).not.toContain("Asked the user: q0\n");
		expect(summary).toContain("[…]");
		expect(summary.length).toBeLessThan(15_000);
	});

	it("does not count a rejected edit as a change", () => {
		const progress = new RunProgress();
		progress.record(
			{ name: "edit_file", arguments: JSON.stringify({ path: "a" }) },
			"Tool failed: search text was not found",
			false,
		);
		expect(progress.needsVerification()).toBe(false);
	});
});

describe("default reasoning effort", () => {
	afterEach(() => {
		delete process.env.HITCHQUILL_DEFAULT_REASONING_EFFORT;
	});

	it("is medium for Luna and none for other models", async () => {
		const { defaultReasoningEffort } = await import("../src/provider.js");
		expect(defaultReasoningEffort("team_gpt-6-luna")).toBe("medium");
		expect(defaultReasoningEffort("databricks-gpt-6-luna")).toBe("medium");
		expect(defaultReasoningEffort("team_gpt-6_1-sol")).toBe("none");
		expect(defaultReasoningEffort("team_claude-sonnet-5-5")).toBe("none");
		expect(defaultReasoningEffort(undefined)).toBe("none");
	});

	it("can be set for every model, and ignores values that are not levels", async () => {
		const { defaultReasoningEffort } = await import("../src/provider.js");
		process.env.HITCHQUILL_DEFAULT_REASONING_EFFORT = "high";
		expect(defaultReasoningEffort("team_gpt-6_1-sol")).toBe("high");
		process.env.HITCHQUILL_DEFAULT_REASONING_EFFORT = "bogus";
		expect(defaultReasoningEffort("team_gpt-6-luna")).toBe("medium");
	});

	it("is sent on the Responses path when the person has not chosen", async () => {
		const sent: Array<{ reasoning?: { effort?: string } }> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async (_url, init) => {
				sent.push(JSON.parse(String(init?.body)));
				return new Response(
					JSON.stringify({
						output: [
							{
								type: "message",
								content: [{ type: "output_text", text: "Done." }],
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
			async () => undefined,
		);
		await consume(provider, promptParams({ model: "team_gpt-6-luna" }));
		expect(sent[0]?.reasoning?.effort).toBe("medium");
		sent.length = 0;
		await consume(
			provider,
			promptParams({ model: "team_gpt-6-luna", reasoningEffort: "low" }),
		);
		expect(sent[0]?.reasoning?.effort).toBe("low");
	});
});

describe("Chat Completions path: restart only when the context is large", () => {
	afterEach(() => {
		delete process.env.HITCHQUILL_MAX_TOOL_CALLS;
		delete process.env.HITCHQUILL_RESTART_MODE;
	});

	const turns = (input: number): Turn[] => [
		{ call: edit("a.js"), input },
		{ call: edit("b.js"), input },
		{ call: ["run", { command: "npm test" }], input },
		{ text: "Done.", input },
	];
	const restarts = (events: Array<Record<string, unknown>>) =>
		events.filter(
			(e) => e.type === "notice" && String(e.message).includes("Restarting"),
		).length;

	it("carries on past the cap while the context stays small", async () => {
		process.env.HITCHQUILL_MAX_TOOL_CALLS = "2";
		process.env.HITCHQUILL_RESTART_MODE = "summary";
		const { events } = await driveChat(turns(5_000));
		expect(restarts(events)).toBe(0);
	});

	it("restarts once the context is large", async () => {
		process.env.HITCHQUILL_MAX_TOOL_CALLS = "2";
		process.env.HITCHQUILL_RESTART_MODE = "summary";
		const { events } = await driveChat(turns(120_000));
		expect(restarts(events)).toBeGreaterThan(0);
	});
});

describe("a final answer that waits on someone else", () => {
	it("is not asked to carry on", () => {
		for (const text of [
			"I fixed the bug and the tests pass. Let me know if you want any changes.",
			"The change is in place. Let me know if you would like me to also update the docs.",
			"Here is the plan. I will wait for the children to report back.",
			"All three reviews are running. I will check on them when they finish.",
			"Updated the file. I can also add tests if you want.",
		])
			expect(looksUnfinished(text), text).toBe(false);
	});

	it("still catches an announced next step", () => {
		for (const text of [
			"Now I'll write the implementation.",
			"The test file is in test/. Next I'll check how compact is used.",
			"Let me read the files first:",
		])
			expect(looksUnfinished(text), text).toBe(true);
	});
});

for (const [label, drive] of [
	["Chat Completions", driveChat],
	["Responses", driveResponses],
] as const) {
	describe(`${label} path: scope of the nudges`, () => {
		it("does not ask a run that only edited a document to run tests", async () => {
			const { bodies } = await drive([
				{ call: edit("notes/plan.md") },
				{ text: "I updated the plan." },
			]);
			expect(bodies).toHaveLength(2);
		});

		it("does not nudge a run that handed work to other chats", async () => {
			const { bodies } = await drive([
				{ call: edit("a.js") },
				{
					call: [
						"call_tool",
						{
							name: "Task",
							args: {
								description: "check",
								prompt: "check it",
								subagent_type: "explore",
							},
						},
					],
				},
				{ text: "The workers are running. I will wait for them." },
			]);
			expect(bodies).toHaveLength(3);
		});
	});
}

describe("lean tool index", () => {
	it("tells the model when a worker pays off", () => {
		const tools = toolsForPrompt(promptParams());
		const description = tools.find((t) => t.function.name === "call_tool")
			?.function.description;
		expect(description).toContain(
			"Start workers for independent pieces together",
		);
		// ChatTask keeps its first sentence and its full text comes back on a call without args (see provider.ts)
		expect(description).toContain("ChatTask(");
	});
});

describe("a restarted run in the prompt cache", () => {
	it("reports the changed prefix as planned and starts the prune counters again", () => {
		const run = new PromptCacheTracker({
			profileId: "p",
			sessionCacheKeys: false,
			model: "team_claude-opus-5-5",
			sessionId: "chat",
		});
		const tools = [{ type: "function", function: { name: "read_file" } }];
		run.prepare(
			[
				{ role: "system", content: "s" },
				{ role: "user", content: "task" },
				{ role: "assistant", content: "working" },
			],
			tools,
		);
		run.committed(1_000);
		run.restarted();
		const facts = run.prepare(
			[
				{ role: "system", content: "s" },
				{ role: "user", content: "task" },
				{ role: "user", content: "summary" },
			],
			tools,
		).facts;
		expect(facts.prefixBreak).toBe("prune");
		run.committed(1_000);
		expect(
			run.prepare(
				[
					{ role: "system", content: "s" },
					{ role: "user", content: "task" },
					{ role: "user", content: "summary" },
				],
				tools,
			).facts.prefixBreak,
		).toBeUndefined();
	});
});

describe("RunProgress ledger", () => {
	const readCall = (path: string) => ({
		name: "read_file",
		arguments: JSON.stringify({ path }),
	});

	it("tells the restarted run what it already read, and flags a repeat", () => {
		const progress = new RunProgress();
		expect(progress.repeatNote(readCall("docs/rules.md"))).toBe("");
		progress.record(
			readCall("docs/rules.md"),
			"ids start with QZ7-\n".repeat(20),
			false,
		);
		const handoff = progress.handoff("working");
		expect(handoff).toContain("read docs/rules.md");
		expect(handoff).toContain("Results shown whole are complete");
		// after the restart the same read is recognised and pointed at the earlier result
		const note = progress.repeatNote(readCall("docs/rules.md"));
		expect(note).toContain("already did this earlier");
		expect(progress.repeats).toBe(1);
	});

	it("does not flag a read after the file was changed", () => {
		const progress = new RunProgress();
		progress.record(readCall("a.ts"), "export const a = 1;", false);
		progress.record(
			{ name: "edit_file", arguments: JSON.stringify({ path: "a.ts" }) },
			"ok",
			false,
		);
		expect(progress.repeatNote(readCall("a.ts"))).toBe("");
	});

	it("keeps a model-written line for a large read in the handoff", async () => {
		const progress = new RunProgress();
		progress.record(readCall("docs/rules.md"), "rule text ".repeat(900), false);
		await progress.digestWork(
			async () => "1: Ids start QZ7-, region eu-north-2",
		);
		expect(progress.handoff("")).toContain("region eu-north-2");
	});

	it("a failed digest call leaves the plain digest in place", async () => {
		const progress = new RunProgress();
		progress.record(readCall("docs/rules.md"), "rule text ".repeat(900), false);
		await progress.digestWork(async () => {
			throw new Error("down");
		});
		expect(progress.handoff("")).toContain("read docs/rules.md");
	});

	it("keeps a small read word for word, so nothing is guessed from a note", () => {
		const progress = new RunProgress();
		const rules = "owners: tessera m01-20, orrery m21-40\nregion: eu-north-2";
		progress.record(readCall("docs/rules.md"), rules, false);
		const handoff = progress.handoff("");
		expect(handoff).toContain("orrery m21-40");
		expect(handoff).toContain("the whole result");
	});

	it("marks a large read as a pointer only, and says to read it again", () => {
		const progress = new RunProgress();
		progress.record(
			readCall("docs/big.md"),
			"line of text\n".repeat(900),
			false,
		);
		const handoff = progress.handoff("");
		expect(handoff).not.toContain("the whole result");
		expect(handoff).toContain("read it again for an exact value");
	});
});
