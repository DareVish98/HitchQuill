import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer, NO_TASK_WAIT_MESSAGE } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

async function setup(status: string) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-subagent-no-wait-"));
	const store = new SessionStore(join(root, "sessions.json"));
	await store.create({ id: "chat" });
	const server = new AgentServer(
		new DeterministicFakeProvider(),
		() => undefined,
		store,
		{ workspaceRoot: root },
	);
	const task = {
		taskId: "task",
		sessionId: "chat",
		description: "Find the latency budget",
		status,
		runInBackground: true,
		result: "The budget is 2s",
	};
	Reflect.set(server, "taskScheduler", {
		flush: async () => undefined,
		dispose: () => undefined,
		get: (id: string) => (id === "task" ? task : undefined),
		list: () => [task],
	});
	return { root, store, server };
}

const waitFor = (
	server: AgentServer,
	params: Record<string, unknown>,
): Promise<string> =>
	(
		Reflect.get(server, "executeWaitForTool") as (
			params: unknown,
			request: unknown,
			controller: AbortController,
		) => Promise<string>
	).call(
		server,
		{ sessionId: "chat", runId: "run", context: [], ...params },
		{
			id: "w",
			tool: "waitFor",
			condition: "task",
			taskId: "task",
			timeoutSeconds: 10,
			intervalSeconds: 5,
		},
		new AbortController(),
	);

describe("wait_for on a sub-agent", () => {
	it("is refused in a chat while the sub-agent is still going", async () => {
		const { root, server } = await setup("running");
		try {
			expect(await waitFor(server, {})).toBe(NO_TASK_WAIT_MESSAGE);
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true }).catch(() => undefined);
		}
	});

	it("still reads one that has finished", async () => {
		const { root, server } = await setup("completed");
		try {
			const text = await waitFor(server, {});
			expect(text).not.toBe(NO_TASK_WAIT_MESSAGE);
			expect(text).toContain("The budget is 2s");
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true }).catch(() => undefined);
		}
	});

	it("still waits in a headless run, which has nobody to wake it", async () => {
		const { root, server } = await setup("running");
		try {
			const text = await waitFor(server, { waitForBackgroundTasks: true });
			expect(text).not.toBe(NO_TASK_WAIT_MESSAGE);
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true }).catch(() => undefined);
		}
	}, 30_000);
});

describe("the wake-up after background sub-agents finish", () => {
	it("runs in the mode the chat was in, so a plan does not start editing", async () => {
		const { root, store, server } = await setup("completed");
		const enqueue = vi.spyOn(store, "enqueueSteering");
		Reflect.set(server, "startNextSteering", async () => undefined);
		try {
			(Reflect.get(server, "lastPromptMode") as Map<string, string>).set(
				"chat",
				"Plan",
			);
			await (
				Reflect.get(server, "queueBackgroundWake") as (
					sessionId: string,
					batches: Array<{ parentRunId: string; report: string }>,
				) => Promise<boolean>
			).call(server, "chat", [{ parentRunId: "run", report: "done" }]);
			expect(enqueue.mock.calls[0]?.[0].mode).toBe("Plan");
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true }).catch(() => undefined);
		}
	});
});
