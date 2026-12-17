import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentEvent, PromptParams } from "@hitchquill/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider, toolsForPrompt } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

const params = (extra: Partial<PromptParams> = {}) =>
	({
		sessionId: "s",
		prompt: "do the work",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		mode: "Agent",
		...extra,
	}) as PromptParams;

const offered = (extra: Partial<PromptParams> = {}) =>
	toolsForPrompt(params(extra), extra.mode ?? "Agent").some(
		(tool) => tool.function.name === "propose_cloud_task",
	);

// These tools need a host that answers the app's requests (the extension sets
// this); every test here is about a window of the extension unless it says not.
beforeEach(() => {
	process.env.HITCHQUILL_APP_BRIDGE = "on";
});

afterEach(() => {
	delete process.env.HITCHQUILL_APP_BRIDGE;
	delete process.env.HITCHQUILL_EDITION;
	delete process.env.HITCHQUILL_CLOUD_TASK_TOOL;
	delete process.env.HITCHQUILL_TOOLSET;
});

describe("who is offered propose_cloud_task", () => {
	it("is offered to a developer's main chat", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		expect(offered()).toBe(true);
	});

	it("is not offered in the business edition", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		process.env.HITCHQUILL_EDITION = "business";
		expect(offered()).toBe(false);
	});

	it("is not offered to a worker, or in a read-only mode", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		expect(offered({ sessionId: "subagent:abc" })).toBe(false);
		expect(offered({ mode: "Ask" })).toBe(false);
	});

	it("can be switched off", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		process.env.HITCHQUILL_CLOUD_TASK_TOOL = "off";
		expect(offered()).toBe(false);
	});

	it("tells the model to make the objective self-contained and to set a limit", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		const tool = toolsForPrompt(params(), "Agent").find(
			(item) => item.function.name === "propose_cloud_task",
		);
		const text = JSON.stringify(tool?.function);
		expect(text).toContain("nothing starts");
		expect(text).toContain("cannot see this chat");
		expect(text).toContain('"required":["objective","budget_usd"]');
		expect(text).toContain("exactly one repository");
		expect(text).toContain("once per repository");
	});
});

describe("the model's call becomes a proposal request", () => {
	it("carries the objective, the limit and the model", async () => {
		const requests: Array<Record<string, unknown>> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "cloud",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () =>
				new Response(
					`data: ${JSON.stringify({
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											id: "c1",
											function: {
												name: "propose_cloud_task",
												arguments: JSON.stringify({
													objective: "Fix the P2s in docs/audit.md",
													budget_usd: 15,
													model: "databricks-claude-sonnet-5-5",
												}),
											},
										},
									],
								},
							},
						],
					})}\n\ndata: [DONE]\n\n`,
					{ status: 200 },
				),
			async () => undefined,
		);
		const stream = provider.complete(params(), new AbortController().signal);
		let reply: string | undefined;
		for (let step = 0; step < 6; step++) {
			const next = await stream.next(reply);
			reply = undefined;
			if (next.done) break;
			if (next.value.type === "tool_request") {
				requests.push(next.value.request as Record<string, unknown>);
				reply = "ok";
				break;
			}
		}
		expect(requests[0]).toMatchObject({
			tool: "proposeCloudTask",
			objective: "Fix the P2s in docs/audit.md",
			spendBudgetUsd: 15,
			modelId: "databricks-claude-sonnet-5-5",
		});
	});
});

describe("running the proposal", () => {
	const roots: string[] = [];
	afterEach(async () => {
		for (const root of roots.splice(0))
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
	});

	async function serverWithEvents() {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-cloud-tool-"));
		roots.push(root);
		const events: AgentEvent[] = [];
		const provider = {
			async *complete() {
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider as never,
			(message: unknown) => {
				const event = (message as { params?: { event?: AgentEvent } }).params
					?.event;
				if (event) events.push(event);
			},
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		await (Reflect.get(server, "recovered") as Promise<unknown>);
		const sessions = Reflect.get(server, "sessions") as SessionStore;
		await sessions.beginRun("s", "r", "Do the work");
		const run = (request: Record<string, unknown>): Promise<string> =>
			(
				Reflect.get(server, "executeProposeCloudTaskTool") as (
					p: unknown,
					r: unknown,
				) => Promise<string>
			).call(server, { sessionId: "s", runId: "r" }, request);
		return { server, events, run };
	}

	it("shows the person a card and starts nothing", async () => {
		const { server, events, run } = await serverWithEvents();
		try {
			const text = await run({
				id: "c1",
				tool: "proposeCloudTask",
				objective: "Fix the P2s",
				spendBudgetUsd: 15,
				modelId: "m",
			});
			const proposal = events.find(
				(event) => event.type === "cloud_task_proposal",
			);
			expect(proposal).toMatchObject({
				type: "cloud_task_proposal",
				sessionId: "s",
				runId: "r",
				requestId: "c1",
				objective: "Fix the P2s",
				spendBudgetUsd: 15,
				modelId: "m",
			});
			expect(text).toContain("Nothing has started");
			expect(text).toContain("do not call propose_cloud_task again");
		} finally {
			await server.shutdown();
		}
	});

	const git = (cwd: string, ...args: string[]) =>
		promisify(execFile)("git", args, { cwd });

	async function repo(name: string, remote: boolean): Promise<string> {
		const dir = join(
			await mkdtemp(join(tmpdir(), `hitchquill-${name}-`)),
			name,
		);
		roots.push(join(dir, ".."));
		await mkdir(dir, { recursive: true });
		await git(dir, "init", "-q");
		if (remote)
			await git(
				dir,
				"remote",
				"add",
				"origin",
				`https://git.example/${name}.git`,
			);
		return await realpath(dir);
	}

	it("makes one card per repository for a three-repo job, each with its own brief", async () => {
		const { server, events, run } = await serverWithEvents();
		try {
			const beacon = await repo("beacon", true);
			const nova = await repo("nova", true);
			const contract = "Event `aria.page.ready` carries { pageId: string }.";
			for (const [id, folder] of [
				["own", undefined],
				["beacon", beacon],
				["nova", nova],
			] as const)
				await run({
					id,
					tool: "proposeCloudTask",
					objective: `${contract} Work in ${id}. Verify with its tests. Runs after: none.`,
					spendBudgetUsd: 5,
					...(folder ? { repository: folder } : {}),
				});
			const cards = events.filter(
				(event) => event.type === "cloud_task_proposal",
			) as Array<Record<string, unknown>>;
			expect(cards).toHaveLength(3);
			expect(cards.map((card) => card.repository)).toEqual([
				undefined,
				beacon,
				nova,
			]);
			expect(cards.every((card) => card.unreachable === undefined)).toBe(true);
			expect(
				cards.every((card) => String(card.objective).includes(contract)),
			).toBe(true);
		} finally {
			await server.shutdown();
		}
	});

	it("flags a repository a cloud task cannot reach and offers the local fallback", async () => {
		const { server, events, run } = await serverWithEvents();
		try {
			const local = await repo("scratch", false);
			const text = await run({
				id: "c1",
				tool: "proposeCloudTask",
				objective: "Change scratch",
				spendBudgetUsd: 5,
				repository: local,
			});
			const missing = await run({
				id: "c2",
				tool: "proposeCloudTask",
				objective: "Change nowhere",
				spendBudgetUsd: 5,
				repository: "/definitely/not/here",
			});
			const cards = events.filter(
				(event) => event.type === "cloud_task_proposal",
			) as Array<Record<string, unknown>>;
			expect(cards[0]?.unreachable).toMatch(/no remote/);
			expect(cards[1]?.unreachable).toMatch(/not a Git checkout/);
			expect(text).toContain("running this part locally");
			expect(missing).toContain("nothing has started");
		} finally {
			await server.shutdown();
		}
	});

	it("treats the chat's own repository as no repository at all", async () => {
		const { server, events, run } = await serverWithEvents();
		try {
			const own = Reflect.get(server, "workspaceRoot") as string;
			await run({
				id: "c1",
				tool: "proposeCloudTask",
				objective: "Own work",
				spendBudgetUsd: 5,
				repository: own,
			});
			const card = events.find(
				(event) => event.type === "cloud_task_proposal",
			) as Record<string, unknown>;
			expect(card.repository).toBeUndefined();
			expect(card.unreachable).toBeUndefined();
		} finally {
			await server.shutdown();
		}
	});

	it("refuses a proposal with no spend limit", async () => {
		const { server, events, run } = await serverWithEvents();
		try {
			await expect(
				run({ id: "c1", tool: "proposeCloudTask", objective: "Fix the P2s" }),
			).rejects.toThrow("budget_usd");
			expect(events.some((event) => event.type === "cloud_task_proposal")).toBe(
				false,
			);
		} finally {
			await server.shutdown();
		}
	});
});
