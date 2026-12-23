// Lists grouped by city, as the world map and the chat list name them: one
// city per repository, Personal (no project) first. The Orchestrations and
// Scheduled screens both use it. Cities and chats come from the chat list's
// own request (workspace.list); an item finds its city through its chat
// (the chat list's city for that chat), else through its folder.
import { orderCities } from "../workspace/list/model.js";

/** How long a read of the cities is used before it is read again. */
const CITIES_MS = 30_000;

/** @param {string | undefined} path */
const clean = (path) =>
	String(path ?? "")
		.replace(/[\\/]+$/, "")
		.toLowerCase();

/**
 * Items in city groups, the cities in the chat list's order (Personal
 * first) and anything with no known city after them, by name.
 * @template T
 * @param {T[]} items
 * @param {{ cities?: any[], chats?: any[] } | undefined} workspace
 * @param {{ sessions: (item: T) => Array<string | undefined>, folder: (item: T) => string | undefined, fallback: (item: T) => string }} where
 * @returns {Array<{ key: string, name: string, personal: boolean, items: T[] }>}
 */
export function groupByCity(items, workspace, where) {
	const cities = workspace?.cities ?? [];
	const chats = workspace?.chats ?? [];
	const ordered = cities.length ? orderCities(cities, chats) : [];
	const cityOfChat = new Map();
	for (const chat of chats) {
		if (chat?.sessionId) cityOfChat.set(chat.sessionId, chat.city);
		if (chat?.id) cityOfChat.set(chat.id, chat.city);
	}
	const byFolder = new Map(
		ordered
			.filter((city) => city.folder)
			.map((city) => [clean(city.folder), city.key]),
	);
	const known = new Map(ordered.map((city) => [city.key, city]));
	/** @type {Map<string, { key: string, name: string, personal: boolean, items: T[] }>} */
	const groups = new Map();
	for (const item of items) {
		let key = where
			.sessions(item)
			.map((id) => (id ? cityOfChat.get(id) : undefined))
			.find((city) => city && known.has(city));
		key ??= byFolder.get(clean(where.folder(item)));
		const city = key ? known.get(key) : undefined;
		const name = city?.name ?? (where.fallback(item) || "No project");
		const id = city ? `city:${city.key}` : `other:${name}`;
		if (!groups.has(id))
			groups.set(id, {
				key: id,
				name,
				personal: Boolean(city?.personal),
				items: [],
			});
		groups.get(id)?.items.push(item);
	}
	const rank = new Map(
		ordered.map((city, index) => [`city:${city.key}`, index]),
	);
	return [...groups.values()].sort(
		(a, b) =>
			(rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
				(rank.get(b.key) ?? Number.MAX_SAFE_INTEGER) ||
			a.name.localeCompare(b.name),
	);
}

/**
 * The chat list's cities and chats, read at most every 30 seconds; nothing
 * (and the lists fall back to folder names) when they cannot be read.
 * @param {{ request: (kind: string, fields?: any) => Promise<any> }} context
 */
export function cityReader(context) {
	let at = 0;
	/** @type {any} */
	let known;
	/** @type {Promise<any> | undefined} */
	let reading;
	return {
		/** What was read last, without asking again. */
		get current() {
			return known;
		},
		/** Reads again when the last read is old; resolves to what is known. */
		async read() {
			if (known && Date.now() - at < CITIES_MS) return known;
			reading ??= context
				.request("workspace.list", {})
				.then((answer) => {
					known = {
						cities: Array.isArray(answer?.cities) ? answer.cities : [],
						chats: Array.isArray(answer?.chats) ? answer.chats : [],
					};
					at = Date.now();
					return known;
				})
				.catch(() => known)
				.finally(() => {
					reading = undefined;
				});
			return reading;
		},
	};
}

/** Error codes the host puts in front of a message ("SOME_CODE: …"). */
const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+:\s*/g;

/** A store whose history key is not there: its items are left out, and
 * nothing is said (it is being fixed where the key is kept). */
const KEY_MISSING = /SESSION_STORE_KEY_MISSING|history key is unavailable/i;

/**
 * The list's error as a short, plain sentence, or "" when there is nothing
 * the person needs to read. The host joins one "Folder: message" per folder
 * that could not be read with "; ".
 * @param {string | undefined} text
 */
export function plainError(text) {
	if (!text) return "";
	const parts = String(text)
		.split(/;\s+(?=[^;:]{1,80}:\s)/)
		.map((part) => part.trim())
		.filter((part) => part && !KEY_MISSING.test(part));
	if (!parts.length) return "";
	const places = parts
		.map((part) => part.match(/^([^:]{1,80}):\s/)?.[1]?.trim())
		.filter((name) => name && !/^[A-Z0-9_]+$/.test(name));
	const head = parts[0].match(/^([^:]{1,80}):\s/);
	const first = (
		head && !/^[A-Z0-9_]+$/.test(head[1].trim())
			? parts[0].slice(head[0].length)
			: parts[0]
	)
		.replace(CODE, "")
		.trim();
	const reason =
		first.length > 140 ? `${first.slice(0, 139).trimEnd()}…` : first;
	const where = places.length
		? ` in ${places.slice(0, 3).join(", ")}${places.length > 3 ? ` and ${places.length - 3} more` : ""}`
		: "";
	return `Some orchestrations${where} could not be read${reason ? `: ${reason.replace(/[.\s]+$/, "")}` : ""}.`;
}
