import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../src/provider.js";

type Turn = { text?: string; call?: [string, unknown] };
type Body = {
	messages?: Array<{ role: string; content: unknown }>;
	input?: Array<{ role?: string; type?: string; output?: unknown }>;
};

const params = (extra: Partial<PromptParams> = {}) =>
	({
		sessionId: "s",
		prompt: "do the work",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		...extra,
	}) as PromptParams;

async function consume(
	provider: OpenAICompatibleProvider,
	prompt: PromptParams,
) {
	const stream = provider.complete(prompt, new AbortController().signal);
	let reply: string | undefined;
	while (true) {
		const step = await stream.next(reply);
		reply = undefined;
		if (step.done) break;
		if (step.value.type === "tool_request") reply = "ok";
	}
}

async function driveChat(turns: Turn[], prompt: PromptParams) {
	const bodies: Body[] = [];
	const provider = new OpenAICompatibleProvider(
		{
			kind: "openai-compatible",
			id: "delegation",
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
			return new Response(
				`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`,
				{ status: 200 },
			);
		},
		async () => undefined,
	);
	await consume(provider, prompt);
	return bodies;
}

async function driveResponses(turns: Turn[], prompt: PromptParams) {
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
	await consume(provider, {
		...prompt,
		model: "team_gpt-6-luna",
		reasoningEffort: "xhigh",
	} as PromptParams);
	return bodies;
}

const read = (index: number): Turn => ({
	call: ["read_file", { path: `file-${index}.ts` }],
});
const reads = (count: number): Turn[] =>
	Array.from({ length: count }, (_, index) => read(index));
const task: Turn = {
	call: [
		"Task",
		{
			description: "Review the change",
			subagent_type: "generalPurpose",
			prompt: "Review it and report.",
			run_in_background: false,
		},
	],
};

const NOTE = "[HitchQuill: this run has made";
const noteCount = (body: Body | undefined): number =>
	JSON.stringify(body?.messages ?? body?.input ?? []).split(NOTE).length - 1;

afterEach(() => {
	delete process.env.HITCHQUILL_DELEGATE_NUDGE_AFTER;
});

for (const [label, drive] of [
	["Chat Completions", driveChat],
	["Responses", driveResponses],
] as const) {
	describe(`${label} path: reminding a long run that it can hand off whole tasks`, () => {
		it("reminds once, on the call that reaches the limit, and says how many it has made", async () => {
			process.env.HITCHQUILL_DELEGATE_NUDGE_AFTER = "3";
			const bodies = await drive([...reads(5), { text: "Done." }], params());
			// The request after call 2 has none; after call 3 it has one; later requests keep that one.
			expect(noteCount(bodies[2])).toBe(0);
			expect(noteCount(bodies[3])).toBe(1);
			expect(noteCount(bodies.at(-1))).toBe(1);
			expect(JSON.stringify(bodies.at(-1))).toContain(
				"made 3 direct tool calls",
			);
			expect(JSON.stringify(bodies.at(-1))).toContain("start a Task worker");
		});

		it("says nothing below the limit", async () => {
			process.env.HITCHQUILL_DELEGATE_NUDGE_AFTER = "10";
			const bodies = await drive([...reads(5), { text: "Done." }], params());
			expect(noteCount(bodies.at(-1))).toBe(0);
		});

		it("says nothing once the run has handed something to a worker", async () => {
			process.env.HITCHQUILL_DELEGATE_NUDGE_AFTER = "3";
			const bodies = await drive(
				[task, ...reads(6), { text: "Done." }],
				params(),
			);
			expect(noteCount(bodies.at(-1))).toBe(0);
		});

		it("says nothing to a worker itself", async () => {
			process.env.HITCHQUILL_DELEGATE_NUDGE_AFTER = "3";
			const bodies = await drive(
				[...reads(6), { text: "Done." }],
				params({ sessionId: "subagent:abc" }),
			);
			expect(noteCount(bodies.at(-1))).toBe(0);
		});

		it("says nothing in a read-only mode, where writable workers are refused", async () => {
			process.env.HITCHQUILL_DELEGATE_NUDGE_AFTER = "3";
			for (const mode of ["Ask"]) {
				const bodies = await drive(
					[...reads(6), { text: "Done." }],
					params({ mode } as Partial<PromptParams>),
				);
				expect(noteCount(bodies.at(-1)), mode).toBe(0);
			}
		});

		it("can be switched off", async () => {
			process.env.HITCHQUILL_DELEGATE_NUDGE_AFTER = "0";
			const bodies = await drive([...reads(40), { text: "Done." }], params());
			expect(noteCount(bodies.at(-1))).toBe(0);
		});

		it("by default waits for 25 direct calls", async () => {
			const before = await drive([...reads(24), { text: "Done." }], params());
			expect(noteCount(before.at(-1))).toBe(0);
			const at = await drive([...reads(25), { text: "Done." }], params());
			expect(noteCount(at.at(-1))).toBe(1);
			expect(JSON.stringify(at.at(-1))).toContain("made 25 direct tool calls");
		});
	});
}

describe("a plan update is bookkeeping, not work", () => {
	it("does not count towards the reminder", async () => {
		process.env.HITCHQUILL_DELEGATE_NUDGE_AFTER = "3";
		const plan: Turn = {
			call: [
				"update_plan",
				{ items: [{ id: "1", text: "Read", status: "in_progress" }] },
			],
		};
		const bodies = await driveChat(
			[plan, plan, plan, read(1), read(2), { text: "Done." }],
			params(),
		);
		// Two reads and three plan updates: three plan updates do not reach the limit.
		expect(noteCount(bodies.at(-1))).toBe(0);
	});
});
