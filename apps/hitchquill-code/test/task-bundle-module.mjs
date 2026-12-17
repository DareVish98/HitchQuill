// Extension code is transpiled on its own in these tests and handed a
// `require` that knows the editor. It imports the shared bundle module, so
// this file's exports are what `@hitchquill/core/task-bundle` is.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const source = await readFile(
	new URL("../../../packages/core/src/task-bundle.ts", import.meta.url),
	"utf8",
);
const module = { exports: {} };
new Function(
	"require",
	"module",
	"exports",
	transformSync(source, {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code,
)(require, module, module.exports);

export const taskBundleModule = module.exports;
