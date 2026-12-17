// Pure helpers for the Grid (the multi-agent workspace editor tab). Kept free
// of the DOM so tests can import them directly.

import { clarificationQuestions, formatClock } from "./chat-ui.mjs";
import {
	chatPhase,
	collectTileIds,
	formatElapsed,
	isRunning,
	needsYou,
	pruneTile,
} from "./multi-chat-ui.mjs";

/** Row-major grid: 4 → 2×2, 3 → 2 + 1, 6 → 3 + 3. Rows stack top to bottom. */
export function balancedGrid(ids = []) {
	const unique = [...new Set(ids.filter(Boolean))];
	if (!unique.length) return null;
	if (unique.length === 1) return { type: "leaf", id: unique[0] };
	const columns = Math.ceil(Math.sqrt(unique.length));
	const rows = [];
	for (let index = 0; index < unique.length; index += columns)
		rows.push(unique.slice(index, index + columns));
	const row = (ids) =>
		ids.length === 1
			? { type: "leaf", id: ids[0] }
			: {
					type: "split",
					dir: "row",
					sizes: ids.map(() => 1 / ids.length),
					children: ids.map((id) => ({ type: "leaf", id })),
				};
	if (rows.length === 1) return row(rows[0]);
	return {
		type: "split",
		dir: "col",
		sizes: rows.map(() => 1 / rows.length),
		children: rows.map(row),
	};
}

/** The grid item id for a session or draft id (drafts list under their draft id). */
export function itemIdFor(items = [], id) {
	if (!id) return undefined;
	return (
		items.find((item) => item.id === id)?.id ??
		items.find((item) => item.sessionId === id)?.id
	);
}

// ------------------------------------------------------ layout persistence
// The layout (split tree with sizes, docked tiles, the maximised and focused
// tile, saved layouts) is saved to the host on every change and restored when
// the Grid window is restored or reopened. A tile keeps its chat's session id
// beside it so it survives that chat's grid id changing (a draft id that did
// not survive the relaunch, or a draft recreated for a saved session).

/** The current grid item id for a saved tile id, or the id itself. */
export function resolveTileId(items = [], aliases = {}, id) {
	if (!id) return undefined;
	if (items.some((item) => item.id === id)) return id;
	return itemIdFor(items, aliases[id] || id) ?? itemIdFor(items, id) ?? id;
}

/** The tile tree with every leaf mapped to its chat's current item id.
 * Never drops a leaf (pruning is the caller's call). */
export function resolveTileIds(tile, items = [], aliases = {}) {
	if (!tile) return null;
	const used = new Set();
	const map = (node) => {
		if (node.type === "leaf") {
			const resolved = resolveTileId(items, aliases, node.id);
			const id = used.has(resolved) ? node.id : resolved;
			used.add(id);
			return id === node.id ? node : { type: "leaf", id };
		}
		return { ...node, children: node.children.map(map) };
	};
	return map(tile);
}

/** Session ids of the docked chats whose grid id differs (draft tiles). */
export function tileAliases(tile, items = [], previous = {}) {
	const aliases = {};
	for (const id of collectTileIds(tile)) {
		const item = items.find((candidate) => candidate.id === id);
		const sessionId = item ? item.sessionId : previous[id];
		if (sessionId && sessionId !== id) aliases[id] = sessionId;
	}
	return aliases;
}

/** What the Grid posts (`state`) and keeps in its webview state. */
export function gridLayoutState(
	{ tile, maximizedId, focusedId, presets = [] },
	items = [],
	aliases = {},
) {
	const ids = collectTileIds(tile);
	return {
		tile: tile || null,
		sessionIds: ids,
		maximizedId: ids.includes(maximizedId) ? maximizedId : undefined,
		focusedId: ids.includes(focusedId) ? focusedId : ids[0],
		presets,
		aliases: tileAliases(tile, items, aliases),
	};
}

/** A saved layout (the host's `workspaceState` or the webview state) laid
 * over the chats that exist now: ids resolved, missing chats left out, the
 * sizes of the rest kept. */
export function restoreGridLayout(saved, items = []) {
	const aliases = saved?.aliases || {};
	const available = items.map((item) => item.id);
	const resolve = (id) => resolveTileId(items, aliases, id);
	const savedIds = saved?.draftIds || saved?.sessionIds || [];
	const tile = saved?.tile
		? pruneTile(resolveTileIds(saved.tile, items, aliases), available)
		: balancedGrid(
				savedIds.map(resolve).filter((id) => available.includes(id)),
			);
	const ids = collectTileIds(tile);
	const maximizedId = resolve(saved?.maximizedId);
	const focusedId = resolve(saved?.focusedId);
	return {
		tile,
		maximizedId: ids.includes(maximizedId) ? maximizedId : undefined,
		focusedId: ids.includes(focusedId) ? focusedId : ids[0],
		aliases: tileAliases(tile, items, aliases),
	};
}

/** Parent first, then children, as grid item ids. */
export function orchestrationTileIds(orchestration, items = []) {
	if (!orchestration) return [];
	return [
		...new Set(
			[
				orchestration.parentSessionId,
				...(orchestration.children || []).map((child) => child.id),
			]
				.map((id) => itemIdFor(items, id))
				.filter(Boolean),
		),
	];
}

/** What the host needs to follow a focused tile in the review panel. */
export function focusTileMessage(item) {
	if (!item) return { type: "focusTile" };
	if (item.subagent)
		return { type: "focusTile", sessionId: item.parentSessionId || undefined };
	const draft = item.sessionId !== undefined || item.draft;
	return {
		type: "focusTile",
		sessionId: draft ? item.sessionId || undefined : item.id,
		draftId: draft ? item.id : undefined,
	};
}

/** The daemon session a tile's live actions (approve, steer, interrupt) target. */
export function actionSessionId(item = {}) {
	if (item.subagent) return item.parentSessionId || item.id;
	return item.sessionId || item.id;
}

const TOOL_KINDS = {
	grepSearch: "searches",
	semanticSearch: "searches",
	historySearch: "searches",
	chatHistory: "searches",
	glob: "searches",
	gitInfo: "reads",
	mergeRequest: "reads",
	webFetch: "reads",
	webSearch: "searches",
	ci: "reads",
	readDocument: "reads",
	readFolder: "reads",
	writeDocument: "edits",
	dataQuery: "searches",
	kubectl: "commands",
	fileOps: "edits",
	useSkill: "reads",
	readFile: "reads",
	listDir: "reads",
	writeFile: "edits",
	applyPatch: "edits",
	searchReplace: "edits",
	editBatch: "edits",
	run: "commands",
	task: "agents",
	chatTask: "agents",
	mcpTool: "calls",
};

/** Count one tool call into a run's worklog. */
export function countTool(worklog = {}, tool = "") {
	const kind = TOOL_KINDS[tool] || "calls";
	return { ...worklog, [kind]: (worklog[kind] || 0) + 1 };
}

const WORKLOG_ORDER = [
	["searches", "search", "searches"],
	["reads", "file read", "files read"],
	["edits", "edit", "edits"],
	["commands", "command", "commands"],
	["agents", "sub-agent", "sub-agents"],
	["calls", "tool call", "tool calls"],
];

/** "9 searches", "3 files read" … for the tile's worklog line. */
export function worklogTags(worklog = {}) {
	const number = new Intl.NumberFormat();
	return WORKLOG_ORDER.filter(([key]) => worklog[key] > 0).map(
		([key, one, many]) =>
			`${number.format(worklog[key])} ${worklog[key] === 1 ? one : many}`,
	);
}

/** "3:12 / ~6:00" — elapsed on the current step against its estimate. */
export function liveClock(elapsedMs, estimateMs) {
	const elapsed = formatClock(elapsedMs);
	const estimate = Number(estimateMs);
	return Number.isFinite(estimate) && estimate > 0
		? `${elapsed} / ~${formatClock(estimate)}`
		: elapsed;
}

/** The header pill: "4m" while running, "Approve", "Question", "Failed"… */
export function tilePill(item = {}, now = Date.now()) {
	const phase = chatPhase(item);
	if (phase === "approval") return { text: "Approve", state: "waiting" };
	if (phase === "question") return { text: "Question", state: "waiting" };
	if (phase === "failed") return { text: "Failed", state: "failed" };
	if (phase === "running") {
		const started = Date.parse(item.startedAt || "");
		return {
			text: Number.isFinite(started)
				? formatElapsed(now - started) || "Running"
				: "Running",
			state: "running",
		};
	}
	if (phase === "done") return { text: "Done", state: "done" };
	if (phase === "stopped") return { text: "Stopped", state: "idle" };
	if (phase === "draft") return { text: "Draft", state: "idle" };
	return { text: "", state: "idle" };
}

/** Split an excerpt into plain and `code` runs; other markdown is dropped. */
export function excerptParts(text = "", limit = 280) {
	let flat = String(text)
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/(\*\*|__)(.+?)\1/g, "$2")
		.replace(/(^|\s)[#>]+(?=\s)/g, "$1")
		.replace(/\*/g, "")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	if (flat.length > limit) flat = `…${flat.slice(-(limit - 1)).trimStart()}`;
	const parts = [];
	const pattern = /`([^`]+)`/g;
	let last = 0;
	for (const match of flat.matchAll(pattern)) {
		if (match.index > last)
			parts.push({ text: flat.slice(last, match.index), code: false });
		parts.push({ text: match[1], code: true });
		last = match.index + match[0].length;
	}
	if (last < flat.length)
		parts.push({ text: flat.slice(last).replaceAll("`", ""), code: false });
	return parts;
}

/** A tile-sized view of a clarification: one question and its options. */
export function questionFromEvent(event = {}, runId) {
	const questions = clarificationQuestions(event);
	const first = questions[0];
	return {
		runId,
		requestId: event.requestId,
		text: first?.question || event.question || "",
		options:
			questions.length === 1 && !first?.multiSelect
				? (first?.options || []).map((option) => option.label).slice(0, 4)
				: [],
		count: questions.length,
	};
}

/** Option labels for a question the host or a live event provided. */
export function questionOptions(question) {
	const options = question?.options || [];
	return options
		.map((option) =>
			typeof option === "string" ? option : option?.label || option?.value,
		)
		.filter((option) => typeof option === "string" && option.trim())
		.slice(0, 4);
}

// ------------------------------------------------------------ tiling geometry

/** Smallest size a tile keeps; below it the grid scrolls instead. */
export const TILE_MIN = Object.freeze({ width: 220, height: 150 });
/** The gutter between tiles, which is also the resize handle. */
export const TILE_GUTTER = 6;

/** The pixel size a split subtree needs so every tile keeps TILE_MIN. */
export function minimumTileSize(node, min = TILE_MIN, gutter = TILE_GUTTER) {
	if (!node) return { width: 0, height: 0 };
	if (node.type === "leaf") return { width: min.width, height: min.height };
	const parts = (node.children || []).map((child) =>
		minimumTileSize(child, min, gutter),
	);
	const gutters = gutter * Math.max(0, parts.length - 1);
	const sum = (key) => parts.reduce((total, part) => total + part[key], 0);
	const max = (key) => Math.max(0, ...parts.map((part) => part[key]));
	return node.dir === "row"
		? { width: sum("width") + gutters, height: max("height") }
		: { width: max("width"), height: sum("height") + gutters };
}

/** The outer grid edge a point is docking against, or null. The band is a
 * fixed strip (28–64px) so each tile's own edges stay reachable. */
export function outerDropZone(rect, x, y) {
	if (!rect?.width || !rect?.height) return null;
	const left = x - rect.left;
	const top = y - rect.top;
	if (left < 0 || top < 0 || left > rect.width || top > rect.height)
		return null;
	const band = Math.min(
		64,
		Math.max(28, Math.min(rect.width, rect.height) * 0.08),
	);
	const distances = [
		["left", left],
		["right", rect.width - left],
		["top", top],
		["bottom", rect.height - top],
	].sort((a, b) => a[1] - b[1]);
	return distances[0][1] < band ? distances[0][0] : null;
}

/** Which part of a tile a point is over: an edge (split that tile there) or
 * the centre (attach as context). Edges are the four triangles meeting at the
 * centre, scaled to the tile's own aspect ratio. */
export function tileDropZone(rect, x, y) {
	if (!rect?.width || !rect?.height) return "center";
	const nx = (x - (rect.left + rect.width / 2)) / (rect.width / 2);
	const ny = (y - (rect.top + rect.height / 2)) / (rect.height / 2);
	if (Math.abs(nx) < 0.3 && Math.abs(ny) < 0.3) return "center";
	if (Math.abs(nx) > Math.abs(ny)) return nx < 0 ? "left" : "right";
	return ny < 0 ? "top" : "bottom";
}

/** What a drop preview says it will do. */
export function dropZoneLabel(zone, outer = false) {
	if (zone === "center") return "Attach as context";
	const side = { left: "left", right: "right", top: "top", bottom: "bottom" }[
		zone
	];
	if (!side) return "";
	if (outer) return `Dock along the ${side}`;
	return {
		left: "Split left",
		right: "Split right",
		top: "Split above",
		bottom: "Split below",
	}[zone];
}

// ------------------------------------------------------- "Add chats" picker
// A defined, bounded list: only chats a person started (never sub-agent or
// background runs), never chats already on the grid, in fixed sections with
// caps and "Show N more", and a capped search.

export const PICKER_LIMITS = Object.freeze({
	waiting: 10,
	running: 10,
	recent: 15,
	folder: 10,
	/** Folders after the first two start collapsed. */
	openFolders: 2,
	/** Rows rendered before anything is expanded. */
	initialRows: 40,
	search: 50,
	recentDays: 7,
});

/** Flags the daemon and the host put on runs that are not user chats. */
const BACKGROUND_FLAGS = [
	"subagent",
	"background",
	"backgroundTask",
	"sideAnswer",
	"followUpRouter",
	"taskId",
	"parentRunId",
	"subagentRunId",
];

/** Whether a grid item is a chat a person can add: not a Task/ChatTask
 * sub-agent, follow-up-router or side-answer run, nor anything flagged as a
 * background or child task. Orchestration children are user-visible chats. */
export function isUserChat(item = {}) {
	if (!item || !item.id) return false;
	if (item.orchestrationChild) return true;
	return !BACKGROUND_FLAGS.some((flag) => Boolean(item[flag]));
}

function updatedAtOf(item) {
	const value = Date.parse(item.updatedAt || item.createdAt || "");
	return Number.isFinite(value) ? value : 0;
}

const newestFirst = (a, b) => updatedAtOf(b) - updatedAtOf(a);

/**
 * The picker's sections. `expanded` holds section ids whose cap is lifted
 * ("Show N more") and `open:<id>` for collapsed folders that were opened. Returns
 * `{ sections, rendered, total, query, more }`; each section has `rows` to
 * render and `hidden` (how many more it holds). With a query: one result
 * section capped at `PICKER_LIMITS.search`, `more` > 0 when refined search
 * would find more.
 */
export function pickerSections(
	items = [],
	{
		gridIds = [],
		folders = [],
		query = "",
		expanded = new Set(),
		now = Date.now(),
		limits = PICKER_LIMITS,
	} = {},
) {
	const onGrid = new Set(gridIds);
	const folderById = new Map(folders.map((folder) => [folder.id, folder]));
	const chats = items
		.filter((item) => isUserChat(item) && !onGrid.has(item.id))
		.sort(newestFirst);
	const total = chats.length;
	const needle = query.trim().toLowerCase();
	if (needle) {
		const matches = chats.filter((item) =>
			`${item.title || ""} ${folderById.get(item.folderId)?.name || ""}`
				.toLowerCase()
				.includes(needle),
		);
		const rows = matches.slice(0, limits.search);
		return {
			query: needle,
			total,
			rendered: rows.length,
			more: matches.length - rows.length,
			sections: [
				{ id: "search", label: "Results", rows, hidden: 0, collapsed: false },
			],
		};
	}
	const used = new Set();
	const take = (predicate) =>
		chats.filter((item) => {
			if (used.has(item.id) || !predicate(item)) return false;
			used.add(item.id);
			return true;
		});
	const groups = [
		{
			id: "waiting",
			label: "Waiting for you",
			list: take(needsYou),
			cap: limits.waiting,
		},
		{
			id: "running",
			label: "Running",
			list: take(isRunning),
			cap: limits.running,
		},
		{
			id: "recent",
			label: "Recent",
			list: take(
				(item) =>
					!folderById.has(item.folderId) &&
					now - updatedAtOf(item) <= limits.recentDays * 86_400_000,
			),
			cap: limits.recent,
		},
	];
	let folderIndex = 0;
	for (const folder of folders) {
		const list = take((item) => item.folderId === folder.id);
		if (!list.length) continue;
		groups.push({
			id: `folder:${folder.id}`,
			label: folder.name,
			list,
			cap: limits.folder,
			folder: true,
			collapsible: folderIndex >= limits.openFolders,
		});
		folderIndex++;
	}
	let budget = limits.initialRows;
	let rendered = 0;
	const sections = groups
		.filter((group) => group.list.length)
		.map((group) => {
			// `id`: "Show N more" lifted the cap; `open:id`: a collapsed
			// folder was opened (it then shows its own cap of rows).
			const all = expanded.has(group.id);
			const opened = expanded.has(`open:${group.id}`);
			const collapsed = Boolean(group.collapsible) && !opened;
			const allowed = collapsed
				? 0
				: all
					? group.list.length
					: opened
						? group.cap
						: Math.min(group.cap, Math.max(0, budget));
			const rows = group.list.slice(0, allowed);
			if (!all && !opened) budget -= rows.length;
			rendered += rows.length;
			return {
				id: group.id,
				label: group.label,
				rows,
				hidden: group.list.length - rows.length,
				collapsed,
				collapsible: Boolean(group.collapsible),
				count: group.list.length,
			};
		});
	return {
		query: "",
		total,
		rendered,
		more: 0,
		sections,
		/** Unfiled chats older than the recent window: found by search. */
		older: chats.filter((item) => !used.has(item.id)).length,
	};
}
