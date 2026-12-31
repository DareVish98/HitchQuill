// Made-up data for the workspace screen's requests: four projects and
// Personal, chats in each (waiting on you, running, failed, a fork), folders
// in Personal, a pinned chat, a project whose HitchQuill is not running and
// one that is locked. The chats join chat.js's list, so they open. (The
// preview's chat.create takes no folder, so a new chat lands in Personal.)
import { cityLook } from "@shell/cityIdentity";
import { ago } from "./bus.js";
import { chats } from "./chat.js";

const HOME = "/Users/you";
const look = (key, purpose) =>
	cityLook(key, purpose ? { purpose, traits: [purpose] } : undefined).palette
		.accent;

const cities = [
	{
		key: "personal",
		name: "Personal",
		accent: look("personal"),
		personal: true,
		folder: HOME,
		live: true,
		more: 0,
	},
	{
		key: "git:example.com/demo/storefront",
		name: "Storefront",
		accent: look("git:example.com/demo/storefront", "frontend"),
		personal: false,
		folder: `${HOME}/src/storefront`,
		live: true,
		more: 0,
	},
	{
		key: "git:example.com/demo/studio",
		name: "Studio",
		accent: look("git:example.com/demo/studio", "ai"),
		personal: false,
		folder: `${HOME}/src/studio`,
		live: true,
		more: 0,
	},
	{
		key: "git:example.com/demo/harbour",
		name: "Harbour",
		accent: look("git:example.com/demo/harbour", "data"),
		personal: false,
		folder: `${HOME}/src/harbour`,
		live: false,
		more: 0,
	},
	{
		key: "git:example.com/demo/control",
		name: "Control",
		accent: look("git:example.com/demo/control", "infra"),
		personal: false,
		folder: `${HOME}/src/control`,
		live: false,
		locked: true,
		more: 0,
		added: true,
	},
];

const message = (role, content) => ({
	id: crypto.randomUUID(),
	role,
	content,
	createdAt: ago(5),
});

/** Where each chat lives and what it is doing, by id. */
const place = new Map([
	["chat-release", { city: "git:example.com/demo/storefront" }],
	["chat-flaky", { city: "git:example.com/demo/storefront" }],
	["chat-onboarding", { city: "personal", folderId: "f-planning" }],
]);

function add(id, title, minutes, city, extra = {}, text = "") {
	chats.push({
		id,
		title,
		createdAt: ago(minutes + 30),
		updatedAt: ago(minutes),
		messages: text
			? [message("user", title), message("assistant", text)]
			: [message("user", title)],
	});
	place.set(id, { city, ...extra });
}

const STUDIO = "git:example.com/demo/studio";
const HARBOUR = "git:example.com/demo/harbour";
const STOREFRONT = "git:example.com/demo/storefront";

add(
	"p-offsite",
	"Plan the team offsite",
	90,
	"personal",
	{ folderId: "f-planning" },
	"Three venues fit the dates; the lake house is the cheapest.",
);
add(
	"p-reading",
	"Summarise the reading list",
	60 * 30,
	"personal",
	{},
	"Five books, two worth reading first.",
);
// Headquarters' sample chats (headquarters.js) are filed here too.
place.set("c-campaign", {
	city: "personal",
	folderId: "f-q3",
	status: "running",
});
place.set("c-newsletter", {
	city: "personal",
	status: "waiting_approval",
	ask: "Approve: npm run build-preview",
});
place.set("c-pricing", { city: "personal", status: "completed" });
place.set("c-research", {
	city: "personal",
	folderId: "f-marketing",
	status: "completed",
});
place.set("c-digest", { city: "personal", status: "completed" });
place.set("c-links", { city: STOREFRONT });
// An orchestration's parent lives on the Orchestrations screen.
place.set("o-launch", { city: "personal", hidden: true });
add(
	"p-q3-fork",
	"Q3 summary, shorter",
	10,
	"personal",
	{ parentSessionId: "c-campaign" },
	"One paragraph and a table.",
);
add(
	"s-colours",
	"Check which pages use the old colours",
	3,
	STUDIO,
	{ status: "running" },
	"Reading the stylesheets…",
);
add(
	"s-buttons",
	"Tidy the button sizes",
	60 * 5,
	STUDIO,
	{},
	"Three sizes left, down from seven.",
);
add("s-notes", "Write the release notes for the new kit", 60 * 26, STUDIO);
add("s-icons", "Swap the icon set", 60 * 40, STUDIO);
add("s-spacing", "Even out the card spacing", 60 * 50, STUDIO);
add("s-dark", "Fix contrast in dark mode", 60 * 70, STUDIO);
add("h-nightly", "Why the nightly load ran slow", 20, HARBOUR, {
	status: "waiting_approval",
	ask: "Approve: psql -f explain.sql",
});
add("h-empty", "Add a check for empty files", 60 * 30, HARBOUR, {
	status: "failed",
	error: "The model could not be reached",
	needsAction: true,
});
add("st-cart", "Fix the cart total rounding", 45, STOREFRONT, {
	folder: `${HOME}/src/storefront-cart`,
});

let folders = [
	{ id: "f-planning", name: "Planning", city: "personal" },
	{ id: "f-marketing", name: "Marketing", city: "personal" },
	{ id: "f-q3", name: "Q3", parentId: "f-marketing", city: "personal" },
];
let pinned = ["c-campaign"];
const dismissed = new Set();

function rows() {
	return chats.flatMap((chat) => {
		let where = place.get(chat.id);
		if (!where) {
			where = { city: "personal" };
			place.set(chat.id, where);
		}
		if (where.hidden) return [];
		const city = cities.find((item) => item.key === where.city) ?? cities[0];
		return {
			id: chat.id,
			sessionId: chat.id,
			title: chat.title || "New chat",
			city: city.key,
			folder: where.folder ?? city.folder,
			status: where.status ?? "idle",
			...(where.ask ? { ask: where.ask } : {}),
			...(where.error ? { error: where.error } : {}),
			...(where.needsAction && !dismissed.has(chat.id)
				? { needsAction: true }
				: {}),
			activityAt: chat.updatedAt,
			updatedAt: chat.updatedAt,
			createdAt: chat.createdAt,
			...(where.parentSessionId
				? { parentSessionId: where.parentSessionId }
				: {}),
			...(where.folderId ? { folderId: where.folderId } : {}),
			...(where.status === "waiting_approval" ? { pendingApprovals: 1 } : {}),
			preview: String(chat.messages.at(-1)?.content ?? "").slice(0, 160),
		};
	});
}

const clash = (name, city, parentId, except) =>
	folders.some(
		(folder) =>
			folder.city === city &&
			folder.id !== except &&
			(folder.parentId || undefined) === (parentId || undefined) &&
			folder.name.toLowerCase() === name.trim().toLowerCase(),
	)
		? `A folder named “${name.trim()}” is already here.`
		: undefined;

/** Old chats out of the list, enough that Archived scrolls on its own. */
const archivedRows = () => {
	const [first] = rows();
	if (!first) return [];
	return Array.from({ length: 40 }, (_, index) => ({
		...structuredClone(first),
		id: `archived-${index + 1}`,
		title: `Old chat ${index + 1}`,
		status: "idle",
		updatedAt: new Date(Date.now() - (index + 2) * 86_400_000).toISOString(),
	}));
};

export const workspaceHandlers = {
	"workspace.list": () => {
		const old = archivedRows();
		return {
			cities: cities.map((city) => ({ ...city })),
			chats: [...rows(), ...old],
			folders: folders.map((folder) => ({ ...folder })),
			pinned: [...pinned],
			archived: old.map((chat) => chat.id),
			connection: "connected",
		};
	},
	"workspace.rename": ({ sessionId, title }) => {
		const chat = chats.find((item) => item.id === sessionId);
		if (!chat) throw new Error("That chat is gone");
		chat.title = title.trim();
		return { title: chat.title };
	},
	"workspace.delete": ({ sessionId }) => {
		for (let index = chats.length - 1; index >= 0; index--) {
			const chat = chats[index];
			if (
				chat.id === sessionId ||
				place.get(chat.id)?.parentSessionId === sessionId
			)
				chats.splice(index, 1);
		}
		pinned = pinned.filter((id) => id !== sessionId);
		return { deleted: 1 };
	},
	"workspace.fork": ({ sessionId }) => {
		const from = chats.find((item) => item.id === sessionId);
		if (!from) throw new Error("That chat is gone");
		const id = `fork-${crypto.randomUUID().slice(0, 6)}`;
		chats.push({
			...structuredClone(from),
			id,
			title: `${from.title} (fork)`,
			updatedAt: new Date().toISOString(),
		});
		const where = place.get(sessionId) ?? { city: "personal" };
		place.set(id, { city: where.city, parentSessionId: sessionId });
		return { sessionId: id, title: `${from.title} (fork)` };
	},
	"workspace.export": ({ sessionId }) => {
		const chat = chats.find((item) => item.id === sessionId);
		return {
			content: `# ${chat?.title ?? "Chat"}\n\n${(chat?.messages ?? [])
				.map((item) => `**${item.role}:** ${item.content}`)
				.join("\n\n")}\n`,
		};
	},
	"workspace.summary": ({ sessionId }) => {
		const chat = chats.find((item) => item.id === sessionId);
		return {
			title: chat?.title ?? "",
			summary:
				sessionId === "c-campaign"
					? "Summarising Q3 campaign results by region. West has the lowest cost per conversion; September is checked against the weekly export next."
					: "",
		};
	},
	"workspace.pin": ({ sessionId, pinned: on }) => {
		pinned = pinned.filter((id) => id !== sessionId);
		if (on) pinned.unshift(sessionId);
		return { pinned: [...pinned] };
	},
	"workspace.dismissFailure": ({ sessionIds }) => {
		for (const id of sessionIds) dismissed.add(id);
		return { ok: true };
	},
	"workspace.createFolder": ({ city, name, parentId }) => {
		const problem = clash(name, city, parentId);
		if (problem) return { error: problem };
		const folder = {
			id: `f-${crypto.randomUUID().slice(0, 8)}`,
			name: name.trim(),
			city,
			...(parentId ? { parentId } : {}),
		};
		folders.push(folder);
		return { folder };
	},
	"workspace.renameFolder": ({ city, folderId, name }) => {
		const folder = folders.find((item) => item.id === folderId);
		if (!folder) return { error: "That folder is gone." };
		const problem = clash(name, city, folder.parentId, folderId);
		if (problem) return { error: problem };
		folder.name = name.trim();
		return { ok: true };
	},
	"workspace.deleteFolder": ({ folderId }) => {
		const gone = new Set([folderId]);
		for (let size = -1; size !== gone.size; ) {
			size = gone.size;
			for (const folder of folders)
				if (folder.parentId && gone.has(folder.parentId)) gone.add(folder.id);
		}
		folders = folders.filter((folder) => !gone.has(folder.id));
		for (const where of place.values())
			if (where.folderId && gone.has(where.folderId)) delete where.folderId;
		return { ok: true };
	},
	"workspace.moveFolder": ({ folderId, parentId }) => {
		for (
			let at = parentId;
			at;
			at = folders.find((folder) => folder.id === at)?.parentId
		)
			if (at === folderId)
				return {
					error: "A folder cannot be moved into itself or one of its children.",
				};
		const folder = folders.find((item) => item.id === folderId);
		if (folder) {
			if (parentId) folder.parentId = parentId;
			else delete folder.parentId;
		}
		return { ok: true };
	},
	"workspace.moveChats": ({ city, sessionIds, folderId }) => {
		let moved = 0;
		for (const id of sessionIds) {
			if (!place.has(id) && chats.some((chat) => chat.id === id))
				place.set(id, { city: "personal" });
			const where = place.get(id);
			if (!where || where.city !== city) continue;
			if (folderId) where.folderId = folderId;
			else delete where.folderId;
			moved++;
		}
		return { moved, skipped: sessionIds.length - moved };
	},
	"workspace.restartDaemon": () => ({ ok: true }),
	"workspace.addFolder": () => {
		if (cities.some((city) => city.key === "git:example.com/demo/docs"))
			return { added: false };
		cities.push({
			key: "git:example.com/demo/docs",
			name: "Docs",
			accent: look("git:example.com/demo/docs", "docs"),
			personal: false,
			folder: `${HOME}/src/docs`,
			live: false,
			more: 0,
			added: true,
		});
		return { added: true };
	},
	"workspace.removeFolder": ({ city }) => {
		const index = cities.findIndex((item) => item.key === city);
		if (index < 0 || !cities[index].added)
			return {
				removed: false,
				reason: "HitchQuill found this project on its own, so it stays.",
			};
		cities.splice(index, 1);
		return { removed: true };
	},
	"workspace.reveal": () => ({ ok: true }),
};
