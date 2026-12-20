import type { CityRoute } from "./cityIdentity";

/** Personal's key (as cityIdentity's PERSONAL_CITY; a type import keeps this
 * file loadable on its own by the tests and the preview). */
const PERSONAL_CITY = "personal";

/**
 * Work between repository cities, read from HitchQuill's own run events: an
 * agent in one city that reads, searches or edits files in another city's
 * folders. Nothing outside HitchQuill is watched, and only the kind of work
 * and the city it reached are kept (never paths, commands or output).
 * Personal stays apart: its work never draws a bridge to a repository.
 */

/** What a lane shows: investigating (a drone), working, delivering a
 * result back, or a step of an orchestration working across. */
export type LaneKind = "investigate" | "work" | "deliver" | "orchestrate";

export type Touch = {
	to: string;
	kind: "investigate" | "work";
	at: number;
};

type RunEventLike = {
	kind: string;
	recordedAt?: string;
	payload?: {
		agentEvent?: { type: string; request?: Record<string, unknown> };
		artifact?: unknown;
	};
};

const READS = new Set([
	"readFile",
	"readDocument",
	"semanticSearch",
	"grepSearch",
	"glob",
	"listDir",
	"gitInfo",
]);
const WRITES = new Set([
	"writeFile",
	"applyPatch",
	"searchReplace",
	"writeDocument",
	"editBatch",
	"run",
	"gitRebasePush",
]);

const absolute = (value: unknown): value is string =>
	typeof value === "string" &&
	(value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value));

/** The absolute folders a tool call names (relative ones stay at home). */
function placesOf(request: Record<string, unknown>): string[] {
	const places: string[] = [];
	for (const field of ["path", "cwd", "directory", "root"])
		if (absolute(request[field])) places.push(request[field]);
	for (const field of ["paths", "files"]) {
		const list = request[field];
		if (Array.isArray(list))
			for (const item of list.slice(0, 20)) {
				const path =
					item && typeof item === "object"
						? (item as Record<string, unknown>).path
						: item;
				if (absolute(path)) places.push(path);
			}
	}
	return places;
}

/**
 * The other cities one batch of a run's events reached, and how: reading
 * and searching investigate, editing and running commands work. `owner`
 * says which city a folder belongs to.
 */
export function touchesFrom(
	events: readonly RunEventLike[],
	home: string,
	owner: (place: string) => string,
): Touch[] {
	if (home === PERSONAL_CITY) return [];
	const touches: Touch[] = [];
	for (const event of events) {
		if (event.kind !== "run.output") continue;
		const agent = event.payload?.agentEvent;
		if (agent?.type !== "tool_request" || !agent.request) continue;
		const tool = String(agent.request.tool ?? "");
		const kind = READS.has(tool)
			? "investigate"
			: WRITES.has(tool)
				? "work"
				: undefined;
		if (!kind) continue;
		const at = Date.parse(event.recordedAt ?? "") || Date.now();
		for (const place of placesOf(agent.request)) {
			const to = owner(place);
			if (to === home || to === PERSONAL_CITY) continue;
			touches.push({ to, kind, at });
		}
	}
	return touches;
}

/** One run being watched for work in other cities. */
export type RunTrack = {
	home: string;
	threadId: string;
	title?: string;
	/** A step of an orchestration: its work across is drawn as a delegation. */
	orchestration: boolean;
	cursor: number;
	/** The last time it reached each city, and how. */
	reached: Record<string, { kind: Touch["kind"]; at: number }>;
	/** When it finished, if it completed (a result goes back home). */
	deliveredAt?: number;
	ended?: boolean;
};

/** How long after the last touch a lane keeps moving, and a delivery runs. */
export const LIVE_MS = 3 * 60_000;
export const DELIVER_MS = 90_000;

export type Lane = {
	from: string;
	to: string;
	kind: LaneKind;
	/** The chats doing it, for the bridge's details. */
	threads: string[];
};

/** What is moving now: one lane per direction and kind, however many runs. */
export function lanesNow(tracks: Iterable<RunTrack>, now: number): Lane[] {
	const lanes = new Map<string, Lane>();
	const add = (from: string, to: string, kind: LaneKind, thread: string) => {
		const id = `${from}>${to}>${kind}`;
		const lane = lanes.get(id) ?? { from, to, kind, threads: [] };
		if (!lane.threads.includes(thread)) lane.threads.push(thread);
		lanes.set(id, lane);
	};
	for (const track of tracks)
		for (const [to, last] of Object.entries(track.reached)) {
			if (track.deliveredAt !== undefined) {
				if (now - track.deliveredAt < DELIVER_MS)
					add(to, track.home, "deliver", track.threadId);
				continue;
			}
			if (track.ended || now - last.at > LIVE_MS) continue;
			add(
				track.home,
				to,
				track.orchestration ? "orchestrate" : last.kind,
				track.threadId,
			);
		}
	return [...lanes.values()].sort(
		(a, b) =>
			a.from.localeCompare(b.from) ||
			a.to.localeCompare(b.to) ||
			a.kind.localeCompare(b.kind),
	);
}

/** Work across, remembered: how many runs in `from` reached `to`, and when. */
export type Collaboration = {
	count: number;
	lastAt: number;
	chats: Array<{ threadId: string; title?: string; at: number }>;
};
export type CollaborationLog = Record<string, Collaboration>;

/** Records that a run reached another city (once per run and city). */
export function remember(
	log: CollaborationLog,
	from: string,
	to: string,
	chat: { threadId: string; title?: string },
	at: number,
): CollaborationLog {
	const key = `${from}>${to}`;
	const before = log[key] ?? { count: 0, lastAt: 0, chats: [] };
	const chats = [
		{ ...chat, at },
		...before.chats.filter((item) => item.threadId !== chat.threadId),
	].slice(0, 6);
	return {
		...log,
		[key]: {
			count: before.count + 1,
			lastAt: Math.max(before.lastAt, at),
			chats,
		},
	};
}

/** A bridge between two cities, once per pair, with the evidence each way. */
export type Bridge = {
	a: string;
	b: string;
	/** Packages one side publishes and the other depends on, by direction. */
	packages: Array<{ from: string; to: string; via: string[] }>;
	/** Runs that worked across, by direction. */
	worked: Array<{ from: string; to: string; count: number; lastAt: number }>;
	chats: Array<{ city: string; threadId: string; title?: string; at: number }>;
	lanes: Lane[];
	/** 1 for a bridge used in the last day, fading to 0.35 over a month
	 * (never below 0.6 while a manifest dependency holds it up). */
	freshness: number;
	/** Stroke width, wider the more often the two worked together. */
	width: number;
	/** An orchestration's delegation with no other evidence: it goes when it ends. */
	temporary: boolean;
};

const DAY = 86_400_000;

/**
 * Every bridge: manifest dependencies, work across and what moves now, one
 * per pair of cities. A chain (A to B, B to C) never makes an A to C bridge.
 */
export function bridgesFor(input: {
	routes: CityRoute[];
	log: CollaborationLog;
	lanes: Lane[];
	cities: string[];
	now: number;
}): Bridge[] {
	const known = new Set(input.cities);
	const bridges = new Map<string, Bridge>();
	const get = (x: string, y: string) => {
		const [a, b] = x < y ? [x, y] : [y, x];
		const id = `${a}|${b}`;
		let bridge = bridges.get(id);
		if (!bridge) {
			bridge = {
				a,
				b,
				packages: [],
				worked: [],
				chats: [],
				lanes: [],
				freshness: 0.35,
				width: 1,
				temporary: false,
			};
			bridges.set(id, bridge);
		}
		return bridge;
	};
	const ok = (x: string, y: string) =>
		x !== y &&
		known.has(x) &&
		known.has(y) &&
		x !== PERSONAL_CITY &&
		y !== PERSONAL_CITY;
	for (const route of input.routes)
		if (ok(route.from, route.to))
			get(route.from, route.to).packages.push({
				from: route.from,
				to: route.to,
				via: route.via,
			});
	for (const [key, entry] of Object.entries(input.log)) {
		const [from, to] = key.split(">");
		if (!from || !to || !ok(from, to)) continue;
		const bridge = get(from, to);
		bridge.worked.push({ from, to, count: entry.count, lastAt: entry.lastAt });
		for (const chat of entry.chats) bridge.chats.push({ city: from, ...chat });
	}
	for (const lane of input.lanes)
		if (ok(lane.from, lane.to)) get(lane.from, lane.to).lanes.push(lane);
	for (const bridge of bridges.values()) {
		const count = bridge.worked.reduce((sum, item) => sum + item.count, 0);
		const last = Math.max(0, ...bridge.worked.map((item) => item.lastAt));
		const age = last ? input.now - last : Number.POSITIVE_INFINITY;
		bridge.width = Math.min(3, 1 + Math.log2(1 + count) / 2);
		bridge.freshness = bridge.lanes.length
			? 1
			: age < DAY
				? 1
				: age < 30 * DAY
					? 1 - (0.65 * (age - DAY)) / (29 * DAY)
					: 0.35;
		// A dependency in the manifests keeps a bridge in view however old the work.
		if (bridge.packages.length)
			bridge.freshness = Math.max(0.6, bridge.freshness);
		bridge.freshness = Math.round(bridge.freshness * 100) / 100;
		bridge.chats.sort((x, y) => y.at - x.at).splice(6);
		bridge.temporary =
			!bridge.packages.length &&
			!bridge.worked.length &&
			bridge.lanes.every((lane) => lane.kind === "orchestrate");
	}
	return [...bridges.values()].sort(
		(x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b),
	);
}
