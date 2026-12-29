#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { cp, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const extension = process.env.HITCHQUILL_CODE_EXTENSION_DIR
	? path.resolve(root, process.env.HITCHQUILL_CODE_EXTENSION_DIR)
	: path.join(root, "apps", "hitchquill-code", "extension");
const extensionSource = path.join(
	root,
	"apps",
	"hitchquill-code",
	"extension",
	"src",
);

await build({
	entryPoints: [path.join(extensionSource, "extension.ts")],
	outfile: path.join(extension, "out", "extension.js"),
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node22",
	external: ["vscode"],
	alias: {
		"@hitchquill/client": path.join(
			root,
			"packages",
			"client",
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
		"@hitchquill/core/learned-memory": path.join(
			root,
			"packages",
			"core",
			"src",
			"learned-memory.ts",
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
		"@hitchquill/core/usage-audit": path.join(
			root,
			"packages",
			"core",
			"src",
			"usage-audit.ts",
		),
		"@hitchquill/core/shell-command": path.join(
			root,
			"packages",
			"core",
			"src",
			"shell-command.ts",
		),
		"@hitchquill/core/support": path.join(
			root,
			"packages",
			"core",
			"src",
			"support.ts",
		),
		"@hitchquill/core/task-bundle": path.join(
			root,
			"packages",
			"core",
			"src",
			"task-bundle.ts",
		),
		"@hitchquill/core/update": path.join(
			root,
			"packages",
			"core",
			"src",
			"update.ts",
		),
		"@hitchquill/protocol": path.join(
			root,
			"packages",
			"protocol",
			"src",
			"index.ts",
		),
		"@hitchquill/sdk": path.join(
			root,
			"packages",
			"sdk-typescript",
			"src",
			"index.ts",
		),
	},
	sourcemap: true,
	legalComments: "linked",
});

console.log("Bundled HitchQuill Code extension with shared client.");

// The Admin screen: the admin website's pages, bundled for a webview, with
// their server calls made by the extension (see adminScreen.ts).
await build({
	entryPoints: [path.join(root, "apps", "admin-web", "src", "app", "main.tsx")],
	outfile: path.join(extension, "out", "admin", "admin.js"),
	bundle: true,
	platform: "browser",
	format: "iife",
	target: "es2022",
	jsx: "automatic",
	minify: true,
	define: { "process.env.NODE_ENV": '"production"' },
	loader: { ".woff2": "file", ".woff": "file", ".svg": "file", ".png": "file" },
	legalComments: "linked",
});
console.log("Bundled the Admin screen.");

// PDF.js loads its worker and standard font data at runtime, even when the
// parser itself is bundled into extension.js.
const pdfDistribution = path.dirname(
	path.dirname(
		path.dirname(require.resolve("pdfjs-dist/legacy/build/pdf.mjs")),
	),
);
await cp(
	path.join(pdfDistribution, "legacy", "build", "pdf.mjs"),
	path.join(extension, "out", "pdf.mjs"),
);
await cp(
	path.join(pdfDistribution, "legacy", "build", "pdf.worker.mjs"),
	path.join(extension, "out", "pdf.worker.mjs"),
);
await cp(
	path.join(pdfDistribution, "standard_fonts"),
	path.join(extension, "out", "standard_fonts"),
	{ recursive: true, force: true },
);

// The webview protocol lives in media/chat.js, outside the esbuild entry
// point. When updating an existing packaged app, bundling only extension.js
// can leave the host and webview on different message versions (for example,
// historyBatch) and make restored chats appear empty. Keep the media paired
// with the extension code in incremental builds too.
const sourceMedia = path.join(
	root,
	"apps",
	"hitchquill-code",
	"extension",
	"media",
);
const targetMedia = path.join(extension, "media");
if (path.resolve(sourceMedia) !== path.resolve(targetMedia)) {
	await mkdir(targetMedia, { recursive: true });
	await cp(sourceMedia, targetMedia, { recursive: true, force: true });
}

const runtime = spawnSync(
	process.execPath,
	[path.join(root, "scripts", "bundle-canvas-runtime.mjs")],
	{ stdio: "inherit" },
);
if (runtime.status !== 0) process.exit(runtime.status ?? 1);
