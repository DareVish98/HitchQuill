import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const source = readFileSync(
	new URL("../extension/src/fileLinkPath.ts", import.meta.url),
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
const { resolveChatFileLinkPath } = module.exports;

test("diff links with a worktree prefix resolve to the worktree file", () => {
	const workspace = mkdtempSync(join(tmpdir(), "hitchquill-file-link-"));
	try {
		const worktree = join(workspace, "effective-opener-worktree");
		const file = join(worktree, "packages", "beacon-server", "test.py");
		mkdirSync(join(worktree, "packages", "beacon-server"), {
			recursive: true,
		});
		writeFileSync(file, "assert True\n");
		assert.equal(
			resolveChatFileLinkPath(
				"effective-opener-worktree/packages/beacon-server/test.py",
				[worktree, workspace],
			),
			file,
		);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});
