/**
 * Headquarters without the editor: what the screen shows, from the daemon's
 * approvals, chats and finished runs. The page (media/headquarters/hq.js)
 * only draws this model; every decision is checked again here before it runs.
 */

/** The building grows with finished work: [name, steps needed, what changes]. */
export const LEVELS: ReadonlyArray<readonly [string, number, string]> = [
	[
		"The workshop",
		0,
		"One floor for Comms and Engineering. Your first agents get to work.",
	],
	[
		"The studio",
		5,
		"Planning and Research move in upstairs. An antenna goes up on the roof.",
	],
	[
		"Headquarters",
		15,
		"Three floors, six rooms and a rooftop garden for your team.",
	],
	[
		"The campus",
		30,
		"A server room and a solar-powered annex give background jobs a home.",
	],
	[
		"The skyline",
		60,
		"The archive and control room open above the clouds, with a satellite link.",
	],
];

export type Level = {
	/** 1 to 5. */
	number: number;
	name: string;
	about: string;
	steps: number;
	/** Steps the next level needs, or undefined at the top. */
	next?: number;
	nextName?: string;
};

export function levelFor(steps: number): Level {
	const done = Math.max(0, Math.floor(steps) || 0);
	let index = 0;
	for (let i = 0; i < LEVELS.length; i++)
		if (done >= (LEVELS[i]?.[1] ?? Number.POSITIVE_INFINITY)) index = i;
	const [name, , about] = LEVELS[index] as readonly [string, number, string];
	const following = LEVELS[index + 1];
	return {
		number: index + 1,
		name,
		about,
		steps: done,
		...(following ? { next: following[1], nextName: following[0] } : {}),
	};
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

/** A building in the district: something set up to work on its own. */
export type SiteInput = {
	id: string;
	kind: "schedule" | "agent" | "crew" | "cloud";
	/** What it is: "Scheduled task", "Orchestration", "Cloud task", "Background agent". */
	label: string;
	name: string;
	/** Running, Active, Needs you, Paused, Complete, Ready… */
	status: string;
};

/** The rooms inside, with what each one works on. */
export const ROOMS: ReadonlyArray<readonly [string, string]> = [
	["Writing", "Drafts, release notes, and messages."],
	["Engineering", "Code changes, merge requests, tests, and fixes."],
	["Orchestration", "Coordinated work, child chats, and handoffs."],
	["Research", "Investigations, comparisons, and source review."],
	["Operations", "Scheduled jobs, cloud tasks, and background processes."],
	["Studio", "Documents, spreadsheets, canvases, and published work."],
];

/** The room a chat works in, from what it is and its title. */
export function roomFor(
	title: string,
	hints: { orchestration?: boolean; scheduled?: boolean } = {},
): number {
	if (hints.orchestration) return 2;
	if (hints.scheduled || /^scheduled\b/i.test(title)) return 4;
	if (
		/(code|debug|test|git|retry|fix|engineering|merge|pipeline|bug)/i.test(
			title,
		)
	)
		return 1;
	if (/(research|investigate|compare|analy[sz]e|audit|review)/i.test(title))
		return 3;
	if (
		/(canvas|spreadsheet|design|presentation|deck|artifact|page|slides)/i.test(
			title,
		)
	)
		return 5;
	return 0;
}

/** How far the district has grown, 0 to 100: twelve to start, the rest with
 * finished chats, all of it at sixty. */
export function growthFor(finished: number): number {
	return Math.round(12 + 88 * Math.min(1, Math.max(0, finished) / 60));
}

/** Every building keeps its plot: new ones take the first free plot. */
export function placeSites<T extends SiteInput>(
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
	return { sites: placed, plots: kept };
}

export type HeadquartersModel = {
	greeting: string;
	summary: string;
	mood: Mood;
	level: Level;
	/** Every level: name, finished chats it needs, what it adds. */
	levels: Array<{ name: string; at: number; about: string }>;
	/** How far the district has grown, 0 to 100. */
	growth: number;
	/** "2 runs in progress · 1 approval waiting", or "All quiet." */
	line: string;
	sites: Array<SiteInput & { plot: number }>;
	rooms: Array<{ name: string; about: string }>;
	needs: Array<{
		room: number;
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
		room: number;
		detail: string;
	}>;
	recent: Array<{ sessionId: string; chat: string; age: string }>;
	activity: Array<{ sessionId: string; text: string; age: string }>;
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

const plural = (count: number, one: string, many: string) =>
	`${count} ${count === 1 ? one : many}`;

export function headquartersModel(input: {
	approvals: ApprovalInput[];
	chats: ChatInput[];
	runs: RunInput[];
	now: number;
	name?: string;
	sites?: Array<SiteInput & { plot: number }>;
}): HeadquartersModel {
	const { now } = input;
	// Side chats and sub-chats belong to their parent; the screen lists chats.
	const chats = input.chats.filter(
		(chat) => !chat.sideChat && !chat.parentSessionId,
	);
	const titles = new Map(input.chats.map((chat) => [chat.id, chat.title]));
	// Orchestration steps (sub-chats) and the chats that started them.
	const orchestrationChats = new Set(
		input.chats.flatMap((chat) =>
			chat.parentSessionId && !chat.sideChat
				? [chat.id, chat.parentSessionId]
				: [],
		),
	);
	const title = (id: string) => titles.get(id)?.trim() || "A chat";
	const needs = [...input.approvals]
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
		.map((approval) => ({
			room: roomFor(title(approval.sessionId), {
				orchestration: orchestrationChats.has(approval.sessionId),
			}),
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
			const name = chat.title.trim() || "A chat";
			return {
				sessionId: chat.id,
				chat: name,
				age: ago(chat.updatedAt, now),
				room: roomFor(name, {
					orchestration: step || orchestrationChats.has(chat.id),
				}),
				detail: step
					? `Step of ${title(chat.parentSessionId as string)}`
					: "Chat in progress",
			};
		});
	const recent = byRecent.slice(0, 4).map((chat) => ({
		sessionId: chat.id,
		chat: chat.title.trim() || "A chat",
		age: ago(chat.updatedAt, now),
	}));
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
		level: levelFor(finished.length),
		levels: LEVELS.map(([name, at, about]) => ({ name, at, about })),
		growth: growthFor(finished.length),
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
		sites: input.sites ?? [],
		rooms: ROOMS.map(([name, about]) => ({ name, about })),
		needs,
		working,
		recent,
		activity,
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
