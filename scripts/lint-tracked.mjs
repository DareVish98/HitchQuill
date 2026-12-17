#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const supportedExtension =
	/\.(?:cjs|css|cts|graphql|gql|html|js|json|jsonc|jsx|mjs|mts|ts|tsx)$/i;
const generatedOrVendored = [
	/(?:^|\/)\.claude\/worktrees\//,
	/(?:^|\/)\.hitchquill\//,
	/(?:^|\/)(?:bin|build|dist|node_modules|obj)\//,
	/^apps\/hitchquill-code\/\.build\//,
	/^apps\/hitchquill-code\/extension\/(?:daemon|out)\//,
	/^apps\/hitchquill-code\/extension\/media\/canvas\/runtime\.js$/,
	/^apps\/hitchquill-code\/extension\/media\/canvas\/worker\.js$/,
	/^release\//,
	/^validation-artifacts\//,
	/^vendor\//,
];

const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
	encoding: "utf8",
	maxBuffer: 64 * 1024 * 1024,
})
	.split("\0")
	.filter(Boolean)
	.filter((file) => supportedExtension.test(file))
	.filter((file) => !generatedOrVendored.some((pattern) => pattern.test(file)));

if (trackedFiles.length === 0) {
	console.error("No tracked source files were found for linting.");
	process.exit(1);
}

const result = spawnSync(
	process.execPath,
	[
		fileURLToPath(
			new URL("../node_modules/@biomejs/biome/bin/biome", import.meta.url),
		),
		"check",
		...trackedFiles,
	],
	{ stdio: "inherit" },
);

if (result.error) {
	console.error(result.error.message);
	process.exit(1);
}

process.exit(result.status ?? 1);
