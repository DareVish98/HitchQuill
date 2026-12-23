// A scheduled task page's run history and cost, apart from the DOM: runs by
// day, the history's filter and page size, and the cost over a chosen span.

/** Runs a task page shows at first, and how many more each "Show older runs"
 * brings in. */
export const FIRST_RUNS = 10;
export const MORE_RUNS = 20;

/** The history's filter, as the host knows it (scheduled.snapshot). */
export const RUN_FILTERS = [
	{ id: "all", label: "All" },
	{ id: "completed", label: "Completed" },
	{ id: "failed", label: "Failed" },
	{ id: "skipped", label: "Skipped" },
];

/** The cost row's spans, and which total of the host's each one reads. */
export const COST_SPANS = [
	{ id: "d7", label: "Last 7 days" },
	{ id: "d30", label: "Last 30 days" },
	{ id: "all", label: "Since it was created" },
];

const dayKey = (date) =>
	`${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;

/** "Today", "Yesterday", or the date, for the day a run started. */
export function dayLabel(iso, now = new Date()) {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "Earlier";
	if (dayKey(at) === dayKey(now)) return "Today";
	const yesterday = new Date(now);
	yesterday.setDate(now.getDate() - 1);
	if (dayKey(at) === dayKey(yesterday)) return "Yesterday";
	return at.toLocaleDateString(undefined, {
		weekday: "short",
		day: "numeric",
		month: "short",
		...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
	});
}

/** Runs (newest first) in day groups, in their order: [label, runs][]. */
export function groupByDay(runs, now = new Date()) {
	const groups = [];
	for (const run of runs) {
		const label = dayLabel(run.startedAt, now);
		const last = groups.at(-1);
		if (last && last[0] === label) last[1].push(run);
		else groups.push([label, [run]]);
	}
	return groups;
}

/** What a task cost over a span, in millionths of a dollar, or undefined
 * when nothing is known. The host totals the task's runs (`costs`); a cloud
 * task with no priced runs may still carry the server's 30-day figure. */
export function costFor(task, span) {
	const value = task?.costs?.[span];
	if (typeof value === "number") return value;
	if (span === "d30" && typeof task?.costMicros30d === "number")
		return task.costMicros30d;
	return undefined;
}

/** Whether older runs are left to load. */
export function hasOlder(task) {
	const shown = task?.runs?.length ?? 0;
	return typeof task?.runsTotal === "number" && task.runsTotal > shown;
}

/** The snapshot's history ask for an open task, or none at the defaults. */
export function historyAsk(history) {
	if (!history?.id) return undefined;
	if (history.limit <= FIRST_RUNS && history.status === "all") return undefined;
	return { id: history.id, limit: history.limit, status: history.status };
}
