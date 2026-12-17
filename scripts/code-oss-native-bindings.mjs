#!/usr/bin/env node
import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const nativeBindings = [
	{
		name: "@vscode/spdlog",
		binary: "build/Release/spdlog.node",
	},
	{
		name: "@vscode/sqlite3",
		binary: "build/Release/vscode-sqlite3.node",
	},
];

const cli = process.argv[1] === fileURLToPath(import.meta.url);
if (cli) {
	const [command, target, requestedArch = process.arch] = process.argv.slice(2);
	try {
		if (command === "prepare") {
			await prepareNativeBindings(
				path.resolve(required(target)),
				requestedArch,
			);
		} else if (command === "verify-app") {
			await verifyPackagedApp(path.resolve(required(target)), requestedArch);
		} else {
			throw new Error(
				"usage: code-oss-native-bindings.mjs <prepare|verify-app> <stage|app> [arch]",
			);
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

export async function prepareNativeBindings(stage, arch) {
	const npmrc = await readFile(path.join(stage, ".npmrc"), "utf8");
	for (const expected of [
		/^runtime="?electron"?$/m,
		/^target="?\d+\.\d+\.\d+"?$/m,
		/^build_from_source="?true"?$/m,
	]) {
		if (!expected.test(npmrc)) {
			throw new Error(`Code OSS .npmrc lacks required setting ${expected}`);
		}
	}

	await run(
		process.platform === "win32" ? "npm.cmd" : "npm",
		[
			"rebuild",
			"--build-from-source",
			"--foreground-scripts",
			...nativeBindings.map(({ name }) => name),
		],
		{
			cwd: stage,
			env: {
				...process.env,
				npm_config_arch: arch,
				VSCODE_ARCH: arch,
			},
		},
	);
	await verifyNativeFiles(path.join(stage, "node_modules"), arch);
	console.log(
		`Prepared Electron native bindings for ${process.platform}-${arch}.`,
	);
}

export async function verifyPackagedApp(app, arch) {
	const resources = packagedResourcesPath(app);
	const appRoot = path.join(resources, "app");
	await access(path.join(appRoot, "node_modules.asar"));
	await verifyNativeFiles(
		path.join(appRoot, "node_modules.asar.unpacked"),
		arch,
	);

	if (process.platform !== "darwin" || !app.endsWith(".app")) {
		console.log(
			`Package layout verified for ${process.platform}-${arch}; runtime require is currently implemented for macOS applications.`,
		);
		return;
	}

	const executable = path.join(
		app,
		"Contents",
		"MacOS",
		path.basename(app, ".app"),
	);
	const moduleRoot = path.join(appRoot, "node_modules.asar");
	const probe = `
if (process.arch !== ${JSON.stringify(arch)}) throw new Error("runtime architecture " + process.arch);
const spdlog = require("@vscode/spdlog");
const sqlite3 = require("@vscode/sqlite3");
if (typeof spdlog.createRotatingLogger !== "function") throw new Error("spdlog API unavailable");
if (typeof sqlite3.Database !== "function") throw new Error("sqlite3 API unavailable");
const db = new sqlite3.Database(":memory:", error => {
	if (error) throw error;
	db.close(closeError => {
		if (closeError) throw closeError;
		console.log(JSON.stringify({
			arch: process.arch,
			electron: process.versions.electron,
			modules: process.versions.modules,
			sqlite3: "ok",
			spdlog: "ok"
		}));
	});
});`;
	const output = await run(executable, ["-e", probe], {
		env: {
			...process.env,
			ELECTRON_RUN_AS_NODE: "1",
			NODE_PATH: moduleRoot,
		},
		capture: true,
	});
	console.log(`Packaged native runtime verified: ${output.trim()}`);
}

export async function verifyNativeFiles(nodeModules, arch) {
	for (const binding of nativeBindings) {
		const binary = path.join(nodeModules, binding.name, binding.binary);
		const contents = await readFile(binary);
		const actual = parseBinaryArchitecture(contents);
		if (actual !== arch) {
			throw new Error(
				`${binding.name} has architecture ${actual}, expected ${arch}: ${binary}`,
			);
		}
	}
}

export function parseBinaryArchitecture(contents) {
	if (contents.length < 20) {
		throw new Error("Native binary is truncated");
	}
	const magic = contents.readUInt32BE(0);
	if (magic === 0xcffaedfe || magic === 0xcefaedfe) {
		return machoArchitecture(contents.readUInt32LE(4));
	}
	if (magic === 0xfeedfacf || magic === 0xfeedface) {
		return machoArchitecture(contents.readUInt32BE(4));
	}
	if (magic === 0x7f454c46) {
		const littleEndian = contents[5] === 1;
		const machine = littleEndian
			? contents.readUInt16LE(18)
			: contents.readUInt16BE(18);
		return (
			{
				3: "ia32",
				40: "arm",
				62: "x64",
				183: "arm64",
			}[machine] ?? `elf-${machine}`
		);
	}
	if (contents.readUInt16LE(0) === 0x5a4d) {
		const peOffset = contents.readUInt32LE(0x3c);
		if (contents.toString("ascii", peOffset, peOffset + 4) !== "PE\0\0") {
			throw new Error("Invalid PE native binary");
		}
		const machine = contents.readUInt16LE(peOffset + 4);
		return (
			{
				332: "ia32",
				34404: "x64",
				43620: "arm64",
			}[machine] ?? `pe-${machine}`
		);
	}
	throw new Error(`Unsupported native binary magic 0x${magic.toString(16)}`);
}

function machoArchitecture(cpuType) {
	return (
		{
			7: "ia32",
			16777223: "x64",
			12: "arm",
			16777228: "arm64",
		}[cpuType] ?? `macho-${cpuType}`
	);
}

function packagedResourcesPath(app) {
	return process.platform === "darwin"
		? path.join(app, "Contents", "Resources")
		: path.join(app, "resources");
}

function required(value) {
	if (!value) throw new Error("A stage or application path is required");
	return value;
}

function run(command, args, options = {}) {
	return new Promise((resolve, reject) => {
		const capture = options.capture === true;
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			stderr += chunk;
		});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) {
				resolve(stdout);
			} else {
				reject(
					new Error(
						`${command} failed (${signal ?? code})${stderr ? `\n${stderr}` : ""}`,
					),
				);
			}
		});
	});
}
