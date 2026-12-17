import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

const { chatAttachmentText, CHAT_ATTACHMENT_MAX_CHARS } = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read("../extension/src/chatAttachmentText.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports, require);
	return module.exports;
})();

const chat = (count, size = 2_000) =>
	Array.from({ length: count }, (_, index) => ({
		role: index % 2 ? "assistant" : "user",
		text: `message-${index} ${"x".repeat(size)}`,
	}));

// An attached chat rides on every turn of the chat it is attached to.

test("a chat with a summary sends the summary and its newest messages", () => {
	const text = chatAttachmentText({
		summary: "Goal: fix the cache.",
		history: chat(40),
	});
	assert.match(text, /^Goal: fix the cache\.\n\nMost recent messages:/);
	assert.match(text, /message-39/);
	assert.match(text, /message-34/);
	assert.doesNotMatch(text, /message-33 /);
	assert.ok(text.length < 6 * 900 + 100);
});

test("a long chat with no summary sends only its newest messages, capped", () => {
	const text = chatAttachmentText({ history: chat(200) });
	assert.ok(text.length <= CHAT_ATTACHMENT_MAX_CHARS + 200);
	assert.match(text, /message-199/);
	assert.doesNotMatch(text, /message-0 /);
	assert.match(text, /^\(\d+ earlier messages not shown\)/);
});

test("a short chat with no summary is sent whole, unchanged", () => {
	const history = [
		{ role: "user", text: "hello" },
		{ role: "assistant", text: "hi" },
	];
	assert.equal(chatAttachmentText({ history }), "user: hello\n\nassistant: hi");
});

test("one huge message still fits, and the summary alone is used when there are no messages", () => {
	const text = chatAttachmentText({ history: chat(1, 100_000) });
	assert.ok(text.length < 4_100);
	assert.equal(chatAttachmentText({ summary: "S", history: [] }), "S");
});

test("attaching a chat uses this, and the daemon's summary when the draft has none", () => {
	const source = read("../extension/src/multiChat.ts");
	const attach = source.slice(
		source.indexOf("async attachChatAsContext("),
		source.indexOf("const attachment: ContextAttachment"),
	);
	assert.match(attach, /chatAttachmentText\(/);
	assert.match(attach, /sourceSession\?\.chatSummary\?\.text/);
	assert.doesNotMatch(attach, /source\.history\s*\.map/);
});
