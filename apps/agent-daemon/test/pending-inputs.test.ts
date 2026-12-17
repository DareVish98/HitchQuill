import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

// A chat page that opens after its question was asked used to show a chat that
// looked busy while it waited on the person (the Grid showed the question).
// The daemon now lists what each chat is still waiting on, as it was asked.

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

type Reply = { id?: number; result?: unknown; error?: { message: string } };

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-pending-inputs-"));
	roots.push(root);
	const messages: Reply[] = [];
	const server = new AgentServer(
		{
			async *complete() {
				yield { type: "done" as const };
			},
		} as never,
		(message: unknown) => messages.push(message as Reply),
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	await (Reflect.get(server, "recovered") as Promise<unknown>);
	let id = 1;
	const pending = async (sessionId: string) => {
		const at = id++;
		await server.receive({
			jsonrpc: "2.0",
			id: at,
			method: "input/pending",
			params: { sessionId },
		} as never);
		const reply = messages.find((item) => item.id === at);
		if (reply?.error) throw new Error(reply.error.message);
		return reply?.result as {
			items: Array<{ runId: string; event: Record<string, unknown> }>;
		};
	};
	return {
		server,
		pending,
		clarifications: Reflect.get(server, "clarifications") as Map<
			string,
			unknown
		>,
		planProposals: Reflect.get(server, "planProposals") as Map<string, unknown>,
	};
}

describe("what a chat is still waiting on the person for", () => {
	it("lists an open question and an open plan, as they were asked, for that chat only", async () => {
		const { server, pending, clarifications, planProposals } = await setup();
		try {
			const asked = {
				type: "clarification_request",
				requestId: "q1",
				question: "Where should the Portal-bound signal come from?",
				options: ["Opt-in request field", "Server-side flag"],
			};
			const proposed = {
				type: "plan_proposal",
				requestId: "p1",
				plan: "# Plan",
			};
			clarifications.set("r1\0q1", {
				sessionId: "s1",
				runId: "r1",
				event: asked,
				resolve: () => undefined,
			});
			planProposals.set("r2\0p1", {
				sessionId: "s1",
				runId: "r2",
				requestId: "p1",
				event: proposed,
				resolve: () => undefined,
			});
			clarifications.set("r3\0q9", {
				sessionId: "other",
				runId: "r3",
				event: { type: "clarification_request", requestId: "q9" },
				resolve: () => undefined,
			});
			const { items } = await pending("s1");
			expect(items).toEqual([
				{ runId: "r1", event: asked },
				{ runId: "r2", event: proposed },
			]);
			expect((await pending("nobody")).items).toEqual([]);
		} finally {
			await server.shutdown();
		}
	});

	it("a message typed while a question is open answers it, so the run goes on", async () => {
		const { server, clarifications } = await setup();
		try {
			let answered: { answer?: string } | undefined;
			clarifications.set("r1\0q1", {
				sessionId: "s1",
				runId: "r1",
				event: { type: "clarification_request", requestId: "q1" },
				resolve: (response: { answer?: string }) => {
					answered = response;
				},
			});
			clarifications.set("r3\0q9", {
				sessionId: "other",
				runId: "r3",
				event: { type: "clarification_request", requestId: "q9" },
				resolve: () => {
					throw new Error("another chat's question must stay open");
				},
			});
			const wake = Reflect.get(server, "wakeWaitingRuns") as (
				sessionId: string,
				message?: string,
			) => Promise<{ woke: boolean }>;
			const result = await wake.call(server, "s1", "you there?");
			expect(result.woke).toBe(true);
			expect(answered?.answer).toContain("replied in the chat");
			expect(clarifications.has("r1\0q1")).toBe(false);
			expect(clarifications.has("r3\0q9")).toBe(true);
		} finally {
			await server.shutdown();
		}
	});

	it("is empty once nothing is open", async () => {
		const { server, pending } = await setup();
		try {
			expect((await pending("s1")).items).toEqual([]);
		} finally {
			await server.shutdown();
		}
	});
});
