// The Grid window's slim header: "Grid", "N need you · N running", Add chats
// and a More menu. The Grid has a window of its own with no tab strip, so the
// editor-title actions it used to carry live here. workspace.js owns the grid;
// this script only reads the same host messages and drives the grid through
// the same `gridCommand` messages the editor-title actions send.
import { installDismissibleMenus } from "./dismissible-menus.mjs";
import { itemIdFor } from "./grid-ui.mjs";
import { icon } from "./icons.mjs";
import { isRunning, needsYou, routeAgentEvent } from "./multi-chat-ui.mjs";

const vscode = window.__hitchquillVsCodeApi;
const header = document.getElementById("gridHeader");
const summary = document.getElementById("gridSummary");
let items = [];

/** "2 need you · 3 running", or "Nothing running" when all is quiet. */
export function gridHeaderSummary(list = []) {
	const need = list.filter((item) => needsYou(item)).length;
	const running = list.filter((item) => isRunning(item)).length;
	const parts = [];
	if (need)
		parts.push({
			text: `${need} need${need === 1 ? "s" : ""} you`,
			attention: true,
		});
	if (running) parts.push({ text: `${running} running`, attention: false });
	if (!parts.length) parts.push({ text: "Nothing running", attention: false });
	return parts;
}

function renderSummary() {
	if (!summary) return;
	const nodes = [];
	for (const [index, part] of gridHeaderSummary(items).entries()) {
		if (index) nodes.push(document.createTextNode(" · "));
		const span = document.createElement("span");
		span.textContent = part.text;
		if (part.attention) span.className = "attention";
		nodes.push(span);
	}
	summary.replaceChildren(...nodes);
}

/** Drive the grid exactly like its editor-title actions do. */
function gridCommand(command) {
	window.postMessage({ type: "gridCommand", command }, "*");
}

const MORE = [
	["Maximise or restore tile", () => gridCommand("maximize")],
	["Balance tiles", () => gridCommand("balance")],
	["Hide focused tile", () => gridCommand("closeTile")],
	["Saved layouts…", () => gridCommand("presets")],
	["Save layout…", () => gridCommand("savePreset")],
	null,
	["New chat", () => vscode?.postMessage({ type: "new" })],
	[
		"New orchestration",
		() => vscode?.postMessage({ type: "newOrchestration" }),
	],
	["Review worktrees…", () => vscode?.postMessage({ type: "reviewWorktrees" })],
	null,
	["Show Chats sidebar", () => vscode?.postMessage({ type: "openNavigator" })],
	["Library", () => vscode?.postMessage({ type: "library" })],
	["Refresh", () => gridCommand("refresh")],
];

function button(label, className, onClick) {
	const node = document.createElement("button");
	node.type = "button";
	node.className = className;
	node.textContent = label;
	node.addEventListener("click", onClick);
	return node;
}

function build() {
	if (!header) return;
	const title = document.createElement("h1");
	title.className = "grid-head-title";
	title.textContent = "Grid";
	const add = button("Add chats", "t-btn t-ghost grid-head-add", () =>
		gridCommand("addChats"),
	);
	add.prepend(icon("plus", { size: "sm" }));
	add.title = "Add chats to the grid";

	const more = document.createElement("details");
	more.className = "grid-head-more";
	const toggle = document.createElement("summary");
	toggle.className = "t-icon-btn";
	toggle.setAttribute("aria-label", "More grid actions");
	toggle.setAttribute("aria-haspopup", "menu");
	toggle.setAttribute("aria-expanded", "false");
	toggle.title = "More grid actions";
	toggle.append(icon("more"));
	const menu = document.createElement("div");
	menu.className = "t-menu grid-head-menu";
	menu.setAttribute("role", "menu");
	menu.setAttribute("aria-label", "Grid actions");
	for (const entry of MORE) {
		if (!entry) {
			const rule = document.createElement("div");
			rule.className = "grid-head-sep";
			rule.setAttribute("role", "separator");
			menu.append(rule);
			continue;
		}
		const [label, run] = entry;
		const item = button(label, "grid-head-item", run);
		item.setAttribute("role", "menuitem");
		menu.append(item);
	}
	more.addEventListener("toggle", () => {
		toggle.setAttribute("aria-expanded", String(more.open));
		if (more.open) menu.querySelector("button")?.focus();
	});
	menu.addEventListener("keydown", (event) => {
		const entries = [...menu.querySelectorAll("button")];
		const index = entries.indexOf(document.activeElement);
		const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
		if (step) {
			event.preventDefault();
			entries[(index + step + entries.length) % entries.length]?.focus();
		} else if (event.key === "Home" || event.key === "End") {
			event.preventDefault();
			entries[event.key === "Home" ? 0 : entries.length - 1]?.focus();
		}
	});
	more.append(toggle, menu);

	const spacer = document.createElement("span");
	spacer.className = "grid-head-spacer";
	header.replaceChildren(title, summary, spacer, add, more);
	installDismissibleMenus(".grid-head-more");
	header.hidden = false;
	renderSummary();
}

window.addEventListener("message", ({ data }) => {
	if (!data || typeof data !== "object") return;
	if (data.type === "snapshot") {
		items = Array.isArray(data.items) ? data.items : [];
		renderSummary();
	} else if (data.type === "agentEvent" && data.sessionId) {
		const id = itemIdFor(items, data.sessionId) || data.sessionId;
		items = routeAgentEvent(items, { ...data, sessionId: id });
		const item = items.find((candidate) => candidate.id === id);
		if (item && data.live) Object.assign(item, data.live);
		renderSummary();
	}
});

build();
