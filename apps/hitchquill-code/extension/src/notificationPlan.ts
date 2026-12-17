/**
 * How HitchQuill tells you a chat finished or needs you, without a stack of
 * toasts. Editor toasts cannot be styled, pile up, and repeat what the
 * sidebar, the tab marker and the "N need you" status item already show, so
 * by default:
 *  - while the window is in front, a short message in the status bar (or, for
 *    a notice with a button to press, such as a cloud task's merge request, a
 *    pop-up with that button);
 *  - while it is in the background, HitchQuill Code's own desktop notification
 *    (a click opens the chat), or an in-editor popup if the system will not
 *    show one.
 * `popups` brings the toasts back; `off` silences everything but the markers.
 */

export type NotificationStyle = "quiet" | "popups" | "off";
export type NotificationRoute = "none" | "status" | "desktop" | "popup";

export function routeNotification(input: {
	style: NotificationStyle;
	windowFocused: boolean;
	desktopAvailable: boolean;
	/** The notice carries a button the person will want to press (a merge
	 * request to open). A status bar message cannot, so while the window is in
	 * front it is a pop-up instead. */
	actionable?: boolean;
}): NotificationRoute {
	if (input.style === "off") return "none";
	if (input.style === "popups") return "popup";
	if (input.windowFocused) return input.actionable ? "popup" : "status";
	return input.desktopAvailable ? "desktop" : "popup";
}

/** What happened, for the per-event switches in the Library. */
export type NotificationKind = "finished" | "needs" | "failed" | "other";

export type NotificationEvents = Record<
	Exclude<NotificationKind, "other">,
	boolean
>;

export const NOTIFICATION_EVENT_KEYS = ["finished", "needs", "failed"] as const;

/** Maps the event name in a notification key (`done`, `approval`, …) to a kind. */
export function notificationKind(
	eventType: string,
	warning = false,
): NotificationKind {
	switch (eventType) {
		case "done":
			return "finished";
		case "error":
			return "failed";
		case "approval":
		case "input":
		case "plan":
			return "needs";
		case "cloud":
			return warning ? "failed" : "finished";
		default:
			return "other";
	}
}

/** Whether this kind of event may notify. Everything else (model changes and
 * so on) follows the master style only. */
export function kindEnabled(
	events: Partial<NotificationEvents>,
	kind: NotificationKind,
): boolean {
	return kind === "other" ? true : events[kind] !== false;
}

export function notificationStyle(value: unknown): NotificationStyle {
	return value === "popups" || value === "off" ? value : "quiet";
}

/** The command-line fallback for a desktop notification, if the platform has
 * one. HitchQuill Code shows its own notification first (`hitchquill.desktopNotify`);
 * this is only for another editor on Linux. There is none for macOS on
 * purpose: an `osascript` notification belongs to Script Editor, so clicking
 * it opens that app and never the chat. Where there is no command, the caller
 * shows an in-editor popup with an "Open chat" button instead. */
export function desktopNotificationCommand(
	platform: string,
	title: string,
	body: string,
): { command: string; args: string[] } | undefined {
	if (platform === "linux")
		return {
			command: "notify-send",
			args: ["--app-name=HitchQuill", title, body],
		};
	return undefined;
}

/** Collapses repeats of the same event (two parts of the extension can both
 * report one run finishing). */
export class NotificationDeduper {
	private readonly seen = new Map<string, number>();

	constructor(
		private readonly windowMs = 15_000,
		private readonly now: () => number = Date.now,
	) {}

	/** True the first time `key` is seen within the window. */
	firstTime(key: string): boolean {
		const at = this.now();
		const previous = this.seen.get(key);
		if (previous !== undefined && at - previous < this.windowMs) return false;
		this.seen.set(key, at);
		if (this.seen.size > 500)
			for (const [name, time] of this.seen)
				if (at - time >= this.windowMs) this.seen.delete(name);
		return true;
	}
}

/** The prompts the daemon gives an orchestrator itself (its check-ins, the
 * notice that steps are held, the spend notice, the wrap-up). Answering one is
 * routine, so it never notifies; the chat that started the orchestration
 * (orchestration-done-*) is the one that tells the person. */
export function isRoutineOrchestrationPrompt(messageId: unknown): boolean {
	return (
		typeof messageId === "string" && /^orchestration-(?!done-)/.test(messageId)
	);
}

/** A step as far as "is the orchestration still going" needs it. */
export interface StepProgress {
	id?: string;
	runs?: ReadonlyArray<{ status?: string }>;
	contextMetadata?: Record<string, unknown>;
}

const ACTIVE_RUN_STATES = new Set([
	"queued",
	"running",
	"waiting_approval",
	"waiting_input",
	// What the window's live state calls the same.
	"waiting",
	"needs_input",
]);

/**
 * Whether any step of an orchestration is still running, waiting on the
 * person, or waiting to start. The orchestrator's own turns end all the time
 * while it waits for its steps (after creating them, after each check-in), so
 * a turn ending is "finished" only once no step is left.
 */
export function orchestrationHasLiveSteps(
	steps: ReadonlyArray<StepProgress>,
	liveStatus?: (id: string) => string | undefined,
): boolean {
	return steps.some((step) => {
		const status =
			(step.id ? liveStatus?.(step.id) : undefined) ??
			step.runs?.at(-1)?.status ??
			"";
		if (ACTIVE_RUN_STATES.has(status)) return true;
		const meta = step.contextMetadata;
		// Created to wait for others, not started, and not held back for good.
		return (
			Boolean(meta?.orchestrationHeld) &&
			meta?.orchestrationStarted !== true &&
			typeof meta?.orchestrationBlocked !== "string"
		);
	});
}
