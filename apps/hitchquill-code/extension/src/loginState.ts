/**
 * When the Entra sign-in is asked for. Pure, so the rules can be tested without
 * the editor. The state lives in global storage, which every window of the app
 * shares, so two windows never show the dialog at once.
 *
 * HitchQuill needs a sign-in to be used: whenever there is none (a first launch, a
 * sign-out, an expired token) the person is asked, at launch and as soon as it
 * ends.
 */
export type LoginState = {
	/** Set once a sign-in has completed on this machine (wording only). */
	done?: boolean;
	/** Renewed while one window is showing the sign-in dialog. */
	promptingSince?: number;
};

/**
 * A window showing the dialog renews `promptingSince` every
 * `PROMPT_HEARTBEAT_MS`, so a window that closed or reloaded mid-dialog (the
 * person opened a repository, say) stops renewing it and the next window may ask
 * within `PROMPT_LOCK_MS`, not ten minutes later.
 */
export const PROMPT_LOCK_MS = 2 * 60_000;
export const PROMPT_HEARTBEAT_MS = 30_000;
/** How often a window that is waiting for the lock looks again. */
export const PROMPT_RECHECK_MS = 5_000;

export type LoginDecision =
	/** Signed in, or the gate is off: ask nothing. */
	| "skip"
	/** Another window is showing the dialog right now. */
	| "wait"
	| "prompt";

export function loginDecision(input: {
	state: LoginState | undefined;
	hasToken: boolean;
	now: number;
	disabled: boolean;
}): LoginDecision {
	if (input.disabled || input.hasToken) return "skip";
	const since = input.state?.promptingSince;
	if (since !== undefined && input.now - since < PROMPT_LOCK_MS) return "wait";
	return "prompt";
}

let pending = false;
const waiters = new Set<() => void>();

/**
 * Other first-run dialogs (provider setup, Databricks sign-in) wait while the
 * Azure AD sign-in is still to be asked or answered, so a new user sees one
 * question at a time and the required one first. Nothing waits unless the
 * window marked the gate pending, so a window without the gate (tests, a
 * disabled gate) never blocks.
 */
export function setLoginGatePending(value: boolean): void {
	pending = value;
	if (!value) {
		for (const resolve of waiters) resolve();
		waiters.clear();
	}
}

export function waitForLoginGate(): Promise<void> {
	return pending
		? new Promise((resolve) => {
				waiters.add(resolve);
			})
		: Promise.resolve();
}

/**
 * Whether this build asks for a sign-in at all. Off by default, so HitchQuill works
 * with nothing but a model provider; an organisation's build turns it on with
 * `"hitchquill.login.required": true` in its config.json (see defaultConfig.ts).
 */
let required = false;

export function setLoginRequired(value: boolean): void {
	required = value;
}

/** The gate is off unless the build requires a sign-in, and for tests and CI runs. */
export function loginGateDisabled(
	env: NodeJS.ProcessEnv = process.env,
	isRequired: boolean = required,
): boolean {
	return (
		!isRequired ||
		env.HITCHQUILL_SKIP_LOGIN === "1" ||
		env.HITCHQUILL_SKIP_DEFAULT_CONFIG === "1"
	);
}
