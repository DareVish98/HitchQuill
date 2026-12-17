import type { Session } from "@hitchquill/protocol";
import { expect, test } from "vitest";
import {
	LIST_MESSAGE_CHARS,
	slimSessionForList,
} from "../src/session-list-view.js";

const session = (content: string): Session =>
	({
		id: "s",
		title: "Chat",
		messages: [
			{
				id: "m",
				role: "assistant",
				content,
				images: [{ name: "big.png", mimeType: "image/png", data: "AAAA" }],
				toolRequest: { id: "t", tool: "run", arguments: { command: "ls" } },
			},
		],
		runs: [{ id: "r", status: "completed" }],
		compaction: { content: "summary" },
		compactions: [{ id: "c" }],
	}) as unknown as Session;

test("a listed chat keeps its shape but not the transcript's bulk", () => {
	const slim = slimSessionForList(session("x".repeat(LIST_MESSAGE_CHARS * 3)));
	expect(slim.messages).toHaveLength(1);
	expect(slim.messages[0]?.content.length).toBe(LIST_MESSAGE_CHARS + 1);
	expect(slim.messages[0]).not.toHaveProperty("images");
	expect(slim.messages[0]).not.toHaveProperty("toolRequest");
	expect(slim.compactions).toEqual([]);
	expect(slim.compaction).toBeUndefined();
	expect(slim.runs).toEqual([{ id: "r", status: "completed" }]);
});

test("a tail keeps the chat's real message count", () => {
	const long = {
		...session("hi"),
		messages: Array.from({ length: 5 }, (_, index) => ({
			id: `m${index}`,
			role: "user",
			content: `message ${index}`,
		})),
	} as unknown as Session;
	const slim = slimSessionForList(long, 1);
	expect(slim.messages).toHaveLength(1);
	expect(slim.messageCount).toBe(5);
	expect(slimSessionForList(long)).not.toHaveProperty("messageCount");
});

test("a short message is left as it is", () => {
	expect(slimSessionForList(session("hello")).messages[0]?.content).toBe(
		"hello",
	);
});

test("slimming does not change the stored session", () => {
	const original = session("x".repeat(LIST_MESSAGE_CHARS * 2));
	slimSessionForList(original);
	expect(original.messages[0]?.content.length).toBe(LIST_MESSAGE_CHARS * 2);
});

const chat = (roles: string[]): Session =>
	({
		id: "s",
		title: "Chat",
		messages: roles.map((role, index) => ({
			id: `m${index}`,
			role,
			content: `${role} ${index}`,
		})),
		runs: [],
		compactions: [],
	}) as unknown as Session;

test("a status view can ask for only the newest messages", () => {
	const roles = Array.from({ length: 100 }, (_, index) =>
		index % 2 ? "assistant" : "user",
	);
	const slim = slimSessionForList(chat(roles), 10);
	expect(slim.messages).toHaveLength(10);
	expect(slim.messages.at(-1)?.id).toBe("m99");
	// Without the option every message is still there, as before.
	expect(slimSessionForList(chat(roles)).messages).toHaveLength(100);
});

test("the person's latest message is kept even when a long run buried it", () => {
	// One question, then two hundred steps by the agent.
	const roles = ["user", ...Array.from({ length: 200 }, () => "assistant")];
	const slim = slimSessionForList(chat(roles), 20);
	expect(slim.messages).toHaveLength(21);
	expect(slim.messages[0]).toMatchObject({ id: "m0", role: "user" });
	expect(slim.messages.at(-1)?.id).toBe("m200");
});

test("a short chat is returned whole", () => {
	expect(
		slimSessionForList(chat(["user", "assistant"]), 60).messages,
	).toHaveLength(2);
});

test("a status view does not carry each run's per-call token records", () => {
	const withUsage = {
		id: "s",
		title: "Chat",
		messages: [],
		runs: [
			{
				id: "r",
				status: "completed",
				completedAt: "2026-11-18T10:00:00Z",
				usage: {
					inputTokens: 10,
					outputTokens: 2,
					calls: [{ inputTokens: 10 }],
				},
				primaryUsage: { inputTokens: 10 },
				subagentUsages: [{ inputTokens: 1 }],
				auxiliaryUsages: [{ inputTokens: 1 }],
				contextUsage: { percent: 12 },
			},
		],
		compactions: [],
	} as unknown as Session;
	const run = slimSessionForList(withUsage, 60).runs[0] as Record<string, any>;
	expect(run).toMatchObject({ id: "r", status: "completed" });
	expect(run.usage).toMatchObject({ inputTokens: 10, outputTokens: 2 });
	expect(run.usage.calls).toBeUndefined();
	for (const key of [
		"primaryUsage",
		"subagentUsages",
		"auxiliaryUsages",
		"contextUsage",
	])
		expect(run).not.toHaveProperty(key);
	// The whole list (the Usage dashboard) keeps all of it.
	expect(slimSessionForList(withUsage).runs[0]).toHaveProperty("primaryUsage");
});

test("a trimmed list is a copy: the chat the agent replays keeps every message", () => {
	const roles = Array.from({ length: 200 }, (_, index) =>
		index % 2 ? "assistant" : "user",
	);
	const stored = chat(roles);
	const before = JSON.stringify(stored);
	const slim = slimSessionForList(stored, 5);
	expect(slim.messages).toHaveLength(5);
	// Nothing about the stored session changed, so what the model is given
	// (built from the store, never from this list) is exactly what it was.
	expect(JSON.stringify(stored)).toBe(before);
	expect(stored.messages).toHaveLength(200);
});
