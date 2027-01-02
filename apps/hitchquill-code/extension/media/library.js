// Library: agents, skills, MCPs, canvases & artifacts, usage, activity and
// history in one editor page. The host (src/library.ts) posts
// { type: "data", section, data, error } per tab; every button posts an
// { type: "action", action, ... } back. All text is set with textContent.

import { openBudgetDialog } from "./budget-dialog.mjs";
import { limitCardModel } from "./budget-ui.mjs";
import { modelDisplayName } from "./chat-ui.mjs";
import {
	accessFromTask,
	accessPayload,
	accessProblems,
	addImported,
	emptyAccess,
	MAX_SIGNINS_PER_TASK,
	parseDotenv,
	SECRETS_HINT,
	SIGNIN_CONSENT_FALLBACK,
	signinWords,
	suggestSigninName,
} from "./cloud-access-ui.mjs";
import {
	attentionPhrase,
	diagnosticsText,
	elapsedText,
	isTimeoutError,
	plainMcpError,
	safeAddress,
	serverSignature,
} from "./connector-ui.mjs";
import { campus } from "./headquarters/art.js";
import { groupHistory } from "./history-groups.mjs";
import { icon } from "./icons.mjs";
import { mountInlineConfirm } from "./inline-confirm.mjs";
import {
	configureOrchestration,
	orchestrationMapParts,
	setOrchestration,
} from "./orchestration-ui.mjs";
import {
	CUT_NOTE,
	chatLine,
	chatOptions,
	earlierRuns,
	effectiveChatMode,
	effortChoices,
	effortForModel,
	emptyForm,
	filesChats,
	filingPlan,
	filterCounts,
	filterTasks,
	formFromTask,
	formFromTemplate,
	formToPayload,
	friendlyTime,
	INTERVAL_PICKS,
	intervalPick,
	LIST_FILTERS,
	lastRunText,
	NOTIFY_WORDS,
	nextText,
	PERMISSION_WORDS,
	PLACE_WORDS,
	REPEAT_CHOICES,
	reconcileFiling,
	resultView,
	costText as runCost,
	runLine,
	runStrip,
	STARTERS,
	schedulePreview,
	suggestName,
	timezoneOptions,
	validateForm,
	WEBHOOK_FILTERS,
	WEEK_DAYS,
} from "./scheduled-ui.mjs";
import { installUiSnapshot } from "./ui-snapshot.mjs";
import {
	axisTicks,
	buildChart,
	chartSummary,
	PLOT_TOP,
	periodAt,
	periodX,
	VIEW_HEIGHT,
	VIEW_WIDTH,
	valueToY,
} from "./usage-chart.mjs";
import { serverGapNote } from "./usage-server-note.mjs";

const vscode = acquireVsCodeApi();
installUiSnapshot(vscode);
mountInlineConfirm(vscode);
const app = document.getElementById("app");
// The control plane's usage limit status (null: none, or limits are off).
let budgetStatus = null;
let budgetDialogHandle;
const budgetAnswers = new Map();

const TABS = [
	{
		id: "agents",
		label: "Agents",
		icon: "agent",
		about: "Your agents and the rooms they work in.",
		search: "Filter agents…",
	},
	{
		id: "skills",
		label: "Skills",
		icon: "skill",
		about: "Choose which skills your agents can use.",
		search: "Filter skills…",
	},
	{
		id: "connectors",
		label: "Connectors",
		icon: "plug",
		about: "Manage the tools available to your agents.",
		search: "Filter connectors…",
	},
	{
		id: "canvases",
		label: "Canvases & artifacts",
		icon: "canvas",
		about: "Browse your canvases, files and the team directory.",
		search: "Filter canvases and artifacts…",
	},
	{
		id: "orchestrations",
		label: "Orchestrations",
		icon: "orchestration",
		about: "Follow agent handoffs and see which steps need your input.",
		search: "Filter orchestrations…",
	},
	{
		id: "memory",
		label: "Memory",
		icon: "memory",
		about: "What HitchQuill remembers for you, and what it suggests.",
		search: "",
		noSearch: true,
	},
	{
		id: "usage",
		label: "Usage",
		icon: "chart",
		about: "What you have used this month, and your limits.",
		search: "Filter workspaces and models…",
	},
	{
		id: "activity",
		label: "Activity",
		icon: "process",
		about: "Decisions waiting on you, running processes and recent work.",
		search: "Filter approvals, tasks, processes…",
	},
	{
		id: "history",
		label: "History",
		icon: "chat",
		about: "Every chat, newest first.",
		search: "Search conversations…",
	},
	{
		id: "scheduled",
		label: "Scheduled",
		icon: "clock",
		about: "Recurring work that runs on its own. Missed runs catch up once.",
		search: "",
		noSearch: true,
	},
	{
		id: "signins",
		label: "Sign-ins",
		icon: "lock",
		about: "Services HitchQuill is signed in to for you.",
		search: "",
		noSearch: true,
	},
	{
		id: "notifications",
		label: "Notifications",
		icon: "info",
		about: "Choose what HitchQuill tells you about.",
		search: "",
		noSearch: true,
	},
	{
		id: "scheduledSettings",
		label: "Scheduled settings",
		icon: "clock",
		about: "Defaults for new scheduled tasks, and how they run.",
		search: "",
		noSearch: true,
	},
	{
		id: "orchestrationSettings",
		label: "Orchestration settings",
		icon: "orchestration",
		about: "Defaults for new orchestrations, and how their steps run.",
		search: "",
		noSearch: true,
	},
	{
		id: "feedback",
		label: "My feedback",
		icon: "chat",
		about: "Send a note to your workspace administrators.",
		search: "",
		noSearch: true,
	},
];

// Business edition: a short left rail and plain names. The edition arrives
// from the extension; developers keep every tab.
const BUSINESS_TABS = [
	"history",
	"connectors",
	"skills",
	"canvases",
	"orchestrations",
	"activity",
	"scheduled",
	"memory",
	"usage",
	"notifications",
	"feedback",
];
// Suggestions waiting for the person, shown on the Memory section.
let memoryCount = 0;
let EDITION = "developer";
// Whether the app shell (the business view's top bar) is on: the Library then
// takes the shell's catalog look, with a title and a line about each section.
let SHELL = false;
// A page of its own (the shell's Orchestrations or Scheduled screen): one
// section, no section list.
let PAGE;
// Whether this install has a HitchQuill server. Without one, Sign-ins and Feedback
// are left out and nothing asks the person to sign in.
let SERVER = true;
// Whether this window has terminals (HitchQuill Code does; the app does not).
let TERMINALS = true;
const SERVER_ONLY_TABS = new Set(["signins", "feedback"]);
// Sections the app's top bar has as tabs of their own.
const SHELL_SCREENS = new Set(["scheduled", "orchestrations"]);
// The app's own settings for its Scheduled and Orchestrations tabs.
const APP_SETTINGS_TABS = new Set([
	"scheduledSettings",
	"orchestrationSettings",
]);
const DEVELOPER_TABS = TABS.filter((tab) => tab.id !== "connectors");
const ALL_TABS = [...TABS];
function applyEdition(edition) {
	EDITION = edition;
	const business = edition === "business";
	const wanted = business
		? BUSINESS_TABS.map((id) => ALL_TABS.find((tab) => tab.id === id))
		: ALL_TABS;
	TABS.splice(
		0,
		TABS.length,
		...wanted
			.filter(Boolean)
			.filter((tab) => SERVER || !SERVER_ONLY_TABS.has(tab.id))
			// With the top bar, Scheduled and Orchestrations are tabs of their
			// own there: not listed twice.
			.filter((tab) => !SHELL || !SHELL_SCREENS.has(tab.id))
			// The app's own settings for its Scheduled and Orchestrations tabs:
			// the app (the top bar, no terminals) has them; HitchQuill Code not.
			.filter((tab) => (SHELL && !TERMINALS) || !APP_SETTINGS_TABS.has(tab.id))
			.map((tab) =>
				business && tab.id === "history" ? { ...tab, label: "Chats" } : tab,
			),
	);
	if (PAGE) {
		const only = ALL_TABS.find((tab) => tab.id === PAGE);
		if (only) TABS.splice(0, TABS.length, only);
	}
	void DEVELOPER_TABS;
}

const saved = vscode.getState() ?? {};
const state = {
	tab: TABS.some((tab) => tab.id === saved.tab) ? saved.tab : "agents",
	queries: { ...(saved.queries ?? {}) },
	open: new Set(saved.open ?? []),
	usageMonth: saved.usageMonth,
	usageRange: saved.usageRange,
	usageMetric: saved.usageMetric,
	usageBreakdown: saved.usageBreakdown,
	usageKillers: saved.usageKillers,
	data: {},
	errors: {},
	/** An action the host is still carrying out ("restartDaemon"). */
	busy: undefined,
	/** Artifact ids whose Publish update is running. */
	updating: new Set(),
	/** The rows of each run opened in the Usage tree, by its id. */
	usageRuns: new Map(),
};

function persist() {
	vscode.setState({
		tab: state.tab,
		queries: state.queries,
		open: [...state.open].slice(-200),
		usageMonth: state.usageMonth,
		usageRange: state.usageRange,
		usageMetric: state.usageMetric,
		usageBreakdown: state.usageBreakdown,
		usageKillers: state.usageKillers,
	});
}

function post(message) {
	vscode.postMessage(message);
}

// Actions the host answering this Library refuses from here (a browser tab
// of the app), with why: their buttons show disabled with the reason.
let REFUSED = new Set();
let REFUSED_REASON = "";

/** A refused action's button options: disabled, with the reason. */
function allowedHere(action) {
	return REFUSED.has(action) ? { disabled: true, title: REFUSED_REASON } : {};
}

function act(action, fields = {}) {
	if (REFUSED.has(action)) {
		notice(`${REFUSED_REASON}.`);
		return;
	}
	post({ type: "action", action, ...fields });
}

/* ---------- formatting ---------- */

// Spend is always USD; en-US keeps the "$" symbol instead of "US$".
const money = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 2,
});
const smallMoney = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 4,
});
const compact = new Intl.NumberFormat("en-US", {
	notation: "compact",
	maximumFractionDigits: 1,
});
const integer = new Intl.NumberFormat();
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const monthName = new Intl.DateTimeFormat(undefined, { month: "long" });
const monthYear = new Intl.DateTimeFormat(undefined, {
	month: "long",
	year: "numeric",
});
const dayLabel = new Intl.DateTimeFormat(undefined, {
	weekday: "short",
	month: "short",
	day: "numeric",
});

function formatUsd(value) {
	if (!Number.isFinite(value)) return "—";
	return value > 0 && value < 1
		? smallMoney.format(value)
		: money.format(value);
}

/** Cents for anything a cent or more: rows of split costs stay readable. */
function formatUsdShort(value) {
	if (!Number.isFinite(value)) return "—";
	return value >= 0.01 || value === 0
		? money.format(value)
		: smallMoney.format(value);
}

function formatTokens(value) {
	return Number.isFinite(value) ? compact.format(value) : "—";
}

function timeAgo(timestamp, now = Date.now()) {
	const time = new Date(timestamp).getTime();
	if (!Number.isFinite(time)) return "";
	const seconds = Math.round((time - now) / 1000);
	const units = [
		["year", 31_536_000],
		["month", 2_592_000],
		["week", 604_800],
		["day", 86_400],
		["hour", 3_600],
		["minute", 60],
	];
	for (const [unit, size] of units) {
		if (Math.abs(seconds) >= size)
			return relative.format(Math.round(seconds / size), unit);
	}
	return "just now";
}

function monthDate(month) {
	const [year, index] = String(month).split("-").map(Number);
	return new Date(year, (index || 1) - 1, 1);
}

function modelName(value = "") {
	return value ? modelDisplayName(value) : "Model not recorded";
}

function plural(count, one, many = `${one}s`) {
	return `${integer.format(count)} ${count === 1 ? one : many}`;
}

/* ---------- DOM helpers ---------- */

function h(tag, attrs = {}, ...children) {
	const element = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs ?? {})) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") element.className = value;
		else if (key === "text") element.textContent = value;
		else if (key === "dataset") Object.assign(element.dataset, value);
		// CSSOM writes are allowed by the webview CSP; style attributes are not.
		else if (key === "style")
			for (const [name, styleValue] of Object.entries(value))
				element.style.setProperty(name, String(styleValue));
		else if (key.startsWith("on") && typeof value === "function")
			element.addEventListener(key.slice(2).toLowerCase(), value);
		else element.setAttribute(key, value === true ? "" : String(value));
	}
	for (const child of children.flat(Infinity)) {
		if (child === undefined || child === null || child === false) continue;
		element.append(
			typeof child === "string" || typeof child === "number"
				? document.createTextNode(String(child))
				: child,
		);
	}
	return element;
}

function button(
	label,
	onClick,
	{ kind = "", iconName, key, title, disabled, attrs } = {},
) {
	return h(
		"button",
		{
			type: "button",
			class: `t-btn ${kind}`.trim(),
			onclick: onClick,
			"data-key": key,
			title,
			disabled,
			...(attrs ?? {}),
		},
		iconName ? icon(iconName, { size: "sm" }) : null,
		h("span", { text: label }),
	);
}

function iconButton(iconName, label, onClick, { key, kind = "" } = {}) {
	return h(
		"button",
		{
			type: "button",
			class: `t-icon-btn ${kind}`.trim(),
			"aria-label": label,
			title: label,
			onclick: onClick,
			"data-key": key,
		},
		icon(iconName, { size: "sm" }),
	);
}

function toggle(checked, label, onChange, key, { disabled, title } = {}) {
	return h(
		"button",
		{
			type: "button",
			role: "switch",
			class: "lib-switch",
			"aria-checked": checked ? "true" : "false",
			"aria-label": label,
			title: title ?? label,
			"data-key": key,
			disabled: disabled ? "" : undefined,
			onclick: () => onChange(!checked),
		},
		h("span", { class: "lib-switch-thumb", "aria-hidden": "true" }),
	);
}

/** A status chip, as the app's screens show state: green when done, blue
 * while running, amber when it needs the person. */
function chip(label, tone = "") {
	return h("span", {
		class: `lib-chip${tone ? ` is-${tone}` : ""}`,
		text: label,
	});
}

const CHIP_TONE = {
	done: "ok",
	running: "blue",
	waiting: "warm",
	failed: "fail",
};

function dot(stateName, label) {
	return h("span", {
		class: "t-dot",
		"data-state": stateName,
		role: label ? "img" : undefined,
		"aria-label": label,
		"aria-hidden": label ? undefined : "true",
	});
}

function section(title, count, actions, ...body) {
	return h(
		"section",
		{ class: "lib-section" },
		h(
			"div",
			{ class: "lib-section-head" },
			h(
				"h2",
				{ class: "lib-section-title" },
				title,
				count !== undefined
					? h("span", { class: "lib-count", text: integer.format(count) })
					: null,
			),
			actions?.length
				? h("div", { class: "lib-section-actions" }, actions)
				: null,
		),
		...body,
	);
}

function empty(text, ...actions) {
	return h(
		"div",
		{ class: "lib-empty" },
		h("p", { text }),
		actions.some(Boolean)
			? h("div", { class: "lib-empty-actions" }, actions.filter(Boolean))
			: null,
	);
}

function errorBox(text, retry) {
	return h(
		"div",
		{ class: "lib-error", role: "alert" },
		icon("error", { size: "sm" }),
		h("span", { text }),
		retry ? button("Retry", retry, { kind: "t-ghost" }) : null,
	);
}

function row({
	key,
	lead,
	title,
	titleAction,
	titleHint,
	sub,
	meta,
	actions,
	tone,
	extra,
	attrs,
}) {
	const titleTip = titleHint ? `${title}\n${titleHint}` : title;
	const titleNode = titleAction
		? h("button", {
				type: "button",
				class: "lib-row-title lib-link",
				text: title,
				onclick: titleAction,
				"data-key": key ? `${key}:title` : undefined,
				title: titleTip,
			})
		: h("div", { class: "lib-row-title", text: title, title: titleTip });
	return h(
		"div",
		{ class: `lib-row${tone ? ` is-${tone}` : ""}`, ...(attrs ?? {}) },
		lead ? h("div", { class: "lib-row-lead" }, lead) : null,
		h(
			"div",
			{ class: "lib-row-main" },
			titleNode,
			sub
				? (Array.isArray(sub) ? sub : [sub]).map((line) =>
						typeof line === "string"
							? h("div", { class: "lib-row-sub", text: line, title: line })
							: line,
					)
				: null,
			extra,
		),
		meta ? h("div", { class: "lib-row-meta" }, meta) : null,
		actions?.length ? h("div", { class: "lib-row-actions" }, actions) : null,
	);
}

/* ---------- popover menu ---------- */

let openMenu;

function closeMenu(focusTrigger = false) {
	if (!openMenu) return;
	const { menu, trigger } = openMenu;
	menu.remove();
	trigger.setAttribute("aria-expanded", "false");
	openMenu = undefined;
	if (focusTrigger) trigger.focus();
}

function menuButton(label, items, key) {
	const trigger = h(
		"button",
		{
			type: "button",
			class: "t-icon-btn",
			"aria-label": label,
			title: label,
			"aria-haspopup": "menu",
			"aria-expanded": "false",
			"data-key": key,
		},
		icon("more", { size: "sm" }),
	);
	trigger.addEventListener("click", (event) => {
		event.stopPropagation();
		if (openMenu?.trigger === trigger) return closeMenu();
		closeMenu();
		const menu = h(
			"div",
			{ class: "t-menu lib-menu", role: "menu", "aria-label": label },
			items.filter(Boolean).map((item) =>
				h(
					"button",
					{
						type: "button",
						role: "menuitem",
						class: `lib-menu-item${item.danger ? " is-danger" : ""}`,
						// Left out here (allowedHere): shown, off, with why.
						disabled: item.disabled || undefined,
						title: item.title || undefined,
						onclick: () => {
							closeMenu(true);
							item.run();
						},
					},
					item.icon
						? icon(item.icon, { size: "sm" })
						: h("span", { class: "lib-menu-gap" }),
					h("span", { text: item.label }),
				),
			),
		);
		document.body.append(menu);
		const box = trigger.getBoundingClientRect();
		const width = menu.offsetWidth;
		menu.style.top = `${Math.min(box.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
		menu.style.left = `${Math.max(8, Math.min(box.right - width, window.innerWidth - width - 8))}px`;
		trigger.setAttribute("aria-expanded", "true");
		openMenu = { menu, trigger };
		menu.querySelector("button:not([disabled])")?.focus();
	});
	return trigger;
}

document.addEventListener("pointerdown", (event) => {
	if (openMenu && !openMenu.menu.contains(event.target)) closeMenu();
});
window.addEventListener("blur", () => closeMenu());
document.addEventListener("keydown", (event) => {
	if (openMenu) {
		const items = [...openMenu.menu.querySelectorAll("button")];
		const index = items.indexOf(document.activeElement);
		if (event.key === "Escape") {
			event.preventDefault();
			closeMenu(true);
		} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const next =
				(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
				items.length;
			items[next]?.focus();
		} else if (event.key === "Tab") closeMenu();
		return;
	}
	if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
		event.preventDefault();
		document.getElementById("lib-search")?.focus();
	}
});

/* ---------- filtering ---------- */

function query() {
	return (state.queries[state.tab] ?? "").trim().toLowerCase();
}

function matches(...values) {
	const needle = query();
	if (!needle || state.tab === "history") return true;
	return values
		.flat()
		.filter((value) => typeof value === "string")
		.some((value) => value.toLowerCase().includes(needle));
}

function noMatches() {
	return empty(
		`Nothing matches “${state.queries[state.tab]}”.`,
		button("Clear filter", () => setQuery(""), { kind: "t-ghost" }),
	);
}

/* ---------- shell ---------- */

let searchTimer;

function setQuery(value) {
	state.queries[state.tab] = value;
	persist();
	const search = document.getElementById("lib-search");
	if (search && search.value !== value) search.value = value;
	if (state.tab === "history") {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => act("searchHistory", { query: value }), 250);
		return;
	}
	renderPanel();
}

function selectTab(id, focus = false) {
	if (!TABS.some((tab) => tab.id === id)) return;
	const changed = state.tab !== id;
	state.tab = id;
	persist();
	renderShell();
	if (focus)
		document.querySelector(`[role="tab"][aria-selected="true"]`)?.focus();
	if (changed) post({ type: "tab", tab: id });
}

function tabActions() {
	const refresh = iconButton(
		"refresh",
		state.tab === "usage" ? "Refresh usage and prices" : "Refresh",
		() => {
			state.loading = state.tab;
			post({ type: "refresh", section: state.tab });
			renderPanel();
		},
		{ key: "refresh" },
	);
	const actions = {
		orchestrations: [
			button("Start from template", () => act("newOrchestrationFromTemplate"), {
				iconName: "board",
				key: "template",
			}),
			button("New orchestration", () => act("newOrchestration"), {
				kind: "t-primary",
				iconName: "plus",
				key: "new",
			}),
			button("Subagent runs", () => act("subagentRuns"), {
				iconName: "agent",
				key: "subagents",
			}),
		],
		agents: [
			button("Start agent", () => act("startAgent"), {
				kind: "t-primary",
				iconName: "plus",
				key: "start",
			}),
		],
		skills: [
			button("Create skill", () => act("createSkill"), {
				kind: "t-primary",
				iconName: "plus",
				key: "create",
				...allowedHere("createSkill"),
			}),
		],
		// Business users only switch connectors on and off; adding servers is for developers.
		connectors:
			EDITION === "business"
				? []
				: [
						button("Add server", () => act("addMcp"), {
							kind: "t-primary",
							iconName: "plus",
							key: "add",
							...allowedHere("addMcp"),
						}),
					],
		feedback: signedIn
			? [
					button("Send feedback", () => openFeedbackDialog(), {
						kind: "t-primary",
						iconName: "plus",
						key: "feedback-new",
					}),
				]
			: [],
		memory: [],
		notifications: [],
		scheduledSettings: [],
		orchestrationSettings: [],
		signins: [],
		scheduled: [
			button("New scheduled task", () => openScheduledEditor(), {
				kind: "t-primary",
				iconName: "plus",
				key: "sched-new",
			}),
		],
		canvases: [
			button("Publish a file…", () => act("publishPicked"), {
				kind: "t-ghost",
				iconName: "upload",
				key: "publish-picked",
				title:
					"Choose any file on this computer, even one no chat made, to publish and get a link",
			}),
		],
		usage: [
			button("Pricing settings", () => act("usageSettings"), {
				kind: "t-ghost",
				key: "settings",
			}),
		],
		// Terminals, processes and daemons are developer tools.
		activity:
			EDITION === "business"
				? []
				: [
						...(TERMINALS
							? [
									button("Share terminal…", () => act("shareTerminal"), {
										kind: "t-ghost",
										key: "share",
									}),
									button("New process", () => act("createProcess"), {
										kind: "t-ghost",
										iconName: "plus",
										key: "process",
									}),
								]
							: []),
						button(
							state.busy === "restartDaemon"
								? "Restarting…"
								: "Restart daemons",
							() => act("restartDaemon"),
							{
								kind: "t-ghost",
								key: "restart-daemon",
								disabled: state.busy === "restartDaemon",
								title:
									"Restarts the agent daemon for this window and for every other repository it has open, so they pick up new code, credentials and settings. Running chats are stopped (you're asked first).",
							},
						),
					],
		history: state.data.history?.foldersAvailable
			? [
					button("New folder", () => act("newFolder"), {
						kind: "t-ghost",
						iconName: "folder",
						key: "folder",
					}),
				]
			: [],
	}[state.tab];
	// Notification settings have nothing to reload.
	// A page of its own (Orchestrations, Scheduled) refreshes as things change.
	if (PAGE) return actions ?? [];
	return state.tab === "notifications" ? [] : [...(actions ?? []), refresh];
}

/** Whether someone is signed in; the host says so, and when it changes. */
let signedIn = false;

function renderShell() {
	const active = TABS.find((tab) => tab.id === state.tab);
	// A left section list (the Library has a small window of its own) in
	// place of the old tab row; it is still a tablist, now vertical.
	const tabs = h(
		"div",
		{
			class: "lib-tabs",
			role: "tablist",
			"aria-label": "Library sections",
			"aria-orientation": "vertical",
		},
		TABS.map((tab) =>
			h(
				"button",
				{
					type: "button",
					role: "tab",
					id: `tab-${tab.id}`,
					class: "lib-tab",
					"aria-selected": tab.id === state.tab ? "true" : "false",
					"aria-controls": "lib-panel",
					tabindex: tab.id === state.tab ? "0" : "-1",
					"aria-label":
						tab.id === "memory" && memoryCount
							? `${tab.label}, ${memoryCount} waiting`
							: undefined,
					onclick: () => selectTab(tab.id),
					onkeydown: (event) => {
						const index = TABS.findIndex((item) => item.id === tab.id);
						const step = {
							ArrowDown: 1,
							ArrowUp: -1,
							ArrowRight: 1,
							ArrowLeft: -1,
						}[event.key];
						if (step) {
							event.preventDefault();
							selectTab(
								TABS[(index + step + TABS.length) % TABS.length].id,
								true,
							);
						} else if (event.key === "Home" || event.key === "End") {
							event.preventDefault();
							selectTab(
								TABS[event.key === "Home" ? 0 : TABS.length - 1].id,
								true,
							);
						}
					},
				},
				tab.icon ? icon(tab.icon, { size: "sm" }) : null,
				h("span", { class: "lib-tab-label" }, tab.label),
				tab.id === "memory" && memoryCount
					? h("span", { class: "lib-tab-count", text: String(memoryCount) })
					: null,
			),
		),
	);
	const search = h("input", {
		id: "lib-search",
		class: "lib-search-input",
		type: "search",
		placeholder: active.search,
		"aria-label": active.search.replace("…", ""),
		value: state.queries[state.tab] ?? "",
		spellcheck: "false",
		autocomplete: "off",
		oninput: (event) => setQuery(event.target.value),
		onkeydown: (event) => {
			if (event.key === "Escape" && event.target.value) {
				event.preventDefault();
				setQuery("");
			}
		},
	});
	app.replaceChildren(
		h(
			"nav",
			{ class: "lib-nav", "aria-label": "Library" },
			h(SHELL ? "h2" : "h1", { class: "lib-title" }, "Library"),
			tabs,
			// Not a section: it asks first, then signs out of HitchQuill. The
			// app's top bar has it in the profile menu, so only the classic
			// layout shows it here.
			signedIn && !SHELL
				? h("button", {
						type: "button",
						class: "lib-tab lib-signout",
						title: "Sign out of HitchQuill on this computer",
						text: "Sign out",
						onclick: () => act("signOut"),
					})
				: null,
		),
		h(
			"div",
			{ class: "lib-main" },
			h(
				"header",
				{ class: "lib-head" },
				SHELL
					? h(
							"div",
							{ class: "lib-page-head" },
							h(
								"div",
								{ class: "lib-page-heading" },
								h("div", {
									class: "lib-eyebrow",
									text: PAGE ? "WORKSPACE" : "LIBRARY",
								}),
								h("h1", { class: "lib-page-title" }, active.label),
								active.about
									? h("p", { class: "lib-page-about" }, active.about)
									: null,
							),
							h("div", { class: "lib-toolbar-actions" }, tabActions()),
						)
					: null,
				h(
					"div",
					{ class: "lib-toolbar" },
					active.noSearch || PAGE
						? null
						: h(
								"label",
								{ class: "lib-search" },
								icon("search", { size: "sm" }),
								search,
							),
					SHELL
						? null
						: h("div", { class: "lib-toolbar-actions" }, tabActions()),
				),
			),
			h("div", {
				id: "lib-notice",
				class: "lib-notice",
				role: "status",
				"aria-live": "polite",
			}),
			h("div", {
				id: "lib-panel",
				class: "lib-panel",
				role: "tabpanel",
				"aria-labelledby": `tab-${state.tab}`,
				tabindex: "-1",
			}),
		),
	);
	app.removeAttribute("aria-busy");
	renderPanel();
}

function renderPanel() {
	const panel = document.getElementById("lib-panel");
	if (!panel) return;
	const focusedKey = document.activeElement?.dataset?.key;
	// A text box keeps its caret when the screen is redrawn under it.
	const caret =
		focusedKey && typeof document.activeElement?.selectionStart === "number"
			? [
					document.activeElement.selectionStart,
					document.activeElement.selectionEnd,
				]
			: undefined;
	const data = state.data[state.tab];
	const error = state.errors[state.tab];
	pageDetail = false;
	let content;
	if (error && !data)
		content = [
			errorBox(error, () => post({ type: "refresh", section: state.tab })),
		];
	else if (!data)
		content = [h("p", { class: "lib-loading", text: "Loading…" })];
	else {
		const render = {
			agents: renderAgents,
			skills: renderSkills,
			connectors: renderConnectors,
			canvases: renderCanvases,
			orchestrations: renderOrchestrations,
			usage: (usage) => [budgetCard(), ...[renderUsage(usage)].flat()],
			activity: renderActivity,
			history: renderHistory,
			memory: renderMemory,
			notifications: renderNotifications,
			scheduledSettings: (data) => renderAutomation(data, "scheduled"),
			orchestrationSettings: (data) => renderAutomation(data, "orchestrations"),
			scheduled: renderScheduled,
			signins: renderSignins,
			feedback: renderFeedback,
		}[state.tab];
		content = [error ? errorBox(error) : null, ...[render(data)].flat()];
	}
	panel.replaceChildren(...content.filter(Boolean));
	// One orchestration or task open: it has its own heading, as in the mocks.
	document.body.classList.toggle("lib-detail", pageDetail);
	panel.setAttribute(
		"aria-busy",
		state.loading === state.tab ? "true" : "false",
	);
	panel.dataset.tab = state.tab;
	if (focusedKey) {
		const target = [...app.querySelectorAll("[data-key]")].find(
			(element) => element.dataset.key === focusedKey,
		);
		target?.focus();
		if (caret && typeof target?.setSelectionRange === "function")
			try {
				target.setSelectionRange(...caret);
			} catch {
				// Not every input type has a caret.
			}
	}
}

function notice(text, tone = "ok") {
	const box = document.getElementById("lib-notice");
	if (!box) return;
	box.textContent = text;
	box.dataset.tone = tone;
	box.classList.add("is-visible");
	clearTimeout(notice.timer);
	notice.timer = setTimeout(
		() => box.classList.remove("is-visible"),
		tone === "error" ? 9000 : 3500,
	);
}

/* ---------- Agents ---------- */

function runState(status) {
	if (status === "completed") return ["done", "Completed"];
	if (status === "failed") return ["failed", "Failed"];
	if (status === "cancelled") return ["", "Cancelled"];
	if (status === "waiting-approval") return ["waiting", "Waiting for approval"];
	if (status === "queued") return ["", "Queued"];
	return ["running", "Running"];
}

/** A run's own words are often a whole prompt. The list shows its first
 * sentence; the prompt and what the agent said last sit behind Details. */
function runTitle(objective = "") {
	const text = String(objective).replace(/\s+/g, " ").trim();
	const request = /Current request:\s*(.+?)(?:\s+Recent steps|$)/i.exec(text);
	if (/^Answer the user's side question/i.test(text) && request)
		return `Side question · ${clip(request[1], 90)}`;
	const sentence = text.split(/(?<=[.!?])\s/)[0] ?? text;
	return clip(sentence, 110) || "Agent run";
}

function clip(text, max) {
	const value = String(text).trim();
	return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
}

function dayBucket(iso) {
	const then = new Date(iso);
	if (Number.isNaN(then.getTime())) return "Earlier";
	const start = new Date();
	start.setHours(0, 0, 0, 0);
	const days = Math.floor((start.getTime() - then.getTime()) / 86_400_000) + 1;
	if (then >= start) return "Today";
	if (days <= 1) return "Yesterday";
	if (days <= 7) return "This week";
	return "Earlier";
}

/** Runs split into "Needs you", "Running", and by day, newest first. Runs
 * that repeat the same task in a row fold into one line. */
function runGroups(runs) {
	const order = [
		"Needs you",
		"Running",
		"Today",
		"Yesterday",
		"This week",
		"Earlier",
	];
	const groups = new Map(order.map((name) => [name, []]));
	for (const run of runs) {
		const name =
			run.status === "waiting-approval"
				? "Needs you"
				: ["queued", "running"].includes(run.status)
					? "Running"
					: dayBucket(run.createdAt);
		groups.get(name).push(run);
	}
	return order
		.map((name) => ({ name, runs: groups.get(name) }))
		.filter((group) => group.runs.length)
		.map((group) => {
			const folded = [];
			for (const run of group.runs) {
				const key = `${run.definitionId}|${run.status}|${runTitle(run.objective).slice(0, 60)}`;
				const last = folded.at(-1);
				if (last && last.key === key) last.more.push(run);
				else folded.push({ key, run, more: [] });
			}
			return { name: group.name, count: group.runs.length, items: folded };
		});
}

const RUNS_SHOWN = 12;

function runGroup(group) {
	const shown = group.items.slice(0, RUNS_SHOWN);
	const rest = group.items.slice(RUNS_SHOWN);
	return h(
		"div",
		{ class: "lib-group" },
		h(
			"h3",
			{ class: "lib-group-title" },
			h("span", { text: group.name }),
			h("span", { class: "lib-faint", text: String(group.count) }),
		),
		h("div", { class: "lib-list" }, shown.map(runItem)),
		rest.length
			? h(
					"details",
					{ class: "lib-copies" },
					h("summary", { text: `Show ${rest.length} more` }),
					h("div", { class: "lib-list" }, rest.map(runItem)),
				)
			: null,
	);
}

function runItem(item) {
	const first = runRow(item.run);
	if (!item.more.length) return first;
	return h(
		"div",
		{ class: "lib-fold" },
		first,
		h(
			"details",
			{ class: "lib-copies" },
			h("summary", { text: `${item.more.length} similar earlier` }),
			h(
				"div",
				{ class: "lib-list" },
				item.more.map((run) => runRow(run)),
			),
		),
	);
}

function runRow(run) {
	const [dotState, label] = runState(run.status);
	const active = ["queued", "running", "waiting-approval"].includes(run.status);
	return row({
		key: `run:${run.id}`,
		tone:
			run.status === "waiting-approval"
				? "attn"
				: run.status === "failed"
					? "fail"
					: undefined,
		lead: dot(dotState, label),
		title: runTitle(run.objective),
		sub: [
			[
				label,
				run.definitionId,
				run.model ? modelName(run.model) : "",
				run.mode === "foreground" ? "Foreground" : "",
				timeAgo(run.createdAt),
			]
				.filter(Boolean)
				.join(" · "),
			run.error
				? h("div", { class: "lib-row-sub is-fail", text: clip(run.error, 160) })
				: null,
		].filter(Boolean),
		extra: h(
			"details",
			{ class: "lib-run-details" },
			h("summary", { text: "Details" }),
			h("div", { class: "lib-row-sub", text: run.objective }),
			run.result ? h("div", { class: "lib-row-sub", text: run.result }) : null,
			run.worktreePath
				? h("code", { class: "lib-path", text: run.worktreePath })
				: null,
		),
		actions: active
			? [
					button("Cancel", () => act("cancelAgent", { id: run.id }), {
						kind: "t-ghost",
						key: `cancel:${run.id}`,
					}),
				]
			: [],
	});
}

/** The shell's Orchestrations page: each orchestration, how far it has got,
 * and whether it needs you. A click opens it on the Grid. */
const ORCHESTRATION_STATE = {
	running: ["running", "Running"],
	starting: ["running", "Running"],
	queued: ["", "Queued"],
	waiting_approval: ["waiting", "Needs you"],
	needs_input: ["waiting", "Needs you"],
	completed: ["done", "Complete"],
	done: ["done", "Complete"],
	failed: ["failed", "Failed"],
	cancelled: ["", "Stopped"],
	interrupted: ["", "Stopped"],
};

/** True while a page shows one orchestration or task, with its own head. */
let pageDetail = false;

/** The orchestration open on the app's page, its picked step and map page. */
const orch = { detail: undefined, step: undefined, page: undefined };

/** A step's state on the map: [word, map class, chip tone]. */
/** Isometric art drawn as markup: style attributes move onto the CSS object
 * model, which the webview's CSP allows. */
function art(markup) {
	const holder = h("span", { class: "station-art" });
	const parsed = new DOMParser().parseFromString(
		`<!doctype html><body>${markup}`,
		"text/html",
	);
	const styled = [...parsed.body.querySelectorAll("[style]")].map((element) => {
		const css = element.getAttribute("style");
		element.removeAttribute("style");
		return [element, css];
	});
	holder.replaceChildren(
		...[...parsed.body.childNodes].map((node) => document.adoptNode(node)),
	);
	for (const [element, css] of styled) element.style.cssText = css;
	return holder;
}

/** Where up to five stations stand round the hub, in percent, as in the mocks. */
const STATION_SPOTS = [
	[[76, 53]],
	[
		[21, 46],
		[79, 46],
	],
	[
		[20, 43],
		[79, 41],
		[63, 77],
	],
	[
		[20, 28],
		[79, 28],
		[79, 73],
		[20, 73],
	],
	[
		[18, 26],
		[51, 16],
		[82, 28],
		[80, 74],
		[19, 74],
	],
];

/** The map's look for a step, from the full tab's kind for it. */
const MAP_KIND = {
	done: ["complete", "ok"],
	running: ["running", "blue"],
	waiting: ["paused", "warm"],
	failed: ["failed", "fail"],
	idle: ["waiting", ""],
};

/** What the full tab needs, from a list item that came without it (the
 * shell preview): the steps' states and what each starts after. */
function fullOrchestration(item) {
	if (item.full) return item.full;
	const children = item.children ?? [];
	const ids = new Map(children.map((child) => [child.title, child.id]));
	return {
		id: item.id,
		title: item.title,
		objective: item.objective,
		parentSessionId: item.parentSessionId,
		parentStatus: item.status,
		startedAt: item.startedAt,
		...(item.stopped ? { stopped: {} } : {}),
		children: children.map((child) => ({
			id: child.id,
			title: child.title,
			status: child.status,
			held: child.held,
			after: (child.after ?? []).map((title) => ({
				id: ids.get(title) ?? title,
				title,
			})),
		})),
	};
}

/** The full tab's buttons, drawn on this page, post through the Library. */
let orchestrationOpen;
configureOrchestration({
	postMessage: (message) =>
		orchestrationOpen &&
		act("orchestrationMessage", { id: orchestrationOpen, message }),
	render: () => renderPanel(),
});

/** One orchestration on the app's page: its progress and what needs you, the
 * map of its steps round the coordination hub, and the picked step with
 * everything the full orchestration tab shows for it. */
function orchestrationDetail(item) {
	pageDetail = true;
	orchestrationOpen = item.id;
	setOrchestration(fullOrchestration(item), {
		business: EDITION === "business",
		now: Date.now(),
	});
	const parts = orchestrationMapParts(
		orch.step === "parent" ? undefined : orch.step,
	);
	const steps = parts.waves.flatMap((wave) => wave.steps);
	const back = button(
		"All orchestrations",
		() => {
			orch.detail = undefined;
			renderPanel();
		},
		{ kind: "t-ghost lib-back", iconName: "chevron-left", key: "orch-back" },
	);
	const running =
		!item.stopped &&
		!["done", "incomplete", "failed", "cancelled"].includes(parts.state);
	const coordination = () =>
		item.parentSessionId &&
		act("openSession", { sessionId: item.parentSessionId });
	const head = h(
		"div",
		{ class: "lib-page-head lib-detail-head" },
		h(
			"div",
			{ class: "lib-page-heading" },
			h(
				"div",
				{ class: "lib-eyebrow" },
				"ORCHESTRATION · ",
				h("span", { text: parts.stateWord.toUpperCase() }),
			),
			h("h1", { class: "lib-page-title" }, item.title || "Orchestration"),
			item.objective
				? h("p", { class: "lib-page-about orch-about" }, item.objective)
				: null,
		),
		h(
			"div",
			{ class: "lib-toolbar-actions" },
			running && item.parentSessionId
				? button("Stop", () => act("orchestrationStop", { id: item.id }), {
						iconName: "stop",
						key: "orch-stop",
						title: "Stop every step; each step's work is saved as a commit",
					})
				: null,
			button("Coordination chat", coordination, {
				kind: "t-primary",
				iconName: "chat",
				key: "orch-chat",
				disabled: !item.parentSessionId,
			}),
			EDITION === "business"
				? null
				: button(
						"Open on Board",
						() => act("openOrchestration", { id: item.id }),
						{ iconName: "orchestration", key: "orch-board" },
					),
		),
	);
	const top = [back, head, parts.overview, parts.needs, parts.summary];
	if (!steps.length)
		return [
			...top,
			h(
				"div",
				{ class: "crew-layout crew-layout-empty" },
				h(
					"div",
					{ class: "lib-panel-box lib-empty" },
					h("p", {
						text: "No steps yet. The coordination chat is planning them.",
					}),
				),
				h("aside", { class: "station-inspector orch-inspector" }, parts.parent),
			),
		];
	const pages = Math.max(1, Math.ceil(steps.length / 5));
	const parentPicked = orch.step === "parent";
	const index = Math.max(
		0,
		steps.findIndex((step) => step.id === parts.picked),
	);
	const page = Math.min(orch.page ?? Math.floor(index / 5), pages - 1);
	const start = page * 5;
	const shown = steps.slice(start, start + 5);
	const spots = STATION_SPOTS[shown.length - 1];
	const complete = steps.filter((step) => step.kind === "done").length;
	const planned = steps.filter((step) => step.planned).length;
	const pick = (step) => {
		orch.step = step.id;
		renderPanel();
	};
	const svgNs = "http://www.w3.org/2000/svg";
	const paths = document.createElementNS(svgNs, "svg");
	paths.setAttribute("class", "handoff-paths");
	paths.setAttribute("viewBox", "0 0 100 100");
	paths.setAttribute("preserveAspectRatio", "none");
	paths.setAttribute("aria-hidden", "true");
	shown.forEach((step, i) => {
		const [x, y] = spots[i];
		const path = document.createElementNS(svgNs, "path");
		path.setAttribute("class", MAP_KIND[step.kind]?.[0] ?? "waiting");
		path.setAttribute(
			"d",
			`M50 50 L${(50 + x) / 2} ${50 + (y - 50) * 0.22} L${x} ${y}`,
		);
		paths.append(path);
	});
	const hub = h(
		"button",
		{
			type: "button",
			class: `station hub-station${parentPicked ? " station-selected" : ""}`,
			style: { "--x": "50%", "--y": "50%" },
			"aria-pressed": parentPicked ? "true" : "false",
			"aria-label": "The orchestrator",
			"data-key": "orch-hub",
			onclick: () => {
				orch.step = "parent";
				renderPanel();
			},
		},
		art(campus(2, "alert", false, "hub")),
		h(
			"span",
			{ class: "station-label" },
			icon("orchestration", { size: "sm" }),
			"Coordination hub",
		),
	);
	const stations = shown.map((step, i) => {
		const [x, y] = spots[i];
		const kind = MAP_KIND[step.kind]?.[0] ?? "waiting";
		const selected = !parentPicked && start + i === index;
		return h(
			"button",
			{
				type: "button",
				class: `station ${kind}${selected ? " station-selected" : ""}${step.planned ? " station-planned" : ""}`,
				style: { "--x": `${x}%`, "--y": `${y}%` },
				"aria-pressed": selected ? "true" : "false",
				"aria-label": `${step.title} · ${step.label}`,
				"data-key": `orch-station:${step.id}`,
				onclick: () => pick(step),
			},
			art(
				campus(
					1,
					kind === "running"
						? "working"
						: kind === "paused"
							? "alert"
							: "ready",
					false,
					`station-${i}`,
				),
			),
			h("span", { class: "station-label" }, h("i"), h("span", {}, step.title)),
		);
	});
	const pager =
		pages > 1
			? h(
					"div",
					{ class: "map-pagination" },
					iconButton("chevron-left", "Previous stations", () => {
						orch.page = Math.max(0, page - 1);
						renderPanel();
					}),
					h("span", {
						text: `${start + 1}–${start + shown.length} / ${steps.length}`,
					}),
					iconButton("chevron-right", "Next stations", () => {
						orch.page = Math.min(pages - 1, page + 1);
						renderPanel();
					}),
				)
			: null;
	const legend = h(
		"div",
		{ class: "map-legend" },
		[
			["complete", "Complete"],
			["running", "Running"],
			["paused", "Needs you"],
			["failed", "Failed"],
			["waiting", "Waiting"],
		].map(([kind, word]) => h("span", {}, h("i", { class: kind }), word)),
	);
	const map = h(
		"section",
		{ class: "crew-campus", "aria-label": "Orchestration map" },
		h(
			"header",
			{},
			h("h2", { text: "Orchestration map" }),
			h("span", {
				text: `${complete} of ${steps.length - planned} complete${planned ? ` · ${planned} planned` : ""}`,
			}),
		),
		h("div", { class: "campus-ground" }, paths, hub, stations),
		pager,
		legend,
	);
	// The plan in waves: a step starts once what it waits for has finished.
	const plan = h(
		"section",
		{ class: "orch-plan" },
		h("h3", { text: "Execution plan" }),
		parts.waves.map((wave) =>
			h(
				"div",
				{ class: "orch-plan-wave" },
				wave.label
					? h("p", { class: "orch-wave-label", text: wave.label })
					: null,
				h(
					"ol",
					{ class: "crew-steps" },
					wave.steps.map((step) => {
						const [kind, tone] = MAP_KIND[step.kind] ?? ["waiting", ""];
						const i = steps.indexOf(step);
						return h(
							"li",
							{},
							h(
								"button",
								{
									type: "button",
									class: !parentPicked && i === index ? "selected" : "",
									"data-key": `orch-plan:${step.id}`,
									onclick: () => {
										orch.page = Math.floor(i / 5);
										pick(step);
									},
								},
								h("span", {}, h("i", { class: kind }), step.title),
								chip(step.label, tone),
							),
						);
					}),
				),
			),
		),
	);
	// A step that finished can still be run again with the same brief, next to
	// its "Open chat"; one that fell short or failed offers "Try again on…".
	const picked = steps[index];
	const panel = parentPicked ? [parts.parent] : parts.step;
	if (!parentPicked && picked && !picked.planned && picked.kind === "done")
		panel
			.find((node) => node.classList?.contains("orch-sel-actions"))
			?.append(
				button(
					"Retry step",
					() => act("orchestrationRetry", { id: item.id, childId: picked.id }),
					{
						iconName: "refresh",
						key: "orch-step-retry",
						title: "A fresh attempt in the same worktree, with the same brief",
					},
				),
			);
	const inspector = h(
		"aside",
		{ class: "station-inspector orch-inspector" },
		...panel,
		plan,
	);
	return [...top, h("div", { class: "crew-layout" }, map, inspector)];
}

function renderOrchestrations(data) {
	const open = SHELL
		? (data.items ?? []).find((item) => item.id === orch.detail)
		: undefined;
	if (open) return orchestrationDetail(open);
	const items = (data.items ?? []).filter((item) =>
		matches(item.title, item.objective),
	);
	if (!(data.items ?? []).length)
		return [
			empty(
				"No orchestrations yet. Start one when the work needs several agents, each on its own step.",
				button("New orchestration", () => act("newOrchestration"), {
					kind: "t-primary",
					iconName: "plus",
				}),
			),
		];
	if (!items.length) return [noMatches()];
	const list = h(
		"div",
		{ class: "lib-list" },
		items.map((item) => {
			const [tone, label] = item.stopped
				? ["", "Stopped"]
				: (ORCHESTRATION_STATE[item.status] ?? ["", "Idle"]);
			if (SHELL)
				return row({
					key: `orchestration:${item.id}`,
					lead: icon("orchestration", { size: "sm" }),
					title: item.title || "Orchestration",
					titleAction: () => {
						orch.detail = item.id;
						orch.step = undefined;
						orch.page = undefined;
						renderPanel();
					},
					sub: item.objective || undefined,
					// Another project's run says which project it belongs to.
					meta: [
						item.city ? chip(item.city) : null,
						chip(label, CHIP_TONE[tone]),
					],
				});
			return row({
				key: `orchestration:${item.id}`,
				lead: icon("orchestration", { size: "sm" }),
				title: item.title || "Orchestration",
				titleAction: () => act("openOrchestration", { id: item.id }),
				sub: item.objective || undefined,
				meta: [
					item.steps
						? h("span", {
								class: "lib-faint",
								text: `${item.done} of ${plural(item.steps, "step")}`,
							})
						: null,
					h("span", { class: "lib-state" }, dot(tone), label),
				],
				actions: [
					iconButton("chevron-right", "Open", () =>
						act("openOrchestration", { id: item.id }),
					),
				],
			});
		}),
	);
	// The app's page is the list alone, as in the mocks.
	return PAGE ? [list] : [section("Orchestrations", items.length, [], list)];
}

function renderAgents(data) {
	const runs = data.runs.filter((run) =>
		matches(run.objective, run.definitionId, run.model),
	);
	const definitions = data.definitions.filter((item) =>
		matches(item.name, item.instructions, item.id),
	);
	const custom = data.custom.filter((item) =>
		matches(item.name, item.id, item.path),
	);
	const isActive = (run) =>
		["queued", "running", "waiting-approval"].includes(run.status);
	const waiting = runs.filter((run) => run.status === "waiting-approval");
	const active = [
		...waiting,
		...runs.filter((run) => isActive(run) && run.status !== "waiting-approval"),
	];
	const past = runs.filter((run) => !isActive(run));
	const parts = [];
	parts.push(
		h("p", {
			class: "lib-summary",
			text: "Agents are helpers HitchQuill runs in the background, each in its own worktree. Your chats start most of them (side questions, reviews, investigations); you can also start one yourself.",
		}),
	);
	if (!data.daemonRunning)
		parts.push(
			errorBox(
				"The agent daemon isn't running, so agent definitions can't load. Start a chat or run Restart Agent Daemon, then refresh.",
			),
		);
	if (active.length)
		parts.push(
			section(
				"Working now",
				active.length,
				[],
				h("div", { class: "lib-run-groups" }, runGroups(active).map(runGroup)),
			),
		);
	else if (!runs.length)
		parts.push(
			section(
				"Background runs",
				undefined,
				[],
				query()
					? noMatches()
					: empty(
							"No agent runs yet. Start one to work in the background in its own worktree.",
							button("Start agent", () => act("startAgent"), {
								kind: "t-primary",
								iconName: "plus",
							}),
						),
			),
		);
	parts.push(
		section(
			"Available agents",
			definitions.length,
			[],
			definitions.length
				? h(
						"div",
						{ class: "lib-list" },
						definitions.map((definition) =>
							row({
								key: `def:${definition.id}`,
								lead: icon("agent", { size: "sm" }),
								title: definition.name,
								// What it is for, in plain words; its instructions to the
								// model only when there is nothing else.
								sub:
									definition.description || definition.instructions
										? h("div", {
												class: "lib-row-sub lib-clamp",
												text: definition.description || definition.instructions,
											})
										: undefined,
								meta: h("span", {
									class: "lib-meta-text",
									text: agentKindText(definition),
								}),
								actions: [
									button(
										"Start",
										() => act("startAgent", { id: definition.id }),
										{ kind: "t-ghost", key: `start:${definition.id}` },
									),
								],
							}),
						),
					)
				: empty(
						data.daemonRunning
							? "No agent definitions are available."
							: "Agent definitions load once the daemon is running.",
					),
		),
	);
	parts.push(
		section(
			"Custom agents",
			custom.length,
			[
				button("New custom agent", () => act("manageCustomAgents"), {
					kind: "t-ghost",
					iconName: "plus",
					key: "new-custom",
					...allowedHere("manageCustomAgents"),
				}),
			],
			data.diagnostics?.length
				? h(
						"div",
						{ class: "lib-warn", role: "note" },
						icon("warning", { size: "sm" }),
						h("span", {
							text: `${plural(data.diagnostics.length, "custom agent file")} could not be loaded: ${data.diagnostics.map((item) => `${item.path} (${item.message})`).join("; ")}`,
						}),
					)
				: null,
			custom.length
				? h(
						"div",
						{ class: "lib-list" },
						custom.map((agent) =>
							row({
								key: `custom:${agent.id}`,
								lead: icon("agent", { size: "sm" }),
								title: agent.name,
								sub: h("code", {
									class: "lib-path",
									text: agent.path,
									title: agent.path,
								}),
								meta: h("span", {
									class: "lib-meta-text",
									text:
										agent.scope === "user"
											? "All repositories"
											: agent.scope === "workspace" || agent.scope === "project"
												? "This repository"
												: agent.scope,
								}),
								actions: [
									button("Start", () => act("startAgent", { id: agent.id }), {
										kind: "t-ghost",
										key: `startc:${agent.id}`,
									}),
									button(
										"Edit…",
										() => act("manageCustomAgents", { id: agent.id }),
										{
											kind: "t-ghost",
											key: `edit:${agent.id}`,
											...allowedHere("manageCustomAgents"),
										},
									),
								],
							}),
						),
					)
				: empty(
						"Portable custom agents saved under .hitchquill/agents appear here.",
					),
		),
	);
	if (past.length)
		parts.push(
			section(
				"Past runs",
				past.length,
				[],
				h("div", { class: "lib-run-groups" }, runGroups(past).map(runGroup)),
			),
		);
	return parts;
}

/* ---------- Skills ---------- */

function renderSkills(data) {
	const skills = data.skills.filter((skill) =>
		matches(skill.name, skill.description, skill.source, skill.id),
	);
	if (!data.skills.length)
		return [
			!data.daemonRunning
				? errorBox(
						"The agent daemon isn't running, so skills can't load. Start a chat or run Restart Agent Daemon, then refresh.",
					)
				: null,
			empty(
				EDITION === "business"
					? "No skills yet. A skill teaches HitchQuill how your team does a task, such as a report or a review. Create one, or ask your team to share theirs."
					: "No skills yet. A skill is a folder with a SKILL.md file in .hitchquill/skills, ~/.hitchquill/skills, .claude/skills or a plugin. HitchQuill picks up new ones automatically.",
				button("Create skill", () => act("createSkill"), {
					kind: "t-primary",
					iconName: "plus",
					...allowedHere("createSkill"),
				}),
			),
		];
	if (!skills.length) return [noMatches()];
	const needsTrust = (skill) => skill.status === "untrusted" || !skill.trusted;
	const review = skills.filter(needsTrust);
	const ready = skills.filter((skill) => !needsTrust(skill));
	const enabled = data.skills.filter((skill) => skill.enabled).length;
	const unreviewed = data.skills.filter(needsTrust).length;
	return [
		h("p", {
			class: "lib-summary",
			text: `${plural(data.skills.length, "skill")} · ${integer.format(enabled)} enabled`,
		}),
		unreviewed
			? h(
					"p",
					{ class: "lib-warn", role: "note" },
					icon("shield", { size: "sm" }),
					h("span", {
						text: `${plural(unreviewed, "skill")} ${unreviewed === 1 ? "hasn't" : "haven't"} had a trust review yet. Use Review trust on a skill to trust or block it.`,
					}),
				)
			: null,
		review.length
			? section(
					"Needs a trust review",
					review.length,
					[],
					skillList(review, true),
				)
			: null,
		ready.length
			? section("Ready", ready.length, [], skillList(ready, false))
			: null,
	].filter(Boolean);
}

const TRUST_DIAGNOSTIC = /^skill trust has not been reviewed\.?$/i;

/** Where a skill lives, in words: "Project · .claude/skills". */
function skillOrigin(skill) {
	const source = String(skill.source ?? "");
	const place = source.startsWith("~")
		? "Personal"
		: source.startsWith(".")
			? "Project"
			: "";
	return [
		place ? `${place} · ${source}` : source,
		skill.alsoInClaude ? "also in Claude" : "",
	]
		.filter(Boolean)
		.join(" · ");
}

function skillList(skills, reviewing) {
	return h(
		"div",
		{ class: "lib-list" },
		skills.map((skill) => {
			const invalid = skill.status === "invalid";
			// Said once in the section's note, not on every row.
			const diagnostics = (skill.diagnostics ?? []).filter(
				(item) => !(reviewing && TRUST_DIAGNOSTIC.test(String(item).trim())),
			);
			return row({
				key: `skill:${skill.id}`,
				tone: invalid ? "fail" : undefined,
				title: skill.name,
				titleAction: () => act("openSkill", { id: skill.id }),
				sub: [
					h("div", {
						class: "lib-row-sub lib-clamp",
						text: skill.description || "No description in SKILL.md",
						title: skill.description || "",
					}),
					h("div", {
						class: "lib-row-sub lib-faint",
						text: skillOrigin(skill),
						title: `${skill.path} · v${skill.version}`,
					}),
					diagnostics.length
						? h("div", {
								class: "lib-row-sub is-fail",
								text: diagnostics.join(" · "),
							})
						: null,
				].filter(Boolean),
				actions: [
					reviewing
						? button(
								"Review trust",
								() => act("trustSkill", { id: skill.id }),
								{
									kind: "t-chip t-attn",
									key: `trust:${skill.id}`,
									...allowedHere("trustSkill"),
								},
							)
						: null,
					toggle(
						skill.enabled,
						`${skill.enabled ? "Disable" : "Enable"} ${skill.name}`,
						(next) => act("toggleSkill", { id: skill.id, enabled: next }),
						`toggle:${skill.id}`,
					),
					menuButton(
						`More actions for ${skill.name}`,
						[
							{
								label: "Open SKILL.md",
								icon: "file",
								...allowedHere("openSkill"),
								run: () => act("openSkill", { id: skill.id }),
							},
							{
								label: "Reveal in Finder",
								icon: "folder-open",
								...allowedHere("revealSkill"),
								run: () => act("revealSkill", { id: skill.id }),
							},
							{
								label: skill.trusted ? "Review trust…" : "Trust or block…",
								icon: "shield",
								...allowedHere("trustSkill"),
								run: () => act("trustSkill", { id: skill.id }),
							},
						],
						`more:${skill.id}`,
					),
				].filter(Boolean),
			});
		}),
	);
}

/* ---------- MCPs ---------- */

/* ---------- access token, typed into the connector's own row ---------- */

// Which server's token field is open, and what has been typed. The panel is
// rebuilt whenever data changes, so the draft lives here, not in the input.
let tokenOpenFor;
let tokenDraft = "";
let tokenError = "";

function focusTokenField(id) {
	setTimeout(
		() =>
			[...document.querySelectorAll("[data-key]")]
				.find((element) => element.dataset.key === `token:${id}`)
				?.focus(),
		0,
	);
}

function openTokenField(id) {
	tokenOpenFor = id;
	tokenDraft = "";
	tokenError = "";
	renderPanel();
	focusTokenField(id);
}

function closeTokenField() {
	tokenOpenFor = undefined;
	tokenDraft = "";
	tokenError = "";
	renderPanel();
}

function saveToken(id) {
	const token = tokenDraft.trim();
	if (!token) {
		tokenError = "Paste the token first";
		renderPanel();
		focusTokenField(id);
		return;
	}
	act("setMcpToken", { id, token });
	closeTokenField();
	notice("Token saved. Connecting…");
}

function tokenField(server) {
	return h(
		"form",
		{
			class: "lib-token",
			onsubmit: (event) => {
				event.preventDefault();
				saveToken(server.id);
			},
		},
		h(
			"div",
			{ class: "lib-token-row" },
			h("input", {
				type: "password",
				class: "lib-token-input",
				autocomplete: "off",
				spellcheck: "false",
				placeholder: "Paste the access token",
				value: tokenDraft,
				"aria-label": `Access token for ${server.id}`,
				"data-key": `token:${server.id}`,
				oninput: (event) => {
					tokenDraft = event.target.value;
				},
				onkeydown: (event) => {
					if (event.key === "Escape") closeTokenField();
				},
			}),
			button("Save", () => saveToken(server.id), {
				kind: "t-primary",
				key: `token-save:${server.id}`,
			}),
			button("Cancel", closeTokenField, {
				kind: "t-ghost",
				key: `token-cancel:${server.id}`,
			}),
		),
		tokenError
			? h("div", { class: "lib-row-sub is-fail", text: tokenError })
			: null,
		h("div", {
			class: "lib-row-sub",
			text: "Paste the access token for this connector. It stays on this Mac in a file only you can read.",
		}),
	);
}

/** A token connector whose server answered 401/403: the token that was given is
 * wrong, expired, or for another environment. (The server's own reason is not
 * shown: a server can echo what it was sent.) */
function tokenRejected(server) {
	return /returned 40[13]\b/.test(server.health?.lastError || "");
}

/** What a row says about its server: `text` for the dot and plain lines,
 * `label` for the status chip and `detail` for what follows the chip. */
function mcpStatus(server, authType) {
	const state = server.state;
	if (state === "disabled")
		return { dot: "", text: "Disabled", label: "Disabled" };
	if (state === "auth-required") {
		// A connector the admin set to an access token has no browser sign-in.
		// One that had a session and lost it has expired; one that never had
		// one needs the first sign-in.
		const label =
			authType === "token"
				? tokenRejected(server)
					? "Token rejected"
					: "Token needed"
				: server.health?.lastConnectedAt
					? "Session expired"
					: "Sign-in needed";
		return { dot: "waiting", text: label, label, tone: "attn" };
	}
	if (state === "connected" || state === "healthy") {
		const detail = server.tools.length
			? plural(server.tools.length, "tool")
			: undefined;
		return {
			dot: "running",
			text: detail ? `Connected · ${detail}` : "Connected",
			label: "Connected",
			detail,
			ok: true,
		};
	}
	if (state === "connecting")
		return {
			dot: "running",
			text: "Connecting…",
			label: "Connecting…",
			busy: true,
		};
	if (state === "error" || state === "failed" || server.health?.lastError) {
		// The server was reached but never answered: say that, not just "failed".
		const label = isTimeoutError(server.health?.lastError)
			? "Not responding"
			: "Not connected";
		return { dot: "failed", text: label, label, tone: "fail" };
	}
	const text = state === "disconnected" ? "Disconnected" : state;
	return { dot: "", text, label: text };
}

/* ---------- Retry and sign-in answer at once ---------- */

// A reconnect can take the daemon up to three 30-second attempts, and nothing
// in the server's data changes until the first one ends. So the row says what
// it is doing from the moment of the click, from what this page knows: the
// action, and how long it has been going. The daemon's own attempt count is
// not in the data, so none is shown.
const CONNECT_WORDS = {
	reconnect: { chip: "Connecting…", button: "Connecting", doing: "connecting" },
	restart: { chip: "Restarting…", button: "Restarting", doing: "restarting" },
	signin: { chip: "Signing in…", button: "Signing in", doing: "signing in" },
};
// Longer than the browser sign-in is waited for (five minutes).
const CONNECT_GIVE_UP_MS = 330_000;

/** Server id -> { kind, startedAt, signature, opId } for what is under way. */
const connecting = new Map();
let connectingTimer;
let nextOpId = 1;

function startConnecting(server, kind, mcpAction) {
	if (REFUSED.has("manageMcp")) {
		notice(`${REFUSED_REASON}.`);
		return;
	}
	const opId = `mcp-op-${nextOpId++}`;
	connecting.set(server.id, {
		kind,
		startedAt: Date.now(),
		signature: serverSignature(server),
		opId,
	});
	keepConnectingClock();
	act("manageMcp", { id: server.id, mcpAction, opId });
	renderPanel();
	// The button that was pressed is gone; Cancel is where focus belongs now.
	setTimeout(
		() =>
			[...document.querySelectorAll("[data-key]")]
				.find((element) => element.dataset.key === `cancel:${server.id}`)
				?.focus(),
		0,
	);
}

/** Forgets one server's local state. With an `opId`, only the run it names, so
 * a late answer to a cancelled run cannot end a newer one. */
function stopConnecting(id, opId) {
	const entry = connecting.get(id);
	if (!entry || (opId && entry.opId !== opId)) return false;
	connecting.delete(id);
	if (!connecting.size && connectingTimer) {
		clearInterval(connectingTimer);
		connectingTimer = undefined;
	}
	return true;
}

function keepConnectingClock() {
	if (connectingTimer || !connecting.size) return;
	connectingTimer = setInterval(() => {
		let expired = false;
		for (const [id, entry] of [...connecting]) {
			if (Date.now() - entry.startedAt > CONNECT_GIVE_UP_MS) {
				stopConnecting(id);
				expired = true;
			}
		}
		if (expired && state.tab === "connectors") renderPanel();
		for (const element of document.querySelectorAll("[data-elapsed]")) {
			const entry = connecting.get(element.dataset.elapsed);
			if (entry) element.textContent = elapsedText(entry.kind, entry.startedAt);
		}
	}, 1000);
}

/** The daemon said something new about a server: that, not the local
 * "Connecting…", is what the row shows from now on. */
function reconcileConnecting(data) {
	for (const [id, entry] of [...connecting]) {
		const server = data?.servers?.find((item) => item.id === id);
		if (!server || serverSignature(server) !== entry.signature)
			stopConnecting(id);
	}
}

function copyDiagnostics(text) {
	navigator.clipboard.writeText(text).then(
		() => notice("Diagnostics copied."),
		// A page that may not use the clipboard asks the host to.
		() => act("copyDiagnostics", { text }),
	);
}

/* ---------- status, in words ---------- */

function statusChip(status) {
	const tone = status.busy
		? "busy"
		: status.tone === "fail"
			? "fail"
			: status.tone === "attn"
				? "attn"
				: status.ok
					? "ok"
					: "";
	return h("span", {
		class: `lib-chip${tone ? ` is-${tone}` : ""}`,
		// Said aloud when a row starts or stops connecting.
		role: status.busy ? "status" : undefined,
		text: status.label ?? status.text,
	});
}

function statusLine(status, ...parts) {
	return h(
		"div",
		{ class: "lib-row-sub lib-conn-status" },
		statusChip(status),
		parts
			.flat()
			.filter(Boolean)
			.map((part) =>
				typeof part === "string" ? h("span", { text: part }) : part,
			),
	);
}

/** Servers that want something from the person: failing, or asking to sign in. */
function attentionItems(data) {
	const { entries, personal } = connectorServers(data);
	const items = [];
	for (const { entry, server, duplicate } of entries) {
		if (entry.kind === "skill" || !server) continue;
		const on = duplicate ? duplicate.enabled !== false : entry.enabled;
		if (!on) continue;
		const status = mcpStatus(server, entry.authType);
		if (status.tone)
			items.push({
				name: entry.name || entry.id,
				server,
				authType: entry.authType,
				status,
			});
	}
	// The business edition has no list of the person's own servers to point at.
	if (EDITION !== "business")
		for (const server of personal) {
			if (server.enabled === false) continue;
			const status = mcpStatus(server);
			if (status.tone) items.push({ name: server.id, server, status });
		}
	return items;
}

/** "N connectors need attention", with the first one's way out. */
function attentionBanner(data) {
	const items = attentionItems(data);
	if (!items.length) return null;
	const first = items.find((item) => item.status.tone === "fail") ?? items[0];
	const rest = items.length - 1;
	const working = connecting.get(first.server.id);
	let action;
	if (working)
		action = h("span", {
			class: "lib-attn-busy",
			text: CONNECT_WORDS[working.kind].chip,
		});
	else if (first.status.tone === "fail")
		action = button(
			"Retry",
			() => startConnecting(first.server, "reconnect", "Reconnect"),
			{
				kind: "t-ghost",
				key: "attention-action",
				attrs: { "aria-label": `Retry connecting to ${first.name}` },
			},
		);
	else if (first.authType === "token")
		action = button("Add token", () => openTokenField(first.server.id), {
			kind: "t-ghost",
			key: "attention-action",
			attrs: { "aria-label": `Add a token for ${first.name}` },
		});
	else
		action = button(
			"Sign in",
			() => startConnecting(first.server, "signin", "Sign in with browser"),
			{
				kind: "t-ghost",
				key: "attention-action",
				attrs: { "aria-label": `Sign in to ${first.name}` },
			},
		);
	return h(
		"div",
		{ class: "lib-attn-banner", "data-key": "connectors-attention" },
		icon("warning", { size: "sm" }),
		h(
			"span",
			{ class: "lib-attn-text" },
			h("strong", {
				text: `${plural(items.length, "connector")} ${items.length === 1 ? "needs" : "need"} attention.`,
			}),
			` ${first.name} ${attentionPhrase(first.status.label)}${rest ? `, and ${rest} more` : ""}.`,
		),
		action,
	);
}

/** A failing server's error: a sentence first, the server's own words behind
 * "Technical details". */
function errorBlock(server, authType) {
	const raw = server.health?.lastError;
	if (!raw) return null;
	// (The server's own reason is not the sentence: a server can echo what it
	// was sent.)
	const words =
		authType === "token" && tokenRejected(server)
			? {
					summary: "The server did not accept that token.",
					hint: "It may have expired or be for another environment; add a new one.",
				}
			: plainMcpError(raw, {
					neverSignedIn:
						authType !== "token" &&
						server.state === "auth-required" &&
						!server.health?.lastConnectedAt,
				});
	const key = `mcp:${server.id}:raw`;
	const open = state.open.has(key);
	const address = safeAddress(server.url);
	return h(
		"div",
		{ class: "lib-conn-error" },
		h("div", { class: "lib-row-sub is-fail", text: words.summary }),
		h("div", { class: "lib-row-sub lib-conn-hint", text: words.hint }),
		h(
			"button",
			{
				type: "button",
				class: "lib-disclosure",
				"aria-expanded": open ? "true" : "false",
				"aria-label": `Technical details for ${server.id}`,
				"data-key": key,
				onclick: () => {
					if (open) state.open.delete(key);
					else state.open.add(key);
					persist();
					renderPanel();
				},
			},
			icon(open ? "chevron-down" : "chevron-right", { size: "sm" }),
			h("span", { text: "Technical details" }),
		),
		open
			? h("pre", {
					class: "lib-conn-raw",
					text: address ? `${raw}\n${address}` : raw,
				})
			: null,
	);
}

/** The server behind a catalog entry. The catalog's own copy is `catalog-<id>`;
 * if the person already added the same service themselves, that copy is used
 * so there is one connection and one sign-in, not two. */
const CATALOG_PREFIX = "catalog-";

function urlKey(url) {
	try {
		const parsed = new URL(url);
		return `${parsed.origin}${parsed.pathname}`
			.replace(/\/+$/, "")
			.replace(/\/v\d+$/, "")
			.toLowerCase();
	} catch {
		return String(url ?? "").toLowerCase();
	}
}

function connectorServers(data) {
	const servers = data.servers ?? [];
	const own = (server) => !server.id.startsWith(CATALOG_PREFIX);
	const mine = servers.filter(own);
	const claimed = new Set();
	const entries = data.entries.map((entry) => {
		if (entry.kind === "skill") return { entry };
		const catalogCopy = servers.find(
			(server) => server.id === `${CATALOG_PREFIX}${entry.id}`,
		);
		const duplicate = entry.url
			? mine.find(
					(server) => server.url && urlKey(server.url) === urlKey(entry.url),
				)
			: undefined;
		if (duplicate) claimed.add(duplicate.id);
		return { entry, server: duplicate ?? catalogCopy, duplicate };
	});
	return {
		entries,
		personal: mine.filter((server) => !claimed.has(server.id)),
	};
}

/** Status, tools, sign-in and reconnect for a server, as one row's pieces. */
function mcpDetails(server, authType, browserSignIn = authType !== "token") {
	const real = mcpStatus(server, authType);
	const working = connecting.get(server.id);
	// The daemon's own "connecting" shows the same spinner, without a Cancel:
	// there is nothing local to stop.
	const words = working
		? CONNECT_WORDS[working.kind]
		: real.busy
			? CONNECT_WORDS.reconnect
			: undefined;
	// While a click is being carried out the row says so, whatever the last
	// data from the daemon said.
	const status = working
		? {
				dot: "running",
				text: words.chip,
				label: words.chip,
				busy: true,
			}
		: real;
	const openKey = `mcp:${server.id}`;
	const expanded = state.open.has(openKey);
	const manage = (mcpAction) => () =>
		act("manageMcp", { id: server.id, mcpAction });
	const reconnectNow = () => startConnecting(server, "reconnect", "Reconnect");
	const restartNow = () => startConnecting(server, "restart", "Restart");
	const signInNow = () =>
		startConnecting(server, "signin", "Sign in with browser");
	const diagnostics = () =>
		copyDiagnostics(diagnosticsText(server, authType, real));
	const idle = !words;
	const lastConnected = server.health?.lastConnectedAt
		? timeAgo(server.health.lastConnectedAt)
		: "";
	return {
		status,
		manage,
		/** The chip and what follows it, as one line under the description. */
		statusLine: (...parts) =>
			statusLine(
				status,
				working
					? h("span", {
							text: elapsedText(working.kind, working.startedAt),
							"data-elapsed": server.id,
						})
					: [
							status.detail,
							!status.ok && lastConnected
								? `Last connected ${lastConnected}`
								: null,
							...parts,
						],
			),
		/** Spinner and Cancel, while a click is being carried out. */
		working: words
			? [
					h(
						"button",
						{
							type: "button",
							class: "t-btn lib-busy-btn",
							disabled: true,
							"aria-busy": "true",
							"aria-label": `${words.button} ${server.id}`,
							"data-key": `busy:${server.id}`,
						},
						h("span", { class: "lib-spinner", "aria-hidden": "true" }),
						h("span", { text: words.button }),
					),
					working
						? h("button", {
								type: "button",
								class: "lib-conn-cancel",
								text: "Cancel",
								"aria-label": `Stop waiting for ${server.id} to ${
									working.kind === "signin" ? "sign in" : "connect"
								}`,
								"data-key": `cancel:${server.id}`,
								onclick: () => {
									stopConnecting(server.id);
									renderPanel();
								},
							})
						: null,
				]
			: null,
		/** Re-authenticate: a fresh browser sign-in, for a connector that has one. */
		reauth:
			idle &&
			browserSignIn &&
			authType !== "token" &&
			server.state !== "auth-required" &&
			server.state !== "disabled"
				? button("Re-authenticate", signInNow, {
						kind: "t-ghost",
						key: `reauth:${server.id}`,
						title: "Opens your browser to sign in again",
						attrs: {
							"aria-label": `Re-authenticate ${server.id} in your browser`,
						},
					})
				: null,
		/** The ⋯ menu. Only what the host can do for this server. */
		menu:
			server.state === "disabled"
				? null
				: menuButton(
						`More actions for ${server.id}`,
						[
							{ label: "Reconnect", icon: "plug", run: reconnectNow },
							browserSignIn && authType !== "token"
								? { label: "Re-authenticate", icon: "globe", run: signInNow }
								: null,
							{ label: "Restart server", icon: "refresh", run: restartNow },
							{ label: "Copy diagnostics", icon: "copy", run: diagnostics },
						],
						`overflow:${server.id}`,
					),
		copyDiagnostics: diagnostics,
		reconnectNow,
		restartNow,
		signInNow,
		sub: [
			idle ? errorBlock(server, authType) : null,
			server.tools.length
				? h(
						"button",
						{
							type: "button",
							class: "lib-disclosure",
							"aria-expanded": expanded ? "true" : "false",
							"data-key": `${openKey}:tools`,
							onclick: () => {
								if (expanded) state.open.delete(openKey);
								else state.open.add(openKey);
								persist();
								renderPanel();
							},
						},
						icon(expanded ? "chevron-down" : "chevron-right", { size: "sm" }),
						h("span", {
							text: expanded
								? "Hide tools"
								: `Show ${plural(server.tools.length, "tool")}`,
						}),
					)
				: null,
			expanded
				? h(
						"ul",
						{ class: "lib-tools" },
						server.tools.map((tool) => h("li", {}, h("code", { text: tool }))),
					)
				: null,
		].filter(Boolean),
		signIn:
			idle && server.state === "auth-required"
				? authType === "token"
					? tokenOpenFor === server.id
						? null
						: button(
								tokenRejected(server) ? "Replace token" : "Add token",
								() => openTokenField(server.id),
								{
									kind: "t-primary",
									key: `signin:${server.id}`,
								},
							)
					: button(
							real.label === "Session expired" ? "Sign in again" : "Sign in",
							signInNow,
							{
								kind: "t-primary",
								key: `signin:${server.id}`,
								attrs: {
									"aria-label": `Sign in to ${server.id} in your browser`,
								},
							},
						)
				: null,
		// A token connector that is not asking for one can still have its token
		// replaced (it expired, or was pasted wrong).
		changeToken:
			idle &&
			authType === "token" &&
			server.state !== "auth-required" &&
			tokenOpenFor !== server.id
				? button("Change token", () => openTokenField(server.id), {
						kind: "t-ghost",
						key: `change-token:${server.id}`,
					})
				: null,
		tokenField: tokenOpenFor === server.id ? tokenField(server) : null,
		reconnect:
			idle && server.state !== "auth-required" && real.tone === "fail"
				? button("Retry", reconnectNow, {
						kind: "t-primary",
						iconName: "refresh",
						key: `reconnect:${server.id}`,
						attrs: { "aria-label": `Retry connecting to ${server.id}` },
					})
				: null,
	};
}

function orgRow(item, data) {
	const { entry, server, duplicate } = item;
	const skill = entry.kind === "skill";
	const on = duplicate ? duplicate.enabled !== false : entry.enabled;
	const details = server && on ? mcpDetails(server, entry.authType) : undefined;
	const status = skill
		? { dot: on ? "running" : "", text: on ? "On" : "Off" }
		: !on
			? { dot: "", text: "Off" }
			: (details?.status ?? { dot: "waiting", text: "Connecting…" });
	return row({
		key: `connector:${entry.id}`,
		tone: status.tone,
		lead: dot(status.dot, status.text),
		title: entry.name || entry.id,
		sub: [
			entry.description || "No description",
			details
				? details.statusLine(duplicate ? "uses your own copy" : null)
				: [
						status.text,
						skill ? "Skill" : null,
						duplicate ? "uses your own copy" : null,
					]
						.filter(Boolean)
						.join(" · "),
			...(details?.sub ?? []),
		],
		extra: details?.tokenField,
		actions: [
			...(details?.working ?? []),
			details?.signIn ?? null,
			details?.changeToken ?? null,
			details?.reconnect ?? null,
			details?.reauth ?? null,
			details?.menu ?? null,
			toggle(
				on,
				`${on ? "Switch off" : "Switch on"} ${entry.name || entry.id}`,
				(next) =>
					duplicate
						? act("manageMcp", {
								id: duplicate.id,
								mcpAction: next ? "Enable" : "Disable",
							})
						: act("setConnector", { id: entry.id, enabled: next }),
				`connector:${entry.id}`,
				allowedHere(duplicate ? "manageMcp" : "setConnector"),
			),
		].filter(Boolean),
	});
}

function personalRow(server) {
	// Browser sign-in needs an address: a server that runs a local command has none.
	const details = mcpDetails(server, undefined, Boolean(server.url));
	const { status, manage } = details;
	const scope =
		server.provenance?.scope === "user"
			? "All repositories"
			: server.provenance?.scope === "workspace"
				? "This repository"
				: (server.provenance?.scope ?? "This repository");
	return row({
		key: `mcp:${server.id}`,
		tone: status.tone,
		lead: dot(status.dot, status.text),
		title: server.id,
		sub: [details.statusLine(), ...details.sub],
		meta: h(
			"div",
			{ class: "lib-source", title: server.provenance?.path ?? "" },
			h("span", { text: scope }),
			server.provenance?.path
				? h("code", { class: "lib-path", text: server.provenance.path })
				: null,
		),
		extra: details.tokenField,
		actions: [
			...(details.working ?? []),
			details.signIn,
			details.reconnect,
			details.reauth,
			toggle(
				server.enabled !== false,
				`${server.enabled === false ? "Enable" : "Disable"} ${server.id}`,
				(next) => manage(next ? "Enable" : "Disable")(),
				`toggle:${server.id}`,
			),
			menuButton(
				`More actions for ${server.id}`,
				[
					{
						label: "Inspect tools",
						icon: "search",
						run: manage("Inspect tools"),
					},
					{ label: "Edit server…", icon: "edit", run: manage("Edit server") },
					{
						label: "Open MCP JSON",
						icon: "file",
						run: manage("Open MCP JSON"),
					},
					{
						label: "Sign in with browser",
						icon: "globe",
						run: details.signInNow,
					},
					{
						label: "Set bearer token…",
						icon: "lock",
						run: () => openTokenField(server.id),
					},
					{ label: "Restart", icon: "refresh", run: details.restartNow },
					{ label: "Reconnect", icon: "plug", run: details.reconnectNow },
					{
						label: "Copy diagnostics",
						icon: "copy",
						run: details.copyDiagnostics,
					},
					{ label: "All actions…", icon: "gear", run: manage() },
					{
						label: "Remove server…",
						icon: "trash",
						danger: true,
						run: manage("Remove server"),
					},
				],
				`more:${server.id}`,
			),
		].filter(Boolean),
	});
}

function renderConnectors(data) {
	const business = EDITION === "business";
	const { entries, personal } = connectorServers(data);
	const shownEntries = entries.filter(({ entry }) =>
		matches(entry.name, entry.description, entry.id),
	);
	const shownPersonal = personal.filter((server) =>
		matches(server.id, server.provenance?.path, server.tools),
	);
	const parts = [];
	if (data.error) parts.push(errorBox(data.error));
	parts.push(attentionBanner(data));
	if (!data.daemonRunning && !business)
		parts.push(
			errorBox(
				"The agent daemon isn't running, so connections can't load. Start a chat or run Restart Agent Daemon, then refresh.",
			),
		);
	let orgBody;
	// No team server: the business view has nothing else on this page, so say
	// why it is empty instead of showing a blank one.
	if (!SERVER)
		orgBody = business
			? empty(
					"Connectors your team sets up appear here. This app isn't connected to a team server, so there are none yet.",
				)
			: null;
	else if (!data.signedIn)
		orgBody = empty(
			"Sign in to see the connectors your team has set up.",
			button("Sign in", () => act("signIn"), {
				kind: "t-primary",
				...allowedHere("signIn"),
			}),
		);
	else if (!data.entries.length)
		orgBody = empty("Your team hasn't added any connectors yet.");
	else if (!shownEntries.length) orgBody = noMatches();
	else
		orgBody = h(
			"div",
			{ class: "lib-list" },
			shownEntries.map((item) => orgRow(item, data)),
		);
	if (orgBody)
		parts.push(
			business
				? orgBody
				: section("From your organisation", data.entries.length, [], orgBody),
		);
	if (!business)
		parts.push(
			section(
				"Yours",
				personal.length,
				[],
				!personal.length
					? empty(
							"Servers you add yourself, for all repositories or just this one, appear here.",
							button("Add server", () => act("addMcp"), {
								kind: "t-primary",
								iconName: "plus",
								...allowedHere("addMcp"),
							}),
						)
					: !shownPersonal.length
						? noMatches()
						: h(
								"div",
								{ class: "lib-list" },
								[...shownPersonal]
									.sort(
										(a, b) =>
											Number(b.state === "auth-required") -
											Number(a.state === "auth-required"),
									)
									.map((server) => personalRow(server)),
							),
			),
		);
	return parts;
}

/* ---------- Canvases & artifacts ---------- */

function flattenCanvases(nodes, folder = "") {
	const out = [];
	for (const node of nodes) {
		if (node.kind === "canvas") out.push({ ...node, folder });
		else if (node.kind === "folder")
			out.push(...flattenCanvases(node.children, node.relativePath));
	}
	return out;
}

const WORKTREE =
	/(?:^|[\\/])(?:\.claude|\.hitchquill|\.cursor)?[\\/]?worktrees[\\/]([^\\/]+)[\\/](.*)$/;

/** One row per canvas name. Agent checkouts, review folders and worktrees
 * each carry their own copy of the same file, in folders named anything, so
 * copies are found by name: the shortest path (the checkout's own
 * `canvases/…`) stays in the list and the rest fold underneath it. */
function split(canvases) {
	const groups = new Map();
	for (const canvas of canvases) {
		const group = groups.get(canvas.label) ?? [];
		group.push(canvas);
		groups.set(canvas.label, group);
	}
	const own = [];
	const copies = [];
	for (const group of groups.values()) {
		const ranked = [...group].sort(
			(a, b) =>
				Number(WORKTREE.test(a.path)) - Number(WORKTREE.test(b.path)) ||
				a.path.length - b.path.length ||
				a.path.localeCompare(b.path),
		);
		own.push(ranked[0]);
		// Copies an agent made in its own checkout mean nothing to a business
		// user, who has no checkouts: they see one row per canvas.
		if (EDITION !== "business") copies.push(...ranked.slice(1));
	}
	return { own, copies };
}

function canvasRow(repo, canvas) {
	const worktree = WORKTREE.exec(canvas.path);

	const published = canvasData.byPath.get(canvas.path);
	const html = /\.html?$/i.test(canvas.path);
	return row({
		key: `canvas:${repo.repoRoot}:${canvas.path}`,
		lead: icon("canvas", { size: "sm" }),
		title: canvas.label,
		titleAction: () =>
			act("openCanvas", {
				path: canvas.path,
				repoRoot: canvas.repoRoot,
			}),
		sub: h("code", {
			class: "lib-path",
			text: worktree
				? EDITION === "business"
					? worktree[2]
					: `${worktree[1]} · ${worktree[2]}`
				: canvas.path,
			title: canvas.path,
		}),
		meta: published
			? h("span", {
					class: "t-tag",
					text: `Published · v${published.version}`,
				})
			: h("span", {
					class: "lib-faint",
					text: html ? "HTML" : "TSX",
				}),
		actions: [
			button(
				"Open",
				() =>
					act("openCanvas", {
						path: canvas.path,
						repoRoot: canvas.repoRoot,
					}),
				{
					kind: "t-ghost",
					key: `openc:${canvas.path}`,
					...allowedHere("openCanvas"),
				},
			),
			menuButton(
				`More actions for ${canvas.label}`,
				[
					{
						label: "Open source file",
						icon: "file",
						...allowedHere("openCanvasSource"),
						run: () =>
							act("openCanvasSource", {
								path: canvas.path,
								repoRoot: canvas.repoRoot,
							}),
					},
					canvasData.publishSupported
						? {
								label: published ? "Publish update…" : "Publish…",
								icon: "upload",
								run: () =>
									act("publishCanvas", {
										path: canvas.path,
										repoRoot: canvas.repoRoot,
									}),
							}
						: null,
					published
						? {
								label: "Copy link",
								icon: "link",
								run: () => act("copyArtifact", { url: published.url }),
							}
						: null,
					{
						label: "Move to Trash…",
						icon: "trash",
						danger: true,
						...allowedHere("trashCanvas"),
						run: () =>
							act("trashCanvas", {
								path: canvas.path,
								repoRoot: canvas.repoRoot,
							}),
					},
				],
				`morec:${canvas.path}`,
			),
		],
	});
}

const MADE_KINDS = {
	presentation: "Presentation",
	document: "Document",
	spreadsheet: "Spreadsheet",
	pdf: "PDF",
	page: "Page",
	image: "Image",
};

/** A file a chat made: open it in its own app, publish it, or copy its link. */
function madeRow(item, publishSupported) {
	return row({
		key: `made:${item.path}`,
		lead: icon("file", { size: "sm" }),
		title: item.title,
		titleAction: () => act("openMade", { path: item.path }),
		sub: h("code", { class: "lib-path", text: item.path, title: item.path }),
		meta: item.shared
			? h("span", { class: "t-tag", text: "Published" })
			: h("span", {
					class: "lib-faint",
					text: `${MADE_KINDS[item.kind] ?? "File"} · ${item.action === "created" ? "created" : "updated"} ${timeAgo(new Date(item.at).toISOString())}`,
				}),
		actions: [
			button("Open", () => act("openMade", { path: item.path }), {
				kind: "t-ghost",
				key: `openm:${item.path}`,
				...allowedHere("openMade"),
			}),
			item.shared
				? button("Copy link", () => act("copyMade", { path: item.path }), {
						kind: "t-ghost",
						key: `copym:${item.path}`,
					})
				: publishSupported
					? button("Publish…", () => act("publishMade", { path: item.path }), {
							kind: "t-ghost",
							key: `pubm:${item.path}`,
						})
					: null,
			menuButton(
				`More actions for ${item.title}`,
				[
					{
						label: "Show in folder",
						icon: "folder",
						...allowedHere("revealMade"),
						run: () => act("revealMade", { path: item.path }),
					},
					{
						label: "Move to Trash…",
						icon: "trash",
						danger: true,
						...allowedHere("trashMade"),
						run: () => act("trashMade", { path: item.path }),
					},
				],
				`morem:${item.path}`,
			),
		].filter(Boolean),
	});
}

let canvasData = { byPath: new Map(), publishSupported: false };

function renderCanvases(data) {
	const artifacts = data.artifacts.filter((item) =>
		matches(item.title, item.path, item.url),
	);
	const byPath = new Map(
		data.artifacts.filter((item) => item.path).map((item) => [item.path, item]),
	);
	const repos = data.repos
		.map((repo) => ({
			...repo,
			canvases: flattenCanvases(repo.children).filter((canvas) =>
				matches(canvas.label, canvas.path, repo.label),
			),
		}))
		.filter((repo) => repo.canvases.length)
		.map((repo) => ({ ...repo, ...split(repo.canvases) }));
	canvasData = { byPath, publishSupported: data.publishSupported };
	const parts = [];
	let artifactBody;
	const signedOut = data.auth && !data.auth.signedIn;
	const serverHost = (() => {
		try {
			return new URL(data.serverUrl).host;
		} catch {
			return data.serverUrl;
		}
	})();
	if (signedOut)
		artifactBody = h(
			"div",
			{ class: "lib-empty" },
			h("p", {
				text: `Sign in to HitchQuill Artifacts (${serverHost}) to see what you've published and to publish canvases. Your browser opens to finish signing in.`,
			}),
			h(
				"div",
				{ class: "lib-empty-actions" },
				button("Sign in", () => act("signInArtifacts"), {
					kind: "t-primary",
					key: "artifacts-signin",
					...allowedHere("signInArtifacts"),
				}),
			),
		);
	else if (!data.artifactsSupported)
		artifactBody = h(
			"div",
			{ class: "lib-note" },
			icon("info", { size: "sm" }),
			h("span", {
				text: "Publishing needs a newer agent daemon. Update HitchQuill and restart the daemon; your canvases below still open locally.",
			}),
		);
	else if (data.artifactsError && !data.artifacts.length)
		artifactBody = errorBox(data.artifactsError, () =>
			post({ type: "refresh", section: "canvases" }),
		);
	else if (!artifacts.length)
		artifactBody =
			query() && data.artifacts.length
				? noMatches()
				: empty(
						"Nothing published yet. Open an HTML canvas and choose Publish to get a link you can share.",
					);
	else
		artifactBody = h(
			"div",
			{ class: "lib-list" },
			artifacts.map((artifact) =>
				row({
					key: `art:${artifact.id}`,
					lead: icon(artifact.visibility === "org" ? "globe" : "lock", {
						size: "sm",
						label: artifact.visibility === "org" ? "Organization" : "Private",
					}),
					title: artifact.title,
					titleAction: () => act("openArtifact", { url: artifact.url }),
					titleHint: [
						artifact.owner ? `Published by ${artifact.owner}` : null,
						artifact.firstPublishedAt
							? `first published ${timeAgo(artifact.firstPublishedAt)}`
							: null,
					]
						.filter(Boolean)
						.join(" · "),
					sub: [
						h(
							"div",
							{ class: "lib-row-sub lib-ver-line" },
							h("span", {
								text: `${artifact.visibility === "org" ? "Organization" : "Private"} · `,
							}),
							// The live version is a dropdown: pick which version the link shows.
							h(
								"button",
								{
									type: "button",
									class: "lib-ver-btn",
									"aria-haspopup": "menu",
									"data-key": `ver:${artifact.id}`,
									title: "Choose which version the link shows",
									onclick: () =>
										act("chooseArtifactVersion", { id: artifact.id }),
								},
								h("span", {
									text: `v${integer.format(artifact.version)}${
										artifact.latestVersion &&
										artifact.latestVersion !== artifact.version
											? ` of ${integer.format(artifact.latestVersion)}`
											: ""
									}`,
								}),
								icon("chevron-down", { size: "sm" }),
							),
							h("span", {
								class: "lib-ver-rest",
								text: [
									"",
									`updated ${timeAgo(artifact.updatedAt)}`,
									artifact.editedAt
										? `file edited ${timeAgo(artifact.editedAt)}`
										: null,
								]
									.filter((part) => part !== null)
									.join(" · "),
							}),
						),
						artifact.editedSincePublishing
							? h("span", {
									class: "t-tag lib-tag-fit",
									text: "Edited since publishing",
									title:
										"The file on your computer changed after this version was published.",
								})
							: null,
						h("code", {
							class: "lib-path",
							text: artifact.url,
							title: artifact.url,
						}),
					],
					meta: artifact.path
						? h("code", {
								class: "lib-path",
								text: artifact.path,
								title: artifact.path,
							})
						: h("span", { class: "lib-faint", text: "Published elsewhere" }),
					actions: [
						// Shown while any update of it publishes (from the ⋯ menu too).
						(artifact.editedSincePublishing && data.publishSupported) ||
						state.updating.has(artifact.id)
							? button(
									state.updating.has(artifact.id)
										? "Publishing…"
										: "Publish update",
									() => act("updateArtifact", { id: artifact.id }),
									{
										kind: "t-primary",
										key: `upd:${artifact.id}`,
										disabled: state.updating.has(artifact.id),
										attrs: state.updating.has(artifact.id)
											? { "aria-busy": "true" }
											: undefined,
									},
								)
							: null,
						button("Open", () => act("openArtifact", { url: artifact.url }), {
							kind: "t-ghost",
							iconName: "external",
							key: `open:${artifact.id}`,
						}),
						button(
							"Copy link",
							() => act("copyArtifact", { url: artifact.url }),
							{ kind: "t-ghost", iconName: "link", key: `copy:${artifact.id}` },
						),
						menuButton(
							`More actions for ${artifact.title}`,
							[
								artifact.path && data.publishSupported
									? {
											label: "Publish update…",
											icon: "upload",
											run: () => act("updateArtifact", { id: artifact.id }),
										}
									: null,
								// The host sets editedAt only when the source file is on this computer.
								artifact.path && artifact.editedAt
									? {
											label: "Show in folder",
											icon: "folder",
											...allowedHere("revealArtifact"),
											run: () => act("revealArtifact", { id: artifact.id }),
										}
									: null,
								{
									label:
										artifact.visibility === "org"
											? "Make private"
											: "Make public…",
									icon: artifact.visibility === "org" ? "lock" : "globe",
									run: () =>
										act("setArtifactVisibility", {
											id: artifact.id,
											visibility:
												artifact.visibility === "org" ? "private" : "org",
										}),
								},
								{
									label: "Choose live version…",
									icon: "clock",
									run: () => act("chooseArtifactVersion", { id: artifact.id }),
								},
								{
									label: "Take down page…",
									icon: "trash",
									danger: true,
									run: () => act("deleteArtifact", { id: artifact.id }),
								},
								// Only when the file is on this computer (the host sets editedAt then).
								artifact.path && artifact.editedAt
									? {
											label: "Move file to Trash…",
											icon: "trash",
											danger: true,
											...allowedHere("trashArtifactFile"),
											run: () => act("trashArtifactFile", { id: artifact.id }),
										}
									: null,
							],
							`more:${artifact.id}`,
						),
					],
				}),
			),
		);
	// No server: nothing is published, so there is no Published section.
	if (SERVER)
		parts.push(
			section(
				"Published",
				data.artifactsSupported && !signedOut
					? data.artifacts.length
					: undefined,
				[
					// Signing out lives at the bottom of the Library list.
					// The address is fixed; this only opens the website.
					button("Open HitchQuill website", () => act("openWebsite"), {
						kind: "t-ghost",
						iconName: "link",
						key: "website",
						title: `Opens ${serverHost} in your browser`,
					}),
				].filter(Boolean),
				data.artifactsError && data.artifacts.length
					? errorBox(data.artifactsError)
					: null,
				artifactBody,
			),
		);
	const made = (data.madeInChats ?? []).filter((item) =>
		matches(item.title, item.path, item.kind),
	);
	if (made.length)
		parts.push(
			section(
				"Made in chats",
				made.length,
				[],
				h(
					"div",
					{ class: "lib-list" },
					made.map((item) => madeRow(item, data.publishSupported)),
				),
			),
		);
	parts.push(
		section(
			"Workspace canvases",
			repos.reduce((sum, repo) => sum + repo.canvases.length, 0),
			[],
			repos.length
				? repos.map((repo) =>
						h(
							"div",
							{ class: "lib-group" },
							h(
								"h3",
								{ class: "lib-group-title", title: repo.repoRoot },
								icon("folder", { size: "sm" }),
								h("span", { text: repo.label }),
								h("code", { class: "lib-path", text: repo.repoRoot }),
							),
							h(
								"div",
								{ class: "lib-list" },
								repo.own.map((canvas) => canvasRow(repo, canvas)),
							),
							repo.copies.length
								? h(
										"details",
										{ class: "lib-copies" },
										h("summary", {
											text: `${repo.copies.length} more ${
												repo.copies.length === 1 ? "copy" : "copies"
											} in other folders`,
										}),
										h(
											"div",
											{ class: "lib-list" },
											repo.copies.map((canvas) => canvasRow(repo, canvas)),
										),
									)
								: null,
						),
					)
				: query() && data.repos.length
					? noMatches()
					: empty(
							"No canvases in your repositories yet. Ask an agent to make one, or save a file as name.canvas.html or name.canvas.tsx.",
						),
		),
	);
	return parts;
}

/* ---------- Usage ---------- */

const RANGES = [
	["24h", "Past 24h"],
	["7d", "7 days"],
	["30d", "30 days"],
	["month", "This month"],
	["90d", "90 days"],
];
const RANGE_WORDS = {
	"24h": "Past 24 hours",
	"7d": "Past 7 days",
	"30d": "Past 30 days",
	month: "This month",
	"90d": "Past 90 days",
};
const COST_TYPES = [
	["input", "Input", "uncached"],
	["cacheRead", "Cache read", "cacheRead"],
	["cacheWrite", "Cache write", "cacheWrite"],
	["output", "Output", "output"],
	["other", "Other", undefined],
];
const KILLER_KINDS = [
	["prompts", "Prompts"],
	["turns", "Turns"],
	["calls", "Calls"],
];
const SVG_NS = "http://www.w3.org/2000/svg";
const shortDay = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
});
const hourOnly = new Intl.DateTimeFormat(undefined, {
	hour: "numeric",
	minute: "2-digit",
});
const dayAndHour = new Intl.DateTimeFormat(undefined, {
	weekday: "short",
	hour: "numeric",
	minute: "2-digit",
});
const whenFormat = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
});
const percentFormat = new Intl.NumberFormat(undefined, {
	style: "percent",
	maximumFractionDigits: 1,
});
const wholePercent = new Intl.NumberFormat(undefined, {
	style: "percent",
	maximumFractionDigits: 0,
});
const compactMoney = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	notation: "compact",
	maximumFractionDigits: 1,
});

function svg(tag, attrs = {}, ...children) {
	const element = document.createElementNS(SVG_NS, tag);
	for (const [key, value] of Object.entries(attrs))
		if (value !== undefined && value !== null && value !== false)
			element.setAttribute(key, String(value));
	for (const child of children.flat()) if (child) element.append(child);
	return element;
}

function tickMoney(value) {
	if (value === 0) return "$0";
	if (value >= 1000) return compactMoney.format(value);
	return value < 1 ? smallMoney.format(value) : money.format(value);
}

function periodDate(key) {
	return key.length === 10 ? new Date(`${key}T12:00:00`) : new Date(key);
}

function periodLabel(key, resolution) {
	return resolution === "hour"
		? hourOnly.format(periodDate(key))
		: shortDay.format(periodDate(key));
}

function periodLongLabel(key, resolution) {
	return resolution === "hour"
		? dayAndHour.format(periodDate(key))
		: dayLabel.format(periodDate(key));
}

function seriesSlot(entry, seriesModels) {
	const slot = seriesModels.indexOf(entry.key);
	return slot >= 0 ? `${slot + 1}` : "other";
}

function seriesName(entry) {
	return entry.key === "__other" ? "Other models" : modelName(entry.model);
}

function seriesSwatch(slot, label) {
	return h("span", {
		class: "lib-u-swatch",
		"data-series": slot,
		role: label ? "img" : undefined,
		"aria-label": label,
		"aria-hidden": label ? undefined : "true",
	});
}

function formatPercent(value) {
	return value === null || value === undefined || !Number.isFinite(value)
		? "—"
		: percentFormat.format(value);
}

function approx(verified) {
	return verified ? "" : "~";
}

/** A row of mutually exclusive buttons (Cost | Tokens, 24h | 7d …). */
function segmented(label, options, value, onChange, key) {
	const buttons = options.map(([id, text]) =>
		h("button", {
			type: "button",
			role: "radio",
			class: "lib-seg-btn",
			"aria-checked": id === value ? "true" : "false",
			tabindex: id === value ? "0" : "-1",
			"data-key": `${key}:${id}`,
			text,
			onclick: () => onChange(id),
			onkeydown: (event) => {
				const step = {
					ArrowRight: 1,
					ArrowDown: 1,
					ArrowLeft: -1,
					ArrowUp: -1,
				}[event.key];
				if (!step) return;
				event.preventDefault();
				const index = options.findIndex(([option]) => option === id);
				onChange(options[(index + step + options.length) % options.length][0]);
			},
		}),
	);
	return h(
		"div",
		{ class: "lib-seg", role: "radiogroup", "aria-label": label },
		buttons,
	);
}

function setUsageView(field, value) {
	state[field] = value;
	persist();
	renderPanel();
}

/** One horizontal 100% bar with a legend that carries every value as text. */
function shareBar(label, segments, format, { key, compactLegend } = {}) {
	const visible = segments.filter((segment) => segment.value > 0);
	const total = visible.reduce((sum, segment) => sum + segment.value, 0);
	if (!(total > 0)) return null;
	const describe = (segment) =>
		`${segment.label} ${format(segment.value)} (${wholePercent.format(segment.value / total)})`;
	return h(
		"div",
		{ class: "lib-u-share", "data-key": key },
		h(
			"div",
			{
				class: "lib-u-share-bar",
				role: "img",
				"aria-label": `${label}: ${visible.map(describe).join(", ")}`,
			},
			visible.map((segment) =>
				h("span", {
					class: "lib-u-share-seg",
					"data-type": segment.type,
					title: describe(segment),
					style: { "flex-grow": segment.value },
				}),
			),
		),
		compactLegend
			? null
			: h(
					"ul",
					{ class: "lib-u-legend" },
					visible.map((segment) =>
						h(
							"li",
							{},
							h("span", {
								class: "lib-u-type-key",
								"data-type": segment.type,
								"aria-hidden": "true",
							}),
							h("span", { class: "lib-u-legend-label", text: segment.label }),
							h("span", {
								class: "lib-u-legend-value",
								text: format(segment.value),
							}),
							h("span", {
								class: "lib-u-legend-share",
								text: wholePercent.format(segment.value / total),
							}),
						),
					),
				),
	);
}

function costSegments(split) {
	return COST_TYPES.map(([type, label]) => ({
		type,
		label,
		value: split?.[type] ?? 0,
	}));
}

function tokenSegments(tokens) {
	return COST_TYPES.filter(([, , field]) => field).map(
		([type, label, field]) => ({
			type,
			label,
			value: tokens?.[field] ?? 0,
		}),
	);
}

/* --- daily chart --- */

function usageChart(summary, metric, seriesModels) {
	const { periods, series, resolution } = summary;
	const format = metric === "tokens" ? formatTokens : formatUsd;
	const tickFormat = metric === "tokens" ? formatTokens : tickMoney;
	const { scale, paths } = buildChart(periods, series.length, metric);
	const title = `${resolution === "hour" ? "Hourly" : "Daily"} ${metric === "tokens" ? "processed tokens" : "cost"}`;
	const summaryId = `usage-chart-summary-${summary.range}`;
	const text = chartSummary({
		periods,
		series,
		metric,
		format,
		formatPeriod: (key) => periodLongLabel(key, resolution),
		seriesName,
		resolution,
	});
	const slots = series.map((entry) => seriesSlot(entry, seriesModels));
	// Smallest series drawn last so it is never buried under a larger wash.
	const order = paths
		.map((path) => path.slot)
		.sort((a, b) => paths[b].total - paths[a].total);
	const crosshair = svg("line", {
		class: "lib-u-crosshair",
		x1: 0,
		x2: 0,
		y1: PLOT_TOP,
		y2: VIEW_HEIGHT,
		"vector-effect": "non-scaling-stroke",
		visibility: "hidden",
	});
	const chart = svg(
		"svg",
		{
			class: "lib-u-svg",
			viewBox: `0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`,
			preserveAspectRatio: "none",
			"aria-hidden": "true",
			focusable: "false",
		},
		scale.ticks.map((tick) =>
			svg("line", {
				class: tick === 0 ? "lib-u-baseline" : "lib-u-grid",
				x1: 0,
				x2: VIEW_WIDTH,
				y1: valueToY(tick, scale.max),
				y2: valueToY(tick, scale.max),
				"vector-effect": "non-scaling-stroke",
			}),
		),
		order.map((slot) =>
			svg("path", {
				class: "lib-u-area",
				"data-series": slots[slot],
				d: paths[slot].area,
			}),
		),
		order.map((slot) =>
			svg("path", {
				class: "lib-u-line",
				"data-series": slots[slot],
				d: paths[slot].line,
				"vector-effect": "non-scaling-stroke",
			}),
		),
		crosshair,
	);
	const dots = series.map((_, slot) =>
		h("span", { class: "lib-u-dot", "data-series": slots[slot], hidden: true }),
	);
	const tooltip = h("div", { class: "lib-u-tooltip", hidden: true });
	const plot = h(
		"div",
		{
			class: "lib-u-plot",
			tabindex: "0",
			role: "img",
			"aria-label": `${title} chart. Use the left and right arrow keys to read each ${resolution}.`,
			"aria-describedby": summaryId,
			"data-key": `usage-plot:${summary.range}`,
		},
		chart,
		dots,
		tooltip,
	);
	let hovered = -1;
	const show = (index, pointer) => {
		hovered = index;
		if (index < 0 || !periods[index]) {
			crosshair.setAttribute("visibility", "hidden");
			for (const dot of dots) dot.hidden = true;
			tooltip.hidden = true;
			return;
		}
		const period = periods[index];
		const x = periodX(index, periods.length);
		crosshair.setAttribute("x1", x);
		crosshair.setAttribute("x2", x);
		crosshair.setAttribute("visibility", "visible");
		const left = (x / VIEW_WIDTH) * 100;
		dots.forEach((dot, slot) => {
			const value = period[metric]?.[slot] ?? 0;
			dot.hidden = !(value > 0);
			dot.style.setProperty("left", `${left}%`);
			dot.style.setProperty(
				"top",
				`${(valueToY(value, scale.max) / VIEW_HEIGHT) * 100}%`,
			);
		});
		const total = (period[metric] ?? []).reduce((sum, value) => sum + value, 0);
		tooltip.replaceChildren(
			h("div", {
				class: "lib-u-tooltip-title",
				text: periodLongLabel(period.key, resolution),
			}),
			...series
				.map((entry, slot) => ({ entry, slot }))
				.sort(
					(a, b) =>
						(period[metric]?.[b.slot] ?? 0) - (period[metric]?.[a.slot] ?? 0),
				)
				.map(({ entry, slot }) =>
					h(
						"div",
						{ class: "lib-u-tooltip-row" },
						seriesSwatch(slots[slot]),
						h("span", { text: seriesName(entry) }),
						h("span", {
							class: "lib-u-num",
							text: format(period[metric]?.[slot] ?? 0),
						}),
					),
				),
			...(series.length > 1
				? [
						h(
							"div",
							{ class: "lib-u-tooltip-row is-total" },
							h("span", { text: "Total" }),
							h("span", { class: "lib-u-num", text: format(total) }),
						),
					]
				: []),
		);
		tooltip.hidden = false;
		const width = plot.clientWidth;
		const anchor = pointer ?? (left / 100) * width;
		const tipWidth = tooltip.offsetWidth;
		const place =
			anchor + 12 + tipWidth <= width ? anchor + 12 : anchor - 12 - tipWidth;
		tooltip.style.setProperty(
			"left",
			`${Math.max(0, Math.min(place, width - tipWidth))}px`,
		);
	};
	plot.addEventListener("pointermove", (event) => {
		const bounds = plot.getBoundingClientRect();
		if (!bounds.width) return;
		show(
			periodAt((event.clientX - bounds.left) / bounds.width, periods.length),
			event.clientX - bounds.left,
		);
	});
	plot.addEventListener("pointerleave", () => show(-1));
	plot.addEventListener("blur", () => show(-1));
	plot.addEventListener("keydown", (event) => {
		const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
		if (step) {
			event.preventDefault();
			show(
				Math.max(
					0,
					Math.min(
						periods.length - 1,
						hovered < 0 ? (step > 0 ? 0 : periods.length - 1) : hovered + step,
					),
				),
			);
		} else if (event.key === "Home" || event.key === "End") {
			event.preventDefault();
			show(event.key === "Home" ? 0 : periods.length - 1);
		} else if (event.key === "Escape") show(-1);
	});
	const yAxis = h(
		"div",
		{ class: "lib-u-yaxis", "aria-hidden": "true" },
		scale.ticks.map((tick) =>
			h("span", {
				text: tickFormat(tick),
				style: { top: `${(valueToY(tick, scale.max) / VIEW_HEIGHT) * 100}%` },
			}),
		),
	);
	const xAxis = h(
		"div",
		{ class: "lib-u-xaxis", "aria-hidden": "true" },
		axisTicks(periods.length, resolution === "hour" ? 7 : 6).map(
			(index, position, ticks) =>
				h("span", {
					text: periodLabel(periods[index].key, resolution),
					// Narrow charts drop rank-2 labels, then rank-1, so dates never
					// overlap; the first and last always stay.
					"data-rank":
						position === 0 || position === ticks.length - 1
							? "0"
							: position === Math.floor(ticks.length / 2)
								? "1"
								: "2",
					"data-edge":
						index === 0
							? "start"
							: index === periods.length - 1
								? "end"
								: undefined,
					style: {
						left: `${(periodX(index, periods.length) / VIEW_WIDTH) * 100}%`,
					},
				}),
		),
	);
	const table = h(
		"details",
		{ class: "lib-u-table-toggle" },
		h("summary", { text: "Show as table", "data-key": "usage-chart-table" }),
		h(
			"div",
			{ class: "lib-u-table-scroll" },
			h(
				"table",
				{ class: "lib-table" },
				h(
					"thead",
					{},
					h(
						"tr",
						{},
						h("th", {
							scope: "col",
							text: resolution === "hour" ? "Hour" : "Day",
						}),
						series.map((entry) =>
							h("th", { scope: "col", text: seriesName(entry) }),
						),
						series.length > 1 ? h("th", { scope: "col", text: "Total" }) : null,
					),
				),
				h(
					"tbody",
					{},
					[...periods].reverse().map((period) =>
						h(
							"tr",
							{},
							h("th", {
								scope: "row",
								text: periodLongLabel(period.key, resolution),
							}),
							series.map((_, slot) =>
								h("td", { text: format(period[metric]?.[slot] ?? 0) }),
							),
							series.length > 1
								? h("td", {
										text: format(
											(period[metric] ?? []).reduce(
												(sum, value) => sum + value,
												0,
											),
										),
									})
								: null,
						),
					),
				),
			),
		),
	);
	return h(
		"div",
		{ class: "lib-card lib-u-chart" },
		h(
			"div",
			{ class: "lib-u-card-head" },
			h("h3", { class: "lib-u-card-title", text: title }),
			series.length > 1
				? h(
						"ul",
						{ class: "lib-u-legend is-series", "aria-label": "Series" },
						series.map((entry, slot) =>
							h(
								"li",
								{},
								seriesSwatch(slots[slot]),
								h("span", {
									class: "lib-u-legend-label",
									text: seriesName(entry),
								}),
							),
						),
					)
				: null,
		),
		h(
			"div",
			{ class: "lib-u-plot-row" },
			yAxis,
			h("div", { class: "lib-u-plot-col" }, plot, xAxis),
		),
		h("p", { id: summaryId, class: "t-visually-hidden", text }),
		table,
	);
}

/* --- cost killers --- */

function businessKillerRow(item, index) {
	const heading = item.prompt || `${item.title} (message not recorded)`;
	const facts = [
		item.title !== heading ? item.title : null,
		whenFormat.format(new Date(item.startedAt)),
		item.kind === "call" ? null : plural(item.calls, "step"),
	].filter(Boolean);
	const times = item.versusTypical
		? item.versusTypical >= 10
			? Math.round(item.versusTypical)
			: item.versusTypical.toFixed(1)
		: null;
	const advice = item.friendlyAdvice?.length
		? h(
				"div",
				{ class: "lib-u-advice" },
				h("div", { class: "lib-u-advice-title", text: "How to spend less" }),
				h(
					"ul",
					{},
					item.friendlyAdvice.map((line) => h("li", { text: line })),
				),
			)
		: null;
	return h(
		"li",
		{ class: "lib-u-killer" },
		h("span", { class: "lib-u-rank", text: integer.format(index + 1) }),
		h(
			"div",
			{ class: "lib-u-killer-main" },
			h("div", { class: "lib-u-killer-title", text: heading, title: heading }),
			h("div", { class: "lib-u-killer-meta", text: facts.join(" · ") }),
			advice,
		),
		h(
			"div",
			{ class: "lib-u-killer-side" },
			h("div", {
				class: "lib-u-killer-cost",
				text: `${approx(item.verified)}${formatUsd(item.costUsd)}`,
			}),
			times
				? h("div", {
						class: "lib-u-typical",
						text: `About ${times}× a typical request`,
					})
				: null,
			h(
				"div",
				{ class: "lib-u-killer-actions" },
				button(
					"Open chat",
					() => act("openSession", { sessionId: item.sessionId }),
					{ kind: "t-ghost", key: `${item.id}:chat` },
				),
			),
		),
	);
}

function killerRow(item, index, preview) {
	if (EDITION === "business") return businessKillerRow(item, index);
	const values = [
		["Input", item.split.input],
		["Cache read", item.split.cacheRead],
		["Cache write", item.split.cacheWrite],
		["Output", item.split.output],
		["Other", item.split.other],
	].filter(([, value]) => value > 0);
	const heading = item.prompt || `${item.title} (prompt not recorded)`;
	const facts = [
		item.title !== heading ? item.title : null,
		modelName(item.model),
		whenFormat.format(new Date(item.startedAt)),
		item.kind === "call"
			? item.callIndex !== undefined
				? `call ${integer.format(item.callIndex + 1)}`
				: null
			: plural(item.calls, "call"),
		item.kind === "prompt" && item.turns > 1
			? plural(item.turns, "turn")
			: null,
		item.repository ? repoName(item.repository) : null,
	].filter(Boolean);
	return h(
		"li",
		{ class: "lib-u-killer" },
		h("span", { class: "lib-u-rank", text: integer.format(index + 1) }),
		h(
			"div",
			{ class: "lib-u-killer-main" },
			h("div", { class: "lib-u-killer-title", text: heading, title: heading }),
			h("div", { class: "lib-u-killer-meta", text: facts.join(" · ") }),
			shareBar(`Cost split`, costSegments(item.split), formatUsd, {
				compactLegend: true,
			}),
			h(
				"div",
				{ class: "lib-u-killer-split" },
				values.map(([label, value]) =>
					h(
						"span",
						{},
						h("span", { class: "lib-u-faint", text: `${label} ` }),
						h("span", { class: "lib-u-num", text: formatUsdShort(value) }),
					),
				),
				h(
					"span",
					{},
					h("span", { class: "lib-u-faint", text: "Cache hit " }),
					h("span", {
						class: "lib-u-num",
						text: formatPercent(item.cacheHitRate),
					}),
				),
				h(
					"span",
					{},
					h("span", {
						class: "lib-u-num",
						text: formatTokens(item.processedTokens),
					}),
					h("span", { class: "lib-u-faint", text: " tokens" }),
				),
			),
			h(
				"p",
				{ class: "lib-u-reason" },
				icon("info", { size: "sm" }),
				h("span", { text: item.reason }),
			),
			growthChart(item),
			costAdvice(item),
			efficiencySignals(item.efficiency),
		),
		h(
			"div",
			{ class: "lib-u-killer-side" },
			h("div", {
				class: "lib-u-killer-cost",
				text: `${approx(item.verified)}${formatUsd(item.costUsd)}`,
				title: item.verified
					? "Matched Databricks request cost"
					: "Estimated from Databricks model rates",
			}),
			item.versusTypical
				? h("div", {
						class: "lib-u-typical",
						text: `${item.versusTypical >= 10 ? Math.round(item.versusTypical) : item.versusTypical.toFixed(1)}× a typical ${item.kind}`,
						title: `The median ${item.kind} in this period cost far less than this one.`,
					})
				: null,
			h(
				"div",
				{ class: "lib-u-killer-actions" },
				button(
					"Open chat",
					() => act("openSession", { sessionId: item.sessionId }),
					{
						kind: "t-ghost",
						key: `${item.id}:chat`,
					},
				),
				preview
					? null
					: button(
							"Open audit record",
							() => act("usageNode", { id: item.auditNodeId }),
							{ kind: "t-ghost", key: `${item.id}:audit` },
						),
			),
		),
	);
}

/** What each call added to the context: one bar per call, so the call that
 * pulled in a huge file or output stands out. */
function growthChart(item) {
	const growth = item.growth;
	if (!growth || growth.length < 3) return null;
	const tallest = Math.max(...growth.map((point) => point.added), 1);
	const total = growth.reduce((sum, point) => sum + point.added, 0);
	return h(
		"div",
		{ class: "lib-u-growth" },
		h("div", {
			class: "lib-u-growth-label",
			text: `Context added per call · ${formatTokens(total)} in all`,
		}),
		h(
			"div",
			{
				class: "lib-u-growth-bars",
				role: "img",
				"aria-label": `New tokens each of ${growth.length} calls added to the context; the largest added ${formatTokens(tallest)}.`,
			},
			growth.map((point, index) =>
				h("span", {
					class: `lib-u-growth-bar${point.added === tallest ? " is-peak" : ""}`,
					style: {
						height: `${Math.max(3, Math.round((point.added / tallest) * 100))}%`,
					},
					title: `Call ${index + 1}: +${formatTokens(point.added)} tokens · ${formatUsd(point.costUsd)}`,
				}),
			),
		),
	);
}

/** What probably drove the cost and what would lower it. */
function costAdvice(item) {
	if (!item.advice?.length) return null;
	return h(
		"div",
		{ class: "lib-u-advice" },
		h("div", { class: "lib-u-advice-title", text: "What would help" }),
		h(
			"ul",
			{},
			item.advice.map((line) => h("li", { text: line })),
		),
	);
}

/** Cache and context signals the daemon recorded for a cost killer. */
function efficiencySignals(efficiency) {
	if (!efficiency) return null;
	const signals = [
		efficiency.pollingCalls
			? [
					`Polling loop: ${plural(efficiency.pollingCalls, "call")}`,
					"Calls that followed a sleep or status check. wait_for polls inside HitchQuill without model calls.",
				]
			: null,
		efficiency.prefixBreaks
			? [
					`Cache prefix broke ${integer.format(efficiency.prefixBreaks)}×`,
					`The prompt prefix changed (${efficiency.breakSegments.join(", ")}), so the cache was rebuilt.${breakCostSentence(efficiency)}`,
				]
			: null,
		efficiency.latency
			? [
					`Time to first token: median ${(efficiency.latency.medianFirstTokenMs / 1000).toFixed(1)}s`,
					`Slowest ${(efficiency.latency.slowestFirstTokenMs / 1000).toFixed(1)}s over ${plural(efficiency.latency.calls, "timed call")}. A slow start usually means a big uncached prompt.`,
				]
			: null,
		efficiency.idleMisses
			? [
					`Cache expired between calls ${integer.format(efficiency.idleMisses)}×`,
					"Nothing in the prompt changed, but the cache lifetime ran out before the next call, so the whole prefix was re-read at the full rate.",
				]
			: null,
		efficiency.pruneEvents
			? [
					plural(efficiency.pruneEvents, "context prune"),
					"Deliberate batch pruning of old tool results (one cache rebuild each).",
				]
			: null,
		efficiency.waitPollsAvoided
			? [
					`wait_for avoided ${plural(efficiency.waitPollsAvoided, "model call")}`,
					`About ${formatTokens(efficiency.waitSavedTokens)} input tokens not re-sent.`,
				]
			: null,
	].filter(Boolean);
	if (!signals.length) return null;
	return h(
		"div",
		{ class: "lib-u-signals" },
		signals.map(([text, title]) => h("span", { class: "t-chip", text, title })),
	);
}

function repoName(path) {
	return String(path).split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function costKillers(summary, preview) {
	const kind =
		EDITION === "business"
			? "prompts"
			: KILLER_KINDS.some(([id]) => id === state.usageKillers)
				? state.usageKillers
				: "turns";
	const all = summary.killers?.[kind] ?? [];
	const items = all.filter((item) =>
		matches(
			item.title,
			item.prompt,
			item.model,
			modelName(item.model),
			item.repository,
		),
	);
	const expanded = state.open.has(`usage-killers:${kind}`);
	const shown = expanded ? items : items.slice(0, 5);
	const noun = { prompts: "prompts", turns: "turns", calls: "model calls" }[
		kind
	];
	return h(
		"section",
		{ class: "lib-section", "aria-labelledby": "usage-killers-title" },
		h(
			"div",
			{ class: "lib-section-head" },
			h("h2", {
				id: "usage-killers-title",
				class: "lib-section-title",
				text:
					EDITION === "business"
						? "Your most expensive requests"
						: "Greatest cost killers",
			}),
			EDITION === "business"
				? null
				: segmented(
						"Rank by",
						KILLER_KINDS,
						kind,
						(value) => setUsageView("usageKillers", value),
						"usage-killers",
					),
		),
		h("p", {
			class: "lib-summary",
			text:
				EDITION === "business"
					? `Your most expensive requests in the ${RANGE_WORDS[summary.range].toLowerCase()}. A request is one message you sent and everything HitchQuill did to answer it.`
					: `The most expensive ${noun} in the ${RANGE_WORDS[summary.range].toLowerCase()}, with what drove each cost. A turn is one agent run; a prompt is your message and any turns that resumed it.`,
		}),
		items.length
			? h(
					"div",
					{ class: "lib-card lib-u-killers" },
					h(
						"ol",
						{ class: "lib-u-killer-list" },
						shown.map((item, index) => killerRow(item, index, preview)),
					),
					items.length > 5
						? button(
								expanded
									? "Show fewer"
									: `Show ${integer.format(items.length - 5)} more`,
								() => {
									if (expanded) state.open.delete(`usage-killers:${kind}`);
									else state.open.add(`usage-killers:${kind}`);
									persist();
									renderPanel();
								},
								{ kind: "t-ghost", key: "usage-killers-more" },
							)
						: null,
				)
			: h("p", {
					class: "lib-faint",
					text: query()
						? "No cost killer matches the filter."
						: "No priced usage in this range.",
				}),
	);
}

/* --- breakdown table --- */

function breakdownTable(summary, metric, seriesModels) {
	const mode = state.usageBreakdown === "day" ? "day" : "model";
	const hourly = summary.resolution === "hour";
	let rows;
	if (mode === "model") {
		rows = summary.models
			.filter((model) => matches(model.model, modelName(model.model)))
			.map((model) => ({
				key: model.model,
				label: modelName(model.model),
				title: model.model,
				swatch: seriesSlot({ key: model.model }, seriesModels),
				value: metric === "tokens" ? model.tokens : model.costUsd,
				cost: model.unpricedCalls && !model.costUsd ? null : model.costUsd,
				approximate: model.unpricedCalls > 0,
				tokens: model.tokens,
				calls: model.calls,
				hit: model.cacheHitRate,
				cacheRead: model.split.cacheRead,
			}));
	} else {
		rows = [...summary.periods]
			.reverse()
			.map((period) => {
				const cost = period.cost.reduce((sum, value) => sum + value, 0);
				const tokens = period.tokens.reduce((sum, value) => sum + value, 0);
				return {
					key: period.key,
					label: periodLongLabel(period.key, summary.resolution),
					value: metric === "tokens" ? tokens : cost,
					cost,
					tokens,
				};
			})
			.filter((row) => row.tokens > 0);
	}
	const total = rows.reduce((sum, row) => sum + row.value, 0);
	const peak = Math.max(0, ...rows.map((row) => row.value));
	return h(
		"section",
		{ class: "lib-section" },
		h(
			"div",
			{ class: "lib-section-head" },
			h("h2", { class: "lib-section-title", text: "Breakdown" }),
			segmented(
				"Break down by",
				[
					["model", "Model"],
					["day", hourly ? "Hour" : "Day"],
				],
				mode,
				(value) => setUsageView("usageBreakdown", value),
				"usage-breakdown",
			),
		),
		h(
			"div",
			{ class: "lib-card lib-u-breakdown" },
			rows.length
				? h(
						"table",
						{ class: "lib-table lib-u-table" },
						h(
							"thead",
							{},
							h(
								"tr",
								{},
								h("th", { scope: "col", class: "lib-u-col-rank", text: "#" }),
								h("th", {
									scope: "col",
									text: mode === "model" ? "Model" : hourly ? "Hour" : "Day",
								}),
								h("th", { scope: "col", text: "Cost" }),
								h("th", {
									scope: "col",
									class: "lib-u-col-share",
									text: "Share",
								}),
								mode === "model"
									? h("th", {
											scope: "col",
											class: "lib-u-col-hit",
											text: "Cache hit",
										})
									: null,
								h("th", { scope: "col", text: "Tokens" }),
							),
						),
						h(
							"tbody",
							{},
							rows.map((row, index) =>
								h(
									"tr",
									{ title: row.title ?? row.label },
									h("td", {
										class: "lib-u-col-rank",
										text: integer.format(index + 1),
									}),
									h(
										"td",
										{ class: "lib-u-name-cell" },
										h(
											"div",
											{ class: "lib-u-name" },
											row.swatch ? seriesSwatch(row.swatch) : null,
											h("span", { text: row.label }),
										),
										h(
											"span",
											{ class: "lib-u-rowbar", "aria-hidden": "true" },
											h("i", {
												style: {
													width: `${peak > 0 ? Math.max(row.value > 0 ? 1 : 0, (row.value / peak) * 100) : 0}%`,
												},
											}),
										),
									),
									h("td", {
										text:
											row.cost === null
												? "Unpriced"
												: `${row.approximate ? "~" : ""}${formatUsd(row.cost)}`,
									}),
									h("td", {
										class: "lib-u-col-share",
										text: total > 0 ? formatPercent(row.value / total) : "—",
									}),
									mode === "model"
										? h("td", {
												class: "lib-u-col-hit",
												text: formatPercent(row.hit),
											})
										: null,
									h("td", { text: formatTokens(row.tokens) }),
								),
							),
						),
					)
				: h("p", {
						class: "lib-faint",
						text: query()
							? "No model matches the filter."
							: "No activity in this range.",
					}),
		),
	);
}

/* --- range overview --- */

function metricTile(label, value, sub, title) {
	return h(
		"div",
		{ class: "lib-u-metric", title },
		h("div", { class: "lib-card-label", text: label }),
		h("div", { class: "lib-u-metric-value", text: value }),
		sub ? h("div", { class: "lib-u-metric-sub", text: sub }) : null,
	);
}

/** Rates and request costs come from Databricks; with the sign-in expired
 * nothing gets priced, so say that first and offer the fix. */
function databricksSignInNotice(summary, data) {
	if (!data.databricksSignInNeeded) return null;
	const unpriced = summary.quality.unpricedRuns;
	// Business users are not told about Databricks: it is their work sign-in.
	const who =
		EDITION === "business"
			? "Your sign-in to HitchQuill's AI models"
			: "Your Databricks sign-in";
	return h(
		"div",
		{ class: "lib-error", "data-key": "usage-databricks-sign-in" },
		icon("warning", { size: "sm" }),
		h("span", {
			text: unpriced
				? `${who} has expired, so ${plural(unpriced, "run")} ${unpriced === 1 ? "has" : "have"} no price and the totals are too low.`
				: `${who} has expired, so new runs can't be priced.`,
		}),
		button(
			EDITION === "business" ? "Sign in" : "Sign in with Databricks",
			() => act("signInDatabricks"),
			{
				kind: "t-primary",
				key: "databricks-sign-in",
				...allowedHere("signInDatabricks"),
			},
		),
	);
}

function qualityNotice(summary, data, openPricing) {
	const quality = summary.quality;
	const parts = [];
	if (quality.skippedRecords)
		parts.push(
			`${plural(quality.skippedRecords, "malformed or inconsistent audit record")} ${quality.skippedRecords === 1 ? "was" : "were"} skipped`,
		);
	if (quality.inconsistentRuns)
		parts.push(
			`${plural(quality.inconsistentRuns, "run")} ${quality.inconsistentRuns === 1 ? "has" : "have"} per-call tokens that don't add up`,
		);
	if (quality.unpricedRuns)
		parts.push(
			`${plural(quality.unpricedRuns, "run")} ${quality.unpricedRuns === 1 ? "has" : "have"} no price and ${quality.unpricedRuns === 1 ? "is" : "are"} left out of costs`,
		);
	if (quality.aggregateOnlyRuns)
		parts.push(
			`${plural(quality.aggregateOnlyRuns, "older run")} only reported totals, so ${quality.aggregateOnlyRuns === 1 ? "its" : "their"} cost shows as Other`,
		);
	if (data.issues.length)
		parts.push(`${plural(data.issues.length, "pricing item")} to review`);
	if (!parts.length) return null;
	return h(
		"button",
		{
			type: "button",
			class: "lib-warn lib-warn-link lib-u-quality",
			onclick: openPricing,
			"data-key": "usage-quality",
		},
		icon("warning", { size: "sm" }),
		h("span", { text: `${parts.join("; ")}.` }),
	);
}

/** Says what the page does not show when the server counts a different amount
 * for this person (another computer, a chat removed before it was kept). */
function serverNote(summary, data) {
	if (data.state === "preview") return null;
	// Cloud task runs are shown as their own line, so they are not a gap.
	const text = serverGapNote(
		(summary.totals?.costUsd ?? 0) +
			(data.serverCloud?.[summary.range]?.costUsd ?? 0),
		data.serverTotals?.[summary.range],
	);
	return text ? h("p", { class: "lib-u-faint lib-u-server-note", text }) : null;
}

function rangeOverview(data, summary, metric, preview, openPricing) {
	const seriesModels = data.seriesModels ?? [];
	const totals = summary.totals;
	const isCost = metric === "cost";
	const hasUsage = totals.runs > 0;
	const since = new Date(summary.since);
	const until = new Date(summary.until);
	const rangeText =
		summary.range === "24h"
			? `${whenFormat.format(since)} – ${whenFormat.format(until)}`
			: shortDay.formatRange
				? shortDay.formatRange(since, until)
				: `${shortDay.format(since)} – ${shortDay.format(until)}`;
	const basis = !totals.pricedRuns
		? "unpriced"
		: totals.allVerified
			? "Databricks-matched"
			: "estimate";
	const head = h(
		"div",
		{ class: "lib-u-head" },
		h(
			"div",
			{ class: "lib-u-head-title" },
			h("h2", { class: "lib-section-title", text: RANGE_WORDS[summary.range] }),
			h("span", { class: "lib-u-faint lib-u-num", text: rangeText }),
		),
		h(
			"div",
			{ class: "lib-u-head-controls" },
			EDITION === "business"
				? null
				: segmented(
						"Measure",
						[
							["cost", "Cost"],
							["tokens", "Tokens"],
						],
						metric,
						(value) => setUsageView("usageMetric", value),
						"usage-metric",
					),
			segmented(
				"Time range",
				RANGES,
				summary.range,
				(value) => setUsageView("usageRange", value),
				"usage-range",
			),
		),
	);
	if (!hasUsage)
		return [
			head,
			databricksSignInNotice(summary, data),
			qualityNotice(summary, data, openPricing),
			h(
				"div",
				{ class: "lib-card lib-u-empty" },
				h("p", {
					text: `No HitchQuill usage in the ${RANGE_WORDS[summary.range].toLowerCase()}.`,
				}),
				summary.range !== "90d"
					? button("Show 90 days", () => setUsageView("usageRange", "90d"), {
							kind: "t-ghost",
							key: "usage-widen",
						})
					: null,
			),
		];
	const seriesTotal = summary.series.reduce(
		(sum, entry) => sum + (isCost ? entry.costUsd : entry.tokens),
		0,
	);
	// Cloud task runs run on HitchQuill's servers: the server counts their spend,
	// this computer has no chat for them. Cost only, as the server keeps no
	// token split for them here.
	const cloud =
		isCost && EDITION !== "business" && data.state !== "preview"
			? data.serverCloud?.[summary.range]
			: undefined;
	const overview = h(
		"div",
		{ class: "lib-card lib-u-overview" },
		h(
			"div",
			{ class: "lib-u-hero" },
			h("div", {
				class: "lib-big",
				text: isCost
					? totals.pricedRuns || cloud
						? `${approx(totals.allVerified)}${money.format(totals.costUsd + (cloud?.costUsd ?? 0))}`
						: "Unpriced"
					: formatTokens(totals.processedTokens),
			}),
			h("div", {
				class: "lib-card-label",
				text:
					EDITION === "business"
						? [
								plural(totals.prompts, "request"),
								plural(totals.chats, "chat"),
								basis,
							].join(" · ")
						: [
								plural(totals.prompts, "prompt"),
								plural(totals.chats, "chat"),
								plural(totals.calls, "model call"),
								isCost ? basis : `${formatUsd(totals.costUsd)} ${basis}`,
							].join(" · "),
			}),
		),
		EDITION === "business"
			? null
			: h(
					"ul",
					{ class: "lib-u-series" },
					cloud && cloud.costUsd > 0
						? h(
								"li",
								{
									class: "lib-u-series-row",
									title:
										"Cloud and scheduled task runs. They run on HitchQuill's servers, so the chats are not on this computer.",
									"data-key": "usage-cloud",
								},
								seriesSwatch("other"),
								h("span", {
									class: "lib-u-series-name",
									text: "Cloud tasks",
								}),
								h("span", {
									class: "lib-u-faint lib-u-series-count",
									text: plural(cloud.runs, "run"),
								}),
								h("span", {
									class: "lib-u-series-value lib-u-num",
									text: formatUsd(cloud.costUsd),
								}),
								h("span", {
									class: "lib-u-faint lib-u-series-share lib-u-num",
									text: "run in the cloud, not on this computer",
								}),
							)
						: null,
					summary.series
						.filter(
							(entry) =>
								matches(entry.model, seriesName(entry)) ||
								entry.key === "__other",
						)
						.flatMap((entry) => {
							const value = isCost ? entry.costUsd : entry.tokens;
							const row = h(
								"li",
								{
									class: "lib-u-series-row",
									title: entry.key === "__other" ? "" : entry.model,
								},
								seriesSwatch(seriesSlot(entry, seriesModels)),
								h("span", {
									class: "lib-u-series-name",
									text: seriesName(entry),
								}),
								h("span", {
									class: "lib-u-faint lib-u-series-count",
									text: plural(entry.chats, "chat"),
								}),
								h("span", {
									class: "lib-u-series-value lib-u-num",
									text: isCost
										? formatUsd(entry.costUsd)
										: formatTokens(entry.tokens),
								}),
								h("span", {
									class: "lib-u-faint lib-u-series-share lib-u-num",
									text: `${seriesTotal > 0 ? formatPercent(value / seriesTotal) : "—"} of ${isCost ? "cost" : "tokens"} · ${isCost ? `${formatTokens(entry.tokens)} tokens` : formatUsd(entry.costUsd)}`,
								}),
							);
							if (entry.key !== "__other") return [row];
							// Every model folded into "Other", each on its own line, so a
							// model outside the top three is never out of sight.
							const folded = summary.models.filter(
								(model) => !seriesModels.includes(model.model),
							);
							return [
								row,
								folded.length
									? h(
											"li",
											{ class: "lib-u-folded" },
											h(
												"details",
												null,
												h("summary", {
													text: `Show the ${folded.length} ${folded.length === 1 ? "model" : "models"} in Other`,
												}),
												h(
													"ul",
													{ class: "lib-u-folded-list" },
													folded.map((model) =>
														h(
															"li",
															{ class: "lib-u-series-row", title: model.model },
															seriesSwatch("other"),
															h("span", {
																class: "lib-u-series-name",
																text: modelName(model.model),
															}),
															h("span", {
																class: "lib-u-faint lib-u-series-count",
																text: plural(model.calls, "call"),
															}),
															h("span", {
																class: "lib-u-series-value lib-u-num",
																text: isCost
																	? formatUsd(model.costUsd)
																	: formatTokens(model.tokens),
															}),
															h("span", {
																class:
																	"lib-u-faint lib-u-series-share lib-u-num",
																text: `${seriesTotal > 0 ? formatPercent((isCost ? model.costUsd : model.tokens) / seriesTotal) : "—"} of ${isCost ? "cost" : "tokens"}`,
															}),
														),
													),
												),
											),
										)
									: null,
							].filter(Boolean);
						}),
				),
	);
	const typeCard = h(
		"div",
		{ class: "lib-card lib-u-types" },
		h(
			"div",
			{ class: "lib-u-card-head" },
			h("h3", {
				class: "lib-u-card-title",
				text: isCost ? "Cost by type" : "Tokens by type",
			}),
			isCost && totals.split.cacheRead > 0
				? h("span", {
						class: "lib-u-faint",
						text: `Cache reads are ${formatPercent(totals.costUsd > 0 ? totals.split.cacheRead / totals.costUsd : 0)} of cost`,
					})
				: null,
		),
		isCost
			? (shareBar("Cost by type", costSegments(totals.split), formatUsd, {
					key: "usage-cost-types",
				}) ??
					h("p", {
						class: "lib-faint",
						text: "No priced usage in this range.",
					}))
			: shareBar("Tokens by type", tokenSegments(totals.tokens), formatTokens, {
					key: "usage-token-types",
				}),
		summary.quality.callsWithoutCacheWriteReport
			? h("p", {
					class: "lib-u-footnote",
					text: `${integer.format(summary.quality.callsWithoutCacheWriteReport)} of ${integer.format(totals.calls)} calls didn't report cache writes (the provider leaves them out), so any writes there count as uncached input.`,
				})
			: null,
		efficiencyFootnote(totals.efficiency),
	);
	const totalsRow = h(
		"div",
		{ class: "lib-card lib-u-totals" },
		metricTile(
			"Processed tokens",
			formatTokens(totals.processedTokens),
			null,
			`${integer.format(totals.processedTokens)} tokens across every model call, including repeated history and cache reads.`,
		),
		metricTile(
			"Cached input",
			formatTokens(totals.tokens.cacheRead),
			totals.cacheHitRate === null
				? null
				: `${formatPercent(totals.cacheHitRate)} cache hit`,
			"Input read from the prompt cache. Hit rate counts cache writes as misses.",
		),
		metricTile(
			"Uncached input",
			formatTokens(totals.tokens.uncached + totals.tokens.cacheWrite),
			totals.tokens.cacheWrite
				? `${formatTokens(totals.tokens.cacheWrite)} written to cache`
				: null,
		),
		metricTile(
			"Output",
			formatTokens(totals.tokens.output),
			totals.tokens.reasoning
				? `${formatTokens(totals.tokens.reasoning)} reasoning`
				: null,
		),
		metricTile(
			"Cache savings",
			formatUsd(totals.cacheSavingsUsd),
			null,
			"What the cache-read tokens would have cost at the full input rate, minus what they cost.",
		),
	);
	return [
		head,
		databricksSignInNotice(summary, data),
		qualityNotice(summary, data, openPricing),
		overview,
		serverNote(summary, data),
		usageChart(summary, metric, seriesModels),
		// Tokens, cache and per-model tables mean nothing to a business user;
		// they get what they spent, over time, and their costliest requests.
		...(EDITION === "business"
			? [costKillers(summary, preview)]
			: [
					totalsRow,
					typeCard,
					costKillers(summary, preview),
					chatsCard(summary),
					breakdownTable(summary, metric, seriesModels),
				]),
	];
}

/** " About $0.14 extra." when the unplanned rebuilds cost anything notable. */
function breakCostSentence(efficiency) {
	return efficiency?.breakCostUsd >= 0.01
		? ` About ${formatUsd(efficiency.breakCostUsd)} extra over reading it from the cache.`
		: "";
}

/** The costliest chats with their cache hit rate and cache breaks. */
function chatsCard(summary) {
	const rows = (summary.chats ?? []).filter((chat) =>
		matches(chat.title, chat.repository),
	);
	if (!rows.length) return null;
	return h(
		"section",
		{ class: "lib-section" },
		h(
			"div",
			{ class: "lib-section-head" },
			h("h2", { class: "lib-section-title", text: "Chats" }),
		),
		h(
			"div",
			{ class: "lib-card lib-u-breakdown" },
			h(
				"table",
				{ class: "lib-table lib-u-table" },
				h(
					"thead",
					{},
					h(
						"tr",
						{},
						h("th", { scope: "col", text: "Chat" }),
						h("th", { scope: "col", text: "Cost" }),
						h("th", {
							scope: "col",
							class: "lib-u-col-hit",
							text: "Cache hit",
						}),
						h("th", {
							scope: "col",
							title:
								"Calls that rebuilt the cached prompt because it changed or the cache expired. Deliberate prunes are not counted.",
							text: "Cache breaks",
						}),
						h("th", {
							scope: "col",
							title:
								"Estimated extra cost of those rebuilds over reading the same tokens from the cache.",
							text: "Extra cost",
						}),
					),
				),
				h(
					"tbody",
					{},
					rows.map((chat) =>
						h(
							"tr",
							{
								title: [
									chat.title,
									chat.repository && repoName(chat.repository),
								]
									.filter(Boolean)
									.join(" · "),
							},
							h(
								"td",
								{ class: "lib-u-name-cell" },
								h(
									"div",
									{ class: "lib-u-name" },
									h("span", { text: chat.title }),
								),
							),
							h("td", {
								text: `${chat.partial ? "~" : ""}${formatUsd(chat.costUsd)}`,
							}),
							h("td", {
								class: "lib-u-col-hit",
								text: formatPercent(chat.cacheHitRate),
							}),
							h("td", {
								text: chat.cacheBreaks ? integer.format(chat.cacheBreaks) : "—",
							}),
							h("td", {
								text:
									chat.cacheBreaks && chat.breakCostUsd >= 0.01
										? `~${formatUsd(chat.breakCostUsd)}`
										: "—",
							}),
						),
					),
				),
			),
		),
	);
}

function efficiencyFootnote(efficiency) {
	if (!efficiency) return null;
	const parts = [
		efficiency.pollingCalls
			? `${plural(efficiency.pollingCalls, "call")} followed a sleep/status poll (${formatTokens(efficiency.pollingTokens)} input tokens)`
			: null,
		efficiency.prefixBreaks
			? `the cached prefix broke ${plural(efficiency.prefixBreaks, "time")}${efficiency.breakCostUsd >= 0.01 ? ` (about ${formatUsd(efficiency.breakCostUsd)} extra)` : ""}`
			: null,
		efficiency.pruneEvents
			? `${plural(efficiency.pruneEvents, "context prune")} rebuilt the cache on purpose`
			: null,
		efficiency.idleMisses
			? `the cache expired between ${plural(efficiency.idleMisses, "call")}`
			: null,
		efficiency.waitPollsAvoided
			? `wait_for avoided ${plural(efficiency.waitPollsAvoided, "model call")} (~${formatTokens(efficiency.waitSavedTokens)} tokens)`
			: null,
	].filter(Boolean);
	if (!parts.length) return null;
	const text = parts.join("; ");
	return h("p", {
		class: "lib-u-footnote",
		text: `${text.charAt(0).toUpperCase()}${text.slice(1)}.`,
	});
}

/* --- month cards and the audit tree --- */

function bars(items, { label, value, text, key }) {
	const max = Math.max(...items.map(value), 0);
	return h(
		"div",
		{ class: "lib-bars" },
		items.map((item) =>
			h(
				"div",
				{ class: "lib-bar", "data-key": key?.(item), title: text(item) },
				h("span", { class: "lib-bar-label", text: label(item) }),
				h(
					"span",
					{ class: "lib-bar-track", "aria-hidden": "true" },
					h("i", {
						style: {
							width: `${max > 0 ? Math.max(1, Math.round((value(item) / max) * 100)) : 0}%`,
						},
					}),
				),
				h("span", { class: "lib-bar-value", text: text(item) }),
			),
		),
	);
}

function costText(entry) {
	if (!entry.priced && entry.runs) return "Unpriced";
	return `${entry.verified === entry.priced ? "" : "~"}${formatUsd(entry.amountUsd)}`;
}

/** Cost · cache read · cache write · cache hit · tokens for a tree row. */
function treeColumns(metrics) {
	if (!metrics) return null;
	return h(
		"span",
		{ class: "lib-tree-cols" },
		h("span", {
			class: "lib-tree-col",
			text:
				metrics.costUsd === null
					? "Unpriced"
					: `${metrics.approximate ? "~" : ""}${formatUsdShort(metrics.costUsd)}`,
		}),
		h("span", {
			class: "lib-tree-col",
			"data-col": "read",
			text: formatUsdShort(metrics.cacheReadUsd),
		}),
		h("span", {
			class: "lib-tree-col",
			"data-col": "write",
			text: formatUsdShort(metrics.cacheWriteUsd),
		}),
		h("span", {
			class: "lib-tree-col",
			"data-col": "hit",
			text: formatPercent(metrics.cacheHitRate),
		}),
		h("span", { class: "lib-tree-col", text: formatTokens(metrics.tokens) }),
	);
}

function treeHeader() {
	return h(
		"div",
		{ class: "lib-tree-head", "aria-hidden": "true" },
		h("span", { class: "lib-tree-label" }),
		h(
			"span",
			{ class: "lib-tree-cols" },
			h("span", { class: "lib-tree-col", text: "Cost" }),
			h("span", {
				class: "lib-tree-col",
				"data-col": "read",
				text: "Cache read",
			}),
			h("span", {
				class: "lib-tree-col",
				"data-col": "write",
				text: "Cache write",
			}),
			h("span", {
				class: "lib-tree-col",
				"data-col": "hit",
				text: "Cache hit",
			}),
			h("span", { class: "lib-tree-col", text: "Tokens" }),
		),
	);
}

/** The rows a tree branch opens to. A run's own rows (`more`) come from the
 * host the first time it is opened; `fillUsageRun` puts them in. */
function usageBranchRows(node, depth) {
	if (!node.more) return usageTree(node.children, depth);
	const rows = state.usageRuns.get(node.id);
	if (rows) return usageTree(rows, depth);
	act("usageRun", { id: node.id });
	return [usageRunLoading(node.id)];
}

function usageRunLoading(id) {
	return h("div", { class: "lib-tree-row", "data-usage-run": id }, "Loading…");
}

/** The rows could not be read: the row says so and offers another go. Nothing
 * is kept, so opening the branch again asks again too. */
function failUsageRun(id) {
	for (const waiting of document.querySelectorAll("[data-usage-run]")) {
		if (waiting.dataset.usageRun !== id) continue;
		const retry = h("button", {
			class: "lib-link",
			type: "button",
			text: "Couldn't load. Try again",
		});
		const row = h("div", { class: "lib-tree-row" }, retry);
		retry.addEventListener("click", () => {
			row.replaceWith(usageRunLoading(id));
			act("usageRun", { id });
		});
		waiting.replaceWith(row);
	}
}

function fillUsageRun(id, nodes) {
	const rows = nodes.length
		? nodes
		: [{ id: `gone:${id}`, label: "That record is gone." }];
	state.usageRuns.set(id, rows);
	for (const waiting of document.querySelectorAll("[data-usage-run]")) {
		if (waiting.dataset.usageRun !== id) continue;
		const depth = Number(waiting.closest("details")?.dataset.depth ?? 0) + 1;
		waiting.replaceWith(...usageTree(rows, depth));
	}
}

function usageTree(nodes, depth = 0) {
	return nodes.map((node) => {
		const label = h("span", { class: "lib-tree-label", text: node.label });
		// A request opens its audit record when its name is clicked; the arrow
		// still expands it to the token, cache and call breakdown.
		const audit = node.children?.find((child) => child.id.startsWith("audit:"));
		if (audit) {
			label.classList.add("lib-tree-open");
			label.setAttribute("role", "link");
			label.tabIndex = 0;
			label.title = "Open the audit record";
			const open = (event) => {
				event.preventDefault();
				event.stopPropagation();
				act("usageNode", { id: audit.id });
			};
			label.addEventListener("click", open);
			label.addEventListener("keydown", (event) => {
				if (event.key === "Enter" || event.key === " ") open(event);
			});
		}
		const columns = treeColumns(node.metrics);
		const description =
			!columns && node.description
				? h("span", { class: "lib-tree-desc", text: node.description })
				: null;
		const tip = [node.metrics ? node.description : null, node.tooltip]
			.filter(Boolean)
			.join("\n");
		if (node.children?.length) {
			const key = `usage:${node.id}`;
			const open = state.open.has(key);
			// A month can hold tens of thousands of rows: a branch's rows are
			// built when it is first opened, not for every closed branch.
			const children = h(
				"div",
				{ class: "lib-tree-children" },
				open ? usageBranchRows(node, depth + 1) : [],
			);
			let built = open;
			const details = h(
				"details",
				{ class: "lib-tree", open, "data-depth": depth },
				h(
					"summary",
					{ title: tip },
					icon("chevron-right", { size: "sm" }),
					label,
					columns,
					description,
				),
				children,
			);
			details.addEventListener("toggle", () => {
				if (details.open && !built) {
					built = true;
					children.append(...usageBranchRows(node, depth + 1));
				}
				if (details.open) state.open.add(key);
				else state.open.delete(key);
				persist();
			});
			return details;
		}
		if (node.actionable)
			return h(
				"button",
				{
					type: "button",
					class: "lib-tree-row lib-tree-action",
					title: tip,
					"data-key": `usage-node:${node.id}`,
					onclick: () => act("usageNode", { id: node.id }),
				},
				label,
				columns,
				description,
			);
		return h(
			"div",
			{ class: "lib-tree-row", title: tip },
			label,
			columns,
			description,
		);
	});
}

function monthSection(data, months, current, previous, openPricing) {
	const detailMonth =
		months.find((month) => month.month === state.usageMonth) ?? current;
	const allPriced = current.priced > 0 && current.verified === current.priced;
	const warnings = [];
	if (previous?.pending)
		warnings.push(
			`${plural(previous.pending, `${monthName.format(monthDate(previous.month))} run`)} ${previous.pending === 1 ? "has" : "have"} no price`,
		);
	if (current.pending)
		warnings.push(
			`${plural(current.pending, "run")} this month ${current.pending === 1 ? "has" : "have"} no price yet`,
		);
	if (data.issues.length)
		warnings.push(`${plural(data.issues.length, "pricing item")} to review`);
	const repos = current.repositories.filter((repo) =>
		matches(repo.name, repo.path),
	);
	const models = detailMonth.models.filter((model) =>
		matches(model.model, modelName(model.model)),
	);
	return h(
		"section",
		{ class: "lib-usage-detail" },
		h(
			"div",
			{ class: "lib-section-head" },
			h("h2", { class: "lib-section-title", text: "By month" }),
		),
		h(
			"div",
			{ class: "lib-usage" },
			h(
				"div",
				{ class: "lib-card" },
				h("div", {
					class: "lib-card-label",
					text: `${monthName.format(monthDate(current.month))} so far${allPriced ? "" : ", estimated"}`,
				}),
				h("div", {
					class: "lib-big",
					text:
						current.priced || !current.runs
							? formatUsd(current.amountUsd)
							: "Unpriced",
				}),
				h(
					"div",
					{ class: "lib-card-label" },
					`${formatTokens(current.inputTokens + current.outputTokens)} processed tokens`,
					previous
						? ` · ${monthName.format(monthDate(previous.month))} total ${costText(previous)}`
						: "",
				),
				current.partial
					? h("div", {
							class: "lib-warn",
							text: "Some chats could not be counted, so this total is incomplete.",
						})
					: null,
				warnings.length
					? h(
							"button",
							{
								type: "button",
								class: "lib-warn lib-warn-link",
								onclick: openPricing,
								"data-key": "pricing-link",
							},
							icon("shield", { size: "sm" }),
							h("span", { text: warnings.join("; ") }),
						)
					: null,
			),
			h(
				"div",
				{ class: "lib-card" },
				h("div", { class: "lib-card-label", text: "By workspace" }),
				repos.length
					? bars(repos, {
							label: (repo) => repo.name,
							value: (repo) => (current.priced ? repo.amountUsd : repo.tokens),
							text: (repo) =>
								current.priced ? costText(repo) : formatTokens(repo.tokens),
							key: (repo) => `repo:${repo.path}`,
						})
					: h("p", {
							class: "lib-faint",
							text: query()
								? "No workspace matches the filter."
								: "No usage this month yet.",
						}),
			),
		),
		h(
			"div",
			{ class: "lib-section-head" },
			h("h3", { class: "lib-group-title", text: "Month detail" }),
			months.length > 1
				? h(
						"label",
						{ class: "lib-select" },
						h("span", { class: "t-visually-hidden", text: "Month" }),
						h(
							"select",
							{
								"data-key": "usage-month",
								onchange: (event) => {
									state.usageMonth = event.target.value;
									persist();
									renderPanel();
								},
							},
							months.map((month) =>
								h("option", {
									value: month.month,
									selected: month.month === detailMonth.month,
									text: monthYear.format(monthDate(month.month)),
								}),
							),
						),
					)
				: null,
		),
		h(
			"div",
			{ class: "lib-usage" },
			h(
				"div",
				{ class: "lib-card" },
				h("div", { class: "lib-card-label", text: "By model" }),
				models.length
					? h(
							"table",
							{ class: "lib-table" },
							h(
								"thead",
								{},
								h(
									"tr",
									{},
									h("th", { scope: "col", text: "Model" }),
									h("th", { scope: "col", text: "Calls" }),
									h("th", { scope: "col", text: "Tokens" }),
									h("th", { scope: "col", text: "Cost" }),
								),
							),
							h(
								"tbody",
								{},
								models.map((model) =>
									h(
										"tr",
										{ title: model.model },
										h("td", { text: modelName(model.model) }),
										h("td", { text: integer.format(model.calls) }),
										h("td", { text: formatTokens(model.tokens) }),
										h("td", {
											text:
												model.unpriced && !model.amountUsd
													? "Unpriced"
													: `${model.unpriced ? "~" : ""}${formatUsd(model.amountUsd)}`,
										}),
									),
								),
							),
						)
					: h("p", { class: "lib-faint", text: "No model calls recorded." }),
			),
			h(
				"div",
				{ class: "lib-card" },
				h("div", { class: "lib-card-label", text: "By day" }),
				detailMonth.days.length
					? bars(detailMonth.days, {
							label: (day) => dayLabel.format(new Date(`${day.day}T12:00:00`)),
							value: (day) => (detailMonth.priced ? day.amountUsd : day.tokens),
							text: (day) =>
								detailMonth.priced ? costText(day) : formatTokens(day.tokens),
							key: (day) => `day:${day.day}`,
						})
					: h("p", { class: "lib-faint", text: "No usage recorded." }),
			),
		),
	);
}

/* ---------- usage limit ---------- */

/** Asks the extension host and waits for its answer (or gives up after 20 s). */
function askBudget(message) {
	return new Promise((resolve) => {
		const requestId = crypto.randomUUID();
		const timer = setTimeout(() => {
			budgetAnswers.delete(requestId);
			resolve({ status: 0, body: {} });
		}, 20_000);
		budgetAnswers.set(requestId, (result) => {
			clearTimeout(timer);
			resolve(result);
		});
		post({ ...message, requestId });
	});
}

function openBudgetRequest() {
	if (!budgetStatus?.enabled) return;
	budgetDialogHandle?.close();
	budgetDialogHandle = openBudgetDialog({
		status: budgetStatus,
		send: (input) => askBudget({ type: "budgetRequest", ...input }),
		onClose: () => {
			budgetDialogHandle = undefined;
		},
	});
}

/** The one place the limit is always shown, and where a request can always be started. */
function budgetCard() {
	const model = limitCardModel(budgetStatus);
	if (!model) return null;
	return h(
		"section",
		{
			class: "budget-limit",
			"aria-label": "Your usage limit",
			dataset: { tone: model.tone },
		},
		h(
			"div",
			{ class: "budget-limit-head" },
			h("h3", { text: model.title }),
			h("span", { text: model.summary }),
		),
		h(
			"div",
			{
				class: "budget-limit-bar",
				role: "progressbar",
				"aria-valuemin": 0,
				"aria-valuemax": 100,
				"aria-valuenow": model.percent,
				"aria-label": "Share of your limit used",
			},
			h("span", { style: { width: `${model.percent}%` } }),
		),
		model.pending
			? h(
					"div",
					{ class: "budget-pending-line" },
					h("b", { text: model.pending.text }),
					h("span", { text: "· waiting for your approvers." }),
					button(
						"Cancel request",
						() =>
							void askBudget({
								type: "budgetCancel",
								id: model.pending.id,
								version: model.pending.version,
							}),
						{ kind: "t-ghost" },
					),
				)
			: null,
		h(
			"div",
			{ class: "budget-limit-foot" },
			h("span", { text: model.resets }),
			model.canRequest
				? button("Request usage", openBudgetRequest, {
						kind: "t-primary",
						key: "budget-request",
					})
				: null,
		),
	);
}

const CLOUD_RANGE_MS = {
	"24h": 24 * 3_600_000,
	"7d": 7 * 24 * 3_600_000,
	"30d": 30 * 24 * 3_600_000,
	"90d": 90 * 24 * 3_600_000,
};

/** When a range starts: a span back from now, or the 1st of this month. */
function cloudRangeStart(range) {
	if (range === "month") {
		const today = new Date();
		return new Date(today.getFullYear(), today.getMonth(), 1).getTime();
	}
	return Date.now() - CLOUD_RANGE_MS[range];
}

/** What cloud tasks cost, apart from the chats on this computer: the two
 * add up to a person's HitchQuill spend. Not offered in the business window. */
function cloudSpendSection(cloud, range, summary) {
	if (!cloud || EDITION === "business") return null;
	const mine = cloud.ranges?.[range];
	if (!mine) return null;
	const local = summary?.totals?.pricedRuns ? summary.totals.costUsd : 0;
	const tasks = cloud.tasks
		.filter((task) => Date.parse(task.at) >= cloudRangeStart(range))
		.slice(0, 8);
	const costText = (task) =>
		task.usd === null
			? "no cost recorded"
			: task.budgetUsd
				? `${formatUsd(task.usd)} of ${formatUsd(task.budgetUsd)}`
				: formatUsd(task.usd);
	return h(
		"div",
		{ class: "lib-card lib-u-overview", id: "usage-cloud" },
		h(
			"div",
			{ class: "lib-u-hero" },
			h("h3", { class: "lib-group-title", text: "Cloud tasks" }),
			h("div", { class: "lib-big", text: formatUsd(mine.usd) }),
			h("div", {
				class: "lib-card-label",
				text: [
					plural(mine.tasks, "task"),
					RANGE_WORDS[range],
					`${formatUsd(local)} on this computer · ${formatUsd(local + mine.usd)} in all`,
				].join(" · "),
			}),
		),
		mine.uncounted
			? h("p", {
					class: "lib-note",
					text: `${plural(mine.uncounted, "task")} without a cost recorded, so not in this total: ran before cloud costs were counted, or made no model call.`,
				})
			: null,
		tasks.length
			? h(
					"ul",
					{ class: "lib-u-series" },
					tasks.map((task) =>
						h(
							"li",
							{ class: "lib-u-series-row", title: task.title },
							h("span", { class: "lib-u-series-name", text: task.title }),
							h("span", {
								class: "lib-u-faint lib-u-series-count",
								text: String(task.status).replaceAll("-", " "),
							}),
							h("span", {
								class: "lib-u-series-value lib-u-num",
								text: costText(task),
							}),
						),
					),
				)
			: null,
	);
}

function renderUsage(data) {
	if (data.state === "loading" && !data.months.length)
		return [
			h("p", { class: "lib-loading", text: "Loading saved HitchQuill usage…" }),
		];
	const months = data.months ?? [];
	const current = months.find((month) => month.current) ?? months[0];
	if (!current)
		return [
			cloudSpendSection(
				data.cloud,
				RANGES.some(([id]) => id === state.usageRange)
					? state.usageRange
					: "30d",
				undefined,
			),
			data.error
				? errorBox(`Usage is unavailable: ${data.error}`)
				: empty("No provider-reported HitchQuill usage recorded yet."),
		];
	const previous = months.find((month) => month.month < current.month);
	const pricingNode = data.nodes.find((node) => node.id === "pricing-details");
	const preview = data.state === "preview";
	const openPricing = () => {
		state.open.add("usage:pricing-details");
		persist();
		renderPanel();
		document
			.getElementById("usage-pricing")
			?.scrollIntoView({ block: "start" });
	};
	const range = RANGES.some(([id]) => id === state.usageRange)
		? state.usageRange
		: "30d";
	const metric =
		EDITION !== "business" && state.usageMetric === "tokens"
			? "tokens"
			: "cost";
	const summary = data.ranges?.[range];
	const treeNodes = data.nodes.filter((node) => node.id !== "pricing-details");
	return [
		preview
			? h(
					"p",
					{ class: "lib-note", role: "status" },
					icon("clock", { size: "sm" }),
					h("span", {
						text: "Showing saved usage. Refreshing Databricks costs…",
					}),
				)
			: null,
		data.state === "error" && data.error
			? errorBox(`Some usage could not refresh: ${data.error}`, () =>
					post({ type: "refresh", section: "usage" }),
				)
			: null,
		summary
			? h(
					"div",
					{ class: "lib-u-page" },
					rangeOverview(data, summary, metric, preview, openPricing),
				)
			: null,
		cloudSpendSection(data.cloud, range, summary),
		monthSection(data, months, current, previous, openPricing),
		pricingNode
			? h(
					"div",
					{ id: "usage-pricing", class: "lib-tree-wrap" },
					usageTree([pricingNode]),
				)
			: null,
		h(
			"div",
			{ class: "lib-tree-wrap lib-tree-audit" },
			h("h3", { class: "lib-group-title", text: "Chats and requests" }),
			treeNodes.some((node) => node.metrics) ? treeHeader() : null,
			usageTree(treeNodes),
		),
	];
}

/* ---------- Activity ---------- */

function taskDot(stateName) {
	return (
		{
			running: "running",
			waiting: "waiting",
			complete: "done",
			failed: "failed",
			cancelled: "",
		}[stateName] ?? ""
	);
}

function taskRows(tasks, depth = 0) {
	return tasks.flatMap((task) => [
		row({
			key: `task:${task.id}`,
			tone:
				task.state === "waiting" && task.kind !== "verification"
					? "attn"
					: task.state === "failed"
						? "fail"
						: undefined,
			lead: dot(taskDot(task.state), task.state),
			title: task.label,
			sub: task.detail
				? h("div", {
						class: "lib-row-sub lib-clamp",
						text: task.detail,
						title: task.detail,
					})
				: undefined,
			actions:
				task.kind === "task" && task.state === "complete"
					? [
							button(
								"Review changes",
								() => act("reviewTask", { id: task.id }),
								{
									kind: "t-ghost",
									iconName: "branch",
									key: `review:${task.id}`,
								},
							),
						]
					: [],
			attrs: {
				style: depth ? { "--depth": depth } : undefined,
				"data-depth": depth || undefined,
			},
		}),
		...taskRows(task.children ?? [], depth + 1),
	]);
}

/** How long the daemon has been up, in the two largest units. */
function uptimeText(ms) {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return "under a minute";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	return hours < 24
		? `${hours} h ${minutes % 60} min`
		: `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

/** What an agent may do, in words, for the right-hand column of the agent
 * list; never its internal kind ("generalPurpose"). */
const AGENT_KIND_TEXT = {
	explore: "Read-only",
	browser: "Read-only",
	shell: "Runs commands",
	verifier: "Checks work",
	"test-runner": "Runs tests",
	generalPurpose: "Can change files",
	custom: "Custom",
};

function agentKindText(definition) {
	if (definition.readOnly) return "Read-only";
	return AGENT_KIND_TEXT[definition.kind] ?? "";
}

/**
 * "Is the app okay, and if a chat is stuck, what can I do?" One place for the
 * daemon's connection and memory, the chats it is running or holding for
 * approval, and the last runs that did not finish, each with the buttons that
 * fix it. Nothing here needs a terminal.
 */
function renderHealth(health) {
	if (!health) return null;
	// The business view says what is wrong in plain words and keeps the
	// developer's figures (memory, uptime, swap) and the restart button out of
	// the way: restarting is only offered when HitchQuill is not connected.
	const business = EDITION === "business";
	const restart = button(
		state.busy === "restartDaemon"
			? business
				? "Starting…"
				: "Restarting…"
			: business
				? "Start again"
				: "Restart daemon",
		() => act("restartDaemon"),
		{
			kind: "t-ghost",
			key: "health-restart",
			disabled: state.busy === "restartDaemon",
			title:
				"Saved chats are not lost. Chats that are running are stopped (you're asked first) and can be resumed.",
		},
	);
	if (!health.connected)
		return section(
			"Chat health",
			undefined,
			[],
			h(
				"div",
				{ class: "lib-list" },
				row({
					key: "health:down",
					tone: "fail",
					lead: dot("failed", "Not connected"),
					title: business
						? "HitchQuill isn't connected"
						: "Not connected to the daemon",
					sub: business
						? ["Your chats are saved. Starting again usually fixes this."]
						: [
								health.reason,
								"Your chats are saved. Restarting the daemon usually fixes this.",
							].filter(Boolean),
					actions: [restart],
				}),
			),
		);
	const chats = health.chats ?? [];
	const problems = health.problems ?? [];
	const running = new Set(chats.map((chat) => chat.sessionId));
	const stuck = problems.filter((problem) => !running.has(problem.sessionId));
	const name = (item) => item.title || `Chat ${item.sessionId.slice(0, 8)}`;
	const memory = health.memory;
	const memoryLine = `Memory ${memory.heapUsedMb} of ${memory.heapLimitMb} MB · up ${uptimeText(health.uptimeMs)}`;
	return section(
		"Chat health",
		chats.length + stuck.length,
		// Connected: no restart here. A developer has "Restart daemons" at the
		// top of the page; a business user never needs one while it works.
		[],
		h(
			"div",
			{ class: "lib-list" },
			row({
				key: "health:daemon",
				tone: health.pressure === "ok" ? undefined : "attn",
				lead: dot(
					health.pressure === "ok" ? "done" : "waiting",
					business ? "Status" : "Daemon status",
				),
				title:
					health.pressure === "ok"
						? business
							? "Connected and working"
							: "Connected and healthy"
						: business
							? "Connected, but running low on memory"
							: "Connected, but memory is high",
				sub: business
					? health.pressure === "ok"
						? []
						: ["Closing chats you're done with helps."]
					: [memoryLine, ...(health.warnings ?? [])],
			}),
		),
		chats.length
			? h(
					"div",
					{ class: "lib-list" },
					chats.map((chat) =>
						row({
							key: `health:chat:${chat.runId}`,
							tone: chat.state === "waiting_approval" ? "attn" : undefined,
							lead:
								chat.state === "waiting_approval"
									? dot("waiting", "Waiting for approval")
									: dot("running", "Working"),
							title: name(chat),
							sub: [
								chat.state === "waiting_approval"
									? `Waiting for your approval (${chat.pendingApprovals})`
									: "Working",
								chat.queued
									? `${chat.queued} follow-up${chat.queued === 1 ? "" : "s"} queued`
									: "",
								chat.background ? "In the background" : "",
							].filter(Boolean),
							actions: [
								button(
									"Stop",
									() => act("stopChat", { sessionId: chat.sessionId }),
									{
										kind: "t-ghost",
										key: `health:stop:${chat.runId}`,
									},
								),
								iconButton(
									"chat",
									"Open this chat",
									() => act("openSession", { sessionId: chat.sessionId }),
									{ key: `health:open:${chat.runId}` },
								),
							],
						}),
					),
				)
			: null,
		stuck.length
			? h(
					"div",
					{ class: "lib-list" },
					stuck.map((problem) =>
						row({
							key: `health:problem:${problem.runId}`,
							tone: "attn",
							lead: dot("waiting", "Did not finish"),
							title: name(problem),
							sub: [
								problem.status === "interrupted"
									? "Cut off before it finished. Everything it did is saved."
									: `Stopped by an error: ${problem.error}`,
								timeAgo(problem.at),
							].filter(Boolean),
							actions: [
								button(
									"Resume",
									() => act("resumeChat", { sessionId: problem.sessionId }),
									{ kind: "t-primary", key: `health:resume:${problem.runId}` },
								),
								iconButton(
									"chat",
									"Open this chat",
									() => act("openSession", { sessionId: problem.sessionId }),
									{ key: `health:open-problem:${problem.runId}` },
								),
							],
						}),
					),
				)
			: null,
		chats.length || stuck.length
			? null
			: empty("Nothing is running and nothing was cut off."),
	);
}

function renderActivity(data) {
	const approvals = data.approvals.filter((item) =>
		matches(item.command, item.reason, item.effect, item.args),
	);
	const tasks = data.tasks.filter((task) =>
		matches(
			task.label,
			task.detail,
			(task.children ?? []).map((child) => child.label),
		),
	);
	const processes = data.processes.filter((item) =>
		matches(item.title, item.command, item.args),
	);
	return [
		renderHealth(data.health),
		section(
			"Waiting for you",
			approvals.length,
			[],
			approvals.length
				? h(
						"div",
						{ class: "lib-list" },
						approvals.map((item) => {
							const command = item.command
								? `${item.command} ${(item.args ?? []).join(" ")}`.trim()
								: "";
							return row({
								key: `approval:${item.runId}:${item.requestId}`,
								tone: "attn",
								lead: dot("waiting", "Waiting for approval"),
								title: `Waiting for approval: ${command || item.effect}`,
								sub: [
									item.reason,
									`${item.effect} · ${timeAgo(item.createdAt)}${item.parentRunId ? " · child run" : ""}`,
								].filter(Boolean),
								actions: [
									button(
										"Approve once",
										() =>
											act("approve", {
												runId: item.runId,
												requestId: item.requestId,
											}),
										{ kind: "t-primary", key: `approve:${item.requestId}` },
									),
									button(
										"Deny",
										() =>
											act("deny", {
												runId: item.runId,
												requestId: item.requestId,
											}),
										{ kind: "t-ghost", key: `deny:${item.requestId}` },
									),
									iconButton(
										"chat",
										"Open the chat that asked",
										() => act("openSession", { sessionId: item.sessionId }),
										{ key: `chat:${item.requestId}` },
									),
								],
							});
						}),
					)
				: empty("Nothing is waiting for you."),
		),
		section(
			"Agent tasks",
			tasks.length,
			[
				EDITION === "business" || !TERMINALS
					? null
					: button("Plan affected checks", () => act("verifyAffected"), {
							kind: "t-ghost",
							key: "verify",
						}),
				tasks.length
					? button("Clear", () => act("clearTasks"), {
							kind: "t-ghost",
							key: "clear-tasks",
						})
					: null,
			].filter(Boolean),
			tasks.length
				? h("div", { class: "lib-list" }, taskRows(tasks))
				: empty(
						query() && data.tasks.length
							? "No task matches the filter."
							: "Tasks from chats in this window appear here while they run.",
					),
		),
		section(
			"Agent processes",
			processes.length,
			EDITION === "business" || !TERMINALS
				? []
				: [
						button("Open terminal", () => act("openTerminal"), {
							kind: "t-ghost",
							iconName: "terminal",
							key: "terminal",
						}),
					],
			processes.length
				? h(
						"div",
						{ class: "lib-list" },
						processes.map((terminal) => {
							const running = terminal.status === "running";
							const command = [terminal.command, ...(terminal.args ?? [])]
								.filter(Boolean)
								.join(" ");
							return row({
								key: `proc:${terminal.id}`,
								lead: dot(
									running
										? "running"
										: terminal.status === "failed"
											? "failed"
											: "done",
									terminal.status ?? "unknown",
								),
								title: terminal.title ?? terminal.command ?? terminal.id,
								titleAction: () => act("attachProcess", { id: terminal.id }),
								sub: [
									`${terminal.owner === "user" ? "Shared by you" : "Agent-owned"} · ${terminal.status ?? "unknown"}`,
									command
										? h("code", {
												class: "lib-path",
												text: command,
												title: command,
											})
										: null,
								].filter(Boolean),
								actions: [
									button(
										"Output",
										() => act("attachProcess", { id: terminal.id }),
										{ kind: "t-ghost", key: `attach:${terminal.id}` },
									),
									running && terminal.owner !== "user"
										? iconButton(
												"stop",
												"Interrupt",
												() => act("interruptProcess", { id: terminal.id }),
												{ key: `int:${terminal.id}` },
											)
										: null,
									terminal.owner !== "user"
										? iconButton(
												"refresh",
												"Restart",
												() => act("restartProcess", { id: terminal.id }),
												{ key: `restart:${terminal.id}` },
											)
										: null,
									iconButton(
										"close",
										"Close",
										() => act("closeProcess", { id: terminal.id }),
										{ key: `close:${terminal.id}` },
									),
								].filter(Boolean),
							});
						}),
					)
				: empty(
						"No agent processes. Agents start dev servers and long commands here.",
						EDITION === "business" || !TERMINALS
							? null
							: button("New process", () => act("createProcess"), {
									kind: "t-ghost",
									iconName: "plus",
								}),
					),
		),
	];
}

/* ---------- History ---------- */

let dragging;

function dropTarget(element, folderId) {
	element.addEventListener("dragover", (event) => {
		if (!dragging || (dragging.kind === "folder" && dragging.id === folderId))
			return;
		event.preventDefault();
		element.classList.add("is-drop");
	});
	element.addEventListener("dragleave", () =>
		element.classList.remove("is-drop"),
	);
	element.addEventListener("drop", (event) => {
		event.preventDefault();
		element.classList.remove("is-drop");
		if (!dragging) return;
		act("moveConversation", {
			id: dragging.id,
			kind: dragging.kind,
			target: folderId ?? "",
		});
		dragging = undefined;
	});
}

function draggable(element, kind, id) {
	element.setAttribute("draggable", "true");
	element.addEventListener("dragstart", (event) => {
		dragging = { kind, id };
		event.dataTransfer?.setData("text/plain", id);
	});
	element.addEventListener("dragend", () => {
		dragging = undefined;
	});
}

function historyNodes(nodes, depth, inFolder, foldersAvailable) {
	return nodes.flatMap((node) => {
		if (node.kind === "folder") {
			const key = `folder:${node.id}`;
			const expanded = state.open.has(key) || Boolean(query());
			const element = row({
				key,
				lead: h(
					"button",
					{
						type: "button",
						class: "t-icon-btn lib-twisty",
						"aria-expanded": expanded ? "true" : "false",
						"aria-label": `${expanded ? "Collapse" : "Expand"} ${node.title}`,
						"data-key": `${key}:twisty`,
						onclick: () => {
							if (expanded) state.open.delete(key);
							else state.open.add(key);
							persist();
							renderPanel();
						},
					},
					icon(expanded ? "folder-open" : "folder", { size: "sm" }),
				),
				title: node.title,
				sub: node.city
					? `${plural(countSessions(node.children), "chat")} · city`
					: plural(countSessions(node.children), "chat"),
				actions: node.city
					? []
					: [
							menuButton(
								`Folder actions for ${node.title}`,
								[
									{
										label: "New subfolder…",
										icon: "folder",
										run: () => act("newFolder", { id: node.id }),
									},
									{
										label: "Rename…",
										icon: "edit",
										run: () => act("renameFolder", { id: node.id }),
									},
									{
										label: "Delete folder…",
										icon: "trash",
										danger: true,
										run: () => act("deleteFolder", { id: node.id }),
									},
								],
								`more:${key}`,
							),
						],
				attrs: {
					"data-depth": depth || undefined,
					style: depth ? { "--depth": depth } : undefined,
				},
			});
			element.classList.add("is-folder");
			// A city's group is not a chat folder: nothing is filed in or out of it.
			if (!node.city) {
				draggable(element, "folder", node.id);
				dropTarget(element, node.id);
			}
			return [
				element,
				...(expanded
					? historyNodes(
							node.children,
							depth + 1,
							!node.city,
							foldersAvailable && !node.city,
						)
					: []),
			];
		}
		const meta = [
			node.sideChat ? "Side chat" : "",
			node.fork ? "Fork" : "",
			node.mode ?? "",
			node.model ? modelName(node.model) : "",
			node.updatedAt ? timeAgo(node.updatedAt) : "",
		]
			.filter(Boolean)
			.join(" · ");
		const element = row({
			key: `session:${node.id}`,
			tone: node.interrupted ? "attn" : undefined,
			lead: node.interrupted
				? dot("waiting", "Interrupted")
				: icon(node.sideChat ? "chat" : node.fork ? "fork" : "chat", {
						size: "sm",
					}),
			title: node.title,
			titleAction: () => act("openConversation", { id: node.id }),
			sub: `${node.interrupted ? "Interrupted · " : ""}${meta}${node.messages !== undefined ? ` · ${plural(node.messages, "message")}` : ""}`,
			actions: [
				node.interrupted
					? button("Resume", () => act("resumeConversation", { id: node.id }), {
							kind: "t-ghost",
							key: `resume:${node.id}`,
						})
					: null,
				menuButton(
					`Actions for ${node.title}`,
					[
						{
							label: "Open",
							icon: "chat",
							run: () => act("openConversation", { id: node.id }),
						},
						{
							label: "Rename…",
							icon: "edit",
							run: () => act("renameConversation", { id: node.id }),
						},
						{
							label: "Fork",
							icon: "fork",
							run: () => act("forkConversation", { id: node.id }),
						},
						node.interrupted
							? {
									label: "Resume interrupted run",
									icon: "play",
									run: () => act("resumeConversation", { id: node.id }),
								}
							: null,
						{
							label: "Export as Markdown",
							icon: "export",
							...allowedHere("exportConversation"),
							run: () => act("exportConversation", { id: node.id }),
						},
						inFolder && foldersAvailable
							? {
									label: "Move to root",
									icon: "folder",
									run: () => act("moveConversationToRoot", { id: node.id }),
								}
							: null,
						{
							label: "Delete…",
							icon: "trash",
							danger: true,
							run: () => act("deleteConversation", { id: node.id }),
						},
					],
					`more:session:${node.id}`,
				),
			].filter(Boolean),
			attrs: {
				"data-depth": depth || undefined,
				style: depth ? { "--depth": depth } : undefined,
			},
		});
		if (foldersAvailable) draggable(element, "session", node.id);
		return [
			element,
			...historyNodes(
				node.children ?? [],
				depth + 1,
				inFolder,
				foldersAvailable,
			),
		];
	});
}

function countSessions(nodes) {
	return nodes.reduce(
		(sum, node) =>
			sum +
			(node.kind === "session" ? 1 : 0) +
			countSessions(node.children ?? []),
		0,
	);
}

function renderHistory(data) {
	if (!data.roots.length)
		return [
			empty(
				data.query
					? `No conversation matches “${data.query}”.`
					: "No conversations yet. Chats you start appear here, newest first.",
				data.query
					? button("Clear search", () => setQuery(""), { kind: "t-ghost" })
					: null,
			),
		];
	// Folders stay together at the top; the chats outside them are grouped by when they
	// were last active. A search shows one flat list of matches instead.
	const parts = data.query
		? historyNodes(data.roots, 0, false, data.foldersAvailable)
		: (() => {
				const { folders, groups } = groupHistory(data.roots);
				return [
					...historyNodes(folders, 0, false, data.foldersAvailable),
					...groups.flatMap((group) => [
						h("h3", {
							class: "lib-group-title lib-date-heading",
							text: group.label,
						}),
						...historyNodes(group.nodes, 0, false, data.foldersAvailable),
					]),
				];
			})();
	const list = h("div", { class: "lib-list lib-history" }, parts);
	if (data.foldersAvailable) dropTarget(list, undefined);
	return [
		h("p", {
			class: "lib-summary",
			text: data.query
				? `${plural(countSessions(data.roots), "conversation")} matching “${data.query}”`
				: `${plural(countSessions(data.roots), "conversation")}${data.foldersAvailable ? " · drag chats onto a folder to file them" : ""}`,
		}),
		list,
	];
}

/* ---------- feedback ---------- */

// Kept here so a redraw of the panel never loses what someone has typed or attached.
const feedback = { text: "", files: [], sending: false, error: "" };

function fileSize(bytes) {
	return bytes >= 1048576
		? `${(bytes / 1048576).toFixed(1)} MB`
		: `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function readAsBase64(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

async function addFeedbackFiles(list, limits) {
	feedback.error = "";
	for (const file of list) {
		const total = feedback.files.reduce((sum, item) => sum + item.size, 0);
		if (feedback.files.length >= limits.maxFiles)
			feedback.error = `You can attach up to ${limits.maxFiles} files.`;
		else if (file.size > limits.maxFileBytes)
			feedback.error = `${file.name} is over ${fileSize(limits.maxFileBytes)}.`;
		else if (total + file.size > limits.maxTotalBytes)
			feedback.error = `Files can total at most ${fileSize(limits.maxTotalBytes)}.`;
		else
			feedback.files.push({
				name: file.name || "pasted-image.png",
				contentType: file.type || "application/octet-stream",
				size: file.size,
				base64: await readAsBase64(file),
			});
	}
	renderPanel();
}

/* ---------- Memory ---------- */

// Rules whose full text is open (a click on a clipped line).
const openRules = new Set();

function memoryRow(entry, buttons) {
	const where = entry.scope === "project" ? "This project" : "Everywhere";
	const seen = entry.seen > 1 ? ` · noticed ${entry.seen}×` : "";
	const open = openRules.has(entry.id);
	return h(
		"div",
		{ class: "lib-row mem-rule" },
		h(
			"div",
			{ class: "lib-row-main mem-rule-main" },
			h("button", {
				type: "button",
				class: `mem-rule-text${open ? " open" : ""}`,
				text: entry.text,
				title: open ? `${where}${seen}` : `${entry.text}\n${where}${seen}`,
				"aria-expanded": String(open),
				onclick: () => {
					if (open) openRules.delete(entry.id);
					else openRules.add(entry.id);
					renderPanel();
				},
			}),
			h("span", {
				class: "mem-rule-where",
				text: entry.scope === "project" ? "Project" : "",
			}),
		),
		h("div", { class: "lib-row-actions" }, buttons),
	);
}

function renderMemory(data) {
	const rule = (action, entry) => () => act(action, { id: entry.id });
	const out = [];
	if (!data.allowed) {
		out.push(
			section(
				"Suggested memory",
				undefined,
				undefined,
				h(
					"div",
					{
						class: "mem-intro",
						title:
							"Your administrator decides whether HitchQuill may suggest what to remember.",
					},
					icon("shield"),
					h("span", {
						text: "Turned off by your organisation. Rules you write still work.",
					}),
				),
			),
		);
	} else {
		out.push(
			section(
				"Suggested memory",
				undefined,
				undefined,
				h(
					"div",
					{
						class: "mem-intro",
						title:
							"Reads only your own messages, from chats left idle. Passwords, keys and personal details are filtered out.",
					},
					h("span", {
						text: data.enabled
							? "Suggests rules from your idle chats. Nothing is used until you accept it."
							: "Off. Turn on to get rules suggested from your idle chats.",
					}),
					toggle(
						data.enabled,
						"Let HitchQuill suggest what to remember",
						(next) => act("memorySetLearning", { value: next }),
						"memory-learning",
					),
				),
			),
		);
		if (data.enabled) {
			out.push(
				section(
					"Waiting for you",
					data.suggestions.length || undefined,
					undefined,
					data.suggestions.length
						? h(
								"div",
								{ class: "lib-list" },
								data.suggestions.map((entry) =>
									memoryRow(entry, [
										button("Accept", rule("memoryAccept", entry), {
											kind: "t-primary",
											key: `memory-accept-${entry.id}`,
										}),
										button("Edit", rule("memoryEdit", entry), {
											kind: "t-ghost",
											key: `memory-edit-${entry.id}`,
										}),
										button("Dismiss", rule("memoryDismiss", entry), {
											kind: "t-ghost",
											key: `memory-dismiss-${entry.id}`,
											title: "Do not use it, and do not suggest it again",
										}),
									]),
								),
							)
						: h("p", {
								class: "mem-empty",
								text: "Nothing waiting.",
							}),
				),
			);
			out.push(
				section(
					"Rules HitchQuill learned",
					data.accepted.length || undefined,
					undefined,
					data.accepted.length
						? h(
								"div",
								{ class: "lib-list" },
								data.accepted.map((entry) =>
									memoryRow(entry, [
										entry.scope === "personal"
											? button(
													"Move to my memory",
													rule("memoryPromote", entry),
													{
														kind: "t-ghost",
														key: `memory-promote-${entry.id}`,
														title: "Keep it as a rule you wrote",
													},
												)
											: null,
										button("Forget", rule("memoryForget", entry), {
											kind: "t-ghost",
											key: `memory-forget-${entry.id}`,
										}),
									]),
								),
							)
						: h("p", {
								class: "mem-empty",
								text: "None yet.",
							}),
				),
			);
		}
	}
	const used = Math.min(100, (data.own.chars / data.own.limit) * 100);
	out.push(
		section(
			"Your memory",
			undefined,
			[
				button("Edit", () => act("memoryOpenOwn"), {
					key: "memory-own",
					title: "Write rules HitchQuill should follow in every chat",
				}),
			],
			h(
				"div",
				{ class: "lib-list" },
				h(
					"div",
					{ class: "lib-row" },
					h(
						"div",
						{ class: "lib-row-main" },
						h("div", { class: "lib-row-title", text: "Rules you wrote" }),
						h("div", {
							class: "lib-row-sub",
							text: `${data.own.rules} ${data.own.rules === 1 ? "rule" : "rules"} · ${data.own.chars.toLocaleString("en-US")} of ${data.own.limit.toLocaleString("en-US")} characters HitchQuill reads each turn`,
						}),
						h(
							"div",
							{ class: "mem-meter", "aria-hidden": "true" },
							h("i", { style: { width: `${used}%` } }),
						),
					),
				),
			),
		),
	);
	if (data.allowed && data.enabled)
		out.push(
			section(
				"Reset",
				undefined,
				undefined,
				h(
					"div",
					{ class: "lib-list" },
					h(
						"div",
						{ class: "lib-row" },
						h(
							"div",
							{ class: "lib-row-main" },
							h("div", {
								class: "lib-row-title",
								text: "Forget everything HitchQuill learned",
							}),
							h("div", {
								class: "lib-row-sub",
								text: "Removes every suggestion and every rule you accepted. Rules you wrote yourself are not touched.",
							}),
						),
						h(
							"div",
							{ class: "lib-row-actions" },
							button("Forget…", () => act("memoryForgetAll"), {
								kind: "t-ghost mem-danger",
								key: "memory-forget-all",
							}),
						),
					),
				),
			),
		);
	return out;
}

function renderNotifications(data) {
	const set = (field, value) => act("setNotification", { field, value });
	const row = (key, title, detail) =>
		h(
			"div",
			{ class: "lib-row" },
			h(
				"div",
				{ class: "lib-row-main" },
				h("div", { class: "lib-row-title", text: title }),
				h("div", { class: "lib-row-sub", text: detail }),
			),
			h(
				"div",
				{ class: "lib-row-actions" },
				toggle(
					data.events[key] && data.style !== "off",
					title,
					(next) => set(key, next),
					`notify-${key}`,
				),
			),
		);
	return [
		section(
			"Notifications",
			undefined,
			[
				button("Send a test", () => act("testNotification"), {
					kind: "t-ghost",
					key: "notify-test",
					title: "Show a desktop notification now",
				}),
			],
			h("p", {
				class: "lib-row-sub",
				text: "HitchQuill tells you when a chat finishes, fails or needs you. On a Mac these appear in Notification Center; clicking one opens the chat.",
			}),
			segmented(
				"How HitchQuill tells you",
				[
					["quiet", "Desktop when away"],
					["popups", "Pop-ups in the app"],
					["off", "Off"],
				],
				data.style,
				(value) => set("style", value),
				"notify-style",
			),
			h("p", {
				class: "lib-row-sub",
				text:
					data.style === "off"
						? "All messages are off. The tab marker and “need you” count still show."
						: data.style === "popups"
							? "Pop-up toasts inside the app, while you are away or looking elsewhere."
							: "A short status bar message while the window is in front, and a desktop notification while it is in the background.",
			}),
		),
		section(
			"Tell me when",
			undefined,
			undefined,
			row(
				"finished",
				"A chat finishes",
				"A chat or cloud task completes its work.",
			),
			row(
				"needs",
				"A chat needs me",
				"An approval, a question or a plan to review.",
			),
			row(
				"failed",
				"Something fails",
				"A chat or cloud task stops with an error.",
			),
		),
	];
}

/** Library → Scheduled settings and Orchestration settings: the app's
 * defaults for new scheduled tasks and orchestrations, and how they behave. */
function renderAutomation(data, which) {
	const set = (field, value) => act("setAutomation", { field, value });
	const scheduled = data.scheduled ?? {};
	const orchestrations = data.orchestrations ?? {};
	const models = data.models ?? [];
	const dropdown = (field, value, options, label) =>
		h(
			"select",
			{
				class: "lib-input lib-auto-select",
				"aria-label": label,
				"data-key": `auto-${field}`,
				onchange: (event) => set(field, event.target.value),
			},
			options.map(([id, text]) =>
				h("option", {
					value: String(id),
					text,
					selected: String(id) === String(value),
				}),
			),
		);
	const modelOptions = (none) => [
		["", none],
		...models.map((model) => [model.id, model.label || model.id]),
	];
	const row = (title, detail, control) =>
		h(
			"div",
			{ class: "lib-row" },
			h(
				"div",
				{ class: "lib-row-main" },
				h("div", { class: "lib-row-title", text: title }),
				h("div", { class: "lib-row-sub", text: detail }),
			),
			h("div", { class: "lib-row-actions" }, control),
		);
	const amountInput = (field, value, label) =>
		h("input", {
			class: "lib-input lib-auto-amount",
			type: "number",
			min: "0",
			step: "1",
			inputmode: "numeric",
			placeholder: "No limit",
			"aria-label": label,
			"data-key": `auto-${field}`,
			value: value ? String(value) : "",
			onchange: (event) =>
				set(field, Math.max(0, Math.round(Number(event.target.value) || 0))),
		});
	const sections = {
		scheduled: section(
			"Scheduled tasks",
			undefined,
			undefined,
			row(
				"Where new tasks run",
				data.cloud
					? "A task can still be moved on its own page."
					: "Cloud tasks need a team server; new tasks run on this computer.",
				segmented(
					"Where new tasks run",
					[
						["computer", "This computer"],
						["cloud", "Cloud"],
					],
					data.cloud ? scheduled.place : "computer",
					(value) => set("scheduled.place", value),
					"auto-place",
				),
			),
			row(
				"Model for new tasks",
				"Use a cheaper model for routine overnight work. Each task can change it.",
				dropdown(
					"scheduled.model",
					scheduled.model ?? "",
					modelOptions("Same as chats"),
					"Model for new tasks",
				),
			),
			row(
				"Runs missed while this computer was off",
				scheduled.missed === "skip"
					? "Skipped and noted in the task's history."
					: scheduled.missed === "ask"
						? "Skipped, and you are told so you can run it yourself."
						: "The latest missed run starts once when the computer is back.",
				segmented(
					"Missed runs",
					[
						["once", "Run once"],
						["skip", "Skip"],
						["ask", "Ask me"],
					],
					scheduled.missed ?? "once",
					(value) => set("scheduled.missed", value),
					"auto-missed",
				),
			),
			row(
				"Pause a task when it costs more than",
				"In dollars. The task pauses itself and tells you; resume it on its page.",
				h(
					"div",
					{ class: "lib-auto-pair" },
					amountInput(
						"scheduled.costLimitUsd",
						scheduled.costLimitUsd,
						"Cost limit in dollars",
					),
					dropdown(
						"scheduled.costWindow",
						scheduled.costWindow ?? "30d",
						[
							["7d", "in 7 days"],
							["30d", "in 30 days"],
						],
						"Over how many days",
					),
				),
			),
			row(
				"Tell me about runs",
				"For new tasks and tasks that never chose. Each task can change it.",
				dropdown(
					"scheduled.notify",
					scheduled.notify ?? "failures",
					[
						["failures", "When one fails"],
						["changes", "When the result changes"],
						["always", "Every run"],
						["never", "Never"],
					],
					"Tell me about runs",
				),
			),
			row(
				"Run history kept on this computer",
				"Per task. Cloud runs stay on the server, all of them.",
				dropdown(
					"scheduled.keepRuns",
					scheduled.keepRuns ?? 30,
					[
						[30, "30 runs"],
						[100, "100 runs"],
						[500, "500 runs"],
						[2000, "2,000 runs"],
					],
					"Run history kept",
				),
			),
		),
		orchestrations: section(
			"Orchestrations",
			undefined,
			undefined,
			row(
				"Step models",
				"Which model each step runs on, for new orchestrations.",
				h(
					"div",
					{ class: "lib-auto-pair" },
					dropdown(
						"orchestrations.stepModels",
						orchestrations.stepModels ?? "parent-picks",
						[
							["parent-picks", "Orchestrator picks per step"],
							["same", "Same as the orchestrator"],
							["fixed", "One model for every step"],
						],
						"Step models",
					),
					orchestrations.stepModels === "fixed"
						? dropdown(
								"orchestrations.stepModel",
								orchestrations.stepModel ?? "",
								modelOptions("The orchestrator's model"),
								"Model for every step",
							)
						: null,
				),
			),
			row(
				"Most steps running at once",
				"More wait their turn, so a big plan doesn't take over this computer or the budget.",
				dropdown(
					"orchestrations.maxParallel",
					orchestrations.maxParallel ?? 0,
					[
						[0, "No limit"],
						[1, "1 at a time"],
						[2, "2"],
						[3, "3"],
						[4, "4"],
						[6, "6"],
						[8, "8"],
					],
					"Most steps running at once",
				),
			),
			row(
				"When a step fails",
				orchestrations.onFailure === "stop"
					? "The whole orchestration stops; running steps are cancelled."
					: orchestrations.onFailure === "ask"
						? "The orchestrator asks you what to do before going on."
						: "The orchestrator decides: retry, work around it, or carry on.",
				segmented(
					"When a step fails",
					[
						["continue", "Keep going"],
						["ask", "Ask me"],
						["stop", "Stop"],
					],
					orchestrations.onFailure ?? "continue",
					(value) => set("orchestrations.onFailure", value),
					"auto-failure",
				),
			),
			row(
				"Approvals inside steps",
				"What new orchestrations start with. The form can still change it.",
				dropdown(
					"orchestrations.approvals",
					orchestrations.approvals ?? "review",
					[
						["review", "Review each action"],
						["acceptEdits", "Accept edits"],
						["sandbox", "Auto-review / sandbox"],
						["allowlist", "Allowlist"],
					],
					"Approvals inside steps",
				),
			),
			row(
				"Leave finished orchestrations off the list after",
				"One that failed and still needs you stays.",
				dropdown(
					"orchestrations.archiveDays",
					orchestrations.archiveDays ?? 0,
					[
						[0, "Never"],
						[7, "7 days"],
						[30, "30 days"],
						[90, "90 days"],
					],
					"Leave finished orchestrations off the list after",
				),
			),
		),
	};
	return [sections[which]];
}

function feedbackForm(data) {
	const input = h("input", {
		type: "file",
		multiple: "",
		hidden: "",
		"aria-label": "Attach files",
		onchange: (event) => {
			void addFeedbackFiles([...event.target.files], data);
			event.target.value = "";
		},
	});
	const box = h("textarea", {
		class: "lib-input lib-feedback-text",
		rows: "8",
		maxlength: "4000",
		placeholder:
			"What works, what doesn't, or what you wish HitchQuill could do. You can paste or drop screenshots here.",
		"aria-label": "Your feedback",
		value: feedback.text,
		oninput: (event) => {
			feedback.text = event.target.value;
			const sendButton = document.getElementById("feedback-send");
			if (sendButton)
				sendButton.disabled = !feedback.text.trim() || feedback.sending;
		},
		onpaste: (event) => {
			const files = [...(event.clipboardData?.files ?? [])];
			if (files.length) {
				event.preventDefault();
				void addFeedbackFiles(files, data);
			}
		},
		ondragover: (event) => event.preventDefault(),
		ondrop: (event) => {
			const files = [...(event.dataTransfer?.files ?? [])];
			if (files.length) {
				event.preventDefault();
				void addFeedbackFiles(files, data);
			}
		},
	});
	box.value = feedback.text;
	return h(
		"div",
		{ class: "lib-feedback" },
		h("p", {
			class: "lib-faint",
			text: "Tell the HitchQuill team what to improve. Only what you write and attach here is sent, never your chats.",
		}),
		box,
		h(
			"div",
			{ class: "lib-feedback-files" },
			feedback.files.map((file, index) =>
				h(
					"div",
					{ class: "lib-feedback-file" },
					h("span", { text: file.name, title: file.name }),
					h("span", { class: "lib-faint", text: fileSize(file.size) }),
					button(
						"Remove",
						() => {
							feedback.files.splice(index, 1);
							feedback.error = "";
							redrawFeedback();
						},
						{ kind: "t-ghost", key: `feedback-remove:${index}` },
					),
				),
			),
		),
		feedback.error
			? h("p", { class: "lib-error", role: "alert", text: feedback.error })
			: null,
		h(
			"div",
			{ class: "lib-feedback-actions" },
			button("Attach files…", () => input.click(), {
				kind: "t-ghost",
				iconName: "upload",
				key: "feedback-attach",
				disabled: feedback.files.length >= data.maxFiles,
				title: `Up to ${data.maxFiles} images or files, ${fileSize(data.maxFileBytes)} each`,
			}),
			input,
		),
	);
}

/** The Send feedback dialog; the form's text and files live in `feedback`. */
let feedbackDialog;
let feedbackLimits;

function redrawFeedback() {
	renderPanel();
	feedbackDialog?.render();
}

function closeFeedbackDialog() {
	feedbackDialog?.close();
}

function openFeedbackDialog() {
	if (feedbackDialog || !feedbackLimits) return;
	const previouslyFocused = document.activeElement;
	const backdrop = h("div", { class: "budget-backdrop" });
	const dialog = h("div", {
		class: "budget-dialog lib-feedback-dialog",
		role: "dialog",
		"aria-modal": "true",
		"aria-labelledby": "feedback-dialog-title",
	});
	backdrop.append(dialog);
	const send = () => {
		const text = feedback.text.trim();
		if (!text || feedback.sending) return;
		feedback.sending = true;
		feedback.error = "";
		redrawFeedback();
		act("sendFeedback", {
			text,
			files: feedback.files.map(({ name, contentType, base64 }) => ({
				name,
				contentType,
				base64,
			})),
		});
	};
	const onKey = (event) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			event.preventDefault();
			if (!feedback.sending) closeFeedbackDialog();
		} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			send();
		}
	};
	const handle = {
		render() {
			const hadFocus = dialog.contains(document.activeElement);
			dialog.replaceChildren(
				h("h2", { id: "feedback-dialog-title", text: "Send feedback" }),
				feedbackForm(feedbackLimits),
				h(
					"div",
					{ class: "budget-foot" },
					button("Cancel", () => closeFeedbackDialog(), {
						kind: "t-ghost",
						key: "feedback-cancel",
						disabled: feedback.sending,
					}),
					button(feedback.sending ? "Sending…" : "Send", send, {
						kind: "t-primary",
						key: "feedback-send",
						disabled: !feedback.text.trim() || feedback.sending,
						attrs: { id: "feedback-send" },
					}),
				),
			);
			if (!hadFocus) dialog.querySelector("textarea")?.focus();
		},
		close() {
			backdrop.remove();
			document.removeEventListener("keydown", onKey, true);
			feedbackDialog = undefined;
			if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
		},
	};
	backdrop.addEventListener("mousedown", (event) => {
		if (event.target === backdrop && !feedback.sending) closeFeedbackDialog();
	});
	document.addEventListener("keydown", onKey, true);
	feedbackDialog = handle;
	document.body.append(backdrop);
	handle.render();
}

/** Answers being written to feedback already sent. They live here, not in the
 * DOM, so a refresh of the list does not lose what someone has typed. */
const feedbackReplies = {
	/** The item whose answer box is open. */
	openId: undefined,
	/** Unsent text by item id. */
	drafts: new Map(),
	/** The item being sent. */
	sendingId: undefined,
};

function sendFeedbackReply(id) {
	const text = (feedbackReplies.drafts.get(id) ?? "").trim();
	if (!text || feedbackReplies.sendingId) return;
	feedbackReplies.sendingId = id;
	renderPanel();
	act("replyFeedback", { id, text });
}

function feedbackReplyBox(item) {
	const draft = feedbackReplies.drafts.get(item.id) ?? "";
	const sending = feedbackReplies.sendingId === item.id;
	if (feedbackReplies.openId !== item.id)
		return h(
			"div",
			{ class: "lib-feedback-actions" },
			button(
				item.replies?.length ? "Reply" : "Add more info",
				() => {
					feedbackReplies.openId = item.id;
					renderPanel();
					focusKey(`feedback-reply-text:${item.id}`);
				},
				{ kind: "t-ghost", key: `feedback-reply-open:${item.id}` },
			),
		);
	const box = h("textarea", {
		class: "lib-input lib-feedback-text",
		rows: "4",
		maxlength: "4000",
		placeholder: item.replies?.length
			? "Write a reply to the team"
			: "Add more detail to this feedback",
		"aria-label": "Your reply",
		"data-key": `feedback-reply-text:${item.id}`,
		disabled: sending,
		oninput: (event) => {
			feedbackReplies.drafts.set(item.id, event.target.value);
			const sendButton = document.getElementById(
				`feedback-reply-send:${item.id}`,
			);
			if (sendButton) sendButton.disabled = !event.target.value.trim();
		},
		onkeydown: (event) => {
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				sendFeedbackReply(item.id);
			}
		},
	});
	box.value = draft;
	return h(
		"div",
		{ class: "lib-myfeedback-compose" },
		box,
		h(
			"div",
			{ class: "lib-feedback-actions" },
			button(
				"Cancel",
				() => {
					feedbackReplies.openId = undefined;
					renderPanel();
				},
				{
					kind: "t-ghost",
					key: `feedback-reply-cancel:${item.id}`,
					disabled: sending,
				},
			),
			button(sending ? "Sending…" : "Send", () => sendFeedbackReply(item.id), {
				kind: "t-primary",
				key: `feedback-reply-send:${item.id}`,
				disabled: !draft.trim() || sending,
				attrs: { id: `feedback-reply-send:${item.id}` },
			}),
		),
	);
}

const FEEDBACK_STATUS_LABELS = {
	open: "Open",
	in_progress: "In progress",
	resolved: "Resolved",
	wont_fix: "Won't fix",
};

function renderFeedback(data) {
	if (!data.signedIn)
		return h("p", {
			class: "lib-empty",
			text: "Sign in to HitchQuill first, then you can send feedback and see the replies here.",
		});
	feedbackLimits = data;
	const items = data.items ?? [];
	return h(
		"div",
		{ class: "lib-myfeedback" },
		h("p", {
			class: "lib-faint",
			text: "What you've sent the HitchQuill team, and what they replied. Only what you write and attach is sent, never your chats.",
		}),
		data.error ? h("p", { class: "lib-error", text: data.error }) : null,
		!data.error && !items.length
			? h("p", {
					class: "lib-empty",
					text: "Nothing sent yet. Press Send feedback to tell the team what to improve.",
				})
			: null,
		items.map((item) =>
			h(
				"article",
				{ class: "lib-myfeedback-item", key: `myfeedback:${item.id}` },
				h(
					"div",
					{ class: "lib-myfeedback-head" },
					h("span", {
						class: "lib-myfeedback-status",
						"data-status": item.status,
						text: FEEDBACK_STATUS_LABELS[item.status] ?? item.status,
					}),
					h("span", {
						class: "lib-faint",
						text: new Date(item.createdAt).toLocaleString(),
					}),
				),
				h("p", { class: "lib-myfeedback-text", text: item.text }),
				item.attachments?.length
					? h("p", {
							class: "lib-faint",
							text: item.attachments.map((file) => file.name).join(", "),
						})
					: null,
				item.replies?.length
					? h(
							"div",
							{ class: "lib-myfeedback-replies" },
							item.replies.map((reply) =>
								h(
									"div",
									{
										class: "lib-myfeedback-reply",
										"data-author": reply.author ?? "team",
									},
									h("span", {
										class: "lib-faint",
										text: `${reply.author === "user" ? "You" : (reply.name ?? "HitchQuill team")} · ${new Date(reply.createdAt).toLocaleString()}`,
									}),
									h("p", { text: reply.text }),
								),
							),
						)
					: h("p", {
							class: "lib-faint",
							text: "No reply yet.",
						}),
				feedbackReplyBox(item),
			),
		),
	);
}

/* ---------- Scheduled ---------- */

// The editor's state lives here, not in the DOM, so the screen can redraw
// (a run finishing, a refresh) without losing what someone has typed.
const sched = {
	/** The task the app's Scheduled screen has open, by id. */
	detail: undefined,
	/** A task whose form the agent asked to open, until its data is here. */
	editWanted: undefined,
	/** The form being edited; null when the editor is closed. */
	form: null,
	/** The schedule the task had when editing started (keeps its anchor). */
	previous: undefined,
	errors: {},
	saving: false,
	/** The tab data when Save was pressed; the next data is the answer. */
	awaiting: undefined,
	/** The host's refusal of the last save, shown inside the editor. */
	saveError: "",
	/** Where focus goes when the editor closes. */
	returnKey: "sched-new",
	/** Secrets and sign-ins being changed (cloud tasks). */
	access: emptyAccess(),
	/** A .env file read, waiting for the person to confirm its names. */
	dotenv: null,
	/** The person typed a name: it stops following the prompt. */
	nameEdited: false,
	/** "More options" is open. */
	moreOpen: false,
	/** The time zone picker is shown (it is when the task's zone differs). */
	zoneOpen: false,
};

/**
 * A card's action the host is still carrying out, by task id: its button says
 * "Pausing…" (and so on) from the click until the tab data that follows the
 * host's answer, so the card never shows the old state as if nothing
 * happened. `seen` counts the tab data that had come when it was sent.
 */
const schedPending = new Map();
/** Why a card's last action failed, by task id, shown on the card. */
const schedFailures = new Map();
let schedOpCount = 0;
let schedDataCount = 0;

/** What a pending action's button says, and what failed when it does. */
const SCHED_ACTION_WORDS = {
	scheduledRunNow: { busy: "Starting…", failed: "Could not start it" },
	pause: { busy: "Pausing…", failed: "Could not pause it" },
	resume: { busy: "Resuming…", failed: "Could not resume it" },
	scheduledDelete: { busy: "Deleting…", failed: "Could not delete it" },
	scheduledStop: { busy: "Stopping…", failed: "Could not stop it" },
	scheduledNewWebhook: {
		busy: "Making a link…",
		failed: "Could not make a link",
	},
	scheduledCopyTemplate: { busy: "Copying…", failed: "Could not copy it" },
};

function schedAct(task, action, fields = {}, word = action) {
	if (schedPending.has(task.id)) return;
	schedOpCount += 1;
	const opId = `sched-${schedOpCount}`;
	schedFailures.delete(task.id);
	schedPending.set(task.id, {
		opId,
		word,
		seen: schedDataCount,
		done: false,
		timer: undefined,
	});
	act(action, { id: task.id, opId, ...fields });
	renderPanel();
}

/** The host is done with a card's action: a failure shows on the card at
 * once; success waits for the tab data it causes (or a few seconds). */
function schedActionDone(opId, error) {
	for (const [taskId, entry] of schedPending) {
		if (entry.opId !== opId) continue;
		if (error || schedDataCount > entry.seen) {
			schedPending.delete(taskId);
			if (error)
				schedFailures.set(
					taskId,
					`${SCHED_ACTION_WORDS[entry.word]?.failed ?? "That did not work"}: ${error}`,
				);
		} else {
			entry.done = true;
			entry.timer = setTimeout(() => {
				if (schedPending.get(taskId) === entry) {
					schedPending.delete(taskId);
					if (state.tab === "scheduled") renderPanel();
				}
			}, 8_000);
		}
		if (state.tab === "scheduled") renderPanel();
		return;
	}
}

/** New tab data: actions the host has finished are now shown as done. */
function schedDataArrived() {
	schedDataCount += 1;
	for (const [taskId, entry] of schedPending)
		if (entry.done) {
			clearTimeout(entry.timer);
			schedPending.delete(taskId);
		}
}

function focusKey(key) {
	queueMicrotask(() =>
		[...app.querySelectorAll("[data-key]")]
			.find((element) => element.dataset.key === key)
			?.focus(),
	);
}

function scheduledContext() {
	const data = state.data.scheduled ?? {};
	return {
		folders: data.folders ?? [],
		canCloud: data.canCloud !== false,
		cloudUnavailable: data.cloudUnavailable,
		timezone: data.timezone || "UTC",
		sandboxAvailable: data.sandboxAvailable !== false,
		models: data.models ?? [],
		modelEfforts: data.modelEfforts ?? {},
		chats: data.chats ?? [],
		chatFolders: data.chatFolders ?? [],
		draftFiles: data.draftFiles,
	};
}

/** Opens the form the agent asked for, once the tab has the task. */
function openWantedScheduled() {
	const id = sched.editWanted;
	const task = id
		? (state.data.scheduled?.tasks ?? []).find((entry) => entry.id === id)
		: undefined;
	if (!task) return;
	sched.editWanted = undefined;
	if (state.tab !== "scheduled") {
		state.tab = "scheduled";
		persist();
		renderShell();
	}
	openScheduledEditor(task);
	// It is opened for what only the form sets: files, secrets, sign-ins.
	sched.moreOpen = true;
	renderPanel();
}

function openScheduledEditor(task, template) {
	const context = scheduledContext();
	const defaults = { timezone: context.timezone, folders: context.folders };
	sched.form = task
		? formFromTask(task, context)
		: template
			? formFromTemplate(template, defaults)
			: emptyForm(defaults);
	sched.previous = task?.schedule;
	sched.access = accessFromTask(task);
	sched.dotenv = null;
	sched.keptFilesText = task?.filesText;
	sched.errors = {};
	sched.saving = false;
	sched.saveError = "";
	sched.returnKey = task ? `sched-edit:${task.id}` : "sched-new";
	sched.nameEdited = Boolean(task || template);
	sched.moreOpen = false;
	sched.zoneOpen = false;
	renderPanel();
	focusKey(task ? "sched-name" : "sched-prompt");
}

function closeScheduledEditor() {
	if (scheduledContext().draftFiles) act("scheduledClearFiles", {});
	sched.form = null;
	sched.errors = {};
	sched.saving = false;
	sched.saveError = "";
	renderPanel();
	focusKey(sched.returnKey);
}

function saveScheduled(runAfter = false) {
	if (!sched.form || sched.saving) return;
	sched.form.runAfterSave = runAfter;
	const context = scheduledContext();
	sched.errors = validateForm(sched.form, context);
	if (sched.form.place === "cloud") {
		const access = accessProblems(sched.access);
		if (access.set || access.signins || Object.keys(access.rows).length)
			sched.errors.access =
				access.set ||
				access.signins ||
				"Fix the secrets marked below, or remove those rows.";
	}
	sched.saveError = "";
	const first = Object.keys(sched.errors)[0];
	if (first) {
		renderPanel();
		focusKey(
			{
				interval:
					intervalPick(sched.form) === "custom"
						? "sched-interval-count"
						: "sched-every:30",
				window: "sched-window-from",
				days: "sched-day:1",
				place: "sched-place:computer",
				access: "sched-access",
			}[first] ?? `sched-${first}`,
		);
		return;
	}
	sched.saving = true;
	sched.awaiting = state.data.scheduled;
	const payload = formToPayload(sched.form, new Date(), sched.previous);
	const change =
		sched.form.place === "cloud" ? accessPayload(sched.access) : undefined;
	if (change) payload.access = change;
	// Files picked in this form (and not removed) are what it saves with.
	const picked = context.draftFiles;
	if (
		payload.place === "cloud" &&
		picked &&
		picked.key === (sched.form.id || "new")
	)
		payload.files = "chosen";
	act("scheduledSave", { form: payload });
	renderPanel();
}

/** The host answered the last Save by sending the tab data again. */
function settleScheduledSave(data) {
	if (!sched.saving || data === sched.awaiting) return;
	sched.saving = false;
	if (data.error) sched.saveError = data.error;
	else {
		sched.form = null;
		// The values were in this page only until the host had them.
		sched.access = emptyAccess();
		focusKey(sched.returnKey);
	}
}

function schedField(label, control, { id, hint, error } = {}) {
	return h(
		"div",
		{ class: "lib-field" },
		h("label", { class: "lib-field-label", for: id, text: label }),
		control,
		hint
			? h("p", { class: "lib-field-hint", id: `${id}-hint`, text: hint })
			: null,
		schedFieldError(error, id),
	);
}

function schedFieldError(error, id) {
	return h("p", {
		class: "lib-field-error",
		id: `${id}-error`,
		role: "alert",
		text: error ?? "",
	});
}

/** Records a change to the form and drops that field's old complaint. */
function schedSet(field, value, errorFields = [field]) {
	sched.form[field] = value;
	for (const name of errorFields) {
		if (!sched.errors[name]) continue;
		delete sched.errors[name];
		const message = document.getElementById(`sched-${name}-error`);
		if (message) message.textContent = "";
		document.getElementById(`sched-${name}`)?.removeAttribute("aria-invalid");
		document
			.getElementById(`sched-${name}-count`)
			?.removeAttribute("aria-invalid");
	}
}

function schedInput(field, id, props = {}) {
	const invalid = sched.errors[field];
	return h("input", {
		id,
		class: "lib-input",
		"data-key": id,
		value: sched.form[field],
		"aria-invalid": invalid ? "true" : undefined,
		"aria-describedby": `${id}-error`,
		oninput: (event) => schedSet(field, event.target.value),
		...props,
	});
}

function schedChoice(
	name,
	value,
	checked,
	title,
	detail,
	onPick,
	{ disabled, key } = {},
) {
	return h(
		"label",
		{
			class: `lib-choice${disabled ? " is-disabled" : ""}`,
		},
		h("input", {
			type: "radio",
			name,
			value,
			checked,
			disabled,
			"data-key": key,
			onchange: () => onPick(value),
		}),
		h(
			"span",
			{ class: "lib-choice-text" },
			h("span", { class: "lib-choice-title", text: title }),
			h("span", { class: "lib-choice-detail", text: detail }),
		),
	);
}

function accessGroup() {
	const access = sched.access;
	const data = state.data.scheduled ?? {};
	const problems = accessProblems(access);
	const redraw = () => renderPanel();
	const kept = access.kept.map((name) => {
		const removed = access.removed.includes(name);
		return h(
			"div",
			{ class: "lib-secret-row" },
			h("code", { class: "lib-secret-name", text: name }),
			h("span", {
				class: "lib-secret-set",
				text: removed ? "will be removed" : "set",
			}),
			button(
				"Replace",
				() => {
					access.removed = access.removed.filter((item) => item !== name);
					if (!access.rows.some((row) => row.name === name))
						access.rows.push({ name, value: "" });
					redraw();
					focusKey(`secret-value:${access.rows.length - 1}`);
				},
				{ kind: "t-ghost", key: `secret-replace:${name}` },
			),
			button(
				removed ? "Keep" : "Remove",
				() => {
					access.removed = removed
						? access.removed.filter((item) => item !== name)
						: [...access.removed, name];
					access.rows = access.rows.filter((row) => row.name !== name);
					redraw();
				},
				{ kind: "t-ghost", key: `secret-remove:${name}` },
			),
		);
	});
	const rows = access.rows.map((row, index) =>
		h(
			"div",
			{ class: "lib-secret-edit" },
			h(
				"div",
				{ class: "lib-inline" },
				h("input", {
					class: "lib-input",
					"data-key": `secret-name:${index}`,
					"aria-label": "Secret name",
					placeholder: "SLACK_TOKEN",
					autocomplete: "off",
					spellcheck: "false",
					value: row.name,
					readonly: access.kept.includes(row.name) ? "" : undefined,
					oninput: (event) => {
						row.name = event.target.value.toUpperCase();
						event.target.value = row.name;
					},
				}),
				h("input", {
					class: "lib-input",
					type: "password",
					"data-key": `secret-value:${index}`,
					"aria-label": "Secret value",
					placeholder: "value",
					autocomplete: "new-password",
					spellcheck: "false",
					value: row.value,
					oninput: (event) => {
						row.value = event.target.value;
					},
				}),
				button(
					"Remove",
					() => {
						access.rows.splice(index, 1);
						redraw();
					},
					{ kind: "t-ghost", key: `secret-drop:${index}` },
				),
			),
			problems.rows[index]
				? h("p", {
						class: "lib-field-error",
						role: "alert",
						text: problems.rows[index],
					})
				: null,
		),
	);
	const fileInput = h("input", {
		type: "file",
		accept: ".env,text/plain",
		hidden: "",
		"data-key": "secret-file",
		onchange: async (event) => {
			const file = event.target.files?.[0];
			event.target.value = "";
			if (!file) return;
			// Read here, in the page, and show names only. Nothing is sent
			// until the person confirms and then saves the task.
			const text = await file.text();
			sched.dotenv = { ...parseDotenv(text), fileName: file.name };
			redraw();
		},
	});
	const dotenv = sched.dotenv
		? h(
				"div",
				{
					class: "lib-dotenv",
					role: "group",
					"aria-label": "Confirm .env import",
				},
				h("p", {
					class: "lib-field-hint",
					text: sched.dotenv.entries.length
						? `${sched.dotenv.fileName} has ${sched.dotenv.entries.length} value${sched.dotenv.entries.length === 1 ? "" : "s"}: ${sched.dotenv.entries.map((entry) => entry.name).join(", ")}. Their values are not shown and are sent only when you save the task.`
						: `${sched.dotenv.fileName} has no usable NAME=value lines.`,
				}),
				sched.dotenv.skipped.length
					? h("p", {
							class: "lib-field-hint",
							text: `Skipped: ${sched.dotenv.skipped
								.map(
									(item) =>
										`${item.name ?? `line ${item.line}`} (${item.reason})`,
								)
								.join("; ")}`,
						})
					: null,
				h(
					"div",
					{ class: "lib-inline" },
					sched.dotenv.entries.length
						? button(
								"Add these",
								() => {
									sched.access = addImported(access, sched.dotenv.entries);
									sched.access.removed = sched.access.removed.filter(
										(name) =>
											!sched.dotenv.entries.some(
												(entry) => entry.name === name,
											),
									);
									sched.dotenv = null;
									redraw();
								},
								{ kind: "t-primary", key: "dotenv-confirm" },
							)
						: null,
					button(
						"Cancel",
						() => {
							sched.dotenv = null;
							redraw();
						},
						{ kind: "t-ghost", key: "dotenv-cancel" },
					),
				),
			)
		: null;
	const secrets = h(
		"fieldset",
		{ class: "lib-fieldset", id: "sched-access", tabindex: "-1" },
		h("legend", { class: "lib-field-label", text: "Secrets (optional)" }),
		h("p", { class: "lib-field-hint", text: SECRETS_HINT }),
		...kept,
		...rows,
		dotenv,
		fileInput,
		h(
			"div",
			{ class: "lib-inline" },
			button(
				"Add a secret",
				() => {
					access.rows.push({ name: "", value: "" });
					redraw();
					focusKey(`secret-name:${access.rows.length - 1}`);
				},
				{ kind: "t-ghost", iconName: "plus", key: "secret-add" },
			),
			button("Import a .env file…", () => fileInput.click(), {
				kind: "t-ghost",
				key: "secret-import",
			}),
		),
		problems.set
			? h("p", { class: "lib-field-error", role: "alert", text: problems.set })
			: null,
	);

	const signins = data.signins?.connections ?? [];
	const consent = data.signins?.consent || SIGNIN_CONSENT_FALLBACK;
	const chosen = access.signins;
	const toggleSignin = (id, on) => {
		access.signins = on
			? [...chosen, id]
			: chosen.filter((item) => item !== id);
		if (!access.signins.includes(access.defaultSignin))
			access.defaultSignin = access.signins[0] ?? "";
		access.postSignins = (access.postSignins ?? []).filter((item) =>
			access.signins.includes(item),
		);
		access.consented = false;
		redraw();
	};
	const togglePost = (id, on) => {
		const rest = (access.postSignins ?? []).filter((item) => item !== id);
		access.postSignins = on ? [...rest, id] : rest;
		access.consented = false;
		redraw();
	};
	const signinGroup = h(
		"fieldset",
		{ class: "lib-fieldset" },
		h("legend", {
			class: "lib-field-label",
			text: "Sign-ins this task uses (optional)",
		}),
		signins.length
			? h(
					"div",
					{ class: "lib-choices" },
					...signins.map((item) =>
						h(
							"div",
							{ class: "lib-choice-group" },
							h(
								"label",
								{ class: "lib-choice" },
								h("input", {
									type: "checkbox",
									checked: chosen.includes(item.id),
									disabled:
										!chosen.includes(item.id) &&
										chosen.length >= MAX_SIGNINS_PER_TASK,
									"data-key": `signin-use:${item.id}`,
									onchange: (event) =>
										toggleSignin(item.id, event.target.checked),
								}),
								h(
									"span",
									{ class: "lib-choice-text" },
									h("span", { class: "lib-choice-title", text: item.name }),
									h("span", {
										class: "lib-choice-detail",
										text:
											item.status === "needs_sign_in"
												? `${item.kind === "slack" ? "Slack" : item.host} — needs you to sign in again`
												: item.kind === "slack"
													? "Slack — reads channels; can post only if you allow it below"
													: item.host,
									}),
								),
							),
							item.kind === "slack" && chosen.includes(item.id)
								? h(
										"label",
										{ class: "lib-choice lib-choice-nested" },
										h("input", {
											type: "checkbox",
											checked: (access.postSignins ?? []).includes(item.id),
											"data-key": `signin-post:${item.id}`,
											onchange: (event) =>
												togglePost(item.id, event.target.checked),
										}),
										h(
											"span",
											{ class: "lib-choice-text" },
											h("span", {
												class: "lib-choice-title",
												text: "Allow this task to post messages as me",
											}),
											h("span", {
												class: "lib-choice-detail",
												text: "It can then post to Slack on every run without asking. Leave off to keep this task read-only.",
											}),
										),
									)
								: null,
						),
					),
				)
			: h("p", {
					class: "lib-field-hint",
					text: "None yet. Sign in once under Sign-ins and a task can use it without asking you again.",
				}),
		!signins.length
			? button("Open Sign-ins", () => selectTab("signins", true), {
					kind: "t-ghost",
					key: "signins-open",
				})
			: null,
		chosen.length
			? h(
					"label",
					{ class: "lib-choice" },
					h("input", {
						type: "checkbox",
						checked: access.consented,
						"data-key": "signin-consent",
						onchange: (event) => {
							access.consented = event.target.checked;
						},
					}),
					h(
						"span",
						{ class: "lib-choice-text" },
						h("span", { class: "lib-choice-title", text: consent }),
					),
				)
			: null,
		problems.signins
			? h("p", {
					class: "lib-field-error",
					role: "alert",
					text: problems.signins,
				})
			: null,
	);
	return [secrets, signinGroup];
}

function renderScheduledEditor() {
	const form = sched.form;
	const context = scheduledContext();
	const editing = Boolean(form.id);
	const err = sched.errors;
	const folderOptions = [...context.folders];
	if (form.folder && !folderOptions.some((item) => item.path === form.folder))
		folderOptions.push({
			path: form.folder,
			name: form.folder.split(/[\\/]/).filter(Boolean).pop() ?? form.folder,
		});

	const select = (field, id, options, props = {}) =>
		h(
			"select",
			{
				id,
				class: "lib-input",
				"data-key": id,
				"aria-describedby": `${id}-error`,
				"aria-invalid": err[field] ? "true" : undefined,
				onchange: (event) => schedSet(field, event.target.value),
				...props,
			},
			options.map((option) =>
				h("option", {
					value: option.id,
					text: option.label,
					selected: option.id === form[field],
				}),
			),
		);

	const chip = (label, pressed, onClick, key, extra = {}) =>
		h(
			"button",
			{
				type: "button",
				class: "t-chip lib-sched-chip",
				"aria-pressed": pressed ? "true" : "false",
				"data-key": key,
				onclick: onClick,
				...extra,
			},
			label,
		);

	// ---- 3. When ------------------------------------------------------------
	const repeatChips = h(
		"div",
		{
			class: "lib-sched-chips",
			role: "group",
			"aria-label": "How often",
		},
		REPEAT_CHOICES.map((choice) =>
			chip(
				choice.short,
				form.repeat === choice.id,
				() => {
					schedSet("repeat", choice.id, [
						"interval",
						"window",
						"time",
						"days",
						"dayOfMonth",
					]);
					renderPanel();
				},
				`sched-repeat:${choice.id}`,
				{ title: choice.label },
			),
		),
	);

	const timeField = schedField(
		"At what time?",
		schedInput("time", "sched-time", {
			type: "time",
			step: "60",
			oninput: (event) => {
				schedSet("time", event.target.value);
				updateSchedulePreview();
			},
		}),
		{ id: "sched-time", error: err.time },
	);
	const repeatControls = [];
	if (form.repeat === "interval") {
		const pick = intervalPick(form);
		repeatControls.push(
			h(
				"div",
				{ class: "lib-field" },
				h(
					"div",
					{
						class: "lib-sched-chips",
						role: "group",
						"aria-label": "Run every",
					},
					h("span", { class: "lib-field-hint", text: "Run every" }),
					INTERVAL_PICKS.map((item) =>
						chip(
							item.label,
							pick === item.minutes,
							() => {
								sched.form.intervalCustom = false;
								sched.form.intervalUnit = "minutes";
								schedSet("intervalCount", String(item.minutes), ["interval"]);
								renderPanel();
							},
							`sched-every:${item.minutes}`,
						),
					),
					chip(
						"Custom",
						pick === "custom",
						() => {
							sched.form.intervalCustom = true;
							renderPanel();
							focusKey("sched-interval-count");
						},
						"sched-every:custom",
					),
					pick === "custom"
						? h(
								"span",
								{ class: "lib-inline" },
								schedInput("intervalCount", "sched-interval-count", {
									type: "number",
									min: form.intervalUnit === "hours" ? "1" : "15",
									step: "1",
									inputmode: "numeric",
									class: "lib-input lib-sched-num-input",
									"aria-label": "How many",
									"aria-invalid": err.interval ? "true" : undefined,
									"aria-describedby": "sched-interval-error",
									oninput: (event) => {
										schedSet("intervalCount", event.target.value, ["interval"]);
										updateSchedulePreview();
										checkInterval(false);
									},
									onchange: () => checkInterval(true),
								}),
								h(
									"select",
									{
										class: "lib-input",
										"aria-label": "Minutes or hours",
										"data-key": "sched-interval-unit",
										onchange: (event) => {
											schedSet("intervalUnit", event.target.value, [
												"interval",
											]);
											updateSchedulePreview();
											checkInterval(true);
										},
									},
									[
										["minutes", "minutes"],
										["hours", "hours"],
									].map(([value, text]) =>
										h("option", {
											value,
											text,
											selected: value === form.intervalUnit,
										}),
									),
								),
							)
						: null,
				),
				pick === "custom"
					? h("p", {
							class: "lib-field-hint",
							text: "At least every 15 minutes.",
						})
					: null,
				schedFieldError(err.interval, "sched-interval"),
			),
			// Keeping to working hours stops a frequent task running all night.
			h(
				"div",
				{ class: "lib-field" },
				h(
					"label",
					{ class: "lib-inline lib-sched-weekdays lib-sched-window" },
					h("input", {
						type: "checkbox",
						checked: form.windowOn === true,
						"data-key": "sched-window",
						onchange: (event) => {
							schedSet("windowOn", event.target.checked === true, ["window"]);
							renderPanel();
						},
					}),
					h("span", { text: "Only during certain hours" }),
				),
				form.windowOn
					? h(
							"div",
							{ class: "lib-inline lib-sched-window-times" },
							h("span", { class: "lib-field-hint", text: "Between" }),
							schedInput("windowFrom", "sched-window-from", {
								type: "time",
								step: "60",
								"aria-label": "From",
								"aria-describedby": "sched-window-error",
								oninput: (event) => {
									schedSet("windowFrom", event.target.value, ["window"]);
									updateSchedulePreview();
								},
							}),
							h("span", { class: "lib-field-hint", text: "and" }),
							schedInput("windowTo", "sched-window-to", {
								type: "time",
								step: "60",
								"aria-label": "Until",
								"aria-describedby": "sched-window-error",
								oninput: (event) => {
									schedSet("windowTo", event.target.value, ["window"]);
									updateSchedulePreview();
								},
							}),
							h(
								"label",
								{ class: "lib-inline lib-sched-weekdays" },
								h("input", {
									type: "checkbox",
									checked: form.windowWeekdays === true,
									"data-key": "sched-window-weekdays",
									onchange: (event) => {
										schedSet("windowWeekdays", event.target.checked === true);
										updateSchedulePreview();
									},
								}),
								h("span", { text: "Weekdays only" }),
							),
						)
					: null,
				schedFieldError(err.window, "sched-window"),
			),
		);
	} else {
		if (form.repeat === "weekly")
			repeatControls.push(
				h(
					"fieldset",
					{ class: "lib-fieldset", "aria-describedby": "sched-days-error" },
					h("legend", { class: "lib-field-label", text: "On which days?" }),
					h(
						"div",
						{ class: "lib-days" },
						WEEK_DAYS.map((day) =>
							h(
								"label",
								{ class: "lib-day" },
								h("input", {
									type: "checkbox",
									checked: form.days.includes(day.value),
									"data-key": `sched-day:${day.value}`,
									"aria-label": day.long,
									onchange: (event) => {
										const next = new Set(form.days);
										if (event.target.checked) next.add(day.value);
										else next.delete(day.value);
										schedSet(
											"days",
											[...next].sort((a, b) => a - b),
										);
										updateSchedulePreview();
									},
								}),
								h("span", { text: day.short, "aria-hidden": "true" }),
							),
						),
					),
					schedFieldError(err.days, "sched-days"),
				),
			);
		if (form.repeat === "monthly")
			repeatControls.push(
				schedField(
					"On which day of the month?",
					schedInput("dayOfMonth", "sched-dayOfMonth", {
						type: "number",
						min: "1",
						max: "31",
						step: "1",
						inputmode: "numeric",
						"aria-describedby": "sched-dayOfMonth-error",
						oninput: (event) => {
							schedSet("dayOfMonth", event.target.value);
							updateSchedulePreview();
						},
					}),
					{ id: "sched-dayOfMonth", error: err.dayOfMonth },
				),
			);
		repeatControls.push(timeField);
	}

	// The time zone is this computer's unless changed; most people never do.
	const zones = timezoneOptions(form.timezone, context.timezone);
	const zoneOpen = sched.zoneOpen || form.timezone !== context.timezone;
	const whenNote = h(
		"p",
		{ class: "lib-field-hint lib-sched-preview" },
		h("span", { id: "sched-preview", text: schedulePreview(form) }),
		zoneOpen
			? null
			: h("button", {
					type: "button",
					class: "lib-link",
					"data-key": "sched-zone-open",
					text: "Change time zone",
					onclick: () => {
						sched.zoneOpen = true;
						renderPanel();
						focusKey("sched-timezone");
					},
				}),
	);
	const zoneField = zoneOpen
		? schedField(
				"Time zone",
				select("timezone", "sched-timezone", zones, {
					onchange: (event) => {
						schedSet("timezone", event.target.value);
						updateSchedulePreview();
					},
				}),
				{ id: "sched-timezone" },
			)
		: null;

	// ---- 2. Where -----------------------------------------------------------
	const permissionWords = PERMISSION_WORDS;
	const placeGroup = h(
		"div",
		{
			class: "lib-choices",
			role: "radiogroup",
			"aria-label": "Where it runs",
			"aria-describedby": "sched-place-error",
		},
		schedChoice(
			"sched-place",
			"computer",
			form.place === "computer",
			"This computer",
			"Runs while HitchQuill is open.",
			(value) => {
				schedSet("place", value);
				renderPanel();
			},
			{ key: "sched-place:computer" },
		),
		schedChoice(
			"sched-place",
			"cloud",
			form.place === "cloud",
			"Cloud",
			context.canCloud
				? "Runs even when your computer is off."
				: (context.cloudUnavailable ?? "Not available right now."),
			(value) => {
				schedSet("place", value);
				renderPanel();
			},
			{ disabled: !context.canCloud, key: "sched-place:cloud" },
		),
	);

	const permissionsGroup = h(
		"fieldset",
		{ class: "lib-fieldset" },
		h("legend", { class: "lib-field-label", text: "Can it change things?" }),
		h(
			"div",
			{ class: "lib-choices" },
			schedChoice(
				"sched-permissions",
				"read-only",
				form.permissions === "read-only",
				"Look only",
				permissionWords["read-only"].title,
				(value) => {
					schedSet("permissions", value);
					renderPanel();
				},
				{ key: "sched-permissions:read-only" },
			),
			schedChoice(
				"sched-permissions",
				"trusted",
				form.permissions === "trusted",
				"Make changes",
				permissionWords.trusted.title,
				(value) => {
					schedSet("permissions", value);
					renderPanel();
				},
				{ key: "sched-permissions:trusted" },
			),
		),
		form.permissions === "trusted"
			? h("p", {
					class: "lib-warn",
					text: "It can change your files with nobody watching. Only choose this for a task you trust.",
				})
			: null,
		// Where this computer has no sandbox, say what that means for the choice.
		form.place !== "cloud" && !context.sandboxAvailable
			? h("p", {
					class: "lib-note",
					text:
						form.permissions === "trusted"
							? "This computer has no sandbox, so a trusted task runs its commands without one."
							: "This computer has no sandbox, so a look-only task cannot run commands (it can read files and use connectors). To run scripts, choose Make changes.",
				})
			: null,
	);

	// A task on this computer needs no project: it runs in whichever HitchQuill
	// window is open. A cloud task with none starts empty.
	const folderChoices = [
		{
			id: "",
			label:
				form.place === "cloud"
					? "No project (it starts empty)"
					: "No project (runs in the open window)",
		},
		...folderOptions.map((item) => ({ id: item.path, label: item.name })),
	];
	const folderField = schedField(
		"Project",
		select("folder", "sched-folder", folderChoices, {
			onchange: (event) => {
				schedSet("folder", event.target.value);
				sched.form = reconcileFiling(sched.form, context.chatFolders);
				renderPanel();
			},
		}),
		{ id: "sched-folder", error: err.folder },
	);

	// A cloud task's files: optional, and explicit. None by default; chosen
	// here, shown as a list when the task is saved, and sent only then.
	const filesKey = form.id || "new";
	const draft =
		context.draftFiles && context.draftFiles.key === filesKey
			? context.draftFiles
			: undefined;
	const chosen = Boolean(draft);
	const filesState = chosen
		? draft.problem || draft.text
		: form.files === "keep"
			? (sched.keptFilesText ?? "The files it has now are kept")
			: "No files: it starts with only the project.";
	const filesField =
		form.place === "cloud"
			? schedField(
					"Files the task needs",
					h(
						"div",
						{ class: "lib-inline" },
						h("span", {
							class: "lib-field-hint",
							id: "sched-files",
							text: filesState,
						}),
						button(
							chosen || form.files === "keep"
								? "Choose other files…"
								: "Choose files…",
							() => {
								act("scheduledChooseFiles", {
									key: filesKey,
									folder: form.folder,
								});
							},
							{
								key: "sched-files-choose",
								kind: "t-ghost",
								iconName: "attach",
							},
						),
						chosen || form.files === "keep"
							? button(
									"Remove",
									() => {
										act("scheduledClearFiles", {});
										schedSet("files", "none");
										renderPanel();
									},
									{ key: "sched-files-clear", kind: "t-ghost" },
								)
							: null,
					),
					{
						id: "sched-files",
						hint: "Nothing is sent until you save and have seen the list.",
					},
				)
			: null;

	// ---- 4. Results ---------------------------------------------------------
	const cloud = form.place === "cloud";
	const mode = effectiveChatMode(form);
	const plan = filesChats(form) ? filingPlan(form, context.chatFolders) : null;
	const resultsGroup = h(
		"div",
		{ class: "lib-sched-results", "aria-describedby": "sched-chatId-error" },
		h(
			"div",
			{
				class: "lib-choices lib-sched-choices-3",
				role: "radiogroup",
				"aria-label": cloud ? "Where results go" : "Where each run happens",
			},
			schedChoice(
				"sched-chat",
				"new",
				mode === "new",
				"A new chat each run",
				cloud ? "Each result comes in as its own chat." : "Runs don't mix.",
				(value) => {
					schedSet("chatMode", value, ["chatId"]);
					renderPanel();
				},
				{ key: "sched-chat:new" },
			),
			schedChoice(
				"sched-chat",
				"existing",
				mode === "existing",
				"Always one chat",
				"Keeps the whole history in one place.",
				(value) => {
					schedSet("chatMode", value);
					renderPanel();
				},
				{ key: "sched-chat:existing" },
			),
			cloud
				? schedChoice(
						"sched-chat",
						"none",
						mode === "none",
						"Library only",
						"Results show on this task's card.",
						(value) => {
							schedSet("chatMode", value, ["chatId"]);
							renderPanel();
						},
						{ key: "sched-chat:none" },
					)
				: null,
		),
		plan
			? schedField(
					mode === "existing" ? "File the chat in" : "File the chats in",
					h(
						"select",
						{
							id: "sched-filingFolderId",
							class: "lib-input",
							"data-key": "sched-filingFolderId",
							onchange: (event) => {
								schedSet("filingFolderId", event.target.value);
								renderPanel();
							},
						},
						plan.options.map((option) =>
							h("option", {
								value: option.id,
								text: option.label,
								selected: option.id === plan.selected,
							}),
						),
					),
					{ id: "sched-filingFolderId", hint: plan.hint },
				)
			: filesChats(form) && form.folder
				? h("p", {
						class: "lib-field-hint",
						text: "Open this project in HitchQuill to file its chats in a folder.",
					})
				: null,
		mode === "existing"
			? schedField(
					"Chat",
					select(
						"chatId",
						"sched-chatId",
						[
							{ id: "", label: "A new chat, started by its first run" },
							...chatOptions(context.chats, form),
						],
						{
							onchange: (event) => {
								schedSet("chatId", event.target.value);
								const picked = chatOptions(context.chats, form).find(
									(item) => item.id === event.target.value,
								);
								sched.form.chatTitle = picked?.label ?? "";
								renderPanel();
							},
						},
					),
					{
						id: "sched-chatId",
						error: err.chatId,
						hint: form.chatId ? undefined : "Later runs go to that same chat.",
					},
				)
			: null,
		h("p", {
			class: "lib-field-hint",
			text: cloud
				? "The agent decides what to leave: a merge request for changes to merge, files to download, or a private page. Results come into chats while HitchQuill is open."
				: "The agent decides what to leave: changes in the project, files, or a private page.",
		}),
	);

	// ---- Tell me, the link, the cap --------------------------------------------
	const notifyField = schedField(
		"Tell me",
		select("notify", "sched-notify", NOTIFY_WORDS),
		{
			id: "sched-notify",
			hint: "A note in HitchQuill when a run ends. A task always tells you when it pauses itself after 3 failed runs in a row.",
		},
	);
	// Besides its schedule, a cloud task can run when something happens: a
	// merge request is opened in GitLab, or another tool asks (a webhook).
	const trigger = !form.webhook
		? "schedule"
		: form.webhookFilter === "gitlab-merge-request-opened"
			? "gitlab-merge-request-opened"
			: "any";
	const triggerHint = {
		schedule: "Runs only at the times above.",
		"gitlab-merge-request-opened": form.id
			? "Runs each time someone opens a merge request in the GitLab project that has this task's link. To get a new link, use New link on the task; the old one stops working."
			: "Runs each time someone opens a merge request. When you save, HitchQuill copies a link: in GitLab, open the project's Settings → Webhooks, paste it, and tick Merge request events.",
		any: form.id
			? "Runs whenever another tool contacts this task's private link. To get a new link, use New link on the task; the old one stops working."
			: "For setups like a Slack workflow or a script. When you save, HitchQuill copies a private link; whatever contacts it starts a run. Keep the link private, like a password.",
	}[trigger];
	const webhookField = schedField(
		"Also run when…",
		h(
			"select",
			{
				id: "sched-trigger",
				class: "lib-input",
				"data-key": "sched-trigger",
				onchange: (event) => {
					const value = event.target.value;
					schedSet("webhook", value !== "schedule");
					if (value !== "schedule") schedSet("webhookFilter", value);
					renderPanel();
				},
			},
			WEBHOOK_FILTERS.map((option) =>
				h("option", {
					value: option.id,
					text: option.label,
					selected: option.id === trigger,
				}),
			),
		),
		{ id: "sched-trigger", hint: triggerHint },
	);
	const capField =
		form.place === "cloud"
			? schedField(
					"Stop a run if it costs more than ($)",
					schedInput("spendCapUsd", "sched-spendCapUsd", {
						type: "number",
						min: "0.01",
						max: "1000",
						step: "0.01",
						inputmode: "decimal",
						placeholder: "No limit",
						class: "lib-input lib-sched-num-input",
						"aria-invalid": err.spendCapUsd ? "true" : undefined,
						oninput: (event) => schedSet("spendCapUsd", event.target.value),
					}),
					{ id: "sched-spendCapUsd", error: err.spendCapUsd },
				)
			: null;

	// ---- More options ---------------------------------------------------------
	const modelField = context.models.length
		? schedField(
				"Model",
				select(
					"model",
					"sched-model",
					[
						{ id: "", label: "HitchQuill's choice" },
						...context.models.map((id) => ({
							id,
							label: modelDisplayName(id),
						})),
					],
					{
						// The effort field follows the model: only the efforts it takes.
						onchange: (event) => {
							schedSet("model", event.target.value);
							sched.form.effort = effortForModel(
								sched.form.effort,
								event.target.value,
								context.modelEfforts,
							);
							renderPanel();
						},
					},
				),
				{ id: "sched-model" },
			)
		: null;
	// How hard it thinks: offered only for a model that takes an effort.
	const efforts = effortChoices(form, context.modelEfforts);
	const effortField = efforts
		? schedField("Thinking effort", select("effort", "sched-effort", efforts), {
				id: "sched-effort",
			})
		: null;
	// Posting as the person is its own decision: it applies to a look-only
	// task too, and without it every post waits for their approval.
	const postingField =
		form.place !== "cloud"
			? h(
					"label",
					{ class: "lib-choice" },
					h("input", {
						type: "checkbox",
						id: "sched-postMessages",
						"data-key": "sched-postMessages",
						checked: form.postMessages === true,
						onchange: (event) =>
							schedSet("postMessages", event.target.checked === true),
					}),
					h(
						"span",
						{ class: "lib-choice-text" },
						h("span", {
							class: "lib-choice-title",
							text: "Approve message posting",
						}),
						h("span", {
							class: "lib-choice-detail",
							text: "It may send Slack messages as me with nobody there to approve them. Without this, it waits for my approval before every post.",
						}),
					),
				)
			: null;
	const moreOpen = sched.moreOpen || Boolean(err.access);
	const moreSummary = [
		context.models.length ? "model" : "",
		context.models.length ? "thinking effort" : "",
		form.place === "cloud" ? "files, secrets and sign-ins" : "Slack posting",
	]
		.filter(Boolean)
		.join(", ");
	const more = h(
		"div",
		{ class: "lib-sched-step lib-sched-more" },
		h(
			"button",
			{
				type: "button",
				class: "lib-sched-more-btn",
				"aria-expanded": moreOpen ? "true" : "false",
				"aria-controls": "sched-more",
				"data-key": "sched-more",
				onclick: () => {
					sched.moreOpen = !moreOpen;
					renderPanel();
				},
			},
			icon(moreOpen ? "chevron-down" : "chevron-right", { size: "sm" }),
			h("span", { text: "More options" }),
			moreOpen
				? null
				: h("span", { class: "lib-sched-more-what", text: moreSummary }),
		),
		moreOpen
			? h(
					"div",
					{ id: "sched-more", class: "lib-sched-more-body" },
					filesField,
					h("div", { class: "lib-sched-two" }, modelField, effortField),
					capField,
					postingField,
					...(form.place === "cloud" ? accessGroup() : []),
				)
			: null,
	);

	const step = (number, title, ...body) =>
		h(
			"section",
			{ class: "lib-sched-step", "aria-label": title },
			h(
				"h3",
				{ class: "lib-sched-step-title" },
				h("span", { class: "lib-sched-num", text: String(number) }),
				h("span", { text: title }),
			),
			...body,
		);

	const error = sched.saveError;
	const promptEmpty = !String(form.prompt ?? "").trim();
	return h(
		"form",
		{
			class: "lib-sched-editor",
			novalidate: "",
			"aria-label": editing ? "Edit scheduled task" : "New scheduled task",
			onsubmit: (event) => {
				event.preventDefault();
				saveScheduled();
			},
			onkeydown: (event) => {
				if (event.key === "Escape" && !sched.saving) {
					event.preventDefault();
					closeScheduledEditor();
				}
			},
		},
		h(
			"div",
			{ class: "lib-sched-dialog-head" },
			h("h2", {
				id: "sched-dialog-title",
				class: "lib-section-title",
				text: editing ? "Edit scheduled task" : "New scheduled task",
			}),
			h(
				"button",
				{
					type: "button",
					class: "t-icon-btn",
					"aria-label": "Close",
					title: "Close (Esc)",
					"data-key": "sched-close",
					disabled: sched.saving,
					onclick: () => closeScheduledEditor(),
				},
				icon("close", { size: "sm" }),
			),
		),
		h(
			"div",
			{ class: "lib-live", role: "alert" },
			error
				? h(
						"div",
						{ class: "lib-error" },
						icon("error", { size: "sm" }),
						h("span", { text: error }),
					)
				: null,
		),
		step(
			1,
			"What should it do?",
			h(
				"div",
				{ class: "lib-field" },
				h("textarea", {
					id: "sched-prompt",
					class: "lib-input lib-sched-prompt",
					rows: "4",
					"data-key": "sched-prompt",
					"aria-label": "What should it do?",
					placeholder:
						"Summarise what changed in the project last week and list anything that needs attention.",
					"aria-describedby": "sched-prompt-error",
					"aria-invalid": err.prompt ? "true" : undefined,
					// A textarea holds its text as content; a `value` attribute is
					// ignored by it, which emptied the box whenever it was drawn again.
					text: form.prompt,
					oninput: (event) => {
						schedSet("prompt", event.target.value);
						// The name follows what it does until the person names it.
						if (!sched.nameEdited) {
							sched.form.name = suggestName(event.target.value);
							const name = document.getElementById("sched-name");
							if (name) name.value = sched.form.name;
						}
					},
				}),
				schedFieldError(err.prompt, "sched-prompt"),
			),
			promptEmpty && !editing
				? h(
						"div",
						{
							class: "lib-sched-chips",
							role: "group",
							"aria-label": "Start from",
						},
						h("span", { class: "lib-field-hint", text: "Start from" }),
						STARTERS.map((starter) =>
							chip(
								starter.label,
								false,
								() => {
									schedSet("prompt", starter.prompt, ["prompt", "name"]);
									if (!sched.nameEdited)
										sched.form.name = suggestName(starter.prompt);
									renderPanel();
									focusKey("sched-prompt");
								},
								`sched-starter:${starter.label}`,
							),
						),
						// A task someone copied as a template, from the clipboard.
						chip(
							"Paste a template",
							false,
							() => act("scheduledPasteTemplate", {}),
							"sched-paste-template",
						),
					)
				: null,
			schedField(
				"Name",
				schedInput("name", "sched-name", {
					maxlength: "120",
					placeholder: "Monday summary",
					autocomplete: "off",
					oninput: (event) => {
						sched.nameEdited = true;
						schedSet("name", event.target.value);
					},
				}),
				{
					id: "sched-name",
					error: err.name,
					...(sched.nameEdited || editing
						? {}
						: { hint: "Filled in from what it does. Change it if you like." }),
				},
			),
		),
		step(
			2,
			"Where should it run?",
			placeGroup,
			schedFieldError(err.place, "sched-place"),
			folderField,
			permissionsGroup,
		),
		step(
			3,
			"When?",
			repeatChips,
			...repeatControls,
			whenNote,
			zoneField,
			cloud ? webhookField : null,
		),
		step(
			4,
			cloud ? "Where should results go?" : "Where should each run go?",
			resultsGroup,
			notifyField,
		),
		more,
		h(
			"div",
			{ class: "lib-sched-actions" },
			button("Cancel", () => closeScheduledEditor(), {
				kind: "t-ghost",
				key: "sched-cancel",
				disabled: sched.saving,
			}),
			button(
				sched.saving && sched.form.runAfterSave
					? "Starting…"
					: "Save and run now",
				() => saveScheduled(true),
				{
					kind: "t-ghost",
					iconName: "play",
					key: "sched-save-run",
					disabled: sched.saving,
				},
			),
			button(
				sched.saving && !sched.form.runAfterSave ? "Saving…" : "Save",
				() => saveScheduled(),
				{
					kind: "t-primary",
					key: "sched-save",
					disabled: sched.saving,
				},
			),
		),
	);
}

/** Rewrites the When sentence in place, so typing keeps its focus. */
/**
 * The task form, in a dialog over the list. Tab stays inside it, Escape
 * closes it (see the form's keydown), and focus goes back to the button that
 * opened it. A click outside does nothing: it would lose what was typed.
 * Each redraw keeps the dialog where it was scrolled to.
 */
function scheduledDialog() {
	const scrolled = app.querySelector(".lib-sched-dialog")?.scrollTop ?? 0;
	const dialog = h(
		"div",
		{
			class: "lib-sched-dialog",
			role: "dialog",
			"aria-modal": "true",
			"aria-labelledby": "sched-dialog-title",
			onkeydown: (event) => {
				if (event.key !== "Tab") return;
				const stops = [
					...dialog.querySelectorAll(
						"button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])",
					),
				].filter((element) => !element.disabled && element.offsetParent);
				if (!stops.length) return;
				const first = stops[0];
				const last = stops[stops.length - 1];
				if (event.shiftKey && document.activeElement === first) {
					event.preventDefault();
					last.focus();
				} else if (!event.shiftKey && document.activeElement === last) {
					event.preventDefault();
					first.focus();
				}
			},
		},
		renderScheduledEditor(),
	);
	if (scrolled)
		queueMicrotask(() => {
			dialog.scrollTop = scrolled;
		});
	return h("div", { class: "lib-sched-backdrop" }, dialog);
}

function updateSchedulePreview() {
	const preview = document.getElementById("sched-preview");
	if (preview && sched.form) preview.textContent = schedulePreview(sched.form);
}

/** Says at once when a custom interval is too short, without redrawing the
 * form (which would move the cursor). `settled` is false while a number is
 * still being typed: "1" on the way to "15" is not yet a mistake. */
function checkInterval(settled) {
	if (!sched.form) return;
	const input = document.getElementById("sched-interval-count");
	if (input) input.min = sched.form.intervalUnit === "hours" ? "1" : "15";
	const text = String(sched.form.intervalCount ?? "").trim();
	const error = validateForm(sched.form).interval;
	if (
		!error ||
		(!settled && text.length < 2 && sched.form.intervalUnit !== "hours")
	)
		return;
	sched.errors.interval = error;
	const message = document.getElementById("sched-interval-error");
	if (message) message.textContent = error;
	input?.setAttribute("aria-invalid", "true");
}

function scheduledCard(task, now) {
	const openKey = `sched:${task.id}`;
	const expanded = state.open.has(openKey);
	const permission =
		PERMISSION_WORDS[task.permissions] ?? PERMISSION_WORDS["read-only"];
	const last = task.last ?? task.runs?.[0];
	const running = last?.status === "running";
	const failed = last?.status === "failed";
	const lastText = lastRunText(last, now);
	const detailsId = `sched-runs-${task.id}`;
	const answerId = `sched-answer-${task.id}`;
	const toggleDetails = () => {
		if (expanded) state.open.delete(openKey);
		else state.open.add(openKey);
		persist();
		renderPanel();
	};
	const result = resultView(task);
	const earlier = earlierRuns(task);
	const pending = schedPending.get(task.id);
	/** The busy label of the button whose action is pending, else nothing. */
	const busyWord = (word) =>
		pending?.word === word ? SCHED_ACTION_WORDS[word]?.busy : undefined;
	/** A cloud run's progress and output, in its own tab. */
	const openRun = (run) =>
		act("scheduledOpenRun", { runId: run.cloudTaskId, name: task.name });
	const where = chatLine(task);
	const strip = runStrip(task);

	const runNowButton = running
		? button(
				busyWord("scheduledStop") ?? "Stop",
				() => schedAct(task, "scheduledStop"),
				{
					kind: "t-ghost",
					iconName: "stop",
					key: `sched-stop:${task.id}`,
					disabled: Boolean(pending),
					title: "Stop the run that is going",
				},
			)
		: button(
				busyWord("scheduledRunNow") ?? "Run now",
				() => schedAct(task, "scheduledRunNow"),
				{
					kind: "t-ghost",
					iconName: "play",
					key: `sched-run:${task.id}`,
					disabled: Boolean(pending),
					title:
						task.place === "cloud"
							? "Start a run in the cloud now"
							: "Start a new chat for this task now",
				},
			);
	const quiet = (word, iconName, label, key) =>
		h(
			"button",
			{
				type: "button",
				class: "t-icon-btn",
				"aria-label": `${label}: ${task.name}`,
				title: busyWord(word) ?? label,
				"data-key": `${key}:${task.id}`,
				disabled: Boolean(pending),
				onclick: () => schedAct(task, word),
			},
			icon(iconName, { size: "sm" }),
		);
	const templateButton = quiet(
		"scheduledCopyTemplate",
		"copy",
		"Copy as a template to share",
		"sched-template",
	);
	const linkButton = task.webhook
		? quiet(
				"scheduledNewWebhook",
				"link",
				"New link (the old one stops working)",
				"sched-link",
			)
		: null;
	const cost30 = runCost(task.costMicros30d);
	const toggleWord = task.enabled ? "pause" : "resume";
	const toggleButton = button(
		busyWord(toggleWord) ?? (task.enabled ? "Pause" : "Resume"),
		() =>
			schedAct(
				task,
				"scheduledSetEnabled",
				{ enabled: !task.enabled },
				toggleWord,
			),
		{
			kind: "t-ghost",
			iconName: task.enabled ? "pause" : "play",
			key: `sched-toggle:${task.id}`,
			disabled: Boolean(pending),
			title: task.enabled
				? "Stop running it on its schedule until you resume it"
				: "Run it on its schedule again, from now",
		},
	);
	// Edit and Delete are quiet icons: Run now is the card's main action.
	const editButton = h(
		"button",
		{
			type: "button",
			class: "t-icon-btn",
			"aria-label": `Edit ${task.name}`,
			title: "Edit",
			"data-key": `sched-edit:${task.id}`,
			disabled: Boolean(pending),
			onclick: () => openScheduledEditor(task),
		},
		icon("edit", { size: "sm" }),
	);
	const deleting = busyWord("scheduledDelete");
	const deleteButton = deleting
		? h("span", { class: "lib-field-hint", text: deleting })
		: h(
				"button",
				{
					type: "button",
					class: "t-icon-btn",
					"aria-label": `Delete ${task.name}`,
					title: "Delete",
					"data-key": `sched-delete:${task.id}`,
					disabled: Boolean(pending),
					onclick: () => schedAct(task, "scheduledDelete"),
				},
				icon("trash", { size: "sm" }),
			);

	// What the latest run left, as links under its answer.
	const outputs = [
		result?.sessionId
			? button(
					"Open chat",
					() => act("scheduledOpenChat", { sessionId: result.sessionId }),
					{ kind: "t-ghost", iconName: "chat", key: `sched-chat:${task.id}` },
				)
			: null,
		// A cloud run's progress, its log and a terminal on its pod.
		last?.cloudTaskId
			? button(running ? "Watch" : "Full log", () => openRun(last), {
					kind: "t-ghost",
					iconName: "terminal",
					key: `sched-detail:${task.id}`,
					title: "What the agent did, step by step, and its full log",
				})
			: null,
		last?.mergeRequestUrl
			? button(
					"Merge request",
					() => act("scheduledOpenMergeRequest", { url: last.mergeRequestUrl }),
					{
						kind: "t-ghost",
						iconName: "merge-request",
						key: `sched-mr:${task.id}`,
					},
				)
			: null,
		// Files the run saved on the HitchQuill server.
		last?.cloudTaskId && last.outputFiles
			? button(
					last.outputFiles === 1 ? "Its file" : `Its ${last.outputFiles} files`,
					() => act("scheduledOpenFiles", { runId: last.cloudTaskId }),
					{
						kind: "t-ghost",
						iconName: "export",
						key: `sched-files:${task.id}`,
						title: "Download them to this computer and open them",
					},
				)
			: null,
		// Pages the run published (private to you).
		...(last?.artifactUrls ?? []).map((url, index, all) =>
			button(
				all.length === 1 ? "Its page" : `Page ${index + 1}`,
				() => act("scheduledOpenLink", { url }),
				{
					kind: "t-ghost",
					iconName: "external",
					key: `sched-page:${task.id}:${index}`,
					title: url,
				},
			),
		),
	].filter(Boolean);

	const resultBox =
		last && (result || running || failed || last.cloudTaskId)
			? h(
					"div",
					{
						class: `lib-sched-latest${failed ? " is-fail" : ""}${running ? " is-running" : ""}`,
					},
					h(
						"div",
						{ class: "lib-sched-latest-head" },
						running
							? h(
									"span",
									{ class: "t-pill", "data-state": "running" },
									dot("running", undefined),
									"Running now",
								)
							: h("span", { text: lastText }),
						h("span", { class: "lib-sched-grow" }),
						strip.length > 1
							? h(
									"span",
									{
										class: "lib-sched-strip",
										role: "img",
										"aria-label": `Last ${strip.length} runs: ${strip.filter((run) => run.status === "failed").length} failed`,
										title: "Recent runs, oldest first",
									},
									strip.map((run) =>
										h("i", { "data-state": run.tone || "none" }),
									),
								)
							: null,
					),
					result?.text
						? h("div", {
								id: answerId,
								class: `lib-sched-answer${expanded ? " is-open" : ""}`,
								text: result.text,
								tabindex: expanded ? "0" : undefined,
							})
						: result?.message && !failed
							? h("p", { class: "lib-row-sub", text: result.message })
							: null,
					expanded && result?.cut
						? h("p", { class: "lib-field-hint", text: CUT_NOTE })
						: null,
					task.cloudNote && task.cloudNote !== lastText
						? h("p", { class: "lib-row-sub", text: task.cloudNote })
						: null,
				)
			: h("p", { class: "lib-row-sub", text: lastText });

	return h(
		"article",
		{
			class: `lib-sched-card${task.enabled ? "" : " is-paused"}${failed || where?.warn || task.notice || task.pausedReason ? " is-attention" : ""}`,
			"aria-label": task.name,
		},
		h(
			"div",
			{ class: "lib-sched-head" },
			dot(
				running ? "running" : failed ? "failed" : task.enabled ? "done" : "",
				undefined,
			),
			h(
				"h3",
				{ class: "lib-sched-name" },
				h("button", {
					type: "button",
					class: "lib-sched-name-btn",
					text: task.name,
					title: expanded
						? "Hide details"
						: "Show the full answer and earlier runs",
					"data-key": `sched-name:${task.id}`,
					"aria-expanded": expanded ? "true" : "false",
					"aria-controls": detailsId,
					onclick: toggleDetails,
				}),
			),
			h("span", { class: "lib-sched-grow" }),
			h(
				"div",
				{ class: "lib-sched-badges" },
				h(
					"span",
					{ class: "lib-badge" },
					icon(task.place === "cloud" ? "globe" : "desktop", { size: "sm" }),
					PLACE_WORDS[task.place] ?? PLACE_WORDS.computer,
				),
				task.webhook
					? h(
							"span",
							{
								class: "lib-badge",
								title:
									task.webhookFilter === "gitlab-merge-request-opened"
										? "Also runs when a merge request is opened in GitLab"
										: "Also runs when another tool contacts its link",
							},
							icon("link", { size: "sm" }),
							"Link",
						)
					: null,
				h("span", {
					class: `lib-badge${task.permissions === "trusted" ? " is-trusted" : ""}`,
					text: permission.badge,
					title: permission.title,
				}),
			),
		),
		h(
			"p",
			{ class: "lib-sched-meta" },
			h("span", { class: "lib-sched-when", text: task.when }),
			` · ${nextText(task, now)}`,
			task.folderName || task.folder
				? ` · ${task.folderName || task.folder}`
				: "",
			cost30 ? ` · ${cost30} in 30 days` : "",
		),
		// Why it is not running, when that needs the person.
		!task.enabled && task.pausedReason
			? h("p", {
					class: "lib-row-sub is-fail",
					text: task.pausedReason,
				})
			: null,
		task.notice
			? h("p", { class: "lib-row-sub is-fail", text: task.notice })
			: null,
		task.retryAt
			? h("p", {
					class: "lib-row-sub",
					text: `It could not start, so it tries again ${friendlyTime(task.retryAt, now, { lower: true })}.`,
				})
			: null,
		where
			? h("p", {
					class: where.warn ? "lib-row-sub is-fail" : "lib-row-sub",
					text: where.text,
				})
			: null,
		task.enabled || last ? resultBox : null,
		schedFailures.has(task.id)
			? h("p", {
					class: "lib-row-sub is-fail",
					role: "alert",
					text: schedFailures.get(task.id),
				})
			: null,
		h(
			"div",
			{
				class: "lib-sched-buttons",
				"aria-busy": pending ? "true" : undefined,
			},
			...outputs,
			h("span", { class: "lib-sched-grow" }),
			task.enabled ? runNowButton : null,
			toggleButton,
			task.enabled ? null : runNowButton,
			templateButton,
			linkButton,
			editButton,
			deleteButton,
		),
		expanded
			? h(
					"div",
					{ class: "lib-sched-runs", id: detailsId },
					h("h4", { class: "lib-field-label", text: "Earlier runs" }),
					earlier.length
						? h(
								"ul",
								{ class: "lib-sched-run-list" },
								earlier.map((run) => {
									const line = runLine(run, now);
									return h(
										"li",
										{ class: "lib-sched-run" },
										dot(line.tone, undefined),
										h("span", { class: "lib-sched-run-when", text: line.when }),
										h("span", {
											class: "lib-sched-run-status",
											text: line.kind
												? `${line.status} · ${line.kind}`
												: line.status,
										}),
										line.sessionId
											? h("button", {
													type: "button",
													class: "lib-link",
													text: "Open chat",
													onclick: () =>
														act("scheduledOpenChat", {
															sessionId: line.sessionId,
														}),
												})
											: run.cloudTaskId
												? h("button", {
														type: "button",
														class: "lib-link",
														text: "Details",
														title: "What this run did, and its full log",
														onclick: () => openRun(run),
													})
												: null,
									);
								}),
							)
						: h("p", { class: "lib-row-sub", text: "No earlier runs." }),
				)
			: null,
	);
}

/** The filter row over the list: All, Running, Needs a look, Paused. */
function scheduledFilters(tasks) {
	const counts = filterCounts(tasks);
	const current = state.schedFilter ?? "all";
	return h(
		"div",
		{
			class: "lib-sched-chips lib-sched-filters",
			role: "group",
			"aria-label": "Show",
		},
		LIST_FILTERS.filter(
			(filter) => filter.id === "all" || counts[filter.id] > 0,
		).map((filter) =>
			h(
				"button",
				{
					type: "button",
					class: `t-chip lib-sched-chip${filter.id === "attention" ? " t-attn" : ""}`,
					"aria-pressed": current === filter.id ? "true" : "false",
					"data-key": `sched-filter:${filter.id}`,
					onclick: () => {
						state.schedFilter = filter.id;
						renderPanel();
					},
				},
				filter.id === "running"
					? dot("running", undefined)
					: filter.id === "attention"
						? dot("failed", undefined)
						: null,
				filter.label,
				h("span", { class: "t-tag", text: String(counts[filter.id]) }),
			),
		),
	);
}

// ---- Sign-ins ---------------------------------------------------------------

const signinsUi = {
	adding: false,
	/** gitlab | databricks | slack | custom */
	service: "custom",
	name: "",
	host: "",
	/** custom: bearer | basic | header | oauth; gitlab: browser | token */
	how: "bearer",
	env: "",
	envTouched: false,
	header: "",
	username: "",
	token: "",
	authorizeUrl: "",
	tokenUrl: "",
	clientId: "",
	clientSecret: "",
	scopes: "",
	/** The sign-in being changed, and what its fields say now. */
	editFor: "",
	edit: {},
	busy: false,
	seen: null,
};

/** A variable name offered from the sign-in's name: jira → JIRA_TOKEN. */
function suggestSigninEnv(name) {
	const base = String(name || "")
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.replace(/^[^A-Z]+/, "");
	return base ? `${base.slice(0, 56)}_TOKEN` : "";
}

/** What a sign-in's row says it is. */
function signinTitle(item) {
	if (item.kind === "slack") return "Slack";
	if (item.kind === "gitlab") return `GitLab · ${item.host}`;
	if (item.kind === "custom") {
		const how =
			{
				bearer: "token",
				basic: "basic auth",
				header: `header ${item.custom?.header ?? ""}`.trim(),
				oauth: "OAuth",
			}[item.custom?.auth] ?? "token";
		return `${item.name} · ${item.host} · ${how} · $${item.custom?.env ?? ""}`;
	}
	return `${item.name} · ${item.host}`;
}

/** The fields a sign-in's Edit form shows, by kind. */
function signinEditFields(item) {
	const fields = [];
	if (item.kind === "databricks" || item.kind === "custom")
		fields.push({
			field: "name",
			label: "Name",
			hint:
				item.kind === "databricks"
					? "The profile name a task uses, like prod in databricks auth token -p prod."
					: undefined,
		});
	if (item.kind !== "slack")
		fields.push({
			field: "host",
			label: item.kind === "databricks" ? "Workspace address" : "Address",
			hint:
				item.kind === "databricks"
					? "A new address must accept this sign-in; otherwise sign in again."
					: undefined,
		});
	if (item.kind === "custom") {
		fields.push({
			field: "env",
			label: "Variable",
			hint: "The environment variable commands find the token in.",
		});
		if (item.custom?.auth === "header")
			fields.push({ field: "header", label: "Header" });
		if (item.custom?.auth === "basic")
			fields.push({ field: "username", label: "User name" });
		if (item.custom?.auth === "oauth")
			fields.push({ field: "scopes", label: "Scopes" });
	}
	if (
		(item.kind === "custom" && item.custom?.auth !== "oauth") ||
		item.kind === "gitlab"
	)
		fields.push({
			field: "token",
			label: "Token",
			secret: true,
			hint:
				item.kind === "gitlab"
					? "A personal access token with the api, read_repository and write_repository scopes."
					: undefined,
		});
	return fields;
}

/** What a sign-in's Edit form starts with. */
function signinEditValues(item) {
	return {
		name: item.name ?? "",
		host: item.host ?? "",
		env: item.custom?.env ?? "",
		header: item.custom?.header ?? "",
		username: item.custom?.username ?? "",
		scopes: item.custom?.scopes ?? "",
		token: "",
	};
}

/** Only what the person changed, trimmed; an empty token keeps the old one. */
function signinChange(item, values) {
	const before = signinEditValues(item);
	const change = {};
	for (const { field } of signinEditFields(item)) {
		const value = String(values[field] ?? "").trim();
		if (field === "token" ? value : value && value !== before[field])
			change[field] = value;
	}
	return change;
}

function renderSignins(data) {
	// The host answered the last action by sending the tab data again.
	if (signinsUi.busy && data !== signinsUi.seen) {
		signinsUi.busy = false;
		if (!data.error) {
			signinsUi.adding = false;
			signinsUi.editFor = "";
			signinsUi.edit = {};
			signinsUi.token = "";
			signinsUi.clientSecret = "";
		}
	}
	if (!data.available)
		return [
			section(
				"Sign-ins",
				undefined,
				[],
				h("p", {
					class: "lib-row-sub",
					text: data.reason ?? "Not available here.",
				}),
			),
		];
	const ui = signinsUi;
	const send = (type, fields) => {
		if (ui.busy) return;
		ui.busy = true;
		ui.seen = state.data.signins;
		act(type, fields);
		renderPanel();
	};
	const startAdding = () => {
		ui.adding = true;
		ui.service = "custom";
		ui.how = "bearer";
		ui.name = "";
		ui.host = "";
		ui.env = "";
		ui.envTouched = false;
		ui.token = "";
		renderPanel();
		focusKey("signin-service");
	};
	const pickService = (service) => {
		ui.service = service;
		if (service === "databricks") {
			ui.host = data.defaultHost || "";
			ui.name = suggestSigninName(
				ui.host,
				data.connections.map((item) => item.name),
			);
		} else if (service === "gitlab") {
			ui.host = data.gitHosts?.[0] ? `https://${data.gitHosts[0]}` : "";
			ui.how = data.gitlabSignInUrl ? "browser" : "token";
		} else if (service === "custom") {
			ui.host = "";
			ui.name = "";
			ui.how = "bearer";
		}
		renderPanel();
	};
	const input = (key, field, props = {}) =>
		h("input", {
			id: key,
			class: "lib-input",
			"data-key": key,
			value: ui[field],
			oninput: (event) => {
				ui[field] = event.target.value;
				if (field === "name" && ui.service === "custom" && !ui.envTouched) {
					ui.env = suggestSigninEnv(event.target.value);
					const env = document.getElementById("signin-env");
					if (env) env.value = ui.env;
				}
				if (field === "env") ui.envTouched = true;
			},
			...props,
		});
	const dropdown = (key, field, options, onPick) =>
		h(
			"select",
			{
				id: key,
				class: "lib-input",
				"data-key": key,
				onchange: (event) => {
					if (onPick) onPick(event.target.value);
					else ui[field] = event.target.value;
				},
			},
			options.map((option) =>
				h("option", {
					value: option.value,
					text: option.label,
					selected: option.value === ui[field],
					...(option.disabled ? { disabled: "" } : {}),
				}),
			),
		);
	const secret = (key, field, props = {}) =>
		input(key, field, { type: "password", autocomplete: "off", ...props });

	const services = [
		{ value: "gitlab", label: "GitLab" },
		{
			value: "databricks",
			label: REFUSED.has("signinAdd")
				? `Databricks (${REFUSED_REASON.toLowerCase()})`
				: "Databricks",
			disabled: REFUSED.has("signinAdd"),
		},
		...(data.slackAvailable &&
		!data.connections.some((item) => item.kind === "slack")
			? [
					{
						value: "slack",
						label: REFUSED.has("signinAddSlack")
							? `Slack (${REFUSED_REASON.toLowerCase()})`
							: "Slack",
						disabled: REFUSED.has("signinAddSlack"),
					},
				]
			: []),
		{ value: "custom", label: "Other service" },
	];

	const fields = [];
	let hint = "";
	let submit = () => {};
	let goLabel = "Add";
	if (ui.service === "databricks") {
		hint =
			"HitchQuill opens your browser to sign in once, then keeps this sign-in fresh on its server, so tasks that run while you're away still work.";
		fields.push(
			schedField(
				"Workspace address",
				input("signin-host", "host", {
					placeholder: "https://your-workspace.cloud.databricks.com",
				}),
				{ id: "signin-host" },
			),
			schedField("Name", input("signin-name", "name", { maxlength: "32" }), {
				id: "signin-name",
				hint: "The profile name a task uses, like prod in databricks auth token -p prod.",
			}),
		);
		goLabel = "Sign in";
		submit = () =>
			send("signinAdd", { name: ui.name.trim(), host: ui.host.trim() });
	} else if (ui.service === "slack") {
		hint =
			"HitchQuill opens your browser to sign in to Slack once, for cloud tasks to read Slack (and post, only for tasks you allow to).";
		goLabel = "Sign in";
		submit = () => send("signinAddSlack", {});
	} else if (ui.service === "gitlab") {
		hint =
			"Your cloud workspace and cloud tasks clone, push and use glab with this.";
		const hosts = data.gitHosts ?? [];
		fields.push(
			schedField(
				"GitLab",
				hosts.length > 1
					? dropdown(
							"signin-host",
							"host",
							hosts.map((host) => ({
								value: `https://${host}`,
								label: host,
							})),
						)
					: input("signin-host", "host", {
							placeholder: "https://gitlab.example.com",
						}),
				{ id: "signin-host" },
			),
			schedField(
				"How",
				dropdown(
					"signin-how",
					"how",
					[
						...(data.gitlabSignInUrl
							? [
									{
										value: "browser",
										label: "Sign in with GitLab in the browser",
									},
								]
							: []),
						{ value: "token", label: "Personal access token" },
					],
					(value) => {
						ui.how = value;
						renderPanel();
					},
				),
				{ id: "signin-how" },
			),
		);
		if (ui.how === "token")
			fields.push(
				schedField("Token", secret("signin-token", "token"), {
					id: "signin-token",
					hint: "A personal access token with the api, read_repository and write_repository scopes.",
				}),
			);
		goLabel = ui.how === "token" ? "Add" : "Sign in";
		submit = () =>
			send("signinAddGitlab", {
				host: ui.host.trim(),
				...(ui.how === "token" ? { token: ui.token } : {}),
			});
	} else {
		hint =
			"Any service your chats and cloud tasks should reach as you. HitchQuill keeps the token encrypted on its server and sets it as the variable you name for commands, so nothing asks you for it again.";
		fields.push(
			schedField(
				"Name",
				input("signin-name", "name", {
					maxlength: "32",
					placeholder: "jira",
				}),
				{ id: "signin-name" },
			),
			schedField(
				"Address",
				input("signin-host", "host", {
					placeholder: "https://jira.example.com",
				}),
				{ id: "signin-host" },
			),
			schedField(
				"How it signs in",
				dropdown(
					"signin-how",
					"how",
					[
						{ value: "bearer", label: "Token (Authorization: Bearer)" },
						{ value: "basic", label: "User name and token (basic auth)" },
						{ value: "header", label: "Token in a header of its own" },
						{ value: "oauth", label: "OAuth sign-in in the browser" },
					],
					(value) => {
						ui.how = value;
						renderPanel();
					},
				),
				{ id: "signin-how" },
			),
			schedField(
				"Variable",
				input("signin-env", "env", {
					maxlength: "64",
					placeholder: "JIRA_TOKEN",
					style: "text-transform: uppercase",
				}),
				{
					id: "signin-env",
					hint: "Commands find the token in this environment variable.",
				},
			),
		);
		if (ui.how === "basic")
			fields.push(
				schedField("User name", input("signin-username", "username"), {
					id: "signin-username",
				}),
			);
		if (ui.how === "header")
			fields.push(
				schedField(
					"Header",
					input("signin-header", "header", { placeholder: "X-Api-Key" }),
					{ id: "signin-header" },
				),
			);
		if (ui.how === "oauth") {
			fields.push(
				schedField(
					"Sign-in address",
					input("signin-authorize", "authorizeUrl", {
						placeholder: "https://auth.example.com/oauth/authorize",
					}),
					{ id: "signin-authorize" },
				),
				schedField(
					"Token address",
					input("signin-tokenurl", "tokenUrl", {
						placeholder: "https://auth.example.com/oauth/token",
					}),
					{ id: "signin-tokenurl" },
				),
				schedField("Client ID", input("signin-client", "clientId"), {
					id: "signin-client",
					hint: data.oauthRedirectUri
						? `Register this callback with the service: ${data.oauthRedirectUri}`
						: undefined,
				}),
				schedField(
					"Client secret (if it has one)",
					secret("signin-secret", "clientSecret"),
					{ id: "signin-secret" },
				),
				schedField(
					"Scopes (optional)",
					input("signin-scopes", "scopes", { placeholder: "read write" }),
					{ id: "signin-scopes" },
				),
			);
			goLabel = "Sign in";
		} else
			fields.push(
				schedField(
					ui.how === "basic" ? "Token or password" : "Token",
					secret("signin-token", "token"),
					{ id: "signin-token" },
				),
			);
		submit = () =>
			send("signinAddCustom", {
				name: ui.name.trim(),
				host: ui.host.trim(),
				auth: ui.how,
				env: ui.env.trim().toUpperCase(),
				...(ui.how === "header" ? { header: ui.header.trim() } : {}),
				...(ui.how === "basic" ? { username: ui.username.trim() } : {}),
				...(ui.how === "oauth"
					? {
							authorizeUrl: ui.authorizeUrl.trim(),
							tokenUrl: ui.tokenUrl.trim(),
							clientId: ui.clientId.trim(),
							clientSecret: ui.clientSecret,
							scopes: ui.scopes.trim(),
						}
					: { token: ui.token }),
			});
	}
	const form = ui.adding
		? h(
				"form",
				{
					class: "lib-sched-editor",
					novalidate: "",
					onsubmit: (event) => {
						event.preventDefault();
						submit();
					},
				},
				h("h2", { class: "lib-section-title", text: "Add a sign-in" }),
				schedField(
					"Service",
					dropdown("signin-service", "service", services, pickService),
					{ id: "signin-service" },
				),
				hint ? h("p", { class: "lib-field-hint", text: hint }) : null,
				...fields,
				h(
					"div",
					{ class: "lib-sched-actions" },
					button(
						ui.busy
							? goLabel === "Sign in"
								? "Waiting for the browser…"
								: "Adding…"
							: goLabel,
						() => form.requestSubmit(),
						{ kind: "t-primary", key: "signin-go", disabled: ui.busy },
					),
					button(
						"Cancel",
						() => {
							ui.adding = false;
							renderPanel();
						},
						{ kind: "t-ghost", key: "signin-cancel", disabled: ui.busy },
					),
				),
			)
		: null;
	const now = new Date();
	const cards = data.connections.map((item) => {
		const words = signinWords(item, now);
		const pasted =
			(item.kind === "custom" && item.custom?.auth !== "oauth") ||
			item.kind === "gitlab";
		const oauthCustom = item.kind === "custom" && item.custom?.auth === "oauth";
		// A browser tab of the cloud workspace signs Databricks in again
		// itself (Databricks opens in a new tab; its address is pasted back).
		const againAction = oauthCustom
			? "signinOauthAgain"
			: (item.kind ?? "databricks") === "databricks" &&
					REFUSED.has("signinAgain") &&
					!REFUSED.has("signinDatabricksPaste")
				? "signinDatabricksPaste"
				: "signinAgain";
		const editing = ui.editFor === item.id;
		const editFields = signinEditFields(item);
		const editInput = (field, props = {}) =>
			h("input", {
				id: `signin-edit-${field}:${item.id}`,
				class: "lib-input",
				"data-key": `signin-edit-${field}:${item.id}`,
				value: ui.edit[field] ?? "",
				oninput: (event) => {
					ui.edit[field] = event.target.value;
				},
				...props,
			});
		const startEditing = () => {
			if (editing) {
				ui.editFor = "";
				ui.edit = {};
			} else {
				ui.editFor = item.id;
				ui.edit = signinEditValues(item);
			}
			renderPanel();
			if (!editing)
				focusKey(
					`signin-edit-${item.status === "needs_sign_in" && pasted ? "token" : editFields[0]?.field}:${item.id}`,
				);
		};
		const editForm = editing
			? h(
					"form",
					{
						class: "lib-sched-editor",
						novalidate: "",
						onsubmit: (event) => {
							event.preventDefault();
							const change = signinChange(item, ui.edit);
							if (!Object.keys(change).length) {
								ui.editFor = "";
								ui.edit = {};
								renderPanel();
								return;
							}
							send("signinEdit", { id: item.id, ...change });
						},
					},
					...editFields.map(({ field, label, hint, secret: hidden }) =>
						schedField(
							label,
							editInput(
								field,
								hidden
									? {
											type: "password",
											autocomplete: "off",
											placeholder: "Leave empty to keep the one it has",
										}
									: {},
							),
							{ id: `signin-edit-${field}:${item.id}`, hint },
						),
					),
					h(
						"div",
						{ class: "lib-sched-actions" },
						button(ui.busy ? "Saving…" : "Save", () => undefined, {
							kind: "t-primary",
							key: `signin-edit-save:${item.id}`,
							attrs: { type: "submit" },
							disabled: ui.busy,
						}),
						button(
							"Cancel",
							() => {
								ui.editFor = "";
								ui.edit = {};
								renderPanel();
							},
							{
								kind: "t-ghost",
								key: `signin-edit-cancel:${item.id}`,
								disabled: ui.busy,
							},
						),
					),
				)
			: null;
		return h(
			"div",
			{ class: "lib-row" },
			h(
				"div",
				{ class: "lib-row-main" },
				h("div", { class: "lib-row-title", text: signinTitle(item) }),
				h("div", {
					class: "lib-row-sub",
					text: `${words.label}. ${words.detail}`,
				}),
				editForm,
			),
			h(
				"div",
				{ class: "lib-row-actions" },
				editFields.length
					? button(editing ? "Close" : "Edit", startEditing, {
							kind:
								item.status === "needs_sign_in" && pasted
									? "t-primary"
									: "t-ghost",
							key: `signin-edit:${item.id}`,
							disabled: ui.busy,
							...allowedHere("signinEdit"),
						})
					: null,
				pasted
					? null
					: button(
							"Sign in again",
							() => send(againAction, { id: item.id, host: item.host }),
							{
								kind: item.status === "needs_sign_in" ? "t-primary" : "t-ghost",
								key: `signin-again:${item.id}`,
								...allowedHere(againAction),
								disabled: ui.busy,
							},
						),
				button("Remove", () => send("signinRemove", { id: item.id }), {
					kind: "t-ghost",
					key: `signin-remove:${item.id}`,
					disabled: ui.busy,
					...allowedHere("signinRemove"),
				}),
			),
		);
	});
	return [
		section(
			"Sign-ins",
			data.connections.length,
			[
				button("Add a sign-in…", () => startAdding(), {
					kind: "t-primary",
					iconName: "plus",
					key: "signin-new",
					disabled: ui.busy,
					...allowedHere("signinAddCustom"),
				}),
			],
			h("p", {
				class: "lib-row-sub",
				text: data.consent || SIGNIN_CONSENT_FALLBACK,
			}),
			data.error ? errorBox(data.error) : null,
			form,
			...(cards.length
				? cards
				: [
						h("p", {
							class: "lib-row-sub",
							text: "No sign-ins yet. Your cloud workspace and cloud tasks have none of your computer's logins; add one here once and they use it without asking you again.",
						}),
					]),
		),
	];
}

function renderScheduled(data) {
	settleScheduledSave(data);
	// A template pasted from the clipboard opens a new task's form, filled.
	if (data.template && data.template !== sched.lastTemplate) {
		sched.lastTemplate = data.template;
		openScheduledEditor(undefined, data.template);
	}
	const now = new Date();
	const tasks = data.tasks ?? [];
	const content = [];
	if (data.error && !sched.form) content.push(errorBox(data.error));
	if (sched.form) content.push(scheduledDialog());
	if (!tasks.length && !sched.form)
		content.push(
			h(
				"div",
				{ class: "lib-empty" },
				h("p", {
					text: "A scheduled task is a saved request that HitchQuill starts for you as a new chat, again and again, on a schedule.",
				}),
				h("p", {
					text: "For example: every Monday at 9am, summarise what changed in the project last week.",
				}),
				h(
					"div",
					{ class: "lib-empty-actions" },
					button("New scheduled task", () => openScheduledEditor(), {
						kind: "t-primary",
						iconName: "plus",
						key: "sched-empty-new",
					}),
				),
			),
		);
	if (tasks.length && SHELL) {
		content.push(...scheduledGroups(tasks, now));
		return content;
	}
	if (tasks.length)
		content.push(
			section(
				"Scheduled tasks",
				tasks.length,
				undefined,
				tasks.length > 2 ? scheduledFilters(tasks) : null,
				h(
					"div",
					{ class: "lib-sched-list" },
					filterTasks(tasks, state.schedFilter ?? "all").map((task) =>
						scheduledCard(task, now),
					),
				),
				h("p", {
					class: "lib-row-sub lib-sched-footnote",
					text: "Tasks that run on this computer need HitchQuill open with that project. If your computer was off at the time, the task runs once when you're back, as long as that was within the last day.",
				}),
			),
		);
	return content;
}

/** The app's Scheduled screen, as in the mocks: tasks by folder, one row each
 * with when it runs and its state. A row opens the task: its result, runs and
 * every action. */
function scheduledGroups(tasks, now) {
	const open = tasks.find((task) => task.id === sched.detail);
	if (open) return scheduledDetail(open, now);
	const groups = new Map();
	for (const task of tasks) {
		const name = task.folderName || task.folder || "No folder";
		if (!groups.has(name)) groups.set(name, []);
		groups.get(name).push(task);
	}
	return [...groups].map(([name, list]) =>
		h(
			"section",
			{ class: "lib-sched-group" },
			h("h2", { class: "lib-sched-group-title" }, icon("folder"), name),
			h(
				"div",
				{ class: "lib-list" },
				list.map((task) => {
					const last = task.last ?? task.runs?.[0];
					const [label, tone] =
						last?.status === "running"
							? ["Running", "blue"]
							: last?.status === "failed"
								? ["Failed", "fail"]
								: task.enabled
									? ["Active", "ok"]
									: ["Paused", ""];
					const openTask = () => {
						sched.detail = task.id;
						renderPanel();
					};
					return row({
						key: `sched-row:${task.id}`,
						lead: icon("clock", { size: "sm" }),
						title: task.name,
						titleAction: openTask,
						sub: `${task.when} · ${nextText(task, now)}`,
						meta: [chip(label, tone)],
					});
				}),
			),
		),
	);
}

/** A run's state as a chip, from runTone's word. */
const RUN_CHIP = {
	done: ["Complete", "ok"],
	running: ["Running", "blue"],
	failed: ["Failed", "fail"],
	waiting: ["Waiting", "warm"],
};

/** Scheduled prompts whose full text is showing (the rest show three lines). */
const schedPromptOpen = new Set();

/** A task's instructions, clamped to a few lines with Show more. */
function schedPromptBlock(task) {
	const open = schedPromptOpen.has(task.id);
	const long = task.prompt.length > 420 || task.prompt.split("\n").length > 3;
	return h(
		"div",
		{ class: "lib-panel-box lib-pad sched-prompt-box" },
		h("div", { class: "lib-eyebrow", text: "WHAT IT DOES" }),
		h("p", {
			class: `sched-prompt${long && !open ? " is-clamped" : ""}`,
			text: task.prompt,
		}),
		long
			? button(
					open ? "Show less" : "Show more",
					() => {
						if (open) schedPromptOpen.delete(task.id);
						else schedPromptOpen.add(task.id);
						renderPanel();
					},
					{ kind: "t-ghost", key: `sched-prompt:${task.id}` },
				)
			: null,
	);
}

/** How long a run took, as "4m 12s", or "" while it runs or when unknown. */
function runDuration(run) {
	const start = Date.parse(run.startedAt ?? "");
	const end = Date.parse(run.finishedAt ?? "");
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
		return "";
	const seconds = Math.round((end - start) / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Every run of a task: when, how it went, how long, what it cost, and Open. */
function schedRunsBox(task, runs, now) {
	if (!runs.length)
		return h(
			"div",
			{ class: "lib-panel-box" },
			h(
				"div",
				{ class: "lib-empty" },
				h("p", { text: "No runs yet. Run now starts its first one." }),
			),
		);
	return h(
		"div",
		{ class: "lib-panel-box" },
		h(
			"div",
			{ class: "lib-list" },
			runs.map((run, i) => {
				const line = runLine(run, now);
				const [word, tone] = RUN_CHIP[line.tone] ?? [line.status, ""];
				const openRun = run.cloudTaskId
					? () =>
							act("scheduledOpenRun", {
								runId: run.cloudTaskId,
								name: task.name,
							})
					: line.sessionId
						? () => act("scheduledOpenChat", { sessionId: line.sessionId })
						: undefined;
				const took = runDuration(run);
				return row({
					key: `sched-history:${task.id}:${i}`,
					lead: icon("clock", { size: "sm" }),
					title: line.when || "A run",
					titleAction: openRun,
					sub: [line.status, took && `took ${took}`, line.kind]
						.filter(Boolean)
						.join(" · "),
					meta: [
						chip(word, tone),
						openRun
							? button(run.cloudTaskId ? "Open run" : "Open chat", openRun, {
									kind: "t-ghost",
									key: `sched-open:${task.id}:${i}`,
								})
							: null,
					],
				});
			}),
		),
	);
}

/** One scheduled task on the app's page, as in the mocks: what it does, its
 * settings as facts, and every run. */
function scheduledDetail(task, now) {
	pageDetail = true;
	const last = task.last ?? task.runs?.[0];
	const running = last?.status === "running";
	const pending = schedPending.get(task.id);
	const busy = (word) =>
		pending?.word === word ? SCHED_ACTION_WORDS[word]?.busy : undefined;
	const toggleWord = task.enabled ? "pause" : "resume";
	const permission =
		PERMISSION_WORDS[task.permissions] ?? PERMISSION_WORDS["read-only"];
	const where = chatLine(task);
	const [stateWord, stateTone] = running
		? ["Running", "blue"]
		: last?.status === "failed"
			? ["Failed", "fail"]
			: task.enabled
				? ["Active", "ok"]
				: ["Paused", ""];
	const fact = (term, ...value) => [
		h("dt", { text: term }),
		h("dd", {}, value),
	];
	const runs = task.runs ?? [];
	return [
		button(
			"All scheduled tasks",
			() => {
				sched.detail = undefined;
				renderPanel();
			},
			{ kind: "t-ghost lib-back", iconName: "chevron-left", key: "sched-back" },
		),
		h(
			"div",
			{ class: "lib-page-head lib-detail-head" },
			h(
				"div",
				{ class: "lib-page-heading" },
				h("div", { class: "lib-eyebrow", text: "SCHEDULED TASK" }),
				h("h1", { class: "lib-page-title" }, task.name),
				h("p", { class: "lib-page-about" }, [
					chip(stateWord, stateTone),
					" ",
					task.when,
					task.enabled
						? ` · next run ${nextText(task, now)
								.replace(/^Next: /, "")
								.replace(/^(Today|Tomorrow)/, (word) => word.toLowerCase())}`
						: "",
				]),
			),
			h(
				"div",
				{ class: "lib-toolbar-actions" },
				running
					? button(
							busy("scheduledStop") ?? "Stop",
							() => schedAct(task, "scheduledStop"),
							{
								kind: "t-primary",
								iconName: "stop",
								key: `sched-stop:${task.id}`,
								disabled: Boolean(pending),
							},
						)
					: button(
							busy("scheduledRunNow") ?? "Run now",
							() => schedAct(task, "scheduledRunNow"),
							{
								kind: "t-primary",
								iconName: "play",
								key: `sched-run:${task.id}`,
								disabled: Boolean(pending),
							},
						),
				button(
					busy(toggleWord) ?? (task.enabled ? "Pause" : "Resume"),
					() =>
						schedAct(
							task,
							"scheduledSetEnabled",
							{ enabled: !task.enabled },
							toggleWord,
						),
					{ key: `sched-toggle:${task.id}`, disabled: Boolean(pending) },
				),
				button("Edit", () => openScheduledEditor(task), {
					key: `sched-edit:${task.id}`,
					disabled: Boolean(pending),
				}),
				button(
					busy("scheduledCopyTemplate") ?? "Duplicate",
					() => schedAct(task, "scheduledCopyTemplate"),
					{
						key: `sched-template:${task.id}`,
						disabled: Boolean(pending),
						title: "Copy it as a template, to paste as a new task",
					},
				),
				button(
					busy("scheduledDelete") ?? "Remove",
					() => schedAct(task, "scheduledDelete"),
					{ key: `sched-delete:${task.id}`, disabled: Boolean(pending) },
				),
			),
		),
		task.prompt ? schedPromptBlock(task) : null,
		h("h2", { class: "lib-detail-subhead", text: `Runs · ${runs.length}` }),
		schedRunsBox(task, runs, now),
		h("h2", { class: "lib-detail-subhead", text: "Settings" }),
		h(
			"div",
			{ class: "lib-panel-box lib-pad" },
			h(
				"dl",
				{ class: "lib-facts" },
				fact("Schedule", task.when),
				fact("Status", chip(stateWord, stateTone)),
				fact(
					"Next run",
					task.enabled ? nextText(task, now).replace(/^Next: /, "") : "—",
				),
				fact("Project", task.folderName || task.folder || "No project"),
				fact(
					"Runs in",
					`${PLACE_WORDS[task.place] ?? PLACE_WORDS.computer} · ${where.text.replace(/^(Runs in|Results go to): /, "")}`,
				),
				fact(
					"Model",
					task.model ? modelDisplayName(task.model) : "HitchQuill's choice",
				),
				fact("What it may do", permission.title),
				fact(
					"Sign-ins",
					task.place === "cloud"
						? "The sign-ins this task was given."
						: "This computer's provider connections. ",
					button("Manage sign-ins", () => act("openSignins"), {
						kind: "t-ghost",
						key: `sched-signins:${task.id}`,
					}),
				),
			),
		),
	];
}

/* ---------- messages ---------- */

window.addEventListener("message", (event) => {
	const message = event.data;
	if (!message || typeof message !== "object") return;
	if (message.type === "edition") {
		const next = message.edition === "business" ? "business" : "developer";
		const server = message.server !== false;
		const shell = message.shell === true;
		TERMINALS = message.terminals !== false;
		const refused = Array.isArray(message.refused) ? message.refused : [];
		if (refused.join() !== [...REFUSED].join()) {
			REFUSED = new Set(refused);
			REFUSED_REASON =
				typeof message.refusedReason === "string" ? message.refusedReason : "";
			renderPanel();
		}
		document.body.dataset.shell = shell ? "on" : "off";
		const page = typeof message.page === "string" ? message.page : undefined;
		if (page !== PAGE) {
			PAGE = page;
			SHELL = shell;
			document.body.dataset.page = page ? "on" : "off";
			applyEdition(next);
			if (page) state.tab = page;
			renderShell();
		}
		if (shell !== SHELL && next === EDITION && server === SERVER) {
			SHELL = shell;
			applyEdition(next);
			if (!TABS.some((tab) => tab.id === state.tab)) state.tab = TABS[0].id;
			renderShell();
		}
		if (next !== EDITION || server !== SERVER) {
			SHELL = shell;
			SERVER = server;
			applyEdition(next);
			if (!TABS.some((tab) => tab.id === state.tab)) state.tab = TABS[0].id;
			persist();
			renderShell();
			post({ type: "tab", tab: state.tab });
		}
		return;
	}
	if (message.type === "usageRun" && message.failed) {
		failUsageRun(message.id);
		return;
	}
	if (message.type === "usageRun" && Array.isArray(message.nodes)) {
		fillUsageRun(message.id, message.nodes);
		return;
	}
	if (message.type === "memoryCount") {
		const next = Number(message.count) || 0;
		if (next !== memoryCount) {
			memoryCount = next;
			renderShell();
		}
		return;
	}
	if (message.type === "signedIn") {
		const next = message.value === true;
		if (next !== signedIn) {
			signedIn = next;
			renderShell();
		}
		return;
	}
	if (message.type === "tab") {
		if (
			TABS.some((tab) => tab.id === message.tab) &&
			message.tab !== state.tab
		) {
			state.tab = message.tab;
			persist();
			renderShell();
		}
		return;
	}
	if (message.type === "mcpActionDone") {
		// The host has finished with the action (it worked, failed or was
		// refused). A run the person already cancelled is not touched.
		if (
			typeof message.id === "string" &&
			stopConnecting(
				message.id,
				typeof message.opId === "string" ? message.opId : undefined,
			) &&
			state.tab === "connectors"
		)
			renderPanel();
		return;
	}
	if (message.type === "budgetStatus") {
		budgetStatus =
			message.status && typeof message.status === "object"
				? message.status
				: null;
		if (budgetDialogHandle && !budgetStatus?.enabled)
			budgetDialogHandle.close();
		if (state.tab === "usage" && state.data.usage) renderPanel();
		return;
	}
	if (message.type === "budgetRequestResult") {
		budgetAnswers.get(message.requestId)?.(message.result);
		budgetAnswers.delete(message.requestId);
		return;
	}
	if (message.type === "feedbackSent") {
		feedback.text = "";
		feedback.files = [];
		feedback.sending = false;
		feedback.error = "";
		closeFeedbackDialog();
		post({ type: "refresh", section: "feedback" });
		return;
	}
	if (message.type === "feedbackReplySent") {
		if (typeof message.id === "string")
			feedbackReplies.drafts.delete(message.id);
		if (feedbackReplies.openId === message.id)
			feedbackReplies.openId = undefined;
		feedbackReplies.sendingId = undefined;
		notice("Your message was sent.", "ok");
		post({ type: "refresh", section: "feedback" });
		renderPanel();
		return;
	}
	if (message.type === "actionDone" && typeof message.opId === "string") {
		schedActionDone(
			message.opId,
			typeof message.error === "string" ? message.error : undefined,
		);
		return;
	}
	if (message.type === "scheduledEdit" && typeof message.id === "string") {
		// The agent sent the person here for a task's form.
		sched.editWanted = message.id;
		openWantedScheduled();
		return;
	}
	if (message.type === "data" && typeof message.section === "string") {
		if (message.section === "connectors") reconcileConnecting(message.data);
		if (message.section === "scheduled" && message.data !== undefined)
			schedDataArrived();
		if (message.section === "usage") state.usageRuns.clear();
		if (message.data !== undefined) state.data[message.section] = message.data;
		state.errors[message.section] = message.error;
		if (state.loading === message.section) state.loading = undefined;
		if (message.section === "scheduled") openWantedScheduled();
		if (message.section === state.tab) {
			if (message.section === "history") {
				const toolbar = document.querySelector(".lib-toolbar-actions");
				toolbar?.replaceChildren(...tabActions());
			}
			renderPanel();
		}
		return;
	}
	if (
		message.type === "busy" &&
		typeof message.action === "string" &&
		message.action.startsWith("updateArtifact:")
	) {
		// One artifact's update: its row says Publishing… until it is done.
		const id = message.action.slice("updateArtifact:".length);
		if (message.busy) state.updating.add(id);
		else state.updating.delete(id);
		renderPanel();
		return;
	}
	if (message.type === "busy" && typeof message.action === "string") {
		state.busy = message.busy ? message.action : undefined;
		const toolbar = document.querySelector(".lib-toolbar-actions");
		toolbar?.replaceChildren(...tabActions());
		return;
	}
	if (message.type === "notice" && typeof message.text === "string") {
		notice(message.text, message.tone === "error" ? "error" : "ok");
		// A failed send leaves the message and files in place to try again.
		if (message.tone === "error" && feedback.sending) {
			feedback.sending = false;
			redrawFeedback();
		}
		// A failed answer keeps its text so it can be sent again.
		if (message.tone === "error" && feedbackReplies.sendingId) {
			feedbackReplies.sendingId = undefined;
			renderPanel();
		}
	}
});

renderShell();
post({ type: "ready" });
