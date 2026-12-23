// What the shell's search and profile rows run. They name HitchQuill Code
// commands (src/shellLogic.ts); this app runs its own action for each one it
// has, and leaves out the editor-only ones.

import {
	checkForUpdates,
	chooseThemeColours,
	copySupportDetails,
	gettingStarted,
	openDashboard,
	reconcileUsage,
	setupProvider,
	showShortcuts,
} from "./account/dialogs.js";
import {
	restartDaemons,
	signIn,
	signOut,
	toggleChatCopies,
	toggleRemoteControl,
} from "./account/index.js";

import { inBrowserTab } from "./here.js";

/** @typedef {import("./context.js").ScreenContext} ScreenContext */

/** @type {Record<string, (context: ScreenContext, arg?: string) => void | Promise<void>>} */
export const COMMANDS = {
	"hitchquill.shell.navigate": (context, arg) =>
		context.navigate(arg ?? "headquarters"),
	"hitchquill.newChat": (context) =>
		context.navigate("workspace", { newChat: true }),
	"hitchquill.openSession": (context, arg) =>
		context.navigate("workspace", { sessionId: arg }),
	"hitchquill.openLibrary": (context, arg) =>
		context.navigate("library", { tab: arg }),
	// Models, approvals and notifications: the Library's Notifications tab
	// holds what the app has of them.
	"hitchquill.openSettings": (context) =>
		context.navigate("library", { tab: "notifications" }),
	// The profile menu and ⌘K's Settings group (src/host/account.ts).
	"hitchquill.chooseThemeColours": (context) => chooseThemeColours(context),
	"workbench.action.openGlobalKeybindings": (context) => showShortcuts(context),
	"hitchquill.setupProvider": (context) => setupProvider(context),
	"hitchquill.openDashboard": (context) => openDashboard(context),
	"hitchquill.reconcileUsage": (context) => reconcileUsage(context),
	"hitchquill.showWelcome": (context) => gettingStarted(context),
	// As in HitchQuill Code: the Library's My feedback, with its Send button.
	"hitchquill.sendFeedback": (context) =>
		context.navigate("library", { tab: "feedback" }),
	"hitchquill.copySupportDetails": (context) => copySupportDetails(context),
	"hitchquill.checkForUpdates": (context) => checkForUpdates(context),
	"hitchquill.signInArtifacts": () => {
		void signIn();
	},
	"hitchquill.signOut": () => signOut(),
	"hitchquill.restartDaemon": () => restartDaemons(),
	// This app only: using this computer from a browser (docs/web-app.md).
	"hitchquill.remoteControl": () => toggleRemoteControl(),
	// The server's copy of this computer's chats (docs/design/cloud-workspace.md).
	"hitchquill.chatCopies": () => toggleChatCopies(),
};

/** What only the person at the computer does: signing it in or out, its
 * model provider, its updates, and whether browsers may use it. A browser
 * tab is not offered these (in the profile menu or the search). */
export const COMPUTER_ONLY = new Set([
	"hitchquill.signInArtifacts",
	"hitchquill.signOut",
	"hitchquill.checkForUpdates",
	"hitchquill.setupProvider",
	"hitchquill.remoteControl",
	"hitchquill.chatCopies",
]);

/** @param {{ command: string }} item */
export function runnable(item) {
	return (
		Object.hasOwn(COMMANDS, item.command) &&
		!(inBrowserTab() && COMPUTER_ONLY.has(item.command))
	);
}

/** @param {ScreenContext} context @param {{ command: string, arg?: string }} item */
export function run(context, item) {
	return COMMANDS[item.command]?.(context, item.arg);
}
