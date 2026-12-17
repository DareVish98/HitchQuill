import { describe, expect, it } from "vitest";
import {
	describeCloudTasksForChat,
	describeEvent,
	describeSpend,
	splitCloudOptions,
	summarizeCloudSpend,
} from "../src/index.js";

describe("/cloud --files", () => {
	it("asks outright to send files too, in any order with the other flags", () => {
		expect(splitCloudOptions("--files read the notes")).toEqual({
			objective: "read the notes",
			withFiles: true,
		});
		expect(splitCloudOptions("--budget 5 --files read the notes")).toEqual({
			objective: "read the notes",
			spendBudgetUsd: 5,
			withFiles: true,
		});
		// Only at the start: the task's own words are left alone.
		expect(splitCloudOptions("read --files")).toEqual({
			objective: "read --files",
		});
	});
});

describe("/cloud --budget", () => {
	it("takes a leading dollar amount off the task", () => {
		expect(splitCloudOptions("--budget 20 fix the failing tests")).toEqual({
			objective: "fix the failing tests",
			spendBudgetUsd: 20,
		});
		expect(splitCloudOptions("--budget=$20.50 fix it")).toEqual({
			objective: "fix it",
			spendBudgetUsd: 20.5,
		});
		expect(splitCloudOptions("--budget $5 fix it")).toEqual({
			objective: "fix it",
			spendBudgetUsd: 5,
		});
	});

	it("leaves a task with no budget alone, and never eats the task's own words", () => {
		expect(splitCloudOptions("  fix the tests ")).toEqual({
			objective: "fix the tests",
		});
		expect(splitCloudOptions("explain why --budget 20 is a flag")).toEqual({
			objective: "explain why --budget 20 is a flag",
		});
	});

	it("asks again for an amount it cannot use, rather than starting without it", () => {
		for (const text of [
			"--budget fix the tests",
			"--budget abc fix it",
			"--budget 0 fix it",
			"--budget -5 fix it",
			"--budget 20000 fix it",
			"--budget 1.234 fix it",
			"--budget",
		]) {
			expect(splitCloudOptions(text), text).toHaveProperty("error");
		}
	});

	it("returns an empty task when only a budget was typed, for the caller to ask about", () => {
		expect(splitCloudOptions("--budget 20")).toEqual({
			objective: "",
			spendBudgetUsd: 20,
		});
	});
});

describe("/cloud --model", () => {
	it("takes a model name, with or without a budget, in either order", () => {
		expect(
			splitCloudOptions("--model databricks-claude-sonnet-5-5 fix the tests"),
		).toEqual({
			objective: "fix the tests",
			modelId: "databricks-claude-sonnet-5-5",
		});
		expect(
			splitCloudOptions("--model=claude-opus-5-5 --budget 20 fix it"),
		).toEqual({
			objective: "fix it",
			modelId: "claude-opus-5-5",
			spendBudgetUsd: 20,
		});
		expect(splitCloudOptions("--budget 5 --model a.b:c/d-1 fix it")).toEqual({
			objective: "fix it",
			modelId: "a.b:c/d-1",
			spendBudgetUsd: 5,
		});
	});

	it("asks again for a name it cannot use, or a flag given twice", () => {
		for (const text of [
			"--model",
			"--model bad$name fix it",
			"--model a --model b fix it",
			"--budget 5 --budget 6 fix it",
		])
			expect(splitCloudOptions(text), text).toHaveProperty("error");
	});

	it("leaves the words of the task alone", () => {
		expect(splitCloudOptions("explain the --model flag")).toEqual({
			objective: "explain the --model flag",
		});
	});
});

describe("what a task has cost against its budget", () => {
	it("says dollars spent of the budget", () => {
		expect(
			describeSpend({ modelCostMicros: 3_200_000, spendBudgetUsd: 20 }),
		).toBe("$3.20 of $20");
		expect(
			describeSpend({ modelCostMicros: 12_340_000, spendBudgetUsd: 20.5 }),
		).toBe("$12.34 of $20.50");
	});

	it("says the budget before anything is spent, and just the spend when there is none", () => {
		expect(describeSpend({ spendBudgetUsd: 20 })).toBe("$20 budget");
		expect(describeSpend({ modelCostMicros: 1_500_000 })).toBe("$1.50 spent");
		expect(describeSpend({})).toBeUndefined();
		expect(
			describeSpend({ modelCostMicros: 0, spendBudgetUsd: 0 }),
		).toBeUndefined();
	});
});

describe("what cloud tasks cost, apart from the chats on this computer", () => {
	const now = Date.parse("2026-11-18T12:00:00Z");
	const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString();
	const task = (
		id: string,
		hours: number,
		micros?: number,
		budget?: number,
	) => ({
		id,
		title: `task ${id}`,
		status: "completed",
		modelCostMicros: micros,
		spendBudgetUsd: budget,
		updatedAt: hoursAgo(hours),
	});

	it("adds up each task on the day it last ran, per range", () => {
		const summary = summarizeCloudSpend(
			[
				task("a", 2, 3_200_000, 20),
				task("b", 30, 12_000_000),
				task("c", 24 * 20, 5_000_000),
				task("d", 24 * 200, 9_000_000),
			],
			now,
		);
		expect(summary.ranges["24h"]).toEqual({ usd: 3.2, tasks: 1, uncounted: 0 });
		expect(summary.ranges["7d"].usd).toBeCloseTo(15.2);
		expect(summary.ranges["30d"].usd).toBeCloseTo(20.2);
		expect(summary.ranges["90d"]).toMatchObject({ tasks: 3 });
		expect(summary.tasks.map((t) => t.id)).toEqual(["a", "b", "c", "d"]);
		expect(summary.tasks[0]).toMatchObject({ usd: 3.2, budgetUsd: 20 });
	});

	it("counts a task in 'month' only when it last ran this calendar month", () => {
		const at = new Date(2026, 9, 20, 12, 0, 0).getTime();
		const ran = (id: string, day: number, hour: number, micros: number) => ({
			id,
			title: id,
			status: "completed",
			modelCostMicros: micros,
			updatedAt: new Date(2026, 9, day, hour, 0, 0).toISOString(),
		});
		const summary = summarizeCloudSpend(
			[
				ran("a", 20, 8, 2_000_000),
				ran("b", 1, 0, 3_000_000),
				{
					...ran("c", 1, 0, 5_000_000),
					updatedAt: new Date(2026, 8, 30, 23, 0, 0).toISOString(),
				},
			],
			at,
		);
		expect(summary.ranges.month).toEqual({ usd: 5, tasks: 2, uncounted: 0 });
		// the last day of September is inside 30 days but not this month
		expect(summary.ranges["30d"].tasks).toBe(3);
	});

	it("says how many tasks have no cost, rather than counting them as free", () => {
		const summary = summarizeCloudSpend(
			[task("a", 1, 2_000_000), task("b", 2), task("c", 3, 0)],
			now,
		);
		expect(summary.ranges["24h"]).toEqual({ usd: 2, tasks: 3, uncounted: 2 });
		expect(summary.tasks.find((t) => t.id === "b")?.usd).toBeNull();
	});

	it("drops a task with no usable date, and keeps the newest fifty", () => {
		const many = Array.from({ length: 60 }, (_, i) =>
			task(String(i), i + 1, 1),
		);
		expect(summarizeCloudSpend(many, now).tasks).toHaveLength(50);
		expect(
			summarizeCloudSpend(
				[{ id: "x", title: "x", status: "completed", updatedAt: "soon" }],
				now,
			).tasks,
		).toEqual([]);
	});
});

describe("changing a task's model", () => {
	it("is a line in the task's activity", () => {
		expect(
			describeEvent({
				type: "progress",
				payload: { modelChange: "databricks-claude-opus-5-5" },
			} as never),
		).toBe("model changed to databricks-claude-opus-5-5");
	});
});

describe("telling a chat's agent about its cloud tasks", () => {
	const now = Date.parse("2026-11-19T14:00:00Z");
	const task = (over: Record<string, unknown> = {}) => ({
		id: "58389306-d0ab-4ca1-9a60-f9c935d3cd10",
		objective: "add a one-line comment at the top of README.md",
		status: "completed",
		branch: "hitchquill/58389306-d0ab-4ca1-9a60-f9c935d3cd10",
		model: "databricks-claude-sonnet-5-5",
		spend: "$0.04 of $1",
		updatedAt: "2026-11-19T13:52:00Z",
		createdAt: "2026-11-19T13:51:00Z",
		...over,
	});

	it("says nothing when the chat has no tasks", () => {
		expect(describeCloudTasksForChat([], now)).toBeUndefined();
	});

	it("gives what 'is it done?' needs: the task, its status, how long ago, its branch, model and spend", () => {
		const text = describeCloudTasksForChat([task()], now) ?? "";
		expect(text).toContain("Cloud tasks started from this chat");
		expect(text).toContain("Task 58389306: add a one-line comment");
		expect(text).toContain("status: completed (8 min ago)");
		expect(text).toContain(
			"branch: hitchquill/58389306-d0ab-4ca1-9a60-f9c935d3cd10 (its work is pushed there)",
		);
		expect(text).toContain("model: databricks-claude-sonnet-5-5");
		expect(text).toContain("spend: $0.04 of $1");
		expect(text).toMatch(/do not guess/);
	});

	it("shows a running task as running, and a failure with its reason", () => {
		const text =
			describeCloudTasksForChat(
				[
					task({
						status: "running",
						id: "aaaaaaaa-1",
						createdAt: "2026-11-19T13:59:00Z",
						updatedAt: "2026-11-19T13:59:30Z",
					}),
					task({
						status: "failed",
						id: "bbbbbbbb-2",
						error: "the task reached its $1.00 budget (spent $1.01)",
					}),
				],
				now,
			) ?? "";
		expect(text).toContain("status: running (1 min ago)");
		expect(text).toContain("status: failed");
		expect(text).toContain("error: the task reached its $1.00 budget");
		// Newest first, and only the branch of a finished task is called pushed.
		expect(text.indexOf("aaaaaaaa")).toBeLessThan(text.indexOf("bbbbbbbb"));
		expect(text).not.toMatch(
			/aaaaaaaa[\s\S]*?\(its work is pushed there\)[\s\S]*?bbbbbbbb/,
		);
	});

	it("keeps the newest five", () => {
		const many = Array.from({ length: 9 }, (_, i) =>
			task({
				id: "id" + i + "xxxxxxxx",
				createdAt: new Date(now - i * 60_000).toISOString(),
			}),
		);
		expect(
			(describeCloudTasksForChat(many, now)?.match(/- Task /g) ?? []).length,
		).toBe(5);
	});
});
