import { describe, expect, it, vi } from "vitest";

const kept: number[] = [];
vi.mock("@shell/scheduledTasks", () => ({
	keepRunsPerTask: (count: number) => kept.push(count),
}));
vi.mock("./chat.js", () => ({ providerModels: async () => [] }));

import {
	automationSettings,
	DEFAULTS,
	setAutomationSetting,
} from "./automation-settings.js";
import { archivedSince } from "./orchestrations.js";

function store(initial?: unknown) {
	let saved = initial;
	return {
		settings: {
			get: <T>() => saved as T,
			set: async (_key: string, value: unknown) => {
				saved = value;
			},
		},
	};
}

describe("automation settings", () => {
	it("starts from the defaults and ignores what it does not know", () => {
		expect(automationSettings(store())).toEqual(DEFAULTS);
		const odd = store({
			scheduled: { place: "moon", keepRuns: 7, costLimitUsd: -3 },
			orchestrations: { maxParallel: 99, onFailure: "panic" },
		});
		expect(automationSettings(odd)).toEqual(DEFAULTS);
	});

	it("saves each field checked, and applies the history kept", async () => {
		const context = store();
		await setAutomationSetting(context, "scheduled.missed", "skip");
		await setAutomationSetting(context, "scheduled.costLimitUsd", 25);
		await setAutomationSetting(context, "scheduled.keepRuns", 500);
		await setAutomationSetting(context, "orchestrations.maxParallel", 3);
		await setAutomationSetting(context, "orchestrations.onFailure", "ask");
		const now = automationSettings(context);
		expect(now.scheduled).toMatchObject({
			missed: "skip",
			costLimitUsd: 25,
			keepRuns: 500,
		});
		expect(now.orchestrations).toMatchObject({
			maxParallel: 3,
			onFailure: "ask",
		});
		expect(kept.at(-1)).toBe(500);
		await expect(
			setAutomationSetting(context, "scheduled.keepRuns", 7),
		).rejects.toThrow();
		await expect(
			setAutomationSetting(context, "orchestrations.onFailure", "panic"),
		).rejects.toThrow();
	});
});

describe("archivedSince", () => {
	const day = 86_400_000;
	const now = Date.parse("2026-12-24T00:00:00Z");
	const ended = (status: string, daysAgo: number, needsAction = false) => ({
		parentStatus: status,
		startedAt: new Date(now - (daysAgo + 1) * day).toISOString(),
		parent: {
			updatedAt: new Date(now - daysAgo * day).toISOString(),
			needsAction,
		},
	});
	it("leaves out finished orchestrations older than the days chosen", () => {
		expect(archivedSince(ended("completed", 10) as never, 7, now)).toBe(true);
		expect(archivedSince(ended("completed", 3) as never, 7, now)).toBe(false);
		expect(archivedSince(ended("running", 30) as never, 7, now)).toBe(false);
		expect(archivedSince(ended("failed", 30, true) as never, 7, now)).toBe(
			false,
		);
	});
});
