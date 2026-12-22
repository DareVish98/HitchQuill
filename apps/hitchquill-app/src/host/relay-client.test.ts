import { describe, expect, it } from "vitest";
import {
	type RelayAnswer,
	RelayClient,
	type RelayState,
	type SocketLike,
} from "./relay-client.js";
import { computerName } from "./remote-service.js";

/** A socket the test drives: what the client sent, and the server's side. */
class FakeSocket implements SocketLike {
	readyState = 0;
	sent: any[] = [];
	closed: { code?: number; reason?: string } | undefined;
	private readonly listeners = new Map<string, Array<(event: any) => void>>();
	constructor(
		readonly url: string,
		readonly protocols: string[] = [],
	) {}
	addEventListener(type: string, listener: (event: any) => void) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	emit(type: string, event: any = {}) {
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	close(code?: number, reason?: string) {
		this.closed = { code, reason };
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.emit("open");
	}
	frame(value: unknown) {
		this.emit("message", { data: JSON.stringify(value) });
	}
	drop(code: number) {
		this.readyState = 3;
		this.emit("close", { code });
	}
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const until = async (check: () => boolean) => {
	for (let i = 0; i < 200 && !check(); i++) await settle();
	expect(check()).toBe(true);
};

function harness(
	options: {
		server?: () => Promise<
			{ serverUrl: string; token: string } | { problem: string }
		>;
		status?: number | (() => number);
		answer?: (request: any, from: any) => Promise<RelayAnswer>;
	} = {},
) {
	const sockets: FakeSocket[] = [];
	const tickets: Array<{ url: string; init: RequestInit }> = [];
	const states: RelayState[] = [];
	const client = new RelayClient({
		server:
			options.server ??
			(async () => ({
				serverUrl: "https://hq.example.test/",
				token: "client-token",
			})),
		computerId: "0b9f6c2e-5d1a-4c3b-9e8f-7a6b5c4d3e2f",
		secret: "first-secret",
		idTaken: async () => ({
			computerId: "11111111-2222-4333-8444-555555555555",
			secret: "second-secret",
		}),
		name: "Studio Mac",
		answer:
			options.answer ??
			(async (request) => ({ ok: true, result: { echo: request } })),
		changed: (state) => states.push(state),
		fetch: (async (url: string, init: RequestInit) => {
			tickets.push({ url, init });
			const status =
				typeof options.status === "function"
					? options.status()
					: (options.status ?? 200);
			return new Response(
				JSON.stringify({ path: "/v1/relay/device", ticket: "t/1+2" }),
				{ status, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch,
		socket: (url, protocols) => {
			const socket = new FakeSocket(url, protocols);
			sockets.push(socket);
			return socket;
		},
		waits: [1, 1, 1],
	});
	return { client, sockets, tickets, states };
}

describe("the computer's line to the team server", () => {
	it("asks for a ticket with the person's sign-in, then dials the server", async () => {
		const { client, sockets, tickets, states } = harness();
		client.start();
		await until(() => sockets.length === 1);
		const ticket = tickets[0];
		if (!ticket) throw new Error("no ticket asked for");
		expect(ticket.url).toBe("https://hq.example.test/v1/relay/device-ticket");
		expect((ticket.init.headers as Record<string, string>).authorization).toBe(
			"Bearer client-token",
		);
		expect(JSON.parse(String(ticket.init.body))).toEqual({
			computerId: "0b9f6c2e-5d1a-4c3b-9e8f-7a6b5c4d3e2f",
			name: "Studio Mac",
			secret: "first-secret",
		});
		// The ticket travels as a subprotocol, never in the URL.
		expect(sockets[0]?.url).toBe("wss://hq.example.test/v1/relay/device");
		expect(sockets[0]?.protocols).toEqual([
			"hitchquill.relay.v1",
			"hitchquill.ticket.t/1+2",
		]);
		sockets[0]?.open();
		expect(states.at(-1)).toEqual({ connected: true, browsers: 0 });
		client.stop();
		expect(sockets[0]?.closed?.code).toBe(1000);
		expect(states.at(-1)).toEqual({ connected: false, browsers: 0 });
	});

	it("answers a connected tab's requests, and only a connected tab's", async () => {
		const { client, sockets, states } = harness();
		client.start();
		await until(() => sockets.length === 1);
		const socket = sockets[0] as FakeSocket;
		socket.open();
		socket.frame({
			type: "request",
			session: "s1",
			id: 1,
			request: { kind: "x" },
		});
		// Not answered, but the server hears it is over (it holds a slot).
		await until(() => socket.sent.length === 1);
		expect(socket.sent[0]).toMatchObject({
			type: "response",
			session: "s1",
			id: 1,
			ok: false,
		});
		socket.sent = [];
		socket.frame({ type: "browser", session: "s1", state: "open" });
		expect(states.at(-1)).toEqual({ connected: true, browsers: 1 });
		socket.frame({
			type: "request",
			session: "s1",
			id: 2,
			request: { kind: "chat.list" },
		});
		await until(() => socket.sent.length === 1);
		expect(socket.sent[0]).toEqual({
			type: "response",
			session: "s1",
			id: 2,
			ok: true,
			result: { echo: { kind: "chat.list" } },
		});
		// Events go to the tabs named, and only those still connected.
		client.event({ topic: "run", id: "r1" }, ["s1", "gone"]);
		expect(socket.sent[1]).toEqual({
			type: "event",
			sessions: ["s1"],
			message: { topic: "run", id: "r1" },
		});
		client.event({ topic: "run" }, []);
		expect(socket.sent).toHaveLength(2);
		socket.frame({ type: "browser", session: "s1", state: "closed" });
		expect(states.at(-1)?.browsers).toBe(0);
		client.event({ topic: "run" }, ["s1"]);
		expect(socket.sent).toHaveLength(2);
		client.stop();
	});

	it("sends every tab away when its owner disconnects them", async () => {
		const { client, sockets, states } = harness();
		client.start();
		await until(() => sockets.length === 1);
		const socket = sockets[0] as FakeSocket;
		socket.open();
		socket.frame({ type: "browser", session: "a", state: "open" });
		socket.frame({ type: "browser", session: "b", state: "open" });
		client.disconnectAll();
		expect(socket.sent).toEqual([
			{ type: "disconnect", session: "a" },
			{ type: "disconnect", session: "b" },
		]);
		expect(states.at(-1)?.browsers).toBe(0);
		// Their requests in flight get only a refusal (which frees the
		// server's slot).
		socket.frame({ type: "request", session: "a", id: 1, request: {} });
		await until(() => socket.sent.length === 3);
		expect(socket.sent[2]).toMatchObject({ ok: false, session: "a", id: 1 });
		client.stop();
	});

	it("redials when the line drops, but not when a newer line replaced it, and then says so", async () => {
		const { client, sockets, states } = harness();
		client.start();
		await until(() => sockets.length === 1);
		sockets[0]?.open();
		sockets[0]?.drop(1006);
		await until(() => sockets.length === 2);
		sockets[1]?.open();
		sockets[1]?.drop(4000);
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(sockets).toHaveLength(2);
		// Not "connected" while another copy holds the line.
		expect(states.at(-1)).toEqual({
			connected: false,
			browsers: 0,
			problem:
				"Another copy of HitchQuill on this computer is connected instead",
		});
		client.stop();
	});

	it("renews its line with a fresh ticket when the server asks, keeping its tabs", async () => {
		const { client, sockets, tickets } = harness();
		client.start();
		await until(() => sockets.length === 1);
		const old = sockets[0] as FakeSocket;
		old.open();
		old.frame({ type: "browser", session: "s1", state: "open" });
		old.frame({ type: "renew" });
		await until(() => sockets.length === 2);
		expect(tickets).toHaveLength(2);
		const fresh = sockets[1] as FakeSocket;
		// A request that came in on the old line is still answered.
		old.frame({
			type: "request",
			session: "s1",
			id: 1,
			request: { kind: "x" },
		});
		await until(() => old.sent.length === 1);
		fresh.open();
		// The server replaces the old line; the client stays up on the new one.
		old.drop(4000);
		fresh.frame({ type: "browser", session: "s1", state: "open" });
		fresh.frame({
			type: "request",
			session: "s1",
			id: 2,
			request: { kind: "y" },
		});
		await until(() => fresh.sent.length === 1);
		expect(client.current()).toEqual({ connected: true, browsers: 1 });
		client.stop();
	});

	it("keeps its tabs on the old line when a renewal's fresh line fails", async () => {
		const closed: string[] = [];
		const { client, sockets } = harness();
		(client as any).options.closed = (session: string) => closed.push(session);
		client.start();
		await until(() => sockets.length === 1);
		const old = sockets[0] as FakeSocket;
		old.open();
		old.frame({ type: "browser", session: "s1", state: "open" });
		old.frame({ type: "renew" });
		await until(() => sockets.length === 2);
		// The fresh line never opens.
		(sockets[1] as FakeSocket).drop(1006);
		expect(closed).toEqual([]);
		expect(client.current()).toEqual({ connected: true, browsers: 1 });
		// The old line still answers.
		old.frame({ type: "request", session: "s1", id: 7, request: {} });
		await until(() => old.sent.length === 1);
		expect(old.sent[0]).toMatchObject({ id: 7, ok: true });
		// When the server ends it, the line dials again as usual.
		old.drop(4010);
		await until(() => sockets.length === 3);
		expect(closed).toEqual(["s1"]);
		client.stop();
	});

	it("drops its tabs when a renewing line's old socket closes for good", async () => {
		const { client, sockets } = harness();
		client.start();
		await until(() => sockets.length === 1);
		const old = sockets[0] as FakeSocket;
		old.open();
		old.frame({ type: "browser", session: "s1", state: "open" });
		old.frame({ type: "renew" });
		await until(() => sockets.length === 2);
		old.drop(1006);
		expect(client.current().browsers).toBe(0);
		client.stop();
	});

	it("takes a new computer id when another device holds this one", async () => {
		let calls = 0;
		const { client, sockets, tickets } = harness({
			status: () => (++calls === 1 ? 409 : 200),
		});
		client.start();
		await until(() => sockets.length === 1);
		expect(JSON.parse(String(tickets[1]?.init.body))).toMatchObject({
			computerId: "11111111-2222-4333-8444-555555555555",
			secret: "second-secret",
		});
		client.stop();
	});

	it("tells its answer which browser asked, and reports for the audit log", async () => {
		const seen: any[] = [];
		const { client, sockets } = harness({
			answer: async (_request, from) => {
				seen.push(from);
				return { ok: true, result: null };
			},
		});
		client.start();
		await until(() => sockets.length === 1);
		const socket = sockets[0] as FakeSocket;
		socket.open();
		socket.frame({
			type: "browser",
			session: "s1",
			state: "open",
			browser: { id: "browser-1", agent: "Test/1", address: "203.0.113.9" },
		});
		socket.frame({ type: "request", session: "s1", id: 1, request: {} });
		await until(() => seen.length === 1);
		expect(seen[0]).toEqual({
			session: "s1",
			browser: { id: "browser-1", agent: "Test/1", address: "203.0.113.9" },
		});
		client.audit("s1", "approved a tool call");
		client.disconnect("s1");
		expect(socket.sent.slice(-2)).toEqual([
			{ type: "audit", session: "s1", action: "approved a tool call" },
			{ type: "disconnect", session: "s1" },
		]);
		expect(client.current().browsers).toBe(0);
		client.stop();
	});

	it("says why it is not connected, and keeps trying", async () => {
		const signedOut = harness({
			server: async () => ({ problem: "Sign in to HitchQuill first" }),
		});
		signedOut.client.start();
		await until(() => signedOut.states.length > 0);
		expect(signedOut.states.at(-1)?.problem).toBe(
			"Sign in to HitchQuill first",
		);
		signedOut.client.stop();

		const off = harness({ status: 503 });
		off.client.start();
		await until(() => off.states.length > 0);
		expect(off.states.at(-1)?.problem).toBe(
			"The team server has HitchQuill in the browser turned off",
		);
		await until(() => off.tickets.length >= 2);
		off.client.stop();

		const expired = harness({ status: 401 });
		expired.client.start();
		await until(() => expired.states.length > 0);
		expect(expired.states.at(-1)?.problem).toMatch(
			/Sign in to HitchQuill again/,
		);
		expired.client.stop();
	});

	it("turns a failure or an answer too large to send into an answer", async () => {
		const { client, sockets } = harness({
			answer: async (request) => {
				if (request.kind === "boom") throw new Error("it broke");
				return { ok: true, result: "x".repeat(16 * 1024 * 1024) };
			},
		});
		client.start();
		await until(() => sockets.length === 1);
		const socket = sockets[0] as FakeSocket;
		socket.open();
		socket.frame({ type: "browser", session: "s", state: "open" });
		socket.frame({
			type: "request",
			session: "s",
			id: 1,
			request: { kind: "boom" },
		});
		socket.frame({
			type: "request",
			session: "s",
			id: 2,
			request: { kind: "big" },
		});
		await until(() => socket.sent.length === 2);
		expect(socket.sent.find((frame) => frame.id === 1)).toMatchObject({
			ok: false,
			error: "it broke",
		});
		expect(socket.sent.find((frame) => frame.id === 2)).toMatchObject({
			ok: false,
			error: "That answer is too large to send to the browser",
		});
		client.stop();
	});

	it("names the computer as its owner knows it", () => {
		expect(computerName("Studio-Mac.local")).toBe("Studio-Mac");
		expect(computerName("dev\u0007box")).toBe("devbox");
		expect(computerName("   ")).toBe("This computer");
		expect(computerName("x".repeat(200))).toHaveLength(80);
	});
});
