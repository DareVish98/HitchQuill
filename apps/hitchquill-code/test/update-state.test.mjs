import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const require = createRequire(import.meta.url);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/updateState.ts"),
	],
	bundle: true,
	platform: "node",
	format: "cjs",
	external: ["vscode"],
	write: false,
});
const module = { exports: {} };
new Function("require", "module", "exports", output.outputFiles[0].text)(
	require,
	module,
	module.exports,
);
const { SharedUpdateState, downloadInOtherWindow } = module.exports;

const fileIn = () =>
	path.join(
		mkdtempSync(path.join(tmpdir(), "update-state-")),
		"update-state.json",
	);

/** Two windows of one app: two states on one file, each with its own copy. */
function windows(seedA = {}) {
	const file = fileIn();
	const changes = { a: 0, b: 0 };
	const a = new SharedUpdateState(
		file,
		() => seedA,
		() => changes.a++,
	);
	const b = new SharedUpdateState(
		file,
		() => ({}),
		() => changes.b++,
	);
	return { file, a, b, changes };
}

test("a window sees what another window wrote, once it looks", async () => {
	const { a, b, changes } = windows();
	await a.refresh();
	await b.refresh();
	await a.update("hitchquill.update.lastCheck", {
		status: "available",
		latest: "1.1.1",
	});
	// B still has its own copy until it looks: this is what two windows used to be.
	assert.equal(b.get("hitchquill.update.lastCheck"), undefined);
	await b.refresh();
	assert.deepEqual(b.get("hitchquill.update.lastCheck"), {
		status: "available",
		latest: "1.1.1",
	});
	// And it says so, so the status bar can redraw.
	assert.ok(changes.b >= 1);
});

test("the first window takes over what globalState held, once", async () => {
	const { a, b } = windows({
		"hitchquill.update.sequence": 1039,
		gone: undefined,
	});
	await a.refresh();
	assert.equal(a.get("hitchquill.update.sequence"), 1039);
	// A written value wins over the seed from then on, and the other window
	// does not re-seed from its own stale copy.
	await a.update("hitchquill.update.sequence", 1097);
	await b.refresh();
	assert.equal(b.get("hitchquill.update.sequence"), 1097);
});

test("two windows writing different things at once keep both", async () => {
	const { a, b, file } = windows();
	await a.refresh();
	await b.refresh();
	await Promise.all([
		a.update("hitchquill.update.currentInstaller", {
			version: "1.1.1",
			path: "/x",
		}),
		b.update("hitchquill.update.sequence", 1097),
	]);
	const saved = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(saved["hitchquill.update.currentInstaller"].version, "1.1.1");
	assert.equal(saved["hitchquill.update.sequence"], 1097);
	// Readable by the user only.
	assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("of several windows that find the same news, one announces it", async () => {
	const { a, b } = windows();
	await a.refresh();
	await b.refresh();
	const results = await Promise.all([
		a.claim("hitchquill.update.notifiedVersion", "1.1.1"),
		b.claim("hitchquill.update.notifiedVersion", "1.1.1"),
	]);
	assert.deepEqual(results.slice().sort(), [false, true]);
	// A newer version is news again.
	assert.equal(
		await a.claim("hitchquill.update.notifiedVersion", "1.1.2"),
		true,
	);
});

test("a download in another window is believed only while it keeps reporting", () => {
	const record = {
		windowId: "other",
		at: 1_000,
		version: "1.1.1",
		percent: 40,
	};
	assert.equal(downloadInOtherWindow(record, "mine", 5_000), true);
	// This window's own record is not "another window".
	assert.equal(
		downloadInOtherWindow({ ...record, windowId: "mine" }, "mine", 5_000),
		false,
	);
	// A window that quit mid-download stops blocking after twenty seconds.
	assert.equal(downloadInOtherWindow(record, "mine", 22_000), false);
	assert.equal(downloadInOtherWindow(undefined, "mine"), false);
	assert.equal(downloadInOtherWindow({ windowId: "other" }, "mine"), false);
});

test("an unreadable file is treated as nothing known, not a crash", async () => {
	const { a, file } = windows();
	writeFileSync(file, "{not json", { mode: 0o600 });
	await assert.rejects(a.refresh());
	writeFileSync(file, "[]");
	await a.refresh();
	assert.equal(a.get("anything"), undefined);
});
