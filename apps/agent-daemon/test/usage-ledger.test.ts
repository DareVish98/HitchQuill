import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { UsageLedger } from "../src/usage-ledger.js";
import { waitFor } from "./support/wait-for.js";

const usage = (calls: number) => ({
	model: "claude-sonnet-5-5",
	inputTokens: 1_000 * calls,
	outputTokens: 100 * calls,
	cachedInputTokens: 0,
	calls: Array.from({ length: calls }, () => ({
		model: "claude-sonnet-5-5",
		inputTokens: 1_000,
		outputTokens: 100,
		cachedInputTokens: 0,
	})),
});

/** A chat with `spent` runs that cost something and one that did not. */
async function chatWithSpend(store: SessionStore, id: string) {
	await store.create({ id, title: "Fix the build" });
	await store.beginRun(id, "run-1", "secret prompt text");
	await store.recordRunUsage(id, "run-1", usage(3));
	await store.beginRun(id, "run-2", "a second prompt");
}

describe("what a deleted chat spent", () => {
	it("is kept when the chat is deleted, with no history or prompt in it", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-ledger-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await chatWithSpend(store, "chat-a");
		expect(await store.delete("chat-a")).toBe(1);
		expect(await store.get("chat-a")).toBeUndefined();

		const entries = await store.listUsageLedger();
		expect(entries).toHaveLength(1);
		expect(entries[0]?.session).toMatchObject({
			id: "chat-a",
			title: "Fix the build",
		});
		// only the run that spent something
		expect(entries[0]?.runs).toHaveLength(1);
		const spent = entries[0]?.runs[0] as {
			id: string;
			usage: { calls: unknown[] };
		};
		expect(spent.id).toBe("run-1");
		expect(spent.usage.calls).toHaveLength(3);
		// nothing of what was said
		const text = await readFile(join(root, "usage-ledger.jsonl"), "utf8");
		expect(text).not.toContain("secret prompt text");
		expect(text.trim().split("\n")).toHaveLength(1);
	});

	it("is not written for a chat that spent nothing", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-ledger-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await store.create({ id: "empty", title: "Nothing yet" });
		await store.delete("empty");
		expect(await store.listUsageLedger()).toEqual([]);
	});

	it("counts a chat and the chats under it, each once", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-ledger-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await chatWithSpend(store, "parent");
		await store.create({
			id: "child",
			title: "Child",
			parentSessionId: "parent",
		});
		await store.beginRun("child", "child-run", "child prompt");
		await store.recordRunUsage("child", "child-run", usage(2));
		expect(await store.delete("parent", true)).toBe(2);
		const ids = (await store.listUsageLedger()).map((e) => e.session.id).sort();
		expect(ids).toEqual(["child", "parent"]);
	});

	it("stops the delete when the record cannot be written, so spend is never lost", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-ledger-"));
		// a folder where the ledger file should be: appending to it fails
		await mkdir(join(root, "usage-ledger.jsonl"));
		const store = new SessionStore(join(root, "sessions.json"));
		await chatWithSpend(store, "chat-b");
		await expect(store.delete("chat-b")).rejects.toThrow();
		expect(await store.get("chat-b")).toBeDefined();
	});

	it("skips a damaged line and keeps the last entry for a chat", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-ledger-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await chatWithSpend(store, "chat-c");
		await store.delete("chat-c");
		const ledger = new UsageLedger(join(root, "usage-ledger.jsonl"));
		const { appendFile } = await import("node:fs/promises");
		await appendFile(join(root, "usage-ledger.jsonl"), '{"v":1,"half a li\n');
		expect((await ledger.list()).map((e) => e.session.id)).toEqual(["chat-c"]);
	});

	it("is what the daemon answers for the Usage page, and the server total is absent when it cannot be asked", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-ledger-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await chatWithSpend(store, "chat-d");
		await store.delete("chat-d");
		const replies: Array<{ id?: number; result?: unknown }> = [];
		const server = new AgentServer(
			{ async *complete() {} } as never,
			(message) => replies.push(message as (typeof replies)[number]),
			store,
			// Nothing listens there, even where a team server runs locally.
			{ workspaceRoot: root, artifacts: { serverUrl: "http://127.0.0.1:1" } },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "usage/ledger",
			params: {},
		});
		await waitFor(() => replies.some((r) => r.id === 1));
		const ledger = replies.find((r) => r.id === 1)?.result as {
			entries: Array<{ session: { id: string } }>;
		};
		expect(ledger.entries.map((e) => e.session.id)).toEqual(["chat-d"]);
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "usage/server",
			params: { days: 30 },
		});
		await waitFor(() => replies.some((r) => r.id === 2), 15_000);
		expect(replies.find((r) => r.id === 2)?.result).toEqual({
			available: false,
		});
		await server.shutdown();
	}, 30_000);
});

it("keeps expired chats' spend before retention removes them", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-retention-ledger-"));
	try {
		const store = new SessionStore(join(root, "sessions.json"), {
			retentionDays: 1,
		});
		await store.create({ id: "expired" });
		await store.beginRun("expired", "paid-run", "work");
		await store.recordRunUsage("expired", "paid-run", {
			model: "claude-sonnet-5-5",
			inputTokens: 1000,
			outputTokens: 100,
		});
		expect(
			await store.applyRetention(new Date(Date.now() + 3 * 86_400_000)),
		).toBe(1);
		expect(await store.get("expired")).toBeUndefined();
		expect(
			(await store.listUsageLedger()).map((entry) => entry.session.id),
		).toEqual(["expired"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
