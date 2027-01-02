import { describe, expect, it } from "vitest";
import {
	chatHandlers,
	checkAnswer,
	checkDecision,
	checkFile,
	checkImage,
	checkPlan,
	checkSend,
	modelList,
	openPayload,
	promptParams,
} from "./chat.js";
import { RequestError } from "./check.js";
import { dispatch } from "./dispatch.js";
import type { HostContext } from "./types.js";

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

describe("checkSend", () => {
	it("keeps the fields the daemon needs and drops the rest", () => {
		const params = checkSend({
			sessionId: "s1",
			prompt: "Fix the test",
			model: "auto",
			effort: "high",
			permissionMode: "review",
			delivery: "after_run",
			plan: true,
			extra: "dropped",
		});
		expect(params).toMatchObject({
			sessionId: "s1",
			prompt: "Fix the test",
			effort: "high",
			permissionMode: "review",
			delivery: "after_run",
			plan: true,
			images: [],
			files: [],
		});
		expect(params).not.toHaveProperty("extra");
	});

	it("refuses an empty prompt unless something is attached", () => {
		expect(() => checkSend({ sessionId: "s1", prompt: "" })).toThrow(
			RequestError,
		);
		expect(
			checkSend({
				sessionId: "s1",
				prompt: "",
				files: [{ name: "notes.txt", content: "hello" }],
			}).files,
		).toHaveLength(1);
	});

	it("refuses unknown modes, efforts and deliveries", () => {
		const base = { sessionId: "s1", prompt: "hi" };
		expect(() => checkSend({ ...base, permissionMode: "root" })).toThrow();
		expect(() => checkSend({ ...base, effort: "huge" })).toThrow();
		expect(() => checkSend({ ...base, delivery: "now" })).toThrow();
		expect(() => checkSend({ ...base, sessionId: "../x" })).toThrow();
	});

	it("caps how many pictures travel", () => {
		const image = { id: "i1", mimeType: "image/png", dataBase64: PNG };
		expect(() =>
			checkSend({
				sessionId: "s1",
				prompt: "hi",
				images: Array.from({ length: 11 }, () => image),
			}),
		).toThrow();
	});
});

describe("checkImage and checkFile", () => {
	it("takes a picture with a known type and base64 data", () => {
		expect(
			checkImage(
				{ id: "i1", mimeType: "image/png", dataBase64: PNG, name: "a.png" },
				"image",
			),
		).toMatchObject({ id: "i1", mimeType: "image/png", name: "a.png" });
		expect(() =>
			checkImage(
				{ id: "i1", mimeType: "image/png", dataBase64: "<b>" },
				"image",
			),
		).toThrow("not a picture");
		expect(() =>
			checkImage({ id: "i1", mimeType: "text/html", dataBase64: PNG }, "image"),
		).toThrow();
	});

	it("takes a file's name and words, never a path", () => {
		expect(checkFile({ name: "notes.txt", content: "" }, "file")).toEqual({
			name: "notes.txt",
			content: "",
		});
		for (const name of ["../etc/passwd", "/etc/hosts", "a\\b", ".env"])
			expect(() => checkFile({ name, content: "x" }, "file")).toThrow(
				"not a file name",
			);
	});
});

describe("promptParams", () => {
	it("lets HitchQuill pick for auto and starts by accepting edits", () => {
		const params = promptParams(
			checkSend({
				sessionId: "s1",
				prompt: "hi",
				model: "auto",
				effort: "low",
			}),
		);
		expect(params.model).toBeUndefined();
		expect(params.reasoningEffort).toBeUndefined();
		expect(params.permissionMode).toBe("acceptEdits");
	});

	it("passes a chosen model, effort, plan mode and attachments", () => {
		const params = promptParams(
			checkSend({
				sessionId: "s1",
				prompt: "hi",
				model: "fast-model",
				effort: "high",
				plan: true,
				clientMessageId: "m1",
				files: [{ name: "notes.txt", content: "hello" }],
			}),
		);
		expect(params).toMatchObject({
			model: "fast-model",
			reasoningEffort: "high",
			mode: "plan",
			clientMessageId: "m1",
			runId: "m1",
		});
		expect(params.context?.[0]).toMatchObject({
			path: "notes.txt",
			content: "hello",
			source: "attachment",
		});
	});
});

describe("checkDecision", () => {
	const base = { sessionId: "s1", runId: "r1", requestId: "q1" };

	it("fills the choice from the decision", () => {
		expect(checkDecision({ ...base, decision: "approve" }).choice).toBe(
			"this-time",
		);
		expect(checkDecision({ ...base, decision: "deny" }).choice).toBe("deny");
	});

	it("takes an edited message, grant minutes and an always-allow grant", () => {
		const checked = checkDecision({
			...base,
			decision: "approve",
			choice: "always",
			editedMessage: "Shorter",
			grantMinutes: 60,
			grant: { commandPattern: "pnpm test", effects: ["execute"] },
		});
		expect(checked).toMatchObject({
			choice: "always",
			editedMessage: "Shorter",
			grantMinutes: 60,
			grant: { commandPattern: "pnpm test", effects: ["execute"] },
		});
	});

	it("refuses grant minutes out of range and unknown effects", () => {
		expect(() =>
			checkDecision({ ...base, decision: "approve", grantMinutes: 1 }),
		).toThrow();
		expect(() =>
			checkDecision({ ...base, decision: "approve", grantMinutes: 9999 }),
		).toThrow();
		expect(() =>
			checkDecision({
				...base,
				decision: "approve",
				grant: { commandPattern: "x", effects: ["root"] },
			}),
		).toThrow();
		expect(() => checkDecision({ ...base, decision: "maybe" })).toThrow();
	});
});

describe("checkAnswer and checkPlan", () => {
	const base = { sessionId: "s1", runId: "r1", requestId: "q1" };

	it("takes a typed answer or answers by question", () => {
		expect(checkAnswer({ ...base, answer: "  Engineers " }).answer).toBe(
			"Engineers",
		);
		expect(
			checkAnswer({
				...base,
				answers: { audience: "Engineers", sections: ["Welcome", "Checklist"] },
			}).answers,
		).toEqual({ audience: "Engineers", sections: ["Welcome", "Checklist"] });
	});

	it("refuses an empty answer and bad keys", () => {
		expect(() => checkAnswer({ ...base, answer: " " })).toThrow("empty");
		expect(() => checkAnswer({ ...base, answers: { "a b": "x" } })).toThrow();
	});

	it("takes the three plan decisions only", () => {
		for (const decision of ["approve", "reject", "reply"])
			expect(
				checkPlan({
					sessionId: "s1",
					requestId: "p1",
					decision,
					feedback: "ok",
				}).decision,
			).toBe(decision);
		expect(() =>
			checkPlan({ sessionId: "s1", requestId: "p1", decision: "split" }),
		).toThrow();
	});
});

describe("openPayload", () => {
	const session = {
		id: "s1",
		title: "Fix the test",
		createdAt: "2026-12-01T10:00:00.000Z",
		updatedAt: "2026-12-01T11:00:00.000Z",
		messages: [
			{ id: "m1", role: "user", content: "Fix it", runId: "r1" },
			{
				id: "m2",
				role: "user",
				content: "wake up",
				runId: "r2",
				metadata: { hidden: true },
			},
			{
				id: "m3",
				role: "assistant",
				content: "half",
				runId: "r2",
				metadata: { partial: true },
			},
			{
				id: "m4",
				role: "assistant",
				content: "",
				runId: "r1",
				toolRequest: {
					id: "t1",
					tool: "task",
					arguments: { description: "Read the docs", prompt: "Read every doc" },
				},
			},
		],
		runs: [
			{ id: "r1", status: "completed", startedAt: "2026-12-01T10:00:00.000Z" },
			{ id: "r2", status: "running", startedAt: "2026-12-01T10:30:00.000Z" },
		],
		compactions: [
			{ createdAt: "2026-12-01T10:20:00.000Z", estimatedTokens: 4000 },
			{ createdAt: "2026-12-01T10:21:00.000Z", estimatedTokens: 4000 },
			{
				createdAt: "2026-12-01T10:22:00.000Z",
				estimatedTokens: 3000,
				status: "preview",
			},
		],
		historySegments: [{ id: "h1" }],
		steeringQueue: [{ id: "q1", prompt: "after" }],
	};

	it("leaves out hidden wake-ups and a live run's half-written text", () => {
		const payload = openPayload(session as never);
		expect(payload.messages.map((message) => message.id)).toEqual(["m1", "m4"]);
		expect(payload.activeRunId).toBe("r2");
		expect(payload.lastStatus).toBe("running");
		expect(payload.hasOlder).toBe(true);
		expect(payload.queue).toHaveLength(1);
	});

	it("shows a run copied mid-turn from another place as stopped", () => {
		const copied = {
			...session,
			runs: [
				session.runs[0],
				{
					id: "r2",
					status: "running",
					startedAt: "2026-12-01T10:30:00.000Z",
					updatedAt: "2026-12-01T10:31:00.000Z",
				},
			],
		};
		const later = Date.parse("2026-12-01T12:00:00.000Z");
		const payload = openPayload(copied as never, [], {
			running: false,
			now: later,
		});
		expect(payload.activeRunId).toBeUndefined();
		expect(payload.lastStatus).toBe("interrupted");
		expect(payload.runs.map((run) => run.status)).toEqual([
			"completed",
			"interrupted",
		]);
		// Its half-written reply is what there is of it: shown.
		expect(payload.messages.map((message) => message.id)).toEqual([
			"m1",
			"m3",
			"m4",
		]);
		// Still moving, or running here: it is going.
		const soon = Date.parse("2026-12-01T10:35:00.000Z");
		expect(
			openPayload(copied as never, [], { running: false, now: soon })
				.activeRunId,
		).toBe("r2");
		expect(
			openPayload(copied as never, [], { running: true, now: later })
				.activeRunId,
		).toBe("r2");
	});

	it("shows a sub-agent another place ran, that stopped moving, as stopped", () => {
		const later = Date.parse("2026-12-01T12:00:00.000Z");
		const runs = [
			{
				id: "a1",
				sessionId: "s1",
				objective: "Elsewhere",
				status: "running",
				updatedAt: "2026-12-01T10:31:00.000Z",
			},
			{
				id: "a2",
				sessionId: "s1",
				objective: "Here",
				status: "running",
				updatedAt: "2026-12-01T10:31:00.000Z",
			},
		];
		const tasks = openPayload(session as never, runs, {
			synced: new Set(["a1"]),
			now: later,
		}).tasks;
		expect(tasks[0]).toMatchObject({ status: "failed", interrupted: true });
		// This daemon's own sub-agent: it knows how that one stands.
		expect(tasks[1]).toMatchObject({ status: "started" });
	});

	it("keeps one divider per real compaction", () => {
		expect(openPayload(session as never).compactions).toEqual([
			{ createdAt: "2026-12-01T10:20:00.000Z", afterTokens: 4000 },
		]);
	});

	it("names this chat's sub-agents by their task description", () => {
		const tasks = openPayload(session as never, [
			{
				id: "a1",
				sessionId: "s1",
				objective: "Read every doc",
				status: "completed",
				result: "done",
			},
			{
				id: "a2",
				sessionId: "s1",
				objective: "x".repeat(90),
				status: "interrupted",
			},
			{
				id: "a3",
				sessionId: "other",
				objective: "Not ours",
				status: "running",
			},
			{
				id: "a4",
				sessionId: "s1",
				objective: "Answer the user's side question about the work: why?",
			},
		]).tasks;
		expect(tasks.map((task) => task.taskId)).toEqual(["a1", "a2"]);
		expect(tasks[0]).toMatchObject({
			title: "Read the docs",
			status: "completed",
		});
		expect(tasks[1]).toMatchObject({ status: "failed", interrupted: true });
		expect(tasks[1].title.endsWith("…")).toBe(true);
	});
});

describe("modelList", () => {
	it("always offers auto and the fake model only with the fake provider", () => {
		expect(modelList(undefined).map((model) => model.id)).toEqual(["auto"]);
		expect(modelList("fake").map((model) => model.id)).toEqual([
			"auto",
			"deterministic-fake",
		]);
	});
});

describe("chat handlers", () => {
	function setup() {
		const calls: [string, unknown][] = [];
		const settings = new Map<string, unknown>();
		const client = {
			onUnfollowedRunStart() {},
			onLateSessionEvent() {},
			onChildApprovalRequest() {},
			async decideApproval(params: unknown) {
				calls.push(["decideApproval", params]);
				return { ok: true };
			},
			async interruptNow(sessionId: string, runId: string, options: unknown) {
				calls.push(["interruptNow", { sessionId, runId, options }]);
				return { cancelled: true };
			},
			async answerClarification(params: unknown) {
				calls.push(["answerClarification", params]);
				return { ok: true };
			},
		};
		const folders: (string | undefined)[] = [];
		const context: HostContext = {
			async client(folder) {
				folders.push(folder);
				return client as never;
			},
			async folders() {
				return [{ path: "/home", name: "Personal", home: true }];
			},
			send() {},
			settings: {
				get: <T>(key: string) => settings.get(key) as T | undefined,
				async set(key, value) {
					settings.set(key, value);
				},
			},
			async openExternal() {},
			appVersion: "0.0.0",
		};
		const run = (kind: string, fields: Record<string, unknown>) =>
			dispatch(chatHandlers, { kind, ...fields }, context);
		return { calls, settings, folders, run, client };
	}

	describe("taking away a chat that looks empty", () => {
		function chat(over: Record<string, unknown> = {}) {
			const base = setup();
			const deleted: string[] = [];
			let refuse: (error: Error) => void = () => {};
			let started: () => void = () => {};
			const arrived = new Promise<void>((resolve) => {
				started = resolve;
			});
			Object.assign(base.client, {
				async getSession() {
					return { id: "s1", messages: [], runs: [], ...over };
				},
				async pendingInputs() {
					return { items: over.pending ?? [] };
				},
				async deleteSession({ sessionId }: { sessionId: string }) {
					deleted.push(sessionId);
					return { deleted: 1 };
				},
				prompt() {
					started();
					return new Promise((_, reject) => {
						refuse = reject;
					});
				},
			});
			return {
				...base,
				deleted,
				arrived,
				refuse: () => refuse(new Error("no")),
			};
		}
		const fields = { sessionId: "s1", ifEmpty: true };

		it("deletes it when nothing was said", async () => {
			const { run, deleted } = chat();
			expect(await run("chat.delete", fields)).toEqual({ deleted: 1 });
			expect(deleted).toEqual(["s1"]);
		});

		it("keeps it while a message is on its way in", async () => {
			const { run, deleted, arrived, refuse } = chat();
			const send = run("chat.send", { sessionId: "s1", prompt: "hello" });
			const settled = expect(send).rejects.toThrow("no");
			await arrived;
			expect(await run("chat.delete", fields)).toEqual({ deleted: 0 });
			expect(deleted).toEqual([]);
			// The send failed for good: now it is just an empty chat.
			refuse();
			await settled;
			expect(await run("chat.delete", fields)).toEqual({ deleted: 1 });
		});

		it.each([
			["a message", { messages: [{ id: "m1" }] }],
			["a run", { runs: [{ id: "r1" }] }],
			["a waiting message", { pending: [{ id: "p1" }] }],
		])("keeps one with %s", async (_name, over) => {
			const { run, deleted } = chat(over);
			expect(await run("chat.delete", fields)).toEqual({ deleted: 0 });
			expect(deleted).toEqual([]);
		});

		it("still deletes any chat the person asked to delete", async () => {
			const { run } = chat({ messages: [{ id: "m1" }] });
			expect(await run("chat.delete", { sessionId: "s1" })).toEqual({
				deleted: 1,
			});
		});
	});

	it("keeps Make default's model and effort for new chats", async () => {
		const { run } = setup();
		expect(await run("chat.settings", {})).toMatchObject({ defaults: {} });
		expect(
			await run("chat.setDefaults", { model: "big-model", effort: "high" }),
		).toEqual({ model: "big-model", effort: "high" });
		expect(await run("chat.settings", {})).toMatchObject({
			defaults: { model: "big-model", effort: "high" },
		});
		await expect(
			run("chat.setDefaults", { model: "x", effort: "huge" }),
		).rejects.toThrow();
	});

	it("asks no effort levels for Auto", async () => {
		const { run } = setup();
		expect(await run("chat.modelEfforts", { model: "auto" })).toEqual({
			efforts: [],
		});
		await expect(run("chat.modelEfforts", {})).rejects.toThrow();
	});

	it("sends an approval with its grant and keeps the grant time", async () => {
		const { calls, settings, run } = setup();
		await run("chat.decide", {
			folder: "/home",
			sessionId: "s1",
			runId: "r1",
			requestId: "q1",
			decision: "approve",
			choice: "always",
			grantMinutes: 120,
			grant: { commandPattern: "pnpm test" },
		});
		expect(calls[0]).toEqual([
			"decideApproval",
			{
				sessionId: "s1",
				runId: "r1",
				requestId: "q1",
				decision: "approve",
				choice: "always",
				grantMinutes: 120,
				grant: { commandPattern: "pnpm test" },
			},
		]);
		expect(settings.get("chat.grantMinutes")).toBe(120);
	});

	it("stops a run, forcing it on a second press", async () => {
		const { calls, run } = setup();
		expect(
			await run("chat.stop", { sessionId: "s1", runId: "r1", force: true }),
		).toEqual({ stopped: true });
		expect(calls[0]).toEqual([
			"interruptNow",
			{ sessionId: "s1", runId: "r1", options: { force: true } },
		]);
		expect(await run("chat.stop", { runId: "unknown" })).toEqual({
			stopped: false,
		});
	});

	it("passes answers through to the folder's daemon", async () => {
		const { calls, folders, run } = setup();
		await run("chat.answer", {
			folder: "/shop",
			sessionId: "s1",
			runId: "r1",
			requestId: "q1",
			answers: { tone: "Friendly" },
		});
		expect(folders).toEqual(["/shop"]);
		expect(calls[0]).toEqual([
			"answerClarification",
			{
				sessionId: "s1",
				runId: "r1",
				requestId: "q1",
				answers: { tone: "Friendly" },
			},
		]);
	});

	it("refuses requests it does not know and fields that are wrong", async () => {
		const { run } = setup();
		await expect(run("chat.format", {})).rejects.toThrow("not allowed");
		await expect(
			run("chat.decide", { sessionId: "s1", runId: "r1", decision: "approve" }),
		).rejects.toThrow("requestId");
	});
});
