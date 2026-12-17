import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const multi = readFileSync(
	new URL("../extension/src/multiChat.ts", import.meta.url),
	"utf8",
);

test("a chat the daemon changed behind the window's back is read afresh when opened", () => {
	// Every refresh of the chat list compares it with the last one, and drops the
	// cached transcript of a chat whose update time or model differs, so an
	// orchestration step listed on one model does not open on an older one.
	assert.match(multi, /private dropStaleTranscripts\(/);
	assert.match(
		multi,
		/known\.updatedAt !== session\.updatedAt \|\|\s*known\.activeModel !== session\.activeModel\)\s*\)\s*ChatView\.invalidateTranscript\(this\.daemon, session\.id\)/,
	);
	// Both places that replace the list do it first, while the old list is still there.
	const calls = multi.match(/this\.dropStaleTranscripts\(sessions\);/g) ?? [];
	assert.equal(calls.length, 2);
	assert.ok(
		multi.indexOf("this.dropStaleTranscripts(sessions);") <
			multi.indexOf(
				"this.sessionsCache = sessions;",
				multi.indexOf("this.dropStaleTranscripts(sessions);"),
			),
	);
});
