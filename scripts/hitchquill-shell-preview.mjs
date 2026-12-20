#!/usr/bin/env node
// A clickable preview of the business view's app shell, with made-up data.
//
//   node scripts/hitchquill-shell-preview.mjs [--port 4380]
//
// The screens are the extension's own pages (Headquarters, the chat list, a
// chat and the Library), loaded from apps/hitchquill-code/extension/media.
// A small stand-in host answers their messages with the sample data below,
// in place of the editor and the daemon. The top bar and footer use the
// editor's own top-bar stylesheet; the editor around them is left out.
// Nothing here reads real data: every chat, approval and task is invented.
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const extension = join(root, "apps/hitchquill-code/extension");
const media = join(extension, "media");
const shellDir = join(
	root,
	"vendor/code-oss/src/vs/workbench/browser/parts/titlebar",
);
const {
	cleanLook,
	cleanPersona,
	groupPlots,
	headquartersModel,
	historyFor,
	incidentsFor,
	memoriesFor,
	placeSites,
	swapPlots,
} = await import(join(extension, "src/headquartersLogic.ts"));
const {
	cityLook,
	cleanCityLook,
	detectPurpose,
	learnFromChats,
	placeIslands,
	PERSONAL_CITY,
	routesBetween,
} = await import(join(extension, "src/cityIdentity.ts"));
const { bridgesFor } = await import(join(extension, "src/cityActivity.ts"));
const portArg = process.argv.indexOf("--port");
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 4380;

// ---------- sample data (all invented) ----------

const now = Date.now();
const minutes = (n) => new Date(now - n * 60_000).toISOString();
const MODEL = "Auto";

const chats = [
	{
		id: "c-campaign",
		title: "Q3 campaign performance summary",
		status: "running",
		activity: "Reading the weekly export",
		updatedAt: minutes(1),
		preview: "Pulling the numbers for each region…",
		messages: [
			[
				"user",
				"Summarise how the Q3 campaigns did by region, with a short table.",
			],
			[
				"assistant",
				"Here is where things stand so far:\n\n| Region | Spend | Conversions | Cost per conversion |\n| --- | --- | --- | --- |\n| North | $42,300 | 1,912 | $22.12 |\n| South | $31,800 | 1,204 | $26.41 |\n| West | $27,150 | 1,388 | $19.56 |\n\nWest is the most efficient. I'm reading the weekly export now to check whether that held in September.",
			],
		],
	},
	{
		id: "c-newsletter",
		title: "Draft the partner newsletter",
		status: "waiting_approval",
		ask: "Wants to run a command",
		updatedAt: minutes(4),
		preview: "Ready to build the preview",
		messages: [
			[
				"user",
				"Draft this month's partner newsletter from the notes in the shared folder.",
			],
			[
				"assistant",
				"I've drafted it with three sections: product updates, upcoming webinars and a partner spotlight. I'd like to build a preview so you can see it as partners will.",
			],
		],
	},
	{
		id: "c-pricing",
		title: "Clean up the pricing spreadsheet",
		status: "completed",
		updatedAt: minutes(55),
		preview: "Removed 14 duplicate rows and fixed the currency column.",
		messages: [
			[
				"user",
				"The pricing sheet has duplicates and mixed currencies. Can you tidy it?",
			],
			[
				"assistant",
				"Done. I removed 14 duplicate rows, converted every price to USD and added a column with the original currency.",
			],
		],
	},
	{
		id: "c-research",
		title: "Research competitor launches",
		status: "completed",
		updatedAt: minutes(60 * 20),
		preview: "Five launches this quarter, summarised with links.",
		messages: [
			["user", "What did competitors launch this quarter?"],
			[
				"assistant",
				"Five launches stood out. The summary is in a canvas, with a link to each announcement.",
			],
		],
	},
	{
		id: "c-digest",
		title: "Weekly metrics digest",
		status: "completed",
		updatedAt: minutes(60 * 26),
		preview: "Traffic up 6%, sign-ups steady.",
		messages: [
			["user", "Send me the weekly metrics digest."],
			[
				"assistant",
				"Traffic is up 6% on last week and sign-ups are steady. Two pages lost rank; both are listed below.",
			],
		],
	},
	{
		id: "c-links",
		title: "Fix broken links on the help center",
		status: "idle",
		updatedAt: minutes(60 * 50),
		preview: "Found 9 broken links across 4 articles.",
		messages: [
			["user", "Find the broken links on the help center."],
			[
				"assistant",
				"I found 9 broken links across 4 articles. Want me to suggest replacements?",
			],
		],
	},
	{
		id: "o-launch",
		title: "Launch readiness review",
		status: "running",
		updatedAt: minutes(2),
		preview: "3 steps: checklist, copy review, sign-off",
		orchestrationParent: true,
		messages: [
			["user", "Check we're ready to launch the new onboarding flow."],
		],
	},
];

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

// Finished chats: each counts once towards the tower's floors.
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
const runs = runsFor(18);

const state = {
	theme: "dark",
	plain: false,
	still: false,
	view: "outside",
	libraryTab: "history",
	chat: "c-campaign",
	/** Headquarters' fixture: new, growing, busy or mature (GET /city/<name>). */
	city: "busy",
};

const statusOf = (chat) =>
	approvals.some((a) => a.sessionId === chat.id)
		? "waiting_approval"
		: chat.status === "waiting_approval"
			? "running"
			: chat.status;

// The city's buildings, and where each one opens.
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
const SITES = [
	site(
		"task:daily",
		"schedule",
		"Scheduled task",
		"Morning pipeline check",
		"Complete",
		"Every weekday at 8:00",
		22,
		{ route: "scheduled" },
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
		"Check the launch list, the onboarding copy and the sign-off note.",
		1,
		{ route: "orchestrations" },
		{
			sessionId: "o-launch",
			children: [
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
			],
		},
	),
	site(
		"cloud:smoke",
		"cloud",
		"Cloud task",
		"Integration smoke test",
		"Waiting",
		"Runs in the cloud",
		3,
		{ route: "library", tab: "activity" },
	),
	site(
		"task:weekly",
		"schedule",
		"Scheduled task",
		"Weekly metrics digest",
		"Paused",
		"Every Monday at 9:00",
		9,
		{ route: "scheduled" },
	),
	site(
		"agent:review",
		"agent",
		"Background agent",
		"Code reviewer",
		"Working",
		"Inspect the retry policy",
		0,
		{ route: "library", tab: "agents" },
	),
	site(
		"cloud:schema",
		"cloud",
		"Cloud task",
		"Validate warehouse schema",
		"Failed",
		"Runs in the cloud",
		1,
		{ route: "library", tab: "activity" },
	),
	site(
		"crew:quarter",
		"crew",
		"Orchestration",
		"Quarterly report pack",
		"Complete",
		"Pull the numbers, draft the summary and build the slides.",
		4,
		{ route: "orchestrations" },
		{ sessionId: "o-launch", children: [] },
	),
	site(
		"task:sync",
		"schedule",
		"Scheduled task",
		"Jira sync",
		"Complete",
		"Every hour",
		60,
		{ route: "scheduled" },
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
		{ route: "scheduled" },
		{ next: new Date(now + 2 * 86_400_000).toISOString() },
	),
	site(
		"cloud:nightly",
		"cloud",
		"Cloud task",
		"Nightly build",
		"Complete",
		"Runs in the cloud",
		30,
		{ route: "library", tab: "activity" },
	),
	site(
		"agent:docs",
		"agent",
		"Background agent",
		"Docs writer",
		"Complete",
		"Keeps the guides current",
		14,
		{ route: "library", tab: "agents" },
	),
	site(
		"task:cost",
		"schedule",
		"Scheduled task",
		"Cost limits",
		"Complete",
		"Every day at 18:00",
		40,
		{ route: "scheduled" },
		{ next: new Date(now + 5 * 3_600_000).toISOString() },
	),
];

// Each stage of the city: what is set up, how much is finished, what needs you.
const CITY = {
	new: { sites: 0, runs: 0, approvals: 0, folders: 0 },
	// Two and three storeys, a tall tower and the tallest it gets.
	two: { sites: 1, runs: 2, approvals: 0, folders: 1 },
	three: { sites: 2, runs: 8, approvals: 1, folders: 2 },
	tower: { sites: 9, runs: 200, approvals: 1, folders: 5 },
	skyline: { sites: 12, runs: 2000, approvals: 3, folders: 6 },
	growing: { sites: 2, runs: 6, approvals: 1, folders: 2 },
	busy: { sites: 7, runs: 60, approvals: 2, folders: 4 },
	mature: { sites: 12, runs: 600, approvals: 2, folders: 6 },
};
const FOLDERS = [
	{ id: "fd-mr", name: "MR Reviews" },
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

/** Headquarters' companion experiences in the preview: incidents the
 * person can switch on (GET /incidents/<kind>), a look, personas, plots and
 * a followed run fed from a script. */
const hq = {
	look: cleanLook({}),
	personas: {},
	plots: {},
	incidents: new Set(["signin", "budget"]),
	pushes: [],
	follow: undefined,
};
const FOLLOW_SCRIPT = [
	"Leaving the desk",
	"Reading checklist.md",
	"Visiting gitlab",
	"Reading the merge request",
	"Editing onboarding.md",
	"Writing the report",
	"Delivered the result",
];
/** Sample repositories for the world map. Their look is worked out from
 * these (invented) files and READMEs, exactly as the app does for real ones. */
const REPOS = [
	{
		key: "git:example.com/demo/workspace",
		name: "Workspace",
		here: true,
		facts: {
			files: [
				"src/review.ts",
				"src/server.ts",
				"api/routes.ts",
				"package.json",
			],
			dependencies: ["fastify", "pg", "@demo/ui-kit"],
			readme:
				"# Workspace\nThe review service and API behind the demo team's merge requests.",
		},
	},
	{
		key: "git:example.com/demo/harbour",
		name: "Harbour",
		stage: "busy",
		waiting: 1,
		running: 2,
		facts: {
			files: ["dags/daily.py", "models/orders.sql", "dbt_project.yml"],
			dependencies: ["apache-airflow", "pandas", "demo-models"],
			readme:
				"# Harbour\nA data pipeline that ingests events into the warehouse every night.",
		},
	},
	{
		key: "git:example.com/demo/studio",
		name: "Studio",
		stage: "growing",
		running: 1,
		provides: ["@demo/ui-kit"],
		facts: {
			files: ["src/App.tsx", "src/Button.tsx", "src/theme.css", "index.html"],
			dependencies: ["react", "vite", "tailwindcss"],
			readme:
				"# Studio\nThe design system and component library for our web app.",
		},
	},
	{
		key: "git:example.com/demo/lab",
		name: "Lab",
		stage: "tower",
		waiting: 2,
		running: 3,
		provides: ["demo-models"],
		facts: {
			files: ["train.py", "eval/run.py", "notebooks/explore.ipynb"],
			dependencies: ["torch", "transformers"],
			readme: "# Lab\nFine-tuning and evaluation for our language model.",
		},
	},
	{
		key: "git:example.com/demo/control",
		name: "Control",
		stage: "three",
		facts: {
			files: [
				"main.tf",
				"modules/vpc/main.tf",
				"charts/app/Chart.yaml",
				"k8s/deploy.yaml",
			],
			dependencies: [],
			readme: "# Control\nTerraform and Helm for the clusters.",
		},
	},
	{
		key: PERSONAL_CITY,
		name: "Personal",
		stage: "two",
		running: 0,
		facts: undefined,
		// Personal learns from its chats' titles, as the app does.
		chats: [
			"Draft the quarterly letter to the team",
			"Proofread the onboarding guide",
			"Write documentation for the expense policy",
			"Edit the handbook chapter on travel",
		],
	},
];
const world = {
	viewing: REPOS[0].key,
	plots: {},
	looks: {},
	hideRoutes: false,
};

function sampleRoutes() {
	return routesBetween(
		REPOS.map((repo) => ({
			key: repo.key,
			provides: repo.provides ?? [],
			uses: repo.facts?.dependencies ?? [],
		})),
	);
}

// Work between cities, as the app reads it from runs (all invented).
const W = "git:example.com/demo/workspace";
const S = "git:example.com/demo/studio";
const L = "git:example.com/demo/lab";
const H = "git:example.com/demo/harbour";
const C = "git:example.com/demo/control";
const SAMPLE_LANES = [
	{ from: W, to: S, kind: "work", threads: ["chat-ui"] },
	{ from: S, to: W, kind: "deliver", threads: ["chat-tokens"] },
	{ from: L, to: H, kind: "investigate", threads: ["chat-eval"] },
	{ from: W, to: C, kind: "orchestrate", threads: ["chat-release"] },
];
const SAMPLE_LOG = () => {
	const at = (minutes) => Date.now() - minutes * 60_000;
	return {
		[`${W}>${S}`]: {
			count: 37,
			lastAt: at(4),
			chats: [
				{
					threadId: "chat-ui",
					title: "Move the review page to the new buttons",
					at: at(4),
				},
				{ threadId: "chat-forms", title: "Fix the form spacing", at: at(300) },
			],
		},
		[`${S}>${W}`]: {
			count: 6,
			lastAt: at(1),
			chats: [
				{
					threadId: "chat-tokens",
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
					threadId: "chat-eval",
					title: "Find the events the evaluation needs",
					at: at(2),
				},
			],
		},
		[`${C}>${H}`]: {
			count: 2,
			lastAt: at(60 * 24 * 40),
			chats: [
				{
					threadId: "chat-old",
					title: "Size the warehouse cluster",
					at: at(60 * 24 * 40),
				},
			],
		},
	};
};

function worldMessage() {
	const here = REPOS.find((repo) => repo.here);
	const plots = placeIslands(
		REPOS.map((repo) => repo.key),
		world.plots,
		here.key,
	);
	world.plots = plots;
	const model = hqModel().model;
	const cities = REPOS.map((repo) => {
		const purpose = repo.facts
			? detectPurpose(repo.facts)
			: repo.chats
				? { ...learnFromChats(repo.chats), purpose: "personal" }
				: undefined;
		const fallback = cityLook(repo.key, purpose);
		const look = world.looks[repo.key]
			? cleanCityLook(world.looks[repo.key], fallback)
			: fallback;
		const stage = CITY[repo.stage ?? state.city] ?? CITY.busy;
		const current = repo.key === world.viewing;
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
			worktrees: repo.here ? 2 : 0,
			running: current ? model.working.length : (repo.running ?? 0),
			waiting: current ? model.needs.length : (repo.waiting ?? 0),
			live: repo.key !== "git:example.com/demo/control",
			floors: current
				? model.floors
				: Math.max(1, Math.round(Math.log2(stage.runs + 1) * 1.5)),
			sites: stage.sites,
			plot: plots[repo.key],
			current,
			here: Boolean(repo.here),
		};
	});
	return {
		type: "world",
		world: {
			cities,
			viewing: world.viewing,
			here: here.key,
			hideRoutes: world.hideRoutes,
			routes: sampleRoutes(),
			bridges: bridgesFor({
				routes: sampleRoutes(),
				log: SAMPLE_LOG(),
				lanes: SAMPLE_LANES,
				cities: REPOS.map((repo) => repo.key),
				now: Date.now(),
			}),
			waiting: cities.reduce((sum, city) => sum + city.waiting, 0),
			running: cities.reduce((sum, city) => sum + city.running, 0),
		},
	};
}

function hqModel() {
	const viewing = REPOS.find((repo) => repo.key === world.viewing);
	const stage = viewing?.here
		? (CITY[state.city] ?? CITY.busy)
		: (CITY[viewing?.stage] ?? CITY.busy);
	const placement = placeSites(
		SITES.slice(0, stage.sites).map(({ nav: _nav, ...item }) => item),
		hq.plots,
	);
	hq.plots = placement.plots;
	// Buildings past the first four went up over the last month.
	const placed = placement.sites.map((item, i) =>
		i < 4 ? item : { ...item, born: now - (30 - i * 3) * 86_400_000 },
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
							url: "https://gitlab.example.com/demo/-/merge_requests/1",
						},
					]
				: [],
	}));
	const titles = new Map(chats.map((chat) => [chat.id, chat.title]));
	const incidents = incidentsFor({
		mcps: hq.incidents.has("signin")
			? [
					{
						id: "gitlab",
						enabled: true,
						health: { state: "auth_required", lastError: "401 Unauthorized" },
					},
				]
			: [],
		failed: hq.incidents.has("ratelimit")
			? [
					{
						threadId: "c-digest",
						error: "429 Too Many Requests",
						updatedAt: new Date(now - 600_000).toISOString(),
					},
				]
			: [],
		sites: placed.map((item) =>
			hq.incidents.has("failed") && item.id === "task:daily"
				? { ...item, state: "Failed" }
				: item,
		),
		titles,
		...(hq.incidents.has("runner")
			? { cloudOffline: { since: new Date(now - 900_000).toISOString() } }
			: {}),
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
	});
	return {
		type: "model",
		model: headquartersModel({
			approvals: approvals.slice(
				0,
				viewing?.here ? stage.approvals : (viewing?.waiting ?? 0),
			),
			chats: (stage.sites || stage.runs ? chats : []).map((chat) => ({
				id: chat.id,
				title: chat.title,
				updatedAt: chat.updatedAt,
				isRunning: statusOf(chat) === "running",
			})),
			runs: runsFor(stage.runs),
			now: Date.now(),
			name: "Alex Morgan",
			sites: placed,
			folders: FOLDERS.slice(0, stage.folders),
			membership: MEMBERSHIP,
			failedAt: stage.runs ? [minutes(70)] : [],
			failedRuns:
				stage.runs && chats[1]
					? [{ threadId: chats[1].id, at: minutes(70) }]
					: [],
			...(stage.runs && !state.awayGone
				? { lastVisit: Date.now() - 8 * 3_600_000 }
				: {}),
		}),
		workspace: "Demo workspace",
		plain: state.plain,
		still: state.still,
		view: state.view,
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
			look: hq.look,
			personas: hq.personas,
			finishedOvernight: stage.runs ? 2 : 0,
		},
	};
}

function miniState() {
	const stage = CITY[state.city] ?? CITY.busy;
	const model = hqModel().model;
	return {
		type: "mini",
		title: hq.look.title || "Demo workspace",
		running: model.working.length,
		waiting: Math.min(stage.approvals, approvals.length),
		floors: model.floors,
		still: state.still,
		pinned: true,
		canPin: true,
	};
}

/** The cities as the composer's picker and the chat list's groups see them. */
function cityChoices() {
	return REPOS.map((repo) => {
		const purpose = repo.facts ? detectPurpose(repo.facts) : undefined;
		const fallback = cityLook(repo.key, purpose);
		const look = world.looks[repo.key]
			? cleanCityLook(world.looks[repo.key], fallback)
			: fallback;
		return {
			key: repo.key,
			name: repo.name,
			accent: look.palette.accent,
			primary: `/demo/${repo.name.toLowerCase()}`,
			personal: repo.key === PERSONAL_CITY,
		};
	});
}

// Other cities' chats in the one central list (all invented).
const CITY_CHATS = {
	[S]: [
		["sc-1", "Check which pages use the old colours", 3, "running"],
		["sc-2", "Tidy the button sizes", 60 * 5],
		["sc-3", "Write the release notes for the new kit", 60 * 26],
	],
	[H]: [
		["hc-1", "Why the nightly load ran slow", 12, "waiting"],
		["hc-2", "Add a check for empty files", 60 * 30],
	],
	[L]: [["lc-1", "Compare the two scoring runs", 60 * 3]],
	[PERSONAL_CITY]: [
		["pc-1", "Plan the team offsite", 60 * 2],
		["pc-2", "Summarise the reading list", 60 * 50],
	],
};

function navigatorSessions() {
	const choices = cityChoices();
	const here = choices.find((city) => city.key === W);
	const others = choices
		.filter((city) => city.key !== W)
		.map((city) => ({
			...city,
			live: city.key !== C,
			more: 0,
			...(city.key === C ? { locked: true } : {}),
		}));
	const foreign = Object.entries(CITY_CHATS).flatMap(([city, list]) =>
		list.map(([id, title, ago, status]) => ({
			id,
			sessionId: id,
			title,
			status: status === "waiting" ? "waiting_approval" : (status ?? "idle"),
			activityAt: minutes(ago),
			updatedAt: minutes(ago),
			createdAt: minutes(ago),
			city,
			foreign: true,
			preview: "",
		})),
	);
	return {
		type: "sessions",
		edition: "business",
		shell: true,
		cities: { here, others },
		folders: [
			{
				id: "f-launch",
				name: "Launch readiness review",
				kind: "orchestration",
				parentSessionId: "o-launch",
			},
		],
		orchestrations: [
			{
				id: "f-launch",
				title: "Launch readiness review",
				parentSessionId: "o-launch",
				children: [
					{
						id: "s-1",
						title: "Go through the launch checklist",
						status: "completed",
					},
					{ id: "s-2", title: "Review the onboarding copy", status: "running" },
					{ id: "s-3", title: "Prepare the sign-off note", status: "queued" },
				],
			},
		],
		folderEnabled: true,
		pinned: ["c-campaign"],
		connection: "connected",
		detail: "",
		items: chats
			.map((chat) => ({
				id: chat.id,
				sessionId: chat.id,
				title: chat.title,
				status: statusOf(chat),
				ask: approvals.find((a) => a.sessionId === chat.id)?.reason,
				activity: chat.activity,
				model: MODEL,
				mode: "agent",
				preview: chat.preview,
				activityAt: chat.updatedAt,
				updatedAt: chat.updatedAt,
				createdAt: chat.updatedAt,
				open: chat.id === state.chat,
				orchestrationParent: chat.orchestrationParent,
				folderId: chat.orchestrationParent ? "f-launch" : undefined,
			}))
			.concat(foreign),
	};
}

const LIBRARY = {
	history: () => ({
		roots: [
			{
				kind: "folder",
				id: "f-marketing",
				title: "Marketing",
				children: chats
					.filter((c) =>
						["c-campaign", "c-newsletter", "c-research"].includes(c.id),
					)
					.map(historyNode),
			},
			...chats
				.filter(
					(c) => !["c-campaign", "c-newsletter", "c-research"].includes(c.id),
				)
				.map(historyNode),
		],
		query: "",
		foldersAvailable: true,
	}),
	skills: () => ({
		daemonRunning: true,
		skills: [
			[
				"brand-voice",
				"Brand voice",
				"Writes in the company's tone, with its words to use and avoid.",
			],
			[
				"spreadsheet-tidy",
				"Spreadsheet tidy-up",
				"Finds duplicates, mixed formats and empty rows in a sheet.",
			],
			[
				"meeting-notes",
				"Meeting notes",
				"Turns rough notes into decisions, owners and next steps.",
			],
			[
				"report-charts",
				"Report charts",
				"Draws clear charts for a report from a table.",
			],
		].map(([id, name, description], i) => ({
			id,
			name,
			description,
			enabled: i !== 3,
			trusted: true,
			status: "ok",
			source: "workspace",
		})),
	}),
	connectors: () => ({
		edition: "business",
		signedIn: true,
		daemonRunning: true,
		entries: [
			["c-docs", "Documents", "Search and read the team's shared documents."],
			["c-calendar", "Calendar", "See free time and schedule meetings."],
			[
				"c-tickets",
				"Tickets",
				"Read and update tickets in the team's tracker.",
			],
			["c-analytics", "Analytics", "Query traffic and campaign numbers."],
		].map(([id, name, description], i) => ({
			id,
			name,
			description,
			enabled: i !== 2,
			installed: i !== 2,
			status: i === 3 ? "needs_auth" : "ok",
		})),
		// The connected copies of the catalog entries (the last needs a sign-in).
		servers: [
			["c-docs", "connected", ["search", "read"]],
			["c-calendar", "connected", ["free_time", "schedule"]],
			["c-analytics", "auth-required", []],
		].map(([id, serverState, tools]) => ({
			id: `catalog-${id}`,
			name: id,
			state: serverState,
			tools: tools.map((name) => ({ name })),
			provenance: "catalog",
		})),
	}),
	canvases: () => ({
		repos: [],
		madeInChats: [
			{
				path: "reports/competitor-launches-q3.canvas",
				title: "Competitor launches, Q3",
				kind: "canvas",
				action: "created",
				at: now - 60 * 60_000 * 20,
			},
			{
				path: "reports/q3-campaign-summary.md",
				title: "Q3 campaign summary",
				kind: "document",
				action: "updated",
				at: now - 60 * 60_000,
			},
		],
		artifacts: [],
		artifactsSupported: false,
		publishSupported: false,
	}),
	activity: () => ({
		approvals: approvals.map((a) => ({
			...a,
			title: chats.find((c) => c.id === a.sessionId)?.title,
		})),
		tasks: [],
		processes: [],
		health: {
			connected: true,
			chats: [],
			problems: [],
			memory: { heapUsedMb: 182, heapLimitMb: 4096 },
			uptimeMs: 3 * 60 * 60_000,
		},
	}),
	scheduled: () => ({
		tasks: [
			scheduled(
				"t-digest",
				"Weekly metrics digest",
				"Every Monday at 9:00",
				60 * 26,
				"completed",
			),
			scheduled(
				"t-links",
				"Check the help center for broken links",
				"Every day at 7:00",
				60 * 5,
				"completed",
			),
			scheduled(
				"t-budget",
				"Budget pacing check",
				"Every weekday at 16:00",
				60 * 22,
				"failed",
				false,
			),
		],
		canCloud: false,
		cloudUnavailable: "Cloud tasks are not set up in this preview.",
		timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		folders: [],
		chats: [],
		chatFolders: [],
		models: [],
	}),
	memory: () => ({
		enabled: true,
		allowed: true,
		own: {
			chars: 412,
			limit: 4000,
			rules:
				"Write in plain English.\nUse US dollars in every table.\nKeep summaries under 200 words.",
		},
		accepted: [],
		suggestions: [],
	}),
	orchestrations: () => ({
		items: [
			{
				id: "f-launch",
				title: "Launch readiness review",
				objective:
					"Check the launch list, the onboarding copy and the sign-off note.",
				status: "running",
				steps: 3,
				done: 1,
				stopped: false,
				startedAt: minutes(42),
				parentSessionId: "o-launch",
				children: [
					{
						id: "c-research",
						title: "Check the launch list",
						status: "completed",
						held: false,
						after: [],
					},
					{
						id: "c-campaign",
						title: "Rewrite the onboarding copy",
						status: "running",
						held: false,
						after: ["Check the launch list"],
					},
					{
						id: "c-newsletter",
						title: "Draft the sign-off note",
						status: "queued",
						held: true,
						after: ["Rewrite the onboarding copy"],
					},
				],
				full: launchFull(),
			},
			{
				id: "f-quarter",
				title: "Quarterly report pack",
				objective: "Pull the numbers, draft the summary and build the slides.",
				status: "completed",
				steps: 4,
				done: 4,
				stopped: false,
				startedAt: minutes(60 * 26),
				parentSessionId: "o-launch",
				children: [
					{
						id: "c-digest",
						title: "Pull the numbers",
						status: "completed",
						held: false,
						after: [],
					},
					{
						id: "c-pricing",
						title: "Draft the summary",
						status: "completed",
						held: false,
						after: ["Pull the numbers"],
					},
					{
						id: "c-links",
						title: "Build the slides",
						status: "completed",
						held: false,
						after: ["Draft the summary"],
					},
					{
						id: "c-research",
						title: "Check the figures",
						status: "completed",
						held: false,
						after: ["Build the slides"],
					},
				],
			},
			{
				id: "f-vendors",
				title: "Vendor comparison",
				objective:
					"Compare three vendors on price, support and contract terms.",
				status: "waiting_approval",
				steps: 3,
				done: 2,
				stopped: false,
				startedAt: minutes(60 * 3),
				parentSessionId: "o-launch",
				children: [
					{
						id: "c-pricing",
						title: "Price comparison",
						status: "completed",
						held: false,
						after: [],
					},
					{
						id: "c-research",
						title: "Support quality",
						status: "completed",
						held: false,
						after: [],
					},
					{
						id: "c-links",
						title: "Contract terms",
						status: "waiting_approval",
						held: false,
						after: [],
					},
					{
						id: "c-digest",
						title: "Recommendation",
						status: "queued",
						held: true,
						after: ["Price comparison", "Support quality", "Contract terms"],
					},
					{
						id: "c-newsletter",
						title: "Share with finance",
						status: "queued",
						held: true,
						after: ["Recommendation"],
					},
					{
						id: "c-campaign",
						title: "Sign the contract",
						status: "queued",
						held: true,
						after: ["Share with finance"],
					},
				],
			},
		],
	}),
	usage: () => ({}),
	notifications: () => ({
		style: "quiet",
		events: { finished: true, needs: true, failed: true },
	}),
	feedback: () => ({ signedIn: false, items: [] }),
};

function historyNode(chat) {
	return {
		kind: "session",
		id: chat.id,
		title: chat.title,
		updatedAt: chat.updatedAt,
		messages: chat.messages.length,
		model: MODEL,
		mode: "agent",
		sideChat: false,
		fork: false,
		interrupted: false,
		children: [],
	};
}

function scheduled(id, name, when, lastMinutes, status, enabled = true) {
	const last = {
		id: `${id}-run`,
		taskId: id,
		slot: minutes(lastMinutes),
		startedAt: minutes(lastMinutes),
		finishedAt: minutes(lastMinutes - 3),
		kind: "scheduled",
		status,
		...(status === "failed"
			? { reason: "The analytics connector needs signing in again." }
			: {}),
	};
	return {
		id,
		name,
		prompt: `${name}.`,
		folder: "",
		folderName: "No project",
		place: "computer",
		schedule: { kind: "text", text: when },
		when,
		next: new Date(now + 60 * 60_000 * 9).toISOString(),
		enabled,
		permissions: "read-only",
		chatMode: "new",
		last,
		runs: [last],
		...(enabled ? {} : { pausedReason: "Paused after the last run failed." }),
	};
}

// ---------- the stand-in host ----------

// The cloud task page's made-up run: its row and its log, in the worker's format.
const CLOUD_MODELS = [
	{ id: "opus", label: "Opus" },
	{ id: "sonnet", label: "Sonnet" },
	{ id: "haiku", label: "Haiku" },
];
const CLOUD_TASK = {
	id: "ct-nightly",
	title: "Nightly dependency review",
	status: "running",
	label: "Needs you",
	state: "running",
	live: true,
	branch: "hitchquill/941a517f",
	branchUrl: "https://example.invalid/branch",
	mergeRequestUrl: "https://example.invalid/mr",
	mergeTarget: "main",
	createdAt: minutes(18),
	updatedAt: minutes(1),
	spend: "$4.20 of $50",
	hidden: false,
	model: "opus",
	cancelling: false,
	terminal: true,
	approval: {
		requestId: "ap-1",
		summary: "npm audit fix --dry-run",
		always: "npm audit fix",
	},
	activity: [{ at: minutes(1), text: "Waiting for approval" }],
	subAgents: { started: 1, running: 1, waiting: 0 },
};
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
	at: minutes(18 - Math.min(17, index)),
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
	at: minutes(18 - index),
	text: `${text}\n`,
}));

function hostReplies(screen, message) {
	const type = message?.type;
	if (screen === "cloudtask") {
		const taskMessage = () => ({
			type: "task",
			task: CLOUD_TASK,
			models: CLOUD_MODELS,
		});
		if (type === "ready") return { replies: [taskMessage()] };
		if (type === "act" && message.kind === "model") {
			if (CLOUD_MODELS.some((model) => model.id === message.modelId))
				CLOUD_TASK.model = message.modelId;
			return { replies: [taskMessage()] };
		}
		if (type === "readLog") {
			const chunks = message.stream === "pod" ? POD_LOG : CLOUD_LOG;
			const after = Number(message.after ?? 0);
			const page = chunks.filter((chunk) => chunk.seq > after);
			return {
				replies: [
					{
						type: "logPage",
						reqId: message.reqId,
						stream: message.stream,
						chunks: page,
						next: chunks.length,
						first: 1,
						truncated: false,
					},
				],
			};
		}
		return { replies: [] };
	}
	if (screen === "mini") {
		if (type === "ready" || type === "pin") return { replies: [miniState()] };
		if (type === "expand" || type === "decisions")
			return { replies: [], nav: { route: "headquarters" } };
		return { replies: [] };
	}
	if (screen === "headquarters") {
		if (type === "ready") return { replies: [hqModel(), worldMessage()] };
		if (type === "__poll") return { replies: hq.pushes.splice(0) };
		if (type === "enterCity") {
			const repo = REPOS.find((item) => item.key === message.key);
			world.viewing = repo ? repo.key : REPOS[0].key;
			return { replies: [hqModel(), worldMessage()] };
		}
		if (type === "leaveCity") {
			world.viewing = REPOS[0].key;
			return { replies: [hqModel(), worldMessage()] };
		}
		if (type === "islandMove") {
			const x = Number(message.plot?.x);
			const y = Number(message.plot?.y);
			if (Number.isInteger(x) && Number.isInteger(y)) {
				const taken = Object.entries(world.plots).find(
					([key, plot]) => key !== message.key && plot.x === x && plot.y === y,
				);
				if (taken) world.plots[taken[0]] = world.plots[message.key];
				world.plots[message.key] = { x, y };
			}
			return { replies: [worldMessage()] };
		}
		// A chat named on a bridge: the sample chats are not real ones, so the
		// Workspace opens on its list.
		if (type === "openCityChat") return { nav: { route: "workspace" } };
		if (type === "routes") {
			world.hideRoutes = message.hidden === true;
			return { replies: [worldMessage()] };
		}
		if (type === "islandsAuto") {
			world.plots = {};
			return { replies: [worldMessage()] };
		}
		if (type === "worldRefresh") return { replies: [worldMessage()] };
		if (type === "cityLook") {
			if (message.value) world.looks[message.key] = message.value;
			else delete world.looks[message.key];
			return { replies: [worldMessage()] };
		}
		if (type === "mini") return { replies: [], nav: { popup: "mini" } };
		if (type === "recover") {
			const kind = String(message.id).split(":")[0];
			// The preview's "service" confirms the fix a moment later.
			setTimeout(() => {
				hq.incidents.delete(kind);
				hq.pushes.push(hqModel());
			}, 1500);
			return { replies: [] };
		}
		if (type === "usage") return { nav: { route: "library", tab: "usage" } };
		if (type === "look") {
			hq.look = cleanLook(message.value, hq.look);
			return { replies: [hqModel()] };
		}
		if (type === "persona") {
			hq.personas[String(message.id)] = cleanPersona(message.value);
			return { replies: [hqModel()] };
		}
		if (type === "swap") {
			hq.plots = swapPlots(hq.plots, message.a, message.b);
			return { replies: [hqModel()] };
		}
		if (type === "districts") {
			hq.plots = groupPlots(SITES, hq.plots);
			return { replies: [hqModel()] };
		}
		if (type === "autoLayout") {
			hq.plots = {};
			return { replies: [hqModel()] };
		}
		if (type === "follow") {
			if (hq.follow) clearInterval(hq.follow);
			const lines = [];
			const sessionId = message.sessionId;
			const title =
				chats.find((chat) => chat.id === sessionId)?.title ?? "A chat";
			const push = () =>
				hq.pushes.push({
					type: "follow",
					sessionId,
					title,
					lines: [...lines],
					done: lines.length === FOLLOW_SCRIPT.length,
				});
			hq.follow = setInterval(() => {
				lines.push(FOLLOW_SCRIPT[lines.length]);
				push();
				if (lines.length === FOLLOW_SCRIPT.length) clearInterval(hq.follow);
			}, 2600);
			return { replies: [] };
		}
		if (type === "unfollow") {
			if (hq.follow) clearInterval(hq.follow);
			return { replies: [] };
		}
		if (type === "memoryUrl") return { replies: [] };
		if (type === "decide") {
			approvals = approvals.filter((a) => a.requestId !== message.requestId);
			return { replies: [hqModel()], refresh: true };
		}
		if (type === "plain") state.plain = message.value === true;
		if (type === "still") state.still = message.value === true;
		if (type === "view")
			state.view = message.value === "inside" ? "inside" : "outside";
		if (["plain", "still", "view"].includes(type))
			return { replies: [hqModel()] };
		if (type === "open")
			return { nav: { route: "workspace", chat: message.sessionId } };
		if (type === "newChat" || type === "workspace")
			return { nav: { route: "workspace" } };
		if (type === "activity")
			return { nav: { route: "library", tab: "activity" } };
		if (type === "orchestrations") return { nav: { route: "orchestrations" } };
		if (type === "building")
			return { nav: SITES.find((item) => item.id === message.id)?.nav };
		if (type === "create")
			return {
				nav:
					message.kind === "schedule"
						? { route: "scheduled" }
						: message.kind === "orchestration"
							? { route: "orchestrations" }
							: message.kind === "agent"
								? { route: "library", tab: "agents" }
								: { route: "workspace" },
			};
		if (type === "dismissAway") {
			state.awayGone = true;
			return { replies: [hqModel()] };
		}
	}
	if (screen === "navigator") {
		if (type === "ready") return { replies: [navigatorSessions()] };
		if (type === "new" || type === "newChatInCity") {
			state.newCity = typeof message.key === "string" ? message.key : W;
			return { nav: { route: "workspace", chat: "new" } };
		}
		if (type === "open" || type === "openSide") {
			const id = message.id ?? message.sessionId;
			return { nav: { route: "workspace", chat: id } };
		}
		if (type === "library")
			return { nav: { route: "library", tab: message.tab } };
		if (type === "orchestrationBoard" || type === "openOrchestration")
			return { nav: { route: "workspace", chat: "o-launch" } };
	}
	if (LIBRARY_SCREENS.includes(screen)) {
		// Orchestrations and Scheduled are the Library's section as a page of its own.
		const page = screen === "library" ? undefined : screen;
		if (type === "ready")
			return {
				replies: [
					{
						type: "edition",
						edition: "business",
						server: true,
						shell: true,
						page,
					},
					{ type: "signedIn", value: true },
					{ type: "tab", tab: page ?? state.libraryTab },
					libraryData(page ?? state.libraryTab),
				],
			};
		if (type === "tab" || type === "refresh") {
			const tab = page ?? message.tab ?? message.section ?? state.libraryTab;
			if (!page) state.libraryTab = tab;
			return { replies: [libraryData(tab)] };
		}
		// The map page's buttons are the full orchestration tab's: a chat opens.
		if (type === "action" && message.action === "orchestrationMessage") {
			const sent = message.message ?? {};
			if (sent.type === "openChat" || sent.type === "openParent")
				return {
					nav: {
						route: "workspace",
						chat: sent.sessionId ?? "o-launch",
					},
				};
			return { replies: [] };
		}
		if (type === "action" && message.action === "openOrchestration")
			return { nav: { route: "workspace", chat: "o-launch" } };
		if (
			type === "action" &&
			(message.action === "newOrchestration" ||
				message.action === "newOrchestrationFromTemplate")
		)
			return { nav: { route: "workspace" } };
		if (
			type === "action" &&
			(message.action === "openSession" ||
				message.action === "scheduledOpenChat")
		)
			return { nav: { route: "workspace", chat: message.sessionId } };
		if (type === "action" && message.action === "open")
			return {
				nav: { route: "workspace", chat: message.id ?? message.sessionId },
			};
	}
	if (screen === "chat" && type === "ready") return { replies: chatReplies() };
	// The chat's ⋯: the app's own rows, as a dropdown under the button.
	if (screen === "chat" && type === "chatActions")
		return { replies: [{ type: "chatActionsMenu", items: chatActions(true) }] };
	// A row of the ⋯: the questions the app asks, over the window.
	if (screen === "chat" && type === "runChatAction") {
		if (message.command === "hitchquill.renameCurrentChat")
			return {
				notice: "In the app the name becomes editable right in the chat list.",
			};
		if (message.command === "hitchquill.rememberInChat")
			return {
				ask: {
					kind: "input",
					title: "Remember this",
					prompt: "HitchQuill keeps it in Memory and uses it in later chats.",
					value:
						"Pacing reports compare against the weekly export, not the daily one.",
					accept: "Remember",
				},
			};
		if (message.command === "hitchquill.deleteCurrentChat")
			return {
				ask: {
					kind: "choice",
					title: "Delete “Q3 campaign performance summary”?",
					prompt:
						"The chat it was made from is not affected. You can undo for 30 seconds.",
					tone: "warning",
					buttons: ["Delete"],
				},
			};
		const row = chatActions(true).find(
			(item) => item.command === message.command,
		);
		return {
			notice:
				(row?.label ?? "That") +
				" opens in the app; it is not part of this preview.",
		};
	}
	if (screen === "chat" && type === "moveToCity") {
		// The real app starts the chat in that city's own window of chats.
		state.newCity = typeof message.key === "string" ? message.key : W;
		return { replies: [cityChipReply()] };
	}
	if (screen === "review" && type === "ready")
		return { replies: [reviewReply()] };
	return { replies: [] };
}

/** Everything the full orchestration tab shows for the launch review: a step
 * asking a question, a report, steers, models, what it has cost and a step
 * the plan named that has no chat yet. Made up. */
function launchFull() {
	const list = { id: "c-research", title: "Check the launch list" };
	const copy = { id: "c-campaign", title: "Rewrite the onboarding copy" };
	return {
		id: "f-launch",
		title: "Launch readiness review",
		objective:
			"Check the launch list, the onboarding copy and the sign-off note.",
		parentSessionId: "o-launch",
		parentStatus: "running",
		parentModel: "claude-sonnet-5-5",
		childModels: { mode: "parent-picks" },
		startedAt: minutes(42),
		budgetUsd: 5,
		plannedSteps: [
			{ title: "Check the launch list" },
			{
				title: "Rewrite the onboarding copy",
				after: ["Check the launch list"],
			},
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
				{ id: "c-research", cost: { spentUsd: 0.58 } },
				{ id: "c-campaign", cost: { spentUsd: 0.53 } },
			],
		},
		children: [
			{
				...list,
				status: "completed",
				model: "claude-haiku-5-5",
				updatedAt: minutes(31),
				runStartedAt: minutes(41),
				runEndedAt: minutes(31),
				worktreePath: "/work/launch/.worktrees/check-the-launch-list",
				after: [],
				report:
					"**Outcome**\n\nThe launch list is complete apart from two items.\n\n**Still to do**\n\n1. The pricing page has no FAQ yet\n2. Support has not seen the new plan names\n\n**Checked**\n\n- Release notes: ready\n- Status page: ready",
			},
			{
				...copy,
				status: "needs_input",
				model: "claude-sonnet-5-5",
				updatedAt: minutes(2),
				activity: "Rewriting the welcome email",
				after: [list],
				worktreePath: "/work/launch/.worktrees/rewrite-the-onboarding-copy",
				question: {
					runId: "r-copy",
					requestId: "q-tone",
					text: "Should the welcome email keep the friendly tone of the old one, or match the shorter style of the new product pages?",
					options: ["Keep it friendly", "Match the product pages"],
				},
				steers: [
					{
						at: minutes(12),
						from: "you",
						text: "Use the new plan names everywhere.",
					},
					{
						at: minutes(11),
						from: "parent",
						text: "The person wants the new plan names in every email.",
					},
				],
				preview: "Rewrote the first two emails; asking about the tone.",
			},
			{
				id: "c-newsletter",
				title: "Draft the sign-off note",
				status: "queued",
				held: true,
				after: [copy],
			},
		],
	};
}

const LIBRARY_SCREENS = ["library", "orchestrations", "scheduled"];

// What each chat made, for Review's Made for you tab.
const MADE = {
	"c-campaign": [
		["presentation", "Q3 campaign summary", "q3-campaign-summary.pptx", 8],
		["spreadsheet", "Campaign results by channel", "campaign-results.xlsx", 9],
		["page", "Campaign one-pager", "campaign-one-pager.html", 12, true],
	],
	"c-newsletter": [
		["document", "Partner newsletter draft", "newsletter.docx", 6],
	],
	"c-pricing": [["spreadsheet", "Pricing comparison", "pricing.xlsx", 30]],
	"o-launch": [["document", "Launch sign-off note", "sign-off.docx", 20]],
};

function reviewReply() {
	const chat = chats.find((c) => c.id === state.chat) ?? chats[0];
	return {
		type: "review",
		business: true,
		following: true,
		snapshot: {
			sessionId: chat.id,
			title: chat.title,
			state: statusOf(chat),
			deliverables: (MADE[chat.id] ?? []).map(
				([kind, title, path, ago, shared], index) => ({
					id: `${chat.id}-made-${index}`,
					kind,
					title,
					path: `/Users/alex/Documents/${path}`,
					at: Date.now() - ago * 60_000,
					action: "created",
					...(shared
						? {
								shared: "https://pages.example.org/campaign",
								sharedAt: Date.now() - ago * 60_000,
							}
						: {}),
				}),
			),
		},
	};
}

function libraryData(tab) {
	const make = LIBRARY[tab];
	return { type: "data", section: tab, data: make ? make() : {} };
}

/** The composer's project chip: a new chat can still go anywhere. */
function cityChipReply() {
	const choices = cityChoices();
	const fresh = state.chat === "new";
	const key = fresh ? (state.newCity ?? W) : W;
	return {
		type: "cityChip",
		current: choices.find((city) => city.key === key),
		choices,
		canMove: fresh,
	};
}

const NEW_CHAT = { id: "new", title: "New chat", messages: [] };

function chatReplies() {
	const chat =
		state.chat === "new"
			? NEW_CHAT
			: (chats.find((c) => c.id === state.chat) ?? chats[0]);
	const replies = [{ type: "reset" }, cityChipReply()];
	for (const [i, [role, text]] of chat.messages.entries())
		replies.push({
			type: "history",
			id: `${chat.id}-${i}`,
			role,
			text,
			createdAt: minutes(10 - i),
		});
	return replies;
}

// ---------- pages ----------

function themeVariables(theme) {
	const file =
		theme === "light" ? "hitchquill-light.json" : "hitchquill-soft-dark.json";
	const json = JSON.parse(readFileSync(join(media, file), "utf8"));
	const vars = Object.entries(json.colors)
		.map(([key, value]) => `--vscode-${key.replaceAll(".", "-")}: ${value};`)
		.join("\n");
	return `:root {\n${vars}\n--vscode-font-family: "Hanken Grotesk", -apple-system, system-ui, sans-serif;\n--vscode-font-size: 13px;\n--vscode-font-weight: normal;\n--vscode-editor-font-family: "SF Mono", Menlo, monospace;\n--vscode-editor-font-size: 12px;\n}\nhtml, body { margin: 0; }`;
}

// The stand-in for the editor's webview host, loaded before each page's script.
const HOST_JS = `
const screen = document.currentScript.dataset.screen;
const theme = document.currentScript.dataset.theme;
document.documentElement.classList.add(theme === "light" ? "vscode-light" : "vscode-dark");
addEventListener("DOMContentLoaded", () =>
	document.body.classList.add(theme === "light" ? "vscode-light" : "vscode-dark"));
let saved;
try { saved = JSON.parse(sessionStorage.getItem("state:" + screen) || "null"); } catch {}
window.acquireVsCodeApi = () => ({
	getState: () => saved,
	setState: (value) => { saved = value; sessionStorage.setItem("state:" + screen, JSON.stringify(value)); return value; },
	postMessage: async (message) => {
		const response = await fetch("/rpc/" + screen, { method: "POST", body: JSON.stringify(message ?? null) });
		const { replies = [], nav, refresh, ask, notice } = await response.json();
		for (const reply of replies) window.postMessage(reply, "*");
		if (nav || refresh || ask || notice) parent.postMessage({ preview: true, nav, refresh, ask, notice }, "*");
	},
});
addEventListener("message", (event) => {
	if (event.data?.previewReload) location.reload();
});
// Messages the extension would send on its own (a followed run, a fixed
// incident) are collected here.
if (screen === "headquarters")
	setInterval(() => window.acquireVsCodeApi().postMessage({ type: "__poll" }), 1200);
`;

function page(screen, theme, head, body) {
	return `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>${themeVariables(theme)}</style>
<script data-screen="${screen}" data-theme="${theme}">${HOST_JS}</script>
${head}</head>${body}</html>`;
}

const css = (name) => `<link rel="stylesheet" href="/media/${name}">`;
const js = (name) => `<script type="module" src="/media/${name}"></script>`;

function screenPage(screen, theme) {
	if (screen === "mini")
		return page(
			screen,
			theme,
			css("tokens.css") + css("headquarters/mini.css"),
			`<body><main id="mini" aria-label="Mini HQ"></main>${js("headquarters/mini.js")}</body>`,
		);
	if (screen === "headquarters")
		return page(
			screen,
			theme,
			css("tokens.css") + css("headquarters/hq.css"),
			`<body><main id="app" class="hq" aria-busy="true" aria-label="Headquarters"></main>${js("headquarters/hq.js")}</body>`,
		);
	if (screen === "navigator")
		return page(
			screen,
			theme,
			css("tokens.css") + css("launcher.css"),
			`<body class="side-navigator"><div id="connection" class="connection" data-state="connected" role="status"></div><div class="navigator-content"><nav id="sessions" aria-label="HitchQuill chats"></nav></div>${js("launcher.js")}</body>`,
		);
	if (screen === "review")
		return page(
			screen,
			theme,
			css("tokens.css") + css("diff-render.css") + css("review.css"),
			`<body><main id="review" aria-label="Review" aria-live="polite"></main>${js("review.js")}</body>`,
		);
	if (LIBRARY_SCREENS.includes(screen))
		return page(
			screen,
			theme,
			css("tokens.css") +
				css("library.css") +
				css("budget.css") +
				css("orchestration.css"),
			`<body><main id="app" class="library" aria-busy="true"><p class="lib-loading">Loading Library…</p></main>${js("library.js")}</body>`,
		);
	if (screen === "cloudtask")
		return page(
			screen,
			theme,
			css("tokens.css") + css("cloud-task.css"),
			`<body><main id="app" aria-live="off"><p class="ct-quiet">Loading…</p></main>${js("cloud-task.js")}</body>`,
		);
	if (screen === "chat") return chatPage(theme);
	return undefined;
}

function chatPage(theme) {
	// The chat's own markup, taken from its host (src/chat.ts) so it stays the same.
	const source = readFileSync(join(extension, "src/chat.ts"), "utf8");
	const start = source.indexOf("<title>${title}</title></head>");
	const end = source.indexOf("</html>`;", start);
	const template = source.slice(start, end + "</html>".length);
	const chat =
		state.chat === "new"
			? NEW_CHAT
			: (chats.find((c) => c.id === state.chat) ?? chats[0]);
	const scope = {
		title: escapeHtml(chat.title),
		currentEdition: () => "business",
		emptyStarters: () => "",
		isBusiness: () => true,
		shellOn: () => true,
		nonce: "",
		scriptUri: "/media/chat.js",
		encodeURIComponent,
	};
	const self = {
		sessionId: chat.id,
		draft: { id: chat.id },
		isBound: chat !== NEW_CHAT,
		daemon: { workspaceRoot: "" },
		usesOwnFolder: () => true,
	};
	const body = template.replace(
		/\$\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g,
		(_, expression) => {
			const run = new Function(
				...Object.keys(scope),
				`return (${expression});`,
			);
			return String(run.call(self, ...Object.values(scope)) ?? "");
		},
	);
	return page(
		"chat",
		theme,
		css("tokens.css") + css("chat.css") + css("budget.css"),
		body.replace(
			'<script type="module" nonce="" src="/media/chat.js">',
			'<script type="module" src="/media/chat.js">',
		),
	);
}

const escapeHtml = (text) =>
	String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// The top bar: the editor's own stylesheet and wordmark, drawn by the page.
function shellPage() {
	const source = readFileSync(join(shellDir, "hitchquillShell.ts"), "utf8");
	const grab = (name) => {
		const match = source.match(
			new RegExp(
				`const ${name}[^=]*= (\\[[\\s\\S]*?\\n\\]|\\{[\\s\\S]*?\\n\\});`,
			),
		);
		return match ? match[1] : "[]";
	};
	return `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HitchQuill — shell preview</title>
<style id="theme"></style>
<link rel="stylesheet" href="/media/tokens.css">
<link rel="stylesheet" href="/shell/hitchquillShell.css">
<link rel="stylesheet" href="/codicon/codicon.css">
<style>
html, body { margin: 0; height: 100%; overflow: hidden; background: var(--vscode-editor-background); color: var(--vscode-foreground); font-family: "Hanken Grotesk", system-ui, sans-serif; }
.app { display: grid; grid-template-rows: 64px minmax(0, 1fr) 30px; height: 100vh; }
.titlebar { display: flex; background: var(--vscode-titleBar-activeBackground); border-bottom: 1px solid var(--vscode-panel-border, transparent); }
.body { display: grid; grid-template-columns: 300px minmax(0, 1fr); min-height: 0; }
.body.three { grid-template-columns: 300px minmax(0, 1fr) 340px; }
.body.no-side { grid-template-columns: minmax(0, 1fr); }
.body.no-side #side, .body:not(.three) #review { display: none; }
/* A narrow window keeps the chat readable: Review steps aside first, then the list narrows. */
@media (max-width: 1040px) { .body.three { grid-template-columns: 260px minmax(0, 1fr); } .body.three #review { display: none; } }
@media (max-width: 640px) { .body.three, .body { grid-template-columns: minmax(0, 1fr); } .body #side { display: none; } }
#review { background: var(--vscode-sideBar-background); border-left: 1px solid var(--vscode-panel-border, transparent); }
iframe { border: 0; width: 100%; height: 100%; display: block; }
#side { background: var(--vscode-sideBar-background); border-right: 1px solid var(--vscode-panel-border, transparent); }
.footer .grow { flex: 1; }
.footer { display: flex; justify-content: flex-end; align-items: center; gap: 22px; padding: 0 22px; font-size: 11.5px; color: var(--vscode-statusBar-foreground); background: var(--vscode-statusBar-background); border-top: 1px solid var(--vscode-panel-border, transparent); }
.footer button { all: unset; cursor: pointer; }
.note { position: fixed; left: 12px; bottom: 40px; font-size: 11px; color: var(--vscode-descriptionForeground); background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); border-radius: 8px; padding: 6px 9px; opacity: .85; }
.note.preview-toast { left: 50%; bottom: 48px; transform: translateX(-50%); font-size: 12.5px; opacity: 1; z-index: 3000; }
</style></head><body>
<div class="app">
	<header class="titlebar"><div class="hq-shell" id="bar"></div></header>
	<div class="body" id="body"><iframe id="side" title="Chats"></iframe><iframe id="main" title="Screen"></iframe><iframe id="review" title="Review"></iframe></div>
	<footer class="footer"><span title="This window works in Demo workspace">&#128193; Demo workspace</span><span class="grow"></span><span>v0.1.0</span><button type="button" title="Switch to the developer view (not part of this preview)">Business view</button><button type="button" id="usage">Usage</button></footer>
</div>
<div class="note">Preview with made-up data. The screens are the app's own pages; the editor around them is left out.</div>
<script type="module">
// The app's own menus (vendor titlebar/hitchquillMenuView.ts), served as is.
import { openHitchQuillProfile, showHitchQuillMenu, showHitchQuillPrompt } from "/shell/hitchquillMenuView.js";
window.hqMenu = { openHitchQuillProfile, showHitchQuillMenu, showHitchQuillPrompt };
</script>
<script>
const WORDMARK = ${grab("WORDMARK")};
const ICONS = ${grab("ICONS")};
const localize = (_key, text) => text;
const TABS = ${grab("TABS")};
let route = "headquarters", theme = "dark", attention = 0, chat = "c-campaign";
const SVG = "http://www.w3.org/2000/svg";
const el = (tag, attrs = {}, ns) => { const e = ns ? document.createElementNS(SVG, tag) : document.createElement(tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
function icon(name) { const s = el("svg", { viewBox: "0 0 16 16", class: "hq-shell-icon", "aria-hidden": "true" }, true); for (const d of ICONS[name] || []) s.append(el("path", { d }, true)); return s; }
function wordmark() { const s = el("svg", { viewBox: "0 0 1042 198", class: "hq-shell-wordmark", "aria-hidden": "true" }, true); for (const part of WORDMARK) { const p = el("path", { d: part.d, "fill-rule": "evenodd", class: part.accent ? "hq-shell-wordmark-accent" : "" }, true); if (part.at) p.setAttribute("transform", "translate(" + part.at + ")"); s.append(p); } return s; }
function drawBar() {
	const bar = document.getElementById("bar"); bar.replaceChildren();
	const brand = el("button", { type: "button", class: "hq-shell-brand", "aria-label": "HitchQuill: go to Headquarters" }); brand.append(wordmark()); brand.onclick = () => go("headquarters"); bar.append(brand);
	// Back and forward, as in the app (src/shellLogic.ts ShellHistory).
	const arrows = el("div", { class: "hq-shell-history" });
	for (const [glyph, label, step, can] of [["back", "Back (⌘[)", -1, at > 0], ["forward", "Forward (⌘])", 1, at < places.length - 1]]) {
		const b = el("button", { type: "button", class: "hq-shell-icon-button hq-shell-nav", title: label, "aria-label": label.split(" ")[0] });
		b.disabled = !can; b.append(icon(glyph)); b.onclick = () => step < 0 ? back() : forward(); arrows.append(b);
	}
	bar.append(arrows);
	const nav = el("nav", { class: "hq-shell-tabs", "aria-label": "Screens" });
	for (const { id, label, icon: glyph } of TABS) {
		const active = id === route;
		const b = el("button", { type: "button", class: "hq-shell-tab" + (active ? " active" : ""), title: label, "aria-label": label }); if (active) b.setAttribute("aria-current", "page");
		b.append(icon(glyph), Object.assign(el("span", { class: "hq-shell-tab-label" }), { textContent: label }));
		if (id === "headquarters" && attention) b.append(Object.assign(el("span", { class: "hq-shell-badge" }), { textContent: String(attention) }));
		b.onclick = () => go(id); nav.append(b);
	}
	bar.append(nav, el("div", { class: "hq-shell-spacer" }));
	const search = el("button", { type: "button", class: "hq-shell-search" }); search.append(icon("search"), Object.assign(el("span", { class: "hq-shell-search-label" }), { textContent: "Search" }), Object.assign(document.createElement("kbd"), { textContent: "⌘ K" })); search.onclick = openSearch;
	const themeButton = el("button", { type: "button", class: "hq-shell-icon-button", "aria-label": "Switch to the " + (theme === "dark" ? "light" : "dark") + " theme" }); themeButton.append(icon(theme === "dark" ? "sun" : "moon")); themeButton.onclick = () => { theme = theme === "dark" ? "light" : "dark"; applyTheme(); };
	const bell = el("button", { type: "button", class: "hq-shell-icon-button" + (attention ? " unread" : ""), "aria-label": "Notifications" }); bell.append(icon("bell")); bell.onclick = () => go("library", { tab: "activity" });
	const account = el("button", { type: "button", class: "hq-shell-account", "aria-label": "Account, preferences and the developer view", "aria-haspopup": "menu" }); account.textContent = "AM"; account.onclick = () => openProfile(account);
	bar.append(search, themeButton, bell, account);
}
async function applyTheme() {
	document.getElementById("theme").textContent = await (await fetch("/theme.css?theme=" + theme)).text();
	drawBar(); load(true);
}
function src(screen, extra = "") { return "/screen/" + screen + "?theme=" + theme + "&v=" + Date.now() + extra; }
let current = {};
function load(force) {
	const body = document.getElementById("body"), side = document.getElementById("side"), main = document.getElementById("main");
	// Only the Workspace keeps the chat list; other screens are full width.
	body.classList.toggle("no-side", route !== "workspace");
	// The Workspace is three panes: chats, the chat, and Review (Made for you).
	body.classList.toggle("three", route === "workspace");
	if (force || !side.src) side.src = src("navigator");
	const review = document.getElementById("review");
	if (route === "workspace") review.src = src("review");
	const want = route === "workspace" ? "chat" : route;
	if (want === "admin") { main.src = "http://localhost:4311/admin/overview?in=app"; current = { want }; return; }
	const key = want + ":" + chat + ":" + theme;
	if (force || current.key !== key) { main.src = src(want); current = { want, key }; }
}
let places = [], at = -1;
function remember() {
	const place = { route, chat, tab: currentTab };
	const last = places[at];
	if (last && last.route === place.route && (place.route !== "workspace" || last.chat === place.chat) && last.tab === place.tab) return;
	places = places.slice(0, at + 1); places.push(place); at = places.length - 1;
}
let currentTab;
function back() { if (at > 0) { at--; const p = places[at]; go(p.route, { chat: p.chat, tab: p.tab, moving: true }); } }
function forward() { if (at < places.length - 1) { at++; const p = places[at]; go(p.route, { chat: p.chat, tab: p.tab, moving: true }); } }
async function go(next, options = {}) {
	const chatBefore = chat;
	if (options.chat) chat = options.chat;
	currentTab = next === "library" ? options.tab : undefined;
	await fetch("/state", { method: "POST", body: JSON.stringify({ chat, libraryTab: options.tab }) });
	if (next === "library" && options.tab && current.want === "library") current = {};
	if (next === "workspace" && options.chat) current = {};
	route = next;
	if (!options.moving) remember();
	drawBar();
	if (options.moving && next === "workspace" && chat !== chatBefore) current = {};
	load(false);
	if (options.chat) document.getElementById("side").contentWindow.postMessage({ previewReload: true }, "*");
}
addEventListener("message", async (event) => {
	if (!event.data?.preview) return;
	const { nav, refresh, ask, notice } = event.data;
	if (notice) note(notice);
	if (ask) {
		const answer = await window.hqMenu.showHitchQuillPrompt(document.body, ask);
		if (answer && "value" in answer) note("Saved to Memory (the preview keeps no memory).");
		else if (answer && "index" in answer) note("Deleted (the preview keeps its sample chats).");
	}
	if (refresh) { await poll(); document.getElementById("side").contentWindow.postMessage({ previewReload: true }, "*"); }
	if (nav?.popup) { window.open(src(nav.popup), "mini-hq", "popup,width=330,height=275"); return; }
	if (nav) go(nav.route, { chat: nav.chat, tab: nav.tab });
});
async function poll() { const s = await (await fetch("/state")).json(); if (s.attention !== attention) { attention = s.attention; drawBar(); } }
// ⌘K: the same list the app shows (src/shellLogic.ts searchItems), in the
// app's own menu.
async function openSearch() {
	const items = await (await fetch("/search")).json();
	const rows = [], ids = [];
	let group;
	for (const item of items) {
		if (item.group !== group) { group = item.group; rows.push({ label: group, separator: true }); ids.push(undefined); }
		rows.push({ label: item.label, ...(item.description ? { description: item.description } : {}) }); ids.push(item);
	}
	const picked = await window.hqMenu.showHitchQuillMenu(document.body, { placeholder: "Search chats, screens, Library and commands", items: rows, search: true });
	if (typeof picked === "number" && ids[picked]) run(ids[picked]);
}
// The profile menu under the account button (src/shellLogic.ts accountItems).
let closeProfile;
async function openProfile(button) {
	if (closeProfile) { closeProfile(); return; }
	const model = await (await fetch("/account")).json();
	button.classList.add("open");
	closeProfile = window.hqMenu.openHitchQuillProfile(button, model, (id) => {
		const item = model.items.find((entry) => entry.id === id);
		if (item) run(item);
	}, () => { closeProfile = undefined; button.classList.remove("open"); });
}
function note(text) {
	const tip = Object.assign(el("div", { class: "note preview-toast" }), { textContent: text });
	document.body.append(tip); setTimeout(() => tip.remove(), 2600);
}
function run(item) {
	if (item.command === "hitchquill.shell.navigate") go(item.arg);
	else if (item.command === "hitchquill.openSession") go("workspace", { chat: item.arg });
	else if (item.command === "hitchquill.openLibrary") go("library", { tab: item.arg });
	else if (item.command === "hitchquill.openScheduled") go("scheduled");
	else if (item.command === "hitchquill.openOrchestrations") go("orchestrations");
	else if (item.command === "hitchquill.newChat") go("workspace");
	else if (item.command === "hitchquill.openDashboard") go("library", { tab: "usage" });
	else note(item.label + " opens in the app; it is not part of this preview.");
}
const hotkey = (e) => {
	if (!(e.metaKey || e.ctrlKey)) return;
	if (e.key.toLowerCase() === "k") { e.preventDefault(); openSearch(); }
	else if (e.key === "[") { e.preventDefault(); back(); }
	else if (e.key === "]") { e.preventDefault(); forward(); }
};
addEventListener("keydown", hotkey);
// As in the app, ⌘K works with the focus inside a screen too.
for (const frame of document.querySelectorAll("iframe")) frame.addEventListener("load", () => { try { frame.contentWindow.addEventListener("keydown", hotkey); } catch {} });
document.getElementById("usage").onclick = () => go("library", { tab: "usage" });
remember(); applyTheme(); poll(); setInterval(poll, 3000);
</script></body></html>`;
}

// ---------- server ----------

const TYPES = {
	".js": "text/javascript",
	".mjs": "text/javascript",
	".css": "text/css",
	".svg": "image/svg+xml",
	".png": "image/png",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".json": "application/json",
};

function serveFile(res, base, path) {
	const file = normalize(join(base, path));
	if (!file.startsWith(base) || !existsSync(file) || !statSync(file).isFile()) {
		res.writeHead(404).end("Not found");
		return;
	}
	res.writeHead(200, {
		"content-type": TYPES[extname(file)] ?? "application/octet-stream",
		"cache-control": "no-store",
	});
	res.end(readFileSync(file));
}

const readBody = (req) =>
	new Promise((done) => {
		let text = "";
		req.on("data", (chunk) => {
			text += chunk;
		});
		req.on("end", () => {
			try {
				done(JSON.parse(text || "null"));
			} catch {
				done(null);
			}
		});
	});

const { accountItems, chatActions, searchItems } = await import(
	join(extension, "src/shellLogic.ts")
);
const codicons = join(
	root,
	"vendor/code-oss/node_modules/@vscode/codicons/dist",
);

const server = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	const send = (body, type = "text/html; charset=utf-8") => {
		res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
		res.end(typeof body === "string" ? body : JSON.stringify(body));
	};
	try {
		if (url.pathname === "/") return send(shellPage());
		if (url.pathname === "/theme.css")
			return send(
				themeVariables(url.searchParams.get("theme") ?? "dark"),
				"text/css",
			);
		if (url.pathname.startsWith("/media/"))
			return serveFile(res, media, url.pathname.slice("/media/".length));
		if (url.pathname === "/shell/hitchquillShell.css")
			return serveFile(res, join(shellDir, "media"), "hitchquillShell.css");
		// The app's menus, the same file the app builds (types stripped).
		if (url.pathname === "/shell/hitchquillMenuView.js")
			return send(
				stripTypeScriptTypes(
					readFileSync(join(shellDir, "hitchquillMenuView.ts"), "utf8"),
				),
				"text/javascript",
			);
		if (url.pathname.startsWith("/codicon/"))
			return serveFile(res, codicons, url.pathname.slice("/codicon/".length));
		if (url.pathname === "/account")
			return send(
				{
					name: "Alex Morgan",
					email: "alex@example.com",
					initials: "AM",
					status: "Signed in with Azure AD",
					view: "business",
					version: "0.1.0",
					items: accountItems({
						canSwitchView: true,
						workAccount: true,
						name: "Alex Morgan",
					}),
				},
				"application/json",
			);
		if (url.pathname.startsWith("/screen/")) {
			const html = screenPage(
				url.pathname.slice("/screen/".length),
				url.searchParams.get("theme") === "light" ? "light" : "dark",
			);
			return html ? send(html) : res.writeHead(404).end("No such screen");
		}
		if (url.pathname.startsWith("/rpc/") && req.method === "POST") {
			const message = await readBody(req);
			return send(
				hostReplies(url.pathname.slice("/rpc/".length), message),
				"application/json",
			);
		}
		// Design mocks: /mock/cloud-run?style=dialog|page.
		if (url.pathname.startsWith("/mock/")) {
			const name = url.pathname.slice("/mock/".length);
			if (!/^[a-z-]+$/.test(name))
				return res.writeHead(404).end("No such mock");
			const file = fileURLToPath(
				new URL(`./preview-mocks/${name}.html`, import.meta.url),
			);
			return existsSync(file)
				? send(readFileSync(file, "utf8"))
				: res.writeHead(404).end("No such mock");
		}
		// Headquarters' fixtures: /city/new, two, three, growing, busy, tower, mature, skyline.
		if (url.pathname.startsWith("/city/")) {
			const name = url.pathname.slice("/city/".length);
			if (name in CITY) state.city = name;
			state.awayGone = false;
			res.writeHead(302, { location: "/" });
			return res.end();
		}
		// Headquarters' incidents: /incidents/signin,ratelimit,failed,runner,budget or /incidents/none.
		if (url.pathname.startsWith("/incidents/")) {
			const names = url.pathname.slice("/incidents/".length).split(",");
			hq.incidents = new Set(names.filter((name) => name !== "none"));
			res.writeHead(302, { location: "/" });
			return res.end();
		}
		if (url.pathname === "/state") {
			if (req.method === "POST") {
				const next = (await readBody(req)) ?? {};
				if (typeof next.chat === "string") state.chat = next.chat;
				if (typeof next.libraryTab === "string")
					state.libraryTab = next.libraryTab;
			}
			return send({ attention: approvals.length }, "application/json");
		}
		if (url.pathname === "/search")
			return send(
				searchItems({
					admin: true,
					now: Date.now(),
					chats: chats.map((c) => ({
						id: c.id,
						title: c.title,
						updatedAt: c.updatedAt,
					})),
				}),
				"application/json",
			);
		res.writeHead(404).end("Not found");
	} catch (error) {
		res.writeHead(500).end(String(error?.stack ?? error));
	}
});

server.listen(PORT, "127.0.0.1", () => {
	console.log(`HitchQuill shell preview: http://127.0.0.1:${PORT}/`);
	console.log(
		"Admin opens the admin web app at http://localhost:4311 when it runs (see apps/admin-web/preview).",
	);
});
