/**
 * How long a running cloud task has gone without saying anything, for the
 * Review panel. A task whose model request was accepted and never answered
 * keeps its place in the list as "Running" with nothing to say for why; this
 * lets the row say so once it has been quiet long enough to matter.
 */

/** A running task quiet for this many minutes is called out. */
export const QUIET_MINUTES = 5;

/**
 * Whole minutes of silence, or 0 when the task is not running, is being
 * cancelled, has not been quiet for QUIET_MINUTES yet, or has no usable time.
 */
export function quietMinutes(task, now = Date.now()) {
	if (!task?.live || task.cancelling) return 0;
	const last = Date.parse(
		task.activity?.at(-1)?.at || task.updatedAt || task.createdAt || "",
	);
	if (!Number.isFinite(last)) return 0;
	const minutes = Math.floor((now - last) / 60_000);
	return minutes >= QUIET_MINUTES ? minutes : 0;
}

/**
 * What the Cloud tab says when the server could not be reached the last time it
 * was asked: its list is from then, not from now.
 */
export function offlineLine(since, now = Date.now()) {
	const at = Date.parse(since ?? "");
	const minutes = Number.isFinite(at)
		? Math.max(0, Math.floor((now - at) / 60_000))
		: 0;
	return minutes >= 1
		? `Can't reach the HitchQuill server. This list is from ${minutes} min ago; it keeps trying.`
		: "Can't reach the HitchQuill server. This list may be out of date; it keeps trying.";
}

/** "No activity for 8 min" for the row's subtitle. */
export function quietLine(minutes) {
	return `No activity for ${minutes} min`;
}

/** "7 sub-agents · 5 waiting for approval · 2 running": whether a quiet task is
 * waiting on its helpers, and on what. Nothing when it has none. */
export function subAgentLine(subAgents) {
	const started = Number(subAgents?.started ?? 0);
	if (started <= 0) return "";
	const running = Number(subAgents?.running ?? 0);
	const waiting = Math.min(running, Number(subAgents?.waiting ?? 0));
	const parts = [`${started} sub-agent${started === 1 ? "" : "s"}`];
	if (waiting > 0) parts.push(`${waiting} waiting for approval`);
	if (running - waiting > 0) parts.push(`${running - waiting} running`);
	if (running === 0) parts.push("all finished");
	return parts.join(" · ");
}

/** What a quiet task's warning says: when its sub-agents are the ones waiting
 * on an approval nothing answers, say so; otherwise the general warning. */
export function quietExplanation(minutes, subAgents) {
	const waiting = Math.min(
		Number(subAgents?.running ?? 0),
		Number(subAgents?.waiting ?? 0),
	);
	const advice =
		"If it stays quiet, cancel it and start it again; what it saved to its branch is kept.";
	if (waiting > 0)
		return `${quietLine(minutes)}. ${waiting} of its sub-agents ${waiting === 1 ? "is" : "are"} waiting for an approval that nothing has answered. ${advice}`;
	return `${quietLine(minutes)}. It may be stuck on a request that is not being answered. ${advice}`;
}
