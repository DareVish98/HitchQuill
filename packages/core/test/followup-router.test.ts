import { describe, expect, it } from "vitest";
import {
	buildFollowUpRouterPrompt,
	FOLLOW_UP_ROUTER_INSTRUCTION,
	followUpFilesOverlap,
	parseFollowUpRoute,
	pathHintsFromMessage,
} from "../src/followup-router.js";
import {
	classifyAutoModelTask,
	normalizeInteractionMode,
	offersProposePlan,
} from "../src/index.js";

describe("follow-up router", () => {
	it("builds a prompt with the objective, plan, steps, edits and message", () => {
		const prompt = buildFollowUpRouterPrompt({
			message: "also bump the version",
			objective: "fix the parser",
			plan: [{ text: "Read parser.ts", status: "completed" }],
			recentSteps: ["readFile src/parser.ts"],
			editedFiles: ["src/parser.ts"],
			waitingFor: "permission to run a tool",
		});
		expect(prompt).toContain("Current request:\nfix the parser");
		expect(prompt).toContain("- [completed] Read parser.ts");
		expect(prompt).toContain("- readFile src/parser.ts");
		expect(prompt).toContain("Files edited so far:\nsrc/parser.ts");
		expect(prompt).toContain("waiting for: permission to run a tool");
		expect(prompt.endsWith("New message:\nalso bump the version")).toBe(true);
		expect(FOLLOW_UP_ROUTER_INSTRUCTION).toContain("Return ONLY compact JSON");
		expect(FOLLOW_UP_ROUTER_INSTRUCTION).toContain(
			"When in doubt choose steer",
		);
	});

	it("parses strict JSON (also inside code fences)", () => {
		expect(
			parseFollowUpRoute(
				'```json\n{"route":"subagent","reason":"Independent task","taskTitle":"Bump the version","files":["package.json", 3]}\n```',
			),
		).toEqual({
			route: "subagent",
			reason: "Independent task",
			taskTitle: "Bump the version",
			files: ["package.json"],
			fallback: false,
		});
		expect(
			parseFollowUpRoute('{"route":"side_question","reason":"A question"}'),
		).toMatchObject({ route: "side_question", files: [], fallback: false });
		expect(parseFollowUpRoute('{"route":"subagent"}')).toMatchObject({
			taskTitle: "Follow-up task",
			reason: "Independent task",
		});
	});

	it("teaches the router that checking on sub-agents is steering", () => {
		expect(FOLLOW_UP_ROUTER_INSTRUCTION).toMatch(
			/check, verify, inspect or look into a sub-agent/,
		);
		expect(FOLLOW_UP_ROUTER_INSTRUCTION).toMatch(
			/request to check on them is steer/,
		);
	});

	it("flags quick side questions only for side_question routes", () => {
		expect(
			parseFollowUpRoute('{"route":"side_question","quick":true}').quick,
		).toBe(true);
		expect(
			parseFollowUpRoute('{"route":"side_question","quick":"yes"}').quick,
		).toBeUndefined();
		expect(
			parseFollowUpRoute('{"route":"steer","quick":true}').quick,
		).toBeUndefined();
	});

	it("steers on malformed, unknown or user-only routes", () => {
		for (const text of [
			"",
			"not json",
			'{"route": "steer"',
			'{"route":"queue","reason":"x"}',
			'{"route":"parallel"}',
			'["subagent"]',
			'{"reason":"no route"}',
		]) {
			const decision = parseFollowUpRoute(text);
			expect(decision.route).toBe("steer");
			expect(decision.fallback).toBe(true);
		}
	});

	it("finds path hints and overlap with edited files", () => {
		expect(
			pathHintsFromMessage("update `src/parser.ts` and README.md, v1.2.3"),
		).toEqual(["src/parser.ts", "README.md"]);
		expect(followUpFilesOverlap(["parser.ts"], ["src/parser.ts"])).toBe(true);
		expect(followUpFilesOverlap(["src"], ["src/parser.ts"])).toBe(true);
		expect(followUpFilesOverlap(["./src/parser.ts"], ["src/parser.ts"])).toBe(
			true,
		);
		expect(followUpFilesOverlap(["package.json"], ["src/parser.ts"])).toBe(
			false,
		);
		expect(followUpFilesOverlap([], ["src/parser.ts"])).toBe(false);
	});
});

describe("inferred interaction mode", () => {
	it("maps every stored mode except plan to auto", () => {
		for (const mode of ["Ask", "Agent", "Debug", "agent", undefined, ""])
			expect(normalizeInteractionMode(mode)).toBe("auto");
		expect(normalizeInteractionMode("Plan")).toBe("plan");
		expect(offersProposePlan("auto")).toBe(true);
		expect(offersProposePlan(undefined)).toBe(true);
		expect(offersProposePlan("plan")).toBe(true);
		expect(offersProposePlan("agent")).toBe(false);
		expect(offersProposePlan("ask")).toBe(false);
	});

	it("infers the auto-model category from the prompt without a mode", () => {
		expect(
			classifyAutoModelTask({ mode: "auto", prompt: "why does this fail?" }),
		).toBe("exploration");
		expect(
			classifyAutoModelTask({ prompt: "fix the failing parser test" }),
		).toBe("implementation");
		expect(
			classifyAutoModelTask({ mode: "auto", prompt: "add retries to fetch" }),
		).toBe("implementation");
	});
});
