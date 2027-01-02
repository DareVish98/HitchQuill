// How a turn that did not finish shows in a chat opened again.

/** @type {Record<string, "failed" | "stopped" | "interrupted">} */
const OUTCOMES = {
	failed: "failed",
	cancelled: "stopped",
	// Cut off: HitchQuill quit or restarted while it ran.
	interrupted: "interrupted",
};

/** The outcome a run ended with, or undefined when it finished or goes on.
 * @param {any} run */
export function endedOutcome(run) {
	return Object.hasOwn(OUTCOMES, run?.status)
		? OUTCOMES[run.status]
		: undefined;
}

/** Whether the turn can be picked up here. One that only looks cut off (it was
 * copied from another place mid-turn) never ended here, so the daemon has
 * nothing to resume. @param {any} run */
export function canResume(run) {
	return run?.status !== "interrupted" || Boolean(run.completedAt);
}

/** What the note under the turn says.
 * @param {"failed" | "stopped" | "interrupted"} outcome @param {string} [message] */
export function endedText(outcome, message) {
	if (outcome === "stopped") return "Response stopped.";
	if (outcome === "interrupted")
		return "This reply was cut off before it finished.";
	return message || "Unknown error";
}
