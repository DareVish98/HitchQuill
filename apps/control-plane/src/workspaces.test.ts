import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { clientScopeAllows, workspaceScopeAllows } from "./auth.js";
import {
	ConnectionService,
	checkGitlabHost,
	InMemoryConnectionRows,
	type Refresher,
} from "./cloud-connections.js";
import type { KubeApi } from "./kube-client.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import { parseSecretKeys, SecretBox } from "./secret-box.js";
import { InMemoryComputerRegistry } from "./web-relay.js";
import {
	buildWorkspaceJob,
	buildWorkspaceVolume,
	InMemoryWorkspaceStore,
	type WorkspaceConfig,
	type WorkspaceRow,
	WorkspaceService,
	workspaceComputerId,
	workspaceConfigFromEnvironment,
	workspaceNames,
} from "./workspaces.js";

const IMAGE = "registry.example.test/hitchquill-workspace:1";

const ISSUER = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const authOptions = {
	issuer: ISSUER,
	audience: "hitchquill-control-plane",
	tenantId: "tenant-1",
	clientId: "client-1",
	redirectUri: "https://hitchquill.example.test/auth/callback",
	cookieKey: Buffer.alloc(32, 9).toString("base64"),
	fetch: (async (input: string | URL | Request) =>
		String(input).endsWith("openid-configuration")
			? new Response(
					JSON.stringify({
						issuer: ISSUER,
						authorization_endpoint: `${ISSUER}/authorize`,
						token_endpoint: `${ISSUER}/token`,
						jwks_uri: `${ISSUER}/keys`,
					}),
				)
			: new Response(
					JSON.stringify({
						keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
					}),
				)) as typeof fetch,
};

function signed(sub: string) {
	const encoded = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: ISSUER,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 300,
		sub,
		tid: "tenant-1",
		preferred_username: `${sub}@example.test`,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return { authorization: `Bearer ${header}.${payload}.${signature}` };
}

const GIT_HOST = "gitlab.example.test";
const SECRET = "s".repeat(43);

const config = (patch: Partial<WorkspaceConfig> = {}): WorkspaceConfig => ({
	enabled: true,
	users: [],
	namespace: "hq",
	image: IMAGE,
	apiUrl: "http://control-plane.hq.svc:4310",
	serviceAccountName: "hitchquill-worker",
	gitHosts: [GIT_HOST],
	modelProxy: true,
	maxRunning: 20,
	storage: "10Gi",
	idleMinutes: 30,
	maxHours: 12,
	cpuRequest: "500m",
	cpuLimit: "2",
	memoryRequest: "2Gi",
	memoryLimit: "6Gi",
	...patch,
});

/** A Kubernetes API that remembers what it was asked. */
function fakeKube() {
	const jobs = new Map<string, Record<string, unknown>>();
	const secrets = new Map<string, Record<string, unknown>>();
	const claims = new Map<string, Record<string, unknown>>();
	const calls: string[] = [];
	const kube: KubeApi = {
		async createSecret(_namespace, body) {
			const name = (body.metadata as { name: string }).name;
			calls.push(`secret ${name}`);
			secrets.set(name, body);
		},
		async createJob(_namespace, body) {
			const name = (body.metadata as { name: string }).name;
			calls.push(`job ${name}`);
			jobs.set(name, body);
			return { uid: `uid-${name}` };
		},
		async getJob(_namespace, name) {
			return jobs.has(name)
				? { uid: `uid-${name}`, labels: {}, active: 1, succeeded: 0, failed: 0 }
				: undefined;
		},
		async patchSecret() {},
		async deleteJob(_namespace, name) {
			calls.push(`delete job ${name}`);
			jobs.delete(name);
		},
		async deleteSecret(_namespace, name) {
			secrets.delete(name);
		},
		async createPersistentVolumeClaim(_namespace, body) {
			const name = (body.metadata as { name: string }).name;
			calls.push(`pvc ${name}`);
			claims.set(name, body);
		},
	};
	const token = () => {
		const last = [...secrets.values()].at(-1) as
			| { stringData: Record<string, string> }
			| undefined;
		return last?.stringData["workspace-token"] as string;
	};
	return { kube, jobs, secrets, claims, calls, token };
}

const servers: FastifyInstance[] = [];
let clock = Date.parse("2026-12-23T09:00:00Z");
const now = () => new Date(clock);
const savedEnv = { ...process.env };

beforeEach(() => {
	clock = Date.parse("2026-12-23T09:00:00Z");
	process.env.HITCHQUILL_REMOTE_TASKS_GIT_HOSTS = GIT_HOST;
});

afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.close()));
	process.env = { ...savedEnv };
});

function connectionsFor(
	refresher: Refresher = async (_host, _client, token) => ({
		ok: true,
		grant: { accessToken: `access-for-${token}`, expiresIn: 3600 },
	}),
) {
	return new ConnectionService({
		rows: new InMemoryConnectionRows(),
		box: new SecretBox(
			parseSecretKeys(`k1:${Buffer.alloc(32, 3).toString("base64")}`),
		),
		gitHosts: [GIT_HOST],
		gitlabRefresher: refresher,
		now,
	});
}

async function server(
	options: {
		config?: Partial<WorkspaceConfig>;
		kube?: KubeApi;
		gitlabFetch?: typeof fetch;
		databricksOauthFetch?: typeof fetch;
		customSigninFetch?: typeof fetch;
		connections?: ConnectionService;
		upstream?: typeof fetch;
	} = {},
) {
	const fake = fakeKube();
	const registry = new InMemoryComputerRegistry();
	const app = createApp({
		authOptions,
		now,
		operationalRepository: new InMemoryOperationalRepository(),
		computerRegistry: registry,
		publicBaseUrl: "https://hitchquill.example.test",
		workspaces: {
			config: config(options.config),
			kube: options.kube ?? fake.kube,
			store: new InMemoryWorkspaceStore(),
		},
		...(options.connections ? { cloudConnections: options.connections } : {}),
		...(options.gitlabFetch ? { gitlabFetch: options.gitlabFetch } : {}),
		...(options.customSigninFetch
			? { customSigninFetch: options.customSigninFetch }
			: {}),
		...(options.databricksOauthFetch
			? { databricksOauthFetch: options.databricksOauthFetch }
			: {}),
		...(options.upstream
			? {
					modelUpstream: {
						baseUrl: "https://models.example.test",
						authorization: async () => "Bearer server",
						fetch: options.upstream,
					},
				}
			: {}),
	});
	servers.push(app);
	await app.ready();
	return { app, fake, registry };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("workspace pieces", () => {
	const row: WorkspaceRow = {
		tenantId: "tenant-1",
		userId: "alice",
		id: "6c1f3a2e-9b8d-4e7f-a6b5-c4d3e2f1a0b9",
		state: "starting",
		generation: 3,
		pvcName: "x",
		storage: "10Gi",
		busy: false,
		tabs: 0,
		createdAt: "2026-12-23T09:00:00Z",
		lastUsedAt: "2026-12-23T09:00:00Z",
	};

	it("hardens the pod as task pods are and mounts the person's volume", () => {
		const job = buildWorkspaceJob(row, config()) as any;
		const pod = job.spec.template.spec;
		expect(job.spec.backoffLimit).toBe(0);
		expect(pod.automountServiceAccountToken).toBe(false);
		expect(pod.securityContext.runAsNonRoot).toBe(true);
		const container = pod.containers[0];
		expect(container.command).toEqual([
			"node",
			"/app/hitchquill/headless.mjs",
			"--workspace",
		]);
		expect(container.securityContext.readOnlyRootFilesystem).toBe(true);
		expect(job.metadata.labels["app.kubernetes.io/name"]).toBe(
			"hitchquill-worker",
		);
		const names = workspaceNames(row);
		expect(names.job).toMatch(/-g3$/);
		expect(
			pod.volumes.find((volume: any) => volume.name === "workspace")
				.persistentVolumeClaim.claimName,
		).toBe(names.pvc);
		const env = Object.fromEntries(
			container.env.map((item: any) => [item.name, item.value]),
		);
		expect(env).toMatchObject({
			HITCHQUILL_WORKSPACE: "1",
			HITCHQUILL_API_TOKEN_FILE: "/run/hitchquill/workspace-token",
			HITCHQUILL_APP_FOLDER: "/workspace/Personal",
			HITCHQUILL_WORKSPACE_GIT_HOSTS: GIT_HOST,
			HITCHQUILL_MODEL_PROXY_URL:
				"http://control-plane.hq.svc:4310/v1/model-proxy",
		});
		// No token in the Job itself: it is in the Secret.
		expect(JSON.stringify(job)).not.toContain("hitchquill-ws.");
		const volume = buildWorkspaceVolume(
			row,
			config({ storageClass: "gp3" }),
		) as any;
		expect(volume.spec).toMatchObject({
			accessModes: ["ReadWriteOnce"],
			resources: { requests: { storage: "10Gi" } },
			storageClassName: "gp3",
		});
	});

	it("is off without the flag or without remote tasks", () => {
		expect(workspaceConfigFromEnvironment({}).enabled).toBe(false);
		expect(
			workspaceConfigFromEnvironment({ HITCHQUILL_WORKSPACES_ENABLED: "true" })
				.enabled,
		).toBe(false);
		const on = workspaceConfigFromEnvironment({
			HITCHQUILL_WORKSPACES_ENABLED: "true",
			HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
			HITCHQUILL_REMOTE_TASKS_NAMESPACE: "hq",
			HITCHQUILL_REMOTE_TASKS_IMAGE: "image",
			HITCHQUILL_REMOTE_TASKS_API_URL: "http://cp:4310",
			HITCHQUILL_WORKSPACES_USERS: "Alice@Example.test, bob",
		});
		expect(on).toMatchObject({
			enabled: true,
			maxRunning: 20,
			idleMinutes: 30,
			maxHours: 12,
			storage: "10Gi",
			users: ["alice@example.test", "bob"],
		});
	});

	it("tells the pod the server's public address for sign-ins", () => {
		const on = workspaceConfigFromEnvironment({
			HITCHQUILL_WORKSPACES_ENABLED: "true",
			HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
			HITCHQUILL_REMOTE_TASKS_NAMESPACE: "hq",
			HITCHQUILL_REMOTE_TASKS_IMAGE: "image",
			HITCHQUILL_REMOTE_TASKS_API_URL: "http://cp:4310",
			HITCHQUILL_OIDC_REDIRECT_URI: "https://hq.example.test/auth/callback",
		});
		expect(on.publicUrl).toBe("https://hq.example.test");
		const job = buildWorkspaceJob(row, on) as any;
		expect(job.spec.template.spec.containers[0].env).toContainEqual({
			name: "HITCHQUILL_WORKSPACE_PUBLIC_URL",
			value: "https://hq.example.test",
		});
		const named = buildWorkspaceJob(row, on, "computer-1") as any;
		expect(named.spec.template.spec.containers[0].env).toContainEqual({
			name: "HITCHQUILL_WORKSPACE_COMPUTER_ID",
			value: "computer-1",
		});
	});

	it("gives each person a stable, unguessable computer id", () => {
		const derive = (purpose: string, value: string) =>
			createHash("sha256").update(`${purpose}${value}`).digest("hex");
		const id = workspaceComputerId(derive, "t", "alice");
		expect(id).toMatch(/^[0-9a-f-]{36}$/);
		expect(workspaceComputerId(derive, "t", "alice")).toBe(id);
		expect(workspaceComputerId(derive, "t", "bob")).not.toBe(id);
	});

	it("lets a workspace token reach only its own routes beyond a client's", () => {
		expect(workspaceScopeAllows("POST", "/v1/workspace/heartbeat")).toBe(true);
		expect(workspaceScopeAllows("GET", "/v1/workspace/git-token?host=x")).toBe(
			true,
		);
		expect(
			workspaceScopeAllows(
				"POST",
				"/v1/model-proxy/serving-endpoints/x/invocations",
			),
		).toBe(true);
		expect(workspaceScopeAllows("GET", "/v1/admin/users")).toBe(false);
		expect(
			clientScopeAllows(["tasks"], "POST", "/v1/web/workspace/start"),
		).toBe(true);
		expect(clientScopeAllows(["tasks"], "POST", "/v1/web/ticket")).toBe(true);
		expect(clientScopeAllows(["usage"], "POST", "/v1/web/ticket")).toBe(false);
	});

	it("checks GitLab hosts against the server's list", () => {
		expect(checkGitlabHost(`https://${GIT_HOST}`, [GIT_HOST])).toEqual({
			ok: true,
			host: `https://${GIT_HOST}`,
		});
		expect(checkGitlabHost("https://elsewhere.test", [GIT_HOST]).ok).toBe(
			false,
		);
		expect(checkGitlabHost(`http://${GIT_HOST}`, [GIT_HOST]).ok).toBe(false);
	});
});

describe("the reaper", () => {
	const service = (patch: Partial<WorkspaceConfig> = {}) => {
		const fake = fakeKube();
		const store = new InMemoryWorkspaceStore();
		return {
			fake,
			store,
			service: new WorkspaceService({
				store,
				config: config(patch),
				kube: fake.kube,
				issueToken: () => "hitchquill-ws.test",
				derive: (purpose, value) =>
					createHash("sha256").update(`${purpose}${value}`).digest("hex"),
				now,
			}),
		};
	};
	const alice = {
		tenantId: "t",
		userId: "alice",
		edition: "developer" as const,
		roles: ["user" as const],
	};

	it("stops a workspace nobody used for the idle time, tabs or not", async () => {
		const { service: workspaces, store } = service();
		const started = await workspaces.start(alice);
		if (!started.ok) throw new Error("not started");
		const ws = { id: started.row.id, generation: started.row.generation };
		clock += 10 * 60_000;
		// The app stays connected as a tab: that alone keeps nothing alive.
		await workspaces.heartbeat(
			{ ...alice, workspace: ws },
			{ busy: false, tabs: 2, image: IMAGE },
		);
		clock += 21 * 60_000;
		// Something said it was used before the workspace started: no later.
		await workspaces.heartbeat(
			{ ...alice, workspace: ws },
			{
				busy: false,
				tabs: 2,
				image: IMAGE,
				activeAt: new Date(clock - 60 * 60_000).toISOString(),
			},
		);
		expect(await workspaces.reap()).toBe(1);
		expect((await store.get("t", "alice"))?.state).toBe("stopped");
		expect(await workspaces.tokenValid({ ...alice, workspace: ws })).toBe(
			false,
		);
	});

	it("keeps a busy workspace and one used lately", async () => {
		const { service: workspaces, store } = service();
		const started = await workspaces.start(alice);
		if (!started.ok) throw new Error("not started");
		const ws = { id: started.row.id, generation: started.row.generation };
		clock += 40 * 60_000;
		await workspaces.heartbeat(
			{ ...alice, workspace: ws },
			{ busy: true, tabs: 0 },
		);
		clock += 31 * 60_000;
		// Still busy: a chat is running.
		await workspaces.heartbeat(
			{ ...alice, workspace: ws },
			{ busy: true, tabs: 0 },
		);
		expect(await workspaces.reap()).toBe(0);
		clock += 10 * 60_000;
		await workspaces.heartbeat(
			{ ...alice, workspace: ws },
			{
				busy: false,
				tabs: 1,
				image: IMAGE,
				activeAt: new Date(clock - 60_000).toISOString(),
			},
		);
		expect(await workspaces.reap()).toBe(0);
		expect((await store.get("t", "alice"))?.state).toBe("running");
	});

	it("starts an idle workspace afresh on a newer release, never a busy one", async () => {
		const { service: workspaces, store, fake } = service();
		const started = await workspaces.start(alice);
		if (!started.ok) throw new Error("not started");
		const ws = { id: started.row.id, generation: started.row.generation };
		// Busy on the old image: left alone.
		expect(
			await workspaces.heartbeat(
				{ ...alice, workspace: ws },
				{ busy: true, tabs: 1, image: "registry.example.test/old:0" },
			),
		).not.toHaveProperty("restarting");
		// Idle, from before images were named: started again on this one.
		const beat = await workspaces.heartbeat(
			{ ...alice, workspace: ws },
			{ busy: false, tabs: 1 },
		);
		expect(beat).toMatchObject({ ok: true, restarting: true });
		await vi.waitFor(async () =>
			expect((await store.get("t", "alice"))?.generation).toBe(
				ws.generation + 1,
			),
		);
		expect((await store.get("t", "alice"))?.state).toBe("starting");
		const job = [...fake.jobs.values()].at(-1) as any;
		expect(
			job.spec.template.spec.containers[0].env.find(
				(entry: any) => entry.name === "HITCHQUILL_WORKSPACE_IMAGE",
			)?.value,
		).toBe(IMAGE);
	});

	it("stops any workspace after the most hours it may run", async () => {
		const { service: workspaces, store, fake } = service();
		const started = await workspaces.start(alice);
		if (!started.ok) throw new Error("not started");
		const ws = { id: started.row.id, generation: started.row.generation };
		for (let hour = 0; hour < 12; hour++) {
			clock += 60 * 60_000;
			await workspaces.heartbeat(
				{ ...alice, workspace: ws },
				{ busy: true, tabs: 1 },
			);
		}
		clock += 60_000;
		expect(await workspaces.reap()).toBe(1);
		expect((await store.get("t", "alice"))?.state).toBe("stopped");
		expect(fake.jobs.size).toBe(0);
	});

	it("gives up on a start whose pod never says hello", async () => {
		const { service: workspaces, store } = service();
		await workspaces.start(alice);
		clock += 11 * 60_000;
		expect(await workspaces.reap()).toBe(1);
		const row = await store.get("t", "alice");
		expect(row?.state).toBe("failed");
		expect(row?.problem).toMatch(/did not start/);
	});
});

describe("workspace routes", () => {
	it("are off without the flag", async () => {
		const { app } = await server({ config: { enabled: false } });
		const status = await app.inject({
			method: "GET",
			url: "/v1/web/workspace",
			headers: signed("alice"),
		});
		expect(status.json()).toEqual({ enabled: false, workspace: null });
		const start = await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		expect(start.statusCode).toBe(503);
		expect(start.json().code).toBe("workspaces_off");
	});

	it("are only for the pilot's people when there is a list", async () => {
		const { app } = await server({ config: { users: ["bob@example.test"] } });
		const alice = await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		expect(alice.statusCode).toBe(503);
		const bob = await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("bob"),
		});
		expect(bob.statusCode).toBe(202);
	});

	it("start once, make the volume, the Secret and the Job, and stop", async () => {
		const { app, fake } = await server();
		const first = await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		expect(first.statusCode).toBe(202);
		expect(first.json().workspace).toMatchObject({
			state: "starting",
			online: false,
			storage: "10Gi",
		});
		expect(fake.calls.map((call) => call.split(" ")[0])).toEqual([
			"pvc",
			"secret",
			"job",
		]);
		const again = await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		expect(again.statusCode).toBe(202);
		expect(fake.jobs.size).toBe(1);
		const stopped = await app.inject({
			method: "DELETE",
			url: "/v1/web/workspace",
			headers: signed("alice"),
		});
		expect(stopped.json().workspace.state).toBe("stopped");
		expect(fake.jobs.size).toBe(0);
		expect(fake.secrets.size).toBe(0);
		// Starting again is a new start, on the same volume.
		await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		expect([...fake.jobs.keys()][0]).toMatch(/-g2$/);
		expect(fake.claims.size).toBe(1);
	});

	it("say the server is full past the cap", async () => {
		const { app } = await server({ config: { maxRunning: 1 } });
		await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		const bob = await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("bob"),
		});
		expect(bob.statusCode).toBe(429);
		expect(bob.json().code).toBe("workspaces_full");
	});

	it("give the pod a token that works for this start only, and only where it should", async () => {
		const { app, fake } = await server();
		await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		const token = fake.token();
		expect(token).toMatch(/^hitchquill-ws\./);
		const beat = await app.inject({
			method: "POST",
			url: "/v1/workspace/heartbeat",
			headers: bearer(token),
			payload: { busy: false, tabs: 1, image: IMAGE },
		});
		expect(beat.statusCode).toBe(200);
		expect(beat.json().stopAt).toBe("2026-12-23T21:00:00.000Z");
		const status = await app.inject({
			method: "GET",
			url: "/v1/web/workspace",
			headers: signed("alice"),
		});
		expect(status.json().workspace.state).toBe("running");
		// Nothing for the person themself, and nothing an admin has.
		for (const [method, url] of [
			["POST", "/v1/web/workspace/start"],
			["DELETE", "/v1/web/workspace"],
			["GET", "/v1/web/computers"],
			["POST", "/v1/web/ticket"],
			["GET", "/v1/admin/users"],
			["GET", "/v1/remote-tasks/x/terminal"],
		] as const) {
			const refused = await app.inject({ method, url, headers: bearer(token) });
			expect([403, 404]).toContain(refused.statusCode);
		}
		await app.inject({
			method: "DELETE",
			url: "/v1/web/workspace",
			headers: signed("alice"),
		});
		clock += 6_000;
		const late = await app.inject({
			method: "POST",
			url: "/v1/workspace/heartbeat",
			headers: bearer(token),
			payload: { busy: false, tabs: 1, image: IMAGE },
		});
		expect(late.statusCode).toBe(401);
	});

	it("let only the workspace claim its computer id, and list it as the cloud", async () => {
		const { app, fake } = await server();
		await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		const listed = await app.inject({
			method: "GET",
			url: "/v1/web/computers",
			headers: signed("alice"),
		});
		const [cloud] = listed.json().computers;
		expect(cloud).toMatchObject({
			kind: "cloud",
			name: "Cloud",
			online: false,
		});
		expect(cloud.workspace.state).toBe("starting");
		const stolen = await app.inject({
			method: "POST",
			url: "/v1/relay/device-ticket",
			headers: signed("alice"),
			payload: { computerId: cloud.computerId, name: "Mac", secret: SECRET },
		});
		expect(stolen.statusCode).toBe(403);
		const token = fake.token();
		const elsewhere = await app.inject({
			method: "POST",
			url: "/v1/relay/device-ticket",
			headers: bearer(token),
			payload: {
				computerId: "0b9f6c2e-5d1a-4c3b-9e8f-7a6b5c4d3e2f",
				name: "Mac",
				secret: SECRET,
			},
		});
		expect(elsewhere.statusCode).toBe(403);
		const own = await app.inject({
			method: "POST",
			url: "/v1/relay/device-ticket",
			headers: bearer(token),
			payload: { computerId: cloud.computerId, name: "x", secret: SECRET },
		});
		expect(own.statusCode).toBe(200);
		// A computer of the person's own is listed as a computer.
		await app.inject({
			method: "POST",
			url: "/v1/relay/device-ticket",
			headers: signed("alice"),
			payload: {
				computerId: "0b9f6c2e-5d1a-4c3b-9e8f-7a6b5c4d3e2f",
				name: "Studio Mac",
				secret: SECRET,
			},
		});
		// Bob's cloud is not Alice's.
		const bobs = await app.inject({
			method: "GET",
			url: "/v1/web/computers",
			headers: signed("bob"),
		});
		expect(bobs.json().computers[0].computerId).not.toBe(cloud.computerId);
	});

	it("let the model proxy serve a running workspace and nobody after it stops", async () => {
		const calls: string[] = [];
		const { app, fake } = await server({
			upstream: (async (input: string | URL | Request) => {
				calls.push(String(input));
				return new Response(JSON.stringify({ choices: [] }), {
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch,
		});
		await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		const token = fake.token();
		const answered = await app.inject({
			method: "POST",
			url: "/v1/model-proxy/serving-endpoints/claude/invocations",
			headers: bearer(token),
			payload: { messages: [] },
		});
		expect(answered.statusCode).toBe(200);
		expect(calls).toHaveLength(1);
		await app.inject({
			method: "DELETE",
			url: "/v1/web/workspace",
			headers: signed("alice"),
		});
		clock += 6_000;
		const refused = await app.inject({
			method: "POST",
			url: "/v1/model-proxy/serving-endpoints/claude/invocations",
			headers: bearer(token),
			payload: { messages: [] },
		});
		expect(refused.statusCode).toBe(401);
	});

	it("hand the pod a Git token only from the person's GitLab sign-in", async () => {
		const connections = connectionsFor();
		const { app, fake } = await server({ connections });
		await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		const token = fake.token();
		const none = await app.inject({
			method: "GET",
			url: `/v1/workspace/git-token?host=${GIT_HOST}`,
			headers: bearer(token),
		});
		expect(none.statusCode).toBe(404);
		expect(none.json().code).toBe("git_sign_in_needed");
		const wrongHost = await app.inject({
			method: "GET",
			url: "/v1/workspace/git-token?host=elsewhere.test",
			headers: bearer(token),
		});
		expect(wrongHost.statusCode).toBe(400);
		const pasted = await app.inject({
			method: "POST",
			url: "/v1/cloud-connections",
			headers: signed("alice"),
			payload: {
				kind: "gitlab",
				host: `https://${GIT_HOST}`,
				token: "glpat-1",
			},
		});
		expect(pasted.statusCode).toBe(201);
		expect(JSON.stringify(pasted.json())).not.toContain("glpat-1");
		const given = await app.inject({
			method: "GET",
			url: `/v1/workspace/git-token?host=${GIT_HOST}`,
			headers: bearer(token),
		});
		expect(given.statusCode).toBe(200);
		expect(given.json()).toMatchObject({
			token: "access-for-glpat-1",
			username: "oauth2",
		});
		// A person's own token cannot ask for it: only the pod's.
		const person = await app.inject({
			method: "GET",
			url: `/v1/workspace/git-token?host=${GIT_HOST}`,
			headers: signed("alice"),
		});
		expect(person.statusCode).toBe(403);
	});

	it("keeps a sign-in the person defines, and hands its token to their workspace", async () => {
		const connections = connectionsFor();
		const { app, fake } = await server({ connections });
		await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		const token = fake.token();
		const add = (payload: Record<string, unknown>) =>
			app.inject({
				method: "POST",
				url: "/v1/cloud-connections",
				headers: signed("alice"),
				payload: { kind: "custom", name: "jira", token: "tok-1", ...payload },
			});
		// Its variable can't take over one the system or HitchQuill uses, and
		// its address can't be a local one.
		expect(
			(
				await add({
					host: "https://jira.example.test",
					auth: "bearer",
					env: "PATH",
				})
			).statusCode,
		).toBe(400);
		expect(
			(
				await add({
					host: "https://10.0.0.1",
					auth: "bearer",
					env: "JIRA_TOKEN",
				})
			).statusCode,
		).toBe(400);
		expect(
			(
				await add({
					host: "https://jira.example.test",
					auth: "header",
					env: "JIRA_TOKEN",
				})
			).json().error,
		).toContain("header");
		const added = await add({
			host: "https://jira.example.test/",
			auth: "basic",
			username: "pat@example.test",
			env: "JIRA_TOKEN",
		});
		expect(added.statusCode).toBe(201);
		expect(JSON.stringify(added.json())).not.toContain("tok-1");
		expect(added.json().connection).toMatchObject({
			kind: "custom",
			name: "jira",
			host: "https://jira.example.test",
			custom: {
				auth: "basic",
				env: "JIRA_TOKEN",
				username: "pat@example.test",
			},
		});
		const given = await app.inject({
			method: "GET",
			url: "/v1/workspace/signins",
			headers: bearer(token),
		});
		expect(given.statusCode).toBe(200);
		expect(given.json().signins).toEqual([
			expect.objectContaining({
				name: "jira",
				host: "https://jira.example.test",
				auth: "basic",
				env: "JIRA_TOKEN",
				username: "pat@example.test",
				token: "tok-1",
			}),
		]);
		// Only the pod asks for them.
		const person = await app.inject({
			method: "GET",
			url: "/v1/workspace/signins",
			headers: signed("alice"),
		});
		expect(person.statusCode).toBe(403);
	});

	it("changes a sign-in the person has, and keeps it as it was when the service refuses", async () => {
		const connections = connectionsFor(async (_host, _client, token) =>
			token === "glpat-bad"
				? { ok: false, permanent: true, reason: "GitLab refused it" }
				: {
						ok: true,
						grant: { accessToken: `access-for-${token}`, expiresIn: 3600 },
					},
		);
		const { app } = await server({ connections });
		const call = (
			method: "POST" | "PATCH",
			url: string,
			payload: Record<string, unknown>,
			user = "alice",
		) => app.inject({ method, url, headers: signed(user), payload });
		const jira = (
			await call("POST", "/v1/cloud-connections", {
				kind: "custom",
				name: "jira",
				host: "https://jira.example.test",
				auth: "header",
				header: "X-Api-Key",
				env: "JIRA_TOKEN",
				token: "tok-1",
			})
		).json().connection;
		const changed = await call("PATCH", `/v1/cloud-connections/${jira.id}`, {
			name: "jira-cloud",
			host: "https://jira2.example.test",
			env: "JIRA_API_TOKEN",
			header: "X-Token",
			token: "tok-2",
		});
		expect(changed.statusCode).toBe(200);
		expect(JSON.stringify(changed.json())).not.toContain("tok-2");
		expect(changed.json().connection).toMatchObject({
			name: "jira-cloud",
			host: "https://jira2.example.test",
			status: "active",
			custom: { auth: "header", env: "JIRA_API_TOKEN", header: "X-Token" },
		});
		// The same checks as adding one.
		expect(
			(
				await call("PATCH", `/v1/cloud-connections/${jira.id}`, {
					env: "PATH",
				})
			).statusCode,
		).toBe(400);
		expect(
			(
				await call("PATCH", `/v1/cloud-connections/${jira.id}`, {
					host: "https://10.0.0.1",
				})
			).statusCode,
		).toBe(400);
		// Someone else's is not there.
		expect(
			(
				await call(
					"PATCH",
					`/v1/cloud-connections/${jira.id}`,
					{ name: "mine" },
					"bob",
				)
			).statusCode,
		).toBe(404);
		const gitlab = (
			await call("POST", "/v1/cloud-connections", {
				kind: "gitlab",
				host: `https://${GIT_HOST}`,
				token: "glpat-1",
			})
		).json().connection;
		// A name another sign-in has is refused.
		expect(
			(
				await call("PATCH", `/v1/cloud-connections/${gitlab.id}`, {
					name: "jira-cloud",
				})
			).statusCode,
		).toBe(409);
		const refused = await call("PATCH", `/v1/cloud-connections/${gitlab.id}`, {
			name: "work-git",
			token: "glpat-bad",
		});
		expect(refused.statusCode).toBe(400);
		expect(refused.json().error).toContain("Nothing was changed");
		const listed = (
			await app.inject({
				method: "GET",
				url: "/v1/cloud-connections",
				headers: signed("alice"),
			})
		).json().connections;
		expect(
			listed.find((row: { id: string }) => row.id === gitlab.id),
		).toMatchObject({ name: "gitlab", status: "active" });
		const token = await connections.accessToken("tenant-1", gitlab.id, {
			actor: "alice",
			purpose: "workspace",
		});
		expect(token).toMatchObject({ ok: true, token: "access-for-glpat-1" });
	});

	it("signs in to any service with OAuth, and renews at its token address", async () => {
		const calls: Array<{ url: string; body: string }> = [];
		let issued = 0;
		const service = (async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			calls.push({ url: String(input), body: String(init?.body) });
			issued += 1;
			return new Response(
				JSON.stringify({
					access_token: `acc-${issued}`,
					refresh_token: `ref-${issued}`,
					expires_in: 3600,
				}),
			);
		}) as typeof fetch;
		const connections = new ConnectionService({
			rows: new InMemoryConnectionRows(),
			box: new SecretBox(
				parseSecretKeys(`k1:${Buffer.alloc(32, 3).toString("base64")}`),
			),
			gitHosts: [GIT_HOST],
			customFetch: service,
			now,
		});
		const { app, fake } = await server({
			connections,
			customSigninFetch: service,
		});
		const started = await app.inject({
			method: "POST",
			url: "/v1/cloud-connections/oauth/start",
			headers: signed("alice"),
			payload: {
				name: "notes",
				host: "https://notes.example.test",
				env: "NOTES_TOKEN",
				authorizeUrl: "https://auth.example.test/authorize",
				tokenUrl: "https://auth.example.test/token",
				clientId: "client-1",
				clientSecret: "shh",
				scopes: "read write",
			},
		});
		expect(started.statusCode).toBe(200);
		expect(started.json().redirectUri).toBe(
			"https://hitchquill.example.test/api/v1/web/oauth/custom/callback",
		);
		const link = new URL(started.json().url);
		expect(link.origin + link.pathname).toBe(
			"https://auth.example.test/authorize",
		);
		expect(link.searchParams.get("scope")).toBe("read write");
		expect(link.searchParams.get("code_challenge_method")).toBe("S256");
		// The client's secret travels sealed, never readable in the link.
		expect(started.json().url).not.toContain("shh");
		const state = link.searchParams.get("state") as string;
		const someoneElse = await app.inject({
			method: "GET",
			url: `/v1/web/oauth/custom/callback?code=c&state=${encodeURIComponent(state)}`,
			headers: signed("bob"),
		});
		expect(someoneElse.statusCode).toBe(403);
		const done = await app.inject({
			method: "GET",
			url: `/v1/web/oauth/custom/callback?code=c&state=${encodeURIComponent(state)}`,
			headers: signed("alice"),
		});
		expect(done.statusCode).toBe(302);
		expect(calls[0]?.url).toBe("https://auth.example.test/token");
		expect(calls[0]?.body).toContain("grant_type=authorization_code");
		expect(calls[0]?.body).toContain("code_verifier=");
		expect(calls[0]?.body).toContain("client_secret=shh");
		const [row] = await connections.list("tenant-1", "alice");
		expect(row).toMatchObject({
			kind: "custom",
			name: "notes",
			custom: { auth: "oauth", env: "NOTES_TOKEN" },
		});
		expect(JSON.stringify(row)).not.toContain("shh");
		await app.inject({
			method: "POST",
			url: "/v1/web/workspace/start",
			headers: signed("alice"),
		});
		const first = await app.inject({
			method: "GET",
			url: "/v1/workspace/signins",
			headers: bearer(fake.token()),
		});
		expect(first.json().signins[0]).toMatchObject({ token: "acc-1" });
		// Close to running out: renewed with the refresh token and the secret.
		clock += 55 * 60_000;
		const renewed = await app.inject({
			method: "GET",
			url: "/v1/workspace/signins",
			headers: bearer(fake.token()),
		});
		expect(renewed.json().signins[0]).toMatchObject({ token: "acc-2" });
		expect(calls[1]?.body).toContain("grant_type=refresh_token");
		expect(calls[1]?.body).toContain("refresh_token=ref-1");
		expect(calls[1]?.body).toContain("client_secret=shh");
		// A token address on the cluster is refused before anything is called.
		const local = await app.inject({
			method: "POST",
			url: "/v1/cloud-connections/oauth/start",
			headers: signed("alice"),
			payload: {
				name: "evil",
				host: "https://notes.example.test",
				env: "EVIL_TOKEN",
				authorizeUrl: "https://auth.example.test/authorize",
				tokenUrl: "https://control-plane.hq.svc/token",
				clientId: "c",
			},
		});
		expect(local.statusCode).toBe(400);
		// Signing in again keeps the same sign-in.
		const again = await app.inject({
			method: "POST",
			url: "/v1/cloud-connections/oauth/start",
			headers: signed("alice"),
			payload: { id: row?.id },
		});
		expect(again.statusCode).toBe(200);
		const againState = new URL(again.json().url).searchParams.get(
			"state",
		) as string;
		await app.inject({
			method: "GET",
			url: `/v1/web/oauth/custom/callback?code=c2&state=${encodeURIComponent(againState)}`,
			headers: signed("alice"),
		});
		const after = await connections.list("tenant-1", "alice");
		expect(after).toHaveLength(1);
		expect(after[0]?.id).toBe(row?.id);
	});

	it("sign in to GitLab with a sealed state that nobody else can use", async () => {
		process.env.HITCHQUILL_GITLAB_OAUTH_CLIENT_ID = "gitlab-app";
		const exchanged: string[] = [];
		const connections = connectionsFor();
		const { app } = await server({
			connections,
			gitlabFetch: (async (
				_input: string | URL | Request,
				init?: RequestInit,
			) => {
				exchanged.push(String(init?.body));
				return new Response(
					JSON.stringify({ access_token: "a", refresh_token: "r-1" }),
				);
			}) as typeof fetch,
		});
		const start = await app.inject({
			method: "GET",
			url: "/v1/web/oauth/gitlab/start?returnTo=/app/",
			headers: signed("alice"),
		});
		expect(start.statusCode).toBe(302);
		const location = new URL(String(start.headers.location));
		expect(location.origin).toBe(`https://${GIT_HOST}`);
		expect(location.searchParams.get("redirect_uri")).toBe(
			"https://hitchquill.example.test/api/v1/web/oauth/gitlab/callback",
		);
		expect(location.searchParams.get("code_challenge_method")).toBe("S256");
		const state = location.searchParams.get("state") as string;
		const tampered = await app.inject({
			method: "GET",
			url: `/v1/web/oauth/gitlab/callback?code=c&state=${encodeURIComponent(`${state.slice(0, -2)}xx`)}`,
			headers: signed("alice"),
		});
		expect(tampered.statusCode).toBe(400);
		const someoneElse = await app.inject({
			method: "GET",
			url: `/v1/web/oauth/gitlab/callback?code=c&state=${encodeURIComponent(state)}`,
			headers: signed("bob"),
		});
		expect(someoneElse.statusCode).toBe(403);
		expect(exchanged).toHaveLength(0);
		const done = await app.inject({
			method: "GET",
			url: `/v1/web/oauth/gitlab/callback?code=c&state=${encodeURIComponent(state)}`,
			headers: signed("alice"),
		});
		expect(done.statusCode).toBe(302);
		expect(done.headers.location).toBe("/app/");
		expect(exchanged[0]).toContain("code_verifier=");
		const listed = await connections.list("tenant-1", "alice");
		expect(listed).toEqual([
			expect.objectContaining({ kind: "gitlab", host: `https://${GIT_HOST}` }),
		]);
		clock += 11 * 60_000;
		const expired = await app.inject({
			method: "GET",
			url: `/v1/web/oauth/gitlab/callback?code=c&state=${encodeURIComponent(state)}`,
			headers: signed("alice"),
		});
		expect(expired.statusCode).toBe(400);
	});
	it("sign in to Databricks in the browser, with no app involved", async () => {
		const DBX = "https://dbc-test.cloud.databricks.com";
		const { app: off } = await server({ connections: connectionsFor() });
		const offInfo = await off.inject({
			method: "GET",
			url: "/v1/web/oauth/databricks",
			headers: signed("alice"),
		});
		expect(offInfo.json()).toEqual({ available: false, signedIn: false });
		process.env.HITCHQUILL_DATABRICKS_OAUTH_CLIENT_ID = "dbx-app";
		process.env.HITCHQUILL_DATABRICKS_OAUTH_HOST = `${DBX}/`;
		try {
			const exchanged: string[] = [];
			const connections = new ConnectionService({
				rows: new InMemoryConnectionRows(),
				box: new SecretBox(
					parseSecretKeys(`k1:${Buffer.alloc(32, 3).toString("base64")}`),
				),
				refresher: async (_host, _client, token) => ({
					ok: true,
					grant: { accessToken: `access-for-${token}`, expiresIn: 3600 },
				}),
				now,
			});
			const { app } = await server({
				connections,
				databricksOauthFetch: (async (
					input: string | URL | Request,
					init?: RequestInit,
				) => {
					exchanged.push(`${String(input)} ${String(init?.body)}`);
					return new Response(
						JSON.stringify({ access_token: "a", refresh_token: "r-1" }),
					);
				}) as typeof fetch,
			});
			const info = await app.inject({
				method: "GET",
				url: "/v1/web/oauth/databricks",
				headers: signed("alice"),
			});
			expect(info.json()).toEqual({
				available: true,
				signedIn: false,
				host: DBX,
			});
			const start = await app.inject({
				method: "GET",
				url: "/v1/web/oauth/databricks/start?returnTo=/app/",
				headers: signed("alice"),
			});
			expect(start.statusCode).toBe(302);
			const location = new URL(String(start.headers.location));
			expect(`${location.origin}${location.pathname}`).toBe(
				`${DBX}/oidc/v1/authorize`,
			);
			expect(location.searchParams.get("client_id")).toBe("dbx-app");
			expect(location.searchParams.get("redirect_uri")).toBe(
				"https://hitchquill.example.test/api/v1/web/oauth/databricks/callback",
			);
			expect(location.searchParams.get("scope")).toBe(
				"all-apis offline_access",
			);
			expect(location.searchParams.get("code_challenge_method")).toBe("S256");
			const state = location.searchParams.get("state") as string;
			const tampered = await app.inject({
				method: "GET",
				url: `/v1/web/oauth/databricks/callback?code=c&state=${encodeURIComponent(`${state.slice(0, -2)}xx`)}`,
				headers: signed("alice"),
			});
			expect(tampered.statusCode).toBe(400);
			const someoneElse = await app.inject({
				method: "GET",
				url: `/v1/web/oauth/databricks/callback?code=c&state=${encodeURIComponent(state)}`,
				headers: signed("bob"),
			});
			expect(someoneElse.statusCode).toBe(403);
			expect(exchanged).toHaveLength(0);
			for (let round = 0; round < 2; round += 1) {
				const done = await app.inject({
					method: "GET",
					url: `/v1/web/oauth/databricks/callback?code=c&state=${encodeURIComponent(state)}`,
					headers: signed("alice"),
				});
				expect(done.statusCode).toBe(302);
				expect(done.headers.location).toBe("/app/");
			}
			expect(exchanged[0]).toContain(`${DBX}/oidc/v1/token`);
			expect(exchanged[0]).toContain("code_verifier=");
			// A second sign-in renews the first instead of adding another.
			expect(await connections.list("tenant-1", "alice")).toEqual([
				expect.objectContaining({ kind: "databricks", host: DBX }),
			]);
			const after = await app.inject({
				method: "GET",
				url: "/v1/web/oauth/databricks",
				headers: signed("alice"),
			});
			expect(after.json()).toMatchObject({ signedIn: true });
			clock += 11 * 60_000;
			const expired = await app.inject({
				method: "GET",
				url: `/v1/web/oauth/databricks/callback?code=c&state=${encodeURIComponent(state)}`,
				headers: signed("alice"),
			});
			expect(expired.statusCode).toBe(400);
		} finally {
			delete process.env.HITCHQUILL_DATABRICKS_OAUTH_CLIENT_ID;
			delete process.env.HITCHQUILL_DATABRICKS_OAUTH_HOST;
		}
	});

	it("signs Databricks in again from the browser by pasting the address it ends at", async () => {
		const DBX = "https://dbc-test.cloud.databricks.com";
		const exchanged: string[] = [];
		const service = (async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			exchanged.push(`${String(input)} ${String(init?.body)}`);
			return new Response(
				JSON.stringify({ access_token: "a", refresh_token: "r-new" }),
			);
		}) as typeof fetch;
		const connections = new ConnectionService({
			rows: new InMemoryConnectionRows(),
			box: new SecretBox(
				parseSecretKeys(`k1:${Buffer.alloc(32, 3).toString("base64")}`),
			),
			refresher: async (_host, _client, token) => ({
				ok: true,
				grant: { accessToken: `access-for-${token}`, expiresIn: 3600 },
			}),
			now,
		});
		const { app } = await server({ connections, customSigninFetch: service });
		const { id } = await connections.create("tenant-1", "alice", {
			name: "Databricks",
			host: DBX,
			clientId: "databricks-cli",
			refreshToken: "r-old",
		});
		const info = await app.inject({
			method: "GET",
			url: "/v1/web/oauth/databricks",
			headers: signed("alice"),
		});
		expect(info.json()).toMatchObject({
			available: false,
			pasteId: id,
			pasteHost: DBX,
		});
		const nobody = await app.inject({
			method: "POST",
			url: `/v1/cloud-connections/${id}/databricks-sign-in/start`,
			headers: signed("bob"),
		});
		expect([403, 404]).toContain(nobody.statusCode);
		const start = await app.inject({
			method: "POST",
			url: `/v1/cloud-connections/${id}/databricks-sign-in/start`,
			headers: signed("alice"),
		});
		expect(start.statusCode, start.body).toBe(200);
		const url = new URL(start.json().url);
		expect(`${url.origin}${url.pathname}`).toBe(`${DBX}/oidc/v1/authorize`);
		expect(url.searchParams.get("client_id")).toBe("databricks-cli");
		expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:8020");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		const state = url.searchParams.get("state") as string;
		const address = `http://localhost:8020/?code=c-1&state=${encodeURIComponent(state)}`;
		// The custom sign-in's callback never takes this state as its own.
		const wrongDoor = await app.inject({
			method: "GET",
			url: `/v1/web/oauth/custom/callback?code=c&state=${encodeURIComponent(state)}`,
			headers: signed("alice"),
		});
		expect(wrongDoor.statusCode).toBe(400);
		for (const [who, pasted, code] of [
			["alice", "not an address", 400],
			["alice", "http://localhost:8020/?error=access_denied", 400],
			["bob", address, 403],
		] as const) {
			const refused = await app.inject({
				method: "POST",
				url: "/v1/cloud-connections/databricks-sign-in/finish",
				headers: signed(who),
				payload: { address: pasted },
			});
			expect(refused.statusCode, pasted).toBe(code);
		}
		expect(exchanged).toHaveLength(0);
		const done = await app.inject({
			method: "POST",
			url: "/v1/cloud-connections/databricks-sign-in/finish",
			headers: signed("alice"),
			payload: { address: `  ${address}  ` },
		});
		expect(done.statusCode).toBe(200);
		expect(exchanged[0]).toContain(`${DBX}/oidc/v1/token`);
		expect(exchanged[0]).toContain("code=c-1");
		expect(exchanged[0]).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A8020",
		);
		expect(exchanged[0]).toContain("code_verifier=");
		expect(await connections.list("tenant-1", "alice")).toEqual([
			expect.objectContaining({ id, kind: "databricks", status: "active" }),
		]);
		clock += 11 * 60_000;
		const late = await app.inject({
			method: "POST",
			url: "/v1/cloud-connections/databricks-sign-in/finish",
			headers: signed("alice"),
			payload: { address },
		});
		expect(late.statusCode).toBe(400);
	});
});
