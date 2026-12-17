import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const rpc = read("../extension/src/rpc.ts");
const chat = read("../extension/src/chat.ts");
const page = read("../extension/media/chat.js");
const client = read("../../../packages/client/src/index.ts");

test("a run the daemon starts itself is followed, so an open chat updates", () => {
	// The client announces a started run it has no stream for...
	assert.match(client, /onUnfollowedRunStart\(/);
	assert.match(client, /update\.data\.event\.type === "run_started"/);
	// ...and the extension follows it from the start, once, never replaying a
	// run it already streams.
	assert.match(rpc, /this\.client\.onUnfollowedRunStart\(/);
	assert.match(rpc, /this\.client\s*\.followRun\(\{ sessionId, runId \}\)/);
	assert.match(rpc, /if \(this\.seenRuns\.has\(runId\)\) return;/);
	assert.match(rpc, /this\.seenRuns\.add\(handle\.runId\)/);
});

test("the open chat shows the prompt of a run it did not send", () => {
	assert.match(
		chat,
		/!this\.seenPromptRequests\.has\(event\.messageId\)\s*\)\s*void this\.showDaemonStartedPrompt\(/,
	);
	assert.match(chat, /type: "externalPrompt"/);
	// It goes in once, ahead of the turn it started.
	assert.match(page, /data\.type === "externalPrompt"/);
	assert.match(page, /turn\.element\.before\(added\.element\)/);
});

test("a queued message that starts later gets its prompt shown even if this window sent it", async () => {
	const { readFile } = await import("node:fs/promises");
	const host = await readFile(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	// It waits for the current run, maybe for a long time; the window may have
	// been reloaded meanwhile and no longer holds it, so its prompt is looked up
	// on every start (the page ignores a bubble it already has).
	assert.match(
		host,
		/event\.type === "message_started" \|\|\s*!this\.seenPromptRequests\.has\(event\.messageId\)/,
	);
	// The page adds it once, by id.
	const client = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(
		client,
		/data\.type === "externalPrompt"[\s\S]{0,400}!messages\.querySelector\(`\[data-message-id="\$\{CSS\.escape\(data\.id\)\}"\]`\)/,
	);
});
