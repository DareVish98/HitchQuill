// Groups the History list by when each chat was last active, so a long list reads as
// "Today", "Yesterday" and so on instead of one undated column. Pure functions so the
// boundaries (local midnight, week start) are tested without a browser.

/** Heading labels, newest first. Months older than this year show as "Month YYYY". */
export const BUCKET_ORDER = [
	"Today",
	"Yesterday",
	"Previous 7 days",
	"Previous 30 days",
];

function startOfDay(time) {
	const date = new Date(time);
	date.setHours(0, 0, 0, 0);
	return date.getTime();
}

/** The heading a chat belongs under, from its last-activity time and the current time. */
export function dateBucket(timestamp, now = Date.now()) {
	const time = new Date(timestamp).getTime();
	if (!Number.isFinite(time)) return "Earlier";
	const today = startOfDay(now);
	// Clock skew can put an update slightly in the future; that is still "today".
	if (time >= today) return "Today";
	// Calendar-day arithmetic via midnight values would drift across DST, so compare
	// against local midnights built from the date parts instead.
	const day = new Date(today);
	day.setDate(day.getDate() - 1);
	if (time >= day.getTime()) return "Yesterday";
	day.setDate(day.getDate() - 6);
	if (time >= day.getTime()) return "Previous 7 days";
	day.setDate(day.getDate() - 23);
	if (time >= day.getTime()) return "Previous 30 days";
	const when = new Date(time);
	const current = new Date(now);
	const month = when.toLocaleString("en-US", { month: "long" });
	return when.getFullYear() === current.getFullYear()
		? month
		: `${month} ${when.getFullYear()}`;
}

/** The newest activity in a node and everything under it. */
function latest(node) {
	let best = new Date(node.updatedAt ?? 0).getTime();
	if (!Number.isFinite(best)) best = 0;
	for (const child of node.children ?? []) best = Math.max(best, latest(child));
	return best;
}

/**
 * Splits root nodes into folders (kept together, in their given order) and dated
 * groups of sessions. Groups come newest first; a session with children is placed by
 * its own last activity. Order within a group is preserved from the input.
 */
export function groupHistory(roots, now = Date.now()) {
	const folders = roots.filter((node) => node.kind === "folder");
	const groups = [];
	const byLabel = new Map();
	const sessions = roots
		.filter((node) => node.kind !== "folder")
		.map((node, index) => ({ node, index, time: latest(node) }))
		.sort((a, b) => b.time - a.time || a.index - b.index);
	for (const { node, time } of sessions) {
		const label = time ? dateBucket(time, now) : "Earlier";
		let group = byLabel.get(label);
		if (!group) {
			group = { label, nodes: [] };
			byLabel.set(label, group);
			groups.push(group);
		}
		group.nodes.push(node);
	}
	return { folders, groups };
}
