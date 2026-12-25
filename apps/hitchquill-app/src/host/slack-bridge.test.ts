import { describe, expect, it } from "vitest";
import { matchChat, SlackBridge, slackNotice } from "./slack-bridge.js";
import { type Handlers, type HostContext, handler } from "./types.js";

function setup(me: Record<string, unknown> = {}) {
	const calls: Array<{ path: string; body?: unknown }> = [];
	const done: Array<{ kind: string; params: Record<string, unknown> }> = [];
	const store = new Map<string, unknown>();
	const context = {
		settings: {
			get: (key: string) => store.get(key),
			set: async (key: string, value: unknown) => {
				store.set(key, value);
			},
		},
		environment: { kind: "computer", name: "Mac" },
		folders: async () => [
			{ path: "/home", name: "Personal", home: true },
			{ path: "/work/web-app", name: "web-app", home: false },
		],
	} as unknown as HostContext;
	const record =
		(kind: string, result: unknown = {}) =>
		() =>
			handler(
				(input) => input,
				async (params: Record<string, unknown>) => {
					done.push({ kind, params });
					return typeof result === "function" ? result(params) : result;
				},
			);
	const handlers: Handlers = {
		"chat.list": record("chat.list", [
			{ id: "s1", title: "Fix the flaky test" },
			{ id: "s2", title: "Write docs" },
		])(),
		"chat.stop": record("chat.stop", { stopped: true })(),
		"chat.decide": record("chat.decide")(),
		"chat.send": record("chat.send", { runId: "r9" })(),
		"chat.create": record("chat.create", { id: "s9" })(),
	};
	const bridge = new SlackBridge({
		context,
		handlers,
		focused: () => false,
		fetch: (async (path: string, init?: { body?: unknown }) => {
			calls.push({ path, ...(init?.body ? { body: init.body } : {}) });
			if (path === "/v1/slack/me")
				return {
					available: true,
					linked: { slackUserId: "U1" },
					policy: { notifications: true, approvals: true, remoteControl: true },
					prefs: {
						approvals: true,
						remoteControl: true,
						notify: { done: true, plan: false },
					},
					...me,
				};
			return {};
		}) as never,
		sleep: async () => undefined,
	});
	return { bridge, calls, done };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("HitchQuill in Slack, on this computer", () => {
	it("says which events are worth a message", () => {
		expect(slackNotice({ type: "done" })).toEqual({
			kind: "done",
			text: "finished.",
		});
		expect(slackNotice({ type: "done", cancelled: true })).toBeUndefined();
		expect(
			slackNotice({
				type: "approval_request",
				requestId: "q1",
				command: "rm",
				args: ["-rf", "build"],
			}),
		).toMatchObject({
			kind: "approval",
			approval: { requestId: "q1", summary: "rm -rf build" },
		});
		expect(slackNotice({ type: "text", text: "hi" })).toBeUndefined();
	});

	it("finds a running chat by a few words", () => {
		const chats = [{ title: "Fix the flaky test" }, { title: "Write docs" }];
		expect(matchChat(chats, "the flaky one")?.title).toBe("Fix the flaky test");
		expect(matchChat(chats, "docs")?.title).toBe("Write docs");
		expect(matchChat(chats, "deploy")).toBeUndefined();
	});

	it("tells the server about a finished chat and an approval, with its title", async () => {
		const { bridge, calls } = setup();
		bridge.onRun({
			folder: "/work/web-app",
			sessionId: "s1",
			runId: "r1",
			event: { type: "text" },
		});
		bridge.onRun({
			folder: "/work/web-app",
			sessionId: "s1",
			runId: "r1",
			event: {
				type: "approval_request",
				requestId: "q1",
				reason: "run a command",
			},
		});
		bridge.onRun({
			folder: "/work/web-app",
			sessionId: "s1",
			runId: "r1",
			event: { type: "plan_proposal" },
		});
		bridge.onRun({
			folder: "/work/web-app",
			sessionId: "s1",
			runId: "r1",
			event: { type: "done" },
		});
		await flush();
		const notes = calls.filter((call) => call.path === "/v1/slack/notify");
		expect(notes.map((note) => (note.body as { kind: string }).kind)).toEqual([
			"approval",
			"done",
		]);
		expect(notes[0]?.body).toMatchObject({
			title: "Fix the flaky test",
			placeName: "Mac",
			placeKind: "computer",
			away: true,
			approval: { requestId: "q1", runId: "r1" },
		});
	});

	it("does Slack's requests with the browser's handlers", async () => {
		const { bridge, calls, done } = setup();
		bridge.onRun({
			folder: "/work/web-app",
			sessionId: "s1",
			runId: "r1",
			event: { type: "text" },
		});
		await bridge.work({ id: "c1", kind: "status", input: {} });
		expect(calls.at(-1)).toEqual({
			path: "/v1/slack/inbox/c1",
			body: {
				ok: true,
				result: {
					chats: [
						{
							title: "Fix the flaky test",
							folder: "web-app",
							state: "working",
						},
					],
				},
			},
		});
		await bridge.work({ id: "c2", kind: "stop", input: { chat: "flaky" } });
		expect(
			done.find((call) => call.kind === "chat.stop")?.params,
		).toMatchObject({
			folder: "/work/web-app",
			sessionId: "s1",
			runId: "r1",
		});
		await bridge.work({ id: "c3", kind: "stop", input: { chat: "deploy" } });
		expect(calls.at(-1)?.body).toMatchObject({ ok: false });
		await bridge.work({
			id: "c4",
			kind: "start",
			input: { folder: "web app", prompt: "fix the build" },
		});
		expect(calls.at(-1)?.body).toMatchObject({
			ok: false,
			error: expect.stringContaining("No project"),
		});
		await bridge.work({
			id: "c5",
			kind: "start",
			input: { folder: "web-app", prompt: "fix the build" },
		});
		expect(calls.at(-1)?.body).toEqual({
			ok: true,
			result: { sessionId: "s9", title: "fix the build", folder: "web-app" },
		});
		expect(
			done.filter((call) => call.kind === "chat.send").at(-1)?.params,
		).toEqual({
			folder: "/work/web-app",
			sessionId: "s9",
			prompt: "fix the build",
		});
		await bridge.work({
			id: "c6",
			kind: "decide",
			input: {
				sessionId: "s1",
				runId: "r1",
				requestId: "q1",
				decision: "approve",
			},
		});
		expect(done.at(-1)).toEqual({
			kind: "chat.decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: "q1",
				decision: "approve",
			},
		});
	});

	it("sends nothing until the person linked Slack", async () => {
		const { bridge, calls } = setup({ linked: null });
		bridge.onRun({ sessionId: "s1", runId: "r1", event: { type: "done" } });
		await flush();
		expect(calls.some((call) => call.path === "/v1/slack/notify")).toBe(false);
	});
});
