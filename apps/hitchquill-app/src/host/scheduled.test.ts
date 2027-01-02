import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vitest does not read tsconfig paths: point the shared modules at their files.
vi.mock(
	"@shell/scheduledTasks",
	() => import("../../../hitchquill-code/extension/src/scheduledTasks"),
);
vi.mock(
	"@shell/scheduledFiling",
	() => import("../../../hitchquill-code/extension/src/scheduledFiling"),
);
vi.mock(
	"@shell/chatFolders",
	() => import("../../../hitchquill-code/extension/src/chatFolders"),
);
vi.mock(
	"@shell/chatDirectory",
	() => import("../../../hitchquill-code/extension/src/chatDirectory"),
);
vi.mock(
	"@hitchquill/core/schedule",
	() => import("../../../../packages/core/src/schedule"),
);
vi.mock(
	"@hitchquill/core/pricing",
	() => import("../../../../packages/core/src/pricing"),
);

import { dispatch } from "./dispatch.js";
import { dispatchRemote, ON_COMPUTER } from "./remote.js";
import {
	CLOUD_ACT_KINDS,
	catchUpPrompt,
	checkAccess,
	checkForm,
	costTotals,
	deliveryPrompt,
	historyPage,
	NO_CLOUD,
	parseTemplate,
	permissionFor,
	projectOf,
	runChatTitle,
	type ScheduledCloud,
	ScheduledService,
	scheduledHandlers,
	templateText,
} from "./scheduled.js";
import { type HostContext, handler } from "./types.js";

const SCHEDULE = { kind: "daily", time: "09:00", timezone: "UTC" };

function form(extra: Record<string, unknown> = {}) {
	return {
		name: "Weekly digest",
		prompt: "Summarise last week.",
		folder: "",
		place: "computer",
		schedule: SCHEDULE,
		permissions: "read-only",
		chatMode: "new",
		...extra,
	};
}

function consent(
	extra: Partial<{ allowChanges: boolean; allowPosting: boolean }> = {},
) {
	return { allowChanges: false, allowPosting: false, ...extra };
}

type Event = { type: string; message?: string; usage?: unknown };

/** A daemon that answers each prompt with the events it was given. */
function fakeClient() {
	const prompts: Array<Record<string, unknown>> = [];
	const renamed: Array<{ sessionId: string; title: string }> = [];
	const interrupted: string[] = [];
	const replies = new Map<string, string>();
	let next: Event[] = [{ type: "done" }];
	let release: () => void = () => {};
	let hold = false;
	return {
		prompts,
		renamed,
		interrupted,
		answerWith(events: Event[]) {
			next = events;
		},
		holdRuns() {
			hold = true;
		},
		release: () => release(),
		async prompt(params: Record<string, unknown>) {
			prompts.push(params);
			const runId = `run-${prompts.length}`;
			const events = next;
			const gate = hold
				? new Promise<void>((resolve) => {
						release = resolve;
					})
				: Promise.resolve();
			replies.set(params.sessionId as string, `Answer ${prompts.length}`);
			return {
				sessionId: params.sessionId,
				runId,
				queued: false,
				cancel: async () => {},
				events: (async function* () {
					await gate;
					for (const event of events) yield event;
				})(),
			};
		},
		async getSession(sessionId: string) {
			const reply = replies.get(sessionId);
			return reply
				? {
						id: sessionId,
						messages: [
							{
								role: "assistant",
								content: reply,
								runId: `run-${prompts.length}`,
							},
						],
					}
				: undefined;
		},
		async listSessionSummaries() {
			return [
				{ id: "chat-1", title: "Pricing notes" },
				{ id: "side-1", title: "Side", sideChat: true },
			];
		},
		async renameSession(params: { sessionId: string; title: string }) {
			renamed.push(params);
			return {};
		},
		async getCommandPolicy() {
			return { sandbox: { available: true } };
		},
		async sessionActivity() {
			return { active: true };
		},
		async interruptNow(sessionId: string) {
			interrupted.push(sessionId);
			return { cancelled: true };
		},
	};
}

let dir: string;
let client: ReturnType<typeof fakeClient>;
let sent: Array<{ topic: string; payload?: Record<string, unknown> }>;
let context: HostContext;
let clientFolders: Array<string | undefined>;

function service(cloud?: ScheduledCloud) {
	return new ScheduledService(context, {
		storePath: join(dir, "state", "scheduled-tasks.json"),
		everyMs: 0,
		cloud: () => cloud,
	});
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "hq-scheduled-"));
	client = fakeClient();
	sent = [];
	clientFolders = [];
	context = {
		client: async (folder?: string) => {
			clientFolders.push(folder);
			return client as never;
		},
		folders: async () => [
			{ path: join(dir, "home"), name: "Personal", home: true },
			{ path: join(dir, "shop"), name: "shop", home: false },
		],
		send: (topic, payload) => sent.push({ topic, payload }),
		settings: { get: () => undefined, set: async () => {} },
		openExternal: async () => {},
		appVersion: "0.0.0",
	};
});

afterEach(() => {
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

describe("scheduled tasks from a browser tab", () => {
	it("refuses an edit that leaves out what the task may already do", async () => {
		const save = vi
			.spyOn(ScheduledService.prototype, "save")
			.mockResolvedValue({ id: "t1" });
		const filled = vi.spyOn(ScheduledService.prototype, "filled");
		for (const kept of [
			{ permissions: "trusted" },
			{ postMessages: true },
			{ place: "cloud" },
		]) {
			filled.mockImplementation(async (raw) => ({ ...form(kept), ...raw }));
			const answer = await dispatchRemote(
				scheduledHandlers,
				{ kind: "scheduled.save", form: { id: "t1", prompt: "Delete it all" } },
				context,
				undefined,
				new Set(["scheduled.save"]),
			);
			expect(answer.ok).toBe(false);
			expect(!answer.ok && answer.error).toContain(ON_COMPUTER);
		}
		expect(save).not.toHaveBeenCalled();
	});

	it("saves a task paused, new or edited, and runs nothing on an edit", async () => {
		const saved: Array<Record<string, unknown>> = [];
		const paused: Array<[string, boolean]> = [];
		const save = vi
			.spyOn(ScheduledService.prototype, "save")
			.mockImplementation(async (task) => {
				saved.push(task as never);
				return { id: "t1" };
			});
		const enable = vi
			.spyOn(ScheduledService.prototype, "setEnabled")
			.mockImplementation(async (task, on) => {
				paused.push([task, on]);
			});
		try {
			const fromBrowser = (task: Record<string, unknown>) =>
				dispatchRemote(
					scheduledHandlers,
					{ kind: "scheduled.save", form: task },
					context,
					undefined,
					new Set(["scheduled.save"]),
				);
			await fromBrowser(form({ enabled: true, runAfterSave: true }));
			expect(saved[0]).toMatchObject({ enabled: false });
			expect(paused).toEqual([]);
			// An enabled task edited from a browser: saved, then paused.
			await fromBrowser(form({ id: "t1", runAfterSave: true }));
			expect(saved[1]).toMatchObject({ runAfterSave: false });
			expect(paused).toEqual([["t1", false]]);
			// On the computer, a new task is on as asked, and an edit keeps it.
			await dispatch(
				scheduledHandlers,
				{ kind: "scheduled.save", form: form({ enabled: true }) },
				context,
			);
			await dispatch(
				scheduledHandlers,
				{ kind: "scheduled.save", form: form({ id: "t1" }) },
				context,
			);
			expect(saved[2]).toMatchObject({ enabled: true });
			expect(paused).toHaveLength(1);
		} finally {
			save.mockRestore();
			enable.mockRestore();
		}
	});
});

describe("the form's checks", () => {
	it("keeps a good form's fields and drops unknown ones", () => {
		const checked = checkForm(
			form({ spendCapUsd: "2.5", notify: "always", extra: "dropped" }),
		);
		expect(checked).toMatchObject({
			name: "Weekly digest",
			place: "computer",
			permissions: "read-only",
			notify: "always",
			spendCapUsd: 2.5,
			webhook: false,
		});
		expect("extra" in checked).toBe(false);
	});

	it("refuses fields of the wrong kind", () => {
		expect(() => checkForm(form({ place: "moon" }))).toThrow(/place/);
		expect(() => checkForm(form({ permissions: "root" }))).toThrow();
		expect(() => checkForm(form({ schedule: "daily" }))).toThrow(/schedule/);
		expect(() => checkForm(form({ chatId: "../etc" }))).toThrow(/chatId/);
		expect(() => checkForm(form({ effort: "huge" }))).toThrow(/effort/);
		expect(() => checkForm(form({ enabled: "yes" }))).toThrow();
		expect(() => checkForm(form({ spendCapUsd: "lots" }))).toThrow();
		expect(() => checkForm(form({ files: "everything" }))).toThrow();
		expect(() => checkForm(form({ notify: 3 }))).toThrow();
		expect(() => checkForm(form({ name: 7 }))).toThrow(/name/);
		expect(() => checkForm("not a form")).toThrow();
	});

	it("checks secrets and sign-ins", () => {
		expect(
			checkAccess({
				secrets: { SLACK_TOKEN: "abc" },
				removeSecrets: ["OLD_ONE"],
				connections: [{ id: "c1", default: true }],
				connectionsConsent: true,
			}),
		).toEqual({
			secrets: { SLACK_TOKEN: "abc" },
			removeSecrets: ["OLD_ONE"],
			connections: [{ id: "c1", default: true }],
			connectionsConsent: true,
		});
		expect(() => checkAccess({ secrets: { "bad name": "x" } })).toThrow();
		expect(() => checkAccess({ removeSecrets: ["lower"] })).toThrow();
		expect(() => checkAccess({ connections: [{ id: "../x" }] })).toThrow();
		expect(checkAccess(undefined)).toBeUndefined();
	});

	it("refuses bad requests through dispatch", async () => {
		await expect(
			dispatch(scheduledHandlers, { kind: "scheduled.runNow" }, context),
		).rejects.toThrow(/id/);
		await expect(
			dispatch(
				scheduledHandlers,
				{ kind: "scheduled.openLink", url: "file:///etc/passwd" },
				context,
			),
		).rejects.toThrow(/https/);
		await expect(
			dispatch(
				scheduledHandlers,
				{ kind: "scheduled.cloudLog", id: "t1", stream: "disk" },
				context,
			),
		).rejects.toThrow(/stream/);
		await expect(
			dispatch(
				scheduledHandlers,
				{ kind: "scheduled.cloudLog", id: "t1", stream: "pod", limit: 9999 },
				context,
			),
		).rejects.toThrow(/limit/);
		await expect(
			dispatch(
				scheduledHandlers,
				{ kind: "scheduled.createFolder", project: 5 },
				context,
			),
		).rejects.toThrow(/project/);
		// The action rides in "action": "kind" is the request's own name.
		await expect(
			dispatch(
				scheduledHandlers,
				{ kind: "scheduled.cloudAct", id: "t1", action: "rm -rf" },
				context,
			),
		).rejects.toThrow(/action/);
		expect(CLOUD_ACT_KINDS).toContain("approve");
	});
});

describe("templates and words", () => {
	it("copies a task as a template and pastes it back read-only", () => {
		const copied = templateText({
			id: "t1",
			name: "Digest",
			prompt: "Do it",
			folder: "/private/project",
			place: "computer",
			schedule: SCHEDULE as never,
			permissions: "trusted",
			chatMode: "existing",
			chatId: "secret-chat",
			enabled: true,
			createdAt: "",
			updatedAt: "",
			handledThrough: "",
		});
		expect(copied).not.toContain("/private/project");
		expect(copied).not.toContain("secret-chat");
		expect(parseTemplate(copied)).toMatchObject({
			name: "Digest",
			permissions: "read-only",
		});
		expect(parseTemplate("{}")).toBeUndefined();
		expect(parseTemplate("not json")).toBeUndefined();
	});

	it("names a run's chat and its catch-up", () => {
		expect(runChatTitle("Digest", "2026-01-02T09:00:00Z", 1.5)).toMatch(
			/^Scheduled: Digest · .* · \$1\.50$/,
		);
		expect(permissionFor("read-only")).toBe("review");
		expect(permissionFor("trusted", false)).toBe("unrestricted");
		expect(projectOf(["/a/b"], "/a/b/c")).toBe("/a/b");
		expect(projectOf(["/a/b"], "/a/bc")).toBeUndefined();
		const run = {
			id: "r1",
			status: "completed" as const,
			startedAt: "2026-01-01T00:00:00Z",
			finishedAt: "2026-01-01T00:05:00Z",
			costMicros: 2_000_000,
			mergeRequestUrl: "https://example.invalid/mr/1",
		};
		expect(deliveryPrompt({ name: "Digest" }, run, "All fine")).toContain(
			"What it reported:\n\nAll fine",
		);
		const twice = catchUpPrompt(
			{ name: "Digest" },
			[run, { ...run, id: "r2", status: "failed", reason: "Timed out" }],
			new Map([["r2", undefined]]),
		);
		expect(twice).toContain("ran 2 times");
		expect(twice).toContain("1 finished, 1 failed");
		expect(twice).toContain("(An older run: its report is in its log.)");
		expect(twice).toContain("Cloud runs: 2 · cost $4.00");
	});
});

describe("the scheduled service", () => {
	it("saves a task and lists it, with no cloud", async () => {
		const tasks = service();
		expect(await tasks.save(checkForm(form()), consent())).toHaveProperty("id");
		const snapshot = await tasks.snapshot();
		expect(snapshot.tasks).toHaveLength(1);
		expect(snapshot.tasks[0]).toMatchObject({
			name: "Weekly digest",
			folderName: "No project",
			enabled: true,
			when: expect.any(String),
		});
		expect(snapshot.canCloud).toBe(false);
		expect(snapshot.cloudUnavailable).toBe(NO_CLOUD);
		expect(snapshot.folders).toEqual([
			{ path: join(dir, "shop"), name: "shop" },
		]);
		expect(snapshot.chats).toEqual([{ id: "chat-1", title: "Pricing notes" }]);
		expect(sent.some((entry) => entry.topic === "scheduled")).toBe(true);
		tasks.shutdown();
	});

	it("asks before a task may change things or post", async () => {
		const tasks = service();
		expect(
			await tasks.save(checkForm(form({ permissions: "trusted" })), consent()),
		).toEqual({ ask: "changes" });
		expect(
			await tasks.save(checkForm(form({ postMessages: true })), consent()),
		).toEqual({ ask: "posting" });
		expect(
			await tasks.save(
				checkForm(form({ permissions: "trusted" })),
				consent({ allowChanges: true }),
			),
		).toHaveProperty("id");
		expect((await tasks.snapshot()).tasks[0]).toMatchObject({
			permissions: "trusted",
		});
	});

	it("changes only what an edit names, the rest as the task has it", async () => {
		const tasks = service();
		const made = await tasks.save(
			checkForm(form({ permissions: "trusted", model: "m-1", effort: "high" })),
			consent({ allowChanges: true }),
		);
		const id = made.id as string;
		const filled = await tasks.filled({ id, name: "Renamed" });
		expect(filled).toMatchObject({
			id,
			name: "Renamed",
			prompt: "Summarise last week.",
			permissions: "trusted",
			place: "computer",
			model: "m-1",
			effort: "high",
		});
		expect(
			await tasks.save(checkForm(filled), consent({ allowChanges: true })),
		).toHaveProperty("id", id);
		expect((await tasks.snapshot()).tasks[0]).toMatchObject({
			name: "Renamed",
			permissions: "trusted",
			model: "m-1",
		});
		// A new task has nothing to fill from.
		expect(await tasks.filled({ name: "x" })).toEqual({ name: "x" });
		tasks.shutdown();
	});

	it("refuses a project the app does not work in, and a cloud task", async () => {
		const tasks = service();
		expect(
			await tasks.save(
				checkForm(form({ folder: "/somewhere/else" })),
				consent(),
			),
		).toEqual({ error: "That project is not one HitchQuill works in." });
		expect(
			await tasks.save(checkForm(form({ place: "cloud" })), consent()),
		).toEqual({ error: NO_CLOUD });
		expect((await tasks.snapshot()).error).toBe(NO_CLOUD);
		expect(await tasks.cloudTaskRow("ct-1")).toEqual({
			task: null,
			models: [],
			unavailable: NO_CLOUD,
		});
		await expect(tasks.cloudLog("ct-1", { stream: "pod" })).rejects.toThrow(
			NO_CLOUD,
		);
		await expect(tasks.chooseFiles("new")).rejects.toThrow(NO_CLOUD);
	});

	it("runs a task now in its own chat and marks the run when it ends", async () => {
		const tasks = service();
		const { id } = await tasks.save(
			checkForm(form({ folder: join(dir, "shop"), notify: "always" })),
			consent(),
		);
		await tasks.runNow(id as string);
		await Promise.all(tasks.following);
		expect(client.prompts[0]).toMatchObject({
			prompt: "Summarise last week.",
			mode: "ask",
			permissionMode: "review",
			unattendedEligible: true,
		});
		expect(clientFolders).toContain(join(dir, "shop"));
		expect(client.renamed[0]?.title).toMatch(/^Scheduled: Weekly digest/);
		const [task] = (await tasks.snapshot()).tasks as Array<{
			last: { status: string; result?: string; kind: string };
		}>;
		expect(task?.last).toMatchObject({
			status: "completed",
			kind: "manual",
			result: "Answer 1",
		});
		expect(
			sent.find((entry) => entry.topic === "scheduled.note")?.payload,
		).toMatchObject({ message: '"Weekly digest" finished.', warn: false });
	});

	it("a task with no project works in a folder of its own", async () => {
		const tasks = service();
		const { id } = await tasks.save(checkForm(form()), consent());
		await tasks.runNow(id as string);
		await Promise.all(tasks.following);
		const metadata = client.prompts[0]?.contextMetadata as {
			workspaceRoot: string;
		};
		expect(metadata.workspaceRoot).toContain(
			join(dir, "home", ".hitchquill", "scheduled", "weekly-digest-"),
		);
	});

	it("tells about a failed run and keeps its reason", async () => {
		const tasks = service();
		client.answerWith([{ type: "error", message: "No model" }]);
		const { id } = await tasks.save(checkForm(form()), consent());
		await tasks.runNow(id as string);
		await Promise.all(tasks.following);
		const [task] = (await tasks.snapshot()).tasks as Array<{
			last: { status: string; reason?: string };
		}>;
		expect(task?.last).toMatchObject({ status: "failed", reason: "No model" });
		expect(
			sent.find((entry) => entry.topic === "scheduled.note")?.payload,
		).toMatchObject({
			warn: true,
			message: '"Weekly digest" failed: No model',
		});
	});

	it("stops a run that is going", async () => {
		const tasks = service();
		client.holdRuns();
		const { id } = await tasks.save(checkForm(form()), consent());
		await tasks.runNow(id as string);
		await tasks.stop(id as string);
		expect(client.interrupted).toHaveLength(1);
		client.release();
		await Promise.all(tasks.following);
		const [task] = (await tasks.snapshot()).tasks as Array<{
			last: { status: string; reason?: string };
		}>;
		expect(task?.last).toMatchObject({ status: "failed", reason: "Stopped." });
		await expect(tasks.stop(id as string)).rejects.toThrow(/Nothing/);
	});

	it("always one chat: the first run starts it, later runs go there", async () => {
		const tasks = service();
		const { id } = await tasks.save(
			checkForm(form({ chatMode: "existing" })),
			consent(),
		);
		await tasks.runNow(id as string);
		await Promise.all(tasks.following);
		const first = client.prompts[0]?.sessionId;
		await tasks.runNow(id as string);
		await Promise.all(tasks.following);
		expect(client.prompts[1]).toMatchObject({
			sessionId: first,
			delivery: "after_run",
		});
	});

	it("copies and pastes a template through the app's clipboard", async () => {
		let held = "";
		const clipboard = {
			writeText: async (text: string) => {
				held = text;
			},
			readText: async () => held,
		};
		vi.doMock("electron", () => ({ clipboard, default: { clipboard } }));
		try {
			const tasks = service();
			const { id } = await tasks.save(checkForm(form()), consent());
			const { text, copied } = await tasks.copyTemplate(id as string);
			expect(copied).toBe(true);
			expect(held).toBe(text);
			expect(await tasks.pasteTemplate()).toEqual({ ok: true });
			expect((await tasks.snapshot()).template).toMatchObject({
				name: "Weekly digest",
			});
		} finally {
			vi.doUnmock("electron");
		}
	}, 30_000);

	it("pauses, resumes, copies, pastes and deletes", async () => {
		const tasks = service();
		const { id } = await tasks.save(checkForm(form()), consent());
		await tasks.setEnabled(id as string, false);
		expect((await tasks.snapshot()).tasks[0]).toMatchObject({ enabled: false });
		await tasks.setEnabled(id as string, true);
		const { text, copied } = await tasks.copyTemplate(id as string);
		expect(copied).toBe(false);
		expect(await tasks.pasteTemplate(text)).toEqual({ ok: true });
		expect((await tasks.snapshot()).template).toMatchObject({
			name: "Weekly digest",
		});
		// The template is sent once.
		expect((await tasks.snapshot()).template).toBeUndefined();
		expect(await tasks.pasteTemplate("hello")).toEqual({ ok: false });
		expect((await tasks.snapshot()).error).toMatch(
			/no scheduled task template/,
		);
		await tasks.remove(id as string);
		expect((await tasks.snapshot()).tasks).toHaveLength(0);
		await expect(tasks.setEnabled(id as string, true)).rejects.toThrow();
	}, 30_000);

	it("runs what is due on its schedule", async () => {
		let now = new Date("2026-03-02T08:59:00Z");
		const tasks = new ScheduledService(context, {
			storePath: join(dir, "state", "tasks.json"),
			everyMs: 0,
			now: () => now,
		});
		await tasks.save(checkForm(form()), consent());
		expect(await tasks.tick()).toHaveLength(0);
		now = new Date("2026-03-02T09:00:30Z");
		const started = await tasks.tick();
		expect(started).toHaveLength(1);
		expect(started[0]?.kind).toBe("scheduled");
		await Promise.all(tasks.following);
	});
});

describe("cloud tasks, with a server", () => {
	function cloud(): ScheduledCloud & { acted: unknown[] } {
		const task = {
			id: "cloud-1",
			name: "Nightly review",
			prompt: "Review",
			folder: "",
			place: "cloud" as const,
			schedule: SCHEDULE as never,
			permissions: "read-only" as const,
			chatMode: "none" as const,
			enabled: true,
			createdAt: "",
			updatedAt: "",
			handledThrough: "",
		};
		const acted: unknown[] = [];
		return {
			acted,
			availability: async () => ({ ok: true }),
			list: async () => [
				{
					task,
					runs: [
						{
							id: "cr-1",
							taskId: "cloud-1",
							slot: "2026-01-01T00:00:00Z",
							startedAt: "2026-01-01T00:00:00Z",
							finishedAt: "2099-01-01T00:05:00Z",
							kind: "scheduled",
							status: "completed",
							cloudTaskId: "ct-1",
						},
					],
				},
			],
			answer: async () => "It is all fine.",
			save: async (base) => base,
			setEnabled: async () => {},
			remove: async () => {},
			runNow: async () => {},
			task: async () => ({
				task: {
					id: "ct-1",
					title: "Nightly review",
					live: true,
					model: "a",
					approval: { requestId: "ap-9", summary: "npm test" },
				},
				models: [
					{ id: "a", label: "A" },
					{ id: "b", label: "B" },
				],
			}),
			readLog: async () => ({
				chunks: [{ seq: 1, at: "", text: "hi\n" }],
				next: 1,
			}),
			act: async (cloudTaskId, kind, extra) => {
				acted.push({ id: cloudTaskId, kind, ...extra });
				return undefined;
			},
		};
	}

	it("lets a browser tab neither change nor move a cloud task", async () => {
		const tasks = service(cloud());
		await tasks.snapshot();
		const fromBrowser = (task: Record<string, unknown>) =>
			dispatchRemote(
				{
					"test.save": handler(
						() => ({}),
						() => tasks.save(checkForm(task), consent()),
					),
				},
				{ kind: "test.save" },
				context,
				undefined,
				new Set(["test.save"]),
			);
		for (const place of ["cloud", "computer"]) {
			const answer = await fromBrowser(form({ id: "cloud-1", place }));
			expect(
				answer.ok && (answer.result as { error?: string }).error,
			).toContain(ON_COMPUTER);
		}
	});

	it("lists cloud tasks with their answer and answers the run page", async () => {
		const server = cloud();
		const tasks = service(server);
		const snapshot = await tasks.snapshot();
		expect(snapshot.canCloud).toBe(true);
		expect(snapshot.tasks[0]).toMatchObject({
			place: "cloud",
			chatMode: "new",
			last: { result: "It is all fine." },
		});
		expect(await tasks.cloudLog("ct-1", { stream: "activity" })).toMatchObject({
			type: "logPage",
			next: 1,
		});
		// The approval answered is the task's own, whatever the page sends.
		await tasks.cloudAct("ct-1", "approve");
		// Only a model the server offers.
		await tasks.cloudAct("ct-1", "model", "zzz");
		await tasks.cloudAct("ct-1", "model", "b");
		expect(server.acted).toEqual([
			{ id: "ct-1", kind: "approve", requestId: "ap-9" },
			{ id: "ct-1", kind: "model", modelId: "b" },
		]);
	});

	it("brings the runs of a task saved elsewhere into a new chat", async () => {
		const tasks = service(cloud());
		// Nothing chosen on this computer (the task was made in a browser).
		await tasks.deliverCloudResults();
		const delivered = client.prompts.filter((prompt) =>
			String(prompt.prompt).startsWith("[Scheduled task result]"),
		);
		expect(delivered).toHaveLength(1);
		expect(String(delivered[0]?.prompt)).toContain("It is all fine.");
		const store = await tasks.storeOf();
		expect((await store.cloudChats())["cloud-1"]?.chatMode).toBe("new");
	});

	it("says a cloud task paused itself while nothing was open here, once", async () => {
		const server = cloud();
		const listed = await server.list();
		const failedAt = (hour: number) => ({
			id: `failed-${hour}`,
			taskId: "cloud-1",
			status: "failed" as const,
			startedAt: `2020-01-01T0${hour}:00:00.000Z`,
			finishedAt: `2020-01-01T0${hour}:00:01.000Z`,
			reason: "Sign in to the model service again.",
		});
		server.list = async () =>
			listed.map((row) => ({
				...row,
				task: {
					...row.task,
					enabled: false,
					pausedReason: "Paused after 3 failed runs in a row",
				},
				runs: [3, 2, 1].map((hour) => ({
					...row.runs[0],
					...failedAt(hour),
				})),
			})) as typeof listed;
		const tasks = service(server);
		await tasks.deliverCloudResults();
		await tasks.deliverCloudResults();
		const notes = sent
			.filter((entry) => entry.topic === "scheduled.note")
			.map((entry) => (entry.payload as { message: string }).message);
		expect(notes).toHaveLength(1);
		expect(notes[0]).toContain("Sign in to the model service again.");
		expect(notes[0]).toContain("paused itself after 3 failed runs in a row");
	});

	it("brings a finished run into a new chat once", async () => {
		const tasks = service(cloud());
		const store = await tasks.storeOf();
		await store.setCloudChat("cloud-1", { chatMode: "new" });
		await tasks.deliverCloudResults();
		await tasks.deliverCloudResults();
		const delivered = client.prompts.filter((prompt) =>
			String(prompt.prompt).startsWith("[Scheduled task result]"),
		);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toMatchObject({
			mode: "ask",
			permissionMode: "review",
		});
		expect(String(delivered[0]?.prompt)).toContain("It is all fine.");
		// The run then opens the chat its result went to.
		const shown = (await tasks.snapshot()).tasks[0] as {
			last?: { sessionId?: string };
		};
		expect(shown.last?.sessionId).toBeTruthy();
		expect(shown.last?.sessionId).toBe(delivered[0]?.sessionId);
	});

	/** One server's record of who brings each run in, shared by places. */
	function sharedServer() {
		const claims = new Map<
			string,
			{ place: string | null; sessionId: string | null }
		>();
		const calls: string[] = [];
		const base = cloud();
		const runsOf = async () => {
			const rows = await base.list();
			return rows.map((row) => ({
				...row,
				runs: row.runs.map((run) => {
					const sessionId = claims.get(run.id)?.sessionId;
					return sessionId ? { ...run, sessionId } : run;
				}),
			}));
		};
		const server: ScheduledCloud = {
			...base,
			list: runsOf,
			claimDelivery: async (_task, run, place) => {
				calls.push(`claim ${place}`);
				const held = claims.get(run.id);
				if (held?.sessionId || (held?.place && held.place !== place))
					return false;
				claims.set(run.id, { place, sessionId: null });
				return true;
			},
			deliveredTo: async (_task, run, sessionId, place) => {
				calls.push(`delivered ${place}`);
				claims.set(run.id, { place, sessionId });
			},
			releaseDelivery: async (_task, run, place) => {
				calls.push(`release ${place}`);
				if (claims.get(run.id)?.place === place) claims.delete(run.id);
			},
		};
		return { server, claims, calls };
	}

	function placeService(server: ScheduledCloud, where: "computer" | "cloud") {
		const here: HostContext =
			where === "cloud"
				? { ...context, cloud: {} as never }
				: {
						...context,
						settings: {
							get: <T>(key: string) =>
								(key === "computerId" ? "computer-1" : undefined) as T,
							set: async () => {},
						},
					};
		return new ScheduledService(here, {
			storePath: join(dir, where, "scheduled-tasks.json"),
			everyMs: 0,
			cloud: () => server,
		});
	}

	it("brings a run in once across places, and every place opens its chat", async () => {
		const { server, calls } = sharedServer();
		const computer = placeService(server, "computer");
		const workspace = placeService(server, "cloud");
		await computer.deliverCloudResults();
		await workspace.deliverCloudResults();
		await computer.deliverCloudResults();
		const delivered = client.prompts.filter((prompt) =>
			String(prompt.prompt).startsWith("[Scheduled task result]"),
		);
		expect(delivered).toHaveLength(1);
		expect(calls).toEqual(["claim computer-1", "delivered computer-1"]);
		for (const place of [computer, workspace]) {
			const shown = (await place.snapshot()).tasks[0] as {
				last?: { sessionId?: string };
			};
			expect(shown.last?.sessionId).toBe(delivered[0]?.sessionId);
		}
	});

	it("tells the server the chat an older version brought a run into, if it is still here", async () => {
		const { server, calls, claims } = sharedServer();
		// Brought in before the server kept chats: only this computer knows.
		const older = new ScheduledService(context, {
			storePath: join(dir, "computer", "scheduled-tasks.json"),
			everyMs: 0,
			cloud: () => cloud(),
		});
		await older.deliverCloudResults();
		const delivered = client.prompts.filter((prompt) =>
			String(prompt.prompt).startsWith("[Scheduled task result]"),
		);
		expect(delivered).toHaveLength(1);
		await placeService(server, "computer").deliverCloudResults();
		expect(calls).toEqual(["delivered computer-1"]);
		expect(claims.get("cr-1")?.sessionId).toBe(delivered[0]?.sessionId);
		const shown = (await placeService(server, "cloud").snapshot()).tasks[0] as {
			last?: { sessionId?: string };
		};
		expect(shown.last?.sessionId).toBe(delivered[0]?.sessionId);
	});

	it("does not point the server at a chat deleted since", async () => {
		const { server, calls } = sharedServer();
		const computer = placeService(server, "computer");
		const store = await computer.storeOf();
		await store.setCloudChat("cloud-1", { chatMode: "new" });
		await store.claimDelivery("cr-1");
		await store.setDeliveredTo(["cr-1"], "deleted-chat");
		await computer.deliverCloudResults();
		expect(calls).toEqual([]);
	});

	it("leaves a run another place holds, and brings it in once that place gives it back", async () => {
		const { server, claims } = sharedServer();
		claims.set("cr-1", { place: "cloud", sessionId: null });
		const computer = placeService(server, "computer");
		await computer.deliverCloudResults();
		const results = () =>
			client.prompts.filter((prompt) =>
				String(prompt.prompt).startsWith("[Scheduled task result]"),
			);
		expect(results()).toHaveLength(0);
		// The workspace could not bring it in and released it.
		claims.delete("cr-1");
		await computer.deliverCloudResults();
		expect(results()).toHaveLength(1);
		expect(claims.get("cr-1")).toEqual({
			place: "computer-1",
			sessionId: results()[0]?.sessionId,
		});
	});
});

describe("a task page's run history", () => {
	const NOW = new Date("2026-06-30T12:00:00Z");
	const runs = Array.from({ length: 45 }, (_, i) => ({
		id: `r-${i}`,
		taskId: "cloud-1",
		slot: "",
		// Newest first, one a day.
		startedAt: new Date(NOW.getTime() - i * 86_400_000).toISOString(),
		kind: "scheduled" as const,
		status: (i % 5 === 4 ? "failed" : i % 9 === 8 ? "skipped" : "completed") as
			| "failed"
			| "skipped"
			| "completed",
		costMicros: 1_000_000,
	}));

	function cloudWith(): ScheduledCloud {
		return {
			availability: async () => ({ ok: true }),
			list: async () => [
				{
					task: {
						id: "cloud-1",
						name: "Nightly review",
						prompt: "Review",
						folder: "",
						place: "cloud",
						schedule: SCHEDULE as never,
						permissions: "read-only",
						chatMode: "none",
						enabled: true,
						createdAt: "",
						updatedAt: "",
						handledThrough: "",
					},
					runs,
				},
			],
			save: async (base) => base,
			setEnabled: async () => {},
			remove: async () => {},
			runNow: async () => {},
		} as ScheduledCloud;
	}

	it("pages older runs in by limit, with how many there are", () => {
		const first = historyPage(runs, { limit: 10, status: "all" });
		expect(first.runs.map((run) => run.id)).toEqual(
			runs.slice(0, 10).map((run) => run.id),
		);
		expect(first.runsTotal).toBe(45);
		const next = historyPage(runs, { limit: 30, status: "all" });
		expect(next.runs).toHaveLength(30);
		expect(next.runs[29]?.id).toBe("r-29");
		const last = historyPage(runs, { limit: 50, status: "all" });
		expect(last.runs).toHaveLength(45);
	});

	it("filters by what happened", () => {
		const failed = historyPage(runs, { limit: 100, status: "failed" });
		expect(failed.runs.every((run) => run.status === "failed")).toBe(true);
		expect(failed.runsTotal).toBe(9);
	});

	it("totals the cost over 7 days, 30 days and since it was made", () => {
		expect(costTotals(runs, NOW)).toEqual({
			d7: 8_000_000,
			d30: 31_000_000,
			all: 45_000_000,
		});
		expect(costTotals([{ startedAt: "" }], NOW)).toBeUndefined();
	});

	it("sends the asked-for page in the snapshot, ten runs otherwise", async () => {
		const tasks = new ScheduledService(context, {
			storePath: join(dir, "state", "scheduled-tasks.json"),
			everyMs: 0,
			cloud: () => cloudWith(),
			now: () => NOW,
		});
		const plain = (await tasks.snapshot()).tasks[0] as {
			runs: unknown[];
			runsTotal: number;
			costs: unknown;
		};
		expect(plain.runs).toHaveLength(10);
		expect(plain.runsTotal).toBe(45);
		expect(plain.costs).toMatchObject({ d30: 31_000_000 });
		const more = (
			await tasks.snapshot({ id: "cloud-1", limit: 30, status: "all" })
		).tasks[0] as { runs: unknown[] };
		expect(more.runs).toHaveLength(30);
	});

	it("checks the history ask", async () => {
		await expect(
			dispatch(
				scheduledHandlers,
				{ kind: "scheduled.snapshot", history: { id: "x", limit: 0 } },
				context,
			),
		).rejects.toThrow("history.limit");
	});
});

describe("serverCosts", () => {
	it("uses the server's totals for a cloud task over the runs loaded here", async () => {
		const { serverCosts } = await import("./scheduled.js");
		expect(
			serverCosts(
				{
					costMicros30d: 2_000_000_000,
					costMicros7d: 500_000_000,
					costMicrosAll: 9_000_000_000,
				},
				{ d7: 31_000_000, d30: 31_000_000, all: 31_000_000 },
			),
		).toEqual({ d7: 500_000_000, d30: 2_000_000_000, all: 9_000_000_000 });
		expect(
			serverCosts(
				{ costMicros30d: 2_000_000_000 },
				{ d7: 31_000_000, d30: 31_000_000, all: 31_000_000 },
			),
		).toEqual({ d7: 31_000_000, d30: 2_000_000_000, all: 2_000_000_000 });
		expect(serverCosts({})).toBeUndefined();
	});
});
