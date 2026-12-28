import { openBudgetDialog } from "./budget-dialog.mjs";
import { bannerFor, defaultReason, limitPlaceholder } from "./budget-ui.mjs";
import {
	activityBucket,
	activitySummary,
	approvalChoiceLabels,
	CONTEXT_KINDS,
	canvasCardForPath,
	chatCostLines,
	clarificationChoiceLabel,
	clarificationQuestions,
	commandMayStartServer,
	commandResultSummary,
	compactionLabel,
	condenseSubagentSteps,
	contextBudgetLabel,
	contextLabels,
	contextTitle,
	continueList,
	conversationMetadata,
	DESCRIBE_RUN_USAGE,
	detectMentionTrigger,
	detectModelPickTrigger,
	detectSlashTrigger,
	diffCreatesFile,
	editFilesFromToolRequest,
	estimateProgress,
	filterSuggestions,
	followUpRouteLine,
	formatChatUsd,
	formatClock,
	formatDuration,
	formatRelativeTime,
	formatTokenUsage,
	grantChoices,
	groupContextManifest,
	groupModels,
	highlightCode,
	INIT_PROMPT,
	INLINE_CONTEXT_KINDS,
	isAgentScratchPath,
	isChatMode,
	isCloudWake,
	isFailedStep,
	localServerKey,
	localServerUrl,
	modelDisplayName,
	nextStickToBottom,
	normalizeChatMode,
	numberedDiffLines,
	parseChatBudgetInput,
	plainActivitySummary,
	plainChatCost,
	plainContextRingText,
	planHeadline,
	planOutline,
	planProgress,
	planStepCount,
	planSummary,
	pollingLabel,
	REVIEW_PROMPT,
	recordStepDuration,
	renderMarkdown,
	renderMcpResponse,
	retryNoticeText,
	SLASH_COMMANDS,
	sameCanvasPath,
	screenshotUrisIn,
	setMarkdownImages,
	shortenPaths,
	stableMarkdownBoundary,
	stepDurationKey,
	stepEstimate,
	subagentStepCounts,
	summarizeClarificationAnswers,
	transcriptMatches,
	waitDescription as waitDescriptionFor,
	worklogTally,
	worklogTitle,
	worktreeStepTitle,
} from "./chat-ui.mjs";
import { BACK_VISIBLE_MS, connectionNote } from "./connection-note.mjs";
import { showContextMenu } from "./context-menu.mjs";
import { installDismissibleMenus } from "./dismissible-menus.mjs";
import { icon, iconSvg } from "./icons.mjs";
import { mountInlineConfirm } from "./inline-confirm.mjs";
import {
	clampMockupHeight,
	mockupDocument,
	mockupFileName,
} from "./mockup.mjs";
import { orchestrationLine, orchestrationState } from "./multi-chat-ui.mjs";
import { installUiSnapshot } from "./ui-snapshot.mjs";

// Last live-step report sent to the host (see reportLiveStep).
let lastReportedLiveStep = "";
const vscode = acquireVsCodeApi();
installUiSnapshot(vscode);
mountInlineConfirm(vscode);
// Static host markup marks icon slots with data-icon; fill them from the
// shared icon set (webviews cannot load the workbench codicon font).
for (const slot of document.querySelectorAll("[data-icon]")) {
	slot.outerHTML = iconSvg(slot.dataset.icon, {
		size: slot.dataset.iconSize === "sm" ? "sm" : "md",
	});
}
installDismissibleMenus(".composer-options, .empty-setup");
const IS_MAC = /Mac|iPhone|iPad/.test(
	navigator.platform || navigator.userAgent || "",
);
const messages = document.getElementById("messages");
const jumpToLatest = document.getElementById("jump-to-latest");
const prompt = document.getElementById("prompt");
const status = document.getElementById("status");
const statusSpinner = document.getElementById("status-spinner");
const statusTimer = document.getElementById("status-timer");
const banner = document.getElementById("banner");
// There is no mode switch or chip any more: every message is sent as "Agent",
// and the agent decides when a task needs a plan. Only typing /plan arms the
// one-shot "Plan" hint for the next message (the box says so). The object keeps
// the places that read `mode.value` (drafts, prompts, queued messages) working.
const mode = { value: "Agent" };
const model = document.getElementById("model");
const harness = document.getElementById("harness");
const effort = document.getElementById("effort");
const permissionMode = document.getElementById("permission-mode");
const send = document.getElementById("send");
const cancel = document.getElementById("cancel");
const composer = document.getElementById("composer");
const empty = document.getElementById("empty");
const threadMeta = document.getElementById("thread-meta");
const threadTitle = document.getElementById("thread-title");
const threadFolder = document.getElementById("thread-folder");
const threadFolderSep = document.getElementById("thread-folder-sep");
const threadState = document.getElementById("thread-state");
const threadStateLabel = document.getElementById("thread-state-label");
const modelLabel = document.getElementById("model-label");
// Business edition: chat first, no model names, no developer controls.
const BUSINESS = document.body.dataset.edition === "business";
// The business view names each permission by what it lets HitchQuill do.
if (BUSINESS && permissionMode)
	for (const [value, text] of [
		["review", "Ask before each change"],
		["acceptEdits", "Edit files, ask for the rest"],
		["sandbox", "Work on its own, checked as it goes"],
		["allowlist", "Only what my team allows"],
		["unrestricted", "Never ask"],
	]) {
		const option = permissionMode.querySelector(`option[value="${value}"]`);
		if (option) option.textContent = text;
	}
// Business users have no model or harness to wait for; say "settings".
const SETTINGS_LOADING = BUSINESS
	? "Loading settings"
	: "Loading model and harness settings";

// Business edition: the connection note is drawn from the connection state
// alone (see connection-note.mjs), so it clears itself the moment the daemon is
// back and a quick reconnect never shows it.
const connectionNoteEl = BUSINESS ? document.createElement("div") : undefined;
if (connectionNoteEl) {
	connectionNoteEl.id = "connection-note";
	connectionNoteEl.setAttribute("role", "status");
	document.getElementById("banner")?.after(connectionNoteEl);
}
let outageStartedAt = Date.now();
let startupFailure;
let connectionNoteTimer;
let noteWasShown = false;
function renderConnectionNote(stateNow) {
	if (!connectionNoteEl) return;
	clearTimeout(connectionNoteTimer);
	const { note, recheckInMs } = connectionNote({
		state: stateNow,
		outageMs: Date.now() - outageStartedAt,
		startupFailure,
	});
	connectionNoteEl.replaceChildren();
	if (!note) {
		const backNow = noteWasShown && stateNow === "connected";
		noteWasShown = false;
		connectionNoteEl.className = backNow ? "visible info" : "";
		if (backNow) {
			const label = document.createElement("span");
			label.textContent = "HitchQuill is back.";
			connectionNoteEl.append(label);
			connectionNoteTimer = setTimeout(() => {
				connectionNoteEl.className = "";
				connectionNoteEl.replaceChildren();
			}, BACK_VISIBLE_MS);
		} else if (recheckInMs !== undefined)
			connectionNoteTimer = setTimeout(
				() => renderConnectionNote(connectionState),
				recheckInMs,
			);
		return;
	}
	noteWasShown = true;
	connectionNoteEl.className = "visible warning";
	const label = document.createElement("span");
	label.textContent = note.text;
	connectionNoteEl.append(label);
	for (const action of note.actions) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "t-btn";
		button.textContent = action.label;
		button.addEventListener("click", () =>
			vscode.postMessage({ type: action.type }),
		);
		connectionNoteEl.append(button);
	}
	if (recheckInMs !== undefined)
		connectionNoteTimer = setTimeout(
			() => renderConnectionNote(connectionState),
			recheckInMs,
		);
}
const modelCurrent = document.getElementById("model-current");
const modelMakeDefault = document.getElementById("model-make-default");
let modelIsDefault = false;
let modelCanSetDefault = false;
const modelFilter = document.getElementById("model-filter");
const modelList = document.getElementById("model-list");
const effortRow = document.getElementById("effort-row");
const unattendedToggle = document.getElementById("unattended");
const permissionChip = document.getElementById("permission-chip");
const threadSearchBox = document.getElementById("thread-search-box");
const threadQuery = document.getElementById("thread-query");
const threadResults = document.getElementById("thread-results");
const attachments = document.getElementById("attachments");
const pendingImages = document.getElementById("pending-images");
let pendingImageCount = 0;
const imageLightbox = document.getElementById("image-lightbox");
const imageLightboxBackdrop = document.getElementById(
	"image-lightbox-backdrop",
);
const imageLightboxImg = document.getElementById("image-lightbox-img");
const imageLightboxName = document.getElementById("image-lightbox-name");
const imageLightboxCopy = document.getElementById("image-lightbox-copy");
const imageLightboxSave = document.getElementById("image-lightbox-save");
const imageLightboxClose = document.getElementById("image-lightbox-close");
const steeringQueue = document.getElementById("steering-queue");
// The live to-do list pinned above the composer while a run works through it.
const planPanel = document.getElementById("plan-panel");
const orchestrationPin = document.getElementById("orchestration-pin");
/** Orchestrations the person closed the pinned line of, until their state changes. */
const dismissedPins = new Map();
const folderSuggestion = document.getElementById("folder-suggestion");
// "Filed in <folder>" is news, not a question: it says what happened, offers
// Undo for a while, then goes away on its own. A suggestion that still needs an
// answer stays until it gets one.
const FILED_NOTICE_MS = 12_000;
const FILED_NOTICE_AFTER_HOVER_MS = 6_000;
let filedNoticeTimer;
function renderFolderSuggestion(suggestion) {
	clearTimeout(filedNoticeTimer);
	folderSuggestion.replaceChildren();
	folderSuggestion.hidden = !suggestion;
	if (!suggestion) return;
	const post = (action) =>
		vscode.postMessage({
			type: "folderSuggestionAction",
			id: suggestion.folderId,
			action,
		});
	const copy = document.createElement("span");
	copy.className = "folder-suggestion-copy";
	copy.textContent = suggestion.autoFiled
		? `Filed in ${suggestion.name}`
		: `Suggested folder: ${suggestion.name}`;
	const action = document.createElement("button");
	action.type = "button";
	action.className = "t-btn";
	action.textContent = suggestion.autoFiled ? "Undo" : "File chat";
	action.addEventListener("click", () =>
		post(suggestion.autoFiled ? "undo" : "file"),
	);
	const dismiss = document.createElement("button");
	dismiss.type = "button";
	dismiss.className = "t-btn";
	dismiss.textContent = suggestion.autoFiled ? "OK" : "Dismiss";
	// The page hides it at once; the host forgets it too, so it does not come back.
	const close = () => {
		post("dismiss");
		renderFolderSuggestion(null);
	};
	dismiss.addEventListener("click", close);
	folderSuggestion.append(copy, action, dismiss);
	if (suggestion.autoFiled) {
		const expire = (ms) => {
			clearTimeout(filedNoticeTimer);
			filedNoticeTimer = setTimeout(close, ms);
		};
		expire(FILED_NOTICE_MS);
		// Reading it, or reaching for Undo, keeps it up.
		folderSuggestion.onmouseenter = () => clearTimeout(filedNoticeTimer);
		folderSuggestion.onmouseleave = () => expire(FILED_NOTICE_AFTER_HOVER_MS);
		folderSuggestion.onfocusin = () => clearTimeout(filedNoticeTimer);
		return;
	}
	folderSuggestion.onmouseenter = null;
	folderSuggestion.onmouseleave = null;
	folderSuggestion.onfocusin = null;
	// Before anything is filed, the choice to file automatically sits with the question.
	const setting = document.createElement("label");
	setting.className = "folder-suggestion-setting";
	const checkbox = document.createElement("input");
	checkbox.type = "checkbox";
	checkbox.checked = Boolean(suggestion.autoFileEnabled);
	checkbox.addEventListener("change", () =>
		vscode.postMessage({
			type: "folderAutoFileSetting",
			enabled: checkbox.checked,
		}),
	);
	setting.append(checkbox, "Auto-file high-confidence new chats");
	folderSuggestion.append(setting);
}
const queuedUserMessages = new Map();
// Delivery chosen at send time (Enter: routed, Cmd/Ctrl+Enter: after the run),
// kept until the host echoes the pending message back.
const pendingDeliveries = new Map();
let durableSteeringQueue = [];
const dropZone = document.getElementById("drop-zone");
const suggestPopup = document.getElementById("suggest-popup");
const gitBranchButton = document.getElementById("git-branch");
const workLocationPopover = document.getElementById("work-location-popover");
// Per-chat work location (branch chip + popover). `chip` and `picker` mirror the
// extension's workLocationChip / workLocationPicker messages.
const workLocation = {
	chip: null,
	picker: null,
	open: false,
	// "home" (summary and actions), "switch" (filter and groups) or "new".
	view: "home",
	filter: "",
	// Groups folded by default except "yours"; kept for the session.
	open_groups: new Set(["yours"]),
	// Groups the user expanded past WL_GROUP_ROWS.
	full_groups: new Set(),
	error: "",
	touched: false,
	renaming: false,
	form: {
		mode: "new",
		naming: "auto",
		name: "",
		baseRef: "",
		existing: null,
	},
};
const actionBanner = document.getElementById("action-banner");
const actionBannerText = document.getElementById("action-banner-text");
const actionBannerActions = document.getElementById("action-banner-actions");
const budgetBanner = document.getElementById("budget-banner");
const budgetBannerText = document.getElementById("budget-banner-text");
const budgetBannerActions = document.getElementById("budget-banner-actions");
// The control plane's usage limit status (null: none, or limits are off).
let budgetStatus = null;
// A run was just stopped at the limit: the limit banner shows, even if dismissed.
// `budgetRefusedFor` names the limit and month it happened under; the stop is
// over when either changes (a request was approved, or the month turned over).
let budgetRefused = false;
let budgetRefusedFor = "";
const budgetLimitKey = (status) =>
	status?.enabled ? `${status.limitMicros}|${status.periodStart}` : "";
let budgetDialogHandle;
const budgetAnswers = new Map();
const multitaskIndicator = document.getElementById("multitask-indicator");
const multitaskPopover = document.getElementById("multitask-popover");
const toolCards = new Map();
const pendingChatProcessOutput = new Map();
// Task and askUser have dedicated cards. Their tool results exist for model
// context, not as additional human-facing output. Keep their request IDs
// suppressed for the session, including duplicate live/replay events.
const suppressedToolRequestIds = new Set();
const taskCards = new Map();
const failedChildTaskIds = new Map();
const approvalCards = new Map();
const clarificationCards = new Map();
const diffCards = new Map();
const planCards = new Map();
const summarizedChangeRuns = new Set();
// Optional host features; each one hides its controls until the host says so.
let chatCapabilities = { checkpointPaths: false, midTurnSteering: true };
// Restored turns by run id, and the edits their persisted tool calls made,
// so a reopened chat can rebuild each turn's change summary and plan.
const historyTurnByRun = new Map();
const historyEdits = new Map();
let historyRunId;
// What the run being replayed cost (scheduled-task chats only).
let historyCostUsd;
let historyExtras = { plans: {}, checkpoints: {} };
// Prompts this webview sent, newest last, for ↑ recall in an empty composer.
const promptHistory = [];
let promptHistoryIndex = -1;
const runningTaskIds = new Set();
let taskReconciliationInFlight = false;
let taskReconciliationTimer;
function reconcileRunningTasks() {
	if (!runningTaskIds.size || taskReconciliationInFlight) return;
	taskReconciliationInFlight = true;
	vscode.postMessage({
		type: "reconcileTasks",
		taskIds: [...runningTaskIds],
	});
	// A disconnected host may never reply; allow the next poll to retry.
	taskReconciliationTimer = setTimeout(() => {
		taskReconciliationInFlight = false;
		taskReconciliationTimer = undefined;
	}, 30_000);
}
setInterval(reconcileRunningTasks, 10_000);
let activeRunId;
const backgroundRunIds = new Set();
const recentRunOrder = [];
const queuedRunBoundaries = new Map();
const finishedRunIds = new Set();
let deferredQueuedRunId;
let deferredQueuedEvents = [];
function recordRunStart(runId) {
	if (!runId || recentRunOrder.includes(runId)) return;
	recentRunOrder.push(runId);
	if (recentRunOrder.length > 32) {
		const removed = recentRunOrder.shift();
		queuedRunBoundaries.delete(removed);
		finishedRunIds.delete(removed);
		runRenderStates.delete(removed);
	}
}
let stream;
// Parallel runs share one transcript, but their streamed text and thinking
// must never share a bubble. Swap the render state when an event arrives from
// a different run; the typewriter itself remains shared across all bubbles.
const runRenderStates = new Map();
let renderedRunId;
let currentEventRunId;
function eventKey(id) {
	return currentEventRunId ? `${currentEventRunId}:${id}` : id;
}
function useRunRenderState(runId) {
	if (!runId || renderedRunId === runId) return;
	if (renderedRunId)
		runRenderStates.set(renderedRunId, {
			stream,
			reasoningCard,
			reasoningStartedAt,
		});
	const state = runRenderStates.get(runId);
	stream = state?.stream;
	reasoningCard = state?.reasoningCard;
	reasoningStartedAt = state?.reasoningStartedAt ?? 0;
	renderedRunId = runId;
}
let streamRenderHandle = null;
// Keep the visible response paced while periodically rendering the revealed
// prefix as Markdown. Parsing on every animation frame shifts large cards.
const activeReveals = new Set();

// A provider's own delta chunking is bursty (a handful of tokens arrive,
// then a pause, then a bigger burst) — rendering exactly as it arrives reads
// as stop-and-go no matter how the render itself is batched, since the
// *content* jumps in uneven steps even at a steady frame rate. Decoupling
// reveal speed from arrival speed — buffering everything that's arrived but
// only ever letting it out at a steady character rate — is what actually
// reads as smooth typing; it costs a small, roughly constant lag (capped
// below) rather than lag that grows with the response.
//
// Two more choices worth calling out:
// - The per-frame reveal only advances a character count. Markdown is parsed
//   from the visible prefix on a short throttle, so headings, lists, tables,
//   and fenced code format during streaming without re-tokenizing at 60fps.
// - A big burst (e.g. a whole code block arriving in one chunk, or — as seen
//   with OpenCode, whose own model/provider integration doesn't stream in
//   fine-grained deltas the way the native harness's Responses-API path does
//   — the *entire reply* arriving as one chunk) would otherwise create a
//   multi-second backlog at a natural typing rate. Instantly revealing all
//   of that excess in one DOM update reads as a jarring flash rather than
//   typing, so it's revealed at an accelerated (not instant) pace instead —
//   still visibly animated, just fast enough not to drag a huge burst out at
//   the normal rate.
const TYPEWRITER_CHARS_PER_SECOND = 140;
const TYPEWRITER_MAX_LAG_CHARS = 420;
const TYPEWRITER_CATCHUP_MULTIPLIER = 2;
const LIVE_MARKDOWN_RENDER_MS = 80;

function renderRevealMarkdown(reveal, timestamp, force = false, final = false) {
	const length = reveal.revealedLength ?? 0;
	if (length === reveal.lastRenderedLength) return;
	// Very long answers can be expensive to parse repeatedly. Let them update
	// less often while still rendering their completed Markdown before the end.
	const interval = Math.min(
		400,
		LIVE_MARKDOWN_RENDER_MS + Math.floor(length / 4_000) * 40,
	);
	if (
		!force &&
		reveal.lastMarkdownAt !== undefined &&
		timestamp - reveal.lastMarkdownAt < interval
	)
		return;
	if (!force && !stickToBottom && !nearViewport(reveal.content)) return;
	const visible = reveal.text.slice(0, length);
	if (final) {
		// The last render is done in one piece, exactly as a reopened chat
		// shows it.
		reveal.content.innerHTML = renderMarkdown(visible);
		reveal.stableEl = undefined;
		reveal.streamingCodeNode = undefined;
		reveal.streamingCodeLanguage = undefined;
	} else if (length < 400) {
		// A short text is cheap to render whole.
		const opening = /^[ \t]*```([^\r\n`]*)\r?\n?/.exec(visible);
		const codeStart = opening?.[0].length ?? 0;
		const hasClosingFence =
			opening && /^[ \t]*```\s*$/m.test(visible.slice(codeStart));
		if (opening && !hasClosingFence && reveal.streamingCodeNode?.isConnected) {
			const highlighted = highlightCode(visible.slice(codeStart), opening[1]);
			reveal.streamingCodeNode.innerHTML = highlighted.html;
			if (reveal.streamingCodeLanguage)
				reveal.streamingCodeLanguage.textContent = highlighted.language;
		} else {
			reveal.content.innerHTML = renderMarkdown(visible);
			reveal.stableEl = undefined;
			reveal.streamingCodeNode =
				opening && !hasClosingFence
					? reveal.content.querySelector(".code-block code")
					: undefined;
			reveal.streamingCodeLanguage =
				opening && !hasClosingFence
					? reveal.content.querySelector(".code-header span")
					: undefined;
		}
	} else {
		// While streaming, finished blocks are rendered once and only the open
		// tail is re-rendered, so the cost of an update no longer grows with the
		// length of the answer.
		const boundary = stableMarkdownBoundary(visible);
		if (
			!reveal.stableEl?.isConnected ||
			boundary < (reveal.stableChars ?? 0) ||
			visible.slice(0, reveal.stableChars ?? 0) !== reveal.stableText
		) {
			reveal.content.replaceChildren();
			reveal.stableEl = document.createElement("div");
			reveal.liveEl = document.createElement("div");
			reveal.stableEl.className = "md-stable";
			reveal.liveEl.className = "md-live";
			reveal.content.append(reveal.stableEl, reveal.liveEl);
			reveal.stableChars = 0;
			reveal.stableText = "";
			reveal.streamingCodeNode = undefined;
		}
		if (boundary > reveal.stableChars) {
			reveal.stableEl.insertAdjacentHTML(
				"beforeend",
				renderMarkdown(visible.slice(reveal.stableChars, boundary)),
			);
			reveal.stableChars = boundary;
			reveal.stableText = visible.slice(0, boundary);
		}
		const tail = visible.slice(boundary);
		const opening = /^[ \t]*```([^\r\n`]*)\r?\n?/.exec(tail);
		const codeStart = opening?.[0].length ?? 0;
		const hasClosingFence =
			opening && /^[ \t]*```\s*$/m.test(tail.slice(codeStart));
		if (opening && !hasClosingFence && reveal.streamingCodeNode?.isConnected) {
			const highlighted = highlightCode(tail.slice(codeStart), opening[1]);
			reveal.streamingCodeNode.innerHTML = highlighted.html;
			if (reveal.streamingCodeLanguage)
				reveal.streamingCodeLanguage.textContent = highlighted.language;
		} else {
			reveal.liveEl.innerHTML = renderMarkdown(tail);
			reveal.streamingCodeNode =
				opening && !hasClosingFence
					? reveal.liveEl.querySelector(".code-block code")
					: undefined;
			reveal.streamingCodeLanguage =
				opening && !hasClosingFence
					? reveal.liveEl.querySelector(".code-header span")
					: undefined;
		}
	}
	dropMadeCanvasDuplicates(reveal.content);
	reveal.lastMarkdownAt = timestamp;
	reveal.lastRenderedLength = length;
}

// Advances one reveal by its share of this frame; returns true once it has
// fully caught up (the caller removes it from activeReveals and, if it was
// marked pendingDone, finalizes the run it belonged to).
function advanceReveal(reveal, timestamp) {
	const revealedLength = reveal.revealedLength ?? 0;
	const backlog = reveal.text.length - revealedLength;
	const lastFrameAt = reveal.lastFrameAt ?? timestamp;
	reveal.lastFrameAt = timestamp;
	// Capped, not just floored: `paced` is meant to answer "how much of a
	// frame's worth of typing time just passed", but a long *real* gap since
	// the last frame (a burst of many small updates — e.g. the step/tool
	// markers — keeping the main thread busy long enough to delay
	// requestAnimationFrame, or a big pause between deltas) fed straight into
	// the catchup multiplier below and revealed the entire backlog in one
	// frame — the exact "flash" this whole mechanism exists to prevent, just
	// arrived at through elapsed time instead of chunk size. Reader-perceived
	// smoothness only cares about how much *appears* per frame, never about
	// how long the gap actually was, so that gap is capped the same way a
	// huge single delta already is.
	const elapsedMs = Math.min(100, Math.max(0, timestamp - lastFrameAt));
	const paced = Math.max(
		1,
		Math.round((elapsedMs / 1000) * TYPEWRITER_CHARS_PER_SECOND),
	);
	const revealCount =
		backlog > TYPEWRITER_MAX_LAG_CHARS
			? Math.min(
					backlog - TYPEWRITER_MAX_LAG_CHARS,
					Math.max(1, Math.round(paced * TYPEWRITER_CATCHUP_MULTIPLIER)),
				)
			: Math.min(paced, backlog);
	reveal.revealedLength = revealedLength + revealCount;
	const caughtUp = reveal.revealedLength >= reveal.text.length;
	if (reveal.kind === "assistant") {
		renderRevealMarkdown(
			reveal,
			timestamp,
			caughtUp,
			caughtUp && Boolean(reveal.pendingDone),
		);
	} else if (caughtUp || stickToBottom || nearViewport(reveal.content)) {
		reveal.content.textContent = reveal.text.slice(0, reveal.revealedLength);
	}
	return caughtUp;
}

function runTypewriter(timestamp) {
	streamRenderHandle = null;
	for (const reveal of activeReveals) {
		if (!advanceReveal(reveal, timestamp)) continue;
		activeReveals.delete(reveal);
		if (reveal.pendingDone) {
			const completed = reveal.pendingDone;
			reveal.pendingDone = undefined;
			actionsForMessage(reveal.element, reveal.text, false);
			if (stream === reveal) stream = undefined;
			for (const state of runRenderStates.values())
				if (state.stream === reveal) state.stream = undefined;
			finishRun(completed.usage, completed.runId);
		}
	}
	scrollToLatest();
	if (activeReveals.size > 0) {
		streamRenderHandle = requestAnimationFrame(runTypewriter);
	}
}

function scheduleStreamRender() {
	if (streamRenderHandle !== null) return;
	streamRenderHandle = requestAnimationFrame(runTypewriter);
}

// Finish any visible reasoning text when its card closes or a run stops.
function flushStreamRender() {
	for (const reveal of activeReveals) {
		reveal.revealedLength = reveal.text.length;
		if (reveal.kind === "assistant") {
			renderRevealMarkdown(reveal, 0, true, true);
		} else {
			reveal.content.textContent = reveal.text;
		}
	}
	activeReveals.clear();
	if (streamRenderHandle !== null) {
		cancelAnimationFrame(streamRenderHandle);
		streamRenderHandle = null;
	}
}

// A guess at what the person will say next, shown greyed in the empty
// composer; Tab takes it. Asked for once a run ends, never while one works.
let nextPromptText = "";
let nextPromptRun = "";
function setNextPrompt(text) {
	nextPromptText = text;
	setRunningUI(running);
}

function askForNextPrompt(runId) {
	const turn = runId ? turns.get(runId) : undefined;
	const answer = turn?.body?.textContent?.trim() || "";
	if (!answer) return;
	nextPromptRun = runId || "";
	const asked = [...messages.querySelectorAll(".message.user")].pop();
	vscode.postMessage({
		type: "suggestNextPrompt",
		runId: runId || "",
		request: (asked?.textContent || "").trim().slice(0, 4_000),
		answer: answer.slice(-12_000),
	});
}

// The tail end of a run: settle its work log and meta line (token usage
// lives in the meta line's tooltip), then reset status and the timer.
function finishRun(usage, runId = activeRunId) {
	if (runId && finishedRunIds.has(runId)) return;
	if (runId) finishedRunIds.add(runId);
	renderRunChanges(runId);
	settleTurn(runId, "done", usage);
	releaseDeferredQueuedEvents();
	// A newer queued run may already be active; do not turn off its controls.
	if (runId && activeRunId && runId !== activeRunId) return;
	running = false;
	activeRunId = undefined;
	setRunningUI(false);
	stopRunTimer();
	setBanner("");
	providerRetryNoticeActive = false;
	setStatus(
		failedChildTaskIds.get(runId)?.size
			? "Partial · sub-agent failed"
			: "Complete",
	);
	updateThreadState();
	reconcileRunningTasks();
	setNextPrompt("");
	askForNextPrompt(runId);
}
function releaseDeferredQueuedEvents() {
	if (!deferredQueuedEvents.length) return;
	const deferred = deferredQueuedEvents;
	deferredQueuedEvents = [];
	deferredQueuedRunId = undefined;
	for (const item of deferred) receiveEvent(item.event, item.runId);
}
let reasoningCard;
// How much of the model's thinking to show (hitchquill.chat.thinking): "hidden",
// "folded" (default), "live" (open while it thinks) or "open" (always open).
let thinkingDisplay = "folded";
// How long HitchQuill keeps what the person allowed for another app or browser tab:
// the default (hitchquill.computerUse.grantMinutes). Each chat's own time arrives
// with its approval, and the person can change it there for that chat only.
let appGrantMinutes = 30;
const GRANT_MINUTE_CHOICES = [15, 30, 60, 120, 240, 480];
function grantTimeLabel(minutes) {
	return minutes % 60 === 0
		? `${minutes / 60} hour${minutes === 60 ? "" : "s"}`
		: `${minutes} minutes`;
}
let reasoningStartedAt = 0;
// Thinking text held back until it is long enough to be worth a card.
let reasoningPending = "";
const MIN_THOUGHT_CHARS = 40;
let running = false;
let connectionState = "disconnected";
let providerRetryNoticeActive = false;
let providerRetryMarker;
let composerSettingsReady = false;
let draftSaveTimer;
let suggestState = null;
let suggestRequestSequence = 0;
let suggestDebounceTimer;
let cachedModels = null;
let modelsRequestSequence = 0;
let cachedSkills = [];
vscode.postMessage({ type: "requestSkills", requestId: "init" });

function skillSlashItems(query) {
	return filterSuggestions(
		cachedSkills.map((skill) => ({
			command: `/${skill.id}`,
			label: `/${skill.id}`,
			description: `${skill.name} — ${skill.description}`,
			skillId: skill.id,
		})),
		query,
	);
}

function updateMultitaskIndicator() {
	const count = runningTaskIds.size;
	if (!count) {
		multitaskIndicator.hidden = true;
		setMultitaskPopoverOpen(false);
		return;
	}
	multitaskIndicator.hidden = false;
	multitaskIndicator.textContent = `${count} sub-agent${count === 1 ? "" : "s"} running`;
	multitaskIndicator.title =
		"Click to see what's running, or find the sub-agent cards in this conversation / the Tasks sidebar.";
	if (!multitaskPopover.hidden) renderMultitaskPopover();
}

// The chip only ever said "N background tasks running" with nothing to act
// on — the actual per-task cards could be anywhere in a long, busy
// transcript. Clicking it now opens a small list (same popover pattern as
// the context-usage ring) naming each running subagent, with a button that
// jumps straight to its card instead of making you go hunting for it.
function renderMultitaskPopover() {
	multitaskPopover.replaceChildren();
	if (runningTaskIds.size === 0) {
		const empty = document.createElement("p");
		empty.textContent = "No sub-agents running.";
		multitaskPopover.append(empty);
		return;
	}
	const heading = document.createElement("strong");
	heading.textContent = `${runningTaskIds.size} sub-agent${runningTaskIds.size === 1 ? "" : "s"} running`;
	multitaskPopover.append(heading);
	const list = document.createElement("div");
	list.className = "multitask-popover-list";
	for (const taskId of runningTaskIds) {
		const record = taskCards.get(taskId);
		const row = document.createElement("button");
		row.type = "button";
		row.className = "multitask-popover-item";
		row.textContent = record?.title.textContent || taskId;
		row.addEventListener("click", () => {
			setMultitaskPopoverOpen(false);
			// The card is one of many in a long transcript; open the sub-agent's
			// live output on its own instead of scrolling to it.
			vscode.postMessage({
				type: "viewTask",
				taskId,
				title: record?.title.textContent || taskId,
			});
		});
		list.append(row);
	}
	multitaskPopover.append(list);
}

function setMultitaskPopoverOpen(open) {
	multitaskPopover.hidden = !open;
	multitaskIndicator.setAttribute("aria-expanded", String(open));
	if (open) renderMultitaskPopover();
}

multitaskIndicator.addEventListener("click", () => {
	setMultitaskPopoverOpen(multitaskPopover.hidden);
});
document.addEventListener("click", (event) => {
	if (multitaskPopover.hidden) return;
	if (
		event.target === multitaskIndicator ||
		multitaskIndicator.contains(event.target)
	)
		return;
	if (multitaskPopover.contains(event.target)) return;
	setMultitaskPopoverOpen(false);
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && !multitaskPopover.hidden) {
		setMultitaskPopoverOpen(false);
	}
});
window.addEventListener("blur", () => setMultitaskPopoverOpen(false));

const saved = vscode.getState() || {};
// The live plan pinned above the composer, and whether it is expanded.
let livePlan;
let planPanelExpanded = saved.planPanelExpanded !== false;
let planPanelKey = "";
if (isChatMode(saved.mode)) mode.value = normalizeChatMode(saved.mode);
if (typeof saved.draft === "string") prompt.value = saved.draft;

// How long each command took the last time it ran in this chat, so the live
// status line can say "3:12 of ~6:00". Seeded again from replayed history.
let stepDurations =
	saved.stepDurations && typeof saved.stepDurations.entries === "object"
		? saved.stepDurations
		: { sessionId: saved.sessionId, entries: {} };
let stepDurationSaveTimer;

function stepDurationState() {
	const sessionId = document.body.dataset.sessionId || stepDurations.sessionId;
	// Durations belong to one chat; a webview rebound to another chat starts
	// over (its history replay seeds it again).
	if (
		sessionId &&
		stepDurations.sessionId &&
		stepDurations.sessionId !== sessionId
	)
		stepDurations = { sessionId, entries: {} };
	else stepDurations.sessionId ||= sessionId;
	return stepDurations;
}

function rememberStepDuration(key, ms, at) {
	const state = stepDurationState();
	const entries = recordStepDuration(state.entries, key, ms, at);
	if (entries === state.entries) return;
	state.entries = entries;
	clearTimeout(stepDurationSaveTimer);
	stepDurationSaveTimer = setTimeout(
		() =>
			vscode.setState({
				...(vscode.getState() || {}),
				stepDurations: stepDurationState(),
			}),
		400,
	);
}

function saveState() {
	const state = {
		sessionId: document.body.dataset.sessionId,
		draftId: document.body.dataset.draftId,
		// Which repository the chat lives in, so a chat of another repository
		// (business view) is restored by the manager that owns it.
		repoRoot: document.body.dataset.repoRoot
			? decodeURIComponent(document.body.dataset.repoRoot)
			: undefined,
		mode: mode.value,
		draft: prompt.value,
		stepDurations: stepDurationState(),
		planPanelExpanded,
	};
	vscode.setState(state);
	clearTimeout(draftSaveTimer);
	draftSaveTimer = setTimeout(
		() =>
			vscode.postMessage({
				type: "draftState",
				text: state.draft,
				mode: state.mode,
			}),
		120,
	);
}

// #messages is its own scroll container (see chat.css: body is a flex
// column, #composer is a normal — not fixed/overlaid — flex item after it,
// #messages is the flex:1 region between them). That replaced an earlier
// design where the whole page scrolled and #composer floated on top of it
// via position:fixed with a matching padding-bottom reserved on #messages —
// which needed constant patching (padding drift when the composer's height
// changed, scrollIntoView geometry not knowing about the overlay, nested
// scrollable cards fighting the page's own scroll position) and still had
// the reader's page-level scrollbar covering the whole window instead of
// just the transcript. "Stick to bottom" is tracked from #messages' own
// scroll position instead of the window's.
let stickToBottom = true;
let olderHistoryCursor;
let olderHistoryLoading = false;
let olderHistoryAvailable = false;
let olderHistoryMarker;
function loadOlderHistory() {
	if (!olderHistoryAvailable || olderHistoryLoading) return;
	olderHistoryLoading = true;
	if (olderHistoryMarker)
		olderHistoryMarker.textContent = "Loading earlier messages…";
	vscode.postMessage({
		type: "loadOlderHistory",
		historyCursor: olderHistoryCursor,
	});
}
// The programmatic scroll below fires its own "scroll" event — without this
// guard, that self-triggered event immediately re-ran isNearBottom() and,
// because streamed content keeps growing #messages' height frame to frame,
// it could land just outside the threshold and flip stickToBottom off
// mid-response. That silently broke "stay pinned to the bottom while
// streaming" for exactly the readers who most wanted it (the ones already
// at the bottom).
let autoScrolling = false;
// A turn that narrates before every tool call (see the daemon's system
// prompt) now grows the transcript in much larger, more frequent bursts
// than before — several subagents streaming narration/tool cards
// concurrently can grow #messages by more than the old 120px margin
// between one "scroll" event and the next auto-scroll settling. That was
// enough to occasionally register as "not at the bottom" right after an
// auto-scroll, flipping stickToBottom off for no real reason and making
// the transcript feel like it stopped following along or was fighting the
// reader. Keep the threshold tight so scrolling even slightly upward opts out.
function isNearBottom() {
	return (
		messages.scrollTop + messages.clientHeight >= messages.scrollHeight - 32
	);
}
function updateJumpToLatest() {
	jumpToLatest.hidden = isNearBottom();
}
let lastScrollTop = 0;
messages.addEventListener("scroll", () => {
	const top = messages.scrollTop;
	stickToBottom = nextStickToBottom({
		stick: stickToBottom,
		movedUp: top < lastScrollTop - 1,
		nearBottom: isNearBottom(),
		autoScrolling,
	});
	lastScrollTop = top;
	updateJumpToLatest();
	if (top < 160) loadOlderHistory();
});
// A deliberate upward wheel/trackpad gesture must win immediately, before
// the browser's asynchronous scroll event. Otherwise a streaming delta can
// arrive in that small window and pull the reader straight back down.
messages.addEventListener(
	"wheel",
	(event) => {
		if (event.deltaY < 0) stickToBottom = false;
	},
	{ passive: true },
);
jumpToLatest.addEventListener("click", () => {
	stickToBottom = true;
	autoScrolling = true;
	messages.scrollTop = messages.scrollHeight;
	updateJumpToLatest();
	requestAnimationFrame(() => {
		autoScrolling = false;
	});
});

/** Brings an element into view by scrolling the message list, and nothing
 * else. `scrollIntoView` also scrolls every ancestor, so for a row near the
 * end of the list (which cannot be centred: the list is at its end) it
 * scrolled the page itself, hiding the header and the top of the chat with no
 * way to wheel back. */
function scrollWithinMessages(element, block = "nearest", behavior = "auto") {
	if (!element?.isConnected || !messages.contains(element)) return;
	const box = messages.getBoundingClientRect();
	const rect = element.getBoundingClientRect();
	let top = messages.scrollTop;
	if (block === "start") top += rect.top - box.top;
	else if (block === "center")
		top += rect.top - box.top - (box.height - rect.height) / 2;
	else if (rect.top < box.top) top += rect.top - box.top;
	else if (rect.bottom > box.bottom) top += rect.bottom - box.bottom;
	else return;
	messages.scrollTo({ top: Math.max(0, top), behavior });
}

// Only the message list scrolls. If anything else does (the page, its body),
// put it back: the wheel only moves the list, so a scrolled page stays hidden
// behind the header for good.
document.addEventListener(
	"scroll",
	(event) => {
		const target = event.target;
		if (
			target !== document &&
			target !== document.documentElement &&
			target !== document.body
		)
			return;
		for (const root of [
			document.scrollingElement,
			document.documentElement,
			document.body,
		])
			if (root?.scrollTop) root.scrollTop = 0;
	},
	true,
);

let scrollToLatestPending = false;
function scrollToLatest() {
	if (!stickToBottom) {
		updateJumpToLatest();
		return;
	}
	// Many updates land in one frame; follow once per frame.
	if (scrollToLatestPending) return;
	scrollToLatestPending = true;
	autoScrolling = true;
	requestAnimationFrame(() => {
		scrollToLatestPending = false;
		// The reader may have scrolled up since this was requested.
		if (stickToBottom) messages.scrollTop = messages.scrollHeight;
		lastScrollTop = messages.scrollTop;
		updateJumpToLatest();
		requestAnimationFrame(() => {
			autoScrolling = false;
		});
	});
}

/** Whether a streaming element is near what the reader is looking at. While
 * they read earlier text, the stream below keeps its text but skips the
 * markdown re-parse, which cost more the longer the answer got. */
function nearViewport(element) {
	if (!element?.isConnected) return true;
	const box = element.getBoundingClientRect();
	const view = messages.getBoundingClientRect();
	return box.bottom > view.top - 400 && box.top < view.bottom + 400;
}

function clearEmpty() {
	empty.hidden = true;
}

function setStatus(text, announce = true) {
	status.textContent = text;
	if (announce) document.getElementById("announcer").textContent = text;
}

let runTimerHandle = null;
let runStartedAt = 0;
/** "idle" | "requested" | "forcing": where a press of Stop has got to. */
let stopState = "idle";
let streamedChars = 0;
let runningIndicator = null;
let runningActivity = "Thinking…";
/** The tool call the run is waiting on now, so a slow one can say how long. */
let liveTool;
/** The wait_for card the run sits in, if any: other events (a sub-agent
 * starting beside it) must not take the live line from it. */
let liveWaitRecord;
const WAIT_TOOLTIP =
	"HitchQuill checks on its own, without the model. A message also ends the wait.";

/** Puts the live wait back on the live line; false when there is none. */
function showLiveWait() {
	const record = liveWaitRecord;
	if (!record || record.completed || !record.details?.isConnected) return false;
	record.waitShownClock = waitClock(record);
	setRunningActivity(
		record.waitSentence,
		"running",
		[record.waitDetail, record.waitShownClock].filter(Boolean).join(" · "),
		{ waiting: true, title: record.waitTitle },
	);
	return true;
}

/** Opens a wait's card (and the step group around it) and scrolls to it. */
function revealWaitCard(record) {
	// A wait folded into its background command opens that command's card.
	const details = (record?.watchedRecord || record)?.details;
	if (!details?.isConnected) return;
	for (let node = details; node; node = node.parentElement?.closest("details"))
		node.open = true;
	scrollWithinMessages(details, "center", "smooth");
}

/** "12 of 30 min": how far into its limit a wait is, so a long one reads as
 * bounded, not stuck. */
function waitClock(record) {
	const limit = record.waitTimeoutMs;
	if (!(limit > 0) || !record.startedAt) return "";
	const elapsed = Math.max(0, Date.now() - record.startedAt);
	if (limit < 120_000)
		return `${Math.min(Math.round(elapsed / 1000), limit / 1000)}s of ${Math.round(limit / 1000)}s`;
	const minutes = Math.min(Math.floor(elapsed / 60_000), limit / 60_000);
	return `${minutes} of ${Math.round(limit / 60_000)} min`;
}

/** Moves the wait's clock on, from the run timer, when its text changes. */
function tickLiveWait() {
	const record = liveWaitRecord;
	if (!record || record.completed || runningActivity !== record.waitSentence)
		return;
	if (waitClock(record) !== record.waitShownClock) showLiveWait();
}
const LONG_TOOL_MS = 20_000;

/** The newest line in the chat while a command runs: the command itself,
 * right above the status line (which keeps saying what the step is for). It
 * goes when the step ends, so the log never shows it twice. */
function setLiveCommand(command) {
	const indicator = runningIndicator;
	if (!indicator) return;
	if (!command) {
		indicator.commandRow?.remove();
		indicator.commandRow = null;
		return;
	}
	let row = indicator.commandRow;
	if (!row?.isConnected) {
		row = document.createElement("div");
		row.className = "live-command";
		const prompt = document.createElement("span");
		prompt.className = "live-command-prompt";
		prompt.setAttribute("aria-hidden", "true");
		prompt.textContent = "$";
		const text = document.createElement("code");
		text.className = "live-command-text";
		row.append(prompt, text);
		indicator.element.before(row);
		indicator.commandRow = row;
	}
	const text = row.querySelector(".live-command-text");
	text.textContent = command;
	row.title = command;
}

/** The command a `run` step is executing, on one line: what it is, not only
 * what it is for. A shell wrapper (`bash -c "…"`) shows the script it runs. */
function liveCommandText(request) {
	if (!request || request.tool !== "run" || !request.command) return "";
	const args = Array.isArray(request.args) ? request.args : [];
	const shell = /(^|\/)(ba|z|da|k)?sh$/.test(request.command);
	const text =
		shell && args[0] === "-c" && typeof args[1] === "string"
			? args[1]
			: [request.command, ...args].join(" ");
	return text.replace(/\s+/g, " ").trim().slice(0, 1000);
}

/** A command or tool that has run a while says so, beside what it is, instead
 * of leaving "Thinking…"-like silence. Only while nothing else (an approval, a
 * question) has taken the label. */
function showLongTool() {
	if (!liveTool || runningActivity !== liveTool.sentence) return;
	const elapsed = Date.now() - liveTool.startedAt;
	if (elapsed < LONG_TOOL_MS) return;
	setRunningActivity(
		liveTool.sentence,
		"running",
		`${formatDuration(elapsed)} so far`,
	);
}

/** How long a run can be silent before the status line offers a way out. */
const SLOW_RUN_MS = 45_000;
let slowHintRunId;

/** After a long silence with nothing else to explain it (no command running,
 * no approval or question waiting), say so and offer Stop and a different
 * model, so a stuck run is never an unexplained wait. Shown once per run. */
function showSlowRunHint() {
	const indicator = runningIndicator;
	if (!indicator || !runStartedAt) return;
	// A plan, approval or question waiting for the person is not a stall.
	if (planCards.size > 0 || pendingAttentionCount() > 0) {
		indicator.element.querySelector(".slow-run-hint")?.remove();
		return;
	}
	const quiet =
		!liveTool &&
		(runningActivity === "Thinking…" ||
			runningActivity === "Writing response…") &&
		streamedChars === lastHintStreamedChars;
	if (streamedChars !== lastHintStreamedChars) {
		lastHintStreamedChars = streamedChars;
		lastHintChangeAt = Date.now();
	}
	// Silent since anything last happened: a step, a result, a thought, text.
	// Counting only from the last streamed text (or the start) made a long run
	// of tool calls look stuck the moment the model began thinking again.
	const silentFor =
		Date.now() - Math.max(lastHintChangeAt, runStartedAt, lastProgressAt);
	const existing = indicator.element.querySelector(".slow-run-hint");
	if (!quiet || silentFor < SLOW_RUN_MS) {
		existing?.remove();
		return;
	}
	if (existing) return;
	const hint = document.createElement("span");
	hint.className = "slow-run-hint";
	const text = document.createElement("span");
	text.textContent = "Taking longer than usual.";
	const stop = document.createElement("button");
	stop.type = "button";
	stop.className = "t-btn slow-run-action";
	stop.textContent = "Stop";
	stop.addEventListener("click", pressStop);
	const other = document.createElement("button");
	other.type = "button";
	other.className = "t-btn slow-run-action";
	other.textContent = "Try another model";
	other.addEventListener("click", () => model.click());
	hint.append(text, stop, other);
	indicator.element.append(hint);
	slowHintRunId = activeRunId;
}
let lastHintStreamedChars = 0;
let lastHintChangeAt = 0;
/** When the run last did anything at all (any event for it). */
let lastProgressAt = 0;

// The live status line sits in the running turn's own slot, under its
// latest text, so it always reads as "what this turn is doing now".
function ensureRunningIndicator() {
	const turn = turnFor(activeRunId || currentEventRunId);
	if (runningIndicator?.element.isConnected && runningIndicator.turn === turn)
		return runningIndicator;
	removeRunningIndicator();
	clearEmpty();
	const element = document.createElement("div");
	element.className = "running-indicator";
	const dot = document.createElement("span");
	dot.className = "t-dot";
	dot.dataset.state = "running";
	dot.setAttribute("aria-hidden", "true");
	const label = document.createElement("span");
	label.className = "running-indicator-label";
	label.setAttribute("aria-live", "polite");
	// During a wait, the live line opens the wait's card: the command it
	// polls and what ends it.
	label.addEventListener("click", () => {
		if (label.dataset.waiting !== "true") return;
		revealWaitCard(liveWaitRecord);
	});
	const meta = document.createElement("span");
	meta.className = "running-indicator-meta";
	meta.setAttribute("aria-hidden", "true");
	// Shown only while a running command matches an earlier run of it.
	const progress = document.createElement("span");
	progress.className = "running-indicator-progress";
	progress.setAttribute("aria-hidden", "true");
	progress.hidden = true;
	const fill = document.createElement("span");
	fill.className = "running-indicator-fill";
	progress.append(fill);
	// Ends only the wait the run sits in; the run itself goes on.
	const stopWait = document.createElement("button");
	stopWait.type = "button";
	stopWait.className = "running-indicator-stop-wait";
	stopWait.textContent = "Stop waiting";
	stopWait.title =
		"Stop this wait. The chat keeps going without what it was waiting on.";
	stopWait.hidden = true;
	stopWait.addEventListener("click", () => {
		stopWait.disabled = true;
		stopWait.textContent = "Stopping…";
		vscode.postMessage({ type: "endWait" });
	});
	element.append(dot, label, progress, stopWait, meta);
	turn.live.append(element);
	runningIndicator = {
		element,
		dot,
		label,
		meta,
		progress,
		fill,
		stopWait,
		turn,
	};
	scrollToLatest();
	return runningIndicator;
}

function removeRunningIndicator() {
	runningIndicator?.commandRow?.remove();
	runningIndicator?.element.remove();
	runningIndicator = null;
}

/** `detail` is a quieter second part after the activity ("checks every 30s ·
 * pipeline running"): what a long wait is doing, so it doesn't look hung. */
function setRunningActivity(
	text,
	state = "running",
	detail = "",
	{ waiting = false, title = "" } = {},
) {
	if (currentEventRunId && activeRunId && currentEventRunId !== activeRunId)
		return;
	runningActivity = text;
	if (runningIndicator) {
		runningIndicator.label.title = waiting
			? `${title ? `${title}\n` : ""}Click to see what it checks.`
			: title;
		runningIndicator.label.dataset.waiting = waiting ? "true" : "false";
		const stop = runningIndicator.stopWait;
		if (stop) {
			// Shown only while the run sits in a wait; reset for the next one.
			if (!waiting || stop.hidden) {
				stop.disabled = false;
				stop.textContent = "Stop waiting";
			}
			stop.hidden = !waiting;
		}
		runningIndicator.label.textContent = text;
		if (detail) {
			const extra = document.createElement("span");
			extra.className = "running-indicator-detail";
			extra.textContent = ` · ${detail}`;
			runningIndicator.label.append(extra);
		}
		runningIndicator.dot.dataset.state = state;
		runningIndicator.element.dataset.state = state;
	}
	reportLiveStep();
}

// Tells the host what the run is doing now (and the estimate for this step)
// so the Chats row and grid tile can show "Waiting for build · 3:12 of ~6:00".
function reportLiveStep(clear = false) {
	const step = clear ? undefined : estimatedLiveStep();
	const payload = clear
		? { type: "liveStep" }
		: {
				type: "liveStep",
				label: runningActivity,
				startedAt: step?.startedAt ?? runStartedAt,
				estimateMs: step?.estimateMs,
			};
	const key = JSON.stringify(payload);
	if (key === lastReportedLiveStep) return;
	lastReportedLiveStep = key;
	vscode.postMessage(payload);
}

function startRunTimer() {
	runStartedAt = Date.now();
	streamedChars = 0;
	lastHintStreamedChars = 0;
	lastHintChangeAt = runStartedAt;
	runningActivity = "Thinking…";
	const indicator = ensureRunningIndicator();
	indicator.label.textContent = runningActivity;
	clearInterval(runTimerHandle);
	updateRunTimer();
	runTimerHandle = setInterval(updateRunTimer, 500);
}

function updateRunTimer() {
	tickLiveWait();
	const elapsed = Math.max(0, Date.now() - runStartedAt);
	const seconds = Math.round(elapsed / 1000);
	const tokens = Math.ceil(streamedChars / 4);
	const estimate =
		tokens > 0
			? `~${tokens.toLocaleString("en-US")} visible-text tokens (est.)`
			: "";
	statusTimer.textContent = estimate
		? `${seconds}s · ${estimate}`
		: `${seconds}s`;
	statusTimer.title =
		"Estimated from visible assistant reply text only. Provider-reported input/output, cache, and reasoning usage appears after the run when the provider supplies it.";
	if (runningIndicator) {
		const step = estimatedLiveStep();
		const { progress, fill, meta, element } = runningIndicator;
		if (step) {
			const shown = estimateProgress(
				Date.now() - step.startedAt,
				step.estimateMs,
			);
			meta.textContent = shown.text;
			progress.hidden = false;
			progress.dataset.over = String(shown.over);
			fill.style.transform = `scaleX(${shown.fraction ?? 0})`;
			meta.title = "Based on the last run of this command";
		} else {
			meta.textContent = formatClock(elapsed);
			progress.hidden = true;
			meta.title = estimate
				? `${estimate}. ${statusTimer.title}`
				: statusTimer.title;
		}
		element.title = meta.title;
	}
	showLongTool();
	showSlowRunHint();
	const turn = activeRunId ? turns.get(activeRunId) : undefined;
	if (turn) {
		turn.title.textContent = worklogTitle(turn.state, turnElapsed(turn));
		const now = Date.now();
		for (const step of turn.steps.querySelectorAll(
			'[data-state="running"][data-started-at]',
		)) {
			const result = step.querySelector(":scope > summary > .step-result");
			if (result)
				result.textContent = formatDuration(
					now - Number(step.dataset.startedAt),
				);
		}
	}
	updateThreadState();
}

// Running commands of the foreground run that ran before in this chat.
const liveStepEstimates = new Map();

function estimatedLiveStep() {
	let latest;
	for (const [record, step] of liveStepEstimates) {
		if (record.completed || !record.details?.isConnected) {
			liveStepEstimates.delete(record);
			continue;
		}
		if (record.details.dataset.state !== "running") continue;
		if (!latest || step.startedAt >= latest.startedAt) latest = step;
	}
	return latest;
}

function restartStepClock(record) {
	record.startedAt = Date.now();
	record.details.dataset.startedAt = String(record.startedAt);
	const step = liveStepEstimates.get(record);
	if (step) step.startedAt = record.startedAt;
}

function trackLiveStepEstimate(record) {
	if (currentEventRunId && activeRunId && currentEventRunId !== activeRunId)
		return;
	const estimateMs = stepEstimate(
		stepDurationState().entries,
		record.durationKey,
	);
	if (estimateMs === undefined) return;
	liveStepEstimates.set(record, {
		startedAt: record.startedAt || Date.now(),
		estimateMs,
	});
	updateRunTimer();
	reportLiveStep();
}

function stopRunTimer() {
	liveTool = undefined;
	clearInterval(runTimerHandle);
	runTimerHandle = null;
	liveStepEstimates.clear();
	reportLiveStep(true);
	statusSpinner.hidden = true;
	statusTimer.hidden = true;
	removeRunningIndicator();
}

/** What Send does while a run works, in a word on the button. */
function sendWord() {
	if (chatCapabilities.midTurnSteering === false) return "Queue";
	return chatCapabilities.followUpRouting ? "Send" : "Steer";
}

/** The two ways to send while a run works, as key hints in the composer bar:
 * Enter sends (HitchQuill works out where it goes), Cmd/Ctrl+Enter queues it for
 * after the run. */
function sendKeyHint() {
	const queueKey = IS_MAC ? "⌘↵" : "Ctrl+↵";
	if (chatCapabilities.midTurnSteering === false)
		return `↵ Queue for after this turn`;
	return `↵ Send · ${queueKey} Queue for after this turn`;
}

const sendLabel = document.createElement("span");
sendLabel.className = "send-label";
sendLabel.hidden = true;
send.append(sendLabel);

// Send shows only once there is something to send; Stop only while work
// runs. During a run both can show: Send steers or queues the draft and
// Stop stays available.
function setRunningUI(isRunning) {
	if (typeof syncWorkLocationRunning === "function") syncWorkLocationRunning();
	const hasFollowUp = Boolean(prompt.value.trim()) || pendingImageCount > 0;
	const showSend = hasFollowUp;
	const steers = chatCapabilities.midTurnSteering !== false;
	// The two ways to send are the key hints in Send's title.
	prompt.placeholder = isRunning
		? steers
			? "Add to this run…"
			: "Queue a follow-up for after this run…"
		: mode.value === "Plan"
			? "Describe what to plan first…"
			: (limitPlaceholder(budgetStatus) ??
				(nextPromptText && !prompt.value
					? nextPromptText
					: typeof BUSINESS !== "undefined" && BUSINESS
						? "Ask HitchQuill anything, or ask it to draft something…"
						: "Ask HitchQuill to change, explain, or investigate…"));
	prompt.title =
		!isRunning && nextPromptText && !prompt.value
			? "Press Tab to use this suggestion"
			: "";
	send.hidden = !showSend;
	sendLabel.hidden = !isRunning;
	sendLabel.textContent = isRunning ? sendWord() : "";
	send.classList.toggle("has-label", isRunning);
	send.disabled = connectionState !== "connected" || !composerSettingsReady;
	// Business: sending during an outage arms a send-when-back instead (see submit).
	if (typeof BUSINESS !== "undefined" && BUSINESS) send.disabled = false;
	send.title =
		connectionState !== "connected"
			? "Connect to the HitchQuill daemon to send"
			: composerSettingsReady
				? isRunning
					? sendKeyHint()
					: "Send (Enter)"
				: SETTINGS_LOADING;
	send.setAttribute("aria-disabled", String(send.disabled));
	renderPlanPanel();
	const canStop = isRunning || backgroundRunIds.size > 0;
	cancel.hidden = !canStop;
	cancel.disabled = !canStop;
	// A new run, or none, ends any "stopping" state from the one before.
	if (!isRunning && stopState !== "idle") setStopState("idle");
	if (stopState === "idle")
		cancel.title = isRunning
			? "Stop this chat and its background work (Escape)"
			: "Stop background work";
}

function setBanner(text, kind = "warning", action, details) {
	banner.replaceChildren();
	banner.className = text ? `visible ${kind}` : "";
	banner.setAttribute("role", kind === "error" ? "alert" : "status");
	if (!text) return;
	const label = document.createElement("span");
	label.textContent = text;
	// The long part of a message, folded: the line above says what matters.
	const items = Array.isArray(details)
		? details.filter((item) => typeof item === "string" && item.trim())
		: [];
	if (items.length) {
		const more = document.createElement("details");
		more.className = "banner-details";
		const summary = document.createElement("summary");
		summary.textContent = "Details";
		const list = document.createElement("ul");
		for (const item of items) {
			const row = document.createElement("li");
			row.textContent = item;
			list.append(row);
		}
		more.append(summary, list);
		label.append(more);
	}
	banner.append(label);
	if (action) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "t-btn";
		button.textContent = action.label;
		button.addEventListener("click", () =>
			action.onClick
				? action.onClick()
				: vscode.postMessage({ type: action.type }),
		);
		banner.append(button);
	}
	// Nothing here clears itself: a message that flashes and goes can't be read.
	const dismiss = document.createElement("button");
	dismiss.type = "button";
	dismiss.className = "t-btn banner-dismiss";
	dismiss.textContent = "Dismiss";
	dismiss.addEventListener("click", () => setBanner(""));
	banner.append(dismiss);
}

function updateProviderRetryMarker(message, recovered = false) {
	if (!providerRetryMarker?.element?.isConnected) {
		providerRetryMarker = addMessage("", "provider-retry", { actions: false });
		providerRetryMarker.element.dataset.retryFailure = "";
	}
	const match = message.match(/HTTP (\d{3})/);
	if (match)
		providerRetryMarker.element.dataset.retryFailure = `HTTP ${match[1]}`;
	const failure =
		providerRetryMarker.element.dataset.retryFailure || "Connection error";
	const attempt = message.match(/Retrying \((\d+\/\d+)\)/);
	providerRetryMarker.content.textContent = recovered
		? `${failure} · recovered`
		: `${failure} · retrying${attempt ? ` ${attempt[1]}` : ""}`;
	providerRetryMarker.element.dataset.searchText =
		providerRetryMarker.content.textContent;
}

// Structured provider retry notices count down in the live line:
// "Rate limited by Databricks · retrying in 0:12 (attempt 2 of 5)". The
// matching work-log step keeps the last state once the retry resolves.
let retryCountdownTimer;
let retryNotice;
function startRetryCountdown(event) {
	const delay = Number(event.retryAfterMs);
	retryNotice = {
		...event,
		retryAt: Number.isFinite(delay) ? Date.now() + delay : undefined,
	};
	providerRetryNoticeActive = true;
	if (!providerRetryMarker?.element?.isConnected) {
		providerRetryMarker = addMessage("", "provider-retry", { actions: false });
		providerRetryMarker.element.dataset.retryFailure = "";
	}
	clearInterval(retryCountdownTimer);
	const tick = () => {
		const notice = retryNotice;
		if (!notice) return;
		const text = retryNoticeText(notice);
		if (!text) return;
		setRunningActivity(text);
		if (providerRetryMarker?.element?.isConnected) {
			// The work-log line keeps what happened; the countdown lives in
			// the live line only.
			const attempts = text.match(/\((attempt [^)]*)\)/)?.[1];
			const line = [text.split(" · ")[0], attempts].filter(Boolean).join(" · ");
			providerRetryMarker.content.textContent = line;
			providerRetryMarker.element.dataset.searchText = line;
		}
		if (notice.retryAt && Date.now() >= notice.retryAt) {
			clearInterval(retryCountdownTimer);
			retryCountdownTimer = undefined;
		}
	};
	tick();
	if (retryNotice.retryAt) retryCountdownTimer = setInterval(tick, 1000);
}

function stopRetryCountdown(outcome) {
	clearInterval(retryCountdownTimer);
	retryCountdownTimer = undefined;
	const notice = retryNotice;
	retryNotice = undefined;
	if (!notice || !providerRetryMarker?.element?.isConnected) return;
	const headline = (retryNoticeText({ ...notice, retryAt: 0 }) || "")
		.split(" · ")[0]
		.trim();
	if (outcome && headline) {
		providerRetryMarker.content.textContent = `${headline} · ${outcome}`;
		providerRetryMarker.element.dataset.searchText =
			providerRetryMarker.content.textContent;
	}
}

// ---------- Usage limit ----------
// The person's limit is not shown while they work. At the first warning, the
// second and the limit, one strip above the text box says so, with a Request
// usage button and Dismiss (not at the limit: that one stays). The wording and the rules come from the control
// plane's status (budget-ui.mjs); nothing here computes a percent.
function renderBudgetBanner() {
	if (!budgetBanner) return;
	const model = bannerFor(budgetStatus, { refused: budgetRefused });
	// The text box says why a run will not start while the limit is reached.
	if (!running) setRunningUI(false);
	if (!model) {
		budgetBanner.hidden = true;
		return;
	}
	budgetBanner.dataset.tone = model.tone;
	budgetBanner.setAttribute(
		"role",
		model.tone === "limit" ? "alert" : "status",
	);
	budgetBannerText.textContent = model.text;
	budgetBannerActions.replaceChildren();
	if (model.canRequest) {
		const request = document.createElement("button");
		request.type = "button";
		request.className = "t-btn t-primary";
		request.textContent = "Request usage";
		request.addEventListener("click", openBudgetRequest);
		budgetBannerActions.append(request);
	}
	// The at-limit banner stays until the limit is lifted or the month turns over.
	if (model.dismissible) {
		const dismiss = document.createElement("button");
		dismiss.type = "button";
		dismiss.className = "t-btn";
		dismiss.textContent = "Dismiss";
		dismiss.addEventListener("click", () => {
			vscode.postMessage({ type: "budgetDismiss", level: model.level });
			budgetStatus = { ...budgetStatus, dismissed: true };
			budgetRefused = false;
			renderBudgetBanner();
		});
		budgetBannerActions.append(dismiss);
	}
	budgetBanner.hidden = false;
}

function openBudgetRequest() {
	if (!budgetStatus?.enabled) return;
	budgetDialogHandle?.close();
	budgetDialogHandle = openBudgetDialog({
		status: budgetStatus,
		reason: defaultReason(threadTitle?.textContent),
		send: (input) =>
			new Promise((resolve) => {
				const requestId = crypto.randomUUID();
				const timer = setTimeout(() => {
					budgetAnswers.delete(requestId);
					resolve({ status: 0, body: {} });
				}, 20_000);
				budgetAnswers.set(requestId, (result) => {
					clearTimeout(timer);
					resolve(result);
				});
				vscode.postMessage({ type: "budgetRequest", requestId, ...input });
			}),
		onClose: () => {
			budgetDialogHandle = undefined;
		},
	});
}

// A small suggestion strip above the composer — used for "switch to Plan
// mode?" / "plan saved, switch to Agent to build it?" prompts. Distinct from
// `banner` (connection/provider status) since those can be showing at the
// same time as a mode suggestion.
function showActionBanner(text, buttons) {
	actionBannerText.textContent = text;
	actionBannerActions.replaceChildren();
	for (const button of buttons) {
		const el = document.createElement("button");
		el.type = "button";
		el.className = button.primary ? "t-btn t-primary" : "t-btn";
		el.textContent = button.label;
		el.addEventListener("click", () => {
			hideActionBanner();
			button.onClick();
		});
		actionBannerActions.append(el);
	}
	actionBanner.hidden = false;
}

function hideActionBanner() {
	actionBanner.hidden = true;
	actionBannerText.textContent = "";
	actionBannerActions.replaceChildren();
}

// Fork/Side chat operate on the whole thread and already have toolbar-level
// buttons (#fork, #side-chat); repeating them on every single message row was
// pure clutter. Per-message actions are now just what Claude Code/Cursor show:
// Edit (+ implicit resend) on the user's own messages, Retry + Copy on
// assistant replies.
const ACTION_ICONS = { Edit: "edit", Copy: "copy", Retry: "refresh" };

// "Retry" on an assistant reply means "run this turn again", which means
// resending the user prompt that produced it -- not the assistant's own
// answer text back to itself as a new prompt. The DOM is already in
// transcript order, so the nearest preceding .message.user sibling's own
// stored text (see addMessage()'s dataset.searchText) is that prompt,
// without needing to separately track or pass it down from wherever this
// bubble was created (a live stream, or history replay).
function precedingUserPromptText(element) {
	return precedingUserPrompt(element)?.dataset.searchText || "";
}

function precedingUserPrompt(element) {
	// Replies live inside their turn; the prompt is the turn's previous sibling.
	let node = (element.closest?.(".turn") ?? element).previousElementSibling;
	while (node) {
		if (node.classList.contains("message") && node.classList.contains("user"))
			return node;
		node = node.previousElementSibling;
	}
	return undefined;
}

/** Files the turns after `promptElement` changed (what "rewind code" undoes). */
function changedPathsAfter(promptElement) {
	const paths = new Set();
	for (
		let node = promptElement?.nextElementSibling;
		node;
		node = node.nextElementSibling
	) {
		for (const path of node.turnRecord?.changedPaths || []) paths.add(path);
	}
	return paths;
}

function postRewind(messageId, restoreCode, text = "") {
	setStatus(restoreCode ? "Rewinding the chat and files…" : "Rewinding…");
	vscode.postMessage({
		type: "rewind",
		messageId,
		restoreCode,
		text,
		mode: mode.value,
	});
}

// An inline confirmation under a prompt, for rewinds the person starts.
// Choices are buttons; Escape or Cancel closes it without doing anything.
function showRewindConfirm(anchor, { heading, detail, choices, icon: glyph }) {
	messages.querySelector(".rewind-confirm")?.remove();
	const box = document.createElement("section");
	box.className = "rewind-confirm";
	box.setAttribute("role", "group");
	box.setAttribute("aria-label", heading);
	const title = document.createElement("h3");
	title.className = "rewind-confirm-title";
	title.append(icon(glyph || "undo", { size: "sm" }), heading);
	const note = document.createElement("p");
	note.className = "rewind-confirm-detail";
	note.textContent = detail;
	const actions = document.createElement("div");
	actions.className = "card-actions";
	const close = () => {
		box.remove();
		anchor?.focus?.();
	};
	for (const choice of choices) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = choice.primary ? "t-btn t-primary" : "t-btn";
		button.textContent = choice.label;
		if (choice.title) button.title = choice.title;
		button.addEventListener("click", () => {
			box.remove();
			choice.onClick();
		});
		actions.append(button);
	}
	const cancel = document.createElement("button");
	cancel.type = "button";
	cancel.className = "t-btn t-ghost";
	cancel.textContent = "Cancel";
	cancel.addEventListener("click", close);
	actions.append(cancel);
	box.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		close();
	});
	box.append(title, note, actions);
	anchor.after(box);
	actions.querySelector("button")?.focus();
	scrollWithinMessages(box, "nearest");
	return box;
}

/** Retry a turn: rewind the conversation to its prompt, then send that
 * prompt again. A turn that changed files asks whether to undo them too. */
function retryTurn(element) {
	const promptElement = precedingUserPrompt(element);
	const text = promptElement?.dataset.searchText || "";
	if (!promptElement || !text) {
		setBanner("There's no earlier prompt to retry. Send it again below.");
		return;
	}
	const messageId = promptElement.dataset.messageId;
	if (!messageId) {
		vscode.postMessage({
			type: "prompt",
			requestId: crypto.randomUUID(),
			text,
			mode: mode.value,
		});
		return;
	}
	const changed = changedPathsAfter(promptElement);
	if (!changed.size) {
		postRewind(messageId, false, text);
		return;
	}
	const anchor = element.closest?.(".turn") ?? element;
	showRewindConfirm(anchor, {
		heading: "Retry this turn?",
		detail: `It changed ${changed.size.toLocaleString("en-US")} file${changed.size === 1 ? "" : "s"}. HitchQuill can undo those changes before it tries again.`,
		choices: [
			{
				label: "Undo changes and retry",
				primary: true,
				onClick: () => postRewind(messageId, true, text),
			},
			{
				label: "Keep changes and retry",
				onClick: () => postRewind(messageId, false, text),
			},
		],
	});
}

function actionsForMessage(element, text, user, messageId) {
	const actions = document.createElement("div");
	actions.className = "message-actions";
	const choices = user ? ["Edit", "Copy"] : ["Retry", "Copy"];
	const retryText = user ? text : precedingUserPromptText(element) || text;
	for (const label of choices) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "t-icon-btn";
		button.innerHTML = iconSvg(ACTION_ICONS[label] || "info", { size: "sm" });
		button.title = label;
		button.setAttribute("aria-label", label);
		button.addEventListener("click", () => {
			if (label === "Copy") vscode.postMessage({ type: "copy", text });
			if (label === "Retry") {
				if (precedingUserPrompt(element)) retryTurn(element);
				else
					vscode.postMessage({
						type: "prompt",
						requestId: crypto.randomUUID(),
						text: retryText,
						mode: mode.value,
					});
			}
			if (label === "Edit") beginEditMessage(element, text, messageId);
		});
		actions.append(button);
	}
	element.append(actions);
}

function beginEditMessage(element, text, messageId) {
	const content = element.querySelector(":scope > div");
	if (!content || element.dataset.editing) return;
	element.dataset.editing = "true";
	const original = content.textContent;
	const actionsRow = element.querySelector(".message-actions");
	const textarea = document.createElement("textarea");
	textarea.className = "edit-textarea";
	textarea.value = original;
	textarea.setAttribute("aria-label", "Edit this message");
	const controls = document.createElement("div");
	controls.className = "edit-controls";
	// Editing a past prompt rewinds the chat to just before it, then sends the
	// edited text, so later replies leave the model's context. When later
	// turns changed files, the person can rewind those files as well.
	const isLatest = !element.nextElementSibling?.nextElementSibling;
	const changed = changedPathsAfter(element);
	const save = document.createElement("button");
	save.type = "button";
	save.className = "t-btn t-primary";
	save.textContent = messageId
		? isLatest
			? "Send edit"
			: "Rewind conversation & send"
		: "Save & submit";
	save.title = messageId
		? "Removes this message and everything after it from the chat, then sends the edited text"
		: "Sends the edited text as a new message";
	const saveWithCode = document.createElement("button");
	saveWithCode.type = "button";
	saveWithCode.className = "t-btn";
	saveWithCode.textContent = "Rewind conversation and code & send";
	saveWithCode.title = `Also restores ${changed.size.toLocaleString("en-US")} file${changed.size === 1 ? "" : "s"} changed after this message`;
	saveWithCode.hidden = !messageId || changed.size === 0;
	const cancel = document.createElement("button");
	cancel.type = "button";
	cancel.className = "t-btn t-ghost";
	cancel.textContent = "Cancel";
	controls.append(save, saveWithCode, cancel);
	content.replaceWith(textarea);
	if (actionsRow) actionsRow.hidden = true;
	textarea.focus();
	textarea.setSelectionRange(textarea.value.length, textarea.value.length);
	textarea.after(controls);
	function finish() {
		delete element.dataset.editing;
		if (actionsRow) actionsRow.hidden = false;
	}
	function restore() {
		textarea.replaceWith(content);
		controls.remove();
		finish();
	}
	cancel.addEventListener("click", restore);
	textarea.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			restore();
		} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			save.click();
		}
	});
	const submitEdit = (restoreCode) => {
		const edited = textarea.value.trim();
		if (!edited || (edited === original && !messageId)) {
			restore();
			return;
		}
		content.textContent = edited;
		restore();
		if (messageId) {
			postRewind(messageId, restoreCode, edited);
			return;
		}
		// A message without a durable id (an offline draft echo) cannot be
		// rewound to; send the edit as a follow-up instead.
		vscode.postMessage({
			type: "prompt",
			requestId: crypto.randomUUID(),
			text: edited,
			mode: mode.value,
		});
	};
	save.addEventListener("click", () => submitEdit(false));
	saveWithCode.addEventListener("click", () => submitEdit(true));
}

function renderMessageContext(element, context, contextBudget) {
	const before = element.querySelector(".message-actions");
	if (context?.length) {
		const list = document.createElement("div");
		list.className = "context-list";
		list.setAttribute("aria-label", "Attached context");
		for (const item of contextLabels(context)) {
			const chip = document.createElement("span");
			chip.className = "context-chip";
			chip.textContent = `${item.kind} · ${item.path}`;
			chip.title = contextTitle(item);
			chip.dataset.sensitivity = item.sensitivity;
			list.append(chip);
		}
		element.insertBefore(list, before);
	}
	// Skip the line entirely when nothing was actually attached — "Attached
	// context: 0 / 16,000 tokens" on every message is just noise (neither
	// Cursor nor Claude Code show token accounting when there's nothing to
	// account for); it's only useful once there's real content or omissions
	// to disclose.
	const hasBudgetToShow =
		contextBudget &&
		(Number(contextBudget.estimatedTokens) > 0 ||
			(contextBudget.omitted || []).length > 0);
	if (hasBudgetToShow) {
		const budget = document.createElement("div");
		budget.className = "context-budget";
		budget.textContent = contextBudgetLabel(contextBudget);
		budget.title = (contextBudget.omitted || [])
			.map(
				(item) =>
					`${item.reason}: ${Number(item.estimatedTokens || 0).toLocaleString("en-US")} tokens`,
			)
			.join("\n");
		element.insertBefore(budget, before);
	}
}

// The instruction the daemon sends to continue a stopped turn is for the
// model, not the reader. Whatever path delivers it (live event, queue,
// history), it shows as the same short marker the Resume click adds.
const RESUME_PROMPT =
	/^(Resume the stopped turn:|Try my previous request again, keeping what the stopped attempt)/;

// An orchestrator is woken about every 30 seconds with its children's status.
// That prompt is for the model: it reads as one muted line, and a check-in the
// orchestrator answered with "No change." is folded away (see tidyCheckins).
const CHECKIN_PROMPT = /^Automatic check-in on your child chats\./;
// Sent to the chat that started an orchestration when it finishes: a marker,
// then the chat's own reply to the person.
const ORCHESTRATION_DONE_PROMPT =
	/^The orchestration you started has finished\./;

/**
 * Keep the parent chat readable while children run: a check-in answered "No
 * change." disappears (with its reply), except the latest, which stays as one
 * line saying the children were last checked then.
 */
function tidyCheckins() {
	const found = [
		...messages.querySelectorAll(".message.checkin, .message.assistant"),
	];
	const quiet = [];
	found.forEach((node, index) => {
		if (!node.classList.contains("checkin")) return;
		const reply = found[index + 1];
		const text = reply?.classList.contains("assistant")
			? (reply.dataset.searchText || reply.textContent || "").trim()
			: "";
		node.hidden = false;
		if (reply?.classList.contains("assistant")) reply.hidden = false;
		if (/^no change\.?$/i.test(text)) quiet.push({ node, reply });
		else if (reply?.classList.contains("assistant"))
			node.dataset.answered = "1";
	});
	// The container to hide: the turn the message sits in, when it has no
	// other content than these.
	const holder = (node) => {
		const turn = node.closest(".turn");
		return turn && turn.querySelectorAll(".message").length <= 2 ? turn : node;
	};
	quiet.forEach(({ node, reply }, index) => {
		const last = index === quiet.length - 1;
		holder(reply).hidden = true;
		if (!last) holder(node).hidden = true;
	});
}

function addMessage(text, kind = "assistant", options = {}) {
	if (kind === "user" && ORCHESTRATION_DONE_PROMPT.test(String(text))) {
		return addMessage("The orchestration finished.", "checkin", {
			...options,
			actions: false,
			label: "Orchestration finished",
			context: undefined,
		});
	}
	if (kind === "user" && CHECKIN_PROMPT.test(String(text))) {
		return addMessage("Checked on the children.", "checkin", {
			...options,
			actions: false,
			label: "Check-in on the children",
			context: undefined,
		});
	}
	if (kind === "user" && RESUME_PROMPT.test(String(text))) {
		const retry = String(text).startsWith("Try my previous request");
		const last = messages.lastElementChild;
		if (last?.classList.contains("resume")) {
			// The Resume click already put its marker here; adopt the id.
			if (options.id && !last.dataset.messageId)
				last.dataset.messageId = options.id;
			return { element: last, content: last.firstElementChild, text };
		}
		return addMessage(
			retry
				? "Retrying, keeping what was already done."
				: "Resuming from where it stopped.",
			"resume",
			{ ...options, actions: false, label: "Resumed turn", context: undefined },
		);
	}
	clearEmpty();
	const element = document.createElement("article");
	element.className = `message ${kind}`;
	element.dataset.messageId = options.id || "";
	element.dataset.searchText = text;
	element.dataset.createdAt = String(options.createdAt || Date.now());
	if (options.dispatchFailed) element.dataset.dispatchFailed = "true";
	element.setAttribute("aria-label", options.label || `${kind} message`);
	const content = document.createElement("div");
	if (kind === "assistant" || kind === "task-report") {
		content.className = "markdown";
		content.innerHTML = renderMarkdown(text);
	} else {
		content.textContent = text;
	}
	element.append(content);
	// A long prompt scrolls inside its bubble (see chat.css): make that
	// reachable from the keyboard, and say what it is.
	if (kind === "user")
		requestAnimationFrame(() => {
			if (content.scrollHeight <= content.clientHeight + 1) return;
			content.tabIndex = 0;
			content.setAttribute("role", "region");
			content.setAttribute("aria-label", "Your message (scrolls)");
		});
	if (options.images?.length) {
		const gallery = document.createElement("div");
		gallery.className = "message-images";
		for (const image of options.images) {
			const thumb = document.createElement("img");
			thumb.className = "message-image-thumb";
			thumb.alt = image.name || "Attached image";
			thumb.title = "Click to view full size";
			thumb.dataset.imageName = image.name || "Attached image";
			thumb.src = `data:${image.mimeType};base64,${image.dataBase64}`;
			gallery.append(thumb);
		}
		element.append(gallery);
	}
	renderMessageContext(element, options.context, options.contextBudget);
	if (options.actions !== false)
		actionsForMessage(element, text, kind === "user", options.id);
	if (kind === "error") appendErrorActions(element);
	// Resume / Retry belong to the newest failure only: once anything newer
	// is in the transcript (a new prompt, a resumed turn, a later error) the
	// older buttons would act on a turn that is no longer the last one.
	dismissErrorActions(element);
	appendMessageTime(element);
	placeMessage(element, kind);
	scrollToLatest();
	return { element, content, text };
}

// ---- Starting a cloud task: everything it asks and says is in the chat ----

/** One line with a spinner, until the task has started: what it is doing now. */
let cloudProgressRow;
function setCloudProgress(text) {
	if (!text) {
		cloudProgressRow?.remove();
		cloudProgressRow = undefined;
		return;
	}
	if (!cloudProgressRow?.isConnected) {
		clearEmpty();
		cloudProgressRow = document.createElement("article");
		cloudProgressRow.className = "message cloud-progress";
		cloudProgressRow.setAttribute("role", "status");
		const dot = document.createElement("span");
		dot.className = "cloud-progress-dot";
		dot.setAttribute("aria-hidden", "true");
		const label = document.createElement("span");
		label.className = "cloud-progress-text";
		cloudProgressRow.append(dot, label);
		messages.append(cloudProgressRow);
	}
	cloudProgressRow.querySelector(".cloud-progress-text").textContent =
		`${text}…`;
	scrollToLatest();
}

/** A question asked in the chat: a title, the options as buttons, and a way out.
 * Once answered it becomes one line saying what was chosen. */
function addCloudQuestion({
	title,
	question,
	options,
	answer,
	cancel: allowCancel = true,
	code = false,
}) {
	setCloudProgress("");
	clearEmpty();
	const card = document.createElement("article");
	card.className = "message cloud-question";
	card.setAttribute("role", "group");
	card.setAttribute("aria-label", title);
	const heading = document.createElement("div");
	heading.className = "cloud-question-title";
	heading.textContent = title;
	card.append(heading);
	if (question) {
		const ask = document.createElement("div");
		ask.className = `cloud-question-ask${code ? " cloud-question-code" : ""}`;
		ask.textContent = question;
		card.append(ask);
	}
	const list = document.createElement("div");
	list.className = "cloud-question-options";
	const settle = (summary) => {
		card.replaceChildren();
		card.classList.add("answered");
		const line = document.createElement("div");
		line.className = "cloud-question-answer";
		line.textContent = summary;
		card.append(line);
	};
	for (const option of options) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = `cloud-question-option${option.primary ? " primary" : ""}`;
		const label = document.createElement("span");
		label.className = "cloud-question-option-label";
		label.textContent = option.label;
		button.append(label);
		if (option.description) {
			const detail = document.createElement("span");
			detail.className = "cloud-question-option-detail";
			detail.textContent = option.description;
			button.append(detail);
		}
		button.addEventListener("click", () => {
			settle(option.label);
			answer(option.value);
		});
		list.append(button);
	}
	card.append(list);
	if (allowCancel) {
		const cancel = document.createElement("button");
		cancel.type = "button";
		cancel.className = "t-btn cloud-question-cancel";
		cancel.textContent = "Cancel";
		cancel.addEventListener("click", () => {
			settle("Cancelled");
			answer(undefined);
		});
		card.append(cancel);
	}
	messages.append(card);
	scrollToLatest();
	card.querySelector("button")?.focus({ preventScroll: true });
	return { settle };
}

/** The cards asking about a cloud task's request for approval, by request. */
const cloudApprovalCards = new Map();

/** What the person typed after /cloud, read for display: the flags become
 * chips, the first paragraph a summary, and the rest folds away, rendered. */
function addCloudPrompt(text, options = {}) {
	const match = /^\/cloud\s+([\s\S]*)$/.exec(text);
	let rest = match ? match[1] : text;
	const chips = [];
	for (;;) {
		const flag = /^--(budget|model)\s+(\S+)\s*/.exec(rest);
		if (!flag) break;
		chips.push(flag[1] === "budget" ? `$${flag[2]} limit` : `model ${flag[2]}`);
		rest = rest.slice(flag[0].length);
	}
	const body = rest.trim();
	clearEmpty();
	const card = document.createElement("article");
	card.className = "message cloud-prompt";
	card.dataset.messageId = options.id || "";
	card.dataset.searchText = text;
	card.dataset.createdAt = String(options.createdAt || Date.now());
	card.setAttribute("aria-label", "Cloud task prompt");
	const head = document.createElement("div");
	head.className = "cloud-prompt-head";
	const label = document.createElement("span");
	label.className = "cloud-prompt-label";
	label.textContent = "Cloud task";
	head.append(label);
	for (const chip of chips) {
		const tag = document.createElement("span");
		tag.className = "cloud-prompt-chip";
		tag.textContent = chip;
		head.append(tag);
	}
	card.append(head);
	const paragraphs = body.split(/\n\s*\n/);
	const summary = document.createElement("div");
	summary.className = "cloud-prompt-summary";
	summary.textContent = paragraphs[0] || "";
	card.append(summary);
	if (paragraphs.length > 1) {
		const more = document.createElement("details");
		more.className = "cloud-prompt-more";
		const toggle = document.createElement("summary");
		toggle.textContent = "Show full prompt";
		const full = document.createElement("div");
		full.className = "markdown cloud-prompt-full";
		more.addEventListener("toggle", () => {
			if (more.open && !full.firstChild) full.innerHTML = renderMarkdown(body);
		});
		more.append(toggle, full);
		card.append(more);
	}
	messages.append(card);
	scrollToLatest();
	return card;
}

// Prompts are top-level; everything the assistant produces belongs to a turn.
// Text lands in the turn body (the readable answer) until a later step pushes
// it into the work log as narration.
function placeMessage(element, kind) {
	// A resume marker sits between the stopped turn and the turn that
	// continues it, so both keep their own work log.
	if (kind === "user" || kind === "resume") {
		messages.append(element);
		return;
	}
	const turn = turnFor();
	if (kind === "assistant") {
		settleNarration(turn);
		turn.body.append(element);
		touchTurn(turn);
	} else if (
		kind === "task-report" ||
		kind === "provider-retry" ||
		kind === "tool" ||
		kind === "steer"
	) {
		element.dataset.stepKind =
			kind === "tool" ? "tool" : kind === "steer" ? "steer" : "note";
		addStep(element, turn);
	} else {
		turn.footer.append(element);
		touchTurn(turn);
	}
}

/** Continue a stopped turn with everything it already did. Nothing is
 * rewound: the stopped turn and its work log stay where they are. */
function resumeStoppedTurn(element, intent = "resume") {
	const runId = element?.closest?.(".turn")?.dataset.runId || undefined;
	dismissErrorActions();
	addMessage(
		intent === "retry"
			? "Retrying, keeping what was already done."
			: "Resuming from where it stopped.",
		"resume",
		{ actions: false, label: "Resumed turn" },
	);
	vscode.postMessage({ type: "resume", intent, runId });
}

// Retry keeps the stopped turn's work by default; starting over (a rewind
// to the prompt) is the explicit second choice.
function showRetryChoices(element) {
	const anchor = element.closest?.(".turn") ?? element;
	showRewindConfirm(anchor, {
		heading: "Retry this turn?",
		icon: "refresh",
		detail:
			"Retry with what was done keeps the steps above and asks again. Start this turn over removes them and sends the prompt again.",
		choices: [
			{
				label: "Retry with what was done",
				primary: true,
				onClick: () => resumeStoppedTurn(element, "retry"),
			},
			{
				label: "Start this turn over",
				onClick: () => retryTurn(element),
			},
		],
	});
}

/** Removes Resume / Retry from every failed turn except `keep`. */
function dismissErrorActions(keep) {
	for (const actions of messages.querySelectorAll(".error-actions"))
		if (actions.closest(".message") !== keep) actions.remove();
}

function resumeButton(element) {
	const resume = document.createElement("button");
	resume.type = "button";
	resume.className = "t-btn t-primary";
	resume.append(icon("play", { size: "sm" }), BUSINESS ? "Continue" : "Resume");
	resume.title = BUSINESS
		? "Pick up this reply where it stopped"
		: "Continue this turn from where it stopped";
	resume.addEventListener("click", () => resumeStoppedTurn(element));
	return resume;
}

/** Resume alone, under a stop or an interruption notice. */
function appendResumeAction(element) {
	const actions = document.createElement("div");
	actions.className = "error-actions";
	actions.append(resumeButton(element));
	element.append(actions);
}

function appendErrorActions(element) {
	const actions = document.createElement("div");
	actions.className = "error-actions";
	if (element.dataset.dispatchFailed === "true") {
		const retry = document.createElement("button");
		retry.type = "button";
		retry.className = "t-btn t-primary";
		retry.textContent = "Retry sending";
		retry.addEventListener("click", () => {
			const messageId = precedingUserPrompt(element)?.dataset.messageId;
			if (messageId) vscode.postMessage({ type: "retryDispatch", messageId });
		});
		actions.append(retry);
		element.append(actions);
		return;
	}
	const resume = resumeButton(element);
	const retry = document.createElement("button");
	retry.type = "button";
	retry.className = "t-btn";
	retry.append(icon("refresh", { size: "sm" }), "Retry");
	retry.setAttribute("aria-haspopup", "true");
	retry.addEventListener("click", () => showRetryChoices(element));
	const setup = document.createElement("button");
	setup.type = "button";
	setup.className = "t-btn t-ghost";
	setup.textContent = "Provider setup";
	setup.title = "Check the model provider if this keeps failing";
	setup.addEventListener("click", () =>
		vscode.postMessage({ type: "provider" }),
	);
	// A business user has no provider to set up; if a run keeps failing,
	// restarting HitchQuill is the one thing that can help.
	actions.append(
		resume,
		retry,
		BUSINESS ? restartHitchQuillButton(actions) : setup,
	);
	element.append(actions);
}

/** Plain "Restart HitchQuill" for a failed or interrupted run: restarts the
 * background service the same way the connection note does, and says so. */
function restartHitchQuillButton(host) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "t-btn t-ghost";
	button.textContent = "Restart HitchQuill";
	button.title = "Restart HitchQuill. Your chats are safe.";
	button.addEventListener("click", () => {
		if (button.disabled) return;
		button.disabled = true;
		button.textContent = "Restarting…";
		vscode.postMessage({ type: "restartHitchQuill" });
		const note = document.createElement("div");
		note.className = "restart-note";
		note.setAttribute("role", "status");
		note.textContent = "Restarting HitchQuill…";
		host.after(note);
		pendingRestart = { button, note };
	});
	return button;
}

/** The Restart HitchQuill button that was just pressed, waiting for the answer. */
let pendingRestart;

/** What the restart actually did: say so, and let the person try again if it
 * was declined or failed. */
function finishRestart(state, stopped) {
	const waiting = pendingRestart;
	pendingRestart = undefined;
	if (!waiting) return;
	const { button, note } = waiting;
	if (state === "restarted") {
		button.textContent = "Restarted";
		note.textContent =
			stopped > 0
				? `HitchQuill restarted. ${stopped} other chat ${stopped === 1 ? "run was" : "runs were"} stopped; use Continue in ${stopped === 1 ? "that chat" : "those chats"}. Try Continue here in a few seconds.`
				: "HitchQuill restarted. Nothing else was running. Try Continue again in a few seconds.";
		return;
	}
	button.disabled = false;
	button.textContent = "Restart HitchQuill";
	note.textContent =
		state === "cancelled"
			? "Not restarted. Other chats are still running."
			: "HitchQuill could not restart. Try again, or quit and reopen the app.";
}

function setQueuedMessageStatus(messageId, status) {
	if (!messageId) return;
	const element = messages.querySelector(
		`.message.user[data-message-id="${CSS.escape(messageId)}"]`,
	);
	if (!element) return;
	let badge = element.querySelector(":scope > .queued-message-status");
	if (!status) {
		badge?.remove();
		element.setAttribute("aria-label", "user message");
		return;
	}
	if (!badge) {
		badge = document.createElement("span");
		badge.className = "queued-message-status";
		element.append(badge);
	}
	badge.textContent = status;
	element.setAttribute("aria-label", `user message, ${status}`);
}

function appendMessageTime(element) {
	const time = document.createElement("span");
	time.className = "message-time";
	time.textContent = formatRelativeTime(Number(element.dataset.createdAt));
	element.append(time);
}

function refreshMessageTimes() {
	for (const element of messages.querySelectorAll(
		".message[data-created-at]",
	)) {
		const time = element.querySelector(".message-time");
		if (!time) continue;
		time.textContent = formatRelativeTime(Number(element.dataset.createdAt));
	}
	for (const time of messages.querySelectorAll(".rel-time[data-created-at]"))
		time.textContent = formatRelativeTime(Number(time.dataset.createdAt));
}

setInterval(refreshMessageTimes, 30_000);

// ---------------------------------------------------------------------------
// Turns and work logs
//
// Each assistant turn is one <section class="turn">: a collapsible work log
// (tool steps, narration, sub-agents, diffs, checkpoints), the answer, the
// live status line, anything waiting on the person (approvals, questions),
// then a footer (changes, artifacts, errors) and a quiet meta line. Live
// events key turns by run id; replayed history (which has no run ids) opens a
// new turn after each prompt.
const turns = new Map();
let turnSequence = 0;
// createdAt of the history item being replayed, so restored turns can say
// how long they took.
let historyTimestamp;
// Model id of the run the replayed item belongs to (the host looks it up
// from the session's runs), so restored turns name their model too.
let historyModel;
let lastRunOutcome = "idle";
let currentModelName = "";
let currentEffortLabel = "";

function turnFor(runId = currentEventRunId) {
	if (runId) {
		const existing = turns.get(runId);
		if (existing?.element.isConnected) return existing;
		const turn = createTurn(runId);
		turns.set(runId, turn);
		return turn;
	}
	const last = messages.lastElementChild;
	if (last?.turnRecord) return last.turnRecord;
	return createTurn();
}

function createTurn(runId) {
	clearEmpty();
	const id = `turn-${++turnSequence}`;
	const element = document.createElement("section");
	element.className = "turn";
	element.dataset.runId = runId || "";
	element.setAttribute("aria-label", "Assistant turn");
	const log = document.createElement("div");
	log.className = "worklog";
	log.hidden = true;
	// A live run shows its steps as they happen; settleTurn collapses them
	// once the final answer is written. Restored turns start collapsed.
	log.dataset.expanded = runId ? "true" : "false";
	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.className = "worklog-toggle";
	toggle.setAttribute("aria-expanded", runId ? "true" : "false");
	toggle.setAttribute("aria-controls", `${id}-steps`);
	const chevron = icon("chevron-right", { size: "sm" });
	chevron.classList.add("worklog-chevron");
	const title = document.createElement("span");
	title.className = "worklog-title";
	const tally = document.createElement("span");
	tally.className = "worklog-tally";
	toggle.append(chevron, title, tally);
	const steps = document.createElement("div");
	steps.className = "worklog-steps";
	steps.id = `${id}-steps`;
	steps.setAttribute("aria-label", "Work log");
	log.append(toggle, steps);
	// Screenshots the chat took (browser, screen, app): small thumbnails that
	// open large. Under the work log, not in it, so they stay in view when the
	// log folds at the end of the run.
	const shots = document.createElement("div");
	shots.className = "turn-shots";
	shots.hidden = true;
	shots.setAttribute("aria-label", "Screenshots");
	const body = document.createElement("div");
	body.className = "turn-body";
	const live = document.createElement("div");
	live.className = "turn-live";
	const attention = document.createElement("div");
	attention.className = "turn-attention";
	const footer = document.createElement("div");
	footer.className = "turn-footer";
	const meta = document.createElement("div");
	meta.className = "turn-meta";
	meta.hidden = true;
	element.append(log, shots, body, live, attention, footer, meta);
	// A restored turn starts when its prompt was sent.
	const previous = messages.lastElementChild;
	const promptAt = previous?.classList.contains("user")
		? Number(previous.dataset.createdAt)
		: undefined;
	messages.append(element);
	const turn = {
		id,
		runId,
		element,
		log,
		toggle,
		title,
		tally,
		steps,
		shots,
		shotUris: new Set(),
		body,
		live,
		attention,
		footer,
		meta,
		state: runId ? "live" : "history",
		startedAt: runId ? Date.now() : undefined,
		firstAt: Number.isFinite(promptAt) ? promptAt : undefined,
		lastAt: undefined,
		endedAt: undefined,
		userExpanded: undefined,
		searchExpanded: false,
		mcpGroups: new Map(),
		model: runId ? currentModelName : "",
	};
	element.turnRecord = turn;
	toggle.addEventListener("click", () =>
		setWorklogExpanded(turn, log.dataset.expanded !== "true", true),
	);
	return turn;
}

function setWorklogExpanded(turn, expanded, byUser = false) {
	turn.log.dataset.expanded = String(expanded);
	turn.toggle.setAttribute("aria-expanded", String(expanded));
	if (byUser) turn.userExpanded = expanded;
}

/** Expand whatever hides an element (its work log, enclosing details). */
function revealElement(element) {
	const turn = element?.closest?.(".turn")?.turnRecord;
	if (turn?.log.contains(element)) setWorklogExpanded(turn, true, true);
	for (
		let parent = element?.parentElement?.closest("details");
		parent;
		parent = parent.parentElement?.closest("details")
	)
		parent.open = true;
}

function touchTurn(turn) {
	const at = Number.isFinite(historyTimestamp) ? historyTimestamp : Date.now();
	turn.firstAt ??= at;
	turn.lastAt = at;
	if (turn.state === "history" && !turn.model && historyModel)
		turn.model = modelDisplayName(historyModel);
	if (turn.state === "history" && turn.costUsd === undefined)
		turn.costUsd = historyCostUsd;
	if (turn.state === "history") renderTurnMeta(turn);
}

// Narration only reads as narration once more work follows it; until then
// the newest text is the answer and stays full size. While a run is live its
// newest text stays readable under the collapsed log (a hidden slot keeps
// its place in the log) until newer text arrives or the run settles.
function absorbNarration(turn) {
	const live = turn.state === "live" || turn.state === "waiting";
	for (const child of [...turn.body.children]) {
		if (child.narrationSlot) continue;
		// With the log open, text joins the timeline in order; only a log the
		// user collapsed keeps the newest text readable beneath it.
		if (live && turn.log.dataset.expanded !== "true") {
			const slot = document.createElement("span");
			slot.className = "narration-slot";
			slot.hidden = true;
			child.narrationSlot = slot;
			turn.steps.append(slot);
			continue;
		}
		// Finish typing text that is becoming narration; the reader's focus is
		// moving on to the next step.
		for (const reveal of activeReveals)
			if (reveal.element === child) reveal.revealedLength = reveal.text.length;
		child.classList.add("narration");
		turn.steps.append(child);
	}
}

/** Move deferred live narration into its place in the work log. */
function settleNarration(turn) {
	for (const child of [...turn.body.children]) {
		const slot = child.narrationSlot;
		if (!slot) continue;
		child.narrationSlot = undefined;
		for (const reveal of activeReveals)
			if (reveal.element === child) reveal.revealedLength = reveal.text.length;
		child.classList.add("narration");
		if (slot.isConnected) slot.replaceWith(child);
		else turn.steps.append(child);
	}
}

/** True once a live run has ended: its last text is the final answer. */
function turnAnswerLocked(turn) {
	return (
		Boolean(turn?.answerLocked) ||
		turn?.state === "done" ||
		turn?.state === "failed" ||
		turn?.state === "stopped"
	);
}

// Steps that arrive after a run ended (a background sub-agent finishing, a
// late checkpoint, evidence or retry note) sit under the answer instead of
// pulling the answer into the collapsed work log.
function lateStepsFor(turn) {
	if (!turn.late?.isConnected) {
		turn.late = document.createElement("div");
		turn.late.className = "turn-late";
		turn.late.setAttribute("aria-label", "After this turn");
		turn.footer.append(turn.late);
	}
	return turn.late;
}

function addStep(node, turn = turnFor()) {
	if (turnAnswerLocked(turn)) {
		lateStepsFor(turn).append(node);
		touchTurn(turn);
		return turn;
	}
	// Text that was waiting under the log joins it here, which ends the
	// group of tool calls before it.
	if (turn.body.children.length) turn.liveGroup = undefined;
	absorbNarration(turn);
	const live = turn.state === "live" || turn.state === "waiting";
	if (live && GROUPABLE_STEP_KINDS.has(node.dataset?.stepKind)) {
		const group = liveGroupFor(turn);
		group.body.append(node);
		// An MCP call re-adds its server group, which may have been the only
		// thing in an earlier group.
		for (const stale of turn.steps.querySelectorAll(":scope > .step-group")) {
			if (!stale.querySelector(":scope > .step-group-body")?.children.length)
				stale.remove();
			else updateLiveGroup(stale);
		}
	} else {
		turn.liveGroup = undefined;
		turn.steps.append(node);
	}
	touchTurn(turn);
	queueWorklog(turn);
	return turn;
}

// The log's counts rescan every step; a burst of steps asks once per frame.
const worklogQueue = new Set();
let worklogFrame = 0;
function queueWorklog(turn) {
	worklogQueue.add(turn);
	if (worklogFrame) return;
	worklogFrame = requestAnimationFrame(() => {
		worklogFrame = 0;
		for (const queued of worklogQueue) updateWorklog(queued);
		worklogQueue.clear();
	});
}

// While a run works, consecutive tool calls fold into one group ("Ran 3
// commands · 2 reads") that stays collapsed until the next thinking or text
// starts a new one, like Claude. settleTurn dissolves the groups into the
// flat work log.
const GROUPABLE_STEP_KINDS = new Set(["tool", "mcp", "mcp-group"]);

function liveGroupFor(turn) {
	if (turn.liveGroup?.element.isConnected) return turn.liveGroup;
	const element = document.createElement("details");
	element.className = "card step-group";
	element.dataset.stepKind = "group";
	const summary = document.createElement("summary");
	const glyph = document.createElement("span");
	glyph.className = "step-icon";
	glyph.setAttribute("aria-hidden", "true");
	const title = document.createElement("span");
	title.className = "card-title";
	summary.append(glyph, title);
	const body = document.createElement("div");
	body.className = "step-group-body";
	element.append(summary, body);
	turn.steps.append(element);
	turn.liveGroup = { element, glyph, title, body };
	element.liveGroup = turn.liveGroup;
	return turn.liveGroup;
}

function updateLiveGroup(element) {
	const group = element?.liveGroup;
	if (!group) return;
	// The row counts what has finished ("Ran 1 command", then "Ran 2 commands"
	// as each lands); the step still running is named by the status line
	// under it. The row stays in place the whole time, so nothing jumps.
	const { counts, failed, activity, order, diff, names } = stepCounts(
		group.body,
		true,
	);
	const tally = worklogTally(counts);
	if (failed) tally.push(`${failed} failed`);
	const running = group.body.querySelector(
		'[data-state="running"], [data-state="waiting"], [data-state="background"]',
	);
	// A command still running in the background has no status line under
	// the group, so it leads the row in the present tense ("Running the V3
	// test suite, read a file"), not as "Ran …".
	const background = [
		...group.body.querySelectorAll('[data-step-kind][data-state="background"]'),
	].map((step) => {
		const said = step.querySelector(":scope > summary .step-verb")?.textContent;
		const line = String(step.dataset.command || "a command");
		return said
			? presentTense(said)
			: `Running ${line.length > 60 ? `${line.slice(0, 57)}…` : line}`;
	});
	// A refused try the model then re-ran in the background is the same step
	// twice: "Timing questions…, timed questions…, 1 failed". The running one
	// leads the row, so the failed try only counts as "1 failed".
	const subject = (text) =>
		String(text || "")
			.trim()
			.replace(/^\S+\s+/, "")
			.toLowerCase();
	if (
		failed &&
		activity.commands === 1 &&
		names.commandsFailed &&
		names.commandsSaid &&
		[
			...group.body.querySelectorAll(
				'[data-step-kind][data-state="background"]',
			),
		].some(
			(step) =>
				subject(
					step.querySelector(":scope > summary .step-verb")?.textContent,
				) === subject(names.commandsSaid),
		)
	) {
		delete activity.commands;
		names.commandsSaid = "";
	}
	// "Created 2 files, ran 4 commands, edited a file +369 −3"; for a business
	// user, in plain words and without the line counts.
	const summary = BUSINESS
		? plainActivitySummary(activity, order, failed)
		: activitySummary(activity, order, failed, names);
	const leading = BUSINESS ? [] : background;
	group.title.replaceChildren(
		[
			...leading,
			...(summary
				? [
						leading.length
							? summary[0].toLowerCase() + summary.slice(1)
							: summary,
					]
				: []),
		].join(", ") || "Working",
		...(BUSINESS ? [] : diffStatNodes(diff)),
	);
	element.dataset.state = running ? "running" : failed ? "failed" : "done";
	element.dataset.settled = String(tally.length > 0 || background.length > 0);
	group.glyph.replaceChildren(
		running
			? Object.assign(document.createElement("span"), {
					className: "t-dot",
				})
			: icon(failed ? "error" : "check", { size: "sm" }),
	);
	if (running) group.glyph.firstElementChild.dataset.state = "running";
}

/** At the end of a run the groups dissolve into the flat work log. */
function dissolveLiveGroups(turn) {
	for (const element of turn.steps.querySelectorAll(":scope > .step-group")) {
		const body = element.querySelector(":scope > .step-group-body");
		element.replaceWith(...(body ? [...body.children] : []));
	}
	turn.liveGroup = undefined;
}

function turnElapsed(turn) {
	if (turn.startedAt) return (turn.endedAt ?? Date.now()) - turn.startedAt;
	if (turn.firstAt && turn.lastAt) return turn.lastAt - turn.firstAt;
	return undefined;
}

function tag(text, state) {
	const element = document.createElement("span");
	element.className = "t-tag";
	if (state) element.dataset.state = state;
	element.textContent = text;
	return element;
}

/** What the steps under `root` did, for the work log and live group labels. */
function stepCounts(root, settledOnly = false) {
	const counts = {
		commands: 0,
		edits: 0,
		commits: 0,
		mcp: 0,
		skills: 0,
		reads: 0,
		subagents: 0,
		other: 0,
	};
	const edits = new Set();
	// For the activity line: how many of each, in the order first used, and
	// each edit's files (a diff card says which it created, and its +/−).
	const activity = {};
	const names = {};
	const seen = new Map();
	const editFiles = new Map();
	const diff = { added: 0, deleted: 0 };
	let index = 0;
	for (const step of root.querySelectorAll("[data-step-kind]")) {
		// A wait folded into its background command is not a step of its own.
		if (step.hidden) continue;
		if (
			settledOnly &&
			(step.dataset.state === "running" ||
				step.dataset.state === "waiting" ||
				step.dataset.state === "background")
		)
			continue;
		const kind = step.dataset.stepKind;
		index++;
		if (kind === "edit") {
			const key = step.dataset.requestId || step.dataset.stepId || step;
			const info = editFiles.get(key) ?? { at: index };
			if (step.dataset.added !== undefined) {
				if (!info.diff) {
					diff.added += Number(step.dataset.added) || 0;
					diff.deleted += Number(step.dataset.deleted) || 0;
				}
				info.diff = true;
				info.files = Math.max(1, Number(step.dataset.files) || 1);
				info.created = Number(step.dataset.created) || 0;
			} else if (!info.diff) {
				info.files = 1;
				info.created = step.dataset.tool === "writeFile" ? 1 : 0;
			}
			editFiles.set(key, info);
		} else {
			const bucket = activityBucket(kind, step.dataset.tool || "");
			if (bucket) {
				activity[bucket] = (activity[bucket] || 0) + 1;
				if (!seen.has(bucket)) seen.set(bucket, index);
				if (bucket === "commands" && activity[bucket] === 1) {
					names.commands = step.dataset.command || "";
					// The model's words for it ("Ran the pre-push gate") over the
					// raw command line.
					names.commandsSaid =
						step.querySelector(":scope > summary .step-verb")?.textContent ||
						"";
					names.commandsFailed = step.dataset.state === "failed";
				}
			}
		}
		if (kind === "command") {
			counts.commands++;
			if (/^git\s+commit\b/.test(step.dataset.command || "")) counts.commits++;
		} else if (kind === "edit")
			edits.add(step.dataset.requestId || step.dataset.stepId || step);
		else if (kind === "mcp") counts.mcp++;
		else if (kind === "skill") counts.skills++;
		else if (kind === "read") counts.reads++;
		else if (kind === "subagent") counts.subagents++;
		else if (kind === "tool" || kind === "canvas" || kind === "artifact")
			counts.other++;
	}
	counts.edits = edits.size;
	for (const info of editFiles.values()) {
		const created = Math.min(info.created, info.files);
		const edited = info.files - created;
		if (created) {
			activity.created = (activity.created || 0) + created;
			if (!seen.has("created") || seen.get("created") > info.at)
				seen.set("created", info.at);
		}
		if (edited) {
			activity.edited = (activity.edited || 0) + edited;
			if (!seen.has("edited") || seen.get("edited") > info.at)
				seen.set("edited", info.at);
		}
	}
	const order = [...seen.entries()]
		.sort((left, right) => left[1] - right[1])
		.map(([bucket]) => bucket);
	const failed = root.querySelectorAll(
		'[data-step-kind][data-state="failed"]',
	).length;
	return { counts, failed, activity, order, diff, names };
}

/** "+369 −3", in the colours the diff card uses; nothing when no lines changed. */
function diffStatNodes(diff) {
	if (!diff || (!diff.added && !diff.deleted)) return [];
	const added = document.createElement("span");
	added.className = "diff-added";
	added.textContent = `+${diff.added}`;
	const deleted = document.createElement("span");
	deleted.className = "diff-deleted";
	deleted.textContent = `−${diff.deleted}`;
	const stats = document.createElement("span");
	stats.className = "step-group-diff";
	stats.append(added, " ", deleted);
	return [stats];
}

function updateWorklog(turn) {
	if (!turn) return;
	const count = turn.steps.children.length;
	turn.log.hidden = count === 0 && !turn.planSlot;
	turn.log.dataset.state = turn.state;
	turn.log.dataset.live = String(
		turn.state === "live" || turn.state === "waiting",
	);
	if (!count) return;
	const { counts, failed, diff, activity, order } = stepCounts(turn.steps);
	// Business: one plain line, not "14 commands" and "2 edits" tags.
	const plain = BUSINESS ? plainActivitySummary(activity, order, 0) : "";
	const tags = BUSINESS
		? plain
			? [tag(plain)]
			: []
		: worklogTally(counts).map((text) => tag(text));
	if (failed)
		tags.push(
			tag(BUSINESS ? `${failed} didn't work` : `${failed} failed`, "failed"),
		);
	if (!BUSINESS && (diff.added || diff.deleted)) {
		const stats = tag("");
		stats.replaceChildren(...diffStatNodes(diff));
		tags.push(stats);
	}
	turn.tally.replaceChildren(...tags);
	turn.title.textContent = worklogTitle(
		turn.state === "history" ? "done" : turn.state,
		turnElapsed(turn),
	);
}

/** Close out a run's turn: collapse its log and write its meta line. */
function settleTurn(runId, outcome = "done", usage) {
	const turn = runId ? turns.get(runId) : undefined;
	lastRunOutcome = outcome;
	if (!turn) return;
	if (turn.state === "live" || turn.state === "waiting")
		turn.endedAt = Date.now();
	settleNarration(turn);
	turn.state = outcome;
	dissolveLiveGroups(turn);
	for (const details of turn.openedWhileLive ?? []) details.open = false;
	turn.openedWhileLive = undefined;
	turn.live.replaceChildren();
	// Questions asked mid-run sat in the log, in order. The log folds now, and a
	// question that is folded away is lost: it moves out, above the answer.
	for (const exchange of turn.steps.querySelectorAll(
		":scope > .message.user.side-exchange",
	))
		turn.element.insertBefore(exchange, turn.body);
	// The log folds below, so the thumbnails that sat in it come out, under it.
	if (turn.userExpanded === undefined) gatherInlineShots(turn);
	if (turn.userExpanded === undefined) setWorklogExpanded(turn, false);
	renderTurnPlan(turn);
	updateWorklog(turn);
	renderTurnMeta(turn, usage);
}

function formatRunStart(date) {
	return new Date(date).toLocaleString(undefined, {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
}

/** The facts line a delivered cloud run puts at the top of its message
 * (scheduledService.ts cloudRunLine), when this turn answers one. */
function scheduledCloudRun(turn) {
	const text = precedingUserPromptText(turn.element);
	const one = text.match(/^Cloud run: started (\S+)(?: · cost \$([0-9.]+))?$/m);
	if (one) return { startedAt: one[1], costUsd: one[2] ? Number(one[2]) : 0 };
	const many = text.match(/^Cloud runs: (\d+)(?: · cost \$([0-9.]+))?$/m);
	if (many)
		return { count: Number(many[1]), costUsd: many[2] ? Number(many[2]) : 0 };
	return undefined;
}

function renderTurnMeta(turn, usage) {
	const at = turn.endedAt ?? turn.lastAt;
	if (!at) return;
	const parts = [];
	const time = document.createElement("time");
	time.className = "rel-time";
	time.dataset.createdAt = String(at);
	time.dateTime = new Date(at).toISOString();
	time.title = new Date(at).toLocaleString();
	time.textContent = formatRelativeTime(at);
	parts.push(time);
	if (turn.model) {
		const model = document.createElement("span");
		model.textContent = turn.model;
		parts.push(model);
	}
	// A scheduled run says when it started and what it cost, in the chat
	// itself: the chat is shared by every run, so its title can't. A cloud run
	// brought into the chat names its own start and cost in the message that
	// brought it; the reply that summarises it is a small turn of its own.
	const cloud = scheduledCloudRun(turn);
	const runCost = cloud ? cloud.costUsd : turn.costUsd;
	if (cloud || runCost > 0) {
		const run = document.createElement("span");
		run.className = "turn-run";
		const bits = [];
		if (cloud?.count) bits.push(`${cloud.count} runs`);
		else
			bits.push(formatRunStart(cloud ? cloud.startedAt : (turn.firstAt ?? at)));
		if (runCost > 0) bits.push(formatChatUsd(runCost));
		run.textContent = bits.join(" · ");
		run.title = cloud
			? `The cloud run${cloud.count ? "s" : ""}, not this summary.`
			: `Run started ${new Date(turn.firstAt ?? at).toLocaleString()}. Estimated cost ${formatChatUsd(runCost)}.`;
		parts.push(run);
	}
	const usageText = formatTokenUsage(usage) || turn.usageText || "";
	if (usageText) {
		turn.usageText = usageText;
		const button = document.createElement("button");
		button.type = "button";
		button.className = "turn-usage";
		button.setAttribute("aria-expanded", "false");
		button.title = `${usageText}\n\n${DESCRIBE_RUN_USAGE}`;
		button.setAttribute("aria-label", `Token usage: ${usageText}`);
		button.append(icon("chart", { size: "sm" }), "Usage");
		const detail = document.createElement("span");
		detail.className = "turn-usage-detail usage";
		detail.hidden = true;
		detail.textContent = usageText;
		button.addEventListener("click", () => {
			detail.hidden = !detail.hidden;
			button.setAttribute("aria-expanded", String(!detail.hidden));
		});
		parts.push(button, detail);
	}
	const hint = noThinkingHint(turn);
	if (hint) parts.push(hint);
	turn.meta.replaceChildren(...parts);
	turn.meta.hidden = false;
}

/** The last reply of a chat whose reasoning effort is "none" has no thinking
 * to show, which looked like a bug. Say why, and offer to turn it on. */
function noThinkingHint(turn) {
	if (BUSINESS || effort.disabled || effort.value !== "none") return null;
	if (turn.element.querySelector(".reasoning-card")) return null;
	if (turn.element.nextElementSibling?.matches?.(".turn")) return null;
	const hint = document.createElement("span");
	hint.className = "no-thinking-hint";
	hint.append("Thinking is off (effort: none). ");
	const turnOn = document.createElement("button");
	turnOn.type = "button";
	turnOn.className = "turn-usage";
	turnOn.textContent = "Turn it on";
	turnOn.title = "Set this chat's reasoning effort to low";
	turnOn.addEventListener("click", () => {
		effort.value = "low";
		effort.dispatchEvent(new Event("change"));
		hint.remove();
	});
	hint.append(turnOn);
	return hint;
}

const PIN_STATE_WORD = {
	running: "Running",
	waiting: "Needs you",
	incomplete: "Stopped early",
	failed: "Failed",
};

/** The orchestrations this chat started, one line each above the box while they
 * run (or stopped short): what they are, how far along, and a way in. A finished
 * one leaves the line; the card in the conversation stays. */
function renderOrchestrationPin(items) {
	if (!orchestrationPin) return;
	orchestrationPin.replaceChildren();
	for (const item of Array.isArray(items) ? items : []) {
		const state = orchestrationState(item);
		updateOrchestrationCards(item.folderId, state);
		if (!PIN_STATE_WORD[state]) continue;
		const line = orchestrationLine(item);
		const signature = `${state}:${line}`;
		if (dismissedPins.get(item.folderId) === signature) continue;
		const row = document.createElement("div");
		row.className = "orchestration-pin-row";
		row.dataset.state = state;
		const dot = document.createElement("span");
		dot.className = "t-dot";
		dot.dataset.state = state === "running" ? "running" : "waiting";
		dot.setAttribute("aria-hidden", "true");
		const text = document.createElement("span");
		text.className = "orchestration-pin-text";
		const title = document.createElement("strong");
		title.textContent = item.title || "Orchestration";
		const detail = document.createElement("span");
		detail.className = "orchestration-pin-detail";
		const spent =
			item.costUsd > 0
				? ` · $${item.costUsd >= 1 ? item.costUsd.toFixed(2) : item.costUsd.toFixed(3)}`
				: "";
		detail.textContent = `${PIN_STATE_WORD[state]} · ${line}${spent}`;
		text.append(title, detail);
		const open = document.createElement("button");
		open.type = "button";
		open.className = "t-btn t-primary";
		open.textContent = "Open";
		open.addEventListener("click", () =>
			vscode.postMessage({
				type: "openOrchestration",
				folderId: item.folderId,
			}),
		);
		row.append(dot, text, open);
		// One that stopped short can be put away until it changes.
		if (state === "incomplete" || state === "failed") {
			const close = document.createElement("button");
			close.type = "button";
			close.className = "t-icon-btn";
			close.setAttribute("aria-label", "Dismiss");
			close.title = "Dismiss";
			close.innerHTML = iconSvg("close", { size: "sm" });
			close.addEventListener("click", () => {
				dismissedPins.set(item.folderId, signature);
				vscode.postMessage({
					type: "dismissOrchestrationPin",
					folderId: item.folderId,
					signature,
				});
				renderOrchestrationPin(items);
			});
			row.append(close);
		}
		orchestrationPin.append(row);
	}
	orchestrationPin.hidden = orchestrationPin.childElementCount === 0;
}

function pendingAttentionCount() {
	return messages.querySelectorAll(".turn-attention > :not([data-resolved])")
		.length;
}

// One state pill in the header, worded as a sentence. Status is shape and
// colour: filled = live, amber = waiting on you, ring = settled, red = failed.
function updateThreadState() {
	let state = "idle";
	let label = "Idle";
	if (pendingAttentionCount() > 0) {
		state = "waiting";
		label = "Waiting for you";
	} else if (running) {
		state = "running";
		// A run can be shown as running (a restored or queued one) without this
		// view having started its timer: no start time means no elapsed time,
		// not "497989h" counted from 1970.
		const elapsed = runStartedAt ? Date.now() - runStartedAt : Number.NaN;
		label = Number.isFinite(elapsed)
			? `Running ${elapsed >= 60_000 ? formatDuration(elapsed).replace(/ \d+s$/, "") : formatDuration(Math.max(0, elapsed))}`
			: "Running";
	} else if (lastRunOutcome === "done") {
		state = "done";
		label = "Done";
	} else if (lastRunOutcome === "failed") {
		state = "failed";
		label = "Failed";
	} else if (lastRunOutcome === "stopped") {
		label = "Stopped";
	}
	if (threadState.dataset.state !== state) {
		threadState.dataset.state = state;
		threadState.querySelector(".t-dot").dataset.state = state;
	}
	if (threadStateLabel.textContent !== label)
		threadStateLabel.textContent = label;
}

const STEP_KIND_FOR_CARD = {
	"tool-card": "tool",
	"mcp-tool-card": "mcp",
	"task-card": "subagent",
	"diff-card": "edit",
	"reasoning-card": "thinking",
	checkpoint: "checkpoint",
	"evidence-card": "evidence",
	"process-input-card": "input",
};
const STEP_ICONS = {
	command: "terminal",
	read: "file",
	edit: "edit",
	mcp: "plug",
	skill: "skill",
	subagent: "agent",
	thinking: "sparkle",
	checkpoint: "pin",
	evidence: "check",
	canvas: "canvas",
	artifact: "upload",
	input: "terminal",
	approval: "shield",
};

/** Running / waiting / done / failed, shown as the step's leading glyph. */
function setStepState(record, state) {
	const details = record?.details;
	if (!details) return;
	details.dataset.state = state;
	queueMicrotask(() => updateLiveGroup(details.closest?.(".step-group")));
	if (state === "running" && !details.dataset.startedAt)
		details.dataset.startedAt = String(record.startedAt || Date.now());
	if (
		record.icon &&
		record.iconState !== `${state}:${details.dataset.stepKind}`
	) {
		record.iconState = `${state}:${details.dataset.stepKind}`;
		if (state === "running" || state === "waiting") {
			const dot = document.createElement("span");
			dot.className = "t-dot";
			dot.dataset.state = state;
			record.icon.replaceChildren(dot);
		} else {
			const kind = details.dataset.stepKind;
			record.icon.replaceChildren(
				icon(
					state === "failed"
						? "error"
						: kind === "command"
							? "check"
							: STEP_ICONS[kind] || "process",
					{ size: "sm" },
				),
			);
		}
	}
	const group = details.parentElement?.closest(".mcp-server-group");
	if (group) updateMcpGroup(group);
	updateWorklog(details.closest(".turn")?.turnRecord);
}

/** A finished tool call: status glyph plus a right-aligned result summary. */
const SHORTENED_RESULT_MARK = "[Shortened to keep this chat cheap:";

/** A command whose output names a server on this computer gets a card in the
 * chat, once per address (the latest): what it is and a button that opens it in HitchQuill's
 * browser. The title is the page's own, asked of the host once the card is up.
 * Only commands count: a file read, a search or a connector result that merely
 * mentions localhost (a config, a README) started nothing. */
function offerBrowser(record, text) {
	if (!record?.details || record.browserOffered || BUSINESS) return;
	if (record.details.dataset.stepKind !== "command") return;
	// `git show`, `cat`, `grep`, `curl`, and a test, lint or build run: they
	// print addresses without starting a server that stays.
	if (!commandMayStartServer(record.commandLine)) return;
	const url = localServerUrl(text);
	if (!url) return;
	record.browserOffered = true;
	const turn = record.details.closest(".turn")?.turnRecord;
	const home = turn?.footer ?? record.details.parentElement;
	if (!home) return;
	// The output only says a server was named; the card waits until the host
	// finds something listening there (a test run's server is gone by its end).
	pendingServerCards.set(localServerKey(url), { url, home });
	vscode.postMessage({ type: "serverProbe", url });
}

const pendingServerCards = new Map();

/** The host's answer to "is something listening at this address". */
function showServerCard(url, up) {
	const key = localServerKey(url);
	const pending = pendingServerCards.get(key);
	pendingServerCards.delete(key);
	if (!up || !pending) return;
	// One card per address in the whole chat, not per turn: each turn that
	// mentioned the same server added another, four of the same in a row. The
	// latest one is kept, where the person is looking.
	for (const card of messages.querySelectorAll(".server-card"))
		if (localServerKey(card.dataset.serverUrl) === key) card.remove();
	pending.home.append(serverCard(pending.url));
	vscode.postMessage({ type: "serverTitle", url: pending.url });
}

function serverCard(url) {
	const card = document.createElement("div");
	card.className = "server-card";
	card.dataset.serverUrl = url;
	const text = document.createElement("div");
	text.className = "server-card-text";
	const name = document.createElement("strong");
	name.className = "server-card-title";
	name.textContent = "Local server";
	const detail = document.createElement("span");
	detail.className = "server-card-detail";
	let where = url;
	try {
		where = new URL(url).host;
	} catch {
		/* the address is shown as it came */
	}
	detail.textContent = `${where} · running on this computer`;
	text.append(name, detail);
	const open = document.createElement("button");
	open.type = "button";
	open.className = "t-btn t-primary";
	open.textContent = "Open";
	open.title = url;
	open.addEventListener("click", () =>
		vscode.postMessage({ type: "openBrowser", url }),
	);
	const dismiss = document.createElement("button");
	dismiss.type = "button";
	dismiss.className = "t-btn server-card-dismiss";
	dismiss.title = "Remove this card";
	dismiss.setAttribute("aria-label", "Remove this card");
	dismiss.innerHTML = iconSvg("close", { size: "sm" });
	const remove = () => {
		card.remove();
		vscode.postMessage({ type: "removeServer", url });
	};
	dismiss.addEventListener("click", remove);
	card.addEventListener("contextmenu", (event) =>
		showContextMenu(event, [
			{
				label: "Open in browser",
				run: () => vscode.postMessage({ type: "openBrowser", url }),
			},
			{ label: "Remove card", run: remove },
		]),
	);
	const actions = document.createElement("div");
	actions.className = "server-card-actions";
	actions.append(open, dismiss);
	card.append(text, actions);
	return card;
}

function finishStep(record, result = "", endedAt = Date.now()) {
	if (!record?.details) return;
	// A folded wait that gave up or was refused shows after all, so why it
	// ended is on screen. (How the command itself ended, passed or failed,
	// is on the command's own card.)
	if (
		record.watchedRecord &&
		/^(?:Tool failed|Timed out)/.test(String(result))
	) {
		record.details.hidden = false;
		queueMicrotask(() =>
			updateLiveGroup(record.details.closest(".step-group")),
		);
	}
	offerBrowser(record, result);
	const failed = String(result).startsWith("Tool failed:");
	const startedAt =
		record.startedAt ?? Number(record.details.dataset.startedAt || NaN);
	const duration = Number.isFinite(startedAt) ? endedAt - startedAt : undefined;
	const kind = record.details.dataset.stepKind;
	let summary = "";
	// A worktree step says what HitchQuill actually did (created, switched, kept),
	// not what the agent asked for.
	if (record.details.dataset.tool === "prepareWorktree" && !failed) {
		const title = worktreeStepTitle(result);
		if (title) renderStepTitle(record.title, title.verb, title.code, "");
	}
	// Successful runs teach the live status line how long this command takes.
	if (record.durationKey && !failed && duration !== undefined)
		rememberStepDuration(record.durationKey, duration, endedAt);
	liveStepEstimates.delete(record);
	if (kind === "command") summary = commandResultSummary(result, duration);
	else if (failed)
		summary = ["failed", duration === undefined ? "" : formatDuration(duration)]
			.filter(Boolean)
			.join(" · ");
	else if (kind === "read") {
		const lines = String(result).split("\n").filter(Boolean).length;
		summary = lines ? `${lines.toLocaleString("en-US")} lines` : "";
	} else if (duration !== undefined) summary = formatDuration(duration);
	// A result the daemon cut short because the step had already returned a lot
	// says so on its row.
	const shortened = String(result).includes(SHORTENED_RESULT_MARK);
	if (shortened) summary = [summary, "shortened"].filter(Boolean).join(" · ");
	if (record.result) {
		record.result.textContent = summary;
		record.result.title = shortened
			? "Cut short to keep the chat cheap: this step had already returned a lot. Ask for a smaller piece (a line range or a narrower search) to see more."
			: "";
	}
	const verbLabel =
		record.pastTitle && record.title?.querySelector(".step-verb");
	if (verbLabel) verbLabel.textContent = record.pastTitle;
	setStepState(record, failed ? "failed" : "done");
	if (!failed) showScreenshots(record, result);
}

function renderStepTitle(element, verb, code, openPath) {
	element.replaceChildren();
	if (verb) {
		const label = document.createElement("span");
		label.className = "step-verb";
		label.textContent = verb;
		element.append(label);
	}
	if (code) {
		const value = document.createElement("code");
		value.className = "step-code";
		if (openPath) {
			// Read and list steps name a file or folder; the path opens it.
			const link = document.createElement("a");
			link.href = "#";
			link.className = "step-path";
			link.dataset.openFile = openPath;
			link.textContent = code;
			link.title = `Open ${openPath}`;
			value.append(link);
		} else value.textContent = code;
		element.append(value);
	}
	element.title = [verb, code].filter(Boolean).join(" ");
}

// Search results print "path:line:text"; each match opens at its line.
function linkifiedSearchOutput(output) {
	const fragment = document.createDocumentFragment();
	for (const [index, line] of String(output).split("\n").entries()) {
		if (index) fragment.append("\n");
		const match = line.match(/^([^\s:]+\.[A-Za-z0-9]+):(\d+)([:-])/);
		if (!match) {
			fragment.append(line);
			continue;
		}
		const link = document.createElement("a");
		link.href = "#";
		link.dataset.openFile = match[1];
		link.dataset.line = match[2];
		link.textContent = `${match[1]}:${match[2]}`;
		fragment.append(link, line.slice(match[1].length + match[2].length + 1));
	}
	return fragment;
}

function firstArgumentText(value) {
	if (!value || typeof value !== "object") return "";
	for (const key of ["query", "pattern", "path", "file", "uri", "repo"])
		if (typeof value[key] === "string" && value[key]) return value[key];
	const first = Object.entries(value).find(
		([key, item]) =>
			typeof item === "string" && item && key !== "serverId" && key !== "name",
	)?.[1];
	return typeof first === "string" ? first : "";
}

const PAST_TO_PRESENT = {
	ran: "Running",
	read: "Reading",
	wrote: "Writing",
	made: "Making",
	got: "Getting",
	found: "Finding",
	built: "Building",
	set: "Setting",
	put: "Putting",
	took: "Taking",
	sent: "Sending",
	began: "Beginning",
	did: "Doing",
	saw: "Seeing",
	left: "Leaving",
	kept: "Keeping",
	showed: "Showing",
	hit: "Hitting",
	cut: "Cutting",
};

/**
 * "Checked the pods" -> "Checking the pods". The model words a command's
 * description in the past tense (it is the finished row's title); while the
 * command still runs the row says what it is doing now. Unrecognised first
 * words are left alone rather than guessed at.
 */
function presentTense(text) {
	const match = String(text).match(/^(\S+)([\s\S]*)$/);
	if (!match) return text;
	const [, first, rest] = match;
	const mapped = PAST_TO_PRESENT[first.toLowerCase()];
	if (mapped) return mapped + rest;
	if (!/^[A-Z][a-z]+ed$/.test(first)) return text;
	const stem = first.slice(0, -2);
	if (/[^aeiou]i$/.test(stem)) return `${stem.slice(0, -1)}ying${rest}`;
	return `${stem}ing${rest}`;
}

/** Classify a tool step and give it a scannable code-font title. */
function describeStep(record, request = {}, target = "") {
	const args = request.arguments || {};
	const path = request.path || args.path || "";
	let kind = "tool";
	let verb = "";
	let code = "";
	let openPath = "";
	let described = "";
	switch (request.tool) {
		case "run":
			kind = "command";
			code =
				target ||
				[request.command || args.command, ...(request.args || args.args || [])]
					.filter(Boolean)
					.join(" ");
			// The model's few words for what it does ("Showed the failing test
			// details") read better than the command; the command stays in the
			// tooltip and in the open card.
			described = String(request.description || args.description || "").trim();
			if (described) {
				// Present tense while it runs; finishStep() puts the past tense back.
				record.pastTitle = described;
				verb = presentTense(described);
			}
			record.runDescription = described;
			break;
		case "readFile":
			kind = "read";
			verb = "Read";
			code = path;
			openPath = path;
			break;
		case "listDir":
			kind = "read";
			verb = "Listed";
			code = path;
			openPath = path;
			break;
		case "grepSearch":
		case "semanticSearch":
		case "historySearch":
			kind = "read";
			verb = "Searched";
			code =
				request.pattern || args.pattern || request.query || args.query || "";
			record.linkifyOutput = true;
			break;
		case "chatHistory":
			kind = "read";
			verb = "Looked through your chats";
			code = request.query || args.query || request.action || args.action || "";
			break;
		case "glob":
			kind = "read";
			verb = "Found files";
			code = request.pattern || args.pattern || "";
			break;
		case "prepareWorktree":
			kind = "edit";
			verb =
				request.existingPath || args.existingPath
					? "Selected existing workspace"
					: "Prepared isolated workspace";
			code =
				request.existingPath ||
				args.existingPath ||
				request.task ||
				args.task ||
				"";
			break;
		case "gitInfo":
			kind = "read";
			verb = "Checked git";
			code = `git ${request.action || args.action || ""}`.trim();
			break;
		case "fileOps":
			kind = "edit";
			verb =
				(request.action || args.action) === "move"
					? "Moved"
					: (request.action || args.action) === "delete"
						? "Deleted"
						: "Created folder";
			code =
				(request.action || args.action) === "move" && (request.to || args.to)
					? `${path} → ${request.to || args.to}`
					: path;
			break;
		case "gitRebasePush":
			kind = "command";
			verb = "Rebased and pushed";
			code = request.onto || args.onto || "onto the default branch";
			break;
		case "ci":
			kind = "read";
			verb =
				(request.action || args.action) === "retry"
					? "Retried in CI"
					: "Checked CI";
			code = [
				request.action || args.action,
				request.jobName || args.jobName || request.url || args.url || "",
			]
				.filter(Boolean)
				.join(" ");
			break;
		case "dataQuery":
			kind = "read";
			verb = "Queried";
			code = [path, request.query || args.query].filter(Boolean).join(" · ");
			openPath = path;
			break;
		case "kubectl":
			kind = "command";
			code =
				target ||
				`kubectl ${(request.args || args.args || []).join(" ")}`.trim();
			break;
		case "readDocument":
			kind = "read";
			verb = "Read document";
			code = path;
			openPath = path;
			break;
		case "readFolder":
			kind = "read";
			verb =
				(request.detail || args.detail) === "list"
					? "Listed documents in"
					: "Read documents in";
			code = path;
			break;
		case "writeDocument":
			kind = "edit";
			verb = "Saved document";
			code = path;
			openPath = path;
			break;
		case "mergeRequest":
			kind = "read";
			verb = "Read merge request";
			code =
				request.url ||
				args.url ||
				[request.project || args.project, request.iid || args.iid]
					.filter(Boolean)
					.join("!");
			break;
		case "webFetch":
			kind = "read";
			verb = "Fetched";
			code = request.url || args.url || "";
			break;
		case "appInput":
			kind = "tool";
			verb =
				{
					focus: "Focused an app window",
					read: "Read an app window",
					click: "Clicked in another app",
					type: "Typed in another app",
					key: "Pressed a key in another app",
					scroll: "Scrolled in another app",
					release: "Stopped controlling other apps",
				}[request.action || args.action] || "Controlled another app";
			code = "";
			break;
		case "screen":
			kind = "read";
			verb =
				(request.action || args.action) === "windows"
					? "Looked at the open windows"
					: "Looked at a window on your screen";
			code = "";
			break;
		case "browser":
			kind = "read";
			verb = browserVerb(request.action || args.action);
			code = request.url || args.url || "";
			break;
		case "webSearch":
			kind = "read";
			verb = "Searched the web";
			code = request.query || args.query || "";
			break;
		case "taskOutput":
			// Checking on a sub-agent or background task the run started.
			verb = "Checked on a sub-agent";
			code = request.taskId || args.taskId || "";
			break;
		case "appData":
			// Facts about HitchQuill itself (usage, status, cloud tasks, Library,
			// settings), read from the app.
			kind = "read";
			verb =
				{
					usage_summary: "Checked usage",
					app_status: "Checked the app's status",
					cloud_tasks: "Checked cloud tasks",
					app_library: "Looked through the Library",
					app_settings: "Read the settings",
				}[request.name || args.name] || "Looked something up in the app";
			code =
				request.query ||
				args.query ||
				[request.groupBy || args.groupBy, request.range || args.range]
					.filter(Boolean)
					.join(" · ");
			break;
		case "appView":
			kind = "read";
			verb =
				{
					list: "Listed the app's views",
					open: "Opened a view",
					read: "Read a view",
				}[request.action || args.action] || "Looked at the app";
			code = [
				request.view || args.view,
				request.tab || args.tab,
				request.query || args.query,
			]
				.filter(Boolean)
				.join(" · ");
			break;
		case "readCloudTaskLog":
			kind = "read";
			verb =
				(request.stream || args.stream) === "pod"
					? "Read a cloud task's pod output"
					: "Read a cloud task's log";
			code =
				request.query ||
				args.query ||
				String(request.task || args.task || "").slice(0, 8);
			break;
		case "writeFile":
			kind = "edit";
			verb = "Wrote";
			code = path;
			break;
		case "applyPatch":
		case "searchReplace":
		case "editBatch":
			kind = "edit";
			verb = "Edited";
			code = path || target;
			break;
		case "mcpTool":
			kind = "mcp";
			verb = request.name || args.name || "tool";
			{
				// Restored calls nest the tool's own arguments under `arguments`.
				const values = record.mcpArguments || args;
				code = firstArgumentText(
					values.arguments && typeof values.arguments === "object"
						? values.arguments
						: values,
				);
			}
			break;
		case "createCanvas":
		case "updateCanvas":
			kind = "canvas";
			verb =
				request.tool === "createCanvas" ? "Created canvas" : "Updated canvas";
			code = path;
			break;
		case "showMockup":
			kind = "canvas";
			verb = "Drew a mockup";
			code = request.title || args.title || "";
			break;
		case "publishArtifact":
			kind = "artifact";
			verb = "Publish";
			code = path;
			break;
		case "waitFor":
			// Not a command: HitchQuill checks on its own and the model is not involved.
			// Titled by what it waits on; the polled command stays in the tooltip.
			described = waitDescription(request);
			verb = described;
			// finishStep() turns "Waiting on the deploy" into "Waited for the deploy".
			if (/^Waiting (?:on|for) /.test(described))
				record.pastTitle = described.replace(
					/^Waiting (?:on|for) /,
					"Waited for ",
				);
			code = waitSubject(request);
			break;
		case "useSkill":
			// A skill behind this turn: loaded by the agent, or attached by you.
			kind = "skill";
			verb =
				(request.source || args.source) === "user"
					? "Skill you attached"
					: "Used skill";
			code = request.skill || args.skill || target;
			break;
		default:
			verb = request.tool || "Tool";
			code = target;
	}
	record.details.dataset.stepKind = kind;
	if (request.tool) record.details.dataset.tool = request.tool;
	if (request.id) record.details.dataset.requestId = request.id;
	if (kind === "command") {
		record.details.dataset.command = code;
		record.durationKey = stepDurationKey(code);
	}
	renderStepTitle(record.title, verb, described ? "" : code, openPath);
	if (described) record.title.title = `${described}\n${code}`;
}

/** What the live line says while a tool runs, as a present-tense sentence. */
function activitySentence(request = {}) {
	const args = request.arguments || {};
	const path = request.path || args.path || "";
	switch (request.tool) {
		case "run": {
			const line = [request.command, ...(request.args || [])].join(" ");
			const said = String(request.description || args.description || "").trim();
			return (
				pollingLabel(line) ||
				(said ? presentTense(said) : `Running ${line}`.trim())
			);
		}
		case "readFile":
			return `Reading ${path}`;
		case "listDir":
			return `Listing ${path}`;
		case "writeFile":
			return `Writing ${path}`;
		case "applyPatch":
		case "searchReplace":
		case "editBatch":
			return path ? `Editing ${path}` : "Editing files";
		case "grepSearch":
		case "semanticSearch":
		case "historySearch":
			return "Searching the codebase";
		case "chatHistory":
			return "Reading your past chats";
		case "glob":
			return "Finding files";
		case "prepareWorktree":
			return request.existingPath || args.existingPath
				? "Selecting existing workspace"
				: "Preparing isolated workspace";
		case "gitInfo":
			return "Checking git";
		case "fileOps":
			return (request.action || args.action) === "move"
				? "Moving files"
				: (request.action || args.action) === "delete"
					? "Deleting a file"
					: "Creating a folder";
		case "gitRebasePush":
			return "Rebasing and pushing the branch";
		case "mergeRequest":
			return "Reading a merge request";
		case "screen":
			return "Looking at your screen";
		case "appInput":
			return "Controlling another app (press Stop to take back control)";
		case "browser":
			return BUSINESS
				? "Using a web browser"
				: `Browser: ${request.action || args.action || "working"}`;
		case "webFetch":
			return "Reading a web page";
		case "webSearch":
			return "Searching the web";
		case "taskOutput":
			return "Checking on a sub-agent";
		case "appData":
			return "Checking the app";
		case "appView":
			return "Looking at the app";
		case "readCloudTaskLog":
			return "Reading a cloud task's log";
		case "ci":
			return (request.action || args.action) === "retry"
				? "Retrying in CI"
				: "Checking CI";
		case "dataQuery":
			return "Looking through a data file";
		case "kubectl":
			return "Running kubectl";
		case "readDocument":
			return `Reading ${path || "a document"}`;
		case "readFolder":
			return `Reading the documents in ${path || "a folder"}`;
		case "writeDocument":
			return `Saving ${path || "a document"}`;
		case "useSkill":
			return `Loading skill ${request.skill || args.skill || ""}`.trim();
		case "waitFor":
			return waitDescription(request);
		case "mcpTool":
			return `Calling ${request.serverId || args.serverId || "an MCP server"} · ${request.name || args.name || "tool"}`;
		case "createCanvas":
		case "updateCanvas":
			return `Drawing canvas ${path}`;
		case "showMockup":
			return `Drawing ${request.title || args.title || "a mockup"}`;
		case "publishArtifact":
			return `Publishing ${path}`;
		default:
			return toolLabel(request, "");
	}
}

// Repeated MCP calls fold into one row per server and turn, with per-tool
// counts. The row moves to the newest position as calls arrive; each call
// stays expandable with its arguments and formatted response.
function groupMcpCard(record, serverId = "server", toolName = "tool") {
	const turn = record.details.closest(".turn")?.turnRecord;
	if (!turn) return;
	let group = turn.mcpGroups.get(serverId);
	if (!group?.element.isConnected) {
		const element = document.createElement("details");
		element.className = "card mcp-server-group";
		element.dataset.stepKind = "mcp-group";
		element.dataset.server = serverId;
		const summary = document.createElement("summary");
		const glyph = document.createElement("span");
		glyph.className = "step-icon";
		glyph.setAttribute("aria-hidden", "true");
		glyph.append(icon("plug", { size: "sm" }));
		const title = document.createElement("span");
		title.className = "card-title";
		const tools = document.createElement("span");
		tools.className = "mcp-server-tools";
		summary.append(glyph, title, tools);
		const body = document.createElement("div");
		body.className = "card-body mcp-server-calls";
		element.append(summary, body);
		group = { element, title, tools, body, serverId };
		element.mcpGroup = group;
		turn.mcpGroups.set(serverId, group);
	}
	record.details.dataset.tool = toolName;
	group.body.append(record.details);
	addStep(group.element, turn);
	updateMcpGroup(group.element);
}

function updateMcpGroup(element) {
	const group = element.mcpGroup;
	if (!group) return;
	const calls = [...group.body.children];
	const byTool = new Map();
	for (const call of calls)
		byTool.set(call.dataset.tool, (byTool.get(call.dataset.tool) || 0) + 1);
	group.title.textContent = `${group.serverId} · ${calls.length.toLocaleString("en-US")} call${calls.length === 1 ? "" : "s"}`;
	group.tools.replaceChildren(
		...[...byTool].map(([name, count]) =>
			tag(count > 1 ? `${name} ×${count}` : name),
		),
	);
	const states = calls.map((call) => call.dataset.state);
	element.dataset.state = states.includes("waiting")
		? "waiting"
		: states.includes("running")
			? "running"
			: states.includes("failed")
				? "failed"
				: "done";
}

/** Move a step into the turn's attention slot while it waits on the person. */
function promoteToAttention(record) {
	const turn = record.details.closest(".turn")?.turnRecord ?? turnFor();
	if (!record.anchor && record.details.isConnected) {
		record.anchor = document.createComment("attention");
		record.details.before(record.anchor);
	}
	record.details.classList.add("needs-approval");
	record.details.open = true;
	turn.attention.append(record.details);
	updateThreadState();
	scrollToLatest();
}

function returnFromAttention(record) {
	record.details.classList.remove("needs-approval");
	if (record.anchor?.isConnected) record.anchor.replaceWith(record.details);
	else {
		const turn = record.details.closest(".turn")?.turnRecord;
		if (turn) addStep(record.details, turn);
	}
	record.anchor = undefined;
	updateThreadState();
}

// The *call* (assistant message with a toolRequest) and its *result* (a
// separate role:"tool" message referencing it by toolCallId) are two
// distinct persisted messages — keyed here by toolRequest.id so the result
// can update the same card the call created instead of standing alone.
const persistedToolCallCards = new Map();
const pendingPersistedToolResults = new Map();

function addPersistedToolCall(message) {
	const request = message.toolRequest;
	const createdAt = Date.parse(message.createdAt || "");
	// Live turns render the assistant's narration before the tool card. Keep
	// that boundary when restoring history instead of replacing the narration
	// with the eventual tool result.
	if (message.text?.trim()) {
		addMessage(message.text, "assistant", {
			actions: false,
			createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
		});
	}
	if (
		String(request.tool).toLowerCase() === "task" ||
		request.tool === "askUser"
	) {
		// Dedicated task and clarification cards already represent these results.
		// Reopened chats replay persisted calls separately from live events.
		if (request.id) suppressedToolRequestIds.add(request.id);
		return undefined;
	}
	const record = card(
		toolLabel(request),
		"",
		request.tool === "mcpTool" ? "mcp-tool-card" : "tool-card",
	);
	record.meta.textContent = "Complete";
	record.details.open = false;
	if (Number.isFinite(createdAt)) record.startedAt = createdAt;
	if (request.tool === "mcpTool") {
		record.mcpArguments = request.arguments || {};
		renderToolCommandAndOutput(record, "");
	}
	if (request.tool === "waitFor") {
		record.waitRequest = request;
		renderToolCommandAndOutput(record, "");
		foldWaitIntoCommand(record, request);
	}
	if (request.tool === "run") {
		const command = request.arguments?.command || request.command || "";
		const args = request.arguments?.args || request.args || [];
		record.commandLine = [command, ...(Array.isArray(args) ? args : [])]
			.filter(Boolean)
			.join(" ");
		renderToolCommandAndOutput(record, "");
	}
	describeStep(record, request, record.commandLine || "");
	if (request.tool === "mcpTool")
		groupMcpCard(
			record,
			request.serverId || request.arguments?.serverId,
			request.name || request.arguments?.name,
		);
	setStepState(record, "done");
	if (request.id) persistedToolCallCards.set(request.id, record);
	if (request.tool === "showMockup") attachMockup(record, request);
	if (historyRunId && request.id && HISTORY_EDIT_TOOLS.has(request.tool)) {
		const files = editFilesFromToolRequest(request);
		if (files.length) {
			if (!historyEdits.has(historyRunId))
				historyEdits.set(historyRunId, new Map());
			historyEdits.get(historyRunId).set(request.id, files);
		}
	}
	const pending = request.id
		? pendingPersistedToolResults.get(request.id)
		: undefined;
	if (pending) {
		renderToolCommandAndOutput(record, pending.message.text || "");
		finishStep(
			record,
			pending.message.text || "",
			Date.parse(pending.message.createdAt || "") || undefined,
		);
		record.details.dataset.messageId = pending.message.id || "";
		record.details.dataset.searchText = pending.message.text || "";
		const oldTurn = pending.record.details.closest(".turn")?.turnRecord;
		pending.record.details.remove();
		updateWorklog(oldTurn);
		pendingPersistedToolResults.delete(request.id);
	}
	return record;
}

function addPersistedTool(message) {
	if (message.toolCallId && suppressedToolRequestIds.has(message.toolCallId))
		return undefined;
	// A failed or denied edit changed nothing; leave it out of the summary.
	if (
		message.toolCallId &&
		/^(?:Tool failed:|User denied)/.test(String(message.text || ""))
	)
		for (const edits of historyEdits.values()) edits.delete(message.toolCallId);
	const callRecord = message.toolCallId
		? persistedToolCallCards.get(message.toolCallId)
		: undefined;
	if (callRecord) {
		rememberBackgroundProcess(callRecord, message.text);
		renderToolCommandAndOutput(callRecord, message.text || "");
		const endedAt = Date.parse(message.createdAt || "");
		finishStep(
			callRecord,
			message.text || "",
			Number.isFinite(endedAt) ? endedAt : undefined,
		);
		callRecord.details.dataset.messageId = message.id || "";
		callRecord.details.dataset.searchText =
			`${callRecord.details.dataset.searchText || ""} ${message.text || ""}`.trim();
		return callRecord;
	}
	// Fallback for a result with no matching call record in this session
	// (e.g. an older persisted session predating this pairing, or a call
	// message that was for some reason never sent to the client).
	const request = message.toolRequest || {};
	const title = request.tool
		? `${request.tool}${message.toolCallId ? ` · ${message.toolCallId}` : ""}`
		: "Tool result";
	const record = card(
		title,
		message.text || "",
		request.tool === "mcpTool" ? "mcp-tool-card" : "tool-card",
	);
	record.meta.textContent = "Persisted";
	if (request.tool === "mcpTool") {
		record.mcpArguments = request.arguments || {};
		renderToolCommandAndOutput(record, message.text || "");
	}
	setStepState(
		record,
		String(message.text || "").startsWith("Tool failed:") ? "failed" : "done",
	);
	record.details.dataset.messageId = message.id || "";
	record.details.dataset.searchText = message.text || "";
	if (message.toolCallId)
		pendingPersistedToolResults.set(message.toolCallId, { record, message });
	return record;
}

// Every step of a turn lands in that turn's work log as one line: a status
// glyph, a code-font label, and a right-aligned result. Approvals and
// questions never hide inside a collapsed log; they sit in the turn's
// attention slot until answered. A sub-agent task card keeps its own nested
// "Subagent steps" group, progress log and Cancel button inside its step.
function card(title, body = "", className = "", open = false) {
	clearEmpty();
	const details = document.createElement("details");
	details.className = `card ${className}`;
	details.open = open;
	const summary = document.createElement("summary");
	const stepIcon = document.createElement("span");
	stepIcon.className = "step-icon";
	stepIcon.setAttribute("aria-hidden", "true");
	const titleElement = document.createElement("span");
	titleElement.className = "card-title";
	titleElement.textContent = title;
	const result = document.createElement("span");
	result.className = "step-result";
	const meta = document.createElement("span");
	meta.className = "card-meta";
	summary.append(stepIcon, titleElement, result, meta);
	const content = document.createElement("div");
	content.className = "card-body";
	content.textContent = body;
	details.append(summary, content);
	const record = {
		details,
		summary,
		title: titleElement,
		meta,
		content,
		icon: stepIcon,
		result,
	};
	if (className === "clarification-card") {
		const turn = turnFor();
		turn.attention.append(details);
		updateThreadState();
	} else {
		details.dataset.stepKind = STEP_KIND_FOR_CARD[className] || "tool";
		addStep(details);
		setStepState(record, "done");
	}
	scrollToLatest();
	return record;
}

// Commit and Undo belong to the newest card and only while its files are
// still uncommitted. Older or already committed cards keep the file list.

// Context ring: how much of the model's window the next call will use, and
// a popover with where it goes (conversation, tools, MCP, skills, prompt).
let lastContextUsage;
/** This chat's cost, limit and cache health, from the daemon. */
let lastChatCost;
/** The chat's own spend limit (null follows the default) and that default. */
let cacheTtlSetting = "auto";
let chatBudgetSetting = null;
let chatBudgetDefault = 0;

function compactTokens(value) {
	return value >= 1e6
		? `${(value / 1e6).toFixed(value >= 1e7 ? 0 : 1)}M`
		: value >= 1e3
			? `${(value / 1e3).toFixed(value >= 1e5 ? 0 : 1)}k`
			: String(Math.round(value));
}

/** The pieces of the window, in display order, from one context_usage. */
function contextParts(usage) {
	const overhead = usage.overhead || {};
	const limit = Number(usage.availableInputTokens);
	const threshold = Math.min(limit, Number(usage.thresholdTokens) || limit);
	const parts = [
		{
			key: "messages",
			label: "Messages",
			tokens: usage.historyTokens || 0,
			children: [
				["You", usage.historyUserTokens],
				["Assistant", usage.historyAssistantTokens],
				["Tool results", usage.historyToolTokens],
			].filter(([, value]) => value),
		},
		{
			key: "attachments",
			label: "Attachments",
			tokens: usage.attachmentTokens || 0,
		},
		{ key: "tools", label: "System tools", tokens: overhead.toolTokens || 0 },
		{ key: "mcp", label: "MCP tools", tokens: overhead.mcpTokens || 0 },
		{
			key: "skills",
			label: "Skills & agents",
			tokens: overhead.skillTokens || 0,
		},
		{
			key: "instructions",
			label: "Project instructions",
			tokens:
				(overhead.instructionTokens || 0) + (overhead.knowledgeTokens || 0),
		},
		{
			key: "prompt",
			label: "System prompt",
			tokens: overhead.systemPromptTokens || 0,
		},
	].filter((part) => part.tokens > 0);
	const used = parts.reduce((sum, part) => sum + part.tokens, 0);
	const buffer = Math.max(0, limit - threshold);
	return {
		parts,
		used,
		limit,
		buffer,
		free: Math.max(0, limit - used - buffer),
		// The daemon compares only the message replay with the threshold, not
		// tools, prompt or attachments, so measure the distance the same way.
		untilCompact: Math.max(0, threshold - (usage.historyTokens || 0)),
		percent: limit > 0 ? (used / limit) * 100 : 0,
	};
}

function renderContextRing(usage) {
	const ring = document.getElementById("context-ring");
	if (!ring || !usage) return;
	const limit = Number(usage.availableInputTokens);
	if (!Number.isFinite(limit) || limit <= 0) return;
	// Later usage updates (after a compaction, or a restored chat) may not
	// carry the overhead; it barely changes, so keep the last known one.
	lastContextUsage = usage.overhead
		? usage
		: { ...usage, overhead: lastContextUsage?.overhead };
	if (usage.chatCost) lastChatCost = usage.chatCost;
	const { used, percent: rawPercent } = contextParts(lastContextUsage);
	const percent = Math.max(0, Math.min(100, rawPercent));
	ring.hidden = false;
	ring.dataset.level = percent >= 90 ? "high" : percent >= 70 ? "warn" : "ok";
	ring.style.setProperty("--ring-percent", String(percent));
	// A business user reads "8% full", never a bare figure with a decimal.
	document.getElementById("context-ring-label").textContent =
		BUSINESS && !contextDetail
			? `${Math.round(percent)}% full`
			: `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
	const text =
		BUSINESS && !contextDetail
			? plainContextRingText(percent)
			: `Context ${Math.round(percent)}% · ${compactTokens(used)} of ${compactTokens(limit)} tokens`;
	ring.title = `${text}${BUSINESS && !contextDetail ? " Click for details." : ". Click for the breakdown."}`;
	ring.setAttribute("aria-label", text);
	if (!contextPopover.hidden) renderContextPopover();
}

const contextRing = document.getElementById("context-ring");
const contextPopover = document.getElementById("context-popover");

/** Business users see the plain popover until they ask for the detail; the
 * choice lasts for this window's session. */
let contextDetail = false;

function contextDetailToggle(showing) {
	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.className = "t-btn t-ghost ctx-detail-toggle";
	toggle.textContent = showing ? "Hide detail" : "Show detail";
	toggle.setAttribute("aria-expanded", String(showing));
	toggle.addEventListener("click", () => {
		contextDetail = !showing;
		renderContextPopover();
		if (lastContextUsage) renderContextRing(lastContextUsage);
	});
	return toggle;
}

/** Business: spend, the limit field and at most one sentence about a long chat. */
function renderPlainContextPopover(usage) {
	const { percent } = contextParts(usage);
	const section = chatCostSection({ plain: true, percent });
	contextPopover.append(section, contextDetailToggle(false));
}

function renderContextPopover() {
	const usage = lastContextUsage;
	contextPopover.replaceChildren();
	if (!usage) return;
	if (BUSINESS && !contextDetail) return renderPlainContextPopover(usage);
	const { parts, used, limit, buffer, free, untilCompact, percent } =
		contextParts(usage);
	const head = document.createElement("div");
	head.className = "ctx-head";
	const title = document.createElement("strong");
	title.textContent = "Context window";
	const total = document.createElement("span");
	total.textContent = `${compactTokens(used)} / ${compactTokens(limit)} (${Math.round(percent)}%)`;
	head.append(title, total);
	const bar = document.createElement("div");
	bar.className = "ctx-bar";
	bar.setAttribute("aria-hidden", "true");
	for (const part of [...parts, { key: "buffer", tokens: buffer }]) {
		if (!part.tokens) continue;
		const segment = document.createElement("span");
		segment.dataset.part = part.key;
		segment.style.flexBasis = `${Math.max(0.4, (part.tokens / limit) * 100)}%`;
		bar.append(segment);
	}
	const list = document.createElement("div");
	list.className = "ctx-rows";
	const row = (key, label, tokens, { child = false, dash = false } = {}) => {
		const item = document.createElement("div");
		item.className = child ? "ctx-row ctx-child" : "ctx-row";
		const swatch = document.createElement("i");
		swatch.dataset.part = key;
		const name = document.createElement("span");
		name.textContent = label;
		const count = document.createElement("span");
		count.className = "ctx-num";
		count.textContent = compactTokens(tokens);
		const share = document.createElement("span");
		share.className = "ctx-pct";
		share.textContent = dash ? "—" : `${((tokens / limit) * 100).toFixed(1)}%`;
		item.append(swatch, name, count, share);
		list.append(item);
	};
	for (const part of parts) {
		row(part.key, part.label, part.tokens);
		for (const [label, value] of part.children || [])
			row(part.key, label, value, { child: true });
	}
	if (buffer) row("buffer", "Auto-compact buffer", buffer);
	row("free", "Free space", free);
	const foot = document.createElement("div");
	foot.className = "ctx-foot";
	const until = document.createElement("span");
	until.textContent =
		usage.effective?.strategy === "auto" || usage.willCompact !== undefined
			? `${compactTokens(untilCompact)} until auto-compact`
			: "Auto-compact is off";
	const compact = document.createElement("button");
	compact.type = "button";
	compact.className = "t-btn";
	compact.textContent = "Compact session";
	compact.disabled = running;
	compact.title = running
		? "Available when the run finishes"
		: "Summarize older turns to free space now";
	compact.addEventListener("click", () => {
		setContextPopoverOpen(false);
		vscode.postMessage({ type: "compact" });
	});
	foot.append(until, compact);
	const more = document.createElement("button");
	more.type = "button";
	more.className = "t-btn ctx-more";
	more.textContent = "See detailed breakdown";
	more.title = "Per-call and per-turn token and cache costs in the Library";
	more.addEventListener("click", () => {
		setContextPopoverOpen(false);
		vscode.postMessage({ type: "openUsage" });
	});
	contextPopover.append(head, bar, list, foot, chatCostSection(), more);
	if (BUSINESS) contextPopover.append(contextDetailToggle(true));
}

/** The chat's spend so far against its limit, its cache health, and a field
 * to set the limit for this chat. */
function chatCostSection(options = {}) {
	const section = document.createElement("div");
	section.className = "ctx-cost";
	const plain = options.plain === true;
	const lines = plain
		? plainChatCost(lastChatCost, options.percent)
		: chatCostLines(lastChatCost);
	const title = document.createElement("strong");
	title.textContent = plain ? "This chat" : "This chat's cost";
	section.append(title);
	if (plain && lines) {
		section.dataset.level = lines.level;
		const spend = document.createElement("div");
		spend.className = "ctx-cost-spend";
		spend.textContent = lines.spend;
		section.append(spend);
		if (lines.percent !== null) {
			const meter = document.createElement("div");
			meter.className = "ctx-cost-meter";
			meter.setAttribute("aria-hidden", "true");
			const fill = document.createElement("span");
			fill.style.width = `${lines.percent}%`;
			meter.append(fill);
			section.append(meter);
		}
		if (lines.longChat) {
			const line = document.createElement("div");
			line.className = "ctx-cost-line";
			line.textContent = lines.longChat;
			section.append(line);
		}
	} else if (lines) {
		section.dataset.level = lines.level;
		const spend = document.createElement("div");
		spend.className = "ctx-cost-spend";
		spend.textContent = lines.spend;
		section.append(spend);
		if (lines.percent !== null) {
			const meter = document.createElement("div");
			meter.className = "ctx-cost-meter";
			meter.setAttribute("aria-hidden", "true");
			const fill = document.createElement("span");
			fill.style.width = `${lines.percent}%`;
			meter.append(fill);
			section.append(meter);
		}
		for (const text of [
			lines.cache,
			lines.subagents,
			lines.orchestration,
			lines.breaks,
		]) {
			if (!text) continue;
			const line = document.createElement("div");
			line.className = "ctx-cost-line";
			line.textContent = text;
			section.append(line);
		}
	} else {
		const none = document.createElement("div");
		none.className = "ctx-cost-line";
		none.textContent = "Nothing spent yet.";
		section.append(none);
	}
	// The developer view keeps the limit and the cache lifetime in the model
	// menu with the chat's other settings; the business view has no such menu.
	if (BUSINESS) section.append(chatLimitControl());
	return section;
}

/** The limit for this chat, as a row: caption left, a $ field right. */
function chatLimitControl() {
	const label = document.createElement("label");
	label.className = "ctx-cost-limit";
	const caption = document.createElement("span");
	caption.textContent = "Limit for this chat";
	const input = document.createElement("input");
	input.type = "text";
	input.inputMode = "decimal";
	input.className = "t-input";
	input.value = chatBudgetSetting === null ? "" : String(chatBudgetSetting);
	input.placeholder = chatBudgetDefault > 0 ? `$${chatBudgetDefault}` : "None";
	input.title =
		"US dollars across all turns of this chat. Warns at 80% and asks before going past it. 0 means no limit; empty uses the workspace default.";
	const commit = () => {
		const value = parseChatBudgetInput(input.value);
		if (value === undefined) {
			input.value = chatBudgetSetting === null ? "" : String(chatBudgetSetting);
			return;
		}
		if (value === chatBudgetSetting) return;
		vscode.postMessage({ type: "setChatBudget", value });
	};
	input.addEventListener("change", commit);
	input.addEventListener("keydown", (keyEvent) => {
		if (composing(keyEvent)) return;
		if (keyEvent.key === "Enter") {
			keyEvent.preventDefault();
			commit();
		}
	});
	const field = document.createElement("span");
	field.className = "ctx-field";
	const unit = document.createElement("span");
	unit.className = "ctx-field-unit";
	unit.setAttribute("aria-hidden", "true");
	unit.textContent = "$";
	field.append(unit, input);
	label.append(caption, field);
	return label;
}

/** The chat's own settings that are not the model: its spend limit and its
 * cache lifetime. They sit in the model menu, with reasoning effort. */
function renderChatSettingsRows() {
	const host = document.getElementById("chat-settings-rows");
	if (!host || BUSINESS) return;
	host.replaceChildren(chatLimitControl(), cacheTtlControl());
	renderChatFlags();
}

/** A chip beside the model chip when the chat is not on the defaults, so a
 * forced cache lifetime or a limit is visible without opening the menu. */
function renderChatFlags() {
	const chip = document.getElementById("chat-flags");
	if (!chip) return;
	const flags = [];
	if (cacheTtlSetting === "5m") flags.push("Cache: 5 min");
	if (cacheTtlSetting === "1h") flags.push("Cache: 1 hour");
	if (typeof chatBudgetSetting === "number")
		flags.push(
			chatBudgetSetting > 0 ? `$${chatBudgetSetting} limit` : "No limit",
		);
	chip.textContent = flags.join(" · ");
	chip.hidden = flags.length === 0 || BUSINESS;
}

/** Developer edition: which prompt-cache lifetime this chat asks for. */
function cacheTtlControl() {
	const wrap = document.createElement("div");
	wrap.className = "ctx-setting";
	const row = document.createElement("div");
	row.className = "ctx-cost-limit";
	const caption = document.createElement("span");
	caption.id = "ctx-cache-ttl-label";
	caption.textContent = "Cache lifetime";
	const group = document.createElement("div");
	group.className = "ctx-seg";
	group.setAttribute("role", "radiogroup");
	group.setAttribute("aria-labelledby", "ctx-cache-ttl-label");
	for (const [value, text] of [
		["auto", "Auto"],
		["5m", "5 min"],
		["1h", "1 hour"],
	]) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "ctx-seg-option";
		button.setAttribute("role", "radio");
		button.setAttribute("aria-checked", String(cacheTtlSetting === value));
		button.textContent = text;
		button.addEventListener("click", () => {
			if (cacheTtlSetting === value) return;
			vscode.postMessage({ type: "setCacheTtl", value });
		});
		group.append(button);
	}
	row.append(caption, group);
	const hint = document.createElement("div");
	hint.className = "ctx-setting-hint";
	hint.textContent = CACHE_TTL_HINTS[cacheTtlSetting] ?? CACHE_TTL_HINTS.auto;
	wrap.append(row, hint);
	return wrap;
}

const CACHE_TTL_HINTS = {
	auto: "HitchQuill picks from how you use this chat.",
	"5m": "Writes at 1.25× input price. After a pause over 5 minutes the whole chat is written again.",
	"1h": "Writes at 2× input price. The chat stays cached through a pause of up to an hour.",
};

function setContextPopoverOpen(open) {
	contextPopover.hidden = !open;
	contextRing.setAttribute("aria-expanded", String(open));
	if (open) renderContextPopover();
}

contextRing.addEventListener("click", () =>
	setContextPopoverOpen(contextPopover.hidden),
);
document.addEventListener("click", (event) => {
	if (contextPopover.hidden) return;
	if (
		contextRing.contains(event.target) ||
		contextPopover.contains(event.target)
	)
		return;
	setContextPopoverOpen(false);
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && !contextPopover.hidden) {
		setContextPopoverOpen(false);
		contextRing.focus();
	}
});

let uncommittedPaths;
function samePath(a, b) {
	return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}
function applyUncommitted(paths) {
	if (Array.isArray(paths)) uncommittedPaths = paths;
	const cards = [...messages.querySelectorAll(".run-changes")];
	cards.forEach((card, index) => {
		let own = [];
		try {
			own = JSON.parse(card.dataset.paths || "[]");
		} catch {}
		card.dataset.latest = index === cards.length - 1 ? "true" : "false";
		if (!uncommittedPaths) return;
		const pending = own.some((path) =>
			uncommittedPaths.some((other) => samePath(path, other)),
		);
		card.dataset.pending = pending ? "true" : "false";
	});
}

function cardButton(container, label, message, primary = false, onClick) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = primary ? "t-btn t-primary" : "t-btn";
	button.textContent = label;
	button.addEventListener("click", () => {
		onClick?.();
		vscode.postMessage(message);
	});
	container.append(button);
	return button;
}

/** Cancel for a sub-agent that has been running a while asks once more, so a
 * stray click doesn't throw away minutes of work. */
function confirmedCancelButton(container, record, taskId, onCancel) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "t-btn";
	button.textContent = "Cancel";
	let armed;
	button.addEventListener("click", () => {
		const minutes = (Date.now() - (record.startedAt ?? Date.now())) / 60_000;
		if (minutes >= 1 && !armed) {
			button.textContent = "Confirm cancel";
			armed = setTimeout(() => {
				armed = undefined;
				button.textContent = "Cancel";
			}, 4000);
			return;
		}
		clearTimeout(armed);
		onCancel();
		vscode.postMessage({ type: "cancelTask", taskId });
	});
	container.append(button);
	return button;
}

function appendCardActions(cardRecord) {
	const actions = document.createElement("div");
	actions.className = "card-actions";
	// A sub-agent's buttons sit above its steps, where a long list can't push
	// them out of reach.
	if (cardRecord.detailGroup) cardRecord.detailGroup.before(actions);
	else cardRecord.content.append(actions);
	return actions;
}

function commandTerminal(record, outputText, status, action) {
	const terminal = document.createElement("div");
	terminal.className = "chat-process-terminal";
	terminal.dataset.state = status.toLowerCase();
	terminal.setAttribute("role", "group");
	terminal.setAttribute("aria-label", `${status} terminal command`);
	const header = document.createElement("div");
	header.className = "chat-process-terminal-header";
	const label = document.createElement("span");
	label.className = "chat-process-terminal-label";
	label.textContent = "Terminal";
	const controls = document.createElement("div");
	controls.className = "chat-process-terminal-controls";
	const state = document.createElement("span");
	state.className = `chat-process-terminal-state ${status.toLowerCase()}`;
	state.textContent = status;
	controls.append(state);
	if (action) controls.append(action);
	header.append(label, controls);
	const commandLine = document.createElement("div");
	commandLine.className = "tool-command-line";
	const prompt = document.createElement("span");
	prompt.className = "terminal-prompt";
	prompt.textContent = "$";
	prompt.setAttribute("aria-hidden", "true");
	const command = document.createElement("code");
	command.textContent = record.commandLine;
	commandLine.append(prompt, command);
	const output = document.createElement("pre");
	output.className = "chat-process-output";
	output.textContent = outputText;
	terminal.append(header, commandLine, output);
	return { terminal, output };
}

function renderToolCommandAndOutput(record, output) {
	record.content.replaceChildren();
	if (record.waitRequest) record.content.append(waitSpec(record.waitRequest));
	if (record.mcpArguments) {
		const argumentsBlock = document.createElement("pre");
		argumentsBlock.className = "mcp-arguments";
		argumentsBlock.textContent = JSON.stringify(record.mcpArguments, null, 2);
		record.content.append(argumentsBlock);
	}
	if (record.commandLine) {
		record.content.append(
			commandTerminal(record, output, record.meta.textContent || "Complete")
				.terminal,
		);
		return;
	}
	if (output) {
		const resultText = document.createElement("div");
		if (record.details.classList.contains("mcp-tool-card")) {
			resultText.className = "mcp-result";
			resultText.innerHTML = renderMcpResponse(output, record.mcpArguments);
		} else if (record.linkifyOutput) {
			resultText.className = "search-output";
			resultText.append(linkifiedSearchOutput(output));
		} else {
			resultText.textContent = output;
		}
		record.content.append(resultText);
	}
}

// Short, human verb-first labels ("Read auth.ts", "Ran rg ...") instead of
// raw tool names — this is what actually gets shown in the transcript line.
// Accepts either a live tool_request (path/command at top level) or a
// persisted history message's toolRequest (fields nested under `arguments`).
// Business edition: what a person would say, never a tool or command name.
function businessToolLabel(request, path) {
	const file = String(path || "")
		.split(/[\\/]/)
		.pop();
	const named = (verb) => (file ? `${verb} ${file}` : verb);
	switch (request.tool) {
		case "readFile":
			return named("Reading");
		case "writeFile":
			return named("Writing");
		case "applyPatch":
		case "searchReplace":
		case "editBatch":
			return named("Editing");
		case "run":
			return "Running a step on your computer";
		case "mcpTool": {
			const server = String(
				request.serverId || request.arguments?.serverId || "",
			).replace(/^catalog-/, "");
			return server ? `Using ${server}` : "Using a connector";
		}
		case "createCanvas":
		case "updateCanvas":
			return "Working on a canvas";
		case "showMockup":
			return "Drawing a mockup";
		case "publishArtifact":
			return "Publishing a page";
		case "browser":
			return "Using a web browser";
		case "screen":
			return "Looking at your screen";
		case "appInput":
			return "Controlling another app";
		case "grepSearch":
		case "semanticSearch":
		case "listDir":
			return "Looking through your files";
		default:
			return "Working";
	}
}

/** What a wait_for step waits for: the status command, the file, the process
 * or the sub-agent task. */
function waitSubject(request = {}) {
	const args = request.arguments || {};
	const condition = request.condition || args.condition;
	if (condition === "file") return `file ${request.path || args.path || ""}`;
	if (condition === "process")
		return `process ${request.processId || args.processId || ""}`;
	if (condition === "task")
		return `task ${request.taskId || args.taskId || ""}`;
	if (condition === "ci_job")
		return request.ciJob || args.ciJob
			? `job ${request.ciJob || args.ciJob} in pipeline ${request.ciPipelineId || args.ciPipelineId || ""}`
			: `pipeline ${request.ciPipelineId || args.ciPipelineId || ""}`;
	const line = [
		request.command || args.command,
		...(request.args || args.args || []),
	]
		.filter(Boolean)
		.join(" ");
	return line.length > 56 ? `${line.slice(0, 55)}…` : line;
}

/** "checks every 30s": that a wait is alive. How long it may go on is the
 * clock beside it ("12 of 30 min"). */
function waitHint(request = {}) {
	const args = request.arguments || {};
	const interval = Number(request.intervalSeconds ?? args.intervalSeconds);
	const span = (seconds) =>
		seconds < 90
			? `${Math.round(seconds)}s`
			: seconds < 5400
				? `${Math.round(seconds / 60)} min`
				: `${(seconds / 3600).toFixed(1)} h`;
	return interval > 0 ? `checks every ${span(interval)}` : "";
}

/** "Gives up after 30 min if it never sees the result." */
function waitLimitText(request = {}) {
	const timeout = Number(
		request.timeoutSeconds ?? request.arguments?.timeoutSeconds ?? 1800,
	);
	const minutes = Math.round(timeout / 60);
	return `Gives up after ${timeout < 120 ? `${Math.round(timeout)}s` : `${minutes} min`} if it never sees the result.`;
}

/** Background commands by process id, so a wait on one can show what it
 * runs and be named after it. */
const processCommandLines = new Map();
const processDescriptions = new Map();
/** Background commands' cards by process id. */
const processRecords = new Map();

/** A wait on a background command already in the chat adds no row of its
 * own: the command's card shows it running and what it prints, and the live
 * line says it is being waited on. Without this the same command showed
 * twice, once as itself and once as "Waiting on …" with its command line. */
function foldWaitIntoCommand(record, request = {}) {
	const args = request.arguments || {};
	if ((request.condition ?? args.condition) !== "process") return;
	const watched = processRecords.get(request.processId ?? args.processId);
	if (!watched?.details?.isConnected) return;
	record.watchedRecord = watched;
	record.details.hidden = true;
	// The group's row was worked out with the wait counted in it.
	queueMicrotask(() => updateLiveGroup(record.details.closest(".step-group")));
}

/** "Waiting on …", named after the background command for a process wait. */
function waitDescription(request = {}) {
	const id = request.processId ?? request.arguments?.processId;
	return waitDescriptionFor(request, id ? processDescriptions.get(id) : "");
}

/** Remembers a background command's process from its "Started in the
 * background as process …" result (a reopened chat has no live event). */
function rememberBackgroundProcess(record, result) {
	const id = /^Started in the background as process (\S+?)\./.exec(
		String(result || ""),
	)?.[1];
	if (!id) return;
	processRecords.set(id, record);
	if (record.commandLine) processCommandLines.set(id, record.commandLine);
	if (record.runDescription) processDescriptions.set(id, record.runDescription);
}

const CI_STATUS_COMMAND =
	/^(?:gh\s+(?:pr\s+checks|run\s+view|run\s+list)|glab\s+(?:ci\s+(?:status|view|get|list)|mr\s+view))\b/;

/** The body of a wait card: exactly what it polls (the whole command, the
 * file or the background command) and what ends it, so opening the row
 * shows the script, not just its description. */
function waitSpec(request = {}) {
	const args = request.arguments || {};
	const field = (name) => request[name] ?? args[name];
	const condition = field("condition") || "command";
	const pattern = field("successPattern");
	const failure = field("failurePattern");
	let subject = "";
	let done = "";
	if (condition === "file") {
		subject = String(field("path") || "");
		done = pattern
			? `it contains /${pattern}/`
			: "it appears, or changes if it already exists";
	} else if (condition === "process") {
		const id = String(field("processId") || "");
		subject = processCommandLines.get(id) || `background process ${id}`;
		done = "the command exits (exit 0 succeeds)";
	} else if (condition === "task") {
		subject = `task ${field("taskId") || ""}`;
		done = "the task finishes";
	} else if (condition === "ci_job") {
		subject = field("ciJob")
			? `job ${field("ciJob")} in pipeline ${field("ciPipelineId") || ""} (${field("ciProject") || ""}), including its child pipelines`
			: `pipeline ${field("ciPipelineId") || ""} (${field("ciProject") || ""}) and its child pipelines`;
		done = field("ciJob")
			? "the job succeeds (fails early if it fails, is skipped, or never appears)"
			: "every job has finished (fails early if one fails)";
	} else {
		subject = [field("command"), ...(field("args") || [])]
			.filter(Boolean)
			.join(" ");
		const until = field("until") || "success";
		done =
			until === "stable"
				? "its output stops changing"
				: until === "change"
					? "its output changes"
					: pattern
						? `its output matches /${pattern}/`
						: field("successExitCode") !== undefined
							? `it exits with code ${field("successExitCode")}`
							: CI_STATUS_COMMAND.test(subject)
								? "no CI job is pending"
								: "it exits 0";
	}
	const block = document.createElement("div");
	block.className = "wait-spec";
	const code = document.createElement("pre");
	code.className = "wait-spec-command";
	code.textContent =
		condition === "command" || condition === "process"
			? `$ ${subject}`
			: subject;
	const rules = document.createElement("div");
	rules.className = "wait-spec-rules";
	const cwd = field("cwd");
	rules.textContent = [
		`Done when ${done}`,
		failure ? `fails early on /${failure}/` : "",
		waitHint(request),
		waitLimitText(request)
			.replace(/^Gives up/, "gives up")
			.replace(/ if it never sees the result\.$/, ""),
		cwd ? `in ${cwd}` : "",
	]
		.filter(Boolean)
		.join(" · ");
	block.append(code, rules);
	return block;
}

function toolLabel(request, target) {
	const args = request.arguments || {};
	const path = request.path || args.path;
	const command = request.command || args.command;
	const fallbackTarget = target || path || command || "";
	if (BUSINESS) return businessToolLabel(request, path);
	switch (request.tool) {
		case "chatTask":
			// The orchestration parent's own tool: say what it did to which child.
			return request.action === "create"
				? `Start child chat${request.title ? `: ${request.title}` : ""}`
				: request.action === "message"
					? "Message a child chat"
					: "Check on child chats";
		case "waitFor":
			return waitDescription(request) || `Waiting for ${fallbackTarget}`.trim();
		case "readFile":
			return `Read ${path || fallbackTarget}`;
		case "writeFile":
			return `Wrote ${path || fallbackTarget}`;
		case "applyPatch":
		case "searchReplace":
		case "editBatch":
			return `Edited ${path || fallbackTarget}`;
		case "run":
			// Bare command name only ("Ran git") — the title sits in a single
			// line in the summary/group header, and a long invocation
			// (`git show <sha>:<long/path>`) wrapped it across multiple lines
			// there, which read as broken. The full invocation still shows
			// once the card is expanded — see requestTool()/updateTool().
			return (
				String(request.description || args.description || "").trim() ||
				`Ran ${command || fallbackTarget}`
			);
		case "mcpTool":
			return `MCP · ${request.serverId || args.serverId || "server"} / ${request.name || args.name || "tool"}`;
		case "createCanvas":
			return `Created canvas ${path || fallbackTarget}`;
		case "updateCanvas":
			return `Updated canvas ${path || fallbackTarget}`;
		case "showMockup":
			return `Drew a mockup${request.title || args.title ? ` · ${request.title || args.title}` : ""}`;
		case "publishArtifact":
			return `Published artifact ${path || fallbackTarget}`;
		case "appInput":
			return `App · ${request.action || args.action || "input"}`;
		case "screen":
			return request.action === "windows" || args.action === "windows"
				? "Screen · list windows"
				: "Screen · screenshot";
		case "browser":
			return `Browser · ${request.action || args.action || "step"}${
				request.url || args.url ? ` ${request.url || args.url}` : ""
			}`;
		default:
			return fallbackTarget
				? `${request.tool} · ${fallbackTarget}`
				: request.tool || "Tool";
	}
}

/** A wait can last many minutes with nothing else to look at. The row says
 * what it waits for, how often it checks and when it gives up, and shows
 * the latest status it saw as soon as there is one; the live line names it
 * and offers Stop waiting. */
function startLiveWait(record, request) {
	record.waitHint = waitHint(request);
	record.waitSentence = activitySentence(request);
	record.waitDetail = record.waitHint;
	record.waitBaseTitle = `${WAIT_TOOLTIP}\n${waitLimitText(request)}`;
	record.waitTitle = record.waitBaseTitle;
	record.waitTimeoutMs =
		Number(
			request.timeoutSeconds ?? request.arguments?.timeoutSeconds ?? 1800,
		) * 1000;
	liveWaitRecord = record;
	record.result.textContent = record.waitHint;
	record.result.title = "HitchQuill checks on its own, without the model";
}

/** A chat reopened while its run sits in a wait: the wait's call was
 * replayed from history as a finished step with no result, and the live
 * line fell back to "Thinking…" with no Stop waiting. Make the latest such
 * wait in a running turn live again; its status and result keep arriving
 * as live events. */
function resumeLiveWait() {
	if (liveWaitRecord && !liveWaitRecord.completed) return showLiveWait();
	const active = new Set(historyExtras.activeRunIds || []);
	if (activeRunId) active.add(activeRunId);
	let found;
	for (const record of persistedToolCallCards.values()) {
		if (!record.waitRequest || record.completed) continue;
		if (!record.details?.isConnected) continue;
		const turn = record.details.closest(".turn")?.turnRecord;
		if (!turn || !active.has(turn.runId)) continue;
		found = record;
	}
	if (!found) return false;
	startLiveWait(found, found.waitRequest);
	found.meta.textContent = "Running";
	setStepState(found, "running");
	if (!runningIndicator || pendingAttentionCount()) return false;
	return showLiveWait();
}

function requestTool(event) {
	const request = event.request || {};
	if (
		String(request.tool).toLowerCase() === "task" ||
		request.tool === "askUser"
	) {
		// Dedicated task/clarification cards already show the user-facing result.
		suppressedToolRequestIds.add(eventKey(request.id));
		return;
	}
	const target =
		request.path ||
		(request.command
			? `${request.command} ${(request.args || []).join(" ")}`.trim()
			: "");
	const record = card(
		toolLabel(request, target),
		event.reason || "",
		request.tool === "mcpTool" ? "mcp-tool-card" : "tool-card",
		false,
	);
	record.meta.textContent = "Running";
	record.startedAt = Date.now();
	if (request.tool === "waitFor") {
		startLiveWait(record, request);
		record.waitRequest = request;
		renderToolCommandAndOutput(record, "");
		foldWaitIntoCommand(record, request);
	}
	if (request.tool === "mcpTool") {
		record.mcpArguments = request.arguments || {};
		renderToolCommandAndOutput(record, "");
	}
	// updateTool() below replaces the card body with the tool's result once
	// it completes — without keeping the actual invocation around, that
	// left completed shell commands showing only their output, with no
	// record anywhere of what was actually run (the collapsed title used to
	// say just "Ran git" — see toolLabel's "run" case above — so expanding
	// it was the only way to find out, and even then the command itself got
	// overwritten). Keep it so the result can be shown alongside it, not
	// instead of it.
	if (request.tool === "run" && target) {
		record.commandLine = target;
		renderToolCommandAndOutput(record, event.reason || "");
	}
	toolCards.set(eventKey(request.id), record);
	describeStep(record, request, record.commandLine || target);
	if (request.tool === "mcpTool")
		groupMcpCard(
			record,
			request.serverId || request.arguments?.serverId,
			request.name || request.arguments?.name,
		);
	setStepState(record, "running");
	if (record.durationKey) trackLiveStepEstimate(record);
	if (request.tool === "showMockup") attachMockup(record, request);
}

function attachChatProcess(event) {
	const record =
		toolCards.get(eventKey(event.requestId)) ||
		persistedToolCallCards.get(event.requestId);
	// A reopened chat's background command is still running although its
	// step already returned.
	const reattached = Boolean(event.background && record?.completed);
	if (!record?.commandLine || (record.completed && !event.background))
		return false;
	if (record.processId === event.processId) return false;
	record.completed = false;
	record.processId = event.processId;
	processCommandLines.set(event.processId, record.commandLine);
	processRecords.set(event.processId, record);
	if (record.runDescription)
		processDescriptions.set(event.processId, record.runDescription);
	record.meta.textContent = "Running";
	if (event.background) {
		// Started in the background: nothing types into it, and it outlives
		// its step, so the card offers Stop and keeps showing what it prints.
		record.background = true;
		const stop = document.createElement("button");
		stop.type = "button";
		stop.className = "chat-process-input-action chat-process-stop";
		stop.textContent = "Stop";
		stop.title = "Stop this background command";
		stop.addEventListener("click", () => {
			if (!record.processId) return;
			stop.disabled = true;
			vscode.postMessage({
				type: "chatProcessStop",
				processId: record.processId,
			});
		});
		const { terminal, output } = commandTerminal(record, "", "Running", stop);
		output.setAttribute("aria-live", "polite");
		record.liveOutput = output;
		record.outputChunks = new Map();
		record.stdoutChunks = new Map();
		record.terminalState = terminal.querySelector(
			".chat-process-terminal-state",
		);
		record.stopAction = stop;
		record.content.replaceChildren(terminal);
		if (reattached) {
			record.meta.textContent = "Running in background";
			terminal.querySelector(".chat-process-terminal-state").textContent =
				"Running in background";
			if (record.result) record.result.textContent = "running in background";
			markBackgroundStep(record);
		}
		const early = pendingChatProcessOutput.get(eventKey(event.requestId)) || [];
		pendingChatProcessOutput.delete(eventKey(event.requestId));
		for (const chunk of early) appendChatProcessOutput(chunk);
		return true;
	}
	// A piped process has no reliable "waiting for stdin" signal. Keep stdin
	// opt-in instead of presenting every running command as a question.
	const inputAction = document.createElement("button");
	inputAction.type = "button";
	inputAction.className = "chat-process-input-action";
	inputAction.textContent = "Send stdin if prompted";
	inputAction.title = "Only use this if the command explicitly asks for input";
	const { terminal, output } = commandTerminal(
		record,
		"",
		"Running",
		inputAction,
	);
	output.setAttribute("aria-live", "polite");
	record.liveOutput = output;
	record.outputChunks = new Map();
	record.stdoutChunks = new Map();
	inputAction.addEventListener("click", () => {
		if (!record.processId) return;
		if (!record.inputCard) {
			const inputCard = card("Command stdin", "", "process-input-card", true);
			inputCard.meta.textContent = "Optional";
			const help = document.createElement("div");
			help.className = "chat-process-input-help";
			help.textContent =
				"Only send input when the command asks for it. Do not enter secrets.";
			const form = document.createElement("form");
			form.className = "chat-process-input";
			const prompt = document.createElement("span");
			prompt.className = "chat-process-prompt";
			prompt.textContent = "stdin ›";
			prompt.setAttribute("aria-hidden", "true");
			const input = document.createElement("input");
			input.type = "text";
			input.maxLength = 16_000;
			input.placeholder = "Type a line and press Enter";
			input.setAttribute("aria-label", "Standard input for running command");
			input.autocomplete = "off";
			input.spellcheck = false;
			const send = document.createElement("button");
			send.type = "submit";
			send.className = "chat-process-send";
			send.innerHTML = iconSvg("send", { size: "sm" });
			send.title = "Send line to command stdin";
			send.setAttribute("aria-label", send.title);
			send.disabled = true;
			input.addEventListener("input", () => {
				send.disabled = !input.value;
			});
			form.append(prompt, input, send);
			form.addEventListener("submit", (submitEvent) => {
				submitEvent.preventDefault();
				if (!input.value || !record.processId) return;
				vscode.postMessage({
					type: "chatProcessInput",
					processId: record.processId,
					data: `${input.value}\n`,
				});
				input.value = "";
				send.disabled = true;
				inputCard.meta.textContent = "Input sent";
				inputCard.details.open = false;
			});
			inputCard.content.replaceChildren(help, form);
			record.inputCard = inputCard;
			record.inputForm = form;
			record.processInputStatus = inputCard.meta;
			record.processInput = input;
		}
		record.inputCard.details.open = true;
		record.processInput?.focus();
	});
	record.inputAction = inputAction;
	record.content.replaceChildren(terminal);
	const pending = pendingChatProcessOutput.get(eventKey(event.requestId)) || [];
	pendingChatProcessOutput.delete(eventKey(event.requestId));
	for (const chunk of pending) appendChatProcessOutput(chunk);
	return true;
}

function appendChatProcessOutput(event) {
	const record =
		toolCards.get(eventKey(event.requestId)) ||
		persistedToolCallCards.get(event.requestId);
	if (record?.completed) return;
	if (record?.waitHint !== undefined) {
		// A wait reports each change it sees ("build: passed · test: running").
		// That status is what a watcher wants, so it replaces how the wait
		// checks on the row; how it checks moves to the tooltip.
		const latest = String(event.data || "")
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.at(-1);
		if (latest) {
			const text = latest.length > 90 ? `${latest.slice(0, 89)}…` : latest;
			const tooltip = `${latest}\n${record.waitHint}\n${record.waitBaseTitle}`;
			record.result.textContent = text;
			record.result.title = tooltip;
			record.waitLatest = latest;
			record.waitDetail = text;
			record.waitTitle = tooltip;
			// And on the live line, where a long wait is watched from, unless
			// something else (an approval, a question) holds it.
			if (record === liveWaitRecord && !pendingAttentionCount()) showLiveWait();
		}
		return;
	}
	if (!record?.liveOutput) {
		const pending =
			pendingChatProcessOutput.get(eventKey(event.requestId)) || [];
		if (pending.length < 256) pending.push(event);
		pendingChatProcessOutput.set(eventKey(event.requestId), pending);
		return;
	}
	record.outputChunks.set(event.sequence, event.data || "");
	if (event.stream === "stdout")
		record.stdoutChunks.set(event.sequence, event.data || "");
	offerBrowser(record, event.data);
	record.liveOutput.textContent = [...record.outputChunks.entries()]
		.sort(([left], [right]) => left - right)
		.map(([, data]) => data)
		.join("");
	record.liveOutput.scrollTop = record.liveOutput.scrollHeight;
}

function browserVerb(action) {
	return (
		{
			tabs: "Listed existing browser tabs",
			select: "Selected a browser tab",
			open: "Opened",
			screenshot: "Looked at the page",
			read: "Read the page",
			click: "Clicked",
			type: "Typed",
			key: "Pressed a key",
			scroll: "Scrolled",
			close: "Finished using the browser",
		}[action] || "Used the browser"
	);
}

// A screenshot the chat took is saved by the daemon, and the tool's result says
// where ("Saved as file:///…/<id>.png."). Each shows as a thumbnail in the turn's
// strip and opens large. The host reads the file when asked, so a chat that is
// reopened shows them too, not only a run that is live.
const screenshotImages = new Map();
const screenshotData = new Map();

function showScreenshots(record, result) {
	const uris = screenshotUrisIn(result);
	if (!uris.length) return;
	const turn = record.details?.closest?.(".turn")?.turnRecord;
	if (!turn) return;
	for (const uri of uris) {
		if (turn.shotUris.has(uri)) continue;
		turn.shotUris.add(uri);
		const label = `Screenshot ${turn.shotUris.size}`;
		const button = document.createElement("button");
		button.type = "button";
		button.className = "shot";
		button.dataset.shotUri = uri;
		button.dataset.shotLabel = label;
		button.title = `${label}: click to enlarge`;
		button.setAttribute("aria-label", `Open ${label}`);
		const image = document.createElement("img");
		image.alt = label;
		image.decoding = "async";
		button.append(image);
		button.addEventListener("click", () => {
			// Every screenshot of the turn, so the arrows step through them.
			const shots = [
				...(button.closest(".turn") ?? button.parentElement).querySelectorAll(
					".shot[data-shot-uri]:not(.expired)",
				),
			];
			const items = shots.map((shot) => ({
				name: shot.dataset.shotLabel,
				uri: shot.dataset.shotUri,
			}));
			openImageGallery(items, Math.max(0, shots.indexOf(button)));
		});
		shotStripFor(record, turn).append(button);
		const known = screenshotData.get(uri);
		if (known) image.src = known;
		else {
			const waiting = screenshotImages.get(uri) ?? [];
			waiting.push({ image, button });
			screenshotImages.set(uri, waiting);
			vscode.postMessage({ type: "loadScreenshot", uri });
		}
	}
}

/**
 * Where a screenshot's thumbnail goes. While the run works and its log is
 * open, right after the step that took it (and the step group ends there, so
 * later steps start below it): it stays where it was taken instead of sinking
 * as the log grows. Otherwise, in the strip under the work log, which stays in
 * view when the log is folded or a chat is reopened.
 */
function shotStripFor(record, turn) {
	const live = turn.state === "live" || turn.state === "waiting";
	let top = record.details;
	while (top?.parentElement && top.parentElement !== turn.steps)
		top = top.parentElement;
	if (!live || turn.log.dataset.expanded !== "true" || !top?.parentElement) {
		turn.shots.hidden = false;
		return turn.shots;
	}
	if (turn.liveGroup?.element === top) turn.liveGroup = undefined;
	let strip = top.nextElementSibling;
	if (!strip?.classList?.contains("turn-shots-inline")) {
		strip = document.createElement("div");
		strip.className = "turn-shots turn-shots-inline";
		strip.setAttribute("aria-label", "Screenshots");
		top.after(strip);
	}
	return strip;
}

/** The log is folding: the thumbnails left in it move to the strip below it. */
function gatherInlineShots(turn) {
	for (const strip of turn.steps.querySelectorAll(
		":scope > .turn-shots-inline",
	)) {
		turn.shots.append(...strip.children);
		turn.shots.hidden = false;
		strip.remove();
	}
}

/** The host's answer: the image, or nothing when the file has expired. */
function screenshotLoaded(uri, dataUrl) {
	const waiting = screenshotImages.get(uri) ?? [];
	screenshotImages.delete(uri);
	if (dataUrl) {
		screenshotData.set(uri, dataUrl);
		lightboxScreenshotLoaded(uri);
	}
	for (const { image, button } of waiting) {
		if (dataUrl) image.src = dataUrl;
		else {
			button.classList.add("expired");
			button.title = "This screenshot is no longer on disk";
			button.disabled = true;
		}
	}
}

function updateTool(event) {
	if (suppressedToolRequestIds.has(eventKey(event.requestId))) return;
	const record =
		toolCards.get(eventKey(event.requestId)) ||
		persistedToolCallCards.get(event.requestId);
	if (!record) {
		pendingChatProcessOutput.delete(eventKey(event.requestId));
		const orphan = card("Tool result", event.result || "", "tool-card");
		orphan.meta.textContent = "Complete";
		finishStep(orphan, event.result || "");
		return;
	}
	const finalResult = event.result || "";
	// A background command's step returns as soon as it starts; the card
	// keeps streaming until tool_process_exit says how it ended.
	if (
		record.background &&
		!record.completed &&
		finalResult.startsWith("Started in the background")
	) {
		rememberBackgroundProcess(record, finalResult);
		record.meta.textContent = "Running in background";
		if (record.terminalState)
			record.terminalState.textContent = "Running in background";
		if (record.result) record.result.textContent = "running in background";
		record.details.classList.remove("needs-approval");
		liveStepEstimates.delete(record);
		markBackgroundStep(record);
		return;
	}
	const liveOutput = record.liveOutput?.textContent || "";
	const liveStdout = [...(record.stdoutChunks?.entries() || [])]
		.sort(([left], [right]) => left - right)
		.map(([, data]) => data)
		.join("");
	record.meta.textContent = finalResult.startsWith("Tool failed:")
		? "Failed"
		: "Complete";
	record.completed = true;
	pendingChatProcessOutput.delete(eventKey(event.requestId));
	record.processId = undefined;
	if (record.inputCard) {
		record.inputCard.meta.textContent = "Command finished";
		record.inputCard.details.open = false;
		record.processInput.disabled = true;
	}
	if (record.inputAction) record.inputAction.disabled = true;
	record.processInputStatus = undefined;
	record.outputChunks?.clear();
	record.stdoutChunks?.clear();
	const remainingResult = finalResult.startsWith(liveStdout)
		? finalResult.slice(liveStdout.length)
		: finalResult;
	const output = liveOutput
		? remainingResult
			? `${liveOutput.trimEnd()}\n${remainingResult}`
			: liveOutput
		: finalResult;
	renderToolCommandAndOutput(record, output);
	// Leave a running command's expansion as the user saw it. Collapsing it
	// on completion shifts the transcript and makes rapid calls visibly jump.
	record.details.classList.remove("needs-approval");
	finishStep(record, finalResult);
}

/** A step whose command runs on in the background: settled for the turn's
 * summary (the turn may end first), with a live dot until it exits. */
function markBackgroundStep(record) {
	const details = record.details;
	if (!details) return;
	details.dataset.state = "background";
	if (record.icon) {
		const dot = document.createElement("span");
		dot.className = "t-dot";
		dot.dataset.state = "running";
		record.icon.replaceChildren(dot);
		record.iconState = "background";
	}
	queueMicrotask(() => updateLiveGroup(details.closest?.(".step-group")));
	updateWorklog(details.closest(".turn")?.turnRecord);
}

/** A background command ended: the card says how and keeps its output. */
function backgroundProcessExit(event) {
	const record =
		toolCards.get(eventKey(event.requestId)) ||
		persistedToolCallCards.get(event.requestId);
	if (!record || record.completed) return;
	const outcome = event.timedOut
		? "Timed out"
		: event.cancelled
			? "Stopped"
			: event.exitCode === 0
				? "Complete"
				: `Failed (exit ${event.exitCode ?? "?"})`;
	const output = record.liveOutput?.textContent || "";
	record.meta.textContent = outcome;
	record.completed = true;
	record.processId = undefined;
	pendingChatProcessOutput.delete(eventKey(event.requestId));
	record.outputChunks?.clear();
	record.stdoutChunks?.clear();
	renderToolCommandAndOutput(record, output);
	// Stopped on purpose is not a failure: no red mark, no "1 failed".
	const settled = outcome === "Complete" || outcome === "Stopped";
	finishStep(record, settled ? output : `Tool failed: ${outcome}\n${output}`);
	if (outcome === "Stopped" && record.result)
		record.result.textContent = "stopped";
}

const SUBAGENT_DETAIL_POLL_MS = 2000;

function requestSubagentDetail(taskId) {
	vscode.postMessage({ type: "requestSubagentDetail", taskId });
}

// Progress messages are "Running <describeSubagentTool() output>" /
// "Finished <same>::<result>" (see the daemon's subagent executor) --
// describeSubagentTool() produces precise but internals-flavored text like
// "run: git status --short --branch" or "readFile: packages/foo/bar.ts".
// Turn that into the short verb phrase a human actually wants to scan a
// list of ("Ran git", "Read bar.ts") instead of showing it (or a
// same-length prefix of a giant one-liner) verbatim. Falls back to the
// description unchanged for anything unrecognized. Kept in sync with the
// identical helper in extension.ts's "View output" page.
function verbPhraseForStep(description, inProgress) {
	const run = description.match(/^run: (\S+)/);
	if (run) return `${inProgress ? "Running" : "Ran"} ${run[1]}`;
	const read = description.match(/^readFile: ([\s\S]+)$/);
	if (read) return `${inProgress ? "Reading" : "Read"} ${read[1]}`;
	const write = description.match(/^writeFile: ([\s\S]+)$/);
	if (write) return `${inProgress ? "Writing" : "Wrote"} ${write[1]}`;
	const edit = description.match(/^(?:applyPatch|searchReplace): ([\s\S]+)$/);
	if (edit) return `${inProgress ? "Editing" : "Edited"} ${edit[1]}`;
	const batch = description.match(/^editBatch: ([\s\S]+)$/);
	if (batch) return `${inProgress ? "Editing" : "Edited"} (${batch[1]})`;
	const task = description.match(/^task \([^)]*\): ([\s\S]+)$/);
	if (task) return `${inProgress ? "Delegating" : "Delegated"}: ${task[1]}`;
	return description;
}

function renderSubagentDetail(record, detail) {
	// The group/body are created up front in updateTask() now, alongside the
	// live narration (record.log) they sit next to — see the comment there.
	record.detailBody.replaceChildren();
	if (detail.loading) {
		const note = document.createElement("div");
		note.className = "card-meta";
		note.textContent = "Loading…";
		record.detailBody.append(note);
		return;
	}
	const entries = condenseSubagentSteps(detail.entries || []);
	// The durable detail is the authoritative copy of the same events shown
	// optimistically in the live log. Never render both copies together.
	record.log.hidden = entries.length > 0;
	const renderEntry = (entry, target) => {
		const item = document.createElement("details");
		item.className = "card tool-card";
		const itemSummary = document.createElement("summary");
		const itemTitle = document.createElement("span");
		if (entry.kind === "thinking") {
			item.className = "card tool-card thinking-card";
			itemTitle.textContent = "Thinking";
			itemSummary.append(itemTitle);
			const body = document.createElement("div");
			body.className = "card-body";
			body.textContent = entry.message;
			item.append(itemSummary, body);
			target.append(item);
			return;
		}
		// A "Finished <tool>" progress message now carries the tool's actual
		// output after a "::" separator (see the daemon's subagent executor)
		// instead of being a dead-end line with nothing behind it. Split it
		// into the summary (what ran) and an expandable body (what it
		// produced) — every other progress line ("Running X", "<agent>
		// started", evidence) has no body and stays a plain one-liner.
		const separator = entry.message.indexOf("::");
		if (separator === -1) {
			const runningMatch = entry.message.match(/^Running ([\s\S]+)$/);
			itemTitle.textContent = shortenPaths(
				runningMatch ? verbPhraseForStep(runningMatch[1], true) : entry.message,
			);
			itemSummary.append(itemTitle);
			item.append(itemSummary);
		} else {
			const rawSummary = entry.message.slice(0, separator);
			const output = entry.message.slice(separator + 2);
			const finishedMatch = rawSummary.match(/^Finished ([\s\S]+)$/);
			itemTitle.textContent = shortenPaths(
				finishedMatch ? verbPhraseForStep(finishedMatch[1], false) : rawSummary,
			);
			itemSummary.append(itemTitle);
			// verbPhraseForStep()'s summary only keeps the bare command name
			// ("Ran git") for scannability — the full invocation would
			// otherwise be lost entirely, since it's nowhere in the result
			// text. Keep it as a command line above the output, matching
			// how a "run" tool's own top-level card already shows it (see
			// updateTool()).
			const fullCommand = finishedMatch?.[1].match(/^run: ([\s\S]+)$/)?.[1];
			const body = document.createElement("div");
			body.className = "card-body";
			body.textContent = fullCommand ? `$ ${fullCommand}\n\n${output}` : output;
			item.append(itemSummary, body);
		}
		target.append(item);
	};
	// A long run keeps only its latest steps in view; the rest are one click
	// away, in a box that scrolls instead of stretching the transcript.
	const RECENT_STEPS = 8;
	const earlier =
		entries.length > RECENT_STEPS + 2 ? entries.slice(0, -RECENT_STEPS) : [];
	if (earlier.length) {
		const group = document.createElement("details");
		group.className = "subagent-earlier";
		const summary = document.createElement("summary");
		summary.textContent = `${earlier.length} earlier steps`;
		const body = document.createElement("div");
		body.className = "subagent-earlier-body";
		for (const entry of earlier) renderEntry(entry, body);
		group.append(summary, body);
		record.detailBody.append(group);
	}
	for (const entry of earlier.length ? entries.slice(-RECENT_STEPS) : entries)
		renderEntry(entry, record.detailBody);
	if (detail.truncated) {
		const note = document.createElement("div");
		note.className = "card-meta";
		note.textContent = "More steps not shown";
		record.detailBody.append(note);
	}
	if (detail.error && !detail.entries?.length) {
		const note = document.createElement("div");
		note.className = "card-meta";
		note.textContent = detail.error;
		record.detailBody.append(note);
	}
	// A background subagent that hasn't emitted its first progress/evidence
	// event yet legitimately has zero entries — without this, expanding
	// "Subagent steps" just showed an empty box with no indication whether
	// that's because nothing has happened, or because something is broken.
	if (!entries.length && !detail.error) {
		const note = document.createElement("div");
		note.className = "card-meta";
		note.textContent =
			detail.status === "running"
				? "Waiting for the subagent to report its first step…"
				: "No steps were recorded for this run.";
		record.detailBody.append(note);
	}
}

function taskFeedItem(item) {
	const entry = document.createElement("li");
	if (item.thinking) {
		// The sub-agent's own reasoning: a quiet italic line in the feed (full
		// text on hover), never the card's status line.
		entry.className = "task-thinking";
		entry.textContent = `Thinking · ${item.message.replace(/\s+/g, " ").slice(0, 240)}`;
		entry.title = item.message;
	} else {
		entry.textContent = shortenPaths(item.message);
		if (entry.textContent !== item.message) entry.title = item.message;
		if (isFailedStep(item)) entry.className = "task-failed";
	}
	return entry;
}

function appendTaskFeedItem(record) {
	const nearEnd =
		record.log.scrollHeight - record.log.scrollTop - record.log.clientHeight <
		24;
	// A finished step replaces the row that announced it, so the list is
	// rebuilt from the merged feed rather than appended to.
	record.log.replaceChildren(
		...condenseSubagentSteps(record.feed ?? []).map(taskFeedItem),
	);
	// The feed scrolls inside its own box, so a long run never drags the
	// transcript with it.
	if (nearEnd) record.log.scrollTop = record.log.scrollHeight;
}

// A running sub-agent's clock moves on its own, not only when it reports.
setInterval(() => {
	for (const record of taskCards.values())
		if (!record.finished && record.stats) refreshTaskStats(record, false);
}, 1000);

/** Build the step list from what was kept while the card was closed. */
function renderTaskFeed(record) {
	record.log.replaceChildren(
		...condenseSubagentSteps(record.feed ?? []).map(taskFeedItem),
	);
	record.log.scrollTop = record.log.scrollHeight;
}

function refreshTaskStats(record, finished) {
	if (!record.stats) return;
	const merged = condenseSubagentSteps(record.feed ?? []);
	const steps = merged.filter((item) => !item.thinking).length;
	const breakdown = subagentStepCounts(merged).slice(0, 2);
	const seconds = Math.max(
		0,
		Math.round((Date.now() - (record.startedAt ?? Date.now())) / 1000),
	);
	const elapsed =
		seconds >= 60
			? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
			: `${seconds}s`;
	record.stats.textContent = [
		steps ? `${steps} step${steps === 1 ? "" : "s"}` : "",
		...breakdown,
		elapsed,
	]
		.filter(Boolean)
		.join(" · ");
}

/** Bring a sub-agent's card into view with its live steps showing, so a click
 * lands on the work itself, not on a collapsed row's buttons. */
function focusTaskCard(record) {
	revealElement(record.details);
	record.details.open = true;
	if (record.detailGroup) record.detailGroup.open = true;
	scrollWithinMessages(record.details, "start");
	record.log?.scrollTo({ top: record.log.scrollHeight });
	record.details.classList.remove("just-jumped-to");
	void record.details.offsetWidth;
	record.details.classList.add("just-jumped-to");
	clearTimeout(record.jumpHighlightTimer);
	record.jumpHighlightTimer = setTimeout(
		() => record.details.classList.remove("just-jumped-to"),
		1400,
	);
	record.summary.focus({ preventScroll: true });
}

function updateTask(event) {
	const task = event.event || {};
	let record = taskCards.get(task.taskId);
	// A card built before its title was known is named after its id; name it
	// as soon as any event brings the title.
	if (record && task.title && record.title.textContent === task.taskId)
		record.title.textContent = task.title;
	if (record?.terminal && task.type === "started") {
		// A failed scheduler task can be retried under the same task ID.
		record.terminal = false;
		record.content.textContent = "";
		for (const button of record.details.querySelectorAll(
			".card-actions button",
		)) {
			if (button.textContent === "Retry") button.remove();
		}
	}
	// A delayed progress packet must never resurrect a terminal task card.
	if (record?.terminal && (task.type === "started" || task.type === "progress"))
		return;
	if (!record) {
		// A running subagent keeps appending to its own log (see
		// record.log.append below) for as long as it runs — left open by
		// default, that growth constantly re-triggers "stick to bottom"
		// auto-scroll (see scrollToLatest/stickToBottom above) and drags the
		// reader away from anything else in the transcript, exactly the
		// "messes up the scrolling of the chat" complaint. Collapsed by
		// default; opening one still works via the toggle listener below.
		record = card(task.title || task.taskId || "Task", "", "task-card", false);
		// `model` only ever arrives on the "started" event (see TaskEvent in
		// packages/protocol) -- stash it on the record and show it as its
		// own small badge next to the title, so it's visible at a glance
		// (collapsed or not) which model this particular subagent ran on,
		// same as the "View output" tab shows below.
		record.model = task.model;
		if (record.model) {
			const modelBadge = document.createElement("span");
			modelBadge.className = "card-model-badge";
			modelBadge.textContent = modelDisplayName(record.model);
			modelBadge.title = record.model;
			record.title.after(modelBadge);
		}
		// "5 steps · 1m 12s" beside the title, so a collapsed card still shows
		// how far along the sub-agent is.
		record.startedAt = Date.now();
		record.stats = document.createElement("span");
		record.stats.className = "card-task-stats";
		record.title.after(record.stats);
		// The quick live narration (this ol) and the richer per-step accordion
		// fetched by renderSubagentDetail() used to live in two separate places
		// — the narration directly under the card, the fetched detail in its
		// own "Subagent steps" group below it — which visually read as the
		// steps sitting *above* "Subagent steps" instead of inside it, and let
		// the two disagree (the narration already had entries while the fetch
		// could still legitimately say "No steps were recorded for this run").
		// Nest the narration inside the same group from the start so there is
		// exactly one "Subagent steps" section, and log() below always has
		// somewhere to land the instant a card exists.
		const group = document.createElement("details");
		group.className = "card tool-group";
		// See the identical reasoning that used to live on this block in
		// renderSubagentDetail(): left open by default, a long-running
		// subagent's steps kept re-triggering "stick to bottom" auto-scroll and
		// dragging the reader away from anything else in the transcript.
		group.open = false;
		group.addEventListener("toggle", () => {
			if (!group.open) record.stepsTouched = true;
		});
		const groupSummary = document.createElement("summary");
		const groupTitle = document.createElement("span");
		groupTitle.className = "tool-group-title";
		groupTitle.textContent = "Subagent steps";
		groupSummary.append(groupTitle);
		const log = document.createElement("ol");
		log.className = "task-log";
		log.setAttribute("aria-label", "Subagent activity");
		const detailBody = document.createElement("div");
		detailBody.className = "card-body tool-group-body";
		group.append(groupSummary, log, detailBody);
		record.content.before(group);
		record.detailGroup = group;
		record.detailBody = detailBody;
		record.log = log;
		taskCards.set(task.taskId, record);
		record.details.addEventListener("toggle", () => {
			if (record.details.open) record.userOpened = true;
			// Opening the card shows its steps too; they are what you came for.
			if (record.details.open && !record.stepsTouched)
				record.detailGroup.open = true;
			if (record.details.open) renderTaskFeed(record);
			if (!record.details.open || record.daemonLost) return;
			if (!record.detail) {
				renderSubagentDetail(record, { entries: [], loading: true });
				requestSubagentDetail(task.taskId);
			} else if (record.detail.status === "running") {
				requestSubagentDetail(task.taskId);
			}
		});
	}
	if (task.title) record.title.textContent = task.title;
	if (task.type === "progress" && task.message) {
		// Steps are kept as data; the list is only built while the card is
		// open, so a closed card (the usual case) costs one status line however
		// many steps a sub-agent takes.
		const item = {
			message: task.message,
			thinking: task.kind === "thinking",
		};
		record.feed ??= [];
		record.feed.push(item);
		if (record.feed.length > 400) record.feed.shift();
		if (!item.thinking) record.stepCount = (record.stepCount ?? 0) + 1;
		if (record.details.open) appendTaskFeedItem(record);
	}
	if (task.type === "completed" || task.type === "failed") {
		record.finished = true;
		// A finished sub-agent folds to its one-line result; one that failed
		// stays open so the failure is in view.
		if (task.type === "completed" && !record.userOpened)
			record.details.open = false;
		if (task.type === "failed") record.details.open = true;
	} else if (
		task.type === "progress" &&
		!record.failureShown &&
		isFailedStep({ message: task.message, thinking: task.kind === "thinking" })
	) {
		record.failureShown = true;
		record.details.open = true;
	}
	refreshTaskStats(record, task.type === "completed" || task.type === "failed");
	// The full result/error can be a multi-thousand-character report (the
	// subagent's whole findings writeup) -- dumping all of it into this
	// card's body is redundant with "View output" (which shows the exact
	// same text properly, in its own tab) and, expanded, buries the card
	// in a wall of text instead of staying a scannable one-line summary
	// when collapsed. Keep only a short preview here.
	const CARD_PREVIEW_LIMIT = 240;
	const preview = (text) =>
		text.length > CARD_PREVIEW_LIMIT
			? `${text.slice(0, CARD_PREVIEW_LIMIT)}…`
			: text;
	if (task.result) record.content.textContent = preview(task.result);
	if (task.error) record.content.textContent = preview(task.error);
	// record.meta sits in the <summary> row, so it's the only thing visible
	// while this card is collapsed (collapsed by default — see above). A
	// static "Running" there for the whole duration of a multi-minute
	// subagent gave no sign anything was actually happening, which read as
	// stuck. Surface the latest step there instead, so collapsed still
	// shows live progress without needing to open the card (and re-trigger
	// the scroll-fighting that collapsing it was meant to avoid).
	// The scheduler's own "<title> running" line says nothing the title
	// doesn't; keep the last real step (or a plain "Working…") instead.
	const echoesTitle =
		task.type === "progress" &&
		String(task.message ?? "")
			.trim()
			.toLowerCase() ===
			`${record.title.textContent ?? ""} running`.trim().toLowerCase();
	record.meta.textContent =
		task.type === "completed"
			? "Complete"
			: task.type === "failed"
				? task.interrupted
					? "Interrupted"
					: "Failed"
				: task.type === "progress" && echoesTitle
					? record.meta.textContent && record.meta.textContent !== "Queued"
						? record.meta.textContent
						: "Working…"
					: task.type === "progress" && task.message && task.kind !== "thinking"
						? shortenPaths(task.message)
						: task.type === "started"
							? // "started" fires the instant the task is spawned/queued
								// (TaskGraphScheduler.spawnManagedTask), before the
								// scheduler's own concurrency limit lets it actually run
								// -- markRunning() only follows (with its own "progress"
								// event, handled above) once that happens. Showing
								// "Running" here disagreed with hitchquill.viewTaskOutput's
								// toast, which polls getTaskStatus() and correctly still
								// reports "queued" for the same task at this point.
								"Queued"
							: (record.meta.textContent ?? "Running") || "Running";
	let actions = record.content.parentElement?.querySelector(".card-actions");
	if (!actions && (task.type === "started" || task.type === "progress")) {
		// getTaskResult({includeTranscript:true}) already builds a transcript
		// from whatever events a subagent has produced so far and works fine
		// mid-run (see hitchquill.viewTaskOutput) — the command support for
		// "view working at any point" already existed, this button just
		// wasn't offered until the task finished, so there was no way to
		// actually reach it while something was still running.
		actions = appendCardActions(record);
		cardButton(actions, "View output", {
			type: "viewTask",
			taskId: task.taskId,
			// hitchquill.viewTaskOutput only has a real title to show when
			// getTaskStatus() resolves — which never happens for a card
			// reconstructed from listSubagents() on reload (no live task
			// entry exists for it), leaving the tab titled with the raw
			// subagentRunId. record.title already holds the correct one
			// (either the live task's title or, on reload,
			// openSession()'s match against the persisted tool_request) —
			// just send it along instead of making the command re-derive
			// something it structurally can't in that case.
			title: record.title.textContent,
		});
		confirmedCancelButton(actions, record, task.taskId, () => {
			runningTaskIds.delete(task.taskId);
			updateMultitaskIndicator();
			record.meta.textContent = "Cancelling…";
		});
	}
	if (
		!actions &&
		(task.type === "completed" || task.type === "failed") &&
		(task.result || task.error)
	) {
		actions = appendCardActions(record);
		cardButton(actions, "View output", {
			type: "viewTask",
			taskId: task.taskId,
			// hitchquill.viewTaskOutput only has a real title to show when
			// getTaskStatus() resolves — which never happens for a card
			// reconstructed from listSubagents() on reload (no live task
			// entry exists for it), leaving the tab titled with the raw
			// subagentRunId. record.title already holds the correct one
			// (either the live task's title or, on reload,
			// openSession()'s match against the persisted tool_request) —
			// just send it along instead of making the command re-derive
			// something it structurally can't in that case.
			title: record.title.textContent,
		});
	}
	if (task.type === "completed" || task.type === "failed") {
		record.terminal = true;
		record.details.open = false;
		// "Cancel" stayed in the DOM and clickable for the rest of the
		// conversation once a task actually finished (whether it succeeded,
		// failed, or — see handleDaemonDisconnected() — was orphaned by the
		// daemon dying) since nothing ever removed it once added. "View
		// output" still makes sense on a finished task; canceling one doesn't.
		for (const button of actions?.querySelectorAll("button") ?? []) {
			if (button.textContent === "Cancel") button.remove();
		}
		if (
			task.type === "failed" &&
			task.taskId?.startsWith("task-") &&
			!actions?.querySelector("[data-retry-task]")
		) {
			if (!actions) actions = appendCardActions(record);
			const retry = cardButton(actions, "Retry", {
				type: "retryTask",
				taskId: task.taskId,
			});
			retry.dataset.retryTask = "";
		}
	}
	setStepState(
		record,
		task.type === "completed"
			? "done"
			: task.type === "failed"
				? "failed"
				: "running",
	);
	if (task.taskId) {
		if (task.type === "started" || task.type === "progress") {
			runningTaskIds.add(task.taskId);
		} else if (task.type === "completed" || task.type === "failed") {
			runningTaskIds.delete(task.taskId);
		}
		updateMultitaskIndicator();
	}
}

// The daemon dying mid-run (a crash, restart, or a lost connection) never
// emits the "completed"/"failed" task events updateTask() relies on to
// retire a card — the process is just gone. Left alone, every still-running
// subagent card stayed open-ended forever (no "Failed" status, "Subagent
// steps" stuck mid-fetch or re-polling into "unknown subagent run" errors,
// a live "Cancel" button with nothing left to cancel) and the "N sub-agents
// running" chip kept counting tasks that no longer exist anywhere. Called
// once per daemon disconnect/crash to reconcile all of it in one pass.
function handleDaemonDisconnected() {
	for (const record of [
		...toolCards.values(),
		...persistedToolCallCards.values(),
	]) {
		if (!record.processId) continue;
		record.processId = undefined;
		if (record.inputCard) {
			record.inputCard.meta.textContent = "Command interrupted";
			record.inputCard.details.open = false;
			record.processInput.disabled = true;
		}
		if (record.inputAction) record.inputAction.disabled = true;
		record.meta.textContent = "Interrupted";
		setStepState(record, "failed");
	}
	for (const taskId of runningTaskIds) {
		const record = taskCards.get(taskId);
		if (!record) continue;
		record.daemonLost = true;
		record.meta.textContent = "Interrupted";
		record.details.open = false;
		setStepState(record, "failed");
		// Same reasoning as updateTask()'s own terminal-state cleanup: a
		// subagent orphaned by the daemon dying can't be cancelled (there's no
		// daemon left to ask), so leaving the button up just invited clicking
		// something that would silently do nothing.
		const actions =
			record.content.parentElement?.querySelector(".card-actions");
		for (const button of actions?.querySelectorAll("button") ?? []) {
			if (button.textContent === "Cancel") button.remove();
		}
		if (record.detailGroup) {
			record.detailBody.replaceChildren();
			const note = document.createElement("div");
			note.className = "card-meta";
			note.textContent =
				"The HitchQuill daemon disconnected or restarted — this run's live output is no longer available.";
			record.detailBody.append(note);
		}
		record.detail = { status: "interrupted", entries: [] };
	}
	runningTaskIds.clear();
	updateMultitaskIndicator();
}

// Matches INSTRUCTIONS_DIFF_HEADING in scheduledChat.ts.
const INSTRUCTIONS_DIFF_HEADING = "What changes in its instructions:";

const APPROVAL_QUESTIONS = {
	execute: "Run this command?",
	write: "Apply this edit?",
	network: "Allow network access?",
	git: "Allow this Git operation?",
	secret: "Allow access to a secret?",
	mcp: "Allow this MCP tool call?",
	browser: "Allow this browser action?",
	integration: "Allow this integration?",
	budget: "Spend limit reached. Continue?",
};

// Looking at or controlling another app is approved under the "browser"
// effect, but it is not the browser; the daemon says which it is.
const SUBJECT_QUESTIONS = {
	"app-view": "Allow screenshots of an app?",
	"app-control": "Allow HitchQuill to control an app?",
	"browser-tabs": "Allow HitchQuill to see your browser tabs?",
};

const BUSINESS_SUBJECT_QUESTIONS = {
	"app-view":
		"HitchQuill would like to look at an app on your computer. Allow it?",
	"app-control":
		"HitchQuill would like to use an app on your computer for you. Allow it?",
	"browser-tabs":
		"HitchQuill would like to see which web pages you have open. Allow it?",
};

const BUSINESS_APPROVAL_QUESTIONS = {
	execute: "HitchQuill would like to run a step on your computer. Allow it?",
	write: "HitchQuill would like to change a file. Allow it?",
	network: "HitchQuill would like to use the internet. Allow it?",
	git: "HitchQuill would like to save or share your work. Allow it?",
	secret: "HitchQuill needs to use a saved password or key. Allow it?",
	mcp: "HitchQuill would like to use one of your connected tools. Allow it?",
	browser: "HitchQuill would like to use the browser. Allow it?",
	integration: "HitchQuill would like to use a connected service. Allow it?",
	budget: "This chat reached its spend limit. Keep going?",
};

// An approval is never hidden inside a collapsed work log: it renders at
// the end of its turn as an amber block. The tool step it belongs to stays
// in the log, marked as waiting. Cmd/Ctrl+Enter allows once and Escape
// denies, but only while focus is inside this block.
const GRANT_EFFECTS = {
	execute: ["execute"],
	write: ["write"],
	network: ["network"],
	git: ["git"],
	secret: ["secret"],
};

function approval(event, runId) {
	const key = eventKey(event.requestId);
	if (approvalCards.has(key)) return;
	const existing = toolCards.get(key);
	const turn = existing?.details.closest(".turn")?.turnRecord ?? turnFor(runId);
	if (existing) {
		existing.details.classList.add("needs-approval");
		existing.meta.textContent = "Needs approval";
		setStepState(existing, "waiting");
	}
	const commandLine = event.command
		? [event.command, ...(event.args || [])].join(" ")
		: "";
	const block = document.createElement("section");
	block.className = "approval-block";
	block.setAttribute("role", "group");
	block.setAttribute("aria-label", "Approval request");
	block.tabIndex = -1;
	const question = document.createElement("h3");
	question.className = "approval-question";
	question.textContent =
		(event.post ? "Post this message?" : undefined) ||
		(BUSINESS ? BUSINESS_SUBJECT_QUESTIONS[event.subject] : undefined) ||
		SUBJECT_QUESTIONS[event.subject] ||
		(BUSINESS ? BUSINESS_APPROVAL_QUESTIONS[event.effect] : undefined) ||
		APPROVAL_QUESTIONS[event.effect] ||
		event.reason ||
		"HitchQuill needs permission to continue.";
	block.append(question);
	let reasonNote;
	if (event.reason && event.reason !== question.textContent) {
		// A scheduled task's change carries the lines of its instructions that
		// change, under a heading the app writes; those are drawn as a diff.
		const [summary, diffText] = event.reason.split(
			`\n\n${INSTRUCTIONS_DIFF_HEADING}\n`,
		);
		const note = document.createElement("p");
		note.className = "approval-note";
		note.textContent = summary;
		reasonNote = note;
		block.append(note);
		if (diffText) {
			const label = document.createElement("p");
			label.className = "approval-note approval-prompt-diff-label";
			label.textContent = INSTRUCTIONS_DIFF_HEADING;
			const diff = document.createElement("pre");
			diff.className = "approval-command approval-prompt-diff";
			for (const line of diffText.split("\n")) {
				const row = document.createElement("span");
				row.className = line.startsWith("+ ")
					? "diff-added"
					: line.startsWith("- ")
						? "diff-deleted"
						: "";
				row.textContent = `${line}\n`;
				diff.append(row);
			}
			block.append(label, diff);
		}
	}
	if (commandLine) {
		const command = document.createElement("pre");
		command.className = "approval-command";
		command.textContent = commandLine;
		if (BUSINESS) {
			// Plain language first; the exact step is one click away.
			const more = document.createElement("details");
			more.className = "approval-more";
			const label = document.createElement("summary");
			label.textContent = "Show the exact step";
			more.append(label, command);
			block.append(more);
		} else block.append(command);
	}
	// A message about to be posted as the person: shown whole, in a box they can
	// rewrite. What is in the box when they approve is what gets sent.
	let postBox;
	if (event.post && typeof event.post.message === "string") {
		const field = document.createElement("div");
		field.className = "approval-post";
		const label = document.createElement("label");
		label.className = "approval-post-label";
		label.textContent = event.post.where
			? `Message to ${event.post.where} (you can edit it)`
			: "Message (you can edit it)";
		postBox = document.createElement("textarea");
		postBox.className = "approval-post-text";
		postBox.id = `approval-post-${event.requestId}`;
		label.htmlFor = postBox.id;
		postBox.rows = Math.min(
			16,
			Math.max(5, event.post.message.split("\n").length + 1),
		);
		postBox.maxLength = 40000;
		postBox.value = event.post.message;
		field.append(label, postBox);
		block.append(field);
	}
	// A write approval normally rides on its diff card; when that card is
	// missing (the preview never arrived, or arrives later) the generic block
	// decides it, and shows the diff here once one turns up.
	const diffSlot = document.createElement("div");
	diffSlot.className = "approval-diff";
	diffSlot.hidden = true;
	block.append(diffSlot);
	// Controlling or looking at another app or tab stays allowed for a while
	// after its last use; the person can change how long right here.
	let grantSelect;
	if (
		event.subject === "app-control" ||
		event.subject === "app-view" ||
		event.subject === "browser-tabs"
	) {
		const row = document.createElement("div");
		row.className = "approval-grant-time";
		const label = document.createElement("label");
		label.textContent = "Keep allowed for";
		const select = document.createElement("select");
		select.className = "approval-grant-time-select";
		select.id = `approval-grant-time-${event.requestId}`;
		label.htmlFor = select.id;
		// This chat's time (what it is now), else the default.
		const current = Number.isInteger(event.grantMinutes)
			? event.grantMinutes
			: appGrantMinutes;
		const choices = [...new Set([...GRANT_MINUTE_CHOICES, current])].sort(
			(a, b) => a - b,
		);
		for (const minutes of choices) {
			const option = document.createElement("option");
			option.value = String(minutes);
			option.textContent = grantTimeLabel(minutes);
			select.append(option);
		}
		select.value = String(current);
		grantSelect = select;
		const hint = document.createElement("span");
		hint.className = "approval-note";
		hint.textContent = "in this chat, after you last use it";
		select.addEventListener("change", () => {
			const minutes = Number(select.value);
			if (!Number.isInteger(minutes)) return;
			// The note names the time it was written with: keep it in step.
			if (reasonNote)
				reasonNote.textContent = reasonNote.textContent.replace(
					/\b\d+ (quiet )?minutes\b/g,
					(_, quiet) => `${minutes} ${quiet || ""}minutes`,
				);
		});
		row.append(label, select, hint);
		block.append(row);
	}
	const actions = document.createElement("div");
	actions.className = "card-actions approval-actions";
	const base = { type: "approval", requestId: event.requestId, runId };
	const decide = (message) => {
		if (actions.dataset.decided) return;
		// Clicking any approval button still has to round-trip through the
		// extension host and the daemon before the authoritative "approval"
		// event comes back and approvalResult() fires. Disable immediately so
		// the block never looks interactive after a decision was sent.
		actions.dataset.decided = "true";
		for (const control of block.querySelectorAll("button, textarea, select"))
			control.disabled = true;
		status.textContent = "Sending decision…";
		// The time chosen for this chat travels with the decision.
		const minutes = grantSelect ? Number(grantSelect.value) : Number.NaN;
		vscode.postMessage({
			...base,
			...message,
			...(Number.isInteger(minutes) ? { grantMinutes: minutes } : {}),
		});
	};
	const button = (label, onClick, primary = false) => {
		const element = document.createElement("button");
		element.type = "button";
		element.className = primary ? "t-btn t-primary" : "t-btn";
		element.textContent = label;
		element.addEventListener("click", onClick);
		actions.append(element);
		return element;
	};
	const labels = approvalChoiceLabels(event);
	let allow;
	if (event.command) {
		allow = button(
			labels.allow,
			() => decide({ approved: true, approvalChoice: "this-time" }),
			true,
		);
		const grants = grantChoices(event.grantOptions);
		if (grants.length && event.choices?.includes("always")) {
			// "Always allow" offers the daemon's scoped patterns, narrowest
			// first, instead of one broad "<command> *" grant.
			const menuWrap = document.createElement("span");
			menuWrap.className = "approval-grant";
			const trigger = document.createElement("button");
			trigger.type = "button";
			trigger.className = "t-btn";
			trigger.setAttribute("aria-haspopup", "menu");
			trigger.setAttribute("aria-expanded", "false");
			trigger.append("Always allow", icon("chevron-down", { size: "sm" }));
			const menu = document.createElement("div");
			menu.className = "t-menu approval-grant-menu";
			menu.setAttribute("role", "menu");
			menu.setAttribute("aria-label", "Always allow");
			menu.hidden = true;
			const setOpen = (open) => {
				menu.hidden = !open;
				trigger.setAttribute("aria-expanded", String(open));
				if (open) menu.querySelector("button")?.focus();
			};
			for (const grant of grants) {
				const item = document.createElement("button");
				item.type = "button";
				item.setAttribute("role", "menuitem");
				const label = document.createElement("span");
				label.textContent = grant.label;
				const pattern = document.createElement("code");
				pattern.textContent = grant.commandPattern;
				item.append(label, pattern);
				item.addEventListener("click", () => {
					setOpen(false);
					decide({
						approved: true,
						approvalChoice: "always",
						grant: {
							commandPattern: grant.commandPattern,
							effects: GRANT_EFFECTS[event.effect] || ["execute"],
						},
					});
				});
				menu.append(item);
			}
			trigger.addEventListener("click", () => setOpen(menu.hidden));
			menu.addEventListener("keydown", (keyEvent) => {
				const items = [...menu.querySelectorAll("button")];
				const index = items.indexOf(document.activeElement);
				if (keyEvent.key === "Escape") {
					keyEvent.preventDefault();
					keyEvent.stopPropagation();
					setOpen(false);
					trigger.focus();
				} else if (keyEvent.key === "ArrowDown" || keyEvent.key === "ArrowUp") {
					keyEvent.preventDefault();
					const step = keyEvent.key === "ArrowDown" ? 1 : -1;
					items[(index + step + items.length) % items.length]?.focus();
				}
			});
			block.addEventListener("focusout", (focusEvent) => {
				if (!menuWrap.contains(focusEvent.relatedTarget)) setOpen(false);
			});
			menuWrap.append(trigger, menu);
			actions.append(menuWrap);
		} else if (event.choices?.includes("always"))
			button(labels.always, () =>
				decide({ approved: true, approvalChoice: "always" }),
			);
		if (event.choices?.includes("sandbox"))
			button(labels.sandbox, () =>
				decide({ approved: true, approvalChoice: "sandbox" }),
			);
	} else {
		allow = button(
			labels.allow,
			() => {
				const text = postBox ? postBox.value : undefined;
				// Only what the person changed travels back; an untouched box
				// posts exactly what the agent wrote.
				decide({
					approved: true,
					...(text !== undefined && text !== event.post.message
						? { editedMessage: text }
						: {}),
				});
			},
			true,
		);
		if (postBox) {
			// An empty message is not a post; deny it instead.
			const syncAllow = () => {
				allow.disabled = !postBox.value.trim();
			};
			postBox.addEventListener("input", syncAllow);
		}
	}
	// Deny asks what to do instead; the reason goes back to the model so it
	// can change course rather than guess. Escape denies without one.
	const denyPlain = () => decide({ approved: false, approvalChoice: "deny" });
	const feedback = document.createElement("form");
	feedback.className = "approval-feedback";
	feedback.hidden = true;
	const reason = document.createElement("textarea");
	reason.rows = 2;
	reason.maxLength = 2000;
	reason.placeholder = "Tell HitchQuill what to do instead…";
	reason.setAttribute("aria-label", "Tell HitchQuill what to do instead");
	const feedbackActions = document.createElement("div");
	feedbackActions.className = "card-actions";
	const sendDeny = document.createElement("button");
	sendDeny.type = "submit";
	sendDeny.className = "t-btn t-primary";
	sendDeny.textContent = "Deny and send";
	const plainDeny = document.createElement("button");
	plainDeny.type = "button";
	plainDeny.className = "t-btn t-ghost";
	plainDeny.textContent = "Just deny";
	plainDeny.addEventListener("click", denyPlain);
	const feedbackKeys = document.createElement("span");
	feedbackKeys.className = "approval-keys";
	feedbackKeys.textContent = "↵ deny with note · Esc deny";
	feedbackActions.append(sendDeny, plainDeny, feedbackKeys);
	feedback.append(reason, feedbackActions);
	feedback.addEventListener("submit", (submitEvent) => {
		submitEvent.preventDefault();
		const text = reason.value.trim();
		decide({
			approved: false,
			approvalChoice: "deny",
			...(text ? { reason: text } : {}),
		});
	});
	reason.addEventListener("keydown", (keyEvent) => {
		if (composing(keyEvent)) return;
		if (keyEvent.key === "Enter" && !keyEvent.shiftKey) {
			keyEvent.preventDefault();
			keyEvent.stopPropagation();
			feedback.requestSubmit();
		} else if (keyEvent.key === "Escape") {
			keyEvent.preventDefault();
			keyEvent.stopPropagation();
			denyPlain();
		}
	});
	const deny = button(labels.deny, () => {
		if (actions.dataset.decided) return;
		feedback.hidden = false;
		deny.setAttribute("aria-expanded", "true");
		reason.focus();
	});
	deny.classList.add("t-ghost");
	deny.setAttribute("aria-expanded", "false");
	const keys = document.createElement("span");
	keys.className = "approval-keys";
	keys.textContent = `${IS_MAC ? "⌘↵" : "Ctrl+Enter"} allow once · Esc deny`;
	actions.append(keys);
	block.append(actions, feedback);
	block.addEventListener("keydown", (keyEvent) => {
		if (actions.dataset.decided) return;
		if (keyEvent.key === "Enter" && (keyEvent.metaKey || keyEvent.ctrlKey)) {
			keyEvent.preventDefault();
			keyEvent.stopPropagation();
			allow.click();
		} else if (keyEvent.key === "Escape") {
			keyEvent.preventDefault();
			keyEvent.stopPropagation();
			denyPlain();
		}
	});
	turn.attention.append(block);
	approvalCards.set(key, {
		block,
		details: block,
		content: block,
		toolRecord: existing,
		turn,
		commandLine,
		diffSlot,
	});
	// A diff that already arrived for this write shows inside the block.
	const diffRecord = diffCards.get(key);
	if (diffRecord) embedDiffInApproval(diffRecord, approvalCards.get(key));
	if (turn.state === "live") turn.state = "waiting";
	foldThinkingWhileWaiting(turn);
	updateWorklog(turn);
	setRunningActivity(
		commandLine
			? `Waiting for approval: ${commandLine}`
			: `Waiting for approval: ${question.textContent}`,
		"waiting",
	);
	document.getElementById("announcer").textContent =
		`Approval needed. ${question.textContent} ${commandLine}`.trim();
	updateThreadState();
	// The block can grow past the fold with nothing else to trigger a
	// scroll; keep it in view for a reader who is following along.
	scrollToLatest();
}

/** Show a write's diff inside its generic approval block, and leave the
 * block as the only place to decide it. */
function embedDiffInApproval(diffRecord, approvalRecord) {
	if (!approvalRecord?.diffSlot || !diffRecord.files?.length) return;
	approvalRecord.diffSlot.replaceChildren(buildDiffView(diffRecord.files));
	approvalRecord.diffSlot.hidden = false;
	diffRecord.content.querySelector(".card-actions")?.remove();
	diffRecord.meta.textContent = "Needs approval";
	setStepState(diffRecord, "waiting");
}

function approvalResult(event) {
	const approved = event.decision === "approved";
	const record = approvalCards.get(eventKey(event.requestId));
	if (record) {
		// Settle the decision into a one-line step in the work log so the
		// record of what was allowed stays reachable after the turn ends.
		record.block.dataset.resolved = approved ? "approved" : "denied";
		record.block.querySelector(".approval-actions")?.remove();
		record.block.querySelector(".approval-feedback")?.remove();
		record.block.querySelector(".approval-diff")?.remove();
		record.block.removeAttribute("tabindex");
		const outcome = document.createElement("p");
		outcome.className = "approval-outcome";
		outcome.append(
			icon(approved ? "check" : "close", { size: "sm" }),
			approved
				? "Allowed"
				: event.reason
					? `Denied · “${event.reason}”`
					: "Denied",
		);
		record.block.append(outcome);
		record.block.dataset.stepKind = "approval";
		record.block.dataset.state = approved ? "done" : "failed";
		addStep(record.block, record.turn);
		if (record.toolRecord) {
			// Merged tool cards resolve their final status from the tool_result
			// that follows (Complete/Failed); this is the immediate transition.
			record.toolRecord.meta.textContent = approved ? "Running" : "Rejected";
			record.toolRecord.details.classList.remove("needs-approval");
			// Time the command from when it was allowed to run, so waiting on
			// the person never counts toward "how long this command takes".
			if (approved) restartStepClock(record.toolRecord);
			setStepState(record.toolRecord, approved ? "running" : "failed");
		}
		if (record.turn.state === "waiting" && !pendingAttentionIn(record.turn))
			record.turn.state = "live";
		updateWorklog(record.turn);
		approvalCards.delete(eventKey(event.requestId));
		if (running && !pendingAttentionCount())
			setRunningActivity(approved ? "Continuing…" : "Approval denied");
	}
	const diffRecord = diffCards.get(eventKey(event.requestId));
	if (diffRecord) {
		diffRecord.applied = approved;
		// A write can also be decided from outside the Diff card's own
		// buttons — settle the card's own state either way instead of leaving
		// it frozen on "Pending" forever with buttons that no longer do anything.
		diffRecord.meta.textContent = approved ? "Applied" : "Rejected";
		setStepState(diffRecord, approved ? "done" : "failed");
		// Once an edit has already been decided there is no action left for
		// the user. Remove the dead Apply/Reject/Open controls instead of
		// leaving a row of disabled buttons under an applied diff.
		diffRecord.content.querySelector(".card-actions")?.remove();
		if (diffRecord.details.closest(".turn-attention")) {
			diffRecord.details.open = false;
			returnFromAttention(diffRecord);
		}
	}
	updateThreadState();
}

function pendingAttentionIn(turn) {
	return (
		turn.attention.querySelector(":scope > :not([data-resolved])") !== null
	);
}

function clarificationRequest(event, runId) {
	// askUser emits this dedicated event rather than a generic tool_request.
	// Suppress its later tool_result as well as any replayed tool message.
	suppressedToolRequestIds.add(eventKey(event.requestId));
	if (clarificationCards.has(eventKey(event.requestId))) return;
	const questions = clarificationQuestions(event);
	const multiple = Array.isArray(event.questions) && event.questions.length > 0;
	const record = card(
		multiple && questions.length > 1
			? `HitchQuill has ${questions.length} questions`
			: "HitchQuill needs your input",
		"",
		"clarification-card",
		true,
	);
	record.meta.textContent = "Waiting for answer";
	record.questions = questions;
	const answers = {};
	const submit = document.createElement("button");
	submit.type = "button";
	submit.className = "clarification-submit";
	submit.textContent = multiple ? "Send answers" : "Send answer";
	submit.disabled = true;
	const send = (answer, perQuestion) => {
		if (record.details.dataset.submitted) return;
		const text = String(answer || "").trim();
		if (!text) return;
		record.details.dataset.submitted = "true";
		for (const control of record.content.querySelectorAll(
			"button, textarea, input",
		))
			control.disabled = true;
		record.meta.textContent = "Sending…";
		vscode.postMessage({
			type: "clarificationAnswer",
			runId,
			requestId: event.requestId,
			answer: text,
			...(perQuestion ? { answers: perQuestion } : {}),
		});
	};
	const complete = () =>
		questions.every((item) => {
			const value = answers[item.id];
			return Array.isArray(value) ? value.length > 0 : Boolean(value?.trim());
		});
	const sendAll = () => {
		if (!complete()) return;
		send(summarizeClarificationAnswers(questions, answers), { ...answers });
	};
	// Several questions are asked one at a time: arrows and a 1/N counter
	// step through them, and the answers settle into the log all together.
	const stepped = multiple && questions.length > 1;
	const groups = [];
	let current = 0;
	const counter = document.createElement("span");
	counter.className = "clarification-counter";
	counter.setAttribute("aria-live", "polite");
	const stepButton = (name, label, offset) => {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "t-icon-btn clarification-step";
		button.setAttribute("aria-label", label);
		button.append(icon(name, { size: "sm" }));
		button.addEventListener("click", () => showQuestion(current + offset));
		return button;
	};
	const previous = stepButton("chevron-left", "Previous question", -1);
	const next = stepButton("chevron-right", "Next question", 1);
	function showQuestion(index) {
		current = Math.max(0, Math.min(questions.length - 1, index));
		for (const [position, group] of groups.entries())
			group.hidden = position !== current;
		counter.textContent = `${current + 1}/${questions.length}`;
		previous.disabled = current === 0;
		next.disabled = current === questions.length - 1;
	}
	if (stepped) {
		const nav = document.createElement("div");
		nav.className = "clarification-nav";
		nav.append(previous, counter, next);
		record.content.append(nav);
	}
	for (const [questionIndex, item] of questions.entries()) {
		const group = document.createElement("fieldset");
		group.className = "clarification-group";
		group.dataset.questionId = item.id;
		groups.push(group);
		const legend = document.createElement("legend");
		legend.className = "clarification-question";
		if (item.header && multiple) {
			const chip = document.createElement("span");
			chip.className = "t-tag clarification-header";
			chip.textContent = item.header;
			legend.append(chip, " ");
		}
		legend.append(item.question);
		group.append(legend);
		const actions = document.createElement("div");
		actions.className = "card-actions";
		actions.classList.add("clarification-options");
		if (item.multiSelect) actions.setAttribute("aria-label", "Choose any");
		const other = document.createElement(multiple ? "input" : "textarea");
		other.className = multiple ? "clarification-other" : "clarification-input";
		if (!multiple) other.rows = 2;
		other.maxLength = 4000;
		other.placeholder = multiple ? "Other…" : "Or type your own answer…";
		other.setAttribute(
			"aria-label",
			multiple ? `Other answer to: ${item.question}` : "Your answer",
		);
		const refresh = () => {
			for (const option of actions.querySelectorAll("button")) {
				const value = answers[item.id];
				const chosen = Array.isArray(value)
					? value.includes(option.dataset.answer)
					: value === option.dataset.answer;
				option.setAttribute("aria-pressed", String(chosen));
				option.classList.toggle("clarification-chosen", chosen);
			}
			submit.disabled = multiple ? !complete() : !other.value.trim();
		};
		for (const [index, option] of item.options.entries()) {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "t-btn";
			button.dataset.answer = option.label;
			const label = document.createElement("span");
			label.className = "clarification-option-label";
			label.textContent = clarificationChoiceLabel(
				option.label,
				multiple && item.recommended && option.label === item.recommended
					? 0
					: index,
				item.recommended,
			);
			button.append(label);
			if (option.description) {
				const description = document.createElement("span");
				description.className = "clarification-option-description";
				description.textContent = option.description;
				button.append(description);
			}
			button.addEventListener("click", () => {
				if (!multiple) {
					send(option.label);
					return;
				}
				if (item.multiSelect) {
					const current = Array.isArray(answers[item.id])
						? answers[item.id]
						: [];
					answers[item.id] = current.includes(option.label)
						? current.filter((value) => value !== option.label)
						: [...current, option.label];
				} else answers[item.id] = option.label;
				other.value = "";
				refresh();
				// One single-choice question answered by a click needs no extra
				// Send step.
				if (questions.length === 1 && !item.multiSelect) sendAll();
				// A pick moves on to the next question; the last one waits for Send.
				else if (stepped && !item.multiSelect) {
					if (questionIndex < questions.length - 1)
						setTimeout(() => {
							if (current === questionIndex) showQuestion(questionIndex + 1);
						}, 160);
					else if (complete()) submit.focus();
				}
			});
			actions.append(button);
		}
		other.addEventListener("input", () => {
			if (multiple) {
				const value = other.value.trim();
				if (value) answers[item.id] = item.multiSelect ? [value] : value;
				else delete answers[item.id];
			}
			refresh();
		});
		other.addEventListener("keydown", (keyEvent) => {
			if (composing(keyEvent)) return;
			if (keyEvent.key !== "Enter" || keyEvent.shiftKey) return;
			keyEvent.preventDefault();
			if (multiple) {
				if (complete()) sendAll();
				else if (questionIndex < questions.length - 1) {
					showQuestion(questionIndex + 1);
					groups[questionIndex + 1]?.querySelector("button")?.focus();
				}
			} else send(other.value);
		});
		group.append(actions, other);
		record.content.append(group);
	}
	if (stepped) showQuestion(0);
	submit.addEventListener("click", () => {
		if (multiple) sendAll();
		else send(record.content.querySelector(".clarification-input")?.value);
	});
	record.content.append(submit);
	clarificationCards.set(eventKey(event.requestId), record);
	const turn = record.details.closest(".turn")?.turnRecord;
	if (turn?.state === "live") turn.state = "waiting";
	foldThinkingWhileWaiting(turn);
	updateWorklog(turn);
	setRunningActivity(
		questions.length > 1
			? `Waiting for your answers (${questions.length} questions)…`
			: "Waiting for your answer…",
		"waiting",
	);
	document.getElementById("announcer").textContent =
		`HitchQuill asked: ${questions.map((item) => item.question).join(" ")}`;
	updateThreadState();
	scrollToLatest();
}

// An answered or expired question becomes a step in the work log; it keeps
// its question, choices and answer.
function settleClarification(record) {
	// The record keeps every question and its answer on show, not one at a time.
	record.content.querySelector(".clarification-nav")?.remove();
	for (const group of record.content.querySelectorAll(".clarification-group"))
		group.hidden = false;
	record.details.dataset.resolved = "true";
	record.details.dataset.stepKind = "approval";
	const turn = record.details.closest(".turn")?.turnRecord;
	if (turn) {
		addStep(record.details, turn);
		if (turn.state === "waiting" && !pendingAttentionIn(turn))
			turn.state = "live";
		updateWorklog(turn);
	}
	setStepState(record, "done");
	updateThreadState();
}

function clarificationAnswer(event) {
	const record = clarificationCards.get(eventKey(event.requestId));
	if (!record) return;
	record.meta.textContent = "Answered";
	const groups = [...record.content.querySelectorAll(".clarification-group")];
	const perQuestion =
		event.answers && typeof event.answers === "object" ? event.answers : null;
	for (const group of groups) {
		const id = group.dataset.questionId;
		const raw = perQuestion
			? perQuestion[id]
			: groups.length === 1
				? event.answer
				: undefined;
		const values = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String);
		const matched = new Set();
		for (const button of group.querySelectorAll(
			".clarification-options button",
		)) {
			button.disabled = true;
			button.classList.remove("clarification-chosen");
			button.removeAttribute("aria-pressed");
			if (values.includes(button.dataset.answer)) {
				button.classList.add("clarification-selected");
				button.setAttribute("aria-label", `Selected: ${button.textContent}`);
				matched.add(button.dataset.answer);
			}
		}
		group.querySelector(".clarification-input, .clarification-other")?.remove();
		const custom = values.filter((value) => !matched.has(value));
		if (custom.length) {
			const answer = document.createElement("p");
			answer.className = "clarification-custom-answer";
			const label = document.createElement("strong");
			label.textContent = "Your answer: ";
			answer.append(label, document.createTextNode(custom.join(", ")));
			group.append(answer);
		}
	}
	record.content.querySelector(".clarification-submit")?.remove();
	record.details.open = true;
	clarificationCards.delete(eventKey(event.requestId));
	settleClarification(record);
}

function expireClarifications(runId) {
	for (const [key, record] of clarificationCards) {
		if (runId && !key.startsWith(`${runId}:`)) continue;
		record.meta.textContent = "No longer pending";
		for (const actions of record.content.querySelectorAll(".card-actions"))
			actions.remove();
		for (const field of record.content.querySelectorAll(
			"textarea, input, button",
		))
			field.disabled = true;
		clarificationCards.delete(key);
		settleClarification(record);
	}
}

// Renders a preview's unified diffs directly in the card body (colored
// +/- lines, same as a side-by-side diff editor would show) instead of
// making a click through to "Open diff" the only way to see what changed.
function buildDiffView(files) {
	const wrapper = document.createElement("div");
	const multiple = files.length > 1;
	wrapper.className = `diff-view${multiple ? " diff-view-multiple" : ""}`;
	for (const file of files) {
		const pre = document.createElement("pre");
		pre.className = "diff-file";
		const language = file.path.split(".").pop() || "text";
		for (const line of numberedDiffLines(file.unified)) {
			const lineElement = document.createElement("div");
			lineElement.className = `diff-line diff-line-${line.kind}`;
			if (line.kind === "hunk" || line.kind === "meta") {
				lineElement.textContent = line.text;
			} else {
				const marker =
					line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
				for (const [side, number] of [
					["old", line.oldLine],
					["new", line.newLine],
				]) {
					const gutter = document.createElement("span");
					gutter.className = `diff-line-number diff-line-number-${side}`;
					gutter.textContent = number === null ? "" : String(number);
					gutter.setAttribute(
						"aria-label",
						number === null ? "" : `${side} line ${number}`,
					);
					lineElement.append(gutter);
				}
				const markerElement = document.createElement("span");
				markerElement.className = "diff-marker";
				markerElement.textContent = marker;
				const codeElement = document.createElement("span");
				codeElement.className = "diff-code";
				codeElement.innerHTML = highlightCode(line.text, language).html;
				lineElement.append(markerElement, codeElement);
			}
			pre.append(lineElement);
		}
		if (!multiple) {
			wrapper.append(pre);
			continue;
		}
		const section = document.createElement("details");
		section.className = "diff-file-section";
		const header = document.createElement("summary");
		header.className = "diff-file-header";
		const identity = document.createElement("span");
		identity.className = "diff-file-identity";
		const fileName = document.createElement("strong");
		fileName.className = "diff-file-name";
		fileName.textContent = file.path.split(/[\\/]/).pop() || file.path;
		const directory = document.createElement("span");
		directory.className = "diff-file-directory";
		directory.textContent = file.path;
		identity.append(fileName, directory);
		const stats = diffStats([file]);
		const fileStats = document.createElement("span");
		fileStats.className = "diff-summary diff-file-stats";
		fileStats.innerHTML = `<span class="diff-added">+${stats.added}</span> <span class="diff-deleted">−${stats.deleted}</span>`;
		header.append(identity, fileStats);
		section.append(header, pre);
		wrapper.append(section);
	}
	return wrapper;
}

function diffStats(files) {
	let added = 0;
	let deleted = 0;
	for (const file of files) {
		for (const line of (file.unified || "").split("\n")) {
			if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
			else if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
		}
	}
	return { added, deleted };
}

function samePaths(left, right) {
	if (left.length !== right.length) return false;
	const expected = new Set(left);
	return right.every((path) => expected.has(path));
}

function attachCheckpoint(record, checkpoint) {
	if (!record || record.checkpointId) return false;
	record.checkpointId = checkpoint.id;
	const footer = document.createElement("div");
	footer.className = "diff-checkpoint";
	const label = document.createElement("span");
	label.textContent = checkpoint.createdAt
		? `Checkpoint saved · ${new Date(checkpoint.createdAt).toLocaleTimeString()}`
		: "Checkpoint saved";
	footer.append(label);
	if (checkpoint.id) {
		cardButton(footer, "Restore", {
			type: "restoreCheckpoint",
			checkpointId: checkpoint.id,
		});
	}
	record.content.append(footer);
	return true;
}

function diffCard(event, runId) {
	const preview = event.preview || {};
	const files = Array.isArray(preview.files) ? preview.files : [];
	const paths = files.map((file) => file.path).filter(Boolean);
	const primaryPath = paths[0] || preview.path || "Proposed changes";
	const fileName = primaryPath.split(/[\\/]/).pop() || primaryPath;
	// A step in the work log: collapsed to "Edited <file> +14 −3". It opens in
	// the turn's attention slot instead when the edit waits for approval.
	const record = card(
		files.length > 1 ? `Edited ${files.length} files` : `Edited ${fileName}`,
		"",
		"diff-card",
		false,
	);
	record.meta.textContent = preview.checkpointId ? "Checkpointed" : "Pending";
	renderStepTitle(
		record.title,
		"Edited",
		files.length > 1 ? `${files.length} files` : primaryPath,
	);
	const heading = document.createElement("div");
	heading.className = "diff-heading";
	const path = document.createElement(files.length === 1 ? "button" : "span");
	path.className = "diff-path";
	path.textContent =
		files.length > 1
			? `${files.length} files changed · expand a file to review`
			: primaryPath;
	if (files.length === 1) {
		path.type = "button";
		path.title = "Open this file at the change";
		const firstChange = numberedDiffLines(files[0].unified).find(
			(line) => line.kind === "add" || line.kind === "del",
		);
		path.addEventListener("click", () =>
			vscode.postMessage({
				type: "openFileChange",
				path: primaryPath,
				line: firstChange?.newLine || firstChange?.oldLine || 1,
			}),
		);
	}
	const stats = diffStats(files);
	const summary = document.createElement("span");
	summary.className = "diff-summary";
	const additions = document.createElement("span");
	additions.className = "diff-added";
	additions.textContent = `+${stats.added}`;
	const deletions = document.createElement("span");
	deletions.className = "diff-deleted";
	deletions.textContent = `−${stats.deleted}`;
	summary.append(additions, " ", deletions);
	heading.append(path, summary);
	record.content.append(heading);
	record.result.replaceChildren(
		additions.cloneNode(true),
		" ",
		deletions.cloneNode(true),
	);
	if (files.length > 0) {
		record.content.append(buildDiffView(files));
	}
	const actions = appendCardActions(record);
	cardButton(
		actions,
		"Apply",
		{ type: "apply", requestId: preview.requestId },
		true,
	);
	cardButton(actions, "Reject", {
		type: "reject",
		requestId: preview.requestId,
	});
	cardButton(actions, "Open in editor", {
		type: "preview",
		requestId: preview.requestId,
	});
	record.details.dataset.requestId = preview.requestId || "";
	record.details.dataset.runId = runId || "";
	// For the activity line: lines changed, files touched, files it creates.
	record.details.dataset.added = String(stats.added);
	record.details.dataset.deleted = String(stats.deleted);
	record.details.dataset.files = String(Math.max(1, files.length));
	record.details.dataset.created = String(files.filter(diffCreatesFile).length);
	record.runId = runId || "";
	record.files = files;
	record.applied = Boolean(preview.applied);
	record.paths = paths.length > 0 ? paths : [primaryPath];
	if (preview.checkpointId) record.checkpointId = preview.checkpointId;
	diffCards.set(eventKey(preview.requestId), record);
	setStepState(record, "done");
	// The write's approval arrived first and is already waiting in a generic
	// block: show this diff there and keep that block the one decision point.
	const pendingApproval = approvalCards.get(eventKey(preview.requestId));
	if (pendingApproval && !record.applied)
		embedDiffInApproval(record, pendingApproval);
}

function renderRunChanges(runId) {
	if (!runId || summarizedChangeRuns.has(runId)) return;
	const records = [...diffCards.values()].filter(
		(record) => record.runId === runId && record.applied,
	);
	if (records.length === 0) return;
	const checkpointIds = [];
	const fileLists = [];
	for (const record of records) {
		if (record.checkpointId && !checkpointIds.includes(record.checkpointId))
			checkpointIds.push(record.checkpointId);
		fileLists.push(record.files || []);
	}
	renderChangeSummary(turns.get(runId) ?? turnFor(), runId, fileLists.flat(), [
		...checkpointIds,
	]);
}

/** Merge per-edit file records into one row per path with summed counts. */
function mergeChangedFiles(fileRecords) {
	const byPath = new Map();
	for (const file of fileRecords) {
		if (!file?.path || isAgentScratchPath(file.path)) continue;
		const stats =
			typeof file.added === "number"
				? { added: file.added, deleted: file.deleted || 0 }
				: diffStats([file]);
		const current = byPath.get(file.path) || {
			path: file.path,
			added: 0,
			deleted: 0,
			unified: file.unified || "",
		};
		current.added += stats.added;
		current.deleted += stats.deleted;
		if (file.unified) current.unified = file.unified;
		byPath.set(file.path, current);
	}
	return [...byPath.values()];
}

// The end-of-turn change summary: files with +/- counts, per-file and
// whole-turn Undo (checkpoint restore), Review, and Commit. Live turns build
// it from applied diffs; restored turns from their persisted edit calls.
function renderChangeSummary(turn, runId, fileRecords, checkpointIds = []) {
	if (!turn || !runId || summarizedChangeRuns.has(runId)) return;
	const files = mergeChangedFiles(fileRecords);
	if (files.length === 0) return;
	summarizedChangeRuns.add(runId);
	queueMicrotask(() => applyUncommitted());
	turn.changedPaths = new Set(files.map((file) => file.path));
	// The review panel lists the same files with the same counts.
	vscode.postMessage({
		type: "turnChanges",
		runId,
		files: files.map(({ path, added, deleted, unified }) => ({
			path,
			added,
			deleted,
			unified,
		})),
		checkpointIds: [...checkpointIds],
	});
	const total = files.reduce(
		(result, file) => ({
			added: result.added + file.added,
			deleted: result.deleted + file.deleted,
		}),
		{ added: 0, deleted: 0 },
	);
	const section = document.createElement("section");
	section.className = "run-changes";
	section.dataset.runId = runId;
	section.dataset.paths = JSON.stringify(files.map((file) => file.path));
	if (checkpointIds.length > 0)
		section.dataset.checkpoints = JSON.stringify(checkpointIds);
	section.setAttribute("aria-label", "Files changed in this turn");
	const header = document.createElement("div");
	header.className = "run-changes-header";
	const glyph = document.createElement("span");
	glyph.className = "run-changes-icon";
	glyph.setAttribute("aria-hidden", "true");
	glyph.append(icon("edit", { size: "sm" }));
	const heading = document.createElement("div");
	heading.className = "run-changes-heading";
	const title = document.createElement("strong");
	title.textContent = `Edited ${files.length} file${files.length === 1 ? "" : "s"}`;
	const totals = document.createElement("div");
	totals.className = "run-changes-totals";
	totals.innerHTML = `<span class="diff-added">+${total.added}</span> <span class="diff-deleted">−${total.deleted}</span>`;
	heading.append(title, totals);
	const actions = document.createElement("div");
	actions.className = "run-changes-actions";
	if (!BUSINESS)
		cardButton(actions, "Review changes", { type: "openChanges" }, false);
	header.append(glyph, heading, actions);
	const list = document.createElement("div");
	list.className = "run-changes-files";
	files.forEach((file, index) => {
		const item = document.createElement("div");
		item.className = "run-changes-item";
		if (index >= 3) item.hidden = true;
		const row = document.createElement("button");
		row.type = "button";
		row.className = "run-changes-file";
		const path = document.createElement("span");
		path.className = "run-changes-path";
		const lastSeparator = Math.max(
			file.path.lastIndexOf("/"),
			file.path.lastIndexOf("\\"),
		);
		const name = document.createElement("strong");
		name.className = "run-changes-name";
		name.textContent = file.path.slice(lastSeparator + 1);
		path.append(name);
		if (lastSeparator >= 0) {
			const directory = document.createElement("span");
			directory.className = "run-changes-directory";
			const segments = file.path
				.slice(0, lastSeparator)
				.split(/[\\/]/)
				.filter(Boolean);
			directory.textContent = `${segments.length > 3 ? "…/" : ""}${segments.slice(-3).join("/")}`;
			path.append(directory);
		}
		path.title = file.path;
		const stats = document.createElement("span");
		stats.className = "run-changes-file-stats";
		stats.innerHTML = `<span class="diff-added">+${file.added}</span> <span class="diff-deleted">−${file.deleted}</span>`;
		const chevron = document.createElement("span");
		chevron.className = "run-changes-chevron";
		chevron.setAttribute("aria-hidden", "true");
		chevron.textContent = "▸";
		// How the change splits between added and removed, in a few blocks.
		const bar = document.createElement("span");
		bar.className = "run-changes-bar";
		bar.setAttribute("aria-hidden", "true");
		const changedLines = file.added + file.deleted;
		const addedBlocks = changedLines
			? Math.round((file.added / changedLines) * 5)
			: 0;
		for (let block = 0; block < 5; block++) {
			const cell = document.createElement("i");
			if (changedLines)
				cell.className =
					block < addedBlocks ? "run-changes-bar-add" : "run-changes-bar-del";
			bar.append(cell);
		}
		row.append(chevron, path, stats, bar);
		const openInEditor = () => {
			const firstChange = numberedDiffLines(file.unified || "").find(
				(line) => line.kind === "add" || line.kind === "del",
			);
			vscode.postMessage({
				type: "openFileChange",
				path: file.path,
				line: firstChange?.newLine || firstChange?.oldLine || 1,
			});
		};
		if (file.unified) {
			// The diff opens right under the file, in the chat: no hover card to
			// chase, and it stays until you close it.
			row.title = `Show what changed in ${file.path}`;
			row.setAttribute("aria-expanded", "false");
			let detail;
			row.addEventListener("click", () => {
				const wasOpen = row.getAttribute("aria-expanded") === "true";
				row.setAttribute("aria-expanded", String(!wasOpen));
				chevron.textContent = wasOpen ? "▸" : "▾";
				if (!detail) {
					detail = document.createElement("div");
					detail.className = "run-changes-detail";
					const open = document.createElement("button");
					open.type = "button";
					open.className = "run-changes-open";
					open.textContent = "Open file";
					open.addEventListener("click", openInEditor);
					detail.append(buildDiffView([file]), open);
					item.append(detail);
				}
				detail.hidden = wasOpen;
			});
		} else {
			row.title = `Open ${file.path}`;
			row.setAttribute("aria-label", `Open ${file.path}`);
			row.addEventListener("click", openInEditor);
		}
		item.append(row);
		list.append(item);
	});
	section.append(header, list);
	if (files.length > 3) {
		const more = document.createElement("button");
		more.type = "button";
		more.className = "run-changes-more";
		more.textContent = `Show ${files.length - 3} more file${files.length - 3 === 1 ? "" : "s"}`;
		more.setAttribute("aria-expanded", "false");
		more.addEventListener("click", () => {
			const expanded = more.dataset.expanded === "true";
			for (const row of [...list.children].slice(3)) row.hidden = expanded;
			more.dataset.expanded = String(!expanded);
			more.textContent = expanded
				? `Show ${files.length - 3} more files`
				: "Show fewer files";
			more.setAttribute("aria-expanded", String(!expanded));
		});
		section.append(more);
	}
	turn.footer.prepend(section);
}

// The review panel's Terminal tab opens a command's card in the transcript.
function revealStep(requestId) {
	const record = toolCards.get(eventKey(requestId));
	const element = record?.details;
	if (!element?.isConnected) return;
	revealElement(element);
	if (element.tagName === "DETAILS") element.open = true;
	scrollWithinMessages(element, "center");
	element.querySelector("summary")?.focus();
}

function checkpointCard(event) {
	const checkpoint = event.checkpoint || {};
	const checkpointPaths = Array.isArray(checkpoint.paths)
		? checkpoint.paths
		: [];
	const matchingDiff = [...diffCards.values()]
		.reverse()
		.find(
			(record) =>
				!record.checkpointId && samePaths(record.paths || [], checkpointPaths),
		);
	if (matchingDiff && attachCheckpoint(matchingDiff, checkpoint)) return;
	const paths = checkpointPaths.join("\n");
	const record = card(
		"Checkpoint",
		paths || "Workspace checkpoint created.",
		"checkpoint",
	);
	record.meta.textContent = checkpoint.createdAt
		? new Date(checkpoint.createdAt).toLocaleTimeString()
		: "Saved";
	if (checkpoint.id) {
		const actions = appendCardActions(record);
		cardButton(actions, "Restore", {
			type: "restoreCheckpoint",
			checkpointId: checkpoint.id,
		});
	}
}

// Published artifacts (agent "artifact" events, or a Publish update from the
// card itself) render as a card at the end of their turn. One card per
// artifact: a republish updates it in place and moves it to the newest turn.
const artifactCards = new Map();

// Canvas cards in the transcript that are waiting on their first publish.
// The host answers by path; a failure carries none, so every waiting card resets.
const pendingCanvasPublishes = new Map();

function publishLocalCanvas(button) {
	const path = button.dataset.publishCanvas;
	if (!path || button.disabled) return;
	const label = button.querySelector("span");
	button.disabled = true;
	if (label) label.textContent = "Publishing…";
	pendingCanvasPublishes.set(path, button);
	vscode.postMessage({ type: "publishArtifact", path });
}

/** Settles the waiting canvas card(s). On success it returns the one card the
 * published artifact should take the place of, so the file shows as a single
 * card rather than a local one followed by a published one. */
function settleCanvasPublish(path, ok) {
	// The host may report the path differently from the link, so an unknown
	// path settles every waiting card rather than leaving one stuck.
	const entries = pendingCanvasPublishes.has(path)
		? [[path, pendingCanvasPublishes.get(path)]]
		: [...pendingCanvasPublishes];
	let replace = null;
	for (const [key, button] of entries) {
		if (!button) continue;
		const label = button.querySelector("span");
		if (ok) {
			if (label) label.textContent = "Published";
			if (entries.length === 1) replace = button.closest(".canvas-card");
		} else {
			button.disabled = false;
			if (label) label.textContent = "Publish";
		}
		pendingCanvasPublishes.delete(key);
	}
	return replace;
}

/** Makes a card say what Made for you says: "Publish update" only while the
 * file differs from what is published. */
function setArtifactCardState(record, { changed, publishing } = {}) {
	if (publishing) {
		record.publish.disabled = true;
		record.publishLabel.textContent = "Publishing…";
		return;
	}
	record.changed = Boolean(changed);
	record.publish.hidden = !record.changed;
	record.publish.disabled = !record.path;
	record.publishLabel.textContent = "Publish update";
}

/** The last thing the panel said, kept so a card drawn afterwards (a reply
 * rendering again, a reopened chat, a file the agent just wrote) is brought in
 * line too. The host only posts when the states change, so a card that appears
 * later would otherwise stay on "Publish" while Made for you says "Published"
 * or "Publish update". */
let latestArtifactStates = [];

/** The panel's view of every published file, applied to the cards that show them. */
function applyArtifactStates(items = []) {
	latestArtifactStates = items;
	for (const record of artifactCards.values()) {
		const state = items.find(
			(item) =>
				item.url === record.url ||
				(record.path && item.path && sameCanvasPath(item.path, record.path)),
		);
		if (state) setArtifactCardState(record, state);
	}
	// Cards for files still shown as local were drawn before any page was linked
	// to them; they follow the panel too, unless one is mid-publish.
	for (const card of document.querySelectorAll(".canvas-card")) {
		const link = card.querySelector("[data-open-canvas]");
		if (!link || card.querySelector("[data-publish-canvas]:disabled")) continue;
		const path = link.dataset.openCanvas;
		const publishPath = card.dataset.publishPath || "";
		const state = items.find(
			(item) =>
				item.path &&
				(sameCanvasPath(item.path, path) ||
					sameCanvasPath(item.path, publishPath)),
		);
		if (!state || state.publishing) continue;
		// Already drawn for this state: replacing it again would be seen as a new
		// card and run this once more.
		const stateKey = `${state.url}|${state.changed ? 1 : 0}`;
		if (card.dataset.stateKey === stateKey) continue;
		const html = canvasCardForPath(path, publishPath, {
			url: state.url,
			changed: Boolean(state.changed),
		});
		if (!html) continue;
		const wrapper = document.createElement("div");
		wrapper.innerHTML = html;
		const next = wrapper.firstElementChild;
		if (!next) continue;
		if (card.dataset.madeCanvas)
			next.dataset.madeCanvas = card.dataset.madeCanvas;
		next.dataset.stateKey = stateKey;
		card.replaceWith(next);
	}
}

// Cards are drawn again as a reply streams in and when a chat reopens; each new
// canvas or artifact card is brought in line with the panel as it appears.
{
	let pending = false;
	new MutationObserver((records) => {
		if (pending || !latestArtifactStates.length) return;
		const added = records.some((record) =>
			[...record.addedNodes].some(
				(node) =>
					node.nodeType === 1 &&
					(node.matches?.(".canvas-card, .artifact-card") ||
						node.querySelector?.(".canvas-card, .artifact-card")),
			),
		);
		if (!added) return;
		pending = true;
		requestAnimationFrame(() => {
			pending = false;
			applyArtifactStates(latestArtifactStates);
		});
	}).observe(messages, { childList: true, subtree: true });
}

function artifactCard(event = {}, replaceCard = null, inPlace = false) {
	let url;
	try {
		url = new URL(String(event.url || ""));
	} catch {
		return;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return;
	const id = String(event.artifactId || url.href);
	let record = artifactCards.get(id);
	const wasShown = Boolean(record?.element.isConnected);
	if (!wasShown) {
		record = buildArtifactCard(id);
		artifactCards.set(id, record);
	}
	const title = String(event.title || event.path || "Artifact");
	const org = event.visibility === "org";
	record.url = url.href;
	record.path = String(event.path || record.path || "");
	record.element.setAttribute("aria-label", `Artifact: ${title}`);
	record.element.dataset.searchText = `${title} ${url.href} ${record.path}`;
	record.title.textContent = title;
	const at = Date.parse(event.publishedAt || "") || Date.now();
	const time = document.createElement("time");
	time.className = "rel-time";
	time.dataset.createdAt = String(at);
	time.dateTime = new Date(at).toISOString();
	time.title = new Date(at).toLocaleString();
	time.textContent = formatRelativeTime(at);
	const version = Number(event.version);
	record.subtitle.replaceChildren(
		icon(org ? "globe" : "lock", { size: "sm" }),
		[
			org ? "Shared with your org" : "Private",
			"HitchQuill",
			Number.isFinite(version) ? `v${version}` : "",
			event.action === "updated" ? "updated" : "published",
		]
			.filter(Boolean)
			.join(" · "),
		" ",
		time,
	);
	record.link.textContent = `${url.host}${url.pathname}`;
	record.link.title = url.href;
	record.publish.title = record.path
		? `Republish ${record.path} to the same link`
		: "The source file for this artifact is unknown";
	// Just published (or confirmed by the server), so it is current until the
	// panel says the file changed.
	setArtifactCardState(record, { changed: event.changed === true });
	// A canvas card that was just published gives way to this one in place.
	if (replaceCard?.isConnected) replaceCard.replaceWith(record.element);
	else if (!(inPlace && wasShown)) turnFor().footer.append(record.element);
	document.getElementById("announcer").textContent =
		`${event.action === "updated" ? "Updated" : "Published"} artifact: ${title}`;
	scrollToLatest();
}

/** A card for a canvas or page the agent just wrote, whatever words it used to
 * say so. Skipped when the reply already has one for the file, or the file is
 * already shown as published. */
function canvasMadeCard(data) {
	const path = String(data.path || "");
	if (!path) return;
	const same = (value) =>
		sameCanvasPath(value, path) || sameCanvasPath(value, data.publishPath);
	for (const card of document.querySelectorAll(
		".canvas-card [data-open-canvas]",
	))
		if (same(card.dataset.openCanvas)) return;
	for (const record of artifactCards.values())
		if (record.element.isConnected && same(record.path)) return;
	const html = canvasCardForPath(
		path,
		data.publishPath || "",
		data.published || null,
	);
	if (!html) return;
	const wrapper = document.createElement("div");
	wrapper.innerHTML = html;
	const card = wrapper.firstElementChild;
	if (!card) return;
	// Marked so the reply's own card for the same file can replace it: the file
	// is written before the reply that mentions it has finished streaming.
	card.dataset.madeCanvas = "1";
	turnFor().footer.append(card);
	scrollToLatest();
}

/** Drops the card added when a canvas was written once the reply shows its own
 * card for the same file, so the file is not offered twice. */
function dropMadeCanvasDuplicates(replyContent) {
	const own = [
		...replyContent.querySelectorAll(".canvas-card [data-open-canvas]"),
	].map((link) => link.dataset.openCanvas);
	if (!own.length) return;
	for (const card of document.querySelectorAll(
		".canvas-card[data-made-canvas]",
	)) {
		const path = card.querySelector("[data-open-canvas]")?.dataset.openCanvas;
		if (path && own.some((value) => sameCanvasPath(value, path))) card.remove();
	}
}

// Inline mockups (the show_mockup tool): the design is drawn in a sandboxed
// frame under the turn, with the page's own theme. A live call and a restored
// chat both reach attachMockup(); the id keeps it to one card per call.
const mockupCards = new Map();

/** The app's colors and font as the mockup's CSS variables. */
function mockupTheme() {
	const style = getComputedStyle(document.body);
	const read = (name, fallback = "") =>
		style.getPropertyValue(name).trim() || fallback;
	const background = read("--t-surface-0", read("--vscode-editor-background"));
	return {
		bg: background,
		fg: read("--t-fg"),
		muted: read("--t-muted"),
		border: read("--t-line", read("--vscode-panel-border")),
		accent: read("--t-accent"),
		font: read("--t-font"),
		scheme: document.body.classList.contains("vscode-light") ? "light" : "dark",
	};
}

function attachMockup(record, request) {
	const args = request.arguments || {};
	const source = String(request.html ?? args.html ?? "");
	const id = String(request.id || "");
	if (!source || (id && mockupCards.has(id))) return;
	const turn = record.details?.closest(".turn")?.turnRecord;
	if (!turn) return;
	const title = String(request.title ?? args.title ?? "").trim();
	const element = buildMockupCard(source, title);
	if (id) mockupCards.set(id, element);
	// The live preview of this call, if there was one, gives way to the card.
	const draft = takeMockupDraft(id);
	if (draft?.element.isConnected) draft.element.replaceWith(element);
	else turn.footer.append(element);
	touchTurn(turn);
	scrollToLatest();
}

// While the model writes a mockup, its html arrives in pieces (mockup_draft
// events). They draw a live preview, scripts left out, that the finished call's
// card replaces. Calls the provider streams no pieces for just get the card.
const mockupDrafts = new Map();
const MOCKUP_DRAFT_RENDER_MS = 300;

function takeMockupDraft(id) {
	const draft = mockupDrafts.get(id) ?? [...mockupDrafts.values()].pop();
	if (!draft) return undefined;
	for (const [key, value] of mockupDrafts)
		if (value === draft) mockupDrafts.delete(key);
	clearTimeout(draft.timer);
	return draft;
}

function dropMockupDrafts() {
	for (const draft of mockupDrafts.values()) {
		clearTimeout(draft.timer);
		draft.element.remove();
	}
	mockupDrafts.clear();
}

function mockupDraftPiece(event) {
	const id = String(event.id || "");
	if (!id || typeof event.append !== "string") return;
	let draft = mockupDrafts.get(id);
	if (!draft) {
		const element = buildMockupCard("", event.title || "", { draft: true });
		draft = { element, source: "", title: event.title || "", timer: 0 };
		mockupDrafts.set(id, draft);
		turnFor().footer.append(element);
	}
	draft.source += event.append;
	if (event.title && event.title !== draft.title) {
		draft.title = event.title;
		draft.element.querySelector(".mockup-title").textContent =
			`${event.title} · drawing…`;
	}
	if (draft.timer) return;
	draft.timer = setTimeout(() => {
		draft.timer = 0;
		draft.element.mockup.show(draft.source);
		scrollToLatest();
	}, MOCKUP_DRAFT_RENDER_MS);
}

function buildMockupCard(source, title, { draft = false } = {}) {
	const element = document.createElement("figure");
	element.className = "mockup-card";
	element.setAttribute("aria-label", `Mockup${title ? `: ${title}` : ""}`);
	const header = document.createElement("figcaption");
	header.className = "mockup-header";
	const name = document.createElement("span");
	name.className = "mockup-title";
	name.textContent = draft
		? `${title || "Mockup"} · drawing…`
		: title || "Mockup";
	const actions = document.createElement("div");
	actions.className = "mockup-actions";
	actions.hidden = draft;
	const copy = document.createElement("button");
	copy.type = "button";
	copy.className = "t-btn t-ghost";
	const copyLabel = document.createElement("span");
	copyLabel.textContent = "Copy source";
	copy.append(icon("copy", { size: "sm" }), copyLabel);
	const open = document.createElement("button");
	open.type = "button";
	open.className = "t-btn t-ghost";
	open.append(icon("canvas", { size: "sm" }), "Open as canvas");
	actions.append(copy, open);
	header.append(name, actions);
	const body = document.createElement("div");
	body.className = "mockup-body";
	let frame;
	let height = 160;
	// The frame is sandboxed with scripts only (no same-origin grant): it runs the
	// design's script in an opaque origin and can reach nothing of the chat. A new
	// frame loads beside the old one and takes its place once it has drawn, so a
	// live preview updates without flashing.
	const show = (html) => {
		const token = `m${Math.random().toString(36).slice(2)}`;
		const next = document.createElement("iframe");
		next.className = "mockup-frame";
		next.title = title ? `Mockup: ${title}` : "Mockup";
		next.setAttribute("sandbox", "allow-scripts");
		next.referrerPolicy = "no-referrer";
		next.style.height = `${height}px`;
		const previous = frame;
		frame = next;
		if (previous) next.classList.add("mockup-frame-loading");
		const url = URL.createObjectURL(
			new Blob([mockupDocument(html, { theme: mockupTheme(), token, draft })], {
				type: "text/html",
			}),
		);
		next.src = url;
		const onMessage = (event) => {
			if (event.source !== next.contentWindow) return;
			// A card that left the page stops listening.
			if (!element.isConnected) return next.stopListening();
			if (event.data?.hitchquillMockup !== token) return;
			const reported = clampMockupHeight(event.data.height);
			if (reported) {
				height = reported;
				next.style.height = `${reported}px`;
			}
		};
		window.addEventListener("message", onMessage);
		next.stopListening = () => window.removeEventListener("message", onMessage);
		next.addEventListener(
			"load",
			() => {
				URL.revokeObjectURL(url);
				next.classList.remove("mockup-frame-loading");
				if (previous) {
					previous.stopListening?.();
					previous.remove();
				}
			},
			{ once: true },
		);
		body.append(next);
	};
	element.mockup = { show };
	if (source) show(source);
	copy.addEventListener("click", async () => {
		await copyText(source);
		copyLabel.textContent = "Copied";
		document.getElementById("announcer").textContent = "Mockup source copied";
		setTimeout(() => {
			copyLabel.textContent = "Copy source";
		}, 1500);
	});
	open.addEventListener("click", () =>
		vscode.postMessage({
			type: "saveMockup",
			fileName: mockupFileName(title, source),
			source,
		}),
	);
	element.append(header, body);
	return element;
}

function buildArtifactCard(id) {
	const element = document.createElement("article");
	element.className = "artifact-card";
	element.dataset.artifactId = id;
	const thumb = document.createElement("div");
	thumb.className = "artifact-thumb";
	thumb.setAttribute("aria-hidden", "true");
	for (const variant of ["heading", "", "", "short", "", "short"]) {
		const bar = document.createElement("i");
		if (variant) bar.className = variant;
		thumb.append(bar);
	}
	const meta = document.createElement("div");
	meta.className = "artifact-meta";
	const title = document.createElement("h3");
	title.className = "artifact-title";
	const subtitle = document.createElement("p");
	subtitle.className = "artifact-sub";
	const link = document.createElement("code");
	link.className = "artifact-url";
	const actions = document.createElement("div");
	actions.className = "artifact-actions";
	const open = document.createElement("button");
	open.type = "button";
	open.className = "t-btn t-primary";
	open.append(icon("external", { size: "sm" }), "Open");
	const copy = document.createElement("button");
	copy.type = "button";
	copy.className = "t-btn";
	const copyLabel = document.createElement("span");
	copyLabel.textContent = "Copy link";
	copy.append(icon("link", { size: "sm" }), copyLabel);
	const publish = document.createElement("button");
	publish.type = "button";
	publish.className = "t-btn";
	const publishLabel = document.createElement("span");
	publishLabel.textContent = "Publish update";
	publish.append(icon("upload", { size: "sm" }), publishLabel);
	actions.append(open, copy, publish);
	meta.append(title, subtitle, link, actions);
	element.append(thumb, meta);
	const record = {
		id,
		element,
		title,
		subtitle,
		link,
		publish,
		publishLabel,
		url: "",
		path: "",
	};
	open.addEventListener("click", () =>
		vscode.postMessage({ type: "openExternalLink", url: record.url }),
	);
	copy.addEventListener("click", async () => {
		await copyText(record.url);
		copyLabel.textContent = "Copied";
		document.getElementById("announcer").textContent = "Link copied";
		setTimeout(() => {
			copyLabel.textContent = "Copy link";
		}, 1500);
	});
	publish.addEventListener("click", () => {
		if (!record.path) return;
		publish.disabled = true;
		publishLabel.textContent = "Publishing…";
		vscode.postMessage({
			type: "publishArtifact",
			path: record.path,
			artifactId: record.id,
		});
	});
	return record;
}

async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		// Clipboard access can be denied inside a webview; the host can write it.
		vscode.postMessage({ type: "copy", text });
	}
}

// The assistant's text arrives in bursts interleaved with tool calls/approvals
// ("let me check the timeout", *runs a command*, "that worked, here's why").
// Reusing one message bubble for the whole run merged all of those bursts
// into a single block positioned wherever the FIRST burst landed — so a
// closing summary ended up rendered above the tool calls that produced it.
// Finalizing (and clearing) the active stream right before any new card is
// inserted forces the next text burst to start its own bubble in the right
// place instead.
//
// This only closes the bubble off for layout purposes — it deliberately does
// NOT attach Retry/Copy actions. Those bursts are interstitial explanations
// ("I'll first inspect...") emitted while the turn is still running, not a
// finished reply; giving them a "Retry" affordance mid-run let a user re-send
// that fragment as a brand-new prompt while the real turn was still active.
// Only the actual final segment (handled at the "done" event) gets actions.
//
// Assistant text is already rendered from provider deltas, so this only
// separates transcript bubbles at tool/card boundaries.
function finalizeStream() {
	stream = undefined;
	tidyCheckins();
}

// Only a handful of reasoning-capable providers actually stream a visible
// "reasoning_content" delta over the wire (see provider.ts) — most models
// send nothing here and this card simply never appears, which is the
// honest behavior rather than fabricating a thinking transcript.
// While a run works its thinking reads as plain text (see the live rules in
// chat.css) and finished thinking stays open until settleTurn folds it.
/** The run is waiting for the person (an approval, a question, a plan to
 * review). What the model thought on the way there is not what they need to
 * read; it folds away, and comes back in its "Thought for Ns" row when the run
 * settles. A run that carries on opens it again as it did before. */
function foldThinkingWhileWaiting(turn) {
	for (const details of turn?.openedWhileLive ?? [])
		if (details.dataset?.stepKind === "thinking") details.open = false;
}

function finalizeReasoningCard() {
	reasoningPending = "";
	if (!reasoningCard) return;
	flushStreamRender();
	stream = undefined;
	const seconds = Math.max(
		1,
		Math.round((Date.now() - reasoningStartedAt) / 1000),
	);
	reasoningCard.title.textContent = `Thought for ${seconds}s`;
	// It stays folded unless the person opened it; settling folds it either way
	// (but not when they asked for thinking to stay open).
	const reasoningTurn = reasoningCard.details.closest(".turn")?.turnRecord;
	if (thinkingDisplay === "open") {
		reasoningCard.details.open = true;
	} else if (
		reasoningTurn &&
		(reasoningTurn.state === "live" || reasoningTurn.state === "waiting")
	) {
		reasoningTurn.openedWhileLive ??= new Set();
		reasoningTurn.openedWhileLive.add(reasoningCard.details);
	} else reasoningCard.details.open = false;
	setStepState(reasoningCard, "done");
	reasoningCard = undefined;
}

// ---------------------------------------------------------------------------
// Plans: the live to-do list the agent keeps (update_plan), pinned above the
// composer while its run works, and plan proposals waiting for a decision.

const PLAN_STATUS_WORDS = {
	completed: "Done",
	in_progress: "In progress",
	pending: "To do",
};

function renderPlanList(items) {
	const list = document.createElement("ol");
	list.className = "plan-list";
	for (const item of items) {
		const row = document.createElement("li");
		row.className = "plan-item";
		row.dataset.status = item.status;
		const mark = document.createElement("span");
		mark.className = "plan-mark";
		mark.setAttribute("aria-hidden", "true");
		if (item.status === "in_progress") {
			const dot = document.createElement("span");
			dot.className = "t-dot";
			dot.dataset.state = "running";
			mark.append(dot);
			row.setAttribute("aria-current", "step");
		} else
			mark.append(
				icon(item.status === "completed" ? "check" : "circle", { size: "sm" }),
			);
		const text = document.createElement("span");
		text.className = "plan-text";
		text.textContent = item.text;
		const state = document.createElement("span");
		state.className = "t-visually-hidden";
		state.textContent = ` (${PLAN_STATUS_WORDS[item.status]})`;
		row.append(mark, text, state);
		list.append(row);
	}
	return list;
}

function planMeter(progress) {
	const meter = document.createElement("span");
	meter.className = "plan-meter";
	meter.setAttribute("aria-hidden", "true");
	const fill = document.createElement("span");
	fill.className = "plan-meter-fill";
	fill.style.transform = `scaleX(${progress.total ? progress.done / progress.total : 0})`;
	meter.append(fill);
	return meter;
}

function planPanelVisible() {
	if (!livePlan?.items.length) return false;
	if (livePlan.pinned) return true;
	const turn = livePlan.runId ? turns.get(livePlan.runId) : undefined;
	return (
		running &&
		(!turn || turn.state === "live" || turn.state === "waiting") &&
		(!livePlan.runId || !finishedRunIds.has(livePlan.runId))
	);
}

function renderPlanPanel() {
	if (!planPanel) return;
	const show = planPanelVisible();
	const key = show
		? JSON.stringify([
				livePlan.items,
				livePlan.explanation,
				planPanelExpanded,
				Boolean(livePlan.pinned),
			])
		: "";
	if (key === planPanelKey) return;
	planPanelKey = key;
	planPanel.hidden = !show;
	const focused = planPanel.contains(document.activeElement)
		? document.activeElement.className
		: "";
	planPanel.replaceChildren();
	if (!show) return;
	const progress = planProgress(livePlan.items);
	planPanel.dataset.expanded = String(planPanelExpanded);
	const header = document.createElement("div");
	header.className = "plan-panel-header";
	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.className = "plan-panel-toggle";
	toggle.setAttribute("aria-expanded", String(planPanelExpanded));
	toggle.setAttribute("aria-controls", "plan-panel-list");
	const chevron = icon(planPanelExpanded ? "chevron-down" : "chevron-right", {
		size: "sm",
	});
	const title = document.createElement("strong");
	title.textContent = "Plan";
	const count = document.createElement("span");
	count.className = "plan-count";
	count.textContent = progress.label;
	toggle.append(chevron, icon("checklist", { size: "sm" }), title, count);
	if (!planPanelExpanded && progress.current) {
		const now = document.createElement("span");
		now.className = "plan-now";
		now.textContent = progress.current.text;
		toggle.append(now);
	}
	toggle.addEventListener("click", () => {
		planPanelExpanded = !planPanelExpanded;
		vscode.setState({ ...(vscode.getState() || {}), planPanelExpanded });
		renderPlanPanel();
	});
	header.append(toggle, planMeter(progress));
	if (livePlan.pinned) {
		const close = document.createElement("button");
		close.type = "button";
		close.className = "t-icon-btn plan-panel-close";
		close.setAttribute("aria-label", "Hide plan");
		close.title = "Hide plan";
		close.append(icon("close", { size: "sm" }));
		close.addEventListener("click", () => {
			livePlan.pinned = false;
			renderPlanPanel();
			prompt.focus();
		});
		header.append(close);
	}
	planPanel.append(header);
	if (planPanelExpanded) {
		const list = renderPlanList(progress.items);
		list.id = "plan-panel-list";
		planPanel.append(list);
		if (livePlan.explanation) {
			const note = document.createElement("p");
			note.className = "plan-explanation";
			note.textContent = livePlan.explanation;
			planPanel.append(note);
		}
	}
	if (focused) planPanel.querySelector(`.${focused.split(" ")[0]}`)?.focus();
}

/** The plan as it stood when a turn ended, at the head of its work log. */
function renderTurnPlan(turn) {
	if (!turn?.plan?.items?.length) return;
	const progress = planProgress(turn.plan.items);
	if (!turn.planSlot?.isConnected) {
		turn.planSlot = document.createElement("details");
		turn.planSlot.className = "turn-plan";
		turn.toggle.after(turn.planSlot);
	}
	const summary = document.createElement("summary");
	const label = document.createElement("span");
	label.textContent = "Plan";
	const count = document.createElement("span");
	count.className = "plan-count";
	count.textContent = progress.label;
	summary.append(icon("checklist", { size: "sm" }), label, count);
	const body = [summary, renderPlanList(progress.items)];
	if (turn.plan.explanation) {
		const note = document.createElement("p");
		note.className = "plan-explanation";
		note.textContent = turn.plan.explanation;
		body.push(note);
	}
	const open = turn.planSlot.open;
	turn.planSlot.replaceChildren(...body);
	turn.planSlot.open = open;
	turn.planSlot.dataset.searchText = progress.items
		.map((item) => item.text)
		.join(" ");
	// While the run is live the pinned panel shows this plan.
	turn.planSlot.hidden = turn.state === "live" || turn.state === "waiting";
	updateWorklog(turn);
}

function receivePlan(event, runId) {
	const progress = planProgress(event.items);
	const id = event.runId || runId;
	const previous = livePlan?.runId === id ? livePlan : undefined;
	livePlan = {
		runId: id,
		items: progress.items,
		explanation: event.explanation || "",
		updatedAt: event.updatedAt,
		pinned: previous?.pinned,
	};
	const turn = turnFor(id);
	turn.plan = { items: progress.items, explanation: event.explanation || "" };
	renderTurnPlan(turn);
	renderPlanPanel();
	if (progress.current) setRunningActivity(`${progress.current.text}…`);
	document.getElementById("announcer").textContent =
		`Plan updated: ${progress.label}`;
}

/** /todo: show the latest plan even when nothing is running. */
function showPlan() {
	const latest =
		livePlan ||
		[...turns.values(), ...historyTurnByRun.values()]
			.filter((turn) => turn.plan?.items?.length)
			.map((turn) => ({ runId: turn.runId, ...turn.plan }))
			.at(-1);
	if (!latest?.items?.length) {
		setBanner(
			"No plan yet. HitchQuill keeps a to-do list for tasks with three or more steps.",
			"info",
		);
		return;
	}
	livePlan = { ...latest, pinned: true };
	planPanelExpanded = true;
	renderPlanPanel();
	planPanel.querySelector(".plan-panel-toggle")?.focus();
}

/** The orchestration a proposed plan offers, if it names at least two stages. */
function orchestrationOffer(value) {
	const stages = Array.isArray(value?.stages)
		? value.stages
				.filter(
					(stage) => typeof stage?.title === "string" && stage.title.trim(),
				)
				.map((stage) => ({ ...stage, title: stage.title.trim() }))
		: [];
	if (stages.length < 2) return undefined;
	return {
		reason: typeof value.reason === "string" ? value.reason : undefined,
		stages,
	};
}

function planProposal(event, runId) {
	const key = eventKey(event.requestId);
	if (planCards.has(key)) return;
	const turn = turnFor(runId);
	const block = document.createElement("section");
	block.className = "approval-block plan-proposal";
	block.setAttribute("role", "group");
	block.setAttribute("aria-label", "Proposed plan");
	block.tabIndex = -1;
	const eyebrow = document.createElement("p");
	eyebrow.className = "plan-proposal-eyebrow";
	const steps = planStepCount(event.plan);
	eyebrow.textContent = `Proposed plan${steps ? ` · ${steps} ${steps === 1 ? "step" : "steps"}` : ""}`;
	const question = document.createElement("h3");
	question.className = "approval-question";
	question.textContent = planHeadline(event.plan);
	// The reason in a sentence, and the steps at a glance, so the plan can be
	// judged without opening it.
	const summaryText = planSummary(event.plan);
	const lead = summaryText ? document.createElement("p") : undefined;
	if (lead) {
		lead.className = "plan-proposal-lead";
		lead.textContent = summaryText;
	}
	const outlineItems = planOutline(event.plan);
	const outline = outlineItems.length
		? document.createElement("ol")
		: undefined;
	if (outline) {
		outline.className = "plan-proposal-outline";
		for (const text of outlineItems) {
			const item = document.createElement("li");
			item.textContent = text;
			outline.append(item);
		}
	}
	const note = document.createElement("p");
	note.className = "approval-note";
	note.textContent =
		"Nothing has changed yet. Approve to start implementing it.";
	// A plan the model thinks splits into stages (possibly ones that wait on
	// earlier ones, like build, test, review) can run as an orchestration.
	const offer = orchestrationOffer(event.orchestration);
	let stagesNote;
	if (offer) {
		stagesNote = document.createElement("div");
		stagesNote.className = "approval-note plan-orchestration-note";
		const stagesLabel = document.createElement("span");
		stagesLabel.className = "plan-stages-label";
		stagesLabel.textContent = BUSINESS
			? "Could be split into steps"
			: "Could run as an orchestration";
		const chain = document.createElement("ol");
		chain.className = "plan-stages";
		offer.stages.forEach((stage, index) => {
			if (index) {
				const arrow = document.createElement("li");
				arrow.className = "plan-stage-arrow";
				arrow.setAttribute("aria-hidden", "true");
				arrow.append(icon("chevron-right", { size: "sm" }));
				chain.append(arrow);
			}
			const chip = document.createElement("li");
			chip.className = "plan-stage";
			chip.textContent = stage.title;
			if (stage.model && !BUSINESS) {
				const model = document.createElement("span");
				model.className = "plan-stage-model";
				model.textContent = stage.model;
				chip.append(model);
			}
			if (stage.goal) chip.title = stage.goal;
			chain.append(chip);
		});
		stagesNote.append(stagesLabel, chain);
		if (offer.reason) stagesNote.title = offer.reason;
	}
	// The plan itself opens rendered in the editor (and is saved as Markdown);
	// the card keeps a folded preview so it can still be read in place.
	const preview = document.createElement("details");
	preview.className = "plan-proposal-preview";
	const previewSummary = document.createElement("summary");
	previewSummary.textContent = "Preview here";
	const body = document.createElement("div");
	body.className = "plan-proposal-body markdown";
	setMarkdownImages(event.planImages);
	body.innerHTML = renderMarkdown(event.plan || "");
	setMarkdownImages(undefined);
	preview.append(previewSummary, body);
	const editor = document.createElement("textarea");
	editor.className = "plan-proposal-editor";
	editor.value = event.plan || "";
	editor.hidden = true;
	editor.setAttribute("aria-label", "Edit the plan");
	const feedback = document.createElement("textarea");
	feedback.className = "plan-proposal-feedback";
	feedback.rows = 2;
	feedback.hidden = true;
	feedback.placeholder =
		"What should change? HitchQuill keeps planning with this.";
	feedback.setAttribute("aria-label", "What should change in the plan");
	const actions = document.createElement("div");
	actions.className = "card-actions approval-actions";
	const decide = (decision, extra = {}) => {
		if (actions.dataset.decided) return;
		actions.dataset.decided = "true";
		for (const control of block.querySelectorAll("button, textarea"))
			control.disabled = true;
		status.textContent = "Sending decision…";
		vscode.postMessage({
			type: "planDecision",
			runId,
			requestId: event.requestId,
			decision,
			...extra,
		});
	};
	const button = (label, onClick, primary = false) => {
		const element = document.createElement("button");
		element.type = "button";
		element.className = primary ? "t-btn t-primary" : "t-btn";
		element.textContent = label;
		element.addEventListener("click", onClick);
		return element;
	};
	const keys = document.createElement("span");
	keys.className = "approval-keys";
	keys.textContent = `${IS_MAC ? "⌘↵" : "Ctrl+Enter"} approve`;
	// "Run in the cloud": the options (model and spend limit) appear when it is
	// clicked, with what the task would start from, and Start is the only thing
	// that sends anything.
	const cloudPanel = BUSINESS ? undefined : buildPlanCloudPanel(event);
	if (cloudPanel) cloudPanel.element.hidden = true;
	let view = "review";
	const showActions = () => {
		actions.replaceChildren();
		preview.hidden = view === "edit";
		editor.hidden = view !== "edit";
		feedback.hidden = view !== "feedback";
		if (cloudPanel) cloudPanel.element.hidden = view !== "cloud";
		if (view === "edit") {
			actions.append(
				button(
					"Approve edited plan",
					() => {
						const edited = editor.value.trim();
						if (!edited) return;
						decide(
							"approve",
							edited === (event.plan || "").trim() ? {} : { plan: edited },
						);
					},
					true,
				),
				button("Cancel edit", () => {
					view = "review";
					showActions();
				}),
			);
			editor.focus();
		} else if (view === "feedback") {
			actions.append(
				button(
					"Send feedback",
					() => {
						const text = feedback.value.trim();
						decide("reject", text ? { feedback: text } : {});
					},
					true,
				),
				button("Cancel", () => {
					view = "review";
					showActions();
				}),
			);
			feedback.focus();
		} else if (view === "cloud" && cloudPanel) {
			actions.append(
				button(
					"Start cloud task",
					() => {
						const spend = cloudPanel.spendBudgetUsd();
						if (spend === undefined) {
							cloudPanel.showError();
							return;
						}
						if (actions.dataset.decided) return;
						actions.dataset.decided = "true";
						for (const control of block.querySelectorAll(
							"button, textarea, input, select",
						))
							control.disabled = true;
						status.textContent = "Starting cloud task…";
						vscode.postMessage({
							type: "planCloud",
							runId,
							requestId: event.requestId,
							plan: event.plan || "",
							spendBudgetUsd: spend,
							...(cloudPanel.modelId()
								? { modelId: cloudPanel.modelId() }
								: {}),
						});
					},
					true,
				),
				button("Cancel", () => {
					view = "review";
					showActions();
				}),
			);
		} else {
			const approve = button(
				"Approve & implement",
				() => decide("approve"),
				true,
			);
			approve.dataset.role = "approve";
			actions.append(approve);
			if (offer) {
				const orchestrateLabel = BUSINESS
					? "Split into steps"
					: "Run as orchestration";
				const orchestrate = button(orchestrateLabel, () => {
					// The extension opens the orchestration form with this plan
					// filled in. If it is cancelled nothing changes here.
					orchestrate.disabled = true;
					orchestrate.textContent = "Opening…";
					setTimeout(() => {
						orchestrate.disabled = false;
						orchestrate.textContent = orchestrateLabel;
					}, 4000);
					vscode.postMessage({
						type: "planOrchestrate",
						runId,
						requestId: event.requestId,
						plan: event.plan || "",
						orchestration: offer,
					});
				});
				orchestrate.dataset.role = "orchestrate";
				orchestrate.title =
					offer.reason ||
					(BUSINESS
						? "HitchQuill splits this into steps and keeps track of them"
						: "Start an orchestration: a parent chat runs each stage as its own chat");
				actions.append(orchestrate);
			}
			if (cloudPanel && event.repositories?.length) {
				// A cloud task covers one repository, and this plan reaches into
				// others: one task per repository, each with its own brief.
				const names = event.repositories.map((repo) => repo.name).join(", ");
				const split = button("Split into cloud tasks", () =>
					decide("reject", { feedback: event.splitInstruction || "" }),
				);
				split.dataset.role = "cloud";
				split.title = `This plan also changes ${names}. A cloud task covers one repository, so HitchQuill proposes one cloud task per repository, each with its own instructions.${
					event.repositories.some((repo) => !repo.reachable)
						? " Any repository a cloud task cannot reach is flagged, with the option to run that part locally."
						: ""
				}`;
				actions.append(split);
			} else if (cloudPanel) {
				const cloud = button("Run in the cloud", () => {
					view = "cloud";
					showActions();
					cloudPanel.requestBase();
				});
				cloud.dataset.role = "cloud";
				cloud.title = `Run this plan on a remote machine that keeps going when your computer is off. You choose the model and the spend limit (default $${DEFAULT_CLOUD_BUDGET_USD}).`;
				actions.append(cloud);
			}
			actions.append(
				button("Open plan", () => vscode.postMessage({ type: "openPlanFile" })),
				button("Edit", () => {
					view = "edit";
					showActions();
				}),
				button("Keep planning", () => {
					view = "feedback";
					showActions();
				}),
			);
		}
		// Enter in the options is a number field's own, not an approval.
		if (view !== "cloud") actions.append(keys);
	};
	showActions();
	block.addEventListener("keydown", (keyEvent) => {
		if (actions.dataset.decided) return;
		if (keyEvent.key === "Enter" && (keyEvent.metaKey || keyEvent.ctrlKey)) {
			keyEvent.preventDefault();
			keyEvent.stopPropagation();
			actions.querySelector(".t-primary")?.click();
		} else if (keyEvent.key === "Escape" && view !== "review") {
			keyEvent.preventDefault();
			keyEvent.stopPropagation();
			view = "review";
			showActions();
		}
	});
	block.append(
		eyebrow,
		question,
		...(lead ? [lead] : []),
		...(outline ? [outline] : []),
		note,
		...(stagesNote ? [stagesNote] : []),
		preview,
		editor,
		feedback,
		...(cloudPanel ? [cloudPanel.element] : []),
		actions,
	);
	turn.attention.append(block);
	planCards.set(key, {
		block,
		body,
		preview,
		turn,
		plan: event.plan || "",
		// A message typed in the composer while this plan waits. It is not a
		// decision: the agent reads it and works out whether it is about the plan,
		// a new request or a question. False once the plan was decided.
		sendReply: (text) => {
			if (actions.dataset.decided) return false;
			decide("reply", { feedback: text });
			return true;
		},
	});
	if (turn.state === "live") turn.state = "waiting";
	foldThinkingWhileWaiting(turn);
	updateWorklog(turn);
	setRunningActivity("Waiting for you to review the plan", "waiting");
	document.getElementById("announcer").textContent =
		"HitchQuill proposed a plan. Review it to continue.";
	updateThreadState();
	scrollToLatest();
}

/**
 * The model suggests running a task in the cloud. Nothing has started: Start
 * hands the task to the same path as /cloud (push, sign-in, spend), Not now
 * drops it. The spend limit and model are shown, so the click is informed.
 */
/** A key event that belongs to an input method (the person is still composing
 * a character in Chinese, Japanese, Korean…): Enter then commits the
 * composition, it does not send. keyCode 229 is the same signal on engines that
 * report it only there. */
function composing(event) {
	return event.isComposing || event.keyCode === 229;
}

/** The spend limit a plan's "Run in the cloud" starts with. */
const DEFAULT_CLOUD_BUDGET_USD = 10;
/** Where the host's "what would it start from" line for a plan goes. */
const cloudBaseListeners = new Map();
/** The model pickers of open "Run in the cloud" panels, refilled when models load. */
const cloudModelSelects = new Set();

function fillCloudModelSelect(select) {
	const chosen = select.value;
	select.replaceChildren();
	const same = document.createElement("option");
	same.value = "";
	same.textContent = "This chat's model";
	select.append(same);
	for (const item of cachedModels || []) {
		const option = document.createElement("option");
		option.value = item.id;
		option.textContent = item.displayName || item.id;
		select.append(option);
	}
	select.value = [...select.options].some((o) => o.value === chosen)
		? chosen
		: "";
}

function buildPlanCloudPanel(event) {
	const element = document.createElement("div");
	element.className = "plan-cloud-options";
	const note = document.createElement("p");
	note.className = "approval-note";
	note.textContent =
		"Runs on a remote machine and keeps going when your computer is off. Your current work is pushed to a branch for it to start from, and its changes come back as a merge request.";
	const row = document.createElement("div");
	row.className = "plan-cloud-fields";
	const modelLabel = document.createElement("label");
	modelLabel.textContent = "Model";
	const select = document.createElement("select");
	select.setAttribute("aria-label", "Model for the cloud task");
	modelLabel.append(select);
	const budgetLabel = document.createElement("label");
	budgetLabel.textContent = "Spend limit ($)";
	const budget = document.createElement("input");
	budget.type = "number";
	budget.min = "1";
	budget.max = "10000";
	budget.step = "1";
	budget.value = String(DEFAULT_CLOUD_BUDGET_USD);
	budget.setAttribute("aria-label", "Spend limit in dollars");
	budgetLabel.append(budget);
	row.append(modelLabel, budgetLabel);
	const base = document.createElement("p");
	base.className = "approval-note cloud-base";
	base.hidden = true;
	const error = document.createElement("p");
	error.className = "approval-note plan-cloud-error";
	error.hidden = true;
	element.append(note, row, base, error);
	fillCloudModelSelect(select);
	cloudModelSelects.add(select);
	const id = String(event.requestId);
	cloudBaseListeners.set(id, (data) => {
		base.textContent = String(data.text || "");
		base.classList.toggle("cloud-base-far", Boolean(data.far));
		base.hidden = !base.textContent;
	});
	let asked = false;
	return {
		element,
		modelId: () => select.value || undefined,
		/** The limit in dollars, or undefined when it is not a usable number. */
		spendBudgetUsd: () => {
			const value = Number(budget.value);
			return Number.isFinite(value) && value >= 1 && value <= 10000
				? value
				: undefined;
		},
		showError: () => {
			error.textContent = "Enter a spend limit between $1 and $10,000.";
			error.hidden = false;
			budget.focus();
		},
		/** Asks the host once; git can take a moment, so the line fills in after. */
		requestBase: () => {
			if (!cachedModels)
				vscode.postMessage({ type: "requestModels", requestId: `cloud-${id}` });
			if (asked) return;
			asked = true;
			vscode.postMessage({ type: "cloudBaseRequest", requestId: id });
		},
	};
}

// A scheduled task the model suggested: nothing is saved until Create.
const scheduledProposalCards = new Map();
function scheduledTaskProposal(event, runId) {
	const key = String(event.requestId);
	if (scheduledProposalCards.has(key)) return;
	const turn = turnFor(runId);
	const block = document.createElement("section");
	block.className = "approval-block scheduled-proposal";
	block.setAttribute("role", "group");
	block.setAttribute("aria-label", "Suggested scheduled task");
	block.tabIndex = -1;
	const question = document.createElement("h3");
	question.className = "approval-question";
	question.textContent = `Schedule “${event.name || "this task"}”?`;
	const zone = event.schedule && event.schedule.timezone;
	const cloud = event.place === "cloud";
	const trusted = event.permissions === "trusted";
	const where = cloud
		? "in the cloud, even when your computer is off"
		: "on this computer while HitchQuill is open";
	const results =
		event.chatMode === "existing"
			? `Each run reports in ${event.chatId === "this" ? "this chat" : event.chatId ? "the chosen chat" : "one chat its first run starts"}, ${where}.`
			: event.chatMode === "none"
				? `Each run works ${where}, with no chat.`
				: `Each run starts a new chat ${where}.`;
	const extras = [
		event.folder ? `Project: ${event.folder}.` : "",
		event.modelId ? `Model: ${event.modelId}.` : "",
		event.effort ? `Effort: ${event.effort}.` : "",
		event.postMessages
			? "It may post messages with nobody there; you will be asked to approve that."
			: "",
		cloud && event.spendCapUsd > 0
			? `A run stops once it costs $${Number(event.spendCapUsd).toFixed(2)}.`
			: "",
		cloud && event.webhook
			? event.webhookFilter === "gitlab-merge-request-opened"
				? "It also runs when a merge request is opened in GitLab: a link is copied for you to paste in the project's webhook settings."
				: "It also runs when another tool contacts its private link, which is copied for you."
			: "",
		event.notify === "always"
			? "You are told after every run."
			: event.notify === "changes"
				? "You are told when its answer changes."
				: event.notify === "never"
					? "You are not told about its runs."
					: "",
		event.chatMode === "none"
			? ""
			: event.fileInNewFolder
				? event.chatMode === "existing"
					? "Its chat goes in a new folder of its own."
					: "Its chats go in a new folder of their own."
				: event.filingFolderId
					? event.chatMode === "existing"
						? "Its chat is filed in the chat folder chosen for it."
						: "Its chats are filed in the chat folder chosen for them."
					: "",
		event.runAfterSave && event.enabled !== false
			? "It runs once as soon as you create it."
			: "",
		event.enabled === false ? "It is created paused." : "",
	]
		.filter(Boolean)
		.join(" ");
	const note = document.createElement("p");
	note.className = "approval-note";
	note.textContent = `${event.when || "On a schedule"}${zone ? ` (${zone})` : ""}. ${results} ${
		trusted
			? "It may edit files and run commands with nobody there to approve them; you will be asked to confirm."
			: "It can look but not change anything."
	}${extras ? ` ${extras}` : ""} Nothing is saved until you press Create.`;
	const preview = document.createElement("details");
	preview.className = "plan-proposal-preview";
	const summary = document.createElement("summary");
	summary.textContent = "What each run will do";
	const body = document.createElement("div");
	body.className = "plan-proposal-body";
	body.style.whiteSpace = "pre-wrap";
	body.textContent = event.prompt || "";
	preview.append(summary, body);
	const actions = document.createElement("div");
	actions.className = "card-actions approval-actions";
	const create = document.createElement("button");
	create.type = "button";
	create.className = "t-btn t-primary";
	create.textContent = "Create scheduled task";
	const dismiss = document.createElement("button");
	dismiss.type = "button";
	dismiss.className = "t-btn";
	dismiss.textContent = "Not now";
	const settle = (text) => {
		for (const element of block.querySelectorAll(
			".approval-actions, .approval-note, .plan-proposal-preview",
		))
			element.remove();
		question.textContent = text;
		block.dataset.resolved = "true";
	};
	create.addEventListener("click", () => {
		create.disabled = true;
		dismiss.disabled = true;
		create.textContent = "Creating…";
		vscode.postMessage({
			type: "createScheduledProposal",
			requestId: key,
			name: event.name || "",
			prompt: event.prompt || "",
			schedule: event.schedule || {},
			place: event.place,
			permissions: event.permissions,
			modelId: event.modelId,
			effort: event.effort,
			chatMode: event.chatMode,
			chatId: event.chatId,
			filingFolderId: event.filingFolderId,
			folder: event.folder,
			postMessages: event.postMessages,
			enabled: event.enabled,
			notify: event.notify,
			spendCapUsd: event.spendCapUsd,
			webhook: event.webhook,
			webhookFilter: event.webhookFilter,
			fileInNewFolder: event.fileInNewFolder,
			runAfterSave: event.runAfterSave,
		});
	});
	dismiss.addEventListener("click", () => {
		scheduledProposalCards.delete(key);
		settle("Scheduled task not created.");
	});
	actions.append(create, dismiss);
	block.append(question, note, preview, actions);
	turn.attention.append(block);
	scheduledProposalCards.set(key, { block, create, dismiss, settle });
	document.getElementById("announcer").textContent =
		"HitchQuill suggested a scheduled task. Press Create to save it.";
	scrollToLatest();
}
/** How creating it went: settled on success, and left to retry otherwise. */
function scheduledProposalResult(data) {
	const record = scheduledProposalCards.get(String(data.requestId));
	if (!record) return;
	if (data.ok) {
		record.settle(
			data.text || "Scheduled task created. Find it in Library → Scheduled.",
		);
		return;
	}
	record.create.disabled = false;
	record.dismiss.disabled = false;
	record.create.textContent = "Create scheduled task";
	const note = record.block.querySelector(".approval-note");
	if (note) note.textContent = data.text || "The task could not be saved.";
}

const cloudProposalCards = new Map();
// A base line that arrives before its card exists (git answers fast).
const cloudProposalBases = new Map();
function showCloudProposalBase(key, data) {
	const listener = cloudBaseListeners.get(key);
	if (listener) {
		listener(data);
		return;
	}
	const record = cloudProposalCards.get(key);
	if (!record) {
		cloudProposalBases.set(key, data);
		return;
	}
	const line = document.createElement("p");
	line.className = `approval-note cloud-base${data.far ? " cloud-base-far" : ""}`;
	line.textContent = String(data.text || "");
	record.block.querySelector(".approval-note")?.after(line);
}
function cloudTaskProposal(event, runId) {
	// Keyed by the request id alone: the host's base line has no run to name.
	const key = String(event.requestId);
	if (BUSINESS || cloudProposalCards.has(key)) return;
	const turn = turnFor(runId);
	const block = document.createElement("section");
	block.className = "approval-block cloud-proposal";
	block.setAttribute("role", "group");
	block.setAttribute("aria-label", "Suggested cloud task");
	block.tabIndex = -1;
	const question = document.createElement("h3");
	question.className = "approval-question";
	question.textContent = "Run this as a cloud task?";
	const note = document.createElement("p");
	note.className = "approval-note";
	const limit = Number(event.spendBudgetUsd);
	note.textContent = `It runs on a remote machine and keeps going when your computer is off. Your current work is pushed to a branch for it to start from, and its changes come back as a merge request. Spend limit ${
		Number.isFinite(limit) && limit > 0 ? `$${limit}` : "not set"
	}${event.modelId ? ` · model ${event.modelId}` : ""}. Nothing starts until you press Start.`;
	const preview = document.createElement("details");
	preview.className = "plan-proposal-preview";
	const summary = document.createElement("summary");
	summary.textContent = "What it will do";
	const body = document.createElement("div");
	body.className = "plan-proposal-body";
	body.style.whiteSpace = "pre-wrap";
	body.textContent = event.objective || "";
	preview.append(summary, body);
	if (event.repository) {
		const where = document.createElement("p");
		where.className = "approval-note cloud-repository";
		where.textContent = `Repository: ${event.repository}`;
		note.after(where);
	}
	if (event.unreachable) {
		question.textContent = "A cloud task cannot cover this part";
		note.textContent = `${event.unreachable} Run it locally instead: open a chat in a worktree of that repository and paste what it will do (below).`;
		note.classList.add("cloud-base-far");
	}
	const actions = document.createElement("div");
	actions.className = "card-actions approval-actions";
	const start = document.createElement("button");
	start.type = "button";
	start.className = "t-btn t-primary";
	start.textContent = "Start cloud task";
	const dismiss = document.createElement("button");
	dismiss.type = "button";
	dismiss.className = "t-btn";
	dismiss.textContent = "Not now";
	const settle = (text) => {
		for (const element of block.querySelectorAll(
			".approval-actions, .approval-note, .plan-proposal-preview",
		))
			element.remove();
		question.textContent = text;
		block.dataset.resolved = "true";
	};
	start.addEventListener("click", () => {
		start.disabled = true;
		dismiss.disabled = true;
		start.textContent = "Starting…";
		vscode.postMessage({
			type: "startCloudProposal",
			objective: event.objective || "",
			spendBudgetUsd: event.spendBudgetUsd,
			modelId: event.modelId,
			...(event.repository ? { repository: event.repository } : {}),
		});
		// The banner and the chat's notice report how it went.
		settle("Cloud task requested. Follow it in Review → Cloud.");
	});
	dismiss.addEventListener("click", () => settle("Cloud task not started."));
	if (event.unreachable) {
		const local = document.createElement("button");
		local.type = "button";
		local.className = "t-btn t-primary";
		local.textContent = "Copy brief to run locally";
		local.addEventListener("click", () => {
			navigator.clipboard?.writeText(event.objective || "").catch(() => {});
			local.textContent = "Copied";
		});
		actions.append(local, dismiss);
	} else actions.append(start, dismiss);
	block.append(question, note, preview, actions);
	turn.attention.append(block);
	cloudProposalCards.set(key, { block });
	const early = cloudProposalBases.get(key);
	if (early) {
		cloudProposalBases.delete(key);
		showCloudProposalBase(key, early);
	}
	document.getElementById("announcer").textContent =
		"HitchQuill suggested a cloud task. Press Start to run it.";
	scrollToLatest();
}

function settlePlanProposal(record, outcomeText, iconName, resolved) {
	record.block.dataset.resolved = resolved;
	record.block.removeAttribute("tabindex");
	for (const element of record.block.querySelectorAll(
		".approval-actions, .plan-proposal-editor, .plan-proposal-feedback, .approval-note, .plan-orchestration-note, .plan-proposal-lead, .plan-proposal-outline",
	))
		element.remove();
	// The settled plan stays readable but folded in the work log.
	record.preview?.remove();
	const plan = document.createElement("details");
	plan.className = "plan-proposal-settled";
	const summary = document.createElement("summary");
	summary.textContent = "Show plan";
	record.body.hidden = false;
	plan.append(summary, record.body);
	const outcome = document.createElement("p");
	outcome.className = "approval-outcome";
	outcome.append(icon(iconName, { size: "sm" }), outcomeText);
	record.block.append(outcome, plan);
	record.block.dataset.stepKind = "approval";
	record.block.dataset.state = "done";
	addStep(record.block, record.turn);
	// Feedback typed in the composer joins the run's log right after the plan
	// it answers; left at the bottom it ended up below the revised plan.
	if (record.feedbackMessage?.isConnected) {
		// Same placement as a question asked mid-run: it moves out above the
		// answer when the log folds, so it is never lost inside it.
		record.feedbackMessage.classList.add("side-exchange");
		addStep(record.feedbackMessage, record.turn);
	}
	if (record.turn.state === "waiting" && !pendingAttentionIn(record.turn))
		record.turn.state = "live";
	updateWorklog(record.turn);
	updateThreadState();
}

/** The last state each orchestration was seen in, for cards drawn later (the
 * transcript of a reopened chat can arrive after the status). */
const orchestrationCardStates = new Map();

const CARD_STATE_TEXT = {
	running: "running in its own chats",
	stopping: "stopping",
	waiting: "needs you",
	incomplete: "stopped early",
	failed: "failed",
	cancelled: "stopped",
	done: "done",
};

/** The card in the conversation says how the orchestration stands now, not
 * "running" for good: it is drawn once, when the plan was approved. */
function updateOrchestrationCards(folderId, state) {
	if (!folderId) return;
	orchestrationCardStates.set(folderId, state);
	const text = CARD_STATE_TEXT[state];
	if (!text) return;
	for (const card of messages.querySelectorAll(".orchestration-card")) {
		if (card.dataset.folderId !== folderId) continue;
		card.dataset.state = state;
		settleOrchestrationCard(card);
		const detail = card.querySelector(".orchestration-card-detail");
		const steps = Number(card.dataset.steps) || 0;
		if (detail)
			detail.textContent = `${steps ? `${steps} steps · ` : ""}${text}`;
	}
}

/** The card is only there while the orchestration is going: finished, stopped
 * or failed, there is nothing left to open it for. */
const ACTIVE_ORCHESTRATION_STATES = new Set(["running", "stopping", "waiting"]);

function settleOrchestrationCard(card) {
	card.hidden = !ACTIVE_ORCHESTRATION_STATES.has(card.dataset.state);
}

/** The orchestration a plan became, as a card in the chat where the plan was:
 * what it is called, how many steps, and a button that opens it. */
function orchestrationCard(record) {
	record.turn.attention.append(
		orchestrationCardFor(record.orchestration, { live: true }),
	);
}

/** The card itself; where it goes is the caller's choice. */
function orchestrationCardFor(
	{ folderId, title, steps },
	{ live = false } = {},
) {
	const card = document.createElement("div");
	card.dataset.folderId = folderId;
	if (steps) card.dataset.steps = String(steps);
	// It sits among what waits on the person, but asks nothing of them: without
	// this the header said "Waiting for you" for as long as the card was there.
	card.dataset.resolved = "orchestration";
	card.className = "orchestration-card";
	const text = document.createElement("div");
	text.className = "orchestration-card-text";
	const name = document.createElement("strong");
	name.textContent = title || "Orchestration";
	const detail = document.createElement("span");
	detail.className = "orchestration-card-detail";
	// A plan just approved is running. One redrawn from history is hidden until
	// the status says it still is: a finished one never shows.
	const state =
		orchestrationCardStates.get(folderId) ?? (live ? "running" : "");
	if (state) card.dataset.state = state;
	detail.textContent = steps
		? `${steps} steps${CARD_STATE_TEXT[state] ? ` · ${CARD_STATE_TEXT[state]}` : ""}`
		: (CARD_STATE_TEXT[state] ?? "");
	settleOrchestrationCard(card);
	text.append(name, detail);
	const open = document.createElement("button");
	open.type = "button";
	open.className = "t-btn t-primary";
	open.textContent = "Open orchestration";
	open.addEventListener("click", () =>
		vscode.postMessage({ type: "openOrchestration", folderId }),
	);
	card.append(text, open);
	// Not in the plan block: that folds into the work log, and this stays in view.
	return card;
}

function planDecisionResult(event) {
	const key = eventKey(event.requestId);
	const record = planCards.get(key);
	if (!record) return;
	planCards.delete(key);
	const approved = event.decision === "approve";
	if (record.cloudStarted) {
		settlePlanProposal(
			record,
			"Running in the cloud · follow it in Review → Cloud",
			"check",
			"cloud",
		);
		return;
	}
	if (record.orchestrated) {
		settlePlanProposal(
			record,
			"Moved to an orchestration",
			"check",
			"orchestrated",
		);
		if (record.orchestration) orchestrationCard(record);
		return;
	}
	const replied = event.decision === "reply";
	settlePlanProposal(
		record,
		approved
			? "Plan approved · implementing"
			: replied
				? "You sent a message"
				: "Sent back to keep planning",
		approved ? "check" : "refresh",
		approved ? "approved" : "revised",
	);
	if (running && !pendingAttentionCount())
		setRunningActivity(
			approved
				? "Implementing the plan…"
				: replied
					? "Reading your message…"
					: "Revising the plan…",
		);
}

function expirePlanProposals(runId) {
	for (const [key, record] of planCards) {
		if (runId && !key.startsWith(`${runId}:`)) continue;
		planCards.delete(key);
		settlePlanProposal(record, "No longer pending", "clock", "expired");
	}
}

// A steering message sent with Enter during a run reached the model at its
// next step. It shows in the work log where the model picked it up.
function steeringDelivered(event, runId) {
	const id = event.steeringId;
	const durable = durableSteeringQueue.find((item) => item.id === id);
	const pending = queuedUserMessages.get(id);
	const text = durable?.prompt ?? pending?.text ?? "";
	// Read: it stays the message it was while it waited, now marked as read.
	const routed = followUpRoutes.get(id) || {};
	followUpRoutes.set(id, {
		...routed,
		route: routed.route || "steer",
		delivered: true,
	});
	durableSteeringQueue = durableSteeringQueue.filter((item) => item.id !== id);
	queuedUserMessages.delete(id);
	renderSteeringQueue();
	let element = messages.querySelector(
		`.message.user[data-message-id="${CSS.escape(id)}"]`,
	);
	if (!element && text) {
		turnFor(runId);
		element = addMessage(text, "user", {
			id,
			actions: false,
			label: "Your note to this run",
		}).element;
		placeSideExchange(id, runId);
	}
	if (!element) return;
	element.classList.remove("waiting-steer");
	element.querySelector(":scope > .followup-actions")?.remove();
	renderFollowUpLine(id);
	setRunningActivity("Taking your note into account…");
	document.getElementById("announcer").textContent =
		"Your note reached HitchQuill at its next step";
}

// Follow-ups sent while a run works are routed by the daemon (steer the
// run, start a sub-agent, answer on the side, or queue for after). Each one
// keeps a muted line under the message with a "Change" menu.
const followUpRoutes = new Map();

function followUpRouted(event) {
	const id = event.messageId;
	const previous = followUpRoutes.get(id) || {};
	followUpRoutes.set(id, {
		...previous,
		route: event.route,
		reason: event.reason || "",
		subagentId: event.subagentId,
		taskTitle: event.taskTitle,
		forwardedTo: event.forwardedTo,
		wokeWait: event.wokeWait,
		...(event.route === "side_question" ? {} : { side: undefined }),
	});
	if (event.route === "subagent" || event.route === "side_question") {
		// It never waits in the queue: show it in the transcript right away.
		durableSteeringQueue = durableSteeringQueue.filter(
			(item) => item.id !== id,
		);
		const queued = queuedUserMessages.get(id);
		if (queued) queued.showInTranscript = true;
		// A reloaded view has no pending copy: the event carries the text.
		if (
			event.prompt &&
			!queued &&
			!messages.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
		)
			addMessage(event.prompt, "user", { id });
		showQueuedUserMessage(id);
		placeSideExchange(id, event.runId);
	} else {
		// Steered or queued: it lives in the queue area until delivered.
		const delivery = event.route === "steer" ? "next_step" : "after_run";
		const queued = queuedUserMessages.get(id);
		if (queued) queued.delivery = delivery;
		durableSteeringQueue = durableSteeringQueue.map((item) =>
			item.id === id ? { ...item, delivery } : item,
		);
		const element = messages.querySelector(
			`.message.user[data-message-id="${CSS.escape(id)}"]`,
		);
		if (event.route === "queue") element?.remove();
		else if (element) placeSideExchange(id, event.runId);
	}
	renderSteeringQueue();
	renderFollowUpLine(id);
	const line = followUpRouteLine(followUpRoutes.get(id));
	document.getElementById("announcer").textContent = line.title
		? `${line.text}: ${line.title}`
		: line.text;
}

/** A question asked while a run works is shown where it was asked: as a step
 * in that run's work log, so what the run does afterwards reads after it (it
 * used to go after the whole log, so every later step and note showed above
 * the question). When the run ends the log folds away, and the exchange moves
 * out to sit above the answer (see settleTurn). Once the run has ended the
 * exchange simply stays at the bottom. */
function placeSideExchange(messageId, runId) {
	const turn = runId ? turns.get(runId) : undefined;
	if (!turn?.element.isConnected || turnAnswerLocked(turn)) return;
	const element = messages.querySelector(
		`.message.user[data-message-id="${CSS.escape(messageId)}"]`,
	);
	if (!element || element.closest(".turn") === turn.element) return;
	element.classList.add("side-exchange");
	addStep(element, turn);
}

function sideAnswer(event) {
	const id = event.messageId;
	const state = followUpRoutes.get(id) || { route: "side_question" };
	state.side = { status: event.status, text: event.text, error: event.error };
	// The helper's card, once it has one, so the line can link to its steps.
	if (event.subagentId) state.subagentId = event.subagentId;
	followUpRoutes.set(id, state);
	renderFollowUpLine(id);
	if (event.status === "done")
		document.getElementById("announcer").textContent =
			"HitchQuill answered your side question";
}

/** The muted route line (and any side answer) under a follow-up message. */
function renderFollowUpLine(messageId) {
	const state = followUpRoutes.get(messageId);
	const element =
		state &&
		messages.querySelector(
			`.message.user[data-message-id="${CSS.escape(messageId)}"], .message.steer[data-message-id="${CSS.escape(messageId)}"]`,
		);
	if (!element) return;
	element.querySelector(":scope > .followup-route")?.remove();
	element.querySelector(":scope > .side-answer")?.remove();
	const line = followUpRouteLine(state);
	const row = document.createElement("div");
	row.className = "followup-route";
	row.dataset.tone = line.tone;
	row.setAttribute("aria-live", "polite");
	const label = document.createElement("span");
	label.textContent = line.title ? `${line.text}: ` : line.text;
	label.title = state.reason || "";
	row.append(label);
	if (line.title) {
		const link = document.createElement("button");
		link.type = "button";
		link.className = "followup-task-link";
		link.textContent = line.title;
		link.title = "Show the sub-agent's card";
		link.addEventListener("click", () => {
			const record = taskCards.get(state.subagentId);
			if (!record?.details) return;
			record.details.open = true;
			scrollWithinMessages(record.details, "nearest");
			record.details.querySelector("summary")?.focus();
		});
		row.append(link);
	}
	// Its choice can be changed while the run works (not once a steer was read).
	if (running && !(state.route === "steer" && state.delivered))
		row.append(rerouteMenu(messageId, state.route));
	// In reading order: the line, then a waiting note's actions.
	const before = element.querySelector(".message-actions, .message-time");
	element.insertBefore(
		row,
		element.querySelector(":scope > .followup-actions") || before,
	);
	if (state.side?.status === "done" && state.side.text) {
		const reply = document.createElement("div");
		reply.className = "side-answer markdown";
		reply.setAttribute("role", "note");
		reply.setAttribute("aria-label", "Answer on the side");
		reply.innerHTML = renderMarkdown(state.side.text);
		element.insertBefore(reply, before);
	}
}

const REROUTES = [
	{
		route: "steer",
		label: "Steer this run instead",
		hint: "It reads this before its next step",
	},
	{
		route: "subagent",
		label: "Start a sub-agent instead",
		hint: "A separate agent does it alongside this run",
	},
	{
		route: "side_question",
		label: "Answer it on the side instead",
		hint: "Just answer, without changing this run",
	},
	{
		route: "queue",
		label: "Queue it for after the run",
		hint: "Starts when this run ends",
	},
];

/** "Change ▾" beside a routed follow-up: the other routes it can take. */
function rerouteMenu(messageId, current) {
	const trigger = document.createElement("button");
	trigger.type = "button";
	trigger.className = "followup-change";
	const word = document.createElement("span");
	word.textContent = "Change";
	trigger.append(word, icon("chevron-down", { size: "sm" }));
	trigger.title = "Send this somewhere else";
	return choiceMenu({
		trigger,
		label: "Send this somewhere else",
		choices: () => REROUTES.filter((choice) => choice.route !== current),
		onPick: (choice) => rerouteFollowUp(messageId, choice.route),
	}).wrap;
}

function rerouteFollowUp(messageId, route) {
	const state = followUpRoutes.get(messageId) || {};
	followUpRoutes.set(messageId, { ...state, rerouting: true });
	vscode.postMessage({ type: "rerouteFollowUp", messageId, route });
	document.getElementById("announcer").textContent = "Changing where this goes";
}

let lastCompaction = { at: 0, after: undefined };
/** "Context compacted · messages 182k → 24k tokens", where it happened. */
function compactionDivider(event, runId, { history = false } = {}) {
	const after = Number(event.afterTokens ?? event.estimatedTokens);
	if (
		!history &&
		Date.now() - lastCompaction.at < 5000 &&
		lastCompaction.after === after
	)
		return;
	if (!history) lastCompaction = { at: Date.now(), after };
	const text = compactionLabel(event);
	const divider = document.createElement("div");
	divider.className = "compaction-divider";
	divider.setAttribute("role", "separator");
	divider.setAttribute("aria-label", text);
	divider.dataset.searchText = text;
	const label = document.createElement("span");
	label.className = "compaction-label";
	label.append(icon("compress", { size: "sm" }), text);
	label.title =
		"Earlier turns were summarized so the conversation fits the model's context window. The full transcript stays here.";
	divider.append(label);
	clearEmpty();
	// A restored divider sits between turns. Folding it into the previous
	// turn's log would absorb that turn's final answer and stamp "now" on it.
	const turn = history ? undefined : runId ? turns.get(runId) : undefined;
	if (
		turn?.element.isConnected &&
		(turn.steps.children.length || turn.body.children.length)
	) {
		divider.dataset.stepKind = "note";
		addStep(divider, turn);
	} else if (turn?.element.isConnected) turn.element.before(divider);
	else messages.append(divider);
	if (!history) document.getElementById("announcer").textContent = text;
	scrollToLatest();
}

function receiveEvent(event, runId) {
	if (!event) return;
	if (
		event.type === "run_started" ||
		event.type === "message_started" ||
		event.type === "message_queued"
	) {
		clearSendWatch(event.messageId);
		clearDispatchActivity(event.messageId);
	} else if (event.type === "error" && runId === "local") {
		clearSendWatch();
		clearDispatchActivity();
	}
	// Keep compatibility with any queued events buffered before a reset.
	if (deferredQueuedRunId && runId === deferredQueuedRunId) {
		deferredQueuedEvents.push({ event, runId });
		return;
	}
	useRunRenderState(runId);
	currentEventRunId = runId;
	if (!activeRunId || runId === activeRunId) lastProgressAt = Date.now();
	if (event.type === "run_started") {
		dismissErrorActions();
		recordRunStart(runId);
		setQueuedMessageStatus(event.messageId, "");
		if (running && activeRunId && activeRunId !== runId)
			backgroundRunIds.add(activeRunId);
		activeRunId = runId;
		providerRetryMarker = undefined;
		running = true;
		setRunningUI(true);
		setStatus(event.queued ? "Starting queued follow-up…" : "Working…");
		startRunTimer();
		updateThreadState();
	} else if (event.type === "message_queued") {
		const pending = queuedUserMessages.get(event.messageId);
		if (pending?.showInTranscript) {
			pending.showInTranscript = false;
			messages
				.querySelector(
					`.message.user[data-message-id="${CSS.escape(event.messageId)}"]`,
				)
				?.remove();
			renderSteeringQueue();
		}
		if (!isCloudWake(event.messageId))
			setStatus(`Queued steering message · position ${event.position}`);
	} else if (event.type === "task_report") {
		if (
			!messages.querySelector(
				`[data-message-id="${CSS.escape(event.messageId)}"]`,
			)
		)
			addMessage(event.text, "task-report", {
				id: event.messageId,
				label: "Sub-agent result",
				actions: false,
			});
	} else if (event.type === "message_started") {
		recordRunStart(runId);
		finalizeReasoningCard();
		finalizeStream();
		showQueuedUserMessage(event.messageId);
		const queuedMessage = messages.querySelector(
			`[data-message-id="${CSS.escape(event.messageId || "")}"]`,
		);
		if (runId && queuedMessage) {
			queuedRunBoundaries.set(runId, queuedMessage);
			// A queued run's turn may have opened before its prompt was shown.
			const turn = turns.get(runId);
			if (
				turn &&
				queuedMessage.compareDocumentPosition(turn.element) &
					Node.DOCUMENT_POSITION_PRECEDING
			)
				queuedMessage.after(turn.element);
		}
		durableSteeringQueue = durableSteeringQueue.filter(
			(item) => item.id !== event.messageId,
		);
		renderSteeringQueue(durableSteeringQueue);
		activeRunId = runId;
		providerRetryMarker = undefined;
		running = true;
		setRunningUI(true);
		setStatus("Starting queued follow-up…");
		startRunTimer();
	} else if (event.type === "chat_cost") {
		lastChatCost = event.cost;
		if (!contextPopover.hidden) renderContextPopover();
	} else if (event.type === "context_usage") {
		renderContextRing(event.usage);
	} else if (event.type === "context_manifest") {
		renderExactContextManifest(event);
	} else if (event.type === "notice" && event.kind === "compacted") {
		compactionDivider(event, runId);
	} else if (event.type === "notice" && event.kind === "app_control") {
		// HitchQuill is driving another app: the banner carries the Stop that takes
		// control back, the same Stop as the composer's square button.
		setBanner(
			event.message || "HitchQuill is controlling another app.",
			"warning",
			{
				label: "Stop",
				onClick: pressStop,
			},
		);
	} else if (event.type === "notice" && event.kind === "screen_recording") {
		// A recording shows a banner with the Stop that ends it (and the run);
		// when it ends the banner goes and the saved video is named in the notice.
		if (event.level === "warning")
			setBanner(
				event.message || "HitchQuill is recording a window.",
				"warning",
				{
					label: "Stop",
					onClick: pressStop,
				},
			);
		else setBanner("");
	} else if (event.type === "notice" && event.kind === "long_chat") {
		// The chat is long and costly: the button is the one-click way out. The
		// old chat stays in the list; the new one opens in the same folder.
		setBanner(event.message || "", event.level || "info", {
			label: "Start new chat",
			onClick: () => {
				setBanner("");
				vscode.postMessage({ type: "newChat" });
			},
		});
	} else if (event.type === "notice" && event.kind === "provider_retry") {
		startRetryCountdown(event);
	} else if (event.type === "notice" && event.kind === "provider_recovered") {
		stopRetryCountdown("recovered");
		if (providerRetryNoticeActive) setBanner("");
		providerRetryNoticeActive = false;
		providerRetryMarker = undefined;
		setRunningActivity("Continuing…");
	} else if (event.type === "notice") {
		const message = event.message || "";
		if (
			message ===
			"Waiting for sub-agents to finish before completing this chat turn."
		) {
			setRunningActivity("Waiting for sub-agents…");
		} else if (
			/^Model provider recovered after \d+ retr(?:y|ies)\.$/.test(message)
		) {
			if (providerRetryNoticeActive) setBanner("");
			providerRetryNoticeActive = false;
			updateProviderRetryMarker(message, true);
			providerRetryMarker = undefined;
		} else {
			setBanner(message, event.level || "info");
			providerRetryNoticeActive =
				/^Model (?:connection|provider).*Retrying/.test(message);
			if (providerRetryNoticeActive) {
				updateProviderRetryMarker(message);
				setRunningActivity(message);
			}
		}
	} else if (event.type === "reasoning") {
		const piece = event.text || "";
		setRunningActivity("Thinking…");
		// Hidden: the status line still says it is thinking, nothing else shows.
		if (thinkingDisplay === "hidden") {
			// Nothing to build.
		} else if (reasoningCard) {
			stream.text += piece;
			// The typewriter drops a reveal once it has caught up. A later piece of
			// the same thought must put it back, or it is never shown and the
			// thinking reads as cut off mid-sentence when the answer starts.
			activeReveals.add(stream);
		} else {
			// A thought of a few words ("I", "I want") is noise: a model that is
			// told to narrate its next step often stops thinking after its first
			// tokens. The card only appears once there is something to read.
			reasoningPending += piece;
			if (reasoningPending.trim().length >= MIN_THOUGHT_CHARS) {
				finalizeStream();
				reasoningStartedAt = Date.now();
				// One folded "Thinking…" row, not the model's working-out as text:
				// it is there to open, not to read along with.
				reasoningCard = card(
					"Thinking…",
					"",
					"reasoning-card",
					thinkingDisplay === "live" || thinkingDisplay === "open",
				);
				setStepState(reasoningCard, "running");
				stream = {
					kind: "reasoning",
					content: reasoningCard.content,
					text: reasoningPending,
				};
				reasoningPending = "";
				activeReveals.add(stream);
			}
		}
		if (reasoningCard) {
			scheduleStreamRender();
			scrollToLatest();
		}
	} else if (event.type === "text") {
		finalizeReasoningCard();
		if (retryNotice) stopRetryCountdown("recovered");
		if (!stream) {
			stream = addMessage("", "assistant", { actions: false });
			stream.kind = "assistant";
			setRunningActivity("Writing response…");
		}
		stream.text += event.text || "";
		streamedChars += (event.text || "").length;
		activeReveals.add(stream);
		scheduleStreamRender();
	} else if (event.type === "mockup_draft") {
		mockupDraftPiece(event);
		setRunningActivity(`Drawing ${event.title || "a mockup"}`);
	} else if (event.type === "tool_request") {
		finalizeReasoningCard();
		finalizeStream();
		if (event.request?.tool === "askUser")
			suppressedToolRequestIds.add(eventKey(event.request.id));
		else requestTool(event);
		// A wait shows what it waits on, how it checks and how far into its
		// limit it is (showLiveWait); anything else, what it is doing.
		if (event.request?.tool !== "waitFor" || !showLiveWait())
			setRunningActivity(
				event.request?.tool === "askUser"
					? "Waiting for your answer…"
					: activitySentence(event.request || {}),
				"running",
			);
		setLiveCommand(liveCommandText(event.request));
		// waitFor reports its own wait, and askUser is the person's turn.
		liveTool =
			event.request?.tool === "askUser" || event.request?.tool === "waitFor"
				? undefined
				: {
						requestId: event.request?.id,
						startedAt: Date.now(),
						sentence: activitySentence(event.request || {}),
					};
	} else if (event.type === "tool_result") {
		if (liveTool && liveTool.requestId === event.requestId) {
			liveTool = undefined;
			setLiveCommand("");
		}
		if (!suppressedToolRequestIds.has(eventKey(event.requestId)))
			updateTool(event);
		// The wait is over: the model picks up from here, so the live line
		// stops naming it and Stop waiting goes.
		if (liveWaitRecord?.completed) {
			liveWaitRecord = undefined;
			if (!pendingAttentionCount()) setRunningActivity("Thinking…");
		}
	} else if (event.type === "tool_process") {
		attachChatProcess(event);
	} else if (event.type === "tool_process_exit") {
		backgroundProcessExit(event);
	} else if (event.type === "tool_output") {
		appendChatProcessOutput(event);
	} else if (event.type === "clarification_request") {
		finalizeReasoningCard();
		finalizeStream();
		clarificationRequest(event, runId);
	} else if (event.type === "clarification_answer") clarificationAnswer(event);
	else if (event.type === "task") {
		finalizeReasoningCard();
		if (!taskCards.has(event.event?.taskId)) finalizeStream();
		updateTask(event);
		if (runId && event.event?.taskId) {
			if (event.event.type === "failed") {
				if (!failedChildTaskIds.has(runId))
					failedChildTaskIds.set(runId, new Set());
				failedChildTaskIds.get(runId).add(event.event.taskId);
			} else if (event.event.type === "completed") {
				failedChildTaskIds.get(runId)?.delete(event.event.taskId);
				if (
					!failedChildTaskIds.get(runId)?.size &&
					status.textContent === "Partial · sub-agent failed"
				)
					setStatus("Complete");
			}
		}
		// On completion/failure, event.event.title is still the finished
		// subagent's own title (e.g. "Find HitchQuill product info") — leaving
		// that as the running-indicator label makes it look like nothing is
		// happening once the subagent card settles on "Complete", when the
		// parent agent is actually about to pick the result back up. Reset
		// to the same generic "Thinking…" used at run start until the next
		// real event (text/tool/another task) overwrites it.
		// A sub-agent started beside a wait (a follow-up routed to it) leaves
		// the wait on the live line: the run is still waiting, not doing that.
		if (!showLiveWait()) {
			if (event.event?.type === "completed" || event.event?.type === "failed")
				setRunningActivity("Thinking…");
			else if (event.event?.title) setRunningActivity(event.event.title);
		}
	} else if (event.type === "approval_request") {
		// A write's approval is already covered by the Diff card rendered off
		// the earlier edit_preview event for the same requestId — that card's
		// Apply/Reject are the only buttons that should resolve it. Also
		// showing this generic "Approve"/"Reject" prompt merged into the tool
		// card gave a write two independent, racing ways to get approved: a
		// click on either one wrote the file, but only one card's state ever
		// updated, leaving the other stuck showing a stale "Pending"/"Needs
		// approval" as if nothing had happened yet. Only render this prompt
		// for effects (e.g. "execute") that have no diff card of their own.
		const diffRecord =
			event.effect === "write"
				? diffCards.get(eventKey(event.requestId))
				: undefined;
		if (diffRecord && !diffRecord.applied) {
			// The diff card is the approval for a write: lift it out of the
			// collapsed log into the turn's attention slot until decided.
			setStepState(diffRecord, "waiting");
			promoteToAttention(diffRecord);
			setRunningActivity(
				`Waiting for approval: edit ${diffRecord.paths?.[0] || "files"}`,
				"waiting",
			);
		} else if (!diffRecord) {
			// No diff card (yet): the generic block decides this write, so it
			// can never wait without any buttons.
			finalizeReasoningCard();
			finalizeStream();
			approval(event, runId);
		}
	} else if (event.type === "approval") approvalResult(event);
	else if (event.type === "plan") receivePlan(event, runId);
	else if (event.type === "cloud_task_proposal") {
		finalizeReasoningCard();
		finalizeStream();
		cloudTaskProposal(event, runId);
	} else if (event.type === "scheduled_task_proposal") {
		finalizeReasoningCard();
		finalizeStream();
		scheduledTaskProposal(event, runId);
	} else if (event.type === "plan_proposal") {
		finalizeReasoningCard();
		finalizeStream();
		planProposal(event, runId);
	} else if (event.type === "plan_decision") planDecisionResult(event);
	else if (event.type === "steering_delivered") {
		finalizeReasoningCard();
		finalizeStream();
		steeringDelivered(event, runId);
	} else if (event.type === "followup_routed") followUpRouted(event);
	else if (event.type === "side_answer") sideAnswer(event);
	else if (event.type === "artifact") {
		finalizeReasoningCard();
		finalizeStream();
		artifactCard(event);
	} else if (event.type === "edit_preview") {
		finalizeReasoningCard();
		finalizeStream();
		diffCard(event, runId);
	} else if (event.type === "checkpoint") {
		finalizeReasoningCard();
		finalizeStream();
		checkpointCard(event);
	} else if (event.type === "evidence") {
		finalizeReasoningCard();
		finalizeStream();
		const record = card(
			`Evidence · ${event.criterion}`,
			event.artifact || "",
			"evidence-card",
		);
		record.meta.textContent = "Recorded";
	} else if (event.type === "error") {
		dropMockupDrafts();
		backgroundRunIds.delete(runId);
		if (providerRetryNoticeActive) setBanner("");
		if (
			providerRetryNoticeActive &&
			providerRetryMarker?.element?.isConnected
		) {
			providerRetryMarker.content.textContent = `${providerRetryMarker.element.dataset.retryFailure || "Connection error"} · retries exhausted`;
			providerRetryMarker.element.dataset.searchText =
				providerRetryMarker.content.textContent;
		}
		stopRetryCountdown(event.cancelled ? "stopped" : "retries exhausted");
		providerRetryNoticeActive = false;
		expireClarifications(runId);
		expirePlanProposals(runId);
		const failedTurn = turns.get(runId || activeRunId);
		if (failedTurn) failedTurn.answerLocked = true;
		finalizeReasoningCard();
		const ended = addMessage(
			event.cancelled ? "Response stopped." : event.message || "Unknown error",
			event.cancelled ? "notice" : "error",
			{ actions: false, dispatchFailed: runId === "local" },
		);
		// A Stop offers Resume on its own line in the transcript; it leaves
		// with the next message or run like the failure buttons do.
		if (event.cancelled) appendResumeAction(ended.element);
		renderRunChanges(runId || activeRunId);
		settleTurn(runId || activeRunId, event.cancelled ? "stopped" : "failed");
		if (!runId || !activeRunId || runId === activeRunId) {
			running = false;
			activeRunId = undefined;
			setRunningUI(false);
			setStatus(event.cancelled ? "Interrupted" : "Failed");
			stopRunTimer();
		}
		updateThreadState();
		reconcileRunningTasks();
		setRunningUI(running);
		flushStreamRender();
		stream = undefined;
		releaseDeferredQueuedEvents();
	} else if (event.type === "done") {
		dropMockupDrafts();
		backgroundRunIds.delete(runId);
		setRunningUI(running);
		expireClarifications(runId);
		expirePlanProposals(runId);
		if (retryNotice) stopRetryCountdown("recovered");
		finalizeReasoningCard();
		// From here on this run's last text is its answer; a late step must
		// never fold it into the work log.
		const doneTurn = turns.get(runId);
		if (doneTurn) doneTurn.answerLocked = true;
		if (stream?.kind === "assistant" && activeReveals.has(stream)) {
			stream.pendingDone = { usage: event.usage, runId };
		} else {
			if (stream?.kind === "assistant")
				actionsForMessage(stream.element, stream.text, false);
			finishRun(event.usage, runId);
		}
	}
	// Not every branch above scrolls (a background sub-agent's progress
	// update, for instance). scrollToLatest() no-ops unless the reader is
	// already at the bottom, so it is safe to repeat for every event.
	scrollToLatest();
	currentEventRunId = undefined;
}

function renderExactContextManifest(manifest) {
	const prompt = [...messages.querySelectorAll(".message.user")].at(-1);
	if (!prompt) return;
	const existing = prompt.querySelector(":scope > .context-manifest-inline");
	if (existing) existing.remove();
	const record = document.createElement("details");
	record.className = "context-manifest-inline";
	const summary = document.createElement("summary");
	// The business view says what was read, not how many tokens it came to.
	summary.textContent = BUSINESS
		? "What HitchQuill read"
		: `Attached context · ~${Number(manifest.totalEstimatedTokens || 0).toLocaleString("en-US")} tokens`;
	summary.title = `${manifest.provider?.disclosure || "Show attached context"}. This estimate excludes conversation history, instructions, and tools.`;
	const body = document.createElement("div");
	body.className = "context-manifest-popover";
	const destination = document.createElement("div");
	destination.className = "context-budget";
	destination.textContent = `${manifest.provider?.destination === "local" ? "Local only" : "Provider"} · ${manifest.provider?.kind || "configured"} · ${manifest.provider?.model || "default"}`;
	const list = document.createElement("div");
	list.className = "context-manifest-list";
	const grouped = groupContextManifest(manifest.items || []);
	const manifestItemRow = (item) => {
		const details = document.createElement("details");
		details.className = "context-manifest-item";
		const summary = document.createElement("summary");
		summary.textContent = `${item.path} · ${Number(item.estimatedTokens || 0).toLocaleString("en-US")} tokens${item.truncated ? " · truncated" : ""}${item.redacted ? " · secrets redacted" : ""}`;
		const provenance = document.createElement("div");
		provenance.className = "context-budget";
		provenance.textContent = `Reason: ${item.reason} · source: ${item.source || "runtime"} · path: ${item.path}${item.freshness ? ` · refreshed ${item.freshness}` : ""}${item.contentHash ? ` · content ${item.contentHash.slice(0, 12)}` : ""} · original estimate: ${Number(item.originalEstimatedTokens || 0).toLocaleString("en-US")} tokens`;
		const content = document.createElement("pre");
		content.textContent = item.content || "";
		const actions = document.createElement("div");
		actions.className = "card-actions";
		cardButton(actions, "Pin for next turn", {
			type: "pinManifestContext",
			contextItem: item,
		});
		details.append(summary, provenance, content, actions);
		return details;
	};
	for (const item of grouped.shown) list.append(manifestItemRow(item));
	if (grouped.background.length) {
		// What HitchQuill adds on every turn, collapsed into one line. Each item is
		// still listed inside, with its path, reason and exact content.
		const background = document.createElement("details");
		background.className = "context-manifest-background";
		const label = document.createElement("summary");
		label.textContent = `HitchQuill background · ${grouped.background.length} item${grouped.background.length === 1 ? "" : "s"} · ~${grouped.backgroundTokens.toLocaleString("en-US")} tokens`;
		label.title =
			"Workflow rules, the skills and tools catalogs and similar notes HitchQuill adds to every request. Expand to read exactly what was sent.";
		const inner = document.createElement("div");
		inner.className = "context-manifest-list";
		for (const item of grouped.background) inner.append(manifestItemRow(item));
		background.append(label, inner);
		list.append(background);
	}
	for (const item of manifest.omitted || []) {
		const omitted = document.createElement("div");
		omitted.className = "context-budget";
		omitted.textContent = `Not sent · ${item.path} · ${Number(item.originalEstimatedTokens || 0).toLocaleString("en-US")} tokens · context budget boundary`;
		list.append(omitted);
	}
	for (const image of manifest.images || []) {
		const row = document.createElement("div");
		row.className = "context-budget";
		row.textContent = `Image sent · ${image.name || image.id} · ${image.mimeType} · ${Number(image.sizeBytes || 0).toLocaleString("en-US")} bytes`;
		list.append(row);
	}
	body.append(destination, list);
	record.append(summary, body);
	const before = prompt.querySelector(".message-actions, .message-time");
	prompt.insertBefore(record, before);
}

function showQueuedUserMessage(messageId) {
	const queued =
		queuedUserMessages.get(messageId) ||
		(() => {
			const durable = durableSteeringQueue.find(
				(item) => item.id === messageId,
			);
			return durable && { text: durable.prompt, images: durable.images };
		})();
	if (!queued) return;
	if (!messages.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)) {
		addMessage(queued.text, "user", {
			id: messageId,
			images: queued.images,
			context: queued.context,
			contextBudget: queued.contextBudget,
		});
	}
	queuedUserMessages.delete(messageId);
}

/** A queued message to change goes back into the main box, text and pictures,
 * and leaves the queue: it can be reworded, have anything added the box takes
 * (images, files, a mode), be sent right now or queued again. Whatever was
 * already typed there stays above it. */
function moveQueuedToComposer(item) {
	if (!item || item.sending) return false;
	const text = String(item.prompt || "");
	const typed = prompt.value.trim();
	queuedUserMessages.delete(item.id);
	durableSteeringQueue = durableSteeringQueue.filter(
		(entry) => entry.id !== item.id,
	);
	renderSteeringQueue();
	vscode.postMessage({ type: "removeQueued", messageId: item.id });
	for (const image of item.images || [])
		vscode.postMessage({
			type: "attachPastedImage",
			name: image.name,
			mimeType: image.mimeType,
			dataBase64: image.dataBase64,
		});
	prompt.value = typed && text ? `${typed}\n\n${text}` : text || typed;
	autoGrowPrompt();
	saveState();
	prompt.focus();
	prompt.setSelectionRange(prompt.value.length, prompt.value.length);
	return true;
}

/** Up arrow in the empty box: the newest queued message that can still change. */
function editLastQueued() {
	const waiting = durableSteeringQueue.filter(
		(item) => item.prompt || item.images?.length,
	);
	return moveQueuedToComposer(waiting.at(-1));
}

function renderSteeringQueue(items = durableSteeringQueue) {
	const visible = [...items];
	for (const [id, queued] of queuedUserMessages) {
		if (queued.showInTranscript && visible.some((item) => item.id === id)) {
			queued.showInTranscript = false;
			messages
				.querySelector(`.message.user[data-message-id="${CSS.escape(id)}"]`)
				?.remove();
		}
		if (queued.showInTranscript) continue;
		if (!visible.some((item) => item.id === id)) {
			visible.push({
				id,
				prompt: queued.text,
				images: queued.images,
				delivery: queued.delivery,
				sending: true,
			});
		}
	}
	// A note for the next step (or one HitchQuill is still routing) waits in the
	// conversation, where it was sent. Only what waits for the run to end stays
	// in the queue under it.
	const waiting = visible.filter(
		(item) => item.delivery === "next_step" || item.delivery === "auto",
	);
	renderWaitingNotes(waiting);
	const queuedAfter = visible.filter((item) => !waiting.includes(item));
	steeringQueue.replaceChildren();
	steeringQueue.hidden = queuedAfter.length === 0;
	if (!queuedAfter.length) return;
	queuedAfter.forEach((item, index) => {
		const row = document.createElement("div");
		row.className = "steering-row";
		row.dataset.messageId = item.id;
		// Where the message goes, as a quiet label under the bubble.
		const when = document.createElement("span");
		when.className = "steering-when";
		const routed = followUpRoutes.has(item.id);
		when.textContent = item.sending
			? "Sending…"
			: item.delivery === "auto"
				? "Routing…"
				: routed
					? followUpRouteLine({
							route: item.delivery === "next_step" ? "steer" : "queue",
						}).text
					: item.delivery === "next_step"
						? "Sent at the next step"
						: "Starts after this run";
		const queuedLabel =
			item.prompt ||
			(item.images?.length === 1
				? "Attached image"
				: `${item.images?.length || 0} attached images`);
		const actions = document.createElement("span");
		actions.className = "steering-actions";
		const action = (label, type, extra = {}, iconName) => {
			const button = document.createElement("button");
			button.type = "button";
			button.className = iconName ? "t-icon-btn" : "t-btn";
			if (iconName) {
				button.innerHTML = iconSvg(iconName, { size: "sm" });
				button.setAttribute("aria-label", label);
				button.title = label;
			} else button.textContent = label;
			button.addEventListener("click", () => {
				if (type === "removeQueued") {
					queuedUserMessages.delete(item.id);
					durableSteeringQueue = durableSteeringQueue.filter(
						(entry) => entry.id !== item.id,
					);
					renderSteeringQueue();
				}
				vscode.postMessage({
					type,
					messageId: item.id,
					...extra,
				});
			});
			actions.append(button);
			return button;
		};
		const place = document.createElement("span");
		place.className = "steering-place";
		place.textContent = String(index + 1);
		place.setAttribute("aria-hidden", "true");
		const text = document.createElement("span");
		text.className = "steering-text";
		text.textContent = queuedLabel;
		text.title = queuedLabel;
		if (!item.sending && queuedAfter.length > 1) {
			row.draggable = true;
			row.title = "Drag to change the order";
			row.addEventListener("dragstart", (event) => {
				event.dataTransfer.setData("text/x-hitchquill-queued", item.id);
				event.dataTransfer.effectAllowed = "move";
				row.classList.add("dragging");
			});
			row.addEventListener("dragend", () => row.classList.remove("dragging"));
			row.addEventListener("dragover", (event) => {
				if (!event.dataTransfer.types.includes("text/x-hitchquill-queued"))
					return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "move";
			});
			row.addEventListener("drop", (event) => {
				const moved = event.dataTransfer.getData("text/x-hitchquill-queued");
				if (!moved || moved === item.id) return;
				event.preventDefault();
				moveQueued(moved, index);
			});
		}
		// Waiting for the run to end, it can go at the next step instead.
		if (!item.sending && chatCapabilities.midTurnSteering !== false) {
			const steerNow = document.createElement("button");
			steerNow.type = "button";
			steerNow.className = "t-btn t-ghost steering-steer-now";
			steerNow.textContent = "Steer now";
			steerNow.title = "Send it to this run at its next step instead";
			steerNow.addEventListener("click", () =>
				rerouteFollowUp(item.id, "steer"),
			);
			actions.append(steerNow);
		}
		const edit = document.createElement("button");
		edit.type = "button";
		edit.className = "t-icon-btn";
		edit.innerHTML = iconSvg("edit", { size: "sm" });
		edit.title = "Edit in the message box";
		edit.setAttribute("aria-label", "Edit queued message in the message box");
		edit.addEventListener("click", () => moveQueuedToComposer(item));
		// A message with only pictures can be edited too: that is where they are
		// taken off or added to.
		edit.disabled =
			Boolean(item.sending) || (!item.prompt && !item.images?.length);
		if (item.images?.length) {
			const count = document.createElement("span");
			count.className = "steering-image-count";
			count.textContent = `🖼 ${item.images.length}`;
			count.title =
				item.images.length === 1
					? "1 image attached"
					: `${item.images.length} images attached`;
			text.after(count);
		}
		actions.append(edit);
		const remove = action("Remove message", "removeQueued", {}, "trash");
		remove.disabled = Boolean(item.sending);
		row.append(place, text, when, actions);
		steeringQueue.append(row);
	});
	// Several waiting: each starts on its own, in this order, unless combined.
	const ready = queuedAfter.filter(
		(item) => !item.sending && (item.prompt || item.images?.length),
	);
	if (ready.length > 1) {
		const footer = document.createElement("div");
		footer.className = "steering-footer";
		const note = document.createElement("span");
		note.textContent = `${ready.length} queued · each starts on its own when the one before ends`;
		const combine = document.createElement("button");
		combine.type = "button";
		combine.className = "t-btn t-ghost";
		combine.textContent = "Combine into one";
		combine.title = "Send them together as one message when this run ends";
		combine.addEventListener("click", () => combineQueued(ready));
		footer.append(note, combine);
		steeringQueue.append(footer);
	}
}

/** Put a queued message at `position` (from 0) among the ones waiting. */
function moveQueued(messageId, position) {
	const moving = durableSteeringQueue.find((item) => item.id === messageId);
	if (!moving) return;
	const rest = durableSteeringQueue.filter((item) => item.id !== messageId);
	rest.splice(position, 0, moving);
	durableSteeringQueue = rest;
	renderSteeringQueue();
	vscode.postMessage({ type: "moveQueued", messageId, position });
}

/** The pictures of several messages, in order, each once, up to the limit. */
function combinedImages(items) {
	const seen = new Set();
	const all = [];
	for (const item of items)
		for (const image of item.images || []) {
			if (seen.has(image.dataBase64)) continue;
			seen.add(image.dataBase64);
			all.push(image);
		}
	return all;
}

/** One message instead of several: the first takes all the text and all the
 * pictures, the others go. */
function combineQueued(items) {
	const [first, ...others] = items;
	const text = items
		.map((item) => (item.prompt || "").trim())
		.filter(Boolean)
		.join("\n\n");
	const images = combinedImages(items);
	const withImages = images.length > 0;
	durableSteeringQueue = durableSteeringQueue
		.filter((item) => !others.some((other) => other.id === item.id))
		.map((item) =>
			item.id === first.id ? { ...item, prompt: text, images } : item,
		);
	// The page also remembers each message it sent until the host confirms it,
	// and shows any it no longer finds in the queue as "Sending…". Forget the
	// ones folded into the first, or they come straight back as that.
	for (const other of others) queuedUserMessages.delete(other.id);
	const pendingFirst = queuedUserMessages.get(first.id);
	if (pendingFirst) {
		pendingFirst.text = text;
		pendingFirst.images = images;
	}
	renderSteeringQueue();
	vscode.postMessage({
		type: "editQueued",
		messageId: first.id,
		text,
		...(withImages ? { images } : {}),
	});
	for (const other of others)
		vscode.postMessage({ type: "removeQueued", messageId: other.id });
	document.getElementById("announcer").textContent =
		`Combined ${items.length} queued messages into one`;
}

/** Notes for the next step, shown as messages in the run's turn while they
 * wait: what they wait for, and Interrupt and send now, Change, Edit. */
function renderWaitingNotes(items) {
	const ids = new Set(items.map((item) => item.id));
	for (const element of messages.querySelectorAll(
		".message.user.waiting-steer",
	)) {
		const id = element.dataset.messageId;
		if (ids.has(id) || followUpRoutes.get(id)?.delivered) continue;
		// Removed, or moved to the queue: it no longer waits here.
		element.remove();
	}
	for (const item of items) {
		let element = messages.querySelector(
			`.message.user[data-message-id="${CSS.escape(item.id)}"]`,
		);
		if (!element) {
			const label =
				item.prompt ||
				(item.images?.length === 1
					? "Attached image"
					: `${item.images?.length || 0} attached images`);
			element = addMessage(label, "user", {
				id: item.id,
				actions: false,
				images: item.images,
				label: "Your note to this run, waiting for its next step",
			}).element;
			placeSideExchange(item.id, activeRunId);
		}
		element.classList.add("waiting-steer");
		if (!followUpRoutes.has(item.id) && item.delivery === "next_step")
			followUpRoutes.set(item.id, { route: "steer" });
		renderFollowUpLine(item.id);
		element.querySelector(":scope > .followup-actions")?.remove();
		if (item.sending) continue;
		const row = document.createElement("div");
		row.className = "followup-actions";
		const small = (label, title, onClick) => {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "followup-change";
			button.textContent = label;
			button.title = title;
			button.addEventListener("click", onClick);
			row.append(button);
		};
		if (
			chatCapabilities.interruptSteering &&
			chatCapabilities.midTurnSteering !== false
		)
			small(
				"Interrupt and send now",
				"Stop the step it is in, then it reads this",
				() => {
					vscode.postMessage({ type: "interruptSteering", messageId: item.id });
					document.getElementById("announcer").textContent =
						"Stopping the current step so it reads your note";
				},
			);
		if (item.prompt)
			small("Edit", "Change the note before it is read", () =>
				editWaitingNote(element, item),
			);
		// Under the route line, above the reason and the message's own actions.
		element.insertBefore(
			row,
			element.querySelector(
				":scope > .message-actions, :scope > .message-time",
			),
		);
	}
}

/** Edit a waiting note in place; Enter or Save keeps it, Escape or Cancel not. */
function editWaitingNote(element, item) {
	const content = element.firstElementChild;
	if (!content || element.querySelector(".steering-editor")) return;
	const editor = document.createElement("textarea");
	editor.className = "steering-editor";
	editor.rows = 2;
	editor.value = item.prompt;
	editor.setAttribute("aria-label", "Edit your note");
	let finished = false;
	const done = (keep) => {
		// Enter and the blur that follows it must not save twice.
		if (finished) return;
		finished = true;
		const text = editor.value.trim();
		editor.replaceWith(content);
		if (keep && text && text !== item.prompt) {
			content.textContent = text;
			durableSteeringQueue = durableSteeringQueue.map((entry) =>
				entry.id === item.id ? { ...entry, prompt: text } : entry,
			);
			vscode.postMessage({ type: "editQueued", messageId: item.id, text });
		}
		prompt.focus();
	};
	editor.addEventListener("keydown", (event) => {
		if (composing(event)) return;
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			done(true);
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			done(false);
		}
	});
	editor.addEventListener("blur", () => done(true));
	content.replaceWith(editor);
	editor.focus();
	editor.setSelectionRange(editor.value.length, editor.value.length);
}

/** A button that opens a small menu of choices under (or, with `up`, above)
 * it. Each choice is a label with an optional hint and shortcut; picking one
 * closes the menu and calls `onPick`. Escape, a click elsewhere or moving focus
 * out closes it. The approval card's "Always allow" works the same way. */
function choiceMenu({ trigger, label, choices, onPick, up = false }) {
	const wrap = document.createElement("span");
	wrap.className = "choice-menu-wrap";
	const menu = document.createElement("div");
	menu.className = `t-menu choice-menu${up ? " up" : ""}`;
	menu.setAttribute("role", "menu");
	menu.setAttribute("aria-label", label);
	menu.hidden = true;
	trigger.setAttribute("aria-haspopup", "menu");
	trigger.setAttribute("aria-expanded", "false");
	const setOpen = (open) => {
		if (open) {
			menu.replaceChildren(
				...choices().map((choice) => {
					const item = document.createElement("button");
					item.type = "button";
					item.setAttribute("role", "menuitem");
					const text = document.createElement("span");
					text.className = "choice-menu-text";
					const strong = document.createElement("span");
					strong.textContent = choice.label;
					text.append(strong);
					if (choice.hint) {
						const hint = document.createElement("span");
						hint.className = "choice-menu-hint";
						hint.textContent = choice.hint;
						text.append(hint);
					}
					item.append(text);
					if (choice.key) {
						const key = document.createElement("kbd");
						key.textContent = choice.key;
						item.append(key);
					}
					item.addEventListener("click", () => {
						setOpen(false);
						onPick(choice);
					});
					return item;
				}),
			);
		}
		menu.hidden = !open;
		trigger.setAttribute("aria-expanded", String(open));
		if (open && !up) {
			// Near the bottom of the conversation it would be cut off: open upwards.
			menu.classList.remove("up");
			const area = trigger.closest("#messages")?.getBoundingClientRect();
			const bottom = area ? area.bottom : window.innerHeight;
			if (menu.getBoundingClientRect().bottom > bottom)
				menu.classList.add("up");
		}
		if (open) menu.querySelector("button")?.focus();
	};
	trigger.addEventListener("click", (event) => {
		event.preventDefault();
		setOpen(menu.hidden);
	});
	menu.addEventListener("keydown", (event) => {
		const items = [...menu.querySelectorAll("button")];
		const index = items.indexOf(document.activeElement);
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			setOpen(false);
			trigger.focus();
		} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			items[(index + step + items.length) % items.length]?.focus();
		}
	});
	wrap.addEventListener("focusout", (event) => {
		if (!wrap.contains(event.relatedTarget)) setOpen(false);
	});
	wrap.append(trigger, menu);
	return { wrap, close: () => setOpen(false) };
}

// Attachments that failed (shown as chips) and pasted-text chips, from the
// host's "attachments" message; submit() consults both.
let attachmentFailures = [];
let pendingPastedTextCount = 0;

function sendPrompt(text, chosenMode, delivery) {
	if (!composerSettingsReady || connectionState !== "connected") {
		explainNotSent();
		return;
	}
	const requestId = crypto.randomUUID();
	vscode.postMessage({
		type: "prompt",
		requestId,
		text,
		mode: chosenMode,
		...(running && delivery ? { delivery } : {}),
	});
	if (running && delivery) {
		const pending = queuedUserMessages.get(requestId);
		if (pending) pending.delivery = delivery;
		pendingDeliveries.set(requestId, delivery);
	}
	// A message that starts a run should be answered by the agent starting.
	if (!running) watchForStart(requestId);
	// "Plan" (from /plan) is a one-shot hint for the message it was sent with.
	if (chosenMode === "Plan") setMode("Agent");
	if (text && promptHistory.at(-1) !== text) promptHistory.push(text);
	if (promptHistory.length > 50) promptHistory.shift();
	promptHistoryIndex = -1;
	prompt.value = "";
	pendingImageCount = 0;
	pendingImages.replaceChildren();
	pendingImages.hidden = true;
	autoGrowPrompt();
	setRunningUI(running);
	saveState();
}

// Local slash commands typed out in full and sent with Enter.
function runSlashCommand(text) {
	// /cloud takes the task after it: "/cloud fix the failing tests". It
	// starts at once; the banner says how it went and Review follows it.
	// Cloud tasks are a developer feature: in the business window /cloud is
	// not offered, and typed out it is an ordinary message.
	const cloud = BUSINESS
		? null
		: /^\/cloud(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (cloud) {
		const objective = (cloud[1] || "").trim();
		if (!objective) {
			// Nothing to run yet: leave "/cloud " in the box to type after.
			setBanner(
				"Type what the cloud task should do after /cloud, then press Enter.",
				"info",
			);
			return "keep";
		}
		vscode.postMessage({ type: "cloudTask", objective });
		return true;
	}
	const command = SLASH_COMMANDS.find((item) => item.command === text.trim());
	if (!command || !LOCAL_SLASH_COMMANDS.has(command.command)) return false;
	runLocalCommand(command.command);
	return true;
}

const LOCAL_SLASH_COMMANDS = new Set([
	"/new",
	"/clear",
	"/compact",
	"/review",
	"/init",
	"/undo",
	"/rewind",
	"/todo",
]);

function runLocalCommand(command) {
	if (command === "/new" || command === "/clear") {
		prompt.value = "";
		saveState();
		vscode.postMessage({ type: "newChat" });
	} else if (command === "/compact") {
		setStatus("Compacting earlier turns…");
		vscode.postMessage({ type: "compact" });
	} else if (command === "/review") {
		setStatus("Reviewing the working tree…");
		vscode.postMessage({ type: "review" });
	} else if (command === "/init") {
		sendPrompt(INIT_PROMPT, mode.value, "after_run");
	} else if (command === "/undo") {
		undoLastTurn();
	} else if (command === "/rewind") {
		openRewindPicker();
	} else if (command === "/todo") {
		showPlan();
	}
}

/** /undo: restore the files the most recent turn with changes edited. */
function undoLastTurn() {
	const summary = [...messages.querySelectorAll(".run-changes")].at(-1);
	let checkpointIds = [];
	try {
		checkpointIds = JSON.parse(summary?.dataset.checkpoints || "[]");
	} catch {}
	if (!summary || summary.dataset.pending || summary.dataset.undone) {
		setBanner(
			summary
				? "Those changes were already undone."
				: "No file changes to undo yet.",
			"info",
		);
		return;
	}
	if (checkpointIds.length === 0) {
		setBanner(
			"The last changes can't be undone from here: no checkpoint was saved for them. Use Review to revert them in the diff editor.",
			"info",
		);
		return;
	}
	scrollWithinMessages(summary, "nearest");
	summary.dataset.pending = "true";
	vscode.postMessage({
		type: "restoreCheckpoints",
		runId: summary.dataset.runId,
		checkpointIds: [...checkpointIds].reverse(),
	});
}

/** /rewind: pick an earlier prompt to rewind to. */
function openRewindPicker() {
	const prompts = [
		...messages.querySelectorAll(".message.user[data-message-id]"),
	]
		.filter((element) => element.dataset.messageId)
		.reverse()
		.slice(0, 20);
	prompt.focus();
	const caret = prompt.selectionStart ?? prompt.value.length;
	suggestState = {
		kind: "rewind",
		start: caret,
		end: caret,
		standalone: true,
		items: prompts.map((element) => {
			const text = element.dataset.searchText || "";
			return {
				label: text.length > 80 ? `${text.slice(0, 79)}…` : text,
				description: formatRelativeTime(Number(element.dataset.createdAt)),
				icon: "undo",
				element,
			};
		}),
		activeIndex: 0,
		emptyLabel: "No earlier messages to rewind to",
	};
	renderSuggestList();
}

function confirmRewindTo(element) {
	const messageId = element.dataset.messageId;
	const text = element.dataset.searchText || "";
	const changed = changedPathsAfter(element);
	const restoreText = () => {
		prompt.value = text;
		autoGrowPrompt();
		saveState();
		prompt.focus();
	};
	showRewindConfirm(element, {
		heading: "Rewind to before this message?",
		detail: `This message and everything after it leave the conversation (HitchQuill keeps an archived copy). Its text goes back in the composer so you can edit and resend it.${changed.size ? ` Later turns changed ${changed.size.toLocaleString("en-US")} file${changed.size === 1 ? "" : "s"}.` : ""}`,
		choices: [
			{
				label: "Rewind conversation",
				primary: true,
				onClick: () => {
					restoreText();
					postRewind(messageId, false);
				},
			},
			...(changed.size
				? [
						{
							label: "Rewind conversation and code",
							title: `Also restores ${changed.size} changed file${changed.size === 1 ? "" : "s"}`,
							onClick: () => {
								restoreText();
								postRewind(messageId, true);
							},
						},
					]
				: []),
		],
	});
}

// Business edition: during an outage, sending does not fail. The draft stays in
// the box, HitchQuill says it will send when it is back, and it does. Cancelling,
// or closing the chat, loses nothing because the text was never cleared.
let sendWhenBack;

function armSendWhenBack(delivery) {
	sendWhenBack = { delivery };
	showActionBanner("HitchQuill will send this as soon as it's back.", [
		{ label: "Cancel", onClick: () => cancelSendWhenBack(false) },
	]);
	setStatus("Waiting to send");
}

function cancelSendWhenBack(hide = true) {
	if (!sendWhenBack) return;
	sendWhenBack = undefined;
	if (hide) hideActionBanner();
	setStatus("Draft kept");
}

/** Called whenever the connection or the composer settings change. */
function sendNowIfWaiting() {
	if (
		!sendWhenBack ||
		connectionState !== "connected" ||
		!composerSettingsReady
	)
		return;
	const { delivery } = sendWhenBack;
	sendWhenBack = undefined;
	hideActionBanner();
	submit(delivery);
}

/**
 * Enter was pressed but the message cannot go yet. It used to do nothing at all
 * in the developer window: no message, no sign. Say why, and that the text is
 * kept.
 */
function explainNotSent() {
	const reconnecting = connectionState !== "connected";
	setBanner(
		reconnecting
			? "HitchQuill isn't connected to its agent right now, so this wasn't sent. Your message is kept: press Enter again once it says Connected."
			: `${SETTINGS_LOADING}, so this wasn't sent. Your message is kept: try again in a moment.`,
		"warning",
	);
	setStatus(reconnecting ? "Not connected: message not sent" : "Not ready");
}

// A submitted message is visible immediately, even while optional setup or
// checkout preparation runs before the daemon announces a real model turn.
let dispatchActivity;
function showDispatchActivity(messageId, text = "Preparing your message…") {
	if (!dispatchActivity || dispatchActivity.messageId !== messageId) {
		clearDispatchActivity();
		const element = document.createElement("div");
		element.className = "running-indicator";
		const dot = document.createElement("span");
		dot.className = "t-dot";
		dot.dataset.state = "running";
		dot.setAttribute("aria-hidden", "true");
		const label = document.createElement("span");
		label.className = "running-indicator-label";
		label.setAttribute("aria-live", "polite");
		const meta = document.createElement("span");
		meta.className = "running-indicator-meta";
		element.append(dot, label, meta);
		messages.append(element);
		const startedAt = Date.now();
		const timer = setInterval(() => {
			meta.textContent = formatClock(Date.now() - startedAt);
		}, 500);
		dispatchActivity = { messageId, element, label, meta, timer };
		scrollToLatest();
	}
	dispatchActivity.label.textContent = text;
}
function clearDispatchActivity(messageId) {
	if (messageId && dispatchActivity?.messageId !== messageId) return;
	if (!dispatchActivity) return;
	clearInterval(dispatchActivity.timer);
	dispatchActivity.element.remove();
	dispatchActivity = undefined;
}

// A message that gets no answer: the agent normally starts within a second.
let sendWatchTimer;
let pendingSendRequestId;
let startupWarningShown = false;
const SEND_WATCH_MS = 20_000;

function clearSendWatch(messageId) {
	if (messageId && pendingSendRequestId !== messageId) return;
	clearTimeout(sendWatchTimer);
	sendWatchTimer = undefined;
	pendingSendRequestId = undefined;
	if (startupWarningShown) {
		setBanner("");
		startupWarningShown = false;
	}
}

function watchForStart(messageId) {
	clearSendWatch();
	pendingSendRequestId = messageId;
	sendWatchTimer = setTimeout(() => {
		sendWatchTimer = undefined;
		if (pendingSendRequestId !== messageId) return;
		startupWarningShown = true;
		setBanner(
			"Your message is saved, but the agent has not started yet. Still waiting for startup to finish.",
			"warning",
		);
	}, SEND_WATCH_MS);
}

function submit(delivery, failuresConfirmed = false) {
	if (!composerSettingsReady || connectionState !== "connected") {
		const hasDraft =
			prompt.value.trim() ||
			pendingImageCount > 0 ||
			pendingPastedTextCount > 0;
		if (BUSINESS && hasDraft) armSendWhenBack(delivery);
		else if (hasDraft) explainNotSent();
		return;
	}
	closeSuggest();
	const text = withWhere(prompt.value.trim());
	if (!text && pendingImageCount === 0 && pendingPastedTextCount === 0) return;
	nextPromptText = "";
	if (attachmentFailures.length > 0 && !failuresConfirmed) {
		const count = attachmentFailures.length;
		showActionBanner(
			`${count} attachment${count === 1 ? " isn't" : "s aren't"} attached (${attachmentFailures
				.map((failure) => failure.label)
				.join(", ")}). Send without ${count === 1 ? "it" : "them"}?`,
			[
				{
					label: "Send without",
					primary: true,
					onClick: () => {
						for (const failure of attachmentFailures)
							vscode.postMessage({
								type: "dismissAttachmentFailure",
								failureId: failure.id,
							});
						attachmentFailures = [];
						submit(delivery, true);
					},
				},
				{ label: "Cancel", onClick: () => prompt.focus() },
			],
		);
		return;
	}
	const slash = pendingImageCount === 0 && runSlashCommand(text);
	if (slash) {
		prompt.value = slash === "keep" ? "/cloud " : "";
		autoGrowPrompt();
		saveState();
		return;
	}
	// A plan is waiting for review and the run cannot read a steering message
	// until it is decided, so the message goes to the run as a reply, with its
	// images and pasted text. Nothing here decides what it means: the agent does.
	if (running && replyToWaitingPlan(text)) {
		if (text && promptHistory.at(-1) !== text) promptHistory.push(text);
		if (promptHistory.length > 50) promptHistory.shift();
		promptHistoryIndex = -1;
		prompt.value = "";
		autoGrowPrompt();
		saveState();
		return;
	}
	// No mode suggestions: the agent infers what the message asks for.
	sendPrompt(text, mode.value, delivery);
}

/** Hands the message to the run that is waiting on a plan. The host adds the
 * composer's images and pasted text and echoes the message back ("planReply"),
 * so it shows in the thread like any other message. */
function replyToWaitingPlan(text) {
	for (const record of planCards.values()) {
		if (record.cloudStarted || record.orchestrated) continue;
		if (!record.sendReply?.(text)) continue;
		pendingPlanReply = record;
		return true;
	}
	return false;
}
// The plan card the last reply went through: its message moves into the run
// right after that plan once the plan settles (see settlePlanProposal).
let pendingPlanReply;

const countFormat = new Intl.NumberFormat("en-US");

function attachmentSizeLabel(bytes) {
	const value = Number(bytes) || 0;
	if (value < 1_000) return `${value} B`;
	if (value < 1_000_000) return `${Math.round(value / 1_000)} KB`;
	return `${(value / 1_000_000).toFixed(1)} MB`;
}

/** Chip wording: "Attached", or "First 2,000 of 18,203 lines · agent reads the rest". */
function attachmentStateText(item) {
	if (item.state !== "paged") return "Attached";
	return `First ${countFormat.format(item.shownUnits || 0)} of ${countFormat.format(item.totalUnits || 0)} ${item.unit || "lines"} · agent reads the rest`;
}

function attachmentStateTitle(item, base) {
	const facts = [
		item.path,
		item.sizeBytes ? attachmentSizeLabel(item.sizeBytes) : "",
		item.totalLines ? `${countFormat.format(item.totalLines)} lines` : "",
		item.encoding ? `decoded from ${item.encoding}` : "",
		item.unsaved ? "includes unsaved editor changes" : "",
	].filter(Boolean);
	const state =
		item.state === "paged"
			? `Too large to include whole, so the first ${countFormat.format(item.shownUnits || 0)} ${item.unit || "lines"} are included with a note telling the agent to read the rest in parts with read_file.`
			: "Included whole.";
	return [facts.join(" · "), state, base].filter(Boolean).join("\n");
}

function renderAttachments(items = [], failures = attachmentFailures) {
	attachmentFailures = Array.isArray(failures) ? failures : [];
	attachments.replaceChildren();
	for (const failure of attachmentFailures) {
		const chip = document.createElement("span");
		chip.className = "attachment-chip";
		chip.dataset.state = "failed";
		chip.title = `${failure.path}\n${failure.reason}`;
		const label = document.createElement("span");
		label.className = "attachment-label";
		label.textContent = `${failure.label} · ${failure.reason}`;
		chip.append(label);
		if (failure.fix) {
			const fix = document.createElement("button");
			fix.type = "button";
			fix.className = "attachment-action attachment-fix";
			fix.textContent = failure.fix.label;
			fix.setAttribute("aria-label", `${failure.fix.label}: ${failure.label}`);
			fix.addEventListener("click", () =>
				vscode.postMessage({ type: "attachmentFix", failureId: failure.id }),
			);
			chip.append(fix);
		}
		const remove = document.createElement("button");
		remove.type = "button";
		remove.className = "attachment-remove";
		remove.setAttribute("aria-label", `Dismiss ${failure.label}`);
		remove.title = "Dismiss";
		remove.innerHTML = iconSvg("close", { size: "sm" });
		remove.addEventListener("click", () =>
			vscode.postMessage({
				type: "dismissAttachmentFailure",
				failureId: failure.id,
			}),
		);
		chip.append(remove);
		attachments.append(chip);
	}
	const raw = Array.isArray(items) ? items : [];
	pendingPastedTextCount = raw.filter((item) => item.pastedText).length;
	contextLabels(raw).forEach((item, index) => {
		const extra = raw[index] || {};
		const chip = document.createElement("span");
		chip.className = "attachment-chip";
		chip.dataset.sensitivity = item.sensitivity;
		chip.dataset.kind = item.kind;
		chip.dataset.state = extra.state === "paged" ? "paged" : "attached";
		chip.title = attachmentStateTitle(
			{ ...extra, path: item.path },
			contextTitle(item),
		);
		let label = document.createElement("span");
		label.className = "attachment-label";
		const name = extra.pastedText ? extra.label || "Pasted text" : item.path;
		label.textContent =
			extra.pastedText && extra.state !== "paged"
				? name
				: item.kind === "file" && extra.state
					? `${name} · ${attachmentStateText(extra)}${extra.unsaved ? " · unsaved" : ""}`
					: `${item.kind} · ${item.path} · ${item.estimatedTokens.toLocaleString("en-US")}t${item.truncated ? " · truncated" : ""}`;
		if (extra.pastedText) {
			// Click to move the text back into the prompt for editing.
			const expand = document.createElement("button");
			expand.type = "button";
			expand.className = "attachment-label attachment-expand";
			expand.textContent = label.textContent;
			expand.setAttribute("aria-label", `Edit ${name} in the prompt`);
			expand.addEventListener("click", () =>
				vscode.postMessage({ type: "expandPastedText", attachmentId: item.id }),
			);
			label = expand;
		}
		let pin;
		if (item.pinned) {
			pin = document.createElement("span");
			pin.className = "attachment-status";
			pin.title = "Included as context on every turn";
			pin.textContent = "Pinned";
		} else {
			pin = document.createElement("button");
			pin.type = "button";
			pin.className = "attachment-action";
			pin.setAttribute("aria-label", `Pin ${item.path} across turns`);
			pin.title = "Include as context on every turn";
			pin.textContent = "Pin";
			pin.addEventListener("click", () =>
				vscode.postMessage({ type: "pinContext", attachmentId: item.id }),
			);
		}
		const refresh = document.createElement("button");
		refresh.type = "button";
		refresh.className = "attachment-action";
		refresh.setAttribute("aria-label", `Refresh ${item.path} from its source`);
		refresh.title = "Refresh from source";
		refresh.innerHTML = iconSvg("refresh", { size: "sm" });
		refresh.addEventListener("click", () =>
			vscode.postMessage({ type: "refreshContext", attachmentId: item.id }),
		);
		const replace = document.createElement("button");
		replace.type = "button";
		replace.className = "attachment-action";
		replace.setAttribute("aria-label", `Replace ${item.path}`);
		replace.title = "Replace attachment";
		replace.innerHTML = iconSvg("swap", { size: "sm" });
		replace.addEventListener("click", () =>
			vscode.postMessage({ type: "replaceContext", attachmentId: item.id }),
		);
		const remove = document.createElement("button");
		remove.type = "button";
		remove.className = "attachment-remove";
		remove.setAttribute("aria-label", `Remove ${item.path}`);
		remove.title = "Remove";
		remove.innerHTML = iconSvg("close", { size: "sm" });
		remove.addEventListener("click", () =>
			vscode.postMessage({ type: "removeContext", attachmentId: item.id }),
		);
		chip.append(label, pin, refresh, replace, remove);
		attachments.append(chip);
	});
	attachments.hidden = raw.length === 0 && attachmentFailures.length === 0;
}

function renderImages(items = []) {
	pendingImageCount = items.length;
	pendingImages.replaceChildren();
	for (const item of items) {
		const chip = document.createElement("span");
		chip.className = "image-chip";
		chip.title = item.name;
		const thumb = document.createElement("img");
		thumb.className = "image-chip-thumb";
		thumb.alt = item.name;
		thumb.dataset.imageName = item.name;
		thumb.src = `data:${item.mimeType};base64,${item.dataBase64}`;
		const remove = document.createElement("button");
		remove.type = "button";
		remove.className = "attachment-remove";
		remove.setAttribute("aria-label", `Remove ${item.name}`);
		remove.title = "Remove";
		remove.innerHTML = iconSvg("close", { size: "sm" });
		remove.addEventListener("click", () =>
			vscode.postMessage({ type: "removeImage", imageId: item.id }),
		);
		chip.append(thumb, remove);
		pendingImages.append(chip);
	}
	pendingImages.hidden = items.length === 0;
	setRunningUI(running);
}

// A thumbnail's own `src` already carries the full-resolution image as a data
// URL (that's the entire attachment — see ImageAttachment in the protocol),
// so opening it larger needs no round trip back to the extension host; only
// "Save as..." does, since a webview can't write files on its own.
let lightboxOpenerFocus = null;
// Images the lightbox steps through with the arrows: { name, src } or, for a
// screenshot, { name, uri } whose data is loaded on demand.
let lightboxItems = [];
let lightboxIndex = 0;

const lightboxPanel = imageLightbox.querySelector(".image-lightbox-panel");
function lightboxArrow(direction) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = `image-lightbox-nav image-lightbox-${direction}`;
	const label = direction === "prev" ? "Previous image" : "Next image";
	button.setAttribute("aria-label", label);
	button.title = `${label} (${direction === "prev" ? "←" : "→"})`;
	button.append(icon(direction === "prev" ? "chevron-left" : "chevron-right"));
	button.addEventListener("click", () =>
		showLightboxItem(lightboxIndex + (direction === "prev" ? -1 : 1)),
	);
	lightboxPanel.append(button);
	return button;
}
const imageLightboxPrev = lightboxArrow("prev");
const imageLightboxNext = lightboxArrow("next");

function openImageLightbox(name, dataUrl) {
	openImageGallery([{ name, src: dataUrl }], 0);
}

function openImageGallery(items, index) {
	if (!items.length) return;
	if (imageLightbox.hidden) lightboxOpenerFocus = document.activeElement;
	lightboxItems = items;
	imageLightbox.hidden = false;
	showLightboxItem(index);
	imageLightboxClose.focus();
}

function showLightboxItem(index) {
	if (index < 0 || index >= lightboxItems.length) return;
	lightboxIndex = index;
	const item = lightboxItems[index];
	const src = item.src ?? screenshotData.get(item.uri);
	if (!src && item.uri)
		vscode.postMessage({ type: "loadScreenshot", uri: item.uri });
	imageLightboxImg.src = src || "";
	imageLightboxImg.alt = item.name;
	const many = lightboxItems.length > 1;
	// "Screenshot 2 of 6"; a named image keeps its name: "diagram.png · 2 of 3".
	imageLightboxName.textContent = !many
		? item.name
		: /^Screenshot \d+$/.test(item.name)
			? `Screenshot ${index + 1} of ${lightboxItems.length}`
			: `${item.name} · ${index + 1} of ${lightboxItems.length}`;
	imageLightboxName.dataset.fileName = item.name;
	imageLightboxPrev.hidden = !many;
	imageLightboxNext.hidden = !many;
	imageLightboxPrev.disabled = index === 0;
	imageLightboxNext.disabled = index === lightboxItems.length - 1;
}

/** A screenshot the lightbox is showing arrived after it was opened. */
function lightboxScreenshotLoaded(uri) {
	if (imageLightbox.hidden || lightboxItems[lightboxIndex]?.uri !== uri) return;
	showLightboxItem(lightboxIndex);
}

function closeImageLightbox() {
	if (imageLightbox.hidden) return;
	imageLightbox.hidden = true;
	imageLightboxImg.src = "";
	lightboxItems = [];
	if (lightboxOpenerFocus instanceof HTMLElement) lightboxOpenerFocus.focus();
	lightboxOpenerFocus = null;
}

function dataUrlParts(dataUrl) {
	const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
	return match ? { mimeType: match[1], dataBase64: match[2] } : undefined;
}

/** Opens `thumb` among the other images beside it, so the arrows step
 * through all of them. */
function openThumbGallery(thumb, selector, scope) {
	const thumbs = [...(scope ?? thumb.parentElement).querySelectorAll(selector)];
	openImageGallery(
		thumbs.map((item) => ({
			name: item.dataset.imageName || "Attached image",
			src: item.src,
		})),
		Math.max(0, thumbs.indexOf(thumb)),
	);
}
messages.addEventListener("click", (event) => {
	const thumb = event.target.closest(".message-image-thumb");
	if (!thumb) return;
	openThumbGallery(thumb, ".message-image-thumb", thumb.closest(".message"));
});
pendingImages.addEventListener("click", (event) => {
	const thumb = event.target.closest(".image-chip-thumb");
	if (!thumb) return;
	openThumbGallery(thumb, ".image-chip-thumb", pendingImages);
});
imageLightboxBackdrop.addEventListener("click", closeImageLightbox);
imageLightboxClose.addEventListener("click", closeImageLightbox);
document.addEventListener("keydown", (event) => {
	if (imageLightbox.hidden) return;
	if (event.key === "Escape") closeImageLightbox();
	else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
		event.preventDefault();
		showLightboxItem(lightboxIndex + (event.key === "ArrowLeft" ? -1 : 1));
	}
});
imageLightboxSave.addEventListener("click", () => {
	const parts = dataUrlParts(imageLightboxImg.src);
	if (!parts) return;
	vscode.postMessage({
		type: "saveImage",
		name: imageLightboxName.dataset.fileName || "image",
		...parts,
	});
});
imageLightboxCopy.addEventListener("click", async () => {
	try {
		const response = await fetch(imageLightboxImg.src);
		const blob = await response.blob();
		await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
	} catch {
		setBanner("Couldn't copy the image — try Save as… instead.", "warning");
	}
});

function closeSuggest() {
	if (suggestDebounceTimer) clearTimeout(suggestDebounceTimer);
	suggestState = null;
	suggestPopup.hidden = true;
	suggestPopup.replaceChildren();
	resetSuggestPopupPosition();
	prompt.setAttribute("aria-expanded", "false");
	prompt.removeAttribute("aria-activedescendant");
}

// @/slash suggestions anchor above the textarea via CSS (the popup lives
// inside .prompt-wrap). The model picker and "+" menu are opened from
// toolbar buttons elsewhere in the composer, though, so anchoring them to
// the textarea made them appear in the wrong place entirely (overlapping
// it) — position those next to their trigger button instead.
function positionSuggestPopupNear(triggerEl) {
	const rect = triggerEl.getBoundingClientRect();
	suggestPopup.style.position = "fixed";
	suggestPopup.style.left = `${Math.max(8, rect.left)}px`;
	suggestPopup.style.right = "auto";
	suggestPopup.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 6)}px`;
	suggestPopup.style.width = "280px";
	suggestPopup.style.marginBottom = "0";
}

function resetSuggestPopupPosition() {
	suggestPopup.style.position = "";
	suggestPopup.style.left = "";
	suggestPopup.style.right = "";
	suggestPopup.style.bottom = "";
	suggestPopup.style.width = "";
	suggestPopup.style.marginBottom = "";
}

function renderSuggestList() {
	suggestPopup.replaceChildren();
	if (!suggestState) return;
	const { items, activeIndex, emptyLabel } = suggestState;
	if (!items.length) {
		const empty = document.createElement("div");
		empty.className = "suggest-empty";
		empty.textContent = emptyLabel || "No matches";
		suggestPopup.append(empty);
		suggestPopup.hidden = false;
		prompt.setAttribute("aria-expanded", "true");
		return;
	}
	items.forEach((item, index) => {
		if (item.divider) {
			const divider = document.createElement("hr");
			divider.className = "suggest-divider";
			suggestPopup.append(divider);
			return;
		}
		const row = document.createElement("div");
		row.className = `suggest-item${index === activeIndex ? " active" : ""}${item.disabled ? " disabled" : ""}`;
		row.id = `suggest-item-${index}`;
		row.setAttribute("role", "option");
		row.setAttribute("aria-selected", String(index === activeIndex));
		row.setAttribute("aria-disabled", String(Boolean(item.disabled)));
		if (item.icon) {
			const glyph = document.createElement("span");
			glyph.className = "suggest-icon";
			if (item.mode) glyph.dataset.mode = item.mode;
			glyph.innerHTML = iconSvg(item.icon, { size: "sm" });
			glyph.setAttribute("aria-hidden", "true");
			row.append(glyph);
		}
		const label = document.createElement("span");
		label.className = "suggest-label";
		label.textContent = item.label;
		const description = document.createElement("span");
		description.className = "suggest-description";
		description.textContent = item.description;
		row.append(label, description);
		if (!item.disabled) {
			row.addEventListener("mousedown", (event) => {
				event.preventDefault();
				applySuggestItem(item);
			});
		}
		suggestPopup.append(row);
	});
	suggestPopup.hidden = false;
	prompt.setAttribute("aria-expanded", "true");
	prompt.setAttribute(
		"aria-activedescendant",
		`suggest-item-${Math.max(0, activeIndex)}`,
	);
}

function moveSuggestActive(delta) {
	if (!suggestState?.items.length) return;
	const count = suggestState.items.length;
	let next = suggestState.activeIndex;
	for (let step = 0; step < count; step++) {
		next = (next + delta + count) % count;
		if (!suggestState.items[next]?.divider) break;
	}
	suggestState.activeIndex = next;
	renderSuggestList();
}

function replaceRange(start, end, replacement) {
	const value = prompt.value;
	prompt.value = value.slice(0, start) + replacement + value.slice(end);
	const caret = start + replacement.length;
	prompt.setSelectionRange(caret, caret);
	autoGrowPrompt();
	saveState();
}

function applySuggestItem(item) {
	if (!suggestState) return;
	const { kind, start, end } = suggestState;
	if (kind === "slash") {
		if (item.skillId) {
			replaceRange(start, end, "");
			vscode.postMessage({ type: "attachSkill", id: item.skillId });
		} else if (item.mode) {
			setMode(item.mode);
			replaceRange(start, end, "");
			setRunningUI(running);
		} else if (LOCAL_SLASH_COMMANDS.has(item.command)) {
			replaceRange(start, end, "");
			closeSuggest();
			runLocalCommand(item.command);
			if (item.command !== "/rewind") prompt.focus();
			return;
		} else if (item.command === "/cloud") {
			// The task comes after the command, so leave "/cloud " in the box for
			// it to be typed, as /model does for the model name.
			replaceRange(start, end, "/cloud ");
			closeSuggest();
			prompt.focus();
			return;
		} else if (item.command === "/model") {
			// Transition into the model-browsing phase instead of firing an
			// action immediately, mirroring the "@" mention kind -> query flow.
			replaceRange(start, end, "/model ");
			updateSuggest();
			return;
		} else if (item.messageType) {
			replaceRange(start, end, "");
			vscode.postMessage({ type: item.messageType });
		}
	} else if (kind === "model") {
		if (!suggestState.standalone) replaceRange(start, end, "");
		showEffortForSelection(item);
		vscode.postMessage({ type: "modelSelected", modelId: item.id });
	} else if (kind === "attach") {
		// The + menu only attaches things.
		if (item.action) {
			vscode.postMessage(
				item.contextKind
					? { type: item.action, kind: item.contextKind }
					: { type: item.action },
			);
		}
	} else if (kind === "mentionKind") {
		if (INLINE_CONTEXT_KINDS.has(item.kind)) {
			replaceRange(start, end, "");
			vscode.postMessage({ type: "attachContextInline", kind: item.kind });
		} else {
			replaceRange(start, end, `@${item.kind} `);
		}
	} else if (kind === "rewind") {
		closeSuggest();
		if (item.element?.isConnected) confirmRewindTo(item.element);
		return;
	} else if (kind === "mentionQuery") {
		replaceRange(start, end, "");
		vscode.postMessage({
			type: "attachContextSelect",
			id: item.attachment.id,
			query: suggestState.query,
		});
	}
	closeSuggest();
	prompt.focus();
}

function requestMentionResults(contextKind, query, start, end) {
	const requestId = String(++suggestRequestSequence);
	suggestState = {
		kind: "mentionQuery",
		start,
		end,
		items: [],
		activeIndex: 0,
		requestId,
		query,
		emptyLabel: "Searching…",
	};
	renderSuggestList();
	clearTimeout(suggestDebounceTimer);
	suggestDebounceTimer = setTimeout(() => {
		vscode.postMessage({
			type: "contextSuggest",
			requestId,
			kind: contextKind,
			query,
		});
	}, 150);
}

function filterModelItems(items, query) {
	const needle = String(query || "")
		.trim()
		.toLocaleLowerCase();
	if (!needle) return items;
	return items.filter((item) =>
		[item.label, item.description]
			.filter(Boolean)
			.some((value) => value.toLocaleLowerCase().includes(needle)),
	);
}

function requestModelResults(query, start, end) {
	if (cachedModels) {
		suggestState = {
			kind: "model",
			start,
			end,
			items: filterModelItems(cachedModels, query),
			activeIndex: 0,
			query,
			emptyLabel: "No matching models",
		};
		renderSuggestList();
		return;
	}
	const requestId = String(++modelsRequestSequence);
	suggestState = {
		kind: "model",
		start,
		end,
		items: [],
		activeIndex: 0,
		requestId,
		query,
		emptyLabel: "Loading models…",
	};
	renderSuggestList();
	vscode.postMessage({ type: "requestModels", requestId });
}

// The + menu only attaches things. There are no modes: HitchQuill infers what each
// message asks for, and the agent decides when to plan.
const ATTACH_MENU_ITEMS = [
	{
		label: "Add files or folder",
		description: "Attach files or a folder from your workspace",
		action: "chooseResources",
		icon: "file",
	},
	{
		label: "Add selection",
		description: "Attach the current editor selection",
		action: "attachContextInline",
		contextKind: "selection",
		icon: "edit",
	},
	{
		label: "Add terminal",
		description: "Attach the active terminal's recent output",
		action: "attachContextInline",
		contextKind: "terminal",
		icon: "terminal",
	},
	{
		label: "Add codebase context",
		description: "Search the canonical context index and attach a match",
		action: "attachContext",
		icon: "search",
	},
	{
		label: "Add image",
		description: "Attach an image (PNG, JPEG, GIF, WebP) to this prompt",
		action: "chooseImages",
		icon: "canvas",
	},
];

let providerSupportsImages = false;

function openAttachMenu() {
	prompt.focus();
	const caret = prompt.selectionStart ?? prompt.value.length;
	suggestState = {
		kind: "attach",
		start: caret,
		end: caret,
		standalone: true,
		items: ATTACH_MENU_ITEMS.filter(
			(item) => item.action !== "chooseImages" || providerSupportsImages,
		),
		activeIndex: 0,
		emptyLabel: "",
	};
	renderSuggestList();
	positionSuggestPopupNear(document.getElementById("attach-plus"));
}

function updateSuggest() {
	resetSuggestPopupPosition();
	const caret = prompt.selectionStart ?? prompt.value.length;
	const modelPick = detectModelPickTrigger(prompt.value, caret);
	if (modelPick) {
		requestModelResults(modelPick.query, modelPick.start, modelPick.end);
		return;
	}
	const slash = detectSlashTrigger(prompt.value, caret);
	if (slash) {
		suggestState = {
			kind: "slash",
			start: slash.start,
			end: slash.end,
			items: [
				...filterSuggestions(
					BUSINESS
						? SLASH_COMMANDS.filter(
								(item) =>
									!["/plan", "/review", "/init", "/cloud"].includes(
										item.command,
									),
							)
						: SLASH_COMMANDS,
					slash.query,
				).map((item) => ({
					...item,
					mode: item.command === "/plan" ? "Plan" : undefined,
					messageType: {
						"/provider": "provider",
						"/attach": "attachContext",
						"/fork": "fork",
						"/export": "export",
						"/settings": "settings",
						"/cancel": "cancel",
					}[item.command],
				})),
				...skillSlashItems(slash.query),
			],
			activeIndex: 0,
			emptyLabel: "No matching commands",
		};
		renderSuggestList();
		return;
	}
	const mention = detectMentionTrigger(prompt.value, caret);
	if (mention?.phase === "kind") {
		suggestState = {
			kind: "mentionKind",
			start: mention.start,
			end: mention.end,
			items: filterSuggestions(CONTEXT_KINDS, mention.query),
			activeIndex: 0,
			emptyLabel: "No matching context kinds",
		};
		renderSuggestList();
		return;
	}
	if (mention?.phase === "query") {
		requestMentionResults(
			mention.kind,
			mention.query,
			mention.start,
			mention.end,
		);
		return;
	}
	closeSuggest();
}

send.addEventListener("click", () =>
	submit(running ? runningDelivery(false) : undefined),
);

/** Delivery for a message sent while a run works. */
function runningDelivery(queueAfter) {
	if (queueAfter || chatCapabilities.midTurnSteering === false)
		return "after_run";
	return chatCapabilities.followUpRouting ? "auto" : "next_step";
}
composer.addEventListener("submit", (event) => event.preventDefault());
let dragDepth = 0;
function isResourceDrag(event) {
	const types = [...(event.dataTransfer?.types || [])];
	return types.some((type) =>
		[
			"Files",
			"CodeFiles",
			"CodeEditors",
			"ResourceURLs",
			"text/uri-list",
			"application/vnd.code.uri-list",
		].includes(type),
	);
}
function droppedResourceUris(dataTransfer) {
	const uris = [];
	for (const type of ["application/vnd.code.uri-list", "text/uri-list"]) {
		const value = dataTransfer.getData(type);
		if (value)
			uris.push(
				...value
					.split(/\r?\n/)
					.map((item) => item.trim())
					.filter((item) => item && !item.startsWith("#")),
			);
	}
	const codeFiles = dataTransfer.getData("CodeFiles");
	if (codeFiles) {
		try {
			const paths = JSON.parse(codeFiles);
			if (Array.isArray(paths))
				uris.push(...paths.filter((path) => typeof path === "string"));
		} catch {
			/* Ignore malformed editor drag data. */
		}
	}
	for (const type of ["ResourceURLs", "CodeEditors"]) {
		const value = dataTransfer.getData(type);
		if (!value) continue;
		try {
			const entries = JSON.parse(value);
			if (!Array.isArray(entries)) continue;
			for (const entry of entries) {
				const resource = typeof entry === "string" ? entry : entry?.resource;
				if (typeof resource === "string") uris.push(resource);
				else if (
					resource?.scheme === "file" &&
					typeof resource.path === "string"
				)
					uris.push(`file://${resource.path}`);
			}
		} catch {
			/* Ignore malformed editor drag data. */
		}
	}
	return [...new Set(uris)];
}
async function droppedBrowserFiles(dataTransfer) {
	const entries = [...dataTransfer.items]
		.map((item) => item.webkitGetAsEntry?.())
		.filter(Boolean);
	if (!entries.length)
		return [...dataTransfer.files].map((file) => ({ file, name: file.name }));
	const found = [];
	async function visit(entry) {
		if (found.length >= 50) return;
		if (entry.isFile) {
			const file = await new Promise((resolve, reject) =>
				entry.file(resolve, reject),
			);
			found.push({
				file,
				name: entry.fullPath?.replace(/^\//, "") || file.name,
			});
			return;
		}
		if (!entry.isDirectory) return;
		const reader = entry.createReader();
		for (;;) {
			const children = await new Promise((resolve, reject) =>
				reader.readEntries(resolve, reject),
			);
			if (!children.length) break;
			for (const child of children) await visit(child);
			if (found.length >= 50) break;
		}
	}
	for (const entry of entries) await visit(entry);
	return found;
}
document.addEventListener("dragenter", (event) => {
	if (!isResourceDrag(event)) return;
	event.preventDefault();
	event.stopPropagation();
	dragDepth++;
	composer.classList.add("drop-active");
	dropZone.setAttribute("aria-hidden", "false");
});
document.addEventListener("dragover", (event) => {
	if (!isResourceDrag(event)) return;
	event.preventDefault();
	event.stopPropagation();
	event.dataTransfer.dropEffect = "copy";
});
document.addEventListener("dragleave", (event) => {
	if (!isResourceDrag(event)) return;
	dragDepth = Math.max(0, dragDepth - 1);
	if (dragDepth === 0) {
		composer.classList.remove("drop-active");
		dropZone.setAttribute("aria-hidden", "true");
	}
});
document.addEventListener(
	"drop",
	async (event) => {
		if (!isResourceDrag(event)) return;
		event.preventDefault();
		event.stopPropagation();
		dragDepth = 0;
		composer.classList.remove("drop-active");
		dropZone.setAttribute("aria-hidden", "true");
		const uris = droppedResourceUris(event.dataTransfer);
		if (uris.length > 0) {
			vscode.postMessage({ type: "attachResources", uris });
			return;
		}
		const files = await droppedBrowserFiles(event.dataTransfer);
		if (files.length > 0) {
			for (const { file, name } of files) {
				try {
					// The host decodes text (UTF-8, UTF-16, Windows-1252), extracts
					// PDF/DOCX, routes images, and shows a chip for anything that
					// can't attach — no client-side prefix cut or UTF-8-only check.
					vscode.postMessage({
						type: "attachFileBytes",
						name,
						dataBase64: arrayBufferToBase64(await file.arrayBuffer()),
						originalBytes: file.size,
					});
				} catch {
					vscode.postMessage({ type: "pasteUnsupported", pastedName: name });
				}
			}
		} else {
			// Folder drags do not expose a readable path in a webview.
			vscode.postMessage({ type: "chooseResources" });
		}
	},
	true,
);
document.addEventListener("dragover", (event) => {
	if (!event.dataTransfer?.types.includes("application/x-hitchquill-chat"))
		return;
	event.preventDefault();
	event.dataTransfer.dropEffect = "copy";
	composer.classList.add("drop-active");
});
document.addEventListener("dragleave", (event) => {
	if (!event.dataTransfer?.types.includes("application/x-hitchquill-chat"))
		return;
	if (event.relatedTarget) return;
	composer.classList.remove("drop-active");
});
document.addEventListener("drop", (event) => {
	const sourceId = event.dataTransfer?.getData("application/x-hitchquill-chat");
	if (!sourceId) return;
	event.preventDefault();
	composer.classList.remove("drop-active");
	vscode.postMessage({ type: "attachChat", sourceId });
});
function arrayBufferToBase64(buffer) {
	const bytes = new Uint8Array(buffer);
	// btoa chokes on very large arguments if passed as one giant string, so
	// build it up in fixed-size chunks instead.
	const chunkSize = 0x8000;
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + chunkSize),
		);
	}
	return btoa(binary);
}

function insertIntoPrompt(text) {
	const start = prompt.selectionStart ?? prompt.value.length;
	const end = prompt.selectionEnd ?? start;
	prompt.value = `${prompt.value.slice(0, start)}${text}${prompt.value.slice(end)}`;
	prompt.selectionStart = prompt.selectionEnd = start + text.length;
	autoGrowPrompt();
	saveState();
	prompt.focus();
}

prompt.addEventListener("paste", (event) => {
	const items = [...(event.clipboardData?.items || [])];
	const fileItems = items.filter((item) => item.kind === "file");
	// Text goes into the box, whatever its size, so it can be read and edited
	// before it is sent. (A long paste used to collapse into a pinned "Pasted
	// text" chip that could only be moved back into the box.)
	if (!fileItems.length) return;
	event.preventDefault();
	for (const item of fileItems) {
		const file = item.getAsFile();
		if (!file) continue;
		const name =
			file.name ||
			(file.type.startsWith("image/") ? "Pasted image" : "Pasted file");
		file
			.arrayBuffer()
			.then((buffer) => {
				const dataBase64 = arrayBufferToBase64(buffer);
				if (file.type.startsWith("image/")) {
					vscode.postMessage({
						type: "attachPastedImage",
						name,
						mimeType: file.type,
						dataBase64,
					});
					return;
				}
				// Text, PDF/DOCX and notebooks are decoded on the host, which
				// reports binary or unreadable files as chips instead of
				// attaching mojibake.
				vscode.postMessage({ type: "attachFileBytes", name, dataBase64 });
			})
			.catch(() => {
				vscode.postMessage({ type: "pasteUnsupported", pastedName: name });
			});
	}
});
// Stop always shows that the press registered: the button goes to "Stopping…"
// at once (pressing it again ends the run now) and the host says how it ended.
function setStopState(state) {
	stopState = state === "done" ? "idle" : state;
	cancel.dataset.stopping = stopState === "idle" ? "" : stopState;
	cancel.setAttribute("aria-busy", String(stopState !== "idle"));
	if (stopState === "requested")
		cancel.title = "Stopping… press again to end the run now";
	else if (stopState === "forcing") cancel.title = "Ending the run…";
}
function pressStop() {
	setStopState(stopState === "idle" ? "requested" : "forcing");
	setStatus(stopState === "forcing" ? "Ending the run…" : "Stopping…");
	vscode.postMessage({ type: "cancel" });
}
cancel.addEventListener("click", pressStop);
document
	.getElementById("attach-plus")
	.addEventListener("click", () => openAttachMenu());
// The model list lives inside the settings menu, next to reasoning effort and
// harness: choosing a model leaves the menu open so those can be adjusted for
// it right away.
let currentModelId = "";
let modelListActive = 0;
let modelListRequest = "";

function modelListItems() {
	return filterModelItems(cachedModels ?? [], modelFilter.value);
}

// Models are grouped by vendor (Claude, OpenAI, Google, …) with collapsible
// headings, sorted by name and then newest version first. The group holding
// the current model starts open; searching opens every group that matches.
const modelGroupOpen = new Map();

function modelGroupIsOpen(group, currentGroup) {
	if (modelFilter.value.trim()) return true;
	return modelGroupOpen.has(group)
		? modelGroupOpen.get(group)
		: group === currentGroup;
}

/** The models on screen, in order: ungrouped first, then each open group. */
function visibleModelItems() {
	const { top, groups } = groupModels(
		cachedModels ? modelListItems() : [],
		currentModelId,
	);
	const currentGroup = groups.find((entry) =>
		entry.items.some((item) => item.id === currentModelId),
	)?.group;
	return [
		...top,
		...groups.flatMap((entry) =>
			modelGroupIsOpen(entry.group, currentGroup) ? entry.items : [],
		),
	];
}

function modelOption(item, index) {
	const option = document.createElement("button");
	option.type = "button";
	option.className = "model-option";
	option.dataset.keepOpen = "";
	option.setAttribute("role", "option");
	const selected =
		item.id === currentModelId ||
		(item.id === "auto" && /^auto$/i.test(currentModelId));
	option.setAttribute("aria-selected", String(selected));
	option.classList.toggle("is-active", index === modelListActive);
	const nice = modelDisplayName(item.id);
	const title = document.createElement("span");
	title.className = "model-option-name";
	title.textContent = nice && nice !== item.id ? nice : item.label || item.id;
	option.append(title);
	const detail = [nice !== item.id ? item.id : "", item.description]
		.filter(Boolean)
		.join(" · ");
	if (detail) {
		const small = document.createElement("span");
		small.className = "model-option-detail";
		small.textContent = detail;
		option.append(small);
	}
	if (item.id === "auto" && !BUSINESS) {
		// Which models Auto picks for which kinds of work.
		const configure = document.createElement("span");
		configure.className = "model-option-configure";
		configure.setAttribute("role", "link");
		configure.tabIndex = 0;
		configure.textContent = "Configure Auto…";
		const open = (event) => {
			event.preventDefault();
			event.stopPropagation();
			document.querySelector("details.model-menu")?.removeAttribute("open");
			vscode.postMessage({ type: "configureAuto" });
		};
		configure.addEventListener("click", open);
		configure.addEventListener("keydown", (event) => {
			if (event.key === "Enter" || event.key === " ") open(event);
		});
		option.append(configure);
	}
	option.addEventListener("click", () => {
		currentModelId = item.id;
		showEffortForSelection(item);
		vscode.postMessage({ type: "modelSelected", modelId: item.id });
		modelListActive = index;
		renderModelList();
	});
	return option;
}

/** What the host says when the Databricks sign-in is missing or has ended. */
const DATABRICKS_SIGN_IN =
	/databricks cli authentication failed|sign[- ]in (?:required|expired)|sign in with databricks/i;

const emptySignIn = document.getElementById("empty-signin");
function setProviderSignIn(needed) {
	if (emptySignIn) emptySignIn.hidden = !needed;
}
document
	.getElementById("empty-signin-button")
	?.addEventListener("click", () =>
		vscode.postMessage({ type: "signInDatabricks" }),
	);

function renderModelList(emptyLabel = "No matching models", reveal = false) {
	// Rebuilding the rows must not move the list: keep it where the user left it,
	// and only scroll to the highlighted row when asked to (keyboard, opening).
	const scrollTop = modelList.scrollTop;
	const matches = cachedModels ? modelListItems() : [];
	if (!matches.length) {
		const note = document.createElement("div");
		note.className = "model-menu-empty";
		note.textContent = cachedModels ? emptyLabel : "Loading models…";
		if (cachedModels && DATABRICKS_SIGN_IN.test(emptyLabel)) {
			// The reason is a missing sign-in: put the way out right there.
			const signIn = document.createElement("button");
			signIn.type = "button";
			signIn.className = "t-btn t-primary model-menu-signin";
			signIn.textContent = "Sign in with Databricks";
			signIn.addEventListener("click", () =>
				vscode.postMessage({ type: "signInDatabricks" }),
			);
			modelList.replaceChildren(note, signIn);
			return;
		}
		modelList.replaceChildren(note);
		return;
	}
	const visible = visibleModelItems();
	modelListActive = Math.min(modelListActive, Math.max(0, visible.length - 1));
	const { top, groups } = groupModels(matches);
	const currentGroup = groups.find((entry) =>
		entry.items.some((item) => item.id === currentModelId),
	)?.group;
	let index = 0;
	const children = top.map((item) => modelOption(item, index++));
	for (const entry of groups) {
		const open = modelGroupIsOpen(entry.group, currentGroup);
		const section = document.createElement("details");
		section.className = "model-group";
		section.open = open;
		const heading = document.createElement("summary");
		heading.className = "model-group-heading";
		const label = document.createElement("span");
		label.textContent = entry.group;
		const count = document.createElement("span");
		count.className = "model-group-count";
		count.textContent = String(entry.items.length);
		heading.append(label, count);
		section.append(heading);
		if (open)
			for (const item of entry.items)
				section.append(modelOption(item, index++));
		section.addEventListener("toggle", () => {
			if (modelFilter.value.trim() || section.open === open) return;
			modelGroupOpen.set(entry.group, section.open);
			renderModelList();
		});
		children.push(section);
	}
	modelList.replaceChildren(...children);
	modelList.scrollTop = scrollTop;
	if (reveal)
		modelList.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
}

function requestModelList() {
	if (cachedModels) {
		renderModelList();
		return;
	}
	renderModelList();
	modelListRequest = String(++modelsRequestSequence);
	vscode.postMessage({ type: "requestModels", requestId: modelListRequest });
}

model.closest("details").addEventListener("toggle", (event) => {
	if (!event.target.open) return;
	modelFilter.value = "";
	// Start on the model in use, not the first row, so it is the one highlighted.
	modelListActive = Math.max(
		0,
		visibleModelItems().findIndex((item) => item.id === currentModelId),
	);
	requestModelList();
	renderModelList(undefined, true);
	requestAnimationFrame(() => modelFilter.focus());
});
modelFilter.addEventListener("input", () => {
	modelListActive = 0;
	renderModelList();
});
modelFilter.addEventListener("keydown", (event) => {
	const items = visibleModelItems();
	if (event.key === "ArrowDown" || event.key === "ArrowUp") {
		event.preventDefault();
		if (!items.length) return;
		modelListActive =
			(modelListActive + (event.key === "ArrowDown" ? 1 : items.length - 1)) %
			items.length;
		renderModelList(undefined, true);
	} else if (event.key === "Enter") {
		event.preventDefault();
		modelList.querySelector(".is-active")?.click();
	}
});
harness.addEventListener("change", () => {
	if (harness.value)
		vscode.postMessage({ type: "selectHarness", harnessId: harness.value });
});
/** The reasoning-effort control is always in the model menu. When the model
 * doesn't take an effort (or we haven't found out yet) it greys out and says
 * why, rather than disappearing and reappearing as answers arrive. */
const EFFORT_STATUS = "__status";
const EFFORT_STATUS_TEXT = {
	unsupported: "Not supported",
	checking: "Checking…",
	failed: "Couldn't check",
};
function setEffortControl(state, data = {}) {
	let status = effort.querySelector(`option[value="${EFFORT_STATUS}"]`);
	if (!status) {
		status = document.createElement("option");
		status.value = EFFORT_STATUS;
		status.disabled = true;
		effort.append(status);
	}
	effortRow.hidden = false;
	const supported = state === "supported";
	effortRow.dataset.state = state;
	effort.disabled = !supported;
	if (supported) {
		const levels = data.levels?.length
			? data.levels
			: ["none", "low", "medium", "high"];
		for (const option of effort.options)
			option.hidden =
				option.value === EFFORT_STATUS || !levels.includes(option.value);
		effort.value = levels.includes(data.value) ? data.value : levels[0];
		effort.title = "Reasoning effort";
	} else {
		for (const option of effort.options)
			option.hidden = option.value !== EFFORT_STATUS;
		status.textContent =
			state === "unsupported" && data.auto
				? "Auto chooses"
				: (EFFORT_STATUS_TEXT[state] ?? EFFORT_STATUS_TEXT.unsupported);
		effort.value = EFFORT_STATUS;
		effort.title =
			state === "unsupported"
				? data.auto
					? "Auto picks the model for each turn, so there is no single effort to set."
					: "This model doesn't take a reasoning effort."
				: state === "checking"
					? "Finding out what this model supports…"
					: "Couldn't check this model's reasoning effort. Select it again to retry.";
	}
	currentEffortLabel = supported
		? (effort.selectedOptions[0]?.textContent || effort.value).toLowerCase()
		: "";
	renderModelChip();
}
/** Picking a model updates the effort control at once, from what the model
 * list already says; the host's answer follows and settles it. */
function showEffortForSelection(item) {
	if (item.id === "auto")
		return setEffortControl("unsupported", { auto: true });
	setEffortControl(item.effortState ?? "checking", {
		levels: item.effortLevels,
		value: effort.value === EFFORT_STATUS ? "none" : effort.value,
	});
}
setEffortControl("checking");

effort.addEventListener("change", () => {
	currentEffortLabel = (
		effort.selectedOptions[0]?.textContent || effort.value
	).toLowerCase();
	renderModelChip();
	vscode.postMessage({ type: "effortSelected", effort: effort.value });
});
unattendedToggle?.addEventListener("change", () => {
	vscode.postMessage({
		type: "setUnattendedPowerEnabled",
		enabled: unattendedToggle.checked,
	});
});
permissionMode.addEventListener("change", () => {
	renderPermissionChip();
	vscode.postMessage({
		type: "setPermissionMode",
		permissionMode: permissionMode.value,
	});
});
// Unrestricted is the risky mode, so it always looks risky (amber).
function renderPermissionChip() {
	permissionChip.dataset.mode = permissionMode.value || "review";
	permissionChip.classList.toggle(
		"t-attn",
		permissionMode.value === "unrestricted",
	);
}

function renderModelChip() {
	if (BUSINESS) {
		// The model is chosen by the control plane; nothing here may name one.
		modelLabel.textContent = "Auto";
		model.setAttribute("aria-label", "Model: Auto");
		modelCurrent.textContent = "Auto";
		return;
	}
	const name = currentModelName || "Select model";
	modelLabel.textContent = currentEffortLabel
		? `${name} · ${currentEffortLabel}`
		: name;
	model.setAttribute("aria-label", `Model settings: ${modelLabel.textContent}`);
	modelCurrent.textContent = name;
	if (modelMakeDefault) {
		modelMakeDefault.hidden = !modelCanSetDefault;
		modelMakeDefault.disabled = modelIsDefault;
		modelMakeDefault.textContent = modelIsDefault
			? "Default for new chats"
			: "Make default";
	}
}
renderChatSettingsRows();
document.getElementById("chat-flags")?.addEventListener("click", () => {
	model.click();
});
// Always in the model menu, not only on the Auto row of the list.
const modelConfigureAuto = document.getElementById("model-configure-auto");
if (modelConfigureAuto && BUSINESS) modelConfigureAuto.hidden = true;
modelConfigureAuto?.addEventListener("click", (event) => {
	event.preventDefault();
	document.querySelector("details.model-menu")?.removeAttribute("open");
	vscode.postMessage({ type: "configureAuto" });
});
modelMakeDefault?.addEventListener("click", (event) => {
	event.preventDefault();
	vscode.postMessage({ type: "setDefaultModel" });
});
document
	.getElementById("empty-provider")
	.addEventListener("click", () => vscode.postMessage({ type: "provider" }));
document
	.getElementById("empty-provider-boundary")
	.addEventListener("click", () =>
		vscode.postMessage({ type: "providerBoundary" }),
	);
document
	.getElementById("empty-settings")
	.addEventListener("click", () => vscode.postMessage({ type: "settings" }));
// Search, fork, open to side, export, remember and the navigator are editor
// title actions now; the host asks the webview for the parts it owns.
function rememberSelection() {
	const text = window.getSelection()?.toString().trim() || "";
	vscode.postMessage({ type: "remember", text });
}

function openThreadSearch() {
	threadSearchBox.hidden = false;
	threadQuery.focus();
	threadQuery.select();
}
function closeThreadSearch() {
	threadSearchBox.hidden = true;
	threadQuery.value = "";
	updateThreadSearch();
}
threadQuery.addEventListener("keydown", (event) => {
	if (event.key === "Escape") {
		event.preventDefault();
		event.stopPropagation();
		closeThreadSearch();
		prompt.focus();
	}
});
document.addEventListener("keydown", (event) => {
	if (
		(event.metaKey || event.ctrlKey) &&
		!event.shiftKey &&
		event.key.toLowerCase() === "f"
	) {
		event.preventDefault();
		openThreadSearch();
	}
});
document
	.getElementById("thread-search-close")
	.addEventListener("click", closeThreadSearch);
// The app layout has no editor title bar: the chat's actions open from here.
// The extension sends the rows (chatActionsMenu); they open as a dropdown
// under the button.
document
	.getElementById("thread-actions")
	?.addEventListener("click", () =>
		vscode.postMessage({ type: "chatActions" }),
	);
/** Before these, a line: the chat's own copies, memory, then delete. */
const CHAT_ACTION_BREAKS = new Set([
	"hitchquill.forkCurrentChat",
	"hitchquill.rememberInChat",
	"hitchquill.deleteCurrentChat",
]);
function openChatActionsMenu(items) {
	const button = document.getElementById("thread-actions");
	if (!button || !Array.isArray(items) || !items.length) return;
	const bounds = button.getBoundingClientRect();
	const rows = [];
	for (const item of items) {
		if (CHAT_ACTION_BREAKS.has(item.command) && rows.length)
			rows.push({ separator: true });
		rows.push({
			label: item.label,
			danger: item.command === "hitchquill.deleteCurrentChat",
			run: () =>
				vscode.postMessage({ type: "runChatAction", command: item.command }),
		});
	}
	showContextMenu(
		{
			clientX: bounds.left,
			clientY: bounds.bottom + 4,
			preventDefault() {},
		},
		rows,
	);
}
threadQuery.addEventListener("input", updateThreadSearch);
// Messages are sent in the default mode: HitchQuill infers intent, and the agent
// decides when a task needs a plan. "Plan" is only the one-shot hint /plan arms
// for the next message.
function applyModeColor() {
	mode.value = normalizeChatMode(mode.value);
}

function setMode(next = "Agent") {
	mode.value = normalizeChatMode(next);
	saveState();
}
// ---- Work location chip + popover ------------------------------------------
// Mirrors sanitizeWorktreeName in src/workLocation.ts: [a-z0-9-] only.
function sanitizeWorktreeName(value) {
	return String(value)
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60)
		.replace(/-+$/g, "");
}

function wlEl(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

// Branch glyph for the chip. Parsed from markup so no namespace URL is needed
// in the script; it follows currentColor.
const WL_BRANCH_ICON = new DOMParser().parseFromString(
	'<svg xmlns:x="" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" class="workspace-chip-icon"><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" d="M5 3v10M5 13a1.6 1.6 0 1 0 0-.1M5 3a1.6 1.6 0 1 0 0 .1M11 5a1.6 1.6 0 1 0 0-.1M11 6.6c0 3-6 2.4-6 5"/></svg>',
	"text/html",
).body.firstElementChild;
function wlBranchIcon() {
	return WL_BRANCH_ICON.cloneNode(true);
}

function applyWorkLocationChip() {
	const chip = workLocation.chip;
	if (!chip) return;
	// Outside a Git repository there is nothing to choose: hide the chip. The
	// business view has no worktrees or branches to pick either.
	const hidden = chip.hidden || BUSINESS;
	gitBranchButton.hidden = hidden;
	if (hidden) {
		closeWorkLocationPopover(false);
		return;
	}
	const label = wlEl("span", "workspace-chip-label", chip.text);
	gitBranchButton.replaceChildren(wlBranchIcon(), label);
	gitBranchButton.dataset.shared = String(Boolean(chip.shared));
	gitBranchButton.title = chip.hasLocation
		? "Where this chat works: branch, rename, review"
		: "Choose where this chat works";
}

function workLocationChoiceFromForm() {
	const form = workLocation.form;
	if (form.mode === "shared") return { mode: "shared" };
	if (form.mode === "existing") {
		return form.existing
			? {
					mode: "existing",
					existingPath: form.existing.path,
					existingBranch: form.existing.branch,
				}
			: null;
	}
	const choice = { mode: "new" };
	if (form.naming === "user" && form.name) choice.worktreeName = form.name;
	const baseRef = form.baseRef.trim();
	if (baseRef) choice.baseRef = baseRef;
	return choice;
}

function postWorkLocationChoice() {
	workLocation.touched = true;
	const choice = workLocationChoiceFromForm();
	if (choice) vscode.postMessage({ type: "workLocationChoose", choice });
}

function formFromChoice(choice) {
	const form = {
		mode: "new",
		naming: "auto",
		name: "",
		baseRef: "",
		existing: null,
	};
	if (!choice) return form;
	form.mode = choice.mode;
	if (choice.worktreeName) {
		form.naming = "user";
		form.name = choice.worktreeName;
	}
	form.baseRef = choice.baseRef || "";
	if (choice.mode === "existing" && choice.existingPath)
		form.existing = {
			path: choice.existingPath,
			branch: choice.existingBranch,
		};
	return form;
}

function wlRadio(group, value, labelText, checked, disabled) {
	const label = wlEl("label", "wl-option");
	const input = document.createElement("input");
	input.type = "radio";
	input.name = group;
	input.value = value;
	input.checked = checked;
	input.disabled = Boolean(disabled);
	label.append(input, wlEl("span", "", labelText));
	return { label, input };
}

const WL_GROUP_LABELS = {
	yours: "Yours",
	codex: "Codex",
	claude: "Claude",
	automatic: "HitchQuill automatic",
};
const WL_GROUP_ORDER = ["yours", "codex", "claude", "automatic"];
// Rows shown per group before "Show N more", so one big group can't bury the rest.
const WL_GROUP_ROWS = 8;

// Mirrors matchesWorktreeFilter in src/workLocation.ts.
function wlMatches(item, filter) {
	const words = String(filter).toLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return true;
	const haystack =
		`${item.branch} ${item.label || ""} ${item.path}`.toLowerCase();
	return words.every((word) => haystack.includes(word));
}

// Display only: the extension sends `displayPath` for list rows.
function wlShortPath(path) {
	return String(path || "").replace(/^(\/Users|\/home)\/[^/]+/, "~");
}

function wlButton(text, className, onClick) {
	const button = wlEl("button", className || "t-btn", text);
	button.type = "button";
	if (onClick) button.addEventListener("click", onClick);
	return button;
}

function wlSetView(view) {
	workLocation.view = view;
	workLocation.error = "";
	renderWorkLocationPopover();
	workLocationPopover
		.querySelector(".wl-filter, .wl-input, .wl-action:not(:disabled)")
		?.focus();
}

function renderWorkLocationPopover() {
	const data = workLocation.picker;
	const hadFilterFocus =
		document.activeElement?.classList?.contains("wl-filter") === true;
	workLocationPopover.replaceChildren();
	if (!data || !data.isGit) return;
	if (workLocation.view === "switch") renderWorkLocationSwitch(data);
	else if (workLocation.view === "new" && !data.location)
		renderWorkLocationNew(data);
	else renderWorkLocationHome(data);
	if (hadFilterFocus) {
		const filter = workLocationPopover.querySelector(".wl-filter");
		if (filter) {
			filter.focus();
			filter.setSelectionRange(filter.value.length, filter.value.length);
		}
	}
}

function wlAction(title, detail, onClick, options = {}) {
	const row = wlEl("button", "wl-action");
	row.type = "button";
	const top = wlEl("span", "wl-action-top");
	top.append(wlEl("span", "wl-action-name", title));
	if (options.count) top.append(wlEl("span", "wl-count", options.count));
	row.append(top);
	if (detail) row.append(wlEl("span", "wl-action-detail", detail));
	if (options.disabled) row.disabled = true;
	row.addEventListener("click", onClick);
	return row;
}

function wlCurrentBlock(data) {
	const form = workLocation.form;
	const location = data.location;
	const block = wlEl("div", "wl-current");
	let name;
	let path = "";
	let shared = false;
	if (location) {
		name = location.branch;
		path = location.displayPath || wlShortPath(location.path);
		shared = location.mode === "shared";
		if (shared) path = `${path}, the shared checkout`;
	} else if (form.mode === "existing" && form.existing) {
		name = form.existing.branch;
		path = wlShortPath(form.existing.path);
	} else if (form.mode === "shared") {
		name = "Shared checkout";
		path = data.checkoutPath || "";
		shared = true;
	} else {
		name = form.naming === "user" && form.name ? form.name : "A new worktree";
		path = `Named from your first message, based on ${form.baseRef.trim() || "HEAD"}`;
	}
	block.append(wlEl("div", "wl-current-name", name));
	if (path) block.append(wlEl("div", "wl-current-path", path));
	const stats = location?.stats;
	if (stats && !shared) {
		const line = wlEl("div", "wl-current-stats");
		if (stats.files) {
			line.append(
				wlEl("span", "wl-add", `+${stats.added}`),
				" ",
				wlEl("span", "wl-del", `\u2212${stats.removed}`),
				` in ${stats.files} ${stats.files === 1 ? "file" : "files"}`,
			);
		} else line.append("No changes yet");
		if (stats.ahead !== undefined && stats.base)
			line.append(
				`, ${stats.ahead} ${stats.ahead === 1 ? "commit" : "commits"} ahead of ${stats.base}`,
			);
		block.append(line);
	}
	if (shared)
		block.append(
			wlEl(
				"div",
				"wl-note",
				"Changes land in your own folder and can collide with your edits or other chats.",
			),
		);
	return block;
}

// The menu: what this chat works in, then plain rows.
function renderWorkLocationHome(data) {
	const root = workLocationPopover;
	const location = data.location;
	const busy = running;
	root.append(
		wlEl(
			"div",
			"wl-head",
			location ? "This chat works in" : "This chat will work in",
		),
	);
	const current = wlCurrentBlock(data);
	root.append(current);

	if (location) {
		const buttons = wlEl("div", "wl-actions");
		buttons.append(
			wlButton("Review changes", "t-btn t-ghost", () => {
				vscode.postMessage({ type: "openChanges" });
				closeWorkLocationPopover(true);
			}),
		);
		if (location.mode === "new") {
			const rename = wlButton("Rename", "t-btn t-ghost", () => {
				workLocation.renaming = !workLocation.renaming;
				renderWorkLocationPopover();
				workLocationPopover.querySelector(".wl-rename-input")?.focus();
			});
			rename.id = "wl-rename";
			rename.disabled = busy;
			rename.title = busy
				? "Wait for the run to finish"
				: "Rename this worktree";
			buttons.append(rename);
		}
		current.append(buttons);
		if (workLocation.renaming && location.mode === "new")
			current.append(wlRenameForm(location, busy));
		if (workLocation.error) {
			const error = wlEl("div", "wl-error", workLocation.error);
			error.setAttribute("role", "alert");
			current.append(error);
		}
	}

	const others = (data.worktrees || []).filter(
		(item) => item.path !== location?.path,
	);
	if (others.length)
		root.append(
			wlAction(
				"Switch worktree",
				busy && location ? "Disabled while a run is active" : "",
				() => wlSetView("switch"),
				{ count: String(others.length), disabled: Boolean(busy && location) },
			),
		);
	if (!location) {
		root.append(wlAction("New worktree settings", "", () => wlSetView("new")));
		root.append(
			wlAction("Use shared checkout", "", () => {
				workLocation.form.mode = "shared";
				postWorkLocationChoice();
				renderWorkLocationPopover();
			}),
		);
	}
}

function wlRenameForm(location, busy) {
	const form = wlEl("div", "wl-rename");
	const input = document.createElement("input");
	input.type = "text";
	input.className = "wl-input wl-rename-input";
	input.maxLength = 60;
	input.spellcheck = false;
	input.value = location.branch.split("/").pop() || "";
	input.setAttribute("aria-label", "New worktree name");
	input.disabled = busy;
	input.addEventListener("input", () => {
		const cleaned = input.value
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-")
			.replace(/-{2,}/g, "-")
			.replace(/^-+/, "")
			.slice(0, 60);
		if (cleaned !== input.value) input.value = cleaned;
	});
	const submit = () => {
		const name = sanitizeWorktreeName(input.value);
		if (!name || running) return;
		workLocation.renaming = false;
		vscode.postMessage({ type: "workLocationRename", name });
	};
	const save = wlButton("Save", "t-btn", submit);
	save.disabled = busy;
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			submit();
		}
	});
	form.append(input, save);
	return form;
}

function wlWorktreeRow(item, onPick) {
	const row = wlEl("button", "wl-row");
	row.type = "button";
	const top = wlEl("span", "wl-row-top");
	top.append(wlEl("span", "wl-row-branch", item.label || item.branch));
	const state = item.inUse ? "in use" : item.current ? "current" : "";
	if (state) top.append(wlEl("span", "wl-state", state));
	row.append(top);
	row.append(
		wlEl(
			"span",
			"wl-row-path",
			item.inUse && item.inUseBy
				? `Used by ${item.inUseBy}`
				: item.displayPath || wlShortPath(item.path),
		),
	);
	if (item.inUse) {
		row.disabled = true;
		row.classList.add("wl-row-busy");
	}
	row.title = `${item.branch}\n${item.path}`;
	row.addEventListener("click", () => onPick(item));
	return row;
}

function wlPickWorktree(item, data) {
	if (data.location) {
		vscode.postMessage({
			type: "workLocationSwitch",
			choice: {
				mode: "existing",
				existingPath: item.path,
				existingBranch: item.branch,
			},
		});
		closeWorkLocationPopover(true);
		return;
	}
	const form = workLocation.form;
	form.mode = "existing";
	form.existing = { path: item.path, branch: item.branch };
	postWorkLocationChoice();
	workLocation.view = "home";
	renderWorkLocationPopover();
}

function renderWorkLocationSwitch(data) {
	const root = workLocationPopover;
	const busy = running && data.location;
	const head = wlEl("div", "wl-head wl-head-back");
	head.append(
		wlButton("‹", "wl-back", () => wlSetView("home")),
		wlEl("span", "", "Switch worktree"),
	);
	head.querySelector(".wl-back").setAttribute("aria-label", "Back");
	root.append(head);

	const filter = document.createElement("input");
	filter.type = "text";
	filter.className = "wl-filter";
	filter.placeholder = "Filter by branch or folder";
	filter.value = workLocation.filter;
	filter.spellcheck = false;
	filter.setAttribute("aria-label", "Filter worktrees");
	root.append(filter);

	const body = wlEl("div", "wl-groups");
	root.append(body);
	const others = (data.worktrees || []).filter(
		(item) => item.path !== data.location?.path,
	);
	const renderGroups = () => {
		body.replaceChildren();
		const filtering = workLocation.filter.trim().length > 0;
		let shown = 0;
		for (const group of WL_GROUP_ORDER) {
			const all = others.filter((item) => item.group === group);
			if (!all.length) continue;
			const items = all.filter((item) => wlMatches(item, workLocation.filter));
			if (!items.length) continue;
			// "Yours" opens by default; the others stay folded until filtered.
			const open = filtering || workLocation.open_groups.has(group);
			const header = wlEl("button", `wl-group${open ? " open" : ""}`);
			header.type = "button";
			header.setAttribute("aria-expanded", String(open));
			header.append(
				wlEl("span", "wl-group-name", WL_GROUP_LABELS[group]),
				wlEl(
					"span",
					"wl-group-count",
					filtering && items.length !== all.length
						? `${items.length} of ${all.length}`
						: String(all.length),
				),
			);
			header.addEventListener("click", () => {
				if (workLocation.open_groups.has(group))
					workLocation.open_groups.delete(group);
				else workLocation.open_groups.add(group);
				renderGroups();
			});
			body.append(header);
			if (open) {
				const list = wlEl("div", "wl-list");
				const full = filtering || workLocation.full_groups.has(group);
				const visible = full ? items : items.slice(0, WL_GROUP_ROWS);
				for (const item of visible) {
					const row = wlWorktreeRow(item, (picked) =>
						wlPickWorktree(picked, data),
					);
					if (busy) row.disabled = true;
					list.append(row);
				}
				if (visible.length < items.length) {
					const more = wlButton(
						`Show ${items.length - visible.length} more`,
						"wl-more",
						() => {
							workLocation.full_groups.add(group);
							renderGroups();
						},
					);
					list.append(more);
				}
				body.append(list);
			}
			shown += items.length;
		}
		if (!shown)
			body.append(
				wlEl(
					"div",
					"wl-hint",
					others.length
						? "No worktrees match."
						: "No other worktrees in this repository.",
				),
			);
		if (busy)
			body.append(
				wlEl("div", "wl-hint", "Switching is disabled while a run is active."),
			);
	};
	filter.addEventListener("input", () => {
		workLocation.filter = filter.value;
		renderGroups();
	});
	renderGroups();
}

function renderWorkLocationNew(data) {
	const form = workLocation.form;
	const root = workLocationPopover;
	const head = wlEl("div", "wl-head wl-head-back");
	head.append(
		wlButton("‹", "wl-back", () => wlSetView("home")),
		wlEl("span", "", "New worktree"),
	);
	head.querySelector(".wl-back").setAttribute("aria-label", "Back");
	root.append(head);

	const auto = wlRadio(
		"wl-naming",
		"auto",
		"Let HitchQuill name it",
		form.naming === "auto",
	);
	const manual = wlRadio(
		"wl-naming",
		"user",
		"I'll name it",
		form.naming === "user",
	);
	const nameInput = document.createElement("input");
	nameInput.type = "text";
	nameInput.className = "wl-input";
	nameInput.placeholder = "fix-login";
	nameInput.value = form.name;
	nameInput.maxLength = 60;
	nameInput.spellcheck = false;
	nameInput.setAttribute("aria-label", "Worktree name");
	const nameError = wlEl("div", "wl-error", workLocation.error);
	nameError.id = "wl-name-error";
	nameError.setAttribute("role", "alert");
	nameError.hidden = !workLocation.error;
	nameInput.setAttribute("aria-describedby", "wl-name-error");
	const baseLabel = wlEl("label", "wl-field");
	const baseInput = document.createElement("input");
	baseInput.type = "text";
	baseInput.className = "wl-input";
	baseInput.placeholder = "HEAD";
	baseInput.value = form.baseRef;
	baseInput.spellcheck = false;
	baseInput.setAttribute("aria-label", "Start from (branch, tag or commit)");
	baseLabel.append(wlEl("span", "", "Start from"), baseInput);

	const sync = () => {
		nameInput.disabled = form.naming !== "user";
		nameInput.hidden = form.naming !== "user";
	};
	for (const option of [auto, manual])
		option.input.addEventListener("change", () => {
			form.naming = option.input.value;
			workLocation.error = "";
			nameError.hidden = true;
			sync();
			if (form.naming === "user") nameInput.focus();
		});
	nameInput.addEventListener("input", () => {
		// Keep the field to [a-z0-9-] as the user types.
		const cleaned = nameInput.value
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-")
			.replace(/-{2,}/g, "-")
			.replace(/^-+/, "")
			.slice(0, 60);
		if (cleaned !== nameInput.value) nameInput.value = cleaned;
		form.name = sanitizeWorktreeName(cleaned);
		workLocation.error = "";
		nameError.hidden = true;
	});
	baseInput.addEventListener("input", () => {
		form.baseRef = baseInput.value;
	});
	sync();
	const buttons = wlEl("div", "wl-actions");
	buttons.append(
		wlButton("Done", "t-btn t-primary", () => {
			form.mode = "new";
			postWorkLocationChoice();
			workLocation.view = "home";
			renderWorkLocationPopover();
		}),
	);
	root.append(
		auto.label,
		manual.label,
		nameInput,
		nameError,
		baseLabel,
		buttons,
	);
}

function positionWorkLocationPopover() {
	const rect = gitBranchButton.getBoundingClientRect();
	const width = Math.min(340, window.innerWidth - 24);
	workLocationPopover.style.width = `${width}px`;
	workLocationPopover.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))}px`;
	workLocationPopover.style.bottom = `${window.innerHeight - rect.top + 6}px`;
}

function openWorkLocationPopover() {
	if (gitBranchButton.hidden) return;
	workLocation.open = true;
	workLocation.view = "home";
	workLocation.filter = "";
	workLocation.full_groups.clear();
	workLocationPopover.hidden = false;
	gitBranchButton.setAttribute("aria-expanded", "true");
	positionWorkLocationPopover();
	renderWorkLocationPopover();
	vscode.postMessage({ type: "workLocationPicker" });
	workLocationPopover.querySelector(".wl-action:not(:disabled)")?.focus();
}

function closeWorkLocationPopover(restoreFocus) {
	if (!workLocation.open && workLocationPopover.hidden) return;
	workLocation.open = false;
	workLocation.renaming = false;
	workLocationPopover.hidden = true;
	gitBranchButton.setAttribute("aria-expanded", "false");
	if (restoreFocus) gitBranchButton.focus();
}

// Run state changes enable/disable rename and switching in place.
function syncWorkLocationRunning() {
	if (workLocation.open && workLocation.picker?.location)
		renderWorkLocationPopover();
}

gitBranchButton.addEventListener("click", () => {
	if (workLocation.open) closeWorkLocationPopover(true);
	else openWorkLocationPopover();
});
document.addEventListener(
	"keydown",
	(event) => {
		if (event.key === "Escape" && workLocation.open) {
			event.preventDefault();
			event.stopPropagation();
			closeWorkLocationPopover(true);
		}
	},
	true,
);
document.addEventListener("mousedown", (event) => {
	if (
		workLocation.open &&
		!workLocationPopover.contains(event.target) &&
		!gitBranchButton.contains(event.target)
	)
		closeWorkLocationPopover(false);
});
window.addEventListener("resize", () => {
	if (workLocation.open) positionWorkLocationPopover();
});

// Which city (project) the chat works in, and whether it runs here or in the
// cloud: chosen before the chat starts, like a new session's project. Another
// city starts the chat over there with what was typed; Personal is no project.
const cityChip = document.getElementById("city-chip");
const cityMenu = document.getElementById("city-menu");
const whereChip = document.getElementById("where-chip");
const cityPlace = { data: null, where: "local", open: false };

function cityName(city) {
	return city?.personal ? "No project" : city?.name || "";
}

function applyCityChip() {
	const data = cityPlace.data;
	cityChip.hidden = !data || data.hidden || !data.current;
	if (cityChip.hidden) {
		whereChip.hidden = true;
		closeCityMenu(false);
		return;
	}
	const dot = document.createElement("span");
	dot.className = "city-chip-dot";
	dot.style.setProperty("--city", data.current.accent || "currentColor");
	const label = document.createElement("span");
	label.className = "workspace-chip-label";
	label.textContent = cityName(data.current);
	const parts = [dot, label];
	if (data.canMove) parts.push(icon("caret-down", { size: "sm" }));
	cityChip.replaceChildren(...parts);
	cityChip.disabled = !data.canMove;
	cityChip.title = data.canMove
		? "Which project this chat works in"
		: data.current.personal
			? "This chat works outside any project"
			: `This chat works in ${data.current.name}`;
	// The cloud needs a repository to start from; once the chat runs it stays put.
	whereChip.hidden = !data.canMove || data.current.personal;
	if (whereChip.hidden) cityPlace.where = "local";
	whereChip.replaceChildren(
		icon(cityPlace.where === "cloud" ? "globe" : "desktop", { size: "sm" }),
		cityPlace.where === "cloud" ? "Cloud" : "Local",
	);
	whereChip.dataset.where = cityPlace.where;
	whereChip.setAttribute("aria-pressed", String(cityPlace.where === "cloud"));
	whereChip.title =
		cityPlace.where === "cloud"
			? "Runs as a cloud task: it keeps going with this computer off. Click to run here."
			: "Runs on this computer. Click to run it as a cloud task instead.";
}

/** The first message of a cloud chat is a /cloud task. */
function withWhere(text) {
	if (cityPlace.where !== "cloud" || whereChip.hidden || !text) return text;
	return /^\/cloud\b/.test(text) ? text : `/cloud ${text}`;
}

function renderCityMenu() {
	const data = cityPlace.data;
	cityMenu.replaceChildren();
	const heading = document.createElement("div");
	heading.className = "city-menu-heading";
	heading.textContent = "Work in";
	cityMenu.append(heading);
	// No project first (as Personal), then the cities by name.
	const choices = [...(data?.choices || [])].sort(
		(a, b) =>
			Number(b.personal) - Number(a.personal) ||
			String(a.name).localeCompare(String(b.name)),
	);
	for (const city of choices) {
		const item = document.createElement("button");
		item.type = "button";
		item.className = "city-menu-item";
		item.setAttribute("role", "menuitemradio");
		const current = city.key === data.current?.key;
		item.setAttribute("aria-checked", String(current));
		const dot = document.createElement("span");
		dot.className = "city-chip-dot";
		dot.style.setProperty("--city", city.accent || "currentColor");
		const name = document.createElement("span");
		name.className = "city-menu-name";
		name.textContent = city.personal ? "No project" : city.name;
		const note = document.createElement("span");
		note.className = "city-menu-note";
		note.textContent = city.personal ? "Personal" : "";
		item.append(dot, name, note);
		if (current) item.append(icon("check", { size: "sm" }));
		if (city.personal) item.classList.add("personal");
		item.addEventListener("click", () => {
			closeCityMenu(true);
			if (current) return;
			vscode.postMessage({
				type: "moveToCity",
				key: city.key,
				text: prompt.value,
			});
		});
		cityMenu.append(item);
	}
}

function openCityMenu() {
	if (!cityPlace.data?.canMove) return;
	renderCityMenu();
	cityPlace.open = true;
	cityMenu.hidden = false;
	cityChip.setAttribute("aria-expanded", "true");
	const rect = cityChip.getBoundingClientRect();
	cityMenu.style.left = `${Math.max(8, rect.left)}px`;
	cityMenu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
	cityMenu.querySelector('[aria-checked="true"]')?.focus();
}

function closeCityMenu(restoreFocus) {
	if (!cityPlace.open) return;
	cityPlace.open = false;
	cityMenu.hidden = true;
	cityChip.setAttribute("aria-expanded", "false");
	if (restoreFocus) cityChip.focus();
}

cityChip.addEventListener("click", () => {
	if (cityPlace.open) closeCityMenu(true);
	else openCityMenu();
});
cityMenu.addEventListener("keydown", (event) => {
	const items = [...cityMenu.querySelectorAll(".city-menu-item")];
	const at = items.indexOf(document.activeElement);
	if (event.key === "Escape") {
		event.preventDefault();
		event.stopPropagation();
		closeCityMenu(true);
	} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
		event.preventDefault();
		const step = event.key === "ArrowDown" ? 1 : -1;
		items[(at + step + items.length) % items.length]?.focus();
	}
});
document.addEventListener("mousedown", (event) => {
	if (
		cityPlace.open &&
		!cityMenu.contains(event.target) &&
		!cityChip.contains(event.target)
	)
		closeCityMenu(false);
});
whereChip.addEventListener("click", () => {
	cityPlace.where = cityPlace.where === "cloud" ? "local" : "cloud";
	applyCityChip();
});

// `mode` is a plain object, not an element: it has no change event.
applyModeColor();
const PROMPT_MAX_HEIGHT = 220;

function autoGrowPrompt() {
	// Every programmatic draft change passes through here: keep Send in step.
	send.hidden = !prompt.value.trim() && pendingImageCount === 0;
	prompt.style.height = "auto";
	const natural = prompt.scrollHeight;
	const clamped = natural > PROMPT_MAX_HEIGHT;
	prompt.style.height = `${Math.min(natural, PROMPT_MAX_HEIGHT)}px`;
	prompt.style.overflowY = clamped ? "auto" : "hidden";
	prompt.style.scrollbarGutter = clamped ? "stable" : "auto";
}

prompt.addEventListener("input", () => {
	promptHistoryIndex = -1;
	saveState();
	updateSuggest();
	autoGrowPrompt();
	setRunningUI(running);
});
autoGrowPrompt();
prompt.addEventListener("click", updateSuggest);
prompt.addEventListener("keyup", (event) => {
	if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
		updateSuggest();
	}
});
prompt.addEventListener("blur", () => closeSuggest());
prompt.addEventListener("keydown", (event) => {
	if (composing(event)) return;
	if (suggestState) {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			moveSuggestActive(1);
			return;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			moveSuggestActive(-1);
			return;
		}
		if (
			(event.key === "Enter" || event.key === "Tab") &&
			suggestState.items.length
		) {
			event.preventDefault();
			const active = suggestState.items[suggestState.activeIndex];
			if (!active?.disabled) applySuggestItem(active);
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			closeSuggest();
			return;
		}
	}
	if (
		event.key === "Tab" &&
		!event.shiftKey &&
		!event.altKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.isComposing &&
		!running &&
		nextPromptText &&
		!prompt.value
	) {
		event.preventDefault();
		prompt.value = nextPromptText;
		nextPromptText = "";
		prompt.setSelectionRange(prompt.value.length, prompt.value.length);
		saveState();
		autoGrowPrompt();
		setRunningUI(running);
		return;
	}
	if (
		event.key === "Enter" &&
		event.shiftKey &&
		!event.altKey &&
		!event.metaKey &&
		!event.ctrlKey &&
		!event.isComposing &&
		prompt.selectionStart === prompt.selectionEnd
	) {
		// Shift+Enter in a list keeps the list going (1. → 2., - → -).
		const next = continueList(prompt.value, prompt.selectionStart);
		if (next) {
			event.preventDefault();
			prompt.setSelectionRange(next.from, next.to);
			if (!document.execCommand("insertText", false, next.insert))
				prompt.setRangeText(next.insert, next.from, next.to, "end");
			prompt.dispatchEvent(new Event("input", { bubbles: true }));
			return;
		}
	}
	if (event.key === "Enter" && !event.shiftKey) {
		event.preventDefault();
		// While a run works: Enter lets HitchQuill route the message (steer,
		// sub-agent or side answer) without stopping the run; Cmd/Ctrl+Enter
		// (or Alt+Enter) queues it to start after the run.
		submit(
			running
				? runningDelivery(event.metaKey || event.ctrlKey || event.altKey)
				: undefined,
		);
	} else if (event.key === "Escape" && running) {
		event.preventDefault();
		pressStop();
	} else if (
		event.key === "Backspace" &&
		event.shiftKey &&
		(event.metaKey || event.ctrlKey)
	) {
		// Clear the composer (/clear starts a new chat instead).
		event.preventDefault();
		prompt.value = "";
		promptHistoryIndex = -1;
		autoGrowPrompt();
		saveState();
		setRunningUI(running);
	} else if (
		event.key === "ArrowUp" &&
		!prompt.value &&
		!event.shiftKey &&
		!event.altKey &&
		!event.metaKey &&
		!event.ctrlKey &&
		editLastQueued()
	) {
		// ↑ in an empty composer edits the newest message still waiting.
		event.preventDefault();
	} else if (
		(event.key === "ArrowUp" || event.key === "ArrowDown") &&
		!event.shiftKey &&
		!event.altKey &&
		!event.metaKey &&
		!event.ctrlKey &&
		recallPrompt(event.key === "ArrowUp" ? -1 : 1)
	) {
		event.preventDefault();
	}
});

/** ↑ in an empty composer brings back the last prompt; ↑/↓ walk through
 * earlier ones while the recalled text is unchanged. */
function recallPrompt(direction) {
	const history = [
		...new Set([
			...[...messages.querySelectorAll(".message.user")]
				.map((element) => element.dataset.searchText || "")
				.filter(Boolean),
			...promptHistory,
		]),
	];
	if (!history.length) return false;
	const recalling =
		promptHistoryIndex >= 0 && prompt.value === history[promptHistoryIndex];
	if (!recalling && prompt.value !== "") return false;
	if (!recalling && direction > 0) return false;
	let next = recalling ? promptHistoryIndex + direction : history.length - 1;
	if (next < 0) next = 0;
	if (next >= history.length) {
		promptHistoryIndex = -1;
		prompt.value = "";
	} else {
		promptHistoryIndex = next;
		prompt.value = history[next];
	}
	autoGrowPrompt();
	const end = prompt.value.length;
	prompt.setSelectionRange(end, end);
	saveState();
	setRunningUI(running);
	return true;
}
document.querySelectorAll(".starter").forEach((button) => {
	button.addEventListener("click", () => {
		prompt.value = button.dataset.prompt || "";
		submit();
	});
});

function updateThreadSearch() {
	const searchable = [...messages.querySelectorAll("[data-search-text]")];
	const matches = new Set(
		transcriptMatches(
			searchable.map((element) => ({ text: element.dataset.searchText })),
			threadQuery.value,
		),
	);
	// Matches inside a collapsed work log are revealed for the search, then
	// collapsed again when the search ends.
	for (const element of messages.querySelectorAll(".turn")) {
		const turn = element.turnRecord;
		if (turn?.searchExpanded) {
			turn.searchExpanded = false;
			if (!turn.userExpanded) setWorklogExpanded(turn, false);
		}
	}
	searchable.forEach((element, index) => {
		element.classList.toggle("search-match", matches.has(index));
		element.hidden = Boolean(threadQuery.value.trim()) && !matches.has(index);
		if (!matches.has(index)) return;
		const turn = element.closest(".turn")?.turnRecord;
		if (turn?.log.contains(element) && turn.log.dataset.expanded !== "true") {
			setWorklogExpanded(turn, true);
			turn.searchExpanded = true;
		}
		const group = element.parentElement?.closest(".mcp-server-group");
		if (group) group.open = true;
	});
	threadResults.textContent = threadQuery.value.trim()
		? `${matches.size} result${matches.size === 1 ? "" : "s"}`
		: "";
}

messages.addEventListener("click", (event) => {
	const link = event.target.closest("a[data-external-link]");
	if (link) {
		// Keep the real URL out of href. The editor may handle a webview href
		// itself before/alongside this message, which opened the same URL twice.
		// The extension host is the single owner of external navigation.
		event.preventDefault();
		event.stopPropagation();
		vscode.postMessage({
			type: "openExternalLink",
			url: link.dataset.externalLink,
		});
		return;
	}
	const publishCanvas = event.target.closest("button[data-publish-canvas]");
	if (publishCanvas) {
		event.preventDefault();
		publishLocalCanvas(publishCanvas);
		return;
	}
	const canvasLink = event.target.closest("a[data-open-canvas]");
	if (canvasLink) {
		event.preventDefault();
		vscode.postMessage({
			type: "openCanvas",
			path: canvasLink.dataset.openCanvas,
		});
		return;
	}
	const fileLink = event.target.closest("a[data-open-file]");
	if (fileLink) {
		event.preventDefault();
		event.stopPropagation();
		const line = Number(fileLink.dataset.line);
		const lineEnd = Number(fileLink.dataset.lineEnd);
		vscode.postMessage({
			type: "openFile",
			path: fileLink.dataset.openFile,
			...(line > 0 ? { line } : {}),
			...(lineEnd >= line && line > 0 ? { lineEnd } : {}),
		});
		return;
	}
	const button = event.target.closest(".code-copy");
	if (!button) return;
	const code =
		button.closest(".code-block")?.querySelector("code")?.textContent || "";
	vscode.postMessage({ type: "copy", text: code });
	button.textContent = "Copied";
	setTimeout(() => {
		button.textContent = "Copy";
	}, 1200);
});

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

// /review findings land as their own turn: one line per finding, severity
// first, with the file:line opening the code.
function renderReviewResult(data) {
	if (data.unsupported) {
		sendPrompt(REVIEW_PROMPT, "Ask", running ? "after_run" : undefined);
		return;
	}
	if (data.error) {
		setStatus("Review failed");
		setBanner(data.error, "error");
		return;
	}
	const findings = [...(data.findings || [])].sort(
		(a, b) =>
			(SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9),
	);
	const turn = createTurn();
	const section = document.createElement("section");
	section.className = "review-result";
	section.setAttribute("aria-label", "Review findings");
	const heading = document.createElement("h3");
	heading.className = "review-heading";
	heading.textContent = findings.length
		? `Review · ${findings.length.toLocaleString("en-US")} finding${findings.length === 1 ? "" : "s"}`
		: data.source === "unavailable"
			? "Review unavailable"
			: "Review · nothing to fix";
	section.append(heading);
	if (data.summary) {
		const summary = document.createElement("div");
		summary.className = "markdown review-summary";
		summary.innerHTML = renderMarkdown(data.summary);
		section.append(summary);
	}
	const list = document.createElement("ol");
	list.className = "review-findings";
	for (const finding of findings) {
		const item = document.createElement("li");
		item.className = "review-finding";
		item.dataset.severity = finding.severity || "low";
		const top = document.createElement("div");
		top.className = "review-finding-top";
		const severity = document.createElement("span");
		severity.className = "t-tag review-severity";
		severity.dataset.state = ["critical", "high"].includes(finding.severity)
			? "failed"
			: "";
		severity.textContent = finding.severity
			? finding.severity[0].toUpperCase() + finding.severity.slice(1)
			: "Note";
		const title = document.createElement("strong");
		title.textContent = finding.title || "Finding";
		top.append(severity, title);
		if (finding.path) {
			const link = document.createElement("a");
			link.href = "#";
			link.className = "review-location";
			link.dataset.openFile = finding.path;
			if (finding.line > 0) link.dataset.line = String(finding.line);
			link.textContent =
				finding.line > 0 ? `${finding.path}:${finding.line}` : finding.path;
			top.append(link);
		}
		const body = document.createElement("div");
		body.className = "markdown review-body";
		body.innerHTML = renderMarkdown(
			[finding.body, finding.fix ? `**Fix:** ${finding.fix}` : ""]
				.filter(Boolean)
				.join("\n\n"),
		);
		item.dataset.searchText = `${finding.title} ${finding.path} ${finding.body}`;
		item.append(top, body);
		list.append(item);
	}
	if (findings.length) section.append(list);
	turn.body.append(section);
	turn.state = "done";
	turn.endedAt = Date.now();
	turn.lastAt = Date.now();
	renderTurnMeta(turn);
	setStatus(heading.textContent);
	document.getElementById("announcer").textContent = heading.textContent;
	scrollToLatest();
}

function renderHistory(data) {
	const createdAt = Date.parse(data.createdAt || "");
	historyTimestamp = Number.isFinite(createdAt) ? createdAt : undefined;
	historyModel = typeof data.model === "string" ? data.model : undefined;
	historyRunId = typeof data.runId === "string" ? data.runId : undefined;
	historyCostUsd =
		typeof data.runCostUsd === "number" ? data.runCostUsd : undefined;
	try {
		renderHistoryItem(data);
		// Remember which restored turn each run landed in, for its change
		// summary and plan once the replay finishes.
		const turn = messages.lastElementChild?.turnRecord;
		if (historyRunId && data.role !== "user" && turn)
			historyTurnByRun.set(historyRunId, turn);
	} finally {
		historyTimestamp = undefined;
		historyModel = undefined;
		historyRunId = undefined;
		historyCostUsd = undefined;
	}
	stream = undefined;
}

const HISTORY_EDIT_TOOLS = new Set([
	"writeFile",
	"applyPatch",
	"searchReplace",
	"editBatch",
]);

/**
 * The host says "the run is still going" before it sends the end of the
 * replay, and that (or a live event) makes an empty live turn for the run
 * before the replayed turn can be adopted. Two turns for one run showed as a
 * folded "Worked for 7m" turn with a bare "Thinking…" under it, and the
 * wait the run sat in stayed hidden in the folded one. Move what the early
 * turn holds into the replayed turn and drop the early one.
 */
function foldEarlyLiveTurn(early, turn) {
	for (const part of ["steps", "shots", "body", "live", "attention", "footer"])
		turn[part].append(...early[part].childNodes);
	turn.shots.hidden = turn.shots.hidden && early.shots.hidden;
	for (const uri of early.shotUris) turn.shotUris.add(uri);
	for (const [key, group] of early.mcpGroups)
		if (!turn.mcpGroups.has(key)) turn.mcpGroups.set(key, group);
	// Anything else the early turn learned (a plan, a title) is kept.
	for (const [key, value] of Object.entries(early))
		if (turn[key] === undefined && value !== undefined) turn[key] = value;
	if (runningIndicator?.turn === early) runningIndicator.turn = turn;
	early.element.remove();
	turns.delete(early.runId);
}

/**
 * A run that is still going when the chat is (re)opened is replayed as a
 * restored turn: collapsed, in "history" state, and not the turn its live
 * events later land in (they would start a second, separate turn). Adopt that
 * turn as the run's live turn: log open, its commands and tool calls open,
 * until the run settles and folds them.
 */
function adoptActiveRuns() {
	for (const runId of historyExtras.activeRunIds || []) {
		const turn = historyTurnByRun.get(runId);
		if (!turn?.element.isConnected) continue;
		const early = turns.get(runId);
		if (early === turn) continue;
		if (early) foldEarlyLiveTurn(early, turn);
		turn.runId = runId;
		turn.state = "live";
		turn.startedAt = turn.firstAt ?? Date.now();
		turn.endedAt = undefined;
		turn.element.dataset.runId = runId;
		turns.set(runId, turn);
		turn.meta.hidden = true;
		turn.meta.replaceChildren();
		setWorklogExpanded(turn, true);
		// Thinking stays in its folded rows, as in a run that never closed.
		turn.openedWhileLive = new Set();
		updateWorklog(turn);
	}
}

/** Rebuild restored turns' change summaries and plans after a replay. */
function applyHistoryExtras() {
	const active = new Set(historyExtras.activeRunIds || []);
	for (const [runId, edits] of historyEdits) {
		const turn = historyTurnByRun.get(runId);
		if (!turn?.element.isConnected || active.has(runId)) continue;
		renderChangeSummary(
			turn,
			runId,
			[...edits.values()].flat(),
			historyExtras.checkpoints?.[runId] || [],
		);
	}
	for (const [runId, plan] of Object.entries(historyExtras.plans || {})) {
		const turn = historyTurnByRun.get(runId);
		if (!turn?.element.isConnected || turn.plan || !plan?.items?.length)
			continue;
		turn.plan = {
			items: planProgress(plan.items).items,
			explanation: plan.explanation || "",
		};
		renderTurnPlan(turn);
		if (active.has(runId)) {
			livePlan = { runId, ...turn.plan, updatedAt: plan.updatedAt };
			renderPlanPanel();
		}
	}
	// A reopened chat shows the cards for the canvases each turn made, as it
	// did live. Skipped when the turn already has one for the file.
	for (const [runId, cards] of Object.entries(historyExtras.canvases || {})) {
		const turn = historyTurnByRun.get(runId);
		if (!turn?.element.isConnected || active.has(runId)) continue;
		for (const item of cards) {
			const same = (value) =>
				sameCanvasPath(value, item.path) ||
				sameCanvasPath(value, item.publishPath);
			if (
				[
					...turn.element.querySelectorAll(".canvas-card [data-open-canvas]"),
				].some((link) => same(link.dataset.openCanvas))
			)
				continue;
			const wrapper = document.createElement("div");
			wrapper.innerHTML =
				canvasCardForPath(
					item.path,
					item.publishPath || "",
					item.published || null,
				) || "";
			if (wrapper.firstElementChild)
				turn.footer.append(wrapper.firstElementChild);
		}
	}
	// The orchestrations a turn's plan became come back as the same card the
	// turn showed live, in that turn, with a way in.
	for (const [runId, started] of Object.entries(
		historyExtras.orchestrations || {},
	)) {
		const turn = historyTurnByRun.get(runId);
		const home = turn?.element.isConnected ? turn.attention : messages;
		for (const info of started) {
			if (
				[...home.querySelectorAll(".orchestration-card")].some(
					(card) => card.dataset.folderId === info.folderId,
				)
			)
				continue;
			// A turn that did not come back (a compacted or trimmed history) still
			// shows where the orchestration is, at the end, rather than nothing,
			// but only while it is still going: see settleOrchestrationCard.
			home.append(orchestrationCardFor(info));
		}
	}
	applyUncommitted();
	tidyCheckins();
}

function renderHistoryItem(data) {
	if (data.role === "tool") addPersistedTool(data);
	else if (data.role === "assistant" && data.toolRequest)
		addPersistedToolCall(data);
	else if (data.role === "assistant" && data.metadata?.reasoning) {
		if (thinkingDisplay === "hidden") return;
		const restoredReasoning = card("Thought", "", "reasoning-card");
		restoredReasoning.content.textContent = data.text || "";
		restoredReasoning.details.open = thinkingDisplay === "open";
	} else if (data.role === "assistant" && data.metadata?.taskReport) {
		addMessage(data.text, "task-report", {
			id: data.id,
			label: "Sub-agent result",
			actions: false,
		});
	} else if (data.role === "assistant" && data.metadata?.sideAnswer) {
		const replyTo = String(data.metadata.replyToMessageId || "");
		const state = followUpRoutes.get(replyTo) || { route: "side_question" };
		state.side = { status: "done", text: data.text || "" };
		followUpRoutes.set(replyTo, state);
		renderFollowUpLine(replyTo);
	} else if (data.role === "user" && data.metadata?.resumeIntent) {
		// A Resume / "Retry with what was done" continues the stopped turn
		// above; show it as a marker, not as a new prompt.
		addMessage(
			data.metadata.resumeIntent === "retry"
				? "Retried, keeping what was already done."
				: "Resumed from where it stopped.",
			"resume",
			{
				id: data.id,
				actions: false,
				label: "Resumed turn",
				createdAt: data.createdAt ? Date.parse(data.createdAt) : undefined,
			},
		);
	} else if (data.role === "assistant" && data.metadata?.backgroundTask) {
		// A background task's persisted model context is already represented
		// by its task card in the human-facing transcript.
	} else if (data.role === "user" && isCloudWake(data.id)) {
		// The app's instruction to the model when a cloud task ended: not the
		// person's message. The notice above it says the task ended.
	} else {
		addMessage(
			data.text,
			data.role === "user"
				? "user"
				: data.role === "assistant"
					? "assistant"
					: data.role === "error"
						? "error"
						: data.role === "notice"
							? "notice"
							: "tool",
			{
				id: data.id,
				createdAt: data.createdAt ? Date.parse(data.createdAt) : undefined,
				images: data.images,
				dispatchFailed: data.dispatchFailed,
			},
		);
		// Every routed follow-up keeps its route (and reason) on the message.
		const route = data.role === "user" && data.metadata?.followUpRoute;
		if (["steer", "subagent", "side_question", "queue"].includes(route)) {
			followUpRoutes.set(data.id, {
				...followUpRoutes.get(data.id),
				route,
				reason: String(data.metadata.followUpReason || ""),
				// A message in history has already reached the agent.
				...(route === "steer" ? { delivered: true } : {}),
			});
			// A question asked while the run worked, replayed in order: marked so
			// it reads as asked mid-run, with its answer right under it.
			if (route === "side_question" || route === "subagent")
				messages
					.querySelector(
						`.message.user[data-message-id="${CSS.escape(data.id)}"]`,
					)
					?.classList.add("side-exchange");
			renderFollowUpLine(data.id);
		}
	}
}

// Metadata posts may carry only some fields (a prompt send reports the model
// and mode). A missing title must never reset the header: it always matches
// the editor tab's title.
function applyMetadata(data) {
	if (typeof data.title === "string") {
		const title =
			!data.title.trim() || data.title === "New HitchQuill chat"
				? "New chat"
				: data.title;
		threadTitle.textContent = title;
		threadTitle.title = title;
		document.title = title;
	}
	if ("folder" in data) {
		const folder = typeof data.folder === "string" ? data.folder : "";
		threadFolder.textContent = folder;
		threadFolder.hidden = !folder;
		threadFolderSep.hidden = !folder;
	}
	if (data.sessionId) {
		document.body.dataset.sessionId = data.sessionId;
		if (data.draftId) document.body.dataset.draftId = data.draftId;
		saveState();
	}
	// Model and mode are shown by the composer; the header only notes a fork
	// or side chat.
	const [kind] = conversationMetadata(data);
	threadMeta.replaceChildren();
	if (kind && kind !== "Root") {
		const chip = document.createElement("span");
		chip.className = "t-tag";
		chip.textContent = kind;
		threadMeta.append(chip);
	}
}

window.addEventListener("message", ({ data }) => {
	if (data.type === "screenshotData") {
		screenshotLoaded(String(data.uri || ""), String(data.dataUrl || ""));
		return;
	}
	if (data.type === "reset") {
		clearDispatchActivity();
		clearSendWatch();
		renderFolderSuggestion(null);
		messages.replaceChildren(empty);
		providerRetryMarker = undefined;
		providerRetryNoticeActive = false;
		olderHistoryCursor = undefined;
		olderHistoryLoading = false;
		olderHistoryAvailable = false;
		olderHistoryMarker = undefined;
		// A bound-session reset (data.loading) is always immediately
		// followed by the real history replay, so keep the empty state
		// hidden through it instead of flashing "Build with HitchQuill" on for
		// the brief gap before that replay lands.
		empty.hidden = Boolean(data.loading);
		stream = undefined;
		runRenderStates.clear();
		renderedRunId = undefined;
		currentEventRunId = undefined;
		reasoningCard = undefined;
		activeReveals.clear();
		if (streamRenderHandle !== null) {
			cancelAnimationFrame(streamRenderHandle);
			streamRenderHandle = null;
		}
		toolCards.clear();
		suppressedToolRequestIds.clear();
		pendingChatProcessOutput.clear();
		persistedToolCallCards.clear();
		mockupCards.clear();
		dropMockupDrafts();
		pendingPersistedToolResults.clear();
		taskCards.clear();
		failedChildTaskIds.clear();
		approvalCards.clear();
		clarificationCards.clear();
		diffCards.clear();
		planCards.clear();
		artifactCards.clear();
		turns.clear();
		historyTurnByRun.clear();
		historyEdits.clear();
		historyExtras = { plans: {}, checkpoints: {} };
		livePlan = undefined;
		stopRetryCountdown();
		lastCompaction = { at: 0, after: undefined };
		renderPlanPanel();
		lastRunOutcome = "idle";
		summarizedChangeRuns.clear();
		activeRunId = undefined;
		backgroundRunIds.clear();
		runningTaskIds.clear();
		taskReconciliationInFlight = false;
		clearTimeout(taskReconciliationTimer);
		updateMultitaskIndicator();
		threadQuery.value = "";
		threadSearchBox.hidden = true;
		updateThreadSearch();
		setBanner("");
		setStatus(composerSettingsReady ? "Ready" : `${SETTINGS_LOADING}…`);
		statusSpinner.hidden = composerSettingsReady;
		updateThreadState();
	} else if (data.type === "folderSuggestion") {
		renderFolderSuggestion(data.suggestion);
	} else if (data.type === "nextPrompt") {
		// A late answer for a run that has since been followed up is stale.
		if (!running && !prompt.value && data.runId === nextPromptRun)
			setNextPrompt(String(data.text || ""));
	} else if (data.type === "user") {
		queuedUserMessages.delete(data.id);
		renderSteeringQueue();
		if (
			!messages.querySelector(
				`.message.user[data-message-id="${CSS.escape(data.id)}"]`,
			)
		)
			addMessage(data.text, "user", {
				id: data.id,
				context: data.context,
				contextBudget: data.contextBudget,
				images: data.images,
			});
		stream = undefined;
	} else if (data.type === "pendingUser") {
		queuedUserMessages.set(data.id, {
			text: data.text,
			images: data.images,
			showInTranscript: Boolean(data.showInTranscript),
			delivery: pendingDeliveries.get(data.id),
		});
		pendingDeliveries.delete(data.id);
		if (
			data.showInTranscript &&
			!messages.querySelector(
				`.message.user[data-message-id="${CSS.escape(data.id)}"]`,
			)
		)
			addMessage(data.text, "user", { id: data.id, images: data.images });
		if (data.showInTranscript) showDispatchActivity(data.id);
		renderSteeringQueue();
	} else if (data.type === "messageStarted") {
		clearDispatchActivity(data.id);
		clearSendWatch(data.id);
		showQueuedUserMessage(data.id);
		renderSteeringQueue();
	} else if (data.type === "messageDispatchFailed") {
		clearSendWatch(data.id);
		clearDispatchActivity(data.id);
		setQueuedMessageStatus(data.id, "Not sent");
		queuedUserMessages.delete(data.id);
		renderSteeringQueue();
	} else if (data.type === "userContext") {
		const queued = queuedUserMessages.get(data.id);
		if (queued) {
			queued.context = data.context;
			queued.contextBudget = data.contextBudget;
		}
		const element = messages.querySelector(
			`[data-message-id="${CSS.escape(data.id)}"]`,
		);
		if (element)
			renderMessageContext(element, data.context, data.contextBudget);
	} else if (data.type === "taskHistory") {
		// Reconstructs the same rich task-card a live "task" event builds
		// (see updateTask()) — reopening a session couldn't show these at
		// all before, since they aren't part of session message history.
		// "Subagent steps" still expands on demand via requestSubagentDetail
		// regardless of whether the run is live or historical.
		updateTask({ event: data.event });
	} else if (data.type === "taskCancelResult") {
		updateTask({
			event: {
				type: "failed",
				taskId: data.taskId,
				interrupted: true,
				error: data.cancelled ? "Stopped by user." : "No longer running.",
			},
		});
	} else if (data.type === "taskReconciliation") {
		taskReconciliationInFlight = false;
		clearTimeout(taskReconciliationTimer);
		for (const item of data.terminal || []) {
			if (!runningTaskIds.has(item.taskId)) continue;
			updateTask({
				event: {
					type: item.status,
					taskId: item.taskId,
					result: item.result,
					error: item.error,
					interrupted: item.interrupted,
				},
			});
		}
	} else if (data.type === "history") {
		renderHistory(data);
	} else if (data.type === "historyArchive") {
		const marker = document.createElement("div");
		marker.className = "history-archive-marker";
		marker.textContent = "Scroll up or click to load earlier messages";
		marker.setAttribute("role", "button");
		marker.setAttribute("tabindex", "0");
		marker.addEventListener("click", loadOlderHistory);
		marker.addEventListener("keydown", (event) => {
			if (event.key === "Enter" || event.key === " ") loadOlderHistory();
		});
		olderHistoryMarker = marker;
		olderHistoryAvailable = true;
		messages.append(marker);
	} else if (data.type === "olderHistory") {
		const marker = olderHistoryMarker;
		if (!marker) return;
		const oldHeight = messages.scrollHeight;
		const oldTop = messages.scrollTop;
		const boundary = document.createElement("div");
		boundary.hidden = true;
		messages.append(boundary);
		const wasSticking = stickToBottom;
		const activeStream = stream;
		stickToBottom = false;
		for (const item of data.messages || [])
			renderHistory({ ...item, text: item.content });
		stream = activeStream;
		const firstOld = marker.nextSibling;
		for (let element = boundary.nextElementSibling; element; ) {
			const next = element.nextElementSibling;
			if (!element.classList.contains("running-indicator"))
				messages.insertBefore(element, firstOld);
			element = next;
		}
		boundary.remove();
		applyHistoryExtras();
		olderHistoryCursor = data.nextCursor;
		olderHistoryAvailable = Boolean(data.hasMore);
		olderHistoryLoading = false;
		if (!olderHistoryAvailable) marker.remove();
		else marker.textContent = "Scroll up or click to load earlier messages";
		messages.scrollTop = oldTop + (messages.scrollHeight - oldHeight);
		stickToBottom = wasSticking && isNearBottom();
		updateJumpToLatest();
	} else if (data.type === "olderHistoryError") {
		olderHistoryLoading = false;
		if (data.resetCursor) olderHistoryCursor = undefined;
		if (olderHistoryMarker)
			olderHistoryMarker.textContent =
				data.text || "Could not load earlier messages. Click to retry.";
	} else if (data.type === "historyBatch") {
		for (const item of data.items || []) renderHistory(item);
	} else if (data.type === "historyComplete") {
		historyExtras = {
			plans: data.plans || {},
			checkpoints: data.checkpoints || {},
			canvases: data.canvases || {},
			orchestrations: data.orchestrations || {},
			activeRunIds: data.activeRunIds || [],
		};
		applyHistoryExtras();
		adoptActiveRuns();
		resumeLiveWait();
	} else if (data.type === "compactionMarker") {
		compactionDivider(data, undefined, { history: true });
	} else if (data.type === "compacted") {
		compactionDivider(data);
		setStatus(compactionLabel(data));
	} else if (data.type === "chatCapabilities") {
		chatCapabilities = { ...chatCapabilities, ...(data.capabilities || {}) };
		setRunningUI(running);
	} else if (data.type === "cloudProposalBase") {
		showCloudProposalBase(String(data.requestId), data);
	} else if (data.type === "scheduledProposalResult") {
		scheduledProposalResult(data);
	} else if (data.type === "planCloudStarted") {
		const record = planCards.get(`${data.runId}:${data.requestId}`);
		if (record) record.cloudStarted = true;
	} else if (data.type === "planOrchestrated") {
		// The orchestration started; the plan's own decision follows.
		const record = planCards.get(`${data.runId}:${data.requestId}`);
		if (record) {
			record.orchestrated = true;
			if (typeof data.folderId === "string" && data.folderId)
				record.orchestration = {
					folderId: data.folderId,
					title: String(data.title || ""),
					steps: Number(data.steps) || 0,
				};
		}
	} else if (data.type === "serverProbe") {
		showServerCard(String(data.url || ""), data.up === true);
	} else if (data.type === "serverTitle") {
		// The page's own title, for the card of the server it came from.
		for (const card of document.querySelectorAll(".server-card")) {
			if (card.dataset.serverUrl !== data.url) continue;
			const title = card.querySelector(".server-card-title");
			if (title && typeof data.title === "string" && data.title)
				title.textContent = data.title;
		}
	} else if (data.type === "planReply") {
		// An ordinary message: no label says where it went.
		const shown = addMessage(data.text || "", "user", {
			id: data.id,
			images: data.images,
			actions: false,
		});
		if (pendingPlanReply) pendingPlanReply.feedbackMessage = shown.element;
		pendingPlanReply = undefined;
	} else if (data.type === "planDecisionFailed") {
		const record = planCards.get(`${data.runId}:${data.requestId}`);
		if (data.reply && !prompt.value) {
			prompt.value = data.reply;
			autoGrowPrompt();
		}
		const actions = record?.block.querySelector(".approval-actions");
		// The feedback did not go through; the person can send it again.
		record?.feedbackMessage?.remove();
		if (record) record.feedbackMessage = undefined;
		if (actions) {
			delete actions.dataset.decided;
			for (const control of record.block.querySelectorAll("button, textarea"))
				control.disabled = false;
		}
		setBanner(
			data.text || "Couldn't send the plan decision. Try again.",
			"error",
		);
	} else if (data.type === "reviewResult") {
		renderReviewResult(data);
	} else if (data.type === "runCost") {
		const turn = data.runId ? turns.get(data.runId) : undefined;
		if (turn && Number(data.costUsd) > 0) {
			turn.costUsd = Number(data.costUsd);
			if (turn.state !== "live" && turn.state !== "waiting")
				renderTurnMeta(turn);
		}
	} else if (data.type === "contextMeter") {
		renderContextRing(data.usage);
	} else if (data.type === "uncommittedPaths") {
		applyUncommitted(data.paths);
	} else if (data.type === "checkpointsRestored") {
		const summaryFor = (runId) =>
			messages.querySelector(
				`.run-changes[data-run-id="${CSS.escape(runId || "")}"]`,
			);
		if (!data.cancelled)
			for (const runId of data.undoneRunIds || [])
				if (summaryFor(runId)) summaryFor(runId).dataset.undone = "true";
		for (const section of messages.querySelectorAll(
			'.run-changes[data-pending="true"]',
		)) {
			delete section.dataset.pending;
			if (!data.cancelled) section.dataset.undone = "true";
		}
	} else if (data.type === "event") {
		receiveEvent(data.event, data.runId);
	} else if (data.type === "chatProcessSnapshots") {
		for (const process of data.processes || []) {
			attachChatProcess(process);
			for (const chunk of process.output || [])
				appendChatProcessOutput({ requestId: process.requestId, ...chunk });
		}
	} else if (data.type === "chatProcessInputError") {
		for (const record of [
			...toolCards.values(),
			...persistedToolCallCards.values(),
		])
			if (record.processId === data.processId && record.processInputStatus) {
				record.processInputStatus.textContent = "Input not sent";
				record.inputCard.details.open = true;
			}
		setBanner(data.text || "Could not send process input.", "error");
	} else if (data.type === "subagentDetail" && data.taskId) {
		const record = taskCards.get(data.taskId);
		if (record) {
			record.detail = data.detail;
			renderSubagentDetail(record, data.detail);
			if (
				data.detail.status === "running" &&
				record.details.open &&
				!record.daemonLost
			) {
				setTimeout(() => {
					if (record.details.open && !record.daemonLost)
						requestSubagentDetail(data.taskId);
				}, SUBAGENT_DETAIL_POLL_MS);
			}
		}
	} else if (data.type === "daemonDisconnected") {
		clearDispatchActivity();
		clearSendWatch();
		handleDaemonDisconnected();
	} else if (data.type === "status") {
		if (data.phase === "starting")
			showDispatchActivity(data.messageId, data.text);
		setStatus(
			!composerSettingsReady &&
				connectionState === "connected" &&
				data.state !== "working"
				? `${SETTINGS_LOADING}…`
				: data.text,
		);
		if (data.state === "working") {
			running = true;
			setRunningUI(true);
		}
		updateThreadState();
	} else if (data.type === "resumeRunning") {
		// A chat reloaded while its run is still going: the run-start event
		// was missed, so bring back what it would have set up (Stop button,
		// "Working" and its timer), dated from when the run really began.
		activeRunId = data.runId;
		running = true;
		setRunningUI(true);
		setStatus("Working…");
		startRunTimer();
		const startedAt = Date.parse(data.startedAt ?? "");
		if (Number.isFinite(startedAt)) runStartedAt = startedAt;
		// The run may be sitting in a wait the history already replayed.
		resumeLiveWait();
		updateThreadState();
	} else if (data.type === "banner") {
		setBanner(data.text, data.kind, data.action, data.details);
	} else if (data.type === "cloudStartProgress") {
		setCloudProgress(data.text);
	} else if (data.type === "cloudStartChoice") {
		addCloudQuestion({
			title: data.title,
			question: data.question,
			options: (data.options ?? []).map((option) => ({
				value: option.value,
				label: option.label,
				description: option.description,
			})),
			answer: (value) =>
				vscode.postMessage({
					type: "cloudStartChoice",
					requestId: data.requestId,
					value,
				}),
		});
	} else if (data.type === "cloudApprovalCard") {
		if (cloudApprovalCards.has(data.requestId)) return;
		const answer = (decision, always) =>
			vscode.postMessage({
				type: "cloudApprovalAnswer",
				taskId: data.taskId,
				requestId: data.requestId,
				decision,
				...(always ? { always: true } : {}),
			});
		const options = [
			{ value: "approve", label: "Approve", primary: true },
			...(data.always
				? [
						{
							value: "always",
							label: "Always allow",
							description: data.always,
						},
					]
				: []),
			{ value: "deny", label: "Deny" },
		];
		const card = addCloudQuestion({
			title: `Cloud task "${data.title}" wants to do this`,
			question: data.summary,
			code: true,
			cancel: false,
			options,
			answer: (value) =>
				answer(value === "deny" ? "deny" : "approve", value === "always"),
		});
		cloudApprovalCards.set(data.requestId, card);
	} else if (data.type === "cloudApprovalSettled") {
		const card = cloudApprovalCards.get(data.requestId);
		cloudApprovalCards.delete(data.requestId);
		// Answered somewhere else, or it timed out: the card says so.
		card?.settle(
			data.decision === "approve"
				? "Approved"
				: data.decision === "deny"
					? "Denied"
					: "No longer waiting (answered elsewhere, timed out, or the task ended)",
		);
	} else if (data.type === "cloudStartConflict") {
		const files = Array.isArray(data.files) ? data.files : [];
		addCloudQuestion({
			title: `Updating this branch from ${data.onto} hit conflicts`,
			question: `In ${files.slice(0, 4).join(", ")}${files.length > 4 ? ` and ${files.length - 4} more` : ""}. Nothing was changed and nothing was started. What now?`,
			options: [
				{
					value: "resolve",
					label: "Have HitchQuill resolve them",
					description:
						"HitchQuill updates this branch (keeping a backup branch), resolves the conflicts, runs the tests, and offers the cloud task again.",
					primary: true,
				},
				{
					value: "branch",
					label: "Start from this branch as it is",
					description:
						"Skip the update; the task starts from the branch as it is now.",
				},
				{
					value: "main",
					label: "Start from main (a fresh branch)",
					description: "None of this branch's work or uncommitted files go.",
				},
			],
			answer: (value) =>
				vscode.postMessage({
					type: "cloudConflictAction",
					action: value ?? "cancel",
				}),
		});
	} else if (data.type === "cloudEcho") {
		// What /cloud was asked and what became of it, in the transcript.
		if (data.role === "user" && /^\/cloud\s/.test(String(data.text))) {
			addCloudPrompt(String(data.text), { id: data.id });
		} else {
			addMessage(data.text, data.role === "user" ? "user" : "notice", {
				id: data.id,
				actions: false,
			});
		}
	} else if (data.type === "resumeNotice") {
		// A run the daemon lost (a restart) has no failure message in the
		// transcript, so say so there instead of in a sticky banner.
		const note = addMessage(data.text, "notice", { actions: false });
		if (data.resumable) {
			appendResumeAction(note.element);
			if (BUSINESS) {
				const actions = note.element.querySelector(".error-actions");
				if (actions) actions.append(restartHitchQuillButton(actions));
			}
		}
	} else if (data.type === "restartResult") {
		finishRestart(data.state, Number(data.stopped) || 0);
	} else if (data.type === "startupFailure") {
		startupFailure = data.info ?? undefined;
		renderConnectionNote(connectionState);
	} else if (data.type === "shellChanged") {
		const actions = document.getElementById("thread-actions");
		if (actions) actions.hidden = data.on !== true;
	} else if (data.type === "connectionState") {
		if (data.state !== "connected" && connectionState === "connected")
			outageStartedAt = Date.now();
		connectionState = data.state;
		document.body.dataset.connection = connectionState;
		renderConnectionNote(connectionState);
		sendNowIfWaiting();
		setRunningUI(running);
		if (connectionState === "connected" && !composerSettingsReady && !running) {
			setStatus(`${SETTINGS_LOADING}…`);
			statusSpinner.hidden = false;
		}
		prompt.setAttribute(
			"aria-description",
			connectionState === "connected"
				? composerSettingsReady
					? "Connected. Press Enter to send."
					: `${SETTINGS_LOADING}. Sending is temporarily unavailable.`
				: BUSINESS
					? "HitchQuill is reconnecting. Press Enter and your message will send as soon as it is back."
					: "Offline draft. Your text is saved locally; sending is unavailable until HitchQuill reconnects.",
		);
	} else if (data.type === "budgetStatus") {
		budgetStatus =
			data.status && typeof data.status === "object" ? data.status : null;
		if (budgetRefused && budgetLimitKey(budgetStatus) !== budgetRefusedFor)
			budgetRefused = false;
		renderBudgetBanner();
		if (budgetDialogHandle && !budgetStatus?.enabled)
			budgetDialogHandle.close();
	} else if (data.type === "budgetRefused") {
		budgetRefused = true;
		budgetRefusedFor = budgetLimitKey(budgetStatus);
		renderBudgetBanner();
	} else if (data.type === "budgetRequestResult") {
		budgetAnswers.get(data.requestId)?.(data.result);
		budgetAnswers.delete(data.requestId);
	} else if (data.type === "composerReady") {
		composerSettingsReady = true;
		setRunningUI(running);
		sendNowIfWaiting();
		if (!running) {
			statusSpinner.hidden = true;
			setStatus("Ready");
		}
	} else if (data.type === "queued") {
		setStatus("Message queued");
	} else if (data.type === "externalPrompt") {
		// A prompt the daemon sent on its own (a parent steering this chat, a
		// wake): add it before the turn it started, once. A cloud task's "tell
		// the person" instruction is the app's, so it is not shown.
		if (
			data.id &&
			!isCloudWake(data.id) &&
			!messages.querySelector(`[data-message-id="${CSS.escape(data.id)}"]`)
		) {
			const added = addMessage(data.text, "user", {
				id: data.id,
				actions: false,
			});
			const turn = data.runId ? turns.get(data.runId) : undefined;
			if (turn) turn.element.before(added.element);
		}
	} else if (data.type === "queue") {
		// The app's own wake for a finished cloud task waits here too, but it is
		// not the person's message to see, edit or remove.
		durableSteeringQueue = (data.items || []).filter(
			(item) => !isCloudWake(item.id),
		);
		renderSteeringQueue();
	} else if (data.type === "orchestrationPin") {
		// Lines put away before the chat was closed stay away.
		for (const [id, signature] of Object.entries(data.dismissed || {}))
			if (!dismissedPins.has(id)) dismissedPins.set(id, signature);
		renderOrchestrationPin(data.items);
	} else if (data.type === "model") {
		currentModelName = modelDisplayName(data.label);
		currentModelId = data.label || "";
		modelIsDefault = !!data.isDefault;
		modelCanSetDefault = !!data.canSetDefault;
		renderModelChip();
		if (model.closest("details").open) renderModelList();
		model.title = data.label
			? `Model: ${data.label}. Reasoning effort and agent harness are here too.`
			: "Select model";
	} else if (data.type === "modelsChanged") {
		cachedModels = null;
		if (model.closest("details").open) requestModelList();
		if (suggestState?.kind === "model") {
			const { query = "", start, end, standalone } = suggestState;
			requestModelResults(query, start, end);
			if (suggestState) suggestState.standalone = standalone;
		}
	} else if (data.type === "stopping") {
		setStopState(data.state);
		if (stopState === "idle") setRunningUI(running);
	} else if (data.type === "harness") {
		const options = Array.isArray(data.options) ? data.options : [];
		harness.replaceChildren(
			...(options.length
				? options
				: [{ id: "", name: data.label || "Harness", selected: true }]
			).map((item) => {
				const option = document.createElement("option");
				option.value = item.id;
				option.textContent = item.name;
				option.selected = Boolean(item.selected);
				return option;
			}),
		);
		harness.disabled = options.length < 2;
		harness.title = `Harness: ${data.label || "unknown"}. Applies to this chat only; explicit per-chat selections override workspace/team/user defaults.`;
	} else if (data.type === "providerCapabilities") {
		providerSupportsImages = Boolean(data.imageInput);
		document.getElementById("attach-plus").title = providerSupportsImages
			? "Add files, folders, selections, terminal context, codebase context, or images"
			: "Add files, folders, selections, terminal context, or codebase context. The selected model does not support images.";
	} else if (data.type === "unattended") {
		if (unattendedToggle) unattendedToggle.checked = data.enabled === true;
	} else if (data.type === "effort") {
		setEffortControl(
			data.state ?? (data.supported ? "supported" : "unsupported"),
			data,
		);
	} else if (data.type === "grantMinutes") {
		if (Number.isInteger(data.minutes) && data.minutes >= 5)
			appGrantMinutes = data.minutes;
	} else if (data.type === "thinkingDisplay") {
		thinkingDisplay = ["hidden", "live", "open"].includes(data.value)
			? data.value
			: "folded";
	} else if (data.type === "cacheTtlChanged") {
		cacheTtlSetting = ["5m", "1h"].includes(data.value) ? data.value : "auto";
		renderChatSettingsRows();
		if (!contextPopover.hidden) renderContextPopover();
	} else if (data.type === "chatBudgetChanged") {
		chatBudgetSetting = typeof data.value === "number" ? data.value : null;
		chatBudgetDefault = Number(data.defaultUsd) || 0;
		renderChatSettingsRows();
		if (!contextPopover.hidden) renderContextPopover();
	} else if (data.type === "providerSignIn") {
		setProviderSignIn(data.needed === true);
	} else if (data.type === "permissionModeChanged") {
		permissionMode.value = data.mode || "review";
		renderPermissionChip();
	} else if (data.type === "models") {
		cachedModels = data.items || [];
		for (const select of cloudModelSelects) fillCloudModelSelect(select);
		// A list that loads means the sign-in is made; one that fails for want of
		// it keeps the button on screen.
		if (!data.error && cachedModels.length > 1) setProviderSignIn(false);
		else if (data.error && DATABRICKS_SIGN_IN.test(data.error))
			setProviderSignIn(true);
		if (model.closest("details").open)
			renderModelList(
				data.error ? `Failed to load models: ${data.error}` : undefined,
			);
		if (
			suggestState?.kind === "model" &&
			suggestState.requestId === data.requestId
		) {
			suggestState.items = filterModelItems(
				cachedModels,
				suggestState.query || "",
			);
			suggestState.activeIndex = 0;
			suggestState.emptyLabel = data.error
				? DATABRICKS_SIGN_IN.test(data.error)
					? "Sign in with Databricks to load models."
					: `Failed to load models: ${data.error}`
				: "No matching models";
			renderSuggestList();
		}
	} else if (data.type === "skills") {
		cachedSkills = data.items || [];
		if (suggestState?.kind === "slash") updateSuggest();
	} else if (data.type === "metadata") {
		applyMetadata(data);
	} else if (data.type === "artifactPublished") {
		artifactCard(data.artifact);
	} else if (data.type === "artifactStates") {
		applyArtifactStates(data.items);
	} else if (data.type === "canvasMade") {
		canvasMadeCard(data);
	} else if (data.type === "artifactPublishResult") {
		const record = artifactCards.get(String(data.artifactId || ""));
		if (data.ok && data.artifact) {
			const local = settleCanvasPublish(String(data.artifact.path || ""), true);
			artifactCard(data.artifact, local, true);
		} else if (!data.ok) settleCanvasPublish("", false);
		if (!(data.ok && data.artifact) && record) {
			setArtifactCardState(record, { changed: true });
		}
		if (!data.ok)
			setBanner(data.error || "Couldn't publish the update. Try again.");
	} else if (data.type === "attachments") {
		renderAttachments(data.items, data.failures);
	} else if (data.type === "insertComposerText") {
		insertIntoPrompt(String(data.text ?? ""));
	} else if (data.type === "images") {
		renderImages(data.items);
	} else if (data.type === "restoreDraft") {
		if (data.draftId) document.body.dataset.draftId = data.draftId;
		if (typeof data.text === "string") prompt.value = data.text;
		if (isChatMode(data.mode)) mode.value = normalizeChatMode(data.mode);
		applyModeColor();
		autoGrowPrompt();
		saveState();
	} else if (data.type === "focus") {
		prompt.focus();
	} else if (data.type === "planSaved") {
		showActionBanner(`Plan saved to ${data.path}`, [
			{
				label: "Implement the plan",
				primary: true,
				onClick: () => {
					vscode.postMessage({ type: "switchMode", mode: "Agent" });
					prompt.value = "Implement the plan above.";
					autoGrowPrompt();
					prompt.focus();
				},
			},
			{
				label: "Open plan file",
				onClick: () => vscode.postMessage({ type: "openPlanFile" }),
			},
		]);
	} else if (data.type === "modeChanged") {
		if (isChatMode(data.mode)) {
			mode.value = normalizeChatMode(data.mode);
			applyModeColor();
		}
	} else if (data.type === "openSearch") {
		openThreadSearch();
	} else if (data.type === "rememberSelection") {
		rememberSelection();
	} else if (data.type === "revealStep") {
		revealStep(data.requestId);
	} else if (data.type === "chatActionsMenu") {
		openChatActionsMenu(data.items);
	} else if (data.type === "cityChip") {
		cityPlace.data = data;
		applyCityChip();
	} else if (data.type === "workLocationChip") {
		workLocation.chip = data;
		applyWorkLocationChip();
	} else if (data.type === "workLocationPicker") {
		workLocation.picker = data;
		if (!workLocation.touched && !data.location)
			workLocation.form = formFromChoice(data.choice);
		if (workLocation.open) renderWorkLocationPopover();
	} else if (data.type === "openWorkLocationPicker") {
		openWorkLocationPopover();
	} else if (data.type === "workLocationError") {
		// The daemon rejected the chosen worktree name: show it next to the field.
		workLocation.error = String(data.text || "");
		if (!workLocation.open) openWorkLocationPopover();
		// A rejected first-send name belongs in the New view; a rename in Home.
		workLocation.view = workLocation.picker?.location ? "home" : "new";
		renderWorkLocationPopover();
	} else if (data.type === "contextSuggestions") {
		if (
			suggestState?.kind === "mentionQuery" &&
			suggestState.requestId === data.requestId
		) {
			suggestState.items = contextLabels(data.items).map((label, index) => ({
				label: `${label.kind} · ${label.path}`,
				description: contextTitle(data.items[index]),
				attachment: data.items[index],
			}));
			suggestState.activeIndex = 0;
			suggestState.emptyLabel = "No context matched";
			renderSuggestList();
		}
	}
});

renderPermissionChip();
renderModelChip();
updateThreadState();
saveState();
vscode.postMessage({ type: "ready", mode: mode.value });
