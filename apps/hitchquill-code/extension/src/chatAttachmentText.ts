/**
 * What a chat attached as context to another chat sends. An attachment is
 * pinned: it rides on every later turn of the chat it is attached to, so its
 * size is paid on every request there. A whole transcript made one attached
 * long chat cost more than the chat it was attached to.
 *
 * The chat's rolling summary says what happened; the newest messages say
 * where it stands. With no summary yet, only the newest messages are sent,
 * up to a fixed size.
 */

/** Newest messages kept after a summary. */
const RECENT_WITH_SUMMARY = 6;
const MESSAGE_CHARS = 800;
/** The most a chat with no summary sends (about 6K tokens). */
export const CHAT_ATTACHMENT_MAX_CHARS = 24_000;

export function chatAttachmentText(input: {
	summary?: string;
	history: Array<{ role: string; text: string }>;
}): string {
	const clip = (text: string, max: number) =>
		text.length > max ? `${text.slice(0, max)}…` : text;
	const line = (message: { role: string; text: string }, max: number) =>
		`${message.role}: ${clip(message.text, max)}`;
	const history = input.history.filter((message) => message.text.trim());
	const summary = input.summary?.trim();
	if (summary) {
		const recent = history
			.slice(-RECENT_WITH_SUMMARY)
			.map((message) => line(message, MESSAGE_CHARS));
		return recent.length
			? `${summary}\n\nMost recent messages:\n${recent.join("\n\n")}`
			: summary;
	}
	// No summary yet: the newest messages, newest kept first, up to the cap.
	const kept: string[] = [];
	let used = 0;
	for (const message of [...history].reverse()) {
		const text = line(message, 4_000);
		if (used + text.length > CHAT_ATTACHMENT_MAX_CHARS && kept.length) break;
		kept.unshift(text);
		used += text.length + 2;
	}
	const omitted = history.length - kept.length;
	return [
		...(omitted > 0
			? [`(${omitted} earlier message${omitted === 1 ? "" : "s"} not shown)`]
			: []),
		...kept,
	].join("\n\n");
}
