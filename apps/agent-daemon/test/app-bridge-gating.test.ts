import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	appBridgeAvailable,
	appToolsOffered,
	appViewToolOffered,
	cloudTaskToolOffered,
	toolsForPrompt,
} from "../src/provider.js";

const params = (extra: Partial<PromptParams> = {}) =>
	({
		sessionId: "s",
		prompt: "check the usage view",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		mode: "Agent",
		...extra,
	}) as PromptParams;

/** Every tool the extension answers: the ones that need the host to reply. */
const BRIDGED = [
	"app_view",
	"usage_summary",
	"app_status",
	"cloud_tasks",
	"app_library",
	"app_settings",
	"read_cloud_task_log",
	"propose_cloud_task",
];

const offeredNames = (extra: Partial<PromptParams> = {}) => {
	const names = new Set(
		toolsForPrompt(params(extra), extra.mode ?? "Agent").map(
			(tool) => tool.function.name,
		),
	);
	return BRIDGED.filter((name) => names.has(name));
};

afterEach(() => {
	for (const name of [
		"HITCHQUILL_APP_BRIDGE",
		"HITCHQUILL_EDITION",
		"HITCHQUILL_APP_TOOLS",
		"HITCHQUILL_APP_VIEW_TOOL",
		"HITCHQUILL_CLOUD_TASK_TOOL",
		"HITCHQUILL_TOOLSET",
	])
		delete process.env[name];
});

describe("tools only a host that answers the app's requests can use", () => {
	it("are not offered to a host that does not say it answers them (the CLI, the JetBrains plugin, the ReSharper bridge)", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		expect(appBridgeAvailable()).toBe(false);
		expect(appToolsOffered()).toBe(false);
		expect(appViewToolOffered()).toBe(false);
		expect(cloudTaskToolOffered()).toBe(false);
		expect(offeredNames()).toEqual([]);
		// Not even for something that is not "on".
		process.env.HITCHQUILL_APP_BRIDGE = "1";
		expect(offeredNames()).toEqual([]);
	});

	it("are all offered to a developer's main chat in the extension", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		process.env.HITCHQUILL_APP_BRIDGE = "on";
		expect(offeredNames().sort()).toEqual([...BRIDGED].sort());
	});

	it("are still not offered to the business edition, a sub-agent or a pod, bridge or not", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		process.env.HITCHQUILL_APP_BRIDGE = "on";
		process.env.HITCHQUILL_EDITION = "business";
		expect(offeredNames()).toEqual([]);
		delete process.env.HITCHQUILL_EDITION;
		expect(offeredNames({ sessionId: "subagent:child" })).toEqual([]);
		// A pod: its own switches are off whatever else is set.
		process.env.HITCHQUILL_APP_TOOLS = "off";
		process.env.HITCHQUILL_APP_VIEW_TOOL = "off";
		process.env.HITCHQUILL_CLOUD_TASK_TOOL = "off";
		expect(offeredNames()).toEqual([]);
	});

	it("each switch still turns off what it governs, with the bridge on", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		process.env.HITCHQUILL_APP_BRIDGE = "on";
		process.env.HITCHQUILL_APP_VIEW_TOOL = "off";
		expect(offeredNames()).not.toContain("app_view");
		expect(offeredNames()).toContain("usage_summary");
		delete process.env.HITCHQUILL_APP_VIEW_TOOL;
		process.env.HITCHQUILL_APP_TOOLS = "off";
		expect(
			offeredNames().filter(
				(name) =>
					name !== "read_cloud_task_log" && name !== "propose_cloud_task",
			),
		).toEqual([]);
		delete process.env.HITCHQUILL_APP_TOOLS;
		process.env.HITCHQUILL_CLOUD_TASK_TOOL = "off";
		expect(offeredNames()).not.toContain("propose_cloud_task");
		expect(offeredNames()).not.toContain("read_cloud_task_log");
		expect(offeredNames()).toContain("app_view");
	});
});
