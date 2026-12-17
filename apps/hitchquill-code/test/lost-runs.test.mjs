import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(
	new URL("../extension/src/multiChat.ts", import.meta.url),
	"utf8",
);

test("a daemon that goes away settles the sidebar's running chats", () => {
	const handler = source.slice(
		source.indexOf("onConnectionStatus(status: DaemonStatus"),
		source.indexOf("private async settleLostRuns"),
	);
	assert.match(handler, /void this\.settleLostRuns\(\)/);
	assert.match(handler, /wasDown/);
	const settle = source.slice(source.indexOf("private async settleLostRuns"));
	assert.match(settle, /sessionActivity\(sessionId\)\)\.active\)/);
	assert.match(settle, /status: "failed"/);
	assert.match(settle, /cancelled: true/);
});

test("a chat live when the connection dropped is reloaded from the daemon on reconnect", () => {
	const chat = readFileSync(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(chat, /if \(this\.running\) this\.runningAtDisconnect = true/);
	assert.match(
		chat,
		/reconnected && this\.runningAtDisconnect && this\.isBound[\s\S]{0,400}this\.openSession\(this\.sessionId, \{ reveal: false \}\)/,
	);
});

test("the sidebar believes the daemon over a connection error", () => {
	const settle = source.slice(source.indexOf("private async settleLostRuns"));
	assert.match(settle, /droppedConnection/);
	assert.match(settle, /status: "running",\s+error: undefined/);
});

test("a chat reloaded mid-run is shown working, with its timer", () => {
	const chat = readFileSync(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	const webview = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(
		chat,
		/this\.running && this\.foregroundRunId\)\s+this\.post\(\{\s+type: "resumeRunning"/,
	);
	assert.match(
		webview,
		/data\.type === "resumeRunning"[\s\S]{0,500}setRunningUI\(true\)[\s\S]{0,200}startRunTimer\(\)/,
	);
});
