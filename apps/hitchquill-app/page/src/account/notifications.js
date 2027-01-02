// The notification centre under the bell, and how a chat event reaches the
// person. HitchQuill Code's bell opens the editor's notification list, where
// every message the app showed is kept with its buttons; chat events go
// through notificationPlan's rules: a quiet line while the window is in
// front, a desktop notification while it is away, pop-ups if chosen.
import {
	kindEnabled,
	NotificationDeduper,
	notificationKind,
	notificationStyle,
	routeNotification,
} from "@shell/notificationPlan";
import { ago, element } from "../dom.js";
import { placeNotices } from "./notice-place.js";

/** @typedef {import("../context.js").ScreenContext} ScreenContext */
/** @typedef {{ label: string, run: () => void | Promise<void> }} NoticeAction */
/**
 * @typedef {{
 *   id: number, message: string, tone: "info" | "warning" | "error",
 *   at: number, source?: string, actions: NoticeAction[], sticky?: boolean,
 * }} Notice
 */

const MAX = 50;
let next = 1;
/** @type {Notice[]} */
const notices = [];
let unread = 0;
/** @type {Set<() => void>} */
const watchers = new Set();
const deduper = new NotificationDeduper();

function changed() {
	for (const watcher of watchers) watcher();
}

/** Calls `listener` when the list or the unread count changes. @param {() => void} listener */
export function onNotices(listener) {
	watchers.add(listener);
	return () => watchers.delete(listener);
}

export function unreadCount() {
	return unread;
}

export function noticeList() {
	return notices.slice();
}

/**
 * Adds a message to the list (a dot on the bell until it is opened). The same
 * key within a few seconds is kept once.
 * @param {string} message
 * @param {{ tone?: Notice["tone"], source?: string, actions?: NoticeAction[], key?: string, popup?: boolean, sticky?: boolean }} [options]
 */
export function addNotice(message, options = {}) {
	if (options.key && !deduper.firstTime(options.key)) return undefined;
	/** @type {Notice} */
	const notice = {
		id: next++,
		message,
		tone: options.tone ?? "info",
		at: Date.now(),
		actions: options.actions ?? [],
		...(options.source ? { source: options.source } : {}),
		...(options.sticky ? { sticky: true } : {}),
	};
	notices.unshift(notice);
	notices.splice(MAX);
	if (!openPanel) unread++;
	changed();
	if (options.popup) showPopup(notice);
	return notice.id;
}

/** @param {number | undefined} id */
export function removeNotice(id) {
	const at = notices.findIndex((notice) => notice.id === id);
	if (at < 0) return;
	notices.splice(at, 1);
	unread = Math.min(unread, notices.length);
	// A notice that is over (a sign-in that finished) takes its popup with it.
	for (const card of document.querySelectorAll(
		`.hq-notice-popup[data-notice="${id}"]`,
	))
		card.remove();
	changed();
}

export function clearNotices() {
	notices.splice(0);
	unread = 0;
	changed();
}

/** A pop-up in the corner, like the editor's toast, with the notice's buttons.
 * @param {Notice} notice */
function showPopup(notice) {
	let stack = document.querySelector(".hq-notice-popups");
	if (!stack) {
		stack = element("div", "hq-notice-popups");
		stack.setAttribute("role", "status");
		document.body.append(stack);
	}
	const card = element("div", `hq-notice-popup ${notice.tone}`);
	card.dataset.notice = String(notice.id);
	const close = () => card.remove();
	card.append(noticeRow(notice, close, true));
	stack.append(card);
	keepPlaced(/** @type {HTMLElement} */ (stack));
	if (!notice.sticky) setTimeout(close, 9000);
}

/** @type {number | undefined} */
let placing;

/** Keeps the stack off the message box while a notice is up: the box grows as
 * the person types, and screens and panes change under it.
 * @param {HTMLElement} stack */
function keepPlaced(stack) {
	placeNotices(stack);
	placing ??= window.setInterval(() => {
		if (stack.childElementCount) return placeNotices(stack);
		clearInterval(placing);
		placing = undefined;
	}, 250);
}

const ICONS = { info: "info", warning: "warning", error: "error" };

/** @param {Notice} notice @param {() => void} afterAction @param {boolean} [popup] */
function noticeRow(notice, afterAction, popup = false) {
	const row = element("div", `hq-notice ${notice.tone}`);
	const icon = element("span", `codicon codicon-${ICONS[notice.tone]}`);
	icon.setAttribute("aria-hidden", "true");
	const body = element("div", "hq-notice-body");
	body.append(element("div", "hq-notice-message", notice.message));
	const meta = [notice.source ?? "HitchQuill", ago(notice.at)].join(" · ");
	body.append(element("div", "hq-notice-meta", meta));
	if (notice.actions.length) {
		const actions = element("div", "hq-notice-actions");
		notice.actions.forEach((action, index) => {
			const button = element(
				"button",
				index === 0 ? "hq-notice-button primary" : "hq-notice-button",
				action.label,
			);
			button.type = "button";
			button.addEventListener("click", () => {
				afterAction();
				if (!popup) removeNotice(notice.id);
				void action.run();
			});
			actions.append(button);
		});
		body.append(actions);
	}
	const dismiss = element("button", "hq-notice-close");
	dismiss.type = "button";
	dismiss.title = popup ? "Close" : "Clear this notification";
	dismiss.setAttribute("aria-label", dismiss.title);
	dismiss.append(element("span", "codicon codicon-close"));
	dismiss.addEventListener("click", () => {
		if (popup) afterAction();
		else removeNotice(notice.id);
	});
	row.append(icon, body, dismiss);
	return row;
}

/** @type {{ close: () => void } | undefined} */
let openPanel;

/** Opens the list under the bell, or closes it when it is open.
 * @param {HTMLElement} anchor @param {() => void} [onClose] */
export function toggleNotifications(anchor, onClose) {
	if (openPanel) {
		openPanel.close();
		return;
	}
	const host = anchor.closest(".monaco-workbench") ?? document.body;
	const panel = element("div", "hq-profile-menu hq-notices-panel");
	panel.setAttribute("role", "dialog");
	panel.setAttribute("aria-label", "Notifications");
	panel.tabIndex = -1;
	const head = element("div", "hq-notices-head");
	head.append(element("span", "hq-notices-title", "Notifications"));
	const clear = element("button", "hq-notices-clear", "Clear all");
	clear.type = "button";
	clear.addEventListener("click", () => clearNotices());
	head.append(clear);
	const list = element("div", "hq-notices-list");
	panel.append(head, list);
	const draw = () => {
		clear.disabled = !notices.length;
		list.replaceChildren(
			...(notices.length
				? notices.map((notice) => noticeRow(notice, () => close()))
				: [element("div", "hq-notices-empty", "No new notifications")]),
		);
	};
	draw();
	const stop = onNotices(draw);
	const bounds = anchor.getBoundingClientRect();
	panel.style.top = `${Math.round(bounds.bottom + 8)}px`;
	panel.style.right = `${Math.max(8, Math.round(innerWidth - bounds.right))}px`;
	host.append(panel);
	unread = 0;
	anchor.classList.add("open");
	/** @param {MouseEvent} event */
	const onDown = (event) => {
		const target = /** @type {Node} */ (event.target);
		if (panel.contains(target) || anchor.contains(target)) return;
		close();
	};
	/** @param {KeyboardEvent} event */
	const onKey = (event) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		close();
		anchor.focus();
	};
	const close = () => {
		if (!openPanel) return;
		openPanel = undefined;
		stop();
		document.removeEventListener("mousedown", onDown, true);
		panel.removeEventListener("keydown", onKey);
		anchor.classList.remove("open");
		panel.remove();
		onClose?.();
	};
	document.addEventListener("mousedown", onDown, true);
	panel.addEventListener("keydown", onKey);
	openPanel = { close };
	panel.focus();
	changed();
}

/** What a run event means for the person, if anything.
 * @param {any} event @returns {{ type: string, text: string, urgent: boolean, warning?: boolean } | undefined} */
export function runNotice(event, title) {
	const name = title ? `“${title}”` : "A chat";
	switch (event?.type) {
		case "approval_request":
			return {
				type: "approval",
				text: `${name} needs your approval.`,
				urgent: true,
			};
		case "clarification_request":
			return {
				type: "input",
				text: `${name} has a question for you.`,
				urgent: true,
			};
		case "plan_proposal":
			return { type: "plan", text: `${name} proposed a plan.`, urgent: true };
		case "done":
			return event.cancelled
				? undefined
				: { type: "done", text: `${name} finished.`, urgent: false };
		case "error":
			return event.cancelled
				? undefined
				: {
						type: "error",
						text: `${name} stopped: ${String(event.message ?? "something went wrong").slice(0, 160)}`,
						urgent: true,
						warning: true,
					};
		default:
			return undefined;
	}
}

/** The person's notification settings (the Library's Notifications page). */
export function readSettings(value) {
	const settings = value && typeof value === "object" ? value : {};
	const events =
		settings.events && typeof settings.events === "object"
			? settings.events
			: settings;
	return {
		style: notificationStyle(settings.style),
		events: {
			finished: events.finished !== false && events.onFinished !== false,
			needs: events.needs !== false && events.onNeedsYou !== false,
			failed: events.failed !== false && events.onFailed !== false,
		},
	};
}

/**
 * Follows the app's run events and tells the person, the way HitchQuill
 * Code does.
 * @param {ScreenContext} context
 * @param {{ settings: () => unknown, status: (text: string) => void }} hooks
 */
export function followRuns(context, hooks) {
	/** @type {Map<string, string>} */
	const titles = new Map();
	const titleOf = async (folder, sessionId) => {
		if (!titles.has(sessionId)) {
			const chats = await context
				.request("chat.list", folder ? { folder } : {})
				.catch(() => []);
			for (const chat of chats ?? [])
				if (chat?.id) titles.set(chat.id, String(chat.title ?? ""));
		}
		return titles.get(sessionId) || "";
	};
	return context.on("run", async (message) => {
		if (!message?.sessionId || message.child) return;
		// A run whose stream broke ends with an error and no event of its own.
		const event =
			message.event ??
			(message.end && message.error
				? { type: "error", message: message.error }
				: undefined);
		if (!event) return;
		const preview = runNotice(event, "");
		if (!preview) return;
		const { style, events } = readSettings(hooks.settings());
		const kind = notificationKind(preview.type, preview.warning);
		if (!kindEnabled(events, kind)) return;
		const key = `${preview.type}:${message.runId ?? message.sessionId}`;
		if (!deduper.firstTime(key)) return;
		const notice = runNotice(
			event,
			await titleOf(message.folder, message.sessionId),
		);
		if (!notice) return;
		const open = () =>
			context.navigate("workspace", {
				sessionId: message.sessionId,
				...(message.folder ? { folder: message.folder } : {}),
			});
		const focused = document.hasFocus() && !document.hidden;
		const route = routeNotification({
			style,
			windowFocused: focused,
			desktopAvailable: true,
			actionable: false,
		});
		if (route === "none") return;
		addNotice(notice.text, {
			tone: notice.warning ? "warning" : "info",
			source: "Chats",
			actions: [{ label: "Open chat", run: open }],
			popup: route === "popup",
		});
		if (route === "status")
			hooks.status(`${notice.urgent ? "🔔" : "✓"} ${notice.text}`);
		if (route === "desktop") {
			const shown = await context
				.request("account.notify", {
					title: "HitchQuill",
					body: notice.text,
					open: {
						sessionId: message.sessionId,
						...(message.folder ? { folder: message.folder } : {}),
					},
				})
				.catch(() => ({ shown: false }));
			if (!shown?.shown) showPopup(notices[0]);
		}
	});
}
