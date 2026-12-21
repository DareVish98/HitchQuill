import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../../..");
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/crossRepoSessions.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	logLevel: "silent",
	// Only the pure helper is reached: the editor and packages are stubs.
	plugins: [
		{
			name: "stubs",
			setup(b) {
				b.onResolve({ filter: /^(vscode|@hitchquill\/.*)$/ }, (args) => ({
					path: args.path,
					namespace: "stub",
				}));
				b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: "module.exports = {};",
					loader: "js",
				}));
			},
		},
	],
});
const { isTemporaryFolder } = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

test("a folder under the temporary folders is not a city", () => {
	const temp = "/var/folders/ab/xyz/T";
	assert.equal(isTemporaryFolder("/private/tmp/scratch/smoke/t", temp), true);
	assert.equal(isTemporaryFolder("/tmp/run", temp), true);
	assert.equal(isTemporaryFolder("/var/folders/ab/xyz/T/repo", temp), true);
	assert.equal(
		isTemporaryFolder("/private/var/folders/ab/xyz/T/repo/", temp),
		true,
	);
	assert.equal(isTemporaryFolder("/Users/me/src/tmp", temp), false);
	assert.equal(isTemporaryFolder("/tmpfiles/repo", temp), false);
	assert.equal(isTemporaryFolder("/Users/me/src/app", temp), false);
});

test("only an open window keeps a temporary folder listed", async () => {
	const { readFile } = await import("node:fs/promises");
	const source = await readFile(
		path.join(root, "apps/hitchquill-code/extension/src/crossRepoSessions.ts"),
		"utf8",
	);
	assert.match(
		source,
		/activeRoots\.has\(repoRoot\) \|\|\s*\(!isTemporaryFolder\(repoRoot\)/,
	);
});
