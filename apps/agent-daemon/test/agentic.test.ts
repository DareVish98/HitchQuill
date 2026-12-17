import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptParams } from "@hitchquill/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	OpenAICompatibleProvider,
	type ProviderEvent,
	type ProviderRunHooks,
	refusedInMode,
	retryAfterDelayMs,
	toolsForPrompt,
} from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

// These tests check which tools the full catalog offers; the lean default is
// covered in lean-toolset.test.ts.
beforeAll(() => {
	process.env.HITCHQUILL_TOOLSET = "full";
});
afterAll(() => {
	delete process.env.HITCHQUILL_TOOLSET;
});

type Message = {
	id?: number;
	method?: string;
	result?: Record<string, unknown>;
	error?: { message?: string };
	params?: {
		sessionId?: string;
		runId?: string;
		event: Record<string, unknown> & { type: string };
	};
};

function sse(...events: unknown[]): Response {
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
	);
}

function toolCall(id: string, name: string, args: unknown) {
	return {
		choices: [
			{
				delta: {
					tool_calls: [
						{
							index: 0,
							id,
							function: { name, arguments: JSON.stringify(args) },
						},
					],
				},
			},
		],
	};
}

const profile = {
	kind: "openai-compatible" as const,
	id: "agentic",
	baseUrl: "https://api.example.com/v1/",
	defaultModel: "code-model",
	auth: { type: "none" as const },
};

function prompt(overrides: Partial<PromptParams> = {}): PromptParams {
	return {
		sessionId: "s",
		prompt: "hello",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		...overrides,
	} as PromptParams;
}

/** A provider whose turn is a script that can see the hooks. */
function scripted(
	script: (
		hooks: ProviderRunHooks | undefined,
		prompt: PromptParams,
	) => AsyncGenerator<ProviderEvent, void, string | undefined>,
) {
	return {
		complete(
			input: PromptParams,
			_signal: AbortSignal,
			hooks?: ProviderRunHooks,
		) {
			return script(hooks, input);
		},
	};
}

function harness(
	root: string,
	provider: ReturnType<typeof scripted> & Record<string, unknown>,
) {
	const messages: Message[] = [];
	const sessions = new SessionStore(
		join(root, ".hitchquill", "chat", "sessions.json"),
	);
	const server = new AgentServer(
		provider,
		(message) => messages.push(message as Message),
		sessions,
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	const events = (type: string) =>
		messages
			.filter(
				(message) =>
					message.method === "session/update" &&
					message.params?.event.type === type,
			)
			.map((message) => message.params?.event ?? { type });
	const response = (id: number) => messages.find((item) => item.id === id);
	let nextId = 100;
	const call = async (method: string, params: unknown) => {
		const id = nextId++;
		await server.receive({ jsonrpc: "2.0", id, method, params });
		await waitFor(() => Boolean(response(id)));
		const reply = response(id);
		if (reply?.error) throw new Error(reply.error.message);
		return reply?.result as Record<string, unknown>;
	};
	return { server, sessions, messages, events, call };
}

describe("provider agentic loop", () => {
	it("keeps one tool list across writable modes and only read-only tools in ask", () => {
		const names = (mode: string) =>
			toolsForPrompt(prompt({ mode })).map((tool) => tool.function.name);
		expect(names("Plan")).toContain("propose_plan");
		expect(names("Plan")).toContain("update_plan");
		// A plan never takes tools away: the agent can build a mock while it waits.
		expect(names("Plan")).toContain("write_file");
		expect(names("Plan")).toContain("create_canvas");
		expect(names("Ask")).not.toContain("propose_plan");
		expect(names("Ask")).toContain("read_file");
		expect(names("Agent")).toContain("write_file");
		// The tool list does not change with the mode (an approved plan would
		// otherwise rebuild the cached chat); propose_plan is refused instead.
		expect(names("Agent")).toEqual(names("Plan"));
		expect(refusedInMode("propose_plan", "Agent")).toContain("not available");
		expect(refusedInMode("propose_plan", "Plan")).toBeUndefined();
		expect(refusedInMode("write_file", "Agent")).toBeUndefined();
		expect(
			toolsForPrompt(prompt({ sessionId: "subagent:x", mode: "Agent" })).map(
				(tool) => tool.function.name,
			),
		).not.toContain("update_plan");
	});

	it("reads its sub-agents' results when it ends its turn, then carries on", async () => {
		const bodies: Array<{
			messages: Array<{ role: string; content: unknown }>;
		}> = [];
		const provider = new OpenAICompatibleProvider(
			profile,
			async (_url, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				return sse({
					choices: [
						{
							delta: {
								content:
									bodies.length === 1
										? "I'll post the reviews when they return."
										: "Posted both reviews.",
							},
						},
					],
				});
			},
			async () => {},
		);
		const results = [{ content: "Sub-agents finished: review A, review B" }];
		let asked = 0;
		const events: ProviderEvent[] = [];
		for await (const event of provider.complete(
			prompt({ mode: "Agent" }),
			new AbortController().signal,
			{
				awaitBackgroundResults: async () => {
					asked++;
					return results.splice(0);
				},
			},
		))
			events.push(event);
		expect(bodies).toHaveLength(2);
		expect(asked).toBe(2);
		const second = JSON.stringify(bodies[1]?.messages.slice(-2));
		expect(second).toContain("I'll post the reviews when they return.");
		expect(second).toContain("Sub-agents finished: review A, review B");
		expect(events.at(-1)?.type).toBe("done");
	});

	it("re-reads the mode each round and injects mid-turn steering", async () => {
		const bodies: Array<{
			tools: Array<{ function: { name: string } }>;
			messages: Array<{ role: string; content: unknown }>;
		}> = [];
		const provider = new OpenAICompatibleProvider(
			profile,
			async (_url, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				return bodies.length === 1
					? sse(toolCall("c1", "propose_plan", { plan: "1. Do it" }))
					: sse({ choices: [{ delta: { content: "done" } }] });
			},
			async () => {},
		);
		let mode = "Plan";
		const steering = [{ content: "also update the docs" }];
		const stream = provider.complete(
			prompt({ mode }),
			new AbortController().signal,
			{
				mode: () => mode,
				drainSteering: async () => steering.splice(0),
			},
		);
		const requests: ProviderEvent[] = [];
		let next = await stream.next();
		while (!next.done) {
			requests.push(next.value);
			if (next.value.type === "tool_request") {
				expect(next.value.request).toEqual({
					id: "c1",
					tool: "proposePlan",
					plan: "1. Do it",
				});
				mode = "Agent";
				next = await stream.next("approved");
				continue;
			}
			next = await stream.next();
		}
		const firstTools = bodies[0]?.tools.map((tool) => tool.function.name);
		const secondTools = bodies[1]?.tools.map((tool) => tool.function.name);
		expect(firstTools).toContain("propose_plan");
		expect(firstTools).toContain("write_file");
		// The mode's instructions are in the conversation, not the system
		// prompt, so approving the plan changes neither the system prompt nor
		// the tools: the cached chat is read, not rewritten.
		expect(String(bodies[0]?.messages[0]?.content)).not.toContain(
			"The user asked for a plan first",
		);
		expect(JSON.stringify(bodies[0]?.messages.at(-1))).toContain(
			"The user asked for a plan first",
		);
		expect(secondTools).toEqual(firstTools);
		expect(bodies[1]?.messages[0]).toEqual(bodies[0]?.messages[0]);
		// The switch is announced on the approved call's result.
		const approval = bodies[1]?.messages.find(
			(message) => message.role === "tool",
		);
		expect(String(approval?.content)).toMatch(
			/^approved\n\n<system-reminder>The mode changed/,
		);
		expect(String(approval?.content)).not.toContain(
			"The user asked for a plan first",
		);
		expect(bodies[1]?.messages.at(-1)).toEqual({
			role: "user",
			content: "also update the docs",
		});
		expect(String(bodies[0]?.messages[0]?.content)).toContain("update_plan");
	});

	it("maps update_plan and multi-question ask_user calls", async () => {
		let calls = 0;
		const provider = new OpenAICompatibleProvider(
			profile,
			async () => {
				calls++;
				if (calls === 1)
					return sse(
						toolCall("p", "update_plan", {
							items: [
								{ id: "1", text: "Read", status: "completed" },
								{ id: "2", text: "Edit", status: "in_progress" },
							],
						}),
					);
				if (calls === 2)
					return sse(
						toolCall("q", "ask_user", {
							questions: [
								{
									id: "db",
									question: "Which database?",
									header: "Database",
									options: [{ label: "Postgres" }, { label: "SQLite" }],
									recommended: "SQLite",
								},
								{
									id: "tests",
									question: "Add tests?",
									options: [{ label: "Yes" }, { label: "No" }],
									multi_select: true,
								},
							],
						}),
					);
				return sse({ choices: [{ delta: { content: "ok" } }] });
			},
			async () => {},
		);
		const stream = provider.complete(prompt(), new AbortController().signal);
		const requests: unknown[] = [];
		let next = await stream.next();
		while (!next.done) {
			if (next.value.type === "tool_request") {
				requests.push(next.value.request);
				next = await stream.next("ok");
				continue;
			}
			next = await stream.next();
		}
		expect(requests[0]).toEqual({
			id: "p",
			tool: "updatePlan",
			items: [
				{ id: "1", text: "Read", status: "completed" },
				{ id: "2", text: "Edit", status: "in_progress" },
			],
		});
		expect(requests[1]).toMatchObject({
			id: "q",
			tool: "askUser",
			question: "Which database?",
			options: ["Postgres", "SQLite"],
			recommendedOption: "SQLite",
			questions: [
				{ id: "db", header: "Database", recommended: "SQLite" },
				{ id: "tests", multiSelect: true },
			],
		});
	});

	it("honours Retry-After and reports rate limiting", async () => {
		const waits: number[] = [];
		let calls = 0;
		const provider = new OpenAICompatibleProvider(
			profile,
			async () => {
				calls++;
				return calls === 1
					? new Response("slow down", {
							status: 429,
							headers: { "retry-after": "3" },
						})
					: sse({ choices: [{ delta: { content: "ok" } }] });
			},
			async (ms) => {
				waits.push(ms);
			},
		);
		const notices = [];
		for await (const event of provider.complete(
			prompt(),
			new AbortController().signal,
		))
			if (event.type === "notice") notices.push(event);
		expect(waits).toEqual([3_000]);
		expect(notices[0]).toMatchObject({
			kind: "provider_retry",
			reason: "rate_limited",
			retryAfterMs: 3_000,
			attempt: 1,
			maxAttempts: 5,
			status: 429,
		});
		const headers = (values: Record<string, string>) => new Headers(values);
		expect(retryAfterDelayMs(headers({ "retry-after-ms": "250" }))).toBe(250);
		expect(
			retryAfterDelayMs(
				headers({ "retry-after": new Date(10_000).toUTCString() }),
				4_000,
			),
		).toBe(6_000);
		expect(retryAfterDelayMs(headers({ "retry-after": "9999" }))).toBe(120_000);
		expect(retryAfterDelayMs(headers({}))).toBeUndefined();
	});
});

describe("server agentic loop", () => {
	it("publishes update_plan as a plan event and persists it on the run", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-plan-tool-"));
		const results: string[] = [];
		const { events, sessions, call } = harness(
			root,
			scripted(async function* () {
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: "plan-1",
							tool: "updatePlan",
							items: [
								{ id: "a", text: "Inspect", status: "completed" },
								{ id: "b", text: "Fix", status: "in_progress" },
							],
							explanation: "started",
						},
						reason: "plan",
					}) ?? "",
				);
				yield { type: "done" };
			}),
		);
		await call("session/prompt", { sessionId: "s", runId: "r", prompt: "go" });
		await waitFor(() => events("done").length > 0);
		expect(events("plan")[0]).toMatchObject({
			sessionId: "s",
			runId: "r",
			items: [
				{ id: "a", status: "completed" },
				{ id: "b", status: "in_progress" },
			],
			explanation: "started",
		});
		expect(events("approval_request")).toEqual([]);
		expect(results[0]).toBe("Plan updated: 1 of 2 completed. In progress: Fix");
		const run = (await sessions.get("s"))?.runs.find((item) => item.id === "r");
		expect(run?.plan?.items).toHaveLength(2);
		// The model does not tick the list off at the end; a finished run does.
		expect(run?.plan?.items.map((item) => item.status)).toEqual([
			"completed",
			"completed",
		]);
		expect(
			events("plan")
				.at(-1)
				?.items.map((item: { status: string }) => item.status),
		).toEqual(["completed", "completed"]);
	});

	it("never holds a plan run to read-only tools, and continues the same run in agent mode on approval", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-plan-mode-"));
		const results: string[] = [];
		const modes: Array<string | undefined> = [];
		const { events, sessions, call } = harness(
			root,
			scripted(async function* (hooks) {
				modes.push(hooks?.mode?.());
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: "w1",
							tool: "writeFile",
							path: "a.txt",
							content: "x",
						},
						reason: "write",
					}) ?? "",
				);
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: "r1",
							tool: "run",
							command: "rm",
							args: ["-rf", "x"],
						},
						reason: "rm",
					}) ?? "",
				);
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: "plan",
							tool: "proposePlan",
							plan: "1. Write a.txt",
						},
						reason: "propose",
					}) ?? "",
				);
				modes.push(hooks?.mode?.());
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: "w2",
							tool: "writeFile",
							path: "a.txt",
							content: "implemented",
						},
						reason: "write",
					}) ?? "",
				);
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "p",
			runId: "run",
			prompt: "plan it",
			mode: "Plan",
			permissionMode: "unrestricted",
		});
		await waitFor(() => events("plan_proposal").length > 0);
		expect(results[0]).not.toContain("read-only");
		expect(results[1]).not.toContain("read-only");
		expect(events("plan_proposal")[0]).toMatchObject({
			sessionId: "p",
			runId: "run",
			requestId: "plan",
			plan: "1. Write a.txt",
		});
		expect(
			(await sessions.get("p"))?.runs.find((run) => run.id === "run")?.status,
		).toBe("waiting_input");
		await expect(
			call("plan/decide", {
				sessionId: "other",
				requestId: "plan",
				decision: "approve",
			}),
		).rejects.toThrow("not pending");
		expect(
			await call("plan/decide", {
				sessionId: "p",
				requestId: "plan",
				decision: "approve",
				plan: "1. Write a.txt with 'implemented'",
				feedback: "keep it small",
			}),
		).toEqual({ accepted: true, runId: "run" });
		await waitFor(() => events("done").length > 0);
		expect(events("plan_decision")[0]).toMatchObject({
			requestId: "plan",
			decision: "approve",
		});
		expect(results[2]).toContain("approved the plan with edits");
		expect(results[2]).toContain("keep it small");
		expect(results[2]).toContain("1. Write a.txt with 'implemented'");
		expect(modes).toEqual(["plan", "agent"]);
		expect(await readFile(join(root, "a.txt"), "utf8")).toBe("implemented");
		expect((await sessions.get("p"))?.activeMode).toBe("auto");
	});

	it("keeps planning on reject", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-plan-reject-"));
		const results: string[] = [];
		const { events, call } = harness(
			root,
			scripted(async function* (hooks, input) {
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: `plan-${input.runId}`,
							tool: "proposePlan",
							plan: "x",
						},
						reason: "propose",
					}) ?? "",
				);
				results.push(hooks?.mode?.() ?? "");
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "q",
			runId: "one",
			prompt: "plan",
			mode: "Plan",
		});
		await waitFor(() => events("plan_proposal").length > 0);
		await call("plan/decide", {
			sessionId: "q",
			requestId: "plan-one",
			decision: "reject",
			feedback: "cover rollback",
		});
		await waitFor(() => events("done").length > 0);
		expect(results[0]).toContain("You keep every tool");
		expect(results[0]).toContain("do not carry out the plan's own changes");
		expect(results[0]).toContain("cover rollback");
		expect(results[1]).toBe("plan");
	});

	it("revises a plan by edits, against the plan as it stands", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-plan-edits-"));
		const results: string[] = [];
		const { events, call } = harness(
			root,
			scripted(async function* () {
				const send = (id: string, fields: Record<string, unknown>) => ({
					type: "tool_request" as const,
					request: { id, tool: "proposePlan" as const, ...fields },
					reason: "propose",
				});
				results.push(
					(yield send("p1", { plan: "1. Add flag\n2. Wire flag" })) ?? "",
				);
				// A missing text changes nothing and says so; the plan is not shown.
				results.push(
					(yield send("p2", {
						edits: [{ oldText: "nope", newText: "x" }],
					})) ?? "",
				);
				results.push(
					(yield send("p3", {
						edits: [
							{ oldText: "2. Wire flag", newText: "2. Wire flag\n3. Test" },
						],
					})) ?? "",
				);
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "e",
			runId: "one",
			prompt: "plan",
			mode: "Plan",
		});
		await waitFor(() => events("plan_proposal").length === 1);
		await call("plan/decide", {
			sessionId: "e",
			requestId: "p1",
			decision: "reject",
			feedback: "add a test step",
		});
		await waitFor(() => events("plan_proposal").length === 2);
		expect(results[0]).toContain("The plan as it stands");
		expect(results[0]).toContain("1. Add flag\n2. Wire flag");
		expect(results[1]).toContain("The plan was not changed");
		expect(events("plan_proposal")[1]).toMatchObject({
			requestId: "p3",
			plan: "1. Add flag\n2. Wire flag\n3. Test",
		});
	});

	it("hands a message sent while a plan waits to the agent, with its images, and never approves", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-plan-reply-"));
		const results: string[] = [];
		const reply = `also, what does this screenshot show? ${"x".repeat(12_000)} FINAL_INSTRUCTION`;
		let delivered: Awaited<
			ReturnType<NonNullable<ProviderRunHooks["drainSteering"]>>
		> = [];
		const { events, call, sessions } = harness(
			root,
			scripted(async function* (hooks, input) {
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: `plan-${input.runId}`,
							tool: "proposePlan",
							plan: "x",
						},
						reason: "propose",
					}) ?? "",
				);
				results.push(hooks?.mode?.() ?? "");
				delivered = (await hooks?.drainSteering?.()) ?? [];
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "r",
			runId: "one",
			prompt: "plan",
			mode: "Plan",
		});
		await waitFor(() => events("plan_proposal").length > 0);
		// Nothing to say: a reply needs text or an image.
		await expect(
			call("plan/decide", {
				sessionId: "r",
				requestId: "plan-one",
				decision: "reply",
			}),
		).rejects.toThrow();
		await call("plan/decide", {
			sessionId: "r",
			requestId: "plan-one",
			decision: "reply",
			feedback: reply,
			messageId: "reply-1",
			images: [
				{
					id: "img-1",
					mimeType: "image/png",
					dataBase64: "aGVsbG8=",
					name: "shot.png",
				},
			],
		});
		await waitFor(() => events("done").length > 0);
		expect(events("plan_decision")[0]).toMatchObject({
			requestId: "plan-one",
			decision: "reply",
		});
		// The agent is told to judge the message, and that plan mode never limits it.
		expect(results[0]).toContain("instead of deciding");
		expect(results[0]).toContain("nothing has been approved");
		// The full reply is a user message, outside compacted tool output.
		expect(results[0]).not.toContain(reply);
		expect(delivered).toHaveLength(1);
		expect(delivered[0].content).toBe(reply);
		expect(delivered[0].images).toHaveLength(1);
		expect(results[0]).toContain("1 attached image");
		expect(results[0]).toContain("Never tell the user you cannot do something");
		// Still planning: a reply is not an approval.
		expect(results[1]).toBe("plan");
		// It is stored as an ordinary user message, with its image.
		const messages = ((await sessions.get("r"))?.messages ?? []).filter(
			(message) =>
				message.role === "user" && message.content.includes("screenshot"),
		);
		expect(messages).toHaveLength(1);
		expect(messages[0].content).toBe(reply);
		expect(messages[0].images).toHaveLength(1);
	});

	it("lets a run proposed in the default mode act on a plan reply", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-plan-reply-auto-"));
		const modes: string[] = [];
		const { events, call } = harness(
			root,
			scripted(async function* (hooks, input) {
				yield {
					type: "tool_request",
					request: {
						id: `plan-${input.runId}`,
						tool: "proposePlan",
						plan: "x",
					},
					reason: "propose",
				};
				modes.push(hooks?.mode?.() ?? "");
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "ra",
			runId: "one",
			prompt: "go",
		});
		await waitFor(() => events("plan_proposal").length > 0);
		await call("plan/decide", {
			sessionId: "ra",
			requestId: "plan-one",
			decision: "reply",
			feedback: "show me mocks first",
		});
		await waitFor(() => events("done").length > 0);
		// Not an explicit /plan run: the reply must not leave it read-only.
		expect(modes[0]).toBe("auto");
	});

	it("delivers next_step steering at the next tool boundary of the same run", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-mid-turn-"));
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const drained: string[] = [];
		const prompts: string[] = [];
		const { events, sessions, call } = harness(
			root,
			scripted(async function* (hooks, input) {
				prompts.push(input.prompt);
				await gate;
				yield {
					type: "tool_request",
					request: { id: "ls", tool: "listDir", path: "." },
					reason: "look",
				};
				for (const item of (await hooks?.drainSteering?.()) ?? [])
					drained.push(item.content);
				yield { type: "text", text: "done" };
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "m",
			runId: "r1",
			prompt: "work",
		});
		const queued = await call("session/prompt", {
			sessionId: "m",
			runId: "r2",
			clientMessageId: "steer-1",
			prompt: "also check README",
			delivery: "next_step",
		});
		expect(queued.queued).toBe(true);
		release();
		await waitFor(() => events("done").length > 0);
		expect(
			drained.filter((item) => !item.startsWith("[HitchQuill note")),
		).toEqual(["also check README"]);
		// And the agent is asked to say, in a line, what it changes because of it.
		expect(
			drained.filter((item) =>
				item.includes("say in one short sentence what you will do differently"),
			),
		).toHaveLength(1);
		expect(events("steering_delivered")[0]).toMatchObject({
			sessionId: "m",
			runId: "r1",
			steeringId: "steer-1",
		});
		const session = await sessions.get("m");
		expect(session?.steeringQueue).toEqual([]);
		expect(session?.runs.map((run) => run.id)).toEqual(["r1"]);
		expect(
			session?.messages.find((message) => message.id === "steer-1"),
		).toMatchObject({ role: "user", runId: "r1" });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(prompts).toEqual(["work"]);
	});

	it("interrupting stops the step a run is in, and the run reads the note", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-interrupt-"));
		const results: string[] = [];
		const drained: string[] = [];
		const { events, sessions, call } = harness(
			root,
			scripted(async function* (hooks) {
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: "slow",
							tool: "run",
							command: "sleep",
							args: ["30"],
						},
						reason: "wait",
					}) ?? "",
				);
				for (const item of (await hooks?.drainSteering?.()) ?? [])
					drained.push(item.content);
				yield { type: "text", text: "switched" };
				yield { type: "done" };
			}),
		);
		const started = Date.now();
		await call("session/prompt", {
			sessionId: "i",
			runId: "r1",
			prompt: "work",
			permissionMode: "unrestricted",
		});
		await waitFor(() => events("tool_request").length > 0);
		await call("session/prompt", {
			sessionId: "i",
			runId: "r2",
			clientMessageId: "note-1",
			prompt: "skip that, just run the unit tests",
			delivery: "next_step",
		});
		// Give the command a moment to really start before stopping it.
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(
			await call("session/steering/interrupt", { sessionId: "i" }),
		).toEqual({
			interrupted: true,
		});
		await waitFor(() => events("done").length > 0);
		// The 30 second command did not run to the end.
		expect(Date.now() - started).toBeLessThan(15_000);
		// The model was told the step was stopped for a message, and then read it.
		expect(results[0]).toContain("the user interrupted this step");
		expect(
			drained.filter((item) => !item.startsWith("[HitchQuill note")),
		).toEqual(["skip that, just run the unit tests"]);
		// The run finished normally: it was not cancelled.
		const run = (await sessions.get("i"))?.runs.find(
			(item) => item.id === "r1",
		);
		expect(run?.status).toBe("completed");
		// With no step running there is nothing to stop.
		expect(
			await call("session/steering/interrupt", { sessionId: "i" }),
		).toEqual({
			interrupted: false,
		});
	});

	it("a note waiting on a step that never ends stops that step by itself", async () => {
		// Live: a command hung for minutes and the note saying why it looked stuck
		// waited for it, so the run never read it.
		process.env.HITCHQUILL_STEER_PATIENCE_MS = "300";
		try {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-steer-patience-"));
			const results: string[] = [];
			const drained: string[] = [];
			const { events, sessions, call } = harness(
				root,
				scripted(async function* (hooks) {
					results.push(
						(yield {
							type: "tool_request",
							request: {
								id: "slow",
								tool: "run",
								command: "sleep",
								args: ["30"],
							},
							reason: "wait",
						}) ?? "",
					);
					for (const item of (await hooks?.drainSteering?.()) ?? [])
						drained.push(item.content);
					yield { type: "text", text: "read it" };
					yield { type: "done" };
				}),
			);
			const started = Date.now();
			await call("session/prompt", {
				sessionId: "p",
				runId: "r1",
				prompt: "work",
				permissionMode: "unrestricted",
			});
			await waitFor(() => events("tool_request").length > 0);
			await call("session/prompt", {
				sessionId: "p",
				runId: "r2",
				clientMessageId: "note-1",
				prompt: "why is this stuck?",
				delivery: "next_step",
			});
			// Nobody presses Interrupt: the daemon does it after the grace period.
			await waitFor(() => events("done").length > 0);
			expect(Date.now() - started).toBeLessThan(15_000);
			expect(results[0]).toContain("the user interrupted this step");
			expect(
				drained.filter((item) => !item.startsWith("[HitchQuill note")),
			).toEqual(["why is this stuck?"]);
			const run = (await sessions.get("p"))?.runs.find(
				(item) => item.id === "r1",
			);
			expect(run?.status).toBe("completed");
		} finally {
			delete process.env.HITCHQUILL_STEER_PATIENCE_MS;
		}
	});

	it("list_dir also shows one level inside small subdirectories", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-list-dir-"));
		await mkdir(join(root, "src"));
		await mkdir(join(root, "node_modules"));
		await writeFile(join(root, "src", "a.ts"), "export {};\n");
		await writeFile(join(root, "src", "b.ts"), "export {};\n");
		await writeFile(join(root, "README.md"), "hi\n");
		const results: string[] = [];
		const { events, call } = harness(
			root,
			scripted(async function* () {
				results.push(
					(yield {
						type: "tool_request",
						request: { id: "ls", tool: "listDir", path: "." },
						reason: "look",
					}) as string,
				);
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "ld",
			runId: "r1",
			prompt: "go",
		});
		await waitFor(() => events("done").length > 0);
		const listing = JSON.parse(results[0] ?? "{}") as {
			entries: Array<{ name: string; children?: Array<{ name: string }> }>;
		};
		expect(listing.entries.map((entry) => entry.name)).toEqual([
			"README.md",
			"src",
		]);
		expect(
			listing.entries
				.find((entry) => entry.name === "src")
				?.children?.map((child) => child.name),
		).toEqual(["a.ts", "b.ts"]);
	});

	it("passes the deny reason to the model and offers scoped grant options", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-deny-reason-"));
		const results: string[] = [];
		const { events, call } = harness(
			root,
			scripted(async function* () {
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: "push",
							tool: "run",
							command: "git",
							args: ["push", "origin", "feature"],
						},
						reason: "push",
					}) ?? "",
				);
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "d",
			runId: "r",
			prompt: "ship",
		});
		await waitFor(() => events("approval_request").length > 0);
		expect(events("approval_request")[0]?.grantOptions).toEqual([
			{
				label: "Always allow `git push origin feature`",
				commandPattern: "git push origin feature",
			},
			{ label: "Always allow `git push …`", commandPattern: "git push *" },
		]);
		expect(
			(
				(await call("approval/list", {})).items as Array<{
					grantOptions?: unknown;
				}>
			)[0]?.grantOptions,
		).toHaveLength(2);
		await call("approval/decide", {
			sessionId: "d",
			runId: "r",
			requestId: "push",
			decision: "deny",
			reason: "open a merge request instead",
		});
		await waitFor(() => events("done").length > 0);
		expect(results[0]).toBe(
			"User denied this action: open a merge request instead",
		);
		expect(events("approval")[0]).toMatchObject({
			decision: "denied",
			reason: "open a merge request instead",
		});
	});

	it("asks several questions at once and returns per-question answers", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-questions-"));
		const results: string[] = [];
		const { events, sessions, call } = harness(
			root,
			scripted(async function* () {
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: "ask",
							tool: "askUser",
							question: "Which database?",
							options: ["Postgres", "SQLite"],
							recommendedOption: "SQLite",
							questions: [
								{
									id: "db",
									question: "Which database?",
									header: "Database",
									options: [{ label: "Postgres" }, { label: "SQLite" }],
									recommended: "SQLite",
								},
								{
									id: "extras",
									question: "Which extras?",
									options: [{ label: "Docs" }, { label: "Tests" }],
									multiSelect: true,
								},
							],
						},
						reason: "ask",
					}) ?? "",
				);
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "c",
			runId: "r",
			prompt: "build",
		});
		await waitFor(() => events("clarification_request").length > 0);
		expect(events("clarification_request")[0]?.questions).toHaveLength(2);
		expect(
			(await sessions.get("c"))?.runs.find((run) => run.id === "r")?.status,
		).toBe("waiting_input");
		await call("clarification/answer", {
			sessionId: "c",
			runId: "r",
			requestId: "ask",
			answers: { db: "Postgres", extras: ["Docs", "Tests"] },
		});
		await waitFor(() => events("done").length > 0);
		expect(results[0]).toBe(
			"Database\n→ Postgres\n\nWhich extras?\n→ Docs, Tests",
		);
		expect(events("clarification_answer")[0]).toMatchObject({
			answers: { db: "Postgres", extras: ["Docs", "Tests"] },
		});
	});

	it("rewinds a chat in place and restores the code its dropped turns changed", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-rewind-server-"));
		await writeFile(join(root, "a.txt"), "original");
		const { events, sessions, call } = harness(
			root,
			scripted(async function* (_hooks, input) {
				if (input.prompt === "edit")
					yield {
						type: "tool_request",
						request: {
							id: "edit",
							tool: "writeFile",
							path: "a.txt",
							content: "changed",
						},
						reason: "edit",
					};
				yield { type: "text", text: `reply to ${input.prompt}` };
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "w",
			runId: "one",
			clientMessageId: "m1",
			prompt: "hello",
		});
		await waitFor(() => events("done").length > 0);
		await call("session/prompt", {
			sessionId: "w",
			runId: "two",
			clientMessageId: "m2",
			prompt: "edit",
			permissionMode: "unrestricted",
		});
		await waitFor(() => events("done").length > 1);
		expect(await readFile(join(root, "a.txt"), "utf8")).toBe("changed");
		const checkpoint = events("checkpoint")[0]?.checkpoint as { id: string };
		expect(
			await call("checkpoint/restore", {
				checkpointId: checkpoint.id,
				paths: ["a.txt"],
			}),
		).toMatchObject({ paths: ["a.txt"] });
		await writeFile(join(root, "a.txt"), "changed");
		const result = await call("session/rewind", {
			sessionId: "w",
			toMessageId: "m2",
			restoreCode: true,
		});
		expect(result).toMatchObject({
			sessionId: "w",
			restoredFiles: ["a.txt"],
		});
		expect(result.removedMessages).toBeGreaterThanOrEqual(3);
		expect(await readFile(join(root, "a.txt"), "utf8")).toBe("original");
		const session = await sessions.get("w");
		expect(session?.messages.map((message) => message.content)).toEqual([
			"hello",
			"reply to hello",
		]);
		expect(session?.runs.map((run) => run.id)).toEqual(["one"]);
		expect(session?.rewinds).toHaveLength(1);
	});

	it("compacts on request and drafts commit messages and reviews from the diff", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-commit-review-"));
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: root, stdio: "pipe" });
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "T");
		await writeFile(join(root, ".gitignore"), ".hitchquill/\n");
		await writeFile(join(root, "app.ts"), "export const a = 1;\n");
		git("add", ".");
		git("commit", "-q", "-m", "init");
		await writeFile(
			join(root, "app.ts"),
			"export const a = 1;\nexport const b = a / 0;\n",
		);
		const purposes: string[] = [];
		const { events, call } = harness(root, {
			...scripted(async function* (_hooks, input) {
				yield { type: "text", text: `${input.prompt} ${"z".repeat(800)}` };
				yield { type: "done" };
			}),
			async generateText(input: { purpose: string; prompt: string }) {
				purposes.push(input.purpose);
				expect(input.prompt).toContain("+export const b = a / 0;");
				return input.purpose === "review"
					? '{"summary":"One bug.","findings":[{"path":"app.ts","line":2,"severity":"high","title":"Division by zero","body":"b is Infinity"},{"path":"app.ts","line":1,"severity":"low","title":"Unchanged line","body":"x"}]}'
					: '{"subject":"Add b constant","body":"Defines b."}';
			},
		});
		for (let index = 0; index < 4; index++) {
			await call("session/prompt", {
				sessionId: "g",
				runId: `r${index}`,
				prompt: `turn ${index}`,
			});
			await waitFor(() => events("done").length > index);
		}
		const compacted = await call("session/compact", { sessionId: "g" });
		expect(compacted.compactionId).toEqual(expect.any(String));
		expect(Number(compacted.afterTokens)).toBeLessThan(
			Number(compacted.beforeTokens),
		);
		expect(events("notice").some((event) => event.kind === "compacted")).toBe(
			true,
		);
		expect(await call("git/commit/suggest", { sessionId: "g" })).toEqual({
			subject: "Add b constant",
			body: "Defines b.",
			source: "model",
			files: ["app.ts"],
		});
		const review = await call("review/run", {
			sessionId: "g",
			scope: "working-tree",
		});
		expect(review).toMatchObject({
			scope: "working-tree",
			files: ["app.ts"],
			summary: "One bug.",
			source: "model",
		});
		expect(review.findings).toEqual([
			expect.objectContaining({
				path: "app.ts",
				line: 2,
				severity: "high",
				title: "Division by zero",
			}),
		]);
		expect(purposes).toEqual(["commit-message", "review"]);
	});

	it("falls back to a heuristic commit message without a model", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-commit-heuristic-"));
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: root, stdio: "pipe" });
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "T");
		await writeFile(join(root, ".gitignore"), ".hitchquill/\n");
		git("add", ".gitignore");
		git("commit", "-q", "-m", "init");
		await writeFile(join(root, "new.ts"), "x\n");
		const { call } = harness(
			root,
			scripted(async function* () {
				yield { type: "done" };
			}),
		);
		await expect(
			call("git/commit/suggest", { sessionId: "h", runId: "none" }),
		).rejects.toThrow("no uncommitted changes");
		expect(await call("git/commit/suggest", { sessionId: "h" })).toEqual({
			subject: "Add new.ts",
			body: "- Add new.ts",
			source: "heuristic",
			files: ["new.ts"],
		});
	});
});
