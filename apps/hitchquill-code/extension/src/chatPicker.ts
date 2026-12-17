/** A chat that can be attached to another as context. */
export interface ChatPick {
	id: string;
	title: string;
	updatedAt: string;
}

/**
 * The chats to offer when someone attaches one to a tile: the newest first,
 * never one in `exclude` (the tile's own chat under each id it has, and chats
 * already deleted) or a background worker (its session is not a conversation
 * anyone had).
 */
export function chatsToAttach(
	sessions: ReadonlyArray<{
		id: string;
		title: string;
		updatedAt: string;
	}>,
	exclude: ReadonlySet<string> = new Set(),
	limit = 50,
): ChatPick[] {
	return sessions
		.filter(
			(session) =>
				!exclude.has(session.id) && !session.id.startsWith("subagent:"),
		)
		.map((session) => ({
			id: session.id,
			title: session.title.trim() || "Untitled chat",
			updatedAt: session.updatedAt,
		}))
		.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
		.slice(0, limit);
}

/** "just now", "12 min ago", "3 h ago", "2 days ago", then the date. */
export function ageLabel(updatedAt: string, now = Date.now()): string {
	const then = Date.parse(updatedAt);
	if (!Number.isFinite(then)) return "";
	const minutes = Math.max(0, Math.round((now - then) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	const days = Math.round(hours / 24);
	if (days < 14) return `${days} day${days === 1 ? "" : "s"} ago`;
	return new Date(then).toISOString().slice(0, 10);
}
