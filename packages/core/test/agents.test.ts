import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DurableEventStore,
	resolveSubagentExecutionProfile,
	SubagentManager,
	subagentSandboxExecution,
} from "../src/index.js";

describe("durable event store", () => {
	it("deduplicates commands and replays verified streams from cursors", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-events-"));
		const store = new DurableEventStore(join(root, "events.json"));
		const first = await store.append("run-1", "command-1", [
			{ type: "created", payload: { value: 1 } },
			{ type: "updated", payload: { value: 2 } },
		]);
		const duplicate = await store.append("run-1", "command-1", [
			{ type: "ignored", payload: { value: 3 } },
		]);
		expect(duplicate.duplicate).toBe(true);
		expect(duplicate.events.map((event) => event.id)).toEqual(
			first.events.map((event) => event.id),
		);
		expect(await store.verify("run-1")).toEqual({ valid: true, sequence: 2 });
		const page = await store.read("run-1", 1);
		expect(page.events.map((event) => event.type)).toEqual(["updated"]);
		expect(page.gap).toBeNull();
	});

	it("uses verified snapshots during replay", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-snapshot-"));
		const store = new DurableEventStore(join(root, "events.json"));
		await store.append("counter", "one", [
			{ type: "add", payload: { amount: 1 } },
		]);
		await store.snapshot("counter", 1, 1);
		await store.append("counter", "two", [
			{ type: "add", payload: { amount: 2 } },
		]);
		const replayed = await store.replay(
			"counter",
			(state, event) =>
				state + Number((event.payload as { amount: number }).amount),
			0,
		);
		expect(replayed).toEqual({ state: 3, cursor: 2 });
	});

	it("pages a busy sub-agent stream without mixing other runs", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-event-pages-"));
		const store = new DurableEventStore(join(root, "events.json"));
		for (let index = 0; index < 6; index++) {
			await store.append("target", `target-${index}`, [
				{ type: "progress", payload: { index } },
			]);
			await store.append("other", `other-${index}`, [
				{ type: "progress", payload: { index } },
			]);
		}
		const first = await store.read("target", 0, 4);
		expect(first.events.map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
		expect(first.nextCursor).toBe(4);
		expect(first.hasMore).toBe(true);
		const second = await store.read("target", first.nextCursor, 4);
		expect(second.events.map((event) => event.sequence)).toEqual([5, 6]);
		expect(second.hasMore).toBe(false);
	});
});

describe("subagents", () => {
	it("stops a child after inactivity and preserves an actionable failure", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-idle-child-"));
		const manager = new SubagentManager(
			new DurableEventStore(join(root, "events.json")),
			async ({ signal }) =>
				new Promise<never>((_, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				}),
			{ idleTimeoutMs: 25 },
		);
		const { run } = await manager.start({
			commandId: "idle-child",
			parentRunId: "parent",
			definitionId: "explore",
			objective: "wait forever",
			mode: "foreground",
		});
		expect(run.status).toBe("failed");
		expect(run.error).toContain("made no progress for 25 ms");
	});

	it("does not mistake a late response for success after the idle watchdog fired", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-late-idle-child-"));
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const manager = new SubagentManager(
			new DurableEventStore(join(root, "events.json")),
			async () => {
				await gate;
				return { result: "late success", tokensUsed: 0 };
			},
			{ idleTimeoutMs: 20 },
		);
		const started = await manager.start({
			commandId: "late-child",
			parentRunId: "parent",
			definitionId: "explore",
			objective: "ignore cancellation",
			mode: "background",
		});
		await new Promise((resolve) => setTimeout(resolve, 35));
		expect(manager.isUnresponsive(started.run.id, 0)).toBe(true);
		release();
		for (let attempt = 0; attempt < 20; attempt++) {
			if ((await manager.get(started.run.id)).status === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect((await manager.get(started.run.id)).status).toBe("failed");
	});

	it("resets the inactivity deadline when the provider sends a heartbeat", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-active-child-"));
		const manager = new SubagentManager(
			new DurableEventStore(join(root, "events.json")),
			async ({ heartbeat }) => {
				// The work takes longer in all (4 x 150ms) than the idle limit
				// (400ms), so it only completes if each heartbeat resets the
				// deadline; each gap leaves 250ms for a loaded CI machine's timer
				// jitter (40ms gaps against a 100ms limit failed there).
				for (let index = 0; index < 4; index++) {
					await new Promise((resolve) => setTimeout(resolve, 150));
					heartbeat();
				}
				return { result: "still progressing", tokensUsed: 0 };
			},
			{ idleTimeoutMs: 400 },
		);
		const { run } = await manager.start({
			commandId: "active-child",
			parentRunId: "parent",
			definitionId: "explore",
			objective: "keep working",
			mode: "foreground",
		});
		expect(run.status).toBe("completed");
	});

	it("runs foreground and background agents with scoped tools and evidence", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-agents-"));
		const store = new DurableEventStore(join(root, "events.json"));
		const manager = new SubagentManager(store, async ({ report, run }) => {
			await report({
				type: "evidence",
				message: "repository inspected",
				criterion: "inspection",
			});
			return { result: `done:${run.objective}`, tokensUsed: 10 };
		});
		const started = await manager.start({
			commandId: "start-1",
			parentRunId: "parent",
			definitionId: "explore",
			objective: "inspect",
			mode: "foreground",
			tools: ["read"],
		});
		expect(started.run.status).toBe("completed");
		expect(started.run.evidence).toEqual([
			{ criterion: "inspection", artifact: "repository inspected" },
		]);
		expect(await manager.list("parent")).toHaveLength(1);
		const duplicate = await manager.start({
			commandId: "start-1",
			parentRunId: "parent",
			definitionId: "explore",
			objective: "inspect",
			mode: "foreground",
		});
		expect(duplicate.duplicate).toBe(true);
	});

	it("rejects scope escalation for read-only custom agents", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-agents-"));
		const manager = new SubagentManager(
			new DurableEventStore(join(root, "events.json")),
			async () => ({ result: "", tokensUsed: 0 }),
		);
		expect(() =>
			manager.register({
				id: "unsafe",
				name: "Unsafe",
				kind: "custom",
				instructions: "",
				tools: ["write"],
				readOnly: true,
				maxTokens: 1,
				maxRuntimeMs: 1,
			}),
		).toThrow("read-only");
		expect(() =>
			manager.register({
				id: "fake-read-only",
				name: "Fake read only",
				kind: "custom",
				instructions: "",
				tools: ["read", "process"],
				readOnly: true,
				executionProfile: "writable",
				maxTokens: 1,
				maxRuntimeMs: 1,
			}),
		).toThrow("writable execution profile");
	});

	it("separates strict read-only children from controlled verifiers", () => {
		const manager = new SubagentManager(
			new DurableEventStore(
				join(tmpdir(), `hitchquill-agents-${Date.now()}.json`),
			),
			async () => ({ result: "", tokensUsed: 0 }),
		);
		const explore = manager
			.listDefinitions()
			.find((item) => item.id === "explore");
		const verifier = manager
			.listDefinitions()
			.find((item) => item.id === "verifier");
		const generalPurpose = manager
			.listDefinitions()
			.find((item) => item.id === "general-purpose");
		expect(generalPurpose?.maxRuntimeMs).toBe(60 * 60_000);
		expect(explore && resolveSubagentExecutionProfile(explore)).toBe(
			"read-only",
		);
		expect(explore && subagentSandboxExecution(explore)).toEqual({
			profile: "read-only",
		});
		expect(verifier && resolveSubagentExecutionProfile(verifier)).toBe(
			"verifier",
		);
		expect(verifier && subagentSandboxExecution(verifier, ["build"])).toEqual({
			profile: "verifier",
			writablePaths: ["build"],
		});
	});

	it("resolves a run orphaned by an ungraceful daemon exit to interrupted", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-agents-"));
		const eventsPath = join(root, "events.json");
		// Simulate the daemon process dying mid-run: the executor never
		// resolves, so no terminal event is ever appended for this run — same
		// as an app crash killing the process outright.
		const stuckManager = new SubagentManager(
			new DurableEventStore(eventsPath),
			() => new Promise(() => {}),
		);
		const { run } = await stuckManager.start({
			commandId: "start-1",
			parentRunId: "parent",
			definitionId: "explore",
			objective: "inspect",
			mode: "background",
		});
		// mode "background" doesn't await execute() at all -- it fires and
		// forgets, so both the run's move to "running" and its being added to
		// the subagent index (which list()/recoverInterrupted() rely on to
		// even find it) happen on a later tick. Wait for that to land before
		// simulating the restart, or recoverInterrupted() below would just
		// find nothing yet.
		let current = run;
		for (let i = 0; i < 50 && current.status !== "running"; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			current = await stuckManager.get(run.id);
		}
		expect(current.status).toBe("running");

		// A fresh daemon restart: new SubagentManager instance over the same
		// durable event log, with recoverInterrupted() run the way the daemon
		// runs it on startup.
		const restartedManager = new SubagentManager(
			new DurableEventStore(eventsPath),
			async () => ({ result: "", tokensUsed: 0 }),
		);
		const recovered = await restartedManager.recoverInterrupted();
		expect(recovered).toBe(1);
		const reloaded = await restartedManager.get(run.id);
		expect(reloaded.status).toBe("interrupted");
		expect(reloaded.error).toMatch(/daemon restarted/i);

		// Idempotent: nothing left to recover on a second pass.
		expect(await restartedManager.recoverInterrupted()).toBe(0);
	});
});
