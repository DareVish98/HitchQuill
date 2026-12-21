import { resolve } from "node:path";
import type * as vscode from "vscode";
import { readChatFolders } from "./chatFolders";
import {
	type Bridge,
	bridgesFor,
	type CollaborationLog,
	DELIVER_MS,
	lanesNow,
	type RunTrack,
	remember,
	touchesFrom,
} from "./cityActivity";
import {
	type ChatSummaryLike,
	type CityChats,
	cityFolders,
	cityRows,
	waitingBySession,
} from "./cityChats";
import {
	type CityLook,
	type CityRoute,
	cleanCityLook,
	type IslandPlot,
	learnFromChats,
	ownerOf,
	PERSONAL_CITY,
	placeIslands,
	routesBetween,
	STYLE,
} from "./cityIdentity";
import { towerFloors } from "./headquartersLogic";
import { listCities, type RepoCity } from "./repoCities";
import type { DaemonClient } from "./rpc";

/**
 * Headquarters' world: every repository HitchQuill has worked in as a city,
 * and Personal for work outside one. The cities, their live counts and the
 * islands' places. Counts come only from daemons that are running already;
 * looking at the map never starts one. Entering a city does.
 */

const ISLANDS_KEY = "hitchquill.headquarters.islands";
const CITY_LOOKS_KEY = "hitchquill.headquarters.cityLooks";
const CITY_STATS_KEY = "hitchquill.headquarters.cityStats";
const HIDE_ROUTES_KEY = "hitchquill.headquarters.hideRoutes";
const LEARNED_KEY = "hitchquill.headquarters.personalLearned";
const LOG_KEY = "hitchquill.headquarters.collaborations";
const COUNTED_KEY = "hitchquill.headquarters.collaborationRuns";
/** When each folder's finished runs were last looked back over. */
const LOOKED_BACK_KEY = "hitchquill.headquarters.lookedBack";
/** How often finished runs are looked over, and how many each time. */
const LOOK_BACK_GAP = 6 * 3_600_000;
const LOOK_BACK_RUNS = 60;
const LOOK_BACK_PAGES = 4;
/** Activity is read at most this often, however often the map is drawn. */
const SCAN_GAP = 5_000;
/** Runs watched per city at once, and events read per run each time. */
const MAX_RUNS = 12;
const EVENTS_PAGE = 300;
/** How long the list of cities is kept before folders are read again. */
const CITIES_TTL = 60_000;

export type CityDaemon = Pick<
	DaemonClient,
	| "listApprovals"
	| "listSessionSummaries"
	| "listRuns"
	| "decideApproval"
	| "onUpdate"
> &
	Partial<Pick<DaemonClient, "listMcp" | "listSubagents">> &
	Partial<Pick<DaemonClient, "getRunEvents" | "getServerUsage">>;

/** What the world asks the rest of the app for. */
export type WorldSource = {
	/** Folders HitchQuill has worked in (recent, this window's, the registry's). */
	roots(): Promise<string[]>;
	/** This window's own folder; undefined for a window with none (home). */
	current(): string | undefined;
	/** The daemon of another repository's folder (started when needed). */
	daemonFor(root: string): Promise<CityDaemon>;
	/** Opens a chat of that folder's repository, through its own chat manager. */
	openChat(root: string, sessionId: string): Promise<void>;
	/** Starts a new chat in that folder's repository, with text typed already. */
	newChat(root: string, text?: string): Promise<void>;
	/** A folder's saved chats, read without a daemon (encrypted ones need one). */
	readChats?(
		root: string,
	): Promise<readonly ChatSummaryLike[] | "encrypted" | undefined>;
	/** Whether a folder whose saved chats are encrypted has its HitchQuill
	 * started to read them (the app layout: its one window lists every
	 * project's chats). Off, the city shows its chats once it runs. */
	startForEncrypted?(): boolean;
};

/** A city a new chat can go to, for the composer's picker. */
export type CityChoice = {
	key: string;
	name: string;
	accent: string;
	primary: string;
	personal: boolean;
};

/** One city as the rest of the app needs it to list that city's own things. */
export type CityScope = {
	key: string;
	roots: string[];
	primary: string;
	/** Whether this is the window's own city. */
	here: boolean;
	/** Whether a folder or repository URL belongs to this city. */
	owns(place: string | undefined): boolean;
};

/** What a city remembers between visits: its last skyline. */
type CityStats = { floors: number; sites: number; at: number };

export type WorldCity = {
	key: string;
	name: string;
	summary?: string;
	style: string;
	purpose: CityLook["purpose"];
	palette: CityLook["palette"];
	traits: string[];
	/** The repository's path (`team/project`), or "No repository". */
	label: string;
	worktrees: number;
	running: number;
	waiting: number;
	/** Whether the counts are live (a daemon runs) or the last ones seen. */
	live: boolean;
	floors: number;
	sites: number;
	plot: IslandPlot;
	current: boolean;
	here: boolean;
};

export type WorldView = {
	cities: WorldCity[];
	/** Roads: one city depends on a package another publishes. */
	routes: CityRoute[];
	/** One bridge per pair of cities, with its evidence and what moves now. */
	bridges: Bridge[];
	viewing: string;
	here: string;
	hideRoutes: boolean;
	waiting: number;
	running: number;
};

/** A city's tower and offices: as last seen in its Headquarters, and never
 * lower than its chats alone would build. */
export function skyline(
	kept: { floors: number; sites: number } | undefined,
	chats: number | undefined,
): { floors: number; sites: number } {
	const count = chats ?? 0;
	return {
		floors: Math.max(kept?.floors ?? 1, towerFloors(count)),
		sites: Math.max(kept?.sites ?? 0, Math.min(7, Math.ceil(count / 20))),
	};
}

export class HeadquartersWorld {
	private cached: RepoCity[] | undefined;
	private cachedAt = 0;
	private loading: Promise<RepoCity[]> | undefined;
	/** Runs being watched for work in other cities, by city and run. */
	private readonly tracks = new Map<string, RunTrack>();
	private scannedAt = 0;
	private chatGroups:
		| { except: string | undefined; at: number; groups: CityChats[] }
		| undefined;
	private scanning: Promise<void> | undefined;
	/** Chat titles and orchestration steps per city, read once a minute. */
	private readonly chatInfo = new Map<
		string,
		{
			at: number;
			chats: Map<string, { title: string; step: boolean }>;
		}
	>();

	constructor(
		private readonly context: vscode.ExtensionContext,
		readonly source: WorldSource,
	) {}

	/** Every city, read again at most once a minute (or when `fresh`). */
	async cities(fresh = false): Promise<RepoCity[]> {
		if (!fresh && this.cached && Date.now() - this.cachedAt < CITIES_TTL)
			return this.cached;
		this.loading ??= (async () => {
			const roots = await this.source.roots().catch(() => [] as string[]);
			const here = this.source.current();
			const cities = await listCities({
				roots: here ? [here, ...roots] : roots,
				looks:
					this.context.globalState.get<Record<string, unknown>>(
						CITY_LOOKS_KEY,
					) ?? {},
				clean: cleanCityLook,
			});
			this.cached = cities;
			this.cachedAt = Date.now();
			return cities;
		})().finally(() => {
			this.loading = undefined;
		});
		return this.loading;
	}

	/** The city of a folder (this window's when none is given). */
	async cityOf(root?: string): Promise<RepoCity | undefined> {
		const folder = root ?? this.source.current();
		const cities = await this.cities();
		if (!folder) return cities.find((city) => city.key === PERSONAL_CITY);
		const path = resolve(folder);
		return cities.find((city) => city.roots.includes(path));
	}

	find(key: string): RepoCity | undefined {
		return this.cached?.find((city) => city.key === key);
	}

	/** What the rest of the app needs to list one city's own things. */
	async scope(key: string): Promise<CityScope | undefined> {
		const cities = await this.cities();
		const city = cities.find((item) => item.key === key);
		if (!city) return undefined;
		const here = (await this.cityOf())?.key ?? PERSONAL_CITY;
		return {
			key,
			roots: city.roots,
			primary: city.primary,
			here: key === here,
			owns: (place) => ownerOf(place, cities) === key,
		};
	}

	/** Personal learns what kind of work happens there from its chat titles. */
	async learn(titles: string[]): Promise<void> {
		const learned = learnFromChats(titles);
		const before =
			this.context.globalState.get<ReturnType<typeof learnFromChats>>(
				LEARNED_KEY,
			);
		if (JSON.stringify(before) === JSON.stringify(learned)) return;
		await this.context.globalState.update(LEARNED_KEY, learned);
	}

	/** Keeps the skyline a city showed, for the map while its daemon sleeps. */
	async remember(key: string, stats: Omit<CityStats, "at">): Promise<void> {
		const all =
			this.context.globalState.get<Record<string, CityStats>>(CITY_STATS_KEY) ??
			{};
		const before = all[key];
		if (
			before &&
			before.floors === stats.floors &&
			before.sites === stats.sites
		)
			return;
		await this.context.globalState.update(CITY_STATS_KEY, {
			...all,
			[key]: { ...stats, at: Date.now() },
		});
	}

	/**
	 * Reads what agents in each live city did in other cities since the last
	 * look: only new events of running runs, a few runs per city. A run that
	 * reached another city counts once toward that pair's collaborations
	 * (an orchestration's delegation never does: it is drawn while it lasts).
	 */
	private async scan(cities: RepoCity[], viewing: string): Promise<void> {
		if (Date.now() - this.scannedAt < SCAN_GAP) return this.scanning;
		this.scannedAt = Date.now();
		this.scanning = (async () => {
			const owner = (place: string) => ownerOf(place, cities);
			let log = this.context.globalState.get<CollaborationLog>(LOG_KEY) ?? {};
			const counted = new Set(
				this.context.globalState.get<string[]>(COUNTED_KEY) ?? [],
			);
			let changed = false;
			const now = Date.now();
			const lookedBack = {
				...(this.context.globalState.get<Record<string, number>>(
					LOOKED_BACK_KEY,
				) ?? {}),
			};
			let lookedChanged = false;
			// Cities are read side by side; a city's own folders one by one, as
			// each one's stopped runs are judged against what it lists.
			const scanCity = async (city: RepoCity): Promise<void> => {
				if (city.key === PERSONAL_CITY) return;
				const roots =
					city.key === viewing && !city.live.includes(city.primary)
						? [city.primary, ...city.live]
						: city.live;
				for (const root of roots) {
					let daemon: CityDaemon;
					try {
						daemon = await this.source.daemonFor(root);
					} catch {
						continue;
					}
					const events = daemon.getRunEvents?.bind(daemon);
					if (!events) continue;
					const chats = await this.chatsOf(city.key, daemon);
					const [running, waiting] = await Promise.all([
						daemon.listRuns({ status: "running", limit: 50 }).catch(() => []),
						daemon.listRuns({ status: "waiting", limit: 50 }).catch(() => []),
					]);
					const live = new Set<string>();
					const readRun = async (
						run: (typeof running)[number],
					): Promise<void> => {
						const id = `${city.key}:${run.identity.runId}`;
						live.add(id);
						const chat = chats.get(run.identity.threadId);
						const track: RunTrack = this.tracks.get(id) ?? {
							home: city.key,
							threadId: run.identity.threadId,
							...(chat?.title ? { title: chat.title } : {}),
							orchestration: chat?.step === true,
							cursor: 0,
							reached: {},
						};
						this.tracks.set(id, track);
						try {
							const page = await events({
								runId: run.identity.runId,
								cursor: track.cursor,
								limit: EVENTS_PAGE,
							});
							track.cursor = page.nextCursor;
							for (const touch of touchesFrom(page.events, city.key, owner)) {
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
									track.reached[touch.to] = {
										kind: touch.kind,
										at: touch.at,
									};
							}
						} catch {
							// The next look reads from the same place.
						}
					};
					await Promise.all(
						[...running, ...waiting].slice(0, MAX_RUNS).map(readRun),
					);
					// Runs that finished while nothing watched them (before this
					// map existed, or with the app closed) still made bridges: look
					// back over the latest ones, then only those finished since.
					const since = lookedBack[root] ?? 0;
					if (now - since > LOOK_BACK_GAP) {
						lookedBack[root] = now;
						lookedChanged = true;
						const done = await daemon
							.listRuns({ status: "completed", limit: LOOK_BACK_RUNS })
							.catch(() => []);
						for (const run of done) {
							const at = Date.parse(run.completedAt ?? run.updatedAt);
							if (since && !(at > since)) break;
							if (chats.get(run.identity.threadId)?.step) continue;
							const reached = new Map<string, number>();
							let cursor = 0;
							for (let page = 0; page < LOOK_BACK_PAGES; page++) {
								const read = await events({
									runId: run.identity.runId,
									cursor,
									limit: EVENTS_PAGE,
								}).catch(() => undefined);
								if (!read) break;
								for (const touch of touchesFrom(read.events, city.key, owner))
									reached.set(
										touch.to,
										Math.max(reached.get(touch.to) ?? 0, touch.at),
									);
								if (!read.events.length || read.nextCursor <= cursor) break;
								cursor = read.nextCursor;
							}
							for (const [to, touchedAt] of reached) {
								const mark = `${city.key}>${to}:${run.identity.runId}`;
								if (counted.has(mark)) continue;
								counted.add(mark);
								const chat = chats.get(run.identity.threadId);
								log = remember(
									log,
									city.key,
									to,
									{
										threadId: run.identity.threadId,
										...(chat?.title ? { title: chat.title } : {}),
									},
									touchedAt,
								);
								changed = true;
							}
						}
					}
					// A watched run that stopped: a completed one takes its result home.
					for (const [id, track] of this.tracks) {
						if (
							track.home !== city.key ||
							live.has(id) ||
							track.ended ||
							track.deliveredAt !== undefined
						)
							continue;
						const runId = id.slice(city.key.length + 1);
						try {
							const page = await events({
								runId,
								cursor: track.cursor,
								limit: EVENTS_PAGE,
							});
							const completed = page.events.some(
								(event) => event.kind === "run.completed",
							);
							if (completed && Object.keys(track.reached).length)
								track.deliveredAt = now;
							else track.ended = true;
						} catch {
							track.ended = true;
						}
					}
				}
			};
			await Promise.all(cities.map(scanCity));
			for (const [id, track] of this.tracks)
				if (
					track.ended ||
					(track.deliveredAt !== undefined &&
						now - track.deliveredAt > DELIVER_MS)
				)
					this.tracks.delete(id);
			if (lookedChanged)
				await this.context.globalState.update(LOOKED_BACK_KEY, lookedBack);
			if (changed) {
				await this.context.globalState.update(LOG_KEY, log);
				await this.context.globalState.update(
					COUNTED_KEY,
					[...counted].slice(-500),
				);
			}
		})().finally(() => {
			this.scanning = undefined;
		});
		return this.scanning;
	}

	/** A city's chat titles and which chats are orchestration steps. */
	private async chatsOf(
		key: string,
		daemon: CityDaemon,
	): Promise<Map<string, { title: string; step: boolean }>> {
		const cached = this.chatInfo.get(key);
		if (cached && Date.now() - cached.at < CITIES_TTL) return cached.chats;
		const list = await allSummaries(daemon).catch(() => []);
		const chats = new Map(
			list.map((chat) => [
				chat.id,
				{
					title: chat.title ?? "",
					step: Boolean(chat.parentSessionId) && chat.sideChat !== true,
				},
			]),
		);
		this.chatInfo.set(key, { at: Date.now(), chats });
		return chats;
	}

	/**
	 * The map: every city with its counts. The city on screen gives its own
	 * (from the model just built); others ask their daemon only if it runs.
	 */
	async view(viewing: {
		key: string;
		running: number;
		waiting: number;
	}): Promise<WorldView> {
		const cities = await this.cities();
		const here = (await this.cityOf())?.key ?? PERSONAL_CITY;
		await this.scan(cities, viewing.key).catch(() => undefined);
		const stats =
			this.context.globalState.get<Record<string, CityStats>>(CITY_STATS_KEY) ??
			{};
		const plots = placeIslands(
			cities.map((city) => city.key),
			this.context.globalState.get<Record<string, IslandPlot>>(ISLANDS_KEY) ??
				{},
			here,
		);
		void this.context.globalState.update(ISLANDS_KEY, plots);
		const counted = await Promise.all(
			cities.map(async (city) => {
				if (city.key === viewing.key)
					return {
						running: viewing.running,
						waiting: viewing.waiting,
						live: true,
					};
				if (!city.live.length) return { running: 0, waiting: 0, live: false };
				let running = 0;
				let waiting = 0;
				await Promise.all(
					city.live.map(async (root) => {
						try {
							const daemon = await this.source.daemonFor(root);
							const [approvals, runs] = await Promise.all([
								daemon.listApprovals(),
								daemon.listRuns({ status: "running", limit: 200 }),
							]);
							waiting += approvals.items.length;
							running += runs.length;
							// Personal learns from its chats even while another city is on screen.
							if (city.key === PERSONAL_CITY)
								void daemon
									.listSessionSummaries({ limit: 300 })
									.then((chats) => this.learn(chats.map((chat) => chat.title)))
									.catch(() => undefined);
						} catch {
							// A daemon that stopped since the registry was read: nothing live.
						}
					}),
				);
				return { running, waiting, live: true };
			}),
		);
		const learned =
			this.context.globalState.get<ReturnType<typeof learnFromChats>>(
				LEARNED_KEY,
			);
		const list: WorldCity[] = cities.map((city, index) => {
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
				label: label(city.key),
				worktrees: city.roots.length - 1,
				...counted[index],
				// A city never opened here has no skyline kept yet: its chats
				// still show how much has happened there.
				...skyline(stats[city.key], this.chatInfo.get(city.key)?.chats.size),
				plot: plots[city.key] ?? { x: index, y: 0 },
				current: city.key === viewing.key,
				here: city.key === here,
			};
		});
		const routes = routesBetween(cities);
		return {
			cities: list,
			routes,
			bridges: bridgesFor({
				routes,
				log: this.context.globalState.get<CollaborationLog>(LOG_KEY) ?? {},
				lanes: lanesNow(this.tracks.values(), Date.now()),
				cities: cities.map((city) => city.key),
				now: Date.now(),
			}),
			viewing: viewing.key,
			here,
			hideRoutes:
				this.context.globalState.get<boolean>(HIDE_ROUTES_KEY) === true,
			waiting: list.reduce((sum, city) => sum + city.waiting, 0),
			running: list.reduce((sum, city) => sum + city.running, 0),
		};
	}

	/** Every city a chat can go to: Personal first, then by name. */
	async choices(): Promise<CityChoice[]> {
		return (await this.cities()).map((city) => this.choice(city));
	}

	private choice(city: RepoCity): CityChoice {
		return {
			key: city.key,
			name: city.name,
			accent: city.look.palette.accent,
			primary: city.primary,
			personal: city.key === PERSONAL_CITY,
		};
	}

	/**
	 * Every other city's chats, for the one Workspace list. A running daemon
	 * is asked; otherwise the folder's saved chats are read. Looking never
	 * starts a daemon. Kept for a few seconds so redraws stay cheap.
	 */
	async cityChats(except: string | undefined): Promise<CityChats[]> {
		const cached = this.chatGroups;
		if (cached && cached.except === except && Date.now() - cached.at < 15_000)
			return cached.groups;
		const cities = (await this.cities()).filter((city) => city.key !== except);
		const groups = await Promise.all(
			cities.map(async (city): Promise<CityChats> => {
				let locked = false;
				const layouts = city.roots.slice(0, 8).map((root) => {
					try {
						return readChatFolders(root);
					} catch {
						return { version: 1 as const, folders: [], membership: {} };
					}
				});
				const folders = await Promise.all(
					city.roots.slice(0, 8).map(async (root, index) => {
						const membership = layouts[index]?.membership ?? {};
						if (city.live.includes(root))
							try {
								const daemon = await this.source.daemonFor(root);
								const [chats, approvals] = await Promise.all([
									allSummaries(daemon),
									daemon.listApprovals().catch(() => ({ items: [] })),
								]);
								return {
									root,
									chats,
									waitingBySession: waitingBySession(approvals.items),
									membership,
								};
							} catch {
								// Stopped since the registry was read: read its file instead.
							}
						const saved = await this.source
							.readChats?.(root)
							.catch(() => undefined);
						if (saved === "encrypted" && this.source.startForEncrypted?.())
							try {
								const daemon = await this.source.daemonFor(root);
								const [chats, approvals] = await Promise.all([
									allSummaries(daemon),
									daemon.listApprovals().catch(() => ({ items: [] })),
								]);
								return {
									root,
									chats,
									waitingBySession: waitingBySession(approvals.items),
									membership,
								};
							} catch {
								// It would not start: say so, as when it is off.
							}
						if (saved === "encrypted") locked = true;
						return {
							root,
							chats: Array.isArray(saved) ? saved : [],
							membership,
						};
					}),
				);
				const rows = cityRows(folders);
				const own = cityFolders(layouts);
				return {
					...this.choice(city),
					...(own.length ? { folders: own } : {}),
					live: city.live.length > 0,
					...rows,
					...(locked && !rows.chats.length ? { locked: true } : {}),
				};
			}),
		);
		this.chatGroups = { except, at: Date.now(), groups };
		return groups;
	}

	/** Forgets the chat lists, so the next one is read again (after a change). */
	forgetChats(): void {
		this.chatGroups = undefined;
	}

	/** Moves an island to a free plot the person chose. */
	async move(key: string, plot: unknown): Promise<boolean> {
		const item = (plot && typeof plot === "object" ? plot : {}) as Record<
			string,
			unknown
		>;
		const x = Number(item.x);
		const y = Number(item.y);
		if (
			!this.find(key) ||
			!Number.isInteger(x) ||
			!Number.isInteger(y) ||
			Math.abs(x) > 8 ||
			Math.abs(y) > 8
		)
			return false;
		const plots = {
			...(this.context.globalState.get<Record<string, IslandPlot>>(
				ISLANDS_KEY,
			) ?? {}),
		};
		const taken = Object.entries(plots).find(
			([other, spot]) => other !== key && spot.x === x && spot.y === y,
		);
		// Dropping on another island swaps the two.
		if (taken && plots[key]) plots[taken[0]] = plots[key];
		else if (taken) return false;
		plots[key] = { x, y };
		await this.context.globalState.update(ISLANDS_KEY, plots);
		return true;
	}

	async automatic(): Promise<void> {
		await this.context.globalState.update(ISLANDS_KEY, {});
	}

	async routes(hidden: boolean): Promise<void> {
		await this.context.globalState.update(HIDE_ROUTES_KEY, hidden);
	}

	/** A person's choice of look for one city; `undefined` restores the worked-out one. */
	async setLook(key: string, value: unknown): Promise<void> {
		if (!this.find(key)) return;
		const looks = {
			...(this.context.globalState.get<Record<string, unknown>>(
				CITY_LOOKS_KEY,
			) ?? {}),
		};
		const item = (value && typeof value === "object" ? value : undefined) as
			| Record<string, unknown>
			| undefined;
		if (!item || (typeof item.purpose === "string" && !(item.purpose in STYLE)))
			delete looks[key];
		else looks[key] = { purpose: item.purpose, palette: item.palette };
		await this.context.globalState.update(CITY_LOOKS_KEY, looks);
		this.cachedAt = 0;
	}
}

/** `team/project` from a city key; Personal and local folders say so. */
export function label(key: string): string {
	if (key === PERSONAL_CITY) return "No repository";
	if (key.startsWith("git:"))
		return key.slice(4).split("/").slice(1).join("/") || key.slice(4);
	return "Local folder";
}

/** Every chat a city's daemon keeps, a page at a time (folder counts and
 * folder contents need them all, not the newest 200). Stops at 5,000. */
async function allSummaries(
	daemon: Pick<CityDaemon, "listSessionSummaries">,
): Promise<ChatSummaryLike[]> {
	const out: ChatSummaryLike[] = [];
	for (;;) {
		const page = await daemon.listSessionSummaries({
			offset: out.length,
			limit: 200,
		});
		out.push(...page);
		if (page.length < 200 || out.length >= 5000) return out;
	}
}
