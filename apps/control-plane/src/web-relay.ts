import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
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
 * with it as a subprotocol (`hitchquill.ticket.<ticket>` beside
 * `hitchquill.relay.v1`), so it never appears in a URL or an access log.
 * Tickets last TICKET_SECONDS and open one socket only, on any replica
 * (TicketLedger).
 *
 * Sockets do not live for ever: a tab is asked to renew after
 * BROWSER_LIFETIME_MS and a computer after DEVICE_LIFETIME_MS (a fresh ticket,
 * so a person whose sign-in has ended loses access), and both are closed with
 * CLOSE.renew if they have not after RENEW_GRACE_MS.
 *
 * Browser -> server: {"type":"request","id":1,"request":{"kind":"chat.list"}}
 * Server -> browser: {"type":"response","id":1,"ok":true,"result":...,"open":["https://..."]}
 *                    {"type":"event","message":{"topic":"run",...}}
 *                    {"type":"computer","state":"online","name":"..."}
 *                    {"type":"renew"}
 * Server -> computer: {"type":"request","session":"s1","id":1,"request":{...}}
 *                     {"type":"browser","session":"s1","state":"open"|"closed",
 *                      "browser":{"id":"...","agent":"...","address":"..."}}
 *                     {"type":"renew"}
 * Computer -> server: {"type":"response","session":"s1","id":1,"ok":true,"result":...}
 *                     {"type":"event","sessions":["s1"],"message":{...}}
 *                     {"type":"disconnect","session":"s1"}
 *                     {"type":"audit","session":"s1","action":"approved a tool call"}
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
export const TICKET_SECONDS = 15;
/** A browser's id: a UUID the page makes and keeps. */
export const BROWSER_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Fastify's trustProxy from HITCHQUILL_TRUST_PROXY: unset or "false" trusts
 * no proxy; "true" every hop; a number that many hops; otherwise a comma
 * list of addresses or CIDR ranges (the ingress's). */
export function trustProxyFrom(
	value: string | undefined,
): boolean | string[] | ((address: string, hop: number) => boolean) {
	const raw = value?.trim() ?? "";
	if (!raw || raw === "false") return false;
	if (raw === "true") return true;
	if (/^\d+$/.test(raw)) {
		const hops = Number(raw);
		return (_address, hop) => hop < hops;
	}
	return raw
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}
/** The subprotocol both ends speak; the ticket travels beside it. */
export const RELAY_PROTOCOL = "hitchquill.relay.v1";
export const TICKET_PROTOCOL_PREFIX = "hitchquill.ticket.";
/** How long a tab or a computer keeps one socket before it must renew. */
export const BROWSER_LIFETIME_MS = 15 * 60_000;
export const DEVICE_LIFETIME_MS = 60 * 60_000;
export const RENEW_GRACE_MS = 60_000;
/** What a tab may send before its computer's replica has answered. */
export const MAX_EARLY_BYTES = 4 * 1024 * 1024;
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
	/** The socket's time is up: open a new one with a fresh ticket. */
	renew: 4010,
} as const;

export type DeviceTicket = {
	tenantId: string;
	userId: string;
	computerId: string;
	name: string;
	expiresAt: number;
	/** Single use: recorded in the TicketLedger when its socket opens. */
	jti: string;
};

/** The browser a tab runs in, as the computer is told of it: an id the page
 * keeps (so the computer can remember a browser it has paired with), its
 * user agent and its address, as the server saw them when it asked for the
 * ticket. */
export type BrowserInfo = { id: string; agent: string; address: string };

export type BrowserTicket = {
	tenantId: string;
	userId: string;
	computerId: string;
	expiresAt: number;
	jti: string;
	browser: BrowserInfo;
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
	/** Binds a computer id to the hash of a secret only that computer holds:
	 * true for the first claim and for the same secret again, false for any
	 * other (someone else with the person's sign-in taking its line). */
	claim(key: Key & { name: string }, secretHash: string): Promise<boolean>;
}

/** A computer's secret as the server keeps it. */
export function hashSecret(secret: string): string {
	return createHash("sha256").update(secret, "utf8").digest("hex");
}

const sameHash = (a: string, b: string) =>
	a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Tickets already used, so one opens one socket on whichever replica it
 * reaches first. */
export interface TicketLedger {
	/** True the first time; false for a ticket seen before. */
	use(jti: string, expiresAt: number): Promise<boolean>;
}

export class InMemoryTicketLedger implements TicketLedger {
	private readonly used = new Map<string, number>();
	constructor(private readonly now: () => number = Date.now) {}
	async use(jti: string, expiresAt: number): Promise<boolean> {
		const at = this.now();
		for (const [id, until] of this.used) if (until < at) this.used.delete(id);
		if (this.used.has(jti)) return false;
		this.used.set(jti, expiresAt);
		return true;
	}
}

export class PostgresTicketLedger implements TicketLedger {
	private pruned = 0;
	constructor(
		private readonly pool: pg.Pool,
		private readonly now: () => number = Date.now,
	) {}
	async use(jti: string, expiresAt: number): Promise<boolean> {
		const at = this.now();
		if (at - this.pruned > 60_000) {
			this.pruned = at;
			await this.pool
				// The database's clock, so replicas with skewed clocks agree.
				.query("DELETE FROM relay_tickets WHERE expires_at < now()")
				.catch(() => undefined);
		}
		const result = await this.pool.query(
			`INSERT INTO relay_tickets(jti, expires_at) VALUES($1,$2)
			 ON CONFLICT (jti) DO NOTHING`,
			[jti, new Date(expiresAt)],
		);
		return (result.rowCount ?? 0) === 1;
	}
}

type Row = {
	name: string;
	replicaUrl?: string;
	connectedAt: Date;
	seenAt: Date;
	online: boolean;
	secretHash?: string;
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
		const before = this.rows.get(keyOf(key));
		this.rows.set(keyOf(key), {
			...key,
			connectedAt: at,
			seenAt: at,
			online: true,
			...(before?.secretHash ? { secretHash: before.secretHash } : {}),
		});
	}
	async claim(key: Key & { name: string }, secretHash: string) {
		const row = this.rows.get(keyOf(key));
		if (!row) {
			const at = new Date(0);
			this.rows.set(keyOf(key), {
				...key,
				connectedAt: at,
				seenAt: at,
				online: false,
				secretHash,
			});
			return true;
		}
		row.secretHash ??= secretHash;
		return sameHash(row.secretHash, secretHash);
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
	async claim(key: Key & { name: string }, secretHash: string) {
		await this.pool.query(
			`INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING`,
			[key.tenantId],
		);
		const result = await this.pool.query(
			`INSERT INTO relay_computers
			 (tenant_id,user_id,computer_id,name,online,secret_hash)
			 VALUES($1,$2,$3,$4,false,$5)
			 ON CONFLICT (tenant_id,user_id,computer_id) DO UPDATE SET
			   secret_hash=COALESCE(relay_computers.secret_hash,EXCLUDED.secret_hash)
			 RETURNING secret_hash`,
			[key.tenantId, key.userId, key.computerId, key.name, secretHash],
		);
		const kept = result.rows[0]?.secret_hash;
		return typeof kept === "string" && sameHash(kept, secretHash);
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
		| "browser disconnected"
		| "browser disconnected by owner"
		/** Something the computer reports a browser did (see AUDIT_ACTIONS). */
		| "browser action";
	browser?: BrowserInfo;
	action?: string;
};

/** What the computer may report a browser did, for the audit log. */
export const AUDIT_ACTIONS = new Set([
	"paired",
	"pairing refused",
	"approved a tool call",
	"denied a tool call",
	"answered a question",
	"changed a chat's permissions",
	"saved a scheduled task",
	"ran a scheduled task",
	"refused a request",
]);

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
	/** Single use of tickets across replicas. Without one, tickets are
	 * checked here only (one replica). */
	tickets?: TicketLedger;
	browserLifetimeMs?: number;
	deviceLifetimeMs?: number;
	renewGraceMs?: number;
	/** Opens a socket to another replica (tests hand in their own). */
	openPeer?: (url: string, protocols: string[]) => WebSocket;
};

/** One browser tab's side, whether its socket is here or on a peer. */
type Session = {
	id: string;
	browser: BrowserInfo;
	send(frame: string): void;
	close(code: number, reason: string): void;
	pending: Set<string>;
};

type Device = {
	key: Key;
	name: string;
	socket: WebSocket;
	sessions: Map<string, Session>;
	stopBeat?: () => void;
};

const newSession = (): string => randomUUID();

/** The ticket a socket was opened with, from its subprotocols. */
export function ticketFromProtocols(
	header: string | string[] | undefined,
): string | undefined {
	const values = (Array.isArray(header) ? header.join(",") : (header ?? ""))
		.split(",")
		.map((value) => value.trim());
	if (!values.includes(RELAY_PROTOCOL)) return undefined;
	const ticket = values.find((value) =>
		value.startsWith(TICKET_PROTOCOL_PREFIX),
	);
	return ticket?.slice(TICKET_PROTOCOL_PREFIX.length) || undefined;
}

/** The subprotocols to open a relay socket with. */
export function relayProtocols(ticket: string): string[] {
	return [RELAY_PROTOCOL, `${TICKET_PROTOCOL_PREFIX}${ticket}`];
}

/** Headers a request has only when it came in through the ingress. */
const FORWARDED = [
	"forwarded",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-real-ip",
	"x-envoy-external-address",
];

/** Whether a request came through a proxy rather than straight from a pod. */
export function cameThroughIngress(request: IncomingMessage): boolean {
	return FORWARDED.some((name) => request.headers[name] !== undefined);
}

/** Pings a socket and ends it when the other side stops answering. Returns
 * the function that stops it. */
function keepAlive(
	socket: WebSocket,
	ms: number,
	onBeat?: () => void,
): () => void {
	let alive = true;
	socket.on("pong", () => {
		alive = true;
	});
	const timer = setInterval(() => {
		if (!alive) {
			socket.terminate();
			return;
		}
		alive = false;
		if (socket.readyState === WebSocket.OPEN) socket.ping();
		onBeat?.();
	}, ms);
	timer.unref();
	const stop = () => clearInterval(timer);
	socket.on("close", stop);
	return stop;
}

/** Asks a socket to renew after `lifetime`, and closes it `grace` later if it
 * is still open. */
function limitLifetime(
	socket: WebSocket,
	lifetime: number,
	grace: number,
): void {
	const ask = setTimeout(() => {
		sendJson(socket, { type: "renew" });
		const end = setTimeout(() => {
			if (socket.readyState === WebSocket.OPEN)
				socket.close(CLOSE.renew, "renew the connection");
		}, grace);
		end.unref();
		socket.on("close", () => clearTimeout(end));
	}, lifetime);
	ask.unref();
	socket.on("close", () => clearTimeout(ask));
}

const byteLength = (data: RawData): number =>
	Array.isArray(data)
		? data.reduce((sum, part) => sum + part.length, 0)
		: data instanceof ArrayBuffer
			? data.byteLength
			: data.length;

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
		// Answer with the relay's protocol, never the ticket.
		handleProtocols: (protocols) =>
			protocols.has(RELAY_PROTOCOL) ? RELAY_PROTOCOL : false,
	});
	private readonly devices = new Map<string, Device>();
	private closing = false;
	private readonly localTickets: TicketLedger;

	constructor(private readonly options: RelayServerOptions) {
		this.localTickets = new InMemoryTicketLedger(() => this.now());
	}

	private get heartbeat(): number {
		return this.options.heartbeatMs ?? HEARTBEAT_MS;
	}

	private get grace(): number {
		return this.options.renewGraceMs ?? RENEW_GRACE_MS;
	}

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
		// Until the socket is ours, a client that leaves must not throw.
		socket.on("error", () => undefined);
		if (this.closing) {
			refuse(503, "Service Unavailable");
			return true;
		}
		// Replicas talk to each other pod to pod, never through the ingress.
		if (kind === "peer" && cameThroughIngress(request)) {
			refuse(403, "Forbidden");
			return true;
		}
		const ticketText =
			ticketFromProtocols(request.headers["sec-websocket-protocol"]) ?? "";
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
		if (
			!ticket ||
			typeof ticket.expiresAt !== "number" ||
			ticket.expiresAt < this.now() ||
			typeof ticket.jti !== "string"
		) {
			refuse(401, "Unauthorized");
			return true;
		}
		// A browser tab must come from this server's own pages.
		if (kind === "browser" && !sameOrigin(request)) {
			refuse(403, "Forbidden");
			return true;
		}
		const ledger = this.options.tickets ?? this.localTickets;
		void ledger
			.use(ticket.jti, ticket.expiresAt)
			.catch(() => false)
			.then((fresh) => {
				if (!fresh) {
					refuse(401, "Unauthorized");
					return;
				}
				if (socket.destroyed) return;
				this.wss.handleUpgrade(request, socket, head, (client) => {
					// Before anything else: a bad frame emits "error", and an
					// "error" with no listener would end the process.
					client.on("error", () => undefined);
					if (kind === "device")
						this.attachDevice(client, ticket as DeviceTicket);
					else if (kind === "peer")
						this.attachPeer(client, ticket as PeerTicket);
					else this.attachBrowser(client, ticket as BrowserTicket);
				});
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
			old.stopBeat?.();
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
			sendJson(socket, {
				type: "browser",
				session: session.id,
				state: "open",
				browser: session.browser,
			});
		}
		const stopBeat = keepAlive(socket, this.heartbeat, () => {
			void this.options.registry
				.seen(key, new Date(this.now()))
				.catch(() => undefined);
		});
		device.stopBeat = stopBeat;
		limitLifetime(
			socket,
			this.options.deviceLifetimeMs ?? DEVICE_LIFETIME_MS,
			this.grace,
		);
		socket.on("message", (data, binary) => {
			if (binary) return;
			const frame = parse(data);
			if (frame) this.fromDevice(device, frame);
		});
		socket.on("close", () => {
			device.stopBeat?.();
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
	}

	private fromDevice(device: Device, frame: Record<string, unknown>): void {
		if (frame.type === "event") {
			// Only to the tabs the computer names (those it has let in): an
			// event without them goes nowhere.
			if (!frame.message || typeof frame.message !== "object") return;
			if (!Array.isArray(frame.sessions)) return;
			const out = JSON.stringify({ type: "event", message: frame.message });
			for (const id of new Set(frame.sessions)) {
				const session =
					typeof id === "string" ? device.sessions.get(id) : undefined;
				session?.send(out);
			}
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
			this.options.audit?.({
				...device.key,
				event: "browser disconnected by owner",
				browser: session.browser,
			});
			session.close(
				CLOSE.disconnected,
				"disconnected from the computer by its owner",
			);
		} else if (frame.type === "audit") {
			if (typeof frame.action !== "string" || !AUDIT_ACTIONS.has(frame.action))
				return;
			this.options.audit?.({
				...device.key,
				event: "browser action",
				action: frame.action,
				browser: session.browser,
			});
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
			browser: session.browser,
		});
		this.options.audit?.({
			...device.key,
			event: "browser connected",
			browser: session.browser,
		});
		return true;
	}

	private leave(device: Device, session: Session): void {
		if (!device.sessions.delete(session.id)) return;
		sendJson(device.socket, {
			type: "browser",
			session: session.id,
			state: "closed",
		});
		this.options.audit?.({
			...device.key,
			event: "browser disconnected",
			browser: session.browser,
		});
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

	private socketSession(
		socket: WebSocket,
		browser: BrowserInfo,
		id = newSession(),
	): Session {
		return {
			id,
			browser,
			pending: new Set(),
			send: (frame) => {
				if (socket.readyState === WebSocket.OPEN) socket.send(frame);
			},
			close: (code, reason) => {
				if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
			},
		};
	}

	/** Serves a tab whose computer is connected here. `early` is what the tab
	 * sent before it was known to be. */
	private serveLocal(
		socket: WebSocket,
		device: Device,
		browser: BrowserInfo,
		options: { id?: string; early?: RawData[] } = {},
	): void {
		const session = this.socketSession(socket, browser, options.id);
		if (!this.join(device, session)) return;
		const take = (data: RawData) => {
			const frame = parse(data);
			// The tab's computer may have reconnected since: use its line now.
			const current = this.devices.get(keyOf(device.key));
			if (frame && current?.sessions.has(session.id))
				this.fromBrowser(current, session, frame);
		};
		socket.on("message", (data, binary) => {
			if (!binary) take(data);
		});
		socket.on("close", () => {
			const current = this.devices.get(keyOf(device.key));
			if (current) this.leave(current, session);
		});
		for (const data of options.early ?? []) take(data);
	}

	private attachBrowser(socket: WebSocket, ticket: BrowserTicket): void {
		const key: Key = {
			tenantId: ticket.tenantId,
			userId: ticket.userId,
			computerId: ticket.computerId,
		};
		const browser = cleanBrowser(ticket.browser);
		keepAlive(socket, this.heartbeat);
		limitLifetime(
			socket,
			this.options.browserLifetimeMs ?? BROWSER_LIFETIME_MS,
			this.grace,
		);
		const local = this.devices.get(keyOf(key));
		if (local) {
			this.serveLocal(socket, local, browser);
			return;
		}
		// Until the registry says where the computer is, keep what the tab
		// sends (with every handler already in place), up to a limit.
		const early: RawData[] = [];
		let earlyBytes = 0;
		let route: ((data: RawData) => void) | undefined;
		const onMessage = (data: RawData, binary: boolean) => {
			if (binary) return;
			if (route) {
				route(data);
				return;
			}
			earlyBytes += byteLength(data);
			if (earlyBytes > MAX_EARLY_BYTES || early.length >= MAX_PENDING) {
				socket.close(1013, "too much sent before the computer answered");
				return;
			}
			early.push(data);
		};
		socket.on("message", onMessage);
		void this.options.registry
			.find(key, new Date(this.now()))
			.catch(() => undefined)
			.then((row) => {
				// The tab may have gone while we looked.
				if (socket.readyState !== WebSocket.OPEN) return;
				// Or its computer may have connected here meanwhile.
				const here = this.devices.get(keyOf(key));
				if (here) {
					socket.off("message", onMessage);
					this.serveLocal(socket, here, browser, {
						early: early.splice(0),
					});
					return;
				}
				if (
					!row?.online ||
					!row.replicaUrl ||
					row.replicaUrl === this.options.replicaUrl
				) {
					socket.close(CLOSE.offline, "the computer is offline");
					return;
				}
				this.pipeToPeer(socket, key, browser, row.replicaUrl, early, (next) => {
					route = next;
				});
			});
	}

	/** Joins a tab here to its computer on another replica. */
	private pipeToPeer(
		socket: WebSocket,
		key: Key,
		browser: BrowserInfo,
		replicaUrl: string,
		early: RawData[],
		setRoute: (route: (data: RawData) => void) => void,
	): void {
		const peerTicket: PeerTicket = {
			...key,
			browser,
			session: newSession(),
			jti: randomUUID(),
			expiresAt: this.now() + TICKET_SECONDS * 1_000,
		};
		const target = `${replicaUrl.replace(/^http/, "ws").replace(/\/+$/, "")}${PEER_PATH}`;
		const peer = (this.options.openPeer ?? defaultOpenPeer)(
			target,
			relayProtocols(this.options.seal(peerTicket, PEER_TICKET_PURPOSE)),
		);
		peer.on("error", () => {
			if (socket.readyState === WebSocket.OPEN)
				socket.close(CLOSE.offline, "the computer is offline");
		});
		let waiting = early.reduce((sum, data) => sum + byteLength(data), 0);
		setRoute((data) => {
			if (peer.readyState === WebSocket.OPEN) peer.send(textOf(data) ?? "");
			else if (peer.readyState === WebSocket.CONNECTING) {
				waiting += byteLength(data);
				if (waiting > MAX_EARLY_BYTES || early.length >= MAX_PENDING) {
					socket.close(1013, "too much sent before the computer answered");
					return;
				}
				early.push(data);
			}
		});
		peer.on("open", () => {
			for (const data of early.splice(0)) peer.send(textOf(data) ?? "");
			keepAlive(peer, this.heartbeat);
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
		socket.on("close", () => {
			if (
				peer.readyState === WebSocket.OPEN ||
				peer.readyState === WebSocket.CONNECTING
			)
				peer.close();
		});
	}

	/** Another replica's tab, for a computer connected here. */
	private attachPeer(socket: WebSocket, ticket: PeerTicket): void {
		keepAlive(socket, this.heartbeat);
		const device = this.devices.get(keyOf(ticket));
		if (!device || typeof ticket.session !== "string") {
			socket.close(CLOSE.offline, "the computer is offline");
			return;
		}
		this.serveLocal(socket, device, cleanBrowser(ticket.browser), {
			id: ticket.session,
		});
	}

	close(): void {
		this.closing = true;
		for (const device of this.devices.values()) {
			device.stopBeat?.();
			device.socket.close(1012, "the server is restarting");
		}
		for (const client of this.wss.clients) client.close(1012, "restarting");
	}
}

function defaultOpenPeer(url: string, protocols: string[]): WebSocket {
	return new WebSocket(url, protocols, { maxPayload: MAX_FRAME_BYTES });
}

const CONTROL = /\p{Cc}/gu;

/** A browser's description, as the computer may show it. */
export function cleanBrowser(value: unknown): BrowserInfo {
	const record =
		value && typeof value === "object"
			? (value as Record<string, unknown>)
			: {};
	const text = (field: unknown, max: number) =>
		typeof field === "string" ? field.replace(CONTROL, "").slice(0, max) : "";
	const id = text(record.id, 64);
	return {
		id: BROWSER_ID.test(id) ? id : "",
		agent: text(record.agent, 200),
		address: text(record.address, 64),
	};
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
