import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptParams } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import {
	orchestrationOfferFromArgs,
	type ProviderEvent,
	type ProviderRunHooks,
	toolsForPrompt,
} from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

// A plan the model thinks is worth an orchestration carries that offer to
// the chat, so it can show "Run as orchestration". Stages may depend on
// earlier ones (build, then test, then review the result).

const PIPELINE = {
	reason: "Review only makes sense once the work is built and tested.",
	stages: [
		{ title: "Build", goal: "Add authorisation to the API." },
		{ title: "Test", goal: "Cover it with tests.", after: ["Build"] },
		{
			title: "Review",
			goal: "Look for bugs, issues and suggestions.",
			after: ["Build", "Test"],
		},
	],
};

type Message = {
	method?: string;
	params?: { event: Record<string, unknown> & { type: string } };
};

function proposing(orchestration: unknown) {
	return {
		async *complete(
			input: PromptParams,
			_signal: AbortSignal,
			_hooks?: ProviderRunHooks,
		): AsyncGenerator<ProviderEvent, void, string | undefined> {
			yield {
				type: "tool_request",
				request: {
					id: `plan-${input.runId}`,
					tool: "proposePlan",
					plan: "1. Build\n2. Test\n3. Review",
					...(orchestration === undefined ? {} : { orchestration }),
				} as never,
				reason: "propose",
			};
			yield { type: "done" };
		},
	};
}

async function proposal(orchestration: unknown) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-orch-offer-"));
	const messages: Message[] = [];
	const server = new AgentServer(
		proposing(orchestration) as never,
		(message) => messages.push(message as Message),
		new SessionStore(join(root, ".hitchquill", "chat", "sessions.json")),
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	await server.receive({
		jsonrpc: "2.0",
		id: 1,
		method: "session/prompt",
		params: { sessionId: "s", runId: "r", prompt: "add auth", mode: "Plan" },
	});
	const events = () =>
		messages
			.filter((message) => message.params?.event.type === "plan_proposal")
			.map((message) => message.params?.event);
	await waitFor(() => events().length > 0);
	const event = events()[0];
	await server.shutdown();
	return event;
}

describe("orchestration offer on a proposed plan", () => {
	it("carries a staged offer, including stages that wait on earlier ones", async () => {
		const event = await proposal(PIPELINE);
		expect(event?.orchestration).toEqual(PIPELINE);
	});

	it("has no offer when the model did not make one", async () => {
		const event = await proposal(undefined);
		expect(event).toBeDefined();
		expect(event).not.toHaveProperty("orchestration");
	});

	it("does not offer a single stage", () => {
		expect(orchestrationOfferFromArgs({ stages: [{ title: "Only" }] })).toEqual(
			{},
		);
	});

	it("ignores a malformed offer instead of failing the plan", () => {
		for (const bad of [
			"yes",
			42,
			null,
			{},
			{ stages: "build, test" },
			{ stages: [{ goal: "no title" }, { title: "B" }] },
		])
			expect(orchestrationOfferFromArgs(bad)).toEqual({});
		expect(orchestrationOfferFromArgs(PIPELINE)).toEqual({
			orchestration: PIPELINE,
		});
	});

	it("tells the model that dependent stages count", () => {
		const tool = toolsForPrompt({
			sessionId: "s",
			prompt: "x",
			context: [],
			images: [],
			criteria: [],
			maxFixIterations: 0,
			permissionMode: "review",
			mode: "Plan",
		} as PromptParams).find((item) => item.function.name === "propose_plan");
		const description = JSON.stringify(tool?.function.parameters);
		expect(description).toContain("depend on earlier ones");
		expect(description).toContain("review the result");
	});

	it("tells the model to offer when asked, or when parts run side by side", () => {
		const tool = toolsForPrompt({
			sessionId: "s",
			prompt: "x",
			context: [],
			images: [],
			criteria: [],
			maxFixIterations: 0,
			permissionMode: "review",
			mode: "Plan",
		} as PromptParams).find((item) => item.function.name === "propose_plan");
		const description = JSON.stringify(tool?.function.parameters);
		expect(description).toContain("the user asks for an orchestration");
		expect(description).toContain(
			"independent parts that can run side by side",
		);
		// A plan without the field offers nothing, so it must not be described as offered.
		expect(description).toContain("never tell the user you offered");
	});
});
