import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderModel } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
});

describe("a run that names no model", () => {
	it("uses the first ready model the provider lists, not a placeholder", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-listed-model-"));
		roots.push(root);
		const out: Array<Record<string, any>> = [];
		const asked: string[] = [];
		const provider = {
			// What a CLI's daemon has: no HITCHQUILL_MODEL, Auto off.
			listModels: async (): Promise<ProviderModel[]> =>
				[
					{ id: "embedding-only", supportsChat: false },
					{ id: "still-starting", state: "NOT_READY" },
					{ id: "databricks-gpt-6-astra", supportsTools: true },
					{ id: "databricks-claude-opus-5-5", supportsTools: true },
				] as ProviderModel[],
			async *complete(params: { model?: string }) {
				asked.push(params.model ?? "(none)");
				yield { type: "text" as const, text: "hi" };
				yield {
					type: "done" as const,
					usage: { inputTokens: 5, outputTokens: 1 },
				};
			},
		};
		const server = new AgentServer(
			provider as never,
			(message) => out.push(message as Record<string, any>),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		await (Reflect.get(server, "recovered") as Promise<unknown>);
		try {
			await server.receive({
				jsonrpc: "2.0",
				id: 1,
				method: "session/prompt",
				params: { sessionId: "s1", runId: "r1", prompt: "hello" },
			});
			await waitFor(() =>
				out.some(
					(message) =>
						message.method === "session/update" &&
						message.params?.event?.type === "done",
				),
			);
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(asked[0]).toBe("databricks-gpt-6-astra");
			expect(asked).not.toContain("default");
		} finally {
			await server.shutdown();
		}
	});
});
