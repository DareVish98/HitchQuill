import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentEvent,
	type PromptParams,
	ToolRequest,
} from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { buildToolRequest, toolsForPrompt } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

const params = (extra: Partial<PromptParams> = {}) =>
	({
		sessionId: "s",
		prompt: "how's it going",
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
		(tool) => tool.function.name === "hitchquill_app",
	);

afterEach(() => {
	delete process.env.HITCHQUILL_APP_ACTIONS;
	delete process.env.HITCHQUILL_TOOLSET;
});

describe("hitchquill_app: using the app as the person does", () => {
	it("is offered to a main chat when the app answers it, never to a worker", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		expect(offered()).toBe(false);
		process.env.HITCHQUILL_APP_ACTIONS = "on";
		expect(offered()).toBe(true);
		expect(offered({ mode: "Ask" })).toBe(true);
		expect(offered({ sessionId: "subagent:abc" })).toBe(false);
	});

	it("parses the model's call", () => {
		expect(
			buildToolRequest("hitchquill_app", "t1", {
				action: "call",
				request: "chat.rename",
				args: { sessionId: "c1", title: "Better" },
			}),
		).toEqual({
			id: "t1",
			tool: "appAction",
			action: "call",
			request: "chat.rename",
			args: { sessionId: "c1", title: "Better" },
		});
		expect(
			buildToolRequest("hitchquill_app", "t2", {
				action: "list",
				query: "chat",
			}),
		).toEqual({ id: "t2", tool: "appAction", action: "list", query: "chat" });
		expect(() =>
			ToolRequest.parse({
				id: "x",
				tool: "appAction",
				action: "call",
				request: "a b; rm",
			}),
		).toThrow();
	});

	async function serverWithEvents() {
		const root = await mkdtemp(join(tmpdir(), "hq-app-actions-"));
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
		const run = (request: Record<string, unknown>, permissionMode = "review") =>
			(
				Reflect.get(server, "executeAppActionTool") as (
					p: unknown,
					r: unknown,
					c: AbortController,
				) => Promise<string>
			).call(
				server,
				{ sessionId: "s", runId: "r", permissionMode },
				ToolRequest.parse({ tool: "appAction", ...request }),
				new AbortController(),
			);
		const pending = Reflect.get(server, "appViews") as Map<
			string,
			{ resolve(text: string): void }
		>;
		const approvals = Reflect.get(server, "approvals") as Map<
			string,
			{ reason: string; resolve(outcome: { approved: boolean }): void }
		>;
		const answer = async (text: string) => {
			for (let i = 0; i < 50 && pending.size === 0; i++)
				await new Promise((resolve) => setTimeout(resolve, 5));
			const [key, entry] = [...pending.entries()][0] ?? [];
			pending.delete(key as string);
			entry?.resolve(text);
		};
		const approval = async () => {
			for (let i = 0; i < 50 && approvals.size === 0; i++)
				await new Promise((resolve) => setTimeout(resolve, 5));
			return [...approvals.values()][0];
		};
		const stop = async () => {
			await server.shutdown();
			await rm(root, { recursive: true, force: true });
		};
		return { events, run, answer, approval, stop };
	}

	it("keeps the fields however the model sends them", () => {
		const parsed = (args: Record<string, unknown>) =>
			buildToolRequest("hitchquill_app", "t1", {
				action: "call",
				request: "workspace.archive",
				...args,
			}) as { args?: unknown };
		const want = { sessionIds: ["c1", "c2"], archived: true };
		expect(parsed({ args: want }).args).toEqual(want);
		expect(parsed({ args: JSON.stringify(want) }).args).toEqual(want);
		expect(parsed(want).args).toEqual(want);
		expect(
			parsed({ args: { sessionIds: '["c1","c2"]', archived: true } }).args,
		).toEqual(want);
		expect(parsed({}).args).toBeUndefined();
		expect(parsed({ args: "not json" }).args).toBeUndefined();
	});

	it("checks a change, asks the person, then runs it", async () => {
		const { events, run, answer, approval, stop } = await serverWithEvents();
		try {
			const result = run({
				id: "t1",
				action: "call",
				request: "chat.rename",
				args: { sessionId: "c1", title: "Better" },
			});
			await answer(
				JSON.stringify({ kind: "act", summary: "chat.rename: Rename a chat." }),
			);
			const asked = await approval();
			expect(asked?.reason).toBe("HitchQuill: chat.rename: Rename a chat.");
			asked?.resolve({ approved: true });
			await answer('{"title":"Better"}');
			expect(await result).toBe('{"title":"Better"}');
			const requests = events.filter(
				(event) => event.type === "app_action_request",
			);
			expect(
				requests.map((event) => (event as { phase: string }).phase),
			).toEqual(["check", "run"]);
			expect(requests[1]).toMatchObject({
				name: "chat.rename",
				args: { sessionId: "c1", title: "Better" },
			});
		} finally {
			await stop();
		}
	});

	it("runs a read without asking, and never runs what was denied or refused", async () => {
		const first = await serverWithEvents();
		try {
			const result = first.run({
				id: "t1",
				action: "call",
				request: "workspace.list",
			});
			await first.answer(JSON.stringify({ kind: "read", summary: "list" }));
			await first.answer("{}");
			expect(await result).toBe("{}");
		} finally {
			await first.stop();
		}
		const second = await serverWithEvents();
		try {
			const result = second.run({
				id: "t2",
				action: "call",
				request: "workspace.delete",
				args: { sessionId: "c1" },
			});
			await second.answer(JSON.stringify({ kind: "act", summary: "delete" }));
			(await second.approval())?.resolve({ approved: false });
			await expect(result).rejects.toThrow("denied by the user");
			expect(
				second.events.filter((event) => event.type === "app_action_request")
					.length,
			).toBe(1);
		} finally {
			await second.stop();
		}
		const third = await serverWithEvents();
		try {
			const result = third.run({
				id: "t3",
				action: "call",
				request: "chat.decide",
			});
			await third.answer(
				JSON.stringify({
					kind: "refused",
					error: "chat.decide is the user's own to do.",
				}),
			);
			await expect(result).rejects.toThrow("the user's own");
		} finally {
			await third.stop();
		}
	});

	it("needs no approval in a chat that may act freely", async () => {
		const { run, answer, stop, events } = await serverWithEvents();
		try {
			const result = run(
				{
					id: "t1",
					action: "call",
					request: "chat.rename",
					args: { sessionId: "c1", title: "x" },
				},
				"unrestricted",
			);
			await answer(JSON.stringify({ kind: "act", summary: "rename" }));
			await answer("ok");
			expect(await result).toBe("ok");
			expect(events.some((event) => event.type === "approval_request")).toBe(
				false,
			);
		} finally {
			await stop();
		}
	});

	it("still asks before quitting or raising permissions in a free chat", async () => {
		const { run, answer, approval, stop } = await serverWithEvents();
		try {
			const result = run(
				{ id: "t1", action: "call", request: "account.quit" },
				"unrestricted",
			);
			await answer(
				JSON.stringify({ kind: "act", summary: "quit", alwaysAsk: true }),
			);
			(await approval())?.resolve({ approved: false });
			await expect(result).rejects.toThrow("denied by the user");
		} finally {
			await stop();
		}
	});

	it("runs the request a list names, as a model often asks", async () => {
		const { run, answer, stop, events } = await serverWithEvents();
		try {
			const result = run({
				id: "t1",
				action: "list",
				request: "hitchquill.overview",
			});
			await answer(JSON.stringify({ kind: "read", summary: "overview" }));
			await answer("Running: Fix the build");
			expect(await result).toBe("Running: Fix the build");
			expect(
				events
					.filter((event) => event.type === "app_action_request")
					.map((event) => (event as { phase: string }).phase),
			).toEqual(["check", "run"]);
		} finally {
			await stop();
		}
	});
});
