import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	deterministicTaskId,
	summarizeTaskResult,
	TaskGraphScheduler,
	type TaskSpawnInput,
} from "../src/task-scheduler.js";

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 17);

function input(
	commandId: string,
	overrides: Partial<TaskSpawnInput> = {},
): TaskSpawnInput {
	return {
		commandId,
		parentRunId: "parent",
		sessionId: "session",
		description: commandId,
		subagentType: "explore",
		definitionId: "explore",
		prompt: `run ${commandId}`,
		runInBackground: true,
		...overrides,
	};
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("timed out waiting for scheduler state");
}

describe("TaskGraphScheduler", () => {
	describe("persisting without encryption", () => {
		const register = (scheduler: TaskGraphScheduler, name: string) =>
			scheduler.register(input(name));

		it("keeps tasks as plain JSON with no key, and restores them", async () => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-scheduler-plain-"));
			const path = join(root, "tasks.json");
			const scheduler = new TaskGraphScheduler({
				persistencePath: path,
				encryptWrites: false,
				spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
			});
			const task = register(scheduler, "plain-task");
			await waitFor(() => scheduler.get(task.taskId)?.status === "running");
			await scheduler.flush();
			const text = await readFile(path, "utf8");
			expect(JSON.parse(text).version).toBe(1);
			expect(text).toContain("plain-task");
			expect(text).not.toContain("hitchquill-encrypted-task-scheduler-store");

			const restored = new TaskGraphScheduler({
				persistencePath: path,
				encryptWrites: false,
				spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
			});
			await restored.ready();
			expect(restored.get(task.taskId)).toBeDefined();
		});

		it("also writes plain JSON when a key is given", async () => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-scheduler-plain-"));
			const path = join(root, "tasks.json");
			const scheduler = new TaskGraphScheduler({
				persistencePath: path,
				encryptionKey: TEST_ENCRYPTION_KEY,
				encryptWrites: false,
				spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
			});
			const task = register(scheduler, "keyed-plain");
			await waitFor(() => scheduler.get(task.taskId)?.status === "running");
			await scheduler.flush();
			expect(await readFile(path, "utf8")).toContain("keyed-plain");
		});

		it("reads a file an earlier version encrypted and rewrites it as plain JSON", async () => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-scheduler-plain-"));
			const path = join(root, "tasks.json");
			const encrypted = new TaskGraphScheduler({
				persistencePath: path,
				encryptionKey: TEST_ENCRYPTION_KEY,
				spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
			});
			const task = register(encrypted, "legacy-task");
			await waitFor(() => encrypted.get(task.taskId)?.status === "running");
			await encrypted.flush();
			expect(await readFile(path, "utf8")).toContain(
				"hitchquill-encrypted-task-scheduler-store",
			);

			const plain = new TaskGraphScheduler({
				persistencePath: path,
				encryptionKey: TEST_ENCRYPTION_KEY,
				encryptWrites: false,
				spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
			});
			await plain.ready();
			expect(plain.get(task.taskId)).toBeDefined();
			const text = await readFile(path, "utf8");
			expect(text).not.toContain("hitchquill-encrypted-task-scheduler-store");
			expect(text).toContain("legacy-task");
		});

		it("sets aside an encrypted file it cannot read, and starts empty instead of stalling", async () => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-scheduler-plain-"));
			const path = join(root, "tasks.json");
			const encrypted = new TaskGraphScheduler({
				persistencePath: path,
				encryptionKey: TEST_ENCRYPTION_KEY,
				spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
			});
			const task = register(encrypted, "needs-key");
			await waitFor(() => encrypted.get(task.taskId)?.status === "running");
			await encrypted.flush();
			const before = await readFile(path, "utf8");

			for (const encryptionKey of [undefined, Buffer.alloc(32, 99)]) {
				const reopened = new TaskGraphScheduler({
					persistencePath: path,
					encryptionKey,
					encryptWrites: false,
					spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
				});
				await reopened.ready();
				// New work starts at once: the unreadable file no longer blocks it.
				const next = register(
					reopened,
					`after-${encryptionKey ? "wrong" : "no"}-key`,
				);
				await waitFor(() => reopened.get(next.taskId)?.status === "running");
				await reopened.flush();
			}
			const aside = (await readdir(root)).filter((name) =>
				name.startsWith("tasks.json.unreadable-"),
			);
			expect(aside.length).toBeGreaterThanOrEqual(1);
			expect(await readFile(join(root, aside[0] as string), "utf8")).toBe(
				before,
			);
		});
	});

	describe("a task that runs until it is done", () => {
		/** A spawn handler whose foreground tasks stay open until released. */
		function blockingSpawn() {
			const started: string[] = [];
			const release = new Map<string, (result: string) => void>();
			const spawn = async ({
				taskId,
				commandId,
				runInBackground,
			}: TaskSpawnInput & { taskId: string }) => {
				started.push(commandId);
				if (runInBackground) return { subagentRunId: `child-${taskId}` };
				const result = await new Promise<string>((resolve) =>
					release.set(commandId, resolve),
				);
				return { subagentRunId: `child-${taskId}`, result };
			};
			return { started, release, spawn };
		}

		it("does not hold up the tasks queued behind it", async () => {
			const { started, spawn } = blockingSpawn();
			const scheduler = new TaskGraphScheduler({ spawn });
			scheduler.register(input("a", { runInBackground: false }));
			await waitFor(() => started.includes("a"));
			// A second foreground task, and a background one from another chat.
			scheduler.register(input("b", { runInBackground: false }));
			scheduler.register(
				input("c", { parentRunId: "other", sessionId: "other" }),
			);
			await waitFor(() => started.includes("b") && started.includes("c"));
			expect(started).toEqual(["a", "b", "c"]);
		});

		it("still completes with its result when it finishes", async () => {
			const { started, release, spawn } = blockingSpawn();
			const scheduler = new TaskGraphScheduler({ spawn });
			const task = scheduler.register(input("a", { runInBackground: false }));
			await waitFor(() => started.includes("a"));
			release.get("a")?.("all done");
			await waitFor(() => scheduler.get(task.taskId)?.status === "completed");
			expect(scheduler.get(task.taskId)?.result).toBe("all done");
		});

		it("fails the task when starting it throws, and keeps going", async () => {
			const started: string[] = [];
			const scheduler = new TaskGraphScheduler({
				spawn: async ({ taskId, commandId }) => {
					started.push(commandId);
					if (commandId === "bad") throw new Error("no worktree");
					return { subagentRunId: `child-${taskId}` };
				},
			});
			const bad = scheduler.register(input("bad", { runInBackground: false }));
			const good = scheduler.register(input("good"));
			await waitFor(() => scheduler.get(bad.taskId)?.status === "failed");
			await waitFor(() => scheduler.get(good.taskId)?.status === "running");
			expect(scheduler.get(bad.taskId)?.error).toBe("no worktree");
		});

		it("still respects the concurrency limit", async () => {
			const { started, release, spawn } = blockingSpawn();
			const scheduler = new TaskGraphScheduler({ maxConcurrency: 1, spawn });
			const a = scheduler.register(input("a", { runInBackground: false }));
			const b = scheduler.register(input("b", { runInBackground: false }));
			await waitFor(() => started.includes("a"));
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(started).toEqual(["a"]);
			expect(scheduler.get(b.taskId)?.status).toBe("queued");
			release.get("a")?.("one");
			await waitFor(() => scheduler.get(a.taskId)?.status === "completed");
			await waitFor(() => started.includes("b"));
			release.get("b")?.("two");
			await waitFor(() => scheduler.get(b.taskId)?.status === "completed");
		});
	});

	it("settles a cancelled task even when child cancellation is slow", async () => {
		const events: string[] = [];
		const scheduler = new TaskGraphScheduler({
			maxConcurrency: 1,
			spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
			cancelSubagent: async () => new Promise<boolean>(() => undefined),
			emit: (_sessionId, _runId, event) => {
				if (event.type === "failed") events.push(event.taskId);
			},
		});
		const first = scheduler.register(input("slow-cancel"));
		expect(first.runInBackground).toBe(true);
		await waitFor(() => scheduler.get(first.taskId)?.status === "running");
		const second = scheduler.register(input("next"));
		await expect(scheduler.cancel(first.taskId)).resolves.toBe(true);
		expect(scheduler.get(first.taskId)?.status).toBe("cancelled");
		expect(scheduler.get(first.taskId)?.error).toBe("cancelled");
		expect(events).toContain(first.taskId);
		await waitFor(() => scheduler.get(second.taskId)?.status === "running");
	});

	it("stamps the task title on every event so a late-joining chat can name the card", async () => {
		const events: { type: string; title?: string }[] = [];
		const scheduler = new TaskGraphScheduler({
			spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
			cancelSubagent: async () => true,
			emit: (_sessionId, _runId, event) => {
				events.push(event);
			},
		});
		const task = scheduler.register(input("titled"));
		await waitFor(() => scheduler.get(task.taskId)?.status === "running");
		await scheduler.cancel(task.taskId);
		const titles = events.map((event) => event.title);
		expect(events.length).toBeGreaterThan(1);
		expect(titles.every((title) => title === task.description)).toBe(true);
	});

	it("starts a task even when its state cannot be persisted", async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "hitchquill-scheduler-bad-"),
		);
		const path = join(directory, "tasks.json");
		const scheduler = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
		});
		await scheduler.ready();
		// From here every write fails: the store file has become a directory.
		await mkdir(path);
		const task = scheduler.register(input("unpersisted"));
		await waitFor(() => scheduler.get(task.taskId)?.status === "running");
		await expect(scheduler.flush()).rejects.toThrow();
	});

	it("uses deterministic task ids and respects concurrency", async () => {
		const spawned: string[] = [];
		let running = 0;
		let maxRunning = 0;
		const scheduler = new TaskGraphScheduler({
			maxConcurrency: 2,
			spawn: async (input) => {
				spawned.push(input.taskId);
				running++;
				maxRunning = Math.max(maxRunning, running);
				await new Promise((resolve) => setTimeout(resolve, 20));
				running--;
				return { subagentRunId: `sub-${input.taskId}`, result: "done" };
			},
		});
		scheduler.register({
			commandId: "a",
			parentRunId: "parent",
			sessionId: "session",
			description: "first",
			subagentType: "explore",
			definitionId: "explore",
			prompt: "one",
			runInBackground: false,
		});
		scheduler.register({
			commandId: "b",
			parentRunId: "parent",
			sessionId: "session",
			description: "second",
			subagentType: "explore",
			definitionId: "explore",
			prompt: "two",
			runInBackground: false,
		});
		scheduler.register({
			commandId: "c",
			parentRunId: "parent",
			sessionId: "session",
			description: "third",
			subagentType: "explore",
			definitionId: "explore",
			prompt: "three",
			runInBackground: false,
		});
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(spawned).toHaveLength(3);
		expect(maxRunning).toBeLessThanOrEqual(2);
		expect(deterministicTaskId("parent", "a")).toBe(
			deterministicTaskId("parent", "a"),
		);
		expect(scheduler.list("parent")).toHaveLength(3);
	});

	it("summarizes long task output", () => {
		const summary = summarizeTaskResult("x".repeat(5_000), 100);
		expect(summary.length).toBeLessThan(300);
		expect(summary).toMatch(/Truncated/);
	});

	it("persists identity, child mapping, worktree metadata, and completed output", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-persistence-"));
		const path = join(root, "tasks.json");
		const scheduler = new TaskGraphScheduler({
			persistencePath: path,
			retentionDays: 0,
			encryptionKey: TEST_ENCRYPTION_KEY,
			spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
		});
		await scheduler.ready();
		const registered = scheduler.register(
			input("durable", {
				worktreePath: "/tmp/worktree",
				worktreeBaseCommit: "abc123",
			}),
		);
		await waitFor(() => scheduler.get(registered.taskId)?.status === "running");
		await scheduler.completeTask(registered.taskId, "durable output");
		await scheduler.flush();

		const restarted = new TaskGraphScheduler({
			persistencePath: path,
			retentionDays: 0,
			encryptionKey: TEST_ENCRYPTION_KEY,
			spawn: async () => {
				throw new Error("completed tasks must not respawn");
			},
		});
		await restarted.ready();
		expect(restarted.get(registered.taskId)).toMatchObject({
			taskId: deterministicTaskId("parent", "durable"),
			status: "completed",
			subagentRunId: `child-${registered.taskId}`,
			result: "durable output",
			worktreePath: "/tmp/worktree",
			worktreeBaseCommit: "abc123",
			archivedAt: expect.any(String),
		});
		const disk = await readFile(path, "utf8");
		expect(disk).toContain("hitchquill-encrypted-task-scheduler-store");
		expect(disk).not.toContain("run durable");
		expect(disk).not.toContain("durable output");
		const stored = JSON.parse(disk) as {
			version: number;
			ciphertext: string;
		};
		expect(stored.version).toBe(1);
		expect(stored.ciphertext).toEqual(expect.any(String));
	});

	it("resumes queued dependency graphs after restart", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-queue-"));
		const path = join(root, "tasks.json");
		const dormant = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			maxConcurrency: 0,
			spawn: async () => {
				throw new Error("dormant scheduler must not spawn");
			},
		});
		await dormant.ready();
		const first = dormant.register(input("first", { runInBackground: false }));
		const second = dormant.register(
			input("second", {
				runInBackground: false,
				dependsOn: [first.taskId],
			}),
		);
		await dormant.flush();

		const spawned: string[] = [];
		const restarted = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			maxConcurrency: 1,
			spawn: async ({ taskId }) => {
				spawned.push(taskId);
				return { subagentRunId: `child-${taskId}`, result: "done" };
			},
		});
		await restarted.ready();
		await waitFor(() => restarted.get(second.taskId)?.status === "completed");
		expect(spawned).toEqual([first.taskId, second.taskId]);
	});

	it("interrupts unverifiable in-flight tasks and explicitly fails dependents", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-recovery-"));
		const path = join(root, "tasks.json");
		const original = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
		});
		await original.ready();
		const running = original.register(input("running"));
		await waitFor(() => original.get(running.taskId)?.status === "running");
		const dependent = original.register(
			input("dependent", { dependsOn: [running.taskId] }),
		);
		await original.flush();

		const restarted = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			recoverSubagent: async () => ({ status: "running" }),
			spawn: async ({ taskId }) => ({
				subagentRunId: `retried-${taskId}`,
			}),
		});
		await restarted.ready();
		expect(restarted.get(running.taskId)).toMatchObject({
			status: "interrupted",
			recovery: {
				status: "interrupted",
				actions: ["retry", "cancel", "inspect-child-run"],
			},
		});
		expect(restarted.get(dependent.taskId)).toMatchObject({
			status: "failed",
			recovery: { status: "blocked" },
		});
		expect(await restarted.retry(running.taskId)).toBe(true);
		await waitFor(() => restarted.get(running.taskId)?.status === "running");
		expect(restarted.get(running.taskId)?.subagentRunId).toBe(
			`retried-${running.taskId}`,
		);
	});

	it("reconciles a durably completed child instead of interrupting it", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-reconcile-"));
		const path = join(root, "tasks.json");
		const original = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			spawn: async () => ({ subagentRunId: "durable-child" }),
		});
		await original.ready();
		const task = original.register(input("reconcile"));
		await waitFor(() => original.get(task.taskId)?.status === "running");
		await original.flush();

		const restarted = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			recoverSubagent: async () => ({
				status: "completed",
				result: "recovered child output",
			}),
			spawn: async () => {
				throw new Error("reconciled task must not respawn");
			},
		});
		await restarted.ready();
		expect(restarted.get(task.taskId)).toMatchObject({
			status: "completed",
			result: "recovered child output",
			subagentRunId: "durable-child",
		});
	});

	it("classifies missing and mismatched keys without modifying encrypted data", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-key-error-"));
		const path = join(root, "tasks.json");
		expect(
			() =>
				new TaskGraphScheduler({
					persistencePath: path,
					encryptionKey: "",
					spawn: async () => ({ subagentRunId: "never" }),
				}),
		).toThrow(
			expect.objectContaining({
				code: "TASK_SCHEDULER_ENCRYPTION_KEY_INVALID",
			}),
		);
		const original = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			spawn: async ({ taskId }) => ({ subagentRunId: `child-${taskId}` }),
		});
		await original.ready();
		const task = original.register(input("secret-prompt"));
		await waitFor(() => original.get(task.taskId)?.status === "running");
		await original.flush();
		const disk = await readFile(path, "utf8");

		const missingKey = new TaskGraphScheduler({
			persistencePath: path,
			spawn: async () => ({ subagentRunId: "never" }),
		});
		await expect(missingKey.ready()).rejects.toMatchObject({
			code: "TASK_SCHEDULER_ENCRYPTION_KEY_MISSING",
		});
		expect(await readFile(path, "utf8")).toBe(disk);

		const wrongKey = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: Buffer.alloc(32, 99),
			spawn: async () => ({ subagentRunId: "never" }),
		});
		await expect(wrongKey.ready()).rejects.toMatchObject({
			code: "TASK_SCHEDULER_ENCRYPTION_KEY_MISMATCH",
		});
		expect(await readFile(path, "utf8")).toBe(disk);

		const envelope = JSON.parse(disk) as { ciphertext: string };
		envelope.ciphertext = `${envelope.ciphertext.startsWith("A") ? "B" : "A"}${envelope.ciphertext.slice(1)}`;
		const tampered = JSON.stringify(envelope, null, 2);
		await writeFile(path, tampered, "utf8");
		const invalidStore = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			spawn: async () => ({ subagentRunId: "never" }),
		});
		await expect(invalidStore.ready()).rejects.toMatchObject({
			code: "TASK_SCHEDULER_ENCRYPTED_STORE_INVALID",
		});
		expect(await readFile(path, "utf8")).toBe(tampered);
	});

	it("atomically migrates a plaintext v1 scheduler store", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-migration-"));
		const path = join(root, "tasks.json");
		const spawnInput = input("legacy", {
			prompt: "legacy sensitive prompt",
			worktreePath: "/tmp/legacy-worktree",
			worktreeBaseCommit: "legacy-base",
		});
		const taskId = deterministicTaskId(
			spawnInput.parentRunId,
			spawnInput.commandId,
		);
		const now = new Date().toISOString();
		await writeFile(
			path,
			JSON.stringify({
				version: 1,
				nextSequence: 2,
				events: [
					{
						sequence: 1,
						type: "task.registered",
						taskId,
						recordedAt: now,
						record: {
							task: {
								taskId,
								commandId: spawnInput.commandId,
								parentRunId: spawnInput.parentRunId,
								sessionId: spawnInput.sessionId,
								description: spawnInput.description,
								subagentType: spawnInput.subagentType,
								definitionId: spawnInput.definitionId,
								status: "completed",
								result: "legacy result",
								worktreePath: spawnInput.worktreePath,
								worktreeBaseCommit: spawnInput.worktreeBaseCommit,
								createdAt: now,
								updatedAt: now,
							},
							spawnInput,
						},
					},
				],
				archive: [],
			}),
			"utf8",
		);

		const migrated = new TaskGraphScheduler({
			persistencePath: path,
			encryptionKey: TEST_ENCRYPTION_KEY,
			spawn: async () => {
				throw new Error("completed migrated task must not spawn");
			},
		});
		await migrated.ready();
		expect(migrated.get(taskId)).toMatchObject({
			status: "completed",
			result: "legacy result",
			worktreePath: "/tmp/legacy-worktree",
		});
		const disk = await readFile(path, "utf8");
		expect(disk).toContain("hitchquill-encrypted-task-scheduler-store");
		expect(disk).not.toContain("legacy sensitive prompt");
		expect(disk).not.toContain("legacy result");
	});
});

describe("summarizeTaskResult for structured reports", () => {
	it("keeps the conclusion and every section within its share", () => {
		const evidence = Array.from({ length: 300 }, (_, i) => `- trace ${i}`).join(
			"\n",
		);
		const report = [
			"## Conclusion",
			"No caller bypasses the lock.",
			"## Evidence",
			evidence,
			"## Files changed",
			"- src/a.py",
			"## Checks run",
			"- pytest tests/api: 12 passed",
		].join("\n");
		const summary = summarizeTaskResult(report, 1_000);
		expect(summary).toContain("No caller bypasses the lock.");
		expect(summary).toContain("src/a.py");
		expect(summary).toContain("12 passed");
		expect(summary).toMatch(/more line/);
		expect(summary.length).toBeLessThan(2_000);
		// Idempotent once short: summarizing a summary changes nothing.
		expect(summarizeTaskResult(summary, 4_000)).toBe(summary);
	});

	it("keeps the start and the end of an unstructured report", () => {
		const text = `START ${"x".repeat(6_000)} END-FINDING`;
		const summary = summarizeTaskResult(text, 1_000);
		expect(summary).toContain("START");
		expect(summary).toContain("END-FINDING");
		expect(summary).toMatch(/Truncated/);
	});
});
