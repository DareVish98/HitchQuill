import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/daemonOrphan.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { isOrphanedDaemon } = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

const parent = (ppid) => async () => ({ stdout: ` ${ppid}\n` });

test("a daemon left by a quit app (parent 1) is orphaned on a Mac", async () => {
	assert.equal(await isOrphanedDaemon(4242, "darwin", parent(1)), true);
});

test("a daemon with a live parent is kept", async () => {
	assert.equal(await isOrphanedDaemon(4242, "darwin", parent(55121)), false);
});

test("other systems and unreadable parents are never orphaned", async () => {
	assert.equal(await isOrphanedDaemon(4242, "linux", parent(1)), false);
	assert.equal(
		await isOrphanedDaemon(4242, "darwin", async () => {
			throw new Error("no such process");
		}),
		false,
	);
	assert.equal(await isOrphanedDaemon(1, "darwin", parent(1)), false);
});
