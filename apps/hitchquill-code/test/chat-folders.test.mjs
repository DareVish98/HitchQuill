import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const source = readFileSync(
	new URL("../extension/src/chatFolders.ts", import.meta.url),
	"utf8",
);
const compiled = transformSync(source, {
	loader: "ts",
	format: "cjs",
	target: "node20",
}).code;
const module = { exports: {} };
new Function("require", "module", "exports", compiled)(
	require,
	module,
	module.exports,
);
const folders = module.exports;

test("chat folders persist nested layout and keep chats when a folder is deleted", () => {
	const repo = mkdtempSync(join(tmpdir(), "hitchquill-chat-folders-"));
	try {
		const review = folders.createChatFolder(repo, "MR reviews");
		const ticket = folders.createChatFolder(repo, "TICKET-123", review.id);
		folders.moveChatSession(repo, "chat-1", ticket.id);
		assert.equal(folders.readChatFolders(repo).membership["chat-1"], ticket.id);
		folders.moveChatSession(repo, "local-draft", review.id);
		folders.bindDraftChatFolder(repo, "local-draft", "bound-session");
		assert.equal(
			folders.readChatFolders(repo).membership["bound-session"],
			review.id,
		);
		assert.equal(
			folders.readChatFolders(repo).membership["local-draft"],
			undefined,
		);
		assert.throws(() => folders.moveChatFolder(repo, review.id, ticket.id));
		folders.deleteChatFolder(repo, review.id);
		assert.deepEqual(folders.readChatFolders(repo), {
			version: 1,
			folders: [],
			membership: {},
		});
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("orchestration folders retain their parent chat and objective", () => {
	const repo = mkdtempSync(join(tmpdir(), "hitchquill-orchestration-folder-"));
	try {
		const folder = folders.createOrchestrationFolder(
			repo,
			"Account settings",
			"Implement and verify account settings",
			"parent-chat",
		);
		const layout = folders.readChatFolders(repo, true);
		assert.deepEqual(layout.folders, [folder]);
		assert.equal(folder.kind, "orchestration");
		assert.equal(folder.objective, "Implement and verify account settings");
		assert.equal(layout.membership["parent-chat"], folder.id);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
