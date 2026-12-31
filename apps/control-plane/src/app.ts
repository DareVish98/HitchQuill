import {
	createHash,
	randomBytes,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { describeSchedule, parseSchedule } from "@hitchquill/core/schedule";
import {
	BUNDLE_MAX_COMPRESSED_BYTES,
	BundleError,
	inspectBundle,
} from "@hitchquill/core/task-bundle";
import Fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import { z } from "zod";
import {
	ADMIN_USER_SORTS,
	type AdminUsageReader,
	PostgresAdminUsage,
	resolveAdminRange,
	usersCsv,
} from "./admin-usage.js";
import {
	AdminUsersInput,
	type AdminUsersRepository,
	InMemoryAdminUsers,
	PostgresAdminUsers,
} from "./admin-users.js";
import {
	type ArtifactBlobStore,
	artifactBlobStoreFromEnv,
} from "./artifact-blob-store.js";
import {
	type ArtifactRepository,
	InMemoryArtifactRepository,
	PostgresArtifactRepository,
} from "./artifact-store.js";
import {
	isArtifactGrantPath,
	isArtifactViewerPath,
	registerArtifactRoutes,
} from "./artifacts.js";
import { type AuditRecord, exportAudit } from "./audit-export.js";
import {
	type AuthContext,
	type AuthOptions,
	authOptionsFromEnvironment,
	clientScopeAllows,
	identitiesOf,
	OidcAuth,
	safeReturnTo,
	workerScopeAllows,
	workspaceScopeAllows,
} from "./auth.js";
import {
	ChatCopyService,
	type ChatCopyStore,
	InMemoryChatCopyStore,
	InMemoryLibraryItemStore,
	type LibraryItemStore,
	PostgresChatCopyStore,
	PostgresLibraryItemStore,
} from "./chat-copies.js";
import { registerChatCopyRoutes } from "./chat-copy-routes.js";
import {
	ClientEventInput,
	type ClientEvents,
	PostgresClientEvents,
} from "./client-events.js";
import { registerCloudConnectionRoutes } from "./cloud-connection-routes.js";
import {
	ConnectionError,
	type ConnectionRows,
	ConnectionService,
	gitlabRefresher,
	InMemoryConnectionRows,
	PostgresConnectionRows,
	type TaskConnectionLink,
	withModelLink,
} from "./cloud-connections.js";
import {
	DeveloperOverridesInput,
	type DeveloperOverridesRepository,
	InMemoryDeveloperOverrides,
	PostgresDeveloperOverrides,
} from "./developer-overrides.js";
import {
	applicablePolicies,
	enforceManagedRunPolicy,
	ManagedPolicy,
	ManagedPolicyDenied,
	type ManagedPolicyDocument,
} from "./enterprise-policy.js";
import {
	createKubeApi,
	httpKubeRequest,
	type KubeApi,
	type KubeConnection,
	taskClusterConnection,
} from "./kube-client.js";
import {
	defaultMemoryPolicy,
	MemoryPolicyInput,
	readMemoryPolicy,
} from "./memory-policy.js";
import {
	InMemoryModelControls,
	ModelControlsInput,
	type ModelControlsRepository,
	modelGroupsForAdmin,
	PostgresModelControls,
} from "./model-controls.js";
import {
	type ModelUpstream,
	modelUpstreamFromEnvironment,
	registerModelProxy,
} from "./model-proxy.js";
import {
	InMemoryOperationalRepository,
	type OperationalRepository,
	PostgresOperationalRepository,
} from "./operational-store.js";
import {
	type ExecOpener,
	kubeExecOpener,
	TERMINAL_PATH,
	TerminalServer,
	type TerminalTicket,
	TICKET_PURPOSE,
	TICKET_SECONDS,
} from "./pod-terminal.js";
import { loadSeedPrices, type PriceAdmin, PriceImport } from "./price-admin.js";
import {
	type RateLimitConfig,
	RateLimiter,
	rateLimitConfig,
} from "./rate-limit.js";
import {
	gitHostsFromEnvironment,
	remoteJobConfigFromEnvironment,
} from "./remote-job.js";
import { isUnpriced, taskStopReason } from "./remote-task-limits.js";
import {
	cleanPrograms,
	RemoteTaskPolicyInput,
	readRemoteTaskPolicy,
} from "./remote-task-policy.js";
import {
	decodedPathOf,
	isAdminOnly,
	isArtifactApiRoute,
	isOperatorOnlyRoute,
	isUserMutationRoute,
	pathOf,
	redactUrl,
} from "./request-policy.js";
import {
	loadSeedRoutingTable,
	RoutingTable,
	type RoutingTableDocument,
} from "./routing-table.js";
import { RemoteRunLauncher, StaticGitCredentials } from "./run-launcher.js";
import {
	InMemoryRunLogs,
	PostgresRunLogs,
	RUN_LOG_MAX_CHUNK_BYTES,
	RUN_LOG_STREAMS,
	type RunLogs,
} from "./run-logs.js";
import {
	dispatchScheduledTasks,
	OWNER_SEEN_WITHIN_MS,
	scheduledIdempotencyKey,
	scheduledObjective,
	webhookContext,
} from "./scheduled-task-runner.js";
import {
	InMemoryScheduledTasks,
	ON_DEMAND_PLACEHOLDER_SCHEDULE,
	PostgresScheduledTasks,
	REASON_NEEDS_COMPUTER,
	REASON_OWNER_AWAY,
	type RunOutcome,
	SCHEDULED_EFFORTS,
	type ScheduledClaim,
	type ScheduledOutcome,
	type ScheduledRun,
	type ScheduledTask,
	type ScheduledTaskFields,
	type ScheduledTaskStore,
	SLACK_ASK_DESCRIPTION_MAX,
	WEBHOOK_FILTERS,
} from "./scheduled-task-store.js";
import { registerScimRoutes, ScimError, sendScimError } from "./scim.js";
import { SecretBox } from "./secret-box.js";
import {
	closingTextFromLog,
	registerSlackRoutes,
	SlackClient,
	type SlackConfig,
	type SlackStartOutcome,
	slackConfigFromEnvironment,
	slackResultText,
} from "./slack-app.js";
import {
	readSlackPolicy,
	registerSlackHub,
	SlackPolicyInput,
} from "./slack-hub.js";
import {
	InMemorySlackHubStore,
	PostgresSlackHubStore,
	type SlackHubStore,
} from "./slack-hub-store.js";
import { completionText } from "./slack-intent.js";
import { SlackSocket, type SocketLike } from "./slack-socket.js";
import { registerSyncRoutes } from "./sync-routes.js";
import {
	InMemorySyncBlobStore,
	InMemorySyncRecordStore,
	PostgresSyncBlobStore,
	PostgresSyncRecordStore,
	type SyncBlobStore,
	type SyncRecordStore,
	SyncService,
} from "./sync-store.js";
import {
	BUNDLE_DEFAULT_RETENTION_DAYS,
	BUNDLE_OWNER_DEFAULT_MAX_BYTES,
	InMemoryTaskBundles,
	PostgresTaskBundles,
	type TaskBundles,
} from "./task-bundles.js";
import {
	checkSecretSet,
	InMemorySecretRows,
	PostgresSecretRows,
	TaskSecrets,
} from "./task-secrets.js";
import { UsageLimitsInput, UsageRequestInput } from "./usage-limits.js";
import {
	type BudgetBumpInput,
	type BudgetBumpPolicyDecision,
	type HarnessUsageReconciliationInput,
	StoreError,
	type UsageEventInput,
	UsageStore,
} from "./usage-store.js";
import {
	BROWSER_ID,
	BROWSER_PATH,
	BROWSER_TICKET_PURPOSE,
	type BrowserTicket,
	type ComputerRegistry,
	cleanBrowser,
	DEVICE_PATH,
	DEVICE_TICKET_PURPOSE,
	type DeviceTicket,
	hashSecret,
	InMemoryComputerRegistry,
	PostgresComputerRegistry,
	PostgresTicketLedger,
	TICKET_SECONDS as RELAY_TICKET_SECONDS,
	RelayServer,
	type RelayServerOptions,
	relayReplicaUrl,
	trustProxyFrom,
} from "./web-relay.js";
import {
	InMemoryWorkspaceStore,
	PostgresWorkspaceStore,
	type WorkspaceConfig,
	WorkspaceService,
	type WorkspaceStore,
	workspaceComputerId,
	workspaceConfigFromEnvironment,
} from "./workspaces.js";

declare module "fastify" {
	interface FastifyInstance {
		/** Starts the scheduled tasks that are due at `at` (default: now). The
		 * maintenance timer calls this every minute; tests call it directly. */
		dispatchScheduledTasks(
			at?: Date,
		): Promise<Awaited<ReturnType<typeof dispatchScheduledTasks>> | undefined>;
		/** Resolves when the Slack requests being worked on are done (tests). */
		slackIdle(): Promise<void>;
		slackHubSweep(): Promise<void>;
	}
}

/** The newest rows an audit export holds; older ones are paged with /v1/audit. */
const AUDIT_EXPORT_MAX_ROWS = 50_000;

const AutoApprovalRule = z
	.object({
		id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
		version: z.number().int().positive(),
		scopeTypes: z
			.array(
				z.enum([
					"organization",
					"user",
					"team",
					"project",
					"provider",
					"model",
				]),
			)
			.min(1),
		maxAmountMicros: z.string().regex(/^[1-9]\d*$/),
		maxDurationSeconds: z.number().int().positive(),
		rationale: z.string().trim().min(3).max(500),
	})
	.strict();

export type BudgetWorkflowConfig = {
	requiredStages: number;
	autoApprovalRules: Array<z.infer<typeof AutoApprovalRule>>;
	autoApprovalServiceIdentity: string;
};

const Policy = ManagedPolicy;

/**
 * Admin-managed connector catalog entry. `kind` "skill" entries use `url` as
 * their source. Business users only switch entries on or off in the app.
 */
const McpServer = z
	.object({
		id: z.string(),
		kind: z.enum(["mcp", "skill"]).default("mcp"),
		name: z.string().trim().min(1).max(120).optional(),
		description: z.string().trim().max(500).default(""),
		command: z.string().optional(),
		url: z.string().url().optional(),
		authType: z.enum(["none", "oauth", "token", "databricks"]).default("none"),
		/** For a "token" connector: the header the token travels in, when it is not
		 * `Authorization: Bearer` (the Acme Platform gateway reads `X-Api-Token`). */
		tokenHeader: z
			.string()
			.regex(/^[A-Za-z0-9-]{1,64}$/)
			.refine(
				(name) =>
					![
						"host",
						"content-length",
						"content-type",
						"connection",
						"transfer-encoding",
						"cookie",
					].includes(name.toLowerCase()),
				{ message: "that header can't carry a token" },
			)
			.optional(),
		// Pre-registered OAuth app (public PKCE client, never a secret) for
		// servers without dynamic client registration, such as Slack.
		oauthClientId: z.string().trim().min(1).max(200).optional(),
		oauthAuthorizationUrl: z.string().url().startsWith("https://").optional(),
		oauthTokenUrl: z.string().url().startsWith("https://").optional(),
		oauthScopes: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
		oauthRedirectUri: z
			.string()
			.regex(/^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}\/[\w./-]*$/)
			.optional(),
		defaultEnabled: z.boolean().default(false),
		args: z.array(z.string()).default([]),
		allowedTools: z.array(z.string()).default([]),
		environmentKeys: z.array(z.string()).default([]),
	})
	.refine((entry) => entry.command || entry.url, {
		message: "a connector needs a command or a URL",
	})
	.refine(
		(entry) =>
			[
				entry.oauthClientId,
				entry.oauthAuthorizationUrl,
				entry.oauthTokenUrl,
			].filter(Boolean).length %
				3 ===
			0,
		{
			message:
				"a pre-registered OAuth app needs a client ID, an authorization URL and a token URL",
		},
	);

const HarnessCatalogEntry = z.object({
	id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
	harnessId: z.string().regex(/^[a-zA-Z0-9._-]+$/),
	name: z.string().min(1).max(200),
	version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
	manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
	signingKeyId: z.string().min(1),
	transportType: z.enum(["executable", "container", "socket", "https"]),
	immutableRef: z.string().min(1),
	capabilities: z.array(z.string()),
	brokeredTools: z.array(z.string()),
	models: z.array(z.string()).default([]),
	dataResidency: z.array(z.string()).default([]),
	license: z.string().min(1),
	sbomUrl: z.string().url(),
	revoked: z.boolean().default(false),
	publishedAt: z.string().datetime(),
});

const HarnessPolicy = z.object({
	id: z.literal("team").default("team"),
	customHarnesses: z.enum(["allow", "signed-only", "deny"]),
	allowedHarnessIds: z.array(z.string()).default([]),
	pinnedVersions: z.record(z.string(), z.string()).default({}),
	minimumVersions: z.record(z.string(), z.string()).default({}),
	revokedDigests: z.array(z.string().regex(/^[a-f0-9]{64}$/)).default([]),
	allowedCapabilities: z.array(z.string()).default([]),
	allowedTools: z.array(z.string()).default([]),
	allowedModels: z.array(z.string()).default([]),
	allowedResidencies: z.array(z.string()).default([]),
	remoteEndpoints: z.boolean().default(false),
});

const Automation = z.object({
	id: z.string(),
	name: z.string(),
	enabled: z.boolean(),
	trigger: z.discriminatedUnion("type", [
		z.object({ type: z.literal("schedule"), cron: z.string() }),
		z.object({
			type: z.literal("webhook"),
			event: z.string(),
			secretRef: z.string(),
		}),
		z.object({
			type: z.literal("gitlab"),
			project: z.string(),
			events: z.array(z.enum(["merge_request", "pipeline"])),
		}),
	]),
	delegation: z.object({
		id: z.string(),
		objective: z.string(),
		dependsOn: z.array(z.string()),
		tools: z.array(z.string()),
		model: z.string().optional(),
		budgetTokens: z.number().int().positive(),
		acceptance: z.array(z.string()),
	}),
});

const Worker = z.object({
	id: z.string(),
	labels: z.record(z.string(), z.string()),
	capacity: z.number().int().positive(),
	publicKey: z.string(),
	lastSeenAt: z.string(),
});

/** A git branch name a task may be given: safe to push, and not the trunk. */
const BranchName = z
	.string()
	.min(1)
	.max(120)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)*$/)
	.refine(
		(name) =>
			!name.includes("..") && !/[./]$/.test(name) && !name.endsWith(".lock"),
		"not a usable branch name",
	);

const AgentRunCreate = z.object({
	idempotencyKey: z.string().min(1),
	/** The repository the task runs on. A task with none brings a bundle of
	 * files instead (`bundleId`): exactly one of the two. */
	repository: z.string().min(1).optional(),
	bundleId: z.string().uuid().optional(),
	baseRef: z.string().min(1).default("HEAD"),
	objective: z.string().min(1),
	owner: z.string().min(1),
	chatId: z.string().min(1).optional(),
	taskBranch: BranchName.optional(),
	mergeTarget: BranchName.optional(),
	startBranch: BranchName.optional(),
	profile: z.string().min(1).optional(),
	sessionId: z.string().min(1).optional(),
	traceId: z.string().min(1).optional(),
	execution: z
		.enum(["isolated-container", "isolated-vm"])
		.default("isolated-container"),
	networkPolicy: z.array(z.string()).default([]),
	providerId: z.string().min(1).optional(),
	modelId: z.string().min(1).optional(),
	/** How hard the model thinks on each of the run's turns. */
	effort: z.enum(SCHEDULED_EFFORTS).optional(),
	tools: z.array(z.string().min(1)).default([]),
	plugins: z.array(z.string().min(1)).default([]),
	mcpServers: z.array(z.string().min(1)).default([]),
	hooks: z.array(z.string().min(1)).default([]),
	permissionMode: z
		.enum(["read-only", "approval-required", "workspace-write"])
		.default("approval-required"),
	dataResidency: z.string().min(1).optional(),
	updateChannel: z.string().min(1).optional(),
	secretRefs: z.array(z.string()).default([]),
	spendBudgetUsd: z.number().nonnegative().default(0),
	liveApprovals: z.boolean().optional(),
});

/** A run may have a repository, files it brings, both, or neither. Neither is
 * allowed only when it is said outright (`workspace: "empty"`), so a client
 * that forgot the source cannot start an empty task by accident, and the
 * marker cannot be combined with a source. */
const SOURCE_MESSAGE =
	'give a repository, the id of the files the task brings, or both; a task with neither must say so with workspace: "empty"';
// Passed as a fresh object each time: zod rewrites the one it is given.
const sourceRule = () => ({
	message: SOURCE_MESSAGE,
	path: ["repository"],
});
const hasValidSource = (value: {
	repository?: string | undefined;
	bundleId?: string | undefined;
	workspace?: "empty" | undefined;
}) =>
	(value.repository !== undefined || value.bundleId !== undefined) !==
	(value.workspace === "empty");

const RemoteTaskCreate = z
	.object({
		idempotencyKey: z.string().min(1),
		/** A repository (https), or the id of a bundle of files uploaded to
		 * `POST /v1/remote-tasks/bundles`: exactly one. A task with a bundle
		 * runs in an empty folder holding those files; it opens no branch and no
		 * merge request, and its answer comes back as a report. */
		repository: z
			.string()
			.url()
			.refine(
				(value) => value.startsWith("https://"),
				"repository must be https",
			)
			.optional(),
		/** Files that go with the task: alone they are its whole workspace, and
		 * with a repository they are extras unpacked beside the clone. */
		bundleId: z.string().uuid().optional(),
		/** A task with neither a repository nor files says so. */
		workspace: z.literal("empty").optional(),
		baseRef: z.string().min(1).default("HEAD"),
		objective: z.string().min(1).max(100_000),
		modelId: z.string().min(1).optional(),
		effort: z.enum(SCHEDULED_EFFORTS).optional(),
		/** What to call the task's branch, where its merge request should point,
		 * and the snapshot of the person's work it started from. */
		taskBranch: BranchName.optional(),
		mergeTarget: BranchName.optional(),
		startBranch: BranchName.optional(),
		/** Who the commits are by: the name and email in the user's own git
		 * configuration, so the branch shows the person, not the tool. */
		author: z
			.object({
				name: z
					.string()
					.min(1)
					.max(100)
					.regex(/^[^\r\n]+$/),
				email: z
					.string()
					.min(3)
					.max(200)
					.regex(/^[^\s<>@]+@[^\s<>@]+$/),
			})
			.optional(),
		/** The chat this task belongs to. A user can have several chats, each with
		 * several tasks; the pod's name and labels carry a tag for it. */
		chatId: z.string().min(1).max(200).optional(),
		/** Which kind of pod to run in (`default`, or a profile the deployment
		 * lists in /v1/remote-tasks/profiles). */
		profile: z
			.string()
			.regex(/^[a-z][a-z0-9-]{0,30}$/)
			.default("default"),
		/** The scheduled task this run is of: its stored secrets and sign-ins
		 * come with it. Must be the caller's own. */
		scheduledTaskId: z.string().uuid().optional(),
		/** Sign-ins (cloud connections) this one task uses. For a one-off task
		 * the person agreed in the app (`connectionsConsent`) to it acting as
		 * them; a scheduled task's agreement was recorded when it was saved. */
		connections: z
			.array(
				z
					.object({
						id: z.string().uuid(),
						default: z.boolean().optional(),
						/** Slack only: the person approved this task to post messages. */
						post: z.boolean().optional(),
					})
					.strict(),
			)
			.max(3)
			.optional(),
		connectionsConsent: z.boolean().optional(),
		/** Secrets for this one task (names and values), given to its commands as
		 * environment variables and kept nowhere but the run's own Secret. */
		secrets: z.record(z.string(), z.string()).optional(),
		/** Credentials the task's commands need, such as package feed logins.
		 * Only names the deployment allows are accepted. */
		forwardedEnv: z
			.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), z.string().max(4096))
			.refine((value) => Object.keys(value).length <= 10, "too many variables")
			.optional(),
		/** The user's own GitLab credential (what `glab` holds). Without it the
		 * deployment's shared token is used, when one is configured. */
		gitCredential: z
			.object({
				token: z.string().min(1).max(4096),
				refreshToken: z.string().min(1).max(4096).optional(),
				clientId: z.string().min(1).max(512).optional(),
				expiresAt: z.string().datetime().optional(),
				redirectUri: z.string().url().max(2048).optional(),
			})
			.refine((value) => !value.refreshToken || value.clientId, {
				message: "clientId is required with refreshToken",
			})
			.optional(),
		/** The person's HitchQuill memory, as much as HitchQuill reads of it on each turn.
		 * It goes into the task's Secret and the pod's own memory file, so the
		 * agent follows the same preferences as on the person's computer. */
		memory: z.string().max(4_000).optional(),
		/** The person's MCP servers for the task's agent. The control plane never
		 * calls them: the pod does, from its own network. Each one's token goes
		 * into the task's Secret with the rest. */
		mcpServers: z
			.array(
				z
					.object({
						id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
						url: z
							.string()
							.url()
							.max(2048)
							.refine((value) => value.startsWith("https://"), "must be https")
							.refine((value) => {
								const url = new URL(value);
								return !url.username && !url.password;
							}, "must not contain a login"),
						transport: z.enum(["streamable-http", "sse"]),
						token: z.string().min(1).max(8192).optional(),
						tokenHeader: z
							.string()
							.regex(/^[A-Za-z0-9-]{1,64}$/)
							.refine(
								(name) =>
									![
										"host",
										"content-length",
										"content-type",
										"connection",
										"transfer-encoding",
										"cookie",
									].includes(name.toLowerCase()),
								"that header cannot carry a token",
							)
							.optional(),
						headers: z
							.record(
								z
									.string()
									.regex(/^[A-Za-z0-9-]{1,64}$/)
									.refine(
										(name) =>
											![
												"host",
												"content-length",
												"content-type",
												"connection",
												"transfer-encoding",
												"cookie",
											].includes(name.toLowerCase()),
										"that header cannot be set",
									),
								z.string().max(4096),
							)
							.refine(
								(value) => Object.keys(value).length <= 10,
								"too many headers",
							)
							.optional(),
					})
					.strict(),
			)
			.max(10)
			.refine(
				(servers) =>
					new Set(servers.map((server) => server.id)).size === servers.length,
				"server names must be different",
			)
			.optional(),
		/** The task's own Databricks sign-in: a refresh token from a sign-in made
		 * for this task alone, so renewing it in the pod never signs the app out
		 * (Databricks revokes a refresh token when it renews). Model calls go
		 * straight to Databricks as the user; usage comes back as usage events. */
		modelCredential: z
			.object({
				provider: z.literal("databricks"),
				workspaceUrl: z
					.string()
					.url()
					.max(2048)
					.refine((value) => value.startsWith("https://"), "must be https"),
				refreshToken: z.string().min(1).max(8192),
				clientId: z.string().min(1).max(512).default("databricks-cli"),
			})
			.optional(),
		permissionMode: z
			.enum(["read-only", "approval-required", "workspace-write"])
			.default("workspace-write"),
		networkPolicy: z.array(z.string()).default([]),
		spendBudgetUsd: z.number().nonnegative().max(10_000).optional(),
		/** The app that started the task can show its requests for approval and
		 * send the answer, so the pod waits for it instead of refusing at once. */
		liveApprovals: z.boolean().optional(),
	})
	.refine(hasValidSource, sourceRule());

/** What a person sends to make or change a scheduled task. The schedule is
 * checked by the shared module (the same one the app uses), not here. */
const ScheduledTaskBody = z.object({
	name: z.string().trim().min(1).max(120),
	prompt: z
		.string()
		.max(100_000)
		.refine((value) => value.trim().length > 0, "the prompt is empty"),
	/** A repository, or the id of the files the task brings (exactly one;
	 * `scheduledFields` checks, because this schema is extended below). */
	repository: z
		.string()
		.url()
		.max(2048)
		.refine((value) => value.startsWith("https://"), "repository must be https")
		.optional(),
	bundleId: z.string().uuid().optional(),
	workspace: z.literal("empty").optional(),
	baseRef: z
		.string()
		.min(1)
		.max(200)
		.regex(/^\S+$/, "not a usable branch name")
		.default("HEAD"),
	modelId: z.string().min(1).max(200).nullish(),
	/** The thinking effort for every run's turns; null or absent lets the
	 * model decide. */
	effort: z.enum(SCHEDULED_EFFORTS).nullish(),
	profile: z
		.string()
		.regex(/^[a-z][a-z0-9-]{0,30}$/)
		.default("default"),
	permissions: z.enum(["read-only", "trusted"]).default("read-only"),
	/** Required unless the task is on demand (checked in scheduledFields). */
	schedule: z.unknown().optional(),
	/** Create paused. */
	enabled: z.boolean().optional(),
	/** Each run's spending budget in USD (more than 0, at most 1000). On an
	 * update, null or absent clears it, as for the model. */
	spendCapUsd: z.number().positive().max(1000).nullish(),
	/** Turns the task's webhook on (a new secret URL is returned once, in
	 * `webhook`) or off. Absent leaves it as it is. */
	webhook: z.boolean().optional(),
	/** Which webhook deliveries start a run. Absent keeps the task's own. */
	webhookFilter: z.enum(WEBHOOK_FILTERS).optional(),
	/** Started only when asked (Run now, the webhook, Slack), never on the
	 * schedule, which may then be left out. Absent means false. */
	onDemand: z.boolean().optional(),
	/** Lets people ask for the task in Slack. Absent or null turns it off. */
	slackAsk: z
		.object({
			enabled: z.boolean(),
			description: z.string().trim().max(SLACK_ASK_DESCRIPTION_MAX),
			mayComment: z.boolean().default(false),
			channels: z
				.array(
					z
						.string()
						.trim()
						.regex(/^[A-Za-z0-9]{1,30}$/, "not a Slack channel id"),
				)
				.max(100)
				.default([]),
		})
		.nullish(),
});
const ScheduledTaskUpdate = ScheduledTaskBody.extend({
	/** The version the person was looking at; a newer one means it changed. */
	version: z.number().int().positive(),
});

/** The most a webhook delivery may be (GitLab's merge request events run to
 * tens of KB); only the first 8 KB of it reaches the agent. */
const WEBHOOK_BODY_LIMIT_BYTES = 256 * 1024;
/** At most one webhook-started run of a task a minute. */
const WEBHOOK_MIN_GAP_MS = 60_000;
/** Webhook deliveries from one address a minute, before any lookup. Without
 * a trusted proxy setting the address is the ingress's, so this is in effect
 * a cap on all webhook traffic to one instance. */
const WEBHOOK_PER_ADDRESS_PER_MINUTE = 300;
/** Slack requests from one address a minute, before the signature is
 * checked. */
const SLACK_PER_ADDRESS_PER_MINUTE = 600;

/** A GitLab merge request event for a merge request just opened. */
function isGitLabMergeRequestOpened(body: unknown): boolean {
	if (typeof body !== "object" || body === null) return false;
	const event = body as {
		object_kind?: unknown;
		object_attributes?: { action?: unknown } | null;
	};
	return (
		event.object_kind === "merge_request" &&
		event.object_attributes?.action === "open"
	);
}

/** What a person sees of a scheduled task. */
const scheduledTaskView = (task: ScheduledTask) => ({
	id: task.id,
	name: task.name,
	prompt: task.prompt,
	repository: task.repository,
	bundleId: task.bundleId,
	workspace: task.emptyWorkspace ? ("empty" as const) : null,
	baseRef: task.baseRef,
	modelId: task.modelId,
	effort: task.effort,
	profile: task.profile,
	permissions: task.permissions,
	schedule: task.schedule,
	scheduleText: task.onDemand ? "On demand" : describeSchedule(task.schedule),
	onDemand: task.onDemand,
	slackAsk: task.slackAsk,
	enabled: task.enabled,
	nextRunAt: task.nextRunAt,
	createdAt: task.createdAt,
	updatedAt: task.updatedAt,
	version: task.version,
	spendCapUsd: task.spendCapUsd,
	/** Whether it has a webhook; the secret URL is shown only when made. */
	webhook: task.webhook,
	webhookFilter: task.webhookFilter,
	/** Why the service paused it by itself (cleared when it is resumed). */
	pausedReason: task.pausedReason,
	...(task.costMicros30d !== undefined
		? { costMicros30d: task.costMicros30d }
		: {}),
	...(task.costMicros7d !== undefined
		? { costMicros7d: task.costMicros7d }
		: {}),
	...(task.costMicrosAll !== undefined
		? { costMicrosAll: task.costMicrosAll }
		: {}),
});

const scheduledRunView = (run: ScheduledRun) => ({
	id: run.id,
	slot: run.slot,
	status: run.status,
	reason: run.reason,
	runId: run.runId,
	createdAt: run.createdAt,
	updatedAt: run.updatedAt,
	/** How it started: schedule, catch-up, manual, webhook or retry. */
	trigger: run.trigger,
	/** What its cloud task's model calls cost so far; null when unknown. */
	costMicros: run.costMicros,
	...(run.retryAt ? { retryAt: run.retryAt } : {}),
	/** The merge request it was asked about, and who asked in Slack. */
	mergeRequest: run.mergeRequest,
	askedBy: run.slack?.askedBy.name || null,
});

/** What a worker pod may put in a run event. Everything else in the run's
 * state (owner, budgets, lease, model usage) is set by the control plane. */
const WORKER_EVENT_KEYS = new Set([
	"branch",
	"commit",
	// Whether the task ended on a commit other than the one it started from.
	"changed",
	"checkpointId",
	"toolCalls",
	"toolResults",
	"approvalsDenied",
	"textEvents",
	"elapsedSeconds",
	// How many sub-agents the agent started, are going, and are waiting for an
	// approval: counts only.
	"subAgentsStarted",
	"subAgentsRunning",
	"subAgentsWaiting",
	"approvalRequestId",
	"effect",
	"decision",
	// What the agent wants to do (secrets hidden), and the "always" it offers,
	// for the owner to decide on.
	"approvalSummary",
	"approvalAlways",
	"error",
	// The merge request the task opened when it finished (or why it could
	// not): shown to the person and told to the chat's agent.
	"mergeRequestUrl",
	"mergeRequestError",
	// A task with no repository: how many files it saved, and how much (counts
	// only; the files themselves go to the outputs route).
	"outputFiles",
	"outputBytes",
	// Links to the artifacts the agent published during the run (private to
	// its owner), the whole list each time.
	"artifactUrls",
]);

const AgentRunEvent = z.object({
	commandId: z.string().min(1),
	type: z.enum([
		"claimed",
		"started",
		"progress",
		"checkpoint",
		"artifact",
		"approval-requested",
		"completed",
		"failed",
		"cancelled",
		"interrupted",
	]),
	payload: z.record(z.string(), z.unknown()).default({}),
});

const AgentRunClaim = z.object({
	commandId: z.string().min(1),
	workerId: z.string().min(1),
	leaseSeconds: z.number().int().min(10).max(3600).default(300),
});

const Handoff = z.object({
	commandId: z.string().min(1),
	direction: z.enum(["local-to-cloud", "cloud-to-local"]),
	checkpointId: z.string().min(1),
	parentCheckpointId: z.string().min(1).optional(),
	repositoryDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

const Memory = z.object({
	id: z.string(),
	scope: z.enum(["user", "team", "repository", "run"]),
	scopeId: z.string().min(1),
	content: z.string().min(1),
	provenance: z.object({
		source: z.string().min(1),
		actor: z.string().min(1),
		recordedAt: z.string(),
	}),
	reviewAt: z.string().optional(),
	expiresAt: z.string().optional(),
});

const Integration = z.object({
	id: z.string(),
	type: z.enum([
		"github",
		"gitlab",
		"bitbucket",
		"slack",
		"linear",
		"sentry",
		"pagerduty",
	]),
	enabled: z.boolean(),
	credentialRef: z.string().min(1),
	capabilities: z.array(z.string()).default([]),
});

/** How many bundles of task files one person may upload in an hour. */
const BUNDLE_UPLOADS_PER_HOUR = 30;

const FEEDBACK_MAX_FILES = 5;
const FEEDBACK_MAX_FILE_BYTES = 5 * 1024 * 1024;
const FEEDBACK_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const FEEDBACK_BODY_LIMIT_BYTES = 12 * 1024 * 1024;
const FEEDBACK_SERVED_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"application/pdf",
	"text/plain",
	"text/csv",
	"application/json",
]);

/** Only plain, known types are served with their own type; the rest download as binary. */
function feedbackContentType(value: string): string {
	const type = value.split(";")[0]?.trim().toLowerCase() ?? "";
	return FEEDBACK_SERVED_TYPES.has(type) ? type : "application/octet-stream";
}

function feedbackFileName(value: string): string {
	const name = (value.split(/[\\/]/).pop() ?? "")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: strips control characters from a file name
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.trim()
		.slice(0, 200);
	return name || "attachment";
}

/** Whose usage a dashboard request names. `self=1` is the signed-in person's
 * own, whatever their role: an operator who names nobody is answered with
 * everyone's. */
export function dashboardRequestedUser(
	signedInUserId: string,
	query: { userId?: string; self?: string },
): string | undefined {
	return query.self === "1" ? signedInUserId : query.userId;
}

export function createApp(
	options: {
		/** @deprecated test compatibility; operational events now use PostgreSQL. */
		eventStorePath?: string;
		now?: () => Date;
		updateFetch?: typeof fetch;
		updateConfig?: {
			gitlabApiUrl: string;
			projectId: string;
			packageName?: string;
			serviceToken?: string;
			staticBaseUrl?: string;
			/** `owner/repo`: releases published on GitHub (see updateFileUrl). */
			githubRepo?: string;
			publicBaseUrl?: string;
		};
		authOptions?: AuthOptions;
		/** Test seam; defaults to PostgreSQL aggregates over usage_events. */
		adminUsage?: AdminUsageReader;
		/** Test seam; defaults to the PostgreSQL usage store. */
		priceAdmin?: PriceAdmin;
		/** Test seam; defaults to PostgreSQL. Which models people may use. */
		modelControls?: ModelControlsRepository;
		/** Test seam; defaults to PostgreSQL. Admins added on the admin site. */
		adminUsers?: AdminUsersRepository;
		/** Test seam; defaults to PostgreSQL. People made developers by hand. */
		developerOverrides?: DeveloperOverridesRepository;
		/** Test seam; defaults to PostgreSQL. */
		clientEvents?: ClientEvents;
		/** Test seam; defaults to PostgreSQL. What cloud-task pods printed. */
		runLogs?: RunLogs;
		/** Test seam; defaults to PostgreSQL. The files tasks with no
		 * repository bring and hand back. */
		taskBundles?: TaskBundles;
		/** Test seams for the sign-ins and secrets cloud tasks use. Without a
		 * `HITCHQUILL_SECRET_KEYS` key (or one passed here) the features are off. */
		cloudConnections?: ConnectionService;
		connectionRows?: ConnectionRows;
		taskSecrets?: TaskSecrets;
		databaseUrl?: string;
		migrateDatabase?: boolean;
		operationalRepository?: OperationalRepository;
		/** Test seam; defaults to PostgreSQL. The per-user scheduled tasks. */
		scheduledTasks?: ScheduledTaskStore;
		slackHubStore?: SlackHubStore;
		artifactRepository?: ArtifactRepository;
		artifactBlobStore?: ArtifactBlobStore;
		/** Public origin used in artifact share URLs (e.g. https://hitchquill.example.com). */
		publicBaseUrl?: string;
		budgetWorkflowConfig?: BudgetWorkflowConfig;
		/** Runs remote tasks as Kubernetes Jobs. Defaults to the environment
		 * (HITCHQUILL_REMOTE_TASKS_*); absent when remote tasks are not enabled. */
		remoteRunLauncher?: RemoteRunLauncher;
		/** Opens a Kubernetes exec for a task terminal. Defaults to the
		 * in-cluster connection when remote tasks come from the environment. */
		terminalExec?: ExecOpener;
		/** HitchQuill in the browser (docs/web-app.md): where computers'
		 * connections are. Defaults to PostgreSQL (in memory in tests). */
		computerRegistry?: ComputerRegistry;
		/** This replica's address for the others (default: POD_IP). */
		relayReplicaUrl?: string;
		/** The relay's timings and ticket ledger (tests shorten them). */
		relayOptions?: Pick<
			RelayServerOptions,
			| "heartbeatMs"
			| "browserLifetimeMs"
			| "deviceLifetimeMs"
			| "renewGraceMs"
			| "tickets"
		>;
		/** Databricks token requests of the browser's sign-in (tests). */
		databricksOauthFetch?: typeof fetch;
		/** The Databricks credential remote-task pods use through the model
		 * proxy. Defaults to HITCHQUILL_MODEL_PROXY_DATABRICKS_*. */
		modelUpstream?: ModelUpstream;
		/** Cloud workspaces (docs/design/cloud-workspace.md). Defaults to the
		 * environment (HITCHQUILL_WORKSPACES_*, on top of the remote tasks'
		 * cluster settings). */
		workspaces?: {
			config?: WorkspaceConfig;
			kube?: KubeApi;
			store?: WorkspaceStore;
		};
		/** The server copy of computer chats and the synced Library items
		 * (chat-copies.ts). Default: Postgres with a database, else memory. */
		sync?: { records?: SyncRecordStore; blobs?: SyncBlobStore };
		chatCopies?: {
			copies?: ChatCopyStore;
			items?: LibraryItemStore;
		};
		/** Test seam: how the server talks to GitLab for its sign-in. */
		gitlabFetch?: typeof fetch;
		/** Test seam: where log lines go (defaults to stdout). */
		logStream?: { write(line: string): void };
		/** Per-user request limits (default: environment, then built-in values). */
		rateLimits?: Partial<RateLimitConfig>;
		/** Also write a durable audit row for successful reads (default: only
		 * changes and refusals; HITCHQUILL_AUDIT_READS=true turns reads on). */
		auditReads?: boolean;
		/** Asking for tasks in Slack. Defaults to the environment
		 * (SLACK_BOT_TOKEN with SLACK_APP_TOKEN or SLACK_SIGNING_SECRET, SLACK_INTENT_MODEL); null
		 * turns it off. `fetch` is how Slack is called (a test seam). */
		slack?: {
			config?: SlackConfig | null;
			fetch?: typeof fetch;
			/** Opens the Socket Mode connection (tests: a fake). */
			connect?: (url: string) => SocketLike;
		};
	} = {},
): FastifyInstance {
	const app = Fastify({
		// The address a browser asks from is the one the computer shows and
		// cools down: behind the ingress, read it from the hops trusted.
		trustProxy: trustProxyFrom(process.env.HITCHQUILL_TRUST_PROXY),
		logger: {
			...(options.logStream ? { stream: options.logStream } : {}),
			serializers: {
				// View-grant links, sign-in codes and CLI approval requests ride in
				// the URL; they are credentials and must not reach the logs.
				req(request: FastifyRequest) {
					return {
						method: request.method,
						url: redactUrl(request.url),
						host: request.host,
						remoteAddress: request.ip,
						remotePort: request.socket?.remotePort,
					};
				},
			},
		},
	});
	const instanceId =
		process.env.HOSTNAME ?? `control-plane-${randomUUID().slice(0, 8)}`;
	const now = options.now ?? (() => new Date());
	const budgetWorkflow =
		options.budgetWorkflowConfig ?? budgetWorkflowConfigFromEnvironment();
	const updateFetch = options.updateFetch ?? fetch;
	const updateConfig = options.updateConfig ?? {
		gitlabApiUrl: process.env.HITCHQUILL_UPDATE_GITLAB_API_URL ?? "",
		projectId: process.env.HITCHQUILL_UPDATE_GITLAB_PROJECT_ID ?? "",
		packageName: process.env.HITCHQUILL_UPDATE_PACKAGE_NAME ?? "hitchquill",
		serviceToken: process.env.HITCHQUILL_UPDATE_GITLAB_TOKEN,
		staticBaseUrl: process.env.HITCHQUILL_UPDATE_STATIC_BASE_URL,
		githubRepo: process.env.HITCHQUILL_UPDATE_GITHUB_REPO,
		publicBaseUrl: process.env.HITCHQUILL_UPDATE_PUBLIC_BASE_URL,
	};
	let activeAssetDownloads = 0;
	const maxAssetDownloads = Math.max(
		1,
		Number(process.env.HITCHQUILL_UPDATE_MAX_CONCURRENT_DOWNLOADS) || 4,
	);
	const updateCache = new Map<
		string,
		{ body: string; etag: string; expiresAt: number }
	>();
	const resolvedAuthOptions =
		options.authOptions ?? authOptionsFromEnvironment(updateFetch);
	const auth = new OidcAuth(resolvedAuthOptions);
	const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
	const usageStore = databaseUrl ? new UsageStore(databaseUrl) : undefined;
	const adminUsage =
		options.adminUsage ??
		(usageStore ? new PostgresAdminUsage(usageStore.pool) : undefined);
	const priceAdmin: PriceAdmin | undefined = options.priceAdmin ?? usageStore;
	const modelControlsCache = new Map<
		string,
		{
			at: number;
			controls: { disabledGroups: string[]; disabledModels: string[] };
		}
	>();
	const modelControls: ModelControlsRepository | undefined =
		options.modelControls ??
		(usageStore
			? new PostgresModelControls(usageStore.pool)
			: process.env.NODE_ENV === "test"
				? new InMemoryModelControls()
				: undefined);
	// Admins added on the admin site. The role is worked out on every request,
	// so the list is kept in memory and refreshed, never queried per request.
	const adminUsers: AdminUsersRepository | undefined =
		options.adminUsers ??
		(usageStore
			? new PostgresAdminUsers(usageStore.pool)
			: process.env.NODE_ENV === "test"
				? new InMemoryAdminUsers()
				: undefined);
	const adminTenant = auth.tenantId() ?? "local";
	let addedAdmins: ReadonlySet<string> = new Set();
	const refreshAddedAdmins = async () => {
		if (!adminUsers) return;
		try {
			addedAdmins = new Set((await adminUsers.get(adminTenant)).emails);
		} catch (error) {
			// Keep the last list: a database hiccup must not demote anyone.
			app.log.warn({ err: error }, "could not refresh the admin list");
		}
	};
	auth.setExtraAdmins(() => addedAdmins);
	// People an admin made developers by hand; kept in memory like the admins.
	const developerOverrides: DeveloperOverridesRepository | undefined =
		options.developerOverrides ??
		(usageStore
			? new PostgresDeveloperOverrides(usageStore.pool)
			: process.env.NODE_ENV === "test"
				? new InMemoryDeveloperOverrides()
				: undefined);
	let developerEmails: ReadonlySet<string> = new Set();
	const refreshDeveloperOverrides = async () => {
		if (!developerOverrides) return;
		try {
			developerEmails = new Set(
				(await developerOverrides.get(adminTenant)).emails,
			);
		} catch (error) {
			// Keep the last list: a database hiccup must not demote anyone.
			app.log.warn({ err: error }, "could not refresh the developer list");
		}
	};
	auth.setDeveloperOverrides(() => developerEmails);
	const clientEvents: ClientEvents | undefined =
		options.clientEvents ??
		(usageStore ? new PostgresClientEvents(usageStore.pool) : undefined);
	const runLogs: RunLogs =
		options.runLogs ??
		(usageStore ? new PostgresRunLogs(usageStore.pool) : new InMemoryRunLogs());
	const taskBundles: TaskBundles =
		options.taskBundles ??
		(usageStore
			? new PostgresTaskBundles(usageStore.pool)
			: new InMemoryTaskBundles());
	const bundleOwnerMaxBytes =
		Number(process.env.HITCHQUILL_TASK_BUNDLE_OWNER_MAX_MB) > 0
			? Number(process.env.HITCHQUILL_TASK_BUNDLE_OWNER_MAX_MB) * 1024 * 1024
			: BUNDLE_OWNER_DEFAULT_MAX_BYTES;
	const bundleRetentionDays =
		Number(process.env.HITCHQUILL_TASK_BUNDLE_RETENTION_DAYS) > 0
			? Number(process.env.HITCHQUILL_TASK_BUNDLE_RETENTION_DAYS)
			: BUNDLE_DEFAULT_RETENTION_DAYS;
	const operationalStore =
		options.operationalRepository ??
		(usageStore
			? new PostgresOperationalRepository(usageStore.pool)
			: process.env.NODE_ENV === "test"
				? new InMemoryOperationalRepository(now)
				: undefined);
	if (!operationalStore)
		throw new Error(
			"DATABASE_URL is required; in-memory operational state is test-only",
		);
	// Sign-ins and secrets for cloud tasks: sealed with the key in
	// HITCHQUILL_SECRET_KEYS. With no key the features answer "not set up" rather
	// than store anything unsealed. A badly formed key stops the server.
	const secretBox = SecretBox.fromEnv();
	const connectionRows: ConnectionRows =
		options.connectionRows ??
		(usageStore
			? new PostgresConnectionRows(usageStore.pool)
			: new InMemoryConnectionRows());
	const recordSecurityAudit = async (event: {
		action: string;
		tenantId: string;
		actor: string;
		resourceId: string;
		outcome: "success" | "denied" | "failure";
		metadata?: Record<string, unknown>;
	}) => {
		await operationalStore.recordAudit({
			tenantId: event.tenantId,
			actorId: event.actor,
			actorRole: "user",
			action: event.action,
			resourceType: "cloud-task-credential",
			resourceId: event.resourceId,
			outcome: event.outcome === "success" ? "allowed" : "denied",
			correlationId: event.resourceId,
			// Arrays (secret names) are written as a comma-separated string.
			metadata: Object.fromEntries(
				Object.entries(event.metadata ?? {}).map(([key, value]) => [
					key,
					Array.isArray(value)
						? value.join(",")
						: typeof value === "string" ||
								typeof value === "number" ||
								typeof value === "boolean"
							? value
							: String(value),
				]),
			),
		});
	};
	// Where a GitLab sign-in made in the browser comes back to (the website
	// serves the server's routes under /api).
	const publicOrigin = (
		options.publicBaseUrl ??
		process.env.HITCHQUILL_PUBLIC_BASE_URL ??
		originOf(process.env.HITCHQUILL_OIDC_REDIRECT_URI) ??
		""
	).replace(/\/+$/, "");
	const gitlabRedirectUri =
		process.env.HITCHQUILL_GITLAB_OAUTH_REDIRECT_URI ??
		(publicOrigin
			? `${publicOrigin}/api/v1/web/oauth/gitlab/callback`
			: undefined);
	const gitHosts = gitHostsFromEnvironment(process.env);
	const gitlabFetch = options.gitlabFetch ?? fetch;
	const cloudConnections: ConnectionService | undefined =
		options.cloudConnections ??
		(secretBox
			? new ConnectionService({
					rows: connectionRows,
					box: secretBox,
					audit: recordSecurityAudit,
					now,
					gitHosts,
					gitlabRefresher: gitlabRefresher({
						fetch: gitlabFetch,
						...(process.env.HITCHQUILL_GITLAB_OAUTH_CLIENT_SECRET
							? {
									clientSecret:
										process.env.HITCHQUILL_GITLAB_OAUTH_CLIENT_SECRET,
								}
							: {}),
						...(gitlabRedirectUri ? { redirectUri: gitlabRedirectUri } : {}),
					}),
				})
			: undefined);
	// ---- Cloud workspaces (docs/design/cloud-workspace.md) --------------
	const workspaceConfig =
		options.workspaces?.config ?? workspaceConfigFromEnvironment(process.env);
	let workspaceKube: KubeApi | undefined = options.workspaces?.kube;
	if (!workspaceKube && workspaceConfig.enabled && !options.workspaces)
		try {
			workspaceKube = createKubeApi(
				httpKubeRequest(taskClusterConnection(process.env).connection),
			);
		} catch (error) {
			app.log.error(
				{ err: error },
				"cloud workspaces cannot reach their cluster; starting one will fail",
			);
		}
	const workspaces = new WorkspaceService({
		store:
			options.workspaces?.store ??
			(usageStore
				? new PostgresWorkspaceStore(usageStore.pool)
				: new InMemoryWorkspaceStore()),
		config: workspaceConfig,
		...(workspaceKube ? { kube: workspaceKube } : {}),
		issueToken: (input) => auth.issueWorkspaceToken(input),
		derive: (purpose, value) => auth.deriveValue(purpose, value),
		now,
		log: (message, detail) => app.log.warn(detail ?? {}, message),
		audit: (event) =>
			void operationalStore
				.recordAudit({
					tenantId: event.tenantId,
					actorId: event.userId,
					actorRole: "user",
					action: `workspace ${event.action}`,
					resourceType: "workspace",
					resourceId: event.workspaceId,
					outcome: "allowed",
					...(event.metadata
						? {
								metadata: Object.fromEntries(
									Object.entries(event.metadata).map(([key, value]) => [
										key,
										typeof value === "number" || typeof value === "boolean"
											? value
											: String(value),
									]),
								),
							}
						: {}),
				})
				.catch((error) =>
					app.log.warn({ err: error }, "could not audit a workspace"),
				),
	});
	/** The person's workspace's computer id on the relay (whether or not
	 * workspaces are on: nobody else may ever claim it). */
	const cloudComputerId = (tenantId: string, userId: string) =>
		workspaceComputerId(
			(purpose, value) => auth.deriveValue(purpose, value),
			tenantId,
			userId,
		);
	const workspaceReaper = workspaceConfig.enabled
		? setInterval(
				() =>
					void workspaces
						.reap()
						.catch((error) =>
							app.log.error({ err: error }, "workspace reaper failed"),
						),
				60_000,
			)
		: undefined;
	workspaceReaper?.unref();
	const taskSecrets: TaskSecrets | undefined =
		options.taskSecrets ??
		(secretBox
			? new TaskSecrets({
					rows: usageStore
						? new PostgresSecretRows(usageStore.pool)
						: new InMemorySecretRows(),
					box: secretBox,
					audit: recordSecurityAudit,
					now,
				})
			: undefined);
	const scheduledTasks: ScheduledTaskStore | undefined =
		options.scheduledTasks ??
		(usageStore
			? new PostgresScheduledTasks(usageStore.pool)
			: process.env.NODE_ENV === "test"
				? new InMemoryScheduledTasks(now)
				: undefined);
	const artifactStore =
		options.artifactRepository ??
		(usageStore
			? new PostgresArtifactRepository(
					usageStore.pool,
					options.artifactBlobStore ?? artifactBlobStoreFromEnv(),
				)
			: new InMemoryArtifactRepository(now));
	const limits: RateLimitConfig = {
		...rateLimitConfig(),
		...options.rateLimits,
	};
	const limiter = new RateLimiter();
	const openStreams = new Map<string, number>();
	const auditReads =
		options.auditReads ?? process.env.HITCHQUILL_AUDIT_READS === "true";
	const requestAuth = new WeakMap<object, AuthContext>();
	const eventWaiters = new Set<(tenantId: string) => void>();
	let stopEventSubscription: (() => Promise<void>) | undefined;
	auth.registerRoutes(app);
	if (usageStore && options.migrateDatabase !== false)
		app.addHook("onReady", async () => usageStore.migrate());
	// Key rotation: with the new key first in HITCHQUILL_SECRET_KEYS (the old one
	// still listed), start once with HITCHQUILL_SECRET_REWRAP=true. Every stored
	// sign-in and secret is re-wrapped under the new key without being decrypted,
	// and the old key can be dropped after the log says how many were done.
	if (process.env.HITCHQUILL_SECRET_REWRAP === "true" && secretBox)
		app.addHook("onReady", async () => {
			try {
				const connections = (await cloudConnections?.rewrapAll()) ?? 0;
				const secrets = (await taskSecrets?.rewrapAll()) ?? 0;
				// Chat copies and Library items (set up further down; the hook
				// runs once the app is ready).
				const copied = (await chatCopies?.rewrapAll()) ?? {
					copies: 0,
					items: 0,
					failed: 0,
				};
				app.log.info(
					{
						connections,
						secrets,
						chatCopies: copied.copies,
						libraryItems: copied.items,
						notOpened: copied.failed,
						activeKey: secretBox.activeKeyId,
					},
					"re-wrapped stored sign-ins and secrets under the active key",
				);
			} catch (error) {
				app.log.error({ err: error }, "could not re-wrap stored secrets");
			}
		});
	// Ship known prices with the service: models that have none get the
	// committed rate; an admin's own prices are never overwritten.
	// The signed-in tenant: the Entra tenant, or the one tenant every person
	// belongs to with any other OpenID Connect provider.
	const seedTenant = resolvedAuthOptions.tenantId;
	// ...and likewise the benchmark's routing table, only when none exists.
	if (seedTenant && process.env.HITCHQUILL_ROUTING_SEED !== "off")
		app.addHook("onReady", async () => {
			try {
				const seed = await loadSeedRoutingTable();
				if (!seed) return;
				const existing = await operationalStore.getResource(
					seedTenant,
					"routing-table",
					"default",
				);
				if (!existing)
					await operationalStore.putResource(
						seedTenant,
						"routing-table",
						"default",
						seed,
						"service:routing-seed",
					);
			} catch (error) {
				app.log.error(
					{ error: error instanceof Error ? error.message : String(error) },
					"routing seed failed",
				);
			}
		});
	if (usageStore && seedTenant && process.env.HITCHQUILL_PRICE_SEED !== "off")
		app.addHook("onReady", async () => {
			try {
				const seed = await loadSeedPrices();
				if (seed.length)
					await usageStore.importPrices(
						seedTenant,
						"service:price-seed",
						seed,
						"missing",
					);
				// A first price covers the calls made before it was loaded too.
				await usageStore.backdateSeedPrices(seedTenant);
				// Events stored before their model had a price (they show as $0).
				await usageStore.repriceUnpriced(seedTenant);
			} catch (error) {
				app.log.error(
					{ error: error instanceof Error ? error.message : String(error) },
					"price seed failed",
				);
			}
		});
	app.addHook("onReady", async () => {
		stopEventSubscription = await operationalStore.subscribe(
			(_cursor, tenantId) => {
				for (const wake of eventWaiters) wake(tenantId);
			},
		);
	});
	/** Starts what scheduled tasks are due; set where the launcher is known. */
	let dispatchScheduled: (
		at?: Date,
	) => Promise<Awaited<ReturnType<typeof dispatchScheduledTasks>> | undefined> =
		async () => undefined;
	const maintenanceTimer = usageStore
		? setInterval(
				() =>
					void Promise.all([
						usageStore.reconcileMaintenance(),
						operationalStore.requeueExpiredRuns(),
						operationalStore.enforceRetention(now()),
						runLogs.purge(now()),
						taskBundles.purge(now()),
						cloudConnections?.keepAlive(),
						operationalStore.dispatchDueAutomations(instanceId),
						dispatchScheduled(),
						operationalStore.processOutbox(instanceId, deliverOutboxEvent),
					]).catch((error) =>
						app.log.error(
							{
								error: error instanceof Error ? error.message : String(error),
							},
							"control-plane maintenance failed",
						),
					),
				60_000,
			)
		: undefined;
	maintenanceTimer?.unref();
	void refreshAddedAdmins();
	void refreshDeveloperOverrides();
	const adminListTimer = adminUsers
		? setInterval(() => void refreshAddedAdmins(), 60_000)
		: undefined;
	adminListTimer?.unref();
	const developerListTimer = developerOverrides
		? setInterval(() => void refreshDeveloperOverrides(), 60_000)
		: undefined;
	developerListTimer?.unref();
	app.addHook("onClose", async () => {
		if (adminListTimer) clearInterval(adminListTimer);
		if (developerListTimer) clearInterval(developerListTimer);
		if (maintenanceTimer) clearInterval(maintenanceTimer);
		if (workspaceReaper) clearInterval(workspaceReaper);
		await stopEventSubscription?.();
		await operationalStore.close();
		await usageStore?.close();
	});

	app.setErrorHandler((error, request, reply) => {
		if (error instanceof ScimError) return sendScimError(reply, error);
		const message = error instanceof Error ? error.message : String(error);
		if (
			error instanceof z.ZodError ||
			message.startsWith("control plane accepts operational metadata only")
		)
			return reply.code(400).send({ error: message });
		if (error instanceof StoreError)
			return reply.code(error.statusCode).send({ error: error.message });
		if (error instanceof ManagedPolicyDenied)
			return reply.code(error.statusCode).send({
				error: error.message,
				capability: error.capability,
				deniedValues: error.deniedValues,
			});
		// Client mistakes Fastify itself reports (bad JSON, too large, not found)
		// keep their message. Anything else is ours: log the detail, and answer
		// without it (database errors carry connection details).
		const status = (error as { statusCode?: number }).statusCode ?? 500;
		if (status < 500) return reply.send(error);
		request.log.error({ err: error }, "request failed");
		return reply
			.code(status)
			.send({ error: "internal error", requestId: request.id });
	});

	app.addHook("onRequest", async (request, reply) => {
		// A scheduled task's webhook: no sign-in (the token in the path is the
		// credential), but a per-address limit before anything is looked up.
		if (
			request.method === "POST" &&
			request.routeOptions.url === "/v1/hooks/scheduled/:token"
		) {
			const decision = limiter.take(
				`hook:${request.ip}`,
				WEBHOOK_PER_ADDRESS_PER_MINUTE,
				60_000,
				now().getTime(),
			);
			if (!decision.allowed)
				return reply
					.code(429)
					.header("retry-after", String(decision.retryAfterSeconds))
					.send({ error: "too many requests; slow down" });
			return;
		}
		// Slack's requests: no sign-in (Slack signs them, and the route checks
		// the signature), but a per-address limit first.
		if (
			request.method === "POST" &&
			(request.routeOptions.url === "/v1/slack/events" ||
				request.routeOptions.url === "/v1/slack/actions")
		) {
			const decision = limiter.take(
				`slack:${request.ip}`,
				SLACK_PER_ADDRESS_PER_MINUTE,
				60_000,
				now().getTime(),
			);
			if (!decision.allowed)
				return reply
					.code(429)
					.header("retry-after", String(decision.retryAfterSeconds))
					.send({ error: "too many requests; slow down" });
			return;
		}
		if (
			request.url === "/health" ||
			request.url === "/health/live" ||
			// Installing and updating happen before anyone can sign in. The
			// host is internal-only, the builds are public within Acme, and the
			// app itself requires Entra sign-in to do anything.
			isPublicDownloadPath(request.url) ||
			request.url.startsWith("/auth/") ||
			request.url.startsWith("/.well-known/") ||
			isArtifactGrantPath(request.url)
		)
			return;
		const context = await auth.authenticate(request, reply, {
			loginRedirect:
				request.method === "GET" && isArtifactViewerPath(request.url)
					? request.url
					: undefined,
		});
		if (!context) return;
		const routePattern = request.routeOptions.url;
		// Per-person request limits, so one account cannot hammer the service.
		const person = `${context.tenantId}:${context.userId}`;
		const clock = now().getTime();
		const general = limiter.take(
			`all:${person}`,
			limits.perMinute,
			60_000,
			clock,
		);
		if (!general.allowed)
			return reply
				.code(429)
				.header("retry-after", String(general.retryAfterSeconds))
				.send({ error: "too many requests; slow down" });
		if (
			(request.method === "POST" && routePattern === "/v1/artifacts") ||
			(request.method === "PUT" && routePattern === "/v1/artifacts/:id")
		) {
			const decision = limiter.take(
				`publish:${person}`,
				limits.artifactPublishPerMinute,
				60_000,
				clock,
			);
			if (!decision.allowed)
				return reply
					.code(429)
					.header("retry-after", String(decision.retryAfterSeconds))
					.send({ error: "too many artifact publishes; slow down" });
		}
		if (
			request.method === "POST" &&
			routePattern === "/v1/remote-tasks/bundles"
		) {
			// Checking an upload costs CPU (it is unpacked to be inspected).
			const decision = limiter.take(
				`task-bundle:${person}`,
				BUNDLE_UPLOADS_PER_HOUR,
				3_600_000,
				clock,
			);
			if (!decision.allowed)
				return reply
					.code(429)
					.header("retry-after", String(decision.retryAfterSeconds))
					.send({
						error: "too many uploads of files for tasks; try again later",
					});
		}
		if (
			request.method === "POST" &&
			(routePattern === "/v1/feedback" ||
				routePattern === "/v1/feedback/:id/replies")
		) {
			// A conversation takes more messages than new feedback does.
			const isReply = routePattern !== "/v1/feedback";
			const decision = limiter.take(
				`${isReply ? "feedback-reply" : "feedback"}:${person}`,
				isReply ? limits.feedbackPerHour * 3 : limits.feedbackPerHour,
				3_600_000,
				clock,
			);
			if (!decision.allowed)
				return reply
					.code(429)
					.header("retry-after", String(decision.retryAfterSeconds))
					.send({ error: "too much feedback at once; try again later" });
		}
		// A worker pod's token is confined to its own run's routes. Those routes
		// are operator-only for people, so the role gates below are skipped for
		// a token that passed this strict check, and for nothing else.
		const workerRoute =
			context.runId !== undefined &&
			workerScopeAllows(context.runId, request.method, request.url) &&
			(routePattern ?? "").startsWith("/v1/");
		if (context.runId !== undefined && !workerRoute)
			return reply
				.code(403)
				.send({ error: "token scope does not permit this endpoint" });
		// A cloud workspace's token works only while the start it was issued
		// for is running: stopping the workspace revokes it.
		if (
			context.workspace !== undefined &&
			!(await workspaces.tokenValid(context))
		)
			return reply.code(401).send({ error: "this workspace has stopped" });
		const workspaceRoute =
			context.workspace !== undefined &&
			workspaceScopeAllows(request.method, request.url) &&
			(routePattern ?? "").startsWith("/v1/");
		if (
			context.scopes &&
			!workerRoute &&
			!workspaceRoute &&
			!isArtifactApiRoute(routePattern) &&
			!clientScopeAllows(context.scopes, request.method, request.url)
		)
			return reply
				.code(403)
				.send({ error: "token scope does not permit this endpoint" });
		requestAuth.set(request, context);
		if (workerRoute || workspaceRoute) return;
		const isMutation = !["GET", "HEAD", "OPTIONS"].includes(request.method);
		if (
			isMutation &&
			!isUserMutationRoute(routePattern) &&
			!hasRole(context, "operator")
		) {
			return reply.code(403).send({ error: "insufficient role" });
		}
		if (isOperatorOnlyRoute(routePattern) && !hasRole(context, "operator"))
			return reply.code(403).send({ error: "operator role required" });
		// Decided on the route the router picked and on every spelling of the
		// path (raw, decoded), so `/v1/%61dmin/...` is as admin-only as
		// `/v1/admin/...`.
		if (isAdminOnly(routePattern, request.url) && !hasRole(context, "admin"))
			return (routePattern ?? decodedPathOf(request.url)).startsWith("/scim/")
				? sendScimError(reply, new ScimError(403, "admin role required"))
				: reply.code(403).send({ error: "admin role required" });
	});
	// Admin pages show people by name; remember who each id is, once per change.
	const knownNames = new Map<string, string>();
	const rememberUser = async (context: AuthContext) => {
		if (!context.name) return;
		const key = `${context.tenantId}:${context.userId}`;
		const admin = context.roles.includes("admin");
		const signature = `${context.name}\0${admin}`;
		if (knownNames.get(key) === signature) return;
		knownNames.set(key, signature);
		try {
			await operationalStore.putResource(
				context.tenantId,
				"user-directory",
				context.userId,
				{ userId: context.userId, name: context.name, admin },
				"service:user-directory",
			);
		} catch (error) {
			knownNames.delete(key);
			app.log.warn(
				{ error: error instanceof Error ? error.message : String(error) },
				"user directory update failed",
			);
		}
	};
	/** Adds `name` to every row that carries a `userId`. */
	const withNames = async <T extends { userId: string }>(
		tenantId: string,
		rows: T[],
	): Promise<Array<T & { name?: string; admin?: boolean }>> => {
		const people = await operationalStore.listResources<{
			userId?: string;
			name?: string;
			admin?: boolean;
		}>(tenantId, "user-directory");
		const known = new Map(
			people.flatMap((person) =>
				person.userId && person.name ? [[person.userId, person]] : [],
			),
		);
		return rows.map((row) => {
			const person = known.get(row.userId);
			return person
				? {
						...row,
						name: person.name,
						...(person.admin ? { admin: true } : {}),
					}
				: row;
		});
	};
	app.addHook("onResponse", async (request, reply) => {
		const context = requestAuth.get(request);
		if (!context) return;
		await rememberUser(context);
		app.log.info(
			{
				audit: true,
				tenantId: context.tenantId,
				actorId: context.userId,
				action: `${request.method} ${request.routeOptions.url}`,
				resource: redactUrl(pathOf(request.url)),
				statusCode: reply.statusCode,
				requestId: request.id,
			},
			"authorized request completed",
		);
		// Every read used to add a row under a tenant-wide lock; the durable trail
		// holds changes and refusals (reads stay in the structured log above).
		const isRead = ["GET", "HEAD", "OPTIONS"].includes(request.method);
		if (isRead && reply.statusCode < 400 && !auditReads) return;
		await operationalStore
			.recordAudit({
				tenantId: context.tenantId,
				actorId: context.userId,
				actorRole: context.roles.includes("admin")
					? "admin"
					: context.roles.includes("operator")
						? "operator"
						: "user",
				action: `${request.method} ${request.routeOptions.url}`,
				resourceType: "http-endpoint",
				resourceId: redactUrl(pathOf(request.url)),
				outcome: reply.statusCode < 400 ? "allowed" : "denied",
				correlationId: request.id,
				metadata: { statusCode: reply.statusCode },
			})
			.catch((error) =>
				app.log.error(
					{ error: error instanceof Error ? error.message : String(error) },
					"durable audit write failed",
				),
			);
	});

	registerArtifactRoutes(app, {
		repository: artifactStore,
		auth,
		operationalStore,
		authContext: (request) => requiredAuth(requestAuth, request),
		publicBaseUrl:
			options.publicBaseUrl ??
			process.env.HITCHQUILL_PUBLIC_BASE_URL ??
			originOf(process.env.HITCHQUILL_OIDC_REDIRECT_URI),
		now,
	});

	app.get("/health", async (_request, reply) => {
		const database = await operationalStore.health();
		return reply.code(database.ok ? 200 : 503).send({
			status: database.ok ? "ok" : "degraded",
			ready: database.ok,
			service: "hitchquill-control-plane",
			database,
			databaseConfigured: Boolean(usageStore),
			objectStorageConfigured: Boolean(process.env.S3_ENDPOINT),
			oidcConfigured: auth.configured(),
		});
	});
	app.get("/health/live", async () => ({
		status: "ok",
		service: "hitchquill-control-plane",
	}));

	app.get("/v1/events", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const query = z
			.object({
				cursor: z.coerce.number().int().nonnegative().default(0),
				limit: z.coerce.number().int().positive().max(1_000).default(100),
			})
			.parse(request.query);
		const page = await operationalStore.readOperationalEvents(
			context.tenantId,
			query.cursor,
			query.limit,
		);
		return reply.header("x-event-cursor", String(page.cursor)).send(page);
	});

	app.get("/v1/events/stream", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		// Every open stream re-reads the database on each tenant event, so one
		// person only gets a few.
		const streamKey = `${context.tenantId}:${context.userId}`;
		if (
			limits.eventStreamsPerUser > 0 &&
			(openStreams.get(streamKey) ?? 0) >= limits.eventStreamsPerUser
		)
			return reply
				.code(429)
				.header("retry-after", "10")
				.send({ error: "too many open event streams" });
		openStreams.set(streamKey, (openStreams.get(streamKey) ?? 0) + 1);
		let cursor = z.coerce
			.number()
			.int()
			.nonnegative()
			.catch(0)
			.parse(
				(request.query as { cursor?: string }).cursor ??
					request.headers["last-event-id"] ??
					0,
			);
		reply.hijack();
		reply.raw.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
		// Tell the client the stream is open now, not at the first event.
		reply.raw.flushHeaders();
		let closed = false;
		request.raw.once("close", () => {
			closed = true;
			const left = (openStreams.get(streamKey) ?? 1) - 1;
			if (left > 0) openStreams.set(streamKey, left);
			else openStreams.delete(streamKey);
		});
		while (!closed) {
			const page = await operationalStore.readOperationalEvents(
				context.tenantId,
				cursor,
				100,
			);
			for (const event of page.events) {
				cursor = event.cursor;
				reply.raw.write(
					`id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
				);
			}
			if (page.events.length === 0) {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(done, 15_000);
					const wake = (tenantId: string) => {
						if (tenantId === context.tenantId) done();
					};
					function done() {
						clearTimeout(timer);
						eventWaiters.delete(wake);
						resolve();
					}
					eventWaiters.add(wake);
				});
				if (!closed) reply.raw.write(": keepalive\n\n");
			}
		}
	});

	app.get("/v1/policies", async (request) =>
		operationalStore.listResources(
			requiredAuth(requestAuth, request).tenantId,
			"policy",
		),
	);

	app.put("/v1/policies/:teamId", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const teamId = z
			.object({ teamId: z.string() })
			.parse(request.params).teamId;
		const policy = Policy.parse({ ...(request.body as object), teamId });
		const expectedVersion = request.headers["if-match"]
			? Number(String(request.headers["if-match"]).replaceAll('"', ""))
			: undefined;
		if (
			expectedVersion !== undefined &&
			!(Number.isInteger(expectedVersion) && expectedVersion >= 0)
		)
			return reply.code(400).send({ error: "invalid If-Match version" });
		const stored = await operationalStore.putResource(
			context.tenantId,
			"policy",
			teamId,
			policy,
			context.userId,
			expectedVersion,
		);
		return reply.header("etag", `"${stored.version}"`).send(stored);
	});

	// Newest first, a page at a time: `limit` (default 200, at most 1000) and
	// `before` (an ISO time) to page back. The table grows without bound, so it
	// is never returned whole.
	app.get("/v1/audit", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const query = z
			.object({
				limit: z.coerce.number().int().positive().max(1_000).default(200),
				before: z.string().datetime({ offset: true }).optional(),
			})
			.parse(request.query);
		return operationalStore.listAudit(context.tenantId, query);
	});

	app.get("/v1/audit/export", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "operator"))
			return reply.code(403).send({ error: "operator role required" });
		const { format } = z
			.object({
				format: z.enum(["ndjson", "webhook", "cef"]).default("ndjson"),
			})
			.parse(request.query);
		const exported = exportAudit(
			(await operationalStore.listAudit(context.tenantId, {
				limit: AUDIT_EXPORT_MAX_ROWS,
			})) as AuditRecord[],
			format,
		);
		return reply
			.header(
				"content-disposition",
				`attachment; filename="hitchquill-audit.${format === "webhook" ? "json" : format === "cef" ? "cef" : "ndjson"}"`,
			)
			.type(exported.contentType)
			.send(exported.body);
	});

	app.get("/v1/workers", async (request) => ({
		workers: await operationalStore.listWorkers(
			requiredAuth(requestAuth, request).tenantId,
		),
		registration: {
			mode: "pull",
			isolation: "ephemeral-container",
			requiredLabels: ["os", "arch", "runtime"],
		},
	}));
	app.post("/v1/workers/register", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const input = Worker.omit({ lastSeenAt: true }).parse(request.body);
		if (context.runId !== undefined && input.id !== `worker-${context.runId}`)
			return reply
				.code(403)
				.send({ error: "a run's worker may only register itself" });
		const worker = await operationalStore.registerWorker(
			context.tenantId,
			input,
		);
		return reply.code(201).send(worker);
	});
	app.post("/v1/workers/:id/heartbeat", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const input = z
			.object({ leaseToken: z.string().uuid().optional() })
			.parse(request.body ?? {});
		return operationalStore.heartbeatWorker(
			context.tenantId,
			id,
			input.leaseToken,
		);
	});

	const createAgentRun = async (
		context: AuthContext,
		input: z.infer<typeof AgentRunCreate>,
	) => {
		if (context.edition === "business") {
			// Business runs are routed automatically; a requested model is ignored.
			input.modelId = undefined;
			input.providerId = undefined;
		}
		const policies = applicablePolicies(
			(
				await operationalStore.listResources<ManagedPolicyDocument>(
					context.tenantId,
					"policy",
				)
			).map(({ version, updatedAt: _updatedAt, ...document }) => ({
				...ManagedPolicy.parse(document),
				version,
			})),
			context.teams,
		);
		const decision = enforceManagedRunPolicy(policies, input);
		const id = randomUUID();
		const createdAt = now();
		const createdAtIso = createdAt.toISOString();
		const retainUntil =
			decision.retentionDays !== undefined && decision.retentionDays > 0
				? new Date(
						createdAt.getTime() + decision.retentionDays * 24 * 60 * 60 * 1_000,
					).toISOString()
				: undefined;
		const run = {
			id,
			tenantId: context.tenantId,
			idempotencyKey: input.idempotencyKey,
			...(input.repository ? { repository: input.repository } : {}),
			...(input.bundleId ? { bundleId: input.bundleId } : {}),
			baseRef: input.baseRef,
			owner: input.owner,
			execution: input.execution,
			networkPolicy: input.networkPolicy,
			providerId: input.providerId,
			modelId: input.modelId,
			...(input.effort ? { effort: input.effort } : {}),
			tools: input.tools,
			plugins: input.plugins,
			mcpServers: input.mcpServers,
			hooks: input.hooks,
			permissionMode: input.permissionMode,
			dataResidency: input.dataResidency,
			updateChannel: input.updateChannel,
			secretRefs: input.secretRefs,
			spendBudgetUsd: input.spendBudgetUsd,
			...(input.liveApprovals ? { liveApprovals: true } : {}),
			...(input.chatId ? { chatId: input.chatId } : {}),
			...(input.taskBranch ? { taskBranch: input.taskBranch } : {}),
			...(input.mergeTarget ? { mergeTarget: input.mergeTarget } : {}),
			...(input.startBranch ? { startBranch: input.startBranch } : {}),
			...(input.profile ? { profile: input.profile } : {}),
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
			...(input.traceId ? { traceId: input.traceId } : {}),
			objectiveHash: createHash("sha256").update(input.objective).digest("hex"),
			createdBy: context.userId,
			status: "queued",
			createdAt: createdAtIso,
			updatedAt: createdAtIso,
			...(retainUntil ? { retainUntil } : {}),
			checkpointLineage: [] as string[],
			artifacts: [] as string[],
			limitations: [
				"Execution requires a registered worker; this control plane does not emulate a worker.",
				"Desktop computer-use recording requires a credentialed worker adapter.",
			],
		};
		const policySnapshot = {
			capturedAt: createdAtIso,
			policies,
			decision,
		};
		const created = await operationalStore.createRun(
			context.tenantId,
			input,
			run,
			policySnapshot,
			context.userId,
		);
		return created;
	};

	app.post("/v1/agent-runs", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const input = AgentRunCreate.parse(request.body);
		const created = await createAgentRun(context, input);
		return reply.code(created.duplicate ? 200 : 202).send({
			run: created.run,
			duplicate: created.duplicate,
		});
	});

	app.get("/v1/agent-runs", async (request) => {
		const context = requiredAuth(requestAuth, request);
		return operationalStore.listRuns(context.tenantId);
	});

	app.get("/v1/agent-runs/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		try {
			return await operationalStore.getRun(context.tenantId, id);
		} catch {
			return reply.code(404).send({ error: "agent run not found" });
		}
	});

	// What the pod printed, for its owner to read later. Only the task's own pod
	// may write it (the worker token is scoped to one run), and the person it
	// belongs to is taken from the run, never from the request.
	app.post("/v1/agent-runs/:id/logs", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		if (context.runId !== undefined && context.runId !== id)
			return reply.code(403).send({ error: "not this task's pod" });
		const input = z
			.object({
				commandId: z.string().min(1).max(200),
				text: z.string().min(1),
				// What the agent did (the default), or what the pod itself printed.
				stream: z.enum(RUN_LOG_STREAMS as [string, ...string[]]).optional(),
			})
			.parse(request.body);
		if (Buffer.byteLength(input.text, "utf8") > RUN_LOG_MAX_CHUNK_BYTES)
			return reply.code(413).send({ error: "log chunk too large" });
		const run = await operationalStore
			.getRun(context.tenantId, id)
			.catch(() => undefined);
		if (!run) return reply.code(404).send({ error: "agent run not found" });
		const policy = readRemoteTaskPolicy(
			await loadRemoteTaskPolicy(context.tenantId),
		);
		// The admin switched keeping logs off: say so, so the pod stops sending.
		if (policy.logRetentionDays === 0)
			return reply.code(200).send({ stored: false });
		await runLogs.append({
			tenantId: context.tenantId,
			runId: id,
			owner: String(run.createdBy ?? ""),
			...(typeof run.chatId === "string" ? { chatId: run.chatId } : {}),
			stream: (input.stream ?? "activity") as "activity" | "pod",
			commandId: input.commandId,
			text: input.text,
			retentionDays: policy.logRetentionDays,
			now: now(),
		});
		return reply.code(202).send({ stored: true });
	});

	app.post("/v1/agent-runs/:id/events", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const input = AgentRunEvent.parse(request.body);
		assertOperationalMetadata(input.payload);
		if (context.runId !== undefined) {
			// An event's payload is merged into the run's stored state, so a pod
			// that could send any key could rewrite its own budget or owner.
			const extra = Object.keys(input.payload).filter(
				(key) => !WORKER_EVENT_KEYS.has(key),
			);
			if (extra.length > 0)
				return reply.code(403).send({
					error: `a worker may not set: ${extra.slice(0, 5).join(", ")}`,
				});
			if (
				input.payload.changed !== undefined &&
				typeof input.payload.changed !== "boolean"
			)
				return reply.code(400).send({ error: "changed must be true or false" });
			for (const key of [
				"subAgentsStarted",
				"subAgentsRunning",
				"subAgentsWaiting",
			] as const) {
				const value = input.payload[key];
				if (
					value !== undefined &&
					!(
						Number.isInteger(value) &&
						Number(value) >= 0 &&
						Number(value) <= 1_000
					)
				)
					return reply
						.code(400)
						.send({ error: `${key} must be a whole number from 0 to 1000` });
			}
			// What a pod asks approval for is shown to the person: short text.
			for (const [key, max] of [
				["approvalSummary", 300],
				["approvalAlways", 120],
			] as const) {
				const value = input.payload[key];
				if (
					value !== undefined &&
					!(typeof value === "string" && value.length <= max)
				)
					return reply.code(400).send({
						error: `${key} must be text of at most ${max} characters`,
					});
			}
			// What a pod reports about its merge request is shown to the person,
			// who may click it: a link must be https, and a reason is short text.
			const link = input.payload.mergeRequestUrl;
			if (
				link !== undefined &&
				!(typeof link === "string" && /^https:\/\/[^\s]{1,500}$/.test(link))
			)
				return reply
					.code(400)
					.send({ error: "mergeRequestUrl must be an https link" });
			if (
				input.payload.mergeRequestError !== undefined &&
				(typeof input.payload.mergeRequestError !== "string" ||
					input.payload.mergeRequestError.length > 500)
			)
				return reply
					.code(400)
					.send({ error: "mergeRequestError must be short text" });
			const artifacts = input.payload.artifactUrls;
			if (
				artifacts !== undefined &&
				!(
					Array.isArray(artifacts) &&
					artifacts.length <= 20 &&
					artifacts.every(
						(url) =>
							typeof url === "string" && /^https:\/\/[^\s]{1,500}$/.test(url),
					)
				)
			)
				return reply.code(400).send({
					error: "artifactUrls must be at most 20 https links",
				});
		}
		const appended = await operationalStore.appendRunEvent(
			context.tenantId,
			id,
			input.commandId,
			input.type,
			{ ...input.payload, updatedAt: now().toISOString() },
			context.userId,
		);
		return reply.code(appended.duplicate ? 200 : 202).send({
			duplicate: appended.duplicate,
			events: appended.events,
		});
	});

	app.post("/v1/agent-runs/:id/claim", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const input = AgentRunClaim.parse(request.body);
		if (
			context.runId !== undefined &&
			input.workerId !== `worker-${context.runId}`
		)
			return reply
				.code(403)
				.send({ error: "a run's worker may only claim as itself" });
		const claimed = await operationalStore.claimRun(
			context.tenantId,
			id,
			input.commandId,
			input.workerId,
			input.leaseSeconds,
			context.userId,
		);
		return reply.code(claimed.duplicate ? 200 : 202).send({
			duplicate: claimed.duplicate,
			run: claimed.run,
		});
	});

	app.post("/v1/agent-runs/:id/recover", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const input = z
			.object({ commandId: z.string().min(1) })
			.parse(request.body);
		const recovered = await operationalStore.recoverRun(
			context.tenantId,
			id,
			input.commandId,
			context.userId,
		);
		return reply.code(recovered.duplicate ? 200 : 202).send({
			duplicate: recovered.duplicate,
			run: recovered.run,
		});
	});

	app.get("/v1/agent-runs/:id/events", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		const query = z
			.object({
				cursor: z.coerce.number().int().nonnegative().default(0),
				limit: z.coerce.number().int().positive().max(1_000).default(100),
			})
			.parse(request.query);
		return operationalStore.readRunEvents(
			context.tenantId,
			id,
			query.cursor,
			query.limit,
		);
	});

	app.post("/v1/agent-runs/:id/handoffs", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const input = Handoff.parse(request.body);
		const appended = await operationalStore.appendRunEvent(
			context.tenantId,
			id,
			input.commandId,
			"handoff",
			{ ...input, createdAt: now().toISOString() },
			context.userId,
		);
		return reply.code(appended.duplicate ? 200 : 201).send({
			handoff: appended.events[0]?.payload,
			duplicate: appended.duplicate,
		});
	});

	// Where task pods go: another cluster when one is configured (production
	// launches on another cluster), else this one. One connection
	// serves both the launcher and the terminal, so they cannot disagree.
	const fromEnvironment = options.remoteRunLauncher
		? undefined
		: remoteTasksFromEnvironment(auth, (message) => app.log.error(message));
	const remoteLauncher = options.remoteRunLauncher ?? fromEnvironment?.launcher;
	/** The deployment's own model credential, for tasks that bring none. */
	const modelUpstream = options.modelUpstream ?? modelUpstreamFromEnvironment();
	const terminalExec =
		options.terminalExec ??
		(fromEnvironment ? kubeExecOpener(fromEnvironment.connection) : undefined);
	/** Whether a task still takes a place against its owner's limit. A run
	 * that was interrupted is over (nothing resumes it), and one that says it is
	 * running but has not reported anything for two hours has lost its pod. The
	 * second is a guess: only events refresh `updatedAt`, so a pod that is alive
	 * but silent for that long stops counting, and a dead one stops after it. */
	const isLiveRemoteTask = (run: {
		status: string;
		[key: string]: unknown;
	}) => {
		const age = (value: unknown) => {
			const at = Date.parse(String(value ?? ""));
			return Number.isFinite(at)
				? now().getTime() - at
				: Number.POSITIVE_INFINITY;
		};
		if (run.status === "queued") return age(run.createdAt) < 15 * 60_000;
		if (run.status === "running" || run.status === "waiting-approval")
			return age(run.updatedAt ?? run.createdAt) < 2 * 60 * 60_000;
		return false;
	};
	const maxRemoteTasksPerUser =
		Number(process.env.HITCHQUILL_REMOTE_TASKS_MAX_PER_USER) || 5;
	const identityOf = (run: {
		id: string;
		tenantId: string;
		createdBy?: unknown;
		chatId?: unknown;
	}) => ({
		runId: run.id,
		tenantId: run.tenantId,
		userId: String(run.createdBy ?? ""),
		...(typeof run.chatId === "string" ? { chatId: run.chatId } : {}),
	});
	const ownRun = async (context: AuthContext, id: string) => {
		const run = await operationalStore
			.getRun(context.tenantId, id)
			.catch(() => undefined);
		return run && run.createdBy === context.userId ? run : undefined;
	};
	// A task is started by its owner, not by an operator, and is only ever
	// visible to its owner: these routes answer "mine", never "everyone's".
	/** What starting a remote task came to. The route and the scheduler both
	 * start tasks through this, so a scheduled task is checked and launched in
	 * exactly the same way as one the person starts by hand. */
	type RemoteLaunch =
		| {
				ok: true;
				duplicate: boolean;
				run: Awaited<ReturnType<typeof createAgentRun>>["run"];
				jobName?: string;
				warnings?: string[];
		  }
		| {
				ok: false;
				status: number;
				/** Why, for a caller that has to decide what to do about it. */
				code:
					| "disabled"
					| "forbidden"
					| "profile"
					| "env"
					| "limit"
					| "repository"
					| "bundle"
					| "git-credential"
					| "model-credential"
					| "connection"
					| "secrets"
					| "scheduled-task"
					| "launch-failed";
				error: string;
				runId?: string;
		  };
	/** The sign-ins and secrets a task starts with, checked before anything is
	 * created: they must be the person's own and usable now, so a task whose
	 * sign-in lapsed fails here with a plain message instead of starting and
	 * hanging on a login nobody can answer. */
	const resolveTaskCredentials = async (
		context: AuthContext,
		request: z.infer<typeof RemoteTaskCreate>,
	): Promise<
		| {
				ok: true;
				links: TaskConnectionLink[];
				oneOffSecrets: Record<string, string>;
		  }
		| {
				ok: false;
				status: number;
				code: "connection" | "secrets" | "scheduled-task";
				error: string;
		  }
	> => {
		const { scheduledTaskId } = request;
		if (scheduledTaskId) {
			const task = await scheduledTasks
				?.get(context.tenantId, context.userId, scheduledTaskId)
				.catch(() => undefined);
			if (!task)
				return {
					ok: false,
					status: 404,
					code: "scheduled-task",
					error: "scheduled task not found",
				};
		}
		const oneOffSecrets = request.secrets ?? {};
		if (Object.keys(oneOffSecrets).length > 0) {
			if (!taskSecrets)
				return {
					ok: false,
					status: 503,
					code: "secrets",
					error:
						"secrets for cloud tasks are not set up on this server (no HITCHQUILL_SECRET_KEYS)",
				};
			const problem = checkSecretSet(oneOffSecrets);
			if (problem)
				return { ok: false, status: 400, code: "secrets", error: problem };
		}
		let links: TaskConnectionLink[] = [];
		if (request.connections && request.connections.length > 0) {
			if (!request.connectionsConsent)
				return {
					ok: false,
					status: 400,
					code: "connection",
					error:
						"the person must agree before a task uses their sign-in (connectionsConsent)",
				};
			links = request.connections.map((item, index) => ({
				connectionId: item.id,
				isDefault:
					item.default === true ||
					(index === 0 && !request.connections?.some((c) => c.default)),
				...(item.post === true ? { mayPost: true } : {}),
			}));
		} else if (scheduledTaskId) {
			links = await connectionRows.links(
				context.tenantId,
				"scheduled_task",
				scheduledTaskId,
			);
		}
		if (links.length > 0) {
			if (!cloudConnections)
				return {
					ok: false,
					status: 503,
					code: "connection",
					error:
						"sign-ins for cloud tasks are not set up on this server (no HITCHQUILL_SECRET_KEYS)",
				};
			for (const link of links) {
				const row = await cloudConnections.owned(
					context.tenantId,
					context.userId,
					link.connectionId,
				);
				if (!row)
					return {
						ok: false,
						status: 404,
						code: "connection",
						error: "a sign-in this task uses was removed; choose again",
					};
				// Only Slack has anything to post; the approval means nothing elsewhere.
				if (link.mayPost && row.kind !== "slack") delete link.mayPost;
				const token = await cloudConnections.accessToken(
					context.tenantId,
					link.connectionId,
					{ actor: context.userId, purpose: "run-start" },
				);
				if (!token.ok)
					return {
						ok: false,
						status: token.needsSignIn ? 409 : 502,
						code: "connection",
						error: token.needsSignIn
							? `The sign-in "${row.name}" needs to be done again in HitchQuill (Library, Sign-ins for cloud tasks): ${token.reason}`
							: `The sign-in "${row.name}" could not be renewed just now: ${token.reason}`,
					};
			}
		}
		return { ok: true, links, oneOffSecrets };
	};
	/**
	 * The stored Databricks sign-in a task's model calls can use, when it
	 * brought none of its own: one the task was given (its default first),
	 * else the person's own, the one they used most recently. Only one that
	 * can be renewed right now.
	 */
	const modelSignInFor = async (
		context: AuthContext,
		links: TaskConnectionLink[],
	): Promise<string | undefined> => {
		if (!cloudConnections) return undefined;
		const linked: string[] = [];
		for (const link of [...links].sort(
			(a, b) => Number(b.isDefault) - Number(a.isDefault),
		)) {
			const row = await cloudConnections.owned(
				context.tenantId,
				context.userId,
				link.connectionId,
			);
			if (row?.kind === "databricks") linked.push(row.id);
		}
		const own = (await cloudConnections.list(context.tenantId, context.userId))
			.filter((row) => row.kind === "databricks" && row.status === "active")
			.sort((a, b) =>
				String(b.lastUsedAt ?? b.createdAt).localeCompare(
					String(a.lastUsedAt ?? a.createdAt),
				),
			)
			.map((row) => row.id);
		for (const id of [...linked, ...own.filter((id) => !linked.includes(id))]) {
			const token = await cloudConnections.accessToken(context.tenantId, id, {
				actor: context.userId,
				purpose: "run-start",
			});
			if (token.ok) return id;
		}
		return undefined;
	};
	const launchRemoteTaskFor = async (
		context: AuthContext,
		request: z.infer<typeof RemoteTaskCreate>,
		/** `denyCommands` starts the pod with every command refused, whatever the
		 * admin's policy says (a read-only scheduled task). */
		restrictions: { denyCommands?: boolean } = {},
	): Promise<RemoteLaunch> => {
		if (!remoteLauncher)
			return {
				ok: false,
				status: 503,
				code: "disabled",
				error: "remote tasks are not enabled",
			};
		if (context.edition !== "developer")
			return {
				ok: false,
				status: 403,
				code: "forbidden",
				error: "remote tasks are available to developers",
			};
		const {
			gitCredential: requestGitCredential,
			forwardedEnv,
			author,
			modelCredential,
			mcpServers,
			memory,
			scheduledTaskId,
			connections: _connections,
			connectionsConsent: _connectionsConsent,
			secrets: _secrets,
			...input
		} = request;
		// A scheduled run has no app behind it to bring the person's own GitLab
		// sign-in, so it clones with the task's stored GITLAB_TOKEN, which only
		// its owner can have set.
		const taskGitToken =
			!requestGitCredential && scheduledTaskId && taskSecrets
				? await taskSecrets.valueOf(
						context.tenantId,
						context.userId,
						scheduledTaskId,
						"GITLAB_TOKEN",
					)
				: undefined;
		const gitCredential: typeof requestGitCredential =
			requestGitCredential ??
			(taskGitToken ? { token: taskGitToken } : undefined);
		if (!remoteLauncher.hasProfile(input.profile))
			return {
				ok: false,
				status: 400,
				code: "profile",
				error: `unknown task profile "${input.profile}"; available: ${remoteLauncher
					.profiles()
					.map((profile) => profile.name)
					.join(", ")}`,
			};
		const notAllowed = Object.keys(forwardedEnv ?? {}).filter(
			(name) => !remoteLauncher.forwardedEnvNames().includes(name),
		);
		if (notAllowed.length > 0)
			return {
				ok: false,
				status: 400,
				code: "env",
				error: `these variables cannot be sent with a task: ${notAllowed.join(", ")}`,
			};
		const running = (await operationalStore.listRuns(context.tenantId)).filter(
			(run) => run.createdBy === context.userId && isLiveRemoteTask(run),
		).length;
		if (running >= maxRemoteTasksPerUser)
			return {
				ok: false,
				status: 429,
				code: "limit",
				error: `you already have ${running} remote tasks running (the limit is ${maxRemoteTasksPerUser}); cancel or wait for one to finish`,
			};
		if (input.bundleId) {
			// A task with no repository brings files the person uploaded. They
			// must be theirs, and still there.
			const bundle = await taskBundles.meta(context.tenantId, input.bundleId);
			if (
				!bundle ||
				bundle.kind !== "input" ||
				bundle.owner !== context.userId ||
				(bundle.expiresAt && Date.parse(bundle.expiresAt) <= now().getTime())
			)
				return {
					ok: false,
					status: 400,
					code: "bundle",
					error:
						"the files for this task are gone (they are kept for a limited time); choose them again",
				};
		}
		if (
			input.repository &&
			!remoteLauncher.allowsRepository(input.repository, Boolean(gitCredential))
		)
			return {
				ok: false,
				status: 400,
				code: "repository",
				error: "this repository host is not allowed for remote tasks",
			};
		if (
			input.repository &&
			!gitCredential &&
			!remoteLauncher.hasSharedGitCredential()
		)
			return {
				ok: false,
				status: 400,
				code: "git-credential",
				error:
					"a GitLab credential is required (the one `glab` holds for this host)",
			};
		const credentials = await resolveTaskCredentials(context, request);
		if (!credentials.ok) return credentials;
		// Model calls use the task's own Databricks sign-in, or the model proxy
		// where a deployment has one, or else the person's stored Databricks
		// sign-in (Library, Sign-ins), linked to the run for the model. With none
		// of these, the task could not think.
		if (!modelCredential && !modelUpstream) {
			const model = await modelSignInFor(context, credentials.links);
			if (!model)
				return {
					ok: false,
					status: 400,
					code: "model-credential",
					error:
						"a Databricks sign-in for the task is required: add one in HitchQuill (Library, Sign-ins), or start it from a newer HitchQuill app, which makes one",
				};
			credentials.links = withModelLink(credentials.links, model);
		}
		// What the admin decided about commands, as it is now: this task starts
		// with it, whatever it becomes later.
		const policy = readRemoteTaskPolicy(
			await operationalStore
				.getResource<Record<string, unknown>>(
					context.tenantId,
					"remote-task-policy",
					"default",
				)
				.catch(() => undefined),
		);
		const commandPolicy = restrictions.denyCommands
			? { ...policy, commands: "deny" as const, programs: [] }
			: policy.commands !== "default" || policy.programs.length > 0
				? policy
				: undefined;
		const created = await createAgentRun(
			context,
			AgentRunCreate.parse({
				...input,
				owner: context.userId,
				execution: "isolated-container",
			}),
		);
		if (created.duplicate)
			return { ok: true, duplicate: true, run: created.run };
		const runId = String(created.run.id);
		let podEnv: Record<string, string> = { ...(forwardedEnv ?? {}) };
		try {
			// The pod may ask for tokens for exactly these sign-ins, while it runs.
			if (credentials.links.length > 0)
				await connectionRows.setLinks(
					context.tenantId,
					"run",
					runId,
					credentials.links,
					now(),
				);
			// A scheduled task's stored secrets, then this run's own; both only as
			// environment variables for the task's commands.
			if (scheduledTaskId && taskSecrets)
				podEnv = {
					...podEnv,
					...(await taskSecrets.valuesForRun(
						context.tenantId,
						context.userId,
						scheduledTaskId,
						runId,
					)),
				};
			podEnv = { ...podEnv, ...credentials.oneOffSecrets };
			await remoteLauncher.launch({
				runId,
				tenantId: context.tenantId,
				userId: context.userId,
				...(input.chatId ? { chatId: input.chatId } : {}),
				profile: input.profile,
				...(commandPolicy ? { commandPolicy } : {}),
				...(author ? { gitAuthor: author } : {}),
				...(Object.keys(podEnv).length > 0 ? { forwardedEnv: podEnv } : {}),
				...(input.repository ? { repository: input.repository } : {}),
				objective: input.objective,
				...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
				...(memory?.trim() ? { memory: memory.trim() } : {}),
				...(modelCredential
					? {
							modelCredential: {
								workspaceUrl: modelCredential.workspaceUrl.replace(/\/+$/, ""),
								refreshToken: modelCredential.refreshToken,
								clientId: modelCredential.clientId,
							},
						}
					: {}),
				...(gitCredential
					? {
							gitCredential: {
								token: gitCredential.token,
								...(gitCredential.refreshToken && gitCredential.clientId
									? {
											oauth: {
												refreshToken: gitCredential.refreshToken,
												clientId: gitCredential.clientId,
												...(gitCredential.expiresAt
													? { expiresAt: gitCredential.expiresAt }
													: {}),
												...(gitCredential.redirectUri
													? { redirectUri: gitCredential.redirectUri }
													: {}),
											},
										}
									: {}),
							},
						}
					: {}),
			});
		} catch (error) {
			app.log.error({ err: error, runId }, "remote task launch failed");
			await operationalStore
				.appendRunEvent(
					context.tenantId,
					runId,
					`launch-failed:${runId}`,
					"failed",
					{
						error: "the task could not be started",
						updatedAt: now().toISOString(),
					},
					context.userId,
				)
				.catch(() => undefined);
			return {
				ok: false,
				status: 502,
				code: "launch-failed",
				error: "the task could not be started",
				runId,
			};
		}
		return {
			ok: true,
			duplicate: false,
			run: created.run,
			jobName: remoteLauncher.jobName(identityOf(created.run)),
			...(gitCredential?.refreshToken
				? {
						warnings: [
							"The cloud task renews your GitLab token, and GitLab invalidates the old refresh token when it does. Run `glab auth login` on your computer afterwards.",
						],
					}
				: {}),
		};
	};
	app.post("/v1/remote-tasks", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!remoteLauncher)
			return reply.code(503).send({ error: "remote tasks are not enabled" });
		if (context.edition !== "developer")
			return reply
				.code(403)
				.send({ error: "remote tasks are available to developers" });
		const launched = await launchRemoteTaskFor(
			context,
			RemoteTaskCreate.parse(request.body),
		);
		if (!launched.ok)
			return reply.code(launched.status).send({
				error: launched.error,
				...(launched.runId ? { runId: launched.runId } : {}),
			});
		if (launched.duplicate) return reply.code(200).send({ run: launched.run });
		return reply.code(202).send({
			run: launched.run,
			jobName: launched.jobName,
			...(launched.warnings ? { warnings: launched.warnings } : {}),
		});
	});
	/** A task whose pod died before it could say so stays "queued" forever:
	 * nothing is left to report. Ask Kubernetes, and end the task with the
	 * reason. Only for a task that has had time to start. */
	const settleStartupFailure = async <
		T extends {
			id: string;
			tenantId: string;
			status: string;
			[key: string]: unknown;
		},
	>(
		context: AuthContext,
		run: T,
	): Promise<T> => {
		if (!remoteLauncher || run.status !== "queued") return run;
		const age = now().getTime() - Date.parse(String(run.createdAt ?? ""));
		if (!(age > 20_000)) return run;
		const error = await remoteLauncher
			.startupFailure(identityOf(run))
			.catch(() => undefined);
		if (!error) return run;
		await operationalStore
			.appendRunEvent(
				context.tenantId,
				run.id,
				`startup-failed:${run.id}`,
				"failed",
				{ error, updatedAt: now().toISOString() },
				String(run.createdBy ?? context.userId),
			)
			.catch(() => undefined);
		return { ...run, status: "failed", error };
	};
	// ---- Cloud tasks with no repository -------------------------------------
	// The files a task brings go up as one bundle (a gzip tar, format and checks
	// in @hitchquill/core/task-bundle), the pod fetches them with its own token, and
	// what it wrote comes back the same way. The server checks every archive
	// itself and never trusts the app's: no links, no paths that climb out, and
	// bounded sizes, counts and expansion.
	app.addContentTypeParser(
		["application/gzip", "application/octet-stream"],
		{ parseAs: "buffer", bodyLimit: BUNDLE_MAX_COMPRESSED_BYTES + 4096 },
		(_request, body, done) => done(null, body),
	);
	const BUNDLE_ROUTE = { bodyLimit: BUNDLE_MAX_COMPRESSED_BYTES + 4096 };
	const bundleView = (record: Awaited<ReturnType<TaskBundles["meta"]>>) =>
		record && {
			id: record.id,
			kind: record.kind,
			sizeBytes: record.sizeBytes,
			uncompressedBytes: record.uncompressedBytes,
			fileCount: record.fileCount,
			sha256: record.sha256,
			files: record.manifest.slice(0, 200),
			createdAt: record.createdAt,
			...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
		};
	const bundleRetentionMs = () => bundleRetentionDays * 24 * 60 * 60_000;
	const checkedBundle = (
		body: unknown,
	):
		| { ok: true; data: Buffer; inspected: ReturnType<typeof inspectBundle> }
		| { ok: false; status: number; error: string } => {
		if (!Buffer.isBuffer(body))
			return {
				ok: false,
				status: 415,
				error:
					"send the files as one gzip file (Content-Type: application/gzip)",
			};
		try {
			return { ok: true, data: body, inspected: inspectBundle(body) };
		} catch (error) {
			if (error instanceof BundleError)
				return {
					ok: false,
					status: /a task can bring up to/.test(error.message) ? 413 : 400,
					error: error.message,
				};
			throw error;
		}
	};
	app.post("/v1/remote-tasks/bundles", BUNDLE_ROUTE, async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!remoteLauncher)
			return reply.code(503).send({ error: "remote tasks are not enabled" });
		if (context.edition !== "developer")
			return reply
				.code(403)
				.send({ error: "remote tasks are available to developers" });
		const checked = checkedBundle(request.body);
		if (!checked.ok)
			return reply.code(checked.status).send({ error: checked.error });
		const stored = await taskBundles.ownerBytes(
			context.tenantId,
			context.userId,
		);
		if (stored + checked.data.length > bundleOwnerMaxBytes)
			return reply.code(413).send({
				error: `you already have ${Math.round(stored / 1024 / 1024)} MB of files kept for tasks (the limit is ${Math.round(bundleOwnerMaxBytes / 1024 / 1024)} MB); older ones are removed after ${bundleRetentionDays} days, or delete a scheduled task you no longer use`,
			});
		const record = await taskBundles.put({
			tenantId: context.tenantId,
			owner: context.userId,
			kind: "input",
			data: checked.data,
			entries: checked.inspected.entries,
			uncompressedBytes: checked.inspected.uncompressedBytes,
			sha256: checked.inspected.sha256,
			expiresAt: new Date(now().getTime() + bundleRetentionMs()),
			now: now(),
		});
		// What went up, never the content or the names.
		request.log.info(
			{
				bundleId: record.id,
				files: record.fileCount,
				bytes: record.sizeBytes,
			},
			"task bundle stored",
		);
		return reply.code(201).send({ bundle: bundleView(record) });
	});
	app.delete("/v1/remote-tasks/bundles/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
		const record = await taskBundles.meta(context.tenantId, id);
		if (!record || record.owner !== context.userId)
			return reply.code(404).send({ error: "files not found" });
		// A scheduled task keeps its files for every run; deleting them would
		// break the task, so the person edits or deletes the task instead.
		if (record.scheduledTaskId)
			return reply.code(409).send({
				error:
					"these files belong to a scheduled task; edit or delete the task instead",
			});
		await taskBundles.remove(context.tenantId, context.userId, id);
		return reply.code(204).send();
	});
	// The pod fetches the files its run starts from. Only that run's own token.
	app.get("/v1/agent-runs/:id/bundle", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		if (context.runId !== id)
			return reply.code(403).send({ error: "not this task's pod" });
		const run = await operationalStore
			.getRun(context.tenantId, id)
			.catch(() => undefined);
		const bundleId = typeof run?.bundleId === "string" ? run.bundleId : "";
		const found = bundleId
			? await taskBundles.read(context.tenantId, bundleId)
			: undefined;
		// The files must be the run owner's: a bundle id in a run is only ever
		// set by the launcher after the same check, and this is the second.
		if (
			!run ||
			!found ||
			found.record.kind !== "input" ||
			found.record.owner !== String(run.createdBy ?? "")
		)
			return reply.code(404).send({ error: "this task has no files" });
		return reply
			.header("content-type", "application/gzip")
			.header("x-bundle-sha256", found.record.sha256)
			.send(found.data);
	});
	// The pod saves what the task wrote (as it goes, and at the end). One set
	// per run: each save replaces the one before.
	app.post(
		"/v1/agent-runs/:id/outputs",
		BUNDLE_ROUTE,
		async (request, reply) => {
			const context = requiredAuth(requestAuth, request);
			const { id } = z.object({ id: z.string() }).parse(request.params);
			if (context.runId !== id)
				return reply.code(403).send({ error: "not this task's pod" });
			const run = await operationalStore
				.getRun(context.tenantId, id)
				.catch(() => undefined);
			if (!run) return reply.code(404).send({ error: "agent run not found" });
			const checked = checkedBundle(request.body);
			if (!checked.ok)
				return reply.code(checked.status).send({ error: checked.error });
			const record = await taskBundles.put({
				tenantId: context.tenantId,
				owner: String(run.createdBy ?? ""),
				kind: "outputs",
				runId: id,
				data: checked.data,
				entries: checked.inspected.entries,
				uncompressedBytes: checked.inspected.uncompressedBytes,
				sha256: checked.inspected.sha256,
				expiresAt: new Date(now().getTime() + bundleRetentionMs()),
				now: now(),
			});
			return reply
				.code(201)
				.send({ files: record.fileCount, bytes: record.sizeBytes });
		},
	);
	// What a task wrote, for its owner: the list, and the files themselves.
	app.get("/v1/remote-tasks/:id/outputs/files", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		if (!(await ownRun(context, id)))
			return reply.code(404).send({ error: "task not found" });
		const found = await taskBundles.readOutputs(context.tenantId, id);
		if (!found) return { outputs: null };
		return { outputs: bundleView(found.record) };
	});
	app.get("/v1/remote-tasks/:id/outputs", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		if (!(await ownRun(context, id)))
			return reply.code(404).send({ error: "task not found" });
		const found = await taskBundles.readOutputs(context.tenantId, id);
		if (!found || found.record.owner !== context.userId)
			return reply.code(404).send({ error: "this task has saved no files" });
		return reply
			.header("content-type", "application/gzip")
			.header("x-bundle-sha256", found.record.sha256)
			.send(found.data);
	});
	app.get("/v1/remote-tasks", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const { chatId } = z
			.object({ chatId: z.string().min(1).max(200).optional() })
			.parse(request.query);
		const own = (await operationalStore.listRuns(context.tenantId)).filter(
			(run) =>
				run.createdBy === context.userId &&
				(chatId === undefined || run.chatId === chatId),
		);
		const settled = await Promise.all(
			own.map((run) =>
				run.status === "queued" ? settleStartupFailure(context, run) : run,
			),
		);
		return {
			tasks: settled.map((run) => ({
				...run,
				...(remoteLauncher
					? { jobName: remoteLauncher.jobName(identityOf(run)) }
					: {}),
			})),
		};
	});
	app.get("/v1/remote-tasks/profiles", async (request, reply) => {
		requiredAuth(requestAuth, request);
		if (!remoteLauncher)
			return reply.code(503).send({ error: "remote tasks are not enabled" });
		return {
			profiles: remoteLauncher.profiles(),
			forwardedEnv: remoteLauncher.forwardedEnvNames(),
		};
	});
	app.get("/v1/remote-tasks/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		const found = await ownRun(context, id);
		if (!found) return reply.code(404).send({ error: "task not found" });
		const run = await settleStartupFailure(context, found);
		const identity = identityOf(run);
		const job = await remoteLauncher?.describe(identity).catch(() => undefined);
		return {
			run,
			...(remoteLauncher ? { jobName: remoteLauncher.jobName(identity) } : {}),
			...(job ? { job } : {}),
		};
	});
	app.get("/v1/remote-tasks/:id/events", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		if (!(await ownRun(context, id)))
			return reply.code(404).send({ error: "task not found" });
		const query = z
			.object({
				cursor: z.coerce.number().int().nonnegative().default(0),
				limit: z.coerce.number().int().positive().max(1_000).default(100),
			})
			.parse(request.query);
		return operationalStore.readRunEvents(
			context.tenantId,
			id,
			query.cursor,
			query.limit,
		);
	});
	// What the task's pod printed, kept after the pod is gone. Only the task's
	// owner reads it: the lookup is by owner here, and the store checks the
	// owner again. `chatId` narrows to one chat's tasks (the agent in a chat is
	// only shown its own chat's).
	app.get("/v1/remote-tasks/:id/logs", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		const query = z
			.object({
				after: z.coerce.number().int().nonnegative().default(0),
				limit: z.coerce.number().int().positive().max(200).default(100),
				tail: z
					.enum(["true", "false"])
					.default("false")
					.transform((value) => value === "true"),
				q: z.string().trim().min(1).max(200).optional(),
				chatId: z.string().min(1).max(200).optional(),
				stream: z
					.enum(RUN_LOG_STREAMS as [string, ...string[]])
					.default("activity"),
			})
			.parse(request.query);
		const stream = query.stream as "activity" | "pod";
		const run = await ownRun(context, id);
		if (!run || (query.chatId !== undefined && run.chatId !== query.chatId))
			return reply.code(404).send({ error: "task not found" });
		if (query.q !== undefined)
			return runLogs.search(
				context.tenantId,
				id,
				context.userId,
				query.q,
				query.limit,
				stream,
			);
		return runLogs.read(context.tenantId, id, context.userId, {
			after: query.after,
			limit: query.limit,
			tail: query.tail,
			stream,
		});
	});
	// A terminal on the task's pod, for its owner. This hands out a ticket
	// good for one minute; the app opens the WebSocket at TERMINAL_PATH with
	// it, because a WebSocket from the app cannot carry a bearer token.
	app.post("/v1/remote-tasks/:id/terminal", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		if (!remoteLauncher || !terminalExec)
			return reply.code(503).send({ error: "remote tasks are not enabled" });
		if (context.edition !== "developer")
			return reply
				.code(403)
				.send({ error: "remote tasks are available to developers" });
		const owned = await ownRun(context, id);
		if (!owned) return reply.code(404).send({ error: "task not found" });
		const ticket: TerminalTicket = {
			tenantId: context.tenantId,
			userId: context.userId,
			runId: id,
			expiresAt: now().getTime() + TICKET_SECONDS * 1_000,
		};
		return {
			path: TERMINAL_PATH,
			ticket: auth.sealValue(ticket, TICKET_PURPOSE),
			expiresAt: new Date(ticket.expiresAt).toISOString(),
		};
	});
	const terminals =
		remoteLauncher && terminalExec
			? new TerminalServer({
					openTicket: (ticket) =>
						auth.openValue<TerminalTicket>(ticket, TICKET_PURPOSE),
					now: () => now().getTime(),
					openExec: terminalExec,
					target: async (ticket) => {
						const run = await operationalStore
							.getRun(ticket.tenantId, ticket.runId)
							.catch(() => undefined);
						if (!run || run.createdBy !== ticket.userId)
							return { error: "Task not found." };
						const target = await remoteLauncher.terminalTarget(identityOf(run));
						if (target) return { target };
						return {
							error:
								run.status === "queued"
									? "The task's pod has not started yet. Try again in a moment."
									: "The task's pod has stopped, so there is nothing to open a terminal on.",
						};
					},
					audit: (ticket, event) =>
						app.log.info(
							{
								audit: true,
								tenantId: ticket.tenantId,
								actorId: ticket.userId,
								action: `remote task terminal ${event}`,
								resource: `/v1/remote-tasks/${ticket.runId}`,
							},
							`remote task terminal ${event}`,
						),
				})
			: undefined;
	// ---- HitchQuill in the browser (docs/web-app.md) -------------------
	// A person's own computer, driven from a browser tab: the app on the
	// computer dials DEVICE_PATH, the tab BROWSER_PATH, and the relay passes
	// requests and events between them. Off with HITCHQUILL_RELAY_DISABLED.
	const computerRegistry: ComputerRegistry | undefined =
		options.computerRegistry ??
		(usageStore
			? new PostgresComputerRegistry(usageStore.pool)
			: process.env.NODE_ENV === "test" || !process.env.DATABASE_URL
				? new InMemoryComputerRegistry()
				: undefined);
	const relay =
		computerRegistry && process.env.HITCHQUILL_RELAY_DISABLED !== "true"
			? new RelayServer({
					seal: (value, purpose) => auth.sealValue(value, purpose),
					open: (value, purpose) => auth.openValue(value, purpose),
					registry: computerRegistry,
					// One use per ticket across replicas; without a database
					// there is one replica and the relay checks them itself.
					...(usageStore
						? {
								tickets: new PostgresTicketLedger(usageStore.pool, () =>
									now().getTime(),
								),
							}
						: {}),
					...((options.relayReplicaUrl ?? relayReplicaUrl(process.env))
						? {
								replicaUrl:
									options.relayReplicaUrl ?? relayReplicaUrl(process.env),
							}
						: {}),
					now: () => now().getTime(),
					log: (message, detail) => app.log.warn(detail ?? {}, message),
					...options.relayOptions,
					audit: (event) =>
						void operationalStore
							.recordAudit({
								tenantId: event.tenantId,
								actorId: event.userId,
								actorRole: "user",
								action:
									event.event === "browser action" && event.action
										? `web app browser ${event.action}`
										: `web app ${event.event}`,
								resourceType: "computer",
								resourceId: event.computerId,
								outcome: "allowed",
								...(event.browser
									? {
											metadata: {
												browser: event.browser.id,
												userAgent: event.browser.agent,
												address: event.browser.address,
											},
										}
									: {}),
							})
							.catch((error) =>
								app.log.warn({ err: error }, "could not audit the web app"),
							),
				})
			: undefined;
	const relayOff = (reply: FastifyReply) =>
		reply.code(503).send({ error: "HitchQuill in the browser is turned off" });
	const COMPUTER_ID = z.string().regex(/^[0-9a-f-]{36}$/);
	const notWorker = (context: AuthContext, reply: FastifyReply) => {
		if (context.runId === undefined) return false;
		void reply.code(403).send({ error: "not for task tokens" });
		return true;
	};
	/** A pod's token (a task's or a workspace's) may not open the person's
	 * computers or start and stop workspaces: those are for the person. */
	const notPod = (context: AuthContext, reply: FastifyReply) => {
		if (notWorker(context, reply)) return true;
		if (context.workspace === undefined) return false;
		void reply.code(403).send({ error: "not for workspace tokens" });
		return true;
	};
	// The app on a computer, before it dials in: a ticket for its line.
	app.post("/v1/relay/device-ticket", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (notWorker(context, reply)) return reply;
		if (!relay) return relayOff(reply);
		const body = z
			.object({
				computerId: COMPUTER_ID,
				name: z
					.string()
					.trim()
					.min(1)
					.max(80)
					.regex(/^\P{Cc}+$/u),
				/** Made on the computer when its owner turned this on. */
				secret: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
			})
			.parse(request.body);
		if (!computerRegistry) return relayOff(reply);
		// The person's cloud workspace has one computer id, which only its own
		// pod may claim; the pod never holds the secret it is bound to.
		const cloudId = cloudComputerId(context.tenantId, context.userId);
		if (context.workspace !== undefined && body.computerId !== cloudId)
			return reply
				.code(403)
				.send({ error: "a workspace may only open its own line" });
		if (context.workspace === undefined && body.computerId === cloudId)
			return reply
				.code(403)
				.send({ error: "that computer id belongs to your cloud workspace" });
		const name = context.workspace !== undefined ? "Cloud" : body.name;
		const secret =
			context.workspace !== undefined
				? workspaces.deviceSecret(context.workspace.id)
				: body.secret;
		const owned = await computerRegistry.claim(
			{
				tenantId: context.tenantId,
				userId: context.userId,
				computerId: body.computerId,
				name,
			},
			hashSecret(secret),
		);
		if (!owned)
			return reply.code(409).send({
				error: "another device holds that computer id",
				code: "computer_id_taken",
			});
		const ticket: DeviceTicket = {
			tenantId: context.tenantId,
			userId: context.userId,
			computerId: body.computerId,
			name,
			expiresAt: now().getTime() + RELAY_TICKET_SECONDS * 1_000,
			jti: randomUUID(),
		};
		return {
			path: DEVICE_PATH,
			ticket: auth.sealValue(ticket, DEVICE_TICKET_PURPOSE),
		};
	});
	// The person's computers, for the browser's picker.
	app.get("/v1/web/computers", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (notPod(context, reply)) return reply;
		if (!relay || !computerRegistry) return relayOff(reply);
		const computers = await computerRegistry.list(
			context.tenantId,
			context.userId,
			now(),
		);
		const cloudId = cloudComputerId(context.tenantId, context.userId);
		const listed: Array<Record<string, unknown>> = computers
			.filter((computer) => computer.computerId !== cloudId)
			.map(({ replicaUrl: _where, ...rest }) => ({
				...rest,
				kind: "computer",
			}));
		if (workspaces.enabledFor(context)) {
			const line = computers.find(
				(computer) => computer.computerId === cloudId,
			);
			const row = await workspaces.status(context.tenantId, context.userId);
			const workspace = workspaces.view(
				row,
				context.tenantId,
				context.userId,
				Boolean(line?.online),
			);
			listed.unshift({
				computerId: cloudId,
				name: "Cloud",
				online: workspace.online,
				...(line?.connectedAt ? { connectedAt: line.connectedAt } : {}),
				...(line?.seenAt ? { seenAt: line.seenAt } : {}),
				kind: "cloud",
				workspace,
			});
		}
		return {
			computers: listed,
			...(context.name ? { name: context.name } : {}),
		};
	});
	// The server copy of computer chats and the synced Library
	// (docs/design/cloud-workspace.md, section 5).
	const chatCopies = secretBox
		? new ChatCopyService({
				copies:
					options.chatCopies?.copies ??
					(usageStore
						? new PostgresChatCopyStore(usageStore.pool)
						: new InMemoryChatCopyStore()),
				items:
					options.chatCopies?.items ??
					(usageStore
						? new PostgresLibraryItemStore(usageStore.pool)
						: new InMemoryLibraryItemStore()),
				box: secretBox,
				now,
			})
		: undefined;
	// One store per person (docs/design/one-store.md).
	const syncService = secretBox
		? new SyncService({
				records:
					options.sync?.records ??
					(usageStore
						? new PostgresSyncRecordStore(usageStore.pool)
						: new InMemorySyncRecordStore()),
				blobs:
					options.sync?.blobs ??
					(usageStore
						? new PostgresSyncBlobStore(usageStore.pool)
						: new InMemorySyncBlobStore()),
				box: secretBox,
				now,
			})
		: undefined;
	registerSyncRoutes({
		app,
		auth: (request) => requiredAuth(requestAuth, request),
		...(syncService ? { sync: syncService } : {}),
		allow: (key, max, windowMs) =>
			limiter.take(key, max, windowMs, now().getTime()).allowed,
	});
	registerChatCopyRoutes({
		app,
		auth: (request) => requiredAuth(requestAuth, request),
		...(chatCopies ? { copies: chatCopies } : {}),
		...(computerRegistry ? { registry: computerRegistry } : {}),
		cloudId: cloudComputerId,
		now,
		allow: (key, max, windowMs) =>
			limiter.take(key, max, windowMs, now().getTime()).allowed,
	});
	app.delete("/v1/web/computers/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (notPod(context, reply)) return reply;
		if (!relay || !computerRegistry) return relayOff(reply);
		const { id } = z.object({ id: COMPUTER_ID }).parse(request.params);
		const key = {
			tenantId: context.tenantId,
			userId: context.userId,
			computerId: id,
		};
		const found = await computerRegistry.find(key, now());
		if (!found) return reply.code(404).send({ error: "computer not found" });
		if (found.online)
			return reply.code(409).send({
				error:
					"that computer is connected; turn it off in the app on the computer first",
			});
		await computerRegistry.forget(key);
		// A computer that is forgotten leaves no copies of its chats behind.
		await chatCopies?.deleteComputer(
			{ tenantId: context.tenantId, userId: context.userId },
			id,
		);
		return { ok: true };
	});
	// A browser tab, before it opens its socket: a ticket for one computer
	// of its own.
	app.post("/v1/web/ticket", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (notPod(context, reply)) return reply;
		if (!relay || !computerRegistry) return relayOff(reply);
		const { computerId, browserId } = z
			.object({
				computerId: COMPUTER_ID,
				// The page's own id for this browser, so the computer can
				// remember browsers it has paired with.
				// A random UUID the page keeps: nothing that could name a
				// property (constructor, __proto__) on the computer's side.
				browserId: z.string().regex(BROWSER_ID),
			})
			.parse(request.body);
		const key = {
			tenantId: context.tenantId,
			userId: context.userId,
			computerId,
		};
		if (!(await computerRegistry.find(key, now())))
			return reply.code(404).send({ error: "computer not found" });
		const ticket: BrowserTicket = {
			...key,
			expiresAt: now().getTime() + RELAY_TICKET_SECONDS * 1_000,
			jti: randomUUID(),
			browser: cleanBrowser({
				id: browserId,
				agent: request.headers["user-agent"] ?? "",
				address: request.ip,
			}),
		};
		return {
			path: BROWSER_PATH,
			ticket: auth.sealValue(ticket, BROWSER_TICKET_PURPOSE),
		};
	});
	// ---- Cloud workspaces (docs/design/cloud-workspace.md) -------------
	const workspaceOff = (reply: FastifyReply) =>
		reply.code(503).send({
			error: "cloud workspaces are not turned on for you on this server",
			code: "workspaces_off",
		});
	const workspaceOnline = async (tenantId: string, userId: string) =>
		Boolean(
			computerRegistry &&
				(
					await computerRegistry
						.find(
							{
								tenantId,
								userId,
								computerId: cloudComputerId(tenantId, userId),
							},
							now(),
						)
						.catch(() => undefined)
				)?.online,
		);
	app.get("/v1/web/workspace", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (notPod(context, reply)) return reply;
		if (!workspaces.enabledFor(context))
			return { enabled: false, workspace: null };
		const row = await workspaces.status(context.tenantId, context.userId);
		return {
			enabled: true,
			workspace: workspaces.view(
				row,
				context.tenantId,
				context.userId,
				await workspaceOnline(context.tenantId, context.userId),
			),
		};
	});
	app.post("/v1/web/workspace/start", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (notPod(context, reply)) return reply;
		if (!workspaces.enabledFor(context)) return workspaceOff(reply);
		if (
			!limiter.take(
				`workspace-start:${context.tenantId}:${context.userId}`,
				30,
				3_600_000,
				now().getTime(),
			).allowed
		)
			return reply
				.code(429)
				.send({ error: "too many starts; try again later" });
		const outcome = await workspaces.start(context);
		if (!outcome.ok)
			return outcome.code === "workspaces_full"
				? reply.code(429).send({ code: outcome.code, error: outcome.error })
				: workspaceOff(reply);
		return reply.code(202).send({
			workspace: workspaces.view(
				outcome.row,
				context.tenantId,
				context.userId,
				await workspaceOnline(context.tenantId, context.userId),
			),
		});
	});
	app.delete("/v1/web/workspace", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (notPod(context, reply)) return reply;
		if (!workspaces.enabledFor(context)) return workspaceOff(reply);
		const row = await workspaces.stop(context.tenantId, context.userId, {
			reason: "asked",
		});
		return {
			workspace: workspaces.view(row, context.tenantId, context.userId, false),
		};
	});
	// The pod: how it is, every minute or so.
	app.post("/v1/workspace/heartbeat", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (context.workspace === undefined)
			return reply.code(403).send({ error: "only for a workspace" });
		const body = z
			.object({
				busy: z.boolean(),
				tabs: z.number().int().min(0).max(1000),
				activeAt: z.string().datetime({ offset: true }).optional(),
				image: z.string().max(512).optional(),
			})
			.parse(request.body);
		const result = await workspaces.heartbeat(context, body);
		if (!result.ok)
			return reply.code(409).send({ error: "this workspace has stopped" });
		return result;
	});
	// The pod's Git credential helper: a current token for one Git host,
	// from the person's GitLab sign-in on the server. Never stored in the pod.
	app.get("/v1/workspace/git-token", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (context.workspace === undefined)
			return reply.code(403).send({ error: "only for a workspace" });
		const { host } = z
			.object({ host: z.string().min(1).max(253) })
			.parse(request.query);
		const hostname = host.toLowerCase().replace(/:\d+$/, "");
		if (!gitHosts.includes(hostname))
			return reply
				.code(400)
				.send({ error: "that is not a Git host this server allows" });
		if (!cloudConnections)
			return reply.code(404).send({
				error: "this server keeps no sign-ins (no HITCHQUILL_SECRET_KEYS)",
				code: "git_sign_in_needed",
			});
		const signIn = (
			await cloudConnections.list(context.tenantId, context.userId)
		).find(
			(connection) =>
				connection.kind === "gitlab" &&
				new URL(connection.host).hostname === hostname,
		);
		if (!signIn)
			return reply.code(404).send({
				error: "Connect GitLab in Library, Sign-ins, to clone and push here.",
				code: "git_sign_in_needed",
			});
		const token = await cloudConnections.accessToken(
			context.tenantId,
			signIn.id,
			{ actor: context.userId, purpose: "workspace" },
		);
		if (!token.ok)
			return token.needsSignIn
				? reply
						.code(404)
						.send({ error: token.reason, code: "git_sign_in_needed" })
				: reply.code(502).send({ error: token.reason });
		return {
			token: token.token,
			username: "oauth2",
			expiresAt: token.expiresAt,
		};
	});
	// GitLab sign-in on the server, in the browser: an authorisation code with
	// PKCE against the server's GitLab OAuth application.
	const gitlabOauth = () => {
		const clientId = process.env.HITCHQUILL_GITLAB_OAUTH_CLIENT_ID;
		const base = (
			process.env.HITCHQUILL_GITLAB_OAUTH_BASE_URL ??
			(gitHosts[0] ? `https://${gitHosts[0]}` : "")
		).replace(/\/+$/, "");
		return clientId && base && gitlabRedirectUri
			? { clientId, base, redirectUri: gitlabRedirectUri }
			: undefined;
	};
	type GitlabState = {
		tenantId: string;
		userId: string;
		verifier: string;
		returnTo: string;
		expiresAt: number;
	};
	app.get("/v1/web/oauth/gitlab/start", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		// A person in a browser only: no token of any kind.
		if (context.scopes !== undefined)
			return reply
				.code(403)
				.send({ error: "sign in to GitLab in the browser" });
		const oauth = gitlabOauth();
		if (!oauth || !cloudConnections)
			return reply.code(503).send({
				error: "GitLab sign-in is not set up on this server",
				code: "gitlab_oauth_off",
			});
		const { returnTo } = z
			.object({ returnTo: z.string().max(500).optional() })
			.parse(request.query);
		const verifier = randomBytes(32).toString("base64url");
		const state: GitlabState = {
			tenantId: context.tenantId,
			userId: context.userId,
			verifier,
			returnTo: safeReturnTo(returnTo ?? "/app/"),
			expiresAt: now().getTime() + 10 * 60_000,
		};
		const url = new URL(`${oauth.base}/oauth/authorize`);
		url.searchParams.set("client_id", oauth.clientId);
		url.searchParams.set("redirect_uri", oauth.redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", "api read_repository write_repository");
		url.searchParams.set("state", auth.sealValue(state, "gitlab-oauth-state"));
		url.searchParams.set(
			"code_challenge",
			createHash("sha256").update(verifier).digest("base64url"),
		);
		url.searchParams.set("code_challenge_method", "S256");
		return reply.redirect(url.toString(), 302);
	});
	app.get("/v1/web/oauth/gitlab/callback", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (context.scopes !== undefined)
			return reply
				.code(403)
				.send({ error: "sign in to GitLab in the browser" });
		const oauth = gitlabOauth();
		if (!oauth || !cloudConnections)
			return reply.code(503).send({
				error: "GitLab sign-in is not set up on this server",
				code: "gitlab_oauth_off",
			});
		const query = z
			.object({
				code: z.string().min(1).max(2048).optional(),
				state: z.string().min(1).max(4096),
				error: z.string().max(200).optional(),
			})
			.parse(request.query);
		let state: GitlabState;
		try {
			state = auth.openValue<GitlabState>(query.state, "gitlab-oauth-state");
		} catch {
			return reply.code(400).send({ error: "this sign-in link is not valid" });
		}
		if (state.expiresAt <= now().getTime())
			return reply
				.code(400)
				.send({ error: "this sign-in took too long; start it again" });
		if (state.tenantId !== context.tenantId || state.userId !== context.userId)
			return reply
				.code(403)
				.send({ error: "this sign-in was started by someone else" });
		if (query.error || !query.code)
			return reply.code(400).send({ error: "GitLab did not sign you in" });
		let refreshToken: string | undefined;
		try {
			const response = await gitlabFetch(`${oauth.base}/oauth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code: query.code,
					client_id: oauth.clientId,
					redirect_uri: oauth.redirectUri,
					code_verifier: state.verifier,
					...(process.env.HITCHQUILL_GITLAB_OAUTH_CLIENT_SECRET
						? {
								client_secret:
									process.env.HITCHQUILL_GITLAB_OAUTH_CLIENT_SECRET,
							}
						: {}),
				}),
				signal: AbortSignal.timeout(30_000),
			});
			const json = (await response.json().catch(() => ({}))) as {
				refresh_token?: unknown;
			};
			if (response.ok && typeof json.refresh_token === "string")
				refreshToken = json.refresh_token;
		} catch {
			// Answered below.
		}
		if (!refreshToken)
			return reply
				.code(502)
				.send({ error: "GitLab did not finish the sign-in; try again" });
		try {
			await cloudConnections.replaceGitlab(context.tenantId, context.userId, {
				host: oauth.base,
				clientId: oauth.clientId,
				refreshToken,
			});
		} catch (error) {
			if (error instanceof ConnectionError)
				return reply.code(error.status).send({ error: error.message });
			throw error;
		}
		return reply.redirect(state.returnTo, 302);
	});
	// Databricks sign-in on the server, in the browser: the browser's models
	// (and cloud tasks) use it, with no app on a computer involved. A public
	// OAuth app of the workspace's account, with PKCE: its client id and this
	// server's callback are all it needs.
	const databricksOauth = () => {
		const clientId = process.env.HITCHQUILL_DATABRICKS_OAUTH_CLIENT_ID;
		const host = (process.env.HITCHQUILL_DATABRICKS_OAUTH_HOST ?? "").replace(
			/\/+$/,
			"",
		);
		const redirectUri =
			process.env.HITCHQUILL_DATABRICKS_OAUTH_REDIRECT_URI ??
			(publicOrigin
				? `${publicOrigin}/api/v1/web/oauth/databricks/callback`
				: undefined);
		return clientId && host.startsWith("https://") && redirectUri
			? { clientId, host, redirectUri }
			: undefined;
	};
	app.get("/v1/web/oauth/databricks", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const oauth = databricksOauth();
		const signedIn = cloudConnections
			? (await cloudConnections.list(context.tenantId, context.userId)).some(
					(row) => row.kind === "databricks" && row.status === "active",
				)
			: false;
		return {
			available: Boolean(oauth && cloudConnections),
			signedIn,
			...(oauth ? { host: oauth.host } : {}),
		};
	});
	app.get("/v1/web/oauth/databricks/start", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (context.scopes !== undefined)
			return reply
				.code(403)
				.send({ error: "sign in to Databricks in the browser" });
		const oauth = databricksOauth();
		if (!oauth || !cloudConnections)
			return reply.code(503).send({
				error: "Databricks sign-in is not set up on this server",
				code: "databricks_oauth_off",
			});
		const { returnTo } = z
			.object({ returnTo: z.string().max(500).optional() })
			.parse(request.query);
		const verifier = randomBytes(32).toString("base64url");
		const state: GitlabState = {
			tenantId: context.tenantId,
			userId: context.userId,
			verifier,
			returnTo: safeReturnTo(returnTo ?? "/app/"),
			expiresAt: now().getTime() + 10 * 60_000,
		};
		const url = new URL(`${oauth.host}/oidc/v1/authorize`);
		url.searchParams.set("client_id", oauth.clientId);
		url.searchParams.set("redirect_uri", oauth.redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", "all-apis offline_access");
		url.searchParams.set(
			"state",
			auth.sealValue(state, "databricks-oauth-state"),
		);
		url.searchParams.set(
			"code_challenge",
			createHash("sha256").update(verifier).digest("base64url"),
		);
		url.searchParams.set("code_challenge_method", "S256");
		return reply.redirect(url.toString(), 302);
	});
	app.get("/v1/web/oauth/databricks/callback", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (context.scopes !== undefined)
			return reply
				.code(403)
				.send({ error: "sign in to Databricks in the browser" });
		const oauth = databricksOauth();
		if (!oauth || !cloudConnections)
			return reply.code(503).send({
				error: "Databricks sign-in is not set up on this server",
				code: "databricks_oauth_off",
			});
		const query = z
			.object({
				code: z.string().min(1).max(4096).optional(),
				state: z.string().min(1).max(4096),
				error: z.string().max(200).optional(),
			})
			.parse(request.query);
		let state: GitlabState;
		try {
			state = auth.openValue<GitlabState>(
				query.state,
				"databricks-oauth-state",
			);
		} catch {
			return reply.code(400).send({ error: "this sign-in link is not valid" });
		}
		if (state.expiresAt <= now().getTime())
			return reply
				.code(400)
				.send({ error: "this sign-in took too long; start it again" });
		if (state.tenantId !== context.tenantId || state.userId !== context.userId)
			return reply
				.code(403)
				.send({ error: "this sign-in was started by someone else" });
		if (query.error || !query.code)
			return reply.code(400).send({ error: "Databricks did not sign you in" });
		let refreshToken: string | undefined;
		try {
			const response = await (options.databricksOauthFetch ?? fetch)(
				`${oauth.host}/oidc/v1/token`,
				{
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						grant_type: "authorization_code",
						code: query.code,
						client_id: oauth.clientId,
						redirect_uri: oauth.redirectUri,
						code_verifier: state.verifier,
					}),
					signal: AbortSignal.timeout(30_000),
				},
			);
			const json = (await response.json().catch(() => ({}))) as {
				refresh_token?: unknown;
			};
			if (response.ok && typeof json.refresh_token === "string")
				refreshToken = json.refresh_token;
		} catch {
			// Answered below.
		}
		if (!refreshToken)
			return reply
				.code(502)
				.send({ error: "Databricks did not finish the sign-in; try again" });
		try {
			// One sign-in per workspace: a second one renews the first.
			const existing = (
				await cloudConnections.list(context.tenantId, context.userId)
			).find(
				(row) =>
					row.kind === "databricks" &&
					row.host.replace(/\/+$/, "") === oauth.host,
			);
			if (existing)
				await cloudConnections.signInAgain(
					context.tenantId,
					context.userId,
					existing.id,
					refreshToken,
				);
			else
				await cloudConnections.create(context.tenantId, context.userId, {
					name: "Databricks",
					host: oauth.host,
					clientId: oauth.clientId,
					refreshToken,
				});
		} catch (error) {
			if (error instanceof ConnectionError)
				return reply.code(error.status).send({ error: error.message });
			throw error;
		}
		return reply.redirect(state.returnTo, 302);
	});
	if (terminals || relay) {
		app.server.on("upgrade", (request, socket, head) => {
			if (terminals?.handleUpgrade(request, socket, head)) return;
			if (relay?.handleUpgrade(request, socket, head)) return;
			socket.destroy();
		});
		// Before the server stops taking connections: open terminals and
		// computers' lines would otherwise keep it waiting.
		app.addHook("preClose", async () => {
			terminals?.close();
			relay?.close();
		});
	}
	/** Cancels the person's own cloud task, or says it already finished.
	 * The route and a scheduled run's "Stop" both come here. */
	const cancelOwnedRemoteTask = async (
		context: AuthContext,
		owned: Awaited<ReturnType<typeof ownRun>> & object,
	): Promise<{ ok: true } | { ok: false; error: string }> => {
		if (["completed", "failed", "cancelled"].includes(owned.status))
			return {
				ok: false,
				error: `the task has already finished (${owned.status})`,
			};
		await operationalStore.appendRunEvent(
			context.tenantId,
			owned.id,
			`cancel:${owned.id}`,
			"cancelled",
			{ updatedAt: now().toISOString() },
			context.userId,
		);
		// The worker sees the cancel, stops, and pushes what it has. Remove the
		// pod afterwards in case it is stuck or gone.
		if (remoteLauncher)
			setTimeout(
				() =>
					void remoteLauncher.cancel(identityOf(owned)).catch(() => undefined),
				120_000,
			).unref();
		return { ok: true };
	};
	app.post("/v1/remote-tasks/:id/cancel", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		const owned = await ownRun(context, id);
		if (!owned) return reply.code(404).send({ error: "task not found" });
		const cancelled = await cancelOwnedRemoteTask(context, owned);
		if (!cancelled.ok) return reply.code(409).send({ error: cancelled.error });
		return reply.code(202).send({ cancelled: true });
	});

	// Change the model a running task uses. The worker notices at its next
	// look at the run, stops the agent's current turn and carries on in the same
	// session with the new model. Only the owner, and only while it runs.
	app.post("/v1/remote-tasks/:id/model", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		const { modelId } = z
			.object({
				modelId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/),
			})
			.parse(request.body);
		const owned = await ownRun(context, id);
		if (!owned) return reply.code(404).send({ error: "task not found" });
		if (["completed", "failed", "cancelled"].includes(owned.status))
			return reply.code(409).send({
				error: `the task has already finished (${owned.status}); start a new one to use another model`,
			});
		if (owned.modelId === modelId) return reply.code(200).send({ modelId });
		await operationalStore.appendRunEvent(
			context.tenantId,
			id,
			`model-change:${randomUUID()}`,
			"progress",
			{
				modelId,
				modelChange: modelId,
				previousModelId: owned.modelId ?? null,
				updatedAt: now().toISOString(),
			},
			context.userId,
		);
		return reply.code(202).send({ modelId });
	});

	// Answer the request for approval a running task is waiting on. Only the
	// owner, only for the request it is waiting on right now, once. The worker
	// notices at its next look at the run.
	app.post("/v1/remote-tasks/:id/approval", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		const answer = z
			.object({
				requestId: z.string().min(1).max(200),
				decision: z.enum(["approve", "deny"]),
				always: z.boolean().optional(),
			})
			.parse(request.body);
		const owned = await ownRun(context, id);
		if (!owned) return reply.code(404).send({ error: "task not found" });
		if (
			owned.status !== "waiting-approval" ||
			owned.approvalRequestId !== answer.requestId
		)
			return reply.code(409).send({
				error:
					"the task is not waiting for that approval (it was answered, timed out, or the task moved on)",
			});
		await operationalStore.appendRunEvent(
			context.tenantId,
			id,
			`approval-answer:${answer.requestId}`,
			"progress",
			{
				approvalAnswer: {
					requestId: answer.requestId,
					decision: answer.decision,
					...(answer.always ? { always: true } : {}),
				},
				updatedAt: now().toISOString(),
			},
			context.userId,
		);
		return reply.code(202).send({ accepted: true });
	});

	// ---- scheduled tasks -------------------------------------------------
	// A person's saved prompt that starts a new cloud task each time it is due.
	// Every query is for the caller: nobody sees or touches another person's.
	const scheduledOwner = (context: AuthContext) => ({
		userId: context.userId,
		teams: context.teams,
	});
	/** Who may use scheduled tasks at all, or the refusal to send. */
	const scheduledRefusal = (context: AuthContext) => {
		if (!scheduledTasks || !remoteLauncher)
			return { code: 503, error: "remote tasks are not enabled" };
		if (context.edition !== "developer")
			return {
				code: 403,
				error: "scheduled tasks are available to developers",
			};
		return undefined;
	};
	const scheduledId = (request: FastifyRequest): string | undefined => {
		const parsed = z
			.object({ id: z.string().uuid() })
			.safeParse(request.params);
		return parsed.success ? parsed.data.id : undefined;
	};
	/** The task's fields as stored, or the reason they cannot be. */
	const scheduledFields = async (
		context: AuthContext,
		body: z.infer<typeof ScheduledTaskBody>,
		/** The task being changed, whose own files are fine to name again. */
		current?: ScheduledTask,
	): Promise<
		{ ok: true; fields: ScheduledTaskFields } | { ok: false; error: string }
	> => {
		if (!hasValidSource(body)) return { ok: false, error: SOURCE_MESSAGE };
		if (body.bundleId) {
			const bundle = await taskBundles.meta(context.tenantId, body.bundleId);
			if (
				!bundle ||
				bundle.kind !== "input" ||
				bundle.owner !== context.userId ||
				(bundle.scheduledTaskId && bundle.scheduledTaskId !== current?.id)
			)
				return {
					ok: false,
					error:
						"the files for this task are gone (they are kept for a limited time); choose them again",
				};
		}
		const onDemand = body.onDemand === true;
		// An on-demand task's schedule is never used: one given is kept if it
		// is a schedule, and a placeholder stands in otherwise.
		const raw =
			onDemand && !parseSchedule(body.schedule).ok
				? ON_DEMAND_PLACEHOLDER_SCHEDULE
				: body.schedule;
		if (body.slackAsk?.enabled && !onDemand)
			return {
				ok: false,
				error: "only an on-demand task can be asked for in Slack",
			};
		if (body.slackAsk?.enabled && !body.slackAsk.description)
			return {
				ok: false,
				error: "say what the task does, for people asking for it in Slack",
			};
		// A repeating schedule counts from when it was made unless told otherwise.
		const input =
			typeof raw === "object" &&
			raw !== null &&
			(raw as { kind?: unknown }).kind === "interval" &&
			(raw as { anchor?: unknown }).anchor === undefined
				? { ...raw, anchor: now().toISOString() }
				: raw;
		const schedule = parseSchedule(input);
		if (!schedule.ok) return { ok: false, error: schedule.error };
		if (!remoteLauncher?.hasProfile(body.profile))
			return { ok: false, error: `unknown task profile "${body.profile}"` };
		// Repeated runs use the shared credential, and the person's own when
		// the app starts one: either may be what makes the host acceptable.
		if (
			body.repository &&
			!remoteLauncher.allowsRepository(body.repository, false) &&
			!remoteLauncher.allowsRepository(body.repository, true)
		)
			return {
				ok: false,
				error: "this repository host is not allowed for remote tasks",
			};
		return {
			ok: true,
			fields: {
				name: body.name,
				prompt: body.prompt,
				repository: body.repository ?? null,
				bundleId: body.bundleId ?? null,
				emptyWorkspace: body.workspace === "empty",
				baseRef: body.baseRef,
				modelId: body.modelId ?? null,
				effort: body.effort ?? null,
				profile: body.profile,
				permissions: body.permissions,
				schedule: schedule.schedule,
				spendCapUsd: body.spendCapUsd ?? null,
				webhookFilter: body.webhookFilter ?? current?.webhookFilter ?? "any",
				onDemand,
				slackAsk: body.slackAsk
					? {
							enabled: body.slackAsk.enabled,
							description: body.slackAsk.description,
							mayComment: body.slackAsk.mayComment,
							channels: [
								...new Set(
									body.slackAsk.channels.map((channel) =>
										channel.toUpperCase(),
									),
								),
							],
						}
					: null,
			},
		};
	};
	/** A durable audit row for what the scheduler does on a person's behalf
	 * (ids and kinds only, never the prompt or what a webhook sent). */
	const auditScheduled = (
		tenantId: string,
		actorId: string,
		action: string,
		taskId: string,
		metadata: Record<string, string | number | boolean> = {},
	) =>
		operationalStore
			.recordAudit({
				tenantId,
				actorId,
				actorRole: actorId.startsWith("service:") ? "service" : "user",
				action,
				resourceType: "scheduled-task",
				resourceId: taskId,
				outcome: "allowed",
				correlationId: taskId,
				metadata,
			})
			.catch((error) =>
				app.log.error(
					{ error: error instanceof Error ? error.message : String(error) },
					"scheduled task audit write failed",
				),
			);
	/** The context a task acts as when the service starts it for its owner. */
	const ownerContext = (
		tenantId: string,
		userId: string,
		teams: string[],
	): AuthContext => ({
		edition: "developer",
		tenantId,
		userId,
		roles: [],
		teams,
		via: "bearer",
	});
	/** What a scheduled run is started with: the same for the scheduler and
	 * for the person's app when the run waits for their computer. */
	const scheduledLaunchInput = (task: ScheduledTask, run: ScheduledRun) => ({
		idempotencyKey: scheduledIdempotencyKey(task.id, run.slot),
		scheduledTaskId: task.id,
		...(task.repository ? { repository: task.repository } : {}),
		...(task.bundleId ? { bundleId: task.bundleId } : {}),
		...(task.emptyWorkspace ? { workspace: "empty" as const } : {}),
		baseRef: task.baseRef,
		objective: scheduledObjective(task, run.triggerContext, {
			mergeRequest: run.mergeRequest,
			...(run.slack
				? {
						slack: {
							askedBy: run.slack.askedBy.name,
							focus: run.slack.focus,
						},
					}
				: {}),
			...(run.trigger === "slack"
				? { mayComment: task.slackAsk?.mayComment ?? false }
				: {}),
		}),
		...(task.modelId ? { modelId: task.modelId } : {}),
		...(task.effort ? { effort: task.effort } : {}),
		...(task.spendCapUsd !== null ? { spendBudgetUsd: task.spendCapUsd } : {}),
		profile: task.profile,
		permissionMode:
			task.permissions === "read-only"
				? ("read-only" as const)
				: ("workspace-write" as const),
	});
	/** Whether a run of the task is going (a live cloud task, or one waiting
	 * for the person's computer), and if so the reason to give. */
	const scheduledRunGoing = async (
		task: ScheduledTask,
		context: AuthContext,
	): Promise<string | undefined> => {
		const previous = await scheduledTasks?.latestStartedRunId(
			task.tenantId,
			task.id,
		);
		const earlier = previous ? await ownRun(context, previous) : undefined;
		if (earlier && isLiveRemoteTask(earlier))
			return "the previous run is still going";
		return undefined;
	};
	/** Starts one claimed moment as its owner, with the server's own
	 * credentials, or says why not. A moment that needs the person's sign-in
	 * waits for their computer. `manual`: the person asked for it just now (or
	 * the webhook route made the same checks itself), so the checks for an
	 * absent owner and a run still going are not made here. */
	const launchScheduled = async (
		claim: ScheduledClaim,
		manual = false,
	): Promise<ScheduledOutcome> => {
		const { task, run } = claim;
		const at = now().getTime();
		if (!remoteLauncher)
			return { status: "skipped", reason: "remote tasks are not enabled" };
		// The person's teams are as of the last time they used the service, so
		// the admin's rules for those teams apply; a person not seen for a month
		// does not keep running things on the company's models. The task is
		// paused (once), with the reason, until they resume it.
		if (
			!manual &&
			at - Date.parse(claim.task.ownerSeenAt) > OWNER_SEEN_WITHIN_MS
		) {
			if (
				await scheduledTasks?.pause(
					task.tenantId,
					task.id,
					REASON_OWNER_AWAY,
					now(),
				)
			)
				await auditScheduled(
					task.tenantId,
					"service:scheduler",
					"scheduled-task.paused",
					task.id,
					{ owner: task.ownerUserId, reason: "owner-away" },
				);
			return { status: "skipped", reason: REASON_OWNER_AWAY };
		}
		const context = ownerContext(
			task.tenantId,
			task.ownerUserId,
			claim.task.ownerTeams,
		);
		if (!manual) {
			const going = await scheduledRunGoing(task, context);
			if (going) return { status: "skipped", reason: going };
		}
		const launched = await launchRemoteTaskFor(
			context,
			RemoteTaskCreate.parse(scheduledLaunchInput(task, run)),
			{ denyCommands: task.permissions === "read-only" },
		);
		if (launched.ok) {
			if (!launched.duplicate)
				await auditScheduled(
					task.tenantId,
					run.trigger === "manual"
						? task.ownerUserId
						: run.trigger === "webhook"
							? "service:webhook"
							: run.trigger === "slack"
								? "service:slack"
								: "service:scheduler",
					"scheduled-task.launch",
					task.id,
					{
						owner: task.ownerUserId,
						scheduledRunId: run.id,
						runId: String(launched.run.id),
						trigger: run.trigger,
						...(run.slack
							? {
									askedBy: run.slack.askedBy.id,
									askedByName: run.slack.askedBy.name,
								}
							: {}),
					},
				);
			return { status: "started", runId: String(launched.run.id) };
		}
		switch (launched.code) {
			case "git-credential":
			case "model-credential":
				return { status: "waiting", reason: REASON_NEEDS_COMPUTER };
			case "limit":
				return { status: "skipped", reason: launched.error };
			// The pod could not be made: nothing reached the agent, so it is
			// worth one more try (see RETRY_DELAY_MS).
			case "launch-failed":
				return { status: "failed", reason: launched.error, retry: true };
			default:
				return { status: "failed", reason: launched.error };
		}
	};
	/** How a started run's cloud task ended, or undefined while it goes. A
	 * task that never reached a worker ended before its agent started. */
	const remoteOutcome = (remote: {
		status: string;
		[key: string]: unknown;
	}): RunOutcome | undefined => {
		const claimed = typeof remote.workerId === "string";
		switch (remote.status) {
			case "completed":
				return "completed";
			case "cancelled":
				return "cancelled";
			case "interrupted":
				return "interrupted";
			case "failed":
				// Stopped by its spending budget or the person's usage limit:
				// not the agent failing, so it counts like a cancel.
				if (typeof remote.stopReason === "string") return "cancelled";
				return claimed ? "failed" : "startup-failed";
			case "queued":
				// A pod that never came up leaves the task queued; once it no
				// longer counts as live it is treated as a failed start.
				return isLiveRemoteTask(remote) ? undefined : "startup-failed";
			default:
				return undefined;
		}
	};
	const costOf = (remote: Record<string, unknown> | undefined) =>
		remote && typeof remote.modelCostMicros === "number"
			? remote.modelCostMicros
			: null;
	/** Posts a Slack-asked run's result in its thread (set where Slack is). */
	let answerInSlack: (
		tenantId: string,
		ownerUserId: string,
		run: ScheduledRun,
		outcome: RunOutcome,
		remote: Record<string, unknown>,
	) => Promise<void> = async () => undefined;
	/** Tells the owner in Slack that a run of their task failed (set where
	 * the Slack hub is). */
	let onScheduledFailed: (
		tenantId: string,
		ownerUserId: string,
		taskId: string,
	) => Promise<void> = async () => undefined;
	/** Records how each started run's cloud task ended: the one retry for a
	 * run that never reached its agent, and the pause after failures in a row. */
	const settleScheduled = async (): Promise<number> => {
		if (!scheduledTasks) return 0;
		let settled = 0;
		for (const item of await scheduledTasks.listUnsettled(now())) {
			const runId = item.run.runId;
			if (!runId) continue;
			const context = ownerContext(
				item.tenantId,
				item.ownerUserId,
				item.ownerTeams,
			);
			let remote = await ownRun(context, runId);
			if (!remote) continue;
			remote = await settleStartupFailure(context, remote);
			const outcome = remoteOutcome(remote);
			if (!outcome) continue;
			// A task still queued past its time is ended here, so a pod that
			// comes up late cannot run beside its retry (a worker cannot claim
			// a failed task).
			if (remote.status === "queued") {
				await operationalStore
					.appendRunEvent(
						item.tenantId,
						runId,
						`startup-timeout:${runId}`,
						"failed",
						{
							error: "the task did not start in time",
							updatedAt: now().toISOString(),
						},
						item.ownerUserId,
					)
					.catch(() => undefined);
				if (remoteLauncher)
					await remoteLauncher
						.cancel(identityOf(remote))
						.catch(() => undefined);
			}
			const result = await scheduledTasks.settleRun(
				item.tenantId,
				item.run.id,
				outcome,
				costOf(remote),
				now(),
			);
			if (!result.settled) continue;
			settled += 1;
			if (outcome === "failed" && item.run.trigger !== "slack")
				await onScheduledFailed(
					item.tenantId,
					item.ownerUserId,
					item.run.taskId,
				).catch(() => undefined);
			if (item.run.trigger === "slack" && item.run.slack)
				await answerInSlack(
					item.tenantId,
					item.ownerUserId,
					item.run,
					outcome,
					remote,
				);
			if (result.paused)
				await auditScheduled(
					item.tenantId,
					"service:scheduler",
					"scheduled-task.paused",
					item.run.taskId,
					{ owner: item.ownerUserId, reason: "failed-runs" },
				);
		}
		return settled;
	};
	dispatchScheduled = async (at = now()) => {
		if (!scheduledTasks || !remoteLauncher) return undefined;
		return dispatchScheduledTasks(
			{
				store: scheduledTasks,
				launch: (claim) => launchScheduled(claim),
				settle: settleScheduled,
				onError: (error, claim) =>
					app.log.error(
						{
							error: error instanceof Error ? error.message : String(error),
							taskId: claim.task.id,
						},
						"scheduled task launch failed",
					),
			},
			at,
		);
	};
	app.decorate("dispatchScheduledTasks", async (at?: Date) =>
		dispatchScheduled(at),
	);
	// ---- a scheduled task's webhook ------------------------------------------
	// Another system (GitLab, a script) starts a run by POSTing to a secret URL.
	// The server keeps only the token's sha256; the URL is shown once, when it
	// is made, and making it again replaces it.
	const hookBaseUrl =
		options.publicBaseUrl ??
		process.env.HITCHQUILL_PUBLIC_BASE_URL ??
		originOf(process.env.HITCHQUILL_OIDC_REDIRECT_URI);
	const hashHookToken = (token: string) =>
		createHash("sha256").update(token, "utf8").digest("hex");
	const issueWebhook = async (
		context: AuthContext,
		request: FastifyRequest,
		taskId: string,
		rotated: boolean,
	) => {
		if (!scheduledTasks)
			throw new StoreError(503, "remote tasks are not enabled");
		const token = `tsh_${randomBytes(32).toString("base64url")}`;
		const task = await scheduledTasks.setWebhook(
			context.tenantId,
			context.userId,
			taskId,
			hashHookToken(token),
			now(),
		);
		await auditScheduled(
			context.tenantId,
			context.userId,
			rotated
				? "scheduled-task.webhook-rotate"
				: "scheduled-task.webhook-enable",
			taskId,
		);
		const base = (
			hookBaseUrl ?? `${request.protocol}://${request.host}`
		).replace(/\/+$/, "");
		return {
			task,
			webhook: { url: `${base}/v1/hooks/scheduled/${token}`, token },
		};
	};
	const removeWebhook = async (context: AuthContext, taskId: string) => {
		if (!scheduledTasks)
			throw new StoreError(503, "remote tasks are not enabled");
		const task = await scheduledTasks.setWebhook(
			context.tenantId,
			context.userId,
			taskId,
			null,
			now(),
		);
		await auditScheduled(
			context.tenantId,
			context.userId,
			"scheduled-task.webhook-disable",
			taskId,
		);
		return task;
	};
	registerCloudConnectionRoutes({
		app,
		auth: (request) => requiredAuth(requestAuth, request),
		...(cloudConnections ? { connections: cloudConnections } : {}),
		...(taskSecrets ? { secrets: taskSecrets } : {}),
		rows: connectionRows,
		ownScheduledTask: async (context, taskId) =>
			scheduledTasks?.get(context.tenantId, context.userId, taskId),
		refusal: scheduledRefusal,
		getRun: (tenantId, runId) => operationalStore.getRun(tenantId, runId),
		isLive: isLiveRemoteTask,
		now,
		allow: (key, max, windowMs) =>
			limiter.take(key, max, windowMs, now().getTime()).allowed,
		// The workspace's own pod shows the person's sign-ins too: in a
		// workspace the browser is the keyboard.
		workspaceUser: (context) =>
			context.runId === undefined && workspaces.enabledFor(context),
	});
	app.get("/v1/scheduled-tasks", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		await scheduledTasks.touchOwner(
			context.tenantId,
			scheduledOwner(context),
			now(),
		);
		const tasks = await scheduledTasks.list(context.tenantId, context.userId);
		return { tasks: tasks.map(scheduledTaskView) };
	});
	// Declared before the `:id` routes; the router prefers it either way.
	app.get("/v1/scheduled-tasks/waiting", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		await scheduledTasks.touchOwner(
			context.tenantId,
			scheduledOwner(context),
			now(),
		);
		const waiting = await scheduledTasks.listWaiting(
			context.tenantId,
			context.userId,
			now(),
		);
		return {
			waiting: waiting.map(({ task, run }) => ({
				task: scheduledTaskView(task),
				run: scheduledRunView(run),
				// What the app sends to POST /v1/remote-tasks with its own
				// credentials: the same key and words the scheduler would use.
				launch: scheduledLaunchInput(task, run),
			})),
		};
	});
	app.post("/v1/scheduled-tasks", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		const body = ScheduledTaskBody.parse(request.body);
		const checked = await scheduledFields(context, body);
		if (!checked.ok) return reply.code(400).send({ error: checked.error });
		let task = await scheduledTasks.create(
			context.tenantId,
			scheduledOwner(context),
			checked.fields,
			now(),
		);
		// The files belong to the task from now on: they no longer expire, and
		// go when the task does.
		if (checked.fields.bundleId)
			await taskBundles.attach(
				context.tenantId,
				context.userId,
				checked.fields.bundleId,
				task.id,
			);
		if (body.enabled === false)
			task = await scheduledTasks.setEnabled(
				context.tenantId,
				scheduledOwner(context),
				task.id,
				false,
				now(),
			);
		// The webhook's secret URL is in this answer and nowhere else.
		if (body.webhook) {
			const issued = await issueWebhook(context, request, task.id, false);
			return reply.code(201).send({
				task: scheduledTaskView(issued.task),
				webhook: issued.webhook,
			});
		}
		return reply.code(201).send({ task: scheduledTaskView(task) });
	});
	app.put("/v1/scheduled-tasks/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		const id = scheduledId(request);
		if (!id) return reply.code(404).send({ error: "scheduled task not found" });
		const body = ScheduledTaskUpdate.parse(request.body);
		const before = await scheduledTasks.get(
			context.tenantId,
			context.userId,
			id,
		);
		if (!before)
			return reply.code(404).send({ error: "scheduled task not found" });
		const checked = await scheduledFields(context, body, before);
		if (!checked.ok) return reply.code(400).send({ error: checked.error });
		let task = await scheduledTasks.update(
			context.tenantId,
			scheduledOwner(context),
			id,
			body.version,
			checked.fields,
			now(),
		);
		// Changed files replace the old ones, which go; a task moved to a
		// repository drops its files.
		if (checked.fields.bundleId)
			await taskBundles.attach(
				context.tenantId,
				context.userId,
				checked.fields.bundleId,
				task.id,
			);
		if (before.bundleId && before.bundleId !== checked.fields.bundleId)
			await taskBundles.remove(
				context.tenantId,
				context.userId,
				before.bundleId,
			);
		// `webhook` absent leaves it alone; true makes one only where there is
		// none (POST .../webhook replaces an existing one), false removes it.
		if (body.webhook === true && !task.webhook) {
			const issued = await issueWebhook(context, request, id, false);
			return {
				task: scheduledTaskView(issued.task),
				webhook: issued.webhook,
			};
		}
		if (body.webhook === false && task.webhook)
			task = await removeWebhook(context, id);
		return { task: scheduledTaskView(task) };
	});
	app.delete("/v1/scheduled-tasks/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		const id = scheduledId(request);
		if (
			!id ||
			!(await scheduledTasks.remove(
				context.tenantId,
				context.userId,
				id,
				now(),
			))
		)
			return reply.code(404).send({ error: "scheduled task not found" });
		// Its files go with it, and so do its secrets and sign-in links.
		await taskBundles.removeForTask(context.tenantId, id);
		await taskSecrets?.removeAll(context.tenantId, context.userId, id);
		await connectionRows.removeLinksFor(context.tenantId, "scheduled_task", id);
		return reply.code(204).send();
	});
	app.post("/v1/scheduled-tasks/:id/enabled", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		const id = scheduledId(request);
		if (!id) return reply.code(404).send({ error: "scheduled task not found" });
		const { enabled } = z.object({ enabled: z.boolean() }).parse(request.body);
		const task = await scheduledTasks.setEnabled(
			context.tenantId,
			scheduledOwner(context),
			id,
			enabled,
			now(),
		);
		return { task: scheduledTaskView(task) };
	});
	app.post("/v1/scheduled-tasks/:id/run-now", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		const id = scheduledId(request);
		if (!id) return reply.code(404).send({ error: "scheduled task not found" });
		const claim = await scheduledTasks.runNow(
			context.tenantId,
			scheduledOwner(context),
			id,
			now(),
		);
		let outcome: ScheduledOutcome;
		try {
			outcome = await launchScheduled(claim, true);
		} catch (error) {
			request.log.error({ err: error }, "scheduled task launch failed");
			outcome = { status: "failed", reason: "the task could not be started" };
		}
		await scheduledTasks.finishRun(
			context.tenantId,
			claim.run.id,
			outcome,
			now(),
		);
		const runs = await scheduledTasks.listRuns(
			context.tenantId,
			context.userId,
			id,
			5,
		);
		const settled = runs?.find((candidate) => candidate.id === claim.run.id);
		return reply.code(202).send({
			run: scheduledRunView(
				settled ?? { ...claim.run, ...outcome, runId: null },
			),
		});
	});
	app.get("/v1/scheduled-tasks/:id/runs", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		const id = scheduledId(request);
		if (!id) return reply.code(404).send({ error: "scheduled task not found" });
		const { limit, offset } = z
			.object({
				limit: z.coerce.number().int().min(1).max(100).default(20),
				offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
			})
			.parse(request.query);
		const runs = await scheduledTasks.listRuns(
			context.tenantId,
			context.userId,
			id,
			limit,
			offset,
		);
		if (!runs)
			return reply.code(404).send({ error: "scheduled task not found" });
		const total = await scheduledTasks.countRuns?.(context.tenantId, id);
		// How each started run is doing now, from the task's own record.
		return {
			...(typeof total === "number" ? { total } : {}),
			runs: await Promise.all(
				runs.map(async (run) => {
					const remote = run.runId
						? await ownRun(context, run.runId)
						: undefined;
					return {
						...scheduledRunView(run),
						// What it has cost so far while it runs; what it came
						// to once it ended.
						costMicros: costOf(remote) ?? run.costMicros,
						...(remote
							? {
									remote: {
										status: remote.status,
										...(typeof remote.branch === "string"
											? { branch: remote.branch }
											: {}),
										...(typeof remote.error === "string"
											? { error: remote.error }
											: {}),
										...(typeof remote.changed === "boolean"
											? { changed: remote.changed }
											: {}),
										...(typeof remote.mergeRequestUrl === "string"
											? { mergeRequestUrl: remote.mergeRequestUrl }
											: {}),
										...(typeof remote.outputFiles === "number"
											? { outputFiles: remote.outputFiles }
											: {}),
										...(Array.isArray(remote.artifactUrls)
											? {
													artifactUrls: remote.artifactUrls.filter(
														(url: unknown): url is string =>
															typeof url === "string",
													),
												}
											: {}),
									},
								}
							: {}),
					};
				}),
			),
		};
	});
	// The person's app started a waiting run with its own credentials, through
	// the ordinary POST /v1/remote-tasks, and says which task it made.
	app.post(
		"/v1/scheduled-tasks/:id/runs/:runId/started",
		async (request, reply) => {
			const context = requiredAuth(requestAuth, request);
			const refusal = scheduledRefusal(context);
			if (refusal || !scheduledTasks)
				return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
			const params = z
				.object({ id: z.string().uuid(), runId: z.string().uuid() })
				.safeParse(request.params);
			if (!params.success)
				return reply.code(404).send({ error: "run not found" });
			if (
				!(await scheduledTasks.get(
					context.tenantId,
					context.userId,
					params.data.id,
				))
			)
				return reply.code(404).send({ error: "run not found" });
			const { remoteRunId } = z
				.object({ remoteRunId: z.string().min(1).max(200) })
				.parse(request.body);
			// Only the person's own task can be named: a made-up id is refused.
			if (!(await ownRun(context, remoteRunId)))
				return reply.code(400).send({ error: "that task was not found" });
			const run = await scheduledTasks.markStarted(
				context.tenantId,
				context.userId,
				params.data.id,
				params.data.runId,
				remoteRunId,
				now(),
			);
			return { run: scheduledRunView(run) };
		},
	);

	// Stop a scheduled run: a run waiting for the person's computer (or for its
	// retry) is dropped with the reason "Stopped"; a started one has its cloud
	// task cancelled the same way as POST /v1/remote-tasks/:id/cancel.
	app.post(
		"/v1/scheduled-tasks/:id/runs/:runId/cancel",
		async (request, reply) => {
			const context = requiredAuth(requestAuth, request);
			const refusal = scheduledRefusal(context);
			if (refusal || !scheduledTasks)
				return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
			const params = z
				.object({ id: z.string().uuid(), runId: z.string().uuid() })
				.safeParse(request.params);
			if (!params.success)
				return reply.code(404).send({ error: "run not found" });
			const { id, runId } = params.data;
			const run = await scheduledTasks.getRun(
				context.tenantId,
				context.userId,
				id,
				runId,
			);
			if (!run) return reply.code(404).send({ error: "run not found" });
			const audit = (remoteRunId?: string) =>
				auditScheduled(
					context.tenantId,
					context.userId,
					"scheduled-task.run-cancel",
					id,
					{
						scheduledRunId: runId,
						...(remoteRunId ? { runId: remoteRunId } : {}),
					},
				);
			if (run.status === "waiting" || run.retryAt) {
				const stopped = await scheduledTasks.stopRun(
					context.tenantId,
					context.userId,
					id,
					runId,
					now(),
				);
				await audit();
				return reply.code(202).send({ run: scheduledRunView(stopped) });
			}
			const owned =
				run.status === "started" && run.runId
					? await ownRun(context, run.runId)
					: undefined;
			if (!owned)
				return reply.code(409).send({
					error: "this run is not going, so there is nothing to stop",
				});
			const cancelled = await cancelOwnedRemoteTask(context, owned);
			if (!cancelled.ok)
				return reply.code(409).send({ error: cancelled.error });
			await audit(owned.id);
			return reply.code(202).send({ run: scheduledRunView(run) });
		},
	);
	app.post("/v1/scheduled-tasks/:id/webhook", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		const id = scheduledId(request);
		if (!id) return reply.code(404).send({ error: "scheduled task not found" });
		const current = await scheduledTasks.get(
			context.tenantId,
			context.userId,
			id,
		);
		if (!current)
			return reply.code(404).send({ error: "scheduled task not found" });
		const issued = await issueWebhook(context, request, id, current.webhook);
		return reply.code(201).send({
			url: issued.webhook.url,
			token: issued.webhook.token,
			task: scheduledTaskView(issued.task),
		});
	});
	app.delete("/v1/scheduled-tasks/:id/webhook", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const refusal = scheduledRefusal(context);
		if (refusal || !scheduledTasks)
			return reply.code(refusal?.code ?? 503).send({ error: refusal?.error });
		const id = scheduledId(request);
		if (!id) return reply.code(404).send({ error: "scheduled task not found" });
		await removeWebhook(context, id);
		return reply.code(204).send();
	});
	// The webhook itself: no sign-in, the token in the path is the credential.
	// It is limited per address before it gets here (see the onRequest hook),
	// to one run a minute per task, and to one run of a task at a time.
	app.post(
		"/v1/hooks/scheduled/:token",
		{ bodyLimit: WEBHOOK_BODY_LIMIT_BYTES },
		async (request, reply) => {
			if (!scheduledTasks || !remoteLauncher)
				return reply.code(404).send({ error: "not found" });
			const { token } = z
				.object({ token: z.string().min(1).max(200) })
				.parse(request.params);
			const hash = hashHookToken(token);
			const task = await scheduledTasks.findByWebhook(hash);
			if (
				!task ||
				!timingSafeEqual(
					Buffer.from(task.webhookTokenHash, "utf8"),
					Buffer.from(hash, "utf8"),
				)
			)
				return reply.code(404).send({ error: "not found" });
			const body = request.body;
			if (
				task.webhookFilter === "gitlab-merge-request-opened" &&
				!isGitLabMergeRequestOpened(body)
			)
				return reply
					.code(202)
					.send({ ignored: true, reason: "not a merge request being opened" });
			if (!task.enabled)
				return reply.code(409).send({ error: "the task is paused" });
			if (now().getTime() - Date.parse(task.ownerSeenAt) > OWNER_SEEN_WITHIN_MS)
				return reply.code(409).send({
					error:
						"the task's owner has not opened HitchQuill for 30 days, so it does not run",
				});
			const context = ownerContext(
				task.tenantId,
				task.ownerUserId,
				task.ownerTeams,
			);
			const going = await scheduledRunGoing(task, context);
			if (going) return reply.code(409).send({ error: going });
			const claim = await scheduledTasks.webhookRun(
				task.tenantId,
				task.id,
				webhookContext(body),
				now(),
				WEBHOOK_MIN_GAP_MS,
			);
			if (!claim) return reply.code(404).send({ error: "not found" });
			if (claim === "too-soon")
				return reply
					.code(429)
					.header("retry-after", String(WEBHOOK_MIN_GAP_MS / 1000))
					.send({
						error: "this task's webhook started a run less than a minute ago",
					});
			await auditScheduled(
				task.tenantId,
				"service:webhook",
				"scheduled-task.webhook-run",
				task.id,
				{ owner: task.ownerUserId, scheduledRunId: claim.run.id },
			);
			let outcome: ScheduledOutcome;
			try {
				outcome = await launchScheduled(claim, true);
			} catch (error) {
				request.log.error({ err: error }, "scheduled task launch failed");
				outcome = {
					status: "failed",
					reason: "the task could not be started",
					retry: true,
				};
			}
			await scheduledTasks.finishRun(
				task.tenantId,
				claim.run.id,
				outcome,
				now(),
			);
			return reply
				.code(202)
				.send({ runId: claim.run.id, status: outcome.status });
		},
	);

	// ---- asking for a task in Slack ----------------------------------------
	// slack-app.ts has the Slack side; here a request becomes a run of the
	// task as its owner, through the same launch path as the scheduler.
	const slackConfig =
		options.slack?.config === null
			? undefined
			: (options.slack?.config ?? slackConfigFromEnvironment());
	const slackOn = Boolean(slackConfig && scheduledTasks && remoteLauncher);
	/** One answer from the intent model, through the model proxy's upstream. */
	const completeForSlack = async (
		model: string,
		messages: Array<{ role: string; content: string }>,
	): Promise<string> => {
		if (!modelUpstream) throw new Error("no model upstream is configured");
		const response = await (modelUpstream.fetch ?? fetch)(
			`${modelUpstream.baseUrl}/serving-endpoints/${encodeURIComponent(model)}/invocations`,
			{
				method: "POST",
				headers: {
					authorization: await modelUpstream.authorization(),
					"content-type": "application/json",
				},
				body: JSON.stringify({ messages, max_tokens: 400, temperature: 0 }),
				signal: AbortSignal.timeout(20_000),
			},
		);
		if (!response.ok)
			throw new Error(`the intent model returned ${response.status}`);
		return completionText(await response.json());
	};
	/** Starts the task's run for one Slack request, or says why not. */
	const startForSlack = async (input: {
		tenantId: string;
		taskId: string;
		mergeRequest: string;
		requestKey: string;
		slack: NonNullable<ScheduledRun["slack"]>;
	}): Promise<SlackStartOutcome> => {
		if (!scheduledTasks || !remoteLauncher)
			return { status: "refused", reason: "cloud tasks are not enabled" };
		const task = (await scheduledTasks.listSlackAsk(input.tenantId)).find(
			(candidate) => candidate.id === input.taskId,
		);
		if (!task)
			return {
				status: "refused",
				reason: "that task can no longer be asked for",
			};
		if (now().getTime() - Date.parse(task.ownerSeenAt) > OWNER_SEEN_WITHIN_MS)
			return {
				status: "refused",
				reason: "its owner has not opened HitchQuill for 30 days",
			};
		const context = ownerContext(
			task.tenantId,
			task.ownerUserId,
			task.ownerTeams,
		);
		const request = {
			mergeRequest: input.mergeRequest,
			requestKey: input.requestKey,
			slack: input.slack,
		};
		let result = await scheduledTasks.slackRun(
			input.tenantId,
			input.taskId,
			request,
			now(),
		);
		// A started run whose cloud task has ended but is not settled yet no
		// longer counts as going.
		const over: string[] = [];
		while (result.kind === "going" && over.length < 5) {
			const run = result.run;
			if (run.status !== "started" || !run.runId) break;
			const remote = await ownRun(context, run.runId);
			if (remote && isLiveRemoteTask(remote)) break;
			over.push(run.id);
			result = await scheduledTasks.slackRun(
				input.tenantId,
				input.taskId,
				request,
				now(),
				over,
			);
		}
		if (result.kind === "gone")
			return {
				status: "refused",
				reason: "that task can no longer be asked for",
			};
		if (result.kind === "going") return { status: "going" };
		if (result.kind === "duplicate") return { status: "duplicate" };
		const { claim } = result;
		await auditScheduled(
			task.tenantId,
			"service:slack",
			"scheduled-task.slack-run",
			task.id,
			{
				owner: task.ownerUserId,
				scheduledRunId: claim.run.id,
				askedBy: input.slack.askedBy.id,
				askedByName: input.slack.askedBy.name,
				channel: input.slack.channel,
			},
		);
		let outcome: ScheduledOutcome;
		try {
			outcome = await launchScheduled(claim, true);
		} catch (error) {
			app.log.error(
				{ error: error instanceof Error ? error.message : String(error) },
				"scheduled task launch failed",
			);
			outcome = { status: "failed", reason: "the task could not be started" };
		}
		await scheduledTasks.finishRun(task.tenantId, claim.run.id, outcome, now());
		if (outcome.status === "started")
			return { status: "started", runId: outcome.runId };
		if (outcome.status === "waiting")
			return { status: "waiting", reason: outcome.reason };
		return { status: "refused", reason: outcome.reason };
	};
	// ---- HitchQuill in a person's Slack DMs (slack-hub.ts) ------------------
	const slackPolicyFor = async (tenantId: string) =>
		readSlackPolicy(
			await operationalStore.getResource(tenantId, "slack-policy", "default"),
		);
	const slackHubStore: SlackHubStore =
		options.slackHubStore ??
		(usageStore
			? new PostgresSlackHubStore(usageStore.pool)
			: new InMemorySlackHubStore());
	const slackHub = registerSlackHub(app, {
		...(slackConfig
			? {
					client: new SlackClient(slackConfig.botToken, options.slack?.fetch),
				}
			: {}),
		store: slackHubStore,
		policy: slackPolicyFor,
		auth: (request) => requiredAuth(requestAuth, request),
		tasksFor: async (who) =>
			((await scheduledTasks?.list(who.tenantId, who.userId)) ?? [])
				.filter((task) => task.onDemand && task.slackAsk?.enabled)
				.map((task) => ({
					id: task.id,
					name: task.name,
					description: task.slackAsk?.description ?? "",
				})),
		...(slackOn ? { complete: completeForSlack } : {}),
		...(slackConfig ? { intentModel: slackConfig.intentModel } : {}),
		allow: (key, max, windowMs) =>
			limiter.take(key, max, windowMs, now().getTime()).allowed,
		// Asked in Slack while their workspace is stopped: it is started, as
		// opening HitchQuill in the browser would.
		startWorkspace: async (who) => {
			const context = ownerContext(who.tenantId, who.userId, []);
			if (!workspaces.enabledFor(context)) return false;
			const outcome = await workspaces.start(context);
			return outcome.ok;
		},
		now,
		log: app.log,
	});
	onScheduledFailed = async (tenantId, ownerUserId, taskId) => {
		const task = await scheduledTasks
			?.get(tenantId, ownerUserId, taskId)
			.catch(() => undefined);
		if (task)
			await slackHub.scheduledFailed(
				{ tenantId, userId: ownerUserId },
				{ id: task.id, name: task.name },
			);
	};
	app.get("/v1/admin/slack-policy", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const stored = await operationalStore.getResource<Record<string, unknown>>(
			context.tenantId,
			"slack-policy",
			"default",
		);
		return {
			...readSlackPolicy(stored),
			version: Number(stored?.version ?? 0),
			...(stored?.updatedAt ? { updatedAt: stored.updatedAt } : {}),
			...(typeof stored?.updatedBy === "string"
				? { updatedBy: stored.updatedBy }
				: {}),
			configured: {
				bot: Boolean(slackConfig),
				socket: Boolean(slackConfig?.appToken),
			},
			defaults: readSlackPolicy({}),
		};
	});
	app.put("/v1/admin/slack-policy", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const { expectedVersion, ...input } = SlackPolicyInput.parse(request.body);
		const saved = await operationalStore.putResource(
			context.tenantId,
			"slack-policy",
			"default",
			{
				...readSlackPolicy(input),
				updatedBy: context.userId,
				updatedAt: now().toISOString(),
			},
			context.userId,
			expectedVersion,
		);
		return {
			...readSlackPolicy(saved),
			version: Number(saved.version ?? 0),
			updatedAt: saved.updatedAt,
			updatedBy: context.userId,
			configured: {
				bot: Boolean(slackConfig),
				socket: Boolean(slackConfig?.appToken),
			},
			defaults: readSlackPolicy({}),
		};
	});
	const slack = registerSlackRoutes(
		app,
		slackOn && slackConfig
			? {
					hub: slackHub,
					asksAllowed: async () => {
						const policy = await slackPolicyFor(
							slackConfig.tenantId ?? adminTenant,
						);
						return policy.enabled && policy.asks;
					},
					config: slackConfig,
					...(options.slack?.fetch ? { fetch: options.slack.fetch } : {}),
					now,
					log: app.log,
					tasks: async () =>
						(await scheduledTasks?.listSlackAsk(slackConfig.tenantId))?.map(
							(task) => ({
								id: task.id,
								tenantId: task.tenantId,
								name: task.name,
								description: task.slackAsk?.description ?? "",
								channels: task.slackAsk?.channels ?? [],
							}),
						) ?? [],
					start: startForSlack,
					complete: completeForSlack,
					allow: (key, max, windowMs) =>
						limiter.take(key, max, windowMs, now().getTime()).allowed,
				}
			: undefined,
	);
	app.decorate("slackIdle", () => slack.idle());
	app.decorate("slackHubSweep", () => slackHub.sweep());
	// With an app-level token, events come over Socket Mode: no public route.
	if (slackOn && slackConfig?.appToken) {
		const socket = new SlackSocket({
			appToken: slackConfig.appToken,
			onEvent: slack.receiveEvent,
			onAction: slack.receiveAction,
			onCommand: slack.receiveCommand,
			log: app.log,
			...(options.slack?.fetch ? { fetch: options.slack.fetch } : {}),
			...(options.slack?.connect ? { connect: options.slack.connect } : {}),
		});
		app.addHook("onReady", async () => socket.start());
		app.addHook("onClose", async () => socket.stop());
	}
	/** Posts how a Slack-asked run ended into its thread, once. Never throws. */
	answerInSlack = async (tenantId, ownerUserId, run, outcome, remote) => {
		try {
			if (!slack.client || !scheduledTasks || !run.slack) return;
			if (!(await scheduledTasks.markSlackReplied(tenantId, run.id, now())))
				return;
			const task = await scheduledTasks.get(tenantId, ownerUserId, run.taskId);
			let summary = "";
			if (run.runId && outcome === "completed") {
				const page = await runLogs
					.read(tenantId, run.runId, ownerUserId, { tail: true, limit: 40 })
					.catch(() => undefined);
				if (page)
					summary = closingTextFromLog(
						page.chunks.map((chunk) => chunk.text).join(""),
					);
			}
			if (!summary && typeof remote.error === "string") summary = remote.error;
			await slack.client.postMessage({
				channel: run.slack.channel,
				threadTs: run.slack.threadTs,
				text: slackResultText({
					taskName: task?.name ?? "The task",
					mergeRequest: run.mergeRequest,
					outcome,
					summary,
					...(typeof remote.mergeRequestUrl === "string"
						? { mergeRequestUrl: remote.mergeRequestUrl }
						: {}),
					...(Array.isArray(remote.artifactUrls)
						? {
								artifactUrls: remote.artifactUrls.filter(
									(url: unknown): url is string => typeof url === "string",
								),
							}
						: {}),
				}),
			});
		} catch (error) {
			app.log.error(
				{ error: error instanceof Error ? error.message : String(error) },
				"slack result post failed",
			);
		}
	};

	registerModelProxy(app, {
		upstream: modelUpstream,
		personUpstream: async (context) => {
			if (!cloudConnections) return undefined;
			const own = (
				await cloudConnections.list(context.tenantId, context.userId)
			)
				.filter((row) => row.kind === "databricks" && row.status === "active")
				.sort((a, b) =>
					String(b.lastUsedAt ?? b.createdAt).localeCompare(
						String(a.lastUsedAt ?? a.createdAt),
					),
				);
			for (const row of own) {
				const token = await cloudConnections.accessToken(
					context.tenantId,
					row.id,
					{ actor: context.userId, purpose: "workspace" },
				);
				if (token.ok && token.host.startsWith("https://"))
					return {
						baseUrl: token.host.replace(/\/+$/, ""),
						authorization: `Bearer ${token.token}`,
					};
			}
			return undefined;
		},
		context: (request) => requiredAuth(requestAuth, request),
		workspaceRunning: (context) => workspaces.tokenValid(context),
		getRun: (tenantId, runId) => operationalStore.getRun(tenantId, runId),
		addTokens: async ({ tenantId, userId, runId }, tokens) => {
			// Read the total again just before adding to it, so concurrent calls
			// lose as little as possible. The total is a guardrail, not a ledger:
			// the usage store below is the record.
			const run = await operationalStore.getRun(tenantId, runId);
			await operationalStore.appendRunEvent(
				tenantId,
				runId,
				`model-usage:${randomUUID()}`,
				"progress",
				{
					modelTokensUsed: Number(run.modelTokensUsed ?? 0) + tokens,
					updatedAt: now().toISOString(),
				},
				userId,
			);
		},
		...(usageStore
			? {
					recordUsage: async (tenantId, event) => {
						await usageStore.ingest(tenantId, event);
					},
				}
			: {}),
		...(modelControls
			? {
					// Read at most every few seconds per tenant: every model call asks.
					modelControls: async (tenantId) => {
						const cached = modelControlsCache.get(tenantId);
						if (cached && now().getTime() - cached.at < 5_000)
							return cached.controls;
						const record = await modelControls.get(tenantId);
						const controls = {
							disabledGroups: record.disabledGroups,
							disabledModels: record.disabledModels,
						};
						modelControlsCache.set(tenantId, {
							at: now().getTime(),
							controls,
						});
						return controls;
					},
				}
			: {}),
		now,
	});
	app.get("/v1/harnesses", async (request) =>
		operationalStore.listResources(
			requiredAuth(requestAuth, request).tenantId,
			"harness-catalog",
		),
	);
	app.put("/v1/harnesses/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const entry = HarnessCatalogEntry.parse({
			...(request.body as object),
			id,
		});
		return operationalStore.putResource(
			context.tenantId,
			"harness-catalog",
			id,
			entry,
			context.userId,
		);
	});
	app.delete("/v1/harnesses/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const id = z.object({ id: z.string() }).parse(request.params).id;
		return {
			revoked: await operationalStore.deleteResource(
				context.tenantId,
				"harness-catalog",
				id,
				context.userId,
			),
		};
	});
	app.get("/v1/harness-policy", async (request, reply) => {
		const policy = await operationalStore.getResource(
			requiredAuth(requestAuth, request).tenantId,
			"harness-policy",
			"team",
		);
		// Fastify sends an empty 200 for `undefined`, which a browser cannot parse.
		return policy ?? reply.code(404).send({ error: "no harness policy" });
	});
	app.put("/v1/harness-policy", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const policy = HarnessPolicy.parse(request.body);
		return operationalStore.putResource(
			context.tenantId,
			"harness-policy",
			"team",
			policy,
			context.userId,
		);
	});

	app.get("/v1/mcp-servers", async (request) =>
		operationalStore.listResources(
			requiredAuth(requestAuth, request).tenantId,
			"mcp-server",
		),
	);
	app.put("/v1/mcp-servers/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const server = McpServer.parse({ ...(request.body as object), id });
		return operationalStore.putResource(
			context.tenantId,
			"mcp-server",
			id,
			server,
			context.userId,
		);
	});
	app.delete("/v1/mcp-servers/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		return {
			deleted: await operationalStore.deleteResource(
				context.tenantId,
				"mcp-server",
				z.object({ id: z.string() }).parse(request.params).id,
				context.userId,
			),
		};
	});

	app.get("/v1/routing-table", async (request) =>
		loadRoutingTable(requiredAuth(requestAuth, request).tenantId),
	);
	app.put("/v1/routing-table", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const table = RoutingTable.parse(request.body);
		await operationalStore.putResource(
			context.tenantId,
			"routing-table",
			"default",
			table,
			context.userId,
		);
		return table;
	});

	/** What the daemon and extension read after sign-in. */
	app.get("/v1/me/policy", async (request) => {
		const context = requiredAuth(requestAuth, request);
		return {
			edition: context.edition,
			roles: context.roles,
			modelSelection: context.edition === "business" ? "auto" : "user",
			routingTable: await loadRoutingTable(context.tenantId),
			// Suggested memory reads people's own messages from idle chats, so for
			// business users it stays off until an administrator turns it on.
			learnedMemory: readMemoryPolicy(
				await operationalStore.getResource<Record<string, unknown>>(
					context.tenantId,
					"memory-policy",
					"default",
				),
			)[context.edition === "business" ? "business" : "developer"],
		};
	});

	const loadRoutingTable = async (
		tenantId: string,
	): Promise<RoutingTableDocument | null> => {
		const stored = await operationalStore.getResource<
			RoutingTableDocument & { version?: number }
		>(tenantId, "routing-table", "default");
		if (!stored) return null;
		const { version: _version, ...table } = stored;
		return RoutingTable.parse(table);
	};

	/** Business users may only use models the routing table can route to. */
	const assertBusinessModel = async (
		context: AuthContext,
		modelId: string,
		localModel: boolean,
	): Promise<void> => {
		if (context.edition !== "business") return;
		const table = await loadRoutingTable(context.tenantId);
		if (!table) return;
		const families = Object.values(table).flat();
		if (
			!localModel &&
			!families.some((family) => modelMatchesFamilyName(modelId, family))
		)
			throw new StoreError(
				403,
				"business edition uses automatic model routing only",
			);
	};

	// The app reports a daemon crash or failed start: codes only, from the signed-in user.
	app.post("/v1/client-events", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!clientEvents)
			return reply.code(503).send({ error: "event store unavailable" });
		const input = ClientEventInput.parse(request.body);
		await clientEvents.record(context.tenantId, context.userId, {
			...input,
			// The server knows the edition; the client does not get to claim one.
			edition: context.edition,
		});
		return reply.code(202).send({ accepted: true });
	});
	const FeedbackInput = z.object({
		text: z.string().trim().min(1).max(4000),
		appVersion: z.string().max(64).optional(),
		attachments: z
			.array(
				z.object({
					name: z.string().trim().min(1).max(200),
					contentType: z.string().max(100).default("application/octet-stream"),
					base64: z.string().min(1),
				}),
			)
			.max(FEEDBACK_MAX_FILES)
			.optional(),
	});
	app.post(
		"/v1/feedback",
		// Room for the files, which arrive as base64.
		{ bodyLimit: FEEDBACK_BODY_LIMIT_BYTES },
		async (request, reply) => {
			const context = requiredAuth(requestAuth, request);
			const input = FeedbackInput.parse(request.body);
			const id = randomUUID();
			const files: Array<{
				id: string;
				name: string;
				contentType: string;
				sizeBytes: number;
				base64: string;
			}> = [];
			let total = 0;
			for (const file of input.attachments ?? []) {
				const bytes = Buffer.from(file.base64, "base64");
				total += bytes.byteLength;
				if (
					bytes.byteLength === 0 ||
					bytes.byteLength > FEEDBACK_MAX_FILE_BYTES ||
					total > FEEDBACK_MAX_TOTAL_BYTES
				)
					return reply.code(413).send({ error: "attachment too large" });
				files.push({
					id: randomUUID(),
					name: feedbackFileName(file.name),
					contentType: feedbackContentType(file.contentType),
					sizeBytes: bytes.byteLength,
					base64: file.base64,
				});
			}
			for (const file of files)
				await operationalStore.putResource(
					context.tenantId,
					"feedback-attachment",
					file.id,
					{ ...file, feedbackId: id, userId: context.userId },
					context.userId,
				);
			await operationalStore.putResource(
				context.tenantId,
				"feedback",
				id,
				{
					id,
					userId: context.userId,
					...(context.name ? { name: context.name } : {}),
					edition: context.edition,
					text: input.text,
					...(input.appVersion ? { appVersion: input.appVersion } : {}),
					...(files.length
						? {
								attachments: files.map(
									({ id: fileId, name, contentType, sizeBytes }) => ({
										id: fileId,
										name,
										contentType,
										sizeBytes,
									}),
								),
							}
						: {}),
					createdAt: now().toISOString(),
				},
				context.userId,
			);
			return reply.code(202).send({ accepted: true });
		},
	);
	// Admin only (the /v1/admin/ prefix): a file someone attached to feedback.
	app.get("/v1/admin/feedback/attachments/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
		const file = await operationalStore.getResource<{
			name: string;
			contentType: string;
			base64: string;
		}>(context.tenantId, "feedback-attachment", id);
		if (!file) return reply.code(404).send({ error: "not found" });
		return reply
			.header("content-type", file.contentType)
			.header("x-content-type-options", "nosniff")
			.header("cache-control", "private, no-store")
			.header(
				"content-disposition",
				`attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
			)
			.send(Buffer.from(file.base64, "base64"));
	});
	app.get("/v1/admin/feedback", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const items = await operationalStore.listResources<{
			createdAt?: string;
			lastActivityAt?: string;
		}>(context.tenantId, "feedback");
		return {
			feedback: items
				.map(({ version: _version, updatedAt: _updated, ...item }) => item)
				// Newest activity first, so a sender's answer to an old item is seen.
				.sort((a, b) =>
					(b.lastActivityAt ?? b.createdAt ?? "").localeCompare(
						a.lastActivityAt ?? a.createdAt ?? "",
					),
				),
		};
	});
	// Where a piece of feedback stands, and what the team said back. Both live
	// in the feedback document itself; an old document without them is "open".
	const FEEDBACK_STATUSES = [
		"open",
		"in_progress",
		"resolved",
		"wont_fix",
	] as const;
	type FeedbackReply = {
		id: string;
		name?: string;
		/** Who wrote it; a reply saved before senders could answer is the team's. */
		author?: "user" | "team";
		text: string;
		createdAt: string;
	};
	/** The most messages one piece of feedback keeps, so a thread stays small. */
	const FEEDBACK_MAX_REPLIES = 100;
	type FeedbackDoc = {
		id: string;
		userId: string;
		status?: (typeof FEEDBACK_STATUSES)[number];
		replies?: FeedbackReply[];
		createdAt?: string;
		lastActivityAt?: string;
		[key: string]: unknown;
	};
	const FeedbackUpdate = z
		.object({
			status: z.enum(FEEDBACK_STATUSES).optional(),
			reply: z.string().trim().min(1).max(4000).optional(),
		})
		.refine((value) => value.status !== undefined || value.reply !== undefined);
	// Admin only: set the status and/or leave a reply the sender will see.
	app.post("/v1/admin/feedback/:id", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
		const input = FeedbackUpdate.parse(request.body);
		const stored = await operationalStore.getResource<FeedbackDoc>(
			context.tenantId,
			"feedback",
			id,
		);
		if (!stored) return reply.code(404).send({ error: "not found" });
		const { version, updatedAt: _updated, ...doc } = stored;
		const at = now().toISOString();
		const next: FeedbackDoc = {
			...doc,
			status: input.status ?? doc.status ?? "open",
			...(input.status !== undefined && input.status !== (doc.status ?? "open")
				? { statusChangedAt: at }
				: {}),
			replies: [
				...(doc.replies ?? []),
				...(input.reply
					? [
							{
								id: randomUUID(),
								author: "team" as const,
								...(context.name ? { name: context.name } : {}),
								text: input.reply,
								createdAt: at,
							},
						]
					: []),
			],
			lastActivityAt: at,
		};
		await operationalStore.putResource(
			context.tenantId,
			"feedback",
			id,
			next,
			context.userId,
			version,
		);
		return next;
	});
	// The sender adds to their own feedback: more detail, or an answer to the
	// team's reply. Only the sender's own item; anyone else's is "not found".
	// An item the team had closed is open again, since there is more to look at.
	app.post("/v1/feedback/:id/replies", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
		const input = z
			.object({ text: z.string().trim().min(1).max(4000) })
			.parse(request.body);
		const stored = await operationalStore.getResource<FeedbackDoc>(
			context.tenantId,
			"feedback",
			id,
		);
		if (!stored || stored.userId !== context.userId)
			return reply.code(404).send({ error: "not found" });
		const { version, updatedAt: _updated, ...doc } = stored;
		const replies = doc.replies ?? [];
		if (replies.length >= FEEDBACK_MAX_REPLIES)
			return reply.code(409).send({
				error: "this conversation is full; send new feedback instead",
			});
		const at = now().toISOString();
		const status = doc.status ?? "open";
		const reopened = status === "resolved" || status === "wont_fix";
		const next: FeedbackDoc = {
			...doc,
			status: reopened ? "open" : status,
			...(reopened ? { statusChangedAt: at } : {}),
			replies: [
				...replies,
				{
					id: randomUUID(),
					author: "user",
					...(context.name ? { name: context.name } : {}),
					text: input.text,
					createdAt: at,
				},
			],
			lastActivityAt: at,
		};
		await operationalStore.putResource(
			context.tenantId,
			"feedback",
			id,
			next,
			context.userId,
			version,
		);
		return reply.code(202).send({ accepted: true });
	});
	// A person's own feedback with its status and replies; never anyone else's.
	app.get("/v1/feedback/mine", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const items = await operationalStore.listResources<FeedbackDoc>(
			context.tenantId,
			"feedback",
		);
		return {
			feedback: items
				.filter((item) => item.userId === context.userId)
				.map((item) => ({
					id: item.id,
					text: item.text,
					status: item.status ?? "open",
					attachments: item.attachments ?? [],
					replies: (item.replies ?? []).map(
						({ id, name, author, text, createdAt }) => ({
							id,
							name,
							author: author ?? "team",
							text,
							createdAt,
						}),
					),
					createdAt: item.createdAt,
					lastActivityAt: item.lastActivityAt ?? item.createdAt,
				}))
				.sort((a, b) =>
					(b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""),
				),
		};
	});
	app.get("/v1/admin/health", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!clientEvents)
			return reply.code(503).send({ error: "event store unavailable" });
		const query = AdminRangeQuery.parse(request.query);
		const health = await clientEvents.health(
			context.tenantId,
			resolveAdminRange(query, now()),
		);
		const users = (health as { users?: Array<{ userId: string }> }).users;
		return users
			? {
					...(health as object),
					users: await withNames(context.tenantId, users),
				}
			: health;
	});
	app.get("/v1/admin/prices", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!priceAdmin)
			return reply.code(503).send({ error: "usage store unavailable" });
		return { prices: await priceAdmin.list(context.tenantId) };
	});
	app.put("/v1/admin/prices", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!priceAdmin)
			return reply.code(503).send({ error: "usage store unavailable" });
		const input = PriceImport.parse(request.body);
		return priceAdmin.importPrices(
			context.tenantId,
			context.userId,
			input.prices,
			input.mode,
		);
	});

	const AdminRangeQuery = z.object({
		from: z.string().datetime().optional(),
		to: z.string().datetime().optional(),
		sort: z.enum(ADMIN_USER_SORTS).default("cost"),
	});
	const adminReader = (reply: FastifyReply) => {
		if (!adminUsage) {
			void reply.code(503).send({ error: "usage store unavailable" });
			return undefined;
		}
		return adminUsage;
	};
	app.get("/v1/admin/usage/overview", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const reader = adminReader(reply);
		if (!reader) return;
		const query = AdminRangeQuery.parse(request.query);
		return reader.overview(context.tenantId, resolveAdminRange(query, now()));
	});
	app.get("/v1/admin/usage/users", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const reader = adminReader(reply);
		if (!reader) return;
		const query = AdminRangeQuery.parse(request.query);
		const users = (await reader.users(
			context.tenantId,
			resolveAdminRange(query, now()),
			query.sort,
		)) as Array<{ userId: string }>;
		return { users: await withNames(context.tenantId, users) };
	});
	app.get("/v1/admin/usage/users.csv", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const reader = adminReader(reply);
		if (!reader) return;
		const query = AdminRangeQuery.parse(request.query);
		const users = await withNames(
			context.tenantId,
			(await reader.users(
				context.tenantId,
				resolveAdminRange(query, now()),
				query.sort,
			)) as Array<{ userId: string }>,
		);
		return reply
			.header(
				"content-disposition",
				'attachment; filename="hitchquill-usage-by-user.csv"',
			)
			.type("text/csv")
			.send(usersCsv(users as Parameters<typeof usersCsv>[0]));
	});
	app.get("/v1/admin/usage/users/:userId", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const reader = adminReader(reply);
		if (!reader) return;
		const { userId } = z
			.object({ userId: z.string().min(1) })
			.parse(request.params);
		const query = AdminRangeQuery.parse(request.query);
		const detail = (await reader.user(
			context.tenantId,
			userId,
			resolveAdminRange(query, now()),
		)) as object;
		const [named] = await withNames(context.tenantId, [{ userId }]);
		return {
			...detail,
			...(named?.name ? { name: named.name } : {}),
			...(named?.admin ? { admin: true } : {}),
		};
	});
	app.get("/v1/admin/usage/activity", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const reader = adminReader(reply);
		if (!reader) return;
		const query = AdminRangeQuery.extend({
			userId: z.string().min(1).max(200).optional(),
			limit: z.coerce.number().int().positive().max(500).default(200),
		}).parse(request.query);
		const rows = (await reader.activity(
			context.tenantId,
			resolveAdminRange(query, now()),
			{ userId: query.userId, limit: query.limit },
		)) as Array<{ userId: string }>;
		return { activity: await withNames(context.tenantId, rows) };
	});
	app.get("/v1/admin/usage/models", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const reader = adminReader(reply);
		if (!reader) return;
		const query = AdminRangeQuery.parse(request.query);
		return {
			models: await reader.models(
				context.tenantId,
				resolveAdminRange(query, now()),
			),
		};
	});
	app.get("/v1/admin/usage/features", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const reader = adminReader(reply);
		if (!reader) return;
		const query = AdminRangeQuery.parse(request.query);
		return reader.features(context.tenantId, resolveAdminRange(query, now()));
	});

	app.get("/v1/automations", async (request) =>
		operationalStore.listResources(
			requiredAuth(requestAuth, request).tenantId,
			"automation",
		),
	);
	app.put("/v1/automations/:id", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const automation = Automation.parse({ ...(request.body as object), id });
		return operationalStore.putResource(
			context.tenantId,
			"automation",
			id,
			automation,
			context.userId,
		);
	});

	app.post("/v1/automations/:id/dispatch", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const automation = await operationalStore.getResource<
			z.infer<typeof Automation>
		>(context.tenantId, "automation", id);
		if (!automation)
			return reply.code(404).send({ error: "automation not found" });
		if (!automation.enabled)
			return reply.code(409).send({ error: "automation is disabled" });
		const input = z
			.object({
				commandId: z.string().min(1),
				event: z.record(z.string(), z.unknown()).default({}),
			})
			.parse(request.body);
		const appended = await operationalStore.appendOperationalEvent(
			context.tenantId,
			"automation",
			id,
			input.commandId,
			"automation.dispatched",
			{
				automationId: id,
				event: input.event,
				owner: "service-account",
				createdAt: now().toISOString(),
			},
			context.userId,
			"notification",
		);
		return reply.code(appended.duplicate ? 200 : 202).send({
			duplicate: appended.duplicate,
			dispatch: appended.event.payload,
			limitations: [
				"Dispatch is durable; external delivery requires a credentialed integration worker.",
			],
		});
	});

	app.get("/v1/memories", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const query = z
			.object({
				scope: z.enum(["user", "team", "repository", "run"]).optional(),
				scopeId: z.string().optional(),
			})
			.parse(request.query);
		const now = Date.now();
		return (
			await operationalStore.listResources<z.infer<typeof Memory>>(
				context.tenantId,
				"memory",
			)
		).filter(
			(memory) =>
				(!query.scope || memory.scope === query.scope) &&
				(!query.scopeId || memory.scopeId === query.scopeId) &&
				(!memory.expiresAt || new Date(memory.expiresAt).getTime() > now) &&
				memoryVisibleTo(context, memory),
		);
	});
	app.put("/v1/memories/:id", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const memory = Memory.parse({ ...(request.body as object), id });
		return operationalStore.putResource(
			context.tenantId,
			"memory",
			id,
			memory,
			context.userId,
		);
	});
	app.delete("/v1/memories/:id", async (request) => {
		const context = requiredAuth(requestAuth, request);
		return {
			deleted: await operationalStore.deleteResource(
				context.tenantId,
				"memory",
				z.object({ id: z.string() }).parse(request.params).id,
				context.userId,
			),
		};
	});

	app.get("/v1/integrations", async (request) =>
		(
			await operationalStore.listResources<z.infer<typeof Integration>>(
				requiredAuth(requestAuth, request).tenantId,
				"integration",
			)
		).map((integration) => ({
			...integration,
			credentialRef: "[configured reference]",
			liveConnectionTested: false,
		})),
	);
	app.put("/v1/integrations/:id", async (request) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string() }).parse(request.params).id;
		const integration = Integration.parse({ ...(request.body as object), id });
		await operationalStore.putResource(
			context.tenantId,
			"integration",
			id,
			integration,
			context.userId,
		);
		return {
			...integration,
			credentialRef: "[configured reference]",
			liveConnectionTested: false,
		};
	});

	registerScimRoutes(app, operationalStore, (request) =>
		requiredAuth(requestAuth, request),
	);

	const UsageInput = z.object({
		idempotencyKey: z.string().min(1).max(200),
		occurredAt: z.string().datetime(),
		/** Defaults to the caller; the app never needs to know its own object ID. */
		userId: z.string().min(1).optional(),
		teamId: z.string().min(1).optional(),
		projectId: z.string().min(1).optional(),
		chatId: z.string().min(1).optional(),
		sessionId: z.string().min(1).optional(),
		runId: z.string().min(1),
		subagentId: z.string().min(1).optional(),
		toolId: z.string().min(1).optional(),
		modelId: z.string().min(1),
		providerId: z.string().min(1),
		providerRequestId: z.string().min(1).optional(),
		traceId: z.string().min(1).optional(),
		databricksTraceId: z.string().min(1).optional(),
		source: z.enum(["agent", "provider", "databricks", "reconciliation"]),
		localModel: z.boolean().default(false),
		estimatedInputTokens: z.number().int().nonnegative().default(0),
		estimatedOutputTokens: z.number().int().nonnegative().default(0),
		actualInputTokens: z.number().int().nonnegative().optional(),
		actualOutputTokens: z.number().int().nonnegative().optional(),
		cacheReadTokens: z.number().int().nonnegative().default(0),
		cacheWriteTokens: z.number().int().nonnegative().default(0),
		cacheWrite1hTokens: z.number().int().nonnegative().default(0),
		serviceTier: z.string().min(1).max(32).optional(),
		/** What the app priced this call at, in millionths of a dollar. */
		reportedCostMicros: z.number().int().nonnegative().optional(),
		/** "table" when the figure came from the Databricks rate card. */
		reportedCostBasis: z.enum(["table", "list"]).optional(),
		latencyMs: z.number().int().nonnegative().optional(),
		edition: z.enum(["business", "developer"]).optional(),
		taskCategory: z.string().min(1).max(64).optional(),
		autoRouted: z.boolean().optional(),
		escalated: z.boolean().optional(),
		failed: z.boolean().optional(),
		featureKind: z.enum(["tool", "mcp", "skill"]).optional(),
	});
	const GuardrailInput = z.object({
		idempotencyKey: z.string().min(1).max(200),
		runId: z.string().min(1),
		/** Defaults to the caller; the app never needs to know its own object ID. */
		userId: z.string().min(1).optional(),
		teamId: z.string().min(1).optional(),
		projectId: z.string().min(1).optional(),
		providerId: z.string().min(1),
		modelId: z.string().min(1),
		localModel: z.boolean().default(false),
		estimatedInputTokens: z.number().int().nonnegative(),
		estimatedOutputTokens: z.number().int().nonnegative(),
		estimatedCachedInputTokens: z.number().int().nonnegative().default(0),
		reservationSeconds: z.number().int().min(30).max(3600).default(300),
	});
	const HarnessReconciliationInput = z.object({
		idempotencyKey: z.string().min(1).max(200),
		reservationId: z.string().uuid(),
		runId: z.string().min(1),
		userId: z.string().min(1),
		sessionId: z.string().min(1).optional(),
		harnessId: z.string().regex(/^[a-zA-Z0-9._-]+$/),
		harnessVersion: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
		modelId: z.string().min(1),
		traceId: z.string().min(1),
		evidenceDigest: z.string().regex(/^[a-f0-9]{64}$/),
		reportedInputTokens: z.number().int().nonnegative(),
		reportedOutputTokens: z.number().int().nonnegative(),
		actualInputTokens: z.number().int().nonnegative(),
		actualOutputTokens: z.number().int().nonnegative(),
		providerRequestId: z.string().min(1).optional(),
	});
	const BumpInput = z
		.object({
			idempotencyKey: z.string().min(1).max(200),
			scopeType: z.enum([
				"organization",
				"user",
				"team",
				"project",
				"provider",
				"model",
			]),
			scopeId: z.string().min(1),
			amountMicros: z.string().regex(/^[1-9]\d*$/),
			currency: z
				.string()
				.regex(/^[A-Z]{3}$/)
				.default("USD"),
			periodType: z.enum(["daily", "monthly", "custom"]),
			reason: z.string().trim().min(3).max(2_000),
			permanent: z.boolean().default(false),
			effectiveAt: z.string().datetime().optional(),
			expiresAt: z.string().datetime().optional(),
		})
		.strict()
		.superRefine((value, context) => {
			if (value.permanent && value.expiresAt)
				context.addIssue({
					code: "custom",
					message: "permanent requests cannot expire",
				});
			if (
				value.expiresAt &&
				value.effectiveAt &&
				new Date(value.expiresAt) <= new Date(value.effectiveAt)
			)
				context.addIssue({
					code: "custom",
					message: "expiresAt must be after effectiveAt",
				});
		});

	app.post("/v1/usage/preflight", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const parsed = GuardrailInput.parse(request.body);
		const input = { ...parsed, userId: parsed.userId ?? context.userId };
		assertSelfOrOperator(context, input.userId);
		if (
			input.teamId &&
			!context.teams.includes(input.teamId) &&
			!hasRole(context, "operator")
		)
			return reply.code(403).send({ error: "team membership required" });
		if (input.userId === context.userId)
			await assertBusinessModel(context, input.modelId, input.localModel);
		if (input.localModel && !usageStore)
			return { allowed: true, localModel: true, reservedMicros: "0" };
		if (!usageStore)
			return reply.code(503).send({ error: "hosted budget store unavailable" });
		// The edition only applies to the caller's own usage; an operator checking
		// for someone else does not know that person's edition.
		const decision = await usageStore.preflight(
			context.tenantId,
			input,
			input.userId === context.userId ? { edition: context.edition } : {},
		);
		if (!("allowed" in decision) || decision.allowed !== false) return decision;
		return reply.code(429).send(decision);
	});

	// The app reports what a model request really used, replacing the estimate
	// its preflight reserved. Only the caller's own reservation can be settled.
	app.post("/v1/usage/reservations/settle", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const input = z
			.object({
				idempotencyKey: z.string().min(1).max(200),
				providerId: z.string().min(1),
				modelId: z.string().min(1),
				inputTokens: z.number().int().nonnegative(),
				outputTokens: z.number().int().nonnegative(),
				cachedInputTokens: z.number().int().nonnegative().default(0),
				cacheWriteTokens: z.number().int().nonnegative().default(0),
				cacheWrite1hTokens: z.number().int().nonnegative().default(0),
				serviceTier: z.string().min(1).max(32).optional(),
				reportedCostMicros: z.number().int().nonnegative().optional(),
				reportedCostBasis: z.enum(["table", "list"]).optional(),
			})
			.strict()
			.parse(request.body);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.settleReservation(
			context.tenantId,
			context.userId,
			input,
		);
	});

	// Reconciliation, step 1: one small summary per day or month; the answer is
	// the buckets where the server has less than the app.
	app.post("/v1/usage/reconcile", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const body = z
			.object({
				unit: z.enum(["day", "month"]),
				buckets: z
					.array(
						z.object({
							bucket: z.string().regex(/^\d{4}-\d{2}(-\d{2})?$/),
							events: z.number().int().nonnegative(),
							inputTokens: z.number().int().nonnegative(),
							outputTokens: z.number().int().nonnegative(),
						}),
					)
					.max(400),
			})
			.parse(request.body);
		if (!usageStore)
			return reply.code(503).send({ error: "usage store unavailable" });
		return {
			differ: await usageStore.reconcileBuckets(
				context.tenantId,
				context.userId,
				body.unit,
				body.buckets,
			),
		};
	});

	// Reconciliation, step 2: for a differing bucket, which events are missing.
	app.post("/v1/usage/reconcile/keys", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const body = z
			.object({
				events: z
					.array(
						z.object({
							key: z.string().min(1).max(200),
							inputTokens: z.number().int().nonnegative(),
							outputTokens: z.number().int().nonnegative(),
							/** Part of the call's cache writes made with the 1-hour TTL. */
							cacheWrite1hTokens: z.number().int().nonnegative().optional(),
							/** What the app priced the call at, in millionths of a dollar. */
							reportedCostMicros: z.number().int().nonnegative().optional(),
							/** How long the call took, when the app knows. */
							latencyMs: z.number().int().nonnegative().optional(),
						}),
					)
					.max(500),
			})
			.parse(request.body);
		if (!usageStore)
			return reply.code(503).send({ error: "usage store unavailable" });
		return usageStore.reconcile(context.tenantId, context.userId, body.events);
	});

	/** Checks and stores one usage event; shared by the single and batch routes. */
	/** A remote task's pod reports its model usage as the app does, with its
	 * run-scoped token. The server adds each new report to the task's total and
	 * stops the task, through a `stopReason` the worker acts on, once the
	 * task's dollar budget or the person's own usage limit is reached. */
	const meterRemoteTask = async (
		context: AuthContext,
		input: UsageEventInput,
		/** What the usage store priced this report at, in millionths of a
		 * dollar; undefined when nothing could price it. */
		costMicros?: number,
	): Promise<void> => {
		const runId = context.runId;
		if (!runId || input.source === "reconciliation") return;
		const tokens =
			(input.actualInputTokens ?? input.estimatedInputTokens ?? 0) +
			(input.actualOutputTokens ?? input.estimatedOutputTokens ?? 0);
		// Read the total just before adding to it; see the model proxy's note.
		const run = await operationalStore.getRun(context.tenantId, runId);
		const used = Number(run.modelTokensUsed ?? 0) + tokens;
		// The dollar budget, when the person set one. Cost comes from the usage
		// store's own prices, the same ones the usage limits use.
		const spentMicros = Number(run.modelCostMicros ?? 0) + (costMicros ?? 0);
		let stopReason = taskStopReason({
			spentMicros,
			spendBudgetUsd: Number(run.spendBudgetUsd ?? 0),
			unpriced: isUnpriced({
				localModel: input.localModel,
				tokens,
				costMicros,
			}),
			modelId: input.modelId,
		});
		if (!stopReason && usageStore) {
			const decision = (await usageStore
				.preflight(
					context.tenantId,
					{
						idempotencyKey: `remote-task-check:${randomUUID()}`,
						runId,
						userId: context.userId,
						providerId: input.providerId,
						modelId: input.modelId,
						localModel: false,
						estimatedInputTokens: 0,
						estimatedOutputTokens: 0,
						reservationSeconds: 30,
					} as Parameters<typeof usageStore.preflight>[1],
					{
						// Limits differ by edition; tasks are a developer feature.
						edition: context.edition,
					},
				)
				.catch(() => undefined)) as
				| { allowed?: boolean; reason?: string }
				| undefined;
			if (decision?.allowed === false)
				stopReason = `you have reached your usage limit${decision.reason ? ` (${decision.reason.replaceAll("_", " ")})` : ""}`;
		}
		// Keyed on the report's own key: the same call reported again (live,
		// then in the run's final report) is one event, counted once.
		await operationalStore.appendRunEvent(
			context.tenantId,
			runId,
			`model-usage:${input.idempotencyKey}`,
			"progress",
			{
				modelTokensUsed: used,
				modelCostMicros: spentMicros,
				...(stopReason && !run.stopReason ? { stopReason } : {}),
				updatedAt: now().toISOString(),
			},
			context.userId,
		);
	};
	const acceptUsage = async (
		context: AuthContext,
		parsed: z.infer<typeof UsageInput>,
	): Promise<{ status: number; body: object }> => {
		const input = {
			...parsed,
			userId: parsed.userId ?? context.userId,
		} as UsageEventInput;
		assertSelfOrOperator(context, input.userId);
		if (
			input.teamId &&
			!context.teams.includes(input.teamId) &&
			!hasRole(context, "operator")
		)
			return { status: 403, body: { error: "team membership required" } };
		if (input.userId === context.userId) {
			// History being replayed is accounting, not a request to use a model.
			if (input.source !== "reconciliation")
				await assertBusinessModel(context, input.modelId, input.localModel);
			// The server, not the client, decides which edition an event belongs to.
			input.edition = context.edition;
			if (context.edition === "business") input.autoRouted = true;
		}
		// A run's worker reports on the person's behalf: the server knows it is
		// a cloud run, whatever the report says.
		input.cloudRunId = context.runId;
		if (input.localModel && !usageStore)
			return { status: 202, body: { accepted: true, localOnly: true } };
		const meter = (costMicros?: number) =>
			meterRemoteTask(context, input, costMicros).catch((error: unknown) =>
				app.log.error(
					{ err: error, runId: context.runId },
					"remote task usage metering failed",
				),
			);
		if (!usageStore) {
			// Still counted against the task's own budget.
			await meter();
			return { status: 503, body: { error: "usage store unavailable" } };
		}
		const body = await usageStore.ingest(context.tenantId, input);
		// A report the store has seen before (a replayed batch) is not new usage.
		if (!(body as { duplicate?: boolean }).duplicate) {
			const priced = Number((body as { cost_micros?: unknown }).cost_micros);
			await meter(Number.isFinite(priced) ? priced : undefined);
		}
		return { status: 202, body };
	};

	app.post("/v1/usage/events", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const result = await acceptUsage(context, UsageInput.parse(request.body));
		return reply.code(result.status).send(result.body);
	});

	// Up to 100 events in one request, so catching up costs a handful of calls.
	app.post("/v1/usage/events/batch", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const body = z
			.object({ events: z.array(UsageInput).min(1).max(100) })
			.parse(request.body);
		let accepted = 0;
		let failed = 0;
		for (const event of body.events) {
			try {
				const result = await acceptUsage(context, event);
				if (result.status === 202) accepted++;
				else failed++;
			} catch {
				failed++;
			}
		}
		return reply.code(202).send({ accepted, failed });
	});

	app.post("/v1/usage/harness-reconcile", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!usageStore)
			return reply.code(503).send({ error: "usage store unavailable" });
		const input = HarnessReconciliationInput.parse(
			request.body,
		) as HarnessUsageReconciliationInput;
		assertSelfOrOperator(context, input.userId);
		const result = (await usageStore.reconcileHarnessUsage(
			context.tenantId,
			input,
		)) as { fraud_suspected?: boolean; overage?: boolean };
		return reply
			.code(result.fraud_suspected || result.overage ? 409 : 200)
			.send(result);
	});

	app.get("/v1/usage/dashboard", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!usageStore)
			return reply.code(503).send({ error: "usage store unavailable" });
		const query = request.query as { userId?: string; self?: string };
		const requestedUser = dashboardRequestedUser(context.userId, query);
		if (requestedUser) assertSelfOrOperator(context, requestedUser);
		const { days, since } = z
			.object({
				days: z.coerce.number().int().min(1).max(366).optional(),
				// The asker's own month start: every page's "this month" is the
				// same month, the person's, not UTC's.
				since: z.string().datetime({ offset: true }).optional(),
			})
			.parse(request.query);
		return usageStore.dashboard(
			context.tenantId,
			hasRole(context, "operator") ? requestedUser : context.userId,
			days,
			since,
		);
	});

	// A person's own model calls, newest first: when, which model, tokens and
	// cost. Only theirs, whatever the query says; counts and identifiers only.
	app.get("/v1/usage/activity", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!adminUsage)
			return reply.code(503).send({ error: "usage store unavailable" });
		const query = AdminRangeQuery.pick({ from: true, to: true })
			.extend({
				limit: z.coerce.number().int().positive().max(200).default(50),
			})
			.parse(request.query);
		return {
			activity: await adminUsage.activity(
				context.tenantId,
				resolveAdminRange(query, now()),
				{ userId: context.userId, limit: query.limit },
			),
		};
	});

	app.get("/v1/usage/export.csv", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "operator"))
			return reply.code(403).send({ error: "operator role required" });
		if (!usageStore)
			return reply.code(503).send({ error: "usage store unavailable" });
		return reply
			.header(
				"content-disposition",
				'attachment; filename="hitchquill-usage.csv"',
			)
			.type("text/csv")
			.send(await usageStore.csv(context.tenantId));
	});

	app.put("/v1/budget-policies", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const input = z
			.object({
				id: z.string().uuid().optional(),
				scopeType: z.enum([
					"organization",
					"user",
					"team",
					"project",
					"provider",
					"model",
				]),
				scopeId: z.string().min(1),
				periodType: z.enum(["daily", "monthly", "custom"]),
				timezone: z.string().min(1).default("UTC"),
				periodStart: z.string().datetime().optional(),
				periodEnd: z.string().datetime().optional(),
				softLimitMicros: z.string().regex(/^\d+$/).optional(),
				hardLimitMicros: z.string().regex(/^\d+$/).optional(),
				perRunLimitMicros: z.string().regex(/^\d+$/).optional(),
				requestsPerMinute: z.number().int().positive().optional(),
				maxConcurrency: z.number().int().positive().optional(),
				approvedModels: z.array(z.string().min(1)).default([]),
				blockLocalModels: z.boolean().default(false),
				enabled: z.boolean().default(true),
				expectedVersion: z.number().int().positive().optional(),
			})
			.refine(
				(value) =>
					value.periodType !== "custom" ||
					Boolean(value.periodStart && value.periodEnd),
				"custom period requires start and end",
			)
			.parse(request.body);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.upsertPolicy(context.tenantId, context.userId, input);
	});

	// The rate rows every signed-in app prices with when it has no rate card of
	// its own, so a chat's cost, the Library and this server's usage agree.
	app.get("/v1/prices", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!priceAdmin)
			return reply.code(503).send({ error: "usage store unavailable" });
		return { prices: await priceAdmin.list(context.tenantId) };
	});

	app.post("/v1/prices", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const money = z.string().regex(/^\d+$/);
		const input = z
			.object({
				providerId: z.string().min(1),
				modelId: z.string().min(1),
				currency: z
					.string()
					.regex(/^[A-Z]{3}$/)
					.default("USD"),
				inputMicrosPerMillion: money,
				outputMicrosPerMillion: money,
				cacheReadMicrosPerMillion: money.default("0"),
				cacheWriteMicrosPerMillion: money.default("0"),
				effectiveAt: z.string().datetime(),
				expiresAt: z.string().datetime().optional(),
			})
			.parse(request.body);
		if (!usageStore)
			return reply.code(503).send({ error: "pricing store unavailable" });
		return reply
			.code(201)
			.send(await usageStore.addPrice(context.tenantId, context.userId, input));
	});

	app.post("/v1/budget-bumps", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const input = BumpInput.parse(request.body);
		assertBudgetScopeAccess(context, input.scopeType, input.scopeId);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		// Someone asking for more of their own usage (the CLI, an older client)
		// gets the same rules as the app: an offered amount, enough used already,
		// the edition's auto-approve line, and the end of the month.
		if (input.scopeType === "user" && input.scopeId === context.userId) {
			const result = await usageStore.requestUsageIncrease(
				context.tenantId,
				context.userId,
				context.edition,
				{
					idempotencyKey: input.idempotencyKey,
					amountMicros: input.amountMicros,
					reason: input.reason,
				},
				budgetWorkflow.requiredStages,
			);
			return reply.code(result.status).send(result.body);
		}
		const policy: BudgetBumpPolicyDecision = {
			requiredStages: budgetWorkflow.requiredStages,
			autoApproval: matchAutoApprovalRule(input, budgetWorkflow, now()),
		};
		const result = (await usageStore.requestBump(
			context.tenantId,
			context.userId,
			input as BudgetBumpInput,
			policy,
		)) as { id?: string };
		return reply.code(201).send(result);
	});

	app.get("/v1/budget-bumps/mine", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return {
			requests: await usageStore.listRequesterBumps(
				context.tenantId,
				context.userId,
			),
		};
	});

	app.get("/v1/budget-bumps", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		if (!isConfiguredBudgetApprover(context.userId))
			return reply.code(403).send({ error: "configured approver required" });
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		const query = z
			.object({ status: z.enum(["pending", "all"]).default("pending") })
			.parse(request.query);
		return {
			requests: await usageStore.listBumpQueue(context.tenantId, query.status),
		};
	});

	app.post("/v1/budget-bumps/:id/actions", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const id = z.object({ id: z.string().uuid() }).parse(request.params).id;
		const input = z
			.object({
				action: z.enum(["approve", "deny", "comment", "cancel"]),
				comment: z.string().trim().max(2_000).optional(),
				expectedVersion: z.number().int().positive(),
			})
			.parse(request.body);
		if (
			["approve", "deny"].includes(input.action) &&
			!hasRole(context, "admin")
		)
			return reply.code(403).send({ error: "admin role required" });
		if (
			["approve", "deny"].includes(input.action) &&
			!isConfiguredBudgetApprover(context.userId)
		)
			return reply.code(403).send({ error: "configured approver required" });
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.actOnBump(
			context.tenantId,
			id,
			context.userId,
			input.action,
			input.comment,
			input.expectedVersion,
			process.env.HITCHQUILL_BUDGET_ALLOW_SELF_APPROVAL === "true",
			hasRole(context, "admin"),
		);
	});

	// ---- usage limits by edition ----------------------------------------
	// The person's edition comes from their Azure group (context.edition).

	app.get("/v1/budget/status", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.budgetStatus(
			context.tenantId,
			context.userId,
			context.edition,
		);
	});

	app.post("/v1/budget/alerts/:level/dismiss", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { level } = z
			.object({ level: z.coerce.number().int().min(1).max(100) })
			.parse(request.params);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.dismissBudgetAlert(
			context.tenantId,
			context.userId,
			context.edition,
			level,
		);
	});

	app.post("/v1/budget/requests", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const input = UsageRequestInput.parse(request.body);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		const result = await usageStore.requestUsageIncrease(
			context.tenantId,
			context.userId,
			context.edition,
			input,
			budgetWorkflow.requiredStages,
		);
		return reply.code(result.status).send(result.body);
	});

	// A person withdraws their own pending request. Narrower than the generic
	// action route, so the app's client token can be allowed to call it.
	app.post("/v1/budget/requests/:id/cancel", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
		const { expectedVersion } = z
			.object({ expectedVersion: z.number().int().positive() })
			.strict()
			.parse(request.body);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.actOnBump(
			context.tenantId,
			id,
			context.userId,
			"cancel",
			undefined,
			expectedVersion,
			false,
			false,
		);
	});

	// A person's own monthly limit: read it, set it, or put them back on their
	// edition's. Admin only (also by path prefix). Only the limit is changed.
	const defaultEdition: "business" | "developer" =
		process.env.HITCHQUILL_DEFAULT_EDITION === "business"
			? "business"
			: "developer";
	app.get("/v1/admin/usage-limits/people", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return { people: await usageStore.listPersonLimits(context.tenantId) };
	});
	app.get("/v1/admin/usage-limits/people/:userId", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const { userId } = z
			.object({ userId: z.string().min(1).max(200) })
			.parse(request.params);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.personLimit(context.tenantId, userId, defaultEdition);
	});
	app.put("/v1/admin/usage-limits/people/:userId", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const { userId } = z
			.object({ userId: z.string().min(1).max(200) })
			.parse(request.params);
		const input = z
			.object({
				// Whole micros, above zero, and no more than $1,000,000 a month; null
				// puts the person back on their edition's limit.
				limitMicros: z
					.string()
					.regex(/^[1-9]\d{0,12}$/)
					.nullable(),
				expectedVersion: z.number().int().min(0).optional(),
			})
			.strict()
			.parse(request.body);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.setPersonLimit(
			context.tenantId,
			context.userId,
			userId,
			defaultEdition,
			input.limitMicros,
			input.expectedVersion,
		);
	});

	app.get("/v1/admin/usage-limits", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.getUsageLimits(context.tenantId);
	});

	app.put("/v1/admin/usage-limits", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const input = UsageLimitsInput.parse(request.body);
		if (!usageStore)
			return reply.code(503).send({ error: "budget store unavailable" });
		return usageStore.putUsageLimits(context.tenantId, context.userId, input);
	});

	// Admins added by email on the admin site. Admins named by the identity
	// provider or the server's settings stay admins whatever is saved here.
	app.get("/v1/admin/admins", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		if (!adminUsers)
			return reply.code(503).send({ error: "admin list unavailable" });
		const record = await adminUsers.get(context.tenantId);
		return { ...record, configured: auth.configuredAdmins() };
	});

	app.put("/v1/admin/admins", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const input = AdminUsersInput.parse(request.body);
		if (!adminUsers)
			return reply.code(503).send({ error: "admin list unavailable" });
		// Taking yourself off the list is the one slip that can lock an admin out
		// when this list is how they got the role.
		const mine = identitiesOf(context.userId, context.claims ?? {});
		const before = await adminUsers.get(context.tenantId);
		const removedSelf = before.emails.some(
			(email) => mine.includes(email) && !input.emails.includes(email),
		);
		if (removedSelf)
			return reply.code(400).send({
				error: "You cannot remove your own email. Ask another admin to do it.",
			});
		const saved = await adminUsers.put(context.tenantId, context.userId, input);
		addedAdmins = new Set(saved.emails);
		return { ...saved, configured: auth.configuredAdmins() };
	});

	// People made developers by hand: they get the developer edition whatever
	// their Entra groups say. Admin only, like the admin list.
	app.get("/v1/admin/developers", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		if (!developerOverrides)
			return reply.code(503).send({ error: "developer list unavailable" });
		return developerOverrides.get(context.tenantId);
	});

	app.put("/v1/admin/developers", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const input = DeveloperOverridesInput.parse(request.body);
		if (!developerOverrides)
			return reply.code(503).send({ error: "developer list unavailable" });
		const saved = await developerOverrides.put(
			context.tenantId,
			context.userId,
			input,
		);
		developerEmails = new Set(saved.emails);
		return saved;
	});

	// Which models people may use. Anyone signed in reads the (small) setting so
	// their app can hide and refuse what is switched off; only an admin sees the
	// list of models in use or changes it.
	app.get("/v1/model-controls", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!modelControls)
			return reply.code(503).send({ error: "model controls unavailable" });
		const record = await modelControls.get(context.tenantId);
		reply.header("cache-control", "private, max-age=60");
		return {
			disabledGroups: record.disabledGroups,
			disabledModels: record.disabledModels,
			version: record.version,
			updatedAt: record.updatedAt,
		};
	});

	app.get("/v1/admin/model-controls", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		if (!modelControls)
			return reply.code(503).send({ error: "model controls unavailable" });
		const [record, catalog] = await Promise.all([
			modelControls.get(context.tenantId),
			modelControls.catalog(context.tenantId),
		]);
		return { ...record, groups: modelGroupsForAdmin(), catalog };
	});

	// What an admin decides about commands in cloud-task pods, for everyone. Read
	// when a task starts (below), so a change applies to the next task.
	const loadRemoteTaskPolicy = async (tenantId: string) =>
		operationalStore.getResource<Record<string, unknown>>(
			tenantId,
			"remote-task-policy",
			"default",
		);
	app.get("/v1/admin/remote-task-policy", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const stored = await loadRemoteTaskPolicy(context.tenantId);
		return {
			...readRemoteTaskPolicy(stored),
			version: Number(stored?.version ?? 0),
			...(stored?.updatedAt ? { updatedAt: stored.updatedAt } : {}),
			...(typeof stored?.updatedBy === "string"
				? { updatedBy: stored.updatedBy }
				: {}),
			// What "use the deployment's setting" means right now.
			deploymentAllowsCommands:
				remoteLauncher?.commandsAllowedByDeployment() === true,
			remoteTasksEnabled: remoteLauncher !== undefined,
		};
	});

	app.put("/v1/admin/remote-task-policy", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const { expectedVersion, ...input } = RemoteTaskPolicyInput.parse(
			request.body,
		);
		const saved = await operationalStore.putResource(
			context.tenantId,
			"remote-task-policy",
			"default",
			{
				commands: input.commands,
				programs: cleanPrograms(input.programs),
				...(input.logRetentionDays !== undefined
					? { logRetentionDays: input.logRetentionDays }
					: {}),
				updatedBy: context.userId,
				updatedAt: now().toISOString(),
			},
			context.userId,
			expectedVersion,
		);
		return {
			...readRemoteTaskPolicy(saved),
			version: Number(saved.version ?? 0),
		};
	});

	// Whether HitchQuill may suggest memory, per edition. Read when the app reads
	// its policy, so a change applies at the next sign-in or refresh.
	app.get("/v1/admin/memory-policy", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const stored = await operationalStore.getResource<Record<string, unknown>>(
			context.tenantId,
			"memory-policy",
			"default",
		);
		return {
			...readMemoryPolicy(stored),
			version: Number(stored?.version ?? 0),
			...(stored?.updatedAt ? { updatedAt: stored.updatedAt } : {}),
			...(typeof stored?.updatedBy === "string"
				? { updatedBy: stored.updatedBy }
				: {}),
			defaults: defaultMemoryPolicy(),
		};
	});

	app.put("/v1/admin/memory-policy", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const { expectedVersion, ...input } = MemoryPolicyInput.parse(request.body);
		const saved = await operationalStore.putResource(
			context.tenantId,
			"memory-policy",
			"default",
			{
				developer: input.developer,
				business: input.business,
				updatedBy: context.userId,
				updatedAt: now().toISOString(),
			},
			context.userId,
			expectedVersion,
		);
		return {
			...readMemoryPolicy(saved),
			version: Number(saved.version ?? 0),
			defaults: defaultMemoryPolicy(),
		};
	});

	app.put("/v1/admin/model-controls", async (request, reply) => {
		const context = requiredAuth(requestAuth, request);
		if (!hasRole(context, "admin"))
			return reply.code(403).send({ error: "admin role required" });
		const input = ModelControlsInput.parse(request.body);
		if (!modelControls)
			return reply.code(503).send({ error: "model controls unavailable" });
		const saved = await modelControls.put(
			context.tenantId,
			context.userId,
			input,
		);
		// The proxy's read cache must not keep serving the old list.
		modelControlsCache.delete(context.tenantId);
		return saved;
	});

	/** A signed update file from the 60s cache or the package registry: a
	 * channel's manifest (`stable.json`), one kept release's manifest
	 * (`archive-<version>.json`), or a channel's list of kept releases
	 * (`index-<channel>.json`). A manifest's asset URLs must already be this
	 * proxy's: rewriting a signed file would break its signature. */
	const publishedFile = async (
		name: string,
		host: string,
		kind: "manifest" | "list",
	): Promise<
		{ body: string; etag: string } | { status: number; error: string }
	> => {
		const cached = updateCache.get(name);
		if (cached && cached.expiresAt > now().getTime()) return cached;
		const source = updateFileUrl(updateConfig, name);
		const response = await updateFetch(source, {
			headers: updateHeaders(updateConfig.serviceToken),
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok)
			return {
				status: response.status === 404 ? 404 : 502,
				error: "update manifest unavailable",
			};
		const upstream = (await response.json()) as {
			version?: string;
			versions?: unknown;
			artifacts?: Array<{ name?: string; url?: string }>;
		};
		if (kind === "list") {
			if (!Array.isArray(upstream.versions))
				return { status: 502, error: "invalid version list" };
			const body = JSON.stringify(upstream);
			const etag = `"${createHash("sha256").update(body).digest("hex")}"`;
			const entry = { body, etag, expiresAt: now().getTime() + 60_000 };
			updateCache.set(name, entry);
			return entry;
		}
		if (
			typeof upstream.version !== "string" ||
			!Array.isArray(upstream.artifacts)
		)
			return { status: 502, error: "invalid update manifest" };
		const manifest = {
			...upstream,
			artifacts: upstream.artifacts.map((artifact) => ({
				...artifact,
				url: `${host}/v1/updates/assets/${encodeURIComponent(upstream.version ?? "")}/${encodeURIComponent(artifact.name ?? "")}`,
			})),
		};
		// Rewriting a signed manifest would invalidate its signature. Private mode
		// therefore requires manifests generated with this proxy URL as base-url.
		const body = JSON.stringify(
			updateConfig.staticBaseUrl || updateConfig.githubRepo
				? upstream
				: assertProxyUrls(upstream, manifest),
		);
		const etag = `"${createHash("sha256").update(body).digest("hex")}"`;
		const entry = { body, etag, expiresAt: now().getTime() + 60_000 };
		updateCache.set(name, entry);
		return entry;
	};
	const channelManifest = (
		channel: "stable" | "beta" | "nightly",
		host: string,
	) => publishedFile(`${channel}.json`, host, "manifest");
	// In production the public address is configured (or is the sign-in
	// redirect's origin); the Host header is never trusted there, because
	// `/install` writes this value into a shell script.
	const configuredPublicBase =
		updateConfig.publicBaseUrl?.replace(/\/+$/, "") ??
		(process.env.NODE_ENV === "production"
			? originOf(process.env.HITCHQUILL_OIDC_REDIRECT_URI)
			: undefined);
	const publicHost = (request: FastifyRequest) => {
		if (configuredPublicBase) return configuredPublicBase;
		if (process.env.NODE_ENV === "production")
			throw new Error("public base URL is not configured");
		const host = request.headers.host ?? request.hostname;
		if (!/^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(host))
			throw new StoreError(400, "invalid host");
		return `${request.protocol}://${host}`;
	};

	app.get("/v1/updates/:channel", async (request, reply) => {
		const channel = z
			.object({ channel: z.enum(["stable", "beta", "nightly"]) })
			.parse(request.params).channel;
		const result = await channelManifest(channel, publicHost(request));
		if ("error" in result)
			return reply.code(result.status).send({ error: result.error });
		if (request.headers["if-none-match"] === result.etag)
			return reply.code(304).send();
		return reply
			.header("etag", result.etag)
			.header("cache-control", "private, max-age=60, must-revalidate")
			.type("application/json")
			.send(result.body);
	});

	// The releases a person can choose to install: the signed list, and one
	// release's signed manifest. Same public, cached, proxied-asset rules as the
	// channel manifest above.
	const sendPublished = async (
		request: FastifyRequest,
		reply: FastifyReply,
		name: string,
		kind: "manifest" | "list",
	) => {
		const result = await publishedFile(name, publicHost(request), kind);
		if ("error" in result)
			return reply.code(result.status).send({ error: result.error });
		if (request.headers["if-none-match"] === result.etag)
			return reply.code(304).send();
		return reply
			.header("etag", result.etag)
			.header("cache-control", "private, max-age=60, must-revalidate")
			.type("application/json")
			.send(result.body);
	};
	const channelOf = z.enum(["stable", "beta", "nightly"]);
	app.get("/v1/updates/:channel/versions", async (request, reply) => {
		const { channel } = z.object({ channel: channelOf }).parse(request.params);
		return sendPublished(request, reply, `index-${channel}.json`, "list");
	});
	app.get("/v1/updates/:channel/versions/:version", async (request, reply) => {
		const { version } = z
			.object({
				channel: channelOf,
				version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
			})
			.parse(request.params);
		return sendPublished(request, reply, `archive-${version}.json`, "manifest");
	});

	// `curl -fsSL <host>/install | bash`: installs or updates HitchQuill Code on
	// a Mac from the stable channel.
	app.get("/install", async (request, reply) =>
		reply
			.header("cache-control", "no-cache")
			.type("text/x-shellscript; charset=utf-8")
			.send(macInstallScript(publicHost(request))),
	);

	// The HitchQuill app's channel, its list of versions and one kept version:
	// the same signed files as HitchQuill Code's, named with an \`app-\` prefix
	// (scripts/update-metadata.mjs), so neither app is offered the other.
	app.get("/v1/updates/app/:channel", async (request, reply) => {
		const { channel } = z.object({ channel: channelOf }).parse(request.params);
		return sendPublished(request, reply, `app-${channel}.json`, "manifest");
	});
	app.get("/v1/updates/app/:channel/versions", async (request, reply) => {
		const { channel } = z.object({ channel: channelOf }).parse(request.params);
		return sendPublished(request, reply, `app-index-${channel}.json`, "list");
	});
	app.get(
		"/v1/updates/app/:channel/versions/:version",
		async (request, reply) => {
			const { version } = z
				.object({
					channel: channelOf,
					version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
				})
				.parse(request.params);
			return sendPublished(
				request,
				reply,
				`app-archive-${version}.json`,
				"manifest",
			);
		},
	);
	// \`curl -fsSL <host>/install-app | bash\`: the HitchQuill app.
	app.get("/install-app", async (request, reply) =>
		reply
			.header("cache-control", "no-cache")
			.type("text/x-shellscript; charset=utf-8")
			.send(macAppInstallScript(publicHost(request))),
	);
	// The HitchQuill app's latest stable Mac build for this CPU.
	app.get("/download/macos-app", async (request, reply) => {
		const { arch } = z
			.object({ arch: z.enum(["arm64", "x64"]).default("arm64") })
			.parse(request.query);
		const result = await publishedFile(
			"app-stable.json",
			publicHost(request),
			"manifest",
		);
		if ("error" in result)
			return reply.code(result.status).send({ error: result.error });
		const manifest = JSON.parse(result.body) as {
			artifacts?: Array<{
				component?: string;
				platform?: string;
				architecture?: string;
				url?: string;
			}>;
		};
		const build = manifest.artifacts?.find(
			(artifact) =>
				artifact.component === "hitchquill-app" &&
				artifact.platform === "darwin" &&
				artifact.architecture === arch,
		);
		if (!build?.url)
			return reply
				.code(404)
				.send({ error: `no HitchQuill app build for a Mac ${arch} yet` });
		return reply.redirect(build.url, 302);
	});

	// The latest stable Mac build for this CPU (?arch=arm64|x64).
	app.get("/download/macos", async (request, reply) => {
		const { arch } = z
			.object({ arch: z.enum(["arm64", "x64"]).default("arm64") })
			.parse(request.query);
		const result = await channelManifest("stable", publicHost(request));
		if ("error" in result)
			return reply.code(result.status).send({ error: result.error });
		const manifest = JSON.parse(result.body) as {
			artifacts?: Array<{
				component?: string;
				platform?: string;
				architecture?: string;
				url?: string;
			}>;
		};
		const build = manifest.artifacts?.find(
			(artifact) =>
				artifact.component === "hitchquill-code" &&
				artifact.platform === "darwin" &&
				artifact.architecture === arch,
		);
		if (!build?.url)
			return reply
				.code(404)
				.send({ error: `no Mac ${arch} build is published yet` });
		return reply.redirect(build.url, 302);
	});

	app.get("/v1/updates/assets/:version/:name", async (request, reply) => {
		const { version, name } = z
			.object({
				version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
				name: z.string().regex(/^[A-Za-z0-9._-]+$/),
			})
			.parse(request.params);
		// A published asset never changes, so a client that has it already asks
		// with its etag and costs nothing.
		const etag = `"${version}/${name}"`;
		if (request.headers["if-none-match"] === etag)
			return reply
				.code(304)
				.header("etag", etag)
				.header("cache-control", "private, max-age=31536000, immutable")
				.send();
		// Builds are large: stream them (never hold one in memory) and bound how
		// many are in flight at once.
		if (activeAssetDownloads >= maxAssetDownloads)
			return reply
				.code(503)
				.header("retry-after", "5")
				.send({ error: "too many downloads in progress; try again shortly" });
		activeAssetDownloads += 1;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			activeAssetDownloads -= 1;
		};
		const aborted = new AbortController();
		const timeout = setTimeout(() => aborted.abort(), 10 * 60_000);
		const finish = () => {
			clearTimeout(timeout);
			release();
		};
		reply.raw.once("close", () => {
			aborted.abort();
			finish();
		});
		try {
			const source = updateAssetUrl(updateConfig, version, name);
			// A client may resume a download that dropped part way.
			const range = request.headers.range;
			const response = await updateFetch(source, {
				headers: {
					...updateHeaders(updateConfig.serviceToken),
					...(typeof range === "string" && /^bytes=\d*-\d*$/.test(range)
						? { range }
						: {}),
				},
				signal: aborted.signal,
			});
			if (!response.ok || !response.body) {
				finish();
				return reply
					.code(
						response.status === 404 ? 404 : response.status === 416 ? 416 : 502,
					)
					.send({ error: "update artifact unavailable" });
			}
			const length = response.headers.get("content-length");
			reply
				.code(response.status === 206 ? 206 : 200)
				.header("cache-control", "private, max-age=31536000, immutable")
				.header("accept-ranges", "bytes")
				.header("etag", etag)
				.type("application/octet-stream");
			const contentRange = response.headers.get("content-range");
			if (contentRange) reply.header("content-range", contentRange);
			if (length) reply.header("content-length", length);
			return reply.send(
				Readable.fromWeb(response.body as unknown as WebReadableStream),
			);
		} catch (error) {
			finish();
			throw error;
		}
	});

	return app;
}

/** Same normalisation as core's family match, without loading core's native deps. */
function modelMatchesFamilyName(model: string, family: string): boolean {
	const normalize = (value: string) =>
		value.toLowerCase().replace(/[^a-z0-9]+/g, "");
	const wanted = normalize(family);
	return wanted.length > 0 && normalize(model).includes(wanted);
}

function originOf(value?: string): string | undefined {
	if (!value) return undefined;
	try {
		return new URL(value).origin;
	} catch {
		return undefined;
	}
}

function updateHeaders(serviceToken?: string): Record<string, string> {
	return serviceToken ? { "PRIVATE-TOKEN": serviceToken } : {};
}

/** The project is a numeric id or a path. A path configured already encoded
 * (`group%2Fproject`) must not be encoded a second time, which GitLab answers
 * with "Project Not Found". */
function projectPath(projectId: string): string {
	let plain = projectId;
	try {
		plain = decodeURIComponent(projectId);
	} catch {
		// Not valid percent-encoding: use it as written.
	}
	return encodeURIComponent(plain);
}

/** Where a signed update file (`stable.json`, `archive-1.1.0.json`,
 * `index-stable.json`) is published. */
function updateFileUrl(
	config: {
		gitlabApiUrl: string;
		projectId: string;
		packageName?: string;
		staticBaseUrl?: string;
		githubRepo?: string;
	},
	name: string,
): string {
	if (config.staticBaseUrl)
		return `${config.staticBaseUrl.replace(/\/+$/, "")}/${name}`;
	// Channel files live on one release tagged `channels`, replaced at each
	// release; every version's files live on its own `v<version>` release.
	if (config.githubRepo)
		return `${githubReleases(config.githubRepo)}/download/channels/${encodeURIComponent(name)}`;
	if (!config.gitlabApiUrl || !config.projectId)
		throw new Error("private update proxy is not configured");
	return `${config.gitlabApiUrl.replace(/\/+$/, "")}/projects/${projectPath(config.projectId)}/packages/generic/${encodeURIComponent(config.packageName ?? "hitchquill")}/channels/${name}`;
}

function updateAssetUrl(
	config: {
		gitlabApiUrl: string;
		projectId: string;
		packageName?: string;
		staticBaseUrl?: string;
		githubRepo?: string;
	},
	version: string,
	name: string,
): string {
	if (config.staticBaseUrl)
		return `${config.staticBaseUrl.replace(/\/+$/, "")}/${encodeURIComponent(version)}/${encodeURIComponent(name)}`;
	if (config.githubRepo) {
		const tag = version.startsWith("v") ? version : `v${version}`;
		return `${githubReleases(config.githubRepo)}/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
	}
	if (!config.gitlabApiUrl || !config.projectId)
		throw new Error("private update proxy is not configured");
	return `${config.gitlabApiUrl.replace(/\/+$/, "")}/projects/${projectPath(config.projectId)}/packages/generic/${encodeURIComponent(config.packageName ?? "hitchquill")}/${encodeURIComponent(version)}/${encodeURIComponent(name)}`;
}

function githubReleases(repo: string): string {
	const trimmed = repo.trim().replace(/^\/+|\/+$/g, "");
	if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed))
		throw new Error("HITCHQUILL_UPDATE_GITHUB_REPO must be owner/repo");
	return `https://github.com/${trimmed}/releases`;
}

function assertProxyUrls<T extends { artifacts?: Array<{ url?: string }> }>(
	original: T,
	rewritten: T,
): T {
	const same = original.artifacts?.every(
		(artifact, index) => artifact.url === rewritten.artifacts?.[index]?.url,
	);
	if (!same)
		throw new Error(
			"signed private manifest asset URLs must target the control-plane proxy",
		);
	return original;
}

function requiredAuth(
	contexts: WeakMap<object, AuthContext>,
	request: object,
): AuthContext {
	const context = contexts.get(request);
	if (!context) throw new Error("authenticated context missing");
	return context;
}

function hasRole(context: AuthContext, minimum: "operator" | "admin"): boolean {
	if (context.roles.includes("admin")) return true;
	return minimum === "operator" && context.roles.includes("operator");
}

/** Memories are scoped: a person's own are theirs alone, a team's belong to
 * its members, repository memory is shared knowledge, and run-scoped memory
 * belongs to operators. Operators and admins see all of them. */
export function memoryVisibleTo(
	context: AuthContext,
	memory: { scope?: string; scopeId?: string },
): boolean {
	if (hasRole(context, "operator")) return true;
	if (memory.scope === "user") return memory.scopeId === context.userId;
	if (memory.scope === "team")
		return (
			memory.scopeId !== undefined && context.teams.includes(memory.scopeId)
		);
	return memory.scope === "repository";
}

function assertSelfOrOperator(context: AuthContext, userId: string): void {
	if (context.userId !== userId && !hasRole(context, "operator"))
		throw new StoreError(403, "cross-user access denied");
}

const FORBIDDEN_CONTROL_PLANE_KEYS =
	/(?:^|[_.-])(prompt|response|message|content|body|toolOutput|attachment)(?:$|[_.-])/i;

function assertOperationalMetadata(value: unknown, path = "payload"): void {
	if (Array.isArray(value)) {
		value.forEach((item, index) => {
			assertOperationalMetadata(item, `${path}[${index}]`);
		});
		return;
	}
	if (!value || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		if (FORBIDDEN_CONTROL_PLANE_KEYS.test(key))
			throw new Error(
				`control plane accepts operational metadata only; forbidden field: ${path}.${key}`,
			);
		assertOperationalMetadata(child, `${path}.${key}`);
	}
}

async function deliverOutboxEvent(event: {
	destination: string;
	eventType: string;
	idempotencyKey: string;
	payload: Record<string, unknown>;
}): Promise<void> {
	if (event.destination !== "notification")
		throw new Error(`${event.destination} delivery adapter is not configured`);
	const url = process.env.HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_URL;
	if (!url) return;
	const token = process.env.HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_TOKEN;
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(token ? { authorization: `Bearer ${token}` } : {}),
			"x-hitchquill-idempotency-key": event.idempotencyKey,
		},
		body: JSON.stringify({ type: event.eventType, ...event.payload }),
		signal: AbortSignal.timeout(5_000),
	});
	if (!response.ok)
		throw new Error(`notification returned HTTP ${response.status}`);
}

export function budgetWorkflowConfigFromEnvironment(
	env: NodeJS.ProcessEnv = process.env,
): BudgetWorkflowConfig {
	const requiredStages = Number(env.HITCHQUILL_BUDGET_APPROVAL_STAGES ?? "1");
	if (
		!Number.isSafeInteger(requiredStages) ||
		requiredStages < 1 ||
		requiredStages > 10
	)
		throw new Error(
			"HITCHQUILL_BUDGET_APPROVAL_STAGES must be an integer from 1 to 10",
		);
	let rawRules: unknown = [];
	if (env.HITCHQUILL_BUDGET_AUTO_APPROVAL_RULES?.trim()) {
		try {
			rawRules = JSON.parse(env.HITCHQUILL_BUDGET_AUTO_APPROVAL_RULES);
		} catch {
			throw new Error(
				"HITCHQUILL_BUDGET_AUTO_APPROVAL_RULES must be valid JSON",
			);
		}
	}
	const autoApprovalRules = z.array(AutoApprovalRule).parse(rawRules);
	const identities = new Set<string>();
	for (const rule of autoApprovalRules) {
		const identity = `${rule.id}@${rule.version}`;
		if (identities.has(identity))
			throw new Error(`duplicate budget auto-approval rule: ${identity}`);
		identities.add(identity);
	}
	return {
		requiredStages,
		autoApprovalRules: [...autoApprovalRules].sort(
			(left, right) =>
				left.id.localeCompare(right.id) || left.version - right.version,
		),
		autoApprovalServiceIdentity:
			env.HITCHQUILL_BUDGET_AUTO_APPROVAL_SERVICE_ID ??
			"service:budget-auto-approver",
	};
}

export function matchAutoApprovalRule(
	input: BudgetBumpInput,
	config: BudgetWorkflowConfig,
	now: Date,
): BudgetBumpPolicyDecision["autoApproval"] {
	if (input.permanent || !input.expiresAt) return undefined;
	const start = input.effectiveAt ? new Date(input.effectiveAt) : now;
	const end = new Date(input.expiresAt);
	const durationSeconds = (end.getTime() - start.getTime()) / 1_000;
	if (!Number.isFinite(durationSeconds) || durationSeconds <= 0)
		return undefined;
	const matched = config.autoApprovalRules.find(
		(rule) =>
			rule.scopeTypes.includes(input.scopeType) &&
			BigInt(input.amountMicros) <= BigInt(rule.maxAmountMicros) &&
			durationSeconds <= rule.maxDurationSeconds,
	);
	return matched
		? {
				ruleId: matched.id,
				ruleVersion: matched.version,
				rationale: matched.rationale,
				serviceIdentity: config.autoApprovalServiceIdentity,
			}
		: undefined;
}

export function assertBudgetScopeAccess(
	context: AuthContext,
	scopeType: BudgetBumpInput["scopeType"],
	scopeId: string,
): void {
	if (scopeType === "user" && scopeId === context.userId) return;
	if (scopeType === "team" && context.teams.includes(scopeId)) return;
	if (hasRole(context, "admin")) return;
	throw new StoreError(
		403,
		scopeType === "team"
			? "team membership or admin role required"
			: "admin role required for broader budget scope",
	);
}

function isConfiguredBudgetApprover(userId: string): boolean {
	const configured = new Set(
		(process.env.HITCHQUILL_BUDGET_APPROVER_IDS ?? "")
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean),
	);
	return configured.size === 0 || configured.has(userId);
}

function isPublicDownloadPath(url: string): boolean {
	const path = url.split("?")[0] ?? "";
	return (
		path === "/install" ||
		path === "/download/macos" ||
		path === "/install-app" ||
		path === "/download/macos-app" ||
		path.startsWith("/v1/updates/")
	);
}

/** The Mac installer `/install` serves. It downloads with curl, which sets
 * no quarantine flag, so the ad-hoc-signed app opens without a Gatekeeper
 * prompt and no Apple Developer ID is needed. */
export function macInstallScript(host: string): string {
	return `#!/bin/bash
# Installs or updates HitchQuill Code. Usage: curl -fsSL ${host}/install | bash
set -euo pipefail
if [ "$(uname -s)" != "Darwin" ]; then
  echo "HitchQuill Code installs on macOS only for now." >&2
  exit 1
fi
case "$(uname -m)" in
  arm64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) echo "Unsupported Mac CPU: $(uname -m)" >&2; exit 1 ;;
esac
APP_NAME="HitchQuill Code.app"
DEST=/Applications
if [ ! -w "$DEST" ]; then DEST="$HOME/Applications"; mkdir -p "$DEST"; fi
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
echo "Downloading HitchQuill Code for $ARCH..."
URL="${host}/download/macos?arch=$ARCH"
STATUS="$(curl -sS -o /dev/null -w '%{http_code}' "$URL" || true)"
case "$STATUS" in
  2??|3??) ;;
  404)
    echo "No HitchQuill Code build is published for this Mac yet. Ask the HitchQuill team to publish a release, then run this again." >&2
    exit 1 ;;
  *)
    echo "Couldn't download HitchQuill Code (HTTP \${STATUS:-no response}). Check your connection and run this again." >&2
    exit 1 ;;
esac
# The build is large, and the service in front of this server ends any single
# response after about 16 seconds, so a whole-file request is always cut short
# (curl: HTTP/2 stream was not closed cleanly) and has to be resumed. Fetch it
# in small pieces instead: each finishes inside that on a slow connection too.
# A piece that fails is fetched again at half the size (down to 1 MB), so a
# connection that cannot move 8 MB in 16 seconds still gets through.
fail_download() {
  echo "Couldn't finish downloading HitchQuill Code. Check your connection and run this again." >&2
  exit 1
}
# Every piece from one build: the address the latest build redirects to,
# looked up once. A release going out mid-download otherwise mixes two builds'
# pieces, and the app it unpacks will not open (its signature is broken).
FIXED="$(curl -sSL -r 0-0 -o /dev/null -w '%{url_effective}' "$URL" || true)"
case "$FIXED" in https://*) URL="$FIXED" ;; esac
SIZE="$(curl -sSL -r 0-0 -D - -o /dev/null "$URL" | tr -d '\\r' | awk -F/ 'tolower($0) ~ /^content-range:/ {print $2}' | tail -1 || true)"
if [[ "$SIZE" =~ ^[0-9]+$ ]] && [ "$SIZE" -gt 0 ]; then
  CHUNK=8388608
  MIN_CHUNK=1048576
  OFFSET=0
  : > "$WORK/hitchquill.zip"
  while [ "$OFFSET" -lt "$SIZE" ]; do
    OK=""
    for TRY in 1 2 3 4 5 6 7 8 9 10; do
      END=$((OFFSET + CHUNK - 1))
      if [ "$END" -ge "$SIZE" ]; then END=$((SIZE - 1)); fi
      WANT=$((END - OFFSET + 1))
      if curl -sSL -r "$OFFSET-$END" "$URL" -o "$WORK/part" 2>/dev/null && [ "$(stat -f %z "$WORK/part")" -eq "$WANT" ]; then OK=yes; break; fi
      if [ "$CHUNK" -gt "$MIN_CHUNK" ]; then CHUNK=$((CHUNK / 2)); fi
      sleep 2
    done
    [ -n "$OK" ] || fail_download
    cat "$WORK/part" >> "$WORK/hitchquill.zip"
    OFFSET=$((END + 1))
    printf '\\rDownloading... %d%%' $((OFFSET * 100 / SIZE))
  done
  echo
else
  # A server that does not answer ranges: one request, resumed when it drops.
  DONE=""
  for ATTEMPT in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if curl -sSL -C - --progress-bar "$URL" -o "$WORK/hitchquill.zip"; then DONE=yes; break; fi
    echo "The download was interrupted; resuming ($ATTEMPT)..." >&2
    sleep 2
  done
  [ -n "$DONE" ] || fail_download
fi
ditto -x -k "$WORK/hitchquill.zip" "$WORK/app"
if [ ! -d "$WORK/app/$APP_NAME" ]; then
  echo "The download didn't contain $APP_NAME." >&2
  exit 1
fi
# A damaged download is never put in place of a working copy.
if ! codesign --verify --deep --strict "$WORK/app/$APP_NAME" >/dev/null 2>&1; then
  echo "The download was damaged (its signature doesn't check out). Run this again." >&2
  exit 1
fi
if pgrep -f "$DEST/$APP_NAME/Contents/MacOS/" >/dev/null 2>&1; then
  echo "Quitting HitchQuill Code to update it..."
  osascript -e 'quit app "HitchQuill Code"' >/dev/null 2>&1 || true
  # Wait for it to be gone (up to 30 seconds): swapping the app under a process
  # that is still running leaves the old version running and "Opening it" only
  # brings that one to the front.
  for _ in $(seq 1 60); do
    pgrep -f "$DEST/$APP_NAME/Contents/MacOS/" >/dev/null 2>&1 || break
    sleep 0.5
  done
  if pgrep -f "$DEST/$APP_NAME/Contents/MacOS/" >/dev/null 2>&1; then
    echo "HitchQuill Code is still running (it may be asking whether to save something). Quit it, then run this command again." >&2
    exit 1
  fi
fi
# Keep the installed app until the new one is in place, so a failed move
# never leaves the person with no app.
if [ -d "$DEST/$APP_NAME" ]; then mv "$DEST/$APP_NAME" "$WORK/previous.app"; fi
if ! mv "$WORK/app/$APP_NAME" "$DEST/"; then
  if [ -d "$WORK/previous.app" ]; then mv "$WORK/previous.app" "$DEST/$APP_NAME"; fi
  echo "Couldn't put HitchQuill Code in $DEST; your existing copy was kept." >&2
  exit 1
fi
xattr -dr com.apple.quarantine "$DEST/$APP_NAME" 2>/dev/null || true
# Whatever else touched the copy, it starts only if its programs can run and
# its plists can be read (a helper left at 0600 quits the app at once).
chmod -R u+rw,go+r "$DEST/$APP_NAME" 2>/dev/null || true
find "$DEST/$APP_NAME" -path "*/Contents/MacOS/*" -type f -exec chmod 755 {} + 2>/dev/null || true
# An older npm install of the CLI (npm install -g @hitchquill/cli) would come first
# on the PATH and never follow app updates, so remove it. Only a \`hqai\` that
# really resolves into the @hitchquill/cli package is touched. npm installs are per
# Node version (nvm), so every one is checked, not just the active Node.
remove_old_npm_cli() {
  local OLD REAL ROOT PREFIX NPM
  for OLD in $(type -ap hqai 2>/dev/null) "$HOME"/.nvm/versions/node/*/bin/hqai /opt/homebrew/bin/hqai /usr/local/bin/hqai; do
    [ -e "$OLD" ] || continue
    REAL="$(perl -MCwd -e 'print Cwd::realpath(shift)' "$OLD" 2>/dev/null || true)"
    case "$REAL" in */node_modules/@hitchquill/cli/*) ;; *) continue ;; esac
    ROOT="\${REAL%%/node_modules/@hitchquill/cli/*}/node_modules/@hitchquill/cli"
    grep -qs '"name": "@hitchquill/cli"' "$ROOT/package.json" || continue
    PREFIX="$(cd "$ROOT/../../../.." 2>/dev/null && pwd || true)"
    NPM="$PREFIX/bin/npm"
    [ -x "$NPM" ] || NPM="$(command -v npm || true)"
    if [ -n "$PREFIX" ] && [ -n "$NPM" ] && "$NPM" uninstall -g @hitchquill/cli --prefix "$PREFIX" >/dev/null 2>&1; then
      echo "Removed the old npm install of hqai ($ROOT); the one in HitchQuill Code replaces it."
    else
      rm -f "$OLD" && rm -rf "$ROOT" && echo "Removed the old npm install of hqai ($ROOT); the one in HitchQuill Code replaces it."
    fi
  done
}
remove_old_npm_cli || true
${hqaiCommandScript("Contents/Resources/app/extensions/hitchquill/cli/hqai")}
echo "Installed HitchQuill Code in $DEST. Opening it..."
open "$DEST/$APP_NAME"
`;
}

/** The Mac installer \`/install-app\` serves: the HitchQuill app (HitchQuill.app),
 * which installs beside HitchQuill Code and updates itself from its own channel.
 * Same download rules as \`macInstallScript\`. */
export function macAppInstallScript(host: string): string {
	return `#!/bin/bash
# Installs or updates the HitchQuill app. Usage: curl -fsSL ${host}/install-app | bash
set -euo pipefail
if [ "$(uname -s)" != "Darwin" ]; then
  echo "The HitchQuill app installs on macOS only for now." >&2
  exit 1
fi
case "$(uname -m)" in
  arm64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) echo "Unsupported Mac CPU: $(uname -m)" >&2; exit 1 ;;
esac
APP_NAME="HitchQuill.app"
DEST=/Applications
if [ ! -w "$DEST" ]; then DEST="$HOME/Applications"; mkdir -p "$DEST"; fi
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
echo "Downloading HitchQuill for $ARCH..."
URL="${host}/download/macos-app?arch=$ARCH"
STATUS="$(curl -sS -o /dev/null -w '%{http_code}' "$URL" || true)"
case "$STATUS" in
  2??|3??) ;;
  404)
    echo "No HitchQuill app build is published for this Mac yet. Ask the HitchQuill team to publish one, then run this again." >&2
    exit 1 ;;
  *)
    echo "Couldn't download HitchQuill (HTTP \${STATUS:-no response}). Check your connection and run this again." >&2
    exit 1 ;;
esac
# The build is large, and the service in front of this server ends any single
# response after about 16 seconds, so a whole-file request is always cut short
# (curl: HTTP/2 stream was not closed cleanly) and has to be resumed. Fetch it
# in small pieces instead: each finishes inside that on a slow connection too.
# A piece that fails is fetched again at half the size (down to 1 MB), so a
# connection that cannot move 8 MB in 16 seconds still gets through.
fail_download() {
  echo "Couldn't finish downloading HitchQuill. Check your connection and run this again." >&2
  exit 1
}
# Every piece from one build: the address the latest build redirects to,
# looked up once. A release going out mid-download otherwise mixes two builds'
# pieces, and the app it unpacks will not open (its signature is broken).
FIXED="$(curl -sSL -r 0-0 -o /dev/null -w '%{url_effective}' "$URL" || true)"
case "$FIXED" in https://*) URL="$FIXED" ;; esac
SIZE="$(curl -sSL -r 0-0 -D - -o /dev/null "$URL" | tr -d '\\r' | awk -F/ 'tolower($0) ~ /^content-range:/ {print $2}' | tail -1 || true)"
if [[ "$SIZE" =~ ^[0-9]+$ ]] && [ "$SIZE" -gt 0 ]; then
  CHUNK=8388608
  MIN_CHUNK=1048576
  OFFSET=0
  : > "$WORK/hitchquill.zip"
  while [ "$OFFSET" -lt "$SIZE" ]; do
    OK=""
    for TRY in 1 2 3 4 5 6 7 8 9 10; do
      END=$((OFFSET + CHUNK - 1))
      if [ "$END" -ge "$SIZE" ]; then END=$((SIZE - 1)); fi
      WANT=$((END - OFFSET + 1))
      if curl -sSL -r "$OFFSET-$END" "$URL" -o "$WORK/part" 2>/dev/null && [ "$(stat -f %z "$WORK/part")" -eq "$WANT" ]; then OK=yes; break; fi
      if [ "$CHUNK" -gt "$MIN_CHUNK" ]; then CHUNK=$((CHUNK / 2)); fi
      sleep 2
    done
    [ -n "$OK" ] || fail_download
    cat "$WORK/part" >> "$WORK/hitchquill.zip"
    OFFSET=$((END + 1))
    printf '\\rDownloading... %d%%' $((OFFSET * 100 / SIZE))
  done
  echo
else
  # A server that does not answer ranges: one request, resumed when it drops.
  DONE=""
  for ATTEMPT in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if curl -sSL -C - --progress-bar "$URL" -o "$WORK/hitchquill.zip"; then DONE=yes; break; fi
    echo "The download was interrupted; resuming ($ATTEMPT)..." >&2
    sleep 2
  done
  [ -n "$DONE" ] || fail_download
fi
ditto -x -k "$WORK/hitchquill.zip" "$WORK/app"
if [ ! -d "$WORK/app/$APP_NAME" ]; then
  echo "The download didn't contain $APP_NAME." >&2
  exit 1
fi
# A damaged download is never put in place of a working copy.
if ! codesign --verify --deep --strict "$WORK/app/$APP_NAME" >/dev/null 2>&1; then
  echo "The download was damaged (its signature doesn't check out). Run this again." >&2
  exit 1
fi
# HitchQuill's processes from the installed copy, found by the program each one
# runs (ps comm), never by its arguments: a shell whose command line merely
# mentions the app's path is not HitchQuill.
hitchquill_pids() {
  ps -xo pid=,comm= | while read -r PID COMM; do
    case "$COMM" in "$DEST/$APP_NAME/Contents/"*) echo "$PID" ;; esac
  done
}
# The background agent of a folder: HitchQuill's own program running its agent
# for one registry. One runs per folder HitchQuill works in, and by design it
# keeps going after the window quits.
is_agent() {
  case "$(ps -o args= -p "$1" 2>/dev/null)" in *" --registry "*) return 0 ;; esac
  return 1
}
agent_pids() {
  for PID in $(hitchquill_pids); do
    if is_agent "$PID"; then echo "$PID"; fi
  done
}
window_pids() {
  for PID in $(hitchquill_pids); do
    if ! is_agent "$PID"; then echo "$PID"; fi
  done
}
# Quits the window, then stops the agents: they run the old copy. Each saves
# its chats as it stops; the folders whose chats were cut short are written
# next to the agent's registry, and the app picks those chats up again when it
# opens.
stop_hitchquill() {
  if [ -n "$(window_pids)" ]; then
    echo "Quitting HitchQuill to update it..."
    osascript -e 'quit app id "dev.hitchquill.app"' >/dev/null 2>&1 || true
    for _ in $(seq 1 60); do
      [ -n "$(window_pids)" ] || break
      sleep 0.5
    done
    if [ -n "$(window_pids)" ]; then
      echo "HitchQuill is still running. Quit it, then run this command again." >&2
      exit 1
    fi
  fi
  AGENTS="$(agent_pids)"
  [ -n "$AGENTS" ] || return 0
  COUNT="$(echo "$AGENTS" | wc -l | tr -d ' ')"
  echo "Stopping HitchQuill's background agents ($COUNT)..."
  FOLDERS=""
  for PID in $AGENTS; do
    REGISTRY="$(ps -o args= -p "$PID" 2>/dev/null | sed -n 's/.* --registry \\(.*\\)$/\\1/p')"
    [ -f "$REGISTRY" ] || continue
    FOLDER="$(plutil -extract workspace raw -o - "$REGISTRY" 2>/dev/null || true)"
    [ -n "$FOLDER" ] || continue
    MARK="$(dirname "$REGISTRY")/resume-after-update"
    [ -f "$MARK" ] || echo "stopped $(date +%s)" > "$MARK"
    echo "$FOLDER" >> "$MARK"
    FOLDERS="$FOLDERS$FOLDER"$'\\n'
  done
  # SIGTERM: each agent stops its runs, saves its chats and exits.
  kill -TERM $AGENTS 2>/dev/null || true
  for _ in $(seq 1 60); do
    [ -n "$(agent_pids)" ] || break
    sleep 0.5
  done
  LEFT="$(agent_pids)"
  if [ -n "$LEFT" ]; then
    kill -KILL $LEFT 2>/dev/null || true
    sleep 1
  fi
  if [ -n "$(agent_pids)" ]; then
    echo "HitchQuill's background agents are still running. Restart your Mac, then run this command again." >&2
    exit 1
  fi
  if [ "$COUNT" = 1 ]; then echo "Stopped 1 background agent."; else echo "Stopped $COUNT background agents."; fi
  if [ -n "$FOLDERS" ]; then
    echo "Chats that were running in these projects pick up again when HitchQuill reopens:"
    while read -r F; do
      [ -n "$F" ] || continue
      case "$F" in
        "$HOME") echo "  Personal" ;;
        "$HOME"/*) echo "  ~/\${F#"$HOME"/}" ;;
        *) echo "  $F" ;;
      esac
    done <<< "$FOLDERS"
  fi
}
stop_hitchquill
# Keep the installed app until the new one is in place.
if [ -d "$DEST/$APP_NAME" ]; then mv "$DEST/$APP_NAME" "$WORK/previous.app"; fi
if ! mv "$WORK/app/$APP_NAME" "$DEST/"; then
  if [ -d "$WORK/previous.app" ]; then mv "$WORK/previous.app" "$DEST/$APP_NAME"; fi
  echo "Couldn't put HitchQuill in $DEST; your existing copy was kept." >&2
  exit 1
fi
xattr -dr com.apple.quarantine "$DEST/$APP_NAME" 2>/dev/null || true
# Whatever else touched the copy, it starts only if its programs can run and
# its plists can be read (a helper left at 0600 quits the app at once).
chmod -R u+rw,go+r "$DEST/$APP_NAME" 2>/dev/null || true
find "$DEST/$APP_NAME" -path "*/Contents/MacOS/*" -type f -exec chmod 755 {} + 2>/dev/null || true
${hqaiCommandScript("Contents/Resources/app/dist/cli/hqai")}
echo "Installed HitchQuill in $DEST. Opening it..."
open "$DEST/$APP_NAME"
`;
}

/** The installers' last step: the \`hqai\` command, written by the CLI bundled
 * in the app just installed (\`hqai install-command\`). Both apps write the
 * same shim in ~/.local/bin, which runs the HitchQuill app's copy first and
 * the other app's when it is not installed (packages/core/src/shell-command.ts),
 * so updating either app updates the command. \`launcher\` is the CLI's path
 * inside the app. */
export function hqaiCommandScript(launcher: string): string {
	return `# Put the hqai command on the PATH, like claude.
CLI="$DEST/$APP_NAME/${launcher}"
if [ -x "$CLI" ]; then
  # Older installers linked the command in /usr/local/bin, which comes first
  # on the PATH: take away the links that point into a HitchQuill app.
  for NAME in hqai hitchquill hitchq hquill; do
    OLD="/usr/local/bin/$NAME"
    if [ -L "$OLD" ]; then
      case "$(readlink "$OLD")" in */Contents/Resources/app/*/cli/hqai) rm -f "$OLD" 2>/dev/null || true ;; esac
    fi
  done
  BIN="$HOME/.local/bin"
  case ":$PATH:" in
    *":$BIN:"*) ;;
    *)
      LINE="export PATH=\\"$BIN:\\$PATH\\""
      for RC in "$HOME/.zshrc" "$HOME/.bash_profile"; do
        if [ -f "$RC" ] || [ "$RC" = "$HOME/.zshrc" ]; then
          if ! grep -qsF "$LINE" "$RC"; then printf '\\n# Added by the HitchQuill installer\\n%s\\n' "$LINE" >> "$RC"; fi
        fi
      done
      echo "Added $BIN to your PATH in ~/.zshrc. Open a new terminal tab, then run: hqai" ;;
  esac
  if ! PATH="$BIN:$PATH" "$CLI" install-command </dev/null 2>/dev/null; then
    # A build from before install-command: link its launcher, as installers
    # used to. The app replaces the link with the shared shim when it opens.
    mkdir -p "$BIN"
    if [ -f "$BIN/hqai" ] && [ ! -L "$BIN/hqai" ] && grep -qs "hitchquill-shim-version" "$BIN/hqai"; then
      echo "The hqai command in $BIN is already set up."
    elif ln -sf "$CLI" "$BIN/hqai" 2>/dev/null; then
      for NAME in hitchquill hitchq hquill; do
        case "$(readlink "$BIN/$NAME" 2>/dev/null)" in
          */cli/hqai) ln -sf "$CLI" "$BIN/$NAME" 2>/dev/null || true ;;
          *) [ -e "$BIN/$NAME" ] || ln -sf "$CLI" "$BIN/$NAME" 2>/dev/null || true ;;
        esac
      done
      echo "Installed the hqai command in $BIN (also: hitchquill, hitchq, hquill)."
    else
      echo "Couldn't create the hqai command. Use \\"Install 'hqai' command\\" in the app's search instead." >&2
    fi
  fi
fi`;
}

/** Remote tasks as the environment configures them, or undefined when they
 * are off. A task cluster that cannot be reached with what is configured
 * (its token not yet in the secret store, say) turns them off with an error
 * in the log, instead of stopping the control plane from starting. */
export function remoteTasksFromEnvironment(
	auth: OidcAuth,
	logError: (message: string) => void,
	env: NodeJS.ProcessEnv = process.env,
): { launcher: RemoteRunLauncher; connection: KubeConnection } | undefined {
	const config = remoteJobConfigFromEnvironment(env);
	if (!config) return undefined;
	let connection: KubeConnection;
	try {
		connection = taskClusterConnection(env).connection;
	} catch (error) {
		logError(
			`remote tasks are off: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
	const token = env.HITCHQUILL_REMOTE_TASKS_GIT_TOKEN;
	return {
		connection,
		launcher: new RemoteRunLauncher({
			kube: createKubeApi(httpKubeRequest(connection)),
			config,
			// A shared token is optional: people normally bring their own.
			...(token ? { git: new StaticGitCredentials(token) } : {}),
			issueWorkerToken: (input) => auth.issueWorkerToken(input),
		}),
	};
}
