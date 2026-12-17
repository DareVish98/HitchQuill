import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

export type McpProcessConfig = {
	command: string;
	args: string[];
	cwd: string;
	environment?: Record<string, string>;
	allowedTools: string[];
};

export class McpClient {
	private process?: ChildProcessWithoutNullStreams;
	private nextId = 1;
	private readonly pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();

	constructor(private readonly config: McpProcessConfig) {}

	async start(): Promise<void> {
		if (this.process) return;
		this.process = spawn(this.config.command, this.config.args, {
			cwd: this.config.cwd,
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				...this.config.environment,
			},
			stdio: "pipe",
			shell: false,
		});
		const lines = createInterface({ input: this.process.stdout });
		lines.on("line", (line) => this.receive(line));
		const failAll = (error: Error) => {
			for (const request of this.pending.values()) request.reject(error);
			this.pending.clear();
		};
		// A child that dies or closes its input mid-write raises 'error' on the
		// stream; without a listener that is an uncaught exception.
		this.process.stdin.on("error", (error) => failAll(redactedMcpError(error)));
		this.process.on("error", (error) => {
			failAll(redactedMcpError(error));
			this.process = undefined;
		});
		this.process.on("exit", (code) => {
			failAll(new Error(`MCP process exited with ${code}`));
			this.process = undefined;
		});
		await this.request("initialize", {
			protocolVersion: "2025-06-18",
			clientInfo: { name: "hitchquill", version: "0.1.0" },
			capabilities: {},
		});
		this.notify("notifications/initialized", {});
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
	): Promise<unknown> {
		if (!this.config.allowedTools.includes(name)) {
			throw new Error(`MCP tool is not allowed: ${name}`);
		}
		await this.start();
		return this.request("tools/call", { name, arguments: args });
	}

	async stop(): Promise<void> {
		this.process?.kill("SIGTERM");
		this.process = undefined;
	}

	private request(method: string, params: unknown): Promise<unknown> {
		const id = this.nextId++;
		this.write({ jsonrpc: "2.0", id, method, params });
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
		});
	}

	private notify(method: string, params: unknown): void {
		this.write({ jsonrpc: "2.0", method, params });
	}

	private write(message: unknown): void {
		if (!this.process) throw new Error("MCP process is not running");
		this.process.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
			if (error) this.process?.stdin.destroy();
		});
	}

	private receive(line: string): void {
		try {
			const message = JSON.parse(line) as {
				id?: number;
				result?: unknown;
				error?: { message: string };
			};
			if (message.id === undefined) return;
			const request = this.pending.get(message.id);
			if (!request) return;
			this.pending.delete(message.id);
			if (message.error) request.reject(new Error(message.error.message));
			else request.resolve(message.result);
		} catch {
			// Unstructured stdout is ignored and never treated as a protocol result.
		}
	}
}

export type McpMessageTransport = {
	start(
		onMessage: (message: unknown) => void,
		onDisconnect?: (error?: Error) => void,
	): Promise<void>;
	send(message: unknown, signal?: AbortSignal): Promise<void>;
	stop(): Promise<void>;
};

export class StdioMcpTransport implements McpMessageTransport {
	private process?: ChildProcessWithoutNullStreams;
	private stopping = false;

	constructor(
		private readonly config: {
			command: string;
			args?: string[];
			cwd: string;
			/** Already-resolved secrets; only these keys reach the child. */
			environment?: Record<string, string>;
			maxLineBytes?: number;
		},
	) {}

	async start(
		onMessage: (message: unknown) => void,
		onDisconnect?: (error?: Error) => void,
	): Promise<void> {
		if (this.process) return;
		this.stopping = false;
		this.process = spawn(this.config.command, this.config.args ?? [], {
			cwd: this.config.cwd,
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				...this.config.environment,
			},
			stdio: "pipe",
			shell: false,
		});
		const lines = createInterface({ input: this.process.stdout });
		lines.on("line", (line) => {
			if (Buffer.byteLength(line) > (this.config.maxLineBytes ?? 1_000_000)) {
				// Say so before stopping: stop() marks the shutdown as intended, so
				// the exit handler stays quiet and pending requests would wait for
				// their own timeouts.
				onDisconnect?.(
					new Error("MCP server sent a line that is too long; closed it"),
				);
				void this.stop();
				return;
			}
			try {
				onMessage(JSON.parse(line));
			} catch {
				// Diagnostics on stdout are never protocol messages.
			}
		});
		this.process.once("error", (error) =>
			onDisconnect?.(redactedMcpError(error)),
		);
		// The child closing its input (or dying) while we write raises 'error' on
		// the stream; with no listener that is an uncaught exception that ends the
		// whole daemon. The failed write itself rejects send().
		this.process.stdin.on("error", (error) => {
			if (!this.stopping) onDisconnect?.(redactedMcpError(error));
		});
		this.process.once("exit", (code, signal) => {
			this.process = undefined;
			if (!this.stopping)
				onDisconnect?.(
					new Error(`MCP process exited (${signal ?? code ?? "unknown"})`),
				);
		});
	}

	async send(message: unknown): Promise<void> {
		if (!this.process) throw new Error("MCP stdio transport is not started");
		await new Promise<void>((resolve, reject) => {
			const stdin = this.process?.stdin;
			if (!stdin || stdin.destroyed || !stdin.writable) {
				reject(new Error("MCP stdio transport is closed"));
				return;
			}
			stdin.write(`${JSON.stringify(message)}\n`, (error) =>
				error ? reject(redactedMcpError(error)) : resolve(),
			);
		});
	}

	async stop(): Promise<void> {
		const process = this.process;
		this.process = undefined;
		this.stopping = true;
		if (!process || process.exitCode !== null) return;
		process.kill("SIGTERM");
		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(forceKill);
				resolve();
			};
			process.once("exit", finish);
			const forceKill = setTimeout(() => {
				if (process.exitCode === null) process.kill("SIGKILL");
				setTimeout(finish, 1_000).unref();
			}, 2_000);
			forceKill.unref();
		});
	}
}

export type McpHttpOptions = {
	url: string;
	headers?: Record<string, string>;
	token?: () => Promise<string | undefined>;
	authorization?: () => Promise<string | undefined>;
	/** Sends the token as is in a header of this name, not in `Authorization`. */
	tokenHeader?: { name: string; value: () => Promise<string | undefined> };
	fetch?: typeof globalThis.fetch;
};

function redactedMcpError(error: unknown): Error {
	return new Error(
		String(error instanceof Error ? error.message : error).replace(
			/(bearer|token|secret|password)(\s*[:=]?\s+)[^\s,;]+/gi,
			"$1$2[REDACTED]",
		),
	);
}

/**
 * Incremental server-sent-events framer. The SSE spec allows `\r\n`, `\r` and
 * `\n` as line endings, and servers differ (sse-starlette, used by FastMCP,
 * sends `\r\n`). Everything is normalised to `\n` before events are split on a
 * blank line. A `\r` at the end of a chunk is held back because the `\n` of a
 * `\r\n` pair may arrive in the next chunk.
 */
export class SseEventFramer {
	private buffer = "";
	private heldCr = false;

	/** Add decoded text and return the raw events it completed. */
	push(text: string): string[] {
		let input = (this.heldCr ? "\r" : "") + text;
		this.heldCr = input.endsWith("\r");
		if (this.heldCr) input = input.slice(0, -1);
		this.buffer += input.replace(/\r\n?/g, "\n");
		const events = this.buffer.split("\n\n");
		this.buffer = events.pop() ?? "";
		return events;
	}

	/** Return a final event that the stream ended without a blank line after. */
	flush(): string[] {
		if (this.heldCr) this.buffer += "\n";
		this.heldCr = false;
		const rest = this.buffer.trim();
		this.buffer = "";
		return rest ? [rest] : [];
	}
}

/** Read the `event:` name and joined `data:` lines of one framed event. */
export function parseSseEvent(raw: string): { event?: string; data: string } {
	const lines = raw.split("\n");
	return {
		event: lines
			.find((line) => line.startsWith("event:"))
			?.slice(6)
			.trim(),
		data: lines
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trim())
			.join("\n"),
	};
}

abstract class HttpMcpTransport implements McpMessageTransport {
	protected readonly fetchImpl: typeof globalThis.fetch;
	protected onMessage?: (message: unknown) => void;
	protected controller?: AbortController;
	protected onDisconnect?: (error?: Error) => void;

	constructor(protected readonly options: McpHttpOptions) {
		this.fetchImpl = options.fetch ?? globalThis.fetch;
	}

	async start(
		onMessage: (message: unknown) => void,
		onDisconnect?: (error?: Error) => void,
	): Promise<void> {
		this.onMessage = onMessage;
		this.onDisconnect = onDisconnect;
	}

	abstract send(message: unknown, signal?: AbortSignal): Promise<void>;

	async stop(): Promise<void> {
		this.controller?.abort();
		this.controller = undefined;
		this.onMessage = undefined;
		this.onDisconnect = undefined;
	}

	/** What the last request carried, for an error that explains itself: which
	 * header, how long, and a short fingerprint of it (never the value). */
	private sent?: string;

	protected async headers(): Promise<Record<string, string>> {
		const token = await this.options.token?.();
		const authorization = await this.options.authorization?.();
		const custom = await this.options.tokenHeader?.value();
		const carried =
			custom && this.options.tokenHeader
				? { name: this.options.tokenHeader.name, value: custom }
				: authorization
					? { name: "Authorization", value: authorization }
					: token
						? { name: "Authorization", value: `Bearer ${token}` }
						: undefined;
		this.sent = carried
			? `${carried.name}, ${carried.value.length} chars, #${createHash("sha256").update(carried.value).digest("hex").slice(0, 8)}`
			: "no credential";
		return {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...this.options.headers,
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(authorization ? { authorization } : {}),
			...(custom && this.options.tokenHeader
				? { [this.options.tokenHeader.name]: custom }
				: {}),
		};
	}

	protected async consume(response: Response): Promise<void> {
		if (!response.ok) {
			// Servers may return a useful JSON-RPC/OAuth error code. Never surface
			// response text, descriptions, or headers: they can echo credentials.
			let code: string | undefined;
			if (response.headers.get("content-type")?.includes("application/json")) {
				try {
					const failure = (await response.json()) as {
						error?: string | { code?: unknown };
					};
					const candidate =
						typeof failure.error === "string"
							? failure.error
							: failure.error?.code;
					if (
						(typeof candidate === "string" &&
							[
								"invalid_request",
								"invalid_token",
								"insufficient_scope",
								"invalid_session",
							].includes(candidate)) ||
						(typeof candidate === "number" && Number.isSafeInteger(candidate))
					)
						code = String(candidate);
				} catch {
					// HTTP status still identifies the failed request.
				}
			}
			// A refusal says what was sent (header, length, fingerprint: never the
			// value), so "it is the same token" can be checked by comparing them.
			const said =
				(response.status === 401 || response.status === 403) && this.sent
					? ` [sent: ${this.sent}]`
					: "";
			throw new Error(
				`MCP HTTP returned ${response.status}${code ? ` (${code})` : ""}${said}`,
			);
		}
		// 202 Accepted (and 204) carry no message: the MCP SDK answers a
		// notification with 202 and an empty body, even when it labels that body
		// application/json.
		if (response.status === 202 || response.status === 204) {
			await response.body?.cancel().catch(() => undefined);
			return;
		}
		const contentType = response.headers.get("content-type") ?? "";
		if (contentType.includes("application/json")) {
			const text = await response.text();
			if (text.trim()) this.onMessage?.(JSON.parse(text));
			return;
		}
		if (!response.body) return;
		const decoder = new TextDecoder();
		const framer = new SseEventFramer();
		for await (const bytes of response.body) {
			for (const event of framer.push(
				decoder.decode(bytes, { stream: true }),
			)) {
				const { data } = parseSseEvent(event);
				if (data) this.onMessage?.(JSON.parse(data));
			}
		}
		for (const event of framer.push(decoder.decode()).concat(framer.flush())) {
			const { data } = parseSseEvent(event);
			if (!data) continue;
			// A stream that ends mid-event can leave a truncated final fragment.
			try {
				this.onMessage?.(JSON.parse(data));
			} catch {
				// Ignore an unparseable trailing fragment.
			}
		}
	}
}

export class StreamableHttpMcpTransport extends HttpMcpTransport {
	private sessionId?: string;

	override async stop(): Promise<void> {
		this.sessionId = undefined;
		await super.stop();
	}

	async send(message: unknown, signal?: AbortSignal): Promise<void> {
		const response = await this.fetchImpl(this.options.url, {
			method: "POST",
			headers: {
				...(await this.headers()),
				"mcp-protocol-version": "2025-06-18",
				...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
			},
			body: JSON.stringify(message),
			signal,
		});
		if (
			response.ok &&
			(message as { method?: string })?.method === "initialize"
		) {
			this.sessionId = response.headers.get("mcp-session-id") ?? undefined;
		}
		await this.consume(response);
	}
}

const MCP_CONNECT_TIMEOUT_MS = 30_000;

export class SseMcpTransport extends HttpMcpTransport {
	private endpoint?: string;

	override async start(
		onMessage: (message: unknown) => void,
		onDisconnect?: (error?: Error) => void,
	): Promise<void> {
		await super.start(onMessage, onDisconnect);
		const controller = new AbortController();
		this.controller = controller;
		// A server that accepts the connection and never sends headers would
		// otherwise hang every tool call that connects lazily.
		const timer = setTimeout(
			() => controller.abort(new Error("MCP SSE connect timed out")),
			MCP_CONNECT_TIMEOUT_MS,
		);
		let response: Response;
		try {
			response = await this.fetchImpl(this.options.url, {
				headers: await this.headers(),
				signal: controller.signal,
			});
		} finally {
			clearTimeout(timer);
		}
		if (!response.ok || !response.body)
			throw new Error(`MCP SSE returned ${response.status}`);
		void this.consumeSse(response).catch((error) => {
			if (!this.controller?.signal.aborted)
				this.onDisconnect?.(redactedMcpError(error));
		});
	}

	async send(message: unknown, signal?: AbortSignal): Promise<void> {
		if (!this.endpoint) throw new Error("MCP SSE endpoint is not ready");
		const endpoint = new URL(this.endpoint, this.options.url);
		if (endpoint.origin !== new URL(this.options.url).origin)
			throw new Error("MCP SSE endpoint changed origin");
		const response = await this.fetchImpl(endpoint, {
			method: "POST",
			headers: await this.headers(),
			body: JSON.stringify(message),
			signal,
		});
		if (!response.ok)
			throw new Error(`MCP SSE send returned ${response.status}`);
	}

	private async consumeSse(response: Response): Promise<void> {
		const decoder = new TextDecoder();
		const framer = new SseEventFramer();
		for await (const bytes of response.body as ReadableStream<Uint8Array>) {
			for (const raw of framer.push(decoder.decode(bytes, { stream: true }))) {
				const { event, data } = parseSseEvent(raw);
				if (event === "endpoint") this.endpoint = data;
				else if (data) this.onMessage?.(JSON.parse(data));
			}
		}
		if (!this.controller?.signal.aborted)
			this.onDisconnect?.(new Error("MCP SSE connection closed"));
	}
}

export type McpLifecycleState =
	| "disabled"
	| "disconnected"
	| "connecting"
	| "healthy"
	| "degraded"
	| "auth-required"
	| "error";

export type McpConfigProvenance = {
	scope: "user" | "workspace" | "agent" | "team";
	path?: string;
	configSignature?: string;
	publisher?: string;
	version?: string;
	trust: "untrusted" | "trusted" | "managed";
};

export type McpRequestProvenance = {
	serverId: string;
	configDigest: string;
	method: string;
	startedAt: string;
	durationMs?: number;
	outcome: "started" | "success" | "error";
	error?: string;
};

export type ManagedMcpConfig = {
	id: string;
	transport: McpMessageTransport;
	allowedTools: string[];
	autoDiscoverTools?: boolean;
	allowedCapabilities?: Array<
		"tools" | "prompts" | "resources" | "roots" | "apps"
	>;
	team?: Record<string, string | undefined>;
	enabled?: boolean;
	provenance?: McpConfigProvenance;
	reconnect?: {
		maxAttempts?: number;
		baseDelayMs?: number;
		maxDelayMs?: number;
	};
	onRequest?: (event: McpRequestProvenance) => void | Promise<void>;
};

export class ManagedMcpClient {
	private nextId = 1;
	private started = false;
	private enabled: boolean;
	private state: McpLifecycleState;
	private lastError?: string;
	private lastConnectedAt?: string;
	private lastDisconnectedAt?: string;
	private discoveredTools: Array<Record<string, unknown>> = [];
	readonly configDigest: string;
	private readonly pending = new Map<
		number,
		{
			resolve(value: unknown): void;
			reject(error: Error): void;
			timer: NodeJS.Timeout;
		}
	>();

	constructor(readonly config: ManagedMcpConfig) {
		this.enabled = config.enabled !== false;
		this.state = this.enabled ? "disconnected" : "disabled";
		this.configDigest = mcpConfigDigest(config);
	}

	get connected(): boolean {
		return this.started && this.state === "healthy";
	}

	health(): {
		state: McpLifecycleState;
		enabled: boolean;
		connected: boolean;
		lastError?: string;
		lastConnectedAt?: string;
		lastDisconnectedAt?: string;
		configDigest: string;
		provenance?: McpConfigProvenance;
		tools: Array<Record<string, unknown>>;
	} {
		return {
			state: this.state,
			enabled: this.enabled,
			connected: this.connected,
			lastError: this.lastError,
			lastConnectedAt: this.lastConnectedAt,
			lastDisconnectedAt: this.lastDisconnectedAt,
			configDigest: this.configDigest,
			provenance: this.config.provenance,
			tools:
				this.state === "healthy"
					? this.discoveredTools.map((tool) => ({ ...tool }))
					: [],
		};
	}

	async connect(): Promise<void> {
		if (this.started) return;
		if (!this.enabled) throw new Error("MCP server is disabled");
		if (this.config.provenance?.trust === "untrusted") {
			this.state = "error";
			this.lastError = "MCP server is not trusted";
			throw new Error(this.lastError);
		}
		this.state = "connecting";
		try {
			await this.config.transport.start(
				(message) => this.receive(message),
				(error) => this.disconnected(error),
			);
			this.started = true;
			await this.request("initialize", {
				protocolVersion: "2025-06-18",
				clientInfo: { name: "hitchquill", version: "0.1.0" },
				capabilities: { roots: { listChanged: true } },
			});
			await this.config.transport.send(
				{
					jsonrpc: "2.0",
					method: "notifications/initialized",
					params: {},
				},
				AbortSignal.timeout(30_000),
			);
			this.state = "healthy";
			this.lastError = undefined;
			this.lastConnectedAt = new Date().toISOString();
		} catch (error) {
			const transportNeedsStop = this.started;
			this.started = false;
			if (transportNeedsStop)
				await this.config.transport.stop().catch(() => undefined);
			this.lastError = safeMcpError(error);
			this.state = isAuthError(error) ? "auth-required" : "error";
			throw redactedMcpError(error);
		}
	}

	async discoverTools(
		signal?: AbortSignal,
	): Promise<Array<Record<string, unknown>>> {
		const result = await this.request("tools/list", {}, signal);
		if (
			!result ||
			typeof result !== "object" ||
			!Array.isArray((result as { tools?: unknown }).tools)
		)
			throw new Error("MCP tools/list returned an invalid result");
		this.discoveredTools = (result as { tools: unknown[] }).tools.filter(
			(tool): tool is Record<string, unknown> =>
				Boolean(tool) && typeof tool === "object" && !Array.isArray(tool),
		);
		return this.discoveredTools.map((tool) => ({ ...tool }));
	}

	allowDiscoveredTools(): string[] {
		const names = this.discoveredTools
			.map((tool) => tool.name)
			.filter(
				(name): name is string => typeof name === "string" && name.length > 0,
			);
		this.config.allowedTools.splice(
			0,
			this.config.allowedTools.length,
			...names,
		);
		return [...names];
	}

	/** A failure belongs to the attempt that had it. When something it depended
	 * on changes (a token, the config) or nobody is looking any more, it is
	 * forgotten, and the next attempt starts from nothing. */
	clearFailure(): void {
		if (
			this.state === "auth-required" ||
			this.state === "error" ||
			this.state === "degraded"
		) {
			this.state = this.enabled ? "disconnected" : "disabled";
			this.lastError = undefined;
		}
	}

	async restart(): Promise<void> {
		await this.stop();
		if (this.enabled) await this.reconnect();
	}

	async disable(): Promise<void> {
		this.enabled = false;
		await this.stop();
		this.state = "disabled";
	}

	async enable(): Promise<void> {
		this.enabled = true;
		this.state = "disconnected";
		await this.reconnect();
	}

	async reconnect(): Promise<void> {
		if (!this.enabled) throw new Error("MCP server is disabled");
		const maxAttempts = bounded(this.config.reconnect?.maxAttempts ?? 3, 1, 10);
		const baseDelay = bounded(
			this.config.reconnect?.baseDelayMs ?? 100,
			0,
			30_000,
		);
		const maxDelay = bounded(
			this.config.reconnect?.maxDelayMs ?? 2_000,
			0,
			60_000,
		);
		let error: unknown;
		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			try {
				await this.connect();
				if (this.config.autoDiscoverTools) {
					await this.discoverTools();
					this.allowDiscoveredTools();
				}
				return;
			} catch (caught) {
				error = caught;
				if (isAuthError(caught) || attempt + 1 === maxAttempts) break;
				await delay(Math.min(maxDelay, baseDelay * 2 ** attempt));
			}
		}
		throw redactedMcpError(error);
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<unknown> {
		if (this.state === "auth-required")
			throw new Error(`MCP server requires authentication: ${this.config.id}`);
		if (!this.config.allowedTools.includes(name))
			throw new Error(`MCP tool is not allowed: ${name}`);
		return this.request("tools/call", { name, arguments: args }, signal);
	}

	async callCapability(
		capability: "prompts" | "resources" | "roots" | "apps",
		method: string,
		params: Record<string, unknown> = {},
		signal?: AbortSignal,
	): Promise<unknown> {
		if (!this.config.allowedCapabilities?.includes(capability))
			throw new Error(`MCP capability is not allowed: ${capability}`);
		return this.request(`${capability}/${method}`, params, signal);
	}

	async stop(): Promise<void> {
		await this.config.transport.stop();
		this.started = false;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error("MCP client stopped"));
		}
		this.pending.clear();
		if (this.enabled) this.state = "disconnected";
	}

	/** An OAuth credential can expire before the next network call. Do not keep
	 * advertising its tools as healthy while refresh or sign-in is required. */
	async authenticationUnavailable(requiresSignIn: boolean): Promise<void> {
		await this.stop();
		this.state = requiresSignIn ? "auth-required" : "degraded";
		this.lastError = requiresSignIn
			? "MCP sign-in required"
			: "MCP credential refresh temporarily unavailable";
		this.lastDisconnectedAt = new Date().toISOString();
	}

	private async request(
		method: string,
		params: unknown,
		signal?: AbortSignal,
	): Promise<unknown> {
		if (!this.started && method !== "initialize") await this.connect();
		const id = this.nextId++;
		const started = Date.now();
		const startedAt = new Date(started).toISOString();
		await this.notifyRequest({
			serverId: this.config.id,
			configDigest: this.configDigest,
			method,
			startedAt,
			outcome: "started",
		});
		// The transport's own network call must end when the request does. The
		// timer below only rejects `promise`, which nothing awaits while `send` is
		// in flight, so a server that accepts the connection and never answers
		// used to leave the connector on "Connecting…" for good.
		const transportCall = new AbortController();
		let timedOut = false;
		const promise = new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				timedOut = true;
				this.pending.delete(id);
				transportCall.abort();
				reject(new Error(`MCP request timed out: ${method}`));
			}, 30_000);
			this.pending.set(id, { resolve, reject, timer });
		});
		// A synchronous transport failure can reject this pending request before
		// request() reaches its return statement. Attach a handler immediately so
		// that cleanup never creates a transient unhandled rejection.
		void promise.catch(() => undefined);
		const abort = () => {
			const pending = this.pending.get(id);
			if (!pending) return;
			this.pending.delete(id);
			clearTimeout(pending.timer);
			transportCall.abort();
			pending.reject(signal?.reason ?? new Error("MCP request cancelled"));
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			const sending = this.config.transport.send(
				{ jsonrpc: "2.0", id, method, params },
				signal
					? AbortSignal.any([signal, transportCall.signal])
					: transportCall.signal,
			);
			// A streamable-HTTP server may keep its response stream open after
			// the answer (for notifications), so `send` can outlive the request.
			// Once the answer is in, stop waiting on the stream; a timeout or
			// cancel still waits for `send` to fail so cleanup below runs.
			const answered = promise.then(
				() => true,
				() => (timedOut || signal?.aborted ? sending.then(() => false) : true),
			);
			const sent = sending.then(() => false);
			void sent.catch(() => undefined);
			void answered.catch(() => undefined);
			await Promise.race([sent, answered]);
		} catch (caught) {
			abort();
			const error = timedOut
				? new Error(`MCP request timed out: ${method}`)
				: caught;
			const safe = redactedMcpError(error);
			this.started = false;
			this.lastDisconnectedAt = new Date().toISOString();
			this.lastError = safe.message;
			this.state = isAuthError(safe) ? "auth-required" : "degraded";
			await this.config.transport.stop().catch(() => undefined);
			await this.notifyRequest({
				serverId: this.config.id,
				configDigest: this.configDigest,
				method,
				startedAt,
				durationMs: Date.now() - started,
				outcome: "error",
				error: safe.message,
			});
			throw safe;
		}
		return promise
			.then(
				async (result) => {
					await this.notifyRequest({
						serverId: this.config.id,
						configDigest: this.configDigest,
						method,
						startedAt,
						durationMs: Date.now() - started,
						outcome: "success",
					});
					return result;
				},
				async (error) => {
					if (isAuthError(error)) {
						this.started = false;
						this.state = "auth-required";
						this.lastError = safeMcpError(error);
						this.lastDisconnectedAt = new Date().toISOString();
						await this.config.transport.stop().catch(() => undefined);
					}
					await this.notifyRequest({
						serverId: this.config.id,
						configDigest: this.configDigest,
						method,
						startedAt,
						durationMs: Date.now() - started,
						outcome: "error",
						error: safeMcpError(error),
					});
					throw error;
				},
			)
			.finally(() => signal?.removeEventListener("abort", abort));
	}

	private disconnected(error?: Error): void {
		const safe = error ? redactedMcpError(error) : undefined;
		this.started = false;
		this.lastDisconnectedAt = new Date().toISOString();
		this.lastError = safe?.message;
		this.state = this.enabled
			? safe && isAuthError(safe)
				? "auth-required"
				: "degraded"
			: "disabled";
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(safe ?? new Error("MCP transport disconnected"));
		}
		this.pending.clear();
	}

	private async notifyRequest(event: McpRequestProvenance): Promise<void> {
		await this.config.onRequest?.(event);
	}

	private receive(value: unknown): void {
		if (!value || typeof value !== "object") return;
		const message = value as {
			id?: number;
			result?: unknown;
			error?: { message?: string };
		};
		if (typeof message.id !== "number") return;
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		clearTimeout(pending.timer);
		if (message.error) pending.reject(redactedMcpError(message.error.message));
		else pending.resolve(message.result);
	}
}

export class McpRegistry {
	private readonly clients = new Map<string, ManagedMcpClient>();

	register(config: ManagedMcpConfig): boolean {
		const existing = this.clients.get(config.id);
		if (existing) {
			if (
				config.provenance?.configSignature &&
				existing.config.provenance?.configSignature ===
					config.provenance.configSignature
			)
				return false;
			throw new Error(`MCP server already registered: ${config.id}`);
		}
		this.clients.set(config.id, new ManagedMcpClient(config));
		return true;
	}

	list(): Array<
		Omit<ManagedMcpConfig, "transport"> & {
			connected: boolean;
			health: ReturnType<ManagedMcpClient["health"]>;
		}
	> {
		return [...this.clients.values()].map((client) => ({
			id: client.config.id,
			allowedTools: [...client.config.allowedTools],
			allowedCapabilities: [...(client.config.allowedCapabilities ?? [])],
			team: client.config.team,
			connected: client.connected,
			enabled: client.health().enabled,
			provenance: client.config.provenance,
			reconnect: client.config.reconnect,
			health: client.health(),
		}));
	}

	get(id: string): ManagedMcpClient {
		const client = this.clients.get(id);
		if (!client) throw new Error(`unknown MCP server: ${id}`);
		return client;
	}

	async remove(id: string): Promise<boolean> {
		const client = this.clients.get(id);
		if (!client) return false;
		await client.stop();
		// A concurrent replacement must not be deleted by this old stop.
		return this.clients.get(id) === client ? this.clients.delete(id) : false;
	}

	async restart(id: string): Promise<void> {
		await this.get(id).restart();
	}

	async enable(id: string): Promise<void> {
		await this.get(id).enable();
	}

	async disable(id: string): Promise<void> {
		await this.get(id).disable();
	}
}

function mcpConfigDigest(config: ManagedMcpConfig): string {
	const value = stableMcpJson({
		id: config.id,
		allowedTools: [...config.allowedTools].sort(),
		allowedCapabilities: [...(config.allowedCapabilities ?? [])].sort(),
		team: config.team,
		enabled: config.enabled !== false,
		provenance: config.provenance,
	});
	return createHash("sha256").update(value).digest("hex");
}

function stableMcpJson(value: unknown): string {
	return (
		JSON.stringify(value, (_key, nested) => {
			if (!nested || typeof nested !== "object" || Array.isArray(nested))
				return nested;
			return Object.fromEntries(
				Object.entries(nested).sort(([left], [right]) =>
					left.localeCompare(right),
				),
			);
		}) ?? "undefined"
	);
}

function safeMcpError(error: unknown): string {
	return redactedMcpError(error).message.slice(0, 1_000);
}

function isAuthError(error: unknown): boolean {
	return /\b(?:401|403|unauthorized|forbidden|invalid_token|insufficient_scope|oauth|auth(?:entication)? required)\b/i.test(
		String(error instanceof Error ? error.message : error),
	);
}

function bounded(value: number, minimum: number, maximum: number): number {
	return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

async function delay(milliseconds: number): Promise<void> {
	if (milliseconds <= 0) return;
	await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
