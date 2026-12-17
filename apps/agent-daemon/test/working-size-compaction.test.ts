import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveContextLimits } from "../src/context-limits.js";
import { estimateTokens, SessionStore } from "../src/session-store.js";

// Compact at 2,000 tokens so a test chat of a few dozen messages is "long".
let previous: string | undefined;
beforeEach(() => {
	previous = process.env.HITCHQUILL_COMPACT_AT_TOKENS;
	process.env.HITCHQUILL_COMPACT_AT_TOKENS = "2000";
});
afterEach(() => {
	if (previous === undefined) delete process.env.HITCHQUILL_COMPACT_AT_TOKENS;
	else process.env.HITCHQUILL_COMPACT_AT_TOKENS = previous;
});

const limits = () => resolveContextLimits("databricks-claude-sonnet-5-5");

async function chat(turns: number, size = 1_600) {
	const store = new SessionStore(
		join(await mkdtemp(join(tmpdir(), "hitchquill-working-size-")), "s.json"),
	);
	for (let index = 0; index < turns; index++) await turn(store, index, size);
	return store;
}

async function turn(store: SessionStore, index: number, size = 1_600) {
	const runId = `run-${index}`;
	await store.addMessage("c", {
		role: "user",
		content: `ask ${index} ${"q".repeat(200)}`,
		runId,
	});
	await store.addMessage("c", {
		role: "assistant",
		content: `answer ${index} ${"a".repeat(size)}`,
		runId,
	});
}

const tokens = (messages: Array<{ content: string }>) =>
	messages.reduce((sum, message) => sum + estimateTokens(message.content), 0);

describe("compaction at a working size", () => {
	it("compacts a long chat to well under the trigger and keeps the latest turn", async () => {
		const store = await chat(20);
		const replay = await store.prepareReplay("c", { limits: limits() });
		expect(replay[0]?.metadata?.compactionId).toBeDefined();
		expect(tokens(replay)).toBeLessThanOrEqual(1_000 + 600);
		expect(replay.at(-1)?.content).toContain("answer 19");
	});

	it("does not compact again on every turn once the chat is past the trigger", async () => {
		// Counting every message the chat ever had, a compacted chat stayed over
		// the trigger and compacted again each turn: a new summary at the start
		// of the replay, so the whole cached conversation was written again.
		const store = await chat(20);
		const first = await store.prepareReplay("c", { limits: limits() });
		const id = first[0]?.metadata?.compactionId;
		await turn(store, 20, 100);
		const second = await store.prepareReplay("c", { limits: limits() });
		expect(second[0]?.metadata?.compactionId).toBe(id);
		expect(second[0]?.content).toBe(first[0]?.content);
		expect((await store.get("c"))?.compactions).toHaveLength(1);
		// The replay only grew by the new turn: an unchanged prefix.
		expect(second.slice(0, first.length).map((m) => m.id)).toEqual(
			first.map((m) => m.id),
		);
	});

	it("compacts again only when what it sends reaches the trigger again", async () => {
		const store = await chat(20);
		await store.prepareReplay("c", { limits: limits() });
		for (let index = 20; index < 30; index++) await turn(store, index);
		const replay = await store.prepareReplay("c", { limits: limits() });
		expect((await store.get("c"))?.compactions.length).toBe(2);
		expect(replay.at(-1)?.content).toContain("answer 29");
	});

	it("leaves a chat alone when the latest turn is most of it", async () => {
		const store = await chat(2, 200);
		await turn(store, 2, 12_000);
		const preview = await store.compactionPreview("c", { limits: limits() });
		expect(preview.tokens).toBeGreaterThan(2_000);
		expect(preview.due).toBe(false);
		const replay = await store.prepareReplay("c", { limits: limits() });
		expect(replay[0]?.metadata?.compactionId).toBeUndefined();
		expect((await store.get("c"))?.compactions).toHaveLength(0);
	});

	it("folds the last finished turn when a turn is in progress, so one compaction is enough", async () => {
		// One long finished turn used to be kept whole, leaving the chat over the
		// trigger: the next message compacted it again.
		const store = await chat(2, 200);
		await turn(store, 2, 12_000);
		await store.beginRun("c", "run-3", "next question");
		const replay = await store.prepareReplay("c", { limits: limits() });
		expect(replay[0]?.metadata?.compactionId).toBeDefined();
		expect(tokens(replay)).toBeLessThanOrEqual(1_000 + 600);
		// The turn in progress is still there.
		expect(replay.at(-1)?.content).toContain("next question");
		const compactions = (await store.get("c"))?.compactions.length;
		await store.prepareReplay("c", { limits: limits() });
		expect((await store.get("c"))?.compactions).toHaveLength(compactions ?? 0);
	});

	it("previews without changing anything, and a summary passed in becomes the compaction", async () => {
		const store = await chat(20);
		const preview = await store.compactionPreview("c", {
			limits: limits(),
			excludeRunId: "run-19",
		});
		expect(preview.due).toBe(true);
		expect(preview.history.some((m) => m.runId === "run-19")).toBe(false);
		expect(preview.history.at(-1)?.content).toContain("answer 18");
		expect((await store.get("c"))?.compactions).toHaveLength(0);

		const replay = await store.prepareReplay("c", {
			limits: limits(),
			rollingSummary: {
				text: "Goal: ship the cache fix. Done: steps 1-18.",
				updatedAt: new Date(Date.now() + 1_000).toISOString(),
			},
		});
		expect(replay[0]).toMatchObject({
			role: "system",
			metadata: { compactionKind: "provider-summary" },
		});
		expect(replay[0]?.content).toContain("Goal: ship the cache fix.");
	});

	it("leads the fallback checkpoint with the chat's rolling summary", async () => {
		// No forked summary (it failed, or is off): the excerpt checkpoint is
		// used, and the rolling summary already paid for says what they meant.
		const store = await chat(20);
		await store.setChatSummary(
			"c",
			"ROLLING-MARKER Goal: ship the cache fix; steps 1-18 done.",
			new Date().toISOString(),
		);
		const replay = await store.prepareReplay("c", { limits: limits() });
		const session = await store.get("c");
		const active = session?.compactions.find(
			(item) => item.id === session.activeCompactionId,
		);
		expect(active?.kind).toBe("deterministic-compaction");
		expect(replay[0]?.content).toContain("ROLLING-MARKER");
		// The excerpts are still there after it, and the replay still fits.
		expect(replay[0]?.content).toMatch(/ROLLING-MARKER[\s\S]*\[user/);
		expect(tokens(replay)).toBeLessThanOrEqual(1_000 + 600);
	});

	it("is not due under the trigger, and changes nothing for a short chat", async () => {
		const store = await chat(2, 200);
		const preview = await store.compactionPreview("c", { limits: limits() });
		expect(preview.due).toBe(false);
		const replay = await store.prepareReplay("c", { limits: limits() });
		expect(replay).toHaveLength(4);
	});
});
