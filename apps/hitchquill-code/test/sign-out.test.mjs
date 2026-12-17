import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

test("Sign out is the last row of the Library list, in both views, only while signed in", async () => {
	const rail = await read("src/librarySections.ts");
	assert.match(
		rail,
		/label: "Sign out",[\s\S]*?command: "hitchquill\.signOut"/,
		"the row runs the sign-out command",
	);
	// After whichever list the view shows, so it is at the very bottom.
	assert.match(
		rail,
		/this\.signIn\?\.signedIn \? \[\.\.\.sections, SIGN_OUT_SECTION\] : sections/,
	);
	assert.match(rail, /isBusiness\(\)\s*\? \[\.\.\.BUSINESS_SECTIONS/);
	// The list redraws when someone signs in or out.
	assert.match(rail, /signIn\?\.onSignInChanged\(/);
});

test("the edition service tells the list when sign-in changes", async () => {
	const service = await read("src/editionService.ts");
	assert.match(
		service,
		/readonly onSignInChanged = this\.signInChanges\.event/,
	);
	assert.match(
		service,
		/onArtifactAuthChanged\(\(update\) => \{[\s\S]*?this\.signInChanges\.fire\(\)/,
	);
});

test("signing out asks first, keeps chats, and clears the stored sign-in", async () => {
	const source = await read("src/extension.ts");
	const command = source.match(
		/command\("hitchquill\.signOut", async \(\) => \{[\s\S]*?\n\t\t\}\),/,
	)?.[0];
	assert.ok(command, "the command is registered");
	assert.match(command, /showModalWarning\(/);
	assert.match(command, /Your chats and files stay on this computer/);
	assert.match(command, /client\.signOutArtifacts\(\)/);
	assert.match(command, /client\.artifactsSignedOut\(\)/);
	// Databricks is the key to the models: it goes too, and the confirmation says so.
	assert.match(command, /of Databricks on this computer/);
	assert.match(
		command,
		/clearCredential\(\s*CredentialKey\.databricksOAuthRefreshToken,\s*false,?\s*\)/,
	);
	// Every daemon restarts, so none keeps the token in memory.
	assert.match(command, /daemon\.restart\(\)/);
	assert.match(command, /pool\.restartRunning\(\)/);
	assert.match(command, /Signed out of HitchQuill and Databricks/);
	assert.match(source, /new LibrarySectionsTree\(edition\)/);
	const pkg = JSON.parse(await read("package.json"));
	assert.ok(
		pkg.contributes.commands.some(
			(entry) => entry.command === "hitchquill.signOut",
		),
	);
});
