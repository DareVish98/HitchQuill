/**
 * Finds or starts the daemon for a folder: the registry under
 * HITCHQUILL_STATE_HOME (or home), a socket in the runtime folder, and a
 * detached daemon process logging next to its registry. Used by hqai and the
 * HitchQuill app.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import {
	type DaemonRegistry,
	HITCHQUILL_DAEMON_API_VERSION,
	isDaemonAlive,
	isDaemonRegistryCompatible,
	readDaemonRegistry,
	SocketDaemonTransport,
	writeDaemonRegistry,
} from "./index.js";

export function supervisedTransport(options: {
	workspace: string;
	daemonEntry: string;
	env: NodeJS.ProcessEnv;
	/** Read again each time a daemon starts, on top of `env` (settings that
	 * can change while the app runs, such as the model provider). */
	extraEnv?: () => Promise<Record<string, string>> | Record<string, string>;
	/** Secrets a starting daemon reads once from a private pipe (fd 3), never
	 * from its environment or the command line. */
	credentials?: () => Promise<Record<string, unknown> | undefined>;
	/** The Node to run the daemon with; an Electron app passes its own binary
	 * and ELECTRON_RUN_AS_NODE in env. */
	execPath?: string;
	onLog?: (message: string) => void;
}): SocketDaemonTransport {
	const workspace = resolve(options.workspace);
	const key = createHash("sha256").update(workspace).digest("hex").slice(0, 20);
	const stateRoot = resolve(
		options.env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"daemon",
	);
	const runtimeRoot =
		process.platform === "win32"
			? stateRoot
			: resolve(
					options.env.XDG_RUNTIME_DIR ?? tmpdir(),
					`hitchquill-${typeof process.getuid === "function" ? process.getuid() : "user"}`,
				);
	const registryPath = resolve(stateRoot, `${key}.json`);
	const endpoint =
		process.platform === "win32"
			? `\\\\.\\pipe\\hitchquill-${key}`
			: resolve(runtimeRoot, `${key}.sock`);
	const launch = async (): Promise<DaemonRegistry> => {
		await mkdir(stateRoot, { recursive: true, mode: 0o700 });
		await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
		const previous = await readDaemonRegistry(registryPath).catch(
			() => undefined,
		);
		if (
			previous?.pid &&
			isDaemonRegistryCompatible(previous) &&
			isDaemonAlive(previous.pid)
		) {
			for (let attempt = 0; attempt < 40; attempt++) {
				const current = await readDaemonRegistry(registryPath).catch(
					() => previous,
				);
				if (current.ready) return current;
				await new Promise((resolveWait) => setTimeout(resolveWait, 25));
			}
		}
		if (process.platform !== "win32")
			await unlink(endpoint).catch(() => undefined);
		const registry: DaemonRegistry = {
			version: 1,
			apiVersion: HITCHQUILL_DAEMON_API_VERSION,
			pid: 0,
			workspace,
			endpoint,
			token: randomBytes(32).toString("hex"),
			ready: false,
			startedAt: new Date().toISOString(),
		};
		await writeDaemonRegistry(registryPath, registry);
		const logPath = resolve(stateRoot, `${key}.log`);
		await rotateLog(logPath);
		const extra = (await options.extraEnv?.()) ?? {};
		const secrets = await options.credentials?.();
		const log = await open(logPath, "a", 0o600);
		const child = spawn(
			options.execPath ?? process.execPath,
			[options.daemonEntry, "--registry", registryPath],
			{
				cwd: workspace,
				env: {
					...options.env,
					...extra,
					...(secrets ? { HITCHQUILL_CREDENTIAL_FD: "3" } : {}),
				},
				detached: true,
				stdio: secrets
					? ["ignore", log.fd, log.fd, "pipe"]
					: ["ignore", log.fd, log.fd],
				windowsHide: true,
			},
		);
		if (secrets) {
			const pipe = child.stdio[3] as NodeJS.WritableStream | null;
			pipe?.end(JSON.stringify(secrets));
		}
		child.unref();
		await log.close();
		options.onLog?.(`started supervised daemon pid=${child.pid ?? "unknown"}`);
		return registry;
	};
	return new SocketDaemonTransport(registryPath, launch);
}

async function rotateLog(path: string): Promise<void> {
	const info = await stat(path).catch(() => undefined);
	if (!info || info.size < 1_000_000) return;
	await unlink(`${path}.1`).catch(() => undefined);
	await rename(path, `${path}.1`);
}
