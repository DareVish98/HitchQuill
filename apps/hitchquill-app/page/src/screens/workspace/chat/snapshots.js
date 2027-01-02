// The last answer to chat.open for each chat opened in this window, kept in
// memory only: opening a chat again draws its conversation from here at once
// while the fresh answer is read (view.js open()). What can change without a
// new message (a run going, approvals waiting, the cost) is never taken from
// here; it waits for the fresh answer.

const MAX = 30;

/** @type {Map<string, any>} */
const kept = new Map();

/** @param {string | undefined} folder @param {string} sessionId */
export function snapshotKey(folder, sessionId) {
	return `${folder ?? ""}\n${sessionId}`;
}

/** @param {string} key */
export function snapshotOf(key) {
	const chat = kept.get(key);
	if (!chat) return undefined;
	// The latest used stays longest.
	kept.delete(key);
	kept.set(key, chat);
	return chat;
}

/** @param {string} key @param {any} chat */
export function keepSnapshot(key, chat) {
	kept.delete(key);
	if (!chat || chat.readOnly) return;
	kept.set(key, chat);
	while (kept.size > MAX)
		kept.delete(/** @type {string} */ (kept.keys().next().value));
}

/** @param {string} key */
export function dropSnapshot(key) {
	kept.delete(key);
}

/** What a snapshot draws: its messages, tasks, compactions and how
 * each turn ended. Two answers
 * with the same history draw the same conversation. @param {any} chat */
export function historyText(chat) {
	return JSON.stringify([
		chat?.title ?? "",
		chat?.hasOlder ? 1 : 0,
		chat?.messages ?? [],
		chat?.tasks ?? [],
		chat?.compactions ?? [],
		(chat?.runs ?? []).map((run) => [run.id, run.status, run.error ?? ""]),
	]);
}

/** Whether the fresh answer needs no redraw of what a snapshot drew: the
 * same history and no run going in either.
 * @param {any} snapshot @param {any} fresh */
export function sameHistory(snapshot, fresh) {
	if (!snapshot || !fresh) return false;
	if (snapshot.activeRunId || fresh.activeRunId) return false;
	return historyText(snapshot) === historyText(fresh);
}

/** For tests. */
export function clearSnapshots() {
	kept.clear();
}
