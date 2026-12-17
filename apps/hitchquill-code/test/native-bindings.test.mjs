import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	nativeBindings,
	parseBinaryArchitecture,
} from "../../../scripts/code-oss-native-bindings.mjs";

const repo = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);

test("native package gate covers sqlite3 and spdlog", async () => {
	assert.deepEqual(nativeBindings, [
		{
			name: "@vscode/spdlog",
			binary: "build/Release/spdlog.node",
		},
		{
			name: "@vscode/sqlite3",
			binary: "build/Release/vscode-sqlite3.node",
		},
	]);
	const [build, gate] = await Promise.all([
		readFile(path.join(repo, "scripts/code-oss-build.sh"), "utf8"),
		readFile(path.join(repo, "scripts/code-oss-native-bindings.mjs"), "utf8"),
	]);
	assert.match(build, /code-oss-native-bindings\.mjs" prepare/);
	assert.match(build, /code-oss-native-bindings\.mjs" verify-app/);
	assert.match(build, /HITCHQUILL_CODE_EXTENSION_DIR/);
	assert.match(build, /export BUILD_SOURCEVERSION/);
	assert.match(build, /git -C "\$REPO_ROOT" rev-parse --verify HEAD/);
	assert.match(gate, /node_modules\.asar\.unpacked/);
	assert.match(gate, /NODE_PATH: moduleRoot/);
});

test("native architecture parser recognizes package targets", () => {
	const arm64MachO = Buffer.alloc(20);
	arm64MachO.writeUInt32BE(0xcffaedfe, 0);
	arm64MachO.writeUInt32LE(0x0100000c, 4);
	assert.equal(parseBinaryArchitecture(arm64MachO), "arm64");

	const x64Elf = Buffer.alloc(20);
	x64Elf.writeUInt32BE(0x7f454c46, 0);
	x64Elf[5] = 1;
	x64Elf.writeUInt16LE(0x3e, 18);
	assert.equal(parseBinaryArchitecture(x64Elf), "x64");

	const arm64Pe = Buffer.alloc(128);
	arm64Pe.writeUInt16LE(0x5a4d, 0);
	arm64Pe.writeUInt32LE(64, 0x3c);
	arm64Pe.write("PE\0\0", 64, "ascii");
	arm64Pe.writeUInt16LE(0xaa64, 68);
	assert.equal(parseBinaryArchitecture(arm64Pe), "arm64");
});

test("native architecture parser rejects malformed binaries", () => {
	assert.throws(
		() => parseBinaryArchitecture(Buffer.alloc(4)),
		/Native binary is truncated/,
	);
	assert.throws(
		() => parseBinaryArchitecture(Buffer.alloc(20)),
		/Unsupported native binary magic/,
	);
});
