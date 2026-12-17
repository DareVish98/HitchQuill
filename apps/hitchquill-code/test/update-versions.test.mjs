import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const require = createRequire(import.meta.url);
const read = (relative) => readFileSync(path.join(root, relative), "utf8");

// The verifier the app uses, built from source.
const output = await build({
	entryPoints: [path.join(root, "packages/core/src/update.ts")],
	bundle: true,
	platform: "node",
	format: "cjs",
	write: false,
});
const core = { exports: {} };
new Function("require", "module", "exports", output.outputFiles[0].text)(
	require,
	core,
	core.exports,
);
const {
	installableVersions,
	verifyUpdateManifest,
	verifyUpdateVersionIndex,
	selectUpdateDecision,
} = core.exports;

// What the release runner writes.
const { archiveRelease, refreshManifest, rollbackManifest, signDocument } =
	await import(path.join(root, "scripts/update-metadata.mjs"));

const keys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" });
const trustedKeys = [
	{
		id: "hitchquill-test",
		publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }),
		channels: ["stable"],
	},
];

function release(version, sequence, publishedAt) {
	return signDocument(
		{
			schemaVersion: 2,
			channel: "stable",
			version,
			sequence,
			publishedAt,
			expiresAt: new Date(
				Date.parse(publishedAt) + 14 * 86_400_000,
			).toISOString(),
			releaseNotesUrl: `https://gitlab.example.test/-/releases/v${version}`,
			minimumSupportedVersion: "1.0.0",
			rolloutPercentage: 100,
			revocations: [],
			artifacts: [
				{
					name: "hitchquill-code-macos-arm64.zip",
					component: "hitchquill-code",
					platform: "darwin",
					architecture: "arm64",
					url: `https://hitchquill.example.test/v1/updates/assets/${version}/hitchquill-code-macos-arm64.zip`,
					sha256: "a".repeat(64),
					size: 10,
				},
			],
			keyId: "hitchquill-test",
		},
		privateKey,
	);
}

function memoryRegistry() {
	const files = new Map();
	return {
		files,
		get: async (name) => files.get(name),
		put: async (name, document) =>
			files.set(name, JSON.parse(JSON.stringify(document))),
	};
}

test("what the release runner signs is what the app accepts", async () => {
	const registry = memoryRegistry();
	const now = new Date("2026-11-20T00:00:00.000Z");
	for (const [version, sequence, published] of [
		["1.1.0", 100, "2026-11-16T10:00:00.000Z"],
		["1.1.1", 110, "2026-11-17T10:00:00.000Z"],
		["1.1.2", 120, "2026-11-18T10:00:00.000Z"],
	])
		await archiveRelease({
			registry,
			manifest: release(version, sequence, published),
			summary: `release ${version}`,
			privateKey,
			keyId: "hitchquill-test",
			now,
		});

	const index = verifyUpdateVersionIndex(
		registry.files.get("index-stable.json"),
		{
			trustedKeys,
			channel: "stable",
			now,
		},
	);
	// The current channel manifest says 1.1.1 was revoked.
	const current = {
		...release("1.1.2", 120, "2026-11-18T10:00:00.000Z"),
		revocations: [
			{
				version: "1.1.1",
				reason: "bad",
				revokedAt: "2026-11-19T00:00:00.000Z",
			},
		],
	};
	assert.deepEqual(
		installableVersions(index, current, {
			platform: "darwin",
			architecture: "arm64",
		}).map((entry) => entry.version),
		["1.1.2", "1.1.0"],
	);

	// An install on 1.1.2 (sequence 120) may take 1.1.0 by name, though its
	// sequence is older; as an update it would be refused.
	const kept = registry.files.get("archive-1.1.0.json");
	const options = { trustedKeys, channel: "stable", currentSequence: 120, now };
	assert.throws(
		() => verifyUpdateManifest(kept, options),
		/older than trusted/,
	);
	assert.equal(
		verifyUpdateManifest(kept, { ...options, archived: true }).version,
		"1.1.0",
	);
	// The kept manifest is still valid years on, unlike a channel manifest.
	assert.doesNotThrow(() =>
		verifyUpdateManifest(kept, {
			...options,
			archived: true,
			now: new Date("2030-01-01T00:00:00.000Z"),
		}),
	);
	// And it is not offered as an update by the ordinary check.
	assert.equal(
		selectUpdateDecision(kept, {
			currentVersion: "1.1.2",
			currentSequence: 120,
			installationId: "x",
		}).kind,
		"none",
	);
});

test("a refreshed channel manifest is the same release, accepted by installs that have it", () => {
	const original = release("1.1.2", 120, "2026-11-18T10:00:00.000Z");
	const refreshed = refreshManifest(original, {
		now: new Date("2026-11-30T00:00:00.000Z"),
		privateKey,
		keyId: "hitchquill-test",
	});
	// The original expired on 2 December; the refresh is good until 14 December.
	const options = (currentSequence, now) => ({
		trustedKeys,
		channel: "stable",
		currentSequence,
		now: new Date(now),
	});
	assert.throws(
		() =>
			verifyUpdateManifest(original, options(120, "2026-12-05T00:00:00.000Z")),
		/expired/,
	);
	assert.doesNotThrow(() =>
		verifyUpdateManifest(refreshed, options(120, "2026-12-05T00:00:00.000Z")),
	);
	// Same sequence: an install that has it sees nothing new; one that is behind
	// still sees the update.
	assert.equal(
		selectUpdateDecision(refreshed, {
			currentVersion: "1.1.2",
			currentSequence: 120,
			installationId: "x",
		}).kind,
		"none",
	);
	assert.equal(
		selectUpdateDecision(refreshed, {
			currentVersion: "1.1.0",
			currentSequence: 100,
			installationId: "x",
		}).kind,
		"upgrade",
	);
});

test("an admin rollback moves installs at the current sequence, and the others carry on", () => {
	const archived = release("1.1.1", 110, "2026-11-17T10:00:00.000Z");
	const current = release("1.1.3", 140, "2026-11-19T10:00:00.000Z");
	const manifest = rollbackManifest({
		archived,
		current,
		reason: "restart loses windows",
		sequence: 150,
		now: new Date("2026-11-20T00:00:00.000Z"),
		privateKey,
		keyId: "hitchquill-test",
	});
	const now = new Date("2026-11-21T00:00:00.000Z");
	const decide = (currentVersion, currentSequence) => {
		verifyUpdateManifest(manifest, {
			trustedKeys,
			channel: "stable",
			currentSequence,
			now,
		});
		return selectUpdateDecision(manifest, {
			currentVersion,
			currentSequence,
			installationId: "x",
		});
	};
	assert.deepEqual(decide("1.1.3", 140), {
		kind: "rollback",
		version: "1.1.1",
		reason: "restart loses windows",
	});
	// Having taken it, every later check is quiet instead of failing.
	assert.equal(decide("1.1.1", 150).kind, "none");
	// An install that is behind neither takes it nor errors.
	assert.equal(decide("1.1.0", 100).kind, "none");
});

test("the card offers a version picker, and only that flow opens one", () => {
	const update = read("apps/hitchquill-code/extension/src/updateService.ts");
	const extension = read("apps/hitchquill-code/extension/src/extension.ts");
	const manifest = JSON.parse(
		read("apps/hitchquill-code/extension/package.json"),
	);
	assert.match(update, /command:hitchquill\.installOtherVersion/);
	assert.match(extension, /command\("hitchquill\.installOtherVersion"/);
	assert.ok(
		manifest.contributes.commands.some(
			(item) => item.command === "hitchquill.installOtherVersion",
		),
	);
	// The list is the signed one, filtered by the freshly verified channel manifest.
	assert.match(update, /verifyUpdateVersionIndex\(/);
	assert.match(update, /installableVersions\(index, current,/);
	// The chosen release's manifest is read as an archive, and must be the one chosen.
	assert.match(update, /archived: true/);
	assert.match(
		update,
		/kept\.version !== version \|\| kept\.sequence !== picked\.entry\.sequence/,
	);
	// Going back is asked about, in words; then it restarts without a second question.
	assert.match(update, /showModalWarning : showModalInformation/);
	assert.match(update, /`Install \$\{version\}`/);
	assert.match(update, /chosen !== undefined/);
	// An older release's sequence never lowers the anti-replay counter.
	assert.match(
		update,
		/Math\.max\(this\.state\.get<number>\(SEQUENCE_KEY, 0\), manifest\.sequence\)/,
	);
	// What was chosen over is not announced again; a manual check still finds it.
	assert.match(update, /HELD_KEY/);
	assert.match(
		update,
		/decision\.kind === "upgrade" &&\s*!manual &&\s*held &&\s*compareSemver\(manifest\.version, held\) <= 0/,
	);
	// The picker is not opened from anywhere else.
	assert.equal((update.match(/showQuickPick\(/g) ?? []).length, 1);
});

test("a release keeps its manifest and updates the list; a quiet fortnight cannot expire the feed", () => {
	const script = read("scripts/release-mac.sh");
	assert.match(script, /node scripts\/update-metadata\.mjs archive/);
	// Before the channel moves, so a failure does not leave a half-published release.
	assert.ok(
		script.indexOf("update-metadata.mjs archive") <
			script.indexOf("CHANNEL_BASE="),
	);
	assert.match(
		read("scripts/generate-release-metadata.mjs"),
		/14 \* 24 \* 60 \* 60 \* 1_000/,
	);
});
