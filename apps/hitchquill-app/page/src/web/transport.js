// HitchQuill in the browser (docs/web-app.md): `window.hq` over the team
// server instead of Electron's IPC. The page (main.js and every screen) uses
// the same `request` and `on` as in the app; this file makes them travel to
// the person's own computer through the server's relay.
//
// The server's routes are under /api here: the gateway signs the browser in
// on that path and forwards to the control plane without the prefix.

export const API = "/api";
/** How long a request may wait for its answer. */
const REQUEST_MS = 5 * 60_000;
/** Close codes the server uses (control-plane/src/web-relay.ts CLOSE). */
export const CLOSE = {
	offline: 4004,
	replaced: 4000,
	disconnected: 4001,
	tooMany: 4029,
	renew: 4010,
};
/** The subprotocols a socket opens with: the ticket travels in one, never in
 * the URL (control-plane/src/web-relay.ts relayProtocols). */
const RELAY_PROTOCOL = "hitchquill.relay.v1";
const TICKET_PROTOCOL_PREFIX = "hitchquill.ticket.";
/** How long a socket replaced by a fresh one may finish its answers. */
const RETIRE_MS = 60_000;

const BROWSER_KEY = "hq.web.browser";
let memoryBrowserId = "";

/** This browser's own id, kept so the computer can remember that it paired
 * with it. Random, and nothing else about the browser. */
export function browserId() {
	try {
		let id = localStorage.getItem(BROWSER_KEY) ?? "";
		if (
			!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
		) {
			id = crypto.randomUUID();
			localStorage.setItem(BROWSER_KEY, id);
		}
		return id;
	} catch {
		memoryBrowserId ||= crypto.randomUUID();
		return memoryBrowserId;
	}
}

/** @typedef {{ computerId: string, name: string, online: boolean, seenAt?: string }} Computer */
/** @typedef {"connecting" | "online" | "offline" | "disconnected" | "too-many"} LineState */

/**
 * A fetch to the server's API, as the website makes them: the same cookie,
 * and the header that makes the gateway answer 401 rather than redirect.
 * @param {string} path @param {RequestInit} [init]
 */
export async function api(path, init = {}) {
	const response = await fetch(`${API}${path}`, {
		...init,
		credentials: "same-origin",
		headers: {
			accept: "application/json",
			"x-requested-with": "XMLHttpRequest",
			...(init.body ? { "content-type": "application/json" } : {}),
			...(init.headers ?? {}),
		},
	});
	const type = response.headers.get("content-type") ?? "";
	const body = type.includes("json") ? await response.json() : undefined;
	if (!response.ok) {
		const error = /** @type {Error & { status?: number }} */ (
			new Error(
				body?.error ??
					(type.includes("json")
						? `The server answered ${response.status}`
						: "The team server isn't answering. It may be starting or down."),
			)
		);
		error.status = response.status;
		throw error;
	}
	return body;
}

/** @returns {Promise<{ computers: Computer[], name?: string }>} */
export const listComputers = () => api("/v1/web/computers");

/**
 * The line to one computer: requests out, answers and events in, and the
 * line's own state. It redials when the line drops, with a growing wait.
 */
export class Line {
	/** @param {Computer} computer @param {{ socket?: (url: string, protocols: string[]) => WebSocket, origin?: string, opened?: (url: string) => Window | null }} [options] */
	constructor(computer, options = {}) {
		this.computer = computer;
		this.options = options;
		/** @type {LineState} */
		this.state = "connecting";
		/** @type {WebSocket | undefined} */
		this.socket = undefined;
		this.next = 1;
		/** @type {Map<string, { resolve: (value: any) => void, reject: (error: Error) => void, timer: number, socket?: WebSocket }>} */
		this.pending = new Map();
		/** @type {Set<(message: any) => void>} */
		this.events = new Set();
		/** @type {Set<(state: LineState, detail?: string) => void>} */
		this.watchers = new Set();
		this.failures = 0;
		this.stopped = false;
		/** The next redial, while one is planned. */
		/** @type {ReturnType<typeof setTimeout> | undefined} */
		this.redial = undefined;
		/** Which `open` is the newest: an older one still waiting for its
		 * ticket dials nothing. */
		this.opening = 0;
		/** Requests made before the line is up wait for it. */
		/** @type {Array<() => void>} */
		this.waiting = [];
		/** Whether the line was ever up (a later reconnect reloads the page). */
		this.wasOnline = false;
		/** The socket a fresh one is taking over from (renewing), which
		 * still brings in the answers it was sent requests for. */
		/** @type {WebSocket | undefined} */
		this.retiring = undefined;
		/** @type {WebSocket | undefined} */
		this.renewing = undefined;
	}

	/** @param {LineState} state @param {string} [detail] */
	set(state, detail) {
		this.state = state;
		if (state === "online") {
			for (const go of this.waiting.splice(0)) go();
		}
		for (const watcher of this.watchers) watcher(state, detail);
	}

	/** @param {(state: LineState, detail?: string) => void} watcher */
	watch(watcher) {
		this.watchers.add(watcher);
		return () => this.watchers.delete(watcher);
	}

	/** A ticket for this computer, and the socket's address. */
	async ticket() {
		const { path, ticket } = await api("/v1/web/ticket", {
			method: "POST",
			body: JSON.stringify({
				computerId: this.computer.computerId,
				browserId: browserId(),
			}),
		});
		const origin = this.options.origin ?? location.origin;
		return {
			url: `${origin.replace(/^http/, "ws")}${API}${path}`,
			protocols: [RELAY_PROTOCOL, `${TICKET_PROTOCOL_PREFIX}${ticket}`],
		};
	}

	/** @param {string} url @param {string[]} protocols */
	dial(url, protocols) {
		return (
			this.options.socket ?? ((target, list) => new WebSocket(target, list))
		)(url, protocols);
	}

	async open() {
		if (this.stopped) return;
		clearTimeout(this.redial);
		this.redial = undefined;
		const turn = ++this.opening;
		this.set("connecting");
		let target;
		try {
			target = await this.ticket();
		} catch (error) {
			if (this.stopped || turn !== this.opening) return;
			const status = /** @type {any} */ (error)?.status;
			// Signed out at the gateway: loading the page again signs in.
			if (status === 401) {
				location.reload();
				return;
			}
			this.retry(String(/** @type {any} */ (error)?.message ?? error));
			return;
		}
		if (this.stopped || turn !== this.opening) return;
		const socket = this.dial(target.url, target.protocols);
		this.socket = socket;
		this.listen(socket);
	}

	/** The server asked for a fresh socket (its time is up): open one beside
	 * this, move to it once it is up, and let this one finish its answers. */
	async renew() {
		if (this.stopped || this.renewing || !this.socket) return;
		let target;
		try {
			target = await this.ticket();
		} catch {
			// The server closes the old one in a minute; the page then
			// reconnects as after any drop.
			return;
		}
		const socket = this.dial(target.url, target.protocols);
		this.renewing = socket;
		this.listen(socket);
	}

	/** @param {WebSocket} socket */
	listen(socket) {
		socket.addEventListener("message", (event) => {
			if (typeof event.data !== "string") return;
			const from =
				socket === this.socket
					? "current"
					: socket === this.renewing
						? "renewing"
						: socket === this.retiring
							? "retiring"
							: undefined;
			if (!from) return;
			let frame;
			try {
				frame = JSON.parse(event.data);
			} catch {
				return;
			}
			if (from === "renewing") {
				// Up: the fresh socket takes over.
				if (frame.type === "computer" && frame.state === "online") {
					this.retiring = this.socket;
					this.socket = socket;
					this.renewing = undefined;
					this.retireWhenDone();
				}
				return;
			}
			// The old socket brings in only its own answers.
			if (from === "retiring") {
				if (frame.type === "response") this.received(frame);
				this.retireWhenDone();
				return;
			}
			this.received(frame);
		});
		// A socket that fails before it opens may say so only as an error.
		socket.addEventListener("error", () => {
			if (socket.readyState !== 1) dropped({ code: 1006, reason: "" });
		});
		socket.addEventListener("close", (event) => dropped(event));
		const dropped = (/** @type {{ code: number, reason: string }} */ event) => {
			if (socket === this.renewing) {
				this.renewing = undefined;
				return;
			}
			if (socket === this.retiring) {
				this.retiring = undefined;
				return;
			}
			if (this.socket !== socket) return;
			this.socket = undefined;
			this.failAll(
				event.code === CLOSE.disconnected
					? "Disconnected on the computer"
					: "The computer went offline",
			);
			if (event.code === CLOSE.disconnected) {
				this.set("disconnected", event.reason);
				return;
			}
			if (event.code === CLOSE.tooMany) {
				this.set("too-many", event.reason);
				return;
			}
			if (event.code === CLOSE.renew) this.failures = 0;
			this.retry(
				event.code === CLOSE.offline ? "offline" : event.reason || "offline",
			);
		};
	}

	/** Closes the replaced socket once nothing waits on it (or a minute on). */
	retireWhenDone() {
		const old = this.retiring;
		if (!old) return;
		const close = () => {
			if (this.retiring !== old) return;
			this.retiring = undefined;
			old.close(1000);
		};
		if (![...this.pending.values()].some((entry) => entry.socket === old))
			close();
		else window.setTimeout(close, RETIRE_MS);
	}

	/** @param {string} detail */
	retry(detail) {
		this.set("offline", detail);
		if (this.stopped) return;
		const waits = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
		const wait = waits[Math.min(this.failures, waits.length - 1)];
		this.failures++;
		this.redial = setTimeout(() => void this.open(), wait);
	}

	/** Tries again now (the "Try again" button). */
	again() {
		this.stopped = false;
		this.failures = 0;
		if (!this.socket) void this.open();
	}

	stop() {
		this.stopped = true;
		clearTimeout(this.redial);
		this.redial = undefined;
		const socket = this.socket;
		this.socket = undefined;
		socket?.close(1000);
		this.renewing?.close(1000);
		this.renewing = undefined;
		this.retiring?.close(1000);
		this.retiring = undefined;
		this.failAll("Closed");
	}

	/** @param {string} reason */
	failAll(reason) {
		for (const [id, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error(reason));
			this.pending.delete(id);
		}
	}

	/** @param {any} frame */
	received(frame) {
		if (frame.type === "renew") {
			void this.renew();
			return;
		}
		if (frame.type === "computer" && frame.state === "online") {
			if (typeof frame.name === "string") this.computer.name = frame.name;
			this.failures = 0;
			const reconnected = this.wasOnline;
			this.wasOnline = true;
			this.set("online");
			// Events sent while the line was down are gone: the screens read
			// everything again.
			if (reconnected)
				for (const watcher of this.watchers) watcher("online", "reconnected");
			return;
		}
		if (frame.type === "event" && frame.message) {
			for (const listener of this.events) listener(frame.message);
			return;
		}
		if (frame.type !== "response") return;
		const entry = this.pending.get(String(frame.id));
		if (!entry) return;
		this.pending.delete(String(frame.id));
		clearTimeout(entry.timer);
		if (Array.isArray(frame.open))
			for (const url of frame.open) openLink(url, this.options.opened);
		if (frame.ok) entry.resolve(frame.result);
		else entry.reject(new Error(String(frame.error ?? "The request failed")));
	}

	/** @param {Record<string, unknown>} request */
	request(request) {
		return new Promise((resolve, reject) => {
			const send = () => {
				const id = String(this.next++);
				const timer = window.setTimeout(() => {
					this.pending.delete(id);
					reject(new Error("The computer did not answer in time"));
				}, REQUEST_MS);
				this.pending.set(id, { resolve, reject, timer, socket: this.socket });
				try {
					this.socket?.send(JSON.stringify({ type: "request", id, request }));
				} catch (error) {
					clearTimeout(timer);
					this.pending.delete(id);
					reject(error);
				}
			};
			if (this.state === "online" && this.socket?.readyState === 1) send();
			else if (this.waiting.length < 200) this.waiting.push(send);
			else reject(new Error("The computer is offline"));
		});
	}
}

/** The sign-ins this tab sent the person to, by their `state`: when the
 * provider's redirect comes back in another tab (oauth-callback.js), this
 * tab is the one that finishes it. */
export const startedSignIns = new Set();

/** @param {string} url */
function noteSignIn(url) {
	try {
		const state = new URL(url).searchParams.get("state");
		if (state && startedSignIns.size < 50) startedSignIns.add(state);
	} catch {
		// Not an address: nothing to note.
	}
}

/** A new tab that cannot reach this one. `noopener` would make `open`
 * answer null, which reads as a blocked pop-up.
 * @param {string} target */
function openTab(target) {
	const opened = window.open(target, "_blank");
	if (opened) opened.opener = null;
	return opened;
}

/** Opens a link the computer handed back, in a new tab. A browser that
 * blocks it (the answer came after the click) gets a note with the link.
 * @param {string} url @param {(url: string) => Window | null} [opener] */
export function openLink(url, opener) {
	if (!/^https:\/\//.test(url)) return;
	noteSignIn(url);
	const opened = (opener ?? openTab)(url);
	if (opened) return;
	const note = document.createElement("div");
	note.className = "hq-web-link";
	const link = document.createElement("a");
	link.href = url;
	link.target = "_blank";
	link.rel = "noopener";
	link.textContent = `Open ${new URL(url).host}`;
	const close = document.createElement("button");
	close.type = "button";
	close.textContent = "✕";
	close.setAttribute("aria-label", "Dismiss");
	close.addEventListener("click", () => note.remove());
	link.addEventListener("click", () => note.remove());
	note.append(link, close);
	document.body.append(note);
}

/**
 * A desktop notification, in the browser: shown when the person allows
 * them, and its click opens the chat (as the app's does).
 * @param {Record<string, any>} fields @param {(message: any) => void} emit
 */
export async function notifyInBrowser(fields, emit) {
	if (typeof Notification === "undefined") return { shown: false };
	if (Notification.permission === "default")
		await Notification.requestPermission().catch(() => "denied");
	if (Notification.permission !== "granted") return { shown: false };
	if (
		!fields.test &&
		document.visibilityState === "visible" &&
		document.hasFocus()
	)
		return { shown: false };
	const note = new Notification(String(fields.title ?? "HitchQuill"), {
		body: String(fields.body ?? ""),
	});
	note.addEventListener("click", () => {
		window.focus();
		if (fields.open?.sessionId) emit({ topic: "account", open: fields.open });
		note.close();
	});
	return { shown: true };
}

/**
 * `window.hq` for the page, before it knows which computer: requests wait
 * until `attach` gives it a line. Some requests are the browser's own here:
 * notifications, and the profile menu's "team dashboard".
 */
export function deferredBridge() {
	/** @type {Set<(message: any) => void>} */
	const local = new Set();
	const emit = (message) => {
		for (const listener of local) listener(message);
	};
	/** @type {(line: Line) => void} */
	let attached = () => {};
	/** @type {Promise<Line>} */
	const ready = new Promise((resolve) => {
		attached = resolve;
	});
	return {
		/** @param {Line} line */
		attach(line) {
			line.events.add(emit);
			attached(line);
		},
		/** @param {Record<string, unknown>} request */
		async request(request) {
			if (request?.kind === "account.notify")
				return notifyInBrowser(request, emit);
			if (request?.kind === "account.openDashboard") {
				window.open("/", "_blank", "noopener");
				return { ok: true };
			}
			return (await ready).request(request);
		},
		/** @param {(message: any) => void} listener */
		onEvent(listener) {
			local.add(listener);
			return () => local.delete(listener);
		},
	};
}
