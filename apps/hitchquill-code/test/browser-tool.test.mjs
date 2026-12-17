import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../extension/", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

test("the chat shows the screenshots a step took as thumbnails, read only from the daemon's own folder", async () => {
	const [chat, host, screenshots] = await Promise.all([
		read("media/chat.js"),
		read("src/chat.ts"),
		read("src/screenshots.ts"),
	]);
	// (screenshot-thumbnails.test.mjs runs the reader and the strip's wiring.)
	// The page asks by the file a tool result names, and the host answers with it.
	assert.match(chat, /data\.type === "screenshotData"/);
	assert.match(host, /message\.type === "loadScreenshot"/);
	// The host reads only a PNG or JPEG the daemon saved in browser-artifacts.
	assert.match(screenshots, /\\\.hitchquill\[\\\\\/\]browser-artifacts/);
	assert.match(screenshots, /SCREENSHOT_MAX_BYTES = 8_000_000/);
});

test("the banner that says HitchQuill is controlling an app has a Stop button, and no Script Editor notification", async () => {
	const [chat, screenTool, protocol] = await Promise.all([
		read("media/chat.js"),
		readFile(
			new URL("../../agent-daemon/src/screen-tool.ts", import.meta.url),
			"utf8",
		),
		readFile(
			new URL("../../../packages/protocol/src/index.ts", import.meta.url),
			"utf8",
		),
	]);
	// The daemon's notice has a kind of its own; the chat puts a Stop on it that
	// does what the composer's square button does.
	assert.match(protocol, /"app_control",\s*\]\)/);
	assert.match(
		chat,
		/event\.type === "notice" && event\.kind === "app_control"/,
	);
	assert.match(chat, /label: "Stop",\s*onClick: pressStop,/);
	assert.match(chat, /action\.onClick\s*\?\s*action\.onClick\(\)/);
	// A notification posted through osascript is shown as Script Editor and opens
	// Script Editor when clicked, so none is posted.
	assert.doesNotMatch(screenTool, /display notification/);
	assert.doesNotMatch(screenTool, /async notify\(/);
});

test("Business edition gets computer use, in plain words", async () => {
	const [rpc, chat] = await Promise.all([
		read("src/rpc.ts"),
		read("media/chat.js"),
	]);
	assert.doesNotMatch(rpc, /HITCHQUILL_BROWSER_TOOL/);
	assert.match(chat, /Using a web browser/);
	assert.match(chat, /Looking at your screen/);
});

test("controlling other apps is on in both editions unless switched off", async () => {
	const rpc = await read("src/rpc.ts");
	assert.match(
		rpc,
		/HITCHQUILL_APP_INPUT: process\.env\.HITCHQUILL_APP_INPUT \?\? "on"/,
	);
	assert.doesNotMatch(rpc, /HITCHQUILL_APP_INPUT: isBusiness/);
});
