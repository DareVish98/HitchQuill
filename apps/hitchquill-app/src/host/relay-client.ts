/**
 * The computer's line to the team server, so its owner can use HitchQuill on
 * it from a browser tab (docs/web-app.md). Off until the person turns on
 * "Use this computer from the browser"; then the app asks the server for a
 * ticket with its own sign-in, dials in, keeps the line open (reconnecting
 * with a growing wait), and answers each request from a tab with the same
 * handlers its own window uses (`dispatchRemote`).
 *
 * The server only passes frames along; see apps/control-plane/src/web-relay.ts
 * for the frames.
 */

type Frame = Record<string, unknown>;

/** A browser tab connected to this computer, as the server describes it. */
export type BrowserSession = {
	session: string;
	browser: { id: string; agent: string; address: string };
};

export type RelayAnswer =
	{ ok: true; result: unknown; open?: string[] } | { ok: false; error: string };

export type RelayState = {
	/** The line is open. */
	connected: boolean;
	/** Browser tabs connected to this computer now. */
	browsers: number;
	/** Why the line is down, when it is and should not be. */
	problem?: string;
};

/** The parts of a WebSocket this uses: the platform's own (Node 22 and
 * Electron have one), or a test's. */
export type SocketLike = {
	readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: string, listener: (event: any) => void): void;
};

export type RelayClientOptions = {
	/** The team server and the person's HitchQuill sign-in, or why not. */
	server(): Promise<{ serverUrl: string; token: string } | { problem: string }>;
	computerId: string;
	/** Made on this computer; the server keeps only its hash and refuses a
	 * line for this computer id without it. */
	secret: string;
	/** The server says another device holds this computer id: a new id and
	 * secret to use from now on. */
	idTaken?(): Promise<{ computerId: string; secret: string }>;
	name: string;
	answer(request: unknown, from: BrowserSession): Promise<RelayAnswer>;
	changed(state: RelayState): void;
	/** A tab connected or left. */
	opened?(from: BrowserSession): void;
	closed?(session: string): void;
	fetch?: typeof fetch;
	socket?: (url: string, protocols: string[]) => SocketLike;
	log?: (message: string) => void;
	/** Waits before redialling, growing to the last. */
	waits?: number[];
};

const OPEN = 1;
const DEFAULT_WAITS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];
/** Close codes the server uses (web-relay.ts CLOSE). */
const REPLACED = 4000;
const RENEW = 4010;
/** The subprotocols the ticket travels in (web-relay.ts relayProtocols). */
const RELAY_PROTOCOL = "hitchquill.relay.v1";
const TICKET_PROTOCOL_PREFIX = "hitchquill.ticket.";
/** Below the server's 16 MiB frame limit (web-relay.ts MAX_FRAME_BYTES),
 * counting a character as up to one byte and leaving room. */
const MAX_ANSWER_CHARS = 15 * 1024 * 1024;

export class RelayClient {
	private socket: SocketLike | undefined;
	private running = false;
	private failures = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly sessions = new Map<string, BrowserSession>();
	/** The line being replaced by a fresh one (renewing). */
	private retiring: SocketLike | undefined;
	private state: RelayState = { connected: false, browsers: 0 };
	private computerId: string;
	private secret: string;

	constructor(private readonly options: RelayClientOptions) {
		this.computerId = options.computerId;
		this.secret = options.secret;
	}

	current(): RelayState {
		return { ...this.state };
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		this.failures = 0;
		void this.dial();
	}

	stop(): void {
		this.running = false;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		const socket = this.socket;
		this.socket = undefined;
		socket?.close(1000, "turned off on the computer");
		this.retiring?.close(1000, "turned off on the computer");
		this.retiring = undefined;
		for (const session of this.sessions.keys()) this.options.closed?.(session);
		this.sessions.clear();
		this.set({ connected: false, browsers: 0 });
	}

	/** One tab off this computer. */
	disconnect(session: string): void {
		this.sendFrame({ type: "disconnect", session });
		if (this.sessions.delete(session)) this.options.closed?.(session);
		this.set({ ...this.state, browsers: this.sessions.size });
	}

	/** Tells the server's audit log what a tab did (web-relay.ts AUDIT_ACTIONS). */
	audit(session: string, action: string): void {
		this.sendFrame({ type: "audit", session, action });
	}

	/** The tabs connected now. */
	connected(): BrowserSession[] {
		return [...this.sessions.values()];
	}

	/** Every browser tab off this computer now (they may connect again). */
	disconnectAll(): void {
		for (const session of this.sessions.keys()) {
			this.sendFrame({ type: "disconnect", session });
			this.options.closed?.(session);
		}
		this.sessions.clear();
		this.set({ ...this.state, browsers: 0 });
	}

	/** An event (`{ topic, ...payload }`, as the window gets) for the tabs
	 * named; the server sends it to no other. */
	event(message: Record<string, unknown>, sessions: string[]): void {
		const to = sessions.filter((session) => this.sessions.has(session));
		if (to.length) this.sendFrame({ type: "event", sessions: to, message });
	}

	private set(state: RelayState): void {
		const changed =
			state.connected !== this.state.connected ||
			state.browsers !== this.state.browsers ||
			state.problem !== this.state.problem;
		this.state = state;
		if (changed) this.options.changed(this.current());
	}

	private sendFrame(frame: Frame): void {
		if (this.socket?.readyState === OPEN)
			this.socket.send(JSON.stringify(frame));
	}

	private forgetTabs(): void {
		for (const session of this.sessions.keys()) this.options.closed?.(session);
		this.sessions.clear();
		this.set({ ...this.state, browsers: 0 });
	}

	private later(problem?: string): void {
		this.socket = undefined;
		this.forgetTabs();
		this.set({
			connected: false,
			browsers: 0,
			...(problem ? { problem } : {}),
		});
		if (!this.running) return;
		const waits = this.options.waits ?? DEFAULT_WAITS;
		const wait = waits[Math.min(this.failures, waits.length - 1)] ?? 60_000;
		this.failures++;
		this.timer = setTimeout(() => void this.dial(), wait);
		(this.timer as { unref?: () => void }).unref?.();
	}

	private async dial(renewing = false): Promise<void> {
		this.timer = undefined;
		if (!this.running) return;
		let url: string;
		let ticket: string;
		// A renewal that fails leaves the old line until the server ends it.
		const fail = (problem: string) =>
			renewing ? undefined : this.later(problem);
		try {
			const server = await this.options.server();
			if ("problem" in server) return fail(server.problem);
			const response = await (this.options.fetch ?? fetch)(
				`${server.serverUrl.replace(/\/+$/, "")}/v1/relay/device-ticket`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${server.token}`,
						"content-type": "application/json",
						accept: "application/json",
					},
					body: JSON.stringify({
						computerId: this.computerId,
						name: this.options.name,
						secret: this.secret,
					}),
					redirect: "manual",
					signal: AbortSignal.timeout(15_000),
				},
			);
			if (response.status === 409 && this.options.idTaken) {
				// Someone else claimed this computer's id: carry on under a new
				// one rather than fight over it.
				const fresh = await this.options.idTaken();
				this.computerId = fresh.computerId;
				this.secret = fresh.secret;
				this.options.log?.("this computer's id was taken; using a new one");
				this.failures = 0;
				return fail("Reconnecting…");
			}
			if (!response.ok)
				return fail(
					response.status === 503
						? "The team server has HitchQuill in the browser turned off"
						: response.status === 401 || response.status === 403
							? "Sign in to HitchQuill again to use this computer from the browser"
							: `The team server answered ${response.status}`,
				);
			const issued = (await response.json()) as {
				path: string;
				ticket: string;
			};
			ticket = issued.ticket;
			const base = new URL(server.serverUrl);
			base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
			// The ticket goes in a subprotocol, never in the URL.
			url = `${base.origin}${issued.path}`;
		} catch (error) {
			return fail(
				`Can't reach the team server: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!this.running) return;
		const socket = (
			this.options.socket ??
			((target: string, protocols: string[]) =>
				new WebSocket(target, protocols) as unknown as SocketLike)
		)(url, [RELAY_PROTOCOL, `${TICKET_PROTOCOL_PREFIX}${ticket}`]);
		// Renewing: the old line stays until the server replaces it with
		// this one and moves the tabs over.
		if (renewing) this.retiring = this.socket;
		this.socket = socket;
		let opened = false;
		socket.addEventListener("open", () => {
			if (this.socket !== socket) return;
			opened = true;
			this.retiring = undefined;
			this.failures = 0;
			this.set({ connected: true, browsers: this.sessions.size });
			this.options.log?.("connected to the team server");
		});
		socket.addEventListener("message", (event) => {
			// A renewing line's old socket still carries what the server sent
			// before it switched.
			const ours = this.socket === socket || this.retiring === socket;
			if (!ours || typeof event.data !== "string") return;
			let frame: Frame;
			try {
				frame = JSON.parse(event.data);
			} catch {
				return;
			}
			void this.received(frame, socket);
		});
		socket.addEventListener("close", (event) => {
			if (this.retiring === socket) {
				// The old line of a renewal. Replaced (4000) is the server moving
				// the tabs to the fresh line; anything else took them with it.
				this.retiring = undefined;
				if (event.code !== REPLACED) this.forgetTabs();
				return;
			}
			if (this.socket !== socket) return;
			if (!opened && this.retiring?.readyState === OPEN) {
				// The fresh line of a renewal failed: the old one still carries
				// the tabs, until the server ends it and this dials again.
				this.options.log?.(`renewal failed (${event.code})`);
				this.socket = this.retiring;
				this.retiring = undefined;
				return;
			}
			this.options.log?.(`line closed (${event.code})`);
			// Replaced by another line of this same computer (another copy of
			// the app): that one serves, and this one stops trying.
			if (event.code === REPLACED) {
				this.running = false;
				this.later(
					"Another copy of HitchQuill on this computer is connected instead",
				);
				return;
			}
			// Time for a fresh ticket: dial again straight away.
			if (event.code === RENEW) this.failures = 0;
			this.later(
				event.code === 1000 || event.code === RENEW
					? undefined
					: "Reconnecting…",
			);
		});
		socket.addEventListener("error", () => undefined);
	}

	private async received(frame: Frame, via: SocketLike): Promise<void> {
		if (frame.type === "renew") {
			// The server wants a fresh ticket for this line.
			if (via === this.socket) void this.dial(true);
			return;
		}
		const session = typeof frame.session === "string" ? frame.session : "";
		if (frame.type === "browser" && session) {
			if (frame.state === "open") {
				const browser =
					frame.browser && typeof frame.browser === "object"
						? (frame.browser as Record<string, unknown>)
						: {};
				const text = (value: unknown) =>
					typeof value === "string" ? value : "";
				const from: BrowserSession = {
					session,
					browser: {
						id: text(browser.id),
						agent: text(browser.agent),
						address: text(browser.address),
					},
				};
				const known = this.sessions.has(session);
				this.sessions.set(session, from);
				if (!known) this.options.opened?.(from);
			} else if (this.sessions.delete(session)) this.options.closed?.(session);
			this.set({ ...this.state, browsers: this.sessions.size });
			return;
		}
		if (frame.type !== "request" || !session) return;
		// A tab the person disconnected here gets nothing more, but the server
		// hears the request is over (it holds a slot for each).
		const from = this.sessions.get(session);
		if (!from) {
			const out = via.readyState === OPEN ? via : this.socket;
			if (out?.readyState === OPEN)
				out.send(
					JSON.stringify({
						type: "response",
						session,
						id: frame.id,
						ok: false,
						error: "This browser is no longer connected to the computer",
					}),
				);
			return;
		}
		const answer = await this.options.answer(frame.request, from).catch(
			(error): RelayAnswer => ({
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		let body: string;
		try {
			body = JSON.stringify({
				type: "response",
				session,
				id: frame.id,
				...answer,
			});
		} catch {
			body = JSON.stringify({
				type: "response",
				session,
				id: frame.id,
				ok: false,
				error: "The answer could not be sent to the browser",
			});
		}
		// The server closes a line that sends more than it takes in one frame.
		if (body.length > MAX_ANSWER_CHARS)
			body = JSON.stringify({
				type: "response",
				session,
				id: frame.id,
				ok: false,
				error: "That answer is too large to send to the browser",
			});
		// On the line the request came in on, or the one that replaced it.
		const out = via.readyState === OPEN ? via : this.socket;
		if (out?.readyState === OPEN) out.send(body);
	}
}
