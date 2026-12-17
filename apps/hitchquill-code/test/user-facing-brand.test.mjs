import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const allowlist = JSON.parse(
	await readFile(
		path.join(
			repo,
			"apps/hitchquill-code/branding/upstream-brand-allowlist.json",
		),
		"utf8",
	),
);
const forbidden = /\b(?:VS Code|Visual Studio Code|Code - OSS)\b/g;
const textExtensions = new Set([
	".css",
	".html",
	".js",
	".json",
	".md",
	".mjs",
	".sh",
	".svg",
	".ts",
	".tsx",
	".xml",
]);

test("HitchQuill-owned user surfaces contain no upstream product branding", async () => {
	const files = (
		await Promise.all(
			["README.md", "docs", "scripts", "apps/hitchquill-code"].map((entry) =>
				collect(path.join(repo, entry)),
			),
		)
	).flat();
	const violations = [];
	for (const file of files) {
		const relative = path.relative(repo, file);
		if (allowlist[relative]) continue;
		// Other tests in this folder make and remove scratch folders while this
		// one walks it: a file that is gone by now is not a user surface.
		const contents = await readFile(file, "utf8").catch((error) => {
			if (error?.code === "ENOENT") return "";
			throw error;
		});
		for (const match of contents.matchAll(forbidden)) {
			const line = contents.slice(0, match.index).split("\n").length;
			violations.push(`${relative}:${line}: ${match[0]}`);
		}
	}
	assert.deepEqual(violations, []);
	for (const [file, reason] of Object.entries(allowlist)) {
		assert.ok(reason.trim(), `${file} must document its compatibility reason`);
	}
});

async function collect(target) {
	const info = await readdir(target, { withFileTypes: true }).catch(() => []);
	if (!info.length) {
		return textExtensions.has(path.extname(target)) ||
			path.basename(target) === "README.md"
			? [target]
			: [];
	}
	const files = [];
	for (const entry of info) {
		if ([".build", "node_modules", "out"].includes(entry.name)) continue;
		// Scratch folders that other tests create here (.tmp-made-git-…) are
		// not user surfaces either, and they come and go while this walks.
		if (entry.name.startsWith(".tmp-")) continue;
		const absolute = path.join(target, entry.name);
		if (entry.isDirectory()) files.push(...(await collect(absolute)));
		else if (textExtensions.has(path.extname(entry.name))) files.push(absolute);
	}
	return files;
}
