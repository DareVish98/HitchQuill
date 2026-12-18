/**
 * Headquarters without the editor: what the screen shows, from the daemon's
 * approvals, chats and finished runs. The page (media/headquarters/hq.js)
 * only draws this model; every decision is checked again here before it runs.
 */

/**
 * How the city grows. History shapes the skyline: finished work adds floors
 * and keeps them. Nothing here is shown as a number, level or bar; these are
 * tuning values, kept in one place.
 */
export const GROWTH = {
	/** Finished chats behind the tower's floors: 1 + floor(sqrt(n / perFloor)). */
	perFloor: 2,
	maxFloors: 27,
	/** A facility's own height from its successful runs, the same way. */
	perSiteFloor: 2,
	maxSiteFloors: 7,
	/** Seconds a new facility shows its crane. */
	constructionSeconds: 10,
	/** Stopped chats a room keeps at a desk, and for how long. */
	recentDesks: 3,
	recentHours: 6,
	/** Offices the cutaway has room for (two a floor, three floors). */
	offices: 6,
} as const;

/** The tower's floors: one to start, more as finished work adds up. */
export function towerFloors(finished: number): number {
	const done = Math.max(0, Math.floor(finished) || 0);
	return Math.min(
		GROWTH.maxFloors,
		1 + Math.floor(Math.sqrt(done / GROWTH.perFloor)),
	);
}

/** A facility's floors from its own successful runs. */
export function siteFloors(successes: number): number {
	const done = Math.max(0, Math.floor(successes) || 0);
	return Math.min(
		GROWTH.maxSiteFloors,
		1 + Math.floor(Math.sqrt(done / GROWTH.perSiteFloor)),
	);
}

/** The cutaway's size (1 to 5, the art's own scale), the same height as the
 * tower outside: one storey per floor up to four, then the full cutaway (three
 * office storeys, Cloud jobs, Archive, Command centre) from six floors up. A
 * taller tower shows its busiest offices; the rest are in the directory. */
export function insideScale(floors: number): number {
	if (floors >= 6) return 5;
	if (floors >= 4) return 4;
	return Math.max(1, Math.min(3, Math.floor(floors)));
}

/** The building's face: what is going on, in one word. */
export type Mood = "alert" | "working" | "ready" | "happy" | "resting";

export function moodFor(state: {
	waiting: number;
	working: number;
	finishedToday: number;
}): Mood {
	if (state.waiting > 0) return "alert";
	if (state.working > 0) return "working";
	if (state.finishedToday > 0) return "happy";
	return "ready";
}

export function greeting(hour: number, name?: string): string {
	const part = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
	const first = name?.includes("@") ? undefined : name?.trim().split(/\s+/)[0];
	return first ? `Good ${part}, ${first}.` : `Good ${part}.`;
}

export type ApprovalInput = {
	requestId: string;
	sessionId: string;
	runId: string;
	reason: string;
	command?: string;
	args?: string[];
	createdAt: string;
};

export type ChatInput = {
	id: string;
	title: string;
	updatedAt: string;
	isRunning: boolean;
	parentSessionId?: string;
	sideChat?: boolean;
};

export type RunInput = {
	threadId: string;
	kind: "primary" | "child";
	completedAt?: string;
	updatedAt: string;
};

/** A chat folder, as the Workspace keeps it. */
export type FolderInput = {
	id: string;
	name: string;
	parentId?: string;
	kind?: "orchestration";
};

/** What a facility or step is doing, in the city's words. */
export type SiteState =
	"Working" | "Waiting" | "Failed" | "Complete" | "Paused" | "Idle" | "Blocked";

/** A run's or step's status, in the city's words. A step held for others it
 * starts after is Blocked; never inferred from time. */
export function siteState(
	status: string | undefined,
	options: { held?: boolean; after?: number; stopped?: boolean } = {},
): SiteState {
	switch (status) {
		case "completed":
		case "done":
			return "Complete";
		case "failed":
			return "Failed";
		case "running":
		case "starting":
			return options.stopped ? "Paused" : "Working";
		case "waiting_approval":
		case "waiting_input":
		case "needs_input":
			return "Waiting";
		case "cancelled":
		case "interrupted":
		case "stopped":
			return "Paused";
	}
	if (options.stopped) return "Paused";
	if ((options.held || status === "queued") && (options.after ?? 0) > 0)
		return "Blocked";
	return "Idle";
}

/** A building in the city: something set up to work on its own. */
export type SiteInput = {
	id: string;
	kind: "schedule" | "agent" | "crew" | "cloud";
	/** What it is: "Scheduled task", "Orchestration", "Cloud task", "Background agent". */
	label: string;
	name: string;
	/** Running, Active, Needs you, Paused, Complete, Ready… */
	status: string;
	state: SiteState;
	/** One line on what it does or is doing. */
	job: string;
	/** Successful runs, each counted once: they raise the building. */
	successes: number;
	/** A schedule's next run. */
	next?: string;
	/** The chat it works in, when it has one. */
	sessionId?: string;
	/** An orchestration's steps, with the steps each one starts after. */
	children?: Array<{
		id: string;
		title: string;
		state: SiteState;
		job: string;
		after: string[];
	}>;
	/** When the city first saw it (ms), for its construction. */
	born?: number;
};

/** One office in the tower: a chat folder, its desks and its history. */
export type Room = {
	/** The folder's id; "" for chats in no folder. */
	id: string;
	name: string;
	/** Every chat filed here (the room's history). */
	total: number;
	/** Chats at a desk: running, waiting on you, or stopped a moment ago. */
	desks: Array<{
		sessionId: string;
		title: string;
		state: "Working" | "Waiting" | "Idle";
		age: string;
	}>;
	working: number;
	waiting: number;
};

/** Offices from the person's own folders. A chat's desk follows the chat to
 * its folder; orchestration steps and side chats stay out (they live in the
 * Orchestrations page and their campus). */
export function roomsFor(input: {
	chats: ChatInput[];
	folders: FolderInput[];
	membership: Readonly<Record<string, string>>;
	waiting: ReadonlySet<string>;
	now: number;
}): Room[] {
	const orchestration = new Set(
		input.folders
			.filter((folder) => folder.kind === "orchestration")
			.map((folder) => folder.id),
	);
	const named = new Map(
		input.folders
			.filter((folder) => !orchestration.has(folder.id))
			.map((folder) => [folder.id, folder.name.trim() || "Untitled folder"]),
	);
	const recent = input.now - GROWTH.recentHours * 3_600_000;
	const rooms = new Map<string, Room & { latest: string }>();
	const room = (id: string): (Room & { latest: string }) | undefined => {
		if (orchestration.has(id)) return undefined;
		const key = named.has(id) ? id : "";
		let found = rooms.get(key);
		if (!found) {
			found = {
				id: key,
				name: key ? (named.get(key) as string) : "Unfiled",
				total: 0,
				desks: [],
				working: 0,
				waiting: 0,
				latest: "",
			};
			rooms.set(key, found);
		}
		return found;
	};
	// Every folder has its office, even before its first chat.
	for (const id of named.keys()) room(id);
	const chats = input.chats
		.filter((chat) => !chat.sideChat && !chat.parentSessionId)
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	for (const chat of chats) {
		const office = room(input.membership[chat.id] ?? "");
		if (!office) continue;
		office.total++;
		if (chat.updatedAt > office.latest) office.latest = chat.updatedAt;
		const state = input.waiting.has(chat.id)
			? "Waiting"
			: chat.isRunning
				? "Working"
				: "Idle";
		if (state === "Waiting") office.waiting++;
		if (state === "Working") office.working++;
		const idleDesks = office.desks.filter((desk) => desk.state === "Idle");
		if (
			state !== "Idle" ||
			(Date.parse(chat.updatedAt) >= recent &&
				idleDesks.length < GROWTH.recentDesks)
		)
			office.desks.push({
				sessionId: chat.id,
				title: chat.title.trim() || "A chat",
				state,
				age: ago(chat.updatedAt, input.now),
			});
	}
	const order = { Waiting: 0, Working: 1, Idle: 2 } as const;
	return [...rooms.values()]
		.filter((office) => office.id || office.total)
		.map(({ latest, ...office }) => ({
			...office,
			desks: office.desks.sort((a, b) => order[a.state] - order[b.state]),
			latest,
		}))
		.sort(
			(a, b) =>
				b.waiting + b.working - (a.waiting + a.working) ||
				b.latest.localeCompare(a.latest) ||
				a.name.localeCompare(b.name),
		)
		.map(({ latest: _latest, ...office }) => office);
}

/** Every building keeps its plot: new ones take the first free plot. */
export function placeSites<T extends { id: string }>(
	sites: readonly T[],
	plots: Readonly<Record<string, number>>,
): { sites: Array<T & { plot: number }>; plots: Record<string, number> } {
	const kept: Record<string, number> = {};
	for (const site of sites)
		if (Number.isInteger(plots[site.id]))
			kept[site.id] = plots[site.id] as number;
	const used = new Set(Object.values(kept));
	let free = 0;
	const placed = sites.map((site) => {
		if (!Number.isInteger(kept[site.id])) {
			while (used.has(free)) free++;
			kept[site.id] = free;
			used.add(free);
		}
		return { ...site, plot: kept[site.id] as number };
	});
	// A removed building gives its plot back only after the rest are placed,
	// so nothing moves when one goes.
	for (const [id, plot] of Object.entries(plots))
		if (!(id in kept) && Number.isInteger(plot) && !used.has(plot))
			kept[id] = plot;
	return { sites: placed, plots: kept };
}

/** When a building first appears, for its crane. The first look at a city
 * that already has buildings builds nothing: they were there before. */
export function bornTimes(
	ids: readonly string[],
	seen: Readonly<Record<string, number>> | undefined,
	now: number,
): Record<string, number> {
	const next: Record<string, number> = { ...(seen ?? {}) };
	for (const id of ids) if (!(id in next)) next[id] = seen ? now : 0;
	return next;
}

export type HeadquartersModel = {
	greeting: string;
	summary: string;
	mood: Mood;
	/** The tower's floors, from finished work. */
	floors: number;
	/** The cutaway's scale (1 to 5). */
	inside: number;
	/** "2 runs in progress · 1 approval waiting", or "All quiet." */
	line: string;
	/** Each facility, with its plot and its floors from its own successes. */
	sites: Array<SiteInput & { plot: number; floors: number }>;
	rooms: Room[];
	needs: Array<{
		requestId: string;
		sessionId: string;
		chat: string;
		reason: string;
		command?: string;
		age: string;
	}>;
	working: Array<{
		sessionId: string;
		chat: string;
		age: string;
		detail: string;
		step: boolean;
	}>;
	/** Schedules by their next run. */
	upNext: Array<{ id: string; name: string; next: string }>;
	recent: Array<{ sessionId: string; chat: string; age: string }>;
	activity: Array<{ sessionId: string; text: string; age: string }>;
	/** What changed since the last visit, or nothing on a first visit. */
	away?: { finished: number; failed: number; waiting: number; since: string };
};

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function ago(iso: string, now: number): string {
	const then = Date.parse(iso);
	if (!Number.isFinite(then)) return "";
	const minutes = Math.max(0, Math.round((now - then) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	const days = Math.round(hours / 24);
	return days === 1 ? "yesterday" : `${days} days ago`;
}

/** "in 5 min", "in 3 h", "tomorrow", "in 4 days". */
export function until(iso: string, now: number): string {
	const then = Date.parse(iso);
	if (!Number.isFinite(then)) return "";
	const minutes = Math.round((then - now) / 60_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `in ${minutes} min`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `in ${hours} h`;
	const days = Math.round(hours / 24);
	return days === 1 ? "tomorrow" : `in ${days} days`;
}

const plural = (count: number, one: string, many: string) =>
	`${count} ${count === 1 ? one : many}`;

export function headquartersModel(input: {
	approvals: ApprovalInput[];
	chats: ChatInput[];
	runs: RunInput[];
	now: number;
	name?: string;
	sites?: Array<SiteInput & { plot: number }>;
	folders?: FolderInput[];
	membership?: Readonly<Record<string, string>>;
	/** Runs that failed, for the away summary. */
	failedAt?: string[];
	/** The last time the person looked (ms); none on a first visit. */
	lastVisit?: number;
}): HeadquartersModel {
	const { now } = input;
	// Side chats and sub-chats belong to their parent; the screen lists chats.
	const chats = input.chats.filter(
		(chat) => !chat.sideChat && !chat.parentSessionId,
	);
	const titles = new Map(input.chats.map((chat) => [chat.id, chat.title]));
	const title = (id: string) => titles.get(id)?.trim() || "A chat";
	const needs = [...input.approvals]
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
		.map((approval) => ({
			requestId: approval.requestId,
			sessionId: approval.sessionId,
			chat: title(approval.sessionId),
			reason: approval.reason,
			...(approval.command
				? {
						command: [approval.command, ...(approval.args ?? [])]
							.join(" ")
							.slice(0, 200),
					}
				: {}),
			age: ago(approval.createdAt, now),
		}));
	const byRecent = [...chats].sort((a, b) =>
		b.updatedAt.localeCompare(a.updatedAt),
	);
	// Running chats, and running orchestration steps with them.
	const working = [...input.chats]
		.filter((chat) => chat.isRunning && !chat.sideChat)
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
		.map((chat) => {
			const step = Boolean(chat.parentSessionId);
			return {
				sessionId: chat.id,
				chat: chat.title.trim() || "A chat",
				age: ago(chat.updatedAt, now),
				detail: step
					? `Step of ${title(chat.parentSessionId as string)}`
					: "Chat in progress",
				step,
			};
		});
	const recent = byRecent.slice(0, 4).map((chat) => ({
		sessionId: chat.id,
		chat: chat.title.trim() || "A chat",
		age: ago(chat.updatedAt, now),
	}));
	// Each finished run once: the daemon lists a run by its own id.
	const finished = input.runs
		.filter((run) => run.kind === "primary")
		.sort((a, b) =>
			(b.completedAt ?? b.updatedAt).localeCompare(
				a.completedAt ?? a.updatedAt,
			),
		);
	const activity = finished.slice(0, 4).map((run) => ({
		sessionId: run.threadId,
		text: `${title(run.threadId)} finished`,
		age: ago(run.completedAt ?? run.updatedAt, now),
	}));
	const today = new Date(now).toDateString();
	const finishedToday = finished.filter(
		(run) =>
			new Date(run.completedAt ?? run.updatedAt).toDateString() === today,
	).length;
	const sites = input.sites ?? [];
	const rooms = roomsFor({
		chats: input.chats,
		folders: input.folders ?? [],
		membership: input.membership ?? {},
		waiting: new Set(needs.map((item) => item.sessionId)),
		now,
	});
	const floors = towerFloors(finished.length);
	const since = input.lastVisit;
	const after = (iso: string | undefined) =>
		since !== undefined && Date.parse(iso ?? "") > since;
	const summary = `${
		needs.length
			? `${plural(needs.length, "decision", "decisions")} waiting.`
			: "All caught up."
	} ${working.length ? `${plural(working.length, "chat", "chats")} working.` : "Nothing running."}`;
	return {
		greeting: greeting(new Date(now).getHours(), input.name),
		summary,
		mood: moodFor({
			waiting: needs.length,
			working: working.length,
			finishedToday,
		}),
		floors,
		inside: insideScale(floors),
		line:
			[
				working.length
					? `${plural(working.length, "run", "runs")} in progress`
					: "",
				needs.length
					? `${plural(needs.length, "approval", "approvals")} waiting`
					: "",
			]
				.filter(Boolean)
				.join(" · ") || "All quiet.",
		sites: sites.map((site) => ({
			...site,
			floors: siteFloors(site.successes),
		})),
		rooms,
		needs,
		working,
		upNext: sites
			.filter(
				(site) =>
					site.kind === "schedule" && site.next && site.state !== "Paused",
			)
			.sort((a, b) => String(a.next).localeCompare(String(b.next)))
			.slice(0, 4)
			.map((site) => ({
				id: site.id,
				name: site.name,
				next: until(site.next as string, now),
			})),
		recent,
		activity,
		...(since !== undefined
			? {
					away: {
						finished: finished.filter((run) =>
							after(run.completedAt ?? run.updatedAt),
						).length,
						failed: (input.failedAt ?? []).filter(after).length,
						waiting: needs.length,
						since: ago(new Date(since).toISOString(), now),
					},
				}
			: {}),
	};
}

/** Only decisions on approvals the daemon listed, never one the page names. */
export function findApproval<T extends { requestId: string }>(
	approvals: T[],
	requestId: unknown,
): T | undefined {
	return typeof requestId === "string"
		? approvals.find((approval) => approval.requestId === requestId)
		: undefined;
}
