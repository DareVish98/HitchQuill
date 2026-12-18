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

export type HeadquartersModel = {
	greeting: string;
	summary: string;
	mood: Mood;
	level: Level;
	/** Every level, for the Evolution view: name, finished chats it needs, what it adds. */
	levels: Array<{ name: string; at: number; about: string }>;
	needs: Array<{
		requestId: string;
		sessionId: string;
		chat: string;
		reason: string;
		command?: string;
		age: string;
	}>;
	working: Array<{ sessionId: string; chat: string; age: string }>;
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
	const working = byRecent
		.filter((chat) => chat.isRunning)
		.map((chat) => ({
			sessionId: chat.id,
			chat: chat.title.trim() || "A chat",
			age: ago(chat.updatedAt, now),
		}));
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
