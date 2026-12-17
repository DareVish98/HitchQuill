import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptParams } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import type { ProviderEvent } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

type Message = {
	id?: number;
	method?: string;
	result?: Record<string, unknown>;
	error?: { message: string };
	params?: { event: { type: string } };
};

/** A provider that answers every prompt with one line and records what it was asked. */
function answering(asked: string[]) {
	return {
		async *complete(
			input: PromptParams,
		): AsyncGenerator<ProviderEvent, void, string | undefined> {
			asked.push(input.prompt);
			yield { type: "text", text: "The task changed nothing." };
			yield { type: "done" };
		},
	};
}

async function server(asked: string[]) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-wake-"));
	const messages: Message[] = [];
	const sessions = new SessionStore(
		join(root, ".hitchquill", "chat", "sessions.json"),
	);
	const instance = new AgentServer(
		answering(asked) as never,
		(message) => messages.push(message as Message),
		sessions,
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	let nextId = 100;
	const call = async (method: string, params: unknown) => {
		const id = nextId++;
		await instance.receive({ jsonrpc: "2.0", id, method, params });
		await waitFor(() => messages.some((item) => item.id === id));
		const reply = messages.find((item) => item.id === id);
		if (reply?.error) throw new Error(reply.error.message);
		return reply?.result as Record<string, unknown>;
	};
	return { instance, sessions, messages, call };
}

describe("telling a chat that something it started has finished", () => {
	it("queues the message, runs it, and answers once per message id", async () => {
		const asked: string[] = [];
		const { instance, sessions, call } = await server(asked);
		try {
			await call("session/prompt", {
				sessionId: "chat",
				runId: "r1",
				prompt: "Start the cloud task",
				permissionMode: "review",
			});
			await waitFor(() => asked.length === 1);
			await waitFor(
				async () =>
					(await sessions.get("chat"))?.runs.every(
						(run) => run.status === "completed",
					) === true,
			);

			const woke = await call("session/wake", {
				sessionId: "chat",
				messageId: "cloud-done-task-1",
				prompt:
					"The cloud task you started has finished. Tell the person the outcome.",
			});
			expect(woke).toEqual({ queued: true });
			// The chat's model is asked, and the answer lands in its transcript.
			await waitFor(() => asked.length === 2);
			expect(asked[1]).toContain("The cloud task you started has finished");
			await waitFor(
				async () =>
					((await sessions.get("chat"))?.messages ?? []).filter(
						(message) =>
							message.role === "assistant" &&
							message.content.includes("The task changed nothing."),
					).length === 2,
			);

			// The same id again does nothing: the person is told once.
			const again = await call("session/wake", {
				sessionId: "chat",
				messageId: "cloud-done-task-1",
				prompt: "The cloud task you started has finished again.",
			});
			expect(again).toEqual({ queued: false });
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(asked).toHaveLength(2);
		} finally {
			await instance.shutdown();
		}
	});

	it("refuses a chat that does not exist", async () => {
		const { instance, call } = await server([]);
		try {
			await expect(
				call("session/wake", {
					sessionId: "nobody",
					messageId: "m",
					prompt: "hello",
				}),
			).rejects.toThrow("session not found");
		} finally {
			await instance.shutdown();
		}
	});
});
