import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chat = () =>
	readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8");

test("Ship describes the repositories the chat changed, not its workspace's", async () => {
	const source = await chat();
	const start = source.indexOf("private async refreshShipState(");
	const body = source.slice(start, start + 3500);
	// Files are grouped by their own repository...
	assert.match(body, /repoRootOf\(abs\)/);
	// ...and unpushed/uncommitted are measured in each of those repositories.
	assert.match(body, /for \(const \[repo, repoFiles\] of byRepo\)/);
	assert.match(body, /"status",\s*"--porcelain"/);
	// The old workspace-wide count of commits ahead is gone.
	assert.doesNotMatch(
		body,
		/rev-list", "--count", `\$\{against\}\.\.HEAD`\)\) \|\| 0\s*:\s*0/,
	);
});

test("the Review snapshot uses the measured uncommitted count and Ship is refreshed when a turn ends", async () => {
	const source = await chat();
	assert.match(source, /uncommitted: this\.shipUncommitted/);
	assert.match(
		source,
		/measure Ship once the turn ends\.\s*const shipRoot = this\.gitRoot\(\);\s*if \(shipRoot\) void this\.refreshShipState\(shipRoot\)/,
	);
});

test("HitchQuill reads git without rewriting the index, so Source Control does not flash", async () => {
	const { readdir } = await import("node:fs/promises");
	const dir = new URL("../extension/src/", import.meta.url);
	const helper = await readFile(new URL("gitReadOnly.ts", dir), "utf8");
	assert.match(helper, /--no-optional-locks/);
	assert.match(helper, /GIT_OPTIONAL_LOCKS: "0"/);
	for (const name of await readdir(dir)) {
		if (!name.endsWith(".ts") || name === "gitReadOnly.ts") continue;
		const source = await readFile(new URL(name, dir), "utf8");
		assert.doesNotMatch(
			source,
			/execFileAsync\(\s*"git"/,
			`${name} runs git directly; use gitReadOnly`,
		);
	}
});

test("working-tree comparisons use diff-index, which never rewrites the index", async () => {
	for (const name of ["chat.ts", "chatChanges.ts"]) {
		const source = await readFile(
			new URL(`../extension/src/${name}`, import.meta.url),
			"utf8",
		);
		assert.doesNotMatch(source, /["']diff["'],\s*["']--(numstat|name-status)/);
		assert.match(source, /"diff-index"/);
	}
});

test("HitchQuill's own state changes never re-run git or wake Source Control", async () => {
	const { isHitchQuillStatePath } = await import(
		"../extension/src/hitchquillPaths.ts"
	);
	assert.equal(isHitchQuillStatePath("/repo/.hitchquill/audit.jsonl"), true);
	assert.equal(
		isHitchQuillStatePath("/repo/.hitchquill/sessions/a.json"),
		true,
	);
	assert.equal(isHitchQuillStatePath("/repo/.git/index"), true);
	assert.equal(
		isHitchQuillStatePath("C:\\repo\\.hitchquill\\audit.jsonl"),
		true,
	);
	assert.equal(isHitchQuillStatePath("/repo/src/hitchquill/app.ts"), false);
	assert.equal(isHitchQuillStatePath("/repo/.hitchquillrc"), false);
	assert.equal(isHitchQuillStatePath("/repo/docs/.gitignore"), false);
	const chat = await readFile(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(chat, /if \(isHitchQuillStatePath\(uri\.fsPath\)\) return;/);
	// The noisy runtime files are not watched at all, so the Git extension
	// (which reacts to every file event) is not woken by them either.
	const pkg = JSON.parse(
		await readFile(
			new URL("../extension/package.json", import.meta.url),
			"utf8",
		),
	);
	const exclude = pkg.contributes.configurationDefaults["files.watcherExclude"];
	for (const key of [
		".hitchquill/audit.jsonl",
		".hitchquill/session-events.*",
		".hitchquill/sessions/**",
		".hitchquill/checkpoints/**",
		".git/objects/**",
	])
		assert.equal(exclude[key], true, key);
	// ...but the files the extension itself watches stay watched.
	assert.equal(exclude[".hitchquill/chat-folders.json"], undefined);
	assert.equal(exclude[".hitchquill/sessions.json"], undefined);
});
