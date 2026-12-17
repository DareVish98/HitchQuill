import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptParams, ToolRequest } from "@hitchquill/protocol";
import { describe, expect, it, vi } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

async function repository() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-orchestration-after-"));
	execFileSync("git", ["init", "-q", root]);
	await writeFile(join(root, "README.md"), "Orchestration test\n");
	execFileSync("git", ["-C", root, "add", "README.md"]);
	execFileSync("git", [
		"-C",
		root,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-qm",
		"initial",
	]);
	return root;
}

async function setup() {
	const root = await repository();
	const server = new AgentServer(
		new DeterministicFakeProvider(),
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	const sessions = Reflect.get(server, "sessions") as SessionStore;
	const parent = await sessions.create({
		title: "Plan",
		contextMetadata: { orchestrationParent: true },
	});
	const params = {
		...PromptParams.parse({
			sessionId: parent.id,
			prompt: "Coordinate",
			context: [],
			images: [],
		}),
		runId: "parent-run",
	};
	const executeTool = Reflect.get(server, "executeChatTaskTool") as (
		params: unknown,
		request: unknown,
	) => Promise<string>;
	const tool = async (fields: Record<string, unknown>) =>
		JSON.parse(
			await executeTool.call(
				server,
				params,
				ToolRequest.parse({
					id: `req-${Math.random()}`,
					tool: "chatTask",
					...fields,
				}),
			),
		);
	const release = async () =>
		(
			Reflect.get(server, "releaseHeldChildren") as (
				id: string,
			) => Promise<void>
		).call(server, parent.id);
	/** A child that is mid-run until the test ends its run. */
	const runningChild = async (title: string, report = "") => {
		const child = await sessions.create({
			title,
			parentSessionId: parent.id,
			contextMetadata: {
				orchestrationChild: true,
				workspaceRoot: `/tmp/${title}-worktree`,
			},
		});
		await sessions.beginRun(child.id, `${child.id}-run`, "work", {
			model: "m",
			mode: "agent",
			contextMetadata: child.contextMetadata,
			criteria: [],
			messageId: `${child.id}-run`,
		});
		if (report)
			await sessions.addMessage(child.id, {
				role: "assistant",
				content: report,
				runId: `${child.id}-run`,
			});
		return {
			id: child.id,
			finish: (status: "completed" | "failed") =>
				sessions.updateRun(child.id, `${child.id}-run`, status),
		};
	};
	return {
		root,
		server,
		sessions,
		parent,
		tool,
		release,
		runningChild,
		cleanup: async () => {
			await server.shutdown();
			await rm(root, { recursive: true, force: true });
		},
	};
}

// Each test builds a real repository and worktrees: the 5 s default is too
// tight when the whole suite runs at once.
vi.setConfig({ testTimeout: 30_000 });

describe("orchestration steps that wait for others", () => {
	it("holds a step until what it waits for has finished, then starts it with their reports", async () => {
		const t = await setup();
		try {
			const build = await t.runningChild("Build", "Added the middleware.");
			const created = await t.tool({
				action: "create",
				title: "Deploy",
				prompt: "Deploy it.",
				after: [build.id],
			});
			expect(created.status).toBe("waiting");
			expect(created.waitingFor).toEqual(["Build"]);
			const waiting = await t.sessions.get(created.chatId);
			expect(waiting?.runs).toHaveLength(0);
			// No worktree yet: it is made when the step starts.
			expect(waiting?.contextMetadata.workspaceRoot).toBeUndefined();
			// A message while it waits adds to the brief it will start with.
			const amended = await t.tool({
				action: "message",
				chatId: created.chatId,
				prompt: "Use the staging environment.",
			});
			expect(amended.status).toBe("waiting");
			expect((await t.sessions.get(created.chatId))?.runs).toHaveLength(0);
			// Still running: releasing starts nothing.
			await t.release();
			expect((await t.sessions.get(created.chatId))?.runs).toHaveLength(0);
			const listed = await t.tool({ action: "status" });
			const row = listed.find(
				(item: { chatId: string }) => item.chatId === created.chatId,
			);
			expect(row.status).toBe("waiting");
			expect(row.waitingFor).toEqual(["Build"]);

			await build.finish("completed");
			await t.release();
			await waitFor(
				async () =>
					((await t.sessions.get(created.chatId))?.messages.length ?? 0) > 0,
				{ intervalMs: 20 },
			);
			const started = await t.sessions.get(created.chatId);
			expect(started?.contextMetadata.workspaceRoot).toContain(
				"/.hitchquill/worktrees/",
			);
			const brief = started?.messages.find(
				(message) => message.role === "user",
			)?.content;
			expect(brief).toContain("Deploy it.");
			expect(brief).toContain("Use the staging environment.");
			expect(brief).toContain("started after Build finished");
			expect(brief).toContain("Added the middleware.");
			expect(brief).toContain("/tmp/Build-worktree");
		} finally {
			await t.cleanup();
		}
	});

	it("starts a chain in order, each step when the one before it has ended", async () => {
		const t = await setup();
		try {
			const build = await t.runningChild("Build");
			const test = await t.tool({
				action: "create",
				title: "Test",
				prompt: "Test it.",
				after: [build.id],
			});
			const ship = await t.tool({
				action: "create",
				title: "Ship",
				prompt: "Ship it.",
				after: [test.chatId],
			});
			expect(ship.status).toBe("waiting");
			await build.finish("completed");
			await t.release();
			// Test starts and finishes by itself; its ending starts Ship.
			await waitFor(
				async () =>
					((await t.sessions.get(ship.chatId))?.messages.length ?? 0) > 0,
				{ intervalMs: 20, timeoutMs: 15_000 },
			);
			const shipBrief = (await t.sessions.get(ship.chatId))?.messages.find(
				(message) => message.role === "user",
			)?.content;
			expect(shipBrief).toContain("started after Test finished");
		} finally {
			await t.cleanup();
		}
	});

	it("holds a step for good when what it waited for failed, tells the orchestrator, and can be started or cancelled", async () => {
		const t = await setup();
		try {
			const build = await t.runningChild("Build");
			const deploy = await t.tool({
				action: "create",
				title: "Deploy",
				prompt: "Deploy it.",
				after: [build.id],
			});
			const other = await t.tool({
				action: "create",
				title: "Notify",
				prompt: "Tell the team.",
				after: [build.id],
			});
			await build.finish("failed");
			await t.release();
			const held = await t.tool({ action: "status", chatId: deploy.chatId });
			expect(held[0].status).toBe("blocked");
			expect(held[0].reason).toContain("Build did not finish successfully");
			expect((await t.sessions.get(deploy.chatId))?.runs).toHaveLength(0);
			// The orchestrator is told, once, with the options.
			await waitFor(
				async () =>
					(await t.sessions.get(t.parent.id))?.messages.some(
						(message) =>
							message.role === "user" &&
							message.content.includes("have not started") &&
							message.content.includes("Deploy") &&
							message.content.includes("ChatTask start"),
					) ?? false,
				{ intervalMs: 20 },
			);
			// Cancelled for good, and the orchestrator can start the other anyway.
			const cancelled = await t.tool({
				action: "cancel",
				chatId: deploy.chatId,
			});
			expect(cancelled.status).toBe("cancelled");
			const forced = await t.tool({ action: "start", chatId: other.chatId });
			expect(forced.status).toBe("running");
			expect(forced.worktreePath).toContain("/.hitchquill/worktrees/");
			const notified = await t.sessions.get(other.chatId);
			expect(notified?.contextMetadata.orchestrationBlocked).toBeNull();
			// A step that is not waiting cannot be started or cancelled.
			await expect(
				t.tool({ action: "cancel", chatId: other.chatId }),
			).rejects.toThrow("not waiting to start");
		} finally {
			await t.cleanup();
		}
	});

	it("counts a held-back step as finished, so the orchestrator is woken to report", async () => {
		const t = await setup();
		try {
			const build = await t.runningChild("Build");
			const deploy = await t.tool({
				action: "create",
				title: "Deploy",
				prompt: "Deploy it.",
				after: [build.id],
			});
			await build.finish("failed");
			await t.release();
			const wake = Reflect.get(t.server, "wakeOrchestrationParent") as (
				id: string,
			) => Promise<void>;
			await wake.call(t.server, build.id);
			await waitFor(
				async () =>
					(await t.sessions.get(t.parent.id))?.messages.some(
						(message) =>
							message.role === "user" &&
							message.content.includes(
								"All current orchestration child chats",
							) &&
							message.content.includes("not started"),
					) ?? false,
				{ intervalMs: 20 },
			);
			expect(deploy.status).toBe("waiting");
		} finally {
			await t.cleanup();
		}
	});

	it("does not wait for ever on a step a restart interrupted: what follows it is held and the orchestrator is woken", async () => {
		const t = await setup();
		try {
			const build = await t.runningChild("Build");
			const deploy = await t.tool({
				action: "create",
				title: "Deploy",
				prompt: "Deploy it.",
				after: [build.id],
			});
			// The daemon restarted mid-run: the run is "interrupted" and nothing
			// is driving it. It used to count as still running, for good.
			await t.sessions.updateRun(build.id, `${build.id}-run`, "interrupted");
			await t.release();
			const held = await t.tool({ action: "status", chatId: deploy.chatId });
			expect(held[0].status).toBe("blocked");
			const wake = Reflect.get(t.server, "wakeOrchestrationParent") as (
				id: string,
			) => Promise<void>;
			await wake.call(t.server, build.id);
			await waitFor(
				async () =>
					(await t.sessions.get(t.parent.id))?.messages.some(
						(message) =>
							message.role === "user" &&
							message.content.includes(
								"All current orchestration child chats",
							) &&
							message.content.includes("interrupted"),
					) ?? false,
				{ intervalMs: 20 },
			);
		} finally {
			await t.cleanup();
		}
	});

	it("starts what follows a step whose later request fell short, because the step did its job", async () => {
		const t = await setup();
		try {
			const build = await t.runningChild("Build", "Built it.\nResult: done");
			const deploy = await t.tool({
				action: "create",
				title: "Deploy",
				prompt: "Deploy it.",
				after: [build.id],
			});
			// An extra task sent afterwards: its report falls short.
			await t.sessions.addMessage(build.id, {
				role: "assistant",
				content: "No alerts live here.\nResult: partial: needs another repo",
				runId: `${build.id}-run`,
			});
			await build.finish("completed");
			await t.release();
			await waitFor(
				async () =>
					((await t.sessions.get(deploy.chatId))?.messages.length ?? 0) > 0,
				{ intervalMs: 20 },
			);
			const status = await t.tool({ action: "status", chatId: build.id });
			expect(status[0].outcome).toMatchObject({
				kind: "done",
				followUp: { kind: "partial" },
			});
		} finally {
			await t.cleanup();
		}
	});

	it("refuses a wait on something that is not one of its children, and counts waiting steps toward the limit", async () => {
		const t = await setup();
		try {
			await expect(
				t.tool({
					action: "create",
					title: "Deploy",
					prompt: "Deploy it.",
					after: ["not-a-child"],
				}),
			).rejects.toThrow("not one of this orchestration's children");
			const build = await t.runningChild("Build");
			for (let index = 0; index < 7; index++)
				await t.tool({
					action: "create",
					title: `Step ${index}`,
					prompt: "Later.",
					after: [build.id],
				});
			await expect(
				t.tool({
					action: "create",
					title: "One too many",
					prompt: "Later.",
					after: [build.id],
				}),
			).rejects.toThrow("at most eight");
			// Only a waiting step can be started.
			await expect(
				t.tool({ action: "start", chatId: build.id }),
			).rejects.toThrow("not waiting to start");
		} finally {
			await t.cleanup();
		}
	});

	it("starts at once a step whose wait is already over", async () => {
		const t = await setup();
		try {
			const build = await t.runningChild("Build", "Done already.");
			await build.finish("completed");
			const created = await t.tool({
				action: "create",
				title: "Test",
				prompt: "Test it.",
				after: [build.id],
			});
			expect(created.status).toBe("running");
		} finally {
			await t.cleanup();
		}
	});
});

describe("a step created while others have not finished", () => {
	it("must say what it waits for: the first call is refused with the unfinished steps named", async () => {
		const t = await setup();
		try {
			const design = await t.runningChild("1. Design and flag");
			await expect(
				t.tool({
					action: "create",
					title: "5. Review and MR prep",
					prompt: "Review the diff.",
				}),
			).rejects.toThrow(
				new RegExp(`"1\\. Design and flag" \\(chat id ${design.id}\\)`),
			);
			await expect(
				t.tool({
					action: "create",
					title: "5. Review and MR prep",
					prompt: "Review the diff.",
				}),
			).rejects.toThrow(/after listing their chat ids[\s\S]*empty list/);
			// Nothing was started or recorded by the refusal.
			expect(
				(await t.sessions.list()).filter(
					(item) => item.title === "5. Review and MR prep",
				),
			).toHaveLength(0);
		} finally {
			await t.cleanup();
		}
	});

	it("an explicit empty list means independent: it starts now", async () => {
		const t = await setup();
		try {
			await t.runningChild("1. Design and flag");
			const started = await t.tool({
				action: "create",
				title: "2. Update the docs",
				prompt: "Update the docs.",
				after: [],
			});
			expect(started.status).toBe("running");
		} finally {
			await t.cleanup();
		}
	});

	it("naming what it waits for holds it, as before", async () => {
		const t = await setup();
		try {
			const design = await t.runningChild("1. Design and flag");
			const held = await t.tool({
				action: "create",
				title: "4. E2E",
				prompt: "Test it.",
				after: [design.id],
			});
			expect(held.status).toBe("waiting");
		} finally {
			await t.cleanup();
		}
	});

	it("needs nothing when no step is unfinished", async () => {
		const t = await setup();
		try {
			const first = await t.tool({
				action: "create",
				title: "1. Design",
				prompt: "Design it.",
			});
			expect(first.status).toBe("running");
		} finally {
			await t.cleanup();
		}
	});
});

describe("starting a step when the computer is short of memory", () => {
	it("says so to the orchestrator and, once, to the person", async () => {
		const t = await setup();
		try {
			const internals = t.server as unknown as {
				computerMemory: () => Promise<{ level: string; detail: string }>;
			};
			internals.computerMemory = async () => ({
				level: "critical",
				detail: "swap is 34.5 of 35.8 GB full",
			});
			const first = await t.tool({
				action: "create",
				title: "1. Design",
				prompt: "Design it.",
			});
			expect(first.status).toBe("running");
			expect(first.note).toMatch(
				/short of memory \(swap is 34\.5 of 35\.8 GB full\)/,
			);
			expect(first.note).toMatch(/pytest -n 2/);
			expect(first.note).toMatch(
				/never to run the whole suite in more than one step/,
			);
		} finally {
			await t.cleanup();
		}
	});

	it("adds nothing when memory is fine", async () => {
		const t = await setup();
		try {
			const internals = t.server as unknown as {
				computerMemory: () => Promise<{ level: string; detail: string }>;
			};
			internals.computerMemory = async () => ({ level: "ok", detail: "" });
			const first = await t.tool({
				action: "create",
				title: "1. Design",
				prompt: "Design it.",
			});
			expect(first.note).toBeUndefined();
		} finally {
			await t.cleanup();
		}
	});
});

describe("a step that stopped without doing its job", () => {
	/** A finished child whose last report ends with the given line. */
	const finishedChild = async (
		t: Awaited<ReturnType<typeof setup>>,
		title: string,
		report: string,
	) => {
		const child = await t.runningChild(title, report);
		await child.finish("completed");
		return child;
	};

	it("does not let what follows it start, and says why", async () => {
		const t = await setup();
		try {
			const stage = await finishedChild(
				t,
				"3. Docs and gate",
				"No gate run.\nResult: blocked: needs the Stage 2 branch and worktree path",
			);
			const held = await t.tool({
				action: "create",
				title: "5. Review",
				prompt: "Review the diff.",
				after: [stage.id],
			});
			await t.release();
			const latest = await t.sessions.get(held.chatId);
			expect(latest?.runs).toHaveLength(0);
			expect(latest?.contextMetadata.orchestrationBlocked).toMatch(
				/3\. Docs and gate \(reported blocked: needs the Stage 2 branch and worktree path\)/,
			);
		} finally {
			await t.cleanup();
		}
	});

	it("still starts what follows a step that says it is done, or says nothing", async () => {
		const t = await setup();
		try {
			const done = await finishedChild(t, "1. Build", "Built.\nResult: done");
			const silent = await finishedChild(t, "2. Test", "Tested, all green.");
			const next = await t.tool({
				action: "create",
				title: "3. Review",
				prompt: "Review.",
				after: [done.id, silent.id],
			});
			expect(next.status).toBe("running");
		} finally {
			await t.cleanup();
		}
	});

	it("is reported to the orchestrator as completed but short, with its outcome", async () => {
		const t = await setup();
		try {
			const stage = await finishedChild(
				t,
				"2. Wire call sites",
				"Most done.\nResult: partial: performance-analysis v2/v3 not wired",
			);
			const status = await t.tool({ action: "status", chatId: stage.id });
			expect(status[0].outcome).toEqual({
				kind: "partial",
				detail: "performance-analysis v2/v3 not wired",
			});
			const text = (
				t.server as unknown as { childStatusText(item: unknown): string }
			).childStatusText(await t.sessions.get(stage.id));
			expect(text).toBe(
				"completed, but reported partial: performance-analysis v2/v3 not wired",
			);
		} finally {
			await t.cleanup();
		}
	});

	it("every step is told how to end its report, to commit on its branch, and to stay bounded", async () => {
		const t = await setup();
		try {
			const prompt = t.server as unknown as {
				orchestrationChildPrompt(
					prompt: string,
					path: string,
					base: string | undefined,
				): string;
			};
			for (const base of ["abc123", undefined]) {
				const text = prompt.orchestrationChildPrompt.call(
					t.server,
					"Do it.",
					"/w",
					base,
				);
				expect(text).toMatch(/exactly one line: `Result: done`/);
				expect(text).toMatch(/Result: blocked: <what you need>/);
				expect(text).toMatch(/branch name and the commit SHA/);
				expect(text).toMatch(/about 100 tool calls/);
				expect(text).toMatch(/limited parallelism/);
				expect(text).toMatch(/cannot start sub-agents here/);
			}
		} finally {
			await t.cleanup();
		}
	});
});
