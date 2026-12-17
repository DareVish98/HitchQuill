import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

// Only the editor's chat panel used to ask for a chat's rolling summary, so a
// chat run any other way (the Agents window, an orchestration step, a
// scheduled task) never got one. The daemon now writes it when a turn ends.

type Wire = { params?: { runId?: string; event?: { type?: string } } };
type SummaryCall = {
	prior: string | undefined;
	messages: Array<{ role: string; text: string }>;
	scope?: { sessionId?: string; runId?: string };
};

let previous: string | undefined;
beforeEach(() => {
	previous = process.env.HITCHQUILL_ROLLING_SUMMARY;
	delete process.env.HITCHQUILL_ROLLING_SUMMARY;
});
afterEach(() => {
	if (previous === undefined) delete process.env.HITCHQUILL_ROLLING_SUMMARY;
	else process.env.HITCHQUILL_ROLLING_SUMMARY = previous;
});

async function setup(reply: (call: SummaryCall) => string | Promise<string>) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-rolling-summary-"));
	const calls: SummaryCall[] = [];
	const provider = {
		async *complete(prompt: { prompt: string }) {
			yield { type: "text" as const, text: `Reply to ${prompt.prompt}` };
			yield { type: "done" as const };
		},
		async generateSummary(
			prior: string | undefined,
			messages: Array<{ role: string; text: string }>,
			_signal: AbortSignal,
			_model?: string,
			scope?: { sessionId?: string; runId?: string },
		) {
			const call = { prior, messages, scope };
			calls.push(call);
			return {
				text: await reply(call),
				usage: {
					model: "haiku",
					inputTokens: 100,
					outputTokens: 20,
					cachedInputTokens: 0,
					cacheWriteTokens: 0,
					reasoningTokens: 0,
					modelCalls: 1,
				},
			};
		},
	};
	const events: Wire[] = [];
	const store = new SessionStore(join(root, "sessions.json"));
	const server = new AgentServer(
		provider as never,
		(message) => events.push(message as Wire),
		store,
		{ workspaceRoot: root, userMemoryPath: join(root, "no-memory.md") },
	);
	const send = async (runId: string, prompt: string, sessionId = "c") => {
		await server.receive({
			jsonrpc: "2.0",
			id: runId,
			method: "session/prompt",
			params: { sessionId, runId, prompt, permissionMode: "unrestricted" },
		});
		await waitFor(() =>
			events.some(
				(message) =>
					message.params?.runId === runId &&
					["done", "error"].includes(message.params?.event?.type ?? ""),
			),
		);
	};
	const settled = async (sessionId = "c") => {
		for (;;) {
			const pending = server.rollingSummaryOf(sessionId);
			if (!pending) return;
			await pending;
		}
	};
	return { calls, send, settled, store, server };
}

describe("rolling summary written by the daemon", () => {
	it("is written when a turn ends, from only the messages since the last one", async () => {
		const { calls, send, settled, store, server } = await setup(
			(call) => `Summary ${calls.length}: ${call.messages.length} new`,
		);
		try {
			await send("r1", "first question");
			await settled();
			let session = await store.get("c");
			expect(session?.chatSummary?.text).toBe("Summary 1: 2 new");
			expect(calls[0]?.prior).toBeUndefined();
			expect(calls[0]?.messages.map((m) => m.role)).toEqual([
				"user",
				"assistant",
			]);
			expect(calls[0]?.scope).toEqual({ sessionId: "c", runId: "r1" });
			// Its cost is the chat's, on the turn it summarized.
			expect(
				session?.runs
					.find((run) => run.id === "r1")
					?.auxiliaryUsages?.map((item) => item.purpose),
			).toContain("rolling-summary");

			await send("r2", "second question");
			await settled();
			session = await store.get("c");
			expect(calls).toHaveLength(2);
			expect(calls[1]?.prior).toBe("Summary 1: 2 new");
			expect(calls[1]?.messages.map((m) => m.text)).toEqual([
				"second question",
				"Reply to second question",
			]);
			// Dated by the newest message it covers.
			expect(session?.chatSummary?.updatedAt).toBe(
				session?.messages.at(-1)?.createdAt,
			);
		} finally {
			await server.shutdown();
		}
	});

	it("writes one at a time per chat, catching up on turns that ended meanwhile", async () => {
		let release: (() => void) | undefined;
		const { calls, send, settled, store, server } = await setup((call) =>
			calls.length === 1
				? new Promise<string>((resolve) => {
						release = () => resolve("first");
					})
				: `caught up on ${call.messages.length}`,
		);
		try {
			await send("r1", "one");
			await send("r2", "two");
			await send("r3", "three");
			expect(calls).toHaveLength(1);
			release?.();
			await settled();
			// One more call for both turns that ended while the first ran.
			expect(calls).toHaveLength(2);
			expect(calls[1]?.messages.map((m) => m.text)).toContain("three");
			expect((await store.get("c"))?.chatSummary?.text).toBe("caught up on 4");
		} finally {
			await server.shutdown();
		}
	});

	it("is not written for a sub-agent's chat, or with HITCHQUILL_ROLLING_SUMMARY=0", async () => {
		const { calls, send, settled, server } = await setup(() => "S");
		try {
			await send("r1", "work", "subagent:x");
			process.env.HITCHQUILL_ROLLING_SUMMARY = "0";
			await send("r2", "question");
			await settled();
			expect(calls).toHaveLength(0);
		} finally {
			await server.shutdown();
		}
	});

	it("keeps the old summary when writing a new one fails", async () => {
		const { calls, send, settled, store, server } = await setup(() => {
			if (calls.length === 2) throw new Error("provider 400");
			return "Good summary";
		});
		try {
			await send("r1", "first");
			await settled();
			await send("r2", "second");
			await settled();
			expect((await store.get("c"))?.chatSummary?.text).toBe("Good summary");
			// The failed turn is picked up by the next one.
			await send("r3", "third");
			await settled();
			expect(calls[2]?.messages.map((m) => m.text)).toContain("second");
		} finally {
			await server.shutdown();
		}
	});
});
