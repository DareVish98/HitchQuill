#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, "release");
await mkdir(output, { recursive: true });

const artifacts = process.argv
	.slice(2)
	.map((value) => path.resolve(root, value));
const subjects = [];
for (const artifact of artifacts) {
	const content = await readFile(artifact);
	subjects.push({
		name: path.relative(root, artifact),
		digest: { sha256: createHash("sha256").update(content).digest("hex") },
	});
}
let commit = process.env.CI_COMMIT_SHA;
if (!commit) {
	try {
		commit = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		const lock = await readFile(path.join(root, "pnpm-lock.yaml"));
		commit = `uncommitted-${createHash("sha256").update(lock).digest("hex")}`;
	}
}
const dirty =
	execFileSync("git", ["status", "--porcelain"], {
		cwd: root,
		encoding: "utf8",
	}).trim().length > 0;
const adHoc = dirty && !process.env.CI;
const provenance = {
	_type: "https://in-toto.io/Statement/v1",
	subject: subjects,
	predicateType: "https://slsa.dev/provenance/v1",
	predicate: {
		buildDefinition: {
			buildType: "https://hitchquill.dev/build/v1",
			externalParameters: {
				platform: process.platform,
				architecture: process.arch,
				buildMode: adHoc ? "local-adhoc-uncommitted" : "release",
			},
			internalParameters: { dirty, adHoc },
			resolvedDependencies: [
				{
					uri: `git+${process.env.CI_REPOSITORY_URL ?? "local"}@${commit}`,
					digest: { gitCommit: commit },
				},
			],
		},
		runDetails: {
			builder: { id: process.env.CI_JOB_URL ?? "local-hitchquill-builder" },
			metadata: {
				invocationId: process.env.CI_PIPELINE_ID ?? crypto.randomUUID(),
				startedOn: new Date().toISOString(),
				finishedOn: new Date().toISOString(),
			},
		},
	},
};
await writeFile(
	path.join(output, "provenance.json"),
	`${JSON.stringify(provenance, null, "\t")}\n`,
);

const packageFiles = [
	"package.json",
	"packages/protocol/package.json",
	"packages/core/package.json",
	"packages/client/package.json",
	"packages/sdk-typescript/package.json",
	"apps/agent-daemon/package.json",
	"apps/hitchquill-cli/package.json",
	"apps/control-plane/package.json",
	"apps/admin-web/package.json",
	"apps/hitchquill-code/extension/package.json",
	"vendor/code-oss/package.json",
];
function collectDependencyReferences(value) {
	const dependencies = {
		...value.dependencies,
		...value.devDependencies,
	};
	for (const [name, override] of Object.entries(value.overrides ?? {})) {
		if (typeof override === "string") {
			dependencies[name.replace(/@[^@/]+$/, "")] = override;
			continue;
		}
		for (const [child, version] of Object.entries(override)) {
			if (typeof version === "string") dependencies[child] = version;
		}
	}
	return dependencies;
}
const packages = await Promise.all(
	packageFiles.map(async (name) => {
		const value = JSON.parse(await readFile(path.join(root, name), "utf8"));
		return {
			SPDXID: `SPDXRef-Package-${String(value.name).replace(/[^a-zA-Z0-9.-]/g, "-")}`,
			name: value.name,
			versionInfo: value.version,
			downloadLocation: "NOASSERTION",
			filesAnalyzed: false,
			licenseConcluded: value.license ?? "NOASSERTION",
			externalRefs: Object.entries(collectDependencyReferences(value)).map(
				([dependency, version]) => ({
					referenceCategory: "PACKAGE-MANAGER",
					referenceType: "purl",
					referenceLocator: `pkg:npm/${encodeURIComponent(dependency)}@${encodeURIComponent(String(version))}`,
				}),
			),
		};
	}),
);
packages.push({
	SPDXID: "SPDXRef-Package-hitchquill-sdk-python",
	name: "hitchquill-sdk",
	versionInfo: "0.1.0",
	downloadLocation: "NOASSERTION",
	filesAnalyzed: false,
	licenseConcluded: "Apache-2.0",
	externalRefs: [],
});
await writeFile(
	path.join(output, "sbom.spdx.json"),
	`${JSON.stringify(
		{
			spdxVersion: "SPDX-2.3",
			dataLicense: "CC0-1.0",
			SPDXID: "SPDXRef-DOCUMENT",
			name: "HitchQuill release",
			documentNamespace: `https://hitchquill.dev/sbom/${commit}`,
			creationInfo: {
				created: new Date().toISOString(),
				creators: ["Tool: HitchQuill provenance generator"],
			},
			packages,
		},
		null,
		"\t",
	)}\n`,
);
process.stdout.write(
	`Generated provenance and SPDX SBOM for ${subjects.length} artifact(s).\n`,
);
