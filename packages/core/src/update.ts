import { createHash, createPublicKey, verify } from "node:crypto";

export type UpdateChannel = "stable" | "beta" | "nightly";
export type UpdatePlatform = "darwin" | "linux" | "win32";
export type UpdateArchitecture = "arm64" | "x64";

export type UpdateArtifact = {
	name: string;
	component:
		| "hitchquill-code"
		| "hitchquill-app"
		| "rider-plugin"
		| "cli"
		| "sdk"
		| "container"
		| "helm"
		| "metadata";
	platform: UpdatePlatform | "any";
	architecture: UpdateArchitecture | "any";
	url: string;
	sha256: string;
	size: number;
	signatureUrl?: string;
};

export type SignedUpdateManifest = {
	schemaVersion: 2;
	channel: UpdateChannel;
	version: string;
	sequence: number;
	publishedAt: string;
	expiresAt: string;
	releaseNotesUrl: string;
	minimumSupportedVersion: string;
	minimumControlPlaneVersion?: string;
	rolloutPercentage: number;
	artifacts: UpdateArtifact[];
	revocations: Array<{
		version: string;
		reason: string;
		revokedAt: string;
	}>;
	rollback?: {
		fromSequence: number;
		targetVersion: string;
		reason: string;
	};
	keyId: string;
	signature: string;
};

export type TrustedUpdateKey = {
	id: string;
	publicKeyPem: string;
	channels: UpdateChannel[];
	revoked?: boolean;
};

export type UpdateDecision =
	| { kind: "none"; reason: "current" | "withheld" | "older" | "seen" }
	| { kind: "upgrade"; version: string }
	| { kind: "rollback"; version: string; reason: string }
	| { kind: "replace-revoked"; version: string };

export function verifyUpdateManifest(
	manifest: SignedUpdateManifest,
	options: {
		trustedKeys: TrustedUpdateKey[];
		channel: UpdateChannel;
		currentSequence: number;
		now?: Date;
		/** A manifest kept for one past version (`archive-<version>.json`), read
		 * because the person chose that version. It is checked like any other
		 * (signature, key, channel, expiry, hashes) except for the sequence
		 * number: that counter stops cached metadata from silently replacing
		 * what is installed, and a version the person picked by name is not
		 * silent. It can never carry a rollback. */
		archived?: boolean;
	},
): Omit<SignedUpdateManifest, "signature"> {
	if (manifest.schemaVersion !== 2)
		throw new Error("unsupported update manifest");
	if (manifest.channel !== options.channel)
		throw new Error("update channel mismatch");
	assertSemver(manifest.version, "manifest version");
	assertSemver(manifest.minimumSupportedVersion, "minimum supported version");
	if (compareSemver(manifest.version, manifest.minimumSupportedVersion) < 0)
		throw new Error("update version predates minimum supported version");
	if (manifest.minimumControlPlaneVersion !== undefined)
		assertSemver(
			manifest.minimumControlPlaneVersion,
			"minimum control plane version",
		);
	if (!Number.isInteger(manifest.sequence) || manifest.sequence < 1)
		throw new Error("update sequence is invalid");
	if (
		!Number.isInteger(manifest.rolloutPercentage) ||
		manifest.rolloutPercentage < 0 ||
		manifest.rolloutPercentage > 100
	)
		throw new Error("update rollout percentage is invalid");
	const publishedAt = parseTimestamp(manifest.publishedAt, "published at");
	const expiresAt = parseTimestamp(manifest.expiresAt, "expires at");
	if (expiresAt <= publishedAt)
		throw new Error("update manifest expiry is not after publication");
	if (expiresAt <= (options.now ?? new Date()).getTime())
		throw new Error("update manifest expired");
	const key = options.trustedKeys.find(
		(candidate) => candidate.id === manifest.keyId,
	);
	if (!key || key.revoked || !key.channels.includes(manifest.channel))
		throw new Error("update signing key is not trusted");
	const { signature, ...signed } = manifest;
	if (
		!verify(
			null,
			Buffer.from(canonicalJson(signed)),
			createPublicKey(key.publicKeyPem),
			Buffer.from(signature, "base64"),
		)
	)
		throw new Error("update manifest signature is invalid");
	// Sequence numbers are anti-replay counters, including for rollback
	// manifests. A rollback therefore points at an older version from a newer
	// signed sequence; accepting an older sequence would let cached metadata
	// silently undo a security update.
	if (options.archived) {
		if (manifest.rollback)
			throw new Error("an archived release manifest cannot carry a rollback");
	} else if (manifest.sequence < options.currentSequence)
		throw new Error("update manifest sequence is older than trusted state");
	// Whether a rollback applies to this install is decided by
	// `selectUpdateDecision`: only one at exactly `fromSequence` takes it. A
	// manifest that is merely not for this install, or that this install already
	// took (its sequence is now the manifest's own), is not an error; it used to
	// be, and every check after a rollback failed until the next release.
	if (manifest.rollback) {
		if (
			manifest.rollback.fromSequence >= manifest.sequence ||
			manifest.rollback.targetVersion !== manifest.version ||
			!manifest.rollback.reason.trim()
		)
			throw new Error("update rollback is not explicitly authorized");
	}
	const revokedVersions = new Set(
		manifest.revocations.map((revocation) => {
			assertSemver(revocation.version, "revoked version");
			parseTimestamp(revocation.revokedAt, "revoked at");
			if (!revocation.reason.trim())
				throw new Error("revocation reason is required");
			return revocation.version;
		}),
	);
	if (revokedVersions.has(manifest.version))
		throw new Error("update version is revoked");
	if (!manifest.releaseNotesUrl.startsWith("https://"))
		throw new Error("release notes URL must use HTTPS");
	if (manifest.artifacts.length === 0)
		throw new Error("update manifest has no artifacts");
	const artifactNames = new Set<string>();
	for (const artifact of manifest.artifacts) {
		if (!artifact.name || artifactNames.has(artifact.name))
			throw new Error("update artifact name is missing or duplicated");
		artifactNames.add(artifact.name);
		if (!artifact.url.startsWith("https://"))
			throw new Error("update artifact URL must use HTTPS");
		if (!/^[a-f0-9]{64}$/.test(artifact.sha256))
			throw new Error("update artifact digest is invalid");
		if (!Number.isSafeInteger(artifact.size) || artifact.size < 1)
			throw new Error("update artifact size is invalid");
		if (artifact.signatureUrl && !artifact.signatureUrl.startsWith("https://"))
			throw new Error("update artifact signature URL must use HTTPS");
	}
	return signed;
}

/** One release in the list of versions a person may install. */
export type UpdateVersionEntry = {
	version: string;
	sequence: number;
	publishedAt: string;
	/** One line about what the release changed. */
	summary: string;
	/** `<platform>-<architecture>` of every HitchQuill Code build it has. */
	platforms: string[];
};

/** The signed list of releases whose manifests are kept
 * (`index-<channel>.json`). It has no sequence number: it only says what exists.
 * Which of them may be installed is decided against the current channel
 * manifest (revocations, minimum supported version), fetched and verified fresh. */
export type SignedUpdateVersionIndex = {
	schemaVersion: 1;
	kind: "version-index";
	channel: UpdateChannel;
	generatedAt: string;
	expiresAt: string;
	versions: UpdateVersionEntry[];
	keyId: string;
	signature: string;
};

export function verifyUpdateVersionIndex(
	index: SignedUpdateVersionIndex,
	options: {
		trustedKeys: TrustedUpdateKey[];
		channel: UpdateChannel;
		now?: Date;
	},
): Omit<SignedUpdateVersionIndex, "signature"> {
	if (index.schemaVersion !== 1 || index.kind !== "version-index")
		throw new Error("unsupported version list");
	if (index.channel !== options.channel)
		throw new Error("update channel mismatch");
	const generatedAt = parseTimestamp(index.generatedAt, "generated at");
	const expiresAt = parseTimestamp(index.expiresAt, "expires at");
	if (expiresAt <= generatedAt)
		throw new Error("version list expiry is not after generation");
	if (expiresAt <= (options.now ?? new Date()).getTime())
		throw new Error("version list expired");
	const key = options.trustedKeys.find(
		(candidate) => candidate.id === index.keyId,
	);
	if (!key || key.revoked || !key.channels.includes(index.channel))
		throw new Error("update signing key is not trusted");
	const { signature, ...signed } = index;
	if (
		!verify(
			null,
			Buffer.from(canonicalJson(signed)),
			createPublicKey(key.publicKeyPem),
			Buffer.from(signature, "base64"),
		)
	)
		throw new Error("version list signature is invalid");
	const seen = new Set<string>();
	for (const entry of index.versions) {
		assertSemver(entry.version, "listed version");
		if (seen.has(entry.version))
			throw new Error("version list names a version twice");
		seen.add(entry.version);
		if (!Number.isSafeInteger(entry.sequence) || entry.sequence < 1)
			throw new Error("version list sequence is invalid");
		parseTimestamp(entry.publishedAt, "published at");
	}
	return signed;
}

/** The versions a person may choose, newest first. `manifest` is the current
 * channel manifest, already verified: it says what is revoked and what is too
 * old to run. Versions with no build for this machine are left out. */
export function installableVersions(
	index: Pick<SignedUpdateVersionIndex, "versions">,
	manifest: Pick<
		SignedUpdateManifest,
		"revocations" | "minimumSupportedVersion"
	>,
	machine: { platform: string; architecture: string },
): UpdateVersionEntry[] {
	const revoked = new Set(manifest.revocations.map((item) => item.version));
	const target = `${machine.platform}-${machine.architecture}`;
	return index.versions
		.filter(
			(entry) =>
				!revoked.has(entry.version) &&
				compareSemver(entry.version, manifest.minimumSupportedVersion) >= 0 &&
				entry.platforms.includes(target),
		)
		.sort((left, right) => compareSemver(right.version, left.version));
}

export function verifyUpdateArtifact(
	content: Uint8Array,
	expectedSha256: string,
	expectedSize?: number,
): void {
	if (expectedSize !== undefined && content.byteLength !== expectedSize)
		throw new Error("update artifact size mismatch");
	const actual = createHash("sha256").update(content).digest("hex");
	if (actual !== expectedSha256)
		throw new Error("update artifact digest mismatch");
}

export function isVersionEligible(
	manifest: SignedUpdateManifest,
	options: {
		currentVersion: string;
		installationId: string;
	},
): boolean {
	return (
		selectUpdateDecision(manifest, {
			...options,
			currentSequence: manifest.rollback?.fromSequence ?? 0,
		}).kind !== "none"
	);
}

export function selectUpdateDecision(
	manifest: SignedUpdateManifest,
	options: {
		currentVersion: string;
		currentSequence: number;
		installationId: string;
	},
): UpdateDecision {
	assertSemver(options.currentVersion, "current version");
	if (manifest.sequence <= options.currentSequence)
		return { kind: "none", reason: "seen" };
	const currentRevoked = manifest.revocations.some(
		(item) => item.version === options.currentVersion,
	);
	if (manifest.rollback) {
		if (
			manifest.rollback.fromSequence !== options.currentSequence ||
			manifest.rollback.targetVersion !== manifest.version
		)
			return { kind: "none", reason: "older" };
		return {
			kind: "rollback",
			version: manifest.version,
			reason: manifest.rollback.reason,
		};
	}
	if (
		compareSemver(options.currentVersion, manifest.minimumSupportedVersion) < 0
	)
		return {
			kind: currentRevoked ? "replace-revoked" : "upgrade",
			version: manifest.version,
		};
	if (compareSemver(manifest.version, options.currentVersion) <= 0)
		return {
			kind: "none",
			reason:
				compareSemver(manifest.version, options.currentVersion) === 0
					? "current"
					: "older",
		};
	if (currentRevoked)
		return { kind: "replace-revoked", version: manifest.version };
	const bucket =
		createHash("sha256")
			.update(`${manifest.channel}\0${options.installationId}`)
			.digest()
			.readUInt32BE(0) % 100;
	return bucket < manifest.rolloutPercentage
		? { kind: "upgrade", version: manifest.version }
		: { kind: "none", reason: "withheld" };
}

/** Whether version `a` is newer than `b`, by the same rules the update
 * decision uses: a pre-release (`2.0.0-beta.1`) is older than its release
 * (`2.0.0`). A string that is not a valid version is never newer, so a stray
 * value cannot make the app offer or hide an update. */
export function isNewerSemver(a: string, b: string): boolean {
	try {
		return compareSemver(a, b) > 0;
	} catch {
		return false;
	}
}

export function compareSemver(left: string, right: string): number {
	const a = parseSemver(left);
	const b = parseSemver(right);
	for (let index = 0; index < 3; index += 1) {
		const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0);
		if (difference !== 0) return Math.sign(difference);
	}
	if (a.prerelease.length === 0 && b.prerelease.length > 0) return 1;
	if (b.prerelease.length === 0 && a.prerelease.length > 0) return -1;
	for (
		let index = 0;
		index < Math.max(a.prerelease.length, b.prerelease.length);
		index += 1
	) {
		const leftPart = a.prerelease[index];
		const rightPart = b.prerelease[index];
		if (leftPart === undefined) return -1;
		if (rightPart === undefined) return 1;
		if (leftPart === rightPart) continue;
		const leftNumber = /^\d+$/.test(leftPart) ? Number(leftPart) : undefined;
		const rightNumber = /^\d+$/.test(rightPart) ? Number(rightPart) : undefined;
		if (leftNumber !== undefined && rightNumber !== undefined)
			return Math.sign(leftNumber - rightNumber);
		if (leftNumber !== undefined) return -1;
		if (rightNumber !== undefined) return 1;
		return leftPart.localeCompare(rightPart);
	}
	return 0;
}

function assertSemver(value: string, label: string): void {
	try {
		parseSemver(value);
	} catch {
		throw new Error(`${label} is not semantic versioning`);
	}
}

function parseTimestamp(value: string, label: string): number {
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) throw new Error(`${label} is invalid`);
	return parsed;
}

function parseSemver(value: string): {
	core: number[];
	prerelease: string[];
} {
	const match =
		/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
			value,
		);
	if (!match) throw new Error("invalid semantic version");
	return {
		core: [Number(match[1]), Number(match[2]), Number(match[3])],
		prerelease: match[4]?.split(".") ?? [],
	};
}

export function canonicalJson(value: unknown): string {
	if (Array.isArray(value))
		return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}
