// Made-up data for the headquarters screen's requests: the same invented
// city as the shell's preview (scripts/hitchquill-shell-preview.mjs), built
// with the shell's own logic, so both previews draw the same Headquarters.
// The world has six invented repositories; a followed run plays a script.
import {
	cityLook,
	cleanCityLook,
	detectPurpose,
	learnFromChats,
	PERSONAL_CITY,
	routesBetween,
} from "@shell/cityIdentity";
import {
	cleanLook,
	cleanPersona,
	groupPlots,
	headquartersModel,
	historyFor,
	incidentsFor,
	memoriesFor,
	placeSites,
	swapPlots,
} from "@shell/headquartersLogic";
import {
	arrangeIslands,
	groupsOf,
	worldBridges,
} from "../../src/host/headquarters-world.ts";
import { chats as previewChats } from "./chat.js";

const now = Date.now();
const minutes = (n) => new Date(now - n * 60_000).toISOString();

const CHATS = [
	["c-campaign", "Q3 campaign performance summary", 1, "running"],
	["c-newsletter", "Draft the partner newsletter", 4, "waiting"],
	["c-pricing", "Clean up the pricing spreadsheet", 55, "completed"],
	["c-research", "Research competitor launches", 60 * 20, "completed"],
	["c-digest", "Weekly metrics digest", 60 * 26, "completed"],
	["c-links", "Fix broken links on the help center", 60 * 50, "idle"],
	["o-launch", "Launch readiness review", 2, "running"],
];
const chats = CHATS.map(([id, title, ago, status]) => ({
	id,
	title,
	status,
	updatedAt: minutes(ago),
}));
// The Workspace preview opens these chats when Headquarters names them.
for (const chat of chats)
	if (!previewChats.some((item) => item.id === chat.id))
		previewChats.push({
			id: chat.id,
			title: chat.title,
			createdAt: chat.updatedAt,
			updatedAt: chat.updatedAt,
			messages: [
				{
					id: `${chat.id}-1`,
					role: "user",
					content: chat.title,
					createdAt: chat.updatedAt,
				},
			],
		});

let approvals = [
	{
		requestId: "a-1",
		sessionId: "c-newsletter",
		runId: "r-1",
		reason: "Wants to run a command",
		command: "npm",
		args: ["run", "preview:newsletter"],
		createdAt: minutes(4),
	},
	{
		requestId: "a-2",
		sessionId: "o-launch",
		runId: "r-2",
		reason: "Wants to open a page",
		command: "open",
		args: ["https://status.example.com"],
		createdAt: minutes(2),
	},
];

const runsFor = (count) =>
	Array.from({ length: count }, (_, i) => {
		const done = chats.filter((chat) => chat.status === "completed");
		const chat = done[i % done.length];
		return {
			threadId: chat.id,
			kind: "primary",
			completedAt: minutes(55 + i * 90),
			updatedAt: minutes(55 + i * 90),
		};
	});

const site = (
	id,
	kind,
	label,
	name,
	state,
	job,
	successes,
	nav,
	extra = {},
) => ({
	id,
	kind,
	label,
	name,
	status: state,
	state,
	job,
	successes,
	nav,
	...extra,
});
const LAUNCH_STEPS = [
	{
		id: "c-research",
		title: "Check the launch list",
		state: "Complete",
		job: "Starts with the orchestration",
		after: [],
	},
	{
		id: "c-campaign",
		title: "Rewrite the onboarding copy",
		state: "Working",
		job: "Starts after Check the launch list",
		after: ["Check the launch list"],
	},
	{
		id: "c-pricing",
		title: "Price the launch offer",
		state: "Working",
		job: "Starts after Check the launch list",
		after: ["Check the launch list"],
	},
	{
		id: "c-newsletter",
		title: "Draft the sign-off note",
		state: "Blocked",
		job: "Starts after Rewrite the onboarding copy, Price the launch offer",
		after: ["Rewrite the onboarding copy", "Price the launch offer"],
	},
];
const SITES = [
	site(
		"task:daily",
		"schedule",
		"Scheduled task",
		"Morning pipeline check",
		"Complete",
		"Every weekday at 8:00",
		22,
		{ route: "scheduled", arg: { taskId: "daily" } },
		{
			next: new Date(now + 9 * 3_600_000).toISOString(),
			sessionId: "c-digest",
		},
	),
	site(
		"crew:launch",
		"crew",
		"Orchestration",
		"Launch readiness review",
		"Working",
		"Make sure the new onboarding flow is ready to ship.",
		1,
		{ route: "orchestrations", arg: { id: "launch" } },
		{ sessionId: "o-launch", children: LAUNCH_STEPS },
	),
	site(
		"cloud:smoke",
		"cloud",
		"Cloud task",
		"Integration smoke test",
		"Waiting",
		"Runs in the cloud",
		3,
		{ route: "library", arg: { tab: "activity" } },
	),
	site(
		"task:weekly",
		"schedule",
		"Scheduled task",
		"Weekly metrics digest",
		"Paused",
		"Every Monday at 9:00",
		9,
		{ route: "scheduled", arg: { taskId: "weekly" } },
	),
	site(
		"agent:review",
		"agent",
		"Background agent",
		"Code reviewer",
		"Working",
		"Inspect the retry policy",
		0,
		{ route: "library", arg: { tab: "agents" } },
		{ sessionId: "c-campaign" },
	),
	site(
		"cloud:schema",
		"cloud",
		"Cloud task",
		"Validate warehouse schema",
		"Failed",
		"Runs in the cloud",
		1,
		{ route: "library", arg: { tab: "activity" } },
	),
	site(
		"crew:quarter",
		"crew",
		"Orchestration",
		"Quarterly report pack",
		"Complete",
		"Pull the numbers, draft the summary and build the slides.",
		4,
		{ route: "orchestrations", arg: { id: "quarter" } },
		{ sessionId: "o-launch", children: [] },
	),
	site(
		"task:sync",
		"schedule",
		"Scheduled task",
		"Ticket sync",
		"Complete",
		"Every hour",
		60,
		{ route: "scheduled", arg: { taskId: "sync" } },
		{ next: new Date(now + 40 * 60_000).toISOString() },
	),
	site(
		"task:notes",
		"schedule",
		"Scheduled task",
		"Release notes",
		"Complete",
		"Every Friday at 16:00",
		12,
		{ route: "scheduled", arg: { taskId: "notes" } },
		{ next: new Date(now + 2 * 86_400_000).toISOString() },
	),
	site(
		"agent:docs",
		"agent",
		"Background agent",
		"Docs writer",
		"Complete",
		"Keeps the guides current",
		14,
		{ route: "library", arg: { tab: "agents" } },
	),
];

const CITY = {
	new: { sites: 0, runs: 0, approvals: 0, folders: 0 },
	two: { sites: 1, runs: 2, approvals: 0, folders: 1 },
	three: { sites: 2, runs: 8, approvals: 1, folders: 2 },
	tower: { sites: 9, runs: 200, approvals: 1, folders: 5 },
	growing: { sites: 2, runs: 6, approvals: 1, folders: 2 },
	busy: { sites: 7, runs: 60, approvals: 2, folders: 4 },
};
const FOLDERS = [
	{ id: "fd-mr", name: "Reviews" },
	{ id: "fd-bugs", name: "Bugs and issues" },
	{ id: "fd-launch", name: "Launch" },
	{ id: "fd-research", name: "Research" },
	{ id: "fd-ops", name: "Operations" },
	{ id: "fd-writing", name: "Writing" },
];
const MEMBERSHIP = {
	"c-campaign": "fd-launch",
	"c-newsletter": "fd-writing",
	"c-pricing": "fd-research",
	"c-research": "fd-research",
	"c-digest": "fd-ops",
	"c-links": "fd-mr",
};

const W = "git:example.com/demo/workspace";
const S = "git:example.com/demo/studio";
const L = "git:example.com/demo/lab";
const H = "git:example.com/demo/harbour";
const C = "git:example.com/demo/control";
const REPOS = [
	{
		key: W,
		name: "Workspace",
		here: true,
		stage: "busy",
		facts: {
			files: [
				"src/review.ts",
				"src/server.ts",
				"api/routes.ts",
				"package.json",
			],
			dependencies: ["fastify", "pg", "@demo/ui-kit"],
			readme: "# Workspace\nThe review service and API behind the demo team.",
		},
	},
	{
		key: H,
		name: "Harbour",
		stage: "busy",
		waiting: 1,
		running: 2,
		facts: {
			files: ["dags/daily.py", "models/orders.sql", "dbt_project.yml"],
			dependencies: ["apache-airflow", "pandas", "demo-models"],
			readme: "# Harbour\nA data pipeline that loads events every night.",
		},
	},
	{
		key: S,
		name: "Studio",
		stage: "growing",
		running: 1,
		provides: ["@demo/ui-kit"],
		facts: {
			files: ["src/App.tsx", "src/Button.tsx", "src/theme.css", "index.html"],
			dependencies: ["react", "vite", "tailwindcss"],
			readme: "# Studio\nThe design system and component library.",
		},
	},
	{
		key: L,
		name: "Lab",
		stage: "tower",
		waiting: 2,
		running: 3,
		provides: ["demo-models"],
		facts: {
			files: ["train.py", "eval/run.py", "notebooks/explore.ipynb"],
			dependencies: ["torch", "transformers"],
			readme: "# Lab\nFine-tuning and evaluation for a language model.",
		},
	},
	{
		key: C,
		name: "Control",
		stage: "three",
		facts: {
			files: ["main.tf", "modules/vpc/main.tf", "charts/app/Chart.yaml"],
			dependencies: [],
			readme: "# Control\nInfrastructure for the clusters.",
		},
	},
	{
		key: PERSONAL_CITY,
		name: "Personal",
		stage: "two",
		chats: [
			"Draft the quarterly letter to the team",
			"Proofread the onboarding guide",
			"Write documentation for the expense policy",
		],
	},
];
const SAMPLE_LANES = [
	{ from: W, to: S, kind: "work", threads: ["chat-release"] },
	{ from: S, to: W, kind: "deliver", threads: ["chat-onboarding"] },
	{ from: L, to: H, kind: "investigate", threads: ["chat-flaky"] },
	{ from: W, to: C, kind: "orchestrate", threads: ["chat-release"] },
];
const sampleLog = () => {
	const at = (m) => Date.now() - m * 60_000;
	return {
		[`${PERSONAL_CITY}>${L}`]: {
			count: 3,
			lastAt: at(90),
			chats: [
				{
					threadId: "chat-notes",
					title: "Compare the lab's results with last week's",
					at: at(90),
				},
			],
		},
		[`${W}>${S}`]: {
			count: 37,
			lastAt: at(4),
			chats: [
				{
					threadId: "chat-release",
					title: "Move the review page to the new buttons",
					at: at(4),
				},
				{ threadId: "chat-flaky", title: "Fix the form spacing", at: at(300) },
			],
		},
		[`${S}>${W}`]: {
			count: 6,
			lastAt: at(1),
			chats: [
				{
					threadId: "chat-onboarding",
					title: "Check which pages use the old colours",
					at: at(1),
				},
			],
		},
		[`${L}>${H}`]: {
			count: 9,
			lastAt: at(120),
			chats: [
				{
					threadId: "chat-flaky",
					title: "Find the events the evaluation needs",
					at: at(2),
				},
			],
		},
	};
};

const FOLLOW_SCRIPT = [
	"Leaving the desk",
	"Reading checklist.md",
	"Visiting the ticket tracker",
	"Reading the merge request",
	"Editing onboarding.md",
	"Writing the report",
	"Delivered the result",
];

const hq = {
	viewing: W,
	look: cleanLook({}),
	personas: {},
	plots: {},
	islands: {},
	looks: {},
	hideRoutes: false,
	still: false,
	view: "outside",
	awayGone: false,
	incidents: new Set(["signin", "budget", "failed"]),
	follows: new Map(),
};

const repoOf = (key) => REPOS.find((repo) => repo.key === key) ?? REPOS[0];
const folderOf = (repo) =>
	repo.here ? undefined : `/Users/you/src/${repo.name.toLowerCase()}`;

function lookOf(repo) {
	const purpose = repo.facts
		? detectPurpose(repo.facts)
		: repo.chats
			? { ...learnFromChats(repo.chats), purpose: "personal" }
			: undefined;
	const fallback = cityLook(repo.key, purpose);
	return {
		purpose,
		look: hq.looks[repo.key]
			? cleanCityLook(hq.looks[repo.key], fallback)
			: fallback,
	};
}

function model(key) {
	const repo = repoOf(key ?? hq.viewing);
	const stage = CITY[repo.stage] ?? CITY.busy;
	const placement = placeSites(
		SITES.slice(0, stage.sites).map(({ nav: _nav, ...item }) => item),
		repo.here ? hq.plots : {},
	);
	if (repo.here) hq.plots = placement.plots;
	const placed = placement.sites.map((item, i) =>
		i < 4 ? item : { ...item, born: now - (30 - i * 3) * 86_400_000 },
	);
	const shown = placed.map((item) =>
		repo.here && hq.incidents.has("failed") && item.id === "task:daily"
			? { ...item, state: "Failed" }
			: item,
	);
	const finished = runsFor(stage.runs).map((run, i) => ({
		...run,
		completedAt: new Date(now - i * 7 * 3_600_000).toISOString(),
		updatedAt: new Date(now - i * 7 * 3_600_000).toISOString(),
		runId: `run-${i}`,
		artifacts:
			i === stage.runs - 3
				? [
						{
							kind: "merge-request",
							url: "https://example.com/demo/-/merge_requests/1",
						},
					]
				: [],
	}));
	const titles = new Map(chats.map((chat) => [chat.id, chat.title]));
	const incidents = repo.here
		? incidentsFor({
				mcps: hq.incidents.has("signin")
					? [
							{
								id: "tracker",
								enabled: true,
								health: {
									state: "auth_required",
									lastError: "401 Unauthorized",
								},
							},
						]
					: [],
				sites: shown,
				titles,
				...(hq.incidents.has("budget")
					? {
							budget: {
								usedPercent: 92,
								level: 85,
								resetsAt: new Date(now + 9 * 86_400_000).toISOString(),
							},
						}
					: {}),
				now: Date.now(),
			})
		: [];
	const cityApprovals = repo.here
		? approvals
		: approvals.slice(0, repo.waiting ?? 0);
	const hqModel = headquartersModel({
		approvals: cityApprovals,
		chats: (stage.sites || stage.runs ? chats : []).map((chat) => ({
			id: chat.id,
			title: chat.title,
			updatedAt: chat.updatedAt,
			isRunning:
				chat.status === "running" ||
				(chat.status === "waiting" &&
					!approvals.some((a) => a.sessionId === chat.id)),
		})),
		runs: runsFor(stage.runs),
		now: Date.now(),
		name: "Alex Morgan",
		sites: shown,
		folders: FOLDERS.slice(0, stage.folders),
		membership: MEMBERSHIP,
		failedAt: stage.runs ? [minutes(70)] : [],
		failedRuns: stage.runs ? [{ threadId: "c-links", at: minutes(70) }] : [],
		...(stage.runs && repo.here && !hq.awayGone
			? { lastVisit: Date.now() - 8 * 3_600_000 }
			: {}),
	});
	const look = hq.look;
	return {
		message: {
			type: "model",
			model: hqModel,
			workspace: repo.here ? "Demo workspace" : repo.name,
			plain: false,
			still: hq.still,
			view: hq.view,
			offline: false,
			extras: {
				incidents,
				memories: memoriesFor({ runs: finished, sites: placed, titles }),
				history: historyFor({
					finished: finished.map((run) => run.completedAt),
					sites: placed,
					now: Date.now(),
				}),
				historyCapped: false,
				spend: stage.runs
					? {
							available: true,
							costUsd: 12.88,
							requests: 214,
							at: new Date().toISOString(),
						}
					: { available: false, at: new Date().toISOString() },
				look,
				personas: hq.personas,
				finishedOvernight: stage.runs ? 2 : 0,
			},
		},
		city: repo.key,
		here: Boolean(repo.here),
		...(folderOf(repo) ? { folder: folderOf(repo) } : {}),
		navs: Object.fromEntries(SITES.map((item) => [item.id, item.nav])),
		mini: {
			title: look.title || "Demo workspace",
			running: hqModel.working.length,
			waiting: hqModel.needs.length,
			floors: hqModel.floors,
			still: hq.still,
		},
		incidents,
	};
}

function world(viewing) {
	const here = REPOS.find((repo) => repo.here);
	const current = viewing ?? here.key;
	const own = model(here.key).message.model;
	const viewed = model(current).message.model;
	const routes = routesBetween(
		REPOS.map((repo) => ({
			key: repo.key,
			provides: repo.provides ?? [],
			uses: repo.facts?.dependencies ?? [],
		})),
	);
	const bridges = worldBridges({
		routes,
		log: sampleLog(),
		lanes: SAMPLE_LANES,
		cities: REPOS.map((repo) => repo.key),
		now: Date.now(),
	});
	const groups = groupsOf(REPOS.map((repo) => repo.key));
	hq.islands = arrangeIslands({
		keys: REPOS.map((repo) => repo.key),
		saved: hq.islands,
		centre: PERSONAL_CITY,
		weight: Object.fromEntries(
			REPOS.map((repo) => [repo.key, (CITY[repo.stage] ?? CITY.busy).runs]),
		),
		links: [
			...bridges.map((bridge) => ({ a: bridge.a, b: bridge.b, strength: 2 })),
			...groups.flatMap((group) =>
				group.keys.flatMap((a, i) =>
					group.keys.slice(i + 1).map((b) => ({ a, b, strength: 1 })),
				),
			),
		],
	});
	const cities = REPOS.map((repo) => {
		const { purpose, look } = lookOf(repo);
		const stage = CITY[repo.stage] ?? CITY.busy;
		const isHere = Boolean(repo.here);
		return {
			key: repo.key,
			name: repo.name,
			...(purpose?.summary ? { summary: purpose.summary } : {}),
			style: look.style,
			purpose: look.purpose,
			palette: look.palette,
			traits: purpose?.traits ?? [],
			label:
				repo.key === PERSONAL_CITY
					? "No repository"
					: repo.key.split("/").slice(1).join("/"),
			worktrees: isHere ? 2 : 0,
			running: isHere ? own.working.length : (repo.running ?? 0),
			waiting: isHere ? own.needs.length : (repo.waiting ?? 0),
			live: repo.key !== C,
			floors:
				repo.key === current
					? viewed.floors
					: Math.max(1, Math.round(Math.log2(stage.runs + 1) * 1.5)),
			sites: stage.sites,
			plot: hq.islands[repo.key],
			current: repo.key === current,
			here: isHere,
			...(folderOf(repo) ? { folder: folderOf(repo) } : {}),
		};
	});
	return {
		cities,
		viewing: current,
		here: here.key,
		hideRoutes: hq.hideRoutes,
		routes,
		bridges,
		groups,
		waiting: cities.reduce((sum, city) => sum + city.waiting, 0),
		running: cities.reduce((sum, city) => sum + city.running, 0),
	};
}

export const headquartersHandlers = {
	"headquarters.model": ({ city }) => {
		hq.viewing = city ?? W;
		const { incidents: _incidents, ...result } = model(hq.viewing);
		return result;
	},
	"headquarters.world": ({ city }) => ({ world: world(city) }),
	"headquarters.attention": () => ({ waiting: approvals.length }),
	"headquarters.decide": ({ requestId }) => {
		const before = approvals.length;
		approvals = approvals.filter((item) => item.requestId !== requestId);
		return { decided: approvals.length !== before };
	},
	"headquarters.dismissAway": () => {
		hq.awayGone = true;
		return { ok: true };
	},
	"headquarters.setStill": ({ value }) => {
		hq.still = value === true;
		return { ok: true };
	},
	"headquarters.setView": ({ value }) => {
		hq.view = value === "inside" ? "inside" : "outside";
		return { ok: true };
	},
	"headquarters.look": ({ value }) => {
		hq.look = cleanLook(value, hq.look);
		return { look: hq.look };
	},
	"headquarters.persona": ({ id, value }) => {
		hq.personas[String(id)] = cleanPersona(value);
		return { ok: true };
	},
	"headquarters.swap": ({ a, b }) => {
		hq.plots = swapPlots(hq.plots, a, b);
		return { ok: true };
	},
	"headquarters.districts": () => {
		hq.plots = groupPlots(SITES, hq.plots);
		return { ok: true };
	},
	"headquarters.autoLayout": () => {
		hq.plots = {};
		return { ok: true };
	},
	"headquarters.recover": ({ city, id }) => {
		const incident = model(city).incidents.find((item) => item.id === id);
		if (!incident) return { nav: null };
		if (incident.kind === "signin")
			return {
				nav: {
					route: "library",
					arg: { tab: "connectors", connector: id.slice("signin:".length) },
				},
			};
		if (incident.kind === "budget")
			return { nav: { route: "library", arg: { tab: "usage" } } };
		if (incident.kind === "failed") {
			// The preview's "service" reports the fix a moment later.
			setTimeout(() => hq.incidents.delete("failed"), 1500);
			return {
				nav: SITES.find((item) => item.id === incident.siteId)?.nav ?? null,
			};
		}
		return { nav: null };
	},
	"headquarters.memoryUrl": () => ({ opened: false }),
	"headquarters.follow": ({ sessionId }) => {
		const title =
			chats.find((chat) => chat.id === sessionId)?.title ?? "A chat";
		const running = chats.some(
			(chat) =>
				chat.id === sessionId &&
				(chat.status === "running" || chat.status === "waiting"),
		);
		if (!running)
			return {
				title,
				done: true,
				lines: ["Nothing is running in this chat right now"],
			};
		const runId = `follow-${sessionId}-${Date.now()}`;
		hq.follows.set(runId, Date.now());
		return { title, runId, done: false, lines: [] };
	},
	"headquarters.followEvents": ({ runId, cursor }) => {
		const started = hq.follows.get(runId) ?? Date.now();
		const reached = Math.min(
			FOLLOW_SCRIPT.length,
			Math.floor((Date.now() - started) / 2600) + 1,
		);
		return {
			lines: FOLLOW_SCRIPT.slice(cursor, reached),
			cursor: Math.max(cursor, reached),
			done: reached === FOLLOW_SCRIPT.length,
		};
	},
	"headquarters.islandMove": ({ key, plot }) => {
		const x = Number(plot?.x);
		const y = Number(plot?.y);
		if (!Number.isInteger(x) || !Number.isInteger(y)) return { moved: false };
		const taken = Object.entries(hq.islands).find(
			([other, spot]) => other !== key && spot.x === x && spot.y === y,
		);
		if (taken) hq.islands[taken[0]] = hq.islands[key];
		hq.islands[key] = { x, y };
		return { moved: true };
	},
	"headquarters.islandsAuto": () => {
		hq.islands = {};
		return { ok: true };
	},
	"headquarters.routes": ({ hidden }) => {
		hq.hideRoutes = hidden === true;
		return { ok: true };
	},
	"headquarters.cityLook": ({ key, value }) => {
		if (value) hq.looks[key] = value;
		else delete hq.looks[key];
		return { ok: true };
	},
};
