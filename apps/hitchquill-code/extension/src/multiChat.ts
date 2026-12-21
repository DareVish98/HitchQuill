import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import type {
	ContextAttachment,
	Session,
	SkillListResult,
	WorkLocation,
} from "@hitchquill/protocol";
import { EXTRA_WORK_GUIDANCE, stepOutcome } from "@hitchquill/protocol";
import * as vscode from "vscode";
import { daemonPermissionMode } from "./businessPermissions";
import { ChatView, chatHeaderTitle, imageMimeType } from "./chat";
import {
	chatNavigatorActivityAt,
	sortChatNavigatorItems,
} from "./chatActivity";
import { chatAttachmentText } from "./chatAttachmentText";
import {
	type ChangeTotals,
	EditPreviewLedger,
	WorktreeChangeStats,
} from "./chatChanges";
import {
	businessFolderRoot,
	type ChatSummary,
	chatFolderRoot,
	type ForeignChat,
	foreignChatRow,
	mergeForeignChats,
	otherChatRoots,
	seedBusinessFolders,
} from "./chatDirectory";
import {
	bindDraftChatFolder,
	createChatFolder,
	createOrchestrationFolder,
	deleteChatFolder,
	moveChatFolder,
	moveChatSession,
	readChatFolders,
	renameChatFolder,
} from "./chatFolders";
import { ageLabel, chatsToAttach } from "./chatPicker";
import type { CityChats } from "./cityChats";
import { cityLink } from "./cityLink";
import { ContextCollector, ImageCollector, promptContextItem } from "./context";
import {
	type Deliverable,
	isNotMadeForPerson,
	listRecordedDeliverables,
} from "./deliverables";
import {
	inOwnWindow,
	showForm,
	showInputBox,
	showModalWarning,
	showQuickPick,
} from "./dialogs";
import type { DiffManager } from "./diffs";
import {
	type DraftChatState,
	DraftChatStore,
	draftChatsFile,
	type TileNode,
	type WorkspaceLayoutPreset,
} from "./draftStore";
import { isBusiness, onEditionChanged } from "./edition";
import {
	collectTileIds,
	type GridLayoutState,
	gridLayoutFromMessage,
	gridLayoutKey,
	gridLayoutWithout,
	sessionChatFlags,
} from "./gridLayout";
import type { CityChoice } from "./headquartersWorld";
import { InlineConfirm } from "./inlineConfirm";
import {
	createdMergeRequests,
	parseMergeRequestUrl,
} from "./mergeRequestLinks";
import {
	defaultNewChatModel,
	defaultNewChatPermissionMode,
} from "./modelConfiguration";
import { modelLabel } from "./modelNames";
import {
	notificationKind,
	orchestrationHasLiveSteps,
} from "./notificationPlan";
import { notifyAttention } from "./notifications";
import {
	type ListedModel,
	orchestrationModelGuidance,
} from "./orchestrationModels";
import {
	legacyOrchestrationTitles,
	type OrchestrationPrefill,
	type OrchestrationStarted,
	orchestrationFallbackTitle,
	parseSpendLimit,
	pinnedStageModels,
	SPLIT_GUIDANCE,
	spendLimitProblem,
	stagesGuidance,
	TOOLCHAIN_GUIDANCE,
} from "./orchestrationOffer";
import {
	type OrchestrationTemplate,
	TEMPLATES_KEY,
	templateFrom,
	withTemplate,
} from "./orchestrationTemplates";
import {
	type OrchestrationData,
	type OrchestrationMessage,
	type OrchestrationViewActions,
	OrchestrationViews,
	routeOrchestrationMessage,
} from "./orchestrationView";
import type {
	ReviewAction,
	ReviewSnapshot,
	ReviewSource,
	ReviewState,
	ReviewView,
} from "./review";
import type { AgentEvent, DaemonClient, DaemonStatus } from "./rpc";
import {
	FinishedRuns,
	IdleStreaks,
	isLateEventForFinishedRun,
	needsDaemonCheck,
	settledOutcome,
} from "./runReconcile";
import { appSecrets } from "./secretFile";
import type { SessionTree } from "./sessions";
import { statusName } from "./statusName";
import { findStepClashes, StepChangedFiles } from "./stepClashes";
import { summaryDocuments } from "./summaryDocument";
import type { TaskTree } from "./tasks";
import { exchangeOfHistory, lastExchange } from "./tileExchange";
import { trackPanel, trackView } from "./uiViews";
import {
	chatWindow,
	focusMainWindow,
	gridWindow,
	shellOn,
	showInWindow,
	staleWebviewTabs,
} from "./windows";
import {
	type BranchStatus,
	branchPill,
	branchStatusBarModel,
	buildWorktreeOptions,
	collectBranchStatus,
	discardWarning,
	launcherWorkLocation,
	parseWorktreeList,
	sanitizeWorktreeName,
	VersionGate,
	worktreeMenuItems,
} from "./workLocation";

const BRANCH_POLL_MS = 5_000;
const GIT_TIMEOUT_MS = 4_000;

/** Best-effort git invocation for the status bar. */
function gitOutput(
	cwd: string,
	args: string[],
	timeout = GIT_TIMEOUT_MS,
): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		execFile(
			"git",
			["-C", cwd, ...args],
			{
				timeout,
				maxBuffer: 8 * 1024 * 1024,
				env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
			},
			(error, stdout) => (error ? reject(error) : resolve(String(stdout))),
		);
	});
}

function chatTabTitle(draft: DraftChatState): string {
	return draft.title === "New HitchQuill chat"
		? `New chat · ${draft.id.slice(0, 6)}`
		: draft.title;
}

type OpenOptions = {
	column?: vscode.ViewColumn;
	preserveFocus?: boolean;
	/** What a new chat's composer starts with (a chat moved from another city). */
	composer?: string;
};

type WorkspaceState = {
	sessionIds: string[];
	layout: "auto" | "two" | "grid" | "list";
	maximizedId?: string;
	tile?: TileNode;
	presets?: WorkspaceLayoutPreset[];
};

type AgentWorkspaceState = {
	status: string;
	/** When the last event for this chat arrived (ms), to spot a run gone quiet. */
	updatedAt?: number;
	runId: string;
	title: string;
	queue: number;
	tool?: { requestId: string; label: string; status: string; detail?: string };
	approval?: {
		requestId: string;
		runId: string;
		reason: string;
		effect: string;
		command?: string;
		choices?: string[];
	};
	diff?: { requestId: string; runId: string; path: string };
	test?: { status: string; detail: string };
	/** When the current run started, for "Running · 4m" elapsed lines. */
	startedAt?: string;
	/** Latest human-readable step ("Reading chat.ts", "Running npm test"). */
	activity?: string;
	/** When the current step (tool call) started. */
	stepStartedAt?: string;
	/** Open clarification with what a grid tile needs to answer it. */
	clarification?: {
		runId: string;
		requestId: string;
		text: string;
		options: string[];
		/** More than one question was asked at once: answer them in the chat. */
		count?: number;
	};
	/** What this run has done so far, for the grid tile's work line. */
	worklog?: {
		searches: number;
		reads: number;
		edits: number;
		commands: number;
		agents: number;
		calls: number;
	};
	/** Open clarification question, while status is needs_input. */
	question?: string;
	/** A proposed plan waiting for approval, while status is needs_input. */
	planRequestId?: string;
	/** Last failure message, while status is failed. */
	error?: string;
	/** Distinct files this run proposed edits to. */
	editedFiles?: string[];
};

const DISMISSED_FAILURES_KEY = "hitchquill.board.dismissedFailures";

/** A daemon or run status as the five states tabs, rows and Review show. */
export function reviewState(status: string | undefined): ReviewState {
	switch (status) {
		case "running":
		case "starting":
		case "queued":
			return "running";
		case "waiting":
		case "needs_input":
		case "waiting_approval":
		case "waiting-approval":
		case "waiting_input":
			return "waiting";
		case "failed":
		case "error":
			return "failed";
		case "completed":
		case "done":
			return "done";
		default:
			return "idle";
	}
}

/** Tallies one tool call into a run's work line ("9 searches · 2 edits"). */
export function countWorklog(
	previous: AgentWorkspaceState["worklog"],
	tool: string,
): NonNullable<AgentWorkspaceState["worklog"]> {
	const next = previous
		? { ...previous }
		: { searches: 0, reads: 0, edits: 0, commands: 0, agents: 0, calls: 0 };
	if (
		[
			"grepSearch",
			"semanticSearch",
			"historySearch",
			"chatHistory",
			"glob",
			"dataQuery",
			"webSearch",
		].includes(tool)
	)
		next.searches += 1;
	else if (
		[
			"readFile",
			"listDir",
			"useSkill",
			"gitInfo",
			"mergeRequest",
			"webFetch",
			"ci",
			"readDocument",
			"readFolder",
		].includes(tool)
	)
		next.reads += 1;
	else if (
		[
			"writeFile",
			"applyPatch",
			"searchReplace",
			"editBatch",
			"fileOps",
			"writeDocument",
		].includes(tool)
	)
		next.edits += 1;
	else if (tool === "run" || tool === "kubectl") next.commands += 1;
	else if (["task", "taskOutput", "chatTask"].includes(tool)) next.agents += 1;
	else next.calls += 1;
	return next;
}

/** "Grid · 4": the grid editor tab names how many chats it shows. */
export function gridTitle(tiles: number): string {
	return tiles > 0 ? `Grid · ${tiles}` : "Grid";
}

function providerName(kind: string): string {
	if (kind === "databricks") return "Databricks";
	if (kind === "openai-compatible") return "OpenAI-compatible";
	return "Local model";
}

function basename(value: string): string {
	return value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
}

function clip(value: string, length = 90): string {
	const flat = value.replace(/\s+/g, " ").trim();
	return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

/** One sentence describing what a tool call is doing, in the user's words. */
export function describeToolActivity(request: {
	tool: string;
	[key: string]: unknown;
}): string {
	const text = (key: string) =>
		typeof request[key] === "string" ? (request[key] as string) : "";
	switch (request.tool) {
		case "readFile":
			return `Reading ${basename(text("path"))}`;
		case "writeFile":
		case "applyPatch":
		case "searchReplace":
			return `Editing ${basename(text("path"))}`;
		case "editBatch":
			return "Editing several files";
		case "run": {
			const args = Array.isArray(request.args) ? request.args.join(" ") : "";
			return `Running ${clip(`${text("command")} ${args}`, 70)}`;
		}
		case "task":
			return "Delegating to a sub-agent";
		case "taskOutput":
			return "Checking sub-agent output";
		case "chatTask":
			return "Coordinating child chats";
		case "askUser":
			return "Preparing a question for you";
		case "mcpTool":
			return `Calling ${text("serverId")} · ${text("name")}`;
		case "semanticSearch":
			return `Searching for “${clip(text("query"), 50)}”`;
		case "grepSearch":
			return `Searching for “${clip(text("pattern"), 50)}”`;
		case "listDir":
			return `Listing ${text("path") || "files"}`;
		case "historySearch":
			return "Searching chat history";
		case "chatHistory":
			return "Reading past chats";
		case "glob":
			return `Finding files: ${clip(text("pattern"), 50)}`;
		case "gitInfo":
			return `Checking git ${text("action")}`.trim();
		case "fileOps":
			return text("action") === "move"
				? "Moving files"
				: text("action") === "delete"
					? "Deleting a file"
					: "Creating a folder";
		case "mergeRequest":
			return "Reading a merge request";
		case "webFetch":
			return `Reading ${clip(text("url"), 50)}`;
		case "webSearch":
			return `Searching the web for ${clip(text("query"), 50)}`;
		case "gitRebasePush":
			return "Rebasing and pushing the branch";
		case "ci":
			return text("action") === "retry" ? "Retrying in CI" : "Checking CI";
		case "dataQuery":
			return `Looking through ${clip(text("path"), 50)}`;
		case "kubectl":
			return "Running kubectl";
		case "readDocument":
			return `Reading ${clip(text("path"), 50)}`;
		case "readFolder":
			return `Reading the documents in ${clip(text("path"), 50)}`;
		case "writeDocument":
			return `Saving ${clip(text("path"), 50)}`;
		case "useSkill":
			return `Using skill ${text("skill")}`;
		case "createCanvas":
		case "updateCanvas":
			return "Updating a canvas";
		case "showMockup":
			return "Drawing a mockup";
		case "publishArtifact":
			return "Publishing an artifact";
		default:
			return `Using ${request.tool}`;
	}
}

/** "Approve: git push origin main" — the ask a waiting approval puts to you. */
function approvalAsk(approval: AgentWorkspaceState["approval"]): string {
	if (!approval) return "";
	return `Approve: ${clip(approval.command || approval.reason || approval.effect, 120)}`;
}

/** The least time between the chat list's background refreshes. */
const SESSIONS_REFRESH_MIN_MS = 20_000;

type WorkspaceSubagent = {
	id: string;
	parentRunId?: string;
	sessionId?: string;
	definitionId?: string;
	objective?: string;
	mode?: string;
	status?: string;
	model?: string;
	worktreePath?: string;
	result?: string;
	error?: string;
};

/** An inline create or rename row in the Chats sidebar. */
type SidebarEdit =
	| { kind: "newFolder"; parentId?: string }
	| { kind: "renameFolder"; id: string }
	| { kind: "renameChat"; id: string };

/** What the business view needs to reach chats that live in other repositories. */
export interface ForeignChatHost {
	/** Every repository root that may hold chats. */
	roots(): Promise<string[]>;
	/** One repository's chats, or undefined when it cannot be read now. */
	list(root: string): Promise<ChatSummary[] | undefined>;
	/** The chat manager that owns a repository's chats. */
	manager(root: string): Promise<MultiChatManager | undefined>;
}

/** Why `name` can't be used for a folder under `parentId`, if it can't:
 * sibling folders need distinct names (case-insensitive). */
export function chatFolderNameClash(
	folders: readonly { id: string; name: string; parentId?: string }[],
	name: string,
	parentId?: string,
	exceptId?: string,
): string | undefined {
	const wanted = name.trim();
	if (!wanted) return "A folder name is required.";
	if (wanted.length > 120) return "Folder names can be up to 120 characters.";
	const lower = wanted.toLocaleLowerCase();
	const clash = folders.some(
		(folder) =>
			folder.id !== exceptId &&
			(folder.parentId || undefined) === (parentId || undefined) &&
			folder.name.trim().toLocaleLowerCase() === lower,
	);
	return clash ? `A folder named “${wanted}” is already here.` : undefined;
}

export class MultiChatManager
	implements
		vscode.WebviewViewProvider,
		vscode.WebviewPanelSerializer,
		vscode.Disposable
{
	static readonly viewType = ChatView.viewType;
	static readonly panelType = "hitchquill.chatPanel";
	static readonly navigatorType = "hitchquill.navigatorPanel";
	static readonly workspaceType = "hitchquill.agentsWorkspace";
	/** The secondary-side-bar Review panel, shared by every manager in the
	 * window; each feeds it the chat or tile that has focus. */
	static review?: ReviewView;
	private launcher?: vscode.WebviewView;
	private launcherFocused = false;
	/** Tab icon state last applied per chat editor. */
	private readonly tabStates = new WeakMap<vscode.WebviewPanel, ReviewState>();
	private readonly reviewListeners = new Map<ChatView, vscode.Disposable>();
	/** The grid tile that last had focus, and whether the grid is the active editor. */
	private focusedTileId?: string;
	private workspaceActive = false;
	/** Items from the last grid snapshot, for Review on tiles without an editor. */
	private workspaceItems: Array<Record<string, unknown>> = [];
	private readonly needStatus: vscode.StatusBarItem;
	private readonly providerStatus?: vscode.StatusBarItem;
	private readonly configurationListener?: vscode.Disposable;
	private readonly panels = new Map<vscode.WebviewPanel, ChatView>();
	private activePanel?: vscode.WebviewPanel;
	private workspacePanel?: vscode.WebviewPanel;
	/** Questions asked inside the Grid's own page. */
	private readonly workspaceConfirm = new InlineConfirm(
		(message) =>
			this.workspacePanel?.webview.postMessage(message) ??
			Promise.resolve(false),
	);
	private openingWorkspace?: Promise<void>;
	private workspaceReady = false;
	/** Orchestration the Board should open once its webview is listening:
	 * a folder id, null for the orchestration list, undefined for none. */
	private pendingBoardOrchestrationId?: string | null;
	private closedSessions: string[] = [];
	private readonly hiddenDeletionIds = new Set<string>();
	private pendingDeletion?: {
		sessionId?: string;
		ids: string[];
		title: string;
		includeChildren: boolean;
		wasOpen: boolean;
		timer: ReturnType<typeof setTimeout>;
		/** For a chat of another repository, whose row the window that lists it
		 * hides: told when the delete is undone or finally done (or failed). */
		hooks?: { restored?: () => void; committed?: () => void };
	};
	private sessionsCache: Session[] = [];
	/** Every saved chat's parent, from the lightweight list. The full list
	 * holds only the newest chats, so an older fork or orchestration step
	 * otherwise lost its parent and showed as a chat of its own. */
	private sessionParents = new Map<string, string>();
	/** What each grid tile's composer has attached, by chat: files, pasted text
	 * and images, in the same collectors the chat composer uses. A reply from the
	 * tile sends them with the prompt and empties them. */
	private readonly tileAttachments = new Map<string, TileCollectors>();
	/** Business view: chats that live in other repositories' stores. */
	private foreignChats: ForeignChat[] = [];
	private businessFoldersWatcher?: vscode.FileSystemWatcher;
	private foreignHost?: ForeignChatHost;
	private foreignRefresh?: Promise<void>;
	private foreignTimer?: ReturnType<typeof setInterval>;
	/** The central app's cities around this list: this window's and the rest. */
	private cityGroups:
		| { here?: CityChoice; others: Array<Omit<CityChats, "chats">> }
		| undefined;
	private cityWatch?: { dispose(): void };
	private reconcileTimer?: ReturnType<typeof setInterval>;
	private reconciling = false;
	private readonly finishedRuns = new FinishedRuns();
	private readonly idleStreaks = new IdleStreaks();
	/** Whether the daemon's session list has loaded at least once: until it
	 * has, Grid snapshots are incomplete and the Grid must not settle (prune)
	 * its restored layout against them. */
	private sessionsLoaded = false;
	/** Per-workspace key of the Grid layout in the workspace's extension state. */
	private readonly gridLayoutKey: string;
	private sessionsCacheSignature = "";
	private workspaceSubagents: WorkspaceSubagent[] = [];
	private readonly agentStates = new Map<string, AgentWorkspaceState>();
	/** +/− a chat sharing the main checkout produced, from its edit previews. */
	private readonly editLedger = new EditPreviewLedger();
	/** `git diff --numstat` totals for chats in their own worktree. */
	/** The files each orchestration step changed, to spot two editing one file. */
	private readonly stepFiles = new StepChangedFiles(() =>
		this.pushOrchestrationViews(undefined),
	);
	/** Repaints open orchestration tabs once a minute, so a step that went
	 * quiet shows as stalled without waiting for an event that may never come. */
	private orchestrationClock?: ReturnType<typeof setInterval>;
	private readonly worktreeChanges = new WorktreeChangeStats(() =>
		this.changesArrived(),
	);
	private changesRefreshTimer?: ReturnType<typeof setTimeout>;
	private readonly status: vscode.StatusBarItem;
	// The active chat's branch. Hidden unless a chat panel is active and has a
	// work location. One manager exists per mounted repo, so the shared
	// `hitchquill.chat.worktreeMenu` command routes to `branchOwner`.
	private static branchOwner?: MultiChatManager;
	private readonly branchItem: vscode.StatusBarItem;
	private readonly workLocations = new Map<string, WorkLocation | null>();
	private readonly workLocationSubscription: vscode.Disposable;
	private readonly branchGate = new VersionGate();
	private branchTimer?: ReturnType<typeof setInterval>;
	private branchTarget?: {
		sessionId: string;
		controller: ChatView;
		location: WorkLocation;
	};
	private branchStatus: Partial<BranchStatus> | undefined;
	private readonly branchLoading = new Set<string>();
	private readonly draftStore: DraftChatStore;
	private readonly sharedSessionsWatcher?: vscode.FileSystemWatcher;
	private readonly chatFoldersWatcher?: vscode.FileSystemWatcher;
	private readonly stopEditionWatch: () => void;
	private workspaceInOwnWindow = false;
	private sharedSessionsRefreshTimer?: ReturnType<typeof setTimeout>;
	private connection: DaemonStatus;
	private connectionDetail?: string;
	private shuttingDown = false;

	private get extensionUri(): vscode.Uri {
		return this.extensionContext.extensionUri;
	}

	constructor(
		private readonly extensionContext: vscode.ExtensionContext,
		private readonly daemon: DaemonClient,
		private readonly tasks: TaskTree,
		private readonly diffs: DiffManager,
		private readonly sessions: SessionTree,
		private readonly output?: vscode.OutputChannel,
		// Explicit repo root for draft scoping. Defaults to the first
		// workspace folder, same as before -- but a window with more than one
		// folder mounted (the Agents window's RepoWorkspaceRegistry
		// constructs one MultiChatManager per mounted repo) must pin each
		// instance to its own repo, or every secondary repo's drafts get
		// filtered/miscategorized against workspaceFolders[0] instead of the
		// repo they actually belong to.
		workspaceRootOverride?: string,
	) {
		this.draftStore = new DraftChatStore(
			appSecrets(extensionContext),
			workspaceRootOverride ??
				vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
			draftChatsFile(extensionContext),
		);
		this.gridLayoutKey = gridLayoutKey(
			workspaceRootOverride ??
				vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
		);
		const workspaceRoot =
			workspaceRootOverride ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		// The sidebar swaps its menu for a plain Menu button in the business view.
		if (isBusiness()) seedBusinessFolders(workspaceRoot);
		const stopEdition = onEditionChanged(() => {
			if (isBusiness()) seedBusinessFolders(this.sessions.repoRoot);
			void this.refreshForeignChats();
			void this.refreshLauncher();
		});
		// The app shell turns on after the view switch writes its settings.
		const shellWatch = vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("workbench.hitchquill.shell"))
				void this.refreshLauncher();
		});
		this.stopEditionWatch = () => {
			stopEdition();
			shellWatch.dispose();
		};
		this.foreignTimer = setInterval(() => {
			if (this.listsOtherChats() && this.launcher?.visible)
				void this.refreshForeignChats();
		}, 30_000);
		// A chat that says "running" has to be running: ask the daemon about any
		// that has gone quiet, whether or not the connection ever flickered.
		this.reconcileTimer = setInterval(
			() => void this.reconcileRunning(),
			10_000,
		);
		this.reconcileTimer.unref?.();
		const foldersChanged = () => {
			// Open chats show their folder in the header breadcrumb.
			for (const controller of this.panels.values())
				controller.refreshMetadata();
			void this.refreshLauncher();
		};
		if (workspaceRoot) {
			this.chatFoldersWatcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(
					workspaceRoot,
					".hitchquill/chat-folders.json",
				),
			);
			this.chatFoldersWatcher.onDidCreate(foldersChanged);
			this.chatFoldersWatcher.onDidChange(foldersChanged);
			this.chatFoldersWatcher.onDidDelete(foldersChanged);
			this.sharedSessionsWatcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(workspaceRoot, ".hitchquill/sessions.json"),
			);
			const refreshSharedSessions = () => {
				if (this.sharedSessionsRefreshTimer)
					clearTimeout(this.sharedSessionsRefreshTimer);
				this.sharedSessionsRefreshTimer = setTimeout(
					() => void this.refreshExternalSessions(),
					250,
				);
			};
			this.sharedSessionsWatcher.onDidCreate(refreshSharedSessions);
			this.sharedSessionsWatcher.onDidChange(refreshSharedSessions);
			this.sharedSessionsWatcher.onDidDelete(refreshSharedSessions);
		}
		// The business view keeps its folders in the user's own store.
		this.businessFoldersWatcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(
				businessFolderRoot(),
				".hitchquill/chat-folders.json",
			),
		);
		this.businessFoldersWatcher.onDidCreate(foldersChanged);
		this.businessFoldersWatcher.onDidChange(foldersChanged);
		this.businessFoldersWatcher.onDidDelete(foldersChanged);
		this.connection = daemon.running ? "connected" : "disconnected";
		// Status bar, left: "2 need you" in amber, "3 running"; right: the
		// provider. Every item opens the grid.
		this.needStatus = vscode.window.createStatusBarItem(
			"hitchquill.needsYou",
			vscode.StatusBarAlignment.Left,
			93,
		);
		this.needStatus.name = "HitchQuill: chats that need you";
		this.needStatus.command = "hitchquill.openAgentsWorkspace";
		this.needStatus.color = new vscode.ThemeColor(
			"hitchquill.statusBar.needsYouForeground",
		);
		this.status = vscode.window.createStatusBarItem(
			"hitchquill.running",
			vscode.StatusBarAlignment.Left,
			92,
		);
		this.status.name = "HitchQuill: running chats";
		this.status.command = "hitchquill.openAgentsWorkspace";
		if (!workspaceRootOverride) {
			this.providerStatus = vscode.window.createStatusBarItem(
				"hitchquill.provider",
				vscode.StatusBarAlignment.Right,
				91,
			);
			this.providerStatus.name = statusName("provider");
			this.providerStatus.command = "hitchquill.providerMenu";
			this.refreshProviderStatus();
			this.configurationListener = vscode.workspace.onDidChangeConfiguration(
				(event) => {
					if (event.affectsConfiguration("hitchquill.provider"))
						this.refreshProviderStatus();
				},
			);
		}
		this.refreshStatus();
		this.branchItem = vscode.window.createStatusBarItem(
			vscode.StatusBarAlignment.Left,
			91,
		);
		this.branchItem.name = statusName("chat branch");
		this.branchItem.command = "hitchquill.chat.worktreeMenu";
		this.workLocationSubscription = daemon.onWorkLocationChanged(
			(sessionId, location) => this.onWorkLocationChanged(sessionId, location),
		);
	}

	/** Entry point for the `hitchquill.chat.worktreeMenu` command. */
	static async showWorktreeMenu(): Promise<void> {
		const owner = MultiChatManager.branchOwner;
		if (!owner) {
			void vscode.window.showInformationMessage(
				"Open a HitchQuill chat that has a branch to use the worktree menu.",
			);
			return;
		}
		await owner.worktreeMenu();
	}

	private refreshProviderStatus(): void {
		if (!this.providerStatus) return;
		this.providerStatus.text = `${providerName(configuredProfile())} · Local mode`;
		this.providerStatus.tooltip =
			"Agents run on this machine. Choose a provider or Local Mode settings.";
		this.providerStatus.show();
	}

	/** The status bar's provider item: provider setup and Local Mode, the two
	 * links the Chats sidebar footer used to carry. */
	async showProviderMenu(): Promise<void> {
		const choice = await showQuickPick(
			[
				{ label: "Set Up Provider…", command: "hitchquill.setupProvider" },
				{
					label: "Provider Health and Capabilities",
					command: "hitchquill.providerHealth",
				},
				{ label: "Enable Local Mode", command: "hitchquill.enableLocalMode" },
				{
					label: "Configure Local Model Provider…",
					command: "hitchquill.configureLocalProvider",
				},
				{ label: "Settings & Privacy", command: "hitchquill.openSettings" },
			],
			{ title: `Provider: ${providerName(configuredProfile())}` },
		);
		if (choice) await vscode.commands.executeCommand(choice.command);
	}

	private static readonly pinnedKey = "hitchquill.pinnedChats";

	/** Chats pinned to the top of the sidebar, newest pin first. */
	/** Where this window files chats into folders: the user's own store in the
	 * business view (so folders are global and hold chats from any repository),
	 * the repository's in the developer view. */
	private folderRoot(): string | undefined {
		return chatFolderRoot(isBusiness(), this.sessions.repoRoot);
	}

	/** The chat folders and which chat is in which, for Headquarters' offices. */
	chatFolderLayout(): {
		folders: Array<{
			id: string;
			name: string;
			parentId?: string;
			kind?: "orchestration";
		}>;
		membership: Record<string, string>;
	} {
		const root = this.folderRoot();
		if (!root) return { folders: [], membership: {} };
		const layout = readChatFolders(root);
		return {
			folders: layout.folders.map((folder) => ({
				id: folder.id,
				name: folder.name,
				...(folder.parentId ? { parentId: folder.parentId } : {}),
				...(folder.kind ? { kind: folder.kind } : {}),
			})),
			membership: layout.membership,
		};
	}

	/** Lets the business view reach other repositories' chats. */
	setForeignChatHost(host: ForeignChatHost): void {
		this.foreignHost = host;
		void this.refreshForeignChats();
	}

	/** The one central app lists every city's chats, as the business view
	 * lists every repository's. */
	private listsOtherChats(): boolean {
		return isBusiness() || (shellOn() && cityLink() !== undefined);
	}

	/** Central (developer) app: other chats are grouped by city, not filed. */
	private byCity(): boolean {
		return !isBusiness() && shellOn() && cityLink() !== undefined;
	}

	private foreignChat(id: string): ForeignChat | undefined {
		return this.listsOtherChats()
			? this.foreignChats.find((chat) => chat.id === id)
			: undefined;
	}

	/** Reads every other repository's chat list (business view only). Repeated
	 * calls share one pass; a repository that fails to answer is skipped. */
	private refreshForeignChats(): Promise<void> {
		if (this.foreignRefresh) return this.foreignRefresh;
		const host = this.foreignHost;
		if (this.byCity()) return this.refreshCityChats();
		if (this.cityGroups) {
			this.cityGroups = undefined;
			void this.refreshLauncher();
		}
		if (!host || !isBusiness()) {
			if (this.foreignChats.length) {
				this.foreignChats = [];
				void this.refreshLauncher();
			}
			return Promise.resolve();
		}
		this.foreignRefresh = (async () => {
			try {
				// With no folder open the window's own daemon works in the home folder.
				const roots = otherChatRoots(
					await host.roots(),
					this.sessions.repoRoot ?? homedir(),
				);
				const perRoot = new Map<string, readonly ChatSummary[] | undefined>();
				const queue = [...roots];
				// A few repositories at a time: each may need its daemon started.
				await Promise.all(
					Array.from({ length: Math.min(3, queue.length) }, async () => {
						for (let root = queue.shift(); root; root = queue.shift())
							perRoot.set(root, await host.list(root).catch(() => undefined));
					}),
				);
				const known = new Set(this.sessionsCache.map((session) => session.id));
				const next = mergeForeignChats(known, perRoot);
				const signature = (list: ForeignChat[]) =>
					JSON.stringify(
						list.map((chat) => [
							chat.id,
							chat.root,
							chat.title,
							chat.updatedAt,
							chat.isRunning,
						]),
					);
				const changed = signature(next) !== signature(this.foreignChats);
				this.foreignChats = next;
				if (changed) void this.refreshLauncher();
			} catch (error) {
				this.output?.appendLine(
					`[chats] other repositories' chats skipped: ${String(error)}`,
				);
			} finally {
				this.foreignRefresh = undefined;
			}
		})();
		return this.foreignRefresh;
	}

	/**
	 * The central app's other cities and their chats, read without starting
	 * any daemon (a city's saved chats when its HitchQuill is not running).
	 */
	private refreshCityChats(): Promise<void> {
		const link = cityLink();
		if (!link) return Promise.resolve();
		this.cityWatch ??= link.onChange(() => void this.refreshForeignChats());
		this.foreignRefresh = (async () => {
			try {
				const here = await link.cityOf(this.sessions.repoRoot ?? homedir());
				const groups = await link.chats(here?.key);
				const known = new Set(this.sessionsCache.map((session) => session.id));
				const next: ForeignChat[] = [];
				for (const group of groups)
					for (const row of group.chats) {
						if (known.has(row.sessionId)) continue;
						const at = new Date(row.activityAt || 0).toISOString();
						next.push({
							id: row.sessionId,
							title: row.title,
							createdAt: at,
							updatedAt: at,
							isRunning: row.running,
							root: row.root,
							city: group.key,
							waiting: row.waiting,
							...(row.folderId ? { cityFolderId: row.folderId } : {}),
						});
					}
				const others = groups.map(({ chats: _chats, ...meta }) => meta);
				const signature = JSON.stringify([here, others, next]);
				const changed =
					signature !==
					JSON.stringify([
						this.cityGroups?.here,
						this.cityGroups?.others,
						this.foreignChats,
					]);
				this.cityGroups = { here, others };
				this.foreignChats = next;
				if (changed) void this.refreshLauncher();
			} catch (error) {
				this.output?.appendLine(
					`[chats] other cities' chats skipped: ${String(error)}`,
				);
			} finally {
				this.foreignRefresh = undefined;
			}
		})();
		return this.foreignRefresh;
	}

	/** Starts a chat in this window's city, with text typed elsewhere. */
	async newChatWith(text: string): Promise<void> {
		await this.openChat(undefined, text ? { composer: text } : {});
	}

	/** Runs `action` on the manager that owns a chat from another repository. */
	private async withForeignManager(
		chat: ForeignChat,
		action: (manager: MultiChatManager) => Promise<void>,
		what = "open",
	): Promise<boolean> {
		try {
			const manager = await this.foreignHost?.manager(chat.root);
			if (!manager) {
				void vscode.window.showWarningMessage(
					"Could not reach that chat's workspace. Try again in a moment.",
				);
				return false;
			}
			await action(manager);
		} catch (error) {
			// Never fail silently: the chat just would not open.
			this.output?.appendLine(`[chats] ${chat.root}: ${String(error)}`);
			void vscode.window.showWarningMessage(
				`Could not ${what} that chat: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
		await this.refreshForeignChats();
		return true;
	}

	/** Deleting a chat of another repository: its row goes at once (the owning
	 * manager only deletes after its 30 second Undo window), comes back if the
	 * delete is undone or fails, and is dropped for good once it is done. */
	private async deleteForeignChat(chat: ForeignChat): Promise<void> {
		this.hiddenDeletionIds.add(chat.id);
		this.foreignChats = this.foreignChats.filter((item) => item.id !== chat.id);
		void this.refreshLauncher();
		const release = () => {
			this.hiddenDeletionIds.delete(chat.id);
			void this.refreshForeignChats().then(() => this.refreshLauncher());
		};
		const started = await this.withForeignManager(
			chat,
			(manager) =>
				manager.deleteChat(chat.id, false, {
					restored: release,
					committed: release,
				}),
			"delete",
		);
		if (!started) release();
	}

	private pinnedChats(): string[] {
		const saved = this.extensionContext.workspaceState.get<unknown>(
			MultiChatManager.pinnedKey,
		);
		return Array.isArray(saved)
			? saved.filter((id): id is string => typeof id === "string")
			: [];
	}

	private async setChatPinned(id: string, pinned: boolean): Promise<void> {
		const rest = this.pinnedChats().filter((item) => item !== id);
		await this.extensionContext.workspaceState.update(
			MultiChatManager.pinnedKey,
			pinned ? [id, ...rest] : rest,
		);
		await this.refreshLauncher();
	}

	/** A native right-click menu item was chosen: the sidebar knows its rows,
	 * so it runs the action for the row the menu was opened on. */
	/**
	 * Right-click a chat > Show Summary: the rolling summary HitchQuill keeps of
	 * it, which is what the agent reads when asked about past work. Uses the
	 * daemon's copy, then this window's own, so it works for older chats too.
	 */
	async showChatSummary(context: unknown): Promise<void> {
		const row =
			context && typeof context === "object"
				? (context as Record<string, unknown>)
				: {};
		const chatId = typeof row.chatId === "string" ? row.chatId : undefined;
		if (!chatId) return;
		const draft = (await this.draftStore.list()).find(
			(item) => item.id === chatId || item.sessionId === chatId,
		);
		const sessionId = draft?.sessionId ?? chatId;
		const saved = this.daemon.running
			? await this.daemon.getSession(sessionId).catch(() => undefined)
			: undefined;
		const title =
			saved?.title || draft?.title || this.titleOfSession(sessionId) || "Chat";
		const text =
			saved?.chatSummary?.text?.trim() ||
			draft?.summary?.trim() ||
			saved?.historySummary?.text?.trim();
		const content = text
			? `# ${title}\n\n${text}\n`
			: `# ${title}\n\nThere is no summary of this chat yet. HitchQuill writes one after the chat's next reply.\n`;
		// Read-only: an untitled document asked "save your changes?" on close.
		await summaryDocuments.show(this.extensionContext, title, content);
	}

	private titleOfSession(sessionId: string): string | undefined {
		return this.sessionsCache.find((session) => session.id === sessionId)
			?.title;
	}

	async launcherMenuAction(action: string, context: unknown): Promise<void> {
		const row =
			context && typeof context === "object"
				? (context as Record<string, unknown>)
				: {};
		await this.launcher?.webview.postMessage({
			type: "menuAction",
			action,
			chatId: typeof row.chatId === "string" ? row.chatId : undefined,
			folderId: typeof row.folderId === "string" ? row.folderId : undefined,
		});
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.launcher = view;
		trackView(view, "launcher");
		const mediaRoot = vscode.Uri.joinPath(this.extensionUri, "media");
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [mediaRoot],
		};
		view.webview.html = this.launcherHtml(view.webview);
		view.webview.onDidReceiveMessage((message) => {
			void this.receiveLauncherMessage(message);
		});
		void vscode.commands.executeCommand(
			"setContext",
			"hitchquill.agentPane.visible",
			view.visible,
		);
		view.onDidChangeVisibility(() => {
			if (!view.visible) this.launcherFocused = false;
			void vscode.commands.executeCommand(
				"setContext",
				"hitchquill.agentPane.visible",
				view.visible,
			);
			if (view.visible) void this.refreshLauncher();
		});
		this.refreshStatus();
		void this.refreshLauncher();
	}

	async deserializeWebviewPanel(
		panel: vscode.WebviewPanel,
		state:
			| { draftId?: string; sessionId?: string; repoRoot?: string }
			| undefined,
	): Promise<void> {
		// A chat of another repository (business view) belongs to that
		// repository's manager and daemon: restoring it here would look the chat up
		// in the wrong store and leave an empty draft behind.
		if (
			panel.viewType === MultiChatManager.panelType &&
			state?.repoRoot &&
			state.repoRoot !== this.daemon.workspaceRoot &&
			this.foreignHost
		) {
			const owner = await this.foreignHost
				.manager(state.repoRoot)
				.catch(() => undefined);
			if (owner && owner !== this) {
				await owner.deserializeWebviewPanel(panel, state);
				return;
			}
		}
		if (panel.viewType === MultiChatManager.navigatorType) {
			// The full-tab Chat Navigator is retired; the Chats sidebar is the
			// navigator. Close a tab restored from an older session.
			panel.dispose();
			return;
		}
		if (panel.viewType === MultiChatManager.workspaceType) {
			this.output?.appendLine(
				"[workspace] deserializeWebviewPanel: binding restored workspace panel",
			);
			this.bindWorkspace(panel);
			// The Grid lives in its own window. A Grid restored there stays put;
			// one restored as a main-window tab (an older session) moves out.
			void showInWindow(
				gridWindow(MultiChatManager.workspaceType, vscode.workspace.name),
				panel,
				() => panel,
				{ preserveFocus: true, log: (line) => this.output?.appendLine(line) },
			).then(({ windowed }) => {
				this.workspaceInOwnWindow = windowed;
			});
			// A restored panel can show as the active tab while its webview
			// still isn't actually "live" for postMessage — observed directly:
			// the very first postMessage call after binding just hangs
			// (neither resolves nor rejects) until some unrelated UI
			// interaction happens, at which point it and every other pending
			// call from that stretch suddenly resolve together. Explicitly
			// revealing the panel nudges the editor to actually paint/attach it
			// before we try to talk to it.
			panel.reveal(panel.viewColumn, true);
			// Same race as the chat-panel case below: Reload Window disposes
			// and re-serializes panels concurrently with extension activation,
			// so the daemon is usually still starting up here. refreshWorkspace
			// gates its session/subagent fetch on the synchronous `running`
			// flag, so without this it silently renders an empty workspace
			// that never gets a second chance to refresh — only closing and
			// reopening the tab (which re-enters much later, once the daemon
			// is already up) worked around it.
			await this.daemon.start().catch((error) => {
				this.output?.appendLine(
					`[workspace] daemon.start() failed during restore: ${String(error)}`,
				);
			});
			this.output?.appendLine(
				`[workspace] daemon.running after start(): ${this.daemon.running}`,
			);
			await this.refreshWorkspace();
			this.output?.appendLine("[workspace] refreshWorkspace() completed");
			return;
		}
		const id = state?.draftId ?? state?.sessionId ?? randomUUID();
		const draft = await this.draftStore.ensure(id, {
			model: configuredModel(),
			profile: configuredProfile(),
			sessionId: state?.sessionId,
			viewColumn: panel.viewColumn,
		});
		const restoredSessionId = draft.sessionId ?? state?.sessionId;
		// The editor restores serialized webview tabs asynchronously. The fallback
		// restoreDraftPanels() can race that callback, and older versions also
		// persisted more than one draft for a single session. Keep exactly one
		// panel per chat regardless of which restore path wins the race.
		const duplicate = [...this.panels].find(
			([, controller]) =>
				controller.draftId === draft.id ||
				(restoredSessionId && controller.boundSessionId === restoredSessionId),
		);
		if (duplicate) {
			if (duplicate[1].draftId !== draft.id)
				await this.draftStore.update(draft.id, { open: false });
			panel.dispose();
			return;
		}
		const controller = this.createController(draft);
		this.bind(panel, controller);
		if (restoredSessionId) {
			// Reload Window disposes and re-serializes panels concurrently with
			// extension activation, so the daemon often hasn't finished starting
			// yet — gating on the synchronous `running` flag here silently
			// skipped restoring history on every reload. `start()` is idempotent
			// and resolves immediately if already running.
			await this.daemon.start().catch(() => undefined);
			// A restored panel is not a direct "open this chat" gesture --
			// don't let loading finishing reveal/foreground a tab the user
			// hasn't asked to look at yet.
			await controller
				.openSession(restoredSessionId, { reveal: false })
				.catch((error) => controller.showOpenFailure(restoredSessionId, error));
		}
	}

	async focus(): Promise<void> {
		await this.openNavigator();
	}

	/** Refreshes daemon-backed chat navigation after another HitchQuill window
	 * writes the shared session store. */
	async refreshExternalSessions(): Promise<void> {
		await this.daemon.start().catch(() => undefined);
		if (!(await this.refreshSessionsCache())) return;
		await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
	}

	async toggleAgentPane(): Promise<void> {
		if (this.launcher?.visible && this.launcherFocused) {
			await vscode.commands.executeCommand("workbench.action.closeSidebar");
			this.launcherFocused = false;
			return;
		}
		await vscode.commands.executeCommand("workbench.view.extension.hitchquill");
		await vscode.commands.executeCommand(`${MultiChatManager.viewType}.focus`);
		await this.launcher?.webview.postMessage({ type: "focus" });
	}

	async attachResources(): Promise<number> {
		const current = this.current() ?? (await this.openChat());
		return current.attachResources();
	}

	async newChat(options: OpenOptions = {}): Promise<void> {
		await this.openChat(undefined, options);
	}

	private async openOrchestrationOnGrid(folderId: string): Promise<void> {
		await this.openNavigatorBoard(folderId);
	}

	/** Stops an orchestration: every run ends and each step's work is saved as a
	 * commit on its own branch. The orchestration page asks for the confirmation
	 * in place, on the Stop button, before it sends this. */
	private async stopOrchestration(folderId: string): Promise<void> {
		const root = this.folderRoot();
		const folder = root
			? readChatFolders(root).folders.find((item) => item.id === folderId)
			: undefined;
		const parentId = folder?.parentSessionId;
		if (!parentId) return;
		try {
			await this.daemon.start();
			const result = await this.daemon.orchestrationStop(parentId);
			const saved = result.committed.filter((item) => item.committed).length;
			void vscode.window.showInformationMessage(
				saved
					? `Orchestration stopped. Saved the work of ${saved} step${saved === 1 ? "" : "s"} as commits.`
					: "Orchestration stopped.",
			);
		} catch (error) {
			void vscode.window.showErrorMessage(
				`Could not stop the orchestration: ${String(error)}`,
			);
			this.pushOrchestrationViews(undefined);
		}
		await this.refreshWorkspace().catch(() => undefined);
	}

	/** Models a parent or child can run on (chat, streaming and tools). */
	private async orchestrationModels(): Promise<ListedModel[]> {
		try {
			await this.daemon.start();
			return (await this.daemon.listModels()).filter(
				(model) =>
					model.supportsTools !== false &&
					model.supportsStreaming !== false &&
					!model.state?.match(
						/not.?ready|offline|failed|stopped|deleted|unavailable/i,
					),
			);
		} catch {
			return [];
		}
	}

	/** "Finish the rest" or "Accept as done" on a step that stopped partial or
	 * blocked. */
	private async orchestrationStepAction(
		folderId: string | undefined,
		childId: string,
		action: OrchestrationStepAction,
	): Promise<void> {
		const root = this.folderRoot();
		const parentId =
			(folderId && root
				? readChatFolders(root).folders.find((item) => item.id === folderId)
						?.parentSessionId
				: undefined) ??
			this.sessionsCache.find((session) => session.id === childId)
				?.parentSessionId;
		if (!parentId) return;
		let model: string | undefined;
		if (action === "retry") {
			const current = this.sessionsCache.find(
				(session) => session.id === childId,
			)?.activeModel;
			const picked = await showQuickPick(
				(await this.orchestrationModels()).map((item) => ({
					label: item.displayName || item.id,
					description: item.id === current ? "its model now" : undefined,
					id: item.id,
				})),
				{
					title: "Try the step again on",
					placeHolder:
						"A fresh attempt in the same worktree, with the same brief",
				},
			);
			if (!picked) return;
			model = picked.id;
		}
		try {
			await this.daemon.start();
			await this.daemon.orchestrationStep({
				sessionId: parentId,
				chatId: childId,
				action,
				...(model ? { model } : {}),
			});
		} catch (error) {
			void vscode.window.showErrorMessage(
				`Could not ${STEP_ACTION_WORDS[action]}: ${String(error)}`,
			);
		}
		await this.refreshSessionsCache().catch(() => undefined);
		void this.refreshLauncher();
	}

	/** A new chat, its prompt written, to carry on what a step left undone. */
	private async followUpOnStep(
		folderId: string,
		childId: string,
	): Promise<void> {
		const data = this.orchestrationFor(folderId);
		const child = data?.children.find((item) => item.id === childId) as
			| {
					title?: string;
					result?: { detail?: string; accepted?: { detail?: string } };
					worktreePath?: unknown;
			  }
			| undefined;
		if (!data || !child) return;
		const left = child.result?.accepted?.detail || child.result?.detail;
		const composer = [
			`Follow up on the step "${child.title}" of the orchestration "${data.title}".`,
			left ? `It stopped with this left to do: ${left}` : undefined,
			typeof child.worktreePath === "string"
				? `Its work is in ${child.worktreePath}.`
				: undefined,
			"Finish what remains, check it, and say what you changed.",
		]
			.filter(Boolean)
			.join("\n\n");
		const draft = await this.draftStore.create({
			model: configuredModel(),
			profile: configuredProfile(),
			permissionMode: defaultNewChatPermissionMode(),
			composer,
		});
		await this.openDraft(draft, { column: vscode.ViewColumn.Active });
	}

	/** Keeps this orchestration's plan to start another one like it. */
	private async saveOrchestrationTemplate(folderId: string): Promise<void> {
		const data = this.orchestrationFor(folderId);
		if (!data) return;
		const name = await showInputBox({
			title: "Save the plan as a template",
			value: data.title,
			prompt:
				"Start another orchestration from it with HitchQuill: New Orchestration from Template.",
		});
		if (!name?.trim()) return;
		const template = templateFrom({
			name,
			objective: data.objective,
			plannedSteps: data.plannedSteps as
				| Array<{ title: string; after?: string[] }>
				| undefined,
			children: data.children as Array<{
				title: string;
				after?: Array<{ title: string }>;
			}>,
		});
		const store = this.extensionContext.globalState;
		await store.update(
			TEMPLATES_KEY,
			withTemplate(store.get<OrchestrationTemplate[]>(TEMPLATES_KEY), template),
		);
		void vscode.window.showInformationMessage(`Saved "${template.name}".`);
	}

	/** The saved plans, picked from a list; the one picked, or nothing. */
	async pickOrchestrationTemplate(): Promise<
		{ objective: string; stages: OrchestrationTemplate["stages"] } | undefined
	> {
		const list =
			this.extensionContext.globalState.get<OrchestrationTemplate[]>(
				TEMPLATES_KEY,
			) ?? [];
		if (!list.length) {
			void vscode.window.showInformationMessage(
				"No saved plans yet. Save one from a finished orchestration's summary.",
			);
			return undefined;
		}
		const picked = await showQuickPick(
			list.map((item) => ({
				label: item.name,
				description: `${item.stages.length} step${item.stages.length === 1 ? "" : "s"}`,
				detail: item.stages.map((stage) => stage.title).join(" · "),
				item,
			})),
			{ title: "New orchestration from a saved plan" },
		);
		return picked
			? { objective: picked.item.objective, stages: picked.item.stages }
			: undefined;
	}

	/** The view's "tell the orchestrator" box: the parent relays it to the
	 * child with ChatTask, so it runs in the child's own worktree. */
	private async tellOrchestrationParent(
		folderId: string,
		childId: string,
		text: string,
	): Promise<void> {
		const root = this.folderRoot();
		const folder = root
			? readChatFolders(root).folders.find((item) => item.id === folderId)
			: undefined;
		const parentId = folder?.parentSessionId;
		const note = text.trim();
		if (!parentId || !note) return;
		const child = this.sessionsCache.find((session) => session.id === childId);
		const parent = this.sessionsCache.find(
			(session) => session.id === parentId,
		);
		// What the person told the orchestrator shows on the page at once, in the
		// step's steers and the orchestrator's card, not only in the parent chat.
		const told = this.toldOrchestrator.get(childId) ?? [];
		this.toldOrchestrator.set(childId, [
			...told.slice(-9),
			{ at: new Date().toISOString(), from: "you", text: note.slice(0, 400) },
		]);
		this.pushOrchestrationViews(undefined);
		try {
			await this.daemon.start();
			await this.daemon.prompt(
				parentId,
				`The user says about child chat "${child?.title ?? childId}" (chat_id ${childId}): ${note}\n\nRelay it to that child with ChatTask message, adjusted if it conflicts with what the child is doing.`,
				[],
				parent?.activeModel,
				"agent",
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"next_step",
			);
		} catch (error) {
			void vscode.window.showErrorMessage(
				`Could not reach the orchestrator: ${String(error)}`,
			);
		}
	}

	/** What the person told each orchestration step through the orchestrator,
	 * for the page's steers (this window; the parent chat keeps the message). */
	private readonly toldOrchestrator = new Map<
		string,
		Array<{ at: string; from: "you"; text: string }>
	>();

	private orchestrationViews?: OrchestrationViews;
	/** The orchestration whose tab Review last followed. */
	private activeOrchestration?: string;

	/** Answers the question a chat is waiting on, from the Grid or the
	 * orchestration tab. An answer for a question that is no longer the open one
	 * is refused. */
	private async answerPendingQuestion(
		sessionId: string,
		runId: string,
		requestId: string,
		answer: string,
	): Promise<void> {
		const pending = this.agentStates.get(sessionId)?.clarification;
		if (pending && (pending.runId !== runId || pending.requestId !== requestId))
			throw new Error("Stale or cross-session HitchQuill answer rejected");
		await this.daemon.answerClarificationWith({
			sessionId,
			runId,
			requestId,
			answer,
		});
	}

	/** What an orchestration's buttons do, on its own tab and on the app's
	 * Orchestrations page alike. */
	private orchestrationActions(): OrchestrationViewActions {
		return {
			openChat: (sessionId) => void this.openSession(sessionId),
			openOnGrid: (id) => void this.openOrchestrationOnGrid(id),
			stop: (id) => void this.stopOrchestration(id),
			tellParent: (folderId, sessionId, text) =>
				void this.tellOrchestrationParent(folderId, sessionId, text),
			stepAction: (folderId, sessionId, action) =>
				void this.orchestrationStepAction(folderId, sessionId, action),
			followUp: (folderId, sessionId) =>
				void this.followUpOnStep(folderId, sessionId),
			saveTemplate: (folderId) => void this.saveOrchestrationTemplate(folderId),
			answer: (sessionId, runId, requestId, answer) =>
				void this.answerPendingQuestion(
					sessionId,
					runId,
					requestId,
					answer,
				).catch((error) =>
					this.output?.appendLine(
						`[orchestration] answer not sent: ${String(error)}`,
					),
				),
			decide: (sessionId, runId, requestId, approved) =>
				void this.decideChatApproval(
					sessionId,
					runId,
					requestId,
					approved,
					approved ? "this-time" : "deny",
				)
					.then(() => this.refreshWorkspace())
					.catch((error) =>
						this.output?.appendLine(
							`[orchestration] approval not sent: ${String(error)}`,
						),
					),
			follow: (id) => {
				this.activeOrchestration = id;
				MultiChatManager.review?.follow(this.orchestrationReviewSource(id));
			},
			closed: (id) => {
				if (this.activeOrchestration === id)
					this.activeOrchestration = undefined;
				if (MultiChatManager.review?.followedKey === `orch:${id}`)
					this.followActiveChat();
			},
		};
	}

	/** A button on the Orchestrations page's map: the same as on the full tab. */
	orchestrationPageMessage(id: string, message: OrchestrationMessage): void {
		const root = this.folderRoot();
		const folders = root ? readChatFolders(root).folders : [];
		const data = this.orchestrationSummaries(folders).find(
			(item) => item.id === id,
		);
		if (!data) return;
		routeOrchestrationMessage(
			id,
			message,
			this.orchestrationActions(),
			data.parentSessionId,
		);
	}

	/** The orchestration tab: parent, children, their models and latest reports. */
	openOrchestrationView(folderId: string): void {
		const root = this.folderRoot();
		const folders = root ? readChatFolders(root).folders : [];
		this.startStepClock();
		this.orchestrationViews ??= new OrchestrationViews(
			this.extensionUri,
			this.orchestrationActions(),
		);
		const data = this.orchestrationSummaries(folders).find(
			(item) => item.id === folderId,
		);
		this.orchestrationViews.open(folderId, data as OrchestrationData);
	}

	private pushOrchestrationViews(
		folders?: ReturnType<typeof readChatFolders>["folders"],
	): void {
		// Callers with no folder list at hand (the cost lookup finishing) must not
		// repaint from an empty one: that tells every open orchestration tab it
		// "is no longer available".
		const root = this.folderRoot();
		const current = folders ?? (root ? readChatFolders(root).folders : []);
		const summaries = this.orchestrationSummaries(current);
		this.orchestrationViews?.update(summaries as OrchestrationData[]);
		this.orchestrationsChanged.fire();
		this.pinOrchestrations(summaries);
		// Review follows the open orchestration: its children may have changed.
		if (MultiChatManager.review?.followedKey?.startsWith("orch:"))
			this.orchestrationReviewChanged.fire();
	}

	/**
	 * Tells each chat which orchestrations it started and how they are going, so
	 * it can keep a status line above its box while they run (the card in the
	 * conversation scrolls away). Only what the page needs to name the state.
	 */
	private pinOrchestrations(
		summaries: ReturnType<MultiChatManager["orchestrationSummaries"]>,
	): void {
		const byOrigin = new Map<string, Array<Record<string, unknown>>>();
		for (const item of summaries) {
			if (!item.originSessionId) continue;
			const list = byOrigin.get(item.originSessionId) ?? [];
			list.push({
				folderId: item.id,
				title: item.title,
				parentStatus: item.parentStatus,
				// How it ended, when it was stopped: without this one the person
				// stopped read as "Stopped early" from its cancelled steps.
				stopped: item.stopped,
				costUsd: item.cost?.total.spentUsd,
				children: item.children.map((child) => ({
					id: child.id,
					status: child.status,
					held: child.held,
					blocked: child.blocked,
					result: child.result,
					needsAction: child.needsAction,
					dismissed: child.dismissed,
				})),
			});
			byOrigin.set(item.originSessionId, list);
		}
		for (const controller of this.panels.values())
			controller.setOrchestrationPin(
				byOrigin.get(controller.boundSessionId ?? "") ?? [],
			);
	}

	private readonly orchestrationReviewChanged = new vscode.EventEmitter<void>();
	/** The orchestrations changed (a step moved on, a cost came in): the app's
	 * Orchestrations page redraws. */
	private readonly orchestrationsChanged = new vscode.EventEmitter<void>();
	readonly onDidChangeOrchestrations = this.orchestrationsChanged.event;
	/** The Orchestrations page has asked for the list: keep it fresh. */
	private orchestrationPageWatching = false;
	/** Deliverable id to the chat that made it, per orchestration, for Review's actions. */
	private readonly orchestrationOwners = new Map<string, Map<string, string>>();

	private orchestrationFor(folderId: string) {
		const root = this.folderRoot();
		const folders = root ? readChatFolders(root).folders : [];
		return this.orchestrationSummaries(folders).find(
			(item) => item.id === folderId,
		);
	}

	/**
	 * What Review shows while an orchestration's tab is the active one: what its
	 * parent and children made (Made for you). No single chat is active, and the
	 * panel used to keep showing the last chat instead.
	 */
	private orchestrationReviewSource(folderId: string): ReviewSource {
		const sessionIds = () => {
			const data = this.orchestrationFor(folderId);
			return data
				? [
						...(data.parentSessionId ? [data.parentSessionId] : []),
						...data.children.map((child) => String(child.id)),
					]
				: [];
		};
		const controllerFor = (sessionId: string) => {
			const panel = this.panelFor(sessionId);
			return panel ? this.panels.get(panel) : undefined;
		};
		return {
			key: `orch:${folderId}`,
			onDidChange: (listener) => {
				const subscriptions = [
					this.orchestrationReviewChanged.event(listener),
					...sessionIds().flatMap((id) => {
						const controller = controllerFor(id);
						return controller?.onDidChangeReview
							? [controller.onDidChangeReview(listener)]
							: [];
					}),
				];
				return {
					dispose: () => {
						for (const subscription of subscriptions) subscription.dispose();
					},
				};
			},
			snapshot: () => {
				const data = this.orchestrationFor(folderId);
				if (!data) return undefined;
				const owners = new Map<string, string>();
				const made = new Map<string, Deliverable>();
				for (const sessionId of sessionIds()) {
					const items =
						controllerFor(sessionId)?.reviewSnapshot()?.deliverables ??
						listRecordedDeliverables(sessionId).filter(
							(item) =>
								!item.path ||
								(existsSync(item.path) &&
									!isNotMadeForPerson(item.path, item.action)),
						);
					for (const item of items)
						if (!made.has(item.id)) {
							made.set(item.id, item);
							owners.set(item.id, sessionId);
						}
				}
				this.orchestrationOwners.set(folderId, owners);
				const states = [
					data.parentStatus,
					...data.children.map((child) => String(child.status)),
				].map((status) => reviewState(status));
				const state = states.includes("waiting")
					? "waiting"
					: states.includes("running")
						? "running"
						: states.includes("failed")
							? "failed"
							: states.length > 0 && states.every((value) => value === "done")
								? "done"
								: "idle";
				return {
					key: `orch:${folderId}`,
					sessionId: data.parentSessionId,
					title: data.title,
					folder: "Orchestration",
					state,
					changes: { scope: "this chat", added: 0, deleted: 0, files: [] },
					...(data.parentSessionId
						? (() => {
								const mergeRequests = this.orchestrationMergeRequests(
									data.parentSessionId,
								);
								return mergeRequests.length ? { mergeRequests } : {};
							})()
						: {}),
					deliverables: [...made.values()].sort((a, b) => b.at - a.at),
				};
			},
			act: async (action) => {
				if (action.type === "focusChat") {
					this.orchestrationViews?.reveal(folderId);
					return;
				}
				if (action.type === "openChat") {
					const parent = this.orchestrationFor(folderId)?.parentSessionId;
					if (parent) await this.openSession(parent);
					return;
				}
				if (!("id" in action)) return;
				const owner = this.orchestrationOwners.get(folderId)?.get(action.id);
				if (!owner) return;
				// The chat that made it does the work, so every flow (publish,
				// open the hosted page, copy the link) is that chat's own.
				const controller =
					controllerFor(owner) ??
					(await this.openChat(owner, { preserveFocus: true }));
				await this.reviewAct(controller, action);
			},
		};
	}

	/** `fromGrid`: started from the Grid window, so the parent chat opens as
	 * a tab in the main window's active group instead of a second column. */
	async startOrchestration(
		options: { fromGrid?: boolean; prefill?: OrchestrationPrefill } = {},
	): Promise<false | OrchestrationStarted> {
		// No project is ever required. A repository gives each step a worktree of
		// its own; with none (a business window, or a developer who works from a
		// folder of many repositories such as their home folder) the steps get
		// folders of their own, or share the folder the window is in.
		const business = isBusiness();
		const root = this.sessions.repoRoot ?? homedir();
		const models = business ? [] : await this.orchestrationModels();
		const preferred = configuredModel();
		const parentDefault = models.some((model) => model.id === preferred)
			? preferred
			: (models[0]?.id ?? "");
		const modelOptions = models.map((model) => ({
			value: model.id,
			label: modelLabel(model),
		}));
		const context = new ContextCollector();
		const images = new ImageCollector();
		const form = await showForm({
			title: "New orchestration",
			attachments: this.orchestrationAttachments(context, images),
			prompt: business
				? "HitchQuill will split the work into steps and keep track of them."
				: "The parent splits this into child chats, watches them, and steers when they drift.",
			accept: "Start",
			fields: [
				{
					id: "objective",
					label: business ? "What do you want done?" : "Outcome to coordinate",
					hint: "Include what done looks like and anything the chats must not touch.",
					type: "textarea",
					rows: 8,
					value: options.prefill?.objective,
					placeholder: business
						? "e.g. Pull last quarter's campaign results into one summary, then draft the update email"
						: "e.g. Check every service still builds, then summarise what broke",
				},
				{
					id: "permissionMode",
					label: "Permissions",
					hint: "Applies to the parent and every child. Unrestricted never asks before running commands or editing files.",
					type: "select" as const,
					value: business ? "acceptEdits" : "review",
					options: [
						{ value: "review", label: "Review each action" },
						{ value: "acceptEdits", label: "Accept edits" },
						{ value: "sandbox", label: "Auto-review / sandbox" },
						{ value: "allowlist", label: "Allowlist" },
						{ value: "unrestricted", label: "Unrestricted" },
					],
				},
				{
					id: "attachments",
					label: "Attachments",
					hint: business
						? "Add files or images HitchQuill should use."
						: "Files, folders or images the parent and its children should use.",
					type: "attachments" as const,
					optional: true,
				},
				...(business
					? []
					: [
							{
								id: "budgetUsd",
								label: "Spend limit ($)",
								hint: "Optional. When the parent and its children together reach it, no new child starts and the parent wraps up; steps already running finish.",
								type: "text" as const,
								optional: true,
								placeholder: "No limit",
							},
						]),
				...(modelOptions.length
					? [
							{
								id: "parentModel",
								label: "Parent model",
								hint: "Plans the work, watches the children, and steers them.",
								type: "select" as const,
								value: parentDefault,
								options: modelOptions,
							},
							{
								id: "childMode",
								label: "Child models",
								hint: "Which model each child chat runs on.",
								type: "select" as const,
								value: "parent-picks",
								options: [
									{
										value: "parent-picks",
										label: "Parent picks per task (recommended)",
									},
									{ value: "same", label: "Same as the parent" },
									{ value: "fixed", label: "One model for all children" },
								],
							},
							{
								id: "childModel",
								label: "Model for every child",
								type: "select" as const,
								value: parentDefault,
								options: modelOptions,
								showWhen: { field: "childMode", equals: "fixed" },
							},
						]
					: []),
			],
			validate: (values) => {
				const errors: Record<string, string> = {};
				if (!values.objective?.trim())
					errors.objective = "Describe the work to be done.";
				const limit = spendLimitProblem(values.budgetUsd);
				if (limit) errors.budgetUsd = limit;
				return Object.keys(errors).length ? errors : undefined;
			},
		});
		const objective = form?.objective;
		const budgetUsd = parseSpendLimit(form?.budgetUsd);
		const pickedPermission = [
			"review",
			"acceptEdits",
			"sandbox",
			"allowlist",
			"unrestricted",
		].includes(form?.permissionMode ?? "")
			? (form?.permissionMode as NonNullable<DraftChatState["permissionMode"]>)
			: undefined;
		const permission = daemonPermissionMode(pickedPermission);
		const parentModel = form?.parentModel || configuredModel();
		// Business models are routed by the admin, so a business parent never
		// names one for a child.
		const childMode = business
			? "same"
			: form?.childMode === "same" || form?.childMode === "fixed"
				? form.childMode
				: "parent-picks";
		const childModels =
			childMode === "fixed" && form?.childModel
				? { mode: "fixed", model: form.childModel }
				: { mode: childMode };
		if (!objective?.trim()) {
			context.dispose();
			return false;
		}
		// A readable name now (the plan's own heading); a model writes a better
		// one a moment after it starts, as for any chat.
		const title = orchestrationFallbackTitle(objective);
		// Stages the plan gave a model: only when the parent picks, and only
		// models the provider lists.
		const stageModels =
			childMode === "parent-picks"
				? pinnedStageModels(
						options.prefill?.stages,
						models.map((model) => model.id),
					)
				: {};
		try {
			await this.daemon.start();
			// What the user attached goes to the parent like a chat prompt's
			// attachments; the children get what the parent passes on.
			const attached = await context.resolve(this.daemon, objective, {
				skipAutomaticSearch: true,
			});
			if (attached.failed.length > 0)
				void vscode.window.showWarningMessage(
					`Started without ${attached.failed.map((failure) => `${failure.label} (${failure.reason})`).join(", ")}.`,
				);
			const attachedNames = [
				...attached.items.map((item) => item.label),
				...images.attachments.map((image) => image.name || "image"),
			];
			const parent = await this.daemon.createSession({
				title,
				model: parentModel,
				mode: "agent",
				contextMetadata: {
					orchestrationParent: true,
					// The chat that offered the plan hears when this finishes.
					...(options.prefill?.originSessionId
						? {
								orchestrationOrigin: {
									sessionId: options.prefill.originSessionId,
								},
							}
						: {}),
					orchestrationChildModels: childModels,
					// The steps the plan named, so the tab can list the ones the
					// orchestrator has not created yet (the review and testing that
					// come last) from the start.
					...(options.prefill?.stages?.length
						? {
								orchestrationPlannedSteps: options.prefill.stages.map(
									(stage) => ({
										title: stage.title,
										...(stage.after?.length ? { after: stage.after } : {}),
									}),
								),
							}
						: {}),
					...(budgetUsd ? { orchestrationBudgetUsd: budgetUsd } : {}),
					...(Object.keys(stageModels).length
						? { orchestrationStageModels: stageModels }
						: {}),
					orchestrationPermissionMode: permission,
					// Where a business orchestration's steps work, side by side,
					// when there is no repository to give each a worktree.
					...(business
						? { orchestrationFolderRoot: businessFolderRoot() }
						: {}),
				},
			});
			// The parent's own chat tab shows the mode it was started in.
			await this.draftStore.ensure(parent.id, {
				model: parentModel,
				profile: configuredProfile(),
				sessionId: parent.id,
			});
			await this.draftStore.update(parent.id, {
				permissionMode: pickedPermission,
			});
			// Filed with every other chat: in the store this window uses (the
			// person's own for business, the repository's for a developer).
			const folder = createOrchestrationFolder(
				this.folderRoot() ?? root,
				title,
				objective.trim(),
				parent.id,
			);
			this.sessions.refreshFolders();
			if (options.fromGrid)
				await this.openSession(parent.id, { column: vscode.ViewColumn.Active });
			else await this.openFromView(parent.id);
			await this.daemon.prompt(
				parent.id,
				`You are the orchestrator for this work. Goal: ${objective.trim()}\n\n${SPLIT_GUIDANCE}${stagesGuidance(options.prefill?.stages, childModels.mode === "parent-picks" ? models.map((model) => model.id) : undefined)} Use ChatTask to create each child with a precise objective, expected output, and validation. Each child gets its own isolated worktree; where there is no git repository it gets a folder of its own, or shares this folder with the other steps, and then you give each step its own repositories or sub-folders, never the same files as a step running at the same time, and put steps that touch the same files in order with the after option. ${EXTRA_WORK_GUIDANCE}${business ? "" : TOOLCHAIN_GUIDANCE} ${orchestrationModelGuidance(childModels, models)}${budgetUsd ? ` The user set a spend limit of $${budgetUsd} for the whole orchestration (you and every child together). When it is reached the orchestration is stopped: every run ends and each step's work is saved as a commit on its own branch, so spend it on the steps that matter most.` : ""}${attachedNames.length ? ` The user attached ${attachedNames.join(", ")}; children cannot see your attachments, so put the paths or the excerpts each child needs in its prompt.` : ""} Use ChatTask status to monitor them and ChatTask message to unblock or redirect them. When the user writes in this chat: if the message changes what a child should be doing (its scope, constraints, priorities or approach), send that child a ChatTask message right away and tell the user which children you told; if it adds new work that no child owns, create a child for it (with the after option for anything it must follow), asking the user first when the work is large or you cannot tell which child should own it; for questions, status requests, discussion or thanks, just answer, with no ChatTask message and no new child. A step that deploys, publishes, sends or deletes something outside the workspace: ask the user before creating it, then create it with the after option so it waits for everything it depends on. If you are told a step has not started because something it waited for failed, decide: fix or re-create what failed and ChatTask start the held step, ChatTask start it anyway if it can still do its job, or ChatTask cancel it, and tell the user what you decided. You are re-woken about every 30 seconds while children run: steer a child with ChatTask message only when it is off-track, stuck, or missing a constraint, otherwise reply "No change". Wait for required children to finish, inspect their concise results, then integrate and verify their changes. Keep your own context focused on decisions, dependencies, and the final result. Ask the user when a product decision is required. Do not claim completion while required children are still running.`,
				attached.items.map(promptContextItem),
				parentModel,
				"agent",
				false,
				undefined,
				undefined,
				undefined,
				permission,
				images.attachments,
			);
			await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
			this.openOrchestrationView(folder.id);
			void this.refineOrchestrationTitle(
				parent.id,
				folder.id,
				objective,
				title,
			);
			return {
				folderId: folder.id,
				title,
				steps: options.prefill?.stages?.length ?? 0,
			};
		} catch (error) {
			void vscode.window.showErrorMessage(
				`Could not start orchestration: ${String(error)}`,
			);
			return false;
		} finally {
			context.dispose();
			images.clear();
		}
	}

	private retitledLegacyOrchestrations = false;

	/** Once per window: orchestrations from before they were named from their
	 * plan all read "Carry out this plan: # …"; give them the plan's own heading,
	 * in the list and on their parent chat. Local and instant (no model call). */
	private retitleLegacyOrchestrations(root: string): void {
		try {
			for (const item of legacyOrchestrationTitles(
				readChatFolders(root).folders,
			)) {
				renameChatFolder(root, item.id, item.to);
				if (item.parentSessionId)
					void this.daemon
						.renameSession(item.parentSessionId, item.to)
						.catch(() => undefined);
			}
		} catch {
			// The old name is a fine fallback.
		}
	}

	/**
	 * Asks the model for a short name for the orchestration, the way a chat gets
	 * its title, and replaces the readable one. Best-effort: the readable name
	 * stays if the call fails, and a name the person changed in the meantime is
	 * left alone.
	 */
	private async refineOrchestrationTitle(
		parentId: string,
		folderId: string,
		objective: string,
		placeholder: string,
	): Promise<void> {
		try {
			// The plan can be long; its start says what the work is.
			const { title } = await this.daemon.generateTitle(
				objective.slice(0, 4_000),
				parentId,
			);
			const cleaned = title
				.replace(/\s+/g, " ")
				.trim()
				.replace(/^["'“”]+|["'“”]+$/g, "")
				.slice(0, 70);
			if (!cleaned || cleaned === placeholder) return;
			const root = this.folderRoot();
			if (!root) return;
			const folder = readChatFolders(root).folders.find(
				(item) => item.id === folderId,
			);
			if (!folder || folder.name !== placeholder) return;
			renameChatFolder(root, folderId, cleaned);
			await this.daemon.renameSession(parentId, cleaned);
			this.sessions.refreshFolders();
			await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
		} catch {
			// The readable name is a fine fallback.
		}
	}

	/** Backs the "Attachments" row of the new-orchestration dialog with the
	 * same collectors a chat prompt uses, so files, folders and images behave
	 * alike (consent for outside files, size limits, a chip per failure). */
	private orchestrationAttachments(
		context: ContextCollector,
		images: ImageCollector,
	) {
		const chips = () => [
			...context.attachments.map((item) => ({
				id: item.id,
				label: item.label,
				kind: "file" as const,
			})),
			...images.attachments.map((image) => ({
				id: image.id,
				label: image.name || "Image",
				kind: "image" as const,
				dataUrl: `data:${image.mimeType};base64,${image.dataBase64}`,
			})),
			...context.failures.map((failure) => ({
				id: failure.id,
				label: failure.label,
				kind: "failed" as const,
				note: failure.reason,
			})),
		];
		const attachImage = (
			name: string | undefined,
			mimeType: string | undefined,
			dataBase64: string,
			key: string,
		) => {
			const label = name?.trim() || "Pasted image";
			const result = mimeType
				? images.attachBase64(label, mimeType, dataBase64)
				: { added: false, reason: "use PNG, JPEG, GIF or WebP" };
			if (!result.added)
				context.addFailure({
					id: `failure:image:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`,
					label,
					path: label,
					code: "image",
					reason: result.reason ?? "couldn't attach this image",
				});
		};
		const addUris = async (uris: readonly string[], approved: boolean) => {
			const result = await context.addResourceUris(uris, approved);
			for (const uri of result.imageUris) {
				const name = uri.path.split("/").pop() || "image";
				try {
					const bytes = await vscode.workspace.fs.readFile(uri);
					attachImage(
						name,
						imageMimeType(uri.fsPath),
						Buffer.from(bytes).toString("base64"),
						uri.toString(),
					);
				} catch (error) {
					context.addFailure({
						id: `failure:image:${createHash("sha256").update(uri.toString()).digest("hex").slice(0, 24)}`,
						label: name,
						path: name,
						code: "image",
						reason: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return chips();
		};
		return {
			pick: async () => {
				const picked = await vscode.window.showOpenDialog({
					title: "Attach files, folders or images",
					canSelectFiles: true,
					canSelectFolders: true,
					canSelectMany: true,
					openLabel: "Attach",
				});
				if (!picked?.length) return chips();
				return addUris(
					picked.map((uri) => uri.toString()),
					false,
				);
			},
			addUris: (uris: string[]) => addUris(uris, true),
			addBytes: async (name: string, dataBase64: string) => {
				const mimeType = imageMimeType(name);
				if (mimeType) attachImage(name, mimeType, dataBase64, name);
				else
					await context.attachFileBytes(
						name,
						Buffer.from(dataBase64, "base64"),
					);
				return chips();
			},
			addImage: (
				name: string | undefined,
				mimeType: string,
				dataBase64: string,
			) => {
				attachImage(name, mimeType, dataBase64, `${name}:${dataBase64.length}`);
				return chips();
			},
			remove: (id: string) => {
				context.remove(id);
				images.remove(id);
				context.dismissFailure(id);
				return chips();
			},
		};
	}

	/** The permission mode picked for the orchestration a chat is a child of. */
	private async orchestrationChildPermission(
		sessionId: string,
	): Promise<DraftChatState["permissionMode"]> {
		const modes = [
			"review",
			"acceptEdits",
			"sandbox",
			"allowlist",
			"unrestricted",
		];
		const modeOf = (session: { contextMetadata?: unknown } | undefined) => {
			const value = (
				session?.contextMetadata as Record<string, unknown> | undefined
			)?.orchestrationPermissionMode;
			return typeof value === "string" && modes.includes(value)
				? (value as DraftChatState["permissionMode"])
				: undefined;
		};
		try {
			const session = await this.daemon.getSession(sessionId);
			const own = modeOf(session);
			if (own || !session?.parentSessionId) return own;
			// A child made before its own record carried the mode.
			return modeOf(await this.daemon.getSession(session.parentSessionId));
		} catch {
			return undefined;
		}
	}

	async openChat(
		sessionId?: string,
		options: OpenOptions = {},
	): Promise<ChatView> {
		if (sessionId && this.hiddenDeletionIds.has(sessionId))
			throw new Error("Chat is pending deletion");
		if (this.pendingDeletion) await this.commitPendingDeletion();
		let draft = sessionId
			? (await this.draftStore.list()).find(
					(item) => item.sessionId === sessionId || item.id === sessionId,
				)
			: undefined;
		if (!draft) {
			draft = sessionId
				? await this.draftStore.ensure(sessionId, {
						model: configuredModel(),
						profile: configuredProfile(),
						sessionId,
						viewColumn: options.column,
						// An orchestration child opens in the mode picked for the
						// orchestration, not as an empty draft that says Review.
						permissionMode: await this.orchestrationChildPermission(sessionId),
					})
				: await this.draftStore.create({
						model: configuredModel(),
						profile: configuredProfile(),
						viewColumn: options.column,
						permissionMode: defaultNewChatPermissionMode(),
						...(options.composer ? { composer: options.composer } : {}),
					});
		} else {
			draft =
				(await this.draftStore.update(draft.id, {
					open: true,
					viewColumn: options.column ?? draft.viewColumn,
				})) ?? draft;
		}
		return this.openDraft(draft, options, sessionId);
	}

	private async openDraft(
		draft: DraftChatState,
		options: OpenOptions = {},
		sessionId?: string,
	): Promise<ChatView> {
		const existing = [...this.panels].find(
			([, controller]) =>
				controller.draftId === draft.id ||
				((draft.sessionId ?? sessionId) &&
					controller.boundSessionId === (draft.sessionId ?? sessionId)),
		);
		if (existing) {
			existing[0].reveal(options.column ?? existing[0].viewColumn);
			this.activePanel = existing[0];
			existing[1].focus();
			this.followChat(existing[1]);
			void MultiChatManager.review?.reveal();
			return existing[1];
		}
		// The workspace tab (if already open) caches its own copy of the draft
		// list and prunes any tile whose id isn't in it on every render — so a
		// chat created here (sidebar, command palette, anywhere other than the
		// workspace's own "New chat" button, which already refreshes itself)
		// stayed invisible to a workspace tile drag-drop until something else
		// happened to trigger a refresh: the drop would insert the tile, then
		// the very next render silently pruned it right back out, which is
		// exactly what looked like "it flashes as docked, then isn't."
		void this.refreshWorkspace();
		const controller = this.createController(draft);
		const panel = vscode.window.createWebviewPanel(
			MultiChatManager.panelType,
			chatTabTitle(draft),
			{
				viewColumn: options.column ?? vscode.ViewColumn.Active,
				preserveFocus: options.preserveFocus ?? false,
			},
			{ enableScripts: true, retainContextWhenHidden: true },
		);
		this.bind(panel, controller);
		// The Review panel opens beside a chat you open (never for the
		// background restore at startup), without taking focus.
		if (!options.preserveFocus) {
			this.followChat(controller);
			void MultiChatManager.review?.reveal();
		}
		// Reflect "this chat is now open" in the sidebar the instant the
		// panel exists, rather than waiting for openSession() below to
		// finish loading the full transcript first -- panelFor() already
		// finds this panel at this point, so the launcher's "open" flag is
		// already correct; only title/model/status might still be stale
		// until the final refresh after openSession() resolves.
		void this.refreshLauncher();
		const boundSessionId = draft.sessionId ?? sessionId;
		if (boundSessionId) {
			await this.daemon.start().catch(() => undefined);
			// preserveFocus (e.g. startup's restoreDraftPanels reopening every
			// previously-open draft in the background) must stay honored once
			// loading finishes too -- openSession() used to always reveal the
			// tab regardless, silently overriding this option.
			await controller.openSession(boundSessionId, {
				reveal: !options.preserveFocus,
			});
		} else if (!options.preserveFocus) controller.focus();
		await this.refreshLauncher();
		// A chat opened after the last orchestration update would otherwise know
		// nothing of how its orchestrations stand until the next change, and its
		// cards would claim they were still running.
		const root = this.folderRoot();
		if (root)
			this.pinOrchestrations(
				this.orchestrationSummaries(readChatFolders(root).folders),
			);
		return controller;
	}

	async openSession(
		sessionId: string,
		options: OpenOptions = {},
	): Promise<void> {
		if (this.hiddenDeletionIds.has(sessionId)) return;
		this.markFailureSeen(sessionId);
		if (this.pendingDeletion) await this.commitPendingDeletion();
		const existing = [...this.panels].find(
			([, controller]) =>
				controller.boundSessionId === sessionId ||
				(!controller.boundSessionId && controller.draftId === sessionId),
		);
		if (existing) {
			existing[0].reveal(options.column ?? existing[0].viewColumn);
			this.activePanel = existing[0];
			existing[1].focus();
			this.followChat(existing[1]);
			void MultiChatManager.review?.reveal();
			return;
		}
		// A full list() clones every draft (including saved local histories)
		// merely to reopen one chat. Resolve the requested draft directly.
		let draft =
			(await this.draftStore.get(sessionId)) ??
			(await this.draftStore.findBySessionId(sessionId));
		// Legacy drafts without a workspace key are migrated by list(). This
		// fallback is rare, but keeps those chats reopenable after the fast
		// direct lookup misses.
		if (!draft) {
			draft = (await this.draftStore.list()).find(
				(item) => item.id === sessionId || item.sessionId === sessionId,
			);
		}
		if (draft && !draft.sessionId) {
			await this.openDraft(draft, options);
			return;
		}
		await this.openChat(sessionId, options);
	}

	/**
	 * Opens a chat in a split to the right of the one on screen. With nothing
	 * else open it opens normally, since there is nothing to split from. The
	 * chat is opened as a tab of the active group first, then moved with the
	 * editor's own command, which behaves the same whether the chat was open or
	 * not (asking an open panel to reveal "beside" can leave nothing visible).
	 */
	async openToSide(sessionId?: string): Promise<void> {
		const groups = vscode.window.tabGroups;
		const active = groups.activeTabGroup;
		const open = sessionId ? this.panelFor(sessionId) : undefined;
		// Already showing in another group: it is on the side already.
		if (open && open.viewColumn !== active.viewColumn) {
			await this.openSession(sessionId as string, { column: open.viewColumn });
			return;
		}
		if (sessionId)
			await this.openSession(sessionId, { column: vscode.ViewColumn.Active });
		else await this.openChat(undefined, { column: vscode.ViewColumn.Active });
		if (groups.activeTabGroup.tabs.length > 1)
			await vscode.commands.executeCommand(
				"workbench.action.moveEditorToRightGroup",
			);
	}

	private async openFromView(sessionId: string): Promise<void> {
		// A chat opened from the sidebar is a tab in the current editor group,
		// never a forced split.
		await this.openSession(sessionId, { column: vscode.ViewColumn.Active });
	}

	/**
	 * Everything the Grid opens (a chat on Enter, retry, keep open, a new chat,
	 * to the side, a split, a diff, a run) opens in the MAIN window: that
	 * window is made active first, so `ViewColumn.Active`/`Beside` and editor
	 * splits resolve to its groups (never the Grid window's locked group, never
	 * a fresh split), and it keeps focus afterwards.
	 */
	private async fromGrid<T>(open: () => Thenable<T> | Promise<T>): Promise<T> {
		await this.leaveGridWindow();
		try {
			return await open();
		} finally {
			await focusMainWindow();
		}
	}

	/** Focus the main window and wait until the Grid is no longer the active
	 * editor (bounded), so the next open resolves against the main window. */
	private async leaveGridWindow(): Promise<void> {
		const grid = this.workspacePanel;
		if (!(await focusMainWindow()) || !grid?.active) return;
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				listener.dispose();
				resolve();
			};
			const timer = setTimeout(done, 750);
			const listener = grid.onDidChangeViewState(({ webviewPanel }) => {
				if (!webviewPanel.active) done();
			});
		});
	}

	/** A chat opened from the Grid: revealed where it already is, otherwise a
	 * new tab in the main window's active group. */
	private async openFromGrid(sessionId: string): Promise<void> {
		const open = [...this.panels.values()].some(
			(controller) =>
				controller.boundSessionId === sessionId ||
				controller.draftId === sessionId,
		);
		await this.openSession(sessionId, {
			column: open ? undefined : vscode.ViewColumn.Active,
		});
	}

	async split(direction: "right" | "down", sessionId?: string): Promise<void> {
		await vscode.commands.executeCommand(
			direction === "right"
				? "workbench.action.splitEditorRight"
				: "workbench.action.splitEditorDown",
		);
		if (sessionId)
			await this.openSession(sessionId, { column: vscode.ViewColumn.Active });
		else await this.openChat(undefined, { column: vscode.ViewColumn.Active });
	}

	async newChatGrid(): Promise<void> {
		await vscode.commands.executeCommand(
			"workbench.action.editorLayoutTwoByTwoGrid",
		);
		for (const column of [
			vscode.ViewColumn.One,
			vscode.ViewColumn.Two,
			vscode.ViewColumn.Three,
			vscode.ViewColumn.Four,
		]) {
			await this.openChat(undefined, {
				column,
				preserveFocus: column !== vscode.ViewColumn.Four,
			});
		}
		await this.refreshWorkspace();
	}

	async duplicate(fork = false): Promise<void> {
		const source = this.current();
		if (!source) {
			await this.newChat();
			return;
		}
		if (fork && source.isBound) {
			const result = await this.daemon.forkSession(source.id, {
				title: `Fork · ${source.title}`,
			});
			await source.carryOverTo(result.id);
			await this.openToSide(result.id);
			await this.sessions.refresh();
		} else {
			await this.openDraftFork(source.state, false);
		}
	}

	/** Deletes the chat in the active editor, asking first and saying what goes with it. */
	async deleteCurrentChat(): Promise<void> {
		const current = this.current();
		if (!current) return;
		const id = current.boundSessionId ?? current.draftId;
		// descendantIds includes the chat itself.
		const children = current.boundSessionId
			? Math.max(
					0,
					this.sessions.descendantIds(current.boundSessionId).length - 1,
				)
			: 0;
		const detail =
			children > 0
				? `It also has ${children} side chat${children === 1 ? "" : "s"} or fork${children === 1 ? "" : "s"}, which are deleted with it. You can undo for 30 seconds.`
				: current.boundSessionId &&
						this.sessions.hasParent(current.boundSessionId)
					? "The chat it was made from is not affected. You can undo for 30 seconds."
					: "You can undo for 30 seconds.";
		const choice = await showModalWarning(
			`Delete “${current.title}”?`,
			{ modal: true, detail },
			"Delete",
		);
		if (choice === "Delete") await this.deleteChat(id);
	}

	/** "Rename chat" on a chat editor: renames it in place in the Chats
	 * sidebar, or applies `title` directly when given. */
	async renameCurrent(title?: string): Promise<void> {
		const current = this.current();
		if (!current) return;
		if (!title?.trim()) {
			await this.beginSidebarEdit({ kind: "renameChat", id: current.draftId });
			return;
		}
		if (current.isBound) {
			await this.daemon.renameSession(current.id, title.trim());
			ChatView.invalidateTranscript(this.daemon, current.id);
		}
		await this.draftStore.update(current.draftId, { title: title.trim() });
		for (const controller of this.panels.values()) {
			if (controller.draftId === current.draftId)
				controller.setTitle(title.trim());
		}
		if (current.isBound) await this.sessions.refresh();
		await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
	}

	pinCurrent(): void {
		const current = this.current();
		if (current) void this.draftStore.update(current.draftId, { pinned: true });
		void vscode.commands.executeCommand("workbench.action.keepEditor");
	}

	closeCurrent(): void {
		const panel = this.activePanel;
		if (!panel) return;
		const controller = this.panels.get(panel);
		if (controller) {
			this.closedSessions.unshift(controller.draftId);
			void this.draftStore.close(controller.draftId);
		}
		panel.dispose();
	}

	async deleteChat(
		id: string,
		includeChildren = false,
		hooks?: { restored?: () => void; committed?: () => void },
	): Promise<void> {
		if (this.pendingDeletion) await this.commitPendingDeletion();
		const draft = (await this.draftStore.list()).find(
			(item) => item.id === id || item.sessionId === id,
		);
		const sessionId = draft?.sessionId ?? (draft ? undefined : id);
		const descendants = new Set<string>(
			sessionId ? this.sessions.descendantIds(sessionId) : [],
		);
		if (sessionId) {
			const pending = [sessionId];
			const visited = new Set<string>();
			while (pending.length) {
				const current = pending.pop()!;
				if (visited.has(current)) continue;
				visited.add(current);
				descendants.add(current);
				for (const session of this.sessionsCache)
					if (session.parentSessionId === current) pending.push(session.id);
			}
		}
		includeChildren ||= descendants.size > 1;
		const drafts = await this.draftStore.list();
		const ids = [
			...new Set([
				id,
				...(draft ? [draft.id] : []),
				...descendants,
				...drafts
					.filter((item) => item.sessionId && descendants.has(item.sessionId))
					.map((item) => item.id),
			]),
		];
		const title =
			draft?.title ??
			this.sessionsCache.find((session) => session.id === id)?.title ??
			"this chat";
		const alsoDeleted = sessionId ? descendants.size - 1 : 0;
		const panels = [...this.panels].filter(
			([, controller]) =>
				ids.includes(controller.draftId) || ids.includes(controller.id),
		);
		for (const hiddenId of ids) this.hiddenDeletionIds.add(hiddenId);
		this.sessions.hide(descendants);
		this.pendingDeletion = {
			sessionId,
			ids,
			title,
			includeChildren,
			wasOpen: panels.length > 0,
			timer: setTimeout(() => void this.commitPendingDeletion(), 30_000),
			hooks,
		};
		for (const [panel] of panels) panel.dispose();
		// A tab the editor restored but has not revived has no panel here, so
		// disposing panels leaves it open. Close those by their label too.
		const closedDraftIds = new Set(
			panels.map(([, controller]) => controller.draftId),
		);
		await this.closeUnrevivedTabs(
			drafts.filter(
				(item) =>
					!closedDraftIds.has(item.id) &&
					(ids.includes(item.id) ||
						(item.sessionId && ids.includes(item.sessionId))),
			),
		);
		this.closedSessions = this.closedSessions.filter(
			(item) => !ids.includes(item),
		);
		await Promise.all([
			this.refreshLauncher(),
			...(this.workspacePanel
				? [this.buildAndPostSnapshot(this.workspaceSubagents)]
				: []),
		]);
		void this.refreshWorkspace();
		const also =
			alsoDeleted > 0
				? ` and its ${alsoDeleted} side chat${alsoDeleted === 1 ? "" : "s"} or fork${alsoDeleted === 1 ? "" : "s"}`
				: "";
		void vscode.window
			.showInformationMessage(
				`Deleted “${title}”${also}. Undo is available for 30 seconds.`,
				"Undo",
			)
			.then(async (choice) => {
				if (choice === "Undo" && !(await this.undoPendingDeletion(ids)))
					void vscode.window.showInformationMessage(
						"That chat has already been permanently deleted; Undo is no longer available.",
					);
			});
	}

	/**
	 * Closes the editor tabs of deleted chats that never got a live panel
	 * (restored tabs the editor has not revived yet). Matches by tab label and
	 * never closes more tabs than there are such chats, nor a tab a live panel
	 * owns.
	 */
	private async closeUnrevivedTabs(deleted: DraftChatState[]): Promise<void> {
		const wanted = new Map<string, number>();
		for (const draft of deleted) {
			const label = chatTabTitle(draft);
			wanted.set(label, (wanted.get(label) ?? 0) + 1);
		}
		if (wanted.size === 0) return;
		const live = new Map<string, number>();
		for (const [panel] of this.panels)
			live.set(panel.title, (live.get(panel.title) ?? 0) + 1);
		const tabs = staleWebviewTabs(MultiChatManager.panelType);
		const close: vscode.Tab[] = [];
		for (const [label, count] of wanted) {
			const same = tabs.filter((tab) => tab.label === label);
			const unrevived = Math.max(0, same.length - (live.get(label) ?? 0));
			close.push(...same.slice(0, Math.min(count, unrevived)));
		}
		if (close.length)
			await vscode.window.tabGroups.close(close).then(undefined, () => false);
	}

	private async undoPendingDeletion(ids: string[]): Promise<boolean> {
		const pending = this.pendingDeletion;
		if (!pending || pending.ids !== ids) return false;
		clearTimeout(pending.timer);
		this.pendingDeletion = undefined;
		for (const id of ids) this.hiddenDeletionIds.delete(id);
		this.sessions.unhide(ids);
		pending.hooks?.restored?.();
		await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
		if (pending.wasOpen) await this.openSession(pending.sessionId ?? ids[0]);
		return true;
	}

	private async commitPendingDeletion(): Promise<void> {
		const pending = this.pendingDeletion;
		if (!pending) return;
		this.pendingDeletion = undefined;
		clearTimeout(pending.timer);
		try {
			if (pending.sessionId) {
				await this.daemon.start();
				await this.daemon.deleteSession(
					pending.sessionId,
					pending.includeChildren,
				);
			}
			await this.forgetGridTiles(pending.ids);
			for (const id of pending.ids) {
				await this.draftStore.remove(id);
				this.closedSessions = this.closedSessions.filter((item) => item !== id);
				this.agentStates.delete(id);
				ChatView.invalidateTranscript(this.daemon, id);
				await this.detachChatEverywhere(id);
			}
			this.sessionsCache = this.sessionsCache.filter(
				(session) => !pending.ids.includes(session.id),
			);
			await this.sessions.refresh();
			pending.hooks?.committed?.();
		} catch (error) {
			for (const id of pending.ids) this.hiddenDeletionIds.delete(id);
			this.sessions.unhide(pending.ids);
			pending.hooks?.restored?.();
			void vscode.window.showErrorMessage(
				`HitchQuill: failed to delete “${pending.title}”: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
		}
	}

	/** Deleting a chat leaves any other chat that attached it as context with
	 * a stale, frozen-at-attach-time reference to something that no longer
	 * exists — scan every draft (and any currently-open panel) and drop the
	 * dangling attachment. A plain O(n) scan is fine here: deletion is rare. */
	private async detachChatEverywhere(sourceChatId: string): Promise<void> {
		let removedFrom = 0;
		for (const controller of this.panels.values()) {
			if (await controller.removeAttachedContext(sourceChatId)) removedFrom++;
		}
		const openIds = new Set(
			[...this.panels.values()].map((controller) => controller.draftId),
		);
		const drafts = await this.draftStore.list();
		for (const draft of drafts) {
			if (openIds.has(draft.id)) continue; // already handled via the live controller above
			if (
				!draft.context.some(
					(attachment) => attachment.metadata.sourceChatId === sourceChatId,
				)
			)
				continue;
			await this.draftStore.update(draft.id, (current) => ({
				context: current.context.filter(
					(attachment) => attachment.metadata.sourceChatId !== sourceChatId,
				),
			}));
			removedFrom++;
		}
		if (removedFrom > 0) {
			void this.postWorkspace({
				type: "toast",
				text: `Removed as context from ${removedFrom} chat${removedFrom === 1 ? "" : "s"}.`,
			});
		}
	}

	async attachChatAsContext(targetId: string, sourceId: string): Promise<void> {
		if (targetId === sourceId) return;
		const drafts = await this.draftStore.list();
		const targetController = [...this.panels.values()].find(
			(controller) =>
				controller.draftId === targetId || controller.id === targetId,
		);
		const targetDraft = drafts.find(
			(item) => item.id === targetId || item.sessionId === targetId,
		);
		const existingContext =
			targetController?.state.context ?? targetDraft?.context ?? [];
		if (
			existingContext.some(
				(attachment) => attachment.metadata.sourceChatId === sourceId,
			)
		) {
			void vscode.window.showInformationMessage(
				"That chat is already attached as context here.",
			);
			return;
		}
		const source = drafts.find(
			(item) => item.id === sourceId || item.sessionId === sourceId,
		);
		const sourceSession = this.sessionsCache.find(
			(session) =>
				session.id === sourceId ||
				(source?.sessionId !== undefined && session.id === source.sessionId),
		);
		const title = source?.title ?? sourceSession?.title ?? "HitchQuill chat";
		// The chat's rolling summary and its newest messages, never the whole
		// transcript: an attachment is sent again on every turn of this chat.
		// The daemon writes the summary at the end of each turn; a draft's own
		// copy is from before it did, so it is only the fallback.
		const summary =
			sourceSession?.chatSummary?.text?.trim() || source?.summary?.trim();
		const transcript = source
			? chatAttachmentText({ summary, history: source.history })
			: summary
				? chatAttachmentText({
						summary,
						history: (sourceSession?.messages ?? [])
							.filter(
								(message) =>
									message.role === "user" || message.role === "assistant",
							)
							.map((message) => ({
								role: message.role,
								text: message.content,
							})),
					})
				: lastMessage(
						sourceSession ?? ({ messages: [] } as unknown as Session),
					) || "No transcript available yet.";
		const attachment: ContextAttachment = {
			id: `chat:${sourceId}:${randomUUID()}`,
			kind: "chat",
			label: `Chat · ${title}`,
			content: transcript || "This chat has no messages yet.",
			provenance: {
				path: title,
				source: "hitchquill-chat-attachment",
				reason: "chat-context-attached",
				freshness: new Date().toISOString(),
				contentHash: createHash("sha256")
					.update(transcript || title)
					.digest("hex"),
			},
			sensitivity: "normal",
			estimatedTokens: Math.ceil((transcript || title).length / 4),
			score: 1,
			truncated: false,
			metadata: {
				sourceChatId: sourceId,
				persistedContent: true,
				pinned: true,
			},
		};
		const targetTitle =
			targetController?.title ??
			targetDraft?.title ??
			this.sessionsCache.find((session) => session.id === targetId)?.title ??
			"this chat";
		// refreshWorkspace() does a full daemon round-trip
		// (listSessions/listSubagents) plus a draft-store rescan of every
		// chat just to rebuild the whole snapshot — gating the chip's
		// visibility on that made it visibly lag behind the "Attached ..."
		// toast by a beat or more. Post the new chip directly, right after
		// the attachment is actually persisted, and let the full refresh run
		// in the background to reconcile everything else.
		const postOptimisticChip = () => {
			const existingChatContext = (
				targetController?.state.context ??
				targetDraft?.context ??
				[]
			)
				.filter(
					(item) =>
						item.kind === "chat" && item.metadata.sourceChatId !== sourceId,
				)
				.map((item) => ({
					label: item.label.replace(/^Chat · /, ""),
					content: item.content,
				}));
			void this.postWorkspace({
				type: "chatContextAdded",
				targetId,
				chatContext: [
					...existingChatContext,
					{ label: title, content: attachment.content },
				],
			});
		};
		if (targetController) {
			await targetController.attachExternalContext(attachment);
			postOptimisticChip();
			void Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
			void vscode.window.showInformationMessage(
				`Attached "${title}" as context on "${targetTitle}".`,
			);
			void this.postWorkspace({
				type: "toast",
				text: `Attached "${title}" as context on "${targetTitle}"`,
				targetId,
			});
			return;
		}
		if (targetDraft) {
			await this.draftStore.update(targetDraft.id, (current) => ({
				context: [...current.context, attachment],
			}));
			postOptimisticChip();
			void Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
			void vscode.window.showInformationMessage(
				`Attached "${title}" as context on "${targetTitle}".`,
			);
			void this.postWorkspace({
				type: "toast",
				text: `Attached "${title}" as context on "${targetTitle}"`,
				targetId,
			});
		}
	}

	private async manageAttachedChat(
		action: "refresh" | "replace",
		targetId: string,
		_attachmentId: string,
		sourceId: string,
	): Promise<void> {
		const target = [...this.panels.values()].find(
			(controller) =>
				controller.draftId === targetId || controller.id === targetId,
		);
		if (!target) return;
		let replacementId = sourceId;
		if (action === "replace") {
			const drafts = await this.draftStore.list();
			const choices = drafts
				.filter(
					(item) =>
						item.id !== targetId &&
						item.sessionId !== targetId &&
						item.id !== sourceId &&
						item.sessionId !== sourceId,
				)
				.map((item) => ({
					label: item.title,
					description: item.sessionId ? "Saved conversation" : "Draft",
					id: item.id,
				}));
			const choice = await showQuickPick(choices, {
				placeHolder: "Choose a replacement chat",
				title: "Replace attached chat context",
			});
			if (!choice) return;
			replacementId = choice.id;
		}
		await target.removeAttachedContext(sourceId);
		await this.attachChatAsContext(targetId, replacementId);
	}

	async reopenClosed(): Promise<void> {
		const draftId = this.closedSessions.shift();
		const draft = draftId
			? await this.draftStore.get(draftId)
			: await this.draftStore.reopenLast();
		if (draft) {
			await this.draftStore.update(draft.id, { open: true });
			await this.openDraft(draft, {
				column: draft.viewColumn as vscode.ViewColumn | undefined,
			});
		}
	}

	async openAgentsWorkspace(): Promise<void> {
		if (this.openingWorkspace) return this.openingWorkspace;
		const opening = this.showAgentsWorkspace();
		this.openingWorkspace = opening;
		try {
			await opening;
		} finally {
			if (this.openingWorkspace === opening) this.openingWorkspace = undefined;
		}
	}

	/** The grid: every watched chat as a live tile, in a window of its own
	 * ("HitchQuill Grid · <workspace>"). Opening it again focuses that window. */
	private async showAgentsWorkspace(): Promise<void> {
		const spec = gridWindow(
			MultiChatManager.workspaceType,
			vscode.workspace.name,
		);
		const log = (line: string) => this.output?.appendLine(line);
		const existing = this.workspacePanel;
		if (existing) {
			await showInWindow(spec, existing, () => existing, {
				log,
			});
			this.followFocusedTile();
			void MultiChatManager.review?.reveal();
			await this.refreshWorkspace();
			return;
		}
		const { panel, windowed } = await showInWindow(
			spec,
			undefined,
			(column) =>
				vscode.window.createWebviewPanel(
					MultiChatManager.workspaceType,
					"Grid",
					column,
					{ enableScripts: true, retainContextWhenHidden: true },
				),
			{ log },
		);
		this.workspaceInOwnWindow = windowed;
		this.bindWorkspace(panel);
		this.followFocusedTile();
		void MultiChatManager.review?.reveal();
		await this.refreshWorkspace();
	}

	/** "Open in New Window" on a chat: pop the active chat editor out into a
	 * window of its own (key `chat:<draftId>`, nothing remembered). */
	async openCurrentChatInNewWindow(): Promise<void> {
		const panel =
			this.activePanel && this.panels.has(this.activePanel)
				? this.activePanel
				: [...this.panels.keys()].find((candidate) => candidate.active);
		const controller = panel && this.panels.get(panel);
		if (!panel || !controller) return;
		const { windowed } = await showInWindow(
			chatWindow(MultiChatManager.panelType, controller.draftId, panel.title),
			panel,
			() => panel,
			{ log: (line) => this.output?.appendLine(line) },
		);
		// Its dialogs now open beside it, not in the main window behind it.
		controller.inOwnWindow = windowed;
		controller.focusOwnWindow = windowed
			? () =>
					void showInWindow(
						chatWindow(
							MultiChatManager.panelType,
							controller.draftId,
							panel.title,
						),
						panel,
						() => panel,
					)
			: undefined;
		panel.onDidDispose(() => {
			controller.inOwnWindow = false;
			controller.focusOwnWindow = undefined;
		});
	}

	/** Close Chat Navigator tabs restored from before it was retired, even if
	 * the editor has not asked this extension to revive them yet. */
	closeRetiredNavigatorTabs(): void {
		const tabs = staleWebviewTabs(MultiChatManager.navigatorType);
		if (tabs.length)
			void vscode.window.tabGroups.close(tabs).then(undefined, () => undefined);
	}

	/** "Open Chat Navigator": the Chats sidebar is the navigator (the
	 * full-tab main view is retired). */
	async openNavigator(): Promise<void> {
		await vscode.commands.executeCommand("workbench.view.extension.hitchquill");
		await vscode.commands
			.executeCommand(`${MultiChatManager.viewType}.focus`)
			.then(undefined, () => undefined);
		void this.daemon
			.start()
			.then(() => this.refreshSessionsCache())
			.then(() => this.refreshLauncher())
			.catch((error) =>
				this.output?.appendLine(
					`[navigator] daemon start failed: ${String(error)}`,
				),
			);
	}

	/** The shell's Orchestrations screen: the Board's orchestration list. */
	async openOrchestrations(): Promise<void> {
		await this.openNavigatorBoard();
	}

	/** Every orchestration in this window, newest first, for the Orchestrations page. */
	orchestrationList(): Array<{
		id: string;
		title: string;
		objective: string;
		status: string;
		steps: number;
		done: number;
		stopped: boolean;
		startedAt?: string;
		parentSessionId?: string;
		children: Array<{
			id: string;
			title: string;
			status: string;
			held: boolean;
			after: string[];
		}>;
		/** Everything the full orchestration tab shows, for the page's map. */
		full: OrchestrationData;
	}> {
		// The same store the orchestration was filed in, folder open or not.
		const root = this.folderRoot();
		const folders = root ? readChatFolders(root).folders : [];
		// "Quiet for" and the elapsed times move on while the page is open.
		this.orchestrationPageWatching = true;
		this.startStepClock();
		return this.orchestrationSummaries(folders)
			.map((item) => ({
				id: item.id,
				title: item.title,
				objective: item.objective,
				status: String(item.parentStatus),
				steps: item.children.length,
				done: item.children.filter((child) => child.status === "completed")
					.length,
				stopped: Boolean(item.stopped),
				startedAt: item.startedAt,
				parentSessionId: item.parentSessionId,
				// Each step, for the page's map and execution plan.
				children: item.children.map((child) => ({
					id: child.id,
					title: child.title,
					status: String(child.status),
					held: Boolean(child.held),
					after: child.after.map((step) => step.title),
				})),
				full: item as OrchestrationData,
			}))
			.sort((a, b) =>
				String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")),
			);
	}

	/** The Orchestrations page's Stop: every run ends, work saved as commits. */
	async stopOrchestrationFromPage(id: string): Promise<void> {
		await this.stopOrchestration(id);
	}

	/** The Orchestrations page's Retry step: a fresh attempt at one step. */
	async retryOrchestrationStep(id: string, childId: string): Promise<void> {
		await this.orchestrationStepAction(id, childId, "retry");
	}

	/** Open one orchestration on the Board. */
	async openOrchestration(id: string): Promise<void> {
		await this.openNavigatorBoard(id);
	}

	/** Open the Board on an orchestration (or the orchestration list). */
	private async openNavigatorBoard(folderId?: string): Promise<void> {
		this.pendingBoardOrchestrationId = folderId ?? null;
		await this.openAgentsWorkspace();
		if (this.workspaceReady) await this.flushBoardOrchestration();
	}

	private async flushBoardOrchestration(): Promise<void> {
		const folderId = this.pendingBoardOrchestrationId;
		if (folderId === undefined || !this.workspacePanel) return;
		const delivered = await this.postWorkspaceWithRetry(
			folderId
				? { type: "selectOrchestration", id: folderId }
				: { type: "showOrchestrations" },
			2,
		);
		if (delivered) this.pendingBoardOrchestrationId = undefined;
	}

	/** Open the Library editor, optionally at one of its tabs. */
	private async openLibrary(tab?: string): Promise<void> {
		await vscode.commands.executeCommand("hitchquill.openLibrary", tab);
	}

	/** Rename any chat. With a title (the Chats sidebar's inline rename) it
	 * applies it; without one it starts that inline rename in the sidebar. */
	async renameChat(id: string, newTitle?: string): Promise<void> {
		const drafts = await this.draftStore.list();
		const draft = drafts.find(
			(item) => item.id === id || item.sessionId === id,
		);
		const sessionId =
			draft?.sessionId ??
			(this.sessionsCache.some((session) => session.id === id)
				? id
				: undefined);
		const currentTitle =
			draft?.title ??
			this.sessionsCache.find((session) => session.id === sessionId)?.title ??
			"";
		if (!draft && !sessionId) return;
		if (!newTitle?.trim()) {
			await this.beginSidebarEdit({ kind: "renameChat", id: draft?.id ?? id });
			return;
		}
		const title = newTitle.trim().slice(0, 200);
		if (title === currentTitle) return;
		try {
			if (sessionId) {
				await this.daemon.renameSession(sessionId, title.trim());
				ChatView.invalidateTranscript(this.daemon, sessionId);
			}
			if (draft)
				await this.draftStore.update(draft.id, { title: title.trim() });
			for (const controller of this.panels.values()) {
				if (
					(draft && controller.draftId === draft.id) ||
					(sessionId && controller.boundSessionId === sessionId)
				)
					controller.setTitle(title.trim());
			}
			if (sessionId) await this.sessions.refresh();
			this.sessionsCacheSignature = "";
			await this.refreshSessionsCache();
			await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
		} catch (error) {
			await this.postInlineError(
				{ kind: "renameChat", id: draft?.id ?? id, value: title },
				`Could not rename the chat: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private pendingSidebarEdit?: SidebarEdit;

	/** Starts an inline create or rename in the Chats sidebar (no input
	 * boxes): reveals the sidebar and asks it to open the editable row. */
	async beginSidebarEdit(edit: SidebarEdit): Promise<void> {
		this.pendingSidebarEdit = edit;
		await vscode.commands.executeCommand("workbench.view.extension.hitchquill");
		await vscode.commands.executeCommand(`${MultiChatManager.viewType}.focus`);
		if (this.launcher?.visible) await this.flushSidebarEdit();
	}

	private async flushSidebarEdit(): Promise<void> {
		const edit = this.pendingSidebarEdit;
		if (!edit || !this.launcher) return;
		this.pendingSidebarEdit = undefined;
		await this.refreshLauncher();
		await this.launcher.webview.postMessage({ type: "beginEdit", ...edit });
	}

	/** Shows a create/rename error on the sidebar's inline row. */
	private async postInlineError(
		edit: SidebarEdit & { value: string },
		message: string,
	): Promise<void> {
		const delivered = await this.launcher?.webview.postMessage({
			type: "inlineError",
			...edit,
			message,
		});
		if (!delivered) void vscode.window.showErrorMessage(message);
	}

	private dismissedFailures(): Set<string> {
		return new Set(
			this.extensionContext.workspaceState.get<string[]>(
				DISMISSED_FAILURES_KEY,
				[],
			),
		);
	}

	/** Clear failed runs from Needs you and the Board's older-failures group.
	 * Keys include the run id, so a later failure in the same chat shows again. */
	private async dismissFailures(ids: string[]): Promise<void> {
		const dismissed = this.dismissedFailures();
		for (const id of ids) {
			const runId =
				this.agentStates.get(id)?.runId ??
				this.sessionsCache.find((session) => session.id === id)?.runs.at(-1)
					?.id;
			dismissed.add(`${id}:${runId ?? ""}`);
		}
		await this.extensionContext.workspaceState.update(
			DISMISSED_FAILURES_KEY,
			[...dismissed].slice(-500),
		);
		this.refreshStatus();
		await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
	}

	/** Allows or denies the approval a chat is waiting on. It must be the one
	 * the chat is waiting on now: a stale or another chat's is refused. */
	private async decideChatApproval(
		sessionId: string,
		runId: string,
		requestId: string,
		approved: boolean,
		choice?: "this-time" | "always" | "sandbox" | "deny",
	): Promise<void> {
		const pending = this.agentStates.get(sessionId)?.approval;
		if (pending?.runId !== runId || pending.requestId !== requestId) {
			throw new Error("Stale or cross-session HitchQuill approval rejected");
		}
		await this.daemon.decideApproval(
			sessionId,
			runId,
			requestId,
			approved,
			choice,
		);
		const state = this.agentStates.get(sessionId);
		if (state) state.approval = undefined;
		await this.refreshWorkspace();
	}

	/**
	 * The edit a chat is waiting for a decision on, or nothing. The daemon sends
	 * a preview for every edit, including the ones that run without asking
	 * (Unrestricted, Accept edits) and ones already decided; only an edit whose
	 * approval is still open can be previewed, applied or rejected. Showing the
	 * last preview's buttons for ever made Apply an error.
	 */
	private pendingDiff(sessionId: string) {
		const state = this.agentStates.get(sessionId);
		const diff = state?.diff;
		return diff && state?.approval?.requestId === diff.requestId
			? diff
			: undefined;
	}

	/** Live tile state that must survive a grid reload: the pending
	 * approval and question, the work tally, and the running step. */
	private tileExtras(sessionId: string) {
		const state = this.agentStates.get(sessionId);
		if (!state) return {};
		const panel = this.panelFor(sessionId);
		const live = (
			(panel ? this.panels.get(panel) : undefined) as
				| (ChatView & {
						liveStep?: () =>
							| { label: string; startedAt: string; estimateMs?: number }
							| undefined;
				  })
				| undefined
		)?.liveStep?.();
		return {
			approval: state.approval,
			question: state.clarification,
			worklog: state.worklog,
			stepStartedAt: live?.startedAt ?? state.stepStartedAt,
			estimateMs: live?.estimateMs,
		};
	}

	/** Once a minute, repaints open orchestration tabs and, while a step is
	 * running, the Grid: a step that went quiet shows as stalled without
	 * waiting for an event that may never come. */
	private startStepClock(): void {
		this.orchestrationClock ??= setInterval(() => {
			if (this.orchestrationViews?.hasOpen() || this.orchestrationPageWatching)
				this.pushOrchestrationViews();
			if (
				this.workspacePanel &&
				this.sessionsCache.some(
					(session) =>
						session.contextMetadata?.orchestrationChild &&
						this.stallOf(session).quietMs !== undefined,
				)
			)
				void this.refreshLauncher();
		}, 60_000);
		this.orchestrationClock.unref?.();
	}

	/** A step of an orchestration, as its Grid tile shows it: held, what it
	 * waits for and what it will do; running, whether it has gone quiet. */
	private stepTileFields(session: Session) {
		const meta = session.contextMetadata as Record<string, unknown> | undefined;
		if (!meta?.orchestrationChild) return {};
		const held =
			Boolean(meta.orchestrationHeld) &&
			meta.orchestrationStarted !== true &&
			typeof meta.orchestrationBlocked !== "string";
		if (!held) {
			const stall = this.stallOf(session);
			if (stall.quietMs !== undefined) this.startStepClock();
			return { orchestrationStep: true, ...stall };
		}
		const after = Array.isArray(meta.orchestrationAfter)
			? (meta.orchestrationAfter as unknown[])
					.filter((id): id is string => typeof id === "string")
					.map(
						(id) =>
							this.sessionsCache.find((item) => item.id === id)?.title ??
							"a step",
					)
			: [];
		const prompt =
			typeof meta.orchestrationBrief === "string"
				? meta.orchestrationBrief
				: (meta.orchestrationHeld as { prompt?: unknown } | undefined)?.prompt;
		return {
			orchestrationStep: true,
			heldAfter: after,
			brief: typeof prompt === "string" ? clip(prompt, 600) : undefined,
		};
	}

	/** Ids of the chat in the active editor, or the focused grid tile. */
	private activeChatIds(): Set<string> {
		const ids = new Set<string>();
		if (this.workspacePanel?.active) {
			if (this.focusedTileId) ids.add(this.focusedTileId);
			return ids;
		}
		const panel = this.activePanel;
		const controller = panel?.active ? this.panels.get(panel) : undefined;
		if (controller) {
			ids.add(controller.draftId);
			if (controller.boundSessionId) ids.add(controller.boundSessionId);
		}
		return ids;
	}

	/** Row extras the Chats list shows: which chat has focus, its worktree,
	 * its repository, and the running step with its time estimate. */
	private rowExtras(
		ids: Set<string>,
		id: string,
		sessionId: string | undefined,
		session: Session | undefined,
		workspaceRoot?: string,
	) {
		const worktree = this.isolatedWorktree(session);
		const repoRoot = workspaceRoot ?? this.sessions.repoRoot;
		const state = sessionId ? this.agentStates.get(sessionId) : undefined;
		const panel = this.panelFor(sessionId ?? id) ?? this.panelFor(id);
		const controller = panel ? this.panels.get(panel) : undefined;
		// The chat editor knows the step's estimate (from past runs of the
		// same command); without an editor the row shows elapsed time only.
		const live = (
			controller as
				| (ChatView & {
						liveStep?: () =>
							| { label: string; startedAt: string; estimateMs?: number }
							| undefined;
				  })
				| undefined
		)?.liveStep?.();
		const running = reviewState(state?.status) === "running";
		const startedAt = state?.stepStartedAt ?? state?.startedAt;
		// A chat waiting on you has no running step: the editor's live step keeps
		// counting through a plan review, so only report one while it works.
		const step = !running
			? undefined
			: (live ??
				(state?.activity && startedAt
					? { label: state.activity, startedAt }
					: undefined));
		return {
			active:
				ids.has(id) || (sessionId ? ids.has(sessionId) : false) || undefined,
			worktree: worktree ? basename(worktree.root) : undefined,
			// Business users have no projects, so no repository label either.
			repo: repoRoot && !isBusiness() ? basename(repoRoot) : undefined,
			step,
		};
	}

	/** Live state the Chats list and Board derive their rows and lanes from:
	 * what a chat is waiting on, what it is doing, and how long it has run. */
	/** What a chat waits on the person for, so the orchestration page can ask
	 * it where it is seen: its question, or the approval it needs. */
	private waitingOn(id: string) {
		const state = this.agentStates.get(id);
		const approval = state?.approval;
		return {
			question: state?.clarification,
			approval: approval
				? {
						runId: approval.runId,
						requestId: approval.requestId,
						text: clip(
							approval.command || approval.reason || approval.effect,
							400,
						),
						reason: clip(approval.reason, 400),
					}
				: undefined,
		};
	}

	/** A running step that has said and done nothing for a while. The live
	 * state's last event wins; the saved session's last change stands in when
	 * this window has seen nothing from it yet. */
	private stallOf(session: Session): { quietMs?: number; stalled?: true } {
		const state = this.agentStates.get(session.id);
		const status = state?.status ?? session.runs.at(-1)?.status;
		if (status !== "running") return {};
		const last =
			state?.updatedAt ??
			Date.parse(session.runs.at(-1)?.updatedAt ?? session.updatedAt ?? "");
		if (!Number.isFinite(last)) return {};
		const quietMs = Date.now() - last;
		return quietMs >= STEP_STALL_MS ? { quietMs, stalled: true } : { quietMs };
	}

	/** A chat's parent: from the loaded chat, else from the lightweight list. */
	private parentOf(id: string | undefined, session?: Session) {
		return (
			session?.parentSessionId ?? (id ? this.sessionParents.get(id) : undefined)
		);
	}

	private liveFields(id: string, session?: Session, dismissed?: Set<string>) {
		const state = this.agentStates.get(id);
		const run = session?.runs.at(-1);
		const status = state?.status || run?.status || "idle";
		const failed = status === "failed" || status === "error";
		const runId = state?.runId ?? run?.id ?? "";
		const isDismissed =
			failed && (dismissed ?? this.dismissedFailures()).has(`${id}:${runId}`);
		const ask = state?.approval
			? approvalAsk(state.approval)
			: status === "needs_input" && state?.planRequestId
				? "Review the proposed plan"
				: status === "needs_input" && state?.question
					? `Asked: ${clip(state.question, 140)}`
					: undefined;
		return {
			runStatus: run?.status,
			startedAt: state?.startedAt ?? run?.startedAt,
			updatedAt: run?.completedAt ?? run?.updatedAt ?? session?.updatedAt,
			activity: state?.activity,
			ask,
			error: failed ? clip(state?.error || run?.error || "", 160) : undefined,
			// Only a failure seen live in this window asks for action; older
			// failures are history and stay out of Needs you.
			needsAction: Boolean(state && failed && !isDismissed),
			dismissed: isDismissed || undefined,
			editedFiles: state?.editedFiles?.length || undefined,
			changes: this.chatChanges(id, session),
			orchestrationParent:
				session?.contextMetadata?.orchestrationParent === true || undefined,
			// Steps live in the Orchestrations tab; the Chats list drops them.
			orchestrationChild:
				session?.contextMetadata?.orchestrationChild === true || undefined,
			parentSessionId: this.parentOf(id, session),
		};
	}

	/** The worktree a chat runs in when it is not the main checkout. */
	private isolatedWorktree(
		session?: Session,
	): { root: string; base?: string } | undefined {
		const root = session?.contextMetadata?.workspaceRoot;
		if (typeof root !== "string" || !root) return undefined;
		const main = this.sessions.repoRoot;
		if (main && resolvePath(root) === resolvePath(main)) return undefined;
		const base = session?.contextMetadata?.worktreeBaseCommit;
		return { root, base: typeof base === "string" ? base : undefined };
	}

	/** Per-chat +/− totals. A chat in its own worktree reports that
	 * worktree's diff against its base commit (git is the truth there); a
	 * chat sharing the main checkout reports what its own edit previews
	 * changed, since the checkout's diff mixes every chat's and your edits. */
	private chatChanges(id: string, session?: Session): ChangeTotals | undefined {
		const worktree = this.isolatedWorktree(session);
		if (worktree) {
			const totals = this.worktreeChanges.get(worktree.root, worktree.base);
			if (totals !== undefined) return totals ?? undefined;
		}
		return this.editLedger.totals(id);
	}

	/** Worktree totals land asynchronously; repaint once, debounced. */
	private changesArrived(): void {
		if (this.shuttingDown || this.changesRefreshTimer) return;
		this.changesRefreshTimer = setTimeout(() => {
			this.changesRefreshTimer = undefined;
			void this.refreshLauncher();
			if (this.workspacePanel)
				void this.buildAndPostSnapshot(this.workspaceSubagents).catch(
					() => undefined,
				);
		}, 300);
	}

	private bindWorkspace(panel: vscode.WebviewPanel): void {
		this.workspacePanel = panel;
		this.workspaceReady = false;
		trackPanel(panel, "grid");
		panel.title = gridTitle(0);
		panel.iconPath = vscode.Uri.joinPath(
			this.extensionUri,
			"media",
			"tab",
			"grid.svg",
		);
		this.workspaceActive = panel.active;
		panel.onDidChangeViewState(({ webviewPanel }) => {
			this.workspaceActive = webviewPanel.active;
			// Leaving the grid hands Review back to the active chat editor, so
			// it never keeps saying "Focus a tile" over a chat.
			if (webviewPanel.active) this.followFocusedTile();
			else this.followActiveChat();
		});
		const mediaRoot = vscode.Uri.joinPath(this.extensionUri, "media");
		panel.webview.options = {
			enableScripts: true,
			localResourceRoots: [mediaRoot],
		};
		panel.webview.html = this.workspaceHtml(panel.webview);
		panel.onDidDispose(() => {
			if (this.workspacePanel === panel) {
				this.workspaceConfirm.dispose();
				this.workspacePanel = undefined;
				this.workspaceReady = false;
				this.workspaceActive = false;
				this.focusedTileId = undefined;
				this.followActiveChat();
			}
		});
		panel.webview.onDidReceiveMessage((message) => {
			if (this.workspaceConfirm.handle(message)) return;
			// In a window of its own, a yes/no question is asked in the Grid's page;
			// a dialog that needs a window closes into the main window, so the Grid
			// takes the focus back when it does.
			void (this.workspaceInOwnWindow
				? inOwnWindow(() => this.receiveWorkspaceMessage(message), {
						confirm: (question) => this.workspaceConfirm.ask(question),
						afterDialog: () =>
							void showInWindow(
								gridWindow(
									MultiChatManager.workspaceType,
									vscode.workspace.name,
								),
								panel,
								() => panel,
							),
					})
				: this.receiveWorkspaceMessage(message));
		});
	}

	async cancel(): Promise<void> {
		await this.current()?.cancel();
	}

	async resume(): Promise<void> {
		await this.current()?.resume();
	}

	async export(format: "json" | "markdown" = "markdown"): Promise<void> {
		await this.current()?.export(format);
	}

	respondToApproval(approved: boolean): Promise<void> | undefined {
		return this.current()?.respondToApproval(approved);
	}

	contextChanged(label: string): void {
		this.current()?.contextChanged(label);
	}

	async addSelection(): Promise<boolean> {
		const current = this.current() ?? (await this.openChat());
		return current.addSelection();
	}

	async addTerminal(): Promise<boolean> {
		const current = this.current() ?? (await this.openChat());
		return current.addTerminal();
	}

	async addTests(): Promise<number> {
		const current = this.current() ?? (await this.openChat());
		return current.addTests();
	}

	get contextCount(): number {
		return this.current()?.contextCount ?? 0;
	}

	skillsChanged(items: SkillListResult["skills"]): void {
		for (const controller of this.panels.values()) {
			controller.updateSkills(items);
		}
	}

	modelChanged(): void {
		for (const controller of this.panels.values()) controller.modelChanged();
	}

	modelsChanged(): void {
		for (const controller of this.panels.values()) controller.modelsChanged();
	}

	/** The business window shows a failed start inside every open chat until it is fixed. */
	private startupFailure?: Parameters<ChatView["onStartupFailure"]>[0];

	onStartupFailure(info: Parameters<ChatView["onStartupFailure"]>[0]): void {
		this.startupFailure = info;
		for (const controller of this.panels.values())
			controller.onStartupFailure(info);
	}

	/** How many chats are open in this window. */
	openChatCount(): number {
		return this.panels.size;
	}

	/** True when a chat is open to show it; otherwise the caller needs another way. */
	hasOpenChat(): boolean {
		return this.panels.size > 0;
	}

	onConnectionStatus(status: DaemonStatus, detail?: string): void {
		if (status !== "connected") ChatView.clearTranscriptCache(this.daemon);
		const wasDown = this.connection !== "connected";
		this.connection = status;
		this.connectionDetail = detail;
		// A dropped connection does not end a run: the shared daemon keeps
		// working. Settle a chat only once the daemon can say it is not running
		// it, or when the connection is given up on.
		if (status === "disconnected" || (status === "connected" && wasDown))
			void this.settleLostRuns();
		// A connection can drop and return inside the client without this window
		// seeing a down state; whatever it missed meanwhile may include an end.
		if (status === "connected") void this.reconcileRunning(true);
		for (const controller of this.panels.values()) {
			controller.onConnectionStatus(status, detail);
		}
		this.refreshStatus();
		void this.refreshLauncher();
	}

	/**
	 * Settles chats this window shows as running that the daemon does not have
	 * running: their end never reached us (a dropped event, a connection that
	 * flickered inside the client, an event from another run). The chat row says
	 * what the saved session says happened, not "Starting…".
	 */
	private async reconcileRunning(afterReconnect = false): Promise<void> {
		if (this.reconciling || !this.daemon.running) return;
		const now = Date.now();
		const candidates = [...this.agentStates.entries()].filter(
			([, state]) =>
				state.status === "running" &&
				(afterReconnect || needsDaemonCheck(state, now)),
		);
		if (!candidates.length) return;
		this.reconciling = true;
		try {
			// One list refresh for every candidate, not one full chat each.
			await this.refreshSessionsCache().catch(() => undefined);
			for (const [sessionId, state] of candidates) {
				let active: boolean;
				try {
					active = (await this.daemon.sessionActivity(sessionId)).active;
				} catch {
					continue;
				}
				// One "no" can race a run that is just starting; two do not.
				if (!this.idleStreaks.note(sessionId, active, afterReconnect ? 1 : 2))
					continue;
				await this.settleFromDaemon(sessionId, state);
			}
		} finally {
			this.reconciling = false;
		}
	}

	private async settleFromDaemon(
		sessionId: string,
		state: AgentWorkspaceState,
	): Promise<void> {
		const current = this.agentStates.get(sessionId);
		if (!current || current.status !== "running") return;
		// The cache (refreshed once by the caller) has each chat's last run; the
		// whole transcript is never needed just to word the outcome.
		const session = this.sessionsCache.find((item) => item.id === sessionId);
		const outcome = settledOutcome(session);
		const runId = state.runId;
		this.finishedRuns.add(runId);
		this.agentStates.set(sessionId, {
			...current,
			status: outcome,
			activity: undefined,
			tool: undefined,
			approval: undefined,
			updatedAt: Date.now(),
		});
		const event: AgentEvent =
			outcome === "failed"
				? {
						type: "error",
						message: "This run ended unexpectedly.",
						cancelled: true,
					}
				: { type: "done" };
		for (const controller of this.panels.values())
			controller.settleIfDaemonIdle(sessionId);
		void this.postWorkspace({
			type: "agentEvent",
			sessionId,
			runId,
			title: state.title,
			status: outcome,
			event,
			live: this.liveFields(sessionId, session),
		});
		this.refreshStatus();
		await this.refreshSessionsCache();
		void this.refreshLauncher();
	}

	/**
	 * A daemon that went away took its runs with it, and nothing will ever
	 * report their end; without this the sidebar kept them "Starting…" or
	 * "Running" for good, with no way to stop them. A run the daemon still
	 * reports as active is left alone: it outlived a dropped connection.
	 */
	private async settleLostRuns(): Promise<void> {
		for (const [sessionId, state] of [...this.agentStates]) {
			if (state.status === "completed") continue;
			// A run marked failed only because the connection dropped may be
			// running fine: ask the daemon before believing the error.
			const droppedConnection =
				state.status === "failed" &&
				/socket closed|connection|daemon stopped/i.test(state.error ?? "");
			if (state.status === "failed" && !droppedConnection) continue;
			if (this.daemon.running) {
				try {
					if ((await this.daemon.sessionActivity(sessionId)).active) {
						if (droppedConnection) {
							this.agentStates.set(sessionId, {
								...state,
								status: "running",
								error: undefined,
								activity: "Working",
							});
							this.refreshStatus();
							void this.refreshLauncher();
						}
						continue;
					}
				} catch {
					continue;
				}
			}
			if (state.status === "failed") continue;
			const message = "The agent daemon stopped, so this run ended.";
			const event: AgentEvent = { type: "error", message, cancelled: true };
			this.agentStates.set(sessionId, {
				...state,
				status: "failed",
				error: message,
				activity: undefined,
				tool: undefined,
				approval: undefined,
				clarification: undefined,
				question: undefined,
			});
			void this.postWorkspace({
				type: "agentEvent",
				sessionId,
				runId: state.runId ?? "stopped",
				title: state.title,
				status: "failed",
				event,
				live: this.liveFields(
					sessionId,
					this.sessionsCache.find((session) => session.id === sessionId),
				),
			});
		}
	}

	onUpdate(sessionId: string, runId: string, event: AgentEvent): void {
		// A closed tab's transcript cache must never outlive a new turn. Refill
		// it after completion so closing and reopening remains instant.
		ChatView.invalidateTranscript(this.daemon, sessionId);
		if (event.type === "done")
			void ChatView.warmTranscript(this.daemon, sessionId);
		this.tasks.update(sessionId, event, runId);
		this.diffs.register(sessionId, runId, event);
		for (const controller of this.panels.values()) {
			controller.onUpdate(sessionId, runId, event);
		}
		// A late event for a run that already ended (a straggling text or tool
		// event, a second start) must not make the chat look busy again: its end
		// has already been and gone, and nothing would ever clear it.
		if (isLateEventForFinishedRun(event.type, runId, this.finishedRuns)) return;
		if (event.type === "done" || event.type === "error")
			this.finishedRuns.add(runId);
		this.idleStreaks.reset(sessionId);
		const title =
			this.sessionsCache.find((session) => session.id === sessionId)?.title ||
			`Chat ${sessionId.slice(0, 6)}`;
		const previous = this.agentStates.get(sessionId);
		let status = previous?.status || "running";
		if (event.type === "approval_request") status = "waiting";
		else if (event.type === "clarification_request") status = "needs_input";
		else if (event.type === "plan_proposal") status = "needs_input";
		else if (event.type === "clarification_answer") status = "running";
		else if (event.type === "plan_decision") status = "running";
		else if (event.type === "error") status = "failed";
		else if (event.type === "done") status = "completed";
		else if (
			event.type === "run_started" ||
			event.type === "message_started" ||
			event.type === "text" ||
			event.type === "tool_request"
		) {
			if (previous?.status !== "needs_input" || previous.runId !== runId)
				status = "running";
		}
		const sameRun = previous?.runId === runId;
		const state: AgentWorkspaceState = {
			...previous,
			status,
			runId,
			title,
			updatedAt: Date.now(),
			queue: previous?.queue ?? 0,
			startedAt:
				event.type === "run_started" || !sameRun || !previous?.startedAt
					? new Date().toISOString()
					: previous.startedAt,
			editedFiles: sameRun ? previous?.editedFiles : undefined,
		};
		if (event.type === "run_started" || !sameRun) {
			state.error = undefined;
			state.question = undefined;
			state.clarification = undefined;
			state.worklog = undefined;
			state.activity = "Starting…";
			// The step clock belongs to the run: a new turn must not inherit the
			// previous turn's last tool call, or the row shows time since then.
			state.stepStartedAt = undefined;
		}
		if (event.type === "text") {
			if (state.activity !== "Writing a response")
				state.stepStartedAt = new Date().toISOString();
			state.activity = "Writing a response";
		} else if (event.type === "error") {
			state.error = event.message;
			state.activity = undefined;
		} else if (event.type === "done") state.activity = undefined;
		else if (event.type === "clarification_request") {
			state.question = event.question;
			state.clarification = {
				runId,
				requestId: event.requestId,
				text: event.question,
				options: event.options,
				...((event.questions?.length ?? 0) > 1
					? { count: event.questions?.length }
					: {}),
			};
		} else if (event.type === "clarification_answer") {
			state.question = undefined;
			state.clarification = undefined;
			state.activity = "Continuing with your answer";
		} else if (event.type === "plan_proposal") {
			// The run is paused on you, not working: the row turns amber and its
			// step timer stops instead of counting the wait as work.
			state.planRequestId = event.requestId;
			state.question = undefined;
			state.activity = "Waiting for you to review the plan";
			state.stepStartedAt = undefined;
		} else if (event.type === "plan_decision") {
			state.planRequestId = undefined;
			state.activity = undefined;
			state.stepStartedAt = new Date().toISOString();
		}
		if (event.type === "tool_request") {
			state.tool = {
				requestId: event.request.id,
				label: event.request.tool,
				status: "running",
				detail: event.reason,
			};
			state.activity = describeToolActivity(event.request);
			state.stepStartedAt = new Date().toISOString();
			state.worklog = countWorklog(state.worklog, event.request.tool);
		} else if (
			event.type === "tool_result" &&
			state.tool?.requestId === event.requestId
		) {
			state.tool = { ...state.tool, status: "completed", detail: event.result };
		} else if (event.type === "approval_request") {
			state.approval = {
				requestId: event.requestId,
				runId,
				reason: event.reason,
				effect: event.effect,
				command: event.command
					? [event.command, ...(event.args ?? [])].join(" ")
					: undefined,
				choices: event.choices,
			};
		} else if (
			event.type === "approval" &&
			state.approval?.requestId === event.requestId
		) {
			state.approval = undefined;
			if (state.diff?.requestId === event.requestId) state.diff = undefined;
		} else if (event.type === "edit_preview") {
			this.editLedger.record(sessionId, event.preview);
			state.diff = {
				requestId: event.preview.requestId,
				runId,
				path: event.preview.path,
			};
			state.editedFiles = [
				...new Set([...(state.editedFiles ?? []), event.preview.path]),
			].slice(0, 200);
		} else if (event.type === "evidence" && event.kind === "test") {
			state.test = { status: "completed", detail: event.artifact };
		} else if (event.type === "message_queued") {
			state.queue += 1;
		} else if (event.type === "message_removed") {
			state.queue = Math.max(0, state.queue - 1);
		}
		this.agentStates.set(sessionId, state);
		if (
			event.type === "edit_preview" ||
			event.type === "done" ||
			event.type === "error"
		) {
			const worktree = this.isolatedWorktree(
				this.sessionsCache.find((session) => session.id === sessionId),
			);
			if (worktree) this.worktreeChanges.invalidate(worktree.root);
		}
		this.refreshStatus();
		const agentUpdate = {
			type: "agentEvent",
			sessionId,
			runId,
			title,
			status,
			event,
			live: this.liveFields(
				sessionId,
				this.sessionsCache.find((session) => session.id === sessionId),
			),
		};
		void this.postWorkspace(agentUpdate);
		if (
			[
				"run_started",
				"done",
				"error",
				"approval_request",
				"approval",
				"clarification_request",
				"clarification_answer",
			].includes(event.type)
		)
			this.refreshTabIcons();
		if (this.reviewFollowsTile(sessionId)) MultiChatManager.review?.refresh();
		if (
			(event.type === "approval_request" ||
				event.type === "clarification_request" ||
				event.type === "error" ||
				event.type === "done") &&
			(!this.panelFor(sessionId)?.visible ||
				!(vscode.window.state?.focused ?? true))
		) {
			const verb =
				event.type === "approval_request"
					? "needs approval"
					: event.type === "clarification_request"
						? "needs input"
						: event.type === "error"
							? "failed"
							: "completed";
			void (async () => {
				// A step ending is not news, and the orchestrator's turns end all the
				// time while its steps work (it answers a check-in, it has just
				// created them): neither says "completed" until nothing is left.
				if (event.type === "done" && this.endIsNotNews(sessionId)) return;
				// The cached list already has the title. Fetching the whole chat for
				// it sent megabytes per turn end; enough of them at once got this
				// window disconnected ("daemon socket closed").
				let notificationTitle =
					this.sessionsCache
						.find((item) => item.id === sessionId)
						?.title?.trim() || title;
				if (notificationTitle === `Chat ${sessionId.slice(0, 6)}`) {
					try {
						const drafts = await this.draftStore.list();
						notificationTitle =
							drafts
								.find(
									(draft) =>
										draft.sessionId === sessionId || draft.id === sessionId,
								)
								?.title?.trim() || "Chat";
					} catch {
						notificationTitle = "Chat";
					}
				}
				const kind =
					event.type === "approval_request"
						? "approval"
						: event.type === "clarification_request"
							? "input"
							: event.type;
				const outcome =
					event.type === "done" ? this.orchestrationOutcome(sessionId) : "";
				notifyAttention({
					key: `${sessionId}:${kind}:${runId}`,
					message: outcome
						? `${notificationTitle} finished: ${outcome}.`
						: `${notificationTitle} ${verb}.`,
					urgent: event.type !== "done",
					warning: event.type === "error",
					kind: notificationKind(kind),
					open: () => void this.openSession(sessionId),
				});
			})();
		}
		void this.refreshLauncher();
		if (["run_started", "done", "error"].includes(event.type))
			void this.refreshWorkspace();
	}

	/** For an orchestrator, how its steps ended ("5 done, 1 accepted as
	 * partial, 2 merge requests"); empty for any other chat. */
	private orchestrationOutcome(sessionId: string): string {
		const parent = this.sessionsCache.find((item) => item.id === sessionId);
		if (parent?.contextMetadata?.orchestrationParent !== true) return "";
		let done = 0;
		let accepted = 0;
		let short = 0;
		let failed = 0;
		for (const step of this.sessionsCache.filter(
			(item) => item.parentSessionId === sessionId,
		)) {
			const last = step.runs.at(-1);
			const result = stepOutcome(
				step.messages,
				Boolean(last?.id) &&
					step.contextMetadata?.orchestrationAcceptedRun === last?.id,
			);
			if (last?.status !== "completed") failed += 1;
			else if (result?.accepted) accepted += 1;
			else if (result?.kind === "partial" || result?.kind === "blocked")
				short += 1;
			else done += 1;
		}
		const requests = this.orchestrationMergeRequests(sessionId).length;
		return [
			`${done} done`,
			accepted ? `${accepted} accepted as partial` : "",
			short ? `${short} did not finish` : "",
			failed ? `${failed} failed or did not start` : "",
			requests ? `${requests} merge request${requests === 1 ? "" : "s"}` : "",
		]
			.filter(Boolean)
			.join(", ");
	}

	/** A run ending that does not mean the work is finished: one step of an
	 * orchestration, or its orchestrator while a step still runs or waits. */
	private endIsNotNews(sessionId: string): boolean {
		const session = this.sessionsCache.find((item) => item.id === sessionId);
		const meta = session?.contextMetadata as
			| Record<string, unknown>
			| undefined;
		if (meta?.orchestrationChild === true) return true;
		if (meta?.orchestrationParent !== true) return false;
		return orchestrationHasLiveSteps(
			this.sessionsCache.filter((item) => item.parentSessionId === sessionId),
			(id) => this.agentStates.get(id)?.status,
		);
	}

	dispose(): void {
		this.shuttingDown = true;
		for (const tile of this.tileAttachments.values()) tile.context.dispose();
		this.tileAttachments.clear();
		this.orchestrationViews?.dispose();
		if (this.sharedSessionsRefreshTimer)
			clearTimeout(this.sharedSessionsRefreshTimer);
		if (this.changesRefreshTimer) clearTimeout(this.changesRefreshTimer);
		this.worktreeChanges.dispose();
		this.sharedSessionsWatcher?.dispose();
		this.stopEditionWatch();
		if (this.orchestrationClock) clearInterval(this.orchestrationClock);
		this.orchestrationsChanged.dispose();
		if (this.foreignTimer) clearInterval(this.foreignTimer);
		if (this.reconcileTimer) clearInterval(this.reconcileTimer);
		this.chatFoldersWatcher?.dispose();
		this.businessFoldersWatcher?.dispose();
		this.status.dispose();
		this.needStatus.dispose();
		this.providerStatus?.dispose();
		this.configurationListener?.dispose();
		for (const listener of this.reviewListeners.values()) listener.dispose();
		this.reviewListeners.clear();
		this.workLocationSubscription.dispose();
		this.stopBranchPolling();
		this.branchGate.next();
		this.branchItem.dispose();
		if (MultiChatManager.branchOwner === this)
			MultiChatManager.branchOwner = undefined;
		for (const panel of this.panels.keys()) panel.dispose();
		this.workspacePanel?.dispose();
	}

	async restoreDraftPanels(): Promise<void> {
		const drafts = await this.draftStore.list();
		for (const draft of drafts.filter((item) => item.open)) {
			// The editor restores background webview tabs lazily: their serializer may
			// not run until selected. A bound-controller check alone misses those
			// already-visible tabs and creates a second tab for each on startup.
			const tabTitle = chatTabTitle(draft);
			if (
				vscode.window.tabGroups.all.some((group) =>
					group.tabs.some(
						(tab) =>
							tab.label === tabTitle &&
							tab.input instanceof vscode.TabInputWebview &&
							tab.input.viewType === MultiChatManager.panelType,
					),
				)
			)
				continue;
			if (
				[...this.panels.values()].some(
					(item) =>
						item.draftId === draft.id ||
						(draft.sessionId && item.boundSessionId === draft.sessionId),
				)
			)
				continue;
			await this.openDraft(draft, {
				column: draft.viewColumn as vscode.ViewColumn | undefined,
				preserveFocus: true,
			});
		}
	}

	/** Remove tabs left by older startup restores without conflating distinct
	 * conversations that happen to have the same title. */
	async pruneDuplicateRestoredTabs(): Promise<void> {
		const drafts = await this.draftStore.list();
		const expected = new Map<string, Set<string>>();
		for (const draft of drafts) {
			const title = chatTabTitle(draft);
			const ids = expected.get(title) ?? new Set<string>();
			ids.add(draft.sessionId ?? draft.id);
			expected.set(title, ids);
		}
		const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
		for (const [title, ids] of expected) {
			const count = ids.size;
			const matching = tabs.filter((tab) => tab.label === title);
			if (matching.length <= count) continue;
			const keep = new Set(matching.filter((tab) => tab.isActive).slice(0, 1));
			for (const tab of matching) {
				if (keep.size >= count) break;
				keep.add(tab);
			}
			await vscode.window.tabGroups.close(
				matching.filter((tab) => !keep.has(tab)),
			);
		}
	}

	private createController(draft: DraftChatState): ChatView {
		const controller = new ChatView(
			this.extensionUri,
			this.daemon,
			new ContextCollector(draft.context ?? []),
			this.tasks,
			this.diffs,
			draft,
			this.draftStore,
			(source, sideChat) => this.openDraftFork(source, sideChat),
			(boundDraft) => {
				const folderRoot = this.folderRoot();
				if (boundDraft.sessionId && folderRoot) {
					try {
						bindDraftChatFolder(
							folderRoot,
							boundDraft.id,
							boundDraft.sessionId,
						);
					} catch (error) {
						this.output?.appendLine(
							`[chat folders] Could not carry draft placement forward: ${String(error)}`,
						);
					}
				}
				void Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
			},
			(targetId, sourceId) => this.attachChatAsContext(targetId, sourceId),
			(action, targetId, attachmentId, sourceId) =>
				this.manageAttachedChat(action, targetId, attachmentId, sourceId),
			(boundDraft, prompt, runId) =>
				this.suggestFirstPromptFolder(boundDraft, prompt, runId),
			(boundDraft, folderId, undo) =>
				this.changeSuggestedFolder(boundDraft, folderId, undo),
			false,
		);
		// A chat opened during a failed start shows it too.
		if (this.startupFailure) controller.onStartupFailure(this.startupFailure);
		return controller;
	}

	private async suggestFirstPromptFolder(
		draft: DraftChatState,
		prompt: string,
		runId: string,
	): Promise<
		| {
				folderId: string;
				name: string;
				autoFiled: boolean;
				autoFileEnabled: boolean;
		  }
		| undefined
	> {
		const root = this.folderRoot();
		if (!root || !this.daemon.running) return undefined;
		const layout = readChatFolders(root);
		const sessionId = draft.sessionId ?? draft.id;
		if (
			!layout.folders.length ||
			layout.membership[sessionId] ||
			layout.membership[draft.id]
		)
			return undefined;
		const drafts = await this.draftStore.list();
		const folders = layout.folders.slice(0, 50).map((folder) => ({
			id: folder.id,
			name: folder.name.slice(0, 100),
			parentName: layout.folders
				.find((parent) => parent.id === folder.parentId)
				?.name.slice(0, 100),
			recentTitles: drafts
				.filter(
					(item) =>
						layout.membership[item.sessionId ?? item.id] === folder.id &&
						item.id !== draft.id,
				)
				.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
				.slice(0, 3)
				.map((item) => item.title.slice(0, 100)),
		}));
		const result = await this.daemon.suggestChatFolder({
			prompt: prompt.slice(0, 4_000),
			folders,
			sessionId,
			runId,
		});
		if (!result.folderId || result.confidence < 0.65) return undefined;
		const selected = folders.find((folder) => folder.id === result.folderId);
		if (!selected) return undefined;
		const latest = readChatFolders(root);
		if (
			!latest.folders.some((folder) => folder.id === selected.id) ||
			latest.membership[sessionId] ||
			latest.membership[draft.id]
		)
			return undefined;
		const autoFileEnabled = vscode.workspace
			.getConfiguration("hitchquill.chatFolders")
			.get<boolean>("autoFileHighConfidence", false);
		const autoFiled =
			autoFileEnabled &&
			result.confidence >= 0.93 &&
			(await this.changeSuggestedFolder(draft, selected.id, false));
		return {
			folderId: selected.id,
			name: selected.name,
			autoFiled,
			autoFileEnabled,
		};
	}

	private async changeSuggestedFolder(
		draft: DraftChatState,
		folderId: string,
		undo: boolean,
	): Promise<boolean> {
		const root = this.folderRoot();
		if (!root) return false;
		const layout = readChatFolders(root);
		const sessionId = draft.sessionId ?? draft.id;
		const current = layout.membership[sessionId] ?? layout.membership[draft.id];
		if (undo ? current !== folderId : Boolean(current)) return false;
		if (!undo && !layout.folders.some((folder) => folder.id === folderId))
			return false;
		moveChatSession(root, sessionId, undo ? undefined : folderId);
		this.sessions.refreshFolders();
		await this.refreshLauncher();
		return true;
	}

	private async openDraftFork(
		source: DraftChatState,
		sideChat: boolean,
	): Promise<void> {
		const title = `${sideChat ? "Side chat" : "Fork"} · ${source.title}`;
		// Asking again for one nobody has typed in yet opens that one.
		const unused = (await this.draftStore.list()).find(
			(item) =>
				item.forkedFromDraftId === source.id &&
				!item.sessionId &&
				item.title === title &&
				!item.composer.trim() &&
				JSON.stringify(item.history) === JSON.stringify(source.history),
		);
		if (unused) {
			await this.openDraft(unused, { column: vscode.ViewColumn.Beside });
			return;
		}
		const fork = await this.draftStore.create({
			title,
			model: source.model,
			profile: source.profile,
			mode: source.mode,
			composer: source.composer,
			history: source.history,
			context: source.context,
			forkedFromDraftId: source.id,
			viewColumn: vscode.ViewColumn.Beside,
		});
		await this.openDraft(fork, { column: vscode.ViewColumn.Beside });
		await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
	}

	private bind(panel: vscode.WebviewPanel, controller: ChatView): void {
		panel.title = chatTabTitle(controller.state);
		controller.resolveWebviewPanel(panel);
		this.panels.set(panel, controller);
		this.activePanel = panel;
		this.refreshBranchItem();
		this.applyTabIcon(panel, controller);
		this.reviewListeners.get(controller)?.dispose();
		this.reviewListeners.set(
			controller,
			controller.onDidChangeReview(() => {
				this.applyTabIcon(panel, controller);
				if (controller === this.current()) MultiChatManager.review?.refresh();
			}),
		);
		if (panel.active) this.followChat(controller);
		panel.onDidChangeViewState(({ webviewPanel }) => {
			if (webviewPanel.active) {
				this.activePanel = webviewPanel;
				this.followChat(controller);
			}
			this.refreshBranchItem();
			const current = this.panels.get(webviewPanel);
			if (current && webviewPanel.viewColumn) {
				void this.draftStore.update(current.draftId, {
					viewColumn: webviewPanel.viewColumn,
				});
			}
		});
		panel.onDidDispose(() => {
			const closed = this.panels.get(panel);
			this.panels.delete(panel);
			if (closed) {
				this.reviewListeners.get(closed)?.dispose();
				this.reviewListeners.delete(closed);
				if (MultiChatManager.review?.followedKey === closed.draftId)
					this.followActiveChat();
			}
			if (closed?.isBound && !closed.isRunning)
				void ChatView.warmTranscript(this.daemon, closed.id);
			closed?.dispose();
			if (this.activePanel === panel) this.activePanel = undefined;
			this.refreshBranchItem();
			// panelFor() no longer finds this panel the instant it's removed
			// from `this.panels` above, so the sidebar can already show this
			// chat as closed right now -- refresh immediately instead of
			// waiting on finalizeClosedDraft()'s own persisted writes first.
			// An untouched draft's actual removal from the list still lands
			// a moment later, once that finishes and refreshes again.
			void this.refreshLauncher();
			void this.refreshWorkspace();
			if (
				closed &&
				!this.shuttingDown &&
				![...this.panels.values()].some(
					(item) =>
						item.draftId === closed.draftId ||
						(closed.boundSessionId &&
							item.boundSessionId === closed.boundSessionId),
				)
			) {
				void this.finalizeClosedDraft(closed.draftId).then(() => {
					void this.refreshLauncher();
					void this.refreshWorkspace();
				});
			}
		});
	}

	/** Untouched drafts (never bound, never typed in, no history) are purged
	 * on close instead of lingering forever in the launcher/workspace lists. */
	private async finalizeClosedDraft(draftId: string): Promise<void> {
		if (this.hiddenDeletionIds.has(draftId)) return;
		const draft = await this.draftStore.get(draftId);
		const untouched =
			draft &&
			!draft.sessionId &&
			!draft.composer.trim() &&
			draft.history.length === 0;
		if (untouched) {
			this.closedSessions = this.closedSessions.filter(
				(item) => item !== draftId,
			);
			// Its Grid tile stays: a tab closed by quitting is restored (and
			// its draft recreated) on the next launch.
			await this.draftStore.remove(draftId);
			return;
		}
		if (!this.closedSessions.includes(draftId)) {
			this.closedSessions.unshift(draftId);
		}
		await this.draftStore.close(draftId);
	}

	// ---------------------------------------------------------------------
	// Review panel and chat editor chrome.

	/** Review follows the chat editor you're in. */
	/** A failed chat counts as "needs you" until you have seen it. Opening or
	 * switching to it is seeing it; without this the badge on the Chats icon
	 * stayed lit for a failure you were already looking at. */
	private markFailureSeen(sessionId: string | undefined): void {
		if (!sessionId) return;
		if (this.agentStates.get(sessionId)?.status !== "failed") return;
		void this.dismissFailures([sessionId]);
	}

	private followChat(controller: ChatView): void {
		this.activeOrchestration = undefined;
		this.markFailureSeen(controller.boundSessionId);
		const changed = MultiChatManager.review?.followedKey !== controller.draftId;
		MultiChatManager.review?.follow(this.chatReviewSource(controller), false);
		// The Chats list highlights the chat in the active editor.
		if (changed) void this.refreshLauncher();
	}

	/** After the followed chat or the grid closes, follow what's left. */
	private followActiveChat(): void {
		if (this.workspacePanel?.active) {
			this.followFocusedTile();
			return;
		}
		// An orchestration's tab in front keeps Review on what it made.
		const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
		if (
			this.activeOrchestration &&
			input instanceof vscode.TabInputWebview &&
			input.viewType.endsWith("hitchquill.orchestration")
		) {
			MultiChatManager.review?.follow(
				this.orchestrationReviewSource(this.activeOrchestration),
			);
			return;
		}
		const controller = this.current();
		MultiChatManager.review?.follow(
			controller ? this.chatReviewSource(controller) : undefined,
			false,
		);
	}

	/** On the grid, Review follows the focused tile ("Following: …"). */
	private followFocusedTile(): void {
		const id = this.focusedTileId;
		const changed = MultiChatManager.review?.followedKey !== `tile:${id}`;
		MultiChatManager.review?.follow(
			id ? this.tileReviewSource(id) : undefined,
			true,
		);
		if (changed) void this.refreshLauncher();
	}

	private reviewFollowsTile(sessionId: string): boolean {
		const key = MultiChatManager.review?.followedKey;
		if (!key?.startsWith("tile:")) return false;
		const id = key.slice(5);
		return (
			id === sessionId ||
			this.workspaceItems.some(
				(item) => item.id === id && item.sessionId === sessionId,
			)
		);
	}

	/**
	 * The merge requests an orchestration made: the ones its steps opened and the
	 * ones named in what they and the orchestrator wrote, which the orchestrator's
	 * own chat never ran a command for. Without these the Changes tab of the
	 * orchestrator said "nothing to review" about work that was all in merge
	 * requests.
	 */
	private orchestrationMergeRequests(parentSessionId: string) {
		const members = this.sessionsCache.filter(
			(session) =>
				session.id === parentSessionId ||
				session.parentSessionId === parentSessionId,
		);
		const found = new Map<
			string,
			NonNullable<ReturnType<typeof parseMergeRequestUrl>>
		>();
		const note = (url: string) => {
			const parsed = parseMergeRequestUrl(url);
			if (parsed && !found.has(parsed.url)) found.set(parsed.url, parsed);
		};
		for (const session of members) {
			for (const url of createdMergeRequests(session.messages)) note(url);
			for (const message of session.messages)
				if (message.role === "assistant" && message.content)
					for (const match of message.content.matchAll(
						/https?:\/\/[^\s)>\]]+\/-\/merge_requests\/\d+/g,
					))
						note(match[0]);
		}
		return [...found.values()].map((ref) => ({
			url: ref.url,
			iid: ref.iid,
			label: ref.label,
		}));
	}

	/** An orchestrator's own review also lists what its orchestration made. */
	private withOrchestrationMergeRequests(
		snapshot: ReviewSnapshot | undefined,
	): ReviewSnapshot | undefined {
		const id = snapshot?.sessionId;
		if (!snapshot || !id) return snapshot;
		// The orchestrator's chat, or the chat the orchestration was started from.
		const orchestrators = this.sessionsCache.filter(
			(session) =>
				session.contextMetadata?.orchestrationParent === true &&
				(session.id === id ||
					(
						session.contextMetadata?.orchestrationOrigin as
							| { sessionId?: unknown }
							| undefined
					)?.sessionId === id),
		);
		if (!orchestrators.length) return snapshot;
		const merged = new Map(
			(snapshot.mergeRequests ?? []).map((item) => [item.url, item]),
		);
		for (const orchestrator of orchestrators)
			for (const item of this.orchestrationMergeRequests(orchestrator.id))
				if (!merged.has(item.url)) merged.set(item.url, item);
		return merged.size
			? { ...snapshot, mergeRequests: [...merged.values()] }
			: snapshot;
	}

	private chatReviewSource(controller: ChatView, key = controller.draftId) {
		const source: ReviewSource = {
			key,
			snapshot: () => {
				const merged = this.withOrchestrationMergeRequests(
					controller.reviewSnapshot(),
				);
				if (!merged?.mergeRequests?.length) return merged;
				const kept = merged.mergeRequests.filter(
					(item) => !controller.isMergeRequestDismissed(item.url),
				);
				return kept.length === merged.mergeRequests.length
					? merged
					: { ...merged, mergeRequests: kept.length ? kept : undefined };
			},
			onDidChange: controller.onDidChangeReview,
			act: (action) => this.reviewAct(controller, action),
		};
		return source;
	}

	private tileReviewSource(id: string): ReviewSource {
		const key = `tile:${id}`;
		const open = () => {
			const panel = this.panelFor(id);
			return panel ? this.panels.get(panel) : undefined;
		};
		const controller = open();
		if (controller) {
			const source = this.chatReviewSource(controller, key);
			return {
				...source,
				act: (action) =>
					action.type === "focusChat" ? this.focusTile(id) : source.act(action),
			};
		}
		return {
			key,
			snapshot: () => {
				const live = open();
				return live ? live.reviewSnapshot() : this.hostReviewSnapshot(id);
			},
			act: async (action) => {
				if (action.type === "focusChat") return this.focusTile(id);
				// A tile has no chat editor behind it: open the chat, then act
				// there so every flow (commit, undo, MR) is the chat's own.
				const live =
					open() ?? (await this.openChat(id, { preserveFocus: false }));
				if (action.type !== "openChat") await this.reviewAct(live, action);
			},
		};
	}

	/** Review's identity header on the grid: bring the grid forward and
	 * focus the tile it is showing. */
	private async focusTile(id: string): Promise<void> {
		this.workspacePanel?.reveal(this.workspacePanel.viewColumn);
		await this.postWorkspace({ type: "highlightTile", id });
	}

	/** Review for a grid tile with no chat editor: what the host knows. */
	private hostReviewSnapshot(id: string): ReviewSnapshot | undefined {
		const item = this.workspaceItems.find(
			(candidate) => candidate.id === id || candidate.sessionId === id,
		);
		if (!item) return undefined;
		const sessionId =
			typeof item.sessionId === "string"
				? item.sessionId
				: item.draft || item.subagent
					? undefined
					: String(item.id);
		const session = sessionId
			? this.sessionsCache.find((candidate) => candidate.id === sessionId)
			: undefined;
		const worktree = this.isolatedWorktree(session);
		const files = sessionId ? this.editLedger.files(sessionId) : [];
		const changes = item.changes as ChangeTotals | undefined;
		const folderStore = this.folderRoot();
		const folder = folderStore
			? readChatFolders(folderStore).folders.find(
					(candidate) => candidate.id === item.folderId,
				)?.name
			: undefined;
		const status = String(item.status ?? "idle");
		return {
			key: String(item.id),
			sessionId,
			title: String(item.title || "Chat"),
			folder,
			state: reviewState(status),
			worktree: worktree?.root ?? (item.worktreePath as string | undefined),
			repoRoot: this.sessions.repoRoot,
			changes: {
				scope: "this chat",
				added:
					changes?.added ?? files.reduce((sum, file) => sum + file.added, 0),
				deleted:
					changes?.deleted ??
					files.reduce((sum, file) => sum + file.deleted, 0),
				files,
			},
			lastRunId: session?.runs.at(-1)?.id,
			model: typeof item.model === "string" ? item.model : undefined,
			mode: typeof item.mode === "string" ? item.mode : undefined,
		};
	}

	private async reviewAct(
		controller: ChatView,
		action: ReviewAction,
	): Promise<void> {
		switch (action.type) {
			case "openDiff":
				return controller.openFileDiff(action.path);
			case "openFile":
				return controller.openFile(action.path);
			case "scope":
				return controller.setReviewScope(action.scope);
			case "openProcess":
				return controller.openProcess(action.id);
			case "stopWorker":
				return controller.stopWorker(action.id);
			case "dismissWorker":
				return controller.dismissWorker(action.id);
			case "dismissFinishedWorkers":
				return controller.dismissFinishedWorkers(action.kind);
			case "stopAllWorkers":
				return controller.stopAllWorkers(action.kind);
			case "messageWorker":
				return controller.messageWorker(action.id, action.text);
			case "openWorker":
				return controller.openWorker(action.id);
			case "ciJob":
				return controller.runCiJob(action);
			case "ciExpand":
				return controller.showPipeline(action.url);
			case "openBrowser":
				// The Browser tab: an address typed there, or a server this chat started.
				await vscode.commands.executeCommand(
					"hitchquill.openBrowser",
					action.url,
				);
				return;
			case "removeServer":
				return controller.removeServer(action.url);
			case "removeMergeRequest":
				return controller.removeMergeRequest(action.url);
			case "editJiraTicket":
				await vscode.commands.executeCommand(
					"hitchquill.editJiraTicket",
					action.key,
					action.url,
				);
				return;
			case "openDeliverable":
				return controller.openDeliverable(action.id);
			case "revealDeliverable":
				return controller.revealDeliverable(action.id);
			case "publishDeliverable":
				return controller.publishDeliverable(action.id);
			case "copyDeliverableLink":
				return controller.copyDeliverableLink(action.id);
			case "openDeliverableLink":
				return controller.openDeliverableLink(action.id);
			case "deleteDeliverable":
				return controller.deleteDeliverable(action.id, action.page);
			case "openChangesTab":
				return controller.openChangesTab();
			case "openChat":
			case "focusChat": {
				const panel = [...this.panels].find(
					([, candidate]) => candidate === controller,
				)?.[0];
				panel?.reveal(panel.viewColumn);
				controller.focus();
				return;
			}
		}
	}

	/** Tab icon: a state dot (running accent, waiting amber, failed red,
	 * done and idle rings). */
	private applyTabIcon(panel: vscode.WebviewPanel, controller: ChatView): void {
		let state: ReviewState;
		try {
			state = controller.reviewSnapshot().state;
		} catch {
			const id = controller.boundSessionId;
			state = reviewState(
				id
					? (this.agentStates.get(id)?.status ??
							this.sessionsCache
								.find((session) => session.id === id)
								?.runs.at(-1)?.status)
					: undefined,
			);
		}
		if (this.tabStates.get(panel) === state) return;
		this.tabStates.set(panel, state);
		panel.iconPath = vscode.Uri.joinPath(
			this.extensionUri,
			"media",
			"tab",
			`${state}.svg`,
		);
	}

	private refreshTabIcons(): void {
		for (const [panel, controller] of this.panels)
			this.applyTabIcon(panel, controller);
	}

	private hasTileAttachments(sessionId: string): boolean {
		const entry = this.tileAttachments.get(sessionId);
		return Boolean(
			entry && (entry.context.count > 0 || entry.images.attachments.length > 0),
		);
	}

	private tileCollectors(sessionId: string): TileCollectors {
		let entry = this.tileAttachments.get(sessionId);
		if (!entry) {
			entry = { context: new ContextCollector(), images: new ImageCollector() };
			this.tileAttachments.set(sessionId, entry);
		}
		return entry;
	}

	/** What a tile's composer shows under its box: a chip for each attachment and
	 * for each file that could not be attached, with the reason. */
	private async postTileAttachments(sessionId: string): Promise<void> {
		const entry = this.tileAttachments.get(sessionId);
		await this.postWorkspace({
			type: "tileAttachments",
			sessionId,
			items: [
				...(entry?.images.attachments ?? []).map((image) => ({
					id: image.id,
					kind: "image",
					label: image.name || "Pasted image",
				})),
				...(entry?.context.attachments ?? []).map((attachment) => ({
					id: attachment.id,
					kind: attachment.kind,
					label: attachment.label,
				})),
			],
			failures: (entry?.context.failures ?? []).map((failure) => ({
				id: failure.id,
				label: failure.label,
				reason: failure.reason,
			})),
		});
	}

	/** The tile's "add a chat" button: pick one of the other chats, as the
	 * sidebar lists them (saved and unsent), and attach it as context, the same
	 * as dragging it onto the tile. */
	private async chooseChatToAttach(targetId: string): Promise<void> {
		await this.refreshSessionsCache().catch(() => false);
		const drafts = await this.draftStore.list();
		const own = new Set<string>([targetId, ...this.hiddenDeletionIds]);
		for (const draft of drafts)
			if (draft.id === targetId || draft.sessionId === targetId) {
				own.add(draft.id);
				if (draft.sessionId) own.add(draft.sessionId);
			}
		const covered = new Set(
			drafts.map((draft) => draft.sessionId).filter(Boolean),
		);
		const chats = chatsToAttach(
			[
				...drafts.map((draft) => ({
					id: draft.id,
					title: draft.title,
					updatedAt: draft.updatedAt,
				})),
				...this.sessionsCache
					.filter((session) => !covered.has(session.id))
					.map((session) => ({
						id: session.id,
						title: session.title,
						updatedAt: session.updatedAt,
					})),
			],
			own,
		);
		if (!chats.length) {
			void vscode.window.showInformationMessage(
				"There are no other chats to add yet.",
			);
			return;
		}
		const picked = await showQuickPick(
			chats.map((chat) => ({
				label: chat.title,
				description: ageLabel(chat.updatedAt),
				id: chat.id,
			})),
			{
				title: "Add a chat as context",
				placeHolder: "Search your chats",
				matchOnDescription: true,
			},
		);
		if (picked) await this.attachChatAsContext(targetId, picked.id);
	}

	/** Attach, pick or remove from a grid tile's composer. Says whether the
	 * message was one of those. */
	private async receiveTileAttachment(message: {
		type?: string;
		sessionId?: string;
		name?: string;
		dataBase64?: string;
		text?: string;
		attachmentId?: string;
		attachmentKind?: string;
	}): Promise<boolean> {
		const sessionId = message.sessionId;
		if (!sessionId) return false;
		const failImage = (
			collectors: TileCollectors,
			name: string,
			reason: string,
		) =>
			collectors.context.addFailure({
				id: `failure:image:${createHash("sha256").update(name).digest("hex").slice(0, 24)}`,
				label: name || "Image",
				path: name || "image",
				code: "image",
				reason,
			});
		if (
			message.type === "tileAttachFile" &&
			typeof message.name === "string" &&
			typeof message.dataBase64 === "string"
		) {
			const collectors = this.tileCollectors(sessionId);
			const mimeType = imageMimeType(message.name);
			if (mimeType) {
				const result = collectors.images.attachBase64(
					message.name,
					mimeType,
					message.dataBase64,
				);
				if (!result.added && result.reason)
					failImage(collectors, message.name, result.reason);
			} else if (/\.(pdf|docx?|xlsx?|pptx?)$/i.test(message.name)) {
				await collectors.context.attachDocumentBytes(
					message.name,
					Buffer.from(message.dataBase64, "base64"),
				);
			} else {
				await collectors.context.attachFileBytes(
					message.name,
					Buffer.from(message.dataBase64, "base64"),
				);
			}
			await this.postTileAttachments(sessionId);
			return true;
		}
		if (message.type === "tileChooseFiles") {
			const selected = await vscode.window.showOpenDialog({
				title: "Attach files or folders to this chat",
				canSelectFiles: true,
				canSelectFolders: true,
				canSelectMany: true,
				openLabel: "Review and Attach",
			});
			if (!selected?.length) return true;
			const collectors = this.tileCollectors(sessionId);
			const result = await collectors.context.addResourceUris(
				selected.map((uri) => uri.toString()),
				true,
			);
			// Images picked alongside files attach as images, as in the chat.
			for (const uri of result.imageUris) {
				const name = uri.path.split("/").pop() || "image";
				const mimeType = imageMimeType(uri.fsPath);
				try {
					if (!mimeType) {
						failImage(
							collectors,
							name,
							"Not attached: this image type isn't supported (use PNG, JPEG, GIF or WebP)",
						);
						continue;
					}
					const bytes = await vscode.workspace.fs.readFile(uri);
					const attached = collectors.images.attachBase64(
						name,
						mimeType,
						Buffer.from(bytes).toString("base64"),
					);
					if (!attached.added && attached.reason)
						failImage(collectors, name, attached.reason);
				} catch (error) {
					failImage(
						collectors,
						name,
						`Couldn't read: ${(error as Error).message}`,
					);
				}
			}
			await this.postTileAttachments(sessionId);
			return true;
		}
		if (message.type === "tileRemoveAttachment" && message.attachmentId) {
			const entry = this.tileAttachments.get(sessionId);
			if (message.attachmentKind === "failure")
				entry?.context.dismissFailure(message.attachmentId);
			else if (message.attachmentKind === "image")
				entry?.images.remove(message.attachmentId);
			else entry?.context.remove(message.attachmentId);
			await this.postTileAttachments(sessionId);
			return true;
		}
		return false;
	}

	/** A message typed into a grid tile: steering for a chat that is working,
	 * a new prompt for one that is not. What the tile's composer has attached,
	 * and the chats attached to it as context, go with it as in the chat. */
	private async steerFromGrid(
		sessionId: string,
		text: string,
		delivery: "next_step" | "after_run",
	): Promise<void> {
		if (!this.sessionsCache.some((session) => session.id === sessionId))
			await this.refreshSessionsCache();
		const session = this.sessionsCache.find((item) => item.id === sessionId);
		if (!session) throw new Error("Unknown HitchQuill session");
		const draft = await this.draftStore.findBySessionId(sessionId);
		const running =
			reviewState(this.agentStates.get(sessionId)?.status) === "running";
		const tile = this.tileAttachments.get(sessionId);
		const attachedChats = (draft?.context ?? []).filter(
			(attachment) => attachment.kind === "chat",
		);
		let context: ReturnType<typeof promptContextItem>[] = [];
		let failedNote = "";
		if (tile?.context.count || attachedChats.length) {
			// A collector listens to editor changes until it is disposed: this one
			// lives for the send only.
			const collector = new ContextCollector([
				...attachedChats,
				...(tile?.context.attachments ?? []),
			]);
			try {
				const resolved = await collector.resolve(this.daemon, text, {
					skipAutomaticSearch: true,
				});
				context = resolved.items.map(promptContextItem);
				if (resolved.failed.length)
					failedNote = resolved.failed
						.map((failure) => `${failure.label} (${failure.reason})`)
						.join(", ");
			} finally {
				collector.dispose();
			}
		}
		const images = tile?.images.attachments ?? [];
		await this.daemon.prompt(
			sessionId,
			text,
			context,
			session.activeModel || draft?.model || configuredModel(),
			session.activeMode || draft?.mode || "agent",
			false,
			undefined,
			randomUUID(),
			undefined,
			daemonPermissionMode(draft?.permissionMode),
			images.length ? images : undefined,
			undefined,
			running ? delivery : undefined,
		);
		// What was attached went with this message.
		if (tile) {
			tile.context.dispose();
			this.tileAttachments.delete(sessionId);
			await this.postTileAttachments(sessionId);
		}
		if (failedNote)
			void vscode.window.showWarningMessage(`Sent without ${failedNote}`);
		await this.refreshWorkspace();
	}

	/** Grid editor title actions and keybindings. */
	async gridCommand(command: string): Promise<void> {
		if (!this.workspacePanel) await this.openAgentsWorkspace();
		await this.postWorkspace({ type: "gridCommand", command });
	}

	/** Editor title actions for chat editors. */
	searchInChat(): void {
		this.current()?.searchInChat();
	}

	/** The chat in the focused editor, for a support report about it. */
	currentChatId(): string | undefined {
		return this.current()?.id || undefined;
	}

	async exportCurrentChat(): Promise<void> {
		await this.current()?.exportChat();
	}

	rememberInChat(): void {
		this.current()?.remember();
	}

	/** The composer's old branch, changes and folder chips. */
	async switchChatBranch(): Promise<void> {
		await this.current()?.switchBranch();
	}

	async openChatChanges(): Promise<void> {
		await this.current()?.openAllChanges();
	}

	async openChatFolder(): Promise<void> {
		await this.current()?.openFolder();
	}

	async openReview(): Promise<void> {
		this.followActiveChat();
		await MultiChatManager.review?.open();
	}

	private current(): ChatView | undefined {
		return (
			(this.activePanel && this.panels.get(this.activePanel)) ||
			[...this.panels.values()].at(-1)
		);
	}

	private panelFor(sessionId: string): vscode.WebviewPanel | undefined {
		return [...this.panels].find(
			([, controller]) =>
				controller.id === sessionId || controller.draftId === sessionId,
		)?.[0];
	}

	private async receiveLauncherMessage(message: {
		type?: string;
		sessionId?: string;
		sessionIds?: string[];
		viewId?: string;
		tab?: string;
		folderId?: string;
		sourceId?: string;
		focused?: boolean;
		ids?: string[];
		name?: string;
		title?: string;
		folders?: Array<{ id: string; label: string }>;
		pinned?: boolean;
	}): Promise<void> {
		if (message.type === "focusChanged") {
			this.launcherFocused = Boolean(message.focused);
			await vscode.commands.executeCommand(
				"setContext",
				"hitchquill.agentPane.focused",
				this.launcherFocused,
			);
		} else if (message.type === "new")
			await this.newChat({ column: vscode.ViewColumn.Active });
		else if (message.type === "newOrchestration")
			await this.startOrchestration();
		else if (message.type === "createFolder") {
			// The sidebar names folders in place (like a file explorer): a
			// message without a name starts that inline row; one with a name
			// creates the folder.
			const root = this.folderRoot();
			if (!root) {
				void vscode.window.showWarningMessage(
					"Open a repository to organize its HitchQuill chats into folders.",
				);
				return;
			}
			const layout = readChatFolders(root);
			const parent = message.folderId
				? layout.folders.find((folder) => folder.id === message.folderId)
				: undefined;
			if (message.folderId && !parent) return;
			const name = message.name?.trim();
			if (!name) {
				await this.beginSidebarEdit({
					kind: "newFolder",
					parentId: parent?.id,
				});
				return;
			}
			const clash = chatFolderNameClash(layout.folders, name, parent?.id);
			if (clash) {
				await this.postInlineError(
					{ kind: "newFolder", parentId: parent?.id, value: name },
					clash,
				);
				return;
			}
			try {
				createChatFolder(root, name, parent?.id);
				this.sessions.refreshFolders();
				await this.refreshLauncher();
			} catch (error) {
				await this.postInlineError(
					{ kind: "newFolder", parentId: parent?.id, value: name },
					`Could not create the folder: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		} else if (message.type === "renameFolder" && message.folderId) {
			const root = this.folderRoot();
			if (!root) return;
			const layout = readChatFolders(root);
			const folder = layout.folders.find(
				(item) => item.id === message.folderId,
			);
			if (!folder) return;
			const name = message.name?.trim();
			if (!name) {
				await this.beginSidebarEdit({ kind: "renameFolder", id: folder.id });
				return;
			}
			if (name === folder.name) return;
			const clash = chatFolderNameClash(
				layout.folders,
				name,
				folder.parentId,
				folder.id,
			);
			if (clash) {
				await this.postInlineError(
					{ kind: "renameFolder", id: folder.id, value: name },
					clash,
				);
				return;
			}
			try {
				renameChatFolder(root, folder.id, name);
				this.sessions.refreshFolders();
				await this.refreshLauncher();
			} catch (error) {
				await this.postInlineError(
					{ kind: "renameFolder", id: folder.id, value: name },
					`Could not rename the folder: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		} else if (message.type === "deleteFolder" && message.folderId) {
			const root = this.folderRoot();
			if (!root) return;
			const folder = readChatFolders(root).folders.find(
				(item) => item.id === message.folderId,
			);
			if (!folder) return;
			const choice = await showModalWarning(
				`Delete folder “${folder.name}” and its subfolders? Chats will become unfiled.`,
				{ modal: true },
				"Delete Folder",
			);
			if (choice !== "Delete Folder") return;
			try {
				deleteChatFolder(root, folder.id);
				this.sessions.refreshFolders();
				await this.refreshLauncher();
			} catch (error) {
				void vscode.window.showErrorMessage(
					`Could not delete folder: ${String(error)}`,
				);
			}
		} else if (message.type === "moveFolder" && message.folderId) {
			const root = this.folderRoot();
			if (!root) return;
			try {
				moveChatFolder(root, message.folderId, message.sourceId);
				this.sessions.refreshFolders();
				await this.refreshLauncher();
			} catch (error) {
				void vscode.window.showErrorMessage(
					`Could not move folder: ${String(error)}`,
				);
			}
		} else if (message.type === "pinChat" && message.sessionId) {
			await this.setChatPinned(message.sessionId, message.pinned === true);
		} else if (message.type === "pickFolderForChat" && message.sessionId) {
			const folders = Array.isArray(message.folders) ? message.folders : [];
			const picked = await showQuickPick(
				folders.map((folder: { id: string; label: string }) => ({
					label: folder.label,
					folderId: folder.id,
				})),
				{ placeHolder: "Move chat to folder", matchOnDescription: true },
			);
			if (picked)
				await this.receiveLauncherMessage({
					type: "moveChatToFolder",
					sessionId: message.sessionId,
					folderId: picked.folderId,
				});
		} else if (
			message.type === "pickFolderForChats" &&
			Array.isArray(message.sessionIds)
		) {
			const folders = Array.isArray(message.folders) ? message.folders : [];
			const picked = await showQuickPick(
				[
					{ label: "Unfiled (top level)", folderId: undefined },
					...folders.map((folder: { id: string; label: string }) => ({
						label: folder.label,
						folderId: folder.id,
					})),
				],
				{
					placeHolder: `Move ${message.sessionIds.length} chats to folder`,
					matchOnDescription: true,
				},
			);
			if (picked)
				await this.receiveLauncherMessage({
					type: "moveChatsToFolder",
					sessionIds: message.sessionIds,
					folderId: picked.folderId,
				});
		} else if (
			message.type === "moveChatsToFolder" &&
			Array.isArray(message.sessionIds)
		) {
			const root = this.folderRoot();
			if (!root) return;
			const drafts = await this.draftStore.list();
			let failed = 0;
			for (const requested of message.sessionIds) {
				if (typeof requested !== "string") continue;
				const draft = drafts.find((item) => item.id === requested);
				const sessionId = draft?.sessionId ?? draft?.id ?? requested;
				if (
					!draft &&
					!this.sessionsCache.some((item) => item.id === sessionId) &&
					!this.foreignChat(sessionId)
				)
					continue;
				try {
					moveChatSession(root, sessionId, message.folderId);
				} catch {
					failed++;
				}
			}
			this.sessions.refreshFolders();
			await this.refreshLauncher();
			if (failed)
				void vscode.window.showErrorMessage(
					`Could not move ${failed} chat${failed === 1 ? "" : "s"}.`,
				);
		} else if (
			message.type === "deleteChats" &&
			Array.isArray(message.sessionIds)
		) {
			const ids: string[] = message.sessionIds.filter(
				(id: unknown): id is string => typeof id === "string",
			);
			if (!ids.length) return;
			const choice = await showModalWarning(
				`Delete ${ids.length} chat${ids.length === 1 ? "" : "s"}?`,
				{
					modal: true,
					detail:
						"Side chats and forks made from them are deleted too. You can undo the last one for 30 seconds.",
				},
				"Delete",
			);
			if (choice !== "Delete") return;
			for (const id of ids) {
				const other = this.foreignChat(id);
				if (other) await this.deleteForeignChat(other);
				else await this.deleteChat(id);
			}
		} else if (message.type === "moveChatToFolder" && message.sessionId) {
			const root = this.folderRoot();
			if (!root) return;
			// Another city's chat stays in its own city's list.
			if (this.byCity() && this.foreignChat(message.sessionId)) return;
			const drafts = await this.draftStore.list();
			const draft = drafts.find((item) => item.id === message.sessionId);
			const sessionId = draft?.sessionId ?? draft?.id ?? message.sessionId;
			if (
				!draft &&
				!this.sessionsCache.some((item) => item.id === sessionId) &&
				!this.foreignChat(sessionId)
			)
				return;
			try {
				moveChatSession(root, sessionId, message.folderId);
				this.sessions.refreshFolders();
				await this.refreshLauncher();
			} catch (error) {
				void vscode.window.showErrorMessage(
					`Could not move chat: ${String(error)}`,
				);
			}
		} else if (message.type === "newChatInCity") {
			// A city's own New chat in the central list (Personal: no project).
			const key = (message as { key?: unknown }).key;
			if (typeof key === "string") await cityLink()?.newChatIn(key, "");
		} else if (message.type === "newSide") await this.openToSide();
		else if (message.type === "workspace" || message.type === "board")
			await this.openAgentsWorkspace();
		else if (message.type === "library") await this.openLibrary(message.tab);
		else if (message.type === "orchestrationBoard")
			await this.openNavigatorBoard();
		else if (message.type === "openNavigator") await this.openNavigator();
		else if (message.type === "toggleSidebar")
			await vscode.commands.executeCommand(
				"workbench.action.toggleSidebarVisibility",
			);
		else if (message.type === "ready") {
			await this.refreshLauncher();
			await this.flushSidebarEdit();
		} else if (message.type === "renameChat" && message.sessionId) {
			const other = this.foreignChat(message.sessionId);
			if (other)
				await this.withForeignManager(other, (manager) =>
					manager.renameChat(other.id, message.title),
				);
			else await this.renameChat(message.sessionId, message.title);
		} else if (message.type === "newChatInFolder") {
			// "New chat here" on a folder: a new chat, filed in that folder.
			const view = await this.openChat(undefined, {
				column: vscode.ViewColumn.Active,
			});
			const root = this.sessions.repoRoot;
			if (root && message.folderId) {
				try {
					moveChatSession(root, view.draftId, message.folderId);
					this.sessions.refreshFolders();
				} catch (error) {
					void vscode.window.showErrorMessage(
						`Could not file the new chat: ${String(error)}`,
					);
				}
			}
			await this.refreshLauncher();
		} else if (message.type === "openInNewWindow" && message.sessionId) {
			// A separate window for one chat when the app supports it;
			// otherwise the closest thing, the chat beside the current one.
			const commands = await vscode.commands.getCommands(true);
			if (commands.includes("hitchquill.openChatInNewWindow"))
				await vscode.commands.executeCommand(
					"hitchquill.openChatInNewWindow",
					message.sessionId,
				);
			else await this.openToSide(message.sessionId);
		} else if (
			(message.type === "forkChat" || message.type === "exportChat") &&
			message.sessionId
		) {
			// Fork and export run in the chat itself, so they work
			// the same for drafts and saved chats.
			await this.openFromView(message.sessionId);
			const controller = [...this.panels.values()].find(
				(item) =>
					item.draftId === message.sessionId ||
					item.boundSessionId === message.sessionId ||
					item.id === message.sessionId,
			);
			if (!controller) return;
			if (message.type === "exportChat") await controller.exportChat();
			else await controller.fork();
		} else if (message.type === "reviewWorktrees")
			await vscode.commands.executeCommand(
				"hitchquill.reviewWorktreeIntegration",
			);
		else if (message.type === "dismissFailures" && message.ids?.length)
			await this.dismissFailures(message.ids);
		else if (message.type === "openOrchestration" && message.folderId) {
			const orchestrationStore = this.sessions.repoRoot;
			const folder = orchestrationStore
				? readChatFolders(orchestrationStore).folders.find(
						(item) =>
							item.id === message.folderId && item.kind === "orchestration",
					)
				: undefined;
			if (!folder) return;
			this.openOrchestrationView(folder.id);
		} else if (message.type === "openOrchestrationOnGrid" && message.folderId) {
			await this.openOrchestrationOnGrid(message.folderId);
		} else if (message.type === "open" && message.sessionId) {
			const other = this.foreignChat(message.sessionId);
			if (other)
				await this.withForeignManager(other, (manager) =>
					manager.openSession(other.id, { column: vscode.ViewColumn.Active }),
				);
			else await this.openFromView(message.sessionId);
		} else if (message.type === "side" && message.sessionId) {
			const other = this.foreignChat(message.sessionId);
			if (other)
				await this.withForeignManager(other, (manager) =>
					manager.openToSide(other.id),
				);
			else await this.openToSide(message.sessionId);
		} else if (message.type === "delete" && message.sessionId) {
			const other = this.foreignChat(message.sessionId);
			if (other) await this.deleteForeignChat(other);
			else await this.deleteChat(message.sessionId);
		} else if (
			message.type === "attachChat" &&
			message.sessionId &&
			message.sourceId
		)
			await this.attachChatAsContext(message.sessionId, message.sourceId);
		// A reliable, non-drag alternative to dragging a chat from this list
		// into the Multi-Agent Workspace panel — that drag has to cross a
		// webview boundary (this sidebar and the workspace are separate
		// webviews), and doing so with native HTML5 drag-and-drop is subject
		// to real focus-related flakiness in this environment. This instead
		// just goes through the same reliable extension-host message bridge
		// already used to add a freshly created chat to the workspace.
		else if (message.type === "addToWorkspace" && message.sessionId) {
			await this.openAgentsWorkspace();
			await this.postWorkspace({ type: "addVisible", id: message.sessionId });
			await this.refreshWorkspace();
		}
		// Clicking a chat that's already docked in the Multi-Agent Workspace
		// should take you to it there instead of opening a second, separate
		// regular editor tab for the same chat.
		else if (message.type === "focusInWorkspace" && message.sessionId) {
			await this.openAgentsWorkspace();
			await this.postWorkspace({
				type: "highlightTile",
				id: message.sessionId,
			});
		} else if (message.type === "refresh") await this.refreshLauncher();
		else if (message.type === "openTool" && message.viewId) {
			// Every tool is a tab of the Library window.
			await this.openLibrary(message.viewId.replace(/^hitchquill\./, ""));
		} else if (message.type === "businessMenu")
			await vscode.commands.executeCommand("hitchquill.businessMenu");
		else if (message.type === "settings")
			await vscode.commands.executeCommand("hitchquill.openSettings");
		else if (message.type === "restartDaemon")
			await vscode.commands.executeCommand("hitchquill.restartDaemon");
		else if (message.type === "memory")
			await vscode.commands.executeCommand("hitchquill.editMemory");
		else if (message.type === "provider")
			await vscode.commands.executeCommand("hitchquill.setupProvider");
		else if (message.type === "local")
			await vscode.commands.executeCommand("hitchquill.enableLocalMode");
	}

	private async receiveWorkspaceMessage(message: {
		type?: string;
		sessionId?: string;
		sourceId?: string;
		sessionIds?: string[];
		layout?: WorkspaceState["layout"];
		maximizedId?: string;
		tile?: TileNode;
		presets?: WorkspaceLayoutPreset[];
		runId?: string;
		requestId?: string;
		messageId?: string;
		approved?: boolean;
		approvalChoice?: "this-time" | "always" | "sandbox" | "deny";
		message?: string;
		ids?: string[];
		draftId?: string;
		text?: string;
		/** The tile's own id, when it asks to attach another chat to itself. */
		targetId?: string;
		/** A file or image pasted or dropped on a tile's composer. */
		name?: string;
		dataBase64?: string;
		/** An attachment of a tile's composer, to remove. */
		attachmentId?: string;
		/** A stalled step's Grid button: "nudge" or "restart". */
		action?: string;
		attachmentKind?: string;
		delivery?: "next_step" | "after_run";
		answer?: string;
		count?: number;
		waiting?: number;
		focusedId?: string;
		aliases?: Record<string, string>;
	}): Promise<void> {
		if (message.type === "gridCount" && typeof message.count === "number") {
			if (this.workspacePanel)
				this.workspacePanel.title = gridTitle(message.count);
			return;
		}
		if (
			message.type === "steer" &&
			message.sessionId &&
			typeof message.text === "string" &&
			(message.text.trim() || this.hasTileAttachments(message.sessionId))
		) {
			await this.steerFromGrid(
				message.sessionId,
				message.text.trim(),
				message.delivery === "after_run" ? "after_run" : "next_step",
			);
			return;
		}
		if (message.type === "tileChooseChat" && message.sessionId) {
			await this.chooseChatToAttach(message.targetId || message.sessionId);
			return;
		}
		if (message.sessionId && (await this.receiveTileAttachment(message)))
			return;
		if (
			message.type === "answer" &&
			message.sessionId &&
			message.runId &&
			message.requestId &&
			typeof message.answer === "string"
		) {
			await this.answerPendingQuestion(
				message.sessionId,
				message.runId,
				message.requestId,
				message.answer,
			);
			return;
		}
		if (
			message.type === "stepAction" &&
			message.sessionId &&
			(message.action === "nudge" || message.action === "restart")
		) {
			await this.orchestrationStepAction(
				undefined,
				message.sessionId,
				message.action,
			);
			return;
		}
		if (message.type === "focusTile") {
			// The focused tile drives the Review panel ("Following: …").
			const id = message.sessionId || message.draftId;
			this.focusedTileId = typeof id === "string" && id ? id : undefined;
			if (this.workspaceActive || this.workspacePanel?.active)
				this.followFocusedTile();
			return;
		}
		if (message.type === "clientError") {
			this.output?.appendLine(
				`[workspace] webview reported an error: ${message.message}`,
			);
			return;
		}
		if (message.type === "open" && message.sessionId) {
			// Enter or double-click on a tile: the chat opens as a tab in the
			// main window and that window takes focus.
			const sessionId = message.sessionId;
			await this.fromGrid(() => this.openFromGrid(sessionId));
		} else if (message.type === "openNavigator")
			await this.fromGrid(() => this.openNavigator());
		else if (message.type === "library") await this.openLibrary();
		else if (message.type === "reviewWorktrees")
			await this.fromGrid(() =>
				vscode.commands.executeCommand("hitchquill.reviewWorktreeIntegration"),
			);
		else if (message.type === "renameChat" && message.sessionId) {
			// Renaming happens inline in the Chats sidebar (main window).
			const sessionId = message.sessionId;
			await this.fromGrid(() => this.renameChat(sessionId));
		} else if (message.type === "dismissFailures" && message.ids?.length)
			await this.dismissFailures(message.ids);
		else if (message.type === "retry" && message.sessionId) {
			// Retry resumes an interrupted run in its own chat (in the main
			// window), so the user sees the transcript continue rather than a
			// silent background restart.
			const sessionId = message.sessionId;
			await this.fromGrid(() => this.openFromGrid(sessionId));
			const controller = [...this.panels.values()].find(
				(item) =>
					item.boundSessionId === sessionId || item.draftId === sessionId,
			);
			await controller?.resume();
		} else if (message.type === "openRun" && message.runId) {
			const runId = message.runId;
			// A sub-agent's tile opens its output tab.
			await this.fromGrid(() =>
				vscode.commands.executeCommand("hitchquill.viewTaskOutput", runId),
			);
		} else if (message.type === "side" && message.sessionId) {
			const sessionId = message.sessionId;
			await this.fromGrid(() => this.openToSide(sessionId));
		} else if (
			(message.type === "splitRight" || message.type === "splitDown") &&
			message.sessionId
		) {
			// Splits the main window's active group, never the Grid window's.
			const sessionId = message.sessionId;
			const direction = message.type === "splitRight" ? "right" : "down";
			await this.fromGrid(() => this.split(direction, sessionId));
		} else if (
			(message.type === "dock" || message.type === "restore") &&
			message.sessionId
		) {
			const sessionId = message.sessionId;
			await this.fromGrid(async () => {
				await this.openFromGrid(sessionId);
				await vscode.commands.executeCommand("workbench.action.keepEditor");
			});
		} else if (message.type === "delete" && message.sessionId)
			await this.deleteChat(message.sessionId);
		else if (
			message.type === "attachChat" &&
			message.sessionId &&
			message.sourceId
		)
			await this.attachChatAsContext(message.sessionId, message.sourceId);
		else if (message.type === "interrupt" && message.sessionId) {
			// Same guarantees as the chat's own Stop: check it stopped, end the
			// run if it didn't, and say so when it still wouldn't.
			const outcome = await this.daemon.stopSession(message.sessionId);
			if (outcome === "unreachable" || outcome === "stuck") {
				const choice = await vscode.window.showErrorMessage(
					outcome === "unreachable"
						? "HitchQuill couldn't reach the agent daemon to stop that chat."
						: "That chat didn't stop, even when ended by force.",
					"Restart daemons",
				);
				if (choice === "Restart daemons")
					await vscode.commands.executeCommand("hitchquill.restartDaemon");
			}
			await this.refreshWorkspace();
		} else if (message.type === "cancelSubagent" && message.sessionId)
			await this.daemon.cancelSubagent(message.sessionId);
		else if (message.type === "new") {
			const draft = await this.fromGrid(() =>
				this.openChat(undefined, { column: vscode.ViewColumn.Active }),
			);
			await this.postWorkspace({ type: "addVisible", id: draft.draftId });
			await this.refreshWorkspace();
		} else if (message.type === "newOrchestration") {
			await this.fromGrid(() => this.startOrchestration({ fromGrid: true }));
		} else if (message.type === "refresh") await this.refreshWorkspace();
		else if (message.type === "ready") {
			// The extension used to push the initial snapshot the instant the
			// panel was bound (right after setting .webview.html), with no
			// guarantee the webview's own script had run and registered its
			// message listener yet, or that a just-restored/background panel
			// was even considered "live" for delivery — postMessage silently
			// resolved false or never resolved at all in that case, which is
			// why a restored workspace tab could come up empty until manually
			// hitting Refresh (or closing/reopening it, which re-enters much
			// later once the webview is definitely alive). Waiting for the
			// webview to announce it's actually ready removes that race
			// entirely, the same way the regular chat panels already do.
			this.output?.appendLine(
				"[workspace] received ready handshake from webview — refreshing",
			);
			this.workspaceReady = true;
			await this.refreshWorkspace();
			await this.flushBoardOrchestration();
		} else if (
			message.type === "approval" &&
			message.sessionId &&
			message.runId &&
			message.requestId &&
			typeof message.approved === "boolean"
		) {
			await this.decideChatApproval(
				message.sessionId,
				message.runId,
				message.requestId,
				message.approved,
				message.approvalChoice,
			);
		} else if (
			["previewDiff", "applyDiff", "rejectDiff"].includes(message.type ?? "") &&
			message.sessionId &&
			message.runId &&
			message.requestId
		) {
			const pending = this.pendingDiff(message.sessionId);
			if (
				pending?.runId !== message.runId ||
				pending.requestId !== message.requestId
			) {
				throw new Error(
					"Stale or cross-session HitchQuill diff action rejected",
				);
			}
			if (message.type === "previewDiff") {
				const requestId = message.requestId;
				await this.fromGrid(() => this.diffs.preview(requestId));
			} else if (message.type === "applyDiff")
				await this.diffs.apply(message.requestId);
			else {
				await this.diffs.reject(message.requestId);
				this.editLedger.forget(message.sessionId, message.requestId);
			}
		} else if (
			message.type === "removeQueued" &&
			message.sessionId &&
			message.messageId
		) {
			const queue = await this.daemon.listSteeringQueue(message.sessionId);
			if (!queue.some((item) => item.id === message.messageId)) {
				throw new Error("Cross-session HitchQuill queue action rejected");
			}
			await this.daemon.removeSteeringMessage(
				message.sessionId,
				message.messageId,
			);
			await this.refreshWorkspace();
		} else if (message.type === "verify" && message.sessionId) {
			if (
				!this.sessionsCache.some((session) => session.id === message.sessionId)
			)
				throw new Error("Unknown HitchQuill session");
			const plan = (await this.daemon.planVerification()) as Parameters<
				TaskTree["showVerification"]
			>[0];
			this.tasks.showVerification(plan);
			const state = this.agentStates.get(message.sessionId);
			if (state)
				state.test = {
					status: "planned",
					detail: `${plan.checks?.length ?? 0} affected check(s)`,
				};
			const choice = await vscode.window.showInformationMessage(
				`HitchQuill planned ${plan.checks?.length ?? 0} affected check(s) for this workspace.`,
				"Run Checks",
			);
			if (choice === "Run Checks") {
				if (state)
					state.test = { status: "running", detail: "Running checks…" };
				const verification = await this.daemon.runVerification();
				if (typeof verification.summary === "string")
					void vscode.window.showInformationMessage(
						verification.summary.slice(0, 2_000),
					);
			}
			await this.refreshWorkspace();
		} else if (message.type === "state") {
			if (typeof message.focusedId === "string" && !this.focusedTileId)
				this.focusedTileId = message.focusedId;
			const layout = gridLayoutFromMessage(message);
			await this.saveGridLayout(layout);
			await this.workspacePanel?.webview.postMessage({
				type: "stateAccepted",
				...layout,
				sessionIds: layout.draftIds,
			});
			void this.refreshLauncher();
		}
	}

	private launcherRefresh?: Promise<void>;
	private launcherRefreshAgain = false;

	/** One refresh at a time, at most one every 150ms: a burst of agent events
	 * runs one refresh now and one trailing refresh, not one per event. */
	private refreshLauncher(): Promise<void> {
		if (this.launcherRefresh) {
			this.launcherRefreshAgain = true;
			return this.launcherRefresh;
		}
		this.launcherRefresh = (async () => {
			try {
				do {
					this.launcherRefreshAgain = false;
					await this.refreshLauncherNow();
					await new Promise((resolve) => setTimeout(resolve, 150));
				} while (this.launcherRefreshAgain);
			} finally {
				this.launcherRefresh = undefined;
			}
		})();
		return this.launcherRefresh;
	}

	private async refreshLauncherNow(): Promise<void> {
		if (!this.launcher?.visible) return;
		// Opening/closing a chat is purely a local, in-memory change
		// (panelFor() and the draft list both answer instantly, no I/O) --
		// it never needs a fresh daemon.listSessions() round trip to render
		// correctly, so don't gate this post behind one. Post from
		// already-known state right now, and separately refresh the
		// daemon-backed session cache (for other sessions' title/model/
		// status) in the background, reposting only if that actually
		// changed anything.
		this.refreshSessionsCacheSoon();
		const [allDrafts, workspace] = await Promise.all([
			this.draftStore.list(),
			this.savedGridLayout(),
		]);
		const drafts = allDrafts.filter(
			(draft) =>
				!this.hiddenDeletionIds.has(draft.id) &&
				!this.hiddenDeletionIds.has(draft.sessionId ?? ""),
		);
		const draftSessionIds = new Set(
			drafts.map((draft) => draft.sessionId).filter(Boolean),
		);
		const workspaceIds = new Set(collectTileIds(workspace?.tile));
		const savedSessions = new Map(
			this.sessionsCache.map((session) => [session.id, session]),
		);
		const root = this.folderRoot();
		if (root && !this.retitledLegacyOrchestrations) {
			this.retitledLegacyOrchestrations = true;
			this.retitleLegacyOrchestrations(root);
		}
		const folderLayout = root ? readChatFolders(root) : undefined;
		const orchestrationFolders = new Map(
			folderLayout?.folders
				.filter(
					(folder) => folder.kind === "orchestration" && folder.parentSessionId,
				)
				.map((folder) => [folder.parentSessionId ?? "", folder.id]) ?? [],
		);
		const dismissed = this.dismissedFailures();
		const activeIds = this.activeChatIds();
		const update = {
			type: "sessions",
			edition: isBusiness() ? "business" : "developer",
			// The app shell's top bar has Headquarters and the Library already.
			shell: shellOn(),
			// The central app: this window's city and every other, for the list's
			// city groups (each city's chats are the rows marked with its key).
			// Sent before the other cities are read too, so the list never shows
			// the single-window grouping while it waits.
			...(this.byCity()
				? { cities: this.cityGroups ?? { here: undefined, others: [] } }
				: {}),
			folders: folderLayout?.folders ?? [],
			orchestrations: this.orchestrationSummaries(folderLayout?.folders),
			folderEnabled: Boolean(root),
			pinned: this.pinnedChats(),
			connection: this.connection,
			detail: this.connectionDetail,
			provider: configuredProfile(),
			items: sortChatNavigatorItems([
				...drafts.map((draft) => {
					const inWorkspace =
						workspaceIds.has(draft.id) ||
						(draft.sessionId ? workspaceIds.has(draft.sessionId) : false);
					const saved = draft.sessionId
						? savedSessions.get(draft.sessionId)
						: undefined;
					return {
						...(draft.sessionId
							? this.liveFields(draft.sessionId, saved, dismissed)
							: {}),
						...this.rowExtras(
							activeIds,
							draft.id,
							draft.sessionId,
							saved,
							draft.workspaceRoot,
						),
						id: draft.id,
						sessionId: draft.sessionId,
						activityAt: chatNavigatorActivityAt(
							draft,
							draft.sessionId ? savedSessions.get(draft.sessionId) : undefined,
						),
						createdAt: draft.createdAt,
						folderId:
							folderLayout?.membership[draft.sessionId ?? draft.id] ??
							folderLayout?.membership[draft.id] ??
							orchestrationFolders.get(
								this.parentOf(draft.sessionId, saved) ?? "",
							),
						title: draftRowTitle(draft.title, saved),
						status: draft.sessionId
							? this.agentStates.get(draft.sessionId)?.status || "idle"
							: "draft",
						mode: draft.mode,
						model: draft.model || "Select model",
						preview:
							draft.composer ||
							draft.history.at(-1)?.text ||
							(saved ? lastMessage(saved) : ""),
						exchange: lastExchange(saved),
						// The grey "open" state means a standalone chat tab.
						// Workspace membership has its own blue accent bar.
						open: Boolean(this.panelFor(draft.id)),
						draft: !draft.sessionId,
						inWorkspace,
						...this.launcherLocationFields(
							draft.sessionId,
							draft.sessionId
								? savedSessions.get(draft.sessionId)?.workLocation
								: undefined,
						),
					};
				}),
				...this.sessionsCache
					.filter(
						(session) =>
							!draftSessionIds.has(session.id) &&
							!this.hiddenDeletionIds.has(session.id),
					)
					.map((session) => {
						const inWorkspace = workspaceIds.has(session.id);
						return {
							...this.liveFields(session.id, session, dismissed),
							...this.rowExtras(activeIds, session.id, session.id, session),
							id: session.id,
							activityAt: chatNavigatorActivityAt(undefined, session),
							createdAt: session.createdAt,
							folderId:
								folderLayout?.membership[session.id] ??
								orchestrationFolders.get(
									this.parentOf(session.id, session) ?? "",
								),
							title: chatHeaderTitle(session.title),
							status:
								this.agentStates.get(session.id)?.status ||
								session.runs.at(-1)?.status ||
								"idle",
							mode: session.activeMode,
							model: session.activeModel,
							preview: lastMessage(session),
							exchange: lastExchange(session),
							open: Boolean(this.panelFor(session.id)),
							inWorkspace,
							...this.launcherLocationFields(session.id, session.workLocation),
						};
					}),
				// Business view: chats from every other repository, filed into the
				// same folders as the rest.
				...(this.listsOtherChats() ? this.foreignChats : [])
					.filter(
						(chat) =>
							!draftSessionIds.has(chat.id) &&
							!this.hiddenDeletionIds.has(chat.id),
					)
					.map((chat) =>
						foreignChatRow(chat, folderLayout?.membership[chat.id]),
					),
			]),
		};
		this.pushOrchestrationViews(folderLayout?.folders);
		if (this.launcher?.visible)
			await this.postLauncherSnapshot(this.launcher.webview, update);
	}

	private async postLauncherSnapshot(
		webview: vscode.Webview,
		update: unknown,
	): Promise<boolean> {
		return (
			(await Promise.race([
				webview.postMessage(update),
				new Promise<false>((resolve) => setTimeout(() => resolve(false), 350)),
			])) === true
		);
	}

	/** What each orchestration has cost so far, by its parent chat. */
	private readonly orchestrationCosts = new Map<
		string,
		{
			at: number;
			cost?: Awaited<ReturnType<DaemonClient["orchestrationCost"]>>;
		}
	>();

	/** Asks the daemon what an orchestration has cost (the orchestrator and every
	 * step), at most every 15 seconds, and redraws its tab when it arrives. */
	private refreshOrchestrationCost(parentSessionId: string): void {
		const known = this.orchestrationCosts.get(parentSessionId);
		if (known && Date.now() - known.at < 15_000) return;
		this.orchestrationCosts.set(parentSessionId, {
			at: Date.now(),
			cost: known?.cost,
		});
		void this.daemon
			.orchestrationCost(parentSessionId)
			.then((cost) => {
				this.orchestrationCosts.set(parentSessionId, { at: Date.now(), cost });
				this.pushOrchestrationViews(undefined);
			})
			.catch(() => undefined);
	}

	private orchestrationSummaries(
		folders: ReturnType<typeof readChatFolders>["folders"] = [],
	) {
		return folders
			.filter(
				(folder) => folder.kind === "orchestration" && folder.parentSessionId,
			)
			.map((folder) => {
				const parent = this.sessionsCache.find(
					(session) => session.id === folder.parentSessionId,
				);
				const dismissed = this.dismissedFailures();
				const children = this.sessionsCache
					.filter(
						(session) => session.parentSessionId === folder.parentSessionId,
					)
					.map((session) => {
						// A step created to wait for others has no run yet.
						const meta = session.contextMetadata as
							| Record<string, unknown>
							| undefined;
						const waiting =
							Boolean(meta?.orchestrationHeld) &&
							meta?.orchestrationStarted !== true;
						const blocked =
							waiting && typeof meta?.orchestrationBlocked === "string"
								? meta.orchestrationBlocked
								: undefined;
						const after = Array.isArray(meta?.orchestrationAfter)
							? (meta.orchestrationAfter as unknown[])
									.filter((id): id is string => typeof id === "string")
									.map((id) => ({
										id,
										title:
											this.sessionsCache.find((item) => item.id === id)
												?.title ?? "a step",
									}))
							: [];
						const steersSaved = meta?.orchestrationSteers;
						const savedSteers: Array<{ at: string }> = Array.isArray(
							steersSaved,
						)
							? (steersSaved as Array<{ at: string }>)
							: [];
						return {
							...this.liveFields(session.id, session, dismissed),
							...this.waitingOn(session.id),
							id: session.id,
							title: session.title,
							held: waiting && !blocked,
							...(blocked ? { blocked, error: blocked } : {}),
							after,
							// The plan stages (positions in plannedSteps) it carries out.
							stages: Array.isArray(meta?.orchestrationStages)
								? (meta.orchestrationStages as unknown[]).filter(
										(item): item is number => Number.isInteger(item),
									)
								: undefined,
							status: blocked
								? "failed"
								: (this.agentStates.get(session.id)?.status ??
									session.runs.at(-1)?.status ??
									"queued"),
							updatedAt: session.updatedAt,
							preview: lastMessage(session),
							exchange: lastExchange(session),
							report: lastReport(session),
							// How the step says it ended: it can stop without doing its job.
							result: stepOutcome(
								session.messages,
								Boolean(session.runs.at(-1)?.id) &&
									meta?.orchestrationAcceptedRun === session.runs.at(-1)?.id,
							),
							model: session.activeModel,
							steers: [
								...savedSteers,
								...(this.toldOrchestrator.get(session.id) ?? []),
							].sort((a, b) => String(a.at).localeCompare(String(b.at))),
							worktreePath: session.contextMetadata?.workspaceRoot,
							brief: (() => {
								const prompt =
									typeof meta?.orchestrationBrief === "string"
										? meta.orchestrationBrief
										: (
												meta?.orchestrationHeld as
													| { prompt?: unknown }
													| undefined
											)?.prompt;
								return typeof prompt === "string"
									? clip(prompt, 600)
									: undefined;
							})(),
							runStartedAt: session.runs.at(-1)?.startedAt,
							runEndedAt: session.runs.at(-1)?.completedAt,
							...this.stallOf(session),
							files: (() => {
								const worktree = this.isolatedWorktree(session);
								return worktree
									? this.stepFiles.get(worktree.root, worktree.base)
									: undefined;
							})(),
						};
					});
				const clashes = findStepClashes(
					children.flatMap((child) =>
						child.files?.length
							? [{ id: child.id, title: child.title, files: child.files }]
							: [],
					),
				);
				for (const child of children) {
					const found = clashes.get(child.id);
					if (found) Object.assign(child, { clashes: found });
				}
				if (folder.parentSessionId)
					this.refreshOrchestrationCost(folder.parentSessionId);
				const cost = folder.parentSessionId
					? this.orchestrationCosts.get(folder.parentSessionId)?.cost
					: undefined;
				return {
					id: folder.id,
					title: folder.name,
					objective: folder.objective ?? "",
					cost,
					budgetUsd:
						Number(parent?.contextMetadata?.orchestrationBudgetUsd) ||
						undefined,
					stopped: parent?.contextMetadata?.orchestrationStopped as
						| { outcome?: string; reason?: string; finished?: boolean }
						| undefined,
					parentSessionId: folder.parentSessionId,
					// The chat the plan was approved in, which pins this above its box.
					originSessionId: originOf(parent),
					parentStatus:
						this.agentStates.get(folder.parentSessionId ?? "")?.status ??
						parent?.runs.at(-1)?.status ??
						"queued",
					parentPreview: parent ? lastMessage(parent) : "",
					parentReport: parent ? lastReport(parent) : "",
					parentModel: parent?.activeModel,
					childModels: parent?.contextMetadata?.orchestrationChildModels,
					plannedSteps: parent?.contextMetadata?.orchestrationPlannedSteps,
					mergeRequests: folder.parentSessionId
						? this.orchestrationMergeRequests(folder.parentSessionId)
						: [],
					startedAt: parent?.createdAt,
					// The orchestrator's own question or approval, so the page can
					// show it (and answer it) like a step's.
					parent: parent
						? {
								...this.liveFields(parent.id, parent, dismissed),
								...this.waitingOn(parent.id),
							}
						: undefined,
					children,
				};
			});
	}

	private refreshingSessionsCache: Promise<boolean> | undefined;

	/**
	 * A chat the daemon changed behind this window's back (an orchestrator
	 * steering a step, a step resumed, its model set when it started) must not
	 * open from an older copy: a step the orchestration page listed on GPT-6 Sol
	 * opened on the model it had when the copy was made. A chat whose last
	 * update or model differs from what this window last listed is dropped from
	 * the transcript cache, so it is read afresh when opened.
	 */
	private dropStaleTranscripts(
		sessions: ReadonlyArray<{
			id: string;
			updatedAt?: string;
			activeModel?: string;
		}>,
	): void {
		const before = new Map(this.sessionsCache.map((item) => [item.id, item]));
		for (const session of sessions) {
			const known = before.get(session.id);
			if (
				known &&
				(known.updatedAt !== session.updatedAt ||
					known.activeModel !== session.activeModel)
			)
				ChatView.invalidateTranscript(this.daemon, session.id);
		}
	}

	/**
	 * Older builds loaded a side chat or fork into the original chat's tab, which
	 * left a saved draft whose own id is the original chat's id but whose session
	 * is the fork. The list then showed two rows with one id: clicking either
	 * selected both, and deleting one took the other with it. Drop such a draft;
	 * both chats still exist and reopen normally from the list.
	 */
	private async repairClashingDrafts(): Promise<void> {
		try {
			const known = new Set(this.sessionsCache.map((session) => session.id));
			const clashes = (await this.draftStore.list()).filter(
				(draft) =>
					draft.sessionId &&
					draft.sessionId !== draft.id &&
					known.has(draft.id),
			);
			for (const draft of clashes) {
				for (const [panel, controller] of [...this.panels])
					if (controller.draftId === draft.id) panel.dispose();
				await this.draftStore.remove(draft.id);
				this.output?.appendLine(
					`[chats] separated a side chat from the chat it was opened over (${draft.id})`,
				);
			}
			if (clashes.length)
				await Promise.all([this.refreshLauncher(), this.refreshWorkspace()]);
		} catch (error) {
			this.output?.appendLine(`[chats] draft repair skipped: ${String(error)}`);
		}
	}

	/**
	 * Rolling summaries used to live only here, so the agent could not see them.
	 * Hand the daemon the ones it does not have yet (new ones reach it as they
	 * are written), so "what have I been working on" can use every chat.
	 */
	private async shareChatSummaries(sessions: Session[]): Promise<void> {
		try {
			for (const draft of await this.draftStore.list()) {
				if (!draft.sessionId || !draft.summary?.trim()) continue;
				const saved = sessions.find(
					(session) => session.id === draft.sessionId,
				);
				if (!saved) continue;
				const at = draft.summaryUpdatedAt ?? saved.updatedAt;
				if (saved.chatSummary && saved.chatSummary.updatedAt >= at) continue;
				await this.daemon.setSessionSummary(saved.id, draft.summary.trim(), at);
			}
		} catch (error) {
			this.output?.appendLine(
				`[chats] summary share skipped: ${String(error)}`,
			);
		}
	}

	private lastSessionsRefreshAt = 0;
	private sessionsRefreshTrailing?: NodeJS.Timeout;

	/** The background refresh the chat list triggers on every launcher
	 * refresh, which is every chat event: at most one every twenty seconds, with
	 * a trailing one so a change still shows. Each one asks the daemon for the
	 * whole list (26 MB in a busy workspace); a burst of them is what got the
	 * window disconnected for falling behind. A refresh that follows a rename
	 * or delete is awaited and goes straight to refreshSessionsCache(). */
	private refreshSessionsCacheSoon(): void {
		const wait =
			SESSIONS_REFRESH_MIN_MS - (Date.now() - this.lastSessionsRefreshAt);
		if (wait <= 0) {
			void this.refreshSessionsCache();
			return;
		}
		if (this.sessionsRefreshTrailing) return;
		this.sessionsRefreshTrailing = setTimeout(() => {
			this.sessionsRefreshTrailing = undefined;
			void this.refreshSessionsCache();
		}, wait);
		this.sessionsRefreshTrailing.unref();
	}

	/** Reads every chat's parent from the lightweight list (no transcripts).
	 * Returns whether any parent changed. */
	private async refreshSessionParents(): Promise<boolean> {
		try {
			const summaries = await this.daemon.listSessionSummaries({
				limit: 1_000,
			});
			const next = new Map<string, string>();
			for (const summary of summaries)
				if (summary.parentSessionId)
					next.set(summary.id, summary.parentSessionId);
			const changed =
				next.size !== this.sessionParents.size ||
				[...next].some(
					([id, parent]) => this.sessionParents.get(id) !== parent,
				);
			this.sessionParents = next;
			return changed;
		} catch {
			// An older daemon or a dropped call keeps the parents already known.
			return false;
		}
	}

	private refreshSessionsCache(): Promise<boolean> {
		if (this.refreshingSessionsCache) return this.refreshingSessionsCache;
		if (!this.daemon.running) return Promise.resolve(false);
		this.lastSessionsRefreshAt = Date.now();
		this.refreshingSessionsCache = this.daemon
			// The list feeds status views (last message, activity, report): the
			// newest messages are enough. The whole of every chat made one reply
			// of 26 MB and got the window disconnected.
			.listSessions({ messageTail: SESSION_LIST_TAIL })
			.then(async (sessions) => {
				const parentsChanged = await this.refreshSessionParents();
				this.dropStaleTranscripts(sessions);
				const firstLoad = !this.sessionsLoaded;
				this.sessionsLoaded = true;
				if (firstLoad) {
					// The saved chats are known now: untangle any draft left over from
					// the old Side chat behaviour before the list shows it.
					this.sessionsCache = sessions;
					void this.repairClashingDrafts();
					void this.shareChatSummaries(sessions);
				}
				// A Grid that rendered before the daemon was up settles now.
				if (firstLoad && this.workspacePanel) void this.refreshWorkspace();
				const signature = JSON.stringify(
					sessions.map((session) => [
						session.id,
						session.title,
						session.updatedAt,
						session.activeMode,
						session.activeModel,
						session.runs.at(-1)?.status,
						session.workLocation?.branch,
						session.workLocation?.mode,
					]),
				);
				if (signature === this.sessionsCacheSignature) {
					if (parentsChanged) void this.refreshLauncher();
					return parentsChanged;
				}
				this.sessionsCacheSignature = signature;
				this.sessionsCache = sessions;
				this.refreshBranchItem();
				// Only worth a second post if anything actually changed --
				// otherwise every refreshLauncher() call would trigger a
				// second, redundant webview render for no reason.
				void this.refreshLauncher();
				return true;
			})
			.catch(async () => {
				// Keep the last durable snapshot while reconnecting. With none yet,
				// show the chats from the lightweight list instead of an empty
				// sidebar; the full list is retried on the next refresh.
				if (this.sessionsCache.length || !this.daemon.running) return false;
				try {
					const summaries = await this.daemon.listSessionSummaries();
					this.sessionsCache = summaries.map(sessionFromSummary);
					await this.refreshSessionParents();
					void this.refreshLauncher();
					return true;
				} catch {
					return false;
				}
			})
			.finally(() => {
				this.refreshingSessionsCache = undefined;
			});
		return this.refreshingSessionsCache;
	}

	/** The Grid layout saved for this workspace: the workspace's extension
	 * state first (it survives a relaunch even when secret storage does not),
	 * then the draft store (layouts saved by older builds). */
	private async savedGridLayout(): Promise<GridLayoutState | undefined> {
		const saved = this.extensionContext.workspaceState.get<unknown>(
			this.gridLayoutKey,
		);
		if (saved && typeof saved === "object")
			return gridLayoutFromMessage({
				...(saved as GridLayoutState),
				sessionIds: (saved as GridLayoutState).draftIds,
			});
		return this.draftStore.workspace();
	}

	private async saveGridLayout(layout: GridLayoutState): Promise<void> {
		await Promise.all([
			this.extensionContext.workspaceState.update(this.gridLayoutKey, layout),
			// Legacy copy; secret storage can be unavailable (or in memory).
			this.draftStore
				.saveWorkspace(layout)
				.catch((error) =>
					this.output?.appendLine(
						`[workspace] saving the Grid layout to the draft store failed: ${String(error)}`,
					),
				),
		]);
	}

	/** Deleted chats leave the saved Grid layout (and its saved layouts). */
	private async forgetGridTiles(ids: string[]): Promise<void> {
		const saved = this.extensionContext.workspaceState.get<GridLayoutState>(
			this.gridLayoutKey,
		);
		if (!saved || !ids.length) return;
		const hidden = new Set(ids);
		const next = gridLayoutWithout(saved, hidden);
		next.presets = saved.presets?.map((preset) => {
			const tile = gridLayoutWithout(
				{ draftIds: preset.draftIds, layout: "auto", tile: preset.tile },
				hidden,
			);
			return { ...preset, draftIds: tile.draftIds, tile: tile.tile };
		});
		await this.extensionContext.workspaceState.update(this.gridLayoutKey, next);
	}

	private async refreshWorkspace(): Promise<void> {
		if (!this.workspacePanel) return;
		let subagents: WorkspaceSubagent[] = this.workspaceSubagents;
		if (this.daemon.running)
			try {
				const [sessions, runs] = await Promise.all([
					this.daemon.listSessions({ messageTail: SESSION_LIST_TAIL }),
					// Status only; the full reports are fetched when one is opened.
					this.daemon.listSubagents(undefined, { compact: true }),
				]);
				this.dropStaleTranscripts(sessions);
				this.sessionsCache = sessions;
				this.sessionsLoaded = true;
				subagents = runs as typeof subagents;
				this.workspaceSubagents = subagents;
				this.output?.appendLine(
					`[workspace] refreshWorkspace: fetched ${sessions.length} sessions, ${runs.length} subagent runs`,
				);
			} catch (error) {
				// Retain the last known local state.
				this.output?.appendLine(
					`[workspace] refreshWorkspace: listSessions/listSubagents failed: ${String(error)}`,
				);
			}
		else
			this.output?.appendLine(
				"[workspace] refreshWorkspace: daemon not running — skipping session/subagent fetch, using cached state only",
			);
		try {
			await this.buildAndPostSnapshot(subagents);
		} catch (error) {
			this.output?.appendLine(
				`[workspace] refreshWorkspace: snapshot build/post threw: ${
					error instanceof Error
						? (error.stack ?? error.message)
						: String(error)
				}`,
			);
		}
	}

	private async buildAndPostSnapshot(
		subagents: WorkspaceSubagent[],
	): Promise<void> {
		const [allDrafts, savedWorkspace] = await Promise.all([
			this.draftStore.list(),
			this.savedGridLayout(),
		]);
		const drafts = allDrafts.filter(
			(draft) =>
				!this.hiddenDeletionIds.has(draft.id) &&
				!this.hiddenDeletionIds.has(draft.sessionId ?? ""),
		);
		const workspace = savedWorkspace
			? gridLayoutWithout(savedWorkspace, this.hiddenDeletionIds)
			: undefined;
		const draftSessionIds = new Set(
			drafts.map((draft) => draft.sessionId).filter(Boolean),
		);
		const gridFolderRoot = this.folderRoot();
		const folderLayout = gridFolderRoot
			? readChatFolders(gridFolderRoot)
			: undefined;
		const orchestrationFolders = new Map(
			folderLayout?.folders
				.filter(
					(folder) => folder.kind === "orchestration" && folder.parentSessionId,
				)
				.map((folder) => [folder.parentSessionId ?? "", folder.id]) ?? [],
		);
		const folderOf = (id: string, parentSessionId?: string) =>
			folderLayout?.membership[id] ??
			(parentSessionId ? orchestrationFolders.get(parentSessionId) : undefined);
		const savedSessions = new Map(
			this.sessionsCache.map((session) => [session.id, session]),
		);
		const dismissed = this.dismissedFailures();
		const snapshot = {
			type: "snapshot",
			workspaceState: workspace,
			// False until the daemon's sessions have loaded: the Grid shows
			// what it can but keeps its restored layout unsettled until then.
			sessionsLoaded: this.sessionsLoaded,
			folders: (folderLayout?.folders ?? []).map((folder) => ({
				id: folder.id,
				name: folder.name,
				kind: folder.kind,
				parentId: folder.parentId,
			})),
			orchestrations: this.orchestrationSummaries(folderLayout?.folders),
			items: [
				...drafts.map((draft) => ({
					...(draft.sessionId
						? this.liveFields(
								draft.sessionId,
								savedSessions.get(draft.sessionId),
								dismissed,
							)
						: {}),
					id: draft.id,
					sessionId: draft.sessionId,
					folderId: folderOf(
						draft.sessionId ?? draft.id,
						this.parentOf(
							draft.sessionId,
							draft.sessionId ? savedSessions.get(draft.sessionId) : undefined,
						),
					),
					createdAt: draft.createdAt,
					updatedAt:
						(draft.sessionId &&
							savedSessions.get(draft.sessionId)?.runs.at(-1)?.completedAt) ||
						draft.updatedAt,
					title: draftRowTitle(
						draft.title,
						draft.sessionId ? savedSessions.get(draft.sessionId) : undefined,
					),
					status: draft.sessionId
						? this.agentStates.get(draft.sessionId)?.status || "idle"
						: "draft",
					mode: draft.mode,
					model: draft.model || "Select model",
					profile: draft.profile,
					parentSessionId: draft.forkedFromDraftId,
					queue: 0,
					queueItems: [],
					draft: !draft.sessionId,
					kind: draft.forkedFromDraftId
						? "Child run"
						: draft.sessionId
							? "Run"
							: "Draft",
					preview:
						draft.composer ||
						draft.history.at(-1)?.text ||
						"Blank encrypted local draft — no daemon session yet.",
					// Every chat opened in an editor has a draft, and the Grid shows that
					// item (the saved session's own item is hidden as its duplicate), so
					// the last exchange has to be here too, not only on the session's.
					exchange: draft.sessionId
						? (lastExchange(savedSessions.get(draft.sessionId)) ??
							exchangeOfHistory(draft.history))
						: undefined,
					...(draft.sessionId ? this.tileExtras(draft.sessionId) : {}),
					...(() => {
						const saved = draft.sessionId
							? savedSessions.get(draft.sessionId)
							: undefined;
						return saved ? this.stepTileFields(saved) : {};
					})(),
					chatContext: draft.context
						.filter((attachment) => attachment.kind === "chat")
						.map((attachment) => ({
							label: attachment.label.replace(/^Chat · /, ""),
							content: attachment.content,
						})),
				})),
				...this.sessionsCache
					.filter((session) => !this.hiddenDeletionIds.has(session.id))
					.slice(0, 50)
					.map((session) => ({
						...(draftSessionIds.has(session.id)
							? { hiddenDuplicate: true }
							: {}),
						...this.liveFields(session.id, session, dismissed),
						folderId: folderOf(session.id, session.parentSessionId),
						createdAt: session.createdAt,
						updatedAt: session.updatedAt,
						...sessionChatFlags(session.contextMetadata),
						id: session.id,
						title: chatHeaderTitle(session.title),
						status:
							this.agentStates.get(session.id)?.status ||
							session.runs.at(-1)?.status ||
							"idle",
						mode: session.activeMode || "agent",
						model: session.activeModel || "default",
						parentSessionId: session.parentSessionId,
						rootSessionId: session.rootSessionId,
						sideChat: session.sideChat,
						kind: session.sideChat
							? "Side chat"
							: session.parentSessionId
								? "Child run"
								: "Run",
						queue: session.steeringQueue.length,
						queueItems: session.steeringQueue.map((item) => ({
							id: item.id,
							prompt: item.prompt,
						})),
						preview: lastMessage(session),
						exchange: lastExchange(session),
						tool: this.agentStates.get(session.id)?.tool,
						approval: this.agentStates.get(session.id)?.approval,
						...this.tileExtras(session.id),
						...this.stepTileFields(session),
						diff: this.pendingDiff(session.id),
						test: this.agentStates.get(session.id)?.test,
					}))
					.filter((session) => !session.hiddenDuplicate),
				...subagents
					.filter((agent) => !this.hiddenDeletionIds.has(agent.sessionId ?? ""))
					.map((agent) => ({
						id: agent.id,
						title: agent.objective || agent.definitionId || "Custom agent",
						status: agent.status || "idle",
						mode: agent.mode || "background",
						model: agent.model || "inherited",
						// agent.parentRunId is the id of the RUN that spawned this
						// subagent, not the parent chat's session id — those are
						// different ids and were previously conflated here, which broke
						// the workspace's "View parent chat" action.
						parentSessionId: agent.sessionId,
						queue: 0,
						subagent: true,
						kind: "Child run",
						worktreePath: agent.worktreePath,
						changes: agent.worktreePath
							? (this.worktreeChanges.get(agent.worktreePath) ?? undefined)
							: undefined,
						preview:
							agent.error ||
							agent.result ||
							(agent.worktreePath
								? `Isolated worktree · ${agent.worktreePath}`
								: `${agent.definitionId || "Custom"} agent`),
					})),
			],
		};
		this.workspaceItems = snapshot.items as Array<Record<string, unknown>>;
		if (!this.workspacePanel) return;
		if (this.focusedTileId) MultiChatManager.review?.refresh();
		const delivered = await this.postWorkspaceWithRetry(snapshot);
		this.output?.appendLine(
			`[workspace] snapshot postMessage delivered=${delivered} panelVisible=${this.workspacePanel?.visible}`,
		);
	}

	private postWorkspace(message: unknown): Thenable<boolean> | undefined {
		return this.workspacePanel?.webview.postMessage(message);
	}

	// A restored panel's postMessage can sit genuinely unresolved — not
	// rejected, just pending — until some unrelated UI interaction nudges
	// the webview to actually attach, observed directly in practice (a
	// burst of long-pending calls all resolving together the moment
	// something else happened). Racing each attempt against a timeout keeps
	// a stuck call from hanging refreshWorkspace forever, and retrying a few
	// times with the panel already revealed (see deserializeWebviewPanel)
	// covers the case where the first attempt or two lands before the
	// webview is truly ready.
	private async postWorkspaceWithRetry(
		message: unknown,
		attempts = 4,
		timeoutMs = 350,
	): Promise<boolean> {
		for (let attempt = 1; attempt <= attempts; attempt++) {
			const result = await Promise.race([
				this.postWorkspace(message),
				new Promise<"timeout">((resolve) =>
					setTimeout(() => resolve("timeout"), timeoutMs),
				),
			]);
			if (result === true) return true;
			this.output?.appendLine(
				`[workspace] postWorkspaceWithRetry: attempt ${attempt}/${attempts} ${
					result === "timeout" ? "timed out" : `resolved ${result}`
				}`,
			);
			if (attempt < attempts) {
				await new Promise((resolve) => setTimeout(resolve, timeoutMs));
			}
		}
		return false;
	}

	private refreshStatus(): void {
		const states = [...this.agentStates.values()];
		const running = states.filter((item) =>
			["running", "starting"].includes(item.status),
		).length;
		const asking = states.filter((item) =>
			[
				"waiting",
				"needs_input",
				"waiting_approval",
				"waiting-approval",
				"waiting_input",
			].includes(item.status),
		).length;
		const dismissed = this.dismissedFailures();
		const failed = [...this.agentStates].filter(
			([id, item]) =>
				item.status === "failed" && !dismissed.has(`${id}:${item.runId}`),
		).length;
		const needYou = asking + failed;
		const connected = this.connection === "connected";
		// "2 need you" in amber, only while something waits on you.
		this.needStatus.text = `${needYou} need${needYou === 1 ? "s" : ""} you`;
		this.needStatus.tooltip = [
			asking ? `${asking} waiting for your approval or answer` : "",
			failed ? `${failed} failed and need a look` : "",
			"Open the grid",
		]
			.filter(Boolean)
			.join("\n");
		if (connected && needYou > 0) this.needStatus.show();
		else this.needStatus.hide();
		// "3 running", or the disconnected state.
		this.status.text = connected
			? `${running} running`
			: "$(plug) HitchQuill disconnected";
		this.status.tooltip = connected
			? `${running} running · Open the grid`
			: "The agent daemon is not connected. Open the grid to see your chats.";
		if (!connected || running > 0) this.status.show();
		else this.status.hide();
		// The HitchQuill activity bar badge counts what waits on you.
		if (this.launcher)
			this.launcher.badge = needYou
				? {
						value: needYou,
						tooltip: `${needYou} chat${needYou === 1 ? " needs" : "s need"} you`,
					}
				: undefined;
	}

	/** Sidebar row fields for a chat's stored work location (omitted when none). */
	private launcherLocationFields(
		sessionId: string | undefined,
		saved: WorkLocation | undefined,
	): {
		workLocation?: { branch: string; mode: WorkLocation["mode"] };
		branchPill?: { label: string; tone: "blue" | "amber" };
	} {
		const live =
			sessionId && this.workLocations.has(sessionId)
				? this.workLocations.get(sessionId)
				: saved;
		const workLocation = launcherWorkLocation(live);
		const pill = branchPill(workLocation);
		return workLocation && pill ? { workLocation, branchPill: pill } : {};
	}

	private onWorkLocationChanged(
		sessionId: string,
		location: WorkLocation | null,
	): void {
		this.workLocations.set(sessionId, location);
		const cached = this.sessionsCache.find((item) => item.id === sessionId);
		if (cached) {
			if (location) cached.workLocation = location;
			else delete cached.workLocation;
		}
		if (this.branchTarget?.sessionId === sessionId)
			this.branchStatus = undefined;
		this.refreshBranchItem();
		void this.refreshLauncher();
	}

	private activeChatController(): ChatView | undefined {
		const panel = this.activePanel;
		if (!panel?.active || !panel.visible) return undefined;
		return this.panels.get(panel);
	}

	private stopBranchPolling(): void {
		if (this.branchTimer) clearInterval(this.branchTimer);
		this.branchTimer = undefined;
	}

	private hideBranchItem(): void {
		this.branchTarget = undefined;
		this.branchStatus = undefined;
		this.branchGate.next();
		this.stopBranchPolling();
		this.branchItem.hide();
		if (MultiChatManager.branchOwner === this)
			MultiChatManager.branchOwner = undefined;
	}

	/** Re-evaluates which chat (if any) the branch status bar item describes. */
	private refreshBranchItem(): void {
		if (this.shuttingDown) return;
		const controller = this.activeChatController();
		const sessionId = controller?.boundSessionId;
		if (!controller || !sessionId) {
			this.hideBranchItem();
			return;
		}
		const location: WorkLocation | null | undefined = this.workLocations.has(
			sessionId,
		)
			? this.workLocations.get(sessionId)
			: this.sessionsCache.find((item) => item.id === sessionId)?.workLocation;
		if (location === undefined && this.daemon.running) {
			// Unknown yet: ask the daemon once, then re-evaluate.
			if (!this.branchLoading.has(sessionId)) {
				this.branchLoading.add(sessionId);
				void this.daemon
					.getWorkLocation(sessionId)
					.then((result) => {
						if (!this.workLocations.has(sessionId))
							this.workLocations.set(sessionId, result.workLocation);
					})
					.catch(() => undefined)
					.finally(() => {
						this.branchLoading.delete(sessionId);
						if (this.workLocations.has(sessionId)) this.refreshBranchItem();
					});
			}
		}
		if (!location) {
			this.hideBranchItem();
			return;
		}
		const previous = this.branchTarget;
		const changed =
			!previous ||
			previous.sessionId !== sessionId ||
			previous.location.path !== location.path ||
			previous.location.branch !== location.branch;
		this.branchTarget = { sessionId, controller, location };
		MultiChatManager.branchOwner = this;
		if (changed) this.branchStatus = undefined;
		this.renderBranchItem();
		if (!this.branchTimer)
			this.branchTimer = setInterval(() => {
				// Re-evaluate too: a chat can gain a session/location silently.
				this.refreshBranchItem();
				void this.pollBranchStatus();
			}, BRANCH_POLL_MS);
		if (changed) void this.pollBranchStatus();
	}

	private renderBranchItem(): void {
		const target = this.branchTarget;
		if (!target) return;
		const model = branchStatusBarModel(target.location, this.branchStatus);
		this.branchItem.text = model.text;
		this.branchItem.tooltip = model.tooltip;
		this.branchItem.backgroundColor = model.shared
			? new vscode.ThemeColor("statusBarItem.warningBackground")
			: undefined;
		this.branchItem.show();
	}

	/** Best-effort ahead/behind and dirty state; stale results are discarded. */
	private async pollBranchStatus(): Promise<void> {
		const target = this.branchTarget;
		if (!target) return;
		const token = this.branchGate.next();
		try {
			const status = await collectBranchStatus((args) =>
				gitOutput(target.location.path, args),
			);
			if (!this.branchGate.isCurrent(token) || this.branchTarget !== target)
				return;
			this.branchStatus = status;
			this.renderBranchItem();
		} catch {
			// Best effort: keep the branch name without counters.
		}
	}

	/** Quick pick behind the branch status bar item. */
	async worktreeMenu(): Promise<void> {
		const target = this.branchTarget;
		if (!target) return;
		const { sessionId, controller, location } = target;
		const running = controller.isRunning;
		const picked = await showQuickPick(
			worktreeMenuItems(location, running).map((item) => ({
				label: item.label,
				description: item.description,
				detail: item.disabled
					? "Wait for the active run to finish or cancel it."
					: undefined,
				item,
			})),
			{
				title: `Chat branch · ${location.branch}`,
				placeHolder: location.path,
			},
		);
		if (!picked) return;
		if (picked.item.disabled) {
			void vscode.window.showInformationMessage(
				`${picked.item.label} is unavailable while a run is active.`,
			);
			return;
		}
		try {
			if (picked.item.action === "review") await this.reviewWorktree(location);
			else if (picked.item.action === "open")
				await vscode.commands.executeCommand(
					"vscode.openFolder",
					vscode.Uri.file(location.path),
					{ forceNewWindow: true },
				);
			else if (picked.item.action === "switch")
				await this.switchWorktree(sessionId, location);
			else if (picked.item.action === "rename")
				await this.renameWorktree(sessionId, location);
			else if (picked.item.action === "discard")
				await this.discardWorktree(sessionId, location);
		} catch (error) {
			void vscode.window.showErrorMessage(
				`HitchQuill: ${picked.item.label} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private async reviewWorktree(location: WorkLocation): Promise<void> {
		const [diff, stat, status] = await Promise.all([
			gitOutput(location.path, ["diff", location.baseCommit], 15_000).catch(
				() => "",
			),
			gitOutput(
				location.path,
				["diff", "--stat", location.baseCommit],
				15_000,
			).catch(() => ""),
			gitOutput(location.path, ["status", "--porcelain"]).catch(() => ""),
		]);
		const untracked = status
			.split("\n")
			.filter((line) => line.startsWith("??"))
			.join("\n");
		const header = `# ${location.branch} vs ${location.baseRef} (${location.baseCommit.slice(0, 8)})\n# ${location.path}\n`;
		const body = diff.trim()
			? `${stat}\n${diff}`
			: "No tracked changes against the base commit.\n";
		const document = await vscode.workspace.openTextDocument({
			language: "diff",
			content: `${header}\n${body}${untracked ? `\n# Untracked files:\n${untracked}\n` : ""}`,
		});
		await vscode.window.showTextDocument(document, { preview: true });
	}

	/**
	 * TODO(chat-view): ChatView does not expose switch/rename for the work
	 * location yet, so this calls the daemon directly. Once it does, delegate
	 * to the active ChatView so its composer chip refreshes immediately; until
	 * then the chip catches up via `work_location_changed`.
	 */
	private async switchWorktree(
		sessionId: string,
		current: WorkLocation,
	): Promise<void> {
		const entries = parseWorktreeList(
			await gitOutput(current.path, ["worktree", "list", "--porcelain"]),
		);
		const main = entries[0];
		const { locations } = await this.daemon.listWorkLocations();
		const options = buildWorktreeOptions(
			entries,
			locations,
			sessionId,
			current.path,
		);
		const picked = await showQuickPick(
			options.map((option) => ({
				label: option.branch,
				description: option.current
					? "current"
					: option.path === main?.path
						? "shared checkout"
						: option.inUse
							? "in use by another chat"
							: undefined,
				detail: option.path,
				option,
			})),
			{ title: "Switch branch/worktree", matchOnDetail: true },
		);
		if (!picked || picked.option.current) return;
		let takeover = false;
		if (picked.option.inUse) {
			const answer = await showModalWarning(
				`${picked.option.branch} is in use by another chat. Take it over?`,
				{ modal: true },
				"Take over",
			);
			if (answer !== "Take over") return;
			takeover = true;
		}
		await this.moveChatTo(
			sessionId,
			current,
			{
				path: picked.option.path,
				branch: picked.option.branch,
				mode: picked.option.path === main?.path ? "shared" : "existing",
			},
			takeover,
		);
	}

	private async moveChatTo(
		sessionId: string,
		current: WorkLocation,
		target: { path: string; branch: string; mode: WorkLocation["mode"] },
		takeover = false,
	): Promise<WorkLocation> {
		const baseCommit = (
			await gitOutput(target.path, ["rev-parse", "HEAD"])
		).trim();
		const result = await this.daemon.setWorkLocation(
			sessionId,
			{
				mode: target.mode,
				path: target.path,
				branch: target.branch,
				baseRef: current.baseRef,
				baseCommit: baseCommit || current.baseCommit,
				nameSource: "user",
			},
			takeover,
		);
		if (result.workLocation)
			this.onWorkLocationChanged(sessionId, result.workLocation);
		return result.workLocation as WorkLocation;
	}

	// TODO(chat-view): see switchWorktree; delegate to ChatView when available.
	private async renameWorktree(
		sessionId: string,
		current: WorkLocation,
	): Promise<void> {
		const prefix = current.branch.slice(0, current.branch.lastIndexOf("/") + 1);
		const name = await showInputBox({
			title: "Rename worktree",
			prompt: "Letters, digits and dashes only. The branch keeps its prefix.",
			value: current.branch.slice(prefix.length),
			validateInput: (value) =>
				sanitizeWorktreeName(value) ? undefined : "Enter a valid name.",
		});
		const slug = name ? sanitizeWorktreeName(name) : "";
		if (!slug) return;
		const result = await this.daemon.renameWorkLocation(sessionId, slug);
		if (result.workLocation)
			this.onWorkLocationChanged(sessionId, result.workLocation);
	}

	private async discardWorktree(
		sessionId: string,
		current: WorkLocation,
	): Promise<void> {
		if (current.mode !== "new") return;
		const entries = parseWorktreeList(
			await gitOutput(current.path, ["worktree", "list", "--porcelain"]),
		);
		const main = entries[0];
		if (!main?.branch || main.path === current.path) {
			void vscode.window.showWarningMessage(
				"Cannot find the shared checkout to move this chat back to.",
			);
			return;
		}
		const dirty =
			(
				await gitOutput(current.path, [
					"status",
					"--porcelain",
					"--untracked-files=all",
				])
			).trim().length > 0;
		const answer = await showModalWarning(
			discardWarning(current.branch, dirty),
			{ modal: true },
			"Discard worktree",
		);
		if (answer !== "Discard worktree") return;
		// Move the chat off the worktree first so a failure leaves it intact.
		await this.moveChatTo(sessionId, current, {
			path: main.path,
			branch: main.branch,
			mode: "shared",
		});
		try {
			await gitOutput(
				main.path,
				["worktree", "remove", ...(dirty ? ["--force"] : []), current.path],
				30_000,
			);
		} catch (error) {
			void vscode.window.showErrorMessage(
				`Chat moved to the shared checkout, but the worktree could not be removed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private launcherHtml(webview: vscode.Webview): string {
		const nonce = randomUUID().replaceAll("-", "");
		const media = (file: string) =>
			webview.asWebviewUri(
				vscode.Uri.joinPath(this.extensionUri, "media", file),
			);
		// launcher.js builds the "Chats  New ▾" header, its menu and the
		// search field; the host sends only the daemon line and the list.
		// Provider and Local Mode live in the status bar. (The full-tab
		// "main view" of this list is retired: the sidebar is the navigator.)
		return `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource};">
<link rel="stylesheet" href="${media("tokens.css")}"><link rel="stylesheet" href="${media("launcher.css")}"><title>HitchQuill Chats</title></head>
<body class="side-navigator">
<div id="connection" class="connection" data-state="${this.connection}" role="status" aria-live="polite"></div>
<div class="navigator-content"><nav id="sessions" aria-label="HitchQuill chats"></nav></div>
<script type="module" nonce="${nonce}" src="${media("launcher.js")}"></script></body></html>`;
	}

	private workspaceHtml(webview: vscode.Webview): string {
		const nonce = randomUUID().replaceAll("-", "");
		const media = (file: string) =>
			webview.asWebviewUri(
				vscode.Uri.joinPath(this.extensionUri, "media", file),
			);
		const script = media("workspace.js");
		// The Grid has a window of its own with no tab strip, so a slim header
		// (grid-window.js) carries its title, counts, Add chats and More menu.
		return `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource};">
<link rel="stylesheet" href="${media("tokens.css")}"><link rel="stylesheet" href="${media("workspace.css")}"><link rel="stylesheet" href="${media("grid-window.css")}"><title>HitchQuill Grid</title></head>
<body data-layout="grid"><header id="gridHeader" class="grid-head" hidden><h1 class="grid-head-title">Grid</h1><span id="gridSummary" class="grid-head-summary" role="status" aria-live="polite"></span></header><main id="grid" aria-label="Visible HitchQuill agents"></main>
<dialog id="picker" aria-labelledby="pickerTitle"><form method="dialog"><h2 id="pickerTitle">Add chats to the grid</h2><input id="pickerSearch" class="picker-search" type="search" placeholder="Search chats and folders…" aria-label="Search chats and folders" aria-controls="choices" autocomplete="off" spellcheck="false"><div id="choices" role="group" aria-label="Chats you can add"></div><p id="pickerStatus" class="picker-status" role="status" aria-live="polite"></p><div class="dialog-actions"><button type="button" class="t-btn t-ghost" value="cancel">Cancel</button><button type="button" id="apply" class="t-btn t-primary" value="default" disabled>Add</button></div></form></dialog>
<div id="announcer" class="t-visually-hidden" role="status" aria-live="polite"></div>
<script nonce="${nonce}">
// A failed/thrown module script (e.g. a bad resource URI on a restored
// panel, or an exception before workspace.js reaches its own message
// handshake) otherwise vanishes into the webview's own devtools console,
// which nothing outside the webview can see — reporting it back to the
// extension host is the only way to actually diagnose a blank workspace
// tab instead of guessing at it from the outside.
window.__hitchquillVsCodeApi = acquireVsCodeApi();
window.addEventListener("error", (event) => {
	window.__hitchquillVsCodeApi.postMessage({
		type: "clientError",
		message: String(event.error?.stack || event.message || event.error),
	});
});
window.addEventListener("unhandledrejection", (event) => {
	window.__hitchquillVsCodeApi.postMessage({
		type: "clientError",
		message: String(event.reason?.stack || event.reason),
	});
});
</script>
<script type="module" nonce="${nonce}" src="${script}"></script>
<script type="module" nonce="${nonce}" src="${media("grid-window.js")}"></script></body></html>`;
	}
}

/**
 * A chat as the sidebar can show it from titles alone, for when the full list
 * cannot be fetched: no messages or run history, so no status until the next
 * refresh succeeds.
 */
function sessionFromSummary(summary: {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	parentSessionId?: string;
	sideChat?: boolean;
}): Session {
	return {
		id: summary.id,
		title: summary.title,
		createdAt: summary.createdAt,
		updatedAt: summary.updatedAt,
		rootSessionId: summary.id,
		...(summary.parentSessionId
			? { parentSessionId: summary.parentSessionId }
			: {}),
		sideChat: summary.sideChat ?? false,
		contextMetadata: {},
		contextLimits: {},
		compactions: [],
		messages: [],
		runs: [],
	} as unknown as Session;
}

/** What a chat last said, in full and still as markdown (capped), for the
 * orchestration page to render as a report. */
function lastReport(session: Session): string {
	const message = [...session.messages]
		.reverse()
		.find((candidate) => candidate.role === "assistant");
	const content = message?.content?.trim() ?? "";
	return content.length > 8000 ? `${content.slice(0, 7999)}…` : content;
}

function lastMessage(session: Session): string {
	const message = [...session.messages]
		.reverse()
		.find(
			(candidate) =>
				candidate.role === "assistant" || candidate.role === "user",
		);
	const content = message?.content?.replace(/\s+/g, " ").trim() || "";
	return content.length > 180 ? `${content.slice(0, 177)}…` : content;
}

/** A chat opened from the list is bound to a draft whose own title stays
 * "New chat" until the editor renames it. The daemon's session already has
 * the real name (an orchestration child is named when it is created), so a
 * row must not show the placeholder over it. */
function draftRowTitle(draftTitle: string, saved: Session | undefined): string {
	const own = chatHeaderTitle(draftTitle);
	return own === "New chat" && saved?.title
		? chatHeaderTitle(saved.title)
		: own;
}

type OrchestrationStepAction =
	"accept" | "continue" | "nudge" | "restart" | "retry";

/** What a failed step action was trying to do, for its error message. */
const STEP_ACTION_WORDS: Record<OrchestrationStepAction, string> = {
	accept: "accept the step",
	continue: "send the step back to finish",
	nudge: "nudge the step",
	restart: "restart the step",
	retry: "start the step again",
};

/** A running step quiet this long is shown as stalled. */
const STEP_STALL_MS = 5 * 60_000;

/** How many of a chat's newest messages the status views ask the daemon for. */
const SESSION_LIST_TAIL = 60;

function configuredModel(): string {
	return defaultNewChatModel();
}

function configuredProfile(): string {
	return vscode.workspace
		.getConfiguration("hitchquill.provider")
		.get<string>("kind", "local");
}

/** A grid tile's pending attachments, in the chat composer's own collectors. */
interface TileCollectors {
	context: ContextCollector;
	images: ImageCollector;
}

/** The chat an orchestration's parent says it was started from, if any. */
function originOf(
	parent: { contextMetadata?: Record<string, unknown> } | undefined,
): string | undefined {
	const origin = parent?.contextMetadata?.orchestrationOrigin as
		| { sessionId?: unknown }
		| undefined;
	return typeof origin?.sessionId === "string" ? origin.sessionId : undefined;
}
