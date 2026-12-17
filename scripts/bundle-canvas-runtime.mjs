#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outdir = path.join(
	root,
	"apps",
	"hitchquill-code",
	"extension",
	"media",
	"canvas",
);

await build({
	entryPoints: [path.join(root, "scripts", "canvas-runtime-entry.ts")],
	outfile: path.join(outdir, "runtime.js"),
	bundle: true,
	format: "iife",
	platform: "browser",
	minify: true,
	define: { "process.env.NODE_ENV": '"production"' },
});

await build({
	entryPoints: [path.join(root, "scripts", "canvas-worker-entry.ts")],
	outfile: path.join(outdir, "worker.js"),
	bundle: true,
	format: "iife",
	platform: "browser",
	minify: true,
});

for (const name of ["runtime.js", "worker.js"]) {
	const output = path.join(outdir, name);
	const source = await readFile(output, "utf8");
	await writeFile(output, source.replace(/[\t ]+$/gm, ""));
}

console.log("Bundled HitchQuill canvas runtime.");
