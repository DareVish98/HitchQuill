import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

type Message = {
	id?: number;
	method?: string;
	result?: Record<string, unknown>;
	error?: { message?: string };
	params?: { event: { type: string } };
};

describe("config/runtime over RPC", () => {
	it("applies while a turn is running and never ends it", async () => {
		const saved = {
			run: process.env.HITCHQUILL_RUN_BUDGET_USD,
			chat: process.env.HITCHQUILL_CHAT_BUDGET_USD,
		};
		const root = await mkdtemp(join(tmpdir(), "hitchquill-runtime-config-"));
		const messages: Message[] = [];
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const server = new AgentServer(
			{
				async *complete() {
					await gate;
					yield { type: "done" as const };
				},
			},
			(message) => messages.push(message as Message),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		const events = (type: string) =>
			messages.filter(
				(m) => m.method === "session/update" && m.params?.event.type === type,
			);
		try {
			await server.receive({
				jsonrpc: "2.0",
				id: 1,
				method: "session/prompt",
				params: {
					sessionId: "s-runtime",
					runId: "r-runtime",
					prompt: "go",
					context: [],
				},
			});
			await waitFor(() => events("run_started").length > 0);
			await server.receive({
				jsonrpc: "2.0",
				id: 2,
				method: "config/runtime",
				params: { runBudgetUsd: 42, chatBudgetUsd: 7 },
			});
			expect(messages.find((m) => m.id === 2)?.result).toMatchObject({
				applied: true,
			});
			expect(process.env.HITCHQUILL_RUN_BUDGET_USD).toBe("42");
			expect(process.env.HITCHQUILL_CHAT_BUDGET_USD).toBe("7");
			// The turn is still running: nothing ended it.
			expect(events("done").length + events("error").length).toBe(0);
			// A bad value is rejected, not half-applied.
			await server.receive({
				jsonrpc: "2.0",
				id: 3,
				method: "config/runtime",
				params: { runBudgetUsd: -5 },
			});
			expect(messages.find((m) => m.id === 3)?.error).toBeDefined();
			expect(process.env.HITCHQUILL_RUN_BUDGET_USD).toBe("42");
			release();
			await waitFor(() => events("done").length > 0);
		} finally {
			release();
			if (saved.run === undefined) delete process.env.HITCHQUILL_RUN_BUDGET_USD;
			else process.env.HITCHQUILL_RUN_BUDGET_USD = saved.run;
			if (saved.chat === undefined)
				delete process.env.HITCHQUILL_CHAT_BUDGET_USD;
			else process.env.HITCHQUILL_CHAT_BUDGET_USD = saved.chat;
			await server.shutdown();
		}
	});
});
