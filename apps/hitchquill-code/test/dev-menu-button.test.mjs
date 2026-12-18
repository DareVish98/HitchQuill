import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");

// The developer edition had no way to the Menu (HitchQuill Home) with editors
// open: the button and the Command Palette entry were business only.

test("the Menu button in the chat list is shown in both editions (the app shell's top bar has its own)", () => {
	const launcher = read("media/launcher.js");
	// Hidden only in the app shell, whatever the edition.
	assert.match(launcher, /menuButton\.hidden = shell;/);
	assert.doesNotMatch(launcher, /menuButton\.hidden = !business/);
	// Library stays a business shortcut; the developer edition has the activity bar.
	assert.match(launcher, /libraryButton\.hidden = !business/);
	// The chat list still opens it through the same command.
	const multi = read("src/multiChat.ts");
	assert.match(
		multi,
		/message\.type === "businessMenu"\)\s*await vscode\.commands\.executeCommand\("hitchquill\.businessMenu"\)/,
	);
});

test("HitchQuill: Menu is in the Command Palette for the developer edition too", () => {
	const manifest = JSON.parse(read("package.json"));
	const hidden = manifest.contributes.menus.commandPalette.filter(
		(entry) => entry.command === "hitchquill.businessMenu",
	);
	assert.deepEqual(hidden, []);
	const command = manifest.contributes.commands.find(
		(entry) => entry.command === "hitchquill.businessMenu",
	);
	assert.equal(command?.title, "Menu");
	assert.equal(command?.category, "HitchQuill");
});
