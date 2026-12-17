import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (name) =>
	readFile(new URL(`../extension/src/${name}`, import.meta.url), "utf8");

test("changing edition updates model routing in place and only restarts as a fallback", async () => {
	const source = await read("extension.ts");
	const handler = source.slice(
		source.indexOf("onEditionChanged(() => {\n\t\t\t\tif (!daemon.running)"),
	);
	assert.match(handler, /daemon\.applyModelRouting\(\)/);
	assert.match(handler, /repoWorkspaces\?\.pool\.applyModelRouting\(\)/);
	// The restart is the catch, not the first thing tried.
	assert.match(
		handler,
		/\.catch\(\(error\) => \{[\s\S]{0,300}hitchquill\.restartDaemon/,
	);
	assert.doesNotMatch(
		handler.slice(0, handler.indexOf(".catch(")),
		/hitchquill\.restartDaemon/,
	);
});

test("the routing sent to a running daemon is the routing it would start with", async () => {
	const rpc = await read("rpc.ts");
	const apply = rpc.slice(
		rpc.indexOf(
			"async applyModelRouting(): Promise<void> {\n\t\tif (!this.running)",
		),
	);
	for (const piece of [
		"autoModelSelectionEnabled()",
		"autoModelStrategy()",
		"configuredAutoModelPreferences()",
		"priceHints",
		"databricksSqlWarehouseId",
	])
		assert.ok(apply.slice(0, 900).includes(piece), piece);
});
