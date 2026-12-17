import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@hitchquill/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// The real control plane, in memory. This is a test-only reach across packages
// so the worker is checked against the API it will actually talk to.
import { createApp } from "../../control-plane/src/app.js";
import { InMemoryOperationalRepository } from "../../control-plane/src/operational-store.js";
import { HttpControlPlane } from "../src/control-plane.js";
import { type AgentDriver, executeRun } from "../src/executor.js";
import type { WorkspaceProvider } from "../src/git.js";

const OBJECTIVE = "add a retry to the uploader";
let app: FastifyInstance;
let baseUrl: string;

beforeEach(async () => {
	app = createApp({
		eventStorePath: join(mkdtempSync(join(tmpdir(), "cp-")), "events.json"),
		operationalRepository: new InMemoryOperationalRepository(),
		authOptions: { allowDevelopmentBypass: true },
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	const address = app.server.address();
	if (!address || typeof address === "string") throw new Error("no address");
	baseUrl = `http://127.0.0.1:${address.port}`;
});
afterEach(async () => app.close());

async function createRun(): Promise<string> {
	const response = await app.inject({
		method: "POST",
		url: "/v1/agent-runs",
		payload: {
			idempotencyKey: "k1",
			repository: "https://gitlab.example/g/p.git",
			baseRef: "main",
			objective: OBJECTIVE,
			owner: "user-1",
			permissionMode: "workspace-write",
		},
	});
	expect(response.statusCode).toBe(202);
	return response.json().run.id as string;
}

const workspaces: WorkspaceProvider = {
	prepare: async () => ({
		path: "/work",
		branch: "hitchquill/test",
		commitAndPush: async () => ({ commit: "abc123", committed: true }),
	}),
};

function driver(events: AgentEvent[]): AgentDriver {
	return {
		start: async (params) => ({
			sessionId: params.sessionId,
			runId: "agent-run",
			events: (async function* () {
				for (const event of events) yield event;
			})(),
			cancel: async () => {},
		}),
		deny: async () => {},
		close: async () => {},
	};
}

describe("worker against the real control plane", () => {
	it("registers, claims, reports metadata-only progress and completes the run", async () => {
		const runId = await createRun();
		const control = new HttpControlPlane({ baseUrl, token: "dev" });
		await control.registerWorker({
			id: "worker-1",
			labels: { os: "linux", arch: "x64", runtime: "kubernetes-job" },
			capacity: 1,
			publicKey: "pem",
		});

		const outcome = await executeRun({
			control,
			workspaces,
			createDriver: () =>
				driver([
					{ type: "text", text: "secret model output" },
					{
						type: "tool_request",
						request: { id: "t", tool: "readFile", path: "a.ts" },
						reason: "r",
					} as AgentEvent,
					{ type: "tool_result", requestId: "t", result: "secret file body" },
					{
						type: "done",
						usage: { inputTokens: 1, outputTokens: 1 },
					} as AgentEvent,
				]),
			workerId: "worker-1",
			runId,
			objective: OBJECTIVE,
			heartbeatMs: 20,
			cancelPollMs: 20,
			progressMs: 1_000_000,
			pushMs: 1_000_000,
		});
		expect(outcome).toMatchObject({ status: "completed", commit: "abc123" });

		const run = (
			await app.inject({ method: "GET", url: `/v1/agent-runs/${runId}` })
		).json();
		expect(run.status).toBe("completed");

		const page = (
			await app.inject({
				method: "GET",
				url: `/v1/agent-runs/${runId}/events?cursor=0&limit=100`,
			})
		).json();
		expect(page.gap).toBeNull();
		const text = JSON.stringify(page.events);
		expect(text).not.toContain("secret model output");
		expect(text).not.toContain("secret file body");
		expect(text).not.toContain(OBJECTIVE);
	});

	it("a second worker cannot claim a run that is already running", async () => {
		const runId = await createRun();
		const control = new HttpControlPlane({ baseUrl, token: "dev" });
		for (const id of ["w1", "w2"])
			await control.registerWorker({
				id,
				labels: { os: "linux", arch: "x64", runtime: "kubernetes-job" },
				capacity: 1,
				publicKey: "pem",
			});
		await control.claimRun(runId, "w1", 60);
		await expect(control.claimRun(runId, "w2", 60)).rejects.toMatchObject({
			status: 409,
		});
	});

	it("stops the agent when the run is cancelled through the API", async () => {
		const runId = await createRun();
		const control = new HttpControlPlane({ baseUrl, token: "dev" });
		await control.registerWorker({
			id: "w1",
			labels: { os: "linux", arch: "x64", runtime: "kubernetes-job" },
			capacity: 1,
			publicKey: "pem",
		});
		let cancelled = 0;
		const hanging: AgentDriver = {
			start: async (params) => {
				let release: () => void = () => {};
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				return {
					sessionId: params.sessionId,
					runId: "agent-run",
					events: (async function* () {
						await gate;
						yield { type: "error", message: "cancelled", cancelled: true };
					})(),
					cancel: async () => {
						cancelled++;
						release();
					},
				};
			},
			deny: async () => {},
			close: async () => {},
		};
		const promise = executeRun({
			control,
			workspaces,
			createDriver: () => hanging,
			workerId: "w1",
			runId,
			objective: OBJECTIVE,
			heartbeatMs: 20,
			cancelPollMs: 20,
			progressMs: 1_000_000,
			pushMs: 1_000_000,
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		await app.inject({
			method: "POST",
			url: `/v1/agent-runs/${runId}/events`,
			payload: { commandId: "user-cancel", type: "cancelled", payload: {} },
		});
		const outcome = await promise;
		expect(outcome.status).toBe("cancelled");
		expect(cancelled).toBe(1);
	});
});
