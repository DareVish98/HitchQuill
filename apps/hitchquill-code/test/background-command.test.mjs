import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");
const [client, host, rpc] = await Promise.all([
	read("media/chat.js"),
	read("src/chat.ts"),
	read("src/rpc.ts"),
]);

test("a background command's card keeps streaming after its step returns", () => {
	assert.match(
		client,
		/if \(event\.background\) \{\s+\/\/ Started in the background/,
	);
	assert.match(
		client,
		/finalResult\.startsWith\("Started in the background"\)/,
	);
	assert.match(client, /"Running in background"/);
	assert.match(client, /details\.dataset\.state = "background";/);
});

test("the card says how a background command ended", () => {
	assert.match(client, /event\.type === "tool_process_exit"/);
	assert.match(client, /function backgroundProcessExit\(event\)/);
	assert.match(client, /\? "Timed out"/);
	assert.match(client, /`Failed \(exit \$\{event\.exitCode \?\? "\?"\}\)`/);
});

test("Stop on the card stops only that command", () => {
	assert.match(client, /type: "chatProcessStop",/);
	assert.match(host, /message\.type === "chatProcessStop"/);
	assert.match(host, /this\.daemon\s*\.stopChatProcess\(message\.processId\)/);
	assert.match(rpc, /stopChatProcess\(processId: string\)/);
});

test("a reopened chat picks a running background command back up", () => {
	assert.match(
		client,
		/const reattached = Boolean\(event\.background && record\?\.completed\);/,
	);
});

test("opening a wait shows what it polls, not just its description", () => {
	assert.match(client, /function waitSpec\(request = \{\}\)/);
	// The card body, live and in a reopened chat, and kept on completion.
	assert.match(
		client,
		/if \(record\.waitRequest\) record\.content\.append\(waitSpec\(record\.waitRequest\)\);/,
	);
	assert.equal(client.match(/record\.waitRequest = request;/g)?.length, 2);
	// A wait on a background command shows that command.
	assert.match(
		client,
		/processCommandLines\.set\(event\.processId, record\.commandLine\);/,
	);
	assert.match(client, /done = pattern\s+\? `it contains \/\$\{pattern\}\/`/);
});

test("clicking the live wait line opens the wait's card", () => {
	assert.match(client, /revealWaitCard\(liveWaitRecord\);/);
	assert.match(
		client,
		/runningIndicator\.label\.dataset\.waiting = waiting \? "true" : "false";/,
	);
});
