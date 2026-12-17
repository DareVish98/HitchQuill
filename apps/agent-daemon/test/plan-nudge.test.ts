import type { PlanItem, PromptParams } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	OpenAICompatibleProvider,
	type ProviderRunHooks,
	RunProgress,
} from "../src/provider.js";

const item = (
	id: string,
	text: string,
	status: PlanItem["status"],
): PlanItem => ({ id, text, status });

const OPEN_PLAN = [
	item("1", "Read the code", "completed"),
	item("2", "Write the change", "in_progress"),
	item("3", "Run the tests", "pending"),
];

const read = (index: number) => ({
	name: "read_file",
	arguments: JSON.stringify({ path: `f${index}.ts` }),
});
const updatePlan = { name: "update_plan", arguments: "{}" };

function readsOn(progress: RunProgress, count: number, from = 0) {
	for (let i = 0; i < count; i++) progress.record(read(from + i), "ok", false);
}

afterEach(() => {
	delete process.env.HITCHQUILL_PLAN_NUDGE_AFTER;
	delete process.env.HITCHQUILL_MAX_TOOL_CALLS;
	delete process.env.HITCHQUILL_RESTART_MODE;
});

describe("RunProgress: stale plan note", () => {
	it("fires after the threshold, not before, and not again until re-armed", () => {
		process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "4";
		const progress = new RunProgress();
		readsOn(progress, 3);
		expect(progress.planNote(OPEN_PLAN)).toBe("");
		readsOn(progress, 1, 3);
		const note = progress.planNote(OPEN_PLAN);
		expect(note).toContain("your plan has not changed in 4 calls");
		expect(note).toContain('In progress: "Write the change"');
		expect(note).toContain("send update_plan together with this response");
		readsOn(progress, 10, 4);
		expect(progress.planNote(OPEN_PLAN)).toBe("");
	});

	it("is reset by an update_plan call and re-arms after it", () => {
		process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "4";
		const progress = new RunProgress();
		readsOn(progress, 3);
		progress.record(updatePlan, "Plan updated", false);
		readsOn(progress, 3, 3);
		expect(progress.planNote(OPEN_PLAN)).toBe("");
		readsOn(progress, 1, 6);
		expect(progress.planNote(OPEN_PLAN)).toContain("not changed in 4 calls");
		progress.record(updatePlan, "Plan updated", false);
		readsOn(progress, 4, 7);
		expect(progress.planNote(OPEN_PLAN)).toContain("not changed in 4 calls");
	});

	it("re-arms after a restart", () => {
		process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "2";
		const progress = new RunProgress();
		readsOn(progress, 2);
		expect(progress.planNote(OPEN_PLAN)).not.toBe("");
		progress.handoff("", OPEN_PLAN);
		expect(progress.planNote(OPEN_PLAN)).toBe("");
		readsOn(progress, 2, 2);
		expect(progress.planNote(OPEN_PLAN)).not.toBe("");
	});

	it("says nothing with no plan, or when every item is completed, and fires once one opens", () => {
		process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "2";
		const progress = new RunProgress();
		readsOn(progress, 5);
		expect(progress.planNote(undefined)).toBe("");
		expect(progress.planNote([])).toBe("");
		expect(
			progress.planNote([
				item("1", "A", "completed"),
				item("2", "B", "completed"),
			]),
		).toBe("");
		expect(progress.planNote(OPEN_PLAN)).not.toBe("");
	});

	it("names the next open item when none is in progress", () => {
		process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "1";
		const progress = new RunProgress();
		readsOn(progress, 1);
		expect(
			progress.planNote([
				item("1", "Done", "completed"),
				item("2", "Next", "pending"),
			]),
		).toContain('Next open item: "Next"');
	});

	it("can be switched off", () => {
		process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "0";
		const progress = new RunProgress();
		readsOn(progress, 50);
		expect(progress.planNoteDue()).toBe(false);
		expect(progress.planNote(OPEN_PLAN)).toBe("");
	});

	it("waits for 10 calls by default", () => {
		const progress = new RunProgress();
		readsOn(progress, 9);
		expect(progress.planNote(OPEN_PLAN)).toBe("");
		readsOn(progress, 1, 9);
		expect(progress.planNote(OPEN_PLAN)).toContain("not changed in 10 calls");
	});
});

describe("RunProgress: handoff carries the plan", () => {
	it("lists the plan items, with their status, and says not to recreate it", () => {
		const progress = new RunProgress();
		const summary = progress.handoff("Working.", OPEN_PLAN);
		expect(summary).toContain(
			"Your plan (keep it, update it, do not recreate it",
		);
		expect(summary).toContain("[completed] Read the code");
		expect(summary).toContain("[in_progress] Write the change");
		expect(summary).toContain("[pending] Run the tests");
	});

	it("leaves the plan out when there is none", () => {
		const progress = new RunProgress();
		expect(progress.handoff("Working.")).not.toContain("Your plan");
		expect(progress.handoff("Working.", [])).not.toContain("Your plan");
	});
});

type Turn = { text?: string; call?: [string, unknown]; input?: number };
type Body = {
	messages?: Array<{ role: string; content: unknown }>;
	input?: Array<{ role?: string; type?: string; output?: unknown }>;
};

const promptParams = (extra: Partial<PromptParams> = {}) =>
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
	hooks: ProviderRunHooks,
) {
	const stream = provider.complete(prompt, new AbortController().signal, hooks);
	let reply: string | undefined;
	while (true) {
		const step = await stream.next(reply);
		reply = undefined;
		if (step.done) break;
		if (step.value.type === "tool_request") reply = "ok";
	}
}

function chatProvider(turns: Turn[], bodies: Body[]) {
	return new OpenAICompatibleProvider(
		{
			kind: "openai-compatible",
			id: "plan-nudge",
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
}

function responsesProvider(turns: Turn[], bodies: Body[]) {
	return new OpenAICompatibleProvider(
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
}

const readTurn = (index: number): Turn => ({
	call: ["read_file", { path: `file-${index}.ts` }],
});
const reads = (count: number): Turn[] =>
	Array.from({ length: count }, (_, index) => readTurn(index));

const NOTE = "[HitchQuill: your plan has not changed";
const count = (body: Body | undefined, needle: string): number =>
	JSON.stringify(body?.messages ?? body?.input ?? []).split(needle).length - 1;

for (const [label, make, extra] of [
	["Chat Completions", chatProvider, {}],
	["Responses", responsesProvider, { model: "team_gpt-6-luna" }],
] as const) {
	describe(`${label} path: a long run of reads with an open plan`, () => {
		const run = async (
			turns: Turn[],
			plan: PlanItem[] | undefined,
			prompt: Partial<PromptParams> = {},
		) => {
			const bodies: Body[] = [];
			await consume(
				make(turns, bodies),
				promptParams({ ...extra, ...prompt } as Partial<PromptParams>),
				{ currentPlan: async () => plan },
			);
			return bodies;
		};

		it("produces exactly one note, naming the in-progress item", async () => {
			process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "4";
			const bodies = await run([...reads(12), { text: "Done." }], OPEN_PLAN);
			expect(count(bodies[3], NOTE)).toBe(0);
			expect(count(bodies[4], NOTE)).toBe(1);
			expect(count(bodies.at(-1), NOTE)).toBe(1);
			expect(JSON.stringify(bodies.at(-1))).toContain("Write the change");
		});

		it("says nothing without a plan or with every item completed", async () => {
			process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "4";
			const turns = [...reads(8), { text: "Done." }];
			expect(count((await run(turns, undefined)).at(-1), NOTE)).toBe(0);
			expect(
				count((await run(turns, [item("1", "A", "completed")])).at(-1), NOTE),
			).toBe(0);
		});

		it("says nothing to a worker or in a read-only mode", async () => {
			process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "4";
			const turns = [...reads(8), { text: "Done." }];
			expect(
				count(
					(await run(turns, OPEN_PLAN, { sessionId: "subagent:abc" })).at(-1),
					NOTE,
				),
			).toBe(0);
			for (const mode of ["Ask"])
				expect(
					count(
						(
							await run(turns, OPEN_PLAN, {
								mode,
							} as Partial<PromptParams>)
						).at(-1),
						NOTE,
					),
					mode,
				).toBe(0);
		});

		it("carries the plan in the restart summary", async () => {
			process.env.HITCHQUILL_MAX_TOOL_CALLS = "3";
			process.env.HITCHQUILL_RESTART_MODE = "summary";
			process.env.HITCHQUILL_PLAN_NUDGE_AFTER = "0";
			const bodies = await run(
				[
					{ call: ["run", { command: "echo 1" }] },
					{ call: ["run", { command: "echo 2" }] },
					{ call: ["run", { command: "echo 3" }] },
					{ text: "Done." },
				],
				OPEN_PLAN,
			);
			const last = bodies.at(-1);
			expect(
				count(last, "Your plan (keep it, update it, do not recreate it"),
			).toBe(1);
			expect(JSON.stringify(last)).toContain("[completed] Read the code");
			expect(JSON.stringify(last)).toContain("[in_progress] Write the change");
		});
	});
}
