import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	readFile,
	rename,
	stat,
	writeFile,
} from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import {
	type HarnessRegistration,
	HarnessScope,
	type HarnessSelection,
	ScopedHarnessRegistration,
} from "@hitchquill/harness-sdk";
import {
	type AgentEvent,
	ApprovalDecision,
	ApprovalListParams,
	ApprovalListResult,
	AppViewAnswer,
	type ArtifactAuthStatus,
	type ArtifactCredentialUpdated,
	ArtifactDeleteParams,
	type ArtifactDeleteResult,
	ArtifactListParams,
	type ArtifactListResult,
	ArtifactPublishParams,
	type ArtifactPublishResult,
	ArtifactSetLiveVersionParams,
	type ArtifactSetLiveVersionResult,
	ArtifactSetVisibilityParams,
	type ArtifactSetVisibilityResult,
	type ArtifactSignInResult,
	ArtifactVersionsParams,
	type ArtifactVersionsResult,
	AutoRoutingTestParams,
	BrowserActionParams,
	BrowserCaptureParams,
	BrowserCompareParams,
	BrowserIdParams,
	BrowserInspectParams,
	BrowserNavigateParams,
	BrowserSessionParams,
	BrowserViewportParams,
	CanvasCreateParams,
	CanvasPathParams,
	CanvasUpdateParams,
	CheckpointListParams,
	CheckpointRestoreParams,
	ClarificationAnswer,
	CloudLogAnswer,
	CommandGrantRevokeParams,
	CommandPolicyGetParams,
	CommandPolicySetParams,
	CompactionDecisionParams,
	CompactionEditParams,
	CompactionPreviewParams,
	CompactionRecord,
	CompactionRollbackParams,
	CompletionCancelParams,
	CompletionFeedbackParams,
	CompletionParams,
	CompletionResult,
	ContextLimitsGetParams,
	ContextLimitsSetParams,
	ContextResolveParams,
	ContextResult,
	ContextSearchParams,
	ContextUsage,
	CustomAgentDuplicateParams,
	CustomAgentSaveParams,
	CustomAgentValidateParams,
	DiagnosticsExportParams,
	DiagnosticsExportResult,
	EditBatchDecisionParams,
	EditBatchParams,
	FollowUpRerouteParams,
	type FollowUpRerouteResult,
	GenerateSummaryParams,
	type GenerateSummaryResult,
	GenerateTitleParams,
	type GenerateTitleResult,
	GitBranchPrepareParams,
	GitCommitPrepareParams,
	GitCommitSuggestParams,
	type GitCommitSuggestResult,
	GitLabJobRetryParams,
	GitLabJobTraceParams,
	GitLabMergeRequestCreateParams,
	GitLabMergeRequestFindParams,
	GitLabPipelineParams,
	GitMutationConfirmParams,
	GitMutationExecuteParams,
	type GitMutationProposal,
	GitPushPrepareParams,
	GitRebasePushPrepareParams,
	GitWorkspaceStatusParams,
	GitWorktreePrepareParams,
	ImageWorkflowParams,
	ImageWorkflowResult,
	type InitializeParams,
	JsonRpcMessage,
	McpCallParams,
	McpCapabilityCallParams,
	McpIdParams,
	McpRegistration,
	McpStateParams,
	ModelRoutingConfig,
	NotebookEditParams,
	NotebookEditResult,
	NotebookExecuteParams,
	NotebookExecuteResult,
	NotebookPathParams,
	NotebookReadResult,
	OrchestrationCostParams,
	type OrchestrationCostResult,
	OrchestrationStepParams,
	OrchestrationStopParams,
	type OrchestrationStopResult,
	PendingInputsParams,
	PendingInputsResult,
	PlanDecisionParams,
	PluginIdParams,
	PluginInstallParams,
	PluginRollbackParams,
	PluginStateParams,
	ProcessCancelParams,
	ProcessChatListParams,
	ProcessInputParams,
	ProcessStartParams,
	type PromptParams,
	ProviderCapabilitiesParams,
	ProviderCapabilitiesResult,
	ProviderModelsParams,
	ProviderModelsResult,
	ProviderTestParams,
	ProviderTestResult,
	ReviewRunParams,
	type ReviewRunResult,
	RunEventsParams,
	RunEventsResult,
	RunGetParams,
	RunGetResult,
	type RunLifecycleEvent,
	RunListParams,
	type RunProjection,
	RuntimeConfig,
	type Session,
	SessionCompactParams,
	type SessionCompactResult,
	SessionCreateParams,
	SessionDeleteParams,
	SessionEndWaitParams,
	SessionEventsParams,
	SessionEventsResult,
	SessionExportParams,
	SessionExportResult,
	SessionForkParams,
	SessionImportParams,
	SessionListParams,
	SessionPermissionModeParams,
	SessionRenameParams,
	SessionResumeParams,
	SessionRewindParams,
	type SessionRewindResult,
	SessionSearchParams,
	SessionSetSummaryParams,
	SessionSyncParams,
	SessionUpdate,
	SessionUploadResult,
	SessionWakeParams,
	SessionWorkLocationGetParams,
	SessionWorkLocationListParams,
	SessionWorkLocationListResult,
	SessionWorkLocationRenameParams,
	SessionWorkLocationResult,
	SessionWorkLocationSetParams,
	SkillCreateParams,
	type SkillListResult,
	SkillReadParams,
	type SkillReadResult,
	SkillStateParams,
	SteeringInterruptParams,
	SteeringListParams,
	SteeringRemoveParams,
	SteeringReorderParams,
	SteeringUpdateParams,
	SubagentEventsParams,
	SubagentIdParams,
	SubagentListParams,
	SubagentMessageParams,
	SubagentModelPolicy,
	SubagentStartParams,
	SuggestChatFolderParams,
	type SuggestChatFolderResult,
	SuggestNextPromptParams,
	type SuggestNextPromptResult,
	TaskCancelParams,
	TaskResultParams,
	TaskSpawnParams,
	TaskStatusParams,
	TerminalCreateParams,
	TerminalIdParams,
	TerminalListParams,
	TerminalResizeParams,
	TerminalShareParams,
	TerminalSignalParams,
	TerminalSnapshotParams,
	TerminalWriteParams,
	TestDiscoverParams,
	TestRunParams,
	UnattendedPowerConfigureParams,
	UnattendedPowerStatusParams,
	UnattendedPowerStopParams,
	UnattendedPowerTelemetryParams,
	VerificationPlanParams,
	VerificationRunParams,
	WorkLocation,
	WorktreeCreateParams,
	WorktreeIntegrationDecideParams,
	WorktreeIntegrationInspectParams,
	type WorktreeIntegrationProposal,
	WorktreeRemoveParams,
	WorktreeStatusParams,
	WorktreeTidyParams,
} from "@hitchquill/protocol";

// Increment whenever a shared daemon cannot safely serve the current client.
// This is separate from the JSON-RPC protocolVersion: it guards the persistent
// per-repository socket process that can outlive an app upgrade.
export const HITCHQUILL_DAEMON_API_VERSION = 13;

export interface RpcTransport {
	send(message: unknown): void | Promise<void>;
	onMessage(listener: (message: unknown) => void): () => void;
	onClose?(listener: (error?: Error) => void): () => void;
	start?(): void | Promise<void>;
	stop?(): void | Promise<void>;
	restart?(): void | Promise<void>;
}

/** One rate-table row, as @hitchquill/core/pricing's ModelPrice. */
export type UsagePrice = {
	modelPattern: string;
	serviceTier: string;
	contextLength?: string;
	effectiveDate?: string;
	inputPerMillion: number;
	cachedInputPerMillion: number;
	cacheWritePerMillion: number;
	outputPerMillion: number;
	priority: number;
	source: string;
};

export class RpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: unknown,
	) {
		super(message);
	}
}

type Pending = {
	resolve(value: unknown): void;
	reject(error: Error): void;
};

/** How long a request may wait for its answer when it names no time. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15 * 60_000;

/** How much of a chat's export one reply carries; the rest comes in further
 * parts (exportSession). Escaped on the wire it stays far under the largest
 * message a daemon sends. */
export const EXPORT_PART_CHARS = 4 * 1024 * 1024;

export class JsonRpcClient {
	private nextId = 1;
	private readonly pending = new Map<string | number, Pending>();
	private readonly listeners = new Map<
		string,
		Set<(params: unknown) => void>
	>();
	private disposeMessage?: () => void;
	private disposeClose?: () => void;

	/**
	 * `defaultTimeoutMs` is the backstop for a request that names no time of its
	 * own: a daemon that stops answering must not hang its caller for ever.
	 * Nothing the daemon does inside one request takes this long (a run streams
	 * its progress as notifications), so it only ever ends a stuck call. A
	 * request can pass its own `timeoutMs`, or `0` for none.
	 */
	constructor(
		readonly transport: RpcTransport,
		private readonly defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
	) {}

	async start(): Promise<void> {
		if (this.disposeMessage) return;
		this.disposeMessage = this.transport.onMessage((value) =>
			this.receive(value),
		);
		this.disposeClose = this.transport.onClose?.((error) =>
			this.rejectPending(error ?? new Error("transport closed")),
		);
		await this.transport.start?.();
	}

	async request<T>(
		method: string,
		params?: unknown,
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<T> {
		const id = this.nextId++;
		await this.start();
		return new Promise<T>((resolve, reject) => {
			let timer: NodeJS.Timeout | undefined;
			const cleanup = () => {
				if (timer) clearTimeout(timer);
				options.signal?.removeEventListener("abort", abort);
			};
			const abort = () => {
				if (!this.pending.delete(id)) return;
				cleanup();
				reject(options.signal?.reason ?? new Error("request aborted"));
			};
			this.pending.set(id, {
				resolve: (value) => {
					cleanup();
					resolve(value as T);
				},
				reject: (error) => {
					cleanup();
					reject(error);
				},
			});
			if (options.signal?.aborted) return abort();
			options.signal?.addEventListener("abort", abort, { once: true });
			const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					if (!this.pending.delete(id)) return;
					cleanup();
					reject(new Error(`request timed out: ${method}`));
				}, timeoutMs);
			}
			Promise.resolve(
				this.transport.send({ jsonrpc: "2.0", id, method, params }),
			).catch((error: unknown) => {
				if (this.pending.delete(id)) {
					cleanup();
					reject(error);
				}
			});
		});
	}

	async notify(method: string, params?: unknown): Promise<void> {
		await this.start();
		await this.transport.send({ jsonrpc: "2.0", method, params });
	}

	onNotification(
		method: string,
		listener: (params: unknown) => void,
	): () => void {
		const listeners = this.listeners.get(method) ?? new Set();
		listeners.add(listener);
		this.listeners.set(method, listeners);
		return () => listeners.delete(listener);
	}

	async restart(): Promise<void> {
		this.rejectPending(new Error("transport restarted"));
		await this.transport.restart?.();
	}

	async stop(): Promise<void> {
		this.rejectPending(new Error("client stopped"));
		this.disposeMessage?.();
		this.disposeClose?.();
		this.disposeMessage = undefined;
		this.disposeClose = undefined;
		await this.transport.stop?.();
	}

	private receive(value: unknown): void {
		// An older daemon's answer of nothing: its `result` was left out. It is
		// still the answer to that request, not a message to wait past.
		const bare = (value && typeof value === "object" ? value : {}) as {
			id?: unknown;
			method?: unknown;
		};
		if (
			(typeof bare.id === "string" || typeof bare.id === "number") &&
			!("method" in bare) &&
			!("result" in bare) &&
			!("error" in bare) &&
			this.pending.has(bare.id)
		) {
			const pending = this.pending.get(bare.id);
			this.pending.delete(bare.id);
			pending?.resolve(null);
			return;
		}
		const message = JsonRpcMessage.safeParse(value);
		if (!message.success) return;
		const data = message.data;
		if ("id" in data && ("result" in data || "error" in data)) {
			if (data.id === null) return;
			const pending = this.pending.get(data.id);
			if (!pending) return;
			this.pending.delete(data.id);
			if ("error" in data) {
				pending.reject(
					new RpcError(data.error.code, data.error.message, data.error.data),
				);
			} else {
				pending.resolve(data.result);
			}
			return;
		}
		if ("method" in data && !("id" in data)) {
			for (const listener of this.listeners.get(data.method) ?? []) {
				// One listener throwing must not stop the others, or escape into
				// whatever delivered the message (a socket `data` handler).
				try {
					listener(data.params);
				} catch {
					// Isolated on purpose.
				}
			}
		}
	}

	private rejectPending(error: Error): void {
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
	}
}

export type StdioTransportOptions = {
	command: string;
	args?: string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	autoRestart?: boolean;
	onStderr?: (data: string) => void;
};

/** Accumulate an incomplete JSON line without repeatedly copying/parsing it.
 * Session responses can be many megabytes and arrive in thousands of chunks. */
export class JsonLineBuffer {
	private parts: string[] = [];
	private size = 0;
	/** True while the rest of an over-long line is being thrown away. */
	private discarding = false;

	/** `maxLineLength` (in characters) bounds one line: a line that never ends
	 * would otherwise grow without limit. An over-long line is dropped whole and
	 * `onOverflow` is told once; the next line is read normally. */
	constructor(
		private readonly maxLineLength = 256 * 1024 * 1024,
		private readonly onOverflow?: () => void,
	) {}

	push(chunk: string, emit: (line: string) => void): void {
		let start = 0;
		for (
			let end = chunk.indexOf("\n", start);
			end !== -1;
			end = chunk.indexOf("\n", start)
		) {
			const tail = chunk.slice(start, end);
			start = end + 1;
			if (this.discarding) {
				this.discarding = false;
				continue;
			}
			// Take the line and reset first: if `emit` throws, the next chunk
			// must not be glued onto this line.
			this.parts.push(tail);
			const line = this.parts.join("");
			this.clear();
			if (line.length > this.maxLineLength) {
				this.onOverflow?.();
				continue;
			}
			emit(line);
		}
		if (start < chunk.length && !this.discarding) {
			const rest = chunk.slice(start);
			this.size += rest.length;
			if (this.size > this.maxLineLength) {
				this.clear();
				this.discarding = true;
				this.onOverflow?.();
			} else this.parts.push(rest);
		}
	}

	clear(): void {
		this.parts = [];
		this.size = 0;
	}
}

export class StdioDaemonTransport implements RpcTransport {
	private child?: ChildProcessWithoutNullStreams;
	private readonly stdoutBuffer = new JsonLineBuffer();
	private readonly messageListeners = new Set<(message: unknown) => void>();
	private readonly closeListeners = new Set<(error?: Error) => void>();
	private stopping = false;

	constructor(private readonly options: StdioTransportOptions) {}

	start(): void {
		if (this.child) return;
		this.stopping = false;
		const child = spawn(this.options.command, this.options.args ?? [], {
			cwd: this.options.cwd,
			env: this.options.env,
			stdio: "pipe",
			shell: false,
		});
		this.child = child;
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (data: string) => {
			this.stdoutBuffer.push(data, (line) => {
				try {
					const value: unknown = JSON.parse(line);
					for (const listener of this.messageListeners) listener(value);
				} catch {
					// Provider diagnostics must never become protocol messages.
				}
			});
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (data: string) => this.options.onStderr?.(data));
		child.once("error", (error) => this.closed(error));
		child.once("exit", (code, signal) => {
			this.closed(
				this.stopping
					? undefined
					: new Error(`daemon exited (${code ?? signal ?? "unknown"})`),
			);
			if (!this.stopping && this.options.autoRestart) this.start();
		});
	}

	send(message: unknown): Promise<void> {
		this.start();
		const child = this.child;
		if (!child?.stdin.writable)
			return Promise.reject(new Error("daemon unavailable"));
		return new Promise((resolve, reject) => {
			child.stdin.write(`${JSON.stringify(message)}\n`, (error) =>
				error ? reject(error) : resolve(),
			);
		});
	}

	onMessage(listener: (message: unknown) => void): () => void {
		this.messageListeners.add(listener);
		return () => this.messageListeners.delete(listener);
	}

	onClose(listener: (error?: Error) => void): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	async restart(): Promise<void> {
		await this.stop();
		this.start();
	}

	async stop(): Promise<void> {
		this.stopping = true;
		const child = this.child;
		this.child = undefined;
		this.stdoutBuffer.clear();
		if (!child || child.exitCode !== null) return;
		const exited = new Promise<void>((resolve) =>
			child.once("exit", () => resolve()),
		);
		child.kill("SIGTERM");
		// A daemon wedged in a busy loop never handles SIGTERM; do not let that
		// hang whoever is stopping it.
		const forced = setTimeout(() => child.kill("SIGKILL"), 5_000);
		try {
			await exited;
		} finally {
			clearTimeout(forced);
		}
	}

	private closed(error?: Error): void {
		this.child = undefined;
		this.stdoutBuffer.clear();
		for (const listener of this.closeListeners) listener(error);
	}
}

/**
 * A single daemon process shared by multiple independent callers (multiple
 * VS Code windows on the same repo, a CLI invocation attaching to a daemon a
 * window already started, ...) over a Unix domain socket / Windows named
 * pipe, rather than each caller spawning its own private one over stdio.
 * The payoff isn't just avoiding redundant processes: the daemon's
 * `session/update` push notifications (server.ts's `emit()`) have no `id`,
 * so `serveSocket`'s dispatcher broadcasts every one of them to every
 * connected client -- meaning a second window attached to the same daemon
 * sees the exact same live text/tool/status stream the originating window
 * does, with no extra plumbing on either end.
 *
 * Discovery and the launch race are both keyed off a small `DaemonRegistry`
 * JSON file at a location the caller controls (`registryPath`): if it
 * describes a live, ready daemon (`ready` and a `pid` that's still alive),
 * connect straight to its socket; otherwise call `launch()` to spawn one
 * (the caller's own concern -- env, credentials, the actual daemon
 * entrypoint -- differs enough between a CLI and a VS Code extension host
 * that this class has no opinion on it) and poll the registry until it
 * reports ready. `launch()` itself is expected to re-check the registry
 * before spawning (see `readDaemonRegistry`/`isDaemonAlive`) so two callers
 * racing to be first still converge on one daemon rather than two competing
 * for the same socket path.
 */
export type DaemonRegistry = {
	version: 1;
	apiVersion?: number;
	pid: number;
	workspace: string;
	endpoint: string;
	token: string;
	ready: boolean;
	startedAt: string;
	startupFailureCode?: string;
	startupFailedAt?: string;
	/** A hash of the history key the failure happened with (never the key). */
	startupFailureKeyId?: string;
};

export function isDaemonRegistryCompatible(registry: DaemonRegistry): boolean {
	return registry.apiVersion === HITCHQUILL_DAEMON_API_VERSION;
}

export class SocketDaemonTransport implements RpcTransport {
	private socket?: Socket;
	private readonly buffer = new JsonLineBuffer();
	private started?: Promise<void>;
	private stopping = false;
	private readonly messages = new Set<(value: unknown) => void>();
	private readonly closes = new Set<(error?: Error) => void>();

	constructor(
		private readonly registryPath: string,
		private readonly launch: () => Promise<DaemonRegistry>,
	) {}

	start(): Promise<void> {
		this.started ??= this.connect().catch((error: unknown) => {
			// A failed connection must not poison every later reconnect attempt.
			this.started = undefined;
			throw error;
		});
		return this.started;
	}

	async send(message: unknown): Promise<void> {
		await this.start();
		const socket = this.socket;
		if (!socket?.writable) throw new Error("daemon socket unavailable");
		await new Promise<void>((resolveWrite, reject) =>
			socket.write(`${JSON.stringify(message)}\n`, (error) =>
				error ? reject(error) : resolveWrite(),
			),
		);
	}

	onMessage(listener: (message: unknown) => void): () => void {
		this.messages.add(listener);
		return () => this.messages.delete(listener);
	}

	onClose(listener: (error?: Error) => void): () => void {
		this.closes.add(listener);
		return () => this.closes.delete(listener);
	}

	async restart(): Promise<void> {
		const registry = await readDaemonRegistry(this.registryPath).catch(
			() => undefined,
		);
		// An explicit retry (including after importing a recovery key) must
		// bypass the temporary fail-fast marker left by a fatal startup.
		if (registry?.startupFailureCode && !registry.ready)
			await writeDaemonRegistry(this.registryPath, {
				...registry,
				startupFailureCode: undefined,
				startupFailedAt: undefined,
				startupFailureKeyId: undefined,
			});
		if (registry?.pid) await stopDaemonProcess(registry.pid);
		this.socket?.destroy();
		this.socket = undefined;
		this.started = undefined;
		await this.start();
	}

	stop(): void {
		this.stopping = true;
		this.socket?.end();
		this.socket = undefined;
		this.started = undefined;
		this.buffer.clear();
	}

	private async connect(): Promise<void> {
		this.stopping = false;
		let registry = await readDaemonRegistry(this.registryPath).catch(
			() => undefined,
		);
		if (
			registry?.pid &&
			isDaemonAlive(registry.pid) &&
			!isDaemonRegistryCompatible(registry)
		) {
			// Shared daemons survive editor upgrades. Never attach a new client to
			// an older RPC surface: stop it and let launch() replace it with the
			// daemon bundled with this app. Otherwise every chat fails later with
			// misleading errors such as "method not found: provider/capabilities".
			await stopDaemonProcess(registry.pid);
			registry = undefined;
		}
		const socketMissing =
			process.platform !== "win32" &&
			registry?.ready &&
			!(await stat(registry.endpoint).then(
				(info) => info.isSocket(),
				() => false,
			));
		if (
			!registry?.ready ||
			!registry.pid ||
			!isDaemonAlive(registry.pid) ||
			socketMissing
		) {
			registry = await this.launch();
		}
		for (let attempt = 0; attempt < 3_600; attempt++) {
			registry = await readDaemonRegistry(this.registryPath).catch(
				() => registry,
			);
			// A daemon that could not start says so in its registry (its history
			// key is missing, say). Waiting the full 90 seconds for it to become
			// ready kept every screen that asked for it loading.
			const failed = registry as
				| (DaemonRegistry & {
						state?: string;
						error?: { code?: string; message?: string };
				  })
				| undefined;
			if (failed && !failed.ready && failed.state === "failed") {
				const error = new Error(
					failed.error?.message ?? "HitchQuill could not start here",
				) as Error & { code?: string };
				if (failed.error?.code) error.code = failed.error.code;
				throw error;
			}
			if (registry?.ready && registry.pid && isDaemonAlive(registry.pid)) {
				try {
					await this.openSocket(registry);
					return;
				} catch {
					// The registry may become ready just before listen/chmod completes.
				}
			}
			await new Promise((resolveWait) => setTimeout(resolveWait, 25));
		}
		throw new Error("supervised daemon readiness timed out after 90 seconds");
	}

	private async openSocket(registry: DaemonRegistry): Promise<void> {
		this.buffer.clear();
		if (process.platform !== "win32") {
			const info = await stat(registry.endpoint);
			if (
				typeof process.getuid === "function" &&
				info.uid !== process.getuid()
			) {
				throw new Error("daemon socket is not owned by the current user");
			}
			if ((info.mode & 0o077) !== 0) {
				throw new Error("daemon socket permissions are not 0600");
			}
		}
		await new Promise<void>((resolveReady, reject) => {
			const socket = createConnection(registry.endpoint);
			let authenticated = false;
			const fail = (error: Error) => {
				socket.destroy();
				reject(error);
			};
			socket.setEncoding("utf8");
			socket.once("connect", () => {
				socket.write(`${JSON.stringify({ hitchquillAuth: registry.token })}\n`);
			});
			socket.on("data", (data) => {
				this.buffer.push(String(data), (line) => {
					if (!line.trim()) return;
					let value: unknown;
					try {
						value = JSON.parse(line);
					} catch {
						// A malformed/split frame must never take down the whole
						// connection (an uncaught throw here escapes this 'data'
						// listener as an unhandled exception) -- same reasoning as
						// StdioDaemonTransport's own stdout parse above. Skip it and
						// keep processing whatever else this chunk carried.
						return;
					}
					if (!authenticated) {
						if (
							(value as { hitchquillReady?: unknown })?.hitchquillReady !== true
						) {
							fail(new Error("daemon authentication rejected"));
							return;
						}
						authenticated = true;
						this.socket = socket;
						resolveReady();
						return;
					}
					for (const listener of this.messages) listener(value);
				});
			});
			socket.once("error", fail);
			socket.once("close", () => {
				if (this.socket === socket) this.socket = undefined;
				if (!this.stopping) {
					this.started = undefined;
					for (const listener of this.closes)
						listener(new Error("daemon socket closed"));
				}
			});
		});
	}
}

export async function readDaemonRegistry(
	path: string,
): Promise<DaemonRegistry> {
	const info = await stat(path);
	if (process.platform !== "win32") {
		if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
			throw new Error("daemon registry is not owned by the current user");
		}
		if ((info.mode & 0o077) !== 0) {
			throw new Error("daemon registry permissions are not 0600");
		}
	}
	return JSON.parse(await readFile(path, "utf8")) as DaemonRegistry;
}

export async function writeDaemonRegistry(
	path: string,
	value: DaemonRegistry,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
		mode: 0o600,
	});
	await chmod(temporary, 0o600).catch(() => undefined);
	await rename(temporary, path);
}

/**
 * Stops a daemon process and waits until it has really exited. A daemon shuts
 * down gracefully (it stops runs, MCP servers and terminals and saves chats),
 * which takes seconds; a restart that carried on after two seconds attached
 * to the daemon that was still dying, so the "restart" looked like it did
 * nothing and chats then dropped with "daemon socket closed". After the grace
 * period it is killed. Returns how it ended.
 */
export async function stopDaemonProcess(
	pid: number,
	options: { graceMs?: number; killedMs?: number; pollMs?: number } = {},
): Promise<"already-stopped" | "exited" | "killed" | "stuck"> {
	const { graceMs = 15_000, killedMs = 3_000, pollMs = 50 } = options;
	if (!isDaemonAlive(pid)) return "already-stopped";
	const waitForExit = async (limitMs: number): Promise<boolean> => {
		const deadline = Date.now() + limitMs;
		while (isDaemonAlive(pid)) {
			if (Date.now() >= deadline) return false;
			await new Promise((resolveWait) => setTimeout(resolveWait, pollMs));
		}
		return true;
	};
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		// A concurrent supervisor may already have stopped it.
	}
	if (await waitForExit(graceMs)) return "exited";
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// It exited between the check and the signal.
	}
	return (await waitForExit(killedMs)) ? "killed" : "stuck";
}

export function isDaemonAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Events that may arrive after their run's stream has ended. */
const LATE_SESSION_EVENTS = new Set<AgentEvent["type"]>([
	"side_answer",
	"followup_routed",
	"task_report",
	"task",
]);

class EventQueue implements AsyncIterable<AgentEvent> {
	private readonly values: AgentEvent[] = [];
	private valueOffset = 0;
	private readonly waiting: Array<(value: IteratorResult<AgentEvent>) => void> =
		[];
	private readonly pendingSequences = new Map<number, AgentEvent>();
	private ended = false;

	constructor(private nextSequence = 0) {}

	push(value: AgentEvent): void {
		if (this.ended) return;
		const waiter = this.waiting.shift();
		if (waiter) waiter({ value, done: false });
		else this.values.push(value);
		if (
			value.type === "done" ||
			value.type === "error" ||
			value.type === "message_removed"
		) {
			this.end();
		}
	}

	pushSequenced(sequence: number, value: AgentEvent): boolean {
		if (this.ended || sequence < this.nextSequence) return this.ended;
		if (!this.pendingSequences.has(sequence)) {
			this.pendingSequences.set(sequence, value);
		}
		if (this.pendingSequences.size > 20_000) {
			this.pendingSequences.clear();
			this.push({
				type: "error",
				message: "agent event sequence gap exceeded replay buffer",
				cancelled: false,
			});
			return true;
		}
		while (!this.ended) {
			const next = this.pendingSequences.get(this.nextSequence);
			if (!next) break;
			this.pendingSequences.delete(this.nextSequence++);
			this.push(next);
		}
		return this.ended;
	}

	end(): void {
		if (this.ended) return;
		this.ended = true;
		this.pendingSequences.clear();
		for (const waiter of this.waiting.splice(0)) {
			waiter({ value: undefined, done: true });
		}
	}

	[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
		return {
			next: () => {
				const value = this.values[this.valueOffset];
				if (value) {
					this.valueOffset++;
					if (
						this.valueOffset >= 1_024 &&
						this.valueOffset * 2 >= this.values.length
					) {
						this.values.splice(0, this.valueOffset);
						this.valueOffset = 0;
					}
					return Promise.resolve({ value, done: false });
				}
				if (this.ended)
					return Promise.resolve({ value: undefined, done: true });
				return new Promise((resolve) => this.waiting.push(resolve));
			},
		};
	}
}

/** What `daemon/health` returns; mirrors the daemon's daemon-health.ts. */
export type DaemonHealthSnapshot = {
	pid: number;
	startedAt: string;
	uptimeMs: number;
	memory: { rssMb: number; heapUsedMb: number; heapLimitMb: number };
	pressure: "ok" | "high" | "critical";
	warnings: string[];
	chats: Array<{
		sessionId: string;
		runId: string;
		state: "running" | "waiting_approval";
		model?: string;
		background: boolean;
		pendingApprovals: number;
		queued: number;
	}>;
	problems: Array<{
		sessionId: string;
		runId: string;
		status: "failed" | "interrupted";
		error: string;
		at: string;
	}>;
};

export type RunHandle = {
	sessionId: string;
	runId: string;
	events: AsyncIterable<AgentEvent>;
	cancel(): Promise<void>;
	/** Whether `session/prompt` actually queued this behind an active run (see server.ts's `session/prompt` handler) rather than starting it right away. */
	queued: boolean;
	/** Isolated checkout assigned to a foreground run after multitasking starts. */
	worktreePath?: string;
	/** Where a follow-up sent with delivery "auto" went. Sub-agent and
	 * side-question routes never start this run; their progress arrives on
	 * the active run's stream (followup_routed, task, side_answer). */
	route?: import("@hitchquill/protocol").FollowUpRoute;
	subagentId?: string;
	taskTitle?: string;
	routeReason?: string;
	/** The chat's persisted work location, when the daemon returned one. */
	workLocation?: WorkLocation;
};

export type ProcessOutput = {
	processId: string;
	stream: "stdout" | "stderr";
	data: string;
	sequence: number;
};

export type ProcessExit = {
	id?: string;
	processId?: string;
	exitCode?: number | null;
	stdout?: string;
	stderr?: string;
	timedOut?: boolean;
	cancelled?: boolean;
	truncated?: boolean;
	error?: string;
};

export type CheckpointSummary = {
	id: string;
	createdAt: string;
	paths: string[];
};

export class HitchQuillClient {
	readonly rpc: JsonRpcClient;
	private readonly runs = new Map<string, EventQueue>();
	private readonly lateEventListeners = new Set<
		(sessionId: string, runId: string, event: AgentEvent) => void
	>();
	private readonly unfollowedRunListeners = new Set<
		(sessionId: string, runId: string) => void
	>();
	private readonly childApprovalListeners = new Set<
		(
			sessionId: string,
			runId: string,
			event: Extract<AgentEvent, { type: "approval_request" }>,
		) => void
	>();
	private readonly workLocationListeners = new Set<
		(sessionId: string, workLocation: WorkLocation | null) => void
	>();
	private disposeUpdates?: () => void;
	private disposeTransportClose?: () => void;
	private initialized?: Promise<unknown>;

	constructor(transport: RpcTransport) {
		this.rpc = new JsonRpcClient(transport);
		this.disposeTransportClose = transport.onClose?.((error) => {
			this.initialized = undefined;
			const event: AgentEvent = {
				type: "error",
				message: error?.message ?? "agent transport closed",
				cancelled: false,
			};
			for (const queue of this.runs.values()) queue.push(event);
			this.runs.clear();
		});
	}

	async initialize(
		params: InitializeParams = {
			protocolVersion: "0.1",
			clientInfo: { name: "@hitchquill/client", version: "0.1.0" },
			capabilities: {},
		},
	): Promise<unknown> {
		if (this.initialized) return this.initialized;
		this.initialized = (async () => {
			await this.rpc.start();
			this.disposeUpdates ??= this.rpc.onNotification(
				"session/update",
				(value) => {
					const update = SessionUpdate.safeParse(value);
					if (!update.success) return;
					// Work-location changes are session-scoped (the daemon uses a
					// pseudo run id), and auto-naming can land after the run ended.
					if (update.data.event.type === "work_location_changed") {
						for (const listener of this.workLocationListeners)
							listener(update.data.sessionId, update.data.event.workLocation);
						return;
					}
					const key = `${update.data.sessionId}:${update.data.runId}`;
					const queue = this.runs.get(key);
					if (!queue) {
						// A sub-agent's approvals are emitted under the child's own run
						// id, which has no stream here. Without a listener nobody ever
						// answers them and the parent run waits on the child forever.
						if (update.data.event.type === "approval_request")
							for (const listener of this.childApprovalListeners)
								listener(
									update.data.sessionId,
									update.data.runId,
									update.data.event,
								);
						// Follow-up results can land after their run's stream ended
						// (a late side answer or sub-agent report). Deliver those by
						// session instead of dropping them with the finished run.
						// A run the daemon started itself (a child chat, a queued
						// follow-up, a parent's wake) announces itself here; the host
						// can follow it so an open chat shows it live.
						if (
							update.data.event.type === "run_started" ||
							update.data.event.type === "message_started"
						)
							for (const listener of this.unfollowedRunListeners)
								listener(update.data.sessionId, update.data.runId);
						if (LATE_SESSION_EVENTS.has(update.data.event.type))
							for (const listener of this.lateEventListeners)
								listener(
									update.data.sessionId,
									update.data.runId,
									update.data.event,
								);
						return;
					}
					if (queue.pushSequenced(update.data.sequence, update.data.event)) {
						this.runs.delete(key);
					}
				},
			);
			return this.rpc.request("initialize", params);
		})();
		try {
			return await this.initialized;
		} catch (error) {
			this.initialized = undefined;
			throw error;
		}
	}

	async listHarnesses(
		scopes: Partial<
			Record<"team" | "user" | "workspace" | "chat", string>
		> = {},
	): Promise<Array<HarnessRegistration & { selected: boolean }>> {
		await this.initialize();
		return this.rpc.request("harness/list", scopes);
	}

	async getHarnessCapabilities(harnessId: string): Promise<unknown> {
		await this.initialize();
		return this.rpc.request("harness/capabilities", { harnessId });
	}

	async registerHarness(
		registration: ScopedHarnessRegistration,
	): Promise<ScopedHarnessRegistration> {
		await this.initialize();
		return this.rpc.request(
			"harness/register",
			ScopedHarnessRegistration.parse(registration),
		);
	}

	async selectHarness(
		selection: Omit<HarnessSelection, "selectedAt"> & { selectedAt?: string },
	): Promise<HarnessSelection> {
		await this.initialize();
		HarnessScope.parse(selection.scope);
		return this.rpc.request("harness/select", selection);
	}

	async testHarness(
		harnessId: string,
		scopes: Partial<
			Record<"team" | "user" | "workspace" | "chat", string>
		> = {},
	): Promise<unknown> {
		await this.initialize();
		return this.rpc.request("harness/test", { harnessId, scopes });
	}

	async removeHarness(input: {
		scope: "team" | "user" | "workspace" | "chat";
		scopeId: string;
		harnessId: string;
	}): Promise<{ removed: boolean }> {
		await this.initialize();
		HarnessScope.parse(input.scope);
		return this.rpc.request("harness/remove", input);
	}

	async prompt(params: PromptParams): Promise<RunHandle> {
		await this.initialize();
		const runId = params.runId ?? randomUUID();
		const clientMessageId = params.clientMessageId ?? runId;
		const key = `${params.sessionId}:${runId}`;
		const events = new EventQueue();
		this.runs.set(key, events);
		let effectiveRunId = runId;
		let queued = false;
		let worktreePath: string | undefined;
		let routing:
			| Pick<RunHandle, "route" | "subagentId" | "taskTitle" | "routeReason">
			| undefined;
		let workLocation: WorkLocation | undefined;
		try {
			const accepted = await this.rpc.request<{
				runId?: string;
				duplicate?: boolean;
				status?: import("@hitchquill/protocol").RunStatus;
				queued?: boolean;
				worktreePath?: string;
				route?: import("@hitchquill/protocol").FollowUpRoute;
				reason?: string;
				subagentId?: string;
				taskTitle?: string;
				workLocation?: unknown;
			}>("session/prompt", {
				...params,
				runId,
				clientMessageId,
			});
			if (accepted.runId && accepted.runId !== runId) {
				this.runs.delete(key);
				effectiveRunId = accepted.runId;
				this.runs.set(`${params.sessionId}:${effectiveRunId}`, events);
			}
			queued = Boolean(accepted.queued);
			worktreePath = accepted.worktreePath;
			if (accepted.route) {
				routing = {
					route: accepted.route,
					...(accepted.reason ? { routeReason: accepted.reason } : {}),
					...(accepted.subagentId ? { subagentId: accepted.subagentId } : {}),
					...(accepted.taskTitle ? { taskTitle: accepted.taskTitle } : {}),
				};
				// Nothing will ever stream on a sub-agent / side-question
				// follow-up's own run id.
				if (
					accepted.route === "subagent" ||
					accepted.route === "side_question"
				) {
					this.runs.delete(`${params.sessionId}:${effectiveRunId}`);
					events.end();
				}
			}
			const parsedLocation = WorkLocation.safeParse(accepted.workLocation);
			if (parsedLocation.success) {
				workLocation = parsedLocation.data;
				worktreePath ??= parsedLocation.data.path;
			}
			if (
				accepted.duplicate &&
				accepted.status &&
				["completed", "cancelled", "failed", "interrupted"].includes(
					accepted.status,
				)
			) {
				events.push(
					accepted.status === "completed"
						? { type: "done" }
						: {
								type: "error",
								message: `existing run is ${accepted.status}`,
								cancelled: accepted.status === "cancelled",
							},
				);
			}
		} catch (error) {
			this.runs.delete(key);
			events.end();
			throw error;
		}
		return {
			sessionId: params.sessionId,
			runId: effectiveRunId,
			events,
			queued,
			worktreePath,
			...routing,
			workLocation,
			cancel: async () => {
				await this.rpc.request("session/cancel", {
					sessionId: params.sessionId,
					runId: effectiveRunId,
				});
			},
		};
	}

	setSessionPermissionMode(
		sessionId: string,
		permissionMode: PromptParams["permissionMode"],
	): Promise<{ accepted: boolean; updatedRuns: number }> {
		return this.rpc.request(
			"session/permissionMode",
			SessionPermissionModeParams.parse({ sessionId, permissionMode }),
		);
	}

	listSteeringQueue(
		params: Parameters<typeof SteeringListParams.parse>[0],
	): Promise<import("@hitchquill/protocol").SteeringMessage[]> {
		return this.rpc.request(
			"session/steering/list",
			SteeringListParams.parse(params),
		);
	}

	wakeSession(
		params: Parameters<typeof SessionWakeParams.parse>[0],
	): Promise<{ queued: boolean }> {
		return this.rpc.request("session/wake", SessionWakeParams.parse(params));
	}

	removeSteeringMessage(
		params: Parameters<typeof SteeringRemoveParams.parse>[0],
	): Promise<{ removed: boolean }> {
		return this.rpc.request(
			"session/steering/remove",
			SteeringRemoveParams.parse(params),
		);
	}

	updateSteeringMessage(
		params: Parameters<typeof SteeringUpdateParams.parse>[0],
	): Promise<import("@hitchquill/protocol").SteeringMessage> {
		return this.rpc.request(
			"session/steering/update",
			SteeringUpdateParams.parse(params),
		);
	}

	/** Stop the step the chat's run is in, so it reads its note now.
	 * `interrupted` is false when no step was running (the note is then read at
	 * the next step anyway). */
	interruptSteering(
		params: Parameters<typeof SteeringInterruptParams.parse>[0],
	): Promise<{ interrupted: boolean }> {
		return this.rpc.request(
			"session/steering/interrupt",
			SteeringInterruptParams.parse(params),
		);
	}

	/** End the wait the chat's run is in; the run carries on. `ended` is false
	 * when it was not waiting. */
	endWait(
		params: Parameters<typeof SessionEndWaitParams.parse>[0],
	): Promise<{ ended: boolean }> {
		return this.rpc.request(
			"session/endWait",
			SessionEndWaitParams.parse(params),
		);
	}

	reorderSteeringMessage(
		params: Parameters<typeof SteeringReorderParams.parse>[0],
	): Promise<import("@hitchquill/protocol").SteeringMessage[]> {
		return this.rpc.request(
			"session/steering/reorder",
			SteeringReorderParams.parse(params),
		);
	}

	/** Memory, running chats and recent failed runs, for the health panel. */
	daemonHealth(): Promise<DaemonHealthSnapshot> {
		return this.rpc.request("daemon/health", {}, { timeoutMs: 5_000 });
	}

	/** Whether the chat has a run going, without reading the chat. */
	sessionActivity(
		sessionId: string,
	): Promise<{ active: boolean; runningHere?: boolean }> {
		return this.rpc.request(
			"session/activity",
			{ sessionId },
			{ timeoutMs: 5_000 },
		);
	}

	interruptNow(
		sessionId: string,
		runId?: string,
		options: { force?: boolean } = {},
	): Promise<{ cancelled: boolean }> {
		// Stop is an interactive control. Never leave the composer in an
		// unbounded "Interrupting" state when the daemon socket is gone.
		return this.rpc.request(
			"session/cancel",
			{ sessionId, runId, ...(options.force ? { force: true } : {}) },
			{ timeoutMs: 5_000 },
		);
	}

	setSubagentModelPolicy(
		policy: import("@hitchquill/protocol").SubagentModelPolicy,
	): Promise<{ applied: boolean }> {
		return this.rpc.request(
			"config/subagentModelPolicy",
			SubagentModelPolicy.parse(policy),
		);
	}

	/** Changes how the daemon picks a model for unchosen turns, in place. */
	setModelRouting(
		config: import("@hitchquill/protocol").ModelRoutingConfig,
	): Promise<{ applied: boolean }> {
		return this.rpc.request(
			"config/modelRouting",
			ModelRoutingConfig.parse(config),
		);
	}

	/** Which category a sample request sorts into and which models would do
	 * it, for "Try a request" in Configure Auto. Runs nothing. */
	testAutoRouting(
		prompt: string,
	): Promise<import("@hitchquill/protocol").AutoRoutingTestResult> {
		return this.rpc.request(
			"config/autoRouting/test",
			AutoRoutingTestParams.parse({ prompt }),
			{ timeoutMs: 20_000 },
		);
	}

	/** Applies settings a running daemon reads per turn (utility model, cost
	 * limits, ...). Never ends an active chat. */
	setRuntimeConfig(
		config: import("@hitchquill/protocol").RuntimeConfig,
	): Promise<{ applied: boolean }> {
		return this.rpc.request("config/runtime", RuntimeConfig.parse(config));
	}

	getSession(sessionId: string): Promise<Session | undefined> {
		return this.rpc.request("session/get", { sessionId });
	}

	/** What chats deleted from this workspace spent (their runs' usage only). */
	getUsageLedger(): Promise<{
		entries: import("@hitchquill/protocol").UsageLedgerEntry[];
	}> {
		return this.rpc.request("usage/ledger", {});
	}

	/** What the server counts for the signed-in person over a period. */
	getServerUsage(
		params: import("@hitchquill/protocol").ServerUsageParams = {},
	): Promise<import("@hitchquill/protocol").ServerUsageResult> {
		return this.rpc.request("usage/server", params, { timeoutMs: 12_000 });
	}

	getSessionHistoryPage(
		params: import("@hitchquill/protocol").SessionHistoryPageParams,
	): Promise<import("@hitchquill/protocol").SessionHistoryPageResult> {
		return this.rpc.request("session/history-page", params);
	}

	async getRun(runId: string): Promise<RunProjection | null> {
		return RunGetResult.parse(
			await this.rpc.request("run/get", RunGetParams.parse({ runId })),
		);
	}

	listRuns(
		params: Parameters<typeof RunListParams.parse>[0] = {},
	): Promise<RunProjection[]> {
		return this.rpc.request("run/list", RunListParams.parse(params));
	}

	async getRunEvents(
		params: Parameters<typeof RunEventsParams.parse>[0],
	): Promise<{
		events: RunLifecycleEvent[];
		cursor: number;
		nextCursor: number;
		hasMore: boolean;
		gap: { expected: number; actual: number } | null;
	}> {
		return RunEventsResult.parse(
			await this.rpc.request("run/events", RunEventsParams.parse(params)),
		);
	}

	createSession(
		params: Parameters<typeof SessionCreateParams.parse>[0] = {},
	): Promise<Session> {
		return this.rpc.request(
			"session/create",
			SessionCreateParams.parse(params),
		);
	}

	listSessions(
		params: Parameters<typeof SessionListParams.parse>[0] = {},
	): Promise<Session[]> {
		return this.rpc.request("session/list", SessionListParams.parse(params));
	}

	listSessionSummaries(
		params: Parameters<typeof SessionListParams.parse>[0] = {},
	): Promise<
		Array<{
			id: string;
			title: string;
			createdAt: string;
			updatedAt: string;
			/** Its newest message or run start or end (newer daemons). */
			activityAt?: string;
			/** Its saved runs include one that has not finished. */
			isRunning: boolean;
			/** This daemon is running a turn of it now (newer daemons). A saved
			 * run can say "running" without it: copied mid-turn, or left by a
			 * stop. */
			runningHere?: boolean;
			parentSessionId?: string;
			sideChat?: boolean;
		}>
	> {
		return this.rpc.request(
			"session/list-summaries",
			SessionListParams.parse(params),
		);
	}

	searchSessions(
		params: Parameters<typeof SessionSearchParams.parse>[0],
	): Promise<Session[]> {
		return this.rpc.request(
			"session/search",
			SessionSearchParams.parse(params),
		);
	}

	renameSession(
		params: Parameters<typeof SessionRenameParams.parse>[0],
	): Promise<Session> {
		return this.rpc.request(
			"session/rename",
			SessionRenameParams.parse(params),
		);
	}

	/** Subscribe to `work_location_changed` events for any session. */
	onWorkLocationChanged(
		listener: (sessionId: string, workLocation: WorkLocation | null) => void,
	): () => void {
		this.workLocationListeners.add(listener);
		return () => this.workLocationListeners.delete(listener);
	}

	async getWorkLocation(
		params: Parameters<typeof SessionWorkLocationGetParams.parse>[0],
	): Promise<SessionWorkLocationResult> {
		return SessionWorkLocationResult.parse(
			await this.rpc.request(
				"session/workLocation/get",
				SessionWorkLocationGetParams.parse(params),
			),
		);
	}

	async setWorkLocation(
		params: Parameters<typeof SessionWorkLocationSetParams.parse>[0],
	): Promise<SessionWorkLocationResult> {
		return SessionWorkLocationResult.parse(
			await this.rpc.request(
				"session/workLocation/set",
				SessionWorkLocationSetParams.parse(params),
			),
		);
	}

	async renameWorkLocation(
		params: Parameters<typeof SessionWorkLocationRenameParams.parse>[0],
	): Promise<SessionWorkLocationResult> {
		return SessionWorkLocationResult.parse(
			await this.rpc.request(
				"session/workLocation/rename",
				SessionWorkLocationRenameParams.parse(params),
			),
		);
	}

	async listWorkLocations(
		params: Parameters<typeof SessionWorkLocationListParams.parse>[0] = {},
	): Promise<SessionWorkLocationListResult> {
		return SessionWorkLocationListResult.parse(
			await this.rpc.request(
				"session/workLocation/list",
				SessionWorkLocationListParams.parse(params),
			),
		);
	}

	generateTitle(
		params: Parameters<typeof GenerateTitleParams.parse>[0],
	): Promise<GenerateTitleResult> {
		return this.rpc.request("session/title", GenerateTitleParams.parse(params));
	}

	suggestChatFolder(
		params: Parameters<typeof SuggestChatFolderParams.parse>[0],
	): Promise<SuggestChatFolderResult> {
		return this.rpc.request(
			"session/folderSuggestion",
			SuggestChatFolderParams.parse(params),
		);
	}

	orchestrationCost(
		params: Parameters<typeof OrchestrationCostParams.parse>[0],
	): Promise<OrchestrationCostResult> {
		return this.rpc.request(
			"orchestration/cost",
			OrchestrationCostParams.parse(params),
		);
	}

	/** Stops an orchestration for good: ends every run, saves each step's work
	 * as a commit on its branch, and marks the orchestration cancelled. */
	orchestrationStop(
		params: Parameters<typeof OrchestrationStopParams.parse>[0],
	): Promise<OrchestrationStopResult> {
		return this.rpc.request(
			"orchestration/stop",
			OrchestrationStopParams.parse(params),
		);
	}

	/** Accepts a partial or blocked step as done, or sends it back to finish. */
	orchestrationStep(
		params: Parameters<typeof OrchestrationStepParams.parse>[0],
	): Promise<{ ok: true }> {
		return this.rpc.request(
			"orchestration/step",
			OrchestrationStepParams.parse(params),
		);
	}

	suggestNextPrompt(
		params: Parameters<typeof SuggestNextPromptParams.parse>[0],
	): Promise<SuggestNextPromptResult> {
		return this.rpc.request(
			"session/nextPrompt",
			SuggestNextPromptParams.parse(params),
		);
	}

	generateSummary(
		params: Parameters<typeof GenerateSummaryParams.parse>[0],
	): Promise<GenerateSummaryResult> {
		return this.rpc.request(
			"session/summary",
			GenerateSummaryParams.parse(params),
		);
	}

	/** Saves a chat's rolling summary in the daemon, where the agent can read it. */
	setSessionSummary(
		params: Parameters<typeof SessionSetSummaryParams.parse>[0],
	): Promise<{ stored: boolean }> {
		return this.rpc.request(
			"session/set-summary",
			SessionSetSummaryParams.parse(params),
		);
	}

	listSkills(): Promise<SkillListResult> {
		return this.rpc.request("skill/list", {});
	}

	warmHarness(sessionId: string): Promise<{ accepted: boolean }> {
		return this.rpc.request("harness/warm", { sessionId });
	}

	coolDownHarness(sessionId: string): Promise<{ accepted: boolean }> {
		return this.rpc.request("harness/coolDown", { sessionId });
	}

	readSkill(
		params: Parameters<typeof SkillReadParams.parse>[0],
	): Promise<SkillReadResult> {
		return this.rpc.request("skill/read", SkillReadParams.parse(params));
	}

	setSkillState(
		params: Parameters<typeof SkillStateParams.parse>[0],
	): Promise<SkillListResult["skills"][number]> {
		return this.rpc.request("skill/state", SkillStateParams.parse(params));
	}

	createSkill(
		params: Parameters<typeof SkillCreateParams.parse>[0],
	): Promise<SkillListResult["skills"][number]> {
		return this.rpc.request("skill/create", SkillCreateParams.parse(params));
	}

	deleteSession(
		params: Parameters<typeof SessionDeleteParams.parse>[0],
	): Promise<{ deleted: number }> {
		return this.rpc.request(
			"session/delete",
			SessionDeleteParams.parse(params),
		);
	}

	forkSession(
		params: Parameters<typeof SessionForkParams.parse>[0],
	): Promise<Session> {
		return this.rpc.request("session/fork", SessionForkParams.parse(params));
	}

	/** A chat exported from another HitchQuill (`exportSession`, json), as a
	 * new chat in this daemon. */
	async importSession(params: {
		session?: string;
		uploadId?: string;
		title?: string;
	}): Promise<Session> {
		return this.rpc.request(
			"session/import",
			SessionImportParams.parse(await this.uploaded(params)),
		);
	}

	/** Another place's newer copy of this chat replaces its history here. */
	async syncSession(params: {
		sessionId: string;
		session?: string;
		uploadId?: string;
		create?: boolean;
	}): Promise<Session> {
		return this.rpc.request(
			"session/sync",
			SessionSyncParams.parse(await this.uploaded(params)),
		);
	}

	/** A big chat goes to the daemon in parts first (`session/upload`): in one
	 * message it is more than the daemon takes. A small one goes as it is. */
	private async uploaded<T extends { session?: string; uploadId?: string }>(
		params: T,
	): Promise<T> {
		const session = params.session;
		if (session === undefined || session.length <= EXPORT_PART_CHARS)
			return params;
		let uploadId: string | undefined;
		for (let start = 0; start < session.length; ) {
			let end = Math.min(start + EXPORT_PART_CHARS, session.length);
			// Never split a character made of two UTF-16 units across parts.
			const last = session.charCodeAt(end - 1);
			if (end < session.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
			const answer = SessionUploadResult.parse(
				await this.rpc.request<unknown>("session/upload", {
					...(uploadId ? { uploadId } : {}),
					part: session.slice(start, end),
				}),
			);
			uploadId = answer.uploadId;
			start = end;
		}
		const { session: _whole, ...rest } = params;
		return { ...rest, uploadId } as T;
	}

	/** Truncate the chat in place to just before `toMessageId` (optionally
	 * restoring the code the dropped turns changed). */
	rewindSession(
		params: Parameters<typeof SessionRewindParams.parse>[0],
	): Promise<SessionRewindResult> {
		return this.rpc.request(
			"session/rewind",
			SessionRewindParams.parse(params),
		);
	}

	compactSession(sessionId: string): Promise<SessionCompactResult> {
		return this.rpc.request(
			"session/compact",
			SessionCompactParams.parse({ sessionId }),
		);
	}

	/** Side answers, sub-agent reports and route changes that arrive after
	 * their run's stream ended (no live RunHandle). Returns an unsubscribe. */
	onLateSessionEvent(
		listener: (sessionId: string, runId: string, event: AgentEvent) => void,
	): () => void {
		this.lateEventListeners.add(listener);
		return () => this.lateEventListeners.delete(listener);
	}

	/** A session run starts that this client did not start and has no stream
	 * for (the daemon began it: ChatTask child or message, a queued follow-up,
	 * a parent's wake). Call `followRun` to receive it. Returns an unsubscribe. */
	onUnfollowedRunStart(
		listener: (sessionId: string, runId: string) => void,
	): () => void {
		this.unfollowedRunListeners.add(listener);
		return () => this.unfollowedRunListeners.delete(listener);
	}

	/** Approval requests raised by sub-agents (their run id is not the
	 * parent's, so they never reach the parent's RunHandle). Answer them with
	 * `decideApproval` using the run id passed here. Returns an unsubscribe. */
	onChildApprovalRequest(
		listener: (
			sessionId: string,
			runId: string,
			event: Extract<AgentEvent, { type: "approval_request" }>,
		) => void,
	): () => void {
		this.childApprovalListeners.add(listener);
		return () => this.childApprovalListeners.delete(listener);
	}

	/** Move a follow-up sent with delivery "auto" to another route (undoing
	 * the earlier one when it has not taken effect yet). */
	rerouteFollowUp(
		params: Parameters<typeof FollowUpRerouteParams.parse>[0],
	): Promise<FollowUpRerouteResult> {
		return this.rpc.request(
			"followup/reroute",
			FollowUpRerouteParams.parse(params),
		);
	}

	/** Approve (continues the same run in agent mode) or reject a plan. */
	decidePlan(
		params: Parameters<typeof PlanDecisionParams.parse>[0],
	): Promise<{ accepted: boolean; runId: string }> {
		return this.rpc.request("plan/decide", PlanDecisionParams.parse(params));
	}

	suggestCommitMessage(
		params: Parameters<typeof GitCommitSuggestParams.parse>[0],
	): Promise<GitCommitSuggestResult> {
		return this.rpc.request(
			"git/commit/suggest",
			GitCommitSuggestParams.parse(params),
		);
	}

	runReview(
		params: Parameters<typeof ReviewRunParams.parse>[0] = {},
	): Promise<ReviewRunResult> {
		return this.rpc.request(
			"review/run",
			ReviewRunParams.parse(params),
			// A model review of a large diff can take minutes.
			{ timeoutMs: 240_000 },
		);
	}

	async resumeSession(
		params: Parameters<typeof SessionResumeParams.parse>[0],
	): Promise<RunHandle> {
		await this.initialize();
		const parsed = SessionResumeParams.parse(params);
		const runId = parsed.newRunId ?? randomUUID();
		const key = `${parsed.sessionId}:${runId}`;
		const events = new EventQueue();
		this.runs.set(key, events);
		try {
			await this.rpc.request("session/resume", {
				...parsed,
				newRunId: runId,
			});
		} catch (error) {
			this.runs.delete(key);
			events.end();
			throw error;
		}
		return {
			sessionId: parsed.sessionId,
			runId,
			events,
			queued: false,
			cancel: () =>
				this.rpc.request("session/cancel", {
					sessionId: parsed.sessionId,
					runId,
				}),
		};
	}

	async followRun(params: {
		sessionId: string;
		runId: string;
		cursor?: number;
	}): Promise<RunHandle> {
		await this.initialize();
		const key = `${params.sessionId}:${params.runId}`;
		const events = new EventQueue(params.cursor ?? 0);
		this.runs.set(key, events);
		let cursor = params.cursor ?? 0;
		try {
			while (true) {
				const page = SessionEventsResult.parse(
					await this.rpc.request(
						"session/events",
						SessionEventsParams.parse({
							sessionId: params.sessionId,
							runId: params.runId,
							cursor,
							limit: 1_000,
						}),
					),
				);
				for (const update of page.events) {
					events.pushSequenced(update.sequence, update.event);
				}
				cursor = page.nextCursor;
				if (page.complete || page.events.length < 1_000) break;
			}
		} catch (error) {
			this.runs.delete(key);
			events.end();
			throw error;
		}
		return {
			sessionId: params.sessionId,
			runId: params.runId,
			events,
			queued: false,
			cancel: () =>
				this.rpc.request("session/cancel", {
					sessionId: params.sessionId,
					runId: params.runId,
				}),
		};
	}

	/** A chat's export, read in parts: a big chat (tens of megabytes) in one
	 * reply is more than the daemon sends at once. A daemon from before parts
	 * answers the first request with the whole export. */
	async exportSession(
		params: Parameters<typeof SessionExportParams.parse>[0],
	): Promise<import("@hitchquill/protocol").SessionExportResult> {
		const request = SessionExportParams.parse({
			limit: EXPORT_PART_CHARS,
			...(params as Record<string, unknown>),
		});
		const first = SessionExportResult.parse(
			await this.rpc.request<unknown>("session/export", request),
		);
		if (first.next === undefined || !first.exportId) return first;
		const parts = [first.content];
		let next: number | undefined = first.next;
		while (next !== undefined) {
			const part = SessionExportResult.parse(
				await this.rpc.request<unknown>("session/export", {
					...request,
					exportId: first.exportId,
					offset: next,
				}),
			);
			if (part.next !== undefined && part.next <= next)
				throw new Error("the chat's export did not move on to its next part");
			parts.push(part.content);
			next = part.next;
		}
		const { exportId: _id, next: _next, ...rest } = first;
		return { ...rest, content: parts.join("") };
	}

	async listProviderModels(
		params: ProviderModelsParams,
	): Promise<ProviderModelsResult> {
		await this.initialize();
		const result = await this.rpc.request<unknown>(
			"provider/models",
			ProviderModelsParams.parse(params),
		);
		return ProviderModelsResult.parse(result);
	}

	/** The rate table this daemon prices every cost with (empty while it
	 * loads; list rates fill the gaps), for the Library to price runs alike. */
	async usagePrices(): Promise<{ prices: UsagePrice[] }> {
		await this.initialize();
		const result = await this.rpc.request<{ prices?: unknown }>(
			"usage/prices",
			{},
		);
		return {
			prices: Array.isArray(result?.prices)
				? (result.prices as UsagePrice[])
				: [],
		};
	}

	async getProviderCapabilities(
		params: Parameters<typeof ProviderCapabilitiesParams.parse>[0],
	): Promise<import("@hitchquill/protocol").ProviderCapabilitiesResult> {
		await this.initialize();
		const result = await this.rpc.request<unknown>(
			"provider/capabilities",
			ProviderCapabilitiesParams.parse(params),
		);
		return ProviderCapabilitiesResult.parse(result);
	}

	async testProvider(params: ProviderTestParams): Promise<ProviderTestResult> {
		await this.initialize();
		const result = await this.rpc.request<unknown>(
			"provider/test",
			ProviderTestParams.parse(params),
		);
		return ProviderTestResult.parse(result);
	}

	async searchContext(
		params: Parameters<typeof ContextSearchParams.parse>[0],
	): Promise<ContextResult> {
		await this.initialize();
		const result = await this.rpc.request<unknown>(
			"context/search",
			ContextSearchParams.parse(params),
		);
		return ContextResult.parse(result);
	}

	async resolveContext(
		params: Parameters<typeof ContextResolveParams.parse>[0],
	): Promise<ContextResult> {
		await this.initialize();
		const result = await this.rpc.request<unknown>(
			"context/resolve",
			ContextResolveParams.parse(params),
		);
		return ContextResult.parse(result);
	}

	async getContextUsage(
		params: Parameters<typeof ContextLimitsGetParams.parse>[0] = {},
	): Promise<import("@hitchquill/protocol").ContextUsage> {
		const result = await this.rpc.request<unknown>(
			"context/limits/get",
			ContextLimitsGetParams.parse(params),
		);
		return ContextUsage.parse(result);
	}

	setContextLimits(
		params: Parameters<typeof ContextLimitsSetParams.parse>[0],
	): Promise<unknown> {
		return this.rpc.request(
			"context/limits/set",
			ContextLimitsSetParams.parse(params),
		);
	}

	async previewCompaction(
		params: Parameters<typeof CompactionPreviewParams.parse>[0],
	): Promise<import("@hitchquill/protocol").CompactionRecord> {
		return CompactionRecord.parse(
			await this.rpc.request(
				"context/compaction/preview",
				CompactionPreviewParams.parse(params),
			),
		);
	}

	async editCompaction(
		params: Parameters<typeof CompactionEditParams.parse>[0],
	): Promise<import("@hitchquill/protocol").CompactionRecord> {
		return CompactionRecord.parse(
			await this.rpc.request(
				"context/compaction/edit",
				CompactionEditParams.parse(params),
			),
		);
	}

	async approveCompaction(
		params: Parameters<typeof CompactionDecisionParams.parse>[0],
	): Promise<import("@hitchquill/protocol").CompactionRecord> {
		return CompactionRecord.parse(
			await this.rpc.request(
				"context/compaction/approve",
				CompactionDecisionParams.parse(params),
			),
		);
	}

	rollbackCompaction(
		params: Parameters<typeof CompactionRollbackParams.parse>[0],
	): Promise<import("@hitchquill/protocol").CompactionRecord | undefined> {
		return this.rpc.request(
			"context/compaction/rollback",
			CompactionRollbackParams.parse(params),
		);
	}

	previewEdits(params: Parameters<typeof EditBatchParams.parse>[0]): Promise<{
		id: string;
		files: Array<Record<string, unknown>>;
	}> {
		return this.rpc.request("edit/preview", EditBatchParams.parse(params));
	}

	decideEditBatch(
		params: Parameters<typeof EditBatchDecisionParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"edit/decide",
			EditBatchDecisionParams.parse(params),
		);
	}

	listCheckpoints(): Promise<CheckpointSummary[]> {
		return this.rpc.request("checkpoint/list", CheckpointListParams.parse({}));
	}

	restoreCheckpoint(
		params: Parameters<typeof CheckpointRestoreParams.parse>[0],
	): Promise<CheckpointSummary> {
		return this.rpc.request(
			"checkpoint/restore",
			CheckpointRestoreParams.parse(params),
		);
	}

	startProcess(
		params: Parameters<typeof ProcessStartParams.parse>[0],
	): Promise<{ processId: string }> {
		return this.rpc.request("process/start", ProcessStartParams.parse(params));
	}

	cancelProcess(
		params: Parameters<typeof ProcessCancelParams.parse>[0],
	): Promise<{ cancelled: boolean }> {
		return this.rpc.request(
			"process/cancel",
			ProcessCancelParams.parse(params),
		);
	}

	writeChatProcess(
		params: Parameters<typeof ProcessInputParams.parse>[0],
	): Promise<{ written: boolean }> {
		return this.rpc.request("process/input", ProcessInputParams.parse(params));
	}

	listChatProcesses(
		params: Parameters<typeof ProcessChatListParams.parse>[0],
	): Promise<
		Array<{
			processId: string;
			requestId: string;
			runId: string;
			/** Started with runInBackground: it outlives its step. */
			background?: boolean;
			/** The command line and what it does in a few words, when recorded. */
			command?: string;
			description?: string;
			output: Array<{ stream: "stdout" | "stderr"; data: string }>;
		}>
	> {
		return this.rpc.request(
			"process/chatList",
			ProcessChatListParams.parse(params),
		);
	}

	createTerminal(
		params: Parameters<typeof TerminalCreateParams.parse>[0],
	): Promise<{ terminalId: string; reused: boolean }> {
		return this.rpc.request(
			"terminal/create",
			TerminalCreateParams.parse(params),
		);
	}

	listTerminals(
		params: Parameters<typeof TerminalListParams.parse>[0] = {},
	): Promise<Array<Record<string, unknown>>> {
		return this.rpc.request("terminal/list", TerminalListParams.parse(params));
	}

	snapshotTerminal(
		params: Parameters<typeof TerminalSnapshotParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"terminal/snapshot",
			TerminalSnapshotParams.parse(params),
		);
	}

	writeTerminal(
		params: Parameters<typeof TerminalWriteParams.parse>[0],
	): Promise<{ written: boolean }> {
		return this.rpc.request(
			"terminal/write",
			TerminalWriteParams.parse(params),
		);
	}

	resizeTerminal(
		params: Parameters<typeof TerminalResizeParams.parse>[0],
	): Promise<{ resized: boolean; columns: number; rows: number }> {
		return this.rpc.request(
			"terminal/resize",
			TerminalResizeParams.parse(params),
		);
	}

	signalTerminal(
		params: Parameters<typeof TerminalSignalParams.parse>[0],
	): Promise<{ signalled: boolean }> {
		return this.rpc.request(
			"terminal/signal",
			TerminalSignalParams.parse(params),
		);
	}

	reconnectTerminal(
		params: Parameters<typeof TerminalSnapshotParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"terminal/reconnect",
			TerminalSnapshotParams.parse(params),
		);
	}

	shareTerminal(
		params: Parameters<typeof TerminalShareParams.parse>[0],
	): Promise<{ terminalId: string; shared: true }> {
		return this.rpc.request(
			"terminal/share",
			TerminalShareParams.parse(params),
		);
	}

	restartTerminal(terminalId: string): Promise<{ terminalId: string }> {
		return this.rpc.request(
			"terminal/restart",
			TerminalIdParams.parse({ terminalId }),
		);
	}

	closeTerminal(terminalId: string): Promise<{ closed: boolean }> {
		return this.rpc.request(
			"terminal/close",
			TerminalIdParams.parse({ terminalId }),
		);
	}

	createBrowser(
		params: Parameters<typeof BrowserSessionParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"browser/create",
			BrowserSessionParams.parse(params),
		);
	}

	navigateBrowser(
		params: Parameters<typeof BrowserNavigateParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"browser/navigate",
			BrowserNavigateParams.parse(params),
		);
	}

	actionBrowser(
		params: Parameters<typeof BrowserActionParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"browser/action",
			BrowserActionParams.parse(params),
		);
	}

	inspectBrowser(
		params: Parameters<typeof BrowserInspectParams.parse>[0],
	): Promise<unknown> {
		return this.rpc.request(
			"browser/inspect",
			BrowserInspectParams.parse(params),
		);
	}

	resizeBrowser(
		params: Parameters<typeof BrowserViewportParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"browser/viewport",
			BrowserViewportParams.parse(params),
		);
	}

	takeoverBrowser(browserId: string): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"browser/takeover",
			BrowserIdParams.parse({ browserId }),
		);
	}

	returnBrowserControl(browserId: string): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"browser/return-control",
			BrowserIdParams.parse({ browserId }),
		);
	}

	captureBrowser(
		params: Parameters<typeof BrowserCaptureParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"browser/capture",
			BrowserCaptureParams.parse(params),
		);
	}

	compareBrowserArtifacts(
		params: Parameters<typeof BrowserCompareParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"browser/compare",
			BrowserCompareParams.parse(params),
		);
	}

	closeBrowser(browserId: string): Promise<{ closed: boolean }> {
		return this.rpc.request(
			"browser/close",
			BrowserIdParams.parse({ browserId }),
		);
	}

	/** Publishes (or republishes) a workspace HTML file to HitchQuill Artifacts. */
	publishArtifact(
		params: Parameters<typeof ArtifactPublishParams.parse>[0],
	): Promise<ArtifactPublishResult> {
		return this.rpc.request(
			"artifact/publish",
			ArtifactPublishParams.parse(params),
		);
	}

	/**
	 * Checks the dashboard's record against the chats saved on this computer and
	 * sends only what it lacks. `full` covers all history, not just recent weeks.
	 */
	reconcileUsage(full = false): Promise<{
		checked: number;
		differing: number;
		sent: number;
		failed: number;
		signedOut: boolean;
	}> {
		return this.rpc.request("usage/reconcile", { full });
	}

	listArtifacts(
		params: Parameters<typeof ArtifactListParams.parse>[0] = {},
	): Promise<ArtifactListResult> {
		return this.rpc.request("artifact/list", ArtifactListParams.parse(params));
	}

	deleteArtifact(id: string): Promise<ArtifactDeleteResult> {
		return this.rpc.request(
			"artifact/delete",
			ArtifactDeleteParams.parse({ id }),
		);
	}

	/** Makes an artifact public to the organization, or private again. */
	setArtifactVisibility(
		id: string,
		visibility: "private" | "org",
	): Promise<ArtifactSetVisibilityResult> {
		return this.rpc.request(
			"artifact/setVisibility",
			ArtifactSetVisibilityParams.parse({ id, visibility }),
		);
	}

	/** The versions of an artifact the owner can still go back to. */
	listArtifactVersions(id: string): Promise<ArtifactVersionsResult> {
		return this.rpc.request(
			"artifact/versions",
			ArtifactVersionsParams.parse({ id }),
		);
	}

	/** Makes a kept version the live one (what people open) without publishing. */
	setArtifactLiveVersion(
		id: string,
		version: number,
	): Promise<ArtifactSetLiveVersionResult> {
		return this.rpc.request(
			"artifact/setLiveVersion",
			ArtifactSetLiveVersionParams.parse({ id, version }),
		);
	}

	/** Starts browser sign-in; open `authorizeUrl` externally. */
	signInArtifacts(): Promise<ArtifactSignInResult> {
		return this.rpc.request("artifact/signIn", {});
	}

	signOutArtifacts(): Promise<ArtifactAuthStatus> {
		return this.rpc.request("artifact/signOut", {});
	}

	artifactAuthStatus(): Promise<ArtifactAuthStatus> {
		return this.rpc.request("artifact/status", {});
	}

	/** Updates the artifact server URL and/or restores a stored token at runtime. */
	configureArtifacts(params: {
		serverUrl?: string;
		token?: string | null;
	}): Promise<ArtifactAuthStatus> {
		return this.rpc.request("artifact/configure", params);
	}

	/**
	 * Fires when the daemon obtains, rotates or drops the artifact token. The
	 * host must persist `token` in OS secure storage (delete it when null).
	 */
	onArtifactCredentialUpdated(
		listener: (update: ArtifactCredentialUpdated) => void,
	): () => void {
		return this.rpc.onNotification("artifact/credentialUpdated", (value) =>
			listener(value as ArtifactCredentialUpdated),
		);
	}

	createCanvas(
		params: Parameters<typeof CanvasCreateParams.parse>[0],
	): Promise<{ path: string; digest: string }> {
		return this.rpc.request("canvas/create", CanvasCreateParams.parse(params));
	}

	updateCanvas(
		params: Parameters<typeof CanvasUpdateParams.parse>[0],
	): Promise<{ path: string; digest: string }> {
		return this.rpc.request("canvas/update", CanvasUpdateParams.parse(params));
	}

	getCanvas(
		params: Parameters<typeof CanvasPathParams.parse>[0],
	): Promise<{ path: string; digest: string; source: string }> {
		return this.rpc.request("canvas/get", CanvasPathParams.parse(params));
	}

	readNotebook(
		params: Parameters<typeof NotebookPathParams.parse>[0],
	): Promise<ReturnType<typeof NotebookReadResult.parse>> {
		return this.rpc
			.request("notebook/read", NotebookPathParams.parse(params))
			.then((result) => NotebookReadResult.parse(result));
	}

	editNotebook(
		params: Parameters<typeof NotebookEditParams.parse>[0],
	): Promise<ReturnType<typeof NotebookEditResult.parse>> {
		return this.rpc
			.request("notebook/edit", NotebookEditParams.parse(params))
			.then((result) => NotebookEditResult.parse(result));
	}

	executeNotebookCell(
		params: Parameters<typeof NotebookExecuteParams.parse>[0],
	): Promise<ReturnType<typeof NotebookExecuteResult.parse>> {
		return this.rpc
			.request("notebook/execute", NotebookExecuteParams.parse(params))
			.then((result) => NotebookExecuteResult.parse(result));
	}

	runImageWorkflow(
		params: Parameters<typeof ImageWorkflowParams.parse>[0],
	): Promise<import("@hitchquill/protocol").ImageWorkflowResult> {
		return this.rpc
			.request("image/workflow", ImageWorkflowParams.parse(params))
			.then((result) => ImageWorkflowResult.parse(result));
	}

	planVerification(
		params: Parameters<typeof VerificationPlanParams.parse>[0] = {},
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"verification/plan",
			VerificationPlanParams.parse(params),
		);
	}

	runVerification(
		params: Parameters<typeof VerificationRunParams.parse>[0] = {},
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"verification/run",
			VerificationRunParams.parse(params),
		);
	}

	onProcessOutput(listener: (output: ProcessOutput) => void): () => void {
		return this.rpc.onNotification("process/output", (value) =>
			listener(value as ProcessOutput),
		);
	}

	onProcessExit(listener: (result: ProcessExit) => void): () => void {
		return this.rpc.onNotification("process/exit", (value) =>
			listener(value as ProcessExit),
		);
	}

	/** Hand this daemon the Databricks refresh token another daemon rotated. */
	setDatabricksRefreshToken(refreshToken: string): Promise<{ ok: true }> {
		return this.rpc.request("databricks/setRefreshToken", { refreshToken });
	}

	/** Fires when the daemon's Databricks sign-in is missing ("required"),
	 * rejected ("expired") or the CLI profile failed ("cli"). */
	onDatabricksSignInNeeded(
		listener: (reason: "required" | "expired" | "cli") => void,
	): () => void {
		return this.rpc.onNotification("databricks/signInNeeded", (value) =>
			listener((value as { reason: "required" | "expired" | "cli" }).reason),
		);
	}

	onDatabricksOAuthRefreshTokenRotated(
		listener: (refreshToken: string) => void,
	): () => void {
		return this.rpc.onNotification(
			"databricks/oauthRefreshTokenRotated",
			(value) => listener((value as { refreshToken: string }).refreshToken),
		);
	}

	discoverTests(
		params: Parameters<typeof TestDiscoverParams.parse>[0] = {},
	): Promise<Array<Record<string, unknown>>> {
		return this.rpc.request("test/discover", TestDiscoverParams.parse(params));
	}

	runTests(
		params: Parameters<typeof TestRunParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request("test/run", TestRunParams.parse(params));
	}

	registerMcp(
		params: Parameters<typeof McpRegistration.parse>[0],
	): Promise<{ registered: boolean; reused?: boolean; id: string }> {
		return this.rpc.request("mcp/register", McpRegistration.parse(params));
	}

	setMcpToken(params: {
		id: string;
		token: string;
	}): Promise<{ configured: boolean }> {
		return this.rpc.request("mcp/set-token", params);
	}

	listMcp(): Promise<Array<Record<string, unknown>>> {
		return this.rpc.request("mcp/list", {});
	}

	discoverMcp(
		params: Parameters<typeof McpIdParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request("mcp/discover", McpIdParams.parse(params));
	}

	setMcpState(
		params: Parameters<typeof McpStateParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request("mcp/state", McpStateParams.parse(params));
	}

	removeMcp(
		params: Parameters<typeof McpIdParams.parse>[0],
	): Promise<{ removed: boolean }> {
		return this.rpc.request("mcp/remove", McpIdParams.parse(params));
	}

	callMcpTool(
		params: Parameters<typeof McpCallParams.parse>[0],
	): Promise<unknown> {
		return this.rpc.request("mcp/call", McpCallParams.parse(params));
	}

	callMcpCapability(
		params: Parameters<typeof McpCapabilityCallParams.parse>[0],
	): Promise<unknown> {
		return this.rpc.request(
			"mcp/capability",
			McpCapabilityCallParams.parse(params),
		);
	}

	listPlugins(): Promise<Array<Record<string, unknown>>> {
		return this.rpc.request("plugin/list", {});
	}

	listMarketplaces(): Promise<Array<Record<string, unknown>>> {
		return this.rpc.request("marketplace/list", {});
	}

	syncMarketplaces(): Promise<Array<Record<string, unknown>>> {
		return this.rpc.request("marketplace/sync", {});
	}

	installPlugin(
		params: Parameters<typeof PluginInstallParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"plugin/install",
			PluginInstallParams.parse(params),
		);
	}

	setPluginState(
		params: Parameters<typeof PluginStateParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request("plugin/state", PluginStateParams.parse(params));
	}

	rollbackPlugin(
		params: Parameters<typeof PluginRollbackParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"plugin/rollback",
			PluginRollbackParams.parse(params),
		);
	}

	removePlugin(
		params: Parameters<typeof PluginIdParams.parse>[0],
	): Promise<{ removed: boolean }> {
		return this.rpc.request("plugin/remove", PluginIdParams.parse(params));
	}

	createWorktree(
		params: Parameters<typeof WorktreeCreateParams.parse>[0],
	): Promise<{ path: string }> {
		return this.rpc.request(
			"worktree/create",
			WorktreeCreateParams.parse(params),
		);
	}

	removeWorktree(
		params: Parameters<typeof WorktreeRemoveParams.parse>[0],
	): Promise<{ removed: boolean }> {
		return this.rpc.request(
			"worktree/remove",
			WorktreeRemoveParams.parse(params),
		);
	}

	worktreeStatus(
		params: Parameters<typeof WorktreeStatusParams.parse>[0],
	): Promise<{ path: string; clean: boolean; output: string }> {
		return this.rpc.request(
			"worktree/status",
			WorktreeStatusParams.parse(params),
		);
	}

	tidyWorktrees(
		params: Parameters<typeof WorktreeTidyParams.parse>[0] = {},
	): Promise<{ removed: number; kept: number }> {
		return this.rpc.request("worktree/tidy", WorktreeTidyParams.parse(params));
	}

	listWorktrees(): Promise<Array<Record<string, unknown>>> {
		return this.rpc.request("worktree/list", {});
	}

	gitWorkspaceStatus(
		params: Parameters<typeof GitWorkspaceStatusParams.parse>[0] = {},
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"git/workspace/status",
			GitWorkspaceStatusParams.parse(params),
		);
	}

	prepareGitBranch(
		params: Parameters<typeof GitBranchPrepareParams.parse>[0],
	): Promise<GitMutationProposal> {
		return this.rpc.request(
			"git/branch/prepare",
			GitBranchPrepareParams.parse(params),
		);
	}

	prepareGitWorktree(
		params: Parameters<typeof GitWorktreePrepareParams.parse>[0],
	): Promise<GitMutationProposal> {
		return this.rpc.request(
			"git/worktree/prepare",
			GitWorktreePrepareParams.parse(params),
		);
	}

	prepareGitCommit(
		params: Parameters<typeof GitCommitPrepareParams.parse>[0],
	): Promise<GitMutationProposal> {
		return this.rpc.request(
			"git/commit/prepare",
			GitCommitPrepareParams.parse(params),
		);
	}

	prepareGitPush(
		params: Parameters<typeof GitPushPrepareParams.parse>[0] = {},
	): Promise<GitMutationProposal> {
		return this.rpc.request(
			"git/push/prepare",
			GitPushPrepareParams.parse(params),
		);
	}

	/** Rebase the checked-out branch and force-push it with a lease. Confirm and
	 * execute the returned proposal like any other Git mutation. */
	prepareGitRebasePush(
		params: Parameters<typeof GitRebasePushPrepareParams.parse>[0] = {},
	): Promise<GitMutationProposal> {
		return this.rpc.request(
			"git/rebase-push/prepare",
			GitRebasePushPrepareParams.parse(params),
		);
	}

	confirmGitMutation(
		params: Parameters<typeof GitMutationConfirmParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"git/mutation/confirm",
			GitMutationConfirmParams.parse(params),
		);
	}

	executeGitMutation(
		params: Parameters<typeof GitMutationExecuteParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"git/mutation/execute",
			GitMutationExecuteParams.parse(params),
		);
	}

	createGitLabMergeRequest(
		params: Parameters<typeof GitLabMergeRequestCreateParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"gitlab/merge-request/create",
			GitLabMergeRequestCreateParams.parse(params),
		);
	}

	findGitLabMergeRequest(
		params: Parameters<typeof GitLabMergeRequestFindParams.parse>[0],
	): Promise<{
		mergeRequest: { web_url?: string; iid?: number; title?: string } | null;
	}> {
		return this.rpc.request(
			"gitlab/merge-request/find",
			GitLabMergeRequestFindParams.parse(params),
		);
	}

	gitLabPipelineStatus(
		params: Parameters<typeof GitLabPipelineParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"gitlab/pipeline/status",
			GitLabPipelineParams.parse(params),
		);
	}

	gitLabJobTrace(
		params: Parameters<typeof GitLabJobTraceParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"gitlab/job/trace",
			GitLabJobTraceParams.parse(params),
		);
	}

	retryGitLabJob(
		params: Parameters<typeof GitLabJobRetryParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"gitlab/job/retry",
			GitLabJobRetryParams.parse(params),
		);
	}

	inspectWorktreeIntegration(
		params: Parameters<typeof WorktreeIntegrationInspectParams.parse>[0],
	): Promise<WorktreeIntegrationProposal> {
		return this.rpc.request(
			"worktree/integration/inspect",
			WorktreeIntegrationInspectParams.parse(params),
		);
	}

	decideWorktreeIntegration(
		params: Parameters<typeof WorktreeIntegrationDecideParams.parse>[0],
	): Promise<{
		decision: string;
		changed: boolean;
		checkpointId?: string;
		checkpointRef?: string;
		path?: string;
	}> {
		return this.rpc.request(
			"worktree/integration/decide",
			WorktreeIntegrationDecideParams.parse(params),
		);
	}

	listSubagentDefinitions(): Promise<
		import("@hitchquill/protocol").SubagentDefinition[]
	> {
		return this.rpc.request("subagent/definitions", {});
	}

	listCustomAgents(): Promise<Record<string, unknown>> {
		return this.rpc.request("custom-agent/list", {});
	}

	validateCustomAgent(
		params: Parameters<typeof CustomAgentValidateParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"custom-agent/validate",
			CustomAgentValidateParams.parse(params),
		);
	}

	saveCustomAgent(
		params: Parameters<typeof CustomAgentSaveParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"custom-agent/save",
			CustomAgentSaveParams.parse(params),
		);
	}

	duplicateCustomAgent(
		params: Parameters<typeof CustomAgentDuplicateParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"custom-agent/duplicate",
			CustomAgentDuplicateParams.parse(params),
		);
	}

	startSubagent(
		params: Parameters<typeof SubagentStartParams.parse>[0],
	): Promise<{ run: Record<string, unknown>; duplicate: boolean }> {
		return this.rpc.request(
			"subagent/start",
			SubagentStartParams.parse(params),
		);
	}

	listSubagents(
		params: Parameters<typeof SubagentListParams.parse>[0] = {},
	): Promise<Array<Record<string, unknown>>> {
		return this.rpc.request("subagent/list", SubagentListParams.parse(params));
	}

	getSubagent(
		params: Parameters<typeof SubagentIdParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request("subagent/get", SubagentIdParams.parse(params));
	}

	cancelSubagent(
		params: Parameters<typeof SubagentIdParams.parse>[0],
	): Promise<{ cancelled: boolean }> {
		return this.rpc.request("subagent/cancel", SubagentIdParams.parse(params));
	}

	messageSubagent(
		params: Parameters<typeof SubagentMessageParams.parse>[0],
	): Promise<{ queued: boolean }> {
		return this.rpc.request(
			"subagent/message",
			SubagentMessageParams.parse(params),
		);
	}

	getSubagentEvents(
		params: Parameters<typeof SubagentEventsParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"subagent/events",
			SubagentEventsParams.parse(params),
		);
	}

	spawnTask(
		params: Parameters<typeof TaskSpawnParams.parse>[0],
	): Promise<{ task: Record<string, unknown> }> {
		return this.rpc.request("task/spawn", TaskSpawnParams.parse(params));
	}

	getTaskStatus(
		params: Parameters<typeof TaskStatusParams.parse>[0],
	): Promise<{ task: Record<string, unknown> }> {
		return this.rpc.request("task/status", TaskStatusParams.parse(params));
	}

	cancelTask(
		params: Parameters<typeof TaskCancelParams.parse>[0],
	): Promise<{ cancelled: boolean }> {
		return this.rpc.request("task/cancel", TaskCancelParams.parse(params));
	}

	retryTask(
		params: Parameters<typeof TaskStatusParams.parse>[0],
	): Promise<{ retried: boolean; task: Record<string, unknown> }> {
		return this.rpc.request("task/retry", TaskStatusParams.parse(params));
	}

	getTaskResult(params: Parameters<typeof TaskResultParams.parse>[0]): Promise<{
		taskId: string;
		status: string;
		result?: string;
		error?: string;
	}> {
		return this.rpc.request("task/result", TaskResultParams.parse(params));
	}

	listTasks(
		params: Parameters<typeof SubagentListParams.parse>[0] = {},
	): Promise<{ tasks: Array<Record<string, unknown>> }> {
		return this.rpc.request("task/list", SubagentListParams.parse(params));
	}

	async completeInline(
		params: Parameters<typeof CompletionParams.parse>[0],
		options: { signal?: AbortSignal } = {},
	): Promise<import("@hitchquill/protocol").CompletionResult> {
		const parsed = CompletionParams.parse(params);
		const abort = () => {
			void this.rpc
				.request("completion/cancel", { requestId: parsed.requestId })
				.catch(() => undefined);
		};
		options.signal?.addEventListener("abort", abort, { once: true });
		try {
			const result = await this.rpc.request<unknown>(
				"completion/complete",
				parsed,
				{ signal: options.signal, timeoutMs: 15_000 },
			);
			return CompletionResult.parse(result);
		} finally {
			options.signal?.removeEventListener("abort", abort);
		}
	}

	cancelInlineCompletion(requestId: string): Promise<{ cancelled: boolean }> {
		return this.rpc.request(
			"completion/cancel",
			CompletionCancelParams.parse({ requestId }),
		);
	}

	recordCompletionFeedback(
		params: Parameters<typeof CompletionFeedbackParams.parse>[0],
	): Promise<{ accepted: boolean; acceptanceRate: number }> {
		return this.rpc.request(
			"completion/feedback",
			CompletionFeedbackParams.parse(params),
		);
	}

	async exportDiagnostics(
		params: Parameters<typeof DiagnosticsExportParams.parse>[0] = {},
	): Promise<ReturnType<typeof DiagnosticsExportResult.parse>> {
		const result = await this.rpc.request<unknown>(
			"diagnostics/export",
			DiagnosticsExportParams.parse(params),
		);
		return DiagnosticsExportResult.parse(result);
	}

	decideApproval(decision: ApprovalDecision): Promise<{ accepted: boolean }> {
		return this.rpc.request(
			"approval/decide",
			ApprovalDecision.parse(decision),
		);
	}

	answerClarification(
		answer: ClarificationAnswer,
	): Promise<{ accepted: boolean }> {
		return this.rpc.request(
			"clarification/answer",
			ClarificationAnswer.parse(answer),
		);
	}

	/** The app's answer to an `app_view_request` the agent made. */
	answerAppView(answer: AppViewAnswer): Promise<{ accepted: boolean }> {
		return this.rpc.request("app-view/answer", AppViewAnswer.parse(answer));
	}

	/** The app's answer to a `cloud_log_request` the agent made. */
	answerCloudLog(answer: CloudLogAnswer): Promise<{ accepted: boolean }> {
		return this.rpc.request("cloud-log/answer", CloudLogAnswer.parse(answer));
	}

	/** The questions and plan proposals this chat is waiting on you for. */
	async pendingInputs(
		sessionId: string,
	): Promise<ReturnType<typeof PendingInputsResult.parse>> {
		const result = await this.rpc.request<unknown>(
			"input/pending",
			PendingInputsParams.parse({ sessionId }),
		);
		return PendingInputsResult.parse(result);
	}

	async listApprovals(): Promise<ReturnType<typeof ApprovalListResult.parse>> {
		const result = await this.rpc.request<unknown>(
			"approval/list",
			ApprovalListParams.parse({}),
		);
		return ApprovalListResult.parse(result);
	}

	getCommandPolicy(): Promise<{
		mode: import("@hitchquill/protocol").CommandExecutionPolicy;
		grants: import("@hitchquill/protocol").CommandGrant[];
		sandbox: { id: string; available: boolean; limitation?: string };
	}> {
		return this.rpc.request(
			"policy/command/get",
			CommandPolicyGetParams.parse({}),
		);
	}

	setCommandPolicy(
		mode: import("@hitchquill/protocol").CommandExecutionPolicy,
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"policy/command/set",
			CommandPolicySetParams.parse({ mode }),
		);
	}

	revokeCommandGrant(grantId: string): Promise<{ revoked: boolean }> {
		return this.rpc.request(
			"policy/command/revoke",
			CommandGrantRevokeParams.parse({ grantId }),
		);
	}

	getUnattendedPowerStatus(): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"power/unattended/status",
			UnattendedPowerStatusParams.parse({}),
		);
	}

	configureUnattendedPower(
		params: Parameters<typeof UnattendedPowerConfigureParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"power/unattended/configure",
			UnattendedPowerConfigureParams.parse(params),
		);
	}

	updateUnattendedPowerTelemetry(
		params: Parameters<typeof UnattendedPowerTelemetryParams.parse>[0],
	): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"power/unattended/telemetry",
			UnattendedPowerTelemetryParams.parse(params),
		);
	}

	stopUnattendedPower(runId?: string): Promise<Record<string, unknown>> {
		return this.rpc.request(
			"power/unattended/stop",
			UnattendedPowerStopParams.parse({ runId }),
		);
	}

	async restart(): Promise<void> {
		this.initialized = undefined;
		await this.rpc.restart();
		await this.initialize();
	}

	async stop(): Promise<void> {
		this.disposeUpdates?.();
		this.disposeUpdates = undefined;
		this.initialized = undefined;
		for (const queue of this.runs.values()) queue.end();
		this.runs.clear();
		this.disposeTransportClose?.();
		this.disposeTransportClose = undefined;
		await this.rpc.stop();
	}
}

export { supervisedTransport } from "./supervised.js";
