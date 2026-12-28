import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

// A model that writes, thinks, then writes its answer. The answer was added to
// the first text, which sits before the thinking, so a reopened chat folded
// the answer into its steps and showed no reply.

describe("a reply written after thinking", () => {
	it("is a message of its own, after the thinking", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-reply-after-"));
		const server = new AgentServer(
			{
				async *complete() {
					yield { type: "text" as const, text: "Got your message." };
					yield {
						type: "reasoning" as const,
						text: "Checking whether this is only a test; it is, so no work is needed.",
					};
					yield { type: "text" as const, text: "There is nothing to do." };
					yield { type: "done" as const };
				},
			} as never,
			() => undefined,
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		try {
			await server.receive({
				jsonrpc: "2.0",
				id: 1,
				method: "session/prompt",
				params: { sessionId: "chat", runId: "run-1", prompt: "Testing" },
			});
			const store = Reflect.get(server, "sessions") as SessionStore;
			await waitFor(
				async () =>
					["completed", "failed"].includes(
						(await store.get("chat"))?.runs.at(-1)?.status ?? "",
					),
				{ intervalMs: 20 },
			);
			const replies = ((await store.get("chat"))?.messages ?? [])
				.filter((message) => message.role === "assistant")
				.map((message) => ({
					content: message.content,
					reasoning: message.metadata?.reasoning === true,
				}));
			expect(replies).toEqual([
				{ content: "Got your message.", reasoning: false },
				{
					content:
						"Checking whether this is only a test; it is, so no work is needed.",
					reasoning: true,
				},
				{ content: "There is nothing to do.", reasoning: false },
			]);
		} finally {
			await server.shutdown();
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});
});
