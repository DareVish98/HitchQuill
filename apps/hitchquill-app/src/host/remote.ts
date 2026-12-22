/**
 * Requests from a browser tab (docs/web-app.md). The same handlers answer
 * them as answer the app's own window, through the same `dispatch`; what
 * differs is decided here, in one place:
 *
 * - A request runs inside `runRemote`, so the host can tell (`isRemote()`).
 * - Links the host would open in the computer's browser go back to the tab,
 *   which opens them itself (`remoteOpen`).
 * - Anything that acts on the computer's own desktop (Finder, opening a
 *   file, the Trash, file pickers, the clipboard) is refused
 *   (`refuseOnComputer`): nobody is sitting at it.
 * - Sign-ins, secrets, security settings, updates and quitting are refused
 *   by name (REFUSED_REMOTELY): a browser session can drive the app, not
 *   change how it is protected.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { RequestError } from "./check.js";
import { dispatch } from "./dispatch.js";
import type { Handlers, HostContext } from "./types.js";

type RemoteCall = { open: string[] };

const calls = new AsyncLocalStorage<RemoteCall>();

/** Requests a browser tab may not make: they change how the app is
 * protected, sign in or out (those flows finish on the computer), or act on
 * the app itself. */
export const REFUSED_REMOTELY: ReadonlySet<string> = new Set([
	"account.cancelSignIn",
	"account.copySupportDetails",
	"account.databricksSignIn",
	"account.provider.done",
	"account.provider.save",
	"account.quit",
	"account.signIn",
	"account.signOut",
	"account.updates.open",
	"account.remote.set",
	"app.update.install",
	"app.update.restart",
	"library.addMcp",
	"library.manageCustomAgents",
	"library.manageMcp",
	"library.setMcpToken",
	"library.signIn",
	"library.signInArtifacts",
	"library.signOut",
	"library.signinAdd",
	"library.signinAddSlack",
	"library.signinAgain",
	"library.signinRemove",
	"library.trustSkill",
]);

export const ON_COMPUTER =
	"works only in HitchQuill on the computer, not from the browser";

/** Whether the request being answered came from a browser tab. */
export function isRemote(): boolean {
	return calls.getStore() !== undefined;
}

/** For a browser tab's request, hands an https link back to the tab to open
 * and says so; false otherwise (the caller opens it here as usual). */
export function remoteOpen(url: string): boolean {
	const call = calls.getStore();
	if (!call) return false;
	if (!/^https:\/\//.test(url))
		throw new RequestError(`Opening files ${ON_COMPUTER}`);
	if (call.open.length < 5) call.open.push(url);
	return true;
}

/** Throws for a browser tab's request: `what` happens on the computer. */
export function refuseOnComputer(what: string): void {
	if (isRemote()) throw new RequestError(`${what} ${ON_COMPUTER}`);
}

export type RemoteAnswer =
	{ ok: true; result: unknown; open?: string[] } | { ok: false; error: string };

/** Answers one request from a browser tab. Never throws: a refusal or a
 * failure is an answer too. */
export async function dispatchRemote(
	handlers: Handlers,
	input: unknown,
	context: HostContext,
): Promise<RemoteAnswer> {
	const call: RemoteCall = { open: [] };
	try {
		const kind =
			input && typeof input === "object" && !Array.isArray(input)
				? (input as { kind?: unknown }).kind
				: undefined;
		if (typeof kind === "string" && REFUSED_REMOTELY.has(kind))
			throw new RequestError(`That ${ON_COMPUTER}`);
		const result = await calls.run(call, () =>
			dispatch(handlers, input, context),
		);
		return {
			ok: true,
			result: result === undefined ? null : result,
			...(call.open.length ? { open: call.open } : {}),
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
