import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import { priceRun } from "@hitchquill/core/pricing";
import type {
	ContextAttachment,
	ContextLimits,
	ImageAttachment,
	ProviderCapabilitiesResult,
	ReasoningEffort,
	Session,
	SkillListResult,
	WorkLocation,
} from "@hitchquill/protocol";
import {
	MOCKUP_MAX_CHARS,
	SIDE_QUESTION_OBJECTIVE_PREFIX,
} from "@hitchquill/protocol";
import { splitCloudOptions } from "@hitchquill/sdk";
import * as vscode from "vscode";
import { deleteArtifact, listArtifacts } from "./artifacts";
import {
	commandMayStartServer,
	isLocalUrl,
	localPageTitle,
	localServerUrlIn,
	openInHitchQuillBrowser,
	probeLocalServer,
	serverKey,
	servesWebPage,
} from "./browserOpen";
import { budgetService } from "./budgetService";
import { daemonPermissionMode } from "./businessPermissions";
import { exportCanvasHtml } from "./canvasExport";
import { chatFolderRoot } from "./chatDirectory";
import { readChatFolders } from "./chatFolders";
import { mergeRequestNumber, titleWithMergeRequestNumber } from "./chatTitle";
import { cityLink } from "./cityLink";
import {
	baseChoices,
	type CloudBase,
	type CloudBaseChoice,
	describeBase,
	isFarBehind,
} from "./cloudBase";
import {
	cloudApprovalAsked,
	cloudApprovalSettled,
	cloudTaskEnded,
} from "./cloudEvents";
import { isCloudEntry } from "./cloudRecord";
import type { CloudStartResult } from "./cloudTasks";
import type {
	AttachmentFailure,
	ContextCollector,
	ContextEntryKind,
} from "./context";
import { ImageCollector, promptContextItem, queuedImagesFrom } from "./context";
import { connectionBanner } from "./crashRecovery";
import {
	applyPublishedState,
	changedSincePublishing,
	type Deliverable,
	DeliverableList,
	deliverablePathsInCommand,
	FileStateCache,
	filesWrittenSince,
	forgetRecordedDeliverables,
	isNotMadeForPerson,
	kindOfPath,
	listRecordedDeliverables,
	markRecordedShared,
	type PublishedRecord,
	pagesScriptsMade,
	recordDeliverables,
	scanForDeliverables,
	showWithoutFile,
	withoutLink,
	withoutOtherChatsFiles,
} from "./deliverables";
import {
	inOwnWindow,
	showForm,
	showInputBox,
	showModalWarning,
	showQuickPick,
} from "./dialogs";
import type { DiffManager } from "./diffs";
import type {
	DraftChatMode,
	DraftChatState,
	DraftChatStore,
	DraftMessage,
} from "./draftStore";
import {
	currentEdition,
	defaultChatFolderName,
	defaultFolderNote,
	isBusiness,
	onEditionChanged,
} from "./edition";
import { resolveChatFileLinkPath } from "./fileLinkPath";
import { gitReadOnly } from "./gitReadOnly";
import { isHitchQuillStatePath } from "./hitchquillPaths";
import { InlineConfirm } from "./inlineConfirm";
import { jiraTicketSaved } from "./jiraEvents";
import { fetchJiraTicket } from "./jiraLookup";
import {
	createdJiraTickets,
	type JiraRef,
	type JiraTicket,
	jiraTicketsInPrompt,
	jiraTicketsInTranscript,
	mayCreateJiraTicket,
	workedOnJiraKeys,
} from "./jiraTickets";
import {
	createdMergeRequests,
	type MergeRequestCi,
	type MergeRequestRef,
	mayRaiseMergeRequest,
	mergeRequestUrlsIn,
	parseMergeRequestUrl,
	raisedMergeRequestUrls,
	workedOnMergeRequestUrls,
} from "./mergeRequestLinks";
import {
	fetchMergeRequestState,
	findMergeRequestFromRemote,
	runPipelineJob,
} from "./mergeRequestLookup";
import {
	AUTO_MODEL_ID,
	autoModelSelectionEnabled,
	configuredChatModel,
	defaultNewChatModel,
	setConfiguredChatModel,
	setUserDefaultChatModel,
	setUserDefaultEffort,
	userDefaultChatModel,
	userDefaultEffort,
} from "./modelConfiguration";
import {
	isRoutineOrchestrationPrompt,
	notificationKind,
	orchestrationHasLiveSteps,
} from "./notificationPlan";
import { notifyAttention } from "./notifications";
import { openFileForUser } from "./openFile";
import {
	type OrchestrationStarted,
	prefillFromPlan,
} from "./orchestrationOffer";
import { openPipelinePanel } from "./pipelinePanel";
import {
	absolutizePlanImages,
	archivedPlanName,
	PLAN_IMAGE_MIME,
	type PlanStatus,
	planBody,
	planDocument,
	planFileName,
	planImagePaths,
	progressDocument,
} from "./planFiles";
import {
	pendingPromptDispatch,
	trackPromptDispatch,
	unsentDraftMessages,
} from "./promptDispatch";
import type { AgentEvent, DaemonClient } from "./rpc";
import { FinishedRuns } from "./runReconcile";
import { proposalForm } from "./scheduledChat";
import { isAgentScratchPath } from "./scratchPaths";
import { readScreenshot } from "./screenshots";
import { chatActions } from "./shellLogic";
import type { TaskTree } from "./tasks";
import { moveToTrash, offerUndo, type Trashed } from "./trash";
import { trackPanel, trackView } from "./uiViews";
import { saveApprovedMemory } from "./userMemory";
import { shellOn } from "./windows";
import {
	buildWorktreeOptions,
	chipState,
	normalizeWorkLocationChoice,
	type PromptWorkLocation,
	parseWorktreeList,
	sanitizeWorktreeName,
	shortenPath,
	type WorkLocationChoice,
} from "./workLocation";
import {
	isWorktreeInUseError,
	isWorktreeNameError,
	promptLocationOptions,
} from "./workLocationPicker";

type ChatMode = DraftChatMode;

/** Which changes the review panel lists for a chat. */
export type ReviewScope = "last turn" | "this chat" | "working tree";

export type ReviewChangedFile = {
	path: string;
	added: number;
	deleted: number;
	status?: "M" | "A" | "D" | "R";
	/** The change as a unified diff, when the chat recorded it: the Review panel
	 * shows it under the file. Capped; absent for working-tree changes. */
	unified?: string;
};

/** One file's diff text the panel will carry, and the whole panel's budget. */
const REVIEW_DIFF_MAX_CHARS = 40_000;
const REVIEW_DIFF_TOTAL_CHARS = 240_000;

/** Everything the review panel shows for one chat. The chat editor keeps
 * this current; `ChatView.onDidChangeReview` fires whenever it changes. */
export type ReviewSnapshot = {
	/** The chat's draft id: stable before and after the chat is bound. */
	key: string;
	sessionId?: string;
	title: string;
	folder?: string;
	state: "running" | "waiting" | "failed" | "done" | "idle";
	branch?: string;
	worktree?: string;
	repoRoot?: string;
	changes: {
		scope: ReviewScope;
		added: number;
		deleted: number;
		files: ReviewChangedFile[];
	};
	lastRunId?: string;
	mergeRequest?: { url: string; iid?: number; title?: string };
	/** Every merge request this chat raised, in any repository. */
	mergeRequests?: Array<{
		url: string;
		iid: number;
		label: string;
		/** GitLab host and project path: what a job action on the card needs. */
		host?: string;
		project?: string;
		state?: string;
		title?: string;
		ci?: MergeRequestCi;
	}>;
	/** Jira tickets this chat works on or made. */
	jiraTickets?: JiraTicket[];
	pipeline?: { id?: string; status: string; url?: string };
	model?: string;
	mode?: string;
	permission?: string;
	context?: {
		usedTokens: number;
		limitTokens?: number;
		historyTokens?: number;
		attachmentTokens?: number;
		compaction?: string;
	};
	/** Commits on this branch that origin does not have yet. */
	unpushed?: number;
	/** Files in this scope Git still reports as changed; undefined until Git
	 * has answered. 0 means everything is committed. */
	uncommitted?: number;
	/** Sub-agents and background processes this chat started (Changes tab). */
	workers?: ReviewWorker[];
	/** Commands this chat ran, newest first (the Terminal tab). */
	processes?: Array<{ id: string; label: string; status: string }>;
	/** Files this chat read or wrote (the Files tab). */
	files?: Array<{ path: string; reason: "read" | "edited" | "created" }>;
	/** Servers on this computer that this chat's commands named (the Browser tab). */
	servers?: Array<{ url: string; command?: string; running?: boolean }>;
	/** Decks, documents, spreadsheets, canvases and pages it made (Made for you). */
	deliverables?: Deliverable[];
	/** The plan this chat has proposed and is waiting on (the Plan tab). */
	plan?: { text: string };
};

const REVIEW_SCOPES: readonly ReviewScope[] = [
	"last turn",
	"this chat",
	"working tree",
];
/** The persisted draft plus the per-chat work location. DraftChatStore
 * round-trips unknown fields, so these ride along with persistDraft(). */
type WorkLocationDraft = DraftChatState & {
	/** Pre-send picker choice; sent with the chat's first prompt. */
	workLocationChoice?: WorkLocationChoice;
	/** The chat's real location once the daemon has created or assigned it. */
	workLocation?: WorkLocation;
};

function withLoadingDeadline<T>(
	promise: Promise<T>,
	milliseconds: number,
	label: string,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() =>
				reject(new Error(`${label} timed out after ${milliseconds / 1000}s`)),
			milliseconds,
		);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

interface WebviewMessage {
	type?: string;
	/** Usage limit: the warning level dismissed, the amount asked for (the
	 * reason is `reason`, below). */
	level?: number;
	amountMicros?: string;
	idempotencyKey?: string;
	/** "resume" (continue the stopped turn) or "retry" (ask again, keeping
	 * what the stopped turn did). */
	intent?: string;
	historyCursor?: { sequence: number; index: number };
	text?: string;
	/** editQueued: the pictures the queued message should end with. Checked
	 * by queuedImagesFrom before anything uses them. */
	images?: unknown;
	/** openOrchestration: the folder id of the orchestration to open. */
	folderId?: string;
	/** dismissOrchestrationPin: the status line that was put away. */
	signature?: string;
	/** /cloud: what the task should do. */
	objective?: string;
	/** startCloudProposal: the limits the model's suggestion carried. */
	spendBudgetUsd?: unknown;
	/** startCloudProposal: another repository's folder, when the task is for one. */
	repository?: unknown;
	/** createScheduledProposal: what the model's suggestion carried (checked
	 * again when it is saved). */
	prompt?: unknown;
	schedule?: unknown;
	place?: unknown;
	permissions?: unknown;
	/** cloudApprovalAnswer: "always allow" rather than just this once. */
	always?: boolean;
	mode?: string;
	requestId?: string;
	processId?: string;
	data?: string;
	runId?: string;
	/** What the person last asked, sent with "suggestNextPrompt". */
	request?: string;
	taskId?: string;
	taskIds?: string[];
	approved?: boolean;
	approvalChoice?: "this-time" | "always" | "sandbox" | "deny";
	/** For an approval to post a message: the text, when the person changed it. */
	editedMessage?: string;
	/** For an app or tab approval: how long this chat keeps it allowed. */
	grantMinutes?: number;
	answer?: string;
	unattendedEligible?: boolean;
	messageId?: string;
	attachmentId?: string;
	checkpointId?: string;
	checkpointIds?: string[];
	format?: "json" | "markdown";
	position?: number;
	line?: number;
	profile?: string;
	uris?: string[];
	/** A screenshot's file, for "loadScreenshot". */
	uri?: string;
	kind?: ContextEntryKind;
	query?: string;
	id?: string;
	sourceId?: string;
	/** A mockup's markup and a name for its file, for "saveMockup". */
	source?: string;
	fileName?: string;
	modelId?: string;
	effort?: string;
	pastedName?: string;
	originalBytes?: number;
	/** A large paste from the composer (shown as a "Pasted text" chip). */
	pastedText?: boolean;
	failureId?: string;
	permissionMode?: string;
	/** A chat's spend limit from the context popover; null follows the default. */
	value?: number | string | null;
	title?: string;
	enabled?: boolean;
	action?: string;
	url?: string;
	mimeType?: string;
	dataBase64?: string;
	name?: string;
	imageId?: string;
	path?: string;
	artifactId?: string;
	choice?: unknown;
	contextItem?: {
		id: string;
		path: string;
		reason: string;
		content: string;
		estimatedTokens: number;
		originalEstimatedTokens: number;
		truncated: boolean;
		redacted: boolean;
	};
	/** While a run is active: let the daemon route it ("auto"), steer at its
	 * next step, or queue after it. */
	delivery?: string;
	/** followup/reroute target: steer, subagent, side_question or queue. */
	route?: string;
	/** Deny-with-feedback text, sent to the model with the denial. */
	reason?: string;
	grant?: { commandPattern?: string; effects?: string[] };
	answers?: Record<string, string | string[]>;
	decision?: string;
	feedback?: string;
	plan?: string;
	/** The orchestration a proposed plan offered (checked before use). */
	orchestration?: unknown;
	restoreCode?: boolean;
	paths?: string[];
	push?: boolean;
	harnessId?: string;
	lineEnd?: number;
	message?: string;
	description?: string;
	/** "turnChanges": one turn's change summary as the transcript shows it. */
	files?: Array<{
		path?: unknown;
		added?: unknown;
		deleted?: unknown;
		unified?: unknown;
	}>;
}

/** What the model is told when its proposed plan is handed to an
 * orchestration: the plan is declined here so it stops, not implemented twice. */
/** What the model is told when its plan was started as a cloud task. */
const PLAN_HANDED_TO_CLOUD =
	"The user started this plan as a cloud task; it is running on a remote machine and keeps going without this chat. Do not implement it here and do not propose another plan. Reply with one short sentence saying it was handed to the cloud.";

/** The spend limit a plan's "Run in the cloud" uses when the page sends none. */
const DEFAULT_PLAN_CLOUD_BUDGET_USD = 10;

function planHandedOver(started?: { title: string; steps: number }): string {
	const named = started
		? ` named "${started.title.replace(/["\n]/g, " ").slice(0, 80)}"${started.steps ? ` with ${started.steps} steps` : ""}`
		: "";
	return `The user is running this plan as an orchestration${named} in a separate chat. It has started; you will be told when it finishes. Do not implement it here and do not propose another plan. Reply with one short sentence saying it was handed over.`;
}

const EDIT_TOOLS = new Set([
	"writeFile",
	"applyPatch",
	"searchReplace",
	"editBatch",
]);

/** The daemon does not know an RPC method (an older build). */
function isMethodMissing(error: unknown): boolean {
	return /method not found|unknown method/i.test(
		error instanceof Error ? error.message : String(error),
	);
}

function truncate(value: string | undefined, length: number): string {
	const text = (value ?? "").replace(/\s+/g, " ").trim();
	return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

interface GitRepositoryLike {
	rootUri: vscode.Uri;
	state: {
		HEAD?: { name?: string };
		onDidChange(listener: () => void): vscode.Disposable;
	};
}

/** How long a finished sub-agent or process stays in the Background boxes. */
const WORKER_LINGER_MS = 30_000;

/** One row of the Changes tab's Background boxes. */
export type ReviewWorker = {
	id: string;
	kind: "agent" | "process";
	title: string;
	meta?: string;
	status: "running" | "waiting" | "done" | "failed" | "cancelled";
	steps?: string[];
	/** For a process: the command card in the transcript. */
	requestId?: string;
};
type RestoredSubagentRun = {
	id: string;
	title?: string;
	sessionId?: string;
	objective: string;
	status: string;
	result?: string;
	error?: string;
	createdAt?: string;
};
type CachedTranscript = {
	session: Session;
	subagents: RestoredSubagentRun[];
};

/** Change counts for a chat's worktree: lines, files, and commits ahead of its base. Best effort. */
async function worktreeStats(
	path: string,
	baseRef?: string,
): Promise<
	| {
			added: number;
			removed: number;
			files: number;
			ahead?: number;
			base?: string;
	  }
	| undefined
> {
	try {
		const { stdout } = await gitReadOnly(
			["-C", path, "diff-index", "--numstat", "HEAD", "--"],
			{ timeout: 3_000 },
		);
		let added = 0;
		let removed = 0;
		let files = 0;
		for (const line of stdout.split("\n")) {
			const [a, d] = line.split("\t");
			if (a === undefined || d === undefined) continue;
			files += 1;
			added += Number(a) || 0;
			removed += Number(d) || 0;
		}
		const base = baseRef?.trim();
		let ahead: number | undefined;
		if (base) {
			const count = await gitReadOnly(
				["-C", path, "rev-list", "--count", `${base}..HEAD`],
				{ timeout: 3_000 },
			).catch(() => undefined);
			const n = Number(count?.stdout.trim());
			if (Number.isFinite(n)) ahead = n;
		}
		return { added, removed, files, ahead, base: base || undefined };
	} catch {
		return undefined;
	}
}

export class ChatView implements vscode.WebviewViewProvider {
	/** True once this chat is popped out into a window of its own; its dialogs
	 * then open beside it rather than in the main window. */
	inOwnWindow = false;
	/** Brings this chat's window back to the front; set with `inOwnWindow`. */
	focusOwnWindow: (() => void) | undefined;
	/** Questions asked inside this chat's own page. */
	private readonly confirm = new InlineConfirm(
		(message) =>
			(this.panel?.webview ?? this.view?.webview)?.postMessage(message) ??
			Promise.resolve(false),
	);
	static readonly viewType = "hitchquill.chat";
	private static readonly transcriptCaches = new WeakMap<
		DaemonClient,
		Map<string, CachedTranscript>
	>();
	private static readonly cacheGenerations = new WeakMap<
		DaemonClient,
		Map<string, number>
	>();
	private static readonly cacheLimit = 4;
	private static readonly capabilityCaches = new WeakMap<
		DaemonClient,
		Map<string, Promise<ProviderCapabilitiesResult>>
	>();

	/** The model this chat sends with its prompts: the one it picked, "" for Auto,
	 * otherwise the default for new chats. A model picked here belongs to this
	 * chat alone; it is never written to a setting other chats read. */
	private chatModel(): string {
		return this.draft.autoModel
			? ""
			: this.draft.model || configuredChatModel();
	}

	private capabilitiesForSelectedModel(): Promise<ProviderCapabilitiesResult> {
		const selected = this.chatModel();
		let cache = ChatView.capabilityCaches.get(this.daemon);
		if (!cache) {
			cache = new Map();
			ChatView.capabilityCaches.set(this.daemon, cache);
		}
		const key = selected || "auto";
		let pending = cache.get(key);
		if (!pending) {
			pending = this.daemon.getProviderCapabilities(
				false,
				selected || undefined,
			);
			cache.set(key, pending);
			void pending.catch(() => cache?.delete(key));
		}
		return pending;
	}

	private static cacheFor(daemon: DaemonClient): Map<string, CachedTranscript> {
		let cache = ChatView.transcriptCaches.get(daemon);
		if (!cache) {
			cache = new Map();
			ChatView.transcriptCaches.set(daemon, cache);
		}
		return cache;
	}

	static invalidateTranscript(daemon: DaemonClient, sessionId: string): void {
		ChatView.cacheFor(daemon).delete(sessionId);
		let generations = ChatView.cacheGenerations.get(daemon);
		if (!generations) {
			generations = new Map();
			ChatView.cacheGenerations.set(daemon, generations);
		}
		generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1);
	}

	static clearTranscriptCache(daemon: DaemonClient): void {
		for (const sessionId of ChatView.cacheFor(daemon).keys())
			ChatView.invalidateTranscript(daemon, sessionId);
	}

	private static rememberTranscript(
		daemon: DaemonClient,
		session: Session,
		subagents: RestoredSubagentRun[],
		generation: number,
	): void {
		if (
			session.runs.some((run) =>
				["running", "waiting_approval", "waiting_input"].includes(run.status),
			)
		)
			return;
		if (
			subagents.some(
				(run) =>
					run.sessionId === session.id &&
					["queued", "running"].includes(run.status),
			)
		)
			return;
		if (
			(ChatView.cacheGenerations.get(daemon)?.get(session.id) ?? 0) !==
			generation
		)
			return;
		const cache = ChatView.cacheFor(daemon);
		cache.delete(session.id);
		cache.set(session.id, {
			session,
			subagents: subagents.filter((run) => run.sessionId === session.id),
		});
		while (cache.size > ChatView.cacheLimit)
			cache.delete(cache.keys().next().value!);
	}

	static async warmTranscript(
		daemon: DaemonClient,
		sessionId: string,
	): Promise<void> {
		const cached = ChatView.cacheFor(daemon).get(sessionId);
		if (cached) return;
		const generation =
			ChatView.cacheGenerations.get(daemon)?.get(sessionId) ?? 0;
		try {
			const session = await daemon.getSession(sessionId);
			if (!session) return;
			const subagents = (await daemon.listSubagents()) as RestoredSubagentRun[];
			ChatView.rememberTranscript(daemon, session, subagents, generation);
		} catch {
			// Cache warming is best-effort; the next open uses the durable store.
		}
	}
	private view: vscode.WebviewView | undefined;
	private panel: vscode.WebviewPanel | undefined;
	private sessionId: string;
	private currentApproval: { runId: string; requestId: string } | undefined;
	private readonly pendingApprovals = new Map<
		string,
		{ runId: string; requestId: string }
	>();
	private running = false;
	private foregroundRunId: string | undefined;
	/** Runs that have ended, so a late start for one cannot reopen the chat. */
	private readonly endedRuns = new FinishedRuns();
	private loadedSession: Session | undefined;
	/** The latest run that stopped before finishing (failed, stopped or
	 * interrupted); Resume continues it with everything it already did. */
	private resumableRunId: string | undefined;
	private connectionState: "connected" | "disconnected" | "reconnecting";
	/** The run was live when the connection dropped; see onConnectionStatus. */
	private runningAtDisconnect = false;
	private webviewReady = false;
	// The task scheduler's "completed"/"failed" events carry only {taskId,
	// result}/{taskId, error} — no title (see task-scheduler.ts) — but the
	// background-task-completed toast below wants the actual description
	// ("Scan MR for bugs"), not the raw id. Only "started" carries the title,
	// so remember it from there.
	private readonly pendingMessages: unknown[] = [];
	private readonly seenPromptRequests = new Set<string>();
	/** Runs an orchestrator started on its own prompts: they never notify. */
	private readonly routineRuns = new Set<string>();
	private readonly suggestCache = new Map<string, ContextAttachment>();
	private reasoningEffortModels = new Set<string>();
	private reasoningEffortLevels = new Map<string, ReasoningEffort[]>();
	/** Models whose effort support has been settled by a completed check, so
	 * "not in the supported set" means unsupported rather than not asked yet. */
	private effortChecked = new Set<string>();
	/** Models whose last effort check failed or timed out. */
	private effortCheckFailed = new Set<string>();
	private effortRefreshSequence = 0;
	// Cached from the last postHarness() call — cheap synchronous read at
	// prompt-send time instead of another daemon round trip on every send.
	private activeHarnessId: string | undefined;
	private harnessRetryTimer: ReturnType<typeof setTimeout> | undefined;
	private harnessRetryCount = 0;
	private promptSequence: Promise<void> = Promise.resolve();
	private readonly assistantDrafts = new Map<string, string>();
	// Maps an in-flight daemon runId to the interaction mode it was started
	// with, so the "done" handler knows whether to save the response as a
	// Plan-mode markdown file — the mode on `this.draft` may have already
	// moved on by the time a run finishes (e.g. the user switched modes
	// while a previous run was still streaming).
	private readonly runModes = new Map<string, ChatMode>();
	private gitWatcher: vscode.Disposable | undefined;
	private disposed = false;
	private workLocationSubscription: vscode.Disposable | undefined;
	private jiraSavedSubscription: vscode.Disposable | undefined;
	// Top level of the chat's Git repository (undefined until detected, or when
	// the chat is outside Git); drives chip visibility.
	private gitTopLevel: string | undefined;
	private workLocationBusy = false;
	private gitFileWatcher: vscode.FileSystemWatcher | undefined;
	private worktreeProbeVersion = 0;
	private baseGitIdentity:
		| Promise<{ root: string; common: string }>
		| undefined;
	private gitStatsTimer: ReturnType<typeof setTimeout> | undefined;
	private gitStatsRequest = 0;
	// A restored panel calls openSession() directly from
	// deserializeWebviewPanel, and the webview's own "ready" handler falls
	// back to calling it again if `loadedSession` isn't set yet -- but that
	// field is only set once the first call's `daemon.getSession()` await
	// resolves, so a "ready" arriving in that window used to slip past the
	// guard and start a second, fully concurrent replay. Both calls posted
	// their own reset+timeline, and whichever's slower leftover posts
	// landed last duplicated everything already showing from the other.
	private openSessionInFlight: Promise<void> | undefined;
	// Pending image attachments for the next prompt. Unlike pinned context
	// (draft.context), these are intentionally not persisted across webview
	// reloads -- they're cleared once the turn that carries them is sent.
	private readonly images = new ImageCollector();
	// Requests (clarifications, plan proposals) waiting on the person, and
	// toasts already shown, so a reconnect replay never notifies twice.
	private readonly pendingInputs = new Set<string>();
	private readonly notified = new Set<string>();
	private readonly proposedPlanRuns = new Set<string>();
	private readonly proposedPlans = new Map<string, string>();
	/** A plan was proposed while another chat was in front; its preview opens
	 * when this chat is next seen, so it never lands beside a different chat. */
	private planPreviewWaiting = false;
	private needsAttention = false;
	private readonly disposables: vscode.Disposable[] = [];
	private folderSuggestion?: {
		folderId: string;
		name: string;
		autoFiled: boolean;
		autoFileEnabled: boolean;
	};
	// What the review panel shows. Filled from messages this view already
	// posts to (and receives from) its webview, so the panel and the
	// transcript never disagree.
	private readonly reviewEmitter = new vscode.EventEmitter<void>();
	/** Fires when `reviewSnapshot()` would return something new. */
	readonly onDidChangeReview: vscode.Event<void> = this.reviewEmitter.event;
	private currentLiveStep:
		| { label: string; startedAt: string; estimateMs?: number }
		| undefined;
	private reviewScope: ReviewScope = "last turn";
	private reviewTimer: ReturnType<typeof setTimeout> | undefined;
	private reviewOutcome: "done" | "failed" | "idle" = "idle";
	private reviewBranch: string | undefined;
	private reviewFolder: string | undefined;
	private reviewContext: ReviewSnapshot["context"];
	private reviewMergeRequest: ReviewSnapshot["mergeRequest"];
	private workingTreeFiles: ReviewChangedFile[] = [];
	/** What this branch holds beyond the default branch, committed or not: the
	 * Changes tab falls back to it when the chat recorded no edits of its own
	 * (a recovered chat, or work done through shell commands). */
	private branchFiles: ReviewChangedFile[] = [];
	private branchFilesRequest = 0;
	/** False until Git has answered once, so "nothing uncommitted" is never guessed. */
	private unpushedCommits = 0;
	/** This chat's changed files that are still uncommitted, in whichever
	 * repositories they live; undefined until first measured. */
	private shipUncommitted: number | undefined;
	private mergeRequestLookup?: { branch: string; at: number };
	private readonly chatMergeRequests = new Map<string, MergeRequestRef>();
	private readonly subagentRequestIds = new Set<string>();
	private readonly mergeRequestCommands = new Map<
		string,
		{ command: unknown; args: unknown }
	>();
	private mergeRequestStatesRefreshing = false;
	private readonly chatJiraTickets = new Map<string, JiraTicket>();
	private readonly jiraRequests = new Map<
		string,
		{ tool: string; fields: unknown }
	>();
	private jiraTicketsRefreshing = false;
	private workingTreeTotals = { added: 0, deleted: 0 };
	/** Each turn's change summary, oldest first, with its checkpoints. */
	private readonly runChanges = new Map<
		string,
		{ files: ReviewChangedFile[]; checkpointIds: string[] }
	>();
	private reviewWorkers: ReviewWorker[] = [];
	/** Rows the person took off the Background boxes. */
	private readonly dismissedWorkers = new Set<string>();
	/** Background processes seen running that have since ended. */
	private readonly endedProcesses = new Map<string, ReviewWorker>();
	private readonly processEndedAt = new Map<string, number>();
	private workersAt = 0;
	private workersBusy = false;
	private workersTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly reviewProcesses = new Map<
		string,
		{ id: string; label: string; status: string }
	>();
	private readonly reviewFiles = new Map<
		string,
		"read" | "edited" | "created"
	>();
	/** What this chat made for the person (the Made for you tab). */
	private readonly reviewDeliverables = new DeliverableList();
	/** Files this turn's commands named, with when the command started. */
	private readonly commandNamedFiles = new Map<string, number>();
	/** When this turn's first command started, so a page a script wrote can be
	 * found by what changed since (see noteFilesScriptsMade). */
	private commandsRanSince: number | undefined;
	/** The business chat's own folder under ~/HitchQuill, fixed for the whole chat. */
	private chatFolderPath?: string;
	private readonly chatStartedAt = Date.now();
	private revealedMadeForYou = false;

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly daemon: DaemonClient,
		private readonly context: ContextCollector,
		private readonly tasks: TaskTree,
		private readonly diffs: DiffManager,
		private draft: DraftChatState,
		private readonly draftStore: DraftChatStore,
		private readonly openDraftFork: (
			source: DraftChatState,
			sideChat: boolean,
		) => Promise<void>,
		private readonly draftBound: (draft: DraftChatState) => void,
		private readonly onAttachChat: (
			targetId: string,
			sourceId: string,
		) => Promise<void>,
		private readonly onManageAttachedChat: (
			action: "refresh" | "replace",
			targetId: string,
			attachmentId: string,
			sourceId: string,
		) => Promise<void>,
		private readonly suggestFirstPromptFolder: (
			draft: DraftChatState,
			prompt: string,
			runId: string,
		) => Promise<
			| {
					folderId: string;
					name: string;
					autoFiled: boolean;
					autoFileEnabled: boolean;
			  }
			| undefined
		>,
		private readonly changeSuggestedFolder: (
			draft: DraftChatState,
			folderId: string,
			undo: boolean,
		) => Promise<boolean>,
		private readonly manageGlobalState = true,
	) {
		this.sessionId = draft.sessionId ?? draft.id;
		this.connectionState = daemon.running ? "connected" : "disconnected";
		// The merge requests this chat had before it was closed or restarted.
		for (const url of draft.mergeRequestUrls ?? []) {
			const parsed = parseMergeRequestUrl(url);
			if (parsed) this.chatMergeRequests.set(parsed.url, parsed);
		}
		for (const ref of draft.jiraTickets ?? [])
			this.chatJiraTickets.set(ref.key, { key: ref.key, url: ref.url });
		// A ticket saved in the editor tab is read again here at once.
		this.jiraSavedSubscription = jiraTicketSaved.event((key) => {
			const ticket = this.chatJiraTickets.get(key);
			if (!ticket) return;
			ticket.read = false;
			ticket.checkedAt = 0;
			void this.refreshJiraTickets();
		});
		for (const attachment of draft.context) {
			this.context.pin(attachment, attachment.provenance.reason);
		}
		// Live updates (first-prompt creation, auto-naming, rename) from the daemon.
		this.workLocationSubscription = daemon.onWorkLocationChanged?.(
			(sessionId, location) => this.onWorkLocationEvent(sessionId, location),
		);
		const windowState = vscode.window.onDidChangeWindowState?.(() =>
			this.clearAttentionIfSeen(),
		);
		if (windowState) this.disposables.push(windowState);
	}

	/** The person can see this chat right now. */
	private get chatVisible(): boolean {
		return Boolean(this.panel?.visible ?? this.view?.visible);
	}

	/** This chat is the focused editor tab, so "beside" means beside it. */
	private get chatIsActive(): boolean {
		if (this.panel) return Boolean(this.panel.active && this.panel.visible);
		return this.chatVisible;
	}

	private get userIsWatching(): boolean {
		return (vscode.window.state?.focused ?? true) && this.chatVisible;
	}

	/** Tell the person only when they cannot see this chat: the window is in
	 * the background or the chat tab is hidden (see notifications.ts). */
	private notifyIfAway(
		key: string,
		message: string,
		kind: "info" | "warning" = "info",
		extraAction?: { label: string; run: () => void },
	): void {
		if (this.userIsWatching || this.notified.has(key)) return;
		this.notified.add(key);
		if (this.notified.size > 500) this.notified.clear();
		const [eventType = "event", subject = ""] = key.split(":");
		notifyAttention({
			key: `${this.boundSessionId ?? this.draft.id}:${eventType}:${subject}`,
			message,
			urgent: kind === "warning",
			warning: kind === "warning",
			kind: notificationKind(eventType, kind === "warning"),
			open: () => this.focus(),
			extra: extraAction,
		});
	}

	/** "Finished": not for an orchestrator while a step still runs or waits (its
	 * turns end after creating the steps and after each check-in). */
	private async notifyFinished(runId: string): Promise<void> {
		if (this.loadedSession?.contextMetadata?.orchestrationParent === true) {
			const id = this.boundSessionId ?? this.loadedSession.id;
			try {
				const steps = await this.daemon.listSessions({
					parentSessionId: id,
					messageTail: 1,
				});
				if (orchestrationHasLiveSteps(steps)) return;
			} catch {
				// Cannot tell: say nothing rather than a false "finished".
				return;
			}
		}
		this.notifyIfAway(`done:${runId}`, `HitchQuill finished “${this.title}”.`);
	}

	/** This chat is one step of an orchestration, not a chat of its own. */
	private isOrchestrationStep(): boolean {
		return this.loadedSession?.contextMetadata?.orchestrationChild === true;
	}

	/** Mark the tab (and the sidebar view's badge) while this chat waits on
	 * the person and they cannot see it. */
	private setNeedsAttention(waiting: boolean): void {
		const next = waiting && !this.userIsWatching;
		if (next === this.needsAttention) return;
		this.needsAttention = next;
		this.applyPanelTitle();
		if (this.view)
			this.view.badge = next
				? { value: 1, tooltip: "HitchQuill is waiting for you" }
				: undefined;
	}

	private clearAttentionIfSeen(): void {
		this.openWaitingPlanPreview();
		if (this.needsAttention && this.userIsWatching) {
			this.needsAttention = false;
			this.applyPanelTitle();
			if (this.view) this.view.badge = undefined;
		}
	}

	private applyPanelTitle(title = this.title): void {
		if (!this.panel || title === "New HitchQuill chat") return;
		this.panel.title = this.needsAttention ? `● ${title}` : title;
	}

	private get waitingOnPerson(): boolean {
		return this.pendingApprovals.size > 0 || this.pendingInputs.size > 0;
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		trackView(view, "chat");
		this.attachWebview(view.webview);
		view.onDidChangeVisibility?.(() => this.clearAttentionIfSeen());
	}

	resolveWebviewPanel(panel: vscode.WebviewPanel): void {
		this.panel = panel;
		trackPanel(panel, "chat");
		this.attachWebview(panel.webview);
		panel.onDidChangeViewState?.(() => this.clearAttentionIfSeen());
		panel.onDidDispose(() => {
			if (this.panel === panel) this.panel = undefined;
		});
	}

	get id(): string {
		return this.sessionId;
	}

	private orchestrationPin: Array<Record<string, unknown>> = [];

	/** The orchestrations this chat started, for the status line above its box. */
	setOrchestrationPin(items: Array<Record<string, unknown>>): void {
		if (JSON.stringify(items) === JSON.stringify(this.orchestrationPin)) return;
		this.orchestrationPin = items;
		this.postOrchestrationPin();
	}

	private postOrchestrationPin(): void {
		this.post({
			type: "orchestrationPin",
			items: this.orchestrationPin,
			dismissed: this.draft.dismissedOrchestrationPins ?? {},
		});
	}

	/** The × on an orchestration's status line, kept with the chat. */
	private dismissOrchestrationPin(folderId: string, signature: string): void {
		const kept = Object.entries(this.draft.dismissedOrchestrationPins ?? {})
			.filter(([id]) => id !== folderId)
			.slice(-49);
		this.draft.dismissedOrchestrationPins = Object.fromEntries([
			...kept,
			[folderId, signature.slice(0, 500)],
		]);
		void this.persistDraft();
	}

	get boundSessionId(): string | undefined {
		// A restored panel has its draft binding before getSession() finishes.
		// Use that identity when deduplicating startup tab restoration.
		return this.sessionId || this.draft.sessionId;
	}

	get draftId(): string {
		return this.draft.id;
	}

	get isBound(): boolean {
		return Boolean(this.draft.sessionId);
	}

	get state(): DraftChatState {
		return structuredClone(this.draft);
	}

	get title(): string {
		return (
			this.loadedSession?.title?.trim() ||
			this.draft.title.trim() ||
			"New HitchQuill chat"
		);
	}

	get isRunning(): boolean {
		return this.running;
	}

	get approvalPending(): boolean {
		return this.pendingApprovals.size > 0;
	}

	private attachWebview(webview: vscode.Webview): void {
		this.webviewReady = false;
		this.startIdleCheck();
		const mediaRoot = vscode.Uri.joinPath(this.extensionUri, "media");
		webview.options = {
			enableScripts: true,
			localResourceRoots: [mediaRoot],
		};
		webview.html = this.html(webview);
		webview.onDidReceiveMessage((message) => {
			if (this.confirm.handle(message)) return;
			// In a window of its own, a yes/no question is asked in the page; a
			// dialog that needs a window closes into the main window, so this
			// chat takes the focus back when it does.
			void (this.inOwnWindow
				? inOwnWindow(() => this.receive(message), {
						confirm: (question) => this.confirm.ask(question),
						afterDialog: () => this.focusOwnWindow?.(),
					})
				: this.receive(message));
		});
		// The page is drawn for one edition, so a switch draws it again.
		this.disposables.push({
			dispose: onEditionChanged((edition) =>
				this.editionSwitched(edition, webview),
			),
		});
		// A cloud task started from this chat has ended: say so in its transcript.
		this.disposables.push(
			cloudTaskEnded.event((ended) => {
				if (ended.chatId !== this.sessionId) return;
				this.recordCloud("notice", ended.message);
				// The chat answers the person about it, as it does when an
				// orchestration it started finishes; once per task.
				if (ended.wake)
					void this.daemon
						.wakeSession(
							this.sessionId,
							`cloud-done-${ended.taskId}`,
							ended.wake,
						)
						.catch(() => undefined);
			}),
		);
		// A task started from this chat is waiting for the person to approve
		// something: ask here, where they are, and settle the card however it is
		// answered (here, in Review, or in the notification).
		this.disposables.push(
			cloudApprovalAsked.event((asked) => {
				if (asked.chatId !== this.sessionId) return;
				this.post({ type: "cloudApprovalCard", ...asked });
			}),
			cloudApprovalSettled.event((settled) => {
				this.post({
					type: "cloudApprovalSettled",
					requestId: settled.requestId,
					decision: settled.decision,
					always: settled.always === true,
				});
				if (settled.chatId === this.sessionId && settled.decision)
					this.recordCloud(
						"notice",
						`${settled.decision === "approve" ? (settled.always ? "You approved, and allowed it for the rest of the task" : "You approved") : "You denied"}${settled.summary ? `: ${settled.summary}` : "."}`,
					);
			}),
		);
		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration("hitchquill.chat.thinking"))
					this.postThinkingDisplay();
				if (event.affectsConfiguration("hitchquill.computerUse.grantMinutes"))
					this.postGrantMinutes();
				// The ⋯ menu belongs to the app shell: it comes and goes with it.
				if (event.affectsConfiguration("workbench.hitchquill.shell")) {
					this.post({ type: "shellChanged", on: shellOn() });
					void this.postCityChip();
				}
			}),
		);
		// The usage limit warning follows the window's one budget status.
		const budget = budgetService();
		if (budget)
			this.disposables.push(budget.onDidChange(() => this.postBudget()));
	}

	/** The person's usage limit, for the banner above the text box. */
	private postBudget(): void {
		this.post({
			type: "budgetStatus",
			status: budgetService()?.status ?? null,
		});
	}

	/** Business chats use Auto and accept-edits; the page is redrawn for the new edition. */
	private editionSwitched(
		edition: "business" | "developer",
		webview: vscode.Webview,
	): void {
		if (edition === "business") {
			this.draft.model = "";
			this.draft.permissionMode = "acceptEdits";
			void setConfiguredChatModel(AUTO_MODEL_ID);
			void this.persistDraft();
		}
		const current = this.panel?.webview ?? this.view?.webview;
		if (current !== webview) return;
		this.webviewReady = false;
		webview.html = this.html(webview);
	}

	focus(): void {
		if (this.panel) this.panel.reveal(this.panel.viewColumn, true);
		else void vscode.commands.executeCommand(`${ChatView.viewType}.focus`);
		this.post({ type: "focus" });
	}

	updateSkills(items: SkillListResult["skills"]): void {
		this.post({ type: "skills", requestId: "workspace-change", items });
	}

	newChat(): void {
		this.sessionId = this.draft.id;
		this.loadedSession = undefined;
		this.resumableRunId = undefined;
		this.running = false;
		this.foregroundRunId = undefined;
		this.currentApproval = undefined;
		this.pendingApprovals.clear();
		this.pendingInputs.clear();
		this.setNeedsAttention(false);
		if (this.manageGlobalState) this.tasks.clear();
		// A new session gets its own worktree on its first prompt.
		this.workLocationDraft.workLocation = undefined;
		this.workLocationDraft.workLocationChoice = undefined;
		this.draft.activeWorktreeRoot = undefined;
		this.resetGitWatchers();
		void this.persistDraft();
		this.post({ type: "reset" });
		this.post({ type: "queue", items: [] });
		this.postMetadata();
		this.postWorkspaceInfo();
	}

	/** A chat restored with its tab failed to load: say why in the tab, with a
	 * Retry, instead of leaving a title over an empty, "Idle" transcript. */
	showOpenFailure(sessionId: string, error: unknown): void {
		this.failedOpenSessionId = sessionId;
		this.post({
			type: "banner",
			text: `Couldn't load this chat: ${errorText(error)}`,
			kind: "error",
			action: { label: "Retry", type: "retryOpenSession" },
		});
	}

	private failedOpenSessionId?: string;

	/** /cloud: hand a task to a pod that keeps working when this computer is
	 * off. Nothing is asked: the banner says it started (or why it could not),
	 * and the Review panel's Cloud tab follows it. The chat's id goes with it,
	 * so the pod and the list name this chat. */
	/** Puts a line in this chat's transcript (and saves it), so what was asked
	 * and what became of it read in the chat, not only in a banner. */
	private recordCloud(
		role: "user" | "notice",
		text: string,
		orchestration?: DraftMessage["orchestration"],
	): void {
		const id = randomUUID();
		this.draft.history.push({
			id,
			role,
			text,
			createdAt: new Date().toISOString(),
			cloud: true,
			...(orchestration ? { orchestration } : {}),
		});
		void this.persistDraft();
		this.post({ type: "cloudEcho", id, role, text });
	}

	/** Whether the task started. */
	/** What the start asked the person, waiting for the click in the chat. */
	private readonly cloudChoices = new Map<
		string,
		(value: CloudBaseChoice | undefined) => void
	>();

	/** The conflict the last start stopped on, for the card's buttons. */
	private cloudConflict?: { objective: string; files: string[]; onto: string };

	/**
	 * The person pressed Create on a card the model's suggestion made. It is
	 * saved like the Scheduled tab's form is, so the same checks and the same
	 * confirmation before a task may change things apply: the card is a draft,
	 * never the approval.
	 */
	private async createScheduledProposal(
		message: WebviewMessage,
	): Promise<void> {
		const requestId = message.requestId ?? "";
		const reply = (ok: boolean, text: string) =>
			this.post({ type: "scheduledProposalResult", requestId, ok, text });
		try {
			const made = proposalForm(message as unknown as Record<string, unknown>, {
				folders: (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
					path: folder.uri.fsPath,
					name: folder.name,
				})),
				chatId: this.sessionId || this.draft.sessionId,
			});
			if ("error" in made) {
				reply(false, made.error);
				return;
			}
			const error = await vscode.commands.executeCommand<string | undefined>(
				"hitchquill.scheduledTask.createFromChat",
				made.form,
			);
			reply(
				!error,
				error ??
					`Scheduled task created${
						(made.form as { enabled?: unknown }).enabled === false
							? ", paused"
							: ""
					}. Find it in Library → Scheduled.`,
			);
		} catch (cause) {
			reply(
				false,
				cause instanceof Error ? cause.message : "The task could not be saved.",
			);
		}
	}

	private async startCloudTask(
		objective: string,
		options: {
			echo?: boolean;
			base?: CloudBaseChoice;
			/** The repository folder, when it is not this chat's own. */
			folder?: string;
		} = { echo: true },
	): Promise<boolean> {
		// A developer feature; the business window never offers it.
		if (isBusiness()) return false;
		if (options.echo !== false) {
			// The chat is named from its first prompt, as for any other: a
			// /cloud task is that prompt, not a reason to stay "New chat".
			const asked = splitCloudOptions(objective);
			const first =
				this.draft.history.length === 0 &&
				!this.loadedSession?.messages.some(
					(message) => message.role === "user",
				);
			if (first && !("error" in asked) && asked.objective)
				this.renameFromFirstPrompt(asked.objective);
			this.recordCloud("user", `/cloud ${objective}`);
		}
		// Said where the person is looking, with a spinner, until it has started
		// (the browser sign-in in particular can take a while).
		const progress = (text: string) =>
			this.post({ type: "cloudStartProgress", text });
		progress("Starting the cloud task");
		this.post({ type: "banner", text: "" });
		const result = await vscode.commands.executeCommand<
			CloudStartResult | undefined
		>("hitchquill.cloudTask.start", {
			objective,
			progress,
			...(options.base ? { base: options.base } : {}),
			chooseBase: (base: CloudBase) => {
				const requestId = randomUUID();
				progress("");
				this.post({
					type: "cloudStartChoice",
					requestId,
					title: `${base.branch ?? "This branch"} is ${base.behindDefault} commits behind ${base.defaultBranch ?? "main"}`,
					question: "What should the cloud task start from?",
					options: baseChoices(base),
				});
				return new Promise<CloudBaseChoice | undefined>((resolve) => {
					this.cloudChoices.set(requestId, resolve);
				});
			},
			chatId: this.sessionId,
			folder: this.cloudTaskFolder(),
			// A task for another repository starts from that folder instead.
			...(options.folder ? { folder: options.folder } : {}),
			// The model this chat is on. Without one the pod picks the first
			// endpoint its workspace lists, which may not be one it can call.
			...(this.chatModel() ? { modelId: this.chatModel() } : {}),
		});
		progress("");
		if (!result || (!result.ok && result.cancelled)) {
			this.post({ type: "banner", text: "" });
			// The /cloud line above would otherwise have no outcome.
			if (result && !result.ok && options.echo !== false)
				this.recordCloud("notice", "Cloud task not started.");
			return false;
		}
		this.recordCloud(
			"notice",
			result.ok
				? `Cloud task started: it runs in the cloud, keeps going when your computer is off, and pushes its work to a branch. Follow it in Review → Cloud.`
				: `Cloud task not started: ${result.message}`,
		);
		if (result.ok) {
			this.post({
				type: "banner",
				// One line to read; the branch, snapshot, model and the rest are
				// behind "Details", where they stay out of the way.
				text: `Cloud task started. It keeps going when your computer is off${
					result.mergeTarget
						? ` and opens a merge request into ${result.mergeTarget} when it finishes`
						: ""
				}.${
					// Said up front: it started from this branch as it is, and the
					// work may have been planned against newer code.
					result.base && isFarBehind(result.base)
						? ` Heads up: ${describeBase(result.base).replace(/^Starts/, "it started")}`
						: ""
				}`,
				details: [
					result.namedByMemory
						? "It pushes to a branch named from your memory; Review shows the name once it starts."
						: "",
					...(result.details ?? (result.note ? [result.note] : [])),
				].filter(Boolean),
				kind: result.base && isFarBehind(result.base) ? "warning" : "info",
				action: { label: "Show in Review", type: "openCloudTasks" },
			});
			await vscode.commands.executeCommand("hitchquill.cloudTask.show");
			return true;
		}
		if (result.conflict) {
			// Not a failure to fix in a banner: the person decides here what to do.
			this.cloudConflict = { objective, ...result.conflict };
			this.post({
				type: "cloudStartConflict",
				files: result.conflict.files,
				onto: result.conflict.onto,
			});
			return false;
		}
		this.cloudFix =
			result.fix === "run-command" && result.command
				? {
						command: result.command,
						...(result.cwd ? { cwd: result.cwd } : {}),
						objective,
					}
				: result.fix === "retry" || result.fix === "databricks-host"
					? { objective }
					: undefined;
		this.post({
			type: "banner",
			text: result.message,
			kind: "warning",
			...(result.fix === "sign-in"
				? { action: { label: "Sign In", type: "cloudSignIn" } }
				: result.fix === "databricks-host"
					? {
							action: {
								label: "Set Databricks Workspace",
								type: "cloudDatabricksHost",
							},
						}
					: result.fix === "retry"
						? { action: { label: "Try Again", type: "cloudRetry" } }
						: this.cloudFix?.command
							? {
									action: {
										label: result.label ?? "Run It",
										type: "cloudRunCommand",
									},
								}
							: {}),
		});
		return false;
	}

	/** The conflict card's buttons. */
	private async cloudConflictAction(action: unknown): Promise<void> {
		const conflict = this.cloudConflict;
		if (!conflict) return;
		this.cloudConflict = undefined;
		if (action === "branch" || action === "main") {
			await this.startCloudTask(conflict.objective, {
				echo: false,
				base: action,
			});
			return;
		}
		if (action !== "resolve") {
			this.recordCloud("notice", "Cloud task not started.");
			return;
		}
		this.recordCloud(
			"notice",
			"Asked HitchQuill to resolve the conflicts before starting the cloud task.",
		);
		await this.sendText(cloudConflictPrompt(conflict));
	}

	/** What the last /cloud banner offered to run for the person, and the
	 * task to start once it has. */
	private cloudFix?: { command?: string; cwd?: string; objective: string };

	/** The banner's fix: run the command in a terminal they can see (and
	 * answer, for a sign-in), then start the task when it succeeds. */
	private async runCloudFix(): Promise<void> {
		const fix = this.cloudFix;
		if (!fix?.command) return;
		const command = fix.command;
		this.post({
			type: "banner",
			text: `Running ${command} in the terminal. The cloud task starts when it finishes.`,
			kind: "info",
		});
		const code = await vscode.commands.executeCommand<number | undefined>(
			"hitchquill.cloudTask.runCommand",
			{ command, cwd: fix.cwd, name: "HitchQuill: cloud task" },
		);
		if (code === 0) {
			this.cloudFix = undefined;
			await this.startCloudTask(fix.objective, { echo: false });
			return;
		}
		this.post({
			type: "banner",
			kind: code === undefined ? "info" : "warning",
			text:
				code === undefined
					? `Sent ${command} to the terminal. Start the task when it has finished.`
					: `${command} did not succeed (exit code ${code}). The terminal shows why.`,
			action:
				code === undefined
					? { label: "Start Cloud Task", type: "cloudRetry" }
					: { label: "Try Again", type: "cloudRunCommand" },
		});
	}

	/** A failed daemon start, shown in the chat until it is fixed (business window). */
	private startupFailure?: {
		text: string;
		actions: Array<{ label: string; type: string }>;
	};

	onStartupFailure(
		info:
			| { text: string; actions: Array<{ label: string; type: string }> }
			| undefined,
	): void {
		this.startupFailure = info;
		this.post({ type: "startupFailure", info });
	}

	async openSession(
		sessionId: string,
		options: { reveal?: boolean } = {},
	): Promise<void> {
		if (this.openSessionInFlight) return this.openSessionInFlight;
		const reveal = options.reveal ?? true;
		this.openSessionInFlight = this.openSessionImpl(sessionId, reveal).finally(
			() => {
				this.openSessionInFlight = undefined;
			},
		);
		return this.openSessionInFlight;
	}

	private async openSessionImpl(
		sessionId: string,
		reveal: boolean,
	): Promise<void> {
		const cache = ChatView.cacheFor(this.daemon);
		const cached = cache.get(sessionId);
		if (cached) {
			cache.delete(sessionId);
			cache.set(sessionId, cached);
		}
		const generation =
			ChatView.cacheGenerations.get(this.daemon)?.get(sessionId) ?? 0;
		const session =
			cached?.session ??
			(await withLoadingDeadline(
				this.daemon.getSession(sessionId),
				// A legacy encrypted chat may need a one-time streaming migration.
				// Keep its first open alive while the daemon checkpoints it; later
				// opens use the small active tail and return promptly.
				5 * 60_000,
				"Conversation loading",
			));
		if (!session) throw new Error(`HitchQuill session not found: ${sessionId}`);
		this.sessionId = session.id;
		this.draft.sessionId = session.id;
		this.draft.title = session.title || this.draft.title;
		this.draft.model = session.activeModel || this.draft.model;
		this.draft.mode = normalizeChatMode(session.activeMode) ?? this.draft.mode;
		if (session.workLocation) this.storeWorkLocation(session.workLocation);
		void this.persistDraft();
		// The page shows the model when it is ready, and loading a chat can take
		// seconds: a chat opened from an orchestration (its steps run on models the
		// orchestrator chose) showed the default model until something else
		// happened to repost it. Say what this chat really is on, now.
		// A saved permission choice is authoritative, including Review when it
		// is also the global default. Inherit only for drafts without a choice.
		const orchestrationMode = orchestrationPermissionMode(
			session.contextMetadata,
		);
		if (orchestrationMode && this.draft.permissionMode === undefined) {
			this.draft.permissionMode = orchestrationMode;
			void this.persistDraft();
		}
		this.postModel();
		this.postEffort();
		this.postPermissionMode();
		this.post({ type: "modeChanged", mode: this.draft.mode });
		this.loadedSession = session;
		for (const url of createdMergeRequests(session.messages))
			this.addMergeRequest(url);
		// Ones remembered from before: read their state now.
		if (this.chatMergeRequests.size) {
			this.fireReviewChange();
			void this.refreshMergeRequestStates();
		}
		for (const ref of jiraTicketsInTranscript(session.messages))
			this.addJiraTicket(ref);
		if (this.chatJiraTickets.size) void this.refreshJiraTickets();
		const lastRun = session.runs.at(-1);
		this.resumableRunId =
			lastRun && ["failed", "cancelled", "interrupted"].includes(lastRun.status)
				? lastRun.id
				: undefined;
		this.foregroundRunId = [...session.runs]
			.reverse()
			.find((run) =>
				["running", "waiting_approval", "waiting_input"].includes(run.status),
			)?.id;
		this.running = Boolean(this.foregroundRunId);
		this.currentApproval = undefined;
		this.pendingApprovals.clear();
		this.pendingInputs.clear();
		if (this.manageGlobalState) this.tasks.clear();
		// A bound session is always immediately followed by the timeline
		// replay below, so keep the "Build with HitchQuill" empty state hidden
		// through the reset instead of flashing it on for the brief gap
		// before that replay lands -- it already starts hidden in the
		// webview's initial HTML for a bound session (see html()).
		this.post({ type: "reset", loading: true });
		const latestStatus = session.runs.at(-1)?.status;
		this.reviewOutcome =
			latestStatus === "completed"
				? "done"
				: latestStatus === "failed"
					? "failed"
					: "idle";
		if (session.historySegments?.length) {
			this.post({
				type: "historyArchive",
				count: session.historySegments.length,
			});
		}
		// Session messages and reconstructed subagent task-cards used to be
		// two separate, sequential replay passes -- every message first,
		// then every task-card appended after all of them, regardless of
		// when either actually happened. That put every subagent card (and
		// the final response that came after them) in the wrong place:
		// bunched at the very end, after tool-call groups and narration
		// that in reality came *after* those subagents finished. Build one
		// timeline ordered by actual timestamp instead, and replay it in
		// that order.
		const timeline: Array<{
			timestamp: number;
			history?: Session["messages"][number];
			post?: () => void;
		}> = [];
		// The daemon checkpoints streamed text while a run is live; that draft
		// is still streaming here, so only a stopped run's partial is shown.
		const liveRunIds = new Set(
			session.runs
				.filter((run) =>
					["running", "waiting_approval", "waiting_input", "queued"].includes(
						run.status,
					),
				)
				.map((run) => run.id),
		);
		for (const message of session.messages) {
			// The app's own wake-up prompts are for the model, not the person.
			if (message.role === "user" && message.metadata?.hidden === true)
				continue;
			if (
				message.role === "assistant" &&
				message.metadata?.partial === true &&
				!message.toolRequest &&
				message.runId &&
				liveRunIds.has(message.runId)
			)
				continue;
			timeline.push({
				timestamp: Date.parse(message.createdAt) || 0,
				history: message,
			});
		}
		// A subagent's rich task-card (title, "Subagent steps", "View
		// output") only ever exists in the live view — it comes from "task"
		// events, which aren't session messages and so were never part of
		// the replay above. Reopening a session showed nothing for a
		// subagent's own work beyond whatever generic tool_request/
		// tool_result rows happened to survive next to it, which read as a
		// wall of meaningless "Ran N commands" groups with no way to open
		// what any of it actually did.
		//
		// listTasks()/task/result go through TaskGraphScheduler, which is
		// in-memory only and resets on every daemon restart — it holds the
		// taskId->subagentRunId mapping and the short human-facing
		// description ("Scan MR for bugs"), neither of which survives a
		// restart. A subagent run itself is durable (DurableEventStore),
		// so use listSubagents() instead: it has no short description, only
		// the full prompt as `objective`, so the reconstructed title is a
		// truncated version of that rather than the nicer original one —
		// still far better than nothing being there at all. The taskId this
		// card is keyed by is the subagentRunId itself; postSubagentDetail()
		// and hitchquill.viewTaskOutput both already fall back to treating an
		// unrecognized id as a subagentRunId directly for exactly this case.
		// The short, human-written title ("Scan MR for bugs") lives only in
		// the "task" tool_request's own arguments — toolArguments() persists
		// {description, prompt, ...} on the assistant message that spawned
		// it (see server.ts) — which IS part of session.messages and so
		// does survive a restart, unlike TaskGraphScheduler's in-memory copy
		// of the same description. There's no durably-stored link from that
		// tool_request straight to the subagentRunId it produced, but its
		// `prompt` argument is the exact same string SubagentManager stores
		// as the run's `objective` — match on that instead of falling back
		// to a truncated, less readable objective for every reconstructed
		// title.
		const descriptionByPrompt = new Map<string, string>();
		for (const message of session.messages) {
			if (message.role !== "assistant" || message.toolRequest?.tool !== "task")
				continue;
			const args = message.toolRequest.arguments as
				| { description?: string; prompt?: string }
				| undefined;
			if (args?.description && args.prompt) {
				descriptionByPrompt.set(args.prompt, args.description);
			}
		}
		let restoredSubagents: RestoredSubagentRun[] = cached?.subagents ?? [];
		try {
			// Filtering listSubagents() by a specific run.id assumes a
			// subagent's recorded parentRunId always matches one of this
			// session's own run ids exactly — a real assumption, not a
			// guaranteed one, and if it's ever off (a stale/rotated run id
			// on either side, a run.id that's a client-only convenience
			// value rather than what the daemon actually stamped the
			// subagent with, ...) the whole reconstruction silently finds
			// nothing, same symptom as the wrong-store bug this replaced.
			// sessionId is a more direct, unambiguous correlation — it's
			// set once, from this same session's id, when the subagent is
			// spawned (executeTaskTool passes params.sessionId straight
			// through) — so fetch every subagent run and filter by that
			// instead of trusting the parentRunId indirection.
			const subagentRuns =
				cached?.subagents ??
				((await withLoadingDeadline(
					this.daemon.listSubagents(),
					8_000,
					"Subagent history",
				)) as RestoredSubagentRun[]);
			restoredSubagents = subagentRuns;
			for (const subagentRun of subagentRuns) {
				if (subagentRun.sessionId !== session.id) continue;
				// A side question's helper is not a card: its answer shows under
				// the question.
				if (subagentRun.objective.startsWith(SIDE_QUESTION_OBJECTIVE_PREFIX))
					continue;
				const description = descriptionByPrompt.get(subagentRun.objective);
				const title =
					description ||
					(subagentRun.objective.length > 70
						? `${subagentRun.objective.slice(0, 70)}…`
						: subagentRun.objective);
				timeline.push({
					timestamp: subagentRun.createdAt
						? Date.parse(subagentRun.createdAt) || 0
						: 0,
					post: () =>
						this.post({
							type: "taskHistory",
							event: {
								type:
									subagentRun.status === "completed"
										? "completed"
										: subagentRun.status === "failed" ||
												subagentRun.status === "cancelled" ||
												subagentRun.status === "interrupted"
											? "failed"
											: "started",
								taskId: subagentRun.id,
								title,
								result: subagentRun.result,
								error: subagentRun.error,
								interrupted: subagentRun.status === "interrupted",
							},
						}),
				});
			}
		} catch {
			// Best-effort — a chat with no background tasks at all (the
			// common case, and the vast majority of sessions) has nothing to
			// fetch here.
		}
		if (!cached)
			ChatView.rememberTranscript(
				this.daemon,
				session,
				restoredSubagents,
				generation,
			);
		// Context compactions show as dividers where they happened.
		// A long chat slides its compaction forward every turn, so the record
		// list can hold dozens. Mark only the ones that kept something, and
		// not the same size twice in a row ("32 tokens kept" fifty times).
		let previousKept: number | undefined;
		const sortedCompactions = [...(session.compactions ?? [])].sort(
			(a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0),
		);
		for (const compaction of sortedCompactions) {
			if (
				compaction.status === "preview" ||
				compaction.status === "rolled-back" ||
				compaction.estimatedTokens <= 64 ||
				compaction.estimatedTokens === previousKept
			)
				continue;
			previousKept = compaction.estimatedTokens;
			timeline.push({
				timestamp: Date.parse(compaction.createdAt) || 0,
				post: () =>
					this.post({
						type: "compactionMarker",
						afterTokens: compaction.estimatedTokens,
					}),
			});
		}
		// A cloud task's lines (/cloud …, "Cloud task started", how it ended)
		// are only in this chat's local record, not in the daemon's session, so
		// a reopened or updated app showed the chat as if it had never started
		// one. Put them back where they happened.
		for (const item of unsentDraftMessages(
			this.draft.history,
			new Set(session.messages.map((message) => message.id)),
		)) {
			timeline.push({
				timestamp: Date.parse(item.createdAt) || 0,
				post: () => this.post({ type: "history", ...item }),
			});
		}
		for (const item of this.draft.history) {
			if (!isCloudEntry(item)) continue;
			// An orchestration is shown as its card, in the turn whose plan became
			// it (see `orchestrations` below), not as a line placed by the clock.
			if (item.orchestration?.runId) continue;
			timeline.push({
				timestamp: Date.parse(item.createdAt) || 0,
				post: () =>
					this.post({
						type: "cloudEcho",
						id: item.id,
						role: item.role,
						text: item.text,
					}),
			});
		}
		// Stable sort: two entries at the exact same timestamp (a subagent
		// spawned in the same instant as its own tool_request message, for
		// instance) keep whatever relative order they were pushed in above
		// (messages first, so a "task" tool_request still lands right
		// before the card it spawned rather than after).
		timeline.sort((a, b) => a.timestamp - b.timestamp);
		// Name the model on each restored turn: the run records which model
		// ran it (older runs only have it inside provider-reported usage).
		const modelByRun = runModelsById(session.runs);
		const costByRun = scheduledRunCosts(session.title, session.runs);
		let batch: Array<Record<string, unknown>> = [];
		let batchBytes = 0;
		const flush = () => {
			if (batch.length === 0) return;
			this.post({ type: "historyBatch", items: batch });
			batch = [];
			batchBytes = 0;
		};
		for (const item of timeline) {
			if (!item.history) {
				flush();
				item.post?.();
				continue;
			}
			const message = item.history;
			const payload = {
				id: message.id,
				role: message.role,
				text: message.content,
				images: message.images,
				toolCallId: message.toolCallId,
				toolRequest: message.toolRequest,
				metadata: message.metadata,
				dispatchFailed: message.metadata?.dispatchFailed === true,
				createdAt: message.createdAt,
				runId: message.runId,
				model: message.runId ? modelByRun.get(message.runId) : undefined,
				runCostUsd: message.runId ? costByRun.get(message.runId) : undefined,
			};
			const bytes = JSON.stringify(payload).length;
			if (batch.length >= 24 || batchBytes + bytes > 128 * 1024) flush();
			if (bytes > 128 * 1024) this.post({ type: "history", ...payload });
			else {
				batch.push(payload);
				batchBytes += bytes;
			}
		}
		flush();
		void this.postHistoryExtras(session);
		void this.daemon
			.listChatProcesses(session.id)
			.then((processes) => {
				if (this.sessionId === session.id)
					this.post({ type: "chatProcessSnapshots", processes });
			})
			.catch(() => undefined);
		this.postMetadata();
		this.post({ type: "queue", items: session.steeringQueue });
		const latestRun = session.runs.at(-1);
		const recoverable = latestRun?.status === "interrupted";
		// Every stopped turn can be resumed: its recorded steps stay in the
		// model's history, so Resume continues instead of starting over.
		const resumable = Boolean(this.resumableRunId);
		// Only an interrupted run needs a word on reopen: it has no failure
		// or stop message in the transcript. Failed and stopped runs already
		// show theirs, with Resume and Retry on the newest.
		if (recoverable)
			this.post({
				type: "resumeNotice",
				text: isBusiness()
					? "That reply was interrupted. Your chat is safe."
					: "The previous run was interrupted.",
				resumable,
			});
		this.post({ type: "status", text: "Recovered conversation" });
		// The run is still going: show it working, not an idle chat.
		if (this.running && this.foregroundRunId)
			this.post({
				type: "resumeRunning",
				runId: this.foregroundRunId,
				startedAt: session.runs.find((run) => run.id === this.foregroundRunId)
					?.startedAt,
			});
		this.applyPanelTitle();
		this.postWorkspaceInfo();
		void this.postRestoredContextUsage();
		// Only a direct "open this chat" gesture should bring its tab to the
		// front once loading finishes -- a background reload (the webview's
		// own "ready" handshake, a restored panel after Reload Window, or
		// startup restoring every previously-open draft) has no business
		// yanking the user back to a tab they may have already switched
		// away from while this was still loading.
		if (reveal) this.focus();
	}

	/** After a replay: each run's latest plan, and the checkpoints its edits
	 * made, so restored turns get their plan and an Undo-able change summary.
	 * Checkpoints carry no run id, so they are matched by time window and by
	 * the paths that run's edit calls touched. */
	private async postHistoryExtras(session: Session): Promise<void> {
		const plans: Record<string, unknown> = {};
		const editedPaths = new Map<string, string[]>();
		for (const run of session.runs) {
			const plan = (run as { plan?: { items?: unknown[] } }).plan;
			if (plan?.items?.length) plans[run.id] = plan;
		}
		for (const message of session.messages) {
			const request = message.toolRequest;
			if (!message.runId || !request || !EDIT_TOOLS.has(request.tool)) continue;
			const args = request.arguments as {
				path?: unknown;
				edits?: Array<{ path?: unknown }>;
			};
			const paths = [
				args.path,
				...(Array.isArray(args.edits)
					? args.edits.map((edit) => edit?.path)
					: []),
			].filter((path): path is string => typeof path === "string" && !!path);
			editedPaths.set(message.runId, [
				...(editedPaths.get(message.runId) ?? []),
				...paths,
			]);
		}
		const checkpoints: Record<string, string[]> = {};
		if (editedPaths.size > 0) {
			try {
				const all = await withLoadingDeadline(
					this.daemon.listCheckpoints(),
					3_000,
					"Checkpoint history",
				);
				for (const run of session.runs) {
					const paths = editedPaths.get(run.id);
					if (!paths?.length) continue;
					const from = Date.parse(run.startedAt) - 1_000;
					const to =
						Date.parse(run.completedAt ?? run.updatedAt) + 5_000 || Infinity;
					const touches = (checkpointPath: string) =>
						paths.some(
							(path) =>
								checkpointPath === path ||
								checkpointPath.endsWith(`/${path.replace(/^\.?\//, "")}`) ||
								path.endsWith(`/${checkpointPath.replace(/^\.?\//, "")}`),
						);
					const ids = all
						.filter((checkpoint) => {
							const at = Date.parse(checkpoint.createdAt);
							return at >= from && at <= to && checkpoint.paths.some(touches);
						})
						.map((checkpoint) => checkpoint.id);
					if (ids.length) checkpoints[run.id] = ids;
				}
			} catch {
				// Best-effort: the summary still shows, without Undo.
			}
		}
		// The canvases and pages each run wrote, so reopening the chat shows their
		// cards again (live, a card is posted only as the turn ends).
		const canvases: Record<
			string,
			Array<{
				path: string;
				publishPath?: string;
				published?: { url: string; changed: boolean };
			}>
		> = {};
		const made = this.madeForYou().filter(
			(item) =>
				item.path &&
				(item.kind === "canvas" ||
					(item.kind === "page" && /\.html?$/i.test(item.path))),
		);
		if (made.length) {
			const root = this.draft.workspaceRoot;
			for (const [runId, paths] of editedPaths) {
				const cards: Array<{ path: string; publishPath?: string }> = [];
				for (const item of made) {
					const file = item.path as string;
					const wrote = paths.some(
						(path) =>
							file === path ||
							file.endsWith(`/${path.replace(/^\.?\//, "")}`) ||
							path.endsWith(`/${file.replace(/^\.?\//, "")}`),
					);
					if (!wrote || cards.some((card) => card.path === file)) continue;
					const inside = root ? relative(root, file) : undefined;
					const published = this.publishedState(file);
					cards.push({
						path: file,
						...(published ? { published } : {}),
						...(inside && !inside.startsWith("..") && !isAbsolute(inside)
							? { publishPath: inside }
							: {}),
					});
				}
				if (cards.length) canvases[runId] = cards;
			}
		}
		// The orchestrations this chat's plans became, by the run that proposed them.
		const orchestrations: Record<
			string,
			Array<{ folderId: string; title: string; steps: number }>
		> = {};
		for (const item of this.draft.history) {
			const started = item.orchestration;
			if (!started?.runId) continue;
			const forRun = orchestrations[started.runId] ?? [];
			forRun.push({
				folderId: started.folderId,
				title: started.title,
				steps: started.steps,
			});
			orchestrations[started.runId] = forRun;
		}
		if (this.sessionId !== session.id) return;
		await this.showPendingInputs(session.id);
		if (this.sessionId !== session.id) return;
		this.post({
			type: "historyComplete",
			plans,
			checkpoints,
			canvases,
			orchestrations,
			activeRunIds: session.runs
				.filter((run) =>
					["queued", "running", "waiting_approval", "waiting_input"].includes(
						run.status,
					),
				)
				.map((run) => run.id),
		});
	}

	/** A question or plan the chat asked before this page opened was only ever
	 * sent live, so a page that opened after it showed a chat that looked busy
	 * while it waited on the person (the Grid showed the question; the chat did
	 * not). Ask the daemon what is still open and show it as if it had just
	 * arrived. One already seen live is not shown twice. */
	private async showPendingInputs(sessionId: string): Promise<void> {
		try {
			const { items } = await this.daemon.pendingInputs(sessionId);
			for (const item of items) {
				const requestId = String(item.event.requestId ?? "");
				if (this.pendingInputs.has(`${item.runId}:${requestId}`)) continue;
				if (this.pendingApprovals.has(`${item.runId}:${requestId}`)) continue;
				this.onUpdate(sessionId, item.runId, item.event as AgentEvent);
			}
		} catch {
			// An older daemon has no such list; the chat just shows what it had.
		}
	}

	// Reopening a session (a closed tab, or after Reload Window) replays the
	// message history but the context ring/popover only ever come from a
	// live "context_usage" event during a run — nothing re-sent one on
	// reopen, so the ring fell back to its default "nothing sent yet" state
	// even for a chat with a long history. Ask the daemon to recompute it
	// from the restored history instead of leaving it blank.
	private async postRestoredContextUsage(modelId?: string): Promise<void> {
		try {
			const usage = await this.daemon.getContextUsage(
				this.sessionId,
				modelId ?? this.loadedSession?.activeModel,
				0,
				this.draft.chatBudgetUsd,
			);
			this.post({ type: "contextMeter", usage });
		} catch {
			// Best-effort — the ring just stays at its default state.
		}
	}

	private forking?: Promise<void>;

	/** Forks and side chats are never started twice at once by repeated clicks. */
	async fork(throughMessageId?: string, sideChat = false): Promise<void> {
		this.forking ??= this.forkOnce(throughMessageId, sideChat).finally(() => {
			this.forking = undefined;
		});
		return this.forking;
	}

	private async forkOnce(
		throughMessageId?: string,
		sideChat = false,
	): Promise<void> {
		if (!this.isBound) {
			await this.openDraftFork(this.state, sideChat);
			return;
		}
		const fork = await this.daemon.forkSession(this.sessionId, {
			throughMessageId,
			sideChat,
			title: sideChat
				? `Side chat · ${this.loadedSession?.title || "Conversation"}`
				: undefined,
		});
		// The fork starts with what this chat had open: its merge requests and
		// tickets, and the files it made. The transcript alone does not name them
		// all (its older part is archived, and some were added by hand).
		await this.carryOverTo(fork.id);
		// Open it beside this chat. Loading it into this tab (openSession) would
		// repoint the tab's saved chat at the fork, so the original chat lost its
		// tab, and deleting "the side chat" then looked like deleting the main one.
		await vscode.commands.executeCommand(
			"hitchquill.openChatSessionBeside",
			fork.id,
		);
	}

	/** Gives a fork the merge requests, tickets and made files of this chat. */
	async carryOverTo(forkId: string): Promise<void> {
		try {
			await this.draftStore.ensure(forkId, {
				model: this.draft.model,
				profile: this.draft.profile,
				sessionId: forkId,
				permissionMode: this.draft.permissionMode,
			});
			const union = <T>(
				mine: T[],
				theirs: T[] | undefined,
				key: (item: T) => string,
			): T[] => {
				const seen = new Set((theirs ?? []).map(key));
				return [
					...(theirs ?? []),
					...mine.filter((item) => !seen.has(key(item))),
				];
			};
			const from = [this.sessionId, this.draftId].filter(Boolean);
			await this.draftStore.update(forkId, (current) => ({
				mergeRequestUrls: union(
					[...this.chatMergeRequests.keys()],
					current.mergeRequestUrls,
					(url) => url,
				),
				dismissedMergeRequestUrls: union(
					this.draft.dismissedMergeRequestUrls ?? [],
					current.dismissedMergeRequestUrls,
					(url) => url,
				),
				jiraTickets: union(
					[...this.chatJiraTickets.values()].map(({ key, url }) => ({
						key,
						...(url ? { url } : {}),
					})),
					current.jiraTickets,
					(ticket) => ticket.key,
				),
				madeForYouFrom: union(from, current.madeForYouFrom, (id) => id),
			}));
		} catch {
			// The fork still opens; it just shows what its transcript names.
		}
	}

	/** Continue a stopped turn (Resume), or ask for it again keeping what it
	 * already did ("Retry with what was done"). Neither rewinds: the stopped
	 * turn's steps stay in the transcript and in the model's history. */
	async resume(
		intent: "resume" | "retry" = "resume",
		runId?: string,
	): Promise<void> {
		if (this.running) return;
		this.running = true;
		this.post({
			type: "status",
			text: intent === "retry" ? "Retrying…" : "Resuming…",
			state: "working",
		});
		try {
			await this.daemon.resumeSession(
				this.sessionId,
				runId ?? this.resumableRunId,
				undefined,
				this.chatModel() || undefined,
				daemonPermissionMode(this.draft.permissionMode),
				intent,
			);
			this.resumableRunId = undefined;
			this.post({ type: "status", text: "Working…", state: "working" });
		} catch (error) {
			this.running = false;
			this.post({
				type: "banner",
				text: `Could not ${intent === "retry" ? "retry" : "resume"} the stopped turn: ${String(error)}`,
				kind: "error",
			});
		}
	}

	// Every plan is kept as Markdown under .hitchquill/plans/ in the repository the
	// chat works in (not whichever folder the window opened first): a proposed
	// plan (propose_plan), a revision, an edited approval, the Plan-mode reply
	// itself, and the to-do list the agent keeps while it works. One file per
	// chat holds the latest version; the version it replaces is archived next
	// to it, so "update the plan" never loses the earlier one. `announce`
	// offers the switch-to-Agent banner, which a plan card already covers.
	private planDirectory(): vscode.Uri {
		const root = this.gitRoot();
		return root
			? vscode.Uri.joinPath(vscode.Uri.file(root), ".hitchquill", "plans")
			: vscode.Uri.file(join(homedir(), ".hitchquill", "plans"));
	}

	/** `.hitchquill/` never shows up in a repository's git status: a `*`
	 * `.gitignore` inside it ignores the folder and itself. */
	private async keepHitchQuillFolderIgnored(
		planDir: vscode.Uri,
	): Promise<void> {
		const ignore = vscode.Uri.joinPath(planDir, "..", ".gitignore");
		try {
			await vscode.workspace.fs.stat(ignore);
		} catch {
			try {
				await vscode.workspace.fs.writeFile(ignore, Buffer.from("*\n", "utf8"));
			} catch {
				// Read-only workspace: the plan write reports its own failure.
			}
		}
	}

	private planName(): string {
		return planFileName(this.draft.title || "plan", this.draft.id);
	}

	/** Where a path in a plan points: repository-relative, absolute or file:. */
	private planImageUri(path: string): vscode.Uri | undefined {
		if (path.startsWith("file:")) return vscode.Uri.parse(path);
		if (isAbsolute(path)) return vscode.Uri.file(path);
		const root = this.gitRoot();
		return root ? vscode.Uri.file(join(root, path)) : undefined;
	}

	/** The image files a plan shows, as data addresses the chat card can draw. */
	private async planImageData(plan: string): Promise<Record<string, string>> {
		const images: Record<string, string> = {};
		for (const path of planImagePaths(plan)) {
			try {
				const uri = this.planImageUri(path);
				if (!uri) continue;
				const extension = uri.path.split(".").pop()?.toLowerCase() ?? "";
				const mime = PLAN_IMAGE_MIME[extension];
				if (!mime) continue;
				const bytes = await vscode.workspace.fs.readFile(uri);
				// A few large mocks would swamp the chat; the plan file still shows them.
				if (bytes.byteLength > 4_000_000) continue;
				images[path] =
					`data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
			} catch {
				// A missing file leaves its caption in place of the picture.
			}
		}
		return images;
	}

	private async savePlanFile(
		planText: string,
		announce = true,
		status: PlanStatus = "proposed",
		feedback?: string,
	): Promise<void> {
		if (!planText.trim()) return;
		try {
			const dir = this.planDirectory();
			await vscode.workspace.fs.createDirectory(dir);
			await this.keepHitchQuillFolderIgnored(dir);
			const uri = vscode.Uri.joinPath(dir, `${this.planName()}.md`);
			const previous = await vscode.workspace.fs.readFile(uri).then(
				(bytes) => Buffer.from(bytes).toString("utf8"),
				() => undefined,
			);
			if (previous && planBody(previous) !== planText.trim()) {
				const history = vscode.Uri.joinPath(dir, "history");
				await vscode.workspace.fs.createDirectory(history);
				await vscode.workspace.fs.writeFile(
					vscode.Uri.joinPath(
						history,
						archivedPlanName(this.planName(), new Date()),
					),
					Buffer.from(previous, "utf8"),
				);
			}
			await vscode.workspace.fs.writeFile(
				uri,
				Buffer.from(
					planDocument({
						title: this.draft.title || "Plan",
						body: absolutizePlanImages(planText, (path) =>
							this.planImageUri(path)?.toString(),
						),
						status,
						at: new Date(),
						feedback,
					}),
					"utf8",
				),
			);
			this.draft.planFilePath = uri.toString();
			await this.persistDraft();
			if (announce)
				this.post({
					type: "planSaved",
					path: vscode.workspace.asRelativePath(uri),
				});
		} catch {
			// Best-effort — the plan is still visible in the chat transcript
			// even if writing the file failed (e.g. read-only workspace).
		}
	}

	/** The agent's to-do list, rewritten as it changes. */
	private planProgressTimer?: ReturnType<typeof setTimeout>;
	private savePlanProgress(event: {
		items: Array<{ text: string; status: string }>;
		explanation?: string;
	}): void {
		clearTimeout(this.planProgressTimer);
		this.planProgressTimer = setTimeout(async () => {
			try {
				const dir = this.planDirectory();
				await vscode.workspace.fs.createDirectory(dir);
				await vscode.workspace.fs.writeFile(
					vscode.Uri.joinPath(dir, `${this.planName()}.progress.md`),
					Buffer.from(
						progressDocument({
							title: this.draft.title || "Plan",
							items: event.items,
							explanation: event.explanation,
							at: new Date(),
						}),
						"utf8",
					),
				);
			} catch {
				// Same as savePlanFile: the list is still in the chat.
			}
		}, 800);
	}

	/** The plan waiting for a decision, newest first. */
	private pendingPlanText(): string | undefined {
		return [...this.proposedPlans.values()].at(-1);
	}

	/** Brings the Plan tab forward in the side panel now if this chat is the
	 * one in front, else when it next is. The tab belongs to this chat, so a
	 * plan never opens beside a different one. */
	private showPlanPreviewWhenSeen(): void {
		if (this.chatIsActive) void this.showPlanTab();
		else this.planPreviewWaiting = true;
	}

	private openWaitingPlanPreview(): void {
		if (!this.planPreviewWaiting || !this.chatIsActive) return;
		this.planPreviewWaiting = false;
		void this.showPlanTab();
	}

	private async showPlanTab(): Promise<void> {
		if (!this.pendingPlanText()) return void this.openPlanPreview(false);
		try {
			await vscode.commands.executeCommand("hitchquill.reviewPlan");
		} catch {
			await this.openPlanPreview(false);
		}
	}

	/** Shows the saved plan rendered, beside the chat. */
	private async openPlanPreview(focus: boolean): Promise<void> {
		if (!this.draft.planFilePath) return;
		const uri = vscode.Uri.parse(this.draft.planFilePath);
		try {
			await vscode.commands.executeCommand("markdown.showPreviewToSide", uri);
		} catch {
			await vscode.window.showTextDocument(uri, {
				preview: false,
				preserveFocus: !focus,
				viewColumn: vscode.ViewColumn.Beside,
			});
		}
	}

	async export(format: "json" | "markdown" = "markdown"): Promise<void> {
		const result = await this.daemon.exportSession(this.sessionId, format);
		const extension = format === "markdown" ? "md" : "json";
		const defaultName = `${safeFileName(this.loadedSession?.title || "hitchquill-conversation")}.${extension}`;
		const workspace = vscode.workspace.workspaceFolders?.[0];
		const uri = await vscode.window.showSaveDialog({
			title: "Export HitchQuill transcript",
			defaultUri: workspace
				? vscode.Uri.joinPath(workspace.uri, defaultName)
				: vscode.Uri.file(defaultName),
			filters:
				format === "markdown" ? { Markdown: ["md"] } : { JSON: ["json"] },
		});
		if (!uri) return;
		await vscode.workspace.fs.writeFile(
			uri,
			Buffer.from(result.content, "utf8"),
		);
		void vscode.window.showInformationMessage(
			`HitchQuill transcript exported to ${uri.fsPath}.`,
		);
	}

	private stopping?: Promise<void>;
	private forceStopRequested = false;
	private idleChecks = 0;
	private idleTimer: ReturnType<typeof setInterval> | undefined;

	/**
	 * A chat that shows "working" has to be working. If the run ended without
	 * its end reaching this chat (a daemon restart, a dropped event), nothing
	 * would ever clear it, and Stop would have nothing to stop. While the chat
	 * shows a run, ask the daemon now and then; after two answers of "no run"
	 * in a row (a run that has only just started isn't counted), reset it.
	 */
	private startIdleCheck(): void {
		if (this.idleTimer) return;
		this.idleTimer = setInterval(() => void this.checkStillRunning(), 8_000);
		this.idleTimer.unref?.();
	}

	/** The chat list found that the daemon is not running this chat. If this
	 * chat still shows a run, reset it now (one answer is enough: the list
	 * already asked twice). */
	settleIfDaemonIdle(sessionId: string): void {
		if (sessionId !== this.sessionId || !this.running) return;
		this.idleChecks = 1;
		void this.checkStillRunning();
	}

	private async checkStillRunning(): Promise<void> {
		if (
			!this.running ||
			this.stopping ||
			!this.isBound ||
			!this.daemon.running
		) {
			this.idleChecks = 0;
			return;
		}
		try {
			const { active } = await this.daemon.sessionActivity(this.sessionId);
			this.idleChecks = active ? 0 : this.idleChecks + 1;
		} catch {
			// An unreachable daemon is the connection state's business.
			return;
		}
		if (this.idleChecks < 2 || !this.running) return;
		this.idleChecks = 0;
		this.settleStopped(
			this.foregroundRunId,
			"This chat's run had already ended, so it was reset.",
		);
	}

	/**
	 * Stop. It always shows that the press registered, always says how it
	 * ended, and doesn't trust the run to stop on its own: it checks the
	 * chat really went quiet, ends the run if it didn't, and resets a chat
	 * the daemon no longer has running. Pressing Stop again while it's
	 * stopping ends the run at once.
	 */
	async cancel(): Promise<void> {
		if (this.stopping) {
			this.forceStopRequested = true;
			this.post({ type: "stopping", state: "forcing" });
			this.post({ type: "status", text: "Ending the run…", state: "working" });
			return this.stopping;
		}
		this.forceStopRequested = false;
		this.stopping = this.stopChat().finally(() => {
			this.stopping = undefined;
			this.forceStopRequested = false;
		});
		return this.stopping;
	}

	private async stopChat(): Promise<void> {
		const runId = this.foregroundRunId;
		this.post({ type: "stopping", state: "requested" });
		this.post({ type: "status", text: "Stopping…", state: "working" });
		if (!this.isBound) {
			this.settleStopped(runId, "Stopped.");
			return;
		}
		const outcome = await this.daemon.stopSession(this.sessionId, {
			uiEnded: () => !this.running,
			shouldForce: () => this.forceStopRequested,
			onStage: (stage) => {
				if (stage === "forcing") {
					this.post({ type: "stopping", state: "forcing" });
					this.post({
						type: "status",
						text: "Still stopping — ending the run…",
						state: "working",
					});
				}
			},
		});
		this.post({ type: "stopping", state: "done" });
		if (outcome === "unreachable" || outcome === "stuck") {
			// The run may still be going: don't claim otherwise. Say what to do.
			this.post({
				type: "banner",
				text:
					outcome === "unreachable"
						? "HitchQuill couldn't reach the agent daemon to stop this chat. Restart the daemons, then try again."
						: "This chat didn't stop, even when ended by force. Restart the agent daemons to stop it.",
				kind: "error",
				action: { label: "Restart daemons", type: "restartDaemons" },
			});
			this.post({ type: "status", text: "Couldn't stop", state: undefined });
			return;
		}
		// The daemon says nothing is running. If this chat still shows a run
		// (its end never reached it), reset it instead of leaving it "working".
		if (this.running || this.foregroundRunId)
			this.settleStopped(
				runId,
				outcome === "idle"
					? "Nothing was running in this chat, so it was reset."
					: "Stopped.",
			);
		else
			this.post({
				type: "status",
				text:
					outcome === "idle" ? "Nothing is running in this chat." : "Stopped",
				state: undefined,
			});
	}

	/** Ends the chat's running state the way a stopped run would. */
	private settleStopped(runId: string | undefined, message: string): void {
		this.onUpdate(this.sessionId, runId ?? "stopped", {
			type: "error",
			message,
			cancelled: true,
		});
		this.running = false;
		this.foregroundRunId = undefined;
	}

	async respondToApproval(approved: boolean): Promise<void> {
		const approval = this.currentApproval;
		if (!approval) {
			return;
		}
		await this.daemon.decideApproval(
			this.sessionId,
			approval.runId,
			approval.requestId,
			approved,
		);
		this.forgetApproval(approval.runId, approval.requestId);
	}

	private forgetApproval(runId: string, requestId: string): void {
		this.pendingApprovals.delete(`${runId}:${requestId}`);
		if (
			this.currentApproval?.runId === runId &&
			this.currentApproval.requestId === requestId
		)
			this.currentApproval = [...this.pendingApprovals.values()].at(-1);
	}

	/** Show a short local fallback immediately; the model title is requested
	 * after session/prompt has created the durable session. */
	private renameFromFirstPrompt(prompt: string): string | undefined {
		const titlePrompt = mergeRequestNumber(prompt)
			? prompt.replace(/https?:\/\/\S+/g, " ")
			: prompt;
		const singleLine = titlePrompt.replace(/\s+/g, " ").trim();
		if (!singleLine) return undefined;
		const words = singleLine.split(" ");
		const shortened = words
			.slice(0, 6)
			.join(" ")
			.replace(/[,:;.!?]+$/, "");
		const fallback =
			shortened.length > 60
				? `${shortened.slice(0, 57)}…`
				: shortened + (words.length > 6 ? "…" : "");
		const placeholder = titleWithMergeRequestNumber(fallback, prompt, 60);
		this.draft.title = placeholder;
		this.applyPanelTitle(placeholder);
		this.draftBound(this.state);
		this.postMetadata();
		return placeholder;
	}

	private async refineTitleFromPrompt(
		prompt: string,
		placeholder: string,
		runId: string,
	): Promise<void> {
		if (!this.daemon.running) return;
		try {
			// Persist the fallback too. Otherwise a reopened chat reads the
			// daemon's first-prompt title and overwrites the draft's short one.
			if (this.draft.title !== placeholder) return;
			await this.daemon.renameSession(this.sessionId, placeholder);
			if (this.loadedSession) this.loadedSession.title = placeholder;
			await this.persistDraft();
			this.draftBound(this.state);
			this.postMetadata();
			const { title } = await this.daemon.generateTitle(
				prompt,
				this.sessionId,
				runId,
			);
			const cleaned = title
				.replace(/\s+/g, " ")
				.trim()
				.replace(/^["'“”]+|["'“”]+$/g, "");
			// Bail if the user (or a later prompt in a fast-typing race) already
			// renamed the chat away from our own placeholder in the meantime.
			if (!cleaned || this.draft.title !== placeholder) return;
			const current = await this.daemon.getSession(this.sessionId);
			if (current?.title !== placeholder) return;
			const title2 = titleWithMergeRequestNumber(cleaned, prompt);
			await this.daemon.renameSession(this.sessionId, title2);
			this.draft.title = title2;
			if (this.loadedSession) this.loadedSession.title = title2;
			this.applyPanelTitle(title2);
			await this.persistDraft();
			this.draftBound(this.state);
			this.postMetadata();
		} catch {
			// Best-effort — the truncated placeholder title is a fine fallback.
		}
	}

	contextChanged(label: string): void {
		this.draft.context = this.context.attachments;
		void this.persistDraft();
		this.postAttachments();
		this.post({
			type: "status",
			text: `${label} · ${this.context.count} pinned context item${this.context.count === 1 ? "" : "s"}`,
		});
	}

	// Deliberately awaits the persist (unlike contextChanged's normal
	// fire-and-forget) — the Multi-Agent Workspace re-reads draft state
	// right after calling this to refresh the card's own "Context: ..."
	// chip, and that read would otherwise race the write and still show
	// stale data.
	async attachExternalContext(attachment: ContextAttachment): Promise<void> {
		this.context.pin(attachment, attachment.provenance.reason);
		this.draft.context = this.context.attachments;
		await this.persistDraft();
		this.postAttachments();
		this.post({
			type: "status",
			text: `${attachment.label} attached · ${this.context.count} pinned context item${this.context.count === 1 ? "" : "s"}`,
		});
	}

	async attachChat(sourceId: string): Promise<void> {
		await this.onAttachChat(this.draft.id, sourceId);
	}

	/** Drop any attachment(s) sourced from the given chat — used when that
	 * source chat is deleted, so this chat doesn't keep a stale, frozen
	 * reference to a chat that no longer exists. Returns true if anything
	 * was actually removed. */
	async removeAttachedContext(sourceChatId: string): Promise<boolean> {
		const stale = this.context.attachments.filter(
			(attachment) => attachment.metadata.sourceChatId === sourceChatId,
		);
		if (stale.length === 0) return false;
		for (const attachment of stale) this.context.remove(attachment.id);
		this.draft.context = this.context.attachments;
		await this.persistDraft();
		this.postAttachments();
		return true;
	}

	async addSelection(): Promise<boolean> {
		const attachment = await this.context.addSelection(this.daemon);
		if (attachment) this.contextChanged("Selection attached");
		return Boolean(attachment);
	}

	async addTerminal(): Promise<boolean> {
		const attachment = await this.context.addTerminal(this.daemon);
		if (attachment) this.contextChanged("Terminal attached");
		return Boolean(attachment);
	}

	async addTests(): Promise<number> {
		const count = await this.context.addTests(this.daemon);
		if (count) this.contextChanged("Test diagnostics attached");
		return count;
	}

	async attachResources(uris?: string[]): Promise<number> {
		const selected =
			uris && uris.length > 0
				? uris
				: (
						await vscode.window.showOpenDialog({
							title: "Attach files or folders to HitchQuill context",
							canSelectFiles: true,
							canSelectFolders: true,
							canSelectMany: true,
							openLabel: "Review and Attach",
						})
					)?.map((uri) => uri.toString());
		if (!selected?.length) return 0;
		const result = await this.context.addResourceUris(selected, !uris);
		// Images dropped or picked alongside files attach as images instead
		// of being skipped as "binary".
		const images = result.imageUris.length
			? await this.attachImageUris(result.imageUris)
			: 0;
		if (result.added > 0) this.contextChanged("Files attached");
		else this.postAttachments();
		// Every file that did not attach has its own chip with the reason
		// and a fix; the status line just summarizes.
		if (result.failures.length > 0)
			this.post({
				type: "status",
				text: `${result.failures.length} item${result.failures.length === 1 ? "" : "s"} not attached — see the chips above the prompt`,
			});
		return result.added + images;
	}

	/** Attach image files as images; a failure becomes a chip with the reason. */
	private async attachImageUris(uris: readonly vscode.Uri[]): Promise<number> {
		let added = 0;
		for (const uri of uris) {
			const name = basename(uri.fsPath);
			let reason: string | undefined;
			try {
				const bytes = await vscode.workspace.fs.readFile(uri);
				const mimeType = imageMimeType(uri.fsPath);
				if (!mimeType)
					reason =
						"Not attached: this image type isn't supported (use PNG, JPEG, GIF or WebP)";
				else {
					const result = this.images.attachBase64(
						name,
						mimeType,
						Buffer.from(bytes).toString("base64"),
					);
					if (result.added) added++;
					else reason = result.reason;
				}
			} catch (error) {
				reason = `Couldn't read: ${(error as Error).message}`;
			}
			if (reason) this.addImageFailure(name, reason, uri.toString());
		}
		if (added > 0) {
			this.postImages();
			this.post({ type: "status", text: `${added} image(s) attached` });
		}
		this.postAttachments();
		return added;
	}

	private addImageFailure(name: string, reason: string, key = name): void {
		this.context.addFailure({
			id: `failure:image:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`,
			label: name || "Image",
			path: name || "image",
			code: "image",
			reason,
		});
	}

	async chooseImages(): Promise<number> {
		const selected = await vscode.window.showOpenDialog({
			title: "Attach images to HitchQuill prompt",
			canSelectFiles: true,
			canSelectFolders: false,
			canSelectMany: true,
			openLabel: "Attach",
			filters: { Images: ["png", "jpg", "jpeg", "gif", "webp"] },
		});
		if (!selected?.length) return 0;
		return this.attachImageUris(selected);
	}

	/** Images only ever live as base64 inside the session/draft state (see
	 * ImageCollector) -- there is no on-disk copy a user could otherwise drag
	 * out of. This is the one path that writes one out, on explicit request
	 * from the lightbox's "Save as..." button. */
	async saveImage(
		name: string | undefined,
		mimeType: string,
		dataBase64: string,
	): Promise<void> {
		const extension = imageFileExtension(mimeType) ?? "png";
		const defaultName = (name || "image").replace(/\.[^./\\]+$/, "");
		const target = await vscode.window.showSaveDialog({
			title: "Save image",
			defaultUri: vscode.Uri.file(`${defaultName}.${extension}`),
			filters: { Images: [extension] },
		});
		if (!target) return;
		try {
			await vscode.workspace.fs.writeFile(
				target,
				Buffer.from(dataBase64, "base64"),
			);
			void vscode.window.showInformationMessage(
				`HitchQuill: saved ${basename(target.fsPath)}`,
			);
		} catch (error) {
			void vscode.window.showWarningMessage(
				`HitchQuill: couldn't save image — ${(error as Error).message}`,
			);
		}
	}

	get contextCount(): number {
		return this.context.count;
	}

	dispose(): void {
		this.disposed = true;
		// A question still waiting for a click is given up with the chat.
		for (const resolve of this.cloudChoices.values()) resolve(undefined);
		this.cloudChoices.clear();
		this.confirm.dispose();
		if (this.idleTimer) clearInterval(this.idleTimer);
		if (this.serverTimer) clearInterval(this.serverTimer);
		if (this.mergeRequestTimer) clearTimeout(this.mergeRequestTimer);
		if (this.jiraRetryTimer) clearTimeout(this.jiraRetryTimer);
		if (this.harnessRetryTimer) clearTimeout(this.harnessRetryTimer);
		for (const disposable of this.disposables.splice(0)) disposable.dispose();
		this.context.dispose();
		this.workLocationSubscription?.dispose();
		this.jiraSavedSubscription?.dispose();
		this.gitWatcher?.dispose();
		this.gitFileWatcher?.dispose();
		if (this.gitStatsTimer) clearTimeout(this.gitStatsTimer);
		if (this.reviewTimer) clearTimeout(this.reviewTimer);
		this.reviewEmitter.dispose();
		// Mirror of the warm-up in the "ready" handler: tear the custom-harness
		// process down as soon as its chat closes rather than leaving it
		// running idle indefinitely. Also fires on Reload Window (which
		// disposes and re-serializes every panel) — that's an acceptable
		// tradeoff for actually freeing the process on a real close, and the
		// panel's own re-serialize path just re-warms it if needed.
		if (this.daemon.running) {
			void this.daemon.coolDownHarness(this.sessionId).catch(() => undefined);
		}
	}

	async attachContext(): Promise<void> {
		const selectedKind = await showQuickPick(
			[
				{
					label: "@file",
					description: "Attach a workspace file",
					contextKind: "file",
				},
				{
					label: "@folder",
					description: "Search files within a folder",
					contextKind: "folder",
				},
				{
					label: "@symbol",
					description: "Attach a workspace symbol",
					contextKind: "symbol",
				},
				{
					label: "@selection",
					description: "Attach the active editor selection",
					contextKind: "selection",
				},
				{
					label: "@terminal",
					description: "Attach safe active-terminal metadata",
					contextKind: "terminal",
				},
				{
					label: "@codebase",
					description: "Search across the current codebase",
					contextKind: "codebase",
				},
			] satisfies Array<{
				label: string;
				description: string;
				contextKind: ContextEntryKind;
			}>,
			{
				title: "Attach context",
				placeHolder: "Choose a canonical context source",
			},
		);
		if (!selectedKind) return;
		if (selectedKind.contextKind === "selection") {
			const attachment = await this.context.addSelection(this.daemon);
			if (!attachment) {
				void vscode.window.showInformationMessage(
					"Select code before attaching @selection.",
				);
				return;
			}
			this.contextChanged("@selection attached");
			return;
		}
		if (selectedKind.contextKind === "terminal") {
			const attachment = await this.context.addTerminal(this.daemon);
			if (!attachment) {
				void vscode.window.showInformationMessage(
					"No active terminal is available.",
				);
				return;
			}
			this.contextChanged("@terminal attached");
			return;
		}
		const query = await showInputBox({
			title: `Search ${selectedKind.label}`,
			placeHolder:
				selectedKind.contextKind === "folder"
					? "Folder path or related term"
					: "Path, symbol, or code term",
			prompt: "Searches the canonical HitchQuill context index.",
		});
		if (!query?.trim()) return;
		const items = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Window,
				title: `Searching ${selectedKind.label}`,
			},
			() => this.context.search(this.daemon, selectedKind.contextKind, query),
		);
		const selected = await showQuickPick(
			items.map((attachment) => ({
				label: attachment.label,
				description: `${attachment.kind} · ${attachment.estimatedTokens.toLocaleString()} tokens`,
				detail: [
					attachment.provenance.reason,
					attachment.provenance.freshness,
					attachment.sensitivity,
					attachment.truncated ? "truncated" : undefined,
				]
					.filter(Boolean)
					.join(" · "),
				attachment,
			})),
			{
				title: `Search results for ${selectedKind.label}`,
				placeHolder: items.length
					? "Select context to attach"
					: "No canonical context matched",
				matchOnDescription: true,
				matchOnDetail: true,
			},
		);
		if (!selected) return;
		if (await this.attachWorkspaceFile(selected.attachment)) return;
		this.context.pin(selected.attachment, query);
		this.contextChanged(`${selectedKind.label} attached`);
	}

	/** @file picks a whole workspace file: attach it like a dropped file so it
	 * follows the same whole-or-first-page rules (the daemon's index excerpt
	 * used to cut it at the per-item budget). Ranges/symbols stay as-is. */
	private async attachWorkspaceFile(
		attachment: import("@hitchquill/protocol").ContextAttachment,
	): Promise<boolean> {
		if (attachment.kind !== "file" || attachment.provenance.range) return false;
		const folder = vscode.workspace.workspaceFolders?.[0];
		if (!folder) return false;
		const uri = vscode.Uri.joinPath(folder.uri, attachment.provenance.path);
		try {
			await vscode.workspace.fs.stat(uri);
		} catch {
			return false;
		}
		await this.attachResources([uri.toString()]);
		return true;
	}

	private async fixAttachmentFailure(id: string): Promise<void> {
		const failure: AttachmentFailure | undefined = this.context.failure(id);
		if (!failure) return;
		if (failure.fix?.action === "settings" && failure.fix.setting) {
			await vscode.commands.executeCommand(
				"workbench.action.openSettings",
				failure.fix.setting,
			);
			return;
		}
		if (
			(failure.fix?.action === "allow" || failure.fix?.action === "retry") &&
			failure.uris?.length
		) {
			this.context.dismissFailure(id);
			const result = await this.context.addResourceUris(failure.uris, true);
			if (result.imageUris.length) await this.attachImageUris(result.imageUris);
			if (result.added > 0) this.contextChanged("Attached");
			else this.postAttachments();
		}
	}

	modelChanged(): void {
		this.postModel();
	}

	modelsChanged(): void {
		ChatView.capabilityCaches.get(this.daemon)?.clear();
		this.post({ type: "modelsChanged" });
		this.postModel();
	}

	onConnectionStatus(
		state: "connected" | "disconnected" | "reconnecting",
		detail?: string,
	): void {
		const reconnected =
			this.connectionState !== "connected" && state === "connected";
		this.connectionState = state;
		if (state !== "connected")
			ChatView.capabilityCaches.get(this.daemon)?.clear();
		if (state !== "connected") ChatView.clearTranscriptCache(this.daemon);
		this.post({ type: "connectionState", state });
		if (state === "connected") {
			if (reconnected && this.runningAtDisconnect && this.isBound) {
				this.runningAtDisconnect = false;
				// Same as closing and reopening the chat: show what the daemon has
				// (finished work, or the run still going) instead of an error.
				void this.openSession(this.sessionId, { reveal: false }).catch(
					() => undefined,
				);
			}
			if (reconnected && this.webviewReady) {
				void this.postHarness();
				void this.refreshReasoningEffortModels().then(() => this.postEffort());
			}
			// Being connected is the normal state: only say so after an outage,
			// otherwise just clear any stale offline warning. The business window
			// draws its own note from the connection state, so it needs nothing here.
			if (!isBusiness())
				this.post({
					type: "banner",
					...connectionBanner({
						business: false,
						state: "connected",
						reconnected,
					}),
				});
			this.post({
				type: "status",
				text: this.running ? "Working…" : "Connected",
			});
		} else {
			if (!isBusiness())
				this.post({
					type: "banner",
					...connectionBanner({ business: false, state, detail }),
				});
			this.post({
				type: "status",
				text: state === "reconnecting" ? "Reconnecting…" : "Disconnected",
			});
			// The daemon process dying mid-run (a crash, e.g. SIGABRT) previously
			// left every live artifact of that run stranded: this.running stayed
			// true, the webview's subagent task cards and "N sub-agents running"
			// chip kept showing whatever they last displayed, and any
			// TaskGraphScheduler state those cards depended on (subagentRunId
			// mappings, in-flight events) is gone for good once the daemon
			// restarts -- it's in-memory only. Nothing ever told the webview the
			// run was actually over. Tell it now, so it can mark every still-
			// running subagent card failed and clear the indicator instead of
			// leaving them looking alive forever.
			// The connection dropping does not end the run (the daemon keeps going),
			// so remember it was live and reload it from the daemon on reconnect.
			if (this.running) this.runningAtDisconnect = true;
			this.running = false;
			this.foregroundRunId = undefined;
			this.post({ type: "daemonDisconnected" });
		}
	}

	/** A screenshot the chat took, for its thumbnail (see readScreenshot). */
	private async sendScreenshot(uri: string): Promise<void> {
		const dataUrl = await readScreenshot(uri);
		this.post({ type: "screenshotData", uri, ...(dataUrl ? { dataUrl } : {}) });
	}

	onUpdate(sessionId: string, runId: string, event: AgentEvent): void {
		if (sessionId !== this.sessionId) {
			return;
		}
		if (this.manageGlobalState) {
			this.tasks.update(sessionId, event, runId);
			this.diffs.register(sessionId, runId, event);
		}
		if (event.type === "tool_request") {
			void this.trackToolWorkspace(event.request);
			// A merge request the chat reads, reviews or comments on counts, whoever
			// opened it.
			for (const url of workedOnMergeRequestUrls(
				event.request.tool,
				event.request,
			))
				this.addMergeRequest(url);
			if (
				event.request.tool === "run" &&
				mayRaiseMergeRequest(event.request.command, event.request.args)
			)
				this.mergeRequestCommands.set(event.request.id, {
					command: event.request.command,
					args: event.request.args,
				});
			if (event.request.tool === "task")
				this.subagentRequestIds.add(event.request.id);
			// A ticket the chat reads or changes counts; one it makes is found in
			// the result.
			for (const ref of workedOnJiraKeys(event.request.tool, event.request))
				this.addJiraTicket(ref);
			if (
				(event.request.tool === "mcpTool" &&
					event.request.name === "createJiraIssue") ||
				(event.request.tool === "run" &&
					mayCreateJiraTicket(event.request.command, event.request.args))
			)
				this.jiraRequests.set(event.request.id, {
					tool: event.request.tool,
					fields: event.request,
				});
		} else if (event.type === "tool_result") {
			const jira = this.jiraRequests.get(event.requestId);
			this.jiraRequests.delete(event.requestId);
			if (jira)
				for (const ref of createdJiraTickets(
					jira.tool,
					jira.fields,
					event.result,
				))
					this.addJiraTicket(ref);
			// A sub-agent's report names the merge requests it opened.
			if (this.subagentRequestIds.delete(event.requestId))
				for (const url of mergeRequestUrlsIn(event.result))
					this.addMergeRequest(url);
			const command = this.mergeRequestCommands.get(event.requestId);
			this.mergeRequestCommands.delete(event.requestId);
			if (command)
				for (const url of raisedMergeRequestUrls(
					command.command,
					command.args,
					event.result,
				))
					this.addMergeRequest(url);
		}
		if (event.type === "plan" && event.items.length)
			this.savePlanProgress(event);
		if (event.type === "plan_proposal") {
			// The card cannot read the disk: the images a plan shows travel with it.
			void this.planImageData(event.plan).then((planImages) =>
				this.post({
					type: "event",
					runId,
					event: Object.keys(planImages).length
						? { ...event, planImages }
						: event,
				}),
			);
		} else this.post({ type: "event", runId, event });
		// A routed follow-up may have entered or left the steering queue.
		if (event.type === "followup_routed") void this.syncQueue();
		if (event.type === "text") {
			this.assistantDrafts.set(
				runId,
				(this.assistantDrafts.get(runId) ?? "") + event.text,
			);
		} else if (event.type === "done") {
			this.resumableRunId = undefined;
			const runCostUsd = scheduledRunCostUsd(
				this.loadedSession?.title,
				event.usage,
			);
			if (runCostUsd)
				this.post({ type: "runCost", runId, costUsd: runCostUsd });
			void this.refreshMergeRequestStates();
			void this.refreshJiraTickets();
			const assistantDraft = this.assistantDrafts.get(runId);
			this.assistantDrafts.delete(runId);
			if (assistantDraft)
				this.draft.history.push({
					id: randomUUID(),
					role: "assistant",
					text: assistantDraft,
					createdAt: new Date().toISOString(),
				});
			const runMode = this.runModes.get(runId);
			this.runModes.delete(runId);
			if (
				runMode === "Plan" &&
				assistantDraft &&
				!this.proposedPlanRuns.delete(runId)
			)
				void this.savePlanFile(assistantDraft);
			void this.persistDraft();
			// The daemon brings the chat's rolling summary up to date itself when
			// a turn ends, for every chat however it was run.
		} else if (event.type === "error") {
			this.assistantDrafts.delete(runId);
			this.resumableRunId = runId === "local" ? undefined : runId;
			this.draft.history.push({
				id: randomUUID(),
				role: event.cancelled ? "notice" : "error",
				// A user-initiated Stop surfaces here as a generic error
				// event too (the daemon's abort reason, "cancelled by
				// client" -- see server.ts's "session/cancel" handler),
				// which read as an actual failure rather than what the user
				// just asked for. `cancelled` distinguishes the two; only a
				// genuine failure keeps the daemon's own message text.
				text: event.cancelled ? "Response stopped." : event.message,
				dispatchFailed: runId === "local",
				createdAt: new Date().toISOString(),
			});
			void this.persistDraft();
		}
		this.trackAttention(runId, event);
		if (event.type === "approval_request") {
			this.currentApproval = { runId, requestId: event.requestId };
			this.pendingApprovals.set(
				`${runId}:${event.requestId}`,
				this.currentApproval,
			);
			this.setNeedsAttention(true);
			const subject = event.command
				? [event.command, ...(event.args ?? [])].join(" ")
				: event.reason;
			this.notifyIfAway(
				`approval:${runId}:${event.requestId}`,
				`HitchQuill needs approval in “${this.title}”: ${truncate(subject, 120)}`,
				"warning",
			);
		} else if (event.type === "approval") {
			this.forgetApproval(runId, event.requestId);
			this.setNeedsAttention(this.waitingOnPerson);
		} else if (
			event.type === "run_started" ||
			event.type === "message_started"
		) {
			if (this.endedRuns.has(runId)) return;
			// An orchestrator answering its own check-in, held-steps or wrap-up
			// prompt is routine: it never says "finished" (the chat that started
			// the orchestration is told, and answers, when it really ends).
			if (isRoutineOrchestrationPrompt(event.messageId))
				this.routineRuns.add(runId);
			// A run the daemon started (a parent's steer or wake, a child's own
			// first prompt) has no optimistic bubble here; show its prompt. A
			// queued message starts on its own, possibly long after it was sent
			// (it waits for the current run), and by then the window may not hold
			// it any more (reloaded or restarted while it waited), so its prompt is
			// always looked up: the page ignores one it already shows.
			if (
				event.type === "message_started" ||
				!this.seenPromptRequests.has(event.messageId)
			)
				void this.showDaemonStartedPrompt(runId, event.messageId);
			this.foregroundRunId = runId;
			this.running = true;
			void this.syncQueue();
		} else if (
			event.type === "message_queued" ||
			event.type === "message_removed" ||
			event.type === "queue_reordered"
		) {
			void this.syncQueue();
		} else if (event.type === "done" || event.type === "error") {
			// The run probably spent something; look at the limit again. One that was
			// stopped at the limit says so, and the chat shows the limit banner.
			budgetService()?.noteRunFinished();
			if (event.type === "error" && event.code === "budget_exhausted") {
				void budgetService()?.refresh("forced");
				this.post({ type: "budgetRefused" });
			}
			this.endedRuns.add(runId);
			const foreground = runId === this.foregroundRunId;
			if (foreground) {
				this.running = false;
				this.foregroundRunId = undefined;
			} else if (this.running) {
				// An end for a run this chat was not treating as the current one,
				// while it still shows a run: the current run may have ended too
				// (its own end lost). Ask the daemon straight away instead of
				// waiting out the interval.
				this.idleChecks = 1;
				setTimeout(() => void this.checkStillRunning(), 1_500).unref?.();
			}
			for (const key of [...this.pendingInputs])
				if (key.startsWith(`${runId}:`)) this.pendingInputs.delete(key);
			this.setNeedsAttention(this.waitingOnPerson);
			// A step of an orchestration finishing is not news: the orchestrator
			// watches it, and the person hears when the whole orchestration ends
			// or a step needs them (approvals and questions still notify).
			if (this.isOrchestrationStep()) {
				// no notification
			} else if (
				event.type === "done" &&
				foreground &&
				!this.routineRuns.has(runId)
			)
				void this.notifyFinished(runId);
			else if (event.type === "error" && !event.cancelled)
				this.notifyIfAway(
					`error:${runId}`,
					`HitchQuill stopped with an error in “${this.title}”: ${truncate(event.message, 160)}`,
					"warning",
				);
			void this.syncQueue();
		}
		// Sub-agent (task) events never notify: the task card shows them.
	}

	/** Questions and plan proposals wait on the person like approvals do. */
	/** Where a cloud task starts from: the chat's own worktree when it has
	 * one, so the card and the pushed branch match what the chat is working on,
	 * not the main checkout. */
	private cloudTaskFolder(): string | undefined {
		return this.draft.activeWorktreeRoot ?? this.daemon.workspaceRoot;
	}

	/** What a cloud task suggested by the model would start from: the branch,
	 * how far behind it is, and the uncommitted files. Best effort: the card
	 * is fine without the line. */
	private async postCloudProposalBase(requestId: string): Promise<void> {
		try {
			const base = await vscode.commands.executeCommand<CloudBase | undefined>(
				"hitchquill.cloudTask.describeBase",
				this.cloudTaskFolder(),
			);
			if (!base) return;
			this.post({
				type: "cloudProposalBase",
				requestId,
				text: describeBase(base),
				far: isFarBehind(base),
			});
		} catch {
			// No line is better than a wrong one.
		}
	}

	private trackAttention(runId: string, event: AgentEvent): void {
		const loose = event as {
			type: string;
			requestId?: string;
			question?: string;
			questions?: unknown[];
			plan?: string;
		};
		const key = `${runId}:${loose.requestId ?? ""}`;
		if (loose.type === "clarification_request") {
			this.pendingInputs.add(key);
			this.setNeedsAttention(true);
			const count = loose.questions?.length ?? 1;
			this.notifyIfAway(
				`input:${key}`,
				count > 1
					? `HitchQuill has ${count} questions in “${this.title}”.`
					: `HitchQuill has a question in “${this.title}”: ${truncate(loose.question ?? "", 120)}`,
			);
		} else if (loose.type === "cloud_task_proposal") {
			// The card says what the task would start from, once git has answered.
			void this.postCloudProposalBase(loose.requestId ?? "");
		} else if (loose.type === "plan_proposal") {
			this.pendingInputs.add(key);
			this.proposedPlanRuns.add(runId);
			this.setNeedsAttention(true);
			if (loose.plan) {
				this.proposedPlans.set(key, loose.plan);
				this.fireReviewChange();
				void this.savePlanFile(loose.plan, false).then(() =>
					this.showPlanPreviewWhenSeen(),
				);
			}
			this.notifyIfAway(
				`plan:${key}`,
				`HitchQuill proposed a plan in “${this.title}”. Review it to continue.`,
			);
		} else if (
			loose.type === "clarification_answer" ||
			loose.type === "plan_decision"
		) {
			this.pendingInputs.delete(key);
			this.setNeedsAttention(this.waitingOnPerson);
		}
	}

	private async receive(message: WebviewMessage): Promise<void> {
		// The page's answer to the agent's app_view; the app's view registry reads it.
		if ((message as { type?: string }).type === "hitchquillUiSnapshot") return;
		if (message.type === "loadOlderHistory" && this.sessionId) {
			try {
				const sessionId = this.sessionId;
				const page = await this.daemon.getSessionHistoryPage({
					sessionId,
					cursor: message.historyCursor,
					limit: 50,
				});
				if (this.sessionId !== sessionId) return;
				const modelByRun = runModelsById(this.loadedSession?.runs ?? []);
				const costByRun = scheduledRunCosts(
					this.loadedSession?.title,
					this.loadedSession?.runs ?? [],
				);
				this.post({
					type: "olderHistory",
					...page,
					messages: page.messages.map((item) => ({
						...item,
						model: item.runId ? modelByRun.get(item.runId) : undefined,
						runCostUsd: item.runId ? costByRun.get(item.runId) : undefined,
					})),
				});
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				const expired = /history cursor expired/i.test(detail);
				const busy = /timed out acquiring session store lock/i.test(detail);
				const unavailable = /invalid history checkpoint|ENOENT/i.test(detail);
				const disconnected =
					/daemon socket closed|EPIPE|ECONNRESET|daemon exited|daemon is unavailable|transport (?:closed|restarted)|request timed out/i.test(
						detail,
					);
				console.error("HitchQuill archived history page failed:", error);
				this.post({
					type: "olderHistoryError",
					resetCursor: expired,
					text: expired
						? "History changed while loading. Click to retry from the newest checkpoint."
						: busy
							? "Chat history is busy. Click to retry."
							: unavailable
								? "An archived checkpoint is unavailable. Click to retry."
								: disconnected
									? "Daemon disconnected while loading history. Click to retry after it reconnects."
									: "Archived history request failed. Click to retry; details are in the extension log.",
				});
			}
			return;
		}
		if (
			message.type === "chatProcessInput" &&
			typeof message.processId === "string" &&
			typeof message.data === "string"
		) {
			try {
				const result = await this.daemon.writeChatProcess(
					this.sessionId,
					message.processId,
					message.data,
				);
				if (!result.written) throw new Error("Process input is closed.");
			} catch (error) {
				this.post({
					type: "chatProcessInputError",
					processId: message.processId,
					text: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (
			message.type === "chatProcessStop" &&
			typeof message.processId === "string"
		) {
			await this.daemon
				.stopChatProcess(message.processId)
				.catch(() => undefined);
			return;
		}
		if (message.type === "retryDispatch" && message.messageId) {
			await this.retryFailedPrompt(message.messageId);
			return;
		}
		if (
			message.type === "prompt" &&
			typeof message.text === "string" &&
			(message.text.trim() ||
				this.images.attachments.length > 0 ||
				this.context.attachments.some(
					(attachment) => attachment.metadata.pastedText === true,
				))
		) {
			const requestId = message.requestId || randomUUID();
			if (this.seenPromptRequests.has(requestId)) return;
			this.seenPromptRequests.add(requestId);
			let text = await this.attachTypedSkill(message.text.trim());
			// Sending nothing but a pasted-text chip means "this is my message":
			// the daemon needs some prompt text, so say so, and name the chat
			// after what was pasted rather than after the stand-in.
			let titleHint: string | undefined;
			if (!text && this.images.attachments.length === 0) {
				text = PASTED_ONLY_PROMPT;
				titleHint = pastedTextTitle(
					this.context.attachments.find(
						(attachment) => attachment.metadata.pastedText === true,
					)?.content,
				);
			}
			// Preserve the intent at Send time. Context resolution can keep this
			// dispatch behind another prompt while the chip is changed again.
			const shouldQueue = this.running;
			const images = this.images.attachments;
			this.images.clear();
			this.postImages();
			// Only a busy chat belongs in the queue area. An idle send appears
			// in the transcript at once;
			// the webview reconciles it if the daemon reports a racing active run.
			this.post({
				type: "pendingUser",
				id: requestId,
				text,
				showInTranscript: !shouldQueue,
				images: images.map((image) => ({
					id: image.id,
					name: image.name || "Pasted image",
					mimeType: image.mimeType,
					dataBase64: image.dataBase64,
				})),
			});
			this.promptSequence = this.promptSequence.then(() =>
				this.runPrompt({
					requestId,
					text,
					titleHint,
					images,
					shouldQueue,
					// No Ask/Agent/Debug modes: "Agent" is the inferred default and
					// "Plan" the optional plan-first hint.
					mode: message.mode === "Plan" ? "Plan" : "Agent",
					unattendedEligible: vscode.workspace
						.getConfiguration("hitchquill.unattended")
						.get<boolean>("enabled", false),
					// "now": a note for the next step, and the step it is in stops.
					delivery:
						message.delivery === "now"
							? "next_step"
							: message.delivery === "auto" ||
									message.delivery === "next_step" ||
									message.delivery === "after_run"
								? message.delivery
								: undefined,
					interruptNow: message.delivery === "now",
				}),
			);
			void this.promptSequence.catch(() => undefined);
			trackPromptDispatch(this.daemon, this.sessionId, this.promptSequence);
		} else if (message.type === "suggestNextPrompt") {
			// The closing message of a run that just ended: guess what the person
			// will say next, to show it greyed in the composer (Tab takes it).
			const runId = typeof message.runId === "string" ? message.runId : "";
			const request = String(message.request ?? "").slice(0, 4_000);
			const answer = String(message.answer ?? "").slice(-12_000);
			if (answer.trim() && this.daemon) {
				void this.daemon
					.suggestNextPrompt({
						sessionId: this.sessionId,
						runId: runId || undefined,
						request,
						answer,
					})
					.then(({ suggestion }) =>
						this.post({ type: "nextPrompt", runId, text: suggestion }),
					)
					.catch(() => undefined);
			}
		} else if (
			message.type === "folderSuggestionAction" &&
			this.folderSuggestion &&
			message.id === this.folderSuggestion.folderId
		) {
			const suggestion = this.folderSuggestion;
			if (message.action === "dismiss") {
				this.folderSuggestion = undefined;
				this.post({ type: "folderSuggestion", suggestion: null });
			} else if (message.action === "file" || message.action === "undo") {
				const undo = message.action === "undo";
				if (undo === suggestion.autoFiled) {
					const changed = await this.changeSuggestedFolder(
						this.state,
						suggestion.folderId,
						undo,
					);
					if (changed) {
						suggestion.autoFiled = !undo;
						this.post({ type: "folderSuggestion", suggestion });
						this.postMetadata();
					}
				}
			}
		} else if (
			message.type === "folderAutoFileSetting" &&
			typeof message.enabled === "boolean"
		) {
			await vscode.workspace
				.getConfiguration("hitchquill.chatFolders")
				.update(
					"autoFileHighConfidence",
					message.enabled,
					vscode.ConfigurationTarget.Workspace,
				);
			if (this.folderSuggestion) {
				this.folderSuggestion = {
					...this.folderSuggestion,
					autoFileEnabled: message.enabled,
				};
				this.post({
					type: "folderSuggestion",
					suggestion: this.folderSuggestion,
				});
			}
		} else if (message.type === "cancel") {
			await this.cancel();
		} else if (
			message.type === "approval" &&
			message.requestId &&
			message.runId &&
			typeof message.approved === "boolean"
		) {
			if (!this.pendingApprovals.has(`${message.runId}:${message.requestId}`)) {
				throw new Error("Stale or cross-draft HitchQuill approval rejected");
			}
			const reason =
				!message.approved && typeof message.reason === "string"
					? message.reason.trim().slice(0, 2_000) || undefined
					: undefined;
			const commandPattern = message.grant?.commandPattern?.trim();
			const effects = (message.grant?.effects ?? []).filter(
				(
					effect,
				): effect is "execute" | "write" | "network" | "git" | "secret" =>
					["execute", "write", "network", "git", "secret"].includes(effect),
			);
			await this.daemon.decideApprovalWith({
				sessionId: this.sessionId,
				runId: message.runId,
				requestId: message.requestId,
				approved: message.approved,
				choice: message.approvalChoice,
				reason,
				...(message.approved &&
				typeof message.editedMessage === "string" &&
				message.editedMessage.trim()
					? { editedMessage: message.editedMessage.slice(0, 40_000) }
					: {}),
				...(message.approved &&
				typeof message.grantMinutes === "number" &&
				Number.isInteger(message.grantMinutes) &&
				message.grantMinutes >= 5 &&
				message.grantMinutes <= 480
					? { grantMinutes: message.grantMinutes }
					: {}),
				grant:
					message.approved && commandPattern
						? { commandPattern, ...(effects.length ? { effects } : {}) }
						: undefined,
			});
			this.forgetApproval(message.runId, message.requestId);
			this.setNeedsAttention(this.waitingOnPerson);
		} else if (
			message.type === "clarificationAnswer" &&
			message.runId &&
			message.requestId &&
			typeof message.answer === "string"
		) {
			const answers =
				message.answers && typeof message.answers === "object"
					? message.answers
					: undefined;
			await this.daemon.answerClarificationWith({
				sessionId: this.sessionId,
				runId: message.runId,
				requestId: message.requestId,
				answer: message.answer.trim().slice(0, 4_000),
				answers,
			});
		} else if (
			message.type === "openOrchestration" &&
			typeof message.folderId === "string"
		) {
			await vscode.commands.executeCommand(
				"hitchquill.openOrchestration",
				message.folderId,
			);
		} else if (
			message.type === "cloudStartChoice" &&
			typeof message.requestId === "string"
		) {
			const resolve = this.cloudChoices.get(message.requestId);
			this.cloudChoices.delete(message.requestId);
			const value = message.value;
			resolve?.(
				value === "branch" || value === "main" || value === "rebased"
					? value
					: undefined,
			);
		} else if (
			message.type === "cloudApprovalAnswer" &&
			typeof message.taskId === "string" &&
			typeof message.requestId === "string" &&
			(message.decision === "approve" || message.decision === "deny")
		) {
			await vscode.commands.executeCommand(
				"hitchquill.cloudTask.answerApproval",
				{
					taskId: message.taskId,
					requestId: message.requestId,
					decision: message.decision,
					always: message.always === true,
				},
			);
		} else if (message.type === "cloudConflictAction") {
			await this.cloudConflictAction(message.action);
		} else if (message.type === "cloudBaseRequest" && message.requestId) {
			await this.postCloudProposalBase(message.requestId);
		} else if (message.type === "planCloud" && message.requestId) {
			await this.cloudPlan(message);
		} else if (message.type === "planOrchestrate" && message.requestId) {
			await this.orchestratePlan(message);
		} else if (
			message.type === "planDecision" &&
			message.requestId &&
			(message.decision === "approve" ||
				message.decision === "reject" ||
				message.decision === "reply")
		) {
			await this.decidePlan(message);
		} else if (message.type === "setChatBudget") {
			// An empty value goes back to the workspace default; 0 means no limit.
			const raw = message.value;
			const value =
				raw === null || raw === undefined || raw === ""
					? undefined
					: Number(raw);
			if (value === undefined) this.draft.chatBudgetUsd = undefined;
			else if (Number.isFinite(value) && value >= 0)
				this.draft.chatBudgetUsd = Math.round(value * 100) / 100;
			await this.persistDraft();
			this.postChatBudget();
			void this.postRestoredContextUsage();
		} else if (message.type === "setCacheTtl" && !isBusiness()) {
			const choice = message.value;
			this.draft.cacheTtl =
				choice === "5m" || choice === "1h" ? choice : undefined;
			await this.persistDraft();
			this.postCacheTtl();
		} else if (message.type === "setPermissionMode") {
			const mode = message.permissionMode;
			this.draft.permissionMode =
				mode === "acceptEdits" ||
				mode === "sandbox" ||
				mode === "allowlist" ||
				mode === "unrestricted"
					? mode
					: "review";
			await this.persistDraft();
			await this.daemon.setSessionPermissionMode(
				this.sessionId,
				daemonPermissionMode(this.draft.permissionMode),
			);
			this.postPermissionMode();
		} else if (message.type === "setUnattendedPowerEnabled") {
			// UnattendedPowerManager.begin() requires both this global flag
			// and the per-run checkbox value it came with — the global one
			// used to never get set by anything, anywhere, which made the
			// checkbox a dead control regardless of what a user chose. It's
			// the only surface a user has for this, so let it drive both.
			const enabled = Boolean(message.enabled);
			await vscode.workspace
				.getConfiguration("hitchquill.unattended")
				.update("enabled", enabled, vscode.ConfigurationTarget.Global);
			await this.daemon
				.configureUnattendedPower({ enabled })
				.catch(() => undefined);
			this.postUnattended();
		} else if (message.type === "settings") {
			await vscode.commands.executeCommand("hitchquill.openSettings");
		} else if (message.type === "preview") {
			await this.diffs.preview(message.requestId);
		} else if (message.type === "apply") {
			await this.diffs.apply(message.requestId);
		} else if (message.type === "reject") {
			await this.diffs.reject(message.requestId);
		} else if (message.type === "selectModel") {
			await vscode.commands.executeCommand("hitchquill.selectModel");
			this.draft.model = configuredChatModel();
			this.draft.autoModel = autoModelSelectionEnabled() && !this.draft.model;
			void this.persistDraft();
			this.postModel();
			await this.refreshReasoningEffortModels();
			this.postEffort();
		} else if (message.type === "requestModels") {
			try {
				const selected = this.chatModel();
				const models =
					selected && selected !== AUTO_MODEL_ID
						? (await this.daemon.getProviderCapabilities(false, selected))
								.models
						: await this.daemon.listModels();
				this.rememberEffortSupport(
					models,
					selected && selected !== AUTO_MODEL_ID ? selected : undefined,
				);
				this.postEffort();
				this.post({
					type: "models",
					requestId: message.requestId,
					// Mirrors the "Auto (route by task and language)" entry
					// hitchquill.selectModel's command-palette picker prepends --
					// this inline dropdown is a separate implementation of
					// the same picker and had drifted without it, leaving no
					// way to pick Auto from the composer at all.
					items: [
						{
							id: AUTO_MODEL_ID,
							label: "Auto (route by task and language)",
							description:
								this.draft.autoModel ||
								(!this.draft.model && autoModelSelectionEnabled())
									? "Current"
									: "",
						},
						...models.map((item) => ({
							id: item.id,
							...this.effortInfoFor(item.id),
							label: item.displayName || item.id,
							description: [
								item.ownedBy,
								item.supportsTools === false ? "no tools" : undefined,
							]
								.filter(Boolean)
								.join(" · "),
						})),
					],
				});
			} catch (error) {
				this.post({
					type: "models",
					requestId: message.requestId,
					items: [],
					error: (error as Error).message,
				});
			}
		} else if (message.type === "requestSkills") {
			try {
				const { skills } = await this.daemon.listSkills();
				this.post({
					type: "skills",
					requestId: message.requestId,
					items: skills,
				});
			} catch (error) {
				this.post({
					type: "skills",
					requestId: message.requestId,
					items: [],
					error: (error as Error).message,
				});
			}
		} else if (message.type === "attachSkill" && message.id) {
			try {
				const skill = await this.daemon.readSkill(message.id);
				const result = this.context.attachSkill(skill);
				if (result.added) this.contextChanged(`Skill "${skill.name}" attached`);
				else if (result.reason)
					void vscode.window.showWarningMessage(`HitchQuill: ${result.reason}`);
			} catch (error) {
				void vscode.window.showWarningMessage(
					`HitchQuill: couldn't load skill — ${(error as Error).message}`,
				);
			}
		} else if (
			message.type === "modelSelected" &&
			message.modelId === AUTO_MODEL_ID
		) {
			// Auto is the daemon's routing switch, so it is applied live (never a
			// restart); this chat remembers that it chose it.
			await setConfiguredChatModel(AUTO_MODEL_ID);
			this.draft.model = "";
			this.draft.autoModel = true;
			void this.persistDraft();
			this.postModel();
			await this.refreshReasoningEffortModels();
			this.postEffort();
			this.notifyIfAway(
				"model:auto",
				"HitchQuill will now auto-select a model per turn.",
			);
		} else if (message.type === "setDefaultModel") {
			const chosen = this.draft.autoModel ? "" : this.draft.model;
			if (chosen) {
				await setUserDefaultChatModel(chosen);
				// The effort goes with the model: a default of "that model, thinking
				// hard" is not "that model, thinking as little as it can".
				const hasEffort = this.reasoningEffortModels.has(chosen);
				if (hasEffort) await setUserDefaultEffort(this.draft.effort ?? "none");
				this.postModel();
				this.notifyIfAway(
					`model-default:${chosen}`,
					hasEffort
						? `New chats will start on ${chosen}, thinking ${this.draft.effort ?? "none"}.`
						: `New chats will start on ${chosen}.`,
				);
			}
		} else if (message.type === "modelSelected" && message.modelId) {
			// Show the new model and its effort control straight away; saving
			// the setting and checking what the model supports follow.
			// Only this chat changes: the choice is saved with the chat, not in a
			// setting every other chat and daemon would react to.
			this.draft.model = message.modelId;
			this.draft.autoModel = false;
			void this.persistDraft();
			this.postModel();
			this.postEffort();
			await this.refreshReasoningEffortModels();
			this.postEffort();
			void this.postRestoredContextUsage(message.modelId);
			this.notifyIfAway(
				`model:${message.modelId}:${Date.now()}`,
				`HitchQuill model set to ${message.modelId}.`,
			);
		} else if (
			message.type === "effortSelected" &&
			(message.effort === "none" ||
				message.effort === "low" ||
				message.effort === "medium" ||
				message.effort === "high" ||
				message.effort === "xhigh" ||
				message.effort === "max")
		) {
			this.draft.effort = message.effort;
			void this.persistDraft();
			this.postEffort();
			// "Make default" is now about a different effort.
			this.postModel();
		} else if (message.type === "selectHarness" && message.harnessId) {
			await this.selectHarness(message.harnessId);
		} else if (message.type === "signInDatabricks") {
			try {
				await vscode.commands.executeCommand("hitchquill.signInWithDatabricks");
			} finally {
				await this.postProviderSignIn();
			}
		} else if (message.type === "restartDaemons") {
			await vscode.commands.executeCommand("hitchquill.restartDaemon");
		} else if (message.type === "retryOpenSession") {
			const sessionId = this.failedOpenSessionId;
			if (!sessionId) return;
			this.failedOpenSessionId = undefined;
			this.post({ type: "banner", text: "" });
			await this.daemon.start().catch(() => undefined);
			await this.openSession(sessionId, { reveal: false }).catch((error) =>
				this.showOpenFailure(sessionId, error),
			);
		} else if (message.type === "restartHitchQuill") {
			// The page shows what happened, not what was hoped for: the restart may
			// ask first (other chats are running) and may be declined or fail.
			let state: "restarted" | "cancelled" | "failed" = "failed";
			let stopped = 0;
			try {
				const result = await vscode.commands.executeCommand<
					{ ok?: boolean; cancelled?: boolean; stopped?: number } | undefined
				>("hitchquill.restartDaemon");
				stopped = result?.stopped ?? 0;
				state = result?.cancelled
					? "cancelled"
					: result?.ok
						? "restarted"
						: "failed";
			} catch {
				state = "failed";
			}
			this.post({ type: "restartResult", state, stopped });
		} else if (message.type === "copySupportDetails") {
			// From a chat's own banner: the report is about this chat.
			await vscode.commands.executeCommand(
				"hitchquill.copyChatSupportDetails",
				{
					chatId: this.sessionId,
				},
			);
		} else if (message.type === "retryCredentials") {
			await vscode.commands.executeCommand("hitchquill.retryCredentialAccess");
		} else if (message.type === "provider") {
			await vscode.commands.executeCommand("hitchquill.setupProvider");
		} else if (message.type === "providerBoundary") {
			await vscode.commands.executeCommand(
				"hitchquill.inspectProviderDataBoundary",
			);
		} else if (message.type === "copy" && typeof message.text === "string") {
			await vscode.env.clipboard.writeText(message.text);
		} else if (
			message.type === "openExternalLink" &&
			typeof message.url === "string"
		) {
			// A plain <a href> inside a webview has no way to open anything
			// on its own -- there's no browser chrome to navigate and the
			// host window can't be navigated by webview content either, so
			// a rendered link was clickable-looking but did nothing. Only
			// ever a link this same webview's own markdown renderer built
			// from http(s):// text it found in the model's own response
			// (see linkifyInline in chat-ui.mjs) -- still worth confirming
			// the scheme here rather than trusting it blindly.
			let uri: vscode.Uri | undefined;
			try {
				const parsed = vscode.Uri.parse(message.url, true);
				if (parsed.scheme === "http" || parsed.scheme === "https") {
					uri = parsed;
				}
			} catch {
				// Malformed URL -- nothing to open.
			}
			if (
				uri &&
				isLocalUrl(uri.toString()) &&
				vscode.workspace
					.getConfiguration("hitchquill.browser")
					.get<string>("openLocalLinks", "hitchquill") === "hitchquill"
			)
				await openInHitchQuillBrowser(uri.toString()).catch(() => undefined);
			else if (uri) await vscode.env.openExternal(uri);
		} else if (
			message.type === "serverProbe" &&
			typeof message.url === "string"
		) {
			// A command's output named a server: the card is made only when
			// something is listening there now.
			// Only one that serves a page gets the "Open" card: an API or a
			// backend service started for a test (an API on :8080) has
			// nothing to open in a browser.
			const up =
				(await probeLocalServer(message.url)) &&
				(await servesWebPage(message.url));
			this.post({ type: "serverProbe", url: message.url, up });
		} else if (
			message.type === "dismissOrchestrationPin" &&
			typeof message.folderId === "string" &&
			typeof message.signature === "string"
		) {
			this.dismissOrchestrationPin(message.folderId, message.signature);
		} else if (
			message.type === "removeServer" &&
			typeof message.url === "string"
		) {
			// A card dismissed in the chat leaves the Browser tab's list too.
			this.removeServer(message.url);
		} else if (
			message.type === "serverTitle" &&
			typeof message.url === "string"
		) {
			// The card for a server a command started asks for the page's own title.
			const title = await localPageTitle(message.url);
			if (title) this.post({ type: "serverTitle", url: message.url, title });
		} else if (message.type === "configureAuto") {
			await vscode.commands.executeCommand("hitchquill.configureAuto");
		} else if (
			message.type === "openBrowser" &&
			typeof message.url === "string"
		) {
			// "Open in browser" on a command that started a server.
			await vscode.commands.executeCommand(
				"hitchquill.openBrowser",
				message.url,
			);
		} else if (
			message.type === "publishArtifact" &&
			typeof message.path === "string" &&
			message.path
		) {
			await this.publishArtifactUpdate(
				message.path,
				typeof message.artifactId === "string" ? message.artifactId : undefined,
			);
		} else if (
			message.type === "saveMockup" &&
			typeof message.source === "string" &&
			typeof message.fileName === "string"
		) {
			await this.saveMockupAsCanvas(message.fileName, message.source);
		} else if (
			message.type === "openCanvas" &&
			typeof message.path === "string"
		) {
			try {
				const requested = message.path.startsWith("file://")
					? vscode.Uri.parse(message.path, true).fsPath
					: message.path;
				// A canvas the chat wrote by relative path lives in the folder the
				// chat worked in (its branch's worktree or its chat folder), which is
				// often not the folder the session was opened from.
				const full = this.canvasPathFor(requested);
				const hosted = this.reviewDeliverables.linkFor(
					this.deliverablePath(full),
				);
				if (hosted) {
					await vscode.env.openExternal(vscode.Uri.parse(hosted, true));
					return;
				}
				await vscode.commands.executeCommand("hitchquill.openCanvas", full);
			} catch {
				// Malformed paths are intentionally ignored.
			}
		} else if (
			message.type === "openFile" &&
			typeof message.path === "string"
		) {
			const workspaceRoot =
				this.draft.activeWorktreeRoot ??
				this.draft.workspaceRoot ??
				vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
			try {
				const requested = message.path.startsWith("file://")
					? vscode.Uri.parse(message.path, true).fsPath
					: message.path;
				if (!isAbsolute(requested) && !workspaceRoot) return;
				const absolute = resolve(workspaceRoot ?? "", requested);
				const uri = vscode.Uri.file(absolute);
				const line = Number(message.line);
				if (Number.isFinite(line) && line > 0) {
					// `path:line(-line)` links open the editor at that range.
					await this.revealLines(uri, line, message.lineEnd);
					return;
				}
				const stat = await vscode.workspace.fs.stat(uri).then(
					(value) => value,
					() => undefined,
				);
				if (stat && stat.type & vscode.FileType.Directory) {
					await vscode.commands.executeCommand("revealInExplorer", uri);
					return;
				}
				if (/\.md$/i.test(absolute)) {
					try {
						await vscode.commands.executeCommand("markdown.showPreview", uri);
					} catch {
						await vscode.commands.executeCommand("vscode.open", uri);
					}
				} else if (stat) {
					// Word, Excel and other documents open in their own app; the
					// editor would only say it cannot show a binary file.
					await openFileForUser(absolute);
				} else {
					await vscode.commands.executeCommand("vscode.open", uri);
				}
			} catch {
				// Malformed or missing paths are intentionally ignored.
			}
		} else if (message.type === "attachContext") {
			await this.attachContext();
		} else if (
			message.type === "loadScreenshot" &&
			typeof message.uri === "string"
		) {
			await this.sendScreenshot(message.uri);
		} else if (message.type === "attachChat" && message.sourceId) {
			await this.attachChat(message.sourceId);
		} else if (
			message.type === "attachResources" &&
			Array.isArray(message.uris)
		) {
			await this.attachResources(message.uris);
		} else if (message.type === "chooseResources") {
			await this.attachResources();
		} else if (
			message.type === "attachPastedText" &&
			typeof message.text === "string"
		) {
			const result = this.context.attachPastedText(
				message.pastedName?.trim() || "Pasted text",
				message.text,
				message.originalBytes,
				{ pastedText: message.pastedText === true },
			);
			if (result.added)
				this.contextChanged(
					message.pastedText === true
						? "Pasted text attached"
						: "Pasted file attached",
				);
			else this.postAttachments();
		} else if (
			message.type === "attachFileBytes" &&
			typeof message.name === "string" &&
			typeof message.dataBase64 === "string"
		) {
			const bytes = Buffer.from(message.dataBase64, "base64");
			const mimeType = imageMimeType(message.name);
			if (mimeType) {
				const result = this.images.attachBase64(
					message.name,
					mimeType,
					message.dataBase64,
				);
				if (result.added) {
					this.postImages();
					this.post({ type: "status", text: "Image attached" });
				} else if (result.reason) {
					this.addImageFailure(message.name, result.reason);
					this.postAttachments();
				}
			} else {
				const result = await this.context.attachFileBytes(message.name, bytes);
				if (result.added) this.contextChanged(`${message.name} attached`);
				else this.postAttachments();
			}
		} else if (
			message.type === "attachmentFix" &&
			typeof message.failureId === "string"
		) {
			await this.fixAttachmentFailure(message.failureId);
		} else if (
			message.type === "dismissAttachmentFailure" &&
			typeof message.failureId === "string"
		) {
			this.context.dismissFailure(message.failureId);
			this.postAttachments();
		} else if (
			message.type === "expandPastedText" &&
			typeof message.attachmentId === "string"
		) {
			const text = await this.context.pastedText(message.attachmentId);
			if (text !== undefined) {
				this.context.remove(message.attachmentId);
				this.contextChanged("Pasted text moved into the prompt");
				this.post({ type: "insertComposerText", text });
			}
		} else if (
			message.type === "attachDocument" &&
			typeof message.name === "string" &&
			typeof message.dataBase64 === "string"
		) {
			const result = await this.context.attachDocumentBytes(
				message.name,
				Buffer.from(message.dataBase64, "base64"),
			);
			if (result.added) this.contextChanged("Document attached");
			else this.postAttachments();
		} else if (message.type === "pasteUnsupported") {
			const name = message.pastedName || "File";
			this.context.addFailure({
				id: `failure:paste:${createHash("sha256").update(name).digest("hex").slice(0, 24)}`,
				label: name,
				path: name,
				code: "unreadable",
				reason:
					"Couldn't read this file here. Drop it from the Explorer or use Attach files instead",
			});
			this.postAttachments();
		} else if (
			message.type === "attachPastedImage" &&
			typeof message.mimeType === "string" &&
			typeof message.dataBase64 === "string"
		) {
			const result = this.images.attachBase64(
				message.name?.trim(),
				message.mimeType,
				message.dataBase64,
			);
			if (result.added) {
				this.postImages();
				this.post({ type: "status", text: "Image attached" });
			} else if (result.reason) {
				this.addImageFailure(
					message.name?.trim() || "Pasted image",
					result.reason,
				);
				this.postAttachments();
			}
		} else if (message.type === "chooseImages") {
			await this.chooseImages();
		} else if (message.type === "removeImage" && message.imageId) {
			this.images.remove(message.imageId);
			this.postImages();
		} else if (
			message.type === "saveImage" &&
			typeof message.mimeType === "string" &&
			typeof message.dataBase64 === "string"
		) {
			await this.saveImage(
				message.name?.trim(),
				message.mimeType,
				message.dataBase64,
			);
		} else if (
			message.type === "attachContextInline" &&
			message.kind === "selection"
		) {
			if (!(await this.addSelection())) {
				void vscode.window.showInformationMessage(
					"Select code before attaching @selection.",
				);
			}
		} else if (
			message.type === "attachContextInline" &&
			message.kind === "terminal"
		) {
			if (!(await this.addTerminal())) {
				void vscode.window.showInformationMessage(
					"No active terminal is available.",
				);
			}
		} else if (
			message.type === "contextSuggest" &&
			message.requestId &&
			message.kind
		) {
			const requestId = message.requestId;
			const kind = message.kind;
			const items = await this.context.search(
				this.daemon,
				kind,
				message.query?.trim() || kind,
			);
			for (const item of items) this.suggestCache.set(item.id, item);
			this.post({
				type: "contextSuggestions",
				requestId,
				items: items.slice(0, 8).map(contextDisplay),
			});
		} else if (message.type === "attachContextSelect" && message.id) {
			const attachment = this.suggestCache.get(message.id);
			if (attachment && !(await this.attachWorkspaceFile(attachment))) {
				this.context.pin(attachment, message.query?.trim() || attachment.label);
				this.contextChanged(`${attachment.kind} attached`);
			}
		} else if (message.type === "removeContext" && message.attachmentId) {
			this.context.remove(message.attachmentId);
			this.draft.context = this.context.attachments;
			void this.persistDraft();
			this.postAttachments();
			this.post({
				type: "status",
				text: `${this.context.count} pinned context item${this.context.count === 1 ? "" : "s"}`,
			});
		} else if (message.type === "pinContext" && message.attachmentId) {
			if (this.context.setPersistent(message.attachmentId, true)) {
				this.contextChanged("Context pinned across turns");
			}
		} else if (message.type === "refreshContext" && message.attachmentId) {
			const attachedChat = this.context.attachments.find(
				(item) => item.id === message.attachmentId && item.kind === "chat",
			);
			const sourceChatId = attachedChat?.metadata.sourceChatId;
			if (attachedChat && typeof sourceChatId === "string") {
				await this.onManageAttachedChat(
					"refresh",
					this.draft.id,
					message.attachmentId,
					sourceChatId,
				);
				return;
			}
			const refreshed = await this.context.refresh(
				message.attachmentId,
				this.daemon,
			);
			if (refreshed) this.contextChanged("Context refreshed from its source");
		} else if (message.type === "replaceContext" && message.attachmentId) {
			const attachedChat = this.context.attachments.find(
				(item) => item.id === message.attachmentId && item.kind === "chat",
			);
			const sourceChatId = attachedChat?.metadata.sourceChatId;
			if (attachedChat && typeof sourceChatId === "string") {
				await this.onManageAttachedChat(
					"replace",
					this.draft.id,
					message.attachmentId,
					sourceChatId,
				);
				return;
			}
			this.context.remove(message.attachmentId);
			this.contextChanged("Context removed; choose its replacement");
			await vscode.commands.executeCommand("hitchquill.attachResources");
		} else if (message.type === "pinManifestContext" && message.contextItem) {
			const item = message.contextItem;
			const id = `manifest:${item.id}`;
			this.context.pin(
				{
					id,
					kind: item.reason.includes("instruction")
						? "instruction"
						: item.reason.includes("skill")
							? "skill"
							: "file",
					label: item.path,
					content: item.content,
					provenance: {
						path: item.path,
						source: "sent-context-manifest",
						reason: item.reason,
						freshness: new Date().toISOString(),
						contentHash: createHash("sha256")
							.update(item.content)
							.digest("hex"),
					},
					sensitivity: item.redacted ? "sensitive" : "normal",
					estimatedTokens: item.estimatedTokens,
					originalEstimatedTokens: item.originalEstimatedTokens,
					truncated: item.truncated,
					score: 1,
					metadata: { pinned: true, providerRedacted: item.redacted },
				},
				item.path,
			);
			this.context.setPersistent(id, true);
			this.contextChanged("Sent context pinned");
		} else if (message.type === "reconnect") {
			this.onConnectionStatus("reconnecting");
			try {
				await this.daemon.restart();
			} catch (error) {
				this.onConnectionStatus("disconnected", String(error));
			}
		} else if (message.type === "openNavigator") {
			await vscode.commands.executeCommand("hitchquill.focus");
		} else if (message.type === "fork") {
			await this.fork(message.messageId);
		} else if (message.type === "resume") {
			await this.resume(
				message.intent === "retry" ? "retry" : "resume",
				message.runId,
			);
		} else if (message.type === "export") {
			await this.export(message.format);
		} else if (message.type === "remember") {
			try {
				await saveApprovedMemory(
					message.text,
					this.draft.workspaceRoot ??
						vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
				);
			} catch (error) {
				void vscode.window.showWarningMessage(
					`Could not save memory: ${String(error)}`,
				);
			}
		} else if (message.type === "openPlanFile") {
			if (this.pendingPlanText()) await this.showPlanTab();
			else await this.openPlanPreview(true);
		} else if (message.type === "gitCheckout") {
			// Inside a Git repo the chat owns its work location, so the global
			// `git.checkout` (which would move every chat's shared checkout) is
			// replaced by the per-chat picker. Outside Git, keep the old behaviour.
			if (await this.detectGit()) this.post({ type: "openWorkLocationPicker" });
			else if (this.draft.activeWorktreeRoot)
				void vscode.window.showInformationMessage(
					`Open ${basename(this.draft.activeWorktreeRoot)} as a workspace to switch its branch.`,
				);
			else await vscode.commands.executeCommand("git.checkout");
		} else if (message.type === "moveToCity") {
			await this.moveToCity((message as { key?: unknown }).key, message.text);
		} else if (message.type === "workLocationPicker") {
			await this.postWorkLocationPicker();
		} else if (message.type === "workLocationChoose") {
			await this.chooseWorkLocation(message.choice);
		} else if (message.type === "workLocationRename") {
			await this.renameWorkLocation(message.name);
		} else if (message.type === "workLocationSwitch") {
			await this.switchWorkLocation(message.choice);
		} else if (message.type === "openChanges") {
			await this.openChangesTab(
				typeof message.path === "string" ? message.path : undefined,
			);
		} else if (message.type === "openFileChange" && message.path) {
			await this.openFileChange(message.path, message.line);
		} else if (message.type === "openFolder") {
			await vscode.commands.executeCommand("workbench.action.files.openFolder");
		} else if (message.type === "switchMode" && isChatMode(message.mode)) {
			this.draft.mode = message.mode;
			await this.persistDraft();
			this.post({ type: "modeChanged", mode: message.mode });
		} else if (message.type === "restoreCheckpoint" && message.checkpointId) {
			const choice = await showModalWarning(
				"Restore this HitchQuill checkpoint? Current versions of the affected files will be replaced.",
				{ modal: true },
				"Restore",
			);
			if (choice === "Restore") {
				const checkpoint = await this.daemon.restoreCheckpoint(
					message.checkpointId,
				);
				this.post({
					type: "banner",
					kind: "info",
					text: `Restored ${checkpoint.paths.length} file${checkpoint.paths.length === 1 ? "" : "s"} from checkpoint.`,
				});
			}
		} else if (
			message.type === "restoreCheckpoints" &&
			message.checkpointIds?.length &&
			message.paths?.length
		) {
			await this.restoreCheckpointPaths(message.checkpointIds, message.paths, {
				runIds: message.runId ? [message.runId] : undefined,
			});
		} else if (
			message.type === "restoreCheckpoints" &&
			message.checkpointIds?.length
		) {
			await this.restoreRunCheckpoints(
				message.checkpointIds,
				message.runId ? [message.runId] : undefined,
			);
		} else if (message.type === "turnChanges") {
			this.receiveTurnChanges(message);
		} else if (message.type === "liveStep") {
			const live = message as unknown as {
				label?: unknown;
				startedAt?: unknown;
				estimateMs?: unknown;
			};
			const next =
				typeof live.label === "string" && live.label
					? {
							label: String(live.label),
							startedAt: new Date(
								Number(live.startedAt) || Date.now(),
							).toISOString(),
							estimateMs:
								typeof live.estimateMs === "number"
									? live.estimateMs
									: undefined,
						}
					: undefined;
			if (JSON.stringify(next) !== JSON.stringify(this.currentLiveStep)) {
				this.currentLiveStep = next;
				this.fireReviewChange();
			}
		} else if (message.type === "cancelTask" && message.taskId) {
			let cancelled = false;
			try {
				cancelled = (await this.daemon.cancelTask({ taskId: message.taskId }))
					.cancelled;
			} catch (error) {
				if (!String(error).includes("unknown task")) throw error;
				// Replayed cards use the durable subagent run ID as their key.
				try {
					cancelled = (await this.daemon.cancelSubagent(message.taskId))
						.cancelled;
				} catch (subagentError) {
					if (!String(subagentError).includes("unknown subagent run"))
						throw subagentError;
				}
			}
			this.post({
				type: "taskCancelResult",
				taskId: message.taskId,
				cancelled,
			});
			this.post({
				type: "banner",
				kind: "info",
				text: cancelled
					? "Sub-agent stopped."
					: "Sub-agent was already finished.",
			});
		} else if (message.type === "retryTask" && message.taskId) {
			const { retried } = await this.daemon.retryTask({
				taskId: message.taskId,
			});
			this.post({
				type: "banner",
				kind: retried ? "info" : "warning",
				text: retried
					? "Sub-agent retry started."
					: "This sub-agent can no longer be retried.",
			});
		} else if (message.type === "viewTask" && message.taskId) {
			await vscode.commands.executeCommand(
				"hitchquill.viewTaskOutput",
				message.taskId,
				typeof message.title === "string" ? message.title : undefined,
			);
		} else if (message.type === "reconcileTasks" && message.taskIds?.length) {
			const terminal: Array<{
				taskId: string;
				status: "completed" | "failed";
				result?: string;
				error?: string;
				interrupted?: boolean;
			}> = [];
			for (const taskId of [...new Set(message.taskIds)].slice(0, 32)) {
				try {
					const task = (await this.daemon.getTaskStatus({ taskId })).task;
					let status = String(task.status ?? "");
					let result =
						typeof task.result === "string" ? task.result : undefined;
					let error = typeof task.error === "string" ? task.error : undefined;
					if (
						["queued", "running"].includes(status) &&
						typeof task.subagentRunId === "string"
					) {
						const child = await this.daemon.getSubagent({
							runId: task.subagentRunId,
						});
						status = String(child.status ?? "");
						result =
							typeof child.result === "string" ? child.result : undefined;
						error = typeof child.error === "string" ? child.error : undefined;
					}
					if (status === "completed") terminal.push({ taskId, status, result });
					else if (["failed", "cancelled", "interrupted"].includes(status))
						terminal.push({
							taskId,
							status: "failed",
							error: error ?? status,
							interrupted: status !== "failed",
						});
				} catch {
					// Reopened cards are keyed by the durable sub-agent run ID.
					try {
						const child = await this.daemon.getSubagent({ runId: taskId });
						const status = String(child.status ?? "");
						if (status === "completed")
							terminal.push({
								taskId,
								status: "completed",
								result:
									typeof child.result === "string" ? child.result : undefined,
							});
						else if (["failed", "cancelled", "interrupted"].includes(status))
							terminal.push({
								taskId,
								status: "failed",
								error: typeof child.error === "string" ? child.error : status,
								interrupted: status !== "failed",
							});
					} catch {
						// A transient daemon reconnect should not fail the chat view.
					}
				}
			}
			this.post({ type: "taskReconciliation", terminal });
		} else if (message.type === "requestSubagentDetail" && message.taskId) {
			await this.postSubagentDetail(message.taskId);
		} else if (message.type === "removeQueued" && message.messageId) {
			await this.daemon.removeSteeringMessage(
				this.sessionId,
				message.messageId,
			);
			await this.syncQueue();
		} else if (message.type === "editQueued" && message.messageId) {
			// The text may be empty when the message keeps pictures. `images` is
			// present only when they changed, and then it is the whole new set.
			const images = queuedImagesFrom(message.images);
			const text = typeof message.text === "string" ? message.text.trim() : "";
			if (text || images?.length) {
				try {
					await this.daemon.updateSteeringMessage(
						this.sessionId,
						message.messageId,
						text,
						images,
					);
				} catch (error) {
					void vscode.window.showWarningMessage(
						`Couldn't save the change to the queued message: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			await this.syncQueue();
		} else if (message.type === "endWait") {
			try {
				await this.daemon.endWait(this.sessionId);
			} catch (error) {
				void vscode.window.showWarningMessage(
					`Couldn't stop the wait: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		} else if (message.type === "interruptSteering" && message.messageId) {
			try {
				await this.daemon.interruptSteering(this.sessionId, message.messageId);
			} catch (error) {
				void vscode.window.showWarningMessage(
					error instanceof Error ? error.message : String(error),
				);
			}
			await this.syncQueue();
		} else if (
			message.type === "moveQueued" &&
			message.messageId &&
			typeof message.position === "number" &&
			Number.isInteger(message.position) &&
			message.position >= 0
		) {
			await this.daemon.reorderSteeringMessage(
				this.sessionId,
				message.messageId,
				message.position,
			);
			await this.syncQueue();
		} else if (
			message.type === "rerouteFollowUp" &&
			message.messageId &&
			(message.route === "steer" ||
				message.route === "subagent" ||
				message.route === "side_question" ||
				message.route === "queue")
		) {
			try {
				const result = await this.daemon.rerouteFollowUp(
					this.sessionId,
					message.messageId,
					message.route,
				);
				// A steer the agent had already read can't be taken back: the new
				// route runs as well. Say so rather than imply it moved.
				if (!result.undone && result.route !== "queue")
					void vscode.window.showInformationMessage(
						"The agent had already read this, so it will also do what you chose now.",
					);
			} catch (error) {
				void vscode.window.showWarningMessage(
					error instanceof Error ? error.message : String(error),
				);
			}
			await this.syncQueue();
		} else if (message.type === "rewind" && message.messageId) {
			await this.rewindTo(
				message.messageId,
				Boolean(message.restoreCode),
				typeof message.text === "string" ? message.text : "",
				message.mode,
			);
		} else if (message.type === "newChat") {
			await vscode.commands.executeCommand("hitchquill.newChat");
		} else if (message.type === "cloudTask") {
			await this.startCloudTask(
				typeof message.objective === "string" ? message.objective : "",
			);
		} else if (message.type === "startCloudProposal") {
			// The person pressed Start on a card the model's suggestion made. It
			// takes the /cloud path, flags first, so its limits are the ones shown.
			const objective =
				typeof message.objective === "string" ? message.objective.trim() : "";
			if (objective) {
				const budget = Number(message.spendBudgetUsd);
				const model =
					typeof message.modelId === "string" &&
					/^\S{1,200}$/.test(message.modelId)
						? message.modelId
						: undefined;
				await this.startCloudTask(
					[
						Number.isFinite(budget) && budget > 0 && budget <= 10_000
							? `--budget ${budget}`
							: "",
						model ? `--model ${model}` : "",
						// Flags only count at the start: keep the task's own words clear of them.
						objective.startsWith("--") ? `The task: ${objective}` : objective,
					]
						.filter(Boolean)
						.join(" "),
					typeof message.repository === "string" &&
						isAbsolute(message.repository)
						? { folder: message.repository }
						: undefined,
				);
			}
		} else if (message.type === "createScheduledProposal") {
			await this.createScheduledProposal(message);
		} else if (message.type === "openCloudTasks") {
			await vscode.commands.executeCommand("hitchquill.cloudTask.show");
		} else if (message.type === "cloudSignIn") {
			await vscode.commands.executeCommand("hitchquill.signInArtifacts");
		} else if (message.type === "cloudRunCommand") {
			await this.runCloudFix();
		} else if (message.type === "cloudDatabricksHost") {
			// Set it, then the banner's Try Again (or /cloud again) starts it.
			this.post({
				type: "banner",
				text: "Set your Databricks workspace, then start the task.",
				kind: "info",
				action: { label: "Start Cloud Task", type: "cloudRetry" },
			});
			await vscode.commands.executeCommand(
				"workbench.action.openSettings",
				"hitchquill.provider.databricksHost",
			);
		} else if (message.type === "cloudRetry") {
			const fix = this.cloudFix;
			this.cloudFix = undefined;
			if (fix) await this.startCloudTask(fix.objective, { echo: false });
		} else if (message.type === "compact") {
			await this.compact();
		} else if (message.type === "openUsage") {
			await vscode.commands.executeCommand("hitchquill.openUsage");
		} else if (message.type === "budgetRefresh") {
			void budgetService()?.refresh("forced");
		} else if (message.type === "budgetDismiss") {
			if (typeof message.level === "number")
				void budgetService()?.dismiss(message.level);
		} else if (message.type === "budgetRequest") {
			const budget = budgetService();
			const answer =
				budget &&
				typeof message.amountMicros === "string" &&
				typeof message.reason === "string" &&
				typeof message.idempotencyKey === "string"
					? await budget
							.request({
								amountMicros: message.amountMicros,
								reason: message.reason,
								idempotencyKey: message.idempotencyKey,
							})
							.catch(() => ({ status: 0, body: {} }))
					: { status: 0, body: {} };
			this.post({
				type: "budgetRequestResult",
				requestId: message.requestId,
				result: answer,
			});
		} else if (message.type === "review") {
			await this.review(message.runId);
		} else if (message.type === "chatActions") {
			// The app layout has no editor title bar: its actions open as a
			// dropdown under the chat's ⋯, drawn by the page.
			this.post({
				type: "chatActionsMenu",
				items: chatActions(isBusiness()),
			});
		} else if (message.type === "runChatAction") {
			// Only rows from our own list run.
			const command = (message as { command?: unknown }).command;
			const item = chatActions(isBusiness()).find(
				(entry) => entry.command === command,
			);
			if (item) await vscode.commands.executeCommand(item.command);
		} else if (message.type === "ready") {
			const openingDispatch = pendingPromptDispatch(
				this.daemon,
				this.sessionId,
			);
			// Sends in the replacement tab stay behind the original dispatch.
			if (openingDispatch) this.promptSequence = openingDispatch;
			this.webviewReady = true;
			for (const pending of this.pendingMessages.splice(0)) {
				void (this.panel?.webview ?? this.view?.webview)?.postMessage(pending);
			}
			if (this.startupFailure)
				this.post({ type: "startupFailure", info: this.startupFailure });
			this.postModel();
			this.postEffort();
			if (this.orchestrationPin.length) this.postOrchestrationPin();
			this.postUnattended();
			this.postGrantMinutes();
			void this.postProviderSignIn();
			// Effort and harness discovery can take seconds (a gateway call and a
			// daemon round trip). With a model already chosen, sending does not
			// need to wait for them: they update the controls in the background.
			this.settingsReady = Promise.all([
				this.refreshReasoningEffortModels().then(() => this.postEffort()),
				this.postHarness(),
			]).then(
				() => undefined,
				() => undefined,
			);
			if (this.chatModel()) this.post({ type: "composerReady" });
			else
				void this.settingsReady.then(() =>
					this.post({ type: "composerReady" }),
				);
			this.postThinkingDisplay();
			this.postCacheTtl();
			this.postPermissionMode();
			this.postMetadata();
			this.postBudget();
			this.postAttachments();
			void this.context
				.revalidate()
				.then((changed) => changed && this.postAttachments());
			this.postWorkspaceInfo();
			this.post({
				type: "chatCapabilities",
				capabilities: this.daemon.agenticCapabilities(),
			});
			// A webview panel recreated from scratch (an app relaunch, a VS
			// Code "Reload Window", not just this one tab losing and
			// regaining focus) has no DOM state left, so "ready" is the only
			// chance to repopulate it. this.draft.history is a lightweight,
			// local echo built up in onUpdate() below purely from streamed
			// "text"/"done" events — it has never captured tool calls,
			// subagent task cards, or anything else, so replaying from it
			// after a real restart showed only the plain-text messages (often
			// none at all, for a turn that was mostly tool calls) and
			// silently dropped everything else, looking exactly like the
			// conversation had been wiped even though the daemon's own
			// session store still had the complete transcript on disk. Fetch
			// and replay the authoritative session from the daemon instead,
			// the same way openSession() already does for a manually reopened
			// tab — draft.history stays as the fallback for the one case
			// where there's genuinely nothing to fetch yet (a brand-new,
			// never-sent draft with no bound session).
			// A restored WebviewPanel (as opposed to the sidebar's
			// WebviewView) already goes through this same openSession() call
			// once, earlier, from MultiChatManager.deserializeWebviewPanel —
			// before this webview has even loaded, so those post() calls sit
			// queued in pendingMessages (flushed just above) rather than
			// being lost. This.loadedSession is only ever set by
			// openSession() succeeding, so it's a reliable signal that
			// already happened; skip repeating the fetch (a second "reset"
			// followed by re-replaying everything a moment after the first
			// copy already rendered, for no benefit) and just trust what's
			// already queued/showing.
			let restoredFromDaemon = Boolean(this.loadedSession);
			let restoreError: string | undefined;
			if (!restoredFromDaemon && !this.draft.sessionId) {
				const latest = await this.draftStore.get(this.draft.id);
				if (latest)
					this.draft = {
						...latest,
						composer: this.draft.composer,
						open: this.draft.open,
					};
			}
			if (!restoredFromDaemon && this.draft.sessionId) {
				try {
					await this.openSession(this.draft.sessionId, { reveal: false });
					restoredFromDaemon = true;
				} catch (error) {
					// Daemon not reachable yet, or the session is genuinely
					// gone — fall through to the local draft echo below
					// rather than leaving the transcript blank.
					restoreError = error instanceof Error ? error.message : String(error);
				}
			}
			if (!restoredFromDaemon) {
				this.post({ type: "reset" });
				for (const item of this.draft.history) {
					this.post({
						type: "history",
						id: item.id,
						role: item.role,
						text: item.text,
						createdAt: item.createdAt,
						dispatchFailed: item.dispatchFailed,
						images: item.images,
					});
				}
			}
			if (restoreError)
				this.post({
					type: "banner",
					text: `Conversation could not load: ${restoreError}. Reload this chat to retry.`,
					kind: "warning",
				});
			// The composer's own unsent draft text is independent of which
			// history source was just replayed above.
			this.post({
				type: "restoreDraft",
				draftId: this.draft.id,
				text: this.draft.composer,
				mode: this.draft.mode,
			});
			await this.syncQueue();
			this.onConnectionStatus(
				this.daemon.running ? "connected" : this.connectionState,
				this.daemon.running ? "Connected to the HitchQuill daemon." : undefined,
			);
			if (this.daemon.running)
				void this.refreshReasoningEffortModels().then(() => this.postEffort());
			// Opportunistically warm this chat's custom-harness adapter as soon
			// as its webview is up — covers a brand-new chat (the one-time
			// spawn+conformance cost lands while the user is still typing
			// their first message, not after they hit send) and a
			// reopened/restored one whose adapter was torn down on close or a
			// Reload Window. Cheap no-op if already warm (a health check),
			// and a harmless no-op for native harnesses or a disconnected
			// daemon.
			if (this.daemon.running) {
				void this.daemon.warmHarness(this.sessionId).catch(() => undefined);
			}
			if (openingDispatch) {
				this.running = true;
				this.post({ type: "status", text: "Starting…", state: "working" });
				void this.restoreAfterDispatch(openingDispatch);
			}
		} else if (message.type === "draftState") {
			if (typeof message.text === "string") this.draft.composer = message.text;
			if (isChatMode(message.mode)) this.draft.mode = message.mode;
			if (typeof message.profile === "string")
				this.draft.profile = message.profile;
			void this.persistDraft();
		}
	}

	/** Settles when effort and harness discovery for this chat finishes. */
	private settingsReady?: Promise<void>;

	/** A failed dispatch has no daemon run to resume; resend its original content. */
	private async retryFailedPrompt(messageId: string): Promise<void> {
		const original = this.draft.history.find(
			(item) =>
				item.id === messageId && item.role === "user" && item.dispatchFailed,
		);
		if (!original) return;
		const requestId = randomUUID();
		const images = original.images ?? [];
		const shouldQueue = this.running;
		const mode = this.draft.mode;
		this.seenPromptRequests.add(requestId);
		this.post({
			type: "pendingUser",
			id: requestId,
			text: original.text,
			images,
			showInTranscript: !this.running,
		});
		this.promptSequence = this.promptSequence
			.catch(() => undefined)
			.then(() =>
				this.runPrompt({
					requestId,
					text: original.text,
					images,
					shouldQueue,
					mode,
				}),
			);
		trackPromptDispatch(this.daemon, this.sessionId, this.promptSequence);
		void this.promptSequence.catch(() => undefined);
	}

	/** A tab reopened before its first send was accepted still holds an unbound
	 * draft. Re-read the completed dispatch instead of leaving it idle forever. */
	private async restoreAfterDispatch(pending: Promise<void>): Promise<void> {
		try {
			await pending;
			if (this.disposed) return;
			const newer = pendingPromptDispatch(this.daemon, this.sessionId);
			if (newer && newer !== pending) {
				await this.restoreAfterDispatch(newer);
				return;
			}
			const latest = await this.draftStore.get(this.draft.id);
			if (this.disposed || !latest) return;
			latest.composer = this.draft.composer;
			latest.open = this.draft.open;
			this.draft = latest;
			await this.openSessionInFlight;
			if (this.disposed) return;
			if (latest.sessionId) {
				ChatView.invalidateTranscript(this.daemon, latest.sessionId);
				await this.openSession(latest.sessionId, { reveal: false });
			} else {
				this.running = false;
				this.post({ type: "reset" });
				for (const item of latest.history)
					this.post({ type: "history", ...item });
				this.post({ type: "status", text: "Message not sent" });
			}
		} catch (error) {
			if (!this.disposed)
				this.onUpdate(this.sessionId, "local", {
					type: "error",
					message: `Couldn't restore the sent message: ${errorText(error)}`,
					cancelled: false,
				});
		}
	}

	private async runPrompt(item: {
		requestId: string;
		text: string;
		/** What to name a new chat after when the prompt text is a stand-in. */
		titleHint?: string;
		images: ImageAttachment[];
		shouldQueue: boolean;
		mode: ChatMode;
		unattendedEligible?: boolean;
		delivery?: "auto" | "next_step" | "after_run";
		/** Sent with "Interrupt and send now": stop the current step once queued. */
		interruptNow?: boolean;
	}): Promise<void> {
		const steering = item.shouldQueue;
		ChatView.invalidateTranscript(this.daemon, this.sessionId);
		this.running = true;
		const prompt = item.text;
		// The daemon uses clientMessageId as the durable steering-queue ID.
		// Keep the optimistic row on that same ID so queue snapshots and
		// message_started reconcile it instead of leaving a duplicate ghost.
		const messageId = item.requestId;
		const images = item.images;
		try {
			const saved = await this.draftStore.get(this.draft.id);
			if (saved)
				this.draft = {
					...saved,
					composer: this.draft.composer,
					open: this.draft.open,
				};
			const firstPrompt =
				this.draft.history.length === 0 &&
				!this.loadedSession?.messages.some(
					(message) => message.role === "user",
				);
			// Keep the submitted message before optional discovery/context work.
			// Closing its tab while that work waits must not erase the prompt.
			this.draft.history.push({
				id: item.requestId,
				role: "user",
				text: prompt,
				createdAt: new Date().toISOString(),
				...(images.length ? { images } : {}),
			});
			void this.persistDraft().catch(() => undefined);
			this.postAttachments();
			this.post({
				type: "status",
				text: steering ? "Steering message queued…" : "Starting…",
				state: "working",
				...(!steering ? { phase: "starting", messageId } : {}),
			});
			// Effort/harness discovery warms in the background. An optional
			// settings request must not add a fixed wait to a submitted message.
			// The first prompt can race the asynchronous harness badge lookup.
			// Resolve the selected harness before deciding whether to auto-scan
			// workspace files; otherwise the native harness's very first turn
			// can attach thousands of irrelevant files and delay queueing.
			if (!this.activeHarnessId) {
				const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
				try {
					const harnesses = await withLoadingDeadline(
						this.daemon.listHarnesses({
							...(workspace ? { workspace } : {}),
							chat: this.sessionId,
						}),
						1_000,
						"Harness selection",
					);
					this.activeHarnessId =
						harnesses.find((harness) => harness.selected)?.manifest.id ??
						"native";
				} catch {
					// Native is the default when the optional harness listing is
					// temporarily unavailable; its tools discover files on demand.
					this.activeHarnessId = "native";
				}
			}
			if (!steering)
				this.post({
					type: "status",
					state: "working",
					phase: "starting",
					messageId,
					text: "Preparing context…",
				});
			const resolved = await this.context.resolve(this.daemon, prompt, {
				// Both built-in harnesses discover files through their own tools
				// (native's readFile/search, OpenCode's own read/glob/grep/bash) —
				// pre-stuffing context on top of that was only ever meant to be
				// skipped for "native"; OpenCode still got the old auto-attach
				// behavior since it never actually asked for those files itself.
				skipAutomaticSearch:
					this.activeHarnessId === "native" ||
					this.activeHarnessId === "opencode",
			});
			this.draft.context = this.context.attachments;
			// resolve() drops the attachments that were not pinned: they went with
			// this message. Tell the composer, or a pasted-text chip stays in the
			// box after it was sent until something else refreshes the chips.
			this.postAttachments();
			if (resolved.failed.length > 0) {
				this.post({
					type: "status",
					text: `Sent without ${resolved.failed.map((failure) => `${failure.label} (${failure.reason})`).join(", ")}`,
				});
			}
			const context = resolved.items.map(promptContextItem);
			// The agent has no record of /cloud tasks (the app handles them), so
			// each turn says which this chat has and where they stand.
			if (!isBusiness()) {
				const cloudNote = await Promise.race([
					Promise.resolve(
						vscode.commands.executeCommand<string | undefined>(
							"hitchquill.cloudTask.chatContext",
							this.sessionId,
						),
					).catch(() => undefined),
					new Promise<undefined>((resolve) => setTimeout(resolve, 5_000)),
				]);
				if (cloudNote)
					context.push({
						id: "cloud-tasks:" + this.sessionId,
						path: "cloud-tasks",
						content: cloudNote,
						reason: "Cloud tasks started from this chat",
						source: "cloud-tasks",
						freshness: "current",
						contentHash: createHash("sha256").update(cloudNote).digest("hex"),
					});
			}
			if (this.usesOwnFolder()) {
				const folder = await this.businessChatFolder();
				if (folder) context.push(folder);
			}
			const displayContext = resolved.items.map(contextDisplay);
			this.tasks.start(
				this.sessionId,
				prompt
					? prompt.length > 60
						? `${prompt.slice(0, 57)}…`
						: prompt
					: item.titleHint || "Attached image",
			);
			this.post({
				type: "userContext",
				id: messageId,
				context: displayContext,
				contextBudget: {
					estimatedTokens: resolved.estimatedTokens,
					tokenBudget: resolved.tokenBudget,
					omitted: resolved.omitted,
				},
			});
			// Business users never pick a model: the control plane routes every turn.
			const model = isBusiness() ? "" : this.chatModel();
			this.draft.mode = item.mode;
			this.draft.model = model;
			this.draft.composer = "";
			const firstPromptTitle = firstPrompt
				? this.renameFromFirstPrompt(
						item.titleHint || prompt || "Attached image",
					)
				: undefined;
			// A merge request the person points the chat at is one it works on.
			for (const url of mergeRequestUrlsIn(prompt)) this.addMergeRequest(url);
			// And a ticket it names ("we are implementing PROJ-1856").
			for (const ref of jiraTicketsInPrompt(prompt)) this.addJiraTicket(ref);
			// Saving the draft is disk work the send does not depend on: it runs
			// alongside the daemon call instead of in front of it.
			const draftSaved = this.persistDraft();
			draftSaved.catch(() => undefined);
			const contextLimits = configuredContextLimits();
			const locationOptions = this.promptLocationOptionsForSend();
			// Only post an optimistic estimate here when the real limit is known
			// (the user explicitly set one) — otherwise wait for the daemon's
			// own "context_usage" event, which knows the model's real window,
			// rather than showing a placeholder computed against no limit at all.
			if (contextLimits.maxInputTokens) {
				this.post({
					type: "contextMeter",
					usage: {
						estimatedInputTokens: resolved.estimatedTokens,
						availableInputTokens: contextLimits.maxInputTokens,
						percent:
							(resolved.estimatedTokens / contextLimits.maxInputTokens) * 100,
						strategy: contextLimits.strategy,
					},
				});
			}
			if (!steering)
				this.post({
					type: "status",
					state: "working",
					phase: "starting",
					messageId,
					text: "Connecting to the agent…",
				});
			const { runId, queued, worktreePath, workLocation } =
				await this.daemon.prompt(
					this.sessionId,
					prompt,
					context,
					model,
					// The agent infers intent; only the plan-first hint is sent.
					item.mode === "Plan" ? "plan" : undefined,
					Boolean(item.unattendedEligible),
					contextLimits,
					item.requestId,
					// A slow optional discovery must not erase the saved effort.
					!model ||
						(this.effortChecked.has(model) &&
							!this.reasoningEffortModels.has(model))
						? undefined
						: this.draft.effort,
					daemonPermissionMode(this.draft.permissionMode),
					images,
					// The rolling summary is NOT handed to the daemon: when it is, a
					// compaction uses its short text in place of the fuller checkpoint it
					// builds itself (decisions, tool outcomes, verbatim excerpts), and a
					// long chat would remember less. The summary serves "Show summary" and
					// attaching a chat, not the agent's own memory.
					undefined,
					// Only a message that waits behind the active run has a delivery.
					steering ? (item.delivery ?? "next_step") : undefined,
					vscode.workspace
						.getConfiguration("hitchquill.chat")
						.get<string>("followUpRouter.model")
						?.trim() || undefined,
					this.draft.chatBudgetUsd,
					// A chat with no project works in its own folder: relative paths and
					// commands start there, not in the home folder the window opened.
					// Other places stay reachable by their full path.
					this.usesOwnFolder() ? this.chatFolderPath : undefined,
					isBusiness() ? undefined : this.draft.cacheTtl,
					locationOptions,
				);
			await draftSaved;
			// "Interrupt and send now": the note is queued for the next step; stop
			// the step the run is in so that comes now.
			if (steering && item.interruptNow)
				await this.daemon
					.interruptSteering(this.sessionId, item.requestId)
					.catch(() => undefined);
			this.runModes.set(runId, item.mode);
			const assigned = workLocation ?? undefined;
			const locationPath = assigned?.path ?? worktreePath;
			if (assigned) this.storeWorkLocation(assigned);
			if (locationPath) {
				this.draft.activeWorktreeRoot = locationPath;
				this.resetGitWatchers();
				this.postWorkspaceInfo();
			}
			if (!this.draft.sessionId) {
				// bind() returns the stored draft; carry the in-memory location over.
				const location = this.workLocationDraft.workLocation;
				this.draft = await this.draftStore.bind(this.draft.id, this.sessionId);
				if (location) this.workLocationDraft.workLocation = location;
				this.draftBound(this.state);
			}
			const accepted = this.draft.history.find(
				(entry) => entry.id === messageId,
			);
			if (accepted?.images) {
				// The daemon now owns these images; retain local copies only for
				// refused sends, rather than growing the draft file each turn.
				delete accepted.images;
				await this.persistDraft();
			}
			if (locationPath) {
				this.draft.activeWorktreeRoot = locationPath;
				await this.persistDraft();
			}
			this.postWorkLocationChip();
			void this.postCityChip();
			if (firstPromptTitle && prompt)
				void this.refineTitleFromPrompt(prompt, firstPromptTitle, runId);
			if (firstPromptTitle && prompt) {
				void this.suggestFirstPromptFolder(this.state, prompt, runId)
					.then((suggestion) => {
						if (!suggestion) return;
						this.folderSuggestion = suggestion;
						this.post({ type: "folderSuggestion", suggestion });
					})
					.catch(() => undefined);
			}
			// Every metadata post carries the title: the webview header must never
			// fall back to "New chat" while the editor tab shows the real name.
			this.post({
				type: "metadata",
				title: this.title,
				folder: this.chatFolderName(),
				model: model || "default",
				mode: item.mode,
				parentSessionId: this.loadedSession?.parentSessionId,
				sideChat: this.loadedSession?.sideChat,
			});
			// The daemon may have queued this behind an already-active run
			// (session/prompt's steering-queue path, e.g. sending a second
			// message) rather than actually starting
			// it -- overwriting the "Steering message queued…" status set
			// above with "Working…" here regardless made a properly-queued
			// message look like it had started immediately.
			if (!queued) {
				this.post({ type: "messageStarted", id: messageId });
				this.post({ type: "status", text: "Working…", state: "working" });
			}
		} catch (error) {
			const unsent = this.draft.history.find((entry) => entry.id === messageId);
			if (unsent) unsent.dispatchFailed = true;
			this.post({ type: "messageDispatchFailed", id: messageId });
			console.error("HitchQuill prompt dispatch failed", error);
			// A rejected "I'll name it" worktree name belongs next to its field.
			if (isWorktreeNameError(errorText(error)))
				this.post({ type: "workLocationError", text: errorText(error) });
			this.onUpdate(this.sessionId, "local", {
				type: "error",
				message: String(error),
				cancelled: false,
			});
			const failure = this.draft.history.at(-1);
			if (failure?.dispatchFailed) failure.dispatchMessageId = messageId;
			// A replacement tab waits for this promise before reading the draft.
			await this.persistDraft();
		}
	}

	/** The prompt of a run this window did not send, from the saved session. */
	private async showDaemonStartedPrompt(
		runId: string,
		messageId: string,
	): Promise<void> {
		try {
			const session = await this.daemon.getSession(this.sessionId);
			const prompt = session?.messages.find(
				(message) => message.id === messageId && message.role === "user",
			);
			if (prompt?.content && prompt.metadata?.hidden !== true)
				this.post({
					type: "externalPrompt",
					id: messageId,
					runId,
					text: prompt.content,
				});
		} catch {
			// The transcript still shows it when the chat is reopened.
		}
	}

	/** "Run as orchestration" on a proposed plan: open the orchestration form
	 * with the plan filled in. If it starts, this chat's plan is handed over
	 * (declined, with a note that stops the model implementing it here); if the
	 * form is cancelled the plan stays pending. */
	private async orchestratePlan(message: WebviewMessage): Promise<void> {
		const requestId = message.requestId ?? "";
		const plan =
			message.plan?.trim() ||
			this.proposedPlans.get(`${message.runId}:${requestId}`);
		let started: boolean | OrchestrationStarted | undefined;
		try {
			started = await vscode.commands.executeCommand<
				boolean | OrchestrationStarted | undefined
			>(
				"hitchquill.newOrchestration",
				prefillFromPlan(
					plan,
					message.orchestration,
					this.sessionId || this.draft.sessionId,
				),
			);
		} catch (error) {
			this.post({
				type: "banner",
				text: `Could not start the orchestration: ${errorText(error)}`,
				kind: "error",
			});
			return;
		}
		if (!started) return;
		const info = typeof started === "object" ? started : undefined;
		this.post({
			type: "planOrchestrated",
			runId: message.runId,
			requestId,
			...(info
				? { folderId: info.folderId, title: info.title, steps: info.steps }
				: {}),
		});
		// The chat's own record says it started, so reopening it still does.
		if (info)
			this.recordCloud(
				"notice",
				`Started an orchestration: ${info.title}${info.steps ? ` (${info.steps} steps)` : ""}. Follow it in Orchestrations.`,
				{
					runId: message.runId ?? "",
					folderId: info.folderId,
					title: info.title,
					steps: info.steps,
				},
			);
		await this.decidePlan({
			...message,
			decision: "reject",
			plan: undefined,
			feedback: planHandedOver(info),
		});
	}

	/** "Run in the cloud" on a proposed plan: start it as a cloud task with the
	 * model and spend limit the person chose, then hand the plan over (declined,
	 * with a note that stops the model implementing it here). If the task does
	 * not start, the plan stays pending and its buttons come back. */
	private async cloudPlan(message: WebviewMessage): Promise<void> {
		const requestId = message.requestId ?? "";
		const failed = () =>
			this.post({
				type: "planDecisionFailed",
				runId: message.runId,
				requestId,
			});
		const plan =
			message.plan?.trim() ||
			this.proposedPlans.get(`${message.runId}:${requestId}`);
		if (!plan) return failed();
		const asked = Number(message.spendBudgetUsd);
		const budget =
			Number.isFinite(asked) && asked >= 1 && asked <= 10_000
				? asked
				: DEFAULT_PLAN_CLOUD_BUDGET_USD;
		const model =
			typeof message.modelId === "string" && /^\S{1,200}$/.test(message.modelId)
				? message.modelId
				: undefined;
		// Flags come first: they only count at the start of what follows /cloud.
		const started = await this.startCloudTask(
			[
				`--budget ${budget}`,
				model ? `--model ${model}` : "",
				`Carry out this plan:\n\n${plan}`,
			]
				.filter(Boolean)
				.join(" "),
			{ echo: false },
		);
		if (!started) return failed();
		this.recordCloud(
			"notice",
			`Started a cloud task for the plan (spend limit $${budget}). Follow it in Review → Cloud.`,
		);
		this.post({ type: "planCloudStarted", runId: message.runId, requestId });
		await this.decidePlan({
			...message,
			decision: "reject",
			plan: undefined,
			feedback: PLAN_HANDED_TO_CLOUD,
		});
	}

	/**
	 * A message typed while a plan waits. It is not a decision: the agent reads
	 * it and works out whether it is about the plan, a new request or a question.
	 * The composer's images go with it, and so does the text of any pasted-text
	 * chip (the run cannot read a steering message until the plan is decided).
	 */
	private async replyToPlan(message: WebviewMessage): Promise<void> {
		const requestId = message.requestId ?? "";
		const images = this.images.attachments;
		const pasted = this.context.attachments.filter(
			(attachment) => attachment.metadata.pastedText === true,
		);
		const typed = message.feedback?.trim() ?? "";
		// Pasted text is part of what the person said: it follows the typed words.
		const text = [typed, ...pasted.map((attachment) => attachment.content)]
			.filter(Boolean)
			.join("\n\n");
		const messageId = message.messageId || randomUUID();
		try {
			await this.daemon.decidePlan({
				sessionId: this.sessionId,
				requestId,
				decision: "reply",
				feedback: text || undefined,
				messageId,
				...(images.length
					? {
							images: images.map((image) => ({
								id: image.id,
								mimeType: image.mimeType,
								dataBase64: image.dataBase64,
								...(image.name ? { name: image.name } : {}),
								sizeBytes: image.sizeBytes,
							})),
						}
					: {}),
			});
			this.post({
				type: "planReply",
				id: messageId,
				text,
				images: images.map((image) => ({
					id: image.id,
					name: image.name || "Pasted image",
					mimeType: image.mimeType,
					dataBase64: image.dataBase64,
				})),
			});
			// What was sent leaves the composer, as it does for any message.
			for (const image of images) this.images.remove(image.id);
			this.postImages();
			for (const attachment of pasted) this.context.remove(attachment.id);
			this.draft.context = this.context.attachments;
			this.postAttachments();
			if (message.runId)
				this.pendingInputs.delete(`${message.runId}:${requestId}`);
			this.setNeedsAttention(this.waitingOnPerson);
			this.proposedPlans.delete(`${message.runId}:${requestId}`);
			this.fireReviewChange();
		} catch (error) {
			this.post({
				type: "planDecisionFailed",
				runId: message.runId,
				requestId,
				reply: typed,
				text: `Couldn't send your message: ${errorText(error)}. Try again.`,
			});
		}
	}

	private async decidePlan(message: WebviewMessage): Promise<void> {
		if (message.decision === "reply") {
			await this.replyToPlan(message);
			return;
		}
		const requestId = message.requestId ?? "";
		const approve = message.decision === "approve";
		try {
			await this.daemon.decidePlan({
				sessionId: this.sessionId,
				requestId,
				decision: approve ? "approve" : "reject",
				feedback: message.feedback?.trim().slice(0, 8_000) || undefined,
				plan: message.plan?.trim() || undefined,
			});
			if (message.runId)
				this.pendingInputs.delete(`${message.runId}:${requestId}`);
			this.setNeedsAttention(this.waitingOnPerson);
			if (approve) {
				// The daemon switches the session to Agent and keeps going.
				this.draft.mode = "Agent";
				await this.persistDraft();
				this.post({ type: "modeChanged", mode: "Agent" });
			}
			const proposed = this.proposedPlans.get(`${message.runId}:${requestId}`);
			this.proposedPlans.delete(`${message.runId}:${requestId}`);
			this.fireReviewChange();
			const final = message.plan?.trim() || proposed;
			if (final)
				void this.savePlanFile(
					final,
					false,
					approve
						? message.plan?.trim()
							? "edited and approved"
							: "approved"
						: "sent back",
					approve ? undefined : message.feedback,
				);
		} catch (error) {
			this.post({
				type: "planDecisionFailed",
				runId: message.runId,
				requestId,
				text: `Couldn't send your decision on the plan: ${errorText(error)}. Try again.`,
			});
		}
	}

	/** Rewind this chat to just before `messageId` (optionally restoring the
	 * files later turns changed), then send `resend` if there is one. A daemon
	 * without session/rewind continues in a fork from before that message. */
	private async rewindTo(
		messageId: string,
		restoreCode: boolean,
		resend: string,
		mode?: string,
	): Promise<void> {
		if (!this.isBound) {
			if (resend.trim()) await this.sendText(resend, mode);
			return;
		}
		if (this.running) {
			await this.daemon.cancel(this.sessionId).catch(() => false);
			for (let waited = 0; this.running && waited < 5_000; waited += 100)
				await new Promise((done) => setTimeout(done, 100));
		}
		ChatView.invalidateTranscript(this.daemon, this.sessionId);
		let result:
			| { removedMessages: number; restoredFiles: string[] }
			| undefined;
		try {
			result = await this.daemon.rewindSession({
				sessionId: this.sessionId,
				toMessageId: messageId,
				restoreCode,
			});
		} catch (error) {
			if (!isMethodMissing(error)) {
				this.post({
					type: "banner",
					kind: "error",
					text: `Couldn't rewind the chat: ${errorText(error)}. Nothing was changed; try again, or fork the chat from the message instead.`,
				});
				this.post({ type: "status", text: "Rewind failed" });
				return;
			}
		}
		if (!result) {
			// Older daemon: fork from the message before this one.
			const messages =
				(await this.daemon.getSession(this.sessionId))?.messages ?? [];
			const index = messages.findIndex((item) => item.id === messageId);
			const previous = index > 0 ? messages[index - 1]?.id : undefined;
			if (!previous) {
				this.post({
					type: "banner",
					kind: "warning",
					text: "This HitchQuill daemon can't rewind in place, and there is nothing before the first message to fork from. Start a new chat to try a different first message.",
				});
				return;
			}
			if (restoreCode)
				this.post({
					type: "banner",
					kind: "warning",
					text: "This HitchQuill daemon can't restore files during a rewind; use Undo on each turn's change summary.",
				});
			await this.fork(previous);
			this.post({
				type: "banner",
				kind: "info",
				text: "Continued in a fork from just before that message (this HitchQuill daemon can't rewind in place).",
			});
			if (resend.trim()) await this.sendText(resend, mode);
			return;
		}
		await this.openSession(this.sessionId, { reveal: false });
		const restored = result.restoredFiles.length;
		this.post({
			type: "banner",
			kind: "info",
			text: `Rewound ${result.removedMessages.toLocaleString("en-US")} message${result.removedMessages === 1 ? "" : "s"}${restored ? ` and restored ${restored.toLocaleString("en-US")} file${restored === 1 ? "" : "s"}` : ""}.`,
		});
		if (resend.trim()) await this.sendText(resend, mode);
	}

	/** Send text as if the person typed it into this chat's composer. */
	private async sendText(text: string, mode?: string): Promise<void> {
		await this.receive({
			type: "prompt",
			requestId: randomUUID(),
			text,
			mode: isChatMode(mode) ? mode : this.draft.mode,
		});
	}

	private async compact(): Promise<void> {
		try {
			const result = await this.daemon.compactSession(this.sessionId);
			this.post({
				type: "compacted",
				beforeTokens: result?.beforeTokens,
				afterTokens: result?.afterTokens,
			});
			void this.postRestoredContextUsage();
		} catch (error) {
			this.post({
				type: "banner",
				kind: isMethodMissing(error) ? "info" : "error",
				text: isMethodMissing(error)
					? "This HitchQuill daemon compacts automatically when the context runs low; /compact needs a newer daemon."
					: `Couldn't compact this chat: ${errorText(error)}. It compacts automatically before the context runs out.`,
			});
			this.post({ type: "status", text: "Ready" });
		}
	}

	private async review(runId?: string): Promise<void> {
		try {
			const result = (await this.daemon.runReview({
				sessionId: this.sessionId,
				scope: runId ? "run" : "working-tree",
				runId,
			})) as
				| { findings?: unknown[]; summary?: string; source?: string }
				| unknown[];
			const findings = Array.isArray(result)
				? result
				: (result?.findings ?? []);
			const summary = Array.isArray(result) ? undefined : result?.summary;
			const source = Array.isArray(result) ? undefined : result?.source;
			this.post({ type: "reviewResult", findings, summary, source });
		} catch (error) {
			if (isMethodMissing(error))
				this.post({ type: "reviewResult", unsupported: true });
			else
				this.post({
					type: "reviewResult",
					error: `The review didn't finish: ${errorText(error)}. Check the model provider, then run /review again.`,
				});
		}
	}

	private gitRoot(): string | undefined {
		return (
			this.draft.activeWorktreeRoot ??
			this.draft.workspaceRoot ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		);
	}

	/** Remembers a merge request this chat raised and reads its state. */
	private addMergeRequest(url: string): void {
		const parsed = parseMergeRequestUrl(url);
		if (
			!parsed ||
			this.chatMergeRequests.has(parsed.url) ||
			this.isMergeRequestDismissed(parsed.url)
		)
			return;
		this.chatMergeRequests.set(parsed.url, parsed);
		this.draft.mergeRequestUrls = [...this.chatMergeRequests.keys()].slice(
			-100,
		);
		void this.persistDraft();
		this.fireReviewChange();
		void this.refreshMergeRequestStates();
	}

	/** Whether the user took this merge request off the Changes tab. */
	isMergeRequestDismissed(url: string): boolean {
		const key = parseMergeRequestUrl(url)?.url ?? url;
		return (this.draft.dismissedMergeRequestUrls ?? []).includes(key);
	}

	/** Take a merge request off the Changes tab. Nothing happens to the merge
	 * request itself, and it stays off the list when it is found again. */
	removeMergeRequest(url: string): void {
		const key = parseMergeRequestUrl(url)?.url ?? url;
		const dismissed = new Set(this.draft.dismissedMergeRequestUrls ?? []);
		dismissed.add(key);
		this.draft.dismissedMergeRequestUrls = [...dismissed].slice(-200);
		this.chatMergeRequests.delete(key);
		this.draft.mergeRequestUrls = [...this.chatMergeRequests.keys()].slice(
			-100,
		);
		if (
			this.reviewMergeRequest?.url === url ||
			this.reviewMergeRequest?.url === key
		)
			this.reviewMergeRequest = undefined;
		void this.persistDraft();
		this.fireReviewChange();
	}

	/** Remembers a Jira ticket this chat works on or made, and reads it. */
	private addJiraTicket(ref: JiraRef): void {
		const known = this.chatJiraTickets.get(ref.key);
		if (known) {
			if (ref.url && !known.url) {
				known.url = ref.url;
				this.persistJiraTickets();
			}
			return;
		}
		this.chatJiraTickets.set(ref.key, { key: ref.key, url: ref.url });
		this.persistJiraTickets();
		this.fireReviewChange();
		void this.refreshJiraTickets();
	}

	private persistJiraTickets(): void {
		this.draft.jiraTickets = [...this.chatJiraTickets.values()]
			.slice(-50)
			.map(({ key, url }) => ({ key, ...(url ? { url } : {}) }));
		void this.persistDraft();
	}

	/** Reads the tickets that are new or not done. A done ticket is read once
	 * (a failed read is retried a minute later). */
	private async refreshJiraTickets(): Promise<void> {
		if (this.jiraTicketsRefreshing || this.disposed) return;
		const stale = [...this.chatJiraTickets.values()].filter(
			(ticket) =>
				Date.now() - (ticket.checkedAt ?? 0) >
				(!ticket.read
					? ChatView.jiraRetryAfterMs(this.jiraFailures.get(ticket.key) ?? 0)
					: ticket.statusCategory === "done"
						? Number.POSITIVE_INFINITY
						: 120_000),
		);
		if (!stale.length) return;
		this.jiraTicketsRefreshing = true;
		let changed = false;
		try {
			await Promise.all(
				stale.map(async (ticket) => {
					const read = await fetchJiraTicket(
						this.daemon,
						ticket.key,
						ticket.url,
					);
					ticket.checkedAt = Date.now();
					if (read.error) {
						this.jiraFailures.set(
							ticket.key,
							(this.jiraFailures.get(ticket.key) ?? 0) + 1,
						);
						console.warn(`[hitchquill] Jira ${ticket.key}: ${read.error}`);
					} else this.jiraFailures.delete(ticket.key);
					const next = { ...ticket, error: undefined, ...read };
					if (
						JSON.stringify({ ...ticket, checkedAt: 0 }) !==
						JSON.stringify({ ...next, checkedAt: 0 })
					) {
						Object.assign(ticket, next);
						changed = true;
					}
				}),
			);
		} finally {
			this.jiraTicketsRefreshing = false;
		}
		if (changed) this.fireReviewChange();
		this.scheduleJiraRetry();
	}

	/** Failed reads in a row, per ticket; a read that works clears it. */
	private readonly jiraFailures = new Map<string, number>();
	private jiraRetryTimer: ReturnType<typeof setTimeout> | undefined;

	/** A failed read is tried again after 15s, doubling up to 5 minutes. */
	private static jiraRetryAfterMs(failures: number): number {
		return Math.min(15_000 * 2 ** Math.max(0, failures - 1), 300_000);
	}

	/** A ticket that could not be read (the daemon dropped the window, the
	 * server was slow) is read again on its own, without waiting for a run to
	 * end. Stops once every ticket has been read, and with the chat. */
	private scheduleJiraRetry(): void {
		if (this.disposed || this.jiraRetryTimer) return;
		let soonest: number | undefined;
		for (const ticket of this.chatJiraTickets.values()) {
			if (ticket.read) continue;
			const due =
				(ticket.checkedAt ?? 0) +
				ChatView.jiraRetryAfterMs(this.jiraFailures.get(ticket.key) ?? 0) -
				Date.now();
			soonest = soonest === undefined ? due : Math.min(soonest, due);
		}
		if (soonest === undefined) return;
		this.jiraRetryTimer = setTimeout(
			() => {
				this.jiraRetryTimer = undefined;
				void this.refreshJiraTickets();
			},
			Math.max(2_000, soonest + 500),
		);
		this.jiraRetryTimer.unref?.();
	}

	/** Reads the state of merge requests that are new or still open. Merged
	 * and closed ones never change again, so they are read once. */
	private async refreshMergeRequestStates(): Promise<void> {
		if (this.mergeRequestStatesRefreshing) return;
		const stale = [...this.chatMergeRequests.values()].filter(
			(ref) =>
				ref.state === undefined ||
				((ref.state === "open" || ref.state === "draft") &&
					Date.now() - (ref.checkedAt ?? 0) >
						ChatView.mergeRequestReadAfterMs(ref)),
		);
		if (!stale.length) {
			this.scheduleMergeRequestRefresh();
			return;
		}
		this.mergeRequestStatesRefreshing = true;
		let changed = false;
		try {
			await Promise.all(
				stale.map(async (ref) => {
					const read = await fetchMergeRequestState(ref);
					ref.checkedAt = Date.now();
					if (read?.state && read.state !== ref.state) {
						ref.state = read.state;
						changed = true;
					}
					if (read?.title && read.title !== ref.title) {
						ref.title = read.title;
						changed = true;
					}
					if (read?.ci && JSON.stringify(read.ci) !== JSON.stringify(ref.ci)) {
						ref.ci = read.ci;
						changed = true;
					}
				}),
			);
		} finally {
			this.mergeRequestStatesRefreshing = false;
		}
		if (changed) this.fireReviewChange();
		this.scheduleMergeRequestRefresh();
	}

	/** How old a merge request's reading may get before it is read again: a
	 * pipeline that is still going is read every 15 seconds, otherwise once a
	 * minute (a push or retry is what starts a new pipeline). */
	private static mergeRequestReadAfterMs(ref: MergeRequestRef): number {
		return ref.ci?.status === "running" ? 15_000 : 60_000;
	}

	private mergeRequestTimer: ReturnType<typeof setTimeout> | undefined;

	/** Reads the open merge requests again when the soonest one is due, so the
	 * Review panel follows a pipeline without a run ending or a click. Stops
	 * once none is open, and with the chat. */
	private scheduleMergeRequestRefresh(): void {
		if (this.disposed || this.mergeRequestTimer) return;
		let soonest: number | undefined;
		for (const ref of this.chatMergeRequests.values()) {
			if (ref.state !== "open" && ref.state !== "draft") continue;
			const due =
				(ref.checkedAt ?? 0) +
				ChatView.mergeRequestReadAfterMs(ref) -
				Date.now();
			soonest = soonest === undefined ? due : Math.min(soonest, due);
		}
		if (soonest === undefined) return;
		this.mergeRequestTimer = setTimeout(
			() => {
				this.mergeRequestTimer = undefined;
				void this.refreshMergeRequestStates();
			},
			Math.max(2_000, soonest + 500),
		);
		this.mergeRequestTimer.unref?.();
	}

	/** How far this branch is ahead of origin, and (once a minute, per branch)
	 * whether GitLab already has a merge request for it, so the Review panel
	 * offers Push / Create MR / Open MR only where they apply. */
	private shipRepoCache = new Map<string, { top?: string; at: number }>();
	/** Misses (a folder outside any repository) are remembered for a minute,
	 * hits for five: a repository that moves or is created later is noticed. */
	private static readonly repoMissMs = 60_000;
	private static readonly repoHitMs = 300_000;

	/** The repository a changed file belongs to. A chat can edit files in
	 * repositories other than its workspace's (another clone or worktree), and
	 * Ship has to describe those, not the workspace's own unrelated state. */
	private async repoRootOf(file: string): Promise<string | undefined> {
		const dir = dirname(file);
		const known = this.shipRepoCache.get(dir);
		if (
			known &&
			Date.now() - known.at <
				(known.top ? ChatView.repoHitMs : ChatView.repoMissMs)
		)
			return known.top;
		let top: string | undefined;
		try {
			top =
				(
					await gitReadOnly(["-C", dir, "rev-parse", "--show-toplevel"], {
						timeout: 5_000,
					})
				).stdout.trim() || undefined;
		} catch {
			top = undefined;
		}
		this.shipRepoCache.set(dir, { top, at: Date.now() });
		return top;
	}

	private shipRequest = 0;

	private async refreshShipState(workspaceRoot: string): Promise<void> {
		// An older, slower run must never overwrite what a newer one measured.
		const request = ++this.shipRequest;
		const gitIn =
			(repo: string) =>
			async (...args: string[]) =>
				(
					await gitReadOnly(["-C", repo, ...args], { timeout: 5_000 })
				).stdout.trim();
		let changed = false;
		try {
			// Group this chat's changed files by the repository that holds them.
			const byRepo = new Map<string, string[]>();
			for (const file of this.reviewChangedFiles(this.reviewScope)) {
				const abs = isAbsolute(file.path)
					? file.path
					: join(workspaceRoot, file.path);
				const top = await this.repoRootOf(abs);
				if (top) byRepo.set(top, [...(byRepo.get(top) ?? []), abs]);
			}
			const repos = [...byRepo.keys()];
			const root = repos[0] ?? workspaceRoot;
			const git = gitIn(root);
			let ahead = 0;
			let dirty = 0;
			for (const [repo, repoFiles] of byRepo) {
				const inRepo = gitIn(repo);
				const upstream = await inRepo(
					"rev-parse",
					"--abbrev-ref",
					"--symbolic-full-name",
					"@{u}",
				).catch(() => "");
				const against =
					upstream ||
					(await inRepo(
						"symbolic-ref",
						"--short",
						"refs/remotes/origin/HEAD",
					).catch(() => ""));
				if (against)
					ahead +=
						Number(await inRepo("rev-list", "--count", `${against}..HEAD`)) ||
						0;
				const status = await inRepo(
					"status",
					"--porcelain",
					"--",
					...repoFiles,
				).catch(() => "");
				dirty += status.split("\n").filter(Boolean).length;
			}
			if (request !== this.shipRequest) return;
			if (dirty !== this.shipUncommitted) {
				this.shipUncommitted = dirty;
				changed = true;
			}
			if (ahead !== this.unpushedCommits) {
				this.unpushedCommits = ahead;
				changed = true;
			}
			const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
			if (!branch || branch === "HEAD") {
				// Detached: nothing to look up a merge request for, but the counts
				// above still changed.
				if (changed) this.fireReviewChange();
				return;
			}
			const target = (
				await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(
					() => "",
				)
			).replace(/^origin\//, "");
			const lookup = this.mergeRequestLookup;
			if (
				!this.reviewMergeRequest &&
				branch !== target &&
				(!lookup || lookup.branch !== branch || Date.now() - lookup.at > 60_000)
			) {
				this.mergeRequestLookup = { branch, at: Date.now() };
				// The daemon's GitLab client is tied to one project and needs a
				// token, so it cannot see merge requests in other repositories;
				// ask the repository's own remote when it finds nothing.
				const found = await this.daemon
					.findGitLabMergeRequest({ sourceBranch: branch })
					.catch(() => undefined);
				const mr = found?.mergeRequest;
				if (mr?.web_url) {
					this.reviewMergeRequest = {
						url: mr.web_url,
						iid: mr.iid,
						title: mr.title,
					};
					this.addMergeRequest(mr.web_url);
					changed = true;
				} else {
					const fromRemote = await findMergeRequestFromRemote(
						root,
						branch,
					).catch(() => undefined);
					if (fromRemote) {
						this.reviewMergeRequest = {
							url: fromRemote.url,
							iid: fromRemote.iid,
							title: `Merge request !${fromRemote.iid}`,
						};
						this.addMergeRequest(fromRemote.url);
						changed = true;
					}
				}
			}
		} catch {
			// Not a repository, or Git is busy: keep what the panel shows.
		}
		if (changed) this.fireReviewChange();
		void this.refreshMergeRequestStates();
	}

	/** Per-file undo: restore only `paths` from this turn's checkpoints. */
	private async restoreCheckpointPaths(
		checkpointIds: string[],
		paths: string[],
		options: { runIds?: string[] } = {},
	): Promise<void> {
		if (!this.daemon.agenticCapabilities().checkpointPaths) {
			this.post({ type: "checkpointsRestored", cancelled: true });
			this.post({
				type: "banner",
				kind: "warning",
				text: "This HitchQuill build can only undo a whole turn. Use Undo all instead.",
			});
			return;
		}
		const label =
			paths.length === 1 ? basename(paths[0]) : `${paths.length} files`;
		const choice = await showModalWarning(
			`Undo this turn's changes to ${label}? The current version will be replaced.`,
			{ modal: true },
			"Undo Changes",
		);
		if (choice !== "Undo Changes") {
			this.post({ type: "checkpointsRestored", cancelled: true });
			return;
		}
		const restored = new Set<string>();
		const ids = [...new Set(checkpointIds)].filter(Boolean);
		try {
			for (const checkpointId of ids) {
				// A checkpoint that never saw these files has nothing to restore.
				const checkpoint = await this.daemon
					.restoreCheckpointPaths(checkpointId, paths)
					.catch((error: unknown) => {
						if (
							// The daemon says "checkpoint … does not contain: <paths>";
							// a checkpoint file that's gone is ENOENT.
							/does not contain|not in checkpoint|no matching|not found|ENOENT/i.test(
								errorText(error),
							)
						)
							return undefined;
						throw error;
					});
				for (const path of checkpoint?.paths ?? []) restored.add(path);
			}
			this.post({
				type: "checkpointsRestored",
				paths,
				runIds: options.runIds,
			});
			this.post({
				type: "banner",
				kind: "info",
				text: `Restored ${label}.`,
			});
			for (const [runId, change] of this.runChanges)
				if (!options.runIds || options.runIds.includes(runId))
					change.files = change.files.filter(
						(file) => !paths.includes(file.path),
					);
			this.fireReviewChange();
			const root = this.gitRoot();
			if (root) this.scheduleWorkingTreeStats(root);
		} catch (error) {
			this.post({ type: "checkpointsRestored", cancelled: true });
			this.post({
				type: "banner",
				kind: "error",
				text: `Couldn't undo ${label}: ${errorText(error)}.`,
			});
		}
	}

	private async revealLines(
		uri: vscode.Uri,
		line: number,
		lineEnd?: number,
	): Promise<void> {
		const editor = await vscode.window.showTextDocument(uri, {
			preview: false,
		});
		const last = editor.document.lineCount - 1;
		const start = new vscode.Position(Math.min(line - 1, last), 0);
		const endLine =
			Number.isFinite(Number(lineEnd)) && Number(lineEnd) >= line
				? Math.min(Number(lineEnd) - 1, last)
				: start.line;
		const end = editor.document.lineAt(endLine).range.end;
		editor.selection = new vscode.Selection(
			start,
			endLine > start.line ? end : start,
		);
		editor.revealRange(
			new vscode.Range(start, end),
			vscode.TextEditorRevealType.InCenter,
		);
	}

	private async postSubagentDetail(taskId: string): Promise<void> {
		try {
			// A card reconstructed from listSubagents() on reopen (see
			// openSession() above) is keyed by the subagentRunId itself, not
			// a live taskId — TaskGraphScheduler's id and its mapping to a
			// subagentRunId don't survive a daemon restart, so getTaskStatus
			// would just throw "unknown task" for it. Try the live task path
			// first (the common case, and the only one with a short
			// human-facing title), and fall back to treating the id as a
			// subagentRunId directly rather than giving up.
			let subagentRunId: string | undefined;
			try {
				const { task } = await this.daemon.getTaskStatus({ taskId });
				subagentRunId = task?.subagentRunId as string | undefined;
			} catch {
				subagentRunId = taskId;
			}
			if (!subagentRunId) {
				this.post({
					type: "subagentDetail",
					taskId,
					detail: { taskId, status: "unknown", entries: [] },
				});
				return;
			}
			const run = await this.daemon.getSubagent({ runId: subagentRunId });
			const entries: Array<{
				kind: "progress" | "evidence" | "thinking";
				message: string;
			}> = [];
			let cursor = 0;
			for (let page = 0; page < 10; page++) {
				const result = (await this.daemon.getSubagentEvents({
					runId: subagentRunId,
					cursor,
					limit: 100,
				})) as {
					events: Array<{
						type: string;
						payload: { message?: string; criterion?: string };
					}>;
					nextCursor: number;
					hasMore: boolean;
				};
				for (const event of result.events) {
					if (event.type === "subagent.progress" && event.payload.message)
						entries.push({ kind: "progress", message: event.payload.message });
					else if (event.type === "subagent.evidence" && event.payload.message)
						entries.push({ kind: "evidence", message: event.payload.message });
					else if (event.type === "subagent.thinking" && event.payload.message)
						entries.push({ kind: "thinking", message: event.payload.message });
				}
				if (!result.hasMore) break;
				cursor = result.nextCursor;
			}
			this.post({
				type: "subagentDetail",
				taskId,
				detail: {
					taskId,
					objective: run.objective as string | undefined,
					status: (run.status as string) || "unknown",
					model: run.model as string | undefined,
					entries: entries.slice(0, 200),
					truncated: entries.length > 200,
					result: run.result as string | undefined,
					error: run.error as string | undefined,
				},
			});
		} catch (error) {
			this.post({
				type: "subagentDetail",
				taskId,
				detail: {
					taskId,
					status: "unknown",
					entries: [],
					error: String(error),
				},
			});
		}
	}

	private async syncQueue(): Promise<void> {
		try {
			const items = (
				await this.daemon.listSteeringQueue(this.sessionId)
			).filter((item) => !item.hidden);
			this.post({ type: "queue", items });
			if (items.length > 0) {
				this.post({
					type: "status",
					text: `${items.length} steering message${items.length === 1 ? "" : "s"} queued`,
					state: "working",
				});
			}
		} catch {
			// A new local session may not exist durably until its first prompt.
		}
	}

	/** Tells the page whether the Databricks sign-in is still to be made, so it
	 * can offer the button before anyone tries to chat. */
	private async postProviderSignIn(): Promise<void> {
		this.post({
			type: "providerSignIn",
			needed: await this.daemon.databricksSignInNeeded(),
		});
	}

	private async postHarness(): Promise<void> {
		// A chat with no folder open still has a harness: HitchQuill native, and any
		// installed one it can be switched to. The folder only adds the
		// harnesses configured for it.
		const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		try {
			const harnesses = await withLoadingDeadline(
				this.daemon.listHarnesses({
					...(workspace ? { workspace } : {}),
					chat: this.sessionId,
				}),
				8_000,
				"Harness selection",
			);
			const active = harnesses.find((harness) => harness.selected);
			this.activeHarnessId = active?.manifest.id;
			this.harnessRetryCount = 0;
			if (this.harnessRetryTimer) clearTimeout(this.harnessRetryTimer);
			this.harnessRetryTimer = undefined;
			this.post({
				type: "harness",
				label: active?.manifest.name ?? "Harness",
				options: harnesses.map((harness) => ({
					id: harness.manifest.id,
					name: harness.manifest.name,
					selected: Boolean(harness.selected),
				})),
			});
			// Plans, plan proposals and mid-turn steering exist only in HitchQuill
			// Native; other harnesses queue follow-ups after the run.
			this.post({
				type: "chatCapabilities",
				capabilities: {
					midTurnSteering: (this.activeHarnessId ?? "native") === "native",
					// Enter while a run works routes the message (steer, sub-agent
					// or side answer); other harnesses steer/queue instead.
					followUpRouting:
						(this.activeHarnessId ?? "native") === "native" &&
						this.daemon.agenticCapabilities().followUpRouting,
					// "Interrupt and send now" stops a native run's current tool
					// call; other harnesses can't be cut into.
					interruptSteering: (this.activeHarnessId ?? "native") === "native",
				},
			});
		} catch {
			// The harness list comes from the daemon (it also holds harnesses
			// like OpenCode), and one failed or slow request must not leave the
			// menu saying "reconnecting". HitchQuill Native is built in, so until the
			// daemon answers, show the one we know (the last selected, else
			// Native), and ask again a few times.
			const known = this.activeHarnessId ?? "native";
			this.post({
				type: "harness",
				label: known === "native" ? "HitchQuill native" : known,
				options: [
					{
						id: known,
						name: known === "native" ? "HitchQuill native" : known,
						selected: true,
					},
				],
			});
			const delays = [2_000, 5_000, 15_000, 30_000, 60_000];
			const delay = delays[this.harnessRetryCount];
			if (delay !== undefined && !this.harnessRetryTimer) {
				this.harnessRetryCount += 1;
				this.harnessRetryTimer = setTimeout(() => {
					this.harnessRetryTimer = undefined;
					if (this.webviewReady) void this.postHarness();
				}, delay);
			}
			return;
		}
		try {
			const provider = await withLoadingDeadline(
				this.capabilitiesForSelectedModel(),
				8_000,
				"Model capabilities",
			);
			this.post({
				type: "providerCapabilities",
				health: provider.health,
				imageInput: provider.capabilities.imageInput,
				tools: provider.capabilities.tools,
				reasoningEffort: provider.capabilities.reasoningEffort,
				issues: provider.issues,
			});
		} catch {
			// Model-capability discovery is independent of the harness. A
			// provider timeout must never overwrite a successfully resolved label.
		}
	}

	/** Switch this chat's harness from the model menu's list. */
	private async selectHarness(harnessId: string): Promise<void> {
		try {
			await this.daemon.selectHarness({
				scope: "chat",
				scopeId: this.sessionId,
				harnessId,
			});
		} catch (error) {
			void vscode.window.showErrorMessage(
				`Couldn't switch harness: ${errorText(error)}.`,
			);
		}
		await this.postHarness();
	}

	/** Whether this chat's effort is the one saved with the default model. A
	 * model with no effort has nothing to differ in. With none saved, "none" is
	 * what a new chat starts with. */
	private effortIsDefault(model: string): boolean {
		if (!this.reasoningEffortModels.has(model)) return true;
		return (this.draft.effort ?? "none") === (userDefaultEffort() || "none");
	}

	private postModel(): void {
		const configured = this.draft.autoModel ? "" : defaultNewChatModel();
		const label = this.draft.model || configured;
		if (!this.draft.model && configured) {
			this.draft.model = configured;
			void this.persistDraft();
		}
		this.post({
			type: "model",
			isDefault:
				!!label &&
				label === userDefaultChatModel() &&
				this.effortIsDefault(label),
			canSetDefault: !!label && !this.draft.autoModel,
			label:
				label ||
				(this.draft.autoModel || autoModelSelectionEnabled()
					? "Auto"
					: "Select model"),
		});
	}

	private postUnattended(): void {
		this.post({
			type: "unattended",
			enabled: vscode.workspace
				.getConfiguration("hitchquill.unattended")
				.get<boolean>("enabled", false),
		});
	}

	/** What the effort control should show for a model: supported (with its
	 * levels), unsupported, still being checked, or the check failed. Never
	 * "absent": the control stays in the menu and greys out instead. */
	private effortInfoFor(model: string): {
		effortState: "supported" | "unsupported" | "checking" | "failed";
		effortLevels?: ReasoningEffort[];
	} {
		if (this.reasoningEffortModels.has(model))
			return {
				effortState: "supported",
				effortLevels: this.reasoningEffortLevels.get(model) ?? [
					"none",
					"low",
					"medium",
					"high",
				],
			};
		if (this.effortChecked.has(model)) return { effortState: "unsupported" };
		if (this.effortCheckFailed.has(model)) return { effortState: "failed" };
		return { effortState: "checking" };
	}

	private postEffort(): void {
		const model = this.draft.model || "";
		// Auto picks a model per turn, so there is no single effort to set.
		const info: ReturnType<ChatView["effortInfoFor"]> = model
			? this.effortInfoFor(model)
			: { effortState: "unsupported" };
		const levels = info.effortLevels ?? [];
		// A chat that has chosen no effort yet, on the default model, starts with
		// the effort saved with it.
		if (
			info.effortState === "supported" &&
			this.draft.effort === undefined &&
			model === userDefaultChatModel() &&
			levels.includes(userDefaultEffort() as ReasoningEffort)
		) {
			this.draft.effort = userDefaultEffort() as ReasoningEffort;
			void this.persistDraft();
		}
		if (
			info.effortState === "supported" &&
			!levels.includes(this.draft.effort ?? "none")
		) {
			this.draft.effort = levels.includes("none") ? "none" : levels[0];
			void this.persistDraft();
		}
		this.post({
			type: "effort",
			state: info.effortState,
			auto: !model,
			// Kept for older scripts that only read `supported`.
			supported: info.effortState === "supported",
			value: this.draft.effort ?? "none",
			levels,
		});
	}

	/** Folds a model list into what is known about effort support. Only adds
	 * what the list says, so a failed or partial check never makes a model
	 * that was known to support effort look unsupported. `settled` is the
	 * model the list was enriched for (its answer is final). */
	private rememberEffortSupport(
		models: Array<{
			id: string;
			supportsReasoningEffort?: boolean;
			reasoningEffortLevels?: ReasoningEffort[];
		}>,
		settled?: string,
	): void {
		for (const item of models) {
			if (item.supportsReasoningEffort) {
				this.reasoningEffortModels.add(item.id);
				this.effortChecked.add(item.id);
				this.effortCheckFailed.delete(item.id);
				if (item.reasoningEffortLevels?.length)
					this.reasoningEffortLevels.set(item.id, item.reasoningEffortLevels);
			}
		}
		if (settled && models.some((item) => item.id === settled)) {
			this.effortChecked.add(settled);
			this.effortCheckFailed.delete(settled);
			if (
				!models.find((item) => item.id === settled)?.supportsReasoningEffort
			) {
				this.reasoningEffortModels.delete(settled);
				this.reasoningEffortLevels.delete(settled);
			}
		}
	}

	/** How long an allowed app or tab stays allowed, for the approval's choice. */
	private postGrantMinutes(): void {
		const value = Number(
			vscode.workspace
				.getConfiguration("hitchquill.computerUse")
				.get("grantMinutes", 30),
		);
		this.post({
			type: "grantMinutes",
			minutes: Number.isFinite(value)
				? Math.min(480, Math.max(5, Math.round(value)))
				: 30,
		});
	}

	/** How much of the model's thinking to show (hitchquill.chat.thinking). */
	private postThinkingDisplay(): void {
		const value = vscode.workspace
			.getConfiguration("hitchquill.chat")
			.get<string>("thinking", "folded");
		this.post({
			type: "thinkingDisplay",
			value: ["hidden", "folded", "live", "open"].includes(value)
				? value
				: "folded",
		});
	}

	/** The chat's own prompt-cache lifetime ("auto" when HitchQuill picks). */
	private postCacheTtl(): void {
		this.post({
			type: "cacheTtlChanged",
			value: this.draft.cacheTtl ?? "auto",
		});
	}

	/** The chat's own spend limit (null follows the default) and that default. */
	private postChatBudget(): void {
		this.post({
			type: "chatBudgetChanged",
			value: this.draft.chatBudgetUsd ?? null,
			defaultUsd: Number(
				vscode.workspace
					.getConfiguration("hitchquill.cost")
					.get("chatBudgetUsd", 0),
			),
		});
	}

	private postPermissionMode(): void {
		this.post({
			type: "permissionModeChanged",
			mode: displayPermissionMode(this.draft.permissionMode),
		});
	}

	/** Refresh discovered model capabilities on startup and provider/model
	 * selection. Verified defaults and explicit endpoint overrides are applied
	 * by the daemon when Databricks omits capability metadata. */
	private async refreshReasoningEffortModels(): Promise<void> {
		const selected = this.chatModel();
		const target = selected && selected !== AUTO_MODEL_ID ? selected : "";
		const sequence = ++this.effortRefreshSequence;
		// The control already shows "Checking…" for a model not settled yet.
		this.postEffort();
		if (!this.daemon.running) {
			if (target && !this.effortChecked.has(target))
				this.effortCheckFailed.add(target);
			this.postEffort();
			return;
		}
		try {
			// A model nobody has asked about yet is probed with real (tiny)
			// requests, which can take a while the first time; the answer is
			// cached for a day, so give it room rather than guess "no".
			let resolved: string | undefined;
			const models = await withLoadingDeadline(
				target
					? this.capabilitiesForSelectedModel().then((result) => {
							// The daemon resolves a saved endpoint name the catalog has
							// since renamed (team_x -> databricks-x).
							resolved = result.selectedModel;
							return result.models;
						})
					: this.daemon.listModels(),
				45_000,
				"Model effort support",
			);
			this.rememberEffortSupport(models, resolved ?? (target || undefined));
			if (target && resolved && resolved !== target) {
				if (this.reasoningEffortModels.has(resolved)) {
					this.reasoningEffortModels.add(target);
					const levels = this.reasoningEffortLevels.get(resolved);
					if (levels) this.reasoningEffortLevels.set(target, levels);
				}
			}
			// The provider answered and the model isn't known to support
			// effort (or isn't listed at all): that is the final answer.
			if (target && !this.reasoningEffortModels.has(target)) {
				this.effortChecked.add(target);
				this.effortCheckFailed.delete(target);
			}
		} catch {
			// A timed-out capability request must not remain cached forever;
			// the next open or provider refresh should be able to retry it.
			ChatView.capabilityCaches
				.get(this.daemon)
				?.delete(this.draft.model || "auto");
			if (target && !this.effortChecked.has(target))
				this.effortCheckFailed.add(target);
		}
		// A newer selection owns the control now.
		if (sequence === this.effortRefreshSequence) this.postEffort();
	}

	/** Republish an artifact card's source file to the same URL. An older
	 * daemon without artifact/publish fails the request; say what to do. */
	private async publishArtifactUpdate(
		path: string,
		artifactId: string | undefined,
	): Promise<void> {
		try {
			const result = await this.daemon.publishArtifact({ path, artifactId });
			// Made for you lists this file as published too, however it was published.
			this.noteDeliverableEvent({ type: "artifact", ...result });
			markRecordedShared(this.deliverablePath(result.path), result.url);
			this.post({
				type: "artifactPublishResult",
				artifactId,
				ok: true,
				artifact: { ...result, sessionId: this.sessionId },
			});
		} catch (error) {
			this.post({
				type: "artifactPublishResult",
				artifactId,
				ok: false,
				error: `Couldn't publish the update: ${error instanceof Error ? error.message : String(error)}. Check your connection, or ask the agent to publish it again.`,
			});
		}
	}

	/** Rename from outside the webview (e.g. the Rename Chat command) and keep
	 * the tab title and the in-webview header in step. */
	setTitle(title: string): void {
		const value = title.trim();
		if (!value) return;
		this.draft.title = value;
		if (this.loadedSession) this.loadedSession.title = value;
		this.postMetadata();
	}

	/**
	 * "/taste-skill make this page less generic" typed out and sent without
	 * picking the menu entry still means the skill: attach it and send the
	 * rest. Anything that isn't a ready skill's id is left exactly as typed.
	 */
	private async attachTypedSkill(text: string): Promise<string> {
		const match = /^\/([A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(text);
		if (!match?.[1]) return text;
		const id = match[1];
		try {
			const { skills } = await this.daemon.listSkills();
			const known = skills.find(
				(skill) => skill.id === id && skill.enabled && skill.trusted,
			);
			if (!known) return text;
			const skill = await this.daemon.readSkill(id);
			const result = this.context.attachSkill(skill);
			if (result.added) this.contextChanged(`Skill "${skill.name}" attached`);
			const rest = (match[2] ?? "").trim();
			return rest || `Apply the "${skill.name}" skill.`;
		} catch {
			return text;
		}
	}

	/** Re-send header metadata, e.g. after the chat was filed into a folder. */
	refreshMetadata(): void {
		this.postMetadata();
	}

	private chatFolderName(): string | undefined {
		const root = chatFolderRoot(
			isBusiness(),
			this.draft.workspaceRoot ??
				vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
		);
		if (!root) return undefined;
		try {
			const layout = readChatFolders(root);
			const folderId =
				layout.membership[this.sessionId] ?? layout.membership[this.draft.id];
			return folderId
				? layout.folders.find((folder) => folder.id === folderId)?.name
				: undefined;
		} catch {
			return undefined;
		}
	}

	private postMetadata(): void {
		// The tab and the header read the same title. The default placeholder is
		// left to the tab owner, which disambiguates untitled tabs by id.
		this.applyPanelTitle();
		this.post({
			type: "metadata",
			sessionId: this.sessionId,
			draftId: this.draft.id,
			bound: this.isBound,
			title: this.title,
			folder: this.chatFolderName(),
			model:
				this.draft.model ||
				this.loadedSession?.activeModel ||
				configuredChatModel() ||
				(autoModelSelectionEnabled() ? "Auto" : ""),
			profile: this.draft.profile,
			mode: this.loadedSession?.activeMode || this.draft.mode,
			parentSessionId: this.loadedSession?.parentSessionId,
			rootSessionId: this.loadedSession?.rootSessionId,
			sideChat: this.loadedSession?.sideChat,
		});
	}

	private resetGitWatchers(): void {
		this.gitWatcher?.dispose();
		this.gitWatcher = undefined;
		this.gitFileWatcher?.dispose();
		this.gitFileWatcher = undefined;
	}

	private workLocationSettings(): {
		worktreeDefault: "new" | "shared";
		branchPrefix: string;
	} {
		const config = vscode.workspace.getConfiguration("hitchquill.chat");
		return {
			worktreeDefault:
				config.get<string>("worktreeDefault") === "shared" ? "shared" : "new",
			branchPrefix: config.get<string>("branchPrefix") ?? "hitchquill/",
		};
	}

	private promptLocationOptionsForSend(): PromptWorkLocation {
		const stored = this.workLocationDraft.workLocation;
		return promptLocationOptions(
			this.workLocationDraft.workLocationChoice,
			this.workLocationSettings(),
			Boolean(stored),
		);
	}

	/** Remember the daemon-assigned location as this chat's work location. */
	private storeWorkLocation(location: WorkLocation): void {
		this.workLocationDraft.workLocation = location;
		this.draft.activeWorktreeRoot = location.path;
	}

	/** Live `work_location_changed` from the daemon (creation, auto-name, rename). */
	private onWorkLocationEvent(
		sessionId: string,
		location: WorkLocation | null,
	): void {
		if (sessionId !== this.sessionId) return;
		if (location) this.storeWorkLocation(location);
		else {
			this.workLocationDraft.workLocation = undefined;
			this.draft.activeWorktreeRoot = undefined;
		}
		this.resetGitWatchers();
		void this.persistDraft();
		this.postWorkspaceInfo();
	}

	/** Resolve (and cache) the Git top level for this chat's repository. */
	private async detectGit(): Promise<string | undefined> {
		if (this.gitTopLevel) return this.gitTopLevel;
		const root =
			this.draft.workspaceRoot ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!root) return undefined;
		try {
			const { stdout } = await gitReadOnly(
				["-C", root, "rev-parse", "--show-toplevel"],
				{ timeout: 3_000 },
			);
			this.gitTopLevel = stdout.trim() || undefined;
		} catch {
			// Not a Git repository (or git is unavailable): not cached, so a later
			// `git init` is picked up.
			this.gitTopLevel = undefined;
		}
		return this.gitTopLevel;
	}

	/** Tell the webview what the footer chip should say. */
	private postWorkLocationChip(): void {
		void this.detectGit().then((top) => {
			const stored = this.workLocationDraft.workLocation;
			const state = chipState({
				isGit: Boolean(top),
				location: stored,
				choice: this.workLocationDraft.workLocationChoice,
				worktreeDefault: this.workLocationSettings().worktreeDefault,
			});
			this.post({
				type: "workLocationChip",
				...state,
				hasLocation: Boolean(stored),
			});
		});
	}

	private async postWorkLocationPicker(): Promise<void> {
		const top = await this.detectGit();
		const stored = this.workLocationDraft.workLocation;
		let worktrees: ReturnType<typeof buildWorktreeOptions> = [];
		if (top) {
			try {
				const { stdout } = await gitReadOnly(
					["-C", top, "worktree", "list", "--porcelain"],
					{ timeout: 5_000 },
				);
				const [locations, summaries] = await Promise.all([
					this.daemon
						.listWorkLocations()
						.then((result) => result.locations)
						.catch(() => []),
					this.daemon.listSessionSummaries({ limit: 500 }).catch(() => []),
				]);
				const chats = new Map(
					summaries.map((summary) => [summary.id, summary.title]),
				);
				worktrees = buildWorktreeOptions(
					parseWorktreeList(stdout),
					locations,
					this.sessionId,
					stored?.path,
					homedir(),
					{ chats },
				);
			} catch {
				// An unreadable worktree list leaves the existing-worktree radio empty.
			}
		}
		this.post({
			type: "workLocationPicker",
			isGit: Boolean(top),
			checkoutPath: top ? shortenPath(top, homedir()) : undefined,
			choice:
				this.workLocationDraft.workLocationChoice ??
				({
					mode: this.workLocationSettings().worktreeDefault,
				} as WorkLocationChoice),
			location: stored
				? {
						mode: stored.mode,
						path: stored.path,
						displayPath: shortenPath(stored.path, homedir()),
						branch: stored.branch,
						nameSource: stored.nameSource,
						stats: await worktreeStats(stored.path, stored.baseRef),
					}
				: undefined,
			worktrees,
		});
	}

	private async chooseWorkLocation(raw: unknown): Promise<void> {
		// Once the daemon has assigned a location the pre-send choice is moot.
		if (this.workLocationDraft.workLocation || this.running) return;
		const choice = normalizeWorkLocationChoice(raw);
		if (!choice) return;
		this.workLocationDraft.workLocationChoice = choice;
		await this.persistDraft();
		this.postWorkLocationChip();
	}

	private async renameWorkLocation(name: string | undefined): Promise<void> {
		const stored = this.workLocationDraft.workLocation;
		if (!stored) return;
		if (this.running || this.workLocationBusy) {
			this.post({
				type: "banner",
				kind: "warning",
				text: "Wait for the current run to finish before renaming the worktree.",
			});
			return;
		}
		const slug = sanitizeWorktreeName(name ?? "");
		if (!slug) {
			this.post({
				type: "banner",
				kind: "error",
				text: "Enter a worktree name using letters, numbers and dashes.",
			});
			return;
		}
		this.workLocationBusy = true;
		try {
			const result = await this.daemon.renameWorkLocation(this.sessionId, slug);
			if (result.workLocation) this.applyLocationResult(result.workLocation);
		} catch (error) {
			this.post({
				type: "banner",
				kind: "error",
				text: `Couldn't rename the worktree: ${errorText(error)}`,
			});
		} finally {
			this.workLocationBusy = false;
			await this.postWorkLocationPicker();
		}
	}

	private applyLocationResult(location: WorkLocation): void {
		this.storeWorkLocation(location);
		this.resetGitWatchers();
		void this.persistDraft();
		this.postWorkspaceInfo();
	}

	/** Move this chat to an existing worktree. Only when idle. */
	private async switchWorkLocation(raw: unknown): Promise<void> {
		const choice = normalizeWorkLocationChoice(raw);
		if (choice?.mode !== "existing" || !choice.existingPath) return;
		const stored = this.workLocationDraft.workLocation;
		if (!stored) {
			// No session location yet: the pick rides along with the first prompt.
			await this.chooseWorkLocation(choice);
			return;
		}
		if (this.running || this.workLocationBusy) {
			this.post({
				type: "banner",
				kind: "warning",
				text: "Wait for the current run to finish before switching worktrees.",
			});
			return;
		}
		const top = await this.detectGit();
		if (!top) return;
		this.workLocationBusy = true;
		try {
			const { stdout } = await gitReadOnly(
				["-C", top, "worktree", "list", "--porcelain"],
				{ timeout: 5_000 },
			);
			const entry = parseWorktreeList(stdout).find(
				(item) => item.path === choice.existingPath && item.branch,
			);
			if (!entry?.branch || !entry.head)
				throw new Error("That worktree is no longer available.");
			const target: WorkLocation = {
				mode: "existing",
				path: entry.path,
				branch: entry.branch,
				baseRef: entry.branch,
				baseCommit: entry.head,
				nameSource: "user",
			};
			let result: Awaited<ReturnType<DaemonClient["setWorkLocation"]>>;
			try {
				result = await this.daemon.setWorkLocation(this.sessionId, target);
			} catch (error) {
				if (!isWorktreeInUseError(errorText(error))) throw error;
				// Another chat is attached. Sharing it is the user's call, never silent.
				const answer = await showModalWarning(
					`${entry.branch} is in use by another chat. Working in it from two chats at once can overwrite each other's changes. Switch anyway?`,
					{ modal: true },
					"Switch Anyway",
				);
				if (answer !== "Switch Anyway") return;
				result = await this.daemon.setWorkLocation(
					this.sessionId,
					target,
					true,
				);
			}
			this.applyLocationResult(result.workLocation ?? target);
		} catch (error) {
			this.post({
				type: "banner",
				kind: "error",
				text: `Couldn't switch worktrees: ${errorText(error)}`,
			});
		} finally {
			this.workLocationBusy = false;
			await this.postWorkLocationPicker();
		}
	}

	private async trackToolWorkspace(
		request: Extract<AgentEvent, { type: "tool_request" }>["request"],
	): Promise<void> {
		const workspaceRoot =
			this.draft.workspaceRoot ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!workspaceRoot) return;
		// A chat with a stored work location is authoritative: tool activity must
		// not drift the chip to whichever directory a command last touched.
		if (this.workLocationDraft.workLocation) return;
		let path: string | undefined;
		let strong = false;
		let directory = false;
		switch (request.tool) {
			case "run":
				path = request.cwd;
				strong = true;
				directory = true;
				break;
			case "writeFile":
			case "applyPatch":
			case "searchReplace":
				path = request.path;
				strong = true;
				break;
			case "editBatch":
				path = request.edits[0]?.path;
				strong = true;
				break;
			case "readFile":
				path = request.path;
				break;
			case "listDir":
				path = request.path;
				directory = true;
				break;
			case "grepSearch":
				path = request.path;
				directory = true;
				break;
			default:
				return;
		}
		if (!path) return;
		const toolDirectory = directory
			? resolve(workspaceRoot, path)
			: dirname(resolve(workspaceRoot, path));
		const active = this.draft.activeWorktreeRoot;
		const insideActive =
			active &&
			(toolDirectory === active ||
				(!relative(active, toolDirectory).startsWith("..") &&
					!isAbsolute(relative(active, toolDirectory))));
		if (insideActive) {
			void this.postActiveWorktreeInfo();
			return;
		}
		const version = ++this.worktreeProbeVersion;
		try {
			const gitIdentity = async (cwd: string) => {
				const { stdout } = await gitReadOnly(
					["-C", cwd, "rev-parse", "--show-toplevel", "--git-common-dir"],
					{ timeout: 3_000 },
				);
				const [root, common] = stdout.trim().split("\n");
				if (!root || !common) throw new Error("Missing Git worktree identity");
				return { root, common: resolve(cwd, common) };
			};
			this.baseGitIdentity ??= gitIdentity(workspaceRoot).catch((error) => {
				this.baseGitIdentity = undefined;
				throw error;
			});
			const [base, tool] = await Promise.all([
				this.baseGitIdentity,
				gitIdentity(toolDirectory),
			]);
			if (version !== this.worktreeProbeVersion) return;
			if (base.common !== tool.common) return;
			const next =
				resolve(tool.root) === resolve(base.root) ? undefined : tool.root;
			// A command may start in the chat's original workspace and then use
			// `cd` or `git -C` to work in the linked tree. Its starting cwd alone
			// must not move the footer back to the original branch.
			if (request.tool === "run" && !next) return;
			if (!strong && active && next !== active) return;
			if (this.draft.activeWorktreeRoot === next) return;
			this.draft.activeWorktreeRoot = next;
			await this.persistDraft();
			this.gitWatcher?.dispose();
			this.gitWatcher = undefined;
			this.gitFileWatcher?.dispose();
			this.gitFileWatcher = undefined;
			this.postWorkspaceInfo();
		} catch {
			// A path outside this repository's worktrees does not change the chip.
		}
	}

	/** The chat's stored work location (preferred) or the legacy tool-tracked root. */
	private get chatRoot(): string | undefined {
		return (
			this.workLocationDraft.workLocation?.path ?? this.draft.activeWorktreeRoot
		);
	}

	private get workLocationDraft(): WorkLocationDraft {
		return this.draft as WorkLocationDraft;
	}

	private async postActiveWorktreeInfo(): Promise<void> {
		const root = this.chatRoot;
		if (!root) return;
		const stored = this.workLocationDraft.workLocation;
		try {
			const { stdout } = await gitReadOnly(
				["-C", root, "rev-parse", "--abbrev-ref", "HEAD"],
				{ timeout: 3_000 },
			);
			if (this.chatRoot !== root) return;
			this.post({
				type: "workspaceInfo",
				branch: stdout.trim(),
				folder: basename(root),
				worktree: stored ? stored.mode !== "shared" : true,
			});
			this.scheduleWorkingTreeStats(root);
		} catch {
			// Retain the last valid branch label during a checkout or removal. A
			// stored location still has a known branch to show.
			if (stored && this.chatRoot === root)
				this.post({
					type: "workspaceInfo",
					branch: stored.branch,
					folder: basename(root),
					worktree: stored.mode !== "shared",
				});
		}
	}

	// Status strip: show the chat's active Git worktree when tool activity
	// identifies one; otherwise follow the editor's workspace Git repository.
	private postWorkspaceInfo(): void {
		const workspace = vscode.workspace.workspaceFolders?.[0];
		const root = this.chatRoot;
		this.post({
			type: "workspaceInfo",
			folder: root ? basename(root) : workspace?.name,
			worktree: this.workLocationDraft.workLocation
				? this.workLocationDraft.workLocation.mode !== "shared"
				: Boolean(root),
		});
		if (root) void this.postActiveWorktreeInfo();
		else void this.postBaseBranchInfo();
		void this.watchGitBranch();
		this.postWorkLocationChip();
		void this.postCityChip();
	}

	/**
	 * The composer's city chip: which project (city) this chat works in. A
	 * chat that has not started yet can go to another city, or to Personal
	 * for no project at all; it then starts over there with what was typed.
	 */
	private async postCityChip(): Promise<void> {
		const link = cityLink();
		if (!link || isBusiness() || !shellOn())
			return this.post({ type: "cityChip", hidden: true });
		try {
			const [current, choices] = await Promise.all([
				link.cityOf(this.daemon.workspaceRoot),
				link.choices(),
			]);
			if (!current) return this.post({ type: "cityChip", hidden: true });
			this.post({
				type: "cityChip",
				current,
				choices,
				canMove: !this.isBound && this.draft.history.length === 0,
			});
		} catch {
			this.post({ type: "cityChip", hidden: true });
		}
	}

	/** Starts this not-yet-started chat in another city instead. */
	private async moveToCity(key: unknown, text: unknown): Promise<void> {
		const link = cityLink();
		if (!link || typeof key !== "string" || this.isBound) return;
		if (this.draft.history.length) return;
		const typed = typeof text === "string" ? text.slice(0, 100_000) : "";
		const moved = await link.newChatIn(key, typed).catch(() => false);
		if (!moved) {
			this.post({ type: "banner", text: "Couldn't start the chat there." });
			return;
		}
		// Nothing was typed here any more: closing purges the empty draft.
		this.draft.composer = "";
		await this.persistDraft();
		this.post({ type: "restoreDraft", draftId: this.draft.id, text: "" });
		this.panel?.dispose();
	}

	private async postBaseBranchInfo(): Promise<void> {
		const root =
			this.draft.workspaceRoot ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!root) return;
		try {
			const { stdout } = await gitReadOnly(
				["-C", root, "rev-parse", "--abbrev-ref", "HEAD"],
				{ timeout: 3_000 },
			);
			if (!this.draft.activeWorktreeRoot)
				this.post({
					type: "workspaceInfo",
					branch: stdout.trim(),
					worktree: false,
				});
		} catch {
			// The built-in Git watcher can still populate the label if available.
		}
	}

	/** Called from several places (ready, worktree switches); only one start runs,
	 * and a later call waits for it instead of creating a second pair of watchers
	 * whose first pair nothing would ever dispose. */
	private watchingGit: Promise<void> | undefined;

	private watchGitBranch(): Promise<void> {
		if (this.gitWatcher) return Promise.resolve();
		this.watchingGit ??= this.startGitWatchers().finally(() => {
			this.watchingGit = undefined;
		});
		return this.watchingGit;
	}

	private async startGitWatchers(): Promise<void> {
		try {
			const gitExtension = vscode.extensions.getExtension("vscode.git");
			if (!gitExtension) return;
			if (!gitExtension.isActive) await gitExtension.activate();
			const repo = this.workspaceGitRepository(
				gitExtension.exports?.getAPI?.(1)?.repositories ?? [],
			);
			if (!repo) return;
			await this.ensureHitchQuillGitExclude(repo.rootUri.fsPath);
			// The chat may have been closed while Git was being asked.
			if (this.disposed || this.gitWatcher) return;
			const postBranch = () => {
				if (this.draft.activeWorktreeRoot) {
					void this.postActiveWorktreeInfo();
				} else {
					this.post({ type: "workspaceInfo", branch: repo.state.HEAD?.name });
					this.scheduleWorkingTreeStats(repo.rootUri.fsPath);
				}
			};
			postBranch();
			this.gitWatcher = repo.state.onDidChange(postBranch);
			// The Git extension can batch or delay repository-state events while an
			// agent is rapidly creating files. Watch the working tree as well so the
			// compact +/- indicator tracks edits as they happen, including new files.
			this.gitFileWatcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(repo.rootUri, "**/*"),
			);
			// HitchQuill's own state (.hitchquill: audit log, session store, checkpoints)
			// changes every few seconds while the app runs and is not part of the
			// working tree. Reacting to it re-ran git over the whole repository
			// again and again, which in turn kept Code's Git extension refreshing.
			const refreshStats = (uri: vscode.Uri) => {
				if (isHitchQuillStatePath(uri.fsPath)) return;
				this.scheduleWorkingTreeStats(repo.rootUri.fsPath);
			};
			this.gitFileWatcher.onDidCreate(refreshStats);
			this.gitFileWatcher.onDidChange(refreshStats);
			this.gitFileWatcher.onDidDelete(refreshStats);
		} catch {
			// No git repo / git extension unavailable — the status strip just
			// shows the workspace folder name without a branch.
		}
	}

	/** Keep HitchQuill's private runtime state out of Source Control without
	 * changing a repository's committed .gitignore. info/exclude is local to
	 * the checkout, which is the same convention Git uses for editor-specific
	 * files a developer never intends to commit. */
	private async ensureHitchQuillGitExclude(repoRoot: string): Promise<void> {
		try {
			const { stdout } = await gitReadOnly(
				["rev-parse", "--git-path", "info/exclude"],
				{ cwd: repoRoot },
			);
			const rawPath = stdout.trim();
			if (!rawPath) return;
			const excludePath = resolve(repoRoot, rawPath);
			const existing = await readFile(excludePath, "utf8").catch(() => "");
			if (/^\.hitchquill\/$/m.test(existing)) return;
			const separator =
				existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
			await appendFile(
				excludePath,
				`${separator}# HitchQuill local agent state\n.hitchquill/\n`,
				"utf8",
			);
		} catch {
			// Best-effort. Explicit pathspec exclusions below still keep HitchQuill's
			// own counters and review view clean on read-only repositories.
		}
	}

	private scheduleWorkingTreeStats(repoRoot: string): void {
		if (this.gitStatsTimer) clearTimeout(this.gitStatsTimer);
		this.gitStatsTimer = setTimeout(() => {
			this.gitStatsTimer = undefined;
			void this.postWorkingTreeStats(repoRoot);
		}, 150);
	}

	/** The files this branch changed against the default branch, for the Changes
	 * tab when the chat recorded no edits itself. Empty on the default branch. */
	private async refreshBranchFiles(repoRoot: string): Promise<void> {
		const request = ++this.branchFilesRequest;
		const exclude = [":(exclude).hitchquill", ":(exclude).hitchquill/**"];
		const read = async (...args: string[]) =>
			(await gitReadOnly(args, { cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 }))
				.stdout;
		let files: ReviewChangedFile[] = [];
		try {
			const base = (
				await read("symbolic-ref", "--short", "refs/remotes/origin/HEAD")
			).trim();
			const branch = (await read("rev-parse", "--abbrev-ref", "HEAD")).trim();
			if (base && branch && branch !== "HEAD" && `origin/${branch}` !== base) {
				const mergeBase = (await read("merge-base", base, "HEAD")).trim();
				if (mergeBase) {
					const range = [mergeBase, "HEAD", "--", ".", ...exclude];
					const [numstat, nameStatus] = await Promise.all([
						read("diff-tree", "-r", "--numstat", "-M", "-z", ...range),
						read("diff-tree", "-r", "--name-status", "-M", "-z", ...range),
					]);
					const statuses = new Map<string, ReviewChangedFile["status"]>();
					const codes = nameStatus.split("\0");
					for (let index = 0; index < codes.length; index++) {
						const code = codes[index]?.[0];
						if (!code) continue;
						const renamed = code === "R" || code === "C";
						const path = codes[index + (renamed ? 2 : 1)];
						index += renamed ? 2 : 1;
						if (path)
							statuses.set(
								path,
								code === "A" ? "A" : code === "D" ? "D" : renamed ? "R" : "M",
							);
					}
					const fields = numstat.split("\0");
					for (let index = 0; index < fields.length; index++) {
						const field = fields[index];
						if (!field.trim()) continue;
						const [additions, deletions, inlinePath] = field.split("\t", 3);
						let path = inlinePath;
						if (path === "") {
							index += 2;
							path = fields[index];
						}
						if (!path || isAgentScratchPath(path)) continue;
						files.push({
							path,
							added: /^\d+$/.test(additions ?? "") ? Number(additions) : 0,
							deleted: /^\d+$/.test(deletions ?? "") ? Number(deletions) : 0,
							status: statuses.get(path) ?? "M",
						});
					}
				}
			}
		} catch {
			// No origin/HEAD, or git is busy: show no fallback rather than a wrong one.
			files = [];
		}
		if (request !== this.branchFilesRequest) return;
		const same = JSON.stringify(files) === JSON.stringify(this.branchFiles);
		this.branchFiles = files;
		if (!same) this.fireReviewChange();
	}

	private async postWorkingTreeStats(repoRoot: string): Promise<void> {
		const request = ++this.gitStatsRequest;
		try {
			const [
				{ stdout: tracked },
				{ stdout: untracked },
				{ stdout: nameStatus },
			] = await Promise.all([
				gitReadOnly(
					[
						"diff-index",
						"--numstat",
						"-M",
						"HEAD",
						"-z",
						"--",
						".",
						":(exclude).hitchquill",
						":(exclude).hitchquill/**",
					],
					{
						cwd: repoRoot,
						maxBuffer: 8 * 1024 * 1024,
					},
				),
				gitReadOnly(
					[
						"ls-files",
						"--others",
						"--exclude-standard",
						"-z",
						"--",
						".",
						":(exclude).hitchquill",
						":(exclude).hitchquill/**",
					],
					{ cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 },
				),
				// Per-file status for the review panel (M/A/D/R).
				gitReadOnly(
					[
						"diff-index",
						"--name-status",
						"-M",
						"-z",
						"HEAD",
						"--",
						".",
						":(exclude).hitchquill",
						":(exclude).hitchquill/**",
					],
					{ cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 },
				).catch(() => ({ stdout: "" })),
			]);
			let added = 0;
			let deleted = 0;
			let trackedFiles = 0;
			const files: ReviewChangedFile[] = [];
			// -z numstat: "a\td\tpath\0", or for a rename "a\td\t\0old\0new\0".
			const fields = tracked.split("\0");
			for (let index = 0; index < fields.length; index++) {
				const field = fields[index];
				if (!field.trim()) continue;
				const [additions, deletions, inlinePath] = field.split("\t", 3);
				let path = inlinePath;
				if (path === "") {
					index += 2;
					path = fields[index];
				}
				trackedFiles += 1;
				const fileAdded = /^\d+$/.test(additions ?? "") ? Number(additions) : 0;
				const fileDeleted = /^\d+$/.test(deletions ?? "")
					? Number(deletions)
					: 0;
				added += fileAdded;
				deleted += fileDeleted;
				if (path) files.push({ path, added: fileAdded, deleted: fileDeleted });
			}
			const statuses = new Map<string, ReviewChangedFile["status"]>();
			const statusFields = nameStatus.split("\0");
			for (let index = 0; index < statusFields.length; index++) {
				const code = statusFields[index]?.[0];
				if (!code) continue;
				const renamed = code === "R" || code === "C";
				const path = statusFields[index + (renamed ? 2 : 1)];
				index += renamed ? 2 : 1;
				if (path)
					statuses.set(
						path,
						code === "A" ? "A" : code === "D" ? "D" : renamed ? "R" : "M",
					);
			}
			for (const file of files) file.status = statuses.get(file.path) ?? "M";
			// Untracked artifact folders can contain hundreds of thousands of
			// lines. Treating every one as an addition makes this compact Git
			// indicator meaningless. Keep +/- aligned with Git's actual diff and
			// disclose new files separately.
			const untrackedFiles = untracked.split("\0").filter(Boolean).length;
			// A burst of file-system and Git-state events can leave several reads in
			// flight. Never let an older, slower snapshot replace the newest count.
			if (request === this.gitStatsRequest) {
				for (const path of untracked.split("\0").filter(Boolean))
					files.push({ path, added: 0, deleted: 0, status: "A" });
				this.workingTreeFiles = files;
				this.workingTreeTotals = { added, deleted };
				this.post({
					type: "uncommittedPaths",
					paths: files.map((file) => file.path),
				});
				void this.refreshShipState(repoRoot);
				void this.refreshBranchFiles(repoRoot);
				this.post({
					type: "changeStats",
					added,
					deleted,
					untrackedFiles,
					files: trackedFiles + untrackedFiles,
				});
			}
		} catch {
			// A repository refresh, checkout, or index lock can make Git fail for a
			// moment. Keep the last valid value instead of falsely reporting +0 -0;
			// the next Git/file-system event will refresh it.
		}
	}

	/** Select the repository belonging to this chat's workspace. The editor's
	 * repository list is global to the window and its first entry is not
	 * necessarily the current workspace (especially with worktrees and
	 * multi-root windows). Prefer the deepest matching repository root. */
	private workspaceGitRepository(
		repositories: readonly GitRepositoryLike[],
	): GitRepositoryLike | undefined {
		const workspaceRoot =
			this.draft.activeWorktreeRoot ??
			this.draft.workspaceRoot ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!workspaceRoot) return repositories[0];
		const target = resolve(workspaceRoot);
		return (
			repositories
				.filter((repository) => {
					const root = resolve(repository.rootUri.fsPath);
					const path = relative(root, target);
					return (
						path === "" || (!path.startsWith("..") && !path.startsWith("/"))
					);
				})
				.sort(
					(a, b) =>
						resolve(b.rootUri.fsPath).length - resolve(a.rootUri.fsPath).length,
				)[0] ?? (this.draft.activeWorktreeRoot ? undefined : repositories[0])
		);
	}

	// Opens the same built-in multi-file diff editor the Source Control
	// view's own "Open Changes" context-menu item uses
	// (scmMultiDiffSourceResolver.ts's `_workbench.openScmMultiDiffEditor`,
	// `f1: false` so it's not in the command palette but is still callable
	// like this), scoped to the repo's `workingTree` resource group -- the
	// working tree's uncommitted changes, not this chat's own edits. Several
	// chats (this window, sub-agents, other windows) can all be working in
	// the same checkout, so scoping to just this session's edits would hide
	// a sibling's; the whole working tree is the meaningful unit here.
	// `repo.rootUri` (not `workspaceFolders[0].uri`) matches whatever root
	// the git extension actually registered its SCM provider under, which
	// is what the resolver looks resources up by -- they usually coincide,
	// but only `rootUri` is guaranteed to.
	private async openWorkingTreeChanges(): Promise<void> {
		try {
			const gitExtension = vscode.extensions.getExtension("vscode.git");
			if (!gitExtension) {
				void vscode.window.showWarningMessage(
					"The built-in Git extension isn't available, so there's no working tree to show changes for.",
				);
				return;
			}
			if (!gitExtension.isActive) await gitExtension.activate();
			const repo = this.workspaceGitRepository(
				gitExtension.exports?.getAPI?.(1)?.repositories ?? [],
			);
			if (!repo) {
				void vscode.window.showWarningMessage(
					"No git repository detected in this workspace.",
				);
				return;
			}
			await vscode.commands.executeCommand(
				"_workbench.openScmMultiDiffEditor",
				{
					title: "Changes",
					repositoryUri: repo.rootUri,
					resourceGroupId: "workingTree",
				},
			);
			// Start as a compact file overview. Paths retain their directory
			// hierarchy, and the user expands only the files they want to inspect.
			await vscode.commands.executeCommand("multiDiffEditor.collapseAll");
		} catch (error) {
			void vscode.window.showWarningMessage(
				`Couldn't open working tree changes: ${String(error)}`,
			);
		}
	}

	private async openFileChange(
		relativePath: string,
		line?: number,
	): Promise<void> {
		try {
			const target = resolveChatFileLinkPath(relativePath, [
				this.draft.activeWorktreeRoot,
				this.draft.workspaceRoot,
				vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
			]);
			if (!target) throw new Error("No workspace path is available");
			const uri = vscode.Uri.file(target);
			// Opening the document itself works even when Git has not registered a
			// nested chat worktree. A non-preview tab remains available for review.
			const editor = await vscode.window.showTextDocument(uri, {
				preview: false,
			});
			if (Number.isFinite(line) && line! > 0) {
				const position = new vscode.Position(
					Math.min(line! - 1, editor.document.lineCount - 1),
					0,
				);
				editor.selection = new vscode.Selection(position, position);
				editor.revealRange(
					new vscode.Range(position, position),
					vscode.TextEditorRevealType.InCenter,
				);
			}
		} catch (error) {
			void vscode.window.showWarningMessage(
				`Couldn't open this file's changes: ${String(error)}`,
			);
		}
	}

	// ---------------------------------------------------------------------
	// Review panel contract. The panel beside the chat reads
	// reviewSnapshot() and calls the actions below; each reuses the flow the
	// transcript's own buttons use.

	/** The review panel's view of this chat. */
	reviewSnapshot(): ReviewSnapshot {
		if (Date.now() - this.workersAt > 5_000) void this.refreshWorkers();
		const files = this.reviewChangedFiles(this.reviewScope);
		const totals =
			this.reviewScope === "working tree"
				? this.workingTreeTotals
				: files.reduce(
						(sum, file) => ({
							added: sum.added + file.added,
							deleted: sum.deleted + file.deleted,
						}),
						{ added: 0, deleted: 0 },
					);
		const state: ReviewSnapshot["state"] = this.waitingOnPerson
			? "waiting"
			: this.running
				? "running"
				: this.reviewOutcome;
		return {
			key: this.draft.id,
			sessionId: this.isBound ? this.sessionId : undefined,
			title: chatHeaderTitle(this.title),
			folder: this.reviewFolder,
			state,
			branch: this.reviewBranch,
			worktree: this.draft.activeWorktreeRoot,
			repoRoot: this.gitRoot(),
			changes: { scope: this.reviewScope, ...totals, files },
			unpushed: this.unpushedCommits || undefined,
			uncommitted: this.shipUncommitted,
			lastRunId: this.lastChangedRunId() ?? this.foregroundRunId,
			mergeRequest:
				this.reviewMergeRequest &&
				!this.isMergeRequestDismissed(this.reviewMergeRequest.url)
					? { ...this.reviewMergeRequest }
					: undefined,
			mergeRequests: this.chatMergeRequests.size
				? [...this.chatMergeRequests.values()].map((ref) => ({
						url: ref.url,
						iid: ref.iid,
						label: ref.label,
						host: ref.host,
						project: ref.project,
						state: ref.state,
						title: ref.title,
						ci: ref.ci,
					}))
				: undefined,
			jiraTickets: this.chatJiraTickets.size
				? [...this.chatJiraTickets.values()].map((ticket) => ({ ...ticket }))
				: undefined,
			model:
				this.draft.model ||
				this.loadedSession?.activeModel ||
				configuredChatModel() ||
				undefined,
			mode: this.loadedSession?.activeMode || this.draft.mode,
			permission: displayPermissionMode(this.draft.permissionMode),
			context: this.reviewContext ? { ...this.reviewContext } : undefined,
			workers: this.reviewWorkers.length ? this.reviewWorkers : undefined,
			processes: [...this.reviewProcesses.values()]
				.reverse()
				.slice(0, 50)
				.map((process) => ({ ...process })),
			// A file the chat made and then removed (a scratch script, a temp dump)
			// is not something to open: list only what is still there.
			files: [...this.reviewFiles]
				.filter(([path]) => existsSync(this.deliverablePath(path)))
				.map(([path, reason]) => ({ path, reason })),
			deliverables: this.madeForYou(),
			plan: this.pendingPlanText()
				? { text: this.pendingPlanText() as string }
				: undefined,
			servers: [...this.reviewServers.values()].reverse().slice(0, 8),
		};
	}

	/** The step the running turn is on, with the chat's estimate for it when
	 * this command has run before. Feeds the Chats row and grid tile. */
	liveStep():
		| { label: string; startedAt: string; estimateMs?: number }
		| undefined {
		return this.running ? this.currentLiveStep : undefined;
	}

	/** A tab of its own with this chat's changes, every file's diff on one
	 * page. The editor's source control diff only knows the workspace's
	 * repository, so for a chat in a worktree it showed nothing; it stays as
	 * the fallback. */
	async openChangesTab(focusPath?: string): Promise<void> {
		try {
			await vscode.commands.executeCommand(
				"hitchquill.openChangesTab",
				{
					key: this.draft.id,
					snapshot: () => this.reviewSnapshot(),
					onDidChange: this.onDidChangeReview,
					openFile: (path: string) => this.openFile(path),
					openDiff: (path: string) => this.openFileDiff(path),
					setScope: (scope: ReviewScope) => this.setReviewScope(scope),
				},
				focusPath,
			);
		} catch {
			await this.openWorkingTreeChanges();
		}
	}

	/** Which changes the panel lists: the latest turn's, the whole chat's,
	 * or everything uncommitted in the chat's repository. */
	setReviewScope(scope: ReviewScope): void {
		if (!REVIEW_SCOPES.includes(scope) || scope === this.reviewScope) return;
		this.reviewScope = scope;
		this.fireReviewChange(true);
	}

	/** Open the file's working-tree diff against HEAD. */
	async openFileDiff(path: string): Promise<void> {
		const target = this.resolveChatPath(path);
		if (target) {
			try {
				await vscode.commands.executeCommand(
					"git.openChange",
					vscode.Uri.file(target),
				);
				return;
			} catch {
				// Not in a repository the Git extension knows (a nested chat
				// worktree, for instance): open the file itself instead.
			}
		}
		await this.openFileChange(path);
	}

	/** Open the file in an editor. */
	async openFile(path: string): Promise<void> {
		await this.openFileChange(path);
	}

	/** Reads this chat's sub-agents and background processes from the daemon,
	 * and keeps reading every few seconds while any is still running. */
	private async refreshWorkers(): Promise<void> {
		if (this.workersBusy || this.disposed || !this.isBound) return;
		this.workersBusy = true;
		this.workersAt = Date.now();
		const sessionId = this.sessionId;
		try {
			const [runs, processes] = await Promise.all([
				this.daemon
					.listSubagents(undefined, { compact: true })
					.catch(() => [] as unknown[]),
				this.daemon.listChatProcesses(sessionId).catch(() => []),
			]);
			const workers: ReviewWorker[] = [];
			// A finished row stays long enough to see how it ended, then goes.
			const cutoff = Date.now() - WORKER_LINGER_MS;
			for (const run of (
				runs as Array<
					RestoredSubagentRun & {
						model?: string;
						updatedAt?: string;
					}
				>
			)
				.filter((item) => item.sessionId === sessionId)
				.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))
				.slice(0, 20)) {
				if (this.dismissedWorkers.has(run.id)) continue;
				const live = ["running", "queued", "waiting-approval"].includes(
					run.status,
				);
				const ended = Date.parse(run.updatedAt ?? run.createdAt ?? "");
				if (!live && Number.isFinite(ended) && ended < cutoff) continue;
				const started = Date.parse(run.createdAt ?? "");
				const minutes = Number.isFinite(started)
					? Math.max(1, Math.round((Date.now() - started) / 60_000))
					: undefined;
				const title = (
					run.title?.trim() || run.objective.trim().split("\n")[0]
				).slice(0, 90);
				workers.push({
					id: run.id,
					kind: "agent",
					title: title || "Sub-agent",
					meta: [run.model, minutes ? `${minutes}m` : undefined]
						.filter(Boolean)
						.join(" · "),
					status: live
						? run.status === "waiting-approval"
							? "waiting"
							: "running"
						: run.status === "completed"
							? "done"
							: run.status === "cancelled"
								? "cancelled"
								: "failed",
					steps: [run.error ?? run.result ?? run.objective]
						.filter(Boolean)
						.map((text) => String(text).slice(0, 240)),
				});
			}
			const runningIds = new Set<string>();
			for (const process of processes as Array<{
				processId: string;
				requestId: string;
				background?: boolean;
				command?: string;
				description?: string;
			}>) {
				if (!process.background) continue;
				runningIds.add(process.processId);
				if (this.dismissedWorkers.has(process.processId)) continue;
				// The process itself: its command line, with what it does under it.
				const label =
					process.command ||
					this.reviewProcesses.get(process.requestId)?.label ||
					"Process";
				const row: ReviewWorker = {
					id: process.processId,
					kind: "process",
					title: label.slice(0, 200),
					...(process.description ? { meta: process.description } : {}),
					status: "running",
					requestId: process.requestId,
				};
				this.endedProcesses.set(process.processId, {
					...row,
					status: "done",
				});
				workers.push(row);
			}
			// One that was running and is gone has ended: keep it, marked done,
			// until the person removes it.
			for (const [id, row] of this.endedProcesses) {
				if (runningIds.has(id)) continue;
				const endedAt = this.processEndedAt.get(id) ?? Date.now();
				this.processEndedAt.set(id, endedAt);
				if (Date.now() - endedAt > WORKER_LINGER_MS) {
					this.endedProcesses.delete(id);
					this.processEndedAt.delete(id);
				} else if (!this.dismissedWorkers.has(id)) workers.push(row);
			}
			if (JSON.stringify(workers) !== JSON.stringify(this.reviewWorkers)) {
				this.reviewWorkers = workers;
				this.fireReviewChange();
			}
		} finally {
			this.workersBusy = false;
			clearTimeout(this.workersTimer);
			if (!this.disposed && this.reviewWorkers.length > 0)
				this.workersTimer = setTimeout(() => void this.refreshWorkers(), 5_000);
		}
	}

	/** Stops one sub-agent or background process from the Changes tab. */
	async stopWorker(id: string): Promise<void> {
		const worker = this.reviewWorkers.find((item) => item.id === id);
		if (!worker) return;
		if (worker.kind === "agent")
			await this.daemon.cancelSubagent(id).catch(() => undefined);
		else await this.daemon.stopChatProcess(id).catch(() => undefined);
		this.workersAt = 0;
		void this.refreshWorkers();
	}

	async stopAllWorkers(kind?: "agent" | "process"): Promise<void> {
		for (const worker of this.reviewWorkers)
			if (
				(worker.status === "running" || worker.status === "waiting") &&
				(!kind || worker.kind === kind)
			)
				await this.stopWorker(worker.id);
	}

	/** Takes one finished row off the Background boxes. */
	dismissWorker(id: string): void {
		this.dismissedWorkers.add(id);
		this.endedProcesses.delete(id);
		this.reviewWorkers = this.reviewWorkers.filter((item) => item.id !== id);
		this.fireReviewChange(true);
	}

	/** Takes every finished row of a kind off the boxes. */
	dismissFinishedWorkers(kind?: "agent" | "process"): void {
		for (const worker of this.reviewWorkers)
			if (
				worker.status !== "running" &&
				worker.status !== "waiting" &&
				(!kind || worker.kind === kind)
			)
				this.dismissedWorkers.add(worker.id);
		for (const id of this.dismissedWorkers) this.endedProcesses.delete(id);
		this.reviewWorkers = this.reviewWorkers.filter(
			(item) => !this.dismissedWorkers.has(item.id),
		);
		this.fireReviewChange(true);
	}

	/** A message for a running sub-agent, read at its next step. */
	async messageWorker(id: string, text: string): Promise<void> {
		const worker = this.reviewWorkers.find((item) => item.id === id);
		if (worker?.kind !== "agent") return;
		await this.daemon.messageSubagent(id, text).catch(() => undefined);
	}

	/** A sub-agent's output tab, or a process's card in the transcript. */
	openWorker(id: string): void {
		const worker = this.reviewWorkers.find((item) => item.id === id);
		if (!worker) return;
		if (worker.kind === "process" && worker.requestId)
			this.openProcess(worker.requestId);
		else
			void vscode.commands.executeCommand(
				"hitchquill.viewTaskOutput",
				worker.id,
				worker.title,
			);
	}

	/** Show a command's card, with its output, in the transcript. */
	openProcess(id: string): void {
		this.focus();
		this.post({ type: "revealStep", requestId: id });
	}

	/** Retries or plays a job from the pipeline card, then reads the merge
	 * requests again so the card shows it starting. Only for a GitLab host this
	 * chat has a merge request on. */
	async runCiJob(action: {
		host: string;
		project: string;
		jobId: number;
		op: "retry" | "play";
	}): Promise<void> {
		const known = [...this.chatMergeRequests.values()].some(
			(ref) => ref.host === action.host,
		);
		if (!known) return;
		try {
			await runPipelineJob(
				action.host,
				action.project,
				action.jobId,
				action.op,
			);
		} catch (error) {
			void vscode.window.showErrorMessage(
				error instanceof Error ? error.message : String(error),
			);
		}
		for (const ref of this.chatMergeRequests.values()) ref.checkedAt = 0;
		void this.refreshMergeRequestStates();
	}

	/** A merge request's pipeline as a full tab drawn the way GitLab draws it
	 * (the card in the panel cannot leave the panel). It follows the pipeline
	 * while it is open, with Retry and Play on the jobs that can take them. */
	showPipeline(url: string): void {
		if (!this.chatMergeRequests.get(url)?.ci) return;
		openPipelinePanel(
			this.extensionUri,
			url,
			() => {
				const ref = this.chatMergeRequests.get(url);
				return ref
					? {
							label: ref.label,
							title: ref.title,
							host: ref.host,
							project: ref.project,
							url: ref.ci?.pipelineUrl ?? ref.url,
							ci: ref.ci,
						}
					: undefined;
			},
			(action) => this.runCiJob(action),
		);
	}

	/** Take a server off the Browser tab's list. Nothing is stopped; if a later
	 * command prints its address again it is listed again. */
	removeServer(url: string): void {
		if (this.reviewServers.delete(serverKey(url) ?? url))
			this.fireReviewChange();
	}

	/** Open the in-chat search box. */
	searchInChat(): void {
		this.focus();
		this.post({ type: "openSearch" });
	}

	/** Export the conversation as Markdown. */
	async exportChat(): Promise<void> {
		await this.export("markdown");
	}

	/** Save the text selected in the transcript as a memory rule. */
	remember(): void {
		this.post({ type: "rememberSelection" });
	}

	/** Show the chat navigator. */
	async openNavigator(): Promise<void> {
		await vscode.commands.executeCommand("hitchquill.focus");
	}

	/** Switch the chat repository's branch. */
	async switchBranch(): Promise<void> {
		await this.receive({ type: "gitCheckout" });
	}

	/** Open every uncommitted change in the chat's repository. */
	async openAllChanges(): Promise<void> {
		await this.openWorkingTreeChanges();
	}

	/** Open another folder, as the composer's folder chip used to. */
	async openFolder(): Promise<void> {
		await this.receive({ type: "openFolder" });
	}

	private resolveChatPath(path: string): string | undefined {
		return resolveChatFileLinkPath(path, [
			this.draft.activeWorktreeRoot,
			this.draft.workspaceRoot,
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
		]);
	}

	private lastChangedRunId(): string | undefined {
		return [...this.runChanges.keys()].at(-1);
	}

	private reviewChangedFiles(scope: ReviewScope): ReviewChangedFile[] {
		if (scope === "working tree")
			return this.workingTreeFiles.map((file) => ({ ...file }));
		const runIds =
			scope === "last turn"
				? [this.lastChangedRunId()].filter((id): id is string => Boolean(id))
				: [...this.runChanges.keys()];
		const byPath = new Map<string, ReviewChangedFile>();
		for (const runId of runIds)
			for (const file of this.runChanges.get(runId)?.files ?? []) {
				const current = byPath.get(file.path);
				if (current) {
					current.added += file.added;
					current.deleted += file.deleted;
					if (file.unified)
						current.unified = [current.unified, file.unified]
							.filter(Boolean)
							.join("\n");
				} else byPath.set(file.path, { ...file });
			}
		// No edits of its own recorded (a recovered chat, or work done through shell
		// commands): show what the branch holds instead of an empty tab.
		if (byPath.size === 0 && this.branchFiles.length)
			return this.branchFiles.map((file) => ({ ...file }));
		const status = new Map(
			this.workingTreeFiles.map((file) => [file.path, file.status]),
		);
		return [...byPath.values()].map((file) => ({
			...file,
			status: file.status ?? status.get(file.path),
		}));
	}

	/** Whole-turn undo shared by the transcript and the review panel. */
	private async restoreRunCheckpoints(
		checkpointIds: string[],
		runIds?: string[],
	): Promise<void> {
		const ids = [...new Set(checkpointIds)].filter(Boolean);
		const choice = await showModalWarning(
			`Undo this run's edits by restoring ${ids.length} checkpoint${ids.length === 1 ? "" : "s"}? Current versions of the affected files will be replaced.`,
			{ modal: true },
			"Undo Edits",
		);
		if (choice === "Undo Edits") {
			const paths = new Set<string>();
			for (const checkpointId of ids) {
				const checkpoint = await this.daemon.restoreCheckpoint(checkpointId);
				for (const path of checkpoint.paths) paths.add(path);
			}
			this.post({
				type: "banner",
				kind: "info",
				text: `Restored ${paths.size} file${paths.size === 1 ? "" : "s"} from this run.`,
			});
			this.post({
				type: "checkpointsRestored",
				paths: [...paths],
				undoneRunIds: runIds,
			});
			for (const runId of runIds ?? []) this.runChanges.delete(runId);
			this.fireReviewChange();
			const root = this.gitRoot();
			if (root) this.scheduleWorkingTreeStats(root);
		} else this.post({ type: "checkpointsRestored", cancelled: true });
	}

	private fireReviewChange(now = false): void {
		if (now) {
			if (this.reviewTimer) clearTimeout(this.reviewTimer);
			this.reviewTimer = undefined;
			this.reviewEmitter.fire();
			this.postArtifactStates();
			return;
		}
		if (this.reviewTimer) return;
		this.reviewTimer = setTimeout(() => {
			this.reviewTimer = undefined;
			this.reviewEmitter.fire();
			this.postArtifactStates();
		}, 120);
	}

	private lastArtifactStates = "";

	/** Tells the chat's artifact cards what Made for you says about each published
	 * file, so the card and the panel never disagree about "Publish update". */
	private postArtifactStates(): void {
		const items = this.madeForYou().flatMap((item) => {
			const url = item.shared ?? item.url;
			if (!url) return [];
			return [
				{
					url,
					...(item.path ? { path: item.path } : {}),
					changed: Boolean(item.changed),
					publishing: Boolean(item.publishing),
				},
			];
		});
		const signature = JSON.stringify(items);
		if (signature === this.lastArtifactStates) return;
		this.lastArtifactStates = signature;
		this.post({ type: "artifactStates", items });
	}

	private resetReview(): void {
		this.reviewServers.clear();
		if (this.serverTimer) clearInterval(this.serverTimer);
		this.serverTimer = undefined;
		this.runChanges.clear();
		this.reviewProcesses.clear();
		this.reviewFiles.clear();
		this.reviewDeliverables.clear();
		this.deliverablesRestored = false;
		this.reviewContext = undefined;
		this.reviewMergeRequest = undefined;
		this.reviewOutcome = "idle";
	}

	/** Record a tool call's file and command for the Files and Terminal tabs. */
	private reviewToolRequest(
		request: Record<string, unknown> | undefined,
		live: boolean,
	): void {
		if (!request || typeof request.id !== "string") return;
		const fields = (
			request.arguments && typeof request.arguments === "object"
				? request.arguments
				: request
		) as Record<string, unknown>;
		const text = (value: unknown) =>
			typeof value === "string" ? value : undefined;
		const touch = (path: unknown, reason: "read" | "edited" | "created") => {
			const value = text(path);
			if (!value) return;
			if (reason !== "read" && isAgentScratchPath(value)) return;
			const previous = this.reviewFiles.get(value);
			// A write outranks a read; the first write decides created/edited.
			if (previous && (previous !== "read" || reason === "read")) return;
			this.reviewFiles.delete(value);
			this.reviewFiles.set(value, reason);
			if (reason !== "read")
				this.noteDeliverableFile(
					value,
					reason === "created" ? "created" : "updated",
				);
		};
		switch (request.tool) {
			case "readFile":
				touch(fields.path, "read");
				break;
			case "writeFile":
			case "writeDocument":
				touch(fields.path, "created");
				break;
			case "fileOps":
				if (fields.action === "move") touch(fields.to, "created");
				break;
			case "applyPatch":
			case "searchReplace":
				touch(fields.path, "edited");
				break;
			case "editBatch":
				for (const edit of Array.isArray(fields.edits) ? fields.edits : [])
					touch((edit as { path?: unknown })?.path, "edited");
				break;
			case "run": {
				const args = Array.isArray(fields.args)
					? fields.args.filter((arg): arg is string => typeof arg === "string")
					: [];
				const label = [text(fields.command) ?? "", ...args].join(" ").trim();
				if (!label) break;
				if (live) this.commandsRanSince ??= Date.now() - 2000;
				if (live)
					for (const path of deliverablePathsInCommand(
						label,
						this.draft.activeWorktreeRoot ??
							this.chatFolderPath ??
							this.draft.workspaceRoot,
						homedir(),
					))
						this.commandNamedFiles.set(path, Date.now() - 2000);
				this.reviewProcesses.delete(request.id);
				this.reviewProcesses.set(request.id, {
					id: request.id,
					label,
					status: live ? "running" : "done",
				});
				while (this.reviewProcesses.size > 100)
					this.reviewProcesses.delete(
						this.reviewProcesses.keys().next().value!,
					);
				break;
			}
		}
	}

	/** Servers on this computer that this chat's commands started, by port (one
	 * server is one entry, however it was addressed), newest last. `running` is
	 * whether something is listening there now; unknown until first checked. */
	private readonly reviewServers = new Map<
		string,
		{ url: string; command?: string; running?: boolean }
	>();
	private serverTimer: ReturnType<typeof setInterval> | undefined;

	/** A command's output named a server on this computer: keep it for the
	 * Browser tab (and the button that opens it). Only a command that could have
	 * started one counts: a file read, a search or a connector result that merely
	 * mentions localhost (a test, a README) started nothing, and neither did
	 * `curl` or `grep`. */
	private noteLocalServer(requestId: unknown, text: unknown): void {
		if (typeof text !== "string" || typeof requestId !== "string") return;
		const command = this.reviewProcesses.get(requestId)?.label;
		if (!command || !commandMayStartServer(command)) return;
		const url = localServerUrlIn(text);
		if (!url) return;
		const key = serverKey(url) ?? url;
		const running = this.reviewServers.get(key)?.running;
		this.reviewServers.delete(key);
		this.reviewServers.set(key, {
			url,
			command,
			...(running === undefined ? {} : { running }),
		});
		while (this.reviewServers.size > 12)
			this.reviewServers.delete(this.reviewServers.keys().next().value!);
		this.fireReviewChange();
		void this.checkServers();
		this.serverTimer ??= setInterval(() => void this.checkServers(), 8_000);
	}

	/** Asks each listed server whether it is up, and redraws when one changed. */
	private async checkServers(): Promise<void> {
		if (this.disposed || !this.reviewServers.size) {
			if (this.serverTimer) clearInterval(this.serverTimer);
			this.serverTimer = undefined;
			return;
		}
		let changed = false;
		await Promise.all(
			[...this.reviewServers.entries()].map(async ([key, server]) => {
				const running = await probeLocalServer(server.url);
				const now = this.reviewServers.get(key);
				if (now && now.running !== running) {
					now.running = running;
					changed = true;
				}
			}),
		);
		if (changed) this.fireReviewChange();
	}

	private reviewToolResult(requestId: unknown, result: unknown): void {
		if (typeof requestId !== "string") return;
		const process = this.reviewProcesses.get(requestId);
		if (!process) return;
		process.status =
			typeof result === "string" && /^Tool failed\b/.test(result)
				? "failed"
				: "done";
	}

	/** Every message this view posts passes through here, so the review
	 * snapshot follows exactly what the transcript shows. */
	private observeForReview(message: {
		type?: string;
		[key: string]: unknown;
	}): void {
		switch (message.type) {
			case "reset":
				this.resetReview();
				break;
			case "metadata":
				this.reviewFolder =
					typeof message.folder === "string" ? message.folder : undefined;
				break;
			case "workspaceInfo":
				if (typeof message.branch === "string")
					this.reviewBranch = message.branch || undefined;
				break;
			case "changeStats":
				break;
			case "contextMeter":
				this.observeContextUsage(message.usage);
				break;
			case "modeChanged":
			case "permissionModeChanged":
			case "model":
				break;
			case "history":
				this.observeHistoryItem(message);
				break;
			case "historyBatch":
				for (const item of Array.isArray(message.items) ? message.items : [])
					this.observeHistoryItem(item as Record<string, unknown>);
				break;
			case "event": {
				const event = message.event as
					| { type?: string; [key: string]: unknown }
					| undefined;
				if (!event) return;
				if (event.type === "tool_request")
					this.reviewToolRequest(
						event.request as Record<string, unknown>,
						true,
					);
				else if (event.type === "tool_result") {
					this.reviewToolResult(event.requestId, event.result);
					this.noteLocalServer(event.requestId, event.result);
				} else if (event.type === "tool_output")
					this.noteLocalServer(event.requestId, event.data);
				else if (event.type === "context_usage")
					this.observeContextUsage(event.usage);
				else if (
					event.type === "canvas" ||
					event.type === "artifact" ||
					event.type === "image"
				)
					this.noteDeliverableEvent(event);
				else if (event.type === "done") {
					this.reviewOutcome = "done";
					// What a command made (a script that writes a deck) has no event
					// of its own: look in the chat's folder when the turn ends.
					this.noteFilesScriptsMade();
					void this.scanChatFolder().then(() => this.showCardsForWhatWasMade());
					this.noteFilesCommandsWrote();
					// Files in other repositories change no event in the workspace's
					// repository, so measure Ship once the turn ends.
					const shipRoot = this.gitRoot();
					if (shipRoot) void this.refreshShipState(shipRoot);
				} else if (event.type === "error")
					this.reviewOutcome = event.cancelled ? "idle" : "failed";
				else if (
					![
						"run_started",
						"message_started",
						"approval_request",
						"approval",
						"clarification_request",
						"clarification_answer",
						"plan_proposal",
						"plan_decision",
					].includes(String(event.type))
				)
					return;
				break;
			}
			default:
				return;
		}
		this.fireReviewChange();
	}

	/** "Open as canvas" on an inline mockup: the design becomes a file under
	 * canvases/ (never over an existing one) and opens in the canvas panel,
	 * where it can be edited, opened in a browser or published. */
	private async saveMockupAsCanvas(
		fileName: string,
		source: string,
	): Promise<void> {
		const match = /^([a-z0-9-]{1,48})\.(html|svg)$/.exec(fileName);
		const workspaceRoot =
			this.draft.workspaceRoot ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!match || !workspaceRoot || source.length > MOCKUP_MAX_CHARS) return;
		try {
			const folder = resolve(workspaceRoot, "canvases");
			await mkdir(folder, { recursive: true });
			let target = resolve(folder, fileName);
			for (let n = 2; existsSync(target) && n < 100; n++)
				target = resolve(folder, `${match[1]}-${n}.${match[2]}`);
			if (existsSync(target)) return;
			await writeFile(target, source, { flag: "wx" });
			await vscode.commands.executeCommand("hitchquill.openCanvas", target);
		} catch (error) {
			void vscode.window.showErrorMessage(
				`Couldn't save the mockup as a canvas: ${String(error)}`,
			);
		}
	}

	private observeHistoryItem(item: Record<string, unknown>): void {
		if (item.toolRequest)
			this.reviewToolRequest(
				item.toolRequest as Record<string, unknown>,
				false,
			);
		else if (item.role === "tool" && typeof item.toolCallId === "string")
			this.reviewToolResult(item.toolCallId, item.text);
	}

	private observeContextUsage(value: unknown): void {
		const usage = value as
			| {
					estimatedInputTokens?: number;
					availableInputTokens?: number;
					historyTokens?: number;
					attachmentTokens?: number;
					strategy?: string;
					effective?: { maxInputTokens?: number; strategy?: string };
			  }
			| undefined;
		if (!usage) return;
		const number = (input: unknown) =>
			Number.isFinite(Number(input)) && input !== undefined && input !== null
				? Number(input)
				: undefined;
		this.reviewContext = {
			usedTokens: number(usage.estimatedInputTokens) ?? 0,
			limitTokens:
				number(usage.effective?.maxInputTokens) ??
				number(usage.availableInputTokens),
			historyTokens: number(usage.historyTokens),
			attachmentTokens: number(usage.attachmentTokens),
			compaction: usage.effective?.strategy || usage.strategy || undefined,
		};
	}

	/** A turn's change summary, as the transcript rendered it. */
	private receiveTurnChanges(message: WebviewMessage): void {
		if (!message.runId) return;
		const files: ReviewChangedFile[] = [];
		let budget = REVIEW_DIFF_TOTAL_CHARS;
		for (const file of message.files ?? []) {
			if (typeof file?.path !== "string" || !file.path) continue;
			const unified =
				typeof file.unified === "string" &&
				file.unified.length > 0 &&
				file.unified.length <= Math.min(REVIEW_DIFF_MAX_CHARS, budget)
					? file.unified
					: undefined;
			if (unified) budget -= unified.length;
			files.push({
				path: file.path,
				added: Math.max(0, Number(file.added) || 0),
				deleted: Math.max(0, Number(file.deleted) || 0),
				...(unified ? { unified } : {}),
			});
		}
		this.runChanges.delete(message.runId);
		if (files.length)
			this.runChanges.set(message.runId, {
				files,
				checkpointIds: (message.checkpointIds ?? []).filter(
					(id): id is string => typeof id === "string" && Boolean(id),
				),
			});
		this.fireReviewChange();
	}

	private postAttachments(): void {
		this.post({
			type: "attachments",
			items: this.context.attachments.map(contextDisplay),
			failures: this.context.failures,
		});
	}

	private postImages(): void {
		this.post({
			type: "images",
			items: this.images.attachments.map((image) => ({
				id: image.id,
				name: image.name || "Pasted image",
				mimeType: image.mimeType,
				dataBase64: image.dataBase64,
			})),
		});
	}

	private post(message: unknown): void {
		this.observeForReview(message as { type?: string });
		if (!this.webviewReady) {
			this.pendingMessages.push(message);
			return;
		}
		void (this.panel?.webview ?? this.view?.webview)?.postMessage(message);
	}

	private async persistDraft(): Promise<void> {
		this.draft.context = this.context.attachments;
		const draft = this.draft;
		const updated = await this.draftStore.update(draft.id, draft);
		// Writes overlap (a send persists before and after it names the chat).
		// `updated` is the draft as it was when this write started: adopting it
		// wholesale would put back an older title, history or location that a
		// later step already changed, which silently stopped the AI chat title.
		// Keep the live draft and take only what the store itself decides.
		if (updated && this.draft.id === updated.id)
			this.draft.updatedAt = updated.updatedAt;
	}

	/** An absolute path for something the chat wrote, whatever form the tool used. */
	private deliverablePath(path: string): string {
		if (isAbsolute(path)) return path;
		const roots = [
			this.chatFolderPath,
			this.draft.activeWorktreeRoot,
			// A reopened chat has no active worktree until its next send, but it
			// remembers the place it works in.
			this.workLocationDraft.workLocation?.path,
			this.draft.workspaceRoot,
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
		].filter((root): root is string => Boolean(root));
		for (const root of roots) {
			const candidate = resolve(root, path);
			if (existsSync(candidate)) return candidate;
		}
		return resolve(roots[0] ?? homedir(), path);
	}

	/** The file a canvas link means. A reply links a canvas the way the agent
	 * wrote it, usually relative (`artifacts/x.html`), and that is relative to
	 * wherever the agent worked: this chat's folder, its branch's checkout, or a
	 * different checkout altogether. Where no folder the chat knows has the file,
	 * the files the chat made are listed under their full paths, so a relative
	 * link is matched to one of those. */
	private canvasPathFor(requested: string): string {
		const direct = this.deliverablePath(requested);
		if (isAbsolute(requested) || existsSync(direct)) return direct;
		const tail = requested.replace(/^\.\//, "");
		if (!tail || tail.startsWith("..")) return direct;
		const made = this.madeForYou().find(
			(item) =>
				item.path &&
				isAbsolute(item.path) &&
				item.path.endsWith(`/${tail}`) &&
				existsSync(item.path),
		);
		return made?.path ?? direct;
	}

	private noteDeliverableFile(
		path: string,
		action: "created" | "updated",
	): void {
		if (!kindOfPath(path)) return;
		this.reviewDeliverables.addFile(this.deliverablePath(path), action);
		this.announceDeliverables();
	}

	private noteDeliverableEvent(event: {
		type?: string;
		[key: string]: unknown;
	}): void {
		const path = typeof event.path === "string" ? event.path : undefined;
		if (event.type === "artifact" && typeof event.url === "string") {
			this.reviewDeliverables.addPage(
				event.url,
				typeof event.title === "string" ? event.title : "",
				event.action === "updated" ? "updated" : "created",
				path ? this.deliverablePath(path) : undefined,
			);
		} else if (path && event.type === "canvas") {
			if (event.action !== "opened") {
				const written = this.reviewDeliverables.addFile(
					this.deliverablePath(path),
					event.action === "updated" ? "updated" : "created",
					Date.now(),
					"canvas",
				);
				this.rememberForCard(written);
			}
		} else if (path && event.type === "image") {
			this.reviewDeliverables.addFile(
				this.deliverablePath(path),
				"created",
				Date.now(),
				"image",
			);
		}
		this.announceDeliverables();
	}

	/** What this chat made: brought back from the record when the chat is reopened, minus files that are gone. */
	private madeForYou(): Deliverable[] {
		if (!this.deliverablesRestored) {
			const ids = [
				this.sessionId,
				this.draftId,
				...(this.draft.madeForYouFrom ?? []),
			].filter(Boolean);
			if (ids.length) {
				this.deliverablesRestored = true;
				for (const id of ids)
					for (const item of listRecordedDeliverables(id))
						if (item.path && !isNotMadeForPerson(item.path, item.action))
							this.reviewDeliverables.restore(item);
			}
		}
		return (
			this.reviewDeliverables
				.list()
				// A file that is gone leaves nothing to show, unless the page published
				// from it is still live: then the page stays, on its own.
				.flatMap((item) =>
					!item.path || existsSync(item.path)
						? [item]
						: (showWithoutFile(item) ?? []),
				)
				.map((item) => {
					const link = item.shared ?? item.url;
					let shown = item;
					if (item.path && link) {
						// What the server published is the truth for whether the file has
						// changed since; the list's own times are not (see
						// applyPublishedState). Ask it now and then.
						shown = applyPublishedState(
							item,
							this.publishedByUrl.get(link),
							this.fileStates.state(item.path),
						);
						this.askWhatIsPublished();
					}
					return this.publishingDeliverables.has(item.id)
						? { ...shown, publishing: true }
						: shown;
				})
		);
	}

	private deliverablesRestored = false;
	/** Rows being published right now, so the list can say so. */
	private readonly publishingDeliverables = new Set<string>();
	/** What the artifact server last said it published, by link. */
	private publishedByUrl = new Map<string, PublishedRecord>();
	private publishedAskedAt = 0;
	private readonly fileStates = new FileStateCache();

	/** Refreshes what the server published, at most once a minute and without
	 * waiting: a signed-out or unreachable server leaves the file's own times to
	 * decide. */
	private askWhatIsPublished(force = false): void {
		if (!force && Date.now() - this.publishedAskedAt < 60_000) return;
		this.publishedAskedAt = Date.now();
		void listArtifacts(this.daemon)
			.then((items) => {
				const next = new Map(items.map((item) => [item.url, item]));
				const signature = (map: Map<string, PublishedRecord>) =>
					[...map.values()]
						.map((item) => `${item.url}|${item.updatedAt}|${item.sourceSha256}`)
						.sort()
						.join("\n");
				if (signature(next) === signature(this.publishedByUrl)) return;
				this.publishedByUrl = next;
				this.fireReviewChange();
			})
			.catch(() => undefined);
	}

	/** Shows what the chat made for this person, and opens the panel the first time. */
	private announceDeliverables(): void {
		recordDeliverables(
			this.reviewDeliverables.list(),
			this.sessionId || this.draftId,
		);
		this.fireReviewChange();
		if (
			isBusiness() &&
			!this.revealedMadeForYou &&
			this.reviewDeliverables.size > 0
		) {
			this.revealedMadeForYou = true;
			void vscode.commands.executeCommand("hitchquill.showMadeForYou");
		}
	}

	/**
	 * Pages and canvases a script wrote. A command that builds its path itself (a
	 * folder in a variable with the file name added to it) names no file the
	 * command text can be searched for, so a dashboard assembled by
	 * `python3 -c "…"` got no card. When a turn ran commands, look at what changed
	 * in the chat's own worktree or own folder since the first one: shallow,
	 * bounded, hidden and build folders skipped. The shared workspace is never
	 * scanned (another chat writing there at the same time would be credited
	 * with its files), and a page recorded for another chat is skipped.
	 */
	private noteFilesScriptsMade(): void {
		const since = this.commandsRanSince;
		this.commandsRanSince = undefined;
		const root = this.draft.activeWorktreeRoot ?? this.chatFolderPath;
		if (since === undefined || !root) return;
		let added = false;
		for (const file of pagesScriptsMade(root, since, [
			this.sessionId,
			this.draftId,
		])) {
			if (isNotMadeForPerson(file.path, file.action)) continue;
			const item = this.reviewDeliverables.addFile(
				file.path,
				file.action,
				file.at,
			);
			if (!item) continue;
			this.rememberForCard(item);
			added = true;
		}
		if (added) this.announceDeliverables();
	}

	/** Files named in this turn's commands that a command actually wrote. */
	private noteFilesCommandsWrote(): void {
		let added = false;
		for (const [path, since] of this.commandNamedFiles) {
			for (const file of filesWrittenSince([path], since)) {
				this.rememberForCard(
					this.reviewDeliverables.addFile(file.path, file.action, file.at),
				);
				added = true;
			}
		}
		this.commandNamedFiles.clear();
		if (added) this.announceDeliverables();
	}

	private async scanChatFolder(): Promise<void> {
		if (!isBusiness() || !this.chatFolderPath) return;
		const found = withoutOtherChatsFiles(
			scanForDeliverables(this.chatFolderPath, {
				startedAt: this.chatStartedAt,
			}),
			[this.sessionId, this.draftId],
		);
		for (const file of found)
			this.rememberForCard(
				this.reviewDeliverables.addFile(file.path, file.action, file.at),
			);
		if (found.length) this.announceDeliverables();
	}

	/** Canvases and pages written this turn, to be shown as cards when it ends. */
	private readonly madeThisTurn = new Map<string, Deliverable>();

	private rememberForCard(item: Deliverable | undefined): void {
		if (!item?.path) return;
		if (
			item.kind !== "canvas" &&
			!(item.kind === "page" && /\.html?$/i.test(item.path))
		)
			return;
		this.madeThisTurn.set(item.path, item);
	}

	/** Whether a canvas is already published, and whether it has changed since,
	 * as the Made for you list says it. */
	private publishedState(
		path: string,
	): { url: string; changed: boolean } | undefined {
		const item = this.madeForYou().find((entry) => entry.path === path);
		const url = item?.shared ?? item?.url;
		return item && url ? { url, changed: Boolean(item.changed) } : undefined;
	}

	/** Tells the chat about the canvases and pages this turn wrote, so each shows as a card. */
	private showCardsForWhatWasMade(): void {
		const root = this.draft.workspaceRoot;
		for (const item of this.madeThisTurn.values()) {
			const path = item.path as string;
			const inside = root ? relative(root, path) : undefined;
			const publishPath =
				inside && !inside.startsWith("..") && !isAbsolute(inside)
					? inside
					: undefined;
			const published = this.publishedState(path);
			this.post({
				type: "canvasMade",
				path,
				...(publishPath ? { publishPath } : {}),
				...(published ? { published } : {}),
			});
		}
		this.madeThisTurn.clear();
	}

	/** Open a deliverable the way its owner would: a canvas in HitchQuill, a page in the browser, a file in its own app. */
	async openDeliverable(id: string): Promise<void> {
		const stored = this.reviewDeliverables.get(id);
		if (!stored) return;
		// As the row shows it, so "changed since publishing" is the same answer.
		const item = this.madeForYou().find((entry) => entry.id === id) ?? stored;
		// A published file opens its hosted page, not the copy on this computer,
		// unless the file has changed since: the hosted page is then the old one,
		// and the new one is the file.
		const hosted =
			item.shared ??
			item.url ??
			(item.path ? this.reviewDeliverables.linkFor(item.path) : undefined);
		if (hosted && !(item.path && changedSincePublishing(item))) {
			await vscode.env.openExternal(vscode.Uri.parse(hosted, true));
			return;
		}
		if (!item.path) return;
		if (item.kind === "canvas") {
			await vscode.commands.executeCommand(
				"hitchquill.openCanvas",
				item.path,
				this.draft.workspaceRoot,
			);
			return;
		}
		await openFileForUser(item.path);
	}

	/** Publishes a file the chat made to the artifact server, after asking who may open it. */
	async publishDeliverable(id: string): Promise<void> {
		const item = this.reviewDeliverables.get(id);
		if (!item?.path) return;
		// Publishing a changed file again updates its link and keeps who can open it.
		const updating = Boolean(item.shared ?? item.url);
		const form = updating
			? { visibility: undefined as string | undefined }
			: await showForm({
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
		this.publishingDeliverables.add(id);
		this.fireReviewChange();
		try {
			// A TSX canvas is published as a self-contained page built from it.
			const tsx = /\.tsx?$/i.test(item.path);
			const result = await this.daemon.publishArtifact({
				path: tsx
					? await exportCanvasHtml(
							this.extensionUri.fsPath,
							item.path,
							item.title,
						)
					: item.path,
				...(tsx ? { sourcePath: item.path } : {}),
				title: item.title,
				// An update says nothing about who can open it, so the server keeps
				// what it has. Sending "private" here turned a public artifact
				// private every time its update was published.
				...(form.visibility
					? { visibility: form.visibility === "org" ? "org" : "private" }
					: {}),
			});
			this.reviewDeliverables.markShared(id, result.url);
			markRecordedShared(item.path, result.url);
			// The file as published is the file now; the server confirms shortly.
			const now = this.fileStates.state(item.path);
			this.publishedByUrl.set(result.url, {
				id: result.artifactId,
				url: result.url,
				updatedAt: new Date().toISOString(),
				sourceSha256: now?.hash,
				sourceSizeBytes: now?.size,
			});
			this.askWhatIsPublished(true);
			// Done: the row stops saying Publishing… now, not when the notice below
			// is dismissed (it can stay up until the person answers it).
			this.publishingDeliverables.delete(id);
			this.fireReviewChange();
			const choice = await vscode.window.showInformationMessage(
				`Published “${result.title}”.`,
				"Copy Link",
				"Open",
			);
			if (choice === "Copy Link")
				await vscode.env.clipboard.writeText(result.url);
			if (choice === "Open")
				await vscode.env.openExternal(vscode.Uri.parse(result.url, true));
		} catch (error) {
			void vscode.window.showErrorMessage(
				`Couldn't publish ${item.title}: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			this.publishingDeliverables.delete(id);
			this.fireReviewChange();
		}
	}

	/** Takes a published page down for everyone. Throws when it cannot be found or removed. */
	private async takeDownPage(link: string): Promise<void> {
		const known = this.publishedByUrl.get(link)?.id;
		const id =
			known ??
			(await listArtifacts(this.daemon)).find((a) => a.url === link)?.id;
		if (!id) throw new Error("The published page could not be found.");
		await deleteArtifact(this.daemon, id);
		this.publishedByUrl.delete(link);
		this.askWhatIsPublished(true);
	}

	/**
	 * Deletes what a row stands for. A file goes to the Trash (with Undo); a
	 * canvas only leaves the list; a published page is taken down only when asked,
	 * and a page whose file is already gone has nothing else to remove.
	 */
	async deleteDeliverable(
		id: string,
		page: "keep" | "takedown" = "keep",
	): Promise<void> {
		const stored = this.reviewDeliverables.get(id);
		if (!stored) return;
		const link =
			stored.shared ??
			stored.url ??
			(stored.path ? this.reviewDeliverables.linkFor(stored.path) : undefined);
		const hasFile = Boolean(stored.path && existsSync(stored.path));
		const takeDown = Boolean(link) && (page === "takedown" || !hasFile);
		const fail = (what: string, error: unknown) =>
			void vscode.window.showErrorMessage(
				`Couldn't ${what} ${stored.title}: ${error instanceof Error ? error.message : String(error)}`,
			);
		let trashed: Trashed | undefined;
		try {
			// The file first: moving it is undoable, taking a page down is not, so a
			// file that cannot be moved leaves the page alone.
			if (hasFile && stored.path && stored.kind !== "canvas")
				trashed = await moveToTrash(stored.path);
		} catch (error) {
			return fail("move to the Trash", error);
		}
		if (takeDown && link) {
			try {
				await this.takeDownPage(link);
			} catch (error) {
				fail("take down the page of", error);
				// A page-only row stays so it can be tried again; a trashed file's row
				// is already showing as the page alone.
				this.fireReviewChange();
				return;
			}
		}
		// A canvas only leaves the list, so its page (if any) is not what the row is for.
		const listOnly = stored.kind === "canvas" && !trashed;
		const keptPage = Boolean(link) && !takeDown && !listOnly;
		if (!keptPage) {
			this.reviewDeliverables.remove(id);
			if (stored.path) forgetRecordedDeliverables([stored.path]);
		}
		this.fireReviewChange();
		const what = stored.title;
		if (listOnly && !takeDown) {
			void vscode.window
				.showInformationMessage(`Removed “${what}” from the list.`, "Undo")
				.then((choice) => {
					if (choice !== "Undo") return;
					this.reviewDeliverables.restore(stored);
					recordDeliverables([stored], this.sessionId || this.draftId);
					this.fireReviewChange();
				});
			return;
		}
		if (trashed) {
			const back = withoutLink(stored);
			offerUndo(
				keptPage
					? `Moved “${what}” to the Trash. The published page is still live.`
					: `Moved “${what}” to the Trash${takeDown ? " and took down the page" : ""}.`,
				trashed,
				() => {
					if (!keptPage) {
						this.reviewDeliverables.restore(back);
						recordDeliverables([back], this.sessionId || this.draftId);
					}
					this.fireReviewChange();
				},
			);
		} else if (takeDown) {
			void vscode.window.showInformationMessage(
				`Took down the page for “${what}”.`,
			);
		}
	}

	/** Opens the published page in the browser (the row's "go to the published one"). */
	async openDeliverableLink(id: string): Promise<void> {
		const item = this.reviewDeliverables.get(id);
		const url = item?.shared ?? item?.url;
		if (!url) return;
		await vscode.env.openExternal(vscode.Uri.parse(url, true));
	}

	async copyDeliverableLink(id: string): Promise<void> {
		const item = this.reviewDeliverables.get(id);
		const url = item?.shared ?? item?.url;
		if (!url) return;
		await vscode.env.clipboard.writeText(url);
		void vscode.window.showInformationMessage("Link copied.");
	}

	async revealDeliverable(id: string): Promise<void> {
		const item = this.reviewDeliverables.get(id);
		if (item?.path)
			await vscode.commands.executeCommand(
				"revealFileInOS",
				vscode.Uri.file(item.path),
			);
	}

	/**
	 * Whether this chat works in a folder of its own: always in the business
	 * edition, and in the developer edition when no folder or repository is open
	 * and the chat belongs to none. Using HitchQuill needs no project.
	 */
	private usesOwnFolder(): boolean {
		return (
			isBusiness() ||
			(!this.draft.workspaceRoot && !vscode.workspace.workspaceFolders?.length)
		);
	}

	/** A folder of its own under ~/HitchQuill for this chat; the agent is told, not confined. */
	private async businessChatFolder(): Promise<
		ReturnType<typeof promptContextItem> | undefined
	> {
		try {
			// Fixed for the chat: a chat that runs past midnight keeps one folder.
			this.chatFolderPath ??= join(
				homedir(),
				"HitchQuill",
				defaultChatFolderName(this.sessionId, new Date()),
			);
			const folder = this.chatFolderPath;
			await mkdir(folder, { recursive: true });
			const content = defaultFolderNote(folder);
			return {
				id: `default-folder:${this.sessionId}`,
				path: folder,
				content,
				reason: "Default folder for this chat",
				source: "business-edition",
				freshness: "current",
				contentHash: createHash("sha256").update(content).digest("hex"),
			};
		} catch {
			return undefined;
		}
	}

	private html(webview: vscode.Webview): string {
		const nonce = randomUUID().replaceAll("-", "");
		const tokensUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, "media", "tokens.css"),
		);
		const styleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, "media", "chat.css"),
		);
		const budgetStyleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, "media", "budget.css"),
		);
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, "media", "chat.js"),
		);
		// The header is rendered with the real title so a reopened chat never
		// flashes "New chat" while its tab already shows the actual name.
		const title = escapeMarkup(chatHeaderTitle(this.title));
		return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; connect-src data:; frame-src blob:;">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${tokensUri}">
<link rel="stylesheet" href="${styleUri}">
<link rel="stylesheet" href="${budgetStyleUri}">
<title>${title}</title></head><body data-edition="${currentEdition()}" data-session-id="${this.sessionId}" data-draft-id="${this.draft.id}" data-repo-root="${encodeURIComponent(this.daemon.workspaceRoot ?? "")}">
<div id="banner" role="status" aria-live="polite" aria-atomic="true"></div>
<header id="threadbar">
<nav class="thread-crumb" aria-label="Chat location"><span id="thread-folder" class="thread-folder" hidden></span><span id="thread-folder-sep" class="thread-crumb-sep" aria-hidden="true" hidden>/</span><h1 id="thread-title">${title}</h1><span id="thread-meta" class="thread-meta"></span></nav>
<span id="thread-state" class="t-pill" data-state="idle"><span class="t-dot" data-state="idle" aria-hidden="true"></span><span id="thread-state-label">Idle</span></span>
<button type="button" class="t-icon-btn thread-actions" id="thread-actions" aria-label="Chat actions" title="Chat actions"${shellOn() ? "" : " hidden"}><span data-icon="more" data-icon-size="sm"></span></button>
</header>
<div id="thread-search-box" hidden><label class="sr-only" for="thread-query">Search conversation</label><span data-icon="search" data-icon-size="sm"></span><input id="thread-query" type="search" placeholder="Find in conversation…"><span id="thread-results" aria-live="polite"></span><button type="button" class="t-icon-btn" id="thread-search-close" aria-label="Close search" title="Close search (Escape)"><span data-icon="close" data-icon-size="sm"></span></button></div>
<main id="messages" aria-label="Conversation">
<div id="empty" class="empty"${this.isBound ? " hidden" : ""}><h2>What should we work on?</h2><div id="empty-signin" class="empty-signin" role="status" hidden><p>Sign in with Databricks first. HitchQuill uses it to reach its AI models.</p><button type="button" class="t-btn t-primary" id="empty-signin-button">Sign in with Databricks</button></div><p>Describe a task below, or start from an example.</p><div class="starter-grid">${emptyStarters(this.usesOwnFolder())}</div><details class="empty-setup"><summary>Setup &amp; privacy</summary><p>Your draft stays on this device until an agent starts.</p><div class="setup-actions"><button type="button" class="t-btn" id="empty-provider">Provider Setup</button><button type="button" class="t-btn" id="empty-provider-boundary">What leaves this device?</button><button type="button" class="t-btn" id="empty-settings">HitchQuill Settings</button></div></details></div>
</main>
<section id="folder-suggestion" class="folder-suggestion" aria-label="Chat folder suggestion" hidden></section>
<section id="plan-panel" class="plan-panel" aria-label="Plan" hidden></section>
<section id="orchestration-pin" class="orchestration-pin" aria-label="Orchestrations running" hidden></section>
<section id="steering-queue" aria-label="Queued steering messages" hidden></section>
<div id="announcer" class="sr-only" role="status" aria-live="polite"></div>
<div id="image-lightbox" class="image-lightbox" hidden role="dialog" aria-modal="true" aria-label="Image preview"><div id="image-lightbox-backdrop" class="image-lightbox-backdrop"></div><div class="image-lightbox-panel"><img id="image-lightbox-img" alt=""><div class="image-lightbox-actions"><span id="image-lightbox-name" class="image-lightbox-name"></span><button type="button" class="t-btn" id="image-lightbox-copy">Copy image</button><button type="button" class="t-btn" id="image-lightbox-save">Save as…</button><button type="button" class="t-btn" id="image-lightbox-close">Close</button></div></div></div>
<form id="composer" aria-label="Message composer"><button type="button" id="jump-to-latest" class="jump-to-latest t-btn" aria-label="Jump to latest message" hidden><span data-icon="chevron-down" data-icon-size="sm"></span>Latest</button><div class="composer-inner"><div id="drop-zone" aria-hidden="true">Drop files or folders to review before attaching</div>
<div id="budget-banner" class="action-banner budget-banner" role="status" hidden><span id="budget-banner-text" class="budget-banner-text"></span><div id="budget-banner-actions" class="action-banner-actions"></div></div>
<div id="action-banner" class="action-banner" role="status" hidden><span id="action-banner-text"></span><div id="action-banner-actions" class="action-banner-actions"></div></div>
<label class="sr-only" for="prompt">Message HitchQuill</label>
<div class="prompt-bubble">
<section id="attachments" class="composer-attachments" aria-label="Attached context"></section>
<section id="pending-images" class="composer-images" aria-label="Attached images"></section>
<div class="prompt-wrap">
<div id="suggest-popup" class="suggest-popup" role="listbox" aria-label="Suggestions" hidden></div>
<textarea id="prompt" placeholder="${currentEdition() === "business" ? "Ask HitchQuill anything, or ask it to draft something…" : "Ask HitchQuill to change, explain, or investigate…"}" aria-describedby="composer-help" role="combobox" aria-expanded="false" aria-controls="suggest-popup" aria-autocomplete="list" rows="1"></textarea>
</div>
<div class="composer-controls">
<button type="button" id="attach-plus" class="t-icon-btn" title="Add files, folder, selection, terminal, codebase context or an image (or just type @ or / in the message)" aria-label="Add context" aria-haspopup="listbox"><span data-icon="plus"></span></button>
${isBusiness() ? '<span id="model-auto" class="t-chip business-auto" title="Model selection: locked by your admin. HitchQuill picks the best model for each request." aria-label="Model: Auto, locked by your admin">Auto</span><div class="business-hidden" hidden>' : ""}<details class="composer-options model-menu"><summary id="model" class="t-chip" title="Model, reasoning effort, and agent harness" aria-label="Model settings"><span id="model-label">Model</span><span data-icon="caret-down" data-icon-size="sm"></span></summary><div class="composer-options-menu t-menu" role="group" aria-label="Model settings"><div class="model-menu-row model-menu-picker"><label for="model-filter">Model <span id="model-current" class="model-menu-current">Model</span><button type="button" id="model-make-default" class="model-make-default" hidden title="Start every new chat, in every project, on this model and this thinking effort">Make default</button></label><input type="search" id="model-filter" class="model-filter" placeholder="Search models" autocomplete="off" spellcheck="false" aria-label="Search models" aria-controls="model-list"><div id="model-list" class="model-menu-list" role="listbox" aria-label="Models"></div><button type="button" id="model-configure-auto" class="model-configure-auto-button" title="Choose which models Auto uses for which kinds of work">Configure Auto…</button></div><div class="model-menu-row" id="effort-row"><label for="effort">Reasoning effort</label><select id="effort" title="Reasoning effort"><option value="none">None</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="xhigh">Extra high</option><option value="max">Max</option></select></div><div class="model-menu-row"><label for="harness">Agent harness</label><select id="harness" title="Loading selected harness"><option value="">Loading harness…</option></select></div><div id="chat-settings-rows" class="model-menu-group"></div><div class="model-menu-row model-menu-toggle"><label for="unattended" title="Keeps this computer awake while a run works, so long runs finish while you are away. Only on AC power, for up to the limit in settings; it never turns off the lock screen."><input type="checkbox" id="unattended"><span>Keep awake while a run works</span></label></div></div></details>${isBusiness() ? "" : '<button type="button" id="chat-flags" class="t-chip chat-flags" hidden title="This chat is not on the defaults. Open its settings."></button>'}${isBusiness() ? "</div>" : ""}
<button type="button" id="city-chip" class="t-chip workspace-chip city-chip" hidden aria-haspopup="menu" aria-expanded="false" aria-controls="city-menu"></button>
<div id="city-menu" class="city-menu t-menu" role="menu" aria-label="Which project this chat works in" hidden></div>
<button type="button" id="where-chip" class="t-chip where-chip" hidden></button>
<button type="button" id="git-branch" class="t-chip workspace-chip" hidden title="Choose where this chat works" aria-haspopup="dialog" aria-expanded="false" aria-controls="work-location-popover"></button>
<div id="work-location-popover" class="work-location-popover t-menu" role="dialog" aria-label="Where this chat works" hidden></div>
<span class="composer-spacer"></span>
<span class="context-ring-wrap">
<button type="button" id="context-ring" class="context-ring" aria-haspopup="dialog" aria-expanded="false" aria-label="Context usage unknown" title="Context: nothing sent yet" hidden><svg viewBox="0 0 20 20" aria-hidden="true"><circle class="context-ring-track" cx="10" cy="10" r="7.5"/><circle class="context-ring-fill" cx="10" cy="10" r="7.5" pathLength="100"/></svg><span id="context-ring-label"></span></button>
<div id="context-popover" class="context-popover t-menu" role="dialog" aria-label="Context window" hidden></div>
<button type="button" id="multitask-indicator" class="t-chip multitask-chip" aria-haspopup="dialog" aria-expanded="false" hidden></button>
<div id="multitask-popover" class="context-popover t-menu" role="dialog" aria-label="Sub-agents" hidden></div>
</span>
<label class="t-chip permission-chip" id="permission-chip" data-mode="review" title="One permission model applies to edits, commands, child runs, MCP, browser actions, and integrations"><span class="sr-only">Permission mode</span><select id="permission-mode"><option value="review">Review each action</option><option value="acceptEdits">Accept edits</option><option value="sandbox">Auto-review / sandbox</option><option value="allowlist">Allowlist</option><option value="unrestricted">Unrestricted</option></select><span data-icon="caret-down" data-icon-size="sm"></span></label>
<button type="button" id="send" class="send-btn" title="Loading model and harness settings" aria-label="Send" disabled><span data-icon="send"></span></button>
<button type="button" id="cancel" class="send-btn stop-btn" disabled title="Interrupt now (Escape)" aria-label="Interrupt now" hidden><span data-icon="stop"></span></button>
</div>
</div>
<span id="composer-help" class="sr-only">Press Enter to send, Shift Enter for a new line. During a run, Enter sends the message and HitchQuill decides where it goes; Alt Enter queues it for after the run. Press Escape to stop running work. Up Arrow in an empty composer recalls your last message; Control or Command Shift Backspace clears the composer.</span>
<div id="status-wrap" class="sr-only">
<span id="status-spinner" class="status-spinner" aria-hidden="true"></span>
<span id="status">Loading chat settings…</span>
<span id="status-timer" class="status-timer" hidden></span>
</div>
</div></form>
<script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body></html>`;
	}
}

/** Header copy for a chat title; the daemon's default name reads as a fresh chat. */
/** Model id per run, for naming the model on restored turns. Runs persisted
 * before `model` was recorded fall back to their provider-reported usage. */
function runModelsById(
	runs: ReadonlyArray<{
		id: string;
		model?: string;
		primaryUsage?: { model?: string };
		usage?: { model?: string };
	}>,
): Map<string, string> {
	const models = new Map<string, string>();
	for (const run of runs) {
		const model = run.model || run.primaryUsage?.model || run.usage?.model;
		if (model) models.set(run.id, model);
	}
	return models;
}

/** A scheduled task's chat is named "Scheduled: …". Only those say what each
 * run cost (an estimate at list rates), so ordinary chats stay quiet. */
function scheduledRunCostUsd(
	title: string | undefined,
	usage: unknown,
	model?: string,
	startedAt?: string,
): number | undefined {
	if (!title?.startsWith("Scheduled:") || !usage) return undefined;
	try {
		const usd = priceRun(
			{ ...(usage as object), ...(model ? { model } : {}) } as Parameters<
				typeof priceRun
			>[0],
			undefined,
			startedAt,
		).usd;
		return usd > 0 ? usd : undefined;
	} catch {
		return undefined;
	}
}

function scheduledRunCosts(
	title: string | undefined,
	runs: ReadonlyArray<{
		id: string;
		model?: string;
		startedAt?: string;
		usage?: unknown;
	}>,
): Map<string, number> {
	const costs = new Map<string, number>();
	for (const run of runs) {
		const usd = scheduledRunCostUsd(title, run.usage, run.model, run.startedAt);
		if (usd) costs.set(run.id, usd);
	}
	return costs;
}

/** What a send with only a pasted-text chip says to the agent. */
export const PASTED_ONLY_PROMPT =
	"The text I pasted is attached above. Treat it as my message.";

/** A chat name from pasted text: its first meaningful line, without Markdown marks. */
export function pastedTextTitle(
	content: string | undefined,
): string | undefined {
	for (const line of (content ?? "").split(/\r?\n/)) {
		const clean = line
			.replace(/^[\s#>*\-\d.)`]+/, "")
			.replace(/[*_`]+/g, "")
			.trim();
		if (clean) return clean.length > 70 ? `${clean.slice(0, 69)}…` : clean;
	}
	return undefined;
}

export function chatHeaderTitle(title: string | undefined): string {
	// Forks used to be named "<chat> (fork)"; the chat list shows them under
	// their chat now, so the suffix only adds noise.
	const value = (title ?? "").replace(/\s*\(fork\)$/i, "").trim();
	return !value || value === "New HitchQuill chat" ? "New chat" : value;
}

function escapeMarkup(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(character) => `&#${character.charCodeAt(0)};`,
	);
}

function contextDisplay(
	attachment: import("@hitchquill/protocol").ContextAttachment,
) {
	return {
		id: attachment.id,
		kind: attachment.kind,
		label: attachment.label,
		path: attachment.provenance.path,
		provenance: attachment.provenance,
		sensitivity: attachment.sensitivity,
		estimatedTokens: attachment.estimatedTokens,
		truncated: attachment.truncated,
		originalEstimatedTokens: attachment.originalEstimatedTokens,
		pinned: attachment.metadata.pinned === true,
		state: attachment.metadata.attachmentState,
		unit: attachment.metadata.unit,
		totalUnits: attachment.metadata.totalUnits,
		shownUnits: attachment.metadata.shownUnits,
		totalLines: attachment.metadata.totalLines,
		sizeBytes: attachment.metadata.sizeBytes,
		encoding: attachment.metadata.encoding,
		unsaved: attachment.metadata.unsaved === true,
		pastedText: attachment.metadata.pastedText === true,
	};
}

/** The mode an orchestration was started in, which its chats run in. */
export function orchestrationPermissionMode(
	metadata: Record<string, unknown> | undefined,
):
	| "review"
	| "acceptEdits"
	| "sandbox"
	| "allowlist"
	| "unrestricted"
	| undefined {
	const value = metadata?.orchestrationPermissionMode;
	return value === "review" ||
		value === "acceptEdits" ||
		value === "sandbox" ||
		value === "allowlist" ||
		value === "unrestricted"
		? value
		: undefined;
}

function displayPermissionMode(
	mode: DraftChatState["permissionMode"],
): "review" | "acceptEdits" | "sandbox" | "allowlist" | "unrestricted" {
	if (mode === "allowAll" || mode === "autopilot" || mode === "bypass")
		return "unrestricted";
	if (mode === "acceptEdits") return "acceptEdits";
	// A business chat nobody has set a mode on runs in accept-edits (see
	// daemonPermissionMode), so the picker says so.
	if (mode === undefined && isBusiness()) return "acceptEdits";
	if (mode === "sandbox" || mode === "allowlist" || mode === "unrestricted")
		return mode;
	return "review";
}

export function imageMimeType(path: string): string | undefined {
	switch (extname(path).toLowerCase()) {
		case ".png":
			return "image/png";
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".gif":
			return "image/gif";
		case ".webp":
			return "image/webp";
		default:
			return undefined;
	}
}

function imageFileExtension(mimeType: string): string | undefined {
	switch (mimeType) {
		case "image/png":
			return "png";
		case "image/jpeg":
			return "jpg";
		case "image/gif":
			return "gif";
		case "image/webp":
			return "webp";
		default:
			return undefined;
	}
}

function isChatMode(value: string | undefined): value is ChatMode {
	return (
		value === "Ask" ||
		value === "Plan" ||
		value === "Agent" ||
		value === "Debug"
	);
}

function normalizeChatMode(value: string | undefined): ChatMode | undefined {
	if (!value) return undefined;
	const normalized = `${value[0]?.toUpperCase()}${value.slice(1).toLowerCase()}`;
	return isChatMode(normalized) ? normalized : undefined;
}

function safeFileName(value: string): string {
	return (
		value
			.trim()
			.split("")
			.map((character) =>
				character.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(character)
					? "-"
					: character,
			)
			.join("")
			.replace(/\s+/g, " ")
			.slice(0, 100) || "hitchquill-conversation"
	);
}

/** What the output reserve defaulted to before it was automatic. Earlier builds
 * saved their defaults into people's settings, so this value is in many of them
 * without anyone having chosen it: it is read as "automatic", the same as 0. At
 * 8,192 tokens, thinking included, a reply that wrote a long file was cut off. */
const LEGACY_RESERVED_OUTPUT_TOKENS = 8_192;

/** Compaction thresholds nobody chose: 65 is the default, and 80 was the default
 * until September, which earlier builds saved into people's settings. Sending
 * either told the daemon the person had set a trigger, so long chats grew to
 * 65-80% of a 1M window before compacting instead of compacting at its
 * working size (150K, or 60K on an expired cache), and paid for that size on
 * every call. */
const DEFAULT_COMPACTION_THRESHOLD_PERCENTS = new Set([65, 80]);

function configuredContextLimits(): ContextLimits {
	const configuration = vscode.workspace.getConfiguration("hitchquill.context");
	// 0 means "not customized" — omit the field entirely so the daemon's
	// real, model-aware default (from its known-model table) is used instead
	// of silently clobbering it with a client-side placeholder.
	const maxInputTokens = configuration.get<number>("maxInputTokens", 0);
	const totalAttachmentTokens = configuration.get<number>(
		"totalAttachmentTokens",
		0,
	);
	// 0 = automatic: the daemon reserves the model's own output limit, up to
	// 32,000 tokens, for one reply.
	const reservedOutputTokens = configuration.get<number>(
		"reservedOutputTokens",
		0,
	);
	const compactionThresholdPercent = configuration.get<number>(
		"compactionThresholdPercent",
		65,
	);
	return {
		strategy: configuration.get<"auto" | "manual" | "off">("strategy", "auto"),
		...(maxInputTokens > 0 ? { maxInputTokens } : {}),
		...(reservedOutputTokens > 0 &&
		reservedOutputTokens !== LEGACY_RESERVED_OUTPUT_TOKENS
			? { reservedOutputTokens }
			: {}),
		...(DEFAULT_COMPACTION_THRESHOLD_PERCENTS.has(compactionThresholdPercent)
			? {}
			: { compactionThresholdPercent }),
		targetPostCompactionTokens: configuration.get<number>(
			"targetPostCompactionTokens",
			16_000,
		),
		minRecentTurns: configuration.get<number>("minRecentTurns", 4),
		// 0 = automatic: the daemon uses 25% of the selected model's window.
		// The old fixed 8,000 here overrode that and pushed attachments out.
		...(totalAttachmentTokens > 0 ? { totalAttachmentTokens } : {}),
		perAttachmentTokens: configuration.get<number>(
			"perItemTokenBudget",
			25_000,
		),
		allowProviderSummaries: configuration.get<boolean>(
			"allowProviderSummaries",
			false,
		),
	};
}

/** The example buttons on a new chat's empty state. */
export function emptyStarters(business: boolean): string {
	const examples = business
		? [
				[
					"I have a folder of documents I'd like summarised. Ask me which folder, list what is in it, then summarise each document and how they relate.",
					"Summarise a folder of documents",
				],
				[
					"I'll describe some data. Ask me what I need, then make it into an Excel spreadsheet I can open.",
					"Make a spreadsheet",
				],
				[
					"Help me write a Word document. Ask me what it is for, draft it, and save it as a .docx.",
					"Draft a Word document",
				],
			]
		: [
				[
					"Explain the architecture of this repository",
					"Explain this codebase",
				],
				["Plan the next change without editing files", "Plan a change"],
			];
	return examples
		.map(
			([prompt, label]) =>
				`<button type="button" class="starter t-btn" data-prompt="${escapeStarter(prompt)}">${escapeStarter(label)}</button>`,
		)
		.join("");
}

function escapeStarter(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

/** What the chat's model is asked to do when updating the branch from the
 * default branch hit conflicts: do it, with a way back, then offer the task
 * again (the objective is not in the model's history, so it is repeated). */
export function cloudConflictPrompt(conflict: {
	objective: string;
	files: string[];
	onto: string;
}): string {
	return [
		`Updating this branch from ${conflict.onto} hit conflicts in ${conflict.files.join(", ")}, so the cloud task did not start. Please bring this branch up to date and resolve them:`,
		"",
		`1. Keep a way back first: \`git branch backup/<this branch>-before-rebase\`.`,
		`2. Rebase onto ${conflict.onto} (or merge it, if the rebase is not practical) and resolve every conflict, keeping what both sides meant. Do not drop either side's work to make it pass.`,
		"3. Run the tests for the files you touched.",
		"4. Do not push anything.",
		"5. Tell me what you resolved and how, then call propose_cloud_task with the task below so I can start it from the updated branch.",
		"",
		"The cloud task I wanted to start:",
		"",
		conflict.objective,
	].join("\n");
}
