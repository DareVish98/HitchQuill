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
		client: async () => ({
			getSession: async () => ({
				messages: [
					{
						role: "user",
						content: "review it",
						metadata: { model: "chat-model" },
					},
					{
						role: "assistant",
						content: "Looking.",
						toolRequest: { tool: "x" },
					},
					{ role: "assistant", content: "Two issues: the retry never ends." },
					{
						role: "assistant",
						content: "thinking",
						metadata: { reasoning: true },
					},
				],
			}),
		}),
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
		"chat.send": me.sendFails
			? handler(
					(input) => input,
					async (params: Record<string, unknown>) => {
						done.push({ kind: "chat.send", params });
						throw new Error(String(me.sendFails));
					},
				)
			: record("chat.send", { runId: "r9" })(),
		"chat.delete": record("chat.delete", { deleted: true })(),
		...("chatGet" in me
			? { "chat.get": record("chat.get", me.chatGet)() }
			: {}),
		"chat.create": record("chat.create", { id: "s9" })(),
		"chat.autoTitle": record("chat.autoTitle", { title: "Re-review MR 12" })(),
		"workspace.list": record("workspace.list", {
			cities: [{ key: "a", name: "Atlas", folder: "/work/web-app" }],
			chats: [
				{
					id: "s1",
					title: "Fix the flaky test",
					city: "a",
					folder: "/work/web-app",
					status: "running",
					activityAt: new Date().toISOString(),
				},
			],
		})(),
		...(me.models ? { "chat.models": record("chat.models", me.models)() } : {}),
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
			result: {
				sessionId: "s9",
				title: "fix the build",
				folder: "web-app",
				path: "/work/web-app",
			},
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

	it("starts what someone asked in a channel in Personal, on a real model, and posts the answer", async () => {
		const { bridge, calls, done } = setup({
			models: [{ id: "auto" }, { id: "big-model" }],
		});
		await bridge.work({
			id: "c1",
			kind: "start",
			input: {
				folder: "group/some-repo",
				orHome: true,
				asked: true,
				prompt: "re-review this MR",
				title: "Re-review the MR",
			},
		});
		expect(calls.at(-1)?.body).toMatchObject({
			ok: true,
			result: { sessionId: "s9", title: "Re-review the MR" },
		});
		expect(
			done.filter((call) => call.kind === "chat.send").at(-1)?.params,
		).toEqual({
			sessionId: "s9",
			prompt: "re-review this MR",
			model: "big-model",
		});
		await flush();
		// Named by the model from the request and the thread.
		expect(
			done.find((call) => call.kind === "chat.autoTitle")?.params,
		).toMatchObject({ sessionId: "s9", prompt: "re-review this MR" });
		bridge.onRun({
			sessionId: "s9",
			runId: "r1",
			event: { type: "done" },
		});
		await flush();
		expect(
			calls.filter((call) => call.path === "/v1/slack/notify").at(-1)?.body,
		).toMatchObject({
			kind: "done",
			answer: "Two issues: the retry never ends.",
		});
	});

	it("goes on with a chat its thread names by folder name, on the chat's model", async () => {
		const { bridge, calls, done } = setup();
		await bridge.work({
			id: "c1",
			kind: "say",
			input: {
				folder: "web-app",
				sessionId: "s1",
				text: "also check the tests",
			},
		});
		expect(calls.at(-1)?.body).toMatchObject({ ok: true });
		expect(
			done.filter((call) => call.kind === "chat.send").at(-1)?.params,
		).toEqual({
			folder: "/work/web-app",
			sessionId: "s1",
			prompt: "also check the tests",
			model: "chat-model",
		});
	});

	it("leaves no empty chat behind when the first message can't be sent", async () => {
		const { bridge, calls, done } = setup({
			sendFails: "provider discovery returned 401",
		});
		await bridge.work({
			id: "c1",
			kind: "start",
			input: { folder: "personal", orHome: true, prompt: "how's it going?" },
		});
		expect(calls.at(-1)?.body).toMatchObject({
			ok: false,
			error: expect.stringContaining("401"),
		});
		expect(done.find((call) => call.kind === "chat.delete")?.params).toEqual({
			sessionId: "s9",
		});
	});

	it("says a chat is gone only when it is not here", async () => {
		const gone = setup({ chatGet: null });
		await gone.bridge.work({
			id: "c1",
			kind: "say",
			input: { sessionId: "s1", text: "hi" },
		});
		expect(gone.calls.at(-1)?.body).toMatchObject({
			ok: false,
			error: expect.stringContaining("not here any more"),
		});
		expect(gone.done.some((call) => call.kind === "chat.send")).toBe(false);
		const failing = setup({ chatGet: { id: "s1" }, sendFails: "no model" });
		await failing.bridge.work({
			id: "c2",
			kind: "say",
			input: { sessionId: "s1", text: "hi" },
		});
		expect(failing.calls.at(-1)?.body).toMatchObject({
			ok: false,
			error: expect.not.stringContaining("not here any more"),
		});
	});

	it("gives the person's DM chat what HitchQuill shows right now", async () => {
		const { bridge, done } = setup();
		await bridge.work({
			id: "c1",
			kind: "start",
			input: {
				folder: "personal",
				orHome: true,
				asked: true,
				prompt: "How's it going?",
				instructions: "Talk with them from Slack.",
				title: "HitchQuill in Slack",
				keepTitle: true,
			},
		});
		const firstSend = done.filter((call) => call.kind === "chat.send").at(-1)
			?.params as {
			prompt: string;
			files: Array<{ name: string; content: string }>;
		};
		// The message is what they wrote; the rest goes beside it, as a file.
		expect(firstSend.prompt).toBe("How's it going?");
		const first = firstSend.files[0]?.content ?? "";
		expect(firstSend.files[0]?.name).toBe("HitchQuill right now.md");
		expect(first).toContain("Talk with them from Slack");
		expect(first).toContain("What HitchQuill shows right now");
		expect(first).toContain("Fix the flaky test");
		// It keeps the name it was given.
		await flush();
		expect(done.some((call) => call.kind === "chat.autoTitle")).toBe(false);
		await bridge.work({
			id: "c2",
			kind: "say",
			input: {
				sessionId: "s9",
				text: "and now?",
				dmChat: true,
				asked: "and now?",
			},
		});
		const nextSend = done.filter((call) => call.kind === "chat.send").at(-1)
			?.params as { prompt: string; files: Array<{ content: string }> };
		expect(nextSend.prompt).toBe("and now?");
		expect(nextSend.files[0]?.content).toContain("Fix the flaky test");
	});

	it("runs Slack chats on the model and effort chosen for them", async () => {
		const { bridge, done } = setup({
			models: [{ id: "auto" }, { id: "small-model" }, { id: "big-model" }],
			prefs: {
				approvals: true,
				remoteControl: true,
				notify: { done: true },
				model: "big-model",
				effort: "high",
			},
		});
		await bridge.work({
			id: "c1",
			kind: "start",
			input: { folder: "personal", orHome: true, asked: true, prompt: "hi" },
		});
		expect(
			done.filter((call) => call.kind === "chat.send").at(-1)?.params,
		).toMatchObject({ model: "big-model", effort: "high" });
		// A message to a chat goes on with the chosen model, not the chat's.
		await bridge.work({
			id: "c2",
			kind: "say",
			input: { folder: "web-app", sessionId: "s1", text: "more" },
		});
		expect(
			done.filter((call) => call.kind === "chat.send").at(-1)?.params,
		).toMatchObject({ model: "big-model", effort: "high" });
	});

	it("uses the usual model when the chosen one isn't on this computer", async () => {
		const { bridge, done } = setup({
			models: [{ id: "auto" }, { id: "small-model" }],
			prefs: { remoteControl: true, model: "gone-model", effort: "high" },
		});
		await bridge.work({
			id: "c1",
			kind: "start",
			input: { folder: "personal", orHome: true, asked: true, prompt: "hi" },
		});
		const sent = done
			.filter((call) => call.kind === "chat.send")
			.at(-1)?.params;
		expect(sent).toMatchObject({ model: "small-model" });
		expect(sent).not.toHaveProperty("effort");
	});

	it("approves by words: the one chat waiting, or the one named", async () => {
		const { bridge, calls, done } = setup();
		const ask = (sessionId: string, runId: string, requestId: string) =>
			bridge.onRun({
				sessionId,
				runId,
				event: {
					type: "approval_request",
					requestId,
					command: "rm",
					args: ["-rf", "build"],
				},
			});
		await bridge.work({
			id: "d0",
			kind: "decide",
			input: { decision: "approve" },
		});
		expect(calls.at(-1)?.body).toEqual({ ok: true, result: { none: true } });
		ask("s1", "r1", "q1");
		await bridge.work({
			id: "d1",
			kind: "decide",
			input: { decision: "approve" },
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
		expect(calls.at(-1)?.body).toEqual({
			ok: true,
			result: { title: "Fix the flaky test", summary: "rm -rf build" },
		});
		// Answered: nothing is waiting any more.
		await bridge.work({
			id: "d2",
			kind: "decide",
			input: { decision: "deny" },
		});
		expect(calls.at(-1)?.body).toEqual({ ok: true, result: { none: true } });
		ask("s1", "r1", "q2");
		ask("s2", "r2", "q3");
		await bridge.work({
			id: "d3",
			kind: "decide",
			input: { decision: "deny" },
		});
		expect(calls.at(-1)?.body).toMatchObject({
			ok: false,
			error: expect.stringContaining("2 chats are waiting"),
		});
		await bridge.work({
			id: "d4",
			kind: "decide",
			input: { decision: "deny", chat: "docs" },
		});
		expect(done.at(-1)?.params).toMatchObject({
			sessionId: "s2",
			requestId: "q3",
			decision: "deny",
		});
		// From a chat's thread: that chat only.
		await bridge.work({
			id: "d5",
			kind: "decide",
			input: { decision: "approve", sessionId: "s1" },
		});
		expect(done.at(-1)?.params).toMatchObject({
			sessionId: "s1",
			requestId: "q2",
		});
		// An answer given in HitchQuill clears it too.
		ask("s2", "r2", "q4");
		bridge.onRun({ sessionId: "s2", runId: "r2", event: { type: "approval" } });
		await bridge.work({
			id: "d6",
			kind: "decide",
			input: { decision: "approve" },
		});
		expect(calls.at(-1)?.body).toEqual({ ok: true, result: { none: true } });
	});

	it("sends nothing until the person linked Slack", async () => {
		const { bridge, calls } = setup({ linked: null });
		bridge.onRun({ sessionId: "s1", runId: "r1", event: { type: "done" } });
		await flush();
		expect(calls.some((call) => call.path === "/v1/slack/notify")).toBe(false);
	});
});

describe("HitchQuill in Slack, listening", () => {
	it("asks again soon after a blip, and a slow request does not hold up the next", async () => {
		const slept: number[] = [];
		const answered: string[] = [];
		let meCalls = 0;
		let inboxCalls = 0;
		const context = {
			settings: { get: () => "place-1", set: async () => undefined },
			environment: { kind: "computer", name: "Mac" },
			folders: async () => [{ path: "/home", name: "Personal", home: true }],
		} as unknown as HostContext;
		const never = new Promise<never>(() => undefined);
		const handlers: Handlers = {
			"chat.list": handler(
				(input) => input,
				async () => [{ id: "s1", title: "Fix the flaky test" }],
			),
			// The stop never ends here; the status after it is answered anyway.
			"chat.stop": handler(
				(input) => input,
				() => never,
			),
			"workspace.list": handler(
				(input) => input,
				async () => ({
					cities: [{ key: "a", name: "Atlas", folder: "/home" }],
					chats: [
						{
							id: "s1",
							title: "Fix the flaky test",
							city: "a",
							folder: "/home",
							status: "running",
							activityAt: new Date().toISOString(),
						},
					],
				}),
			),
		};
		const bridge: SlackBridge = new SlackBridge({
			context,
			handlers,
			focused: () => false,
			fetch: (async (path: string, init?: { body?: unknown }) => {
				if (path === "/v1/slack/me") {
					meCalls++;
					// The first look fails, as when a sign-in is being renewed.
					if (meCalls === 1) throw new Error("502");
					return {
						available: true,
						linked: { slackUserId: "U1" },
						policy: { approvals: true, remoteControl: true },
						prefs: { approvals: true, remoteControl: true },
					};
				}
				if (path === "/v1/slack/inbox") {
					inboxCalls++;
					if (inboxCalls > 1) {
						bridge.stop();
						return { commands: [] };
					}
					return {
						commands: [
							{ id: "c1", kind: "stop", input: { chat: "flaky" } },
							{ id: "c2", kind: "status", input: {} },
						],
					};
				}
				if (path.startsWith("/v1/slack/inbox/"))
					answered.push(`${path} ${JSON.stringify(init?.body)}`);
				return {};
			}) as never,
			sleep: async (ms: number) => {
				slept.push(ms);
			},
		});
		// A chat running here, for the stop to find.
		bridge.onRun({
			sessionId: "s1",
			runId: "r1",
			folder: "/home",
			event: { type: "text" },
		});
		bridge.start();
		await flush();
		await flush();
		// Asked again in seconds, not minutes.
		expect(slept[0]).toBeLessThan(10_000);
		expect(meCalls).toBeGreaterThanOrEqual(2);
		expect(
			answered.map((line) => line.split(" ")[0]),
			answered.join("\n"),
		).toEqual(["/v1/slack/inbox/c2"]);
	});
});
