#!/usr/bin/env node
import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export function canonicalJson(value) {
	if (Array.isArray(value))
		return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

export async function generateReleaseMetadata(options) {
	assertSemver(options.version);
	if (!["stable", "beta", "nightly"].includes(options.channel))
		throw new Error("channel must be stable, beta, or nightly");
	if (!Number.isSafeInteger(options.sequence) || options.sequence < 1)
		throw new Error("sequence must be a positive integer");
	if (
		!Number.isInteger(options.rolloutPercentage) ||
		options.rolloutPercentage < 0 ||
		options.rolloutPercentage > 100
	)
		throw new Error("rollout must be an integer from 0 through 100");
	const baseUrl = requireHttps(options.baseUrl);
	const publishedAt = new Date(options.publishedAt).toISOString();
	const expiresAt = new Date(options.expiresAt).toISOString();
	if (Date.parse(expiresAt) <= Date.parse(publishedAt))
		throw new Error("release metadata expiry must follow publication");
	for (const revocation of options.revocations ?? []) {
		assertSemver(revocation.version);
		if (!revocation.reason?.trim())
			throw new Error("revocation reason is required");
		if (!Number.isFinite(Date.parse(revocation.revokedAt)))
			throw new Error("revocation timestamp is invalid");
	}
	if (options.rollback) {
		if (
			!Number.isSafeInteger(options.rollback.fromSequence) ||
			options.rollback.fromSequence < 1 ||
			options.rollback.targetVersion !== options.version ||
			!options.rollback.reason?.trim()
		)
			throw new Error(
				"rollback must bind a prior sequence to this version with a reason",
			);
	}
	const names = (await readdir(options.artifactDirectory))
		.filter((name) => !name.endsWith(".sig") && name !== "SHA256SUMS")
		.sort();
	if (names.length === 0) throw new Error("artifact directory is empty");
	const artifacts = [];
	const checksums = [];
	for (const name of names) {
		const file = path.join(options.artifactDirectory, name);
		if (!(await stat(file)).isFile()) continue;
		const content = await readFile(file);
		const sha256 = createHash("sha256").update(content).digest("hex");
		const signatureName = `${name}.sig`;
		const hasSignature =
			names.includes(signatureName) ||
			(await stat(path.join(options.artifactDirectory, signatureName)).then(
				() => true,
				() => false,
			));
		const target = classifyArtifact(name);
		artifacts.push({
			name,
			...target,
			url: `${baseUrl}/${encodeURIComponent(name)}`,
			sha256,
			size: content.byteLength,
			...(hasSignature
				? { signatureUrl: `${baseUrl}/${encodeURIComponent(signatureName)}` }
				: {}),
		});
		checksums.push(`${sha256}  ${name}`);
	}
	const unsigned = {
		schemaVersion: 2,
		channel: options.channel,
		version: options.version,
		sequence: options.sequence,
		publishedAt,
		expiresAt,
		releaseNotesUrl: requireHttps(options.releaseNotesUrl),
		minimumSupportedVersion: options.minimumSupportedVersion,
		...(options.minimumControlPlaneVersion
			? { minimumControlPlaneVersion: options.minimumControlPlaneVersion }
			: {}),
		rolloutPercentage: options.rolloutPercentage,
		artifacts,
		revocations: options.revocations ?? [],
		...(options.rollback ? { rollback: options.rollback } : {}),
		keyId: options.keyId,
	};
	assertSemver(unsigned.minimumSupportedVersion);
	if (!options.privateKey)
		throw new Error("an Ed25519 private key is required");
	const signature = sign(
		null,
		Buffer.from(canonicalJson(unsigned)),
		createPrivateKey(options.privateKey),
	).toString("base64");
	const manifest = { ...unsigned, signature };
	const riderArtifacts = artifacts.filter(
		(artifact) => artifact.component === "rider-plugin",
	);
	const pluginRepository = renderJetBrainsRepository({
		version: options.version,
		channel: options.channel,
		sinceBuild: options.riderSinceBuild,
		untilBuild: options.riderUntilBuild,
		releaseNotesUrl: unsigned.releaseNotesUrl,
		artifacts: riderArtifacts,
	});
	await mkdir(options.outputDirectory, { recursive: true });
	await Promise.all([
		writeFile(
			path.join(options.outputDirectory, `${options.channel}.json`),
			`${canonicalJson(manifest)}\n`,
		),
		writeFile(
			path.join(
				options.outputDirectory,
				`updatePlugins-${options.channel}.xml`,
			),
			pluginRepository,
		),
		writeFile(
			path.join(options.outputDirectory, "SHA256SUMS"),
			`${checksums.join("\n")}\n`,
		),
	]);
	return { manifest, pluginRepository };
}

export function renderJetBrainsRepository(options) {
	const plugins = options.artifacts.map(
		(
			artifact,
		) => `  <plugin id="dev.hitchquill" url="${xml(artifact.url)}" version="${xml(options.version)}">
    <name>HitchQuill</name>
    <description>HitchQuill ${xml(options.channel)} channel. SHA-256: ${artifact.sha256}</description>
    <vendor>HitchQuill Contributors</vendor>
    <idea-version since-build="${xml(options.sinceBuild)}"${options.untilBuild ? ` until-build="${xml(options.untilBuild)}"` : ""}/>
    <change-notes><![CDATA[Release notes: ${options.releaseNotesUrl}]]></change-notes>
  </plugin>`,
	);
	return `<plugins>\n${plugins.join("\n")}\n</plugins>\n`;
}

function classifyArtifact(name) {
	const lower = name.toLowerCase();
	const component =
		/(?:sbom|provenance|release\.json|checksums|license|notice)/.test(lower)
			? "metadata"
			: lower.startsWith("hitchquill-app")
				? "hitchquill-app"
				: lower.includes("rider")
					? "rider-plugin"
					: lower.includes("helm")
						? "helm"
						: lower.includes("sdk")
							? "sdk"
							: lower.includes("cli")
								? "cli"
								: lower.includes("container")
									? "container"
									: "hitchquill-code";
	const platform =
		lower.includes("macos") || lower.includes("darwin")
			? "darwin"
			: lower.includes("windows") || lower.includes("win32")
				? "win32"
				: lower.includes("linux")
					? "linux"
					: "any";
	const architecture = lower.includes("arm64")
		? "arm64"
		: lower.includes("x64") || lower.includes("amd64")
			? "x64"
			: "any";
	return { component, platform, architecture };
}

function requireHttps(value) {
	const parsed = new URL(value);
	if (parsed.protocol !== "https:") throw new Error(`${value} must use HTTPS`);
	return value.replace(/\/+$/, "");
}

function assertSemver(value) {
	if (
		!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
			value,
		)
	)
		throw new Error(`${value} is not semantic versioning`);
}

function xml(value) {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function argument(name, fallback) {
	const index = process.argv.indexOf(`--${name}`);
	return index === -1 ? fallback : process.argv[index + 1];
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(new URL(import.meta.url).pathname)
) {
	const privateKey = process.env.HITCHQUILL_UPDATE_PRIVATE_KEY_B64
		? Buffer.from(process.env.HITCHQUILL_UPDATE_PRIVATE_KEY_B64, "base64")
		: process.env.HITCHQUILL_UPDATE_PRIVATE_KEY_FILE
			? await readFile(process.env.HITCHQUILL_UPDATE_PRIVATE_KEY_FILE)
			: undefined;
	const publishedAt = argument(
		"published-at",
		process.env.CI_COMMIT_TIMESTAMP ?? new Date().toISOString(),
	);
	const expiresAt = argument(
		"expires-at",
		new Date(
			new Date(publishedAt).getTime() + 14 * 24 * 60 * 60 * 1_000,
		).toISOString(),
	);
	const revocations = JSON.parse(argument("revocations", "[]"));
	const rollback = argument("rollback")
		? JSON.parse(argument("rollback"))
		: undefined;
	await generateReleaseMetadata({
		version: argument("version"),
		channel: argument("channel"),
		sequence: Number(argument("sequence")),
		baseUrl: argument("base-url"),
		releaseNotesUrl: argument("release-notes-url"),
		minimumSupportedVersion: argument("minimum-supported-version"),
		minimumControlPlaneVersion: argument("minimum-control-plane-version"),
		rolloutPercentage: Number(argument("rollout", "100")),
		keyId: argument("key-id"),
		artifactDirectory: path.resolve(argument("artifacts", "release/artifacts")),
		outputDirectory: path.resolve(argument("output", "release/metadata")),
		publishedAt,
		expiresAt,
		riderSinceBuild: argument("rider-since-build", "253"),
		riderUntilBuild: argument("rider-until-build"),
		revocations,
		rollback,
		privateKey,
	});
}
