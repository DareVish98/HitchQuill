import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [css, chatJs, summaryDoc, multi, chat] = await Promise.all([
	read("../extension/media/chat.css"),
	read("../extension/media/chat.js"),
	read("../extension/src/summaryDocument.ts"),
	read("../extension/src/multiChat.ts"),
	read("../extension/src/chat.ts"),
]);

test("a long prompt scrolls inside its bubble instead of filling the chat", () => {
	assert.match(
		css,
		/\.message\.user > div:first-child \{[^}]*max-height: min\(45vh, 420px\);[^}]*overflow-y: auto/,
	);
	assert.match(
		css,
		/\.message\.user > div:first-child \{[^}]*overscroll-behavior: contain/,
	);
	// A scrolling bubble can be reached and read from the keyboard.
	assert.match(chatJs, /content\.scrollHeight <= content\.clientHeight \+ 1/);
	assert.match(chatJs, /content\.tabIndex = 0/);
	assert.match(chatJs, /"Your message \(scrolls\)"/);
});

test("Show summary opens a read-only document, not an untitled file", () => {
	// A content-provider document has no file to save, so closing it asks nothing.
	assert.match(summaryDoc, /registerTextDocumentContentProvider/);
	assert.match(summaryDoc, /scheme = "hitchquill-summary"/);
	assert.match(
		multi,
		/summaryDocuments\.show\(this\.extensionContext, title, content\)/,
	);
	assert.doesNotMatch(multi, /openTextDocument\(\{\s*language: "markdown"/);
});

test("the daemon writes the rolling summary, and logs a failure", async () => {
	const server = await read("../../agent-daemon/src/server.ts");
	assert.match(server, /\[hitchquill-daemon\] rolling summary failed:/);
	// The chat panel no longer asks for it itself: it would be written twice.
	assert.doesNotMatch(chat, /generateSummary\(/);
});

const [multiSrc, rpcSrc, protocol] = await Promise.all([
	read("../extension/src/multiChat.ts"),
	read("../extension/src/rpc.ts"),
	read("../../../packages/protocol/src/index.ts"),
]);

test("pressing Enter while not connected says why, instead of doing nothing", () => {
	assert.match(chatJs, /function explainNotSent\(\)/);
	assert.match(chatJs, /so this wasn't sent\. Your message is kept/);
	// Both the submit guard and sendPrompt's own guard use it, and Business
	// keeps its "send as soon as it's back" behaviour.
	assert.match(chatJs, /else if \(hasDraft\) explainNotSent\(\);/);
	assert.match(
		chatJs,
		/connectionState !== "connected"\) \{\s*explainNotSent\(\);\s*return;/,
	);
	assert.match(
		chatJs,
		/if \(BUSINESS && hasDraft\) armSendWhenBack\(delivery\)/,
	);
});

test("a message that starts a run but gets no answer in 20 seconds says so", () => {
	assert.match(chatJs, /SEND_WATCH_MS = 20_000/);
	assert.match(chatJs, /if \(!running\) watchForStart\(requestId\);/);
	// Only the matching accepted/started message ends its startup wait.
	assert.match(chatJs, /clearSendWatch\(event\.messageId\)/);
	assert.match(chatJs, /pendingSendRequestId !== messageId/);
	assert.match(
		chatJs,
		/Your message is saved, but the agent has not started yet/,
	);
});

test("the host sends without waiting for optional settings", () => {
	const dispatch = chat.slice(
		chat.indexOf("private async runPrompt(item:"),
		chat.indexOf("private async runPrompt(item:") + 18000,
	);
	assert.doesNotMatch(dispatch, /this\.settingsReady/);
	assert.match(dispatch, /1_000,\s*"Harness selection"/);
});

test("the status caches ask the daemon for newest messages and compact subagents only", () => {
	assert.match(
		protocol,
		/messageTail: z\.number\(\)\.int\(\)\.positive\(\)\.max\(500\)\.optional\(\)/,
	);
	assert.match(rpcSrc, /messageTail\?: number/);
	assert.match(multiSrc, /SESSION_LIST_TAIL = 60/);
	assert.equal(
		multiSrc.match(/listSessions\(\{ messageTail: SESSION_LIST_TAIL \}\)/g)
			?.length,
		2,
	);
	assert.match(multiSrc, /listSubagents\(undefined, \{ compact: true \}\)/);
});

test("the rolling summary never replaces the agent's own compaction", () => {
	// Handing it to the daemon made a compaction use that short text in place of
	// the checkpoint the daemon builds itself, so a long chat remembered less.
	assert.doesNotMatch(
		chat,
		/text: this\.draft\.summary,\s*updatedAt: this\.draft\.summaryUpdatedAt/,
	);
	assert.match(chat, /The rolling summary is NOT handed to the daemon/);
});

test("an attached chat carries its summary and its newest messages", () => {
	// Built in chatAttachmentText.ts (chat-attachment-text.test.mjs runs it).
	assert.match(
		multi,
		/chatAttachmentText\(\{ summary, history: source\.history \}\)/,
	);
});
