#!/usr/bin/env node

import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export async function verifyReleaseEvidence(directory) {
	const root = path.resolve(directory);
	const entries = (await readdir(root)).sort();
	if (entries.length === 0)
		throw new Error("release artifact directory is empty");

	const files = new Map();
	for (const name of entries) {
		if (
			name.includes("/") ||
			name.includes("\\") ||
			name === "." ||
			name === ".."
		) {
			throw new Error(`invalid release artifact name: ${name}`);
		}
		const artifact = path.join(root, name);
		const metadata = await lstat(artifact);
		if (!metadata.isFile() || metadata.isSymbolicLink()) {
			throw new Error(`release artifact must be a regular file: ${name}`);
		}
		if (metadata.size === 0)
			throw new Error(`release artifact is empty: ${name}`);
		files.set(name, artifact);
	}

	for (const required of [
		"LICENSE",
		"NOTICE",
		"SHA256SUMS",
		"sbom.spdx.json",
		"provenance.json",
	]) {
		if (!files.has(required))
			throw new Error(`missing required release evidence: ${required}`);
	}

	const checksums = parseChecksums(
		await readFile(files.get("SHA256SUMS"), "utf8"),
	);
	const checksummed = [...files.keys()].filter(
		(name) => name !== "SHA256SUMS" && !name.endsWith(".sig"),
	);
	for (const name of checksummed) {
		const expected = checksums.get(name);
		if (!expected) throw new Error(`SHA256SUMS does not cover ${name}`);
		const actual = createHash("sha256")
			.update(await readFile(files.get(name)))
			.digest("hex");
		if (actual !== expected) throw new Error(`checksum mismatch for ${name}`);
		if (!files.has(`${name}.sig`))
			throw new Error(`missing detached signature for ${name}`);
	}
	for (const name of checksums.keys()) {
		if (!checksummed.includes(name))
			throw new Error(`SHA256SUMS references an unknown artifact: ${name}`);
	}

	const sbom = JSON.parse(await readFile(files.get("sbom.spdx.json"), "utf8"));
	if (sbom.spdxVersion !== "SPDX-2.3" || !Array.isArray(sbom.packages)) {
		throw new Error("sbom.spdx.json is not an SPDX 2.3 package inventory");
	}
	const provenance = JSON.parse(
		await readFile(files.get("provenance.json"), "utf8"),
	);
	if (
		provenance._type !== "https://in-toto.io/Statement/v1" ||
		provenance.predicateType !== "https://slsa.dev/provenance/v1"
	) {
		throw new Error(
			"provenance.json is not an in-toto SLSA provenance statement",
		);
	}
	return { artifacts: checksummed.sort(), checksums: checksums.size };
}

function parseChecksums(source) {
	const checksums = new Map();
	for (const line of source.trimEnd().split("\n")) {
		const match = /^([a-f0-9]{64}) {2}([^/\\\s]+)$/.exec(line);
		if (!match) throw new Error(`invalid SHA256SUMS entry: ${line}`);
		if (checksums.has(match[2]))
			throw new Error(`duplicate SHA256SUMS entry: ${match[2]}`);
		checksums.set(match[2], match[1]);
	}
	if (checksums.size === 0) throw new Error("SHA256SUMS is empty");
	return checksums;
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(new URL(import.meta.url).pathname)
) {
	const directory = process.argv[2];
	if (!directory || process.argv.length !== 3) {
		throw new Error("usage: verify-release-evidence.mjs <artifact-directory>");
	}
	const result = await verifyReleaseEvidence(directory);
	process.stdout.write(
		`Verified release evidence for ${result.artifacts.length} artifact(s).\n`,
	);
}
