import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	OpenAICompatibleProvider,
	ToolFailureStreak,
} from "../src/provider.js";

function prompt(): PromptParams {
	return {
		sessionId: "s",
		prompt: "hi",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
	} as PromptParams;
}

const sse = (delta: Record<string, unknown>) =>
	`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`;

const toolCallTurn = (n: number) =>
	sse({
		tool_calls: [
			{
				index: 0,
				id: `c${n}`,
				function: {
					name: "read_file",
					arguments: JSON.stringify({ path: "a" }),
				},
			},
		],
	});

function provider(fetchImpl: (n: number) => Response | Promise<Response>) {
	let calls = 0;
	return {
		calls: () => calls,
		provider: new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "guards",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => fetchImpl(++calls),
			async () => undefined,
		),
	};
}

async function run(p: OpenAICompatibleProvider, toolResult: string) {
	const events: Array<Record<string, unknown>> = [];
	const results: string[] = [];
	const stream = p.complete(prompt(), new AbortController().signal);
	let reply: string | undefined;
	while (true) {
		const step = await stream.next(reply);
		reply = undefined;
		if (step.done) break;
		events.push(step.value as Record<string, unknown>);
		if (step.value.type === "tool_request") {
			reply = toolResult;
			results.push(toolResult);
		}
	}
	return { events, results };
}

describe("ToolFailureStreak", () => {
	it("does not count a command that exits non-zero", () => {
		const streak = new ToolFailureStreak();
		for (let i = 0; i < 30; i++)
			expect(
				streak.record("run", "Tool failed: npm exited with 1: ...", false),
			).toEqual({ note: "", stop: false });
	});

	it("warns at 5 failed calls in a row and stops at 12", () => {
		const streak = new ToolFailureStreak();
		const out = Array.from({ length: 12 }, () =>
			streak.record(
				"search_replace",
				"Tool failed: search text was not found",
				false,
			),
		);
		expect(out.slice(0, 4).every((r) => r.note === "" && !r.stop)).toBe(true);
		expect(out[4]?.note).toContain("5 tool calls in a row have failed");
		expect(out[11]?.stop).toBe(true);
		expect(out.slice(0, 11).some((r) => r.stop)).toBe(false);
	});

	it("starts again after a call that worked", () => {
		const streak = new ToolFailureStreak();
		for (let i = 0; i < 11; i++)
			streak.record("read_file", "Tool failed: no such file", false);
		expect(streak.record("read_file", "contents", false).stop).toBe(false);
		for (let i = 0; i < 11; i++)
			expect(
				streak.record("read_file", "Tool failed: no such file", false).stop,
			).toBe(false);
	});

	it("counts invalid arguments and calls the daemon flagged as failed", () => {
		const streak = new ToolFailureStreak();
		for (let i = 0; i < 4; i++)
			streak.record(
				"edit_file",
				"Invalid arguments for edit_file: path",
				false,
			);
		expect(streak.record("edit_file", "", true).note).toContain("5 tool calls");
	});
});

describe("a run that keeps failing", () => {
	it("ends after 12 failed calls in a row, with a notice", async () => {
		const { provider: p, calls } = provider((n) =>
			n <= 40
				? new Response(toolCallTurn(n), { status: 200 })
				: new Response(sse({ content: "done" })),
		);
		const { events, results } = await run(
			p,
			"Tool failed: path is outside the workspace",
		);
		expect(results).toHaveLength(12);
		expect(calls()).toBe(12);
		const notice = events.find(
			(e) =>
				e.type === "notice" &&
				String(e.message).includes("12 failed tool calls"),
		);
		expect(notice).toBeDefined();
		expect(events.at(-1)?.type).toBe("done");
	});

	it("keeps going when failures are interrupted by calls that work", async () => {
		let n = 0;
		const { provider: p } = provider((c) =>
			c <= 30
				? new Response(toolCallTurn(c), { status: 200 })
				: new Response(sse({ content: "finished" })),
		);
		const stream = p.complete(prompt(), new AbortController().signal);
		let reply: string | undefined;
		let seen = 0;
		while (true) {
			const step = await stream.next(reply);
			reply = undefined;
			if (step.done) break;
			if (step.value.type === "tool_request") {
				seen++;
				reply = ++n % 4 === 0 ? "ok" : "Tool failed: nope";
			}
		}
		expect(seen).toBe(30);
	});
});

describe("a streamed reply that stops arriving", () => {
	afterEach(() => {
		delete process.env.HITCHQUILL_STREAM_IDLE_TIMEOUT_MS;
	});

	const neverEnding = () =>
		new Response(new ReadableStream({ start() {} }), { status: 200 });

	it("is retried when nothing had arrived yet", async () => {
		process.env.HITCHQUILL_STREAM_IDLE_TIMEOUT_MS = "40";
		const { provider: p, calls } = provider((n) =>
			n === 1
				? neverEnding()
				: new Response(sse({ content: "hello" }), { status: 200 }),
		);
		const { events } = await run(p, "ok");
		expect(calls()).toBe(2);
		expect(
			events.some(
				(e) =>
					e.type === "notice" && String(e.message).includes("Retrying (1/2)"),
			),
		).toBe(true);
		expect(events.some((e) => e.type === "text")).toBe(true);
		expect(events.at(-1)?.type).toBe("done");
	});

	it("is reported as cut off when part of the reply had already arrived", async () => {
		process.env.HITCHQUILL_STREAM_IDLE_TIMEOUT_MS = "40";
		const encoder = new TextEncoder();
		const { provider: p } = provider(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								encoder.encode(
									`data: ${JSON.stringify({ choices: [{ delta: { content: "Let me" } }] })}\n\n`,
								),
							);
						},
					}),
					{ status: 200 },
				),
		);
		await expect(run(p, "ok")).rejects.toThrow(/reply was cut off/);
	});

	it("gives up after two retries", async () => {
		process.env.HITCHQUILL_STREAM_IDLE_TIMEOUT_MS = "30";
		const { provider: p, calls } = provider(() => neverEnding());
		await expect(run(p, "ok")).rejects.toThrow(/cut off/);
		expect(calls()).toBe(3);
	});
});
