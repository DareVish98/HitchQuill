import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptParams, ToolRequest } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

// What the person chose when starting an orchestration: how many steps may run
// at once, and what happens when a step fails (carry on, stop, or ask them).

async function setup(parentMetadata: Record<string, unknown> = {}) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-orch-settings-"));
	const workspace = join(root, "workspace");
	const folders = join(root, "HitchQuill");
	await mkdir(workspace, { recursive: true });
	await mkdir(folders, { recursive: true });
	const server = new AgentServer(
		new DeterministicFakeProvider(),
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: workspace, workFolderRoots: [folders] },
	);
	const sessions = Reflect.get(server, "sessions") as SessionStore;
	const parent = await sessions.create({
		title: "parent",
		contextMetadata: { orchestrationParent: true, ...parentMetadata },
	});
	const step = async (title: string) => {
		const child = await sessions.create({
			title,
			parentSessionId: parent.id,
			contextMetadata: { orchestrationChild: true },
		});
		await sessions.beginRun(child.id, `${title}-run`, "work", {
			model: "m",
			mode: "agent",
			contextMetadata: child.contextMetadata,
			criteria: [],
			messageId: `${title}-run`,
		});
		return child;
	};
	const execute = Reflect.get(server, "executeChatTaskTool") as (
		params: unknown,
		request: unknown,
	) => Promise<string>;
	const params = {
		...PromptParams.parse({
			sessionId: parent.id,
			prompt: "Coordinate",
			context: [],
			images: [],
		}),
		runId: "parent-run",
	};
	const create = async (title: string, after: string[] = []) =>
		JSON.parse(
			await execute.call(
				server,
				params,
				ToolRequest.parse({
					id: `create-${title}`,
					tool: "chatTask",
					action: "create",
					title,
					prompt: "Do the work.",
					after,
				}),
			),
		) as { chatId: string; status: string };
	const watch = Reflect.get(server, "watchOrchestration") as (
		id: string,
	) => void;
	const check = Reflect.get(server, "checkOrchestration") as (
		id: string,
	) => Promise<void>;
	watch.call(server, parent.id);
	return {
		server,
		sessions,
		parent,
		step,
		create,
		check: () => check.call(server, parent.id),
		stopOnFailure: (childId: string) =>
			(
				Reflect.get(server, "stopOrchestrationOnFailedStep") as (
					id: string,
				) => Promise<void>
			).call(server, childId),
		checkIn: async () =>
			(await sessions.get(parent.id))?.messages.find(
				(message) =>
					message.role === "user" &&
					message.content.includes("Automatic check-in"),
			)?.content,
		done: async () => {
			await server.shutdown();
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		},
	};
}

describe("the person's limit on steps running at once", () => {
	it("refuses a new step past the limit, with the reason", async () => {
		const t = await setup({ orchestrationMaxParallel: 1 });
		try {
			await t.step("running");
			await expect(t.create("one too many")).rejects.toThrow(
				"1 steps are already running (the person's limit is 1). Wait for one to finish, then start this step.",
			);
		} finally {
			await t.done();
		}
	});

	it("allows a step below the limit, and with no limit set", async () => {
		for (const metadata of [
			{ orchestrationMaxParallel: 2 },
			{},
			// A value that makes no sense is no limit, as before.
			{ orchestrationMaxParallel: 0 },
			{ orchestrationMaxParallel: "1" },
		]) {
			const t = await setup(metadata);
			try {
				await t.step("running");
				expect((await t.create("next")).status).toBe("running");
			} finally {
				await t.done();
			}
		}
	});

	it("keeps a step whose wait is over waiting while the limit is reached", async () => {
		const t = await setup({ orchestrationMaxParallel: 1 });
		try {
			const first = await t.step("first");
			await t.sessions.updateRun(first.id, "first-run", "completed");
			await t.step("busy");
			const created = await t.create("after first", [first.id]);
			expect(created.status).toBe("waiting");
		} finally {
			await t.done();
		}
	});
});

describe("what happens when a step fails", () => {
	it("stops the whole orchestration when the person chose stop", async () => {
		const t = await setup({ orchestrationOnFailure: "stop" });
		try {
			const broken = await t.step("broken");
			await t.step("other");
			await t.sessions.updateRun(broken.id, "broken-run", "failed", "boom");
			await t.stopOnFailure(broken.id);
			const parent = await t.sessions.get(t.parent.id);
			expect(parent?.contextMetadata?.orchestrationStopped).toMatchObject({
				reason: "failed-step",
				finished: true,
			});
			expect(parent?.messages.at(-1)?.content).toContain(
				'stopped because "broken" failed and the person chose to stop when a step fails',
			);
		} finally {
			await t.done();
		}
	});

	it("stops it from the check-in too, for a failure the run's end missed", async () => {
		const t = await setup({ orchestrationOnFailure: "stop" });
		try {
			const broken = await t.step("broken");
			await t.step("other");
			await t.sessions.updateRun(broken.id, "broken-run", "failed", "boom");
			await t.check();
			const parent = await t.sessions.get(t.parent.id);
			expect(parent?.contextMetadata?.orchestrationStopped).toMatchObject({
				reason: "failed-step",
			});
			expect(await t.checkIn()).toBeUndefined();
		} finally {
			await t.done();
		}
	});

	it("tells the orchestrator to ask the person when they chose ask", async () => {
		const t = await setup({ orchestrationOnFailure: "ask" });
		try {
			const broken = await t.step("broken");
			await t.step("other");
			await t.sessions.updateRun(broken.id, "broken-run", "failed", "boom");
			await t.check();
			await waitFor(async () => Boolean(await t.checkIn()), {
				intervalMs: 20,
			});
			const text = await t.checkIn();
			expect(text).toContain(
				'"broken" failed. The person chose to be asked when a step fails',
			);
			expect(text).toContain("ask the person what to do");
			expect(text).not.toContain('otherwise reply "No change"');
			expect(
				(await t.sessions.get(t.parent.id))?.contextMetadata
					?.orchestrationStopped,
			).toBeUndefined();
		} finally {
			await t.done();
		}
	});

	it("carries on as before with nothing chosen, or continue", async () => {
		for (const metadata of [{}, { orchestrationOnFailure: "continue" }]) {
			const t = await setup(metadata);
			try {
				const broken = await t.step("broken");
				await t.step("other");
				await t.sessions.updateRun(broken.id, "broken-run", "failed", "boom");
				await t.stopOnFailure(broken.id);
				await t.check();
				await waitFor(async () => Boolean(await t.checkIn()), {
					intervalMs: 20,
				});
				const text = await t.checkIn();
				expect(text).toContain('otherwise reply "No change"');
				expect(text).not.toContain("chose to be asked");
				expect(
					(await t.sessions.get(t.parent.id))?.contextMetadata
						?.orchestrationStopped,
				).toBeUndefined();
			} finally {
				await t.done();
			}
		}
	});
});
