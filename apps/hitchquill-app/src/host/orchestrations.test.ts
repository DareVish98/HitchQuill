import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "@hitchquill/protocol";
import { createOrchestrationFolder, readChatFolders } from "@shell/chatFolders";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestError } from "./check.js";
import { dispatch } from "./dispatch.js";
import {
	followUpPrompt,
	forgetCache,
	lockedHistory,
	orchestrationHandlers,
	STEP_STALL_MS,
	stallOf,
	startCheck,
	summarize,
	TEMPLATES_SETTING,
	tellPrompt,
	waitingFrom,
} from "./orchestrations.js";
import type { Folder, HostContext } from "./types.js";

const minutes = (count: number) =>
	new Date(Date.now() - count * 60_000).toISOString();

function session(fields: Partial<Session> & { id: string }): Session {
	return {
		createdAt: minutes(60),
		updatedAt: minutes(1),
		title: fields.id,
		rootSessionId: fields.id,
		sideChat: false,
		contextMetadata: {},
		contextLimits: {},
		compactions: [],
		messages: [],
		runs: [],
		...fields,
	} as unknown as Session;
}

const run = (status: string, extra: Record<string, unknown> = {}) => ({
	id: `run-${status}`,
	sessionId: "x",
	status,
	startedAt: minutes(30),
	updatedAt: minutes(2),
	criteria: [],
	...extra,
});

const noWaiting = () => waitingFrom([], []);

describe("orchestration summaries", () => {
	it("builds the parent, steps, waves and results the page draws", () => {
		const sessions = [
			session({
				id: "parent",
				runs: [run("running")] as never,
				activeModel: "model-a",
				contextMetadata: {
					orchestrationParent: true,
					orchestrationBudgetUsd: 5,
					orchestrationPlannedSteps: [{ title: "One" }, { title: "Two" }],
					orchestrationChildModels: { mode: "parent-picks" },
				},
				messages: [
					{
						id: "m1",
						role: "assistant",
						content:
							"Made https://code.example.com/team/app/-/merge_requests/7",
						createdAt: minutes(3),
					},
				] as never,
			}),
			session({
				id: "one",
				title: "One",
				parentSessionId: "parent",
				createdAt: minutes(50),
				runs: [run("completed", { completedAt: minutes(20) })] as never,
				messages: [
					{
						id: "m2",
						role: "assistant",
						content: "Did it.\n\nResult: partial — the FAQ is left",
						createdAt: minutes(20),
					},
				] as never,
				contextMetadata: {
					workspaceRoot: "/work/one",
					orchestrationSteers: [
						{ at: minutes(10), from: "parent", text: "Keep it short" },
					],
				},
			}),
			session({
				id: "two",
				title: "Two",
				parentSessionId: "parent",
				createdAt: minutes(40),
				contextMetadata: {
					orchestrationHeld: { prompt: "Write the second part" },
					orchestrationAfter: ["one"],
				},
			}),
			session({ id: "other", parentSessionId: "someone-else" }),
		];
		const summary = summarize({
			folder: {
				id: "f1",
				name: "Launch",
				kind: "orchestration",
				objective: "Ship it",
				parentSessionId: "parent",
			},
			sessions,
			waiting: noWaiting(),
		});
		expect(summary.title).toBe("Launch");
		expect(summary.budgetUsd).toBe(5);
		expect(summary.parentStatus).toBe("running");
		expect(summary.parentModel).toBe("model-a");
		expect(summary.plannedSteps).toHaveLength(2);
		expect(summary.mergeRequests.map((item) => item.url)).toEqual([
			"https://code.example.com/team/app/-/merge_requests/7",
		]);
		expect(summary.children.map((child) => child.id)).toEqual(["one", "two"]);
		const [one, two] = summary.children;
		expect(one.status).toBe("completed");
		expect(one.result?.kind).toBe("partial");
		expect(one.worktreePath).toBe("/work/one");
		expect(one.steers).toHaveLength(1);
		expect(two.held).toBe(true);
		expect(two.brief).toBe("Write the second part");
		expect(two.after).toEqual([{ id: "one", title: "One" }]);
	});

	it("marks a held step that something failed under as blocked, not held", () => {
		const summary = summarize({
			folder: {
				id: "f",
				name: "F",
				kind: "orchestration",
				parentSessionId: "p",
			},
			sessions: [
				session({ id: "p" }),
				session({
					id: "c",
					parentSessionId: "p",
					contextMetadata: {
						orchestrationHeld: true,
						orchestrationBlocked: "One failed",
					},
				}),
			],
			waiting: noWaiting(),
		});
		const [step] = summary.children;
		expect(step.held).toBe(false);
		expect(step.blocked).toBe("One failed");
		expect(step.status).toBe("failed");
	});

	it("puts what a chat waits on first: approvals, then questions", () => {
		const waiting = waitingFrom(
			[
				{
					requestId: "a1",
					sessionId: "c",
					runId: "r1",
					effect: "execute",
					reason: "Running a command",
					command: "pnpm",
					args: ["test"],
					permissionMode: "review",
					permissionSource: "inherited",
					createdAt: minutes(1),
				},
			],
			[
				{
					sessionId: "p",
					items: [
						{
							runId: "r2",
							event: {
								type: "clarification_request",
								requestId: "q1",
								question: "Which tone?",
								options: ["Friendly", "Short"],
								recommendedOption: "Friendly",
							},
						},
					],
				},
			],
		);
		const summary = summarize({
			folder: {
				id: "f",
				name: "F",
				kind: "orchestration",
				parentSessionId: "p",
			},
			sessions: [
				session({ id: "p", runs: [run("waiting_input")] as never }),
				session({
					id: "c",
					parentSessionId: "p",
					runs: [run("running")] as never,
				}),
			],
			waiting,
		});
		expect(summary.parentStatus).toBe("needs_input");
		expect(summary.parent?.question).toMatchObject({
			runId: "r2",
			requestId: "q1",
			text: "Which tone?",
			options: ["Friendly", "Short"],
		});
		expect(summary.children[0].status).toBe("waiting_approval");
		expect(summary.children[0].approval?.text).toBe("pnpm test");
		expect(summary.children[0].ask).toBe("Approve: pnpm test");
	});

	it("counts a running step quiet for five minutes as stalled", () => {
		const now = Date.now();
		const quiet = session({
			id: "q",
			runs: [
				run("running", {
					updatedAt: new Date(now - STEP_STALL_MS - 1000).toISOString(),
				}),
			] as never,
		});
		expect(stallOf(quiet, now).stalled).toBe(true);
		const busy = session({
			id: "b",
			runs: [
				run("running", { updatedAt: new Date(now - 1000).toISOString() }),
			] as never,
		});
		expect(stallOf(busy, now).stalled).toBeUndefined();
		expect(stallOf(session({ id: "d" }), now)).toEqual({});
	});

	it("leaves a dismissed failure out of what needs the person", () => {
		const failed = session({
			id: "c",
			parentSessionId: "p",
			runs: [run("failed", { id: "r9", error: "boom" })] as never,
		});
		const folder = {
			id: "f",
			name: "F",
			kind: "orchestration" as const,
			parentSessionId: "p",
		};
		const shown = summarize({
			folder,
			sessions: [session({ id: "p" }), failed],
			waiting: noWaiting(),
		});
		expect(shown.children[0].needsAction).toBe(true);
		expect(shown.children[0].error).toBe("boom");
		const cleared = summarize({
			folder,
			sessions: [session({ id: "p" }), failed],
			waiting: noWaiting(),
			dismissed: new Set(["c:r9"]),
		});
		expect(cleared.children[0].needsAction).toBe(false);
		expect(cleared.children[0].dismissed).toBe(true);
	});
});

describe("orchestration checks", () => {
	it("takes the form's answers and refuses bad ones", () => {
		expect(
			startCheck({
				objective: "Do the work",
				permissionMode: "acceptEdits",
				budgetUsd: "$12.5",
				stages: [{ title: "Build" }, { title: "Test", after: ["Build"] }],
				extra: "dropped",
			}),
		).toMatchObject({
			objective: "Do the work",
			permissionMode: "acceptEdits",
			budgetUsd: 12.5,
			childMode: "parent-picks",
			stages: [{ title: "Build" }, { title: "Test", after: ["Build"] }],
			images: [],
			files: [],
		});
		expect(() => startCheck({ objective: "  " })).toThrow(RequestError);
		expect(() => startCheck({ objective: "x", budgetUsd: "lots" })).toThrow(
			/dollars/,
		);
		expect(() =>
			startCheck({ objective: "x", permissionMode: "root" }),
		).toThrow(RequestError);
		expect(() =>
			startCheck({
				objective: "x",
				images: [{ id: "i", mimeType: "image/svg+xml", dataBase64: "x" }],
			}),
		).toThrow(RequestError);
	});

	it("writes the relay and follow-up prompts", () => {
		expect(tellPrompt("Copy", "c1", "Use the new names")).toContain(
			'child chat "Copy" (chat_id c1): Use the new names',
		);
		const prompt = followUpPrompt({
			orchestration: "Launch",
			step: "Copy",
			left: "the FAQ",
			worktreePath: "/w/copy",
		});
		expect(prompt).toContain('"Copy" of the orchestration "Launch"');
		expect(prompt).toContain("left to do: the FAQ");
		expect(prompt).toContain("/w/copy");
	});
});

describe("orchestration requests", () => {
	let home: string;
	const settings = new Map<string, unknown>();
	const sent: Array<{ topic: string }> = [];
	const client = {
		listSessions: vi.fn(),
		listApprovals: vi.fn(async () => ({ items: [] })),
		pendingInputs: vi.fn(async () => ({ items: [] })),
		orchestrationCost: vi.fn(async () => {
			throw new Error("no cost");
		}),
		orchestrationStop: vi.fn(async () => ({
			stopped: true,
			outcome: "cancelled",
			reason: "user",
			runsStopped: 1,
			committed: [{ chatId: "c", title: "C", committed: true }],
		})),
		orchestrationStep: vi.fn(async () => ({ ok: true })),
		decideApproval: vi.fn(async () => ({ accepted: true })),
		answerClarification: vi.fn(async () => ({ accepted: true })),
		createSession: vi.fn(async () => session({ id: "new-parent" })),
		prompt: vi.fn(async () => ({
			sessionId: "new-parent",
			runId: "r",
			queued: false,
			events: (async function* () {})(),
			cancel: async () => {},
		})),
		generateTitle: vi.fn(async () => ({ title: "Better name" })),
		renameSession: vi.fn(async () => session({ id: "new-parent" })),
	};
	let context: HostContext;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "hq-orch-"));
		settings.clear();
		sent.length = 0;
		forgetCache();
		for (const mock of Object.values(client)) mock.mockClear();
		const folders: Folder[] = [{ path: home, name: "Personal", home: true }];
		context = {
			client: async (folder?: string) => {
				if (folder && folder !== home) throw new Error("not allowed");
				return client as never;
			},
			folders: async () => folders,
			send: (topic: string) => sent.push({ topic }),
			settings: {
				get: <T>(key: string) => settings.get(key) as T | undefined,
				set: async (key: string, value: unknown) => {
					settings.set(key, value);
				},
			},
			openExternal: async () => {},
			appVersion: "0.0.0",
		};
		createOrchestrationFolder(home, "Launch", "Ship it", "p");
		client.listSessions.mockResolvedValue([
			session({ id: "p", runs: [run("running")] as never }),
			session({
				id: "c",
				title: "Copy",
				parentSessionId: "p",
				runs: [run("running", { id: "rc" })] as never,
			}),
		]);
		client.listApprovals.mockResolvedValue({
			items: [
				{
					requestId: "a1",
					sessionId: "c",
					runId: "rc",
					effect: "execute",
					reason: "Run it",
					command: "make",
					permissionMode: "review",
					permissionSource: "inherited",
					createdAt: minutes(1),
				},
			],
		} as never);
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	const ask = (kind: string, fields: Record<string, unknown> = {}) =>
		dispatch(orchestrationHandlers, { kind, ...fields }, context);

	async function orchestrationId(): Promise<string> {
		const list = (await ask("orchestrations.list")) as {
			items: Array<{ id: string }>;
		};
		return list.items[0].id;
	}

	it("lists the folder's orchestrations with their steps", async () => {
		const list = (await ask("orchestrations.list")) as {
			business: boolean;
			items: Array<Record<string, unknown>>;
		};
		expect(list.business).toBe(false);
		expect(list.items).toHaveLength(1);
		expect(list.items[0]).toMatchObject({
			title: "Launch",
			folder: home,
			steps: 1,
			parentSessionId: "p",
		});
	});

	it("refuses a folder the app does not work in", async () => {
		await expect(
			ask("orchestrations.list", { folder: "/somewhere/else" }),
		).rejects.toThrow(/does not work in that folder/);
	});

	it("stops it and says what was saved", async () => {
		const id = await orchestrationId();
		const result = await ask("orchestrations.stop", { id, folder: home });
		expect(client.orchestrationStop).toHaveBeenCalledWith({ sessionId: "p" });
		expect(result).toMatchObject({ saved: 1 });
		expect(sent.some((message) => message.topic === "orchestrations")).toBe(
			true,
		);
	});

	it("acts on a step of its own only", async () => {
		const id = await orchestrationId();
		await ask("orchestrations.step", {
			id,
			sessionId: "c",
			action: "retry",
			model: "model-b",
		});
		expect(client.orchestrationStep).toHaveBeenCalledWith({
			sessionId: "p",
			chatId: "c",
			action: "retry",
			model: "model-b",
		});
		await expect(
			ask("orchestrations.step", {
				id,
				sessionId: "stranger",
				action: "accept",
			}),
		).rejects.toThrow(/not part of this orchestration/);
		await expect(
			ask("orchestrations.step", { id, sessionId: "c", action: "explode" }),
		).rejects.toThrow(RequestError);
	});

	it("relays the tell box through the orchestrator", async () => {
		const id = await orchestrationId();
		await ask("orchestrations.tell", { id, sessionId: "c", text: "Be brief" });
		const [params] = client.prompt.mock.calls[0] as unknown as [
			{ sessionId: string; prompt: string; delivery: string },
		];
		expect(params.sessionId).toBe("p");
		expect(params.delivery).toBe("next_step");
		expect(params.prompt).toContain("Be brief");
		const list = (await ask("orchestrations.list")) as {
			items: Array<{ full: { children: Array<{ steers: unknown[] }> } }>;
		};
		expect(list.items[0].full.children[0].steers).toHaveLength(1);
	});

	it("answers only the approval the step waits on now", async () => {
		const id = await orchestrationId();
		await ask("orchestrations.decide", {
			id,
			sessionId: "c",
			runId: "rc",
			requestId: "a1",
			approved: true,
		});
		expect(client.decideApproval).toHaveBeenCalledWith(
			expect.objectContaining({ decision: "approve", choice: "this-time" }),
		);
		await expect(
			ask("orchestrations.decide", {
				id,
				sessionId: "c",
				runId: "rc",
				requestId: "old",
				approved: false,
			}),
		).rejects.toThrow(/no longer waiting/);
		await expect(
			ask("orchestrations.answer", {
				id,
				sessionId: "c",
				runId: "rc",
				requestId: "q",
				answer: "yes",
			}),
		).rejects.toThrow(/already been answered/);
	});

	it("starts one: parent chat, filed folder and the orchestrator's prompt", async () => {
		const result = (await ask("orchestrations.start", {
			objective: "# Quarterly pack\nPull the numbers",
			permissionMode: "acceptEdits",
			stages: [{ title: "Numbers" }, { title: "Slides", after: ["Numbers"] }],
			files: [{ name: "notes.txt", content: "hello" }],
		})) as { id: string; title: string };
		expect(result.title).toBe("Quarterly pack");
		const created = client.createSession.mock.calls[0] as unknown as [
			{ contextMetadata: Record<string, unknown> },
		];
		expect(created[0].contextMetadata).toMatchObject({
			orchestrationParent: true,
			orchestrationPermissionMode: "acceptEdits",
			orchestrationChildModels: { mode: "parent-picks" },
		});
		const filed = readChatFolders(join(home, "HitchQuill")).folders;
		expect(filed.map((item) => item.parentSessionId)).toEqual(["new-parent"]);
		const [prompt] = client.prompt.mock.calls[0] as unknown as [
			{ prompt: string; context: Array<{ path: string }> },
		];
		expect(prompt.prompt).toContain("You are the orchestrator");
		expect(prompt.prompt).toContain("1. Numbers; 2. Slides (after Numbers)");
		expect(prompt.context[0].path).toBe("notes.txt");
	});

	it("keeps a plan as a template, newest first", async () => {
		const id = await orchestrationId();
		await ask("orchestrations.saveTemplate", { id, name: "Launch plan" });
		const templates = (await ask("orchestrations.templates")) as Array<{
			name: string;
			stages: Array<{ title: string }>;
		}>;
		expect(templates[0].name).toBe("Launch plan");
		expect(templates[0].stages.map((item) => item.title)).toEqual(["Copy"]);
		expect(settings.get(TEMPLATES_SETTING)).toHaveLength(1);
	});

	it("drafts a follow-up chat and starts it", async () => {
		const id = await orchestrationId();
		const draft = (await ask("orchestrations.followUpDraft", {
			id,
			sessionId: "c",
		})) as { prompt: string };
		expect(draft.prompt).toContain('"Copy"');
		const started = (await ask("orchestrations.followUp", {
			id,
			sessionId: "c",
			prompt: draft.prompt,
		})) as { sessionId: string };
		expect(started.sessionId).toBe("new-parent");
	});
});

describe("lockedHistory", () => {
	it("knows history locked with a key this computer no longer has", () => {
		expect(
			lockedHistory(
				new Error(
					"SESSION_STORE_KEY_MISSING: The encrypted history key is unavailable.",
				),
			),
		).toBe(true);
		expect(
			lockedHistory(
				Object.assign(new Error("no key"), { code: "RUN_STORE_KEY_MISMATCH" }),
			),
		).toBe(true);
		expect(lockedHistory(new Error("daemon not reachable"))).toBe(false);
	});
});
