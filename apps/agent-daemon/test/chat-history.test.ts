import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/session-store.js";

type Chat = {
	id: string;
	title: string;
	summary?: string;
	chats?: Chat[];
	messages?: number;
	excerpts?: string[];
	transcript?: Array<{ role: string; text: string }>;
	recent?: unknown[];
};

// Built at runtime so the repository scanner has no key-shaped text to flag.
const FAKE_KEY = ["sk", "abcdefghijklmnopqrstuvwxyz123456"].join("-");

async function storeWithChats() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-chat-history-"));
	const store = new SessionStore(join(root, "sessions.json"), {
		encryptionKey: "chat-history-test-key",
	});
	await store.beginRun("alpha", "run-a", "Fix the usage reconcile bug");
	await store.addMessage("alpha", {
		role: "assistant",
		content: `Found it: the reconcile compared per-user totals. Token ${FAKE_KEY} was in the log.`,
		runId: "run-a",
	});
	await store.rename("alpha", "Usage reconcile");
	await store.beginRun("beta", "run-b", "Review the migration plan");
	await store.rename("beta", "Migration review");
	return store;
}

describe("chat history for the agent", () => {
	it("lists chats with a summary once one is saved, and a first request before", async () => {
		const store = await storeWithChats();
		await store.setChatSummary(
			"alpha",
			"Fixed the reconcile gap.",
			"2026-11-06T10:00:00Z",
		);
		const { chats, total } = (await store.chatHistory({ action: "list" })) as {
			chats: Chat[];
			total: number;
		};
		expect(total).toBe(2);
		expect(chats.find((c) => c.id === "alpha")?.summary).toBe(
			"Fixed the reconcile gap.",
		);
		expect(chats.find((c) => c.id === "beta")?.summary).toContain(
			"first request: Review the migration plan",
		);
	});

	it("keeps the newest summary and does not touch the chat's date", async () => {
		const store = await storeWithChats();
		const before = (await store.get("alpha"))?.updatedAt;
		await store.setChatSummary("alpha", "newer", "2026-11-06T10:00:00Z");
		expect(
			await store.setChatSummary("alpha", "older", "2026-11-05T10:00:00Z"),
		).toBe(false);
		const after = await store.get("alpha");
		expect(after?.chatSummary?.text).toBe("newer");
		expect(after?.updatedAt).toBe(before);
	});

	it("never recreates a chat that no longer exists", async () => {
		const store = await storeWithChats();
		expect(
			await store.setChatSummary("gone", "x", "2026-11-06T10:00:00Z"),
		).toBe(false);
		expect(await store.get("gone").catch(() => undefined)).toBeFalsy();
	});

	it("searches summaries and messages across chats", async () => {
		const store = await storeWithChats();
		const hit = (await store.chatHistory({
			action: "search",
			query: "reconcile",
		})) as { chats: Chat[] };
		expect(hit.chats.map((c) => c.id)).toEqual(["alpha"]);
		expect(hit.chats[0]?.excerpts?.join(" ")).toContain("reconcile");
		const miss = (await store.chatHistory({
			action: "search",
			query: "zzz-nothing",
		})) as { chats: Chat[] };
		expect(miss.chats).toEqual([]);
	});

	it("limits a list by date", async () => {
		const store = await storeWithChats();
		const none = (await store.chatHistory({
			action: "list",
			since: "2999-01-01T00:00:00Z",
		})) as { chats: Chat[] };
		expect(none.chats).toEqual([]);
	});

	it("reads one chat's summary or transcript, with secrets redacted", async () => {
		const store = await storeWithChats();
		const summary = (await store.chatHistory({
			action: "read",
			sessionId: "alpha",
		})) as Chat;
		expect(summary.recent).toBeDefined();
		const full = (await store.chatHistory({
			action: "read",
			sessionId: "alpha",
			detail: "transcript",
		})) as Chat;
		const text = JSON.stringify(full.transcript);
		expect(text).toContain("Fix the usage reconcile bug");
		expect(text).not.toContain(FAKE_KEY);
		await expect(
			store.chatHistory({ action: "read", sessionId: "nope" }),
		).rejects.toThrow(/unknown chat/);
		await expect(store.chatHistory({ action: "read" })).rejects.toThrow(
			/sessionId/,
		);
	});

	it("gives each chat's cost, so the agent can answer what a task or orchestration cost", async () => {
		const store = await storeWithChats();
		await store.recordRunUsage("alpha", "run-a", {
			inputTokens: 120_000,
			outputTokens: 3_000,
			modelCalls: 4,
			model: "claude-sonnet-4-5",
		});
		const { chats } = (await store.chatHistory({ action: "list" })) as {
			chats: Array<Chat & { cost: { spentUsd: number; modelCalls: number } }>;
		};
		const alpha = chats.find((c) => c.id === "alpha");
		const beta = chats.find((c) => c.id === "beta");
		expect(alpha?.cost.spentUsd).toBeGreaterThan(0);
		expect(alpha?.cost.modelCalls).toBe(4);
		// A chat that has not run a model yet has cost nothing.
		expect(beta?.cost.spentUsd).toBe(0);
		const read = (await store.chatHistory({
			action: "read",
			sessionId: "alpha",
		})) as { cost: { spentUsd: number } };
		expect(read.cost.spentUsd).toBe(alpha?.cost.spentUsd);
	});
});
