import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMANDS, main } from "../index.js";
import {
	artifactsCommand,
	buildCanvasPage,
	canvasCommand,
	canvasMediaDir,
	findCanvas,
	isMadeForPerson,
	kindOfFile,
} from "./artifacts.js";
import { parseScheduleText, parseTimeOfDay } from "./cron.js";
import type { Flags, WorkHost } from "./host-work.js";
import {
	EFFORTS,
	findTask,
	scheduleCommand,
	scheduledFolder,
	scheduleFile,
	TaskFile,
} from "./schedule.js";

function first<T>(outputs: Array<{ value: unknown }>): T {
	return outputs[0]?.value as T;
}

const NOW = new Date("2026-03-02T10:00:00Z");

function fakeHost(
	flags: Flags = {},
	options: { confirm?: boolean; workspace?: string } = {},
) {
	const outputs: Array<{ value: unknown; human?: string }> = [];
	const questions: string[] = [];
	const opened: string[] = [];
	const host: WorkHost = {
		flags,
		env: {},
		workspace: options.workspace ?? tmpdir(),
		json: Boolean(flags.json),
		signal: new AbortController().signal,
		out: (value, human) => outputs.push({ value, human }),
		confirm: async (question) => {
			questions.push(question);
			return options.confirm ?? false;
		},
		usage: (message) => new Error(`usage: ${message}`),
		withClient: async () => {
			throw new Error("no daemon in this test");
		},
		cloudAgent: () => {
			throw new Error("no server in this test");
		},
		runChat: async () => ({ exitCode: 0, runId: "r" }),
		openUrl: async (url) => {
			opened.push(url);
		},
	};
	return { host, outputs, questions, opened };
}

function cloudTask(fields: Record<string, unknown>) {
	return {
		id: "cloud-1",
		name: "Nightly",
		prompt: "Check things",
		repository: "https://gitlab.example/x/y.git",
		bundleId: null,
		workspace: null,
		baseRef: "main",
		profile: "default",
		permissions: "read-only",
		schedule: { kind: "daily", time: "02:00", timezone: "UTC" },
		scheduleText: "Every day at 02:00",
		enabled: true,
		createdAt: NOW.toISOString(),
		updatedAt: NOW.toISOString(),
		version: 1,
		...fields,
	};
}

describe("schedule text", () => {
	const parse = (text: string, timezone = "UTC") =>
		parseScheduleText(text, { timezone, now: NOW });

	it("reads cron lines that mean one of HitchQuill's schedules", () => {
		expect(parse("30 9 * * 1-5")).toMatchObject({
			kind: "weekdays",
			time: "09:30",
		});
		expect(parse("0 7 * * *")).toMatchObject({ kind: "daily", time: "07:00" });
		expect(parse("0 8 * * MON,FRI")).toMatchObject({
			kind: "weekly",
			days: [1, 5],
		});
		expect(parse("15 6 1 * *")).toMatchObject({ kind: "monthly", day: 1 });
	});

	it("reads friendly phrases", () => {
		expect(parse("weekdays at 9:30")).toMatchObject({
			kind: "weekdays",
			time: "09:30",
		});
		expect(parse("every day at 6pm")).toMatchObject({
			kind: "daily",
			time: "18:00",
		});
		expect(parse("every monday and friday at 8am")).toMatchObject({
			kind: "weekly",
			days: [1, 5],
			time: "08:00",
		});
		expect(parse("every 2 hours")).toMatchObject({
			kind: "interval",
			everyMinutes: 120,
		});
		expect(parse("hourly")).toMatchObject({ everyMinutes: 60 });
		expect(parse("monthly on the 15th at 07:00")).toMatchObject({
			kind: "monthly",
			day: 15,
			time: "07:00",
		});
	});

	it("keeps the time zone it was given", () => {
		expect(parse("daily at 9:00", "Europe/London").timezone).toBe(
			"Europe/London",
		);
	});

	it("refuses what HitchQuill cannot schedule, with the reason", () => {
		expect(() => parse("* * * * *")).toThrow(/at most every 15 minutes/);
		expect(() => parse("*/5 * * * *")).toThrow(/step expressions/);
		expect(() => parse("0 9 * 6 *")).toThrow(/month/);
		expect(() => parse("0 9 1 * 1")).toThrow(/not both/);
		expect(() => parse("whenever you like")).toThrow(/Could not read/);
		expect(() => parse("daily at 25:00")).toThrow(/time of day/);
		expect(() => parse("daily", "Mars/Base")).toThrow(/time zone/);
	});

	it("reads times of day", () => {
		expect(parseTimeOfDay("9")).toBe("09:00");
		expect(parseTimeOfDay("12am")).toBe("00:00");
		expect(parseTimeOfDay("12:15 pm")).toBe("12:15");
		expect(() => parseTimeOfDay("13pm")).toThrow();
	});
});

describe("hqai schedule", () => {
	async function freshFile() {
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-schedule-"));
		return new TaskFile(join(folder, "scheduled-tasks.json"), () => NOW);
	}

	it("a local task has no project unless --folder is given, and the list says so", async () => {
		const file = await freshFile();
		let { host, outputs } = fakeHost({ cron: "weekdays at 9:30", tz: "UTC" });
		await scheduleCommand(["add", "Tidy"], host, file);
		let stored = JSON.parse(await readFile(file.path, "utf8"));
		expect(stored.tasks[0].folder).toBe("");
		({ host, outputs } = fakeHost({}));
		await scheduleCommand(["list"], host, file);
		expect(outputs[0]?.human).toContain("No project");
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-project-"));
		({ host } = fakeHost({ cron: "daily at 8:00", tz: "UTC", folder }));
		await scheduleCommand(["add", "Tied"], host, file);
		stored = JSON.parse(await readFile(file.path, "utf8"));
		expect(stored.tasks[1].folder).toBe(folder);
	});

	it("runs a no-project task in ~/.hitchquill/scheduled, private to the person", async () => {
		const file = await freshFile();
		const home = await mkdtemp(join(tmpdir(), "hitchquill-home-"));
		let { host } = fakeHost({ cron: "daily at 8:00", tz: "UTC" });
		await scheduleCommand(["add", "Tidy"], host, file);
		const used: Array<string | undefined> = [];
		const efforts: Array<string | undefined> = [];
		host = {
			...fakeHost({ cron: "x" }).host,
			env: { HOME: home },
			workspace: "/somewhere/else",
			withClient: (async (
				use: (c: never) => Promise<unknown>,
				options?: { workspace?: string },
			) => {
				used.push(options?.workspace);
				return use({ renameSession: async () => undefined } as never);
			}) as WorkHost["withClient"],
			runChat: async (_c, options) => {
				efforts.push(options.reasoningEffort);
				return { exitCode: 0, runId: "r" };
			},
		};
		expect(await scheduleCommand(["run", "Tidy"], host, file)).toBe(0);
		expect(used).toEqual([join(home, ".hitchquill", "scheduled")]);
		const mode =
			(await stat(join(home, ".hitchquill", "scheduled"))).mode & 0o777;
		expect(mode).toBe(0o700);
		expect(await scheduledFolder({ HOME: home })).toBe(used[0]);
		expect(efforts).toEqual([undefined]);
	});

	it("keeps model and effort, shows them, passes them on a run, and edits or clears them", async () => {
		const file = await freshFile();
		let { host, outputs } = fakeHost({
			cron: "daily at 8:00",
			tz: "UTC",
			model: "sonnet-5-5",
			effort: "HIGH",
		});
		await scheduleCommand(["add", "Think"], host, file);
		let stored = JSON.parse(await readFile(file.path, "utf8"));
		expect(stored.tasks[0]).toMatchObject({
			model: "sonnet-5-5",
			effort: "high",
		});
		({ host, outputs } = fakeHost({}));
		await scheduleCommand(["list"], host, file);
		expect(outputs[0]?.human).toContain("sonnet-5-5 · high");
		await scheduleCommand(["logs", "Think"], host, file);
		expect(outputs[1]?.human).toContain("sonnet-5-5 · high");
		const started: Array<{ model?: string; reasoningEffort?: string }> = [];
		const runHost: WorkHost = {
			...fakeHost({}).host,
			withClient: (async (use: (c: never) => Promise<unknown>) =>
				use({
					renameSession: async () => undefined,
				} as never)) as WorkHost["withClient"],
			runChat: async (_c, options) => {
				started.push(options);
				return { exitCode: 0, runId: "r" };
			},
			env: { HOME: await mkdtemp(join(tmpdir(), "hitchquill-home-")) },
		};
		await scheduleCommand(["run", "Think"], runHost, file);
		expect(started[0]).toMatchObject({
			model: "sonnet-5-5",
			reasoningEffort: "high",
		});
		({ host } = fakeHost({ effort: "max", model: "opus-5-5" }));
		await scheduleCommand(["edit", "Think"], host, file);
		stored = JSON.parse(await readFile(file.path, "utf8"));
		expect(stored.tasks[0]).toMatchObject({ model: "opus-5-5", effort: "max" });
		({ host } = fakeHost({ effort: "", model: "" }));
		await scheduleCommand(["edit", "Think"], host, file);
		stored = JSON.parse(await readFile(file.path, "utf8"));
		expect(stored.tasks[0].model).toBeUndefined();
		expect(stored.tasks[0].effort).toBeUndefined();
	});

	it("refuses an unknown effort (also on a cloud task) and an edit that changes nothing", async () => {
		const file = await freshFile();
		expect(EFFORTS).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
		let { host } = fakeHost({ cron: "daily at 8:00", effort: "extreme" });
		await expect(scheduleCommand(["add", "X"], host, file)).rejects.toThrow(
			"--effort is one of",
		);
		({ host } = fakeHost({
			cron: "daily at 8:00",
			effort: "extreme",
			cloud: true,
		}));
		await expect(scheduleCommand(["add", "X"], host, file)).rejects.toThrow(
			"--effort is one of",
		);
		({ host } = fakeHost({ cron: "daily at 8:00" }));
		await scheduleCommand(["add", "Y"], host, file);
		({ host } = fakeHost({}));
		await expect(scheduleCommand(["edit", "Y"], host, file)).rejects.toThrow(
			"Say what to change",
		);
	});

	it("a cloud task in a folder named outright with no origin says what is missing", async () => {
		const file = await freshFile();
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-not-a-repo-"));
		const { host } = fakeHost({ cron: "daily at 8:00", cloud: true, folder });
		await expect(scheduleCommand(["add", "Z"], host, file)).rejects.toThrow(
			"cannot bring a folder's files",
		);
	});

	it("keeps the app's task file where the app does", () => {
		expect(
			scheduleFile({ HOME: "/Users/me" }, "darwin").replaceAll("\\", "/"),
		).toBe(
			"/Users/me/Library/Application Support/HitchQuill Code/User/globalStorage/hitchquill-dev.hitchquill/scheduled-tasks.json",
		);
		expect(scheduleFile({ HITCHQUILL_SCHEDULE_FILE: "/x/y.json" })).toBe(
			"/x/y.json",
		);
	});

	it("adds, lists, pauses, resumes and removes a local task in the app's file", async () => {
		const file = await freshFile();
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-project-"));
		let { host, outputs } = fakeHost({
			cron: "weekdays at 9:30",
			name: "Standup",
			tz: "UTC",
			folder,
		});
		expect(
			await scheduleCommand(["add", "Summarise", "yesterday"], host, file),
		).toBe(0);
		const stored = JSON.parse(await readFile(file.path, "utf8"));
		expect(stored.version).toBe(1);
		expect(stored.tasks).toHaveLength(1);
		expect(stored.tasks[0]).toMatchObject({
			name: "Standup",
			prompt: "Summarise yesterday",
			place: "computer",
			permissions: "read-only",
			chatMode: "new",
			enabled: true,
			schedule: { kind: "weekdays", time: "09:30", timezone: "UTC" },
		});

		({ host, outputs } = fakeHost({ json: true }));
		await scheduleCommand(["list"], host, file);
		const listed = first<{
			tasks: Array<{ name: string; next: string }>;
		}>(outputs);
		expect(listed.tasks[0]?.name).toBe("Standup");
		expect(listed.tasks[0]?.next).toBeTruthy();

		({ host } = fakeHost());
		await scheduleCommand(["pause", "stand"], host, file);
		expect((await file.read()).tasks[0]?.enabled).toBe(false);
		await scheduleCommand(["resume", "Standup"], host, file);
		expect((await file.read()).tasks[0]?.enabled).toBe(true);

		await expect(
			scheduleCommand(["rm", "Standup"], host, file),
		).rejects.toThrow(/confirmation/);
		expect((await file.read()).tasks).toHaveLength(1);
		({ host } = fakeHost({ yes: true }));
		await scheduleCommand(["rm", "Standup"], host, file);
		expect((await file.read()).tasks).toHaveLength(0);
	});

	it("will not save a trusted task nobody confirmed", async () => {
		const file = await freshFile();
		const { host } = fakeHost({ cron: "daily at 9", trusted: true });
		await expect(
			scheduleCommand(["add", "Fix lint"], host, file),
		).rejects.toThrow(/confirmation/);
		expect((await file.read()).tasks).toHaveLength(0);
		const sure = fakeHost(
			{ cron: "daily at 9", trusted: true },
			{ confirm: true },
		);
		await scheduleCommand(["add", "Fix lint"], sure.host, file);
		expect((await file.read()).tasks[0]?.permissions).toBe("trusted");
	});

	it("runs a task now in a chat of its own and records the run", async () => {
		const file = await freshFile();
		await scheduleCommand(
			["add", "Check the build"],
			fakeHost({ cron: "daily at 9", tz: "UTC" }).host,
			file,
		);
		const calls: unknown[] = [];
		const fake = fakeHost();
		const renamed: unknown[] = [];
		fake.host.withClient = async (use) =>
			use({
				renameSession: async (params: unknown) => renamed.push(params),
			} as never);
		fake.host.runChat = async (_client, options) => {
			calls.push(options);
			return { exitCode: 0, runId: "run-1" };
		};
		expect(await scheduleCommand(["run", "Check"], fake.host, file)).toBe(0);
		expect(calls[0]).toMatchObject({
			prompt: "Check the build",
			mode: "ask",
			permissionMode: "review",
		});
		const runs = (await file.read()).runs;
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({
			kind: "manual",
			status: "completed",
			runId: "run-1",
		});
		expect(renamed).toHaveLength(1);

		const logs = fakeHost({ json: true });
		await scheduleCommand(["logs", "Check"], logs.host, file);
		expect(first<{ runs: unknown[] }>(logs.outputs).runs).toHaveLength(1);
	});

	it("says when a name matches nothing or several tasks", () => {
		const tasks = [
			{ id: "aaaa1111", name: "Daily report" },
			{ id: "bbbb2222", name: "Daily digest" },
		];
		expect(findTask(tasks, "daily r")).toEqual({ task: tasks[0] });
		expect(findTask(tasks, "daily")).toMatchObject({
			error: expect.stringContaining("More than one"),
		});
		expect(findTask(tasks, "nope")).toMatchObject({
			error: expect.stringContaining("No scheduled task"),
		});
	});

	it("keeps every key and task field the app stores when it writes", async () => {
		const file = await freshFile();
		await writeFile(
			file.path,
			JSON.stringify({
				version: 1,
				tasks: [
					{
						id: "keep-1",
						name: "Theirs",
						prompt: "p",
						folder: "",
						place: "computer",
						schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
						permissions: "read-only",
						chatMode: "new",
						enabled: true,
						createdAt: NOW.toISOString(),
						updatedAt: NOW.toISOString(),
						handledThrough: NOW.toISOString(),
						postMessages: true,
						filingFolderId: "f1",
					},
				],
				runs: [],
				cloudChats: { c1: { chatMode: "new", since: NOW.toISOString() } },
				delivered: ["run-a"],
				later: { kept: true },
			}),
		);
		await scheduleCommand(
			["add", "Mine"],
			fakeHost({ cron: "daily at 8:00", tz: "UTC" }).host,
			file,
		);
		await scheduleCommand(
			["edit", "Theirs"],
			fakeHost({ name: "T2" }).host,
			file,
		);
		const stored = JSON.parse(await readFile(file.path, "utf8"));
		expect(stored.cloudChats).toEqual({
			c1: { chatMode: "new", since: NOW.toISOString() },
		});
		expect(stored.delivered).toEqual(["run-a"]);
		expect(stored.later).toEqual({ kept: true });
		expect(stored.tasks[0]).toMatchObject({
			name: "T2",
			postMessages: true,
			filingFolderId: "f1",
		});
		expect(stored.tasks).toHaveLength(2);
	});

	it("rm drops the task's delivery choice, locally and with --cloud", async () => {
		const file = await freshFile();
		await scheduleCommand(
			["add", "Local"],
			fakeHost({ cron: "daily at 8:00", tz: "UTC" }).host,
			file,
		);
		const localId = (await file.read()).tasks[0]?.id as string;
		await file.change((contents) => {
			contents.cloudChats = {
				[localId]: { chatMode: "new" },
				"cloud-1": { chatMode: "existing", chatId: "s" },
				"cloud-2": { chatMode: "new" },
			};
		});
		await scheduleCommand(["rm", "Local"], fakeHost({ yes: true }).host, file);
		expect(Object.keys((await file.read()).cloudChats ?? {})).toEqual([
			"cloud-1",
			"cloud-2",
		]);
		const deleted: string[] = [];
		const { host } = fakeHost({ yes: true, cloud: true });
		host.cloudAgent = () =>
			({
				listScheduledTasks: async () => [cloudTask({ id: "cloud-1" })],
				deleteScheduledTask: async (id: string) => {
					deleted.push(id);
				},
			}) as never;
		await scheduleCommand(["rm", "Nightly"], host, file);
		expect(deleted).toEqual(["cloud-1"]);
		expect(Object.keys((await file.read()).cloudChats ?? {})).toEqual([
			"cloud-2",
		]);
	});

	it("edit changes the prompt and permissions, and a new schedule starts from now", async () => {
		const file = await freshFile();
		await scheduleCommand(
			["add", "Old prompt"],
			fakeHost({ cron: "daily at 8:00", tz: "UTC", name: "Job" }).host,
			file,
		);
		const earlier = "2026-01-01T00:00:00.000Z";
		await file.change((contents) => {
			(contents.tasks[0] as { handledThrough: string }).handledThrough =
				earlier;
		});
		await scheduleCommand(
			["edit", "Job"],
			fakeHost({ prompt: "New prompt" }).host,
			file,
		);
		let task = (await file.read()).tasks[0];
		expect(task).toMatchObject({
			prompt: "New prompt",
			handledThrough: earlier,
		});
		// The same schedule again is no change.
		await scheduleCommand(
			["edit", "Job"],
			fakeHost({ cron: "daily at 8:00", tz: "UTC" }).host,
			file,
		);
		expect((await file.read()).tasks[0]?.handledThrough).toBe(earlier);
		await scheduleCommand(
			["edit", "Job"],
			fakeHost({ cron: "daily at 9:00", tz: "UTC" }).host,
			file,
		);
		expect((await file.read()).tasks[0]?.handledThrough).toBe(
			NOW.toISOString(),
		);
		await expect(
			scheduleCommand(
				["edit", "Job"],
				fakeHost({ permissions: "trusted" }).host,
				file,
			),
		).rejects.toThrow(/confirmation/);
		await expect(
			scheduleCommand(
				["edit", "Job"],
				fakeHost({ permissions: "admin" }).host,
				file,
			),
		).rejects.toThrow(/read-only or trusted/);
		await scheduleCommand(
			["edit", "Job"],
			fakeHost({ permissions: "trusted", yes: true }).host,
			file,
		);
		task = (await file.read()).tasks[0];
		expect(task?.permissions).toBe("trusted");
		await scheduleCommand(
			["edit", "Job"],
			fakeHost({ permissions: "read-only" }).host,
			file,
		);
		expect((await file.read()).tasks[0]?.permissions).toBe("read-only");
		await expect(
			scheduleCommand(["edit", "Job"], fakeHost({ prompt: "" }).host, file),
		).rejects.toThrow(/--prompt needs/);
	});

	it("adds a cloud task with an effort and, with no repository, an empty workspace", async () => {
		const file = await freshFile();
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-not-a-repo-"));
		const sent: Array<Record<string, unknown>> = [];
		const { host, outputs } = fakeHost(
			{ cron: "daily at 8:00", tz: "UTC", cloud: true, effort: "xhigh" },
			{ workspace: folder },
		);
		host.cloudAgent = () =>
			({
				createScheduledTask: async (input: Record<string, unknown>) => {
					sent.push(input);
					return cloudTask({ ...input, repository: null, workspace: "empty" });
				},
			}) as never;
		await scheduleCommand(["add", "Research"], host, file);
		expect(sent[0]).toMatchObject({ workspace: "empty", effort: "xhigh" });
		expect(sent[0]?.repository).toBeUndefined();
		expect(outputs[0]?.human).toContain("empty workspace");
	});

	it("edit --cloud sends the whole task back with only the changes", async () => {
		const file = await freshFile();
		const sent: Array<{ id: string; input: Record<string, unknown> }> = [];
		const existing = cloudTask({
			effort: "high",
			modelId: "opus-5-5",
			permissions: "trusted",
			enabled: false,
			version: 7,
		});
		const agent = {
			listScheduledTasks: async () => [existing],
			updateScheduledTask: async (
				id: string,
				input: Record<string, unknown>,
			) => {
				sent.push({ id, input });
				return cloudTask({ ...existing, ...input, version: 8 });
			},
		};
		let { host } = fakeHost({ cloud: true, prompt: "Better prompt" });
		host.cloudAgent = () => agent as never;
		await scheduleCommand(["edit", "Nightly"], host, file);
		expect(sent[0]).toEqual({
			id: "cloud-1",
			input: {
				name: "Nightly",
				prompt: "Better prompt",
				repository: "https://gitlab.example/x/y.git",
				baseRef: "main",
				modelId: "opus-5-5",
				effort: "high",
				profile: "default",
				permissions: "trusted",
				schedule: existing.schedule,
				enabled: false,
				version: 7,
			},
		});
		({ host } = fakeHost({
			cloud: true,
			effort: "",
			model: "",
			"no-project": true,
			cron: "daily at 6:00",
			tz: "UTC",
		}));
		host.cloudAgent = () => agent as never;
		await scheduleCommand(["edit", "Nightly"], host, file);
		const input = sent[1]?.input ?? {};
		expect(input).toMatchObject({
			workspace: "empty",
			effort: null,
			schedule: { kind: "daily", time: "06:00" },
			version: 7,
		});
		expect(input.repository).toBeUndefined();
		expect(input.modelId).toBeUndefined();
		expect(input.baseRef).toBeUndefined();
	});

	it("will not run a trusted task unrestricted where there is no sandbox unless told to", async () => {
		const file = await freshFile();
		await scheduleCommand(
			["add", "Fix"],
			fakeHost({ cron: "daily at 9", tz: "UTC", trusted: true, yes: true })
				.host,
			file,
		);
		const home = await mkdtemp(join(tmpdir(), "hitchquill-home-"));
		const modes: unknown[] = [];
		const runHost = (flags: Flags, available: boolean) => {
			const fake = fakeHost(flags);
			fake.host.env = { HOME: home };
			fake.host.withClient = async (use) =>
				use({
					renameSession: async () => undefined,
					getCommandPolicy: async () => ({ sandbox: { available } }),
				} as never);
			fake.host.runChat = async (_c, options) => {
				modes.push(options.permissionMode);
				return { exitCode: 0, runId: "r" };
			};
			return fake.host;
		};
		await expect(
			scheduleCommand(["run", "Fix"], runHost({}, false), file),
		).rejects.toThrow(/no sandbox.*--unrestricted/s);
		expect((await file.read()).runs).toHaveLength(0);
		expect(modes).toEqual([]);
		await scheduleCommand(
			["run", "Fix"],
			runHost({ unrestricted: true }, false),
			file,
		);
		await scheduleCommand(["run", "Fix"], runHost({}, true), file);
		expect(modes).toEqual(["unrestricted", "sandbox"]);
	});

	it("sends an Always-one-chat task's run to its chat, or says it uses a new one", async () => {
		const file = await freshFile();
		await scheduleCommand(
			["add", "Digest"],
			fakeHost({ cron: "daily at 9", tz: "UTC" }).host,
			file,
		);
		await file.change((contents) => {
			const task = contents.tasks[0];
			if (task) task.chatMode = "existing";
		});
		const home = await mkdtemp(join(tmpdir(), "hitchquill-home-"));
		const calls: Array<{ sessionId: string; delivery?: string }> = [];
		const renamed: unknown[] = [];
		const runHost = (known: string[]) => {
			const fake = fakeHost({});
			fake.host.env = { HOME: home };
			fake.host.withClient = async (use) =>
				use({
					renameSession: async (p: unknown) => renamed.push(p),
					getSession: async (id: string) =>
						known.includes(id) ? { id } : undefined,
				} as never);
			fake.host.runChat = async (_c, options) => {
				calls.push(options);
				return { exitCode: 0, runId: "r" };
			};
			return fake.host;
		};
		// No chat yet: it starts one and keeps it.
		await scheduleCommand(["run", "Digest"], runHost([]), file);
		const kept = (await file.read()).tasks[0]?.chatId as string;
		expect(kept).toBe(calls[0]?.sessionId);
		// Its chat: the run goes there, after what it is doing.
		await scheduleCommand(["run", "Digest"], runHost([kept]), file);
		expect(calls[1]).toMatchObject({ sessionId: kept, delivery: "after_run" });
		expect(renamed).toHaveLength(1);
		// A chat this command cannot reach: a new chat, and the task keeps its own.
		await scheduleCommand(["run", "Digest"], runHost([]), file);
		expect(calls[2]?.sessionId).not.toBe(kept);
		expect(calls[2]?.delivery).toBeUndefined();
		expect((await file.read()).tasks[0]?.chatId).toBe(kept);
	});

	it("list and logs show what started each run", async () => {
		const file = await freshFile();
		await scheduleCommand(
			["add", "Check"],
			fakeHost({ cron: "daily at 9", tz: "UTC" }).host,
			file,
		);
		const fake = fakeHost();
		fake.host.env = { HOME: await mkdtemp(join(tmpdir(), "hitchquill-home-")) };
		fake.host.withClient = async (use) =>
			use({ renameSession: async () => undefined } as never);
		await scheduleCommand(["run", "Check"], fake.host, file);
		const listed = fakeHost();
		await scheduleCommand(["list"], listed.host, file);
		expect(listed.outputs[0]?.human).toContain("completed (manual)");
		const cloud = fakeHost({ cloud: true });
		cloud.host.cloudAgent = () =>
			({
				listScheduledTasks: async () => [cloudTask({})],
				listScheduledRuns: async () => [
					{
						id: "r1",
						slot: NOW.toISOString(),
						status: "started",
						trigger: "catch-up",
						createdAt: NOW.toISOString(),
						updatedAt: NOW.toISOString(),
					},
				],
			}) as never;
		await scheduleCommand(["logs", "Nightly"], cloud.host, file);
		expect(cloud.outputs[0]?.human).toMatch(/KIND[\s\S]*catch-up/);
	});

	it("needs --cron and rejects an unknown action", async () => {
		const file = await freshFile();
		await expect(
			scheduleCommand(["add", "x"], fakeHost().host, file),
		).rejects.toThrow(/--cron is required/);
		await expect(
			scheduleCommand(["bogus"], fakeHost().host, file),
		).rejects.toThrow(/unknown schedule action/);
	});
});

describe("hqai artifacts and canvas", () => {
	it("sorts files into deck, doc, canvas and page, and skips tool folders", () => {
		expect(kindOfFile("a/q3.pptx")).toBe("deck");
		expect(kindOfFile("brief.docx")).toBe("doc");
		expect(kindOfFile("canvases/x.canvas.tsx")).toBe("canvas");
		expect(kindOfFile("report.html")).toBe("page");
		expect(kindOfFile("src/index.ts")).toBeUndefined();
		expect(isMadeForPerson("/p/node_modules/x/readme.md")).toBe(false);
		expect(isMadeForPerson("/p/.hitchquill/artifacts.json")).toBe(false);
		expect(isMadeForPerson("/p/CLAUDE.md")).toBe(false);
		expect(isMadeForPerson("/p/artifacts/report.html")).toBe(true);
	});

	it("asks before publishing and publishes nothing without a yes", async () => {
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-art-"));
		await writeFile(join(folder, "report.html"), "<h1>Hi</h1>");
		const published: unknown[] = [];
		const fake = fakeHost({}, { workspace: folder });
		fake.host.withClient = async (use) =>
			use({
				artifactAuthStatus: async () => ({
					serverUrl: "https://hitchquill.example",
					signedIn: true,
				}),
				publishArtifact: async (params: unknown) => {
					published.push(params);
					return {
						action: "published",
						title: "Report",
						version: 1,
						visibility: "private",
						url: "https://hitchquill.example/artifact/abc123",
					};
				},
			} as never);
		await expect(
			artifactsCommand(["publish", "report.html"], fake.host),
		).rejects.toThrow(/confirmation/);
		expect(fake.questions[0]).toContain("https://hitchquill.example");
		expect(fake.questions[0]).toContain("only you");
		expect(published).toHaveLength(0);

		const yes = fakeHost({}, { workspace: folder, confirm: true });
		yes.host.withClient = fake.host.withClient;
		expect(await artifactsCommand(["publish", "report.html"], yes.host)).toBe(
			0,
		);
		expect(published[0]).toMatchObject({ visibility: "private" });
	});

	it("will not publish a canvas from here", async () => {
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-art-"));
		await writeFile(join(folder, "a.canvas.tsx"), "export default () => null");
		await expect(
			artifactsCommand(
				["publish", "a.canvas.tsx", "--yes"],
				fakeHost({ yes: true }, { workspace: folder }).host,
			),
		).rejects.toThrow(/HitchQuill app/);
	});

	it("lists what a chat made, with published links", async () => {
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-art-"));
		const fake = fakeHost({ chat: "c1", json: true }, { workspace: folder });
		fake.host.withClient = async (use) =>
			use({
				getSession: async () => undefined,
				listArtifacts: async () => ({
					items: [
						{
							id: "abc123",
							url: "https://hitchquill.example/artifact/abc123",
							title: "Report",
							visibility: "private",
							updatedAt: "2026-03-01T00:00:00.000Z",
							path: "report.html",
						},
					],
				}),
				listRuns: async () => [
					{
						artifacts: [
							{
								uri: join(folder, "report.html"),
								createdAt: "2026-03-01T00:00:00.000Z",
							},
							{
								uri: join(folder, "deck.pptx"),
								createdAt: "2026-03-02T00:00:00.000Z",
							},
							{
								uri: join(folder, "src", "main.ts"),
								createdAt: "2026-03-02T00:00:00.000Z",
							},
						],
					},
				],
			} as never);
		await artifactsCommand(["list"], fake.host);
		const items = first<{ items: Array<{ kind: string; url?: string }> }>(
			fake.outputs,
		).items;
		expect(items.map((item) => item.kind)).toEqual(["deck", "page"]);
		expect(items[1]?.url).toBe("https://hitchquill.example/artifact/abc123");

		const decks = fakeHost(
			{ chat: "c1", kind: "deck", json: true },
			{ workspace: folder },
		);
		decks.host.withClient = fake.host.withClient;
		await artifactsCommand(["list"], decks.host);
		expect(first<{ items: unknown[] }>(decks.outputs).items).toHaveLength(1);
	});

	it("builds a canvas page that can only draw", () => {
		const page = buildCanvasPage({
			title: "A <b>",
			source: "export default () => null; </script>",
			runtime: "var a = 1;",
			worker: "self.x = 1;",
			css: "",
		});
		expect(page).toContain("connect-src 'none'");
		expect(page).toContain("default-src 'none'");
		expect(page).toContain("<title>A &lt;b&gt;</title>");
		// The canvas source cannot close the script tag it sits in.
		expect(page).not.toContain('</script>"');
		expect(page.match(/<\/script>/g)).toHaveLength(2);
	});

	it("finds a canvas by name in the usual places", async () => {
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-canvas-"));
		await mkdir(join(folder, "canvases"));
		const file = join(folder, "canvases", "status.canvas.tsx");
		await writeFile(file, "export default () => null");
		expect(await findCanvas(folder, "status")).toBe(file);
		expect(await findCanvas(folder, "status.canvas.tsx")).toBe(file);
		expect(await findCanvas(folder, "canvases/status.canvas.tsx")).toBe(file);
		expect(await findCanvas(folder, "missing")).toBeUndefined();
	});

	it("runs a canvas: checks it with the daemon, writes the page, opens it", async () => {
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-canvas-"));
		const home = await mkdtemp(join(tmpdir(), "hitchquill-home-"));
		await mkdir(join(folder, "canvases"));
		await writeFile(join(folder, "canvases", "status.canvas.tsx"), "x");
		const media = await mkdtemp(join(tmpdir(), "hitchquill-media-"));
		for (const name of ["runtime.js", "worker.js", "canvas.css"])
			await writeFile(join(media, name), `/* ${name} */`);
		const fake = fakeHost({}, { workspace: folder });
		fake.host.env = { HOME: home, HITCHQUILL_CANVAS_MEDIA: media };
		fake.host.withClient = async (use) =>
			use({
				getCanvas: async () => ({
					path: "canvases/status.canvas.tsx",
					digest: "0".repeat(64),
					source: "export default function A() { return null }",
				}),
			} as never);
		expect(await canvasCommand(["run", "status"], fake.host)).toBe(0);
		expect(fake.opened).toHaveLength(1);
		const html = await readFile(fake.opened[0] as string, "utf8");
		expect(html).toContain("HitchQuillCanvasRuntime.mount");
		expect(html).toContain("connect-src 'none'");
		await expect(canvasCommand(["run", "nope"], fake.host)).rejects.toThrow(
			/No canvas named/,
		);
	});

	it("finds the canvas runtime in the repository while developing", async () => {
		const found = await canvasMediaDir({});
		expect(found).toMatch(/media/);
	});
});

describe("help and completion", () => {
	async function output(argv: string[]): Promise<string> {
		const chunks: string[] = [];
		const original = process.stdout.write.bind(process.stdout);
		process.stdout.write = ((chunk: string | Uint8Array) => {
			chunks.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			await main(argv, {});
		} finally {
			process.stdout.write = original;
		}
		return chunks.join("");
	}

	it("groups the help by intent and mentions every command", async () => {
		const help = await output(["help"]);
		const headings = ["Chats", "Work", "Setup", "Money", "Help", "Output"].map(
			(name) => help.indexOf(`\n${name}\n`),
		);
		expect(headings.every((at) => at >= 0)).toBe(true);
		expect([...headings].sort((a, b) => a - b)).toEqual(headings);
		for (const command of COMMANDS) expect(help).toContain(command);
	});

	it("completes every command, in every shell", async () => {
		for (const shell of ["bash", "zsh", "fish", "powershell"]) {
			const script = await output(["completion", shell]);
			for (const command of COMMANDS) expect(script).toContain(command);
		}
	});
});

describe("cron step semantics", () => {
	it("rejects steps rather than shifting them to creation time", () => {
		for (const timezone of ["UTC", "Europe/London", "Asia/Kolkata"])
			for (const text of ["30 */2 * * *", "*/15 * * * *", "0 */2 * * *"])
				expect(() =>
					parseScheduleText(text, {
						timezone,
						now: new Date("2026-11-30T10:07:00Z"),
					}),
				).toThrow(/step expressions/);
	});
});

it("lists deliverables relative to their chat's managed worktree", async () => {
	const workspace = "/repo";
	const root = "/repo/.hitchquill/worktrees/chat";
	const fake = fakeHost({ chat: "chat", json: true }, { workspace });
	fake.host.withClient = async (use) =>
		use({
			getSession: async () => ({ workLocation: { path: root } }),
			listArtifacts: async () => ({ items: [] }),
			listRuns: async () => [
				{
					artifacts: [
						{ uri: join(root, "report.docx") },
						{ uri: join(root, ".hitchquill", "internal.txt") },
						{ uri: join(root, "node_modules", "package", "README.md") },
					],
				},
			],
		} as never);
	await artifactsCommand(["list"], fake.host);
	const items = first<{ items: Array<{ path: string }> }>(fake.outputs).items;
	expect(items.map((item) => item.path)).toEqual([join(root, "report.docx")]);
});
