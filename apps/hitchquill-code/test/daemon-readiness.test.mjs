import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/daemonReadiness.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const readinessModule = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);
const { classifyStartupFailure, daemonStartupPhases, RestartFailureLimiter } =
	readinessModule;

test("declares every ordered daemon startup phase", () => {
	assert.deepEqual(daemonStartupPhases, [
		"spawning",
		"credential-bootstrap",
		"storage-open",
		"protocol-initialized",
		"provider-checked",
		"ready",
	]);
});

test("classifies every encrypted-history startup failure with recovery actions", () => {
	for (const code of [
		"SESSION_STORE_KEY_MISSING",
		"SESSION_STORE_KEY_INVALID",
		"SESSION_STORE_KEY_MISMATCH",
	]) {
		const failure = classifyStartupFailure(new Error(`${code}: unsafe detail`));
		assert.equal(failure.errorCode, code);
		assert.equal(
			failure.diagnosticsReference,
			"hitchquill://diagnostics/session-store",
		);
		assert.deepEqual(failure.recoveryActions, [
			"retry-credential-access",
			"import-recovery-key",
			"archive-unreadable-store",
			"create-new-store",
			"open-diagnostics",
		]);
		assert.doesNotMatch(failure.message, /unsafe detail/);
	}
});

test("credential failures expose a safe retry and diagnostics path", () => {
	for (const reason of ["locked", "cancelled", "timeout", "unavailable"]) {
		const failure = classifyStartupFailure({ reason });
		assert.equal(failure.errorCode, `CREDENTIAL_${reason.toUpperCase()}`);
		assert.deepEqual(failure.recoveryActions, [
			"retry-credential-access",
			"open-diagnostics",
		]);
	}
});

test("identical daemon failures back off and stop after a bounded count", () => {
	const limiter = new RestartFailureLimiter(3, 10);
	assert.deepEqual(limiter.record(new Error("exit code 1 pid 123")), {
		retry: true,
		attempt: 1,
		delayMs: 10,
	});
	assert.deepEqual(limiter.record(new Error("exit code 2 pid 999")), {
		retry: true,
		attempt: 2,
		delayMs: 20,
	});
	assert.deepEqual(limiter.record(new Error("exit code 3 pid 456")), {
		retry: false,
		attempt: 3,
		delayMs: 40,
	});
	limiter.reset();
	assert.equal(limiter.record(new Error("exit code 1 pid 123")).attempt, 1);
});

test("readiness is gated until initialize and provider check complete", async () => {
	const source = await readFile(
		path.join(root, "apps/hitchquill-code/extension/src/rpc.ts"),
		"utf8",
	);
	const start = source.indexOf("private async initializeAndCheck()");
	const block = source.slice(
		start,
		source.indexOf("private async checkProvider()"),
	);
	const initialize = block.indexOf("await this.client.initialize({");
	const protocolReady = block.indexOf("this.transport.protocolInitialized();");
	const providerCheck = block.indexOf("await this.checkProvider();");
	assert.ok(initialize >= 0 && protocolReady > initialize);
	assert.ok(providerCheck > protocolReady);
	assert.doesNotMatch(
		source.slice(
			source.indexOf("private async startInternal"),
			source.indexOf("async send"),
		),
		/emitStatus\("connected"/,
	);
});

test("slow shared startup never launches a competing private daemon", async () => {
	const source = await readFile(
		path.join(root, "apps/hitchquill-code/extension/src/rpc.ts"),
		"utf8",
	);
	const hybridStart = source.slice(
		source.indexOf("private async startInternal(): Promise<void>"),
		source.indexOf("private closed(error?: Error): void"),
	);
	assert.match(hybridStart, /withTimeout\(this\.socket\.start\(\), 90_000\)/);
	assert.doesNotMatch(hybridStart, /this\.fallback\.start\(\)/);
	assert.match(hybridStart, /private fallback was not started/);
});

test("shared daemon launch is serialized across transport instances", async () => {
	const source = await readFile(
		path.join(root, "apps/hitchquill-code/extension/src/rpc.ts"),
		"utf8",
	);
	const start = source.indexOf("private async launchShared(");
	const launch = source.slice(
		start,
		source.indexOf("async send(message: unknown)", start),
	);
	assert.match(launch, /\.launch\.lock/);
	assert.ok(
		launch.indexOf("await mkdir(stateRoot") <
			launch.indexOf('open(launchLockPath, "wx", 0o600)'),
		"fresh profiles must create the daemon directory before acquiring its lock",
	);
	assert.match(launch, /open\(launchLockPath, "wx", 0o600\)/);
	assert.match(launch, /isDaemonAlive\(owner\)/);
	assert.match(launch, /unlink\(launchLockPath\)/);
	assert.match(launch, /current\?\.ready &&\s*current\.pid === child\.pid/);
	assert.ok(
		launch.indexOf("current?.ready &&") <
			launch.indexOf("await launchLock.close()"),
		"the launch lock must be held until readiness",
	);
});

test("fatal encrypted-history startup is reported instead of an EPIPE loop", async () => {
	const [rpc, client, extension] = await Promise.all([
		readFile(
			path.join(root, "apps/hitchquill-code/extension/src/rpc.ts"),
			"utf8",
		),
		readFile(path.join(root, "packages/client/src/index.ts"), "utf8"),
		readFile(
			path.join(root, "apps/hitchquill-code/extension/src/extension.ts"),
			"utf8",
		),
	]);
	assert.match(rpc, /sharedStartupFailure\(logPath, logStart\)/);
	assert.match(rpc, /startupFailureCode: failure\.message/);
	assert.match(rpc, /if \(current\?\.startupFailureCode\)/);
	assert.match(client, /startupFailureCode: undefined/);
	assert.match(extension, /if \(!daemon\.running\) return;/);
});

test("a ready daemon with a missing socket is replaced instead of trusted", async () => {
	const [rpc, client] = await Promise.all([
		readFile(
			path.join(root, "apps/hitchquill-code/extension/src/rpc.ts"),
			"utf8",
		),
		readFile(path.join(root, "packages/client/src/index.ts"), "utf8"),
	]);
	assert.match(rpc, /sharedEndpointAvailable\(current\.endpoint\)/);
	assert.match(
		rpc,
		/previous\.ready\s*\?\s*recentlyStarted\s*\?\s*400\s*:\s*1/,
	);
	assert.match(client, /const socketMissing =/);
	assert.match(client, /\|\|\s*socketMissing\s*\)/);
	assert.match(client, /this\.started = undefined;/);
});

test("launcher does not unlink a live or incompatible daemon socket", async () => {
	const source = await readFile(
		path.join(root, "apps/hitchquill-code/extension/src/rpc.ts"),
		"utf8",
	);
	const start = source.indexOf("private async launchShared(");
	const launch = source.slice(
		start,
		source.indexOf("async send(message: unknown)", start),
	);
	assert.match(launch, /!isDaemonRegistryCompatible\(previous\)/);
	assert.ok(
		launch.indexOf("await sharedEndpointListening(endpoint)") <
			launch.indexOf("await unlink(endpoint)"),
		"the live-socket probe must run before unlinking the endpoint",
	);
});

test("overlapping configuration changes coalesce daemon restarts", async () => {
	const [source, extension] = await Promise.all([
		readFile(
			path.join(root, "apps/hitchquill-code/extension/src/rpc.ts"),
			"utf8",
		),
		readFile(
			path.join(root, "apps/hitchquill-code/extension/src/extension.ts"),
			"utf8",
		),
	]);
	const restart = source.slice(
		source.indexOf("async restart(): Promise<void>"),
		source.indexOf("private async initializeAndCheck()"),
	);
	assert.match(restart, /if \(this\.restarting\) return this\.restarting/);
	assert.match(restart, /this\.restarting = this\.restartOnce\(\)\.finally/);
	assert.match(restart, /this\.restarting = undefined/);
	// Overlapping changes are gathered into one restart that waits for idle.
	const gate = await readFile(
		path.join(root, "apps/hitchquill-code/extension/src/configRestart.ts"),
		"utf8",
	);
	assert.match(gate, /this\.cancelTimer\(\);/);
	assert.match(extension, /configurationRestart\.request\(change\.restart\)/);
});

test("first-run defaults snapshot explicit settings before writing", async () => {
	const source = await readFile(
		path.join(root, "apps/hitchquill-code/extension/src/defaultConfig.ts"),
		"utf8",
	);
	const snapshot = source.indexOf(
		"const missing = Object.entries(defaults).filter",
	);
	const writes = source.indexOf("for (const [key, value] of missing)");
	assert.ok(snapshot > 0, "default ownership must be snapshotted");
	assert.ok(writes > snapshot, "writes must start only after the snapshot");
	assert.match(source, /inspected\?\.globalValue !== undefined/);
	assert.match(source, /inspected\?\.workspaceValue !== undefined/);
	assert.match(source, /inspected\?\.workspaceFolderValue !== undefined/);
});

test("recovery commands are contributed and wired to runtime behavior", async () => {
	const [manifest, extension] = await Promise.all([
		readFile(
			path.join(root, "apps/hitchquill-code/extension/package.json"),
			"utf8",
		).then(JSON.parse),
		readFile(
			path.join(root, "apps/hitchquill-code/extension/src/extension.ts"),
			"utf8",
		),
	]);
	const commandIds = new Set(
		manifest.contributes.commands.map((item) => item.command),
	);
	for (const id of [
		"hitchquill.retryCredentialAccess",
		"hitchquill.exportHistoryRecoveryKey",
		"hitchquill.importHistoryRecoveryKey",
		"hitchquill.archiveUnreadableHistory",
		"hitchquill.createNewHistoryStore",
		"hitchquill.openDaemonDiagnostics",
	]) {
		assert.ok(commandIds.has(id), `${id} is contributed`);
		assert.match(
			extension,
			new RegExp(`command\\("${id.replaceAll(".", "\\.")}"`),
		);
	}
	assert.match(extension, /daemon\.onReadiness/);
	assert.match(extension, /destination\.scheme !== "file"/);
	assert.match(extension, /open\(temporary, "wx", 0o600\)/);
	assert.match(extension, /chmod\(path, 0o600\)/);
});
