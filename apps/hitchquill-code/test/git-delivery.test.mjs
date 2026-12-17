import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const extension = await readFile(
	new URL("../extension/src/extension.ts", import.meta.url),
	"utf8",
);
const rpc = await readFile(
	new URL("../extension/src/rpc.ts", import.meta.url),
	"utf8",
);
const manifest = JSON.parse(
	await readFile(new URL("../extension/package.json", import.meta.url), "utf8"),
);

test("Git workspace actions use daemon-authored proposals and explicit confirmation", () => {
	for (const command of [
		"hitchquill.gitWorkspaceStatus",
		"hitchquill.createGitBranch",
		"hitchquill.switchGitBranch",
		"hitchquill.openIsolatedWorktree",
		"hitchquill.pushReviewedBranch",
	]) {
		assert.ok(
			manifest.contributes.commands.some((item) => item.command === command),
			`missing contributed command ${command}`,
		);
		assert.match(extension, new RegExp(command.replaceAll(".", "\\.")));
	}
	assert.match(extension, /prepareGitBranch/);
	assert.match(extension, /prepareGitWorktree/);
	assert.match(extension, /prepareGitPush/);
	assert.match(extension, /confirmGitMutation/);
	assert.match(extension, /confirmed:\s*true/);
	assert.match(extension, /executeGitMutation/);
	assert.match(
		extension,
		/re-check HEAD and the complete reviewed workspace state/,
	);
});

test("extension RPC keeps Git mutations behind the typed client", () => {
	for (const method of [
		"gitWorkspaceStatus",
		"prepareGitBranch",
		"prepareGitWorktree",
		"prepareGitCommit",
		"prepareGitPush",
		"confirmGitMutation",
		"executeGitMutation",
	]) {
		assert.match(rpc, new RegExp(`\\b${method}\\b`));
		assert.match(rpc, new RegExp(`this\\.client\\.${method}\\(`));
	}
});

test("reviewed worktree mutation sends explicit confirmation evidence", () => {
	assert.match(
		extension,
		/decideWorktreeIntegration\(\{[\s\S]*?proposal,[\s\S]*?decision:[\s\S]*?confirmed:\s*true/,
	);
	assert.match(extension, /Provenance: isolated child task/);
	assert.match(extension, /runVerification\(\s*proposal\.targetHead,?\s*\)/);
});
