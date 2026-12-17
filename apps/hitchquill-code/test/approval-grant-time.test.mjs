import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");
const chatJs = read("media/chat.js");
const chatTs = read("src/chat.ts");
const rpc = read("src/rpc.ts");

const approvalFn = chatJs.slice(
	chatJs.indexOf("function approval(event, runId)"),
	chatJs.indexOf('const base = { type: "approval"'),
);

test("an app or tab approval offers how long to keep it allowed", () => {
	assert.match(
		approvalFn,
		/event\.subject === "app-control" \|\|\s*event\.subject === "app-view" \|\|\s*event\.subject === "browser-tabs"/,
	);
	assert.match(approvalFn, /Keep allowed for/);
	assert.match(approvalFn, /in this chat/);
});

test("the choice is disabled once the decision is sent", () => {
	assert.match(chatJs, /querySelectorAll\("button, textarea, select"\)/);
});

test("the choice is for the chat and travels with the decision", () => {
	// Sent with the approval, not saved as a global setting.
	assert.doesNotMatch(chatJs, /setGrantMinutes/);
	assert.doesNotMatch(chatTs, /setGrantMinutes/);
	assert.match(approvalFn, /grantSelect/);
	assert.match(
		chatJs,
		/\.\.\.\(Number\.isInteger\(minutes\) \? \{ grantMinutes: minutes \}/,
	);
	assert.match(chatTs, /message\.grantMinutes >= 5/);
	assert.match(chatTs, /message\.grantMinutes <= 480/);
	assert.match(chatTs, /\{ grantMinutes: message\.grantMinutes \}/);
	// The card shows this chat's time, which the daemon sends with the request.
	assert.match(approvalFn, /event\.grantMinutes/);
	// The default still reaches the page.
	assert.match(chatTs, /type: "grantMinutes"/);
	assert.match(chatJs, /data\.type === "grantMinutes"/);
});

test("the setting reaches the running daemon in place", () => {
	assert.match(rpc, /appGrantMinutes:/);
});
