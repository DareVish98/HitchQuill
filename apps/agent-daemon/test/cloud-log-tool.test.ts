import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentEvent,
	CloudLogAnswer,
	type PromptParams,
	ToolRequest,
} from "@hitchquill/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider, toolsForPrompt } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

const params = (extra: Partial<PromptParams> = {}) =>
	({
		sessionId: "s",
		prompt: "why did it fail",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		mode: "Agent",
		...extra,
	}) as PromptParams;

const offered = (extra: Partial<PromptParams> = {}) =>
	toolsForPrompt(params(extra), extra.mode ?? "Agent").some(
		(tool) => tool.function.name === "read_cloud_task_log",
	);

// These tools need a host that answers the app's requests (the extension sets
// this); every test here is about a window of the extension unless it says not.
beforeEach(() => {
	process.env.HITCHQUILL_APP_BRIDGE = "on";
});

afterEach(() => {
	delete process.env.HITCHQUILL_APP_BRIDGE;
	delete process.env.HITCHQUILL_EDITION;
	delete process.env.HITCHQUILL_CLOUD_TASK_TOOL;
	delete process.env.HITCHQUILL_TOOLSET;
	delete process.env.HITCHQUILL_CLOUD_LOG_WAIT_MS;
});

describe("the protocol for reading a cloud task's log", () => {
	it("has defaults, and no field for a chat", () => {
		const parsed = ToolRequest.parse({
			id: "c1",
			tool: "readCloudTaskLog",
			task: "t1",
			// A model that sends one anyway gets it dropped by the schema.
			chatId: "someone-elses-chat",
		});
		expect(parsed).toMatchObject({
			tail: true,
			limit: 40,
			task: "t1",
			stream: "activity",
		});
		expect(parsed).not.toHaveProperty("chatId");
	});

	it("reads one of two logs: what the agent did, or what the pod wrote", () => {
		expect(
			ToolRequest.parse({ id: "c", tool: "readCloudTaskLog", stream: "pod" }),
		).toMatchObject({ stream: "pod" });
		expect(() =>
			ToolRequest.parse({ id: "c", tool: "readCloudTaskLog", stream: "other" }),
		).toThrow();
	});

	it("bounds the page size and the search text", () => {
		expect(() =>
			ToolRequest.parse({ id: "c", tool: "readCloudTaskLog", limit: 101 }),
		).toThrow();
		expect(() =>
			ToolRequest.parse({
				id: "c",
				tool: "readCloudTaskLog",
				query: "x".repeat(201),
			}),
		).toThrow();
	});

	it("takes an answer of text and nothing else", () => {
		expect(
			CloudLogAnswer.parse({
				sessionId: "s",
				runId: "r",
				requestId: "q",
				text: "x",
			}),
		).toMatchObject({ text: "x" });
		expect(() =>
			CloudLogAnswer.parse({ sessionId: "s", runId: "r", requestId: "q" }),
		).toThrow();
	});
});

describe("who is offered read_cloud_task_log", () => {
	it("is offered to a developer's main chat, including read-only answers", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		expect(offered()).toBe(true);
		expect(offered({ mode: "Ask" })).toBe(true);
	});

	it("is not offered in the business edition, to a sub-agent, or when switched off", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		expect(offered({ sessionId: "subagent:abc" })).toBe(false);
		process.env.HITCHQUILL_CLOUD_TASK_TOOL = "off";
		expect(offered()).toBe(false);
		delete process.env.HITCHQUILL_CLOUD_TASK_TOOL;
		process.env.HITCHQUILL_EDITION = "business";
		expect(offered()).toBe(false);
	});

	it("says it reads only this chat's tasks, and has no chat argument", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		const tool = toolsForPrompt(params(), "Agent").find(
			(item) => item.function.name === "read_cloud_task_log",
		);
		const text = JSON.stringify(tool?.function);
		expect(text).toContain("THIS chat");
		expect(Object.keys(tool?.function.parameters.properties ?? {})).toEqual([
			"task",
			"query",
			"tail",
			"after",
			"limit",
			"stream",
		]);
	});

	it("tells the model which log to read when a task seems stuck", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		const tool = toolsForPrompt(params(), "Agent").find(
			(item) => item.function.name === "read_cloud_task_log",
		);
		const text = JSON.stringify(tool?.function);
		expect(text).toContain("as `kubectl logs` shows");
		expect(text).toContain("seems stuck");
		const properties = (tool?.function.parameters.properties ?? {}) as Record<
			string,
			{ enum?: string[] }
		>;
		const stream = properties.stream;
		expect(stream?.enum).toEqual(["activity", "pod"]);
	});
});

async function callOnce(args: Record<string, unknown>) {
	const requests: Array<Record<string, unknown>> = [];
	const provider = new OpenAICompatibleProvider(
		{
			kind: "openai-compatible",
			id: "cloud",
			baseUrl: "https://api.example.com/v1",
			defaultModel: "code-model",
			auth: { type: "none" },
		},
		async () =>
			new Response(
				`data: ${JSON.stringify({
					choices: [
						{
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "c1",
										function: {
											name: "read_cloud_task_log",
											arguments: JSON.stringify(args),
										},
									},
								],
							},
						},
					],
				})}\n\ndata: [DONE]\n\n`,
				{ status: 200 },
			),
		async () => undefined,
	);
	const stream = provider.complete(params(), new AbortController().signal);
	let reply: string | undefined;
	for (let step = 0; step < 6; step++) {
		const next = await stream.next(reply);
		reply = undefined;
		if (next.done) break;
		if (next.value.type === "tool_request") {
			requests.push(next.value.request as Record<string, unknown>);
			reply = "ok";
			break;
		}
	}
	return requests[0];
}

describe("the model's call becomes a log request", () => {
	it("carries the task, query and paging, and never a chat", async () => {
		const request = await callOnce({
			task: "t1",
			query: "FAIL",
			tail: false,
			after: 12,
			limit: 500,
			chatId: "someone-elses-chat",
			chat_id: "someone-elses-chat",
			sessionId: "someone-elses-chat",
		});
		expect(request).toMatchObject({
			tool: "readCloudTaskLog",
			task: "t1",
			query: "FAIL",
			tail: false,
			after: 12,
			limit: 100,
		});
		expect(JSON.stringify(request)).not.toContain("someone-elses-chat");
	});

	it("passes the log asked for, and falls back to the activity log for anything else", async () => {
		expect(await callOnce({ task: "t1", stream: "pod" })).toMatchObject({
			stream: "pod",
		});
		expect(await callOnce({ task: "t1", stream: "activity" })).toMatchObject({
			stream: "activity",
		});
		expect(await callOnce({ task: "t1", stream: "kubectl" })).toMatchObject({
			stream: "activity",
		});
		expect(await callOnce({ task: "t1" })).toMatchObject({
			stream: "activity",
		});
	});

	it("lists the chat's tasks when no task is given", async () => {
		expect(await callOnce({})).toMatchObject({
			tool: "readCloudTaskLog",
			tail: true,
			limit: 40,
		});
	});
});

describe("running the request", () => {
	const roots: string[] = [];
	afterEach(async () => {
		for (const root of roots.splice(0))
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
	});

	async function serverWithEvents() {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-cloud-log-"));
		roots.push(root);
		const events: AgentEvent[] = [];
		const provider = {
			async *complete() {
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider as never,
			(message: unknown) => {
				const event = (message as { params?: { event?: AgentEvent } }).params
					?.event;
				if (event) events.push(event);
			},
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		await (Reflect.get(server, "recovered") as Promise<unknown>);
		const sessions = Reflect.get(server, "sessions") as SessionStore;
		await sessions.beginRun("s", "r", "Do the work");
		const run = (
			request: Record<string, unknown>,
			controller = new AbortController(),
		): Promise<string> =>
			(
				Reflect.get(server, "executeReadCloudTaskLogTool") as (
					p: unknown,
					r: unknown,
					c: AbortController,
				) => Promise<string>
			).call(
				server,
				{ sessionId: "s", runId: "r" },
				ToolRequest.parse({ tool: "readCloudTaskLog", ...request }),
				controller,
			);
		const pending = Reflect.get(server, "cloudLogs") as Map<
			string,
			{ sessionId: string; runId: string; resolve(text: string): void }
		>;
		return { server, events, run, pending };
	}

	it("asks the app, and returns what it answers", async () => {
		const { server, events, run, pending } = await serverWithEvents();
		try {
			const result = run({
				id: "c1",
				task: "t1",
				query: "FAIL",
				after: 3,
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			const asked = events.find((event) => event.type === "cloud_log_request");
			expect(asked).toEqual({
				type: "cloud_log_request",
				requestId: "c1",
				task: "t1",
				query: "FAIL",
				tail: true,
				after: 3,
				limit: 40,
				stream: "activity",
			});
			// The key is the run and the request, as an answer's is.
			const entry = [...pending.values()][0];
			expect(entry).toMatchObject({ sessionId: "s", runId: "r" });
			entry?.resolve("the log text");
			expect(await result).toBe("the log text");
			expect(pending.size).toBe(0);
		} finally {
			await server.shutdown();
		}
	});

	it("gives up with a plain message when the app does not answer", async () => {
		process.env.HITCHQUILL_CLOUD_LOG_WAIT_MS = "30";
		const { server, run, pending } = await serverWithEvents();
		try {
			const text = await run({ id: "c1" });
			expect(text).toContain("did not answer in time");
			expect(pending.size).toBe(0);
		} finally {
			await server.shutdown();
		}
	});

	it("stops waiting when the run is cancelled", async () => {
		const { server, run, pending } = await serverWithEvents();
		try {
			const controller = new AbortController();
			const result = run({ id: "c1" }, controller);
			await new Promise((resolve) => setTimeout(resolve, 10));
			controller.abort(new Error("cancelled by client"));
			await expect(result).rejects.toThrow("cancelled by client");
			expect(pending.size).toBe(0);
		} finally {
			await server.shutdown();
		}
	});
});
