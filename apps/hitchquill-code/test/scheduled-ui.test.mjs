import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	cardGroup,
	chatLine,
	chatOptions,
	costText,
	earlierRuns,
	effectiveChatMode,
	effortChoices,
	effortForModel,
	emptyForm,
	FILE_NEW,
	FILE_NONE,
	filingFolders,
	filingPlan,
	filterCounts,
	filterTasks,
	formFromSchedule,
	formFromTask,
	formFromTemplate,
	formToPayload,
	friendlyTime,
	intervalMinutes,
	intervalPick,
	lastRunText,
	nextText,
	reconcileFiling,
	resultView,
	runLine,
	runStrip,
	scheduleFromForm,
	schedulePreview,
	showFolderSuggestion,
	suggestName,
	timezoneLabel,
	timezoneOptions,
	validateForm,
} from "../extension/media/scheduled-ui.mjs";

// Local-time dates, so the wording does not depend on the machine's zone.
const NOW = new Date(2026, 10, 25, 10, 30); // Wednesday 25 Nov 2026, 10:30
const at = (month, day, hour, minute = 0, year = 2026) =>
	new Date(year, month, day, hour, minute).toISOString();

const folders = [{ path: "/work/app", name: "app" }];
const context = { folders, canCloud: true };
const goodForm = (changes = {}) => ({
	...emptyForm({ timezone: "America/New_York", folders }),
	name: "Weekly summary",
	prompt: "Summarise last week",
	...changes,
});

test("every schedule kind round-trips form -> schedule -> form", () => {
	const anchor = "2026-11-01T00:00:00.000Z";
	const schedules = [
		{ kind: "interval", everyMinutes: 45, anchor, timezone: "UTC" },
		{ kind: "interval", everyMinutes: 180, anchor, timezone: "UTC" },
		{ kind: "daily", time: "07:05", timezone: "Europe/London" },
		{ kind: "weekdays", time: "09:00", timezone: "Asia/Tokyo" },
		{
			kind: "weekly",
			days: [0, 3, 5],
			time: "18:30",
			timezone: "America/Chicago",
		},
		{ kind: "monthly", day: 31, time: "00:00", timezone: "UTC" },
	];
	for (const schedule of schedules) {
		const form = { ...goodForm(), ...formFromSchedule(schedule) };
		assert.deepEqual(validateForm(form, context), {}, schedule.kind);
		assert.deepEqual(scheduleFromForm(form, NOW, schedule), schedule);
	}
});

test("interval: hours and minutes convert, and the floor is 15 minutes", () => {
	const form = (intervalCount, intervalUnit) =>
		goodForm({ repeat: "interval", intervalCount, intervalUnit });
	assert.equal(intervalMinutes(form("2", "hours")), 120);
	assert.equal(intervalMinutes(form("90", "minutes")), 90);
	assert.ok(Number.isNaN(intervalMinutes(form("1.5", "hours"))));
	assert.ok(Number.isNaN(intervalMinutes(form("", "hours"))));
	assert.deepEqual(validateForm(form("15", "minutes"), context), {});
	assert.deepEqual(validateForm(form("1", "hours"), context), {});
	assert.equal(
		validateForm(form("14", "minutes"), context).interval,
		"At least every 15 minutes",
	);
	assert.equal(
		validateForm(form("0", "hours"), context).interval,
		"At least every 15 minutes",
	);
	assert.equal(
		validateForm(form("abc", "minutes"), context).interval,
		"Enter a whole number.",
	);
	// 60 minutes reads back as one hour; 90 stays minutes.
	assert.deepEqual(
		[
			formFromSchedule({ kind: "interval", everyMinutes: 60 }).intervalCount,
			formFromSchedule({ kind: "interval", everyMinutes: 60 }).intervalUnit,
			formFromSchedule({ kind: "interval", everyMinutes: 90 }).intervalUnit,
		],
		["1", "hours", "minutes"],
	);
});

test("a new interval starts counting now; an unchanged one keeps its anchor", () => {
	const form = goodForm({
		repeat: "interval",
		intervalCount: "30",
		intervalUnit: "minutes",
	});
	assert.equal(scheduleFromForm(form, NOW).anchor, NOW.toISOString());
	const previous = {
		kind: "interval",
		everyMinutes: 30,
		anchor: "2026-01-01T00:00:00.000Z",
		timezone: "UTC",
	};
	assert.equal(scheduleFromForm(form, NOW, previous).anchor, previous.anchor);
	assert.equal(
		scheduleFromForm({ ...form, intervalCount: "45" }, NOW, previous).anchor,
		NOW.toISOString(),
	);
});

test("weekly days are sorted and de-duplicated", () => {
	const schedule = scheduleFromForm(
		goodForm({ repeat: "weekly", days: [5, 0, 1, 5] }),
		NOW,
	);
	assert.deepEqual(schedule.days, [0, 1, 5]);
});

test("validation speaks plainly and names the field", () => {
	const blank = { ...emptyForm({ folders: [] }), repeat: "weekly", days: [] };
	assert.deepEqual(validateForm(blank, { folders: [], canCloud: true }), {
		name: "Give the task a name.",
		prompt: "Say what the task should do.",
		days: "Pick at least one day.",
	});
	// A task on this computer needs no project; a cloud task runs on a repository.
	assert.equal(
		validateForm(
			{ ...goodForm({ folder: "" }), place: "computer" },
			{ folders: [], canCloud: true },
		).folder,
		undefined,
	);
	// A cloud task needs none either: it brings the files chosen when it is saved.
	assert.equal(
		validateForm(
			{ ...goodForm({ folder: "" }), place: "cloud" },
			{ folders: [], canCloud: true },
		).folder,
		undefined,
	);
	assert.equal(
		validateForm({ ...goodForm({ folder: "" }), place: "cloud" }, context)
			.folder,
		undefined,
	);
	const some = validateForm(
		goodForm({ repeat: "daily", time: "9:30", folder: "" }),
		context,
	);
	assert.equal(some.time, "Enter a time like 09:30.");
	assert.equal(some.folder, undefined);
	assert.equal(
		validateForm(goodForm({ time: "24:00" }), context).time,
		"Enter a time like 09:30.",
	);
	assert.equal(
		validateForm(goodForm({ name: "   " }), context).name,
		"Give the task a name.",
	);
	for (const dayOfMonth of ["0", "32", "1.5", ""])
		assert.equal(
			validateForm(goodForm({ repeat: "monthly", dayOfMonth }), context)
				.dayOfMonth,
			"Pick a day from 1 to 31.",
			dayOfMonth,
		);
	assert.deepEqual(
		validateForm(goodForm({ repeat: "monthly", dayOfMonth: "31" }), context),
		{},
	);
});

test("the cloud choice is refused with the host's reason when unavailable", () => {
	const form = goodForm({ place: "cloud" });
	assert.equal(
		validateForm(form, {
			folders,
			canCloud: false,
			cloudUnavailable: "Sign in to use cloud tasks.",
		}).place,
		"Sign in to use cloud tasks.",
	);
	assert.deepEqual(validateForm(form, context), {});
});

test("the payload carries the fields the host expects", () => {
	const form = goodForm({
		repeat: "weekdays",
		time: "08:15",
		name: "  Standup  ",
		prompt: " Check the build ",
		place: "cloud",
		permissions: "trusted",
		model: "claude-sonnet-4-5",
		folder: "/work/app",
	});
	assert.deepEqual(formToPayload(form, NOW), {
		name: "Standup",
		prompt: "Check the build",
		folder: "/work/app",
		place: "cloud",
		schedule: { kind: "weekdays", time: "08:15", timezone: "America/New_York" },
		permissions: "trusted",
		model: "claude-sonnet-4-5",
		chatMode: "new",
		// New chats go in "Scheduled tasks / <name>", which the host makes.
		fileInNewFolder: true,
		// A cloud task has no files unless some are added.
		files: "none",
	});
	assert.equal(formToPayload({ ...form, files: "keep" }, NOW).files, "keep");
	assert.equal("files" in formToPayload(goodForm(), NOW), false);
	const created = formToPayload(goodForm(), NOW);
	assert.equal("id" in created, false);
	assert.equal("model" in created, false);
	assert.equal(formToPayload({ ...goodForm(), id: "t1" }, NOW).id, "t1");
});

test("editing a task fills the form from it", () => {
	const task = {
		id: "t9",
		name: "Digest",
		prompt: "Digest it",
		folder: "/work/app",
		place: "cloud",
		permissions: "trusted",
		model: "m1",
		schedule: { kind: "weekly", days: [2, 4], time: "13:00", timezone: "UTC" },
	};
	const form = formFromTask(task, { timezone: "Asia/Tokyo", folders });
	assert.equal(form.id, "t9");
	assert.equal(form.repeat, "weekly");
	assert.deepEqual(form.days, [2, 4]);
	assert.equal(form.timezone, "UTC");
	assert.equal(form.place, "cloud");
	assert.equal(form.permissions, "trusted");
	assert.equal(form.model, "m1");
	assert.deepEqual(
		formToPayload(form, NOW, task.schedule).schedule,
		task.schedule,
	);
});

test("friendly times: today, tomorrow, yesterday, this week, later", () => {
	assert.equal(friendlyTime(at(10, 25, 15, 5), NOW), "Today 3:05 PM");
	assert.equal(friendlyTime(at(10, 26, 9), NOW), "Tomorrow 9:00 AM");
	assert.equal(friendlyTime(at(10, 24, 0, 0), NOW), "Yesterday 12:00 AM");
	assert.equal(friendlyTime(at(10, 27, 12), NOW), "Friday 12:00 PM");
	assert.equal(friendlyTime(at(11, 5, 9), NOW), "Dec 5, 9:00 AM");
	assert.equal(friendlyTime(at(0, 5, 9, 0, 2027), NOW), "Jan 5, 2027, 9:00 AM");
	assert.equal(
		friendlyTime(at(10, 25, 9), NOW, { lower: true }),
		"today 9:00 AM",
	);
	assert.equal(friendlyTime("nonsense", NOW), "");
	assert.equal(friendlyTime(undefined, NOW), "");
});

test("the Next line: soon, paused, and not yet known", () => {
	assert.equal(
		nextText({ enabled: true, next: at(10, 26, 9) }, NOW),
		"Next: Tomorrow 9:00 AM",
	);
	assert.equal(
		nextText({ enabled: true, next: at(10, 25, 18) }, NOW),
		"Next: Today 6:00 PM",
	);
	assert.equal(
		nextText({ enabled: false, next: at(10, 26, 9) }, NOW),
		"Paused",
	);
	assert.equal(nextText({ enabled: true }, NOW), "Next run not scheduled yet");
});

test("the last run in words, for every status", () => {
	const started = at(10, 25, 9);
	assert.equal(lastRunText(undefined, NOW), "Has not run yet");
	assert.equal(
		lastRunText({ status: "completed", startedAt: started }, NOW),
		"Ran today 9:00 AM",
	);
	assert.equal(
		lastRunText(
			{ status: "completed", startedAt: started, finishedAt: at(10, 24, 9, 4) },
			NOW,
		),
		"Ran yesterday 9:04 AM",
	);
	assert.equal(
		lastRunText({ status: "running", startedAt: started }, NOW),
		"Running now",
	);
	assert.equal(
		lastRunText(
			{ status: "failed", startedAt: started, reason: "No sign-in" },
			NOW,
		),
		"Failed: No sign-in",
	);
	assert.equal(
		lastRunText({ status: "failed", startedAt: started }, NOW),
		"Failed",
	);
	assert.equal(
		lastRunText(
			{
				status: "skipped",
				startedAt: started,
				reason: "The project was closed",
			},
			NOW,
		),
		"Skipped: The project was closed",
	);
	assert.equal(
		lastRunText({ status: "waiting", startedAt: started }, NOW),
		"Waiting for your computer",
	);
});

test("a recent-run line carries its chat, kind, and reason", () => {
	const line = runLine(
		{
			status: "completed",
			kind: "catch-up",
			startedAt: at(10, 25, 9),
			sessionId: "s1",
		},
		NOW,
	);
	assert.equal(line.when, "Today 9:00 AM");
	assert.equal(line.status, "Completed");
	assert.match(line.kind, /Caught up/);
	assert.equal(line.sessionId, "s1");
	assert.equal(line.tone, "done");
	const failed = runLine(
		{
			status: "failed",
			kind: "manual",
			startedAt: at(10, 25, 9),
			reason: "Offline",
		},
		NOW,
	);
	assert.equal(failed.status, "Failed: Offline");
	assert.equal(failed.kind, "Started by you");
	assert.equal(failed.tone, "failed");
	assert.equal(
		runLine({ status: "scheduled-ish", startedAt: "x" }, NOW).status,
		"Unknown",
	);
});

test("time zones: this computer's first, no duplicates, plain names", () => {
	const options = timezoneOptions("UTC", "America/Los_Angeles");
	assert.equal(options[0].id, "America/Los_Angeles");
	assert.match(options[0].label, /this computer/);
	assert.equal(
		new Set(options.map((option) => option.id)).size,
		options.length,
	);
	assert.ok(options.some((option) => option.id === "UTC"));
	// A zone the task already uses stays on offer even if it is not common.
	assert.ok(
		timezoneOptions("Africa/Nairobi", "UTC").some(
			(option) => option.id === "Africa/Nairobi" && option.label === "Nairobi",
		),
	);
	assert.equal(timezoneLabel("America/Argentina/Buenos_Aires"), "Buenos Aires");
});

test("the screen is wired into the Library without jargon", async () => {
	const library = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	assert.match(library, /id: "scheduled",\s*label: "Scheduled"/);
	assert.match(library, /scheduled: renderScheduled/);
	// A card's own actions go through schedAct, which shows them pending.
	for (const action of [
		"scheduledSave",
		"scheduledRunNow",
		"scheduledSetEnabled",
		"scheduledDelete",
		"scheduledOpenChat",
		"scheduledOpenRun",
	])
		assert.match(
			library,
			new RegExp(`(?:act\\(|schedAct\\(\\s*task,\\s*)"${action}"`),
		);
	// Every card action says it is happening, and a failure shows on the card.
	for (const busy of ["Starting…", "Pausing…", "Resuming…", "Deleting…"])
		assert.ok(library.includes(busy), busy);
	assert.match(library, /message\.type === "actionDone"/);
	assert.match(library, /schedFailures\.get\(task\.id\)/);
	assert.match(library, /as long as that was within the last day/);
	assert.match(library, /every Monday at 9am/);
	assert.doesNotMatch(library, /\bcron\b/i);
	const css = await readFile(
		new URL("../extension/media/library.css", import.meta.url),
		"utf8",
	);
	assert.match(css, /\.lib-sched-card/);
	assert.match(css, /\.lib-badge\.is-trusted/);
});

test("chat choice: new by default, existing needs a chat, cloud forces new", () => {
	assert.equal(goodForm().chatMode, "new");
	const fresh = formToPayload(goodForm(), NOW);
	assert.equal(fresh.chatMode, "new");
	assert.equal("chatId" in fresh, false);
	assert.equal("filingFolderId" in fresh, false);
	assert.equal(
		formToPayload(goodForm({ filingFolderId: "f1" }), NOW).filingFolderId,
		"f1",
	);
	const existing = goodForm({
		chatMode: "existing",
		chatId: "c1",
		filingFolderId: "f1",
	});
	const payload = formToPayload(existing, NOW);
	assert.equal(payload.chatMode, "existing");
	assert.equal(payload.chatId, "c1");
	assert.equal("filingFolderId" in payload, false);
	// A cloud task's results go to the chat picked, a new chat (filed like a
	// computer task's), or stay in the Library.
	const cloud = formToPayload({ ...existing, place: "cloud" }, NOW);
	assert.equal(cloud.chatMode, "existing");
	assert.equal(cloud.chatId, "c1");
	const cloudNew = formToPayload(
		{ ...existing, place: "cloud", chatMode: "new" },
		NOW,
	);
	assert.equal(cloudNew.filingFolderId, "f1");
	const none = formToPayload(
		{ ...existing, place: "cloud", chatMode: "none" },
		NOW,
	);
	assert.equal(none.chatMode, "none");
	assert.equal("chatId" in none, false);
	assert.equal("filingFolderId" in none, false);
	// "none" means nothing on this computer: it runs in a new chat.
	assert.equal(
		effectiveChatMode({ ...existing, place: "computer", chatMode: "none" }),
		"new",
	);
	assert.equal(
		effectiveChatMode({ ...existing, place: "computer" }),
		"existing",
	);
	// "Always one chat" with no chat picked is fine: its first run starts one.
	assert.deepEqual(
		validateForm(goodForm({ chatMode: "existing" }), context),
		{},
	);
	assert.deepEqual(validateForm(existing, context), {});
	assert.deepEqual(
		validateForm(goodForm({ chatMode: "existing", place: "cloud" }), context),
		{},
	);
	const unpicked = formToPayload(goodForm({ chatMode: "existing" }));
	assert.equal(unpicked.chatMode, "existing");
	assert.equal("chatId" in unpicked, false);
});

test("editing keeps the chat and filing folder", () => {
	const form = formFromTask(
		{
			id: "t1",
			name: "n",
			prompt: "p",
			folder: "/work/app",
			schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
			chatMode: "existing",
			chatId: "c9",
			chatTitle: "Daily notes",
			filingFolderId: "f2",
		},
		{ folders },
	);
	assert.deepEqual(
		[form.chatMode, form.chatId, form.chatTitle, form.filingFolderId],
		["existing", "c9", "Daily notes", "f2"],
	);
});

test("filing folders follow the project; a stale one resets to the suggested folder", () => {
	const chatFolders = [
		{ project: "/work/app", folders: [{ id: "f1", label: "Scheduled tasks" }] },
		{ project: "/work/other", folders: [{ id: "f9", label: "Other" }] },
	];
	assert.deepEqual(filingFolders(chatFolders, "/work/app"), [
		{ id: "f1", label: "Scheduled tasks" },
	]);
	assert.deepEqual(filingFolders(chatFolders, "/nowhere"), []);
	const form = goodForm({ filingFolderId: "f1" });
	assert.equal(reconcileFiling(form, chatFolders).filingFolderId, "f1");
	assert.equal(
		reconcileFiling({ ...form, folder: "/work/other" }, chatFolders)
			.filingFolderId,
		"new",
	);
});

test("chat options keep the chosen chat; card wording", () => {
	const chats = [{ id: "a", title: "One" }];
	assert.deepEqual(chatOptions(chats, {}), [{ id: "a", label: "One" }]);
	assert.deepEqual(chatOptions(chats, { chatId: "z", chatTitle: "Old" })[0], {
		id: "z",
		label: "Old",
	});
	assert.deepEqual(chatLine({ place: "computer", chatMode: "new" }), {
		text: "Runs in: each run starts its own chat, listed under Runs",
	});
	assert.deepEqual(
		chatLine({ place: "computer", chatMode: "existing", chatTitle: "Notes" }),
		{ text: 'Runs in: "Notes"' },
	);
	assert.deepEqual(
		chatLine({
			place: "computer",
			chatMode: "existing",
			chatTitle: "A chat that is gone",
		}),
		{ text: "Runs in: one chat, which its next run starts" },
	);
	// No chat picked yet: its first run starts one.
	assert.deepEqual(chatLine({ place: "cloud", chatMode: "existing" }), {
		text: "Results go to: one chat, which its next run starts",
	});
	assert.deepEqual(chatLine({ place: "cloud", chatMode: "new" }), {
		text: "Results go to: each run keeps its own run log here, and posts its result to a new chat",
	});
	assert.deepEqual(
		chatLine({ place: "cloud", chatMode: "existing", chatTitle: "Reviews" }),
		{ text: 'Results go to: "Reviews"' },
	);
	assert.deepEqual(chatLine({ place: "cloud", chatMode: "none" }), {
		text: "Results show here only. Edit to send them to a chat.",
	});
});

test("latest result: text, cut note, chat link rules, and the quiet cases", () => {
	const base = { place: "computer" };
	assert.equal(resultView({ ...base, runs: [] }), null);
	const done = {
		...base,
		last: {
			id: "r1",
			status: "completed",
			result: "All good.",
			sessionId: "s1",
		},
	};
	assert.deepEqual(resultView(done), {
		text: "All good.",
		cut: false,
		sessionId: "s1",
		message: undefined,
	});
	assert.equal(
		resultView({ ...done, last: { ...done.last, result: "Long…" } }).cut,
		true,
	);
	// A cloud run opens the chat its result was brought into, and has none
	// to open when it was not brought into one.
	assert.equal(
		resultView({ ...done, place: "cloud" }).sessionId,
		done.last.sessionId,
	);
	assert.equal(
		resultView({
			...done,
			place: "cloud",
			last: { ...done.last, sessionId: undefined },
		}).sessionId,
		undefined,
	);
	// A cloud run with no answer kept points at its progress and output.
	assert.match(
		resultView({
			...done,
			place: "cloud",
			last: { ...done.last, result: undefined, cloudTaskId: "c1" },
		}).message,
		/progress and output/,
	);
	assert.equal(
		resultView({ ...done, last: { status: "completed" } }).message,
		"No answer to show.",
	);
	assert.match(
		resultView({ ...base, last: { status: "running" } }).message,
		/Still running/,
	);
	for (const status of ["waiting", "skipped", "failed"])
		assert.equal(resultView({ ...base, last: { status } }), null, status);
	// Falls back to the newest run when there is no `last`.
	assert.equal(
		resultView({ ...base, runs: [{ status: "completed", result: "x" }] }).text,
		"x",
	);
});

test("earlier runs leave out the latest one", () => {
	const runs = [{ id: "a" }, { id: "b" }, { id: "c" }];
	assert.deepEqual(earlierRuns({ last: { id: "a" }, runs }), [
		{ id: "b" },
		{ id: "c" },
	]);
	assert.deepEqual(earlierRuns({ runs }), [{ id: "b" }, { id: "c" }]);
	assert.deepEqual(earlierRuns({}), []);
});

test("the folder suggestion shows only when it can help", () => {
	const chatFolders = [
		{ project: "/work/app", folders: [], hasSchedulingFolder: false },
		{ project: "/work/b", folders: [], hasSchedulingFolder: true },
	];
	const form = goodForm({ folder: "/work/app" });
	assert.equal(showFolderSuggestion(form, chatFolders), true);
	assert.equal(
		showFolderSuggestion({ ...form, folder: "/work/b" }, chatFolders),
		false,
	);
	assert.equal(
		showFolderSuggestion({ ...form, folder: "/x" }, chatFolders),
		false,
	);
	assert.equal(
		// A cloud task's results come in as new chats, filed the same way.
		showFolderSuggestion({ ...form, place: "cloud" }, chatFolders),
		true,
	);
	assert.equal(
		// One chat the task starts is filed too; one picked from History is not.
		showFolderSuggestion({ ...form, chatMode: "existing" }, chatFolders),
		true,
	);
	assert.equal(
		showFolderSuggestion(
			{ ...form, chatMode: "existing", chatId: "c1" },
			chatFolders,
		),
		false,
	);
});

test("the prompt box is filled as a textarea is, so it keeps its text when the form is drawn again", async () => {
	// A textarea holds its text as content. Given a `value` attribute it stays
	// empty: the box lost what was typed on any redraw, and an edited task opened
	// with no prompt in it.
	const source = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	const at = source.indexOf('id: "sched-prompt"');
	assert.ok(at > 0);
	const box = source.slice(at, at + 900);
	assert.match(box, /text: form\.prompt/);
	assert.doesNotMatch(box, /\bvalue: form\.prompt/);
});

test("a task with no project is the form's own choice, handled by any window", () => {
	const fs = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
	const page = fs("../extension/media/library.js");
	const service = fs("../extension/src/scheduledService.ts");
	// The Project field is always there, with "No project" for a task on this computer.
	assert.match(page, /No project \(runs in the open window\)/);
	assert.doesNotMatch(page, /Open a project in HitchQuill first/);
	// Any window may start it (the claim in the shared store keeps it to one),
	// it is named "No project", and its chats are filed in the person's own
	// folders rather than a project's.
	assert.match(
		service,
		/!task\.folder \|\|\s*Boolean\(projectOf\(options\.openFolders\(\)/,
	);
	assert.match(service, /"No project"/);
	assert.match(
		service,
		/const own = businessFolderRoot\(\);[\s\S]*fileScheduledChat\(own, sessionId, task\)/,
	);
	// A cloud task needs none either: it starts empty unless files are added, in
	// a field of its own, and the form says so.
	assert.match(page, /No project \(it starts empty\)/);
	assert.match(page, /Nothing is sent until you save and have seen the list\./);
	assert.match(page, /"Files the task needs"/);
	assert.match(page, /"Choose files…"/);
	assert.match(page, /act\("scheduledChooseFiles"/);
	assert.match(page, /act\("scheduledClearFiles"/);
	// What is chosen is sent when the task is saved, as "chosen" files.
	assert.match(page, /payload\.files = "chosen"/);
	assert.doesNotMatch(service, /choose a project\./);
	assert.match(service, /"Files you chose"/);
});

test("approving message posting travels with the form, for a task on this computer only", () => {
	const base = emptyForm({ timezone: "UTC", folders: [] });
	assert.equal(base.postMessages, false);
	assert.equal(formToPayload(base).postMessages, undefined);
	const on = { ...base, name: "n", prompt: "p", postMessages: true };
	assert.equal(formToPayload(on).postMessages, true);
	assert.equal(
		formToPayload({ ...on, place: "cloud" }).postMessages,
		undefined,
	);
	assert.equal(
		formFromTask({ ...on, schedule: on.schedule ?? {}, postMessages: true })
			.postMessages,
		true,
	);
});

test("every few minutes: quick picks, custom, and the hours it keeps to", () => {
	const form = goodForm({ repeat: "interval" });
	// A new task runs every 30 minutes until told otherwise.
	assert.equal(intervalMinutes(form), 30);
	assert.equal(intervalPick(form), 30);
	assert.equal(
		intervalPick({ ...form, intervalCount: "2", intervalUnit: "hours" }),
		"custom",
	);
	// Custom stays Custom even at a value a quick pick has.
	assert.equal(intervalPick({ ...form, intervalCustom: true }), "custom");
	assert.equal(
		validateForm({ ...form, intervalCount: "10" }, context).interval,
		"At least every 15 minutes",
	);
	const hours = {
		...form,
		windowOn: true,
		windowFrom: "09:00",
		windowTo: "18:00",
		windowWeekdays: true,
	};
	assert.deepEqual(scheduleFromForm(hours, NOW).window, {
		from: "09:00",
		to: "18:00",
		weekdays: true,
	});
	assert.equal(scheduleFromForm(form, NOW).window, undefined);
	assert.equal(
		validateForm({ ...hours, windowTo: "09:00" }, context).window,
		"Pick a start and an end that differ.",
	);
	assert.equal(
		validateForm({ ...hours, windowFrom: "9" }, context).window,
		"Enter times like 09:00.",
	);
	// Editing keeps the hours and the Custom choice.
	const back = formFromSchedule({
		kind: "interval",
		everyMinutes: 90,
		anchor: "2026-11-01T00:00:00Z",
		window: { from: "08:00", to: "20:00" },
		timezone: "UTC",
	});
	assert.equal(back.windowOn, true);
	assert.equal(back.windowWeekdays, false);
	assert.equal(back.intervalCustom, true);
	assert.match(
		schedulePreview({ ...hours, timezone: "Europe/London" }),
		/^Runs every 30 minutes, counting from when you save, only between 09:00 and 18:00 on weekdays \(London time\)\.$/,
	);
	assert.equal(
		schedulePreview(goodForm({ repeat: "weekdays", time: "09:00" })),
		"Runs Monday to Friday at 09:00, Eastern Time (New York) time.",
	);
});

test("the name follows what the task does", () => {
	assert.equal(
		suggestName("review the MRs in #beacon-reviews today. Then tell me."),
		"Review the MRs in #beacon-reviews today",
	);
	assert.equal(
		suggestName(
			"Summarise what changed in the project since yesterday and more",
		),
		"Summarise what changed in the project",
	);
	assert.equal(suggestName("   "), "");
	// It never ends on a small word.
	assert.equal(
		suggestName("Review the merge requests posted in #channel today"),
		"Review the merge requests posted",
	);
});

test("new chats are filed in a folder for the task, made on save", () => {
	const chatFolders = [
		{
			project: "/work/app",
			folders: [
				{ id: "r", label: "Scheduled tasks" },
				{ id: "w", label: "Scheduled tasks / Weekly summary" },
				{ id: "o", label: "Other" },
			],
		},
		{ project: "/work/b", folders: [] },
	];
	// The task's folder exists: it is the suggestion, without "(new folder)".
	const there = filingPlan(goodForm(), chatFolders);
	assert.equal(there.selected, FILE_NEW);
	assert.equal(there.options[0].label, "Scheduled tasks / Weekly summary");
	assert.equal(
		there.options.some((item) => item.id === "w"),
		false,
	);
	assert.equal(there.options.at(-1).id, FILE_NONE);
	// Not there yet: HitchQuill says it will make it.
	const fresh = filingPlan(
		goodForm({ name: "MR sweep", folder: "/work/b" }),
		chatFolders,
	);
	assert.equal(
		fresh.options[0].label,
		"Scheduled tasks / MR sweep (new folder)",
	);
	assert.match(fresh.hint, /makes the folder when you save/);
	// A task saved before keeps Automatic; no project, no filing.
	assert.equal(
		filingPlan(goodForm({ filingFolderId: "" }), chatFolders).options[0].label,
		"Automatic",
	);
	assert.equal(filingPlan(goodForm({ folder: "" }), chatFolders), null);
	// The payload: a project's suggested folder, a chosen one, or none.
	assert.equal(formToPayload(goodForm(), NOW).fileInNewFolder, true);
	assert.equal(
		formToPayload(goodForm({ folder: "" }), NOW).fileInNewFolder,
		undefined,
	);
	assert.equal(
		formToPayload(goodForm({ filingFolderId: FILE_NONE }), NOW).filingFolderId,
		FILE_NONE,
	);
	assert.equal(
		formToPayload(goodForm({ runAfterSave: true }), NOW).runAfterSave,
		true,
	);
});

test("the list: filters by what needs a look, and a strip of recent runs", () => {
	const ran = (status) => ({
		id: status,
		status,
		startedAt: NOW.toISOString(),
	});
	const fine = { id: "a", enabled: true, runs: [ran("completed")] };
	const broke = {
		id: "b",
		enabled: true,
		runs: [ran("failed"), ran("completed")],
	};
	const going = { id: "c", enabled: true, runs: [ran("running")] };
	const paused = { id: "d", enabled: false, runs: [] };
	const tasks = [fine, broke, going, paused];
	assert.deepEqual(
		tasks.map((task) => cardGroup(task)),
		["fine", "attention", "running", "paused"],
	);
	assert.deepEqual(filterCounts(tasks), {
		all: 4,
		running: 1,
		attention: 1,
		paused: 1,
	});
	assert.deepEqual(filterTasks(tasks, "attention"), [broke]);
	// A filter with nothing left in it shows everything again.
	assert.deepEqual(filterTasks([fine], "paused"), [fine]);
	assert.deepEqual(
		runStrip(broke).map((run) => run.tone),
		["done", "failed"],
	);
});

test("thinking effort is offered only for a model that takes one, with its levels", () => {
	const efforts = { opus: ["low", "medium", "high", "max"] };
	// HitchQuill's choice of model picks per run; a model with no effort has none.
	assert.equal(effortChoices({ model: "", effort: "" }, efforts), null);
	assert.equal(effortChoices({ model: "haiku", effort: "" }, efforts), null);
	assert.deepEqual(
		effortChoices({ model: "opus", effort: "" }, efforts).map((c) => c.id),
		["", "low", "medium", "high", "max"],
	);
	// An effort the task already has stays visible so it can be cleared.
	assert.deepEqual(
		effortChoices({ model: "haiku", effort: "high" }, efforts).map((c) => c.id),
		["", "high"],
	);
	// Changing the model keeps the effort only if the new one takes it.
	assert.equal(effortForModel("max", "opus", efforts), "max");
	assert.equal(effortForModel("max", "haiku", efforts), "");
	assert.equal(effortForModel("high", "", efforts), "");
	// Cloud tasks carry their effort too.
	const payload = formToPayload(
		goodForm({ place: "cloud", model: "opus", effort: "high" }),
	);
	assert.equal(payload.effort, "high");
});

test("the task form is a dialog, and a custom interval refuses under 15 minutes as typed", () => {
	const page = readFileSync(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	assert.match(
		page,
		/class: "lib-sched-dialog",\s*role: "dialog",\s*"aria-modal": "true"/,
	);
	assert.match(page, /content\.push\(scheduledDialog\(\)\)/);
	assert.match(page, /min: form\.intervalUnit === "hours" \? "1" : "15"/);
	assert.match(page, /checkInterval\(false\)/);
});

test("cost, how a run started, the cap, the link, and when to be told", () => {
	assert.equal(costText(undefined), "");
	assert.equal(costText(4200), "under $0.01");
	assert.equal(costText(1_250_000), "$1.25");
	const line = runLine({
		status: "completed",
		kind: "webhook",
		costMicros: 420_000,
		startedAt: "2026-11-20T09:00:00Z",
	});
	assert.equal(line.kind, "Started by its link · $0.42");
	assert.equal(
		runLine({
			status: "completed",
			kind: "retry",
			startedAt: "2026-11-20T09:00:00Z",
		}).kind,
		"Tried again after it could not start",
	);
	// A cap and a link are a cloud task's; when to be told is any task's.
	const cloud = formToPayload(
		goodForm({
			place: "cloud",
			spendCapUsd: "2.5",
			webhook: true,
			webhookFilter: "gitlab-merge-request-opened",
			notify: "changes",
		}),
	);
	assert.equal(cloud.spendCapUsd, 2.5);
	assert.equal(cloud.webhook, true);
	assert.equal(cloud.webhookFilter, "gitlab-merge-request-opened");
	assert.equal(cloud.notify, "changes");
	const local = formToPayload(goodForm({ spendCapUsd: "2", webhook: true }));
	assert.equal("spendCapUsd" in local, false);
	assert.equal("webhook" in local, false);
	assert.equal("notify" in local, false, "failures is the default, not sent");
	assert.equal(
		validateForm(goodForm({ place: "cloud", spendCapUsd: "0" }), {
			canCloud: true,
		}).spendCapUsd,
		"Enter an amount from $0.01 to $1,000.",
	);
});

test("a pasted template fills a new form in this person's time zone", () => {
	const form = formFromTemplate(
		{
			name: "MR sweep",
			prompt: "Review the MRs",
			schedule: { kind: "weekdays", time: "09:00", timezone: "Asia/Tokyo" },
			place: "cloud",
			effort: "high",
		},
		{ timezone: "Europe/London" },
	);
	assert.equal(form.id, undefined);
	assert.equal(form.name, "MR sweep");
	assert.equal(form.repeat, "weekdays");
	assert.equal(form.timezone, "Europe/London");
	assert.equal(form.permissions, "read-only");
	assert.equal(form.effort, "high");
});

test("a task that paused itself or cannot run needs a look", () => {
	assert.equal(
		filterCounts([
			{ enabled: true, notice: "Not running", runs: [] },
			{ enabled: false, pausedReason: "Paused after 3", runs: [] },
			{ enabled: false, runs: [] },
		]).attention,
		2,
	);
});

test("one chat the task starts can be filed too, and a worktree's project is found", () => {
	const chatFolders = [
		{ project: "/work/app", folders: [{ id: "o", label: "Other" }] },
	];
	const one = goodForm({
		folder: "/work/app/.hitchquill/worktrees/sweep",
		chatMode: "existing",
		filingFolderId: "o",
	});
	const plan = filingPlan(one, chatFolders);
	assert.equal(plan.selected, "o");
	assert.match(plan.hint, /The task's chat is filed/);
	assert.equal(formToPayload(one, NOW).filingFolderId, "o");
	// A chat picked from History stays where it is.
	assert.equal(
		filingPlan({ ...one, chatId: "c1" }, chatFolders) &&
			formToPayload({ ...one, chatId: "c1" }, NOW).filingFolderId,
		undefined,
	);
});

test("a task that runs when asked skips the timetable and sends its Slack settings", () => {
	const form = {
		...emptyForm({ timezone: "UTC" }),
		name: "Review again",
		prompt: "Review {mr}",
		place: "cloud",
		repeat: "daily",
		time: "",
		onDemand: true,
		slackEnabled: true,
		slackDescription: "",
		slackChannels: "C0123ABCD, C0456EFGH",
	};
	const errors = validateForm(form);
	assert.equal(errors.time, undefined);
	assert.match(errors.slackDescription, /what it does/);
	const payload = formToPayload(
		{ ...form, time: "09:00", slackDescription: "Reviews an MR" },
		NOW,
	);
	assert.equal(payload.onDemand, true);
	assert.deepEqual(payload.slackAsk, {
		enabled: true,
		description: "Reviews an MR",
		mayComment: false,
		channels: ["C0123ABCD", "C0456EFGH"],
	});
	const back = formFromTask({
		...payload,
		id: "t1",
		slackAsk: payload.slackAsk,
	});
	assert.equal(back.onDemand, true);
	assert.equal(back.slackChannels, "C0123ABCD, C0456EFGH");
	// Not on demand: nothing about Slack is sent.
	const plain = formToPayload({ ...form, time: "09:00", onDemand: false }, NOW);
	assert.equal(plain.onDemand, undefined);
	assert.equal(plain.slackAsk, undefined);
});
