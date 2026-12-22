import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appHandlers } from "./host/app.js";
import { RelayClient } from "./host/relay-client.js";
import {
	ALLOWED_REMOTELY,
	dispatchRemote,
	ON_COMPUTER,
} from "./host/remote.js";
import { type Handlers, type HostContext, handler } from "./host/types.js";

// HitchQuill in the browser, end to end (docs/web-app.md): the real control
// plane, the app's real line to it (relay-client.ts) answering with the
// host's real handlers, and the page's own browser transport
// (page/src/web/transport.js) as a tab runs it, with the gateway's part (the
// /api prefix and the signed-in person's token) played by a small fetch.

const here = import.meta.dirname;
const controlPlane = resolve(here, "../../control-plane/src/app.ts");
const transportPath = resolve(here, "../page/src/web/transport.js");

const ISSUER = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const authOptions = {
	issuer: ISSUER,
	audience: "hitchquill-control-plane",
	tenantId: "tenant-1",
	clientId: "client-1",
	redirectUri: "https://hitchquill.example.test/auth/callback",
	cookieKey: Buffer.alloc(32, 7).toString("base64"),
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
					JSON.stringify({ keys: [{ ...jwk, kid: "test-key", alg: "RS256" }] }),
				)) as typeof fetch,
};

function jwt(sub: string): string {
	const encoded = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: ISSUER,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 600,
		sub,
		tid: "tenant-1",
		preferred_username: `${sub}@example.test`,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return `${header}.${payload}.${signature}`;
}

async function freePort(): Promise<number> {
	return new Promise((done) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => done(port));
		});
	});
}

const realFetch = globalThis.fetch;
const COMPUTER = "0b9f6c2e-5d1a-4c3b-9e8f-7a6b5c4d3e2f";
let app: { close(): Promise<void>; listen(o: object): Promise<string> };
let base = "";
let relay: RelayClient;
const opened: string[] = [];
const events: Array<() => void> = [];

/** The computer's handlers: the app's own, and two that act on it. */
const handlers: Handlers = {
	...appHandlers,
	"test.slow": handler(
		() => ({}),
		async () => {
			await new Promise((done) => setTimeout(done, 30));
			return { done: true };
		},
	),
	"test.emit": handler(
		() => ({}),
		(_params, context) => {
			context.send("run", { id: "r1", text: "hello from the computer" });
			return { ok: true };
		},
	),
};

const settingsValues = new Map<string, unknown>();
const context: HostContext = {
	client: async () => {
		throw new Error("no daemon here");
	},
	folders: async () => [{ path: "/home/me", name: "Personal", home: true }],
	send: (topic, payload = {}) =>
		relay.event(
			{ topic, ...payload },
			relay.connected().map((from) => from.session),
		),
	settings: {
		get: <T>(key: string) => settingsValues.get(key) as T | undefined,
		set: async (key, value) => {
			settingsValues.set(key, value);
		},
	},
	async openExternal(target) {
		const { remoteOpen } = await import("./host/remote.js");
		if (!remoteOpen(target)) opened.push(target);
	},
	appVersion: "2.0.3",
};

/** What the gateway does for a signed-in browser: /api/x goes to the
 * control plane as /x, with the person's token. */
function gatewayFetch(sub: string): typeof fetch {
	return (async (input: string | URL | Request, init: RequestInit = {}) => {
		const path = String(input);
		if (!path.startsWith("/api/")) throw new Error(`not an API call: ${path}`);
		return realFetch(`http://${base}${path.slice("/api".length)}`, {
			...init,
			headers: {
				...(init.headers as Record<string, string>),
				authorization: `Bearer ${jwt(sub)}`,
			},
		});
	}) as typeof fetch;
}

beforeAll(async () => {
	process.env.NODE_ENV = "test";
	const { createApp } = await import(/* @vite-ignore */ controlPlane);
	const { InMemoryOperationalRepository } = await import(
		/* @vite-ignore */ resolve(
			here,
			"../../control-plane/src/operational-store.ts",
		)
	);
	const port = await freePort();
	app = createApp({
		authOptions,
		operationalRepository: new InMemoryOperationalRepository(),
		logStream: { write: () => undefined },
	});
	await app.listen({ port, host: "127.0.0.1" });
	base = `127.0.0.1:${port}`;
	relay = new RelayClient({
		server: async () => ({ serverUrl: `http://${base}`, token: jwt("alice") }),
		computerId: COMPUTER,
		secret: "s".repeat(43),
		name: "Studio Mac",
		answer: (request) =>
			dispatchRemote(
				handlers,
				request,
				context,
				undefined,
				new Set([...ALLOWED_REMOTELY, "test.slow", "test.emit"]),
			),
		changed: () => {
			for (const watcher of events.splice(0)) watcher();
		},
	});
	relay.start();
	for (let i = 0; i < 200 && !relay.current().connected; i++)
		await new Promise((done) => setTimeout(done, 10));
	expect(relay.current().connected).toBe(true);
});

afterAll(async () => {
	relay?.stop();
	await app?.close();
});

/** A tab's socket, through the gateway: /api goes, the page's own origin
 * comes along (a browser sends it), and the ticket rides in its protocols. */
function gatewaySocket(url: string, protocols: string[]): WebSocket {
	// The ticket never appears in the address.
	expect(url).not.toContain("ticket");
	return new WebSocket(url.replace("/api/v1/", "/v1/"), {
		protocols,
		headers: { origin: `http://${base}` },
	} as unknown as string[]);
}

/** Loads the page's transport as a tab would have it. */
async function tab(sub = "alice") {
	const g = globalThis as Record<string, unknown>;
	g.window = globalThis;
	g.location = { origin: `http://${base}`, reload: () => undefined };
	g.fetch = gatewayFetch(sub);
	const transport = await import(/* @vite-ignore */ transportPath);
	return transport as {
		listComputers(): Promise<{ computers: any[] }>;
		Line: new (computer: any, options?: any) => any;
		deferredBridge(): any;
	};
}

describe("HitchQuill in the browser, end to end", () => {
	it("lists the computer, connects to it, and runs the page's requests on it", async () => {
		const { listComputers, Line, deferredBridge } = await tab();
		try {
			const { computers } = await listComputers();
			expect(computers).toEqual([
				expect.objectContaining({
					computerId: COMPUTER,
					name: "Studio Mac",
					online: true,
				}),
			]);
			const hq = deferredBridge();
			// main.js asks before the line is chosen; it waits.
			const early = hq.request({ kind: "app.info" });
			const line = new Line(computers[0], {
				socket: gatewaySocket,
				opened: (url: string) => {
					opened.push(`tab:${url}`);
					return {};
				},
			});
			hq.attach(line);
			const states: string[] = [];
			line.watch((state: string) => states.push(state));
			void line.open();
			const info = await early;
			expect(info).toMatchObject({ version: "2.0.3", remote: true });
			expect(states).toContain("online");

			// A link the computer would open comes back to the tab.
			expect(
				await hq.request({
					kind: "app.openLink",
					url: "https://example.test/x",
				}),
			).toEqual({ ok: true });
			expect(opened).toContain("tab:https://example.test/x");
			expect(opened).not.toContain("https://example.test/x");

			// A refusal comes back as the request's error.
			await expect(hq.request({ kind: "app.update.restart" })).rejects.toThrow(
				/only in HitchQuill on the computer/,
			);
			await expect(hq.request({ kind: "nope.nothing" })).rejects.toThrow(
				ON_COMPUTER,
			);

			// Several at once, answered out of order, each to its own caller.
			const [slow, fast] = await Promise.all([
				hq.request({ kind: "test.slow" }),
				hq.request({ kind: "app.folders" }),
			]);
			expect(slow).toEqual({ done: true });
			expect(fast).toEqual([
				{ path: "/home/me", name: "Personal", home: true },
			]);

			// The computer's events reach the page's listeners.
			const heard: unknown[] = [];
			hq.onEvent((message: unknown) => heard.push(message));
			await hq.request({ kind: "test.emit" });
			for (let i = 0; i < 100 && !heard.length; i++)
				await new Promise((done) => setTimeout(done, 10));
			expect(heard).toEqual([
				{ topic: "run", id: "r1", text: "hello from the computer" },
			]);

			// The computer's owner sends the tab away.
			relay.disconnectAll();
			for (let i = 0; i < 100 && line.state !== "disconnected"; i++)
				await new Promise((done) => setTimeout(done, 10));
			expect(line.state).toBe("disconnected");
			line.stop();
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it("shows another person no computers, and gives them no way in", async () => {
		const { listComputers, Line } = await tab("mallory");
		try {
			expect((await listComputers()).computers).toEqual([]);
			const line = new Line(
				{ computerId: COMPUTER, name: "Studio Mac", online: true },
				{ socket: gatewaySocket },
			);
			const states: Array<[string, string | undefined]> = [];
			line.watch((state: string, detail?: string) =>
				states.push([state, detail]),
			);
			void line.open();
			for (let i = 0; i < 100 && !states.some(([s]) => s === "offline"); i++)
				await new Promise((done) => setTimeout(done, 10));
			expect(states.find(([state]) => state === "offline")?.[1]).toBe(
				"computer not found",
			);
			line.stop();
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it("reaches a computer with no app window through the headless host", async () => {
		const { mkdtemp } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const { startHeadless } = await import("./headless.js");
		const dir = await mkdtemp(resolve(tmpdir(), "hq-headless-"));
		const logged: string[] = [];
		const host = await startHeadless({
			env: {
				HITCHQUILL_ARTIFACT_SERVER_URL: `http://${base}`,
				HITCHQUILL_API_TOKEN: jwt("alice"),
				HITCHQUILL_HEADLESS_DIR: dir,
				HITCHQUILL_APP_FOLDER: dir,
				HITCHQUILL_SKIP_DEFAULT_CONFIG: "1",
			},
			argv: ["--name", "Build box"],
			log: (message) => logged.push(message),
		});
		try {
			for (let i = 0; i < 200 && !(await host.remote.state()).connected; i++)
				await new Promise((done) => setTimeout(done, 10));
			expect(await host.remote.state()).toMatchObject({
				enabled: true,
				connected: true,
				url: `http://${base}/app/`,
			});
			const { listComputers, Line, deferredBridge } = await tab();
			try {
				const { computers } = await listComputers();
				const box = computers.find((computer) => computer.name === "Build box");
				expect(box).toMatchObject({ online: true });
				const hq = deferredBridge();
				const tabOpened: string[] = [];
				const line = new Line(box, {
					socket: gatewaySocket,
					opened: (url: string) => {
						tabOpened.push(url);
						return {};
					},
				});
				const heard: any[] = [];
				line.events.add((message: unknown) => heard.push(message));
				void line.open();
				// A browser the box does not know gets nothing but pairing...
				const pairing = await line.request({ kind: "remote.pairing" });
				expect(pairing).toMatchObject({ paired: false, computer: "Build box" });
				await expect(line.request({ kind: "app.info" })).rejects.toThrow(
					/Pair this browser first/,
				);
				const code = /(\d{6})$/.exec(
					logged.find((message) => message.includes("type this code")) ?? "",
				)?.[1];
				expect(code).toMatch(/^\d{6}$/);
				// ...and hears nothing from it: not the box's own "remote"
				// event (which holds the code, for the box's window), not a chat.
				host.context.send("run", { id: "r9", text: "secret work" });
				await new Promise((done) => setTimeout(done, 100));
				expect(heard).toEqual([]);
				// Guessing fails, and the code is in nothing the tab got.
				const wrong = code === "000000" ? "000001" : "000000";
				await expect(
					line.request({ kind: "remote.pair", code: wrong }),
				).rejects.toThrow(/not the code/);
				// ...until it types the code the box shows (its log, headless).
				expect(await line.request({ kind: "remote.pair", code })).toMatchObject(
					{ paired: true },
				);
				// Paired, it hears the box: the "remote" state, without codes.
				host.context.send("run", { id: "r10", text: "now you see it" });
				for (let i = 0; i < 100 && !heard.some((m) => m.id === "r10"); i++)
					await new Promise((done) => setTimeout(done, 10));
				expect(heard).toContainEqual(
					expect.objectContaining({ topic: "run", id: "r10" }),
				);
				expect(JSON.stringify(heard)).not.toContain(code);
				expect(JSON.stringify(heard)).not.toContain("secret work");
				hq.attach(line);
				// The real host's own handlers, answering from the box.
				const info = await hq.request({ kind: "app.info" });
				expect(info).toMatchObject({
					remote: true,
					folders: [expect.objectContaining({ home: true, path: dir })],
				});
				// A link the box would open goes back to the tab.
				await hq.request({
					kind: "app.openLink",
					url: "https://example.test/from-box",
				});
				expect(tabOpened).toContain("https://example.test/from-box");
				const state = await hq.request({ kind: "account.remote.state" });
				expect(state).toMatchObject({ enabled: true, browsers: 1 });
				expect(state.pairing).toBeUndefined();
				await expect(
					hq.request({ kind: "account.remote.set", enabled: false }),
				).rejects.toThrow(/only in HitchQuill on the computer/);
				line.stop();
			} finally {
				globalThis.fetch = realFetch;
			}
		} finally {
			await host.remote.set(false);
		}
	});
});
