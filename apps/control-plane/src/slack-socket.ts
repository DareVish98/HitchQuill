/**
 * Slack's Socket Mode: the server opens a WebSocket to Slack and events come
 * down it, so no public address or request URL is needed. The app-level token
 * (xapp-, scope connections:write) asks apps.connections.open for a one-time
 * address; each envelope is acknowledged at once and then worked by the same
 * code the HTTP routes use. Slack closes a connection now and then (it sends
 * "disconnect" first); the socket is opened again, after a growing pause
 * when opening fails.
 */
import WebSocket from "ws";

/** The parts of a WebSocket this needs (ws's, or a fake in tests). */
export type SocketLike = {
	on(event: "open", listener: () => void): unknown;
	on(event: "message", listener: (data: unknown) => void): unknown;
	on(event: "close", listener: () => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	send(data: string): void;
	close(): void;
};

export type SlackSocketOptions = {
	appToken: string;
	onEvent(body: Record<string, unknown>): void;
	onAction(payload: Record<string, unknown>): void;
	onCommand?(payload: Record<string, unknown>): void;
	log: {
		error(object: Record<string, unknown>, message: string): void;
		info?(object: Record<string, unknown>, message: string): void;
	};
	fetch?: typeof fetch;
	connect?: (url: string) => SocketLike;
	/** Pause before trying again after the nth failure in a row. */
	retryDelayMs?: (failures: number) => number;
};

/** At once after a connection that worked; then 1 s, 2 s, … up to a minute. */
const defaultDelay = (failures: number) =>
	failures === 0 ? 0 : Math.min(60_000, 1000 * 2 ** Math.min(failures - 1, 6));

/** A Socket Mode connection, kept open until stop(). */
export class SlackSocket {
	private socket: SocketLike | undefined;
	private stopped = false;
	private failures = 0;
	private timer: NodeJS.Timeout | undefined;
	private readonly fetchImpl: typeof fetch;
	private readonly connect: (url: string) => SocketLike;
	private readonly delay: (failures: number) => number;

	constructor(private readonly options: SlackSocketOptions) {
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.connect =
			options.connect ?? ((url) => new WebSocket(url) as unknown as SocketLike);
		this.delay = options.retryDelayMs ?? defaultDelay;
	}

	start(): void {
		this.stopped = false;
		void this.open();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		const socket = this.socket;
		this.socket = undefined;
		try {
			socket?.close();
		} catch {}
	}

	private later() {
		if (this.stopped || this.timer) return;
		const wait = this.delay(this.failures++);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.open();
		}, wait);
		this.timer.unref?.();
	}

	private async address(): Promise<string> {
		const response = await this.fetchImpl(
			"https://slack.com/api/apps.connections.open",
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${this.options.appToken}`,
					"content-type": "application/x-www-form-urlencoded",
				},
				signal: AbortSignal.timeout(10_000),
			},
		);
		if (!response.ok)
			throw new Error(`apps.connections.open returned ${response.status}`);
		const body = (await response.json()) as Record<string, unknown>;
		if (body.ok !== true || typeof body.url !== "string")
			throw new Error(
				`apps.connections.open: ${String(body.error ?? "no address")}`,
			);
		return body.url;
	}

	private async open(): Promise<void> {
		if (this.stopped) return;
		let url: string;
		try {
			url = await this.address();
		} catch (error) {
			this.options.log.error(
				{ error: error instanceof Error ? error.message : String(error) },
				"slack socket could not be opened",
			);
			return this.later();
		}
		if (this.stopped) return;
		let socket: SocketLike;
		try {
			socket = this.connect(url);
		} catch (error) {
			this.options.log.error(
				{ error: error instanceof Error ? error.message : String(error) },
				"slack socket could not be opened",
			);
			return this.later();
		}
		this.socket = socket;
		let closed = false;
		const gone = () => {
			if (closed) return;
			closed = true;
			if (this.socket === socket) this.socket = undefined;
			try {
				socket.close();
			} catch {}
			this.later();
		};
		socket.on("message", (data) => this.receive(socket, data, gone));
		socket.on("close", gone);
		socket.on("error", (error) => {
			this.options.log.error({ error: error.message }, "slack socket error");
			gone();
		});
	}

	private receive(socket: SocketLike, data: unknown, gone: () => void) {
		let envelope: Record<string, unknown>;
		try {
			envelope = JSON.parse(String(data)) as Record<string, unknown>;
		} catch {
			return;
		}
		const type = envelope.type;
		if (type === "hello") {
			this.failures = 0;
			this.options.log.info?.({}, "slack socket connected");
			return;
		}
		if (type === "disconnect") return gone();
		// Slack sends again what is not acknowledged within three seconds.
		if (typeof envelope.envelope_id === "string") {
			try {
				socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
			} catch {}
		}
		const payload =
			envelope.payload && typeof envelope.payload === "object"
				? (envelope.payload as Record<string, unknown>)
				: undefined;
		if (!payload) return;
		try {
			if (type === "events_api") this.options.onEvent(payload);
			else if (type === "interactive") this.options.onAction(payload);
			else if (type === "slash_commands") this.options.onCommand?.(payload);
		} catch (error) {
			this.options.log.error(
				{ error: error instanceof Error ? error.message : String(error) },
				"slack envelope failed",
			);
		}
	}
}
