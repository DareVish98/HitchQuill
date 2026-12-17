// Fixture for preview/scheduled.html: the Library's Scheduled tab, with a
// small stand-in for the host (src/scheduledService.ts) so every button does
// what it does in the app: save, run now, stop, pause and resume, delete, a
// new link, copy and paste a template. Open with ?empty=1 for no tasks.
const tp = window.hitchquillPreview;
const params = new URLSearchParams(location.search);
const minute = 60_000;
const at = (minutesFromNow) =>
	new Date(Date.now() + minutesFromNow * minute).toISOString();
let nextId = 1;
const id = (prefix) => `${prefix}-${nextId++}`;

const run = (status, minutesAgo, extra = {}) => ({
	id: id("run"),
	status,
	kind: "scheduled",
	startedAt: at(-minutesAgo),
	...(status === "running" ? {} : { finishedAt: at(-minutesAgo + 4) }),
	...extra,
});

const answer =
	"Reviewed 6 MRs posted in #beacon-reviews. Two need changes: !412 logs the API token in plain text on retry, and !418 drops the migration test without replacing it. !405, !409, !410 and !415 look good to merge. Full notes, with line references, are in findings.md and on a review page.";

const tasks = params.has("empty")
	? []
	: [
			{
				id: "t-sweep",
				name: "Beacon MR review sweep",
				prompt: "Review the merge requests posted in #beacon-reviews today.",
				place: "cloud",
				permissions: "read-only",
				enabled: true,
				when: "Every weekday at 9:00 AM",
				next: at(600),
				folder: "https://gitlab.example.com/beacon/beacon",
				folderName: "beacon",
				chatMode: "new",
				schedule: {
					kind: "weekdays",
					time: "09:00",
					timezone: "Europe/London",
				},
				webhook: true,
				webhookFilter: "gitlab-merge-request-opened",
				spendCapUsd: 3,
				costMicros30d: 3_120_000,
				notify: "changes",
				runs: [
					run("completed", 60, {
						kind: "webhook",
						cloudTaskId: "ct-1",
						result: answer,
						outputFiles: 1,
						artifactUrls: ["https://claude.ai/artifact/preview"],
						costMicros: 420_000,
					}),
					run("completed", 1500, { cloudTaskId: "ct-0", costMicros: 310_000 }),
					run("failed", 3000, {
						kind: "retry",
						cloudTaskId: "ct-f",
						reason: "The pod could not start.",
					}),
					run("completed", 4400, { kind: "manual", cloudTaskId: "ct-m" }),
				],
			},
			{
				id: "t-flaky",
				name: "Fix flaky tests",
				prompt: "Find and fix flaky tests.",
				place: "cloud",
				permissions: "trusted",
				enabled: true,
				when: "Every Monday at 7:00 AM",
				next: at(5000),
				folder: "/work/hitchquill",
				folderName: "hitchquill",
				chatMode: "existing",
				chatId: "c-health",
				chatTitle: "Test health",
				schedule: {
					kind: "weekly",
					days: [1],
					time: "07:00",
					timezone: "Europe/London",
				},
				runs: [run("running", 12, { cloudTaskId: "ct-2" })],
			},
			{
				id: "t-spend",
				name: "Weekly spend report",
				prompt: "Summarise this week's spend.",
				place: "computer",
				permissions: "read-only",
				enabled: true,
				when: "Every Friday at 4:00 PM",
				next: at(9000),
				folder: "/work/spend",
				folderName: "spend",
				chatMode: "new",
				schedule: {
					kind: "weekly",
					days: [5],
					time: "16:00",
					timezone: "Europe/London",
				},
				notice:
					"Not running: its project, spend, is not open in HitchQuill. Tasks on this computer run only in a window with their project open.",
				runs: [run("completed", 11000, { sessionId: "s-1" })],
			},
			{
				id: "t-standup",
				name: "Standup notes",
				prompt: "Write standup notes from yesterday's commits.",
				place: "computer",
				permissions: "read-only",
				enabled: false,
				when: "Every 30 minutes, 9:00 AM to 6:00 PM on weekdays",
				folder: "/work/hitchquill",
				folderName: "hitchquill",
				chatMode: "existing",
				schedule: {
					kind: "interval",
					everyMinutes: 30,
					anchor: at(-9999),
					timezone: "Europe/London",
					window: { from: "09:00", to: "18:00", weekdays: true },
				},
				pausedReason:
					"Paused after 3 failed runs in a row. Fix what went wrong, then resume it.",
				runs: [
					run("failed", 40, { reason: "The agent is not running." }),
					run("failed", 70, {
						kind: "retry",
						reason: "The agent is not running.",
					}),
					run("failed", 100, { reason: "The agent is not running." }),
				],
			},
			{
				id: "t-inbox",
				name: "Inbox triage",
				prompt: "Triage new support emails.",
				place: "computer",
				permissions: "read-only",
				enabled: true,
				when: "Every day at 8:00 AM",
				next: at(700),
				folder: "",
				folderName: "No project",
				chatMode: "new",
				schedule: { kind: "daily", time: "08:00", timezone: "Europe/London" },
				retryAt: at(4),
				runs: [run("failed", 1, { reason: "The agent is still starting." })],
			},
		];

const base = {
	folders: [
		{ path: "/work/beacon", name: "beacon" },
		{ path: "/work/hitchquill", name: "hitchquill" },
	],
	canCloud: true,
	timezone: "Europe/London",
	sandboxAvailable: true,
	models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
	modelEfforts: {
		"claude-opus-5-5": ["low", "medium", "high", "xhigh", "max"],
		"claude-sonnet-5-5": ["none", "low", "medium", "high"],
	},
	chats: [{ id: "c-health", title: "Test health" }],
	chatFolders: [
		{
			project: "/work/beacon",
			hasSchedulingFolder: true,
			folders: [
				{ id: "f-root", label: "Scheduled tasks" },
				{ id: "f-rev", label: "Scheduled tasks / Reviews" },
			],
		},
		{ project: "/work/hitchquill", hasSchedulingFolder: false, folders: [] },
	],
};

let clipboard = "";
let error;
let template;

function send() {
	const data = {
		...base,
		tasks: structuredClone(tasks),
		...(error ? { error } : {}),
		...(template ? { template } : {}),
	};
	template = undefined;
	tp.emit({ type: "data", section: "scheduled", data });
}

const find = (taskId) => tasks.find((task) => task.id === taskId);
const describe = (schedule) => {
	if (schedule.kind === "interval")
		return `Every ${schedule.everyMinutes} minutes`;
	if (schedule.kind === "daily") return `Every day at ${schedule.time}`;
	if (schedule.kind === "weekdays") return `Every weekday at ${schedule.time}`;
	if (schedule.kind === "monthly")
		return `Monthly on day ${schedule.day} at ${schedule.time}`;
	return `Every week at ${schedule.time}`;
};

/** What the host does for each action, after a short wait like a real one. */
function handle(message) {
	const task = message.id ? find(message.id) : undefined;
	error = undefined;
	switch (message.action) {
		case "scheduledSave": {
			const form = message.form;
			const saved = form.id ? find(form.id) : undefined;
			const fields = {
				name: form.name,
				prompt: form.prompt,
				place: form.place,
				permissions: form.permissions,
				schedule: form.schedule,
				when: describe(form.schedule),
				next: at(60),
				folder: form.folder,
				folderName: form.folder ? form.folder.split("/").pop() : "No project",
				chatMode: form.chatMode,
				...(form.chatId ? { chatId: form.chatId } : {}),
				...(form.model ? { model: form.model } : {}),
				...(form.effort ? { effort: form.effort } : {}),
				...(form.notify ? { notify: form.notify } : {}),
				...(form.spendCapUsd ? { spendCapUsd: form.spendCapUsd } : {}),
				...(form.webhook
					? { webhook: true, webhookFilter: form.webhookFilter }
					: {}),
			};
			if (saved) Object.assign(saved, fields);
			else {
				const made = { id: id("t"), enabled: true, runs: [], ...fields };
				tasks.unshift(made);
				if (form.runAfterSave)
					made.runs.unshift(run("running", 0, { kind: "manual" }));
				if (form.webhook)
					clipboard = "https://hitchquill.example.com/v1/hooks/scheduled/…";
			}
			break;
		}
		case "scheduledRunNow":
			task?.runs.unshift(run("running", 0, { kind: "manual" }));
			break;
		case "scheduledStop": {
			const going = task?.runs.find((entry) => entry.status === "running");
			if (going)
				Object.assign(going, {
					status: "failed",
					reason: "Stopped.",
					finishedAt: at(0),
				});
			break;
		}
		case "scheduledSetEnabled":
			if (task) {
				task.enabled = message.enabled;
				if (message.enabled) delete task.pausedReason;
			}
			break;
		case "scheduledDelete":
			tasks.splice(tasks.indexOf(task), 1);
			break;
		case "scheduledCopyTemplate":
			clipboard = JSON.stringify({
				kind: "hitchquill-scheduled-task",
				version: 1,
				name: task.name,
				prompt: task.prompt,
				schedule: task.schedule,
				permissions: task.permissions,
				place: task.place,
			});
			tp.emit({
				type: "notice",
				text: `"${task.name}" is copied as a template.`,
			});
			break;
		case "scheduledPasteTemplate":
			try {
				const pasted = JSON.parse(clipboard);
				template = { ...pasted, permissions: "read-only" };
			} catch {
				error =
					"The clipboard has no scheduled task template. Copy one from a task's menu first.";
			}
			break;
		case "scheduledNewWebhook":
			tp.emit({
				type: "notice",
				text: "A new link is copied. The old one stops working.",
			});
			break;
		default:
			return false;
	}
	return true;
}

window.addEventListener("hitchquill-preview-post", (event) => {
	const message = event.detail;
	if (message.type !== "action") return;
	setTimeout(() => {
		const known = handle(message);
		if (known) send();
		if (message.opId) tp.emit({ type: "actionDone", opId: message.opId });
	}, 400);
});

tp.emit({ type: "edition", edition: "developer" });
tp.emit({ type: "signedIn", value: true });
tp.emit({ type: "tab", tab: "scheduled" });
send();
// For checks from the console: what the page sent and the fake clipboard.
window.scheduledPreview = { tasks, clipboard: () => clipboard };
