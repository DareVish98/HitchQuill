// The chat list's data rules, apart from the DOM: which chats go where, the
// order of the cities, folder trees and names. The list is HitchQuill Code's
// central chat list (media/launcher.js) with one city per repository.
import { chatPhase, isRunning, needsYou } from "@media/multi-chat-ui.mjs";

/** @typedef {{ key: string, name: string, accent: string, personal: boolean, folder: string, live: boolean, locked?: boolean, more: number, added?: boolean }} City */
/** @typedef {{ id: string, sessionId: string, title: string, city: string, folder: string, status: string, ask?: string, error?: string, needsAction?: boolean, activityAt: string, updatedAt: string, createdAt: string, parentSessionId?: string, sideChat?: boolean, folderId?: string, preview?: string, pendingApprovals?: number, dismissed?: boolean }} Chat */
/** @typedef {{ id: string, name: string, parentId?: string, city: string, pending?: boolean }} Folder */
/** @typedef {{ cities: City[], chats: Chat[], folders: Folder[], pinned: string[], archived?: string[], connection: string, detail?: string }} ListData */

export function parseTime(value) {
	if (typeof value === "number") return value;
	const parsed = Date.parse(value || "");
	return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** Newest activity first. @param {Chat} a @param {Chat} b */
export function byActivity(a, b) {
	return (
		(parseTime(b.activityAt) || 0) - (parseTime(a.activityAt) || 0) ||
		String(a.title).localeCompare(String(b.title))
	);
}

/**
 * The cities in list order: busiest and most recent first, Personal (no
 * project) last, as the central app's list orders the cities it has.
 * @param {City[]} cities @param {Chat[]} chats
 */
export function orderCities(cities, chats) {
	const rows = new Map();
	for (const chat of chats) {
		if (!rows.has(chat.city)) rows.set(chat.city, []);
		rows.get(chat.city).push(chat);
	}
	const latest = (list) =>
		Math.max(0, ...list.map((item) => parseTime(item.activityAt) || 0));
	return [...cities].sort((a, b) => {
		const ra = rows.get(a.key) || [];
		const rb = rows.get(b.key) || [];
		return (
			Number(b.personal) - Number(a.personal) ||
			Number(rb.some(isRunning)) - Number(ra.some(isRunning)) ||
			latest(rb) - latest(ra) ||
			String(a.name).localeCompare(String(b.name))
		);
	});
}

/** Chats waiting on you in a city: the badge on its heading. @param {Chat[]} chats */
export function waitingIn(chats, cityKey) {
	return chats.filter((chat) => chat.city === cityKey && needsYou(chat)).length;
}

/** Waiting, Running, Done, Failed. @param {Chat[]} chats */
export function statusGroups(chats) {
	const groups = { waiting: [], running: [], done: [], failed: [] };
	for (const item of chats) {
		if (needsYou(item) && chatPhase(item) !== "failed")
			groups.waiting.push(item);
		else if (chatPhase(item) === "failed") groups.failed.push(item);
		else if (isRunning(item)) groups.running.push(item);
		else groups.done.push(item);
	}
	return [
		["waiting", "Waiting", groups.waiting],
		["running", "Running", groups.running],
		["done", "Done", groups.done],
		["failed", "Failed", groups.failed],
	].filter(([, , list]) => list.length);
}

/**
 * Chats whose title, folder or city matches every word of the query.
 * @param {Chat[]} chats @param {string} query @param {(chat: Chat) => string} context
 */
export function searchChats(chats, query, context = () => "") {
	const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return [];
	return chats.filter((chat) => {
		const haystack = `${chat.title} ${context(chat)}`.toLocaleLowerCase();
		return words.every((word) => haystack.includes(word));
	});
}

/**
 * Forks and side chats nest under the chat they were made from, unless they
 * were filed into a folder of their own or wait on you. Returns the forks of
 * each parent and the set nested away.
 * @param {Chat[]} items @param {Set<Chat>} waiting
 */
export function nestForks(items, waiting) {
	const index = new Map();
	const byId = new Map(items.map((item) => [item.sessionId || item.id, item]));
	const nested = new Set();
	for (const item of items) {
		const parent = item.parentSessionId
			? byId.get(item.parentSessionId)
			: undefined;
		if (!parent || parent === item || item.folderId || waiting.has(item))
			continue;
		if (waiting.has(parent)) continue;
		// A cycle in saved parent links must not hide chats.
		let walk = parent;
		let looped = false;
		for (let hops = 0; walk && hops < 50; hops++) {
			if (walk === item) looped = true;
			walk = walk.parentSessionId ? byId.get(walk.parentSessionId) : undefined;
		}
		if (looped) continue;
		const key = parent.sessionId || parent.id;
		if (!index.has(key)) index.set(key, []);
		index.get(key).push(item);
		nested.add(item);
	}
	return { index, nested };
}

/** How deep a folder sits. @param {Folder | undefined} folder @param {Map<string, Folder>} byId */
export function folderDepth(folder, byId, seen = new Set()) {
	if (!folder?.parentId || seen.has(folder.id)) return 0;
	seen.add(folder.id);
	return 1 + folderDepth(byId.get(folder.parentId), byId, seen);
}

/** The default name for a new folder: "New folder", then "New folder 2"… @param {Folder[]} folders */
export function newFolderName(folders, city, parentId) {
	const taken = new Set(
		folders
			.filter(
				(folder) =>
					folder.city === city &&
					(folder.parentId || null) === (parentId || null),
			)
			.map((folder) => folder.name.trim().toLocaleLowerCase()),
	);
	let name = "New folder";
	for (let index = 2; taken.has(name.toLocaleLowerCase()); index++)
		name = `New folder ${index}`;
	return name;
}

/** The host's rule, checked as you type: sibling folders need distinct names. @param {Folder[]} folders */
export function folderNameError(folders, name, city, parentId, exceptId) {
	if (!name) return "A folder name is required.";
	if (name.length > 120) return "Folder names can be up to 120 characters.";
	const lower = name.toLocaleLowerCase();
	const clash = folders.some(
		(folder) =>
			folder.city === city &&
			folder.id !== exceptId &&
			(folder.parentId || null) === (parentId || null) &&
			folder.name.trim().toLocaleLowerCase() === lower,
	);
	return clash ? `A folder named “${name}” is already here.` : "";
}

/** A folder and everything inside it. @param {Folder[]} folders */
export function folderAndDescendants(folders, id) {
	const out = new Set([id]);
	for (let size = -1; size !== out.size; ) {
		size = out.size;
		for (const folder of folders)
			if (folder.parentId && out.has(folder.parentId)) out.add(folder.id);
	}
	return out;
}

/** Chats in a folder and its subfolders. @param {Folder[]} folders @param {Chat[]} chats */
export function countInFolder(folders, chats, id) {
	const ids = folderAndDescendants(folders, id);
	return chats.filter((chat) => chat.folderId && ids.has(chat.folderId)).length;
}

/** Folder rows for a "Move to folder" choice, indented by depth. @param {Folder[]} folders */
export function folderChoices(folders, city, except) {
	const mine = folders.filter((folder) => folder.city === city);
	const byId = new Map(mine.map((folder) => [folder.id, folder]));
	const out = [];
	const walk = (parentId, depth) => {
		for (const folder of mine
			.filter((item) => (item.parentId || undefined) === parentId)
			.sort((a, b) => a.name.localeCompare(b.name))) {
			if (folder.id !== except)
				out.push({ id: folder.id, label: folder.name, depth });
			walk(folder.id, depth + 1);
		}
	};
	walk(undefined, 0);
	// Folders whose parent is gone still show, at the top level.
	for (const folder of mine)
		if (
			folder.parentId &&
			!byId.has(folder.parentId) &&
			!out.some((item) => item.id === folder.id)
		)
			out.push({ id: folder.id, label: folder.name, depth: 0 });
	return out;
}

/** "Copy chat details for support": what helps without the conversation. @param {Chat} chat @param {City | undefined} city */
export function supportDetails(chat, city, version) {
	return [
		`Chat: ${chat.title}`,
		`Chat id: ${chat.id}`,
		`Project: ${city?.personal ? "No project (Personal)" : (city?.name ?? chat.city)}`,
		`Status: ${chat.status}${chat.error ? ` (${chat.error})` : ""}`,
		`Last activity: ${chat.activityAt || "unknown"}`,
		`App: HitchQuill ${version}`,
	].join("\n");
}

/** A file name for an exported chat. */
export function exportName(title) {
	const base =
		String(title || "chat")
			.replace(/[^\p{L}\p{N} _-]+/gu, "")
			.trim()
			.replace(/\s+/g, "-")
			.slice(0, 60) || "chat";
	return `${base}.md`;
}
