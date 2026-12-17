import { generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { OidcAuth } from "./auth.js";
import type { KubeApi } from "./kube-client.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import {
	bridgeTerminal,
	execStatus,
	kubeExecOpener,
	SHELL_COMMAND,
	TERMINAL_PATH,
} from "./pod-terminal.js";
import type { RemoteJobConfig } from "./remote-job.js";
import { RemoteRunLauncher, StaticGitCredentials } from "./run-launcher.js";

// The real control plane, a real WebSocket client like the app's, and a
// stand-in for the Kubernetes API's exec endpoint that speaks its protocol.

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

function bearer(sub: string) {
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

type Exec = {
	url: URL;
	protocol: string;
	authorization?: string;
	stdin: string[];
	resizes: unknown[];
};

/** The Kubernetes exec endpoint: echoes what is typed, reports resizes, and
 * ends with the exit code the shell is asked for ("exit 3\r"). */
async function fakeKube(options: { refuse?: number } = {}) {
	const execs: Exec[] = [];
	const wss = new WebSocketServer({
		port: 0,
		handleProtocols: (protocols) =>
			protocols.has("v4.channel.k8s.io") ? "v4.channel.k8s.io" : false,
		verifyClient: (_info, done) =>
			options.refuse ? done(false, options.refuse) : done(true),
	});
	await new Promise<void>((resolve) => wss.once("listening", resolve));
	wss.on("connection", (socket, request) => {
		const exec: Exec = {
			url: new URL(request.url ?? "/", "http://kube"),
			protocol: socket.protocol,
			...(request.headers.authorization
				? { authorization: request.headers.authorization }
				: {}),
			stdin: [],
			resizes: [],
		};
		execs.push(exec);
		const out = (text: string) =>
			socket.send(Buffer.concat([Buffer.from([1]), Buffer.from(text)]));
		out("cloud:/workspace/repo$ ");
		socket.on("message", (data: Buffer) => {
			const channel = data[0];
			const body = data.subarray(1).toString("utf8");
			if (channel === 4) exec.resizes.push(JSON.parse(body));
			if (channel !== 0) return;
			exec.stdin.push(body);
			const exit = /^exit (\d+)\r$/.exec(body);
			if (exit) {
				const code = Number(exit[1]);
				socket.send(
					Buffer.concat([
						Buffer.from([3]),
						Buffer.from(
							JSON.stringify(
								code === 0
									? { status: "Success" }
									: {
											status: "Failure",
											reason: "NonZeroExitCode",
											details: {
												causes: [{ reason: "ExitCode", message: String(code) }],
											},
										},
							),
						),
					]),
				);
				socket.close();
			} else out(`you typed ${body}`);
		});
	});
	const port = (wss.address() as AddressInfo).port;
	return { wss, port, execs };
}

const servers: Array<{ close(): unknown }> = [];
afterEach(async () => {
	for (const server of servers.splice(0)) {
		if (server instanceof WebSocketServer)
			for (const client of server.clients) client.terminate();
		await server.close();
	}
});

async function harness(
	options: { pod?: string | null; refuse?: number; enabled?: boolean } = {},
) {
	const kube = await fakeKube({
		...(options.refuse ? { refuse: options.refuse } : {}),
	});
	servers.push(kube.wss);
	const api: KubeApi = {
		async createSecret() {},
		async createJob() {
			return { uid: "uid" };
		},
		async getJob() {
			return undefined;
		},
		async patchSecret() {},
		async deleteJob() {},
		async deleteSecret() {},
		async findRunningPod(_namespace, job) {
			return options.pod === null ? undefined : (options.pod ?? `${job}-abcde`);
		},
	};
	const sealer = new OidcAuth(authOptions);
	const app = createApp({
		authOptions,
		operationalRepository: new InMemoryOperationalRepository(),
		...(options.enabled === false
			? {}
			: {
					remoteRunLauncher: new RemoteRunLauncher({
						kube: api,
						config,
						git: new StaticGitCredentials("glpat-1"),
						issueWorkerToken: (input) => sealer.issueWorkerToken(input),
					}),
					terminalExec: kubeExecOpener({
						baseUrl: `http://127.0.0.1:${kube.port}`,
						token: () => "kube-sa-token",
					}),
				}),
	});
	servers.push(app);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
	return { app, kube, base };
}

async function startTask(app: FastifyInstance, sub = "alice") {
	const response = await app.inject({
		method: "POST",
		url: "/v1/remote-tasks",
		headers: bearer(sub),
		payload: {
			idempotencyKey: `k-${sub}`,
			repository: "https://gitlab.example/g/p.git",
			baseRef: "main",
			objective: "refactor the parser",
			modelCredential: {
				provider: "databricks",
				workspaceUrl: "https://dbc.example.test",
				refreshToken: "dbx-refresh",
			},
		},
	});
	expect(response.statusCode).toBe(202);
	return response.json().run.id as string;
}

async function ticket(app: FastifyInstance, id: string, sub = "alice") {
	return app.inject({
		method: "POST",
		url: `/v1/remote-tasks/${id}/terminal`,
		headers: bearer(sub),
		payload: {},
	});
}

/** A client as the app makes it: Node's own WebSocket, no headers. */
function connect(base: string, query: string) {
	const socket = new WebSocket(`ws://${base}${TERMINAL_PATH}?${query}`);
	socket.binaryType = "arraybuffer";
	const output: string[] = [];
	const control: Array<Record<string, unknown>> = [];
	socket.addEventListener("message", (event) => {
		if (typeof event.data === "string") control.push(JSON.parse(event.data));
		else output.push(Buffer.from(event.data as ArrayBuffer).toString("utf8"));
	});
	const closed = new Promise<void>((resolve) =>
		socket.addEventListener("close", () => resolve()),
	);
	const opened = new Promise<boolean>((resolve) => {
		socket.addEventListener("open", () => resolve(true));
		socket.addEventListener("error", () => resolve(false));
	});
	return { socket, output, control, closed, opened };
}

const until = async (check: () => boolean) => {
	for (let i = 0; i < 200 && !check(); i++)
		await new Promise((resolve) => setTimeout(resolve, 10));
	expect(check()).toBe(true);
};

describe("a terminal on a remote task's pod", () => {
	it("opens a shell in the task's pod, passes typing, resizes and output, and ends with its exit code", async () => {
		const { app, kube, base } = await harness();
		const id = await startTask(app);
		const issued = await ticket(app, id);
		expect(issued.statusCode).toBe(200);
		expect(issued.json().path).toBe(TERMINAL_PATH);

		const client = connect(
			base,
			`ticket=${encodeURIComponent(issued.json().ticket)}`,
		);
		expect(await client.opened).toBe(true);
		// Typed before the shell is attached: held, then delivered.
		client.socket.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
		client.socket.send(JSON.stringify({ type: "input", data: "ls\r" }));
		await until(() => client.control.some((m) => m.type === "ready"));
		await until(() => client.output.join("").includes("you typed ls"));

		const exec = kube.execs[0];
		expect(exec?.protocol).toBe("v4.channel.k8s.io");
		expect(exec?.authorization).toBe("Bearer kube-sa-token");
		expect(exec?.url.pathname).toMatch(
			/^\/api\/v1\/namespaces\/ns\/pods\/hitchquill-[0-9a-z-]+-abcde\/exec$/,
		);
		expect(exec?.url.searchParams.get("container")).toBe("worker");
		expect(exec?.url.searchParams.get("tty")).toBe("true");
		expect(exec?.url.searchParams.getAll("command")).toEqual(SHELL_COMMAND);
		expect(exec?.resizes).toEqual([{ Width: 120, Height: 40 }]);
		expect(client.output.join("")).toContain("cloud:/workspace/repo$ ");

		client.socket.send(JSON.stringify({ type: "input", data: "exit 3\r" }));
		await client.closed;
		expect(client.control.at(-1)).toEqual({ type: "exit", code: 3 });
	});

	it("gives a ticket only to the task's owner, and only where tasks are enabled", async () => {
		const { app } = await harness();
		const id = await startTask(app);
		expect((await ticket(app, id, "mallory")).statusCode).toBe(404);
		const off = await harness({ enabled: false });
		expect((await ticket(off.app, id)).statusCode).toBe(503);
	});

	it("refuses a connection without a valid ticket", async () => {
		const { app, base, kube } = await harness();
		await startTask(app);
		for (const query of ["", "ticket=nonsense"]) {
			const client = connect(base, query);
			expect(await client.opened).toBe(false);
		}
		// A ticket for something else (another purpose) is not a terminal ticket.
		const forged = new OidcAuth(authOptions).sealValue(
			{
				tenantId: "tenant-1",
				userId: "alice",
				runId: "x",
				expiresAt: Date.now() + 60_000,
			},
			"artifact-view",
		);
		const client = connect(base, `ticket=${encodeURIComponent(forged)}`);
		expect(await client.opened).toBe(false);
		expect(kube.execs).toHaveLength(0);
	});

	it("refuses an expired ticket", async () => {
		const { app, base } = await harness();
		const id = await startTask(app);
		const old = new OidcAuth(authOptions).sealValue(
			{
				tenantId: "tenant-1",
				userId: "alice",
				runId: id,
				expiresAt: Date.now() - 1,
			},
			"remote-task-terminal",
		);
		const client = connect(base, `ticket=${encodeURIComponent(old)}`);
		expect(await client.opened).toBe(false);
	});

	it("says so when the pod is gone", async () => {
		const { app, base, kube } = await harness({ pod: null });
		const id = await startTask(app);
		const client = connect(
			base,
			`ticket=${encodeURIComponent((await ticket(app, id)).json().ticket)}`,
		);
		await client.closed;
		expect(client.control.at(-1)?.message).toMatch(
			/has not started yet|has stopped/,
		);
		expect(kube.execs).toHaveLength(0);
	});

	it("says so when the cluster does not allow exec", async () => {
		const { app, base } = await harness({ refuse: 403 });
		const id = await startTask(app);
		const client = connect(
			base,
			`ticket=${encodeURIComponent((await ticket(app, id)).json().ticket)}`,
		);
		await client.closed;
		expect(client.control.at(-1)?.message).toMatch(
			/cluster does not allow opening a terminal/,
		);
	});

	it("keeps at most three terminals open on one task", async () => {
		const { app, base } = await harness();
		const id = await startTask(app);
		const open = async () =>
			connect(
				base,
				`ticket=${encodeURIComponent((await ticket(app, id)).json().ticket)}`,
			);
		const first = [await open(), await open(), await open()];
		for (const client of first)
			await until(() => client.control.some((m) => m.type === "ready"));
		const fourth = await open();
		await fourth.closed;
		expect(fourth.control.at(-1)?.message).toMatch(
			/already has 3 terminals open/,
		);
		// Closing one makes room again.
		first[0]?.socket.close();
		await first[0]?.closed;
		await new Promise((resolve) => setTimeout(resolve, 50));
		const again = await open();
		await until(() => again.control.some((m) => m.type === "ready"));
		for (const client of [...first, again]) client.socket.close();
	});
});

describe("pieces", () => {
	it("reads the exit code from an exec status", () => {
		expect(execStatus('{"status":"Success"}')).toEqual({ code: 0 });
		expect(
			execStatus(
				JSON.stringify({
					status: "Failure",
					details: { causes: [{ reason: "ExitCode", message: "127" }] },
				}),
			),
		).toEqual({ code: 127 });
		expect(
			execStatus('{"status":"Failure","message":"container not found"}'),
		).toEqual({
			message: "container not found",
		});
		expect(execStatus("not json")).toEqual({ message: "the shell ended" });
	});

	it("closes a terminal nobody types in", async () => {
		const kube = await fakeKube();
		servers.push(kube.wss);
		const relay = new WebSocketServer({ port: 0 });
		servers.push(relay);
		await new Promise<void>((resolve) => relay.once("listening", resolve));
		relay.on("connection", (client) =>
			bridgeTerminal(
				client,
				kubeExecOpener({
					baseUrl: `http://127.0.0.1:${kube.port}`,
					token: () => "t",
				})({ namespace: "ns", pod: "p", container: "worker" }, ["sh"]),
				{ idleMs: 100 },
			),
		);
		const client = connect(
			`127.0.0.1:${(relay.address() as AddressInfo).port}`,
			"",
		);
		await client.closed;
		expect(client.control.at(-1)?.message).toMatch(/without typing/);
	});

	it("looks in the task's checkout and falls back to sh", () => {
		const script = SHELL_COMMAND[2] ?? "";
		expect(script).toContain("hitchquill-worker-*/workspace");
		expect(script).toContain("exec sh -i");
	});
});
