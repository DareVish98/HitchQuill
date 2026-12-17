import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const chat = readFileSync(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);

test("the long-chat notice offers a button that starts a new chat", () => {
	const start = chat.indexOf('event.kind === "long_chat"');
	assert.ok(start > 0, "the page handles the long_chat notice itself");
	const branch = chat.slice(start, chat.indexOf("provider_retry", start));
	assert.match(branch, /label: "Start new chat"/);
	assert.match(branch, /type: "newChat"/);
	// The banner goes away when the person takes the offer.
	assert.match(branch, /setBanner\(""\)/);
});
