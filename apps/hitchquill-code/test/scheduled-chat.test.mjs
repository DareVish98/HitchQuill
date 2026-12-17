import assert from "node:assert/strict";
import test from "node:test";
import { loadExtensionModule } from "./module-harness.mjs";

const chat = await loadExtensionModule("scheduledChat");
const data = await loadExtensionModule("appData");

const row = (over = {}) => ({
	id: "t1",
	name: "Morning digest",
	prompt: "Summarise open MRs",
	folder: "/work/app",
	folderName: "app",
	place: "computer",
	schedule: { kind: "weekdays", time: "09:00", timezone: "Europe/London" },
	when: "Every weekday at 9:00 AM",
	enabled: true,
	permissions: "read-only",
	chatMode: "new",
	runs: [],
	...over,
});

function fake(tasks) {
	const calls = [];
	return {
		calls,
		snapshot: async () => ({ tasks }),
		save: async (form) => {
			calls.push(["save", form]);
			return undefined;
		},
		runNow: async (id) => calls.push(["run", id]),
		setEnabled: async (id, on) => calls.push(["enabled", id, on]),
		remove: async (id) => {
			calls.push(["remove", id]);
			const at = tasks.findIndex((t) => t.id === id);
			if (at >= 0) tasks.splice(at, 1);
		},
	};
}

test("finds a task by id or name, and refuses an ambiguous or unknown one", () => {
	const tasks = [
		row(),
		row({ id: "t2", name: "Other" }),
		row({ id: "t3", name: "other" }),
	];
	assert.equal(chat.findTask(tasks, "t1").task.id, "t1");
	assert.equal(chat.findTask(tasks, "morning DIGEST").task.id, "t1");
	assert.match(chat.findTask(tasks, "Other").error, /t2, t3/);
	assert.match(chat.findTask(tasks, "nope").error, /No scheduled task/);
});

test("the approval names the task and says what changes, from and to", async () => {
	const service = fake([
		row({ effort: "high", spendCapUsd: 50, place: "cloud" }),
	]);
	assert.equal(
		await chat.describeScheduledAction(service, {
			action: "delete",
			task: "t1",
		}),
		'Delete scheduled task "Morning digest" and its run history',
	);
	const text = await chat.describeScheduledAction(service, {
		action: "update",
		task: "t1",
		// As the daemon sends it, with when an interval counts from.
		schedule: {
			kind: "interval",
			everyMinutes: 60,
			anchor: "2026-12-04T12:00:00Z",
		},
		effort: "medium",
		spendCapUsd: 0,
		prompt: "Something else",
	});
	assert.match(text, /^Change scheduled task "Morning digest": /);
	assert.match(text, /when: Every weekday at 9:00 AM → Every hour/);
	assert.match(text, /effort: high → medium/);
	assert.match(text, /spending cap per run: \$50\.00 → none/);
	assert.match(text, /its instructions change \(\d+ lines? out, 1 in\)/);
	assert.match(
		text,
		/\n\nWhat changes in its instructions:\n(.|\n)*- Summarise open MRs\n\+ Something else$/,
	);
	// Nothing was done.
	assert.deepEqual(service.calls, []);
	// An unknown task gets no words; the daemon keeps its own.
	assert.equal(
		await chat.describeScheduledAction(service, {
			action: "run",
			task: "nope",
		}),
		undefined,
	);
});

test("run, pause and resume reach the service", async () => {
	const service = fake([row()]);
	await chat.answerScheduledAction(service, { action: "run", task: "t1" });
	await chat.answerScheduledAction(service, { action: "pause", task: "t1" });
	const text = await chat.answerScheduledAction(service, {
		action: "resume",
		task: "t1",
	});
	assert.deepEqual(service.calls, [
		["run", "t1"],
		["enabled", "t1", false],
		["enabled", "t1", true],
	]);
	assert.match(text, /on again/);
});

test("an update changes only the fields given and keeps the rest", async () => {
	const service = fake([
		row({ permissions: "trusted", postMessages: true, model: "m1" }),
	]);
	const text = await chat.answerScheduledAction(service, {
		action: "update",
		task: "Morning digest",
		schedule: { kind: "daily", time: "08:30" },
	});
	const form = service.calls[0][1];
	assert.equal(form.id, "t1");
	assert.equal(form.prompt, "Summarise open MRs");
	assert.equal(form.permissions, "trusted");
	assert.equal(form.postMessages, true);
	assert.equal(form.model, "m1");
	assert.deepEqual(form.schedule, {
		timezone: "Europe/London",
		kind: "daily",
		time: "08:30",
	});
	assert.match(text, /Updated/);
});

test("a save the service refuses is reported, not hidden", async () => {
	const service = fake([row()]);
	service.save = async () =>
		"Not saved: the task stays read-only until you allow changes.";
	const text = await chat.answerScheduledAction(service, {
		action: "update",
		task: "t1",
		permissions: "trusted",
	});
	assert.match(text, /^Not changed: Not saved/);
});

test("delete says so when the task is still there afterwards", async () => {
	const kept = fake([row()]);
	kept.remove = async () => undefined;
	assert.match(
		await chat.answerScheduledAction(kept, { action: "delete", task: "t1" }),
		/did not go through/,
	);
	const gone = fake([row()]);
	assert.match(
		await chat.answerScheduledAction(gone, { action: "delete", task: "t1" }),
		/^Deleted/,
	);
});

test("scheduled_tasks lists each task with its id, prompt and settings, and filters", () => {
	const facts = {
		state: "ready",
		rows: [
			{
				id: "t1",
				name: "Morning digest",
				when: "Every weekday at 9:00 AM",
				place: "computer",
				enabled: true,
				permissions: "read-only",
				folderName: "app",
				next: "tomorrow 9:00",
				model: "m1",
				effort: "high",
				chatMode: "existing",
				chatId: "c9",
				chatTitle: "Digests",
				lastStatus: "failed",
				lastAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
				lastReason: "The model was not available",
				promptText: "Summarise open MRs secretword",
			},
			{
				id: "t2",
				name: "Weekly",
				when: "Every Monday",
				place: "cloud",
				enabled: false,
				permissions: "trusted",
				folderName: "",
				chatMode: "none",
				promptText: "other",
			},
		],
		chatFolders: [
			{
				project: "/work/app",
				folders: [{ id: "f1", label: "Scheduled tasks / Weekly" }],
			},
		],
	};
	const all = data.renderScheduled(facts, {}, Date.now());
	assert.match(
		all,
		/Morning digest · id t1 · Every weekday at 9:00 AM · on this computer · on/,
	);
	assert.match(all, /model m1 · effort high/);
	assert.match(all, /results to chat "Digests" \(c9\)/);
	assert.match(all, /last failed 2h ago \(The model was not available\)/);
	assert.match(all, /prompt: Summarise open MRs secretword/);
	assert.match(
		all,
		/Weekly · id t2 .* in the cloud · paused · may change things/,
	);
	assert.match(all, /results to no chat/);
	assert.match(all, /Scheduled tasks \/ Weekly \(id f1\) in \/work\/app/);
	const filtered = data.renderScheduled(
		facts,
		{ query: "secretword" },
		Date.now(),
	);
	assert.match(filtered, /Morning digest/);
	assert.doesNotMatch(filtered, /Weekly/);
	assert.match(
		data.renderScheduled({ state: "ready", rows: [] }, {}, 0),
		/no scheduled tasks/,
	);
});

test("scheduled_tasks with task shows it in full with its last runs and answer", () => {
	const runs = Array.from({ length: 12 }, (_, at) => ({
		status: at === 0 ? "completed" : "failed",
		kind: at === 0 ? "manual" : "scheduled",
		startedAt: `2026-12-0${(at % 9) + 1}T09:00:00Z`,
		finishedAt: `2026-12-0${(at % 9) + 1}T09:05:00Z`,
		...(at === 0 ? { result: "Three MRs are open." } : { reason: "Timed out" }),
	}));
	const facts = {
		state: "ready",
		rows: [
			{
				id: "t1",
				name: "Digest",
				when: "Daily at 9:00",
				timezone: "Europe/London",
				place: "computer",
				enabled: true,
				permissions: "read-only",
				folderName: "app",
				folder: "/work/app",
				chatMode: "new",
				promptText: "Summarise open MRs",
				runs,
			},
			{
				id: "t2",
				name: "Same",
				when: "",
				place: "computer",
				enabled: true,
				permissions: "read-only",
				folderName: "",
				promptText: "",
			},
			{
				id: "t3",
				name: "same",
				when: "",
				place: "computer",
				enabled: true,
				permissions: "read-only",
				folderName: "",
				promptText: "",
			},
		],
	};
	const text = data.renderScheduled(facts, { task: "t1" }, Date.now());
	assert.match(text, /Scheduled task "Digest" \(id t1\)/);
	assert.match(text, /Daily at 9:00 \(Europe\/London\)/);
	assert.match(text, /project app \(\/work\/app\)/);
	assert.match(text, /Prompt:\nSummarise open MRs/);
	assert.match(text, /Last 10 runs, newest first/);
	assert.equal(
		text.split("\n- completed").length + text.split("\n- failed").length - 2,
		10,
	);
	assert.match(text, /completed · run by hand · started 2026-12-01T09:00:00Z/);
	assert.match(text, /answer: Three MRs are open\./);
	assert.match(text, /failed · on schedule .* reason: Timed out/);
	assert.match(data.renderScheduled(facts, { task: "digest" }, 0), /id t1/);
	assert.match(data.renderScheduled(facts, { task: "same" }, 0), /t2, t3/);
	assert.match(
		data.renderScheduled(facts, { task: "nope" }, 0),
		/No scheduled task/,
	);
});

test("an update sets effort, chat, folder, posting and paused", async () => {
	const service = fake([row({ chatMode: "new", filingFolderId: "f0" })]);
	service.snapshot = async () => ({
		tasks: [row({ chatMode: "new", filingFolderId: "f0" })],
		folders: [{ path: "/work/other", name: "other" }],
	});
	const text = await chat.answerScheduledAction(service, {
		action: "update",
		task: "t1",
		effort: "max",
		chatMode: "existing",
		chatId: "this",
		chatOfRequest: "chat-7",
		folder: "other",
		postMessages: true,
		enabled: false,
	});
	const form = service.calls[0][1];
	assert.equal(form.effort, "max");
	assert.equal(form.chatMode, "existing");
	assert.equal(form.chatId, "chat-7");
	assert.equal(form.folder, "/work/other");
	assert.equal(form.postMessages, true);
	assert.deepEqual(service.calls[1], ["enabled", "t1", false]);
	assert.match(text, /paused/);
	const unknown = await chat.answerScheduledAction(fake([row()]), {
		action: "update",
		task: "t1",
		folder: "nowhere",
	});
	assert.match(unknown, /^Not changed: No open project is named "nowhere"/);
});

test("a card's Create becomes the form, with this chat and this project", () => {
	const folders = [
		{ path: "/work/app", name: "app" },
		{ path: "/work/lib", name: "lib" },
	];
	const made = chat.proposalForm(
		{
			name: "Digest",
			prompt: "p",
			schedule: { kind: "daily", time: "09:00" },
			modelId: "m1",
			effort: "low",
			chatMode: "existing",
			chatId: "this",
			folder: "lib",
			postMessages: true,
			enabled: false,
		},
		{ folders, chatId: "chat-1" },
	).form;
	assert.equal(made.folder, "/work/lib");
	assert.equal(made.place, "computer");
	assert.equal(made.permissions, "read-only");
	assert.equal(made.model, "m1");
	assert.equal(made.effort, "low");
	assert.equal(made.chatMode, "existing");
	assert.equal(made.chatId, "chat-1");
	assert.equal(made.postMessages, true);
	assert.equal(made.enabled, false);
	const plain = chat.proposalForm(
		{
			name: "n",
			prompt: "p",
			schedule: {},
			chatMode: "none",
			place: "computer",
		},
		{ folders },
	).form;
	assert.equal(plain.folder, "/work/app");
	assert.equal(plain.chatMode, "new");
	assert.equal(plain.enabled, undefined);
	const cloud = chat.proposalForm(
		{
			name: "n",
			prompt: "p",
			schedule: {},
			chatMode: "none",
			place: "cloud",
			postMessages: true,
		},
		{ folders },
	).form;
	assert.equal(cloud.chatMode, "none");
	assert.equal(cloud.postMessages, undefined);
	assert.match(
		chat.proposalForm({ folder: "missing" }, { folders }).error,
		/No open project/,
	);
});

import { readFileSync } from "node:fs";

const source = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

test("a scheduled task suggestion is a card; nothing is saved until Create is pressed", () => {
	const page = source("../extension/media/chat.js");
	const start = page.indexOf("function scheduledTaskProposal(");
	const card = page.slice(
		start,
		page.indexOf("function scheduledProposalResult("),
	);
	assert.match(card, /Nothing is saved until you press Create/);
	assert.equal(card.split("vscode.postMessage(").length - 1, 1);
	assert.match(card, /type: "createScheduledProposal"/);
	assert.match(card, /"Not now"/);
	// A task that may change things says so on the card, and is asked again on save.
	assert.match(card, /you will be asked to confirm/);
	for (const field of [
		"effort",
		"chatMode",
		"chatId",
		"filingFolderId",
		"folder",
		"postMessages",
		"enabled",
	])
		assert.match(card, new RegExp(`${field}: event\\.${field}`));
	assert.match(card, /It is created paused/);
});

test("Create saves through the Scheduled tab's own save, so its confirmations apply", () => {
	const host = source("../extension/src/chat.ts");
	assert.match(host, /hitchquill\.scheduledTask\.createFromChat/);
	assert.match(host, /proposalForm\(/);
	const ext = source("../extension/src/extension.ts");
	assert.match(
		ext,
		/registerCommand\(\s*"hitchquill\.scheduledTask\.createFromChat",\s*\(form: ScheduledForm\) => scheduledTasks\.save\(form\)/,
	);
});

test("the host reads ids, settings, runs and the latest answer from the tab's snapshot", async () => {
	class EventEmitter {
		event = () => ({ dispose() {} });
		fire() {}
		dispose() {}
	}
	globalThis.__hitchquillModuleTestVscode ??= {
		EventEmitter,
		workspace: { getConfiguration: () => ({ get: () => undefined }) },
		window: {},
		commands: {},
		Uri: { file: (path) => ({ fsPath: path }) },
	};
	const host = await loadExtensionModule("appDataHost");
	const last = {
		id: "r1",
		status: "completed",
		kind: "scheduled",
		startedAt: "2026-12-03T09:00:00Z",
		result: "All good.",
	};
	const sources = host.appDataSources({
		scheduled: {
			snapshot: async () => ({
				tasks: [
					row({
						model: "m1",
						effort: "high",
						chatMode: "existing",
						chatId: "c1",
						chatTitle: "Digests",
						last,
						runs: [
							{ ...last, result: undefined },
							{
								id: "r0",
								status: "failed",
								kind: "manual",
								startedAt: "2026-12-02T09:00:00Z",
								reason: "Timed out",
							},
						],
					}),
				],
				chatFolders: [
					{
						project: "/work/app",
						hasSchedulingFolder: true,
						folders: [{ id: "f1", label: "Scheduled tasks" }],
					},
				],
			}),
		},
	});
	const facts = await sources.scheduled();
	const [task] = facts.rows;
	assert.equal(task.id, "t1");
	assert.equal(task.promptText, "Summarise open MRs");
	assert.equal(task.effort, "high");
	assert.equal(task.chatTitle, "Digests");
	assert.equal(task.timezone, "Europe/London");
	assert.equal(task.runs[0].result, "All good.");
	assert.equal(task.runs[1].reason, "Timed out");
	assert.equal(task.runs[1].result, undefined);
	assert.deepEqual(facts.chatFolders, [
		{ project: "/work/app", folders: [{ id: "f1", label: "Scheduled tasks" }] },
	]);
});

test("stop, a new link, copy as a template and open the form reach the service", async () => {
	const service = fake([
		row({ id: "c1", name: "Cloud sweep", place: "cloud" }),
	]);
	for (const name of ["stop", "newWebhook", "copyTemplate", "openForm"])
		service[name] = async (id) => service.calls.push([name, id]);
	const say = (action) =>
		chat.answerScheduledAction(service, { action, task: "c1" });
	assert.match(await say("stop"), /^Stopped the run/);
	assert.match(await say("new_link"), /clipboard \(it is not shown to you\)/);
	assert.match(await say("copy_template"), /as a template/);
	assert.match(await say("open_form"), /form in Library → Scheduled/);
	assert.deepEqual(
		service.calls.map((call) => call[0]),
		["stop", "newWebhook", "copyTemplate", "openForm"],
	);
	const local = fake([row()]);
	local.newWebhook = async () => assert.fail("a computer task has no link");
	assert.match(
		await chat.answerScheduledAction(local, { action: "new_link", task: "t1" }),
		/only a cloud task/,
	);
	local.stop = async () => {
		throw new Error("Nothing of it is running.");
	};
	assert.match(
		await chat.answerScheduledAction(local, { action: "stop", task: "t1" }),
		/Nothing of it is running/,
	);
});

test("an update keeps a cloud task's link, cap and notifications unless asked", async () => {
	const cloud = row({
		place: "cloud",
		notify: "changes",
		spendCapUsd: 3,
		webhook: true,
		webhookFilter: "gitlab-merge-request-opened",
	});
	const service = fake([cloud]);
	await chat.answerScheduledAction(service, {
		action: "update",
		task: "t1",
		name: "Renamed",
	});
	const kept = service.calls[0][1];
	assert.equal(kept.notify, "changes");
	assert.equal(kept.spendCapUsd, 3);
	assert.equal(kept.webhook, true);
	assert.equal(kept.webhookFilter, "gitlab-merge-request-opened");
	await chat.answerScheduledAction(service, {
		action: "update",
		task: "t1",
		notify: "never",
		spendCapUsd: 0,
		webhook: false,
		fileInNewFolder: true,
	});
	const changed = service.calls[1][1];
	assert.equal(changed.notify, "never");
	assert.equal(changed.spendCapUsd, undefined);
	assert.equal(changed.webhook, undefined);
	assert.equal(changed.fileInNewFolder, true);
	assert.equal(changed.filingFolderId, "");
});

test("a card carries notifications, cap, link, a new folder and run now", () => {
	const folders = [{ path: "/work/app", name: "app" }];
	const made = chat.proposalForm(
		{
			name: "n",
			prompt: "p",
			schedule: {},
			place: "cloud",
			notify: "always",
			spendCapUsd: 2.5,
			webhook: true,
			webhookFilter: "gitlab-merge-request-opened",
			fileInNewFolder: true,
			runAfterSave: true,
		},
		{ folders },
	).form;
	assert.equal(made.notify, "always");
	assert.equal(made.spendCapUsd, 2.5);
	assert.equal(made.webhook, true);
	assert.equal(made.webhookFilter, "gitlab-merge-request-opened");
	assert.equal(made.fileInNewFolder, true);
	assert.equal(made.runAfterSave, true);
	const local = chat.proposalForm(
		{
			name: "n",
			prompt: "p",
			schedule: {},
			spendCapUsd: 2,
			webhook: true,
			runAfterSave: true,
			enabled: false,
		},
		{ folders },
	).form;
	assert.equal(local.spendCapUsd, undefined);
	assert.equal(local.webhook, undefined);
	assert.equal(local.runAfterSave, undefined);
});

test("scheduled_tasks shows notifications, cost, link, pause reason and run cost", () => {
	const facts = {
		state: "ready",
		rows: [
			{
				id: "c1",
				name: "Sweep",
				when: "Every day",
				place: "cloud",
				enabled: false,
				permissions: "read-only",
				folderName: "app",
				promptText: "p",
				notify: "changes",
				spendCapUsd: 3,
				costMicros30d: 1_250_000,
				webhook: true,
				webhookFilter: "gitlab-merge-request-opened",
				pausedReason: "Paused after 3 failed runs in a row.",
				runs: [
					{
						status: "completed",
						kind: "webhook",
						startedAt: "2026-12-01T09:00:00Z",
						costMicros: 420_000,
					},
				],
			},
		],
	};
	const list = data.renderScheduled(
		facts,
		{},
		Date.parse("2026-12-03T00:00:00Z"),
	);
	assert.match(list, /cap \$3\.00 a run/);
	assert.match(list, /\$1\.25 in 30 days/);
	assert.match(list, /GitLab merge request is opened/);
	assert.match(list, /paused because: Paused after 3 failed/);
	const one = data.renderScheduled(
		facts,
		{ task: "c1" },
		Date.parse("2026-12-03T00:00:00Z"),
	);
	assert.match(one, /Notifications: tells the person when its answer changes/);
	assert.match(one, /started by its link/);
	assert.match(one, /cost \$0\.42/);
});

test("the create card names the model and where its chats are filed", () => {
	const chatView = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(chatView, /`Model: \$\{event\.modelId\}\.`/);
	assert.match(
		chatView,
		/Its chat is filed in the chat folder chosen for it\./,
	);
	assert.match(chatView, /Its chat goes in a new folder of its own\./);
});

test("the instructions diff shows the lines taken out and put in, with a line around them", () => {
	const before = [
		"Look at the channel.",
		"a",
		"b",
		"c",
		"d",
		"Post a summary.",
	].join("\n");
	const after = [
		"Look at the channel.",
		"a",
		"b",
		"c",
		"d",
		"Post a short summary.",
		"Tag the author.",
	].join("\n");
	const diff = chat.instructionsDiff(before, after);
	assert.deepEqual(diff.lines, [
		"…",
		"  d",
		"- Post a summary.",
		"+ Post a short summary.",
		"+ Tag the author.",
	]);
	assert.equal(diff.removed, 1);
	assert.equal(diff.added, 2);
	const long = chat.instructionsDiff(
		"x",
		Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n"),
		5,
	);
	assert.equal(long.lines.length, 6);
	assert.match(long.lines[5], /^… 26 more lines$/);
});
