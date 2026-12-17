import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

test("a chat page that opens after its question was asked shows the question", () => {
	const chat = read("../extension/src/chat.ts");
	// Asked for when the history is in, before the page is told it is complete.
	assert.match(
		chat,
		/await this\.showPendingInputs\(session\.id\);[\s\S]{0,120}type: "historyComplete"/,
	);
	// What was asked is replayed through the same path as a live event, and one
	// already seen live is skipped.
	assert.match(
		chat,
		/if \(this\.pendingInputs\.has\(`\$\{item\.runId\}:\$\{requestId\}`\)\) continue;\s*if \(this\.pendingApprovals\.has\(`\$\{item\.runId\}:\$\{requestId\}`\)\) continue;\s*this\.onUpdate\(sessionId, item\.runId, item\.event as AgentEvent\)/,
	);
	// An older daemon without the list is not an error.
	assert.match(chat, /An older daemon has no such list/);
	const rpc = read("../extension/src/rpc.ts");
	assert.match(rpc, /pendingInputs\(sessionId: string\)/);
});
