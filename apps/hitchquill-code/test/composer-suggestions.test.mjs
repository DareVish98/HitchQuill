import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	CONTEXT_KINDS,
	detectMentionTrigger,
	detectSlashTrigger,
	filterSuggestions,
	INLINE_CONTEXT_KINDS,
	SLASH_COMMANDS,
} from "../extension/media/chat-ui.mjs";

const extensionUrl = new URL("../extension/", import.meta.url);

test("slash trigger only fires on the first, still-unbroken token", () => {
	assert.deepEqual(detectSlashTrigger("/mod", 4), {
		start: 0,
		end: 4,
		query: "mod",
	});
	assert.equal(detectSlashTrigger("/model gpt", 10), null);
	assert.equal(detectSlashTrigger("hello /model", 12), null);
	assert.equal(detectSlashTrigger("", 0), null);
});

test("filterSuggestions matches label, kind/command, and description", () => {
	const commandMatches = filterSuggestions(SLASH_COMMANDS, "model");
	assert.ok(commandMatches.some((item) => item.command === "/model"));
	const kindMatches = filterSuggestions(CONTEXT_KINDS, "term");
	assert.ok(kindMatches.some((item) => item.kind === "terminal"));
	assert.equal(
		filterSuggestions(SLASH_COMMANDS, "").length,
		SLASH_COMMANDS.length,
	);
	assert.equal(filterSuggestions(SLASH_COMMANDS, "zzzznotfound").length, 0);
});

test("mention trigger opens a kind picker right after a bare @", () => {
	const trigger = detectMentionTrigger("fix @fi", 7);
	assert.equal(trigger.phase, "kind");
	assert.equal(trigger.query, "fi");
	assert.equal(trigger.start, 4);
});

test("mention trigger requires a preceding word boundary", () => {
	assert.equal(detectMentionTrigger("user@file", 9), null);
	assert.equal(detectMentionTrigger("start @file here", 6), null);
});

test("mention trigger switches to a query phase after a searchable kind is committed", () => {
	const trigger = detectMentionTrigger("check @file read", 16);
	assert.equal(trigger.phase, "query");
	assert.equal(trigger.kind, "file");
	assert.equal(trigger.query, "read");
});

test("mention trigger does not open a query phase for inline-resolved kinds", () => {
	assert.equal(INLINE_CONTEXT_KINDS.has("selection"), true);
	assert.equal(INLINE_CONTEXT_KINDS.has("terminal"), true);
	assert.equal(detectMentionTrigger("look @selection now", 20), null);
});

test("mention trigger closes on an unrecognized committed kind", () => {
	assert.equal(detectMentionTrigger("email @bogus thing", 19), null);
});

test("composer wires slash and @ triggers to a live suggestion popup", async () => {
	const [chatSource, chatJs] = await Promise.all([
		readFile(new URL("src/chat.ts", extensionUrl), "utf8"),
		readFile(new URL("media/chat.js", extensionUrl), "utf8"),
	]);
	assert.match(chatSource, /suggest-popup/);
	assert.match(chatSource, /contextSuggest/);
	assert.match(chatSource, /attachContextSelect/);
	assert.match(chatSource, /attachContextInline/);
	assert.match(chatJs, /detectSlashTrigger/);
	assert.match(chatJs, /detectMentionTrigger/);
	assert.match(chatJs, /ArrowDown/);
	assert.match(chatJs, /applySuggestItem/);
	assert.match(chatJs, /command: `\/\$\{skill\.id\}`/);
	assert.doesNotMatch(chatJs, /skill:\$\{skill\.id\}/);
});
