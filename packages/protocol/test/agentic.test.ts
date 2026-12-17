import { describe, expect, it } from "vitest";
import {
	ACTIVE_RUN_STATUSES,
	AgentEvent,
	ApprovalDecision,
	CheckpointRestoreParams,
	ClarificationAnswer,
	capabilities,
	GitCommitSuggestParams,
	Message,
	PlanDecisionParams,
	PromptParams,
	ReviewRunParams,
	RunStatus,
	Session,
	SessionRewindParams,
	SteeringMessage,
	SteeringUpdateParams,
	ToolRequest,
} from "../src/index.js";

describe("agentic loop contract", () => {
	it("accepts the plan tools, events and run plan", () => {
		expect(
			ToolRequest.parse({
				id: "1",
				tool: "updatePlan",
				items: [{ id: "a", text: "Read", status: "in_progress" }],
			}),
		).toMatchObject({ tool: "updatePlan" });
		expect(() =>
			ToolRequest.parse({
				id: "1",
				tool: "updatePlan",
				items: [{ id: "a", text: "Read", status: "doing" }],
			}),
		).toThrow();
		expect(
			ToolRequest.parse({ id: "2", tool: "proposePlan", plan: "# Plan" }),
		).toMatchObject({ plan: "# Plan" });
		for (const event of [
			{
				type: "plan",
				sessionId: "s",
				runId: "r",
				items: [{ id: "a", text: "Read", status: "completed" }],
				updatedAt: "2026-10-20T00:00:00.000Z",
			},
			{
				type: "plan_proposal",
				sessionId: "s",
				runId: "r",
				requestId: "p",
				plan: "x",
			},
			{
				type: "plan_decision",
				sessionId: "s",
				runId: "r",
				requestId: "p",
				decision: "approve",
			},
			{
				type: "steering_delivered",
				sessionId: "s",
				runId: "r",
				steeringId: "m",
			},
			{
				type: "notice",
				message: "compacted",
				kind: "compacted",
				sessionId: "s",
				beforeTokens: 10,
				afterTokens: 5,
			},
			{
				type: "notice",
				message: "retry",
				kind: "provider_retry",
				reason: "rate_limited",
				retryAfterMs: 12_000,
				attempt: 2,
				maxAttempts: 5,
			},
		])
			expect(AgentEvent.parse(event)).toMatchObject(event);
		expect(
			Message.parse({
				id: "m",
				role: "assistant",
				content: "",
				createdAt: "now",
				toolRequest: { id: "t", tool: "updatePlan", arguments: {} },
			}).toolRequest?.tool,
		).toBe("updatePlan");
		expect(RunStatus.parse("waiting_input")).toBe("waiting_input");
		expect(ACTIVE_RUN_STATUSES).toContain("waiting_input");
	});

	it("keeps legacy payloads valid while accepting the new optional fields", () => {
		const legacyPrompt = PromptParams.parse({ sessionId: "s", prompt: "hi" });
		expect(legacyPrompt.delivery).toBeUndefined();
		expect(
			PromptParams.parse({
				sessionId: "s",
				prompt: "hi",
				delivery: "next_step",
			}).delivery,
		).toBe("next_step");
		expect(
			SteeringUpdateParams.parse({
				sessionId: "s",
				messageId: "m",
				prompt: "x",
				delivery: "after_run",
			}).delivery,
		).toBe("after_run");
		// An edit may leave the words empty when it keeps or adds pictures.
		expect(
			SteeringUpdateParams.parse({
				sessionId: "s",
				messageId: "m",
				prompt: "",
				images: [{ id: "i", mimeType: "image/png", dataBase64: "AA" }],
			}).images,
		).toHaveLength(1);
		expect(() =>
			SteeringUpdateParams.parse({
				sessionId: "s",
				messageId: "m",
				prompt: "",
			}),
		).toThrow();
		expect(
			SteeringUpdateParams.parse({
				sessionId: "s",
				messageId: "m",
				prompt: "x",
			}).images,
		).toBeUndefined();
		expect(
			SteeringMessage.parse({
				id: "m",
				sessionId: "s",
				runId: "r",
				prompt: "x",
				createdAt: "now",
				updatedAt: "now",
				position: 0,
			}).delivery,
		).toBeUndefined();
		// A grant chosen from grantOptions may omit effects.
		expect(
			ApprovalDecision.parse({
				sessionId: "s",
				runId: "r",
				requestId: "q",
				decision: "deny",
				reason: "use pnpm",
				grant: { commandPattern: "git push *" },
			}).grant?.effects,
		).toBeUndefined();
		expect(
			AgentEvent.parse({
				type: "approval_request",
				requestId: "q",
				reason: "x",
				effect: "execute",
				grantOptions: [{ label: "Always", commandPattern: "git push *" }],
			}),
		).toMatchObject({ grantOptions: [{ commandPattern: "git push *" }] });
		expect(
			ClarificationAnswer.parse({
				sessionId: "s",
				runId: "r",
				requestId: "q",
				answer: "Yes",
			}).answer,
		).toBe("Yes");
		expect(
			ClarificationAnswer.parse({
				sessionId: "s",
				runId: "r",
				requestId: "q",
				answers: { db: "Postgres", extras: ["Docs"] },
			}).answers,
		).toEqual({ db: "Postgres", extras: ["Docs"] });
		expect(() =>
			ClarificationAnswer.parse({ sessionId: "s", runId: "r", requestId: "q" }),
		).toThrow();
		expect(
			CheckpointRestoreParams.parse({ checkpointId: "c" }).paths,
		).toBeUndefined();
		expect(
			Session.parse({
				id: "s",
				createdAt: "now",
				updatedAt: "now",
				title: "t",
				rootSessionId: "s",
				messages: [],
				runs: [],
			}).rewinds,
		).toBeUndefined();
	});

	it("parses the new RPC params with defaults", () => {
		expect(
			SessionRewindParams.parse({ sessionId: "s", toMessageId: "m" }),
		).toEqual({ sessionId: "s", toMessageId: "m", restoreCode: false });
		expect(ReviewRunParams.parse({})).toEqual({ scope: "working-tree" });
		expect(GitCommitSuggestParams.parse({ sessionId: "s" })).toEqual({
			sessionId: "s",
		});
		expect(() =>
			PlanDecisionParams.parse({
				sessionId: "s",
				requestId: "p",
				decision: "later",
			}),
		).toThrow();
		expect(capabilities.gitDelivery.agentReviewRpc).toBe(true);
		expect(capabilities.agenticLoop.midTurnSteering).toBe("native");
	});
});
