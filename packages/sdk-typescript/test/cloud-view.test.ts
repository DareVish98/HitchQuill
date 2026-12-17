import { describe, expect, it } from "vitest";
import {
	branchUrl,
	describeTaskProblem,
	HitchQuillApiError,
	isFinishedStatus,
	isLiveStatus,
	pollDelay,
	relativeTime,
	statusIcon,
	statusLabel,
	tasksToAnnounce,
	taskTitle,
} from "../src/index.js";

describe("task status", () => {
	it("separates live, finished and interrupted tasks", () => {
		for (const live of ["queued", "running", "waiting-approval"]) {
			expect(isLiveStatus(live)).toBe(true);
			expect(isFinishedStatus(live)).toBe(false);
		}
		for (const done of ["completed", "failed", "cancelled"]) {
			expect(isFinishedStatus(done)).toBe(true);
			expect(isLiveStatus(done)).toBe(false);
		}
		// Nothing resumes an interrupted task: neither live nor finished.
		expect(isLiveStatus("interrupted")).toBe(false);
		expect(isFinishedStatus("interrupted")).toBe(false);
	});
	it("words and icons every status, and passes an unknown one through", () => {
		expect(statusLabel("queued")).toBe("Starting");
		expect(statusLabel("completed")).toBe("Done");
		expect(statusLabel("something-new")).toBe("something-new");
		expect(statusIcon("running")).toBe("sync~spin");
		expect(statusIcon("something-new")).toBe("question");
	});
});

describe("branchUrl", () => {
	it("links the branch on the repository's web page", () => {
		expect(
			branchUrl(
				"https://gitlab.example/group/sub/proj.git",
				"hitchquill/abc-123",
			),
		).toBe("https://gitlab.example/group/sub/proj/-/tree/hitchquill/abc-123");
	});
	it("handles a trailing slash and encodes odd characters", () => {
		expect(branchUrl("https://gitlab.example/g/p/", "hitchquill/a b")).toBe(
			"https://gitlab.example/g/p/-/tree/hitchquill/a%20b",
		);
	});
	it("has no link for a repository it cannot make one for", () => {
		expect(branchUrl("ssh://git@gitlab.example/g/p.git", "x")).toBeUndefined();
		expect(branchUrl("not a url", "x")).toBeUndefined();
	});
});

describe("relativeTime", () => {
	const now = Date.parse("2026-11-17T12:00:00Z");
	const ago = (ms: number) => new Date(now - ms).toISOString();
	it("speaks in the coarsest unit that fits", () => {
		expect(relativeTime(ago(10_000), now)).toBe("just now");
		expect(relativeTime(ago(60_000), now)).toBe("1 minute ago");
		expect(relativeTime(ago(5 * 60_000), now)).toBe("5 minutes ago");
		expect(relativeTime(ago(2 * 3_600_000), now)).toBe("2 hours ago");
		expect(relativeTime(ago(26 * 3_600_000), now)).toBe("yesterday");
		expect(relativeTime(ago(4 * 86_400_000), now)).toBe("4 days ago");
	});
	it("says nothing for a missing or broken time", () => {
		expect(relativeTime(undefined, now)).toBe("");
		expect(relativeTime("garbage", now)).toBe("");
	});
});

describe("taskTitle", () => {
	it("uses what was asked when this computer remembers it", () => {
		expect(
			taskTitle({ id: "1234567890" }, { objective: "  fix\nthe   parser " }),
		).toBe("fix the parser");
		expect(taskTitle({ id: "1" }, { objective: "x".repeat(200) })).toHaveLength(
			70,
		);
	});
	it("falls back to a short id", () => {
		expect(taskTitle({ id: "1234567890abcdef" })).toBe("Task 12345678");
	});
});

describe("describeTaskProblem", () => {
	it("tells a person what to do about each way it can fail", () => {
		expect(
			describeTaskProblem(
				new HitchQuillApiError(503, "remote tasks are not enabled"),
			),
		).toMatchObject({ kind: "not-enabled" });
		expect(
			describeTaskProblem(
				new HitchQuillApiError(
					403,
					"token scope does not permit this endpoint",
				),
			),
		).toMatchObject({ kind: "sign-in" });
		expect(
			describeTaskProblem(new HitchQuillApiError(401, "expired")),
		).toMatchObject({
			kind: "sign-in",
		});
		expect(
			describeTaskProblem(
				new HitchQuillApiError(403, "remote tasks are available to developers"),
			),
		).toMatchObject({ kind: "developers-only" });
		const limit = describeTaskProblem(
			new HitchQuillApiError(
				429,
				"you already have 3 remote tasks running (the limit is 3)",
			),
		);
		expect(limit.kind).toBe("limit");
		expect(limit.message).toContain("limit is 3");
		expect(describeTaskProblem(new TypeError("fetch failed"))).toMatchObject({
			kind: "unreachable",
		});
		expect(
			describeTaskProblem(new HitchQuillApiError(400, "bad repo")),
		).toEqual({
			kind: "other",
			message: "bad repo",
		});
	});
});

describe("tasksToAnnounce", () => {
	const now = Date.parse("2026-11-17T12:00:00Z");
	const at = (hoursAgo: number) =>
		new Date(now - hoursAgo * 3_600_000).toISOString();
	const task = (id: string, status: string, hoursAgo = 1) => ({
		id,
		status,
		createdAt: at(hoursAgo + 1),
		updatedAt: at(hoursAgo),
	});
	const mine = (...ids: string[]) =>
		Object.fromEntries(ids.map((id) => [id, { startedAt: "x" }]));

	it("announces an ended task started on this computer, once", () => {
		const tasks = [task("a", "completed")];
		expect(tasksToAnnounce(tasks, mine("a"), new Set(), now)).toEqual(tasks);
		expect(tasksToAnnounce(tasks, mine("a"), new Set(["a"]), now)).toEqual([]);
	});
	it("leaves running tasks alone", () => {
		for (const status of ["queued", "running", "waiting-approval"])
			expect(
				tasksToAnnounce([task("a", status)], mine("a"), new Set(), now),
			).toEqual([]);
	});
	it("ignores tasks started elsewhere", () => {
		expect(
			tasksToAnnounce([task("a", "completed")], mine("b"), new Set(), now),
		).toEqual([]);
	});
	it("skips what ended more than a day ago, and what has no usable time", () => {
		expect(
			tasksToAnnounce([task("a", "failed", 25)], mine("a"), new Set(), now),
		).toEqual([]);
		expect(
			tasksToAnnounce(
				[{ id: "a", status: "failed" }],
				mine("a"),
				new Set(),
				now,
			),
		).toEqual([]);
	});
	it("includes failed, interrupted and cancelled tasks, so each can be marked seen", () => {
		const tasks = ["failed", "interrupted", "cancelled"].map((s, i) =>
			task(`t${i}`, s),
		);
		expect(
			tasksToAnnounce(tasks, mine("t0", "t1", "t2"), new Set(), now),
		).toHaveLength(3);
	});
	it("never returns more than three, so a long absence is not a wall of messages", () => {
		const tasks = ["a", "b", "c", "d", "e"].map((id) => task(id, "completed"));
		expect(
			tasksToAnnounce(tasks, mine("a", "b", "c", "d", "e"), new Set(), now),
		).toHaveLength(3);
	});
});

describe("pollDelay", () => {
	it("is quick while something runs and slow otherwise", () => {
		expect(pollDelay([{ status: "running" }], false)).toBe(30_000);
		expect(pollDelay([{ status: "completed" }], false)).toBe(300_000);
		expect(pollDelay([], false)).toBe(300_000);
	});
	it("stops when the server has said no", () => {
		expect(pollDelay([{ status: "running" }], true)).toBeUndefined();
	});
});
