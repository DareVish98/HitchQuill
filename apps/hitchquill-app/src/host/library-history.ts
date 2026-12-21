/**
 * Library → Chats: every chat of the home folder, newest first, in the
 * folders the person filed them in (the same `.hitchquill/chat-folders.json`
 * HitchQuill Code keeps), with search, rename, fork, resume, export, delete
 * and drag-to-folder.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import type { Session } from "@hitchquill/protocol";
import {
	type ChatFolder,
	createChatFolder,
	deleteChatFolder,
	moveChatFolder,
	moveChatSession,
	readChatFolders,
	renameChatFolder,
} from "@shell/chatFolders";
import { id, oneOf, optionalId, optionalText, text } from "./check.js";
import {
	errorText,
	failed,
	homeClient,
	homeFolder,
	ok,
	type Reply,
	redraw,
} from "./library-common.js";
import { type Handlers, type HostContext, handler } from "./types.js";

export type ConversationSnapshot = {
	kind: "folder" | "session";
	id: string;
	title: string;
	updatedAt?: string;
	messages?: number;
	model?: string;
	mode?: string;
	sideChat?: boolean;
	fork?: boolean;
	interrupted?: boolean;
	children: ConversationSnapshot[];
};

/** What the search box holds; the shell keeps it in its tree too. */
let query = "";

type Summary = Pick<
	Session,
	| "id"
	| "title"
	| "updatedAt"
	| "parentSessionId"
	| "sideChat"
	| "activeModel"
	| "activeMode"
	| "messageCount"
> & {
	messages?: unknown[];
	runs?: Array<{ status?: string }>;
};

/** The chats as a tree: forks under the chat they came from, and the chats a
 * person filed in folders under those folders (folders first). */
export function conversationForest(
	sessions: Summary[],
	layout?: {
		folders: ChatFolder[];
		membership: Record<string, string>;
	},
): ConversationSnapshot[] {
	const byId = new Map<string, ConversationSnapshot>();
	for (const session of sessions)
		byId.set(session.id, {
			kind: "session",
			id: session.id,
			title: session.title?.trim() || "New conversation",
			updatedAt: session.updatedAt,
			messages: session.messageCount ?? session.messages?.length ?? 0,
			...(session.activeModel ? { model: session.activeModel } : {}),
			...(session.activeMode ? { mode: session.activeMode } : {}),
			sideChat: Boolean(session.sideChat),
			fork: Boolean(session.parentSessionId),
			interrupted: (session.runs ?? []).some(
				(run) => run.status === "interrupted",
			),
			children: [],
		});
	const parentOf = new Map(
		sessions.map((session) => [session.id, session.parentSessionId]),
	);
	/** A chat whose forks lead back to itself (a damaged store) would hang
	 * under nothing; it is shown at the top instead. */
	const loops = (id: string) => {
		const seen = new Set([id]);
		for (let at = parentOf.get(id); at && byId.has(at); at = parentOf.get(at)) {
			if (seen.has(at)) return true;
			seen.add(at);
		}
		return false;
	};
	const roots: ConversationSnapshot[] = [];
	for (const session of sessions) {
		const node = byId.get(session.id) as ConversationSnapshot;
		const parent =
			session.parentSessionId && !loops(session.id)
				? byId.get(session.parentSessionId)
				: undefined;
		(parent?.children ?? roots).push(node);
	}
	const newest = (items: ConversationSnapshot[]) => {
		items.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
		for (const item of items) newest(item.children);
	};
	newest(roots);
	if (!layout) return roots;
	const folders = new Map(
		layout.folders.map((folder) => [
			folder.id,
			{
				kind: "folder" as const,
				id: folder.id,
				title: folder.name,
				children: [] as ConversationSnapshot[],
				parentId: folder.parentId,
			},
		]),
	);
	const top: ConversationSnapshot[] = [];
	for (const folder of folders.values()) {
		// A cycle in a damaged file shows the folder at the top instead.
		let ancestor = folder.parentId ? folders.get(folder.parentId) : undefined;
		const seen = new Set([folder.id]);
		while (ancestor && !seen.has(ancestor.id)) {
			seen.add(ancestor.id);
			ancestor = ancestor.parentId ? folders.get(ancestor.parentId) : undefined;
		}
		const parent = folder.parentId ? folders.get(folder.parentId) : undefined;
		(ancestor || !parent ? top : parent.children).push(folder);
	}
	const place = (nodes: ConversationSnapshot[]): ConversationSnapshot[] =>
		nodes.filter((node) => {
			node.children = place(node.children);
			const folder = folders.get(layout.membership[node.id] ?? "");
			if (!folder) return true;
			folder.children.push(node);
			return false;
		});
	const loose = place(roots);
	const plain = (node: ConversationSnapshot & { parentId?: string }) => {
		const { parentId: _parentId, ...rest } = node;
		rest.children = rest.children.map(plain);
		return rest;
	};
	return [...top, ...loose].map(plain);
}

export async function historyData(context: HostContext) {
	const client = await homeClient(context);
	const root = await homeFolder(context);
	const sessions = (
		query
			? await client.searchSessions({ query, limit: 1000 })
			: await client.listSessions({ messageTail: 1, limit: 1000 })
	) as Summary[];
	let layout: ReturnType<typeof readChatFolders> | undefined;
	try {
		layout = readChatFolders(root);
	} catch {
		layout = undefined;
	}
	return {
		roots: conversationForest(sessions, layout),
		query,
		foldersAvailable: Boolean(layout),
	};
}

/** A file name for an exported chat. */
export function exportName(title: string, at = new Date()): string {
	const safe =
		title
			.replace(/[^\p{L}\p{N} _-]+/gu, " ")
			.trim()
			.replace(/\s+/g, " ")
			.slice(0, 80) || "Chat";
	return `${safe} ${at.toISOString().slice(0, 10)}.md`;
}

/** Drains a resumed run so it keeps going while nobody watches it here. */
function drain(events: AsyncIterable<unknown>): void {
	void (async () => {
		try {
			for await (const _event of events) {
				// The chat's own view follows it.
			}
		} catch {
			// The chat shows how it ended.
		}
	})();
}

const sessionId = (input: Record<string, unknown>) => id(input.id, "id");

async function withClient<T>(
	context: HostContext,
	run: (client: HitchQuillClient, root: string) => Promise<T>,
): Promise<T> {
	return run(await homeClient(context), await homeFolder(context));
}

export const historyHandlers: Handlers = {
	"library.searchHistory": handler(
		(input) => ({ query: optionalText(input.query, "query", 500) ?? "" }),
		({ query: next }): Reply => {
			query = next.trim();
			return redraw("history");
		},
	),
	"library.renameConversation": handler(
		(input) => ({
			id: sessionId(input),
			title: text(input.title, "title", { max: 200 }).trim(),
		}),
		({ id: sessionId, title }, context) =>
			withClient(context, async (client) => {
				await client.renameSession({ sessionId, title });
				return redraw("history");
			}),
	),
	"library.forkConversation": handler(
		(input) => ({ id: sessionId(input) }),
		({ id: sessionId }, context) =>
			withClient(context, async (client): Promise<Reply> => {
				const fork = await client.forkSession({ sessionId });
				return {
					refresh: ["history"],
					open: { route: "workspace", arg: { sessionId: fork.id } },
				};
			}),
	),
	"library.resumeConversation": handler(
		(input) => ({ id: sessionId(input) }),
		({ id: sessionId }, context) =>
			withClient(context, async (client): Promise<Reply> => {
				const handle = await client.resumeSession({
					sessionId,
					intent: "resume",
				});
				drain(handle.events);
				return {
					refresh: ["history", "activity"],
					open: { route: "workspace", arg: { sessionId } },
				};
			}),
	),
	"library.exportConversation": handler(
		(input) => ({ id: sessionId(input) }),
		({ id: sessionId }, context) =>
			withClient(context, async (client) => {
				const [session, exported] = await Promise.all([
					client.getSession(sessionId),
					client.exportSession({ sessionId, format: "markdown" }),
				]);
				const folder = join(homedir(), "Downloads");
				await mkdir(folder, { recursive: true });
				const file = join(folder, exportName(session?.title ?? "Chat"));
				await writeFile(file, exported.content, "utf8");
				await context.openExternal(file);
				return ok(
					`Saved to Downloads as “${exportName(session?.title ?? "Chat")}”.`,
				);
			}),
	),
	"library.deleteConversation": handler(
		(input) => ({ id: sessionId(input) }),
		({ id: sessionId }, context) =>
			withClient(context, async (client) => {
				const { deleted } = await client.deleteSession({
					sessionId,
					includeChildren: true,
				});
				return deleted
					? ok(deleted > 1 ? `Deleted ${deleted} chats.` : "Chat deleted.", [
							"history",
						])
					: failed("That chat was already gone.", ["history"]);
			}),
	),
	"library.moveConversationToRoot": handler(
		(input) => ({ id: sessionId(input) }),
		({ id: sessionId }, context) =>
			withClient(context, async (_client, root) => {
				moveChatSession(root, sessionId, undefined);
				return redraw("history");
			}),
	),
	"library.moveConversation": handler(
		(input) => ({
			id: id(input.id, "id"),
			kind: oneOf(input.kind, "kind", ["folder", "session"] as const),
			target:
				input.target === "" ? undefined : optionalId(input.target, "target"),
		}),
		({ id: item, kind, target }, context) =>
			withClient(context, async (_client, root) => {
				try {
					if (kind === "folder") moveChatFolder(root, item, target);
					else moveChatSession(root, item, target);
				} catch (error) {
					return failed(`Cannot move that: ${errorText(error)}`, ["history"]);
				}
				return redraw("history");
			}),
	),
	"library.newFolder": handler(
		(input) => ({
			parent: optionalId(input.id, "id"),
			name: text(input.name, "name", { max: 120 }).trim(),
		}),
		({ parent, name }, context) =>
			withClient(context, async (_client, root) => {
				createChatFolder(root, name, parent);
				return redraw("history");
			}),
	),
	"library.renameFolder": handler(
		(input) => ({
			id: id(input.id, "id"),
			name: text(input.name, "name", { max: 120 }).trim(),
		}),
		({ id: folder, name }, context) =>
			withClient(context, async (_client, root) => {
				renameChatFolder(root, folder, name);
				return redraw("history");
			}),
	),
	"library.deleteFolder": handler(
		(input) => ({ id: id(input.id, "id") }),
		({ id: folder }, context) =>
			withClient(context, async (_client, root) => {
				deleteChatFolder(root, folder);
				return redraw("history");
			}),
	),
};
