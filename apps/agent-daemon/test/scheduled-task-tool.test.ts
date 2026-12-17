import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildToolRequest, toolsForPrompt } from "../src/provider.js";
import { scheduledOptionsOf } from "../src/server.js";

const params = (extra: Partial<PromptParams> = {}) =>
	({
		sessionId: "s",
		prompt: "do the work",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		mode: "Agent",
		...extra,
	}) as PromptParams;

const names = (extra: Partial<PromptParams> = {}) =>
	toolsForPrompt(params(extra), extra.mode ?? "Agent").map(
		(tool) => tool.function.name,
	);

beforeEach(() => {
	process.env.HITCHQUILL_APP_BRIDGE = "on";
	process.env.HITCHQUILL_TOOLSET = "full";
});

afterEach(() => {
	delete process.env.HITCHQUILL_APP_BRIDGE;
	delete process.env.HITCHQUILL_TOOLSET;
	delete process.env.HITCHQUILL_SCHEDULED_TASK_TOOL;
});

describe("who is offered the scheduled task tools", () => {
	it("offers create, manage and list to a main chat", () => {
		expect(names()).toEqual(
			expect.arrayContaining([
				"propose_scheduled_task",
				"manage_scheduled_task",
				"scheduled_tasks",
			]),
		);
	});

	it("keeps the writing tools out of workers and read-only modes", () => {
		for (const list of [
			names({ sessionId: "subagent:abc" }),
			names({ mode: "Ask" }),
		]) {
			expect(list).not.toContain("propose_scheduled_task");
			expect(list).not.toContain("manage_scheduled_task");
		}
		expect(names({ mode: "Ask" })).toContain("scheduled_tasks");
	});

	it("offers none of them without the app, or when switched off", () => {
		delete process.env.HITCHQUILL_APP_BRIDGE;
		expect(names().join()).not.toMatch(/scheduled_task/);
		process.env.HITCHQUILL_APP_BRIDGE = "on";
		process.env.HITCHQUILL_SCHEDULED_TASK_TOOL = "off";
		expect(names()).not.toContain("propose_scheduled_task");
	});

	it("prefers HitchQuill's own scheduler to cron and the like", () => {
		const tool = toolsForPrompt(params(), "Agent").find(
			(item) => item.function.name === "propose_scheduled_task",
		);
		expect(JSON.stringify(tool?.function)).toContain("cron, launchd");
	});
});

describe("the model's calls become requests", () => {
	it("builds a proposal with the schedule and options", () => {
		expect(
			buildToolRequest("propose_scheduled_task", "c1", {
				name: "Morning digest",
				prompt: "Summarise open MRs",
				schedule: { kind: "weekdays", time: "09:00" },
				permissions: "trusted",
				place: "cloud",
				model: " m ",
			}),
		).toMatchObject({
			tool: "proposeScheduledTask",
			name: "Morning digest",
			schedule: { kind: "weekdays", time: "09:00" },
			permissions: "trusted",
			place: "cloud",
			modelId: "m",
		});
	});

	it("builds a management request with only the fields given", () => {
		const request = buildToolRequest("manage_scheduled_task", "c2", {
			action: "update",
			task: "Morning digest",
			schedule: { kind: "daily", time: "08:30" },
		});
		expect(request).toMatchObject({
			tool: "manageScheduledTask",
			action: "update",
			task: "Morning digest",
		});
		expect(request).not.toHaveProperty("prompt");
	});

	it("rejects an action the app does not have", () => {
		expect(() =>
			buildToolRequest("manage_scheduled_task", "c3", {
				action: "explode",
				task: "x",
			}),
		).toThrow();
	});

	it("reads through the data tool", () => {
		expect(
			buildToolRequest("scheduled_tasks", "c4", { query: "digest" }),
		).toMatchObject({
			tool: "appData",
			name: "scheduled_tasks",
			query: "digest",
		});
	});
});

describe("the form's other fields", () => {
	it("carries effort, chat, folder, posting and paused on a proposal", () => {
		expect(
			buildToolRequest("propose_scheduled_task", "c5", {
				name: "Digest",
				prompt: "p",
				schedule: { kind: "daily", time: "09:00" },
				effort: "high",
				chatMode: "existing",
				chatId: "this",
				folder: " app ",
				postMessages: true,
				enabled: false,
			}),
		).toMatchObject({
			tool: "proposeScheduledTask",
			effort: "high",
			chatMode: "existing",
			chatId: "this",
			folder: "app",
			postMessages: true,
			enabled: false,
		});
	});

	it("carries a filing folder and effort on an update", () => {
		const request = buildToolRequest("manage_scheduled_task", "c6", {
			action: "update",
			task: "t1",
			filingFolderId: "f1",
			effort: "max",
		});
		expect(request).toMatchObject({ filingFolderId: "f1", effort: "max" });
		expect(request).not.toHaveProperty("enabled");
	});

	it("refuses an effort or chat mode the form does not have", () => {
		expect(() =>
			buildToolRequest("manage_scheduled_task", "c7", {
				action: "update",
				task: "t1",
				effort: "extreme",
			}),
		).toThrow(/effort must be one of none, low, medium, high, xhigh, max/);
		expect(() =>
			buildToolRequest("propose_scheduled_task", "c8", {
				name: "n",
				prompt: "p",
				schedule: { kind: "daily", time: "09:00" },
				chatMode: "none",
				place: "computer",
			}),
		).toThrow(/only for a cloud task/);
	});

	it("passes on only the form fields given, keeping false", () => {
		expect(
			scheduledOptionsOf({
				effort: "low",
				enabled: false,
				postMessages: false,
			}),
		).toEqual({ effort: "low", enabled: false, postMessages: false });
		expect(scheduledOptionsOf({})).toEqual({});
	});

	it("asks scheduled_tasks for one task's runs", () => {
		expect(
			buildToolRequest("scheduled_tasks", "c9", { task: " t1 " }),
		).toMatchObject({ tool: "appData", name: "scheduled_tasks", task: "t1" });
		expect(
			buildToolRequest("usage_summary", "c10", { task: "t1" }),
		).not.toHaveProperty("task");
	});

	it("tells the model ids come from scheduled_tasks and secrets stay in the form", () => {
		const tools = toolsForPrompt(params(), "Agent");
		const text = (name: string) =>
			JSON.stringify(
				tools.find((item) => item.function.name === name)?.function,
			);
		expect(text("manage_scheduled_task")).toContain(
			"the id from scheduled_tasks",
		);
		expect(text("manage_scheduled_task")).toContain("secrets, sign-ins");
		expect(text("propose_scheduled_task")).toContain("secrets, sign-ins");
		expect(text("scheduled_tasks")).toContain("last 10 runs");
	});
});

describe("everything the Scheduled tab can do", () => {
	it("offers stop, a new link, copy as a template and open the form", () => {
		for (const action of ["stop", "new_link", "copy_template", "open_form"])
			expect(
				buildToolRequest("manage_scheduled_task", "m1", { action, task: "t1" }),
			).toMatchObject({ tool: "manageScheduledTask", action, task: "t1" });
	});

	it("carries notifications, cap, link, a new folder and run now", () => {
		const request = buildToolRequest("propose_scheduled_task", "p1", {
			name: "Sweep",
			prompt: "Review",
			schedule: { kind: "daily", time: "09:00" },
			place: "cloud",
			notify: "changes",
			spendCapUsd: 2.5,
			webhook: true,
			webhookFilter: "gitlab-merge-request-opened",
			fileInNewFolder: true,
			runAfterSave: true,
		});
		expect(request).toMatchObject({
			notify: "changes",
			spendCapUsd: 2.5,
			webhook: true,
			webhookFilter: "gitlab-merge-request-opened",
			fileInNewFolder: true,
			runAfterSave: true,
		});
		expect(
			scheduledOptionsOf({ webhook: false, spendCapUsd: 0, notify: "never" }),
		).toEqual({ webhook: false, spendCapUsd: 0, notify: "never" });
	});

	it("refuses a notify, cap or link filter the form does not have", () => {
		const build = (extra: Record<string, unknown>) => () =>
			buildToolRequest("manage_scheduled_task", "m2", {
				action: "update",
				task: "t1",
				...extra,
			});
		expect(build({ notify: "sometimes" })).toThrow(/notify must be/);
		expect(build({ spendCapUsd: -1 })).toThrow(/spendCapUsd/);
		expect(build({ spendCapUsd: "5" })).toThrow(/spendCapUsd/);
		expect(build({ webhookFilter: "push" })).toThrow(/webhookFilter/);
	});

	it("tells the model the link is never shown to it", () => {
		const text = JSON.stringify(
			toolsForPrompt(params(), "Agent").find(
				(item) => item.function.name === "manage_scheduled_task",
			)?.function,
		);
		expect(text).toContain("never shown to you");
		expect(text).toContain("open_form");
	});
});

describe("an interval needs no start time from the model", () => {
	const text = () =>
		JSON.stringify(
			toolsForPrompt(params(), "Agent").find(
				(item) => item.function.name === "propose_scheduled_task",
			)?.function,
		);

	it("says so in the tool description", () => {
		expect(text()).toContain("never ask the user for a start time");
	});

	it("documents anchor as an ISO timestamp for an explicit start", () => {
		expect(text()).toContain('"anchor"');
		expect(text()).toContain("ISO 8601");
	});
});
