import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acceptEntry,
	CONDENSE_INSTRUCTION,
	readLearnedMemory,
	renderActiveLearned,
	updateLearnedMemory,
} from "@hitchquill/core/learned-memory";
import { describe, expect, it } from "vitest";
import {
	condenseCandidates,
	learnFromIdleSessions,
	type MemoryLearnerDeps,
} from "../src/memory-learner.js";
import { SessionStore } from "../src/session-store.js";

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
	overrides: Partial<MemoryLearnerDeps> & {
		replies?: string[];
		/** The condensing call's answer; none keeps today's text. */
		condensed?: string;
	} = {},
): MemoryLearnerDeps & { calls: string[]; condenseCalls: string[] } {
	const calls: string[] = [];
	const condenseCalls: string[] = [];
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
		generate: async (instruction, prompt) => {
			if (instruction === CONDENSE_INSTRUCTION) {
				condenseCalls.push(prompt);
				return overrides.condensed === undefined
					? undefined
					: { text: overrides.condensed };
			}
			calls.push(prompt);
			return {
				text: replies[Math.min(calls.length - 1, replies.length - 1)] ?? "",
			};
		},
		...overrides,
		calls,
		condenseCalls,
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

	it("does not read a chat again because it recorded what reading it cost", async () => {
		const paths = await setup(true);
		const root = await mkdtemp(join(tmpdir(), "learner-store-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await store.beginRun("atlas", "run-1", "please keep MR descriptions short");
		await store.addMessage("atlas", {
			role: "user",
			content: "and no progress updates on the Atlas tickets",
			runId: "run-1",
		});
		await store.updateRun("atlas", "run-1", "completed");
		const idle = Date.parse((await store.get("atlas"))?.updatedAt ?? "");
		let now = idle + 20 * 60_000;
		const d = deps(paths, {
			now: () => now,
			list: async () => await store.list({ rootOnly: true }),
			load: async (id) => {
				const session = await store.get(id);
				return session
					? { messages: session.messages, lastRunId: session.runs.at(-1)?.id }
					: undefined;
			},
			generate: async (instruction, prompt) => {
				if (instruction === CONDENSE_INSTRUCTION) return undefined;
				d.calls.push(prompt);
				return {
					text: '{"rules":[]}',
					usage: { inputTokens: 2_000, outputTokens: 500, modelCalls: 1 },
				};
			},
			// What the daemon does with the usage of a learner call.
			recordUsage: async (sessionId, runId, usage) => {
				await store.recordAuxiliaryRunUsage(
					sessionId,
					runId,
					"memory-learn",
					usage as Parameters<SessionStore["recordAuxiliaryRunUsage"]>[3],
					{ background: true },
				);
			},
		});
		await learnFromIdleSessions(d);
		expect(d.calls).toHaveLength(1);
		// Recording the usage used to make the chat look changed, so every later
		// sweep (one every few minutes) read it again and recorded more.
		for (let sweep = 0; sweep < 3; sweep++) {
			now += 20 * 60_000;
			await learnFromIdleSessions(d);
		}
		expect(d.calls).toHaveLength(1);
		const session = await store.get("atlas");
		expect(Date.parse(session?.updatedAt ?? "")).toBe(idle);
		expect(session?.runs[0]?.auxiliaryUsages).toHaveLength(1);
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

	it("shows each suggestion as the model's short line, before anyone sees it", async () => {
		const paths = await setup(true);
		const d = deps(paths, {
			replies: [
				'{"rules":[{"text":"When you write a merge request description for me, please keep it brief and to the point, without long summaries","scope":"personal"}]}',
			],
			condensed:
				'{"rules":[{"i":0,"text":"Keep merge request descriptions short"}]}',
		});
		expect(await learnFromIdleSessions(d)).toBe(1);
		// The condensing call saw only the candidate, already filtered.
		expect(d.condenseCalls[0]).toContain("merge request description");
		const file = await readLearnedMemory(paths.learnedPath);
		expect(file.entries[0]).toMatchObject({
			text: "Keep merge request descriptions short",
			status: "pending",
		});
		// Still nothing used until it is accepted.
		expect(renderActiveLearned(file, "/repo")).toBeUndefined();
	});

	it("drops a candidate the model says repeats a rule already kept", async () => {
		const paths = await setup(true);
		await updateLearnedMemory((file) => {
			file.entries.push({
				id: "known1",
				text: "Write commit messages in the imperative",
				scope: "personal",
				status: "active",
				sources: [],
				observations: 1,
				createdAt: OLD,
				updatedAt: OLD,
			});
		}, paths.learnedPath);
		const d = deps(paths, {
			replies: [
				'{"rules":[{"text":"Use imperative mood for every commit message","scope":"personal"}]}',
			],
			condensed: '{"rules":[{"i":0,"same":true}]}',
		});
		expect(await learnFromIdleSessions(d)).toBe(0);
		expect(d.condenseCalls[0]).toContain(
			"Write commit messages in the imperative",
		);
	});
});

describe("condensing candidates", () => {
	const long = {
		text: "Please always keep merge request descriptions short and to the point",
		scope: "personal" as const,
	};

	it("keeps today's text with no model, a failed call, a slow one or nonsense", async () => {
		expect(
			(await condenseCandidates([long], [], async () => undefined)).candidates,
		).toEqual([long]);
		expect(
			(
				await condenseCandidates([long], [], async () => {
					throw new Error("down");
				})
			).candidates,
		).toEqual([long]);
		expect(
			(
				await condenseCandidates(
					[long],
					[],
					() => new Promise(() => undefined),
					20,
				)
			).candidates,
		).toEqual([long]);
		expect(
			(await condenseCandidates([long], [], async () => ({ text: "nope" })))
				.candidates,
		).toEqual([long]);
	});

	it("runs the model's answer through the privacy filter again", async () => {
		const answer = {
			text: '{"rules":[{"i":0,"text":"Email reviews to alice@example.com"}]}',
		};
		expect(
			(await condenseCandidates([long], [], async () => answer)).candidates,
		).toEqual([long]);
		const secret = {
			text: '{"rules":[{"i":0,"text":"Use token: ghp_abcdefghijklmnopqrstuvwxyz123456"}]}',
		};
		expect(
			(await condenseCandidates([long], [], async () => secret)).candidates,
		).toEqual([long]);
	});

	it("keeps one of two candidates that end up saying the same", async () => {
		const other = {
			text: "Keep the descriptions of merge requests short please",
			scope: "personal" as const,
		};
		const answer = {
			text: '{"rules":[{"i":0,"text":"Keep merge request descriptions short"},{"i":1,"text":"Keep merge request descriptions short"}]}',
		};
		expect(
			(await condenseCandidates([long, other], [], async () => answer))
				.candidates,
		).toEqual([{ ...long, text: "Keep merge request descriptions short" }]);
	});
});
