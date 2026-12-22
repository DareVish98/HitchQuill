import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HitchQuillAgent } from "@hitchquill/sdk";
import { HitchQuillApiError } from "@hitchquill/sdk";
import { describe, expect, it, vi } from "vitest";
import {
	cloudRunRow,
	createCloudRun,
	NO_TERMINALS,
} from "./scheduled-cloud-run.js";

const running = {
	id: "t1",
	status: "waiting-approval",
	repository: "https://gitlab.example.com/team/repo.git",
	modelId: "m1",
	createdAt: "2026-12-01T00:00:00Z",
	mergeRequestUrl: "https://gitlab.example.com/team/repo/-/merge_requests/1",
	approvalRequestId: "r1",
	approvalSummary: "Run a command",
	idempotencyKey: "scheduled:s1:2026-12-01T00:00:00.000Z",
	subAgentsStarted: 2,
	subAgentsRunning: 1,
};

function fakeAgent(task: Record<string, unknown> | undefined) {
	return {
		getCloudTask: vi.fn(async () => {
			if (!task) throw new HitchQuillApiError(404, "not found");
			return { run: task };
		}),
		listScheduledTasks: vi.fn(async () => [{ id: "s1", name: "Nightly" }]),
		readCloudTaskLog: vi.fn(async () => ({ chunks: [], next: 0, first: 0 })),
		cancelCloudTask: vi.fn(async () => undefined),
		changeCloudTaskModel: vi.fn(async () => undefined),
		answerCloudApproval: vi.fn(async () => undefined),
		downloadTaskOutputs: vi.fn(async () => Buffer.alloc(0)),
	};
}

function host(agent: ReturnType<typeof fakeAgent> | undefined) {
	const dir = mkdtempSync(join(tmpdir(), "hq-cloud-run-"));
	return createCloudRun({
		agent: async () => agent as unknown as HitchQuillAgent | undefined,
		resultsFolder: (id) => join(dir, id),
		open: async () => undefined,
	});
}

describe("cloud run page", () => {
	it("draws a row as HitchQuill Code does, never with a terminal", () => {
		const row = cloudRunRow(running as never);
		expect(row).toMatchObject({
			id: "t1",
			live: true,
			state: "running",
			model: "m1",
			branch: "hitchquill/t1",
			branchUrl: "https://gitlab.example.com/team/repo/-/tree/hitchquill/t1",
			approval: { requestId: "r1", summary: "Run a command" },
			subAgents: { started: 2, running: 1, waiting: 0 },
			terminal: false,
		});
	});

	it("names a scheduled run after its task; a missing one is null", async () => {
		const agent = fakeAgent(running);
		const { task } = await host(agent).task("t1");
		expect(task?.title).toBe("Nightly");
		expect((await host(fakeAgent(undefined)).task("t1")).task).toBeNull();
		await expect(host(undefined).task("t1")).rejects.toThrow(/Sign in/);
	});

	it("does the page's actions", async () => {
		const agent = fakeAgent(running);
		const run = host(agent);
		expect(await run.act("t1", "openMergeRequest", {})).toEqual({
			url: running.mergeRequestUrl,
		});
		expect(await run.act("t1", "copyBranch", {})).toEqual({
			text: "hitchquill/t1",
		});
		expect(await run.act("t1", "terminal", {})).toEqual({ text: NO_TERMINALS });
		await run.act("t1", "always", { requestId: "r1" });
		expect(agent.answerCloudApproval).toHaveBeenCalledWith("t1", {
			requestId: "r1",
			decision: "approve",
			always: true,
		});
		const stale = await run.act("t1", "deny", { requestId: "old" });
		expect(stale?.text).toMatch(/no longer waiting/);
		await run.act("t1", "model", { modelId: "m2" });
		expect(agent.changeCloudTaskModel).toHaveBeenCalledWith("t1", "m2");
		await run.act("t1", "cancel", {});
		expect(agent.cancelCloudTask).toHaveBeenCalledWith("t1");
		expect((await run.task("t1")).task?.cancelling).toBe(true);
	});
});
