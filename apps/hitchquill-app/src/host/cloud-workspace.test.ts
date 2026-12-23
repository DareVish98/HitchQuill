import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { heartbeatMs, modelProxyEnv } from "../headless.js";
import { chatHandlers } from "./chat.js";
import {
	cloneArgs,
	cloneTarget,
	cloudWorkspaceHandlers,
	startHeartbeat,
} from "./cloud-workspace.js";
import { relayedCallback } from "./connector-auth.js";
import { dispatch } from "./dispatch.js";
import { handoffHandlers, setHandoffDeps } from "./handoff.js";
import { allHandlers } from "./index.js";
import { CLOUD, PeersBridge } from "./peers.js";
import type { RelayClient, SocketLike } from "./relay-client.js";
import { remoteProblem } from "./remote.js";
import { remoteControlService } from "./remote-service.js";
import type { HostContext } from "./types.js";

type Calls = Array<{ command: string; args: string[]; cwd?: string }>;

function contextFor(overrides: Partial<HostContext> = {}): HostContext {
	const values = new Map<string, unknown>();
	return {
		client: async () => {
			throw new Error("no daemon in this test");
		},
		folders: async () => [{ path: "/home/me", name: "Personal", home: true }],
		send: () => undefined,
		settings: {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: async (key, value) => {
				values.set(key, value);
			},
		},
		openExternal: async () => undefined,
		appVersion: "9.9.9",
		...overrides,
	};
}

const cloud = (calls: Calls = []) => ({
	serverUrl: "https://hq.example.test",
	token: async () => "workspace-token",
	gitHosts: ["git.example.test"],
	reposDir: "/workspace/repos",
	run: async (command: string, args: string[], options?: { cwd?: string }) => {
		calls.push({ command, args, cwd: options?.cwd });
		return "";
	},
});

describe("the cloud policy", () => {
	it("lets a tab do what a cloud workspace can, and refuses the rest", () => {
		// Allowed from a browser everywhere.
		expect(remoteProblem("chat.send", {}, undefined, "cloud")).toBeUndefined();
		// Refused on a computer, allowed in the workspace (its own place).
		expect(remoteProblem("library.manageMcp", {})).toMatch(/computer/);
		expect(
			remoteProblem("library.manageMcp", {}, undefined, "cloud"),
		).toBeUndefined();
		expect(
			remoteProblem("workspace.addRepository", {}, undefined, "cloud"),
		).toBeUndefined();
		expect(remoteProblem("workspace.addRepository", {})).toBeDefined();
		// Unrestricted chats: a computer's rule, not the workspace's.
		expect(
			remoteProblem("chat.send", { permissionMode: "unrestricted" }),
		).toBeDefined();
		expect(
			remoteProblem(
				"chat.send",
				{ permissionMode: "unrestricted" },
				undefined,
				"cloud",
			),
		).toBeUndefined();
		// Still refused in the cloud: things of a computer.
		expect(remoteProblem("remote.set", {}, undefined, "cloud")).toBe(
			"That isn't available in a cloud workspace",
		);
		expect(remoteProblem("made.up", {}, undefined, "cloud")).toBeDefined();
	});
});

function fakeLine() {
	const makeLine = () =>
		({
			start: () => undefined,
			stop: () => undefined,
			current: () => ({ connected: true, browsers: 1 }),
			connected: () => [],
			event: () => undefined,
			disconnectAll: () => undefined,
			disconnect: () => undefined,
			audit: () => undefined,
		}) as unknown as RelayClient;
	return { makeLine };
}

function service(cloudMode: boolean, clock = { at: 1_000_000 }) {
	const context = contextFor();
	const remote = remoteControlService({
		context,
		handlers: allHandlers(),
		log: () => undefined,
		name: cloudMode ? "Cloud" : "Studio Mac",
		makeLine: fakeLine().makeLine,
		now: () => clock.at,
		user: async () => "tenant/alice",
		account: async () => ({
			serverUrl: () => "https://hq.example.test",
			relayServer: async () => ({
				serverUrl: "https://hq.example.test",
				token: "t",
			}),
		}),
		...(cloudMode ? { cloud: true } : {}),
	});
	context.remoteControl = remote;
	return { context, remote, clock };
}

const tab = {
	session: "s1",
	browser: {
		id: "00000000-0000-4000-8000-000000000001",
		agent: "TestBrowser/1.0",
		address: "203.0.113.9",
	},
};

describe("pairing", () => {
	it("is not needed in a cloud workspace", async () => {
		const { remote } = service(true);
		await remote.set(true);
		expect(await remote.answer({ kind: "remote.pairing" }, tab)).toMatchObject({
			ok: true,
			result: { paired: true },
		});
		const info = await remote.answer({ kind: "app.info" }, tab);
		expect(info, JSON.stringify(info)).toMatchObject({ ok: true });
	});

	it("is still needed on a computer", async () => {
		const { remote } = service(false);
		await remote.set(true);
		expect(await remote.answer({ kind: "remote.pairing" }, tab)).toMatchObject({
			ok: true,
			result: { paired: false },
		});
		expect(await remote.answer({ kind: "app.info" }, tab)).toMatchObject({
			ok: false,
		});
	});

	it("counts only requests that are not keep-alives as activity", async () => {
		const { remote, clock } = service(true);
		await remote.set(true);
		expect(remote.lastActiveAt()).toBeUndefined();
		await remote.answer({ kind: "app.info" }, tab);
		await remote.answer({ kind: "workspace.list" }, tab);
		expect(remote.lastActiveAt()).toBeUndefined();
		clock.at = 2_000_000;
		await remote.answer({ kind: "probe.nothing" }, tab);
		expect(remote.lastActiveAt()).toBe(2_000_000);
	});
});

describe("adding a repository", () => {
	it("clones only https addresses on the allowed hosts", () => {
		const where = { gitHosts: ["git.example.test"], reposDir: "/r" };
		expect(cloneTarget("https://git.example.test/team/app", where)).toEqual({
			url: "https://git.example.test/team/app.git",
			host: "git.example.test",
			dir: "/r/team/app",
			name: "app",
		});
		for (const bad of [
			"https://elsewhere.example/team/app",
			"http://git.example.test/team/app",
			"https://me:pw@git.example.test/team/app",
			"https://git.example.test/app",
			"https://git.example.test/team/../app",
			"ssh://git.example.test/team/app",
		])
			expect(() => cloneTarget(bad, where), bad).toThrow();
		expect(
			cloneArgs("https://git.example.test/team/app.git", "/r/team/app"),
		).toEqual([
			"clone",
			"--filter=blob:none",
			"--",
			"https://git.example.test/team/app.git",
			"/r/team/app",
		]);
	});

	it("refuses a host that isn't allowed, and clones one that is", async () => {
		const calls: Calls = [];
		const context = contextFor({ cloud: cloud(calls) });
		await expect(
			dispatch(
				cloudWorkspaceHandlers,
				{
					kind: "workspace.addRepository",
					url: "https://elsewhere.example/team/app",
				},
				context,
			),
		).rejects.toThrow(/git\.example\.test only/);
		expect(calls).toEqual([]);
		const reposDir = await mkdtemp(join(tmpdir(), "hq-repos-"));
		const added = (await dispatch(
			cloudWorkspaceHandlers,
			{
				kind: "workspace.addRepository",
				url: "https://git.example.test/team/app",
			},
			{ ...context, cloud: { ...cloud(calls), reposDir } },
		)) as { folder: string; name: string };
		expect(added).toEqual({
			folder: join(reposDir, "team", "app"),
			name: "app",
		});
		expect(calls).toEqual([
			{
				command: "git",
				args: cloneArgs(
					"https://git.example.test/team/app.git",
					join(reposDir, "team", "app"),
				),
				cwd: undefined,
			},
		]);
		expect(context.settings.get("folders")).toEqual([
			join(reposDir, "team", "app"),
		]);
		await rm(reposDir, { recursive: true, force: true });
	});
});

describe("connector sign-in from a tab", () => {
	it("refuses a state nobody is waiting for, and finishes one that is", async () => {
		const context = contextFor({ cloud: cloud() });
		await expect(
			dispatch(
				cloudWorkspaceHandlers,
				{ kind: "connectors.oauthComplete", state: "made-up", code: "c" },
				context,
			),
		).rejects.toThrow(/isn't waiting here/);
		const waiting = relayedCallback(
			"https://hq.example.test/app/oauth-callback.html",
		);
		await dispatch(
			cloudWorkspaceHandlers,
			{ kind: "connectors.oauthComplete", state: waiting.state, code: "abc" },
			context,
		);
		await expect(waiting.code).resolves.toBe("abc");
		waiting.close();
		// Only in a cloud workspace.
		await expect(
			dispatch(
				cloudWorkspaceHandlers,
				{ kind: "connectors.oauthComplete", state: "x", code: "c" },
				contextFor(),
			),
		).rejects.toThrow(/cloud workspace/);
	});
});

describe("moving a chat", () => {
	afterEach(() => setHandoffDeps({}));

	it("exports from a computer, imports in the workspace, and stops the original", async () => {
		const SESSION = "11111111-2222-4333-8444-555555555555";
		const NEW = "99999999-2222-4333-8444-555555555555";
		const COMMIT = "a".repeat(40);
		const calls: Calls = [];
		const run = async (
			command: string,
			args: string[],
			options?: { cwd?: string },
		) => {
			calls.push({ command, args, cwd: options?.cwd });
			if (args[0] === "remote")
				return "https://git.example.test/team/app.git\n";
			return "";
		};
		setHandoffDeps({
			run,
			inspect: async () => ({
				repository: "https://git.example.test/team/app",
				baseRef: COMMIT,
				problems: [],
				dirty: true,
				pushed: true,
			}),
			snapshot: async () => ({
				commit: COMMIT,
				branch: "hitchquill/start-111111112222",
				included: 2,
				leftOut: [],
			}),
		});
		const computer = contextFor({
			environment: { kind: "computer", name: "Studio Mac" },
			folders: async () => [
				{ path: "/home/me", name: "Personal", home: true },
				{ path: "/code/app", name: "app", home: false },
			],
			client: async () =>
				({
					getSession: async () => ({
						id: SESSION,
						title: "Fix the build",
						runs: [{ status: "completed" }],
						workLocation: { path: "/code/app-wt" },
					}),
					exportSession: async () => ({
						content: JSON.stringify({ id: SESSION, messages: [] }),
					}),
					prompt: async () => {
						throw new Error("a moved chat must not be sent to");
					},
				}) as never,
		});
		const { bundle } = (await dispatch(
			handoffHandlers,
			{ kind: "chat.handoff.export", folder: "/code/app", sessionId: SESSION },
			computer,
		)) as { bundle: Record<string, unknown> };
		expect(bundle).toMatchObject({
			version: 1,
			title: "Fix the build",
			repo: {
				remote: "https://git.example.test/team/app",
				branch: "hitchquill/start-111111112222",
				commit: COMMIT,
				snapshot: true,
			},
			from: { environment: "computer", name: "Studio Mac", sessionId: SESSION },
		});

		const imported: unknown[] = [];
		const workspace = contextFor({
			environment: { kind: "cloud", name: "Cloud" },
			cloud: cloud(),
			folders: async () => [
				{ path: "/workspace/Personal", name: "Personal", home: true },
				{ path: "/workspace/repos/team/app", name: "app", home: false },
			],
			client: async (folder) => {
				expect(folder).toBe("/workspace/repos/team/app");
				return {
					importSession: async (params: unknown) => {
						imported.push(params);
						return { id: NEW };
					},
					setWorkLocation: async () => undefined,
				} as never;
			},
		});
		calls.length = 0;
		const result = (await dispatch(
			handoffHandlers,
			{ kind: "chat.handoff.import", bundle },
			workspace,
		)) as { folder: string; sessionId: string };
		expect(result).toEqual({
			folder: "/workspace/repos/team/app",
			sessionId: NEW,
		});
		expect(imported).toEqual([
			{ session: bundle.session, title: "Fix the build" },
		]);
		const gitArgs = calls.map((call) => call.args.join(" "));
		expect(gitArgs).toContain(
			"fetch --no-tags origin hitchquill/start-111111112222",
		);
		// The workspace's own clone, clean: switched to the chat's work.
		expect(gitArgs).toContain(
			"checkout -B hitchquill/start-111111112222 FETCH_HEAD",
		);

		await dispatch(
			handoffHandlers,
			{
				kind: "chat.handoff.done",
				sessionId: SESSION,
				to: { environment: "cloud", name: "Cloud", sessionId: NEW },
			},
			computer,
		);
		await expect(
			dispatch(
				chatHandlers,
				{
					kind: "chat.send",
					folder: "/code/app",
					sessionId: SESSION,
					prompt: "more",
				},
				computer,
			),
		).rejects.toThrow("This chat continues in Cloud");
		await expect(
			dispatch(
				handoffHandlers,
				{ kind: "chat.handoff.export", sessionId: SESSION },
				computer,
			),
		).rejects.toThrow(/continues in Cloud/);
	});

	it("refuses to move a chat that is working", async () => {
		const SESSION = "11111111-2222-4333-8444-555555555556";
		const context = contextFor({
			client: async () =>
				({
					getSession: async () => ({
						id: SESSION,
						title: "Busy",
						runs: [{ status: "running" }],
					}),
				}) as never,
		});
		await expect(
			dispatch(
				handoffHandlers,
				{ kind: "chat.handoff.export", sessionId: SESSION },
				context,
			),
		).rejects.toThrow(/Stop this chat/);
	});
});

class FakeSocket implements SocketLike {
	readyState = 1;
	sent: Array<Record<string, unknown>> = [];
	closed: number[] = [];
	private listeners = new Map<string, Array<(event: unknown) => void>>();
	constructor(
		readonly url: string,
		readonly protocols: string[],
		readonly headers: Record<string, string>,
	) {}
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	close(code = 1000) {
		this.closed.push(code);
		this.readyState = 3;
		this.emit("close", { code });
	}
	addEventListener(type: string, listener: (event: unknown) => void) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	emit(type: string, event: unknown) {
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
	frame(value: unknown) {
		this.emit("message", { data: JSON.stringify(value) });
	}
}

describe("the app's other places", () => {
	it("lists them, opens a line as a tab would, and routes answers and events", async () => {
		const sockets: FakeSocket[] = [];
		const asked: Array<{ url: string; body?: unknown }> = [];
		const events: Array<[string, Record<string, unknown>]> = [];
		const changes: unknown[] = [];
		const fakeFetch = (async (url: string, init?: RequestInit) => {
			asked.push({
				url,
				body: init?.body ? JSON.parse(String(init.body)) : undefined,
			});
			const json = (body: unknown) =>
				new Response(JSON.stringify(body), { status: 200 });
			if (url.endsWith("/v1/web/computers"))
				return json({
					computers: [
						{ computerId: "own", name: "This Mac", online: true },
						{ computerId: "pc-2", name: "Laptop", online: false },
						{
							computerId: "ws-1",
							kind: "cloud",
							name: "Cloud",
							online: true,
							workspace: { computerId: "ws-1", state: "running", online: true },
						},
					],
				});
			if (url.endsWith("/v1/web/ticket"))
				return json({ path: "/v1/web/relay", ticket: "tk" });
			return new Response("{}", { status: 404 });
		}) as typeof fetch;
		const bridge = new PeersBridge({
			server: async () => ({
				serverUrl: "https://hq.example.test",
				token: "app-token",
			}),
			ownComputerId: () => "own",
			browserId: async () => "00000000-0000-4000-8000-000000000009",
			event: (peerId, message) => events.push([peerId, message]),
			changed: (peers) => changes.push(peers),
			fetch: fakeFetch,
			socket: (url, protocols, headers) => {
				const socket = new FakeSocket(url, protocols, headers);
				sockets.push(socket);
				return socket;
			},
		});
		const peers = await bridge.list();
		expect(peers.map((peer) => [peer.id, peer.kind])).toEqual([
			["pc-2", "computer"],
			[CLOUD, "cloud"],
		]);
		expect(changes).toHaveLength(1);

		const answer = bridge.request(CLOUD, { kind: "workspace.list" });
		await new Promise((done) => setTimeout(done, 0));
		expect(asked.at(-1)).toEqual({
			url: "https://hq.example.test/v1/web/ticket",
			body: {
				computerId: "ws-1",
				browserId: "00000000-0000-4000-8000-000000000009",
			},
		});
		const socket = sockets[0] as FakeSocket;
		expect(socket.url).toBe("wss://hq.example.test/v1/web/relay");
		expect(socket.protocols).toEqual([
			"hitchquill.relay.v1",
			"hitchquill.ticket.tk",
		]);
		expect(socket.headers).toEqual({ origin: "https://hq.example.test" });
		// Nothing goes out until the place says it is online.
		expect(socket.sent).toEqual([]);
		socket.frame({ type: "computer", state: "online", name: "Cloud" });
		expect(socket.sent).toEqual([
			{ type: "request", id: "1", request: { kind: "workspace.list" } },
		]);
		socket.frame({ type: "event", message: { topic: "chat", x: 1 } });
		expect(events).toEqual([[CLOUD, { topic: "chat", x: 1 }]]);
		socket.frame({
			type: "response",
			id: "1",
			ok: true,
			result: { folders: [] },
		});
		await expect(answer).resolves.toEqual({ folders: [] });

		const failing = bridge.request(CLOUD, { kind: "chat.send" });
		socket.frame({ type: "response", id: "2", ok: false, error: "No" });
		await expect(failing).rejects.toThrow("No");

		await expect(bridge.request("someone-else", {})).rejects.toThrow(
			/not one of yours/,
		);
		await expect(bridge.start("pc-2")).rejects.toThrow(/Only the cloud/);
		bridge.stop();
		expect(socket.closed).toContain(1000);
	});
});

describe("the workspace heartbeat", () => {
	it("sends busy, tabs and activeAt, and ends when the workspace is stopped", async () => {
		const bodies: unknown[] = [];
		let status = 200;
		let stopped = 0;
		const fakeFetch = (async (url: string, init?: RequestInit) => {
			expect(url).toBe("https://hq.example.test/v1/workspace/heartbeat");
			bodies.push(JSON.parse(String(init?.body)));
			return new Response("{}", { status });
		}) as typeof fetch;
		const stop = startHeartbeat({
			serverUrl: "https://hq.example.test/",
			token: async () => "workspace-token",
			read: async () => ({
				busy: true,
				tabs: 2,
				activeAt: "2026-12-23T10:00:00.000Z",
			}),
			fetch: fakeFetch,
			everyMs: 10,
			stopped: () => stopped++,
		});
		await new Promise((done) => setTimeout(done, 5));
		expect(bodies[0]).toEqual({
			busy: true,
			tabs: 2,
			activeAt: "2026-12-23T10:00:00.000Z",
		});
		status = 409;
		await new Promise((done) => setTimeout(done, 40));
		const sent = bodies.length;
		await new Promise((done) => setTimeout(done, 40));
		expect(stopped).toBe(1);
		expect(bodies.length).toBe(sent);
		stop();
		expect(heartbeatMs("30")).toBe(30_000);
		expect(heartbeatMs("0")).toBe(60_000);
		expect(heartbeatMs(undefined)).toBe(60_000);
	});
});

describe("model calls in a workspace", () => {
	it("go through the proxy, which records usage, so the daemon reports none", () => {
		expect(
			modelProxyEnv({ HITCHQUILL_MODEL_PROXY_URL: "https://proxy.test" }, "t"),
		).toMatchObject({
			HITCHQUILL_PROVIDER: "databricks",
			DATABRICKS_HOST: "https://proxy.test",
			DATABRICKS_TOKEN: "t",
			HITCHQUILL_USAGE_REPORTING: "off",
		});
		expect(modelProxyEnv({}, "t")).toEqual({});
	});
});
