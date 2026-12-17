import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyReleaseEvidence } from "../scripts/verify-release-evidence.mjs";

async function createEvidenceFixture() {
	const directory = await mkdtemp(
		path.join(tmpdir(), "hitchquill-release-evidence-"),
	);
	const payloads = new Map([
		["LICENSE", "Apache-2.0\n"],
		["NOTICE", "HitchQuill notices\n"],
		["hitchquill-code-linux-x64.tar.gz", "application"],
		[
			"sbom.spdx.json",
			JSON.stringify({ spdxVersion: "SPDX-2.3", packages: [] }),
		],
		[
			"provenance.json",
			JSON.stringify({
				_type: "https://in-toto.io/Statement/v1",
				predicateType: "https://slsa.dev/provenance/v1",
			}),
		],
	]);
	for (const [name, content] of payloads) {
		await writeFile(path.join(directory, name), content);
		await writeFile(
			path.join(directory, `${name}.sig`),
			`signature for ${name}`,
		);
	}
	const sums = [...payloads]
		.map(
			([name, content]) =>
				`${createHash("sha256").update(content).digest("hex")}  ${name}`,
		)
		.sort()
		.join("\n");
	await writeFile(path.join(directory, "SHA256SUMS"), `${sums}\n`);
	return { directory, payloads };
}

test("release evidence requires licensing, integrity, provenance, SBOM, and signatures", async () => {
	const { directory } = await createEvidenceFixture();
	const result = await verifyReleaseEvidence(directory);
	assert.equal(result.artifacts.length, 5);
	assert.equal(result.checksums, 5);
});

test("release evidence rejects a modified artifact even when a signature file exists", async () => {
	const { directory } = await createEvidenceFixture();
	await writeFile(
		path.join(directory, "hitchquill-code-linux-x64.tar.gz"),
		"modified",
	);
	await assert.rejects(verifyReleaseEvidence(directory), /checksum mismatch/);
});

test("release evidence rejects a non-file license entry", async () => {
	const { directory } = await createEvidenceFixture();
	await unlink(path.join(directory, "LICENSE"));
	await mkdir(path.join(directory, "LICENSE"));
	await assert.rejects(
		verifyReleaseEvidence(directory),
		/regular file: LICENSE/,
	);
});

test("release evidence rejects an artifact without a detached signature", async () => {
	const { directory } = await createEvidenceFixture();
	await unlink(path.join(directory, "NOTICE.sig"));
	await assert.rejects(
		verifyReleaseEvidence(directory),
		/missing detached signature for NOTICE/,
	);
});
