import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { AuthContext, HitchQuillEdition } from "./auth.js";
import type { KubeApi } from "./kube-client.js";
import {
	gitHostsFromEnvironment,
	ownerPatch,
	type RemoteJobConfig,
	remoteJobConfigFromEnvironment,
	WORKER_LABEL,
} from "./remote-job.js";

/**
 * Cloud workspaces (docs/design/cloud-workspace.md): one pod and one volume
 * per person, running the HitchQuill host without a window, started when the
 * person opens the web app and stopped when they leave. The pod dials the
 * relay as one more of the person's computers, with a token good only for
 * this one start of it.
 *
 * Off unless HITCHQUILL_WORKSPACES_ENABLED=true (and remote tasks are set up:
 * workspaces run where task pods run, with the same hardening).
 */

export type WorkspaceState =
	"stopped" | "starting" | "running" | "stopping" | "failed";

export type WorkspaceRow = {
	tenantId: string;
	userId: string;
	id: string;
	state: WorkspaceState;
	/** Goes up by one on every start; a token names the start it is for. */
	generation: number;
	jobName?: string;
	pvcName: string;
	storage: string;
	busy: boolean;
	tabs: number;
	startedAt?: string;
	/** The last time someone used it (a chat running, a message, a click). */
	lastActiveAt?: string;
	lastHeartbeatAt?: string;
	problem?: string;
	createdAt: string;
	lastUsedAt: string;
};

/** What the person and the web app see. */
export type WorkspaceView = {
	computerId: string;
	state: WorkspaceState;
	online: boolean;
	startedAt?: string;
	lastActiveAt?: string;
	storage: string;
	problem?: string;
};

export type WorkspaceConfig = {
	enabled: boolean;
	/** Emails or user ids; empty is everyone. */
	users: string[];
	namespace: string;
	image: string;
	apiUrl: string;
	serviceAccountName: string;
	runtimeClassName?: string;
	nodeSelector?: Record<string, string>;
	tolerations?: Array<Record<string, string>>;
	extraCaFile?: string;
	imagePullSecret?: string;
	gitHosts: string[];
	/** The server's address as a browser sees it, for sign-ins that come
	 * back to /app/oauth-callback.html. */
	publicUrl?: string;
	modelProxy: boolean;
	launchedBy?: string;
	maxRunning: number;
	storage: string;
	storageClass?: string;
	idleMinutes: number;
	maxHours: number;
	cpuRequest: string;
	cpuLimit: string;
	memoryRequest: string;
	memoryLimit: string;
};

const ACTIVE: ReadonlySet<WorkspaceState> = new Set(["starting", "running"]);

/** How long a start may take before the reaper checks its Job. */
export const START_GRACE_MS = 10 * 60_000;
/** A running workspace that has not sent a heartbeat this long is checked. */
export const HEARTBEAT_GRACE_MS = 5 * 60_000;
/** How often the pod should send one. */
export const HEARTBEAT_SECONDS = 60;

const NUMBER = (value: string | undefined, fallback: number, max: number) => {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0
		? Math.min(max, Math.floor(parsed))
		: fallback;
};

/** `HITCHQUILL_WORKSPACES_*`, on top of the remote tasks' cluster settings.
 * Disabled when the flag is off or remote tasks are not set up. */
/** The public origin: HITCHQUILL_PUBLIC_BASE_URL, else the sign-in
 * redirect's origin (the same choice the GitLab sign-in makes). */
function publicUrlFrom(env: NodeJS.ProcessEnv): string | undefined {
	const raw =
		env.HITCHQUILL_PUBLIC_BASE_URL ?? env.HITCHQUILL_OIDC_REDIRECT_URI;
	if (!raw) return undefined;
	try {
		return new URL(raw).origin;
	} catch {
		return undefined;
	}
}

export function workspaceConfigFromEnvironment(
	env: NodeJS.ProcessEnv = process.env,
	jobConfig: RemoteJobConfig | undefined = safeJobConfig(env),
): WorkspaceConfig {
	const base = jobConfig;
	return {
		enabled: env.HITCHQUILL_WORKSPACES_ENABLED === "true" && Boolean(base),
		users: (env.HITCHQUILL_WORKSPACES_USERS ?? "")
			.split(",")
			.map((entry) => entry.trim().toLowerCase())
			.filter(Boolean),
		namespace: base?.namespace ?? "",
		image:
			env.HITCHQUILL_WORKSPACES_IMAGE ??
			base?.profiles?.toolchain?.image ??
			base?.image ??
			"",
		apiUrl: base?.apiUrl ?? "",
		serviceAccountName: base?.serviceAccountName ?? "hitchquill-worker",
		...(base?.runtimeClassName
			? { runtimeClassName: base.runtimeClassName }
			: {}),
		...(base?.nodeSelector ? { nodeSelector: base.nodeSelector } : {}),
		...(base?.tolerations ? { tolerations: base.tolerations } : {}),
		...(base?.extraCaFile ? { extraCaFile: base.extraCaFile } : {}),
		...(base?.imagePullSecret ? { imagePullSecret: base.imagePullSecret } : {}),
		...(base?.launchedBy ? { launchedBy: base.launchedBy } : {}),
		gitHosts: base?.gitHosts ?? gitHostsFromEnvironment(env),
		...(publicUrlFrom(env) ? { publicUrl: publicUrlFrom(env) } : {}),
		modelProxy: base?.modelProxy !== false,
		maxRunning: NUMBER(env.HITCHQUILL_WORKSPACES_MAX_RUNNING, 20, 10_000),
		storage: env.HITCHQUILL_WORKSPACES_STORAGE?.trim() || "10Gi",
		...(env.HITCHQUILL_WORKSPACES_STORAGE_CLASS?.trim()
			? { storageClass: env.HITCHQUILL_WORKSPACES_STORAGE_CLASS.trim() }
			: {}),
		idleMinutes: NUMBER(env.HITCHQUILL_WORKSPACES_IDLE_MINUTES, 30, 24 * 60),
		maxHours: NUMBER(env.HITCHQUILL_WORKSPACES_MAX_HOURS, 12, 7 * 24),
		cpuRequest: env.HITCHQUILL_WORKSPACES_CPU_REQUEST ?? "500m",
		cpuLimit: env.HITCHQUILL_WORKSPACES_CPU_LIMIT ?? "2",
		memoryRequest: env.HITCHQUILL_WORKSPACES_MEMORY_REQUEST ?? "2Gi",
		memoryLimit: env.HITCHQUILL_WORKSPACES_MEMORY_LIMIT ?? "6Gi",
	};
}

function safeJobConfig(env: NodeJS.ProcessEnv): RemoteJobConfig | undefined {
	try {
		return remoteJobConfigFromEnvironment(env);
	} catch {
		return undefined;
	}
}

const tag = (tenantId: string, userId: string) =>
	createHash("sha256")
		.update(`${tenantId}:${userId}`)
		.digest("hex")
		.slice(0, 12);

/** Kubernetes names for a person's workspace. The volume's name never
 * changes; the Job's and Secret's carry the start, so a new start never
 * collides with an old pod that is still going away. */
export function workspaceNames(
	row: Pick<WorkspaceRow, "tenantId" | "userId" | "generation">,
) {
	const base = `hq-ws-${tag(row.tenantId, row.userId)}`;
	return {
		pvc: base,
		job: `${base}-g${row.generation}`,
		secret: `${base}-g${row.generation}-token`,
	};
}

/** The workspace's computer id on the relay: UUID-shaped, the same for every
 * start, and impossible to guess without the server's key. */
export function workspaceComputerId(
	derive: (purpose: string, value: string) => string,
	tenantId: string,
	userId: string,
): string {
	const hex = derive("workspace-computer", `${tenantId}\u0000${userId}`);
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		`8${hex.slice(13, 16)}`,
		`${"89ab"[Number.parseInt(hex[16] ?? "0", 16) % 4]}${hex.slice(17, 20)}`,
		hex.slice(20, 32),
	].join("-");
}

/** The secret the relay binds the workspace's computer id to. The pod never
 * holds it: the server uses it for a workspace token's device ticket. */
export function workspaceDeviceSecret(
	derive: (purpose: string, value: string) => string,
	workspaceId: string,
): string {
	return derive("workspace-device", workspaceId);
}

const labelsFor = (row: WorkspaceRow, config: WorkspaceConfig) => ({
	// The worker NetworkPolicy selects on this: workspaces get exactly the
	// task pods' network (DNS, the control plane, HTTPS out).
	"app.kubernetes.io/name": WORKER_LABEL,
	"app.kubernetes.io/part-of": "hitchquill",
	"app.kubernetes.io/component": "workspace",
	"hitchquill.workspace": tag(row.tenantId, row.userId),
	"hitchquill.user": tag(row.tenantId, row.userId),
	"hitchquill.tenant-id": row.tenantId.replace(/[^A-Za-z0-9._-]/g, "_"),
	// kube-client's createJob tells a Job of its own from another by this.
	"hitchquill.run-id": workspaceNames(row).job,
	...(config.launchedBy
		? {
				"hitchquill.launched-by": config.launchedBy
					.replace(/[^A-Za-z0-9._-]/g, "_")
					.slice(0, 63),
			}
		: {}),
});

export function buildWorkspaceVolume(
	row: WorkspaceRow,
	config: WorkspaceConfig,
): Record<string, unknown> {
	return {
		apiVersion: "v1",
		kind: "PersistentVolumeClaim",
		metadata: {
			name: workspaceNames(row).pvc,
			namespace: config.namespace,
			labels: {
				"app.kubernetes.io/part-of": "hitchquill",
				"app.kubernetes.io/component": "workspace",
				"hitchquill.workspace": tag(row.tenantId, row.userId),
			},
			annotations: { "hitchquill.io/user-id": row.userId },
		},
		spec: {
			accessModes: ["ReadWriteOnce"],
			resources: { requests: { storage: row.storage } },
			...(config.storageClass ? { storageClassName: config.storageClass } : {}),
		},
	};
}

export function buildWorkspaceSecret(
	row: WorkspaceRow,
	config: WorkspaceConfig,
	token: string,
): Record<string, unknown> {
	return {
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			name: workspaceNames(row).secret,
			namespace: config.namespace,
			labels: labelsFor(row, config),
			annotations: { "hitchquill.io/user-id": row.userId },
		},
		type: "Opaque",
		stringData: { "workspace-token": token },
	};
}

export function buildWorkspaceJob(
	row: WorkspaceRow,
	config: WorkspaceConfig,
	/** The workspace's computer id on the relay: the only one its token may
	 * claim, so the pod must dial with it. */
	computerId?: string,
): Record<string, unknown> {
	const names = workspaceNames(row);
	const labels = labelsFor(row, config);
	const api = config.apiUrl.replace(/\/+$/, "");
	const env: Array<{ name: string; value: string }> = [
		{ name: "HITCHQUILL_WORKSPACE", value: "1" },
		{ name: "HITCHQUILL_ARTIFACT_SERVER_URL", value: api },
		...(config.publicUrl
			? [{ name: "HITCHQUILL_WORKSPACE_PUBLIC_URL", value: config.publicUrl }]
			: []),
		{
			name: "HITCHQUILL_API_TOKEN_FILE",
			value: "/run/hitchquill/workspace-token",
		},
		{ name: "HITCHQUILL_WORKSPACE_ID", value: row.id },
		{ name: "HITCHQUILL_WORKSPACE_IMAGE", value: config.image },
		...(computerId
			? [{ name: "HITCHQUILL_WORKSPACE_COMPUTER_ID", value: computerId }]
			: []),
		{
			name: "HITCHQUILL_WORKSPACE_HEARTBEAT_SECONDS",
			value: String(HEARTBEAT_SECONDS),
		},
		{
			name: "HITCHQUILL_WORKSPACE_GIT_HOSTS",
			value: config.gitHosts.join(","),
		},
		{ name: "HOME", value: "/workspace/home" },
		{
			name: "HITCHQUILL_HEADLESS_DIR",
			value: "/workspace/home/.hitchquill/headless",
		},
		{ name: "HITCHQUILL_APP_FOLDER", value: "/workspace/Personal" },
		{ name: "TMPDIR", value: "/workspace/tmp" },
		{ name: "XDG_CACHE_HOME", value: "/workspace/.cache" },
		{ name: "DOTNET_CLI_HOME", value: "/workspace/home" },
		{ name: "NUGET_PACKAGES", value: "/workspace/.nuget/packages" },
		{ name: "DOTNET_NOLOGO", value: "1" },
		{ name: "DOTNET_CLI_TELEMETRY_OPTOUT", value: "1" },
		{ name: "npm_config_cache", value: "/workspace/.npm" },
		{ name: "PIP_CACHE_DIR", value: "/workspace/.cache/pip" },
		...(config.modelProxy
			? [{ name: "HITCHQUILL_MODEL_PROXY_URL", value: `${api}/v1/model-proxy` }]
			: []),
		...(config.extraCaFile
			? [{ name: "NODE_EXTRA_CA_CERTS", value: config.extraCaFile }]
			: []),
	];
	return {
		apiVersion: "batch/v1",
		kind: "Job",
		metadata: {
			name: names.job,
			namespace: config.namespace,
			labels,
			annotations: { "hitchquill.io/user-id": row.userId },
		},
		spec: {
			// A stopped workspace stays stopped; the control plane starts it again.
			backoffLimit: 0,
			activeDeadlineSeconds: config.maxHours * 3600 + 600,
			ttlSecondsAfterFinished: 300,
			template: {
				metadata: {
					labels,
					annotations: {
						"hitchquill.io/user-id": row.userId,
						"karpenter.sh/do-not-disrupt": "true",
					},
				},
				spec: {
					restartPolicy: "Never",
					serviceAccountName: config.serviceAccountName,
					...(config.imagePullSecret
						? { imagePullSecrets: [{ name: config.imagePullSecret }] }
						: {}),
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
							name: "workspace",
							image: config.image,
							command: ["node", "/app/hitchquill/headless.mjs", "--workspace"],
							workingDir: "/workspace",
							imagePullPolicy: "IfNotPresent",
							terminationMessagePolicy: "FallbackToLogsOnError",
							securityContext: {
								allowPrivilegeEscalation: false,
								readOnlyRootFilesystem: true,
								privileged: false,
								capabilities: { drop: ["ALL"] },
							},
							env,
							resources: {
								requests: {
									cpu: config.cpuRequest,
									memory: config.memoryRequest,
								},
								limits: { cpu: config.cpuLimit, memory: config.memoryLimit },
							},
							volumeMounts: [
								{
									name: "inputs",
									mountPath: "/run/hitchquill",
									readOnly: true,
								},
								{ name: "workspace", mountPath: "/workspace" },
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
							persistentVolumeClaim: { claimName: names.pvc },
						},
					],
				},
			},
		},
	};
}

// ---------------------------------------------------------------- the store

export type BeginInput = {
	tenantId: string;
	userId: string;
	/** Used when the person has no workspace yet. */
	id: string;
	storage: string;
	at: Date;
	maxRunning: number;
};

export type BeginResult =
	{ row: WorkspaceRow; started: boolean } | { full: true; running: number };

export interface WorkspaceStore {
	get(tenantId: string, userId: string): Promise<WorkspaceRow | undefined>;
	/** Marks the person's workspace starting (a new generation) unless it is
	 * starting or running already, or the server is full. One at a time. */
	begin(input: BeginInput): Promise<BeginResult>;
	/** Changes the row; with `generation`, only while it is still that start. */
	update(
		tenantId: string,
		userId: string,
		patch: Partial<Omit<WorkspaceRow, "tenantId" | "userId" | "id">>,
		generation?: number,
	): Promise<WorkspaceRow | undefined>;
	/** Rows starting, running or stopping, for the reaper and Admin. */
	active(): Promise<WorkspaceRow[]>;
}

const pvcFor = (tenantId: string, userId: string) =>
	workspaceNames({ tenantId, userId, generation: 0 }).pvc;

export class InMemoryWorkspaceStore implements WorkspaceStore {
	private readonly rows = new Map<string, WorkspaceRow>();
	private chain: Promise<unknown> = Promise.resolve();

	private key(tenantId: string, userId: string) {
		return `${tenantId}\u0000${userId}`;
	}

	async get(tenantId: string, userId: string) {
		const row = this.rows.get(this.key(tenantId, userId));
		return row ? { ...row } : undefined;
	}

	begin(input: BeginInput): Promise<BeginResult> {
		const run = this.chain.then(async (): Promise<BeginResult> => {
			const key = this.key(input.tenantId, input.userId);
			const existing = this.rows.get(key);
			if (existing && ACTIVE.has(existing.state))
				return { row: { ...existing }, started: false };
			const running = [...this.rows.values()].filter(
				(row) => ACTIVE.has(row.state) || row.state === "stopping",
			).length;
			if (running >= input.maxRunning) return { full: true, running };
			const at = input.at.toISOString();
			const generation = (existing?.generation ?? 0) + 1;
			const row: WorkspaceRow = {
				tenantId: input.tenantId,
				userId: input.userId,
				id: existing?.id ?? input.id,
				pvcName: existing?.pvcName ?? pvcFor(input.tenantId, input.userId),
				storage: existing?.storage ?? input.storage,
				createdAt: existing?.createdAt ?? at,
				state: "starting",
				generation,
				jobName: workspaceNames({ ...input, generation }).job,
				busy: false,
				tabs: 0,
				startedAt: at,
				lastActiveAt: at,
				lastUsedAt: at,
			};
			this.rows.set(key, row);
			return { row: { ...row }, started: true };
		});
		this.chain = run.catch(() => undefined);
		return run;
	}

	async update(
		tenantId: string,
		userId: string,
		patch: Partial<Omit<WorkspaceRow, "tenantId" | "userId" | "id">>,
		generation?: number,
	) {
		const key = this.key(tenantId, userId);
		const row = this.rows.get(key);
		if (!row) return undefined;
		if (generation !== undefined && row.generation !== generation)
			return undefined;
		const next = { ...row } as Record<string, unknown>;
		for (const [name, value] of Object.entries(patch))
			if (value === undefined) delete next[name];
			else next[name] = value;
		this.rows.set(key, next as WorkspaceRow);
		return { ...(next as WorkspaceRow) };
	}

	async active() {
		return [...this.rows.values()]
			.filter((row) => ACTIVE.has(row.state) || row.state === "stopping")
			.map((row) => ({ ...row }));
	}
}

const COLUMNS: Record<string, string> = {
	state: "state",
	generation: "generation",
	jobName: "job_name",
	pvcName: "pvc_name",
	storage: "storage",
	busy: "busy",
	tabs: "tabs",
	startedAt: "started_at",
	lastActiveAt: "last_active_at",
	lastHeartbeatAt: "last_heartbeat_at",
	problem: "problem",
	lastUsedAt: "last_used_at",
};

function fromDb(row: Record<string, unknown>): WorkspaceRow {
	const iso = (value: unknown) =>
		value instanceof Date ? value.toISOString() : String(value);
	return {
		tenantId: String(row.tenant_id),
		userId: String(row.user_id),
		id: String(row.id),
		state: row.state as WorkspaceState,
		generation: Number(row.generation),
		...(row.job_name ? { jobName: String(row.job_name) } : {}),
		pvcName: String(row.pvc_name),
		storage: String(row.storage),
		busy: Boolean(row.busy),
		tabs: Number(row.tabs ?? 0),
		...(row.started_at ? { startedAt: iso(row.started_at) } : {}),
		...(row.last_active_at ? { lastActiveAt: iso(row.last_active_at) } : {}),
		...(row.last_heartbeat_at
			? { lastHeartbeatAt: iso(row.last_heartbeat_at) }
			: {}),
		...(row.problem ? { problem: String(row.problem) } : {}),
		createdAt: iso(row.created_at),
		lastUsedAt: iso(row.last_used_at),
	};
}

export class PostgresWorkspaceStore implements WorkspaceStore {
	constructor(private readonly pool: pg.Pool) {}

	async get(tenantId: string, userId: string) {
		const result = await this.pool.query(
			"SELECT * FROM workspaces WHERE tenant_id=$1 AND user_id=$2",
			[tenantId, userId],
		);
		return result.rows[0] ? fromDb(result.rows[0]) : undefined;
	}

	async begin(input: BeginInput): Promise<BeginResult> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			// One start at a time across replicas, so the cap is exact.
			await client.query(
				"SELECT pg_advisory_xact_lock(hashtext('hitchquill-workspaces-begin'))",
			);
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[input.tenantId],
			);
			const found = await client.query(
				"SELECT * FROM workspaces WHERE tenant_id=$1 AND user_id=$2 FOR UPDATE",
				[input.tenantId, input.userId],
			);
			const existing = found.rows[0] ? fromDb(found.rows[0]) : undefined;
			if (existing && ACTIVE.has(existing.state)) {
				await client.query("COMMIT");
				return { row: existing, started: false };
			}
			const counted = await client.query(
				"SELECT count(*)::int AS n FROM workspaces WHERE state IN ('starting','running','stopping')",
			);
			const running = Number(counted.rows[0]?.n ?? 0);
			if (running >= input.maxRunning) {
				await client.query("COMMIT");
				return { full: true, running };
			}
			const generation = (existing?.generation ?? 0) + 1;
			const job = workspaceNames({ ...input, generation }).job;
			const saved = await client.query(
				`INSERT INTO workspaces (tenant_id,user_id,id,state,generation,job_name,pvc_name,storage,
				   busy,tabs,started_at,last_active_at,last_heartbeat_at,problem,created_at,last_used_at)
				 VALUES ($1,$2,$3,'starting',$4,$5,$6,$7,false,0,$8,$8,NULL,NULL,$8,$8)
				 ON CONFLICT (tenant_id,user_id) DO UPDATE SET
				   state='starting', generation=$4, job_name=$5, busy=false, tabs=0,
				   started_at=$8, last_active_at=$8, last_heartbeat_at=NULL, problem=NULL,
				   last_used_at=$8
				 RETURNING *`,
				[
					input.tenantId,
					input.userId,
					existing?.id ?? input.id,
					generation,
					job,
					existing?.pvcName ?? pvcFor(input.tenantId, input.userId),
					existing?.storage ?? input.storage,
					input.at,
				],
			);
			await client.query("COMMIT");
			return { row: fromDb(saved.rows[0]), started: true };
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async update(
		tenantId: string,
		userId: string,
		patch: Partial<Omit<WorkspaceRow, "tenantId" | "userId" | "id">>,
		generation?: number,
	) {
		const sets: string[] = [];
		const values: unknown[] = [tenantId, userId];
		for (const [name, value] of Object.entries(patch)) {
			const column = COLUMNS[name];
			if (!column) continue;
			values.push(value ?? null);
			sets.push(`${column}=$${values.length}`);
		}
		if (!sets.length) return this.get(tenantId, userId);
		let where = "tenant_id=$1 AND user_id=$2";
		if (generation !== undefined) {
			values.push(generation);
			where += ` AND generation=$${values.length}`;
		}
		const result = await this.pool.query(
			`UPDATE workspaces SET ${sets.join(",")} WHERE ${where} RETURNING *`,
			values,
		);
		return result.rows[0] ? fromDb(result.rows[0]) : undefined;
	}

	async active() {
		const result = await this.pool.query(
			"SELECT * FROM workspaces WHERE state IN ('starting','running','stopping') ORDER BY started_at",
		);
		return result.rows.map(fromDb);
	}
}

// -------------------------------------------------------------- the service

export type WorkspaceServiceDeps = {
	store: WorkspaceStore;
	config: WorkspaceConfig;
	/** Absent when no cluster is reachable: starting then fails clearly. */
	kube?: KubeApi;
	issueToken(input: {
		tenantId: string;
		userId: string;
		workspaceId: string;
		generation: number;
		edition: HitchQuillEdition;
		name?: string;
		ttlSeconds: number;
	}): string;
	derive(purpose: string, value: string): string;
	now?: () => Date;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	audit?: (event: {
		tenantId: string;
		userId: string;
		action: string;
		workspaceId: string;
		metadata?: Record<string, unknown>;
	}) => void;
};

export type StartOutcome =
	| { ok: true; row: WorkspaceRow }
	| { ok: false; code: "workspaces_off" }
	| { ok: false; code: "workspaces_full"; error: string };

export class WorkspaceService {
	private readonly now: () => Date;
	private readonly validity = new Map<string, { at: number; ok: boolean }>();

	constructor(private readonly deps: WorkspaceServiceDeps) {
		this.now = deps.now ?? (() => new Date());
	}

	get config(): WorkspaceConfig {
		return this.deps.config;
	}

	/** Whether this person may have a workspace on this server. */
	enabledFor(context: Pick<AuthContext, "userId" | "name">): boolean {
		const { config } = this.deps;
		if (!config.enabled) return false;
		if (!config.users.length) return true;
		const who = [context.userId, context.name ?? ""].map((value) =>
			value.toLowerCase(),
		);
		return config.users.some((entry) => who.includes(entry));
	}

	computerId(tenantId: string, userId: string): string {
		return workspaceComputerId(this.deps.derive, tenantId, userId);
	}

	deviceSecret(workspaceId: string): string {
		return workspaceDeviceSecret(this.deps.derive, workspaceId);
	}

	view(
		row: WorkspaceRow | undefined,
		tenantId: string,
		userId: string,
		online: boolean,
	): WorkspaceView {
		return {
			computerId: this.computerId(tenantId, userId),
			state: row?.state ?? "stopped",
			online: Boolean(online && row && ACTIVE.has(row.state)),
			...(row?.startedAt && row && ACTIVE.has(row.state)
				? { startedAt: row.startedAt }
				: {}),
			...(row?.lastActiveAt ? { lastActiveAt: row.lastActiveAt } : {}),
			storage: row?.storage ?? this.deps.config.storage,
			...(row?.problem ? { problem: row.problem } : {}),
		};
	}

	/** The person's workspace, checked against its Job when it should be up. */
	async status(
		tenantId: string,
		userId: string,
	): Promise<WorkspaceRow | undefined> {
		const row = await this.deps.store.get(tenantId, userId);
		if (!row || !ACTIVE.has(row.state) || !row.jobName || !this.deps.kube)
			return row;
		const started = Date.parse(row.startedAt ?? row.lastUsedAt);
		// A Job just created may not be visible yet; give it a minute.
		if (this.now().getTime() - started < 60_000) return row;
		const job = await this.deps.kube
			.getJob(this.deps.config.namespace, row.jobName)
			.catch(() => "unknown" as const);
		if (job === "unknown") return row;
		if (job && job.active > 0) return row;
		if (job && job.failed === 0 && job.succeeded === 0) return row;
		let problem: string | undefined;
		if (job?.failed) {
			const failure = await this.deps.kube
				.podFailure?.(this.deps.config.namespace, row.jobName)
				.catch(() => undefined);
			problem = `The workspace stopped unexpectedly${failure?.reason ? ` (${failure.reason})` : ""}. Start it again.`;
		}
		return this.stop(tenantId, userId, {
			reason: problem ? "failed" : "ended",
			...(problem ? { problem } : {}),
		});
	}

	async start(
		context: Pick<
			AuthContext,
			"tenantId" | "userId" | "name" | "edition" | "roles"
		>,
	): Promise<StartOutcome> {
		if (!this.enabledFor(context)) return { ok: false, code: "workspaces_off" };
		const { config, store } = this.deps;
		const begun = await store.begin({
			tenantId: context.tenantId,
			userId: context.userId,
			id: randomUUID(),
			storage: config.storage,
			at: this.now(),
			maxRunning: config.maxRunning,
		});
		if ("full" in begun)
			return {
				ok: false,
				code: "workspaces_full",
				error:
					"The server is running as many workspaces as it may. Try again shortly, or use one of your computers.",
			};
		if (!begun.started) return { ok: true, row: begun.row };
		const row = begun.row;
		this.forget(row.tenantId, row.userId);
		const kube = this.deps.kube;
		if (!kube) {
			const failed = await store.update(
				row.tenantId,
				row.userId,
				{
					state: "failed",
					problem: "This server cannot reach its cluster to start workspaces.",
				},
				row.generation,
			);
			return { ok: true, row: failed ?? row };
		}
		const names = workspaceNames(row);
		try {
			await kube.createPersistentVolumeClaim?.(
				config.namespace,
				buildWorkspaceVolume(row, config),
			);
			const token = this.deps.issueToken({
				tenantId: row.tenantId,
				userId: row.userId,
				workspaceId: row.id,
				generation: row.generation,
				edition: context.edition,
				...(context.name ? { name: context.name } : {}),
				ttlSeconds: config.maxHours * 3600 + 3600,
			});
			await kube.createSecret(
				config.namespace,
				buildWorkspaceSecret(row, config, token),
			);
			const { uid } = await kube.createJob(
				config.namespace,
				buildWorkspaceJob(
					row,
					config,
					this.computerId(row.tenantId, row.userId),
				),
			);
			await kube
				.patchSecret(config.namespace, names.secret, ownerPatch(names.job, uid))
				.catch(() => undefined);
			this.deps.audit?.({
				tenantId: row.tenantId,
				userId: row.userId,
				action: "start",
				workspaceId: row.id,
				metadata: { generation: row.generation },
			});
			return { ok: true, row };
		} catch (error) {
			this.deps.log?.("could not start a workspace", {
				err: error instanceof Error ? error.message : String(error),
			});
			await kube
				.deleteSecret(config.namespace, names.secret)
				.catch(() => undefined);
			const failed = await store.update(
				row.tenantId,
				row.userId,
				{
					state: "failed",
					problem: "The workspace could not be started. Try again shortly.",
				},
				row.generation,
			);
			return { ok: true, row: failed ?? row };
		}
	}

	/** Stops an idle workspace on an older release and starts it on this one
	 * (its volume, so its chats and checkouts, stay). */
	private async restart(
		context: Pick<AuthContext, "tenantId" | "userId"> &
			Partial<Pick<AuthContext, "name" | "edition" | "roles">>,
	): Promise<void> {
		await this.stop(context.tenantId, context.userId, {
			reason: "new release",
		});
		await this.start({
			tenantId: context.tenantId,
			userId: context.userId,
			...(context.name ? { name: context.name } : {}),
			edition: context.edition ?? "developer",
			roles: context.roles ?? [],
		} as Parameters<WorkspaceService["start"]>[0]);
	}

	/** Stops the pod and revokes its token; the volume stays. */
	async stop(
		tenantId: string,
		userId: string,
		options: { reason?: string; problem?: string } = {},
	): Promise<WorkspaceRow | undefined> {
		const { store, config } = this.deps;
		const row = await store.get(tenantId, userId);
		if (!row) return undefined;
		if (!ACTIVE.has(row.state) && row.state !== "stopping") return row;
		// The token stops working from here: it is valid only while starting or
		// running.
		await store.update(tenantId, userId, { state: "stopping" }, row.generation);
		this.forget(tenantId, userId);
		const names = workspaceNames(row);
		try {
			await this.deps.kube?.deleteJob(config.namespace, names.job);
			await this.deps.kube?.deleteSecret(config.namespace, names.secret);
		} catch (error) {
			// The reaper tries again while the row says stopping.
			this.deps.log?.("could not stop a workspace", {
				err: error instanceof Error ? error.message : String(error),
			});
			return store.get(tenantId, userId);
		}
		this.deps.audit?.({
			tenantId,
			userId,
			action: "stop",
			workspaceId: row.id,
			metadata: {
				reason: options.reason ?? "asked",
				generation: row.generation,
			},
		});
		return store.update(
			tenantId,
			userId,
			{
				state: options.problem ? "failed" : "stopped",
				busy: false,
				tabs: 0,
				jobName: undefined,
				problem: options.problem,
				lastUsedAt: this.now().toISOString(),
			},
			row.generation,
		);
	}

	/** The pod says how it is. Idle is decided from `busy` and `activeAt`,
	 * never from tabs: the desktop app stays connected as a tab. */
	async heartbeat(
		context: Pick<AuthContext, "tenantId" | "userId" | "workspace"> &
			Partial<Pick<AuthContext, "name" | "edition" | "roles">>,
		input: { busy: boolean; tabs: number; activeAt?: string; image?: string },
	): Promise<{ ok: boolean; stopAt?: string; restarting?: boolean }> {
		const workspace = context.workspace;
		if (!workspace) return { ok: false };
		const row = await this.deps.store.get(context.tenantId, context.userId);
		if (
			!row ||
			row.id !== workspace.id ||
			row.generation !== workspace.generation ||
			!ACTIVE.has(row.state)
		)
			return { ok: false };
		const now = this.now();
		const said = input.activeAt ? Date.parse(input.activeAt) : Number.NaN;
		const previous = Date.parse(row.lastActiveAt ?? row.startedAt ?? "") || 0;
		const activeAt = input.busy
			? now.getTime()
			: Math.max(
					previous,
					Number.isFinite(said) ? Math.min(said, now.getTime()) : 0,
				);
		const updated = await this.deps.store.update(
			context.tenantId,
			context.userId,
			{
				state: "running",
				busy: input.busy,
				tabs: Math.max(0, Math.min(1000, Math.floor(input.tabs))),
				lastHeartbeatAt: now.toISOString(),
				lastActiveAt: new Date(activeAt).toISOString(),
				lastUsedAt: now.toISOString(),
			},
			workspace.generation,
		);
		if (!updated) return { ok: false };
		// A newer release is out: the workspace starts afresh on it, but only
		// while nothing runs in it. A pod that names no image is from before.
		if (!input.busy && input.image !== this.deps.config.image) {
			void this.restart(context).catch((error) =>
				this.deps.log?.("could not restart a workspace", {
					err: error instanceof Error ? error.message : String(error),
				}),
			);
			return { ok: true, restarting: true };
		}
		const started = Date.parse(updated.startedAt ?? now.toISOString());
		return {
			ok: true,
			stopAt: new Date(
				started + this.deps.config.maxHours * 3_600_000,
			).toISOString(),
		};
	}

	/** Whether a workspace token is for the start that is running now.
	 * Remembered for a few seconds: every request from the pod asks. */
	async tokenValid(
		context: Pick<AuthContext, "tenantId" | "userId" | "workspace">,
	): Promise<boolean> {
		const workspace = context.workspace;
		if (!workspace) return false;
		const key = `${context.tenantId}\u0000${context.userId}\u0000${workspace.id}\u0000${workspace.generation}`;
		const cached = this.validity.get(key);
		const at = this.now().getTime();
		if (cached && at - cached.at < 5_000) return cached.ok;
		const row = await this.deps.store.get(context.tenantId, context.userId);
		const ok = Boolean(
			row &&
				row.id === workspace.id &&
				row.generation === workspace.generation &&
				ACTIVE.has(row.state),
		);
		this.validity.set(key, { at, ok });
		if (this.validity.size > 5_000) this.validity.clear();
		return ok;
	}

	private forget(tenantId: string, userId: string) {
		const prefix = `${tenantId}\u0000${userId}\u0000`;
		for (const key of this.validity.keys())
			if (key.startsWith(prefix)) this.validity.delete(key);
	}

	/** Stops what is idle, too old or gone. Returns how many it stopped. */
	async reap(): Promise<number> {
		const { config } = this.deps;
		const now = this.now().getTime();
		let stopped = 0;
		for (const row of await this.deps.store.active()) {
			try {
				if (row.state === "stopping") {
					await this.stop(row.tenantId, row.userId, { reason: "retry" });
					stopped += 1;
					continue;
				}
				const started = Date.parse(row.startedAt ?? row.lastUsedAt);
				if (now - started > config.maxHours * 3_600_000) {
					await this.stop(row.tenantId, row.userId, { reason: "max-hours" });
					stopped += 1;
					continue;
				}
				const active = Math.max(
					Date.parse(row.lastActiveAt ?? "") || 0,
					started,
				);
				if (!row.busy && now - active > config.idleMinutes * 60_000) {
					await this.stop(row.tenantId, row.userId, { reason: "idle" });
					stopped += 1;
					continue;
				}
				const heard = Date.parse(row.lastHeartbeatAt ?? "") || 0;
				const quiet =
					row.state === "starting"
						? now - started > START_GRACE_MS
						: now - heard > HEARTBEAT_GRACE_MS;
				if (quiet) {
					const checked = await this.status(row.tenantId, row.userId);
					if (checked && !ACTIVE.has(checked.state)) stopped += 1;
					else if (row.state === "starting" && now - started > START_GRACE_MS) {
						await this.stop(row.tenantId, row.userId, {
							reason: "never-started",
							problem:
								"The workspace did not start in time. Try again, or ask an admin to check the cluster.",
						});
						stopped += 1;
					}
				}
			} catch (error) {
				this.deps.log?.("workspace reaper failed for one workspace", {
					err: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return stopped;
	}
}
