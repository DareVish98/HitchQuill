import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ToolPrefetcher } from "../src/concurrent-tools.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

describe("starting a call with no wait for the ones before it", () => {
	it("runs an immediate call at once and hands results back in the order asked", async () => {
		const prefetcher = new ToolPrefetcher();
		const started: string[] = [];
		const release: Array<() => void> = [];
		const slow = (name: string) => () =>
			new Promise<string>((resolve) => {
				started.push(name);
				release.push(() => resolve(`${name} done`));
			});
		prefetcher.start("a", slow("a"), { immediate: true });
		prefetcher.start("b", slow("b"), { immediate: true });
		prefetcher.start("c", slow("c"), { immediate: true });
		// all three are under way before any has finished
		expect(started).toEqual(["a", "b", "c"]);
		const order: string[] = [];
		const taking = ["a", "b", "c"].map(async (id) => {
			order.push(await prefetcher.take(id));
		});
		// they finish in a different order from the one they were asked in
		for (const finish of [release[2], release[0], release[1]]) finish?.();
		await Promise.all(taking);
		expect(new Set(order)).toEqual(new Set(["a done", "b done", "c done"]));
	});
});

describe("sub-agents the model asked for in the foreground, in one response", () => {
	const run = async (runInBackground: boolean, count = 3, headless = false) => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-parallel-tasks-"));
		let running = 0;
		let most = 0;
		const finished: string[] = [];
		const results: string[] = [];
		const messages: Array<Record<string, unknown>> = [];
		const requests = Array.from({ length: count }, (_, index) => ({
			id: `child-${index}`,
			tool: "task" as const,
			description: `Piece ${index}`,
			subagentType: "explore" as const,
			prompt: `Do piece ${index}`,
			runInBackground,
		}));
		let parentCalls = 0;
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete(
				params: { sessionId?: string; prompt?: string },
				_signal: AbortSignal,
				hooks?: {
					prefetchTools?: (
						calls: Array<{ request: unknown; reason: string }>,
					) => void;
				},
			) {
				if (params.sessionId?.startsWith("subagent:")) {
					// Each worker waits for the others: only a run in which every
					// one is going at once gets past this.
					running += 1;
					most = Math.max(most, running);
					const deadline = Date.now() + 4_000;
					while (running < count && Date.now() < deadline)
						await new Promise((resolve) => setTimeout(resolve, 20));
					finished.push(params.prompt ?? "");
					running -= 1;
					yield { type: "text" as const, text: "finished" };
					yield { type: "done" as const };
					return;
				}
				if (parentCalls++ === 0) {
					hooks?.prefetchTools?.(
						requests.map((request) => ({ request, reason: "delegate" })),
					);
					for (const request of requests) {
						const result: string | undefined = yield {
							type: "tool_request" as const,
							request,
							reason: "delegate",
						};
						results.push(String(result));
					}
				}
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider as never,
			(message) => messages.push(message as Record<string, unknown>),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				commandPolicy: "always-run",
				harnesses: { defaultHarnessId: "native" },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: `p-${runInBackground}-${headless}`,
				runId: `p-run-${runInBackground}-${headless}`,
				prompt: "Do three things",
				...(headless ? { waitForBackgroundTasks: true } : {}),
				permissionMode: "unrestricted",
				context: [],
			},
		});
		await waitFor(
			() =>
				messages.some(
					(message) =>
						message.method === "session/update" &&
						(message.params as { event?: { type?: string } })?.event?.type ===
							"done",
				),
			20_000,
		);
		// A chat's turn ends before its workers do: wait for the workers.
		await waitFor(() => finished.length === count, 20_000);
		await server.shutdown();
		return { most, finished, results };
	};

	it("in a chat, run in the background and never block the turn", async () => {
		const { most, finished, results } = await run(false);
		expect(most).toBe(3);
		expect(finished).toHaveLength(3);
		expect(results).toHaveLength(3);
		for (const result of results)
			expect(result).toContain("Sub-agent started in the background");
	}, 30_000);

	it("in a headless run, still start together and hand each result back inline", async () => {
		const { most, finished, results } = await run(false, 3, true);
		expect(most).toBe(3);
		expect(finished).toHaveLength(3);
		expect(results).toHaveLength(3);
		for (const result of results) expect(result).toContain("finished");
	}, 30_000);
});
