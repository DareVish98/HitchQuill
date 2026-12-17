import * as vscode from "vscode";
import { showModalWarning } from "./dialogs";
import { isBusiness } from "./edition";
import { waitForLoginGate } from "./loginState";

export { DATABRICKS_SIGN_IN_ERROR } from "./databricksSignInError";

const SIGN_IN = "Sign in with Databricks";
/** After Cancel, stay quiet this long; failures still say why inline. */
const QUIET_MS = 15 * 60_000;

let asking = false;
let quietUntil = 0;

/**
 * Asks once to sign in with Databricks. Every daemon (one per repository)
 * reports the same dead sign-in, often several times a second, so this
 * holds a single dialog open and then stays quiet for a while after
 * Cancel. A successful sign-in clears the quiet period.
 */
export async function promptDatabricksSignIn(
	reason: "required" | "expired" | "cli" = "expired",
): Promise<void> {
	if (asking || Date.now() < quietUntil) return;
	asking = true;
	try {
		// A new user answers the Azure AD sign-in first.
		await waitForLoginGate();
		// Business users are not told about Databricks: it is their work sign-in
		// to the models HitchQuill uses.
		const business = isBusiness();
		const choice = await showModalWarning(
			business
				? reason === "required"
					? "Sign in to let HitchQuill use its AI models."
					: "Your sign-in to HitchQuill's AI models has expired."
				: reason === "required"
					? "Sign in with Databricks to use HitchQuill."
					: "Your Databricks sign-in has expired.",
			{
				modal: true,
				detail: business
					? "Chats and usage need it, so nothing works until you sign in. It opens your browser and takes a few seconds."
					: "Chat, models and usage prices all need it, so nothing works until you sign in. It opens your browser and takes a few seconds.",
			},
			business ? "Sign in" : SIGN_IN,
		);
		if (choice === SIGN_IN || choice === "Sign in")
			await vscode.commands.executeCommand("hitchquill.signInWithDatabricks");
		else quietUntil = Date.now() + QUIET_MS;
	} finally {
		asking = false;
	}
}

/** A sign-in succeeded: the next failure should ask again straight away. */
export function databricksSignedIn(): void {
	quietUntil = 0;
}
