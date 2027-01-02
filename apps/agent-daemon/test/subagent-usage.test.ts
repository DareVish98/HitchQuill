import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderEvent } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

const call = (id: string) => ({
	callId: id,
	model: "opus",
	inputTokens: 100,
	outputTokens: 10,
});
const usage = (...ids: string[]) => ({
	model: "opus",
	inputTokens: 100 * ids.length,
	outputTokens: 10 * ids.length,
	calls: ids.map(call),
});

/** The parent starts one sub-agent; the sub-agent runs `script`. */
function provider(
	script: (
		step: (event: ProviderEvent) => Promise<void>,
	) => AsyncGenerator<ProviderEvent, void, string | undefined>,
) {
	return {
		complete(input: { sessionId: string }) {
			return (async function* (): AsyncGenerator<
				ProviderEvent,
				void,
				string | undefined
			> {
				if (input.sessionId.startsWith("subagent:")) {
					yield* script(async () => undefined);
					return;
				}
				yield {
					type: "tool_request",
					request: {
						id: "task-1",
						tool: "task",
						description: "Review",
						prompt: "Review it",
						subagentType: "explore",
						runInBackground: false,
					},
					reason: "delegate",
				};
				yield { type: "done" };
			})();
		},
	};
}

async function run(
	script: Parameters<typeof provider>[0],
	/** How many of the sub-agent's reports the run sends. */
	reports: number,
): Promise<Array<{ key: string; sub?: string; failed?: boolean }>> {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-subagent-usage-"));
	const posted: Array<{ key: string; sub?: string; failed?: boolean }> = [];
	const messages: Array<{
		method?: string;
		params?: { event: { type: string } };
	}> = [];
	const server = new AgentServer(
		provider(script) as never,
		(message) => messages.push(message as never),
		new SessionStore(join(root, ".hitchquill", "chat", "sessions.json")),
		{
			workspaceRoot: root,
			harnesses: { defaultHarnessId: "native" },
			artifacts: {
				serverUrl: "http://127.0.0.1:9",
				token: "t",
				usageReporting: true,
			},
			fetch: (async (url: string | URL, init?: RequestInit) => {
				if (String(url).endsWith("/v1/usage/events") && init?.body) {
					const body = JSON.parse(String(init.body)) as Record<string, unknown>;
					posted.push({
						key: String(body.idempotencyKey),
						sub: body.subagentId as string | undefined,
						failed: body.failed as boolean | undefined,
					});
				}
				return new Response("{}", { status: 200 });
			}) as never,
		},
	);
	await server.receive({
		jsonrpc: "2.0",
		id: 1,
		method: "session/prompt",
		params: {
			sessionId: "s",
			runId: "parent",
			prompt: "Use a sub-agent",
			context: [],
			images: [],
			criteria: [],
			maxFixIterations: 0,
			permissionMode: "review",
		},
	});
	await waitFor(() =>
		messages.some(
			(m) => m.method === "session/update" && m.params?.event.type === "done",
		),
	);
	// The last reports are sent as the run ends, not before it.
	await waitFor(() => posted.filter((p) => p.sub).length >= reports, {
		what: "the sub-agent's usage reports",
	});
	// One too many would arrive right behind them.
	await new Promise((resolve) => setTimeout(resolve, 100));
	return posted;
}

describe("a sub-agent's spend in a cloud task", () => {
	beforeEach(() => {
		process.env.HITCHQUILL_USAGE_REPORT_LIVE = "true";
	});
	afterEach(() => {
		delete process.env.HITCHQUILL_USAGE_REPORT_LIVE;
	});

	it("is reported call by call while it runs, and once more at the end under the same keys", async () => {
		const posted = await run(async function* () {
			yield { type: "model_usage", usage: usage("a") } as ProviderEvent;
			// Reported before the next call even starts.
			yield { type: "model_usage", usage: usage("a", "b") } as ProviderEvent;
			yield { type: "done", usage: usage("a", "b") } as ProviderEvent;
		}, 4);
		const keys = posted.filter((p) => p.sub).map((p) => p.key);
		expect(new Set(keys).size).toBe(2);
		// a and b were each sent live, then again by the final report.
		expect(keys.length).toBe(4);
	}, 30_000);

	it("still counts what a sub-agent used when it fails before finishing", async () => {
		const posted = await run(async function* () {
			yield { type: "model_usage", usage: usage("a") } as ProviderEvent;
			throw new Error("model went away");
		}, 2);
		const mine = posted.filter((p) => p.sub);
		expect(mine.length).toBeGreaterThan(0);
		expect(new Set(mine.map((p) => p.key)).size).toBe(1);
	}, 30_000);

	it("does not report calls live outside a cloud task, only at the end", async () => {
		delete process.env.HITCHQUILL_USAGE_REPORT_LIVE;
		const posted = await run(async function* () {
			yield { type: "model_usage", usage: usage("a") } as ProviderEvent;
			yield { type: "done", usage: usage("a", "b") } as ProviderEvent;
		}, 2);
		expect(posted.filter((p) => p.sub)).toHaveLength(2);
	}, 30_000);
});
