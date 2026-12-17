import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

test("how much thinking shows is a setting with four levels, folded by default", () => {
	const manifest = JSON.parse(read("../extension/package.json"));
	const setting =
		manifest.contributes.configuration.properties["hitchquill.chat.thinking"];
	assert.deepEqual(setting.enum, ["hidden", "folded", "live", "open"]);
	assert.equal(setting.default, "folded");
	assert.equal(setting.enumDescriptions.length, setting.enum.length);
	// It says what the setting cannot do.
	assert.match(setting.markdownDescription, /reasoning effort/i);
});

test("the chat page is told the setting at start and when it changes", () => {
	const chat = read("../extension/src/chat.ts");
	assert.match(chat, /this\.postThinkingDisplay\(\);/);
	assert.doesNotMatch(chat, /postMultitask/);
	assert.match(
		chat,
		/affectsConfiguration\("hitchquill\.chat\.thinking"\)\)\s*this\.postThinkingDisplay\(\)/,
	);
	// An unknown value falls back to the default.
	assert.match(chat, /includes\(value\)\s*\? value\s*: "folded"/);
});

test("each level changes what the page builds", () => {
	const js = read("../extension/media/chat.js");
	// Hidden: no card for new thinking, none restored from history.
	assert.match(
		js,
		/if \(thinkingDisplay === "hidden"\) \{\s*\/\/ Nothing to build\./,
	);
	assert.match(js, /if \(thinkingDisplay === "hidden"\) return;/);
	// Live and open: the card is open while it streams.
	assert.match(
		js,
		/"reasoning-card",\s*thinkingDisplay === "live" \|\| thinkingDisplay === "open",/,
	);
	// Open: it stays open once finished and is never queued to be folded.
	assert.match(
		js,
		/if \(thinkingDisplay === "open"\) \{\s*reasoningCard\.details\.open = true;/,
	);
	assert.match(
		js,
		/restoredReasoning\.details\.open = thinkingDisplay === "open"/,
	);
	// The setting arrives as a message and unknown values mean folded.
	assert.match(
		js,
		/data\.type === "thinkingDisplay"[\s\S]{0,120}\["hidden", "live", "open"\]\.includes\(data\.value\)/,
	);
});
