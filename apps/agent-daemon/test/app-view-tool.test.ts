import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentEvent,
	AppViewAnswer,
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
		prompt: "check the usage view",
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
		(tool) => tool.function.name === "app_view",
	);

// These tools need a host that answers the app's requests (the extension sets
// this); every test here is about a window of the extension unless it says not.
beforeEach(() => {
	process.env.HITCHQUILL_APP_BRIDGE = "on";
});

afterEach(() => {
	delete process.env.HITCHQUILL_APP_BRIDGE;
	delete process.env.HITCHQUILL_EDITION;
	delete process.env.HITCHQUILL_APP_VIEW_TOOL;
	delete process.env.HITCHQUILL_TOOLSET;
	delete process.env.HITCHQUILL_APP_VIEW_WAIT_MS;
});

describe("the protocol for looking at the app's own views", () => {
	it("takes an action, a view and paging, and drops anything else", () => {
		const parsed = ToolRequest.parse({
			id: "a1",
			tool: "appView",
			action: "read",
			view: "library",
			query: "hitchquilllean",
			maxChars: 5000,
			offset: 10,
			// A model that tries to name a window or a chat gets it dropped.
			chatId: "someone-elses-chat",
			windowId: 4,
		});
		expect(parsed).toMatchObject({
			action: "read",
			view: "library",
			query: "hitchquilllean",
			maxChars: 5000,
			offset: 10,
		});
		expect(parsed).not.toHaveProperty("chatId");
		expect(parsed).not.toHaveProperty("windowId");
	});

	it("refuses an action that is not list, open or read, and bounds the size", () => {
		expect(() =>
			ToolRequest.parse({ id: "a", tool: "appView", action: "click" }),
		).toThrow();
		expect(() =>
			ToolRequest.parse({
				id: "a",
				tool: "appView",
				action: "read",
				maxChars: 24_001,
			}),
		).toThrow();
	});

	it("takes an answer of text and nothing else", () => {
		expect(
			AppViewAnswer.parse({
				sessionId: "s",
				runId: "r",
				requestId: "q",
				text: "the views",
			}),
		).toEqual({
			sessionId: "s",
			runId: "r",
			requestId: "q",
			text: "the views",
		});
		expect(() =>
			AppViewAnswer.parse({
				sessionId: "s",
				runId: "r",
				requestId: "q",
				text: "x".repeat(60_001),
			}),
		).toThrow();
	});
});

describe("who is offered app_view", () => {
	it("is offered to a developer's main chat, including read-only answers", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		expect(offered()).toBe(true);
		expect(offered({ mode: "Ask" })).toBe(true);
	});

	it("is not offered in the business edition, to a sub-agent, or when switched off", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		expect(offered({ sessionId: "subagent:abc" })).toBe(false);
		process.env.HITCHQUILL_APP_VIEW_TOOL = "off";
		expect(offered()).toBe(false);
		delete process.env.HITCHQUILL_APP_VIEW_TOOL;
		process.env.HITCHQUILL_EDITION = "business";
		expect(offered()).toBe(false);
	});

	it("tells the model it is read only, prefers it to the screen tool, and offers only three actions", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		const tool = toolsForPrompt(params(), "Agent").find(
			(item) => item.function.name === "app_view",
		);
		const text = tool?.function.description ?? "";
		expect(text).toMatch(/Read only/);
		expect(text).toMatch(
			/screen tool, which never touches HitchQuill's own windows/,
		);
		expect(text).toMatch(/transcripts are not readable/);
		const properties = (tool?.function.parameters.properties ?? {}) as Record<
			string,
			{ enum?: string[] }
		>;
		expect(properties.action?.enum).toEqual(["list", "open", "read"]);
		// Nothing in it can click, type or name a window.
		expect(Object.keys(properties).sort()).toEqual([
			"action",
			"max_chars",
			"offset",
			"query",
			"tab",
			"view",
		]);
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
											name: "app_view",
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

describe("the model's call becomes a view request", () => {
	it("carries the action, view, tab, query and paging, and nothing that names a window", async () => {
		const request = await callOnce({
			action: "read",
			view: "library",
			tab: "x",
			query: "HitchQuilllean",
			max_chars: 99_999,
			offset: 40,
			window: "usage",
		});
		expect(request).toMatchObject({
			tool: "appView",
			action: "read",
			view: "library",
			tab: "x",
			query: "HitchQuilllean",
			maxChars: 24_000,
			offset: 40,
		});
		expect(request).not.toHaveProperty("window");
	});

	it("lists when the action is missing or unknown", async () => {
		expect(await callOnce({})).toMatchObject({ action: "list" });
		expect(await callOnce({ action: "click" })).toMatchObject({
			action: "list",
		});
		expect(await callOnce({ action: "open", view: "usage" })).toMatchObject({
			action: "open",
			view: "usage",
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
		const root = await mkdtemp(join(tmpdir(), "hitchquill-app-view-"));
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
				Reflect.get(server, "executeAppViewTool") as (
					p: unknown,
					r: unknown,
					c: AbortController,
				) => Promise<string>
			).call(
				server,
				{ sessionId: "s", runId: "r" },
				ToolRequest.parse({ tool: "appView", ...request }),
				controller,
			);
		const pending = Reflect.get(server, "appViews") as Map<
			string,
			{ sessionId: string; runId: string; resolve(text: string): void }
		>;
		return { server, events, run, pending };
	}

	it("asks the app, and returns what it answers", async () => {
		const { server, events, run, pending } = await serverWithEvents();
		try {
			const result = run({
				id: "a1",
				action: "read",
				view: "library",
				query: "HitchQuilllean",
				offset: 3,
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			const asked = events.find((event) => event.type === "app_view_request");
			expect(asked).toEqual({
				type: "app_view_request",
				requestId: "a1",
				action: "read",
				view: "library",
				query: "HitchQuilllean",
				offset: 3,
			});
			const entry = [...pending.values()][0];
			expect(entry).toMatchObject({ sessionId: "s", runId: "r" });
			entry?.resolve("what the view shows");
			expect(await result).toBe("what the view shows");
			expect(pending.size).toBe(0);
		} finally {
			await server.shutdown();
		}
	});

	it("cuts a very long answer and says how to get the rest", async () => {
		const { server, run, pending } = await serverWithEvents();
		try {
			const result = run({ id: "a1", action: "read", view: "library" });
			await new Promise((resolve) => setTimeout(resolve, 10));
			[...pending.values()][0]?.resolve("x".repeat(30_000));
			const text = await result;
			expect(text.length).toBeLessThan(24_200);
			expect(text).toContain("cut here");
		} finally {
			await server.shutdown();
		}
	});

	it("gives up with a plain message when the app does not answer", async () => {
		process.env.HITCHQUILL_APP_VIEW_WAIT_MS = "30";
		const { server, run, pending } = await serverWithEvents();
		try {
			const text = await run({ id: "a1", action: "list" });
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
			const result = run({ id: "a1", action: "list" }, controller);
			await new Promise((resolve) => setTimeout(resolve, 10));
			controller.abort(new Error("cancelled by client"));
			await expect(result).rejects.toThrow("cancelled by client");
			expect(pending.size).toBe(0);
		} finally {
			await server.shutdown();
		}
	});
});

describe("what the daemon refuses", () => {
	it("is wired to refuse sub-agents and to refuse opening a view in a read-only mode", async () => {
		const { readFileSync } = await import("node:fs");
		const source = readFileSync(
			new URL("../src/server.ts", import.meta.url),
			"utf8",
		);
		expect(source).toMatch(
			/request\.tool === "appView"\) \{\s*throw new Error\(\s*"app_view is not available to a sub-agent/,
		);
		expect(source).toMatch(/Subagents cannot look at the app's own views\./);
		expect(source).toMatch(
			/case "appView":[\s\S]{0,200}request\.action !== "open"\) return;[\s\S]{0,120}app_view open is not available in a read-only mode/,
		);
		// The screen tool's refusals point at it.
		expect(source).toMatch(/use app_view; for the facts behind it/);
		const screen = readFileSync(
			new URL("../src/screen-tool.ts", import.meta.url),
			"utf8",
		);
		expect(screen).toMatch(
			/HitchQuill's own window: HitchQuill never clicks or types/,
		);
		expect(screen).toMatch(/use the app_view tool/);
	});

	it("is switched off in a pod's daemon environment", async () => {
		const { readFileSync } = await import("node:fs");
		const env = readFileSync(
			new URL("../../cloud-worker/src/env.ts", import.meta.url),
			"utf8",
		);
		expect(env).toMatch(/HITCHQUILL_APP_VIEW_TOOL: "off"/);
	});
});
