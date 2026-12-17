function normalizeSizes(sizes) {
	const total = sizes.reduce((sum, value) => sum + value, 0) || 1;
	return sizes.map((value) => value / total);
}

export function collectTileIds(node) {
	if (!node) return [];
	if (node.type === "leaf") return [node.id];
	return node.children.flatMap(collectTileIds);
}

export function pruneTile(node, availableIds) {
	const allowed = new Set(availableIds.map(String));
	function prune(current) {
		if (!current) return null;
		if (current.type === "leaf") {
			return allowed.has(String(current.id)) ? current : null;
		}
		const kept = [];
		const keptSizes = [];
		current.children.forEach((child, index) => {
			const result = prune(child);
			if (result) {
				kept.push(result);
				keptSizes.push(current.sizes[index] ?? 1);
			}
		});
		if (kept.length === 0) return null;
		if (kept.length === 1) return kept[0];
		return {
			type: "split",
			dir: current.dir,
			children: kept,
			sizes: normalizeSizes(keptSizes),
		};
	}
	return prune(node);
}

export function buildBalancedTile(ids, depth = 0) {
	if (ids.length === 0) return null;
	if (ids.length === 1) return { type: "leaf", id: ids[0] };
	const mid = Math.ceil(ids.length / 2);
	return {
		type: "split",
		dir: depth % 2 === 0 ? "row" : "col",
		sizes: [0.5, 0.5],
		children: [
			buildBalancedTile(ids.slice(0, mid), depth + 1),
			buildBalancedTile(ids.slice(mid), depth + 1),
		],
	};
}

/** Adds `id` beside the whole layout on `edge`; `share` is the new tile's
 * fraction of that side (half by default). */
export function insertTileLeaf(node, id, edge = "right", share = 0.5) {
	if (!node) return { type: "leaf", id };
	if (collectTileIds(node).includes(id)) return node;
	const dir = edge === "left" || edge === "right" ? "row" : "col";
	const leaf = { type: "leaf", id };
	const first = edge === "left" || edge === "top";
	const children = first ? [leaf, node] : [node, leaf];
	const part = Math.min(Math.max(Number(share) || 0.5, 0.1), 0.9);
	return {
		type: "split",
		dir,
		children,
		sizes: first ? [part, 1 - part] : [1 - part, part],
	};
}

/** How much of the grid a chat docked along an outer edge takes: half of a
 * single tile, a third beside two, a quarter beside three or more. */
export function dockShare(node) {
	const count = collectTileIds(node).length;
	return count <= 1 ? 0.5 : count === 2 ? 1 / 3 : 0.25;
}

export function removeTileLeaf(node, id) {
	return pruneTile(
		node,
		collectTileIds(node).filter((existing) => existing !== id),
	);
}

// Splits the WHOLE current layout as a new row/column along one outer edge
// (pushing every existing tile over, not just nesting inside whichever tile
// happens to be under the pointer) — the counterpart to moveTileLeaf, which
// only ever nests within one specific target leaf.
export function moveTileToEdge(node, draggedId, edge) {
	const without = removeTileLeaf(node, draggedId);
	if (!without) return { type: "leaf", id: draggedId };
	return insertTileLeaf(without, draggedId, edge, dockShare(without));
}

export function moveTileLeaf(node, targetId, edge, draggedId) {
	if (targetId === draggedId) return node;
	const without = removeTileLeaf(node, draggedId);
	const draggedLeaf = { type: "leaf", id: draggedId };
	function place(current) {
		if (!current) return null;
		if (current.type === "leaf") {
			if (current.id !== targetId) return current;
			const dir = edge === "left" || edge === "right" ? "row" : "col";
			const children =
				edge === "left" || edge === "top"
					? [draggedLeaf, current]
					: [current, draggedLeaf];
			return { type: "split", dir, children, sizes: [0.5, 0.5] };
		}
		return { ...current, children: current.children.map(place) };
	}
	const placed = place(without);
	if (!collectTileIds(placed).includes(draggedId)) {
		return insertTileLeaf(without, draggedId);
	}
	return placed;
}

export function normalizeWorkspaceState(state = {}, availableIds = []) {
	const allowed = new Set(availableIds.map(String));
	const sessionIds = [...new Set((state.sessionIds || []).map(String))].filter(
		(id) => allowed.has(id),
	);
	const layout = ["auto", "two", "grid", "list"].includes(state.layout)
		? state.layout
		: "auto";
	const maximizedId =
		state.maximizedId && sessionIds.includes(String(state.maximizedId))
			? String(state.maximizedId)
			: undefined;
	return {
		sessionIds,
		layout,
		...(maximizedId ? { maximizedId } : {}),
	};
}

export function normalizeLayoutPresets(presets = [], availableIds = []) {
	const allowed = new Set(availableIds.map(String));
	const seen = new Set();
	return presets
		.filter((preset) => preset && typeof preset === "object")
		.map((preset) => {
			const id = String(preset.id || "").trim();
			const name = String(preset.name || "")
				.trim()
				.slice(0, 60);
			if (!id || !name || seen.has(id)) return null;
			seen.add(id);
			const tile = pruneTile(preset.tile, availableIds);
			const sessionIds = [
				...new Set((preset.draftIds || collectTileIds(tile)).map(String)),
			].filter((item) => allowed.has(item));
			return { id, name, draftIds: sessionIds, ...(tile ? { tile } : {}) };
		})
		.filter(Boolean);
}

export function keyboardTargetIndex(current, count, key, columns = 1) {
	if (count <= 0) return -1;
	const index = Math.min(Math.max(Number(current) || 0, 0), count - 1);
	if (key === "Home") return 0;
	if (key === "End") return count - 1;
	if (key === "ArrowLeft") return Math.max(0, index - 1);
	if (key === "ArrowRight") return Math.min(count - 1, index + 1);
	if (key === "ArrowUp") return Math.max(0, index - Math.max(1, columns));
	if (key === "ArrowDown")
		return Math.min(count - 1, index + Math.max(1, columns));
	return index;
}

export function resizePair(before, after, delta, minimum = 0.08) {
	const total = before + after;
	const floor = Math.min(minimum, total / 2);
	const nextBefore = Math.min(Math.max(before + delta, floor), total - floor);
	return [nextBefore, total - nextBefore];
}

/**
 * The edit a tile is waiting for a decision on, or nothing. The daemon sends a
 * preview for every edit, including the ones that run without asking
 * (Unrestricted, Accept edits) and ones already decided; only an edit whose
 * approval is still open can be previewed, applied or rejected. (A tile kept the
 * last preview's Preview / Apply / Reject for ever, and Apply was an error.)
 */
export function pendingDiff(item = {}) {
	const diff = item.diff;
	return diff && item.approval?.requestId === diff.requestId ? diff : undefined;
}

export function routeAgentEvent(items = [], update = {}) {
	return items.map((item) => {
		if (item.id !== update.sessionId) return item;
		const event = update.event || {};
		let preview = item.preview || "";
		if (event.type === "text")
			preview = `${preview}${event.text || ""}`.slice(-600);
		else if (event.type === "tool_request")
			preview = `Using ${event.request?.tool || "tool"}…`;
		else if (event.type === "approval_request")
			preview = event.reason || "Approval required to continue.";
		else if (event.type === "error") preview = event.message || "Agent failed.";
		else if (event.type === "done" && !preview)
			preview = "Run completed. Open the chat for the full result.";
		const next = {
			...item,
			...(update.runId || item.runId
				? { runId: update.runId || item.runId }
				: {}),
			status: update.status || item.status,
			preview,
		};
		if (event.type === "tool_request") {
			next.tool = {
				requestId: event.request?.id,
				label: event.request?.tool || "Tool",
				status: "running",
				detail: event.reason,
			};
		} else if (
			event.type === "tool_result" &&
			next.tool?.requestId === event.requestId
		) {
			next.tool = { ...next.tool, status: "completed", detail: event.result };
		} else if (event.type === "approval_request") {
			next.approval = {
				requestId: event.requestId,
				runId: update.runId,
				reason: event.reason,
				effect: event.effect,
				choices: event.choices,
			};
		} else if (
			event.type === "approval" &&
			next.approval?.requestId === event.requestId
		) {
			delete next.approval;
			if (next.diff?.requestId === event.requestId) delete next.diff;
		} else if (event.type === "edit_preview") {
			next.diff = {
				requestId: event.preview?.requestId,
				runId: update.runId,
				path: event.preview?.path,
			};
		} else if (event.type === "evidence" && event.kind === "test") {
			next.test = { status: "completed", detail: event.artifact };
		} else if (event.type === "message_queued") {
			next.queue = Number(next.queue || 0) + 1;
			next.queueItems = [
				...(next.queueItems || []),
				{ id: event.messageId, prompt: event.prompt },
			];
		} else if (event.type === "message_removed") {
			next.queue = Math.max(0, Number(next.queue || 0) - 1);
			next.queueItems = (next.queueItems || []).filter(
				(item) => item.id !== event.messageId,
			);
		}
		return next;
	});
}

export function agentStatusCounts(items = []) {
	return items.reduce(
		(counts, item) => {
			const status = ["running", "waiting", "failed", "completed"].includes(
				item.status,
			)
				? item.status
				: "idle";
			counts[status] += 1;
			return counts;
		},
		{ running: 0, waiting: 0, failed: 0, completed: 0, idle: 0 },
	);
}

// ---------------------------------------------------------------------------
// Chat state shared by the Chats sidebar and the Board. Everything here is
// derived from fields the host already posts (status, ask, activity, error,
// needsAction, startedAt, updatedAt) so both surfaces agree on what a chat is
// doing and whether it needs you.

const APPROVAL_STATES = new Set([
	"waiting",
	"waiting_approval",
	"waiting-approval",
]);
const RUNNING_STATES = new Set(["running", "starting", "queued"]);
const FAILED_STATES = new Set(["failed", "error"]);
const STOPPED_STATES = new Set(["cancelled", "interrupted"]);
const DONE_STATES = new Set(["completed", "done"]);

/** approval | question | failed | running | done | stopped | idle | draft */
export function chatPhase(item = {}) {
	const status = String(item.status || "idle");
	if (item.draft || status === "draft") return "draft";
	if (APPROVAL_STATES.has(status)) return "approval";
	if (status === "needs_input" || status === "waiting_input") return "question";
	if (FAILED_STATES.has(status)) return "failed";
	if (RUNNING_STATES.has(status)) return "running";
	if (STOPPED_STATES.has(status)) return "stopped";
	if (DONE_STATES.has(status)) return "done";
	return "idle";
}

/** Waiting on an approval or answer, or a failure seen live that was not dismissed. */
export function needsYou(item = {}) {
	const phase = chatPhase(item);
	if (phase === "approval" || phase === "question") return true;
	return phase === "failed" && Boolean(item.needsAction) && !item.dismissed;
}

export function isRunning(item = {}) {
	return chatPhase(item) === "running";
}

/** Value for `.t-dot[data-state]`: filled = live, ring = settled. */
export function dotState(item = {}) {
	const phase = chatPhase(item);
	if (phase === "approval" || phase === "question") return "waiting";
	if (phase === "running") return "running";
	if (phase === "failed") return "failed";
	if (phase === "done") return "done";
	return "idle";
}

/** A short sentence for screen readers and tooltips. */
export function phaseLabel(item = {}) {
	return (
		{
			approval: "Waiting for your approval",
			question: "Waiting for your answer",
			failed: "Failed",
			running: "Running",
			done: "Done",
			stopped: "Stopped",
			draft: "Draft",
			idle: "Idle",
		}[chatPhase(item)] || "Idle"
	);
}

/** The ask a waiting chat puts to you: "Approve: git push origin …". */
export function attentionLine(item = {}) {
	const phase = chatPhase(item);
	if (phase === "approval")
		return item.ask || "Waiting for your approval to continue";
	if (phase === "question") return item.ask || "Asked you a question";
	if (phase === "failed")
		return `Failed: ${item.error || "the run stopped before it finished"}`;
	return "";
}

function parseTime(value) {
	if (typeof value === "number") return value;
	const parsed = Date.parse(value || "");
	return Number.isFinite(parsed) ? parsed : Number.NaN;
}

const unitFormat = {};
function unit(value, name) {
	unitFormat[name] ||= new Intl.NumberFormat(undefined, {
		style: "unit",
		unit: name,
		unitDisplay: "narrow",
		maximumFractionDigits: 0,
	});
	return unitFormat[name].format(value);
}

/** "4m", "1h 12m" — how long a run has been going. */
export function formatElapsed(ms) {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return unit(Math.max(1, Math.floor(ms / 1000)), "second");
	if (minutes < 60) return unit(minutes, "minute");
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest
		? `${unit(hours, "hour")} ${unit(rest, "minute")}`
		: unit(hours, "hour");
}

/** Compact list timestamp: "now", "4m", "2h", "Fri", "Mar 3". */
export function formatShortTime(value, now = Date.now()) {
	const then = parseTime(value);
	if (!Number.isFinite(then)) return "";
	const diff = Math.max(0, now - then);
	if (diff < 60_000) return "now";
	if (diff < 3_600_000) return unit(Math.floor(diff / 60_000), "minute");
	if (diff < 86_400_000) return unit(Math.floor(diff / 3_600_000), "hour");
	const date = new Date(then);
	if (diff < 6 * 86_400_000)
		return new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(
			date,
		);
	return new Intl.DateTimeFormat(undefined, {
		month: "short",
		day: "numeric",
		...(new Date(now).getFullYear() === date.getFullYear()
			? {}
			: { year: "numeric" }),
	}).format(date);
}

let relativeFormat;
/** "4 minutes ago" — the long form for tooltips and screen readers. */
export function formatRelativeLong(value, now = Date.now()) {
	const then = parseTime(value);
	if (!Number.isFinite(then)) return "";
	relativeFormat ||= new Intl.RelativeTimeFormat(undefined, {
		numeric: "auto",
	});
	const seconds = Math.round((then - now) / 1000);
	const steps = [
		[60, "second"],
		[3600, "minute", 60],
		[86_400, "hour", 3600],
		[604_800, "day", 86_400],
		[2_629_800, "week", 604_800],
		[31_557_600, "month", 2_629_800],
		[Number.POSITIVE_INFINITY, "year", 31_557_600],
	];
	for (const [limit, name, size = 1] of steps)
		if (Math.abs(seconds) < limit)
			return relativeFormat.format(Math.round(seconds / size), name);
	return "";
}

/** Spoken form of a chat's +/− totals: "18 lines added, 9 removed in 2 files". */
export function changesLabel(changes) {
	if (!changes || !(changes.added || changes.deleted)) return "";
	const number = new Intl.NumberFormat();
	const files = changes.files
		? ` in ${number.format(changes.files)} file${changes.files === 1 ? "" : "s"}`
		: "";
	const added = changes.added || 0;
	return `${number.format(added)} line${added === 1 ? "" : "s"} added, ${number.format(changes.deleted || 0)} removed${files}`;
}

/** Second line under a chat title, or "" for a settled single-line row. */
export function chatSubline(item = {}) {
	if (needsYou(item) || chatPhase(item) === "failed")
		return attentionLine(item);
	if (isRunning(item)) return item.activity || "Working…";
	return "";
}

/** Time shown at the right of a row: elapsed while running, otherwise age. */
export function chatTime(item = {}, now = Date.now()) {
	if (isRunning(item) && item.startedAt)
		return formatElapsed(now - parseTime(item.startedAt));
	return formatShortTime(
		item.activityAt || item.updatedAt || item.createdAt,
		now,
	);
}

function sameDay(a, b) {
	const left = new Date(a);
	const right = new Date(b);
	return (
		left.getFullYear() === right.getFullYear() &&
		left.getMonth() === right.getMonth() &&
		left.getDate() === right.getDate()
	);
}

/** Board lane for one chat: needs | running | done | olderFailed | null. */
export function boardLane(item = {}, now = Date.now()) {
	if (item.hiddenDuplicate) return null;
	if (needsYou(item)) return "needs";
	const phase = chatPhase(item);
	if (phase === "running") return "running";
	if (phase === "failed") return item.dismissed ? null : "olderFailed";
	if (item.subagent || phase === "draft") return null;
	const settledAt = parseTime(
		item.updatedAt || item.activityAt || item.createdAt,
	);
	if (
		(phase === "done" || phase === "idle" || phase === "stopped") &&
		Number.isFinite(settledAt) &&
		sameDay(settledAt, now)
	)
		return "done";
	return null;
}

/** "2 need you · 2 running · 5 done today" */
export function boardSummary(counts = {}) {
	const parts = [];
	if (counts.needs)
		parts.push(`${counts.needs} need${counts.needs === 1 ? "s" : ""} you`);
	if (counts.running) parts.push(`${counts.running} running`);
	parts.push(`${counts.done || 0} done today`);
	return parts.join(" · ");
}

/** Child progress for an orchestration card or row. */
/** A step that stopped and said it did not do its job ("blocked", "partial"). */
export function fellShort(child = {}) {
	return (
		chatPhase(child) === "done" &&
		(child.result?.kind === "blocked" || child.result?.kind === "partial")
	);
}

export function orchestrationProgress(orchestration = {}) {
	const children = orchestration.children || [];
	// Stopped is not done: a step that reported blocked or partial is counted
	// apart, so "3 of 5 done" means three steps did their job.
	const incomplete = children.filter(fellShort).length;
	const done =
		children.filter((child) => chatPhase(child) === "done").length - incomplete;
	// The orchestrator waiting on you counts too: it is a chat that needs you.
	const waiting =
		children.filter((child) => needsYou(child)).length +
		(needsYou({
			status: orchestration.parentStatus,
			...(orchestration.parent || {}),
		})
			? 1
			: 0);
	const running = children.filter((child) => isRunning(child)).length;
	// A step held back because something it waited for did not succeed has not
	// failed: it never ran, and the orchestrator is deciding what to do.
	const blocked = children.filter((child) => child.blocked).length;
	const failed = children.filter(
		(child) => chatPhase(child) === "failed" && !child.blocked,
	).length;
	return {
		total: children.length,
		done,
		waiting,
		running,
		failed,
		blocked,
		incomplete,
	};
}

export function orchestrationLine(orchestration = {}) {
	const { total, done, waiting, running, failed, blocked, incomplete } =
		orchestrationProgress(orchestration);
	if (!total) return "Planning child chats";
	const parts = [`${done} of ${total} children done`];
	if (incomplete) parts.push(`${incomplete} did not finish the job`);
	if (waiting) parts.push(`${waiting} need${waiting === 1 ? "s" : ""} you`);
	else if (failed) parts.push(`${failed} failed`);
	else if (running) parts.push(`${running} running`);
	if (blocked) parts.push(`${blocked} held back`);
	return parts.join(" · ");
}

/** Pick the orchestration's state from its parent and children. */
export function orchestrationState(orchestration = {}) {
	// Stopped for good (by the person, or at its spend limit): how it ended is
	// what the daemon recorded, whatever the cancelled runs now look like.
	const stopped = orchestration.stopped;
	if (stopped?.finished) {
		if (stopped.outcome === "completed") return "done";
		if (stopped.outcome === "incomplete") return "incomplete";
		if (stopped.outcome === "failed") return "failed";
		return "cancelled";
	}
	if (stopped) return "stopping";
	const { waiting, running, failed, blocked, incomplete } =
		orchestrationProgress(orchestration);
	const parent = {
		status: orchestration.parentStatus,
		...(orchestration.parent || {}),
	};
	if (waiting || needsYou(parent)) return "waiting";
	if (running || isRunning(parent)) return "running";
	if (chatPhase(parent) === "failed") return "failed";
	// The orchestrator stopped, but a step did not do its job (it reported
	// partial or blocked, failed, or was held back for good): that is not done.
	if (chatPhase(parent) === "done" && (incomplete || failed || blocked))
		return "incomplete";
	return chatPhase(parent) === "done" ? "done" : "idle";
}

/** "active" while any step still runs, waits on you or has failed; "done" once
 * every step finished (and the parent is not working). */
export function orchestrationBucket(orchestration = {}) {
	const state = orchestrationState(orchestration);
	// One that has not started any steps yet is still being planned.
	if (!(orchestration.children || []).length && state !== "done")
		return "active";
	// One that stopped with a step not finished stays in Active, where it is seen.
	return state === "done" || state === "idle" || state === "cancelled"
		? "done"
		: "active";
}

/** The orchestrations the Orchestrations tab shows for a filter and a search. */
export function filterOrchestrations(
	orchestrations = [],
	{ filter = "active", query = "" } = {},
) {
	const text = String(query).trim().toLocaleLowerCase();
	return orchestrations.filter((item) => {
		if (filter !== "all" && orchestrationBucket(item) !== filter) return false;
		if (!text) return true;
		const haystack = [
			item.title,
			item.objective,
			...(item.children || []).map((child) => child.title),
		]
			.join(" ")
			.toLocaleLowerCase();
		return haystack.includes(text);
	});
}

/** A chat that belongs to an orchestration (its parent or one of its children).
 * They live in the Orchestrations tab, so the Chats tab leaves them out. */
export function inOrchestration(item = {}, orchestrationFolderIds = new Set()) {
	return Boolean(item.folderId && orchestrationFolderIds.has(item.folderId));
}

/** The two counts beside the tab names: what needs you in Chats, and how many
 * orchestrations are active (needing you, if any do). */
export function navigatorCounts(chatItems = [], orchestrations = []) {
	const waiting = chatItems.filter((item) => needsYou(item)).length;
	const active = orchestrations.filter(
		(item) => orchestrationBucket(item) === "active",
	);
	const hot = active.filter((item) => orchestrationState(item) === "waiting");
	return {
		chats: waiting,
		orchestrations: hot.length || active.length,
		orchestrationsHot: hot.length > 0,
	};
}

/** A step's title without its number, to match a planned stage with the step
 * the orchestrator made from it ("2. Wire call sites" and "Wire call sites"). */
function stepKey(title) {
	return String(title || "")
		.toLowerCase()
		.replace(/^\s*(?:step|stage)?\s*\d+[.):-]?\s*/, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** Planned steps the orchestrator has not created, in the plan's order.
 * A child says which plan stages it carries out (`stages`, positions in the
 * plan), whatever it is titled: the orchestrator retitles, merges and splits
 * stages. Children without that (made before it was reported) are matched by
 * title instead. */
export function plannedSteps(plan, children) {
	const list = children || [];
	const claimed = new Set(
		list.flatMap((child) => (Array.isArray(child.stages) ? child.stages : [])),
	);
	const made = list
		.filter((child) => !Array.isArray(child.stages))
		.map((child) => stepKey(child.title));
	// The orchestrator often words a step a little longer than the plan did
	// ("Review" and "Review and end-to-end check"): one name starting the
	// other, at a word, is the same step.
	const same = (a, b) =>
		a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
	return (Array.isArray(plan) ? plan : []).filter((step, index) => {
		if (!step?.title) return false;
		if (claimed.has(index)) return false;
		const key = stepKey(step.title);
		return !made.some((name) => same(name, key));
	});
}
