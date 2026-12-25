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

/** A building in the city (a chat folder, or an orchestration's campus), or
 * a piece of work set up to run on its own (a scheduled task, cloud task or
 * background agent), which stands beside its folder's building. */
export type SiteInput = {
	id: string;
	kind: "folder" | "schedule" | "agent" | "crew" | "cloud";
	/** What it is: "Folder", "Orchestration", "Scheduled task", "Cloud task", "Background agent". */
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
	/** Why its last run failed, when it did. */
	problem?: string;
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
	/** A folder's building: the folder ("" for chats in no folder). */
	folderId?: string;
	/** A folder's chats: every one, and those running or waiting on you. */
	chats?: number;
	running?: number;
	waiting?: number;
	/** A folder's newest chat, which its building opens. */
	latest?: string;
	/** A folder's chats at a desk (running, waiting, or just stopped). */
	desks?: Room["desks"];
	/** The work beside a folder's building: its schedules, cloud tasks and
	 * background agents. */
	attached?: Array<
		Pick<SiteInput, "id" | "kind" | "name" | "status" | "state" | "job">
	>;
};

/** Work set up to run on its own, and the building it stands beside. */
export type WorkSite = SiteInput & { building: string };

const STATE_RANK: Partial<Record<SiteState, number>> = {
	Waiting: 0,
	Failed: 1,
	Working: 2,
};

/**
 * The city's buildings are the person's chat folders, one each, with a
 * building for chats in no folder when there are any; an orchestration keeps
 * its campus. Scheduled tasks, cloud tasks and background agents are not
 * buildings of their own: each stands beside the folder of the chat it works
 * in (no chat, or a chat in no folder: beside Unfiled).
 */
export function cityBuildings(input: {
	/** Everything listed for the city: orchestrations and running work. */
	sites: SiteInput[];
	chats: ChatInput[];
	folders: FolderInput[];
	membership: Readonly<Record<string, string>>;
	waiting: ReadonlySet<string>;
	now: number;
}): { buildings: SiteInput[]; work: WorkSite[] } {
	const rooms = roomsFor({
		chats: input.chats,
		folders: input.folders,
		membership: input.membership,
		waiting: input.waiting,
		now: input.now,
	});
	const parents = new Map(
		input.chats.map((chat) => [chat.id, chat.parentSessionId]),
	);
	const named = new Set(rooms.map((room) => room.id).filter(Boolean));
	const folderOf = (sessionId: string | undefined): string => {
		let id = sessionId;
		for (let hop = 0; id && hop < 4 && parents.get(id); hop++)
			id = parents.get(id);
		const folder = id ? input.membership[id] : undefined;
		return folder && named.has(folder) ? folder : "";
	};
	const buildingId = (folder: string) => `folder:${folder || "unfiled"}`;
	const work: WorkSite[] = input.sites
		// An orchestration is work in its chat's folder, not a building of its own.
		.filter((site) => site.kind !== "folder")
		.map((site) => ({
			...site,
			building: buildingId(folderOf(site.sessionId)),
		}));
	// The newest chat of each folder, which its building opens.
	const latest = new Map<string, { id: string; at: string }>();
	for (const chat of input.chats) {
		if (chat.sideChat || chat.parentSessionId) continue;
		const key = buildingId(folderOf(chat.id));
		const before = latest.get(key);
		if (!before || chat.updatedAt > before.at)
			latest.set(key, { id: chat.id, at: chat.updatedAt });
	}
	const ofRoom = new Map(rooms.map((room) => [buildingId(room.id), room]));
	// Work in no folder brings the Unfiled building even with no chat there.
	if (work.some((item) => item.building === "folder:unfiled"))
		if (!ofRoom.has("folder:unfiled"))
			ofRoom.set("folder:unfiled", {
				id: "",
				name: "Unfiled",
				total: 0,
				desks: [],
				working: 0,
				waiting: 0,
			});
	const folders: SiteInput[] = [...ofRoom].map(([id, room]) => {
		const attached = work.filter((item) => item.building === id);
		const worst = attached
			.map((item) => item.state)
			.sort((a, b) => (STATE_RANK[a] ?? 9) - (STATE_RANK[b] ?? 9))[0];
		const state: SiteState =
			room.waiting || worst === "Waiting"
				? "Waiting"
				: worst === "Failed"
					? "Failed"
					: room.working || worst === "Working"
						? "Working"
						: "Idle";
		const next = attached
			.filter((item) => item.kind === "schedule" && item.next)
			.map((item) => item.next as string)
			.sort()[0];
		const newest = latest.get(id);
		return {
			id,
			kind: "folder",
			label: room.id ? "Folder" : "Chats in no folder",
			name: room.name,
			status:
				{
					Waiting: "Needs you",
					Failed: "Needs a look",
					Working: "Running",
				}[state as "Waiting"] ?? (room.total ? "Quiet" : "Empty"),
			state,
			job: [
				plural(room.total, "chat", "chats"),
				room.working ? `${room.working} running` : "",
				room.waiting ? `${room.waiting} waiting` : "",
				attached.length
					? plural(attached.length, "task beside it", "tasks beside it")
					: "",
			]
				.filter(Boolean)
				.join(" · "),
			// A busier folder stands taller.
			successes: room.total,
			...(next ? { next } : {}),
			folderId: room.id,
			chats: room.total,
			running: room.working,
			waiting: room.waiting,
			...(newest ? { latest: newest.id } : {}),
			desks: room.desks,
			attached: attached.map(({ id, kind, name, status, state, job }) => ({
				id,
				kind,
				name,
				status,
				state,
				job,
			})),
		};
	});
	return {
		buildings: folders,
		work,
	};
}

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
	/** Scheduled tasks, cloud tasks and agents, each beside its folder. */
	work: WorkSite[];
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
	away?: {
		finished: number;
		failed: number;
		waiting: number;
		since: string;
		/** The chats behind the counts, newest first: the banner lists them. */
		items: Array<{
			sessionId: string;
			chat: string;
			age: string;
			kind: "ok" | "bad";
			/** Runs of this chat in the count (a chat can finish twice). */
			runs: number;
		}>;
	};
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
	/** Scheduled tasks, cloud tasks and agents beside the buildings. */
	work?: WorkSite[];
	folders?: FolderInput[];
	membership?: Readonly<Record<string, string>>;
	/** Runs that failed, for the away summary. */
	failedAt?: string[];
	/** The same failed runs with their chats, for the banner's list. */
	failedRuns?: Array<{ threadId: string; at: string }>;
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
	// A scheduled task's runs are one line, its newest: each run is its own
	// chat ("Scheduled: Sweep · Dec 18, 1:15 PM"), which would fill the list.
	const seenTask = new Set<string>();
	const activity = finished
		.filter((run) => {
			const name = title(run.threadId);
			if (!name.startsWith("Scheduled:")) return true;
			const task = name.split(" · ")[0].replace(/\s*\(\d+ runs?\)$/, "");
			if (seenTask.has(task)) return false;
			seenTask.add(task);
			return true;
		})
		.slice(0, 4)
		.map((run) => ({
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
	const runsSince = (sessionId: string, kind: "ok" | "bad") =>
		kind === "ok"
			? finished.filter(
					(run) =>
						run.threadId === sessionId &&
						after(run.completedAt ?? run.updatedAt),
				).length
			: (input.failedRuns ?? []).filter(
					(run) => run.threadId === sessionId && after(run.at),
				).length;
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
		work: input.work ?? [],
		rooms,
		needs,
		working,
		upNext: [...sites, ...(input.work ?? [])]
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
						items: [
							...finished
								.filter((run) => after(run.completedAt ?? run.updatedAt))
								.map((run) => ({
									sessionId: run.threadId,
									at: run.completedAt ?? run.updatedAt,
									kind: "ok" as const,
								})),
							...(input.failedRuns ?? [])
								.filter((run) => after(run.at))
								.map((run) => ({
									sessionId: run.threadId,
									at: run.at,
									kind: "bad" as const,
								})),
						]
							.sort((a, b) => b.at.localeCompare(a.at))
							// One row a chat, its latest outcome.
							.filter(
								(item, index, all) =>
									all.findIndex(
										(other) => other.sessionId === item.sessionId,
									) === index,
							)
							.slice(0, 8)
							.map(({ sessionId, at, kind }) => ({
								sessionId,
								chat: title(sessionId),
								age: ago(at, now),
								kind,
								// How many of the count this chat makes up.
								runs: runsSince(sessionId, kind),
							})),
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

/* ---------- the companion experiences: incidents, history, memories ---------- */

/** Something wrong with the services the work depends on. Kept apart from
 * the decisions waiting: an incident clears only when its source says so,
 * never because someone looked at it. */
export type Incident = {
	/** Stable per source, e.g. "signin:gitlab", "budget". */
	id: string;
	kind: "signin" | "ratelimit" | "failed" | "runner" | "budget";
	title: string;
	/** The service or work it affects. */
	service: string;
	detail: string;
	/** The recovery the extension runs, by its own name. */
	action: string;
	/** The building it shows at; none means the tower. */
	siteId?: string;
	since?: string;
};

export type McpHealthInput = {
	id: string;
	enabled?: boolean;
	connected?: boolean;
	health?: { state?: string; lastError?: string };
};

const SIGN_IN =
	/\b(401|403)\b|unauthori[sz]ed|forbidden|expired|sign[\s-]?in|log[\s-]?in|re-?auth|oauth|invalid[_\s-]?token|token (has )?expired|needs[_\s-]?auth|auth[_\s-]?required/i;
/** The server's words for a task's sign-in that must be done again. */
const TASK_SIGN_IN =
	/needs to be done again in HitchQuill|sign-?in .*(expired|revoked)/i;
const RATE_LIMIT =
	/rate[\s_-]?limit|\b429\b|too many requests|overloaded|quota exceeded|throttl/i;

/** The incidents the person can act on, from live signals only. */
export function incidentsFor(input: {
	mcps?: McpHealthInput[];
	/** Failed runs, newest first. */
	failed?: Array<{
		threadId: string;
		error?: string;
		completedAt?: string;
		updatedAt: string;
	}>;
	sites?: Array<
		Pick<SiteInput, "id" | "kind" | "name" | "state" | "job"> & {
			sessionId?: string;
			problem?: string;
		}
	>;
	titles?: ReadonlyMap<string, string>;
	/** Cloud tasks could not reach their service since this time. */
	cloudOffline?: { since: string };
	budget?: { usedPercent: number; level: number | null; resetsAt?: string };
	now: number;
}): Incident[] {
	const out: Incident[] = [];
	const sites = input.sites ?? [];
	for (const server of input.mcps ?? []) {
		if (server.enabled === false) continue;
		const state = server.health?.state ?? "";
		const error = server.health?.lastError ?? "";
		const healthy = state === "healthy" || state === "connected";
		if (healthy || !(SIGN_IN.test(state) || SIGN_IN.test(error))) continue;
		out.push({
			id: `signin:${server.id}`,
			kind: "signin",
			title: "Expired sign-in",
			service: server.id,
			detail: "Calls to this connector stop until it is signed in again.",
			action: "Reconnect",
		});
	}
	// A run that hit a rate limit in the last hour, once per chat.
	const hour = input.now - 3_600_000;
	const limited = new Map<string, string>();
	for (const run of input.failed ?? []) {
		const at = run.completedAt ?? run.updatedAt;
		if (Date.parse(at) < hour || !RATE_LIMIT.test(run.error ?? "")) continue;
		if (!limited.has(run.threadId)) limited.set(run.threadId, at);
	}
	for (const [threadId, at] of limited) {
		const site = sites.find((item) => item.sessionId === threadId);
		out.push({
			id: `ratelimit:${threadId}`,
			kind: "ratelimit",
			title: "Rate limit",
			service: site?.name ?? input.titles?.get(threadId)?.trim() ?? "A chat",
			detail: "The model service turned requests away. Open the chat to retry.",
			action: "Open chat",
			...(site ? { siteId: site.id } : {}),
			since: at,
		});
	}
	for (const site of sites) {
		// A task's sign-in that must be done again: every run fails until it
		// is (and the task pauses itself), so say that and go to the sign-ins.
		if (site.problem && TASK_SIGN_IN.test(site.problem)) {
			out.push({
				id: `task-signin:${site.id}`,
				kind: "signin",
				title: "Sign-in needed",
				service: site.name,
				detail:
					"Its runs fail until the sign-in it was given is done again in Library, Sign-ins.",
				action: "Open Sign-ins",
				siteId: site.id,
			});
			continue;
		}
		if (site.state !== "Failed") continue;
		out.push({
			id: `failed:${site.id}`,
			kind: "failed",
			title: site.kind === "cloud" ? "Cloud run failed" : "Run failed",
			service: site.name,
			detail: "The last run failed. Open it to see why and run it again.",
			action: "Inspect",
			siteId: site.id,
		});
	}
	if (input.cloudOffline) {
		const cloud = sites.find((site) => site.kind === "cloud");
		out.push({
			id: "runner",
			kind: "runner",
			title: "Cloud runner unreachable",
			service: "Cloud tasks",
			detail: "Cloud tasks cannot be reached. Their state may be out of date.",
			action: "Check again",
			...(cloud ? { siteId: cloud.id } : {}),
			since: input.cloudOffline.since,
		});
	}
	const budget = input.budget;
	if (budget && (budget.level ?? 0) >= 85) {
		out.push({
			id: "budget",
			kind: "budget",
			title: budget.usedPercent >= 100 ? "Budget reached" : "Budget warning",
			service: "Usage limit",
			detail: `${Math.round(budget.usedPercent)}% of this period's limit is used${
				budget.resetsAt
					? `; it resets ${until(budget.resetsAt, input.now)}`
					: ""
			}.`,
			action: "Review spend",
		});
	}
	return out;
}

/** One day of the city's past, for the replay. */
export type HistoryDay = {
	/** "2026-12-01", local time. */
	day: string;
	floors: number;
	/** Buildings standing by the end of that day. */
	sites: string[];
	/** Runs finished that day. */
	finished: number;
};

const dayKey = (time: number) => {
	const date = new Date(time);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

/** The city as it stood at the end of each of the last `days` days, from
 * finished runs the daemon keeps and when each building first appeared. A
 * building seen before records began stands throughout. */
export function historyFor(input: {
	finished: string[];
	sites: Array<{ id: string; born?: number }>;
	now: number;
	days?: number;
}): HistoryDay[] {
	const days = Math.max(1, Math.min(90, input.days ?? 30));
	const times = input.finished
		.map((iso) => Date.parse(iso))
		.filter(Number.isFinite)
		.sort((a, b) => a - b);
	const out: HistoryDay[] = [];
	const today = new Date(input.now);
	today.setHours(23, 59, 59, 999);
	let index = 0;
	let before = 0;
	const first = new Date(today);
	first.setDate(first.getDate() - days);
	while (index < times.length && (times[index] as number) <= first.getTime()) {
		index++;
		before++;
	}
	for (let back = days - 1; back >= 0; back--) {
		const end = new Date(today);
		end.setDate(end.getDate() - back);
		const stop = end.getTime();
		let finished = 0;
		while (index < times.length && (times[index] as number) <= stop) {
			index++;
			finished++;
		}
		before += finished;
		out.push({
			day: dayKey(stop),
			floors: towerFloors(before),
			sites: input.sites
				.filter((site) => !site.born || site.born <= stop)
				.map((site) => site.id),
			finished,
		});
	}
	return out;
}

/** Something the city keeps: inspected, never announced. */
export type Memory = {
	/** The event's own identity, so each is kept once. */
	id: string;
	kind: "plaque" | "monument" | "veteran";
	title: string;
	detail: string;
	date?: string;
	sessionId?: string;
	url?: string;
	siteId?: string;
};

/** Finished-run milestones that add to the roof. */
export const MILESTONES = [10, 100, 500, 1000] as const;

export function memoriesFor(input: {
	runs: Array<{
		runId?: string;
		threadId: string;
		completedAt?: string;
		updatedAt: string;
		kind?: "primary" | "child";
		artifacts?: Array<{ kind: string; url?: string; label?: string }>;
	}>;
	sites: Array<Pick<SiteInput, "id" | "name" | "successes">>;
	titles?: ReadonlyMap<string, string>;
}): Memory[] {
	const at = (run: { completedAt?: string; updatedAt: string }) =>
		run.completedAt ?? run.updatedAt;
	const runs = input.runs
		.filter((run) => run.kind !== "child")
		.sort((a, b) => at(a).localeCompare(at(b)));
	const title = (id: string) => input.titles?.get(id)?.trim() || "A chat";
	const out: Memory[] = [];
	const merge = runs.find((run) =>
		run.artifacts?.some((item) => item.kind === "merge-request"),
	);
	if (merge) {
		const artifact = merge.artifacts?.find(
			(item) => item.kind === "merge-request",
		);
		out.push({
			id: `plaque:${merge.runId ?? merge.threadId}`,
			kind: "plaque",
			title: "First merge request",
			detail: `Opened from “${title(merge.threadId)}”. The plaque by the entrance marks it.`,
			date: at(merge),
			sessionId: merge.threadId,
			...(artifact?.url ? { url: artifact.url } : {}),
		});
	}
	for (const count of MILESTONES) {
		const run = runs[count - 1];
		if (!run) break;
		out.push({
			id: `monument:${count}`,
			kind: "monument",
			title: `${count} finished runs`,
			detail: `Reached with “${title(run.threadId)}”. The rooftop light marks it.`,
			date: at(run),
			sessionId: run.threadId,
		});
	}
	for (const site of input.sites)
		if (site.successes >= 5)
			out.push({
				id: `veteran:${site.id}`,
				kind: "veteran",
				title: site.name,
				detail: `${site.successes} successful runs. Its office keeps the decorations.`,
				siteId: site.id,
			});
	return out;
}

/** How the person dressed the city. Cosmetic only. */
export type Look = {
	title?: string;
	theme: "Graphite" | "Copper" | "Glacier";
	mascot: "Coral" | "Mint" | "Iris" | "Gold";
	/** Follow the camera past results on return. */
	flyover: boolean;
};
export const THEMES = ["Graphite", "Copper", "Glacier"] as const;
export const MASCOTS = ["Coral", "Mint", "Iris", "Gold"] as const;
export const EQUIPMENT = [
	"Code analysis",
	"Indexing",
	"Research",
	"Testing",
] as const;

/** An agent's nameplate, colour and equipment. It grants nothing. */
export type Persona = {
	name?: string;
	tool?: (typeof EQUIPMENT)[number];
	colour?: (typeof MASCOTS)[number];
};

const cleanText = (value: unknown, max: number) =>
	typeof value === "string"
		? value
				.replace(/\p{Cc}/gu, "")
				.trim()
				.slice(0, max)
		: "";

export function cleanLook(value: unknown, current?: Partial<Look>): Look {
	const input = (value && typeof value === "object" ? value : {}) as Record<
		string,
		unknown
	>;
	const pick = <T extends string>(
		list: readonly T[],
		key: string,
		fallback: T,
	): T =>
		list.includes(input[key] as T)
			? (input[key] as T)
			: list.includes(current?.[key as keyof Look] as T)
				? (current?.[key as keyof Look] as T)
				: fallback;
	const title =
		"title" in input ? cleanText(input.title, 36) : (current?.title ?? "");
	return {
		...(title ? { title } : {}),
		theme: pick(THEMES, "theme", "Graphite"),
		mascot: pick(MASCOTS, "mascot", "Coral"),
		flyover:
			typeof input.flyover === "boolean"
				? input.flyover
				: (current?.flyover ?? true),
	};
}

export function cleanPersona(value: unknown): Persona {
	const input = (value && typeof value === "object" ? value : {}) as Record<
		string,
		unknown
	>;
	const name = cleanText(input.name, 28);
	return {
		...(name ? { name } : {}),
		...(EQUIPMENT.includes(input.tool as Persona["tool"] & string)
			? { tool: input.tool as Persona["tool"] }
			: {}),
		...(MASCOTS.includes(input.colour as Persona["colour"] & string)
			? { colour: input.colour as Persona["colour"] }
			: {}),
	};
}

/** Two buildings trade plots; nothing else moves. */
export function swapPlots(
	plots: Readonly<Record<string, number>>,
	a: string,
	b: string,
): Record<string, number> {
	const next = { ...plots };
	const pa = plots[a];
	const pb = plots[b];
	if (a === b || !Number.isInteger(pa) || !Number.isInteger(pb)) return next;
	next[a] = pb as number;
	next[b] = pa as number;
	return next;
}

/** Buildings of a kind side by side: folders, then orchestrations (and any
 * other kind), each kind in its current order. */
export function groupPlots(
	sites: ReadonlyArray<{ id: string; kind: SiteInput["kind"] }>,
	plots: Readonly<Record<string, number>>,
): Record<string, number> {
	const order: SiteInput["kind"][] = [
		"folder",
		"schedule",
		"crew",
		"cloud",
		"agent",
	];
	const sorted = [...sites].sort(
		(a, b) =>
			order.indexOf(a.kind) - order.indexOf(b.kind) ||
			(plots[a.id] ?? 0) - (plots[b.id] ?? 0),
	);
	return Object.fromEntries(sorted.map((site, i) => [site.id, i]));
}

/** Today's spend for the command centre, or why it is not known. */
export type Spend =
	| { available: true; costUsd: number; requests?: number; at: string }
	| { available: false; at: string };
