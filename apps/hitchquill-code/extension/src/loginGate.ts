import * as vscode from "vscode";
import { showModalInformation, showModalWarning } from "./dialogs";
import {
	type LoginState,
	loginDecision,
	loginGateDisabled,
	PROMPT_HEARTBEAT_MS,
	PROMPT_RECHECK_MS,
	setLoginGatePending,
} from "./loginState";
import type { DaemonClient } from "./rpc";
import { waitForSignedIn } from "./signInWait";

const KEY = "hitchquill.login.state";
const SIGN_IN = "Sign in with Azure AD";

let inFlight: Promise<void> | undefined;

/**
 * Asks for an Entra sign-in whenever there is none: the first launch, after a
 * sign-out, and when a sign-in has expired. HitchQuill is not for use without it:
 * the sign-in token is what lets usage be reported and seen on the admin page.
 *
 * Cancelling, or closing the dialog, ends in a second dialog saying a login is
 * required, and the app closes if that is cancelled too.
 *
 * One window asks at a time (the others wait and look again), and only one ask
 * runs in a window at once.
 */
export function runLoginGate(
	context: vscode.ExtensionContext,
	daemon: DaemonClient,
	output: vscode.OutputChannel,
): Promise<void> {
	if (inFlight) return inFlight;
	if (!loginGateDisabled()) setLoginGatePending(true);
	inFlight = askForLogin(context, daemon, output)
		.catch((error) => output.appendLine(`[login] ${String(error)}`))
		.finally(() => {
			inFlight = undefined;
			// Release the dialogs that were waiting for this one.
			setLoginGatePending(false);
		});
	return inFlight;
}

async function askForLogin(
	context: vscode.ExtensionContext,
	daemon: DaemonClient,
	output: vscode.OutputChannel,
): Promise<void> {
	const disabled = loginGateDisabled();
	const read = () => context.globalState.get<LoginState>(KEY);
	let stopped = false;
	context.subscriptions.push({
		dispose: () => {
			stopped = true;
		},
	});
	// Another window may be showing the dialog. Look again until it is done or
	// has gone away, so a window opened meanwhile is not left without one.
	let token: string | undefined;
	let decision = "wait";
	while (decision === "wait") {
		token = await daemon.storedArtifactToken();
		decision = loginDecision({
			state: read(),
			hasToken: Boolean(token),
			now: Date.now(),
			disabled,
		});
		if (decision === "wait") {
			await new Promise((resolve) => setTimeout(resolve, PROMPT_RECHECK_MS));
			if (stopped) return;
		}
	}
	if (decision === "skip") {
		if (token && !read()?.done)
			await context.globalState.update(KEY, {
				done: true,
			} satisfies LoginState);
		return;
	}

	// Someone who has signed in before is being asked again (a sign-out or an
	// expired token), not welcomed.
	const returning = Boolean(read()?.done);
	const heartbeat = setInterval(() => {
		void context.globalState.update(KEY, {
			...read(),
			promptingSince: Date.now(),
		} satisfies LoginState);
	}, PROMPT_HEARTBEAT_MS);
	// A window that closes or reloads mid-dialog gives the turn to the next one
	// at once rather than when the lock runs out.
	let released = false;
	const release = {
		dispose: () => {
			// Once only: a second call must not clear a lock another window took.
			if (released) return;
			released = true;
			clearInterval(heartbeat);
			const { promptingSince: _lock, ...rest } = read() ?? {};
			void context.globalState.update(KEY, rest satisfies LoginState);
		},
	};
	context.subscriptions.push(release);
	await context.globalState.update(KEY, {
		...read(),
		promptingSince: Date.now(),
	} satisfies LoginState);
	try {
		const first = returning
			? "You are signed out. Sign in to keep using HitchQuill."
			: "Sign in to start using HitchQuill.";
		let message = first;
		for (;;) {
			const choice = await showModalInformation(
				returning ? "Sign in to HitchQuill" : "Welcome to HitchQuill",
				{
					modal: true,
					detail: `${message}\n\nYou sign in with your work account. HitchQuill uses it to know who you are and to show your team's usage.`,
				},
				SIGN_IN,
			);
			if (choice === SIGN_IN) {
				const failure = await signIn(daemon, output);
				if (!failure) {
					await context.globalState.update(KEY, {
						done: true,
					} satisfies LoginState);
					return;
				}
				message = `Sign-in did not finish. ${failure}`;
				continue;
			}
			const sure = await showModalWarning(
				"Login is required to use HitchQuill",
				{
					modal: true,
					detail: "HitchQuill will close if you cancel.",
				},
				SIGN_IN,
			);
			if (sure === SIGN_IN) {
				message = first;
				const failure = await signIn(daemon, output);
				if (!failure) {
					await context.globalState.update(KEY, {
						done: true,
					} satisfies LoginState);
					return;
				}
				message = `Sign-in did not finish. ${failure}`;
				continue;
			}
			await context.globalState.update(KEY, {
				...(returning ? { done: true } : {}),
			} satisfies LoginState);
			await vscode.commands.executeCommand("workbench.action.quit");
			return;
		}
	} catch (error) {
		// Never leave the lock behind: the next launch must be able to ask.
		output.appendLine(`[login] ${String(error)}`);
		await context.globalState.update(KEY, {
			...(returning ? { done: true } : {}),
		} satisfies LoginState);
		throw error;
	} finally {
		release.dispose();
	}
}

/** Opens the browser sign-in and waits for the token to arrive. Returns a reason on failure. */
async function signIn(
	daemon: DaemonClient,
	output: vscode.OutputChannel,
): Promise<string | undefined> {
	let abandoned = false;
	try {
		// Start listening before the browser opens, so a quick sign-in is not missed.
		const arrived = waitForSignedIn(daemon, { cancelled: () => abandoned });
		try {
			await vscode.commands.executeCommand("hitchquill.signInArtifacts");
		} catch (error) {
			abandoned = true;
			throw error;
		}
		return (await arrived)
			? undefined
			: "No sign-in arrived in the browser within five minutes.";
	} catch (error) {
		output.appendLine(`[login] sign-in failed: ${String(error)}`);
		return error instanceof Error ? error.message : String(error);
	}
}
