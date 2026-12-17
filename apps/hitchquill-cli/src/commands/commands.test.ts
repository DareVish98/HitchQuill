import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autoCommand, effortCommand, parseWeights } from "./auto.js";
import { readCliConfig, resolveEffort, withSavedAuto } from "./config.js";
import {
	FEEDBACK_MAX_FILES,
	feedbackCommand,
	readFeedbackFiles,
} from "./feedback.js";
import type { CommandHost } from "./host.js";
import { supportCommand } from "./support.js";
import { summarizeLocalUsage, usageCommand, usageWindow } from "./usage.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "hitchquill-cmd-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeHost(
	flags: CommandHost["flags"] = {},
	extra: Partial<CommandHost> & { client?: unknown } = {},
) {
	const printed: Array<{ data: unknown; text: string }> = [];
	const { client, ...rest } = extra;
	const host: CommandHost = {
		flags,
		env: {
			HITCHQUILL_CLI_CONFIG: join(dir, "cli.json"),
			HITCHQUILL_STATE_HOME: dir,
			// Never the person's real app record.
			HITCHQUILL_USAGE_AUDIT_DIR: join(dir, "usage-audit"),
		},
		workspace: dir,
		json: false,
		signal: new AbortController().signal,
		print: (data, text) => printed.push({ data, text }),
		usageError: (message) => new Error(`usage: ${message}`),
		withClient: async (fn) => fn(client as never),
		copyToClipboard: async () => false,
		now: () => new Date("2026-11-24T12:00:00"),
		...rest,
	};
	return { host, printed };
}

const run = (
	id: string,
	startedAt: string,
	model: string,
	input: number,
	output: number,
) => ({
	id,
	sessionId: "s",
	status: "completed",
	startedAt,
	updatedAt: startedAt,
	usage: {
		inputTokens: input,
		outputTokens: output,
		model,
		calls: [{ inputTokens: input, outputTokens: output, model }],
	},
});

describe("usage", () => {
	it("windows: month by default, today, last N days", () => {
		const now = new Date("2026-11-24T12:00:00");
		expect(usageWindow({}, now).window.from.getDate()).toBe(1);
		expect(usageWindow({ day: true }, now).days).toBe(1);
		expect(usageWindow({ days: "7" }, now).days).toBe(7);
		expect(() => usageWindow({ days: "0" }, now)).toThrow();
	});

	it("adds runs inside the window, grouped by model and chat", () => {
		const window = usageWindow({}, new Date("2026-11-24T12:00:00")).window;
		const summary = summarizeLocalUsage(
			[
				{
					id: "a",
					title: "First",
					runs: [
						run(
							"1",
							"2026-11-02T10:00:00",
							"databricks-claude-sonnet-5-5",
							1_000_000,
							0,
						),
						run(
							"2",
							"2026-10-02T10:00:00",
							"databricks-claude-sonnet-5-5",
							1_000_000,
							0,
						),
					] as never,
				},
				{
					id: "b",
					title: "Second",
					runs: [
						run("3", "2026-11-03T10:00:00", "gpt-5.6-sol", 10, 10),
					] as never,
				},
			],
			window,
		);
		expect(summary.runs).toBe(2);
		expect(summary.chats).toBe(2);
		expect(summary.byModel.map((row) => row.key)).toContain(
			"claude-sonnet-5-5",
		);
		expect(summary.byChat[0]?.key).toBe("a");
		expect(summary.totalMicros).toBe(
			summary.byModel.reduce((sum, row) => sum + row.micros, 0),
		);
	});

	it("prints spend, server total, models and chats", async () => {
		const client = {
			listSessions: async () => [
				{
					id: "a",
					title: "Budget chat",
					runs: [
						run("1", "2026-11-02T10:00:00", "claude-sonnet-5-5", 1000, 1000),
					],
				},
			],
			getUsageLedger: async () => ({ entries: [] }),
			getServerUsage: async () => ({ available: true, costUsd: 1.5 }),
		};
		const { host, printed } = makeHost({}, { client });
		await expect(usageCommand(host, [])).resolves.toBe(0);
		const text = printed[0]?.text ?? "";
		expect(text).toContain("This computer:");
		expect(text).toContain("Server counts: $1.50");
		expect(text).toContain("By model:");
		expect(text).toContain("Biggest chats:");
		const data = printed[0]?.data as { byChat: Array<{ id: string }> };
		expect(data.byChat[0]?.id).toBe("a");
	});

	it("reads the app's usage record, keeps its cost, and adds runs it lacks", async () => {
		const audit = join(dir, "usage-audit");
		mkdirSync(audit, { recursive: true });
		const record = {
			version: 1,
			repository: "/repos/api",
			sessionId: "a",
			runId: "1",
			title: "App chat",
			startedAt: "2026-11-02T10:00:00",
			status: "completed",
			model: "claude-sonnet-5-5",
			usage: run("1", "2026-11-02T10:00:00", "claude-sonnet-5-5", 1000, 1000)
				.usage,
			estimatedCostUsd: 2.5,
			priceSnapshot: null,
			pricingNote: "",
		};
		writeFileSync(
			join(audit, `${"a".repeat(64)}.json`),
			JSON.stringify(record),
		);
		writeFileSync(join(audit, `${"b".repeat(64)}.json`), "not json");
		const client = {
			listSessions: async () => [
				{
					id: "a",
					title: "App chat (renamed)",
					runs: [
						// Already in the app's record: counted once, at its cost.
						run("1", "2026-11-02T10:00:00", "claude-sonnet-5-5", 1000, 1000),
						run("2", "2026-11-03T10:00:00", "claude-sonnet-5-5", 1000, 1000),
					],
				},
			],
			getUsageLedger: async () => ({ entries: [] }),
			getServerUsage: async () => ({ available: false }),
		};
		const { host, printed } = makeHost({}, { client });
		await usageCommand(host, []);
		const data = printed[0]?.data as {
			thisComputer: {
				runs: number;
				costUsd: number;
				appRecord: { runs: number; unreadable: number };
			};
			byRepository: Array<{ key: string; costUsd: number }>;
			byChat: Array<{ title: string }>;
		};
		expect(data.thisComputer.runs).toBe(2);
		expect(data.thisComputer.appRecord).toMatchObject({
			runs: 1,
			unreadable: 1,
		});
		expect(data.byRepository[0]).toMatchObject({
			key: "/repos/api",
			costUsd: 2.5,
		});
		expect(data.thisComputer.costUsd).toBeGreaterThan(2.5);
		expect(data.byChat[0]?.title).toBe("App chat (renamed)");
		const text = printed[0]?.text ?? "";
		expect(text).toContain("from the app's usage record");
		expect(text).toContain("By repository:");
		expect(text).toContain("1 records could not be read");
	});

	it("says when the app's usage record is not there", async () => {
		const client = {
			listSessions: async () => [],
			getUsageLedger: async () => ({ entries: [] }),
			getServerUsage: async () => ({ available: false }),
		};
		const { host, printed } = makeHost({}, { client });
		await usageCommand(host, []);
		expect(printed[0]?.text).toContain("from this folder's chats only");
	});

	it("--by day lists days only", async () => {
		const client = {
			listSessions: async () => [],
			getUsageLedger: async () => ({ entries: [] }),
			getServerUsage: async () => ({ available: false }),
		};
		const { host, printed } = makeHost({ by: "day" }, { client });
		await usageCommand(host, []);
		expect(printed[0]?.text).toContain("By day:");
		expect(printed[0]?.text).not.toContain("By model:");
		expect(printed[0]?.text).toContain("not available");
	});

	it("--check reconciles and reports signed-out as unavailable", async () => {
		const ok = makeHost(
			{ check: true },
			{
				client: {
					reconcileUsage: async () => ({
						checked: 9,
						differing: 2,
						sent: 2,
						failed: 0,
						signedOut: false,
					}),
				},
			},
		);
		await expect(usageCommand(ok.host, [])).resolves.toBe(0);
		expect(ok.printed[0]?.text).toContain("Checked 9 runs");
		const out = makeHost(
			{ check: true },
			{
				client: {
					reconcileUsage: async () => ({
						checked: 0,
						differing: 0,
						sent: 0,
						failed: 0,
						signedOut: true,
					}),
				},
			},
		);
		await expect(usageCommand(out.host, [])).resolves.toBe(4);
	});
});

describe("auto and effort", () => {
	it("parses family:weight lists", () => {
		expect(parseWeights("opus:3, fable")).toEqual([
			{ family: "opus", weight: 3 },
			{ family: "fable", weight: 1 },
		]);
		expect(() => parseWeights("opus:0")).toThrow();
		expect(() => parseWeights("")).toThrow();
	});

	it("shows defaults, then saves an edit that the daemon env picks up", async () => {
		const first = makeHost();
		await autoCommand(first.host, ["show"]);
		expect(first.printed[0]?.text).toContain("planning");
		const edit = makeHost({
			set: "planning=opus:3,fable:1",
			strategy: "economy",
			on: true,
		});
		await autoCommand(edit.host, ["edit"]);
		const saved = readCliConfig(edit.host.env);
		expect(saved.auto?.enabled).toBe(true);
		expect(saved.auto?.preferences?.planning).toEqual([
			{ family: "opus", weight: 3 },
			{ family: "fable", weight: 1 },
		]);
		expect(edit.printed[0]?.text).toContain("opus 75%");
		const env = withSavedAuto(edit.host.env);
		expect(env.HITCHQUILL_MODEL_SELECTION).toBe("auto");
		expect(env.HITCHQUILL_AUTO_MODEL_STRATEGY).toBe("economy");
		expect(
			JSON.parse(env.HITCHQUILL_AUTO_MODEL_PREFERENCES_JSON ?? "{}").planning,
		).toHaveLength(2);
		// An explicit variable wins over the file.
		expect(
			withSavedAuto({ ...edit.host.env, HITCHQUILL_MODEL_SELECTION: "manual" })
				.HITCHQUILL_MODEL_SELECTION,
		).toBe("manual");
	});

	it("rejects unknown categories", async () => {
		const { host } = makeHost({ set: "nonsense=opus:1" });
		await expect(autoCommand(host, ["edit"])).rejects.toThrow(/CATEGORY/);
	});

	it("saves, clears and resolves effort (flag > env > file)", async () => {
		const { host, printed } = makeHost();
		await effortCommand(host, ["high"]);
		expect(readCliConfig(host.env).effort).toBe("high");
		expect(resolveEffort(undefined, host.env)).toBe("high");
		expect(resolveEffort("low", host.env)).toBe("low");
		expect(
			resolveEffort(undefined, { ...host.env, HITCHQUILL_EFFORT: "max" }),
		).toBe("max");
		expect(() => resolveEffort("loud", host.env)).toThrow();
		await effortCommand(host, ["default"]);
		expect(readCliConfig(host.env).effort).toBeUndefined();
		await expect(effortCommand(host, ["loud"])).rejects.toThrow(
			/effort must be/,
		);
		expect(printed.length).toBe(2);
	});
});

describe("support", () => {
	it("prints the report with the last chat and no message text, titles or secrets", async () => {
		writeFileSync(join(dir, "x.log"), "");
		const client = {
			listSessions: async () => [
				{
					id: "old",
					title: "Old",
					updatedAt: "2026-11-01T00:00:00Z",
					messages: [],
					runs: [],
				},
				{
					id: "new",
					title: "SECRET TITLE about layoffs",
					updatedAt: "2026-11-24T11:59:00Z",
					messages: [{ content: "PRIVATE MESSAGE" }],
					runs: [
						{
							id: "r1",
							status: "failed",
							model: "claude-sonnet-5-5",
							startedAt: "2026-11-24T11:00:00Z",
							updatedAt: "2026-11-24T11:01:00Z",
							error: "401 Bearer abcdefghijklmnop1234",
						},
					],
				},
			],
			getSession: async () => undefined,
		};
		const copy = vi.fn(async () => true);
		const { host, printed } = makeHost({}, { client, copyToClipboard: copy });
		await expect(supportCommand(host, [])).resolves.toBe(0);
		const text = printed[0]?.text ?? "";
		expect(text).toContain("HitchQuill support details");
		expect(text).toContain("Chat: new (chat)");
		expect(text).toContain("Copied to the clipboard.");
		expect(text).not.toContain("SECRET TITLE");
		expect(text).not.toContain("PRIVATE MESSAGE");
		expect(text).not.toContain("abcdefghijklmnop1234");
		expect(copy).toHaveBeenCalledOnce();
	});

	it("still reports when the daemon cannot start, and --no-copy skips the clipboard", async () => {
		const copy = vi.fn(async () => true);
		const { host, printed } = makeHost(
			{ "no-copy": true },
			{
				copyToClipboard: copy,
				withClient: async () => {
					throw new Error("cannot start");
				},
			},
		);
		await supportCommand(host, []);
		expect(printed[0]?.text).toContain("not reachable");
		expect(copy).not.toHaveBeenCalled();
	});

	it("fails clearly for an unknown --chat", async () => {
		const { host } = makeHost(
			{ chat: "nope" },
			{
				client: {
					getSession: async () => undefined,
					listSessions: async () => [],
				},
			},
		);
		await expect(supportCommand(host, [])).rejects.toThrow(/chat not found/);
	});
});

describe("feedback", () => {
	const file = (name: string, bytes: number) => {
		const path = join(dir, name);
		writeFileSync(path, Buffer.alloc(bytes, 97));
		return path;
	};
	const apiEnv = {
		HITCHQUILL_API_URL: "https://hitchquill.example.com",
		HITCHQUILL_API_TOKEN: "tok",
	};

	it("enforces the app's file limits", async () => {
		await expect(
			readFeedbackFiles(
				Array.from({ length: FEEDBACK_MAX_FILES + 1 }, (_, i) =>
					file(`f${i}`, 1),
				),
			),
		).rejects.toThrow(/at most 5/);
		await expect(
			readFeedbackFiles([file("big", 5 * 1024 * 1024 + 1)]),
		).rejects.toThrow(/over 5 MB/);
		await expect(
			readFeedbackFiles([file("a", 4_500_000), file("b", 4_500_000)]),
		).rejects.toThrow(/over 8 MB/);
		await expect(readFeedbackFiles([join(dir, "missing")])).rejects.toThrow(
			/not a file/,
		);
		const ok = await readFeedbackFiles([file("n.png", 3)]);
		expect(ok[0]).toMatchObject({
			name: "n.png",
			contentType: "image/png",
			sizeBytes: 3,
		});
	});

	it("needs a message and sends nothing on --dry-run", async () => {
		const noMessage = makeHost();
		await expect(feedbackCommand(noMessage.host, [])).rejects.toThrow(
			/needs a message/,
		);
		const fetchSpy = vi.fn();
		const { host, printed } = makeHost(
			{ "dry-run": true },
			{ fetch: fetchSpy as never },
		);
		await feedbackCommand(host, ["hello", "there"]);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(printed[0]?.text).toContain("hello there");
	});

	it("posts the message and files to /v1/feedback", async () => {
		const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
		const { host, printed } = makeHost(
			{ attach: [file("a.txt", 5)] as never },
			{ fetch: fetchSpy as never },
		);
		host.env = { ...host.env, ...apiEnv };
		await expect(feedbackCommand(host, ["It works"])).resolves.toBe(0);
		const [url, init] = fetchSpy.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("https://hitchquill.example.com/v1/feedback");
		const body = JSON.parse(String(init.body));
		expect(body.text).toBe("It works");
		expect(body.attachments).toHaveLength(1);
		expect(body.attachments[0].base64).toBe(
			Buffer.from("aaaaa").toString("base64"),
		);
		expect((init.headers as Record<string, string>).authorization).toBe(
			"Bearer tok",
		);
		expect(printed[0]?.text).toContain("Sent.");
	});

	it("says what went wrong for a too-large upload and refuses plain http", async () => {
		const { host } = makeHost(
			{},
			{ fetch: (async () => new Response("{}", { status: 413 })) as never },
		);
		host.env = { ...host.env, ...apiEnv };
		await expect(feedbackCommand(host, ["x"])).rejects.toThrow(/too large/);
		host.env = {
			...host.env,
			HITCHQUILL_API_URL: "http://hitchquill.example.com",
		};
		await expect(feedbackCommand(host, ["x"])).rejects.toThrow(/https/);
	});

	it("lists what the person sent", async () => {
		const fetchSpy = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						feedback: [
							{
								id: "12345678-aaaa",
								text: "Slow start\nmore",
								status: "in_progress",
								attachments: [],
								replies: [
									{
										id: "r",
										name: "Sam",
										text: "Looking",
										createdAt: "2026-11-02T00:00:00Z",
									},
								],
								createdAt: "2026-11-01T00:00:00Z",
							},
						],
					}),
					{ status: 200 },
				),
		);
		const { host, printed } = makeHost({}, { fetch: fetchSpy as never });
		host.env = { ...host.env, ...apiEnv };
		await feedbackCommand(host, ["list"]);
		expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
			"https://hitchquill.example.com/v1/feedback/mine",
		);
		expect(printed[0]?.text).toContain("in progress");
		expect(printed[0]?.text).toContain("reply from Sam");
	});

	it("keeps a message that --json would have swallowed", async () => {
		const { host, printed } = makeHost({ json: "my message", "dry-run": true });
		await feedbackCommand(host, []);
		expect(printed[0]?.data).toMatchObject({ message: "my message" });
	});
});

describe("dispatch from the CLI entry point", () => {
	it("routes effort and feedback through main without a daemon", async () => {
		const { main } = await import("../index.js");
		const env = { HITCHQUILL_CLI_CONFIG: join(dir, "cli.json") };
		const out = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(() => true);
		try {
			await expect(main(["effort", "low", "--json"], env)).resolves.toBe(0);
			await expect(main(["feedback", "--dry-run", "hello"], env)).resolves.toBe(
				0,
			);
			await expect(main(["feedback"], env)).resolves.toBe(2);
		} finally {
			out.mockRestore();
		}
		expect(readCliConfig(env).effort).toBe("low");
	});
});
