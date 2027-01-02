// Made-up data for the Library and Admin screens' requests (src/host/
// library*.ts answers them in the app). Every section has rows to click, and
// every action changes this in-memory copy, so the page redraws as it would.
// Open the preview with #no-server to see the Library without a team server
// (no My feedback, nothing to sign in to) and Admin's "No team server" note.
import {
	monthKey,
	snapshotNode,
	summarizeUsageMonths,
	summarizeUsageRanges,
} from "../../src/host/library-usage-core.ts";
import { usageNodes, usageRunRows } from "../../src/host/library-usage-tree.ts";
import { ago, emit, wait } from "./bus.js";

const flags = new Set(location.hash.slice(1).split(","));
const server = !flags.has("no-server");
const HOME = "/Users/you";
const STORE = `${HOME}/projects/storefront`;
const BOOK = `${HOME}/projects/handbook`;

const chat = (id, title, minutes, extra = {}) => ({
	kind: "session",
	id,
	title,
	updatedAt: ago(minutes),
	messages: 6 + (minutes % 17),
	model: "Claude Sonnet",
	mode: "agent",
	sideChat: false,
	fork: false,
	interrupted: false,
	children: [],
	...extra,
});

const skill = ([id, name, description, source, enabled, trusted]) => ({
	id,
	name,
	description,
	source,
	enabled,
	trusted,
	status: trusted ? "ok" : "untrusted",
	path: `${HOME}/.hitchquill/skills/${id}/SKILL.md`,
	version: "1",
	alsoInClaude: id === "meeting-notes",
});

const state = {
	query: "",
	signedIn: server,
	folders: [
		{
			id: "folder-marketing",
			title: "Marketing",
			chats: ["chat-campaign", "chat-newsletter"],
		},
	],
	chats: [
		chat("chat-campaign", "Spring campaign brief", 25),
		chat("chat-newsletter", "Newsletter for May", 60 * 5),
		chat("chat-pricing", "Pricing page rewrite", 60 * 2, {
			children: [
				chat("chat-pricing-fork", "Pricing page, shorter version", 60, {
					fork: true,
				}),
			],
		}),
		chat("chat-research", "Competitor research notes", 60 * 26),
		chat("chat-digest", "Weekly metrics digest", 60 * 50, {
			interrupted: true,
		}),
		chat("chat-onboarding", "Onboarding email sequence", 60 * 24 * 4),
	],
	skills: [
		[
			"brand-voice",
			"Brand voice",
			"Writes in the team's tone, with its words to use and avoid.",
			"Personal",
			true,
			true,
		],
		[
			"spreadsheet-tidy",
			"Spreadsheet tidy-up",
			"Finds duplicates, mixed formats and empty rows in a sheet.",
			"storefront",
			true,
			true,
		],
		[
			"meeting-notes",
			"Meeting notes",
			"Turns rough notes into decisions, owners and next steps.",
			"Plugin · writing-kit",
			true,
			true,
		],
		[
			"report-charts",
			"Report charts",
			"Draws clear charts for a report from a table.",
			"~/.hitchquill/skills",
			false,
			false,
		],
	].map(skill),
	catalog: [
		["docs", "Documents", "Search and read the team's shared documents.", true],
		["calendar", "Calendar", "See free time and schedule meetings.", true],
		[
			"tickets",
			"Tickets",
			"Read and update tickets in the team's tracker.",
			false,
		],
		["analytics", "Analytics", "Query traffic and campaign numbers.", true],
	].map(([id, name, description, enabled]) => ({
		id,
		name,
		description,
		enabled,
		installed: enabled,
		status: "ok",
	})),
	servers: [
		["catalog-docs", "connected", ["search", "read"], "catalog"],
		["catalog-calendar", "connected", ["free_time", "schedule"], "catalog"],
		["catalog-analytics", "auth-required", [], "catalog"],
		["notes-local", "disabled", [], "user"],
	].map(([id, serverState, tools, provenance]) => ({
		id,
		name: id,
		state: serverState,
		tools: tools.map((name) => ({ name })),
		provenance,
		...(provenance === "catalog"
			? { url: `https://mcp.example.com/${id}` }
			: {}),
	})),
	artifacts: [
		{
			id: "art-q3",
			title: "Q3 campaign summary",
			url: "https://pages.example.com/a/art-q3",
			visibility: "org",
			version: 3,
			latestVersion: 3,
			path: "reports/q3-campaign-summary.html",
			owner: "you",
			firstPublishedAt: ago(60 * 24 * 12),
			updatedAt: ago(60 * 24 * 2),
			editedAt: ago(60 * 5),
			editedSincePublishing: true,
		},
		{
			id: "art-roadmap",
			title: "Launch roadmap",
			url: "https://pages.example.com/a/art-roadmap",
			visibility: "private",
			version: 1,
			latestVersion: 1,
			path: "plans/launch-roadmap.canvas.html",
			owner: "you",
			firstPublishedAt: ago(60 * 24 * 3),
			updatedAt: ago(60 * 24 * 3),
		},
	],
	made: [
		{
			path: `${HOME}/reports/q3-competitor-launches.html`,
			title: "Competitor launches, Q3",
			kind: "page",
			action: "created",
			at: Date.now() - 60 * 60_000 * 20,
		},
		{
			path: `${HOME}/reports/may-newsletter.md`,
			title: "May newsletter",
			kind: "document",
			action: "updated",
			at: Date.now() - 60 * 60_000,
		},
	],
	canvases: {
		[STORE]: [
			"design/checkout-flow.canvas.html",
			"design/pricing-cards.canvas.tsx",
		],
		[BOOK]: ["onboarding-map.canvas.html"],
	},
	approvals: [
		{
			sessionId: "chat-campaign",
			runId: "run-campaign",
			requestId: "req-1",
			command: "npm run build",
			reason: "Build the landing page to check it still compiles.",
			effect: "Runs a command in storefront",
			createdAt: ago(4),
		},
	],
	tasks: [
		{
			id: "task-chat-pricing",
			label: "Pricing page rewrite",
			state: "running",
			kind: "session",
			children: [
				{
					id: "task-copy",
					label: "Draft three headline options",
					detail: "Working on option 2 of 3",
					state: "running",
					kind: "task",
					children: [],
				},
				{
					id: "task-check",
					label: "Check the copy for banned words",
					state: "complete",
					kind: "task",
					children: [],
				},
			],
		},
		{
			id: "task-digest",
			label: "Weekly metrics digest",
			detail: "The analytics connector stopped answering",
			state: "failed",
			kind: "session",
			children: [],
		},
	],
	processes: [
		{
			id: "term-preview",
			title: "Preview server",
			command: "npm run dev",
			owner: "agent",
			status: "running",
			cwd: STORE,
		},
	],
	memoryAllowed: true,
	memoryOn: true,
	suggestions: [
		{
			id: "mem-1",
			text: "Use US dollars in every table.",
			scope: "global",
			seen: 3,
		},
		{
			id: "mem-2",
			text: "The storefront's brand colour is teal, never green.",
			scope: "project",
			seen: 1,
		},
	],
	accepted: [
		{
			id: "mem-3",
			text: "Keep summaries under 200 words.",
			scope: "global",
			seen: 4,
		},
	],
	ownText: "Write in plain English.\nPut the answer first, then the detail.",
	notifications: {
		style: "quiet",
		events: { finished: true, needs: true, failed: true },
	},
	feedback: [
		{
			id: "fb-1",
			text: "The usage page could show which chat cost the most this week.",
			status: "answered",
			createdAt: ago(60 * 24 * 3),
			attachments: [],
			replies: [
				{
					author: "admin",
					name: "Workspace admin",
					text: "Good idea: the 7-day view now lists the costliest chats.",
					createdAt: ago(60 * 24 * 2),
				},
			],
		},
		{
			id: "fb-2",
			text: "A way to pin a chat to the top of the list would help.",
			status: "open",
			createdAt: ago(60 * 5),
			attachments: [],
			replies: [],
		},
	],
	agentRuns: [
		{
			id: "agent-1",
			parentRunId: "run-pricing",
			definitionId: "explore",
			objective: "Find every page that mentions the old prices",
			mode: "background",
			status: "running",
			model: "Claude Haiku",
			createdAt: ago(3),
		},
		{
			id: "agent-2",
			parentRunId: "run-campaign",
			definitionId: "verifier",
			objective: "Check the brief against the brand rules",
			mode: "foreground",
			status: "completed",
			result: "Two phrases to change; the rest follows the rules.",
			createdAt: ago(60),
		},
	],
};

/* ---------- usage: made-up audit records, summed by the app's own code ---------- */

const MODELS = ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-5"];
const PROMPTS = [
	"Tighten the second paragraph",
	"Make a table of last week's numbers",
	"Draft three subject lines",
	"Check this against the brand rules",
];

function usageRecords() {
	const titles = state.chats.map((item) => [item.id, item.title]);
	const records = [];
	let seed = 7;
	const random = () => {
		seed = (seed * 16807) % 2147483647;
		return seed / 2147483647;
	};
	for (let day = 0; day < 75; day++) {
		const runs = day % 7 >= 5 ? 1 : 3 + Math.floor(random() * 4);
		for (let index = 0; index < runs; index++) {
			const [sessionId, title] = titles[Math.floor(random() * titles.length)];
			const pick = random();
			const model = MODELS[pick < 0.6 ? 0 : pick < 0.9 ? 1 : 2];
			const startedAt = new Date(
				Date.now() - day * 86_400_000 - Math.floor(random() * 8) * 3_600_000,
			).toISOString();
			const calls = Array.from(
				{ length: 2 + Math.floor(random() * 6) },
				(_, n) => {
					const input = 8_000 + Math.floor(random() * 40_000);
					return {
						model,
						inputTokens: input,
						outputTokens: 300 + Math.floor(random() * 2_500),
						cachedInputTokens:
							n === 0 ? 0 : Math.floor(input * (0.5 + random() * 0.45)),
						cacheWriteTokens: Math.floor(input * (n === 0 ? 0.8 : 0.05)),
						callId: `call-${day}-${index}-${n}`,
					};
				},
			);
			const sum = (key) =>
				calls.reduce((total, call) => total + (call[key] ?? 0), 0);
			records.push({
				record: {
					version: 1,
					...(index % 3 === 2
						? {}
						: { repository: index % 3 === 0 ? STORE : BOOK }),
					sessionId,
					runId: `run-${day}-${index}`,
					title,
					prompt: PROMPTS[index % PROMPTS.length],
					startedAt,
					status: "completed",
					model,
					usage: {
						inputTokens: sum("inputTokens"),
						outputTokens: sum("outputTokens"),
						cachedInputTokens: sum("cachedInputTokens"),
						cacheWriteTokens: sum("cacheWriteTokens"),
						modelCalls: calls.length,
						model,
						calls,
					},
					estimatedCostUsd: null,
					priceSnapshot: null,
					callEstimates: calls.map((call) => ({
						model,
						serviceTier: "standard",
						inputTokens: call.inputTokens,
						outputTokens: call.outputTokens,
						cachedInputTokens: call.cachedInputTokens,
						cacheWriteTokens: call.cacheWriteTokens,
						callId: call.callId,
						estimatedCostUsd: null,
						priceSource: "No matching rate",
					})),
					pricingNote: "Estimated at the model's public list rates.",
				},
				path: `${HOME}/.hitchquill/usage-audit/v1/${day}-${index}.json`,
			});
		}
	}
	return records;
}

/** The records last shown, for the rows of a run that is opened. */
let usageShown = [];

function usageData() {
	const records = usageRecords();
	usageShown = records;
	const plain = records.map(({ record }) => record);
	const now = new Date();
	const { ranges, seriesModels } = summarizeUsageRanges(plain, now, [], 0);
	return {
		state: "ready",
		months: summarizeUsageMonths(plain, monthKey(now.toISOString())),
		ranges,
		seriesModels,
		...(server
			? {
					serverTotals: {
						"24h": 4.1,
						"7d": 31.6,
						"30d": 128.4,
						month: 96.2,
						"90d": 301.9,
					},
				}
			: {}),
		issues: [],
		nodes: usageNodes(
			records,
			[],
			`${HOME}/.hitchquill/usage-audit/v1`,
			now,
			false,
		).map(snapshotNode),
	};
}

/* ---------- sections ---------- */

function historyData() {
	const inFolders = new Set(state.folders.flatMap((folder) => folder.chats));
	const matches = (item) =>
		!state.query ||
		item.title.toLowerCase().includes(state.query.toLowerCase());
	const byId = new Map(state.chats.map((item) => [item.id, item]));
	return {
		roots: [
			...state.folders.map((folder) => ({
				kind: "folder",
				id: folder.id,
				title: folder.title,
				children: folder.chats
					.map((id) => byId.get(id))
					.filter((item) => item && matches(item)),
			})),
			...state.chats.filter((item) => !inFolders.has(item.id) && matches(item)),
		],
		query: state.query,
		foldersAvailable: true,
	};
}

function canvasTree(repoRoot, label, paths) {
	const top = { folders: new Map(), files: [] };
	for (const path of paths) {
		const parts = path.split("/");
		let folder = top;
		let relative = "";
		for (const part of parts.slice(0, -1)) {
			relative = relative ? `${relative}/${part}` : part;
			if (!folder.folders.has(part))
				folder.folders.set(part, {
					folders: new Map(),
					files: [],
					label: part,
					relative,
				});
			folder = folder.folders.get(part);
		}
		folder.files.push({
			kind: "canvas",
			label: parts.at(-1).replace(/\.canvas\.(tsx|html?)$/, ""),
			repoRoot,
			path,
		});
	}
	const children = (folder) => [
		...[...folder.folders.values()].map((child) => ({
			kind: "folder",
			label: child.label,
			repoRoot,
			relativePath: child.relative,
			children: children(child),
		})),
		...folder.files,
	];
	return { kind: "repo", label, repoRoot, children: children(top) };
}

const budget = () =>
	server && state.signedIn
		? {
				enabled: true,
				edition: "business",
				limitMicros: "100000000",
				startingLimitMicros: "100000000",
				usedMicros: "81200000",
				usedPercent: 81.2,
				level: 80,
				dismissed: false,
				periodStart: new Date(Date.now() - 21 * 86_400_000).toISOString(),
				resetsAt: new Date(Date.now() + 9 * 86_400_000).toISOString(),
				showRequestAction: true,
				minRequestPercent: 75,
				pendingRequest: null,
				amounts: [
					{
						amountMicros: "25000000",
						newLimitMicros: "125000000",
						instant: true,
					},
					{
						amountMicros: "50000000",
						newLimitMicros: "150000000",
						instant: false,
					},
				],
			}
		: null;

const DATA = {
	history: historyData,
	skills: () => ({ skills: state.skills, daemonRunning: true }),
	connectors: () => ({
		edition: "business",
		signedIn: state.signedIn,
		entries: state.signedIn ? state.catalog : [],
		servers: state.servers,
		daemonRunning: true,
	}),
	canvases: () => ({
		repos: Object.entries(state.canvases)
			.filter(([, paths]) => paths.length)
			.map(([root, paths]) => canvasTree(root, root.split("/").at(-1), paths)),
		madeInChats: state.made,
		artifacts: server && state.signedIn ? state.artifacts : [],
		artifactsSupported: server,
		publishSupported: server,
		...(server
			? {
					serverUrl: "https://hitchquill.example.com",
					auth: { signedIn: state.signedIn },
				}
			: {}),
	}),
	usage: usageData,
	activity: () => ({
		approvals: state.approvals.map((item) => ({
			...item,
			title: state.chats.find((entry) => entry.id === item.sessionId)?.title,
		})),
		tasks: state.tasks,
		processes: state.processes,
		health: {
			connected: true,
			pid: 48213,
			uptimeMs: 3 * 60 * 60_000 + 12 * 60_000,
			memory: { rssMb: 312, heapUsedMb: 182, heapLimitMb: 4096 },
			pressure: "ok",
			warnings: [],
			chats: [
				{
					sessionId: "chat-pricing",
					runId: "run-pricing",
					state: "running",
					title: "Pricing page rewrite",
					background: false,
					pendingApprovals: 0,
					queued: 0,
				},
			],
			problems: [
				{
					sessionId: "chat-digest",
					runId: "run-digest",
					status: "failed",
					error: "The analytics connector stopped answering.",
					at: ago(60 * 50),
					title: "Weekly metrics digest",
				},
			],
		},
	}),
	memory: () => ({
		allowed: state.memoryAllowed,
		enabled: state.memoryOn,
		suggestions: state.suggestions,
		accepted: state.accepted,
		own: {
			rules: state.ownText.split("\n").filter((line) => line.trim()).length,
			chars: state.ownText.length,
			limit: 4000,
			text: state.ownText,
		},
	}),
	notifications: () => state.notifications,
	feedback: () => ({
		signedIn: state.signedIn,
		items: state.signedIn ? state.feedback : [],
		maxFiles: 5,
		maxFileBytes: 5 * 1024 * 1024,
		maxTotalBytes: 8 * 1024 * 1024,
	}),
	agents: () => ({
		runs: state.agentRuns,
		definitions: [
			{
				id: "explore",
				name: "Explore",
				kind: "explore",
				readOnly: true,
				description: "Reads and searches; changes nothing.",
			},
			{
				id: "verifier",
				name: "Verifier",
				kind: "verifier",
				readOnly: true,
				description: "Checks finished work.",
			},
		],
		custom: [],
		diagnostics: [],
		daemonRunning: true,
	}),
	signins: () => ({
		available: false,
		reason: "Sign-ins for cloud tasks are not available here.",
		connections: [],
		consent: "",
		defaultHost: "",
	}),
	orchestrations: () => ({ items: [] }),
	scheduled: () => ({}),
};

const ok = (text, ...refresh) => ({ notice: { text, tone: "ok" }, refresh });
const refused = (text) => ({ notice: { text, tone: "error" } });
const redraw = (...refresh) => ({ refresh });
const findChat = (id, list = state.chats) => {
	for (const item of list) {
		if (item.id === id) return { item, list };
		const found = findChat(id, item.children);
		if (found) return found;
	}
	return undefined;
};
const pendingMemory = () => (state.memoryOn ? state.suggestions.length : 0);
const memoryChanged = (text) => ({
	...ok(text, "memory"),
	memoryCount: pendingMemory(),
});
const openChat = (sessionId) => ({
	open: { route: "workspace", arg: { sessionId } },
});
const now = () => new Date().toISOString();
const publish = (title, path, visibility) =>
	state.artifacts.unshift({
		id: `art-${Date.now()}`,
		title,
		url: `https://pages.example.com/a/${Date.now()}`,
		visibility,
		version: 1,
		latestVersion: 1,
		path,
		owner: "you",
		firstPublishedAt: now(),
		updatedAt: now(),
	});
const artifact = (id) => state.artifacts.find((item) => item.id === id);
const leaveFolders = (id) => {
	for (const folder of state.folders)
		folder.chats = folder.chats.filter((chatId) => chatId !== id);
};

/** Hands the page a section's fresh data a moment later, as the host does. */
const push = (section) =>
	setTimeout(
		() =>
			emit({
				topic: "library",
				type: "data",
				section,
				data: DATA[section](),
			}),
		600,
	);

const signIn = async () => {
	await wait(400);
	state.signedIn = true;
	for (const section of ["connectors", "canvases", "feedback"]) push(section);
	return { signedIn: true, notice: { text: "Signed in.", tone: "ok" } };
};

const MCP = {
	Enable: "connected",
	Restart: "connected",
	Reconnect: "connected",
	Disable: "disabled",
};

const ADMIN_PAGES = [
	["overview", "Overview", "Spend, people and chats at a glance"],
	["users", "Users", "Who uses HitchQuill, admins and developers"],
	["activity", "Activity", "What ran, and when"],
	["models", "Models", "Which models people may use"],
	["connectors", "Connectors", "The team's connector catalog"],
	["cloud", "Cloud tasks", "What may run in the cloud"],
	["memory", "Memory", "What HitchQuill may learn and keep"],
	["health", "Health", "The server and its services"],
	["budgets", "Budgets", "Usage limits and requests for more"],
	["feedback", "Feedback", "Notes people sent, and replies"],
];

// Library → Slack, linked, with every part the policy allows.
const slack = {
	available: true,
	linked: { team: "Atlas", user: "Preview person" },
	policy: {
		enabled: true,
		notifications: true,
		approvals: true,
		remoteControl: true,
		startChats: true,
	},
	prefs: {
		notify: { input: true, plan: true, scheduled: true },
		onlyWhenAway: false,
		quiet: { enabled: false, from: "22:00", to: "08:00", timeZone: "UTC" },
		approvals: true,
		remoteControl: true,
		startWhere: "cloud",
		model: "",
		effort: "",
	},
};

export const libraryHandlers = {
	"library.slack.state": () => structuredClone(slack),
	"library.slack.setPrefs": (/** @type {any} */ input) => {
		slack.prefs = { ...slack.prefs, ...input.prefs };
		return structuredClone(slack);
	},
	"library.open": () => ({
		edition: "business",
		server,
		signedIn: state.signedIn,
		memoryCount: pendingMemory(),
		budget: budget(),
	}),
	"library.data": ({ section }) => {
		if (!Object.hasOwn(DATA, section))
			throw new Error("section is not one of the sections");
		return { data: DATA[section]() };
	},
	// Chats
	"library.searchHistory": ({ query }) => {
		state.query = String(query ?? "");
		return redraw("history");
	},
	"library.renameConversation": ({ id, title }) => {
		const found = findChat(id);
		if (found) found.item.title = title;
		return redraw("history");
	},
	"library.forkConversation": ({ id }) => openChat(id),
	"library.resumeConversation": ({ id }) => {
		const found = findChat(id);
		if (found) found.item.interrupted = false;
		return { ...redraw("history"), ...openChat(id) };
	},
	"library.exportConversation": ({ id }) =>
		ok(
			`Saved “${findChat(id)?.item.title ?? "chat"}” to Downloads as Markdown.`,
		),
	"library.deleteConversation": ({ id }) => {
		const found = findChat(id);
		if (found) found.list.splice(found.list.indexOf(found.item), 1);
		leaveFolders(id);
		return ok("Chat deleted.", "history");
	},
	"library.moveConversationToRoot": ({ id }) => {
		leaveFolders(id);
		return redraw("history");
	},
	"library.moveConversation": ({ id, target }) => {
		leaveFolders(id);
		state.folders.find((folder) => folder.id === target)?.chats.push(id);
		return redraw("history");
	},
	"library.newFolder": ({ id, name }) => {
		state.folders.push({
			id: `folder-${Date.now()}`,
			title: name,
			chats: id ? [id] : [],
		});
		return redraw("history");
	},
	"library.renameFolder": ({ id, name }) => {
		const folder = state.folders.find((item) => item.id === id);
		if (folder) folder.title = name;
		return redraw("history");
	},
	"library.deleteFolder": ({ id }) => {
		state.folders = state.folders.filter((item) => item.id !== id);
		return redraw("history");
	},
	// Skills
	"library.toggleSkill": ({ id, enabled }) => {
		const found = state.skills.find((item) => item.id === id);
		if (found) found.enabled = Boolean(enabled);
		return redraw("skills");
	},
	"library.trustSkill": ({ id, trusted }) => {
		const found = state.skills.find((item) => item.id === id);
		if (found) {
			found.trusted = Boolean(trusted);
			found.status = trusted ? "ok" : "untrusted";
		}
		return ok(trusted ? "Skill trusted." : "Skill blocked.", "skills");
	},
	"library.createSkill": ({ skill: id, name }) => {
		state.skills.push(
			skill([
				id,
				name || id,
				"Describe when HitchQuill should use this skill.",
				"~/.hitchquill/skills",
				true,
				true,
			]),
		);
		return ok(
			`Created ${name || id}. Its SKILL.md is shown in Finder.`,
			"skills",
		);
	},
	"library.openSkill": () => ok("Shown in Finder."),
	"library.revealSkill": () => ok("Shown in Finder."),
	// Connectors
	"library.setConnector": ({ id, enabled }) => {
		const entry = state.catalog.find((item) => item.id === id);
		if (entry) entry.enabled = entry.installed = Boolean(enabled);
		return redraw("connectors");
	},
	"library.signIn": signIn,
	"library.signOut": () => {
		state.signedIn = false;
		return {
			signedIn: false,
			notice: { text: "Signed out of HitchQuill.", tone: "ok" },
			refresh: ["connectors", "canvases", "feedback"],
		};
	},
	"library.manageMcp": async ({ id, mcpAction }) => {
		await wait(500);
		const entry = state.servers.find((item) => item.id === id);
		if (!entry) throw new Error("That server is gone");
		if (MCP[mcpAction]) {
			entry.state = MCP[mcpAction];
			return redraw("connectors");
		}
		if (mcpAction === "Remove server") {
			state.servers.splice(state.servers.indexOf(entry), 1);
			return ok("Server removed.", "connectors");
		}
		if (mcpAction === "Inspect tools")
			return ok(
				`${entry.name}: ${entry.tools.map((tool) => tool.name).join(", ") || "no tools"}.`,
			);
		if (mcpAction === "Sign in with browser")
			return refused(
				"Signing in to an MCP server needs the app's browser sign-in, which is not there yet.",
			);
		return ok("Shown in Finder.");
	},
	"library.setMcpToken": () => ok("Token saved.", "connectors"),
	"library.addMcp": () =>
		refused("Adding your own servers is part of the developer view."),
	// Canvases and published pages
	"library.openCanvas": () => ok("Opened in your browser."),
	"library.openCanvasSource": () => ok("Shown in Finder."),
	"library.publishCanvas": ({ path, visibility }) => {
		publish(
			path
				.split("/")
				.at(-1)
				.replace(/\.canvas\.html?$/, ""),
			path,
			visibility,
		);
		return ok("Published. The link is copied.", "canvases");
	},
	"library.trashCanvas": ({ path, repoRoot }) => {
		state.canvases[repoRoot] = (state.canvases[repoRoot] ?? []).filter(
			(item) => item !== path,
		);
		return ok("Moved to the Trash.", "canvases");
	},
	"library.openMade": () => ok("Opened."),
	"library.revealMade": () => ok("Shown in Finder."),
	"library.publishMade": ({ path, visibility }) => {
		const made = state.made.find((item) => item.path === path);
		state.made = state.made.filter((item) => item.path !== path);
		publish(made?.title ?? "Page", path, visibility);
		return ok("Published. The link is copied.", "canvases");
	},
	"library.trashMade": ({ path }) => {
		state.made = state.made.filter((item) => item.path !== path);
		return ok("Moved to the Trash.", "canvases");
	},
	"library.publishPicked": () =>
		refused(
			"Choosing a file to publish needs the app's file picker, which is not there yet.",
		),
	"library.updateArtifact": ({ id }) => {
		const found = artifact(id);
		if (found) {
			found.version = found.latestVersion = found.latestVersion + 1;
			found.editedSincePublishing = false;
			found.updatedAt = now();
		}
		return ok("Updated. The link shows the new version.", "canvases");
	},
	"library.setArtifactVisibility": ({ id, visibility }) => {
		const found = artifact(id);
		if (found) found.visibility = visibility;
		return redraw("canvases");
	},
	"library.artifactVersions": ({ id }) => {
		const found = artifact(id);
		return Array.from({ length: found?.latestVersion ?? 0 }, (_, index) => {
			const version = found.latestVersion - index;
			return {
				version,
				live: version === found.version,
				label: `Version ${version}`,
				description: `Published ${index + 1} day${index ? "s" : ""} ago`,
			};
		});
	},
	"library.chooseArtifactVersion": ({ id, version }) => {
		const found = artifact(id);
		if (found) found.version = version;
		return ok(`The link now shows version ${version}.`, "canvases");
	},
	"library.deleteArtifact": ({ id }) => {
		state.artifacts = state.artifacts.filter((item) => item.id !== id);
		return ok("Taken down. Its link no longer opens.", "canvases");
	},
	"library.trashArtifactFile": () => ok("Moved to the Trash.", "canvases"),
	"library.revealArtifact": () => ok("Shown in Finder."),
	"library.signInArtifacts": signIn,
	"library.openWebsite": () => ok("Opened in your browser."),
	// Usage
	"library.usageNode": () => ok("Shown in Finder."),
	"library.usageRun": ({ id }) => {
		const shown = usageShown.find(
			({ record }) => `run:${record.sessionId}:${record.runId}` === id,
		);
		return {
			messages: [
				{
					type: "usageRun",
					id,
					nodes: shown ? usageRunRows(shown.record).map(snapshotNode) : [],
				},
			],
		};
	},
	// Activity
	"library.approve": ({ requestId }) => {
		state.approvals = state.approvals.filter(
			(item) => item.requestId !== requestId,
		);
		return ok("Allowed this time.", "activity");
	},
	"library.deny": ({ requestId }) => {
		state.approvals = state.approvals.filter(
			(item) => item.requestId !== requestId,
		);
		return ok("Denied.", "activity");
	},
	"library.stopChat": () => ok("Stopped.", "activity"),
	"library.resumeChat": ({ sessionId }) => openChat(sessionId),
	"library.clearTasks": () => {
		state.tasks = state.tasks.filter((task) => task.state === "running");
		return redraw("activity");
	},
	"library.reviewTask": () => openChat("chat-pricing"),
	"library.attachProcess": () => ({
		title: "Preview server",
		output:
			"> storefront@1.0.0 dev\n> vite\n\n  ready in 412 ms\n\n  Local:   http://localhost:5173/\n",
	}),
	"library.interruptProcess": () => ok("Sent Ctrl-C.", "activity"),
	"library.restartProcess": () => ok("Restarted.", "activity"),
	"library.closeProcess": ({ id }) => {
		state.processes = state.processes.filter((item) => item.id !== id);
		return ok("Closed.", "activity");
	},
	"library.restartDaemon": async () => {
		await wait(800);
		return ok("The daemon restarted.", "activity");
	},
	...Object.fromEntries(
		["createProcess", "shareTerminal", "openTerminal", "verifyAffected"].map(
			(name) => [
				`library.${name}`,
				() => refused("That is part of the developer view."),
			],
		),
	),
	// Memory
	"library.memorySetLearning": ({ value }) => {
		state.memoryOn = Boolean(value);
		return memoryChanged(
			value
				? "HitchQuill will suggest what to remember."
				: "Suggestions are off.",
		);
	},
	"library.memoryAccept": ({ id }) => {
		const entry = state.suggestions.find((item) => item.id === id);
		state.suggestions = state.suggestions.filter((item) => item.id !== id);
		if (entry) state.accepted.push(entry);
		return memoryChanged("Saved to Memory.");
	},
	"library.memoryEdit": ({ id, text }) => {
		const entry = state.suggestions.find((item) => item.id === id);
		state.suggestions = state.suggestions.filter((item) => item.id !== id);
		if (entry) state.accepted.push({ ...entry, text });
		return memoryChanged("Saved to Memory.");
	},
	"library.memoryDismiss": ({ id }) => {
		state.suggestions = state.suggestions.filter((item) => item.id !== id);
		return memoryChanged("It won't be suggested again.");
	},
	"library.memoryForget": ({ id }) => {
		state.accepted = state.accepted.filter((item) => item.id !== id);
		return memoryChanged("Forgotten.");
	},
	"library.memoryPromote": ({ id }) => {
		const entry = state.accepted.find((item) => item.id === id);
		state.accepted = state.accepted.filter((item) => item.id !== id);
		if (entry) state.ownText = `${state.ownText}\n${entry.text}`.trim();
		return memoryChanged("Moved to the rules you wrote.");
	},
	"library.memoryForgetAll": () => {
		state.suggestions = [];
		state.accepted = [];
		return memoryChanged("Forgot everything HitchQuill learned.");
	},
	"library.memoryOpenOwn": ({ rules }) => {
		state.ownText = String(rules ?? "");
		return memoryChanged("Your memory is saved.");
	},
	// Notifications
	"library.setNotification": ({ field, value }) => {
		if (field === "style") state.notifications.style = value;
		else state.notifications.events[field] = Boolean(value);
		return redraw("notifications");
	},
	"library.testNotification": () =>
		ok(
			"Sent a test notification. If you did not see it, check System Settings > Notifications > HitchQuill.",
		),
	// My feedback
	"library.sendFeedback": async ({ text }) => {
		await wait(500);
		state.feedback.unshift({
			id: `fb-${Date.now()}`,
			text,
			status: "open",
			createdAt: now(),
			attachments: [],
			replies: [],
		});
		return {
			messages: [{ type: "feedbackSent" }],
			notice: { text: "Thanks, your feedback was sent.", tone: "ok" },
			refresh: ["feedback"],
		};
	},
	"library.replyFeedback": ({ id, text }) => {
		state.feedback
			.find((item) => item.id === id)
			?.replies.push({ author: "me", name: "You", text, createdAt: now() });
		return {
			messages: [{ type: "feedbackReplySent", id }],
			refresh: ["feedback"],
		};
	},
	// Agents (the developer view)
	"library.cancelAgent": ({ id }) => {
		const run = state.agentRuns.find((item) => item.id === id);
		if (run) run.status = "cancelled";
		return ok("Stopped the agent.", "agents");
	},
	"library.startAgent": () =>
		refused("Start an agent from a chat: ask the chat to use it."),
	"library.manageCustomAgents": () => ok("Shown in Finder."),
	// The usage-limit card
	"library.budgetRefresh": () => ({ budget: budget() }),
	"library.budgetDismiss": () => ({}),
	"library.budgetRequest": async () => {
		await wait(400);
		return {
			status: 201,
			body: { request: { id: "req-more", status: "pending", version: 1 } },
		};
	},
	"library.budgetCancel": () => ({ status: 200, body: {} }),
	// Admin
	"admin.status": () => ({
		server,
		signedIn: state.signedIn,
		admin: state.signedIn,
		...(state.signedIn ? { name: "Alex Morgan" } : {}),
		...(server ? { host: "hitchquill.example.com" } : {}),
		pages: ADMIN_PAGES.map(([id, label, about]) => ({ id, label, about })),
	}),
	"admin.open": ({ page }) => {
		if (!server) throw new Error("This build has no team server");
		return { ok: true, page };
	},
};
