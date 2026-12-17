import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { OidcAuth } from "./auth.js";
import {
	ConnectionService,
	InMemoryConnectionRows,
	type Refresher,
} from "./cloud-connections.js";
import type { KubeApi } from "./kube-client.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import type { RemoteJobConfig } from "./remote-job.js";
import { RemoteRunLauncher } from "./run-launcher.js";
import { parseSecretKeys, SecretBox } from "./secret-box.js";
import { InMemorySecretRows, TaskSecrets } from "./task-secrets.js";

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
	groupEditions: { "biz-group": "business" as const },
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

function bearer(sub: string, extra: Record<string, unknown> = {}) {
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
		...extra,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return { authorization: `Bearer ${header}.${payload}.${signature}` };
}

const config: RemoteJobConfig = {
	namespace: "ns",
	image: "img",
	apiUrl: "http://cp",
	serviceAccountName: "hitchquill-worker",
	activeDeadlineSeconds: 1000,
	ttlSecondsAfterFinished: 60,
	cpuRequest: "1",
	cpuLimit: "1",
	memoryRequest: "1Gi",
	memoryLimit: "1Gi",
	ephemeralStorageLimit: "1Gi",
};

const HOST = "https://acme-prod.cloud.databricks.com";
const DATABRICKS = {
	provider: "databricks",
	workspaceUrl: "https://dbc.example.test",
	refreshToken: "dbx-model-refresh",
	clientId: "databricks-cli",
};
const REPO = "https://gitlab.example/g/p.git";

/** A Databricks that rotates refresh tokens as the real one does: each
 * refresh token works once. The app's sign-ins start from these. */
function fakeDatabricks() {
	const valid = new Set(["app-rt", "bob-rt"]);
	let n = 0;
	const calls: string[] = [];
	const refresher: Refresher = async (_host, _client, token) => {
		calls.push(token);
		if (!valid.delete(token))
			return {
				ok: false,
				permanent: true,
				reason: "Databricks no longer accepts this sign-in.",
			};
		n += 1;
		const next = `server-rt-${n}`;
		valid.add(next);
		return {
			ok: true,
			grant: {
				accessToken: `access-${n}`,
				expiresIn: 3600,
				refreshToken: next,
			},
		};
	};
	return {
		refresher,
		calls,
		/** Databricks forgets every sign-in the server holds; only a new one works. */
		revoke: () => {
			valid.clear();
			valid.add("revoked-elsewhere");
		},
	};
}

let current: FastifyInstance | undefined;
afterEach(async () => {
	await current?.close();
});

function harness(options: { withKey?: boolean } = {}) {
	const withKey = options.withKey !== false;
	const secrets: Array<{ stringData?: Record<string, string> }> = [];
	const kube: KubeApi = {
		async createSecret(_ns, body) {
			secrets.push(body as never);
		},
		async createJob() {
			return { uid: "uid" };
		},
		async getJob() {
			return { uid: "uid", labels: {}, active: 1, succeeded: 0, failed: 0 };
		},
		async podFailure() {
			return undefined;
		},
		async patchSecret() {},
		async deleteJob() {},
		async deleteSecret() {},
	};
	const sealer = new OidcAuth(authOptions);
	const launcher = new RemoteRunLauncher({
		kube,
		config: { ...config, gitHosts: ["gitlab.example"] },
		issueWorkerToken: (input) => sealer.issueWorkerToken(input),
	});
	const db = fakeDatabricks();
	const box = new SecretBox(
		parseSecretKeys(`k1:${randomBytes(32).toString("base64")}`),
	);
	const rows = new InMemoryConnectionRows();
	const audit: Array<Record<string, unknown>> = [];
	const record = (event: Record<string, unknown>) => {
		audit.push(event);
	};
	const app = createApp({
		authOptions,
		operationalRepository: new InMemoryOperationalRepository(),
		remoteRunLauncher: launcher,
		connectionRows: rows,
		...(withKey
			? {
					cloudConnections: new ConnectionService({
						rows,
						box,
						refresher: db.refresher,
						slackRefresher: async (_host, _client, token) =>
							token === "slack-app-rt"
								? {
										ok: true,
										grant: {
											accessToken: "slack-access-1",
											expiresIn: 43200,
											refreshToken: "slack-server-rt-1",
										},
									}
								: {
										ok: false,
										permanent: true,
										reason: "Slack no longer accepts this sign-in.",
									},
						audit: record,
						env: {},
					}),
					taskSecrets: new TaskSecrets({
						rows: new InMemorySecretRows(),
						box,
						audit: record,
					}),
				}
			: {}),
	});
	current = app;
	const call = (
		method: "GET" | "POST" | "PUT" | "DELETE",
		url: string,
		user: string,
		payload?: unknown,
	) =>
		app.inject({
			method,
			url,
			headers: bearer(user),
			...(payload === undefined ? {} : { payload: payload as never }),
		});
	return { app, call, secrets, db, audit, rows };
}
type Harness = ReturnType<typeof harness>;

async function signIn(h: Harness, user = "alice", name = "prod") {
	h.db.calls.length = 0;
	const response = await h.call("POST", "/v1/cloud-connections", user, {
		name,
		host: HOST,
		refreshToken: user === "alice" ? "app-rt" : "bob-rt",
	});
	return response;
}

const start = (extra: Record<string, unknown> = {}) => ({
	idempotencyKey: `k-${Math.random()}`,
	repository: REPO,
	objective: "run the digest",
	modelCredential: DATABRICKS,
	gitCredential: { token: "glpat-x" },
	...extra,
});

describe("signing in once", () => {
	it("keeps the sign-in on the server and shows the app only what it needs", async () => {
		const h = harness();
		const response = await signIn(h);
		expect(response.statusCode).toBe(201);
		const body = JSON.stringify(response.json());
		expect(body).not.toMatch(/app-rt|server-rt|access-/);
		expect(response.json().connection).toMatchObject({
			name: "prod",
			host: HOST,
			status: "active",
		});
		const listed = await h.call("GET", "/v1/cloud-connections", "alice");
		expect(listed.json().connections).toHaveLength(1);
		expect(JSON.stringify(listed.json())).not.toMatch(
			/app-rt|server-rt|access-/,
		);
		expect(listed.json().consent).toMatch(/act as you/);
		// The server took over the chain: the app's own refresh token is spent.
		expect(h.db.calls).toEqual(["app-rt"]);
	});

	it("refuses an address that is not a Databricks workspace, and a sign-in Databricks refuses", async () => {
		const h = harness();
		const bad = await h.call("POST", "/v1/cloud-connections", "alice", {
			name: "prod",
			host: "https://169.254.169.254",
			refreshToken: "app-rt",
		});
		expect(bad.statusCode).toBe(400);
		const refused = await h.call("POST", "/v1/cloud-connections", "alice", {
			name: "prod",
			host: HOST,
			refreshToken: "never-issued",
		});
		expect(refused.statusCode).toBe(400);
		expect(
			(await h.call("GET", "/v1/cloud-connections", "alice")).json()
				.connections,
		).toEqual([]);
	});

	it("is the person's own: nobody else sees it, renews it, or removes it", async () => {
		const h = harness();
		const id = (await signIn(h)).json().connection.id as string;
		expect(
			(await h.call("GET", "/v1/cloud-connections", "bob")).json().connections,
		).toEqual([]);
		expect(
			(
				await h.call("POST", `/v1/cloud-connections/${id}/sign-in`, "bob", {
					refreshToken: "x",
				})
			).statusCode,
		).toBe(404);
		expect(
			(await h.call("DELETE", `/v1/cloud-connections/${id}`, "bob")).statusCode,
		).toBe(404);
		expect(
			(await h.call("DELETE", `/v1/cloud-connections/${id}`, "alice"))
				.statusCode,
		).toBe(204);
	});

	it("is for developers, and answers plainly when the server has no key", async () => {
		const h = harness();
		const business = await h.app.inject({
			method: "GET",
			url: "/v1/cloud-connections",
			headers: bearer("bella", { groups: ["biz-group"] }),
		});
		expect(business.statusCode).toBe(403);
		const none = harness({ withKey: false });
		const response = await none.call("GET", "/v1/cloud-connections", "alice");
		expect(response.statusCode).toBe(503);
		expect(response.json().error).toMatch(/HITCHQUILL_SECRET_KEYS/);
	});
});

describe("a task that uses a sign-in", () => {
	async function started(h: Harness, extra: Record<string, unknown> = {}) {
		const connection = (await signIn(h)).json().connection.id as string;
		const response = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({
				connections: [{ id: connection }],
				connectionsConsent: true,
				...extra,
			}),
		);
		return { connection, response };
	}

	it("needs the person to have agreed", async () => {
		const h = harness();
		const connection = (await signIn(h)).json().connection.id as string;
		const response = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({ connections: [{ id: connection }] }),
		);
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toMatch(/agree/);
		expect(h.secrets).toHaveLength(0);
	});

	it("cannot use another person's sign-in", async () => {
		const h = harness();
		const connection = (await signIn(h, "alice")).json().connection
			.id as string;
		const response = await h.call(
			"POST",
			"/v1/remote-tasks",
			"bob",
			start({
				connections: [{ id: connection }],
				connectionsConsent: true,
			}),
		);
		expect(response.statusCode).toBe(404);
		expect(h.secrets).toHaveLength(0);
	});

	it("gives the pod fresh tokens from its own token route, never a refresh token or anything else", async () => {
		const h = harness();
		const { connection, response } = await started(h);
		expect(response.statusCode).toBe(202);
		const id = response.json().run.id as string;
		const podToken = h.secrets[0]?.stringData?.["worker-token"] as string;
		// The pod's Secret holds no Databricks sign-in token of this connection.
		expect(JSON.stringify(h.secrets)).not.toMatch(/access-|server-rt|app-rt/);
		const got = await h.app.inject({
			method: "GET",
			url: `/v1/agent-runs/${id}/connections`,
			headers: { authorization: `Bearer ${podToken}` },
		});
		expect(got.statusCode).toBe(200);
		expect(got.headers["cache-control"]).toBe("no-store");
		const [item] = got.json().connections;
		expect(item).toMatchObject({
			id: connection,
			name: "prod",
			host: HOST,
			default: true,
			accessToken: expect.stringMatching(/^access-/),
		});
		expect(got.body).not.toMatch(/server-rt|app-rt|refresh/i);
	});

	it("is only for that run's own pod and only for sign-ins it declared", async () => {
		const h = harness();
		const { response } = await started(h);
		const id = response.json().run.id as string;
		// Another task with no sign-ins at all.
		const plain = await h.call("POST", "/v1/remote-tasks", "alice", start());
		const plainId = plain.json().run.id as string;
		const plainToken = h.secrets[1]?.stringData?.["worker-token"] as string;
		const podToken = h.secrets[0]?.stringData?.["worker-token"] as string;
		const none = await h.app.inject({
			method: "GET",
			url: `/v1/agent-runs/${plainId}/connections`,
			headers: { authorization: `Bearer ${plainToken}` },
		});
		expect(none.json().connections).toEqual([]);
		// One pod cannot ask on behalf of another run.
		const crossed = await h.app.inject({
			method: "GET",
			url: `/v1/agent-runs/${id}/connections`,
			headers: { authorization: `Bearer ${plainToken}` },
		});
		expect(crossed.statusCode).toBe(403);
		// The person's own token is not the pod's: tokens come only to a pod.
		expect(
			(await h.call("GET", `/v1/agent-runs/${id}/connections`, "alice"))
				.statusCode,
		).toBe(403);
		expect(
			(await h.call("GET", `/v1/agent-runs/${id}/connections`, "bob"))
				.statusCode,
		).toBe(403);
		expect(podToken).not.toBe(plainToken);
	});

	it("stops handing out tokens once the run is over", async () => {
		const h = harness();
		const { response } = await started(h);
		const id = response.json().run.id as string;
		const podToken = h.secrets[0]?.stringData?.["worker-token"] as string;
		await h.call("POST", `/v1/remote-tasks/${id}/cancel`, "alice");
		const got = await h.app.inject({
			method: "GET",
			url: `/v1/agent-runs/${id}/connections`,
			headers: { authorization: `Bearer ${podToken}` },
		});
		expect(got.statusCode).toBe(404);
	});

	it("fails to start with a plain message when the sign-in has lapsed, and starts nothing", async () => {
		const h = harness();
		const connection = (await signIn(h)).json().connection.id as string;
		h.db.revoke();
		// Force a renewal: the cached token is still good, so ask for a sign-in
		// with no life left by expiring it through a re-sign (a revoked chain).
		const row = await h.rows.get("tenant-1", connection);
		await h.rows.withLock("tenant-1", connection, async (_r, save) => {
			await save({
				accessExpiresAt: new Date(Date.now() - 1000).toISOString(),
			});
		});
		expect(row).toBeDefined();
		const response = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({
				connections: [{ id: connection }],
				connectionsConsent: true,
			}),
		);
		expect(response.statusCode).toBe(409);
		expect(response.json().error).toMatch(
			/needs to be done again in HitchQuill/,
		);
		expect(h.secrets).toHaveLength(0);
		const listed = await h.call("GET", "/v1/cloud-connections", "alice");
		expect(listed.json().connections[0]).toMatchObject({
			status: "needs_sign_in",
		});
		// Signing in again fixes it.
		const again = await h.call(
			"POST",
			`/v1/cloud-connections/${connection}/sign-in`,
			"alice",
			{ refreshToken: "revoked-elsewhere" },
		);
		expect(again.statusCode).toBe(200);
		expect(again.json().connection.status).toBe("active");
	});

	it("records issues and failures in the audit trail without a token in it", async () => {
		const h = harness();
		await started(h);
		const trail = JSON.stringify(h.audit);
		expect(trail).toContain("cloud-connection.create");
		expect(trail).toContain("cloud-connection.token-run-start");
		expect(trail).not.toMatch(/access-\d|server-rt|app-rt/);
	});
});

describe("the model on a stored sign-in", () => {
	const podConnections = async (h: Harness, runId: string, at: number) =>
		(
			await h.app.inject({
				method: "GET",
				url: `/v1/agent-runs/${runId}/connections`,
				headers: {
					authorization: `Bearer ${h.secrets[at]?.stringData?.["worker-token"]}`,
				},
			})
		).json().connections;

	it("uses the person's Databricks sign-in for the model when the task brings none, for the model only", async () => {
		const h = harness();
		const connection = (await signIn(h)).json().connection.id as string;
		const { modelCredential: _none, ...bare } = start();
		const response = await h.call("POST", "/v1/remote-tasks", "alice", bare);
		expect(response.statusCode).toBe(202);
		// Nothing of a sign-in goes in the pod's Secret: it asks for tokens.
		expect(h.secrets[0]?.stringData?.["model-credential"]).toBeUndefined();
		const [item] = await podConnections(h, response.json().run.id, 0);
		expect(item).toMatchObject({
			id: connection,
			model: true,
			modelOnly: true,
			accessToken: expect.stringMatching(/^access-/),
		});
	});

	it("uses a sign-in the task was given for both, and is told so", async () => {
		const h = harness();
		const connection = (await signIn(h)).json().connection.id as string;
		const { modelCredential: _none, ...bare } = start();
		const response = await h.call("POST", "/v1/remote-tasks", "alice", {
			...bare,
			connections: [{ id: connection }],
			connectionsConsent: true,
		});
		expect(response.statusCode).toBe(202);
		const [item] = await podConnections(h, response.json().run.id, 0);
		expect(item).toMatchObject({ id: connection, model: true, default: true });
		expect(item.modelOnly).toBeUndefined();
	});

	it("a task that brings its own sign-in keeps it, and links nothing for the model", async () => {
		const h = harness();
		await signIn(h);
		const response = await h.call("POST", "/v1/remote-tasks", "alice", start());
		expect(response.statusCode).toBe(202);
		expect(await podConnections(h, response.json().run.id, 0)).toEqual([]);
	});

	it("with no sign-in at all, says where to add one and starts nothing", async () => {
		const h = harness();
		const { modelCredential: _none, ...bare } = start();
		const response = await h.call("POST", "/v1/remote-tasks", "alice", bare);
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toMatch(/Sign-ins/);
		expect(h.secrets).toHaveLength(0);
	});
});

describe("a scheduled task's sign-ins and secrets", () => {
	async function task(h: Harness) {
		const created = await h.call("POST", "/v1/scheduled-tasks", "alice", {
			name: "Signals digest",
			prompt: "Run the digest",
			repository: REPO,
			schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
		});
		expect(created.statusCode).toBe(201);
		return created.json().task.id as string;
	}

	it("saves the sign-ins it uses only with the person's agreement, and only their own", async () => {
		const h = harness();
		const id = await task(h);
		const connection = (await signIn(h)).json().connection.id as string;
		const noConsent = await h.call(
			"PUT",
			`/v1/scheduled-tasks/${id}/connections`,
			"alice",
			{ connections: [{ id: connection }], consent: false },
		);
		expect(noConsent.statusCode).toBe(400);
		const theirs = (await signIn(h, "bob", "other")).json().connection
			.id as string;
		const stolen = await h.call(
			"PUT",
			`/v1/scheduled-tasks/${id}/connections`,
			"alice",
			{ connections: [{ id: theirs }], consent: true },
		);
		expect(stolen.statusCode).toBe(404);
		const saved = await h.call(
			"PUT",
			`/v1/scheduled-tasks/${id}/connections`,
			"alice",
			{ connections: [{ id: connection }], consent: true },
		);
		expect(saved.json().connections).toEqual([
			{ id: connection, default: true },
		]);
		// Bob cannot read or change another person's task.
		expect(
			(await h.call("GET", `/v1/scheduled-tasks/${id}/connections`, "bob"))
				.statusCode,
		).toBe(404);
	});

	it("starts every run of the task with its sign-ins, as one declared by the task", async () => {
		const h = harness();
		const id = await task(h);
		const connection = (await signIn(h)).json().connection.id as string;
		await h.call("PUT", `/v1/scheduled-tasks/${id}/connections`, "alice", {
			connections: [{ id: connection }],
			consent: true,
		});
		const run = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({ scheduledTaskId: id }),
		);
		expect(run.statusCode).toBe(202);
		const podToken = h.secrets[0]?.stringData?.["worker-token"] as string;
		const got = await h.app.inject({
			method: "GET",
			url: `/v1/agent-runs/${run.json().run.id}/connections`,
			headers: { authorization: `Bearer ${podToken}` },
		});
		expect(got.json().connections[0]).toMatchObject({
			id: connection,
			accessToken: expect.any(String),
		});
		// Another person cannot start a run of someone else's task.
		const other = await h.call(
			"POST",
			"/v1/remote-tasks",
			"bob",
			start({ scheduledTaskId: id }),
		);
		expect(other.statusCode).toBe(404);
	});

	it("keeps secrets sealed, lists names only, and gives them to a run as environment variables", async () => {
		const h = harness();
		const id = await task(h);
		const put = await h.call(
			"PUT",
			`/v1/scheduled-tasks/${id}/secrets`,
			"alice",
			{ values: { SLACK_TOKEN: "xoxb-very-secret", API_KEY: "k-9" } },
		);
		expect(put.statusCode).toBe(200);
		expect(put.body).not.toContain("xoxb");
		const names = await h.call(
			"GET",
			`/v1/scheduled-tasks/${id}/secrets`,
			"alice",
		);
		expect(names.json().secrets.map((s: { name: string }) => s.name)).toEqual([
			"API_KEY",
			"SLACK_TOKEN",
		]);
		expect(names.body).not.toContain("xoxb");
		const run = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({ scheduledTaskId: id }),
		);
		expect(run.statusCode).toBe(202);
		const env = JSON.parse(h.secrets[0]?.stringData?.env as string);
		expect(env).toEqual({ SLACK_TOKEN: "xoxb-very-secret", API_KEY: "k-9" });
		// Not in the prompt the model reads, nor in the run record.
		expect(h.secrets[0]?.stringData?.objective).not.toContain("xoxb");
		expect(JSON.stringify(run.json())).not.toContain("xoxb");
		// Names and a never-a-value trail.
		const trail = JSON.stringify(h.audit);
		expect(trail).toContain("task-secret.use");
		expect(trail).not.toContain("xoxb");
	});

	it("refuses names that change how things run, and other people's tasks", async () => {
		const h = harness();
		const id = await task(h);
		for (const name of [
			"PATH",
			"LD_PRELOAD",
			"HITCHQUILL_WORKER_TOKEN",
			"DATABRICKS_TOKEN",
			"lower",
		]) {
			const response = await h.call(
				"PUT",
				`/v1/scheduled-tasks/${id}/secrets`,
				"alice",
				{ values: { [name]: "x" } },
			);
			expect(response.statusCode, name).toBe(400);
		}
		expect(
			(
				await h.call("PUT", `/v1/scheduled-tasks/${id}/secrets`, "bob", {
					values: { OK_NAME: "x" },
				})
			).statusCode,
		).toBe(404);
		expect(
			(await h.call("GET", `/v1/scheduled-tasks/${id}/secrets`, "bob"))
				.statusCode,
		).toBe(404);
	});

	it("replaces and removes a secret, and deleting the task deletes them all", async () => {
		const h = harness();
		const id = await task(h);
		await h.call("PUT", `/v1/scheduled-tasks/${id}/secrets`, "alice", {
			values: { A_KEY: "1", B_KEY: "2" },
		});
		await h.call("PUT", `/v1/scheduled-tasks/${id}/secrets`, "alice", {
			values: { A_KEY: "11" },
		});
		expect(
			(
				await h.call(
					"DELETE",
					`/v1/scheduled-tasks/${id}/secrets/B_KEY`,
					"alice",
				)
			).statusCode,
		).toBe(204);
		expect(
			(
				await h.call(
					"DELETE",
					`/v1/scheduled-tasks/${id}/secrets/B_KEY`,
					"alice",
				)
			).statusCode,
		).toBe(404);
		await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({ scheduledTaskId: id }),
		);
		expect(JSON.parse(h.secrets[0]?.stringData?.env as string)).toEqual({
			A_KEY: "11",
		});
		expect(
			(await h.call("DELETE", `/v1/scheduled-tasks/${id}`, "alice")).statusCode,
		).toBe(204);
		// The id may be reused by nobody, but even so nothing of it is left to read.
		expect(
			(await h.call("GET", `/v1/scheduled-tasks/${id}/secrets`, "alice"))
				.statusCode,
		).toBe(404);
	});

	it("one-off secrets reach the pod's Secret and nowhere else", async () => {
		const h = harness();
		const run = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({ secrets: { STOCK_API_KEY: "sk-onetime-1" } }),
		);
		expect(run.statusCode).toBe(202);
		const pod = h.secrets[0]?.stringData ?? {};
		expect(JSON.parse(pod.env as string)).toEqual({
			STOCK_API_KEY: "sk-onetime-1",
		});
		expect(pod.objective).not.toContain("sk-onetime-1");
		expect(JSON.stringify(run.json())).not.toContain("sk-onetime-1");
		const bad = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({ secrets: { PATH: "/x" } }),
		);
		expect(bad.statusCode).toBe(400);
		expect(bad.json().error).toMatch(/PATH/);
	});

	it("a run of the task whose sign-in lapsed fails plainly, and starts nothing", async () => {
		const h = harness();
		const id = await task(h);
		const connection = (await signIn(h)).json().connection.id as string;
		await h.call("PUT", `/v1/scheduled-tasks/${id}/connections`, "alice", {
			connections: [{ id: connection }],
			consent: true,
		});
		h.db.revoke();
		await h.rows.withLock("tenant-1", connection, async (_r, save) => {
			await save({
				accessExpiresAt: new Date(Date.now() - 1000).toISOString(),
			});
		});
		const run = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({ scheduledTaskId: id }),
		);
		expect(run.statusCode).toBe(409);
		expect(run.json().error).toMatch(/needs to be done again in HitchQuill/);
		expect(h.secrets).toHaveLength(0);
	});
});

describe("rotating the master key", () => {
	it("re-wraps everything stored when the server starts with HITCHQUILL_SECRET_REWRAP", async () => {
		const first = `k1:${randomBytes(32).toString("base64")}`;
		const second = `k2:${randomBytes(32).toString("base64")}`;
		const rows = new InMemorySecretRows();
		await new TaskSecrets({
			rows,
			box: new SecretBox(parseSecretKeys(first)),
		}).set("tenant-1", "alice", "task-1", { SLACK_TOKEN: "xoxb-value-1" });
		const before = process.env.HITCHQUILL_SECRET_KEYS;
		process.env.HITCHQUILL_SECRET_KEYS = `${second},${first}`;
		process.env.HITCHQUILL_SECRET_REWRAP = "true";
		try {
			const app = createApp({
				authOptions,
				operationalRepository: new InMemoryOperationalRepository(),
				taskSecrets: new TaskSecrets({
					rows,
					box: new SecretBox(parseSecretKeys(`${second},${first}`)),
				}),
			});
			current = app;
			await app.ready();
		} finally {
			if (before === undefined) delete process.env.HITCHQUILL_SECRET_KEYS;
			else process.env.HITCHQUILL_SECRET_KEYS = before;
			delete process.env.HITCHQUILL_SECRET_REWRAP;
		}
		// Only the new key is needed to read it now.
		expect(
			await new TaskSecrets({
				rows,
				box: new SecretBox(parseSecretKeys(second)),
			}).valuesForRun("tenant-1", "alice", "task-1", "run-1"),
		).toEqual({ SLACK_TOKEN: "xoxb-value-1" });
	});
});

describe("a Slack sign-in for cloud tasks", () => {
	const SLACK = {
		kind: "slack",
		name: "slack",
		clientId: "10924691317.12561452943302",
		refreshToken: "slack-app-rt",
	};
	async function task(h: Harness) {
		const created = await h.call("POST", "/v1/scheduled-tasks", "alice", {
			name: "Channel scan",
			prompt: "Scan the channel",
			repository: REPO,
			schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
		});
		return created.json().task.id as string;
	}
	const podToken = (h: Harness) =>
		h.secrets.at(-1)?.stringData?.["worker-token"] as string;
	const podConnections = async (h: Harness, runId: string) =>
		(
			await h.app.inject({
				method: "GET",
				url: `/v1/agent-runs/${runId}/connections`,
				headers: { authorization: `Bearer ${podToken(h)}` },
			})
		).json().connections as Array<Record<string, unknown>>;

	it("is kept at Slack's own address, and needs the app's client id", async () => {
		const h = harness();
		const missing = await h.call("POST", "/v1/cloud-connections", "alice", {
			...SLACK,
			clientId: undefined,
		});
		expect(missing.statusCode).toBe(400);
		const made = await h.call("POST", "/v1/cloud-connections", "alice", {
			...SLACK,
			// Whatever address the app sends, the sign-in is only ever at Slack.
			host: "https://evil.example.test",
		});
		expect(made.statusCode).toBe(201);
		expect(made.json().connection).toMatchObject({
			kind: "slack",
			host: "https://slack.com",
		});
		const listed = await h.call("GET", "/v1/cloud-connections", "alice");
		expect(JSON.stringify(listed.json())).not.toMatch(
			/slack-app-rt|slack-server-rt/,
		);
		const refused = await h.call("POST", "/v1/cloud-connections", "alice", {
			...SLACK,
			name: "again",
			refreshToken: "not-a-real-token",
		});
		expect(refused.statusCode).toBe(400);
		expect(refused.json().error).toMatch(/Slack did not accept/);
	});

	it("lets a run post only when its task was approved to, and only for Slack", async () => {
		const h = harness();
		const id = await task(h);
		const slack = (
			await h.call("POST", "/v1/cloud-connections", "alice", SLACK)
		).json().connection.id as string;
		const dbx = (await signIn(h)).json().connection.id as string;
		const saved = await h.call(
			"PUT",
			`/v1/scheduled-tasks/${id}/connections`,
			"alice",
			{
				connections: [
					{ id: slack, post: true },
					// Approval means nothing for Databricks; it is dropped.
					{ id: dbx, post: true },
				],
				consent: true,
			},
		);
		expect(saved.json().connections).toEqual([
			{ id: slack, default: true, post: true },
			{ id: dbx, default: false },
		]);
		const run = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({ scheduledTaskId: id }),
		);
		expect(run.statusCode).toBe(202);
		const byId = Object.fromEntries(
			(await podConnections(h, run.json().run.id)).map((item) => [
				item.id,
				item,
			]),
		);
		expect(byId[slack]).toMatchObject({
			kind: "slack",
			mayPost: true,
			accessToken: "slack-access-1",
		});
		expect(byId[dbx]).not.toHaveProperty("mayPost");
	});

	it("reads only unless the approval was given", async () => {
		const h = harness();
		const id = await task(h);
		const slack = (
			await h.call("POST", "/v1/cloud-connections", "alice", SLACK)
		).json().connection.id as string;
		await h.call("PUT", `/v1/scheduled-tasks/${id}/connections`, "alice", {
			connections: [{ id: slack }],
			consent: true,
		});
		const run = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			start({ scheduledTaskId: id }),
		);
		expect((await podConnections(h, run.json().run.id))[0]).toMatchObject({
			kind: "slack",
			mayPost: false,
		});
	});
});
