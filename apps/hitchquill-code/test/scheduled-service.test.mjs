import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";
import { scheduleModule } from "./schedule-module.mjs";

const require = createRequire(import.meta.url);

/** Loads an extension source file with the editor and its neighbours faked. */
async function load(file, fakes) {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(
			await readFile(
				new URL(`../extension/src/${file}`, import.meta.url),
				"utf8",
			),
			{ loader: "ts", format: "cjs", target: "node20" },
		).code,
	)(
		(name) => (name in fakes ? fakes[name] : require(name)),
		module,
		module.exports,
	);
	return module.exports;
}

const tasks = await load("scheduledTasks.ts", {
	"@hitchquill/core/schedule": scheduleModule,
	"@hitchquill/core/pricing": { priceRun: () => ({ usd: 0.5 }) },
});

const cloudModule = await load("scheduledCloud.ts", {});
const chatFolders = await load("chatFolders.ts", {});
const filing = await load("scheduledFiling.ts", {
	"./chatFolders": chatFolders,
});
const asked = [];
let toast = "Start now";
const toasts = [];
let answer = "Delete";
const fakes = {
	"@hitchquill/core/schedule": scheduleModule,
	"@hitchquill/core/pricing": { priceRun: () => ({ usd: 0.5 }) },
	"./scheduledTasks": tasks,
	"./scheduledCloud": cloudModule,
	"./scheduledFiling": filing,
	"./chatFolders": chatFolders,
	// A task with no project files its chats in the person's own folders: a
	// temporary one here, never the real home folder.
	"./chatDirectory": {
		businessFolderRoot: () =>
			mkdtempSync(join(tmpdir(), "hitchquill-business-folders-")),
	},
	"./dialogs": {
		showModalWarning: async (message, options, ...buttons) => {
			asked.push({ message, options, buttons });
			return answer;
		},
	},
	vscode: {
		window: {
			showInformationMessage: async (message, ...buttons) => {
				toasts.push({ message, buttons });
				return toast;
			},
		},
		EventEmitter: class {
			listeners = [];
			event = (listener) => {
				this.listeners.push(listener);
				return { dispose() {} };
			};
			fire() {
				for (const listener of this.listeners) listener();
			}
			dispose() {}
		},
	},
};
const service = await load("scheduledService.ts", fakes);

const weekdays9 = {
	kind: "weekdays",
	time: "09:00",
	timezone: "Europe/London",
};
const form = (over = {}) => ({
	name: "Weekly summary",
	prompt: "Summarise what changed",
	folder: "/work/app",
	place: "computer",
	schedule: weekdays9,
	permissions: "read-only",
	...over,
});

async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-scheduled-service-"));
	const clock = { now: new Date("2026-11-20T10:00:00Z") };
	const store = new tasks.ScheduledTaskStore(
		join(dir, "tasks.json"),
		() => new Date(clock.now),
	);
	const prompts = [];
	const renamed = [];
	const listeners = [];
	const daemon = {
		prompt: async (...args) => {
			prompts.push(args);
			return { runId: "run-1", queued: false };
		},
		renameSession: async (id, title) => {
			renamed.push([id, title]);
		},
		databricksSignInNeeded: async () => false,
		sandboxAvailable: true,
		getCommandPolicy: async () => ({
			mode: "always-ask",
			grants: [],
			sandbox: { id: "test", available: daemon.sandboxAvailable },
		}),
		sessions: new Map([
			["chat-keep", { id: "chat-keep", title: "Weekly notes" }],
		]),
		getSession: async (id) => daemon.sessions.get(id),
		listSessionSummaries: async () => [...daemon.sessions.values()],
		onUpdate: (listener) => {
			listeners.push(listener);
			return { dispose() {} };
		},
	};
	const svc = new service.ScheduledTasksService({
		store,
		daemon,
		openFolders: () => ["/work/app"],
		now: () => new Date(clock.now),
		// Tasks with no project work under here, not in the real home folder.
		scheduledHome: () => join(dir, "scheduled"),
	});
	return {
		dir,
		clock,
		store,
		svc,
		daemon,
		prompts,
		renamed,
		listeners,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test("read-only looks without changing anything; trusted works in the sandbox", () => {
	assert.equal(service.modeFor("read-only"), "ask");
	assert.equal(service.modeFor("trusted"), undefined);
	assert.equal(service.permissionFor("read-only"), "review");
	assert.equal(service.permissionFor("trusted"), "sandbox");
	// Where there is no sandbox, a trusted task runs its commands without one
	// (a sandbox that is not there would refuse every command); a look-only
	// task is unchanged.
	assert.equal(service.permissionFor("trusted", false), "unrestricted");
	assert.equal(service.permissionFor("read-only", false), "review");
});

test("a trusted task on a computer with no sandbox is not stopped from running its commands", async () => {
	const f = await fixture();
	try {
		f.daemon.sandboxAvailable = false;
		answer = "Allow changes";
		await f.svc.save(form({ permissions: "trusted" }));
		const data = await f.svc.snapshot();
		assert.equal(data.sandboxAvailable, false);
		await f.svc.runNow(data.tasks[0].id);
		assert.equal(f.prompts[0][9], "unrestricted");
		// With a sandbox it still runs in it.
		f.daemon.sandboxAvailable = true;
		assert.equal((await f.svc.snapshot()).sandboxAvailable, true);
		await f.svc.runNow(data.tasks[0].id);
		assert.equal(f.prompts[1][9], "sandbox");
	} finally {
		answer = "Delete";
		await f.cleanup();
	}
});

test("the form says what having no sandbox means for the choice", () => {
	const page = readFileSync(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	assert.match(page, /sandboxAvailable: data\.sandboxAvailable !== false/);
	assert.match(
		page,
		/This computer has no sandbox, so a trusted task runs its commands without one\./,
	);
	assert.match(
		page,
		/a look-only task cannot run commands \(it can read files and use connectors\)/,
	);
});

test("saving a task adds it to the list the screen shows", async () => {
	const f = await fixture();
	try {
		assert.equal(await f.svc.save(form()), undefined);
		const data = await f.svc.snapshot();
		assert.equal(data.tasks.length, 1);
		const [row] = data.tasks;
		assert.equal(row.name, "Weekly summary");
		assert.equal(row.when, "Every weekday at 9:00 AM");
		assert.equal(row.folderName, "app");
		assert.equal(row.permissions, "read-only");
		assert.equal(row.enabled, true);
		assert.ok(row.next, "it says when it next runs");
		assert.equal(data.canCloud, false);
		assert.match(data.cloudUnavailable, /not available/);
		assert.deepEqual(data.folders, [{ path: "/work/app", name: "app" }]);
	} finally {
		await f.cleanup();
	}
});

test("a task that cannot be saved comes back as a message, with nothing saved", async () => {
	const f = await fixture();
	try {
		assert.match(await f.svc.save(form({ name: "" })), /name/);
		assert.match(
			await f.svc.save(
				form({ schedule: { kind: "daily", time: "9am", timezone: "UTC" } }),
			),
			/09:30/,
		);
		assert.equal((await f.svc.snapshot()).tasks.length, 0);
		// The message stays on the tab until the next good save.
		assert.match((await f.svc.snapshot()).error, /09:30/);
		assert.equal(await f.svc.save(form()), undefined);
		assert.equal((await f.svc.snapshot()).error, undefined);
	} finally {
		await f.cleanup();
	}
});

test("posting messages with nobody there is its own question, and a task without it asks every time", async () => {
	const f = await fixture();
	try {
		// A task that was never approved sends no approval to the daemon.
		await f.svc.save(form());
		const [plain] = (await f.svc.snapshot()).tasks;
		assert.equal(plain.postMessages, undefined);
		await f.svc.runNow(plain.id);
		assert.notEqual(f.prompts[0][18], true);

		// Approving it asks once; declining saves nothing.
		asked.length = 0;
		answer = "Cancel";
		assert.match(
			await f.svc.save(form({ name: "Poster", postMessages: true })),
			/cannot post messages/,
		);
		assert.equal((await f.svc.snapshot()).tasks.length, 1);
		assert.match(asked[0].message, /post messages as you/);
		assert.deepEqual(asked[0].buttons, ["Approve message posting"]);
		answer = "Approve message posting";
		assert.equal(
			await f.svc.save(form({ name: "Poster", postMessages: true })),
			undefined,
		);
		const poster = (await f.svc.snapshot()).tasks.find(
			(row) => row.name === "Poster",
		);
		assert.equal(poster.postMessages, true);
		// The grant reaches the daemon as part of that run only.
		await f.svc.runNow(poster.id);
		assert.equal(f.prompts.at(-1)[18], true);

		// Editing an already approved task does not ask again, and clearing the
		// box takes the approval away.
		asked.length = 0;
		assert.equal(
			await f.svc.save(
				form({ id: poster.id, name: "Poster 2", postMessages: true }),
			),
			undefined,
		);
		assert.equal(asked.length, 0);
		assert.equal(
			await f.svc.save(form({ id: poster.id, name: "Poster 2" })),
			undefined,
		);
		const after = (await f.svc.snapshot()).tasks.find(
			(row) => row.id === poster.id,
		);
		assert.equal(after.postMessages, undefined);
	} finally {
		await f.cleanup();
	}
});

test("allowing changes is asked once, and declining leaves nothing saved", async () => {
	const f = await fixture();
	try {
		asked.length = 0;
		answer = "Cancel";
		assert.match(
			await f.svc.save(form({ permissions: "trusted" })),
			/stays read-only/,
		);
		assert.equal((await f.svc.snapshot()).tasks.length, 0);
		assert.equal(asked.length, 1);
		assert.match(asked[0].message, /make changes/);
		assert.deepEqual(asked[0].buttons, ["Allow changes"]);
		answer = "Allow changes";
		assert.equal(await f.svc.save(form({ permissions: "trusted" })), undefined);
		const [row] = (await f.svc.snapshot()).tasks;
		assert.equal(row.permissions, "trusted");
		// Editing the name of an already trusted task does not ask again.
		asked.length = 0;
		assert.equal(
			await f.svc.save(
				form({ id: row.id, name: "Renamed", permissions: "trusted" }),
			),
			undefined,
		);
		assert.equal(asked.length, 0);
		// Making a read-only task trusted asks.
		await f.svc.save(form({ name: "Other" }));
		const other = (await f.svc.snapshot()).tasks.find(
			(task) => task.name === "Other",
		);
		await f.svc.save(
			form({ id: other.id, name: "Other", permissions: "trusted" }),
		);
		assert.equal(asked.length, 1);
	} finally {
		answer = "Delete";
		await f.cleanup();
	}
});

test("running a read-only task starts a new chat in the read-only mode", async () => {
	const f = await fixture();
	try {
		await f.svc.save(form());
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.runNow(row.id);
		assert.equal(f.prompts.length, 1);
		const [
			sessionId,
			prompt,
			context,
			model,
			mode,
			unattended,
			,
			clientMessageId,
			,
			permission,
		] = f.prompts[0];
		assert.match(sessionId, /^[0-9a-f-]{36}$/);
		assert.equal(prompt, "Summarise what changed");
		assert.deepEqual(context, []);
		assert.equal(model, undefined);
		assert.equal(mode, "ask");
		assert.equal(unattended, true);
		assert.equal(permission, "review");
		assert.ok(clientMessageId);
		assert.equal(f.renamed.length, 1);
		assert.equal(f.renamed[0][0], sessionId);
		// A chat of its own says when the run started (local time).
		assert.match(
			f.renamed[0][1],
			/^Scheduled: Weekly summary · [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}\s?[AP]M$/,
		);
		// The run is on the task's record and links to its chat.
		const after = (await f.svc.snapshot()).tasks[0];
		assert.equal(after.last.kind, "manual");
		assert.equal(after.last.sessionId, sessionId);
		assert.equal(after.runs.length, 1);
	} finally {
		await f.cleanup();
	}
});

test("a new chat is named for the task and filed by the hook, once", async () => {
	const f = await fixture();
	try {
		const filed = [];
		const svc = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/app"],
			fileChat: (task, sessionId) =>
				filed.push([task.name, task.folder, sessionId]),
			now: () => new Date(f.clock.now),
		});
		await svc.save(form());
		const [row] = (await svc.snapshot()).tasks;
		await svc.runNow(row.id);
		assert.equal(filed.length, 1);
		assert.deepEqual(filed[0].slice(0, 2), ["Weekly summary", "/work/app"]);
		assert.equal(filed[0][2], f.prompts[0][0]);
	} finally {
		await f.cleanup();
	}
});

test("a task set to one chat sends every run there, queued behind what the chat is doing", async () => {
	const f = await fixture();
	try {
		const filed = [];
		const svc = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/app"],
			fileChat: (...args) => filed.push(args),
			now: () => new Date(f.clock.now),
		});
		assert.equal(
			await svc.save(form({ chatMode: "existing", chatId: "chat-keep" })),
			undefined,
		);
		const [row] = (await svc.snapshot()).tasks;
		assert.equal(row.chatMode, "existing");
		assert.equal(row.chatId, "chat-keep");
		assert.equal(row.chatTitle, "Weekly notes");
		await svc.runNow(row.id);
		await svc.runNow(row.id);
		assert.deepEqual(
			f.prompts.map((args) => args[0]),
			["chat-keep", "chat-keep"],
		);
		assert.equal(
			f.prompts[0][12],
			"after_run",
			"never a steer or a side question",
		);
		assert.deepEqual(f.renamed, [], "the person's chat keeps its name");
		assert.deepEqual(filed, [], "and its place among their folders");
		const after = (await svc.snapshot()).tasks[0];
		assert.equal(after.runs.length, 2);
		assert.equal(after.last.sessionId, "chat-keep");
	} finally {
		await f.cleanup();
	}
});

test("a task pointed at a chat that is gone starts a new one and keeps using it", async () => {
	const f = await fixture();
	try {
		const svc = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/app"],
			now: () => new Date(f.clock.now),
		});
		await svc.save(form({ chatMode: "existing", chatId: "chat-gone" }));
		const [row] = (await svc.snapshot()).tasks;
		assert.equal(row.chatTitle, "A chat that is gone");
		await svc.runNow(row.id);
		assert.equal(f.prompts.length, 1);
		const started = f.prompts[0][0];
		assert.notEqual(started, "chat-gone");
		// Named and filed like a new chat, and a plain turn (nothing to queue behind).
		assert.equal(f.prompts[0][12], undefined);
		assert.deepEqual(f.renamed, [[started, "Scheduled: Weekly summary"]]);
		const {
			tasks: [kept],
		} = await f.store.list();
		assert.equal(kept.chatId, started);
		// The next run goes to that chat.
		f.daemon.sessions.set(started, { id: started, title: "Scheduled" });
		await svc.runNow(row.id);
		assert.equal(f.prompts[1][0], started);
		assert.equal(f.prompts[1][12], "after_run");
	} finally {
		await f.cleanup();
	}
});

test("always one chat with no chat picked starts one on its first run", async () => {
	const f = await fixture();
	try {
		const svc = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/app"],
			now: () => new Date(f.clock.now),
		});
		await svc.save(form({ chatMode: "existing" }));
		const [row] = (await svc.snapshot()).tasks;
		assert.equal(row.chatMode, "existing");
		assert.equal(row.chatId, undefined);
		await svc.runNow(row.id);
		assert.equal(f.prompts.length, 1);
		const {
			tasks: [kept],
		} = await f.store.list();
		assert.equal(kept.chatId, f.prompts[0][0]);
	} finally {
		await f.cleanup();
	}
});

test("the screen is given the chats and folders to choose from", async () => {
	const f = await fixture();
	try {
		const data = await f.svc.snapshot();
		assert.deepEqual(data.chats, [{ id: "chat-keep", title: "Weekly notes" }]);
		assert.deepEqual(data.chatFolders, [
			{ project: "/work/app", hasSchedulingFolder: false, folders: [] },
		]);
	} finally {
		await f.cleanup();
	}
});

test("a cloud task's results can go to one chat; the choice stays on this computer", async () => {
	const cloud = fakeCloud();
	const f = await cloudFixture(cloud);
	try {
		assert.equal(
			await f.svc.save(
				form({ place: "cloud", chatMode: "existing", chatId: "chat-keep" }),
			),
			undefined,
		);
		const [row] = (await f.svc.snapshot()).tasks;
		assert.equal(row.chatMode, "existing");
		assert.equal(row.chatId, "chat-keep");
		const choices = await f.store.cloudChats();
		assert.equal(choices[row.id].chatMode, "existing");
		// A cloud task saved elsewhere keeps its results in the Library.
		await f.store.setCloudChat(row.id, undefined);
		assert.equal((await f.svc.snapshot()).tasks[0].chatMode, "none");
		// "Only in the Library" is a cloud task's choice alone: on this
		// computer a run needs a chat, so it gets a new one.
		assert.equal(
			await f.svc.save(form({ name: "Here", chatMode: "none" })),
			undefined,
		);
		const local = (await f.store.list()).tasks.find((t) => t.name === "Here");
		assert.equal(local.chatMode, "new");
	} finally {
		await f.cleanup();
	}
});

/** A service with a cloud whose task has finished runs, and a daemon that
 * records what it was asked. */
async function deliveryFixture(runs, over = {}) {
	const f = await fixture();
	// The choice is made before the runs below finish.
	f.clock.now = new Date("2026-11-10T00:00:00Z");
	const task = {
		id: "cloud-1",
		name: "MR sweep",
		prompt: "Review the MRs",
		folder: over.folder ?? "",
		place: "cloud",
		schedule: weekdays9,
		permissions: "read-only",
		enabled: true,
		createdAt: "2026-11-01T00:00:00Z",
		updatedAt: "2026-11-01T00:00:00Z",
		runs: [],
	};
	const answers = [];
	const cloud = {
		...fakeCloud(),
		list: async () => [{ task, runs: runs() }],
		answer: async (id) => {
			answers.push(id);
			if (over.answerFails) throw new Error("log gone");
			return over.answerText ?? "Two MRs need changes: !12 and !15.";
		},
	};
	const svc = new service.ScheduledTasksService({
		store: f.store,
		daemon: f.daemon,
		openFolders: () => [],
		cloud,
		...(over.projects ? { projects: over.projects, windowOnly: false } : {}),
		now: () => new Date(f.clock.now),
		scheduledHome: () => join(f.dir, "scheduled"),
		fileChat: over.fileChat ?? (() => undefined),
	});
	return { ...f, svc, task, answers };
}

const finishedRun = (over = {}) => ({
	id: "srv-run-1",
	trigger: "schedule",
	status: "completed",
	startedAt: "2026-11-20T09:00:00Z",
	finishedAt: "2026-11-20T09:05:00Z",
	cloudTaskId: "ct-1",
	...over,
});

test("a finished cloud run comes into a new chat once, with what it did", async () => {
	const f = await deliveryFixture(() => [
		finishedRun({
			mergeRequestUrl: "https://gitlab.example/mr/1",
			outputFiles: 2,
			artifactUrls: ["https://claude.ai/artifact/abc"],
		}),
		// Finished before the choice was made: it stays in the Library.
		finishedRun({
			id: "srv-run-0",
			finishedAt: "2026-11-01T09:05:00Z",
			cloudTaskId: "ct-0",
		}),
		// Still going: nothing to bring yet.
		finishedRun({ id: "srv-run-2", status: "running", finishedAt: undefined }),
	]);
	try {
		await f.store.setCloudChat(f.task.id, {
			chatMode: "new",
			since: "2026-11-10T00:00:00Z",
		});
		await f.svc.deliverCloudResults();
		await f.svc.deliverCloudResults();
		assert.equal(f.prompts.length, 1);
		const [sessionId, text, , , mode] = f.prompts[0];
		assert.equal(mode, "ask");
		assert.match(text, /"MR sweep" ran in the cloud and finished/);
		assert.match(text, /Two MRs need changes/);
		assert.match(text, /https:\/\/gitlab\.example\/mr\/1/);
		assert.match(text, /2 files/);
		assert.match(text, /https:\/\/claude\.ai\/artifact\/abc/);
		assert.deepEqual(f.answers, ["ct-1"]);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(f.renamed.length, 1);
		assert.equal(f.renamed[0][0], sessionId);
		assert.match(
			f.renamed[0][1],
			/^Scheduled: MR sweep · [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}\s?[AP]M$/,
		);
	} finally {
		await f.cleanup();
	}
});

test("a cloud run of a project no window has open comes into that project's chat", async () => {
	const project = await mkdtemp(
		join(tmpdir(), "hitchquill-scheduled-project-"),
	);
	const projectPrompts = [];
	const projectRenamed = [];
	const filed = [];
	const asked = [];
	const f = await deliveryFixture(() => [finishedRun()], {
		folder: project,
		fileChat: (task, sessionId) => filed.push([task.folder, sessionId]),
		projects: {
			on: () => true,
			daemon: async (folder) => {
				asked.push(folder);
				return {
					prompt: async (...args) => {
						projectPrompts.push(args);
						return { runId: "run-p", queued: false };
					},
					renameSession: async (...args) => {
						projectRenamed.push(args);
					},
					getSession: async () => undefined,
					onUpdate: () => ({ dispose() {} }),
				};
			},
		},
	});
	try {
		await f.store.setCloudChat(f.task.id, {
			chatMode: "new",
			since: "2026-11-10T00:00:00Z",
		});
		// Long after it finished: another project's results wait a while first.
		f.clock.now = new Date("2026-11-21T09:05:00Z");
		await f.svc.deliverCloudResults();
		await new Promise((resolve) => setImmediate(resolve));
		// The project's HitchQuill keeps it, not the window's (Personal).
		assert.deepEqual(asked, [project]);
		assert.equal(f.prompts.length, 0);
		assert.equal(f.renamed.length, 0);
		assert.equal(projectPrompts.length, 1);
		const sessionId = projectPrompts[0][0];
		assert.match(projectRenamed[0][1], /^Scheduled: MR sweep/);
		// And it is filed in the project's Scheduled tasks folder.
		assert.deepEqual(filed, [[project, sessionId]]);
	} finally {
		await f.cleanup();
		await rm(project, { recursive: true, force: true });
	}
});

test("a report comes into the chat whole, however long", async () => {
	const long = `${"| !12 | review | done |\n".repeat(400)}END`;
	assert.ok(long.length > 5_000);
	const f = await deliveryFixture(() => [finishedRun()], {
		answerText: long,
	});
	try {
		await f.store.setCloudChat(f.task.id, {
			chatMode: "new",
			since: "2026-11-10T00:00:00Z",
		});
		await f.svc.deliverCloudResults();
		const text = f.prompts[0][1];
		assert.ok(text.includes(long), "the whole report, past 1500 characters");
		assert.doesNotMatch(text, /Cut here/);
	} finally {
		await f.cleanup();
	}
	const huge = `${"x".repeat(200_000)}TAIL`;
	const g = await deliveryFixture(() => [finishedRun()], { answerText: huge });
	try {
		await g.store.setCloudChat(g.task.id, {
			chatMode: "new",
			since: "2026-11-10T00:00:00Z",
		});
		await g.svc.deliverCloudResults();
		assert.ok(g.prompts[0][1].includes(huge), "never cut, however long");
	} finally {
		await g.cleanup();
	}
});

test("a cloud result goes to the one chat picked, or to a new one it keeps when there is none", async () => {
	const f = await deliveryFixture(() => [finishedRun()]);
	try {
		await f.store.setCloudChat(f.task.id, {
			chatMode: "existing",
			chatId: "chat-keep",
			since: "2026-11-10T00:00:00Z",
		});
		await f.svc.deliverCloudResults();
		assert.equal(f.prompts.length, 1);
		assert.equal(f.prompts[0][0], "chat-keep");
		assert.equal(f.prompts[0][12], "after_run");
		assert.deepEqual(f.renamed, []);
	} finally {
		await f.cleanup();
	}
	const gone = await deliveryFixture(() => [finishedRun()]);
	try {
		await gone.store.setCloudChat(gone.task.id, {
			chatMode: "existing",
			chatId: "chat-deleted",
			since: "2026-11-10T00:00:00Z",
		});
		await gone.svc.deliverCloudResults();
		assert.equal(gone.prompts.length, 1);
		const started = gone.prompts[0][0];
		assert.notEqual(started, "chat-deleted");
		const choice = (await gone.store.cloudChats())[gone.task.id];
		assert.equal(choice.chatId, started);
		assert.equal(
			choice.since,
			"2026-11-10T00:00:00.000Z",
			"the choice keeps its start",
		);
	} finally {
		await gone.cleanup();
	}
	// Two results waiting and no chat yet: both go to the one chat started.
	const two = await deliveryFixture(() => [
		finishedRun(),
		finishedRun({
			id: "srv-run-2",
			cloudTaskId: "ct-2",
			startedAt: "2026-11-21T09:00:00Z",
			finishedAt: "2026-11-21T09:05:00Z",
		}),
	]);
	try {
		await two.store.setCloudChat(two.task.id, {
			chatMode: "existing",
			since: "2026-11-10T00:00:00Z",
		});
		// A chat exists once its first message is sent.
		const send = two.daemon.prompt;
		two.daemon.prompt = async (...args) => {
			two.daemon.sessions.set(args[0], { id: args[0], title: "Scheduled" });
			return send(...args);
		};
		await two.svc.deliverCloudResults();
		// Both arrive together, in one message to the one chat.
		assert.equal(two.prompts.length, 1);
		assert.match(
			two.prompts[0][1],
			/ran 2 times in the cloud while you were away/,
		);
		const choice = (await two.store.cloudChats())[two.task.id];
		assert.equal(choice.chatId, two.prompts[0][0]);
	} finally {
		await two.cleanup();
	}
});

test("a window with the task's project brings its result in; another waits first", async () => {
	const f = await deliveryFixture(() => [finishedRun()]);
	try {
		await f.store.setCloudChat(f.task.id, {
			chatMode: "new",
			since: "2026-11-10T00:00:00Z",
		});
		f.clock.now = new Date("2026-11-20T09:06:00Z");
		const elsewhere = { ...f.task, folder: "/work/beacon" };
		const cloud = {
			...fakeCloud(),
			list: async () => [{ task: elsewhere, runs: [finishedRun()] }],
			answer: async () => "done",
		};
		const other = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/other"],
			cloud,
			now: () => new Date(f.clock.now),
			scheduledHome: () => join(f.dir, "scheduled"),
			fileChat: () => undefined,
		});
		// Just finished: a window without the project leaves it.
		await other.deliverCloudResults();
		assert.equal(f.prompts.length, 0);
		// The window that has it open brings it in.
		const home = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/beacon"],
			cloud,
			now: () => new Date(f.clock.now),
			scheduledHome: () => join(f.dir, "scheduled"),
			fileChat: () => undefined,
		});
		await home.deliverCloudResults();
		assert.equal(f.prompts.length, 1);
		// With the project open nowhere, another window takes it after a while.
		const late = await deliveryFixture(() => [finishedRun()]);
		try {
			await late.store.setCloudChat(late.task.id, {
				chatMode: "new",
				since: "2026-11-10T00:00:00Z",
			});
			late.clock.now = new Date("2026-11-20T09:30:00Z");
			await new service.ScheduledTasksService({
				store: late.store,
				daemon: late.daemon,
				openFolders: () => ["/work/other"],
				cloud,
				now: () => new Date(late.clock.now),
				scheduledHome: () => join(late.dir, "scheduled"),
				fileChat: () => undefined,
			}).deliverCloudResults();
			assert.equal(late.prompts.length, 1);
		} finally {
			await late.cleanup();
		}
	} finally {
		await f.cleanup();
	}
});

test("a developer's window never shows or brings in another project's cloud task", async () => {
	const f = await deliveryFixture(() => [finishedRun()]);
	try {
		await f.store.setCloudChat(f.task.id, {
			chatMode: "new",
			since: "2026-11-10T00:00:00Z",
		});
		f.clock.now = new Date("2026-11-20T10:00:00Z");
		const beacon = { ...f.task, folder: "/work/beacon" };
		const cloud = {
			...fakeCloud(),
			list: async () => [{ task: beacon, runs: [finishedRun()] }],
			answer: async () => "done",
		};
		const open = (folders, windowOnly) =>
			new service.ScheduledTasksService({
				store: f.store,
				daemon: f.daemon,
				openFolders: () => folders,
				cloud,
				windowOnly,
				now: () => new Date(f.clock.now),
				scheduledHome: () => join(f.dir, "scheduled"),
				fileChat: () => undefined,
			});
		const vss = open(["/work/vss"], true);
		// Long after it finished, so the wait for other windows is over.
		await vss.deliverCloudResults();
		assert.equal(f.prompts.length, 0);
		assert.equal((await vss.snapshot()).tasks.length, 0);
		// A business window sees everything.
		assert.equal((await open(["/work/vss"], false).snapshot()).tasks.length, 1);
		// So does the app layout's one window, even with no folder open, and
		// it reads the switch on every call.
		let classic = true;
		const app = open([], () => classic);
		assert.equal((await app.snapshot()).tasks.length, 0);
		classic = false;
		assert.equal((await app.snapshot()).tasks.length, 1);
		// The window with the project has it.
		const home = open(["/work/beacon"], true);
		assert.equal((await home.snapshot()).tasks.length, 1);
		await home.deliverCloudResults();
		assert.equal(f.prompts.length, 1);
	} finally {
		await f.cleanup();
	}
});

test("a cloud task kept in the Library brings nothing into a chat", async () => {
	const f = await deliveryFixture(() => [finishedRun()]);
	try {
		await f.store.setCloudChat(f.task.id, {
			chatMode: "none",
			since: "2026-11-10T00:00:00Z",
		});
		await f.svc.deliverCloudResults();
		assert.equal(f.prompts.length, 0);
		assert.deepEqual(f.answers, []);
	} finally {
		await f.cleanup();
	}
});

test("the result prompt says what a failed run reported, or that it left nothing", () => {
	const task = { name: "Sweep" };
	const failed = service.deliveryPrompt(
		task,
		{
			status: "failed",
			error: "The pod ran out of time",
			startedAt: "2026-11-20T09:00:00Z",
		},
		"",
	);
	assert.match(failed, /"Sweep" ran in the cloud and failed/);
	assert.match(failed, /left no written answer/);
	assert.doesNotMatch(failed, /HitchQuill server/);
});

test("the result prompt names the cloud run's own start and cost for the chat to show", () => {
	const one = service.deliveryPrompt(
		{ name: "Sweep" },
		{
			status: "done",
			startedAt: "2026-12-08T09:29:00Z",
			finishedAt: "2026-12-08T09:50:00Z",
			costMicros: 5_250_000,
		},
		"ok",
	);
	assert.match(
		one,
		/^Cloud run: started 2026-12-08T09:29:00Z · cost \$5\.25$/m,
	);
	const free = service.deliveryPrompt(
		{ name: "Sweep" },
		{ status: "done", startedAt: "2026-12-08T09:29:00Z" },
		"ok",
	);
	assert.match(free, /^Cloud run: started 2026-12-08T09:29:00Z$/m);
	assert.equal(
		service.cloudRunLine([
			{ startedAt: "a", costMicros: 1_000_000 },
			{ startedAt: "b", costMicros: 2_500_000 },
		]),
		"Cloud runs: 2 · cost $3.50",
	);
});

/** A service whose daemon holds chats with messages, over a real folder on disk. */
async function resultFixture(messagesFor) {
	const f = await fixture();
	const project = await mkdtemp(join(tmpdir(), "hitchquill-result-project-"));
	f.daemon.getSession = async (id) => ({
		id,
		title: "x",
		messages: messagesFor(id),
	});
	const svc = new service.ScheduledTasksService({
		store: f.store,
		daemon: f.daemon,
		openFolders: () => [project],
		fileChat: () => undefined,
		now: () => new Date(f.clock.now),
	});
	const done = async () => {
		await f.cleanup();
		await rm(project, { recursive: true, force: true });
	};
	return { ...f, svc, project, done };
}

const reply = (runId, content) => ({
	id: `m-${runId}`,
	role: "assistant",
	runId,
	content,
});

test("a task shows what its latest run answered, the first part of it", async () => {
	const f = await resultFixture(() => [
		{ id: "u", role: "user", runId: "run-1", content: "Summarise" },
		reply("run-1", "First draft"),
		reply("run-1", `Final answer. ${"x".repeat(3000)}`),
	]);
	try {
		await f.svc.save(form({ folder: f.project }));
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.runNow(row.id);
		const { last } = (await f.svc.snapshot()).tasks[0];
		assert.match(last.result, /^Final answer\. x+…$/);
		assert.ok(last.result.length <= 1501, "only the first part is carried");
	} finally {
		await f.done();
	}
});

test("a task that keeps one chat shows its own latest run, never an older run's answer", async () => {
	const f = await resultFixture(() => [
		reply("run-old", "Old answer"),
		reply("run-1", "Newest answer"),
	]);
	try {
		await f.svc.save(
			form({ folder: f.project, chatMode: "existing", chatId: "chat-keep" }),
		);
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.runNow(row.id);
		assert.equal(
			(await f.svc.snapshot()).tasks[0].last.result,
			"Newest answer",
		);
		// A run with no id yet cannot be matched in a shared chat: nothing is guessed.
		const { runs } = await f.store.list();
		await f.store.updateRun(runs[0].id, { runId: undefined });
		assert.equal((await f.svc.snapshot()).tasks[0].last.result, undefined);
	} finally {
		await f.done();
	}
});

test("no answer is shown for a run that never started or a chat that cannot be read", async () => {
	const f = await resultFixture(() => {
		throw new Error("chat unreadable");
	});
	try {
		await f.svc.save(form({ folder: f.project }));
		const [row] = (await f.svc.snapshot()).tasks;
		assert.equal(row.last, undefined, "nothing has run yet");
		await f.svc.runNow(row.id);
		const after = (await f.svc.snapshot()).tasks[0];
		assert.equal(after.last.result, undefined);
		assert.ok(after.last.sessionId, "the run still links to its chat");
	} finally {
		await f.done();
	}
});

test("a finished run's answer is read once, not on every redraw", async () => {
	let reads = 0;
	const f = await resultFixture(() => {
		reads++;
		return [reply("run-1", "Done")];
	});
	try {
		await f.svc.save(form({ folder: f.project }));
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.runNow(row.id);
		const sessionId = f.prompts[0][0];
		for (const listener of f.listeners)
			listener(sessionId, "run-1", { type: "done" });
		await new Promise((resolve) => setTimeout(resolve, 50));
		reads = 0;
		await f.svc.snapshot();
		await f.svc.snapshot();
		await f.svc.snapshot();
		assert.equal(reads, 1);
	} finally {
		await f.done();
	}
});

test("the app layout runs a task of a project that is not open in that project's own HitchQuill", async () => {
	const f = await fixture();
	const project = await mkdtemp(
		join(tmpdir(), "hitchquill-scheduled-project-"),
	);
	try {
		// Saved where the project was open.
		const here = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => [project],
			now: () => new Date(f.clock.now),
			scheduledHome: () => join(f.dir, "scheduled"),
			fileChat: () => undefined,
		});
		await here.save(form({ folder: project }));
		const [row] = (await here.snapshot()).tasks;
		here.dispose();
		// The app layout has no project open.
		const projectPrompts = [];
		const projectListeners = [];
		const cancelled = [];
		const projectDaemon = {
			...f.daemon,
			prompt: async (...args) => {
				projectPrompts.push(args);
				return { runId: "run-p", queued: false };
			},
			getSession: async () => undefined,
			cancel: async (id) => {
				cancelled.push(id);
				return true;
			},
			onUpdate: (listener) => {
				projectListeners.push(listener);
				return { dispose() {} };
			},
		};
		const asked = [];
		const app = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => [],
			windowOnly: false,
			projects: {
				on: () => true,
				daemon: async (folder) => {
					asked.push(folder);
					return projectDaemon;
				},
			},
			now: () => new Date(f.clock.now),
			scheduledHome: () => join(f.dir, "scheduled"),
			fileChat: () => undefined,
		});
		await app.runNow(row.id);
		// The project's daemon ran it, in the project (no folder of its own).
		assert.deepEqual(asked, [project]);
		assert.equal(f.prompts.length, 0);
		assert.equal(projectPrompts.length, 1);
		assert.equal(projectPrompts[0][15], undefined);
		const sessionId = projectPrompts[0][0];
		// Its chat finishing there marks the run.
		for (const listener of projectListeners)
			listener(sessionId, "run-p", { type: "done" });
		await new Promise((resolve) => setTimeout(resolve, 50));
		const { runs } = await f.store.list();
		assert.equal(runs.at(-1).status, "completed");
		// A second run reuses the same daemon; stopping it goes there too.
		await app.runNow(row.id);
		assert.deepEqual(asked, [project]);
		await app.stop(row.id);
		assert.deepEqual(cancelled, [projectPrompts[1][0]]);
		app.dispose();
	} finally {
		await rm(project, { recursive: true, force: true });
		await f.cleanup();
	}
});

test("the editor is told whether a project has a Scheduled tasks folder, and can make one", async () => {
	const f = await resultFixture(() => []);
	try {
		let [entry] = (await f.svc.snapshot()).chatFolders;
		assert.equal(entry.project, f.project);
		assert.equal(entry.hasSchedulingFolder, false);
		assert.deepEqual(entry.folders, []);
		await f.svc.createSchedulingFolder(f.project);
		[entry] = (await f.svc.snapshot()).chatFolders;
		assert.equal(entry.hasSchedulingFolder, true);
		assert.deepEqual(
			entry.folders.map((folder) => folder.label),
			["Scheduled tasks"],
		);
		// Asking again makes no second folder.
		await f.svc.createSchedulingFolder(f.project);
		assert.equal((await f.svc.snapshot()).chatFolders[0].folders.length, 1);
		// A project that is not open is left alone.
		await f.svc.createSchedulingFolder("/somewhere/else");
		// And the next chat is filed there with no more setup.
		const svc2 = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => [f.project],
			now: () => new Date(f.clock.now),
		});
		await svc2.save(form({ folder: f.project, name: "Brand new" }));
		const row = (await svc2.snapshot()).tasks.find(
			(task) => task.name === "Brand new",
		);
		await svc2.runNow(row.id);
		const layout = chatFolders.readChatFolders(f.project);
		const taskFolder = layout.folders.find(
			(folder) => folder.name === "Brand new",
		);
		assert.equal(taskFolder?.parentId, layout.folders[0].id);
		assert.deepEqual(
			Object.values(layout.membership),
			[taskFolder.id],
			"one chat, filed in a folder made for its task inside Scheduled tasks",
		);
	} finally {
		await f.done();
	}
});

test("a trusted task starts in the sandbox, with a chosen model", async () => {
	const f = await fixture();
	try {
		answer = "Allow changes";
		await f.svc.save(
			form({ permissions: "trusted", model: "claude-sonnet-5-5" }),
		);
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.runNow(row.id);
		const args = f.prompts[0];
		assert.equal(args[3], "claude-sonnet-5-5");
		assert.equal(args[4], undefined);
		assert.equal(args[9], "sandbox");
	} finally {
		answer = "Delete";
		await f.cleanup();
	}
});

test("the run's record follows its chat to the end", async () => {
	const f = await fixture();
	try {
		await f.svc.save(form());
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.runNow(row.id);
		const sessionId = f.prompts[0][0];
		for (const listener of f.listeners)
			listener(sessionId, "run-1", { type: "done" });
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal((await f.svc.snapshot()).tasks[0].last.status, "completed");
	} finally {
		await f.cleanup();
	}
});

test("pausing, resuming and deleting a task", async () => {
	const f = await fixture();
	try {
		await f.svc.save(form());
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.setEnabled(row.id, false);
		let [paused] = (await f.svc.snapshot()).tasks;
		assert.equal(paused.enabled, false);
		assert.equal(paused.next, undefined, "a paused task has no next run");
		await f.svc.setEnabled(row.id, true);
		[paused] = (await f.svc.snapshot()).tasks;
		assert.ok(paused.next);
		// Deleting asks first; declining keeps it.
		asked.length = 0;
		answer = "Cancel";
		await f.svc.remove(row.id);
		assert.equal((await f.svc.snapshot()).tasks.length, 1);
		answer = "Delete";
		await f.svc.remove(row.id);
		assert.equal((await f.svc.snapshot()).tasks.length, 0);
		assert.match(asked[0].message, /Delete "Weekly summary"/);
	} finally {
		await f.cleanup();
	}
});

/** A server stand-in: what it holds, and what it was asked. */
function fakeCloud(over = {}) {
	const held = [];
	const calls = [];
	return {
		held,
		calls,
		availability: async () => ({ ok: true }),
		list: async () => held.map((task) => ({ task, runs: [] })),
		save: async (task, input) => {
			calls.push(["save", input.permissions]);
			const saved = {
				...task,
				...input,
				id: task.id,
				place: "cloud",
				enabled: true,
				cloudId: task.id,
			};
			const at = held.findIndex((entry) => entry.id === task.id);
			if (at >= 0) held[at] = saved;
			else held.push(saved);
			return saved;
		},
		setEnabled: async (task, enabled) => calls.push(["enabled", enabled]),
		remove: async (task) => {
			calls.push(["remove"]);
			held.splice(held.indexOf(task), 1);
		},
		runNow: async () => calls.push(["run-now"]),
		waitingTaskIds: async () => over.waiting ?? [],
		startWaiting: async (id) => {
			calls.push(["start-waiting", id]);
			return true;
		},
	};
}

async function cloudFixture(cloud, extra = {}) {
	const f = await fixture();
	const svc = new service.ScheduledTasksService({
		...extra,
		store: f.store,
		daemon: {
			prompt: async () => ({ runId: "r" }),
			renameSession: async () => undefined,
			databricksSignInNeeded: async () => false,
			getSession: async () => undefined,
			listSessionSummaries: async () => [],
			onUpdate: () => ({ dispose() {} }),
		},
		openFolders: () => ["/work/app"],
		cloud,
		now: () => new Date(f.clock.now),
	});
	return { ...f, svc };
}

test("a cloud task is saved on the server and listed beside the local ones", async () => {
	const cloud = fakeCloud();
	const f = await cloudFixture(cloud);
	try {
		await f.svc.save(form({ name: "Local one" }));
		assert.equal(
			await f.svc.save(form({ name: "Cloud one", place: "cloud" })),
			undefined,
		);
		const data = await f.svc.snapshot();
		assert.equal(data.canCloud, true);
		assert.deepEqual(
			data.tasks.map((task) => [task.name, task.place]),
			[
				["Local one", "computer"],
				["Cloud one", "cloud"],
			],
		);
		assert.deepEqual(cloud.calls, [["save", "read-only"]]);
		// Nothing for the cloud task is kept in the local file.
		assert.equal((await f.store.list()).tasks.length, 1);
	} finally {
		await f.cleanup();
	}
});

/** The picker and the one-line summary a cloud task's form uses. */
function fakeFiles(paths = ["/home/me/notes"]) {
	const picked = [];
	return {
		picked,
		files: {
			pick: async (startAt) => {
				picked.push(startAt);
				return paths;
			},
			summarize: async (chosen) => ({
				text: `${chosen.length} files, 3 KB; 1 left out (secrets, dependencies, build output)`,
			}),
		},
	};
}

test("a cloud task has no files unless some are chosen in the form", async () => {
	const cloud = fakeCloud();
	const inputs = [];
	const original = cloud.save;
	cloud.save = async (task, input) => {
		inputs.push(input);
		return original(task, input);
	};
	const f = await cloudFixture(cloud);
	try {
		assert.equal(
			await f.svc.save(
				form({ name: "Stock price", place: "cloud", folder: "" }),
			),
			undefined,
		);
		// Nothing chosen: no files, and the form needs no project.
		assert.equal(inputs[0].files, undefined);
		const [row] = (await f.svc.snapshot()).tasks;
		assert.equal(row.hasFiles, undefined);
		assert.equal(row.folderName, "No project");
	} finally {
		await f.cleanup();
	}
});

test("files are chosen in the form, described there, and sent only when it is saved", async () => {
	const cloud = fakeCloud();
	const inputs = [];
	const original = cloud.save;
	cloud.save = async (task, input) => {
		inputs.push(input);
		return original(task, input);
	};
	const fake = fakeFiles(["/home/me/notes", "/home/me/a.md"]);
	const f = await cloudFixture(cloud, { files: fake.files });
	try {
		await f.svc.chooseFiles("new", "/work/app");
		assert.deepEqual(fake.picked, ["/work/app"]);
		const data = await f.svc.snapshot();
		// What is shown: how much and what is left out. Nothing was sent.
		assert.deepEqual(data.draftFiles, {
			key: "new",
			text: "2 files, 3 KB; 1 left out (secrets, dependencies, build output)",
		});
		assert.equal(inputs.length, 0);
		assert.equal(
			await f.svc.save(
				form({ name: "Digest", place: "cloud", folder: "", files: "chosen" }),
			),
			undefined,
		);
		assert.deepEqual(inputs[0].files, {
			paths: ["/home/me/notes", "/home/me/a.md"],
		});
		// The draft is spent once the task is saved.
		assert.equal((await f.svc.snapshot()).draftFiles, undefined);
	} finally {
		await f.cleanup();
	}
});

test("files can be removed from the form, and a draft for another task is not used", async () => {
	const cloud = fakeCloud();
	const f = await cloudFixture(cloud, { files: fakeFiles().files });
	try {
		await f.svc.chooseFiles("new");
		f.svc.clearFiles();
		assert.equal((await f.svc.snapshot()).draftFiles, undefined);
		assert.match(
			await f.svc.save(form({ place: "cloud", folder: "", files: "chosen" })),
			/Choose the files again/,
		);
		await f.svc.chooseFiles("some-other-task");
		assert.match(
			await f.svc.save(form({ place: "cloud", folder: "", files: "chosen" })),
			/Choose the files again/,
		);
	} finally {
		await f.cleanup();
	}
});

test("a task that has files shows them, and editing can keep them", async () => {
	const cloud = fakeCloud();
	const inputs = [];
	const original = cloud.save;
	cloud.save = async (task, input) => {
		inputs.push(input);
		return original(task, input);
	};
	cloud.rememberedFiles = () => ["/home/me/notes", "/home/me/a.md"];
	cloud.held.push({
		id: "c9",
		name: "With files",
		prompt: "Do it",
		folder: "",
		bundleId: "99999999-9999-9999-9999-999999999999",
		place: "cloud",
		schedule: weekdays9,
		permissions: "read-only",
		enabled: true,
		createdAt: "2026-11-20T10:00:00.000Z",
		updatedAt: "2026-11-20T10:00:00.000Z",
		handledThrough: "2026-11-20T10:00:00.000Z",
	});
	const f = await cloudFixture(cloud);
	try {
		const [row] = (await f.svc.snapshot()).tasks;
		assert.equal(row.hasFiles, true);
		assert.equal(row.filesText, "Kept with this task: notes, a.md");
		assert.equal(row.folderName, "Files you chose");
		await f.svc.save(
			form({ id: "c9", place: "cloud", folder: "", files: "keep" }),
		);
		assert.equal(inputs[0].files, "keep");
	} finally {
		await f.cleanup();
	}
});

test("a cloud task shows the project's name when its folder is not open, and asks before trusted", async () => {
	const cloud = fakeCloud();
	cloud.held.push({
		id: "c1",
		name: "Elsewhere",
		prompt: "Do it",
		folder: "https://gitlab.example.com/team/other.git",
		place: "cloud",
		schedule: weekdays9,
		permissions: "read-only",
		enabled: true,
		createdAt: "2026-11-20T10:00:00.000Z",
		updatedAt: "2026-11-20T10:00:00.000Z",
		handledThrough: "2026-11-20T10:00:00.000Z",
	});
	const f = await cloudFixture(cloud);
	try {
		const [row] = (await f.svc.snapshot()).tasks;
		assert.equal(row.folderName, "other");
		asked.length = 0;
		answer = "Cancel";
		assert.match(
			await f.svc.save(
				form({ id: "c1", place: "cloud", permissions: "trusted" }),
			),
			/stays read-only/,
		);
		assert.equal(asked.length, 1);
		assert.deepEqual(cloud.calls, []);
	} finally {
		answer = "Delete";
		await f.cleanup();
	}
});

test("pause, run now and delete on a cloud task go to the server", async () => {
	const cloud = fakeCloud();
	const f = await cloudFixture(cloud);
	try {
		await f.svc.save(form({ place: "cloud" }));
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.setEnabled(row.id, false);
		await f.svc.runNow(row.id);
		answer = "Delete";
		await f.svc.remove(row.id);
		assert.deepEqual(cloud.calls.slice(1), [
			["enabled", false],
			["run-now"],
			["remove"],
		]);
	} finally {
		await f.cleanup();
	}
});

test("pausing a cloud task the server cannot be asked about says why, instead of nothing", async () => {
	const cloud = fakeCloud();
	const f = await cloudFixture(cloud);
	try {
		await f.svc.save(form({ place: "cloud" }));
		const [row] = (await f.svc.snapshot()).tasks;
		cloud.find = async () => {
			throw new Error("connect ECONNREFUSED");
		};
		await assert.rejects(f.svc.setEnabled(row.id, false), /ECONNREFUSED/);
		// Not this computer's "That task no longer exists", and no call made.
		cloud.find = async () => undefined;
		await assert.rejects(f.svc.setEnabled(row.id, false), /deleted elsewhere/);
		assert.deepEqual(
			cloud.calls.filter(([name]) => name === "enabled"),
			[],
		);
		// Found with one quick lookup, it goes to the server.
		cloud.find = async (id) => ({ ...row, id, place: "cloud" });
		cloud.list = async () => {
			throw new Error("the full list is not needed for an action");
		};
		await f.svc.setEnabled(row.id, false);
		assert.deepEqual(cloud.calls.at(-1), ["enabled", false]);
	} finally {
		await f.cleanup();
	}
});

test("a local task's actions never wait on the server", async () => {
	const cloud = fakeCloud();
	cloud.find = async () => {
		throw new Error("the server was asked about a local task");
	};
	const f = await cloudFixture(cloud);
	try {
		await f.svc.save(form({ name: "Local one" }));
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.setEnabled(row.id, false);
		const after = (await f.svc.snapshot()).tasks.find((t) => t.id === row.id);
		assert.equal(after.enabled, false);
	} finally {
		await f.cleanup();
	}
});

test("a finished cloud run's card shows what its agent said, read once", async () => {
	const cloud = fakeCloud();
	const reads = [];
	cloud.answer = async (id) => {
		reads.push(id);
		return "Reviewed 2 merge requests: both fine.";
	};
	const f = await cloudFixture(cloud);
	try {
		await f.svc.save(form({ place: "cloud", name: "Review sweep" }));
		const list = cloud.list;
		cloud.list = async () =>
			(await list()).map((row) => ({
				...row,
				runs: [
					{
						id: "run-1",
						taskId: row.task.id,
						slot: "2026-12-03T18:00:00Z",
						startedAt: "2026-12-03T18:00:01Z",
						finishedAt: "2026-12-03T18:22:00Z",
						kind: "scheduled",
						status: "completed",
						cloudTaskId: "cloud-1",
						result: "Its changes are on hitchquill/x.",
					},
				],
			}));
		const first = (await f.svc.snapshot()).tasks[0];
		assert.equal(
			first.last.result,
			"Reviewed 2 merge requests: both fine.\n\nIts changes are on hitchquill/x.",
		);
		await f.svc.snapshot();
		assert.deepEqual(reads, ["cloud-1"], "a finished run's log is read once");
		// A log that cannot be read leaves the line the run has.
		cloud.answer = async () => {
			throw new Error("503");
		};
		const g = await cloudFixture(cloud);
		try {
			await g.svc.save(form({ place: "cloud", name: "Other" }));
			const row = (await g.svc.snapshot()).tasks[0];
			assert.equal(row.last.result, "Its changes are on hitchquill/x.");
		} finally {
			await g.cleanup();
		}
	} finally {
		await f.cleanup();
	}
});

test("a cloud run's progress opens in its own tab, named for the task", async () => {
	const opened = [];
	const f = await cloudFixture(fakeCloud(), {
		openCloudRun: async (id, title) => opened.push([id, title]),
	});
	try {
		await f.svc.openRun("cloud-run-1", "Beacon MR review sweep");
		await f.svc.openRun("cloud-run-2", "  ");
		assert.deepEqual(opened, [
			["cloud-run-1", "Beacon MR review sweep"],
			["cloud-run-2", "Scheduled task"],
		]);
	} finally {
		await f.cleanup();
	}
});

test("a server that cannot be reached shows a message and leaves the local tasks", async () => {
	const cloud = fakeCloud();
	cloud.list = async () => {
		throw new Error("connect ECONNREFUSED");
	};
	const f = await cloudFixture(cloud);
	try {
		await f.svc.save(form());
		const data = await f.svc.snapshot();
		assert.equal(data.tasks.length, 1);
		assert.match(data.error, /Cloud tasks could not be loaded/);
		// It says what happened, not the network library's words.
		assert.match(data.error, /could not reach the server/);
		assert.doesNotMatch(data.error, /ECONNREFUSED/);
	} finally {
		await f.cleanup();
	}
});

test("runs that waited for this computer are offered once, and started only if the person says so", async () => {
	const cloud = fakeCloud({ waiting: ["c1"] });
	cloud.held.push({
		id: "c1",
		name: "Nightly check",
		prompt: "Do it",
		folder: "/work/app",
		place: "cloud",
		schedule: weekdays9,
		permissions: "read-only",
		enabled: true,
		createdAt: "2026-11-20T10:00:00.000Z",
		updatedAt: "2026-11-20T10:00:00.000Z",
		handledThrough: "2026-11-20T10:00:00.000Z",
	});
	const f = await cloudFixture(cloud);
	try {
		toasts.length = 0;
		toast = "Not now";
		await f.svc.offerWaiting();
		assert.equal(toasts.length, 1);
		assert.match(
			toasts[0].message,
			/"Nightly check" was due while your computer was off/,
		);
		assert.deepEqual(toasts[0].buttons, ["Start now", "Not now"]);
		assert.deepEqual(cloud.calls, []);
		toast = "Start now";
		await f.svc.offerWaiting();
		assert.deepEqual(cloud.calls, [["start-waiting", "c1"]]);
		// Nothing waiting: no question.
		toasts.length = 0;
		const quiet = await cloudFixture(fakeCloud());
		await quiet.svc.offerWaiting();
		assert.equal(toasts.length, 0);
		await quiet.cleanup();
	} finally {
		await f.cleanup();
	}
});

test("a cloud task needs the cloud to be available", async () => {
	const f = await fixture();
	try {
		assert.match(await f.svc.save(form({ place: "cloud" })), /not available/);
	} finally {
		await f.cleanup();
	}
});

test("a task keeps its model and thinking effort, and each run asks for them", async () => {
	const f = await fixture();
	try {
		assert.equal(
			await f.svc.save(form({ model: "m-1", effort: "high" })),
			undefined,
		);
		const data = await f.svc.snapshot();
		assert.equal(data.tasks[0].model, "m-1");
		assert.equal(data.tasks[0].effort, "high");
		await f.svc.runNow(data.tasks[0].id);
		// prompt(session, prompt, context, model, mode, unattended, limits, run id, effort)
		assert.equal(f.prompts[0][3], "m-1");
		assert.equal(f.prompts[0][8], "high");
		// Cleared, it is gone and the run asks for none.
		await f.svc.save(form({ id: data.tasks[0].id, model: "", effort: "" }));
		const [row] = (await f.svc.snapshot()).tasks;
		assert.equal(row.effort, undefined);
		await f.svc.runNow(row.id);
		assert.equal(f.prompts[1][8], undefined);
	} finally {
		await f.cleanup();
	}
});

test("the form has a thinking effort next to the model, and the host lists the models", () => {
	const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
	const page = read("../extension/media/library.js");
	assert.match(page, /"Thinking effort"/);
	assert.match(page, /select\("effort", "sched-effort", efforts\)/);
	// The task's models were never passed in, so the model field never appeared.
	// Each comes with the efforts it takes, so the form offers only those.
	const host = read("../extension/src/extension.ts");
	assert.match(
		host,
		/models: async \(\) =>\s*\(await daemon\.listModels\(\)\)\.map\(\(item\) => \(\{/,
	);
	assert.match(host, /item\.supportsReasoningEffort/);
});

test("a task with no project works in a folder of its own under ~/.hitchquill/scheduled, not the current folder", async () => {
	const f = await fixture();
	try {
		assert.equal(await f.svc.save(form({ folder: "" })), undefined);
		const [row] = (await f.svc.snapshot()).tasks;
		assert.equal(row.folderName, "No project");
		await f.svc.runNow(row.id);
		// prompt(..., workingFolder) is the 16th argument
		const folder = f.prompts[0][15];
		assert.equal(
			folder.startsWith(join(f.dir, "scheduled", "weekly-summary-")),
			true,
		);
		assert.equal((await stat(folder)).isDirectory(), true);
		// the same folder every run, so what one run leaves is there for the next
		await f.svc.runNow(row.id);
		assert.equal(f.prompts[1][15], folder);
		// A task with a project names no folder: it works where that project is.
		await f.svc.save(form({ name: "Other", folder: "/work/app" }));
		const other = (await f.svc.snapshot()).tasks.find(
			(t) => t.name === "Other",
		);
		await f.svc.runNow(other.id);
		assert.equal(f.prompts[2][15], undefined);
	} finally {
		await f.cleanup();
	}
});

test("the daemon lets a chat work under ~/.hitchquill/scheduled", () => {
	const daemon = readFileSync(
		new URL("../../agent-daemon/src/server.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		daemon,
		/join\(homedir\(\), "HitchQuill"\),\s*join\(homedir\(\), "\.hitchquill", "scheduled"\)/,
	);
});

test("a failed move to cloud retains the local schedule and run history", async () => {
	const cloud = fakeCloud();
	const f = await cloudFixture(cloud);
	try {
		await f.svc.save(form());
		const task = (await f.store.list()).tasks[0];
		const run = await f.store.recordManual(task.id);
		cloud.save = async () => {
			throw new Error("HTTP 503");
		};
		assert.match(
			await f.svc.save(form({ id: task.id, place: "cloud" })),
			/503/,
		);
		const state = await f.store.list();
		assert.equal(state.tasks[0].id, task.id);
		assert.equal(state.runs[0].id, run.id);
	} finally {
		await f.cleanup();
	}
});

test("a failed move to this computer retains the cloud schedule", async () => {
	const cloud = fakeCloud();
	const f = await cloudFixture(cloud);
	try {
		await f.svc.save(form({ place: "cloud" }));
		const task = cloud.held[0];
		f.store.create = async () => {
			throw new Error("disk full");
		};
		assert.match(
			await f.svc.save(form({ id: task.id, place: "computer" })),
			/disk full/,
		);
		assert.equal(cloud.held[0].id, task.id);
		assert.ok(!cloud.calls.some((call) => call[0] === "remove"));
	} finally {
		await f.cleanup();
	}
});

test("terminal events received before prompt returns still finish the scheduled run", async () => {
	for (const type of ["done", "error"]) {
		const f = await fixture();
		try {
			await f.svc.save(form());
			const task = (await f.store.list()).tasks[0];
			f.daemon.prompt = async (sessionId, ...args) => {
				const runId = `actual-daemon-run-${args[6]}`;
				for (const listener of f.listeners)
					listener(sessionId, runId, { type, message: "fast failure" });
				return { runId };
			};
			await f.svc.runNow(task.id);
			assert.equal(
				(await f.store.list()).runs[0].status,
				type === "done" ? "completed" : "failed",
			);
		} finally {
			await f.cleanup();
		}
	}
});

test("a source deletion failure keeps one safe schedule copy", async () => {
	for (const direction of ["toCloud", "toComputer"]) {
		const cloud = fakeCloud();
		const f = await cloudFixture(cloud);
		try {
			await f.svc.save(
				form({ place: direction === "toCloud" ? "computer" : "cloud" }),
			);
			const source =
				direction === "toCloud"
					? (await f.store.list()).tasks[0]
					: cloud.held[0];
			if (direction === "toCloud")
				f.store.remove = async () => {
					throw new Error("disk write failed");
				};
			else
				cloud.remove = async () => {
					throw new Error("HTTP 503");
				};
			assert.match(
				await f.svc.save(
					form({
						id: source.id,
						place: direction === "toCloud" ? "cloud" : "computer",
					}),
				),
				/failed|503/,
			);
			assert.equal((await f.store.list()).tasks.length, 1);
			if (direction === "toComputer") {
				assert.equal((await f.store.list()).tasks[0].enabled, false);
				await f.svc.save(form({ id: source.id, place: "computer" }));
				assert.equal((await f.store.list()).tasks.length, 1);
			}
			assert.equal(cloud.held.length, direction === "toCloud" ? 0 : 1);
		} finally {
			await f.cleanup();
		}
	}
});

test("an unrelated turn ending during dispatch does not finish the scheduled turn", async () => {
	const f = await fixture();
	try {
		await f.svc.save(form({ chatMode: "existing", chatId: "chat-keep" }));
		const task = (await f.store.list()).tasks[0];
		f.daemon.prompt = async (sessionId) => {
			for (const listener of f.listeners)
				listener(sessionId, "unrelated-run", { type: "done" });
			return { runId: "scheduled-run" };
		};
		await f.svc.runNow(task.id);
		assert.equal((await f.store.list()).runs[0].status, "running");
		for (const listener of f.listeners)
			listener("chat-keep", "scheduled-run", { type: "done" });
		for (
			let n = 0;
			n < 100 && (await f.store.list()).runs[0].status === "running";
			n++
		)
			await new Promise((resolve) => setTimeout(resolve, 1));
		assert.equal((await f.store.list()).runs[0].status, "completed");
	} finally {
		await f.cleanup();
	}
});

test("a lost cloud DELETE response retains the only local copy paused", async () => {
	const cloud = fakeCloud();
	const f = await cloudFixture(cloud);
	try {
		await f.svc.save(form({ place: "cloud" }));
		const task = cloud.held[0];
		cloud.remove = async (task) => {
			cloud.held.splice(
				cloud.held.findIndex((entry) => entry.id === task.id),
				1,
			);
			throw new Error("connection lost after DELETE");
		};
		assert.match(
			await f.svc.save(form({ id: task.id, place: "computer" })),
			/paused copy/,
		);
		assert.equal(cloud.held.length, 0);
		const local = (await f.store.list()).tasks;
		assert.equal(local.length, 1);
		assert.equal(local[0].id, task.id);
		assert.equal(local[0].enabled, false);
	} finally {
		await f.cleanup();
	}
});

test("a failed dispatch still records an older scheduled turn finishing in the same chat", async () => {
	const f = await fixture();
	try {
		await f.svc.save(
			form({ name: "First", chatMode: "existing", chatId: "chat-keep" }),
		);
		await f.svc.save(
			form({ name: "Second", chatMode: "existing", chatId: "chat-keep" }),
		);
		const [first, second] = (await f.store.list()).tasks;
		f.daemon.prompt = async () => ({ runId: "older-run" });
		await f.svc.runNow(first.id);
		f.daemon.prompt = async (sessionId) => {
			for (const listener of f.listeners)
				listener(sessionId, "older-run", { type: "done" });
			throw new Error("dispatch failed");
		};
		await f.svc.runNow(second.id);
		const runs = (await f.store.list()).runs;
		assert.equal(
			runs.find((run) => run.taskId === first.id).status,
			"completed",
		);
		assert.equal(runs.find((run) => run.taskId === second.id).status, "failed");
	} finally {
		await f.cleanup();
	}
});

test("saving files the task's chats in a folder made for it, and can start a run", async () => {
	const f = await fixture();
	const project = await mkdtemp(join(tmpdir(), "hitchquill-sched-filing-"));
	try {
		const svc = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => [project],
			now: () => new Date(f.clock.now),
			scheduledHome: () => join(f.dir, "scheduled"),
			fileChat: () => undefined,
		});
		assert.equal(
			await svc.save(
				form({
					name: "MR sweep",
					folder: project,
					fileInNewFolder: true,
					runAfterSave: true,
				}),
			),
			undefined,
		);
		const [task] = (await f.store.list()).tasks;
		const layout = chatFolders.readChatFolders(project);
		const made = layout.folders.find(
			(entry) => entry.id === task.filingFolderId,
		);
		assert.equal(made?.name, "MR sweep");
		assert.equal(
			layout.folders.find((entry) => entry.id === made?.parentId)?.name,
			"Scheduled tasks",
		);
		// "Save and run now" started its first run straight away.
		assert.equal(f.prompts.length, 1);
		// A task with no project makes no folder anywhere.
		await svc.save(form({ name: "Loose", folder: "", fileInNewFolder: true }));
		const loose = (await f.store.list()).tasks.find((t) => t.name === "Loose");
		assert.equal(loose.filingFolderId, undefined);
	} finally {
		await rm(project, { recursive: true, force: true });
		await f.cleanup();
	}
});

test("a failed run is told about by default, a finished one only when asked", async () => {
	const f = await fixture();
	try {
		const notes = [];
		// A note follows a write to disk, which can be slow on a busy machine.
		const told = async (count) => {
			for (let i = 0; i < 500 && notes.length < count; i++)
				await new Promise((resolve) => setTimeout(resolve, 10));
		};
		// Only this service hears the chats end (not the fixture's own).
		f.listeners.length = 0;
		const svc = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/app"],
			now: () => new Date(f.clock.now),
			notify: (note) => notes.push(note),
			showTask: () => undefined,
		});
		await svc.save(form());
		const [row] = (await svc.snapshot()).tasks;
		await svc.runNow(row.id);
		const first = f.prompts[0][0];
		for (const listener of f.listeners)
			listener(first, "run-1", { type: "done" });
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(notes.length, 0, "a finished run says nothing by default");
		await svc.runNow(row.id);
		const second = f.prompts[1][0];
		for (const listener of f.listeners)
			listener(second, "run-1", { type: "error", message: "out of credit" });
		await told(1);
		assert.equal(notes.length, 1);
		assert.equal(notes[0].warn, true);
		assert.match(notes[0].message, /"Weekly summary" failed/);
		assert.deepEqual(
			notes[0].actions.map((action) => action.label),
			["Open chat", "Open task"],
		);
		// Asked to hear about every run, a finished one is told too.
		await svc.save(form({ id: row.id, notify: "always" }));
		await svc.runNow(row.id);
		const third = f.prompts[2][0];
		for (const listener of f.listeners)
			listener(third, "run-1", { type: "done" });
		await told(2);
		assert.match(notes.at(-1).message, /finished/);
	} finally {
		await f.cleanup();
	}
});

test("stop ends the run that is going", async () => {
	const f = await fixture();
	try {
		const cancelled = [];
		f.daemon.cancel = async (id) => {
			cancelled.push(id);
			return true;
		};
		await f.svc.save(form());
		const [row] = (await f.svc.snapshot()).tasks;
		await f.svc.runNow(row.id);
		await f.svc.stop(row.id);
		assert.deepEqual(cancelled, [f.prompts[0][0]]);
		const after = (await f.svc.snapshot()).tasks[0];
		assert.equal(after.last.status, "failed");
		assert.equal(after.last.reason, "Stopped.");
		await assert.rejects(f.svc.stop(row.id), /Nothing of it is running/);
	} finally {
		await f.cleanup();
	}
});

test("a task whose project no window has open says why it is not running", async () => {
	const f = await fixture();
	try {
		const svc = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/other"],
			now: () => new Date(f.clock.now),
		});
		await svc.save(form());
		assert.equal((await svc.snapshot()).tasks[0].notice, undefined);
		// A weekday 9:00 passes and nothing takes it.
		f.clock.now = new Date("2026-11-23T09:30:00Z");
		assert.match(
			(await svc.snapshot()).tasks[0].notice ?? "",
			/its project, app, is not open in HitchQuill/,
		);
	} finally {
		await f.cleanup();
	}
});

test("a task copies as a template without its private parts, and pastes read-only", async () => {
	const f = await fixture();
	try {
		let clip = "";
		const svc = new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/app"],
			now: () => new Date(f.clock.now),
			clipboard: {
				readText: async () => clip,
				writeText: async (text) => {
					clip = text;
				},
			},
		});
		await svc.save(form({ chatMode: "existing", chatId: "chat-keep" }));
		const [row] = (await svc.snapshot()).tasks;
		await svc.copyTemplate(row.id);
		const copied = JSON.parse(clip);
		assert.equal(copied.kind, "hitchquill-scheduled-task");
		assert.equal(copied.prompt, "Summarise what changed");
		for (const key of ["chatId", "folder", "id", "access"])
			assert.equal(key in copied, false, key);
		copied.permissions = "trusted";
		clip = JSON.stringify(copied);
		await svc.pasteTemplate();
		const data = await svc.snapshot();
		assert.equal(data.template.permissions, "read-only");
		assert.equal(data.template.name, "Weekly summary");
		// Sent once.
		assert.equal((await svc.snapshot()).template, undefined);
		clip = "not a template";
		await svc.pasteTemplate();
		assert.match(
			(await svc.snapshot()).error ?? "",
			/no scheduled task template/,
		);
	} finally {
		await f.cleanup();
	}
});

test("a new task can be made paused, and is then not run on save", async () => {
	const f = await fixture();
	try {
		await f.svc.save(form({ enabled: false, runAfterSave: true }));
		const [row] = (await f.svc.snapshot()).tasks;
		assert.equal(row.enabled, false);
		assert.equal(f.prompts.length, 0);
		// An edit keeps its state: enabled: false on an edit is not a pause.
		await f.svc.setEnabled(row.id, true);
		await f.svc.save(form({ id: row.id, enabled: false }));
		assert.equal((await f.svc.snapshot()).tasks[0].enabled, true);
	} finally {
		await f.cleanup();
	}
});

test("a task in a worktree under the open project counts as that project's: its result comes at once, filed there", async () => {
	const f = await deliveryFixture(() => [finishedRun()]);
	try {
		await f.store.setCloudChat(f.task.id, {
			chatMode: "existing",
			since: "2026-11-10T00:00:00Z",
		});
		f.clock.now = new Date("2026-11-20T09:06:00Z");
		const inWorktree = {
			...f.task,
			folder: "/work/beacon/.hitchquill/worktrees/review-sweep",
		};
		const filed = [];
		await new service.ScheduledTasksService({
			store: f.store,
			daemon: f.daemon,
			openFolders: () => ["/work/beacon"],
			cloud: {
				...fakeCloud(),
				list: async () => [{ task: inWorktree, runs: [finishedRun()] }],
				answer: async () => "done",
			},
			now: () => new Date(f.clock.now),
			scheduledHome: () => join(f.dir, "scheduled"),
			fileChat: (task) => filed.push(task.folder),
		}).deliverCloudResults();
		assert.equal(f.prompts.length, 1);
		assert.deepEqual(filed, ["/work/beacon"]);
		// A sibling whose name only starts the same is not inside it.
		assert.equal(service.projectOf(["/work/tal"], "/work/beacon"), undefined);
	} finally {
		await f.cleanup?.();
	}
});

test("runs that piled up while HitchQuill was closed arrive as one catch-up chat", async () => {
	const night = Array.from({ length: 14 }, (_, index) =>
		finishedRun({
			id: `srv-run-${index}`,
			cloudTaskId: `ct-${index}`,
			startedAt: `2026-11-20T${String(index + 1).padStart(2, "0")}:00:00Z`,
			finishedAt: `2026-11-20T${String(index + 1).padStart(2, "0")}:05:00Z`,
			...(index === 3 ? { status: "failed", reason: "GitLab timed out" } : {}),
		}),
	);
	const f = await deliveryFixture(() => night);
	try {
		await f.store.setCloudChat(f.task.id, {
			chatMode: "new",
			since: "2026-11-10T00:00:00Z",
		});
		// The next morning.
		f.clock.now = new Date("2026-11-21T09:00:00Z");
		await f.svc.deliverCloudResults();
		await f.svc.deliverCloudResults();
		assert.equal(f.prompts.length, 1, "one chat, not fourteen");
		const [sessionId, text] = f.prompts[0];
		assert.match(
			text,
			/"MR sweep" ran 14 times in the cloud while you were away/,
		);
		assert.match(text, /13 finished, 1 failed/);
		assert.match(text, /failed: GitLab timed out/);
		// Only the newest ten reports are read; older runs are a line each.
		assert.equal(f.answers.length, 10);
		assert.equal((text.match(/An older run/g) ?? []).length, 4);
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(f.renamed, [[sessionId, "Scheduled: MR sweep (14 runs)"]]);
	} finally {
		await f.cleanup();
	}
});

test("a run's own chat name gets its start time, then its cost", () => {
	const at = "2026-11-20T10:00:00.000Z";
	const plain = service.runChatTitle("Sweep", at);
	assert.match(plain, /^Scheduled: Sweep · .+/);
	assert.ok(!plain.includes("$"));
	assert.ok(service.runChatTitle("Sweep", at, 0.4167).endsWith(" · $0.42"));
	assert.ok(service.runChatTitle("Sweep", at, 0.001).endsWith(" · <$0.01"));
	assert.ok(!service.runChatTitle("Sweep", at, 0).includes("$"));
	assert.equal(service.runChatTitle("Sweep", "nonsense"), "Scheduled: Sweep");
});
