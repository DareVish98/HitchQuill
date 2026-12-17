/**
 * What the agent in a chat may read of its cloud tasks' logs.
 *
 * The agent never names a chat: the chat is the session its request came from,
 * and the tasks it may read are the ones this chat started. A task id from the
 * model that is not one of them is refused here, before anything is asked of
 * the server (which checks the owner and the chat again).
 */

/** Which of a task's two logs: what the agent did, or what the pod wrote. */
export type LogStream = "activity" | "pod";

export type AgentLogRequest = {
	task?: string;
	query?: string;
	tail: boolean;
	after?: number;
	limit: number;
	/** "activity" when left out. */
	stream?: LogStream;
};

/** The agent's request, from the `cloud_log_request` event the daemon sent.
 * Only these fields are read from it: there is no chat id to take. */
export function requestFromEvent(event: {
	task?: string;
	query?: string;
	tail: boolean;
	after?: number;
	limit: number;
	stream?: string;
}): AgentLogRequest {
	return {
		...(event.task ? { task: event.task } : {}),
		...(event.query ? { query: event.query } : {}),
		tail: event.tail,
		...(event.after !== undefined ? { after: event.after } : {}),
		limit: event.limit,
		stream: event.stream === "pod" ? "pod" : "activity",
	};
}

export type LogTask = {
	id: string;
	status: string;
	chatId?: string;
	/** A short name for the list. */
	title?: string;
};

export type LogPage = {
	chunks: Array<{ seq: number; at: string; text: string }>;
	next: number;
	first: number;
	truncated: boolean;
};
export type LogMatches = {
	matches: Array<{ seq: number; at: string; line: string }>;
	truncated: boolean;
};

export type LogDeps = {
	/** The chat the request came from (the session id), never from the model. */
	chatId: string;
	/** The person's tasks that the server says belong to this chat. */
	tasks(chatId: string): Promise<LogTask[]>;
	read(
		taskId: string,
		options: {
			after?: number;
			limit?: number;
			tail?: boolean;
			q?: string;
			chatId: string;
			stream?: LogStream;
		},
	): Promise<LogPage | LogMatches>;
};

/** Most characters of log text one read hands the model. */
export const AGENT_LOG_MAX_CHARS = 20_000;

export const NOT_FROM_THIS_CHAT =
	"That task was not started from this chat, so its log is not available here. Call read_cloud_task_log with no task to list this chat's cloud tasks.";

const isLive = (status: string) =>
	["queued", "running", "waiting-approval", "claimed"].includes(status);

export function formatTaskList(tasks: LogTask[]): string {
	if (tasks.length === 0)
		return "No cloud tasks have been started from this chat.";
	const lines = tasks.map(
		(task) =>
			`- ${task.id} · ${task.status}${isLive(task.status) ? " (still running)" : ""}${task.title ? ` · ${task.title.replace(/\s+/g, " ").slice(0, 120)}` : ""}`,
	);
	return `Cloud tasks started from this chat (${tasks.length}):\n${lines.join("\n")}\nRead one with read_cloud_task_log and task set to its id. Each has two logs: stream "activity" (the default) is what the agent did and printed, and stream "pod" is what the pod itself wrote to its output (worker and daemon messages, model errors), the one to read when a task seems stuck.`;
}

const streamName = (stream?: LogStream) =>
	stream === "pod" ? "pod log" : "activity log";

function header(task: LogTask, stream?: LogStream): string {
	return `Cloud task ${task.id} (${task.status}${isLive(task.status) ? ", still running: more may be written" : ""}), ${streamName(stream)}${stream === "pod" ? " (what the pod wrote to its output)" : " (what the agent did and printed)"}`;
}

const MASKED_NOTE =
	"Secrets in the log are masked, and its start may be missing if it was long.";

export function formatLogPage(
	task: LogTask,
	page: LogPage,
	request: Pick<AgentLogRequest, "tail" | "stream">,
): string {
	if (page.chunks.length === 0)
		return `${header(task, request.stream)}\nNo ${streamName(request.stream)} has been recorded for this task (it may not have started, keeps no log, or the log expired).${request.stream === "pod" ? "" : ' If it never got going, try stream "pod".'}`;
	// Whole chunks, newest kept when reading the tail, oldest when reading on.
	const ordered = request.tail ? [...page.chunks].reverse() : page.chunks;
	const kept: typeof page.chunks = [];
	let size = 0;
	for (const chunk of ordered) {
		if (kept.length > 0 && size + chunk.text.length > AGENT_LOG_MAX_CHARS)
			break;
		kept.push(chunk);
		size += chunk.text.length;
	}
	kept.sort((a, b) => a.seq - b.seq);
	const low = kept[0]?.seq ?? 0;
	const high = kept.at(-1)?.seq ?? 0;
	const clipped = kept.length < page.chunks.length;
	const notes: string[] = [`Chunks ${low}–${high}.`];
	if (page.truncated)
		notes.push(
			`The start of this log was dropped to stay within the size kept per task; it begins at chunk ${page.first}.`,
		);
	if (request.tail) {
		if (low > page.first)
			notes.push(
				`Earlier text exists: read it with tail false and after ${Math.max(0, low - 1)}, or search with query.`,
			);
		if (clipped)
			notes.push(
				"Some of the older chunks of this page were left out to keep the answer short.",
			);
	} else {
		if (high < page.next || clipped) notes.push(`Read on with after ${high}.`);
		else notes.push(`Read on with after ${page.next} for anything newer.`);
	}
	notes.push(MASKED_NOTE);
	return `${header(task, request.stream)}\n${notes.join(" ")}\n---\n${kept.map((chunk) => chunk.text).join("")}`;
}

export function formatMatches(
	task: LogTask,
	result: LogMatches,
	query: string,
	stream?: LogStream,
): string {
	if (result.matches.length === 0)
		return `${header(task, stream)}\nNo line of the ${streamName(stream)} contains "${query}".`;
	const lines: string[] = [];
	let size = 0;
	let omitted = 0;
	for (const match of result.matches) {
		const line = `[chunk ${match.seq}] ${match.line}`;
		if (lines.length > 0 && size + line.length > AGENT_LOG_MAX_CHARS) {
			omitted++;
			continue;
		}
		lines.push(line);
		size += line.length + 1;
	}
	const notes = [
		`${lines.length} matching line${lines.length === 1 ? "" : "s"}.`,
	];
	if (omitted > 0 || result.truncated)
		notes.push(
			"There are more matches than shown: search for something narrower.",
		);
	notes.push(MASKED_NOTE);
	return `${header(task, stream)}\n${notes.join(" ")}\n---\n${lines.join("\n")}`;
}

/** Messages for the ways a read can fail, in words the model can act on. */
export function describeLogError(error: unknown): string {
	const status = (error as { status?: unknown })?.status;
	if (status === 404)
		return "That task's log is not available: it was not started from this chat, or the task has been removed.";
	if (status === 401 || status === 403)
		return "Not allowed to read that log. The person may need to sign in to cloud tasks again.";
	const message = error instanceof Error ? error.message : String(error);
	return `The log could not be read: ${message.slice(0, 200)}`;
}

/** The agent's read: lists this chat's tasks, or reads one of them. Always
 * returns text for the model; never throws. */
export async function readLogForAgent(
	deps: LogDeps,
	request: AgentLogRequest,
): Promise<string> {
	try {
		if (!deps.chatId) return "This chat has no cloud tasks to read.";
		// The server filters by owner and chat; this keeps only the tasks that
		// really name this chat, whatever it returned.
		const mine = (await deps.tasks(deps.chatId)).filter(
			(task) => task.chatId === deps.chatId,
		);
		if (!request.task) return formatTaskList(mine);
		const task = mine.find((candidate) => candidate.id === request.task);
		if (!task) return NOT_FROM_THIS_CHAT;
		const stream: LogStream = request.stream === "pod" ? "pod" : "activity";
		const result = await deps.read(task.id, {
			chatId: deps.chatId,
			stream,
			...(request.query !== undefined
				? { q: request.query }
				: { tail: request.tail }),
			...(request.after !== undefined ? { after: request.after } : {}),
			limit: request.limit,
		});
		if ("matches" in result)
			return formatMatches(task, result, request.query ?? "", stream);
		return formatLogPage(task, result, { ...request, stream });
	} catch (error) {
		return describeLogError(error);
	}
}
