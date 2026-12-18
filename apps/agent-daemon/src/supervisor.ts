import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	rename,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RunStoreEncryptionError } from "@hitchquill/core";
import {
	BacklogLedger,
	describeMessage,
	formatBacklogSummary,
} from "./backlog-ledger.js";
import { installEscapedErrorHandlers } from "./escaped-errors.js";
import type { AgentProvider } from "./provider.js";
import { AgentServer, type AgentServerOptions } from "./server.js";
import { SessionStore, SessionStoreRecoveryError } from "./session-store.js";

// Keep in lockstep with @hitchquill/client. The daemon does not depend on the
// client package, so the registry handshake remains a tiny shared contract.
const HITCHQUILL_DAEMON_API_VERSION = 13;

export type DaemonStartupPhase =
	| "spawning"
	| "credential-bootstrap"
	| "storage-open"
	| "protocol-initialized"
	| "provider-checked"
	| "ready";

export type DaemonRegistry = {
	version: 1;
	apiVersion?: number;
	pid: number;
	workspace: string;
	endpoint: string;
	token: string;
	ready: boolean;
	phase: DaemonStartupPhase;
	state: "starting" | "ready" | "degraded" | "failed" | "stopped";
	providerAvailable?: boolean;
	error?: {
		code: string;
		message: string;
		diagnosticsReference: string;
		recoveryActions: string[];
	};
	startedAt: string;
};

export function daemonEndpoint(runtimeRoot: string, workspace: string): string {
	const key = createHash("sha256")
		.update(resolve(workspace))
		.digest("hex")
		.slice(0, 20);
	return process.platform === "win32"
		? `\\\\.\\pipe\\hitchquill-${key}`
		: resolve(runtimeRoot, `${key}.sock`);
}

export async function createDaemonRegistry(
	path: string,
	workspace: string,
	endpoint: string,
): Promise<DaemonRegistry> {
	const registry: DaemonRegistry = {
		version: 1,
		apiVersion: HITCHQUILL_DAEMON_API_VERSION,
		pid: 0,
		workspace: resolve(workspace),
		endpoint,
		token: randomBytes(32).toString("hex"),
		ready: false,
		phase: "spawning",
		state: "starting",
		startedAt: new Date().toISOString(),
	};
	await secureWrite(path, registry);
	return registry;
}

export async function assertNoLiveDaemonSocket(
	endpoint: string,
): Promise<void> {
	if (process.platform === "win32") return;
	const listening = await new Promise<boolean>((resolveListening) => {
		const socket = createConnection(endpoint);
		let settled = false;
		const finish = (result: boolean) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolveListening(result);
		};
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
		socket.setTimeout(500, () => finish(false));
	});
	if (listening) {
		throw new Error(
			"Another HitchQuill daemon already owns this workspace socket; refusing to replace it.",
		);
	}
}

/**
 * The most a client may have waiting to be sent. Node keeps whatever a slow or
 * stopped reader has not taken yet in the daemon's own memory, as strings; a
 * window that stopped reading while a run streamed events let that grow until
 * the daemon ran out of heap and every chat lost its connection. A client this
 * far behind is closed instead (it reconnects and catches up from the saved
 * events), so one stuck window can no longer take the daemon down. Only what is
 * already waiting counts, so a large reply to a client that is reading is
 * still delivered.
 */
export const MAX_CLIENT_BACKLOG_BYTES = 64 * 1024 * 1024;

/** The largest single message sent to a client. */
export const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

/**
 * A reply too large to send fails that one request with an error saying so,
 * instead of being written (or the connection dropped): the window stays
 * connected and every other chat keeps working. An oversized broadcast event
 * is skipped; a window catches up on it from the saved events.
 */
export function boundMessage(
	message: unknown,
	encoded: string,
	limit = MAX_MESSAGE_BYTES,
): string | undefined {
	if (encoded.length <= limit) return encoded;
	const id =
		message && typeof message === "object"
			? (message as { id?: unknown }).id
			: undefined;
	const megabytes = Math.round(encoded.length / 1048576);
	process.stderr.write(
		`[hitchquill-daemon] a ${megabytes} MB message was not sent${id === undefined ? "" : ` (reply to request ${String(id)})`}\n`,
	);
	if (id === undefined || id === null) return undefined;
	return `${JSON.stringify({
		jsonrpc: "2.0",
		id,
		error: {
			code: -32001,
			message: `The answer was too large to send (${megabytes} MB). Ask for less at a time.`,
		},
	})}\n`;
}

/** When a client was last closed for falling behind (0 for never). A window
 * that stopped reading cannot be told at the time (the message would queue
 * behind everything it did not read), so the next window to connect is. */
let lastOverflowAt = 0;
const OVERFLOW_NOTICE_WINDOW_MS = 10 * 60_000;

export function overflowNotice(now = Date.now()): string | undefined {
	if (!lastOverflowAt || now - lastOverflowAt > OVERFLOW_NOTICE_WINDOW_MS)
		return undefined;
	return `${JSON.stringify({
		jsonrpc: "2.0",
		method: "session/overflow",
		params: {
			at: new Date(lastOverflowAt).toISOString(),
			message:
				"A window fell too far behind the daemon and was disconnected; anything it missed is in the saved events. Reload the chat to catch up.",
		},
	})}\n`;
}

/** Test hook. */
export function resetOverflowNotice(): void {
	lastOverflowAt = 0;
}

/** Equal strings, compared without leaking where they differ. */
export function sameToken(given: unknown, expected: string): boolean {
	if (typeof given !== "string") return false;
	const a = createHash("sha256").update(given).digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

/** What a connection may send before it has said who it is, and how long it may
 * take to say it; once in, a single message is bounded by the same limit the
 * daemon applies to what it sends. */
export const MAX_UNAUTHENTICATED_BYTES = 64 * 1024;
export const AUTHENTICATION_TIMEOUT_MS = 10_000;

export function writeWithinBacklog(
	client: Pick<Socket, "writable" | "writableLength" | "write" | "destroy">,
	encoded: string,
	limit = MAX_CLIENT_BACKLOG_BYTES,
	/** What the daemon had been sending this client, for the log line. */
	detail?: () => string | undefined,
): boolean {
	if (!client.writable) return false;
	if (client.writableLength > limit) {
		const why = detail?.();
		process.stderr.write(
			`[hitchquill-daemon] closed a client that stopped reading (${Math.round(client.writableLength / 1048576)} MB waiting)${why ? `; ${why}` : ""}\n`,
		);
		lastOverflowAt = Date.now();
		client.destroy(new Error("client fell too far behind"));
		return false;
	}
	client.write(encoded);
	return true;
}

/**
 * A reply that would take a window past its backlog limit fails that one
 * request instead of the whole connection. Closing the window dropped every
 * chat it had open ("daemon socket closed") when several large replies landed
 * together, for example many chats finishing a turn at once. The caller can
 * retry; a broadcast event is still handled by the close in writeWithinBacklog.
 */
export function shedOverflowingReply(
	message: unknown,
	encoded: string,
	waiting: number,
	limit = MAX_CLIENT_BACKLOG_BYTES,
): string | undefined {
	if (waiting + encoded.length <= limit) return undefined;
	const id = (message as { id?: unknown } | undefined)?.id;
	if (id === undefined || id === null) return undefined;
	// Only an actual answer is replaced; an error reply is already small.
	if (!message || typeof message !== "object" || "error" in message)
		return undefined;
	const megabytes = Math.round(waiting / 1048576);
	process.stderr.write(
		`[hitchquill-daemon] a reply to request ${String(id)} was not sent: the window has ${megabytes} MB waiting\n`,
	);
	return `${JSON.stringify({
		jsonrpc: "2.0",
		id,
		error: {
			code: -32002,
			message:
				"The window is still catching up on earlier replies. Try again in a moment.",
		},
	})}\n`;
}

export async function serveSocket(
	config: AgentProvider | ConstructorParameters<typeof AgentServer>[0],
	registryPath: string,
	options: AgentServerOptions = {},
): Promise<void> {
	const registry = JSON.parse(
		await readFile(registryPath, "utf8"),
	) as DaemonRegistry;
	if (registry.version !== 1 || !registry.token || !registry.endpoint) {
		throw new Error("invalid daemon registry");
	}
	// Socket mode serves many clients from one process: an escaped rejection
	// must be logged, not allowed to end every session.
	installEscapedErrorHandlers();
	await assertRegistryOwnership(registryPath);
	await assertNoLiveDaemonSocket(registry.endpoint);
	await updateRegistry(registryPath, {
		phase: "credential-bootstrap",
		state: "starting",
		ready: false,
	});
	await mkdir(dirname(registry.endpoint), {
		recursive: true,
		mode: 0o700,
	}).catch(() => undefined);
	if (process.platform !== "win32")
		await unlink(registry.endpoint).catch(() => undefined);

	const sessionStore = new SessionStore(
		options.sessionStore?.path ??
			process.env.HITCHQUILL_SESSION_STORE ??
			".hitchquill/sessions.json",
		{
			encryptionKey:
				options.sessionStore?.encryptionKey ??
				process.env.HITCHQUILL_SESSION_ENCRYPTION_KEY,
			encryptWrites: options.sessionStore?.encryptWrites,
			retentionDays: options.sessionStore?.retentionDays,
			installationId: options.sessionStore?.installationId,
			workspaceId: options.sessionStore?.workspaceId,
		},
	);
	await updateRegistry(registryPath, {
		phase: "storage-open",
		state: "starting",
		ready: false,
	});
	try {
		await sessionStore.open();
	} catch (error) {
		const recovery = startupFailure(error);
		await updateRegistry(registryPath, {
			phase: "storage-open",
			state: "failed",
			ready: false,
			error: recovery,
		});
		throw error;
	}

	const clients = new Set<Socket>();
	const build = installedBuild();
	const idle = idleShutdown(
		() => clients.size === 0 && agent.isIdle(),
		idleMinutesFromEnv(process.env),
	);
	const requestOwner = new AsyncLocalStorage<Socket>();
	// What each window was sent lately, so a window closed for falling behind
	// can be explained, and the request each reply answers.
	const ledger = new BacklogLedger();
	// `HITCHQUILL_CLIENT_BACKLOG_BYTES` lowers or raises the limit (default 64 MB).
	const backlogLimit =
		Number(process.env.HITCHQUILL_CLIENT_BACKLOG_BYTES) > 0
			? Number(process.env.HITCHQUILL_CLIENT_BACKLOG_BYTES)
			: MAX_CLIENT_BACKLOG_BYTES;
	const requestMethods = new WeakMap<Socket, Map<unknown, string>>();
	const sendTo = (client: Socket, encoded: string, kind: string) => {
		const sent = writeWithinBacklog(
			client,
			encoded,
			backlogLimit,
			() =>
				`${clients.size} window(s) connected; ${formatBacklogSummary(ledger.summary(client))}`,
		);
		if (sent) ledger.record(client, kind, encoded.length);
	};
	const send = (message: unknown) => {
		const encoded = boundMessage(message, `${JSON.stringify(message)}\n`);
		if (encoded === undefined) return;
		if (
			message &&
			typeof message === "object" &&
			"id" in message &&
			(message as { id?: unknown }).id !== undefined
		) {
			const owner = requestOwner.getStore();
			if (owner) {
				const methods = requestMethods.get(owner);
				const id = (message as { id?: unknown }).id;
				const shed = shedOverflowingReply(
					message,
					encoded,
					owner.writableLength,
					backlogLimit,
				);
				sendTo(
					owner,
					shed ?? encoded,
					describeMessage(message, methods?.get(id)),
				);
				methods?.delete(id);
			}
			return;
		}
		const kind = describeMessage(message);
		for (const client of clients) sendTo(client, encoded, kind);
	};
	let agent: AgentServer;
	try {
		agent = new AgentServer(config, send, sessionStore, options);
	} catch (error) {
		const failure = classifyHistoryKeyError(error);
		await updateRegistry(registryPath, {
			phase: "storage-open",
			state: "failed",
			ready: false,
			error: startupFailure(failure),
		});
		throw failure;
	}
	agent.startIdleCompaction();
	agent.startMemoryLearning();
	void agent.startModelControls();
	await updateRegistry(registryPath, {
		phase: "protocol-initialized",
		state: "starting",
		ready: false,
	});
	const providerAvailable = await checkProviderAvailability(config);
	await updateRegistry(registryPath, {
		phase: "provider-checked",
		state: providerAvailable === true ? "starting" : "degraded",
		providerAvailable,
		ready: false,
	});
	const server = createServer((socket) => {
		socket.setEncoding("utf8");
		let authenticated = false;
		let buffer = "";
		// Whoever connects has to authenticate promptly and cannot make the
		// daemon hold an unbounded unauthenticated buffer.
		const authenticationTimer = setTimeout(() => {
			if (!authenticated)
				socket.destroy(new Error("daemon authentication timed out"));
		}, AUTHENTICATION_TIMEOUT_MS);
		authenticationTimer.unref?.();
		socket.on("close", () => clearTimeout(authenticationTimer));
		socket.on("data", (data) => {
			buffer += data;
			if (
				buffer.length >
				(authenticated ? MAX_MESSAGE_BYTES : MAX_UNAUTHENTICATED_BYTES)
			) {
				socket.destroy(new Error("daemon frame too large"));
				return;
			}
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				let value: unknown;
				try {
					value = JSON.parse(line);
				} catch {
					socket.destroy(new Error("invalid daemon frame"));
					return;
				}
				if (!authenticated) {
					const token = (value as { hitchquillAuth?: unknown })?.hitchquillAuth;
					if (!sameToken(token, registry.token)) {
						socket.destroy(new Error("daemon authentication failed"));
						return;
					}
					authenticated = true;
					clearTimeout(authenticationTimer);
					if (build.outdated() && clients.size === 0 && agent.isIdle()) {
						// Left over from before an update, and nobody is on it: the
						// window that just connected starts a current one instead.
						socket.destroy();
						void shutdown().finally(() => process.exit(0));
						return;
					}
					clients.add(socket);
					socket.write(
						`${JSON.stringify({ hitchquillReady: true, version: 1 })}\n`,
					);
					const notice = overflowNotice();
					if (notice) socket.write(notice);
					continue;
				}
				const request = value as { id?: unknown; method?: unknown };
				if (request.id !== undefined && typeof request.method === "string") {
					let methods = requestMethods.get(socket);
					if (!methods) {
						methods = new Map();
						requestMethods.set(socket, methods);
					}
					// A client that never reads its replies must not grow this.
					if (methods.size >= 1_000) methods.clear();
					methods.set(request.id, request.method);
				}
				requestOwner.run(socket, () => void agent.receive(value));
			}
		});
		const gone = () => {
			clients.delete(socket);
			if (clients.size === 0) agent.clearMcpFailures();
			idle.check();
		};
		socket.on("close", gone);
		socket.on("error", gone);
	});

	await new Promise<void>((resolveReady, reject) => {
		server.once("error", reject);
		server.listen(registry.endpoint, () => resolveReady());
	});
	if (process.platform !== "win32") await chmod(registry.endpoint, 0o600);
	await secureWrite(registryPath, {
		...registry,
		pid: process.pid,
		ready: true,
		phase: "ready",
		state: providerAvailable === true ? "ready" : "degraded",
		providerAvailable,
		startedAt: new Date().toISOString(),
	});
	// The first message should not wait for the provider's endpoint list.
	agent.warmUp();

	const shutdown = async () => {
		await agent.receive({
			jsonrpc: "2.0",
			id: `supervisor-${process.pid}`,
			method: "shutdown",
			params: {},
		});
		for (const client of clients) client.destroy();
		await new Promise<void>((resolveClosed) =>
			server.close(() => resolveClosed()),
		);
		if (process.platform !== "win32")
			await unlink(registry.endpoint).catch(() => undefined);
		await updateRegistry(registryPath, {
			pid: 0,
			ready: false,
			state: "stopped",
		});
	};
	// A daemon that nobody is connected to, and that is doing nothing, goes away
	// by itself. Daemons are detached from the app, so without this every
	// workspace ever opened (or scripted, like a benchmark's one per run) keeps a
	// process for good.
	void pruneStoppedRegistries(dirname(registryPath), registryPath).catch(
		() => undefined,
	);
	// And a daemon that outlived an update leaves once nobody is on it, instead
	// of waiting for a window to find it (it would otherwise run the old code
	// until someone quits it).
	// A daemon can also stop being able to run a command at all: after days, a
	// process may lose its macOS user and certificate lookups (git says "No user
	// exists for uid", TLS says x509 OSStatus) while every fresh process, and
	// the person's own terminal, is fine. Nothing inside it recovers, so it
	// checks itself and goes once it is idle, and the next window starts a good
	// one. It also does not live for days when nobody is on it.
	const startedAt = Date.now();
	let shellFailures = 0;
	const maxAgeMs = daemonMaxAgeMs(process.env);
	setInterval(() => {
		void shellFailure().then((failure) => {
			shellFailures = failure ? shellFailures + 1 : 0;
		});
	}, SHELL_CHECK_MS).unref();
	setInterval(() => {
		const reason = daemonRetirement({
			outdated: build.outdated(),
			shellBroken: shellFailures >= 2,
			ageMs: Date.now() - startedAt,
			maxAgeMs,
			windows: clients.size,
			idle: agent.isIdle(),
		});
		if (!reason) return;
		process.stderr.write(`[hitchquill-daemon] exiting: ${reason}\n`);
		void shutdown().finally(() => process.exit(0));
	}, 30_000).unref();
	idle.start(() => void shutdown().finally(() => process.exit(0)));
	process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
	process.once(
		"SIGINT",
		() => void shutdown().finally(() => process.exit(130)),
	);
}

export async function checkProviderAvailability(
	config: AgentProvider | ConstructorParameters<typeof AgentServer>[0],
): Promise<boolean | undefined> {
	// A ProviderProfile/config is not itself a live provider. Claiming success
	// here would be a fabricated check; the packaged client performs the real
	// provider/test RPC after protocol initialization. Keep socket readiness
	// degraded/unknown until an AgentProvider with a probe is actually supplied.
	if (!("complete" in config) || !config.listModels) return undefined;
	try {
		await config.listModels(AbortSignal.timeout(10_000));
		return true;
	} catch {
		return false;
	}
}

async function updateRegistry(
	path: string,
	update: Partial<DaemonRegistry>,
): Promise<void> {
	const current = JSON.parse(await readFile(path, "utf8")) as DaemonRegistry;
	await secureWrite(path, { ...current, ...update });
}

/** Run history an earlier version encrypted is tied to the same key as the
 * chat files, so a missing or different key there gets the same recovery menu
 * (retry, import the key, set the old history aside, start a new one). */
export function classifyHistoryKeyError(error: unknown): unknown {
	if (
		error instanceof RunStoreEncryptionError &&
		(error.code === "RUN_STORE_KEY_MISSING" ||
			error.code === "RUN_STORE_KEY_MISMATCH")
	)
		return new SessionStoreRecoveryError(
			error.code === "RUN_STORE_KEY_MISSING"
				? "SESSION_STORE_KEY_MISSING"
				: "SESSION_STORE_KEY_MISMATCH",
			"Saved run history was encrypted by an earlier version and its key is not available.",
			{ cause: error },
		);
	return error;
}

function startupFailure(error: unknown): NonNullable<DaemonRegistry["error"]> {
	if (error instanceof SessionStoreRecoveryError) {
		return {
			code: error.code,
			message: error.message,
			diagnosticsReference: error.diagnosticsReference,
			recoveryActions: [...error.recoveryActions],
		};
	}
	return {
		code: "DAEMON_INITIALIZATION_FAILED",
		message: "HitchQuill could not initialize its local history store.",
		diagnosticsReference: "hitchquill://diagnostics/daemon",
		recoveryActions: ["open-diagnostics"],
	};
}

async function assertRegistryOwnership(path: string): Promise<void> {
	if (process.platform === "win32") return;
	const info = await stat(path);
	if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
		throw new Error("daemon registry is not owned by the current user");
	}
	if ((info.mode & 0o077) !== 0) {
		throw new Error("daemon registry permissions must be 0600");
	}
}

async function secureWrite(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
		mode: 0o600,
	});
	await chmod(temporary, 0o600).catch(() => undefined);
	await rename(temporary, path);
}

/** Minutes a daemon with no windows and no work may stay up (default 30; 0 turns
 * it off). */
export function idleMinutesFromEnv(env: NodeJS.ProcessEnv): number {
	const value = Number(env.HITCHQUILL_DAEMON_IDLE_MINUTES);
	return env.HITCHQUILL_DAEMON_IDLE_MINUTES !== undefined &&
		Number.isFinite(value) &&
		value >= 0
		? value
		: 30;
}

/** Calls `onIdle` once `isIdle()` has stayed true for `minutes`. `check()` is
 * called when something that could make it idle happens; it also re-checks on
 * its own, because work can end without a connection closing. */
export function idleShutdown(
	isIdle: () => boolean,
	minutes: number,
): { start(onIdle: () => void): void; check(): void } {
	let onIdle: (() => void) | undefined;
	let since: number | undefined;
	const limit = minutes * 60_000;
	const check = () => {
		if (!onIdle || limit <= 0) return;
		if (!isIdle()) {
			since = undefined;
			return;
		}
		since ??= Date.now();
		if (Date.now() - since >= limit) {
			const fire = onIdle;
			onIdle = undefined;
			fire();
		}
	};
	return {
		start(callback) {
			onIdle = callback;
			if (limit <= 0) return;
			setInterval(check, Math.min(60_000, Math.max(1_000, limit / 4))).unref();
		},
		check,
	};
}

const STALE_REGISTRY_MS = 7 * 24 * 3_600_000;

/** Registries of daemons that are gone, left a week ago: each workspace has one
 * (with a log), and they only ever grew. A live daemon's is never touched. */
export async function pruneStoppedRegistries(
	dir: string,
	own: string,
	now = Date.now(),
): Promise<number> {
	let removed = 0;
	for (const name of await readdir(dir)) {
		if (!name.endsWith(".json")) continue;
		const file = resolve(dir, name);
		if (file === resolve(own)) continue;
		try {
			if (now - (await stat(file)).mtimeMs < STALE_REGISTRY_MS) continue;
			const pid = (JSON.parse(await readFile(file, "utf8")) as { pid?: number })
				.pid;
			if (pid) {
				try {
					process.kill(pid, 0);
					continue; // still running
				} catch {
					// gone
				}
			}
			const base = file.slice(0, -".json".length);
			for (const path of [file, `${base}.log`, `${base}.lock`])
				await unlink(path).catch(() => undefined);
			removed += 1;
		} catch {
			// unreadable or removed by another daemon: leave it
		}
	}
	return removed;
}

/** The version of the build this daemon started from, and whether the files it
 * runs from now belong to a different one (the app was updated under it). Reads
 * the extension's own package.json next to the daemon; where there is none (a
 * development checkout) nothing is ever outdated. */
export function installedBuild(
	file = fileURLToPath(import.meta.url),
	read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): { outdated(): boolean } {
	const versionNow = (): string | undefined => {
		try {
			const parsed = JSON.parse(
				read(resolve(dirname(file), "..", "package.json")),
			) as { name?: string; version?: unknown };
			return parsed.name === "hitchquill" && typeof parsed.version === "string"
				? parsed.version
				: undefined;
		} catch {
			return undefined;
		}
	};
	const started = versionNow();
	return {
		outdated() {
			const now = versionNow();
			return started !== undefined && now !== undefined && now !== started;
		},
	};
}

const SHELL_CHECK_MS = 5 * 60_000;

/** Whether this process can still ask the system who it is, the thing every
 * `git`, `ssh` and `kubectl` it starts does first. Undefined when it can. */
export async function shellFailure(
	run: () => Promise<string> = async () =>
		(await promisify(execFile)("/usr/bin/id", ["-un"], { timeout: 5_000 }))
			.stdout,
): Promise<string | undefined> {
	try {
		return (await run()).trim() ? undefined : "no user name";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Hours a daemon with no window on it may stay up (default 24; 0 turns it
 * off), in milliseconds. */
export function daemonMaxAgeMs(env: NodeJS.ProcessEnv): number {
	const value = Number(env.HITCHQUILL_DAEMON_MAX_HOURS);
	const hours =
		env.HITCHQUILL_DAEMON_MAX_HOURS !== undefined &&
		Number.isFinite(value) &&
		value >= 0
			? value
			: 24;
	return hours * 3_600_000;
}

/** Why a daemon should exit now, or undefined. Whatever the reason, it only
 * goes when it is doing nothing; a broken shell is the one reason that does not
 * wait for the windows to leave, because every command in every chat fails. */
export function daemonRetirement(state: {
	outdated: boolean;
	shellBroken: boolean;
	ageMs: number;
	maxAgeMs: number;
	windows: number;
	idle: boolean;
}): string | undefined {
	if (!state.idle) return undefined;
	if (state.shellBroken)
		return "it can no longer look up its user, so no command it runs works";
	if (state.windows > 0) return undefined;
	if (state.outdated) return "it runs an older build than the one installed";
	if (state.maxAgeMs > 0 && state.ageMs >= state.maxAgeMs)
		return "it has been up longer than the limit with nobody on it";
	return undefined;
}
