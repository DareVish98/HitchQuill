import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const chat = readFileSync(
	new URL("../extension/src/chat.ts", import.meta.url),
	"utf8",
);

test("sending only a pasted-text chip sends a prompt the daemon accepts", () => {
	// The daemon rejects an empty prompt, so a stand-in is sent with the chip.
	assert.match(chat, /export const PASTED_ONLY_PROMPT =/);
	assert.match(
		chat,
		/if \(!text && this\.images\.attachments\.length === 0\) \{\s*text = PASTED_ONLY_PROMPT;/,
	);
	// Not a prompt with images: those already satisfy the daemon.
	assert.match(chat, /titleHint = pastedTextTitle\(/);
});

test("the chat is named after what was pasted, not 'Attached image'", () => {
	assert.match(chat, /export function pastedTextTitle\(/);
	assert.match(
		chat,
		/renameFromFirstPrompt\(\s*item\.titleHint \|\| prompt \|\| "Attached image"/,
	);
	assert.match(chat, /item\.titleHint \|\| "Attached image"/);
});

test("the pasted-text chip leaves the box once its message is sent", () => {
	// resolve() drops every attachment that is not pinned, because it went
	// with the message. The composer is told straight after, on success as
	// well as on failure; it used to hear only when something failed, so the
	// chip stayed in the box after sending.
	const afterResolve = chat.match(
		/const resolved = await this\.context\.resolve\([\s\S]*?const context = resolved\.items\.map\(promptContextItem\);/,
	)?.[0];
	assert.ok(afterResolve, "runPrompt resolves attachments");
	const refresh = afterResolve.indexOf("this.postAttachments()");
	const failure = afterResolve.indexOf("resolved.failed.length > 0");
	assert.ok(refresh > -1, "the composer is refreshed after resolve");
	assert.ok(
		refresh < failure,
		"the refresh does not depend on a failure having happened",
	);
});
