import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type pg from "pg";
import WebSocket, { type RawData, WebSocketServer } from "ws";

/**
 * HitchQuill in the browser (docs/web-app.md): a person's own computer,
 * driven from a browser tab through the team server.
 *
 * The HitchQuill app on the computer dials out (DEVICE_PATH) and keeps the
 * line open. A browser tab of the same person opens BROWSER_PATH for that
 * computer. The server passes the tab's requests down the line and the
 * computer's answers and events back; it reads only the envelope, never what
 * is inside. No one but the person who owns a computer can reach it.
 *
 * Both sides first get a ticket from an authenticated route (a WebSocket
 * from a browser cannot carry an Authorization header) and open the socket
 * with `?ticket=`.
 *
 * Browser -> server: {"type":"request","id":1,"request":{"kind":"chat.list"}}
 * Server -> browser: {"type":"response","id":1,"ok":true,"result":...,"open":["https://..."]}
 *                    {"type":"event","message":{"topic":"run",...}}
 *                    {"type":"computer","state":"online","name":"..."}
 * Server -> computer: {"type":"request","session":"s1","id":1,"request":{...}}
 *                     {"type":"browser","session":"s1","state":"open"|"closed"}
 * Computer -> server: {"type":"response","session":"s1","id":1,"ok":true,"result":...}
 *                     {"type":"event","message":{...}}
 *                     {"type":"disconnect","session":"s1"}
 *
 * Several replicas: the one holding a computer's line records itself in the
 * registry. A tab that lands on another replica is joined to it through
 * PEER_PATH, pod to pod; frames pass through unchanged.
 */

export const DEVICE_PATH = "/v1/relay/device";
export const BROWSER_PATH = "/v1/web/socket";
export const PEER_PATH = "/v1/relay/peer";
export const DEVICE_TICKET_PURPOSE = "relay-device";
export const BROWSER_TICKET_PURPOSE = "relay-browser";
export const PEER_TICKET_PURPOSE = "relay-peer";
export const TICKET_SECONDS = 60;
/** A computer that has not been heard from for this long is offline. */
export const ONLINE_MS = 90_000;
export const HEARTBEAT_MS = 30_000;
/** Browser tabs one computer may have at once. */
export const MAX_BROWSERS = 5;
/** Requests one tab may have waiting at once. */
export const MAX_PENDING = 64;
/** Largest frame either way (attachments travel as base64). */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** Close codes the browser's transport tells apart. */
export const CLOSE = {
	offline: 4004,
	replaced: 4000,
	disconnected: 4001,
	tooMany: 4029,
	refused: 4003,
} as const;

export type DeviceTicket = {
	tenantId: string;
	userId: string;
	computerId: string;
	name: string;
	expiresAt: number;
};

export type BrowserTicket = {
	tenantId: string;
	userId: string;
	computerId: string;
	expiresAt: number;
};

export type PeerTicket = BrowserTicket & { session: string };

export type ComputerRow = {
	computerId: string;
	name: string;
	online: boolean;
	connectedAt?: string;
	seenAt?: string;
	replicaUrl?: string;
};

type Key = { tenantId: string; userId: string; computerId: string };

/** Where computers' lines are: which replica holds each, and when it was
 * last heard from. */
export interface ComputerRegistry {
	connected(
		key: Key & { name: string; replicaUrl?: string },
		at: Date,
	): Promise<void>;
	seen(key: Key, at: Date): Promise<void>;
	/** Marks it offline, unless another replica has taken it since. */
	disconnected(key: Key, replicaUrl: string | undefined): Promise<void>;
	list(tenantId: string, userId: string, at: Date): Promise<ComputerRow[]>;
	find(key: Key, at: Date): Promise<ComputerRow | undefined>;
	forget(key: Key): Promise<boolean>;
}

type Row = {
	name: string;
	replicaUrl?: string;
	connectedAt: Date;
	seenAt: Date;
	online: boolean;
};

const keyOf = (key: Key) =>
	`${key.tenantId}\u0000${key.userId}\u0000${key.computerId}`;

function rowOut(computerId: string, row: Row, at: Date): ComputerRow {
	return {
		computerId,
		name: row.name,
		online: row.online && at.getTime() - row.seenAt.getTime() < ONLINE_MS,
		connectedAt: row.connectedAt.toISOString(),
		seenAt: row.seenAt.toISOString(),
		...(row.replicaUrl ? { replicaUrl: row.replicaUrl } : {}),
	};
}

export class InMemoryComputerRegistry implements ComputerRegistry {
	readonly rows = new Map<string, Row & Key>();

	async connected(
		key: Key & { name: string; replicaUrl?: string },
		at: Date,
	): Promise<void> {
		this.rows.set(keyOf(key), {
			...key,
			connectedAt: at,
			seenAt: at,
			online: true,
		});
	}
	async seen(key: Key, at: Date): Promise<void> {
		const row = this.rows.get(keyOf(key));
		if (row) row.seenAt = at;
	}
	async disconnected(key: Key, replicaUrl: string | undefined): Promise<void> {
		const row = this.rows.get(keyOf(key));
		if (row && row.replicaUrl === replicaUrl) row.online = false;
	}
	async list(tenantId: string, userId: string, at: Date) {
		return [...this.rows.values()]
			.filter((row) => row.tenantId === tenantId && row.userId === userId)
			.map((row) => rowOut(row.computerId, row, at));
	}
	async find(key: Key, at: Date) {
		const row = this.rows.get(keyOf(key));
		return row ? rowOut(row.computerId, row, at) : undefined;
	}
	async forget(key: Key): Promise<boolean> {
		return this.rows.delete(keyOf(key));
	}
}

export class PostgresComputerRegistry implements ComputerRegistry {
	constructor(private readonly pool: pg.Pool) {}

	async connected(
		key: Key & { name: string; replicaUrl?: string },
		at: Date,
	): Promise<void> {
		await this.pool.query(
			`INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING`,
			[key.tenantId],
		);
		await this.pool.query(
			`INSERT INTO relay_computers
			 (tenant_id,user_id,computer_id,name,replica_url,online,connected_at,seen_at)
			 VALUES($1,$2,$3,$4,$5,true,$6,$6)
			 ON CONFLICT (tenant_id,user_id,computer_id) DO UPDATE SET
			   name=EXCLUDED.name,replica_url=EXCLUDED.replica_url,online=true,
			   connected_at=EXCLUDED.connected_at,seen_at=EXCLUDED.seen_at`,
			[
				key.tenantId,
				key.userId,
				key.computerId,
				key.name,
				key.replicaUrl ?? null,
				at,
			],
		);
	}
	async seen(key: Key, at: Date): Promise<void> {
		await this.pool.query(
			`UPDATE relay_computers SET seen_at=$4
			 WHERE tenant_id=$1 AND user_id=$2 AND computer_id=$3`,
			[key.tenantId, key.userId, key.computerId, at],
		);
	}
	async disconnected(key: Key, replicaUrl: string | undefined): Promise<void> {
		await this.pool.query(
			`UPDATE relay_computers SET online=false
			 WHERE tenant_id=$1 AND user_id=$2 AND computer_id=$3
			   AND replica_url IS NOT DISTINCT FROM $4`,
			[key.tenantId, key.userId, key.computerId, replicaUrl ?? null],
		);
	}
	async list(tenantId: string, userId: string, at: Date) {
		const result = await this.pool.query(
			`SELECT computer_id,name,replica_url,online,connected_at,seen_at
			 FROM relay_computers WHERE tenant_id=$1 AND user_id=$2
			 ORDER BY seen_at DESC LIMIT 50`,
			[tenantId, userId],
		);
		return result.rows.map((row) => fromDb(row, at));
	}
	async find(key: Key, at: Date) {
		const result = await this.pool.query(
			`SELECT computer_id,name,replica_url,online,connected_at,seen_at
			 FROM relay_computers
			 WHERE tenant_id=$1 AND user_id=$2 AND computer_id=$3`,
			[key.tenantId, key.userId, key.computerId],
		);
		return result.rows[0] ? fromDb(result.rows[0], at) : undefined;
	}
	async forget(key: Key): Promise<boolean> {
		const result = await this.pool.query(
			`DELETE FROM relay_computers
			 WHERE tenant_id=$1 AND user_id=$2 AND computer_id=$3`,
			[key.tenantId, key.userId, key.computerId],
		);
		return (result.rowCount ?? 0) > 0;
	}
}

function fromDb(row: Record<string, unknown>, at: Date): ComputerRow {
	return rowOut(
		String(row.computer_id),
		{
			name: String(row.name),
			...(row.replica_url ? { replicaUrl: String(row.replica_url) } : {}),
			online: row.online === true,
			connectedAt: new Date(String(row.connected_at)),
			seenAt: new Date(String(row.seen_at)),
		},
		at,
	);
}

export type RelayAudit = {
	tenantId: string;
	userId: string;
	computerId: string;
	event:
		| "computer connected"
		| "computer disconnected"
		| "browser connected"
		| "browser disconnected";
};

export type RelayServerOptions = {
	seal: (value: unknown, purpose: string) => string;
	open: <T>(value: string, purpose: string) => T;
	registry: ComputerRegistry;
	/** This replica's address for its peers (http://<pod ip>:<port>), when
	 * there may be more than one. */
	replicaUrl?: string;
	now?: () => number;
	audit?: (event: RelayAudit) => void;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	heartbeatMs?: number;
	/** Opens a socket to another replica (tests hand in their own). */
	openPeer?: (url: string) => WebSocket;
};

/** One browser tab's side, whether its socket is here or on a peer. */
type Session = {
	id: string;
	send(frame: string): void;
	close(code: number, reason: string): void;
	pending: Set<string>;
};

type Device = {
	key: Key;
	name: string;
	socket: WebSocket;
	sessions: Map<string, Session>;
	beat?: NodeJS.Timeout;
};

let sessionCounter = 0;
const newSession = () =>
	`s${Date.now().toString(36)}${(++sessionCounter).toString(36)}`;

function textOf(data: RawData): string | undefined {
	if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
	if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
	return data.toString("utf8");
}

function parse(data: RawData): Record<string, unknown> | undefined {
	try {
		const value = JSON.parse(textOf(data) ?? "");
		return value && typeof value === "object" && !Array.isArray(value)
			? value
			: undefined;
	} catch {
		return undefined;
	}
}

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const idOf = (value: unknown): string | undefined => {
	const text =
		typeof value === "number" && Number.isSafeInteger(value)
			? String(value)
			: typeof value === "string"
				? value
				: undefined;
	return text && REQUEST_ID.test(text) ? text : undefined;
};

/** The relay on the control plane's HTTP server. */
export class RelayServer {
	private readonly wss = new WebSocketServer({
		noServer: true,
		maxPayload: MAX_FRAME_BYTES,
	});
	private readonly devices = new Map<string, Device>();
	private closing = false;

	constructor(private readonly options: RelayServerOptions) {}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	/** For the HTTP server's "upgrade" event. True when it took the request. */
	handleUpgrade(
		request: IncomingMessage,
		socket: Duplex,
		head: Buffer,
	): boolean {
		const url = new URL(request.url ?? "/", "http://localhost");
		const kind =
			url.pathname === DEVICE_PATH
				? "device"
				: url.pathname === BROWSER_PATH
					? "browser"
					: url.pathname === PEER_PATH
						? "peer"
						: undefined;
		if (!kind) return false;
		const refuse = (status: number, text: string) => {
			socket.write(
				`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
			);
			socket.destroy();
		};
		if (this.closing) {
			refuse(503, "Service Unavailable");
			return true;
		}
		const ticketText = url.searchParams.get("ticket") ?? "";
		const purpose =
			kind === "device"
				? DEVICE_TICKET_PURPOSE
				: kind === "browser"
					? BROWSER_TICKET_PURPOSE
					: PEER_TICKET_PURPOSE;
		let ticket: DeviceTicket | PeerTicket | BrowserTicket;
		try {
			ticket = this.options.open(ticketText, purpose);
		} catch {
			refuse(401, "Unauthorized");
			return true;
		}
		if (!ticket || ticket.expiresAt < this.now()) {
			refuse(401, "Unauthorized");
			return true;
		}
		// A browser tab must come from this server's own pages.
		if (kind === "browser" && !sameOrigin(request)) {
			refuse(403, "Forbidden");
			return true;
		}
		this.wss.handleUpgrade(request, socket, head, (client) => {
			if (kind === "device") this.attachDevice(client, ticket as DeviceTicket);
			else if (kind === "peer") this.attachPeer(client, ticket as PeerTicket);
			else void this.attachBrowser(client, ticket as BrowserTicket);
		});
		return true;
	}

	/** Computers connected to this replica (for tests and health). */
	localComputers(): number {
		return this.devices.size;
	}

	private attachDevice(socket: WebSocket, ticket: DeviceTicket): void {
		const key: Key = {
			tenantId: ticket.tenantId,
			userId: ticket.userId,
			computerId: ticket.computerId,
		};
		const id = keyOf(key);
		const old = this.devices.get(id);
		if (old) {
			// The same computer again (a reconnect): the new line wins, and the
			// tabs move over to it.
			old.socket.removeAllListeners("close");
			old.socket.close(CLOSE.replaced, "replaced by a newer connection");
			if (old.beat) clearInterval(old.beat);
		}
		const device: Device = {
			key,
			name: ticket.name,
			socket,
			sessions: old?.sessions ?? new Map(),
		};
		this.devices.set(id, device);
		const at = new Date(this.now());
		void this.options.registry
			.connected(
				{
					...key,
					name: ticket.name,
					...(this.options.replicaUrl
						? { replicaUrl: this.options.replicaUrl }
						: {}),
				},
				at,
			)
			.catch((error) =>
				this.options.log?.("relay registry write failed", {
					error: `${error}`,
				}),
			);
		if (!old) this.options.audit?.({ ...key, event: "computer connected" });
		for (const session of device.sessions.values()) {
			session.send(
				JSON.stringify({
					type: "computer",
					state: "online",
					name: device.name,
				}),
			);
			sendJson(socket, { type: "browser", session: session.id, state: "open" });
		}
		let alive = true;
		socket.on("pong", () => {
			alive = true;
		});
		device.beat = setInterval(() => {
			if (!alive) {
				socket.terminate();
				return;
			}
			alive = false;
			socket.ping();
			void this.options.registry
				.seen(key, new Date(this.now()))
				.catch(() => undefined);
		}, this.options.heartbeatMs ?? HEARTBEAT_MS);
		device.beat.unref();
		socket.on("message", (data, binary) => {
			if (binary) return;
			const frame = parse(data);
			if (frame) this.fromDevice(device, frame);
		});
		socket.on("close", () => {
			if (device.beat) clearInterval(device.beat);
			if (this.devices.get(id) !== device) return;
			this.devices.delete(id);
			for (const session of device.sessions.values())
				session.close(CLOSE.offline, "the computer went offline");
			device.sessions.clear();
			void this.options.registry
				.disconnected(key, this.options.replicaUrl)
				.catch(() => undefined);
			this.options.audit?.({ ...key, event: "computer disconnected" });
		});
		socket.on("error", () => undefined);
	}

	private fromDevice(device: Device, frame: Record<string, unknown>): void {
		if (frame.type === "event") {
			if (!frame.message || typeof frame.message !== "object") return;
			const out = JSON.stringify({ type: "event", message: frame.message });
			for (const session of device.sessions.values()) session.send(out);
			return;
		}
		const session =
			typeof frame.session === "string"
				? device.sessions.get(frame.session)
				: undefined;
		if (!session) return;
		if (frame.type === "response") {
			const id = idOf(frame.id);
			if (!id || !session.pending.delete(id)) return;
			session.send(
				JSON.stringify({
					type: "response",
					id: frame.id,
					ok: frame.ok === true,
					...(frame.ok === true
						? { result: frame.result }
						: { error: String(frame.error ?? "The request failed") }),
					...(Array.isArray(frame.open)
						? {
								open: frame.open
									.filter(
										(url): url is string =>
											typeof url === "string" && /^https:\/\//.test(url),
									)
									.slice(0, 5),
							}
						: {}),
				}),
			);
		} else if (frame.type === "disconnect") {
			session.close(
				CLOSE.disconnected,
				"disconnected from the computer by its owner",
			);
		}
	}

	/** Joins a tab to its computer's line here. */
	private join(device: Device, session: Session): boolean {
		if (device.sessions.size >= MAX_BROWSERS) {
			session.close(
				CLOSE.tooMany,
				`this computer already has ${MAX_BROWSERS} browser tabs connected`,
			);
			return false;
		}
		device.sessions.set(session.id, session);
		session.send(
			JSON.stringify({ type: "computer", state: "online", name: device.name }),
		);
		sendJson(device.socket, {
			type: "browser",
			session: session.id,
			state: "open",
		});
		this.options.audit?.({ ...device.key, event: "browser connected" });
		return true;
	}

	private leave(device: Device, session: Session): void {
		if (!device.sessions.delete(session.id)) return;
		sendJson(device.socket, {
			type: "browser",
			session: session.id,
			state: "closed",
		});
		this.options.audit?.({ ...device.key, event: "browser disconnected" });
	}

	/** A request from a tab, on its way to the computer. */
	private fromBrowser(
		device: Device,
		session: Session,
		frame: Record<string, unknown>,
	): void {
		if (frame.type !== "request") return;
		const id = idOf(frame.id);
		if (!id) return;
		const request = frame.request;
		if (!request || typeof request !== "object" || Array.isArray(request)) {
			session.send(
				JSON.stringify({
					type: "response",
					id: frame.id,
					ok: false,
					error: "Not a request",
				}),
			);
			return;
		}
		if (session.pending.size >= MAX_PENDING) {
			session.send(
				JSON.stringify({
					type: "response",
					id: frame.id,
					ok: false,
					error: "Too many requests at once; wait for some to finish",
				}),
			);
			return;
		}
		session.pending.add(id);
		sendJson(device.socket, {
			type: "request",
			session: session.id,
			id: frame.id,
			request,
		});
	}

	private socketSession(socket: WebSocket, id = newSession()): Session {
		return {
			id,
			pending: new Set(),
			send: (frame) => {
				if (socket.readyState === WebSocket.OPEN) socket.send(frame);
			},
			close: (code, reason) => {
				if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
			},
		};
	}

	/** Serves a tab whose computer is connected here. */
	private serveLocal(socket: WebSocket, device: Device, id?: string): void {
		const session = this.socketSession(socket, id);
		if (!this.join(device, session)) return;
		socket.on("message", (data, binary) => {
			if (binary) return;
			const frame = parse(data);
			// The tab's computer may have reconnected since: use its line now.
			const current = this.devices.get(keyOf(device.key));
			if (frame && current?.sessions.has(session.id))
				this.fromBrowser(current, session, frame);
		});
		socket.on("close", () => {
			const current = this.devices.get(keyOf(device.key));
			if (current) this.leave(current, session);
		});
		socket.on("error", () => undefined);
	}

	private async attachBrowser(
		socket: WebSocket,
		ticket: BrowserTicket,
	): Promise<void> {
		const key: Key = {
			tenantId: ticket.tenantId,
			userId: ticket.userId,
			computerId: ticket.computerId,
		};
		const local = this.devices.get(keyOf(key));
		if (local) {
			this.serveLocal(socket, local);
			return;
		}
		const row = await this.options.registry
			.find(key, new Date(this.now()))
			.catch(() => undefined);
		if (
			!row?.online ||
			!row.replicaUrl ||
			row.replicaUrl === this.options.replicaUrl
		) {
			socket.close(CLOSE.offline, "the computer is offline");
			return;
		}
		// The computer is on another replica: join the tab to it there.
		const peerTicket: PeerTicket = {
			...key,
			session: newSession(),
			expiresAt: this.now() + TICKET_SECONDS * 1_000,
		};
		const target = `${row.replicaUrl.replace(/^http/, "ws").replace(/\/+$/, "")}${PEER_PATH}?ticket=${encodeURIComponent(this.options.seal(peerTicket, PEER_TICKET_PURPOSE))}`;
		const peer = (this.options.openPeer ?? defaultOpenPeer)(target);
		const early: string[] = [];
		peer.on("open", () => {
			for (const frame of early.splice(0)) peer.send(frame);
		});
		socket.on("message", (data, binary) => {
			if (binary) return;
			const text = textOf(data) ?? "";
			if (peer.readyState === WebSocket.OPEN) peer.send(text);
			else if (peer.readyState === WebSocket.CONNECTING && early.length < 64)
				early.push(text);
		});
		peer.on("message", (data, binary) => {
			if (!binary && socket.readyState === WebSocket.OPEN)
				socket.send(textOf(data) ?? "");
		});
		peer.on("close", (code, reason) => {
			if (socket.readyState === WebSocket.OPEN)
				socket.close(
					code >= 4000 && code < 5000 ? code : CLOSE.offline,
					reason.toString() || "the computer went offline",
				);
		});
		peer.on("error", () => {
			if (socket.readyState === WebSocket.OPEN)
				socket.close(CLOSE.offline, "the computer is offline");
		});
		socket.on("close", () => peer.close());
		socket.on("error", () => undefined);
	}

	/** Another replica's tab, for a computer connected here. */
	private attachPeer(socket: WebSocket, ticket: PeerTicket): void {
		const device = this.devices.get(keyOf(ticket));
		if (!device) {
			socket.close(CLOSE.offline, "the computer is offline");
			return;
		}
		this.serveLocal(socket, device, ticket.session);
	}

	close(): void {
		this.closing = true;
		for (const device of this.devices.values()) {
			if (device.beat) clearInterval(device.beat);
			device.socket.close(1012, "the server is restarting");
		}
		for (const client of this.wss.clients) client.close(1012, "restarting");
	}
}

function defaultOpenPeer(url: string): WebSocket {
	return new WebSocket(url, { maxPayload: MAX_FRAME_BYTES });
}

function sendJson(socket: WebSocket, value: unknown): void {
	if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
}

/** Whether a browser's socket comes from a page of this server. A request
 * with no Origin is not from a browser page, and is refused. */
export function sameOrigin(request: IncomingMessage): boolean {
	const origin = request.headers.origin;
	if (!origin) return false;
	let host: string;
	try {
		host = new URL(origin).host;
	} catch {
		return false;
	}
	const forwarded = request.headers["x-forwarded-host"];
	const candidates = [
		request.headers.host,
		...(typeof forwarded === "string" ? forwarded.split(",") : []),
	]
		.filter((value): value is string => typeof value === "string")
		.map((value) => value.trim().toLowerCase());
	return candidates.includes(host.toLowerCase());
}

/** This replica's address for its peers: HITCHQUILL_RELAY_PEER_URL, or the
 * pod's own IP (POD_IP) and port. Undefined with neither (one replica). */
export function relayReplicaUrl(env: NodeJS.ProcessEnv): string | undefined {
	if (env.HITCHQUILL_RELAY_PEER_URL) return env.HITCHQUILL_RELAY_PEER_URL;
	if (!env.POD_IP) return undefined;
	const host = env.POD_IP.includes(":") ? `[${env.POD_IP}]` : env.POD_IP;
	return `http://${host}:${env.PORT ?? "4310"}`;
}
