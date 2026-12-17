import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

describe("idle compaction", () => {
	it("compacts only large, idle, quiet conversations, once per idle period", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-idle-compact-"));
		const store = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			store,
			{ workspaceRoot: root },
		);
		const compact = vi.fn(async () => ({}));
		(server as unknown as { compactSession: unknown }).compactSession = compact;
		for (let index = 0; index < 6; index++)
			await store.addMessage("big", {
				role: index % 2 ? "assistant" : "user",
				content: `${index} ${"z".repeat(2_000)}`,
			});
		await store.addMessage("small", { role: "user", content: "hi" });

		// Not idle long enough: nothing happens.
		expect(await server.compactIdleSessions(60 * 60_000, 1_000)).toBe(0);
		// Idle (0ms threshold here), but only the large one is over the size.
		expect(await server.compactIdleSessions(0, 1_000)).toBe(1);
		expect(compact).toHaveBeenCalledTimes(1);
		expect(compact.mock.calls[0]?.[0]).toBe("big");
		// The same idle period is not compacted twice.
		expect(await server.compactIdleSessions(0, 1_000)).toBe(0);
		await server.shutdown();
	});
});

describe("sub-agent stagger", () => {
	it("lets the first sibling go at once and holds the rest for the cache gap", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-stagger-"));
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		const waits: number[] = [];
		vi.useFakeTimers();
		try {
			const timeline = { at: 1_000_000 };
			const clock = () => timeline.at;
			const first = Date.now();
			await server.staggerSibling("parent", undefined, clock);
			// Second sibling, 100ms later: it has to wait out the rest of the gap.
			timeline.at += 100;
			const second = server.staggerSibling("parent", undefined, clock);
			let done = false;
			void second.then(() => {
				done = true;
				waits.push(Date.now() - first);
			});
			await vi.advanceTimersByTimeAsync(1_000);
			expect(done).toBe(false);
			await vi.advanceTimersByTimeAsync(500);
			expect(done).toBe(true);
			// A different parent is its own wave.
			await server.staggerSibling("other", undefined, clock);
			// Long after the gap, nobody waits.
			timeline.at += 5_000;
			await server.staggerSibling("parent", undefined, clock);
		} finally {
			vi.useRealTimers();
			await server.shutdown();
		}
	});
});
