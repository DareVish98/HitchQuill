#!/usr/bin/env node
// Keeps the signed update metadata that is not a release itself:
//
//   archive   at a release: keep a long-lived signed manifest for that version
//             (archive-<version>.json) and add it to the signed list of versions
//             (index-<channel>.json), so a person can later install it by name.
//   refresh   (scheduled) re-sign a channel manifest, and the list, that is
//             about to expire, with the same content and sequence. Without this
//             every update check fails seven days after the last release.
//   rollback  (manual) move a channel back to an earlier version for everyone at
//             the current sequence: a signed `rollback` manifest.
//   backfill  (manual) archive releases made before this existed, from what the
//             package registry recorded about their files.
//
// Everything is signed with the release key (HITCHQUILL_UPDATE_PRIVATE_KEY_B64), which
// exists only where releases are built, and written next to the channel
// manifests: the GitLab package registry, or on GitHub the `channels` release.
import { createPrivateKey, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { canonicalJson } from "./generate-release-metadata.mjs";

const DAY = 24 * 60 * 60 * 1_000;
/** A channel manifest and the list are valid this long from the day they are
 * signed. Before, a manifest lasted seven days and nothing signed it again, so
 * seven days without a release made every update check fail. */
export const CURRENT_TTL_DAYS = 14;
/** The "refresh update metadata" job runs in every pipeline on main and signs
 * again whatever has less than this left, so only ten days with no merge and no
 * release at all could let one expire (and the job can be played by hand). */
export const REFRESH_WITHIN_DAYS = 10;
/** An archived release manifest is read only when someone picks that version,
 * and a revoked version is refused from the channel manifest, not by expiry. */
export const ARCHIVE_YEARS = 5;
export const CHANNELS = ["stable", "beta", "nightly"];
/** What each product's files are called next to the others: HitchQuill Code's
 * have no prefix (as before there was a second), the HitchQuill app's start
 * with `app-`, and each lists the builds of its own component. */
export const PRODUCTS = {
	code: { prefix: "", component: "hitchquill-code" },
	app: { prefix: "app-", component: "hitchquill-app" },
};

export function productOf(name = "code") {
	const product = PRODUCTS[name];
	if (!product)
		throw new Error(`--product must be ${Object.keys(PRODUCTS).join(" or ")}`);
	return product;
}

export function signDocument(unsigned, privateKey) {
	const signature = sign(
		null,
		Buffer.from(canonicalJson(unsigned)),
		createPrivateKey(privateKey),
	).toString("base64");
	return { ...unsigned, signature };
}

function withoutSignature(document) {
	const { signature: _signature, ...rest } = document;
	return rest;
}

const isoPlus = (now, ms) => new Date(now.getTime() + ms).toISOString();

/** The long-lived copy of a release's channel manifest. Same content and
 * sequence; only the expiry is later. */
export function archiveManifest(manifest, { privateKey, keyId }) {
	if (manifest.rollback)
		throw new Error("a rollback manifest is not a release to keep");
	const published = new Date(manifest.publishedAt);
	const expires = new Date(published);
	expires.setUTCFullYear(expires.getUTCFullYear() + ARCHIVE_YEARS);
	return signDocument(
		{
			...withoutSignature(manifest),
			expiresAt: expires.toISOString(),
			keyId: keyId ?? manifest.keyId,
		},
		privateKey,
	);
}

export function versionEntry(
	manifest,
	summary,
	component = PRODUCTS.code.component,
) {
	return {
		version: manifest.version,
		sequence: manifest.sequence,
		publishedAt: manifest.publishedAt,
		summary: (summary ?? "").replace(/\s+/g, " ").trim().slice(0, 140),
		platforms: manifest.artifacts
			.filter((artifact) => artifact.component === component)
			.map((artifact) => `${artifact.platform}-${artifact.architecture}`)
			.sort(),
	};
}

/** The list with `entries` added (a version already listed keeps its entry:
 * a release does not change after it is out), newest publication first. */
export function buildVersionIndex({
	channel,
	existing,
	entries,
	keyId,
	privateKey,
	now = new Date(),
}) {
	const byVersion = new Map(
		(existing?.versions ?? []).map((entry) => [entry.version, entry]),
	);
	for (const entry of entries)
		if (!byVersion.has(entry.version)) byVersion.set(entry.version, entry);
	return signDocument(
		{
			schemaVersion: 1,
			kind: "version-index",
			channel,
			generatedAt: now.toISOString(),
			expiresAt: isoPlus(now, CURRENT_TTL_DAYS * DAY),
			versions: [...byVersion.values()].sort(
				(left, right) =>
					Date.parse(right.publishedAt) - Date.parse(left.publishedAt),
			),
			keyId,
		},
		privateKey,
	);
}

/** The same manifest, valid for another week. The sequence stays: a new one
 * would be numbered by when the refresh pipeline started, not when it ran, and a
 * release started before it but finished after would then be older than the
 * refresh and refused by every client that had seen it. An unchanged sequence is
 * accepted by clients that have it already. */
export function refreshManifest(manifest, { now, privateKey, keyId }) {
	return signDocument(
		{
			...withoutSignature(manifest),
			expiresAt: isoPlus(now, CURRENT_TTL_DAYS * DAY),
			keyId: keyId ?? manifest.keyId,
		},
		privateKey,
	);
}

export function needsRefresh(document, now) {
	return (
		Date.parse(document.expiresAt) - now.getTime() < REFRESH_WITHIN_DAYS * DAY
	);
}

/** A channel manifest that moves everyone at `current.sequence` back to the
 * archived release. Anyone else ignores it. */
export function rollbackManifest({
	archived,
	current,
	reason,
	sequence,
	revoke = [],
	now,
	privateKey,
	keyId,
}) {
	if (!reason?.trim()) throw new Error("a rollback needs a reason");
	if (!Number.isSafeInteger(sequence) || sequence <= current.sequence)
		throw new Error(
			`the rollback's sequence (${sequence}) must be newer than the channel's (${current.sequence})`,
		);
	if (archived.channel !== current.channel)
		throw new Error("the release is from another channel");
	const revocations = [
		...current.revocations,
		...revoke
			.filter(
				(version) => !current.revocations.some((r) => r.version === version),
			)
			.map((version) => ({
				version,
				reason: reason.trim(),
				revokedAt: now.toISOString(),
			})),
	];
	if (revocations.some((item) => item.version === archived.version))
		throw new Error(`${archived.version} is revoked; it cannot be the target`);
	return signDocument(
		{
			...withoutSignature(archived),
			sequence,
			publishedAt: now.toISOString(),
			expiresAt: isoPlus(now, CURRENT_TTL_DAYS * DAY),
			minimumSupportedVersion: current.minimumSupportedVersion,
			rolloutPercentage: 100,
			revocations,
			rollback: {
				fromSequence: current.sequence,
				targetVersion: archived.version,
				reason: reason.trim(),
			},
			keyId: keyId ?? current.keyId,
		},
		privateKey,
	);
}

/** Reads and writes the metadata files in the package registry. */
export function registryFor({ apiUrl, projectId, headers, fetchImpl = fetch }) {
	const base = `${apiUrl}/projects/${projectId}/packages/generic/hitchquill/channels`;
	return {
		async get(name) {
			const response = await fetchImpl(`${base}/${name}`, { headers });
			if (response.status === 404) return undefined;
			if (!response.ok)
				throw new Error(`reading ${name} failed: HTTP ${response.status}`);
			return response.json();
		},
		async put(name, document) {
			const response = await fetchImpl(`${base}/${name}`, {
				method: "PUT",
				headers: { ...headers, "content-type": "application/json" },
				body: `${canonicalJson(document)}\n`,
			});
			if (!response.ok)
				throw new Error(`writing ${name} failed: HTTP ${response.status}`);
		},
	};
}

/** The same files kept as assets of one GitHub release (tag `channels`), for a
 * project released from GitHub instead of GitLab. The app and the server read
 * them at https://github.com/<repo>/releases/download/channels/<name>. */
export function githubRegistryFor({
	repo,
	token,
	tag = "channels",
	apiUrl = "https://api.github.com",
	uploadUrl = "https://uploads.github.com",
	fetchImpl = fetch,
}) {
	const headers = {
		authorization: `Bearer ${token}`,
		accept: "application/vnd.github+json",
		"x-github-api-version": "2022-11-28",
	};
	let release;
	async function channelRelease() {
		if (release) return release;
		const found = await fetchImpl(
			`${apiUrl}/repos/${repo}/releases/tags/${tag}`,
			{
				headers,
			},
		);
		if (found.ok) {
			release = await found.json();
			return release;
		}
		if (found.status !== 404)
			throw new Error(
				`reading the ${tag} release failed: HTTP ${found.status}`,
			);
		const created = await fetchImpl(`${apiUrl}/repos/${repo}/releases`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({
				tag_name: tag,
				name: "Update channels",
				body: "Signed update metadata. Not a release to install.",
				prerelease: true,
			}),
		});
		if (!created.ok)
			throw new Error(
				`creating the ${tag} release failed: HTTP ${created.status}`,
			);
		release = await created.json();
		release.assets = [];
		return release;
	}
	const assetNamed = (current, name) =>
		(current.assets ?? []).find((asset) => asset.name === name);
	return {
		async get(name) {
			const asset = assetNamed(await channelRelease(), name);
			if (!asset) return undefined;
			const response = await fetchImpl(asset.url, {
				headers: { ...headers, accept: "application/octet-stream" },
			});
			if (!response.ok)
				throw new Error(`reading ${name} failed: HTTP ${response.status}`);
			return response.json();
		},
		async put(name, document) {
			const current = await channelRelease();
			const existing = assetNamed(current, name);
			if (existing) {
				const removed = await fetchImpl(existing.url, {
					method: "DELETE",
					headers,
				});
				if (!removed.ok && removed.status !== 404)
					throw new Error(`replacing ${name} failed: HTTP ${removed.status}`);
				current.assets = current.assets.filter((asset) => asset !== existing);
			}
			const response = await fetchImpl(
				`${uploadUrl}/repos/${repo}/releases/${current.id}/assets?name=${encodeURIComponent(name)}`,
				{
					method: "POST",
					headers: { ...headers, "content-type": "application/json" },
					body: `${canonicalJson(document)}\n`,
				},
			);
			if (!response.ok)
				throw new Error(`writing ${name} failed: HTTP ${response.status}`);
			current.assets.push(await response.json());
		},
	};
}

export async function archiveRelease({
	registry,
	manifest,
	summary,
	privateKey,
	keyId,
	now = new Date(),
	product = "code",
}) {
	const { prefix, component } = productOf(product);
	const archived = archiveManifest(manifest, { privateKey, keyId });
	const name = `${prefix}archive-${manifest.version}.json`;
	// A release does not change once it is out: keep what is there.
	if (!(await registry.get(name))) await registry.put(name, archived);
	const indexName = `${prefix}index-${manifest.channel}.json`;
	const index = buildVersionIndex({
		channel: manifest.channel,
		existing: await registry.get(indexName),
		entries: [versionEntry(manifest, summary, component)],
		keyId: keyId ?? manifest.keyId,
		privateKey,
		now,
	});
	await registry.put(indexName, index);
	return { archived, index };
}

export async function refreshChannels({
	registry,
	privateKey,
	keyId,
	now = new Date(),
	force = false,
	log = console.log,
}) {
	const refreshed = [];
	const names = Object.values(PRODUCTS).flatMap(({ prefix }) =>
		CHANNELS.flatMap((channel) => [
			`${prefix}${channel}.json`,
			`${prefix}index-${channel}.json`,
		]),
	);
	for (const name of names) {
		const document = await registry.get(name);
		if (!document) continue;
		if (!force && !needsRefresh(document, now)) {
			log(`${name}: valid until ${document.expiresAt}; left alone`);
			continue;
		}
		const next = /^(app-)?index-/.test(name)
			? signDocument(
					{
						...withoutSignature(document),
						generatedAt: now.toISOString(),
						expiresAt: isoPlus(now, CURRENT_TTL_DAYS * DAY),
						keyId: keyId ?? document.keyId,
					},
					privateKey,
				)
			: refreshManifest(document, { now, privateKey, keyId });
		await registry.put(name, next);
		refreshed.push(name);
		log(`${name}: signed again, valid until ${next.expiresAt}`);
	}
	return refreshed;
}

/** Archives releases made before archives existed, from what GitLab recorded
 * about each release's files (their size and sha256 at upload). `source` lists
 * releases: [{ version, publishedAt, sequence, summary, files:[{name,size,sha256}] }]. */
export async function backfillReleases({
	registry,
	source,
	channel,
	publicBaseUrl,
	notesBaseUrl,
	minimumSupportedVersion,
	privateKey,
	keyId,
	now = new Date(),
	log = console.log,
}) {
	const entries = [];
	for (const release of source) {
		const name = `archive-${release.version}.json`;
		const existing = await registry.get(name);
		if (existing) {
			entries.push(versionEntry(existing, release.summary));
			log(`${release.version}: already archived`);
			continue;
		}
		const artifacts = release.files
			.map((file) => {
				const match = /^hitchquill-code-macos-(arm64|x64)\.zip$/.exec(
					file.name,
				);
				return match
					? {
							name: file.name,
							component: "hitchquill-code",
							platform: "darwin",
							architecture: match[1],
							url: `${publicBaseUrl}/v1/updates/assets/${release.version}/${encodeURIComponent(file.name)}`,
							sha256: file.sha256,
							size: file.size,
						}
					: undefined;
			})
			.filter(Boolean);
		if (artifacts.length === 0) {
			log(`${release.version}: no Mac build among its files; skipped`);
			continue;
		}
		const manifest = {
			schemaVersion: 2,
			channel,
			version: release.version,
			sequence: release.sequence ?? 1,
			publishedAt: release.publishedAt,
			expiresAt: release.publishedAt,
			releaseNotesUrl: `${notesBaseUrl}/v${release.version}`,
			minimumSupportedVersion,
			rolloutPercentage: 100,
			artifacts,
			revocations: [],
			keyId,
		};
		const archived = archiveManifest(manifest, { privateKey, keyId });
		await registry.put(name, archived);
		entries.push(versionEntry(archived, release.summary));
		log(`${release.version}: archived`);
	}
	const index = buildVersionIndex({
		channel,
		existing: await registry.get(`index-${channel}.json`),
		entries,
		keyId,
		privateKey,
		now,
	});
	await registry.put(`index-${channel}.json`, index);
	return index;
}

// ---- command line -------------------------------------------------------

function argument(name, fallback) {
	const index = process.argv.indexOf(`--${name}`);
	return index === -1 ? fallback : process.argv[index + 1];
}

function required(name) {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

function ciRegistry() {
	// GitHub Actions: the files go on the repository's `channels` release.
	if (process.env.GITHUB_ACTIONS === "true")
		return githubRegistryFor({
			repo: required("GITHUB_REPOSITORY"),
			token: required("GITHUB_TOKEN"),
		});
	return registryFor({
		apiUrl: required("CI_API_V4_URL"),
		projectId: required("CI_PROJECT_ID"),
		headers: { "JOB-TOKEN": required("CI_JOB_TOKEN") },
	});
}

function ciPrivateKey() {
	return Buffer.from(required("HITCHQUILL_UPDATE_PRIVATE_KEY_B64"), "base64");
}

/** Releases as the package registry knows them (for `backfill`). The files'
 * sizes and hashes are GitLab's record of what was uploaded. */
async function releasesFromGitLab({ apiUrl, projectId, headers }) {
	const get = async (suffix) => {
		const response = await fetch(`${apiUrl}/projects/${projectId}/${suffix}`, {
			headers,
		});
		if (!response.ok) throw new Error(`${suffix}: HTTP ${response.status}`);
		return response.json();
	};
	const packages = await get(
		"packages?package_type=generic&package_name=hitchquill&per_page=100&order_by=created_at&sort=desc",
	);
	const releases = [];
	for (const item of packages) {
		if (!/^\d+\.\d+\.\d+$/.test(item.version)) continue;
		const files = await get(`packages/${item.id}/package_files?per_page=100`);
		const detail = await get(`packages/${item.id}`);
		const tag = await get(`repository/tags/v${item.version}`).catch(
			() => undefined,
		);
		let summary = tag?.commit?.title ?? "";
		// A tag on a merge commit says "Merge branch …"; the change is its second parent's.
		if (/^Merge /.test(summary) && tag?.commit?.parent_ids?.[1]) {
			const parent = await get(
				`repository/commits/${tag.commit.parent_ids[1]}`,
			).catch(() => undefined);
			summary = parent?.title ?? summary;
		}
		releases.push({
			version: item.version,
			publishedAt: item.created_at,
			sequence: detail.pipelines?.[0]?.iid,
			summary,
			files: files.map((file) => ({
				name: file.file_name,
				size: file.size,
				sha256: file.file_sha256,
			})),
		});
	}
	return releases;
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(new URL(import.meta.url).pathname)
) {
	const [command] = process.argv.slice(2);
	const keyId = required("HITCHQUILL_UPDATE_KEY_ID");
	if (command === "archive") {
		const channel = argument("channel");
		const manifest = JSON.parse(
			await readFile(
				argument("manifest", `release/metadata/${channel}.json`),
				"utf8",
			),
		);
		const { archived } = await archiveRelease({
			registry: ciRegistry(),
			manifest,
			summary: argument("summary", ""),
			privateKey: ciPrivateKey(),
			keyId,
			product: argument("product", "code"),
		});
		await writeFile(
			"release/metadata/archive.json",
			`${canonicalJson(archived)}\n`,
		);
		console.log(`Kept ${manifest.version} so it can be installed by name.`);
	} else if (command === "refresh") {
		await refreshChannels({
			registry: ciRegistry(),
			privateKey: ciPrivateKey(),
			keyId,
			force: process.argv.includes("--force"),
		});
	} else if (command === "rollback") {
		const registry = ciRegistry();
		const channel = argument("channel", "stable");
		const target = argument("to");
		if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(target ?? ""))
			throw new Error("--to must be a version, like 1.1.2");
		const { prefix } = productOf(argument("product", "code"));
		const current = await registry.get(`${prefix}${channel}.json`);
		const archived = await registry.get(`${prefix}archive-${target}.json`);
		if (!current) throw new Error(`the ${channel} channel has no manifest`);
		if (!archived)
			throw new Error(
				`${target} has no archived manifest; run the backfill job first`,
			);
		const next = rollbackManifest({
			archived,
			current,
			reason: argument("reason"),
			// GitLab numbers pipelines; GitHub releases use the time in seconds,
			// which is always ahead of the release they replace.
			sequence: Number(
				process.env.CI_PIPELINE_IID ?? Math.floor(Date.now() / 1_000),
			),
			revoke: (argument("revoke", "") ?? "").split(",").filter(Boolean),
			now: new Date(),
			privateKey: ciPrivateKey(),
			keyId,
		});
		await registry.put(`${prefix}${channel}.json`, next);
		console.log(
			`${channel} now points at ${target}: installs at sequence ${current.sequence} (${current.version}) are offered it.`,
		);
	} else if (command === "backfill") {
		const channel = argument("channel", "stable");
		const publicBaseUrl = (
			process.env.HITCHQUILL_UPDATE_PUBLIC_BASE_URL ??
			"https://hitchquill.example.com"
		).replace(/\/+$/, "");
		const apiUrl = required("CI_API_V4_URL");
		const projectId = required("CI_PROJECT_ID");
		const headers = process.env.HITCHQUILL_UPDATE_GITLAB_TOKEN
			? { "PRIVATE-TOKEN": process.env.HITCHQUILL_UPDATE_GITLAB_TOKEN }
			: { "JOB-TOKEN": required("CI_JOB_TOKEN") };
		await backfillReleases({
			registry: ciRegistry(),
			source: await releasesFromGitLab({ apiUrl, projectId, headers }),
			channel,
			publicBaseUrl,
			notesBaseUrl: `${process.env.CI_PROJECT_URL ?? "https://gitlab.example.com"}/-/releases`,
			minimumSupportedVersion: argument("minimum-supported-version", "0.0.0"),
			privateKey: ciPrivateKey(),
			keyId,
		});
	} else {
		console.error(
			"usage: update-metadata.mjs archive|refresh|rollback|backfill",
		);
		process.exit(2);
	}
}
