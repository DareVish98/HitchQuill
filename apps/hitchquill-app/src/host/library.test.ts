import { describe, expect, it, vi } from "vitest";

// vitest does not read tsconfig paths: point the shared modules at their files.
vi.mock(
	"@shell/credentialBroker",
	() => import("../../../hitchquill-code/extension/src/credentialBroker.js"),
);
vi.mock(
	"@shell/crashRecovery",
	() => import("../../../hitchquill-code/extension/src/crashRecovery.js"),
);
vi.mock(
	"@shell/themeColors",
	() => import("../../../hitchquill-code/extension/src/themeColors.js"),
);
vi.mock(
	"@shell/budget",
	() => import("../../../hitchquill-code/extension/src/budget.js"),
);
vi.mock(
	"@shell/chatFolders",
	() => import("../../../hitchquill-code/extension/src/chatFolders.js"),
);
vi.mock(
	"@shell/deliverables",
	() => import("../../../hitchquill-code/extension/src/deliverables.js"),
);
vi.mock(
	"@shell/edition",
	() => import("../../../hitchquill-code/extension/src/edition.js"),
);
vi.mock(
	"@shell/shellLogic",
	() => import("../../../hitchquill-code/extension/src/shellLogic.js"),
);
vi.mock(
	"@hitchquill/core/support",
	() => import("../../../../packages/core/src/support.js"),
);
vi.mock(
	"@hitchquill/core/update",
	() => import("../../../../packages/core/src/update.js"),
);
vi.mock(
	"@hitchquill/core/pricing",
	() => import("../../../../packages/core/src/pricing.js"),
);
vi.mock(
	"@hitchquill/core/usage-audit",
	() => import("../../../../packages/core/src/usage-audit.js"),
);
vi.mock(
	"@hitchquill/core/learned-memory",
	() => import("../../../../packages/core/src/learned-memory.js"),
);

import { RequestError } from "./check.js";
import { dispatch } from "./dispatch.js";
import { libraryHandlers } from "./library.js";
import { taskTree } from "./library-activity.js";
import { ADMIN_PAGES, adminLink } from "./library-admin.js";
import { newestFirst } from "./library-agents.js";
import { canvasTree } from "./library-canvases.js";
import { SECTIONS } from "./library-common.js";
import { mcpState, serverRows } from "./library-connectors.js";
import { checkFeedbackFiles } from "./library-feedback.js";
import { conversationForest, exportName } from "./library-history.js";
import { notificationSettings } from "./library-notifications.js";
import { skillSource } from "./library-skills.js";
import { auditDirs, auditRoot } from "./library-usage.js";
import {
	type AuditRecord,
	monthKey,
	summarizeUsageMonths,
} from "./library-usage-core.js";
import { usageNodes } from "./library-usage-tree.js";
import type { HostContext } from "./types.js";

const context = {} as HostContext;
const run = (kind: string, fields: Record<string, unknown>) =>
	dispatch(libraryHandlers, context, { kind, ...fields } as never);

describe("library request checks", () => {
	it("refuses a section that is not one", async () => {
		await expect(run("library.data", { section: "secrets" })).rejects.toThrow();
	});

	it("refuses bad ids and over-long fields before running", async () => {
		await expect(
			run("library.renameConversation", { id: "../x", title: "A" }),
		).rejects.toThrow();
		await expect(
			run("library.replyFeedback", { id: "fb-1", text: "x".repeat(5000) }),
		).rejects.toThrow();
		await expect(
			run("library.setNotification", { field: "colour", value: true }),
		).rejects.toThrow();
		await expect(
			run("library.budgetRequest", {
				amountMicros: "-5",
				reason: "more",
				idempotencyKey: "k1",
			}),
		).rejects.toThrow();
		await expect(run("admin.open", { page: "secrets" })).rejects.toThrow();
	});

	it("knows every section the shell names", () => {
		for (const section of [
			"history",
			"connectors",
			"skills",
			"canvases",
			"activity",
			"memory",
			"usage",
			"agents",
			"signins",
			"notifications",
			"feedback",
		])
			expect(SECTIONS).toContain(section);
	});
});

describe("chats", () => {
	it("puts forks under their chat and filed chats in their folder", () => {
		const roots = conversationForest(
			[
				{ id: "a", title: "First", updatedAt: "2026-12-01T00:00:00Z" },
				{
					id: "b",
					title: "Fork",
					updatedAt: "2026-12-02T00:00:00Z",
					parentSessionId: "a",
				},
				{ id: "c", title: "Filed", updatedAt: "2026-12-03T00:00:00Z" },
			] as never,
			{
				folders: [{ id: "f1", name: "Work" }] as never,
				membership: { c: "f1" },
			},
		);
		expect(roots[0]).toMatchObject({ kind: "folder", id: "f1" });
		expect(roots[0].children.map((node) => node.id)).toEqual(["c"]);
		const first = roots.find((node) => node.id === "a");
		expect(first?.children.map((node) => node.id)).toEqual(["b"]);
	});

	it("survives a fork loop", () => {
		const roots = conversationForest([
			{ id: "a", title: "A", parentSessionId: "b" },
			{ id: "b", title: "B", parentSessionId: "a" },
		] as never);
		expect(roots.length).toBeGreaterThan(0);
	});

	it("names an export file safely", () => {
		expect(exportName("Plan: Q3/Q4 *draft*", new Date("2026-12-20"))).toBe(
			"Plan Q3 Q4 draft 2026-12-20.md",
		);
		expect(exportName("///", new Date("2026-12-20"))).toBe(
			"Chat 2026-12-20.md",
		);
	});
});

describe("skills and connectors", () => {
	it("says where a skill comes from", () => {
		const home = "/Users/you";
		expect(
			skillSource(
				{
					path: "/Users/you/p/app/.hitchquill/skills/x/SKILL.md",
					scope: "project",
				} as never,
				"/Users/you/p/app",
				home,
				() => false,
			).source,
		).toBe(".hitchquill/skills");
		expect(
			skillSource(
				{
					path: "/Users/you/.hitchquill/plugins/cache/kit/skills/x/SKILL.md",
					scope: "user",
				} as never,
				undefined,
				home,
				() => false,
			).source,
		).toBe("Plugin · kit");
		expect(
			skillSource(
				{
					path: "/Users/you/.hitchquill/skills/x/SKILL.md",
					scope: "user",
				} as never,
				undefined,
				home,
				(path) => path === "/Users/you/.claude/skills/x/SKILL.md",
			),
		).toMatchObject({ source: "~/.hitchquill/skills", alsoInClaude: true });
	});

	it("shows a server's tools only while it works", () => {
		const rows = serverRows(
			[
				{ id: "b", enabled: true, connected: true, tools: [{ name: "t" }] },
				{ id: "a", enabled: false, connected: false, tools: [{ name: "t" }] },
			] as never,
			new Map([["b", "https://mcp.example.com/b"]]),
		);
		expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
		expect(rows[0]).toMatchObject({ state: "disabled", tools: [] });
		expect(rows[1]).toMatchObject({
			state: "connected",
			url: "https://mcp.example.com/b",
		});
		expect(
			mcpState({ id: "x", enabled: true, connected: false } as never),
		).toBe("disconnected");
	});
});

describe("canvases, activity and agents", () => {
	it("draws canvas paths as folders", () => {
		const tree = canvasTree("/r", "repo", [
			"design/a.canvas.html",
			"top.canvas.tsx",
		]);
		expect(tree).toMatchObject({ kind: "repo", label: "repo" });
		expect((tree as { children: unknown[] }).children[0]).toMatchObject({
			kind: "folder",
			label: "design",
			relativePath: "design",
		});
		expect((tree as { children: unknown[] }).children[1]).toMatchObject({
			kind: "canvas",
			label: "top",
		});
		expect(canvasTree("/r", "repo", [])).toBeUndefined();
	});

	it("puts tasks under their chat and leaves cleared ones out", () => {
		const tree = taskTree(
			[{ sessionId: "s1", state: "running", title: "Chat one" }],
			[
				{ taskId: "t1", sessionId: "s1", status: "completed", result: "done" },
				{ taskId: "t2", sessionId: "s1", status: "failed", error: "broke" },
				{ taskId: "t3", sessionId: "s2", status: "running" },
			],
			new Set(["t2"]),
		);
		const chat = tree.find((item) => item.id === "s1");
		expect(
			chat?.children.map((item) => [item.id, item.state, item.detail]),
		).toEqual([["t1", "complete", "done"]]);
		expect(tree.find((item) => item.id === "s2")?.children[0].state).toBe(
			"running",
		);
	});

	it("lists agent runs newest first", () => {
		expect(
			newestFirst([
				{ id: "a", createdAt: "2026-01-01" },
				{ id: "b", createdAt: "2026-02-01" },
			]).map((run) => run.id),
		).toEqual(["b", "a"]);
	});
});

describe("notifications and feedback", () => {
	it("reads saved notification settings with safe defaults", () => {
		const read = (saved: unknown) =>
			notificationSettings({
				settings: { get: () => saved, set: async () => {} },
			} as never);
		expect(read(undefined)).toEqual({
			style: "quiet",
			events: { finished: true, needs: true, failed: true },
		});
		expect(read({ style: "loud", events: { failed: false } })).toEqual({
			style: "quiet",
			events: { finished: true, needs: true, failed: false },
		});
	});

	it("checks attached files", () => {
		expect(
			checkFeedbackFiles([
				{ name: "a.png", contentType: "image/png", base64: "aGk=" },
			]),
		).toHaveLength(1);
		expect(() =>
			checkFeedbackFiles([
				{ name: "a.png", contentType: "image/png", base64: "not base64!" },
			]),
		).toThrow(RequestError);
		expect(() =>
			checkFeedbackFiles(
				Array.from({ length: 6 }, () => ({
					name: "a",
					contentType: "text/plain",
					base64: "aGk=",
				})),
			),
		).toThrow();
	});
});

describe("usage", () => {
	const record = (startedAt: string, runId: string): AuditRecord =>
		({
			version: 1,
			sessionId: "s1",
			runId,
			title: "Pricing page",
			prompt: "Tighten it",
			startedAt,
			status: "completed",
			model: "claude-sonnet-4-5",
			usage: {
				inputTokens: 10_000,
				outputTokens: 1_000,
				modelCalls: 1,
				model: "claude-sonnet-4-5",
				calls: [
					{
						model: "claude-sonnet-4-5",
						inputTokens: 10_000,
						outputTokens: 1_000,
					},
				],
			},
			estimatedCostUsd: null,
			priceSnapshot: null,
			pricingNote: "",
		}) as AuditRecord;

	it("prices runs at list rates and adds up months", () => {
		const now = new Date("2026-12-20T12:00:00");
		const months = summarizeUsageMonths(
			[
				record("2026-12-10T10:00:00", "r1"),
				record("2026-11-10T10:00:00", "r2"),
			],
			monthKey(now.toISOString()),
		);
		expect(months.map((month) => [month.month, month.runs])).toEqual([
			["2026-12", 1],
			["2026-11", 1],
		]);
		// Sonnet list rates: $3 in, $15 out per million.
		expect(months[0].amountUsd).toBeCloseTo(0.045, 6);
	});

	it("builds the shell's tree, with an empty note when nothing ran", () => {
		const now = new Date("2026-12-20T12:00:00");
		const nodes = usageNodes(
			[{ record: record("2026-12-10T10:00:00", "r1"), path: "/x.json" }],
			[],
			"/audit",
			now,
		);
		expect(nodes[0].id).toBe("month:2026-12");
		const chat = nodes[0].children?.[0].children?.[0];
		expect(chat?.id).toBe("chat:2026-12:s1");
		expect(
			chat?.children?.[0].children?.some((node) => node.id === "audit:s1:r1"),
		).toBe(true);
		expect(nodes.some((node) => node.id === "pricing-details")).toBe(true);
		expect(
			usageNodes([], [], "/audit", now).some((node) => node.id === "empty"),
		).toBe(true);
	});

	it("keeps a test's records apart from the person's", () => {
		const env = { HITCHQUILL_STATE_HOME: "/tmp/state" };
		expect(auditRoot(env)).toBe("/tmp/state/usage-audit/v1");
		expect(auditDirs(env)).toEqual(["/tmp/state/usage-audit/v1"]);
	});
});

describe("admin", () => {
	it("links each admin page in the server's app view", () => {
		expect(adminLink("https://hq.example.com/", "overview")).toBe(
			"https://hq.example.com/admin?in=app",
		);
		expect(adminLink("https://hq.example.com", "budgets")).toBe(
			"https://hq.example.com/admin/budgets?in=app",
		);
		expect(ADMIN_PAGES.map(([id]) => id)).toContain("feedback");
	});
});
