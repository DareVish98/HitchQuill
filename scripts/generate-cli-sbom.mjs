#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const output = resolve(process.argv[2] ?? "hitchquill-cli.cdx.json");
const listed = spawnSync(
	"corepack",
	[
		"pnpm",
		"--filter",
		"@hitchquill/cli",
		"list",
		"--prod",
		"--json",
		"--depth",
		"Infinity",
	],
	{ encoding: "utf8" },
);
if (listed.status !== 0) {
	throw new Error(listed.stderr || "pnpm dependency inventory failed");
}
const roots = JSON.parse(listed.stdout);
const components = new Map();

async function visit(node, dependencyName) {
	if (!node) return;
	let manifest;
	if (node.path) {
		try {
			manifest = JSON.parse(
				await readFile(resolve(node.path, "package.json"), "utf8"),
			);
		} catch {
			// A packed dependency may not expose its source path.
		}
	}
	const name = node.name ?? node.from ?? dependencyName ?? manifest?.name;
	const version = String(node.version ?? manifest?.version ?? "").startsWith(
		"link:",
	)
		? manifest?.version
		: (node.version ?? manifest?.version);
	if (!name || !version) return;
	const key = `${name}@${version}`;
	if (!components.has(key)) {
		const license = manifest?.license;
		components.set(key, {
			type: "library",
			name,
			version,
			"bom-ref": `pkg:npm/${encodeURIComponent(name)}@${version}`,
			purl: `pkg:npm/${encodeURIComponent(name)}@${version}`,
			...(license ? { licenses: [{ license: { id: license } }] } : {}),
		});
	}
	for (const [childName, dependency] of Object.entries(
		node.dependencies ?? {},
	)) {
		await visit(dependency, childName);
	}
}

for (const root of roots) await visit(root);
const document = {
	bomFormat: "CycloneDX",
	specVersion: "1.5",
	serialNumber: `urn:uuid:${randomUUID()}`,
	version: 1,
	metadata: {
		timestamp: new Date().toISOString(),
		component: {
			type: "application",
			name: "@hitchquill/cli",
			version: "0.1.0",
		},
	},
	components: [...components.values()],
};
await writeFile(output, `${JSON.stringify(document, null, 2)}\n`);
process.stdout.write(`${output}\n`);
