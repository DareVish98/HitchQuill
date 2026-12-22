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
	name: string;
	answer(request: unknown): Promise<RelayAnswer>;
	changed(state: RelayState): void;
	fetch?: typeof fetch;
	socket?: (url: string) => SocketLike;
	log?: (message: string) => void;
	/** Waits before redialling, growing to the last. */
	waits?: number[];
};

const OPEN = 1;
const DEFAULT_WAITS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];
/** Close codes the server uses (web-relay.ts CLOSE). */
const REPLACED = 4000;
/** Below the server's 16 MiB frame limit (web-relay.ts MAX_FRAME_BYTES),
 * counting a character as up to one byte and leaving room. */
const MAX_ANSWER_CHARS = 15 * 1024 * 1024;

export class RelayClient {
	private socket: SocketLike | undefined;
	private running = false;
	private failures = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly sessions = new Set<string>();
	private state: RelayState = { connected: false, browsers: 0 };

	constructor(private readonly options: RelayClientOptions) {}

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
		this.sessions.clear();
		this.set({ connected: false, browsers: 0 });
	}

	/** Every browser tab off this computer now (they may connect again). */
	disconnectAll(): void {
		for (const session of this.sessions)
			this.sendFrame({ type: "disconnect", session });
		this.sessions.clear();
		this.set({ ...this.state, browsers: 0 });
	}

	/** An event for the tabs (`{ topic, ...payload }`), as the window gets. */
	event(message: Record<string, unknown>): void {
		if (this.sessions.size) this.sendFrame({ type: "event", message });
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

	private later(problem?: string): void {
		this.socket = undefined;
		this.sessions.clear();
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

	private async dial(): Promise<void> {
		this.timer = undefined;
		if (!this.running) return;
		let url: string;
		try {
			const server = await this.options.server();
			if ("problem" in server) return this.later(server.problem);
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
						computerId: this.options.computerId,
						name: this.options.name,
					}),
					redirect: "manual",
					signal: AbortSignal.timeout(15_000),
				},
			);
			if (!response.ok)
				return this.later(
					response.status === 503
						? "The team server has HitchQuill in the browser turned off"
						: response.status === 401 || response.status === 403
							? "Sign in to HitchQuill again to use this computer from the browser"
							: `The team server answered ${response.status}`,
				);
			const { path, ticket } = (await response.json()) as {
				path: string;
				ticket: string;
			};
			const base = new URL(server.serverUrl);
			base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
			url = `${base.origin}${path}?ticket=${encodeURIComponent(ticket)}`;
		} catch (error) {
			return this.later(
				`Can't reach the team server: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!this.running) return;
		const socket = (
			this.options.socket ??
			((target: string) => new WebSocket(target) as unknown as SocketLike)
		)(url);
		this.socket = socket;
		socket.addEventListener("open", () => {
			if (this.socket !== socket) return;
			this.failures = 0;
			this.set({ connected: true, browsers: this.sessions.size });
			this.options.log?.("connected to the team server");
		});
		socket.addEventListener("message", (event) => {
			if (this.socket !== socket || typeof event.data !== "string") return;
			let frame: Frame;
			try {
				frame = JSON.parse(event.data);
			} catch {
				return;
			}
			void this.received(frame);
		});
		socket.addEventListener("close", (event) => {
			if (this.socket !== socket) return;
			this.options.log?.(`line closed (${event.code})`);
			// Replaced by a newer line of this same computer: that one serves.
			if (event.code === REPLACED) {
				this.socket = undefined;
				return;
			}
			this.later(event.code === 1000 ? undefined : "Reconnecting…");
		});
		socket.addEventListener("error", () => undefined);
	}

	private async received(frame: Frame): Promise<void> {
		const session = typeof frame.session === "string" ? frame.session : "";
		if (frame.type === "browser" && session) {
			if (frame.state === "open") this.sessions.add(session);
			else this.sessions.delete(session);
			this.set({ ...this.state, browsers: this.sessions.size });
			return;
		}
		if (frame.type !== "request" || !session) return;
		// A tab the person disconnected here gets nothing more.
		if (!this.sessions.has(session)) return;
		const answer = await this.options.answer(frame.request).catch(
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
		if (this.socket?.readyState === OPEN) this.socket.send(body);
	}
}
