import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

type Message = {
	id?: number;
	method?: string;
	params?: { event?: Record<string, unknown> };
	result?: unknown;
	error?: { message?: string };
};

async function serverWithSkill(events: unknown[]) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-use-skill-"));
	const messages: Message[] = [];
	const sessions = new SessionStore(join(root, "sessions.json"));
	const server = new AgentServer(
		new DeterministicFakeProvider({ events: events as never }),
		(message) => messages.push(message as Message),
		sessions,
		{ workspaceRoot: root },
	);
	await server.receive({
		jsonrpc: "2.0",
		id: 1,
		method: "skill/create",
		params: {
			id: "review",
			name: "Review",
			description: "Careful review",
			version: "1.2.0",
			dependencies: [],
			content: "Review carefully, then summarise.",
		},
	});
	await server.receive({
		jsonrpc: "2.0",
		id: 2,
		method: "skill/state",
		params: { id: "review", trusted: true },
	});
	return { root, messages, sessions, server };
}

const updates = (messages: Message[]) =>
	messages
		.filter((message) => message.method === "session/update")
		.map((message) => message.params?.event ?? {});

describe("use_skill", () => {
	it("loads a trusted skill for the model, shows it as a step, and audits it", async () => {
		const { root, messages, server } = await serverWithSkill([
			{
				type: "tool_request",
				request: { id: "skill", tool: "useSkill", skill: "review" },
				reason: "the task is a review",
			},
			{
				type: "tool_request",
				request: { id: "nope", tool: "useSkill", skill: "missing" },
				reason: "a skill that does not exist",
			},
			{ type: "done" },
		]);
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "review this" },
		});
		await waitFor(() =>
			updates(messages).some((event) =>
				["done", "error"].includes(String(event.type)),
			),
		);
		const events = updates(messages);
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "tool_request",
				request: expect.objectContaining({
					tool: "useSkill",
					skill: "review",
					source: "agent",
				}),
			}),
		);
		const results = events
			.filter((event) => event.type === "tool_result")
			.map((event) => String(event.result));
		expect(results[0]).toContain("Skill: Review (review v1.2.0)");
		expect(results[0]).toContain("Review carefully, then summarise.");
		expect(results[1]).toContain('Unknown skill "missing"');
		expect(results[1]).toContain("review");
		const audit = await readFile(join(root, ".hitchquill/audit.jsonl"), "utf8");
		expect(audit).toContain('"action":"skill.use"');
		expect(audit).toContain('"version":"1.2.0"');
		expect(audit).toContain('"source":"agent"');
	});

	it("records a skill attached in the composer as the same step, marked as the user's", async () => {
		const { root, messages, sessions, server } = await serverWithSkill([
			{ type: "done" },
		]);
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r1",
				prompt: "review this",
				context: [
					{
						id: "skill:review:abc123",
						path: "/skills/review/SKILL.md",
						content: "Review carefully, then summarise.",
						reason: "explicit-skill",
						contentHash: "abc123",
					},
					{
						id: "file:a",
						path: "a.ts",
						content: "x",
						reason: "user-selected",
					},
				],
			},
		});
		await waitFor(() =>
			updates(messages).some((event) =>
				["done", "error"].includes(String(event.type)),
			),
		);
		const requests = updates(messages).filter(
			(event) =>
				event.type === "tool_request" &&
				(event.request as { tool?: string }).tool === "useSkill",
		);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.request).toMatchObject({
			skill: "review",
			source: "user",
		});
		// Kept in the chat's history, so it is still there after a relaunch.
		const session = await sessions.get("s1");
		expect(
			session?.messages.some(
				(message) =>
					message.role === "assistant" &&
					message.toolRequest?.tool === "useSkill",
			),
		).toBe(true);
		const audit = await readFile(join(root, ".hitchquill/audit.jsonl"), "utf8");
		expect(audit).toContain('"source":"user"');
	});
});
