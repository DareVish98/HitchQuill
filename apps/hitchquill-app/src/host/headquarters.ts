/**
 * Headquarters' requests: the city of one folder's work (what needs you, what
 * runs, the buildings that grow with finished work) and the world map of
 * every city. The same model HitchQuill Code's Headquarters draws
 * (@shell/headquartersLogic), built here from the folder's own daemon. The
 * page never names a command or a path to act on: buildings, incidents,
 * memories and decisions are found again here by the ids this host listed.
 */

import { type ChatFolder, readChatFolders } from "@shell/chatFolders";
import {
	type Bridge,
	type CollaborationLog,
	DELIVER_MS,
	lanesNow,
	type RunTrack,
	remember,
	touchesFrom,
} from "@shell/cityActivity";
import {
	type CityRoute,
	cityLook,
	cleanCityLook,
	type IslandPlot,
	learnFromChats,
	ownerOf,
	PERSONAL_CITY,
	routesBetween,
	STYLE,
} from "@shell/cityIdentity";
import { describeFollowStep } from "@shell/headquartersFollow";
import {
	type ApprovalInput,
	bornTimes,
	cleanLook,
	cleanPersona,
	findApproval,
	groupPlots,
	headquartersModel,
	historyFor,
	type Incident,
	incidentsFor,
	type Look,
	type McpHealthInput,
	type Memory,
	memoriesFor,
	type Persona,
	placeSites,
	type SiteInput,
	type Spend,
	siteState,
	swapPlots,
} from "@shell/headquartersLogic";
import { listCities, type RepoCity } from "@shell/repoCities";
import {
	type ScheduledRun,
	type ScheduledTask,
	taskSummary,
} from "@shell/scheduledTasks";
import {
	count,
	flag,
	id,
	oneOf,
	optionalText,
	RequestError,
	record,
	text,
} from "./check.js";
import {
	arrangeIslands,
	groupsOf,
	worldBridges,
} from "./headquarters-world.js";
import { withProjectLook } from "./project-looks.js";
import { scheduledService } from "./scheduled.js";
import { projectStoodFor } from "./store-sync.js";
import { type Handlers, type HostContext, handler } from "./types.js";

/* ---------- settings: the shell's own keys ---------- */

const STILL_KEY = "hitchquill.headquarters.still";
const VIEW_KEY = "hitchquill.headquarters.view";
const PLOTS_KEY = "hitchquill.headquarters.plots";
const SEEN_KEY = "hitchquill.headquarters.seen";
const VISIT_KEY = "hitchquill.headquarters.lastVisit";
const LOOK_KEY = "hitchquill.headquarters.look";
const PERSONA_KEY = "hitchquill.headquarters.personas";
const ISLANDS_KEY = "hitchquill.headquarters.islands";
const CITY_LOOKS_KEY = "hitchquill.headquarters.cityLooks";
const CITY_STATS_KEY = "hitchquill.headquarters.cityStats";
const HIDE_ROUTES_KEY = "hitchquill.headquarters.hideRoutes";
const LEARNED_KEY = "hitchquill.headquarters.personalLearned";
const LOG_KEY = "hitchquill.headquarters.collaborations";
const COUNTED_KEY = "hitchquill.headquarters.collaborationRuns";
/** Finished runs already read for work across, so each is read once. */
const LOOKED_BACK_KEY = "hitchquill.headquarters.collaborationLookedBack";
/** Which automatic placement the saved islands came from: an older one is
 * placed again (a person's own moves set this too, and are kept). */
const LAYOUT_KEY = "hitchquill.headquarters.islandsLayout";
const LAYOUT_VERSION = 2;
/** How long a look counts as a visit before the away summary starts again. */
const VISIT_GAP = 30 * 60_000;

/**
 * Settings writes one at a time: the settings file is written through one
 * temporary file, so two writes at once would trip over each other. A failed
 * write leaves the value in memory and is tried again with the next one.
 */
let saving: Promise<void> = Promise.resolve();
function save(
	context: HostContext,
	key: string,
	value: unknown,
): Promise<void> {
	saving = saving
		.then(() => context.settings.set(key, value))
		.catch(() => undefined);
	return saving;
}
/** How long today's spend is kept before the server is asked again. */
const SPEND_TTL = 5 * 60_000;
/** How long the list of cities is kept before folders are read again. */
const CITIES_TTL = 60_000;
/** Activity across cities is read at most this often. */
const SCAN_GAP = 5_000;
const MAX_RUNS = 12;
const EVENTS_PAGE = 300;
/** Finished runs read for work across on each look, over every city. */
const LOOK_BACK_RUNS = 4;
/** How many finished runs of each city are looked at, newest first. */
const LOOK_BACK_LIST = 40;
/** Pages of a finished run read at most (of LOOK_BACK_PAGE events). */
const LOOK_BACK_PAGES = 3;
const LOOK_BACK_PAGE = 1_000;
/** Personal's own name while its touches are read: the shell's reader
 * keeps Personal apart, this app draws its work into repositories. */
const PERSONAL_HOME = "\u0000personal";

/* ---------- what this host reads from a daemon ---------- */

type Client = Awaited<ReturnType<HostContext["client"]>>;
/** The daemon calls Headquarters makes (a test passes a fake). */
export type Daemon = Pick<
	Client,
	| "listApprovals"
	| "listSessionSummaries"
	| "listRuns"
	| "decideApproval"
	| "getRunEvents"
	| "listMcp"
	| "listSubagents"
	| "getServerUsage"
>;

/** Scheduled tasks and their runs, from the Scheduled screen's own store
 * (src/host/scheduled.ts); replaced in tests. */
export const scheduledSource: {
	list?: (
		context: HostContext,
	) => Promise<{ tasks: ScheduledTask[]; runs: ScheduledRun[] }>;
} = {
	list: async (context) => scheduledService(context).everyTask(),
};

/** Where a building opens in the app: a screen and what it shows. */
export type Nav = { route: string; arg?: Record<string, unknown> };
type Site = SiteInput & { nav: Nav };

/** One city as this host works with it. */
export type City = RepoCity & {
	/** The folder its daemon runs in: one the app may use. */
	folder: string | undefined;
	here: boolean;
};

/** What the last model of each city listed: only these ids are acted on. */
type Listed = { sites: Site[]; incidents: Incident[]; memories: Memory[] };

const state = {
	cities: undefined as { at: number; list: City[] } | undefined,
	loading: undefined as Promise<City[]> | undefined,
	/** The last visit each city's away summary reports changes since. */
	away: new Map<string, number | undefined>(),
	listed: new Map<string, Listed>(),
	spend: undefined as { at: number; value: Spend } | undefined,
	tracks: new Map<string, RunTrack>(),
	scannedAt: 0,
	chatInfo: new Map<
		string,
		{ at: number; chats: Map<string, { title: string; step: boolean }> }
	>(),
};

/** Forgets everything kept between requests (tests, sign-out). */
export function resetHeadquarters(): void {
	state.cities = undefined;
	state.loading = undefined;
	state.away.clear();
	state.listed.clear();
	state.spend = undefined;
	state.tracks.clear();
	state.scannedAt = 0;
	state.chatInfo.clear();
}

/** How cities are found and chat folders read; replaced in tests. */
export const sources = {
	listCities: (options: Parameters<typeof listCities>[0]) =>
		listCities(options),
	readFolders: (
		root: string,
	): {
		folders: ChatFolder[];
		membership: Record<string, string>;
	} => readChatFolders(root),
};

/* ---------- cities ---------- */

async function cities(context: HostContext, fresh = false): Promise<City[]> {
	if (!fresh && state.cities && Date.now() - state.cities.at < CITIES_TTL)
		return state.cities.list;
	state.loading ??= (async () => {
		const folders = await context.folders();
		const home = folders.find((folder) => folder.home)?.path;
		const allowed = new Set(folders.map((folder) => folder.path));
		const looks =
			context.settings.get<Record<string, unknown>>(CITY_LOOKS_KEY) ?? {};
		const found = (
			await sources.listCities({
				roots: folders.map((folder) => folder.path),
				looks,
				clean: cleanCityLook,
			})
		).map((city) => withProjectLook(context, city, Boolean(looks[city.key])));
		// The Personal folder is Personal, not a second city of its own: a
		// plain folder (no repository) that only holds it is left out.
		const list = found.filter(
			(city) =>
				!(
					home &&
					city.key !== PERSONAL_CITY &&
					!city.key.startsWith("git:") &&
					city.roots.every((root) => root === home)
				),
		);
		const hereKey =
			list.find((city) => home && city.roots.includes(home))?.key ??
			PERSONAL_CITY;
		const out = list.map(
			(city): City => ({
				...city,
				folder:
					city.key === hereKey && home
						? home
						: (city.roots.find((root) => allowed.has(root)) ?? undefined),
				here: city.key === hereKey,
			}),
		);
		if (!out.some((city) => city.here) && home)
			out.unshift({
				key: PERSONAL_CITY,
				name: "Personal",
				roots: [home],
				primary: home,
				look: cityLook(PERSONAL_CITY, undefined),
				traits: [],
				live: [],
				provides: [],
				uses: [],
				folder: home,
				here: true,
			});
		state.cities = { at: Date.now(), list: out };
		return out;
	})().finally(() => {
		state.loading = undefined;
	});
	return state.loading;
}

/** A city by the key the page sent (the app's own when none). */
async function cityFor(
	context: HostContext,
	key: string | undefined,
): Promise<City> {
	const list = await cities(context);
	const city = key
		? (list.find((item) => item.key === key) ??
			(await cities(context, true)).find((item) => item.key === key))
		: list.find((item) => item.here);
	if (!city) throw new RequestError("That city is not known");
	return city;
}

async function daemonOf(context: HostContext, city: City): Promise<Daemon> {
	if (!city.folder) throw new RequestError("HitchQuill does not work there");
	return context.client(city.folder);
}

const cityField = (input: Record<string, unknown>) =>
	optionalText(input.city, "city", 600) || undefined;

/** Where a chat of this city opens: the Workspace, in its folder. */
const folderArg = (city: City) =>
	city.folder && !city.here ? { folder: city.folder } : {};

/* ---------- the buildings ---------- */

type Summary = Awaited<ReturnType<Daemon["listSessionSummaries"]>>[number];
type Run = Awaited<ReturnType<Daemon["listRuns"]>>[number];

/** A chat's status for an orchestration step, from what the daemon says. */
function chatStatus(
	chat: Summary | undefined,
	waiting: ReadonlySet<string>,
	finished: ReadonlyMap<string, string>,
	failed: ReadonlyMap<string, string>,
): string {
	if (!chat) return "queued";
	if (waiting.has(chat.id)) return "waiting_approval";
	if (chat.isRunning) return "running";
	const done = finished.get(chat.id) ?? "";
	const bad = failed.get(chat.id) ?? "";
	if (bad && bad > done) return "failed";
	if (done) return "completed";
	return "queued";
}

const latestBy = (runs: Run[]) => {
	const out = new Map<string, string>();
	for (const run of runs) {
		const at = run.completedAt ?? run.updatedAt;
		if (at > (out.get(run.identity.threadId) ?? ""))
			out.set(run.identity.threadId, at);
	}
	return out;
};

/** The city's buildings: its scheduled tasks, orchestrations and background
 * agents, each with where it opens. */
export async function sitesFor(input: {
	context: HostContext;
	city: City;
	all: City[];
	daemon: Daemon;
	chats: Summary[];
	approvals: ApprovalInput[];
	finished: Run[];
	failed: Run[];
	folders: ChatFolder[];
	membership: Record<string, string>;
}): Promise<Site[]> {
	const { city } = input;
	const out: Site[] = [];
	// Scheduled tasks of this city's folders (others with no city: here).
	const scheduled = await Promise.resolve()
		.then(() => scheduledSource.list?.(input.context))
		.catch(() => undefined);
	const now = new Date();
	for (const task of scheduled?.tasks ?? []) {
		const owner = ownerOf(task.folder, input.all);
		if (owner !== city.key && !(city.here && !owner)) continue;
		const summary = taskSummary(task, scheduled?.runs ?? [], now);
		const last = summary.last;
		out.push({
			id: `task:${task.id}`,
			kind: "schedule",
			label: "Scheduled task",
			name: task.name,
			status: task.enabled ? "Active" : "Paused",
			state: !task.enabled
				? "Paused"
				: last?.status === "waiting"
					? "Idle"
					: siteState(last?.status),
			job: summary.when,
			successes: (scheduled?.runs ?? []).filter(
				(run) => run.taskId === task.id && run.status === "completed",
			).length,
			...(summary.next ? { next: summary.next } : {}),
			...(last?.sessionId ? { sessionId: last.sessionId } : {}),
			...(last?.status === "failed" && last.reason
				? { problem: last.reason }
				: {}),
			nav: { route: "scheduled", arg: { taskId: task.id } },
		});
	}
	// Orchestrations: the folders the Workspace filed them in.
	const waiting = new Set(input.approvals.map((item) => item.sessionId));
	const finished = latestBy(input.finished);
	const failed = latestBy(input.failed);
	const byId = new Map(input.chats.map((chat) => [chat.id, chat]));
	for (const folder of input.folders) {
		if (folder.kind !== "orchestration") continue;
		const parent = folder.parentSessionId;
		const children = input.chats
			.filter(
				(chat) =>
					chat.id !== parent &&
					!chat.sideChat &&
					(input.membership[chat.id] === folder.id ||
						(parent !== undefined && chat.parentSessionId === parent)),
			)
			.map((chat) => ({
				id: chat.id,
				title: chat.title.trim() || "A step",
				state: siteState(chatStatus(chat, waiting, finished, failed)),
				job: "Starts with the orchestration",
				after: [] as string[],
			}));
		const parentStatus = chatStatus(
			parent ? byId.get(parent) : undefined,
			waiting,
			finished,
			failed,
		);
		const states = children.map((child) => child.state);
		const status =
			states.includes("Waiting") || parentStatus === "waiting_approval"
				? "waiting_approval"
				: states.includes("Working") || parentStatus === "running"
					? "running"
					: states.includes("Failed")
						? "failed"
						: (states.length && states.every((item) => item === "Complete")) ||
								parentStatus === "completed"
							? "completed"
							: "queued";
		const objective = folder.objective ?? "";
		out.push({
			id: `crew:${folder.id}`,
			kind: "crew",
			label: "Orchestration",
			name: folder.name.trim() || "Orchestration",
			status: {
				running: "Running",
				waiting_approval: "Needs you",
				completed: "Complete",
				failed: "Failed",
				queued: "Ready",
			}[status] as string,
			state: siteState(status),
			job: objective || `${children.length} steps`,
			successes: states.filter((item) => item === "Complete").length,
			...(parent ? { sessionId: parent } : {}),
			children,
			nav: {
				route: "orchestrations",
				arg: { id: folder.id, ...folderArg(city) },
			},
		});
	}
	// Background agents running now.
	const agents = await input.daemon
		.listSubagents({ compact: true })
		.catch(() => [] as Array<Record<string, unknown>>);
	for (const run of agents) {
		if (run.mode !== "background" || run.status !== "running") continue;
		const objective = typeof run.objective === "string" ? run.objective : "";
		const definition =
			typeof run.definitionId === "string" ? run.definitionId : "Agent";
		const sessionId =
			typeof run.childSessionId === "string"
				? run.childSessionId
				: typeof run.sessionId === "string"
					? run.sessionId
					: undefined;
		out.push({
			id: `agent:${String(run.id)}`,
			kind: "agent",
			label: "Background agent",
			name: objective.slice(0, 80) || definition,
			status: "Running",
			state: "Working",
			job: objective.slice(0, 120) || "Working in the background",
			successes: 0,
			...(sessionId ? { sessionId } : {}),
			nav: { route: "library", arg: { tab: "agents" } },
		});
	}
	return out;
}

/* ---------- the model ---------- */

async function todaysSpend(daemon: Daemon, now: number): Promise<Spend> {
	if (state.spend && now - state.spend.at < SPEND_TTL) return state.spend.value;
	const at = new Date(now).toISOString();
	let value: Spend = { available: false, at };
	try {
		const usage = await daemon.getServerUsage({ days: 1 });
		if (usage.available && typeof usage.costUsd === "number")
			value = {
				available: true,
				costUsd: usage.costUsd,
				...(usage.requests !== undefined ? { requests: usage.requests } : {}),
				at,
			};
	} catch {
		// Unavailable: the command centre says so.
	}
	state.spend = { at: now, value };
	return value;
}

const approvalInputs = (
	items: Awaited<ReturnType<Daemon["listApprovals"]>>["items"],
): ApprovalInput[] =>
	items.map((item) => ({
		requestId: item.requestId,
		sessionId: item.sessionId,
		runId: item.runId,
		reason: item.reason,
		...(item.command ? { command: item.command } : {}),
		...(item.args ? { args: item.args } : {}),
		createdAt: item.createdAt,
	}));

const offline = () => Promise.reject(new Error("offline"));

/** The city on screen, as the shell's page draws it. `visit` starts a new
 * look: the away summary is worked out again. */
export async function cityModel(
	context: HostContext,
	key: string | undefined,
	visit: boolean,
) {
	const settings = context.settings;
	const city = await cityFor(context, key);
	const all = await cities(context);
	const now = Date.now();
	const daemon = await daemonOf(context, city).catch(() => undefined);
	const [approvalsResult, chatsResult, runsResult, failedResult] =
		await Promise.allSettled([
			daemon ? daemon.listApprovals() : offline(),
			daemon ? daemon.listSessionSummaries({ limit: 500 }) : offline(),
			daemon
				? daemon.listRuns({ status: "completed", limit: 1000 })
				: offline(),
			daemon ? daemon.listRuns({ status: "failed", limit: 200 }) : offline(),
		]);
	const approvals =
		approvalsResult.status === "fulfilled"
			? approvalInputs(approvalsResult.value.items)
			: [];
	const chats = chatsResult.status === "fulfilled" ? chatsResult.value : [];
	const finishedRuns =
		runsResult.status === "fulfilled" ? runsResult.value : [];
	const failedRuns =
		failedResult.status === "fulfilled" ? failedResult.value : [];
	let layout: ReturnType<typeof sources.readFolders> = {
		folders: [],
		membership: {},
	};
	try {
		if (city.folder) layout = sources.readFolders(city.folder);
	} catch {
		// No folders file yet: every chat is unfiled.
	}
	const rawSites = daemon
		? await sitesFor({
				context,
				city,
				all,
				daemon,
				chats,
				approvals,
				finished: finishedRuns,
				failed: failedRuns,
				folders: layout.folders,
				membership: layout.membership,
			}).catch(() => [] as Site[])
		: [];
	const plotsKey = city.here ? PLOTS_KEY : `${PLOTS_KEY}:${city.key}`;
	const placed = placeSites(
		rawSites,
		settings.get<Record<string, number>>(plotsKey) ?? {},
	);
	save(context, plotsKey, placed.plots);
	// A building the city has not seen before gets its crane.
	const seen = bornTimes(
		rawSites.map((site) => site.id),
		settings.get<Record<string, number>>(SEEN_KEY),
		now,
	);
	save(context, SEEN_KEY, seen);
	// Changes since the last visit, fixed while the screen stays on.
	if (visit || !state.away.has(city.key)) {
		const last = settings.get<number>(`${VISIT_KEY}:${city.key}`);
		state.away.set(city.key, last && now - last > VISIT_GAP ? last : undefined);
	}
	save(context, `${VISIT_KEY}:${city.key}`, now);
	const away = state.away.get(city.key);
	const sites = placed.sites.map(({ nav: _nav, ...site }) => ({
		...site,
		...(seen[site.id] ? { born: seen[site.id] } : {}),
	}));
	const titles = new Map(chats.map((chat) => [chat.id, chat.title]));
	if (city.key === PERSONAL_CITY && chats.length)
		void learn(
			context,
			chats.map((chat) => chat.title),
		);
	const model = headquartersModel({
		sites,
		folders: layout.folders,
		membership: layout.membership,
		failedAt: failedRuns.map((run) => run.completedAt ?? run.updatedAt),
		failedRuns: failedRuns.map((run) => ({
			threadId: run.identity.threadId,
			at: run.completedAt ?? run.updatedAt,
		})),
		...(away !== undefined ? { lastVisit: away } : {}),
		approvals,
		chats,
		runs: finishedRuns.map((run) => ({
			threadId: run.identity.threadId,
			kind: run.identity.kind,
			...(run.completedAt ? { completedAt: run.completedAt } : {}),
			updatedAt: run.updatedAt,
		})),
		now,
	});
	const mcps = daemon
		? ((await daemon.listMcp().catch(() => [])) as McpHealthInput[])
		: [];
	const incidents = incidentsFor({
		mcps,
		failed: failedRuns.map((run) => ({
			threadId: run.identity.threadId,
			...(run.error ? { error: run.error } : {}),
			...(run.completedAt ? { completedAt: run.completedAt } : {}),
			updatedAt: run.updatedAt,
		})),
		sites,
		titles,
		now,
	});
	const memories = memoriesFor({
		runs: finishedRuns.map((run) => ({
			runId: run.identity.runId,
			threadId: run.identity.threadId,
			kind: run.identity.kind,
			...(run.completedAt ? { completedAt: run.completedAt } : {}),
			updatedAt: run.updatedAt,
			artifacts: run.artifacts.map((item) => ({
				kind: item.kind,
				...(item.url ? { url: item.url } : {}),
			})),
		})),
		sites,
		titles,
	});
	state.listed.set(city.key, { sites: placed.sites, incidents, memories });
	save(context, CITY_STATS_KEY, {
		...(settings.get<Record<string, unknown>>(CITY_STATS_KEY) ?? {}),
		[city.key]: { floors: model.floors, sites: sites.length, at: now },
	});
	const finishedAt = finishedRuns
		.filter((run) => run.identity.kind === "primary")
		.map((run) => run.completedAt ?? run.updatedAt);
	const spend = daemon ? await todaysSpend(daemon, now) : undefined;
	const look = cleanLook(settings.get<Look>(LOOK_KEY));
	const still = settings.get<boolean>(STILL_KEY) === true;
	return {
		message: {
			type: "model",
			model,
			offline:
				approvalsResult.status === "rejected" &&
				chatsResult.status === "rejected",
			plain: false,
			still,
			view: settings.get<string>(VIEW_KEY) ?? "outside",
			workspace: city.name,
			extras: {
				incidents,
				memories,
				history: historyFor({ finished: finishedAt, sites, now }),
				historyCapped: finishedRuns.length >= 1000,
				...(spend ? { spend } : {}),
				look,
				personas: settings.get<Record<string, Persona>>(PERSONA_KEY) ?? {},
				finishedOvernight: finishedAt.filter((iso) => {
					const time = new Date(iso);
					return (
						now - time.getTime() < 18 * 3_600_000 &&
						(time.getHours() < 6 || time.getHours() >= 22)
					);
				}).length,
			},
		},
		city: city.key,
		here: city.here,
		...folderArg(city),
		/** Where each building opens. */
		navs: Object.fromEntries(placed.sites.map((site) => [site.id, site.nav])),
		mini: {
			title: look.title || city.name || "Headquarters",
			running: model.working.length,
			waiting: model.needs.length,
			floors: model.floors,
			still,
		},
	};
}

async function learn(context: HostContext, titles: string[]): Promise<void> {
	const learned = learnFromChats(titles);
	const before = context.settings.get(LEARNED_KEY);
	if (JSON.stringify(before) !== JSON.stringify(learned))
		await save(context, LEARNED_KEY, learned);
}

/* ---------- the world ---------- */

async function chatsOf(key: string, daemon: Daemon) {
	const cached = state.chatInfo.get(key);
	if (cached && Date.now() - cached.at < CITIES_TTL) return cached.chats;
	const list = await daemon
		.listSessionSummaries({ limit: 200 })
		.catch(() => [] as Summary[]);
	const chats = new Map(
		list.map((chat) => [
			chat.id,
			{
				title: chat.title,
				step: Boolean(chat.parentSessionId) && chat.sideChat !== true,
			},
		]),
	);
	state.chatInfo.set(key, { at: Date.now(), chats });
	return chats;
}

/** Reads what agents in each live city did in other cities since the last
 * look (only new events of running runs), as the shell's world does. */
async function scan(context: HostContext, list: City[]): Promise<void> {
	if (Date.now() - state.scannedAt < SCAN_GAP) return;
	state.scannedAt = Date.now();
	const owner = (place: string) => ownerOf(place, list);
	let log = context.settings.get<CollaborationLog>(LOG_KEY) ?? {};
	const counted = new Set(context.settings.get<string[]>(COUNTED_KEY) ?? []);
	let changed = false;
	const lookedBack = new Set(
		context.settings.get<string[]>(LOOKED_BACK_KEY) ?? [],
	);
	let lookedChanged = false;
	let lookBudget = LOOK_BACK_RUNS;
	const now = Date.now();
	for (const city of list) {
		if (!city.folder) continue;
		const home = city.key === PERSONAL_CITY ? PERSONAL_HOME : city.key;
		if (!city.live.length && !city.here) continue;
		let daemon: Daemon;
		try {
			daemon = await daemonOf(context, city);
		} catch {
			continue;
		}
		const chats = await chatsOf(city.key, daemon);
		const [running, waiting] = await Promise.all([
			daemon.listRuns({ status: "running", limit: 50 }).catch(() => []),
			daemon.listRuns({ status: "waiting", limit: 50 }).catch(() => []),
		]);
		const live = new Set<string>();
		for (const run of [
			...running.filter((run) => liveRun(run)),
			...waiting,
		].slice(0, MAX_RUNS)) {
			const trackId = `${city.key}:${run.identity.runId}`;
			live.add(trackId);
			const chat = chats.get(run.identity.threadId);
			const track: RunTrack = state.tracks.get(trackId) ?? {
				home: city.key,
				threadId: run.identity.threadId,
				...(chat?.title ? { title: chat.title } : {}),
				orchestration: chat?.step === true,
				cursor: 0,
				reached: {},
			};
			state.tracks.set(trackId, track);
			try {
				const page = await daemon.getRunEvents({
					runId: run.identity.runId,
					cursor: track.cursor,
					limit: EVENTS_PAGE,
				});
				track.cursor = page.nextCursor;
				for (const touch of touchesFrom(page.events, home, owner)) {
					const mark = `${city.key}>${touch.to}:${run.identity.runId}`;
					if (!track.orchestration && !counted.has(mark)) {
						counted.add(mark);
						log = remember(
							log,
							city.key,
							touch.to,
							{
								threadId: track.threadId,
								...(track.title ? { title: track.title } : {}),
							},
							touch.at,
						);
						changed = true;
					}
					const before = track.reached[touch.to];
					if (!before || before.at <= touch.at)
						track.reached[touch.to] = { kind: touch.kind, at: touch.at };
				}
			} catch {
				// The next look reads from the same place.
			}
		}
		// Finished runs, a few on each look: what chats and orchestration
		// steps did in other cities before Headquarters was watching.
		if (lookBudget > 0) {
			const done = await daemon
				.listRuns({ status: "completed", limit: LOOK_BACK_LIST })
				.catch(() => []);
			for (const run of done) {
				if (lookBudget <= 0) break;
				const runId = run.identity.runId;
				const trackId = `${city.key}:${runId}`;
				if (lookedBack.has(trackId) || state.tracks.has(trackId)) continue;
				lookBudget--;
				lookedBack.add(trackId);
				lookedChanged = true;
				const chat = chats.get(run.identity.threadId);
				const reached = new Map<string, number>();
				try {
					let cursor = 0;
					for (let n = 0; n < LOOK_BACK_PAGES; n++) {
						const page = await daemon.getRunEvents({
							runId,
							cursor,
							limit: LOOK_BACK_PAGE,
						});
						for (const touch of touchesFrom(page.events, home, owner))
							reached.set(
								touch.to,
								Math.max(reached.get(touch.to) ?? 0, touch.at),
							);
						if (!page.hasMore || page.nextCursor === cursor) break;
						cursor = page.nextCursor;
					}
				} catch {
					continue;
				}
				for (const [to, at] of reached) {
					const mark = `${city.key}>${to}:${runId}`;
					if (counted.has(mark)) continue;
					counted.add(mark);
					log = remember(
						log,
						city.key,
						to,
						{
							threadId: run.identity.threadId,
							...(chat?.title ? { title: chat.title } : {}),
						},
						at,
					);
					changed = true;
				}
			}
		}
		// A watched run that stopped: a completed one takes its result home.
		for (const [trackId, track] of state.tracks) {
			if (
				track.home !== city.key ||
				live.has(trackId) ||
				track.ended ||
				track.deliveredAt !== undefined
			)
				continue;
			try {
				const page = await daemon.getRunEvents({
					runId: trackId.slice(city.key.length + 1),
					cursor: track.cursor,
					limit: EVENTS_PAGE,
				});
				if (
					page.events.some((event) => event.kind === "run.completed") &&
					Object.keys(track.reached).length
				)
					track.deliveredAt = now;
				else track.ended = true;
			} catch {
				track.ended = true;
			}
		}
	}
	for (const [trackId, track] of state.tracks)
		if (
			track.ended ||
			(track.deliveredAt !== undefined && now - track.deliveredAt > DELIVER_MS)
		)
			state.tracks.delete(trackId);
	if (changed) {
		await save(context, LOG_KEY, log);
		await save(context, COUNTED_KEY, [...counted].slice(-500));
	}
	if (lookedChanged)
		await save(context, LOOKED_BACK_KEY, [...lookedBack].slice(-2_000));
}

/** `team/project` from a city key; Personal and local folders say so. */
export function cityLabel(key: string): string {
	if (key === PERSONAL_CITY) return "No repository";
	if (key.startsWith("git:"))
		return key.slice(4).split("/").slice(1).join("/") || key.slice(4);
	return "Local folder";
}

/** Every city on the map with its counts. Only daemons that run already
 * are asked (and the app's own city, and the one on screen). */
export async function worldView(
	context: HostContext,
	viewing: string | undefined,
	fresh = false,
) {
	const list = await cities(context, fresh);
	const here = list.find((city) => city.here)?.key ?? PERSONAL_CITY;
	const current =
		viewing && list.some((city) => city.key === viewing) ? viewing : here;
	await scan(context, list).catch(() => undefined);
	const stats =
		context.settings.get<
			Record<string, { floors: number; sites: number; at: number }>
		>(CITY_STATS_KEY) ?? {};
	const routes: CityRoute[] = routesBetween(list);
	const bridges: Bridge[] = worldBridges({
		routes,
		log: context.settings.get<CollaborationLog>(LOG_KEY) ?? {},
		lanes: lanesNow(state.tracks.values(), Date.now()),
		cities: list.map((city) => city.key),
		now: Date.now(),
	});
	const groups = groupsOf(list.map((city) => city.key));
	const currentLayout =
		context.settings.get<number>(LAYOUT_KEY) === LAYOUT_VERSION;
	const plots = arrangeIslands({
		keys: list.map((city) => city.key),
		saved: currentLayout
			? (context.settings.get<Record<string, IslandPlot>>(ISLANDS_KEY) ?? {})
			: {},
		centre: list.some((city) => city.key === PERSONAL_CITY)
			? PERSONAL_CITY
			: here,
		weight: Object.fromEntries(
			list.map((city) => [
				city.key,
				(stats[city.key]?.floors ?? 0) * 2 +
					(stats[city.key]?.sites ?? 0) +
					city.live.length,
			]),
		),
		links: [
			...bridges.map((bridge) => ({
				a: bridge.a,
				b: bridge.b,
				strength: 2,
			})),
			...groups.flatMap((group) =>
				group.keys.flatMap((a, i) =>
					group.keys.slice(i + 1).map((b) => ({ a, b, strength: 1 })),
				),
			),
		],
	});
	// Cities another place has and this one does not keep their plots: the
	// islands are shared (store-sync.ts), and dropping them here would move
	// them there.
	const kept = currentLayout
		? (context.settings.get<Record<string, IslandPlot>>(ISLANDS_KEY) ?? {})
		: {};
	const islands = { ...kept, ...plots };
	if (JSON.stringify(islands) !== JSON.stringify(kept))
		save(context, ISLANDS_KEY, islands);
	if (!currentLayout) save(context, LAYOUT_KEY, LAYOUT_VERSION);
	const counted = await Promise.all(
		list.map(async (city) => {
			if (
				!city.folder ||
				(!city.here && !city.live.length && city.key !== current)
			)
				return { running: 0, waiting: 0, live: false };
			try {
				const daemon = await daemonOf(context, city);
				const [approvals, runs] = await Promise.all([
					daemon.listApprovals(),
					daemon.listRuns({ status: "running", limit: 200 }),
				]);
				return {
					running: runs.filter((run) => liveRun(run)).length,
					waiting: approvals.items.length,
					live: true,
				};
			} catch {
				return { running: 0, waiting: 0, live: false };
			}
		}),
	);
	const learned =
		context.settings.get<ReturnType<typeof learnFromChats>>(LEARNED_KEY);
	const cityList = list.map((city, index) => {
		const personal = city.key === PERSONAL_CITY;
		const summary =
			personal && learned?.summary ? learned.summary : city.summary;
		return {
			key: city.key,
			name: city.name,
			...(summary ? { summary } : {}),
			style: city.look.style,
			purpose: city.look.purpose,
			palette: city.look.palette,
			traits: personal ? (learned?.traits ?? []) : city.traits,
			label: cityLabel(projectStoodFor(context, city.roots[0]) ?? city.key),
			worktrees: Math.max(0, city.roots.length - 1),
			...counted[index],
			floors: stats[city.key]?.floors ?? 1,
			sites: stats[city.key]?.sites ?? 0,
			plot: plots[city.key] ?? { x: index, y: 0 },
			current: city.key === current,
			here: city.here,
			/** The folder this city's chats open in (none for the app's own). */
			...folderArg(city),
		};
	});
	return {
		cities: cityList,
		routes,
		bridges,
		groups,
		viewing: current,
		here,
		hideRoutes: context.settings.get<boolean>(HIDE_ROUTES_KEY) === true,
		waiting: cityList.reduce((sum, city) => sum + city.waiting, 0),
		running: cityList.reduce((sum, city) => sum + city.running, 0),
	};
}

/* ---------- requests ---------- */

const listedOf = (key: string): Listed =>
	state.listed.get(key) ?? { sites: [], incidents: [], memories: [] };

/** A plot on the world map: whole numbers near the middle. */
export function plotField(value: unknown): IslandPlot {
	const plot = record(value, "plot");
	const axis = (raw: unknown, name: string) => {
		if (typeof raw !== "number" || !Number.isInteger(raw) || Math.abs(raw) > 8)
			throw new RequestError(`${name} is not a valid number`);
		return raw;
	};
	return { x: axis(plot.x, "plot.x"), y: axis(plot.y, "plot.y") };
}

async function plotsKeyOf(context: HostContext, key: string | undefined) {
	const city = await cityFor(context, key);
	return { city, key: city.here ? PLOTS_KEY : `${PLOTS_KEY}:${city.key}` };
}

async function knownCity(context: HostContext, key: string): Promise<void> {
	if (!(await cities(context)).some((city) => city.key === key))
		throw new RequestError("That city is not known");
}

export const headquartersHandlers: Handlers = {
	/** The city on screen, as the shell's page gets it. */
	"headquarters.model": handler(
		(input) => ({ city: cityField(input), visit: flag(input.visit, "visit") }),
		({ city, visit }, context) => cityModel(context, city, visit),
	),
	/** Every city on the world map. */
	"headquarters.world": handler(
		(input) => ({ city: cityField(input), fresh: flag(input.fresh, "fresh") }),
		async ({ city, fresh }, context) => ({
			world: await worldView(context, city, fresh),
		}),
	),
	/** Decisions waiting in every city whose HitchQuill runs (the top bar's
	 * count), and how much runs. */
	"headquarters.attention": handler(
		() => ({}),
		async (_params, context) => {
			// As in the shell: the tab's count is this app's own decisions.
			const here = await cityFor(context, undefined);
			const daemon = await daemonOf(context, here);
			const approvals = await daemon
				.listApprovals()
				.then((result) => result.items.length)
				.catch(() => 0);
			return { waiting: approvals };
		},
	),
	"headquarters.decide": handler(
		(input) => ({
			city: cityField(input),
			requestId: id(input.requestId, "requestId"),
			approve: flag(input.approve, "approve"),
		}),
		async ({ city, requestId, approve }, context) => {
			const target = await cityFor(context, city);
			const daemon = await daemonOf(context, target);
			// Only a decision this city is waiting on now.
			const approval = findApproval(
				approvalInputs((await daemon.listApprovals()).items),
				requestId,
			);
			if (!approval) return { decided: false };
			await daemon.decideApproval({
				sessionId: approval.sessionId,
				runId: approval.runId,
				requestId: approval.requestId,
				decision: approve ? "approve" : "deny",
				choice: approve ? "this-time" : "deny",
			});
			return { decided: true };
		},
	),
	"headquarters.dismissAway": handler(
		(input) => ({ city: cityField(input) }),
		async ({ city }, context) => {
			const target = await cityFor(context, city);
			state.away.set(target.key, undefined);
			await save(context, `${VISIT_KEY}:${target.key}`, Date.now());
			return { ok: true };
		},
	),
	"headquarters.setStill": handler(
		(input) => ({ value: flag(input.value, "value") }),
		async ({ value }, context) => {
			await save(context, STILL_KEY, value);
			return { ok: true };
		},
	),
	"headquarters.setView": handler(
		(input) => ({
			value: oneOf(input.value, "value", ["outside", "inside"] as const),
		}),
		async ({ value }, context) => {
			await save(context, VIEW_KEY, value);
			return { ok: true };
		},
	),
	"headquarters.look": handler(
		(input) => ({ value: record(input.value, "value") }),
		async ({ value }, context) => {
			const look = cleanLook(value, context.settings.get<Look>(LOOK_KEY));
			await save(context, LOOK_KEY, look);
			return { look };
		},
	),
	"headquarters.persona": handler(
		(input) => ({
			city: cityField(input),
			id: text(input.id, "id", { max: 300 }),
			value: record(input.value, "value"),
		}),
		async ({ city, id: siteId, value }, context) => {
			const target = await cityFor(context, city);
			// Only for a building on the map; a nameplate grants nothing.
			if (!listedOf(target.key).sites.some((site) => site.id === siteId))
				throw new RequestError("That building is not on the map");
			await save(context, PERSONA_KEY, {
				...(context.settings.get<Record<string, Persona>>(PERSONA_KEY) ?? {}),
				[siteId]: cleanPersona(value),
			});
			return { ok: true };
		},
	),
	"headquarters.swap": handler(
		(input) => ({
			city: cityField(input),
			a: text(input.a, "a", { max: 300 }),
			b: text(input.b, "b", { max: 300 }),
		}),
		async ({ city, a, b }, context) => {
			const { city: target, key } = await plotsKeyOf(context, city);
			const ids = new Set(listedOf(target.key).sites.map((site) => site.id));
			if (!ids.has(a) || !ids.has(b))
				throw new RequestError("Those buildings are not on the map");
			await save(
				context,
				key,
				swapPlots(
					context.settings.get<Record<string, number>>(key) ?? {},
					a,
					b,
				),
			);
			return { ok: true };
		},
	),
	"headquarters.districts": handler(
		(input) => ({ city: cityField(input) }),
		async ({ city }, context) => {
			const { city: target, key } = await plotsKeyOf(context, city);
			await save(
				context,
				key,
				groupPlots(
					listedOf(target.key).sites,
					context.settings.get<Record<string, number>>(key) ?? {},
				),
			);
			return { ok: true };
		},
	),
	"headquarters.autoLayout": handler(
		(input) => ({ city: cityField(input) }),
		async ({ city }, context) => {
			const { key } = await plotsKeyOf(context, city);
			await save(context, key, {});
			return { ok: true };
		},
	),
	/** Where an incident's recovery goes; the page navigates there. The
	 * incident stays until its source reports it fixed. */
	"headquarters.recover": handler(
		(input) => ({
			city: cityField(input),
			id: text(input.id, "id", { max: 300 }),
		}),
		async ({ city, id: incidentId }, context) => {
			const target = await cityFor(context, city);
			const listed = listedOf(target.key);
			const incident = listed.incidents.find((item) => item.id === incidentId);
			let nav: Nav | null = null;
			if (incident?.id.startsWith("task-signin:"))
				nav = { route: "library", arg: { tab: "signins" } };
			else if (incident?.kind === "signin")
				nav = {
					route: "library",
					arg: {
						tab: "connectors",
						connector: incident.id.slice("signin:".length),
					},
				};
			else if (incident?.kind === "ratelimit")
				nav = {
					route: "workspace",
					arg: {
						sessionId: incident.id.slice("ratelimit:".length),
						...folderArg(target),
					},
				};
			else if (incident?.kind === "failed")
				nav =
					listed.sites.find((site) => site.id === incident.siteId)?.nav ?? null;
			else if (incident?.kind === "budget")
				nav = { route: "library", arg: { tab: "usage" } };
			return { nav };
		},
	),
	/** Opens the merge request a memory carries: only that link, only https. */
	"headquarters.memoryUrl": handler(
		(input) => ({
			city: cityField(input),
			id: text(input.id, "id", { max: 300 }),
		}),
		async ({ city, id: memoryId }, context) => {
			const target = await cityFor(context, city);
			const url = listedOf(target.key).memories.find(
				(item) => item.id === memoryId,
			)?.url;
			if (!url?.startsWith("https://")) return { opened: false };
			await context.openExternal(url);
			return { opened: true };
		},
	),
	/** Follows a chat's running run: its id, or why there is none. */
	"headquarters.follow": handler(
		(input) => ({
			city: cityField(input),
			sessionId: id(input.sessionId, "sessionId"),
		}),
		async ({ city, sessionId }, context) => {
			const target = await cityFor(context, city);
			const daemon = await daemonOf(context, target);
			const chats = await daemon
				.listSessionSummaries({ limit: 500 })
				.catch(() => [] as Summary[]);
			const title =
				chats.find((chat) => chat.id === sessionId)?.title?.trim() || "A chat";
			try {
				const [run] = await daemon.listRuns({
					threadId: sessionId,
					status: "running",
					limit: 1,
				});
				if (!run)
					return {
						title,
						done: true,
						lines: ["Nothing is running in this chat right now"],
					};
				return { title, runId: run.identity.runId, done: false, lines: [] };
			} catch {
				return { title, done: true, lines: ["Its activity could not be read"] };
			}
		},
	),
	/** A followed run's next steps, one short line each (never arguments,
	 * output or prompts). */
	"headquarters.followEvents": handler(
		(input) => ({
			city: cityField(input),
			runId: id(input.runId, "runId"),
			cursor: count(input.cursor ?? 0, "cursor"),
		}),
		async ({ city, runId, cursor }, context) => {
			const target = await cityFor(context, city);
			const daemon = await daemonOf(context, target);
			const page = await daemon.getRunEvents({ runId, cursor, limit: 500 });
			const lines: string[] = [];
			let done = false;
			for (const event of page.events) {
				const line = describeFollowStep(event);
				if (line && line !== lines.at(-1)) lines.push(line);
				if (
					event.kind === "run.completed" ||
					event.kind === "run.failed" ||
					event.kind === "run.cancelled"
				)
					done = true;
			}
			return { lines, cursor: page.nextCursor, done };
		},
	),
	"headquarters.islandMove": handler(
		(input) => ({
			key: text(input.key, "key", { max: 600 }),
			plot: plotField(input.plot),
		}),
		async ({ key, plot }, context) => {
			await knownCity(context, key);
			const plots = {
				...(context.settings.get<Record<string, IslandPlot>>(ISLANDS_KEY) ??
					{}),
			};
			const taken = Object.entries(plots).find(
				([other, spot]) =>
					other !== key && spot.x === plot.x && spot.y === plot.y,
			);
			// Dropping on another island swaps the two.
			if (taken && plots[key]) plots[taken[0]] = plots[key];
			else if (taken) return { moved: false };
			plots[key] = plot;
			await save(context, ISLANDS_KEY, plots);
			await save(context, LAYOUT_KEY, LAYOUT_VERSION);
			return { moved: true };
		},
	),
	"headquarters.islandsAuto": handler(
		() => ({}),
		async (_params, context) => {
			await save(context, ISLANDS_KEY, {});
			await save(context, LAYOUT_KEY, LAYOUT_VERSION);
			return { ok: true };
		},
	),
	"headquarters.routes": handler(
		(input) => ({ hidden: flag(input.hidden, "hidden") }),
		async ({ hidden }, context) => {
			await save(context, HIDE_ROUTES_KEY, hidden);
			return { ok: true };
		},
	),
	/** A person's look for one city; none restores the worked-out one. */
	"headquarters.cityLook": handler(
		(input) => {
			const key = text(input.key, "key", { max: 600 });
			if (input.value === null || input.value === undefined)
				return { key, value: undefined };
			const value = record(input.value, "value");
			const purpose = oneOf(
				value.purpose,
				"purpose",
				Object.keys(STYLE) as Array<keyof typeof STYLE>,
			);
			const palette =
				value.palette === undefined
					? undefined
					: record(value.palette, "palette");
			const accent =
				palette?.accent === undefined
					? undefined
					: text(palette.accent, "accent", { max: 7 });
			if (accent !== undefined && !/^#[0-9a-f]{6}$/i.test(accent))
				throw new RequestError("accent is not a colour");
			return {
				key,
				value: { purpose, ...(accent ? { palette: { accent } } : {}) },
			};
		},
		async ({ key, value }, context) => {
			await knownCity(context, key);
			const looks = {
				...(context.settings.get<Record<string, unknown>>(CITY_LOOKS_KEY) ??
					{}),
			};
			if (value) looks[key] = value;
			else delete looks[key];
			await save(context, CITY_LOOKS_KEY, looks);
			state.cities = undefined;
			return { ok: true };
		},
	),
};

/** A run left marked running by a computer that stopped mid-turn (a quit,
 * a crash, a restart weeks ago) is not work in progress. A live run writes
 * to its record as it goes, so one untouched for hours is a leftover. */
export const STALE_RUN_MS = 3 * 60 * 60_000;

export function liveRun(
	run: { status?: string; updatedAt?: string },
	now = Date.now(),
): boolean {
	const at = Date.parse(run.updatedAt ?? "");
	return Number.isFinite(at) && now - at < STALE_RUN_MS;
}
