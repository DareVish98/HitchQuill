import type { Session } from "@hitchquill/protocol";

/** Message text kept in a listed session; the full transcript is `session/get`. */
export const LIST_MESSAGE_CHARS = 2_000;

/**
 * A session as the chat list needs it: titles, status, run history and a
 * preview of each message, without the transcript's bulk. A list of a hundred
 * chats used to carry every message in full, attached images and every
 * superseded compaction -- over 60 MB in a busy repository, which is what
 * the daemon ran out of memory writing out. Opening a chat still loads it
 * whole.
 */
/** A run without its per-call token records (which were most of the list's
 * size): its id, status, times and total usage are what a status view reads. */
function slimRun(run: Session["runs"][number]): Session["runs"][number] {
	const {
		primaryUsage: _primary,
		subagentUsages: _subagents,
		auxiliaryUsages: _auxiliary,
		contextUsage: _context,
		usage,
		...rest
	} = run;
	return {
		...rest,
		...(usage ? { usage: { ...usage, calls: undefined } } : {}),
	} as Session["runs"][number];
}

export function slimSessionForList(session: Session, tail?: number): Session {
	// A status view asks for the newest few messages only: a chat of 1,800
	// messages put megabytes in every list reply.
	let kept = tail ? session.messages.slice(-tail) : session.messages;
	// A long agent run is mostly steps: keep the person's latest message even
	// when it falls outside the tail, so "last asked" and previews still work.
	if (tail && !kept.some((message) => message.role === "user")) {
		const lastUser = [...session.messages]
			.reverse()
			.find((message) => message.role === "user");
		if (lastUser) kept = [lastUser, ...kept];
	}
	return {
		...session,
		messages: kept.map((message) => {
			const { images: _images, toolRequest: _toolRequest, ...rest } = message;
			return {
				...rest,
				content:
					message.content.length > LIST_MESSAGE_CHARS
						? `${message.content.slice(0, LIST_MESSAGE_CHARS)}…`
						: message.content,
			};
		}),
		// A status view (it asked for a tail) has no use for how each model call
		// was billed; the Usage dashboard asks for the whole list.
		...(tail
			? {
					runs: session.runs.map(slimRun),
					messageCount: session.messages.length,
				}
			: {}),
		compaction: undefined,
		compactions: [],
	};
}
