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

/** The host id of a chat kept on the server for a computer that is off
 * (docs/design/cloud-workspace.md, "When a computer is off"). */
export const COPY_PREFIX = "copy:";

/** What a chat copied from a computer that is off still answers. Anything
 * else would change the chat, and it lives on that computer. */
const COPY_READS = {
	"chat.older": () => ({ messages: [] }),
	"chat.usage": () => null,
	"chat.follow": () => null,
};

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
		/** session id -> the server's copy of that chat, for a computer that
		 * is off. @type {Map<string, { computerId: string, computerName: string, sessionId: string }>} */
		this.copies = new Map();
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
		// The world map and headquarters are drawn from one place: a computer
		// when one is connected (that is where the repositories are), so a
		// browser whose first place is the cloud workspace still shows them.
		if (
			typeof rest.kind === "string" &&
			rest.kind.startsWith("headquarters.") &&
			primary.environment === "cloud"
		) {
			const computer = this.hosts.find(
				(host) => host.environment === "computer",
			);
			if (computer) return { host: computer, message: rest };
		}
		// A new chat that names no folder runs in the cloud workspace when it is
		// up, so it is the same chat from the app and from any browser.
		if (rest.kind === "chat.create" && !rest.folder) {
			const cloud = this.hosts.find((host) => host.environment === "cloud");
			if (cloud) return { host: cloud, message: rest };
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
		const copy = this.copyFor(message);
		if (copy) return this.fromCopy(copy, kind);
		if (MERGED.has(kind) && this.hosts.length > 0 && message.host === undefined)
			return this.merged(message);
		const { host, message: forHost } = this.route(message);
		const answer = await host.bridge.request(forHost);
		this.learn(host, kind, forHost, answer);
		return this.prefixed(host, kind, answer);
	}

	/** The server's copy a request is about, if its chat is one.
	 * @param {Record<string, unknown>} message */
	copyFor(message) {
		const named = message?.host;
		if (typeof named === "string" && named.startsWith(COPY_PREFIX)) {
			const copy =
				typeof message.sessionId === "string"
					? this.copies.get(message.sessionId)
					: undefined;
			if (copy) return copy;
			throw new Error("That computer is off");
		}
		if (typeof named === "string") return undefined;
		const sessionId = message?.sessionId;
		if (typeof sessionId !== "string") return undefined;
		const copy = this.copies.get(sessionId);
		// A chat whose computer is back is that computer's again.
		if (!copy || this.host(copy.computerId)) return undefined;
		return copy;
	}

	/** A request about a copied chat: the primary host reads it from the
	 * server; nothing changes it.
	 * @param {{ computerId: string, computerName: string, sessionId: string }} copy @param {string} kind */
	async fromCopy(copy, kind) {
		const primary = this.primary;
		if (!primary) throw new Error("Not connected yet");
		if (kind === "chat.open") {
			const view = await primary.bridge.request({
				kind: "chatCopies.view",
				computerId: copy.computerId,
				sessionId: copy.sessionId,
			});
			return view
				? {
						...view,
						readOnly: true,
						offline: view.offline ?? {
							computerId: copy.computerId,
							name: copy.computerName,
						},
					}
				: view;
		}
		const read = /** @type {Record<string, () => unknown>} */ (COPY_READS)[
			kind
		];
		if (read) return read();
		throw new Error(
			`${copy.computerName} is off. Continue in Cloud to carry on.`,
		);
	}

	/** The chats of computers that are off, from the server's copies, as the
	 * sidebar lists chats: one city per computer and folder, marked offline.
	 * A computer that is connected lists its own chats instead.
	 * @param {any[]} copies */
	copyList(copies) {
		this.copies.clear();
		/** @type {Map<string, any>} */
		const cities = new Map();
		const chats = [];
		for (const copy of copies) {
			if (
				typeof copy?.computerId !== "string" ||
				typeof copy?.sessionId !== "string" ||
				this.host(copy.computerId)
			)
				continue;
			const summary = copy.summary ?? {};
			const name = String(copy.computerName || "Computer");
			const folder = String(summary.folder ?? "");
			const key = `${COPY_PREFIX}${copy.computerId}${CITY_SEPARATOR}${folder}`;
			const host = `${COPY_PREFIX}${copy.computerId}`;
			if (!cities.has(key))
				cities.set(key, {
					key,
					name: String(summary.folderName || folder.split("/").pop() || name),
					accent: "",
					personal: false,
					folder,
					live: false,
					more: 0,
					host,
					environment: "computer",
					environmentName: `${name} · offline`,
					offline: true,
				});
			this.copies.set(copy.sessionId, {
				computerId: copy.computerId,
				computerName: name,
				sessionId: copy.sessionId,
			});
			const at = String(copy.updatedAt ?? summary.updatedAt ?? "");
			chats.push({
				id: copy.sessionId,
				sessionId: copy.sessionId,
				title: String(summary.title || "Chat"),
				city: key,
				folder,
				status: "idle",
				activityAt: at,
				updatedAt: at,
				createdAt: at,
				host,
				offline: true,
				environment: "computer",
				environmentName: name,
				computerId: copy.computerId,
				...(summary.lastText ? { preview: String(summary.lastText) } : {}),
				...(copy.movedTo
					? {
							movedTo: {
								name: String(copy.movedTo.name ?? ""),
								sessionId: String(copy.movedTo.sessionId ?? ""),
							},
						}
					: {}),
			});
		}
		return { cities: [...cities.values()], chats };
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
		const primary = this.primary;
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
		const first = answers.find((entry) => entry.host === primary)?.answer;
		const out = {
			...(first && typeof first === "object" ? first : {}),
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
	const copy = hosts.copyFor({ ...chat });
	if (copy) return moveCopy(hosts, copy, to);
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

/**
 * Runs a new, empty chat made in a computer's folder in the cloud workspace
 * instead, so every turn of it shows in the app and in any browser. The
 * workspace clones the folder's repository (with the computer's unpushed work)
 * and the empty chat on the computer is deleted. Nothing happens, and the
 * answer is undefined, when the cloud workspace is not up, the chat is
 * already there, or the folder is not a repository the cloud can clone.
 * @param {Hosts} hosts
 * @param {{ folder?: string, sessionId: string }} chat
 */
export async function startInCloud(hosts, chat) {
	const cloud = hosts.hosts.find((host) => host.environment === "cloud");
	if (!cloud) return undefined;
	const { host: from } = hosts.route({ kind: "chat.handoff.export", ...chat });
	if (from.id === cloud.id) return undefined;
	const { bundle } = await hosts.request({
		kind: "chat.handoff.export",
		host: from.id,
		...chat,
	});
	if (!bundle?.repo) return undefined;
	const made = await hosts.request({
		kind: "chat.handoff.import",
		host: cloud.id,
		bundle,
	});
	await hosts
		.request({ kind: "chat.delete", host: from.id, ...chat })
		.catch(() => undefined);
	return { host: cloud.id, folder: made.folder, sessionId: made.sessionId };
}

/**
 * Moves a chat whose computer is off: the server's copy goes to the other
 * host, from what that computer last pushed, and the server notes where it
 * went, so the computer marks its own copy when it is back.
 * @param {Hosts} hosts
 * @param {{ computerId: string, computerName: string, sessionId: string }} copy
 * @param {Host} to
 */
async function moveCopy(hosts, copy, to) {
	const primary = hosts.primary;
	if (!primary) throw new Error("Not connected yet");
	const { bundle } = await primary.bridge.request({
		kind: "chatCopies.get",
		computerId: copy.computerId,
		sessionId: copy.sessionId,
	});
	const made = await hosts.request({
		kind: "chat.handoff.import",
		host: to.id,
		bundle,
	});
	await primary.bridge.request({
		kind: "chatCopies.moved",
		computerId: copy.computerId,
		sessionId: copy.sessionId,
		to: {
			environment: to.environment,
			name: to.name,
			sessionId: made.sessionId,
		},
	});
	return {
		host: to.id,
		folder: made.folder,
		sessionId: made.sessionId,
		...(made.notes ? { notes: made.notes } : {}),
	};
}
