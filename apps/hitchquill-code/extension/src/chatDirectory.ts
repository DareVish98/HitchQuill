import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { chatFolderPath, readChatFolders } from "./chatFolders";

/**
 * Business users have no project. Their chats come from every repository this
 * machine has run HitchQuill in, and their folders live in one fixed place of their
 * own, so a folder (and its sub-folders) can hold a chat from any repository.
 * Everything here is plain data and file access, so it can be tested without
 * the editor.
 */

/** The per-user store the business view keeps its chat folders in. */
export function businessFolderRoot(home: string = homedir()): string {
	return join(home, "HitchQuill");
}

/** Where a window files its chats into folders: the user's own store in the
 * business view, the repository's in the developer view. A developer with no
 * folder open (a "No project" chat in the central app) files into their home,
 * where an orchestration started there is kept, so it can be found again. */
export function chatFolderRoot(
	business: boolean,
	repoRoot: string | undefined,
	home: string = homedir(),
): string {
	return business ? businessFolderRoot(home) : (repoRoot ?? home);
}

/**
 * A developer who switches to the business view keeps the folders they had:
 * the first time, the repository's layout is copied into the business store.
 * An existing business store is never touched. Returns true when it copied.
 */
export function seedBusinessFolders(
	repoRoot: string | undefined,
	home: string = homedir(),
): boolean {
	if (!repoRoot) return false;
	const business = businessFolderRoot(home);
	if (repoRoot === business) return false;
	const target = chatFolderPath(business);
	if (existsSync(target)) return false;
	try {
		if (!readChatFolders(repoRoot).folders.length) return false;
		mkdirSync(dirname(target), { recursive: true });
		copyFileSync(chatFolderPath(repoRoot), target);
		return true;
	} catch {
		return false;
	}
}

export interface ChatSummary {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	isRunning: boolean;
}

/** The other places chats may live: every known root except this window's own. */
export function otherChatRoots(
	roots: readonly string[],
	own: string | undefined,
): string[] {
	return [...new Set(roots)].filter((root) => root && root !== own);
}

/** What the host remembers about a chat that belongs to another repository. */
export interface ForeignChat extends ChatSummary {
	root: string;
	/** The central app's city it belongs to, and the approvals it waits on. */
	city?: string;
	waiting?: number;
	/** The folder of its own city it was filed in. */
	cityFolderId?: string;
}

/**
 * Chats from other repositories, merged with this window's own. A chat the
 * window already knows (by id) is never listed twice, and a repository that
 * could not be read (undefined) contributes nothing rather than hiding the rest.
 */
export function mergeForeignChats(
	known: ReadonlySet<string>,
	perRoot: ReadonlyMap<string, readonly ChatSummary[] | undefined>,
): ForeignChat[] {
	const out: ForeignChat[] = [];
	const seen = new Set(known);
	for (const [root, summaries] of perRoot)
		for (const summary of summaries ?? []) {
			if (seen.has(summary.id)) continue;
			seen.add(summary.id);
			out.push({ ...summary, root });
		}
	return out;
}

/** A launcher row for a chat from another repository. */
export function foreignChatRow(chat: ForeignChat, folderId?: string) {
	return {
		id: chat.id,
		sessionId: chat.id,
		activityAt: chat.updatedAt,
		createdAt: chat.createdAt,
		folderId,
		title: chat.title,
		status: chat.waiting
			? "waiting_approval"
			: chat.isRunning
				? "running"
				: "idle",
		...(chat.city ? { city: chat.city } : {}),
		...(chat.cityFolderId ? { cityFolderId: chat.cityFolderId } : {}),
		...(chat.waiting ? { pendingApprovals: chat.waiting } : {}),
		mode: undefined,
		model: undefined,
		preview: "",
		open: false,
		inWorkspace: false,
		foreign: true,
	};
}
