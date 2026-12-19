import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { PERSONAL_CITY } from "./cityIdentity";
import type { EditionService } from "./editionService";
import { describeFollowStep } from "./headquartersFollow";
import {
	type ApprovalInput,
	bornTimes,
	cleanLook,
	cleanPersona,
	type FolderInput,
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
	type RunInput,
	type SiteInput,
	type Spend,
	swapPlots,
} from "./headquartersLogic";
import {
	type CityScope,
	HeadquartersWorld,
	type WorldSource,
} from "./headquartersWorld";
import { MiniHeadquarters } from "./miniHeadquarters";
import type { DaemonClient } from "./rpc";
import { trackPanel } from "./uiViews";

const VIEW_TYPE = "hitchquill.headquarters";
const PLAIN = "hitchquill.headquarters.plain";
const STILL_KEY = "hitchquill.headquarters.still";
const VIEW_KEY = "hitchquill.headquarters.view";
const PLOTS_KEY = "hitchquill.headquarters.plots";
const SEEN_KEY = "hitchquill.headquarters.seen";
const VISIT_KEY = "hitchquill.headquarters.lastVisit";
const LOOK_KEY = "hitchquill.headquarters.look";
const PERSONA_KEY = "hitchquill.headquarters.personas";
/** How long today's spend is kept before the server is asked again. */
const SPEND_TTL = 5 * 60_000;
/** How often a followed run's events are read. */
const FOLLOW_POLL = 1_500;
/** How long a look counts as a visit before the away summary starts again. */
const VISIT_GAP = 30 * 60_000;

/** A building, and the command its click runs (never one the page names). */
export type HeadquartersSite = SiteInput & {
	open: { command: string; args?: unknown[] };
};

type Daemon = Pick<
	DaemonClient,
	| "listApprovals"
	| "listSessionSummaries"
	| "listRuns"
	| "decideApproval"
	| "onUpdate"
> &
	Partial<Pick<DaemonClient, "getRunEvents" | "getServerUsage">>;

/** Live signals behind the incidents: connectors, cloud reachability, budget. */
export type HeadquartersSignals = {
	mcps?: McpHealthInput[];
	cloudOffline?: { since: string };
	budget?: { usedPercent: number; level: number | null; resetsAt?: string };
};

/** What the screen asks the rest of the app for, each optional. */
export type HeadquartersSources = {
	/** The live signals of one city (this window's when no scope is given). */
	signals?: (scope?: CityScope) => Promise<HeadquartersSignals>;
	/** Asks cloud tasks to try their service again. */
	recheckCloud?: () => void;
	/** Every repository as a city, and how to reach each one's chats. */
	world?: WorldSource;
};

/** Another repository's city, entered from the world map. */
type Viewing = {
	key: string;
	root: string;
	daemon: Daemon;
	listener: vscode.Disposable;
};

type Follow = {
	sessionId: string;
	runId?: string;
	cursor: number;
	lines: string[];
	done: boolean;
	timer?: ReturnType<typeof setTimeout>;
};

/**
 * The Headquarters screen: what needs you (with Approve and Deny), what is
 * working, recent chats and activity, and the building that grows with your
 * finished work. Levels count this person's finished chats in their own
 * history, so they follow the person, not the folder that is open.
 */
export class HeadquartersScreen implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;
	private approvals: ApprovalInput[] = [];
	/** The last visit this showing of the screen reports changes since. */
	private away: number | undefined;
	/** Whether the screen was on view at the last refresh. */
	private shown = false;
	private sites: HeadquartersSite[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly mini: MiniHeadquarters;
	private spend: Spend | undefined;
	private spendAt = 0;
	private incidents: Incident[] = [];
	private memories: Memory[] = [];
	private follow: Follow | undefined;
	/** Chat titles from the last refresh, for the follow feed. */
	private titles = new Map<string, string>();
	readonly world: HeadquartersWorld | undefined;
	/** Set while another repository's city is on screen. */
	private viewing: Viewing | undefined;
	/** Whether the page has said it is ready for messages. */
	private ready = false;
	/** A view to show once the page is ready (the World, for a home window). */
	private pendingFocus: "world" | undefined;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly daemon: Daemon,
		private readonly edition: EditionService,
		/** Scheduled tasks, orchestrations, cloud tasks and running agents of
		 * one city (this window's own when no scope is given). */
		private readonly listSites: (
			scope?: CityScope,
		) => Promise<HeadquartersSite[]> = async () => [],
		/** The person's chat folders of one city, for the tower's offices. */
		private readonly listFolders: (scope?: CityScope) =>
			| {
					folders: FolderInput[];
					membership: Record<string, string>;
			  }
			| Promise<{
					folders: FolderInput[];
					membership: Record<string, string>;
			  }> = () => ({ folders: [], membership: {} }),
		private readonly sources: HeadquartersSources = {},
	) {
		this.mini = new MiniHeadquarters(context, {
			expand: (decisions) => void this.expand(decisions),
			ready: () => void this.refresh(),
		});
		this.disposables.push(this.mini, {
			dispose: () => this.viewing?.listener.dispose(),
		});
		this.world = sources.world
			? new HeadquartersWorld(context, sources.world)
			: undefined;
		// The count on the Headquarters tab stays current with the screen closed.
		this.disposables.push(
			daemon.onUpdate(() => this.soon()),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration(PLAIN)) void this.refresh();
			}),
		);
		// Times ("5 min ago") move on while the screen is open.
		const poll = setInterval(() => {
			if (this.panel?.visible || this.mini.open) void this.refresh();
		}, 20_000);
		poll.unref?.();
		this.disposables.push({ dispose: () => clearInterval(poll) });
		void this.refresh();
	}

	/** The daemon of the city on screen: this window's, or the one entered. */
	private get active(): Daemon {
		return this.viewing?.daemon ?? this.daemon;
	}

	/** Shows another repository's city (or, for this window's own, comes home). */
	private async enterCity(key: string): Promise<void> {
		if (!this.world) return;
		const here = await this.world.cityOf();
		if (!key || key === here?.key) {
			this.leaveCity();
			return;
		}
		const city =
			this.world.find(key) ??
			(await this.world.cities(true)).find((item) => item.key === key);
		if (!city) return;
		const daemon = await this.world.source.daemonFor(city.primary);
		this.viewing?.listener.dispose();
		this.stopFollow();
		this.viewing = {
			key: city.key,
			root: city.primary,
			daemon,
			listener: daemon.onUpdate(() => this.soon()),
		};
	}

	private leaveCity(): void {
		this.viewing?.listener.dispose();
		this.viewing = undefined;
		this.stopFollow();
	}

	show(): void {
		if (this.panel) {
			this.panel.reveal(undefined, false);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			VIEW_TYPE,
			"Headquarters",
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: false },
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [
					vscode.Uri.joinPath(this.context.extensionUri, "media"),
				],
			},
		);
		this.panel = panel;
		trackPanel(panel, "headquarters");
		panel.iconPath = vscode.Uri.joinPath(
			this.context.extensionUri,
			"media",
			"icon.svg",
		);
		panel.webview.html = this.html(panel.webview);
		const listeners: vscode.Disposable[] = [];
		panel.webview.onDidReceiveMessage(
			(message: Record<string, unknown>) =>
				void this.receive(message).catch((error) =>
					vscode.window.showErrorMessage(
						`Headquarters: ${error instanceof Error ? error.message : String(error)}`,
					),
				),
			undefined,
			listeners,
		);
		panel.onDidChangeViewState(() => void this.refresh(), undefined, listeners);
		panel.onDidDispose(
			() => {
				this.panel = undefined;
				this.ready = false;
				this.shown = false;
				this.stopFollow();
				for (const listener of listeners) listener.dispose();
			},
			undefined,
			listeners,
		);
	}

	private async receive(message: Record<string, unknown>): Promise<void> {
		switch (message.type) {
			case "ready":
				this.ready = true;
				await this.refresh();
				return;
			case "decide": {
				const approval = findApproval(this.approvals, message.requestId);
				if (!approval) {
					await this.refresh();
					return;
				}
				await this.active.decideApproval(
					approval.sessionId,
					approval.runId,
					approval.requestId,
					message.approve === true,
				);
				await this.refresh();
				return;
			}
			case "open":
				if (
					typeof message.sessionId === "string" &&
					message.sessionId &&
					this.viewing &&
					this.world
				)
					await this.world.source.openChat(
						this.viewing.root,
						message.sessionId,
					);
				else if (typeof message.sessionId === "string" && message.sessionId)
					await vscode.commands.executeCommand(
						"hitchquill.openSession",
						message.sessionId,
					);
				return;
			case "openCityChat": {
				// A chat named on a bridge, opened in its own city's repository.
				if (
					!this.world ||
					typeof message.key !== "string" ||
					typeof message.sessionId !== "string" ||
					!message.sessionId
				)
					return;
				const city = this.world.find(message.key);
				if (!city) return;
				if ((await this.world.cityOf())?.key === city.key)
					await vscode.commands.executeCommand(
						"hitchquill.openSession",
						message.sessionId,
					);
				else await this.world.source.openChat(city.primary, message.sessionId);
				return;
			}
			case "building": {
				// Only a building this screen listed, with the command it was given.
				const site = this.sites.find((item) => item.id === message.id);
				if (site)
					await vscode.commands.executeCommand(
						site.open.command,
						...(site.open.args ?? []),
					);
				return;
			}
			case "create": {
				// A chat in another city starts in that repository.
				if (message.kind === "chat" && this.viewing && this.world) {
					await this.world.source.newChat(this.viewing.root);
					return;
				}
				// Only the creations this screen offers, each through its own flow.
				const command = {
					chat: "hitchquill.newChat",
					schedule: "hitchquill.openScheduled",
					orchestration: "hitchquill.newOrchestration",
					agent: "hitchquill.openLibrary",
				}[String(message.kind)];
				if (command)
					await vscode.commands.executeCommand(
						command,
						...(message.kind === "agent" ? ["agents"] : []),
					);
				return;
			}
			case "dismissAway":
				this.away = undefined;
				await this.context.globalState.update(VISIT_KEY, Date.now());
				await this.refresh();
				return;
			case "orchestrations":
				await vscode.commands.executeCommand(
					"hitchquill.shell.navigate",
					"orchestrations",
				);
				return;
			case "newChat":
				if (this.viewing && this.world)
					await this.world.source.newChat(this.viewing.root);
				else await vscode.commands.executeCommand("hitchquill.newChat");
				return;
			case "enterCity":
				await this.enterCity(
					typeof message.key === "string" ? message.key : "",
				);
				await this.refresh();
				return;
			case "leaveCity":
				this.leaveCity();
				await this.refresh();
				return;
			case "islandMove":
				if (typeof message.key === "string")
					await this.world?.move(message.key, message.plot);
				await this.refresh();
				return;
			case "islandsAuto":
				await this.world?.automatic();
				await this.refresh();
				return;
			case "routes":
				await this.world?.routes(message.hidden === true);
				await this.refresh();
				return;
			case "cityLook":
				if (typeof message.key === "string")
					await this.world?.setLook(message.key, message.value);
				await this.world?.cities(true);
				await this.refresh();
				return;
			case "worldRefresh":
				await this.world?.cities(true);
				await this.refresh();
				return;
			case "workspace":
				await vscode.commands.executeCommand(
					"hitchquill.shell.navigate",
					"workspace",
				);
				return;
			case "activity":
				await vscode.commands.executeCommand(
					"hitchquill.openLibrary",
					"activity",
				);
				return;
			case "plain":
				await vscode.workspace
					.getConfiguration()
					.update(
						PLAIN,
						message.value === true,
						vscode.ConfigurationTarget.Global,
					);
				return;
			case "still":
				await this.context.globalState.update(
					STILL_KEY,
					message.value === true,
				);
				await this.refresh();
				return;
			case "mini":
				await this.mini.show(
					this.context.globalState.get<Look>(LOOK_KEY)?.title ||
						vscode.workspace.name?.replace(/\s*\(Workspace\)$/, "") ||
						"Headquarters",
				);
				await this.refresh();
				return;
			case "recover": {
				// Only an incident this screen listed, through its own flow. The
				// incident stays until its source reports it fixed.
				const incident = this.incidents.find((item) => item.id === message.id);
				if (!incident) return;
				if (incident.kind === "signin")
					await vscode.commands.executeCommand(
						"hitchquill.manageMcp",
						incident.id.slice("signin:".length),
					);
				else if (incident.kind === "ratelimit")
					await vscode.commands.executeCommand(
						"hitchquill.openSession",
						incident.id.slice("ratelimit:".length),
					);
				else if (incident.kind === "failed") {
					const site = this.sites.find((item) => item.id === incident.siteId);
					if (site)
						await vscode.commands.executeCommand(
							site.open.command,
							...(site.open.args ?? []),
						);
				} else if (incident.kind === "runner") this.sources.recheckCloud?.();
				else if (incident.kind === "budget")
					await vscode.commands.executeCommand("hitchquill.openUsage");
				await this.refresh();
				return;
			}
			case "usage":
				await vscode.commands.executeCommand("hitchquill.openUsage");
				return;
			case "memoryUrl": {
				// Only a link the city's own memories carry, and only https.
				const url = this.memories.find((item) => item.id === message.id)?.url;
				if (url?.startsWith("https://"))
					await vscode.env.openExternal(vscode.Uri.parse(url));
				return;
			}
			case "look": {
				const look = cleanLook(
					message.value,
					this.context.globalState.get<Look>(LOOK_KEY),
				);
				await this.context.globalState.update(LOOK_KEY, look);
				this.mini.retitle(look.title);
				await this.refresh();
				return;
			}
			case "persona": {
				// Only for a building on the map; a nameplate grants nothing.
				if (!this.sites.some((site) => site.id === message.id)) return;
				const all = {
					...(this.context.globalState.get<Record<string, Persona>>(
						PERSONA_KEY,
					) ?? {}),
				};
				all[String(message.id)] = cleanPersona(message.value);
				await this.context.globalState.update(PERSONA_KEY, all);
				await this.refresh();
				return;
			}
			case "swap": {
				const ids = new Set(this.sites.map((site) => site.id));
				if (
					typeof message.a !== "string" ||
					typeof message.b !== "string" ||
					!ids.has(message.a) ||
					!ids.has(message.b)
				)
					return;
				await this.context.globalState.update(
					this.plotsKey(),
					swapPlots(this.plots(), message.a, message.b),
				);
				await this.refresh();
				return;
			}
			case "districts":
				await this.context.globalState.update(
					this.plotsKey(),
					groupPlots(this.sites, this.plots()),
				);
				await this.refresh();
				return;
			case "autoLayout":
				// Names, history and running work stay; only plots are given again.
				await this.context.globalState.update(this.plotsKey(), {});
				await this.refresh();
				return;
			case "follow":
				if (typeof message.sessionId === "string" && message.sessionId)
					await this.startFollow(message.sessionId);
				return;
			case "unfollow":
				this.stopFollow();
				return;
			case "view":
				if (message.value === "outside" || message.value === "inside") {
					await this.context.globalState.update(VIEW_KEY, message.value);
					await this.refresh();
				}
				return;
		}
	}

	/** Several updates in a row (a busy run) refresh once. */
	private soon(): void {
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.refresh();
		}, 600);
	}

	/** Each city keeps its own building plots; this window's keep the old key. */
	private plotsKey(): string {
		return this.viewing ? `${PLOTS_KEY}:${this.viewing.key}` : PLOTS_KEY;
	}

	private plots(): Record<string, number> {
		return (
			this.context.globalState.get<Record<string, number>>(this.plotsKey()) ??
			{}
		);
	}

	/** Today's spend, asked of the server at most every few minutes. */
	private async todaysSpend(now: number): Promise<Spend | undefined> {
		if (!this.daemon.getServerUsage) return undefined;
		if (this.spend && now - this.spendAt < SPEND_TTL) return this.spend;
		this.spendAt = now;
		const at = new Date(now).toISOString();
		try {
			const usage = await this.daemon.getServerUsage({ days: 1 });
			this.spend =
				usage.available && typeof usage.costUsd === "number"
					? {
							available: true,
							costUsd: usage.costUsd,
							...(usage.requests !== undefined
								? { requests: usage.requests }
								: {}),
							at,
						}
					: { available: false, at };
		} catch {
			this.spend = { available: false, at };
		}
		return this.spend;
	}

	async refresh(): Promise<void> {
		const daemon = this.active;
		const away = this.viewing !== undefined;
		const [approvals, chats, runs, failed] = await Promise.allSettled([
			daemon.listApprovals(),
			daemon.listSessionSummaries({ limit: 500 }),
			daemon.listRuns({ status: "completed", limit: 1000 }),
			daemon.listRuns({ status: "failed", limit: 200 }),
		]);
		this.approvals =
			approvals.status === "fulfilled" ? approvals.value.items : [];
		// The tab's count and Mini HQ stay with this window's own city.
		if (!away)
			void vscode.commands.executeCommand(
				"setContext",
				"hitchquill.shell.attention",
				this.approvals.length,
			);
		if (!this.panel && !this.mini.open) return;
		// Each city's own scheduled tasks, orchestrations, cloud tasks, agents
		// and folders: matched by its folders or its repository's remote.
		const scope = await this.scope();
		this.sites = await Promise.resolve()
			.then(() => this.listSites(scope))
			.catch(() => []);
		const now = Date.now();
		const placed = placeSites(this.sites, this.plots());
		void this.context.globalState.update(this.plotsKey(), placed.plots);
		// A building the city has not seen before gets its crane.
		const seen = bornTimes(
			this.sites.map((site) => site.id),
			this.context.globalState.get<Record<string, number>>(SEEN_KEY),
			now,
		);
		void this.context.globalState.update(SEEN_KEY, seen);
		// Changes since the last visit: fixed for as long as this panel shows,
		// and a new visit starts once the screen has been away a while.
		const visible = this.panel?.visible === true;
		if (visible && !this.shown) {
			const last = this.context.globalState.get<number>(VISIT_KEY);
			this.away = last && now - last > VISIT_GAP ? last : undefined;
		}
		this.shown = visible;
		if (visible) void this.context.globalState.update(VISIT_KEY, now);
		let layout: Awaited<ReturnType<typeof this.listFolders>> = {
			folders: [],
			membership: {},
		};
		try {
			layout = await this.listFolders(scope);
		} catch {
			// No folders file yet: every chat is unfiled.
		}
		const chatList = chats.status === "fulfilled" ? chats.value : [];
		this.titles = new Map(chatList.map((chat) => [chat.id, chat.title]));
		if (scope?.key === PERSONAL_CITY)
			void this.world
				?.learn(chatList.map((chat) => chat.title))
				.catch(() => undefined);
		const finishedRuns = runs.status === "fulfilled" ? runs.value : [];
		const failedRuns = failed.status === "fulfilled" ? failed.value : [];
		const sites = placed.sites.map(({ open: _open, ...site }) => ({
			...site,
			...(seen[site.id] ? { born: seen[site.id] } : {}),
		}));
		const model = headquartersModel({
			sites,
			folders: layout.folders,
			membership: layout.membership,
			failedAt: failedRuns.map((run) => run.completedAt ?? run.updatedAt),
			failedRuns: failedRuns.map((run) => ({
				threadId: run.identity.threadId,
				at: run.completedAt ?? run.updatedAt,
			})),
			...(this.away !== undefined ? { lastVisit: this.away } : {}),
			approvals: this.approvals,
			chats: chatList,
			runs: finishedRuns.map(
				(run): RunInput => ({
					threadId: run.identity.threadId,
					kind: run.identity.kind,
					...(run.completedAt ? { completedAt: run.completedAt } : {}),
					updatedAt: run.updatedAt,
				}),
			),
			now,
			...(this.edition.displayName ? { name: this.edition.displayName } : {}),
		});
		const look = cleanLook(this.context.globalState.get<Look>(LOOK_KEY));
		const workspace = vscode.workspace.name?.replace(/\s*\(Workspace\)$/, "");
		if (!away)
			this.mini.update({
				title: look.title || workspace || "Headquarters",
				running: model.working.length,
				waiting: model.needs.length,
				floors: model.floors,
				still: this.context.globalState.get<boolean>(STILL_KEY) === true,
			});
		if (!this.panel) return;
		const [signals, spend] = await Promise.all([
			Promise.resolve()
				.then(() => this.sources.signals?.(scope))
				.catch(() => undefined),
			this.todaysSpend(now),
		]);
		this.incidents = incidentsFor({
			...(signals?.mcps ? { mcps: signals.mcps } : {}),
			failed: failedRuns.map((run) => ({
				threadId: run.identity.threadId,
				...(run.error ? { error: run.error } : {}),
				...(run.completedAt ? { completedAt: run.completedAt } : {}),
				updatedAt: run.updatedAt,
			})),
			sites,
			titles: this.titles,
			...(signals?.cloudOffline ? { cloudOffline: signals.cloudOffline } : {}),
			...(signals?.budget ? { budget: signals.budget } : {}),
			now,
		});
		this.memories = memoriesFor({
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
			titles: this.titles,
		});
		const finishedAt = finishedRuns
			.filter((run) => run.identity.kind === "primary")
			.map((run) => run.completedAt ?? run.updatedAt);
		await this.panel.webview.postMessage({
			type: "model",
			model,
			offline: approvals.status === "rejected" && chats.status === "rejected",
			plain: vscode.workspace.getConfiguration().get<boolean>(PLAIN) === true,
			still: this.context.globalState.get<boolean>(STILL_KEY) === true,
			view: this.context.globalState.get<string>(VIEW_KEY) ?? "outside",
			workspace,
			extras: {
				incidents: this.incidents,
				memories: this.memories,
				history: historyFor({ finished: finishedAt, sites, now }),
				/** The daemon lists at most this many runs: the replay says so. */
				historyCapped: finishedRuns.length >= 1000,
				...(spend ? { spend } : {}),
				look,
				personas:
					this.context.globalState.get<Record<string, Persona>>(PERSONA_KEY) ??
					{},
				finishedOvernight: finishedAt.filter((iso) => {
					const time = new Date(iso);
					return (
						now - time.getTime() < 18 * 3_600_000 &&
						(time.getHours() < 6 || time.getHours() >= 22)
					);
				}).length,
			},
		});
		if (this.follow) void this.postFollow();
		await this.postWorld(
			model.working.length,
			model.needs.length,
			model.floors,
			sites.length,
		);
	}

	/** The city on screen, for listing its own things; none without a world. */
	private async scope(): Promise<CityScope | undefined> {
		if (!this.world) return undefined;
		try {
			const key = this.viewing?.key ?? (await this.world.cityOf())?.key;
			return key ? await this.world.scope(key) : undefined;
		} catch {
			return undefined;
		}
	}

	/** The world map's cities and counts, after the city's own model. */
	private async postWorld(
		running: number,
		waiting: number,
		floors: number,
		siteCount: number,
	): Promise<void> {
		if (!this.world || !this.panel) return;
		try {
			const key = this.viewing?.key ?? (await this.world.cityOf())?.key;
			if (!key) return;
			await this.world.remember(key, { floors, sites: siteCount });
			const world = await this.world.view({ key, running, waiting });
			await this.panel?.webview.postMessage({ type: "world", world });
			if (this.pendingFocus && this.ready && this.panel) {
				const target = this.pendingFocus;
				this.pendingFocus = undefined;
				await this.panel.webview.postMessage({ type: "focus", target });
			}
		} catch {
			// The map is extra: the city still works without it.
		}
	}

	/**
	 * Opens on the World: a window with no folder is the home of every
	 * repository, so it starts on the map rather than one city.
	 */
	async openWorld(): Promise<void> {
		if (!this.world) return;
		this.pendingFocus = "world";
		const routed = await vscode.commands
			.executeCommand("hitchquill.shell.navigate", "headquarters")
			.then(
				() => true,
				() => false,
			);
		if (!routed || !this.panel) this.show();
		if (this.ready) await this.refresh();
	}

	/** After signing out: Mini HQ closes, and the city stops showing others'. */
	signedOut(): void {
		this.mini.close();
		this.leaveCity();
	}

	/** Back to the full screen from Mini HQ; with `decisions`, at the list. */
	private async expand(decisions: boolean): Promise<void> {
		await vscode.commands
			.executeCommand("_hitchquill.focusWindow", { key: "main" })
			.then(undefined, () => undefined);
		const routed = await vscode.commands
			.executeCommand("hitchquill.shell.navigate", "headquarters")
			.then(
				() => true,
				() => false,
			);
		if (!routed || !this.panel) this.show();
		if (decisions)
			await this.panel?.webview.postMessage({ type: "focus", target: "needs" });
	}

	/* ---------- following a run ---------- */

	private async startFollow(sessionId: string): Promise<void> {
		this.stopFollow();
		const follow: Follow = { sessionId, cursor: 0, lines: [], done: false };
		this.follow = follow;
		try {
			const [run] = await this.active.listRuns({
				threadId: sessionId,
				status: "running",
				limit: 1,
			});
			if (this.follow !== follow) return;
			if (!run) {
				follow.done = true;
				follow.lines.push("Nothing is running in this chat right now");
			} else follow.runId = run.identity.runId;
		} catch {
			follow.done = true;
			follow.lines.push("Its activity could not be read");
		}
		await this.postFollow();
		if (!follow.done) this.pollFollow(follow);
	}

	private pollFollow(follow: Follow): void {
		follow.timer = setTimeout(async () => {
			if (this.follow !== follow || !follow.runId) return;
			if (!this.panel?.visible) {
				this.pollFollow(follow);
				return;
			}
			try {
				const page = await this.active.getRunEvents?.({
					runId: follow.runId,
					cursor: follow.cursor,
					limit: 500,
				});
				if (this.follow !== follow) return;
				if (page) {
					follow.cursor = page.nextCursor;
					for (const event of page.events) {
						const line = describeFollowStep(event);
						if (line && line !== follow.lines.at(-1)) follow.lines.push(line);
						if (
							event.kind === "run.completed" ||
							event.kind === "run.failed" ||
							event.kind === "run.cancelled"
						)
							follow.done = true;
					}
					follow.lines = follow.lines.slice(-40);
				}
			} catch {
				// The next read tries again.
			}
			await this.postFollow();
			if (!follow.done) this.pollFollow(follow);
		}, FOLLOW_POLL);
	}

	private async postFollow(): Promise<void> {
		const follow = this.follow;
		if (!follow) return;
		await this.panel?.webview.postMessage({
			type: "follow",
			sessionId: follow.sessionId,
			title: this.titles.get(follow.sessionId)?.trim() || "A chat",
			lines: follow.lines,
			done: follow.done,
		});
	}

	private stopFollow(): void {
		if (this.follow?.timer) clearTimeout(this.follow.timer);
		this.follow = undefined;
	}

	private html(webview: vscode.Webview): string {
		const nonce = randomUUID().replaceAll("-", "");
		const media = (name: string) =>
			webview.asWebviewUri(
				vscode.Uri.joinPath(this.context.extensionUri, "media", name),
			);
		return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;">
<link rel="stylesheet" href="${media("tokens.css")}">
<link rel="stylesheet" href="${media("headquarters/hq.css")}">
<title>Headquarters</title></head>
<body><main id="app" class="hq" aria-busy="true" aria-label="Headquarters"></main>
<script type="module" nonce="${nonce}" src="${media("headquarters/hq.js")}"></script>
</body></html>`;
	}

	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		this.stopFollow();
		for (const disposable of this.disposables) disposable.dispose();
		this.panel?.dispose();
	}
}
