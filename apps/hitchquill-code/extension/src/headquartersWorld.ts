import { resolve } from "node:path";
import type * as vscode from "vscode";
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
	/** Starts a new chat in that folder's repository. */
	newChat(root: string): Promise<void>;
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
	viewing: string;
	here: string;
	hideRoutes: boolean;
	waiting: number;
	running: number;
};

export class HeadquartersWorld {
	private cached: RepoCity[] | undefined;
	private cachedAt = 0;
	private loading: Promise<RepoCity[]> | undefined;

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
				for (const root of city.live) {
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
							await daemon
								.listSessionSummaries({ limit: 300 })
								.then((chats) => this.learn(chats.map((chat) => chat.title)))
								.catch(() => undefined);
					} catch {
						// A daemon that stopped since the registry was read: nothing live.
					}
				}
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
				floors: stats[city.key]?.floors ?? 1,
				sites: stats[city.key]?.sites ?? 0,
				plot: plots[city.key] ?? { x: index, y: 0 },
				current: city.key === viewing.key,
				here: city.key === here,
			};
		});
		return {
			cities: list,
			routes: routesBetween(cities),
			viewing: viewing.key,
			here,
			hideRoutes:
				this.context.globalState.get<boolean>(HIDE_ROUTES_KEY) === true,
			waiting: list.reduce((sum, city) => sum + city.waiting, 0),
			running: list.reduce((sum, city) => sum + city.running, 0),
		};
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
