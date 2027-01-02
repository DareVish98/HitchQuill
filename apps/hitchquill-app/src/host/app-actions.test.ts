import { describe, expect, it, vi } from "vitest";
import {
	AppActions,
	alwaysAsks,
	answerAppAction,
	answerChatListOp,
	kindOf,
	listText,
	overviewText,
} from "./app-actions.js";
import { RequestError } from "./check.js";
import { allHandlers } from "./index.js";
import { type Handlers, type HostContext, handler } from "./types.js";

describe("what a chat may do in the app", () => {
	it("reads, acts, and leaves the person's own to them", () => {
		expect(kindOf("workspace.list")).toBe("read");
		expect(kindOf("hitchquill.overview")).toBe("read");
		expect(kindOf("scheduled.snapshot")).toBe("read");
		expect(kindOf("chat.rename")).toBe("act");
		expect(kindOf("hitchquill.startChat")).toBe("act");
		expect(kindOf("workspace.archive")).toBe("act");
		for (const name of [
			"chat.decide",
			"headquarters.decide",
			"orchestrations.answer",
			"chat.answer",
			"library.approve",
			"library.deny",
			"library.signinToken",
			"library.setMcpToken",
			"headquarters.follow",
			"probe.filesDialog",
		])
			expect([name, kindOf(name)]).toEqual([name, "refused"]);
		// Everything else a person does is the agent's too.
		for (const name of [
			"library.signinAddCustom",
			"library.slack.link",
			"account.signOut",
			"account.quit",
			"account.provider.save",
			"app.update.install",
			"admin.call",
			"library.trustSkill",
			"account.setThemeColours",
			"scheduled.chooseFiles",
		])
			expect([name, kindOf(name)]).toEqual([name, "act"]);
		expect(kindOf("app.update.state")).toBe("read");
		expect(kindOf("library.slack.state")).toBe("read");
		expect(kindOf("admin.status")).toBe("read");
	});

	it("always asks before raising permissions, quitting or admin", () => {
		expect(alwaysAsks("chat.send", { permissionMode: "unrestricted" })).toBe(
			true,
		);
		expect(alwaysAsks("chat.permission", { mode: "bypass" })).toBe(true);
		expect(alwaysAsks("chat.send", { permissionMode: "acceptEdits" })).toBe(
			false,
		);
		expect(alwaysAsks("account.quit", {})).toBe(true);
		expect(alwaysAsks("admin.call", {})).toBe(true);
		expect(alwaysAsks("chat.rename", {})).toBe(false);
	});

	it("lists every real request it may use, and none of the person's own", () => {
		const text = listText(allHandlers(), undefined, { sessionId: "s1" });
		expect(text).toContain("sessionId s1 (Personal)");
		expect(text).toContain("hitchquill.overview [read]");
		expect(text).toContain("chat.rename [act]");
		expect(text).toContain("orchestrations.start [act]");
		expect(text).not.toContain("chat.decide");
		expect(text).not.toContain("library.signinToken");
		expect(text).toContain("account.quit [act]");
		// Every request described is one the app has (or one made here).
		for (const line of text.split("\n"))
			if (/^\S+ \[(read|act)\]/.test(line)) {
				const name = line.split(" ")[0] as string;
				if (!name.startsWith("hitchquill."))
					expect([name, Boolean(allHandlers()[name])]).toEqual([name, true]);
			}
		expect(
			listText(allHandlers(), "scheduled", { sessionId: "s1" }),
		).not.toContain("chat.rename");
	});
});

describe("the overview", () => {
	const now = Date.parse("2026-12-30T12:00:00Z");
	const at = (minutes: number) =>
		new Date(now - minutes * 60_000).toISOString();
	it("leaves out the chat asking and archived chats that wait on nobody", () => {
		const chat = (id: string, extra = {}) => ({
			id,
			title: id,
			city: "p",
			folder: "/home/me",
			status: "running",
			activityAt: at(1),
			...extra,
		});
		const text = overviewText(
			{
				cities: [
					{ key: "p", name: "Personal", folder: "/home/me", personal: true },
				],
				chats: [
					chat("asking"),
					chat("slack-thread"),
					chat("slack-asks", { needsAction: true, ask: "Merge it?" }),
					chat("real"),
				],
				archived: ["slack-thread", "slack-asks"],
			},
			{ self: "asking" },
			8,
			now,
		);
		expect(text).toMatch(/Running \(1\):\n- "real"/);
		expect(text).toContain('"slack-asks"');
		expect(text).not.toContain('"asking"');
		expect(text).not.toContain('"slack-thread"');
	});

	it("says what runs, waits, failed and finished, across projects", () => {
		const text = overviewText(
			{
				cities: [
					{ key: "p", name: "Personal", folder: "/home/me", personal: true },
					{ key: "a", name: "Atlas", folder: "/src/atlas" },
				],
				chats: [
					{
						id: "c1",
						title: "Fix the build",
						city: "a",
						folder: "/src/atlas",
						status: "running",
						activityAt: at(2),
					},
					{
						id: "c2",
						title: "Deploy",
						city: "a",
						folder: "/src/atlas",
						status: "waiting",
						needsAction: true,
						ask: "Run kubectl apply?",
						activityAt: at(5),
					},
					{
						id: "c3",
						title: "Report",
						city: "p",
						folder: "/home/me",
						status: "failed",
						error: "provider 404",
						activityAt: at(90),
					},
					{
						id: "c4",
						title: "Notes",
						city: "p",
						folder: "/home/me",
						status: "completed",
						activityAt: at(300),
					},
					{
						id: "c5",
						title: "Old",
						city: "p",
						folder: "/home/me",
						status: "completed",
						activityAt: at(60 * 24 * 9),
					},
				],
				archived: [],
			},
			{
				working: 1,
				scheduled: {
					tasks: [
						{
							id: "t1",
							name: "Daily digest",
							when: "Every day at 9:00",
							enabled: true,
							last: {
								status: "completed",
								finishedAt: at(120),
								result: "All green.",
							},
						},
					],
				},
				orchestrations: {
					items: [{ id: "o1", title: "Migrate", status: "running" }],
				},
			},
			8,
			now,
		);
		expect(text).toContain("Atlas (folder /src/atlas)");
		expect(text).toMatch(
			/Waiting on the user \(1\):\n- "Deploy" · Atlas · 5m ago · asks: Run kubectl apply\?/,
		);
		expect(text).toMatch(
			/Running \(1\):\n- "Fix the build" · Atlas · 2m ago · id c1 · folder \/src\/atlas/,
		);
		expect(text).toMatch(
			/Failed in the last week \(1\):\n- "Report" · Personal · 2h ago · error: provider 404 · id c3/,
		);
		expect(text).toContain('"Notes" · Personal · 5h ago');
		expect(text).not.toContain('"Old"');
		expect(text).toContain(
			'"Daily digest" · Every day at 9:00 · last: completed 2h ago',
		);
		expect(text).toContain("answered: All green.");
		expect(text).toContain('"Migrate" · running · id o1');
	});
});

function fakeHandlers(calls: string[]): Handlers {
	return {
		"chat.rename": handler(
			(input) => {
				if (typeof input.title !== "string")
					throw new RequestError("title is required");
				return { sessionId: String(input.sessionId), title: input.title };
			},
			(params) => {
				calls.push(`rename ${params.sessionId} ${params.title}`);
				return { title: params.title };
			},
		),
		"library.signinEdit": handler(
			(input) => input,
			(params) => {
				calls.push(`edit ${JSON.stringify(params)}`);
				return {};
			},
		),
		"chat.decide": handler(
			() => ({}),
			() => {
				calls.push("decided");
				return {};
			},
		),
		"workspace.archive": handler(
			(input) => input,
			(params) => {
				calls.push(`archive ${JSON.stringify(params)}`);
				return {};
			},
		),
		"workspace.pin": handler(
			(input) => input,
			(params) => {
				calls.push(`pin ${JSON.stringify(params)}`);
				return {};
			},
		),
	};
}

describe("answering the agent", () => {
	const context = {} as HostContext;
	const chat = { sessionId: "s1" };

	it("checks, then runs what the check allowed", async () => {
		const calls: string[] = [];
		const handlers = fakeHandlers(calls);
		const check = JSON.parse(
			await answerAppAction(
				handlers,
				context,
				{
					type: "app_action_request",
					requestId: "r1",
					phase: "check",
					name: "chat.rename",
					args: { sessionId: "c1", title: "Better" },
				},
				chat,
			),
		);
		expect(check).toMatchObject({ kind: "act" });
		// In the person's words, not the request's name and ids.
		expect(check.summary).toBe('Rename a chat to "Better".');
		expect(calls).toEqual([]);
		const ran = await answerAppAction(
			handlers,
			context,
			{
				type: "app_action_request",
				requestId: "r1",
				phase: "run",
				name: "chat.rename",
				args: { sessionId: "c1", title: "Better" },
			},
			chat,
		);
		expect(JSON.parse(ran)).toEqual({ title: "Better" });
		expect(calls).toEqual(["rename c1 Better"]);
	});

	it("refuses the person's own, a read-only mode's change, and bad fields", async () => {
		const calls: string[] = [];
		const handlers = fakeHandlers(calls);
		const ask = async (
			phase: "check" | "run",
			name: string,
			args = {},
			readOnly = false,
		) =>
			answerAppAction(
				handlers,
				context,
				{
					type: "app_action_request",
					requestId: "r",
					phase,
					name,
					args,
					readOnly,
				},
				chat,
			);
		expect(JSON.parse(await ask("check", "chat.decide"))).toMatchObject({
			kind: "refused",
		});
		expect(await ask("run", "chat.decide")).toContain("not the agent's to do");
		expect(
			JSON.parse(
				await ask(
					"check",
					"chat.rename",
					{ sessionId: "c1", title: "x" },
					true,
				),
			),
		).toMatchObject({ kind: "refused" });
		expect(JSON.parse(await ask("check", "nope.nothing"))).toMatchObject({
			error: expect.stringContaining("No request"),
		});
		expect(await ask("run", "chat.rename", { sessionId: "c1" })).toBe(
			"The request was refused: title is required",
		);
		// A sign-in may be renamed, but its token is never typed in a chat.
		const edit = { id: "11111111-1111-1111-1111-111111111111", token: "t" };
		expect(
			JSON.parse(await ask("check", "library.signinEdit", edit)),
		).toMatchObject({ kind: "refused" });
		expect(await ask("run", "library.signinEdit", edit)).toContain(
			"not the agent's to do",
		);
		expect(calls).toEqual([]);
		expect(
			JSON.parse(
				await ask("check", "library.signinEdit", { id: edit.id, name: "w" }),
			),
		).toMatchObject({ kind: "act" });
	});

	it("keeps the sidebar's own state for ChatTask", async () => {
		const calls: string[] = [];
		const handlers = fakeHandlers(calls);
		expect(
			await answerChatListOp(handlers, context, {
				op: "archive",
				chatId: "c1",
			}),
		).toContain("archived");
		expect(
			await answerChatListOp(handlers, context, { op: "unpin", chatId: "c1" }),
		).toContain("unpinned");
		expect(calls).toEqual([
			'archive {"sessionIds":["c1"],"archived":true}',
			'pin {"sessionId":"c1","pinned":false}',
		]);
	});

	it("answers each request once, through the chat's daemon", async () => {
		const answerAppView = vi.fn(async () => ({ accepted: true }));
		const host = {
			client: async () => ({ answerAppView }),
		} as unknown as HostContext;
		const actions = new AppActions(fakeHandlers([]), () => host);
		const payload = {
			folder: "/src/atlas",
			sessionId: "s1",
			runId: "run1",
			event: { type: "app_action_request", requestId: "q1", phase: "list" },
		};
		actions.onRun(payload);
		actions.onRun(payload);
		actions.onRun({
			sessionId: "s1",
			runId: "run1",
			event: { type: "text_delta" },
		});
		await vi.waitFor(() => expect(answerAppView).toHaveBeenCalledTimes(1));
		expect(answerAppView.mock.calls[0]).toEqual([
			expect.objectContaining({
				sessionId: "s1",
				runId: "run1",
				requestId: "q1",
				text: expect.stringContaining("sessionId s1, folder /src/atlas"),
			}),
		]);
	});
});
