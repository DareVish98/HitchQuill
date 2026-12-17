import type { TileNode, WorkspaceLayoutPreset } from "./draftStore";

/**
 * The Grid's tile layout as the host persists it per workspace: the split
 * tree (directions and sizes), which chats are docked, the maximised and the
 * focused tile, and saved layouts. It is written to the workspace's
 * extension state (survives a relaunch, even when secret storage does not)
 * and to the draft store (legacy readers), and posted back to the Grid on
 * every snapshot, so a restored or reopened Grid window comes back exactly
 * as it was left. Pure: no editor APIs, so it is tested directly.
 */
export type GridLayoutState = {
	draftIds: string[];
	layout: "auto" | "two" | "grid" | "list";
	tile?: TileNode;
	maximizedId?: string;
	focusedId?: string;
	presets?: WorkspaceLayoutPreset[];
	/** Tile id → session id, so a tile survives its chat's draft id changing
	 * (a draft store that did not survive the relaunch). */
	aliases?: Record<string, string>;
};

const LAYOUTS = new Set(["auto", "two", "grid", "list"]);
const MAX_DEPTH = 16;
const MAX_ID = 200;

/** One layout per repository: the Agents window hosts several. */
export function gridLayoutKey(root?: string): string {
	return `hitchquill.grid.layout.v1:${root ?? "__untitled__"}`;
}

export function collectTileIds(node: TileNode | undefined): string[] {
	if (!node) return [];
	if (node.type === "leaf") return [node.id];
	return node.children.flatMap((child) => collectTileIds(child));
}

function validId(value: unknown): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= MAX_ID
	);
}

function normalizeSizes(sizes: number[]): number[] {
	const total = sizes.reduce((sum, size) => sum + size, 0);
	return total > 0
		? sizes.map((size) => size / total)
		: sizes.map(() => 1 / sizes.length);
}

/** A tile tree from the webview, validated: leaves with ids, splits with a
 * direction and one positive size per child. Anything else is dropped. */
export function sanitizeTile(value: unknown, depth = 0): TileNode | undefined {
	if (!value || typeof value !== "object" || depth > MAX_DEPTH)
		return undefined;
	const node = value as Record<string, unknown>;
	if (node.type === "leaf")
		return validId(node.id) ? { type: "leaf", id: node.id } : undefined;
	if (node.type !== "split" || !Array.isArray(node.children)) return undefined;
	const dir =
		node.dir === "col" ? "col" : node.dir === "row" ? "row" : undefined;
	if (!dir) return undefined;
	const sizes = Array.isArray(node.sizes) ? node.sizes : [];
	const children: TileNode[] = [];
	const kept: number[] = [];
	node.children.forEach((child, index) => {
		const clean = sanitizeTile(child, depth + 1);
		if (!clean) return;
		children.push(clean);
		const size = Number(sizes[index]);
		kept.push(Number.isFinite(size) && size > 0 ? size : 1);
	});
	if (!children.length) return undefined;
	if (children.length === 1) return children[0];
	return { type: "split", dir, children, sizes: normalizeSizes(kept) };
}

/** Drop hidden tiles, keeping every other tile's share of its split. */
export function withoutTiles(
	node: TileNode | undefined,
	hidden: ReadonlySet<string>,
): TileNode | undefined {
	if (!node) return undefined;
	if (node.type === "leaf") return hidden.has(node.id) ? undefined : node;
	const children: TileNode[] = [];
	const sizes: number[] = [];
	node.children.forEach((child, index) => {
		const kept = withoutTiles(child, hidden);
		if (!kept) return;
		children.push(kept);
		sizes.push(node.sizes[index] ?? 1);
	});
	if (children.length === 0) return undefined;
	if (children.length === 1) return children[0];
	if (children.every((child, index) => child === node.children[index]))
		return node;
	return { ...node, children, sizes: normalizeSizes(sizes) };
}

function sanitizePresets(value: unknown): WorkspaceLayoutPreset[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.slice(0, 50).flatMap((preset) => {
		if (!preset || typeof preset !== "object") return [];
		const { id, name, draftIds, tile } = preset as Record<string, unknown>;
		if (!validId(id) || typeof name !== "string" || !name.trim()) return [];
		const clean = sanitizeTile(tile);
		return [
			{
				id,
				name: name.trim().slice(0, 60),
				draftIds: Array.isArray(draftIds)
					? draftIds.filter(validId)
					: collectTileIds(clean),
				...(clean ? { tile: clean } : {}),
			},
		];
	});
}

/** The `state` message the Grid posts, as the layout to persist. */
export function gridLayoutFromMessage(message: {
	sessionIds?: unknown;
	layout?: unknown;
	tile?: unknown;
	maximizedId?: unknown;
	focusedId?: unknown;
	presets?: unknown;
	aliases?: unknown;
}): GridLayoutState {
	const tile = sanitizeTile(message.tile);
	const draftIds = tile
		? collectTileIds(tile)
		: Array.isArray(message.sessionIds)
			? message.sessionIds.filter(validId)
			: [];
	const docked = new Set(draftIds);
	const aliases: Record<string, string> = {};
	if (message.aliases && typeof message.aliases === "object")
		for (const [id, sessionId] of Object.entries(message.aliases))
			if (docked.has(id) && validId(sessionId) && sessionId !== id)
				aliases[id] = sessionId;
	const layout =
		typeof message.layout === "string" && LAYOUTS.has(message.layout)
			? (message.layout as GridLayoutState["layout"])
			: "auto";
	const presets = sanitizePresets(message.presets);
	return {
		draftIds,
		layout,
		...(tile ? { tile } : {}),
		...(validId(message.maximizedId) && docked.has(message.maximizedId)
			? { maximizedId: message.maximizedId }
			: {}),
		...(validId(message.focusedId) && docked.has(message.focusedId)
			? { focusedId: message.focusedId }
			: {}),
		...(presets ? { presets } : {}),
		...(Object.keys(aliases).length ? { aliases } : {}),
	};
}

/** The saved layout as the Grid gets it: chats being deleted are left out. */
export function gridLayoutWithout(
	state: GridLayoutState,
	hidden: ReadonlySet<string>,
): GridLayoutState {
	const keep = (id?: string) => (id && !hidden.has(id) ? id : undefined);
	const tile = withoutTiles(state.tile, hidden);
	return {
		...state,
		draftIds: (state.draftIds ?? []).filter((id) => !hidden.has(id)),
		tile,
		maximizedId: keep(state.maximizedId),
		focusedId: keep(state.focusedId),
	};
}

/** Context-metadata keys the daemon sets on sessions that are not chats a
 * person started (Task/ChatTask sub-agents, follow-up routing, side
 * answers, background tasks). */
const BACKGROUND_KEYS = [
	"subagent",
	"subagentRunId",
	"parentRunId",
	"taskId",
	"backgroundTask",
	"followUpRouter",
	"sideAnswer",
] as const;

/** Grid item flags for a session: orchestration children are user chats;
 * anything flagged as a sub-agent or background task is not (the Grid's
 * "Add chats" list leaves those out). */
export function sessionChatFlags(
	metadata: Record<string, unknown> | undefined,
): { orchestrationChild?: true; background?: true } {
	if (!metadata) return {};
	if (metadata.orchestrationChild) return { orchestrationChild: true };
	return BACKGROUND_KEYS.some((key) => Boolean(metadata[key]))
		? { background: true }
		: {};
}
