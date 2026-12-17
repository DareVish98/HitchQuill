import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptParams } from "@hitchquill/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type ProviderEvent,
	type ProviderRunHooks,
	systemPrompt,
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

type Script = (
	hooks: ProviderRunHooks | undefined,
	input: PromptParams,
) => AsyncGenerator<ProviderEvent, void, string | undefined>;

/** Deterministic fake provider: a scripted tool loop plus a canned router. */
function fakeProvider(script: Script, router?: (prompt: string) => string) {
	const routerPrompts: string[] = [];
	return {
		routerPrompts,
		complete(
			input: PromptParams,
			_signal: AbortSignal,
			hooks?: ProviderRunHooks,
		) {
			return script(hooks, input);
		},
		...(router
			? {
					async generateText(input: { purpose: string; prompt: string }) {
						expect(input.purpose).toBe("followup-router");
						routerPrompts.push(input.prompt);
						return router(input.prompt);
					},
				}
			: {}),
	};
}

function harness(root: string, provider: ReturnType<typeof fakeProvider>) {
	const messages: Message[] = [];
	const sessions = new SessionStore(
		join(root, ".hitchquill", "chat", "sessions.json"),
	);
	const server = new AgentServer(
		provider,
		(message) => messages.push(message as Message),
		sessions,
		{
			workspaceRoot: root,
			harnesses: { defaultHarnessId: "native" },
			// Durable sub-agent tasks are only persisted encrypted.
			sessionStore: { encryptionKey: "followup-routing-test-key" },
		},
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

function gate() {
	let release: () => void = () => undefined;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

async function gitRoot(prefix: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "T");
	await writeFile(join(root, ".gitignore"), ".hitchquill/\n");
	await writeFile(join(root, "a.txt"), "original\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	return root;
}

describe("inferred intent instead of modes", () => {
	it("offers edits and propose_plan by default and teaches the agent to infer intent", () => {
		const names = (mode?: string) =>
			toolsForPrompt(prompt({ mode })).map((tool) => tool.function.name);
		for (const mode of [undefined, "auto"]) {
			expect(names(mode)).toContain("write_file");
			expect(names(mode)).toContain("propose_plan");
		}
		expect(names("plan")).toContain("propose_plan");
		expect(names("plan")).toContain("write_file");
		// Internal read-only mode (side answers, compaction) never plans.
		expect(names("ask")).not.toContain("propose_plan");
		expect(names("ask")).not.toContain("write_file");
		// The tool list stays the same after a plan is approved (so the cached
		// chat is kept); the mode refuses the call instead.
		expect(names("agent")).toContain("propose_plan");
		expect(systemPrompt("auto")).toContain("Infer what the user wants");
		expect(systemPrompt("auto")).toContain("call propose_plan");
		expect(systemPrompt("auto")).toContain("root cause");
		// Looking at a plan ends in the plan card (saved as markdown), not in a chat
		// message that asks what to do next.
		expect(systemPrompt("auto")).toContain(
			"look at, review, check or refine a plan",
		);
		expect(systemPrompt("auto")).toContain(
			"do not end a plan review with prose and a question",
		);
		const proposePlan = toolsForPrompt(prompt({ mode: "auto" })).find(
			(tool) => tool.function.name === "propose_plan",
		);
		expect(proposePlan?.function.description).toContain(
			"asked you to look at, review or refine one",
		);
		expect(systemPrompt("agent")).not.toContain("propose_plan");
		expect(systemPrompt("plan")).toContain("The user asked for a plan first");
	});

	it("maps stored Ask/Agent/Debug modes to the inferred default and keeps the /plan hint", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-legacy-modes-"));
		const seen: Array<{ prompt: string; mode?: string; tools: string[] }> = [];
		const { events, sessions, call } = harness(
			root,
			fakeProvider(async function* (hooks, input) {
				const mode = hooks?.mode?.();
				seen.push({
					prompt: input.prompt,
					mode,
					tools: toolsForPrompt(input, mode).map((tool) => tool.function.name),
				});
				yield { type: "done" };
			}),
		);
		const modes = ["Ask", "Debug", "Agent", undefined, "Plan"];
		for (const [index, mode] of modes.entries()) {
			await call("session/prompt", {
				sessionId: "legacy",
				runId: `r${index}`,
				prompt: `turn ${index}`,
				...(mode ? { mode } : {}),
			});
			await waitFor(() => events("done").length > index);
		}
		expect(seen.map((item) => item.mode)).toEqual([
			"auto",
			"auto",
			"auto",
			"auto",
			"plan",
		]);
		for (const item of seen.slice(0, 4)) {
			expect(item.tools).toContain("write_file");
			expect(item.tools).toContain("propose_plan");
		}
		expect(seen[4]?.tools).toContain("write_file");
		const session = await sessions.get("legacy");
		expect(session?.activeMode).toBe("plan");
	});

	it("never gates edits while a default-mode plan proposal is pending or rejected", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-auto-plan-"));
		const results: string[] = [];
		const modes: Array<string | undefined> = [];
		const { events, call } = harness(
			root,
			fakeProvider(async function* (hooks) {
				modes.push(hooks?.mode?.());
				results.push(
					(yield {
						type: "tool_request",
						request: { id: "p1", tool: "proposePlan", plan: "1. Rewrite" },
						reason: "large change",
					}) ?? "",
				);
				modes.push(hooks?.mode?.());
				results.push(
					(yield {
						type: "tool_request",
						request: {
							id: "w1",
							tool: "writeFile",
							path: "a.txt",
							content: "too early",
						},
						reason: "write",
					}) ?? "",
				);
				results.push(
					(yield {
						type: "tool_request",
						request: { id: "p2", tool: "proposePlan", plan: "1. Rewrite v2" },
						reason: "revised",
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
							content: "approved",
						},
						reason: "write",
					}) ?? "",
				);
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId: "gate",
			runId: "run",
			prompt: "rewrite the storage layer",
			permissionMode: "unrestricted",
		});
		await waitFor(() => events("plan_proposal").length > 0);
		await call("plan/decide", {
			sessionId: "gate",
			requestId: "p1",
			decision: "reject",
			feedback: "smaller steps",
		});
		await waitFor(() => events("plan_proposal").length > 1);
		expect(results[1]).not.toContain("read-only");
		expect(results[1]).toContain("a.txt");
		await call("plan/decide", {
			sessionId: "gate",
			requestId: "p2",
			decision: "approve",
		});
		await waitFor(() => events("done").length > 0);
		expect(modes).toEqual(["auto", "auto", "agent"]);
		expect(results[0]).toContain("You keep every tool");
		expect(results[2]).toContain("approved the plan");
		expect(results[3]).not.toContain("read-only");
	});
});

describe("follow-up routing while a run is active", () => {
	function mainRun(
		hold: Promise<void>,
		drained: string[],
		subagent: (input: PromptParams) => string = () => "sub-agent done",
	): Script {
		return async function* (hooks, input) {
			if (input.sessionId.startsWith("subagent:")) {
				yield { type: "text", text: subagent(input) };
				yield { type: "done" };
				return;
			}
			await hold;
			yield {
				type: "tool_request",
				request: { id: `ls-${input.runId}`, tool: "listDir", path: "." },
				reason: "look",
			};
			for (const item of (await hooks?.drainSteering?.()) ?? [])
				drained.push(item.content);
			yield { type: "text", text: "main done" };
			yield { type: "done" };
		};
	}

	it("steers at the next step when the router says steer", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-route-steer-"));
		const hold = gate();
		const drained: string[] = [];
		const provider = fakeProvider(
			mainRun(hold.promise, drained),
			() => '{"route":"steer","reason":"Changes the current work","files":[]}',
		);
		const { events, sessions, call } = harness(root, provider);
		await call("session/prompt", {
			sessionId: "st",
			runId: "r1",
			prompt: "refactor",
		});
		const routed = await call("session/prompt", {
			sessionId: "st",
			runId: "r2",
			clientMessageId: "f1",
			prompt: "use tabs, not spaces",
			delivery: "auto",
		});
		expect(routed).toMatchObject({ queued: true, route: "steer" });
		expect(events("followup_routed")[0]).toMatchObject({
			sessionId: "st",
			runId: "r1",
			messageId: "f1",
			route: "steer",
			reason: "Changes the current work",
		});
		expect(provider.routerPrompts[0]).toContain("Current request:\nrefactor");
		expect(provider.routerPrompts[0]).toContain("use tabs, not spaces");
		hold.release();
		await waitFor(() => events("done").length > 0);
		expect(
			drained.filter((item) => !item.startsWith("[HitchQuill note")),
		).toEqual(["use tabs, not spaces"]);
		// The route survives on the delivered message for history replay.
		expect(
			(await sessions.get("st"))?.messages.find((item) => item.id === "f1")
				?.metadata,
		).toMatchObject({
			steeredMidTurn: true,
			followUpRoute: "steer",
			followUpReason: "Changes the current work",
		});
	});

	it("falls back to steering on malformed router output", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-route-bad-"));
		const hold = gate();
		const drained: string[] = [];
		const { events, call } = harness(
			root,
			fakeProvider(mainRun(hold.promise, drained), () => "sure! route it"),
		);
		await call("session/prompt", {
			sessionId: "bad",
			runId: "r1",
			prompt: "work",
		});
		const routed = await call("session/prompt", {
			sessionId: "bad",
			runId: "r2",
			clientMessageId: "f1",
			prompt: "hmm",
			delivery: "auto",
		});
		expect(routed.route).toBe("steer");
		expect(String(events("followup_routed")[0]?.reason)).toContain(
			"Couldn't classify",
		);
		hold.release();
		await waitFor(() => events("done").length > 0);
		expect(
			drained.filter((item) => !item.startsWith("[HitchQuill note")),
		).toEqual(["hmm"]);
	});

	it("starts a background sub-agent in the same workspace and tells the main agent", async () => {
		const root = await gitRoot("hitchquill-route-subagent-");
		const hold = gate();
		const drained: string[] = [];
		const objectives: string[] = [];
		const { events, sessions, call } = harness(
			root,
			fakeProvider(
				mainRun(hold.promise, drained, (input) => {
					objectives.push(input.prompt);
					return "Bumped the version.";
				}),
				() =>
					'{"route":"subagent","reason":"Independent task","taskTitle":"Bump the version","files":["package.json"]}',
			),
		);
		await call("session/prompt", {
			sessionId: "sa",
			runId: "r1",
			prompt: "fix the parser",
			permissionMode: "unrestricted",
		});
		const routed = await call("session/prompt", {
			sessionId: "sa",
			runId: "r2",
			clientMessageId: "f1",
			prompt: "also bump the version in package.json",
			delivery: "auto",
		});
		expect(routed).toMatchObject({
			queued: false,
			route: "subagent",
			taskTitle: "Bump the version",
		});
		const taskId = String(routed.subagentId);
		expect(events("followup_routed")[0]).toMatchObject({
			route: "subagent",
			subagentId: taskId,
			taskTitle: "Bump the version",
			runId: "r1",
		});
		const { task } = (await call("task/status", { taskId })) as {
			task: { worktreePath?: string; parentRunId: string };
		};
		expect(task.parentRunId).toBe("r1");
		expect(task.worktreePath).toBeUndefined();
		await waitFor(() => events("task_report").length > 0);
		expect(String(events("task_report")[0]?.text)).toContain(
			"Bumped the version.",
		);
		expect(objectives[0]).toContain("also bump the version in package.json");
		expect(objectives[0]).toContain('keeps working on: "fix the parser"');
		hold.release();
		await waitFor(() => events("done").length > 0);
		expect(drained.join("\n")).toContain('sub-agent ("Bump the version")');
		expect(drained.join("\n")).toContain("FYI");
		const session = await sessions.get("sa");
		expect(
			session?.messages.find((message) => message.id === "f1"),
		).toMatchObject({
			role: "user",
			runId: "r1",
			metadata: {
				followUpRoute: "subagent",
				followUpReason: "Independent task",
			},
		});
		// The follow-up never became its own queued turn.
		expect(session?.steeringQueue).toEqual([]);
	});

	it("isolates the sub-agent in a worktree when it overlaps the main run's edits", async () => {
		const root = await gitRoot("hitchquill-route-overlap-");
		const hold = gate();
		const { events, call } = harness(
			root,
			fakeProvider(
				async function* (_hooks, input) {
					if (input.sessionId.startsWith("subagent:")) {
						yield { type: "text", text: "done" };
						yield { type: "done" };
						return;
					}
					yield {
						type: "tool_request",
						request: {
							id: "prepare",
							tool: "prepareWorktree",
							task: "Edit source",
						},
						reason: "New code changes require isolation",
					};
					yield {
						type: "tool_request",
						request: {
							id: "w",
							tool: "writeFile",
							path: "a.txt",
							content: "main edit\n",
						},
						reason: "edit",
					};
					await hold.promise;
					yield { type: "done" };
				},
				() =>
					'{"route":"subagent","reason":"Independent task","taskTitle":"Add a header","files":["a.txt"]}',
			),
		);
		await call("session/prompt", {
			sessionId: "ov",
			runId: "r1",
			prompt: "edit a",
			permissionMode: "unrestricted",
		});
		await waitFor(() =>
			events("tool_result").some((event) => event.requestId === "w"),
		);
		const routed = await call("session/prompt", {
			sessionId: "ov",
			runId: "r2",
			clientMessageId: "f1",
			prompt: "add a header to a.txt",
			delivery: "auto",
		});
		const { task } = (await call("task/status", {
			taskId: String(routed.subagentId),
		})) as { task: { worktreePath?: string } };
		expect(task.worktreePath).toEqual(expect.stringContaining("followup-"));
		hold.release();
		await waitFor(() => events("done").length > 0);
	});

	it("answers a side question inline without interrupting the run", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-route-side-"));
		const hold = gate();
		const drained: string[] = [];
		const sideObjectives: string[] = [];
		const { events, sessions, call } = harness(
			root,
			fakeProvider(
				mainRun(hold.promise, drained, (input) => {
					sideObjectives.push(input.prompt);
					return "foo() returns 42.";
				}),
				() => '{"route":"side_question","reason":"Question about the code"}',
			),
		);
		await call("session/prompt", {
			sessionId: "sq",
			runId: "r1",
			prompt: "work",
		});
		const routed = await call("session/prompt", {
			sessionId: "sq",
			runId: "r2",
			clientMessageId: "f1",
			prompt: "what does foo() return?",
			delivery: "auto",
		});
		expect(routed).toMatchObject({ route: "side_question", queued: false });
		await waitFor(() =>
			events("side_answer").some((event) => event.status === "done"),
		);
		expect(events("side_answer").map((event) => event.status)).toEqual([
			"running",
			"done",
		]);
		expect(
			events("side_answer").find((event) => event.status === "done"),
		).toMatchObject({
			messageId: "f1",
			runId: "r1",
			text: "foo() returns 42.",
		});
		// The side agent is the read-only explore sub-agent.
		expect(sideObjectives[0]).toContain("read-only subagent");
		expect(sideObjectives[0]).toContain("what does foo() return?");
		// The helper is not a sub-agent card: the answer sits under the question.
		expect(events("task")).toEqual([]);
		expect(
			events("side_answer").find((event) => event.status === "done"),
		).not.toHaveProperty("subagentId");
		hold.release();
		await waitFor(() => events("done").length > 0);
		expect(drained).toEqual([]);
		const session = await sessions.get("sq");
		expect(
			session?.messages.find(
				(message) => message.metadata?.replyToMessageId === "f1",
			),
		).toMatchObject({
			role: "assistant",
			content: "foo() returns 42.",
			metadata: { sideAnswer: true },
		});
	});

	it("lets the main turn finish while its follow-up sub-agent keeps working", async () => {
		const root = await gitRoot("hitchquill-route-nowait-");
		const hold = gate();
		const subagentHold = gate();
		const drained: string[] = [];
		const { events, call } = harness(
			root,
			fakeProvider(
				async function* (hooks, input) {
					if (input.sessionId.startsWith("subagent:")) {
						await subagentHold.promise;
						yield { type: "text", text: "Docs updated." };
						yield { type: "done" };
						return;
					}
					yield* mainRun(hold.promise, drained)(hooks, input);
				},
				() =>
					'{"route":"subagent","reason":"Independent task","taskTitle":"Update the docs"}',
			),
		);
		await call("session/prompt", {
			sessionId: "nw",
			runId: "r1",
			prompt: "fix it",
		});
		await call("session/prompt", {
			sessionId: "nw",
			runId: "r2",
			clientMessageId: "f1",
			prompt: "update the docs too",
			delivery: "auto",
		});
		hold.release();
		await waitFor(() => events("done").length > 0);
		expect(events("task_report")).toEqual([]);
		expect(
			events("notice").some((event) =>
				String(event.message).includes("Waiting for sub-agents"),
			),
		).toBe(false);
		subagentHold.release();
		await waitFor(() => events("task_report").length > 0);
		expect(String(events("task_report")[0]?.text)).toContain("Docs updated.");
	});

	it("reroutes a follow-up, undoing the earlier route while it can", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-route-reroute-"));
		const hold = gate();
		const drained: string[] = [];
		const { events, sessions, call } = harness(
			root,
			fakeProvider(
				mainRun(hold.promise, drained, () => "It's in src/foo.ts."),
				() => '{"route":"steer","reason":"Changes the current work"}',
			),
		);
		await call("session/prompt", {
			sessionId: "rr",
			runId: "r1",
			prompt: "work",
		});
		await call("session/prompt", {
			sessionId: "rr",
			runId: "r2",
			clientMessageId: "f1",
			prompt: "where is foo defined?",
			delivery: "auto",
		});
		expect((await sessions.get("rr"))?.steeringQueue).toHaveLength(1);
		expect(
			await call("followup/reroute", {
				sessionId: "rr",
				messageId: "f1",
				route: "side_question",
			}),
		).toMatchObject({ accepted: true, route: "side_question", undone: true });
		expect(events("message_removed")[0]).toMatchObject({ messageId: "f1" });
		expect((await sessions.get("rr"))?.steeringQueue).toEqual([]);
		await waitFor(() =>
			events("side_answer").some((event) => event.status === "done"),
		);
		// And back again: queue it for after the run.
		expect(
			await call("followup/reroute", {
				sessionId: "rr",
				messageId: "f1",
				route: "queue",
			}),
		).toMatchObject({ route: "queue" });
		const queue = (await sessions.get("rr"))?.steeringQueue ?? [];
		expect(queue.map((item) => [item.id, item.delivery])).toEqual([
			["f1", "after_run"],
		]);
		expect(
			(await sessions.get("rr"))?.messages.filter(
				(message) => message.id === "f1",
			),
		).toEqual([]);
		expect(events("followup_routed").map((event) => event.route)).toEqual([
			"steer",
			"side_question",
			"queue",
		]);
		await expect(
			call("followup/reroute", {
				sessionId: "rr",
				messageId: "unknown",
				route: "steer",
			}),
		).rejects.toThrow("can no longer be rerouted");
		hold.release();
		await waitFor(() => events("done").length > 1);
		// The queued run's user message keeps the last route the user chose.
		expect(
			(await sessions.get("rr"))?.messages.find((item) => item.id === "f1")
				?.metadata,
		).toMatchObject({
			gracefullySteered: true,
			followUpRoute: "queue",
			followUpReason: "You chose to wait for this run",
		});
		expect(drained).toEqual([]);
	});
});
