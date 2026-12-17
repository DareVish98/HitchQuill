import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

test("a published page can be shown in its folder, when its file is still here", async () => {
	const view = await read("media/library.js");
	const item = view.match(
		/artifact\.path && artifact\.editedAt\s*\? \{[\s\S]*?label: "Show in folder",[\s\S]*?act\("revealArtifact", \{ id: artifact\.id \}\)/,
	);
	assert.ok(item, "the row menu offers Show in folder only with a local file");
	// It sits with the row's other actions, ahead of Make private and Delete.
	assert.ok(
		view.indexOf(
			'label: "Show in folder",\n\t\t\t\t\t\t\t\t\t\t\ticon: "folder"',
		) < view.indexOf('"Make private"'),
	);
});

test("the host reveals the file the page was published from", async () => {
	const host = await read("src/library.ts");
	assert.match(
		host,
		/case "revealArtifact": \{[\s\S]*?this\.artifactFile\(id\)[\s\S]*?"revealFileInOS"/,
	);
	// A relative path is the workspace's; a file that has gone is said so, not skipped.
	const helper = host.match(/private artifactFile\([\s\S]*?\n\t\}/)?.[0] ?? "";
	assert.match(helper, /isAbsolute\(artifact\.path\)/);
	assert.match(helper, /workspaceRoot/);
	assert.match(helper, /existsSync\(file\)/);
	assert.match(helper, /no longer on this computer/);
});
