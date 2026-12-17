import { execFile } from "node:child_process";
import * as vscode from "vscode";
import {
	desktopNotificationCommand,
	kindEnabled,
	type NOTIFICATION_EVENT_KEYS,
	NotificationDeduper,
	type NotificationKind,
	notificationStyle,
	routeNotification,
} from "./notificationPlan";

const deduper = new NotificationDeduper();

let log: (message: string) => void = () => undefined;
/** Where to say why a desktop notification could not be shown. */
export function setNotificationLog(write: (message: string) => void): void {
	log = write;
}

export type AttentionNotice = {
	/** Identifies the event; the same key within a few seconds shows once. */
	key: string;
	/** What happened, as a sentence. */
	message: string;
	/** True when the person has to do something (approve, answer, look). */
	urgent?: boolean;
	/** Brings the chat forward. */
	open?: () => void;
	/** What the popup's button for `open` says ("Open chat" unless it opens
	 * something else, like the Review panel). */
	openLabel?: string;
	/** One more action offered on a popup. */
	extra?: { label: string; run: () => void };
	warning?: boolean;
	/** What happened; the Library can switch each kind off. */
	kind?: NotificationKind;
};

/** The settings the Library's Notifications page edits. */
export function readNotificationSettings(): {
	style: ReturnType<typeof notificationStyle>;
	events: Record<(typeof NOTIFICATION_EVENT_KEYS)[number], boolean>;
} {
	const config = vscode.workspace.getConfiguration("hitchquill.notifications");
	return {
		style: notificationStyle(config.get("style", "quiet")),
		events: {
			finished: config.get<boolean>("onFinished", true) !== false,
			needs: config.get<boolean>("onNeedsYou", true) !== false,
			failed: config.get<boolean>("onFailed", true) !== false,
		},
	};
}

function shorten(text: string, max = 140): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Tells the person about a chat event in the least intrusive way that works
 * (see notificationPlan.ts). */
export function notifyAttention(notice: AttentionNotice): void {
	const { style, events } = readNotificationSettings();
	if (!kindEnabled(events, notice.kind ?? "other")) return;
	if (!deduper.firstTime(notice.key)) return;
	const route = routeNotification({
		style,
		windowFocused: vscode.window.state?.focused ?? true,
		// Always try HitchQuill Code's own notification; showDesktop falls back.
		desktopAvailable: true,
		actionable: Boolean(notice.extra),
	});
	if (route === "none") return;
	if (route === "popup") {
		showPopup(notice);
		return;
	}
	// Kept for when the window comes back to the front.
	vscode.window.setStatusBarMessage(
		`${notice.urgent ? "$(bell)" : "$(check)"} ${shorten(notice.message)}`,
		notice.urgent ? 15_000 : 7_000,
	);
	if (route === "desktop") void showDesktop(notice);
}

/** A toast in the editor, with the chat one click away. */
function showPopup(notice: AttentionNotice): void {
	const show = notice.warning
		? vscode.window.showWarningMessage
		: vscode.window.showInformationMessage;
	const openLabel = notice.openLabel ?? "Open chat";
	const actions = [
		...(notice.open ? [openLabel] : []),
		...(notice.extra ? [notice.extra.label] : []),
	];
	void show(shorten(notice.message), ...actions).then((choice) => {
		if (choice === openLabel) notice.open?.();
		else if (notice.extra && choice === notice.extra.label) notice.extra.run();
	});
}

/** HitchQuill Code's own notification: it carries the app's name and icon, and a
 * click brings the window forward and opens the chat. When the system will
 * not show it (or in another editor, where the command does not exist), use
 * the platform's command-line notification if it has one, else a popup in
 * the editor. Never `osascript`: its notifications open Script Editor. */
async function showDesktop(
	notice: AttentionNotice,
	onFailed?: (reason: string) => void,
): Promise<void> {
	let reason: string;
	try {
		const result = await vscode.commands.executeCommand<
			{ supported: boolean; clicked: boolean; error?: string } | undefined
		>("hitchquill.desktopNotify", {
			id: notice.key,
			title: "HitchQuill",
			body: shorten(notice.message, 200),
		});
		if (result?.supported) {
			if (result.clicked) notice.open?.();
			return;
		}
		reason = result?.error || "the system did not show it";
	} catch (error) {
		reason = String(error instanceof Error ? error.message : error);
	}
	log(`[notify] Desktop notification not shown: ${reason}`);
	if (onFailed) {
		onFailed(reason);
		return;
	}
	const fallback = desktopNotificationCommand(
		process.platform,
		"HitchQuill",
		notice.message,
	);
	if (fallback) execFile(fallback.command, fallback.args, () => undefined);
	else showPopup(notice);
}

/** A sample desktop notification so the person can see what they will get,
 * even while the window is in front. Says what happened, because a banner
 * the system quietly drops looks like a button that does nothing. The
 * command resolves only once the banner is clicked or closed, so no word
 * back within a moment means it was shown. */
export async function sendTestNotification(): Promise<{
	ok: boolean;
	text: string;
}> {
	const { style } = readNotificationSettings();
	const failed = new Promise<string>((resolve) => {
		void showDesktop(
			{
				key: `test:${Date.now()}`,
				message: "This is how HitchQuill will tell you a chat finished.",
			},
			resolve,
		);
	});
	const wait = new Promise<undefined>((resolve) =>
		setTimeout(() => resolve(undefined), 2_000),
	);
	const reason = await Promise.race([failed, wait]);
	if (reason !== undefined)
		return {
			ok: false,
			text: `The system did not show a notification (${reason}). In macOS System Settings > Notifications, allow HitchQuill Code.`,
		};
	const note =
		style === "off"
			? " Notifications are Off, so chats will not send one."
			: style === "popups"
				? " Chats currently use in-app pop-ups; choose “Desktop when away” to get these."
				: "";
	return {
		ok: true,
		text: `Sent a test notification. If you did not see it, check macOS System Settings > Notifications > HitchQuill Code.${note}`,
	};
}
