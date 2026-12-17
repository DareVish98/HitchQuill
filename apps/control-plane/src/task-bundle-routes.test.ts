import { generateKeyPairSync, sign } from "node:crypto";
import { packBundle } from "@hitchquill/core/task-bundle";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { OidcAuth } from "./auth.js";
import type { KubeApi } from "./kube-client.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import type { RemoteJobConfig } from "./remote-job.js";
import { RemoteRunLauncher, StaticGitCredentials } from "./run-launcher.js";
import { InMemoryTaskBundles } from "./task-bundles.js";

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

const DATABRICKS = {
	provider: "databricks",
	workspaceUrl: "https://dbc.example.test",
	refreshToken: "dbx-refresh-for-this-task",
	clientId: "databricks-cli",
};
const DAILY = { kind: "daily", time: "09:00", timezone: "UTC" };
const REPO = "https://gitlab.example/g/p.git";

function harness(options: { launcher?: boolean } = {}) {
	const secrets: Array<{ stringData?: Record<string, string> }> = [];
	const jobs: Array<Record<string, unknown>> = [];
	const kube: KubeApi = {
		async createSecret(_ns, body) {
			secrets.push(body as never);
		},
		async createJob(_ns, job) {
			jobs.push(job);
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
	// No shared git credential: a task with no repository must not need one.
	const launcher =
		options.launcher === false
			? undefined
			: new RemoteRunLauncher({
					kube,
					config: { ...config, gitHosts: ["gitlab.example"] },
					issueWorkerToken: (input) => sealer.issueWorkerToken(input),
				});
	const bundles = new InMemoryTaskBundles();
	const app = createApp({
		authOptions,
		operationalRepository: new InMemoryOperationalRepository(),
		taskBundles: bundles,
		...(launcher ? { remoteRunLauncher: launcher } : {}),
	});
	current = app;
	const call = (
		method: "GET" | "POST" | "PUT" | "DELETE",
		url: string,
		user: string,
		payload?: unknown,
		extra: Record<string, unknown> = {},
	) =>
		app.inject({
			method,
			url,
			headers: bearer(user, extra),
			...(payload === undefined ? {} : { payload: payload as never }),
		});
	const upload = (user: string, data: Buffer, extra = {}) =>
		app.inject({
			method: "POST",
			url: "/v1/remote-tasks/bundles",
			headers: {
				...bearer(user, extra),
				"content-type": "application/gzip",
			},
			payload: data,
		});
	return { app, secrets, jobs, bundles, call, upload };
}
type Harness = ReturnType<typeof harness>;

let current: FastifyInstance | undefined;
afterEach(async () => {
	delete process.env.HITCHQUILL_TASK_BUNDLE_OWNER_MAX_MB;
	await current?.close();
});

const files = (extra: Record<string, string> = {}) =>
	packBundle([
		{ path: "digest/PROMPT.md", data: Buffer.from("do the digest") },
		{ path: "digest/run.py", data: Buffer.from("print(1)"), mode: 0o755 },
		...Object.entries(extra).map(([path, text]) => ({
			path,
			data: Buffer.from(text),
		})),
	]);

async function uploaded(h: Harness, user = "alice") {
	const response = await h.upload(user, files().data);
	expect(response.statusCode).toBe(201);
	return response.json().bundle as { id: string; fileCount: number };
}

const startBody = (extra: Record<string, unknown> = {}) => ({
	idempotencyKey: "k1",
	objective: "run the digest",
	modelCredential: DATABRICKS,
	...extra,
});

describe("uploading the files a task brings", () => {
	it("keeps a checked bundle for its owner and says what is in it", async () => {
		const h = harness();
		const bundle = await uploaded(h);
		expect(bundle.fileCount).toBe(2);
		const stored = await h.bundles.meta("tenant-1", bundle.id);
		expect(stored).toMatchObject({
			owner: "alice",
			kind: "input",
			fileCount: 2,
		});
		expect(stored?.expiresAt).toBeTruthy();
		expect(stored?.manifest.map((entry) => entry.path)).toEqual([
			"digest/PROMPT.md",
			"digest/run.py",
		]);
	});

	it("refuses what is not a bundle, and says why", async () => {
		const h = harness();
		const text = await h.upload("alice", Buffer.from("just text"));
		expect(text.statusCode).toBe(400);
		expect(text.json().error).toMatch(/not a gzip file/);
		const json = await h.call("POST", "/v1/remote-tasks/bundles", "alice", {
			files: [],
		});
		expect(json.statusCode).toBe(415);
	});

	it("is for developers, and only where tasks are switched on", async () => {
		const business = harness();
		expect(
			(
				await business.upload("bella", files().data, {
					groups: ["biz-group"],
				})
			).statusCode,
		).toBe(403);
		const off = harness({ launcher: false });
		expect((await off.upload("alice", files().data)).statusCode).toBe(503);
	});

	it("keeps what one person stores within a limit", async () => {
		process.env.HITCHQUILL_TASK_BUNDLE_OWNER_MAX_MB = "0.0001";
		const h = harness();
		const response = await h.upload("alice", files().data);
		expect(response.statusCode).toBe(413);
		expect(response.json().error).toMatch(/files kept for tasks/);
	});

	it("lets the owner delete files, and nobody else", async () => {
		const h = harness();
		const bundle = await uploaded(h);
		expect(
			(await h.call("DELETE", `/v1/remote-tasks/bundles/${bundle.id}`, "bob"))
				.statusCode,
		).toBe(404);
		expect(
			(await h.call("DELETE", `/v1/remote-tasks/bundles/${bundle.id}`, "alice"))
				.statusCode,
		).toBe(204);
		expect(await h.bundles.meta("tenant-1", bundle.id)).toBeUndefined();
	});

	it("forgets what has expired", async () => {
		const h = harness();
		const bundle = await uploaded(h);
		expect(await h.bundles.purge(new Date(Date.now() + 1_000))).toBe(0);
		expect(
			await h.bundles.purge(new Date(Date.now() + 40 * 24 * 60 * 60_000)),
		).toBe(1);
		expect(await h.bundles.meta("tenant-1", bundle.id)).toBeUndefined();
	});
});

describe("starting a task with no repository", () => {
	it("launches a pod with no git sign-in, from the person's files", async () => {
		const h = harness();
		const bundle = await uploaded(h);
		const response = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			startBody({ bundleId: bundle.id }),
		);
		expect(response.statusCode).toBe(202);
		const run = response.json().run;
		expect(run.bundleId).toBe(bundle.id);
		expect(run.repository).toBeUndefined();
		// Nothing to clone or push: the pod gets no git credential at all.
		const secret = h.secrets[0]?.stringData ?? {};
		expect(secret["git-token"]).toBeUndefined();
		expect(secret["git-oauth"]).toBeUndefined();
		expect(secret.objective).toBe("run the digest");
		const containers = (
			h.jobs[0] as {
				spec: {
					template: {
						spec: { containers: Array<{ env: Array<{ name: string }> }> };
					};
				};
			}
		).spec.template.spec.containers;
		const names = containers[0]?.env.map((item) => item.name) ?? [];
		expect(names).not.toContain("HITCHQUILL_GIT_TOKEN_FILE");
		expect(names).toContain("HITCHQUILL_RUN_ID");
	});

	it("still needs the git sign-in for a repository, as before", async () => {
		const h = harness();
		const response = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			startBody({ repository: REPO }),
		);
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toMatch(/GitLab credential is required/);
		const withToken = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			startBody({ repository: REPO, gitCredential: { token: "glpat-user" } }),
		);
		expect(withToken.statusCode).toBe(202);
		expect(h.secrets[0]?.stringData?.["git-token"]).toBe("glpat-user");
	});

	it("starts with no source only when it says so outright", async () => {
		const h = harness();
		const bundle = await uploaded(h);
		// Neither, unmarked: refused, nothing launched.
		const neither = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			startBody(),
		);
		expect(neither.statusCode).toBeGreaterThanOrEqual(400);
		// The marker with a source: contradictory.
		const contradiction = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			startBody({ workspace: "empty", bundleId: bundle.id }),
		);
		expect(contradiction.statusCode).toBeGreaterThanOrEqual(400);
		expect(h.secrets).toHaveLength(0);
		// An empty task needs no git sign-in at all, and holds neither source.
		const empty = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			startBody({ workspace: "empty" }),
		);
		expect(empty.statusCode).toBe(202);
		expect(empty.json().run.repository).toBeUndefined();
		expect(empty.json().run.bundleId).toBeUndefined();
		expect(h.secrets[0]?.stringData?.["git-token"]).toBeUndefined();
	});

	it("takes files together with a repository, which is cloned as before", async () => {
		const h = harness();
		const bundle = await uploaded(h);
		const response = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			startBody({
				repository: REPO,
				bundleId: bundle.id,
				gitCredential: { token: "glpat-user" },
			}),
		);
		expect(response.statusCode).toBe(202);
		expect(response.json().run.repository).toBe(REPO);
		expect(response.json().run.bundleId).toBe(bundle.id);
	});

	it("will not run someone else's files, or ones that are gone", async () => {
		const h = harness();
		const bundle = await uploaded(h, "alice");
		const theirs = await h.call(
			"POST",
			"/v1/remote-tasks",
			"bob",
			startBody({ bundleId: bundle.id }),
		);
		expect(theirs.statusCode).toBe(400);
		expect(theirs.json().error).toMatch(/files for this task are gone/);
		const missing = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			startBody({ bundleId: "11111111-1111-4111-8111-111111111111" }),
		);
		expect(missing.statusCode).toBe(400);
		expect(h.secrets).toHaveLength(0);
	});
});

describe("the pod and its files", () => {
	async function running() {
		const h = harness();
		const bundle = await uploaded(h);
		const started = await h.call(
			"POST",
			"/v1/remote-tasks",
			"alice",
			startBody({ bundleId: bundle.id }),
		);
		const id = started.json().run.id as string;
		const token = h.secrets[0]?.stringData?.["worker-token"] as string;
		return { h, id, bundle, worker: { authorization: `Bearer ${token}` } };
	}

	it("hands the pod its own run's files, and only the pod", async () => {
		const { h, id, bundle, worker } = await running();
		const got = await h.app.inject({
			method: "GET",
			url: `/v1/agent-runs/${id}/bundle`,
			headers: worker,
		});
		expect(got.statusCode).toBe(200);
		expect(got.headers["content-type"]).toContain("application/gzip");
		const stored = await h.bundles.read("tenant-1", bundle.id);
		expect(
			Buffer.compare(got.rawPayload, stored?.data ?? Buffer.alloc(0)),
		).toBe(0);
		// The person themselves, even the owner, is not the pod.
		const owner = await h.call("GET", `/v1/agent-runs/${id}/bundle`, "alice");
		expect(owner.statusCode).toBe(403);
	});

	it("keeps another pod out", async () => {
		const first = await running();
		const second = await running();
		const other = await first.h.app.inject({
			method: "GET",
			url: `/v1/agent-runs/${second.id}/bundle`,
			headers: first.worker,
		});
		expect(other.statusCode).toBe(403);
	});

	it("takes what the task wrote, replaces it when saved again, and gives it to the owner", async () => {
		const { h, id, worker } = await running();
		const save = (text: string) =>
			h.app.inject({
				method: "POST",
				url: `/v1/agent-runs/${id}/outputs`,
				headers: { ...worker, "content-type": "application/gzip" },
				payload: packBundle([
					{ path: "outputs/REPORT.md", data: Buffer.from(text) },
				]).data,
			});
		expect((await save("first")).statusCode).toBe(201);
		const second = await save("second draft");
		expect(second.json()).toMatchObject({ files: 1 });
		const listed = await h.call(
			"GET",
			`/v1/remote-tasks/${id}/outputs/files`,
			"alice",
		);
		expect(listed.json().outputs.files).toEqual([
			{ path: "outputs/REPORT.md", size: 12 },
		]);
		const download = await h.call(
			"GET",
			`/v1/remote-tasks/${id}/outputs`,
			"alice",
		);
		expect(download.statusCode).toBe(200);
		expect(download.headers["content-type"]).toContain("application/gzip");
		// Another person is told there is no such task.
		expect(
			(await h.call("GET", `/v1/remote-tasks/${id}/outputs`, "bob")).statusCode,
		).toBe(404);
		expect(
			(await h.call("GET", `/v1/remote-tasks/${id}/outputs/files`, "bob"))
				.statusCode,
		).toBe(404);
	});

	it("refuses outputs that are not a bundle, from anyone but that run's pod", async () => {
		const { h, id, worker } = await running();
		const bad = await h.app.inject({
			method: "POST",
			url: `/v1/agent-runs/${id}/outputs`,
			headers: { ...worker, "content-type": "application/gzip" },
			payload: Buffer.from("junk"),
		});
		expect(bad.statusCode).toBe(400);
		const person = await h.app.inject({
			method: "POST",
			url: `/v1/agent-runs/${id}/outputs`,
			headers: { ...bearer("alice"), "content-type": "application/gzip" },
			payload: packBundle([{ path: "a", data: Buffer.from("x") }]).data,
		});
		expect(person.statusCode).toBeGreaterThanOrEqual(403);
	});

	it("lets the pod report how many files it saved, and no more", async () => {
		const { h, id, worker } = await running();
		const send = (payload: Record<string, unknown>) =>
			h.app.inject({
				method: "POST",
				url: `/v1/agent-runs/${id}/events`,
				headers: worker,
				payload: { commandId: `c-${Math.random()}`, type: "progress", payload },
			});
		expect((await send({ outputFiles: 3, outputBytes: 1200 })).statusCode).toBe(
			202,
		);
		expect((await send({ bundleId: "x" })).statusCode).toBe(403);
	});
});

describe("scheduled tasks with files", () => {
	const scheduled = (extra: Record<string, unknown> = {}) => ({
		name: "Signals digest",
		prompt: "Run the digest",
		schedule: DAILY,
		...extra,
	});

	it("keeps the files with the task, and starts every run from them", async () => {
		const h = harness();
		const bundle = await uploaded(h);
		const created = await h.call(
			"POST",
			"/v1/scheduled-tasks",
			"alice",
			scheduled({ bundleId: bundle.id }),
		);
		expect(created.statusCode).toBe(201);
		const task = created.json().task;
		expect(task).toMatchObject({ bundleId: bundle.id, repository: null });
		// They no longer expire, and cannot be deleted from under the task.
		expect((await h.bundles.meta("tenant-1", bundle.id))?.scheduledTaskId).toBe(
			task.id,
		);
		expect((await h.bundles.meta("tenant-1", bundle.id))?.expiresAt).toBe(
			undefined,
		);
		expect(
			(await h.call("DELETE", `/v1/remote-tasks/bundles/${bundle.id}`, "alice"))
				.statusCode,
		).toBe(409);
		// Run now: the server has no Databricks sign-in for the person, so the
		// run waits for their computer, with the files named, not a repository.
		const run = await h.call(
			"POST",
			`/v1/scheduled-tasks/${task.id}/run-now`,
			"alice",
		);
		expect(run.statusCode).toBe(202);
		expect(run.json().run.status).toBe("waiting");
		const waiting = await h.call("GET", "/v1/scheduled-tasks/waiting", "alice");
		const launch = waiting.json().waiting[0].launch;
		expect(launch.bundleId).toBe(bundle.id);
		expect(launch.repository).toBeUndefined();
		// The pod, not the server, tells the task where its files are.
		expect(launch.objective).not.toContain("Your files are in");
		expect(launch.objective).toContain("Run the digest");
	});

	it("takes a repository, files, both, or nothing said outright; never nothing by accident", async () => {
		const h = harness();
		const bundle = await uploaded(h);
		// Neither, with no marker: an old or buggy client. Refused.
		const forgot = await h.call(
			"POST",
			"/v1/scheduled-tasks",
			"alice",
			scheduled({}),
		);
		expect(forgot.statusCode).toBe(400);
		expect(JSON.stringify(forgot.json())).toMatch(/workspace: \\"empty\\"/);
		// The marker and a source contradict each other.
		for (const extra of [
			{ workspace: "empty", bundleId: bundle.id },
			{ workspace: "empty", repository: REPO },
		]) {
			const response = await h.call(
				"POST",
				"/v1/scheduled-tasks",
				"alice",
				scheduled(extra),
			);
			expect(response.statusCode).toBe(400);
		}
		// Both a repository and files is a task with extras.
		const both = await h.call(
			"POST",
			"/v1/scheduled-tasks",
			"alice",
			scheduled({ bundleId: bundle.id, repository: REPO }),
		);
		expect(both.statusCode).toBe(201);
		expect(both.json().task.repository).toBe(REPO);
		expect(both.json().task.bundleId).toBe(bundle.id);
		// Said outright, an empty task is fine, and runs with no source.
		const empty = await h.call(
			"POST",
			"/v1/scheduled-tasks",
			"alice",
			scheduled({ workspace: "empty" }),
		);
		expect(empty.statusCode).toBe(201);
		expect(empty.json().task.workspace).toBe("empty");
		expect(empty.json().task.repository).toBeNull();
		expect(empty.json().task.bundleId).toBeNull();
		const run = await h.call(
			"POST",
			`/v1/scheduled-tasks/${empty.json().task.id}/run-now`,
			"alice",
		);
		expect(run.statusCode).toBe(202);
		const waiting = await h.call("GET", "/v1/scheduled-tasks/waiting", "alice");
		const launch = waiting
			.json()
			.waiting.find(
				(entry: { task: { id: string } }) =>
					entry.task.id === empty.json().task.id,
			).launch;
		expect(launch.workspace).toBe("empty");
		expect(launch.repository).toBeUndefined();
		expect(launch.bundleId).toBeUndefined();
	});

	it("will not take someone else's files", async () => {
		const h = harness();
		const bundle = await uploaded(h, "bob");
		const response = await h.call(
			"POST",
			"/v1/scheduled-tasks",
			"alice",
			scheduled({ bundleId: bundle.id }),
		);
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toMatch(/files for this task are gone/);
	});

	it("swaps the files when the task is edited, and drops them when it is deleted", async () => {
		const h = harness();
		const first = await uploaded(h);
		const created = await h.call(
			"POST",
			"/v1/scheduled-tasks",
			"alice",
			scheduled({ bundleId: first.id }),
		);
		const task = created.json().task;
		const second = await uploaded(h);
		const edited = await h.call(
			"PUT",
			`/v1/scheduled-tasks/${task.id}`,
			"alice",
			{ ...scheduled({ bundleId: second.id }), version: task.version },
		);
		expect(edited.statusCode).toBe(200);
		expect(await h.bundles.meta("tenant-1", first.id)).toBeUndefined();
		expect((await h.bundles.meta("tenant-1", second.id))?.scheduledTaskId).toBe(
			task.id,
		);
		// Moved to a repository, it lets go of its files.
		const moved = await h.call(
			"PUT",
			`/v1/scheduled-tasks/${task.id}`,
			"alice",
			{
				...scheduled({ repository: REPO }),
				version: edited.json().task.version,
			},
		);
		expect(moved.statusCode).toBe(200);
		expect(moved.json().task).toMatchObject({
			bundleId: null,
			repository: REPO,
		});
		expect(await h.bundles.meta("tenant-1", second.id)).toBeUndefined();
		// And a deleted task takes its files with it.
		const third = await uploaded(h);
		const other = await h.call(
			"POST",
			"/v1/scheduled-tasks",
			"alice",
			scheduled({ bundleId: third.id }),
		);
		expect(
			(
				await h.call(
					"DELETE",
					`/v1/scheduled-tasks/${other.json().task.id}`,
					"alice",
				)
			).statusCode,
		).toBe(204);
		expect(await h.bundles.meta("tenant-1", third.id)).toBeUndefined();
	});
});
