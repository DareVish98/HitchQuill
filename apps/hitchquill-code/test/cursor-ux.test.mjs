import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const extensionUrl = new URL("../extension/", import.meta.url);

test("agent pane toggle has a conditional configurable default binding", async () => {
	const manifest = JSON.parse(
		await readFile(new URL("package.json", extensionUrl), "utf8"),
	);
	const binding = manifest.contributes.keybindings.find(
		(item) => item.command === "hitchquill.toggleAgentPane",
	);
	assert.equal(binding.mac, "cmd+alt+b");
	assert.equal(binding.key, "ctrl+alt+b");
	assert.match(binding.when, /defaultKeybindingEnabled/);
	assert.match(binding.when, /!terminalFocus/);
	assert.equal(
		manifest.contributes.configuration.properties[
			"hitchquill.agentPane.defaultKeybindingEnabled"
		].default,
		true,
	);
});

test("drop context is bounded and edit review exposes hunk commands", async () => {
	const [manifestText, contextSource, chatSource, diffSource] =
		await Promise.all([
			readFile(new URL("package.json", extensionUrl), "utf8"),
			readFile(new URL("src/context.ts", extensionUrl), "utf8"),
			readFile(new URL("media/chat.js", extensionUrl), "utf8"),
			readFile(new URL("src/diffs.ts", extensionUrl), "utf8"),
		]);
	const manifest = JSON.parse(manifestText);
	const settings = manifest.contributes.configuration.properties;
	assert.equal(settings["hitchquill.context.drop.maxFiles"].default, 50);
	assert.equal(settings["hitchquill.context.drop.maxFileBytes"].default, 0);
	assert.equal(settings["hitchquill.context.drop.maxTotalBytes"].default, 0);
	assert.match(contextSource, /symbolic links are not followed/);
	assert.match(contextSource, /Binary file, not attached/);
	assert.match(contextSource, /decodeTextBytes/);
	assert.match(contextSource, /persistedContent: false/);
	assert.match(chatSource, /text\/uri-list/);
	assert.match(chatSource, /application\/vnd\.code\.uri-list/);
	assert.match(chatSource, /CodeFiles/);
	assert.match(chatSource, /ResourceURLs/);
	assert.match(chatSource, /CodeEditors/);
	assert.match(chatSource, /event\.stopPropagation\(\)/);
	// Pasted text stays in the box; it is no longer sent to the host as a chip.
	assert.doesNotMatch(chatSource, /attachPastedText/);
	assert.match(chatSource, /originalBytes: file\.size/);
	assert.doesNotMatch(chatSource, /file\.size > 256_000/);
	assert.match(chatSource, /chooseResources/);
	for (const command of [
		"hitchquill.acceptEditHunk",
		"hitchquill.rejectEditHunk",
		"hitchquill.acceptEditFile",
		"hitchquill.rejectEditFile",
		"hitchquill.applySelectedEdits",
	]) {
		assert.ok(
			manifest.contributes.commands.some((item) => item.command === command),
			`${command} is contributed`,
		);
	}
	assert.match(diffSource, /vscode\.diff/);
	assert.match(diffSource, /beforeHash/);
	assert.match(diffSource, /acceptedHunks/);
});
