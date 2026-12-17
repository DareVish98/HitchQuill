import { describe, expect, it } from "vitest";
import {
	AgentEvent,
	PromptParams,
	Session,
	SessionWorkLocationListResult,
	SessionWorkLocationRenameParams,
	SessionWorkLocationSetParams,
	WorktreeListResult,
} from "../src/index.js";

const workLocation = {
	mode: "new" as const,
	path: "/repo/.hitchquill/worktrees/chat",
	branch: "hitchquill/chat",
	baseRef: "main",
	baseCommit: "abcdef123456",
	nameSource: "auto" as const,
};

describe("per-chat work location contracts", () => {
	it("accepts prompt choices and persists a session location", () => {
		expect(
			PromptParams.parse({
				sessionId: "chat",
				prompt: "hello",
				workLocationMode: "new",
				baseRef: "main",
				worktreeName: "my chat",
			}),
		).toMatchObject({
			workLocationMode: "new",
			baseRef: "main",
			worktreeName: "my chat",
		});
		expect(() =>
			PromptParams.parse({
				sessionId: "chat",
				prompt: "hello",
				workLocationMode: "bad",
			}),
		).toThrow();
		expect(
			Session.parse({
				id: "chat",
				createdAt: "now",
				updatedAt: "now",
				title: "Chat",
				rootSessionId: "chat",
				messages: [],
				runs: [],
				workLocation,
			}),
		).toMatchObject({ workLocation });
	});

	it("validates work-location RPC inputs, list status and change events", () => {
		expect(
			SessionWorkLocationSetParams.parse({ sessionId: "chat", workLocation })
				.workLocation,
		).toEqual(workLocation);
		expect(
			SessionWorkLocationRenameParams.parse({
				sessionId: "chat",
				worktreeName: "renamed",
			}).worktreeName,
		).toBe("renamed");
		expect(
			SessionWorkLocationListResult.parse({
				locations: [{ sessionId: "chat", workLocation }],
			}).locations,
		).toHaveLength(1);
		expect(
			WorktreeListResult.parse({
				worktrees: [
					{
						path: workLocation.path,
						branch: workLocation.branch,
						bare: false,
						inUse: true,
						dirty: false,
						ahead: 1,
						behind: 0,
					},
				],
			}).worktrees[0]?.ahead,
		).toBe(1);
		expect(
			AgentEvent.parse({
				type: "work_location_changed",
				sessionId: "chat",
				workLocation,
			}),
		).toMatchObject({ workLocation });
		expect(() =>
			SessionWorkLocationSetParams.parse({
				sessionId: "chat",
				workLocation: { ...workLocation, mode: "invalid" },
			}),
		).toThrow();
	});
});
