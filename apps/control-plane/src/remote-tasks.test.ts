import { generateKeyPairSync, sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { OidcAuth, workerScopeAllows } from "./auth.js";
import type { KubeApi } from "./kube-client.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import type { RemoteJobConfig } from "./remote-job.js";
import { RemoteRunLauncher, StaticGitCredentials } from "./run-launcher.js";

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

function harness(
	options: {
		failJob?: boolean;
		launcher?: boolean;
		gitHosts?: string[];
		shared?: boolean;
		/** The Job has failed and the pod left this behind. */
		podDied?: { reason?: string; exitCode?: number; message?: string };
	} = {},
) {
	const jobs: Array<Record<string, unknown>> = [];
	/** How far the app's clock has been moved on, so a test can let a task age. */
	let minutesAhead = 0;
	const secrets: Array<Record<string, { [k: string]: string }>> = [];
	const calls: string[] = [];
	const kube: KubeApi = {
		async createSecret(_ns, body) {
			secrets.push(body as never);
		},
		async createJob(_ns, job) {
			jobs.push(job);
			if (options.failJob) throw new Error("quota exceeded");
			return { uid: "uid" };
		},
		async getJob() {
			return options.podDied
				? { uid: "uid", labels: {}, active: 0, succeeded: 0, failed: 1 }
				: { uid: "uid", labels: {}, active: 1, succeeded: 0, failed: 0 };
		},
		async podFailure() {
			return options.podDied;
		},
		async patchSecret() {},
		async deleteJob(_ns, name) {
			calls.push(`deleteJob:${name}`);
		},
		async deleteSecret() {},
	};
	const sealer = new OidcAuth(authOptions);
	const launcher =
		options.launcher === false
			? undefined
			: new RemoteRunLauncher({
					kube,
					config: {
						...config,
						gitHosts: options.gitHosts,
						profiles: {
							toolchain: {
								image: "registry.example/tools:1",
								description: ".NET 8, Node 22, Python 3",
								memoryLimit: "8Gi",
							},
						},
						forwardedEnv: ["PACKAGE_FEED_USERNAME", "PACKAGE_FEED_TOKEN"],
					},
					...(options.shared === false
						? {}
						: { git: new StaticGitCredentials("glpat-1") }),
					issueWorkerToken: (input) => sealer.issueWorkerToken(input),
				});
	const app = createApp({
		authOptions,
		operationalRepository: new InMemoryOperationalRepository(),
		...(launcher ? { remoteRunLauncher: launcher } : {}),
		now: () => new Date(Date.now() + minutesAhead * 60_000),
	});
	return {
		app,
		secrets,
		calls,
		jobs,
		advance: (minutes: number) => {
			minutesAhead += minutes;
		},
	};
}

let current: FastifyInstance | undefined;
afterEach(async () => current?.close());

/** A task's own Databricks sign-in, as the app sends it. */
const DATABRICKS = {
	provider: "databricks",
	workspaceUrl: "https://dbc.example.test",
	refreshToken: "dbx-refresh-for-this-task",
	clientId: "databricks-cli",
};

const body = (extra: Record<string, unknown> = {}) => ({
	idempotencyKey: "k1",
	repository: "https://gitlab.example/g/p.git",
	baseRef: "main",
	objective: "refactor the parser",
	modelCredential: DATABRICKS,
	...extra,
});

async function start(h: ReturnType<typeof harness>, sub = "alice") {
	current = h.app;
	const response = await h.app.inject({
		method: "POST",
		url: "/v1/remote-tasks",
		headers: bearer(sub),
		payload: body(),
	});
	return response;
}

describe("starting a remote task", () => {
	it("lets an ordinary developer start one and launches the pod", async () => {
		const h = harness();
		const response = await start(h);
		expect(response.statusCode).toBe(202);
		const run = response.json().run;
		expect(run).toMatchObject({
			status: "queued",
			createdBy: "alice",
			owner: "alice",
		});
		// The objective went to Kubernetes, not into the stored run.
		expect(JSON.stringify(run)).not.toContain("refactor the parser");
		expect(h.secrets[0]?.stringData?.objective).toBe("refactor the parser");
	});

	it("does not launch twice for a repeated request", async () => {
		const h = harness();
		await start(h);
		const again = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body(),
		});
		expect(again.statusCode).toBe(200);
		expect(h.secrets).toHaveLength(1);
	});

	it("is unavailable when remote tasks are not configured", async () => {
		const h = harness({ launcher: false });
		expect((await start(h)).statusCode).toBe(503);
	});

	it("is for developers, not business users", async () => {
		const h = harness();
		current = h.app;
		const response = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("bella", { groups: ["biz-group"] }),
			payload: body(),
		});
		expect(response.statusCode).toBe(403);
		expect(h.secrets).toHaveLength(0);
	});

	it("rejects a non-https repository", async () => {
		const h = harness();
		current = h.app;
		const response = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({ repository: "http://gitlab.example/g/p.git" }),
		});
		expect(response.statusCode).toBeGreaterThanOrEqual(400);
		expect(response.statusCode).toBeLessThan(500);
	});

	it("marks the run failed when the pod cannot be created", async () => {
		const h = harness({ failJob: true });
		const response = await start(h);
		expect(response.statusCode).toBe(502);
		expect(response.json().error).toBe("the task could not be started");
		const view = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${response.json().runId}`,
			headers: bearer("alice"),
		});
		expect(view.json().run.status).toBe("failed");
	});
});

describe("what is in the pod", () => {
	const startWith = (
		h: ReturnType<typeof harness>,
		extra: Record<string, unknown>,
	) => {
		current = h.app;
		return h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body(extra),
		});
	};
	// biome-ignore lint/suspicious/noExplicitAny: walking an untyped manifest
	type Any = any;

	it("applies what the admin decided about commands to the next task, and only an admin can decide", async () => {
		const h = harness();
		current = h.app;
		const admin = bearer("pat", { roles: ["admin"] });
		const put = (headers: Record<string, string>, payload: unknown) =>
			h.app.inject({
				method: "PUT",
				url: "/v1/admin/remote-task-policy",
				headers,
				payload: payload as never,
			});
		const get = (headers: Record<string, string>) =>
			h.app.inject({
				method: "GET",
				url: "/v1/admin/remote-task-policy",
				headers,
			});
		const envOf = (index: number) =>
			(h.jobs[index] as Any).spec.template.spec.containers[0].env as Array<{
				name: string;
				value: string;
			}>;
		// Nothing decided: the deployment's setting, and an admin sees that.
		expect((await get(admin)).json()).toMatchObject({
			commands: "default",
			programs: [],
			version: 0,
			deploymentAllowsCommands: false,
		});
		await startWith(h, {});
		expect(envOf(0).map((e) => e.name)).not.toContain(
			"HITCHQUILL_WORKER_ALLOW_COMMANDS",
		);
		// People cannot read or change it; bad input is refused.
		expect((await get(bearer("alice"))).statusCode).toBe(403);
		expect(
			(await put(bearer("alice"), { commands: "allow", programs: [] }))
				.statusCode,
		).toBe(403);
		for (const bad of [
			{ commands: "maybe", programs: [] },
			{ commands: "allow", programs: ["has space"] },
			{ commands: "allow", programs: ["x".repeat(65)] },
			{ commands: "allow", programs: [], extra: 1 },
			{ commands: "allow" },
		])
			expect((await put(admin, bad)).statusCode, JSON.stringify(bad)).toBe(400);
		// "allow" overrides a deployment that says no; the next task gets it.
		const allowed = await put(admin, { commands: "allow", programs: [] });
		expect(allowed.statusCode).toBe(200);
		expect(allowed.json()).toMatchObject({ commands: "allow", version: 1 });
		await startWith(h, { idempotencyKey: "second" });
		expect(envOf(1).map((e) => e.name)).toContain(
			"HITCHQUILL_WORKER_ALLOW_COMMANDS",
		);
		// The task that was already running keeps what it started with.
		expect(envOf(0).map((e) => e.name)).not.toContain(
			"HITCHQUILL_WORKER_ALLOW_COMMANDS",
		);
		// A list runs those and nothing else, repeats dropped, order kept.
		await put(admin, {
			commands: "allow",
			programs: ["pnpm", "git", "pnpm"],
			expectedVersion: 1,
		});
		await startWith(h, { idempotencyKey: "third" });
		expect(
			envOf(2).find((e) => e.name === "HITCHQUILL_WORKER_COMMAND_LIST")?.value,
		).toBe('["pnpm","git"]');
		expect(envOf(2).map((e) => e.name)).not.toContain(
			"HITCHQUILL_WORKER_ALLOW_COMMANDS",
		);
		// Off for everyone, whatever else is set.
		await put(admin, { commands: "deny", programs: ["git"] });
		await startWith(h, { idempotencyKey: "fourth" });
		expect(envOf(3).map((e) => e.name)).toContain(
			"HITCHQUILL_WORKER_COMMANDS_DENIED",
		);
		expect(envOf(3).map((e) => e.name)).not.toContain(
			"HITCHQUILL_WORKER_COMMAND_LIST",
		);
		// Someone else saved first: the stale save is refused.
		expect(
			(
				await put(admin, {
					commands: "allow",
					programs: [],
					expectedVersion: 1,
				})
			).statusCode,
		).toBe(409);
		expect((await get(admin)).json()).toMatchObject({
			commands: "deny",
			version: 3,
		});
	});

	it("runs the default image unless a profile is asked for", async () => {
		const h = harness();
		await startWith(h, {});
		const container = (h.jobs[0] as Any).spec.template.spec.containers[0];
		expect(container.image).toBe("img");
		expect((h.jobs[0] as Any).metadata.labels["hitchquill.profile"]).toBe(
			"default",
		);
	});

	it("runs a profile's image with its own limits and labels the pod", async () => {
		const h = harness();
		const response = await startWith(h, { profile: "toolchain" });
		expect(response.statusCode).toBe(202);
		const job = h.jobs[0] as Any;
		const container = job.spec.template.spec.containers[0];
		expect(container.image).toBe("registry.example/tools:1");
		expect(container.limits ?? container.resources.limits).toMatchObject({
			memory: "8Gi",
			cpu: "1",
		});
		expect(job.metadata.labels["hitchquill.profile"]).toBe("toolchain");
		expect(response.json().run.profile).toBe("toolchain");
		// Still the worker from the control plane's image.
		expect(container.command).toEqual(["node", "/app/worker/index.js"]);
	});

	it("refuses a profile that is not configured, and says what is", async () => {
		const h = harness();
		const response = await startWith(h, { profile: "gpu" });
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toContain("default, toolchain");
		expect(h.secrets).toHaveLength(0);
	});

	it("lists the profiles and the variables that can be sent", async () => {
		const h = harness();
		current = h.app;
		const response = await h.app.inject({
			method: "GET",
			url: "/v1/remote-tasks/profiles",
			headers: bearer("alice"),
		});
		expect(response.json()).toEqual({
			profiles: [
				{ name: "default", description: "git and Node only" },
				{ name: "toolchain", description: ".NET 8, Node 22, Python 3" },
			],
			forwardedEnv: ["PACKAGE_FEED_USERNAME", "PACKAGE_FEED_TOKEN"],
		});
	});

	it("sends allowed variables to the pod's Secret and nowhere else", async () => {
		const h = harness();
		const response = await startWith(h, {
			forwardedEnv: {
				PACKAGE_FEED_USERNAME: "alice",
				PACKAGE_FEED_TOKEN: "feed-secret",
			},
		});
		expect(response.statusCode).toBe(202);
		expect(JSON.parse(h.secrets[0]?.stringData?.env ?? "{}")).toEqual({
			PACKAGE_FEED_USERNAME: "alice",
			PACKAGE_FEED_TOKEN: "feed-secret",
		});
		const names = (h.jobs[0] as Any).spec.template.spec.containers[0].env.map(
			(entry: Any) => entry.name,
		);
		expect(names).toContain("HITCHQUILL_FORWARDED_ENV_FILE");
		// Not in the Job spec, the stored run, or the reply.
		const view = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${response.json().run.id}`,
			headers: bearer("alice"),
		});
		for (const text of [JSON.stringify(h.jobs[0]), response.body, view.body])
			expect(text).not.toContain("feed-secret");
	});

	it("refuses variables the deployment does not allow", async () => {
		const h = harness();
		for (const name of ["PATH", "NODE_OPTIONS", "AWS_SECRET_ACCESS_KEY"]) {
			const response = await startWith(h, {
				idempotencyKey: name,
				forwardedEnv: { [name]: "x" },
			});
			expect(response.statusCode, name).toBe(400);
			expect(response.json().error).toContain(name);
		}
		expect(h.secrets).toHaveLength(0);
	});

	it("rejects malformed variable names and too many variables", async () => {
		const h = harness();
		expect(
			(await startWith(h, { forwardedEnv: { "bad name": "x" } })).statusCode,
		).toBeGreaterThanOrEqual(400);
		const many = Object.fromEntries(
			Array.from({ length: 11 }, (_, i) => [`VAR_${i}`, "x"]),
		);
		expect(
			(await startWith(h, { idempotencyKey: "many", forwardedEnv: many }))
				.statusCode,
		).toBeGreaterThanOrEqual(400);
	});
});

describe("several chats, several pods", () => {
	const start2 = (
		h: ReturnType<typeof harness>,
		sub: string,
		extra: Record<string, unknown>,
	) => {
		current = h.app;
		return h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer(sub),
			payload: body(extra),
		});
	};

	it("gives every task its own pod name, built from the user and the chat", async () => {
		const h = harness();
		const a1 = await start2(h, "alice", {
			idempotencyKey: "a1",
			chatId: "chat-A",
		});
		const a2 = await start2(h, "alice", {
			idempotencyKey: "a2",
			chatId: "chat-A",
		});
		const b1 = await start2(h, "alice", {
			idempotencyKey: "b1",
			chatId: "chat-B",
		});
		const m1 = await start2(h, "mallory", {
			idempotencyKey: "m1",
			chatId: "chat-A",
		});
		const names = [a1, a2, b1, m1].map((r) => r.json().jobName as string);
		expect(new Set(names).size).toBe(4);
		for (const name of names)
			expect(name).toMatch(/^hitchquill-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{12}$/);
		const [, userA, chatA] = (names[0] as string).split("-");
		// Same user: same user tag. Same chat: same chat tag.
		expect((names[1] as string).split("-").slice(1, 3)).toEqual([userA, chatA]);
		expect((names[2] as string).split("-")[1]).toBe(userA);
		expect((names[2] as string).split("-")[2]).not.toBe(chatA);
		expect((names[3] as string).split("-")[1]).not.toBe(userA);
		// The Secret is named after its Job.
		expect(
			h.secrets.map(
				(secret) => (secret as { metadata: { name: string } }).metadata.name,
			),
		).toEqual(names.map((name) => `${name}-inputs`));
	});

	it("lists a user's tasks, optionally for one chat, each with its pod name", async () => {
		const h = harness();
		await start2(h, "alice", { idempotencyKey: "a1", chatId: "chat-A" });
		await start2(h, "alice", { idempotencyKey: "b1", chatId: "chat-B" });
		await start2(h, "alice", { idempotencyKey: "n1" });
		const list = async (query = "") =>
			(
				await (h.app as FastifyInstance).inject({
					method: "GET",
					url: `/v1/remote-tasks${query}`,
					headers: bearer("alice"),
				})
			).json().tasks as Array<{ chatId?: string; jobName: string }>;
		expect(await list()).toHaveLength(3);
		const onlyA = await list("?chatId=chat-A");
		expect(onlyA).toHaveLength(1);
		expect(onlyA[0]?.chatId).toBe("chat-A");
		expect(onlyA[0]?.jobName).toMatch(/^hitchquill-/);
		expect(await list("?chatId=nope")).toEqual([]);
	});

	it("shows the pod name when looking at one task", async () => {
		const h = harness();
		const started = await start2(h, "alice", { chatId: "chat-A" });
		const view = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${started.json().run.id}`,
			headers: bearer("alice"),
		});
		expect(view.json().jobName).toBe(started.json().jobName);
	});

	it("limits how many tasks one user can have going, not how many chats", async () => {
		process.env.HITCHQUILL_REMOTE_TASKS_MAX_PER_USER = "2";
		try {
			const h = harness();
			expect(
				(await start2(h, "alice", { idempotencyKey: "1", chatId: "A" }))
					.statusCode,
			).toBe(202);
			expect(
				(await start2(h, "alice", { idempotencyKey: "2", chatId: "B" }))
					.statusCode,
			).toBe(202);
			const third = await start2(h, "alice", {
				idempotencyKey: "3",
				chatId: "C",
			});
			expect(third.statusCode).toBe(429);
			expect(third.json().error).toContain("limit is 2");
			// Someone else is unaffected.
			expect(
				(await start2(h, "mallory", { idempotencyKey: "4" })).statusCode,
			).toBe(202);
			// A finished task stops counting.
			const first = (
				await (h.app as FastifyInstance).inject({
					method: "GET",
					url: "/v1/remote-tasks",
					headers: bearer("alice"),
				})
			).json().tasks[0].id;
			await (h.app as FastifyInstance).inject({
				method: "POST",
				url: `/v1/remote-tasks/${first}/cancel`,
				headers: bearer("alice"),
			});
			expect(
				(await start2(h, "alice", { idempotencyKey: "5", chatId: "D" }))
					.statusCode,
			).toBe(202);
		} finally {
			delete process.env.HITCHQUILL_REMOTE_TASKS_MAX_PER_USER;
		}
	});
});

describe("what counts against a user's limit", () => {
	const send = (h: ReturnType<typeof harness>, key: string, sub = "alice") => {
		current = h.app;
		return h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer(sub),
			payload: body({ idempotencyKey: key }),
		});
	};
	const withLimit = async (limit: string, run: () => Promise<void>) => {
		process.env.HITCHQUILL_REMOTE_TASKS_MAX_PER_USER = limit;
		try {
			await run();
		} finally {
			delete process.env.HITCHQUILL_REMOTE_TASKS_MAX_PER_USER;
		}
	};
	/** Starts a task and has its worker claim it, as a pod would. */
	const startRunning = async (h: ReturnType<typeof harness>, key: string) => {
		const started = await send(h, key);
		const id = started.json().run.id as string;
		const token = h.secrets.at(-1)?.stringData?.["worker-token"] as string;
		const call = (method: "GET" | "POST", url: string, payload?: unknown) =>
			h.app.inject({
				method,
				url,
				headers: { authorization: `Bearer ${token}` },
				payload: payload as never,
			});
		await call("POST", "/v1/workers/register", {
			id: `worker-${id}`,
			labels: { os: "linux", arch: "x64", runtime: "kubernetes-job" },
			capacity: 1,
			publicKey: "pem",
		});
		await call("POST", `/v1/agent-runs/${id}/claim`, {
			commandId: "c",
			workerId: `worker-${id}`,
			leaseSeconds: 60,
		});
		return { id, call };
	};

	it("does not count a task that was interrupted, because nothing resumes it", async () => {
		await withLimit("1", async () => {
			const h = harness();
			const first = await startRunning(h, "a");
			expect((await send(h, "b")).statusCode).toBe(429);
			await first.call("POST", `/v1/agent-runs/${first.id}/events`, {
				commandId: "i",
				type: "interrupted",
				payload: {},
			});
			expect((await send(h, "c")).statusCode).toBe(202);
		});
	});

	it("stops counting a task that says it is running but has been silent for two hours", async () => {
		await withLimit("1", async () => {
			try {
				const h = harness();
				const first = await startRunning(h, "a");
				await first.call("POST", `/v1/agent-runs/${first.id}/events`, {
					commandId: "p",
					type: "progress",
					payload: { toolCalls: 1 },
				});
				expect((await send(h, "b")).statusCode).toBe(429);
				// Two hours and a minute on, with no word from the pod.
				vi.useFakeTimers({ toFake: ["Date"] });
				vi.setSystemTime(Date.now() + 2 * 60 * 60_000 + 60_000);
				expect((await send(h, "c")).statusCode).toBe(202);
			} finally {
				vi.useRealTimers();
			}
		});
	});
});

describe("cancelling", () => {
	it("says so plainly when the task has already finished", async () => {
		const h = harness();
		current = h.app;
		const started = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body(),
		});
		const id = started.json().run.id;
		const cancel = () =>
			h.app.inject({
				method: "POST",
				url: `/v1/remote-tasks/${id}/cancel`,
				headers: bearer("alice"),
			});
		expect((await cancel()).statusCode).toBe(202);
		const again = await cancel();
		expect(again.statusCode).toBe(409);
		expect(again.json().error).toBe(
			"the task has already finished (cancelled)",
		);
	});
});

describe("who the commits are by", () => {
	it("passes the user's git name and email to the pod, and rejects anything odd", async () => {
		const h = harness();
		current = h.app;
		const send = (author: unknown, key: string) =>
			h.app.inject({
				method: "POST",
				url: "/v1/remote-tasks",
				headers: bearer("alice"),
				payload: body({ idempotencyKey: key, author }),
			});
		const ok = await send(
			{ name: "Ada Lovelace", email: "ada@example.com" },
			"ok",
		);
		expect(ok.statusCode).toBe(202);
		// biome-ignore lint/suspicious/noExplicitAny: walking an untyped manifest
		const job = h.jobs[0] as any;
		const env = (
			job.spec.template.spec.containers[0].env as Array<{
				name: string;
				value: string;
			}>
		).filter((e) => e.name.startsWith("HITCHQUILL_GIT_AUTHOR"));
		expect(Object.fromEntries(env.map((e) => [e.name, e.value]))).toEqual({
			HITCHQUILL_GIT_AUTHOR_NAME: "Ada Lovelace",
			HITCHQUILL_GIT_AUTHOR_EMAIL: "ada@example.com",
		});
		const bad = [
			{ name: "Ada\nInjected: header", email: "ada@example.com" },
			{ name: "Ada", email: "not-an-email" },
			{ name: "Ada", email: "a b@example.com" },
			{ name: "x".repeat(101), email: "ada@example.com" },
		];
		for (const [i, author] of bad.entries())
			expect(
				(await send(author, `bad${i}`)).statusCode,
				JSON.stringify(author),
			).toBeGreaterThanOrEqual(400);
		expect(h.jobs).toHaveLength(1);
	});
});

describe("the user's own GitLab token", () => {
	const send = (
		h: ReturnType<typeof harness>,
		extra: Record<string, unknown>,
		repository = "https://gitlab.example/g/p.git",
	) => {
		current = h.app;
		return h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({ repository, ...extra }),
		});
	};

	it("goes into the pod's Secret and nowhere else", async () => {
		const h = harness({ gitHosts: ["gitlab.example"], shared: false });
		const response = await send(h, {
			gitCredential: {
				token: "glpat-user-access",
				refreshToken: "refresh-secret",
				clientId: "glab-app",
				expiresAt: "2030-01-01T00:00:00.000Z",
			},
		});
		expect(response.statusCode).toBe(202);
		const data = h.secrets[0]?.stringData ?? {};
		expect(data["git-token"]).toBe("glpat-user-access");
		expect(JSON.parse(data["git-oauth"] ?? "{}")).toEqual({
			refreshToken: "refresh-secret",
			clientId: "glab-app",
			expiresAt: "2030-01-01T00:00:00.000Z",
		});
		// Not in the stored run, and not in what the caller gets back.
		const id = response.json().run.id;
		const stored = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${id}`,
			headers: bearer("alice"),
		});
		for (const text of [JSON.stringify(response.json().run), stored.body]) {
			expect(text).not.toContain("glpat-user-access");
			expect(text).not.toContain("refresh-secret");
		}
	});

	it("warns that renewing signs the user out of glab on their computer", async () => {
		const h = harness({ gitHosts: ["gitlab.example"], shared: false });
		const withRefresh = await send(h, {
			gitCredential: { token: "t", refreshToken: "r", clientId: "c" },
		});
		expect(withRefresh.json().warnings?.[0]).toContain("glab auth login");
		const h2 = harness({ gitHosts: ["gitlab.example"], shared: false });
		const plain = await send(h2, { gitCredential: { token: "t" } });
		expect(plain.json().warnings).toBeUndefined();
		expect(h2.secrets[0]?.stringData?.["git-oauth"]).toBeUndefined();
	});

	it("needs a client id to renew", async () => {
		const h = harness({ gitHosts: ["gitlab.example"], shared: false });
		const response = await send(h, {
			gitCredential: { token: "t", refreshToken: "r" },
		});
		expect(response.statusCode).toBeGreaterThanOrEqual(400);
		expect(h.secrets).toHaveLength(0);
	});

	it("is only ever sent to an allowed git host", async () => {
		const h = harness({ gitHosts: ["gitlab.example"], shared: false });
		const response = await send(
			h,
			{ gitCredential: { token: "glpat-user" } },
			"https://evil.example/g/p.git",
		);
		expect(response.statusCode).toBe(400);
		expect(h.secrets).toHaveLength(0);
	});

	it("is refused outright when no git hosts are configured", async () => {
		const h = harness({ shared: false });
		const response = await send(h, { gitCredential: { token: "glpat-user" } });
		expect(response.statusCode).toBe(400);
		expect(h.secrets).toHaveLength(0);
	});

	it("is required when there is no shared token", async () => {
		const h = harness({ gitHosts: ["gitlab.example"], shared: false });
		const response = await send(h, {});
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toContain("GitLab credential");
	});

	it("falls back to the shared token when one is configured", async () => {
		const h = harness();
		expect((await send(h, {})).statusCode).toBe(202);
		expect(h.secrets[0]?.stringData?.["git-token"]).toBe("glpat-1");
	});
});

describe("who can see and stop a task", () => {
	it("shows a task only to its owner", async () => {
		const h = harness();
		const id = (await start(h)).json().run.id;
		const mine = await h.app.inject({
			method: "GET",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
		});
		expect(mine.json().tasks.map((t: { id: string }) => t.id)).toEqual([id]);
		const theirs = await h.app.inject({
			method: "GET",
			url: "/v1/remote-tasks",
			headers: bearer("mallory"),
		});
		expect(theirs.json().tasks).toEqual([]);
		const direct = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${id}`,
			headers: bearer("mallory"),
		});
		expect(direct.statusCode).toBe(404);
		const cancel = await h.app.inject({
			method: "POST",
			url: `/v1/remote-tasks/${id}/cancel`,
			headers: bearer("mallory"),
		});
		expect(cancel.statusCode).toBe(404);
	});

	it("includes the pod's state for the owner and cancels on request", async () => {
		const h = harness();
		const id = (await start(h)).json().run.id;
		const view = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${id}`,
			headers: bearer("alice"),
		});
		expect(view.json().job).toMatchObject({ active: 1 });
		const cancel = await h.app.inject({
			method: "POST",
			url: `/v1/remote-tasks/${id}/cancel`,
			headers: bearer("alice"),
		});
		expect(cancel.statusCode).toBe(202);
		const after = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${id}`,
			headers: bearer("alice"),
		});
		expect(after.json().run.status).toBe("cancelled");
	});

	it("still keeps the operator-only run list closed to ordinary users", async () => {
		const h = harness();
		await start(h);
		const list = await h.app.inject({
			method: "GET",
			url: "/v1/agent-runs",
			headers: bearer("alice"),
		});
		expect(list.statusCode).toBe(403);
	});
});

describe("a CLI token", () => {
	const cliToken = (scopes: string[], sub = "alice") =>
		`Bearer hitchquill-cli.${new OidcAuth(authOptions).sealValue(
			{
				claims: {
					iss: ISSUER,
					aud: "hitchquill-control-plane",
					sub,
					tid: "tenant-1",
				},
				scopes,
				issuedAt: Date.now(),
				expiresAt: Date.now() + 60_000,
			},
			"cli-token",
		)}`;

	it("starts, lists, follows and cancels tasks when it has the tasks scope", async () => {
		const h = harness();
		current = h.app;
		const headers = { authorization: cliToken(["tasks"]) };
		const start = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers,
			payload: body(),
		});
		expect(start.statusCode).toBe(202);
		const id = start.json().run.id;
		const events = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${id}/events?cursor=0`,
			headers,
		});
		expect(events.statusCode).toBe(200);
		expect(events.json().events[0].type).toBe("agent-run.created");
		expect(
			(
				await h.app.inject({ method: "GET", url: "/v1/remote-tasks", headers })
			).json().tasks,
		).toHaveLength(1);
		expect(
			(
				await h.app.inject({
					method: "POST",
					url: `/v1/remote-tasks/${id}/cancel`,
					headers,
				})
			).statusCode,
		).toBe(202);
	});

	it("is refused without the tasks scope, and cannot reach anything near it", async () => {
		const h = harness();
		current = h.app;
		const old = { authorization: cliToken(["artifacts", "catalog", "usage"]) };
		expect(
			(
				await h.app.inject({
					method: "POST",
					url: "/v1/remote-tasks",
					headers: old,
					payload: body(),
				})
			).statusCode,
		).toBe(403);
		const headers = { authorization: cliToken(["tasks"]) };
		for (const url of [
			"/v1/agent-runs",
			"/v1/remote-tasks/../agent-runs",
			"/v1/remote-tasks/x/y/z",
			"/v1/remote-tasks/%2e%2e/audit",
		]) {
			const response = await h.app.inject({ method: "GET", url, headers });
			expect(response.statusCode, url).toBeGreaterThanOrEqual(403);
			expect(response.statusCode, url).toBeLessThan(500);
		}
	});

	it("only shows the owner a task's events", async () => {
		const h = harness();
		const id = (await start(h)).json().run.id;
		const other = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${id}/events`,
			headers: { authorization: cliToken(["tasks"], "mallory") },
		});
		expect(other.statusCode).toBe(404);
	});
});

describe("the worker's token", () => {
	async function worker() {
		const h = harness();
		const id = (await start(h)).json().run.id as string;
		const token = h.secrets[0]?.stringData?.["worker-token"] as string;
		const headers = { authorization: `Bearer ${token}` };
		return { h, id, headers };
	}
	const req = (
		h: ReturnType<typeof harness>,
		method: "GET" | "POST",
		url: string,
		headers: Record<string, string>,
		payload?: unknown,
	) => h.app.inject({ method, url, headers, payload: payload as never });

	it("can do everything the worker needs, for its own run", async () => {
		const { h, id, headers } = await worker();
		const workerId = `worker-${id}`;
		expect(
			(
				await req(h, "POST", "/v1/workers/register", headers, {
					id: workerId,
					labels: { os: "linux", arch: "x64", runtime: "kubernetes-job" },
					capacity: 1,
					publicKey: "pem",
				})
			).statusCode,
		).toBe(201);
		expect(
			(await req(h, "GET", `/v1/agent-runs/${id}`, headers)).statusCode,
		).toBe(200);
		expect(
			(
				await req(h, "POST", `/v1/agent-runs/${id}/claim`, headers, {
					commandId: "c1",
					workerId,
					leaseSeconds: 60,
				})
			).statusCode,
		).toBe(202);
		expect(
			(await req(h, "POST", `/v1/workers/${workerId}/heartbeat`, headers, {}))
				.statusCode,
		).toBe(200);
		expect(
			(
				await req(h, "POST", `/v1/agent-runs/${id}/events`, headers, {
					commandId: "e1",
					type: "progress",
					payload: { toolCalls: 1 },
				})
			).statusCode,
		).toBe(202);
		expect(
			(await req(h, "GET", `/v1/agent-runs/${id}/events`, headers)).statusCode,
		).toBe(200);
	});

	it("cannot reach anything else", async () => {
		const { h, id, headers } = await worker();
		for (const [method, url] of [
			["GET", "/v1/agent-runs"],
			["GET", "/v1/agent-runs/other-run"],
			["POST", "/v1/agent-runs/other-run/events"],
			["GET", "/v1/workers"],
			["GET", "/v1/remote-tasks"],
			["POST", "/v1/remote-tasks"],
			["POST", `/v1/remote-tasks/${id}/cancel`],
			["GET", "/v1/me/policy"],
			["GET", "/v1/audit"],
			["POST", "/v1/usage/reconcile"],
			["GET", "/v1/usage/summary"],
		] as const) {
			const response = await req(h, method, url, headers, {});
			expect(response.statusCode, `${method} ${url}`).toBe(403);
		}
	});

	it("may report how many sub-agents it has, going and waiting, as counts only", async () => {
		const { h, id, headers } = await worker();
		const post = (payload: Record<string, unknown>, commandId: string) =>
			req(h, "POST", `/v1/agent-runs/${id}/events`, headers, {
				commandId,
				type: "progress",
				payload,
			});
		expect(
			(
				await post(
					{ subAgentsStarted: 7, subAgentsRunning: 7, subAgentsWaiting: 5 },
					"s1",
				)
			).statusCode,
		).toBe(202);
		for (const [key, value] of [
			["subAgentsStarted", -1],
			["subAgentsRunning", 1.5],
			["subAgentsWaiting", "many"],
			["subAgentsStarted", 5_000],
		] as const)
			expect(
				(await post({ [key]: value }, `bad-${key}-${String(value)}`))
					.statusCode,
				`${key}=${String(value)}`,
			).toBe(400);
		const run = (
			await h.app.inject({
				method: "GET",
				url: `/v1/remote-tasks/${id}`,
				headers: bearer("alice"),
			})
		).json().run;
		expect(run).toMatchObject({
			subAgentsStarted: 7,
			subAgentsRunning: 7,
			subAgentsWaiting: 5,
		});
	});

	it("cannot register or claim as another worker", async () => {
		const { h, id, headers } = await worker();
		const register = await req(h, "POST", "/v1/workers/register", headers, {
			id: "worker-someone-else",
			labels: {},
			capacity: 1,
			publicKey: "pem",
		});
		expect(register.statusCode).toBe(403);
		const claim = await req(h, "POST", `/v1/agent-runs/${id}/claim`, headers, {
			commandId: "c",
			workerId: "worker-someone-else",
			leaseSeconds: 60,
		});
		expect(claim.statusCode).toBe(403);
		const heartbeat = await req(
			h,
			"POST",
			"/v1/workers/worker-someone-else/heartbeat",
			headers,
			{},
		);
		expect(heartbeat.statusCode).toBe(403);
	});

	it("is refused once tampered with", async () => {
		const { h, id } = await worker();
		const response = await req(h, "GET", `/v1/agent-runs/${id}`, {
			authorization: "Bearer hitchquill-job.not-a-real-token",
		});
		expect(response.statusCode).toBe(401);
	});
});

describe("workerScopeAllows", () => {
	it("matches only the run's own routes", () => {
		expect(workerScopeAllows("r1", "GET", "/v1/agent-runs/r1?x=1")).toBe(true);
		expect(workerScopeAllows("r1", "POST", "/v1/agent-runs/r1/claim")).toBe(
			true,
		);
		expect(workerScopeAllows("r1", "GET", "/v1/agent-runs/r10")).toBe(false);
		expect(workerScopeAllows("r1", "GET", "/v1/agent-runs/r1/../r2")).toBe(
			false,
		);
		expect(workerScopeAllows("r1", "DELETE", "/v1/agent-runs/r1")).toBe(false);
		expect(
			workerScopeAllows("r1", "POST", "/v1/workers/worker-r1/heartbeat"),
		).toBe(true);
		expect(
			workerScopeAllows("r1", "POST", "/v1/workers/worker-r2/heartbeat"),
		).toBe(false);
	});
});

describe("where a deployment's task pods go", () => {
	const prod = {
		HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
		HITCHQUILL_REMOTE_TASKS_REMOTE_CLUSTER_ONLY: "true",
		HITCHQUILL_REMOTE_TASKS_NAMESPACE: "hitchquill-prod",
		HITCHQUILL_REMOTE_TASKS_API_URL: "http://hitchquill-control-plane:4310",
		HITCHQUILL_REMOTE_TASKS_IMAGE: "img",
		HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER: "https://k8s.example.test",
		HITCHQUILL_REMOTE_TASKS_CLUSTER_NAMESPACE: "hitchquill-staging",
		HITCHQUILL_REMOTE_TASKS_CLUSTER_API_URL: "https://hitchquill.example.com",
		// Inside its own cluster, which it must never use.
		KUBERNETES_SERVICE_HOST: "10.0.0.1",
	};
	const sealer = new OidcAuth(authOptions);

	it("launches into the task cluster's namespace when its credential is there", async () => {
		const { remoteTasksFromEnvironment } = await import("./app.js");
		const errors: string[] = [];
		const result = remoteTasksFromEnvironment(sealer, (m) => errors.push(m), {
			...prod,
			HITCHQUILL_REMOTE_TASKS_CLUSTER_TOKEN: "sa-token",
		});
		expect(errors).toEqual([]);
		expect(result?.connection.baseUrl).toBe("https://k8s.example.test");
		expect(result?.connection.token()).toBe("sa-token");
	});

	it("stays up with cloud tasks off until the credential is in the secret store", async () => {
		const { remoteTasksFromEnvironment } = await import("./app.js");
		const errors: string[] = [];
		expect(
			remoteTasksFromEnvironment(sealer, (m) => errors.push(m), prod),
		).toBeUndefined();
		expect(errors[0]).toMatch(
			/remote tasks are off: .*CLUSTER_TOKEN is not set/,
		);
	});

	it("never uses its own cluster when it runs tasks only elsewhere", async () => {
		const { remoteTasksFromEnvironment } = await import("./app.js");
		const errors: string[] = [];
		const { HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER: _, ...noServer } = prod;
		expect(
			remoteTasksFromEnvironment(sealer, (m) => errors.push(m), noServer),
		).toBeUndefined();
		expect(errors[0]).toMatch(/only in another cluster/);
	});

	it("a control plane whose tasks are off still starts and says so", async () => {
		const app = createApp({
			authOptions,
			operationalRepository: new InMemoryOperationalRepository(),
		});
		current = app;
		const response = await app.inject({
			method: "GET",
			url: "/v1/remote-tasks/profiles",
			headers: bearer("alice"),
		});
		expect(response.statusCode).toBe(503);
	});
});

describe("a task's own Databricks sign-in, and its usage", () => {
	const usage = (tokens: number, key = `u-${Math.random()}`) => ({
		idempotencyKey: key,
		occurredAt: new Date().toISOString(),
		runId: "daemon-run-1",
		modelId: "databricks-claude",
		providerId: "databricks",
		source: "provider",
		actualInputTokens: tokens,
		actualOutputTokens: 0,
	});

	it("goes to the pod in the Secret, and nowhere a person or log can see it", async () => {
		const h = harness();
		const response = await start(h);
		expect(response.statusCode).toBe(202);
		const secret = h.secrets[0]?.stringData ?? {};
		expect(JSON.parse(secret["model-credential"] ?? "{}")).toEqual({
			workspaceUrl: "https://dbc.example.test",
			refreshToken: "dbx-refresh-for-this-task",
			clientId: "databricks-cli",
		});
		const env = (
			h.jobs[0] as {
				spec: {
					template: {
						spec: {
							containers: Array<{
								env: Array<{ name: string; value: string }>;
							}>;
						};
					};
				};
			}
		).spec.template.spec.containers[0]?.env;
		expect(env).toContainEqual({
			name: "HITCHQUILL_MODEL_CREDENTIAL_FILE",
			value: "/run/hitchquill/model-credential",
		});
		expect(JSON.stringify(env)).not.toContain("dbx-refresh-for-this-task");
		expect(JSON.stringify(response.json())).not.toContain("dbx-refresh");
		const listed = await h.app.inject({
			method: "GET",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
		});
		expect(listed.body).not.toContain("dbx-refresh");
	});

	it("is required where the deployment has no model proxy", async () => {
		const h = harness();
		current = h.app;
		const response = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({ modelCredential: undefined }),
		});
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toMatch(
			/Databricks sign-in for the task is required/,
		);
		for (const workspaceUrl of ["http://dbc.example.test", "not a url"]) {
			const bad = await h.app.inject({
				method: "POST",
				url: "/v1/remote-tasks",
				headers: bearer("alice"),
				payload: body({
					idempotencyKey: workspaceUrl,
					modelCredential: {
						provider: "databricks",
						workspaceUrl,
						refreshToken: "r",
					},
				}),
			});
			expect(bad.statusCode, workspaceUrl).toBe(400);
		}
	});

	it("counts the pod's reported usage, and does not stop the task for tokens alone", async () => {
		const h = harness();
		current = h.app;
		const created = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({}),
		});
		const id = created.json().run.id as string;
		const token = h.secrets[0]?.stringData?.["worker-token"];
		const headers = { authorization: `Bearer ${token}` };
		const report = (tokens: number) =>
			h.app.inject({
				method: "POST",
				url: "/v1/usage/events",
				headers,
				payload: usage(tokens),
			});
		// No usage store here: the report is refused for the ledger, but it
		// still counts against the task's own budget.
		await report(400);
		const run = async () =>
			(
				await h.app.inject({
					method: "GET",
					url: `/v1/agent-runs/${id}`,
					headers,
				})
			).json();
		expect((await run()).modelTokensUsed).toBe(400);
		expect((await run()).stopReason).toBeUndefined();
		await report(700);
		expect((await run()).modelTokensUsed).toBe(1_100);
		// Tokens are counted, but only dollars (or the person's own usage
		// limit) stop a task.
		expect((await run()).stopReason).toBeUndefined();
	});

	it("keeps the dollar budget the person set: stored with the task, and a call it cannot price stops the task", async () => {
		const h = harness();
		current = h.app;
		const created = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({ spendBudgetUsd: 20 }),
		});
		expect(created.statusCode).toBe(202);
		const id = created.json().run.id as string;
		expect(created.json().run.spendBudgetUsd).toBe(20);
		const token = h.secrets[0]?.stringData?.["worker-token"];
		await h.app.inject({
			method: "POST",
			url: "/v1/usage/events",
			headers: { authorization: `Bearer ${token}` },
			payload: usage(400),
		});
		const run = (
			await h.app.inject({
				method: "GET",
				url: `/v1/agent-runs/${id}`,
				headers: { authorization: `Bearer ${token}` },
			})
		).json();
		// No usage store here, so nothing prices the call: a budget that cannot
		// be counted against stops the task instead of being ignored.
		expect(run.stopReason).toMatch(
			/\$20\.00 budget, but the cost of .* is not known/,
		);
	});

	it("ends a task whose pod died before it could report, and says why", async () => {
		const h = harness({
			podDied: {
				reason: "Error",
				exitCode: 1,
				message: "[worker] fatal: fetch failed: ETIMEDOUT 10.100.1.2:443",
			},
		});
		current = h.app;
		const created = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body(),
		});
		const id = created.json().run.id as string;
		h.advance(1);
		const listed = await h.app.inject({
			method: "GET",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
		});
		const task = listed.json().tasks.find((t: { id: string }) => t.id === id);
		expect(task.status).toBe("failed");
		expect(task.error).toBe(
			"the task's pod stopped before it started (Error, exit code 1): [worker] fatal: fetch failed: ETIMEDOUT 10.100.1.2:443",
		);
		// It sticks, and the task no longer counts as running.
		const again = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${id}`,
			headers: bearer("alice"),
		});
		expect(again.json().run.status).toBe("failed");
	});

	it("leaves a new task alone for the first moments, and one whose pod is still running", async () => {
		const young = harness({ podDied: { reason: "Error" } });
		current = young.app;
		const created = await young.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body(),
		});
		const listed = await young.app.inject({
			method: "GET",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
		});
		expect(listed.json().tasks[0].status).toBe("queued");
		expect(created.statusCode).toBe(202);
		await young.app.close();
		const alive = harness();
		current = alive.app;
		await alive.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body(),
		});
		alive.advance(5);
		const list2 = await alive.app.inject({
			method: "GET",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
		});
		expect(list2.json().tasks[0].status).toBe("queued");
	});

	it("lets the owner change the model of a running task, and nobody else, and not once it has finished", async () => {
		const h = harness();
		current = h.app;
		const created = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({ modelId: "databricks-claude-sonnet-5-5" }),
		});
		const id = created.json().run.id as string;
		const change = (sub: string, modelId: unknown) =>
			h.app.inject({
				method: "POST",
				url: `/v1/remote-tasks/${id}/model`,
				headers: bearer(sub),
				payload: { modelId },
			});
		const run = async () =>
			(
				await h.app.inject({
					method: "GET",
					url: `/v1/remote-tasks/${id}`,
					headers: bearer("alice"),
				})
			).json().run;
		expect((await run()).modelId).toBe("databricks-claude-sonnet-5-5");
		// The same model is nothing to do.
		expect(
			(await change("alice", "databricks-claude-sonnet-5-5")).statusCode,
		).toBe(200);
		const changed = await change("alice", "databricks-claude-opus-5-5");
		expect(changed.statusCode).toBe(202);
		expect(await run()).toMatchObject({
			modelId: "databricks-claude-opus-5-5",
			modelChange: "databricks-claude-opus-5-5",
			previousModelId: "databricks-claude-sonnet-5-5",
		});
		// Somebody else's task is not found; a bad name is refused.
		expect((await change("bob", "databricks-claude-opus-5-5")).statusCode).toBe(
			404,
		);
		for (const bad of ["", "has space", "x".repeat(101), 5])
			expect((await change("alice", bad)).statusCode, String(bad)).toBe(400);
		// A finished task keeps the model it had; the answer says what to do.
		await h.app.inject({
			method: "POST",
			url: `/v1/remote-tasks/${id}/cancel`,
			headers: bearer("alice"),
		});
		const late = await change("alice", "databricks-claude-haiku-5-5");
		expect(late.statusCode).toBe(409);
		expect(late.json().error).toMatch(/start a new one/);
	});

	it("lets the owner answer the request a task is waiting on, once, and nobody else", async () => {
		const h = harness();
		const id = (await start(h)).json().run.id as string;
		const token = h.secrets[0]?.stringData?.["worker-token"] as string;
		const worker = (commandId: string, type: string, payload: object) =>
			h.app.inject({
				method: "POST",
				url: "/v1/agent-runs/" + id + "/events",
				headers: { authorization: "Bearer " + token },
				payload: { commandId, type, payload },
			});
		const answer = (sub: string, payload: Record<string, unknown>) =>
			h.app.inject({
				method: "POST",
				url: `/v1/remote-tasks/${id}/approval`,
				headers: bearer(sub),
				payload,
			});
		const run = async () =>
			(
				await h.app.inject({
					method: "GET",
					url: `/v1/remote-tasks/${id}`,
					headers: bearer("alice"),
				})
			).json().run;
		// Nothing is waiting yet.
		expect(
			(await answer("alice", { requestId: "a1", decision: "approve" }))
				.statusCode,
		).toBe(409);
		// The pod asks. What it shows is short text, and a pod cannot answer for the person.
		expect(
			(
				await worker("w1", "approval-requested", {
					approvalRequestId: "a1",
					effect: "execute",
					decision: "pending",
					approvalSummary: "x".repeat(301),
				})
			).statusCode,
		).toBe(400);
		expect(
			(
				await worker("w2", "approval-requested", {
					approvalRequestId: "a1",
					approvalAnswer: { requestId: "a1", decision: "approve" },
				})
			).statusCode,
		).toBe(403);
		expect(
			(
				await worker("w3", "approval-requested", {
					approvalRequestId: "a1",
					effect: "execute",
					decision: "pending",
					approvalSummary: "pnpm install",
					approvalAlways: "pnpm install",
				})
			).statusCode,
		).toBe(202);
		expect(await run()).toMatchObject({
			status: "waiting-approval",
			approvalRequestId: "a1",
			approvalSummary: "pnpm install",
		});
		// Somebody else's task is not found; the wrong request is refused.
		expect(
			(await answer("bob", { requestId: "a1", decision: "approve" }))
				.statusCode,
		).toBe(404);
		expect(
			(await answer("alice", { requestId: "zzz", decision: "approve" }))
				.statusCode,
		).toBe(409);
		expect(
			(await answer("alice", { requestId: "a1", decision: "maybe" }))
				.statusCode,
		).toBe(400);
		// The owner approves "always"; it is on the run for the worker to see.
		const accepted = await answer("alice", {
			requestId: "a1",
			decision: "approve",
			always: true,
		});
		expect(accepted.statusCode).toBe(202);
		expect(await run()).toMatchObject({
			status: "running",
			approvalAnswer: { requestId: "a1", decision: "approve", always: true },
		});
		// It was answered: a second answer has nothing to answer.
		expect(
			(await answer("alice", { requestId: "a1", decision: "deny" })).statusCode,
		).toBe(409);
	});

	it("keeps the branch names the app chose, and refuses ones that are not safe to push", async () => {
		const h = harness();
		current = h.app;
		const created = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({
				taskBranch: "jdoe-PROJ-1520-linker-cloud-fix-tests",
				mergeTarget: "jdoe-PROJ-1520-linker",
				startBranch: "jdoe-PROJ-1520-linker-cloud-fix-tests-start",
			}),
		});
		expect(created.statusCode).toBe(202);
		expect(created.json().run).toMatchObject({
			taskBranch: "jdoe-PROJ-1520-linker-cloud-fix-tests",
			mergeTarget: "jdoe-PROJ-1520-linker",
			startBranch: "jdoe-PROJ-1520-linker-cloud-fix-tests-start",
		});
		for (const bad of ["-rf", "a b", "a..b", "x/", "a.lock", "--upload-pack=x"])
			for (const field of ["taskBranch", "mergeTarget"]) {
				const refused = await h.app.inject({
					method: "POST",
					url: "/v1/remote-tasks",
					headers: bearer("alice"),
					payload: body({ idempotencyKey: field + bad, [field]: bad }),
				});
				expect(refused.statusCode, field + " " + bad).toBe(400);
			}
	});

	it("takes whether the task changed anything, only as true or false, and shows it on the task", async () => {
		const h = harness();
		const id = (await start(h)).json().run.id as string;
		const token = h.secrets[0]?.stringData?.["worker-token"] as string;
		const headers = { authorization: "Bearer " + token };
		const post = (commandId: string, payload: Record<string, unknown>) =>
			h.app.inject({
				method: "POST",
				url: "/v1/agent-runs/" + id + "/events",
				headers,
				payload: { commandId, type: "progress", payload },
			});
		expect((await post("c1", { changed: "yes" })).statusCode).toBe(400);
		expect((await post("c2", { changed: 1 })).statusCode).toBe(400);
		expect((await post("c3", { changed: false })).statusCode).toBe(202);
		const run = (
			await h.app.inject({
				method: "GET",
				url: "/v1/remote-tasks/" + id,
				headers: bearer("alice"),
			})
		).json().run;
		expect(run.changed).toBe(false);
	});

	it("takes the merge request a pod reports, only as an https link", async () => {
		const h = harness();
		const id = (await start(h)).json().run.id as string;
		const token = h.secrets[0]?.stringData?.["worker-token"] as string;
		const headers = { authorization: "Bearer " + token };
		const post = (commandId: string, payload: Record<string, unknown>) =>
			h.app.inject({
				method: "POST",
				url: "/v1/agent-runs/" + id + "/events",
				headers,
				payload: { commandId, type: "progress", payload },
			});
		expect(
			(await post("m1", { mergeRequestUrl: "javascript:alert(1)" })).statusCode,
		).toBe(400);
		expect(
			(await post("m2", { mergeRequestUrl: "http://gitlab.example/x" }))
				.statusCode,
		).toBe(400);
		expect(
			(await post("m3", { mergeRequestError: "x".repeat(501) })).statusCode,
		).toBe(400);
		expect(
			(
				await post("m4", {
					mergeRequestUrl: "https://gitlab.example/g/p/-/merge_requests/9",
				})
			).statusCode,
		).toBe(202);
		const run = (
			await h.app.inject({
				method: "GET",
				url: "/v1/remote-tasks/" + id,
				headers: bearer("alice"),
			})
		).json().run;
		expect(run.mergeRequestUrl).toBe(
			"https://gitlab.example/g/p/-/merge_requests/9",
		);
	});

	it("takes the artifacts a pod reports only as a short list of https links", async () => {
		const h = harness();
		const id = (await start(h)).json().run.id as string;
		const token = h.secrets[0]?.stringData?.["worker-token"] as string;
		const headers = { authorization: `Bearer ${token}` };
		const post = (commandId: string, payload: Record<string, unknown>) =>
			h.app.inject({
				method: "POST",
				url: `/v1/agent-runs/${id}/events`,
				headers,
				payload: { commandId, type: "progress", payload },
			});
		const link = "https://hitchquill.example.test/artifact/abc";
		for (const [n, artifactUrls] of [
			"https://x",
			["javascript:alert(1)"],
			["http://hitchquill.example.test/artifact/abc"],
			[`https://${"x".repeat(501)}`],
			Array.from({ length: 21 }, () => link),
			[link, 3],
		].entries())
			expect(
				(await post(`a${n}`, { artifactUrls })).statusCode,
				JSON.stringify(artifactUrls).slice(0, 80),
			).toBe(400);
		expect((await post("ok", { artifactUrls: [link] })).statusCode).toBe(202);
	});

	it("refuses a dollar budget that is negative or absurd", async () => {
		const h = harness();
		current = h.app;
		for (const spendBudgetUsd of [-1, 100_000]) {
			const response = await h.app.inject({
				method: "POST",
				url: "/v1/remote-tasks",
				headers: bearer("alice"),
				payload: body({ idempotencyKey: `b${spendBudgetUsd}`, spendBudgetUsd }),
			});
			expect(response.statusCode, String(spendBudgetUsd)).toBe(400);
		}
	});

	it("counts a call once when it is reported live and again at the end of the run", async () => {
		const h = harness();
		current = h.app;
		const created = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({}),
		});
		const id = created.json().run.id as string;
		const headers = {
			authorization: `Bearer ${h.secrets[0]?.stringData?.["worker-token"]}`,
		};
		for (const key of ["call:r:c0", "call:r:c1", "call:r:c0", "call:r:c1"])
			await h.app.inject({
				method: "POST",
				url: "/v1/usage/events",
				headers,
				payload: usage(100, key),
			});
		const run = (
			await h.app.inject({
				method: "GET",
				url: `/v1/agent-runs/${id}`,
				headers,
			})
		).json();
		expect(run.modelTokensUsed).toBe(200);
	});
});

describe("what a task pod's token may do about usage", () => {
	it("reports usage and checks the person's limit, for its own run, and nothing more", () => {
		for (const path of [
			"/v1/usage/events",
			"/v1/usage/events/batch",
			"/v1/usage/reconcile/keys",
			"/v1/usage/preflight",
			"/v1/usage/reservations/settle",
		])
			expect(workerScopeAllows("run-1", "POST", path), path).toBe(true);
		for (const [method, path] of [
			["GET", "/v1/usage/preflight"],
			["POST", "/v1/usage/reconcile"],
			["POST", "/v1/budget/requests"],
			["GET", "/v1/usage/summary"],
		] as const)
			expect(
				workerScopeAllows("run-1", method, path),
				`${method} ${path}`,
			).toBe(false);
	});
});

describe("MCP servers for a task", () => {
	const wiki = {
		id: "wiki",
		url: "https://wiki.example.test/mcp",
		transport: "streamable-http",
		token: "wiki-token-for-the-pod",
		tokenHeader: "X-Api-Token",
	};

	it("go to the pod in the Secret, and nowhere a person or log can see them", async () => {
		const h = harness();
		current = h.app;
		const response = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({
				mcpServers: [
					wiki,
					{
						id: "open",
						url: "https://open.example.test/sse",
						transport: "sse",
					},
				],
			}),
		});
		expect(response.statusCode).toBe(202);
		const secret = h.secrets[0]?.stringData ?? {};
		expect(JSON.parse(secret.mcp ?? "[]")).toEqual([
			wiki,
			{ id: "open", url: "https://open.example.test/sse", transport: "sse" },
		]);
		const env = (
			h.jobs[0] as {
				spec: {
					template: {
						spec: {
							containers: Array<{
								env: Array<{ name: string; value: string }>;
							}>;
						};
					};
				};
			}
		).spec.template.spec.containers[0]?.env;
		expect(env).toContainEqual({
			name: "HITCHQUILL_MCP_FILE",
			value: "/run/hitchquill/mcp",
		});
		expect(JSON.stringify(env)).not.toContain("wiki-token-for-the-pod");
		for (const text of [
			response.body,
			(
				await h.app.inject({
					method: "GET",
					url: "/v1/remote-tasks",
					headers: bearer("alice"),
				})
			).body,
		])
			expect(text).not.toContain("wiki-token-for-the-pod");
	});

	it("add nothing to the Secret or the pod when there are none", async () => {
		const h = harness();
		await start(h);
		expect(h.secrets[0]?.stringData?.mcp).toBeUndefined();
		expect(JSON.stringify(h.jobs[0])).not.toContain("HITCHQUILL_MCP_FILE");
	});

	it("must be https, without a login, with usable names and headers", async () => {
		const h = harness();
		current = h.app;
		const refuse = async (mcpServers: unknown, label: string) => {
			const response = await h.app.inject({
				method: "POST",
				url: "/v1/remote-tasks",
				headers: bearer("alice"),
				payload: body({ idempotencyKey: label, mcpServers }),
			});
			expect(response.statusCode, label).toBe(400);
		};
		const ok = {
			id: "a",
			url: "https://a.example.test/mcp",
			transport: "streamable-http",
		};
		await refuse([{ ...ok, url: "http://a.example.test/mcp" }], "http");
		await refuse([{ ...ok, url: "https://u:p@a.example.test/mcp" }], "login");
		await refuse([{ ...ok, id: "bad name" }], "name");
		await refuse([ok, ok], "duplicate");
		await refuse([{ ...ok, tokenHeader: "Cookie" }], "cookie");
		await refuse([{ ...ok, headers: { Host: "evil" } }], "host header");
		await refuse([{ ...ok, headers: { "bad header": "x" } }], "header name");
		await refuse([{ ...ok, transport: "websocket" }], "transport");
		await refuse([{ ...ok, extra: true }], "unknown field");
		await refuse(
			Array.from({ length: 11 }, (_, i) => ({ ...ok, id: `s${i}` })),
			"too many",
		);
		expect(h.secrets).toHaveLength(0);
	});
});

describe("the person's memory for a task", () => {
	const memory =
		"My branch alias is jdoe. When a Jira ticket is mentioned, name branches {alias}-{ticket}-{brief}.";

	it("goes to the pod in the Secret and nowhere else", async () => {
		const h = harness();
		current = h.app;
		const response = await h.app.inject({
			method: "POST",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
			payload: body({ memory }),
		});
		expect(response.statusCode).toBe(202);
		expect(h.secrets[0]?.stringData?.memory).toBe(memory);
		const env = (
			h.jobs[0] as {
				spec: {
					template: {
						spec: {
							containers: Array<{
								env: Array<{ name: string; value: string }>;
							}>;
						};
					};
				};
			}
		).spec.template.spec.containers[0]?.env;
		expect(env).toContainEqual({
			name: "HITCHQUILL_MEMORY_FILE",
			value: "/run/hitchquill/memory",
		});
		expect(JSON.stringify(env)).not.toContain("Jira");
		expect(response.body).not.toContain("Jira");
		const listed = await h.app.inject({
			method: "GET",
			url: "/v1/remote-tasks",
			headers: bearer("alice"),
		});
		expect(listed.body).not.toContain("Jira");
	});

	it("adds nothing when there is none or it is blank, and is capped at what HitchQuill reads", async () => {
		const h = harness();
		current = h.app;
		const send = (key: string, value: unknown) =>
			h.app.inject({
				method: "POST",
				url: "/v1/remote-tasks",
				headers: bearer("alice"),
				payload: body({ idempotencyKey: key, memory: value }),
			});
		expect((await send("blank", "   \n ")).statusCode).toBe(202);
		expect(h.secrets[0]?.stringData?.memory).toBeUndefined();
		expect(JSON.stringify(h.jobs[0])).not.toContain("HITCHQUILL_MEMORY_FILE");
		expect((await send("long", "x".repeat(4_001))).statusCode).toBe(400);
		expect((await send("exact", "x".repeat(4_000))).statusCode).toBe(202);
	});
});

describe("what a task's pod printed", () => {
	// biome-ignore lint/suspicious/noExplicitAny: reading JSON bodies
	type Any = any;
	async function twoTasks() {
		const h = harness();
		current = h.app;
		const make = async (sub: string, key: string, chatId: string) => {
			const response = await h.app.inject({
				method: "POST",
				url: "/v1/remote-tasks",
				headers: bearer(sub),
				payload: body({ idempotencyKey: key, chatId }),
			});
			return response.json().run.id as string;
		};
		const a = await make("alice", "ka", "chat-1");
		const b = await make("alice", "kb", "chat-2");
		const c = await make("bob", "kc", "chat-3");
		const tokenOf = (index: number) => ({
			authorization: `Bearer ${h.secrets[index]?.stringData?.["worker-token"] as string}`,
		});
		const upload = (
			id: string,
			headers: Record<string, string>,
			commandId: string,
			text: string,
		) =>
			h.app.inject({
				method: "POST",
				url: `/v1/agent-runs/${id}/logs`,
				headers,
				payload: { commandId, text },
			});
		const read = (id: string, sub: string, query = "") =>
			h.app.inject({
				method: "GET",
				url: `/v1/remote-tasks/${id}/logs${query}`,
				headers: bearer(sub),
			});
		return { h, a, b, c, tokenOf, upload, read };
	}

	it("keeps what the pod sends and lets its owner page through and search it", async () => {
		const { a, tokenOf, upload, read } = await twoTasks();
		expect(
			(await upload(a, tokenOf(0), "u1", "$ npm test\nok 1\n")).statusCode,
		).toBe(202);
		expect(
			(await upload(a, tokenOf(0), "u2", "ok 2\nFAIL parser\n")).statusCode,
		).toBe(202);
		const all = (await read(a, "alice")).json() as Any;
		expect(all.chunks.map((c: Any) => c.text)).toEqual([
			"$ npm test\nok 1\n",
			"ok 2\nFAIL parser\n",
		]);
		expect(all).toMatchObject({ next: 2, first: 1, truncated: false });
		// Paging continues after what was read.
		const rest = (await read(a, "alice", "?after=1")).json() as Any;
		expect(rest.chunks.map((c: Any) => c.seq)).toEqual([2]);
		const tail = (await read(a, "alice", "?tail=true&limit=1")).json() as Any;
		expect(tail.chunks.map((c: Any) => c.seq)).toEqual([2]);
		// Search returns the matching lines, not the whole chunk.
		const found = (await read(a, "alice", "?q=fail")).json() as Any;
		expect(found.matches).toMatchObject([{ seq: 2, line: "FAIL parser" }]);
	});

	it("keeps the pod's own output apart from what the agent did", async () => {
		const { a, b, tokenOf, h, read } = await twoTasks();
		const upload = (
			id: string,
			headers: Record<string, string>,
			commandId: string,
			text: string,
			stream?: string,
		) =>
			h.app.inject({
				method: "POST",
				url: `/v1/agent-runs/${id}/logs`,
				headers,
				payload: { commandId, text, ...(stream ? { stream } : {}) },
			});
		expect(
			(await upload(a, tokenOf(0), "p1", "[worker] claimed run\n", "pod"))
				.statusCode,
		).toBe(202);
		expect((await upload(a, tokenOf(0), "a1", "$ npm test\n")).statusCode).toBe(
			202,
		);
		expect(
			(await upload(a, tokenOf(0), "bad", "x\n", "other")).statusCode,
		).toBe(400);
		const activity = (await read(a, "alice")).json() as Any;
		expect(activity.chunks.map((c: Any) => c.text)).toEqual(["$ npm test\n"]);
		const pod = (await read(a, "alice", "?stream=pod")).json() as Any;
		expect(pod.chunks.map((c: Any) => c.text)).toEqual([
			"[worker] claimed run\n",
		]);
		expect(
			((await read(a, "alice", "?stream=pod&q=claimed")).json() as Any).matches,
		).toMatchObject([{ line: "[worker] claimed run" }]);
		// Someone else cannot read the pod log either, and another chat's task is refused.
		expect((await read(a, "bob", "?stream=pod")).statusCode).toBe(404);
		expect(
			(await read(a, "alice", "?stream=pod&chatId=chat-2")).statusCode,
		).toBe(404);
		expect((await read(b, "alice", "?stream=bad")).statusCode).toBe(400);
	});

	it("stores a retried upload once", async () => {
		const { a, tokenOf, upload, read } = await twoTasks();
		await upload(a, tokenOf(0), "same", "one line\n");
		await upload(a, tokenOf(0), "same", "one line\n");
		expect(((await read(a, "alice")).json() as Any).chunks).toHaveLength(1);
	});

	it("shows a task's text only to its owner", async () => {
		const { a, c, tokenOf, upload, read } = await twoTasks();
		await upload(a, tokenOf(0), "u1", "alice's output\n");
		await upload(c, tokenOf(2), "u1", "bob's output\n");
		// Someone else gets "not found", the same as for a task that is not there.
		expect((await read(a, "bob")).statusCode).toBe(404);
		expect((await read(a, "mallory", "?q=output")).statusCode).toBe(404);
		expect((await read(c, "alice")).statusCode).toBe(404);
		expect(((await read(a, "alice")).json() as Any).chunks[0].text).toBe(
			"alice's output\n",
		);
		expect(((await read(c, "bob")).json() as Any).chunks[0].text).toBe(
			"bob's output\n",
		);
	});

	it("shows an agent only the tasks of its own chat", async () => {
		const { a, b, tokenOf, upload, read } = await twoTasks();
		await upload(a, tokenOf(0), "u1", "from chat one\n");
		await upload(b, tokenOf(1), "u1", "from chat two\n");
		expect((await read(a, "alice", "?chatId=chat-1")).statusCode).toBe(200);
		expect((await read(a, "alice", "?chatId=chat-2")).statusCode).toBe(404);
		expect((await read(b, "alice", "?chatId=chat-2&q=chat")).statusCode).toBe(
			200,
		);
		expect((await read(b, "alice", "?chatId=chat-1&q=chat")).statusCode).toBe(
			404,
		);
	});

	it("lets a pod write only its own task's log, and never read one", async () => {
		const { a, b, tokenOf, upload, h } = await twoTasks();
		// Task B's pod cannot write to task A's log.
		expect((await upload(a, tokenOf(1), "x", "planted\n")).statusCode).toBe(
			403,
		);
		expect((await upload(b, tokenOf(1), "x", "mine\n")).statusCode).toBe(202);
		const readByPod = await h.app.inject({
			method: "GET",
			url: `/v1/remote-tasks/${b}/logs`,
			headers: tokenOf(1),
		});
		expect(readByPod.statusCode).toBe(403);
		// A person cannot write one either: only a task's pod does.
		const byPerson = await h.app.inject({
			method: "POST",
			url: `/v1/agent-runs/${a}/logs`,
			headers: bearer("alice"),
			payload: { commandId: "p", text: "forged\n" },
		});
		expect(byPerson.statusCode).toBe(403);
	});

	it("refuses text over the size of one upload", async () => {
		const { a, tokenOf, upload } = await twoTasks();
		expect(
			(await upload(a, tokenOf(0), "big", "x".repeat(70_000))).statusCode,
		).toBe(413);
	});

	it("keeps none when the admin sets retention to zero, and says so", async () => {
		const { h, a, tokenOf, upload, read } = await twoTasks();
		const admin = bearer("pat", { roles: ["admin"] });
		const put = (payload: unknown) =>
			h.app.inject({
				method: "PUT",
				url: "/v1/admin/remote-task-policy",
				headers: admin,
				payload: payload as never,
			});
		expect(
			(await put({ commands: "default", programs: [], logRetentionDays: 31 }))
				.statusCode,
		).toBe(400);
		const saved = await put({
			commands: "default",
			programs: [],
			logRetentionDays: 0,
		});
		expect(saved.statusCode).toBe(200);
		expect(saved.json()).toMatchObject({ logRetentionDays: 0 });
		const response = await upload(a, tokenOf(0), "u1", "not kept\n");
		expect(response.json()).toEqual({ stored: false });
		expect(((await read(a, "alice")).json() as Any).chunks).toEqual([]);
	});
});
