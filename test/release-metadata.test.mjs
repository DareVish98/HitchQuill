import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
	canonicalJson,
	generateReleaseMetadata,
	renderJetBrainsRepository,
} from "../scripts/generate-release-metadata.mjs";

test("release manifests and Rider repositories are deterministic and signed", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "hitchquill-release-"));
	const artifacts = path.join(root, "artifacts");
	await mkdir(artifacts);
	await writeFile(
		path.join(artifacts, "hitchquill-code-linux-x64.tar.gz"),
		"code",
	);
	await writeFile(
		path.join(artifacts, "hitchquill-rider-linux-x64.zip"),
		"rider",
	);
	const keys = generateKeyPairSync("ed25519");
	const options = {
		version: "2.1.0-beta.1",
		channel: "beta",
		sequence: 2010001,
		baseUrl:
			"https://gitlab.example.test/api/v4/projects/1/packages/generic/hitchquill/2.1.0-beta.1",
		releaseNotesUrl:
			"https://gitlab.example.test/hitchquill/-/releases/v2.1.0-beta.1",
		minimumSupportedVersion: "1.9.0",
		minimumControlPlaneVersion: "1.4.0",
		rolloutPercentage: 15,
		keyId: "release-2026",
		artifactDirectory: artifacts,
		publishedAt: "2026-07-28T12:00:00.000Z",
		expiresAt: "2026-08-04T12:00:00.000Z",
		riderSinceBuild: "253",
		privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
	};
	const first = await generateReleaseMetadata({
		...options,
		outputDirectory: path.join(root, "first"),
	});
	const second = await generateReleaseMetadata({
		...options,
		outputDirectory: path.join(root, "second"),
	});
	assert.deepEqual(first, second);
	const { signature, ...signed } = first.manifest;
	assert.equal(
		verify(
			null,
			Buffer.from(canonicalJson(signed)),
			keys.publicKey,
			Buffer.from(signature, "base64"),
		),
		true,
	);
	assert.match(first.pluginRepository, /id="dev\.hitchquill"/);
	assert.match(first.pluginRepository, /SHA-256: [a-f0-9]{64}/);
	assert.equal(
		await readFile(path.join(root, "first", "beta.json"), "utf8"),
		await readFile(path.join(root, "second", "beta.json"), "utf8"),
	);
});

test("repository XML escapes immutable asset URLs", () => {
	const xml = renderJetBrainsRepository({
		version: "1.0.0",
		channel: "stable",
		sinceBuild: "253",
		releaseNotesUrl: "https://example.test/release",
		artifacts: [
			{
				url: "https://example.test/plugin?a=1&b=2",
				sha256: "a".repeat(64),
			},
		],
	});
	assert.match(xml, /a=1&amp;b=2/);
});

test("license and notice artifacts are metadata rather than application installers", async () => {
	const root = await mkdtemp(
		path.join(tmpdir(), "hitchquill-release-license-"),
	);
	const artifacts = path.join(root, "artifacts");
	await mkdir(artifacts);
	await writeFile(path.join(artifacts, "LICENSE"), "Apache-2.0");
	await writeFile(path.join(artifacts, "NOTICE"), "HitchQuill notices");
	const keys = generateKeyPairSync("ed25519");
	const { manifest } = await generateReleaseMetadata({
		version: "1.0.0",
		channel: "stable",
		sequence: 1,
		baseUrl: "https://updates.example.test/1.0.0",
		releaseNotesUrl: "https://updates.example.test/notes",
		minimumSupportedVersion: "1.0.0",
		rolloutPercentage: 0,
		keyId: "test",
		artifactDirectory: artifacts,
		outputDirectory: path.join(root, "output"),
		publishedAt: "2026-09-22T00:00:00.000Z",
		expiresAt: "2026-09-29T00:00:00.000Z",
		riderSinceBuild: "253",
		privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
	});
	assert.deepEqual(
		manifest.artifacts.map((artifact) => artifact.component),
		["metadata", "metadata"],
	);
});

test("release metadata rejects ambiguous revocation and rollback instructions", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "hitchquill-release-policy-"));
	const artifacts = path.join(root, "artifacts");
	await mkdir(artifacts);
	await writeFile(
		path.join(artifacts, "hitchquill-code-linux-x64.tar.gz"),
		"code",
	);
	const keys = generateKeyPairSync("ed25519");
	const base = {
		version: "2.0.0",
		channel: "stable",
		sequence: 20,
		baseUrl: "https://updates.example.test/2.0.0",
		releaseNotesUrl: "https://updates.example.test/notes",
		minimumSupportedVersion: "1.0.0",
		rolloutPercentage: 100,
		keyId: "test",
		artifactDirectory: artifacts,
		outputDirectory: path.join(root, "output"),
		publishedAt: "2026-09-22T00:00:00.000Z",
		expiresAt: "2026-09-29T00:00:00.000Z",
		riderSinceBuild: "253",
		privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
	};
	await assert.rejects(
		generateReleaseMetadata({
			...base,
			rollback: { fromSequence: 19, targetVersion: "1.9.0", reason: "bad" },
		}),
		/bind a prior sequence/,
	);
	await assert.rejects(
		generateReleaseMetadata({
			...base,
			revocations: [
				{ version: "1.9.0", reason: "", revokedAt: "2026-09-22T00:00:00Z" },
			],
		}),
		/revocation reason/,
	);
});
