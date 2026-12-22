/**
 * The world map's shape: where each island sits and what links cities
 * besides the shell's bridges. Pure functions, so the layout and the links
 * can be checked without a daemon.
 */

import {
	type Bridge,
	bridgesFor,
	type CollaborationLog,
	type Lane,
} from "@shell/cityActivity";
import type { CityRoute, IslandPlot } from "@shell/cityIdentity";

const PERSONAL = "personal";

/* ---------- groups: repositories that sit together in one Git group ---------- */

export type CityGroup = {
	/** The group's path on its host, e.g. `gitlab.example.com/team/infra`. */
	id: string;
	/** Its last segment, for the map. */
	name: string;
	keys: string[];
};

/** `host/a/b/name` from a city key, as path segments; none for others. */
function segmentsOf(key: string): string[] | undefined {
	if (!key.startsWith("git:")) return undefined;
	const parts = key.slice(4).split("/").filter(Boolean);
	return parts.length >= 3 ? parts : undefined;
}

/**
 * Repositories in the same Git group (GitLab group, GitHub owner). A
 * repository whose own group holds no other city joins its parent group
 * when that parent holds repositories itself (`team/misc/tool` with
 * `team/service`), never a group above that: a host or an organisation's
 * top level says nothing about the work.
 */
export function groupsOf(keys: readonly string[]): CityGroup[] {
	const parentOf = new Map<string, string>();
	const direct = new Map<string, string[]>();
	for (const key of keys) {
		const parts = segmentsOf(key);
		if (!parts) continue;
		const parent = parts.slice(0, -1).join("/");
		parentOf.set(key, parent);
		direct.set(parent, [...(direct.get(parent) ?? []), key]);
	}
	const groups = new Map<string, string[]>();
	for (const [key, parent] of parentOf) {
		let id: string | undefined;
		if ((direct.get(parent)?.length ?? 0) >= 2) id = parent;
		else {
			const up = parent.split("/").slice(0, -1);
			// The host and one level below it are too broad to mean anything.
			if (up.length >= 3 && direct.has(up.join("/"))) id = up.join("/");
		}
		if (id) groups.set(id, [...(groups.get(id) ?? []), key]);
	}
	return [...groups]
		.filter(([, members]) => members.length >= 2)
		.map(([id, members]) => ({
			id,
			name: id.split("/").at(-1) ?? id,
			keys: [...members].sort(),
		}))
		.sort((a, b) => a.id.localeCompare(b.id));
}

/* ---------- bridges, with Personal's work across ---------- */

/** Personal under another name while the shell's bridges are worked out:
 * the shell keeps Personal apart, this app draws its work into repositories. */
const AWAY = "\u0000personal";
const alias = (key: string) => (key === PERSONAL ? AWAY : key);
const back = (key: string) => (key === AWAY ? PERSONAL : key);

/**
 * The shell's bridges (shared packages, runs that worked across, what moves
 * now) with Personal treated as any other city: a chat in the home folder
 * that read or edited a repository draws a bridge to it.
 */
export function worldBridges(input: {
	routes: CityRoute[];
	log: CollaborationLog;
	lanes: Lane[];
	cities: string[];
	now: number;
}): Bridge[] {
	const log: CollaborationLog = {};
	for (const [key, entry] of Object.entries(input.log)) {
		const [from = "", to = ""] = key.split(">");
		log[`${alias(from)}>${alias(to)}`] = entry;
	}
	return bridgesFor({
		routes: input.routes,
		log,
		lanes: input.lanes.map((lane) => ({
			...lane,
			from: alias(lane.from),
			to: alias(lane.to),
		})),
		cities: input.cities.map(alias),
		now: input.now,
	}).map((bridge) => ({
		...bridge,
		a: back(bridge.a),
		b: back(bridge.b),
		worked: bridge.worked.map((item) => ({
			...item,
			from: back(item.from),
			to: back(item.to),
		})),
		chats: bridge.chats.map((chat) => ({ ...chat, city: back(chat.city) })),
		lanes: bridge.lanes.map((lane) => ({
			...lane,
			from: back(lane.from),
			to: back(lane.to),
		})),
	}));
}

/* ---------- placement ---------- */

/** The world grid's spacing on screen (world.js's GRID_W / 2, GRID_H / 2). */
const STEP_X = 390;
const STEP_Y = 222.5;
/** The map is wider than it is tall: a step sideways costs less than one up. */
const WIDE = 1.8;

const screen = (plot: IslandPlot) => [
	(plot.x - plot.y) * STEP_X,
	(plot.x + plot.y) * STEP_Y,
];

/** How far apart two plots look on the map, sideways steps counting less. */
export function plotDistance(a: IslandPlot, b: IslandPlot): number {
	const [ax, ay] = screen(a);
	const [bx, by] = screen(b);
	return Math.hypot((ax - bx) / WIDE, ay - by);
}

/** Every plot within `radius` of the middle, nearest first, then left to
 * right and top to bottom so the order never depends on anything else. */
function slots(radius: number): IslandPlot[] {
	const out: IslandPlot[] = [];
	for (let x = -radius; x <= radius; x++)
		for (let y = -radius; y <= radius; y++) out.push({ x, y });
	const origin = { x: 0, y: 0 };
	return out.sort((a, b) => {
		const d = plotDistance(a, origin) - plotDistance(b, origin);
		if (Math.abs(d) > 0.5) return d;
		const [ax, ay] = screen(a);
		const [bx, by] = screen(b);
		return ay - by || bx - ax;
	});
}

/**
 * Where each island sits. Islands a person placed keep their plot. The rest
 * are placed around the middle one (Personal when there is one), the
 * busiest first, each on the free plot nearest the middle and the cities it
 * is linked to: a bridge pulls harder than a shared group. Nearest counts
 * sideways steps for less, so the islands spread across a wide map instead
 * of stacking. Every input is sorted, so the same cities always get the
 * same layout.
 */
export function arrangeIslands(input: {
	keys: string[];
	saved: Record<string, IslandPlot>;
	/** The city in the middle. */
	centre?: string;
	/** How busy or big each city is: higher sits nearer the middle. */
	weight?: Record<string, number>;
	/** Pairs of linked cities, and how strongly (a bridge 2, a group 1). */
	links?: Array<{ a: string; b: string; strength: number }>;
}): Record<string, IslandPlot> {
	const plots: Record<string, IslandPlot> = {};
	const taken = new Set<string>();
	const at = (plot: IslandPlot) => `${plot.x},${plot.y}`;
	for (const key of input.keys) {
		const plot = input.saved[key];
		if (
			plot &&
			Number.isInteger(plot.x) &&
			Number.isInteger(plot.y) &&
			!taken.has(at(plot))
		) {
			plots[key] = { x: plot.x, y: plot.y };
			taken.add(at(plot));
		}
	}
	const weight = input.weight ?? {};
	const centre =
		input.centre && input.keys.includes(input.centre)
			? input.centre
			: undefined;
	const rest = input.keys
		.filter((key) => key !== centre)
		.sort((a, b) => (weight[b] ?? 0) - (weight[a] ?? 0) || a.localeCompare(b));
	const ordered = [...(centre ? [centre] : []), ...rest];
	const radius = Math.min(8, Math.max(2, Math.ceil(Math.sqrt(ordered.length))));
	const free = slots(radius);
	const middle = centre && plots[centre] ? plots[centre] : { x: 0, y: 0 };
	const linked = new Map<string, Array<{ key: string; strength: number }>>();
	for (const link of input.links ?? []) {
		if (link.a === link.b) continue;
		linked.set(link.a, [
			...(linked.get(link.a) ?? []),
			{ key: link.b, strength: link.strength },
		]);
		linked.set(link.b, [
			...(linked.get(link.b) ?? []),
			{ key: link.a, strength: link.strength },
		]);
	}
	for (const key of ordered) {
		if (plots[key]) continue;
		let best: IslandPlot | undefined;
		let bestScore = Number.POSITIVE_INFINITY;
		for (const slot of free) {
			if (taken.has(at(slot))) continue;
			if (key !== centre && centre && slot.x === 0 && slot.y === 0) continue;
			let score = plotDistance(slot, middle);
			for (const other of linked.get(key) ?? []) {
				const there = plots[other.key];
				if (there) score += 0.35 * other.strength * plotDistance(slot, there);
			}
			if (score < bestScore - 0.5) {
				best = slot;
				bestScore = score;
			}
		}
		if (!best) continue;
		plots[key] = best;
		taken.add(at(best));
	}
	return plots;
}
