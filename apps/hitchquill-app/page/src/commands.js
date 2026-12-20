// What the shell's search and profile rows run. They name HitchQuill Code
// commands (src/shellLogic.ts); this app runs its own action for each one it
// has, and leaves out the editor-only ones.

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
	"hitchquill.openSettings": (context) =>
		context.navigate("library", { tab: "settings" }),
};

/** @param {{ command: string }} item */
export function runnable(item) {
	return Object.hasOwn(COMMANDS, item.command);
}

/** @param {ScreenContext} context @param {{ command: string, arg?: string }} item */
export function run(context, item) {
	return COMMANDS[item.command]?.(context, item.arg);
}
