import { highlightedChatId } from "./chat-highlight.mjs";
import { estimateProgress, modelDisplayName } from "./chat-ui.mjs";
import { installDismissibleMenus } from "./dismissible-menus.mjs";
import { iconSvg } from "./icons.mjs";
import {
	chatPhase,
	chatSubline,
	chatTime,
	dotState,
	filterOrchestrations,
	formatRelativeLong,
	inOrchestration,
	isRunning,
	navigatorCounts,
	needsYou,
	orchestrationLine,
	orchestrationProgress,
	orchestrationState,
	phaseLabel,
} from "./multi-chat-ui.mjs";
import { installUiSnapshot } from "./ui-snapshot.mjs";

// Chats sidebar: "Chats" + New + a menu of every other action, "Search chats",
// then one list — "Waiting for you" first, then your folders and
// orchestrations (children nested with their worktree tags), then Recent for
// unfiled chats. The list can instead be grouped by status or repository.
// The daemon only shows up as a row at the top while it is down.

const vscode = acquireVsCodeApi();
installUiSnapshot(vscode);
const saved = vscode.getState() || {};
let selectedChatId = saved.selectedChatId || null;
const collapsedFolders = new Set(saved.collapsed || []);
let groupBy = ["folder", "status", "repo"].includes(saved.groupBy)
	? saved.groupBy
	: "folder";
// The navigator has two tabs, Chats and Orchestrations, each with its own list.
let navTab = saved.navTab === "orchestrations" ? "orchestrations" : "chats";
let orchFilter = ["active", "done", "all"].includes(saved.orchFilter)
	? saved.orchFilter
	: "active";
const expandedLists = new Set();
// Chats whose forks are showing under them (forks start folded away).
const expandedForks = new Set(saved.forksOpen || []);
// Parent session id -> the forks nested under it, set while a list is built.
let forkIndex = new Map();
const SHOW_LIMIT = 50;
const RECENT_LIMIT = 10;
const GROUP_LABELS = {
	folder: "folder",
	status: "status",
	repo: "repo",
	city: "city",
};

/** Business users have no projects: their chats are never grouped by repo. */
function inBusinessView() {
	return document.body.dataset.edition === "business";
}
/** The central app lists every city's chats: they are grouped by city. */
function byCity() {
	return Boolean(latestSessionsData?.cities);
}
/** The grouping in force: the saved one, except "repo" in the business view,
 * and by city (or status) in the central app, whose cities are its repos. */
function activeGroup() {
	if (byCity()) return groupBy === "status" ? "status" : "city";
	return inBusinessView() && groupBy === "repo" ? "folder" : groupBy;
}

let latestSessionsData;
let chatQuery = "";
let draggingChatId;
let draggingFolderId;
let pendingSessionsData;
let activeFolderId;
let folderEnabled = false;
let pinnedIds = new Set();
let folderNames = new Map();
let foldersById = new Map();
let confirmingDeleteId;
let refocusKey;
// The one inline create/rename row: { kind: "newFolder", parentId } |
// { kind: "renameFolder", id } | { kind: "renameChat", id }, with the typed
// value, its selection and any validation error.
let editing = null;
let rendering = false;
// Several chats picked at once (Shift+click, Ctrl/Cmd+click, Shift+arrows or
// the Select button) to delete or move together.
const selectedChats = new Set();
let selectMode = false;
let selectAnchor;

function element(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

// ------------------------------------------------------------------ chrome

const MENU = [
	["new", "New chat"],
	["newOrchestration", "New orchestration"],
	["newFolder", "New folder"],
	null,
	["newSide", "New chat to the side"],
	["board", "Open grid"],
	["library", "Library"],
	["memory", "Memory", "Edit instructions shared by all HitchQuill chats"],
	null,
	["refresh", "Refresh"],
	[
		"restartDaemon",
		"Restart the agent",
		"Restart HitchQuill's agent and reconnect chats",
	],
	["settings", "Settings & privacy"],
];

/** Builds the header, daemon row and search field, replacing any older
 * markup the host still sends, so the host page only needs #sessions. */
function buildChrome() {
	for (const node of document.querySelectorAll(
		"body > header:not(.chats-head), body > footer, body > .chat-search",
	))
		node.remove();
	let content = document.querySelector(".navigator-content");
	if (!content) {
		content = element("div", "navigator-content");
		document.body.prepend(content);
	}
	let nav = document.getElementById("sessions");
	if (!nav) {
		nav = element("nav");
		nav.id = "sessions";
		nav.setAttribute("aria-label", "HitchQuill chats");
		content.prepend(nav);
	}
	let head = document.querySelector(".chats-head");
	if (!head) {
		head = element("header", "chats-head");
		const menu = MENU.map((entry) =>
			entry
				? `<button type="button" id="${entry[0]}" role="menuitem"${entry[2] ? ` title="${entry[2]}"` : ""}>${entry[1]}</button>`
				: '<div class="menu-sep" role="separator"></div>',
		).join("");
		head.innerHTML = `<div class="nav-tabs" role="tablist" aria-label="Navigator"><button type="button" role="tab" id="tabChats" class="nav-tab" aria-selected="true">Chats<span class="nav-count" id="countChats" hidden></span></button><button type="button" role="tab" id="tabOrchestrations" class="nav-tab" aria-selected="false">Orchestrations<span class="nav-count" id="countOrchestrations" hidden></span></button></div><span class="sp"></span><span class="head-group"></span><button type="button" id="new" class="t-btn t-primary head-btn" title="New chat">New</button><button type="button" id="businessLibrary" class="t-btn t-ghost head-btn" title="Connectors, skills and your files" hidden>Library</button><button type="button" id="businessMenu" class="t-btn t-ghost head-btn" title="Chats, connectors, skills, settings and more" hidden>Menu</button><details class="new-more"><summary class="t-btn t-ghost head-btn head-more" aria-label="More chat actions" title="More chat actions" aria-haspopup="menu">${iconSvg("chevron-down", { size: "sm" })}</summary><div class="t-menu menu" role="menu" aria-label="Chat actions">${menu.replace('id="new" role', 'id="newMenu" role')}</div></details>`;
		document.body.prepend(head);
	}
	let connectionNode = document.getElementById("connection");
	if (!connectionNode) {
		connectionNode = element("div");
		connectionNode.id = "connection";
		connectionNode.setAttribute("role", "status");
		connectionNode.setAttribute("aria-live", "polite");
	}
	head.after(connectionNode);
	let searchNode = document.getElementById("search");
	if (!searchNode) {
		const find = element("label", "find");
		find.innerHTML = `${iconSvg("search", { size: "sm" })}<input id="search" type="search" placeholder="Search chats" aria-label="Search chats" autocomplete="off" spellcheck="false"><button type="button" id="selectChats" class="find-select" aria-pressed="false" title="Select several chats to delete or move them (or Shift+click)">Select</button><kbd id="searchKey" aria-hidden="true"></kbd>`;
		connectionNode.after(find);
		const bar = element("div", "select-bar");
		bar.id = "selectBar";
		bar.hidden = true;
		find.after(bar);
		searchNode = document.getElementById("search");
	}
	const key = document.getElementById("searchKey");
	if (key)
		key.textContent = /Mac|iPhone|iPad/.test(
			navigator.platform || navigator.userAgent,
		)
			? "⌘K"
			: "Ctrl+K";
	return { sessions: nav, connection: connectionNode, search: searchNode };
}

const { sessions, connection, search } = buildChrome();

let sessionTree = document.createElement("div");
sessionTree.className = "session-tree";
sessionTree.setAttribute("role", "list");
sessions.append(sessionTree);
sessionTree.append(element("p", "list-loading", "Loading chats…"));

const contextMenu = document.createElement("div");
contextMenu.className = "folder-context-menu t-menu menu";
contextMenu.setAttribute("role", "menu");
contextMenu.hidden = true;
document.body.append(contextMenu);
installDismissibleMenus(".new-more");

window.addEventListener("focus", () =>
	vscode.postMessage({ type: "focusChanged", focused: true }),
);
window.addEventListener("blur", () =>
	vscode.postMessage({ type: "focusChanged", focused: false }),
);

for (const [id, type] of [
	["newMenu", "new"],
	["newOrchestration", "newOrchestration"],
	["openNavigator", "openNavigator"],
	["newSide", "newSide"],
	["board", "board"],
	["library", "library"],
	["refresh", "refresh"],
	["restartDaemon", "restartDaemon"],
	["memory", "memory"],
	["settings", "settings"],
	["businessMenu", "businessMenu"],
	["businessLibrary", "library"],
]) {
	// "Open main view" only exists in the sidebar, not in the main view.
	document
		.getElementById(id)
		?.addEventListener("click", () => vscode.postMessage({ type }));
}
document
	.getElementById("newFolder")
	?.addEventListener("click", () => createFolder(null));
document.getElementById("selectChats")?.addEventListener("click", () => {
	selectMode = !selectMode;
	if (!selectMode) selectedChats.clear();
	rerenderSelection();
});

// ------------------------------------------------------------ multi-select

function rerenderSelection() {
	if (latestSessionsData) renderSessions(latestSessionsData);
	else syncSelectBar();
}

/** The chats on screen, top to bottom, each once. */
function visibleChatIds() {
	return [
		...new Set(
			[...sessionTree.querySelectorAll(".chat-row")]
				.map((row) => row.dataset.chatId)
				.filter(Boolean),
		),
	];
}

function toggleSelected(id) {
	if (selectedChats.has(id)) selectedChats.delete(id);
	else selectedChats.add(id);
	selectAnchor = id;
	rerenderSelection();
}

/** Selects everything between the anchor and `id`, as in a file list. */
function selectRange(id) {
	const order = visibleChatIds();
	const from = order.indexOf(selectAnchor ?? id);
	const to = order.indexOf(id);
	if (to === -1) return;
	const [low, high] =
		from === -1 ? [to, to] : [Math.min(from, to), Math.max(from, to)];
	for (const chat of order.slice(low, high + 1)) selectedChats.add(chat);
	if (selectAnchor === undefined) selectAnchor = id;
	rerenderSelection();
}

function clearSelection() {
	if (!selectedChats.size && !selectMode) return;
	selectedChats.clear();
	selectMode = false;
	selectAnchor = undefined;
	rerenderSelection();
}

function moveSelected() {
	const ids = [...selectedChats];
	if (!ids.length) return;
	post("pickFolderForChats", {
		sessionIds: ids,
		folders: (latestSessionsData?.folders || [])
			.filter((item) => item.kind !== "orchestration")
			.map((item) => ({
				id: item.id,
				label: `${"  ".repeat(folderDepth(item))}${item.name}`,
			})),
	});
}

function deleteSelected() {
	const ids = [...selectedChats];
	if (ids.length) post("deleteChats", { sessionIds: ids });
}

/** The bar above the list while chats are picked: what to do with them. */
function syncSelectBar() {
	const bar = document.getElementById("selectBar");
	const toggle = document.getElementById("selectChats");
	toggle?.setAttribute("aria-pressed", String(selectMode));
	toggle?.classList.toggle("on", selectMode);
	if (!bar) return;
	const count = selectedChats.size;
	const show = (selectMode || count > 0) && navTab === "chats";
	bar.hidden = !show;
	const signature = `${show}|${count}`;
	if (bar.dataset.sig === signature) return;
	bar.dataset.sig = signature;
	bar.replaceChildren();
	if (!show) return;
	const label = element(
		"span",
		"select-count",
		count ? `${count} selected` : "Pick chats",
	);
	label.setAttribute("role", "status");
	const button = (text, title, onClick, className = "") => {
		const node = element("button", `select-act ${className}`.trim(), text);
		node.type = "button";
		node.title = title;
		node.addEventListener("click", onClick);
		return node;
	};
	const all = button("All", "Select every chat shown", () => {
		for (const id of visibleChatIds()) selectedChats.add(id);
		rerenderSelection();
	});
	const move = button(
		"Move…",
		"Move the selected chats to a folder",
		moveSelected,
	);
	const del = button(
		"Delete",
		"Delete the selected chats",
		deleteSelected,
		"danger",
	);
	move.disabled = del.disabled = count === 0;
	const done = button("Done", "Stop selecting (Esc)", clearSelection);
	bar.append(label, all, move, del, done);
}

// Arrow keys inside the header menu.
const headerMenu = document.querySelector(".new-more");
headerMenu?.addEventListener("toggle", () => {
	if (headerMenu.open)
		headerMenu.querySelector(".menu button:not(:disabled)")?.focus();
});
headerMenu
	?.querySelector(".menu")
	?.addEventListener("keydown", (event) =>
		moveInMenu(event, event.currentTarget),
	);

search.addEventListener("input", () => {
	chatQuery = search.value;
	if (latestSessionsData) renderSessions(latestSessionsData);
});
search.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && search.value) {
		event.preventDefault();
		search.value = "";
		chatQuery = "";
		if (latestSessionsData) renderSessions(latestSessionsData);
	} else if (event.key === "ArrowDown") {
		event.preventDefault();
		focusFirstRow();
	} else if (event.key === "Enter") {
		sessionTree.querySelector(".chat-row .row-main")?.click();
	}
});
// Chats | Orchestrations: two tabs, each with its own list and its own New.
function setNavTab(tab) {
	if (tab === navTab) return;
	navTab = tab;
	chatQuery = "";
	search.value = "";
	saveState();
	syncNavTabs();
	if (latestSessionsData) renderSessions(latestSessionsData);
}

function syncNavTabs() {
	const onOrchestrations = navTab === "orchestrations";
	for (const [id, active] of [
		["tabChats", !onOrchestrations],
		["tabOrchestrations", onOrchestrations],
	]) {
		const tab = document.getElementById(id);
		tab?.setAttribute("aria-selected", String(active));
		tab?.classList.toggle("active", active);
		if (tab) tab.tabIndex = active ? 0 : -1;
	}
	search.placeholder = onOrchestrations
		? "Search orchestrations"
		: "Search chats";
	search.setAttribute("aria-label", search.placeholder);
	const newButton = document.getElementById("new");
	if (newButton) {
		newButton.title = onOrchestrations ? "New orchestration" : "New chat";
		newButton.setAttribute("aria-label", newButton.title);
	}
}

document
	.getElementById("tabChats")
	?.addEventListener("click", () => setNavTab("chats"));
document
	.getElementById("tabOrchestrations")
	?.addEventListener("click", () => setNavTab("orchestrations"));
document.querySelector(".nav-tabs")?.addEventListener("keydown", (event) => {
	if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
	event.preventDefault();
	const next = navTab === "chats" ? "orchestrations" : "chats";
	setNavTab(next);
	document
		.getElementById(next === "chats" ? "tabChats" : "tabOrchestrations")
		?.focus();
});
document.getElementById("new")?.addEventListener("click", () => {
	vscode.postMessage({
		type: navTab === "orchestrations" ? "newOrchestration" : "new",
	});
});
syncNavTabs();

document.addEventListener("keydown", (event) => {
	if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
		event.preventDefault();
		search.focus();
		search.select();
	}
	if (event.key === "Escape") hideContextMenu();
});

function iconButton(name, label, onClick, className = "") {
	const button = element("button", `t-icon-btn ${className}`.trim());
	button.type = "button";
	button.innerHTML = iconSvg(name, { size: "sm" });
	button.setAttribute("aria-label", label);
	button.title = label;
	button.addEventListener("click", (event) => {
		event.stopPropagation();
		onClick(event);
	});
	return button;
}

function saveState() {
	vscode.setState({
		...vscode.getState(),
		collapsed: [...collapsedFolders],
		forksOpen: [...expandedForks],
		selectedChatId,
		groupBy,
		navTab,
		orchFilter,
	});
}

function focusFirstRow() {
	sessionTree.querySelector(".row-main")?.focus();
}

function focusables() {
	return [
		...sessionTree.querySelectorAll(".row-main, .more-btn, .confirm button"),
	];
}

function moveInMenu(event, menu) {
	if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
	event.preventDefault();
	const items = [...menu.querySelectorAll("button:not(:disabled)")];
	const index = items.indexOf(document.activeElement);
	const next =
		event.key === "Home"
			? 0
			: event.key === "End"
				? items.length - 1
				: (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
					items.length;
	items[next]?.focus();
}

// ↑/↓ move between rows, Home/End jump, Delete asks to confirm, F2 renames
// in place, Shift+F10 or the context-menu key opens the row's menu.
sessionTree.addEventListener("keydown", (event) => {
	const target = event.target;
	if (!(target instanceof HTMLElement)) return;
	const list = focusables();
	const index = list.indexOf(target);
	const focusedChat = target.closest(".chat-row")?.dataset.chatId;
	if (
		event.shiftKey &&
		focusedChat &&
		target.classList.contains("row-main") &&
		(event.key === "ArrowDown" || event.key === "ArrowUp")
	) {
		const order = visibleChatIds();
		const at = order.indexOf(focusedChat);
		const next = order[at + (event.key === "ArrowDown" ? 1 : -1)];
		event.preventDefault();
		if (!next) return;
		if (selectAnchor === undefined || !selectedChats.size) {
			selectAnchor = focusedChat;
			selectedChats.clear();
			selectedChats.add(focusedChat);
		}
		// The range from the anchor to the row moved to, so reversing shrinks it.
		selectedChats.clear();
		const low = order.indexOf(selectAnchor);
		const to = order.indexOf(next);
		for (const id of order.slice(Math.min(low, to), Math.max(low, to) + 1))
			selectedChats.add(id);
		refocusKey = `chat:${next}`;
		rerenderSelection();
		return;
	}
	if (event.key === "Escape" && (selectMode || selectedChats.size)) {
		event.preventDefault();
		clearSelection();
		return;
	}
	if (
		(event.key === "Delete" || event.key === "Backspace") &&
		selectedChats.size > 1 &&
		focusedChat &&
		selectedChats.has(focusedChat)
	) {
		event.preventDefault();
		deleteSelected();
		return;
	}
	if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
		if (index === -1) return;
		event.preventDefault();
		const next =
			event.key === "Home"
				? 0
				: event.key === "End"
					? list.length - 1
					: Math.min(
							list.length - 1,
							Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)),
						);
		if (event.key === "ArrowUp" && index === 0) search.focus();
		else list[next]?.focus();
		return;
	}
	const row = target.closest(".row");
	if (!row || !target.classList.contains("row-main")) return;
	const chatId = row.dataset.chatId;
	const folderId = row.dataset.folderId;
	if ((event.key === "Delete" || event.key === "Backspace") && chatId) {
		event.preventDefault();
		askToDelete(chatId);
	} else if (event.key === "Delete" && folderId && folderEnabled) {
		// The host asks for confirmation before deleting a folder.
		event.preventDefault();
		vscode.postMessage({ type: "deleteFolder", folderId });
	} else if (event.key === "F2") {
		event.preventDefault();
		if (chatId) startEdit({ kind: "renameChat", id: chatId });
		else if (folderId && folderEnabled)
			startEdit({ kind: "renameFolder", id: folderId });
	}
});

function askToDelete(chatId) {
	confirmingDeleteId = chatId;
	refocusKey = `confirm:${chatId}`;
	if (latestSessionsData) renderSessions(latestSessionsData);
}

// Branch pill for chats with a stored work location: blue for a chat's own
// (new/existing) worktree, amber for the shared checkout. None otherwise.
function branchPillElement(item) {
	const location = item.workLocation;
	if (!location?.branch) return undefined;
	const shared = location.mode === "shared";
	const pill = document.createElement("span");
	pill.className = `branch-pill branch-pill-${shared ? "amber" : "blue"}`;
	pill.dataset.mode = location.mode;
	pill.textContent = `\u2387 ${location.branch}`;
	pill.title = shared
		? `Shared checkout \u00b7 ${location.branch}`
		: `Worktree \u00b7 ${location.branch}`;
	return pill;
}

// ---------------------------------------------------------------- connection

/** Nothing while connected; one row at the top while the daemon is down. */
function renderConnection(data) {
	const state = data.connection || "disconnected";
	connection.dataset.state = state;
	connection.replaceChildren();
	if (state === "connected") {
		connection.className = "connection";
		return;
	}
	connection.className = "connection daemon-row";
	if (state === "reconnecting") {
		const dot = element("span", "t-dot");
		dot.setAttribute("aria-hidden", "true");
		connection.append(
			dot,
			element("span", "daemon-text", "Reconnecting to the agent daemon…"),
		);
		return;
	}
	connection.insertAdjacentHTML(
		"afterbegin",
		iconSvg("warning", { size: "sm" }),
	);
	const detail = data.detail ? String(data.detail).replace(/\.$/, "") : "";
	const text = element("span", "daemon-text", "Agent daemon is not running");
	text.title = `The agent daemon is not running${detail ? ` (${detail})` : ""}. Retry to restart it; chats update once it reconnects.`;
	connection.append(text);
	const retry = element("button", "t-btn", "Retry");
	retry.type = "button";
	retry.title = "Restart the agent daemon";
	retry.addEventListener("click", () =>
		vscode.postMessage({ type: "restartDaemon" }),
	);
	connection.append(retry);
}

// -------------------------------------------------------------- context menu

// Chat and folder right-click menus are native (webview/context in
// package.json). This small in-webview menu serves the header's own buttons
// (New ▾, Group ▾); ↑/↓ move and Esc closes it.
function hideContextMenu() {
	if (contextMenu.hidden) return;
	contextMenu.hidden = true;
	contextMenu.replaceChildren();
	contextMenu.returnFocus?.focus?.();
	contextMenu.returnFocus = undefined;
}

/** `build(add, separator)`: add(label, action, { className, checked,
 * disabled, shortcut }) appends an item. */
function fillMenu(menu, build) {
	const add = (label, action, options = {}) => {
		const button = element("button", options.className || "", label);
		button.type = "button";
		button.setAttribute(
			"role",
			options.checked === undefined ? "menuitem" : "menuitemradio",
		);
		if (options.checked !== undefined) {
			button.setAttribute("aria-checked", String(options.checked));
			button.classList.add("radio");
		}
		if (options.shortcut) {
			const key = element("kbd", "", options.shortcut);
			key.setAttribute("aria-hidden", "true");
			button.append(key);
		}
		if (options.disabled) button.disabled = true;
		button.addEventListener("click", () => {
			contextMenu.returnFocus = undefined;
			hideContextMenu();
			action();
		});
		menu.append(button);
		return button;
	};
	const separator = () => {
		if (!menu.lastElementChild || menu.lastElementChild.matches(".menu-sep"))
			return;
		const line = element("div", "menu-sep");
		line.setAttribute("role", "separator");
		menu.append(line);
	};
	build(add, separator);
	while (menu.lastElementChild?.matches(".menu-sep"))
		menu.lastElementChild.remove();
}

function placeMenu(menu, x, y) {
	menu.hidden = false;
	const bounds = menu.getBoundingClientRect();
	menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - bounds.width - 4))}px`;
	menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - bounds.height - 4))}px`;
}

function openMenuAt(event, build) {
	event.preventDefault();
	event.stopPropagation();
	hideContextMenu();
	contextMenu.returnFocus = document.activeElement;
	fillMenu(contextMenu, build);
	if (!contextMenu.childElementCount) return;
	placeMenu(contextMenu, event.clientX, event.clientY);
	(
		contextMenu.querySelector('[aria-checked="true"]') ||
		contextMenu.querySelector("button:not(:disabled)")
	)?.focus();
}

contextMenu.addEventListener("keydown", (event) =>
	moveInMenu(event, contextMenu),
);
function itemById(id) {
	return latestSessionsData?.items?.find(
		(item) => item.id === id || item.sessionId === id,
	);
}

function post(type, details = {}) {
	vscode.postMessage({ type, ...details });
}

/** What the native right-click menu (package.json webview/context) needs to
 * know about a row: its kind and the flags its `when` clauses test. */
function menuContext(folderId, chatId) {
	const chat = chatId ? itemById(chatId) : undefined;
	const folder = folderId ? foldersById.get(folderId) : undefined;
	if (chat)
		return {
			webviewSection: "chat",
			chatId: chat.id,
			chatInWorkspace: Boolean(chat.inWorkspace),
			chatFailed: chatPhase(chat) === "failed" && !chat.dismissed,
			chatHasFolder: Boolean(chat.folderId),
			chatPinned: pinnedIds.has(chat.id),
			// A chat from another repository opens, renames, pins and files into
			// folders here; the actions that need its own window stay hidden.
			chatForeign: Boolean(chat.foreign),
			foldersEnabled: folderEnabled,
			preventDefaultContextMenuItems: true,
		};
	if (folder?.kind === "orchestration") {
		const summary = latestSessionsData?.orchestrations?.find(
			(item) => item.id === folder.id,
		);
		return {
			webviewSection: "orchestration",
			folderId: folder.id,
			orchestrationParent: Boolean(
				summary?.parentSessionId || folder.parentSessionId,
			),
			preventDefaultContextMenuItems: true,
		};
	}
	if (folder)
		return {
			webviewSection: "folder",
			folderId: folder.id,
			preventDefaultContextMenuItems: true,
		};
	return {
		webviewSection: "list",
		foldersEnabled: folderEnabled,
		preventDefaultContextMenuItems: true,
	};
}

/** Mark a row so the host shows its native menu, and remember the folder it
 * belongs to as the target for "New folder". */
function bindContextMenu(target, folderId, chatId) {
	target.dataset.vscodeContext = JSON.stringify(menuContext(folderId, chatId));
	target.addEventListener("contextmenu", () => setActiveFolder(folderId));
}

/** A native menu item was chosen: run it for the row it was opened on. */
function runMenuAction(action, chatId, folderId) {
	const chat = chatId ? itemById(chatId) : undefined;
	const folder = folderId ? foldersById.get(folderId) : undefined;
	switch (action) {
		case "open":
			if (chat) openChat(chat);
			break;
		case "openSide":
			if (chat) post("side", { sessionId: chat.id });
			break;
		case "openWindow":
			if (chat) post("openInNewWindow", { sessionId: chat.id });
			break;
		case "showInGrid":
			if (chat) post("focusInWorkspace", { sessionId: chat.id });
			break;
		case "addToGrid":
			if (chat) post("addToWorkspace", { sessionId: chat.id });
			break;
		case "rename":
			if (chat) startEdit({ kind: "renameChat", id: chat.id });
			break;
		case "pin":
		case "unpin":
			if (chat)
				post("pinChat", { sessionId: chat.id, pinned: action === "pin" });
			break;
		case "fork":
			if (chat) post("forkChat", { sessionId: chat.id });
			break;
		case "export":
			if (chat) post("exportChat", { sessionId: chat.id });
			break;
		case "dismissFailure":
			if (chat) post("dismissFailures", { ids: [chat.sessionId || chat.id] });
			break;
		case "delete":
			if (chat) askToDelete(chat.id);
			break;
		case "moveTop":
			if (chat) post("moveChatToFolder", { sessionId: chat.id });
			break;
		case "moveChoose":
			if (chat)
				post("pickFolderForChat", {
					sessionId: chat.id,
					folders: (latestSessionsData?.folders || [])
						.filter(
							(item) =>
								item.kind !== "orchestration" && item.id !== chat.folderId,
						)
						.map((item) => ({
							id: item.id,
							label: `${"  ".repeat(folderDepth(item))}${item.name}`,
						})),
				});
			break;
		case "moveNew":
		case "newFolder":
			createFolder(null);
			break;
		case "newChatHere":
			if (folder) post("newChatInFolder", { folderId: folder.id });
			break;
		case "newSubfolder":
			if (folder) createFolder(folder.id);
			break;
		case "renameFolder":
		case "renameOrchestration":
			if (folder) startEdit({ kind: "renameFolder", id: folder.id });
			break;
		case "deleteFolder":
		case "deleteOrchestration":
			if (folder) post("deleteFolder", { folderId: folder.id });
			break;
		case "openParent": {
			const summary = latestSessionsData?.orchestrations?.find(
				(item) => item.id === folderId,
			);
			const parentId = summary?.parentSessionId || folder?.parentSessionId;
			if (parentId) post("open", { sessionId: parentId });
			break;
		}
		case "openOnGrid":
			if (folder) post("openOrchestrationOnGrid", { folderId: folder.id });
			break;
		case "openOrchestration":
			if (folder) post("openOrchestration", { folderId: folder.id });
			break;
		case "reviewChildChanges":
			post("reviewWorktrees");
			break;
		case "newChat":
			post("new");
			break;
	}
}

function showGroupMenu(event) {
	openMenuAt(event, (add) => {
		const choices = byCity()
			? [
					["city", "City"],
					["status", "Status"],
				]
			: [
					["folder", "Folder"],
					["status", "Status"],
					["repo", "Repo"],
				];
		for (const [value, label] of choices) {
			if (value === "repo" && inBusinessView()) continue;
			add(
				label,
				() => {
					groupBy = value;
					saveState();
					refocusKey = "group-toggle";
					if (latestSessionsData) renderSessions(latestSessionsData);
				},
				{ checked: activeGroup() === value },
			);
		}
	});
}

function folderDepth(folder, seen = new Set()) {
	if (!folder?.parentId || seen.has(folder.id)) return 0;
	seen.add(folder.id);
	return 1 + folderDepth(foldersById.get(folder.parentId), seen);
}

document.addEventListener("click", (event) => {
	if (!contextMenu.contains(event.target)) hideContextMenu();
});
window.addEventListener("blur", hideContextMenu);
bindContextMenu(sessions, undefined);

// ---------------------------------------------------------- inline editing

// Folders are created and chats and folders renamed in place, like a file
// explorer: the row's name becomes a text field. Enter saves, Esc cancels,
// leaving the field saves (or cancels a new folder left empty).

/** The default name for a new folder: "New folder", then "New folder 2"… */
function newFolderName(parentId) {
	const taken = new Set(
		(latestSessionsData?.folders || [])
			.filter((folder) => (folder.parentId || null) === (parentId || null))
			.map((folder) => folder.name.trim().toLocaleLowerCase()),
	);
	let name = "New folder";
	for (let index = 2; taken.has(name.toLocaleLowerCase()); index++)
		name = `New folder ${index}`;
	return name;
}

/** Same rule as the host's chatFolderNameClash(): sibling folders need
 * distinct names. */
function folderNameError(name, parentId, exceptId) {
	if (!name) return "A folder name is required.";
	if (name.length > 120) return "Folder names can be up to 120 characters.";
	const lower = name.toLocaleLowerCase();
	const clash = (latestSessionsData?.folders || []).some(
		(folder) =>
			folder.id !== exceptId &&
			(folder.parentId || null) === (parentId || null) &&
			folder.name.trim().toLocaleLowerCase() === lower,
	);
	return clash ? `A folder named “${name}” is already here.` : "";
}

function editOriginal(edit) {
	if (edit.kind === "renameFolder") return foldersById.get(edit.id)?.name || "";
	if (edit.kind === "renameChat") return itemById(edit.id)?.title || "";
	return "";
}

function startEdit(edit) {
	if (!latestSessionsData) return;
	if (edit.kind !== "renameChat" && !folderEnabled) {
		post("createFolder");
		return;
	}
	hideContextMenu();
	confirmingDeleteId = undefined;
	const chat = edit.kind === "renameChat" ? itemById(edit.id) : undefined;
	if (edit.kind === "renameChat" && !chat) return;
	if (edit.kind === "renameFolder" && !foldersById.has(edit.id)) return;
	// The row has to be on screen to edit it: folders only show when
	// grouped by folder and not searching; a chat's folders must be open.
	if (edit.kind !== "renameChat") {
		groupBy = "folder";
		chatQuery = "";
		search.value = "";
	}
	const parentId =
		edit.kind === "newFolder"
			? edit.parentId || undefined
			: edit.kind === "renameFolder"
				? foldersById.get(edit.id)?.parentId
				: chat?.folderId;
	const seen = new Set();
	for (
		let id = parentId;
		id && !seen.has(id);
		id = foldersById.get(id)?.parentId
	) {
		seen.add(id);
		collapsedFolders.delete(id);
	}
	if (edit.kind === "renameChat") {
		expandedLists.add(
			chat.folderId ? `folder:${chat.folderId}` : "group:recent",
		);
		collapsedFolders.delete("group:recent");
	}
	saveState();
	const value =
		edit.value ??
		(edit.kind === "newFolder"
			? newFolderName(edit.parentId)
			: editOriginal(edit));
	editing = {
		...edit,
		chatId: chat?.id,
		value,
		original: editOriginal(edit),
		error: edit.error || "",
		selection: edit.error ? [value.length, value.length] : [0, value.length],
	};
	if (edit.kind === "newFolder") setActiveFolder(edit.parentId);
	renderSessions(latestSessionsData);
}

function editMatches(kind, id) {
	if (!editing || editing.kind !== kind) return false;
	return kind === "newFolder"
		? (editing.parentId || null) === (id || null)
		: editing.id === id || editing.chatId === id;
}

function cancelEdit() {
	if (!editing) return;
	const edit = editing;
	editing = null;
	refocusKey =
		edit.kind === "renameChat"
			? `chat:${edit.chatId}`
			: edit.kind === "renameFolder"
				? `folder:${edit.id}`
				: edit.parentId
					? `folder:${edit.parentId}`
					: undefined;
	renderSessions(latestSessionsData);
}

function commitEdit() {
	if (!editing) return;
	const edit = editing;
	const name = edit.value.trim();
	if (edit.kind === "newFolder" && !name) return cancelEdit();
	if (edit.kind !== "newFolder" && name === edit.original) return cancelEdit();
	const error =
		edit.kind === "renameChat"
			? name
				? ""
				: "A chat title is required."
			: folderNameError(
					name,
					edit.kind === "newFolder"
						? edit.parentId
						: foldersById.get(edit.id)?.parentId,
					edit.kind === "renameFolder" ? edit.id : undefined,
				);
	if (error) {
		edit.error = error;
		edit.selection = [edit.value.length, edit.value.length];
		renderSessions(latestSessionsData);
		return;
	}
	editing = null;
	// Show the new name right away; the host's refresh confirms it.
	if (edit.kind === "newFolder") {
		post("createFolder", { folderId: edit.parentId, name });
		latestSessionsData.folders = [
			...(latestSessionsData.folders || []),
			{
				id: `pending:${Date.now()}`,
				name,
				parentId: edit.parentId,
				pending: true,
			},
		];
	} else if (edit.kind === "renameFolder") {
		post("renameFolder", { folderId: edit.id, name });
		const folder = foldersById.get(edit.id);
		if (folder) folder.name = name;
		refocusKey = `folder:${edit.id}`;
	} else {
		post("renameChat", { sessionId: edit.chatId, title: name });
		const chat = itemById(edit.chatId);
		if (chat) chat.title = name;
		refocusKey = `chat:${edit.chatId}`;
	}
	renderSessions(latestSessionsData);
}

/** The text field that replaces a row's name while it is edited. */
function inlineEditor(label) {
	const wrap = element("span", "inline-edit");
	const input = element("input", "inline-input");
	input.type = "text";
	input.value = editing.value;
	input.dataset.editInput = "true";
	input.spellcheck = false;
	input.autocomplete = "off";
	input.maxLength = 200;
	input.setAttribute("aria-label", label);
	const remember = () => {
		if (!editing) return;
		editing.value = input.value;
		editing.selection = [input.selectionStart ?? 0, input.selectionEnd ?? 0];
	};
	input.addEventListener("input", () => {
		remember();
		if (editing?.error) {
			editing.error = "";
			input.removeAttribute("aria-invalid");
			wrap.querySelector(".inline-error")?.remove();
		}
	});
	input.addEventListener("keyup", remember);
	input.addEventListener("select", remember);
	input.addEventListener("keydown", (event) => {
		event.stopPropagation();
		if (event.key === "Enter") {
			event.preventDefault();
			remember();
			commitEdit();
		} else if (event.key === "Escape") {
			event.preventDefault();
			cancelEdit();
		}
	});
	input.addEventListener("blur", () => {
		// A re-render replaces the field; that is not the user leaving it.
		if (rendering || !input.isConnected || !editing) return;
		remember();
		if (editing.error) cancelEdit();
		else commitEdit();
	});
	for (const type of ["click", "dblclick", "pointerdown", "mousedown"])
		input.addEventListener(type, (event) => event.stopPropagation());
	// Typing in the field must not start a row drag.
	wrap.addEventListener("dragstart", (event) => {
		event.preventDefault();
		event.stopPropagation();
	});
	wrap.append(input);
	if (editing.error) {
		input.setAttribute("aria-invalid", "true");
		const id = `inline-error-${Math.random().toString(36).slice(2, 8)}`;
		const message = element("span", "inline-error", editing.error);
		message.id = id;
		message.setAttribute("role", "alert");
		input.setAttribute("aria-describedby", id);
		wrap.append(message);
	}
	return wrap;
}

/** The placeholder row a new folder is named in. */
function newFolderRow(parentId) {
	const depth = parentId ? folderDepth(foldersById.get(parentId)) + 1 : 0;
	const row = element("div", "row group-row folder-row editing new-folder-row");
	if (depth) row.style.setProperty("--depth", String(depth));
	const main = element("span", "row-main section-toggle editing-main");
	main.insertAdjacentHTML(
		"beforeend",
		iconSvg("chevron-right", { size: "sm" }),
	);
	main.lastElementChild.classList.add("chevron");
	main.append(
		inlineEditor(
			parentId
				? `Name the new folder inside ${foldersById.get(parentId)?.name || "this folder"}`
				: "Name the new folder",
		),
	);
	row.append(main);
	const wrapper = element("section", "chat-folder");
	wrapper.append(row);
	return wrapper;
}

/** After a re-render, put the caret back where it was in the field. */
function restoreEditor() {
	if (!editing) return;
	const input = sessionTree.querySelector("[data-edit-input]");
	if (!input) return;
	input.focus({ preventScroll: true });
	const [start, end] = editing.selection || [0, input.value.length];
	input.setSelectionRange(start, end);
	input.scrollIntoView({ block: "nearest" });
}

// Double-click a folder's name to rename it (the two clicks toggle it
// closed and open again, leaving it as it was).
sessionTree.addEventListener("dblclick", (event) => {
	if (!folderEnabled || editing) return;
	const row = event.target.closest?.(".folder-row[data-folder-id]");
	if (!row || !event.target.closest(".group-name")) return;
	event.preventDefault();
	startEdit({ kind: "renameFolder", id: row.dataset.folderId });
});

// ------------------------------------------------------------------- folders

function setActiveFolder(folderId) {
	activeFolderId = folderId;
	for (const row of sessions.querySelectorAll(".folder-row"))
		row.classList.toggle("folder-active", row.dataset.folderId === folderId);
}

/** "+" / New folder / New subfolder: a new row, named in place. */
function createFolder(parentId = activeFolderId) {
	if (!folderEnabled) {
		// The host explains that folders need an open repository.
		vscode.postMessage({ type: "createFolder" });
		return;
	}
	parentId ||= undefined;
	if (parentId && foldersById.get(parentId)?.kind === "orchestration")
		parentId = undefined;
	startEdit({ kind: "newFolder", parentId });
}

function acceptsChatDrop(event) {
	return event.dataTransfer?.types.includes("application/x-hitchquill-chat");
}

function acceptsFolderDrop(event) {
	return event.dataTransfer?.types.includes("application/x-hitchquill-folder");
}

function makeDropTarget(element, folderId) {
	element.addEventListener("dragover", (event) => {
		if (!acceptsChatDrop(event) && !acceptsFolderDrop(event)) return;
		event.preventDefault();
		event.stopPropagation();
		event.dataTransfer.dropEffect = "move";
		element.classList.add("drop-target");
	});
	element.addEventListener("dragleave", (event) => {
		if (!element.contains(event.relatedTarget))
			element.classList.remove("drop-target");
	});
	element.addEventListener("drop", (event) => {
		element.classList.remove("drop-target");
		if (!acceptsChatDrop(event) && !acceptsFolderDrop(event)) return;
		event.preventDefault();
		event.stopPropagation();
		if (acceptsFolderDrop(event)) {
			const draggedFolderId = event.dataTransfer.getData(
				"application/x-hitchquill-folder",
			);
			if (draggedFolderId && draggedFolderId !== folderId)
				vscode.postMessage({
					type: "moveFolder",
					folderId: draggedFolderId,
					sourceId: folderId,
				});
			return;
		}
		const many = event.dataTransfer.getData("application/x-hitchquill-chats");
		if (many) {
			try {
				const sessionIds = JSON.parse(many);
				if (Array.isArray(sessionIds) && sessionIds.length) {
					selectedChats.clear();
					selectMode = false;
					vscode.postMessage({
						type: "moveChatsToFolder",
						sessionIds,
						folderId,
					});
					return;
				}
			} catch {}
		}
		const sessionId = event.dataTransfer.getData(
			"application/x-hitchquill-chat",
		);
		if (sessionId)
			vscode.postMessage({ type: "moveChatToFolder", sessionId, folderId });
	});
}

function flushPendingRender() {
	if (!pendingSessionsData) return;
	const pending = pendingSessionsData;
	pendingSessionsData = undefined;
	renderSessions(pending);
}

// ---------------------------------------------------------------------- rows

function openChat(item) {
	selectChat(item.id);
	vscode.postMessage({
		type: "open",
		sessionId: item.id,
	});
}

/** The highlighted row: the chat in the active editor when the host says
 * which one that is, otherwise the one last opened from here. */
function selectedId() {
	return highlightedChatId(latestSessionsData?.items, selectedChatId);
}

function selectChat(id) {
	if (selectedChatId === id) return;
	selectedChatId = id;
	saveState();
	// Highlight right away; the next snapshot from the host is authoritative.
	for (const row of sessionTree.querySelectorAll(".chat-row"))
		row.classList.toggle("selected", row.dataset.chatId === id);
}

function parseTime(value) {
	if (typeof value === "number") return value;
	const parsed = Date.parse(value || "");
	return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** "Waiting for build · 3:12 of ~6:00" while a timed step runs. */
function stepLine(item, now) {
	const step = item.step;
	const started = parseTime(step?.startedAt);
	if (!step || !Number.isFinite(started)) return "";
	const label = step.label || item.activity || "Working…";
	return `${label} · ${estimateProgress(now - started, step.estimateMs).text}`;
}

/** The second line: the ask (amber), what it is doing, why it failed —
 * or nothing, so settled chats stay one line. */
function rowSentence(item, now) {
	if (isRunning(item) && item.step) return stepLine(item, now);
	const sentence = chatSubline(item).replace(/^Approve: /, "Approve ");
	if (sentence) return sentence;
	return chatPhase(item) === "draft" ? "Not started yet" : "";
}

function modeLabel(item) {
	if (item.draft) return "Draft";
	const mode = String(item.mode || "agent").toLowerCase();
	return mode === "agent" ? "" : mode.charAt(0).toUpperCase() + mode.slice(1);
}

/** Right-hand meta: a worktree tag for orchestration children, else the age
 * (or elapsed time while running). Line counts are not shown here: a chat's
 * edits added up overstate what changed, and the chat itself has the real diff. */
function rowMeta(item, now, { worktreeTag } = {}) {
	const meta = element("span", "row-meta");
	if (worktreeTag) {
		const tag = element("span", "wt-tag", worktreeTag.label);
		tag.title = worktreeTag.title;
		meta.append(tag);
	} else {
		const time = element("time", "", chatTime(item, now));
		const at = parseTime(item.activityAt || item.updatedAt || item.createdAt);
		if (Number.isFinite(at)) {
			time.dateTime = new Date(at).toISOString();
			time.title = formatRelativeLong(at, now);
		}
		meta.append(time);
	}
	return meta;
}

/** Forks nested under a chat, newest activity first. */
function forksOf(item) {
	return forkIndex.get(item.sessionId || item.id) || [];
}

/** Every fork below a chat, however deep (a fork of a fork counts too). */
function allForks(item, seen = new Set()) {
	const out = [];
	for (const fork of forksOf(item)) {
		const key = fork.sessionId || fork.id;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(fork, ...allForks(fork, seen));
	}
	return out;
}

/** A chat row; when forks were made from it, they sit under it behind a
 * fold, so a fork reads as part of its chat and not as another chat. */
function makeSession(item, options = {}) {
	const row = makeSessionRow(item, options);
	const forks =
		options.keyPrefix && options.keyPrefix !== "chat" ? [] : forksOf(item);
	if (!forks.length || (options.depth || 0) > 8) return row;
	const everyFork = allForks(item);
	const id = item.sessionId || item.id;
	const open =
		expandedForks.has(id) || everyFork.some((fork) => fork.id === selectedId());
	const toggle = element("button", "fork-toggle");
	toggle.type = "button";
	toggle.dataset.focusKey = `forks:${item.id}`;
	toggle.append(element("span", "fork-count", String(everyFork.length)));
	toggle.insertAdjacentHTML("afterbegin", iconSvg("fork", { size: "sm" }));
	toggle.insertAdjacentHTML(
		"beforeend",
		iconSvg(open ? "chevron-down" : "chevron-right", { size: "sm" }),
	);
	const label = `${everyFork.length} fork${everyFork.length === 1 ? "" : "s"} of ${item.title}`;
	toggle.title = open ? `Hide ${label}` : `Show ${label}`;
	toggle.setAttribute("aria-label", toggle.title);
	toggle.setAttribute("aria-expanded", String(open));
	toggle.addEventListener("click", (event) => {
		event.stopPropagation();
		if (expandedForks.has(id)) expandedForks.delete(id);
		else expandedForks.add(id);
		saveState();
		refocusKey = `forks:${item.id}`;
		if (latestSessionsData) renderSessions(latestSessionsData);
	});
	row.append(toggle);
	row.classList.add("has-forks");
	row.sig = JSON.stringify([row.sig, open, everyFork.length]);
	const group = element("div", "fork-group");
	group.dataset.chatId = `fork-group:${item.id}`;
	group.append(row);
	if (open) {
		const nested = element("div", "fork-children");
		nested.setAttribute("role", "list");
		for (const fork of forks)
			nested.append(
				makeSession(fork, {
					...options,
					depth: (options.depth || 0) + 1,
					child: false,
					fork: true,
					worktreeTag: undefined,
				}),
			);
		group.append(nested);
	}
	return group;
}

function makeSessionRow(
	item,
	{
		fork,
		now,
		parentFolderId,
		showFolder,
		showCity,
		worktreeTag,
		child,
		depth = 0,
		keyPrefix = "chat",
	} = {},
) {
	const row = element("div", "row chat-row");
	row.setAttribute("role", "listitem");
	row.dataset.chatId = item.id;
	if (parentFolderId) row.dataset.parentFolderId = parentFolderId;
	row.classList.toggle("open", Boolean(item.open));
	row.classList.toggle("child", Boolean(child));
	row.classList.toggle("fork-row", Boolean(fork));
	if (depth) row.style.setProperty("--depth", String(depth));
	row.classList.toggle("selected", item.id === selectedId());
	const picked = selectedChats.has(item.id);
	row.classList.toggle("picked", picked);
	row.draggable = true;
	bindContextMenu(row, item.folderId, item.id);
	row.addEventListener("dragstart", (event) => {
		draggingChatId = item.id;
		row.classList.add("dragging");
		event.dataTransfer.effectAllowed = "copyMove";
		event.dataTransfer.setData("application/x-hitchquill-chat", item.id);
		event.dataTransfer.setData("text/plain", item.title);
		// Dragging one of several picked chats takes them all.
		if (selectedChats.size > 1 && selectedChats.has(item.id))
			event.dataTransfer.setData(
				"application/x-hitchquill-chats",
				JSON.stringify([...selectedChats]),
			);
	});
	row.addEventListener("dragend", () => {
		draggingChatId = undefined;
		row.classList.remove("dragging");
		flushPendingRender();
	});

	if (confirmingDeleteId === item.id) {
		row.classList.add("confirming");
		const confirm = element("div", "confirm");
		confirm.setAttribute("role", "group");
		confirm.setAttribute("aria-label", `Delete ${item.title}?`);
		// Deleting a chat takes the side chats and forks made from it too; say so.
		const madeFromIt = (latestSessionsData?.items || []).filter(
			(other) =>
				other.parentSessionId &&
				other.parentSessionId === (item.sessionId || item.id),
		).length;
		const question = element(
			"span",
			"confirm-text",
			madeFromIt > 0
				? `Delete “${item.title}” and the ${madeFromIt} chat${madeFromIt === 1 ? "" : "s"} made from it?`
				: `Delete “${item.title}”?`,
		);
		const yes = element("button", "t-btn danger", "Delete");
		yes.type = "button";
		yes.dataset.focusKey = `confirm:${item.id}`;
		yes.addEventListener("click", () => {
			confirmingDeleteId = undefined;
			vscode.postMessage({ type: "delete", sessionId: item.id });
		});
		const no = element("button", "t-btn t-ghost", "Cancel");
		no.type = "button";
		const cancel = () => {
			confirmingDeleteId = undefined;
			refocusKey = `${keyPrefix}:${item.id}`;
			if (latestSessionsData) renderSessions(latestSessionsData);
		};
		no.addEventListener("click", cancel);
		confirm.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				event.stopPropagation();
				cancel();
			}
		});
		confirm.append(question, yes, no);
		row.append(confirm);
		return row;
	}

	const renaming = keyPrefix === "chat" && editMatches("renameChat", item.id);
	const open = element(renaming ? "div" : "button", "row-main");
	if (!renaming) open.type = "button";
	else open.classList.add("editing-main");
	open.dataset.focusKey = `${keyPrefix}:${item.id}`;
	const dot = element("span", "t-dot");
	dot.dataset.state = dotState(item);
	dot.setAttribute("aria-hidden", "true");
	if (selectMode || selectedChats.size) {
		open.setAttribute("aria-pressed", String(picked));
		dot.classList.add("pick-box");
		dot.textContent = picked ? "✓" : "";
	}
	const copy = element("span", "row-text");
	copy.append(
		renaming
			? inlineEditor(`Rename ${item.title}`)
			: element("span", "row-title", item.title),
	);
	if (pinnedIds.has(item.id)) {
		row.classList.add("pinned");
		copy.firstElementChild?.insertAdjacentHTML(
			"afterbegin",
			iconSvg("pin", { size: "sm" }),
		);
		copy.firstElementChild?.firstElementChild?.classList.add("pin-mark");
	}
	const phase = chatPhase(item);
	let sub = rowSentence(item, now);
	// Idle chats say what they were last about, so similar titles stay apart.
	let previewLine = false;
	if (!sub && item.preview) {
		sub = String(item.preview)
			.replace(/[`*_#>]+/g, "")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 160);
		previewLine = Boolean(sub);
	}
	if (showFolder)
		sub = [folderNames.get(item.folderId) || "Recent", sub]
			.filter(Boolean)
			.join(" · ");
	// Outside its city's own group, a chat says which city it is in.
	// "always" in lists that mix cities; otherwise only another city's chat.
	const city =
		byCity() && (showCity === "always" || (showCity && item.city))
			? cityOf(item.city)
			: undefined;
	if (city) {
		const tag = element("span", "city-mark", city.name);
		tag.title = city.personal ? "No project" : `In ${city.name}`;
		tag.style.setProperty("--city", city.accent || "var(--t-accent)");
		copy.classList.add("with-city");
		copy.prepend(tag);
	}
	if (sub || (item.worktree && !worktreeTag)) {
		const line = element("span", "row-sub", sub);
		if (previewLine) line.classList.add("preview");
		if (needsYou(item) && phase !== "failed") line.classList.add("attn");
		else if (phase === "failed") line.classList.add("fail");
		if (isRunning(item) && item.step && !showFolder) {
			line.dataset.stepStart = String(parseTime(item.step.startedAt));
			line.dataset.stepEstimate = String(item.step.estimateMs || "");
			line.dataset.stepLabel = item.step.label || item.activity || "Working…";
		}
		line.title = sub;
		// A chat in its own worktree says which, after the sentence.
		if (item.worktree && !worktreeTag) {
			if (sub) line.append(" · ");
			const tag = element("span", "wt-tag", basename(item.worktree));
			tag.title = String(item.worktree);
			line.append(tag);
		}
		copy.append(line);
	}
	const branch = branchPillElement(item);
	if (branch) copy.append(branch);
	const meta = rowMeta(item, now, { worktreeTag });
	open.append(dot, copy, meta);
	const mode = modeLabel(item);
	open.title = [
		item.title,
		mode,
		item.model ? modelDisplayName(item.model) : "",
	]
		.filter(Boolean)
		.join(" · ");
	open.setAttribute(
		"aria-label",
		[
			item.title,
			item.orchestrationParent ? "Orchestration parent" : "",
			phaseLabel(item),
			sub,
			worktreeTag ? `Worktree ${worktreeTag.title}` : "",
			item.worktree ? `Worktree ${basename(item.worktree)}` : "",
			mode ? `${mode} mode` : "",
			item.open ? "Open in a tab" : "",
			item.model ? modelDisplayName(item.model) : "",
		]
			.filter(Boolean)
			.join(". "),
	);
	open.addEventListener("click", (event) => {
		if (event.shiftKey) {
			event.preventDefault();
			selectRange(item.id);
			return;
		}
		if (event.metaKey || event.ctrlKey || selectMode) {
			event.preventDefault();
			toggleSelected(item.id);
			return;
		}
		if (selectedChats.size) {
			selectedChats.clear();
			selectAnchor = undefined;
		}
		setActiveFolder(item.folderId);
		openChat(item);
	});
	open.addEventListener("focus", () => setActiveFolder(item.folderId));

	// Every action is in the right-click menu; the row shows only its state.
	row.append(open);
	row.sig = JSON.stringify([
		renderContext,
		itemSignature(item),
		parentFolderId,
		showFolder,
		worktreeTag,
		child,
		depth,
		keyPrefix,
		fork,
	]);
	return row;
}

/**
 * A group header: "Waiting for you 2", "Quick replies 8", "Recent 13".
 * Collapsible groups are a button with a chevron; `trail` holds hover
 * actions (new subfolder, open the orchestration board).
 */
function groupHeader({
	key,
	label,
	count,
	icon,
	className = "",
	collapsible = true,
	ariaLabel,
	depth = 0,
	focusKey = `group:${key}`,
	onToggle,
	/** When set, clicking the row opens something; only the chevron (or
	 * Left/Right on the keyboard) folds it. */
	onOpen,
	editor,
}) {
	const header = element("div", `row group-row ${className}`.trim());
	header.setAttribute("role", "heading");
	header.setAttribute("aria-level", String(Math.min(6, 2 + depth)));
	if (depth) header.style.setProperty("--depth", String(depth));
	const collapsed = collapsedFolders.has(key);
	const main = element(
		collapsible && !editor ? "button" : "span",
		collapsible ? "row-main section-toggle" : "group-label",
	);
	if (editor) {
		main.classList.add("editing-main");
		main.dataset.focusKey = focusKey;
		main.insertAdjacentHTML(
			"beforeend",
			iconSvg(collapsed ? "chevron-right" : "chevron-down", { size: "sm" }),
		);
		main.lastElementChild.classList.add("chevron");
	} else if (collapsible) {
		main.type = "button";
		main.dataset.focusKey = focusKey;
		main.setAttribute("aria-expanded", String(!collapsed));
		main.insertAdjacentHTML(
			"beforeend",
			iconSvg(collapsed ? "chevron-right" : "chevron-down", { size: "sm" }),
		);
		main.lastElementChild.classList.add("chevron");
		const fold = (collapse) => {
			if (collapse === undefined)
				collapse = !collapsedFolders.has(key) ? true : false;
			if (collapse) collapsedFolders.add(key);
			else collapsedFolders.delete(key);
			saveState();
			refocusKey = focusKey;
			onToggle?.();
			renderSessions(latestSessionsData);
		};
		main.addEventListener("click", (event) => {
			if (onOpen && !event.target.closest(".chevron")) {
				onToggle?.();
				onOpen();
				return;
			}
			fold();
		});
		if (onOpen)
			main.addEventListener("keydown", (event) => {
				if (event.key === "ArrowLeft" && !collapsedFolders.has(key)) {
					event.preventDefault();
					fold(true);
				} else if (event.key === "ArrowRight" && collapsedFolders.has(key)) {
					event.preventDefault();
					fold(false);
				}
			});
	}
	if (icon) {
		main.insertAdjacentHTML("beforeend", iconSvg(icon.name, { size: "sm" }));
		main.lastElementChild.classList.add(icon.className || "group-icon");
	}
	main.append(editor || element("span", "group-name", label));
	if (count !== undefined) main.append(element("span", "n", String(count)));
	if (ariaLabel) main.setAttribute("aria-label", ariaLabel);
	const trail = element("span", "group-trail");
	header.append(main, trail);
	header.sig = JSON.stringify([
		renderContext,
		key,
		label,
		count,
		className,
		depth,
		ariaLabel,
		icon,
		Boolean(editor),
		collapsed,
		activeFolderId,
		foldersById.get(key) ?? null,
		latestSessionsData?.orchestrations?.find((item) => item.id === key) ?? null,
	]);
	return { header, trail, collapsed };
}

function groupToggle() {
	const toggle = element("button", "group-toggle");
	toggle.type = "button";
	toggle.dataset.focusKey = "group-toggle";
	toggle.setAttribute("aria-haspopup", "menu");
	toggle.setAttribute(
		"aria-label",
		`Group chats by ${GROUP_LABELS[activeGroup()]}`,
	);
	toggle.title = "Group chats by folder, status or repository";
	toggle.append(
		`Group: ${GROUP_LABELS[activeGroup()]} `,
		element("span", "caret", "▾"),
	);
	toggle.lastChild.setAttribute("aria-hidden", "true");
	toggle.addEventListener("click", (event) => {
		event.stopPropagation();
		const bounds = toggle.getBoundingClientRect();
		showGroupMenu({
			clientX: bounds.left,
			clientY: bounds.bottom + 2,
			preventDefault() {},
			stopPropagation() {},
		});
	});
	return toggle;
}

function appendLimited(container, items, key, render, limit = SHOW_LIMIT) {
	const expanded = expandedLists.has(key);
	const shown = expanded ? items : items.slice(0, limit);
	for (const item of shown) container.append(render(item));
	const hidden = items.length - shown.length;
	if (hidden > 0 || (expanded && items.length > limit)) {
		const more = element(
			"button",
			"more-btn",
			hidden > 0 ? `Show ${hidden} more` : "Show fewer",
		);
		more.type = "button";
		more.dataset.focusKey = `more:${key}`;
		more.addEventListener("click", () => {
			if (expandedLists.has(key)) expandedLists.delete(key);
			else expandedLists.add(key);
			refocusKey = `more:${key}`;
			renderSessions(latestSessionsData);
		});
		more.sig = JSON.stringify([renderContext, key, hidden, expanded]);
		container.append(more);
	}
}

function basename(path) {
	return String(path || "")
		.split(/[\\/]/)
		.filter(Boolean)
		.at(-1);
}

/** The repository a chat belongs to, for "Group: repo". */
function repoLabel(item) {
	return (
		item.repo ||
		item.repoName ||
		basename(item.repoRoot) ||
		basename(item.workspaceRoot) ||
		"This repository"
	);
}

// -------------------------------------------------------------------- render

// The host re-sends the whole list on almost every agent event. Rebuilding
// the DOM for a list that did not visibly change made it flicker (and drop
// hover and focus), so identical snapshots are skipped. Timestamps are bucketed
// to the minute: the row ages tick on their own.
let lastSessionsSignature = "";

function sessionsSignature(data) {
	const minute = (value) => {
		const at = Date.parse(value || "");
		return Number.isFinite(at) ? Math.floor(at / 60_000) : value;
	};
	return JSON.stringify({
		...data,
		items: (data.items || []).map((item) => ({
			...item,
			activityAt: minute(item.activityAt),
			updatedAt: minute(item.updatedAt),
		})),
	});
}

function renderIncomingSessions(data) {
	// Business users get one visible Menu button instead of the developer
	// menu (they would otherwise have to know a keyboard shortcut for it).
	const business = data.edition === "business";
	document.body.dataset.edition = business ? "business" : "developer";
	// The Menu (HitchQuill Home) is for both editions: with editors open, the
	// developer edition had no way to it but closing every tab.
	// In the app shell the top bar carries Headquarters (the Menu) and the
	// Library, so the navigator does not repeat them.
	const shell = data.shell === true;
	document.body.dataset.shell = shell ? "on" : "off";
	// In the app shell, Orchestrations has its own screen in the top bar: the
	// list here is chats only.
	const orchestrationsTab = document.getElementById("tabOrchestrations");
	if (orchestrationsTab) orchestrationsTab.hidden = shell;
	if (shell && navTab === "orchestrations") setNavTab("chats");
	const menuButton = document.getElementById("businessMenu");
	if (menuButton) menuButton.hidden = shell;
	const libraryButton = document.getElementById("businessLibrary");
	if (libraryButton) libraryButton.hidden = !business || shell;
	const more = document.querySelector(".new-more");
	if (more) more.hidden = business;
	const signature = sessionsSignature(data);
	if (signature === lastSessionsSignature && !pendingSessionsData) {
		latestSessionsData = data;
		return;
	}
	lastSessionsSignature = signature;
	renderSessions(data);
}

function renderSessions(data) {
	if (draggingChatId || draggingFolderId) {
		pendingSessionsData = data;
		return;
	}
	rendering = true;
	try {
		renderSessionsNow(data);
	} finally {
		rendering = false;
	}
	restoreEditor();
}

function renderSessionsNow(data) {
	latestSessionsData = data;
	const now = Date.now();
	folderEnabled = Boolean(data.folderEnabled);
	sessions.dataset.vscodeContext = JSON.stringify(menuContext());
	foldersById = new Map(
		(data.folders || []).map((folder) => [folder.id, folder]),
	);
	folderNames = new Map(
		[...foldersById].map(([id, folder]) => [id, folder.name]),
	);
	if (activeFolderId && !foldersById.has(activeFolderId))
		activeFolderId = undefined;
	// The row being edited went away (deleted elsewhere): stop editing.
	if (
		editing &&
		((editing.kind === "renameFolder" && !foldersById.has(editing.id)) ||
			(editing.kind === "newFolder" &&
				editing.parentId &&
				!foldersById.has(editing.parentId)) ||
			(editing.kind === "renameChat" &&
				!(data.items || []).some((item) => item.id === editing.chatId)))
	)
		editing = null;
	renderConnection(data);
	const items = data.items || [];
	if (selectedChats.size) {
		const present = new Set(items.map((item) => item.id));
		for (const id of [...selectedChats])
			if (!present.has(id)) selectedChats.delete(id);
	}
	if (
		confirmingDeleteId &&
		!items.some((item) => item.id === confirmingDeleteId)
	)
		confirmingDeleteId = undefined;
	const focusKey =
		refocusKey ||
		(sessionTree.contains(document.activeElement)
			? document.activeElement?.dataset?.focusKey
			: undefined);
	refocusKey = undefined;
	const scrollTop = sessions.scrollTop;
	pinnedIds = new Set(data.pinned || []);
	renderContext = JSON.stringify([
		navTab,
		orchFilter,
		activeGroup(),
		editing,
		confirmingDeleteId,
		[...collapsedFolders].sort(),
		[...expandedLists].sort(),
		[...expandedForks].sort(),
		chatQuery,
		[...pinnedIds],
		selectMode,
		[...selectedChats].sort(),
	]);
	// Build the new list off-screen, then change only what differs from the
	// list on screen: untouched rows keep their DOM (no flicker, hover and
	// focus survive).
	const live = sessionTree;
	const fresh = document.createElement("div");
	sessionTree = fresh;
	try {
		buildSessionTree(data, items, now);
	} finally {
		sessionTree = live;
	}
	reconcileChildren(live, fresh);
	// "Group: folder ▾" sits at the right of the first group header.
	syncGroupToggle();
	syncSelectBar();
	sessions.scrollTop = scrollTop;
	if (focusKey)
		sessionTree
			.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`)
			?.focus();
}

/** What a row or header depends on besides its own data; a change here
 * rebuilds everything (a user action), a snapshot alone does not. */
let renderContext = "";

function minuteBucket(value) {
	const at = Date.parse(value || "");
	return Number.isFinite(at) ? Math.floor(at / 60_000) : value;
}

function itemSignature(item) {
	return JSON.stringify({
		...item,
		activityAt: minuteBucket(item.activityAt),
		updatedAt: minuteBucket(item.updatedAt),
	});
}

function nodeKey(node, seen) {
	const id =
		node.dataset?.chatId ||
		node.dataset?.folderId ||
		node.dataset?.focusKey ||
		`${node.tagName}.${node.className}|${node.getAttribute("aria-label") || ""}`;
	const count = (seen.get(id) || 0) + 1;
	seen.set(id, count);
	return `${id}#${count}`;
}

/** Make `live`'s children match `fresh`'s, keeping every element whose
 * signature is unchanged, recursing into containers (sections), and
 * replacing the rest. Elements without a signature that have no children are
 * always replaced: they may carry closures over old data. */
function reconcileChildren(live, fresh) {
	const oldSeen = new Map();
	const oldByKey = new Map(
		[...live.children].map((node) => [nodeKey(node, oldSeen), node]),
	);
	const newSeen = new Map();
	const next = [...fresh.children].map((candidate) => {
		const old = oldByKey.get(nodeKey(candidate, newSeen));
		if (!old || old.tagName !== candidate.tagName) return candidate;
		if (old.sig !== undefined || candidate.sig !== undefined)
			return old.sig === candidate.sig ? old : candidate;
		if (!old.children.length || !candidate.children.length) return candidate;
		for (const { name } of [...old.attributes])
			if (!candidate.hasAttribute(name)) old.removeAttribute(name);
		for (const { name, value } of [...candidate.attributes])
			if (old.getAttribute(name) !== value) old.setAttribute(name, value);
		reconcileChildren(old, candidate);
		return old;
	});
	next.forEach((node, index) => {
		const current = live.children[index];
		if (current !== node) live.insertBefore(node, current || null);
	});
	while (live.children.length > next.length) live.lastElementChild.remove();
}

/** Exactly one "Group:" button, in the first group header's trail. */
function syncGroupToggle() {
	if (chatQuery.trim()) {
		for (const toggle of sessionTree.querySelectorAll(".group-toggle"))
			toggle.remove();
		return;
	}
	// The central app's city headers already carry their tags and "+": the
	// switch goes in the Chats header instead.
	const head = byCity() ? document.querySelector(".chats-head") : null;
	const trail = head
		? head.querySelector(".head-group")
		: sessionTree.querySelector(".group-row .group-trail");
	if (head) {
		for (const toggle of sessionTree.querySelectorAll(".group-toggle"))
			toggle.remove();
	} else document.querySelector(".chats-head .head-group")?.replaceChildren();
	if (!trail) return;
	const toggles = [
		...(head ? trail : sessionTree).querySelectorAll(".group-toggle"),
	];
	if (toggles.length === 1 && trail.firstElementChild === toggles[0]) {
		const label = `Group: ${GROUP_LABELS[activeGroup()]} `;
		if (toggles[0].firstChild?.textContent === label) return;
	}
	for (const toggle of toggles) toggle.remove();
	trail.prepend(groupToggle());
}

/** The counts beside the tab names, from the data the list is built from. */
function renderNavCounts(data) {
	const orchestrationFolderIds = new Set(
		(data.folders || [])
			.filter((folder) => folder.kind === "orchestration")
			.map((folder) => folder.id),
	);
	const chatItems = (data.items || []).filter(
		(item) => !inOrchestration(item, orchestrationFolderIds),
	);
	const counts = navigatorCounts(chatItems, data.orchestrations || []);
	for (const [id, value, hot] of [
		["countChats", counts.chats, counts.chats > 0],
		["countOrchestrations", counts.orchestrations, counts.orchestrationsHot],
	]) {
		const node = document.getElementById(id);
		if (!node) continue;
		node.hidden = !value;
		node.textContent = value ? String(value) : "";
		node.classList.toggle("hot", Boolean(hot));
	}
}

function buildOrchestrationsTree(data, now) {
	const all = data.orchestrations || [];
	const filters = element("div", "orch-filters");
	filters.setAttribute("role", "group");
	filters.setAttribute("aria-label", "Show orchestrations");
	for (const [value, label] of [
		["active", "Active"],
		["done", "Done"],
		["all", "All"],
	]) {
		const chip = element(
			"button",
			`orch-filter${orchFilter === value ? " on" : ""}`,
			label,
		);
		chip.type = "button";
		chip.setAttribute("aria-pressed", String(orchFilter === value));
		chip.addEventListener("click", () => {
			orchFilter = value;
			saveState();
			if (latestSessionsData) renderSessions(latestSessionsData);
		});
		filters.append(chip);
	}
	sessionTree.append(filters);
	const shown = filterOrchestrations(all, {
		filter: orchFilter,
		query: chatQuery,
	});
	if (!shown.length) {
		const empty = element("section", "empty");
		empty.append(
			element("h2", "", all.length ? "Nothing here" : "No orchestrations yet"),
			element(
				"p",
				"",
				all.length
					? "Try another filter or search."
					: "Use an orchestration when the work needs several chats working in parallel.",
			),
		);
		if (!all.length) {
			const start = element("button", "t-btn t-primary", "New orchestration");
			start.type = "button";
			start.addEventListener("click", () =>
				vscode.postMessage({ type: "newOrchestration" }),
			);
			empty.append(start);
		}
		sessionTree.append(empty);
		return;
	}
	for (const orchestration of shown)
		sessionTree.append(orchestrationCard(orchestration, now));
}

function orchestrationCard(orchestration, now) {
	const state = orchestrationState(orchestration);
	const progress = orchestrationProgress(orchestration);
	const card = element("section", "orch-card");
	card.dataset.state = state;
	card.dataset.focusKey = `orch:${orchestration.id}`;
	const open = element("button", "orch-card-main");
	open.type = "button";
	open.dataset.focusKey = `orch:${orchestration.id}`;
	open.setAttribute(
		"aria-label",
		`Orchestration ${orchestration.title}. ${orchestrationLine(orchestration)}`,
	);
	open.addEventListener("click", () =>
		vscode.postMessage({
			type: "openOrchestration",
			folderId: orchestration.id,
		}),
	);
	const top = element("div", "orch-card-top");
	top.append(element("span", "orch-card-title", orchestration.title));
	top.append(
		element(
			"span",
			`orch-pill orch-pill-${state}`,
			{
				waiting:
					progress.waiting === 1
						? "1 needs you"
						: `${progress.waiting} need you`,
				running: "Running",
				failed: "Failed",
				done: "Done",
				incomplete: "Stopped early",
				cancelled: "Stopped",
				stopping: "Stopping",
				idle: "Idle",
			}[state] || "Idle",
		),
	);
	const bar = element("div", "orch-bar");
	bar.setAttribute("role", "progressbar");
	bar.setAttribute("aria-valuemin", "0");
	bar.setAttribute("aria-valuemax", String(progress.total || 1));
	bar.setAttribute("aria-valuenow", String(progress.done));
	bar.setAttribute("aria-label", "Steps done");
	const fill = element("i");
	fill.style.width = `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%`;
	bar.append(fill);
	open.append(
		top,
		bar,
		element("div", "orch-card-line", orchestrationLine(orchestration)),
	);
	card.append(open);
	const children = orchestration.children || [];
	if (children.length) {
		const list = element("div", "orch-kids");
		list.setAttribute("role", "list");
		for (const child of children) {
			const row = element("button", "orch-kid");
			row.type = "button";
			row.setAttribute("role", "listitem");
			row.title = phaseLabel(child);
			const dot = element("span", "t-dot");
			dot.dataset.state = dotState(child);
			dot.setAttribute("aria-hidden", "true");
			row.append(dot, element("span", "orch-kid-title", child.title));
			row.addEventListener("click", () =>
				vscode.postMessage({ type: "open", sessionId: child.id }),
			);
			list.append(row);
		}
		card.append(list);
	}
	return card;
}

function buildSessionTree(data, items, now) {
	forkIndex = new Map();
	renderNavCounts(data);
	if (navTab === "orchestrations") {
		buildOrchestrationsTree(data, now);
		return;
	}
	// Orchestrations (their parent and steps) live in their own tab.
	const orchestrationFolderIds = new Set(
		(data.folders || [])
			.filter((folder) => folder.kind === "orchestration")
			.map((folder) => folder.id),
	);
	items = items.filter(
		(item) => !inOrchestration(item, orchestrationFolderIds),
	);
	data = {
		...data,
		folders: (data.folders || []).filter(
			(folder) => folder.kind !== "orchestration",
		),
	};
	if (!items.length && !(data.folders || []).length && !data.cities) {
		renderEmpty();
		return;
	}
	if (chatQuery.trim()) renderSearch(items, now);
	else {
		// Pinned chats sit above every grouping and leave their folder's list.
		const pinned = (data.pinned || [])
			.map((id) => items.find((item) => item.id === id))
			.filter(Boolean);
		if (pinned.length) renderPinned(pinned, now);
		const rest = pinned.length
			? items.filter((item) => !pinnedIds.has(item.id))
			: items;
		if (activeGroup() === "status") renderByStatus(rest, now);
		else if (activeGroup() === "repo") renderByRepo(rest, now);
		else if (activeGroup() === "city") renderByCity(data, rest, now);
		else renderByFolder(data, rest, now);
	}
}

function renderEmpty() {
	const empty = element("section", "empty");
	empty.append(
		element("h2", "", "No chats yet"),
		element(
			"p",
			"",
			inBusinessView()
				? "Start a chat to ask a question, draft something or look through your files."
				: "Start a chat to plan, build or review a change. Use an orchestration when the work needs several chats working in parallel.",
		),
	);
	const actions = element("div", "empty-actions");
	const start = element("button", "t-btn t-primary", "New chat");
	start.type = "button";
	start.addEventListener("click", () => vscode.postMessage({ type: "new" }));
	const orchestrate = element("button", "t-btn", "New orchestration");
	orchestrate.type = "button";
	orchestrate.addEventListener("click", () =>
		vscode.postMessage({ type: "newOrchestration" }),
	);
	// Orchestrations have their own tab; a business user starts with a chat.
	if (inBusinessView()) actions.append(start);
	else actions.append(start, orchestrate);
	empty.append(actions);
	sessionTree.append(empty);
}

function renderSearch(items, now) {
	const query = chatQuery.trim().toLocaleLowerCase();
	const matches = items.filter((item) =>
		`${item.title} ${folderNames.get(item.folderId) || ""}`
			.toLocaleLowerCase()
			.includes(query),
	);
	const section = element("section", "section");
	const { header } = groupHeader({
		key: "search",
		label: "Results",
		count: matches.length,
		collapsible: false,
	});
	section.append(header);
	if (!matches.length) {
		const empty = element("div", "search-empty");
		empty.append(element("p", "", `No chats match “${chatQuery.trim()}”.`));
		const clear = element("button", "t-btn t-ghost", "Clear search");
		clear.type = "button";
		clear.addEventListener("click", () => {
			search.value = "";
			chatQuery = "";
			renderSessions(latestSessionsData);
			search.focus();
		});
		empty.append(clear);
		section.append(empty);
	} else
		appendLimited(section, matches, "search", (item) =>
			makeSession(item, { now, showFolder: true, showCity: "always" }),
		);
	sessionTree.append(section);
}

/** Pinned chats, in the order they were pinned, above every group. */
function renderPinned(pinned, now) {
	const section = element("section", "section pinned-section");
	section.setAttribute("aria-label", "Pinned");
	const { header } = groupHeader({
		key: "pinned",
		label: "Pinned",
		count: pinned.length,
		icon: { name: "pin", className: "pin-icon" },
	});
	section.append(header);
	if (!collapsedFolders.has("pinned"))
		for (const item of pinned) section.append(makeSession(item, { now }));
	sessionTree.append(section);
}

/** "Waiting for you": everything blocked on you, in amber, first. */
function renderWaiting(items, now, label = "Waiting for you") {
	const waiting = items.filter((item) => needsYou(item));
	if (!waiting.length) return waiting;
	const section = element("section", "section waiting");
	section.setAttribute("aria-label", label);
	const { header } = groupHeader({
		key: "waiting",
		label,
		count: waiting.length,
		className: "am",
		collapsible: false,
	});
	section.append(header);
	for (const item of waiting)
		section.append(makeSession(item, { now, showCity: "always" }));
	sessionTree.append(section);
	return waiting;
}

/** One collapsible group of chats (status, repo, Recent). */
function renderFlatGroup(key, label, list, now, options = {}) {
	const section = element(
		"section",
		`section ${options.className || ""}`.trim(),
	);
	const { header, trail, collapsed } = groupHeader({
		key,
		label,
		count: list.length,
		className: options.headerClass,
	});
	if (options.onHeader) options.onHeader(header, trail);
	section.append(header);
	if (!collapsed) {
		const children = element("div", "group-children");
		children.setAttribute("role", "list");
		options.drop?.(children);
		appendLimited(
			children,
			list,
			key,
			(item) => makeSession(item, { now, showCity: true }),
			options.limit,
		);
		if (!list.length && options.empty)
			children.append(element("p", "folder-empty", options.empty));
		section.append(children);
	}
	sessionTree.append(section);
	return section;
}

function renderByStatus(items, now) {
	const groups = { waiting: [], running: [], done: [], failed: [] };
	for (const item of items) {
		if (needsYou(item) && chatPhase(item) !== "failed")
			groups.waiting.push(item);
		else if (chatPhase(item) === "failed") groups.failed.push(item);
		else if (isRunning(item)) groups.running.push(item);
		else groups.done.push(item);
	}
	for (const [key, label] of [
		["waiting", "Waiting"],
		["running", "Running"],
		["done", "Done"],
		["failed", "Failed"],
	]) {
		if (!groups[key].length) continue;
		renderFlatGroup(`status:${key}`, label, groups[key], now, {
			headerClass: key === "waiting" ? "am" : "",
		});
	}
}

function renderByRepo(items, now) {
	const waiting = new Set(renderWaiting(items, now));
	const repos = new Map();
	for (const item of items) {
		if (waiting.has(item)) continue;
		const label = repoLabel(item);
		if (!repos.has(label)) repos.set(label, []);
		repos.get(label).push(item);
	}
	for (const [label, list] of [...repos].sort(([a], [b]) => a.localeCompare(b)))
		renderFlatGroup(`repo:${label}`, label, list, now);
}

/** A city of the central app: this window's or another's, by its key. */
function cityOf(key) {
	const cities = latestSessionsData?.cities;
	if (!cities) return undefined;
	if (!key || cities.here?.key === key) return cities.here;
	return (cities.others || []).find((city) => city.key === key);
}

/** A city's heading: its colour, its name, how many chats, and New chat. */
function cityHeader(city, count, { here = false } = {}) {
	const key = `city:${city.key}`;
	const { header, trail, collapsed } = groupHeader({
		key,
		label: city.name,
		count,
		className: `city-row${here ? " city-here" : ""}`,
		ariaLabel: `${city.name}${here ? ", this window's city" : ""}, ${count} chat${count === 1 ? "" : "s"}`,
		focusKey: `city:${city.key}`,
	});
	header.style.setProperty("--city", city.accent || "var(--t-accent)");
	const dot = element("span", "city-dot");
	dot.setAttribute("aria-hidden", "true");
	header.querySelector(".chevron")?.after(dot);
	// A window with no project is named "This window" already: no second tag.
	if (here && city.name !== "This window")
		trail.append(element("span", "city-tag", "This window"));
	else if (!city.live && count)
		trail.append(element("span", "city-tag", "Not running"));
	const add = element("button", "t-icon-btn city-new");
	add.type = "button";
	add.title = city.personal
		? "New chat in Personal (no project)"
		: `New chat in ${city.name}`;
	add.setAttribute("aria-label", add.title);
	add.dataset.focusKey = `city-new:${city.key}`;
	add.insertAdjacentHTML("beforeend", iconSvg("plus", { size: "sm" }));
	add.addEventListener("click", (event) => {
		event.stopPropagation();
		post("newChatInCity", { key: city.key });
	});
	trail.append(add);
	header.sig += JSON.stringify([city.accent, city.live, city.locked, here]);
	return { header, collapsed };
}

/**
 * The central app's list: what waits on you from every city first, then
 * this window's city with its folders, then every other city (busiest and
 * most recent first), then Personal for chats outside any project.
 */
function renderByCity(data, items, now) {
	const cities = data.cities;
	const waiting = new Set(renderWaiting(items, now));
	const own = items.filter((item) => !item.city);
	const here = cities.here || { key: "", name: "This window", accent: "" };
	const ownCount = own.filter((item) => !waiting.has(item)).length;
	const top = element("section", "section city-section");
	const { header, collapsed } = cityHeader(here, ownCount, { here: true });
	top.append(header);
	sessionTree.append(top);
	if (!collapsed) {
		if (ownCount || (data.folders || []).length)
			renderByFolder(data, own, now, waiting);
		else {
			const empty = element("p", "folder-empty city-empty", "No chats yet");
			empty.sig = JSON.stringify([renderContext, "city-empty", here.key]);
			top.append(empty);
		}
	}
	const rows = new Map();
	for (const item of items) {
		if (!item.city || waiting.has(item)) continue;
		if (!rows.has(item.city)) rows.set(item.city, []);
		rows.get(item.city).push(item);
	}
	const latest = (list) =>
		Math.max(0, ...list.map((item) => parseTime(item.activityAt) || 0));
	const others = [...(cities.others || [])].sort((a, b) => {
		const ra = rows.get(a.key) || [];
		const rb = rows.get(b.key) || [];
		return (
			Number(a.personal) - Number(b.personal) ||
			Number(rb.some(isRunning)) - Number(ra.some(isRunning)) ||
			latest(rb) - latest(ra) ||
			String(a.name).localeCompare(String(b.name))
		);
	});
	for (const city of others) {
		const list = rows.get(city.key) || [];
		const section = element("section", "section city-section");
		const { header, collapsed } = cityHeader(
			city,
			list.length + (city.more || 0),
		);
		section.append(header);
		if (!collapsed) {
			const children = element("div", "group-children");
			children.setAttribute("role", "list");
			const loose = list.length
				? renderCityFolders(children, city, list, now)
				: [];
			if (loose.length)
				appendLimited(
					children,
					loose,
					`city:${city.key}`,
					(item) => makeSession(item, { now }),
					10,
				);
			else if (!list.length) {
				const empty = element(
					"p",
					"folder-empty city-empty",
					city.locked
						? "Its chats show while its HitchQuill runs"
						: "No chats yet",
				);
				empty.sig = JSON.stringify([renderContext, "city-empty", city.key]);
				children.append(empty);
			}
			section.append(children);
		}
		sessionTree.append(section);
	}
}

/**
 * Another city's own chat folders, each holding its chats, as that city's
 * window files them. Returns the chats in no folder of the city's.
 */
function renderCityFolders(container, city, list, now) {
	const folders = Array.isArray(city.folders) ? city.folders : [];
	if (!folders.length) return list;
	const known = new Set(folders.map((folder) => folder.id));
	const inFolder = new Map(folders.map((folder) => [folder.id, []]));
	const loose = [];
	for (const item of list)
		(known.has(item.cityFolderId)
			? inFolder.get(item.cityFolderId)
			: loose
		).push(item);
	const count = (id, seen = new Set()) => {
		if (seen.has(id)) return 0;
		seen.add(id);
		let total = (inFolder.get(id) || []).length;
		for (const child of folders)
			if (child.parentId === id) total += count(child.id, seen);
		return total;
	};
	const draw = (folder, depth, seen) => {
		if (seen.has(folder.id)) return;
		seen.add(folder.id);
		const total = count(folder.id);
		if (!total) return;
		const key = `city-folder:${city.key}:${folder.id}`;
		const { header, collapsed } = groupHeader({
			key,
			label: folder.name,
			count: total,
			depth,
			icon: {
				name: collapsedFolders.has(key) ? "folder" : "folder-open",
				className: "folder-icon",
			},
			className: "folder-row",
		});
		header.sig = JSON.stringify([renderContext, key, total, collapsed, depth]);
		container.append(header);
		if (collapsed) return;
		for (const child of folders)
			if (child.parentId === folder.id) draw(child, depth + 1, seen);
		const rows = inFolder.get(folder.id) || [];
		if (rows.length)
			appendLimited(
				container,
				rows,
				key,
				(item) => makeSession(item, { now, depth: depth + 1 }),
				10,
			);
	};
	const seen = new Set();
	for (const folder of folders)
		if (!folder.parentId || !known.has(folder.parentId)) draw(folder, 1, seen);
	return loose;
}

/** Fills `forkIndex` and returns the forks that now sit under their chat. */
function nestForks(items, waiting) {
	forkIndex = new Map();
	const byId = new Map(items.map((item) => [item.sessionId || item.id, item]));
	const nested = new Set();
	for (const item of items) {
		const parent = item.parentSessionId
			? byId.get(item.parentSessionId)
			: undefined;
		if (!parent || parent === item || item.folderId || waiting.has(item))
			continue;
		if (waiting.has(parent)) continue;
		// A cycle in saved parent links must not hide chats.
		let walk = parent;
		let looped = false;
		for (let hops = 0; walk && hops < 50; hops++) {
			if (walk === item) looped = true;
			walk = walk.parentSessionId ? byId.get(walk.parentSessionId) : undefined;
		}
		if (looped) continue;
		const key = parent.sessionId || parent.id;
		if (!forkIndex.has(key)) forkIndex.set(key, []);
		forkIndex.get(key).push(item);
		nested.add(item);
	}
	return nested;
}

function renderByFolder(data, items, now, shownWaiting) {
	const orchestrations = new Map(
		(data.orchestrations || []).map((item) => [item.id, item]),
	);
	// Chats waiting on you move up to "Waiting for you" while they wait.
	// Orchestration children also stay nested so the run reads complete.
	const waiting = shownWaiting ?? new Set(renderWaiting(items, now));
	const contents = new Map([...foldersById.keys()].map((id) => [id, []]));
	const unfiled = [];
	// A fork nests under the chat it was made from, wherever that chat is
	// listed, unless it was filed in a folder of its own or is waiting on you.
	const nestedForks = nestForks(items, waiting);
	for (const item of items) {
		if (nestedForks.has(item)) continue;
		const target = contents.get(item.folderId);
		const orchestration =
			foldersById.get(item.folderId)?.kind === "orchestration";
		if (waiting.has(item) && !orchestration) continue;
		(target || unfiled).push(item);
	}
	const countChats = (folderId, visited = new Set()) => {
		if (visited.has(folderId)) return 0;
		visited.add(folderId);
		let count = (contents.get(folderId) || []).length;
		for (const child of data.folders || [])
			if (child.parentId === folderId)
				count += countChats(child.id, new Set(visited));
		return count;
	};
	const rendered = new Set();
	const markDescendants = (folderId) => {
		for (const child of data.folders || []) {
			if (child.parentId !== folderId || rendered.has(child.id)) continue;
			rendered.add(child.id);
			markDescendants(child.id);
		}
	};

	const folderRow = (folder, count, { depth, ariaLabel }) => {
		const orchestration = folder.kind === "orchestration";
		const { header, collapsed } = groupHeader({
			key: folder.id,
			label: folder.name,
			count,
			depth,
			ariaLabel,
			icon: orchestration
				? { name: "orchestration", className: "orch-icon" }
				: {
						name: collapsedFolders.has(folder.id) ? "folder" : "folder-open",
						className: "folder-icon",
					},
			focusKey: `folder:${folder.id}`,
			className: `folder-row${activeFolderId === folder.id ? " folder-active" : ""}${orchestration ? " orchestration-row" : ""}${folder.pending ? " pending" : ""}`,
			onToggle: () => setActiveFolder(folder.id),
			onOpen: orchestration
				? () => post("openOrchestration", { folderId: folder.id })
				: undefined,
			editor: editMatches("renameFolder", folder.id)
				? inlineEditor(`Rename folder ${folder.name}`)
				: undefined,
		});
		header.dataset.folderId = folder.id;
		header.draggable = true;
		header.addEventListener("dragstart", (event) => {
			draggingFolderId = folder.id;
			header.classList.add("dragging");
			event.dataTransfer.effectAllowed = "move";
			event.dataTransfer.setData("application/x-hitchquill-folder", folder.id);
			event.dataTransfer.setData("text/plain", folder.name);
		});
		header.addEventListener("dragend", () => {
			draggingFolderId = undefined;
			header.classList.remove("dragging");
			flushPendingRender();
		});
		bindContextMenu(header, folder.id);
		makeDropTarget(header, folder.id);
		return { header, collapsed };
	};

	const renderOrchestration = (folder, wrapper, depth) => {
		const summary = orchestrations.get(folder.id);
		const members = contents.get(folder.id) || [];
		const state = summary ? orchestrationState(summary) : "idle";
		const progress = summary ? orchestrationProgress(summary) : undefined;
		const { header, collapsed } = folderRow(
			folder,
			progress?.total ? `${progress.done}/${progress.total}` : members.length,
			{
				depth,
				ariaLabel: `Orchestration ${folder.name}. ${summary ? orchestrationLine(summary) : "Orchestration"}`,
			},
		);
		header.querySelector(".orch-icon")?.setAttribute("data-state", state);
		header.title = summary?.objective || folder.objective || folder.name;
		wrapper.append(header);
		if (collapsed) return;
		const children = element("div", "folder-children orchestration-children");
		children.setAttribute("role", "list");
		makeDropTarget(children, folder.id);
		const childOrder = (summary?.children || []).map((child) => child.id);
		const worktrees = new Map(
			(summary?.children || []).map((child, index) => [
				child.id,
				typeof child.worktreePath === "string" && child.worktreePath
					? { label: `wt-${index + 1}`, title: basename(child.worktreePath) }
					: undefined,
			]),
		);
		const parentId = summary?.parentSessionId;
		const rank = (item) =>
			needsYou(item)
				? 0
				: isRunning(item)
					? 1
					: chatPhase(item) === "failed"
						? 2
						: 3;
		const ordered = [
			...members.filter((item) => (item.sessionId || item.id) === parentId),
			...members
				.filter((item) => (item.sessionId || item.id) !== parentId)
				.map((item, index) => ({ item, index }))
				.sort(
					(a, b) =>
						rank(a.item) - rank(b.item) ||
						childOrder.indexOf(a.item.sessionId || a.item.id) -
							childOrder.indexOf(b.item.sessionId || b.item.id) ||
						a.index - b.index,
				)
				.map(({ item }) => item),
		];
		for (const item of ordered) {
			const isParent = (item.sessionId || item.id) === parentId;
			const node = makeSession(
				{ ...item, orchestrationParent: isParent || item.orchestrationParent },
				{
					now,
					child: true,
					depth,
					parentFolderId: folder.id,
					worktreeTag: worktrees.get(item.sessionId || item.id),
					keyPrefix: waiting.has(item) ? "child" : "chat",
				},
			);
			if (isParent) node.classList.add("orchestration-parent");
			children.append(node);
		}
		if (!ordered.length)
			children.append(
				element(
					"p",
					"folder-empty",
					"Child chats appear here as the parent delegates work.",
				),
			);
		wrapper.append(children);
	};

	const renderFolder = (folder) => {
		if (rendered.has(folder.id)) return null;
		rendered.add(folder.id);
		const depth = folderDepth(folder);
		const wrapper = element("section", "chat-folder");
		if (folder.kind === "orchestration") {
			renderOrchestration(folder, wrapper, depth);
			if (collapsedFolders.has(folder.id)) markDescendants(folder.id);
			return wrapper;
		}
		const count = countChats(folder.id);
		const { header, collapsed } = folderRow(folder, count, {
			depth,
			ariaLabel: `Folder ${folder.name}, ${count} chat${count === 1 ? "" : "s"}`,
		});
		wrapper.append(header);
		if (!collapsed) {
			const children = element("div", "folder-children");
			children.setAttribute("role", "list");
			makeDropTarget(children, folder.id);
			if (editMatches("newFolder", folder.id))
				children.append(newFolderRow(folder.id));
			for (const child of data.folders || [])
				if (child.parentId === folder.id) {
					const nested = renderFolder(child);
					if (nested) children.append(nested);
				}
			// A folder's chats scroll inside it (a scheduled task can file
			// hundreds), so one big folder never pushes the rest off screen.
			const chats = element("div", "folder-chats");
			appendLimited(
				chats,
				contents.get(folder.id) || [],
				`folder:${folder.id}`,
				(item) =>
					makeSession(item, {
						now,
						parentFolderId: folder.id,
						depth: depth + 1,
					}),
				Number.POSITIVE_INFINITY,
			);
			if (chats.childElementCount) children.append(chats);
			if (!children.childElementCount)
				children.append(
					element("p", "folder-empty", "Drag chats here to file them."),
				);
			wrapper.append(children);
		} else markDescendants(folder.id);
		return wrapper;
	};

	// A new top-level folder is named at the top of the folders.
	if (editMatches("newFolder", undefined)) sessionTree.append(newFolderRow());
	// Orchestrations are live work, so they come before plain folders.
	const topLevel = (data.folders || []).filter(
		(folder) => !folder.parentId || !foldersById.has(folder.parentId),
	);
	for (const folder of [
		...topLevel.filter((item) => item.kind === "orchestration"),
		...topLevel.filter((item) => item.kind !== "orchestration"),
	]) {
		const node = renderFolder(folder);
		if (node) sessionTree.append(node);
	}
	// Invalid or cyclic saved parent links must not make folders disappear.
	for (const folder of data.folders || []) {
		const node = renderFolder(folder);
		if (node) sessionTree.append(node);
	}

	// Recent: unfiled chats. Dropping here moves a chat or folder to the top.
	const recent = renderFlatGroup("group:recent", "Recent", unfiled, now, {
		className: `unfiled-chats${activeFolderId ? "" : " root-active"}`,
		limit: RECENT_LIMIT,
		empty: "Everything is filed.",
		drop: (children) => makeDropTarget(children, undefined),
		onHeader: (header, trail) => {
			header.title = "Drop a chat or folder here to move it to the top level";
			const actions = element("span", "group-actions");
			const add = iconButton(
				"plus",
				folderEnabled
					? "New folder"
					: "Open a repository to create chat folders",
				() => createFolder(null),
				"tree-add-folder",
			);
			add.disabled = !folderEnabled;
			actions.append(add);
			trail.append(actions);
			makeDropTarget(header, undefined);
			header.addEventListener("click", (event) => {
				if (!event.target.closest("button")) setActiveFolder(undefined);
			});
		},
	});
	bindContextMenu(recent, undefined);
}

// Elapsed times and "4m" ages drift; refresh them without a host round trip.
setInterval(() => {
	if (
		latestSessionsData &&
		!document.hidden &&
		contextMenu.hidden &&
		!confirmingDeleteId &&
		!editing
	)
		renderSessions(latestSessionsData);
}, 30_000);

// "3:12 of ~6:00" ticks every second without re-rendering the list.
setInterval(() => {
	if (document.hidden) return;
	const now = Date.now();
	for (const line of sessionTree.querySelectorAll(
		".row-sub[data-step-start]",
	)) {
		const started = Number(line.dataset.stepStart);
		if (!Number.isFinite(started)) continue;
		const text = `${line.dataset.stepLabel} · ${estimateProgress(now - started, Number(line.dataset.stepEstimate) || undefined).text}`;
		if (line.firstChild?.nodeType === Node.TEXT_NODE)
			line.firstChild.textContent = text;
		line.title = text;
	}
}, 1000);

window.addEventListener("message", ({ data }) => {
	if (data.type === "focus" || data.type === "focusSearch") {
		search.focus();
		return;
	}
	if (data.type === "sessions") renderIncomingSessions(data);
	else if (data.type === "menuAction")
		runMenuAction(data.action, data.chatId, data.folderId);
	else if (data.type === "beginEdit" && data.kind)
		startEdit({ kind: data.kind, id: data.id, parentId: data.parentId });
	else if (data.type === "inlineError" && data.kind)
		// The host refused a name (duplicate, I/O error): reopen the field
		// with what was typed and say why.
		startEdit({
			kind: data.kind,
			id: data.id,
			parentId: data.parentId,
			value: data.value,
			error: data.message,
		});
});

vscode.postMessage({ type: "ready" });
