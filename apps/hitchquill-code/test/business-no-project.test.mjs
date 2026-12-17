import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");

// A business user has no project. A window with no folder open was treated as
// "no repository", and three things refused or went to the wrong store.

test("a business orchestration starts without a repository and files itself with the person's chats", () => {
	const multi = read("src/multiChat.ts");
	const start = multi.slice(
		multi.indexOf("async startOrchestration("),
		multi.indexOf('	/** Backs the "Attachments" row'),
	);
	assert.ok(start.length > 0, "startOrchestration found");
	// Nobody needs a repository: with no folder open it works from the home folder.
	assert.match(
		start,
		/const business = isBusiness\(\);\s*const root = this\.sessions\.repoRoot \?\? homedir\(\);/,
	);
	assert.doesNotMatch(
		start,
		/Open a repository before starting an orchestration/,
	);
	// The steps work side by side in the person's own folder, with no worktrees.
	assert.match(
		start,
		/\.\.\.\(\s*business\s*\? \{ orchestrationFolderRoot: businessFolderRoot\(\) \}\s*: \{\}\s*\)/,
	);
	// Filed in the store the chat list reads, not the repository's.
	assert.match(
		start,
		/createOrchestrationFolder\(\s*this\.folderRoot\(\) \?\? root,/,
	);
	// The two readers of that folder look in the same store.
	const tell = multi.slice(
		multi.indexOf("private async tellOrchestrationParent("),
		multi.indexOf("private orchestrationViews"),
	);
	assert.match(tell, /const root = this\.folderRoot\(\);/);
	assert.doesNotMatch(tell, /this\.sessions\.repoRoot/);
	const view = multi.slice(
		multi.indexOf("openOrchestrationView(folderId: string)"),
		multi.indexOf("openOrchestrationView(folderId: string)") + 400,
	);
	assert.match(view, /const root = this\.folderRoot\(\);/);
});

test("a window with no folder open does not ask a business user for a repository", () => {
	const extension = read("src/extension.ts");
	// Artifact sign-in, the chat list and the new orchestration command each
	// took the "no folder means Agents window, pick a repository" path.
	assert.match(
		extension,
		/if \(startedWithoutPrimaryWorkspace && !isBusiness\(\)\) \{\s*const root =/,
	);
	assert.match(
		extension,
		/command\("hitchquill\.focus", async \(\) => \{[\s\S]*?if \(!startedWithoutPrimaryWorkspace \|\| isBusiness\(\)\) \{\s*await chat\.focus\(\);/,
	);
	assert.match(
		extension,
		/command\("hitchquill\.newOrchestration"[\s\S]*?if \(!startedWithoutPrimaryWorkspace \|\| isBusiness\(\)\)\s*return await chat\.startOrchestration\(\{ prefill \}\);/,
	);
});

test("a business chat is sent to work in its own folder", () => {
	const chat = read("src/chat.ts");
	assert.match(
		chat,
		/this\.draft\.chatBudgetUsd,\s*\/\/[^\n]*\n[^\n]*\n[^\n]*\n\s*this\.usesOwnFolder\(\) \? this\.chatFolderPath : undefined,/,
	);
	const rpc = read("src/rpc.ts");
	assert.match(rpc, /workingFolder\?: string,/);
	assert.match(
		rpc,
		/\.\.\.\(workingFolder\s*\? \{ contextMetadata: \{ workspaceRoot: workingFolder \} \}\s*: \{\}\)/,
	);
});
