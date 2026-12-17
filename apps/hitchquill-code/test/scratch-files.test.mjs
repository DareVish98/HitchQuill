import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { isAgentScratchPath } = await import("../extension/media/chat-ui.mjs");
const node = await import("../extension/src/scratchPaths.ts");

const scratch = [
	".hitchquill/tmp/mr3366-note4.json",
	"/Users/me/work/repo/.hitchquill/tmp/x.json",
	"/Users/me/.hitchquill/MEMORY.md",
	"C:\\Users\\me\\.hitchquill\\plans\\a.md",
	"/tmp/mr3366/notes.md",
	"/private/tmp/a",
	"/var/folders/cz/abc/T/x.txt",
	".hitchquill",
];
const real = [
	"src/app.ts",
	"docs/.hitchquillrc",
	"src/hitchquill/app.ts",
	"/Users/me/work/repo/README.md",
	"tmp/build.log",
	"packages/hitchquill-core/index.ts",
	"/Users/me/tmpfiles/a.txt",
];

test("scratch and HitchQuill-state files are kept out of the change lists", () => {
	for (const path of scratch) {
		assert.equal(isAgentScratchPath(path), true, path);
		assert.equal(node.isAgentScratchPath(path), true, `${path} (node copy)`);
	}
	for (const path of real) {
		assert.equal(isAgentScratchPath(path), false, path);
		assert.equal(node.isAgentScratchPath(path), false, `${path} (node copy)`);
	}
	assert.equal(isAgentScratchPath(undefined), false);
	assert.equal(isAgentScratchPath(""), false);
});

test("Edited files, the Changes list and the Files list use the rule", async () => {
	const chatJs = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(
		chatJs,
		/if \(!file\?\.path \|\| isAgentScratchPath\(file\.path\)\) continue;/,
	);
	const chatTs = await readFile(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		chatTs,
		/if \(reason !== "read" && isAgentScratchPath\(value\)\) return;/,
	);
});
