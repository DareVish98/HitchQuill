/**
 * How a finished cloud task is told: the one line for the chat's transcript and
 * the notification, and the facts the chat's model is given to answer from.
 *
 * "Done" used to mean the run ended without an error, even when the task had
 * changed nothing (it was denied the one command it needed and stopped), so a
 * merge request holding only the person's own snapshot was announced as "ready
 * to review". The worker now says whether it changed anything.
 */

export type OutcomeTask = {
	status: string;
	/** The task's own text for why it failed. */
	error?: string;
	branch: string;
	mergeRequestUrl?: string;
	mergeRequestError?: string;
	/** False when it ended on the commit it started from. Absent from older workers. */
	changed?: unknown;
	toolCalls?: unknown;
	approvalsDenied?: unknown;
	elapsedSeconds?: unknown;
	modelCostMicros?: unknown;
	/** Its work could not be saved to a branch. */
	workNotSaved: boolean;
};

const count = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.round(value)
		: 0;

const plural = (n: number, word: string): string =>
	`${n} ${word}${n === 1 ? "" : "s"}`;

export function taskOutcome(
	task: OutcomeTask,
	title: string,
): { message: string; wake: string } {
	const denied = count(task.approvalsDenied);
	let message: string;
	if (task.workNotSaved)
		message = `Cloud task "${title}" finished, but its work could not be saved to a branch. It is still in the task's pod for about a day: open its terminal in Review → Cloud to copy it out.`;
	else if (task.status === "completed" && task.changed === false)
		message = `Cloud task "${title}" finished without changing any files, so there is nothing to review and no merge request was opened.${
			denied
				? ` ${plural(denied, "action")} it tried ${denied === 1 ? "was" : "were"} denied (you declined them, or nobody answered in time).`
				: ""
		}`;
	else if (task.status === "completed" && task.mergeRequestUrl)
		message = `Cloud task "${title}" is done. Its merge request is ready to review.`;
	else if (task.status === "completed" && task.mergeRequestError)
		message = `Cloud task "${title}" is done. Its work is on ${task.branch}, but its merge request could not be opened: ${task.mergeRequestError.slice(0, 160)}`;
	else if (task.status === "completed")
		message = `Cloud task "${title}" is done. Its work is on ${task.branch}.`;
	else if (task.status === "interrupted")
		message = `Cloud task "${title}" was interrupted. The work so far is on ${task.branch}.`;
	else
		message = `Cloud task "${title}" failed${
			task.error ? `: ${task.error.slice(0, 160)}` : "."
		}`;

	const calls = count(task.toolCalls);
	const seconds = count(task.elapsedSeconds);
	const cost = count(task.modelCostMicros);
	const facts = [
		`Task: "${title}"`,
		`Result: ${message}`,
		`Branch: ${task.branch}`,
		`Merge request: ${task.mergeRequestUrl ?? "none"}`,
		task.changed === false
			? "It changed no files: it ended on the commit it started from."
			: "",
		calls || seconds
			? `It made ${plural(calls, "tool call")}${seconds ? ` in ${seconds} seconds` : ""}${cost ? ` and cost about $${(cost / 1_000_000).toFixed(2)}` : ""}.`
			: "",
		denied
			? `${plural(denied, "action")} it tried to take ${denied === 1 ? "was" : "were"} denied: the person declined them, or nobody answered the request in time (a task started by an older app, or one with no one to ask, refuses commands at once).`
			: "",
	]
		.filter(Boolean)
		.map((line) => `- ${line}`)
		.join("\n");

	return {
		message,
		wake: `The cloud task you started has finished. Tell the person the outcome in a few sentences: what it did, any link to what it produced (such as a merge request), and anything that failed or still needs them. If it changed nothing, say so plainly and say why if the facts show it. Do not run tools or start more work unless they ask.\n\n${facts}`,
	};
}
