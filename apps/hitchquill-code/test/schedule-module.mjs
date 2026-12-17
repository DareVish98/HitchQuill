// Extension code is transpiled on its own in these tests and handed a
// `require` that knows the editor. It imports the shared schedule module, so
// this file's exports are what `@hitchquill/core/schedule` is.
import { readFile } from "node:fs/promises";
import { transformSync } from "esbuild";

const source = await readFile(
	new URL("../../../packages/core/src/schedule.ts", import.meta.url),
	"utf8",
);
const module = { exports: {} };
new Function(
	"module",
	"exports",
	transformSync(source, {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code,
)(module, module.exports);

export const scheduleModule = module.exports;
