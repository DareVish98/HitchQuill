import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApp } from "./app.js";
import { clientScopeAllows } from "./auth.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import { redactUrl } from "./request-policy.js";
import {
	BROWSER_PATH,
	CLOSE,
	DEVICE_PATH,
	InMemoryComputerRegistry,
	MAX_BROWSERS,
	relayReplicaUrl,
	sameOrigin,
} from "./web-relay.js";

// Two real control planes (replicas) sharing one registry, a "computer" that
// dials in as the HitchQuill app does, and browser tabs as the web app opens
// them. Everything goes over real sockets.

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

async function signJwt(sub: string) {
	const { sign } = await import("node:crypto");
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

const COMPUTER = "0b9f6c2e-5d1a-4c3b-9e8f-7a6b5c4d3e2f";
const OTHER_COMPUTER = "1c0a7d3f-6e2b-4d4c-8f9a-8b7c6d5e4f30";
const servers: FastifyInstance[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.terminate();
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A port nothing listens on yet, for a replica to be told before it starts. */
async function freePort(): Promise<number> {
	const { createServer } = await import("node:net");
	return new Promise((resolve) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});
}

async function listening(
	registry = new InMemoryComputerRegistry(),
	store = new InMemoryOperationalRepository(),
) {
	const port = await freePort();
	const app = createApp({
		authOptions,
		operationalRepository: store,
		computerRegistry: registry,
		relayReplicaUrl: `http://127.0.0.1:${port}`,
	});
	servers.push(app);
	await app.listen({ port, host: "127.0.0.1" });
	return { app, registry, store, base: `127.0.0.1:${port}` };
}

type Frame = Record<string, any>;

function open(
	url: string,
	headers: Record<string, string> = {},
): {
	socket: WebSocket;
	frames: Frame[];
	opened: Promise<boolean>;
	closed: Promise<{ code: number; reason: string }>;
} {
	const socket = new WebSocket(url, { headers });
	sockets.push(socket);
	const frames: Frame[] = [];
	socket.on("message", (data) => frames.push(JSON.parse(String(data))));
	return {
		socket,
		frames,
		opened: new Promise((resolve) => {
			socket.once("open", () => resolve(true));
			socket.once("unexpected-response", () => resolve(false));
			socket.once("error", () => resolve(false));
		}),
		closed: new Promise((resolve) =>
			socket.once("close", (code, reason) =>
				resolve({ code, reason: reason.toString() }),
			),
		),
	};
}

const until = async (check: () => boolean) => {
	for (let i = 0; i < 300 && !check(); i++)
		await new Promise((resolve) => setTimeout(resolve, 10));
	expect(check()).toBe(true);
};

/** The app on a computer: asks for a ticket, dials in, and answers each
 * request with what `answer` returns. */
async function computer(
	app: FastifyInstance,
	base: string,
	options: {
		sub?: string;
		computerId?: string;
		name?: string;
		answer?: (request: Frame) => Frame;
	} = {},
) {
	const issued = await app.inject({
		method: "POST",
		url: "/v1/relay/device-ticket",
		headers: await signJwt(options.sub ?? "alice"),
		payload: {
			computerId: options.computerId ?? COMPUTER,
			name: options.name ?? "Studio Mac",
		},
	});
	expect(issued.statusCode).toBe(200);
	expect(issued.json().path).toBe(DEVICE_PATH);
	const line = open(
		`ws://${base}${DEVICE_PATH}?ticket=${encodeURIComponent(issued.json().ticket)}`,
	);
	line.socket.on("message", (data) => {
		const frame = JSON.parse(String(data));
		if (frame.type !== "request") return;
		const answer = options.answer?.(frame.request) ?? {
			ok: true,
			result: { echo: frame.request },
		};
		line.socket.send(
			JSON.stringify({
				type: "response",
				session: frame.session,
				id: frame.id,
				...answer,
			}),
		);
	});
	expect(await line.opened).toBe(true);
	return line;
}

async function browserTicket(
	app: FastifyInstance,
	sub = "alice",
	computerId = COMPUTER,
) {
	return app.inject({
		method: "POST",
		url: "/v1/web/ticket",
		headers: await signJwt(sub),
		payload: { computerId },
	});
}

async function tab(
	app: FastifyInstance,
	base: string,
	options: { sub?: string; origin?: string | null } = {},
) {
	const issued = await browserTicket(app, options.sub);
	expect(issued.statusCode).toBe(200);
	expect(issued.json().path).toBe(BROWSER_PATH);
	return open(
		`ws://${base}${BROWSER_PATH}?ticket=${encodeURIComponent(issued.json().ticket)}`,
		options.origin === null
			? {}
			: { origin: options.origin ?? `http://${base}` },
	);
}

describe("HitchQuill in the browser: the relay", () => {
	it("passes a tab's requests to its computer and the answers and events back", async () => {
		const { app, base } = await listening();
		const line = await computer(app, base, {
			answer: (request) =>
				request.kind === "app.openLink"
					? {
							ok: true,
							result: { ok: true },
							open: ["https://example.test/page", "file:///etc/passwd"],
						}
					: request.kind === "chat.fail"
						? { ok: false, error: "That request is not allowed" }
						: { ok: true, result: { echo: request } },
		});
		const browser = await tab(app, base);
		expect(await browser.opened).toBe(true);
		await until(() =>
			browser.frames.some((f) => f.type === "computer" && f.state === "online"),
		);
		expect(browser.frames[0]).toEqual({
			type: "computer",
			state: "online",
			name: "Studio Mac",
		});
		// The computer hears of the tab.
		await until(() =>
			line.frames.some((f) => f.type === "browser" && f.state === "open"),
		);

		browser.socket.send(
			JSON.stringify({
				type: "request",
				id: 1,
				request: { kind: "chat.list", folder: "x" },
			}),
		);
		await until(() => browser.frames.some((f) => f.type === "response"));
		expect(browser.frames.find((f) => f.type === "response")).toEqual({
			type: "response",
			id: 1,
			ok: true,
			result: { echo: { kind: "chat.list", folder: "x" } },
		});

		browser.socket.send(
			JSON.stringify({
				type: "request",
				id: "two",
				request: { kind: "app.openLink" },
			}),
		);
		browser.socket.send(
			JSON.stringify({
				type: "request",
				id: 3,
				request: { kind: "chat.fail" },
			}),
		);
		await until(
			() => browser.frames.filter((f) => f.type === "response").length === 3,
		);
		// Only https links go back to be opened.
		expect(browser.frames.find((f) => f.id === "two")?.open).toEqual([
			"https://example.test/page",
		]);
		expect(browser.frames.find((f) => f.id === 3)).toEqual({
			type: "response",
			id: 3,
			ok: false,
			error: "That request is not allowed",
		});

		line.socket.send(
			JSON.stringify({ type: "event", message: { topic: "run", n: 1 } }),
		);
		await until(() => browser.frames.some((f) => f.type === "event"));
		expect(browser.frames.find((f) => f.type === "event")?.message).toEqual({
			topic: "run",
			n: 1,
		});

		// A computer cannot answer a request nobody asked.
		line.socket.send(
			JSON.stringify({
				type: "response",
				session: line.frames[0]?.session,
				id: 99,
				ok: true,
			}),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(browser.frames.some((f) => f.id === 99)).toBe(false);

		// The tab leaves; the computer hears of it.
		browser.socket.close();
		await until(() =>
			line.frames.some((f) => f.type === "browser" && f.state === "closed"),
		);
	});

	it("lists only the person's own computers, and never another person's", async () => {
		const { app, base } = await listening();
		await computer(app, base);
		const mine = await app.inject({
			method: "GET",
			url: "/v1/web/computers",
			headers: await signJwt("alice"),
		});
		expect(mine.statusCode).toBe(200);
		expect(mine.json().computers).toEqual([
			expect.objectContaining({
				computerId: COMPUTER,
				name: "Studio Mac",
				online: true,
			}),
		]);
		expect(JSON.stringify(mine.json())).not.toContain("127.0.0.1");
		const theirs = await app.inject({
			method: "GET",
			url: "/v1/web/computers",
			headers: await signJwt("mallory"),
		});
		expect(theirs.json().computers).toEqual([]);
		// Another person cannot get a ticket for it.
		expect((await browserTicket(app, "mallory")).statusCode).toBe(404);
		expect((await browserTicket(app, "alice", OTHER_COMPUTER)).statusCode).toBe(
			404,
		);
	});

	it("refuses a socket without a good ticket, an expired one, or from another site", async () => {
		const { app, base } = await listening();
		await computer(app, base);
		const forged = open(`ws://${base}${BROWSER_PATH}?ticket=nope`, {
			origin: `http://${base}`,
		});
		expect(await forged.opened).toBe(false);
		// A device ticket does not open a browser socket (purposes differ).
		const issued = await app.inject({
			method: "POST",
			url: "/v1/relay/device-ticket",
			headers: await signJwt("alice"),
			payload: { computerId: COMPUTER, name: "Studio Mac" },
		});
		const swapped = open(
			`ws://${base}${BROWSER_PATH}?ticket=${encodeURIComponent(issued.json().ticket)}`,
			{ origin: `http://${base}` },
		);
		expect(await swapped.opened).toBe(false);
		const elsewhere = await tab(app, base, {
			origin: "https://evil.example.test",
		});
		expect(await elsewhere.opened).toBe(false);
		const noOrigin = await tab(app, base, { origin: null });
		expect(await noOrigin.opened).toBe(false);
	});

	it("checks the computer's id and name", async () => {
		const { app } = await listening();
		for (const payload of [
			{ computerId: "../../etc", name: "Mac" },
			{ computerId: COMPUTER, name: "" },
			{ computerId: COMPUTER, name: "bad\u0007name" },
			{ computerId: COMPUTER, name: "x".repeat(81) },
		]) {
			const response = await app.inject({
				method: "POST",
				url: "/v1/relay/device-ticket",
				headers: await signJwt("alice"),
				payload,
			});
			expect(response.statusCode).toBe(400);
		}
	});

	it("closes the tab when the computer goes offline, and says so when it is", async () => {
		const { app, base } = await listening();
		const line = await computer(app, base);
		const browser = await tab(app, base);
		expect(await browser.opened).toBe(true);
		line.socket.close();
		expect((await browser.closed).code).toBe(CLOSE.offline);
		await until(() => app.server.listening);
		const list = await app.inject({
			method: "GET",
			url: "/v1/web/computers",
			headers: await signJwt("alice"),
		});
		await until(() => true);
		expect(list.json().computers[0]?.online).toBe(false);
		const again = await tab(app, base);
		const closed = await again.closed;
		expect(closed.code).toBe(CLOSE.offline);
	});

	it("lets the computer's owner disconnect a tab from the computer", async () => {
		const { app, base } = await listening();
		const line = await computer(app, base);
		const browser = await tab(app, base);
		await until(() => line.frames.some((f) => f.type === "browser"));
		const session = line.frames.find((f) => f.type === "browser")?.session;
		line.socket.send(JSON.stringify({ type: "disconnect", session }));
		expect((await browser.closed).code).toBe(CLOSE.disconnected);
	});

	it("keeps a tab when its computer reconnects, and moves it to the new line", async () => {
		const { app, base } = await listening();
		const first = await computer(app, base);
		const browser = await tab(app, base);
		await until(() => browser.frames.some((f) => f.type === "computer"));
		const second = await computer(app, base, {
			answer: () => ({ ok: true, result: "from the new line" }),
		});
		expect((await first.closed).code).toBe(CLOSE.replaced);
		browser.socket.send(
			JSON.stringify({ type: "request", id: 7, request: { kind: "app.info" } }),
		);
		await until(() => browser.frames.some((f) => f.id === 7));
		expect(browser.frames.find((f) => f.id === 7)?.result).toBe(
			"from the new line",
		);
		expect(second.socket.readyState).toBe(WebSocket.OPEN);
	});

	it(`allows at most ${MAX_BROWSERS} tabs per computer`, async () => {
		const { app, base } = await listening();
		await computer(app, base);
		const tabs = [];
		for (let i = 0; i < MAX_BROWSERS; i++) {
			const browser = await tab(app, base);
			expect(await browser.opened).toBe(true);
			await until(() => browser.frames.length > 0);
			tabs.push(browser);
		}
		const extra = await tab(app, base);
		expect((await extra.closed).code).toBe(CLOSE.tooMany);
	});

	it("refuses requests that are not requests", async () => {
		const { app, base } = await listening();
		const line = await computer(app, base);
		const browser = await tab(app, base);
		await until(() => browser.frames.length > 0);
		browser.socket.send("not json");
		browser.socket.send(JSON.stringify({ type: "event", message: {} }));
		browser.socket.send(
			JSON.stringify({ type: "request", id: "bad id!", request: {} }),
		);
		browser.socket.send(
			JSON.stringify({ type: "request", id: 5, request: ["kind"] }),
		);
		await until(() => browser.frames.some((f) => f.id === 5));
		expect(browser.frames.find((f) => f.id === 5)).toMatchObject({
			ok: false,
			error: "Not a request",
		});
		expect(line.frames.filter((f) => f.type === "request")).toEqual([]);
	});

	it("joins a tab on one replica to a computer on another", async () => {
		const registry = new InMemoryComputerRegistry();
		const a = await listening(registry);
		const b = await listening(registry);
		const line = await computer(a.app, a.base);
		const browser = await tab(b.app, b.base);
		expect(await browser.opened).toBe(true);
		await until(() =>
			browser.frames.some((f) => f.type === "computer" && f.state === "online"),
		);
		browser.socket.send(
			JSON.stringify({
				type: "request",
				id: 1,
				request: { kind: "workspace.list" },
			}),
		);
		await until(() => browser.frames.some((f) => f.type === "response"));
		expect(browser.frames.find((f) => f.type === "response")?.result).toEqual({
			echo: { kind: "workspace.list" },
		});
		line.socket.send(
			JSON.stringify({ type: "event", message: { topic: "run" } }),
		);
		await until(() => browser.frames.some((f) => f.type === "event"));
		line.socket.close();
		expect((await browser.closed).code).toBe(CLOSE.offline);
	});

	it("forgets an offline computer, but not a connected one", async () => {
		const { app, base } = await listening();
		const line = await computer(app, base);
		const busy = await app.inject({
			method: "DELETE",
			url: `/v1/web/computers/${COMPUTER}`,
			headers: await signJwt("alice"),
		});
		expect(busy.statusCode).toBe(409);
		line.socket.close();
		await line.closed;
		await new Promise((resolve) => setTimeout(resolve, 50));
		const gone = await app.inject({
			method: "DELETE",
			url: `/v1/web/computers/${COMPUTER}`,
			headers: await signJwt("alice"),
		});
		expect(gone.statusCode).toBe(200);
		const list = await app.inject({
			method: "GET",
			url: "/v1/web/computers",
			headers: await signJwt("alice"),
		});
		expect(list.json().computers).toEqual([]);
	});

	it("records who connected to which computer in the audit log", async () => {
		const { app, base, store } = await listening();
		const line = await computer(app, base);
		const browser = await tab(app, base);
		await until(() => browser.frames.length > 0);
		browser.socket.close();
		await browser.closed;
		line.socket.close();
		await line.closed;
		const actions = async () =>
			(await store.listAudit("tenant-1")).map((row) => ({
				action: row.action,
				resource: row.resource,
				actor: row.actor,
			}));
		for (let i = 0; i < 100; i++) {
			if (
				(await actions()).some(
					(row) => row.action === "web app computer disconnected",
				)
			)
				break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const rows = (await actions()).filter((row) =>
			String(row.action).startsWith("web app "),
		);
		expect(rows.map((row) => row.action).sort()).toEqual([
			"web app browser connected",
			"web app browser disconnected",
			"web app computer connected",
			"web app computer disconnected",
		]);
		for (const row of rows) {
			expect(row.resource).toBe(COMPUTER);
			expect(row.actor).toBe("alice");
		}
	});
});

describe("the relay's small rules", () => {
	it("lets the app's own token ask for its line, and nothing more of the web routes", () => {
		expect(
			clientScopeAllows(["tasks"], "POST", "/v1/relay/device-ticket"),
		).toBe(true);
		expect(
			clientScopeAllows(["artifacts"], "POST", "/v1/relay/device-ticket"),
		).toBe(false);
		expect(clientScopeAllows(["tasks"], "POST", "/v1/web/ticket")).toBe(false);
		expect(clientScopeAllows(["tasks"], "GET", "/v1/web/computers")).toBe(
			false,
		);
	});

	it("keeps tickets out of logs", () => {
		expect(redactUrl("/v1/web/socket?ticket=abc.def")).toBe(
			"/v1/web/socket?ticket=[redacted]",
		);
	});

	it("knows its own address from the pod's IP", () => {
		expect(relayReplicaUrl({ POD_IP: "10.1.2.3" })).toBe(
			"http://10.1.2.3:4310",
		);
		expect(relayReplicaUrl({ POD_IP: "fd00::1", PORT: "8080" })).toBe(
			"http://[fd00::1]:8080",
		);
		expect(
			relayReplicaUrl({ HITCHQUILL_RELAY_PEER_URL: "http://cp-0:4310" }),
		).toBe("http://cp-0:4310");
		expect(relayReplicaUrl({})).toBeUndefined();
	});

	it("accepts a browser only from this server's own pages", () => {
		const request = (headers: Record<string, string>) =>
			({ headers }) as unknown as import("node:http").IncomingMessage;
		expect(
			sameOrigin(
				request({ origin: "https://hq.example.test", host: "hq.example.test" }),
			),
		).toBe(true);
		expect(
			sameOrigin(
				request({
					origin: "https://hq.example.test",
					host: "10.0.0.5:4310",
					"x-forwarded-host": "hq.example.test",
				}),
			),
		).toBe(true);
		expect(
			sameOrigin(
				request({
					origin: "https://evil.example.test",
					host: "hq.example.test",
				}),
			),
		).toBe(false);
		expect(sameOrigin(request({ host: "hq.example.test" }))).toBe(false);
		expect(
			sameOrigin(request({ origin: "null", host: "hq.example.test" })),
		).toBe(false);
	});
});
