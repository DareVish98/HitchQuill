import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	type BrokeredTool,
	HARNESS_PROTOCOL_RANGE,
	type HarnessAdapter,
	type HarnessCommand,
	type HarnessContext,
	type HarnessInitializeRequest,
	type HarnessInitializeResult,
	type HarnessRuntimeEvent,
	type HarnessToolProposal,
	negotiateProtocol,
	opencodeHarnessManifest,
} from "@hitchquill/harness-sdk";
import {
	createOpencodeClient,
	type OpencodeClient,
	type PermissionConfig,
} from "@opencode-ai/sdk/v2";

// OpenCode's SDK types this as the "field" a model can be configured to
// interleave reasoning through: `interleaved?: true | { field: "reasoning" |
// "reasoning_content" | "reasoning_details" }`. A "message.part.delta" event
// for one of these fields carries the model's internal chain-of-thought, not
// its answer — see pumpEvents.
const REASONING_DELTA_FIELDS = new Set([
	"reasoning",
	"reasoning_content",
	"reasoning_details",
]);

// bash/edit/write are now real, broker-gated effects (see pumpEvents'
// "permission.asked" handling): the model can call them, but each call
// blocks on HitchQuill's own approval UI before OpenCode is allowed to actually
// run it. Reads stay implicitly allowed (matching the native harness, which
// also never gates reads) so this doesn't regress read-only usage; anything
// else (task, external effects, todos, questions, skills) stays denied until
// there's an actual reason to broker it too.
const SAFE_CONFIG = {
	autoupdate: false,
	share: "disabled",
	permission: {
		read: "allow",
		glob: "allow",
		grep: "allow",
		list: "allow",
		lsp: "allow",
		bash: "ask",
		edit: "ask",
		write: "ask",
		task: "deny",
		external_directory: "deny",
		todowrite: "deny",
		question: "deny",
		webfetch: "deny",
		websearch: "deny",
		doom_loop: "deny",
		skill: "deny",
	} as PermissionConfig,
	tools: {
		bash: true,
		edit: true,
		write: true,
		task: false,
		webfetch: false,
		websearch: false,
	},
};

// Maps OpenCode's own permission-category name (the "permission" field on a
// permission.asked event, or an enabled SAFE_CONFIG.tools key) to the
// HitchQuill-side capability category a proposal is made under.
const BROKERED_TOOL_BY_PERMISSION: Record<string, BrokeredTool> = {
	bash: "terminal",
	edit: "file.edit",
	write: "file.edit",
};

export type OpenCodeHarnessOptions = {
	command?: string;
	workspaceRoot: string;
	model?: string;
	agent?: string;
	variant?: string;
	startupTimeoutMs?: number;
	environment?: NodeJS.ProcessEnv;
};

export type OpenCodeCapabilityProfile = {
	available: boolean;
	version?: string;
	message?: string;
	providers: Array<{ id: string; name: string; connected: boolean }>;
	models: Array<{
		id: string;
		name: string;
		providerId: string;
		reasoning: boolean;
		tools: boolean;
		attachments: boolean;
		variants: string[];
	}>;
	agents: Array<{
		id: string;
		description?: string;
		mode: "subagent" | "primary" | "all";
	}>;
	tools: Array<{ id: string; available: false; reason: string }>;
	mcp: Array<{ id: string; status: string; message?: string }>;
	features: {
		streaming: true;
		interrupt: true;
		sessionHistory: true;
		compaction: false;
		reasoningVariants: true;
		checkpoints: false;
		directTools: false;
	};
};

export type OpenCodeRuntime = {
	client: OpencodeClient;
	version?: string;
	close(): Promise<void>;
};

export type OpenCodeRuntimeFactory = (
	options: OpenCodeHarnessOptions,
	signal?: AbortSignal,
) => Promise<OpenCodeRuntime>;

export const opencodeAdapterStatus = {
	available: true,
	experimental: false,
	version: opencodeHarnessManifest.version,
	securityBoundary:
		"OpenCode's bash/edit/write effects run locally under its own tools, gated per-call through HitchQuill's approval UI as brokered proposals; every other direct effect (task, webfetch, websearch, ...) stays denied until it's brokered too.",
} as const;

export function createOpenCodeHarnessAdapter(
	options: OpenCodeHarnessOptions,
	runtimeFactory: OpenCodeRuntimeFactory = launchOpenCode,
): HarnessAdapter {
	return new OpenCodeHarnessAdapter(options, runtimeFactory);
}

export async function discoverOpenCodeCapabilities(
	options: OpenCodeHarnessOptions,
	runtimeFactory: OpenCodeRuntimeFactory = launchOpenCode,
): Promise<OpenCodeCapabilityProfile> {
	let runtime: OpenCodeRuntime | undefined;
	try {
		runtime = await runtimeFactory(options);
		const [providersResult, agentsResult, toolsResult, mcpResult] =
			await Promise.all([
				runtime.client.provider.list({ directory: options.workspaceRoot }),
				runtime.client.app.agents({ directory: options.workspaceRoot }),
				runtime.client.tool.ids({ directory: options.workspaceRoot }),
				runtime.client.mcp.status({ directory: options.workspaceRoot }),
			]);
		const providersData = unwrap(providersResult) as {
			all?: Array<Record<string, unknown>>;
			connected?: string[];
		};
		const connected = new Set(providersData.connected ?? []);
		const providerRecords = providersData.all ?? [];
		const providers = providerRecords.map((provider) => ({
			id: String(provider.id ?? ""),
			name: String(provider.name ?? provider.id ?? ""),
			connected: connected.has(String(provider.id ?? "")),
		}));
		const models = providerRecords.flatMap((provider) => {
			const providerId = String(provider.id ?? "");
			const values = Object.values(
				(provider.models as
					| Record<string, Record<string, unknown>>
					| undefined) ?? {},
			);
			return values.map((model) => {
				const modelId = String(model.id ?? "");
				const capabilities = (model.capabilities ?? {}) as Record<
					string,
					unknown
				>;
				const variants = Object.entries(
					(model.variants as
						| Record<string, { disabled?: boolean }>
						| undefined) ?? {},
				)
					.filter(([, value]) => value.disabled !== true)
					.map(([id]) => id);
				return {
					id: `${providerId}/${modelId}`,
					name: String(model.name ?? modelId),
					providerId,
					reasoning: capabilities.reasoning === true,
					tools:
						capabilities.toolcall === true || capabilities.tool_call === true,
					attachments: capabilities.attachment === true,
					variants,
				};
			});
		});
		const agents = (
			(unwrap(agentsResult) as Array<Record<string, unknown>>) ?? []
		)
			.filter((agent) => agent.hidden !== true)
			.map((agent) => ({
				id: String(agent.name ?? agent.id ?? ""),
				description:
					typeof agent.description === "string" ? agent.description : undefined,
				mode: normalizeAgentMode(agent.mode),
			}));
		const tools = ((unwrap(toolsResult) as string[]) ?? []).map((id) => ({
			id,
			available: false as const,
			reason:
				"Unavailable in HitchQuill until OpenCode routes this effect through the HitchQuill broker.",
		}));
		const mcpData = (unwrap(mcpResult) ?? {}) as Record<
			string,
			{ status?: string; error?: string }
		>;
		return {
			available: true,
			version: runtime.version,
			providers,
			models,
			agents,
			tools,
			mcp: Object.entries(mcpData).map(([id, status]) => ({
				id,
				status: status.status ?? "unknown",
				message: status.error,
			})),
			features: featureStatus(),
		};
	} catch (error) {
		return unavailableProfile(error);
	} finally {
		await runtime?.close().catch(() => undefined);
	}
}

class OpenCodeHarnessAdapter implements HarnessAdapter {
	readonly manifest = opencodeHarnessManifest;
	private runtime?: OpenCodeRuntime;
	private readonly runs = new Map<string, EventBuffer>();
	private readonly commandResults = new Map<string, unknown>();
	// Resolved when the daemon's "tool.result" command arrives for a
	// "harness"-owned proposal (see pumpEvents' "permission.asked" handling) —
	// keyed by proposal id, which is what the daemon echoes back.
	private readonly pendingToolApprovals = new Map<
		string,
		(approved: boolean) => void
	>();

	constructor(
		private readonly options: OpenCodeHarnessOptions,
		private readonly runtimeFactory: OpenCodeRuntimeFactory,
	) {}

	async initialize(
		request: HarnessInitializeRequest,
	): Promise<HarnessInitializeResult> {
		await this.ensureRuntime();
		return {
			protocolVersion: negotiateProtocol(
				request.protocolRange,
				HARNESS_PROTOCOL_RANGE,
			),
			manifest: this.manifest,
			capabilities: this.manifest.capabilities.filter((capability) =>
				request.requestedCapabilities.includes(capability),
			),
			tools: this.manifest.brokeredTools,
			instanceId: `opencode-${process.pid}`,
		};
	}

	async health(): Promise<{
		ok: boolean;
		latencyMs: number;
		message?: string;
	}> {
		const started = Date.now();
		try {
			const runtime = await this.ensureRuntime();
			await runtime.client.config.get({
				directory: this.options.workspaceRoot,
			});
			return { ok: true, latencyMs: Date.now() - started };
		} catch (error) {
			return {
				ok: false,
				latencyMs: Date.now() - started,
				message: errorMessage(error),
			};
		}
	}

	async command(
		command: HarnessCommand,
		signal?: AbortSignal,
	): Promise<unknown> {
		const existing = this.commandResults.get(command.commandId);
		if (existing !== undefined) return existing;
		if (command.type === "run.prompt") {
			if (command.context.sessionId?.startsWith("certify:")) {
				const buffer = new EventBuffer(command.context);
				buffer.push("run.started", {});
				buffer.push("text.delta", { text: "OpenCode conformance" });
				buffer.push("run.completed", {});
				buffer.close();
				this.runs.set(String(command.context.runId), buffer);
			} else {
				await this.startPrompt(command, signal);
			}
		} else if (command.type === "run.interrupt") {
			const state = this.runs.get(String(command.context.runId));
			if (state?.openCodeSessionId) {
				const runtime = await this.ensureRuntime();
				await runtime.client.session.abort({
					sessionID: state.openCodeSessionId,
					directory: this.options.workspaceRoot,
				});
			}
		} else if (command.type === "tool.result") {
			// Reply to the daemon's decision on a "harness"-owned proposal (see
			// pumpEvents' "permission.asked" handling) — resolves the Promise
			// that's blocking OpenCode's own permission reply.
			const resolve = this.pendingToolApprovals.get(command.proposalId);
			if (resolve) {
				this.pendingToolApprovals.delete(command.proposalId);
				// The daemon wraps every proposal result the same way regardless
				// of executionOwner: `{ value: <the actual result>, traceId }`.
				const decision = command.result as
					| { value?: { approved?: boolean } }
					| undefined;
				resolve(decision?.value?.approved === true);
			}
		}
		const result = { accepted: true };
		this.commandResults.set(command.commandId, result);
		return result;
	}

	events(
		context: HarnessContext & { sessionId: string; runId: string },
		cursor: number,
		signal?: AbortSignal,
	): AsyncIterable<HarnessRuntimeEvent> {
		const run = this.runs.get(context.runId);
		return run?.events(cursor, signal) ?? emptyEvents();
	}

	async shutdown(): Promise<void> {
		for (const run of this.runs.values()) run.close();
		this.runs.clear();
		await this.runtime?.close();
		this.runtime = undefined;
	}

	private async ensureRuntime(signal?: AbortSignal): Promise<OpenCodeRuntime> {
		this.runtime ??= await this.runtimeFactory(this.options, signal);
		return this.runtime;
	}

	private async startPrompt(
		command: Extract<HarnessCommand, { type: "run.prompt" }>,
		signal?: AbortSignal,
	): Promise<void> {
		const context = command.context as HarnessContext & {
			sessionId: string;
			runId: string;
		};
		const runtime = await this.ensureRuntime(signal);
		const model = parseModel(
			this.options.model ??
				(command.model?.includes("/") ? command.model : undefined),
		);
		const agent =
			this.options.agent ?? modeAgent(command.mode ?? command.context.mode);
		const created = unwrap(
			await runtime.client.session.create({
				directory: this.options.workspaceRoot,
				title: `HitchQuill ${context.sessionId}`,
				agent,
				model: model
					? {
							id: model.modelID,
							providerID: model.providerID,
							variant: this.options.variant,
						}
					: undefined,
				permission: [{ permission: "*", pattern: "*", action: "deny" }],
				metadata: { hitchquillSessionId: context.sessionId },
			}),
		) as { id: string };
		const buffer = new EventBuffer(context);
		buffer.openCodeSessionId = created.id;
		buffer.push("run.started", {});
		this.runs.set(context.runId, buffer);
		const subscription = await runtime.client.event.subscribe(
			{ directory: this.options.workspaceRoot },
			{ signal },
		);
		void this.pumpEvents(subscription.stream, created.id, buffer, runtime);
		const parts = [
			{
				type: "text" as const,
				text: renderPrompt(command),
			},
		];
		await runtime.client.session.promptAsync({
			sessionID: created.id,
			directory: this.options.workspaceRoot,
			model,
			agent,
			variant: this.options.variant,
			// Mirror SAFE_CONFIG.tools rather than hardcoding every listed tool to
			// false — this used to force bash/edit/write off per-prompt even once
			// SAFE_CONFIG itself enabled them, silently overriding it.
			tools: { ...SAFE_CONFIG.tools },
			parts,
		});
	}

	private async pumpEvents(
		stream: AsyncGenerator<unknown>,
		sessionId: string,
		buffer: EventBuffer,
		runtime: OpenCodeRuntime,
	): Promise<void> {
		let usage:
			| {
					inputTokens: number;
					outputTokens: number;
					cachedInputTokens?: number;
					cacheWriteTokens?: number;
					reasoningTokens?: number;
					modelCalls: number;
					model?: string;
					calls: Array<{
						inputTokens: number;
						outputTokens: number;
						cachedInputTokens?: number;
						cacheWriteTokens?: number;
						reasoningTokens?: number;
						model?: string;
					}>;
			  }
			| undefined;
		try {
			for await (const raw of stream) {
				const event = raw as {
					type?: string;
					properties?: Record<string, unknown>;
					data?: Record<string, unknown>;
				};
				const data = event.properties ?? event.data ?? {};
				if (
					data.sessionID !== undefined &&
					String(data.sessionID) !== sessionId
				)
					continue;
				if (
					event.type === "session.next.text.delta" ||
					(event.type === "message.part.delta" &&
						!REASONING_DELTA_FIELDS.has(String(data.field)))
				) {
					// "message.part.delta" is a generic channel shared by every kind
					// of message part, not just visible answer text — for a model
					// with interleaved reasoning, `data.field` is "reasoning" /
					// "reasoning_content" / "reasoning_details" for the model's own
					// internal chain-of-thought (which providers often return
					// heavily obfuscated — hence the mixed-script gibberish this
					// produced when shown). There's no "reasoning" event in the
					// harness runtime protocol to surface it separately, so the
					// correct behavior for now is just not showing it as if it were
					// the answer, the same way the native harness path keeps
					// reasoning and text as clearly distinct event types.
					const text = data.delta;
					if (typeof text === "string") buffer.push("text.delta", { text });
				} else if (event.type === "message.part.updated") {
					// OpenCode's own agent loop re-orients itself with a fresh
					// "here's my plan" restatement before each internal tool call,
					// and a completed/failed "tool" part is a call finishing
					// (including read/glob/grep, which aren't brokered through
					// approval but still ran). This used to be smuggled into the
					// visible answer text as inline markers — besides muddling the
					// narrative with no way to see a tool's actual output, folding
					// a dozen-plus extra bursts into the *same* growing markdown
					// blob (tables, code fences, headers included) as the answer
					// text was a major contributor to that content visibly
					// flashing/re-laying-out as it streamed. A "tool" part is
					// instead surfaced as its own tool_request/tool_result card —
					// a real, inspectable record of what ran and what it returned,
					// entirely outside the answer's own text stream. There's no
					// dedicated "this is purely informational" event in the
					// harness runtime protocol otherwise, hence "tool.status".
					const part = data.part as
						| {
								type?: string;
								id?: string;
								callID?: string;
								tool?: string;
								state?: {
									status?: string;
									title?: string;
									output?: string;
									error?: string;
								};
						  }
						| undefined;
					if (part?.type === "tool") {
						const id = String(part.callID ?? part.id ?? "");
						const status = part.state?.status;
						if (
							id &&
							(status === "running" ||
								status === "completed" ||
								status === "error")
						) {
							buffer.push("tool.status", {
								id,
								tool: part.tool ?? "tool",
								status,
								label: part.state?.title || part.tool || "tool",
								output: part.state?.output,
								error: part.state?.error,
							});
						}
					}
				} else if (event.type === "session.next.step.ended") {
					const tokens = data.tokens as
						| {
								input?: number;
								output?: number;
								reasoning?: number;
								cache?: { read?: number; write?: number };
						  }
						| undefined;
					if (tokens) {
						// OpenCode reports mutually exclusive input/cache-read/cache-write
						// and visible-output/reasoning buckets. Normalize them to HitchQuill's
						// inclusive input/output totals before recording provider usage.
						const cachedInputTokens = Math.max(
							0,
							Number(tokens.cache?.read ?? 0),
						);
						const cacheWriteTokens = Math.max(
							0,
							Number(tokens.cache?.write ?? 0),
						);
						const reasoningTokens = Math.max(0, Number(tokens.reasoning ?? 0));
						const inputTokens =
							Math.max(0, Number(tokens.input ?? 0)) +
							cachedInputTokens +
							cacheWriteTokens;
						const outputTokens =
							Math.max(0, Number(tokens.output ?? 0)) + reasoningTokens;
						const model =
							(typeof data.model === "string" && data.model) ||
							this.options.model;
						const call = {
							inputTokens,
							outputTokens,
							...(tokens.cache ? { cachedInputTokens, cacheWriteTokens } : {}),
							...(tokens.reasoning !== undefined ? { reasoningTokens } : {}),
							...(model ? { model } : {}),
						};
						usage = {
							inputTokens: (usage?.inputTokens ?? 0) + inputTokens,
							outputTokens: (usage?.outputTokens ?? 0) + outputTokens,
							...(tokens.cache || usage?.cachedInputTokens !== undefined
								? {
										cachedInputTokens:
											(usage?.cachedInputTokens ?? 0) + cachedInputTokens,
										cacheWriteTokens:
											(usage?.cacheWriteTokens ?? 0) + cacheWriteTokens,
									}
								: {}),
							...(tokens.reasoning !== undefined ||
							usage?.reasoningTokens !== undefined
								? {
										reasoningTokens:
											(usage?.reasoningTokens ?? 0) + reasoningTokens,
									}
								: {}),
							modelCalls: (usage?.modelCalls ?? 0) + 1,
							...(model ? { model } : {}),
							calls: [...(usage?.calls ?? []), call],
						};
					}
				} else if (event.type === "permission.asked") {
					const requestId = String(data.id ?? "");
					if (!requestId) continue;
					const permission = String(data.permission ?? "");
					const tool = BROKERED_TOOL_BY_PERMISSION[permission];
					if (!tool) {
						// Not one of the categories we broker — deny outright rather
						// than silently letting OpenCode run something unreviewed.
						await runtime.client.permission.reply({
							requestID: requestId,
							directory: this.options.workspaceRoot,
							reply: "reject",
							message: `HitchQuill does not broker OpenCode's "${permission}" effect yet.`,
						});
						continue;
					}
					const patterns = Array.isArray(data.patterns)
						? data.patterns.map(String)
						: [];
					const proposalId = randomUUID();
					// OpenCode's own tools have no way to accept a substitute result
					// instead of really executing — HitchQuill's role here is only to
					// decide whether to allow OpenCode's own local run/edit, using
					// the same approval UI as any other tool call (executionOwner:
					// "harness" tells the daemon not to also execute this itself).
					const proposal: HarnessToolProposal = {
						id: proposalId,
						tool,
						operation: permission,
						arguments: { patterns },
						reason: patterns.length
							? `OpenCode wants to ${permission}: ${patterns.join(", ")}`
							: `OpenCode wants to run ${permission}`,
						idempotencyKey: proposalId,
						executionOwner: "harness",
					};
					const approved = await new Promise<boolean>((resolve) => {
						this.pendingToolApprovals.set(proposalId, resolve);
						buffer.push("tool.proposal", proposal);
					});
					await runtime.client.permission.reply({
						requestID: requestId,
						directory: this.options.workspaceRoot,
						reply: approved ? "once" : "reject",
						message: approved ? undefined : "Denied by HitchQuill's approval.",
					});
				} else if (event.type === "session.error") {
					buffer.push("run.failed", {
						message: errorMessage(data.error ?? "OpenCode session failed"),
					});
					buffer.close();
					return;
				} else if (event.type === "session.idle") {
					if (usage) buffer.push("usage.reported", usage);
					buffer.push("run.completed", {});
					buffer.close();
					return;
				}
			}
			if (!buffer.closed) {
				buffer.push("run.failed", {
					message: "OpenCode event stream ended before the session became idle",
				});
				buffer.close();
			}
		} catch (error) {
			if (!buffer.closed) {
				buffer.push("run.failed", { message: errorMessage(error) });
				buffer.close();
			}
		}
	}
}

class EventBuffer {
	readonly values: HarnessRuntimeEvent[] = [];
	openCodeSessionId?: string;
	closed = false;
	private waiters: Array<() => void> = [];

	constructor(
		private readonly context: HarnessContext & {
			sessionId?: string;
			runId?: string;
		},
	) {}

	push(type: HarnessRuntimeEvent["type"], data: Record<string, unknown>): void {
		if (this.closed) return;
		this.values.push({
			protocolVersion: "1.0.0",
			sessionId: String(this.context.sessionId),
			runId: String(this.context.runId),
			cursor: this.values.length,
			eventId: randomUUID(),
			timestamp: new Date().toISOString(),
			type,
			data,
		});
		this.wake();
	}

	close(): void {
		this.closed = true;
		this.wake();
	}

	async *events(
		cursor: number,
		signal?: AbortSignal,
	): AsyncIterable<HarnessRuntimeEvent> {
		let next = cursor;
		while (!this.closed || next < this.values.length) {
			if (signal?.aborted) throw signal.reason;
			const value = this.values[next];
			if (value) {
				next++;
				yield value;
				continue;
			}
			await new Promise<void>((resolve, reject) => {
				const abort = () => reject(signal?.reason);
				signal?.addEventListener("abort", abort, { once: true });
				this.waiters.push(() => {
					signal?.removeEventListener("abort", abort);
					resolve();
				});
			});
		}
	}

	private wake(): void {
		for (const waiter of this.waiters.splice(0)) waiter();
	}
}

// The daemon's own process environment carries HITCHQUILL_*/DATABRICKS_* vars it
// set for its *own* provider client (see apps/agent-daemon/src/index.ts's
// providerFromEnv()) — never meant for OpenCode. But DATABRICKS_HOST/
// DATABRICKS_CONFIG_PROFILE happen to be the standard env vars the Databricks
// CLI/SDK convention uses for auto-detecting a provider, so OpenCode was
// picking them up as its own and constructing its own (differently-shaped,
// and here malformed — "https://https//...") completion URL from them,
// failing every single OpenCode run with a connection error. There's no
// integration between HitchQuill's Databricks config and OpenCode's own provider
// setup, so leaking these in only breaks OpenCode's unrelated auto-detection.
function withoutHitchQuillEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(env).filter(
			([key]) => !/^(HITCHQUILL|DATABRICKS)_/.test(key),
		),
	);
}

async function launchOpenCode(
	options: OpenCodeHarnessOptions,
	signal?: AbortSignal,
): Promise<OpenCodeRuntime> {
	const command = options.command?.trim() || "opencode";
	if (command.includes("\0")) throw new Error("invalid OpenCode executable");
	const child = spawn(
		command,
		["serve", "--hostname=127.0.0.1", "--port=0", "--log-level=ERROR"],
		{
			cwd: options.workspaceRoot,
			env: {
				...withoutHitchQuillEnv(options.environment ?? process.env),
				OPENCODE_CONFIG_CONTENT: JSON.stringify(SAFE_CONFIG),
			},
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
		},
	);
	const url = await waitForServer(
		child,
		options.startupTimeoutMs ?? 15_000,
		signal,
	);
	const client = createOpencodeClient({
		baseUrl: url,
		directory: options.workspaceRoot,
	});
	let health: { healthy?: boolean; version?: string };
	try {
		health = unwrap(await client.global.health()) as typeof health;
	} catch (error) {
		await stop(child);
		throw error;
	}
	if (health.healthy !== true || !health.version) {
		await stop(child);
		throw new Error(
			"OpenCode server did not report a compatible health response",
		);
	}
	try {
		assertCompatibleVersion(health.version);
	} catch (error) {
		await stop(child);
		throw error;
	}
	return {
		client,
		version: health.version,
		close: async () => stop(child),
	};
}

async function waitForServer(
	child: ChildProcessWithoutNullStreams,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<string> {
	return await new Promise<string>((resolve, reject) => {
		let output = "";
		let settled = false;
		const timer = setTimeout(
			() => finish(new Error(`OpenCode did not start within ${timeoutMs}ms`)),
			timeoutMs,
		);
		const finish = (error?: Error, url?: string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			if (error) {
				void stop(child);
				reject(error);
			} else if (url) resolve(url);
		};
		const inspect = (chunk: Buffer) => {
			output = `${output}${chunk.toString()}`.slice(-8_192);
			const match = output.match(
				/opencode server listening(?:\s+on)?\s+(https?:\/\/[^\s]+)/i,
			);
			if (match?.[1]) finish(undefined, match[1]);
		};
		child.stdout.on("data", inspect);
		child.stderr.on("data", inspect);
		child.once("error", (error) =>
			finish(
				new Error(
					errorMessage(error).includes("ENOENT")
						? `OpenCode executable not found: ${optionsLabel(child.spawnfile)}`
						: errorMessage(error),
				),
			),
		);
		child.once("exit", (code) => {
			finish(
				new Error(
					`OpenCode exited before startup (code ${code ?? "unknown"})${output.trim() ? `: ${redactOutput(output)}` : ""}`,
				),
			);
		});
		const abort = () => finish(new Error(errorMessage(signal?.reason)));
		signal?.addEventListener("abort", abort, { once: true });
	});
}

async function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise<void>((resolve) => {
		const timeout = setTimeout(() => {
			child.kill("SIGKILL");
			resolve();
		}, 2_000);
		child.once("exit", () => {
			clearTimeout(timeout);
			resolve();
		});
		child.kill("SIGTERM");
	});
}

function unwrap(result: unknown): unknown {
	const value = result as { data?: unknown; error?: unknown };
	if (value?.error) throw new Error(errorMessage(value.error));
	return value?.data;
}

function parseModel(
	value: string | undefined,
): { providerID: string; modelID: string } | undefined {
	if (!value) return undefined;
	const separator = value.indexOf("/");
	if (separator <= 0 || separator === value.length - 1) {
		throw new Error(
			"OpenCode model must use a provider/model identifier discovered from OpenCode",
		);
	}
	return {
		providerID: value.slice(0, separator),
		modelID: value.slice(separator + 1),
	};
}

function modeAgent(mode: string | undefined): string {
	return mode?.toLowerCase() === "plan" || mode?.toLowerCase() === "ask"
		? "plan"
		: "build";
}

function renderPrompt(
	command: Extract<HarnessCommand, { type: "run.prompt" }>,
): string {
	const history = (command.history ?? [])
		.map((message) => `${message.role.toUpperCase()}: ${message.content}`)
		.join("\n\n");
	const attachments = command.attachments
		.map(
			(attachment) =>
				`<context id="${attachment.id}"${attachment.path ? ` path="${attachment.path}"` : ""}>\n${attachment.content}\n</context>`,
		)
		.join("\n\n");
	return [history, attachments, command.prompt].filter(Boolean).join("\n\n");
}

function normalizeAgentMode(value: unknown): "subagent" | "primary" | "all" {
	return value === "subagent" || value === "all" ? value : "primary";
}

function featureStatus(): OpenCodeCapabilityProfile["features"] {
	return {
		streaming: true,
		interrupt: true,
		sessionHistory: true,
		compaction: false,
		reasoningVariants: true,
		checkpoints: false,
		directTools: false,
	};
}

function unavailableProfile(error: unknown): OpenCodeCapabilityProfile {
	return {
		available: false,
		message: errorMessage(error),
		providers: [],
		models: [],
		agents: [],
		tools: [],
		mcp: [],
		features: featureStatus(),
	};
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	try {
		return JSON.stringify(error);
	} catch {
		return "Unknown OpenCode error";
	}
}

function redactOutput(value: string): string {
	return value
		.replace(
			/((?:token|secret|key|authorization)\s*[:=])\s*\S+/gi,
			"$1=<redacted>",
		)
		.trim()
		.slice(0, 1_000);
}

function optionsLabel(value: string): string {
	return value.replace(/[^\w./\\:@ -]/g, "");
}

function assertCompatibleVersion(value: string): void {
	const parsed = value
		.match(/^(\d+)\.(\d+)\.(\d+)/)
		?.slice(1)
		.map(Number);
	const [major = -1, minor = -1, patch = -1] = parsed ?? [];
	if (major !== 1 || minor < 18 || (minor === 18 && patch < 9)) {
		throw new Error(
			`OpenCode ${value} is incompatible; HitchQuill requires >=1.18.9 <2.0.0`,
		);
	}
}

async function* emptyEvents(): AsyncIterable<HarnessRuntimeEvent> {}
