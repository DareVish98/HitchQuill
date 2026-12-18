import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
	type DaemonRegistry,
	HITCHQUILL_DAEMON_API_VERSION,
	HitchQuillClient,
	isDaemonAlive,
	isDaemonRegistryCompatible,
	JsonLineBuffer,
	type RpcTransport,
	type RunHandle,
	readDaemonRegistry,
	SocketDaemonTransport,
	writeDaemonRegistry,
} from "@hitchquill/client";
import type {
	AgentEvent,
	ApprovalListResult,
	ContextLimits,
	ContextResolveParams,
	ContextResult,
	ContextSearchParams,
	FileEdit,
	ImageAttachment,
	PromptParams,
	ProviderCapabilitiesResult as ProviderCapabilitiesResultType,
	ProviderProfile,
	ReasoningEffort,
	RuntimeConfig,
	Session,
	SessionExportResult,
	SessionWorkLocationListResult,
	SessionWorkLocationResult,
	SkillListResult,
	SkillReadResult,
	WorkLocation,
} from "@hitchquill/protocol";
import {
	CheckpointRestoreParams as CheckpointRestoreSchema,
	ClarificationAnswer as ClarificationAnswerSchema,
	PromptParams as PromptSchema,
} from "@hitchquill/protocol";
import * as vscode from "vscode";
import { artifactServerUrl, serverConfigured } from "./artifacts";
import {
	configuredAutoCategories,
	configuredAutoDescriptions,
} from "./autoCategories";
import { recentDaemonLog, recordDaemonExit, retryPlan } from "./crashRecovery";
import {
	type ArtifactCredentialHub,
	acquireSharedCredentials,
	type CredentialBroker,
	CredentialKey,
	type DaemonCredentials,
	type SessionRecoveryKeyExport,
} from "./credentialBroker";
import { isOrphanedDaemon } from "./daemonOrphan";
import {
	classifyStartupFailure,
	type DaemonReadiness,
	type DaemonStartupPhase,
	RestartFailureLimiter,
} from "./daemonReadiness";
import { promptDatabricksSignIn } from "./databricksSignInPrompt";
import { isBusiness } from "./edition";
import { archiveKeyBoundHistory } from "./historyArchive";
import {
	autoClassifierModel,
	autoModelSelectionEnabled,
	autoModelStrategy,
	autoSortWithModel,
	configuredAutoModelPreferences,
	configuredChatModel,
	configuredSubagentModelPolicy,
} from "./modelConfiguration";
import { optionalPromptDiscovery } from "./promptStartup";
import { appSecrets } from "./secretFile";
import { historyKeyFingerprint, startupFailureApplies } from "./startupFailure";
import { type StopOptions, type StopOutcome, stopChat } from "./stopChat";

export type { AgentEvent } from "@hitchquill/protocol";

type UpdateListener = (
	sessionId: string,
	runId: string,
	event: AgentEvent,
) => void;

export type DaemonStatus = "connected" | "disconnected" | "reconnecting";
export type { StopOutcome };

type StatusListener = (status: DaemonStatus, detail?: string) => void;
type ReadinessListener = (readiness: DaemonReadiness) => void;
type BrokeredChild = ChildProcessWithoutNullStreams & {
	stdio: [Writable, Readable, Readable, Writable];
};

export type ProviderModelSummary = {
	id: string;
	displayName?: string;
	ownedBy?: string;
	state?: string;
	supportsChat?: boolean;
	supportsStreaming?: boolean;
	supportsTools?: boolean;
	supportsImageInput?: boolean;
	supportsImageGeneration?: boolean;
	supportsImageEditing?: boolean;
	supportsReasoningEffort?: boolean;
	reasoningEffortLevels?: ReasoningEffort[];
	contextWindow?: number;
	outputLimit?: number;
	pricePerMillion?: {
		input: number;
		output: number;
		basis: "billing" | "estimate";
	};
};

export type ProviderTestResult = {
	ok: boolean;
	message: string;
	latencyMs: number;
	modelCount?: number;
	selectedModel?: string;
	capabilities?: ProviderCapabilitiesResultType["capabilities"];
	health?: ProviderCapabilitiesResultType["health"];
	issues: ProviderCapabilitiesResultType["issues"];
	diagnostics: string[];
};

const deterministicFakeModel: ProviderModelSummary = {
	id: "deterministic-fake",
	displayName: "Deterministic fake",
	ownedBy: "hitchquill",
	state: "ready",
	supportsChat: true,
	supportsStreaming: true,
	supportsTools: true,
	supportsImageInput: false,
	supportsReasoningEffort: false,
};

function usesDeterministicFakeProvider(): boolean {
	return (
		process.env.HITCHQUILL_SMOKE_PROVIDER === "fake" ||
		process.env.HITCHQUILL_PROVIDER === "fake" ||
		vscode.workspace
			.getConfiguration("hitchquill.provider")
			.get<string>("kind", "local") === "fake"
	);
}

function deterministicFakeCapabilities(
	model = deterministicFakeModel.id,
): ProviderCapabilitiesResultType {
	return {
		protocolVersion: "1.0",
		profileId: "deterministic-fake",
		providerKind: "local",
		selectedModel: model,
		health: "healthy",
		capabilities: {
			chat: true,
			streaming: true,
			tools: true,
			imageInput: false,
			imageGeneration: false,
			imageEditing: false,
			reasoningEffort: false,
			inlineCompletion: true,
			modelDiscovery: true,
			localOffline: true,
		},
		models: [{ ...deterministicFakeModel, source: "local-model" }],
		checkedAt: new Date().toISOString(),
		source: "discovery",
		issues: [],
	};
}

class VsCodeDaemonTransport implements RpcTransport {
	private child?: BrokeredChild;
	private readonly stdoutBuffer = new JsonLineBuffer();
	private stopping = false;
	private restartTimer?: NodeJS.Timeout;
	private starting?: Promise<void>;
	private readonly restartFailures = new RestartFailureLimiter();
	/** Consecutive unexpected stops; reset once a start succeeds. */
	private crashCount = 0;
	private lastStatus?: string;
	private readiness: DaemonReadiness = {
		phase: "spawning",
		state: "stopped",
		recoveryActions: [],
	};
	private readonly messageListeners = new Set<(message: unknown) => void>();
	private readonly closeListeners = new Set<(error?: Error) => void>();
	private readonly statusListeners = new Set<StatusListener>();
	private readonly readinessListeners = new Set<ReadinessListener>();

	constructor(
		private readonly output: vscode.OutputChannel,
		private readonly extensionContext: vscode.ExtensionContext,
		private readonly credentials: CredentialBroker,
		// Explicit working directory for the spawned daemon. Defaults (when
		// omitted) to the current workspace's first folder, same as before --
		// but callers managing a daemon for a repo other than the active
		// workspace (e.g. the cross-repo Agents window) can pin it explicitly.
		private readonly cwdOverride?: string,
	) {}

	get running(): boolean {
		return this.child?.exitCode === null;
	}

	async start(): Promise<void> {
		// Multiple independent callers (session/terminal refresh, chat
		// activation, etc.) can all reach start() before the first call's
		// spawn() assigns this.child, since everything before that point is
		// async (config reads, credential lookup). Without this in-flight
		// guard, each concurrent caller would pass the `this.running` check
		// and spawn its own daemon process.
		if (this.starting) return this.starting;
		this.starting = this.startInternal().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	/**
	 * Everything about how to spawn the bundled daemon that comes from user
	 * config/credentials rather than from *how* it's connected to
	 * afterwards (interactive stdio here, or `--registry <path>` for
	 * `HybridDaemonTransport`'s shared-daemon attempt) -- split out so both
	 * paths build the exact same command/args/env/credentials instead of
	 * one drifting from the other over time.
	 */
	async buildSpawnConfig(): Promise<{
		command: string;
		args: string[];
		cwd: string;
		env: NodeJS.ProcessEnv;
		credentials: DaemonCredentials;
	}> {
		const config = vscode.workspace.getConfiguration("hitchquill.daemon");
		const configuredCommand = config.get<string>("command", "").trim();
		const configuredArgs = config.get<string[]>("args", []);
		const bundledDaemon = vscode.Uri.joinPath(
			this.extensionContext.extensionUri,
			"daemon",
			"hitchquill-agent.mjs",
		).fsPath;
		const command = configuredCommand || process.execPath;
		// The bundled daemon runs under the editor's own Node, whose default heap
		// (a few GB) ran out on workspaces with many large chats, closing the socket
		// under a running chat. It only takes the memory if it needs it.
		const args =
			configuredArgs.length > 0
				? configuredArgs
				: ["--max-old-space-size=8192", bundledDaemon];
		const packagedNodeModules = resolve(
			this.extensionContext.extensionUri.fsPath,
			"..",
			"..",
			"node_modules.asar",
		);
		const provider = vscode.workspace.getConfiguration("hitchquill.provider");
		const providerKind = usesDeterministicFakeProvider()
			? "fake"
			: provider.get<string>("kind", "local");
		const databricksAuth = provider.get<string>("databricksAuth", "cli");
		this.advance("credential-bootstrap");
		const credentials = await this.credentials.daemonCredentials({
			providerKind,
			databricksAuth,
		});
		const unattended = vscode.workspace.getConfiguration(
			"hitchquill.unattended",
		);
		const harness = vscode.workspace.getConfiguration("hitchquill.harness");
		const opencode = vscode.workspace.getConfiguration("hitchquill.opencode");
		const commandPolicy = vscode.workspace
			.getConfiguration("hitchquill")
			.get<"always-ask" | "sandbox" | "always-run">(
				"commandExecutionPolicy",
				"always-ask",
			);
		const cwd =
			this.cwdOverride ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
			homedir();
		const env: NodeJS.ProcessEnv = {
			...process.env,
			...(!configuredCommand ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
			...(!configuredCommand
				? {
						NODE_PATH: [packagedNodeModules, process.env.NODE_PATH]
							.filter(Boolean)
							.join(delimiter),
					}
				: {}),
			// Trust the operating system's certificate store, as the browser
			// does. An app opened from the Dock doesn't get the shell's
			// environment, so company-internal HTTPS (the control plane, artifact
			// sign-in, publishing) failed with "fetch failed" in the daemon while
			// working in the browser. Ignored by runtimes that predate it.
			NODE_USE_SYSTEM_CA: process.env.NODE_USE_SYSTEM_CA ?? "1",
			HITCHQUILL_CREDENTIAL_FD: "3",
			// Clicking and typing in other apps is on in both editions; set
			// HITCHQUILL_APP_INPUT=off to switch it off.
			HITCHQUILL_APP_INPUT: process.env.HITCHQUILL_APP_INPUT ?? "on",
			// How long an allowed app or tab stays allowed (the daemon keeps it
			// between 5 minutes and 8 hours).
			HITCHQUILL_APP_GRANT_MINUTES: String(
				vscode.workspace
					.getConfiguration("hitchquill.computerUse")
					.get<number>("grantMinutes", 30),
			),
			HITCHQUILL_TRUSTED_HOSTS: trustedHostsSetting(),
			HITCHQUILL_ARTIFACT_SERVER_URL: artifactServerUrl(),
			// No server configured: the daemon offers nothing that needs one and
			// sends nothing to one.
			HITCHQUILL_LOCAL_ONLY: serverConfigured() ? "" : "1",
			// Plugin marketplaces (an organisation's build lists its own).
			HITCHQUILL_MARKETPLACES:
				process.env.HITCHQUILL_MARKETPLACES ??
				JSON.stringify(
					vscode.workspace
						.getConfiguration("hitchquill.plugins")
						.get<unknown[]>("marketplaces", []),
				),
			HITCHQUILL_PROVIDER_CAPABILITY_CACHE: join(
				this.extensionContext.globalStorageUri.fsPath,
				"provider-capabilities-v1.json",
			),
			HITCHQUILL_PROVIDER: providerKind,
			// The organisation's Unity Catalog cost and rate tables (none by
			// default; see the daemon's databricks-tables.ts).
			HITCHQUILL_DATABRICKS_COST_HISTORY_TABLE: provider.get(
				"databricksCostHistoryTable",
				"",
			),
			HITCHQUILL_DATABRICKS_MODEL_PRICING_TABLE: provider.get(
				"databricksModelPricingTable",
				"",
			),
			HITCHQUILL_DATABRICKS_REQUEST_COST_TABLE: provider.get(
				"databricksRequestCostTable",
				"",
			),
			HITCHQUILL_LOCAL_SERVER: provider.get("localServer", "ollama"),
			HITCHQUILL_LOCAL_ALLOW_EXTERNAL: String(
				provider.get("allowExternal", false),
			),
			HITCHQUILL_OPENAI_BASE_URL: provider.get(
				"baseUrl",
				"http://127.0.0.1:11434/v1",
			),
			// `.get(key, default)` only falls back when the setting is
			// *absent* -- an explicitly empty string (a real, observed user
			// setting, e.g. when relying on auto model selection) passes
			// through unchanged and fails the daemon's non-empty
			// `defaultModel` config validation, crash-looping it. `|| "..."`
			// catches that case too.
			HITCHQUILL_MODEL:
				vscode.workspace
					.getConfiguration("hitchquill")
					.get<string>("model", "qwen2.5-coder") || "qwen2.5-coder",
			HITCHQUILL_MODEL_SELECTION: autoModelSelectionEnabled()
				? "auto"
				: vscode.workspace
						.getConfiguration("hitchquill")
						.get("modelSelection", "manual"),
			HITCHQUILL_AUTO_MODEL_STRATEGY: autoModelStrategy(),
			HITCHQUILL_AUTO_MODEL_PRICE_HINTS_JSON: JSON.stringify(
				vscode.workspace
					.getConfiguration("hitchquill.autoModel")
					.get("priceHints", {}),
			),
			HITCHQUILL_AUTO_MODEL_PRICE_WAREHOUSE_ID: vscode.workspace
				.getConfiguration("hitchquill.provider")
				.get("databricksSqlWarehouseId", ""),
			HITCHQUILL_DEFAULT_HARNESS: harness.get("default", "opencode"),
			HITCHQUILL_OPENCODE_COMMAND: opencode.get("command", "opencode"),
			HITCHQUILL_OPENCODE_MODEL: opencode.get("model", ""),
			HITCHQUILL_OPENCODE_AGENT: opencode.get("agent", ""),
			HITCHQUILL_OPENCODE_VARIANT: opencode.get("variant", ""),
			HITCHQUILL_AUTO_SORT_WITH_MODEL: String(autoSortWithModel()),
			HITCHQUILL_AUTO_CLASSIFIER_MODEL: autoClassifierModel(),
			HITCHQUILL_AUTO_CATEGORIES_JSON: JSON.stringify(
				configuredAutoCategories(),
			),
			HITCHQUILL_AUTO_DESCRIPTIONS_JSON: JSON.stringify(
				configuredAutoDescriptions(),
			),
			HITCHQUILL_AUTO_MODEL_PREFERENCES_JSON: JSON.stringify(
				configuredAutoModelPreferences(),
			),
			HITCHQUILL_SUBAGENT_MODEL_POLICY_JSON: JSON.stringify(
				configuredSubagentModelPolicy(),
			),
			HITCHQUILL_UTILITY_MODEL: vscode.workspace
				.getConfiguration("hitchquill.models")
				.get("utility", ""),
			HITCHQUILL_RUN_BUDGET_USD: String(
				vscode.workspace
					.getConfiguration("hitchquill.cost")
					.get("runBudgetUsd", 10),
			),
			HITCHQUILL_CHAT_BUDGET_USD: String(
				vscode.workspace
					.getConfiguration("hitchquill.cost")
					.get("chatBudgetUsd", 0),
			),
			HITCHQUILL_RUN_BUDGET_STOP_MULTIPLE: String(
				vscode.workspace
					.getConfiguration("hitchquill.cost")
					.get("stopAtBudgetMultiple", 0),
			),
			HITCHQUILL_SUBAGENT_EXPLORE_MODEL: vscode.workspace
				.getConfiguration("hitchquill.subagents")
				.get("exploreOnUtilityModel", true)
				? "auto"
				: "same",
			HITCHQUILL_EDITION: isBusiness() ? "business" : "developer",
			// This window answers the agent's requests for the app's views and
			// data, a cloud task's log and a proposed cloud task's card. A daemon
			// started by any other host does not set this, so it never offers them.
			HITCHQUILL_APP_BRIDGE: "on",
			HITCHQUILL_CONTEXT_PRUNE:
				vscode.workspace
					.getConfiguration("hitchquill.cost")
					.get<string>("contextPrune", "auto") === "off"
					? "off"
					: "auto",
			HITCHQUILL_TOOL_RESULT_RETENTION_DAYS: String(
				vscode.workspace
					.getConfiguration("hitchquill.cost")
					.get("toolResultRetentionDays", 14),
			),
			HITCHQUILL_MODEL_CONTEXT_WINDOW: String(
				provider.get("manualContextWindow", 0),
			),
			HITCHQUILL_MODEL_OUTPUT_LIMIT: String(
				provider.get("manualOutputLimit", 0),
			),
			HITCHQUILL_COMMAND_POLICY: commandPolicy,
			HITCHQUILL_SESSION_RETENTION_DAYS: String(
				vscode.workspace
					.getConfiguration("hitchquill")
					.get("localHistoryRetentionDays", 0),
			),
			HITCHQUILL_ALLOW_PROVIDER_SUMMARIES: String(
				vscode.workspace
					.getConfiguration("hitchquill.context")
					.get("allowProviderSummaries", false),
			),
			HITCHQUILL_UNATTENDED_ENABLED: String(unattended.get("enabled", false)),
			HITCHQUILL_UNATTENDED_AC_ONLY: String(
				unattended.get("acPowerOnly", true),
			),
			HITCHQUILL_UNATTENDED_MAX_MS: String(
				unattended.get("maxDurationMinutes", 60) * 60_000,
			),
			DATABRICKS_HOST: provider.get("databricksHost", ""),
			DATABRICKS_API_MODE: provider.get(
				"databricksApiSurface",
				"serving-endpoints",
			),
			DATABRICKS_CONFIG_PROFILE: provider.get(
				"databricksCliProfile",
				"DEFAULT",
			),
			DATABRICKS_CLIENT_ID: provider.get("databricksClientId", ""),
			// Passed as JSON since it's a config array (fixed per-endpoint
			// reasoning-effort levels + which API shape each needs), same
			// pattern as the auto-model-preference/subagent-policy JSON env
			// vars below — this used to just never be sent at all, so the
			// daemon's own reasoningEffortModels was hardcoded to [] (see
			// index.ts) regardless of what was configured in settings.
			HITCHQUILL_DATABRICKS_REASONING_EFFORT_MODELS_JSON: JSON.stringify(
				parseReasoningEffortModels(provider),
			),
			HITCHQUILL_DATABRICKS_ENDPOINT_PREFIX: provider.get(
				"databricksEndpointPrefix",
				"databricks-",
			),
			HITCHQUILL_DATABRICKS_ENDPOINT_TASK: provider.get(
				"databricksEndpointTask",
				"llm/v1/chat",
			),
			HITCHQUILL_DATABRICKS_ENDPOINT_TAG_KEY: provider.get(
				"databricksEndpointTagKey",
				"",
			),
			HITCHQUILL_DATABRICKS_ENDPOINT_TAG_VALUE: provider.get(
				"databricksEndpointTagValue",
				"",
			),
			HITCHQUILL_DATABRICKS_ONLY_READY_ENDPOINTS: String(
				provider.get("databricksOnlyReadyEndpoints", true),
			),
		};
		return { command, args, cwd, env, credentials };
	}

	private async startInternal(): Promise<void> {
		if (this.running) return;
		if (this.restartTimer) {
			clearTimeout(this.restartTimer);
			this.restartTimer = undefined;
		}
		this.advance("spawning");
		const { command, args, cwd, env, credentials } =
			await this.buildSpawnConfig();
		this.stopping = false;
		this.emitStatus("reconnecting");
		this.output.appendLine(`Starting ${command} ${args.join(" ")}`);
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe", "pipe"],
		}) as unknown as BrokeredChild;
		this.child = child;
		child.once("error", (error) => this.closed(child, error));
		child.once("exit", (code, signal) => {
			if (!this.stopping)
				recordDaemonExit(
					{ code, signal, phase: this.readiness.phase },
					this.crashCount + 1,
				);
			this.closed(
				child,
				this.stopping
					? undefined
					: new Error(
							`HitchQuill daemon exited (${code ?? signal ?? "unknown"})`,
						),
			);
		});
		try {
			await writeCredentialBootstrap(child.stdio[3], credentials);
		} catch (error) {
			this.stopping = true;
			child.kill("SIGTERM");
			this.child = undefined;
			throw error;
		}
		this.advance("storage-open");
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (data: string) => {
			this.stdoutBuffer.push(data, (line) => {
				try {
					const message: unknown = JSON.parse(line);
					for (const listener of this.messageListeners) listener(message);
				} catch (error) {
					this.output.appendLine(`Invalid daemon output: ${String(error)}`);
				}
			});
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			this.output.append(chunk);
			recentDaemonLog.push(chunk);
		});
	}

	async send(message: unknown): Promise<void> {
		await this.start();
		const child = this.child;
		if (!child?.stdin.writable) {
			throw new Error("HitchQuill daemon is unavailable");
		}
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

	onStatus(listener: StatusListener): () => void {
		this.statusListeners.add(listener);
		return () => this.statusListeners.delete(listener);
	}

	onReadiness(listener: ReadinessListener): () => void {
		this.readinessListeners.add(listener);
		listener(this.readiness);
		return () => this.readinessListeners.delete(listener);
	}

	get currentReadiness(): DaemonReadiness {
		return this.readiness;
	}

	protocolInitialized(): void {
		this.advance("protocol-initialized");
	}

	providerChecked(result: {
		ok: boolean;
		message: string;
		health?: ProviderCapabilitiesResultType["health"];
	}): void {
		this.advance("provider-checked");
		this.restartFailures.reset();
		this.crashCount = 0;
		if (!result.ok) {
			this.readiness = {
				phase: "ready",
				state: "degraded",
				errorCode:
					result.health === "unauthorized"
						? "PROVIDER_UNAUTHORIZED"
						: result.health === "misconfigured"
							? "PROVIDER_MISCONFIGURED"
							: result.health === "offline"
								? "PROVIDER_OFFLINE"
								: "PROVIDER_UNAVAILABLE",
				message: `${result.message} Chat history remains available.`,
				diagnosticsReference: "hitchquill://diagnostics/provider",
				recoveryActions: ["configure-provider", "open-diagnostics"],
			};
			this.emitReadiness();
			this.emitStatus("connected", this.readiness.message);
			return;
		}
		this.readiness = { phase: "ready", state: "ready", recoveryActions: [] };
		this.emitReadiness();
		this.emitStatus("connected");
	}

	initializationFailed(error: unknown): void {
		const failure = classifyStartupFailure(error);
		this.readiness = {
			phase: this.readiness.phase,
			state: "failed",
			...failure,
		};
		this.emitReadiness();
		this.stopping = true;
		const child = this.child;
		this.child = undefined;
		if (child?.exitCode === null) child.kill("SIGTERM");
		this.emitStatus(
			"disconnected",
			`${failure.message} (${failure.errorCode})`,
		);
	}

	async restart(): Promise<void> {
		await this.stop();
		await this.start();
	}

	async stop(): Promise<void> {
		this.stopping = true;
		if (this.restartTimer) clearTimeout(this.restartTimer);
		this.restartTimer = undefined;
		const child = this.child;
		this.child = undefined;
		this.stdoutBuffer.clear();
		if (!child || child.exitCode !== null) return;
		const exited = new Promise<void>((resolve) =>
			child.once("exit", () => resolve()),
		);
		child.kill("SIGTERM");
		await exited;
	}

	private closed(child: ChildProcessWithoutNullStreams, error?: Error): void {
		if (this.child !== child) return;
		this.child = undefined;
		this.stdoutBuffer.clear();
		let shouldRestart =
			!this.stopping &&
			vscode.workspace
				.getConfiguration("hitchquill.daemon")
				.get("autoStart", true);
		let restart = error ? this.restartFailures.record(error) : undefined;
		if (error && !this.stopping) this.crashCount++;
		// A business user cannot fix a stopped daemon, so keep trying (slowly)
		// instead of stopping after a few identical failures. Failures a timer
		// cannot fix (a history key problem) still stop.
		if (restart && !restart.retry) {
			const plan = retryPlan({
				business: true,
				attempt: this.crashCount,
				failure: error?.message,
			});
			if (plan.retry)
				restart = {
					retry: true,
					attempt: this.crashCount,
					delayMs: plan.delayMs,
				};
		}
		if (restart && !restart.retry) shouldRestart = false;
		this.emitStatus(
			shouldRestart ? "reconnecting" : "disconnected",
			error?.message,
		);
		for (const listener of this.closeListeners) listener(error);
		if (shouldRestart) {
			this.output.appendLine(
				`Daemon stopped unexpectedly; restart attempt ${restart?.attempt ?? 1} in ${restart?.delayMs ?? 2_000}ms.`,
			);
			this.restartTimer = setTimeout(
				() =>
					void this.start().catch((restartError) =>
						this.output.appendLine(String(restartError)),
					),
				restart?.delayMs ?? 2_000,
			);
		} else if (restart && !restart.retry) {
			const failure = classifyStartupFailure(error);
			this.readiness = {
				phase: this.readiness.phase,
				state: "failed",
				errorCode: "DAEMON_RESTART_LIMIT_REACHED",
				message:
					"HitchQuill stopped restarting after repeated identical daemon failures.",
				diagnosticsReference: failure.diagnosticsReference,
				recoveryActions: ["open-diagnostics"],
			};
			this.emitReadiness();
			this.emitStatus("disconnected", this.readiness.message);
		}
	}

	private emitStatus(status: DaemonStatus, detail?: string): void {
		const signature = `${status}\0${detail ?? ""}`;
		if (signature === this.lastStatus) return;
		this.lastStatus = signature;
		for (const listener of this.statusListeners) listener(status, detail);
	}

	private advance(phase: DaemonStartupPhase): void {
		this.readiness = { phase, state: "starting", recoveryActions: [] };
		this.emitReadiness();
	}

	private emitReadiness(): void {
		for (const listener of this.readinessListeners) listener(this.readiness);
	}
}

function writeCredentialBootstrap(
	pipe: Writable,
	credentials: DaemonCredentials,
): Promise<void> {
	return new Promise((resolve, reject) => {
		pipe.end(`${JSON.stringify(credentials)}\n`, (error?: Error | null) =>
			error ? reject(error) : resolve(),
		);
	});
}

async function sharedStartupFailure(
	logPath: string,
	startOffset: number,
): Promise<Error | undefined> {
	// The daemon can exit before the credential pipe accepts its first write.
	// In that case EPIPE describes the pipe, not the actual startup failure.
	// Read only a bounded tail and surface known, non-secret recovery codes.
	const codes = [
		"SESSION_STORE_KEY_MISSING",
		"SESSION_STORE_KEY_INVALID",
		"SESSION_STORE_KEY_MISMATCH",
	] as const;
	const log = await open(logPath, "r").catch(() => undefined);
	if (!log) return undefined;
	try {
		const size = (await log.stat()).size;
		if (size <= startOffset) return undefined;
		const buffer = Buffer.alloc(
			Math.min(Math.max(0, size - startOffset), 8192),
		);
		await log.read(buffer, 0, buffer.length, size - buffer.length);
		const tail = buffer.toString("utf8");
		const code = codes.find((candidate) => tail.includes(candidate));
		return code ? new Error(code) : undefined;
	} finally {
		await log.close();
	}
}

/**
 * Same registry/socket-path convention `apps/hitchquill-cli/src/daemon.ts`'s
 * `supervisedTransport` uses, deliberately -- a repo a CLI invocation and an
 * editor window (or several) both touch resolves to the exact same
 * `~/.hitchquill/daemon/<hash>.{json,sock}` pair, so whichever one gets there
 * first is the one everyone else attaches to, cross-process-kind included.
 */
function sharedDaemonPaths(workspace: string): {
	registryPath: string;
	endpoint: string;
	stateRoot: string;
	runtimeRoot: string;
} {
	const resolved = resolve(workspace);
	const key = createHash("sha256").update(resolved).digest("hex").slice(0, 20);
	const stateRoot = resolve(
		process.env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"daemon",
	);
	const runtimeRoot =
		process.platform === "win32"
			? stateRoot
			: resolve(
					process.env.XDG_RUNTIME_DIR ?? tmpdir(),
					`hitchquill-${typeof process.getuid === "function" ? process.getuid() : "user"}`,
				);
	return {
		registryPath: resolve(stateRoot, `${key}.json`),
		endpoint:
			process.platform === "win32"
				? `\\\\.\\pipe\\hitchquill-${key}`
				: resolve(runtimeRoot, `${key}.sock`),
		stateRoot,
		runtimeRoot,
	};
}

async function sharedEndpointAvailable(endpoint: string): Promise<boolean> {
	if (process.platform === "win32") return true;
	return stat(endpoint).then(
		(info) => info.isSocket(),
		() => false,
	);
}

async function sharedEndpointListening(endpoint: string): Promise<boolean> {
	if (process.platform === "win32") return false;
	return new Promise((resolveListening) => {
		const socket = createConnection(endpoint);
		let settled = false;
		const finish = (listening: boolean) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolveListening(listening);
		};
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
		socket.setTimeout(500, () => finish(false));
	});
}

/**
 * Owns the shared `SocketDaemonTransport` lifecycle (see its own doc for why
 * sharing one daemon across windows enables cross-window streaming and
 * reliable run status). The legacy private transport remains the source of
 * spawn configuration and credentials, but is deliberately not started as a
 * fallback: two daemons opening the same workspace history caused the exact
 * OOM/restart loop this transport is intended to prevent.
 */
class HybridDaemonTransport implements RpcTransport {
	private readonly fallback: VsCodeDaemonTransport;
	private readonly socket: SocketDaemonTransport;
	/** Where the shared daemon writes its log, for support details. */
	readonly logPath: string;
	private active: RpcTransport | undefined;
	private starting?: Promise<void>;
	private stopping = false;
	private restartTimer?: NodeJS.Timeout;
	// Explicit restarts reset this flag. Automatic reconnects continue using
	// the shared daemon so a slow startup never creates a second daemon that
	// competes for the same workspace history and socket.
	private preferSocket = true;
	private reportedSharedFailure?: string;
	/** Consecutive failed reconnects to the shared daemon. */
	private reconnectAttempt = 0;
	private readonly messageListeners = new Set<(message: unknown) => void>();
	private readonly closeListeners = new Set<(error?: Error) => void>();
	private readonly statusListeners = new Set<StatusListener>();

	constructor(
		private readonly output: vscode.OutputChannel,
		extensionContext: vscode.ExtensionContext,
		credentials: CredentialBroker,
		cwdOverride?: string,
	) {
		this.fallback = new VsCodeDaemonTransport(
			output,
			extensionContext,
			credentials,
			cwdOverride,
		);
		const workspace =
			cwdOverride ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
			homedir();
		const paths = sharedDaemonPaths(workspace);
		this.logPath = resolve(
			paths.stateRoot,
			`${basename(paths.registryPath, ".json")}.log`,
		);
		this.socket = new SocketDaemonTransport(paths.registryPath, () =>
			this.launchShared(workspace, paths),
		);
	}

	get running(): boolean {
		return this.active === this.fallback
			? this.fallback.running
			: !!this.active;
	}

	async start(): Promise<void> {
		this.starting ??= this.startInternal().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	private async startInternal(): Promise<void> {
		this.stopping = false;
		if (this.active) return;
		this.emitStatus("reconnecting");
		if (this.preferSocket) {
			try {
				// Two failed attempts to reach the shared daemon means it is wedged
				// or gone: restart it instead of trying the same connection again.
				if (this.reconnectAttempt >= 2) {
					this.output.appendLine(
						"Could not reach the shared daemon; restarting it.",
					);
					await withTimeout(this.socket.restart(), 90_000);
				} else await withTimeout(this.socket.start(), 90_000);
				this.active = this.socket;
				this.reconnectAttempt = 0;
				this.reportedSharedFailure = undefined;
				this.output.appendLine("Attached to a shared HitchQuill daemon.");
			} catch (error) {
				const failure = String(error);
				if (failure !== this.reportedSharedFailure) {
					this.reportedSharedFailure = failure;
					this.output.appendLine(
						`Shared daemon unavailable (${failure}). A private fallback was not started because concurrent daemons can corrupt or exhaust workspace history.`,
					);
				}
				throw error;
			}
		}
		if (!this.active)
			throw new Error("HitchQuill shared daemon is unavailable");
		this.active.onMessage((message) => {
			for (const listener of this.messageListeners) listener(message);
		});
		this.active.onClose?.((error) => this.closed(error));
		this.emitStatus("connected");
	}

	private closed(error?: Error): void {
		// `VsCodeDaemonTransport` already restarts *itself* on close (its own
		// `closed()`, same object either way -- `this.fallback`/`this.active`
		// don't change identity across that respawn, so nothing here needs
		// to react to it) -- scheduling a second, independent reconnect on
		// top of that would race its spawn with this one. Only
		// `SocketDaemonTransport` has no such self-healing of its own, so
		// only its closure needs Hybrid to actually drive the reconnect.
		const wasSocket = this.active === this.socket;
		for (const listener of this.closeListeners) listener(error);
		if (this.stopping || !wasSocket) return;
		recordDaemonExit(
			{
				message: error?.message ? "shared daemon connection closed" : undefined,
			},
			this.reconnectAttempt + 1,
		);
		this.emitStatus("reconnecting", error?.message);
		this.active = undefined;
		this.scheduleReconnect();
	}

	/**
	 * Reconnects to (or relaunches) the shared daemon. A failed attempt used to
	 * end the retrying, leaving the window "reconnecting" for good; now it backs
	 * off and tries again. A business user is never abandoned; a developer gets
	 * a clear stop after a few attempts, and a failure a timer cannot fix (a
	 * history key problem) stops for everyone.
	 */
	private scheduleReconnect(): void {
		if (this.stopping) return;
		const plan = retryPlan({
			business: isBusiness(),
			attempt: this.reconnectAttempt + 1,
			failure: this.reportedSharedFailure,
		});
		if (!plan.retry) {
			this.emitStatus("disconnected", this.reportedSharedFailure);
			return;
		}
		this.restartTimer = setTimeout(
			() => {
				void this.start().catch((restartError) => {
					this.output.appendLine(String(restartError));
					this.reconnectAttempt++;
					this.scheduleReconnect();
				});
			},
			this.reconnectAttempt === 0 ? 2_000 : plan.delayMs,
		);
	}

	private async launchShared(
		workspace: string,
		paths: ReturnType<typeof sharedDaemonPaths>,
	): Promise<DaemonRegistry> {
		const { registryPath, endpoint, stateRoot, runtimeRoot } = paths;
		// A fresh profile has no daemon directory yet. Create it before trying
		// to acquire the launch lock, which is stored inside that directory.
		await mkdir(stateRoot, { recursive: true, mode: 0o700 });
		await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
		// Different transport instances (the editor chat, Agents window, and
		// additional windows) can all decide the registry is stale at the same
		// time. The in-memory `starting` promise only deduplicates calls on one
		// instance, so use an atomic filesystem lock to elect exactly one daemon
		// launcher across the whole app/process set.
		const launchLockPath = `${registryPath}.launch.lock`;
		let launchLock: Awaited<ReturnType<typeof open>> | undefined;
		for (let attempt = 0; attempt < 3_600 && !launchLock; attempt++) {
			const current = await readDaemonRegistry(registryPath).catch(
				() => undefined,
			);
			// A history key mismatch cannot repair itself on a timer, so a launch
			// stops while the same key is in use. A marker from another key (or
			// from before keys were recorded) is out of date: clear it and try.
			if (current?.startupFailureCode) {
				const spawn = current.startupFailureKeyId
					? await this.fallback.buildSpawnConfig()
					: undefined;
				if (
					startupFailureApplies(
						current,
						spawn?.credentials.sessionEncryptionKey,
					)
				)
					throw new Error(current.startupFailureCode);
				await writeDaemonRegistry(registryPath, {
					...current,
					startupFailureCode: undefined,
					startupFailedAt: undefined,
					startupFailureKeyId: undefined,
				}).catch(() => undefined);
				continue;
			}
			if (
				current?.ready &&
				current.pid &&
				isDaemonRegistryCompatible(current) &&
				isDaemonAlive(current.pid) &&
				!(await isOrphanedDaemon(current.pid)) &&
				(await sharedEndpointAvailable(current.endpoint))
			) {
				return current;
			}
			try {
				launchLock = await open(launchLockPath, "wx", 0o600);
				await launchLock.writeFile(`${process.pid}\n`);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const owner = Number.parseInt(
					(await readFile(launchLockPath, "utf8").catch(() => "0")).trim(),
					10,
				);
				if (!isDaemonAlive(owner)) {
					await unlink(launchLockPath).catch(() => undefined);
					continue;
				}
				await new Promise((resolveWait) => setTimeout(resolveWait, 25));
			}
		}
		if (!launchLock) {
			throw new Error("shared daemon launch lock timed out after 90 seconds");
		}
		try {
			const previous = await readDaemonRegistry(registryPath).catch(
				() => undefined,
			);
			if (
				previous?.pid &&
				isDaemonAlive(previous.pid) &&
				!isDaemonRegistryCompatible(previous)
			) {
				throw new Error(
					"An older HitchQuill daemon is still running for this workspace. Close the older HitchQuill app before starting a new daemon; its socket and chat history will not be replaced.",
				);
			}
			if (
				previous?.pid &&
				isDaemonRegistryCompatible(previous) &&
				isDaemonAlive(previous.pid)
			) {
				// A live process with a ready registry but no socket cannot accept
				// clients. Give a freshly starting daemon a short grace period, but
				// replace a stale one without another 90-second readiness wait.
				const recentlyStarted =
					Date.now() - Date.parse(previous.startedAt) < 10_000;
				// One left by an app that has quit is stopped, not reused: macOS no
				// longer lets it control other apps (see isOrphanedDaemon).
				const orphaned = await isOrphanedDaemon(previous.pid);
				const maxAttempts = orphaned
					? 0
					: previous.ready
						? recentlyStarted
							? 400
							: 1
						: 3_600;
				for (let attempt = 0; attempt < maxAttempts; attempt++) {
					const current = await readDaemonRegistry(registryPath).catch(
						() => previous,
					);
					if (
						current.ready &&
						(await sharedEndpointAvailable(current.endpoint))
					)
						return current;
					await new Promise((resolveWait) => setTimeout(resolveWait, 25));
				}
				// A live daemon that has not become ready after 90 seconds is wedged.
				// Stop that exact process before replacing it; never overlap two daemon
				// instances against the same workspace state.
				try {
					process.kill(previous.pid, "SIGTERM");
				} catch {
					// It may have exited between the liveness check and the signal.
				}
				for (
					let attempt = 0;
					attempt < 100 && isDaemonAlive(previous.pid);
					attempt++
				) {
					await new Promise((resolveWait) => setTimeout(resolveWait, 20));
				}
			}
			const { command, args, cwd, env, credentials } =
				await this.fallback.buildSpawnConfig();
			if (await sharedEndpointListening(endpoint)) {
				throw new Error(
					"Another HitchQuill daemon still owns this workspace socket. Refusing to replace its socket or start a competing daemon.",
				);
			}
			if (process.platform !== "win32")
				await unlink(endpoint).catch(() => undefined);
			const registry: DaemonRegistry = {
				version: 1,
				apiVersion: HITCHQUILL_DAEMON_API_VERSION,
				pid: 0,
				workspace: cwd || workspace,
				endpoint,
				token: randomBytes(32).toString("hex"),
				ready: false,
				startedAt: new Date().toISOString(),
			};
			const recordFatalStartup = async (failure: Error | undefined) => {
				if (failure)
					await writeDaemonRegistry(registryPath, {
						...registry,
						startupFailureCode: failure.message,
						startupFailedAt: new Date().toISOString(),
						startupFailureKeyId: historyKeyFingerprint(
							credentials.sessionEncryptionKey,
						),
					});
			};
			await writeDaemonRegistry(registryPath, registry);
			const logPath = resolve(
				stateRoot,
				`${basename(registryPath, ".json")}.log`,
			);
			const log = await open(logPath, "a", 0o600);
			const logStart = (await log.stat()).size;
			const child = spawn(command, [...args, "--registry", registryPath], {
				cwd,
				env,
				detached: true,
				stdio: ["ignore", log.fd, log.fd, "pipe"],
				windowsHide: true,
			});
			let spawnError: Error | undefined;
			child.on("error", (error) => {
				spawnError = error;
			});
			child.unref();
			try {
				await writeCredentialBootstrap(
					(child.stdio as unknown as [unknown, unknown, unknown, Writable])[3],
					credentials,
				);
			} catch {
				await new Promise((resolveWait) => setTimeout(resolveWait, 50));
				const failure = await sharedStartupFailure(logPath, logStart);
				await recordFatalStartup(failure);
				throw (
					failure ??
					spawnError ??
					new Error(
						"Shared daemon closed its credential pipe before startup. Check the daemon log.",
					)
				);
			} finally {
				await log.close();
			}
			this.output.appendLine(
				`Started shared HitchQuill daemon (pid=${child.pid ?? "unknown"}).`,
			);
			// Keep the launch lock until the child has published a *ready*
			// registry. Releasing it with pid=0 lets every waiting extension
			// host start another daemon, replacing the socket under live clients.
			for (let attempt = 0; attempt < 3_600; attempt++) {
				const current = await readDaemonRegistry(registryPath).catch(
					() => undefined,
				);
				if (
					current?.ready &&
					current.pid === child.pid &&
					(await sharedEndpointAvailable(current.endpoint))
				)
					return current;
				if (child.exitCode !== null || child.signalCode !== null) {
					const failure = await sharedStartupFailure(logPath, logStart);
					await recordFatalStartup(failure);
					throw (
						failure ??
						spawnError ??
						new Error("shared HitchQuill daemon exited before it became ready")
					);
				}
				await new Promise((resolveWait) => setTimeout(resolveWait, 25));
			}
			throw new Error(
				"shared HitchQuill daemon did not become ready within 90 seconds",
			);
		} finally {
			await launchLock.close().catch(() => undefined);
			await unlink(launchLockPath).catch(() => undefined);
		}
	}

	async send(message: unknown): Promise<void> {
		await this.start();
		if (!this.active) throw new Error("HitchQuill daemon is unavailable");
		await this.active.send(message);
	}

	onMessage(listener: (message: unknown) => void): () => void {
		this.messageListeners.add(listener);
		return () => this.messageListeners.delete(listener);
	}

	onClose(listener: (error?: Error) => void): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	onStatus(listener: StatusListener): () => void {
		this.statusListeners.add(listener);
		return () => this.statusListeners.delete(listener);
	}

	onReadiness(listener: ReadinessListener): () => void {
		return this.fallback.onReadiness(listener);
	}

	get currentReadiness(): DaemonReadiness {
		return this.fallback.currentReadiness;
	}

	protocolInitialized(): void {
		this.fallback.protocolInitialized();
	}

	providerChecked(result: {
		ok: boolean;
		message: string;
		health?: ProviderCapabilitiesResultType["health"];
	}): void {
		this.fallback.providerChecked(result);
	}

	initializationFailed(error: unknown): void {
		this.fallback.initializationFailed(error);
	}

	async restart(): Promise<void> {
		if (this.active === this.socket) {
			this.stopping = false;
			this.emitStatus("reconnecting");
			await this.socket.restart();
			this.preferSocket = true;
			this.emitStatus("connected");
			return;
		}
		await this.stop();
		// An explicit, user/command-triggered reconnect (unlike the automatic
		// one after an unexpected close) is worth re-checking the shared
		// daemon for -- see this class's own doc comment on `preferSocket`.
		this.preferSocket = true;
		await this.start();
	}

	async stop(): Promise<void> {
		this.stopping = true;
		if (this.restartTimer) clearTimeout(this.restartTimer);
		this.restartTimer = undefined;
		const active = this.active;
		this.active = undefined;
		await active?.stop?.();
	}

	private emitStatus(status: DaemonStatus, detail?: string): void {
		for (const listener of this.statusListeners) listener(status, detail);
	}
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolveTimeout, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`timed out after ${ms}ms`)),
			ms,
		);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolveTimeout(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * Small keyed pool of `DaemonClient`s, one per repo root. Used by any window
 * (or feature within a window) that needs to talk to more than one repo's
 * daemon at once -- today that's the Agents window's cross-repo session
 * browsing (`crossRepoSessions.ts`) and its multi-root repo workspace
 * bundles (`repoWorkspaces.ts`). A normal single-repo HitchQuill Code window
 * never touches this: it keeps its single top-level `DaemonClient` pinned to
 * `vscode.workspace.workspaceFolders?.[0]` exactly as before.
 */
/** The settings a daemon takes per turn, read from the current configuration. */
export function configuredRuntimeConfig(): RuntimeConfig {
	const cost = vscode.workspace.getConfiguration("hitchquill.cost");
	return {
		utilityModel: vscode.workspace
			.getConfiguration("hitchquill.models")
			.get<string>("utility", ""),
		runBudgetUsd: Number(cost.get("runBudgetUsd", 10)) || 0,
		chatBudgetUsd: Number(cost.get("chatBudgetUsd", 0)) || 0,
		taskFolderDays:
			Number(
				vscode.workspace
					.getConfiguration("hitchquill.cleanup")
					.get("taskFolderDays", 14),
			) || 0,
		runBudgetStopMultiple: Number(cost.get("stopAtBudgetMultiple", 0)) || 0,
		subagentExploreModel: vscode.workspace
			.getConfiguration("hitchquill.subagents")
			.get("exploreOnUtilityModel", true)
			? "auto"
			: "same",
		edition: isBusiness() ? "business" : "developer",
		trustedHosts: trustedHostsSetting(),
		appGrantMinutes: Math.min(
			480,
			Math.max(
				5,
				Math.round(
					Number(
						vscode.workspace
							.getConfiguration("hitchquill.computerUse")
							.get("grantMinutes", 30),
					) || 30,
				),
			),
		),
	};
}

export class DaemonClientPool implements vscode.Disposable {
	private readonly clients = new Map<string, DaemonClient>();

	constructor(
		private readonly output: vscode.OutputChannel,
		private readonly extensionContext: vscode.ExtensionContext,
		private readonly onCreate?: (
			client: DaemonClient,
			repoRoot: string,
		) => void,
	) {}

	get(repoRoot: string): DaemonClient {
		let client = this.clients.get(repoRoot);
		if (!client) {
			client = new DaemonClient(this.output, this.extensionContext, repoRoot);
			this.clients.set(repoRoot, client);
			this.onCreate?.(client, repoRoot);
		}
		return client;
	}

	has(repoRoot: string): boolean {
		return this.clients.has(repoRoot);
	}

	/** Applies an artifact server/token change to every running repo daemon. */
	async configureArtifacts(params: {
		serverUrl?: string;
		token?: string | null;
	}): Promise<void> {
		await Promise.all(
			[...this.clients.values()]
				.filter((client) => client.running)
				.map((client) =>
					client.configureArtifacts(params).catch(() => undefined),
				),
		);
	}

	/** Chat runs the repository daemons are working on right now. */
	get activeRunCount(): number {
		return [...this.clients.values()].reduce(
			(total, client) => total + (client.running ? client.activeRunCount : 0),
			0,
		);
	}

	/** Settings and credentials reach a daemon only when it starts, so a
	 * change has to restart every running repository daemon, not just the
	 * window's own one (which kept old keys, provider and policy otherwise). */
	async restartRunning(): Promise<
		Array<{ repo: string; ok: boolean; error?: string }>
	> {
		return Promise.all(
			[...this.clients.entries()]
				.filter(([, client]) => client.running)
				.map(async ([repo, client]) => {
					try {
						await client.restart();
						return { repo, ok: true };
					} catch (error) {
						return {
							repo,
							ok: false,
							error: error instanceof Error ? error.message : String(error),
						};
					}
				}),
		);
	}

	async updateSubagentModelPolicy(): Promise<void> {
		await Promise.all(
			[...this.clients.values()]
				.filter((client) => client.running)
				.map((client) => client.updateSubagentModelPolicy()),
		);
	}

	/** Gives every running repository daemon the current model routing. */
	async applyModelRouting(): Promise<void> {
		await Promise.all(
			[...this.clients.values()]
				.filter((client) => client.running)
				.map((client) => client.applyModelRouting()),
		);
	}

	/** Gives every running repository daemon the current per-turn settings. */
	async applyRuntimeConfig(): Promise<void> {
		await Promise.all(
			[...this.clients.values()]
				.filter((client) => client.running)
				.map((client) => client.applyRuntimeConfig()),
		);
	}

	/** True when no repository daemon has a chat running. */
	async isIdle(): Promise<boolean> {
		const answers = await Promise.all(
			[...this.clients.values()]
				.filter((client) => client.running)
				.map((client) => client.isIdle()),
		);
		return answers.every(Boolean);
	}

	dispose(): void {
		for (const client of this.clients.values()) {
			void client.stop();
			client.dispose();
		}
		this.clients.clear();
	}
}

/** Per-chat work location choices forwarded with the first prompt. */
export type PromptWorkLocationOptions = {
	mode?: WorkLocation["mode"];
	baseRef?: string;
	worktreeName?: string;
	branchPrefix?: string;
	worktreeDefault?: WorkLocation["mode"];
	takeover?: boolean;
};

/** Maps the extension-facing options onto PromptParams, omitting empty values. */
export function promptWorkLocationFields(
	options: PromptWorkLocationOptions | undefined,
): Partial<PromptParams> {
	if (!options) return {};
	const fields: Partial<PromptParams> = {};
	if (options.mode) fields.workLocationMode = options.mode;
	const baseRef = options.baseRef?.trim();
	if (baseRef) fields.baseRef = baseRef;
	const worktreeName = options.worktreeName?.trim();
	if (worktreeName) fields.worktreeName = worktreeName;
	if (options.branchPrefix !== undefined)
		fields.branchPrefix = options.branchPrefix;
	if (options.worktreeDefault) fields.worktreeDefault = options.worktreeDefault;
	if (options.takeover) fields.takeover = true;
	return fields;
}

export class DaemonClient implements vscode.Disposable {
	readonly workspaceRoot: string | undefined;
	private readonly transport: HybridDaemonTransport;
	/** This client's shared daemon log file. */
	get daemonLogPath(): string {
		return this.transport.logPath;
	}
	private readonly client: HitchQuillClient;
	private readonly credentials: CredentialBroker;
	private readonly artifactCredentials: ArtifactCredentialHub;
	private readonly releaseCredentials: () => void;
	private readonly listeners = new Set<UpdateListener>();
	private readonly activeRuns = new Map<string, RunHandle>();
	private readonly consumers = new Set<Promise<void>>();
	private readonly disposeRefreshTokenRotation: () => void;
	private starting?: Promise<void>;
	private restarting?: Promise<void>;
	private keyMismatchRetried = false;
	private unifiedPermissionModes = false;

	constructor(
		output: vscode.OutputChannel,
		extensionContext: vscode.ExtensionContext,
		// See VsCodeDaemonTransport's cwdOverride: pin this client's daemon to
		// a specific repo root instead of the active workspace's folder.
		cwdOverride?: string,
	) {
		this.workspaceRoot =
			cwdOverride ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const shared = acquireSharedCredentials(
			appSecrets(extensionContext),
			artifactServerUrl,
			(message) => output.appendLine(message),
			extensionContext.globalState,
		);
		this.credentials = shared.broker;
		this.artifactCredentials = shared.hub;
		this.releaseCredentials = shared.release;
		this.transport = new HybridDaemonTransport(
			output,
			extensionContext,
			this.credentials,
			cwdOverride,
		);
		this.client = new HitchQuillClient(this.transport);
		// A side answer or sub-agent report that lands after its run ended has
		// no live run stream; hand it to the chat listeners all the same.
		this.client.onLateSessionEvent((sessionId, runId, event) => {
			for (const listener of this.listeners) listener(sessionId, runId, event);
		});
		// A run the daemon starts itself (a ChatTask child, a queued follow-up, a
		// parent's wake or check-in) has no stream here, so an open chat would
		// show nothing until reopened. Follow it from the start, once.
		this.client.onUnfollowedRunStart((sessionId, runId) => {
			if (this.seenRuns.has(runId)) return;
			this.seenRuns.add(runId);
			void this.client
				.followRun({ sessionId, runId })
				.then((handle) => this.consume(handle))
				.catch(() => this.seenRuns.delete(runId));
		});
		// Any daemon whose Databricks sign-in is missing or dead asks for one
		// sign-in; without it chat, models and usage prices all fail.
		const disposeDatabricksSignIn = this.client.onDatabricksSignInNeeded(
			(reason) => void promptDatabricksSignIn(reason),
		);
		const disposeDatabricksRotation =
			this.client.onDatabricksOAuthRefreshTokenRotated((refreshToken) => {
				void this.artifactCredentials.databricksRefreshTokenRotated(
					this,
					refreshToken,
				);
			});
		// The daemon keeps the HitchQuill Artifacts token in memory only. The shared
		// hub caches and persists it, hands it to every other daemon in this
		// window, and gives each daemon the current token once it connects
		// (so a repository daemon spawned before sign-in is not left out).
		const disposeArtifactCredential = this.client.onArtifactCredentialUpdated(
			(update) => {
				void this.artifactCredentials.credentialUpdated(this, update);
			},
		);
		const unregisterArtifactTarget = this.artifactCredentials.register(this);
		// "Ready" means initialized and answering requests; a socket reconnect
		// reports "connected" again without a readiness change.
		const isReady = (readiness: DaemonReadiness) =>
			readiness.state === "ready" || readiness.state === "degraded";
		let wasReady = false;
		const handArtifactCredentials = () =>
			void this.artifactCredentials.targetReady(this);
		const disposeArtifactReadiness = this.transport.onReadiness((readiness) => {
			const ready = isReady(readiness);
			if (ready && !wasReady) handArtifactCredentials();
			wasReady = ready;
		});
		const disposeArtifactReconnect = this.transport.onStatus((status) => {
			if (status === "connected" && isReady(this.transport.currentReadiness))
				handArtifactCredentials();
		});
		const disposeArtifactReady = () => {
			disposeArtifactReadiness();
			disposeArtifactReconnect();
		};
		this.disposeRefreshTokenRotation = () => {
			disposeDatabricksRotation();
			disposeDatabricksSignIn();
			disposeArtifactCredential();
			unregisterArtifactTarget();
			disposeArtifactReady();
		};
	}

	/** True when models come from Databricks through a personal sign-in that
	 * has not been made on this computer yet (a new user). */
	async databricksSignInNeeded(): Promise<boolean> {
		const provider = vscode.workspace.getConfiguration("hitchquill.provider");
		if (provider.get<string>("kind", "") !== "databricks") return false;
		if (provider.get<string>("databricksAuth", "cli") !== "oauth-user")
			return false;
		try {
			return !(await this.credentials.text(
				CredentialKey.databricksOAuthRefreshToken,
			));
		} catch {
			return false;
		}
	}

	/** Fires after any daemon in this window signs in to, rotates or drops
	 * the artifact token. */
	onArtifactAuthChanged(
		listener: (update: { serverUrl: string; token: string | null }) => void,
	): vscode.Disposable {
		return { dispose: this.artifactCredentials.onChanged(listener) };
	}

	/** The stored artifact/app token, for control-plane calls the daemon doesn't make. */
	async storedArtifactToken(): Promise<string | undefined> {
		try {
			return (
				(await this.credentials.text(CredentialKey.artifactServerToken)) ??
				undefined
			);
		} catch {
			return undefined;
		}
	}

	/** Explicit sign-out: clear the stored token and every daemon's copy. */
	artifactsSignedOut(): Promise<void> {
		return this.artifactCredentials.signedOut();
	}

	publishArtifact(params: Parameters<HitchQuillClient["publishArtifact"]>[0]) {
		return this.client.publishArtifact(params);
	}

	reconcileUsage(full = false) {
		return this.client.reconcileUsage(full);
	}

	listArtifacts(params: Parameters<HitchQuillClient["listArtifacts"]>[0] = {}) {
		return this.client.listArtifacts(params);
	}

	setArtifactVisibility(id: string, visibility: "private" | "org") {
		return this.client.setArtifactVisibility(id, visibility);
	}

	listArtifactVersions(id: string) {
		return this.client.listArtifactVersions(id);
	}

	setArtifactLiveVersion(id: string, version: number) {
		return this.client.setArtifactLiveVersion(id, version);
	}

	deleteArtifact(id: string) {
		return this.client.deleteArtifact(id);
	}

	signInArtifacts() {
		return this.client.signInArtifacts();
	}

	signOutArtifacts() {
		return this.client.signOutArtifacts();
	}

	artifactAuthStatus() {
		return this.client.artifactAuthStatus();
	}

	configureArtifacts(
		params: Parameters<HitchQuillClient["configureArtifacts"]>[0],
	) {
		return this.client.configureArtifacts(params);
	}

	setDatabricksRefreshToken(refreshToken: string) {
		return this.client.setDatabricksRefreshToken(refreshToken);
	}

	/** A fresh Databricks sign-in on this daemon: every other running daemon
	 * (one per repository) gets it too, not just the one that restarts. */
	shareDatabricksRefreshToken(refreshToken: string): Promise<void> {
		return this.artifactCredentials.databricksRefreshTokenRotated(
			this,
			refreshToken,
		);
	}

	get running(): boolean {
		return this.transport.running;
	}

	/** Chat runs this daemon is working on right now. */
	get activeRunCount(): number {
		return this.activeRuns.size;
	}

	onUpdate(listener: UpdateListener): vscode.Disposable {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	}

	onWorkLocationChanged(
		listener: (sessionId: string, workLocation: WorkLocation | null) => void,
	): vscode.Disposable {
		const dispose = this.client.onWorkLocationChanged(listener);
		return { dispose };
	}

	onStatus(listener: StatusListener): vscode.Disposable {
		const dispose = this.transport.onStatus(listener);
		return { dispose };
	}

	onReadiness(listener: ReadinessListener): vscode.Disposable {
		const dispose = this.transport.onReadiness(listener);
		return { dispose };
	}

	get currentReadiness(): DaemonReadiness {
		return this.transport.currentReadiness;
	}

	async start(): Promise<void> {
		if (this.restarting) return this.restarting;
		if (
			this.transport.running &&
			["ready", "degraded"].includes(this.transport.currentReadiness.state)
		) {
			return;
		}
		if (this.starting) return this.starting;
		this.starting = this.initializeAndCheck().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	async restart(): Promise<void> {
		if (this.restarting) return this.restarting;
		this.restarting = this.restartOnce().finally(() => {
			this.restarting = undefined;
		});
		return this.restarting;
	}

	async updateSubagentModelPolicy(): Promise<void> {
		if (!this.running) return;
		await this.client.setSubagentModelPolicy(configuredSubagentModelPolicy());
	}

	/** The routing a daemon is started with (see the HITCHQUILL_MODEL_SELECTION and
	 * HITCHQUILL_AUTO_MODEL_* environment), sent to a running one instead of
	 * restarting it, so a change of edition does not stop any chat. */
	async applyModelRouting(): Promise<void> {
		if (!this.running) return;
		const autoModel = vscode.workspace.getConfiguration("hitchquill.autoModel");
		await this.client.setModelRouting({
			enabled: autoModelSelectionEnabled(),
			strategy: autoModelStrategy() as "weighted" | "economy" | "chain",
			priceHints: autoModel.get("priceHints", {}),
			priceWarehouseId:
				vscode.workspace
					.getConfiguration("hitchquill.provider")
					.get<string>("databricksSqlWarehouseId", "") || undefined,
			preferences: configuredAutoModelPreferences() as Record<string, unknown>,
			sortWithModel: autoSortWithModel(),
			classifierModel: autoClassifierModel(),
			categories: configuredAutoCategories(),
			descriptions: configuredAutoDescriptions(),
		});
	}

	/** Which category a sample request sorts into, and which models would do
	 * it (Configure Auto's "Try a request"). */
	async testAutoRouting(
		prompt: string,
	): Promise<import("@hitchquill/protocol").AutoRoutingTestResult> {
		return this.client.testAutoRouting(prompt);
	}

	/** The per-turn settings a running daemon takes in place (cost limits, the
	 * utility model), so changing them never restarts it. */
	async applyRuntimeConfig(): Promise<void> {
		if (!this.running) return;
		await this.client.setRuntimeConfig(configuredRuntimeConfig());
	}

	/** True when this daemon has no chat running or waiting for approval. A
	 * daemon that cannot say (an older one) counts as busy. */
	async isIdle(): Promise<boolean> {
		if (!this.running) return true;
		try {
			return (await this.client.daemonHealth()).chats.length === 0;
		} catch {
			return false;
		}
	}

	private async restartOnce(): Promise<void> {
		try {
			await this.client.restart();
			this.recordServerCapabilities(await this.client.initialize());
			this.transport.protocolInitialized();
			await this.checkProvider();
		} catch (error) {
			if (await this.retryAfterKeyMismatch(error)) return;
			this.transport.initializationFailed(error);
			throw error;
		}
	}

	/** A history key mismatch is usually transient: another window created or
	 * replaced the key after this one cached it. Reload the key from the OS
	 * store and start once more before showing the user a recovery prompt. */
	private async retryAfterKeyMismatch(error: unknown): Promise<boolean> {
		if (this.keyMismatchRetried) return false;
		const message = error instanceof Error ? error.message : String(error);
		if (!message.includes("SESSION_STORE_KEY_MISMATCH")) return false;
		this.keyMismatchRetried = true;
		try {
			this.credentials.retryCredentialAccess();
			await this.client.restart();
			this.recordServerCapabilities(await this.client.initialize());
			this.transport.protocolInitialized();
			await this.checkProvider();
			this.keyMismatchRetried = false;
			return true;
		} catch {
			return false;
		}
	}

	private async initializeAndCheck(): Promise<void> {
		try {
			const initialized = await this.client.initialize({
				protocolVersion: "0.1",
				clientInfo: { name: "hitchquill-code", version: "0.1.0" },
				capabilities: {
					approvals: true,
					editPreviews: true,
					inlineCompletion: true,
					sessions: true,
				},
			});
			this.recordServerCapabilities(initialized);
			this.transport.protocolInitialized();
			await this.checkProvider();
		} catch (error) {
			if (await this.retryAfterKeyMismatch(error)) return;
			this.transport.initializationFailed(error);
			throw error;
		}
	}

	private recordServerCapabilities(value: unknown): void {
		const serverCapabilities =
			value && typeof value === "object" && "capabilities" in value
				? (value.capabilities as Record<string, unknown>)
				: undefined;
		this.unifiedPermissionModes =
			serverCapabilities?.unifiedPermissionModes === true;
	}

	private async checkProvider(): Promise<void> {
		if (usesDeterministicFakeProvider()) {
			this.transport.providerChecked({
				ok: true,
				message: "The deterministic provider is ready.",
				health: "healthy",
			});
			return;
		}
		try {
			const result = await this.client.testProvider({
				profile: await providerProfile(this.credentials),
			});
			this.transport.providerChecked(result);
		} catch (error) {
			if (!this.transport.running) throw error;
			// Say what failed: "unavailable" alone sent people to Provider Setup
			// when the real problem was, say, a locked Keychain or an expired
			// sign-in.
			const reason =
				error && typeof error === "object" && "reason" in error
					? "HitchQuill couldn't read the provider credential from secure storage."
					: `The configured model provider is unavailable: ${briefError(error)}`;
			this.transport.providerChecked({ ok: false, message: reason });
		}
	}

	async retryCredentialAccess(): Promise<void> {
		this.credentials.retryCredentialAccess();
		await this.restart();
	}

	exportSessionRecoveryKey(): Promise<SessionRecoveryKeyExport> {
		return this.credentials.exportSessionRecoveryKey();
	}

	async importSessionRecoveryKey(
		input: SessionRecoveryKeyExport | string,
	): Promise<void> {
		await this.credentials.importSessionRecoveryKey(input);
		await this.restart();
	}

	async archiveUnreadableHistory(createNew = false): Promise<string> {
		const readiness = this.transport.currentReadiness;
		if (
			readiness.state !== "failed" ||
			!readiness.errorCode?.startsWith("SESSION_STORE_KEY_")
		) {
			throw new Error(
				"HitchQuill history is not in a classified key-recovery state; refusing to archive it.",
			);
		}
		const root =
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir();
		const storePath = resolve(
			root,
			process.env.HITCHQUILL_SESSION_STORE ??
				join(".hitchquill", "sessions.json"),
		);
		await this.transport.stop();
		// Everything the lost key guarded moves together, or the daemon would
		// still fail on what was left behind.
		const { archivePath } = await archiveKeyBoundHistory(storePath);
		if (createNew) await this.start();
		return archivePath;
	}

	async setCredential(
		key:
			| typeof CredentialKey.providerApiKey
			| typeof CredentialKey.oauthClientSecret
			| typeof CredentialKey.databricksOAuthRefreshToken
			| typeof CredentialKey.gitlabToken,
		value: string,
		restart = true,
	): Promise<void> {
		await this.credentials.userSet(key, value);
		if (restart) await this.restart();
	}

	async clearCredential(
		key:
			| typeof CredentialKey.providerApiKey
			| typeof CredentialKey.oauthClientSecret
			| typeof CredentialKey.databricksOAuthRefreshToken
			| typeof CredentialKey.gitlabToken,
		restart = true,
	): Promise<void> {
		await this.credentials.userDelete(key);
		if (restart) await this.restart();
	}

	async prompt(
		sessionId: string,
		prompt: string,
		context: PromptParams["context"],
		model?: string,
		mode?: string,
		unattendedEligible = false,
		contextLimits?: ContextLimits,
		clientMessageId?: string,
		reasoningEffort?: PromptParams["reasoningEffort"],
		permissionMode?: PromptParams["permissionMode"],
		images?: PromptParams["images"],
		rollingSummary?: PromptParams["rollingSummary"],
		/** While a run is active: let the daemon route it ("auto"), deliver at
		 * its next step, or after it ends. */
		delivery?: "auto" | "next_step" | "after_run",
		/** Optional cheaper model for the "auto" follow-up router. */
		followUpRouterModel?: string,
		/** This chat's spend limit (0 = none); absent follows the default. */
		chatBudgetUsd?: number,
		/** The folder this chat works in (a business chat's own). The daemon
		 * uses it only if it is one of the places a chat may work without a
		 * repository. */
		workingFolder?: string,
		/** This chat's prompt-cache lifetime; absent lets HitchQuill pick. */
		cacheTtl?: "auto" | "5m" | "1h",
		workLocation?: PromptWorkLocationOptions,
		/** A scheduled task the person approved to post messages with nobody
		 * there. Without it the daemon asks before every post, in every mode. */
		allowMessagePosting?: boolean,
	): Promise<{
		runId: string;
		queued: boolean;
		worktreePath?: string;
		route?: RunHandle["route"];
		workLocation?: WorkLocation;
	}> {
		// Model support is also checked by the daemon. Discovery here is only
		// early feedback; it must not delay every send behind remote probes.
		const negotiated = await optionalPromptDiscovery(
			this.getProviderCapabilities(false, model),
		);
		if (negotiated) {
			const unsupported = [
				!negotiated.capabilities.chat ? "chat" : undefined,
				!negotiated.capabilities.streaming ? "streaming" : undefined,
				!negotiated.capabilities.tools ? "agent tools" : undefined,
				images?.length && !negotiated.capabilities.imageInput
					? "image input"
					: undefined,
				reasoningEffort &&
				reasoningEffort !== "none" &&
				!negotiated.capabilities.reasoningEffort
					? "reasoning effort"
					: undefined,
			].filter((value): value is string => Boolean(value));
			if (unsupported.length > 0) {
				// Nothing at all supported usually means the provider could not be
				// reached or signed in to, not that the model lacks chat: say why.
				const reason = negotiated.issues?.find(
					(item) => item.severity === "error",
				);
				if (reason && unsupported.length >= 3)
					throw new Error(
						`HitchQuill could not use the selected model: ${reason.message} Check Provider setup, or sign in to Databricks, then send again.`,
					);
				throw new Error(
					`The selected provider/model does not support ${unsupported.join(", ")}. Choose a compatible model before sending this run.`,
				);
			}
		}
		const handle = await this.client.prompt({
			sessionId,
			clientMessageId,
			prompt,
			context,
			images: images ?? [],
			model: model || undefined,
			mode: mode || undefined,
			reasoningEffort,
			criteria: [],
			maxFixIterations: 0,
			unattendedEligible,
			...(allowMessagePosting ? { allowMessagePosting: true } : {}),
			contextLimits,
			permissionMode: this.permissionModeForServer(permissionMode ?? "review"),
			rollingSummary,
			// Older daemons ignore the field and keep queuing after the run.
			delivery,
			followUpRouterModel,
			chatBudgetUsd,
			...(cacheTtl && cacheTtl !== "auto" ? { cacheTtl } : {}),
			...(workingFolder
				? { contextMetadata: { workspaceRoot: workingFolder } }
				: {}),
			...promptWorkLocationFields(workLocation),
		});
		// A sub-agent or side-question follow-up never streams on its own run
		// id: its progress arrives on the active run's stream.
		if (handle.route !== "subagent" && handle.route !== "side_question")
			this.consume(handle);
		return {
			runId: handle.runId,
			queued: handle.queued,
			worktreePath: handle.worktreePath,
			route: handle.route,
			workLocation: handle.workLocation,
		};
	}

	getWorkLocation(sessionId: string): Promise<SessionWorkLocationResult> {
		return this.client.getWorkLocation({ sessionId });
	}

	setWorkLocation(
		sessionId: string,
		workLocation: WorkLocation,
		takeover?: boolean,
	): Promise<SessionWorkLocationResult> {
		return this.client.setWorkLocation({
			sessionId,
			workLocation,
			...(takeover ? { takeover } : {}),
		});
	}

	renameWorkLocation(
		sessionId: string,
		worktreeName: string,
	): Promise<SessionWorkLocationResult> {
		return this.client.renameWorkLocation({ sessionId, worktreeName });
	}

	listWorkLocations(): Promise<SessionWorkLocationListResult> {
		return this.client.listWorkLocations({});
	}

	private permissionModeForServer(
		mode: NonNullable<PromptParams["permissionMode"]>,
	): NonNullable<PromptParams["permissionMode"]> {
		if (this.unifiedPermissionModes) return mode;
		if (mode === "unrestricted") return "bypass";
		if (mode === "acceptEdits" || mode === "bypass" || mode === "auto")
			return mode;
		// Older shared daemons do not understand the product-facing modes.
		// Degrade review, sandbox, and allowlist to the legacy review posture;
		// this may ask more often, but never grants additional authority.
		return "auto";
	}

	async resumeSession(
		sessionId: string,
		runId?: string,
		prompt?: string,
		model?: string,
		permissionMode?: NonNullable<PromptParams["permissionMode"]>,
		intent?: "resume" | "retry",
	): Promise<void> {
		const handle = await this.client.resumeSession({
			sessionId,
			runId,
			prompt,
			model,
			permissionMode,
			...(intent ? { intent } : {}),
		});
		this.consume(handle);
	}

	/** Runs this client already streams or has streamed, so a late start
	 * notice for one is never followed (and replayed) a second time. */
	private readonly seenRuns = new Set<string>();

	private consume(handle: RunHandle): void {
		this.seenRuns.add(handle.runId);
		if (this.seenRuns.size > 2000)
			this.seenRuns.delete(this.seenRuns.values().next().value as string);
		this.activeRuns.set(handle.sessionId, handle);
		const consumer = (async () => {
			for await (const event of handle.events) {
				for (const listener of this.listeners) {
					listener(handle.sessionId, handle.runId, event);
				}
			}
		})().finally(() => {
			this.consumers.delete(consumer);
			if (this.activeRuns.get(handle.sessionId) === handle) {
				this.activeRuns.delete(handle.sessionId);
			}
		});
		this.consumers.add(consumer);
	}

	async cancel(sessionId: string, force = false): Promise<boolean> {
		const result = await this.client.interruptNow(
			sessionId,
			undefined,
			force ? { force: true } : {},
		);
		return result.cancelled;
	}

	sessionActivity(sessionId: string) {
		return this.client.sessionActivity(sessionId);
	}

	daemonHealth() {
		return this.client.daemonHealth();
	}

	/** Stops a chat and makes sure it did; see {@link stopChat}. */
	stopSession(
		sessionId: string,
		options: StopOptions = {},
	): Promise<StopOutcome> {
		return stopChat((force) => this.cancel(sessionId, force), options);
	}

	setSessionPermissionMode(
		sessionId: string,
		permissionMode: NonNullable<PromptParams["permissionMode"]>,
	) {
		return this.client.setSessionPermissionMode(sessionId, permissionMode);
	}

	listSteeringQueue(sessionId: string) {
		return this.client.listSteeringQueue({ sessionId });
	}

	removeSteeringMessage(sessionId: string, messageId: string) {
		return this.client.removeSteeringMessage({ sessionId, messageId });
	}

	/** Send a routed follow-up somewhere else: steer, sub-agent, side answer or
	 * queue. `undone` is false when the first route had already taken effect. */
	rerouteFollowUp(
		sessionId: string,
		messageId: string,
		route: "steer" | "subagent" | "side_question" | "queue",
	) {
		return this.client.rerouteFollowUp({ sessionId, messageId, route });
	}

	/** End the wait the run is in; the run carries on. */
	endWait(sessionId: string) {
		return this.client.endWait({ sessionId });
	}

	/** Stop the step the run is in so it reads its note now. */
	interruptSteering(sessionId: string, messageId?: string) {
		return this.client.interruptSteering({
			sessionId,
			...(messageId ? { messageId } : {}),
		});
	}

	reorderSteeringMessage(
		sessionId: string,
		messageId: string,
		position: number,
	) {
		return this.client.reorderSteeringMessage({
			sessionId,
			messageId,
			position,
		});
	}

	/** Tells a chat something and has it answer, once per `messageId`. */
	wakeSession(sessionId: string, messageId: string, prompt: string) {
		return this.client.wakeSession({ sessionId, messageId, prompt });
	}

	updateSteeringMessage(
		sessionId: string,
		messageId: string,
		prompt: string,
		images?: ImageAttachment[],
	) {
		return this.client.updateSteeringMessage({
			sessionId,
			messageId,
			prompt,
			...(images ? { images } : {}),
		});
	}

	async decideApproval(
		sessionId: string,
		runId: string,
		requestId: string,
		approved: boolean,
		choice?: "this-time" | "always" | "sandbox" | "deny",
		editSelection?: {
			acceptedHunks: Array<{ path: string; hunkIndexes: number[] }>;
		},
	): Promise<void> {
		await this.client.decideApproval({
			sessionId,
			runId,
			requestId,
			decision: approved ? "approve" : "deny",
			choice,
			editSelection,
		});
	}

	async answerClarification(
		sessionId: string,
		runId: string,
		requestId: string,
		answer: string,
	): Promise<void> {
		await this.client.answerClarification({
			sessionId,
			runId,
			requestId,
			answer,
		});
	}

	/** The answer to an `app_view_request` the agent made (text for the model). */
	async answerAppView(
		sessionId: string,
		runId: string,
		requestId: string,
		text: string,
	): Promise<void> {
		await this.client.answerAppView({ sessionId, runId, requestId, text });
	}

	/** The answer to a `cloud_log_request` the agent made (text for the model). */
	async answerCloudLog(
		sessionId: string,
		runId: string,
		requestId: string,
		text: string,
	): Promise<void> {
		await this.client.answerCloudLog({ sessionId, runId, requestId, text });
	}

	// ---- Agentic chat loop -------------------------------------------------
	// Thin wrappers for the plan, rewind, compaction, review and commit-message
	// methods. A daemon older than API 12 answers "method not found"; callers
	// treat that as "not supported" and fall back.

	/** Which optional agentic fields this build's protocol carries. A field the
	 * schema lacks is silently dropped on the wire, so the UI hides features
	 * (like per-file undo) that would otherwise do something broader. */
	agenticCapabilities(): {
		checkpointPaths: boolean;
		clarificationAnswers: boolean;
		steeringDelivery: boolean;
		followUpRouting: boolean;
	} {
		const keys = (schema: unknown): Set<string> => {
			let current = schema as {
				shape?: Record<string, unknown>;
				_def?: { schema?: unknown; innerType?: unknown };
			};
			for (let depth = 0; depth < 4 && current && !current.shape; depth++)
				current = (current._def?.schema ?? current._def?.innerType) as never;
			return new Set(Object.keys(current?.shape ?? {}));
		};
		return {
			checkpointPaths: keys(CheckpointRestoreSchema).has("paths"),
			clarificationAnswers: keys(ClarificationAnswerSchema).has("answers"),
			steeringDelivery: keys(PromptSchema).has("delivery"),
			// Shipped with delivery "auto" and followup/reroute.
			followUpRouting: keys(PromptSchema).has("followUpRouterModel"),
		};
	}

	/** Approve or deny with the person's reason and an optional narrow grant. */
	async decideApprovalWith(params: {
		sessionId: string;
		runId: string;
		requestId: string;
		approved: boolean;
		choice?: "this-time" | "always" | "sandbox" | "deny";
		reason?: string;
		/** A message the person rewrote before approving it being posted. */
		editedMessage?: string;
		/** For an app or tab approval: how long this chat keeps it allowed. */
		grantMinutes?: number;
		/** Usually one of the approval_request's grantOptions; the daemon
		 * infers the effects when they are omitted. */
		grant?: {
			commandPattern: string;
			effects?: Array<"execute" | "write" | "network" | "git" | "secret">;
		};
	}): Promise<void> {
		await this.client.decideApproval({
			sessionId: params.sessionId,
			runId: params.runId,
			requestId: params.requestId,
			decision: params.approved ? "approve" : "deny",
			choice: params.choice,
			reason: params.reason,
			...(params.editedMessage !== undefined
				? { editedMessage: params.editedMessage }
				: {}),
			...(params.grantMinutes !== undefined
				? { grantMinutes: params.grantMinutes }
				: {}),
			grant: params.grant,
		});
	}

	/** Answer a clarification; `answers` carries one value per question. */
	async answerClarificationWith(params: {
		sessionId: string;
		runId: string;
		requestId: string;
		answer: string;
		answers?: Record<string, string | string[]>;
	}): Promise<void> {
		await this.client.answerClarification({
			sessionId: params.sessionId,
			runId: params.runId,
			requestId: params.requestId,
			answer: params.answer || undefined,
			answers: params.answers,
		});
	}

	decidePlan(params: Parameters<HitchQuillClient["decidePlan"]>[0]) {
		return this.client.decidePlan(params);
	}

	rewindSession(params: Parameters<HitchQuillClient["rewindSession"]>[0]) {
		return this.client.rewindSession(params);
	}

	compactSession(sessionId: string) {
		return this.client.compactSession(sessionId);
	}

	runReview(params: Parameters<HitchQuillClient["runReview"]>[0] = {}) {
		return this.client.runReview(params);
	}

	/** Restore only `paths` from a checkpoint. Check agenticCapabilities()
	 * first: without protocol support the daemon would restore every file. */
	restoreCheckpointPaths(checkpointId: string, paths: string[]) {
		return this.client.restoreCheckpoint({ checkpointId, paths });
	}

	createGitLabMergeRequest(
		params: Parameters<HitchQuillClient["createGitLabMergeRequest"]>[0],
	) {
		return this.client.createGitLabMergeRequest(params);
	}

	findGitLabMergeRequest(
		params: Parameters<HitchQuillClient["findGitLabMergeRequest"]>[0],
	) {
		return this.client.findGitLabMergeRequest(params);
	}

	pendingInputs(sessionId: string) {
		return this.client.pendingInputs(sessionId);
	}

	async listApprovals(): Promise<ApprovalListResult> {
		return this.client.listApprovals();
	}

	getCommandPolicy() {
		return this.client.getCommandPolicy();
	}

	revokeCommandGrant(grantId: string) {
		return this.client.revokeCommandGrant(grantId);
	}

	getUnattendedPowerStatus() {
		return this.client.getUnattendedPowerStatus();
	}

	configureUnattendedPower(
		params: Parameters<HitchQuillClient["configureUnattendedPower"]>[0],
	) {
		return this.client.configureUnattendedPower(params);
	}

	stopUnattendedPower(runId?: string) {
		return this.client.stopUnattendedPower(runId);
	}

	getUsageLedger(): Promise<{
		entries: import("@hitchquill/protocol").UsageLedgerEntry[];
	}> {
		return this.client.getUsageLedger();
	}

	getServerUsage(
		params: import("@hitchquill/protocol").ServerUsageParams = {},
	): Promise<import("@hitchquill/protocol").ServerUsageResult> {
		return this.client.getServerUsage(params);
	}

	getSession(sessionId: string): Promise<Session | undefined> {
		return this.client.getSession(sessionId);
	}

	createSession(params: {
		sessionId?: string;
		title?: string;
		model?: string;
		mode?: string;
		contextMetadata?: Record<string, unknown>;
	}): Promise<Session> {
		return this.client.createSession(params);
	}

	getSessionHistoryPage(
		params: import("@hitchquill/protocol").SessionHistoryPageParams,
	): Promise<import("@hitchquill/protocol").SessionHistoryPageResult> {
		return this.client.getSessionHistoryPage(params);
	}

	private readonly sessionListsInFlight = new Map<string, Promise<Session[]>>();

	/** Callers that ask while the same list is already on its way share that
	 * one answer. The full list can be tens of megabytes, and a burst of
	 * refreshes (every chat event triggers one) used to queue several of them
	 * at once, which got the window disconnected for falling behind. */
	listSessions(
		params: {
			limit?: number;
			offset?: number;
			messageTail?: number;
			parentSessionId?: string;
		} = {},
	): Promise<Session[]> {
		const key = JSON.stringify(params);
		const existing = this.sessionListsInFlight.get(key);
		if (existing) return existing;
		const request = this.client.listSessions(params).finally(() => {
			this.sessionListsInFlight.delete(key);
		});
		this.sessionListsInFlight.set(key, request);
		return request;
	}

	listSessionSummaries(
		params: { limit?: number; offset?: number } = {},
	): Promise<
		Array<{
			id: string;
			title: string;
			createdAt: string;
			updatedAt: string;
			isRunning: boolean;
			parentSessionId?: string;
			sideChat?: boolean;
		}>
	> {
		return this.client.listSessionSummaries(params);
	}

	searchSessions(query: string): Promise<Session[]> {
		return this.client.searchSessions({ query });
	}

	renameSession(sessionId: string, title: string): Promise<Session> {
		return this.client.renameSession({ sessionId, title });
	}

	generateTitle(
		prompt: string,
		sessionId?: string,
		runId?: string,
	): Promise<{ title: string }> {
		return this.client.generateTitle({ prompt, sessionId, runId });
	}

	suggestChatFolder(params: {
		prompt: string;
		sessionId?: string;
		runId?: string;
		folders: Array<{
			id: string;
			name: string;
			parentName?: string;
			recentTitles: string[];
		}>;
	}): Promise<{ folderId?: string; confidence: number }> {
		return this.client.suggestChatFolder(params);
	}

	orchestrationCost(sessionId: string) {
		return this.client.orchestrationCost({ sessionId });
	}

	orchestrationStop(sessionId: string) {
		return this.client.orchestrationStop({ sessionId });
	}

	/** Nudge, restart, retry, finish or accept one step of an orchestration. */
	orchestrationStep(
		params: Parameters<HitchQuillClient["orchestrationStep"]>[0],
	): Promise<unknown> {
		return this.client.orchestrationStep(params);
	}

	suggestNextPrompt(params: {
		sessionId?: string;
		runId?: string;
		request: string;
		answer: string;
	}): Promise<{ suggestion: string }> {
		return this.client.suggestNextPrompt(params);
	}

	generateSummary(
		priorSummary: string | undefined,
		newMessages: Array<{ role: string; text: string }>,
		sessionId?: string,
		runId?: string,
	): Promise<{ summary: string }> {
		return this.client.generateSummary({
			priorSummary,
			newMessages,
			sessionId,
			runId,
		});
	}

	setSessionSummary(
		sessionId: string,
		text: string,
		updatedAt: string,
	): Promise<{ stored: boolean }> {
		return this.client.setSessionSummary({ sessionId, text, updatedAt });
	}

	listSkills(): Promise<SkillListResult> {
		return this.client.listSkills();
	}

	readSkill(id: string): Promise<SkillReadResult> {
		return this.client.readSkill({ id });
	}

	setSkillState(params: Parameters<HitchQuillClient["setSkillState"]>[0]) {
		return this.client.setSkillState(params);
	}

	createSkill(params: Parameters<HitchQuillClient["createSkill"]>[0]) {
		return this.client.createSkill(params);
	}

	listPlugins() {
		return this.client.listPlugins();
	}

	listMarketplaces() {
		return this.client.listMarketplaces();
	}

	listMcp() {
		return this.client.listMcp();
	}

	callMcpTool(params: Parameters<HitchQuillClient["callMcpTool"]>[0]) {
		return this.client.callMcpTool(params);
	}

	registerMcp(params: Parameters<HitchQuillClient["registerMcp"]>[0]) {
		return this.client.registerMcp(params);
	}

	setMcpToken(params: { id: string; token: string }) {
		return this.client.setMcpToken(params);
	}

	discoverMcp(params: Parameters<HitchQuillClient["discoverMcp"]>[0]) {
		return this.client.discoverMcp(params);
	}

	setMcpState(params: Parameters<HitchQuillClient["setMcpState"]>[0]) {
		return this.client.setMcpState(params);
	}

	removeMcp(params: Parameters<HitchQuillClient["removeMcp"]>[0]) {
		return this.client.removeMcp(params);
	}

	installPlugin(params: Parameters<HitchQuillClient["installPlugin"]>[0]) {
		return this.client.installPlugin(params);
	}

	setPluginState(params: Parameters<HitchQuillClient["setPluginState"]>[0]) {
		return this.client.setPluginState(params);
	}

	rollbackPlugin(params: Parameters<HitchQuillClient["rollbackPlugin"]>[0]) {
		return this.client.rollbackPlugin(params);
	}

	removePlugin(params: Parameters<HitchQuillClient["removePlugin"]>[0]) {
		return this.client.removePlugin(params);
	}

	warmHarness(sessionId: string): Promise<{ accepted: boolean }> {
		return this.client.warmHarness(sessionId);
	}

	coolDownHarness(sessionId: string): Promise<{ accepted: boolean }> {
		return this.client.coolDownHarness(sessionId);
	}

	deleteSession(
		sessionId: string,
		includeChildren = false,
	): Promise<{ deleted: number }> {
		return this.client.deleteSession({ sessionId, includeChildren });
	}

	forkSession(
		sessionId: string,
		options: {
			throughMessageId?: string;
			title?: string;
			sideChat?: boolean;
		} = {},
	): Promise<Session> {
		return this.client.forkSession({ sessionId, ...options });
	}

	exportSession(
		sessionId: string,
		format: "json" | "markdown",
	): Promise<SessionExportResult> {
		return this.client.exportSession({ sessionId, format, shareSafe: true });
	}

	async listModels(): Promise<ProviderModelSummary[]> {
		if (usesDeterministicFakeProvider()) return [deterministicFakeModel];
		const result = await this.client.listProviderModels({
			profile: await providerProfile(this.credentials),
		});
		return result.models;
	}

	async getModelPrices(warehouseId: string): Promise<{
		prices: Array<{
			modelPattern: string;
			serviceTier: string;
			contextLength: string;
			effectiveDate: string;
			inputPerMillion: number;
			cachedInputPerMillion: number;
			cacheWritePerMillion: number;
			outputPerMillion: number;
			priority: number;
			source: string;
		}>;
		asOf: string;
		source: string;
	}> {
		return this.client.rpc.request("provider/model-pricing", {
			profile: await providerProfile(this.credentials),
			warehouseId,
		});
	}

	async getRequestCosts(
		warehouseId: string,
		requestIds: string[],
	): Promise<{
		costs: Array<{
			requestId: string;
			model: string;
			serviceTier: string;
			costUsd: number;
			inputTokens?: number;
			cachedInputTokens?: number;
			cacheWriteTokens?: number;
			outputTokens?: number;
		}>;
		source: string;
	}> {
		return this.client.rpc.request("provider/request-costs", {
			profile: await providerProfile(this.credentials),
			warehouseId,
			requestIds,
		});
	}

	async getTaggedCalls(
		warehouseId: string,
		callIds: string[],
	): Promise<{
		calls: Array<{
			callId: string;
			requestId: string;
			model: string;
			serviceTier: string;
			inputTokens?: number;
			cachedInputTokens?: number;
			cacheWriteTokens?: number;
			reasoningTokens?: number;
			outputTokens?: number;
		}>;
		source: string;
	}> {
		return this.client.rpc.request("provider/tagged-calls", {
			profile: await providerProfile(this.credentials),
			warehouseId,
			callIds,
		});
	}

	async getProviderCapabilities(
		refresh = false,
		model?: string,
	): Promise<ProviderCapabilitiesResultType> {
		if (usesDeterministicFakeProvider()) {
			return deterministicFakeCapabilities(model || configuredChatModel());
		}
		return this.client.getProviderCapabilities({
			profile: await providerProfile(this.credentials),
			model: model || configuredChatModel() || undefined,
			refresh,
		});
	}

	async testProvider(): Promise<ProviderTestResult> {
		if (usesDeterministicFakeProvider()) {
			const negotiated = deterministicFakeCapabilities();
			return {
				ok: true,
				message: "The deterministic provider is ready.",
				latencyMs: 0,
				modelCount: 1,
				selectedModel: negotiated.selectedModel,
				capabilities: negotiated.capabilities,
				health: negotiated.health,
				issues: [],
				diagnostics: [],
			};
		}
		const result = await this.client.testProvider({
			profile: await providerProfile(this.credentials),
		});
		return {
			ok: result.ok,
			message: result.message,
			latencyMs: result.latencyMs,
			modelCount: result.modelsDiscovered,
			selectedModel: result.selectedModel,
			capabilities: result.capabilities,
			health: result.health,
			issues: result.issues,
			diagnostics: result.diagnostics,
		};
	}

	searchContext(params: ContextSearchParams): Promise<ContextResult> {
		return this.client.searchContext(params);
	}

	resolveContext(params: ContextResolveParams): Promise<ContextResult> {
		return this.client.resolveContext(params);
	}

	getContextUsage(
		sessionId: string,
		model?: string,
		attachmentTokens = 0,
		chatBudgetUsd?: number,
	) {
		return this.client.getContextUsage({
			sessionId,
			model,
			attachmentTokens,
			chatBudgetUsd,
		});
	}

	/** Removes finished task folders with nothing uncommitted. */
	tidyTaskFolders(olderThanDays?: number) {
		return this.client.tidyWorktrees(
			olderThanDays === undefined ? {} : { olderThanDays },
		);
	}

	setChatContextLimits(sessionId: string, limits: ContextLimits) {
		return this.client.setContextLimits({ scope: "chat", sessionId, limits });
	}

	listCheckpoints() {
		return this.client.listCheckpoints();
	}

	restoreCheckpoint(checkpointId: string) {
		return this.client.restoreCheckpoint({ checkpointId });
	}

	/** `compact` shortens each run's objective and report: for a status view
	 * that polls, not for restoring a chat's sub-agent cards. */
	listSubagents(parentRunId?: string, options: { compact?: boolean } = {}) {
		return this.client.listSubagents({
			parentRunId,
			...(options.compact ? { compact: true } : {}),
		});
	}

	messageSubagent(runId: string, text: string) {
		return this.client.messageSubagent({ runId, text });
	}

	listRuns(params: Parameters<HitchQuillClient["listRuns"]>[0] = {}) {
		return this.client.listRuns(params);
	}

	getRun(runId: string) {
		return this.client.getRun(runId);
	}

	getRunEvents(params: Parameters<HitchQuillClient["getRunEvents"]>[0]) {
		return this.client.getRunEvents(params);
	}

	listSubagentDefinitions() {
		return this.client.listSubagentDefinitions();
	}

	listCustomAgents() {
		return this.client.listCustomAgents();
	}
	validateCustomAgent(
		params: Parameters<HitchQuillClient["validateCustomAgent"]>[0],
	) {
		return this.client.validateCustomAgent(params);
	}
	saveCustomAgent(params: Parameters<HitchQuillClient["saveCustomAgent"]>[0]) {
		return this.client.saveCustomAgent(params);
	}
	duplicateCustomAgent(
		params: Parameters<HitchQuillClient["duplicateCustomAgent"]>[0],
	) {
		return this.client.duplicateCustomAgent(params);
	}

	startSubagent(params: Parameters<HitchQuillClient["startSubagent"]>[0]) {
		return this.client.startSubagent(params);
	}

	cancelSubagent(runId: string) {
		return this.client.cancelSubagent({ runId });
	}

	spawnTask(params: Parameters<HitchQuillClient["spawnTask"]>[0]) {
		return this.client.spawnTask(params);
	}

	cancelTask(params: Parameters<HitchQuillClient["cancelTask"]>[0]) {
		return this.client.cancelTask(params);
	}

	retryTask(params: Parameters<HitchQuillClient["retryTask"]>[0]) {
		return this.client.retryTask(params);
	}

	getTaskResult(params: Parameters<HitchQuillClient["getTaskResult"]>[0]) {
		return this.client.getTaskResult(params);
	}

	listTasks(params: Parameters<HitchQuillClient["listTasks"]>[0] = {}) {
		return this.client.listTasks(params);
	}

	getTaskStatus(params: Parameters<HitchQuillClient["getTaskStatus"]>[0]) {
		return this.client.getTaskStatus(params);
	}

	gitWorkspaceStatus(
		params: Parameters<HitchQuillClient["gitWorkspaceStatus"]>[0] = {},
	) {
		return this.client.gitWorkspaceStatus(params);
	}

	prepareGitBranch(
		params: Parameters<HitchQuillClient["prepareGitBranch"]>[0],
	) {
		return this.client.prepareGitBranch(params);
	}

	prepareGitWorktree(
		params: Parameters<HitchQuillClient["prepareGitWorktree"]>[0],
	) {
		return this.client.prepareGitWorktree(params);
	}

	prepareGitCommit(
		params: Parameters<HitchQuillClient["prepareGitCommit"]>[0],
	) {
		return this.client.prepareGitCommit(params);
	}

	prepareGitPush(
		params: Parameters<HitchQuillClient["prepareGitPush"]>[0] = {},
	) {
		return this.client.prepareGitPush(params);
	}

	prepareGitRebasePush(
		params: Parameters<HitchQuillClient["prepareGitRebasePush"]>[0] = {},
	) {
		return this.client.prepareGitRebasePush(params);
	}

	confirmGitMutation(
		params: Parameters<HitchQuillClient["confirmGitMutation"]>[0],
	) {
		return this.client.confirmGitMutation(params);
	}

	executeGitMutation(
		params: Parameters<HitchQuillClient["executeGitMutation"]>[0],
	) {
		return this.client.executeGitMutation(params);
	}

	inspectWorktreeIntegration(
		params: Parameters<HitchQuillClient["inspectWorktreeIntegration"]>[0],
	) {
		return this.client.inspectWorktreeIntegration(params);
	}

	decideWorktreeIntegration(
		params: Parameters<HitchQuillClient["decideWorktreeIntegration"]>[0],
	) {
		return this.client.decideWorktreeIntegration(params);
	}

	getSubagent(params: Parameters<HitchQuillClient["getSubagent"]>[0]) {
		return this.client.getSubagent(params);
	}

	getSubagentEvents(
		params: Parameters<HitchQuillClient["getSubagentEvents"]>[0],
	) {
		return this.client.getSubagentEvents(params);
	}

	previewEdits(edits: FileEdit[], id?: string) {
		return this.client.previewEdits({ id, edits });
	}

	decideEditBatch(batchId: string, decision: "accept" | "reject") {
		return this.client.decideEditBatch({ batchId, decision });
	}

	discoverTests(path = ".") {
		return this.client.discoverTests({ path });
	}

	runTests(params: Parameters<HitchQuillClient["runTests"]>[0]) {
		return this.client.runTests(params);
	}

	createTerminal(params: Parameters<HitchQuillClient["createTerminal"]>[0]) {
		return this.client.createTerminal(params);
	}

	writeChatProcess(sessionId: string, processId: string, data: string) {
		return this.client.writeChatProcess({ sessionId, processId, data });
	}

	/** Stops a command the chat started in the background. */
	stopChatProcess(processId: string) {
		return this.client.cancelProcess({ processId });
	}

	listChatProcesses(sessionId: string) {
		return this.client.listChatProcesses({ sessionId });
	}

	listTerminals() {
		return this.client.listTerminals({ includeExited: true });
	}

	snapshotTerminal(terminalId: string, cursor = 0) {
		return this.client.snapshotTerminal({ terminalId, cursor });
	}

	writeTerminal(terminalId: string, data: string) {
		return this.client.writeTerminal({ terminalId, data });
	}

	reconnectTerminal(terminalId: string, cursor = 0) {
		return this.client.reconnectTerminal({ terminalId, cursor });
	}

	signalTerminal(terminalId: string, signal: "SIGINT" | "SIGTERM") {
		return this.client.signalTerminal({ terminalId, signal });
	}

	shareTerminal(params: Parameters<HitchQuillClient["shareTerminal"]>[0]) {
		return this.client.shareTerminal(params);
	}

	restartTerminal(terminalId: string) {
		return this.client.restartTerminal(terminalId);
	}

	closeTerminal(terminalId: string) {
		return this.client.closeTerminal(terminalId);
	}

	createCanvas(params: { path: string; source: string }) {
		return this.client.createCanvas(params);
	}

	updateCanvas(params: {
		path: string;
		source: string;
		expectedDigest: string;
	}) {
		return this.client.updateCanvas(params);
	}

	getCanvas(params: { path: string }) {
		return this.client.getCanvas(params);
	}

	runImageWorkflow(
		params: Parameters<HitchQuillClient["runImageWorkflow"]>[0],
	) {
		return this.client.runImageWorkflow(params);
	}

	planVerification(base = "HEAD") {
		return this.client.planVerification({ base });
	}

	runVerification(base = "HEAD", checkIds: string[] = []) {
		return this.client.runVerification({ base, checkIds });
	}

	completeInline(
		params: Parameters<HitchQuillClient["completeInline"]>[0],
		signal?: AbortSignal,
	) {
		return this.client.completeInline(params, { signal });
	}

	recordCompletionFeedback(
		params: Parameters<HitchQuillClient["recordCompletionFeedback"]>[0],
	) {
		return this.client.recordCompletionFeedback(params);
	}

	listHarnesses(
		scopes: Partial<
			Record<"team" | "user" | "workspace" | "chat", string>
		> = {},
	) {
		return this.client.listHarnesses(scopes);
	}

	getHarnessCapabilities(harnessId: string) {
		return this.client.getHarnessCapabilities(harnessId);
	}

	registerHarness(params: Parameters<HitchQuillClient["registerHarness"]>[0]) {
		return this.client.registerHarness(params);
	}

	testHarness(
		harnessId: string,
		scopes: Partial<
			Record<"team" | "user" | "workspace" | "chat", string>
		> = {},
	) {
		return this.client.testHarness(harnessId, scopes);
	}

	selectHarness(params: Parameters<HitchQuillClient["selectHarness"]>[0]) {
		return this.client.selectHarness(params);
	}

	removeHarness(params: Parameters<HitchQuillClient["removeHarness"]>[0]) {
		return this.client.removeHarness(params);
	}

	async notify(method: string, params: unknown): Promise<void> {
		await this.start();
		await this.client.rpc.request(method, params);
	}

	async stop(): Promise<void> {
		await this.client.stop();
		await Promise.allSettled(this.consumers);
	}

	dispose(): void {
		void this.stop();
		this.disposeRefreshTokenRotation();
		this.releaseCredentials();
		this.listeners.clear();
	}
}

function parseReasoningEffortModels(
	provider: vscode.WorkspaceConfiguration,
): Array<{
	id: string;
	levels: ReasoningEffort[];
	endpoint: "chat" | "responses";
}> {
	const knownEffortLevels = new Set<ReasoningEffort>([
		"none",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
	const allEffortLevels: ReasoningEffort[] = ["none", "low", "medium", "high"];
	return provider
		.get<unknown[]>("databricksReasoningEffortModels", [])
		.flatMap((entry) => {
			if (typeof entry !== "object" || entry === null) return [];
			const id = (entry as { id?: unknown }).id;
			if (typeof id !== "string" || !id.trim()) return [];
			const rawLevels = (entry as { levels?: unknown }).levels;
			const levels = Array.isArray(rawLevels)
				? rawLevels.filter((level): level is ReasoningEffort =>
						knownEffortLevels.has(level as ReasoningEffort),
					)
				: [];
			const rawEndpoint = (entry as { endpoint?: unknown }).endpoint;
			const endpoint: "chat" | "responses" =
				rawEndpoint === "responses" ? "responses" : "chat";
			return [
				{
					id: id.trim(),
					levels: levels.length ? levels : allEffortLevels,
					endpoint,
				},
			];
		});
}

async function providerProfile(
	credentials: CredentialBroker,
): Promise<ProviderProfile> {
	const provider = vscode.workspace.getConfiguration("hitchquill.provider");
	const kind = provider.get<string>("kind", "local");
	const model = configuredChatModel() || undefined;
	const apiKey = await credentials.text(CredentialKey.providerApiKey);
	const manualContextWindow =
		provider.get<number>("manualContextWindow", 0) || undefined;
	const manualOutputLimit =
		provider.get<number>("manualOutputLimit", 0) || undefined;
	if (kind === "local") {
		return {
			kind: "local",
			id: "hitchquill-code-local",
			server: provider.get<
				"ollama" | "lm-studio" | "vllm" | "llama-cpp" | "openai-compatible"
			>("localServer", "ollama"),
			baseUrl: provider.get("baseUrl", "http://127.0.0.1:11434/v1"),
			defaultModel: model,
			manualContextWindow,
			manualOutputLimit,
			allowExternal: provider.get("allowExternal", false),
			auth: apiKey
				? {
						type: "api-key",
						apiKey,
						header: "Authorization",
						scheme: "Bearer",
					}
				: { type: "none" },
		};
	}
	if (kind === "openai-compatible") {
		return {
			kind: "openai-compatible",
			id: "hitchquill-code",
			baseUrl: provider.get("baseUrl", "http://127.0.0.1:11434/v1"),
			defaultModel: model,
			manualContextWindow,
			manualOutputLimit,
			auth: apiKey
				? {
						type: "api-key",
						apiKey,
						header: "Authorization",
						scheme: "Bearer",
					}
				: { type: "none" },
		};
	}
	if (kind !== "databricks") {
		throw new Error(`Unsupported HitchQuill provider kind: ${kind}`);
	}
	const workspaceUrl = provider.get<string>("databricksHost", "").trim();
	if (!workspaceUrl) {
		throw new Error("Set the Databricks workspace host before connecting");
	}
	const authType = provider.get<string>("databricksAuth", "cli");
	const reasoningEffortModels = parseReasoningEffortModels(provider);
	const discovery = {
		endpointNamePrefix:
			provider.get<string>("databricksEndpointPrefix", "").trim() || undefined,
		endpointTask:
			provider.get<string>("databricksEndpointTask", "").trim() || undefined,
		endpointTagKey:
			provider.get<string>("databricksEndpointTagKey", "").trim() || undefined,
		endpointTagValue:
			provider.get<string>("databricksEndpointTagValue", "").trim() ||
			undefined,
		onlyReadyEndpoints: provider.get("databricksOnlyReadyEndpoints", true),
		reasoningEffortModels,
	};
	if (authType === "cli") {
		return {
			kind: "databricks",
			id: "databricks",
			workspaceUrl,
			apiMode: provider.get<"serving-endpoints" | "unity-ai-gateway">(
				"databricksApiSurface",
				"serving-endpoints",
			),
			...discovery,
			defaultModel: model,
			manualContextWindow,
			manualOutputLimit,
			auth: {
				type: "databricks-cli",
				profile: provider.get<string>("databricksCliProfile", "DEFAULT").trim(),
			},
		};
	}
	if (authType === "pat") {
		if (!apiKey) throw new Error("Set a Databricks PAT before connecting");
		return {
			kind: "databricks",
			id: "databricks",
			workspaceUrl,
			apiMode: provider.get<"serving-endpoints" | "unity-ai-gateway">(
				"databricksApiSurface",
				"serving-endpoints",
			),
			...discovery,
			defaultModel: model,
			manualContextWindow,
			manualOutputLimit,
			auth: { type: "databricks-pat", token: apiKey },
		};
	}
	if (authType === "oauth-user") {
		const refreshToken = await credentials.text(
			CredentialKey.databricksOAuthRefreshToken,
		);
		if (!refreshToken) {
			throw new Error(
				'Run "HitchQuill: Sign in with Databricks" before connecting',
			);
		}
		return {
			kind: "databricks",
			id: "databricks",
			workspaceUrl,
			apiMode: provider.get<"serving-endpoints" | "unity-ai-gateway">(
				"databricksApiSurface",
				"serving-endpoints",
			),
			...discovery,
			defaultModel: model,
			manualContextWindow,
			manualOutputLimit,
			auth: {
				type: "databricks-oauth-user",
				clientId: "databricks-cli",
				refreshToken,
			},
		};
	}
	const clientId = provider.get<string>("databricksClientId", "").trim();
	const clientSecret = await credentials.text(CredentialKey.oauthClientSecret);
	if (!clientSecret) {
		throw new Error("Set the Databricks OAuth client secret before connecting");
	}
	return {
		kind: "databricks",
		id: "databricks",
		workspaceUrl,
		apiMode: provider.get<"serving-endpoints" | "unity-ai-gateway">(
			"databricksApiSurface",
			"serving-endpoints",
		),
		...discovery,
		defaultModel: model,
		manualContextWindow,
		manualOutputLimit,
		auth: {
			type: "databricks-oauth-m2m",
			clientId,
			clientSecret,
			scope: "all-apis",
		},
	};
}

/** The first line of an error, short enough for a banner. */
function briefError(error: unknown): string {
	const text = (error instanceof Error ? error.message : String(error))
		.split("\n")[0]
		.trim();
	const brief = text.length > 160 ? `${text.slice(0, 157)}…` : text;
	return /[.!?…]$/.test(brief) ? brief : `${brief}.`;
}

/** hitchquill.computerUse.trustedHosts as the daemon reads it: patterns joined by
 * commas. */
function trustedHostsSetting(): string {
	const value = vscode.workspace
		.getConfiguration("hitchquill.computerUse")
		.get<unknown>("trustedHosts", []);
	return (Array.isArray(value) ? value : [])
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter(Boolean)
		.join(",");
}
