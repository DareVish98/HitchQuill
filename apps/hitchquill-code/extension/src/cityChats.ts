/**
 * Chats of every city for the Workspace chat list, in one central app: this
 * window's own chats come from its chat manager as before; every other
 * city's are read from its daemon when one runs, or from its session file
 * when not. Only titles, times and states are kept (never messages).
 */

/** A chat as a daemon or a session file gives it. */
export type ChatSummaryLike = {
	id: string;
	title?: string;
	createdAt?: string;
	updatedAt?: string;
	isRunning?: boolean;
	parentSessionId?: string;
	sideChat?: boolean;
};

export type CityChatRow = {
	sessionId: string;
	title: string;
	/** Last activity, in milliseconds. */
	activityAt: number;
	running: boolean;
	/** Approvals it is waiting on. */
	waiting: number;
	/** The folder whose daemon holds it. */
	root: string;
	/** A fork of another chat of this city (shown under it in the chat). */
	fork?: boolean;
	/** The city's own chat folder it was filed in. */
	folderId?: string;
};

/** A chat folder of a city, as its own window lists it. */
export type CityFolder = { id: string; name: string; parentId?: string };

export type CityChats = {
	key: string;
	name: string;
	accent: string;
	/** The folder new chats of this city start in. */
	primary: string;
	personal: boolean;
	/** Whether its HitchQuill runs now (otherwise rows come from the last save). */
	live: boolean;
	chats: CityChatRow[];
	/** Chats past the ones listed. */
	more: number;
	/** Its chats are encrypted at rest and its HitchQuill is not running. */
	locked?: boolean;
	/** Its chat folders (orchestrations live on their own page). */
	folders?: CityFolder[];
};

/** Chats listed per city; the rest open from the city's own list. */
export const CITY_CHAT_LIMIT = 5000;

/**
 * One city's rows from the chats of each of its folders: orchestration steps
 * stay inside their orchestration, the newest come first, each chat once.
 */
export function cityRows(
	folders: Array<{
		root: string;
		chats: readonly ChatSummaryLike[];
		waitingBySession?: ReadonlyMap<string, number>;
		/** Which of its folders each chat is filed in. */
		membership?: Readonly<Record<string, string>>;
	}>,
	limit = CITY_CHAT_LIMIT,
): { chats: CityChatRow[]; more: number } {
	const seen = new Set<string>();
	const rows: CityChatRow[] = [];
	for (const folder of folders)
		for (const chat of folder.chats) {
			if (!chat.id || seen.has(chat.id)) continue;
			// A step of an orchestration lives in its orchestration's own view.
			if (chat.parentSessionId && chat.sideChat !== true) continue;
			seen.add(chat.id);
			const at =
				Date.parse(chat.updatedAt ?? "") || Date.parse(chat.createdAt ?? "");
			rows.push({
				sessionId: chat.id,
				title: chat.title?.trim() || "New chat",
				activityAt: Number.isFinite(at) ? at : 0,
				running: chat.isRunning === true,
				waiting: folder.waitingBySession?.get(chat.id) ?? 0,
				root: folder.root,
				...(chat.parentSessionId ? { fork: true } : {}),
				...(folder.membership?.[chat.id]
					? { folderId: folder.membership[chat.id] }
					: {}),
			});
		}
	// Waiting and running chats first, then the newest.
	rows.sort(
		(a, b) =>
			Number(b.waiting > 0) - Number(a.waiting > 0) ||
			Number(b.running) - Number(a.running) ||
			b.activityAt - a.activityAt,
	);
	return {
		chats: rows.slice(0, limit),
		more: Math.max(0, rows.length - limit),
	};
}

/** A city's chat folders, from each of its folders' layouts: each folder
 * once, orchestration folders left out (they have a page of their own). */
export function cityFolders(
	layouts: ReadonlyArray<{
		folders: ReadonlyArray<{
			id: string;
			name: string;
			parentId?: string;
			kind?: string;
		}>;
	}>,
): CityFolder[] {
	const seen = new Set<string>();
	const out: CityFolder[] = [];
	for (const layout of layouts)
		for (const folder of layout.folders) {
			if (folder.kind === "orchestration" || seen.has(folder.id)) continue;
			seen.add(folder.id);
			out.push({
				id: folder.id,
				name: folder.name,
				...(folder.parentId ? { parentId: folder.parentId } : {}),
			});
		}
	return out;
}

/** Approvals per chat, from a daemon's pending list. */
export function waitingBySession(
	approvals: ReadonlyArray<{ sessionId: string }>,
): Map<string, number> {
	const counts = new Map<string, number>();
	for (const item of approvals)
		counts.set(item.sessionId, (counts.get(item.sessionId) ?? 0) + 1);
	return counts;
}
