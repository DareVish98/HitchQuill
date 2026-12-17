import { modelDisplayName, renderMarkdown } from "./chat-ui.mjs";
import { installDismissibleMenus } from "./dismissible-menus.mjs";
import {
	actionSessionId,
	balancedGrid,
	countTool,
	dropZoneLabel,
	excerptParts,
	focusTileMessage,
	gridLayoutState,
	itemIdFor,
	liveClock,
	minimumTileSize,
	orchestrationTileIds,
	outerDropZone,
	pickerSections,
	questionFromEvent,
	questionOptions,
	resolveTileId,
	resolveTileIds,
	restoreGridLayout,
	tileAliases,
	tileDropZone,
	tilePill,
	worklogTags,
} from "./grid-ui.mjs";
import { iconSvg } from "./icons.mjs";
import { mountInlineConfirm } from "./inline-confirm.mjs";
import {
	changesLabel,
	chatPhase,
	collectTileIds,
	dockShare,
	dotState,
	formatRelativeLong,
	insertTileLeaf,
	keyboardTargetIndex,
	moveTileLeaf,
	moveTileToEdge,
	needsYou,
	normalizeLayoutPresets,
	pendingDiff,
	phaseLabel,
	pruneTile,
	removeTileLeaf,
	resizePair,
	routeAgentEvent,
} from "./multi-chat-ui.mjs";
import { installUiSnapshot } from "./ui-snapshot.mjs";

// The Grid: the multi-agent workspace editor tab ("Grid · N"). Live chat
// tiles you split, dock, resize and rearrange; each tile shows what its chat
// is doing and takes approvals, answers and steering inline. Opening an
// orchestration fills the grid with its parent and child chats.

// Acquired once by an inline script in the page's <head> (before this module
// loads) so it can also wire up a window-level error/unhandledrejection
// reporter — acquireVsCodeApi() throws if called a second time, so this
// module reuses that instance rather than calling it again itself.
const vscode = window.__hitchquillVsCodeApi;
installUiSnapshot(vscode);
mountInlineConfirm(vscode);

// ---------------------------------------------------------------- scaffold
// The page is only the grid. Older host markup (board header, layout
// switcher, lanes, orchestration list) is dropped so a stale host page
// still renders the grid alone.
for (const node of document.querySelectorAll(
	".board-top, .board-bar, #lanes, #orchestrations",
))
	node.remove();
document.body.dataset.layout = "grid";
const grid = ensure("main", "grid", (node) => {
	node.setAttribute("aria-label", "Visible HitchQuill agents");
	document.body.prepend(node);
});
grid.hidden = false;
const picker = ensure("dialog", "picker", (node) => {
	node.innerHTML =
		'<form method="dialog"><h2></h2><div id="choices"></div><div class="dialog-actions"><button type="button" class="t-btn t-ghost" value="cancel">Cancel</button><button type="button" id="apply" class="t-btn t-primary" value="default">Add</button></div></form>';
	document.body.append(node);
});
const pickerHeading = picker.querySelector("h2");
if (pickerHeading) {
	pickerHeading.textContent = "Add chats to the grid";
	pickerHeading.id ||= "pickerTitle";
	picker.setAttribute("aria-labelledby", pickerHeading.id);
}
picker
	.querySelector('button[value="cancel"]')
	?.addEventListener("click", () => picker.close());
const choices = document.getElementById("choices");
choices.setAttribute("role", "group");
choices.setAttribute("aria-label", "Chats you can add");
// Older host markup has no search field or status line; add them.
const pickerSearch =
	document.getElementById("pickerSearch") ||
	(() => {
		const input = document.createElement("input");
		input.id = "pickerSearch";
		input.className = "picker-search";
		input.type = "search";
		input.placeholder = "Search chats and folders…";
		input.setAttribute("aria-label", "Search chats and folders");
		input.setAttribute("aria-controls", "choices");
		input.autocomplete = "off";
		input.spellcheck = false;
		choices.before(input);
		return input;
	})();
const pickerStatus =
	document.getElementById("pickerStatus") ||
	(() => {
		const status = document.createElement("p");
		status.id = "pickerStatus";
		status.className = "picker-status";
		status.setAttribute("role", "status");
		status.setAttribute("aria-live", "polite");
		choices.after(status);
		return status;
	})();
const applyButton = document.getElementById("apply");
const announcer = ensure("div", "announcer", (node) => {
	node.className = "t-visually-hidden";
	node.setAttribute("role", "status");
	node.setAttribute("aria-live", "polite");
	document.body.append(node);
});

function ensure(tag, id, create) {
	const existing = document.getElementById(id);
	if (existing) return existing;
	const node = document.createElement(tag);
	node.id = id;
	create(node);
	return node;
}

installDismissibleMenus(".action-menu");
const MAXIMIZE_KEY = /Mac|iPhone|iPad/.test(navigator.platform)
	? "⌘⇧M"
	: "Ctrl+Shift+M";

// ------------------------------------------------------------------- state
const saved = vscode.getState() || {};
let items = [];
let orchestrations = [];
let folders = [];
let snapshotReceived = false;
let tile = saved.tile || null;
let maximizedId = saved.maximizedId;
let focusedId = saved.focusedId;
let presets = saved.presets || [];
// Docked tile id → its chat's session id (see restoreGridLayout).
let aliases = saved.aliases || {};
let selectedPreset = "";
// Set once the user changes the layout; until then the first snapshot's
// saved layout (the host's copy) replaces this webview's own state.
let selectionInitialized = false;
// The restored layout settles (missing chats pruned) only against a snapshot
// that includes the daemon's sessions. Until then tiles that are not loaded
// yet stay in the layout instead of being dropped (an empty grid after a
// relaunch).
let layoutSettled = false;
let pendingOrchestrationId = null;
let lastCount = -1;
let lastFocusMessage = "";
// Live per-chat details the snapshot does not carry: a run's tool tally,
// when its current step started, and an open clarification's options.
const live = new Map();
// Unsent steering text survives re-renders.
const drafts = new Map();
// Set on dragstart / cleared on dragend — lets drop-zone highlighting tell
// "hovering the tile you're currently dragging" apart from "hovering a
// different tile", which dataTransfer.getData() can't do during dragover
// (browsers only expose the payload itself at drop time).
let draggingId = null;
// The outer-edge preview for docking a chat along a whole side of the grid
// (as opposed to the per-tile zones, which split one tile). It lives on
// <body>, fixed over the grid's visible box, so it stays put while the grid
// scrolls.
const workspaceOverlay = document.createElement("div");
workspaceOverlay.id = "workspace-drop-overlay";
workspaceOverlay.setAttribute("aria-hidden", "true");
for (const zone of ["top", "bottom", "left", "right"]) {
	const zoneEl = document.createElement("div");
	zoneEl.className = `workspace-drop-zone zone-${zone}`;
	zoneEl.append(element("span", "zone-label", dropZoneLabel(zone, true)));
	workspaceOverlay.append(zoneEl);
}
document.body.append(workspaceOverlay);

function outerZoneFromEvent(event) {
	// A maximised tile has nowhere to push anything else to.
	if (!tile || maximizedId) return null;
	return outerDropZone(
		grid.getBoundingClientRect(),
		event.clientX,
		event.clientY,
	);
}

function showWorkspaceZone(zone) {
	const rect = grid.getBoundingClientRect();
	Object.assign(workspaceOverlay.style, {
		left: `${rect.left}px`,
		top: `${rect.top}px`,
		width: `${rect.width}px`,
		height: `${rect.height}px`,
	});
	workspaceOverlay.style.setProperty(
		"--dock-share",
		`${Math.round(dockShare(tile) * 100)}%`,
	);
	workspaceOverlay.classList.add("active");
	for (const zoneEl of workspaceOverlay.children) {
		zoneEl.classList.toggle(
			"active",
			zoneEl.classList.contains(`zone-${zone}`),
		);
	}
}

function hideWorkspaceZone() {
	workspaceOverlay.classList.remove("active");
	for (const zoneEl of workspaceOverlay.children)
		zoneEl.classList.remove("active");
}

// Electron/webview drag-and-drop occasionally never fires "drop" or
// "dragend" at all when a drag is released outside a tracked element (known
// flakiness in this environment, not something a single event-listener fix
// resolves) — without this, any drag-over highlight (grid-edge zone or
// per-tile quadrant zone) that was showing right before that happens gets
// stuck on screen permanently. dragover fires continuously (tens of ms
// apart) for a drag that's genuinely still in progress, so `lastDragOverAt`
// going stale means the drag ended without a drop/dragend ever reaching
// us — clear every highlight.
//
// This only applies to native HTML5 DnD (the cross-webview sidebar drag,
// and the per-tile "attach as context" drop target) — `lastDragOverAt` is
// only ever refreshed by those handlers. The in-grid rearrange drag
// (startCardDrag, below) uses Pointer Capture instead and reuses the same
// highlight classes without touching `lastDragOverAt` at all, since it
// doesn't need this recovery mechanism — pointerup/pointercancel/blur
// already guarantee its own cleanup. Without the `draggingId` guard, this
// watchdog would misread that as a stuck native drag and rip the highlight
// out from under a perfectly healthy pointer-capture gesture.
let lastDragOverAt = 0;
setInterval(() => {
	if (draggingId) return;
	if (!lastDragOverAt || Date.now() - lastDragOverAt < 400) return;
	const stillHighlighted =
		grid.classList.contains("drop-target") ||
		workspaceOverlay.classList.contains("active") ||
		document.querySelector(".tile-leaf.drag-over");
	if (stillHighlighted) clearAllDragHighlights();
}, 300);
let previousLeafIds = new Set();

function findParentSplit(node, id) {
	if (!node || node.type === "leaf") return null;
	const index = node.children.findIndex(
		(child) => child.type === "leaf" && child.id === id,
	);
	if (index !== -1) return { node, index };
	for (const child of node.children) {
		const found = findParentSplit(child, id);
		if (found) return found;
	}
	return null;
}

function closeLeaf(id) {
	const wasFocused = focusedId === id;
	const order = collectTileIds(tile);
	const neighbour =
		order[order.indexOf(id) + 1] ?? order[order.indexOf(id) - 1];
	const done = () => {
		tile = removeTileLeaf(tile, id);
		if (wasFocused) focusedId = neighbour;
		save();
		render();
		if (wasFocused) focusTileElement(neighbour);
	};
	if (maximizedId === id) {
		maximizedId = undefined;
		done();
		return;
	}
	const wrapper = leafElement(id);
	if (!wrapper) {
		done();
		return;
	}
	const parent = findParentSplit(tile, id);
	if (parent) {
		const { node, index } = parent;
		const removedSize = node.sizes[index];
		const remaining = node.sizes.length - 1;
		const newSizes = node.sizes.map((size, i) =>
			i === index ? 0 : size + removedSize / remaining,
		);
		const panes = [...wrapper.parentElement.children].filter(
			(el) => !el.classList.contains("tile-resizer"),
		);
		panes.forEach((pane, i) => {
			pane.style.flex = `${newSizes[i]} 1 0%`;
		});
		node.sizes = newSizes;
	}
	let finished = false;
	const finish = () => {
		if (finished) return;
		finished = true;
		done();
	};
	requestAnimationFrame(() => wrapper.classList.add("closing"));
	wrapper.addEventListener("transitionend", finish, { once: true });
	setTimeout(finish, 260);
}

function leafElement(id) {
	return id
		? grid.querySelector(`.tile-leaf[data-session-id="${CSS.escape(id)}"]`)
		: null;
}

function updateLeafCard(id) {
	const wrapper = leafElement(id);
	const item = items.find((candidate) => candidate.id === id);
	if (!wrapper || !item) return false;
	const oldCard = wrapper.querySelector(".tile");
	const hadFocus = oldCard?.contains(document.activeElement);
	const focusKey = document.activeElement?.dataset?.focusKey;
	const newCard = agentCard(item);
	if (oldCard) wrapper.replaceChild(newCard, oldCard);
	else wrapper.prepend(newCard);
	if (hadFocus)
		(
			(focusKey &&
				newCard.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`)) ||
			newCard
		).focus({ preventScroll: true });
	wrapper.classList.toggle("requires-action", requiresAction(item));
	return true;
}

function save() {
	clearTimeout(save.timer);
	const state = gridLayoutState(
		{ tile, maximizedId, focusedId, presets },
		items,
		aliases,
	);
	aliases = state.aliases;
	vscode.setState(state);
	vscode.postMessage({ type: "state", ...state });
	postCount();
}

/** Focus moves often; persist it without a host write per keystroke. */
function scheduleSave() {
	clearTimeout(save.timer);
	save.timer = setTimeout(save, 400);
}

/** The host titles the editor tab "Grid · N" from this. */
function postCount() {
	const ids = collectTileIds(
		pruneTile(
			tile,
			items.map((item) => item.id),
		),
	);
	if (!snapshotReceived || ids.length === lastCount) return;
	lastCount = ids.length;
	const byId = new Map(items.map((item) => [item.id, item]));
	vscode.postMessage({
		type: "gridCount",
		count: ids.length,
		waiting: ids.filter((id) => needsYou(byId.get(id) || {})).length,
	});
}

function hasChatPayload(event) {
	return [...(event.dataTransfer?.types || [])].includes(
		"application/x-hitchquill-chat",
	);
}

function readChatPayload(event) {
	return event.dataTransfer?.getData("application/x-hitchquill-chat") || "";
}

function dockChat(rawId) {
	const id = itemIdFor(items, rawId) || rawId;
	if (!id) return;
	tile = insertTileLeaf(tile, id);
	selectionInitialized = true;
	focusedId = id;
	save();
	render();
}

// One drop target for the whole grid: the empty grid takes a drop anywhere;
// otherwise the outer edges dock along that side, a tile's edges split that
// tile, and a tile's centre attaches the chat to it as context. Gutters
// between tiles still accept the drag, so the cursor never flickers to
// "no drop" while crossing them.
grid.addEventListener("dragover", (event) => {
	if (!hasChatPayload(event)) return;
	event.preventDefault();
	event.dataTransfer.dropEffect = "copy";
	lastDragOverAt = Date.now();
	if (!tile) {
		grid.classList.add("drop-target");
		return;
	}
	showDropTarget(dropTargetAt(event.clientX, event.clientY, draggingId));
});
grid.addEventListener("dragleave", (event) => {
	if (grid.contains(event.relatedTarget)) return;
	clearAllDragHighlights();
});
grid.addEventListener("drop", (event) => {
	if (!hasChatPayload(event)) return;
	event.preventDefault();
	const sourceId = readChatPayload(event);
	const target = tile
		? dropTargetAt(event.clientX, event.clientY, itemIdFor(items, sourceId))
		: null;
	clearAllDragHighlights();
	if (!tile) dockChat(sourceId);
	else if (target)
		performDock(sourceId, target.itemId, target.zone, target.isOuterEdge);
});

// The HTML5 DnD spec requires *both* dragenter and dragover to have their
// default prevented for an element to be treated as a valid drop target.
// Dragging out past the window's edge and back in fires a fresh dragenter
// on re-entry; if nothing prevents its default, Chromium can decide the
// page isn't accepting the drop at all. One document-level listener
// re-arms the whole page on every dragenter.
document.addEventListener("dragenter", (event) => {
	if (!hasChatPayload(event)) return;
	event.preventDefault();
});
document.addEventListener("dragend", clearAllDragHighlights);
document.addEventListener("drop", clearAllDragHighlights, { capture: true });
function clearAllDragHighlights() {
	grid.classList.remove("drop-target");
	clearCardDragHighlights();
}

function requiresAction(item) {
	return Boolean(item && (needsYou(item) || pendingDiff(item)));
}

// ------------------------------------------------------------------ render

function render() {
	const keepFocus = grid.contains(document.activeElement);
	const focusKey = document.activeElement?.dataset?.focusKey;
	grid.replaceChildren();
	const availableIds = items.map((item) => item.id);
	// Tiles follow their chat's current id; only a settled layout drops the
	// tiles of chats that are gone (see layoutSettled).
	tile = resolveTileIds(tile, items, aliases);
	maximizedId = resolveTileId(items, aliases, maximizedId);
	focusedId = resolveTileId(items, aliases, focusedId);
	const shown = pruneTile(tile, availableIds);
	if (layoutSettled) {
		tile = shown;
		aliases = tileAliases(tile, items, aliases);
	}
	document.body.classList.toggle("grid-empty", !shown);
	if (layoutSettled && maximizedId && !availableIds.includes(maximizedId)) {
		maximizedId = undefined;
	}
	if (!shown) {
		previousLeafIds = new Set();
		if (layoutSettled) focusedId = undefined;
		grid.append(emptyState());
		postCount();
		postFocus();
		return;
	}
	const ids = collectTileIds(shown);
	if (layoutSettled && !ids.includes(focusedId)) focusedId = ids[0];
	const byId = new Map(items.map((item) => [item.id, item]));
	const showMaximized = maximizedId && byId.has(maximizedId);
	const currentIds = showMaximized ? [maximizedId] : ids;
	const newIds = new Set(currentIds.filter((id) => !previousLeafIds.has(id)));
	if (showMaximized) {
		grid.append(
			applyMinimumSize(
				buildLeaf({ type: "leaf", id: maximizedId }, byId, newIds),
				{ type: "leaf", id: maximizedId },
			),
		);
	} else {
		grid.append(buildNode(shown, byId, newIds));
	}
	previousLeafIds = new Set(currentIds);
	postCount();
	postFocus();
	if (keepFocus) {
		const card = leafElement(focusedId)?.querySelector(".tile");
		(
			(focusKey &&
				card?.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`)) ||
			card
		)?.focus({ preventScroll: true });
	}
}

function emptyState() {
	const empty = element("section", "empty");
	if (!snapshotReceived || (!layoutSettled && tile)) {
		empty.append(
			element(
				"p",
				"",
				snapshotReceived ? "Restoring the grid…" : "Loading the grid…",
			),
		);
		empty.setAttribute("role", "status");
		return empty;
	}
	empty.append(
		element(
			"p",
			"",
			"No chats on the grid. Drag one in from Chats, or add a few to watch side by side.",
		),
	);
	const actions = element("div", "row empty-actions");
	const choose = element("button", "t-btn t-primary", "Add chats");
	choose.id = "empty-select";
	choose.type = "button";
	choose.addEventListener("click", showPicker);
	const create = element("button", "t-btn", "New chat");
	create.type = "button";
	create.addEventListener("click", () => vscode.postMessage({ type: "new" }));
	actions.append(choose, create);
	empty.append(actions);
	// Saved layouts load straight into an empty grid.
	if (presets.length) {
		const select = document.createElement("select");
		select.id = "empty-preset";
		select.className = "preset-select";
		select.setAttribute("aria-label", "Load a saved layout");
		select.append(new Option("Load a saved layout…", ""));
		for (const preset of presets)
			select.append(new Option(preset.name, preset.id));
		select.addEventListener("change", () => {
			if (select.value) applyPreset(select.value);
		});
		empty.append(select);
	}
	return empty;
}

function element(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function iconButton(name, label, onClick, className = "") {
	const node = element("button", `t-icon-btn ${className}`.trim());
	node.type = "button";
	node.innerHTML = iconSvg(name, { size: "sm" });
	node.setAttribute("aria-label", label);
	node.title = label;
	if (onClick)
		node.addEventListener("click", (event) => {
			event.stopPropagation();
			onClick(event);
		});
	return node;
}

function folderLabel(item) {
	const folder = folders.find((candidate) => candidate.id === item.folderId);
	return folder?.name || "Unfiled";
}

function modeLabel(item) {
	const mode = String(item.mode || "agent").toLowerCase();
	if (["agent", "background", "default"].includes(mode)) return "";
	return `${mode.charAt(0).toUpperCase()}${mode.slice(1)} mode`;
}

function cleanPreview(text = "") {
	return String(text)
		.replace(/[`*_#>]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** The latest answer excerpt, with `code` runs kept as code. */
function excerpt(text, className = "ans") {
	const node = element("div", className);
	for (const part of excerptParts(text))
		node.append(part.code ? element("code", "", part.text) : part.text);
	return node;
}

/** "+18 −9" spans for a chat's line totals; none when nothing changed. */
function lineStats(changes) {
	if (!changes?.added && !changes?.deleted) return [];
	const number = new Intl.NumberFormat();
	const added = element("span", "add", `+${number.format(changes.added || 0)}`);
	const deleted = element(
		"span",
		"del",
		`−${number.format(changes.deleted || 0)}`,
	);
	added.title = `${number.format(changes.added || 0)} lines added`;
	deleted.title = `${number.format(changes.deleted || 0)} lines removed`;
	return [added, deleted];
}

function menuItem(label, onClick, className = "") {
	const node = element("button", className, label);
	node.type = "button";
	node.setAttribute("role", "menuitem");
	node.addEventListener("click", () => onClick());
	return node;
}

function post(type, sessionId, details = {}) {
	vscode.postMessage({ type, sessionId, ...details });
}

function approvalCommand(item) {
	if (item.approval?.command) return item.approval.command;
	const ask = item.ask || "";
	return ask.startsWith("Approve: ") ? ask.slice(9) : "";
}

function approvalIdentity(item) {
	return {
		runId: item.approval.runId,
		requestId: item.approval.requestId,
	};
}

function decideApproval(item, approved, approvalChoice) {
	post("approval", actionSessionId(item), {
		...approvalIdentity(item),
		approved,
		approvalChoice,
	});
	announce(
		`${approved ? "Allowed" : "Denied"} ${approvalCommand(item) || "the request"} in ${item.title}`,
	);
}

function worktreeOf(item) {
	if (typeof item.worktreePath === "string") return item.worktreePath;
	const id = actionSessionId(item);
	for (const orchestration of orchestrations)
		for (const child of orchestration.children || [])
			if (child.id === id && typeof child.worktreePath === "string")
				return child.worktreePath;
	return "";
}

function inOrchestration(item) {
	const id = actionSessionId(item);
	return orchestrations.some(
		(orchestration) =>
			orchestration.parentSessionId === id ||
			(orchestration.children || []).some((child) => child.id === id),
	);
}

// --------------------------------------------------------------- menus

/** Every tile action, then the grid's own actions. */
function overflowMenu(item) {
	const menu = element("details", "action-menu card-menu");
	const summary = element("summary", "t-icon-btn");
	summary.innerHTML = iconSvg("more", { size: "sm" });
	summary.setAttribute("aria-label", `More actions for ${item.title}`);
	summary.title = "More actions";
	const list = element("div", "t-menu menu action-menu-items");
	list.setAttribute("role", "menu");
	const live = ["running", "approval", "question"].includes(chatPhase(item));
	const entries = [];
	if (item.subagent) {
		if (item.parentSessionId)
			entries.push(
				menuItem("View parent chat", () => post("open", item.parentSessionId)),
			);
		entries.push(menuItem("Refresh details", () => post("refresh", item.id)));
		if (live)
			entries.push(
				menuItem("Interrupt", () => post("cancelSubagent", item.id), "danger"),
			);
	} else {
		entries.push(
			menuItem("Open", () => post("open", item.id)),
			menuItem("Open to the side", () => post("side", item.id)),
			menuItem("Split right", () => post("splitRight", item.id)),
			menuItem("Split down", () => post("splitDown", item.id)),
			menuItem("Keep chat editor open", () => post("dock", item.id)),
			menuItem("Restore chat editor", () => post("restore", item.id)),
			menuItem("Rename…", () => post("renameChat", item.sessionId || item.id)),
		);
		if (item.parentSessionId && !item.draft)
			entries.push(
				menuItem("View parent chat", () => post("open", item.parentSessionId)),
			);
		if (item.approval) {
			const choices = item.approval.choices || [];
			if (choices.includes("always"))
				entries.push(
					menuItem("Always allow", () => decideApproval(item, true, "always")),
				);
			if (choices.includes("sandbox"))
				entries.push(
					menuItem("Allow in sandbox", () =>
						decideApproval(item, true, "sandbox"),
					),
				);
		}
		if (pendingDiff(item)) {
			const identity = {
				runId: item.diff.runId,
				requestId: item.diff.requestId,
			};
			entries.push(
				menuItem(`Preview diff · ${item.diff.path}`, () =>
					post("previewDiff", actionSessionId(item), identity),
				),
				menuItem("Apply diff", () =>
					post("applyDiff", actionSessionId(item), identity),
				),
				menuItem("Reject diff", () =>
					post("rejectDiff", actionSessionId(item), identity),
				),
			);
		}
		for (const queued of item.queueItems || [])
			entries.push(
				menuItem(
					`Remove queued: ${cleanPreview(queued.prompt).slice(0, 48)}`,
					() =>
						post("removeQueued", actionSessionId(item), {
							messageId: queued.id,
						}),
				),
			);
		if (!item.draft)
			entries.push(
				menuItem("Plan tests", () => post("verify", actionSessionId(item))),
			);
		if (inOrchestration(item))
			entries.push(
				menuItem("Review child changes", () =>
					vscode.postMessage({ type: "reviewWorktrees" }),
				),
			);
		if (chatPhase(item) === "failed" && !item.dismissed)
			entries.push(
				menuItem("Dismiss failure", () =>
					vscode.postMessage({
						type: "dismissFailures",
						ids: [item.sessionId || item.id],
					}),
				),
			);
		if (live && !item.draft)
			entries.push(
				menuItem(
					"Interrupt",
					() => post("interrupt", actionSessionId(item)),
					"danger",
				),
			);
		entries.push(
			menuItem("Delete chat", () => post("delete", item.id), "danger"),
		);
	}
	const maximize = menuItem(
		maximizedId === item.id ? "Restore tile" : "Maximise tile",
		() => toggleMaximize(item.id),
	);
	const shortcut = element("kbd", "", MAXIMIZE_KEY);
	shortcut.setAttribute("aria-hidden", "true");
	maximize.append(shortcut);
	entries.push(
		maximize,
		menuItem("Close tile", () => closeLeaf(item.id)),
	);
	list.append(...entries, gridActionsGroup());
	menu.append(summary, list);
	placeMenuOnOpen(menu, list);
	return menu;
}

/** Grid-wide actions, shared by every tile's menu. */
function gridActionsGroup() {
	const group = element("div", "menu-group");
	group.setAttribute("role", "group");
	group.setAttribute("aria-label", "Grid");
	group.append(
		menuItem("Add chats…", showPicker),
		menuItem("New chat", () => vscode.postMessage({ type: "new" })),
		menuItem("New orchestration", () =>
			vscode.postMessage({ type: "newOrchestration" }),
		),
		menuItem("Balance tiles", balanceTiles),
		presetControls(),
		menuItem("Open Library", () => vscode.postMessage({ type: "library" })),
		menuItem("Chat Navigator", () =>
			vscode.postMessage({ type: "openNavigator" }),
		),
		menuItem("Refresh", () => vscode.postMessage({ type: "refresh" })),
	);
	return group;
}

function presetControls() {
	const wrap = element("div", "preset-controls");
	const label = element("label", "", "Layout presets");
	const id = `preset-${Math.random().toString(36).slice(2, 8)}`;
	label.htmlFor = id;
	const select = document.createElement("select");
	select.id = id;
	select.className = "preset-select";
	select.setAttribute("aria-label", "Saved layout");
	select.append(new Option("Current layout", ""));
	for (const preset of presets)
		select.append(new Option(preset.name, preset.id));
	select.value = presets.some((preset) => preset.id === selectedPreset)
		? selectedPreset
		: "";
	select.addEventListener("change", () => {
		selectedPreset = select.value;
		if (select.value) applyPreset(select.value);
	});
	const row = element("div", "preset-row");
	const saveButton = element("button", "", "Save layout");
	saveButton.type = "button";
	saveButton.setAttribute("role", "menuitem");
	saveButton.addEventListener("click", savePreset);
	const deleteButton = element("button", "danger", "Delete layout");
	deleteButton.type = "button";
	deleteButton.setAttribute("role", "menuitem");
	deleteButton.disabled = !select.value;
	deleteButton.addEventListener("click", () => deletePreset(select.value));
	row.append(saveButton, deleteButton);
	wrap.append(label, select, row);
	return wrap;
}

/** Menus open above or below their button, whichever has room. */
function placeMenuOnOpen(menu, list) {
	menu.addEventListener("toggle", () => {
		if (!menu.open) return;
		const anchor = menu.querySelector("summary").getBoundingClientRect();
		list.style.position = "fixed";
		list.style.maxHeight = "";
		const height = Math.min(list.scrollHeight, window.innerHeight - 16);
		const below = window.innerHeight - anchor.bottom - 8;
		const top =
			below >= height || below >= anchor.top
				? anchor.bottom + 4
				: Math.max(8, anchor.top - 4 - height);
		list.style.top = `${top}px`;
		list.style.maxHeight = `${window.innerHeight - top - 8}px`;
		const width = list.offsetWidth;
		list.style.left = `${Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8))}px`;
	});
}

// ---------------------------------------------------------------- layout

/** Every pane keeps the room its tiles need (TILE_MIN each); when the grid
 * is smaller than that the grid scrolls, so the layout is never reflowed. */
function applyMinimumSize(element, node) {
	const min = minimumTileSize(node);
	element.style.minWidth = `${min.width}px`;
	element.style.minHeight = `${min.height}px`;
	return element;
}

function buildNode(node, byId, newIds) {
	return applyMinimumSize(buildPane(node, byId, newIds), node);
}

function buildPane(node, byId, newIds) {
	if (node.type === "leaf") return buildLeaf(node, byId, newIds);
	const container = document.createElement("div");
	container.className = `tile-split dir-${node.dir}`;
	node.children.forEach((child, index) => {
		const size = node.sizes[index] ?? 1 / node.children.length;
		const pane = buildNode(child, byId, newIds);
		pane.style.flex = `${size} 1 0%`;
		container.append(pane);
		if (index < node.children.length - 1) {
			const resizer = document.createElement("div");
			resizer.className = `tile-resizer dir-${node.dir}`;
			resizer.tabIndex = 0;
			resizer.setAttribute("role", "separator");
			resizer.setAttribute(
				"aria-orientation",
				node.dir === "row" ? "vertical" : "horizontal",
			);
			resizer.setAttribute(
				"aria-label",
				"Resize adjacent tiles. Arrow keys resize, double-click balances.",
			);
			resizer.setAttribute(
				"aria-valuenow",
				String(Math.round((node.sizes[index] ?? 0.5) * 100)),
			);
			resizer.title = "Drag to resize, double-click to balance";
			resizer.append(element("span", "grip"));
			resizer.addEventListener("mousedown", (event) =>
				startResize(event, node, index, container),
			);
			resizer.addEventListener("dblclick", balanceTiles);
			resizer.addEventListener("keydown", (event) => {
				const decrement = event.key === "ArrowLeft" || event.key === "ArrowUp";
				const increment =
					event.key === "ArrowRight" || event.key === "ArrowDown";
				if (!decrement && !increment) return;
				event.preventDefault();
				const [before, after] = resizePair(
					node.sizes[index],
					node.sizes[index + 1],
					decrement ? -0.05 : 0.05,
				);
				node.sizes[index] = before;
				node.sizes[index + 1] = after;
				save();
				render();
				requestAnimationFrame(() => {
					const separators = grid.querySelectorAll('[role="separator"]');
					separators[Math.min(index, separators.length - 1)]?.focus();
				});
			});
			container.append(resizer);
		}
	});
	return container;
}

function startResize(event, splitNode, index, container) {
	event.preventDefault();
	const panes = [...container.children].filter(
		(el) => !el.classList.contains("tile-resizer"),
	);
	const before = panes[index];
	const after = panes[index + 1];
	const isRow = splitNode.dir === "row";
	const rect = container.getBoundingClientRect();
	const containerSize = isRow ? rect.width : rect.height;
	const startPos = isRow ? event.clientX : event.clientY;
	const startBefore = splitNode.sizes[index];
	const startAfter = splitNode.sizes[index + 1];
	const pairTotal = startBefore + startAfter;
	// Neither side shrinks below the room its own tiles need.
	const minimum = (pane) =>
		(Number.parseFloat(isRow ? pane.style.minWidth : pane.style.minHeight) ||
			0) / Math.max(1, containerSize);
	const minBefore = Math.min(minimum(before), pairTotal / 2);
	const minAfter = Math.min(minimum(after), pairTotal / 2);
	document.body.classList.add(isRow ? "resizing-col" : "resizing-row");
	function onMove(moveEvent) {
		const pos = isRow ? moveEvent.clientX : moveEvent.clientY;
		const delta = (pos - startPos) / containerSize;
		const newBefore = Math.min(
			Math.max(startBefore + delta, minBefore),
			pairTotal - minAfter,
		);
		const newAfter = pairTotal - newBefore;
		before.style.flex = `${newBefore} 1 0%`;
		after.style.flex = `${newAfter} 1 0%`;
		splitNode.sizes[index] = newBefore;
		splitNode.sizes[index + 1] = newAfter;
	}
	function onUp() {
		document.removeEventListener("mousemove", onMove);
		document.removeEventListener("mouseup", onUp);
		document.body.classList.remove("resizing-col", "resizing-row");
		save();
	}
	document.addEventListener("mousemove", onMove);
	document.addEventListener("mouseup", onUp);
}

/** Where a drag at (x, y) would land: an outer edge of the grid, an edge or
 * the centre of a tile, or nowhere (over the dragged tile itself). */
function dropTargetAt(x, y, sourceId) {
	const outer = outerZoneFromEvent({ clientX: x, clientY: y });
	if (outer) return { itemId: null, zone: outer, isOuterEdge: true };
	const wrapper = document.elementFromPoint(x, y)?.closest?.(".tile-leaf");
	const itemId = wrapper?.dataset.sessionId;
	if (!wrapper || !itemId || itemId === sourceId) return null;
	return {
		itemId,
		zone: tileDropZone(wrapper.getBoundingClientRect(), x, y),
		isOuterEdge: false,
		wrapper,
	};
}

function showDropTarget(target) {
	clearCardDragHighlights();
	if (!target) return;
	if (target.isOuterEdge) {
		showWorkspaceZone(target.zone);
		return;
	}
	target.wrapper.classList.add("drag-over");
	target.wrapper
		.querySelector(`.tile-drop-overlay .zone-${target.zone}`)
		?.classList.add("active");
}

// Shared by both drag mechanisms below: native HTML5 DnD (a chat dragged in
// from a different webview, e.g. the Chats sidebar — there is no way to
// track a mouse gesture across separate webview documents) and the custom
// pointer-based drag for rearranging a tile already in this grid.
function performDock(sourceId, targetId, zone, isOuterEdge) {
	const source = itemIdFor(items, sourceId) || sourceId;
	if (!source || source === targetId) return;
	if (isOuterEdge) {
		tile = moveTileToEdge(tile, source, zone);
		maximizedId = undefined;
		selectionInitialized = true;
		focusedId = source;
		save();
		render();
		return;
	}
	if (zone === "center") {
		vscode.postMessage({ type: "attachChat", sessionId: targetId, sourceId });
		return;
	}
	tile = moveTileLeaf(tile, targetId, zone, source);
	maximizedId = undefined;
	selectionInitialized = true;
	focusedId = source;
	save();
	render();
}

// Custom pointer-based dragging for repositioning a tile already in this
// grid — deliberately NOT native HTML5 drag-and-drop. Native DnD hands the
// drag session to the OS; if the pointer leaves the application window
// entirely and comes back, Chromium can fail to resume delivering
// dragover/drop to this (sandboxed, nested) webview at all.
//
// Pointer capture keeps the header receiving that pointer's move/up/cancel
// events for the rest of the gesture regardless of where the cursor ends up,
// guaranteeing we always hear about the release.
let dragGhost = null;

function startCardDrag(event, sourceId) {
	if (event.button !== 0) return;
	const handle = event.currentTarget;
	const pointerId = event.pointerId;
	const startX = event.clientX;
	const startY = event.clientY;
	let started = false;
	let hoverTarget = null; // { itemId, zone, isOuterEdge } | null

	function ensureStarted(moveEvent) {
		if (started) return true;
		if (
			Math.abs(moveEvent.clientX - startX) < 4 &&
			Math.abs(moveEvent.clientY - startY) < 4
		) {
			return false;
		}
		started = true;
		draggingId = sourceId;
		document.body.classList.add("dragging-chat");
		dragGhost = document.createElement("div");
		dragGhost.id = "drag-ghost";
		dragGhost.textContent =
			items.find((item) => item.id === sourceId)?.title || "Chat";
		document.body.append(dragGhost);
		return true;
	}

	function updateHover(moveEvent) {
		dragGhost.style.left = `${moveEvent.clientX + 14}px`;
		dragGhost.style.top = `${moveEvent.clientY + 14}px`;
		hoverTarget = dropTargetAt(moveEvent.clientX, moveEvent.clientY, sourceId);
		showDropTarget(hoverTarget);
	}

	function onMove(moveEvent) {
		if (moveEvent.pointerId !== pointerId) return;
		if (!ensureStarted(moveEvent)) return;
		updateHover(moveEvent);
	}

	function finish(dropped) {
		handle.removeEventListener("pointermove", onMove);
		handle.removeEventListener("pointerup", onUp);
		handle.removeEventListener("pointercancel", onCancel);
		if (handle.hasPointerCapture?.(pointerId)) {
			handle.releasePointerCapture(pointerId);
		}
		window.removeEventListener("blur", onBlur);
		document.body.classList.remove("dragging-chat");
		dragGhost?.remove();
		dragGhost = null;
		clearCardDragHighlights();
		if (dropped && hoverTarget) {
			performDock(
				sourceId,
				hoverTarget.itemId,
				hoverTarget.zone,
				hoverTarget.isOuterEdge,
			);
		}
		draggingId = null;
		started = false;
	}

	function onUp(upEvent) {
		if (upEvent.pointerId !== pointerId) return;
		finish(started);
	}

	function onCancel(cancelEvent) {
		if (cancelEvent.pointerId !== pointerId) return;
		finish(false);
	}

	// Losing window focus mid-drag (alt-tab, clicking another app) cancels
	// cleanly rather than leaving a ghost/highlight stuck on screen.
	function onBlur() {
		finish(false);
	}

	handle.setPointerCapture(pointerId);
	handle.addEventListener("pointermove", onMove);
	handle.addEventListener("pointerup", onUp);
	handle.addEventListener("pointercancel", onCancel);
	window.addEventListener("blur", onBlur);
}

function clearCardDragHighlights() {
	hideWorkspaceZone();
	for (const el of document.querySelectorAll(".tile-leaf.drag-over")) {
		el.classList.remove("drag-over");
	}
	for (const el of document.querySelectorAll(".tile-drop-zone.active")) {
		el.classList.remove("active");
	}
}

function buildLeaf(node, byId, newIds) {
	const item = byId.get(node.id);
	const wrapper = document.createElement("div");
	wrapper.className = "tile-leaf";
	if (requiresAction(item)) wrapper.classList.add("requires-action");
	wrapper.dataset.sessionId = node.id;
	if (!item) return wrapper;
	if (newIds?.has(node.id)) {
		wrapper.classList.add("entering");
		const entered = (event) => {
			if (event.target !== wrapper) return;
			wrapper.classList.remove("entering");
			wrapper.removeEventListener("animationend", entered);
		};
		wrapper.addEventListener("animationend", entered);
	}
	const card = agentCard(item);
	// Drop previews: the half of this tile a chat would take, or the centre
	// "attach as context" target. dropTargetAt() decides which one is live.
	const overlay = document.createElement("div");
	overlay.className = "tile-drop-overlay";
	overlay.setAttribute("aria-hidden", "true");
	for (const zone of ["top", "bottom", "left", "right", "center"]) {
		const zoneEl = document.createElement("div");
		zoneEl.className = `tile-drop-zone zone-${zone}`;
		zoneEl.append(element("span", "zone-label", dropZoneLabel(zone)));
		overlay.append(zoneEl);
	}
	wrapper.append(card, overlay);
	return wrapper;
}

// ------------------------------------------------------------------ tiles

function smallButton(label, onClick, kind = "") {
	const node = element("button", `t-btn${kind ? ` ${kind}` : ""}`, label);
	node.type = "button";
	node.addEventListener("click", (event) => {
		event.stopPropagation();
		onClick(event);
	});
	return node;
}

function tag(text, className = "") {
	return element("span", `tag t-tag${className ? ` ${className}` : ""}`, text);
}

function dot(state) {
	const node = element("span", "t-dot");
	node.dataset.state = state;
	node.setAttribute("aria-hidden", "true");
	return node;
}

/** One live tile: header, what the chat is doing, and what it needs from you. */
function agentCard(item) {
	const now = Date.now();
	const phase = chatPhase(item);
	const state = dotState(item);
	const extra = live.get(item.id) || {};
	const card = document.createElement("article");
	card.className = `tile agent-card status-${item.status}`;
	card.dataset.state = state;
	card.dataset.phase = phase;
	card.classList.toggle("f", focusedId === item.id);
	card.classList.toggle("w", requiresAction(item));
	card.classList.toggle("maximized", maximizedId === item.id);
	card.dataset.sessionId = item.subagent ? item.parentSessionId || "" : item.id;
	card.dataset.runId = item.subagent ? item.id : "";
	card.dataset.itemId = item.id;
	// The chat's identity across relaunches (its session once it has one).
	card.dataset.chatId = item.sessionId || item.id;
	card.tabIndex = 0;
	card.setAttribute(
		"aria-label",
		`${item.kind || "Run"}: ${item.title}, ${phaseLabel(item)}. Use arrow keys to move between tiles and Enter to open.`,
	);
	// Rearranging uses a pointer-capture drag from the header (see
	// startCardDrag); the wrapper's drop overlay handles docking and the
	// centre "attach as context" zone.
	const header = element("header", "ph card-header");
	header.title = [
		item.subagent
			? "Sub-agent"
			: item.parentSessionId
				? item.kind || "Child run"
				: item.draft
					? "Draft · encrypted locally"
					: folderLabel(item),
		modeLabel(item) || (item.model ? modelDisplayName(item.model) : ""),
		"Drag to rearrange, double-click to open",
	]
		.filter(Boolean)
		.join(" · ");
	const windowControls = element("div", "window-controls");
	header.addEventListener("pointerdown", (event) => {
		// Buttons in the header need their own click to go through untouched.
		if (windowControls.contains(event.target)) return;
		startCardDrag(event, item.id);
	});
	header.addEventListener("dblclick", (event) => {
		if (windowControls.contains(event.target)) return;
		openItem(item);
	});
	const title = element("h2", "tile-title", item.title);
	header.append(dot(state), title);
	const pill = tilePill(item, now);
	if (pill.text) {
		const pillNode = element("span", "t-pill pill", pill.text);
		pillNode.dataset.state = pill.state;
		if (phase === "running") {
			pillNode.dataset.since = item.startedAt || "";
			if (item.startedAt)
				pillNode.title = `Started ${formatRelativeLong(item.startedAt, now)}`;
		}
		header.append(pillNode);
	}
	// A draft's kind ("Draft") would repeat its pill.
	if (item.kind && item.kind !== "Run" && item.kind !== pill.text)
		header.append(element("span", "kind-badge t-tag", item.kind));
	windowControls.append(
		iconButton(
			maximizedId === item.id ? "restore" : "maximize",
			`${maximizedId === item.id ? "Restore" : "Maximise"} ${item.title} (${MAXIMIZE_KEY})`,
			() => toggleMaximize(item.id),
		),
		iconButton("close", `Hide ${item.title} from the grid`, () =>
			closeLeaf(item.id),
		),
		overflowMenu(item),
	);
	header.append(windowControls);
	card.append(header);

	if (phase === "approval") card.append(...approvalBody(item));
	else if (phase === "question") card.append(...questionBody(item, extra));
	else if (phase === "failed") card.append(...failedBody(item));
	else if (phase === "running") card.append(runningBody(item, extra, now));
	else card.append(settledBody(item));
	if (pendingDiff(item)) card.append(diffBox(item));
	if (item.chatContext?.length) card.append(chatContextRow(item.chatContext));
	if (phase === "running" && !item.draft && !item.subagent)
		card.append(steerComposer(item, "steer"));
	else if (canReply(item, phase)) card.append(steerComposer(item, "reply"));
	return card;
}

/** A chat that is not working and not waiting on you takes a reply from its
 * tile: a settled one (answered, stopped) or one that failed. */
function canReply(item, phase) {
	if (item.draft || item.subagent) return false;
	return phase !== "running" && phase !== "approval" && phase !== "question";
}

function openItem(item) {
	vscode.postMessage(
		item.subagent
			? { type: "openRun", runId: item.id }
			: { type: "open", sessionId: item.id },
	);
}

function runningBody(item, extra, now) {
	const body = element("div", "tx");
	if (item.stalled) body.append(stalledRow(item));
	const step =
		item.tool?.status === "running" && item.activity ? item.activity : "";
	if (step) {
		if (item.preview && !/^Using .+…$/.test(item.preview))
			body.append(excerpt(item.preview));
		const line = element("div", "live");
		line.append(dot("running"), element("span", "live-text", step));
		const started = Date.parse(
			extra.stepStartedAt || item.stepStartedAt || item.startedAt || "",
		);
		if (Number.isFinite(started)) {
			const clock = element(
				"small",
				"live-clock",
				liveClock(now - started, item.estimateMs ?? extra.estimateMs),
			);
			clock.dataset.since = String(started);
			if (item.estimateMs ?? extra.estimateMs)
				clock.dataset.estimate = String(item.estimateMs ?? extra.estimateMs);
			line.append(clock);
		}
		body.append(line);
	} else {
		const worklog = element("div", "wl");
		worklog.append(element("b", "", "Working"));
		for (const text of worklogTags(item.worklog || extra.worklog))
			worklog.append(tag(text));
		if (item.queue) worklog.append(tag(`${item.queue} queued`));
		if (item.test)
			worklog.append(tag(`Tests: ${item.test.detail || item.test.status}`));
		const worktree = worktreeOf(item);
		if (worktree) {
			const wt = tag("worktree", "wt");
			wt.title = worktree;
			worklog.append(wt);
		}
		body.append(worklog);
		const text = item.activity || item.preview;
		if (text) body.append(excerpt(text, "ans muted"));
	}
	return body;
}

/** A settled chat's recent conversation, in the tile, scrolling to the latest. */
function exchangeBody(exchange, id) {
	const wrap = element("div", "exchange");
	wrap.tabIndex = 0;
	// The recent conversation, read back through by scrolling; older hosts (and
	// drafts) send only the last prompt and answer.
	const turns = exchange.turns?.length
		? exchange.turns
		: [
				...(exchange.user ? [{ role: "user", text: exchange.user }] : []),
				...(exchange.assistant
					? [{ role: "assistant", text: exchange.assistant }]
					: []),
			];
	for (const turn of turns) {
		if (turn.role === "user") {
			wrap.append(element("div", "ex-user", turn.text));
			continue;
		}
		const answer = element("div", "ex-answer markdown");
		answer.innerHTML = renderMarkdown(turn.text);
		wrap.append(answer);
	}
	// A tile is rebuilt on every update: remember where the person was reading.
	// No position yet (or at the end) means the end, where a reply usually asks
	// its question; scrolled up means where they left it.
	wrap.addEventListener(
		"scroll",
		() => {
			exchangeScroll.set(id, {
				top: wrap.scrollTop,
				atEnd: wrap.scrollHeight - wrap.clientHeight - wrap.scrollTop < 8,
			});
		},
		{ passive: true },
	);
	const place = () => {
		const seen = exchangeScroll.get(id);
		wrap.scrollTop = !seen || seen.atEnd ? wrap.scrollHeight : seen.top;
	};
	// Once the tile is attached and before it is painted, so an update does not
	// show it at the top for a frame and then jump; the frame is the backup for
	// a tile that was not laid out yet (a hidden panel).
	queueMicrotask(() => (wrap.isConnected ? place() : undefined));
	requestAnimationFrame(place);
	return wrap;
}

/** Where each tile's answer was last scrolled to. */
const exchangeScroll = new Map();
/** A step of an orchestration that has said and done nothing for minutes. */
function stalledRow(item) {
	const box = element("div", "stalled");
	box.append(
		element(
			"span",
			"",
			`No output for ${Math.max(1, Math.round((item.quietMs || 0) / 60_000))} min`,
		),
	);
	const row = element("div", "row");
	for (const [label, action] of [
		["Nudge", "nudge"],
		["Restart", "restart"],
	])
		row.append(
			smallButton(label, () =>
				vscode.postMessage({
					type: "stepAction",
					sessionId: item.sessionId || item.id,
					action,
				}),
			),
		);
	box.append(row);
	return box;
}

function settledBody(item) {
	const body = element("div", "tx");
	// A step held until others finish: what it waits for and what it will do.
	if (item.heldAfter) {
		body.append(
			element(
				"div",
				"wl held",
				item.heldAfter.length
					? `Starts after ${item.heldAfter.join(", ")}`
					: "Starts when the orchestrator releases it",
			),
		);
		if (item.brief) body.append(excerpt(item.brief, "ans muted"));
		return body;
	}
	if (item.exchange && !item.draft && !item.subagent) {
		body.append(exchangeBody(item.exchange, item.id));
		body.classList.add("has-exchange");
		return settledMeta(item, body);
	}
	const text =
		item.preview && !item.preview.startsWith("Blank encrypted local draft")
			? item.preview
			: item.draft
				? "Draft. Open it to write the first prompt."
				: "No messages yet.";
	body.append(excerpt(text, item.preview ? "ans" : "ans muted"));
	return settledMeta(item, body);
}

function settledMeta(item, body) {
	const meta = element("div", "wl meta");
	meta.append(...lineStats(item.changes));
	const files = item.changes?.files || item.editedFiles;
	if (files)
		meta.append(
			element(
				"span",
				"",
				`${new Intl.NumberFormat().format(files)} file${files === 1 ? "" : "s"}`,
			),
		);
	if (item.changes?.added || item.changes?.deleted)
		meta.setAttribute("aria-label", changesLabel(item.changes));
	if (item.queue) meta.append(tag(`${item.queue} queued`));
	if (item.test)
		meta.append(tag(`Tests: ${item.test.detail || item.test.status}`));
	const worktree = worktreeOf(item);
	if (worktree) {
		const wt = tag("worktree", "wt");
		wt.title = worktree;
		meta.append(wt);
	}
	if (meta.childElementCount) body.append(meta);
	return body;
}

function approvalBody(item) {
	if (!item.approval) {
		// The host knows a chat waits on approval but not which request (an
		// unopened draft); the chat itself takes the decision.
		const box = element("div", "appr");
		const command = approvalCommand(item);
		if (command) box.append(element("pre", "", command));
		else box.append(element("div", "", "Waiting for your approval."));
		const row = element("div", "row");
		row.append(smallButton("Review", () => openItem(item), "t-primary"));
		box.append(row);
		return [box];
	}
	const box = element("div", "appr");
	const command = approvalCommand(item);
	if (command && item.approval.effect !== "write")
		box.append(element("pre", "", command));
	else
		box.append(
			element(
				"div",
				"appr-reason",
				item.approval.reason || command || "Approval required",
			),
		);
	if (command && item.approval.reason && item.approval.effect !== "write")
		box.title = item.approval.reason;
	const row = element("div", "row");
	const allow = smallButton(
		"Allow",
		() => decideApproval(item, true, "this-time"),
		"t-primary",
	);
	allow.dataset.focusKey = "allow";
	row.append(allow, denyMenu(item));
	box.append(row);
	return [box];
}

/** "Deny…": deny outright, or one of the other answers the request offers. */
function denyMenu(item) {
	const menu = element("details", "action-menu deny-menu");
	const summary = element("summary", "t-btn t-ghost", "Deny…");
	summary.dataset.focusKey = "deny";
	summary.setAttribute(
		"aria-label",
		`Deny or choose another answer for ${item.title}`,
	);
	const list = element("div", "t-menu menu");
	list.setAttribute("role", "menu");
	list.append(
		menuItem("Deny", () => decideApproval(item, false, "deny"), "danger"),
	);
	const choices = item.approval.choices || [];
	if (choices.includes("always"))
		list.append(
			menuItem("Always allow", () => decideApproval(item, true, "always")),
		);
	if (choices.includes("sandbox"))
		list.append(
			menuItem("Allow in sandbox", () => decideApproval(item, true, "sandbox")),
		);
	list.append(menuItem("Deny and explain in chat…", () => openItem(item)));
	menu.append(summary, list);
	placeMenuOnOpen(menu, list);
	return menu;
}

function questionBody(item, extra) {
	const question = item.question || extra.question;
	const text = question?.text || (item.ask || "").replace(/^Asked: /, "") || "";
	const nodes = [excerpt(text || "Asked you a question.")];
	const row = element("div", "row");
	const canAnswer = Boolean(question?.runId && question?.requestId);
	if (canAnswer && question.count > 1) {
		row.append(
			smallButton(
				`Answer ${question.count} questions…`,
				() => openItem(item),
				"t-primary",
			),
		);
		nodes.push(row);
		return nodes;
	}
	for (const option of canAnswer ? questionOptions(question) : []) {
		const choice = smallButton(option, () => answerQuestion(item, option));
		choice.dataset.focusKey = `option:${option}`;
		row.append(choice);
	}
	if (canAnswer) {
		const other = smallButton(
			"Other…",
			() => {
				extra.answering = true;
				live.set(item.id, extra);
				updateLeafCard(item.id);
				leafElement(item.id)?.querySelector(".comp textarea")?.focus();
			},
			"t-ghost",
		);
		other.dataset.focusKey = "other";
		row.append(other);
	} else row.append(smallButton("Reply", () => openItem(item), "t-primary"));
	nodes.push(row);
	if (canAnswer && extra.answering) nodes.push(steerComposer(item, "answer"));
	return nodes;
}

function answerQuestion(item, answer) {
	const question = item.question || live.get(item.id)?.question;
	const text = String(answer || "").trim();
	if (!question || !text) return;
	post("answer", actionSessionId(item), {
		runId: question.runId,
		requestId: question.requestId,
		answer: text.slice(0, 4000),
	});
	const extra = live.get(item.id) || {};
	extra.answering = false;
	live.set(item.id, extra);
	drafts.delete(`answer:${item.id}`);
	announce(`Answered ${item.title}: ${text}`);
}

function failedBody(item) {
	const text = element(
		"div",
		"ans fail",
		item.error
			? `Failed: ${item.error}`
			: "The run stopped before it finished.",
	);
	const row = element("div", "row");
	if (item.runStatus === "interrupted" && !item.subagent)
		row.append(
			smallButton(
				"Retry",
				() => post("retry", item.sessionId || item.id),
				"t-primary",
			),
		);
	row.append(smallButton("Open", () => openItem(item)));
	if (!item.dismissed && !item.subagent)
		row.append(
			smallButton(
				"Dismiss",
				() =>
					vscode.postMessage({
						type: "dismissFailures",
						ids: [item.sessionId || item.id],
					}),
				"t-ghost",
			),
		);
	return [text, row];
}

function diffBox(item) {
	const box = element("div", "appr");
	const identity = { runId: item.diff.runId, requestId: item.diff.requestId };
	const line = element("pre", "", item.diff.path);
	line.title = `Pending edit to ${item.diff.path}`;
	const row = element("div", "row");
	row.append(
		smallButton(
			"Preview",
			() => post("previewDiff", actionSessionId(item), identity),
			"t-primary",
		),
		smallButton("Apply", () =>
			post("applyDiff", actionSessionId(item), identity),
		),
		smallButton(
			"Reject",
			() => post("rejectDiff", actionSessionId(item), identity),
			"t-ghost",
		),
	);
	box.append(line, row);
	return box;
}

/** "Steer…" while running; the free-text answer after "Other…". */
function steerComposer(item, mode) {
	const key = `${mode}:${item.id}`;
	const form = element(
		"form",
		`comp${mode === "steer" ? " steer" : mode === "reply" ? " reply" : ""}`,
	);
	// Steering and replies take attachments; the free-text answer to a question
	// does not.
	const attachKey = mode === "answer" ? "" : actionSessionId(item);
	form.dataset.attachKey = attachKey;
	const input = document.createElement("textarea");
	input.rows = 1;
	input.value = drafts.get(key) || "";
	input.placeholder =
		mode === "steer" ? "Steer…" : mode === "reply" ? "Reply…" : "Your answer…";
	input.dataset.focusKey = key;
	input.setAttribute(
		"aria-label",
		mode === "steer"
			? `Steer ${item.title}. Enter sends at its next step, Alt Enter queues for after the run.`
			: mode === "reply"
				? `Reply to ${item.title}. Enter sends.`
				: `Answer ${item.title}`,
	);
	input.addEventListener("input", () => {
		if (input.value) drafts.set(key, input.value);
		else drafts.delete(key);
	});
	const submit = (delivery) => {
		const text = input.value.trim();
		const attached =
			attachKey && (tileAttach.get(attachKey)?.items.length ?? 0) > 0;
		if (!text && !attached) return;
		if (mode === "answer") {
			answerQuestion(item, text);
			return;
		}
		post("steer", actionSessionId(item), { text, delivery });
		drafts.delete(key);
		input.value = "";
		announce(
			mode === "reply"
				? `Sent to ${item.title}`
				: delivery === "after_run"
					? `Queued for ${item.title}`
					: `Sent to ${item.title} at its next step`,
		);
	};
	input.addEventListener("keydown", (event) => {
		event.stopPropagation();
		if (event.key === "Escape") {
			input.blur();
			input.closest(".tile")?.focus();
			return;
		}
		if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
		event.preventDefault();
		submit(
			event.altKey || event.metaKey || event.ctrlKey
				? "after_run"
				: "next_step",
		);
	});
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		submit("next_step");
	});
	if (!attachKey) {
		form.append(input);
		return form;
	}
	// The same ways in as the chat's composer: the + button (files and folders,
	// images), paste, and dropping files on the box.
	const chips = element("div", "attach-chips");
	const row = element("div", "comp-row");
	row.append(
		iconButton(
			"plus",
			"Attach files, folders or images",
			() => post("tileChooseFiles", attachKey),
			"comp-attach",
		),
		iconButton(
			"chat",
			"Add another chat as context",
			() => post("tileChooseChat", attachKey, { targetId: item.id }),
			"comp-attach comp-attach-chat",
		),
		input,
	);
	form.append(chips, row);
	renderTileChips(form);
	input.addEventListener("paste", (event) => {
		const files = [...(event.clipboardData?.files || [])];
		if (!files.length) return;
		event.preventDefault();
		void attachTileFiles(attachKey, files);
	});
	const hasFiles = (event) =>
		[...(event.dataTransfer?.types || [])].includes("Files");
	form.addEventListener("dragover", (event) => {
		if (!hasFiles(event)) return;
		event.preventDefault();
		event.stopPropagation();
		event.dataTransfer.dropEffect = "copy";
		form.classList.add("drop-files");
	});
	form.addEventListener("dragleave", (event) => {
		if (!form.contains(event.relatedTarget))
			form.classList.remove("drop-files");
	});
	form.addEventListener("drop", (event) => {
		if (!hasFiles(event)) return;
		event.preventDefault();
		event.stopPropagation();
		form.classList.remove("drop-files");
		void attachTileFiles(attachKey, [...event.dataTransfer.files]);
	});
	return form;
}

/** What each tile's composer has attached, as the host last said: the host
 * holds the files and images, the tile only shows a chip for each. */
const tileAttach = new Map();
/** Past this a file is not read into the page and sent. */
const TILE_FILE_LIMIT = 25 * 1024 * 1024;

function readBase64(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

/** Files pasted or dropped on a tile's composer go to the host, which attaches
 * images as images and the rest as context, with the chat's own limits. */
async function attachTileFiles(sessionId, files) {
	for (const file of files) {
		const name =
			file.name ||
			`Pasted ${file.type.split("/")[1] || "file"}.${file.type.split("/")[1] || "bin"}`;
		if (file.size > TILE_FILE_LIMIT) {
			announce(`${name} is too large to attach here`);
			continue;
		}
		try {
			post("tileAttachFile", sessionId, {
				name,
				dataBase64: await readBase64(file),
			});
		} catch {
			announce(`Couldn't read ${name}`);
		}
	}
}

/** The chips under a tile's box: one per attachment, and one per file that
 * could not be attached, with the reason. */
function renderTileChips(form) {
	const key = form.dataset.attachKey;
	const chips = form.querySelector(".attach-chips");
	if (!key || !chips) return;
	const state = tileAttach.get(key);
	const rows = [
		...(state?.items || []),
		...(state?.failures || []).map((failure) => ({
			id: failure.id,
			kind: "failure",
			label: failure.label,
			reason: failure.reason,
		})),
	];
	chips.replaceChildren(
		...rows.map((row) => {
			const chip = element("span", "attach-chip");
			chip.dataset.kind = row.kind;
			if (row.reason) chip.title = row.reason;
			const icon = element("span", "attach-chip-icon");
			icon.innerHTML = iconSvg(row.kind === "failure" ? "close" : "attach", {
				size: "sm",
			});
			chip.append(
				icon,
				element("span", "attach-chip-label", row.label),
				iconButton(
					"close",
					`Remove ${row.label}`,
					() =>
						post("tileRemoveAttachment", key, {
							attachmentId: row.id,
							attachmentKind:
								row.kind === "image" || row.kind === "failure"
									? row.kind
									: "context",
						}),
					"attach-chip-remove",
				),
			);
			return chip;
		}),
	);
	chips.hidden = rows.length === 0;
}

function chatContextRow(chatContext) {
	const row = document.createElement("div");
	row.className = "context-chips";
	const label = document.createElement("small");
	label.textContent = "Context:";
	row.append(label);
	for (const entry of chatContext) {
		// Older snapshots may still send plain label strings — keep those
		// working (just not clickable) rather than crashing.
		const { label: chatLabel, content } =
			typeof entry === "string" ? { label: entry, content: "" } : entry;
		const chip = document.createElement("button");
		chip.type = "button";
		chip.className = "context-chip";
		chip.textContent = chatLabel;
		if (content) {
			chip.setAttribute("aria-haspopup", "dialog");
			chip.addEventListener("click", (event) => {
				event.stopPropagation();
				toggleContextChipPopover(chip, chatLabel, content);
			});
		} else {
			chip.disabled = true;
		}
		row.append(chip);
	}
	return row;
}

let contextChipPopoverFor = null;

function closeContextChipPopover() {
	contextChipPopoverFor = null;
	document.getElementById("context-chip-popover")?.remove();
}

// A single lazily-created popover repositioned to whichever chip triggered
// it, rather than one per tile.
function toggleContextChipPopover(chip, chatLabel, content) {
	if (contextChipPopoverFor === chip) {
		closeContextChipPopover();
		return;
	}
	closeContextChipPopover();
	contextChipPopoverFor = chip;
	const popover = document.createElement("div");
	popover.id = "context-chip-popover";
	popover.setAttribute("role", "dialog");
	popover.setAttribute("aria-label", `Attached context: ${chatLabel}`);
	const heading = document.createElement("strong");
	heading.textContent = chatLabel;
	const body = document.createElement("p");
	body.textContent = content;
	popover.append(heading, body);
	document.body.append(popover);
	const chipRect = chip.getBoundingClientRect();
	const popoverRect = popover.getBoundingClientRect();
	const left = Math.min(
		chipRect.left,
		window.innerWidth - popoverRect.width - 12,
	);
	const above = chipRect.top - popoverRect.height - 8 > 0;
	popover.style.left = `${Math.max(12, left)}px`;
	popover.style.top = above
		? `${chipRect.top - popoverRect.height - 8}px`
		: `${chipRect.bottom + 8}px`;
}

document.addEventListener("click", (event) => {
	if (!contextChipPopoverFor) return;
	const popover = document.getElementById("context-chip-popover");
	if (popover?.contains(event.target)) return;
	closeContextChipPopover();
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && contextChipPopoverFor)
		closeContextChipPopover();
});
window.addEventListener("blur", closeContextChipPopover);

// --------------------------------------------------------------- actions

function announce(text) {
	announcer.textContent = text;
}

function setFocused(id) {
	if (!id || id === focusedId) return;
	focusedId = id;
	for (const card of grid.querySelectorAll(".tile"))
		card.classList.toggle("f", card.dataset.itemId === id);
	vscode.setState({ ...vscode.getState(), focusedId });
	scheduleSave();
	postFocus();
}

/** The review panel follows the focused tile. */
function postFocus() {
	const item = items.find((candidate) => candidate.id === focusedId);
	const message = focusTileMessage(item);
	const key = JSON.stringify(message);
	if (!snapshotReceived || key === lastFocusMessage) return;
	lastFocusMessage = key;
	vscode.postMessage(message);
}

function focusTileElement(id) {
	leafElement(id)?.querySelector(".tile")?.focus({ preventScroll: true });
}

function toggleMaximize(id = focusedId) {
	if (!id && !maximizedId) return;
	maximizedId = maximizedId ? undefined : id;
	if (id) focusedId = id;
	save();
	render();
	focusTileElement(maximizedId || id);
	announce(maximizedId ? "Tile maximised" : "Tile restored");
}

function balanceTiles() {
	const ids = collectTileIds(tile);
	if (!ids.length) return;
	tile = balancedGrid(ids);
	maximizedId = undefined;
	save();
	render();
	announce("Tiles balanced");
}

// "Add chats": a bounded, sectioned list of the chats a person started that
// are not on the grid yet (see pickerSections in grid-ui.mjs).
const pickerChosen = new Set();
let pickerExpanded = new Set();
let pickerQuery = "";

function showPicker() {
	pickerChosen.clear();
	pickerExpanded = new Set();
	pickerQuery = "";
	pickerSearch.value = "";
	renderPicker();
	if (!picker.open) picker.showModal();
	pickerSearch.focus();
}

function pickerRow(item) {
	const label = element("label", "picker-row");
	const input = document.createElement("input");
	input.type = "checkbox";
	input.value = item.id;
	input.checked = pickerChosen.has(item.id);
	input.addEventListener("change", () => {
		if (input.checked) pickerChosen.add(item.id);
		else pickerChosen.delete(item.id);
		updatePickerApply();
	});
	const text = element("span", "picker-title", item.title || "Untitled chat");
	const meta = element(
		"span",
		"picker-meta",
		[
			phaseLabel(item),
			formatRelativeLong(item.updatedAt || item.createdAt, Date.now()),
		]
			.filter(Boolean)
			.join(" · "),
	);
	label.append(input, dot(dotState(item)), text, meta);
	return label;
}

function renderPicker() {
	const active = document.activeElement;
	const focusKey =
		active && choices.contains(active)
			? active.value || active.dataset.focusKey
			: undefined;
	const model = pickerSections(items, {
		gridIds: collectTileIds(
			pruneTile(
				tile,
				items.map((item) => item.id),
			),
		),
		folders,
		query: pickerQuery,
		expanded: pickerExpanded,
	});
	choices.replaceChildren();
	for (const section of model.sections) {
		const group = element("section", "picker-section");
		group.setAttribute("aria-label", section.label);
		if (!model.query) {
			const heading = element("h3", "picker-heading");
			const count = element(
				"span",
				"picker-count",
				String(section.count ?? section.rows.length),
			);
			if (section.collapsible) {
				const toggle = element("button", "picker-toggle");
				toggle.type = "button";
				toggle.dataset.focusKey = `toggle:${section.id}`;
				toggle.setAttribute("aria-expanded", String(!section.collapsed));
				toggle.append(
					iconFor(section.collapsed ? "chevron-right" : "chevron-down"),
					element("span", "", section.label),
					count,
				);
				toggle.addEventListener("click", () => {
					const key = `open:${section.id}`;
					if (section.collapsed) pickerExpanded.add(key);
					else pickerExpanded.delete(key);
					renderPicker();
				});
				heading.append(toggle);
			} else heading.append(element("span", "", section.label), count);
			group.append(heading);
		}
		for (const item of section.rows) group.append(pickerRow(item));
		if (section.hidden && !section.collapsed) {
			const more = element(
				"button",
				"picker-more",
				`Show ${section.hidden} more`,
			);
			more.type = "button";
			more.dataset.focusKey = `more:${section.id}`;
			more.addEventListener("click", () => {
				const shown = section.rows.length;
				pickerExpanded.add(section.id);
				renderPicker();
				// Keep the keyboard where the new rows start.
				choices
					.querySelectorAll(
						`section[aria-label="${CSS.escape(section.label)}"] input`,
					)
					[shown]?.focus();
			});
			group.append(more);
		}
		choices.append(group);
	}
	let status = "";
	if (!model.total)
		status = items.some((item) => item.id)
			? "Every chat is already on the grid."
			: "No chats yet. Start one.";
	else if (model.query && !model.rendered)
		status = `No chats match “${pickerQuery.trim()}”.`;
	else if (model.more)
		status = `Showing the first ${model.rendered} matches. Refine your search to see more.`;
	else if (model.older)
		status = `${model.older} older chat${model.older === 1 ? "" : "s"} not shown: search to find ${model.older === 1 ? "it" : "them"}.`;
	pickerStatus.textContent = status;
	pickerStatus.hidden = !status;
	updatePickerApply();
	if (focusKey) {
		const target = [...choices.querySelectorAll("input, button")].find(
			(node) => (node.value || node.dataset.focusKey) === focusKey,
		);
		target?.focus();
	}
}

function iconFor(name) {
	const span = document.createElement("span");
	span.className = "picker-chevron";
	span.setAttribute("aria-hidden", "true");
	span.innerHTML = iconSvg(name, { size: "sm" });
	return span;
}

function updatePickerApply() {
	if (!applyButton) return;
	applyButton.textContent = pickerChosen.size
		? `Add ${pickerChosen.size}`
		: "Add";
	applyButton.disabled = !pickerChosen.size;
}

function addPickedChats() {
	if (!pickerChosen.size) return;
	const available = new Set(items.map((item) => item.id));
	let next = tile;
	let added = 0;
	for (const id of pickerChosen) {
		if (!available.has(id) || collectTileIds(next).includes(id)) continue;
		next = insertTileLeaf(next, id);
		added++;
	}
	pickerChosen.clear();
	picker.close();
	if (!added) return;
	tile = next;
	selectionInitialized = true;
	save();
	render();
	announce(`Added ${added} chat${added === 1 ? "" : "s"} to the grid`);
}

pickerSearch.addEventListener("input", () => {
	pickerQuery = pickerSearch.value;
	renderPicker();
});
// ↑/↓ move between the search field, rows and "Show more"; Space toggles a
// row (native); Enter adds the chosen chats; Esc closes (native dialog).
picker.addEventListener("keydown", (event) => {
	const stops = [
		pickerSearch,
		...choices.querySelectorAll("input, button"),
	].filter((node) => !node.disabled);
	const index = stops.indexOf(document.activeElement);
	if (event.key === "ArrowDown" || event.key === "ArrowUp") {
		if (index < 0) return;
		event.preventDefault();
		const step = event.key === "ArrowDown" ? 1 : -1;
		stops[Math.min(Math.max(index + step, 0), stops.length - 1)]?.focus();
	} else if (
		event.key === "Enter" &&
		(event.target === pickerSearch ||
			event.target?.matches?.("#choices input[type=checkbox]"))
	) {
		event.preventDefault();
		addPickedChats();
	}
});

function applyPreset(id) {
	const preset = presets.find((candidate) => candidate.id === id);
	if (!preset) return;
	const availableIds = items.map((item) => item.id);
	tile = pruneTile(structuredClone(preset.tile), availableIds);
	if (!tile) {
		tile = balancedGrid(
			preset.draftIds.filter((item) => availableIds.includes(item)),
		);
	}
	maximizedId = undefined;
	selectionInitialized = true;
	save();
	render();
	announce(`Loaded saved layout ${preset.name}`);
}

function savePreset() {
	const name = window
		.prompt("Name this layout", "Grid layout")
		?.trim()
		.slice(0, 60);
	if (!name) return;
	const existing = presets.find(
		(preset) => preset.name.toLocaleLowerCase() === name.toLocaleLowerCase(),
	);
	const id = existing?.id || `layout-${Date.now().toString(36)}`;
	const next = {
		id,
		name,
		draftIds: collectTileIds(tile),
		tile: structuredClone(tile),
	};
	presets = existing
		? presets.map((preset) => (preset.id === id ? next : preset))
		: [...presets, next];
	selectedPreset = id;
	save();
	render();
	announce(`Saved layout ${name}`);
}

function deletePreset(id) {
	const selected = presets.find((preset) => preset.id === id);
	if (!selected) return;
	presets = presets.filter((preset) => preset.id !== selected.id);
	selectedPreset = "";
	save();
	render();
	announce(`Deleted saved layout ${selected.name}`);
}

/** Opening an orchestration fills the grid: parent first, then children. */
function openOrchestration(id) {
	// Its children are daemon sessions: wait for a snapshot that has them.
	if (!snapshotReceived || !layoutSettled) {
		pendingOrchestrationId = id;
		return;
	}
	const orchestration = orchestrations.find((item) => item.id === id);
	const ids = orchestrationTileIds(orchestration, items);
	if (!orchestration || !ids.length) {
		showToast(
			orchestration
				? `${orchestration.title} has no chats to show yet.`
				: "That orchestration is no longer available.",
		);
		return;
	}
	tile = balancedGrid(ids);
	maximizedId = undefined;
	focusedId = ids[0];
	selectionInitialized = true;
	save();
	render();
	announce(
		`${orchestration.title}: parent and ${ids.length - 1} child chat${ids.length === 2 ? "" : "s"}`,
	);
}

applyButton?.addEventListener("click", addPickedChats);

/** Editor-title actions arrive from the host as grid commands. */
function runGridCommand(command, args = {}) {
	if (command === "addChats") showPicker();
	else if (command === "balance") balanceTiles();
	else if (command === "maximize") toggleMaximize();
	else if (command === "closeTile") {
		if (focusedId) closeLeaf(focusedId);
	} else if (command === "savePreset") savePreset();
	else if (command === "applyPreset" && args.id) applyPreset(args.id);
	else if (command === "presets") {
		const menu = leafElement(focusedId)?.querySelector(".card-menu");
		if (menu) {
			menu.open = true;
			menu.querySelector(".preset-select")?.focus();
		} else if (document.getElementById("empty-preset"))
			document.getElementById("empty-preset").focus();
		else showToast("No saved layouts yet. Arrange the grid, then Save layout.");
	} else if (command === "refresh") vscode.postMessage({ type: "refresh" });
}

// --------------------------------------------------------------- keyboard

grid.addEventListener("focusin", (event) => {
	const card = event.target.closest?.(".tile");
	if (card?.dataset.itemId) setFocused(card.dataset.itemId);
});
grid.addEventListener("pointerdown", (event) => {
	const card = event.target.closest?.(".tile");
	if (card?.dataset.itemId) setFocused(card.dataset.itemId);
});

grid.addEventListener("keydown", (event) => {
	const card = event.target.closest?.(".tile");
	if (!card || event.target !== card) return;
	if (event.key === "Enter") {
		event.preventDefault();
		vscode.postMessage(
			card.dataset.runId
				? { type: "openRun", runId: card.dataset.runId }
				: { type: "open", sessionId: card.dataset.sessionId },
		);
		return;
	}
	if (event.key === "Escape" && maximizedId) {
		event.preventDefault();
		toggleMaximize(maximizedId);
		return;
	}
	if (
		![
			"ArrowLeft",
			"ArrowRight",
			"ArrowUp",
			"ArrowDown",
			"Home",
			"End",
		].includes(event.key)
	)
		return;
	const cards = [...grid.querySelectorAll(".tile")];
	const current = cards.indexOf(card);
	const firstTop = cards[0]?.getBoundingClientRect().top;
	const columns = Math.max(
		1,
		cards.filter(
			(candidate) =>
				Math.abs(candidate.getBoundingClientRect().top - firstTop) < 4,
		).length,
	);
	const target = keyboardTargetIndex(current, cards.length, event.key, columns);
	if (target === current) return;
	event.preventDefault();
	cards[target]?.focus();
});

document.addEventListener("keydown", (event) => {
	if (
		(event.metaKey || event.ctrlKey) &&
		event.shiftKey &&
		event.key.toLowerCase() === "m"
	) {
		event.preventDefault();
		toggleMaximize();
	}
});

// ---------------------------------------------------------------- messages

/** Live details from an agent event that the snapshot does not carry. */
function trackLive(update) {
	const id = update.sessionId;
	const event = update.event || {};
	const extra = live.get(id) || {};
	if (
		event.type === "run_started" ||
		(update.runId && extra.runId !== update.runId)
	) {
		extra.runId = update.runId;
		extra.worklog = {};
		extra.question = undefined;
		extra.answering = false;
	}
	if (event.type === "tool_request") {
		extra.worklog = countTool(extra.worklog, event.request?.tool);
		extra.stepStartedAt = new Date().toISOString();
	} else if (event.type === "clarification_request") {
		extra.question = questionFromEvent(event, update.runId);
	} else if (
		event.type === "clarification_answer" ||
		event.type === "done" ||
		event.type === "error"
	) {
		extra.question = undefined;
		extra.answering = false;
	}
	live.set(id, extra);
}

window.addEventListener("message", ({ data }) => {
	if (data.type === "snapshot") {
		items = data.items || [];
		orchestrations = data.orchestrations || [];
		folders = data.folders || [];
		snapshotReceived = true;
		const complete = data.sessionsLoaded !== false;
		const host = data.workspaceState;
		if (!selectionInitialized) {
			// The host's copy is the durable one (it outlives this webview);
			// this webview's own state is the fallback.
			if (host && (host.tile || host.draftIds?.length)) {
				tile = host.tile || balancedGrid(host.draftIds);
				maximizedId = host.maximizedId;
				focusedId = host.focusedId ?? focusedId;
				aliases = host.aliases || {};
			}
			presets = host?.presets ?? presets;
			selectionInitialized = true;
		}
		if (complete && !layoutSettled) {
			const restored = restoreGridLayout(
				{ tile, maximizedId, focusedId, aliases },
				items,
			);
			tile = restored.tile;
			maximizedId = restored.maximizedId;
			focusedId = restored.focusedId;
			aliases = restored.aliases;
			layoutSettled = true;
		}
		if (layoutSettled)
			presets = normalizeLayoutPresets(
				host?.presets ?? presets,
				items.map((item) => item.id),
			);
		if (picker.open) renderPicker();
		if (pendingOrchestrationId && layoutSettled) {
			const id = pendingOrchestrationId;
			pendingOrchestrationId = null;
			openOrchestration(id);
			return;
		}
		render();
	} else if (data.type === "selectOrchestration" && data.id) {
		openOrchestration(data.id);
	} else if (data.type === "showOrchestrations") {
		// The orchestration list is gone; the grid itself is the board.
		render();
	} else if (data.type === "agentEvent") {
		const id = itemIdFor(items, data.sessionId) || data.sessionId;
		const update = { ...data, sessionId: id };
		trackLive(update);
		items = routeAgentEvent(items, update);
		const item = items.find((candidate) => candidate.id === id);
		if (!item) return;
		if (data.live) Object.assign(item, data.live);
		if (data.event?.type === "approval_request" && data.event.command)
			item.approval = {
				...item.approval,
				command: [data.event.command, ...(data.event.args || [])].join(" "),
			};
		if (!updateLeafCard(item.id) && collectTileIds(tile).includes(item.id))
			render();
		postCount();
		announce(`${item.title}: ${phaseLabel(item)}`);
	} else if (data.type === "addVisible" && data.id) {
		dockChat(data.id);
	} else if (
		data.type === "chatContextAdded" &&
		data.targetId &&
		data.chatContext
	) {
		// Patch just the affected tile's chips immediately instead of waiting
		// on the full snapshot refresh that normally follows an attach.
		const item = items.find((candidate) => candidate.id === data.targetId);
		if (item) {
			item.chatContext = data.chatContext;
			updateLeafCard(item.id);
		}
	} else if (data.type === "tileAttachments" && data.sessionId) {
		tileAttach.set(data.sessionId, {
			items: data.items || [],
			failures: data.failures || [],
		});
		for (const form of grid.querySelectorAll(".comp[data-attach-key]"))
			if (form.dataset.attachKey === data.sessionId) renderTileChips(form);
	} else if (data.type === "toast" && data.text) {
		showToast(data.text, data.targetId);
	} else if (data.type === "highlightTile" && data.id) {
		const id = itemIdFor(items, data.id) || data.id;
		if (maximizedId && maximizedId !== id) {
			maximizedId = undefined;
			render();
		}
		setFocused(id);
		focusTileElement(id);
		flashTile(id, "just-focused");
	} else if (data.type === "gridCommand" && data.command) {
		runGridCommand(data.command, data);
	}
});

// A native editor notification is easy to miss; this renders the same
// confirmation inside the grid itself, and briefly highlights the target
// tile so it's obvious which chat just received the attached context.
function showToast(text, targetId) {
	let toast = document.getElementById("workspace-toast");
	if (!toast) {
		toast = document.createElement("div");
		toast.id = "workspace-toast";
		toast.setAttribute("role", "status");
		document.body.append(toast);
	}
	toast.textContent = text;
	toast.classList.remove("visible");
	// Force a reflow so re-triggering the toast while one is already visible
	// restarts the fade-in/out transition instead of no-op'ing.
	void toast.offsetWidth;
	toast.classList.add("visible");
	clearTimeout(showToast.timer);
	showToast.timer = setTimeout(() => toast.classList.remove("visible"), 3200);

	if (targetId)
		flashTile(itemIdFor(items, targetId) || targetId, "just-attached");
}

// Briefly outlines a tile so the eye finds it — "this chat just received
// attached context", or "you clicked this chat in Chats and it's here".
function flashTile(id, className, duration = 1400) {
	const wrapper = leafElement(id);
	if (!wrapper) return false;
	wrapper.scrollIntoView({
		behavior: "smooth",
		block: "nearest",
		inline: "nearest",
	});
	wrapper.classList.add(className);
	setTimeout(() => wrapper.classList.remove(className), duration);
	return true;
}

// Live clocks tick without a host round trip or a re-render.
setInterval(() => {
	if (document.hidden) return;
	const now = Date.now();
	for (const clock of grid.querySelectorAll(".live-clock")) {
		const since = Number(clock.dataset.since);
		if (Number.isFinite(since))
			clock.textContent = liveClock(now - since, clock.dataset.estimate);
	}
}, 1000);
setInterval(() => {
	if (document.hidden) return;
	const now = Date.now();
	for (const card of grid.querySelectorAll('.tile[data-phase="running"]')) {
		const item = items.find(
			(candidate) => candidate.id === card.dataset.itemId,
		);
		const pill = card.querySelector(".pill");
		if (item && pill) pill.textContent = tilePill(item, now).text;
	}
}, 30_000);

render();
vscode.postMessage({ type: "ready" });
