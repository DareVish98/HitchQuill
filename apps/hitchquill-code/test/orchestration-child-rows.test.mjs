import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const multi = readFileSync(
	new URL("../extension/src/multiChat.ts", import.meta.url),
	"utf8",
);

test("a child opened from the list keeps its name and its orchestration group", () => {
	// Opening a chat binds a draft to the session; the draft row must not
	// replace the session's name with the placeholder or drop its folder.
	assert.match(multi, /function draftRowTitle\(/);
	assert.equal((multi.match(/draftRowTitle\(/g) ?? []).length, 3);
	assert.match(
		multi,
		/orchestrationFolders\.get\(\s*this\.parentOf\(draft\.sessionId, saved\)/,
	);
	assert.match(multi, /folderOf\(\s*draft\.sessionId \?\? draft\.id,/);
});

test("a child or fork older than the loaded chats still knows its parent", () => {
	// The full list holds only the newest 100 chats. An older orchestration
	// step showed in Chats, and an older fork stopped nesting under its chat,
	// because their parent came only from that list.
	assert.match(multi, /private sessionParents = new Map<string, string>\(\)/);
	assert.match(multi, /private async refreshSessionParents\(\)/);
	assert.match(multi, /listSessionSummaries\(\{\s*limit: 1_000,/);
	assert.match(
		multi,
		/session\?\.parentSessionId \?\? \(id \? this\.sessionParents\.get\(id\) : undefined\)/,
	);
	// The rows (and the forks nested from them) read it through parentOf.
	assert.match(multi, /parentSessionId: this\.parentOf\(id, session\)/);
	assert.match(
		multi,
		/orchestrationFolders\.get\(\s*this\.parentOf\(session\.id, session\)/,
	);
	assert.doesNotMatch(multi, /saved\.parentSessionId\)/);
});
