import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));

function sourceFiles(dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...sourceFiles(path));
		else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name))
			out.push(path);
	}
	return out;
}

// The packages' own subpaths (`@hitchquill/core/schedule`) are not found by the
// "@hitchquill/core" alias, so each bundle must name every one its code imports. A
// missing one passes typecheck and tests and fails only when the release builds.
function importedSubpaths(...dirs) {
	const found = new Set();
	for (const dir of dirs)
		for (const file of sourceFiles(join(root, dir)))
			for (const match of readFileSync(file, "utf8").matchAll(
				/from\s+"(@hitchquill\/[a-z-]+\/[a-z-]+)"/g,
			))
				found.add(match[1]);
	return [...found].sort();
}

const bundles = [
	{
		script: "scripts/bundle-agent.mjs",
		code: ["apps/agent-daemon/src"],
	},
	{
		script: "scripts/bundle-cli.mjs",
		code: ["apps/agent-daemon/src", "apps/hitchquill-cli/src"],
	},
];

for (const { script, code } of bundles)
	test(`${script} names every package subpath its code imports`, () => {
		const text = readFileSync(join(root, script), "utf8");
		const missing = importedSubpaths(...code).filter(
			(name) => !text.includes(`"${name}"`),
		);
		assert.deepEqual(missing, []);
	});
