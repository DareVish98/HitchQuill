/**
 * Library → Activity: what waits on the person (approvals, with Approve once
 * and Deny), how the home folder's daemon is doing (the chats it runs, the
 * runs that did not finish, with Stop and Resume), the agents' tasks under
 * each running chat, and the processes agents started.
 */
import type { HitchQuillClient } from "@hitchquill/client";
import { id } from "./check.js";
import {
	errorText,
	failed,
	homeClient,
	ok,
	type Reply,
	redraw,
} from "./library-common.js";
import { type Handlers, type HostContext, handler } from "./types.js";

export type TaskRecord = {
	id: string;
	label: string;
	detail?: string;
	state: "running" | "waiting" | "complete" | "failed" | "cancelled";
	kind: "session" | "task" | "verification";
	children: TaskRecord[];
};

type ManagedTask = {
	taskId: string;
	sessionId: string;
	description?: string;
	status: string;
	error?: string;
	result?: string;
	archivedAt?: string;
};

/** Tasks the person cleared from the list, by id, until the app restarts. */
const cleared = new Set<string>();

const TASK_STATE: Record<string, TaskRecord["state"]> = {
	queued: "waiting",
	running: "running",
	completed: "complete",
	failed: "failed",
	cancelled: "cancelled",
	interrupted: "failed",
};

/** Each running chat with the agents' tasks under it, newest first. */
export function taskTree(
	chats: Array<{
		sessionId: string;
		state: string;
		title?: string;
	}>,
	tasks: ManagedTask[],
	hidden: ReadonlySet<string> = cleared,
): TaskRecord[] {
	const bySession = new Map<string, TaskRecord>();
	for (const chat of chats)
		bySession.set(chat.sessionId, {
			id: chat.sessionId,
			label: chat.title || `Chat ${chat.sessionId.slice(0, 8)}`,
			state: chat.state === "waiting_approval" ? "waiting" : "running",
			kind: "session",
			children: [],
		});
	for (const task of tasks) {
		if (task.archivedAt || hidden.has(task.taskId)) continue;
		const record: TaskRecord = {
			id: task.taskId,
			label: task.description || "A task",
			...(task.error
				? { detail: task.error }
				: task.status === "completed" && task.result
					? { detail: task.result.slice(0, 300) }
					: {}),
			state: TASK_STATE[task.status] ?? "running",
			kind: "task",
			children: [],
		};
		let parent = bySession.get(task.sessionId);
		if (!parent) {
			parent = {
				id: task.sessionId,
				label: `Chat ${task.sessionId.slice(0, 8)}`,
				state: "complete",
				kind: "session",
				children: [],
			};
			bySession.set(task.sessionId, parent);
		}
		parent.children.push(record);
	}
	return [...bySession.values()]
		.filter((record) => !hidden.has(record.id) || record.state === "running")
		.reverse();
}

async function titles(
	client: HitchQuillClient,
): Promise<Map<string, string | undefined>> {
	try {
		const chats = await client.listSessionSummaries();
		return new Map(chats.map((chat) => [chat.id, chat.title]));
	} catch {
		return new Map();
	}
}

async function health(
	client: HitchQuillClient,
	named: Map<string, string | undefined>,
) {
	try {
		const snapshot = await client.daemonHealth();
		const titled = <T extends { sessionId: string }>(item: T) => ({
			...item,
			title: named.get(item.sessionId),
		});
		return {
			connected: true,
			...snapshot,
			chats: snapshot.chats.map(titled),
			problems: snapshot.problems.map(titled),
		};
	} catch (error) {
		return { connected: false, reason: errorText(error) };
	}
}

export async function activityData(context: HostContext) {
	let client: HitchQuillClient;
	try {
		client = await homeClient(context);
	} catch (error) {
		return {
			approvals: [],
			tasks: [],
			processes: [],
			health: { connected: false, reason: errorText(error) },
		};
	}
	const named = await titles(client);
	const [approvals, tasks, processes, state] = await Promise.all([
		client
			.listApprovals()
			.then((result) =>
				result.items
					.map((item) => ({ ...item, title: named.get(item.sessionId) }))
					.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
			)
			.catch(() => []),
		client
			.listTasks()
			.then((result) => result.tasks as ManagedTask[])
			.catch(() => [] as ManagedTask[]),
		client.listTerminals().catch(() => []),
		health(client, named),
	]);
	return {
		approvals,
		tasks: taskTree(
			"chats" in state
				? (state.chats as Array<{
						sessionId: string;
						state: string;
						title?: string;
					}>)
				: [],
			tasks,
		),
		processes,
		health: state,
	};
}

const PROCESS_ACTIONS = {
	"library.interruptProcess": "interrupt",
	"library.restartProcess": "restart",
	"library.closeProcess": "close",
} as const;

export const activityHandlers: Handlers = {
	...Object.fromEntries(
		(["approve", "deny"] as const).map((decision) => [
			`library.${decision}`,
			handler(
				(input) => ({
					runId: id(input.runId, "runId"),
					requestId: id(input.requestId, "requestId"),
				}),
				async ({ runId, requestId }, context): Promise<Reply> => {
					const client = await homeClient(context);
					const item = (await client.listApprovals()).items.find(
						(entry) => entry.runId === runId && entry.requestId === requestId,
					);
					if (!item)
						return failed("That question was already answered.", ["activity"]);
					await client.decideApproval({
						sessionId: item.sessionId,
						runId,
						requestId,
						decision,
						choice: decision === "approve" ? "this-time" : "deny",
					});
					return redraw("activity");
				},
			),
		]),
	),
	"library.stopChat": handler(
		(input) => ({ sessionId: id(input.sessionId, "sessionId") }),
		async ({ sessionId }, context): Promise<Reply> => {
			try {
				await (await homeClient(context)).interruptNow(sessionId);
			} catch {
				return failed(
					"Could not stop that chat. Start HitchQuill again; saved work is kept and the chat can be resumed.",
					["activity"],
				);
			}
			return redraw("activity");
		},
	),
	"library.resumeChat": handler(
		(input) => ({ sessionId: id(input.sessionId, "sessionId") }),
		async ({ sessionId }, context): Promise<Reply> => {
			const handle = await (await homeClient(context)).resumeSession({
				sessionId,
				intent: "resume",
			});
			void (async () => {
				try {
					for await (const _event of handle.events) {
						// The chat's own view follows the run.
					}
				} catch {
					// The chat shows how it ended.
				}
			})();
			return {
				refresh: ["activity"],
				open: { route: "workspace", arg: { sessionId } },
			};
		},
	),
	"library.clearTasks": handler(
		() => ({}),
		async (_params, context): Promise<Reply> => {
			const client = await homeClient(context);
			const { tasks } = await client.listTasks().catch(() => ({ tasks: [] }));
			for (const task of tasks as ManagedTask[])
				if (task.status !== "running" && task.status !== "queued")
					cleared.add(task.taskId);
			return redraw("activity");
		},
	),
	"library.reviewTask": handler(
		(input) => ({ id: id(input.id, "id") }),
		async ({ id: taskId }, context): Promise<Reply> => {
			const client = await homeClient(context);
			const { tasks } = await client.listTasks();
			const task = (tasks as ManagedTask[]).find(
				(item) => item.taskId === taskId,
			);
			if (!task) return failed("That task is gone.", ["activity"]);
			return {
				open: { route: "workspace", arg: { sessionId: task.sessionId } },
			};
		},
	),
	"library.attachProcess": handler(
		(input) => ({ id: id(input.id, "id") }),
		async ({ id: terminalId }, context) => {
			const snapshot = (await (
				await homeClient(context)
			).snapshotTerminal({
				terminalId,
				limitBytes: 200_000,
			})) as { output?: Array<{ data?: unknown }> };
			const text = (snapshot.output ?? [])
				.map((chunk) => (typeof chunk.data === "string" ? chunk.data : ""))
				.join("");
			// Terminal colours and cursor moves, which a plain view cannot draw.
			return {
				output: text
					// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escapes
					.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
					// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escapes
					.replace(/\u001b\][^\u0007]*\u0007/g, "")
					.slice(-100_000),
			};
		},
	),
	...Object.fromEntries(
		Object.entries(PROCESS_ACTIONS).map(([name, what]) => [
			name,
			handler(
				(input) => ({ id: id(input.id, "id") }),
				async ({ id: terminalId }, context): Promise<Reply> => {
					const client = await homeClient(context);
					if (what === "interrupt")
						await client.signalTerminal({ terminalId, signal: "SIGINT" });
					else if (what === "restart") await client.restartTerminal(terminalId);
					else await client.closeTerminal(terminalId);
					return redraw("activity");
				},
			),
		]),
	),
	"library.restartDaemon": handler(
		() => ({}),
		async (_params, context): Promise<Reply> => {
			try {
				await (await homeClient(context)).restart();
			} catch (error) {
				return failed(`HitchQuill could not start again: ${errorText(error)}`, [
					"activity",
				]);
			}
			return ok("HitchQuill started again. Your chats are saved.", [
				"activity",
			]);
		},
	),
	// Developer tools in the shell; the business view has no buttons for them.
	...Object.fromEntries(
		["createProcess", "shareTerminal", "openTerminal", "verifyAffected"].map(
			(name) => [
				`library.${name}`,
				handler(
					() => ({}),
					(): Reply =>
						failed("Terminals are in HitchQuill Code's developer view."),
				),
			],
		),
	),
};
