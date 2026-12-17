import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chat = await readFile(
	new URL("../extension/src/chat.ts", import.meta.url),
	"utf8",
);
const script = await readFile(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);
const style = await readFile(
	new URL("../extension/media/chat.css", import.meta.url),
	"utf8",
);

test("offline chat remains an editable local draft while send fails closed", () => {
	assert.match(chat, /type: "connectionState", state/);
	assert.match(script, /connectionState !== "connected"/);
	assert.match(script, /Offline draft\. Your text is saved locally/);
	assert.match(script, /document\.body\.dataset\.connection/);
	assert.match(style, /data-connection="disconnected"/);
});

test("primary chat exposes non-color, assistive, reduced-motion, and high-contrast states", () => {
	assert.match(chat, /aria-live="polite" aria-atomic="true"/);
	assert.match(script, /kind === "error" \? "alert" : "status"/);
	assert.match(script, /aria-disabled/);
	assert.match(style, /prefers-reduced-motion: reduce/);
	assert.match(style, /forced-colors: active/);
	assert.match(style, /max-width: 620px/);
});
