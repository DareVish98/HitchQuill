// Made-up data for the Scheduled screen's requests (src/host/scheduled.ts
// answers them in the app): the shell preview's three tasks on this computer,
// one cloud task with a run to open, and every action, kept in memory.
import {
	describeSchedule,
	nextRun,
} from "../../../../packages/core/src/schedule.ts";
import { ago, emit, wait } from "./bus.js";

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const FOLDERS = [
	{ path: "/Users/you/projects/storefront", name: "storefront" },
	{ path: "/Users/you/projects/handbook", name: "handbook" },
];
const CHATS = [
	{ id: "chat-weekly", title: "Weekly metrics digest" },
	{ id: "chat-pacing", title: "Budget pacing notes" },
];
const PROJECT_CHATS = {
	"/Users/you/projects/storefront": [
		{ id: "chat-store-1", title: "Checkout copy review" },
		{ id: "chat-store-2", title: "Release notes draft" },
	],
	"/Users/you/projects/handbook": [
		{ id: "chat-hand-1", title: "Broken links sweep" },
	],
};
const SIGNINS = {
	connections: [
		{
			id: "si-slack",
			name: "Team Slack",
			host: "slack.com",
			status: "active",
			kind: "slack",
		},
		{
			id: "si-warehouse",
			name: "Analytics warehouse",
			host: "warehouse.example.invalid",
			status: "needs_sign_in",
		},
	],
	consent:
		"I allow this task to use these sign-ins when it runs, with nobody there to approve each use.",
};

let runCount = 0;
function run(taskId, minutesAgo, status, extra = {}) {
	runCount += 1;
	return {
		id: `run-${runCount}`,
		taskId,
		slot: ago(minutesAgo),
		startedAt: ago(minutesAgo),
		...(status === "running" ? {} : { finishedAt: ago(minutesAgo - 3) }),
		kind: "scheduled",
		status,
		...extra,
	};
}

function task(id, name, schedule, extra = {}) {
	return {
		id,
		name,
		prompt: `${name}.`,
		folder: "",
		place: "computer",
		schedule: { ...schedule, timezone: zone },
		enabled: true,
		permissions: "read-only",
		chatMode: "new",
		runs: [],
		...extra,
	};
}

const tasks = [
	task(
		"t-digest",
		"Weekly metrics digest",
		{ kind: "weekly", days: [1], time: "09:00" },
		{
			prompt:
				"Every Monday, sum up last week's metrics: what went up, what went down, and anything that needs a look.",
			runs: [
				run("t-digest", 60 * 26, "completed", {
					sessionId: "chat-weekly",
					costMicros: 412_000,
					result:
						"Last week in short:\n\n• Visits up 6% on the week before, mostly from the new help pages.\n• Sign-ups flat at 1,240.\n• Checkout errors fell from 31 to 9 after Thursday's fix.\n\nNeeds a look: the pricing page's bounce rate rose to 58%.",
				}),
				run("t-digest", 60 * 24 * 8, "completed", {
					sessionId: "chat-weekly",
					costMicros: 388_000,
				}),
				run("t-digest", 60 * 24 * 15, "failed", {
					reason: "The chat stopped before it finished.",
					kind: "catch-up",
				}),
			],
			costMicros30d: 1_210_000,
		},
	),
	task(
		"t-links",
		"Check the help center for broken links",
		{ kind: "daily", time: "07:00" },
		{
			runs: [
				run("t-links", 60 * 5, "completed", { sessionId: "chat-links-5" }),
				run("t-links", 60 * 29, "completed", { sessionId: "chat-links-4" }),
			],
		},
	),
	task(
		"t-budget",
		"Budget pacing check",
		{ kind: "weekdays", time: "16:00" },
		{
			enabled: false,
			pausedReason: "Paused after the last run failed.",
			runs: [
				run("t-budget", 60 * 22, "failed", {
					reason: "The analytics connector needs signing in again.",
				}),
			],
		},
	),
	task(
		"t-deps",
		"Nightly dependency review",
		{ kind: "daily", time: "02:00" },
		{
			place: "cloud",
			prompt:
				"Look at the merge requests that changed lockfiles since yesterday and say which can be approved.",
			permissions: "trusted",
			webhook: true,
			webhookFilter: "gitlab-merge-request-opened",
			spendCapUsd: 50,
			access: {
				secrets: ["REGISTRY_TOKEN"],
				connections: [{ id: "si-slack", default: true }],
			},
			runs: [
				run("t-deps", 18, "running", { cloudTaskId: "ct-nightly" }),
				run("t-deps", 60 * 24 + 18, "completed", {
					cloudTaskId: "ct-earlier",
					mergeRequestUrl: "https://example.invalid/mr/41",
					outputFiles: 2,
					artifactUrls: ["https://example.invalid/page/deps"],
					result: "Two lockfile changes can be approved; one needs a review.",
				}),
			],
		},
	),
	// A cloud task whose sign-in expired: its runs never started, and it
	// paused itself after three of them.
	task(
		"t-review",
		"Merge request review sweep",
		{ kind: "weekdays", time: "09:00" },
		{
			place: "cloud",
			enabled: false,
			pausedReason: "Paused after 3 failed runs in a row",
			runs: [30, 60, 90].map((minutes) =>
				run("t-review", minutes, "failed", {
					reason:
						'The sign-in "Analytics warehouse" needs to be done again in HitchQuill (Library, Sign-ins for cloud tasks): the warehouse no longer accepts this sign-in (it expired or was revoked). Sign in again.',
				}),
			),
		},
	),
];

/** The screen's view of a task, as the host sends it. */
function view(item) {
	const runs = [...item.runs].sort((a, b) =>
		b.startedAt.localeCompare(a.startedAt),
	);
	const project = FOLDERS.find((folder) => folder.path === item.folder);
	return {
		...item,
		folderName: project?.name ?? "No project",
		when: describeSchedule(item.schedule),
		...(item.enabled
			? { next: nextRun(item.schedule, new Date()).toISOString() }
			: {}),
		...(runs[0] ? { last: runs[0] } : {}),
		runs: runs.slice(0, 10),
		...(item.chatId
			? {
					chatTitle:
						[...CHATS, ...Object.values(PROJECT_CHATS).flat()].find(
							(chat) => chat.id === item.chatId,
						)?.title ?? "A chat that is gone",
				}
			: {}),
		...(item.place === "cloud" && item.runs[0]?.status === "running"
			? { cloudNote: "Running in the cloud: waiting for your approval." }
			: {}),
	};
}

let template;
let lastError;
let draftFiles;

function changed() {
	emit({ topic: "scheduled" });
}

const find = (id) => {
	const found = tasks.find((item) => item.id === id);
	if (!found) throw new Error("That task no longer exists.");
	return found;
};

/** A run that ends a few seconds after it starts, as a chat would. */
async function start(item, kind = "manual") {
	if (item.runs.some((entry) => entry.status === "running"))
		throw new Error("It is already running.");
	const started = run(item.id, 0, "running", {
		kind,
		...(item.place === "cloud"
			? { cloudTaskId: "ct-nightly" }
			: { sessionId: `chat-${item.id}-${runCount + 1}` }),
	});
	item.runs.unshift(started);
	changed();
	if (item.place === "cloud") return;
	await wait(4_000);
	if (started.status !== "running") return;
	started.status = "completed";
	started.finishedAt = new Date().toISOString();
	started.result = `Done: ${item.name}. Nothing needs you this time.`;
	changed();
	if (item.notify === "always" || item.notify === "results")
		emit({
			topic: "scheduled.note",
			message: `"${item.name}" finished.`,
			taskId: item.id,
			sessionId: started.sessionId,
		});
}

let cloudModel = "opus";
let cloudApproval = true;
let cloudLive = true;

const CLOUD_MODELS = [
	{ id: "opus", label: "Opus" },
	{ id: "sonnet", label: "Sonnet" },
	{ id: "haiku", label: "Haiku" },
];

function cloudRow(id) {
	if (id !== "ct-nightly" && id !== "ct-earlier") return null;
	const earlier = id === "ct-earlier";
	const live = !earlier && cloudLive;
	return {
		id,
		title: "Nightly dependency review",
		status: live ? "running" : "completed",
		label: live ? (cloudApproval ? "Needs you" : "Running") : "Done",
		state: live ? "running" : "done",
		live,
		branch: earlier ? "hitchquill/52c0e1aa" : "hitchquill/941a517f",
		branchUrl: "https://example.invalid/branch",
		mergeRequestUrl: "https://example.invalid/mr",
		mergeTarget: "main",
		createdAt: ago(earlier ? 60 * 24 + 18 : 18),
		updatedAt: ago(earlier ? 60 * 24 + 2 : 1),
		spend: "$4.20 of $50",
		model: cloudModel,
		cancelling: false,
		terminal: live,
		...(live && cloudApproval
			? {
					approval: {
						requestId: "ap-1",
						summary: "npm audit fix --dry-run",
						always: "npm audit fix",
					},
				}
			: {}),
		...(earlier ? { results: { files: 2 } } : {}),
		activity: [{ at: ago(1), text: "Waiting for approval" }],
		subAgents: { started: 1, running: live ? 1 : 0, waiting: 0 },
	};
}

const CLOUD_LOG = [
	"∴ checking which merge requests changed lockfiles since yesterday",
	"Three merge requests need action: two can be approved, one needs a review. Pulling their details.",
	"▶ writeFile /tmp/sweep/list.json",
	"◀ done in 0.1s",
	"▶ $ git log --since=yesterday --name-only",
	"package-lock.json",
	"package.json",
	"◀ done in 2.1s",
	"∴ the bot's status note mentions the approve command, so it looks like a pending approval",
	"The bot's own note is showing up as a stale approval on every merge request. Checking one to confirm it's a false positive.",
	"▶ readFile notes/4387.json",
	"◀ done in 0.2s",
	"▶ $ git -C /workspace worktree list",
	"/workspace  3f2a91c [main]",
	"◀ done in 0.3s",
	"No virtualenv in this checkout and the note is a false positive. Starting the review of the third merge request in a sub-agent.",
	"▷ sub-agent: Review merge request 4476",
	"↳ read 9 files, ran 3 commands",
	"? asked for approval: npm audit fix --dry-run",
].map((text, index) => ({
	seq: index + 1,
	at: ago(18 - Math.min(17, index)),
	text: `${text}\n`,
}));
const POD_LOG = [
	"pod scheduled on worker-pool-b",
	"pulling image hitchquill-worker:1.0.5",
	"container started",
	"spawned child process for sub-agent",
	"approval requested, run paused",
].map((text, index) => ({
	seq: index + 1,
	at: ago(18 - index),
	text: `${text}\n`,
}));

export const scheduledHandlers = {
	"scheduled.snapshot": () => {
		const error = lastError;
		lastError = undefined;
		const pasted = template;
		template = undefined;
		return {
			tasks: tasks.map(view),
			...(pasted ? { template: pasted } : {}),
			signins: SIGNINS,
			canCloud: true,
			...(draftFiles ? { draftFiles } : {}),
			timezone: zone,
			sandboxAvailable: true,
			folders: FOLDERS,
			chats: CHATS,
			chatFolders: FOLDERS.map((folder) => ({
				project: folder.path,
				hasSchedulingFolder: folder.name === "storefront",
				folders:
					folder.name === "storefront"
						? [{ id: "f-sched", label: "Scheduled tasks" }]
						: [],
			})),
			models: [],
			modelEfforts: {},
			...(error ? { error } : {}),
		};
	},
	"scheduled.chats": ({ folder }) =>
		folder ? (PROJECT_CHATS[folder] ?? []) : CHATS,
	"scheduled.save": async ({ form, allowChanges, allowPosting }) => {
		if (!form?.name?.trim()) return { error: "Give the task a name." };
		const before = form.id
			? tasks.find((item) => item.id === form.id)
			: undefined;
		if (
			form.permissions === "trusted" &&
			before?.permissions !== "trusted" &&
			!allowChanges
		)
			return { ask: "changes" };
		if (form.postMessages && !before?.postMessages && !allowPosting)
			return { ask: "posting" };
		const fields = {
			name: form.name,
			prompt: form.prompt,
			folder: form.folder ?? "",
			place: form.place,
			schedule: form.schedule,
			permissions: form.permissions,
			postMessages: form.postMessages === true,
			chatMode: form.chatMode ?? "new",
			chatId: form.chatId,
			model: form.model,
			effort: form.effort,
			notify: form.notify,
			spendCapUsd: form.spendCapUsd,
			webhook: form.webhook === true,
			webhookFilter: form.webhookFilter,
			...(form.filingFolderId ? { filingFolderId: form.filingFolderId } : {}),
		};
		let saved = before;
		if (saved) Object.assign(saved, fields);
		else {
			saved = task(
				`t-${Date.now().toString(36)}`,
				form.name,
				form.schedule,
				fields,
			);
			tasks.push(saved);
		}
		if (form.access) {
			const removed = form.access.removeSecrets ?? [];
			const kept = (saved.access?.secrets ?? []).filter(
				(name) => !removed.includes(name),
			);
			saved.access = {
				secrets: [
					...new Set([...kept, ...Object.keys(form.access.secrets ?? {})]),
				],
				connections: form.access.connections ?? saved.access?.connections ?? [],
			};
		}
		if (form.files === "chosen") {
			saved.hasFiles = true;
			saved.filesText = draftFiles?.text;
			draftFiles = undefined;
		}
		changed();
		if (form.webhook && !before?.webhook)
			emit({
				topic: "scheduled.link",
				url: `https://example.invalid/hooks/${saved.id}`,
				message: `The private link for "${saved.name}" is copied. Give it to the tool that should start the task (a Slack workflow, a script). It is shown only now; keep it private, like a password.`,
			});
		if (form.runAfterSave) void start(saved);
		return { id: saved.id };
	},
	"scheduled.runNow": ({ id }) => {
		void start(find(id));
		return { ok: true };
	},
	"scheduled.setEnabled": ({ id, enabled }) => {
		const item = find(id);
		item.enabled = enabled === true;
		if (item.enabled) delete item.pausedReason;
		changed();
		return { ok: true };
	},
	"scheduled.stop": ({ id }) => {
		const item = find(id);
		const going = item.runs.find((entry) => entry.status === "running");
		if (!going) throw new Error("Nothing of it is running.");
		going.status = "failed";
		going.reason = "Stopped.";
		going.finishedAt = new Date().toISOString();
		if (item.place === "cloud") cloudLive = false;
		changed();
		return { ok: true };
	},
	"scheduled.remove": ({ id }) => {
		tasks.splice(tasks.indexOf(find(id)), 1);
		changed();
		return { ok: true };
	},
	"scheduled.copyTemplate": ({ id }) => {
		const item = find(id);
		return {
			name: item.name,
			text: JSON.stringify(
				{
					kind: "hitchquill-scheduled-task",
					version: 1,
					name: item.name,
					prompt: item.prompt,
					schedule: item.schedule,
					permissions: item.permissions,
					place: item.place,
				},
				null,
				2,
			),
		};
	},
	"scheduled.pasteTemplate": async ({ text }) => {
		// The app's host reads its own clipboard; the preview, the page's.
		const pasted =
			text ?? (await navigator.clipboard.readText().catch(() => ""));
		try {
			const raw = JSON.parse(String(pasted).trim());
			if (raw?.kind !== "hitchquill-scheduled-task") throw new Error();
			template = {
				name: raw.name,
				prompt: raw.prompt,
				schedule: raw.schedule,
				permissions: "read-only",
				place: raw.place === "cloud" ? "cloud" : "computer",
			};
		} catch {
			lastError =
				"The clipboard has no scheduled task template. Copy one from a task first.";
		}
		changed();
		return { ok: Boolean(template) };
	},
	"scheduled.newWebhook": ({ id }) => {
		const item = find(id);
		const url = `https://example.invalid/hooks/${id}-${Date.now().toString(36)}`;
		emit({
			topic: "scheduled.link",
			url,
			message: `The link for "${item.name}" is copied. In GitLab, open the project's Settings → Webhooks, paste it, and tick Merge request events. It is shown only now; keep it private.`,
		});
		changed();
		return { url };
	},
	"scheduled.chooseFiles": ({ key }) => {
		draftFiles = { key, text: "2 files: brief.md, numbers.csv (14 KB)" };
		changed();
		return { ok: true };
	},
	"scheduled.clearFiles": () => {
		if (draftFiles) {
			draftFiles = undefined;
			changed();
		}
		return { ok: true };
	},
	"scheduled.createFolder": () => {
		changed();
		return { ok: true };
	},
	"scheduled.openFiles": () => ({ ok: true }),
	"scheduled.openLink": ({ url }) => {
		if (!/^https:\/\//.test(String(url)))
			throw new Error("Only https links open");
		return { ok: true };
	},
	"scheduled.cloudTask": ({ id }) => ({
		task: cloudRow(id),
		models: CLOUD_MODELS,
	}),
	"scheduled.cloudLog": ({ stream, after, q }) => {
		const chunks = stream === "pod" ? POD_LOG : CLOUD_LOG;
		if (q) {
			const needle = String(q).toLowerCase();
			return {
				type: "logMatches",
				matches: chunks
					.filter((chunk) => chunk.text.toLowerCase().includes(needle))
					.map((chunk) => ({
						seq: chunk.seq,
						at: chunk.at,
						line: chunk.text.trim(),
					})),
				truncated: false,
			};
		}
		const from = Number(after ?? 0);
		return {
			type: "logPage",
			chunks: chunks.filter((chunk) => chunk.seq > from),
			next: chunks.length,
			first: 1,
			truncated: false,
		};
	},
	"scheduled.cloudAct": ({ action: kind, modelId }) => {
		if (kind === "model" && CLOUD_MODELS.some((model) => model.id === modelId))
			cloudModel = modelId;
		if (kind === "approve" || kind === "deny" || kind === "always")
			cloudApproval = false;
		if (kind === "cancel") {
			cloudLive = false;
			const going = tasks
				.find((item) => item.id === "t-deps")
				?.runs.find((entry) => entry.status === "running");
			if (going) {
				going.status = "failed";
				going.reason = "Cancelled.";
				going.finishedAt = new Date().toISOString();
			}
			changed();
		}
		if (kind === "copyBranch") return { text: "hitchquill/941a517f" };
		return {};
	},
};
