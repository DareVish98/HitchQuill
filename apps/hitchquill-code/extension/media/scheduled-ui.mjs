// Scheduled tasks screen: the pure parts. Turns the editor's form fields into
// the schedule the host stores (and back), checks the form in plain words,
// and words times and run results for the cards. No DOM here, so it is tested
// with node:test; library.js draws the screen.

export const MIN_INTERVAL_MINUTES = 15;

/** Monday first, the way a week reads on a calendar. Values are 0 = Sunday. */
export const WEEK_DAYS = [
	{ value: 1, short: "Mon", long: "Monday" },
	{ value: 2, short: "Tue", long: "Tuesday" },
	{ value: 3, short: "Wed", long: "Wednesday" },
	{ value: 4, short: "Thu", long: "Thursday" },
	{ value: 5, short: "Fri", long: "Friday" },
	{ value: 6, short: "Sat", long: "Saturday" },
	{ value: 0, short: "Sun", long: "Sunday" },
];

export const REPEAT_CHOICES = [
	{ id: "interval", label: "Every few minutes or hours", short: "Every…" },
	{ id: "daily", label: "Every day", short: "Every day" },
	{ id: "weekdays", label: "Every weekday", short: "Weekdays" },
	{ id: "weekly", label: "Certain days of the week", short: "Some days" },
	{ id: "monthly", label: "Once a month", short: "Monthly" },
];

/** The quick picks for "Every…", in minutes; anything else is Custom. */
export const INTERVAL_PICKS = [
	{ minutes: 15, label: "15 min" },
	{ minutes: 30, label: "30 min" },
	{ minutes: 45, label: "45 min" },
	{ minutes: 60, label: "1 hour" },
];

/** Which quick pick the form's interval is, or "custom". The form remembers
 * a Custom choice even when its value happens to match a pick. */
export function intervalPick(form) {
	if (form.intervalCustom) return "custom";
	const minutes = intervalMinutes(form);
	return INTERVAL_PICKS.some((pick) => pick.minutes === minutes)
		? minutes
		: "custom";
}

/** Prompts to start from, for a person who has not written one yet. */
export const STARTERS = [
	{
		label: "Review merge requests",
		prompt:
			"Review the merge requests posted in #channel today and tell me which need changes, and why.",
	},
	{
		label: "Daily summary",
		prompt:
			"Summarise what changed in this project since yesterday and list anything that needs my attention.",
	},
	{
		label: "Fix failing tests",
		prompt:
			"Find the tests that failed in CI this week, fix the flaky ones, and open a merge request with the fixes.",
	},
	{
		label: "Report from data",
		prompt:
			"Build a short report from the latest data, with a chart or two, and publish it as a page I can open.",
	},
];

const TRAILING =
	/^(a|an|the|and|or|in|on|at|to|for|of|with|from|by|into|about|that|which|my|our|your|this|these)$/i;

/** A name for a task from what it does: the first few words, trimmed. */
export function suggestName(prompt) {
	const first = String(prompt ?? "")
		.trim()
		.split(/(?<=[.!?])\s|\n/)[0]
		.replace(/[.!?:;,]+$/, "")
		.trim();
	if (!first) return "";
	const words = first.split(/\s+/).slice(0, 6);
	// A name does not end on "in", "the", "and"…
	while (words.length > 2 && TRAILING.test(words.at(-1))) words.pop();
	const name = words.join(" ").replace(/[,;:]$/, "");
	return (name.charAt(0).toUpperCase() + name.slice(1)).slice(0, 80);
}

const COMMON_ZONES = [
	["UTC", "UTC"],
	["America/New_York", "Eastern Time (New York)"],
	["America/Chicago", "Central Time (Chicago)"],
	["America/Denver", "Mountain Time (Denver)"],
	["America/Los_Angeles", "Pacific Time (Los Angeles)"],
	["Europe/London", "London"],
	["Europe/Paris", "Paris, Berlin, Madrid"],
	["Asia/Kolkata", "India (Kolkata)"],
	["Asia/Singapore", "Singapore"],
	["Asia/Tokyo", "Tokyo"],
	["Australia/Sydney", "Sydney"],
];

/** A zone in words: "Pacific Time (Los Angeles)", or the city for others. */
export function timezoneLabel(zone) {
	const known = COMMON_ZONES.find(([id]) => id === zone);
	if (known) return known[1];
	const city =
		String(zone || "")
			.split("/")
			.pop() ?? "";
	return city.replace(/_/g, " ") || "UTC";
}

/** The zones the picker offers: this computer's first, then the common ones,
 * plus whatever the task already uses so editing never changes it silently. */
export function timezoneOptions(current, computerZone = current) {
	const options = [];
	const seen = new Set();
	const add = (id, label) => {
		if (!id || seen.has(id)) return;
		seen.add(id);
		options.push({ id, label });
	};
	if (computerZone)
		add(computerZone, `${timezoneLabel(computerZone)} (this computer)`);
	if (current) add(current, timezoneLabel(current));
	for (const [id, label] of COMMON_ZONES) add(id, label);
	return options;
}

/* ---------- form <-> schedule ---------- */

/** A blank form for a new task. */
export function emptyForm({ timezone = "UTC", folders = [] } = {}) {
	return {
		id: undefined,
		name: "",
		prompt: "",
		folder: folders[0]?.path ?? "",
		repeat: "weekdays",
		intervalCount: "30",
		intervalUnit: "minutes",
		intervalCustom: false,
		anchor: undefined,
		// "Every…" can keep to certain hours (and weekdays) of the day.
		windowOn: false,
		windowFrom: "09:00",
		windowTo: "18:00",
		windowWeekdays: true,
		time: "09:00",
		days: [1],
		dayOfMonth: "1",
		timezone,
		place: "computer",
		permissions: "read-only",
		postMessages: false,
		model: "",
		effort: "",
		chatMode: "new",
		chatId: "",
		chatTitle: "",
		// New chats go in "Scheduled tasks / <name>", made when it is saved.
		filingFolderId: FILE_NEW,
		// A cloud task's files: "none" (default), "keep" (what it already has)
		// or "chosen" (picked in the form, sent when it is saved).
		files: "none",
		notify: "failures",
		// Cloud only: a run stops at this cost ("" for none).
		spendCapUsd: "",
		webhook: false,
		webhookFilter: "any",
		// Cloud only: no timetable; runs when someone asks (from Slack, or Run now).
		onDemand: false,
		slackEnabled: false,
		slackDescription: "",
		slackMayComment: false,
		slackChannels: "",
	};
}

/** The editor's repeat fields for a stored schedule. */
export function formFromSchedule(schedule) {
	const fields = {};
	if (!schedule || typeof schedule !== "object") return fields;
	fields.repeat = schedule.kind;
	if (schedule.timezone) fields.timezone = schedule.timezone;
	if (schedule.kind === "interval") {
		const minutes = Number(schedule.everyMinutes);
		const wholeHours = minutes >= 60 && minutes % 60 === 0;
		fields.intervalUnit = wholeHours ? "hours" : "minutes";
		fields.intervalCount = String(wholeHours ? minutes / 60 : minutes);
		fields.intervalCustom = !INTERVAL_PICKS.some(
			(pick) => pick.minutes === minutes,
		);
		fields.anchor = schedule.anchor;
		fields.windowOn = Boolean(schedule.window);
		if (schedule.window) {
			fields.windowFrom = schedule.window.from;
			fields.windowTo = schedule.window.to;
			fields.windowWeekdays = schedule.window.weekdays === true;
		}
	} else {
		fields.time = schedule.time;
	}
	if (schedule.kind === "weekly")
		fields.days = [...(schedule.days ?? [])].sort((a, b) => a - b);
	if (schedule.kind === "monthly") fields.dayOfMonth = String(schedule.day);
	return fields;
}

/** A form to edit an existing task. */
export function formFromTask(task, defaults) {
	return {
		...emptyForm(defaults),
		...formFromSchedule(task.schedule),
		id: task.id,
		name: task.name ?? "",
		prompt: task.prompt ?? "",
		folder: task.folder ?? "",
		place: task.place === "cloud" ? "cloud" : "computer",
		permissions: task.permissions === "trusted" ? "trusted" : "read-only",
		postMessages: task.postMessages === true,
		model: task.model ?? "",
		effort: task.effort ?? "",
		chatMode:
			task.chatMode === "existing" ||
			(task.chatMode === "none" && task.place === "cloud")
				? task.chatMode
				: "new",
		chatId: task.chatId ?? "",
		chatTitle: task.chatTitle ?? "",
		// A task saved before folders were suggested keeps "Automatic" ("").
		filingFolderId: task.filingFolderId ?? "",
		files: task.hasFiles ? "keep" : "none",
		notify: task.notify ?? "failures",
		spendCapUsd: task.spendCapUsd ? String(task.spendCapUsd) : "",
		webhook: task.webhook === true,
		webhookFilter: task.webhookFilter ?? "any",
		onDemand: task.onDemand === true,
		slackEnabled: task.slackAsk?.enabled === true,
		slackDescription: task.slackAsk?.description ?? "",
		slackMayComment: task.slackAsk?.mayComment === true,
		slackChannels: (task.slackAsk?.channels ?? []).join(", "),
	};
}

/** A form filled from a pasted template: what it does and when. */
export function formFromTemplate(template, defaults) {
	return {
		...emptyForm(defaults),
		...formFromSchedule(template.schedule),
		name: template.name ?? "",
		prompt: template.prompt ?? "",
		place: template.place === "cloud" ? "cloud" : "computer",
		model: template.model ?? "",
		effort: template.effort ?? "",
		// When it runs is in the person's own time zone.
		timezone: defaults?.timezone ?? template.schedule?.timezone ?? "UTC",
	};
}

/** Where runs happen (this computer) or where results go (cloud). "none"
 * (results only in the Library) is a cloud task's choice alone. */
export function effectiveChatMode(form) {
	if (form.chatMode === "existing") return "existing";
	if (form.chatMode === "none" && form.place === "cloud") return "none";
	return "new";
}

export const CLOUD_CHAT_NOTE =
	"Each run happens in the cloud. When one finishes, HitchQuill brings its result into a chat here, so you can read it and ask about it. HitchQuill needs to be open; a run that finished while it was closed comes in when you're back.";

export const FILING_HINT =
	'Automatic files them in your "Scheduled tasks" folder if you have one, in a folder inside it named like the task if that exists, and otherwise leaves them where new chats go.';

/** The filing choice that makes "Scheduled tasks / <task name>" on save. */
export const FILE_NEW = "new";
/** The filing choice that leaves the chats with the others. */
export const FILE_NONE = "none";

const ROOT_NAMES = /^(scheduled tasks|scheduled)$/i;
const norm = (text) =>
	String(text ?? "")
		.trim()
		.toLowerCase()
		.replace(/\s+/g, " ");

/**
 * Where the form's new chats can be filed: a folder for this task inside
 * "Scheduled tasks" (suggested, made on save if it is not there), any folder
 * the project has, or nowhere. Null when there is no open project to file in.
 */
/** Whether the task starts chats that can be filed: a new one each run, or
 * its one chat when none was picked. */
export function filesChats(form) {
	const mode = effectiveChatMode(form);
	return mode === "new" || (mode === "existing" && !form.chatId);
}

/** The open project a task's folder belongs to: the folder, or one it is
 * inside (a worktree under the project). */
export function projectEntry(chatFolders = [], folder = "") {
	if (!folder) return undefined;
	const clean = (path) => String(path).replace(/[\\/]+$/, "");
	const target = clean(folder);
	return chatFolders.find((item) => {
		const root = clean(item.project);
		return (
			target === root ||
			target.startsWith(`${root}/`) ||
			target.startsWith(`${root}\\`)
		);
	});
}

export function filingPlan(form, chatFolders = []) {
	const entry = projectEntry(chatFolders, form.folder);
	if (!entry) return null;
	const one = effectiveChatMode(form) === "existing";
	const chats = one ? "The task's chat is" : "Each run's chat is";
	const folders = entry.folders ?? [];
	const name = String(form.name ?? "").trim() || "this task";
	const rootLabel =
		folders.find((item) => ROOT_NAMES.test(item.label))?.label ??
		"Scheduled tasks";
	const path = `${rootLabel} / ${name}`;
	const there = folders.find((item) => norm(item.label) === norm(path));
	const options = [
		{
			id: FILE_NEW,
			label: there ? path : `${path} (new folder)`,
		},
		...folders
			.filter((item) => item.id !== there?.id)
			.map((item) => ({ id: item.id, label: item.label })),
		{ id: FILE_NONE, label: "Don't file them" },
	];
	// A task from before keeps its Automatic choice until it is changed.
	if (form.filingFolderId === "")
		options.unshift({ id: "", label: "Automatic" });
	// A folder that was deleted since: the suggestion stands in for it.
	const selected = options.some((item) => item.id === form.filingFolderId)
		? form.filingFolderId
		: FILE_NEW;
	return {
		options,
		selected,
		hint:
			selected === FILE_NEW
				? there
					? `${chats} filed in this task's folder.`
					: `${chats} filed in "${path}". HitchQuill makes the folder when you save.`
				: selected === FILE_NONE
					? one
						? "The task's chat sits with your other chats."
						: "Each run's chat sits with your other chats."
					: selected === ""
						? FILING_HINT
						: `${chats} filed in this folder.`,
	};
}
/** The folders chats can be filed in for a project. */
export function filingFolders(chatFolders = [], project = "") {
	return chatFolders.find((entry) => entry.project === project)?.folders ?? [];
}

/** After the project changes: the suggested folder again if the old one is
 * not in the new project. */
export function reconcileFiling(form, chatFolders) {
	if (
		form.filingFolderId &&
		form.filingFolderId !== FILE_NEW &&
		form.filingFolderId !== FILE_NONE &&
		!filingFolders(chatFolders, form.folder).some(
			(item) => item.id === form.filingFolderId,
		)
	)
		return { ...form, filingFolderId: FILE_NEW };
	return form;
}

/** The chats to pick from, keeping the one already chosen even if gone. */
export function chatOptions(chats = [], form = {}) {
	const options = chats.map((chat) => ({ id: chat.id, label: chat.title }));
	if (form.chatId && !options.some((option) => option.id === form.chatId))
		options.unshift({
			id: form.chatId,
			label: form.chatTitle || "A chat that is gone",
		});
	return options;
}

/** The card's "Runs in" line, or null when there is nothing to say. */
export function chatLine(task) {
	const cloud = task.place === "cloud";
	const lead = cloud ? "Results go to" : "Runs in";
	if (cloud && task.chatMode === "none")
		return { text: "Results show here only. Edit to send them to a chat." };
	if (task.chatMode !== "existing")
		return {
			text: cloud
				? `${lead}: each run keeps its own run log here, and posts its result to a new chat`
				: `${lead}: each run starts its own chat, listed under Runs`,
		};
	// No chat yet, or its chat was deleted: the next run starts one and keeps it.
	if (
		task.chatTitle === "A chat that is gone" ||
		(!task.chatId && !task.chatTitle)
	)
		return {
			text: `${lead}: one chat, which its next run starts`,
		};
	return { text: `${lead}: "${task.chatTitle || "one chat"}"` };
}

/** Minutes between runs for an interval form, or NaN when it is not a whole
 * number. */
export function intervalMinutes(form) {
	const text = String(form.intervalCount ?? "").trim();
	if (!/^\d+$/.test(text)) return Number.NaN;
	const count = Number(text);
	return form.intervalUnit === "hours" ? count * 60 : count;
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The schedule the form describes. Call after validateForm says it is fine.
 * A changed interval starts counting from now; an unchanged one keeps the
 * anchor it had so editing the name does not shift the runs. */
export function scheduleFromForm(form, now = new Date(), previous) {
	const timezone = form.timezone || "UTC";
	if (form.repeat === "interval") {
		const everyMinutes = intervalMinutes(form);
		const keep =
			previous?.kind === "interval" &&
			previous.everyMinutes === everyMinutes &&
			previous.anchor;
		return {
			kind: "interval",
			everyMinutes,
			anchor: keep ? previous.anchor : now.toISOString(),
			...(form.windowOn
				? {
						window: {
							from: form.windowFrom,
							to: form.windowTo,
							...(form.windowWeekdays ? { weekdays: true } : {}),
						},
					}
				: {}),
			timezone,
		};
	}
	if (form.repeat === "daily")
		return { kind: "daily", time: form.time, timezone };
	if (form.repeat === "weekdays")
		return { kind: "weekdays", time: form.time, timezone };
	if (form.repeat === "weekly")
		return {
			kind: "weekly",
			days: [...new Set(form.days)].sort((a, b) => a - b),
			time: form.time,
			timezone,
		};
	return {
		kind: "monthly",
		day: Number(form.dayOfMonth),
		time: form.time,
		timezone,
	};
}

/** Plain-words problems with the form, by field. Empty when it is fine. The
 * host checks again and has the last word. */
export function validateForm(form, { canCloud = true, cloudUnavailable } = {}) {
	const errors = {};
	if (!String(form.name ?? "").trim()) errors.name = "Give the task a name.";
	if (!String(form.prompt ?? "").trim())
		errors.prompt = "Say what the task should do.";
	// No project is needed: a task on this computer runs in whichever HitchQuill
	// window is open, and a cloud task with none (or a project with no
	// repository) brings the files the person chooses when they save.
	if (form.repeat === "interval") {
		const minutes = intervalMinutes(form);
		if (Number.isNaN(minutes)) errors.interval = "Enter a whole number.";
		else if (minutes < MIN_INTERVAL_MINUTES)
			errors.interval = "At least every 15 minutes";
		if (form.windowOn) {
			if (
				!TIME.test(String(form.windowFrom ?? "")) ||
				!TIME.test(String(form.windowTo ?? ""))
			)
				errors.window = "Enter times like 09:00.";
			else if (form.windowFrom === form.windowTo)
				errors.window = "Pick a start and an end that differ.";
		}
	} else if (!TIME.test(String(form.time ?? ""))) {
		errors.time = "Enter a time like 09:30.";
	}
	if (form.repeat === "weekly" && !(form.days ?? []).length)
		errors.days = "Pick at least one day.";
	if (form.repeat === "monthly") {
		const day = Number(form.dayOfMonth);
		if (!Number.isInteger(day) || day < 1 || day > 31)
			errors.dayOfMonth = "Pick a day from 1 to 31.";
	}
	// A task that runs when asked has no timetable to check.
	if (form.place === "cloud" && form.onDemand === true) {
		for (const key of ["interval", "window", "time", "days", "dayOfMonth"])
			delete errors[key];
		if (form.slackEnabled && !String(form.slackDescription ?? "").trim())
			errors.slackDescription =
				"Say what it does, so HitchQuill knows when someone is asking for it.";
	}
	if (form.place === "cloud" && String(form.spendCapUsd ?? "").trim()) {
		const cap = Number(form.spendCapUsd);
		if (!Number.isFinite(cap) || cap < 0.01 || cap > 1000)
			errors.spendCapUsd = "Enter an amount from $0.01 to $1,000.";
	}
	if (form.place === "cloud" && !canCloud)
		errors.place = cloudUnavailable || "Cloud tasks are not available.";
	return errors;
}

/** The thinking efforts a task can ask for, with plain names. */
export const EFFORT_CHOICES = [
	{ id: "", label: "HitchQuill's choice" },
	{ id: "none", label: "None" },
	{ id: "low", label: "Low" },
	{ id: "medium", label: "Medium" },
	{ id: "high", label: "High" },
	{ id: "xhigh", label: "Extra high" },
	{ id: "max", label: "Max" },
];

/**
 * The thinking efforts to offer for the form's model, or null to hide the
 * field: "HitchQuill's choice" of model picks one per run, and a model that takes
 * no effort has none to set. An effort the task already has is kept as a
 * choice so it can be seen and cleared.
 */
export function effortChoices(form, modelEfforts = {}) {
	const levels = form.model ? (modelEfforts[form.model] ?? []) : [];
	if (!levels.length && !form.effort) return null;
	return EFFORT_CHOICES.filter(
		(choice) =>
			!choice.id || levels.includes(choice.id) || choice.id === form.effort,
	);
}

/** The effort to keep when the model changes: none if the new one does not
 * take it. */
export function effortForModel(effort, model, modelEfforts = {}) {
	if (!effort || !model) return "";
	return (modelEfforts[model] ?? []).includes(effort) ? effort : "";
}

/** The message body for scheduledSave. */
export function formToPayload(form, now = new Date(), previous) {
	const payload = {
		name: form.name.trim(),
		prompt: form.prompt.trim(),
		folder: form.folder,
		place: form.place,
		schedule: scheduleFromForm(form, now, previous),
		permissions: form.permissions,
	};
	if (form.id) payload.id = form.id;
	if (form.postMessages && form.place !== "cloud") payload.postMessages = true;
	if (form.model) payload.model = form.model;
	if (form.effort) payload.effort = form.effort;
	payload.chatMode = effectiveChatMode(form);
	// No chat picked: its first run starts one, and later runs go there.
	if (payload.chatMode === "existing" && form.chatId)
		payload.chatId = form.chatId;
	// A chat the task starts (each run's, or its one chat's first) can be
	// filed in a folder; a chat picked from History stays where it is.
	if (filesChats(form)) {
		// The suggested folder is made by the host when it saves; it has the
		// project's folders, and makes nothing for a task with no project.
		if (form.filingFolderId === FILE_NEW) {
			if (form.folder) payload.fileInNewFolder = true;
		} else if (form.filingFolderId)
			payload.filingFolderId = form.filingFolderId;
	}
	if (form.runAfterSave) payload.runAfterSave = true;
	if (form.notify && form.notify !== "failures") payload.notify = form.notify;
	if (form.place === "cloud") {
		const cap = String(form.spendCapUsd ?? "").trim();
		if (cap) payload.spendCapUsd = Number(cap);
		if (form.webhook) {
			payload.webhook = true;
			payload.webhookFilter = form.webhookFilter || "any";
		}
		if (form.onDemand) {
			payload.onDemand = true;
			if (form.slackEnabled)
				payload.slackAsk = {
					enabled: true,
					description: String(form.slackDescription ?? "").trim(),
					mayComment: form.slackMayComment === true,
					channels: String(form.slackChannels ?? "")
						.split(/[\s,]+/)
						.filter(Boolean),
				};
		}
	}
	if (form.place === "cloud") payload.files = form.files || "none";
	return payload;
}

/** The form's schedule in a sentence, under the When choices. */
export function schedulePreview(form) {
	const zone = timezoneLabel(form.timezone);
	if (form.repeat === "interval") {
		const minutes = intervalMinutes(form);
		if (Number.isNaN(minutes) || minutes < MIN_INTERVAL_MINUTES) return "";
		const every =
			minutes % 60 === 0
				? minutes === 60
					? "every hour"
					: `every ${minutes / 60} hours`
				: minutes > 60
					? `every ${Math.floor(minutes / 60)} h ${minutes % 60} min`
					: `every ${minutes} minutes`;
		const hours = form.windowOn
			? `, only between ${form.windowFrom} and ${form.windowTo}${form.windowWeekdays ? " on weekdays" : ""} (${zone} time)`
			: "";
		return `Runs ${every}, counting from when you save${hours}.`;
	}
	const at = TIME.test(String(form.time ?? "")) ? form.time : "";
	if (!at) return "";
	if (form.repeat === "daily") return `Runs every day at ${at}, ${zone} time.`;
	if (form.repeat === "weekdays")
		return `Runs Monday to Friday at ${at}, ${zone} time.`;
	if (form.repeat === "weekly") {
		const names = WEEK_DAYS.filter((day) =>
			(form.days ?? []).includes(day.value),
		).map((day) => day.long);
		if (!names.length) return "";
		const list =
			names.length > 1
				? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
				: names[0];
		return `Runs every ${list} at ${at}, ${zone} time.`;
	}
	const day = Number(form.dayOfMonth);
	if (!Number.isInteger(day) || day < 1 || day > 31) return "";
	return `Runs on day ${day} of each month at ${at}, ${zone} time${day > 28 ? " (the last day in shorter months)" : ""}.`;
}

/* ---------- words for times ---------- */

function startOfDay(date) {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** "9:00 AM" without locale surprises (some locales use a narrow no-break
 * space before AM/PM). */
export function clockText(date) {
	const hours = date.getHours();
	const minutes = String(date.getMinutes()).padStart(2, "0");
	return `${hours % 12 || 12}:${minutes} ${hours < 12 ? "AM" : "PM"}`;
}

const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

/** "Today 9:00 AM", "Tomorrow 9:00 AM", "Friday 9:00 AM" (within the coming
 * week), "Yesterday 9:00 AM", or "Dec 5, 9:00 AM". Empty when the time is not
 * a time. */
export function friendlyTime(iso, now = new Date(), { lower = false } = {}) {
	const date = new Date(iso);
	if (!iso || Number.isNaN(date.getTime())) return "";
	const days = Math.round(
		(startOfDay(date).getTime() - startOfDay(now).getTime()) / 86_400_000,
	);
	const time = clockText(date);
	const word = (text) => (lower ? text.toLowerCase() : text);
	if (days === 0) return `${word("Today")} ${time}`;
	if (days === 1) return `${word("Tomorrow")} ${time}`;
	if (days === -1) return `${word("Yesterday")} ${time}`;
	if (days > 1 && days < 7)
		return `${WEEK_DAYS.find((day) => day.value === date.getDay())?.long} ${time}`;
	const year =
		date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()}, `;
	return `${MONTHS[date.getMonth()]} ${date.getDate()}, ${year}${time}`;
}

/** The "Next" line of a card. */
export function nextText(task, now = new Date()) {
	if (!task.enabled) return "Paused";
	if (task.onDemand) return "Runs when someone asks";
	const when = friendlyTime(task.next, now);
	return when ? `Next: ${when}` : "Next run not scheduled yet";
}

/** What a run's status is called. */
const STATUS_WORDS = {
	running: "Running now",
	completed: "Completed",
	failed: "Failed",
	skipped: "Skipped",
	waiting: "Waiting for your computer",
};

/** Dot colour for a run: matches the Library's t-dot states. */
export function runTone(status) {
	return (
		{
			running: "running",
			completed: "done",
			failed: "failed",
			waiting: "waiting",
		}[status] ?? ""
	);
}

/** The last run of a card in words: "Ran today 9:00 AM", "Failed: reason". */
export function lastRunText(run, now = new Date()) {
	if (!run) return "Has not run yet";
	const reason = String(run.reason ?? "").trim();
	if (run.status === "running") return "Running now";
	if (run.status === "completed") {
		const when = friendlyTime(run.finishedAt ?? run.startedAt, now, {
			lower: true,
		});
		return when ? `Ran ${when}` : "Ran";
	}
	if (run.status === "failed") return reason ? `Failed: ${reason}` : "Failed";
	if (run.status === "skipped")
		return reason ? `Skipped: ${reason}` : "Skipped";
	if (run.status === "waiting") return "Waiting for your computer";
	return "Has not run yet";
}

/** How a run started, in words; a plain scheduled run says nothing. */
export const RUN_KIND_WORDS = {
	"catch-up": "Caught up after a missed time",
	manual: "Started by you",
	retry: "Tried again after it could not start",
	webhook: "Started by its link",
	slack: "Asked for in Slack",
};

/** A cost in millionths of a dollar, as money; "" when unknown. */
export function costText(micros) {
	if (typeof micros !== "number" || !Number.isFinite(micros) || micros < 0)
		return "";
	const dollars = micros / 1_000_000;
	if (dollars > 0 && dollars < 0.01) return "under $0.01";
	return `$${dollars.toFixed(2)}`;
}

/** When the person is told about a run, in the form's words. */
export const NOTIFY_WORDS = [
	{ id: "failures", label: "Only when a run fails" },
	{ id: "changes", label: "When its answer changes" },
	{ id: "always", label: "After every run" },
	{ id: "never", label: "Never" },
];

/** What else, besides its schedule, starts a cloud task. "schedule" is no
 * link; the others are its link's filter. */
export const WEBHOOK_FILTERS = [
	{ id: "schedule", label: "Nothing else, only on schedule" },
	{
		id: "gitlab-merge-request-opened",
		label: "A merge request is opened in GitLab",
	},
	{ id: "any", label: "Another tool asks it to (advanced)" },
];

/** One line of a card's recent runs. */
export function runLine(run, now = new Date()) {
	const kind = RUN_KIND_WORDS[run.kind] ?? "";
	const reason = String(run.reason ?? "").trim();
	const status = STATUS_WORDS[run.status] ?? "Unknown";
	const cost = costText(run.costMicros);
	return {
		when: friendlyTime(run.startedAt, now),
		status:
			reason && run.status !== "completed" ? `${status}: ${reason}` : status,
		kind: [kind, cost].filter(Boolean).join(" · "),
		tone: runTone(run.status),
		sessionId: run.sessionId,
	};
}

export const PERMISSION_WORDS = {
	"read-only": {
		badge: "Read-only",
		title:
			"Can look at the project and report back, but cannot change files or run risky commands.",
	},
	trusted: {
		badge: "Trusted",
		title: "Can edit files and run commands with nobody there to approve them.",
	},
};

export const PLACE_WORDS = {
	computer: "This computer",
	cloud: "Cloud",
};

/* ---------- latest result ---------- */

export const NO_ANSWER = "No answer to show.";
export const NO_CLOUD_ANSWER =
	"No answer was kept for this run. Its progress and output show what it did.";
export const STILL_RUNNING =
	"Still running. The answer appears here when it finishes.";
export const CUT_NOTE = "Showing the first part of the answer.";

/** What the card's details say about the latest run's answer, or null when
 * there is nothing to say (never ran; waiting, skipped or failed without an
 * answer, since the status line already says why). */
export function resultView(task) {
	const last = task.last ?? task.runs?.[0];
	if (!last) return null;
	const text = String(last.result ?? "").trim();
	const canOpenChat = Boolean(last.sessionId) && task.place !== "cloud";
	const sessionId = canOpenChat ? last.sessionId : undefined;
	if (text)
		return { text, cut: text.endsWith("…"), sessionId, message: undefined };
	if (last.status === "running")
		return { text: "", cut: false, sessionId, message: STILL_RUNNING };
	if (last.status === "completed")
		return {
			text: "",
			cut: false,
			sessionId,
			message: last.cloudTaskId ? NO_CLOUD_ANSWER : NO_ANSWER,
		};
	return null;
}

/** Runs to list under "Earlier runs": all but the latest one. */
export function earlierRuns(task) {
	const runs = task.runs ?? [];
	const last = task.last ?? runs[0];
	return runs.filter((run, index) =>
		last?.id ? run.id !== last.id : index > 0,
	);
}

export const SCHEDULING_FOLDER_SUGGESTION =
	'You don\'t have a "Scheduled tasks" folder in this project yet. Make one and every scheduled chat is filed there, in a folder inside it named like the task if you add one.';

/** Whether to offer making the "Scheduled tasks" folder for the form's
 * project. */
export function showFolderSuggestion(form, chatFolders = []) {
	if (!filesChats(form)) return false;
	return projectEntry(chatFolders, form.folder)?.hasSchedulingFolder === false;
}

/* ---------- the list ---------- */

/** Which filter a card falls under: running now, needs a look (its last run
 * failed, or the chat it uses is gone), paused, or fine. */
export function cardGroup(task) {
	const last = task.last ?? task.runs?.[0];
	if (last?.status === "running") return "running";
	// Failed, paused by itself, or unable to run: the person has to act.
	if (
		last?.status === "failed" ||
		chatLine(task)?.warn ||
		task.notice ||
		task.pausedReason
	)
		return "attention";
	if (!task.enabled) return "paused";
	return "fine";
}

export const LIST_FILTERS = [
	{ id: "all", label: "All" },
	{ id: "running", label: "Running" },
	{ id: "attention", label: "Needs a look" },
	{ id: "paused", label: "Paused" },
];

/** How many tasks each filter shows. */
export function filterCounts(tasks = []) {
	const counts = { all: tasks.length, running: 0, attention: 0, paused: 0 };
	for (const task of tasks) {
		const group = cardGroup(task);
		if (group in counts) counts[group]++;
	}
	return counts;
}

/** The tasks a filter shows; a filter with none left shows all. */
export function filterTasks(tasks = [], filter = "all") {
	if (filter === "all") return tasks;
	const shown = tasks.filter((task) => cardGroup(task) === filter);
	return shown.length ? shown : tasks;
}

/** The last few runs as dot tones, oldest first, for the card's strip. */
export function runStrip(task, count = 10) {
	return (task.runs ?? [])
		.slice(0, count)
		.reverse()
		.map((run) => ({ tone: runTone(run.status), status: run.status }));
}
