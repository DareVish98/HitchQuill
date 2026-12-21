import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	agentWorker,
	capDiffs,
	displayPath,
	isLocalServerUrl,
	parseNameStatusZ,
	parseNumstatZ,
	resetReviewCaches,
	reviewHandlers,
	reviewTranscript,
	scopeFiles,
	stateOf,
} from "./review.js";
import type { HostContext } from "./types.js";

type Saved = Parameters<typeof reviewTranscript>[0][number];

const call = (
	id: string,
	tool: string,
	args: Record<string, unknown>,
	runId = "r1",
	createdAt = "2026-12-01T10:00:00.000Z",
): Saved =>
	({
		role: "assistant",
		content: "",
		runId,
		createdAt,
		toolRequest: { id, tool, arguments: args },
	}) as unknown as Saved;
const result = (id: string, content: string): Saved =>
	({ role: "tool", toolCallId: id, content }) as unknown as Saved;

const PATCH =
	"--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-one\n+two\n keep\n";

describe("reviewTranscript", () => {
	it("splits edits by turn and lists what was read, written and run", () => {
		const review = reviewTranscript(
			[
				call("t1", "readFile", { path: "src/b.ts" }),
				result("t1", "contents"),
				call("t2", "applyPatch", { path: "src/a.ts", patch: PATCH }),
				result("t2", "ok"),
				call(
					"t3",
					"writeFile",
					{ path: "docs/new.md", content: "a\nb\n" },
					"r2",
				),
				result("t3", "ok"),
				call("t4", "run", { command: "npm", args: ["run", "dev"] }, "r2"),
				result("t4", "  Local:   http://localhost:5173/\n"),
				call("t5", "run", { command: "ls" }, "r2"),
				result("t5", "Tool failed: no such file"),
				call("t6", "run", { command: "sleep", args: ["100"] }, "r3"),
			],
			new Set(["r3"]),
		);
		expect(review.runs.map((run) => run.runId)).toEqual(["r1", "r2"]);
		expect(review.runs[0]?.files[0]).toMatchObject({
			path: "src/a.ts",
			added: 1,
			deleted: 1,
		});
		expect(review.runs[1]?.files[0]).toMatchObject({
			path: "docs/new.md",
			status: "A",
		});
		expect(review.files).toEqual([
			{ path: "src/b.ts", reason: "read" },
			{ path: "src/a.ts", reason: "edited" },
			{ path: "docs/new.md", reason: "created" },
		]);
		expect(review.processes.map((item) => [item.label, item.status])).toEqual([
			["sleep 100", "running"],
			["ls", "failed"],
			["npm run dev", "done"],
		]);
		expect(review.servers).toEqual([
			{ url: "http://localhost:5173/", command: "npm run dev" },
		]);
		expect(review.written.map((item) => item.action)).toEqual([
			"updated",
			"created",
		]);
	});

	it("leaves out failed and refused edits", () => {
		const review = reviewTranscript([
			call("t1", "applyPatch", { path: "src/a.ts", patch: PATCH }),
			result("t1", "User denied this"),
		]);
		expect(review.runs).toEqual([]);
	});

	it("keeps published pages with their link", () => {
		const review = reviewTranscript([
			call("t1", "publishArtifact", { path: "deck.pptx", title: "Deck" }),
			result("t1", "Published at https://artifacts.example.com/a/x1."),
		]);
		expect(review.published).toEqual([
			expect.objectContaining({
				url: "https://artifacts.example.com/a/x1.",
				title: "Deck",
			}),
		]);
	});
});

describe("scopes and diffs", () => {
	const runs = [
		{ runId: "r1", files: [{ path: "a", added: 1, deleted: 0, unified: "x" }] },
		{
			runId: "r2",
			files: [
				{ path: "a", added: 2, deleted: 1, unified: "y" },
				{ path: "b", added: 3, deleted: 0 },
			],
		},
	];

	it("adds a chat's turns up and shows only the last one for last turn", () => {
		expect(scopeFiles(runs, "last turn").map((file) => file.path)).toEqual([
			"a",
			"b",
		]);
		expect(scopeFiles(runs, "this chat")[0]).toEqual({
			path: "a",
			added: 3,
			deleted: 1,
			unified: "x\ny",
		});
		// The runs themselves are not changed by adding up.
		expect(runs[0]?.files[0]?.added).toBe(1);
	});

	it("drops diffs over the per-file and total budget", () => {
		const big = "z".repeat(40_001);
		const files = capDiffs([
			{ path: "small", added: 1, deleted: 0, unified: "ok" },
			{ path: "big", added: 1, deleted: 0, unified: big },
		]);
		expect(files[0]?.unified).toBe("ok");
		expect(files[1]).toEqual({ path: "big", added: 1, deleted: 0 });
		const many = capDiffs(
			Array.from({ length: 8 }, (_, index) => ({
				path: String(index),
				added: 1,
				deleted: 0,
				unified: "z".repeat(39_000),
			})),
		);
		expect(many.filter((file) => file.unified).length).toBe(6);
	});
});

describe("small helpers", () => {
	it("shows paths inside the repository relative to it", () => {
		expect(displayPath("/repo/src/a.ts", "/repo")).toBe("src/a.ts");
		expect(displayPath("/elsewhere/a.ts", "/repo")).toBe("/elsewhere/a.ts");
		expect(displayPath("src/a.ts", "/repo")).toBe("src/a.ts");
		expect(displayPath("/repo/a.ts", undefined)).toBe("/repo/a.ts");
	});

	it("names the chat's state from its newest run", () => {
		expect(stateOf([])).toBe("idle");
		expect(stateOf([{ status: "completed" }, { status: "queued" }])).toBe(
			"running",
		);
		expect(stateOf([{ status: "waiting_input" }])).toBe("waiting");
		expect(stateOf([{ status: "failed" }])).toBe("failed");
		expect(stateOf([{ status: "completed" }])).toBe("done");
		expect(stateOf([{ status: "cancelled" }])).toBe("idle");
	});

	it("reads git's -z numstat and name-status, renames included", () => {
		expect(
			parseNumstatZ(
				"3\t1\tsrc/a.ts\0-\t-\tlogo.png\0" + "2\t2\t\0old.ts\0new.ts\0",
			),
		).toEqual([
			{ path: "src/a.ts", added: 3, deleted: 1 },
			{ path: "logo.png", added: 0, deleted: 0 },
			{ path: "new.ts", added: 2, deleted: 2 },
		]);
		expect([
			...parseNameStatusZ(
				"M\0src/a.ts\0A\0b.ts\0D\0c.ts\0R100\0old.ts\0new.ts\0",
			),
		]).toEqual([
			["src/a.ts", "M"],
			["b.ts", "A"],
			["c.ts", "D"],
			["new.ts", "R"],
		]);
	});

	it("shows a sub-agent while it runs and a while after it ends", () => {
		const now = Date.parse("2026-12-01T10:30:00.000Z");
		expect(
			agentWorker(
				{
					id: "a1",
					status: "running",
					objective: "Check the prices\nand more",
					model: "Sonnet 5.5",
					createdAt: "2026-12-01T10:20:00.000Z",
				},
				now,
			),
		).toMatchObject({
			id: "a1",
			title: "Check the prices",
			meta: "Sonnet 5.5 · 10m",
			status: "running",
		});
		expect(
			agentWorker(
				{
					id: "a2",
					status: "completed",
					createdAt: "2026-12-01T10:00:00.000Z",
					updatedAt: "2026-12-01T10:05:00.000Z",
				},
				now,
			),
		).toBeUndefined();
		expect(
			agentWorker({ id: "a3", status: "waiting-approval", createdAt: "x" }, now)
				?.status,
		).toBe("waiting");
	});

	it("knows a local server's address", () => {
		expect(isLocalServerUrl("http://localhost:5173/")).toBe(true);
		expect(isLocalServerUrl("http://127.0.0.1:8080/x")).toBe(true);
		expect(isLocalServerUrl("http://[::1]:3000/")).toBe(true);
		expect(isLocalServerUrl("http://example.com/")).toBe(false);
		expect(isLocalServerUrl("file:///etc/passwd")).toBe(false);
		expect(isLocalServerUrl("not a url")).toBe(false);
	});
});

describe("request checks", () => {
	const check = (kind: string, input: Record<string, unknown>) => () =>
		reviewHandlers[kind]?.check(input);
	const chat = { sessionId: "s1" };

	it("needs a chat", () => {
		expect(check("review.snapshot", {})).toThrow();
		expect(check("review.snapshot", { ...chat, scope: "forever" })).toThrow();
		expect(check("review.snapshot", { ...chat, scope: "this chat" })()).toEqual(
			{ folder: undefined, sessionId: "s1", scope: "this chat" },
		);
	});

	it("takes only known worker kinds and ops", () => {
		expect(
			check("review.worker", {
				...chat,
				id: "w1",
				workerKind: "agent",
				op: "x",
			}),
		).toThrow();
		expect(
			check("review.worker", {
				...chat,
				id: "w1",
				workerKind: "robot",
				op: "stop",
			}),
		).toThrow();
		expect(
			check("review.worker", {
				...chat,
				id: "w1",
				workerKind: "process",
				op: "stop",
			}),
		).not.toThrow();
		expect(check("review.workers", { ...chat, op: "everything" })).toThrow();
	});

	it("refuses odd pipeline hosts, projects and jobs", () => {
		const job = {
			...chat,
			host: "git.example.com",
			project: "shop/app",
			jobId: 4,
			op: "retry",
		};
		expect(check("review.ciJob", job)).not.toThrow();
		expect(
			check("review.ciJob", { ...job, host: "git.example.com/../x" }),
		).toThrow();
		expect(
			check("review.ciJob", { ...job, project: "--upload-pack=x" }),
		).toThrow();
		expect(check("review.ciJob", { ...job, jobId: -1 })).toThrow();
		expect(check("review.ciJob", { ...job, op: "delete" })).toThrow();
	});

	it("takes only https links, and only local servers to open", () => {
		expect(
			check("review.removeMergeRequest", {
				...chat,
				url: "http://git.example.com/x",
			}),
		).toThrow();
		expect(
			check("review.pipeline", { ...chat, url: "javascript:alert(1)" }),
		).toThrow();
		expect(
			check("review.openServer", { ...chat, url: "https://example.com/" }),
		).toThrow();
		expect(
			check("review.openServer", { ...chat, url: "http://localhost:5173/" }),
		).not.toThrow();
	});

	it("checks Jira keys, lists and changes", () => {
		const url = "https://example.atlassian.net/browse/SHOP-1";
		expect(check("review.jiraLoad", { key: "SHOP-1", url })).not.toThrow();
		expect(check("review.jiraLoad", { key: "shop 1", url })).toThrow();
		expect(
			check("review.jiraLoad", { key: "SHOP-1", url: "http://x" }),
		).toThrow();
		expect(
			check("review.jiraSearch", { key: "SHOP-1", list: "watchers", url }),
		).toThrow();
		expect(
			check("review.jiraSearch", {
				key: "SHOP-1",
				list: "assignee",
				q: "lee",
				url,
			}),
		).not.toThrow();
		expect(
			check("review.jiraSave", { key: "SHOP-1", url, changes: {} }),
		).toThrow();
		expect(
			check("review.jiraSave", {
				key: "SHOP-1",
				url,
				changes: { title: "New" },
			}),
		).not.toThrow();
	});

	it("takes only known deliverable ops and page choices", () => {
		expect(
			check("review.deliverable", { ...chat, id: "d", op: "open" }),
		).not.toThrow();
		expect(
			check("review.deliverable", { ...chat, id: "d", op: "rm" }),
		).toThrow();
		expect(
			check("review.deliverable", {
				...chat,
				id: "d",
				op: "delete",
				page: "all",
			}),
		).toThrow();
		expect(
			check("review.deliverable", {
				...chat,
				id: "d",
				op: "publish",
				visibility: "public",
			}),
		).toThrow();
	});
});

describe("a chat in a real Git repository", () => {
	let repo = "";
	let settings: Record<string, unknown> = {};
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: repo, stdio: "pipe" }).toString();

	beforeAll(() => {
		repo = realpathSync(mkdtempSync(join(tmpdir(), "review-test-")));
		git("init", "-q", "-b", "main");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		mkdirSync(join(repo, "src"));
		writeFileSync(join(repo, "src/a.ts"), "one\nkeep\n");
		writeFileSync(join(repo, "src/b.ts"), "read me\n");
		git("add", ".");
		git("commit", "-q", "-m", "start");
		writeFileSync(join(repo, "src/a.ts"), "two\nkeep\n");
		writeFileSync(join(repo, "secret.txt"), "not this chat's\n");
	});
	afterEach(() => {
		resetReviewCaches();
		settings = {};
	});

	const session = () => ({
		id: "s1",
		title: "Fix a",
		workLocation: { path: repo },
		runs: [{ id: "r1", status: "completed" }],
		messages: [
			call("t1", "readFile", { path: "src/b.ts" }),
			result("t1", "read me"),
			call("t2", "applyPatch", { path: "src/a.ts", patch: PATCH }),
			result("t2", "ok"),
			call("t3", "run", { command: "git", args: ["status"] }),
			result("t3", "On branch main"),
		],
	});
	const client = {
		getSession: async () => session(),
		listSubagents: async () => [],
		listChatProcesses: async () => [],
		getContextUsage: async () => undefined,
		pendingInputs: async () => ({ items: [] }),
		listMcp: async () => ({ servers: [] }),
	};
	const context = {
		client: async () => client,
		folders: async () => [{ path: repo, name: "repo", home: true }],
		send: () => undefined,
		settings: {
			get: (key: string) => settings[key],
			set: async (key: string, value: unknown) => {
				settings[key] = value;
			},
		},
		openExternal: async () => undefined,
		appVersion: "0.0.0",
	} as unknown as HostContext;
	const request = async (kind: string, input: Record<string, unknown>) => {
		const entry = reviewHandlers[kind];
		if (!entry) throw new Error(`no ${kind}`);
		return (await entry.run(entry.check(input) as never, context)) as Record<
			string,
			// biome-ignore lint/suspicious/noExplicitAny: test reads loosely
			any
		>;
	};

	it("reads the chat's changes, files and commands", async () => {
		const snapshot = await request("review.snapshot", { sessionId: "s1" });
		expect(snapshot.state).toBe("done");
		expect(snapshot.branch).toBe("main");
		expect(
			snapshot.changes.files.map((file: { path: string }) => file.path),
		).toEqual(["src/a.ts"]);
		expect(snapshot.files).toEqual(
			expect.arrayContaining([{ path: "src/b.ts", reason: "read" }]),
		);
		expect(snapshot.processes[0]).toMatchObject({ id: "t3", status: "done" });
		const tree = await request("review.snapshot", {
			sessionId: "s1",
			scope: "working tree",
		});
		expect(
			tree.changes.files.map((file: { path: string }) => file.path).sort(),
		).toEqual(["secret.txt", "src/a.ts"]);
	});

	it("gives Git's diff only for files this chat's review lists", async () => {
		const diff = await request("review.diff", {
			sessionId: "s1",
			path: "src/a.ts",
		});
		expect(diff.unified).toContain("+two");
		await expect(
			request("review.diff", { sessionId: "s1", path: "/etc/passwd" }),
		).rejects.toThrow();
		await expect(
			request("review.diff", { sessionId: "s1", path: "../outside.txt" }),
		).rejects.toThrow();
	});

	it("gives a finished command's saved output", async () => {
		const output = await request("review.processOutput", {
			sessionId: "s1",
			id: "t3",
		});
		expect(output.output).toBe("On branch main");
		await expect(
			request("review.processOutput", { sessionId: "s1", id: "nope" }),
		).rejects.toThrow();
	});

	it("refuses a pipeline job on a host none of the chat's merge requests use", async () => {
		await expect(
			request("review.ciJob", {
				sessionId: "s1",
				host: "git.example.com",
				project: "shop/app",
				jobId: 1,
				op: "retry",
			}),
		).rejects.toThrow("not this chat's");
	});

	it("opens only servers this chat started", async () => {
		await expect(
			request("review.openServer", {
				sessionId: "s1",
				url: "http://localhost:9999/",
			}),
		).rejects.toThrow();
	});

	it("remembers a merge request taken off the list", async () => {
		const url = "https://git.example.com/shop/app/-/merge_requests/7";
		await request("review.removeMergeRequest", { sessionId: "s1", url });
		const kept = (settings["review.chats"] as Record<string, unknown>)?.s1 as {
			dismissedMrs?: string[];
		};
		expect(kept.dismissedMrs).toContain(url);
	});
});
