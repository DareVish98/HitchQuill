import { beforeEach, describe, expect, it } from "vitest";
import { resetCacheSupport } from "../src/prompt-cache.js";
import { OpenAICompatibleProvider } from "../src/provider.js";
import { clearTranscripts } from "../src/transcript-cache.js";

type Body = {
	messages: Array<Record<string, unknown>>;
	tools: Array<{ function?: { name?: string } }>;
};

function sse(...events: unknown[]): Response {
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
		{ status: 200 },
	);
}

const answer = (text: string) =>
	sse(
		{ choices: [{ delta: { content: text } }] },
		{
			choices: [{}],
			usage: { prompt_tokens: 100, completion_tokens: 5 },
		},
	);

function unmarked(messages: Array<Record<string, unknown>>) {
	return messages.map((message) => {
		const content = message.content;
		if (!Array.isArray(content)) return message;
		const text = content
			.map((part) => (part as { text?: string }).text ?? "")
			.join("");
		return { ...message, content: text };
	});
}

beforeEach(() => {
	clearTranscripts();
	resetCacheSupport();
});

async function run(
	provider: OpenAICompatibleProvider,
	prompt: Record<string, unknown>,
	hooks?: Record<string, unknown>,
) {
	const stream = provider.complete(
		prompt as never,
		new AbortController().signal,
		hooks as never,
	);
	for (;;) {
		const step = await stream.next();
		if (step.done) return;
	}
}

describe("forked sub-agents", () => {
	it("send the parent's system prompt, tools and conversation, then their own instruction", async () => {
		const bodies: Body[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "dbx",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "t" },
				defaultModel: "team_claude-opus-5-5",
			} as never,
			async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as Body & {
					stream?: boolean;
				};
				if (!body.stream)
					return new Response(
						JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
						{ status: 200 },
					);
				bodies.push(body);
				return answer("done");
			},
		);
		const history = [
			{
				id: "m1",
				role: "user" as const,
				content: "Review the onboarding lock path",
				createdAt: "2026-10-21T00:00:00.000Z",
			},
		];
		const parent = {
			sessionId: "chat-1",
			runId: "run-1",
			prompt: "Review the onboarding lock path",
			context: [],
			history,
			mode: "auto",
			criteria: [],
		};
		await run(provider, parent);
		await run(
			provider,
			{
				sessionId: "subagent:child-1",
				runId: "child-1",
				prompt: "Objective: check callers",
				context: [],
				history: [],
				mode: "ask",
				criteria: [],
			},
			{
				fork: {
					sessionId: "chat-1",
					mode: "auto",
					prompt: parent.prompt,
					context: [],
					history,
					tail: ["You are a forked sub-agent. Objective: check callers"],
				},
			},
		);
		const [parentBody, forkBody] = bodies;
		// Same tools, in the same order (they are the first part of the prefix).
		expect(forkBody?.tools.map((tool) => tool.function?.name)).toEqual(
			parentBody?.tools.map((tool) => tool.function?.name),
		);
		expect(
			forkBody?.tools.some((tool) => tool.function?.name === "update_plan"),
		).toBe(true);
		const parentMessages = unmarked(parentBody?.messages ?? []);
		const forkMessages = unmarked(forkBody?.messages ?? []);
		// The system prompt and the whole conversation are byte-identical...
		expect(forkMessages.slice(0, parentMessages.length)).toEqual(
			parentMessages,
		);
		// ...and the fork's own instruction is the last message.
		expect(forkMessages.at(-1)).toEqual({
			role: "user",
			content: "You are a forked sub-agent. Objective: check callers",
		});
		expect(forkMessages).toHaveLength(parentMessages.length + 1);
	});

	it("send the parent's thinking settings, so its cached conversation is read", async () => {
		const bodies: Array<Body & { reasoning_effort?: string }> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "dbx",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "t" },
				defaultModel: "team_claude-opus-5-5",
			} as never,
			async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as Body & {
					stream?: boolean;
					reasoning_effort?: string;
				};
				if (!body.stream)
					return new Response(
						JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
						{ status: 200 },
					);
				bodies.push(body);
				return answer("done");
			},
		);
		const history = [
			{
				id: "m1",
				role: "user" as const,
				content: "hello",
				createdAt: "2026-10-21T00:00:00.000Z",
			},
		];
		const base = {
			sessionId: "chat-3",
			runId: "r",
			prompt: "hello",
			context: [],
			history,
			mode: "auto",
			criteria: [],
			reasoningEffort: "high",
		};
		await run(provider, base);
		// The sub-agent's own definition asks for "medium"; the fork must not.
		await run(
			provider,
			{
				...base,
				sessionId: "subagent:c",
				history: [],
				mode: "ask",
				reasoningEffort: "medium",
			},
			{
				fork: {
					sessionId: "chat-3",
					mode: "auto",
					reasoningEffort: "high",
					prompt: "hello",
					context: [],
					history,
					tail: ["fork task"],
				},
			},
		);
		expect(bodies).toHaveLength(2);
		expect(bodies[0]?.reasoning_effort).toBeDefined();
		expect(bodies[1]?.reasoning_effort).toBe(bodies[0]?.reasoning_effort);
	});

	it("never overwrites the parent's saved transcript", async () => {
		const bodies: Body[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "dbx",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "t" },
				defaultModel: "team_claude-opus-5-5",
			} as never,
			async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as Body & {
					stream?: boolean;
				};
				if (!body.stream)
					return new Response(
						JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
						{ status: 200 },
					);
				bodies.push(body);
				return answer("done");
			},
		);
		const history = [
			{
				id: "m1",
				role: "user" as const,
				content: "hello",
				createdAt: "2026-10-21T00:00:00.000Z",
			},
		];
		const base = {
			sessionId: "chat-2",
			runId: "r",
			prompt: "hello",
			context: [],
			history,
			mode: "auto",
			criteria: [],
		};
		await run(provider, base);
		await run(
			provider,
			{ ...base, sessionId: "subagent:c", history: [], mode: "ask" },
			{
				fork: {
					sessionId: "chat-2",
					mode: "auto",
					prompt: "hello",
					context: [],
					history,
					tail: ["fork task"],
				},
			},
		);
		// The parent's next request must not contain the fork's instruction.
		await run(provider, base);
		expect(JSON.stringify(bodies[2]?.messages)).not.toContain("fork task");
	});
});

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deterministicTaskId } from "@hitchquill/core";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

describe("fork bookkeeping", () => {
	it("snapshots the parent's request for the task that forks it, once", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-fork-"));
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		) as unknown as {
			forkBases: Map<string, unknown>;
			rememberForkBase(parentRunId: string, commandId: string): void;
			takeForkBase(taskId: string): unknown;
			recovered: Promise<unknown>;
			shutdown(): Promise<void>;
		};
		const base = {
			sessionId: "chat",
			mode: "auto",
			prompt: "p",
			context: [],
			history: [],
		};
		server.forkBases.set("run-1", base);
		server.rememberForkBase("run-1", "call-1");
		// Another task that did not ask to fork gets nothing.
		expect(server.takeForkBase(deterministicTaskId("run-1", "call-2"))).toBe(
			undefined,
		);
		// The parent finishing before the sub-agent starts does not matter.
		server.forkBases.delete("run-1");
		const taken = server.takeForkBase(deterministicTaskId("run-1", "call-1"));
		expect(taken).toEqual(base);
		expect(server.takeForkBase(deterministicTaskId("run-1", "call-1"))).toBe(
			undefined,
		);
		// Startup recovery is still running; closing under it throws later.
		await server.recovered;
		await server.shutdown();
	});
});
