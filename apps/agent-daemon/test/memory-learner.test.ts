import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acceptEntry,
	readLearnedMemory,
	renderActiveLearned,
	updateLearnedMemory,
} from "@hitchquill/core/learned-memory";
import { describe, expect, it } from "vitest";
import {
	learnFromIdleSessions,
	type MemoryLearnerDeps,
} from "../src/memory-learner.js";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const OLD = "2026-12-02T10:00:00Z";

async function setup(enabled: boolean) {
	const directory = await mkdtemp(join(tmpdir(), "learner-"));
	const learnedPath = join(directory, "learned-memory.json");
	const handwrittenPath = join(directory, "MEMORY.md");
	await updateLearnedMemory((file) => {
		file.enabled = enabled;
	}, learnedPath);
	return { learnedPath, handwrittenPath };
}

function deps(
	paths: { learnedPath: string; handwrittenPath: string },
	overrides: Partial<MemoryLearnerDeps> & { replies?: string[] } = {},
): MemoryLearnerDeps & { calls: string[] } {
	const calls: string[] = [];
	const replies = overrides.replies ?? [
		'{"rules":[{"text":"Keep merge request descriptions short","scope":"personal"}]}',
	];
	return {
		...paths,
		workspace: "/repo",
		busy: new Set(),
		idleMs: 10 * 60_000,
		now: () => NOW,
		list: async () => [{ id: "s1", updatedAt: OLD }],
		load: async () => ({
			messages: [
				{ role: "user", content: "please keep MR descriptions short" },
				{ role: "assistant", content: "ok" },
				{ role: "user", content: "and no progress updates on Jira" },
			],
		}),
		generate: async (_instruction, prompt) => {
			calls.push(prompt);
			return {
				text: replies[Math.min(calls.length - 1, replies.length - 1)] ?? "",
			};
		},
		...overrides,
		calls,
	};
}

describe("memory learner", () => {
	it("does nothing, and sends nothing, while learning is off", async () => {
		const paths = await setup(false);
		const d = deps(paths);
		expect(await learnFromIdleSessions(d)).toBe(0);
		expect(d.calls).toHaveLength(0);
	});

	it("turns an idle chat into a pending suggestion that no prompt carries", async () => {
		const paths = await setup(true);
		const d = deps(paths);
		expect(await learnFromIdleSessions(d)).toBe(1);
		// The model saw only the person's own messages.
		expect(d.calls[0]).toContain("keep MR descriptions short");
		expect(d.calls[0]).not.toContain('"ok"');
		const file = await readLearnedMemory(paths.learnedPath);
		expect(file.entries[0]?.status).toBe("pending");
		expect(renderActiveLearned(file, "/repo")).toBeUndefined();
		// Accepting is what makes it reach a prompt.
		await updateLearnedMemory(
			(f) => acceptEntry(f, f.entries[0]?.id ?? ""),
			paths.learnedPath,
		);
		expect(
			renderActiveLearned(await readLearnedMemory(paths.learnedPath), "/repo"),
		).toContain("Keep merge request descriptions short");
	});

	it("reads a chat once until it changes", async () => {
		const paths = await setup(true);
		const d = deps(paths);
		await learnFromIdleSessions(d);
		await learnFromIdleSessions(d);
		expect(d.calls).toHaveLength(1);
		const again = deps(paths, {
			list: async () => [{ id: "s1", updatedAt: "2026-12-02T11:00:00Z" }],
		});
		await learnFromIdleSessions(again);
		expect(again.calls).toHaveLength(1);
	});

	it("skips running, recent, sub-agent, side and stale chats", async () => {
		const paths = await setup(true);
		const d = deps(paths, {
			busy: new Set(["running"]),
			list: async () => [
				{ id: "running", updatedAt: OLD },
				{ id: "recent", updatedAt: "2026-12-02T11:55:00Z" },
				{ id: "child", updatedAt: OLD, parentSessionId: "p" },
				{ id: "side", updatedAt: OLD, sideChat: true },
				{ id: "stale", updatedAt: "2026-10-01T00:00:00Z" },
			],
		});
		await learnFromIdleSessions(d);
		expect(d.calls).toHaveLength(0);
	});

	it("bounds model calls in one sweep", async () => {
		const paths = await setup(true);
		const d = deps(paths, {
			list: async () =>
				["a", "b", "c", "d", "e"].map((id) => ({ id, updatedAt: OLD })),
			replies: ['{"rules":[]}'],
		});
		await learnFromIdleSessions(d);
		expect(d.calls).toHaveLength(3);
	});

	it("does not suggest what the hand-written memory already says", async () => {
		const paths = await setup(true);
		await writeFile(
			paths.handwrittenPath,
			"# HitchQuill memory\n- Keep merge request descriptions short\n",
		);
		expect(await learnFromIdleSessions(deps(paths))).toBe(0);
	});

	it("tries again later when there is no model or the call fails", async () => {
		const paths = await setup(true);
		await learnFromIdleSessions(
			deps(paths, { generate: async () => undefined }),
		);
		await learnFromIdleSessions(
			deps(paths, {
				generate: async () => {
					throw new Error("offline");
				},
			}),
		);
		expect((await readLearnedMemory(paths.learnedPath)).processed).toEqual({});
		expect(await learnFromIdleSessions(deps(paths))).toBe(1);
	});

	it("drops a suggestion that holds a secret", async () => {
		const paths = await setup(true);
		const d = deps(paths, {
			replies: [
				'{"rules":[{"text":"Use token ghp_abcdefghijklmnopqrstuvwxyz0123 for pushes"}]}',
			],
		});
		expect(await learnFromIdleSessions(d)).toBe(0);
		expect((await readLearnedMemory(paths.learnedPath)).entries).toEqual([]);
	});
});
