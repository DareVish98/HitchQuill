import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentEvent,
	type PromptParams,
	ToolRequest,
} from "@hitchquill/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider, toolsForPrompt } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

const NAMES = [
	"usage_summary",
	"app_status",
	"cloud_tasks",
	"app_library",
	"app_settings",
] as const;

const params = (extra: Partial<PromptParams> = {}) =>
	({
		sessionId: "s",
		prompt: "is the usage view right",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		mode: "Agent",
		...extra,
	}) as PromptParams;

const offered = (name: string, extra: Partial<PromptParams> = {}) =>
	toolsForPrompt(params(extra), extra.mode ?? "Agent").some(
		(tool) => tool.function.name === name,
	);

// These tools need a host that answers the app's requests (the extension sets
// this); every test here is about a window of the extension unless it says not.
beforeEach(() => {
	process.env.HITCHQUILL_APP_BRIDGE = "on";
});

afterEach(() => {
	delete process.env.HITCHQUILL_APP_BRIDGE;
	delete process.env.HITCHQUILL_EDITION;
	delete process.env.HITCHQUILL_APP_TOOLS;
	delete process.env.HITCHQUILL_APP_VIEW_TOOL;
	delete process.env.HITCHQUILL_TOOLSET;
	delete process.env.HITCHQUILL_APP_VIEW_WAIT_MS;
});

describe("the protocol for the app's data tools", () => {
	it("takes a name and its arguments, and has no field for a chat", () => {
		const parsed = ToolRequest.parse({
			id: "d1",
			tool: "appData",
			name: "usage_summary",
			groupBy: "workspace",
			range: "month",
			query: "HitchQuilllean",
			limit: 5,
			chatId: "someone-elses-chat",
		});
		expect(parsed).toMatchObject({
			name: "usage_summary",
			groupBy: "workspace",
			range: "month",
			query: "HitchQuilllean",
			limit: 5,
		});
		expect(parsed).not.toHaveProperty("chatId");
	});

	it("refuses a name that is not one of the five, and bad groupings", () => {
		expect(() =>
			ToolRequest.parse({ id: "d", tool: "appData", name: "read_chats" }),
		).toThrow();
		expect(() =>
			ToolRequest.parse({
				id: "d",
				tool: "appData",
				name: "usage_summary",
				groupBy: "user",
			}),
		).toThrow();
		expect(() =>
			ToolRequest.parse({
				id: "d",
				tool: "appData",
				name: "cloud_tasks",
				scope: "everyone",
			}),
		).toThrow();
	});
});

describe("who is offered the data tools", () => {
	it("all five are offered to a developer's main chat, including read-only answers", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		for (const name of NAMES) {
			expect(offered(name), name).toBe(true);
			expect(offered(name, { mode: "Ask" }), `${name} (Ask)`).toBe(true);
		}
	});

	it("none is offered in the business edition or to a sub-agent", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		for (const name of NAMES)
			expect(offered(name, { sessionId: "subagent:abc" }), name).toBe(false);
		process.env.HITCHQUILL_EDITION = "business";
		for (const name of NAMES) expect(offered(name), name).toBe(false);
	});

	it("HITCHQUILL_APP_TOOLS=off turns all of them, and app_view, off", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		process.env.HITCHQUILL_APP_TOOLS = "off";
		for (const name of [...NAMES, "app_view"])
			expect(offered(name), name).toBe(false);
	});

	it("HITCHQUILL_APP_VIEW_TOOL=off turns off only app_view", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		process.env.HITCHQUILL_APP_VIEW_TOOL = "off";
		expect(offered("app_view")).toBe(false);
		for (const name of NAMES) expect(offered(name), name).toBe(true);
	});

	it("say they only read, and that app_view is for what is displayed", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		const text = (name: string) =>
			toolsForPrompt(params(), "Agent").find(
				(tool) => tool.function.name === name,
			)?.function.description ?? "";
		for (const name of NAMES)
			expect(text(name), name).toMatch(/Read only|never changes/);
		expect(text("app_view")).toMatch(/what is DISPLAYED/);
		expect(text("app_view")).toMatch(/what is TRUE/);
		expect(text("app_view")).toMatch(
			/usage_summary, app_status, cloud_tasks, app_library and app_settings/,
		);
		expect(text("usage_summary")).toMatch(/same numbers/);
		expect(text("cloud_tasks")).toMatch(/never their logs/);
		expect(text("app_settings")).toMatch(/never changes a setting/);
	});

	it("give the model no way to name a chat or a window", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		for (const name of NAMES) {
			const tool = toolsForPrompt(params(), "Agent").find(
				(item) => item.function.name === name,
			);
			const keys = Object.keys(tool?.function.parameters.properties ?? {});
			expect(
				keys.filter((key) => /chat|session|window|path|id/i.test(key)),
				name,
			).toEqual([]);
		}
	});
});

async function callOnce(name: string, args: Record<string, unknown>) {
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
										function: { name, arguments: JSON.stringify(args) },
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

describe("the model's call becomes a data request", () => {
	it("carries the tool's arguments, and never a chat", async () => {
		const usage = await callOnce("usage_summary", {
			group_by: "model",
			range: "7d",
			query: "claude",
			limit: 9_999,
			chatId: "someone-elses-chat",
			sessionId: "someone-elses-chat",
		});
		expect(usage).toMatchObject({
			tool: "appData",
			name: "usage_summary",
			groupBy: "model",
			range: "7d",
			query: "claude",
			limit: 200,
		});
		expect(JSON.stringify(usage)).not.toContain("someone-elses-chat");
		expect(await callOnce("cloud_tasks", { scope: "mine" })).toMatchObject({
			name: "cloud_tasks",
			scope: "mine",
		});
		expect(
			await callOnce("app_library", { kind: "connectors", query: "aria" }),
		).toMatchObject({ name: "app_library", kind: "connectors", query: "aria" });
		expect(await callOnce("app_settings", { query: "model" })).toMatchObject({
			name: "app_settings",
			query: "model",
		});
		expect(await callOnce("app_status", {})).toMatchObject({
			name: "app_status",
		});
	});
});

describe("running a data request", () => {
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
		const root = await mkdtemp(join(tmpdir(), "hitchquill-app-data-"));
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
				Reflect.get(server, "executeAppDataTool") as (
					p: unknown,
					r: unknown,
					c: AbortController,
				) => Promise<string>
			).call(
				server,
				{ sessionId: "s", runId: "r" },
				ToolRequest.parse({ tool: "appData", ...request }),
				controller,
			);
		const pending = Reflect.get(server, "appViews") as Map<
			string,
			{ sessionId: string; runId: string; resolve(text: string): void }
		>;
		return { server, events, run, pending };
	}

	it("asks the app, with no chat in the request, and returns what it answers", async () => {
		const { server, events, run, pending } = await serverWithEvents();
		try {
			const result = run({
				id: "d1",
				name: "usage_summary",
				groupBy: "workspace",
				query: "HitchQuilllean",
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			const asked = events.find((event) => event.type === "app_data_request");
			expect(asked).toEqual({
				type: "app_data_request",
				requestId: "d1",
				name: "usage_summary",
				groupBy: "workspace",
				query: "HitchQuilllean",
			});
			// Answered through the same map as app_view's.
			const entry = [...pending.values()][0];
			expect(entry).toMatchObject({ sessionId: "s", runId: "r" });
			entry?.resolve("No workspace row matches");
			expect(await result).toBe("No workspace row matches");
			expect(pending.size).toBe(0);
		} finally {
			await server.shutdown();
		}
	});

	it("gives up with a plain message, and stops when cancelled", async () => {
		process.env.HITCHQUILL_APP_VIEW_WAIT_MS = "30";
		const first = await serverWithEvents();
		try {
			const text = await first.run({ id: "d1", name: "app_status" });
			expect(text).toContain("app_status could not be read");
			expect(first.pending.size).toBe(0);
		} finally {
			await first.server.shutdown();
		}
		delete process.env.HITCHQUILL_APP_VIEW_WAIT_MS;
		const second = await serverWithEvents();
		try {
			const controller = new AbortController();
			const result = second.run({ id: "d2", name: "app_status" }, controller);
			await new Promise((resolve) => setTimeout(resolve, 10));
			controller.abort(new Error("cancelled by client"));
			await expect(result).rejects.toThrow("cancelled by client");
			expect(second.pending.size).toBe(0);
		} finally {
			await second.server.shutdown();
		}
	});
});

describe("what the daemon refuses and allows", () => {
	it("refuses sub-agents, allows read-only modes, and a pod switches all of it off", async () => {
		const { readFileSync } = await import("node:fs");
		const source = readFileSync(
			new URL("../src/server.ts", import.meta.url),
			"utf8",
		);
		expect(source).toMatch(/Subagents cannot read facts about the app\./);
		expect(source).toMatch(
			/is not available to a sub-agent; ask the main agent\./,
		);
		expect(source).toMatch(/case "appData":\s*\/\/ Only reads\.\s*return;/);
		const env = readFileSync(
			new URL("../../cloud-worker/src/env.ts", import.meta.url),
			"utf8",
		);
		expect(env).toMatch(/HITCHQUILL_APP_VIEW_TOOL: "off"/);
		expect(env).toMatch(/HITCHQUILL_APP_TOOLS: "off"/);
		// The screen refusals send the model to the data tools for facts.
		expect(source).toMatch(
			/use usage_summary, app_status, cloud_tasks, app_library or app_settings/,
		);
	});
});
