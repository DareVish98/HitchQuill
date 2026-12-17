import { randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import {
	describeSchedule,
	nextRun,
	parseSchedule,
	type Schedule,
} from "@hitchquill/core/schedule";
import { repositoryOrUndefined } from "../cloud.js";
import { parseScheduleText, ScheduleTextError } from "./cron.js";
import { flagText, table, type WorkHost } from "./host-work.js";

/**
 * `hqai schedule`: the same scheduled tasks the app shows in its Scheduled
 * tab. A local task is a saved prompt kept in the app's own file, so the app
 * and the CLI see one list; the app starts it when it is due (the app must be
 * open). A cloud task (--cloud) is kept by the server and runs while this
 * computer is off.
 */

type Permissions = "read-only" | "trusted";

export const EFFORTS = [
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export type Effort = (typeof EFFORTS)[number];

/** Where a local task with no project works. Made private to this person. */
export async function scheduledFolder(
	env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
	const home = env.HOME ?? env.USERPROFILE ?? homedir();
	const folder = join(home, ".hitchquill", "scheduled");
	await mkdir(folder, { recursive: true, mode: 0o700 });
	await chmod(folder, 0o700).catch(() => undefined);
	return folder;
}

/** --effort, checked. An empty value (or none given) means unset. */
function effortFrom(host: WorkHost): Effort | "" | undefined {
	const raw = host.flags.effort;
	if (raw === undefined) return undefined;
	if (raw === "") return "";
	const given = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	if (!EFFORTS.includes(given as Effort))
		throw host.usage(`--effort is one of ${EFFORTS.join(", ")}.`);
	return given as Effort;
}

/** --model, where an empty value clears it. */
function modelFrom(host: WorkHost): string | undefined {
	const raw = host.flags.model;
	return typeof raw === "string" ? raw.trim() : undefined;
}
type RunStatus = "running" | "completed" | "failed" | "skipped" | "waiting";

export type LocalTask = {
	id: string;
	name: string;
	prompt: string;
	/** The project the task works in. "" means no project: a local task needs
	 * none, and runs in `~/.hitchquill/scheduled`. */
	folder: string;
	place: "computer" | "cloud";
	schedule: Schedule;
	permissions: Permissions;
	model?: string;
	effort?: Effort;
	/** `none`: a cloud task whose results stay in the Library. */
	chatMode: "new" | "existing" | "none";
	chatId?: string;
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
	handledThrough: string;
	cloudId?: string;
};

export type LocalRun = {
	id: string;
	taskId: string;
	slot: string;
	startedAt: string;
	kind: "scheduled" | "catch-up" | "manual";
	status: RunStatus;
	sessionId?: string;
	runId?: string;
	reason?: string;
	finishedAt?: string;
	result?: string;
};

/**
 * The app's file. The CLI changes tasks and runs; every other key the app
 * keeps there (`cloudChats`, `delivered`, and any added later) is written back
 * as it was read, as are task and run fields the CLI does not know.
 */
type Contents = {
	version: 1;
	tasks: LocalTask[];
	runs: LocalRun[];
	/** Where each cloud task's results go on this computer, by cloud task id. */
	cloudChats?: Record<string, unknown>;
	[key: string]: unknown;
};

const MAX_TASKS = 25;
const RUNS_KEPT_PER_TASK = 30;
const LOCK_STALE_MS = 30_000;

/** Where the app keeps its scheduled tasks (HITCHQUILL_SCHEDULE_FILE overrides). */
export function scheduleFile(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	if (env.HITCHQUILL_SCHEDULE_FILE)
		return resolve(env.HITCHQUILL_SCHEDULE_FILE);
	const home = env.HOME ?? env.USERPROFILE ?? homedir();
	const support =
		platform === "darwin"
			? join(home, "Library", "Application Support")
			: platform === "win32"
				? (env.APPDATA ?? join(home, "AppData", "Roaming"))
				: (env.XDG_CONFIG_HOME ?? join(home, ".config"));
	return join(
		support,
		"HitchQuill Code",
		"User",
		"globalStorage",
		"hitchquill-dev.hitchquill",
		"scheduled-tasks.json",
	);
}

/** The app's task file, read and changed under the lock the app uses. */
export class TaskFile {
	constructor(
		readonly path: string,
		private readonly now: () => Date = () => new Date(),
	) {}

	async read(): Promise<Contents> {
		try {
			const parsed = JSON.parse(await readFile(this.path, "utf8")) as Contents;
			if (parsed?.version === 1 && Array.isArray(parsed.tasks))
				return {
					...parsed,
					version: 1,
					tasks: parsed.tasks,
					runs: Array.isArray(parsed.runs) ? parsed.runs : [],
				};
		} catch {
			// No file yet: nothing is scheduled.
		}
		return { version: 1, tasks: [], runs: [] };
	}

	async change<T>(change: (contents: Contents) => T): Promise<T> {
		const lock = `${this.path}.lock`;
		await mkdir(dirname(this.path), { recursive: true });
		const until = Date.now() + 10_000;
		for (;;) {
			try {
				await mkdir(lock);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const held = await stat(lock).catch(() => undefined);
				if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS)
					await rm(lock, { recursive: true, force: true });
				else if (Date.now() > until)
					throw new Error(
						"Scheduled tasks are busy in another window. Try again.",
					);
				else await new Promise((done) => setTimeout(done, 25));
			}
		}
		try {
			const contents = await this.read();
			const result = change(contents);
			const known = new Set(contents.tasks.map((task) => task.id));
			const seen = new Map<string, number>();
			contents.runs = contents.runs
				.filter((run) => known.has(run.taskId))
				.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
				.filter((run) => {
					const count = (seen.get(run.taskId) ?? 0) + 1;
					seen.set(run.taskId, count);
					return count <= RUNS_KEPT_PER_TASK;
				})
				.reverse();
			const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
			await writeFile(temporary, JSON.stringify(contents, null, 2), {
				mode: 0o600,
			});
			await rename(temporary, this.path);
			return result;
		} finally {
			await rm(lock, { recursive: true, force: true });
		}
	}

	stamp(): string {
		return this.now().toISOString();
	}
}

/** The task a name or id (or the start of one) points to; the reason when it does not. */
export function findTask<T extends { id: string; name: string }>(
	tasks: T[],
	query: string,
): { task: T } | { error: string } {
	const exact = tasks.filter((task) => task.id === query);
	const lower = query.toLowerCase();
	const named = tasks.filter((task) => task.name.toLowerCase() === lower);
	const prefix = tasks.filter(
		(task) =>
			task.id.startsWith(query) || task.name.toLowerCase().startsWith(lower),
	);
	for (const group of [exact, named, prefix]) {
		if (group.length === 1) return { task: group[0] as T };
		if (group.length > 1)
			return {
				error: `More than one task matches "${query}": ${group
					.map((task) => `${task.name} (${task.id.slice(0, 8)})`)
					.join(", ")}. Use the id.`,
			};
	}
	return { error: `No scheduled task matches "${query}".` };
}

type Row = {
	id: string;
	name: string;
	place: "computer" | "cloud";
	when: string;
	schedule: Schedule;
	next?: string;
	enabled: boolean;
	permissions: Permissions;
	folder: string;
	model?: string;
	effort?: Effort;
	lastRun?: {
		status: string;
		at: string;
		kind?: string;
		reason?: string;
		result?: string;
	};
};

const when = (schedule: Schedule) => describeSchedule(schedule);

function rowOf(task: LocalTask, runs: LocalRun[], now: Date): Row {
	const last = runs
		.filter((run) => run.taskId === task.id)
		.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
	return {
		id: task.id,
		name: task.name,
		place: "computer",
		when: when(task.schedule),
		schedule: task.schedule,
		...(task.enabled
			? { next: nextRun(task.schedule, now).toISOString() }
			: {}),
		enabled: task.enabled,
		permissions: task.permissions,
		folder: task.folder,
		...(task.model ? { model: task.model } : {}),
		...(task.effort ? { effort: task.effort } : {}),
		...(last
			? {
					lastRun: {
						status: last.status,
						at: last.startedAt,
						...(last.kind ? { kind: last.kind } : {}),
						...(last.reason ? { reason: last.reason } : {}),
						...(last.result ? { result: last.result } : {}),
					},
				}
			: {}),
	};
}

function shown(row: Row): string[] {
	return [
		row.id.slice(0, 8),
		row.name,
		row.place === "cloud" ? "cloud" : "this computer",
		projectName(row.folder),
		modelText(row),
		row.enabled ? row.when : `${row.when} (paused)`,
		row.next ? new Date(row.next).toLocaleString() : "-",
		row.lastRun
			? `${row.lastRun.status}${row.lastRun.kind ? ` (${row.lastRun.kind})` : ""}`
			: "-",
	];
}

const HEADER = [
	"ID",
	"NAME",
	"RUNS ON",
	"PROJECT",
	"MODEL",
	"WHEN",
	"NEXT",
	"LAST",
];

const projectName = (folder: string) =>
	folder ? basename(folder) || folder : "No project";

const modelText = (item: { model?: string; effort?: string }) =>
	[item.model, item.effort].filter(Boolean).join(" · ") || "default";

const PERMISSIONS = new Set<string>(["read-only", "trusted"]);

function permissionsFrom(host: WorkHost): Permissions {
	const given = flagText(host.flags.permissions);
	if (host.flags.trusted) return "trusted";
	if (given && !PERMISSIONS.has(given))
		throw host.usage("--permissions is read-only or trusted.");
	return (given as Permissions | undefined) ?? "read-only";
}

function scheduleFrom(host: WorkHost, now: Date): Schedule {
	// A schedule as the app keeps it (what a chat's proposal carries).
	const raw = flagText(host.flags["schedule-json"]);
	if (raw) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw host.usage("--schedule-json is not JSON.");
		}
		const checked = parseSchedule(parsed);
		if (!checked.ok) throw host.usage(checked.error);
		return checked.schedule;
	}
	const text = flagText(host.flags.cron) ?? flagText(host.flags.when);
	if (!text)
		throw host.usage(
			"--cron is required (for example --cron '0 9 * * 1-5' or --cron 'weekdays at 9:30').",
		);
	try {
		return parseScheduleText(text, {
			timezone: flagText(host.flags.tz) ?? flagText(host.flags.timezone),
			now,
		});
	} catch (error) {
		if (error instanceof ScheduleTextError) throw host.usage(error.message);
		throw error;
	}
}

export async function scheduleCommand(
	args: string[],
	host: WorkHost,
	file = new TaskFile(scheduleFile(host.env)),
): Promise<number> {
	const action = args[0] ?? "list";
	const cloud = Boolean(host.flags.cloud);
	const rest = args.slice(1);
	switch (action) {
		case "list":
		case "ls":
			return list(host, file, cloud);
		case "add":
		case "create":
			return add(rest, host, file, cloud);
		case "edit":
		case "update":
			return edit(rest, host, file, cloud);
		case "run":
			return run(rest, host, file, cloud);
		case "pause":
		case "resume":
			return pauseOrResume(action === "resume", rest, host, file, cloud);
		case "logs":
		case "log":
			return logs(rest, host, file, cloud);
		case "rm":
		case "remove":
		case "delete":
			return remove(rest, host, file, cloud);
		default:
			throw host.usage(
				`unknown schedule action: ${action}. Use list, add, edit, run, pause, resume, logs or rm.`,
			);
	}
}

async function cloudRows(host: WorkHost) {
	const agent = host.cloudAgent();
	const tasks = await agent.listScheduledTasks();
	return { agent, tasks };
}

function cloudRow(
	task: Awaited<ReturnType<typeof cloudRows>>["tasks"][number],
) {
	const schedule = task.schedule as Schedule;
	return {
		id: task.id,
		name: task.name,
		place: "cloud" as const,
		when: task.scheduleText || when(schedule),
		schedule,
		...(task.enabled && task.nextRunAt ? { next: task.nextRunAt } : {}),
		enabled: task.enabled,
		permissions: task.permissions,
		folder: task.repository ?? "",
		...(task.modelId ? { model: task.modelId } : {}),
		...(task.effort ? { effort: task.effort } : {}),
	} satisfies Row;
}

async function list(host: WorkHost, file: TaskFile, cloud: boolean) {
	const now = new Date();
	const contents = await file.read();
	const rows: Row[] = cloud
		? []
		: contents.tasks
				.filter((task) => task.place !== "cloud")
				.map((task) => rowOf(task, contents.runs, now));
	let note: string | undefined;
	if (cloud || host.env.HITCHQUILL_API_URL) {
		try {
			rows.push(...(await cloudRows(host)).tasks.map(cloudRow));
		} catch (error) {
			if (cloud) throw error;
			note = `Cloud tasks could not be listed: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	host.out(
		{ tasks: rows, ...(note ? { note } : {}) },
		rows.length === 0
			? 'No scheduled tasks. Add one with: hqai schedule add "<prompt>" --cron "weekdays at 9:30"'
			: `${table(HEADER, rows.map(shown))}${note ? `\n\n${note}` : ""}`,
	);
	return 0;
}

async function add(
	args: string[],
	host: WorkHost,
	file: TaskFile,
	cloud: boolean,
) {
	const prompt = args.join(" ").trim();
	if (!prompt) throw host.usage("Write what the task should do.");
	const now = new Date();
	const schedule = scheduleFrom(host, now);
	const permissions = permissionsFrom(host);
	const name =
		flagText(host.flags.name)?.trim() ||
		(prompt.length > 40 ? `${prompt.slice(0, 37)}...` : prompt);
	const model = modelFrom(host) || undefined;
	const effort = effortFrom(host) || undefined;
	// A local task needs no project: it is tied to one only when asked.
	const given = flagText(host.flags.folder);
	const folder = given ? resolve(given) : "";
	if (cloud) {
		// The project's repository when it has one; otherwise an empty workspace
		// (said outright, as the server asks).
		const repository = host.flags["no-project"]
			? undefined
			: await cloudRepository(host, given);
		const task = await host.cloudAgent().createScheduledTask({
			name,
			prompt,
			...(repository ? { repository } : { workspace: "empty" }),
			permissions,
			schedule: schedule as unknown as Record<string, unknown>,
			...(model ? { modelId: model } : {}),
			...(effort ? { effort } : {}),
		});
		host.out(
			{ task: cloudRow(task) },
			`Scheduled "${task.name}" in the cloud${
				repository
					? ` on ${repository}`
					: ", in an empty workspace (no repository)"
			}: ${task.scheduleText}.`,
		);
		return 0;
	}
	if (permissions === "trusted") await confirmTrusted(host);
	const task = await file.change((contents) => {
		if (contents.tasks.length >= MAX_TASKS)
			throw new Error(
				`You can have ${MAX_TASKS} scheduled tasks. Delete one first.`,
			);
		const stamp = file.stamp();
		const made: LocalTask = {
			id: randomUUID(),
			name,
			prompt,
			folder,
			place: "computer",
			schedule,
			permissions,
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			chatMode: "new",
			enabled: true,
			createdAt: stamp,
			updatedAt: stamp,
			handledThrough: stamp,
		};
		contents.tasks.push(made);
		return made;
	});
	host.out(
		{ task: rowOf(task, [], now) },
		`Scheduled "${task.name}": ${when(task.schedule)}. It starts when HitchQuill is open at that time.`,
	);
	return 0;
}

/**
 * The repository a cloud task uses: --folder's, or the folder the command was
 * typed in. A folder named outright must have one (the CLI cannot bring a
 * folder's files to the cloud; the app can). Undefined: an empty workspace.
 */
async function cloudRepository(
	host: WorkHost,
	given: string | undefined,
): Promise<string | undefined> {
	const repository = (
		await repositoryOrUndefined(resolve(given ?? host.workspace))
	)?.repository;
	if (!repository && given)
		throw host.usage(
			`${given} has no "origin" on an https address, so a cloud task cannot use it. The CLI cannot bring a folder's files to the cloud (the app can): leave out --folder, or add --no-project, for a task that starts in an empty workspace.`,
		);
	return repository;
}

/** Asks before a task may change things with nobody there; --yes answers. */
async function confirmTrusted(host: WorkHost): Promise<void> {
	if (host.flags.yes) return;
	const ok = await host.confirm(
		"A trusted task may edit files and run commands with nobody there to approve them. Continue?",
		false,
	);
	if (!ok)
		throw host.usage(
			"A trusted task needs your confirmation (or --yes). Nothing was saved.",
		);
}

async function edit(
	args: string[],
	host: WorkHost,
	file: TaskFile,
	cloud: boolean,
) {
	const model = modelFrom(host);
	const effort = effortFrom(host);
	const name = flagText(host.flags.name)?.trim();
	const promptFlag = host.flags.prompt;
	const prompt = flagText(promptFlag)?.trim();
	if (promptFlag !== undefined && !prompt)
		throw host.usage("--prompt needs the new prompt.");
	const text =
		flagText(host.flags.cron) ??
		flagText(host.flags.when) ??
		flagText(host.flags["schedule-json"]);
	const folderFlag = host.flags.folder;
	const noProject = Boolean(host.flags["no-project"]);
	const permissions =
		host.flags.permissions !== undefined || host.flags.trusted
			? permissionsFrom(host)
			: undefined;
	const changes =
		model !== undefined ||
		effort !== undefined ||
		Boolean(name) ||
		Boolean(prompt) ||
		Boolean(text) ||
		permissions !== undefined ||
		folderFlag !== undefined ||
		noProject;
	if (!changes)
		throw host.usage(
			"Say what to change: --prompt, --name, --cron, --permissions, --model, --effort, --folder or --no-project. An empty --model or --effort clears it.",
		);
	const schedule = text ? scheduleFrom(host, new Date()) : undefined;
	const target = await pick(host, file, cloud, args[0]);
	if (target.cloud) {
		// An update replaces the whole task: send back everything not changed.
		const { agent, task } = target.cloud;
		let repository = task.repository ?? undefined;
		let bundleId = task.bundleId ?? undefined;
		let baseRef: string | undefined = task.baseRef;
		if (noProject || folderFlag === "") {
			repository = undefined;
			bundleId = undefined;
			baseRef = undefined;
		} else if (typeof folderFlag === "string") {
			repository = await cloudRepository(host, folderFlag);
			bundleId = undefined;
			// The old branch belongs to the old repository.
			if (repository !== task.repository) baseRef = undefined;
		}
		const modelId = model === undefined ? task.modelId : model || undefined;
		const updated = await agent.updateScheduledTask(task.id, {
			name: name || task.name,
			prompt: prompt || task.prompt,
			...(repository ? { repository } : {}),
			...(bundleId ? { bundleId } : {}),
			...(!repository && !bundleId ? { workspace: "empty" as const } : {}),
			...(baseRef ? { baseRef } : {}),
			...(modelId ? { modelId } : {}),
			effort: effort === undefined ? (task.effort ?? null) : effort || null,
			...(task.profile ? { profile: task.profile } : {}),
			permissions: permissions ?? task.permissions,
			schedule:
				(schedule as unknown as Record<string, unknown>) ?? task.schedule,
			enabled: task.enabled,
			version: task.version,
		});
		const row = cloudRow(updated);
		host.out(
			{ task: row },
			`Updated "${updated.name}" in the cloud: ${projectName(row.folder)}, ${modelText(row)}, ${row.when}.`,
		);
		return 0;
	}
	if (permissions === "trusted" && target.local.permissions !== "trusted")
		await confirmTrusted(host);
	const id = target.local.id;
	const updated = await file.change((contents) => {
		const task = contents.tasks.find((entry) => entry.id === id);
		if (!task) throw new Error("That task no longer exists.");
		if (model !== undefined) {
			if (model) task.model = model;
			else delete task.model;
		}
		if (effort !== undefined) {
			if (effort) task.effort = effort;
			else delete task.effort;
		}
		if (name) task.name = name;
		if (prompt) task.prompt = prompt;
		if (permissions) task.permissions = permissions;
		const before = JSON.stringify(task.schedule);
		if (schedule) task.schedule = schedule;
		if (noProject) task.folder = "";
		else if (typeof folderFlag === "string")
			task.folder = folderFlag ? resolve(folderFlag) : "";
		const stamp = file.stamp();
		task.updatedAt = stamp;
		// A new schedule starts from now, as in the app: editing never fires a
		// catch-up run for the moments the old schedule missed.
		if (JSON.stringify(task.schedule) !== before) task.handledThrough = stamp;
		return { ...task };
	});
	host.out(
		{ task: rowOf(updated, [], new Date()) },
		`Updated "${updated.name}": ${projectName(updated.folder)}, ${modelText(updated)}, ${updated.permissions}.`,
	);
	return 0;
}

async function pick(
	host: WorkHost,
	file: TaskFile,
	cloud: boolean,
	query: string | undefined,
) {
	if (!query) throw host.usage("Name the task (its name or id).");
	if (cloud) {
		const { agent, tasks } = await cloudRows(host);
		const found = findTask(tasks, query);
		if ("error" in found) throw host.usage(found.error);
		return { cloud: { agent, task: found.task }, local: undefined } as const;
	}
	const contents = await file.read();
	const found = findTask(
		contents.tasks.filter((task) => task.place !== "cloud"),
		query,
	);
	if ("error" in found) throw host.usage(found.error);
	return { local: found.task, cloud: undefined } as const;
}

async function pauseOrResume(
	resume: boolean,
	args: string[],
	host: WorkHost,
	file: TaskFile,
	cloud: boolean,
) {
	const target = await pick(host, file, cloud, args[0]);
	if (target.cloud) {
		await target.cloud.agent.setScheduledTaskEnabled(
			target.cloud.task.id,
			resume,
		);
		host.out(
			{ id: target.cloud.task.id, enabled: resume },
			`${resume ? "Resumed" : "Paused"} "${target.cloud.task.name}".`,
		);
		return 0;
	}
	const id = target.local.id;
	await file.change((contents) => {
		const task = contents.tasks.find((entry) => entry.id === id);
		if (!task) throw new Error("That task no longer exists.");
		task.enabled = resume;
		task.updatedAt = file.stamp();
		// Resuming does not replay what was missed while it was paused.
		if (resume) task.handledThrough = file.stamp();
	});
	host.out(
		{ id, enabled: resume },
		`${resume ? "Resumed" : "Paused"} "${target.local.name}".`,
	);
	return 0;
}

async function remove(
	args: string[],
	host: WorkHost,
	file: TaskFile,
	cloud: boolean,
) {
	const target = await pick(host, file, cloud, args[0]);
	const task = target.cloud ? target.cloud.task : target.local;
	if (
		!host.flags.yes &&
		!(await host.confirm(
			`Delete "${task.name}" and its run history? This cannot be undone.`,
			false,
		))
	)
		throw host.usage(
			"Deleting needs your confirmation. Run it in a terminal, or add --yes.",
		);
	if (target.cloud)
		await target.cloud.agent.deleteScheduledTask(target.cloud.task.id);
	// Where its results went on this computer goes too, so no stale choice is
	// left (a cloud task's is kept here by its cloud id).
	const chats = [task.id, target.local?.cloudId].filter((key): key is string =>
		Boolean(key),
	);
	const kept = (await file.read()).cloudChats ?? {};
	if (!target.cloud || chats.some((key) => key in kept))
		await file.change((contents) => {
			contents.tasks = contents.tasks.filter((entry) => entry.id !== task.id);
			if (contents.cloudChats) {
				const all = { ...contents.cloudChats };
				for (const key of chats) delete all[key];
				contents.cloudChats = all;
			}
		});
	host.out({ id: task.id, deleted: true }, `Deleted "${task.name}".`);
	return 0;
}

async function run(
	args: string[],
	host: WorkHost,
	file: TaskFile,
	cloud: boolean,
) {
	const target = await pick(host, file, cloud, args[0]);
	if (target.cloud) {
		const started = await target.cloud.agent.runScheduledTaskNow(
			target.cloud.task.id,
		);
		host.out(
			{ run: started },
			`Started "${target.cloud.task.name}" in the cloud (${started.status}). Follow it with: hqai schedule logs ${target.cloud.task.name} --cloud`,
		);
		return 0;
	}
	const task = target.local;
	let run: LocalRun | undefined;
	let sessionId: string = randomUUID();
	const update = (patch: Partial<LocalRun>) =>
		file.change((contents) => {
			const found = contents.runs.find((entry) => entry.id === run?.id);
			if (found) Object.assign(found, patch);
		});
	// No project: the chat works in ~/.hitchquill/scheduled, never the folder the
	// command was typed in.
	const workspace = task.folder || (await scheduledFolder(host.env));
	try {
		const result = await host.withClient(
			async (client) => {
				const permissionMode = await permissionFor(
					client,
					task,
					Boolean(host.flags.unrestricted),
					host,
				);
				const chat = await chatFor(client, task);
				if (chat.note) note(host, chat.note);
				sessionId = chat.sessionId;
				run = await file.change((contents) => {
					const stamp = file.stamp();
					const made: LocalRun = {
						id: randomUUID(),
						taskId: task.id,
						slot: stamp,
						startedAt: stamp,
						kind: "manual",
						status: "running",
						sessionId,
					};
					contents.runs.push(made);
					return made;
				});
				const started = await host.runChat(client, {
					sessionId,
					prompt: task.prompt,
					...(task.permissions === "read-only" ? { mode: "ask" } : {}),
					...(task.model ? { model: task.model } : {}),
					...(task.effort ? { reasoningEffort: task.effort } : {}),
					permissionMode,
					runId: run.id,
					// A chat that is busy takes this after what it is doing.
					...(chat.reuse ? { delivery: "after_run" as const } : {}),
				});
				if (!chat.reuse)
					await client
						.renameSession({ sessionId, title: `Scheduled: ${task.name}` })
						.catch(() => undefined);
				if (chat.keep)
					await file.change((contents) => {
						const own = contents.tasks.find((entry) => entry.id === task.id);
						if (own?.chatMode === "existing" && !own.chatId)
							own.chatId = sessionId;
					});
				return started;
			},
			{ workspace },
		);
		await update({
			sessionId,
			runId: result.runId,
			status: result.exitCode === 0 ? "completed" : "failed",
			finishedAt: file.stamp(),
			...(result.exitCode === 0 ? {} : { reason: "The run did not finish." }),
		});
		return result.exitCode;
	} catch (error) {
		if (run)
			await update({
				sessionId,
				status: "failed",
				finishedAt: file.stamp(),
				reason: error instanceof Error ? error.message : String(error),
			});
		throw error;
	}
}

/** A line for the person beside the run's own output. */
function note(host: WorkHost, text: string): void {
	if (!host.json) process.stderr.write(`${text}\n`);
}

/** Whether this computer has a sandbox to run a task's commands in, asked
 * the way the app asks. Not knowing counts as having one: the task then fails
 * closed, as in the app. */
async function sandboxAvailable(client: HitchQuillClient): Promise<boolean> {
	try {
		return (await client.getCommandPolicy()).sandbox.available;
	} catch {
		return true;
	}
}

/**
 * How much a run may do with nobody there, as the app decides it. Where a
 * trusted task has no sandbox, the app runs its commands unrestricted; here
 * that needs --unrestricted, said outright.
 */
async function permissionFor(
	client: HitchQuillClient,
	task: LocalTask,
	unrestricted: boolean,
	host: WorkHost,
): Promise<"review" | "sandbox" | "unrestricted"> {
	if (task.permissions === "read-only") return "review";
	if (await sandboxAvailable(client)) return "sandbox";
	if (unrestricted) return "unrestricted";
	throw host.usage(
		`"${task.name}" is trusted, and this computer has no sandbox to run its commands in, so it would run them unrestricted: they could change anything you can, with nobody there to approve them. Run it again with --unrestricted to allow that (the app does so when the task is due), or make it read-only with: hqai schedule edit "${task.name}" --permissions read-only`,
	);
}

/**
 * The chat a run goes to, as in the app: its own new chat, or for "Always one
 * chat" the task's chat. A task with no chat yet starts one and keeps it. A
 * chat this command cannot reach is left as the task's chat, and the run uses
 * a new one.
 */
async function chatFor(
	client: HitchQuillClient,
	task: LocalTask,
): Promise<{
	sessionId: string;
	reuse: boolean;
	keep: boolean;
	note?: string;
}> {
	if (task.chatMode !== "existing")
		return { sessionId: randomUUID(), reuse: false, keep: false };
	if (!task.chatId)
		return { sessionId: randomUUID(), reuse: false, keep: true };
	const found = await client.getSession(task.chatId).catch(() => undefined);
	if (found) return { sessionId: task.chatId, reuse: true, keep: false };
	return {
		sessionId: randomUUID(),
		reuse: false,
		keep: false,
		note: `"${task.name}" sends its runs to one chat (${task.chatId}), which this command cannot reach, so this run uses a new chat. The app's runs still go to that chat.`,
	};
}

async function logs(
	args: string[],
	host: WorkHost,
	file: TaskFile,
	cloud: boolean,
) {
	const target = await pick(host, file, cloud, args[0]);
	const limit = Math.max(1, Number(flagText(host.flags.limit) ?? 10) || 10);
	if (target.cloud) {
		const runs = await target.cloud.agent.listScheduledRuns(
			target.cloud.task.id,
			limit,
		);
		host.out(
			{ task: target.cloud.task.id, runs },
			runs.length === 0
				? "This task has not run yet."
				: table(
						["WHEN", "KIND", "STATUS", "DETAIL"],
						runs.map((entry) => [
							new Date(entry.createdAt).toLocaleString(),
							triggerOf(entry) ?? "-",
							entry.remote?.status ?? entry.status,
							entry.reason ??
								entry.remote?.error ??
								(entry.remote?.branch ? `branch ${entry.remote.branch}` : ""),
						]),
					),
		);
		return 0;
	}
	const contents = await file.read();
	const runs = contents.runs
		.filter((entry) => entry.taskId === target.local.id)
		.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
		.slice(0, limit);
	const heading = `${target.local.name}: ${projectName(target.local.folder)}, ${modelText(target.local)}`;
	host.out(
		{
			task: target.local.id,
			project: target.local.folder || null,
			model: target.local.model ?? null,
			effort: target.local.effort ?? null,
			runs,
		},
		runs.length === 0
			? `${heading}\nThis task has not run yet.`
			: `${heading}\n\n${table(
					["WHEN", "KIND", "STATUS", "CHAT", "DETAIL"],
					runs.map((entry) => [
						new Date(entry.startedAt).toLocaleString(),
						entry.kind,
						entry.status,
						entry.sessionId ?? "-",
						entry.reason ?? entry.result ?? "",
					]),
				)}\n\nRead a run's chat with: hqai sessions open <CHAT>`,
	);
	return 0;
}

/** What started a cloud run (scheduled, catch-up or by hand), when the server
 * says. */
function triggerOf(run: object): string | undefined {
	const { trigger, kind } = run as { trigger?: unknown; kind?: unknown };
	const value = trigger ?? kind;
	return typeof value === "string" && value ? value : undefined;
}
