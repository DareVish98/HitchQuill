// Made-up orchestrations for the Orchestrations screen: one running with a
// step asking a question, one finished with a step that stopped partial, one
// waiting on an approval with a step gone quiet, and one still planning. The
// requests change them the way the daemon would, and say so on the
// "orchestrations" topic. `?view=developer` in the address shows the
// developer view (models, worktrees).
import { ago, emit, wait } from "./bus.js";
import { chats } from "./chat.js";

const developer =
	typeof location !== "undefined" &&
	new URLSearchParams(location.search).get("view") === "developer";
const HOME = "/Users/you";

const MODELS = [
	{ id: "claude-haiku-4-5", displayName: "Haiku 4.5" },
	{ id: "claude-sonnet-4-5", displayName: "Sonnet 4.5" },
];

function steer(minutes, from, text) {
	return {
		at: minutes ? ago(minutes) : new Date().toISOString(),
		from,
		text,
	};
}

function step(fields) {
	return {
		status: "idle",
		held: false,
		after: [],
		steers: [],
		preview: "",
		report: "",
		updatedAt: ago(5),
		...fields,
	};
}

const launch = {
	id: "f-launch",
	folder: HOME,
	folderName: "Personal",
	title: "Launch readiness review",
	objective:
		"Check the launch list, the onboarding copy and the sign-off note.",
	parentSessionId: "o-launch",
	parentStatus: "running",
	parentModel: "claude-sonnet-4-5",
	childModels: { mode: "parent-picks" },
	startedAt: ago(42),
	budgetUsd: 5,
	plannedSteps: [
		{ title: "Check the launch list" },
		{ title: "Rewrite the onboarding copy", after: ["Check the launch list"] },
		{
			title: "Draft the sign-off note",
			after: ["Rewrite the onboarding copy"],
		},
		{ title: "Share it with the team", after: ["Draft the sign-off note"] },
	],
	cost: {
		total: { spentUsd: 1.42 },
		parent: { spentUsd: 0.31, calls: 9 },
		checkIns: 6,
		children: [
			{
				id: "c-list",
				title: "Check the launch list",
				cost: { spentUsd: 0.58 },
			},
			{
				id: "c-copy",
				title: "Rewrite the onboarding copy",
				cost: { spentUsd: 0.53 },
			},
		],
	},
	parentPreview: "Watching the steps.",
	parentReport: "",
	mergeRequests: [],
	children: [
		step({
			id: "c-list",
			title: "Check the launch list",
			status: "completed",
			model: "claude-haiku-4-5",
			updatedAt: ago(31),
			runStartedAt: ago(41),
			runEndedAt: ago(31),
			worktreePath: "/Users/you/HitchQuill/launch/check-the-launch-list",
			report:
				"**Outcome**\n\nThe launch list is complete apart from two items.\n\n**Still to do**\n\n1. The pricing page has no FAQ yet\n2. Support has not seen the new plan names\n\n**Checked**\n\n- Release notes: ready\n- Status page: ready",
			exchange: {
				user: "Check the launch list against the release notes.",
				assistant: "The launch list is complete apart from two items.",
			},
		}),
		step({
			id: "c-copy",
			title: "Rewrite the onboarding copy",
			status: "needs_input",
			model: "claude-sonnet-4-5",
			updatedAt: ago(2),
			activity: "Rewriting the welcome email",
			after: [{ id: "c-list", title: "Check the launch list" }],
			worktreePath: "/Users/you/HitchQuill/launch/rewrite-the-onboarding-copy",
			question: {
				runId: "r-copy",
				requestId: "q-tone",
				text: "Should the welcome email keep the friendly tone of the old one, or match the shorter style of the new product pages?",
				options: ["Keep it friendly", "Match the product pages"],
			},
			ask: "Asked: Should the welcome email keep the friendly tone of the old one…",
			steers: [
				steer(12, "you", "Use the new plan names everywhere."),
				steer(
					11,
					"parent",
					"The person wants the new plan names in every email.",
				),
			],
			preview: "Rewrote the first two emails; asking about the tone.",
			exchange: {
				user: "Rewrite the onboarding emails with the new plan names.",
				assistant: "Rewrote the first two emails; asking about the tone.",
			},
		}),
		step({
			id: "c-note",
			title: "Draft the sign-off note",
			held: true,
			after: [{ id: "c-copy", title: "Rewrite the onboarding copy" }],
			brief:
				"Draft a one-page sign-off note from the launch list and the new copy.",
		}),
	],
};

const QUARTER_STEPS = [
	["c-numbers", "Pull the numbers", []],
	["c-summary", "Draft the summary", ["c-numbers"]],
	["c-slides", "Build the slides", ["c-summary"]],
	["c-figures", "Check the figures", ["c-numbers"]],
	["c-charts", "Redraw the charts", ["c-slides"]],
	["c-notes", "Write the speaker notes", ["c-slides"]],
];
const titleOf = (id) =>
	QUARTER_STEPS.find(([key]) => key === id)?.[1] ?? "a step";

const quarter = {
	id: "f-quarter",
	folder: HOME,
	folderName: "Personal",
	title: "Quarterly report pack",
	objective: "Pull the numbers, draft the summary and build the slides.",
	parentSessionId: "o-quarter",
	parentStatus: "completed",
	parentModel: "claude-sonnet-4-5",
	startedAt: ago(60 * 26),
	cost: {
		total: { spentUsd: 2.86 },
		parent: { spentUsd: 0.42, calls: 14 },
		checkIns: 11,
		children: [
			["c-numbers", 0.61],
			["c-summary", 0.44],
			["c-slides", 0.52],
			["c-figures", 0.31],
			["c-charts", 0.33],
			["c-notes", 0.23],
		].map(([id, spentUsd]) => ({ id, title: titleOf(id), cost: { spentUsd } })),
	},
	parentPreview: "Everything is in the shared folder.",
	parentReport:
		"The pack is ready: numbers, summary, slides and speaker notes. The chart of regional growth still uses last quarter's colours.",
	mergeRequests: [],
	children: QUARTER_STEPS.map(([id, title, after], index) =>
		step({
			id,
			title,
			status: "completed",
			updatedAt: ago(60 * 25 - index * 10),
			runStartedAt: ago(60 * 26 - index * 12),
			runEndedAt: ago(60 * 25 - index * 10),
			after: after.map((earlier) => ({ id: earlier, title: titleOf(earlier) })),
			report:
				id === "c-charts"
					? "Redrew four of the five charts.\n\nResult: partial — the regional growth chart still uses last quarter's colours"
					: `Finished: ${title.toLowerCase()}.\n\nResult: done`,
			result:
				id === "c-charts"
					? {
							kind: "partial",
							detail:
								"the regional growth chart still uses last quarter's colours",
						}
					: { kind: "done", detail: "" },
		}),
	),
};

const vendors = {
	id: "f-vendors",
	folder: HOME,
	folderName: "Personal",
	title: "Vendor comparison",
	objective: "Compare three vendors on price, support and contract terms.",
	parentSessionId: "o-vendors",
	parentStatus: "running",
	startedAt: ago(60 * 3),
	parentPreview: "Waiting on the contract terms.",
	mergeRequests: [],
	children: [
		step({
			id: "c-price",
			title: "Price comparison",
			status: "completed",
			runStartedAt: ago(170),
			runEndedAt: ago(150),
			report: "Vendor B is the cheapest over three years.\n\nResult: done",
			result: { kind: "done", detail: "" },
		}),
		step({
			id: "c-support",
			title: "Support quality",
			status: "running",
			activity: "Reading support reviews",
			quietMs: 9 * 60_000,
			stalled: true,
			startedAt: ago(40),
			updatedAt: ago(9),
			preview: "Reading the support reviews of each vendor.",
		}),
		step({
			id: "c-terms",
			title: "Contract terms",
			status: "waiting_approval",
			approval: {
				runId: "r-terms",
				requestId: "a-terms",
				text: "Download the three contract PDFs to the shared folder",
				reason:
					"Writing files outside the step's own folder needs your approval",
			},
			ask: "Approve: Download the three contract PDFs to the shared folder",
			preview: "Needs the contracts to compare the terms.",
		}),
		step({
			id: "c-pick",
			title: "Recommendation",
			held: true,
			after: [
				{ id: "c-price", title: "Price comparison" },
				{ id: "c-support", title: "Support quality" },
				{ id: "c-terms", title: "Contract terms" },
			],
		}),
		step({
			id: "c-share",
			title: "Share with finance",
			held: true,
			after: [{ id: "c-pick", title: "Recommendation" }],
		}),
	],
};

const offsite = {
	id: "f-offsite",
	folder: HOME,
	folderName: "Personal",
	title: "Plan the team offsite",
	objective:
		"Find three venues for twenty people in May, compare them and draft the invitation.",
	parentSessionId: "o-offsite",
	parentStatus: "running",
	startedAt: ago(1),
	parentPreview: "Reading what the person asked for.",
	mergeRequests: [],
	children: [],
};

const orchestrations = [launch, quarter, vendors, offsite];
const templates = [
	{
		name: "Monthly report",
		objective:
			"Pull last month's numbers, draft the summary and build the slides.",
		stages: [
			{ title: "Pull the numbers" },
			{ title: "Draft the summary", after: ["Pull the numbers"] },
			{ title: "Build the slides", after: ["Draft the summary"] },
		],
		savedAt: ago(60 * 24 * 3),
	},
];

function changed() {
	emit({ topic: "orchestrations" });
}

function find({ id, folder }) {
	const item = orchestrations.find(
		(entry) => entry.id === id && (!folder || entry.folder === folder),
	);
	if (!item) throw new Error("That orchestration is no longer available");
	return item;
}

function stepOf(item, sessionId) {
	const child = item.children.find((entry) => entry.id === sessionId);
	if (!child) throw new Error("That step is not part of this orchestration");
	return child;
}

function chatOf(item, sessionId) {
	if (sessionId === item.parentSessionId) {
		item.parent ??= {};
		return item.parent;
	}
	return stepOf(item, sessionId);
}

/** Something moving on by itself, a moment later. */
async function later(ms, change) {
	await wait(ms);
	change();
	changed();
}

function listItem(item) {
	return {
		id: item.id,
		folder: item.folder,
		folderName: item.folderName,
		title: item.title,
		objective: item.objective,
		status: item.parentStatus,
		steps: item.children.length,
		done: item.children.filter((child) => child.status === "completed").length,
		stopped: Boolean(item.stopped),
		startedAt: item.startedAt,
		parentSessionId: item.parentSessionId,
		children: item.children.map((child) => ({
			id: child.id,
			title: child.title,
			status: child.status,
			held: child.held,
			after: child.after.map((ref) => ref.title),
		})),
		full: item,
	};
}

function titleFrom(objective) {
	return (
		objective
			.split("\n")
			.map((line) => line.replace(/^#+\s*/, "").trim())
			.find(Boolean)
			?.slice(0, 70) || "Orchestration"
	);
}

export const orchestrationHandlers = {
	"orchestrations.list": () => ({
		business: !developer,
		items: orchestrations
			.map(listItem)
			.sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
		now: Date.now(),
	}),
	"orchestrations.models": () => (developer ? MODELS : []),
	"orchestrations.start": (fields) => {
		if (!fields.objective?.trim()) throw new Error("objective is empty");
		const title = titleFrom(fields.objective);
		const id = `f-${crypto.randomUUID().slice(0, 8)}`;
		const item = {
			id,
			folder: fields.folder ?? HOME,
			folderName: "Personal",
			title,
			objective: fields.objective.trim(),
			parentSessionId: `o-${id}`,
			parentStatus: "running",
			startedAt: new Date().toISOString(),
			...(fields.budgetUsd
				? { budgetUsd: Number(String(fields.budgetUsd).replace("$", "")) }
				: {}),
			...(fields.stages?.length ? { plannedSteps: fields.stages } : {}),
			parentPreview: "Planning the steps.",
			mergeRequests: [],
			children: [],
		};
		orchestrations.push(item);
		const names = fields.stages?.length
			? fields.stages.map((stage) => stage.title)
			: ["Gather what is needed", "Do the work", "Check it"];
		void later(1500, () => {
			item.children = names.map((stepTitle, index) =>
				step({
					id: `${id}-s${index}`,
					title: stepTitle,
					status: index === 0 ? "running" : "idle",
					held: index > 0,
					startedAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					activity: index === 0 ? "Reading the brief" : undefined,
					after:
						index > 0
							? [{ id: `${id}-s${index - 1}`, title: names[index - 1] }]
							: [],
				}),
			);
		});
		return {
			id,
			folder: item.folder,
			title,
			parentSessionId: item.parentSessionId,
		};
	},
	"orchestrations.stop": (fields) => {
		const item = find(fields);
		const saved = item.children.filter(
			(child) => child.status === "running",
		).length;
		item.stopped = {};
		changed();
		void later(1200, () => {
			item.stopped = { outcome: "cancelled", reason: "user", finished: true };
			item.parentStatus = "cancelled";
			for (const child of item.children)
				if (child.status !== "completed") {
					child.status = "cancelled";
					child.held = false;
					child.question = undefined;
					child.approval = undefined;
					child.ask = undefined;
					child.stalled = undefined;
				}
		});
		return {
			stopped: true,
			saved,
			message: saved
				? `Orchestration stopped. Saved the work of ${saved} step${saved === 1 ? "" : "s"} as commits.`
				: "Orchestration stopped.",
		};
	},
	"orchestrations.step": (fields) => {
		const item = find(fields);
		const child = stepOf(item, fields.sessionId);
		if (fields.action === "accept") {
			child.result = { kind: "done", detail: "", accepted: child.result };
		} else {
			child.status = "running";
			child.result = undefined;
			child.stalled = undefined;
			child.quietMs = 0;
			child.error = undefined;
			child.activity =
				fields.action === "nudge"
					? "Answering the nudge"
					: `Started again${fields.model ? ` on ${fields.model}` : ""}`;
			child.updatedAt = new Date().toISOString();
			child.startedAt = child.updatedAt;
			child.runStartedAt = child.updatedAt;
			if (["completed", "cancelled"].includes(item.parentStatus))
				item.parentStatus = "running";
			// The made-up run finishes a little later, and with it the
			// orchestration when nothing else is left.
			void later(6000, () => {
				if (child.status !== "running") return;
				child.status = "completed";
				child.activity = undefined;
				child.result = { kind: "done", detail: "" };
				child.updatedAt = new Date().toISOString();
				child.runEndedAt = child.updatedAt;
				const open = item.children.some((step) =>
					["running", "queued", "waiting_approval", "needs_input"].includes(
						step.status,
					),
				);
				if (!open && !item.stopped) item.parentStatus = "completed";
			});
		}
		changed();
		return { ok: true };
	},
	"orchestrations.tell": (fields) => {
		const child = stepOf(find(fields), fields.sessionId);
		child.steers = [...child.steers, steer(0, "you", fields.text.trim())];
		changed();
		void later(2500, () => {
			child.steers = [
				...child.steers,
				steer(0, "parent", `Passed on: ${fields.text.trim().slice(0, 120)}`),
			];
		});
		return { ok: true };
	},
	"orchestrations.answer": (fields) => {
		const item = find(fields);
		const chat = chatOf(item, fields.sessionId);
		if (chat.question?.requestId !== fields.requestId)
			throw new Error("That question has already been answered");
		chat.question = undefined;
		chat.ask = undefined;
		chat.status = "running";
		chat.activity = "Continuing with your answer";
		chat.updatedAt = new Date().toISOString();
		changed();
		void later(4000, () => {
			chat.status = "completed";
			chat.activity = undefined;
			chat.runEndedAt = new Date().toISOString();
			chat.report = `Went with “${fields.answer}”. The welcome email is rewritten.\n\nResult: done`;
			chat.result = { kind: "done", detail: "" };
			const next = item.children.find((entry) =>
				entry.after.some((ref) => ref.id === chat.id),
			);
			if (next) {
				next.held = false;
				next.status = "running";
				next.activity = "Reading the earlier steps' reports";
				next.updatedAt = new Date().toISOString();
				next.startedAt = next.updatedAt;
				next.runStartedAt = next.updatedAt;
			}
		});
		return { accepted: true };
	},
	"orchestrations.decide": (fields) => {
		const chat = chatOf(find(fields), fields.sessionId);
		if (chat.approval?.requestId !== fields.requestId)
			throw new Error("That approval is no longer waiting");
		chat.approval = undefined;
		chat.ask = undefined;
		chat.status = fields.approved ? "running" : "completed";
		chat.activity = fields.approved ? "Downloading the contracts" : undefined;
		if (!fields.approved) {
			chat.report =
				"Could not read the contracts without them.\n\nResult: blocked — needs the three contract PDFs";
			chat.result = {
				kind: "blocked",
				detail: "needs the three contract PDFs",
			};
		}
		changed();
		return { accepted: true };
	},
	"orchestrations.dismiss": (fields) => {
		const chat = chatOf(find(fields), fields.sessionId);
		chat.dismissed = true;
		chat.needsAction = false;
		changed();
		return { ok: true };
	},
	"orchestrations.followUpDraft": (fields) => {
		const item = find(fields);
		const child = stepOf(item, fields.sessionId);
		const left = child.result?.accepted?.detail || child.result?.detail;
		return {
			prompt: [
				`Follow up on the step "${child.title}" of the orchestration "${item.title}".`,
				left ? `It stopped with this left to do: ${left}` : "",
				"Finish what remains, check it, and say what you changed.",
			]
				.filter(Boolean)
				.join("\n\n"),
		};
	},
	"orchestrations.followUp": (fields) => {
		const child = stepOf(find(fields), fields.sessionId);
		const now = new Date().toISOString();
		const chat = {
			id: `chat-${crypto.randomUUID().slice(0, 8)}`,
			title: `Follow up: ${child.title}`,
			createdAt: now,
			updatedAt: now,
			messages: [
				{
					id: crypto.randomUUID(),
					role: "user",
					content: fields.prompt,
					createdAt: now,
				},
			],
		};
		chats.push(chat);
		return { sessionId: chat.id, folder: fields.folder };
	},
	"orchestrations.templates": () => templates,
	"orchestrations.saveTemplate": (fields) => {
		const item = find(fields);
		const stages = (
			item.plannedSteps?.length
				? item.plannedSteps
				: item.children.map((child) => ({
						title: child.title,
						...(child.after.length
							? { after: child.after.map((ref) => ref.title) }
							: {}),
					}))
		).slice(0, 8);
		const template = {
			name: fields.name.trim(),
			objective: item.objective,
			stages,
			savedAt: new Date().toISOString(),
		};
		const index = templates.findIndex((entry) => entry.name === template.name);
		if (index >= 0) templates.splice(index, 1);
		templates.unshift(template);
		return { name: template.name };
	},
};
