import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";
import { canonicalJson } from "../scripts/generate-release-metadata.mjs";
import {
	archiveManifest,
	archiveRelease,
	backfillReleases,
	buildVersionIndex,
	githubRegistryFor,
	refreshChannels,
	rollbackManifest,
	signDocument,
	versionEntry,
} from "../scripts/update-metadata.mjs";

const keys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" });
const keyId = "hitchquill-test";
const DAY = 24 * 60 * 60 * 1_000;

const signedBy = (document) => {
	const { signature, ...rest } = document;
	return verify(
		null,
		Buffer.from(canonicalJson(rest)),
		keys.publicKey,
		Buffer.from(signature, "base64"),
	);
};

function release(version, sequence, publishedAt, extra = {}) {
	return signDocument(
		{
			schemaVersion: 2,
			channel: "stable",
			version,
			sequence,
			publishedAt,
			expiresAt: new Date(Date.parse(publishedAt) + 14 * DAY).toISOString(),
			releaseNotesUrl: `https://gitlab.example.test/-/releases/v${version}`,
			minimumSupportedVersion: "0.0.0",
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
			keyId,
			...extra,
		},
		privateKey,
	);
}

/** The package registry, in memory: what `get` finds is what `put` wrote. */
function memoryRegistry(initial = {}) {
	const files = new Map(Object.entries(initial));
	return {
		files,
		get: async (name) => files.get(name),
		put: async (name, document) => {
			files.set(name, JSON.parse(canonicalJson(document)));
		},
	};
}

test("a release is kept for good, signed, and listed once", async () => {
	const registry = memoryRegistry();
	const manifest = release("1.1.0", 100, "2026-11-16T10:00:00.000Z");
	const now = new Date("2026-11-16T11:00:00.000Z");
	await archiveRelease({
		registry,
		manifest,
		summary: "  Messages sent while a run works  ",
		privateKey,
		keyId,
		now,
	});
	const archived = registry.files.get("archive-1.1.0.json");
	assert.equal(signedBy(archived), true);
	assert.equal(archived.version, "1.1.0");
	assert.equal(archived.sequence, 100);
	// The same release, valid for years instead of weeks.
	assert.equal(archived.expiresAt, "2031-11-16T10:00:00.000Z");
	assert.equal(archived.artifacts[0].sha256, manifest.artifacts[0].sha256);

	const index = registry.files.get("index-stable.json");
	assert.equal(signedBy(index), true);
	assert.deepEqual(index.versions, [
		{
			version: "1.1.0",
			sequence: 100,
			publishedAt: "2026-11-16T10:00:00.000Z",
			summary: "Messages sent while a run works",
			platforms: ["darwin-arm64"],
		},
	]);

	// A later release is added; running the first again changes nothing.
	await archiveRelease({
		registry,
		manifest: release("1.1.1", 110, "2026-11-17T10:00:00.000Z"),
		summary: "A key failure no longer stops a window",
		privateKey,
		keyId,
		now,
	});
	await archiveRelease({
		registry,
		manifest,
		summary: "something else",
		privateKey,
		keyId,
		now,
	});
	const after = registry.files.get("index-stable.json");
	assert.deepEqual(
		after.versions.map((entry) => [entry.version, entry.summary]),
		[
			["1.1.1", "A key failure no longer stops a window"],
			["1.1.0", "Messages sent while a run works"],
		],
	);
});

test("a rollback manifest is not a release to keep", () => {
	assert.throws(
		() =>
			archiveManifest(
				release("1.1.0", 100, "2026-11-16T10:00:00.000Z", {
					rollback: { fromSequence: 90, targetVersion: "1.1.0", reason: "x" },
				}),
				{ privateKey, keyId },
			),
		/rollback/,
	);
});

test("refresh signs what is about to expire again, with the same sequence and content", async () => {
	const now = new Date("2026-11-30T00:00:00.000Z");
	const soon = release("1.1.2", 120, "2026-11-20T00:00:00.000Z"); // 4 days left
	const fresh = {
		...release("1.2.0-beta.1", 130, "2026-11-29T00:00:00.000Z", {
			channel: "beta",
		}),
	};
	const registry = memoryRegistry({
		"stable.json": soon,
		"beta.json": fresh,
	});
	const logs = [];
	const refreshed = await refreshChannels({
		registry,
		privateKey,
		keyId,
		now,
		log: (line) => logs.push(line),
	});
	assert.deepEqual(refreshed, ["stable.json"]);
	const next = registry.files.get("stable.json");
	assert.equal(signedBy(next), true);
	assert.equal(next.sequence, 120);
	assert.equal(next.version, "1.1.2");
	assert.equal(next.publishedAt, soon.publishedAt);
	assert.equal(
		next.expiresAt,
		new Date(now.getTime() + 14 * DAY).toISOString(),
	);
	assert.deepEqual(next.artifacts, soon.artifacts);
	// The one with time left is not touched, and neither is a channel that has none.
	assert.deepEqual(
		registry.files.get("beta.json"),
		JSON.parse(canonicalJson(fresh)),
	);
	assert.equal(registry.files.has("nightly.json"), false);
});

test("refresh keeps the list's versions and extends its life", async () => {
	const now = new Date("2026-12-01T00:00:00.000Z");
	const index = buildVersionIndex({
		channel: "stable",
		entries: [
			versionEntry(release("1.1.0", 100, "2026-11-16T10:00:00.000Z"), "a"),
		],
		keyId,
		privateKey,
		now: new Date("2026-11-16T10:00:00.000Z"),
	});
	const registry = memoryRegistry({ "index-stable.json": index });
	await refreshChannels({ registry, privateKey, keyId, now, log: () => {} });
	const next = registry.files.get("index-stable.json");
	assert.equal(signedBy(next), true);
	assert.deepEqual(next.versions, index.versions);
	assert.equal(
		next.expiresAt,
		new Date(now.getTime() + 14 * DAY).toISOString(),
	);
});

test("a rollback points installs at the current sequence back to the kept release", () => {
	const archived = release("1.1.1", 110, "2026-11-17T10:00:00.000Z");
	const current = release("1.1.3", 140, "2026-11-19T10:00:00.000Z", {
		minimumSupportedVersion: "1.0.0",
		revocations: [
			{
				version: "0.9.0",
				reason: "old",
				revokedAt: "2026-11-01T00:00:00.000Z",
			},
		],
	});
	const now = new Date("2026-11-20T00:00:00.000Z");
	const next = rollbackManifest({
		archived,
		current,
		reason: " the new restart loses windows ",
		sequence: 150,
		revoke: ["1.1.3", "0.9.0"],
		now,
		privateKey,
		keyId,
	});
	assert.equal(signedBy(next), true);
	assert.equal(next.version, "1.1.1");
	assert.equal(next.sequence, 150);
	assert.deepEqual(next.rollback, {
		fromSequence: 140,
		targetVersion: "1.1.1",
		reason: "the new restart loses windows",
	});
	assert.equal(next.minimumSupportedVersion, "1.0.0");
	assert.deepEqual(
		next.revocations.map((item) => item.version),
		["0.9.0", "1.1.3"],
	);
	assert.deepEqual(next.artifacts, archived.artifacts);
	const base = { archived, current, now, privateKey, keyId };
	assert.throws(
		() => rollbackManifest({ ...base, reason: "x", sequence: 140 }),
		/newer than the channel/,
	);
	assert.throws(
		() => rollbackManifest({ ...base, reason: " ", sequence: 150 }),
		/reason/,
	);
	assert.throws(
		() =>
			rollbackManifest({
				...base,
				reason: "x",
				sequence: 150,
				revoke: ["1.1.1"],
			}),
		/revoked/,
	);
});

test("earlier releases are archived from what the registry recorded, and only once", async () => {
	const registry = memoryRegistry({
		"archive-1.1.2.json": release("1.1.2", 120, "2026-11-18T10:00:00.000Z"),
	});
	const source = [
		{
			version: "1.1.2",
			publishedAt: "2026-11-18T10:00:00.000Z",
			sequence: 120,
			summary: "kept",
			files: [],
		},
		{
			version: "1.0.18",
			publishedAt: "2026-11-15T10:00:00.000Z",
			sequence: 90,
			summary: "Version card opens on click",
			files: [
				{
					name: "hitchquill-code-macos-arm64.zip",
					size: 1234,
					sha256: "b".repeat(64),
				},
				{ name: "SHA256SUMS", size: 10, sha256: "c".repeat(64) },
			],
		},
		{ version: "1.0.1", publishedAt: "2026-10-01T10:00:00.000Z", files: [] },
	];
	const logs = [];
	const index = await backfillReleases({
		registry,
		source,
		channel: "stable",
		publicBaseUrl: "https://hitchquill.example.test",
		notesBaseUrl: "https://gitlab.example.test/-/releases",
		minimumSupportedVersion: "0.0.0",
		privateKey,
		keyId,
		now: new Date("2026-11-20T00:00:00.000Z"),
		log: (line) => logs.push(line),
	});
	const old = registry.files.get("archive-1.0.18.json");
	assert.equal(signedBy(old), true);
	assert.equal(old.artifacts.length, 1);
	assert.equal(old.artifacts[0].sha256, "b".repeat(64));
	assert.equal(old.artifacts[0].size, 1234);
	assert.equal(
		old.artifacts[0].url,
		"https://hitchquill.example.test/v1/updates/assets/1.0.18/hitchquill-code-macos-arm64.zip",
	);
	assert.deepEqual(
		index.versions.map((entry) => entry.version),
		["1.1.2", "1.0.18"],
	);
	assert.ok(logs.some((line) => /1\.1\.2: already archived/.test(line)));
	assert.ok(logs.some((line) => /1\.0\.1: no Mac build/.test(line)));
	assert.equal(registry.files.has("archive-1.0.1.json"), false);
});

test("the GitHub registry keeps the files as assets of the channels release", async () => {
	// A fake GitHub: releases by tag, assets by id, uploads to their own host.
	const assets = new Map();
	let release;
	let nextId = 1;
	const calls = [];
	const fetchImpl = async (url, init = {}) => {
		const method = init.method ?? "GET";
		calls.push(`${method} ${url}`);
		assert.equal(init.headers.authorization, "Bearer t0ken");
		const json = (body, status = 200) =>
			new Response(JSON.stringify(body), { status });
		if (url.endsWith("/releases/tags/channels"))
			return release
				? json({ ...release, assets: [...assets.values()].map((a) => a.meta) })
				: json({}, 404);
		if (url.endsWith("/repos/me/hitchquill/releases") && method === "POST") {
			assert.equal(JSON.parse(init.body).tag_name, "channels");
			release = { id: 7 };
			return json(release, 201);
		}
		if (
			url.startsWith(
				"https://uploads.github.com/repos/me/hitchquill/releases/7/assets?name=",
			)
		) {
			const name = decodeURIComponent(url.split("name=")[1]);
			const id = nextId++;
			const meta = {
				id,
				name,
				url: `https://api.github.com/repos/me/hitchquill/releases/assets/${id}`,
			};
			assets.set(id, { meta, body: init.body });
			return json(meta, 201);
		}
		const asset = /releases\/assets\/(\d+)$/.exec(url);
		if (asset) {
			const id = Number(asset[1]);
			if (method === "DELETE") {
				assets.delete(id);
				return new Response(null, { status: 204 });
			}
			assert.equal(init.headers.accept, "application/octet-stream");
			return new Response(assets.get(id).body, { status: 200 });
		}
		throw new Error(`unexpected ${method} ${url}`);
	};
	const registry = githubRegistryFor({
		repo: "me/hitchquill",
		token: "t0ken",
		fetchImpl,
	});
	assert.equal(await registry.get("stable.json"), undefined);
	await registry.put("stable.json", { version: "1.0.0" });
	await registry.put("stable.json", { version: "1.0.1" });
	assert.deepEqual(await registry.get("stable.json"), { version: "1.0.1" });
	assert.equal(assets.size, 1, "the old file was replaced, not kept beside");
	assert.ok(calls.some((call) => call.startsWith("DELETE ")));
	// A fresh registry finds the release and the file that are already there.
	const again = githubRegistryFor({
		repo: "me/hitchquill",
		token: "t0ken",
		fetchImpl,
	});
	assert.deepEqual(await again.get("stable.json"), { version: "1.0.1" });
});

test("the HitchQuill app keeps its own list and archive, and is signed again too", async () => {
	const registry = memoryRegistry();
	const app = release("2.0.0", 300, "2026-12-21T10:00:00.000Z", {
		artifacts: [
			{
				name: "hitchquill-app-macos-arm64.zip",
				component: "hitchquill-app",
				platform: "darwin",
				architecture: "arm64",
				url: "https://hitchquill.example.test/v1/updates/assets/2.0.0/hitchquill-app-macos-arm64.zip",
				sha256: "b".repeat(64),
				size: 12,
			},
		],
	});
	const now = new Date("2026-12-21T11:00:00.000Z");
	await archiveRelease({
		registry,
		manifest: app,
		summary: "The HitchQuill app",
		privateKey,
		keyId,
		now,
		product: "app",
	});
	assert.deepEqual([...registry.files.keys()].sort(), [
		"app-archive-2.0.0.json",
		"app-index-stable.json",
	]);
	const index = registry.files.get("app-index-stable.json");
	assert.deepEqual(index.versions[0].platforms, ["darwin-arm64"]);
	// The app's channel manifest expires like HitchQuill Code's: the scheduled
	// refresh signs it again.
	registry.files.set("app-stable.json", app);
	const refreshed = await refreshChannels({
		registry,
		privateKey,
		keyId,
		now: new Date("2027-01-01T00:00:00.000Z"),
		log: () => {},
	});
	assert.ok(refreshed.includes("app-stable.json"));
	assert.ok(refreshed.includes("app-index-stable.json"));
});
