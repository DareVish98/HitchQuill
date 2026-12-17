import type { DraftMessage } from "./draftStore";

// A send belongs to its chat, including while its editor tab is closed.
// Keep the latest queued dispatch so a replacement view can wait for the
// durable result before restoring the conversation.
const dispatches = new WeakMap<object, Map<string, Promise<void>>>();

export function trackPromptDispatch(
	daemon: object,
	sessionId: string,
	dispatch: Promise<void>,
): void {
	let pending = dispatches.get(daemon);
	if (!pending) {
		pending = new Map();
		dispatches.set(daemon, pending);
	}
	pending.set(sessionId, dispatch);
	const settled = () => {
		if (pending.get(sessionId) === dispatch) pending.delete(sessionId);
	};
	void dispatch.then(settled, settled);
}

export function pendingPromptDispatch(
	daemon: object,
	sessionId: string,
): Promise<void> | undefined {
	return dispatches.get(daemon)?.get(sessionId);
}

/** Daemon history cannot contain a prompt it refused before creating a run.
 * Keep those local rows on replay, unless the daemon did accept the message
 * and only its acknowledgement was lost. */
export function unsentDraftMessages(
	history: readonly DraftMessage[],
	acceptedIds: ReadonlySet<string>,
): DraftMessage[] {
	return history.filter(
		(item) =>
			item.dispatchFailed &&
			!acceptedIds.has(item.dispatchMessageId ?? item.id),
	);
}
