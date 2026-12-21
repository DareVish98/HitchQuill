/**
 * Library → Notifications: how HitchQuill tells the person a chat finished,
 * failed or needs them, kept in the app's settings ("notifications"), where
 * whatever raises a notice reads it (notificationSettings below).
 */
import { accountService } from "./account.js";
import { flag, oneOf } from "./check.js";
import type { Reply } from "./library-common.js";
import { type Handlers, type HostContext, handler } from "./types.js";

export const STYLES = ["quiet", "popups", "off"] as const;
export type NotificationSettings = {
	style: (typeof STYLES)[number];
	events: { finished: boolean; needs: boolean; failed: boolean };
};

const KEY = "notifications";

export function notificationSettings(
	context: Pick<HostContext, "settings">,
): NotificationSettings {
	const saved = context.settings.get<Partial<NotificationSettings>>(KEY) ?? {};
	return {
		style: STYLES.includes(saved.style as never)
			? (saved.style as NotificationSettings["style"])
			: "quiet",
		events: {
			finished: saved.events?.finished !== false,
			needs: saved.events?.needs !== false,
			failed: saved.events?.failed !== false,
		},
	};
}

export const notificationHandlers: Handlers = {
	"library.setNotification": handler(
		(input) => {
			const field = oneOf(input.field, "field", [
				"style",
				"finished",
				"needs",
				"failed",
			] as const);
			return field === "style"
				? { field, value: oneOf(input.value, "value", STYLES) }
				: { field, value: flag(input.value, "value") };
		},
		async ({ field, value }, context): Promise<Reply> => {
			const current = notificationSettings(context);
			const next: NotificationSettings =
				field === "style"
					? { ...current, style: value as NotificationSettings["style"] }
					: { ...current, events: { ...current.events, [field]: value } };
			await context.settings.set(KEY, next);
			return { refresh: ["notifications"] };
		},
	),
	// Sends one desktop notification now, and says what the style chosen
	// means for real ones.
	"library.testNotification": handler(
		() => ({}),
		async (_params, context): Promise<Reply> => {
			const { shown } = await (await accountService(context)).notify(
				{
					title: "HitchQuill",
					body: "This is how HitchQuill will tell you a chat finished.",
				},
				true,
			);
			if (!shown)
				return {
					notice: {
						text: "This computer could not show a notification. Check System Settings > Notifications > HitchQuill.",
						tone: "error",
					},
				};
			const { style } = notificationSettings(context);
			const note =
				style === "off"
					? " Notifications are Off, so chats will not send one."
					: style === "popups"
						? " Chats currently use in-app pop-ups; choose “Desktop when away” to get these."
						: "";
			return {
				notice: {
					text: `Sent a test notification. If you did not see it, check System Settings > Notifications > HitchQuill.${note}`,
					tone: "ok",
				},
			};
		},
	),
};
