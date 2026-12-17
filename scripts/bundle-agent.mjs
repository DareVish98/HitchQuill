#!/usr/bin/env node
import { chmod, copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "apps", "agent-daemon", "src", "index.ts");
const isolatedExtension = process.env.HITCHQUILL_CODE_EXTENSION_DIR
	? path.resolve(root, process.env.HITCHQUILL_CODE_EXTENSION_DIR)
	: undefined;
const riderDaemon = path.join(
	root,
	"apps",
	"rider-plugin",
	"build",
	"generated-resources",
	"daemon",
);
const outputs = isolatedExtension
	? [path.join(isolatedExtension, "daemon", "hitchquill-agent.mjs")]
	: [
			path.join(
				root,
				"apps",
				"hitchquill-code",
				"extension",
				"daemon",
				"hitchquill-agent.mjs",
			),
			path.join(riderDaemon, "hitchquill-agent.mjs"),
		];

for (const outfile of outputs) {
	await mkdir(path.dirname(outfile), { recursive: true });
	await build({
		entryPoints: [entry],
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		banner: {
			js: 'import { createRequire as __hitchquillCreateRequire } from "node:module"; const require = __hitchquillCreateRequire(import.meta.url);',
		},
		alias: {
			// The shared pricing and schedule code are subpaths of the core package;
			// naming each keeps the "@hitchquill/core" alias below from capturing it.
			"@hitchquill/core/learned-memory": path.join(
				root,
				"packages",
				"core",
				"src",
				"learned-memory.ts",
			),
			"@hitchquill/core/legacy": path.join(
				root,
				"packages",
				"core",
				"src",
				"legacy.ts",
			),
			"@hitchquill/core/pricing": path.join(
				root,
				"packages",
				"core",
				"src",
				"pricing.ts",
			),
			"@hitchquill/core/schedule": path.join(
				root,
				"packages",
				"core",
				"src",
				"schedule.ts",
			),
			"@hitchquill/core": path.join(
				root,
				"packages",
				"core",
				"src",
				"index.ts",
			),
			"@hitchquill/harness-sdk": path.join(
				root,
				"packages",
				"harness-sdk",
				"src",
				"index.ts",
			),
			"@hitchquill/harness-opencode": path.join(
				root,
				"packages",
				"harness-opencode",
				"src",
				"index.ts",
			),
			"@hitchquill/protocol": path.join(
				root,
				"packages",
				"protocol",
				"src",
				"index.ts",
			),
		},
		sourcemap: false,
		legalComments: "linked",
	});
	await chmod(outfile, 0o755);
}

const nodeSource = process.env.HITCHQUILL_NODE_BINARY || process.execPath;
if (!isolatedExtension) {
	const riderNode = path.join(
		riderDaemon,
		process.platform === "win32" ? "node.exe" : "node",
	);
	await copyFile(nodeSource, riderNode);
	if (process.platform !== "win32") await chmod(riderNode, 0o755);
}

console.log(`Bundled HitchQuill agent from ${path.relative(root, entry)}`);
