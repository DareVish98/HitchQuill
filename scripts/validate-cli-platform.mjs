#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import {
	access,
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const expectedPlatform = process.argv[2] ?? process.platform;
if (process.platform !== expectedPlatform) {
	throw new Error(
		`expected ${expectedPlatform}, running on ${process.platform}/${process.arch}`,
	);
}
if (Number(process.versions.node.split(".")[0]) !== 22) {
	throw new Error(`Node 22 is required, running ${process.version}`);
}

const command = (name) => (process.platform === "win32" ? `${name}.cmd` : name);
const run = (executable, args, options = {}) => {
	const result = spawnSync(executable, args, {
		cwd: root,
		encoding: "utf8",
		env: process.env,
		maxBuffer: 64 * 1024 * 1024,
		...options,
	});
	if (result.status !== 0) {
		throw new Error(
			[
				`${executable} ${args.join(" ")} failed (${result.status})`,
				result.stdout,
				result.stderr,
			]
				.filter(Boolean)
				.join("\n"),
		);
	}
	return result.stdout.trim();
};

process.stdout.write(
	`validating Node ${process.version} on ${process.platform}/${process.arch}\n`,
);
run(command("corepack"), [
	"pnpm",
	"--filter",
	"@hitchquill/cli^...",
	"--filter",
	"@hitchquill/harness-opencode",
	"build",
]);
run(command("corepack"), [
	"pnpm",
	"--filter",
	"@hitchquill/core",
	"--filter",
	"@hitchquill/cli",
	"test",
]);
run(command("corepack"), ["pnpm", "--filter", "@hitchquill/cli", "build"]);

const coreRequire = createRequire(resolve(root, "packages/core/package.json"));
const ptyEntry = coreRequire.resolve("node-pty");
const ptyRoot = resolve(dirname(ptyEntry), "..");
const sourceBuildCandidates = [
	resolve(ptyRoot, "build/Release/pty.node"),
	resolve(ptyRoot, "build/Release/conpty.node"),
];
if (
	!(await Promise.all(sourceBuildCandidates.map((path) => exists(path)))).some(
		Boolean,
	)
) {
	throw new Error(
		`node-pty did not produce a source-built native binding under ${ptyRoot}`,
	);
}
coreRequire("node-pty");

run(command("corepack"), ["pnpm", "audit", "--audit-level", "high"]);
const outputRoot = resolve(
	process.env.HITCHQUILL_VALIDATION_OUTPUT ??
		`validation-artifacts/${process.platform}-${process.arch}`,
);
await mkdir(outputRoot, { recursive: true });
const licenses = run(command("corepack"), [
	"pnpm",
	"licenses",
	"list",
	"--prod",
	"--json",
]);
JSON.parse(licenses);
await writeFile(resolve(outputRoot, "licenses.json"), `${licenses}\n`);
run(process.execPath, [
	resolve(root, "scripts/generate-cli-sbom.mjs"),
	resolve(outputRoot, "hitchquill-cli.cdx.json"),
]);
const sbom = JSON.parse(
	await readFile(resolve(outputRoot, "hitchquill-cli.cdx.json"), "utf8"),
);
if (
	!sbom.components?.some(
		(component) => component.name === "node-pty" && component.version,
	)
) {
	throw new Error("CLI SBOM does not contain node-pty");
}

const temporary = await mkdtemp(join(tmpdir(), "hitchquill-cli-validation-"));
let daemonPid;
try {
	const packDirectory = resolve(temporary, "pack");
	const installDirectory = resolve(temporary, "install");
	const workspace = resolve(temporary, "workspace");
	await Promise.all([
		mkdir(packDirectory),
		mkdir(installDirectory),
		mkdir(workspace),
	]);
	const packed = run(command("corepack"), [
		"pnpm",
		"--filter",
		"@hitchquill/cli",
		"pack",
		"--pack-destination",
		packDirectory,
	]);
	const archive = resolve(
		packDirectory,
		basename(packed.split(/\r?\n/).at(-1)),
	);
	await access(archive, constants.R_OK);
	run(
		command("npm"),
		["install", "--no-package-lock", "--ignore-scripts=false", archive],
		{ cwd: installDirectory },
	);

	const manifest = JSON.parse(
		await readFile(
			resolve(installDirectory, "node_modules/@hitchquill/cli/package.json"),
			"utf8",
		),
	);
	if (
		Object.keys(manifest.dependencies ?? {}).some((name) =>
			name.startsWith("@hitchquill/"),
		)
	) {
		throw new Error("packed CLI retains unpublished workspace dependencies");
	}
	if (manifest.dependencies?.["node-pty"] !== "^1.1.0") {
		throw new Error("packed CLI does not declare its native PTY dependency");
	}
	const installedRequire = createRequire(
		resolve(installDirectory, "package.json"),
	);
	installedRequire("node-pty");

	const cli = resolve(
		installDirectory,
		"node_modules/@hitchquill/cli/dist/index.js",
	);
	if (process.platform !== "win32") await chmod(cli, 0o755);
	const version = JSON.parse(run(process.execPath, [cli, "version", "--json"]));
	if (
		version.schemaVersion !== "1.0" ||
		version.data?.records?.[0]?.data?.version !== "0.1.0"
	) {
		throw new Error("packed CLI JSON output is not the versioned v1 schema");
	}

	const stateHome = resolve(temporary, "state");
	const runtimeHome = resolve(temporary, "runtime");
	await Promise.all([
		mkdir(stateHome, { recursive: true }),
		mkdir(runtimeHome, { recursive: true }),
	]);
	const daemonEnv = {
		...process.env,
		HITCHQUILL_PROVIDER: "fake",
		HITCHQUILL_STATE_HOME: stateHome,
		...(process.platform === "linux" ? { XDG_RUNTIME_DIR: runtimeHome } : {}),
	};
	const doctorArgs = [cli, "doctor", "--json", "--workspace", workspace];
	JSON.parse(run(process.execPath, doctorArgs, { env: daemonEnv }));
	const registryDirectory = resolve(stateHome, ".hitchquill/daemon");
	const registryName = (await readdir(registryDirectory)).find((name) =>
		name.endsWith(".json"),
	);
	if (!registryName)
		throw new Error("detached daemon registry was not created");
	const registryPath = resolve(registryDirectory, registryName);
	let registry = JSON.parse(await readFile(registryPath, "utf8"));
	if (!registry.ready || !isAlive(registry.pid)) {
		throw new Error("detached daemon did not survive CLI exit");
	}
	daemonPid = registry.pid;
	if (process.platform === "win32") {
		if (!registry.endpoint.startsWith("\\\\.\\pipe\\hitchquill-")) {
			throw new Error(`unexpected Windows named pipe: ${registry.endpoint}`);
		}
	} else {
		const socket = await stat(registry.endpoint);
		if (!socket.isSocket() || (socket.mode & 0o077) !== 0) {
			throw new Error("detached Unix socket is not a private socket");
		}
	}
	JSON.parse(run(process.execPath, doctorArgs, { env: daemonEnv }));
	registry = JSON.parse(await readFile(registryPath, "utf8"));
	if (registry.pid !== daemonPid) {
		throw new Error("second CLI invocation did not reuse detached daemon");
	}
	process.kill(daemonPid, "SIGTERM");
	await waitFor(async () => {
		const stopped = JSON.parse(await readFile(registryPath, "utf8"));
		return stopped.pid !== daemonPid || stopped.ready === false;
	});
	JSON.parse(run(process.execPath, doctorArgs, { env: daemonEnv }));
	registry = JSON.parse(await readFile(registryPath, "utf8"));
	if (!registry.ready || registry.pid === daemonPid || !isAlive(registry.pid)) {
		throw new Error("detached daemon did not restart with a new PID");
	}
	daemonPid = registry.pid;

	await writeFile(
		resolve(outputRoot, "platform.json"),
		`${JSON.stringify(
			{
				node: process.version,
				platform: process.platform,
				architecture: process.arch,
				nativePty: true,
				detachedEndpoint:
					process.platform === "win32" ? "named-pipe" : "unix-socket",
				packedInstall: true,
			},
			null,
			2,
		)}\n`,
	);
} finally {
	if (daemonPid && isAlive(daemonPid)) {
		try {
			process.kill(daemonPid, "SIGTERM");
		} catch {
			// The daemon may have exited between the liveness check and signal.
		}
		// The daemon now runs an async shutdown (evicting harness adapters,
		// closing PTYs, etc.) on SIGTERM instead of dying instantly, so it can
		// still be writing under `temporary` for a moment after the signal --
		// wait for it to actually exit before removing the tree, or rm() below
		// can race a concurrent write and fail ENOTEMPTY.
		await waitFor(() => !isAlive(daemonPid)).catch(() => undefined);
	}
	await rm(temporary, { recursive: true, force: true });
}

function isAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function exists(path) {
	try {
		await access(path, constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(predicate) {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (await predicate()) return;
		await new Promise((resolveWait) => setTimeout(resolveWait, 25));
	}
	throw new Error("timed out waiting for detached daemon state change");
}
