import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../src/provider.js";

/**
 * One long run, scripted: it learns a fact, asks the user and gets an answer,
 * shows a plan and gets it approved, then reads a lot of files, and crosses the
 * tool-call cap. What the next request still holds, and how big it is, is what
 * differs between restarting from a summary and trimming in place.
 */
const FACT = "NOVA runs on this Mac behind a tunnel, not on the cluster.";
const ANSWER =
	"Yes, start the deep dive speculatively whenever the backend is needed.";
const PLAN =
	"1. A store keyed by user and chat.\n2. A prepare_deep_dive tool.\n3. The click consumes it.";
const PROMPT = "build the deep dive feature";

type Turn = { text?: string; call?: [string, unknown] };

const script = (): Turn[] => [
	{ text: FACT, call: ["read_file", { path: "src/0.ts" }] },
	{
		call: [
			"ask_user",
			{
				question: "Start speculatively?",
				options: ["Yes", "No"],
				recommended_option: "Yes",
			},
		],
	},
	{ call: ["propose_plan", { plan: PLAN }] },
	...Array.from(
		{ length: 14 },
		(_, i): Turn => ({
			call: ["read_file", { path: `src/${i + 1}.ts` }],
		}),
	),
	{ text: "Done." },
];

async function run(mode: "trim" | "summary") {
	process.env.HITCHQUILL_MAX_TOOL_CALLS = "10";
	process.env.HITCHQUILL_RESTART_MODE = mode;
	const turns = script();
	const bodies: Array<Record<string, unknown>> = [];
	const provider = new OpenAICompatibleProvider(
		{
			kind: "openai-compatible",
			id: "scenario",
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
	const events: Array<Record<string, unknown>> = [];
	const stream = provider.complete(
		{
			sessionId: `scenario-${mode}`,
			prompt: PROMPT,
			context: [],
			images: [],
			criteria: [],
			maxFixIterations: 0,
			permissionMode: "review",
		} as PromptParams,
		new AbortController().signal,
	);
	let reply: string | undefined;
	while (true) {
		const step = await stream.next(reply);
		reply = undefined;
		if (step.done) break;
		events.push(step.value as Record<string, unknown>);
		if (step.value.type === "tool_request") {
			const tool = (step.value as { request?: { tool?: string } }).request
				?.tool;
			reply =
				tool === "askUser"
					? ANSWER
					: tool === "proposePlan"
						? "The user approved the plan."
						: `file ${bodies.length}: ${`line ${bodies.length} lorem ipsum `.repeat(400)}`;
		}
	}
	const last = JSON.stringify(bodies.at(-1)?.messages);
	// the request right after the cap, where the two modes first differ
	const after =
		bodies.find((_, i) => i > 10 && i < bodies.length - 1) ?? bodies.at(-1);
	return {
		calls: bodies.length,
		series: bodies.map((b) =>
			Math.round(JSON.stringify(b.messages).length / 1000),
		),
		notices: events
			.filter((e) => e.type === "notice")
			.map((e) => String(e.message).slice(0, 40)),
		lastChars: last.length,
		afterCapChars: JSON.stringify(after?.messages).length,
		totalChars: bodies.reduce(
			(n, b) => n + JSON.stringify(b.messages).length,
			0,
		),
		peakChars: Math.max(
			...bodies.map((b) => JSON.stringify(b.messages).length),
		),
		keeps: {
			fact: last.includes("NOVA runs on this Mac"),
			answer: last.includes("start the deep dive speculatively"),
			plan: last.includes("A prepare_deep_dive tool"),
			task: last.includes(PROMPT),
		},
	};
}

describe("a long run crossing the tool-call cap", () => {
	afterEach(() => {
		delete process.env.HITCHQUILL_MAX_TOOL_CALLS;
		delete process.env.HITCHQUILL_RESTART_MODE;
	});

	it("trim mode keeps the user's answer, the plan and the task, and the prompt stays bounded", async () => {
		const summary = await run("summary");
		const trim = await run("trim");
		if (process.env.HITCHQUILL_SHOW_SCENARIO)
			process.stdout.write(
				`\nRESTART SCENARIO ${JSON.stringify({ summary, trim }, null, 1)}\n`,
			);
		expect(trim.keeps).toEqual({
			fact: true,
			answer: true,
			plan: true,
			task: true,
		});
		expect(trim.afterCapChars).toBeLessThan(trim.peakChars);
		expect(trim.calls).toBe(summary.calls);
	});
});
