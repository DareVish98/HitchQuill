#!/usr/bin/env node
// Fails early, in plain words, when Node is too old for the repository.
// Older Node versions do not fail clearly: vitest dies with
// ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING, and the extension's node:test files
// fail with "Unknown file extension .ts" because Node 20 cannot import
// TypeScript. Run it before a test script: `node scripts/check-node.mjs`.
import { readFileSync } from "node:fs";

const root = new URL("../package.json", import.meta.url);
const wanted = JSON.parse(readFileSync(root, "utf8")).engines?.node ?? ">=22";
const minimum = Number(/(\d+)/.exec(wanted)?.[1] ?? 22);
const have = Number(process.versions.node.split(".")[0]);

if (have < minimum) {
	console.error(
		`HitchQuill needs Node ${minimum} or newer to build and test (this is Node ${process.versions.node}).\n` +
			"Switch with `nvm use 22` (or `nvm install 22`), then run the command again.",
	);
	process.exit(1);
}
