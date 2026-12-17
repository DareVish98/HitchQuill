import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, ToolRequest } from "@hitchquill/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

// The chat draws what the agent did from tool_request and tool_result events.
// The tools that answer through the app (app_view, the data tools, a cloud
// task's log) once emitted neither, so a run that used only them showed no work
// log at all. These tests run them through the daemon's own dispatcher.

beforeEach(() => {
	process.env.HITCHQUILL_APP_BRIDGE = "on";
});
afterEach(() => {
	delete process.env.HITCHQUILL_APP_BRIDGE;
});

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

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-app-steps-"));
	roots.push(root);
	const events: AgentEvent[] = [];
	const server = new AgentServer(
		{
			async *complete() {
				yield { type: "done" as const };
			},
		} as never,
		(message: unknown) => {
			const event = (message as { params?: { event?: AgentEvent } }).params
				?.event;
			if (event) events.push(event);
		},
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	await (Reflect.get(server, "recovered") as Promise<unknown>);
	await (Reflect.get(server, "sessions") as SessionStore).beginRun(
		"s",
		"r",
		"Do the work",
	);
	const execute = (
		request: Record<string, unknown>,
		source: "agent" | "subagent" = "agent",
	): Promise<string> =>
		(
			Reflect.get(server, "executeTool") as (
				p: unknown,
				r: unknown,
				reason: string,
				c: AbortController,
			) => Promise<string>
		).call(
			server,
			{ sessionId: "s", runId: "r", commandSource: source },
			ToolRequest.parse(request),
			"to check the usage",
			new AbortController(),
		);
	return {
		server,
		events,
		execute,
		appViews: Reflect.get(server, "appViews") as Map<
			string,
			{ resolve(text: string): void }
		>,
		cloudLogs: Reflect.get(server, "cloudLogs") as Map<
			string,
			{ resolve(text: string): void }
		>,
	};
}

const types = (events: AgentEvent[]) => events.map((event) => event.type);

describe("the tools that answer through the app are visible steps", () => {
	it("app_status etc.: the request, the app's ask, then the result with how long it took", async () => {
		const { server, events, execute, appViews } = await setup();
		try {
			const done = execute({ id: "d1", tool: "appData", name: "app_status" });
			await new Promise((resolve) => setTimeout(resolve, 10));
			// Already shown as a step while it waits for the app.
			expect(types(events)).toEqual(["tool_request", "app_data_request"]);
			expect(events[0]).toMatchObject({
				type: "tool_request",
				reason: "to check the usage",
				request: { id: "d1", tool: "appData", name: "app_status" },
			});
			[...appViews.values()][0]?.resolve(
				"HitchQuill 1.7.15, developer edition.",
			);
			expect(await done).toBe("HitchQuill 1.7.15, developer edition.");
			expect(types(events)).toEqual([
				"tool_request",
				"app_data_request",
				"tool_result",
			]);
			expect(events[2]).toMatchObject({
				type: "tool_result",
				requestId: "d1",
				result: "HitchQuill 1.7.15, developer edition.",
			});
			expect(
				(events[2] as { durationMs?: number }).durationMs,
			).toBeGreaterThanOrEqual(0);
		} finally {
			await server.shutdown();
		}
	});

	it("app_view is a step too", async () => {
		const { server, events, execute, appViews } = await setup();
		try {
			const done = execute({
				id: "v1",
				tool: "appView",
				action: "read",
				view: "library",
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			[...appViews.values()][0]?.resolve(
				"Usage & Spend: nothing named hitchquilllean",
			);
			await done;
			expect(types(events)).toEqual([
				"tool_request",
				"app_view_request",
				"tool_result",
			]);
			expect(events[0]).toMatchObject({
				request: { tool: "appView", id: "v1" },
			});
		} finally {
			await server.shutdown();
		}
	});

	it("reading a cloud task's log is a step too", async () => {
		const { server, events, execute, cloudLogs } = await setup();
		try {
			const done = execute({ id: "l1", tool: "readCloudTaskLog" });
			await new Promise((resolve) => setTimeout(resolve, 10));
			[...cloudLogs.values()][0]?.resolve(
				"No cloud tasks were started from this chat.",
			);
			await done;
			expect(types(events)).toEqual([
				"tool_request",
				"cloud_log_request",
				"tool_result",
			]);
			expect(events[0]).toMatchObject({
				request: { tool: "readCloudTaskLog", id: "l1" },
			});
		} finally {
			await server.shutdown();
		}
	});

	it("a long answer is cut in the event the chat shows, not in what the model gets", async () => {
		const { server, events, execute, appViews } = await setup();
		try {
			const done = execute({
				id: "d2",
				tool: "appData",
				name: "usage_summary",
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			[...appViews.values()][0]?.resolve("x".repeat(9_000));
			const text = await done;
			expect(text).toHaveLength(9_000);
			const shown = events.find((event) => event.type === "tool_result") as {
				result: string;
			};
			expect(shown.result.length).toBeLessThanOrEqual(4_001);
		} finally {
			await server.shutdown();
		}
	});

	it("a sub-agent is refused before any step is shown", async () => {
		const { server, events, execute } = await setup();
		try {
			await expect(
				execute({ id: "d3", tool: "appData", name: "app_status" }, "subagent"),
			).rejects.toThrow();
			expect(types(events)).toEqual([]);
		} finally {
			await server.shutdown();
		}
	});
});
