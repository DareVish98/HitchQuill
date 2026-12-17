import { describe, expect, it } from "vitest";
import {
	AgentEvent,
	capabilities,
	FollowUpRerouteParams,
	FollowUpRerouteResult,
	PromptParams,
	SteeringMessage,
} from "../src/index.js";

const base = { sessionId: "s", prompt: "also do x", context: [] };

describe("follow-up routing contract", () => {
	it("accepts delivery auto on prompts but not on stored steering", () => {
		expect(PromptParams.parse({ ...base, delivery: "auto" }).delivery).toBe(
			"auto",
		);
		expect(
			PromptParams.parse({ ...base, followUpRouterModel: "fast-model" })
				.followUpRouterModel,
		).toBe("fast-model");
		expect(() => PromptParams.parse({ ...base, delivery: "later" })).toThrow();
		expect(() =>
			SteeringMessage.parse({
				id: "m",
				sessionId: "s",
				runId: "r",
				prompt: "x",
				createdAt: "t",
				updatedAt: "t",
				position: 0,
				delivery: "auto",
			}),
		).toThrow();
	});

	it("parses followup_routed and side_answer events", () => {
		expect(
			AgentEvent.parse({
				type: "followup_routed",
				sessionId: "s",
				runId: "r",
				messageId: "m",
				route: "subagent",
				reason: "Independent task",
				subagentId: "task-1",
				taskTitle: "Bump the version",
			}),
		).toMatchObject({ route: "subagent", subagentId: "task-1" });
		expect(() =>
			AgentEvent.parse({
				type: "followup_routed",
				sessionId: "s",
				runId: "r",
				messageId: "m",
				route: "parallel",
				reason: "x",
			}),
		).toThrow();
		for (const status of ["running", "done", "failed"])
			expect(
				AgentEvent.parse({
					type: "side_answer",
					sessionId: "s",
					runId: "r",
					messageId: "m",
					status,
					text: "42",
				}),
			).toMatchObject({ status });
	});

	it("validates reroute params and advertises the capability", () => {
		expect(
			FollowUpRerouteParams.parse({
				sessionId: "s",
				messageId: "m",
				route: "queue",
			}),
		).toEqual({ sessionId: "s", messageId: "m", route: "queue" });
		expect(() =>
			FollowUpRerouteParams.parse({ sessionId: "s", messageId: "m" }),
		).toThrow();
		expect(
			FollowUpRerouteResult.parse({
				accepted: true,
				route: "steer",
				undone: false,
			}),
		).toMatchObject({ route: "steer" });
		expect(capabilities.agenticLoop.inferredIntent).toBe(true);
		expect(capabilities.agenticLoop.followUpRouting.routes).toEqual([
			"steer",
			"subagent",
			"side_question",
			"queue",
		]);
	});
});
