import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

test("the Library window has Sign out under its last section, while signed in (classic layout)", async () => {
	const view = await read("media/library.js");
	// After the section list, not one of its tabs, and only when signed in.
	// The app layout has it in the top bar's profile menu instead.
	assert.match(
		view,
		/tabs,\s*\/\/ Not a section[\s\S]*?signedIn && !SHELL\s*\? h\("button", \{[\s\S]*?text: "Sign out",\s*onclick: \(\) => act\("signOut"\)/,
	);
	assert.match(view, /message\.type === "signedIn"/);
	const host = await read("src/library.ts");
	assert.match(
		host,
		/case "signOut":\s*return void \(await run\("hitchquill\.signOut"\)\)/,
	);
	// The host says whether someone is signed in at start and when it changes.
	assert.match(host, /private postSignedIn\(\)/);
	assert.match(host, /edition\.onSignInChanged\(/);
	assert.match(host, /await this\.postSignedIn\(\)/);
});

test("the Library window's Sign out fits the narrow layout too", async () => {
	const css = await read("media/library.css");
	assert.match(css, /\.lib-signout \{\s*margin-top: var\(--t-space-2\);/);
	assert.match(css, /grid-template-columns: auto minmax\(0, 1fr\) auto;/);
});
