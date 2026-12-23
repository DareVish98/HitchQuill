// One page, several hosts (docs/design/cloud-workspace.md, section 5): the
// person's cloud workspace and each of their computers. Every chat has one
// home, the host whose folder it is in. This router sends each request to
// that host and merges what the sidebar lists, so the app and the browser
// show the same chats wherever they run.
//
// A host is `{ id, name, environment, bridge }`, where `bridge` has the
// shape `window.hq` has (`request(message)`, `onEvent(listener)`). The first
// host added is the primary one: requests that name no folder, city or chat
// (Library, Headquarters, account, app.info) go there.

/** Separates a host's id from a city key it gave, in the merged list. */
export const CITY_SEPARATOR = "~";

/** Requests every host answers, merged into one answer. */
const MERGED = new Set(["workspace.list"]);

/**
 * @typedef {{ request(message: Record<string, unknown>): Promise<any>, onEvent(listener: (message: any) => void): () => void }} Bridge
 * @typedef {{ id: string, name: string, environment: "cloud" | "computer", bridge: Bridge }} Host
 */

export class Hosts {
	constructor() {
		/** @type {Host[]} */
		this.hosts = [];
		/** folder path -> host id */
		this.folders = new Map();
		/** session id -> host id */
		this.sessions = new Map();
		/** @type {Set<(message: any) => void>} */
		this.listeners = new Set();
		/** host id -> its event subscription */
		this.unsubscribe = new Map();
	}

	get primary() {
		return this.hosts[0];
	}

	/** @param {string} id */
	host(id) {
		return this.hosts.find((host) => host.id === id);
	}

	/** @param {Host} host */
	add(host) {
		if (host.id.includes(CITY_SEPARATOR))
			throw new Error(`A host id may not contain ${CITY_SEPARATOR}`);
		this.remove(host.id);
		this.hosts.push(host);
		this.unsubscribe.set(
			host.id,
			host.bridge.onEvent((message) => this.emit(host, message)),
		);
		this.announce();
	}

	/** @param {string} id */
	remove(id) {
		const at = this.hosts.findIndex((host) => host.id === id);
		if (at < 0) return;
		this.unsubscribe.get(id)?.();
		this.unsubscribe.delete(id);
		const [gone] = this.hosts.splice(at, 1);
		for (const map of [this.folders, this.sessions])
			for (const [key, owner] of map) if (owner === id) map.delete(key);
		if (gone) this.announce();
	}

	/** Tells the page its hosts changed (the footer redraws, the sidebar
	 * reloads). */
	announce() {
		if (this.primary)
			this.emit(this.primary, { topic: "hosts", hosts: this.list() });
	}

	/** What the page shows about its hosts (the footer, the picker). */
	list() {
		return this.hosts.map(({ id, name, environment }, index) => ({
			id,
			name,
			environment,
			primary: index === 0,
		}));
	}

	/** @param {Host} host @param {any} message */
	emit(host, message) {
		const tagged =
			message && typeof message === "object"
				? { ...message, host: host.id }
				: message;
		if (tagged?.sessionId && typeof tagged.sessionId === "string")
			this.sessions.set(tagged.sessionId, host.id);
		for (const listener of this.listeners) listener(tagged);
	}

	/** @param {(message: any) => void} listener */
	onEvent(listener) {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Which host a request is for, and the request as that host knows it.
	 * @param {Record<string, unknown>} message
	 * @returns {{ host: Host, message: Record<string, unknown> }}
	 */
	route(message) {
		const primary = this.primary;
		if (!primary) throw new Error("Not connected yet");
		const { host: named, ...rest } = message;
		if (typeof named === "string") {
			const host = this.host(named);
			if (!host) throw new Error("That computer is not connected");
			return { host, message: this.unprefix(rest, host) };
		}
		if (typeof rest.city === "string") {
			const at = rest.city.indexOf(CITY_SEPARATOR);
			const host = at > 0 ? this.host(rest.city.slice(0, at)) : undefined;
			if (host) return { host, message: this.unprefix(rest, host) };
		}
		for (const key of ["folder", "cwd"]) {
			const value = rest[key];
			if (typeof value === "string") {
				const host = this.host(this.folders.get(value) ?? "");
				if (host) return { host, message: rest };
			}
		}
		for (const key of ["sessionId", "parentSessionId"]) {
			const value = rest[key];
			if (typeof value === "string") {
				const host = this.host(this.sessions.get(value) ?? "");
				if (host) return { host, message: rest };
			}
		}
		return { host: primary, message: rest };
	}

	/** Takes a host's own prefix off the city keys a request names.
	 * @param {Record<string, unknown>} message @param {Host} host */
	unprefix(message, host) {
		const prefix = `${host.id}${CITY_SEPARATOR}`;
		const out = { ...message };
		for (const key of ["city", "fromCity", "toCity"]) {
			const value = out[key];
			if (typeof value === "string" && value.startsWith(prefix))
				out[key] = value.slice(prefix.length);
		}
		return out;
	}

	/** @param {Record<string, unknown>} message */
	async request(message) {
		const kind = String(message?.kind ?? "");
		if (MERGED.has(kind) && this.hosts.length > 1 && message.host === undefined)
			return this.merged(message);
		const { host, message: forHost } = this.route(message);
		const answer = await host.bridge.request(forHost);
		this.learn(host, kind, forHost, answer);
		return this.prefixed(host, kind, answer);
	}

	/** Remembers which host has a folder or chat, from what it answered.
	 * @param {Host} host @param {string} kind @param {Record<string, unknown>} asked @param {any} answer */
	learn(host, kind, asked, answer) {
		if (!answer || typeof answer !== "object") return;
		if (kind === "workspace.list") {
			for (const city of answer.cities ?? [])
				if (typeof city?.folder === "string")
					this.folders.set(city.folder, host.id);
			for (const chat of answer.chats ?? []) {
				if (typeof chat?.folder === "string")
					this.folders.set(chat.folder, host.id);
				if (typeof chat?.sessionId === "string")
					this.sessions.set(chat.sessionId, host.id);
			}
		}
		if (kind === "app.folders" || kind === "app.info")
			for (const folder of answer.folders ??
				(Array.isArray(answer) ? answer : []))
				if (typeof folder?.path === "string")
					this.folders.set(folder.path, host.id);
		const made = answer.sessionId ?? answer.id;
		if (
			typeof made === "string" &&
			(kind === "chat.create" ||
				kind === "chat.fork" ||
				kind === "workspace.fork" ||
				kind === "chat.handoff.import")
		)
			this.sessions.set(made, host.id);
		if (typeof answer.folder === "string" && kind.startsWith("workspace."))
			this.folders.set(answer.folder, host.id);
		if (typeof asked.folder === "string" && !this.folders.has(asked.folder))
			this.folders.set(asked.folder, host.id);
	}

	/** A host's answer as the merged page sees it: its city keys prefixed
	 * (except the primary's, so a page with one host is unchanged) and its
	 * cities marked with where they run.
	 * @param {Host} host @param {string} kind @param {any} answer */
	prefixed(host, kind, answer) {
		if (kind !== "workspace.list" || !answer || typeof answer !== "object")
			return answer;
		const own = host === this.primary;
		const key = (/** @type {unknown} */ value) =>
			own || typeof value !== "string"
				? value
				: `${host.id}${CITY_SEPARATOR}${value}`;
		return {
			...answer,
			cities: (answer.cities ?? []).map((city) => ({
				...city,
				key: key(city.key),
				host: host.id,
				environment: host.environment,
				environmentName: host.name,
			})),
			chats: (answer.chats ?? []).map((chat) => ({
				...chat,
				city: key(chat.city),
				host: host.id,
			})),
			folders: (answer.folders ?? []).map((folder) => ({
				...folder,
				city: key(folder.city),
			})),
		};
	}

	/** Every host's sidebar in one. A host that does not answer is left out
	 * and named in `unreachable`; the list fails only when the primary does.
	 * @param {Record<string, unknown>} message */
	async merged(message) {
		const kind = String(message.kind);
		const answers = await Promise.all(
			this.hosts.map(async (host) => {
				try {
					const answer = await host.bridge.request(message);
					this.learn(host, kind, message, answer);
					return { host, answer: this.prefixed(host, kind, answer) };
				} catch (error) {
					if (host === this.primary) throw error;
					return { host, error };
				}
			}),
		);
		const out = {
			cities: /** @type {any[]} */ ([]),
			chats: /** @type {any[]} */ ([]),
			folders: /** @type {any[]} */ ([]),
			pinned: /** @type {string[]} */ ([]),
			connection: "connected",
			/** @type {string[]} */
			unreachable: [],
		};
		for (const { host, answer, error } of answers) {
			if (error || !answer) {
				out.unreachable.push(host.name);
				continue;
			}
			out.cities.push(...(answer.cities ?? []));
			out.chats.push(...(answer.chats ?? []));
			out.folders.push(...(answer.folders ?? []));
			for (const id of answer.pinned ?? [])
				if (!out.pinned.includes(id)) out.pinned.push(id);
			if (answer.connection === "disconnected" && host === this.primary) {
				out.connection = "disconnected";
				if (answer.detail) /** @type {any} */ (out).detail = answer.detail;
			}
		}
		return out;
	}

	/** `window.hq`'s shape, for host.js. */
	bridge() {
		return {
			request: (/** @type {Record<string, unknown>} */ message) =>
				this.request(message),
			onEvent: (/** @type {(message: any) => void} */ listener) =>
				this.onEvent(listener),
		};
	}
}

/**
 * Moves a chat to another host: the chat's host exports it (snapshotting its
 * checkout to a branch when it has unpushed work), the other host imports it,
 * and the first marks it as continued there, so it never runs in two places.
 * @param {Hosts} hosts
 * @param {{ folder: string, sessionId: string }} chat
 * @param {string} toHostId
 */
export async function moveChat(hosts, chat, toHostId) {
	const to = hosts.host(toHostId);
	if (!to) throw new Error("That computer is not connected");
	const { host: from } = hosts.route({ kind: "chat.handoff.export", ...chat });
	if (from.id === to.id) throw new Error("The chat is already there");
	const { bundle } = await hosts.request({
		kind: "chat.handoff.export",
		host: from.id,
		...chat,
	});
	const made = await hosts.request({
		kind: "chat.handoff.import",
		host: to.id,
		bundle,
	});
	await hosts.request({
		kind: "chat.handoff.done",
		host: from.id,
		...chat,
		to: {
			environment: to.environment,
			name: to.name,
			sessionId: made.sessionId,
		},
	});
	return { host: to.id, folder: made.folder, sessionId: made.sessionId };
}
