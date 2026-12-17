import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";

export type VerificationKind = "build" | "test" | "lint" | "typecheck";

export type VerificationCheck = {
	id: string;
	kind: VerificationKind;
	label: string;
	command: string;
	args: string[];
	cwd: string;
	reason: string;
	affectedFiles: string[];
	confidence: "high" | "medium";
};

export type VerificationPlan = {
	workspaceRoot: string;
	base: string;
	changedFiles: string[];
	checks: VerificationCheck[];
	evidence: string[];
	confidence: "high" | "medium";
};

type PackageMetadata = {
	name: string;
	root: string;
	scripts: Record<string, string>;
	dependencies: string[];
};

export class AffectedVerificationPlanner {
	constructor(private readonly workspaceRoot: string) {}

	async plan(base = "HEAD"): Promise<VerificationPlan> {
		const root = resolve(this.workspaceRoot);
		const changedFiles = [
			...new Set([
				...parseNul(
					await capture("git", ["diff", "--name-only", "-z", base, "--"], root),
				),
				...parseNul(
					await capture(
						"git",
						["ls-files", "--others", "--exclude-standard", "-z"],
						root,
					),
				),
			]),
		].sort();
		const packages = await discoverPackages(root);
		const directlyAffected = packages.filter((item) =>
			changedFiles.some(
				(path) =>
					path === relative(root, item.root) ||
					path.startsWith(`${relative(root, item.root)}/`),
			),
		);
		const affectedNames = new Set(directlyAffected.map((item) => item.name));
		let expanded = true;
		while (expanded) {
			expanded = false;
			for (const item of packages) {
				if (
					!affectedNames.has(item.name) &&
					item.dependencies.some((dependency) => affectedNames.has(dependency))
				) {
					affectedNames.add(item.name);
					expanded = true;
				}
			}
		}
		const checks: VerificationCheck[] = [];
		for (const item of packages
			.filter((candidate) => affectedNames.has(candidate.name))
			.sort((a, b) => a.name.localeCompare(b.name))) {
			const affectedFiles = changedFiles.filter((path) =>
				path.startsWith(`${relative(root, item.root)}/`),
			);
			const direct = directlyAffected.includes(item);
			for (const kind of ["typecheck", "test", "lint", "build"] as const) {
				if (!item.scripts[kind]) continue;
				if (
					kind === "build" &&
					item.scripts.typecheck &&
					!affectedFiles.some((path) =>
						/(?:package|tsconfig|vite|build)\./.test(basename(path)),
					)
				) {
					continue;
				}
				checks.push({
					id: `${item.name}:${kind}`,
					kind,
					label: `${item.name} ${kind}`,
					command: "corepack",
					args: ["pnpm", "--filter", item.name, kind],
					cwd: root,
					reason: direct
						? `${affectedFiles.length} changed file(s) are inside ${relative(root, item.root) || "."}`
						: `depends on an affected workspace package`,
					affectedFiles,
					confidence: direct ? "high" : "medium",
				});
			}
		}
		const rootPackage = await readPackage(resolve(root, "package.json"));
		if (
			rootPackage?.scripts?.lint &&
			changedFiles.some(
				(path) =>
					!packages.some((item) =>
						path.startsWith(`${relative(root, item.root)}/`),
					),
			)
		) {
			checks.push({
				id: "workspace:lint",
				kind: "lint",
				label: "workspace lint",
				command: "corepack",
				args: ["pnpm", "lint"],
				cwd: root,
				reason:
					"changed files include workspace-level configuration or scripts",
				affectedFiles: changedFiles,
				confidence: "medium",
			});
		}
		const unique = [
			...new Map(checks.map((check) => [check.id, check])).values(),
		];
		return {
			workspaceRoot: root,
			base,
			changedFiles,
			checks: unique,
			evidence: [
				`git diff ${base}: ${changedFiles.length} changed file(s)`,
				`workspace manifests: ${packages.length} package(s)`,
				`dependency closure: ${affectedNames.size} affected package(s)`,
			],
			confidence:
				changedFiles.length === 0 ||
				unique.every((item) => item.confidence === "high")
					? "high"
					: "medium",
		};
	}
}

async function discoverPackages(root: string): Promise<PackageMetadata[]> {
	const output = await capture(
		"git",
		["ls-files", "-z", "*/package.json", "*/*/package.json"],
		root,
	);
	const packages: PackageMetadata[] = [];
	for (const path of parseNul(output).sort()) {
		if (path.includes("/node_modules/") || path.startsWith("vendor/")) continue;
		const value = await readPackage(resolve(root, path));
		if (!value?.name) continue;
		packages.push({
			name: value.name,
			root: dirname(resolve(root, path)),
			scripts: value.scripts ?? {},
			dependencies: Object.keys({
				...value.dependencies,
				...value.devDependencies,
			}),
		});
	}
	return packages;
}

async function readPackage(path: string): Promise<
	| {
			name?: string;
			scripts?: Record<string, string>;
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
	  }
	| undefined
> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

function parseNul(value: string): string[] {
	return value
		.split("\0")
		.filter(Boolean)
		.map((path) => path.split(sep).join("/"));
}

function capture(
	command: string,
	args: string[],
	cwd: string,
): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			shell: false,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
		child.once("error", reject);
		child.once("close", (code) =>
			code === 0
				? resolvePromise(stdout)
				: reject(new Error(`${command} exited with ${code}: ${stderr.trim()}`)),
		);
	});
}
