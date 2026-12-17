import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	canonicalJson,
	compareSemver,
	installableVersions,
	isNewerSemver,
	isVersionEligible,
	type SignedUpdateManifest,
	type SignedUpdateVersionIndex,
	selectUpdateDecision,
	verifyUpdateArtifact,
	verifyUpdateManifest,
	verifyUpdateVersionIndex,
} from "../src/index.js";

describe("isNewerSemver", () => {
	it("orders releases and pre-releases the way the update decision does", () => {
		expect(isNewerSemver("2.0.0-beta.1", "1.1.2")).toBe(true);
		expect(isNewerSemver("1.1.2", "2.0.0-beta.1")).toBe(false);
		// A beta is older than its own release, so a beta user is offered 2.0.0.
		expect(isNewerSemver("2.0.0", "2.0.0-beta.1")).toBe(true);
		expect(isNewerSemver("2.0.0-beta.1", "2.0.0")).toBe(false);
		expect(isNewerSemver("2.0.0-beta.2", "2.0.0-beta.1")).toBe(true);
		expect(isNewerSemver("2.0.0-beta.10", "2.0.0-beta.9")).toBe(true);
		expect(isNewerSemver("2.0.0-rc.1", "2.0.0-beta.9")).toBe(true);
		expect(isNewerSemver("1.0.0", "1.0.0")).toBe(false);
	});
	it("is false, not an error, for something that is not a version", () => {
		expect(isNewerSemver("latest", "1.0.0")).toBe(false);
		expect(isNewerSemver("1.0.0", "")).toBe(false);
		expect(isNewerSemver("1.0", "1.0.0")).toBe(false);
	});
});

describe("signed update channels", () => {
	const keys = generateKeyPairSync("ed25519");
	const trustedKeys = [
		{
			id: "release-2026",
			publicKeyPem: keys.publicKey.export({
				type: "spki",
				format: "pem",
			}) as string,
			channels: ["stable" as const, "beta" as const],
		},
	];

	function manifest(
		override: Partial<SignedUpdateManifest> = {},
	): SignedUpdateManifest {
		const unsigned = {
			schemaVersion: 2 as const,
			channel: "stable" as const,
			version: "1.2.3",
			sequence: 12,
			publishedAt: "2026-07-28T00:00:00.000Z",
			expiresAt: "2026-08-28T00:00:00.000Z",
			releaseNotesUrl:
				"https://gitlab.example.test/hitchquill/-/releases/v1.2.3",
			minimumSupportedVersion: "1.0.0",
			rolloutPercentage: 100,
			revocations: [],
			artifacts: [
				{
					name: "hitchquill-code-macos-arm64.zip",
					component: "hitchquill-code" as const,
					platform: "darwin" as const,
					architecture: "arm64" as const,
					url: "https://updates.example.test/hitchquill.zip",
					sha256: "a".repeat(64),
					size: 8,
				},
			],
			keyId: "release-2026",
			...override,
		};
		return {
			...unsigned,
			signature: sign(
				null,
				Buffer.from(canonicalJson(unsigned)),
				keys.privateKey,
			).toString("base64"),
		};
	}

	it("accepts a trusted monotonic manifest and verifies artifacts", () => {
		expect(
			verifyUpdateManifest(manifest(), {
				trustedKeys,
				channel: "stable",
				currentSequence: 11,
				now: new Date("2026-07-29T00:00:00.000Z"),
			}).sequence,
		).toBe(12);
		expect(() =>
			verifyUpdateArtifact(Buffer.from("artifact"), "0".repeat(64), 8),
		).toThrow("digest mismatch");
		expect(() =>
			verifyUpdateArtifact(Buffer.from("artifact"), "a".repeat(64), 7),
		).toThrow("size mismatch");
	});

	it("rejects tampering, cross-channel metadata, and silent rollback", () => {
		const tampered = manifest();
		tampered.version = "9.9.9";
		expect(() =>
			verifyUpdateManifest(tampered, {
				trustedKeys,
				channel: "stable",
				currentSequence: 11,
				now: new Date("2026-07-29T00:00:00.000Z"),
			}),
		).toThrow("signature");
		expect(() =>
			verifyUpdateManifest(manifest(), {
				trustedKeys,
				channel: "preview",
				currentSequence: 11,
				now: new Date("2026-07-29T00:00:00.000Z"),
			}),
		).toThrow("channel");
		expect(() =>
			verifyUpdateManifest(manifest({ sequence: 10 }), {
				trustedKeys,
				channel: "stable",
				currentSequence: 11,
				now: new Date("2026-07-29T00:00:00.000Z"),
			}),
		).toThrow("older than trusted state");
	});

	it("enforces revocation, rollout, compatibility, and semantic versions", () => {
		expect(() =>
			verifyUpdateManifest(
				manifest({
					revocations: [
						{
							version: "1.2.3",
							reason: "compromised",
							revokedAt: "2026-07-29T00:00:00.000Z",
						},
					],
				}),
				{
					trustedKeys,
					channel: "stable",
					currentSequence: 11,
					now: new Date("2026-07-29T00:00:00.000Z"),
				},
			),
		).toThrow("revoked");
		const withheld = manifest({ rolloutPercentage: 0 });
		expect(
			isVersionEligible(withheld, {
				currentVersion: "1.1.0",
				installationId: "installation-a",
			}),
		).toBe(false);
		expect(
			isVersionEligible(withheld, {
				currentVersion: "0.9.0",
				installationId: "installation-a",
			}),
		).toBe(true);
		expect(compareSemver("2.0.0", "1.99.99")).toBeGreaterThan(0);
		expect(compareSemver("2.0.0-beta.1", "2.0.0")).toBeLessThan(0);
	});

	it("uses a newer signed sequence for rollback and bypasses rollout for revoked installs", () => {
		const rollback = manifest({
			version: "1.1.9",
			sequence: 13,
			rollback: {
				fromSequence: 12,
				targetVersion: "1.1.9",
				reason: "regression in 1.2.3",
			},
		});
		verifyUpdateManifest(rollback, {
			trustedKeys,
			channel: "stable",
			currentSequence: 12,
			now: new Date("2026-07-29T00:00:00.000Z"),
		});
		expect(
			selectUpdateDecision(rollback, {
				currentVersion: "1.2.3",
				currentSequence: 12,
				installationId: "installation-a",
			}),
		).toEqual({
			kind: "rollback",
			version: "1.1.9",
			reason: "regression in 1.2.3",
		});

		const replacement = manifest({
			version: "1.2.4",
			rolloutPercentage: 0,
			revocations: [
				{
					version: "1.2.3",
					reason: "security issue",
					revokedAt: "2026-07-29T00:00:00.000Z",
				},
			],
		});
		expect(
			selectUpdateDecision(replacement, {
				currentVersion: "1.2.3",
				currentSequence: 11,
				installationId: "installation-a",
			}),
		).toEqual({ kind: "replace-revoked", version: "1.2.4" });
	});

	it("takes an older release's kept manifest only when it is read by name", () => {
		const kept = manifest({ version: "1.1.0", sequence: 5 });
		const options = {
			trustedKeys,
			channel: "stable" as const,
			currentSequence: 12,
			now: new Date("2026-07-29T00:00:00.000Z"),
		};
		// Read as an update it is a silent step back, and refused.
		expect(() => verifyUpdateManifest(kept, options)).toThrow(
			"older than trusted state",
		);
		// Read because the person chose it, it is checked in every other way.
		expect(
			verifyUpdateManifest(kept, { ...options, archived: true }).version,
		).toBe("1.1.0");
		const tampered = { ...kept, version: "1.0.0" };
		expect(() =>
			verifyUpdateManifest(tampered, { ...options, archived: true }),
		).toThrow("signature");
		expect(() =>
			verifyUpdateManifest(manifest({ sequence: 5 }), {
				...options,
				archived: true,
				now: new Date("2027-01-01T00:00:00.000Z"),
			}),
		).toThrow("expired");
		expect(() =>
			verifyUpdateManifest(
				manifest({
					sequence: 5,
					rollback: { fromSequence: 4, targetVersion: "1.2.3", reason: "x" },
				}),
				{ ...options, archived: true },
			),
		).toThrow("cannot carry a rollback");
	});

	it("does not fail every check after a rollback, or for installs it is not for", () => {
		const rollback = manifest({
			version: "1.1.9",
			sequence: 13,
			rollback: {
				fromSequence: 12,
				targetVersion: "1.1.9",
				reason: "regression in 1.2.3",
			},
		});
		const now = new Date("2026-07-29T00:00:00.000Z");
		// An install that took the rollback has its sequence: the same manifest
		// is "seen", not an error.
		expect(() =>
			verifyUpdateManifest(rollback, {
				trustedKeys,
				channel: "stable",
				currentSequence: 13,
				now,
			}),
		).not.toThrow();
		expect(
			selectUpdateDecision(rollback, {
				currentVersion: "1.1.9",
				currentSequence: 13,
				installationId: "installation-a",
			}),
		).toEqual({ kind: "none", reason: "seen" });
		// One that is behind is not offered it, and does not error either.
		expect(() =>
			verifyUpdateManifest(rollback, {
				trustedKeys,
				channel: "stable",
				currentSequence: 9,
				now,
			}),
		).not.toThrow();
		expect(
			selectUpdateDecision(rollback, {
				currentVersion: "1.0.0",
				currentSequence: 9,
				installationId: "installation-a",
			}),
		).toEqual({ kind: "none", reason: "older" });
		// A rollback that points forward or at another version is malformed.
		expect(() =>
			verifyUpdateManifest(
				manifest({
					version: "1.1.9",
					sequence: 13,
					rollback: { fromSequence: 13, targetVersion: "1.1.9", reason: "x" },
				}),
				{ trustedKeys, channel: "stable", currentSequence: 12, now },
			),
		).toThrow("not explicitly authorized");
	});

	it("lists the versions a person may install from a signed list", () => {
		const entry = (version: string, platforms = ["darwin-arm64"]) => ({
			version,
			sequence: 5,
			publishedAt: "2026-07-01T00:00:00.000Z",
			summary: `release ${version}`,
			platforms,
		});
		function list(override: Partial<SignedUpdateVersionIndex> = {}) {
			const unsigned = {
				schemaVersion: 1 as const,
				kind: "version-index" as const,
				channel: "stable" as const,
				generatedAt: "2026-07-28T00:00:00.000Z",
				expiresAt: "2026-08-28T00:00:00.000Z",
				versions: [
					entry("1.0.9"),
					entry("1.2.3"),
					entry("1.1.0"),
					entry("1.1.5", ["linux-x64"]),
					entry("0.9.0"),
				],
				keyId: "release-2026",
				...override,
			};
			return {
				...unsigned,
				signature: sign(
					null,
					Buffer.from(canonicalJson(unsigned)),
					keys.privateKey,
				).toString("base64"),
			};
		}
		const options = {
			trustedKeys,
			channel: "stable" as const,
			now: new Date("2026-07-29T00:00:00.000Z"),
		};
		const index = list();
		expect(verifyUpdateVersionIndex(index, options).versions).toHaveLength(5);
		// Tampering, another channel, an unknown key and an expired list are refused.
		expect(() =>
			verifyUpdateVersionIndex(
				{
					...index,
					versions: [...index.versions, entry("9.9.9")],
				},
				options,
			),
		).toThrow("signature");
		expect(() =>
			verifyUpdateVersionIndex(index, { ...options, channel: "beta" }),
		).toThrow("channel");
		expect(() =>
			verifyUpdateVersionIndex(list({ keyId: "someone-else" }), options),
		).toThrow("not trusted");
		expect(() =>
			verifyUpdateVersionIndex(index, {
				...options,
				now: new Date("2026-09-01T00:00:00.000Z"),
			}),
		).toThrow("expired");
		expect(() =>
			verifyUpdateVersionIndex(
				list({ versions: [entry("1.0.9"), entry("1.0.9")] }),
				options,
			),
		).toThrow("twice");

		// Newest first; no build for this machine, revoked, or older than the
		// minimum the channel supports: not offered.
		expect(
			installableVersions(
				index,
				{
					minimumSupportedVersion: "1.0.0",
					revocations: [
						{
							version: "1.1.0",
							reason: "bad",
							revokedAt: "2026-07-20T00:00:00.000Z",
						},
					],
				},
				{ platform: "darwin", architecture: "arm64" },
			).map((item) => item.version),
		).toEqual(["1.2.3", "1.0.9"]);
	});

	it("accepts an already verified sequence without prompting again", () => {
		const seen = manifest();
		expect(() =>
			verifyUpdateManifest(seen, {
				trustedKeys,
				channel: "stable",
				currentSequence: 12,
				now: new Date("2026-07-29T00:00:00.000Z"),
			}),
		).not.toThrow();
		expect(
			selectUpdateDecision(seen, {
				currentVersion: "1.1.0",
				currentSequence: 12,
				installationId: "installation-a",
			}),
		).toEqual({ kind: "none", reason: "seen" });
	});
});
