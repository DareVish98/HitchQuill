/**
 * The app's other places (docs/design/cloud-workspace.md, "One HitchQuill in
 * the app and the browser"): the person's cloud workspace and their other
 * computers, opened from this app as a browser tab would open them, through
 * the team server's relay, with this app's own sign-in. The page talks to
 * them through `window.hq.peers` (preload.ts) and shows their chats beside
 * this computer's.
 *
 * Frames are the browser tab's (page/src/web/transport.js,
 * control-plane/src/web-relay.ts): `{ type: "request", id, request }` out;
 * `computer`, `event`, `response` and `renew` in.
 */
import { randomUUID } from "node:crypto";
import type { SocketLike } from "./relay-client.js";

export type WorkspaceView = {
	computerId: string;
	state: string;
	online: boolean;
	[key: string]: unknown;
};

export type Peer = {
	/** "cloud" for the workspace, the computer id for a computer. */
	id: string;
	name: string;
	kind: "cloud" | "computer";
	online: boolean;
	workspace?: WorkspaceView;
};

type ServerAccess = { serverUrl: string; token: string } | { problem: string };

export type PeersOptions = {
	server(): Promise<ServerAccess>;
	/** This computer's own relay id: never one of its peers. */
	ownComputerId(): string | undefined;
	/** A UUID this app keeps, as a browser keeps its own. */
	browserId(): Promise<string>;
	/** An event from a peer, for the page. */
	event(peerId: string, message: Record<string, unknown>): void;
	/** The list changed. */
	changed(peers: Peer[]): void;
	fetch?: typeof fetch;
	socket?: (
		url: string,
		protocols: string[],
		headers: Record<string, string>,
	) => SocketLike;
	/** Waits before redialling a line that dropped. */
	waits?: number[];
	requestMs?: number;
};

const OPEN = 1;
const RELAY_PROTOCOL = "hitchquill.relay.v1";
const TICKET_PROTOCOL_PREFIX = "hitchquill.ticket.";
const DISCONNECTED = 4001;
const DEFAULT_WAITS = [1_000, 2_000, 5_000, 10_000, 30_000];
export const CLOUD = "cloud";

type Pending = {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
};

/** One peer's line. */
class PeerLine {
	socket: SocketLike | undefined;
	online = false;
	stopped = false;
	failures = 0;
	private next = 1;
	private readonly pending = new Map<string, Pending>();
	private waiting: Array<() => void> = [];
	private retiring: SocketLike | undefined;

	constructor(
		private readonly peerId: string,
		private readonly computerId: () => string | undefined,
		private readonly options: PeersOptions,
	) {}

	private async ticket(): Promise<
		{ url: string; protocols: string[]; origin: string } | { problem: string }
	> {
		const server = await this.options.server();
		if ("problem" in server) return server;
		const computerId = this.computerId();
		if (!computerId) return { problem: "That place is not set up yet" };
		const response = await (this.options.fetch ?? fetch)(
			`${server.serverUrl.replace(/\/+$/, "")}/v1/web/ticket`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${server.token}`,
					"content-type": "application/json",
					accept: "application/json",
				},
				body: JSON.stringify({
					computerId,
					browserId: await this.options.browserId(),
				}),
				signal: AbortSignal.timeout(15_000),
			},
		);
		if (!response.ok)
			return { problem: `The team server answered ${response.status}` };
		const { path, ticket } = (await response.json()) as {
			path: string;
			ticket: string;
		};
		const base = new URL(server.serverUrl);
		const origin = base.origin;
		base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
		return {
			url: `${base.origin}${path}`,
			protocols: [RELAY_PROTOCOL, `${TICKET_PROTOCOL_PREFIX}${ticket}`],
			origin,
		};
	}

	async open(renewing = false): Promise<void> {
		if (this.stopped) return;
		let target: Awaited<ReturnType<PeerLine["ticket"]>>;
		try {
			target = await this.ticket();
		} catch (error) {
			target = { problem: String(error) };
		}
		if ("problem" in target) {
			if (!renewing) this.later();
			return;
		}
		const dial =
			this.options.socket ??
			((url: string, protocols: string[], headers: Record<string, string>) =>
				// Node's WebSocket (undici) takes headers: the server checks the
				// Origin of a tab's socket.
				new WebSocket(url, {
					protocols,
					headers,
				} as unknown as string[]) as unknown as SocketLike);
		const socket = dial(target.url, target.protocols, {
			origin: target.origin,
		});
		if (renewing) this.retiring = this.socket;
		else this.socket = socket;
		socket.addEventListener("message", (event) => {
			if (typeof event.data !== "string") return;
			let frame: Record<string, unknown>;
			try {
				frame = JSON.parse(event.data);
			} catch {
				return;
			}
			if (renewing && socket !== this.socket) {
				if (frame.type === "computer" && frame.state === "online") {
					const old = this.retiring;
					this.socket = socket;
					this.retiring = undefined;
					setTimeout(() => old?.close(1000), 60_000).unref?.();
				}
				if (frame.type === "response") this.received(frame);
				return;
			}
			this.received(frame);
		});
		socket.addEventListener("close", (event) => {
			if (socket !== this.socket) return;
			this.socket = undefined;
			this.online = false;
			this.failAll(
				event.code === DISCONNECTED
					? "Disconnected on that computer"
					: "That place went offline",
			);
			if (event.code !== DISCONNECTED) this.later();
		});
		socket.addEventListener("error", () => undefined);
	}

	private later(): void {
		if (this.stopped) return;
		const waits = this.options.waits ?? DEFAULT_WAITS;
		const wait = waits[Math.min(this.failures, waits.length - 1)] ?? 30_000;
		this.failures++;
		const timer = setTimeout(() => void this.open(), wait);
		(timer as { unref?: () => void }).unref?.();
	}

	private received(frame: Record<string, unknown>): void {
		if (frame.type === "renew") {
			void this.open(true);
			return;
		}
		if (frame.type === "computer" && frame.state === "online") {
			this.online = true;
			this.failures = 0;
			for (const go of this.waiting.splice(0)) go();
			return;
		}
		if (
			frame.type === "event" &&
			frame.message &&
			typeof frame.message === "object"
		) {
			this.options.event(this.peerId, frame.message as Record<string, unknown>);
			return;
		}
		if (frame.type !== "response") return;
		const entry = this.pending.get(String(frame.id));
		if (!entry) return;
		this.pending.delete(String(frame.id));
		clearTimeout(entry.timer);
		if (frame.ok) entry.resolve(frame.result ?? null);
		else entry.reject(new Error(String(frame.error ?? "The request failed")));
	}

	private failAll(reason: string): void {
		for (const [id, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error(reason));
			this.pending.delete(id);
		}
		for (const go of this.waiting.splice(0)) go();
	}

	request(request: unknown): Promise<unknown> {
		if (!this.socket && !this.stopped) void this.open();
		return new Promise((resolve, reject) => {
			const send = () => {
				if (!this.online || this.socket?.readyState !== OPEN) {
					reject(new Error("That place is offline"));
					return;
				}
				const id = String(this.next++);
				const timer = setTimeout(
					() => {
						this.pending.delete(id);
						reject(new Error("That place did not answer in time"));
					},
					this.options.requestMs ?? 5 * 60_000,
				);
				(timer as { unref?: () => void }).unref?.();
				this.pending.set(id, { resolve, reject, timer });
				this.socket.send(JSON.stringify({ type: "request", id, request }));
			};
			if (this.online && this.socket?.readyState === OPEN) send();
			else if (this.waiting.length < 200) {
				this.waiting.push(send);
				const timer = setTimeout(() => {
					const at = this.waiting.indexOf(send);
					if (at >= 0) {
						this.waiting.splice(at, 1);
						reject(new Error("That place is offline"));
					}
				}, 60_000);
				(timer as { unref?: () => void }).unref?.();
			} else reject(new Error("That place is offline"));
		});
	}

	stop(): void {
		this.stopped = true;
		this.socket?.close(1000);
		this.socket = undefined;
		this.retiring?.close(1000);
		this.failAll("Closed");
	}
}

export class PeersBridge {
	private peers: Peer[] = [];
	private readonly lines = new Map<string, PeerLine>();
	private listing: Promise<Peer[]> | undefined;

	constructor(private readonly options: PeersOptions) {}

	private async access(): Promise<{ serverUrl: string; token: string }> {
		const server = await this.options.server();
		if ("problem" in server) throw new Error(server.problem);
		return server;
	}

	private async api(path: string, init: RequestInit = {}): Promise<unknown> {
		const { serverUrl, token } = await this.access();
		const response = await (this.options.fetch ?? fetch)(
			`${serverUrl.replace(/\/+$/, "")}${path}`,
			{
				...init,
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/json",
					...(init.body ? { "content-type": "application/json" } : {}),
				},
				signal: AbortSignal.timeout(30_000),
			},
		);
		const body = (await response.json().catch(() => ({}))) as Record<
			string,
			unknown
		>;
		if (!response.ok)
			throw new Error(
				typeof body.error === "string"
					? body.error
					: `The team server answered ${response.status}`,
			);
		return body;
	}

	/** The workspace and the person's other computers, fresh from the server. */
	list(): Promise<Peer[]> {
		this.listing ??= this.read().finally(() => {
			this.listing = undefined;
		});
		return this.listing;
	}

	private async read(): Promise<Peer[]> {
		const body = (await this.api("/v1/web/computers")) as {
			computers?: Array<Record<string, unknown>>;
		};
		const own = this.options.ownComputerId();
		const peers: Peer[] = [];
		for (const item of body.computers ?? []) {
			const computerId =
				typeof item.computerId === "string" ? item.computerId : "";
			if (!computerId || computerId === own) continue;
			const cloud = item.kind === "cloud";
			peers.push({
				id: cloud ? CLOUD : computerId,
				name:
					typeof item.name === "string" && item.name
						? item.name
						: cloud
							? "Cloud"
							: "Computer",
				kind: cloud ? "cloud" : "computer",
				online: item.online === true,
				...(item.workspace && typeof item.workspace === "object"
					? { workspace: item.workspace as WorkspaceView }
					: {}),
			});
		}
		const before = JSON.stringify(this.peers);
		this.peers = peers;
		if (JSON.stringify(peers) !== before) this.options.changed(peers);
		// Lines to places that are gone are closed.
		for (const [id, line] of this.lines)
			if (!peers.some((peer) => peer.id === id)) {
				line.stop();
				this.lines.delete(id);
			}
		return peers;
	}

	private computerIdOf(peerId: string): string | undefined {
		const peer = this.peers.find((item) => item.id === peerId);
		if (!peer) return undefined;
		return peer.kind === "cloud" ? peer.workspace?.computerId : peer.id;
	}

	/** One request to a peer, as a tab would make it. */
	async request(peerId: string, message: unknown): Promise<unknown> {
		if (!this.peers.some((peer) => peer.id === peerId)) await this.list();
		if (!this.peers.some((peer) => peer.id === peerId))
			throw new Error("That place is not one of yours");
		let line = this.lines.get(peerId);
		if (!line) {
			line = new PeerLine(
				peerId,
				() => this.computerIdOf(peerId),
				this.options,
			);
			this.lines.set(peerId, line);
		}
		return line.request(message);
	}

	/** Starts the cloud workspace (the only peer this app can start). */
	async start(peerId: string): Promise<unknown> {
		if (peerId !== CLOUD)
			throw new Error("Only the cloud workspace can be started from here");
		const body = await this.api("/v1/web/workspace/start", {
			method: "POST",
			body: "{}",
		});
		void this.list().catch(() => undefined);
		return body;
	}

	stop(): void {
		for (const line of this.lines.values()) line.stop();
		this.lines.clear();
	}
}

/** A UUID kept in the app's settings, as a browser keeps its own id. */
export async function peersBrowserId(settings: {
	get<T>(key: string): T | undefined;
	set(key: string, value: unknown): Promise<void>;
}): Promise<string> {
	const key = "peersBrowserId";
	const existing = settings.get<string>(key);
	if (
		existing &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
			existing,
		)
	)
		return existing;
	const fresh = randomUUID();
	await settings.set(key, fresh);
	return fresh;
}
