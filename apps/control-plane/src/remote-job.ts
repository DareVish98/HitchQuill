/**
 * The Kubernetes objects for one remote task: a Secret holding what only that
 * run's pod may read, and a Job that runs the worker image.
 *
 * Everything here is a pure function so the security-relevant settings can be
 * asserted in tests. The pod runs code from the user's repository, so it is
 * built to be worth nothing to an attacker who takes it over: no service
 * account token, no extra privileges, a read-only root filesystem, and only the
 * two short-lived credentials the task itself needs.
 */

import { createHash } from "node:crypto";

export const WORKER_LABEL = "hitchquill-worker";

/** How long a pod outlives the task's time limit when the task's work could
 * not be pushed and exists only there. */
export const UNSAVED_WORK_SECONDS = 24 * 60 * 60;

export type RemoteJobConfig = {
	namespace: string;
	image: string;
	/** In-cluster URL the pod uses to reach the control plane. */
	apiUrl: string;
	/** Service account the pod runs as. Must have no permissions. */
	serviceAccountName: string;
	/** Hard limit on how long a pod may run. */
	activeDeadlineSeconds: number;
	/** How long a finished Job (and its logs) is kept. */
	ttlSecondsAfterFinished: number;
	cpuRequest: string;
	cpuLimit: string;
	memoryRequest: string;
	memoryLimit: string;
	ephemeralStorageLimit: string;
	/** A CA certificate file in the image for the pod to trust as well as the
	 * usual ones, when the control plane's URL uses an internal CA. */
	extraCaFile?: string;
	/** For gVisor or Kata; omitted when the cluster has none. */
	runtimeClassName?: string;
	nodeSelector?: Record<string, string>;
	tolerations?: Array<Record<string, string>>;
	/** Passed through to the worker, e.g. for the residency label. */
	region?: string;
	/** Git hosts a task may clone from and push to. A user's own GitLab token
	 * is only ever sent to one of these, so a crafted repository URL cannot
	 * collect it. */
	gitHosts?: string[];
	/** Other images a task may ask for by name, e.g. one with the .NET SDK. */
	profiles?: Record<string, TaskProfile>;
	/** Environment variable names a user may send with a task (package feed
	 * logins and the like). Anything else is refused. */
	forwardedEnv?: string[];
	/** Let the agent in the pod run commands (builds, tests) as well as edit
	 * files. Off by default: nobody is there to approve, so without this every
	 * command is refused. Anything it runs can read the pod's environment (the
	 * run's token, forwarded package feed logins) and reach what the network
	 * policy allows, so this is a deliberate choice per deployment. */
	allowCommands?: boolean;
	/** Which deployment launched the pod ("prod", "staging"), as a label, so
	 * tasks from two control planes sharing a namespace can be told apart. */
	launchedBy?: string;
	/** How long a pod stays up after its task ends, so its owner can still open
	 * a terminal on it and look around. 0 (the default) ends it at once. */
	lingerSeconds?: number;
	/** Pull secret for the worker image's registry, when it needs one. */
	imagePullSecret?: string;
	/** Send the pod's model calls through the control plane's model proxy.
	 * On unless explicitly turned off. */
	modelProxy?: boolean;
};

/** What lets the pod renew an OAuth token itself (see the worker). Present
 * only when the user's token came with a refresh token. */
export type GitOAuth = {
	refreshToken: string;
	clientId: string;
	/** ISO time the access token expires, when known. */
	expiresAt?: string;
	redirectUri?: string;
};

export type RemoteJobInput = RunIdentity & {
	/** Which profile's image to run; `default` when absent. */
	profile?: string;
	/** The admin's decision about commands (see remote-task-policy.ts). */
	commandPolicy?: {
		commands: "default" | "allow" | "deny";
		programs: string[];
	};
	/** Credentials the task's commands need, such as package feed logins. */
	forwardedEnv?: Record<string, string>;
	/** Name and email for the task's commits. Not a secret. */
	gitAuthor?: { name: string; email: string };
	objective: string;
	workerToken: string;
	/** Absent for a task that brings files instead of a repository. */
	gitToken?: string;
	gitOauth?: GitOAuth;
	/** The task's own Databricks sign-in: a refresh token made for this task
	 * alone (a second sign-in, not the app's), which the daemon in the pod
	 * renews. Kept only in the run's Secret. */
	modelCredential?: ModelCredential;
	/** The person's MCP servers that go with the task. Their tokens are in
	 * the run's Secret only. */
	mcpServers?: TaskMcpServer[];
	/** The person's HitchQuill memory (the part HitchQuill reads), for the task's
	 * agent to follow. Kept only in the run's Secret. */
	memory?: string;
};

/** An MCP server for the task's agent: where it is and what lets it in. */
export type TaskMcpServer = {
	id: string;
	url: string;
	transport: "streamable-http" | "sse";
	token?: string;
	tokenHeader?: string;
	headers?: Record<string, string>;
};

export type ModelCredential = {
	workspaceUrl: string;
	refreshToken: string;
	clientId: string;
};

type K8sObject = Record<string, unknown>;

/** A kind of pod a task can ask for: the image (and so the tools in it) and,
 * when the tools need it, more room. `default` is always the control plane's
 * own image. */
export type TaskProfile = {
	image: string;
	description?: string;
	cpuLimit?: string;
	memoryLimit?: string;
	ephemeralStorageLimit?: string;
};

/** Who and what a pod belongs to, enough to name it and to find it again. */
export type RunIdentity = {
	runId: string;
	tenantId: string;
	userId: string;
	/** The chat the task was started from, when there is one. */
	chatId?: string;
};

const hash8 = (value: string): string =>
	createHash("sha256").update(value).digest("hex").slice(0, 8);

/** Short, stable tags for the user and the chat. A user's tag does not change
 * between their chats and a chat's tag does not change between its tasks, so
 * `kubectl get pods -l hitchquill.user=<tag>` shows everything one person has
 * running and `-l hitchquill.chat=<tag>` everything one chat has. */
export function identityTags(identity: RunIdentity): {
	user: string;
	chat: string;
} {
	return {
		user: hash8(`${identity.tenantId}:${identity.userId}`),
		chat: identity.chatId
			? hash8(`${identity.userId}:${identity.chatId}`)
			: "nochat",
	};
}

/** `hitchquill-<user tag>-<chat tag>-<run>`: readable, unique per run, and the same
 * pattern for every pod. Kubernetes names must be DNS-1123 labels. */
export function jobNames(identity: RunIdentity): {
	job: string;
	secret: string;
} {
	const run = identity.runId
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "")
		.slice(0, 12);
	if (!run) throw new Error("run id has no usable characters");
	const tags = identityTags(identity);
	const job = `hitchquill-${tags.user}-${tags.chat}-${run}`;
	return { job, secret: `${job}-inputs` };
}

/** The profile a task asked for. `default` is the control plane's own image;
 * anything else must be one the deployment configured. */
export function profileFor(
	name: string | undefined,
	config: Pick<
		RemoteJobConfig,
		"image" | "profiles" | "cpuLimit" | "memoryLimit" | "ephemeralStorageLimit"
	>,
): TaskProfile {
	if (!name || name === "default") return { image: config.image };
	const profile = config.profiles?.[name];
	if (!profile) throw new Error(`unknown task profile: ${name}`);
	return profile;
}

/** Label values are limited to 63 characters of [A-Za-z0-9._-]. */
function labelValue(value: string): string {
	return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 63);
}

export function runLabels(identity: RunIdentity): Record<string, string> {
	const tags = identityTags(identity);
	return {
		"app.kubernetes.io/name": WORKER_LABEL,
		"app.kubernetes.io/part-of": "hitchquill",
		"hitchquill.run-id": labelValue(identity.runId),
		"hitchquill.tenant-id": labelValue(identity.tenantId),
		"hitchquill.user": tags.user,
		"hitchquill.chat": tags.chat,
	};
}

/** The full ids, for whoever is looking at the pod. Annotations are not
 * selectable but may be long; the objective is never among them. */
export function runAnnotations(identity: RunIdentity): Record<string, string> {
	return {
		"hitchquill.io/user-id": identity.userId,
		...(identity.chatId ? { "hitchquill.io/chat-id": identity.chatId } : {}),
	};
}

export function buildInputsSecret(
	input: RemoteJobInput,
	config: RemoteJobConfig,
): K8sObject {
	const { secret } = jobNames(input);
	return {
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			name: secret,
			namespace: config.namespace,
			labels: runLabels(input),
			annotations: runAnnotations(input),
		},
		type: "Opaque",
		stringData: {
			objective: input.objective,
			"worker-token": input.workerToken,
			...(input.gitToken ? { "git-token": input.gitToken } : {}),
			...(input.gitOauth
				? { "git-oauth": JSON.stringify(input.gitOauth) }
				: {}),
			...(input.forwardedEnv && Object.keys(input.forwardedEnv).length > 0
				? { env: JSON.stringify(input.forwardedEnv) }
				: {}),
			...(input.modelCredential
				? { "model-credential": JSON.stringify(input.modelCredential) }
				: {}),
			...(input.mcpServers && input.mcpServers.length > 0
				? { mcp: JSON.stringify(input.mcpServers) }
				: {}),
			...(input.memory ? { memory: input.memory } : {}),
		},
	};
}

/** How the admin's decision about commands reaches the pod. Refusing wins, then
 * a list of the commands available (which runs them and nothing else, and
 * cannot be combined with letting everything through), then "allow", then the
 * deployment's own setting. */
export function commandEnv(
	policy: RemoteJobInput["commandPolicy"],
	deploymentAllows: boolean,
): Array<{ name: string; value: string }> {
	if (policy?.commands === "deny")
		return [{ name: "HITCHQUILL_WORKER_COMMANDS_DENIED", value: "true" }];
	if (policy && policy.programs.length > 0)
		return [
			{
				name: "HITCHQUILL_WORKER_COMMAND_LIST",
				value: JSON.stringify(policy.programs),
			},
		];
	if (
		policy?.commands === "allow" ||
		((!policy?.commands || policy.commands === "default") && deploymentAllows)
	)
		return [{ name: "HITCHQUILL_WORKER_ALLOW_COMMANDS", value: "true" }];
	return [];
}

export function buildJob(
	input: RemoteJobInput,
	config: RemoteJobConfig,
): K8sObject {
	const names = jobNames(input);
	const profile = profileFor(input.profile, config);
	const labels = {
		...runLabels(input),
		"hitchquill.profile": labelValue(input.profile ?? "default"),
		...(config.launchedBy
			? { "hitchquill.launched-by": labelValue(config.launchedBy) }
			: {}),
	};
	const annotations = runAnnotations(input);
	const limits = {
		cpu: profile.cpuLimit ?? config.cpuLimit,
		memory: profile.memoryLimit ?? config.memoryLimit,
		"ephemeral-storage":
			profile.ephemeralStorageLimit ?? config.ephemeralStorageLimit,
	};
	return {
		apiVersion: "batch/v1",
		kind: "Job",
		metadata: {
			name: names.job,
			namespace: config.namespace,
			labels,
			annotations,
		},
		spec: {
			// The control plane decides whether to try again (a lease that
			// expires makes the run recoverable); Kubernetes must not.
			backoffLimit: 0,
			// A hard stop beyond the task's own limit (which the worker
			// enforces): a task whose work could not be pushed keeps its pod for
			// a day so the work can be collected.
			activeDeadlineSeconds:
				config.activeDeadlineSeconds + UNSAVED_WORK_SECONDS,
			ttlSecondsAfterFinished: config.ttlSecondsAfterFinished,
			template: {
				metadata: {
					labels,
					annotations: {
						...annotations,
						// Node consolidation must not evict a task that has been
						// working for hours. Some clusters add this themselves.
						"karpenter.sh/do-not-disrupt": "true",
					},
				},
				spec: {
					restartPolicy: "Never",
					serviceAccountName: config.serviceAccountName,
					...(config.imagePullSecret
						? { imagePullSecrets: [{ name: config.imagePullSecret }] }
						: {}),
					// Without this the pod can call the Kubernetes API with the
					// service account's credentials.
					automountServiceAccountToken: false,
					enableServiceLinks: false,
					hostNetwork: false,
					hostPID: false,
					hostIPC: false,
					...(config.runtimeClassName
						? { runtimeClassName: config.runtimeClassName }
						: {}),
					...(config.nodeSelector ? { nodeSelector: config.nodeSelector } : {}),
					...(config.tolerations ? { tolerations: config.tolerations } : {}),
					securityContext: {
						runAsNonRoot: true,
						runAsUser: 10001,
						runAsGroup: 10001,
						fsGroup: 10001,
						seccompProfile: { type: "RuntimeDefault" },
					},
					containers: [
						{
							name: "worker",
							image: profile.image,
							// The worker ships inside the control plane's own image.
							command: ["node", "/app/worker/index.js"],
							workingDir: "/workspace",
							imagePullPolicy: "IfNotPresent",
							// When the worker dies, Kubernetes keeps its last log lines
							// in the pod's status, so the control plane can say why a
							// task never started without any access to logs.
							terminationMessagePolicy: "FallbackToLogsOnError",
							securityContext: {
								allowPrivilegeEscalation: false,
								readOnlyRootFilesystem: true,
								privileged: false,
								capabilities: { drop: ["ALL"] },
							},
							env: [
								{ name: "HITCHQUILL_RUN_ID", value: input.runId },
								{ name: "HITCHQUILL_API_URL", value: config.apiUrl },
								{
									name: "HITCHQUILL_WORKER_TOKEN_FILE",
									value: "/run/hitchquill/worker-token",
								},
								...(input.gitToken
									? [
											{
												name: "HITCHQUILL_GIT_TOKEN_FILE",
												value: "/run/hitchquill/git-token",
											},
										]
									: []),
								...(input.gitOauth && input.gitToken
									? [
											{
												name: "HITCHQUILL_GIT_OAUTH_FILE",
												value: "/run/hitchquill/git-oauth",
											},
										]
									: []),
								...(input.memory
									? [
											{
												name: "HITCHQUILL_MEMORY_FILE",
												value: "/run/hitchquill/memory",
											},
										]
									: []),
								...(input.mcpServers && input.mcpServers.length > 0
									? [
											{
												name: "HITCHQUILL_MCP_FILE",
												value: "/run/hitchquill/mcp",
											},
										]
									: []),
								...(input.modelCredential
									? [
											{
												name: "HITCHQUILL_MODEL_CREDENTIAL_FILE",
												value: "/run/hitchquill/model-credential",
											},
										]
									: []),
								...(input.forwardedEnv &&
								Object.keys(input.forwardedEnv).length > 0
									? [
											{
												name: "HITCHQUILL_FORWARDED_ENV_FILE",
												value: "/run/hitchquill/env",
											},
										]
									: []),
								{
									name: "HITCHQUILL_RUN_OBJECTIVE_FILE",
									value: "/run/hitchquill/objective",
								},
								// Home and temp must be writable on a read-only root.
								{ name: "HOME", value: "/workspace/home" },
								{ name: "TMPDIR", value: "/workspace/tmp" },
								...(input.gitAuthor
									? [
											{
												name: "HITCHQUILL_GIT_AUTHOR_NAME",
												value: input.gitAuthor.name,
											},
											{
												name: "HITCHQUILL_GIT_AUTHOR_EMAIL",
												value: input.gitAuthor.email,
											},
										]
									: []),
								...commandEnv(
									input.commandPolicy,
									config.allowCommands === true,
								),
								{
									name: "HITCHQUILL_WORKER_MAX_RUN_SECONDS",
									value: String(config.activeDeadlineSeconds),
								},
								{
									name: "HITCHQUILL_WORKER_UNSAVED_LINGER_SECONDS",
									value: String(UNSAVED_WORK_SECONDS),
								},
								...(config.extraCaFile
									? [
											{
												name: "NODE_EXTRA_CA_CERTS",
												value: config.extraCaFile,
											},
										]
									: []),
								...(config.lingerSeconds
									? [
											{
												name: "HITCHQUILL_WORKER_LINGER_SECONDS",
												value: String(config.lingerSeconds),
											},
										]
									: []),
								// Package managers and build tools keep caches under
								// HOME by default, which is fine, but a few want to be
								// told, and none of them may write to the image.
								{ name: "XDG_CACHE_HOME", value: "/workspace/.cache" },
								{ name: "DOTNET_CLI_HOME", value: "/workspace/home" },
								{ name: "NUGET_PACKAGES", value: "/workspace/.nuget/packages" },
								{ name: "DOTNET_NOLOGO", value: "1" },
								{ name: "DOTNET_CLI_TELEMETRY_OPTOUT", value: "1" },
								{ name: "DOTNET_SKIP_FIRST_TIME_EXPERIENCE", value: "1" },
								{ name: "npm_config_cache", value: "/workspace/.npm" },
								{ name: "PIP_CACHE_DIR", value: "/workspace/.cache/pip" },
								...(config.region
									? [{ name: "HITCHQUILL_WORKER_REGION", value: config.region }]
									: []),
								...(config.modelProxy === false
									? []
									: [
											{
												name: "HITCHQUILL_MODEL_PROXY_URL",
												value: `${config.apiUrl.replace(/\/+$/, "")}/v1/model-proxy`,
											},
										]),
							],
							resources: {
								requests: {
									cpu: config.cpuRequest,
									memory: config.memoryRequest,
								},
								limits,
							},
							volumeMounts: [
								{
									name: "inputs",
									mountPath: "/run/hitchquill",
									readOnly: true,
								},
								{ name: "workspace", mountPath: "/workspace" },
								// Some tools (.NET, for one) refuse to start without a
								// writable /tmp. It is the workspace's own tmp directory,
								// so it counts against the same size limit.
								{ name: "workspace", mountPath: "/tmp", subPath: "tmp" },
							],
						},
					],
					volumes: [
						{
							name: "inputs",
							secret: { secretName: names.secret, defaultMode: 0o400 },
						},
						{
							name: "workspace",
							emptyDir: { sizeLimit: limits["ephemeral-storage"] },
						},
					],
				},
			},
		},
	};
}

/** Makes the Secret disappear with the Job. Applied after the Job exists,
 * because the owner reference needs the Job's uid. */
export function ownerPatch(jobName: string, jobUid: string): K8sObject {
	return {
		metadata: {
			ownerReferences: [
				{
					apiVersion: "batch/v1",
					kind: "Job",
					name: jobName,
					uid: jobUid,
					blockOwnerDeletion: false,
				},
			],
		},
	};
}

export function remoteJobConfigFromEnvironment(
	env: NodeJS.ProcessEnv = process.env,
): RemoteJobConfig | undefined {
	if (env.HITCHQUILL_REMOTE_TASKS_ENABLED !== "true") return undefined;
	// Tasks in another cluster go to a namespace there, and call back to this
	// control plane at an address that cluster can reach (its public URL).
	const elsewhere = Boolean(env.HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER?.trim());
	const required = (name: string): string => {
		const value = env[name];
		if (!value) throw new Error(`${name} is required for remote tasks`);
		return value;
	};
	const json = <T>(name: string): T | undefined =>
		env[name] ? (JSON.parse(String(env[name])) as T) : undefined;
	return {
		namespace: elsewhere
			? required("HITCHQUILL_REMOTE_TASKS_CLUSTER_NAMESPACE")
			: required("HITCHQUILL_REMOTE_TASKS_NAMESPACE"),
		image: required("HITCHQUILL_REMOTE_TASKS_IMAGE"),
		apiUrl: elsewhere
			? required("HITCHQUILL_REMOTE_TASKS_CLUSTER_API_URL")
			: required("HITCHQUILL_REMOTE_TASKS_API_URL"),
		...(env.HITCHQUILL_REMOTE_TASKS_LAUNCHED_BY
			? { launchedBy: env.HITCHQUILL_REMOTE_TASKS_LAUNCHED_BY }
			: {}),
		serviceAccountName:
			env.HITCHQUILL_REMOTE_TASKS_SERVICE_ACCOUNT ?? "hitchquill-worker",
		activeDeadlineSeconds:
			Number(env.HITCHQUILL_REMOTE_TASKS_MAX_SECONDS) || 24 * 60 * 60,
		ttlSecondsAfterFinished:
			Number(env.HITCHQUILL_REMOTE_TASKS_TTL_SECONDS) || 3_600,
		cpuRequest: env.HITCHQUILL_REMOTE_TASKS_CPU_REQUEST ?? "500m",
		cpuLimit: env.HITCHQUILL_REMOTE_TASKS_CPU_LIMIT ?? "2",
		memoryRequest: env.HITCHQUILL_REMOTE_TASKS_MEMORY_REQUEST ?? "1Gi",
		memoryLimit: env.HITCHQUILL_REMOTE_TASKS_MEMORY_LIMIT ?? "4Gi",
		ephemeralStorageLimit: env.HITCHQUILL_REMOTE_TASKS_STORAGE_LIMIT ?? "10Gi",
		...(env.HITCHQUILL_REMOTE_TASKS_RUNTIME_CLASS
			? { runtimeClassName: env.HITCHQUILL_REMOTE_TASKS_RUNTIME_CLASS }
			: {}),
		...(json<Record<string, string>>("HITCHQUILL_REMOTE_TASKS_NODE_SELECTOR")
			? {
					nodeSelector: json<Record<string, string>>(
						"HITCHQUILL_REMOTE_TASKS_NODE_SELECTOR",
					),
				}
			: {}),
		...(json<Array<Record<string, string>>>(
			"HITCHQUILL_REMOTE_TASKS_TOLERATIONS",
		)
			? {
					tolerations: json<Array<Record<string, string>>>(
						"HITCHQUILL_REMOTE_TASKS_TOLERATIONS",
					),
				}
			: {}),
		...(env.HITCHQUILL_REMOTE_TASKS_EXTRA_CA_FILE
			? { extraCaFile: env.HITCHQUILL_REMOTE_TASKS_EXTRA_CA_FILE }
			: {}),
		...(env.HITCHQUILL_REMOTE_TASKS_REGION
			? { region: env.HITCHQUILL_REMOTE_TASKS_REGION }
			: {}),
		modelProxy: env.HITCHQUILL_REMOTE_TASKS_MODEL_PROXY !== "false",
		...(env.HITCHQUILL_REMOTE_TASKS_ALLOW_COMMANDS === "true"
			? { allowCommands: true }
			: {}),
		...(Number(env.HITCHQUILL_REMOTE_TASKS_LINGER_SECONDS) > 0
			? {
					lingerSeconds: Math.min(
						3_600,
						Math.floor(Number(env.HITCHQUILL_REMOTE_TASKS_LINGER_SECONDS)),
					),
				}
			: {}),
		profiles: profilesFromEnvironment(env),
		forwardedEnv: (env.HITCHQUILL_REMOTE_TASKS_FORWARDED_ENV ?? "")
			.split(",")
			.map((name) => name.trim())
			.filter(Boolean),
		...(env.HITCHQUILL_REMOTE_TASKS_IMAGE_PULL_SECRET
			? { imagePullSecret: env.HITCHQUILL_REMOTE_TASKS_IMAGE_PULL_SECRET }
			: {}),
		gitHosts: gitHostsFromEnvironment(env),
	};
}

/** `HITCHQUILL_REMOTE_TASKS_GIT_HOSTS` (comma separated), else the host of the
 * GitLab the control plane already serves updates from. */
export function gitHostsFromEnvironment(env: NodeJS.ProcessEnv): string[] {
	const listed = (env.HITCHQUILL_REMOTE_TASKS_GIT_HOSTS ?? "")
		.split(",")
		.map((host) => host.trim().toLowerCase())
		.filter(Boolean);
	if (listed.length > 0) return listed;
	try {
		if (env.HITCHQUILL_UPDATE_GITLAB_API_URL)
			return [
				new URL(env.HITCHQUILL_UPDATE_GITLAB_API_URL).hostname.toLowerCase(),
			];
	} catch {}
	return [];
}

/** `HITCHQUILL_REMOTE_TASKS_PROFILES`: a JSON object of name to
 * `{ image, description?, cpuLimit?, memoryLimit?, ephemeralStorageLimit? }`.
 * The name `default` is reserved for the control plane's own image. */
export function profilesFromEnvironment(
	env: NodeJS.ProcessEnv,
): Record<string, TaskProfile> {
	// The deployment publishes the toolchain image's immutable reference; a
	// profile of the same name in HITCHQUILL_REMOTE_TASKS_PROFILES wins.
	const published: Record<string, TaskProfile> =
		env.HITCHQUILL_REMOTE_TASKS_TOOLCHAIN_IMAGE
			? {
					toolchain: {
						image: env.HITCHQUILL_REMOTE_TASKS_TOOLCHAIN_IMAGE,
						description: ".NET 8, Node 22, Python 3, git, C toolchain",
						cpuLimit: "4",
						memoryLimit: "8Gi",
						ephemeralStorageLimit: "20Gi",
					},
				}
			: {};
	if (!env.HITCHQUILL_REMOTE_TASKS_PROFILES) return published;
	const parsed = {
		...published,
		...(JSON.parse(env.HITCHQUILL_REMOTE_TASKS_PROFILES) as Record<
			string,
			TaskProfile
		>),
	};
	for (const [name, profile] of Object.entries(parsed)) {
		if (!/^[a-z][a-z0-9-]{0,30}$/.test(name) || name === "default")
			throw new Error(`invalid task profile name: ${name}`);
		if (!profile || typeof profile.image !== "string" || !profile.image)
			throw new Error(`task profile ${name} needs an image`);
	}
	return parsed;
}
