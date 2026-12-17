import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

// The redesign moved the chat header and composer chips into editor title
// actions. These cover the ones that have no in-webview button any more.
test("chat actions from the old header and composer chips stay reachable", async () => {
	const [manifest, extension, multiChat, chat, chatView] = await Promise.all([
		read("../extension/package.json"),
		read("../extension/src/extension.ts"),
		read("../extension/src/multiChat.ts"),
		read("../extension/src/chat.ts"),
		read("../extension/media/chat.js"),
	]);
	const { contributes } = JSON.parse(manifest);
	const chatWhen = "activeWebviewPanelId == hitchquill.chatPanel";
	const titleActions = contributes.menus["editor/title"]
		.filter((entry) => entry.when === chatWhen)
		.map((entry) => entry.command);
	const palette = contributes.menus.commandPalette
		.filter((entry) => entry.when === chatWhen)
		.map((entry) => entry.command);
	const declared = new Set(contributes.commands.map((item) => item.command));
	for (const command of [
		"hitchquill.forkCurrentChat",
		"hitchquill.exportCurrentChat",
		"hitchquill.switchChatBranch", // was the composer's branch chip
		"hitchquill.openChatChanges", // was the composer's changes chip
		"hitchquill.openChatFolder", // was the composer's folder chip
		"hitchquill.openReview",
	]) {
		assert.ok(declared.has(command), `${command} is declared`);
		assert.ok(titleActions.includes(command), `${command} is in the title`);
		assert.match(
			extension,
			new RegExp(`command\\("${command.replaceAll(".", "\\.")}"`),
		);
	}
	for (const command of [
		"hitchquill.switchChatBranch",
		"hitchquill.openChatChanges",
		"hitchquill.openChatFolder",
	])
		assert.ok(palette.includes(command), `${command} in the palette`);
	// The commands reach the chat's message handlers.
	assert.match(multiChat, /this\.current\(\)\?\.switchBranch\(\)/);
	assert.match(multiChat, /this\.current\(\)\?\.openAllChanges\(\)/);
	assert.match(multiChat, /this\.current\(\)\?\.openFolder\(\)/);
	assert.match(chat, /this\.receive\(\{ type: "gitCheckout" \}\)/);
	assert.match(chat, /this\.receive\(\{ type: "openFolder" \}\)/);
	// Fork and export also stay slash commands.
	assert.match(chatView, /"\/fork": "fork"/);
	assert.match(chatView, /"\/export": "export"/);
	// PDF/DOCX drops and pastes go through attachFileBytes, which the host
	// decodes (it replaced attachDocument).
	assert.match(chatView, /type: "attachFileBytes"/);
	assert.match(chat, /message\.type === "attachFileBytes"/);
});
