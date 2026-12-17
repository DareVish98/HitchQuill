import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "@hitchquill/protocol";
import { describe, expect, it, vi } from "vitest";
import {
	actions,
	loadSnapshot,
	type OrchestrateClient,
	orchestrateCommand,
} from "./orchestrate.js";
import {
	buildSnapshot,
	formatDuration,
	parsePlanFile,
	renderSnapshot,
	skipStepPrompt,
	stepNote,
} from "./orchestrate-model.js";

const T0 = Date.parse("2026-01-01T00:00:00Z");

function session(
	id: string,
	title: string,
	status: string | undefined,
	metadata: Record<string, unknown> = {},
	extra: Partial<Session> = {},
): Session {
	return {
		id,
		title,
		createdAt: new Date(T0).toISOString(),
		updatedAt: new Date(T0).toISOString(),
		rootSessionId: id,
		sideChat: false,
		contextMetadata: metadata,
		messages: [],
		steeringQueue: [],
		runs: status
			? [
					{
						id: `${id}-run`,
						sessionId: id,
						status,
						startedAt: new Date(T0).toISOString(),
						updatedAt: new Date(T0 + 60_000).toISOString(),
						...(["completed", "failed", "cancelled"].includes(status)
							? { completedAt: new Date(T0 + 60_000).toISOString() }
							: {}),
					},
				]
			: [],
		...extra,
	} as unknown as Session;
}

const parent = (status = "running") =>
	session("p", "Ship it", status, { orchestrationParent: true });
const held = (id: string, title: string, after: string[]) =>
	session(id, title, undefined, {
		orchestrationChild: true,
		orchestrationHeld: { prompt: "x" },
		orchestrationAfter: after,
	});

describe("orchestration snapshot", () => {
	it("shows what a held step waits for and its elapsed time and cost", () => {
		const snapshot = buildSnapshot({
			parent: parent(),
			children: [
				session("a", "Build", "running", { orchestrationChild: true }),
				held("b", "Test", ["a"]),
			],
			activeIds: new Set(),
			costs: { total: 1.5, parent: 0.5, checkIns: 2, children: { a: 1 } },
			now: T0 + 125_000,
		});
		expect(snapshot.steps[0]).toMatchObject({
			state: "running",
			elapsedMs: 125_000,
			costUsd: 1,
		});
		expect(snapshot.steps[1]).toMatchObject({
			state: "waiting",
			waitingFor: [{ id: "a", title: "Build", state: "running" }],
		});
		const text = renderSnapshot(snapshot, { color: false, columns: 120 }).join(
			"\n",
		);
		expect(text).toContain("waiting for Build (running)");
		expect(text).toContain("2m 05s");
		expect(text).toContain("$1.00");
		expect(snapshot.finished).toBe(false);
	});

	it("shows a restart-interrupted step prominently with its three options", () => {
		const snapshot = buildSnapshot({
			parent: parent("completed"),
			children: [
				session("a", "Build", "interrupted", { orchestrationChild: true }),
				held("b", "Test", ["a"]),
			],
			activeIds: new Set(),
			now: T0 + 1000,
		});
		expect(snapshot.steps[0]?.state).toBe("interrupted");
		expect(snapshot.interrupted).toEqual([
			{ id: "a", title: "Build", kind: "step" },
		]);
		expect(snapshot.heldBehind.a).toEqual(["b"]);
		// The orchestrator is idle and waiting: this is not "finished".
		expect(snapshot.finished).toBe(false);
		const text = renderSnapshot(snapshot, { color: false, columns: 100 }).join(
			"\n",
		);
		expect(text).toContain("interrupted (the daemon restarted)");
		expect(text).toContain("resume it");
		expect(text).toContain("skip and release held steps (1 held)");
		expect(text).toContain("cancel run");
	});

	it("does not call a step interrupted while something drives it", () => {
		const child = session("a", "Build", "interrupted", {
			orchestrationChild: true,
		});
		const driven = buildSnapshot({
			parent: parent(),
			children: [child],
			activeIds: new Set(["a"]),
			now: T0,
		});
		expect(driven.steps[0]?.state).toBe("running");
		expect(driven.interrupted).toEqual([]);
	});

	it("finishes only when everything did its job", () => {
		const done = buildSnapshot({
			parent: parent("completed"),
			children: [
				session("a", "Build", "completed", { orchestrationChild: true }),
			],
			activeIds: new Set(),
			now: T0,
		});
		expect(done).toMatchObject({ finished: true, ok: true });
		const partial = buildSnapshot({
			parent: parent("completed"),
			children: [
				session("a", "Build", "completed", { orchestrationChild: true }, {
					messages: [
						{ role: "assistant", content: "stuck\nResult: blocked: no branch" },
					],
				} as never),
			],
			activeIds: new Set(),
			now: T0,
		});
		expect(partial.steps[0]?.state).toBe("partial");
		expect(partial).toMatchObject({ finished: true, ok: false });
		expect(stepNote(partial.steps[0] as never)).toContain("no branch");
	});

	it("lists planned steps the orchestrator has not created", () => {
		const snapshot = buildSnapshot({
			parent: session("p", "x", "running", {
				orchestrationParent: true,
				orchestrationPlannedSteps: [{ title: "Build" }, { title: "Review" }],
			}),
			children: [
				session("a", "Build", "running", { orchestrationChild: true }),
			],
			activeIds: new Set(),
			now: T0,
		});
		expect(snapshot.planned).toEqual(["Review"]);
	});
});

describe("plan files", () => {
	it("takes markdown whole and names it from its heading", () => {
		const plan = parsePlanFile("# Migrate billing\n\nDo the thing.", "plan.md");
		expect(plan.title).toBe("Migrate billing");
		expect(plan.stages).toEqual([]);
		expect(plan.objective).toContain("Do the thing.");
	});

	it("reads JSON stages and rejects unknown dependencies", () => {
		const plan = parsePlanFile(
			JSON.stringify({
				stages: [
					{ title: "Build", goal: "compile" },
					{ title: "Test", after: ["Build"] },
				],
			}),
			"plan.json",
		);
		expect(plan.stages).toHaveLength(2);
		expect(plan.stages[1]?.after).toEqual(["Build"]);
		expect(() =>
			parsePlanFile(JSON.stringify({ stages: [{ title: "A", after: ["Z"] }] })),
		).toThrow(/unknown stage/);
		expect(() => parsePlanFile("  ")).toThrow(/empty/);
	});
});

it("formats durations", () => {
	expect(formatDuration(undefined)).toBe("-");
	expect(formatDuration(5_000)).toBe("5s");
	expect(formatDuration(3_725_000)).toBe("1h 02m");
});

function fakeClient(sessions: Session[]): OrchestrateClient & {
	prompts: Array<{ sessionId: string; prompt: string }>;
	interrupted: string[];
	resumed: string[];
} {
	const prompts: Array<{ sessionId: string; prompt: string }> = [];
	const interrupted: string[] = [];
	const resumed: string[] = [];
	const handle = { events: (async function* () {})() };
	return {
		prompts,
		interrupted,
		resumed,
		getSession: async (id: string) => sessions.find((item) => item.id === id),
		listSessions: async (params: { parentSessionId?: string }) =>
			sessions.filter(
				(item) => item.parentSessionId === params.parentSessionId,
			),
		createSession: vi.fn(async (params: { title?: string }) =>
			session("new", params.title ?? "", undefined, {
				orchestrationParent: true,
			}),
		),
		prompt: vi.fn(async (params: { sessionId: string; prompt: string }) => {
			prompts.push({ sessionId: params.sessionId, prompt: params.prompt });
			return handle;
		}),
		interruptNow: async (id: string) => {
			interrupted.push(id);
			return { cancelled: true };
		},
		resumeSession: vi.fn(async (params: { sessionId: string }) => {
			resumed.push(params.sessionId);
			return handle;
		}),
		orchestrationCost: async () => {
			throw new Error("no cost");
		},
		sessionActivity: async () => ({ active: false }),
	} as never;
}

const exit = {
	success: 0,
	failure: 1,
	usage: 2,
	unavailable: 4,
	timeout: 5,
	cancelled: 130,
};

describe("orchestrate actions", () => {
	const tree = () => [
		parent(),
		{
			...session("a", "Build", "interrupted", { orchestrationChild: true }),
			parentSessionId: "p",
		},
		{ ...held("b", "Test", ["a"]), parentSessionId: "p" },
		{
			...session("c", "Lint", "running", { orchestrationChild: true }),
			parentSessionId: "p",
		},
	];

	it("resumes, skips with release, messages and cancels", async () => {
		const client = fakeClient(tree() as Session[]);
		const snapshot = await loadSnapshot(client, "p", () => T0 + 1);
		const act = actions(client, "p");
		await act.resume(snapshot, "a");
		expect(client.resumed).toEqual(["a"]);

		await act.skip(snapshot, "a");
		expect(client.prompts.at(-1)?.prompt).toContain('"Test" (chat_id b)');
		expect(client.prompts.at(-1)?.prompt).toContain("ChatTask start");

		await act.message(snapshot, 3, "use the new API");
		expect(client.prompts.at(-1)?.prompt).toContain("chat_id c");
		expect(client.prompts.at(-1)?.prompt).toContain("ChatTask message");

		await act.cancelStep(snapshot, 3);
		expect(client.interrupted).toEqual(["c"]);
		await act.cancelStep(snapshot, 2);
		expect(client.prompts.at(-1)?.prompt).toContain("ChatTask cancel it");

		await act.cancelRun(snapshot);
		expect(client.interrupted).toEqual(["c", "c"]);
		expect(client.prompts.at(-1)?.prompt).toContain(
			"cancelled this orchestration",
		);
	});

	it("words the skip prompt without held steps", () => {
		expect(skipStepPrompt({ id: "a", title: "Build" }, [])).toContain(
			"Nothing was held",
		);
	});
});

describe("headless orchestrate", () => {
	const run = async (
		sessions: Session[],
		flags: Record<string, string | boolean> = {},
	) => {
		const client = fakeClient(sessions);
		const emitted: Array<{ kind: string; data: unknown }> = [];
		const code = await orchestrateCommand({
			client,
			args: ["attach", "p"],
			flags: { "poll-ms": "200", ...flags },
			env: {},
			json: false,
			jsonl: true,
			emit: (kind, data) => emitted.push({ kind, data }),
			signal: new AbortController().signal,
			exit,
		});
		return { code, emitted, client };
	};

	it("ends with success once every step is done", async () => {
		const { code, emitted } = await run([
			parent("completed"),
			{
				...session("a", "Build", "completed", { orchestrationChild: true }),
				parentSessionId: "p",
			} as Session,
		]);
		expect(code).toBe(0);
		expect(emitted.at(-1)?.kind).toBe("result");
	});

	it("never waits silently on an interrupted step: stops and says so", async () => {
		const { code, emitted } = await run([
			parent("completed"),
			{
				...session("a", "Build", "interrupted", { orchestrationChild: true }),
				parentSessionId: "p",
			} as Session,
		]);
		expect(code).toBe(4);
		expect(JSON.stringify(emitted.at(-1))).toContain("needsAttention");
	});

	it("resumes interrupted steps with --on-interrupted resume", async () => {
		const sessions = [
			parent("completed"),
			{
				...session("a", "Build", "interrupted", { orchestrationChild: true }),
				parentSessionId: "p",
			} as Session,
		];
		const client = fakeClient(sessions);
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 400);
		await orchestrateCommand({
			client,
			args: ["attach", "p"],
			flags: { "poll-ms": "200", "on-interrupted": "resume" },
			env: {},
			json: false,
			jsonl: true,
			emit: () => undefined,
			signal: abort.signal,
			exit,
		});
		expect(client.resumed).toEqual(["a"]);
	});

	it("starts an orchestration with --detach", async () => {
		const client = fakeClient([]);
		const emitted: unknown[] = [];
		const code = await orchestrateCommand({
			client,
			args: ["Fix", "the", "build"],
			flags: { detach: true, budget: "5" },
			env: {},
			json: false,
			jsonl: true,
			emit: (_kind, data) => emitted.push(data),
			signal: new AbortController().signal,
			exit,
		});
		expect(code).toBe(0);
		expect(emitted[0]).toMatchObject({ id: "new" });
		expect(client.prompts[0]?.prompt).toContain("Goal: Fix the build");
		expect(client.prompts[0]?.prompt).toContain("$5");
	});

	it("needs no repository: a plan file and status work from a folder that is not a project", async () => {
		const folder = await mkdtemp(join(tmpdir(), "hitchquill-no-repo-"));
		const planFile = join(folder, "plan.json");
		await writeFile(
			planFile,
			JSON.stringify({
				stages: [{ title: "Tidy the notes", goal: "Sort them" }],
			}),
		);
		const client = fakeClient([]);
		const emitted: unknown[] = [];
		const code = await orchestrateCommand({
			client,
			args: ["--plan-file", planFile],
			flags: { detach: true },
			env: {},
			json: false,
			jsonl: true,
			emit: (_kind, data) => emitted.push(data),
			signal: new AbortController().signal,
			exit,
		});
		expect(code).toBe(0);
		expect(client.prompts[0]?.prompt).toContain("Goal:");
		expect(client.prompts[0]?.prompt).toContain("no repository is needed");
		// Status of it, from the same non-project folder.
		const status = await orchestrateCommand({
			client: fakeClient([parent("completed")]),
			args: ["status", "p"],
			flags: {},
			env: {},
			json: true,
			jsonl: false,
			emit: () => undefined,
			signal: new AbortController().signal,
			exit,
		});
		expect(status).toBe(0);
	});
});
