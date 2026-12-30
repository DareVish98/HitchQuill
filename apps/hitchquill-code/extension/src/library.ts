import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { CloudSpend } from "@hitchquill/sdk";
import * as vscode from "vscode";
import type { AgentsTree } from "./agents";
import type { ApprovalInbox } from "./approvalInbox";
import {
	type ArtifactAuth,
	artifactAuth,
	artifactPublishingSupported,
	artifactServerUrl,
	artifactsSignature,
	artifactsSupported,
	deleteArtifact,
	isHttpsUrl,
	listArtifacts,
	listArtifactVersions,
	onArtifactsChanged,
	type PublishedArtifact,
	publishArtifact,
	serverConfigured,
	setArtifactLiveVersion,
	setArtifactVisibility,
	visibilityLabel,
} from "./artifacts";
import { budgetService } from "./budgetService";
import { exportCanvasHtml } from "./canvasExport";
import type { CanvasesTree } from "./canvases";
import { moveChatFolder, moveChatSession } from "./chatFolders";
import type { CloudAccessService } from "./cloudAccess";
import {
	type Deliverable,
	forgetRecordedDeliverables,
	isNotMadeForPerson,
	kindOfPath,
	listRecordedDeliverables,
	markRecordedShared,
	recordDeliverables,
	titleOfPath,
} from "./deliverables";
import {
	inOwnWindow,
	showForm,
	showModalWarning,
	showQuickPick,
} from "./dialogs";
import type { EditionService } from "./editionService";
import { InlineConfirm } from "./inlineConfirm";
import {
	acceptSuggestion,
	dismissSuggestion,
	editAndAccept,
	forgetEverything,
	forgetLearned,
	onPendingMemoryChanged,
	pendingMemoryCount,
	promoteLearned,
	readMemoryView,
	refreshPendingMemory,
	setLearning,
} from "./learnedMemory";
import type { McpsTree } from "./mcps";
import { mcpUrlFor } from "./mcpUrls";
import {
	readNotificationSettings,
	sendTestNotification,
} from "./notifications";
import { openFileForUser } from "./openFile";
import type {
	OrchestrationData,
	OrchestrationMessage,
} from "./orchestrationView";
import type { RepoWorkspaceRegistry } from "./repoWorkspaces";
import type { DaemonClient } from "./rpc";
import type { ScheduledForm, ScheduledTasksService } from "./scheduledService";
import type { SessionTree } from "./sessions";
import type { Skill, SkillsTree } from "./skills";
import { labelTasks, type TaskTree } from "./tasks";
import type { AgentTerminalTree } from "./terminals";
import { moveToTrash, offerUndo } from "./trash";
import { trackPanel } from "./uiViews";
import type { UsageTree } from "./usage";
import { libraryWindow, shellOn, showInWindow } from "./windows";

/** Library tabs, in display order. The ids are the `hitchquill.openLibrary` deep-link argument. */
export const LIBRARY_TABS = [
	"agents",
	"skills",
	"connectors",
	"canvases",
	"orchestrations",
	"memory",
	"usage",
	"activity",
	"scheduled",
	"signins",
	"history",
	"notifications",
	"feedback",
] as const;
export type LibraryTab = (typeof LIBRARY_TABS)[number];

const TAB_ALIASES: Record<string, LibraryTab> = {
	agent: "agents",
	subagents: "agents",
	skill: "skills",
	mcp: "connectors",
	mcps: "connectors",
	connector: "connectors",
	catalog: "connectors",
	canvas: "canvases",
	memories: "memory",
	learned: "memory",
	remember: "memory",
	artifacts: "canvases",
	spend: "usage",
	tasks: "activity",
	processes: "activity",
	terminals: "activity",
	approvals: "activity",
	conversations: "history",
	sessions: "history",
	notification: "notifications",
	alerts: "notifications",
	"my-feedback": "feedback",
	replies: "feedback",
	schedule: "scheduled",
	schedules: "scheduled",
	recurring: "scheduled",
	"scheduled-tasks": "scheduled",
	orchestration: "orchestrations",
	flows: "orchestrations",
	"sign-ins": "signins",
	signin: "signins",
	"cloud-sign-ins": "signins",
};

export function normalizeLibraryTab(value: unknown): LibraryTab | undefined {
	if (typeof value !== "string") return undefined;
	const key = value.trim().toLowerCase();
	if ((LIBRARY_TABS as readonly string[]).includes(key))
		return key as LibraryTab;
	return TAB_ALIASES[key];
}

export type LibraryDependencies = {
	daemon: DaemonClient;
	agents: AgentsTree;
	skills: SkillsTree;
	mcps: McpsTree;
	canvases: CanvasesTree;
	usage: UsageTree;
	/** Cloud tasks, for what they cost on the Usage page. */
	cloud?: {
		usage(): CloudSpend | undefined;
		onDidChange: vscode.Event<unknown>;
	};
	tasks: TaskTree;
	terminals: AgentTerminalTree;
	sessions: SessionTree;
	approvals: ApprovalInbox;
	/** Tasks that run on a schedule. */
	scheduled?: ScheduledTasksService;
	/** Sign-ins held for cloud tasks. */
	signins?: CloudAccessService;
	edition?: EditionService;
	repoWorkspaces?: () => RepoWorkspaceRegistry | undefined;
	/** The orchestrations in this window, for the Orchestrations section. */
	orchestrations?: {
		list(): OrchestrationListItem[];
		open(id: string): Promise<void>;
		stop?(id: string): Promise<void>;
		retry?(id: string, childId: string): Promise<void>;
		/** A button from the full orchestration tab, drawn on the page's map. */
		message?(id: string, message: OrchestrationMessage): void;
		/** A step moved on or a cost came in. */
		onDidChange?: vscode.Event<void>;
	};
};

/** One orchestration on the Orchestrations page. */
export type OrchestrationListItem = {
	id: string;
	title: string;
	objective: string;
	status: string;
	steps: number;
	done: number;
	stopped: boolean;
	startedAt?: string;
	/** The coordination chat. */
	parentSessionId?: string;
	/** Each step: its state and the steps it starts after. */
	children?: Array<{
		id: string;
		title: string;
		status: string;
		held: boolean;
		after: string[];
	}>;
	/** Everything the full orchestration tab shows. */
	full?: OrchestrationData;
};

/** The Library as a page of its own: one section, its own tab (the shell's
 * Orchestrations and Scheduled screens). */
export type LibraryPage = {
	viewType: string;
	title: string;
	tab: LibraryTab;
};

const FEEDBACK_MAX_FILES = 5;
/** How soon a Library page shown again reads its section again. */
const LIBRARY_REFRESH_MS = 5_000;
const FEEDBACK_MAX_FILE_BYTES = 5 * 1024 * 1024;
const FEEDBACK_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

type LibraryMessage = {
	text?: string;
	files?: unknown;
	type?: string;
	tab?: string;
	section?: string;
	action?: string;
	field?: string;
	value?: unknown;
	name?: unknown;
	host?: unknown;
	id?: string;
	path?: string;
	repoRoot?: string;
	url?: string;
	runId?: string;
	requestId?: string;
	sessionId?: string;
	childId?: string;
	/** An orchestration page's own message, routed as its full tab's is. */
	message?: unknown;
	title?: string;
	query?: string;
	kind?: string;
	target?: string;
	enabled?: boolean;
	/** Usage limit: the amount and reason asked for, and the request to withdraw. */
	level?: number;
	amountMicros?: string;
	reason?: string;
	idempotencyKey?: string;
	version?: number;
	/** A scheduled task as the form holds it. */
	form?: unknown;
	/** Which task's form chooses files ("new" for one not saved yet), and the
	 * project folder the picker opens in. */
	key?: string;
	folder?: string;
	mcpAction?: string;
	/** Names one connector action, so its answer reaches the row that asked. */
	opId?: string;
	/** An access token typed into a connector's row. */
	token?: string;
	visibility?: string;
};

const MCP_ACTIONS = new Set([
	"Inspect tools",
	"Edit server",
	"Open MCP JSON",
	"Sign in with browser",
	"Set bearer token",
	"Enable",
	"Disable",
	"Restart",
	"Reconnect",
	"Remove server",
]);

/**
 * One editor page for everything that used to live in the HitchQuill Tools
 * sidebar: agents, skills, MCPs, canvases and published artifacts, usage,
 * activity (approvals, tasks, processes) and conversation history. Each tab
 * renders the same provider data the native trees use, and every tree action
 * is either a button here or the original command.
 */
/** SHA-256 of a file's contents, or undefined when it cannot be read. */
function fingerprint(path: string): string | undefined {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return undefined;
	}
}

export class LibraryPanel
	implements vscode.WebviewPanelSerializer, vscode.Disposable
{
	static readonly viewType = "hitchquill.library";
	/** This panel's own type: the Library's, or its page's. */
	private get viewType(): string {
		return this.page?.viewType ?? LibraryPanel.viewType;
	}
	/** Its window outside the shell: a page gets its own, never the Library's. */
	private windowSpec() {
		const spec = libraryWindow(this.viewType);
		return this.page
			? {
					...spec,
					key: `library-${this.page.tab}`,
					title: `HitchQuill ${this.page.title}`,
				}
			: spec;
	}
	private panel: vscode.WebviewPanel | undefined;
	private tab: LibraryTab = "agents";
	private ready = false;
	private readonly dirty = new Set<LibraryTab>();
	private flushTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	private panelDisposables: vscode.Disposable[] = [];
	/** Questions asked inside the Library's own page. */
	private readonly confirm = new InlineConfirm((message) =>
		this.post(message as Record<string, unknown>),
	);
	private artifacts: PublishedArtifact[] | undefined;
	private artifactsError: string | undefined;
	private publishedTimer: ReturnType<typeof setInterval> | undefined;
	private publishedLoading = false;
	private static readonly publishedPollMs = 20_000;
	private artifactSignIn: ArtifactAuth | undefined;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly deps: LibraryDependencies,
		private readonly page?: LibraryPage,
	) {
		if (page) this.tab = page.tab;
		const watch = (
			event: vscode.Event<unknown> | undefined,
			tab: LibraryTab,
		) => {
			if (event) this.disposables.push(event(() => this.markDirty(tab)));
		};
		watch(deps.agents.onDidChangeTreeData, "agents");
		watch(deps.skills.onDidChangeTreeData, "skills");
		watch(deps.mcps.onDidChangeTreeData, "connectors");
		watch(deps.canvases.onDidChangeTreeData, "canvases");
		watch(deps.usage.onDidChangeTreeData, "usage");
		watch(deps.cloud?.onDidChange, "usage");
		watch(deps.tasks.onDidChangeTreeData, "activity");
		watch(deps.terminals.onDidChangeTreeData, "activity");
		watch(deps.approvals.onDidChangeTreeData, "activity");
		watch(deps.sessions.onDidChangeTreeData, "history");
		watch(deps.sessions.onDidChangeTreeData, "orchestrations");
		watch(deps.orchestrations?.onDidChange, "orchestrations");
		watch(deps.scheduled?.onDidChange, "scheduled");
		watch(deps.signins?.onDidChange, "signins");
		if (deps.edition)
			this.disposables.push(
				deps.edition.onDidChange(() => {
					void this.post({
						type: "edition",
						edition: deps.edition?.effective(),
						server: serverConfigured(),
						shell: shellOn(),
						page: this.page?.tab,
					});
					this.markDirty("connectors");
				}),
			);
		// Adding or removing a server shows or hides what needs one.
		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (
					!event.affectsConfiguration("hitchquill.artifacts.serverUrl") &&
					!event.affectsConfiguration("workbench.hitchquill.shell")
				)
					return;
				void this.post({
					type: "edition",
					edition: deps.edition?.effective() ?? "developer",
					server: serverConfigured(),
					shell: shellOn(),
					page: this.page?.tab,
				});
				this.markDirty("connectors");
				this.markDirty("canvases");
			}),
		);
		this.disposables.push(
			deps.daemon.onArtifactAuthChanged(() => {
				if (this.panel)
					void this.loadArtifacts().then(() => this.send("canvases"));
			}),
		);
		this.disposables.push(
			onPendingMemoryChanged(() => {
				void this.postMemoryCount();
				this.markDirty("memory");
			}),
		);
		// The Usage tab's "Your limit" card follows the window's usage limit status.
		const budget = budgetService();
		if (budget)
			this.disposables.push(budget.onDidChange(() => this.postBudget()));
		// A publish or delete anywhere in this window shows up at once.
		this.disposables.push(
			onArtifactsChanged(() => void this.refreshPublishedNow()),
		);
	}

	/** True while the Library is on screen showing `tab` (or any tab). */
	isShowing(tab?: LibraryTab): boolean {
		return Boolean(this.panel?.visible && (!tab || this.tab === tab));
	}

	/** Opens (or focuses) the Library window, optionally at one section. */
	/** The number on the Memory section: suggestions waiting. */
	private postMemoryCount(): Thenable<boolean> {
		return this.post({ type: "memoryCount", count: pendingMemoryCount() });
	}

	private postSignedIn(): Thenable<boolean> {
		return this.post({
			type: "signedIn",
			value: this.deps.edition?.signedIn === true,
		});
	}

	/** Brings the Library's own window to the front. */
	private async focusWindow(): Promise<void> {
		const panel = this.panel;
		if (!panel) return;
		await showInWindow(this.windowSpec(), panel, () => panel);
	}

	/** A scheduled task whose form opens once the screen has its data. */
	private editScheduled: string | undefined;

	/** Opens Library → Scheduled with one task's form open, for what only the
	 * form sets (a cloud task's secrets, sign-ins and files). */
	async editScheduledTask(id: string): Promise<void> {
		this.editScheduled = id;
		await this.open("scheduled");
		if (this.ready) await this.postScheduledEdit();
	}

	private async postScheduledEdit(): Promise<void> {
		const id = this.editScheduled;
		if (!id) return;
		this.editScheduled = undefined;
		await this.post({ type: "scheduledEdit", id });
	}

	async open(tab?: unknown): Promise<void> {
		const target = this.page?.tab ?? normalizeLibraryTab(tab);
		if (target) this.tab = target;
		const spec = this.windowSpec();
		if (this.panel) {
			await this.focusWindow();
		} else {
			const { panel } = await showInWindow(spec, undefined, (column) =>
				vscode.window.createWebviewPanel(
					this.viewType,
					this.page?.title ?? "Library",
					column,
					{
						enableScripts: true,
						retainContextWhenHidden: true,
					},
				),
			);
			this.attach(panel);
		}
		if (this.ready) void this.post({ type: "tab", tab: this.tab });
		// Shown at once with what it last had; what changed comes in after.
		void this.refreshSoon();
	}

	private refreshed: { tab: LibraryTab; at: number } | undefined;
	/** Reads the section again, at most once in a short while: opening the
	 * page and it becoming visible both ask. */
	private refreshSoon(): Promise<void> {
		const now = Date.now();
		if (
			this.refreshed?.tab === this.tab &&
			now - this.refreshed.at < LIBRARY_REFRESH_MS
		)
			return Promise.resolve();
		this.refreshed = { tab: this.tab, at: now };
		return this.refreshTab(this.tab);
	}

	async deserializeWebviewPanel(
		panel: vscode.WebviewPanel,
		state: unknown,
	): Promise<void> {
		const restored =
			this.page?.tab ??
			normalizeLibraryTab((state as { tab?: unknown } | undefined)?.tab);
		if (restored) this.tab = restored;
		if (this.panel) {
			// A second restored copy (e.g. a duplicated editor group) folds into the singleton.
			panel.dispose();
			this.panel.reveal();
			return;
		}
		this.attach(panel);
		// The Library lives in its own window; a copy restored as a main-window
		// tab (an older session) moves there without taking focus.
		void showInWindow(this.windowSpec(), panel, () => panel, {
			preserveFocus: true,
		});
	}

	private attach(panel: vscode.WebviewPanel): void {
		this.panel = panel;
		this.ready = false;
		trackPanel(panel, "library", () =>
			this.tab ? `section ${this.tab}` : undefined,
		);
		panel.iconPath = vscode.Uri.joinPath(
			this.context.extensionUri,
			"media",
			"activity.svg",
		);
		panel.webview.options = {
			enableScripts: true,
			localResourceRoots: [
				vscode.Uri.joinPath(this.context.extensionUri, "media"),
			],
		};
		panel.webview.html = this.html(panel.webview);
		this.panelDisposables = [
			panel.webview.onDidReceiveMessage(
				(message: LibraryMessage) => void this.handle(message),
			),
			// The Sign out button shows only while someone is signed in.
			...(this.deps.edition
				? [this.deps.edition.onSignInChanged(() => void this.postSignedIn())]
				: []),
			panel.onDidChangeViewState(({ webviewPanel }) => {
				if (webviewPanel.visible) void this.refreshSoon();
			}),
			new vscode.Disposable(() => {
				if (this.publishedTimer) clearInterval(this.publishedTimer);
				this.publishedTimer = undefined;
			}),
			panel.onDidDispose(() => {
				for (const disposable of this.panelDisposables) disposable.dispose();
				this.panelDisposables = [];
				this.panel = undefined;
				this.ready = false;
				this.confirm.dispose();
			}),
		];
		// While the Canvases tab is on screen, look for changes made elsewhere
		// (an agent publishing, another window) so nobody has to press refresh.
		if (this.publishedTimer) clearInterval(this.publishedTimer);
		this.publishedTimer = setInterval(
			() => void this.refreshPublishedIfShowing(),
			LibraryPanel.publishedPollMs,
		);
	}

	private markDirty(tab: LibraryTab): void {
		if (!this.panel || !this.ready) return;
		this.dirty.add(tab);
		if (this.flushTimer) return;
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined;
			const tabs = [...this.dirty];
			this.dirty.clear();
			for (const dirty of tabs) void this.send(dirty);
		}, 150);
	}

	/** Re-reads the providers behind a tab, then pushes the result. */
	private async refreshTab(tab: LibraryTab, force = false): Promise<void> {
		if (!this.panel) return;
		const { deps } = this;
		const reload: Record<LibraryTab, () => Promise<unknown>> = {
			agents: () => deps.agents.refresh(),
			skills: () => deps.skills.refresh(),
			connectors: () =>
				Promise.all([
					deps.mcps.refresh(),
					deps.edition?.refresh() ?? Promise.resolve(),
				]),
			canvases: () =>
				Promise.all([deps.canvases.refresh(), this.loadArtifacts()]),
			usage: () => deps.usage.refresh(force),
			activity: () =>
				Promise.all([
					deps.terminals.refresh().catch(() => undefined),
					deps.approvals.refresh().catch(() => undefined),
				]),
			scheduled: () => Promise.resolve(),
			orchestrations: () => Promise.resolve(),
			signins: () => Promise.resolve(),
			history: () => deps.sessions.refresh(),
			memory: () => refreshPendingMemory(deps.daemon.workspaceRoot),
			notifications: () => Promise.resolve(),
			feedback: () => Promise.resolve(),
		};
		if (this.ready) void this.send(tab);
		try {
			await reload[tab]();
		} catch {
			// Each tab renders its own error state from the data call below.
		}
		await this.send(tab);
	}

	/** Re-reads what is published and redraws the Canvases tab if it changed. */
	private async refreshPublishedNow(): Promise<void> {
		if (!this.panel || !this.ready || this.publishedLoading) return;
		this.publishedLoading = true;
		try {
			const before = artifactsSignature(this.artifacts ?? []);
			const errorBefore = this.artifactsError;
			await this.loadArtifacts();
			if (
				before !== artifactsSignature(this.artifacts ?? []) ||
				errorBefore !== this.artifactsError
			)
				await this.send("canvases");
		} catch {
			// The next check tries again.
		} finally {
			this.publishedLoading = false;
		}
	}

	private async refreshPublishedIfShowing(): Promise<void> {
		if (this.isShowing("canvases")) await this.refreshPublishedNow();
	}

	private async loadArtifacts(): Promise<void> {
		this.artifactSignIn = await artifactAuth(this.deps.daemon);
		if (!artifactsSupported(this.deps.daemon) || !serverConfigured()) {
			this.artifacts = undefined;
			this.artifactsError = undefined;
			return;
		}
		if (this.artifactSignIn && !this.artifactSignIn.signedIn) {
			// Listing needs a token; the tab shows a Sign in button instead of an error.
			this.artifacts = [];
			this.artifactsError = undefined;
			return;
		}
		try {
			this.artifacts = await listArtifacts(this.deps.daemon);
			this.artifactsError = undefined;
		} catch (error) {
			this.artifactsError = `${errorText(error)} Check the server address under Server, then refresh.`;
		}
	}

	private async send(tab: LibraryTab): Promise<void> {
		if (!this.panel || !this.ready) return;
		let data: unknown;
		let error: string | undefined;
		try {
			data = await this.data(tab);
		} catch (cause) {
			error = `${errorText(cause)} Restart the agent daemon from the HitchQuill menu if this keeps happening.`;
		}
		await this.post({ type: "data", section: tab, data, error });
	}

	private async data(tab: LibraryTab): Promise<unknown> {
		const { deps } = this;
		switch (tab) {
			case "agents": {
				const catalog = deps.daemon.running
					? await deps.agents.catalog().catch(() => undefined)
					: undefined;
				return {
					runs: deps.agents.list(),
					definitions: catalog?.definitions ?? [],
					custom: catalog?.custom ?? [],
					diagnostics: catalog?.diagnostics ?? [],
					daemonRunning: deps.daemon.running,
				};
			}
			case "skills":
				return {
					skills: deps.skills.list().map((skill) => ({
						...skill,
						...skillSource(skill, deps.daemon.workspaceRoot),
					})),
					daemonRunning: deps.daemon.running,
				};
			case "connectors":
				// One list: the team's catalog and the servers the person added.
				return {
					...(deps.edition?.snapshot() ?? {
						edition: "developer",
						entries: [],
						signedIn: false,
					}),
					servers: deps.mcps.list().map((server) => ({
						...server,
						url: mcpUrlFor(server.id),
					})),
					daemonRunning: deps.daemon.running,
				};
			case "canvases":
				return {
					repos: deps.canvases.snapshot(),
					madeInChats: this.madeInChats(),
					artifacts: (this.artifacts ?? []).map((artifact) =>
						this.withLocalState(artifact),
					),
					artifactsSupported: artifactsSupported(deps.daemon),
					publishSupported: artifactPublishingSupported(deps.daemon),
					artifactsError: this.artifactsError,
					serverUrl: this.artifactSignIn?.serverUrl ?? artifactServerUrl(),
					auth: this.artifactSignIn
						? {
								signedIn: this.artifactSignIn.signedIn,
								expiresAt: this.artifactSignIn.expiresAt,
							}
						: undefined,
				};
			case "usage": {
				const cloud = deps.cloud?.usage();
				return cloud
					? { ...deps.usage.snapshot(), cloud }
					: deps.usage.snapshot();
			}
			case "activity":
				return {
					approvals: deps.approvals.list(),
					tasks: labelTasks(
						deps.tasks.list(),
						deps.edition?.effective() === "business",
					),
					processes: deps.terminals.list(),
					health: await this.health(),
				};
			case "scheduled":
				return deps.scheduled
					? await deps.scheduled.snapshot()
					: {
							tasks: [],
							canCloud: false,
							cloudUnavailable: "Scheduled tasks are not available here.",
							timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
							folders: [],
							chats: [],
							chatFolders: [],
							models: [],
						};
			case "signins":
				return deps.signins
					? await deps.signins.snapshot()
					: {
							available: false,
							reason: "Sign-ins for cloud tasks are not available here.",
							connections: [],
							consent: "",
							defaultHost: "",
						};
			case "memory":
				return readMemoryView(deps.daemon.workspaceRoot);
			case "notifications":
				return readNotificationSettings();
			case "feedback":
				return {
					...(deps.edition
						? await deps.edition.myFeedback()
						: { signedIn: false, items: [] }),
					maxFiles: FEEDBACK_MAX_FILES,
					maxFileBytes: FEEDBACK_MAX_FILE_BYTES,
					maxTotalBytes: FEEDBACK_MAX_TOTAL_BYTES,
				};
			case "orchestrations":
				return { items: deps.orchestrations?.list() ?? [] };
			case "history":
				return {
					roots: deps.sessions.forest(),
					query: deps.sessions.currentQuery,
					foldersAvailable: Boolean(deps.sessions.repoRoot),
				};
		}
	}

	/** The daemon's own view of itself; when it cannot answer, say so, which
	 * is itself the most useful thing to show. */
	private async health(): Promise<unknown> {
		const { daemon } = this.deps;
		if (!daemon.running)
			return { connected: false, reason: "The daemon is not running." };
		try {
			const snapshot = await daemon.daemonHealth();
			const titled = <T extends { sessionId: string }>(item: T) => ({
				...item,
				title: this.deps.sessions.findNode(item.sessionId)?.session.title,
			});
			return {
				connected: true,
				...snapshot,
				chats: snapshot.chats.map(titled),
				problems: snapshot.problems.map(titled),
			};
		} catch (cause) {
			return { connected: false, reason: errorText(cause) };
		}
	}

	/** The person's usage limit, for the card on the Usage tab. */
	private postBudget(): Thenable<boolean> {
		return this.post({
			type: "budgetStatus",
			status: budgetService()?.status ?? null,
		});
	}

	private post(message: Record<string, unknown>): Thenable<boolean> {
		return this.panel?.webview.postMessage(message) ?? Promise.resolve(false);
	}

	private async sendFeedback(text: unknown, files: unknown): Promise<void> {
		const body = typeof text === "string" ? text.trim() : "";
		if (!body) return this.notify("Write a message first.", "error");
		const attachments = (Array.isArray(files) ? files : []).filter(
			(file): file is { name: string; contentType: string; base64: string } =>
				typeof file?.name === "string" &&
				typeof file?.base64 === "string" &&
				typeof file?.contentType === "string",
		);
		const bytes = (file: { base64: string }) =>
			Math.floor((file.base64.length * 3) / 4);
		if (
			attachments.length > FEEDBACK_MAX_FILES ||
			attachments.some((file) => bytes(file) > FEEDBACK_MAX_FILE_BYTES) ||
			attachments.reduce((sum, file) => sum + bytes(file), 0) >
				FEEDBACK_MAX_TOTAL_BYTES
		)
			return this.notify(
				"Attach up to 5 files, 5 MB each and 8 MB in all.",
				"error",
			);
		if (!this.deps.edition) return;
		try {
			await this.deps.edition.submitFeedback(body, attachments);
		} catch (error) {
			return this.notify(
				`Couldn't send your feedback: ${errorText(error)}. Try again in a moment.`,
				"error",
			);
		}
		await this.post({ type: "feedbackSent" });
		this.notify("Thanks, your feedback was sent.");
	}

	/** The person adds to one of their own feedback items. */
	private async replyToFeedback(id: unknown, text: unknown): Promise<void> {
		const body = typeof text === "string" ? text.trim() : "";
		if (typeof id !== "string" || !id) return;
		if (!body) return this.notify("Write a message first.", "error");
		if (body.length > 4000)
			return this.notify("Keep it under 4000 characters.", "error");
		if (!this.deps.edition) return;
		try {
			await this.deps.edition.replyToFeedback(id, body);
		} catch (error) {
			return this.notify(
				`Couldn't send your message: ${errorText(error)}. Try again in a moment.`,
				"error",
			);
		}
		await this.post({ type: "feedbackReplySent", id });
	}

	private notify(text: string, tone: "ok" | "error" = "ok"): void {
		void this.post({ type: "notice", text, tone });
	}

	private async handle(message: LibraryMessage): Promise<void> {
		if (!message || typeof message.type !== "string") return;
		if (this.confirm.handle(message)) return;
		if (message.type === "ready") {
			this.ready = true;
			await this.post({
				type: "edition",
				edition: this.deps.edition?.effective() ?? "developer",
				server: serverConfigured(),
				shell: shellOn(),
				page: this.page?.tab,
			});
			await this.post({ type: "tab", tab: this.tab });
			await this.postSignedIn();
			await this.postMemoryCount();
			await this.postBudget();
			// Opening the Usage tab is a good moment to look at the limit again.
			void budgetService()?.refresh("focus");
			await this.refreshTab(this.tab);
			await this.postScheduledEdit();
			return;
		}
		if (message.type === "budgetRefresh") {
			void budgetService()?.refresh("forced");
			return;
		}
		if (message.type === "budgetDismiss") {
			if (typeof message.level === "number")
				void budgetService()?.dismiss(message.level);
			return;
		}
		if (message.type === "budgetRequest" || message.type === "budgetCancel") {
			const budget = budgetService();
			let result: { status: number; body: Record<string, unknown> } = {
				status: 0,
				body: {},
			};
			try {
				if (
					budget &&
					message.type === "budgetRequest" &&
					typeof message.amountMicros === "string" &&
					typeof message.reason === "string" &&
					typeof message.idempotencyKey === "string"
				)
					result = await budget.request({
						amountMicros: message.amountMicros,
						reason: message.reason,
						idempotencyKey: message.idempotencyKey,
					});
				else if (
					budget &&
					message.type === "budgetCancel" &&
					typeof message.id === "string" &&
					typeof message.version === "number"
				)
					result = await budget.cancel(message.id, message.version);
			} catch {
				// The webview shows its "couldn't send" line for status 0.
			}
			await this.post({
				type: "budgetRequestResult",
				requestId: message.requestId,
				result,
			});
			return;
		}
		if (message.type === "tab") {
			const tab = normalizeLibraryTab(message.tab);
			if (!tab) return;
			this.tab = tab;
			await this.refreshTab(tab);
			return;
		}
		if (message.type === "refresh") {
			const tab = normalizeLibraryTab(message.section) ?? this.tab;
			await this.refreshTab(tab, tab === "usage");
			return;
		}
		if (message.type !== "action" || typeof message.action !== "string") return;
		// A scheduled task's button says "Pausing…" (and so on) from the click
		// until the host is done with it, and shows a failure on the task's own
		// card: the page is told when the action ends, and how.
		const opId =
			message.action.startsWith("scheduled") &&
			typeof message.opId === "string" &&
			message.opId.length <= 100
				? message.opId
				: undefined;
		let failure: string | undefined;
		try {
			// A yes/no question is asked in the Library's own page. A dialog that
			// needs a window (a form) closes into the main window, so the Library
			// takes the focus back when it does.
			await inOwnWindow(() => this.act(message), {
				confirm: (question) => this.confirm.ask(question),
				afterDialog: () => void this.focusWindow(),
			});
		} catch (error) {
			failure = errorText(error);
			this.notify(failure, "error");
		} finally {
			if (opId)
				await this.post({
					type: "actionDone",
					opId,
					...(failure ? { error: failure } : {}),
				});
		}
	}

	private async act(message: LibraryMessage): Promise<void> {
		const { deps } = this;
		const run = (command: string, ...args: unknown[]) =>
			vscode.commands.executeCommand(command, ...args);
		const id = typeof message.id === "string" ? message.id : undefined;
		switch (message.action) {
			// Orchestrations
			case "openOrchestration":
				if (id) await deps.orchestrations?.open(id);
				return;
			case "orchestrationStop": {
				if (!id) return;
				const choice = await this.confirm.ask({
					title: "Stop this orchestration?",
					detail:
						"Every step stops. The work each step has done so far is saved as a commit on its own branch.",
					buttons: ["Stop", "Cancel"],
					tone: "warning",
				});
				if (choice === 0) await deps.orchestrations?.stop?.(id);
				return;
			}
			case "orchestrationMessage":
				if (id && message.message && typeof message.message === "object")
					deps.orchestrations?.message?.(
						id,
						message.message as OrchestrationMessage,
					);
				return;
			case "orchestrationRetry":
				if (id && typeof message.childId === "string")
					await deps.orchestrations?.retry?.(id, message.childId);
				return;
			case "newOrchestration":
				return void (await run("hitchquill.newOrchestration"));
			case "newOrchestrationFromTemplate":
				return void (await run("hitchquill.newOrchestrationFromTemplate"));
			case "subagentRuns":
				return void (await run("hitchquill.openLibrary", "agents"));
			case "openSignins":
				return void (await run("hitchquill.openLibrary", "signins"));
			// Agents
			case "startAgent":
				return void (await deps.agents.start(id));
			case "manageCustomAgents":
				return void (await deps.agents.manageCustomAgents(id));
			case "cancelAgent":
				return void (await deps.agents.cancel(id));
			// Skills
			case "openSkill":
				return void (await deps.skills.open(id));
			case "toggleSkill":
				await deps.skills.toggleEnabled(id, message.enabled);
				return;
			case "trustSkill":
				return void (await deps.skills.reviewTrust(id));
			case "createSkill":
				return void (await deps.skills.create());
			case "revealSkill": {
				const skill = deps.skills.list().find((item) => item.id === id);
				if (skill) await run("revealFileInOS", vscode.Uri.file(skill.path));
				return;
			}
			// Connectors: the only thing a user can do to a catalog entry
			case "setConnector":
				if (id && typeof message.enabled === "boolean")
					await deps.edition?.setEnabled(id, message.enabled);
				return;
			case "signIn":
				return void (await run("hitchquill.signInArtifacts"));
			// MCPs
			case "addMcp":
				return void (await run("hitchquill.manageMcp", "__add__"));
			case "manageMcp": {
				if (!id) return;
				const action =
					message.mcpAction && MCP_ACTIONS.has(message.mcpAction)
						? message.mcpAction
						: undefined;
				try {
					return void (await run("hitchquill.manageMcp", id, action));
				} finally {
					// The row shows "Connecting…" from the click; this ends it, whether
					// the action worked, failed or was refused.
					void this.post({
						type: "mcpActionDone",
						id,
						opId: typeof message.opId === "string" ? message.opId : undefined,
					});
				}
			}
			case "copyDiagnostics": {
				// For a page that may not use the clipboard itself.
				if (typeof message.text !== "string" || message.text.length > 20_000)
					return;
				await vscode.env.clipboard.writeText(message.text);
				return this.notify("Diagnostics copied.");
			}
			case "setMcpToken": {
				if (
					!id ||
					typeof message.token !== "string" ||
					!message.token.trim() ||
					message.token.length > 8192
				)
					return;
				const outcome = await run("hitchquill.setMcpToken", id, message.token);
				// Said here, in the panel the person pasted it in: a message
				// elsewhere on the screen was easy to miss, and the row alone
				// looked the same before and after.
				if (outcome === "accepted")
					return this.notify(`${id} accepted the token and is connected.`);
				if (outcome === "rejected")
					return this.notify(
						`${id} did not accept that token. It was saved, but the server rejected it: it may have expired, or be for a different environment.`,
						"error",
					);
				if (outcome === "unreachable")
					return this.notify(
						`The token was saved, but ${id} could not be reached. Check the connection and try again.`,
						"error",
					);
				return;
			}
			case "managePlugins":
				return void (await run("hitchquill.managePlugins"));
			// Canvases and artifacts
			case "openCanvas":
				if (message.path)
					await run("hitchquill.openCanvas", message.path, message.repoRoot);
				return;
			case "openCanvasSource":
				if (message.path && message.repoRoot)
					await vscode.window.showTextDocument(
						vscode.Uri.file(join(message.repoRoot, message.path)),
						{ preview: false },
					);
				return;
			case "publishCanvas":
				return this.publishCanvas(message.path, message.repoRoot);
			case "openMade": {
				const item = this.recordedFile(message.path);
				if (!item?.path) return;
				await openFileForUser(item.path);
				return;
			}
			case "revealMade":
				if (message.path)
					await run("revealFileInOS", vscode.Uri.file(message.path));
				return;
			case "publishMade":
				return this.publishMade(message.path);
			case "sendFeedback":
				return this.sendFeedback(message.text, message.files);
			case "replyFeedback":
				return this.replyToFeedback(message.id, message.text);
			case "publishPicked":
				return this.publishPicked();
			case "copyMade": {
				const link = this.recordedFile(message.path)?.shared;
				if (link) {
					await vscode.env.clipboard.writeText(link);
					this.notify("Link copied.");
				}
				return;
			}
			case "openArtifact":
				if (isHttpsUrl(message.url))
					await vscode.env.openExternal(vscode.Uri.parse(message.url));
				return;
			case "copyArtifact":
				if (isHttpsUrl(message.url)) {
					await vscode.env.clipboard.writeText(message.url);
					this.notify("Link copied.");
				}
				return;
			case "updateArtifact":
				return this.updateArtifact(id);
			case "setArtifactVisibility":
				return this.changeVisibility(
					id,
					message.visibility === "org" ? "org" : "private",
				);
			case "chooseArtifactVersion":
				return this.chooseVersion(id);
			case "deleteArtifact":
				return this.removeArtifact(id);
			case "trashArtifactFile":
				return this.trashArtifactFile(id);
			case "trashMade":
				return this.trashMade(message.path);
			case "trashCanvas":
				return this.trashCanvas(message.path, message.repoRoot);
			case "revealArtifact": {
				const file = this.artifactFile(id);
				if (file) await run("revealFileInOS", vscode.Uri.file(file));
				return;
			}
			case "signInArtifacts":
				return void (await run("hitchquill.signInArtifacts"));
			case "signOut":
				return void (await run("hitchquill.signOut"));
			case "openWebsite":
				return void (await run("hitchquill.openDashboard"));
			// Usage
			case "usageNode":
				if (id) await deps.usage.runNodeCommand(id);
				return;
			case "setNotification": {
				const config = vscode.workspace.getConfiguration(
					"hitchquill.notifications",
				);
				const names = {
					style: "style",
					finished: "onFinished",
					needs: "onNeedsYou",
					failed: "onFailed",
				} as const;
				const field = typeof message.field === "string" ? message.field : "";
				if (!(field in names)) return;
				const name = names[field as keyof typeof names];
				const value =
					field === "style"
						? ["quiet", "popups", "off"].includes(String(message.value))
							? message.value
							: undefined
						: typeof message.value === "boolean"
							? message.value
							: undefined;
				if (value === undefined) return;
				await config.update(name, value, vscode.ConfigurationTarget.Global);
				await this.refreshTab("notifications", true);
				return;
			}
			case "memorySetLearning": {
				const problem = await setLearning(
					message.value === true,
					deps.daemon.workspaceRoot,
				);
				if (problem) this.notify(problem, "error");
				return void (await this.refreshTab("memory", true));
			}
			case "memoryAccept":
			case "memoryEdit":
			case "memoryDismiss":
			case "memoryForget":
			case "memoryPromote": {
				if (!id) return;
				const root = deps.daemon.workspaceRoot;
				if (message.action === "memoryAccept") await acceptSuggestion(id, root);
				else if (message.action === "memoryEdit") await editAndAccept(id, root);
				else if (message.action === "memoryDismiss")
					await dismissSuggestion(id, root);
				else if (message.action === "memoryForget")
					await forgetLearned(id, root);
				else {
					const problem = await promoteLearned(id, root);
					if (problem) this.notify(problem, "error");
				}
				return void (await this.refreshTab("memory", true));
			}
			case "memoryForgetAll":
				if (await forgetEverything(deps.daemon.workspaceRoot))
					this.notify("Forgot everything HitchQuill learned.", "ok");
				return void (await this.refreshTab("memory", true));
			case "memoryOpenOwn":
				return void (await run("hitchquill.editMemory"));
			case "testNotification": {
				const outcome = await sendTestNotification();
				return this.notify(outcome.text, outcome.ok ? "ok" : "error");
			}
			case "usageSettings":
				return void (await run("hitchquill.openSettings"));
			case "signInDatabricks":
				try {
					await run("hitchquill.signInWithDatabricks");
				} finally {
					await this.refreshTab("usage", true);
				}
				return;
			// Activity
			case "approve":
			case "deny": {
				const item =
					message.runId && message.requestId
						? deps.approvals.find(message.runId, message.requestId)
						: undefined;
				if (item)
					await deps.approvals.decide(item, message.action === "approve");
				return;
			}
			case "stopChat": {
				if (!message.sessionId) return;
				const outcome = await this.deps.daemon.stopSession(message.sessionId);
				if (outcome === "unreachable" || outcome === "stuck")
					this.notify(
						"Could not stop that chat. Restart the daemon; saved work is kept and the chat can be resumed.",
						"error",
					);
				return;
			}
			case "resumeChat": {
				const node = message.sessionId
					? deps.sessions.findNode(message.sessionId)
					: undefined;
				if (node) await run("hitchquill.resumeSession", node);
				else if (message.sessionId)
					await run("hitchquill.openSession", message.sessionId);
				return;
			}
			case "openSession":
			case "scheduledOpenChat":
				if (message.sessionId)
					await run("hitchquill.openSession", message.sessionId);
				return;
			// Scheduled tasks. A task that cannot be saved comes back as the tab's
			// error, shown beside the form.
			case "scheduledSave":
				return void (await deps.scheduled?.save(
					(message.form ?? {}) as ScheduledForm,
				));
			// The files a cloud task brings are chosen in the form; nothing is sent
			// until the task is saved and the person has seen the list.
			case "scheduledChooseFiles":
				await deps.scheduled?.chooseFiles(
					typeof message.key === "string" && message.key ? message.key : "new",
					typeof message.folder === "string" && message.folder
						? message.folder
						: undefined,
				);
				return;
			case "scheduledClearFiles":
				deps.scheduled?.clearFiles();
				return;
			case "scheduledCreateFolder":
				if (message.path)
					await deps.scheduled?.createSchedulingFolder(message.path);
				return;
			case "scheduledRunNow":
				if (id) await deps.scheduled?.runNow(id);
				return;
			case "scheduledSetEnabled":
				if (id) await deps.scheduled?.setEnabled(id, message.enabled === true);
				return;
			case "scheduledStop":
				if (id) await deps.scheduled?.stop(id);
				return;
			case "scheduledNewWebhook":
				if (id) await deps.scheduled?.newWebhook(id);
				return;
			case "scheduledCopyTemplate":
				if (id) await deps.scheduled?.copyTemplate(id);
				return;
			case "scheduledPasteTemplate":
				await deps.scheduled?.pasteTemplate();
				return;
			// A cloud run's merge request, or a page it published.
			case "scheduledOpenMergeRequest":
			case "scheduledOpenLink":
				if (isHttpsUrl(message.url))
					await vscode.env.openExternal(vscode.Uri.parse(message.url));
				return;
			case "scheduledOpenFiles":
				if (typeof message.runId === "string" && message.runId)
					await deps.scheduled?.openFiles(message.runId);
				return;
			case "scheduledOpenRun":
				if (typeof message.runId === "string" && message.runId)
					await deps.scheduled?.openRun(
						message.runId,
						typeof message.name === "string" ? message.name : "",
					);
				return;
			case "scheduledDelete":
				if (id) await deps.scheduled?.remove(id);
				return;
			// Sign-ins for cloud tasks. A failure comes back as the tab's error.
			case "signinAdd":
				await deps.signins?.add(
					typeof message.name === "string" ? message.name : "",
					typeof message.host === "string" ? message.host : "",
				);
				return;
			case "signinAddSlack":
				await deps.signins?.addSlack();
				return;
			case "signinAddCustom": {
				const fields = message as unknown as Record<string, unknown>;
				const text = (key: string) =>
					typeof fields[key] === "string" ? (fields[key] as string) : "";
				const auth = text("auth");
				await deps.signins?.addCustom({
					name: text("name"),
					host: text("host"),
					auth: (["bearer", "basic", "header", "oauth"].includes(auth)
						? auth
						: "bearer") as "bearer" | "basic" | "header" | "oauth",
					env: text("env"),
					header: text("header"),
					username: text("username"),
					token: text("token"),
					authorizeUrl: text("authorizeUrl"),
					tokenUrl: text("tokenUrl"),
					clientId: text("clientId"),
					clientSecret: text("clientSecret"),
					scopes: text("scopes"),
				});
				return;
			}
			case "signinAddGitlab":
				await deps.signins?.addGitlab(
					typeof message.host === "string" ? message.host : "",
					typeof message.token === "string" ? message.token : "",
				);
				return;
			case "signinToken":
				if (id && typeof message.token === "string")
					await deps.signins?.replaceToken(id, message.token);
				return;
			case "signinEdit":
				if (id)
					await deps.signins?.update(id, {
						...(typeof message.name === "string" ? { name: message.name } : {}),
						...(typeof message.host === "string" ? { host: message.host } : {}),
						...(typeof message.token === "string"
							? { token: message.token }
							: {}),
						...(typeof message.env === "string" ? { env: message.env } : {}),
						...(typeof message.header === "string"
							? { header: message.header }
							: {}),
						...(typeof message.username === "string"
							? { username: message.username }
							: {}),
						...(typeof message.scopes === "string"
							? { scopes: message.scopes }
							: {}),
					});
				return;
			case "signinAgain":
			case "signinOauthAgain":
				if (id) await deps.signins?.again(id);
				return;
			case "signinRemove": {
				if (!id) return;
				const choice = await this.confirm.ask({
					title: "Remove this sign-in?",
					detail:
						"Tasks that use it will stop with a message. HitchQuill ends it at Databricks where it can (a Slack sign-in is only forgotten, so remove the app under your Slack account to end it), and deletes what it holds.",
					buttons: ["Remove", "Cancel"],
					tone: "warning",
				});
				if (choice === 0) await deps.signins?.remove(id);
				return;
			}
			case "reviewTask":
				if (id) await run("hitchquill.reviewWorktreeIntegration", { id });
				return;
			case "verifyAffected":
				return void (await run("hitchquill.verifyAffected"));
			case "clearTasks":
				deps.tasks.clear();
				return;
			case "attachProcess":
			case "restartProcess":
			case "interruptProcess":
			case "closeProcess": {
				const terminal = id ? deps.terminals.find(id) : undefined;
				if (!terminal) return;
				const command = {
					attachProcess: "hitchquill.attachAgentTerminal",
					restartProcess: "hitchquill.restartAgentTerminal",
					interruptProcess: "hitchquill.interruptAgentTerminal",
					closeProcess: "hitchquill.closeAgentTerminal",
				}[message.action];
				return void (await run(command, terminal));
			}
			case "createProcess":
				return void (await run("hitchquill.createAgentTerminal"));
			case "shareTerminal":
				return void (await run("hitchquill.shareUserTerminal"));
			case "restartDaemon": {
				// The button greys out and says "Restarting…" until this finishes;
				// a graceful restart takes several seconds.
				void this.post({ type: "busy", action: "restartDaemon", busy: true });
				try {
					const outcome = (await run("hitchquill.restartDaemon")) as
						| { ok: boolean; summary: string }
						| undefined;
					// undefined: the person chose not to restart while chats ran.
					if (outcome)
						this.notify(outcome.summary, outcome.ok ? "ok" : "error");
				} finally {
					void this.post({
						type: "busy",
						action: "restartDaemon",
						busy: false,
					});
				}
				return;
			}
			case "openTerminal":
				return void (await run("hitchquill.openTerminal"));
			// History
			case "searchHistory":
				return void (await deps.sessions.setQuery(message.query ?? ""));
			case "openConversation":
				if (id) await run("hitchquill.openSession", id);
				return;
			case "renameConversation":
			case "forkConversation":
			case "resumeConversation":
			case "exportConversation":
			case "deleteConversation":
			case "moveConversationToRoot": {
				const node = id ? deps.sessions.findNode(id) : undefined;
				if (!node) return;
				const command = {
					renameConversation: "hitchquill.renameSession",
					forkConversation: "hitchquill.forkSession",
					resumeConversation: "hitchquill.resumeSession",
					exportConversation: "hitchquill.exportSession",
					deleteConversation: "hitchquill.deleteSession",
					moveConversationToRoot: "hitchquill.removeChatFromFolder",
				}[message.action];
				return void (await run(command, node));
			}
			case "newFolder":
				return void (await run(
					"hitchquill.createChatFolder",
					id ? deps.sessions.findFolder(id) : undefined,
				));
			case "renameFolder":
			case "deleteFolder": {
				const folder = id ? deps.sessions.findFolder(id) : undefined;
				if (!folder) return;
				return void (await run(
					message.action === "renameFolder"
						? "hitchquill.renameChatFolder"
						: "hitchquill.deleteChatFolder",
					folder,
				));
			}
			case "moveConversation": {
				const repoRoot = deps.sessions.repoRoot;
				if (!repoRoot || !id) return;
				const target = message.target || undefined;
				if (message.kind === "folder") moveChatFolder(repoRoot, id, target);
				else moveChatSession(repoRoot, id, target);
				deps.sessions.refreshFolders();
				return;
			}
		}
	}

	private daemonFor(repoRoot: string | undefined): DaemonClient {
		const registry = this.deps.repoWorkspaces?.();
		return repoRoot && registry && repoRoot !== this.deps.daemon.workspaceRoot
			? registry.pool.get(repoRoot)
			: this.deps.daemon;
	}

	/** Files chats made that the Library can open and publish: decks, pages,
	 * documents, spreadsheets, images, PDFs. Canvases already have their own
	 * list, and anything that no longer exists is left out. */
	private madeInChats(): Array<Deliverable & { shared?: string }> {
		// The server keeps the path the file was published with, which is
		// relative to its workspace, so a recorded absolute path matches by tail.
		// Two different files can share a name, so the size it had when it was
		// published has to match too (older publishes have none; the path decides).
		const isPublished = (path: string): boolean => {
			let info: Stats | undefined;
			try {
				info = statSync(path);
			} catch {
				/* a missing file is never published */
			}
			return (this.artifacts ?? []).some((artifact) => {
				const known = artifact.path;
				if (!known) return false;
				if (
					known !== path &&
					(isAbsolute(known) || !path.endsWith(`/${known}`))
				)
					return false;
				// The contents decide. Older publishes have no fingerprint; they fall
				// back to the size, and to the path alone when that is missing too.
				if (artifact.sourceSha256)
					return fingerprint(path) === artifact.sourceSha256;
				if (artifact.sourceSizeBytes === undefined) return true;
				return info?.size === artifact.sourceSizeBytes;
			});
		};
		return listRecordedDeliverables()
			.filter(
				(item) =>
					item.path &&
					item.kind !== "canvas" &&
					!isNotMadeForPerson(item.path, item.action) &&
					existsSync(item.path) &&
					!isPublished(item.path),
			)
			.slice(0, 100);
	}

	/** When the source file was last edited, and whether it changed after publishing. */
	private withLocalState(artifact: PublishedArtifact): PublishedArtifact & {
		editedAt?: string;
		editedSincePublishing?: boolean;
	} {
		const known = artifact.path;
		if (!known) return artifact;
		const path = isAbsolute(known)
			? known
			: join(this.deps.daemon.workspaceRoot ?? "", known);
		try {
			const info = statSync(path);
			const edited = artifact.sourceSha256
				? fingerprint(path) !== artifact.sourceSha256
				: artifact.sourceSizeBytes !== undefined &&
					info.size !== artifact.sourceSizeBytes;
			return {
				...artifact,
				editedAt: info.mtime.toISOString(),
				editedSincePublishing: edited,
			};
		} catch {
			return artifact;
		}
	}

	private recordedFile(path: string | undefined): Deliverable | undefined {
		return path
			? listRecordedDeliverables().find((item) => item.path === path)
			: undefined;
	}

	/** Publishes a file a chat made, after asking who may open it. */
	/** Publish a file the person picks, one no chat made or touched. */
	private async publishPicked(): Promise<void> {
		const picked = await vscode.window.showOpenDialog({
			canSelectMany: false,
			canSelectFolders: false,
			openLabel: "Publish",
			title: "Choose a file to publish",
		});
		const path = picked?.[0]?.fsPath;
		if (path) await this.publishMade(path);
	}

	private async publishMade(path: string | undefined): Promise<void> {
		if (!path) return;
		const kind = kindOfPath(path);
		const item: Deliverable =
			this.recordedFile(path) ??
			({
				id: `file:${path}`,
				kind: kind ?? "document",
				title: titleOfPath(path),
				path,
				action: "created",
				at: Date.now(),
			} satisfies Deliverable);
		if (!item.path) return;
		const form = await showForm({
			title: `Publish ${item.title}`,
			prompt:
				"Gives this file a link on the HitchQuill artifact server. People who open it can preview or download it.",
			accept: "Publish",
			fields: [
				{
					id: "visibility",
					label: "Who can open it",
					type: "select",
					value: "private",
					options: [
						{
							value: "private",
							label: "Only me",
							description: "Until you share the link",
						},
						{
							value: "org",
							label: "Anyone at Acme",
							description: "Anyone in your organization with the link",
						},
					],
				},
			],
		});
		if (!form) return;
		await this.deps.daemon.start();
		// A TSX canvas is published as a self-contained page built from it.
		const tsx = /\.tsx?$/i.test(item.path);
		const result = await publishArtifact(this.deps.daemon, {
			path: tsx
				? await exportCanvasHtml(
						this.context.extensionUri.fsPath,
						item.path,
						item.title,
					)
				: item.path,
			...(tsx ? { sourcePath: item.path } : {}),
			title: item.title,
			visibility: form.visibility === "org" ? "org" : "private",
		});
		if (kind) recordDeliverables([{ ...item, shared: result.url }]);
		markRecordedShared(item.path, result.url);
		await this.loadArtifacts();
		await this.send("canvases");
		const choice = await vscode.window.showInformationMessage(
			`Published “${result.title}”.`,
			"Copy Link",
			"Open",
		);
		if (choice === "Copy Link")
			await vscode.env.clipboard.writeText(result.url);
		if (choice === "Open")
			await vscode.env.openExternal(vscode.Uri.parse(result.url));
	}

	private async publishCanvas(
		path: string | undefined,
		repoRoot: string | undefined,
	): Promise<void> {
		if (!path) return;
		const existing = this.artifacts?.find((artifact) => artifact.path === path);
		const form = await showForm({
			title: "Publish canvas",
			prompt: "Publishes this page to your HitchQuill artifacts server.",
			accept: "Publish",
			fields: [
				{
					id: "title",
					label: "Title",
					hint: "Shown on the published page.",
					type: "text",
					value:
						existing?.title ??
						basename(path).replace(/(?:\.canvas)?\.(?:html?|tsx?)$/i, ""),
				},
				{
					id: "visibility",
					label: "Who can open it",
					type: "select",
					value: existing?.visibility ?? "private",
					options: [
						{
							value: "private",
							label: "Private",
							description: "Only you, until you share the link",
						},
						{
							value: "org",
							label: "Organization",
							description: "Anyone in your organization with the link",
						},
					],
				},
			],
		});
		if (!form) return;
		const title = form.title.trim();
		const visibility = form.visibility === "org" ? "org" : "private";
		const daemon = this.daemonFor(repoRoot);
		await daemon.start();
		// A TSX canvas is published as a self-contained page built from it.
		const tsx = /\.tsx?$/i.test(path);
		const result = await publishArtifact(daemon, {
			path: tsx
				? await exportCanvasHtml(
						this.context.extensionUri.fsPath,
						isAbsolute(path) ? path : join(repoRoot ?? "", path),
						title,
					)
				: path,
			...(tsx ? { sourcePath: path } : {}),
			title,
			visibility,
			artifactId: existing?.id,
		});
		await this.loadArtifacts();
		await this.send("canvases");
		const choice = await vscode.window.showInformationMessage(
			`Published “${result.title}” (v${result.version}, ${visibilityLabel(result.visibility)}).`,
			"Open",
			"Copy Link",
		);
		if (choice === "Open")
			await vscode.env.openExternal(vscode.Uri.parse(result.url));
		if (choice === "Copy Link")
			await vscode.env.clipboard.writeText(result.url);
	}

	/** The file a published page was made from, when it is still on this computer. */
	private artifactFile(id: string | undefined): string | undefined {
		const artifact = this.artifacts?.find((item) => item.id === id);
		if (!artifact?.path) return undefined;
		const file = isAbsolute(artifact.path)
			? artifact.path
			: join(this.deps.daemon.workspaceRoot ?? "", artifact.path);
		if (existsSync(file)) return file;
		this.notify(
			`“${artifact.title}” was published from ${artifact.path}, which is no longer on this computer.`,
		);
		return undefined;
	}

	private async updateArtifact(id: string | undefined): Promise<void> {
		const artifact = this.artifacts?.find((item) => item.id === id);
		if (!artifact) return;
		if (!artifact.path)
			throw new Error(
				`“${artifact.title}” wasn't published from this workspace, so HitchQuill has no source file to republish. Open it from the canvas that made it.`,
			);
		// No confirmation page: an update keeps the link and who can open it, and
		// the click on Publish update is the decision. That page was a whole
		// window that took ten seconds to appear, and the publish after it
		// showed nothing until it was done, so the row says what is happening.
		const key = `updateArtifact:${artifact.id}`;
		void this.post({ type: "busy", action: key, busy: true });
		try {
			const result = await publishArtifact(this.deps.daemon, {
				path: artifact.path,
				title: artifact.title,
				visibility: artifact.visibility,
				artifactId: artifact.id,
			});
			await this.loadArtifacts();
			await this.send("canvases");
			this.notify(`Published version ${result.version} of “${result.title}”.`);
		} finally {
			void this.post({ type: "busy", action: key, busy: false });
		}
	}

	private async removeArtifact(id: string | undefined): Promise<void> {
		const artifact = this.artifacts?.find((item) => item.id === id);
		if (!artifact) return;
		const confirmed = await showModalWarning(
			`Take down “${artifact.title}”?`,
			{
				modal: true,
				detail:
					"The link stops working for everyone it was shared with. Your local file is kept.",
			},
			"Take Down Page",
		);
		if (confirmed !== "Take Down Page") return;
		await deleteArtifact(this.deps.daemon, artifact.id);
		await this.loadArtifacts();
		await this.send("canvases");
		this.notify(`Took down “${artifact.title}”.`);
	}

	/** After a file is moved to the Trash or put back: show the lists as they now are. */
	private async afterFileChange(): Promise<void> {
		await this.loadArtifacts();
		await this.send("canvases");
	}

	/** The page published from a file on this computer, if there is one, and whether the file has changed since. */
	private publishedFrom(
		file: string,
	): { artifact: PublishedArtifact; behind: boolean } | undefined {
		const artifact = (this.artifacts ?? []).find((item) => {
			if (!item.path) return false;
			const known = isAbsolute(item.path)
				? item.path
				: join(this.deps.daemon.workspaceRoot ?? "", item.path);
			return known === file || file.endsWith(`/${item.path}`);
		});
		if (!artifact) return undefined;
		const behind = artifact.sourceSha256
			? fingerprint(file) !== artifact.sourceSha256
			: false;
		return { artifact, behind };
	}

	/**
	 * Asks, then moves a file to the Trash. A file with a published page also asks
	 * what happens to the page, with the safer choice first: keep it.
	 */
	private async trashFile(
		file: string,
		title: string,
		published?: { artifact: PublishedArtifact; behind: boolean },
	): Promise<void> {
		if (!existsSync(file)) {
			this.notify(`“${title}” is no longer on this computer.`, "error");
			return;
		}
		const KEEP = "Move to Trash, Keep Page";
		const BOTH = "Move to Trash, Take Down Page";
		const PLAIN = "Move to Trash";
		const choice = published
			? await showModalWarning(
					`Move “${title}” to the Trash?`,
					{
						modal: true,
						detail: published.behind
							? "It’s published, and the page is an older version than your file."
							: "It’s published, so anyone with the link can still open the page.",
					},
					KEEP,
					BOTH,
				)
			: await showModalWarning(
					`Move “${title}” to the Trash?`,
					{ modal: true, detail: "You can put it back from the Trash." },
					PLAIN,
				);
		if (choice !== KEEP && choice !== BOTH && choice !== PLAIN) return;
		let trashed: Awaited<ReturnType<typeof moveToTrash>>;
		try {
			trashed = await moveToTrash(file);
		} catch (error) {
			this.notify(
				`Couldn’t move “${title}” to the Trash: ${errorText(error)}`,
				"error",
			);
			return;
		}
		if (choice === BOTH && published) {
			try {
				await deleteArtifact(this.deps.daemon, published.artifact.id);
			} catch (error) {
				this.notify(
					`Moved “${title}” to the Trash, but couldn’t take down the page: ${errorText(error)}`,
					"error",
				);
			}
		}
		if (choice !== KEEP) forgetRecordedDeliverables([file]);
		await this.afterFileChange();
		offerUndo(
			choice === KEEP
				? `Moved “${title}” to the Trash. The published page is still live.`
				: `Moved “${title}” to the Trash${choice === BOTH ? " and took down the page" : ""}.`,
			trashed,
			() => void this.afterFileChange(),
		);
	}

	/** A published row: move the file its page was made from to the Trash. */
	private async trashArtifactFile(id: string | undefined): Promise<void> {
		const artifact = this.artifacts?.find((item) => item.id === id);
		if (!artifact?.path) return;
		const file = isAbsolute(artifact.path)
			? artifact.path
			: join(this.deps.daemon.workspaceRoot ?? "", artifact.path);
		const edited = this.withLocalState(artifact).editedSincePublishing === true;
		await this.trashFile(file, artifact.title, { artifact, behind: edited });
	}

	/** A file a chat made, which has not been published. */
	private async trashMade(path: string | undefined): Promise<void> {
		const item = this.recordedFile(path);
		if (!item?.path) return;
		await this.trashFile(item.path, item.title);
	}

	/** A canvas in a repository: the file is under the repository, and is one the Library lists. */
	private async trashCanvas(
		path: string | undefined,
		repoRoot: string | undefined,
	): Promise<void> {
		if (!path || !repoRoot || isAbsolute(path)) return;
		const file = join(repoRoot, path);
		const inside = relative(repoRoot, file);
		if (inside.startsWith("..") || isAbsolute(inside)) return;
		if (!/\.(canvas\.)?(tsx|html?)$/i.test(file)) return;
		await this.trashFile(file, basename(file), this.publishedFrom(file));
	}

	/**
	 * Lets the owner pick which kept version people open, so a bad update can be
	 * undone. Nothing is published; the newer versions stay to go forward again.
	 */
	private async chooseVersion(id: string | undefined): Promise<void> {
		const artifact = this.artifacts?.find((item) => item.id === id);
		if (!artifact) return;
		const list = await listArtifactVersions(this.deps.daemon, artifact.id);
		if (list.versions.length < 2) {
			this.notify(`“${artifact.title}” has only one version.`);
			return;
		}
		const size = (bytes: number) =>
			bytes >= 1_048_576
				? `${(bytes / 1_048_576).toFixed(1)} MB`
				: `${Math.max(1, Math.round(bytes / 1024))} KB`;
		const choice = await showQuickPick(
			list.versions.map((entry) => ({
				label: `v${entry.version}${entry.version === list.latest ? " (latest)" : ""}`,
				description: entry.live ? "Live now" : undefined,
				detail: `${size(entry.sizeBytes)} · ${new Date(entry.createdAt).toLocaleString()}`,
				version: entry.version,
				live: entry.live,
			})),
			{
				title: `Choose the live version of “${artifact.title}”`,
				placeHolder:
					"People open this version. The others are kept so you can switch again.",
			},
		);
		if (!choice || choice.live) return;
		await setArtifactLiveVersion(this.deps.daemon, artifact.id, choice.version);
		await this.loadArtifacts();
		await this.send("canvases");
		this.notify(`“${artifact.title}” now shows version ${choice.version}.`);
	}

	/** Makes a published artifact public to the organization, or private again, without a new version. */
	private async changeVisibility(
		id: string | undefined,
		visibility: "private" | "org",
	): Promise<void> {
		const artifact = this.artifacts?.find((item) => item.id === id);
		if (!artifact || artifact.visibility === visibility) return;
		if (visibility === "org") {
			const confirmed = await showModalWarning(
				`Make “${artifact.title}” public?`,
				{
					modal: true,
					detail:
						"Anyone at Acme can find and open it. What is published stays as it is, and you can make it private again.",
				},
				"Make Public",
			);
			if (confirmed !== "Make Public") return;
		}
		await setArtifactVisibility(this.deps.daemon, artifact.id, visibility);
		await this.loadArtifacts();
		await this.send("canvases");
		this.notify(
			visibility === "org"
				? `“${artifact.title}” is public.`
				: `“${artifact.title}” is private again.`,
		);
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
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; img-src ${webview.cspSource} data:; font-src ${webview.cspSource};">
<link rel="stylesheet" href="${media("tokens.css")}">
<link rel="stylesheet" href="${media("library.css")}">
<link rel="stylesheet" href="${media("budget.css")}">
<link rel="stylesheet" href="${media("orchestration.css")}">
<title>${this.page?.title ?? "Library"}</title></head>
<body><main id="app" class="library" aria-busy="true"><p class="lib-loading">Loading Library…</p></main>
<script type="module" nonce="${nonce}" src="${media("library.js")}"></script>
</body></html>`;
	}

	dispose(): void {
		if (this.flushTimer) clearTimeout(this.flushTimer);
		for (const disposable of this.disposables) disposable.dispose();
		this.panel?.dispose();
	}
}

/** Where a skill comes from, in the words a person would use. */
export function skillSource(
	skill: Pick<Skill, "path" | "scope">,
	workspaceRoot: string | undefined,
): { source: string; sourceRoot: string; alsoInClaude: boolean } {
	const home = homedir();
	const skillDir = dirname(skill.path);
	const root = dirname(skillDir);
	const tilde = (value: string) =>
		value === home || value.startsWith(`${home}${sep}`)
			? `~${value.slice(home.length)}`
			: value;
	let source: string;
	const pluginMatch = skill.path.match(
		/[\\/]plugins[\\/](?:cache[\\/])?([^\\/]+)/,
	);
	if (skill.scope === "plugin" || pluginMatch) {
		source = `Plugin · ${pluginMatch?.[1] ?? basename(root)}`;
	} else if (
		workspaceRoot &&
		isAbsolute(root) &&
		!relative(workspaceRoot, root).startsWith("..")
	) {
		source = relative(workspaceRoot, root) || ".";
	} else {
		source = tilde(root);
	}
	const claudeRoot = join(home, ".claude", "skills");
	const alsoInClaude =
		root !== claudeRoot &&
		existsSync(join(claudeRoot, basename(skillDir), "SKILL.md"));
	return { source, sourceRoot: tilde(root), alsoInClaude };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
