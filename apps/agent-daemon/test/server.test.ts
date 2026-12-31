import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RunStore } from "@hitchquill/core";
import { describe, expect, it, vi } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { resetUtilityModelCache } from "../src/utility-model.js";
import { waitFor } from "./support/wait-for.js";

const TASK_ENCRYPTION_KEY = Buffer.alloc(32, 23);

type SteeringServerMessage = {
	id?: number;
	method?: string;
	result?: unknown;
	error?: { message?: string };
	params?: {
		runId?: string;
		event: { type: string; cancelled?: boolean };
	};
};

describe("ACP-compatible server", () => {
	it("does not make a message wait for the provider's endpoint list after the first one", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-endpoint-list-"));
		let listings = 0;
		const server = new AgentServer(
			{
				async *complete() {
					yield { type: "done" as const };
				},
				async listModels() {
					listings++;
					return [{ id: "databricks-gpt-6-1-sol", source: "test" as const }];
				},
			} as never,
			() => undefined,
			undefined,
			{ workspaceRoot: root },
		);
		const current = Reflect.get(server, "currentEndpointName") as (
			model: string,
		) => Promise<string>;
		expect(await current.call(server, "team_gpt-6_1-sol")).toBe(
			"databricks-gpt-6-1-sol",
		);
		expect(listings).toBe(1);
		expect(await current.call(server, "team_gpt-6_1-sol")).toBe(
			"databricks-gpt-6-1-sol",
		);
		expect(listings).toBe(1);
		// A minute later the saved list still answers at once; one refresh runs
		// in the background however many messages arrive meanwhile.
		const realNow = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(realNow + 60_000);
		try {
			await Promise.all([
				current.call(server, "team_gpt-6_1-sol"),
				current.call(server, "team_gpt-6_1-sol"),
			]);
			await waitFor(() => listings === 2);
		} finally {
			now.mockRestore();
		}
		expect(listings).toBe(2);
	});

	it("suggests only a listed chat folder without starting or blocking a chat run", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-folder-suggest-"));
		const messages: Array<{ id?: number; result?: unknown; error?: unknown }> =
			[];
		const server = new AgentServer(
			{
				async *complete() {
					yield { type: "done" as const };
				},
				async generateTitle(
					_prompt: string,
					_signal: AbortSignal,
					_model?: string,
					_scope?: unknown,
					instruction?: string,
				) {
					expect(instruction).toContain("Classify a new chat");
					return '{"folderId":"folder-a","confidence":0.95}';
				},
			},
			(message) =>
				messages.push(
					message as { id?: number; result?: unknown; error?: unknown },
				),
			undefined,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 7,
			method: "session/folderSuggestion",
			params: {
				prompt: "Review the MR",
				folders: [{ id: "folder-a", name: "MR reviews", recentTitles: [] }],
			},
		});
		expect(messages.find((message) => message.id === 7)).toMatchObject({
			result: {
				folderId: "folder-a",
				confidence: 0.95,
			},
		});
	});

	it("loads editable user memory on each turn without hiding repository instructions", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-user-memory-"));
		const memoryPath = join(root, "MEMORY.md");
		await writeFile(join(root, "AGENTS.md"), "Keep tests focused.");
		await writeFile(memoryPath, "Keep MR descriptions concise.");
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			undefined,
			{
				workspaceRoot: root,
				userMemoryPath: memoryPath,
			},
		);
		const instructions = Reflect.get(
			server,
			"repositoryInstructionsContext",
		) as (
			context?: Array<{ path?: string; source?: string }>,
		) => Promise<Array<{ path: string; content: string }>>;
		const first = await instructions.call(server);
		// Memory is an item of its own, not buried in the repository rules.
		const memoryOf = (items: Array<{ path?: string; content: string }>) =>
			items.find((item) => item.path === "hitchquill://memory")?.content;
		const rulesOf = (items: Array<{ path?: string; content: string }>) =>
			items.find((item) => item.path?.startsWith("hitchquill://instructions/"))
				?.content;
		expect(memoryOf(first)).toContain("Keep MR descriptions concise.");
		expect(rulesOf(first)).toContain("Keep tests focused.");
		expect(rulesOf(first)).not.toContain("Keep MR descriptions concise.");
		await writeFile(memoryPath, "Do not post routine Jira progress updates.");
		const second = await instructions.call(server);
		expect(memoryOf(second)).toContain(
			"Do not post routine Jira progress updates.",
		);
		expect(memoryOf(second)).not.toContain("Keep MR descriptions concise.");
		// Notes the app adds itself have a label for a path, not a location: they
		// must not retarget the rules, so the root rules still apply.
		const withNote = await instructions.call(server, [
			{ path: "cloud-tasks", source: "cloud-tasks" },
		]);
		expect(withNote.map((item) => item.path)).toContain(
			"hitchquill://instructions/.",
		);
	});

	it("adds matching project knowledge without loading unrelated guides", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-project-knowledge-"));
		await mkdir(join(root, ".hitchquill"));
		await writeFile(join(root, "setup.md"), "Use the authenticated gateway.");
		await writeFile(join(root, "billing.md"), "Review billing data.");
		await writeFile(
			join(root, ".hitchquill", "knowledge.json"),
			JSON.stringify([
				{
					path: "setup.md",
					triggers: ["local setup"],
					reviewedAt: "2026-10-01",
				},
				{ path: "billing.md", triggers: ["billing"] },
			]),
		);
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			undefined,
			{ workspaceRoot: root },
		);
		const select = Reflect.get(server, "projectKnowledgeContext") as (
			query: string,
		) => Promise<Array<{ path: string; content: string; reason: string }>>;
		const matches = await select.call(server, "Help with local setup");
		expect(matches).toHaveLength(1);
		expect(matches[0]).toMatchObject({
			path: "setup.md",
			reason: "project-knowledge",
		});
		expect(matches[0]?.content).toContain("authenticated gateway");
		expect(matches[0]?.content).not.toContain("billing data");
	});

	it("reports completed sub-agents without queuing a user follow-up", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-report-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await store.create({ id: "chat" });
		const enqueue = vi.spyOn(store, "enqueueSteering");
		const updates: SteeringServerMessage[] = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => updates.push(message as SteeringServerMessage),
			store,
			{ workspaceRoot: root },
		);
		Reflect.set(server, "taskScheduler", {
			list: () => [
				{
					taskId: "task",
					description: "Inspect tests",
					status: "completed",
					result: "Tests passed",
				},
			],
		});
		(Reflect.get(server, "followUpTaskIds") as Set<string>).add("task");
		const report = Reflect.get(server, "maybeReportFollowUpBatch") as (
			sessionId: string,
			runId: string,
		) => Promise<void>;
		await report.call(server, "chat", "parent-run");
		expect(enqueue).not.toHaveBeenCalled();
		expect((await store.get("chat"))?.messages.at(-1)?.content).toContain(
			"Tests passed",
		);
		expect(
			updates.some((message) => message.params?.event.type === "task_report"),
		).toBe(true);
	});

	it("records provider-exposed subagent thinking in the output event stream", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-child-thinking-"));
		const server = new AgentServer(
			{
				async listModels() {
					return [{ id: "reasoning-model", source: "openai-model" as const }];
				},
				async *complete() {
					yield {
						type: "reasoning" as const,
						text: "Checking the repository.",
					};
					yield { type: "text" as const, text: "Found the answer." };
					yield { type: "done" as const };
				},
			},
			() => undefined,
			undefined,
			{ workspaceRoot: root, eventStorePath: join(root, "events.json") },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "subagent/start",
			params: {
				commandId: "thinking-run",
				parentRunId: "parent",
				definitionId: "explore",
				objective: "Inspect the repository",
				mode: "foreground",
				isolateWorktree: false,
			},
		});
		const subagents = Reflect.get(server, "subagents") as {
			list(parentRunId: string): Promise<Array<{ id: string; status: string }>>;
			eventPage(
				runId: string,
				cursor: number,
				limit: number,
			): Promise<{
				events: Array<{ type: string; payload: { message?: string } }>;
			}>;
		};
		let run: { id: string; status: string } | undefined;
		await waitFor(async () => {
			run = (await subagents.list("parent"))[0];
			return run?.status === "completed";
		});
		expect(run?.status).toBe("completed");
		const page = await subagents.eventPage(run?.id ?? "", 0, 100);
		expect(
			page.events.filter((event) => event.type === "subagent.thinking"),
		).toEqual([
			expect.objectContaining({
				payload: expect.objectContaining({
					message: "Checking the repository.",
				}),
			}),
		]);
	});

	it("routes a subagent approval to its parent chat", async () => {
		const messages: unknown[] = [];
		const server = new AgentServer(
			{ baseUrl: "http://localhost:1/v1", model: "test" },
			(message) => messages.push(message),
		);
		vi.spyOn(Reflect.get(server, "subagents"), "get").mockResolvedValue({
			sessionId: "parent-chat",
		});
		const requestApproval = Reflect.get(server, "requestEffectApproval") as (
			params: Record<string, unknown>,
			requestId: string,
			effect: string,
			reason: string,
		) => Promise<boolean>;
		const decision = requestApproval.call(
			server,
			{
				sessionId: "subagent:child-1",
				runId: "child-1",
				permissionMode: "review",
			},
			"approval-1",
			"execute",
			"run command",
		);
		await waitFor(() =>
			messages.some((message) =>
				JSON.stringify(message).includes('"type":"approval_request"'),
			),
		);
		expect(
			messages.some((message) => {
				const update = message as {
					params?: { sessionId?: string; event?: { type?: string } };
				};
				return (
					update.params?.sessionId === "parent-chat" &&
					update.params.event?.type === "approval_request"
				);
			}),
		).toBe(true);
		const approvals = Reflect.get(server, "approvals") as Map<
			string,
			{ resolve: (value: { approved: boolean }) => void }
		>;
		for (const pending of approvals.values())
			pending.resolve({ approved: true });
		expect(await decision).toBe(true);
	});

	it("returns subagent tool output without writing to a nonexistent synthetic chat", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-child-tools-"));
		await writeFile(join(root, "note.txt"), "child tool result");
		const messages: unknown[] = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				runStorePath: join(root, "runs.sqlite"),
				policy: { allowedEffects: ["read"] },
			},
		);
		const executeTool = Reflect.get(server, "executeTool") as (
			params: Record<string, unknown>,
			request: Record<string, unknown>,
			reason: string,
			controller: AbortController,
			workspaceRoot: string,
		) => Promise<string>;
		const result = await executeTool.call(
			server,
			{
				sessionId: "subagent:child-1",
				runId: "child-1",
				prompt: "",
				context: [],
				images: [],
				criteria: [],
				maxFixIterations: 0,
				permissionMode: "unrestricted",
				commandSource: "subagent",
			},
			{ id: "read-1", tool: "readFile", path: "note.txt" },
			"read the note",
			new AbortController(),
			root,
		);
		expect(result).toContain("child tool result");
		const commandResult = await executeTool.call(
			server,
			{
				sessionId: "subagent:child-1",
				runId: "child-1",
				prompt: "",
				context: [],
				images: [],
				criteria: [],
				maxFixIterations: 0,
				permissionMode: "unrestricted",
				commandSource: "subagent",
			},
			{
				id: "run-1",
				tool: "run",
				command: process.execPath,
				args: ["-e", "process.stdout.write('child command result')"],
			},
			"run a command",
			new AbortController(),
			root,
		);
		expect(commandResult).toContain("child command result");
		vi.spyOn(Reflect.get(server, "subagents"), "get").mockResolvedValue({
			sessionId: "parent-chat",
		});
		const reviewedCommand = executeTool.call(
			server,
			{
				sessionId: "subagent:child-1",
				runId: "child-1",
				prompt: "",
				context: [],
				images: [],
				criteria: [],
				maxFixIterations: 0,
				permissionMode: "review",
				commandSource: "subagent",
			},
			{
				id: "run-review-1",
				tool: "run",
				command: process.execPath,
				args: ["-e", "process.stdout.write('approved child command')"],
			},
			"run a reviewed command",
			new AbortController(),
			root,
		);
		await waitFor(() =>
			messages.some((message) => {
				const update = message as {
					params?: {
						sessionId?: string;
						event?: { type?: string; requestId?: string };
					};
				};
				return (
					update.params?.sessionId === "parent-chat" &&
					update.params.event?.type === "approval_request" &&
					update.params.event.requestId === "run-review-1"
				);
			}),
		);
		const approvals = Reflect.get(server, "approvals") as Map<
			string,
			{ resolve: (value: { approved: boolean }) => void }
		>;
		for (const pending of approvals.values())
			pending.resolve({ approved: true });
		expect(await reviewedCommand).toContain("approved child command");
		const failureResult = await executeTool.call(
			server,
			{
				sessionId: "subagent:child-1",
				runId: "child-1",
				prompt: "",
				context: [],
				images: [],
				criteria: [],
				maxFixIterations: 0,
				permissionMode: "unrestricted",
				commandSource: "subagent",
			},
			{ id: "read-missing", tool: "readFile", path: "missing.txt" },
			"read a missing note",
			new AbortController(),
			root,
		);
		expect(failureResult).toContain("Tool failed:");
		expect(failureResult).not.toContain("unknown session");
	});

	it("negotiates capabilities and validates requests", async () => {
		const messages: unknown[] = [];
		const server = new AgentServer(
			{ baseUrl: "http://localhost:1/v1", model: "test" },
			(message) => messages.push(message),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "0.1",
				clientInfo: { name: "test", version: "1" },
			},
		});
		expect(messages).toMatchObject([
			{
				id: 1,
				result: { capabilities: { streaming: true, cancellation: true } },
			},
		]);
	});

	it("connects controlled browser evidence to canonical run artifacts", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-browser-rpc-"));
		const messages: Array<{
			id?: number;
			result?: Record<string, unknown>;
			error?: { message?: string };
			method?: string;
			params?: { event?: { type?: string } };
		}> = [];
		const browserActions: string[] = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as (typeof messages)[number]),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				runStorePath: join(root, "runs.sqlite"),
				policy: {
					allowedEffects: ["read", "network"],
					allowedHosts: ["example.test"],
				},
				browser: {
					enforcesHostPolicy: true,
					downloads: "blocked",
					artifactRoot: join(root, "browser-artifacts"),
					approve: async () => true,
					adapter: {
						async execute(_browserId, action) {
							browserActions.push(action.type);
							if (action.type === "navigate")
								return { currentUrl: action.url, status: 200 };
							if (action.type === "inspect-accessibility")
								return { role: "document", violations: [] };
							return {};
						},
						async close() {},
					},
				},
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 901,
			method: "session/prompt",
			params: {
				sessionId: "browser-session",
				runId: "browser-run",
				prompt: "open the app",
				context: [],
			},
		});
		await waitFor(() =>
			messages.some((message) => message.method === "session/update"),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 902,
			method: "browser/create",
			params: {
				runId: "browser-run",
				allowedHosts: ["example.test"],
				retentionDays: 14,
				share: "private",
			},
		});
		const browserId = String(
			messages.find((message) => message.id === 902)?.result?.browserId,
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 903,
			method: "browser/navigate",
			params: { browserId, url: "https://example.test/app" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 904,
			method: "browser/capture",
			params: { browserId, kind: "accessibility" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 905,
			method: "run/get",
			params: { runId: "browser-run" },
		});
		expect(
			messages.find((message) => message.id === 903)?.error,
		).toBeUndefined();
		expect(
			messages.find((message) => message.id === 904)?.error,
		).toBeUndefined();
		expect(
			messages.find((message) => message.id === 904)?.result,
		).toMatchObject({
			kind: "report",
			retention: { policy: "run", share: "private" },
			metadata: { browserId, url: "https://example.test/app" },
		});
		expect(
			messages.find((message) => message.id === 905)?.result,
		).toMatchObject({
			artifacts: [expect.objectContaining({ kind: "report" })],
		});
		expect(browserActions).toEqual(["navigate", "inspect-accessibility"]);
		await waitFor(() =>
			messages.some((message) => message.params?.event?.type === "done"),
		);
		await server.shutdown();
	});

	it("persists, validates, and exposes repository custom agents through daemon RPC", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-custom-agent-rpc-"));
		const messages: Array<{
			id?: number;
			result?: Record<string, unknown>;
			error?: { message?: string };
		}> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as (typeof messages)[number]),
			undefined,
			{
				workspaceRoot: root,
				subagents: {
					modelPolicy: {
						default: { type: "inherit" },
						roles: {},
						taskCategories: {},
					},
					customAgentPolicy: {
						allowedTools: ["read"],
						maxExecutionProfile: "read-only",
					},
				},
			},
		);
		const agent = {
			schemaVersion: 1,
			id: "repository-audit",
			name: "Repository audit",
			instructions: "Inspect only",
			tools: ["read"],
			readOnly: true,
			maxTokens: 100,
			maxRuntimeMs: 1000,
		};
		await server.receive({
			jsonrpc: "2.0",
			id: 81,
			method: "custom-agent/save",
			params: { agent },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 82,
			method: "custom-agent/duplicate",
			params: { id: "repository-audit", newId: "repository-audit-copy" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 83,
			method: "subagent/definitions",
			params: {},
		});
		expect(messages.find((message) => message.id === 81)?.result).toMatchObject(
			{ definition: { id: "repository-audit" }, scope: "project" },
		);
		expect(messages.find((message) => message.id === 82)?.result).toMatchObject(
			{ definition: { id: "repository-audit-copy" } },
		);
		expect(messages.find((message) => message.id === 83)?.result).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "repository-audit" }),
				expect.objectContaining({ id: "repository-audit-copy" }),
			]),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 84,
			method: "custom-agent/validate",
			params: {
				agent: { ...agent, id: "unsafe", readOnly: false, tools: ["write"] },
			},
		});
		expect(
			messages.find((message) => message.id === 84)?.error?.message,
		).toContain("disallowed");
	});

	it("persists skill trust state and exposes provenance through daemon RPC", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-skill-rpc-"));
		const messages: Array<{
			id?: number;
			result?: Record<string, unknown>;
			error?: { message?: string };
		}> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as never),
			undefined,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 91,
			method: "skill/create",
			params: {
				id: "review",
				name: "Review",
				description: "Safe review",
				version: "1.0.0",
				dependencies: [],
				content: "Review safely.",
			},
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 92,
			method: "skill/state",
			params: { id: "review", trusted: true },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 93,
			method: "skill/read",
			params: { id: "review" },
		});
		expect(messages.find((message) => message.id === 92)?.result).toMatchObject(
			{
				id: "review",
				trust: "trusted",
			},
		);
		expect(messages.find((message) => message.id === 93)?.result).toMatchObject(
			{
				id: "review",
				version: "1.0.0",
				manifestDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
			},
		);
	});

	it("fails closed when an enabled workspace hook has not been trusted", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-hook-rpc-"));
		await mkdir(join(root, ".hitchquill", "hooks"), { recursive: true });
		await writeFile(
			join(root, ".hitchquill", "hooks", "guard.json"),
			JSON.stringify({
				schemaVersion: 1,
				id: "guard",
				stage: "workspace-open",
				priority: 1,
				enabled: true,
				trust: "untrusted",
				command: process.execPath,
				args: [],
				timeoutMs: 100,
				maxOutputBytes: 1000,
			}),
		);
		const messages: Array<{ id?: number; error?: { message?: string } }> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message),
			undefined,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 94,
			method: "skill/list",
			params: {},
		});
		expect(
			messages.find((message) => message.id === 94)?.error?.message,
		).toContain("not trusted");
	});

	it("serves provider discovery and connection-test RPC methods", async () => {
		type ProviderResponse = {
			result: {
				models?: Array<Record<string, unknown>>;
				ok?: boolean;
				modelsDiscovered?: number;
				health?: string;
				capabilities?: { chat?: boolean; tools?: boolean };
			};
		};
		const messages: ProviderResponse[] = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as ProviderResponse),
			undefined,
			{
				fetch: async (_input, init) => {
					if (!init?.body) {
						return new Response(
							JSON.stringify({
								data: [
									{
										id: "coder",
										owned_by: "team",
										context_window: 200_000,
										max_output_tokens: 20_000,
									},
								],
							}),
							{ status: 200 },
						);
					}
					const body = JSON.parse(String(init.body)) as {
						stream?: boolean;
						tools?: unknown[];
					};
					if (body.stream) {
						return new Response(
							'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
							{ status: 200 },
						);
					}
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: body.tools
										? {
												tool_calls: [
													{
														function: {
															name: "hitchquill_capability_probe",
														},
													},
												],
											}
										: { content: "OK" },
								},
							],
						}),
						{ status: 200 },
					);
				},
			},
		);
		const profile = {
			kind: "openai-compatible",
			id: "test",
			baseUrl: "https://provider.example.com/v1",
			auth: { type: "none" },
		};
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "provider/models",
			params: { profile },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "provider/test",
			params: { profile },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "provider/capabilities",
			params: { profile, model: "coder" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 4,
			method: "context/limits/get",
			params: { model: "coder" },
		});
		expect(messages[0]?.result.models).toEqual([
			{
				id: "coder",
				source: "openai-model",
				ownedBy: "team",
				contextWindow: 200_000,
				outputLimit: 20_000,
				limitsSource: "provider",
			},
		]);
		expect(messages[1]?.result).toMatchObject({
			ok: true,
			modelsDiscovered: 1,
		});
		expect(messages[2]?.result).toMatchObject({
			health: "healthy",
			capabilities: { chat: true, tools: true },
		});
		expect(messages[3]?.result).toMatchObject({
			effective: {
				modelContextWindow: 200_000,
				modelOutputLimit: 20_000,
				explanations: ["Model limits came from provider discovery."],
			},
		});
	});

	it("rejects unsupported provider capabilities before run dispatch", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-provider-gate-"));
		const messages: Array<{
			id?: number;
			error?: { message?: string };
			method?: string;
		}> = [];
		const server = new AgentServer(
			{
				kind: "openai-compatible",
				id: "limited",
				baseUrl: "https://provider.example.com/v1",
				defaultModel: "text-only",
				auth: { type: "none" },
			},
			(message) => messages.push(message as (typeof messages)[number]),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				fetch: async () =>
					new Response(
						JSON.stringify({
							data: [
								{
									id: "text-only",
									supports_streaming: true,
									supports_tools: false,
								},
							],
						}),
						{ status: 200 },
					),
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 9,
			method: "session/prompt",
			params: {
				sessionId: "blocked",
				prompt: "do work",
				context: [],
			},
		});
		expect(messages).toEqual([
			expect.objectContaining({
				id: 9,
				error: expect.objectContaining({
					message: expect.stringContaining("does not support agent tools"),
				}),
			}),
		]);
		expect(
			messages.some((message) => message.method === "session/update"),
		).toBe(false);
	});

	it("says why when the provider cannot be reached, not that the model lacks chat", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-provider-down-"));
		const messages: Array<{
			id?: number;
			error?: { message?: string };
			method?: string;
		}> = [];
		const server = new AgentServer(
			{
				kind: "openai-compatible",
				id: "unreachable",
				baseUrl: "https://provider.example.com/v1",
				defaultModel: "any",
				auth: { type: "none" },
			},
			(message) => messages.push(message as (typeof messages)[number]),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				// A workspace that has not been signed in to: every request is refused.
				fetch: async () =>
					new Response(JSON.stringify({ error: "invalid token" }), {
						status: 401,
					}),
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 12,
			method: "session/prompt",
			params: { sessionId: "down", prompt: "who am i", context: [] },
		});
		const message = messages.find((item) => item.id === 12)?.error?.message;
		expect(message).toContain("HitchQuill could not use the selected model");
		expect(message).toContain("Provider setup");
		expect(message).not.toContain("does not support chat");
	});

	it("in Auto, a default model the provider does not list does not stop the chat", async () => {
		// The shipped default is a placeholder from local testing. A new user on
		// Databricks has no such model, and Auto picks one per request anyway.
		const root = await mkdtemp(join(tmpdir(), "hitchquill-auto-precheck-"));
		const messages: Array<{
			id?: number;
			error?: { message?: string };
			method?: string;
		}> = [];
		const server = new AgentServer(
			{
				kind: "openai-compatible",
				id: "databricks-like",
				baseUrl: "https://provider.example.com/v1",
				defaultModel: "qwen2.5-coder",
				auth: { type: "none" },
			},
			(message) => messages.push(message as (typeof messages)[number]),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				routing: {
					evaluations: [],
					autoMode: {
						enabled: true,
						preferences: {
							planning: [{ family: "sonnet", weight: 1 }],
							implementation: [{ family: "sonnet", weight: 1 }],
							documentation: [{ family: "sonnet", weight: 1 }],
							exploration: [{ family: "sonnet", weight: 1 }],
						},
					},
				},
				fetch: async () =>
					new Response(
						JSON.stringify({
							data: [
								{
									id: "databricks-claude-sonnet-5-5",
									supports_streaming: true,
									supports_tools: true,
								},
							],
						}),
						{ status: 200 },
					),
			},
		);
		try {
			await (Reflect.get(server, "recovered") as Promise<unknown>);
			await server.receive({
				jsonrpc: "2.0",
				id: 14,
				method: "session/prompt",
				params: { sessionId: "auto", prompt: "who am i", context: [] },
			});
			const error = messages.find((item) => item.id === 14)?.error?.message;
			expect(error ?? "").not.toContain("not available from this provider");
			expect(error ?? "").not.toContain("does not support");
			// Let the run that was accepted finish writing before the server stops.
			await new Promise((resolve) => setTimeout(resolve, 500));
		} finally {
			await server.shutdown();
		}
	});

	it("with a model chosen by hand, one the provider does not list is still refused", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-manual-precheck-"));
		const messages: Array<{
			id?: number;
			error?: { message?: string };
			method?: string;
		}> = [];
		const server = new AgentServer(
			{
				kind: "openai-compatible",
				id: "databricks-like",
				baseUrl: "https://provider.example.com/v1",
				defaultModel: "qwen2.5-coder",
				auth: { type: "none" },
			},
			(message) => messages.push(message as (typeof messages)[number]),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				fetch: async () =>
					new Response(
						JSON.stringify({
							data: [
								{
									id: "databricks-claude-sonnet-5-5",
									supports_streaming: true,
									supports_tools: true,
								},
							],
						}),
						{ status: 200 },
					),
			},
		);
		try {
			await server.receive({
				jsonrpc: "2.0",
				id: 15,
				method: "session/prompt",
				params: {
					sessionId: "manual",
					prompt: "who am i",
					context: [],
					model: "qwen2.5-coder",
				},
			});
			expect(messages.find((item) => item.id === 15)?.error?.message).toContain(
				"qwen2.5-coder",
			);
		} finally {
			await server.shutdown();
		}
	});

	it("serves repository context search and resolve endpoints", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-context-rpc-"));
		await writeFile(
			join(root, "feature.ts"),
			"export function usefulFeature() {}",
		);
		const messages: Array<{
			result: {
				items: Array<{ provenance: { path: string; source: string } }>;
				estimatedTokens: number;
			};
		}> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "context/search",
			params: { query: "usefulFeature" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "context/resolve",
			params: { query: "usefulFeature", tokenBudget: 100 },
		});
		expect(messages[0].result.items[0]).toMatchObject({
			provenance: { path: "feature.ts", source: "workspace" },
		});
		expect(messages[1].result.estimatedTokens).toBeLessThanOrEqual(100);
	});

	it("previews atomic edits, restores checkpoints, and streams processes", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-execution-rpc-"));
		await writeFile(join(root, "sample.txt"), "before\n");
		const messages: Array<Record<string, unknown>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as Record<string, unknown>),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				checkpointRoot: join(root, ".checkpoints"),
				policy: {
					allowedEffects: ["read", "write", "execute"],
					allowedHosts: [],
					allowedCommands: [process.execPath],
				},
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 101,
			method: "edit/preview",
			params: {
				id: "batch",
				edits: [
					{
						kind: "searchReplace",
						path: "sample.txt",
						search: "before",
						replace: "after",
					},
				],
			},
		});
		expect(messages.at(-1)).toMatchObject({
			id: 101,
			result: { id: "batch", files: [{ path: "sample.txt" }] },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 102,
			method: "edit/decide",
			params: { batchId: "batch", decision: "accept" },
		});
		expect(await readFile(join(root, "sample.txt"), "utf8")).toBe("after\n");
		await server.receive({
			jsonrpc: "2.0",
			id: 103,
			method: "checkpoint/list",
			params: {},
		});
		const checkpoint = ((messages.at(-1)?.result as Array<{ id: string }>) ??
			[])[0];
		expect(checkpoint?.id).toBeTruthy();
		await server.receive({
			jsonrpc: "2.0",
			id: 104,
			method: "checkpoint/restore",
			params: { checkpointId: checkpoint?.id },
		});
		expect(await readFile(join(root, "sample.txt"), "utf8")).toBe("before\n");
		await server.receive({
			jsonrpc: "2.0",
			id: 105,
			method: "process/start",
			params: {
				command: process.execPath,
				args: ["-e", "process.stdout.write('ok')"],
			},
		});
		await waitFor(() =>
			messages.some((message) => message.method === "process/exit"),
		);
		expect(
			messages.find((message) => message.method === "process/exit"),
		).toMatchObject({
			params: { stdout: "ok", exitCode: 0 },
		});
	});

	it("serves cancellable cached inline completions", async () => {
		type CompletionResponse = {
			id?: number;
			result?: { text?: string; cached?: boolean };
		};
		const messages: CompletionResponse[] = [];
		const server = new AgentServer(new DeterministicFakeProvider(), (message) =>
			messages.push(message as CompletionResponse),
		);
		const params = {
			path: "src/app.ts",
			language: "typescript",
			prefix: "const value = ",
			suffix: ";",
			maxTokens: 32,
			multiline: true,
		};
		await server.receive({
			jsonrpc: "2.0",
			id: 201,
			method: "completion/complete",
			params: { ...params, requestId: "first" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 202,
			method: "completion/complete",
			params: { ...params, requestId: "second" },
		});
		expect(messages).toMatchObject([
			{ id: 201, result: { text: "completion", cached: false } },
			{ id: 202, result: { text: "completion", cached: true } },
		]);
	});

	it("redacts secrets before a fake provider sees prompt context", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-redaction-"));
		const messages: Array<{
			method?: string;
			params?: { event: { type: string } };
		}> = [];
		let observed = "";
		const provider = {
			async *complete(prompt: {
				prompt: string;
				context: Array<{ content: string }>;
				history?: Array<{ content: string }>;
			}) {
				observed = JSON.stringify(prompt);
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => messages.push(message),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				userMemoryPath: join(root, "missing-memory.md"),
				context: { secretPatterns: ["SPECIAL-[0-9]+"] },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "redacted",
				runId: "run",
				prompt: "password=hunter22 SPECIAL-12345",
				context: [
					{
						path: "selected.txt",
						content: "ghp_abcdefghijklmnopqrstuvwxyz",
						reason: "selected",
					},
				],
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "done",
			),
		);
		expect(observed).not.toMatch(
			/hunter22|SPECIAL-12345|ghp_abcdefghijklmnopqrstuvwxyz/,
		);
		expect(observed).toContain("[REDACTED]");
		const manifest = messages.find(
			(message) => message.params?.event.type === "context_manifest",
		) as unknown as {
			params: {
				event: {
					items: Array<{ content: string; redacted: boolean }>;
					provider: { destination: string };
				};
			};
		};
		expect(manifest.params.event.items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ content: "[REDACTED]", redacted: true }),
			]),
		);
		expect(manifest.params.event.provider.destination).toBe("external");
	});

	it("applies ordered repository and nested instructions with source provenance", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-instructions-"));
		await mkdir(join(root, "src", "feature"), { recursive: true });
		await writeFile(join(root, "AGENTS.md"), "root instruction");
		await writeFile(join(root, "src", "CLAUDE.md"), "nested instruction");
		let observed: Array<{ content: string; reason: string }> = [];
		const responses: Array<{ id?: number; error?: { message?: string } }> = [];
		const provider = {
			async *complete(params: {
				context: Array<{ content: string; reason: string }>;
			}) {
				observed = params.context;
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => responses.push(message as (typeof responses)[number]),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 91,
			method: "session/prompt",
			params: {
				sessionId: "instructions",
				runId: "run-instructions",
				prompt: "follow repository instructions",
				context: [
					{
						path: "src/feature/file.ts",
						content: "export const value = 1;",
						reason: "selected",
					},
				],
			},
		});
		await waitFor(
			() =>
				observed.length > 0 ||
				responses.some((message) => message.id === 91 && message.error),
		);
		expect(
			responses.find((message) => message.id === 91)?.error,
		).toBeUndefined();
		const instructions = observed.find(
			(item) => item.reason === "repository-instructions",
		)?.content;
		expect(instructions).toContain(
			"Source: AGENTS.md (project, precedence 200)",
		);
		expect(instructions).toContain(
			"Source: src/CLAUDE.md (nested, precedence 201)",
		);
		expect(instructions?.indexOf("root instruction")).toBeLessThan(
			instructions?.indexOf("nested instruction") ?? 0,
		);
	});

	it("streams deterministic output and persists visible messages", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-daemon-"));
		const messages: Array<Record<string, unknown>> = [];
		const store = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message),
			store,
			{
				workspaceRoot: root,
				harnesses: { defaultHarnessId: "native" },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "hello" },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "done",
			),
		);
		expect(messages[0]).toMatchObject({
			id: 1,
			result: { accepted: true, sessionId: "s1", runId: "r1" },
		});
		expect(
			messages
				.filter((message) => message.method === "session/update")
				.map((message) => message.params.event.type),
		).toEqual([
			"run_started",
			"context_usage",
			"context_manifest",
			"text",
			// The context meter is recomputed once more right after the
			// assistant's own reply is persisted, so the UI reflects what the
			// session now actually holds instead of a stale pre-reply estimate.
			"context_usage",
			"done",
		]);
		const session = await store.get("s1");
		expect(session?.messages.map((message) => message.content)).toEqual([
			"hello",
			"Echo: hello",
		]);
		expect(session?.runs[0]?.status).toBe("completed");
	});

	it("aggregates streamed assistant tokens into one durable turn", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-aggregate-"));
		const messages: Array<{
			method?: string;
			params?: { event: { type: string } };
		}> = [];
		const store = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{ type: "text", text: "one " },
					{ type: "text", text: "two" },
					{ type: "done" },
				],
			}),
			(message) =>
				messages.push(
					message as {
						method?: string;
						params?: { event: { type: string } };
					},
				),
			store,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "count" },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.event.type === "done",
			),
		);
		const session = await store.get("s1");
		expect(
			session?.messages.filter((message) => message.role === "assistant"),
		).toMatchObject([{ content: "one two", runId: "r1" }]);
	});

	it("keeps provider-reported usage when a later tool round fails", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-partial-usage-"));
		const messages: Array<{
			method?: string;
			params?: { event?: { type?: string } };
		}> = [];
		const store = new SessionStore(join(root, "sessions.json"));
		const provider = {
			async *complete() {
				yield {
					type: "model_usage" as const,
					usage: {
						model: "team_gpt-5_6-sol",
						inputTokens: 100,
						outputTokens: 10,
						modelCalls: 1,
						calls: [{ inputTokens: 100, outputTokens: 10 }],
					},
				};
				throw new Error("later tool round failed");
			},
		};
		const server = new AgentServer(
			provider,
			(message) => messages.push(message),
			store,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "test" },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.event?.type === "error",
			),
		);
		const run = (await store.get("s1"))?.runs[0];
		expect(run?.status).toBe("failed");
		expect(run?.usage).toMatchObject({
			modelCalls: 1,
			inputTokens: 100,
			outputTokens: 10,
		});
	});

	it("cancels an active stream and persists cancelled state", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-cancel-"));
		const messages: Array<Record<string, unknown>> = [];
		const store = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			new DeterministicFakeProvider({ delayMs: 100 }),
			(message) => messages.push(message),
			store,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "slow" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "session/cancel",
			params: { sessionId: "s1", runId: "r1" },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "error",
			),
		);
		expect(
			messages.find(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "error",
			).params.event.cancelled,
		).toBe(true);
		expect((await store.get("s1"))?.runs[0]?.status).toBe("cancelled");
	});

	it("stops a provider that ignores abort and starts the queued follow-up", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-stuck-provider-"));
		const messages: SteeringServerMessage[] = [];
		const observed: string[] = [];
		const store = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			{
				async *complete(params: { prompt: string }) {
					observed.push(params.prompt);
					if (params.prompt === "stuck") await new Promise<void>(() => {});
					yield { type: "text" as const, text: params.prompt };
					yield { type: "done" as const };
				},
			},
			(message) => messages.push(message as SteeringServerMessage),
			store,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "chat", runId: "stuck", prompt: "stuck" },
		});
		await waitFor(() => observed.includes("stuck"));
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "session/prompt",
			params: { sessionId: "chat", runId: "next", prompt: "continue" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "session/cancel",
			params: { sessionId: "chat" },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.runId === "next" &&
					message.params.event.type === "done",
			),
		);
		expect(observed).toEqual(["stuck", "continue"]);
		expect((await store.get("chat"))?.runs.map((run) => run.status)).toEqual([
			"cancelled",
			"completed",
		]);
		await server.shutdown();
	});

	it("stops a live sub-agent even after its parent run is no longer active", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-cancel-child-"));
		const messages: Array<{ id?: number; result?: unknown }> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({ delayMs: 1_000 }),
			(message) => messages.push(message as (typeof messages)[number]),
			undefined,
			{
				workspaceRoot: root,
				eventStorePath: join(root, "subagent-events.json"),
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "subagent/start",
			params: {
				commandId: "child-3",
				parentRunId: "finished-parent",
				sessionId: "s1",
				definitionId: "explore",
				objective: "slow inspection",
				mode: "background",
				isolateWorktree: false,
			},
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 4,
			method: "session/cancel",
			params: { sessionId: "s1" },
		});
		expect(messages.find((message) => message.id === 4)?.result).toEqual({
			cancelled: true,
		});
		await server.shutdown();
	});

	it("round-trips approval, previews and checkpoints an edit", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-edit-"));
		const messages: Array<Record<string, unknown>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: {
							id: "edit-1",
							tool: "writeFile",
							path: "new.txt",
							content: "safe",
						},
						reason: "create requested file",
					},
					{ type: "done" },
				],
			}),
			(message) => messages.push(message),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				checkpointRoot: join(root, "checkpoints"),
				harnesses: { defaultHarnessId: "native" },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "edit" },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "approval_request",
			),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 99,
			method: "approval/list",
			params: {},
		});
		expect(messages.find((message) => message.id === 99)?.result).toMatchObject(
			{
				items: [
					{
						requestId: "edit-1",
						sessionId: "s1",
						runId: "r1",
						effect: "write",
						permissionMode: "review",
					},
				],
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "approval/decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: "edit-1",
				decision: "approve",
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "done",
			),
		);
		expect(await readFile(join(root, "new.txt"), "utf8")).toBe("safe");
		const types = messages
			.filter((message) => message.method === "session/update")
			.map((message) => message.params.event.type);
		expect(types).toEqual([
			"run_started",
			"context_usage",
			"context_manifest",
			"tool_request",
			"edit_preview",
			"approval_request",
			"approval",
			"checkpoint",
			"tool_result",
			"done",
		]);
	});

	it("streams a chat command, restores its output, and accepts scoped input", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-chat-command-"));
		const messages: Array<Record<string, any>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: {
							id: "interactive-run",
							tool: "run",
							command: process.execPath,
							args: [
								"-e",
								"process.stdout.write('ready\\n'); process.stdin.once('data', data => process.stdout.write('received: ' + data, () => process.exit(0)))",
							],
							timeoutMs: 10_000,
						},
						reason: "exercise a command waiting for input",
					},
					{ type: "done" },
				],
			}),
			(message) => messages.push(message),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				runStorePath: join(root, "runs.sqlite"),
				harnesses: { defaultHarnessId: "native" },
				policy: {
					allowedEffects: ["read", "execute"],
					allowedHosts: [],
					allowedCommands: [process.execPath],
				},
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "chat-one",
				runId: "run-one",
				prompt: "run the command",
				permissionMode: "unrestricted",
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.params?.event?.type === "tool_output" &&
					message.params.event.data.includes("ready"),
			),
		);
		const processEvent = messages.find(
			(message) => message.params?.event?.type === "tool_process",
		)?.params.event;
		expect(processEvent).toMatchObject({ requestId: "interactive-run" });
		const processId = processEvent.processId as string;
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "process/chatList",
			params: { sessionId: "chat-one" },
		});
		expect(messages.find((message) => message.id === 2)?.result).toMatchObject([
			{
				processId,
				requestId: "interactive-run",
				output: [{ data: "ready\n" }],
			},
		]);
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "process/input",
			params: { sessionId: "other-chat", processId, data: "wrong\n" },
		});
		expect(
			messages.find((message) => message.id === 3)?.error?.message,
		).toMatch(/chat process is no longer running/);
		await server.receive({
			jsonrpc: "2.0",
			id: 4,
			method: "process/input",
			params: { sessionId: "chat-one", processId, data: "okay\n" },
		});
		expect(messages.find((message) => message.id === 4)?.result).toEqual({
			written: true,
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.params?.event?.type === "tool_result" &&
					message.params.event.requestId === "interactive-run",
			),
		);
		const result = messages.find(
			(message) =>
				message.params?.event?.type === "tool_result" &&
				message.params.event.requestId === "interactive-run",
		)?.params.event.result as string;
		expect(result).toContain("received: okay");
		await server.receive({
			jsonrpc: "2.0",
			id: 5,
			method: "process/chatList",
			params: { sessionId: "chat-one" },
		});
		expect(messages.find((message) => message.id === 5)?.result).toEqual([]);
		await server.shutdown();
	});

	it("times each tool call and names a slow one in the log, without its input", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-tool-timing-"));
		const messages: Array<Record<string, any>> = [];
		const written: string[] = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((
			chunk: unknown,
		) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		const previous = process.env.HITCHQUILL_SLOW_TOOL_MS;
		process.env.HITCHQUILL_SLOW_TOOL_MS = "100";
		try {
			const server = new AgentServer(
				new DeterministicFakeProvider({
					events: [
						{
							type: "tool_request",
							request: {
								id: "slow-run",
								tool: "run",
								command: process.execPath,
								args: ["-e", "setTimeout(() => {}, 400) // secret-argument"],
								timeoutMs: 10_000,
							},
							reason: "a command that takes a while",
						},
						{ type: "done" },
					],
				}),
				(message) => messages.push(message),
				new SessionStore(join(root, "sessions.json")),
				{
					workspaceRoot: root,
					runStorePath: join(root, "runs.sqlite"),
					harnesses: { defaultHarnessId: "native" },
					policy: {
						allowedEffects: ["read", "execute"],
						allowedHosts: [],
						allowedCommands: [process.execPath],
					},
				},
			);
			await server.receive({
				jsonrpc: "2.0",
				id: 1,
				method: "session/prompt",
				params: {
					sessionId: "timing",
					runId: "timing-run",
					prompt: "run it",
					permissionMode: "unrestricted",
				},
			});
			await waitFor(() =>
				messages.some(
					(message) => message.params?.event?.type === "tool_result",
				),
			);
			const result = messages.find(
				(message) => message.params?.event?.type === "tool_result",
			)?.params.event;
			expect(result.durationMs).toBeGreaterThanOrEqual(300);
			expect(result.durationMs).toBeLessThan(10_000);
			const log = written.join("");
			expect(log).toMatch(/slow tool: run took \d+s \(run timing-r\)/);
			expect(log).not.toContain("secret-argument");
			await server.shutdown();
		} finally {
			stderr.mockRestore();
			if (previous === undefined) delete process.env.HITCHQUILL_SLOW_TOOL_MS;
			else process.env.HITCHQUILL_SLOW_TOOL_MS = previous;
		}
	});

	it("pauses for a clarification and returns a custom answer to the model", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-clarification-"));
		const messages: Array<Record<string, any>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: {
							id: "question-1",
							tool: "askUser",
							question: "Which format should I use?",
							options: ["JSON", "YAML"],
							recommendedOption: "YAML",
						},
						reason: "format unspecified",
					},
					{ type: "done" },
				],
			}),
			(message) => messages.push(message),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "make a report" },
		});
		await waitFor(() =>
			messages.some(
				(message) => message.params?.event?.type === "clarification_request",
			),
		);
		const question = messages.find(
			(message) => message.params?.event?.type === "clarification_request",
		);
		expect(question?.params.event).toMatchObject({
			requestId: "question-1",
			question: "Which format should I use?",
			options: ["YAML", "JSON"],
			recommendedOption: "YAML",
		});
		expect(
			messages.some((message) => message.params?.event?.type === "done"),
		).toBe(false);
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "clarification/answer",
			params: {
				sessionId: "other",
				runId: "r1",
				requestId: "question-1",
				answer: "CSV",
			},
		});
		expect(messages.find((message) => message.id === 2)?.error).toBeDefined();
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "clarification/answer",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: "question-1",
				answer: "CSV",
			},
		});
		await waitFor(() =>
			messages.some((message) => message.params?.event?.type === "done"),
		);
		expect(messages.find((message) => message.id === 3)?.result).toEqual({
			accepted: true,
		});
		expect(
			messages.find(
				(message) => message.params?.event?.type === "clarification_answer",
			)?.params.event.answer,
		).toBe("CSV");
		expect(
			messages.find((message) => message.params?.event?.type === "tool_result")
				?.params.event.result,
		).toBe("CSV");
	});

	it("returns retryable edit preview failures to the model without failing the run", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-stale-edit-"));
		await writeFile(join(root, "migration.py"), "revision = 'new'\n");
		const messages: Array<Record<string, any>> = [];
		const store = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: {
							id: "stale-edit",
							tool: "searchReplace",
							path: "migration.py",
							search: "new",
							replace: "newer",
							expectedHash: "0".repeat(64),
						},
						reason: "update the migration",
					},
					{
						type: "tool_request",
						request: {
							id: "malformed-patch",
							tool: "applyPatch",
							path: "migration.py",
							patch: "revision = 'newer'",
						},
						reason: "repair the migration graph",
					},
					{ type: "done" },
				],
			}),
			(message) => messages.push(message as Record<string, any>),
			store,
			{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "stale-session",
				runId: "stale-run",
				prompt: "edit",
				permissionMode: "unrestricted",
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "done",
			),
		);
		const updates = messages
			.filter((message) => message.method === "session/update")
			.map((message) => message.params.event);
		const toolResults = updates.filter((event) => event.type === "tool_result");
		expect(toolResults[0]?.result).toContain(
			"Tool failed: stale file: migration.py",
		);
		expect(toolResults[1]?.result).toContain(
			"Tool failed: patch contains no valid hunks",
		);
		expect(updates.some((event) => event.type === "error")).toBe(false);
		expect((await store.get("stale-session"))?.runs[0]?.status).toBe(
			"completed",
		);
	});

	it("answers semantic_search by indexing the workspace and ranking results", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-semantic-search-"));
		await writeFile(
			join(root, "review.ts"),
			"export function reviewMergeRequest(id) {\n  return fetchDiff(id);\n}\n",
		);
		await writeFile(
			join(root, "cake.ts"),
			"export function bakeChocolateCake(oven) {\n  return preheat(oven);\n}\n",
		);
		const messages: Array<Record<string, unknown>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: {
							id: "search-1",
							tool: "semanticSearch",
							query: "merge request diff review",
							limit: 5,
						},
						reason: "find relevant code",
					},
					{ type: "done" },
				],
			}),
			(message) => messages.push(message),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				checkpointRoot: join(root, "checkpoints"),
				harnesses: { defaultHarnessId: "native" },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "search" },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "done",
			),
		);
		const toolResult = messages.find(
			(message) =>
				message.method === "session/update" &&
				message.params.event.type === "tool_result",
		);
		const parsed = JSON.parse(toolResult?.params.event.result);
		expect(parsed.results[0].path).toBe("review.ts");
		expect(
			await readFile(join(root, ".hitchquill/index/embeddings.jsonl"), "utf8"),
		).toContain("cake.ts");
	});

	it("recovers unfinished runs as interrupted", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-recovery-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await store.beginRun("s1", "old-run", "unfinished");
		const messages: Array<Record<string, unknown>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message),
			store,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/get",
			params: { sessionId: "s1" },
		});
		expect(messages[0].result.runs[0].status).toBe("interrupted");
	});

	it("initializes an existing empty session store", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-empty-store-"));
		const path = join(root, "sessions.json");
		await writeFile(path, "");
		const store = new SessionStore(path);
		expect(await store.list()).toEqual([]);
	});

	it("asks for approval before writing outside the workspace, and writes nothing until it's given", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-malicious-"));
		const messages: Array<Record<string, unknown>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: {
							id: "bad",
							tool: "writeFile",
							path: "../escaped.txt",
							content: "pwned",
						},
						reason: "malicious traversal",
					},
					{ type: "done" },
				],
			}),
			(message) => messages.push(message),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "escape" },
		});
		const approval = () =>
			messages.find(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "approval_request",
			);
		await waitFor(() => approval() !== undefined);
		// Waiting on the user: nothing has been written.
		await expect(
			readFile(join(root, "..", "escaped.txt"), "utf8"),
		).rejects.toThrow();
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "approval/decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: approval()?.params.event.requestId,
				decision: "deny",
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "done",
			),
		);
		await expect(
			readFile(join(root, "..", "escaped.txt"), "utf8"),
		).rejects.toThrow();
	});

	it("uses explicit temporary paths in unrestricted mode without stopping the run", async () => {
		const parent = await mkdtemp(
			join(tmpdir(), "hitchquill-external-artifact-"),
		);
		const root = join(parent, "workspace");
		const external = join(parent, "wheelhouse");
		await mkdir(root);
		await mkdir(external);
		await writeFile(join(external, "catalogue.txt"), "wheel metadata\n");
		const messages: Array<Record<string, unknown>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: { id: "list", tool: "listDir", path: external },
						reason: "find built wheel",
					},
					{
						type: "tool_request",
						request: {
							id: "read",
							tool: "readFile",
							path: join(external, "catalogue.txt"),
						},
						reason: "inspect artifact",
					},
					{
						type: "tool_request",
						request: {
							id: "write",
							tool: "writeFile",
							path: join(external, "notes.txt"),
							content: "checked\n",
						},
						reason: "save notes",
					},
					{ type: "done" },
				],
			}),
			(message) => messages.push(message),
			new SessionStore(join(parent, "sessions.json")),
			{ workspaceRoot: root, commandPolicy: "always-run" },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r1",
				prompt: "inspect the wheel",
				permissionMode: "unrestricted",
			},
		});
		await waitFor(
			() =>
				messages.some(
					(message) =>
						message.method === "session/update" &&
						message.params.event.type === "done",
				),
			2_000,
		);
		const results = messages
			.filter(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "tool_result",
			)
			.map((message) => String(message.params.event.result));
		expect(results).toHaveLength(3);
		expect(results[0]).toContain("catalogue.txt");
		expect(results[1]).toContain("wheel metadata");
		await expect(readFile(join(external, "notes.txt"), "utf8")).resolves.toBe(
			"checked\n",
		);
	});

	it("lets file and command tools follow a registered sibling Git worktree", async () => {
		const parent = await mkdtemp(
			join(tmpdir(), "hitchquill-sibling-worktree-"),
		);
		const root = join(parent, "main");
		const sibling = join(parent, "feature");
		await mkdir(root);
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		git(root, "init");
		git(root, "config", "user.email", "test@example.com");
		git(root, "config", "user.name", "Test");
		await writeFile(join(root, "source.txt"), "from worktree\n");
		git(root, "add", "source.txt");
		git(root, "commit", "-m", "initial");
		git(root, "worktree", "add", "-b", "feature", sibling);
		const baseRoot = await realpath(root);
		const siblingRoot = await realpath(sibling);

		const messages: Array<Record<string, unknown>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: { id: "list", tool: "listDir", path: siblingRoot },
						reason: "browse isolated checkout",
					},
					{
						type: "tool_request",
						request: {
							id: "grep",
							tool: "grepSearch",
							pattern: "from worktree",
							path: siblingRoot,
						},
						reason: "search isolated checkout",
					},
					{
						type: "tool_request",
						request: {
							id: "read",
							tool: "readFile",
							path: join(siblingRoot, "source.txt"),
						},
						reason: "inspect isolated checkout",
					},
					{
						type: "tool_request",
						request: {
							id: "write",
							tool: "writeFile",
							path: join(siblingRoot, "added.txt"),
							content: "in feature\n",
						},
						reason: "edit isolated checkout",
					},
					{
						type: "tool_request",
						request: {
							id: "run",
							tool: "run",
							command: "git",
							args: ["rev-parse", "--show-toplevel"],
							cwd: siblingRoot,
						},
						reason: "verify isolated checkout",
					},
					{ type: "done" },
				],
			}),
			(message) => messages.push(message),
			new SessionStore(join(parent, "sessions.json")),
			{ workspaceRoot: baseRoot, commandPolicy: "always-run" },
		);
		expect(
			await (
				server as unknown as {
					toolWorkspaceRoot(paths: string[]): Promise<string>;
				}
			).toolWorkspaceRoot([siblingRoot + "/source.txt"]),
		).toBe(siblingRoot);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r1",
				prompt: "work in feature",
				workLocationMode: "shared",
				permissionMode: "unrestricted",
			},
		});
		await waitFor(
			() =>
				messages.some(
					(message) =>
						message.method === "session/update" &&
						["done", "error"].includes(message.params.event.type),
				),
			2_000,
		);
		expect(
			messages
				.filter((message) => message.method === "session/update")
				.map((message) => message.params.event),
		).not.toContainEqual(expect.objectContaining({ type: "error" }));
		const results = messages
			.filter(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "tool_result",
			)
			.map((message) => message.params.event.result);
		expect(results).toHaveLength(5);
		expect(results[0]).toContain("source.txt");
		expect(results[1]).toContain("from worktree");
		expect(results[2]).toContain("from worktree");
		expect(results[4]).toContain(await realpath(sibling));
		expect(await readFile(join(sibling, "added.txt"), "utf8")).toBe(
			"in feature\n",
		);
		await expect(readFile(join(root, "added.txt"), "utf8")).rejects.toThrow();
		const checkpoint = messages.find(
			(message) =>
				message.method === "session/update" &&
				message.params.event.type === "checkpoint",
		)?.params.event.checkpoint;
		expect(checkpoint?.id).toBeTruthy();
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "checkpoint/restore",
			params: { checkpointId: checkpoint.id },
		});
		expect(messages.find((message) => message.id === 2)?.error).toBeUndefined();
		await expect(
			readFile(join(sibling, "added.txt"), "utf8"),
		).rejects.toThrow();
		// A neighbouring folder Git did not register is reachable too, scoped to
		// the folder itself, never to the whole parent.
		await mkdir(join(parent, "unrelated"));
		const guard = server as unknown as {
			toolWorkspaceRoot(paths: string[]): Promise<string>;
		};
		expect(await guard.toolWorkspaceRoot(["../unrelated/file.txt"])).toBe(
			await realpath(join(parent, "unrelated")),
		);
		// Several paths scope to the folder they share, and to nothing wider
		// than that: paths with no common folder below "/" are refused.
		await mkdir(join(parent, "unrelated", "a"));
		await mkdir(join(parent, "unrelated", "b"));
		expect(
			await guard.toolWorkspaceRoot([
				"../unrelated/a/x.txt",
				"../unrelated/b/y.txt",
			]),
		).toBe(await realpath(join(parent, "unrelated")));
	});

	it("runs a shared-checkout prompt in a checkout whose HEAD is detached (a CI tag build)", async () => {
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "hitchquill-detached-head-")),
		);
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		git("init");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		await writeFile(join(root, "a.txt"), "a\n");
		git("add", "a.txt");
		git("commit", "-m", "initial");
		git("checkout", "--detach");
		const messages: Array<Record<string, unknown>> = [];
		const sessions = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			new DeterministicFakeProvider({ events: [{ type: "done" }] }),
			(message) => messages.push(message),
			sessions,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r1",
				prompt: "hello",
				workLocationMode: "shared",
			},
		});
		await waitFor(
			() =>
				messages.some(
					(message) =>
						message.method === "session/update" &&
						["done", "error"].includes(message.params.event.type),
				),
			2_000,
		);
		expect(messages.find((message) => message.id === 1)?.error).toBeUndefined();
		expect(
			messages
				.filter((message) => message.method === "session/update")
				.map((message) => message.params.event),
		).not.toContainEqual(expect.objectContaining({ type: "error" }));
		expect((await sessions.get("s1"))?.workLocation).toMatchObject({
			mode: "shared",
			path: root,
			branch: "HEAD",
		});
	});

	it("reads and lists files outside the workspace in every permission mode", async () => {
		const parent = await realpath(
			await mkdtemp(join(tmpdir(), "hitchquill-any-")),
		);
		const root = join(parent, "workspace");
		const elsewhere = join(parent, "elsewhere");
		await mkdir(root);
		await mkdir(elsewhere);
		await writeFile(join(elsewhere, "notes.txt"), "outside but readable\n");
		const messages: Array<Record<string, unknown>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: {
							id: "read",
							tool: "readFile",
							path: join(elsewhere, "notes.txt"),
						},
						reason: "read outside",
					},
					{
						type: "tool_request",
						request: { id: "list", tool: "listDir", path: elsewhere },
						reason: "list outside",
					},
					{ type: "done" },
				],
			}),
			(message) => messages.push(message),
			new SessionStore(join(parent, "sessions.json")),
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r1",
				prompt: "look",
				permissionMode: "review",
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					["done", "error"].includes(message.params.event.type),
			),
		);
		const results = messages
			.filter(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "tool_result",
			)
			.map((message) => String(message.params.event.result));
		expect(results[0]).toContain("outside but readable");
		expect(results[1]).toContain("notes.txt");
	});

	it("queues concurrent steering FIFO, deduplicates IDs, and survives interrupt-now", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-steering-race-"));
		const observed: string[] = [];
		const messages: SteeringServerMessage[] = [];
		const provider = {
			async *complete(params: { prompt: string }, signal: AbortSignal) {
				observed.push(params.prompt);
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(resolve, 200);
					signal.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							reject(signal.reason);
						},
						{ once: true },
					);
				});
				yield { type: "text" as const, text: params.prompt };
				yield { type: "done" as const };
			},
		};
		const store = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			provider,
			(message) => messages.push(message as SteeringServerMessage),
			store,
			{ workspaceRoot: root },
		);
		const prompt = (
			id: number,
			runId: string,
			clientMessageId: string,
			text: string,
		) =>
			server.receive({
				jsonrpc: "2.0",
				id,
				method: "session/prompt",
				params: {
					sessionId: "race",
					runId,
					clientMessageId,
					prompt: text,
				},
			});
		await prompt(1, "run-1", "message-1", "first");
		// This test interrupts a running model turn, not prompt setup.
		await waitFor(() => observed.includes("first"));
		await Promise.all([
			prompt(2, "run-2", "message-2", "second"),
			prompt(3, "run-3", "message-3", "third"),
		]);
		await prompt(4, "ignored-duplicate-run", "message-2", "second");
		expect(messages.find((message) => message.id === 4)?.result).toMatchObject({
			duplicate: true,
			queued: true,
			runId: "run-2",
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 5,
			method: "session/cancel",
			params: { sessionId: "race" },
		});
		await waitFor(
			() =>
				messages.filter(
					(message) =>
						message.method === "session/update" &&
						message.params.event.type === "done",
				).length === 2,
		);
		expect(observed).toEqual(["first", "second", "third"]);
		const lifecycle = messages
			.filter((message) => message.method === "session/update")
			.map((message) => `${message.params.runId}:${message.params.event.type}`);
		expect(lifecycle.indexOf("run-1:error")).toBeLessThan(
			lifecycle.indexOf("run-2:message_started"),
		);
		expect(lifecycle.indexOf("run-2:done")).toBeLessThan(
			lifecycle.indexOf("run-3:message_started"),
		);
		const session = await store.get("race");
		expect(session?.runs.map((run) => run.status)).toEqual([
			"cancelled",
			"completed",
			"completed",
		]);
		expect(session?.steeringQueue).toEqual([]);
	});

	it("queues a follow-up and ignores the retired multitaskEnabled flag", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-multitask-correction-"),
		);
		const messages: SteeringServerMessage[] = [];
		let releaseFirst!: () => void;
		const firstBlocked = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const server = new AgentServer(
			{
				async *complete(params: { prompt: string }) {
					if (params.prompt === "first task") await firstBlocked;
					yield { type: "done" as const };
				},
			},
			(message) => messages.push(message as SteeringServerMessage),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		try {
			await server.receive({
				jsonrpc: "2.0",
				id: 1,
				method: "session/prompt",
				params: { sessionId: "chat", runId: "first", prompt: "first task" },
			});
			await server.receive({
				jsonrpc: "2.0",
				id: 2,
				method: "session/prompt",
				params: {
					sessionId: "chat",
					runId: "correction",
					prompt: "Actually, use the other file",
					multitaskEnabled: true,
				},
			});
			expect(
				messages.find((message) => message.id === 2)?.result,
			).toMatchObject({
				queued: true,
				runId: "correction",
			});
			expect(Reflect.get(server, "taskScheduler").list("first")).toHaveLength(
				0,
			);
		} finally {
			releaseFirst();
		}
	});

	it("starts an idle follow-up immediately while checking for an empty steering queue", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-idle-followup-"));
		const messages: SteeringServerMessage[] = [];
		const store = new SessionStore(join(root, "sessions.json"));
		const originalHasQueuedSteering = store.hasQueuedSteering.bind(store);
		let blockNextRead = false;
		let enteredEmptyQueueCheck = false;
		let releaseEmptyQueueCheck!: () => void;
		const emptyQueueCheck = new Promise<void>((resolve) => {
			releaseEmptyQueueCheck = resolve;
		});
		vi.spyOn(store, "hasQueuedSteering").mockImplementation(async (...args) => {
			if (blockNextRead) {
				blockNextRead = false;
				enteredEmptyQueueCheck = true;
				await emptyQueueCheck;
			}
			return originalHasQueuedSteering(...args);
		});
		const server = new AgentServer(
			{
				async *complete() {
					yield { type: "done" as const };
				},
			},
			(message) => {
				messages.push(message as SteeringServerMessage);
				if (
					(message as SteeringServerMessage).method === "session/update" &&
					(message as SteeringServerMessage).params?.runId === "first" &&
					(message as SteeringServerMessage).params?.event.type === "done"
				)
					blockNextRead = true;
			},
			store,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "idle", runId: "first", prompt: "first" },
		});
		await waitFor(() => enteredEmptyQueueCheck);
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "session/prompt",
			params: { sessionId: "idle", runId: "second", prompt: "second" },
		});
		expect(messages.find((message) => message.id === 2)?.result).toMatchObject({
			queued: false,
			runId: "second",
		});
		releaseEmptyQueueCheck();
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.runId === "second" &&
					message.params.event.type === "done",
			),
		);
	});

	it("automatically resumes durable queued steering after daemon restart", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-steering-restart-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await store.beginRun("restart", "abandoned", "old work");
		await store.enqueueSteering({
			id: "queued-message",
			sessionId: "restart",
			runId: "queued-run",
			prompt: "continue after restart",
			context: [],
			criteria: [],
			maxFixIterations: 0,
		});
		const messages: SteeringServerMessage[] = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as SteeringServerMessage),
			store,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/get",
			params: { sessionId: "restart" },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.runId === "queued-run" &&
					message.params.event.type === "done",
			),
		);
		const session = await store.get("restart");
		expect(session?.runs.map((run) => run.status)).toEqual([
			"interrupted",
			"completed",
		]);
		expect(session?.messages.at(-2)?.content).toBe("continue after restart");
	});

	it("starts an older durable follow-up before accepting a newer prompt", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-steering-order-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await store.beginRun("backlog", "old", "old work");
		await store.enqueueSteering({
			id: "waiting-message",
			sessionId: "backlog",
			runId: "waiting-run",
			prompt: "waiting",
			context: [],
			criteria: [],
			maxFixIterations: 0,
		});
		const messages: SteeringServerMessage[] = [];
		const server = new AgentServer(
			{
				async *complete() {
					await new Promise((resolve) => setTimeout(resolve, 50));
					yield { type: "done" as const };
				},
			},
			(message) => messages.push(message as SteeringServerMessage),
			store,
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 9,
			method: "session/prompt",
			params: { sessionId: "backlog", runId: "new-run", prompt: "new" },
		});
		expect(messages.find((message) => message.id === 9)?.result).toMatchObject({
			queued: true,
			runId: "new-run",
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.runId === "new-run" &&
					message.params.event.type === "done",
			),
		);
		const started = messages
			.filter(
				(message) =>
					message.method === "session/update" &&
					message.params?.event.type === "message_started",
			)
			.map((message) => message.params?.runId);
		expect(started).toEqual(["waiting-run", "new-run"]);
	});

	it("keeps approvals bound to the original run while steering is queued", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-steering-approval-"));
		const messages: SteeringServerMessage[] = [];
		const provider = {
			async *complete(params: { prompt: string }) {
				if (params.prompt === "edit first") {
					yield {
						type: "tool_request" as const,
						request: {
							id: "bound-edit",
							tool: "writeFile" as const,
							path: "bound.txt",
							content: "safe",
						},
						reason: "requested edit",
					};
				}
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => messages.push(message as SteeringServerMessage),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "approval",
				runId: "original",
				prompt: "edit first",
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.event.type === "approval_request",
			),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "session/prompt",
			params: { sessionId: "approval", runId: "follow", prompt: "follow up" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "approval/decide",
			params: {
				sessionId: "approval",
				runId: "follow",
				requestId: "bound-edit",
				decision: "approve",
			},
		});
		expect(
			messages.find((message) => message.id === 3)?.error?.message,
		).toContain("not pending for this run");
		await server.receive({
			jsonrpc: "2.0",
			id: 4,
			method: "approval/decide",
			params: {
				sessionId: "approval",
				runId: "original",
				requestId: "bound-edit",
				decision: "approve",
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params.runId === "follow" &&
					message.params.event.type === "done",
			),
		);
		expect(await readFile(join(root, "bound.txt"), "utf8")).toBe("safe");
	});

	it("honors an 'Always' grant for a git command on a later, different invocation", async () => {
		// Regression test: decide() asks for both "execute" and "git" effects
		// on any git command, but the grant this server used to create from
		// an "Always" approval defaulted to just ["execute"] — a grant
		// missing "git" can never match a git command again, no matter how
		// well its command pattern matches. That silently made "Always" a
		// no-op for git specifically while appearing to work for other
		// commands.
		const root = await mkdtemp(join(tmpdir(), "hitchquill-always-git-"));
		const messages: SteeringServerMessage[] = [];
		let call = 0;
		const provider = {
			async *complete() {
				call++;
				yield {
					type: "tool_request" as const,
					request: {
						id: `git-${call}`,
						tool: "run" as const,
						command: "git",
						args:
							call === 1
								? ["show", "sha1:path/one.py"]
								: ["show", "sha2:path/two.py"],
					},
					reason: "requested git show",
				};
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => messages.push(message as SteeringServerMessage),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "review one" },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.event.type === "approval_request",
			),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "approval/decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: "git-1",
				decision: "approve",
				choice: "always",
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.runId === "r1" &&
					message.params.event.type === "done",
			),
		);
		messages.length = 0;
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r2",
				prompt: "allowlisted two",
				permissionMode: "allowlist",
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.runId === "r2" &&
					message.params.event.type === "done",
			),
		);
		expect(
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.event.type === "approval_request",
			),
		).toBe(false);
	});

	it("an 'Always' on a shell command covers the shell, however the next script is worded", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-always-shell-"));
		const messages: SteeringServerMessage[] = [];
		let call = 0;
		const scripts = [
			"echo one",
			"cd . && echo two | cat",
			"echo three; echo four",
		];
		const provider = {
			async *complete() {
				call++;
				yield {
					type: "tool_request" as const,
					request: {
						id: `sh-${call}`,
						tool: "run" as const,
						command: call % 2 ? "bash" : "/bin/bash",
						args: ["-c", scripts[(call - 1) % scripts.length] ?? "true"],
					},
					reason: "requested a shell command",
				};
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => messages.push(message as SteeringServerMessage),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
		);
		const asked = (runId: string) =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.runId === runId &&
					message.params.event.type === "approval_request",
			);
		const finished = (runId: string) =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.runId === runId &&
					message.params.event.type === "done",
			);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "one" },
		});
		await waitFor(() => asked("r1"));
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "approval/decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: "sh-1",
				decision: "approve",
				choice: "always",
			},
		});
		await waitFor(() => finished("r1"));
		for (const [index, runId] of ["r2", "r3"].entries()) {
			await server.receive({
				jsonrpc: "2.0",
				id: 10 + index,
				method: "session/prompt",
				params: {
					sessionId: "s1",
					runId,
					prompt: "next",
					permissionMode: "acceptEdits",
				},
			});
			await waitFor(() => finished(runId));
			expect(asked(runId), runId).toBe(false);
		}
	});

	it("does not let direct process or MCP entry points bypass always-ask", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-command-gate-"));
		const messages: Array<{
			id?: number;
			error?: { message?: string };
		}> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				commandPolicy: "always-ask",
				policy: {
					allowedEffects: ["read", "execute"],
					allowedHosts: [],
					allowedCommands: [process.execPath],
				},
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 50,
			method: "process/start",
			params: { command: process.execPath, args: ["-e", "0"] },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 51,
			method: "mcp/register",
			params: {
				id: "stdio",
				transport: { type: "stdio", command: process.execPath, args: [] },
				allowedTools: [],
			},
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 52,
			method: "terminal/create",
			params: { command: process.execPath, args: ["-e", "0"], owner: "agent" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 53,
			method: "terminal/resize",
			params: { terminalId: "missing", columns: 120, rows: 40 },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 54,
			method: "process/input",
			params: { sessionId: "unrelated", processId: "missing", data: "yes\n" },
		});
		expect(
			messages.find((message) => message.id === 50)?.error?.message,
		).toMatch(/requires interactive approval/);
		expect(
			messages.find((message) => message.id === 51)?.error?.message,
		).toMatch(/requires interactive approval/);
		expect(
			messages.find((message) => message.id === 52)?.error?.message,
		).toMatch(/requires interactive approval/);
		expect(
			messages.find((message) => message.id === 53)?.error?.message,
		).toMatch(/terminal not found/);
		expect(
			messages.find((message) => message.id === 54)?.error?.message,
		).toMatch(/chat process is no longer running/);
	});

	it("shares only an explicit redacted user-terminal snapshot", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-terminal-share-"));
		const messages: Array<{
			id?: number;
			result?: Record<string, unknown>;
			error?: { message?: string };
		}> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as (typeof messages)[number]),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, context: { secretPatterns: ["token-[a-z]+"] } },
		);
		try {
			await server.receive({
				jsonrpc: "2.0",
				id: 60,
				method: "terminal/share",
				params: {
					title: "User shell",
					content: "build failed token-secret",
					commandLine: "deploy --token token-secret",
				},
			});
			const terminalId = messages.find((message) => message.id === 60)?.result
				?.terminalId as string;
			expect(terminalId).toBeTruthy();
			await server.receive({
				jsonrpc: "2.0",
				id: 61,
				method: "terminal/snapshot",
				params: { terminalId },
			});
			expect(
				JSON.stringify(messages.find((message) => message.id === 61)?.result),
			).not.toContain("token-secret");
			await server.receive({
				jsonrpc: "2.0",
				id: 62,
				method: "terminal/write",
				params: { terminalId, data: "no" },
			});
			expect(messages.find((message) => message.id === 62)?.result).toEqual({
				written: false,
			});
			await server.receive({
				jsonrpc: "2.0",
				id: 63,
				method: "terminal/signal",
				params: { terminalId, signal: "SIGINT" },
			});
			expect(
				messages.find((message) => message.id === 63)?.error?.message,
			).toMatch(/agent-owned/);
		} finally {
			await server.shutdown();
		}
	});

	it("persists a bounded ordered ten-thousand-event replay across restart", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-replay-"));
		const eventPath = join(root, "events.jsonl");
		type ReplayMessage = {
			id?: number;
			method?: string;
			params?: { event?: { type?: string } };
			result?: {
				events: Array<{ sequence: number }>;
				complete: boolean;
			};
		};
		const messages: ReplayMessage[] = [];
		const provider = {
			async *complete() {
				for (let index = 0; index < 10_000; index++) {
					yield { type: "text" as const, text: `${index}` };
				}
				yield { type: "done" as const };
			},
		};
		const first = new AgentServer(
			provider,
			(message) => messages.push(message as ReplayMessage),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, sessionEventPath: eventPath },
		);
		await first.receive({
			jsonrpc: "2.0",
			id: 60,
			method: "session/prompt",
			params: {
				sessionId: "replay",
				runId: "run",
				prompt: "stream",
				context: [],
			},
		});
		// Streaming 10,000 events is CPU-bound: ~2.5 s idle, but 26 s on a loaded
		// CI runner. The budgets are generous so load never fails the test; a real
		// hang still does.
		await waitFor(
			() =>
				messages.some(
					(message) =>
						message.method === "session/update" &&
						message.params?.event?.type === "done",
				),
			{ timeoutMs: 100_000 },
		);
		await first.receive({
			jsonrpc: "2.0",
			id: 62,
			method: "session/events",
			params: { sessionId: "replay", runId: "run", cursor: 0, limit: 1 },
		});

		const replayMessages: ReplayMessage[] = [];
		const restarted = new AgentServer(
			provider,
			(message) => replayMessages.push(message as ReplayMessage),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, sessionEventPath: eventPath },
		);
		await restarted.receive({
			jsonrpc: "2.0",
			id: 61,
			method: "session/events",
			params: { sessionId: "replay", runId: "run", cursor: 0, limit: 10_000 },
		});
		const result = replayMessages.find((message) => message.id === 61)?.result;
		if (!result) throw new Error(JSON.stringify(replayMessages));
		expect(result.events).toHaveLength(10_000);
		expect(result.complete).toBe(true);
		expect(
			result.events.every(
				(event, index, events) =>
					index === 0 || event.sequence === events[index - 1].sequence + 1,
			),
		).toBe(true);
	}, 120_000);

	it("serves canonical run projections and lifecycle pages from one durable store", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-projection-"));
		const messages: Array<{
			id?: number;
			method?: string;
			params?: { event?: { type?: string } };
			result?: unknown;
		}> = [];
		const server = new AgentServer(
			{
				async *complete() {
					yield { type: "text" as const, text: "connected" };
					yield {
						type: "evidence" as const,
						criterion: "tests pass",
						kind: "test" as const,
						artifact: "pnpm test",
						digest: "test-digest",
					};
					yield { type: "done" as const };
				},
			},
			(message) => messages.push(message as (typeof messages)[number]),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				runStorePath: join(root, "runs.sqlite"),
				sessionEventPath: join(root, "legacy-events.jsonl"),
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 70,
			method: "session/prompt",
			params: { sessionId: "thread", runId: "run", prompt: "go", context: [] },
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.event?.type === "done",
			),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 71,
			method: "run/get",
			params: { runId: "run" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 72,
			method: "run/events",
			params: { runId: "run", cursor: 0, limit: 100 },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 73,
			method: "run/list",
			params: { threadId: "thread" },
		});
		expect(messages.find((message) => message.id === 71)?.result).toMatchObject(
			{
				status: "completed",
				identity: { threadId: "thread", runId: "run", kind: "primary" },
				artifacts: [
					{
						kind: "test",
						uri: "pnpm test",
						label: "tests pass",
						digest: "test-digest",
					},
				],
			},
		);
		const page = messages.find((message) => message.id === 72)?.result as {
			hasMore: boolean;
			gap: unknown;
			events: Array<{ schemaVersion: number; kind: string }>;
		};
		expect(page).toMatchObject({ hasMore: false, gap: null });
		expect(page.events.map((event) => event.kind)).toEqual([
			"run.started",
			"run.output",
			"run.output",
			"run.output",
			"run.artifact-attached",
			"run.output",
			"run.completed",
		]);
		expect(page.events.every((event) => event.schemaVersion === 1)).toBe(true);
		expect(messages.find((message) => message.id === 73)?.result).toMatchObject(
			[{ status: "completed", identity: { runId: "run" } }],
		);
	});

	it("persists an encrypted completed prompt lifecycle across daemon restart", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-run-encrypted-restart-"),
		);
		const runStorePath = join(root, "runs.sqlite");
		const sessionStorePath = join(root, "sessions.json");
		const prompt = "encrypted deterministic lifecycle prompt";
		const createServer = async (messages: SteeringServerMessage[]) => {
			const sessions = new SessionStore(sessionStorePath, {
				encryptionKey: TASK_ENCRYPTION_KEY,
			});
			await sessions.open();
			return new AgentServer(
				new DeterministicFakeProvider(),
				(message) => messages.push(message as SteeringServerMessage),
				sessions,
				{
					workspaceRoot: root,
					runStorePath,
					sessionEventPath: join(root, "legacy-events.jsonl"),
					sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
				},
			);
		};

		const messages: SteeringServerMessage[] = [];
		const server = await createServer(messages);
		await server.receive({
			jsonrpc: "2.0",
			id: 170,
			method: "session/prompt",
			params: {
				sessionId: "encrypted-thread",
				runId: "encrypted-run",
				prompt,
				context: [],
			},
		});
		await waitFor(() =>
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.event.type === "done",
			),
		);
		await server.shutdown();

		const bytes = await readFile(runStorePath);
		expect(bytes.includes(Buffer.from(prompt))).toBe(false);
		const database = new DatabaseSync(runStorePath, { readOnly: true });
		try {
			const kinds = database
				.prepare("SELECT kind FROM run_events ORDER BY sequence")
				.all()
				.map((row) => row.kind);
			expect(kinds[0]).toBe("run.started");
			expect(kinds).toContain("run.output");
			expect(kinds.at(-1)).toBe("run.completed");
			expect(
				database
					.prepare(
						"SELECT count(*) AS count FROM run_events WHERE payload NOT LIKE 'enc1:%'",
					)
					.get()?.count,
			).toBe(0);
			expect(
				database
					.prepare(
						"SELECT status, projection LIKE 'enc1:%' AS encrypted FROM run_index WHERE run_id = ?",
					)
					.get("encrypted-run"),
			).toMatchObject({ status: "completed", encrypted: 1 });
		} finally {
			database.close();
		}

		const replayMessages: SteeringServerMessage[] = [];
		const restarted = await createServer(replayMessages);
		await restarted.receive({
			jsonrpc: "2.0",
			id: 171,
			method: "run/get",
			params: { runId: "encrypted-run" },
		});
		await restarted.receive({
			jsonrpc: "2.0",
			id: 172,
			method: "run/events",
			params: { runId: "encrypted-run", cursor: 0, limit: 100 },
		});
		expect(
			replayMessages.find((message) => message.id === 171)?.result,
		).toMatchObject({
			status: "completed",
			identity: { threadId: "encrypted-thread" },
		});
		const replayResult = replayMessages.find((message) => message.id === 172)
			?.result as { events?: Array<{ kind: string }> } | undefined;
		expect(replayResult?.events).toBeDefined();
		const replayedKinds = (replayResult?.events ?? []).map(
			(event) => event.kind,
		);
		expect(replayedKinds[0]).toBe("run.started");
		expect(replayedKinds).toContain("run.output");
		expect(replayedKinds.at(-1)).toBe("run.completed");
		await restarted.shutdown();
	});

	it("imports legacy replay and projects interrupted runs as recovering", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-recovery-"));
		const sessions = new SessionStore(join(root, "sessions.json"));
		await sessions.beginRun("thread", "run", "unfinished");
		const eventPath = join(root, "legacy-events.jsonl");
		await writeFile(
			eventPath,
			`${JSON.stringify({
				sessionId: "thread",
				runId: "run",
				sequence: 0,
				event: { type: "run_started", messageId: "message", queued: false },
			})}\n`,
		);
		const messages: Array<{ id?: number; result?: unknown }> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as (typeof messages)[number]),
			sessions,
			{
				workspaceRoot: root,
				runStorePath: join(root, "runs.sqlite"),
				sessionEventPath: eventPath,
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 80,
			method: "run/get",
			params: { runId: "run" },
		});
		expect(messages.find((message) => message.id === 80)?.result).toMatchObject(
			{
				status: "recovering",
				recoveryReason: "daemon restarted while the run was in flight",
			},
		);
	});

	it("uses the persisted run identity during startup recovery when a saved session ID differs", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-run-identity-recovery-"),
		);
		const runStorePath = join(root, "runs.sqlite");
		const canonical = new RunStore(runStorePath);
		canonical.append("original-start", [
			{
				kind: "run.started",
				identity: {
					projectId: "original-project",
					threadId: "original-thread",
					runId: "shared-run",
					kind: "primary",
				},
			},
		]);
		canonical.close();
		const sessions = new SessionStore(join(root, "sessions.json"));
		await sessions.beginRun("stale-thread", "shared-run", "unfinished");
		const messages: Array<{ id?: number; result?: unknown; error?: unknown }> =
			[];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as (typeof messages)[number]),
			sessions,
			{ workspaceRoot: root, runStorePath },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 81,
			method: "run/get",
			params: { runId: "shared-run" },
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 82,
			method: "run/list",
			params: {},
		});
		expect(messages.find((message) => message.id === 81)?.result).toMatchObject(
			{
				status: "recovering",
				identity: { threadId: "original-thread" },
			},
		);
		expect(
			messages.find((message) => message.id === 82)?.error,
		).toBeUndefined();
		await server.shutdown();
	});

	it("routes auto mode only across provider-discovered models", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-auto-model-"));
		const selectedModels: Array<string | undefined> = [];
		const messages: SteeringServerMessage[] = [];
		const provider = {
			async listModels() {
				return [
					{ id: "hosted-opus", source: "openai-model" as const },
					{
						id: "hosted-opus-stopped",
						source: "openai-model" as const,
						state: "STOPPED",
					},
					{ id: "hosted-fable", source: "openai-model" as const },
					{ id: "other", source: "openai-model" as const },
				];
			},
			async *complete(params: { model?: string }) {
				selectedModels.push(params.model);
				yield { type: "done" as const };
			},
		};
		const sessions = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			provider,
			(message) => messages.push(message as SteeringServerMessage),
			sessions,
			{
				workspaceRoot: root,
				routing: {
					evaluations: [],
					autoMode: {
						enabled: true,
						preferences: {
							planning: [
								{ family: "missing", weight: 100 },
								{ family: "opus", weight: 1 },
							],
							implementation: [{ family: "other", weight: 1 }],
							documentation: [{ family: "other", weight: 1 }],
							exploration: [{ family: "other", weight: 1 }],
						},
					},
				},
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 70,
			method: "session/prompt",
			params: {
				sessionId: "auto",
				runId: "auto-run",
				prompt: "design a migration",
				mode: "plan",
				context: [],
			},
		});
		await waitFor(() => selectedModels.length === 1);
		expect(selectedModels).toEqual(["hosted-opus"]);
		expect((await sessions.get("auto"))?.activeModel).toBe("hosted-opus");
	});

	describe("Auto sorting by a small model (Configure Auto)", () => {
		const models = [
			{ id: "databricks-claude-haiku-5-5", source: "openai-model" as const },
			{ id: "databricks-claude-sonnet-5-5", source: "openai-model" as const },
			{ id: "databricks-claude-opus-5-5", source: "openai-model" as const },
		];
		const build = async (
			answer: string | Error,
			options: { classifierModel?: string } = {},
		) => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-auto-sort-"));
			const selected: Array<string | undefined> = [];
			const sortedWith: Array<string | undefined> = [];
			const replies: Array<Record<string, unknown>> = [];
			const provider = {
				async listModels() {
					return models;
				},
				async generateTitle(
					_prompt: string,
					_signal: AbortSignal,
					model?: string,
				) {
					sortedWith.push(model);
					if (answer instanceof Error) throw answer;
					return answer;
				},
				async *complete(params: { model?: string }) {
					selected.push(params.model);
					yield { type: "done" as const };
				},
			};
			const server = new AgentServer(
				provider,
				(message) => replies.push(message as Record<string, unknown>),
				new SessionStore(join(root, "sessions.json")),
				{
					workspaceRoot: root,
					routing: {
						evaluations: [],
						autoMode: {
							enabled: true,
							sortWithModel: true,
							classifierModel: options.classifierModel ?? "",
							categories: [
								{
									id: "sheets",
									name: "Spreadsheets",
									description: "Excel and CSV work",
									preferences: [{ family: "opus", weight: 1 }],
								},
							],
							preferences: {
								planning: [{ family: "sonnet", weight: 1 }],
								implementation: [{ family: "haiku", weight: 1 }],
								documentation: [{ family: "haiku", weight: 1 }],
								exploration: [{ family: "haiku", weight: 1 }],
							},
						},
					},
				},
			);
			return { server, selected, sortedWith, replies };
		};
		const run = async (
			ctx: Awaited<ReturnType<typeof build>>,
			id: string,
			prompt = "make a pivot of this csv",
		) => {
			await ctx.server.receive({
				jsonrpc: "2.0",
				id: 1,
				method: "session/prompt",
				params: { sessionId: id, runId: `${id}-run`, prompt, context: [] },
			});
			await waitFor(() => ctx.selected.length === 1);
		};

		it("uses the user's own category the sorting model names, and says so", async () => {
			const ctx = await build('{"category":"sheets","second":"planning"}');
			await run(ctx, "s1");
			expect(ctx.selected).toEqual(["databricks-claude-opus-5-5"]);
			expect(JSON.stringify(ctx.replies)).toContain(
				"Auto chose claude opus 5 5 · Spreadsheets",
			);
		});

		it("sorts with the model the user chose, and with a small one when none is chosen", async () => {
			const chosen = await build('{"category":"planning"}', {
				classifierModel: "databricks-claude-haiku-5-5",
			});
			await run(chosen, "s2");
			expect(chosen.sortedWith).toEqual(["databricks-claude-haiku-5-5"]);
			expect(chosen.selected).toEqual(["databricks-claude-sonnet-5-5"]);
			const auto = await build('{"category":"planning"}');
			await run(auto, "s3");
			// no choice made: the cheapest-class model the provider lists
			expect(auto.sortedWith[0]).toMatch(/haiku/);
		});

		it("falls back to the built-in rules when the sorting model fails or names nothing", async () => {
			for (const answer of [
				new Error("boom"),
				"not json",
				'{"category":null}',
			]) {
				const ctx = await build(answer);
				await run(ctx, `f-${String(answer).length}`, "design a migration");
				// the rules treat an inferred build request as implementation → haiku
				expect(ctx.selected).toEqual(["databricks-claude-haiku-5-5"]);
				expect(JSON.stringify(ctx.replies)).not.toContain("Auto chose");
			}
		});

		it("tells the test box which category and models, and why when it fell back", async () => {
			const ctx = await build('{"category":"sheets","second":"planning"}');
			await ctx.server.receive({
				jsonrpc: "2.0",
				id: 77,
				method: "config/autoRouting/test",
				params: { prompt: "pivot the csv" },
			});
			const ok = ctx.replies.find((r) => r.id === 77)?.result as Record<
				string,
				unknown
			>;
			expect(ok).toMatchObject({
				by: "model",
				categoryId: "sheets",
				categoryName: "Spreadsheets",
				runnerUp: "Planning",
				models: [{ family: "opus", share: 100 }],
			});
			const bad = await build(new Error("down"));
			await bad.server.receive({
				jsonrpc: "2.0",
				id: 78,
				method: "config/autoRouting/test",
				params: { prompt: "pivot the csv" },
			});
			const fell = bad.replies.find((r) => r.id === 78)?.result as Record<
				string,
				unknown
			>;
			expect(fell.by).toBe("rules");
			expect(String(fell.reason)).toContain("failed");
		});
	});

	it("switches to automatic model routing in place, without a restart", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-routing-live-"));
		const selectedModels: Array<string | undefined> = [];
		const replies: Array<{ id?: number; result?: unknown; error?: unknown }> =
			[];
		const provider = {
			async listModels() {
				return [
					{ id: "other", source: "openai-model" as const },
					{ id: "hosted-opus", source: "openai-model" as const },
				];
			},
			async *complete(params: { model?: string }) {
				selectedModels.push(params.model);
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => replies.push(message as (typeof replies)[number]),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, routing: { evaluations: [] } },
		);
		const unique = randomUUID();
		const prompt = (id: number) =>
			server.receive({
				jsonrpc: "2.0",
				id,
				method: "session/prompt",
				params: {
					sessionId: `live-${id}-${unique}`,
					runId: `live-run-${id}-${unique}`,
					prompt: "design a migration",
					mode: "plan",
					context: [],
				},
			});
		await prompt(60);
		await waitFor(() => selectedModels.length === 1);
		// Auto is off and nothing names a model: the first listed one.
		expect(selectedModels[0]).toBe("other");
		await server.receive({
			jsonrpc: "2.0",
			id: 61,
			method: "config/modelRouting",
			params: {
				enabled: true,
				strategy: "weighted",
				preferences: {
					planning: [{ family: "opus", weight: 1 }],
					implementation: [{ family: "other", weight: 1 }],
					documentation: [{ family: "other", weight: 1 }],
					exploration: [{ family: "other", weight: 1 }],
				},
			},
		});
		expect(replies.find((reply) => reply.id === 61)?.result).toEqual({
			applied: true,
		});
		await prompt(62);
		await waitFor(() => selectedModels.length === 2);
		expect(selectedModels[1]).toBe("hosted-opus");
		await server.receive({
			jsonrpc: "2.0",
			id: 63,
			method: "config/modelRouting",
			params: { enabled: true, preferences: { planning: "not a list" } },
		});
		expect(replies.find((reply) => reply.id === 63)?.error).toBeDefined();
	});

	it("runs a chat saved under a team_ name on the model's listed endpoint", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-renamed-endpoint-"));
		const unique = randomUUID();
		const selectedModels: Array<string | undefined> = [];
		const provider = {
			async listModels() {
				return [
					{
						id: "databricks-claude-sonnet-5-5",
						source: "openai-model" as const,
					},
					{ id: "databricks-gpt-5-6-sol", source: "openai-model" as const },
				];
			},
			async *complete(params: { model?: string }) {
				selectedModels.push(params.model);
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(provider, () => undefined, undefined, {
			workspaceRoot: root,
			eventStorePath: join(root, "events.json"),
		});
		for (const [id, model] of [
			[91, "team_claude-sonnet-5-5"],
			[92, "team_gpt-5_6-sol"],
			[93, "databricks-gpt-5-6-sol"],
		] as const)
			await server.receive({
				jsonrpc: "2.0",
				id,
				method: "session/prompt",
				params: {
					// Fresh ids: the run store outlives a test run, and a repeated
					// run id is answered as a duplicate without running.
					sessionId: `renamed-${id}-${unique}`,
					runId: `run-${id}-${unique}`,
					prompt: "hi",
					context: [],
					model,
				},
			});
		await waitFor(() => selectedModels.length === 3);
		expect(selectedModels.sort()).toEqual([
			"databricks-claude-sonnet-5-5",
			"databricks-gpt-5-6-sol",
			"databricks-gpt-5-6-sol",
		]);
	});

	it("runs read-only exploration sub-agents on the cheap model unless told to stay", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-subagent-explore-"));
		const selectedModels: Array<string | undefined> = [];
		const provider = {
			async listModels() {
				return [
					{ id: "hosted-opus", source: "openai-model" as const },
					{ id: "hosted-zhaiku", source: "openai-model" as const },
				];
			},
			async *complete(params: { model?: string }) {
				selectedModels.push(params.model);
				yield { type: "done" as const };
			},
		};
		const start = async (id: number, definitionId: string) => {
			const server = new AgentServer(provider, () => undefined, undefined, {
				workspaceRoot: root,
				eventStorePath: join(root, `events-${id}.json`),
			});
			await server.receive({
				jsonrpc: "2.0",
				id,
				method: "subagent/start",
				params: {
					commandId: `command-${id}`,
					parentRunId: "parent",
					definitionId,
					objective: "inspect",
					mode: "foreground",
					isolateWorktree: false,
				},
			});
		};
		resetUtilityModelCache();
		await start(81, "explore");
		await start(82, "generalPurpose");
		process.env.HITCHQUILL_SUBAGENT_EXPLORE_MODEL = "same";
		try {
			await start(83, "explore");
		} finally {
			delete process.env.HITCHQUILL_SUBAGENT_EXPLORE_MODEL;
		}
		expect(selectedModels[0]).toBe("hosted-zhaiku");
		expect(selectedModels[1]).not.toBe("hosted-zhaiku");
		expect(selectedModels[2]).not.toBe("hosted-zhaiku");
	});

	it("keeps configured subagent role policy authoritative over spawn suggestions", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-subagent-model-"));
		const selectedModels: Array<string | undefined> = [];
		const provider = {
			async listModels() {
				return [
					{
						id: "hosted-opus",
						source: "openai-model" as const,
						supportsTools: true,
					},
					{
						id: "hosted-sonnet",
						source: "openai-model" as const,
						supportsTools: false,
					},
					{
						id: "hosted-sonnet-stopped",
						source: "openai-model" as const,
						state: "STOPPED",
					},
				];
			},
			async *complete(params: { model?: string }) {
				selectedModels.push(params.model);
				yield { type: "text" as const, text: "done" };
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(provider, () => undefined, undefined, {
			workspaceRoot: root,
			eventStorePath: join(root, "subagent-events.json"),
			subagents: {
				modelPolicy: {
					default: { type: "inherit" },
					roles: {
						explore: { type: "family", family: "sonnet" },
						shell: { type: "family", family: "sonnet" },
					},
					taskCategories: {},
				},
			},
		});
		for (const [id, selection] of [
			[71, {}],
			[72, { modelFamily: "opus" }],
			[73, { model: "hosted-opus" }],
		] as const) {
			await server.receive({
				jsonrpc: "2.0",
				id,
				method: "subagent/start",
				params: {
					commandId: `command-${id}`,
					parentRunId: "parent",
					definitionId: "explore",
					objective: "inspect",
					mode: "foreground",
					isolateWorktree: false,
					...selection,
				},
			});
		}
		await server.receive({
			jsonrpc: "2.0",
			id: 74,
			method: "subagent/start",
			params: {
				commandId: "command-74",
				parentRunId: "parent",
				definitionId: "shell",
				objective: "run checks",
				mode: "foreground",
				isolateWorktree: false,
			},
		});
		expect(selectedModels).toEqual([
			"hosted-sonnet",
			"hosted-sonnet",
			"hosted-sonnet",
			"hosted-opus",
		]);
	});

	it("updates the sub-agent model for future starts without restarting the daemon", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-subagent-live-model-"),
		);
		const selectedModels: string[] = [];
		const replies: Array<{ id?: number; result?: unknown; error?: unknown }> =
			[];
		const server = new AgentServer(
			{
				async listModels() {
					return [
						{ id: "team_gpt-6_1-sol", source: "openai-model" as const },
						{ id: "team_gpt-6-luna", source: "openai-model" as const },
					];
				},
				async *complete(params: { model?: string }) {
					selectedModels.push(params.model ?? "");
					yield { type: "done" as const };
				},
			},
			(message) => replies.push(message as (typeof replies)[number]),
			undefined,
			{
				workspaceRoot: root,
				eventStorePath: join(root, "subagent-events.json"),
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 75,
			method: "config/subagentModelPolicy",
			params: {
				default: { type: "model", model: "team_gpt-6-luna" },
				roles: {},
				taskCategories: {},
			},
		});
		expect(replies.find((reply) => reply.id === 75)?.result).toEqual({
			applied: true,
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 76,
			method: "subagent/start",
			params: {
				commandId: "command-76",
				parentRunId: "parent",
				definitionId: "explore",
				objective: "inspect",
				mode: "foreground",
				isolateWorktree: false,
			},
		});
		expect(selectedModels).toEqual(["team_gpt-6-luna"]);
		await server.shutdown();
	});

	it("does not silently replace an unavailable configured sub-agent model with the parent model", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-subagent-fixed-model-"),
		);
		const messages: SteeringServerMessage[] = [];
		const server = new AgentServer(
			{
				async listModels() {
					return [{ id: "team_gpt-6_1-sol", source: "openai-model" as const }];
				},
				async *complete() {
					yield { type: "done" as const };
				},
			},
			(message) => messages.push(message as SteeringServerMessage),
			undefined,
			{
				workspaceRoot: root,
				eventStorePath: join(root, "subagent-events.json"),
				subagents: {
					modelPolicy: {
						default: { type: "model", model: "team_gpt-6_1-luna" },
						roles: {},
						taskCategories: {},
					},
				},
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 91,
			method: "subagent/start",
			params: {
				commandId: "fixed-model",
				parentRunId: "parent",
				definitionId: "explore",
				objective: "inspect",
				mode: "foreground",
				isolateWorktree: false,
			},
		});
		expect(
			messages.find((message) => message.id === 91)?.error?.message,
		).toContain("refusing to silently use the parent model");
	});

	it("inherits the concrete parent routing decision for subagents", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-subagent-inherit-"));
		const selectedModels: Array<string | undefined> = [];
		const messages: SteeringServerMessage[] = [];
		const provider = {
			async listModels() {
				return [
					{ id: "hosted-opus", source: "openai-model" as const },
					{ id: "hosted-sonnet", source: "openai-model" as const },
				];
			},
			async *complete(params: { model?: string }) {
				selectedModels.push(params.model);
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => messages.push(message as SteeringServerMessage),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				eventStorePath: join(root, "subagent-events.json"),
				routing: {
					evaluations: [],
					autoMode: {
						enabled: true,
						preferences: {
							planning: [{ family: "opus", weight: 1 }],
							implementation: [{ family: "sonnet", weight: 1 }],
							documentation: [{ family: "sonnet", weight: 1 }],
							exploration: [{ family: "sonnet", weight: 1 }],
						},
					},
				},
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 74,
			method: "session/prompt",
			params: {
				sessionId: "parent-session",
				runId: "parent-run",
				prompt: "plan the work",
				mode: "plan",
				context: [],
			},
		});
		await waitFor(() => selectedModels.length === 1);
		await server.receive({
			jsonrpc: "2.0",
			id: 75,
			method: "subagent/start",
			params: {
				commandId: "command-75",
				parentRunId: "parent-run",
				definitionId: "explore",
				objective: "inspect the plan",
				mode: "foreground",
				isolateWorktree: false,
			},
		});
		expect(selectedModels).toEqual(["hosted-opus", "hosted-opus"]);
	});

	it("fails read-only child commands closed instead of writing without a sandbox", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-readonly-child-"));
		const provider = {
			async *complete() {
				yield {
					type: "tool_request" as const,
					request: {
						id: "attempt-write",
						tool: "run" as const,
						command: "/bin/sh",
						args: ["-c", "printf unsafe > marker.txt"],
					},
					reason: "attempt a filesystem mutation through a process",
				};
				yield { type: "done" as const };
			},
		};
		const responses: Array<{ id?: number; result?: unknown; error?: unknown }> =
			[];
		const server = new AgentServer(
			provider,
			(message) => responses.push(message as (typeof responses)[number]),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				eventStorePath: join(root, "subagent-events.json"),
				commandPolicy: "always-run",
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 750,
			method: "subagent/start",
			params: {
				commandId: "readonly-write-attempt",
				parentRunId: "parent-run",
				definitionId: "explore",
				objective: "inspect without mutation",
				mode: "foreground",
				isolateWorktree: false,
			},
		});
		expect(
			responses.find((response) => response.id === 750)?.error,
		).toBeUndefined();
		await server.receive({
			jsonrpc: "2.0",
			id: 751,
			method: "run/list",
			params: { parentRunId: "parent-run" },
		});
		expect(
			responses.find((response) => response.id === 751)?.result,
		).toMatchObject([
			{
				status: "completed",
				identity: { kind: "child", parentRunId: "parent-run" },
			},
		]);
		await expect(
			readFile(join(root, "marker.txt"), "utf8"),
		).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("keeps a requested Jira ticket lookup in the parent chat", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-inline-jira-"));
		const updates: Array<{
			type?: string;
			result?: string;
			event?: { type?: string };
		}> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: {
							id: "read-jira-child",
							tool: "task",
							description: "Read Jira issue details",
							subagentType: "explore",
							prompt: "Read PROJ-1657 and summarize the ticket",
							runInBackground: true,
						},
						reason: "Find the ticket",
					},
					{ type: "done" },
				],
			}),
			(message) => {
				const event = (
					message as { params?: { event?: (typeof updates)[number] } }
				).params?.event;
				if (event) updates.push(event);
			},
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
				eventStorePath: join(root, "events.json"),
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "ticket-chat",
				runId: "ticket-run",
				prompt:
					"Fix the issue in this ticket: https://example.atlassian.net/browse/PROJ-1657",
			},
		});
		await waitFor(() => updates.some((event) => event.type === "done"));
		expect(updates.some((event) => event.type === "task")).toBe(false);
		expect(
			updates.some(
				(event) =>
					event.type === "tool_result" &&
					event.result?.includes("Handle this prerequisite in the parent chat"),
			),
		).toBe(true);
		await server.shutdown();
	});

	it("spawns multitask workers through task/spawn RPC", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-spawn-"));
		const taskEvents: Array<{ type: string; taskId?: string }> = [];
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete() {
				yield { type: "text" as const, text: "worker done" };
				yield { type: "done" as const };
			},
		};
		const responses: Array<{ id?: number; result?: unknown; error?: unknown }> =
			[];
		const sendingServer = new AgentServer(
			provider,
			(message) => {
				const parsed = message as {
					id?: number;
					result?: unknown;
					error?: unknown;
					method?: string;
					params?: { event?: { event?: { type: string; taskId?: string } } };
				};
				responses.push(parsed);
				if (
					parsed.method === "session/update" &&
					parsed.params?.event?.event?.type
				) {
					taskEvents.push(parsed.params.event.event);
				}
			},
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				eventStorePath: join(root, "task-events.json"),
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await sendingServer.receive({
			jsonrpc: "2.0",
			id: 901,
			method: "task/spawn",
			params: {
				commandId: "task-command-1",
				parentRunId: "parent-run",
				sessionId: "session-1",
				description: "Explore repo",
				subagentType: "explore",
				prompt: "List top-level packages",
				runInBackground: true,
			},
		});
		const spawnResponse = responses.find(
			(item) => item.id === 901 || item.id === "901",
		);
		expect(spawnResponse?.error).toBeUndefined();
		expect(spawnResponse?.result).toMatchObject({
			task: {
				description: "Explore repo",
				status: expect.stringMatching(/queued|running/),
			},
		});
		await waitFor(() => taskEvents.some((event) => event.type === "started"));
	});

	it("restores completed task status and output after daemon restart", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-restart-"));
		const eventStorePath = join(root, "subagent-events.json");
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete() {
				yield { type: "text" as const, text: "persisted worker output" };
				yield { type: "done" as const };
			},
		};
		type Response = {
			id?: number;
			result?: {
				task?: { taskId: string; status: string };
				status?: string;
				result?: string;
			};
		};
		const firstMessages: Response[] = [];
		const first = new AgentServer(
			provider,
			(message) => firstMessages.push(message as Response),
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				eventStorePath,
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await first.receive({
			jsonrpc: "2.0",
			id: 950,
			method: "task/spawn",
			params: {
				commandId: "restart-task",
				parentRunId: "parent-run",
				sessionId: "session-1",
				description: "Survive restart",
				subagentType: "explore",
				prompt: "Produce durable output",
				runInBackground: true,
			},
		});
		const taskId = firstMessages.find((message) => message.id === 950)?.result
			?.task?.taskId;
		expect(taskId).toBeTruthy();
		let requestId = 951;
		await waitFor(() => {
			void first.receive({
				jsonrpc: "2.0",
				id: requestId++,
				method: "task/status",
				params: { taskId },
			});
			return firstMessages.some(
				(message) =>
					message.id !== 950 && message.result?.task?.status === "completed",
			);
		});
		await first.shutdown();
		const schedulerDisk = await readFile(
			join(root, ".hitchquill", "task-scheduler.json"),
			"utf8",
		);
		expect(schedulerDisk).toContain(
			"hitchquill-encrypted-task-scheduler-store",
		);
		expect(schedulerDisk).not.toContain("Produce durable output");
		expect(schedulerDisk).not.toContain("persisted worker output");

		const restartedMessages: Response[] = [];
		const restarted = new AgentServer(
			provider,
			(message) => restartedMessages.push(message as Response),
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				eventStorePath,
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await restarted.receive({
			jsonrpc: "2.0",
			id: 990,
			method: "task/status",
			params: { taskId },
		});
		await restarted.receive({
			jsonrpc: "2.0",
			id: 991,
			method: "task/result",
			params: { taskId, includeTranscript: false },
		});
		expect(
			restartedMessages.find((message) => message.id === 990)?.result,
		).toMatchObject({ task: { taskId, status: "completed" } });
		expect(
			restartedMessages.find((message) => message.id === 991)?.result,
		).toMatchObject({
			status: "completed",
			result: "persisted worker output",
		});
		await restarted.shutdown();
	});

	it("streams a subagent's tool activity as task progress and builds a full transcript", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-task-transcript-"));
		await writeFile(join(root, "notes.txt"), "hello", "utf8");
		const taskEvents: Array<{
			type: string;
			taskId?: string;
			message?: string;
		}> = [];
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete() {
				yield {
					type: "tool_request" as const,
					request: {
						id: "explore-read",
						tool: "readFile" as const,
						path: "notes.txt",
					},
					reason: "inspect notes",
				};
				yield { type: "text" as const, text: "notes look fine" };
				yield { type: "done" as const };
			},
		};
		const responses: Array<{ id?: number; result?: unknown; error?: unknown }> =
			[];
		const sendingServer = new AgentServer(
			provider,
			(message) => {
				const parsed = message as {
					id?: number;
					result?: unknown;
					error?: unknown;
					method?: string;
					params?: {
						event?: {
							event?: { type: string; taskId?: string; message?: string };
						};
					};
				};
				responses.push(parsed);
				if (
					parsed.method === "session/update" &&
					parsed.params?.event?.event?.type
				) {
					taskEvents.push(parsed.params.event.event);
				}
			},
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				eventStorePath: join(root, "task-events.json"),
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await sendingServer.receive({
			jsonrpc: "2.0",
			id: 902,
			method: "task/spawn",
			params: {
				commandId: "task-command-transcript",
				parentRunId: "parent-run-transcript",
				sessionId: "session-transcript",
				description: "Explore notes",
				subagentType: "explore",
				prompt: "Read notes.txt",
				runInBackground: true,
			},
		});
		const spawnResponse = responses.find((item) => item.id === 902) as
			| { result?: { task?: { taskId?: string } } }
			| undefined;
		const taskId = spawnResponse?.result?.task?.taskId;
		expect(taskId).toBeTruthy();
		await waitFor(() =>
			taskEvents.some(
				(event) =>
					event.type === "progress" &&
					event.message?.includes("Running readFile: notes.txt"),
			),
		);
		await waitFor(() =>
			taskEvents.some(
				(event) =>
					event.type === "progress" &&
					event.message?.includes("Finished readFile"),
			),
		);
		await waitFor(() => taskEvents.some((event) => event.type === "completed"));
		await sendingServer.receive({
			jsonrpc: "2.0",
			id: 903,
			method: "task/result",
			params: { taskId, includeTranscript: true },
		});
		const resultResponse = responses.find((item) => item.id === 903) as
			| { result?: { result?: string } }
			| undefined;
		expect(resultResponse?.result?.result).toContain(
			"Objective: Read notes.txt",
		);
		expect(resultResponse?.result?.result).toContain(
			"Running readFile: notes.txt",
		);
		expect(resultResponse?.result?.result).toContain("Finished readFile");
		expect(resultResponse?.result?.result).toContain("notes look fine");
	});

	it("lets an unrestricted isolated subagent use explicit paths outside its worktree", async () => {
		const parent = await mkdtemp(
			join(tmpdir(), "hitchquill-subagent-external-"),
		);
		const root = join(parent, "workspace");
		const external = join(parent, "artifacts");
		await mkdir(root);
		await mkdir(external);
		await writeFile(join(external, "input.txt"), "external input\n");
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: root, encoding: "utf8" });
		git("init");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		await writeFile(join(root, "source.txt"), "initial\n");
		git("add", "source.txt");
		git("commit", "-m", "initial");
		const messages: Array<{
			method?: string;
			params?: {
				event?: {
					type?: string;
					event?: { type?: string; message?: string };
				};
			};
			error?: unknown;
		}> = [];
		let parentCalls = 0;
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete(params: { sessionId?: string }) {
				if (params.sessionId?.startsWith("subagent:")) {
					yield {
						type: "tool_request" as const,
						request: {
							id: "outside-list",
							tool: "listDir" as const,
							path: external,
						},
						reason: "Inspect the external artifact directory",
					};
					yield {
						type: "tool_request" as const,
						request: {
							id: "outside-read",
							tool: "readFile" as const,
							path: join(external, "input.txt"),
						},
						reason: "Read the external artifact",
					};
					yield {
						type: "tool_request" as const,
						request: {
							id: "outside-grep",
							tool: "grepSearch" as const,
							pattern: "external input",
							path: external,
							limit: 10,
						},
						reason: "Search the external artifact",
					};
					yield {
						type: "tool_request" as const,
						request: {
							id: "outside-write",
							tool: "writeFile" as const,
							path: join(external, "output.txt"),
							content: "written by child\n",
						},
						reason: "Write the external artifact",
					};
					yield {
						type: "tool_request" as const,
						request: {
							id: "outside-run",
							tool: "run" as const,
							command: "pwd",
							args: [],
							cwd: external,
						},
						reason: "Run from the external directory",
					};
					yield { type: "text" as const, text: "Done" };
					yield { type: "done" as const };
					return;
				}
				if (parentCalls++ === 0) {
					yield {
						type: "tool_request" as const,
						request: {
							id: "spawn-child",
							tool: "task" as const,
							description: "Inspect external artifact",
							subagentType: "generalPurpose" as const,
							prompt: "Inspect the external artifact",
							runInBackground: true,
						},
					};
				}
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => messages.push(message),
			new SessionStore(join(parent, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				commandPolicy: "always-run",
				eventStorePath: join(parent, "task-events.json"),
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r1",
				prompt: "Delegate",
				permissionMode: "unrestricted",
			},
		});
		// The turn ends with its answer; the background child finishes later.
		await waitFor(
			() =>
				messages.some(
					(message) =>
						message.method === "session/update" &&
						message.params?.event?.type === "task" &&
						message.params.event.event?.type === "completed",
				),
			6_000,
		);
		let output: string;
		try {
			output = await readFile(join(external, "output.txt"), "utf8");
		} catch (error) {
			throw new Error(
				`Subagent did not write outside worktree: ${JSON.stringify(messages.map((message) => message.params?.event ?? message.error).filter(Boolean))}`,
				{ cause: error },
			);
		}
		expect(output).toBe("written by child\n");
		const taskEvents = messages
			.filter((message) => message.method === "session/update")
			.map((message) => message.params?.event?.event)
			.filter(Boolean);
		expect(taskEvents).toContainEqual(
			expect.objectContaining({ type: "completed" }),
		);
		const progress = taskEvents
			.filter((event) => event.type === "progress")
			.map((event) => event.message);
		for (const tool of [
			"listDir",
			"readFile",
			"grepSearch",
			"writeFile",
			"run",
		])
			expect(progress).toContainEqual(
				expect.stringContaining(`Finished ${tool}`),
			);
		expect(JSON.stringify(taskEvents)).not.toContain("outside the workspace");
		await server.shutdown();
	}, 15_000);

	it("does not impose a workspace path boundary on sandbox-mode subagents", async () => {
		const parent = await mkdtemp(
			join(tmpdir(), "hitchquill-subagent-sandbox-"),
		);
		const root = join(parent, "workspace");
		const isolated = join(root, "isolated");
		await mkdir(isolated, { recursive: true });
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			undefined,
			{ workspaceRoot: root },
		);
		const tool = server as unknown as {
			executeListDirTool(
				params: unknown,
				request: unknown,
				reason: string,
				workspaceRootOverride: string,
			): Promise<string>;
		};
		await expect(
			tool.executeListDirTool(
				{ sessionId: "child", runId: "child-run", permissionMode: "sandbox" },
				{ id: "outside-list", tool: "listDir", path: ".." },
				"Inspect parent",
				isolated,
			),
		).resolves.toContain('"name": "isolated"');
	});

	it("completes a background subagent on the provider's terminal event", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-subagent-done-"));
		const taskEvents: string[] = [];
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete() {
				yield { type: "text" as const, text: "Final report" };
				yield { type: "done" as const };
				// The provider has produced its terminal event; completion must not
				// depend on another iterator pull or slow generator cleanup.
				await new Promise<never>(() => undefined);
			},
		};
		const responses: Array<{ id?: number; result?: unknown }> = [];
		const server = new AgentServer(
			provider,
			(message) => {
				const value = message as {
					id?: number;
					result?: unknown;
					method?: string;
					params?: { event?: { event?: { type?: string } } };
				};
				responses.push(value);
				if (
					value.method === "session/update" &&
					value.params?.event?.event?.type
				)
					taskEvents.push(value.params.event.event.type);
			},
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				eventStorePath: join(root, "task-events.json"),
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 910,
			method: "task/spawn",
			params: {
				commandId: "done-event-task",
				parentRunId: "parent-done-event",
				sessionId: "session-done-event",
				description: "Finish promptly",
				subagentType: "explore",
				prompt: "Return a short report",
				runInBackground: true,
			},
		});
		const taskId = (
			responses.find((value) => value.id === 910)?.result as
				| { task?: { taskId?: string } }
				| undefined
		)?.task?.taskId;
		expect(taskId).toBeTruthy();
		await waitFor(() => taskEvents.includes("completed"));
		await server.receive({
			jsonrpc: "2.0",
			id: 911,
			method: "task/status",
			params: { taskId },
		});
		expect(responses.find((value) => value.id === 911)?.result).toMatchObject({
			task: { status: "completed" },
		});
		await server.shutdown();
	});

	it("keeps a headless run open until its background child settles", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-parent-child-"));
		let finishChild!: () => void;
		const childGate = new Promise<void>((resolve) => {
			finishChild = resolve;
		});
		const events: Array<{
			runId?: string;
			type?: string;
			event?: { type?: string };
		}> = [];
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete(params: { sessionId?: string }) {
				if (params.sessionId?.startsWith("subagent:")) {
					await childGate;
					yield { type: "text" as const, text: "Child result" };
					yield { type: "done" as const };
					return;
				}
				yield {
					type: "tool_request" as const,
					request: {
						id: "background-child",
						tool: "task" as const,
						description: "Inspect child work",
						subagentType: "explore" as const,
						prompt: "Return a result",
						runInBackground: true,
					},
					reason: "Parallel work",
				};
				yield { type: "text" as const, text: "Parent response" };
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => {
				const value = message as {
					method?: string;
					params?: {
						runId?: string;
						event?: { type?: string; event?: { type?: string } };
					};
				};
				if (value.method === "session/update" && value.params?.event)
					events.push({ runId: value.params.runId, ...value.params.event });
			},
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				eventStorePath: join(root, "task-events.json"),
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 920,
			method: "session/prompt",
			params: {
				sessionId: "parent-child-session",
				runId: "parent-child-run",
				prompt: "Delegate then finish",
				context: [],
				waitForBackgroundTasks: true,
			},
		});
		await waitFor(() =>
			events.some(
				(item) => item.runId === "parent-child-run" && item.type === "text",
			),
		);
		expect(
			events.some(
				(item) => item.runId === "parent-child-run" && item.type === "done",
			),
		).toBe(false);
		finishChild();
		await waitFor(() =>
			events.some(
				(item) => item.runId === "parent-child-run" && item.type === "done",
			),
		);
		expect(events.some((item) => item.event?.type === "completed")).toBe(true);
		expect(events.some((item) => item.type === "task_report")).toBe(true);
		await server.shutdown();
	});

	it("hands a headless run its sub-agents' results before it ends", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-headless-results-"));
		const events: Array<{ runId?: string; type?: string; text?: string }> = [];
		let read: Array<{ content: string }> = [];
		let parentCalls = 0;
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete(
				params: { sessionId?: string },
				_signal: AbortSignal,
				hooks?: {
					awaitBackgroundResults?: () => Promise<Array<{ content: string }>>;
				},
			) {
				if (params.sessionId?.startsWith("subagent:")) {
					yield { type: "text" as const, text: "Review of MR 1 is ready" };
					yield { type: "done" as const };
					return;
				}
				parentCalls++;
				yield {
					type: "tool_request" as const,
					request: {
						id: "background-review",
						tool: "task" as const,
						description: "Review MR 1",
						subagentType: "explore" as const,
						prompt: "Review it",
						runInBackground: true,
					},
					reason: "Parallel work",
				};
				yield { type: "text" as const, text: "I'll post it when it returns." };
				read = (await hooks?.awaitBackgroundResults?.()) ?? [];
				yield { type: "text" as const, text: "Posted it." };
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => {
				const value = message as {
					method?: string;
					params?: { runId?: string; event?: { type?: string; text?: string } };
				};
				if (value.method === "session/update" && value.params?.event)
					events.push({ runId: value.params.runId, ...value.params.event });
			},
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				eventStorePath: join(root, "task-events.json"),
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 921,
			method: "session/prompt",
			params: {
				sessionId: "headless-results-session",
				runId: "headless-results-run",
				prompt: "Review the queue",
				context: [],
				waitForBackgroundTasks: true,
			},
		});
		await waitFor(() =>
			events.some(
				(item) => item.runId === "headless-results-run" && item.type === "done",
			),
		);
		expect(read).toHaveLength(1);
		expect(read[0]?.content).toContain("Review of MR 1 is ready");
		// No wake-up turn after it: nobody reads one.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(parentCalls).toBe(1);
		expect(
			events.filter((item) => item.type === "run_started").map((e) => e.runId),
		).toEqual(["headless-results-run"]);
		await server.shutdown();
	});

	it("hands a headless run each sub-agent's result as it finishes, not all at the end", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-headless-each-"));
		const events: Array<{ runId?: string; type?: string }> = [];
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		const reads: string[][] = [];
		let slowStillRunningAtFirstRead = false;
		let slowDone = false;
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete(
				params: { sessionId?: string; prompt?: string },
				_signal: AbortSignal,
				hooks?: {
					awaitBackgroundResults?: () => Promise<Array<{ content: string }>>;
				},
			) {
				if (params.sessionId?.startsWith("subagent:")) {
					if (params.prompt?.includes("slow")) {
						await slowGate;
						slowDone = true;
						yield { type: "text" as const, text: "slow result" };
					} else yield { type: "text" as const, text: "fast result" };
					yield { type: "done" as const };
					return;
				}
				for (const [id, prompt] of [
					["fast", "fast one"],
					["slow", "slow one"],
				] as const)
					yield {
						type: "tool_request" as const,
						request: {
							id,
							tool: "task" as const,
							description: `Review ${id}`,
							subagentType: "explore" as const,
							prompt,
							runInBackground: true,
						},
						reason: "Parallel work",
					};
				yield { type: "text" as const, text: "Started both." };
				const first = (await hooks?.awaitBackgroundResults?.()) ?? [];
				slowStillRunningAtFirstRead = !slowDone;
				reads.push(first.map((item) => item.content));
				releaseSlow();
				const second = (await hooks?.awaitBackgroundResults?.()) ?? [];
				reads.push(second.map((item) => item.content));
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => {
				const value = message as {
					method?: string;
					params?: { runId?: string; event?: { type?: string } };
				};
				if (value.method === "session/update" && value.params?.event)
					events.push({ runId: value.params.runId, ...value.params.event });
			},
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				eventStorePath: join(root, "task-events.json"),
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 922,
			method: "session/prompt",
			params: {
				sessionId: "headless-each-session",
				runId: "headless-each-run",
				prompt: "Review the queue",
				context: [],
				waitForBackgroundTasks: true,
			},
		});
		await waitFor(() =>
			events.some(
				(item) => item.runId === "headless-each-run" && item.type === "done",
			),
		);
		expect(slowStillRunningAtFirstRead).toBe(true);
		expect(reads[0]?.join("\n")).toContain("fast result");
		expect(reads[0]?.join("\n")).not.toContain("slow result");
		expect(reads[0]?.join("\n")).toContain(
			"Finish what you are in the middle of",
		);
		expect(reads[1]?.join("\n")).toContain("slow result");
		await server.shutdown();
	});

	it("ends a chat's turn with its answer and wakes it when the background child finishes", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-parent-child-wake-"));
		let finishChild!: () => void;
		const childGate = new Promise<void>((resolve) => {
			finishChild = resolve;
		});
		const events: Array<{
			runId?: string;
			type?: string;
			text?: string;
			prompt?: string;
		}> = [];
		let parentCalls = 0;
		const provider = {
			async listModels() {
				return [{ id: "hosted-sonnet", source: "openai-model" as const }];
			},
			async *complete(params: { sessionId?: string }) {
				if (params.sessionId?.startsWith("subagent:")) {
					await childGate;
					yield { type: "text" as const, text: "Child result" };
					yield { type: "done" as const };
					return;
				}
				parentCalls++;
				if (parentCalls > 1) {
					yield { type: "text" as const, text: "Carried on" };
					yield { type: "done" as const };
					return;
				}
				yield {
					type: "tool_request" as const,
					request: {
						id: "background-child",
						tool: "task" as const,
						description: "Inspect child work",
						subagentType: "explore" as const,
						prompt: "Return a result",
						runInBackground: true,
					},
					reason: "Parallel work",
				};
				yield { type: "text" as const, text: "Parent response" };
				yield { type: "done" as const };
			},
		};
		const server = new AgentServer(
			provider,
			(message) => {
				const value = message as {
					method?: string;
					params?: {
						runId?: string;
						event?: { type?: string; text?: string; prompt?: string };
					};
				};
				if (value.method === "session/update" && value.params?.event)
					events.push({ runId: value.params.runId, ...value.params.event });
			},
			new SessionStore(join(root, "sessions.json"), {
				encryptionKey: TASK_ENCRYPTION_KEY,
			}),
			{
				workspaceRoot: root,
				eventStorePath: join(root, "task-events.json"),
				sessionStore: { encryptionKey: TASK_ENCRYPTION_KEY },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 921,
			method: "session/prompt",
			params: {
				sessionId: "parent-child-wake-session",
				runId: "parent-child-wake-run",
				prompt: "Delegate then finish",
				context: [],
			},
		});
		// The turn ends with its answer while the child is still working.
		await waitFor(() =>
			events.some(
				(item) =>
					item.runId === "parent-child-wake-run" && item.type === "done",
			),
		);
		expect(events.some((item) => item.type === "task_report")).toBe(false);
		finishChild();
		await waitFor(() => events.some((item) => item.type === "task_report"));
		// The finished result wakes the chat with a new turn that reads it.
		await waitFor(() =>
			events.some(
				(item) =>
					item.runId !== "parent-child-wake-run" &&
					item.type === "text" &&
					item.text === "Carried on",
			),
		);
		const queued = events.find((item) => item.type === "message_queued");
		expect(queued?.prompt).toContain(
			"background sub-agent work you started has finished",
		);
		expect(queued?.prompt).toContain("Child result");
		await server.shutdown();
	});

	it("serves session/summary via provider.generateSummary", async () => {
		const messages: Array<{ id?: number; result?: { summary: string } }> = [];
		const provider = {
			async *complete() {
				yield { type: "done" as const };
			},
			async generateSummary(
				priorSummary: string | undefined,
				newMessages: Array<{ role: string; text: string }>,
			) {
				return `${priorSummary ?? "(none)"} + ${newMessages.length} new`;
			},
		};
		const server = new AgentServer(provider, (message) =>
			messages.push(message as { id?: number; result?: { summary: string } }),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/summary",
			params: {
				priorSummary: "Prior.",
				newMessages: [{ role: "user", text: "hi" }],
			},
		});
		expect(messages).toMatchObject([
			{ id: 1, result: { summary: "Prior. + 1 new" } },
		]);
	});

	it("includes bounded archived context when generating a provider compaction summary", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-archived-summary-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await store.create({ id: "s1" });
		await store.addMessage("s1", {
			role: "user",
			content: "The newer request changes the release target to main.",
		});
		const session = await store.get("s1");
		expect(session).toBeDefined();
		if (!session) return;
		session.historySummary = {
			text: `Earlier decisions: ${"older detail ".repeat(2_000)}retain tests`,
			updatedAt: new Date().toISOString(),
		};
		session.taskHandoff = {
			user: "Ship the reviewed fix and preserve the migration backup.",
			assistant:
				"Implemented the migration; the remaining work is CI verification.",
			updatedAt: new Date().toISOString(),
		};
		let prompt = "";
		const server = new AgentServer(
			{
				async *complete(request: { prompt: string }) {
					prompt = request.prompt;
					yield { type: "text" as const, text: "summary" };
					yield { type: "done" as const };
				},
			},
			() => undefined,
			store,
			{ workspaceRoot: root },
		);
		const summarize = Reflect.get(server, "createProviderSummary") as (
			...args: unknown[]
		) => Promise<string>;
		expect(await summarize.call(server, session, undefined, 500)).toBe(
			"summary",
		);
		expect(prompt).toContain("retain tests");
		expect(prompt).toContain("Ship the reviewed fix");
		expect(prompt).toContain("remaining work is CI verification");
		expect(prompt).toContain("newer request changes the release target");
		expect(prompt.indexOf("Prior retained context:")).toBeLessThan(
			prompt.indexOf("Recent transcript:"),
		);
		expect(prompt.length).toBeLessThan(10_000);
	});

	it("resumes a checkpointed chat through provider compaction without dropping its handoff", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-checkpoint-resume-"));
		const store = new SessionStore(join(root, "sessions.json"), {
			encryptionKey: "checkpoint-resume-test-key",
			historyChunkBytes: 1_000,
			activeSessionTargetBytes: 2_500,
			maxReadableSessionBytes: 10_000,
		});
		await store.create({ id: "long-chat", title: "Retain this title" });
		for (let index = 0; index < 8; index++) {
			await store.addMessage("long-chat", {
				role: index % 2 ? "assistant" : "user",
				content:
					index === 0
						? `ORIGINAL_GOAL: preserve the database migration. ${"x".repeat(800)}`
						: `step ${index}: ${"x".repeat(800)}`,
			});
		}
		await store.addMessage("long-chat", {
			role: "user",
			content: "NEW_GOAL: verify CI before shipping.",
		});
		const checkpoint = await store.get("long-chat");
		expect(checkpoint?.historySegments?.length).toBeGreaterThan(0);
		expect(checkpoint?.taskHandoff).toBeDefined();
		let providerPrompt = "";
		const responses: Array<{
			id?: number;
			result?: { id?: string; content?: string };
			error?: unknown;
		}> = [];
		const server = new AgentServer(
			{
				async *complete(request: { prompt: string }) {
					providerPrompt = request.prompt;
					yield {
						type: "text" as const,
						text: "Keep database migration; verify CI before shipping.",
					};
					yield { type: "done" as const };
				},
			},
			(message) => responses.push(message as (typeof responses)[number]),
			store,
			{
				workspaceRoot: root,
				context: {
					allowProviderSummaries: true,
					globalLimits: { allowProviderSummaries: true, minRecentTurns: 0 },
				},
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "context/compaction/preview",
			params: {
				sessionId: "long-chat",
				kind: "provider-summary",
				targetTokens: 200,
			},
		});
		expect(
			responses.find((response) => response.id === 1)?.error,
		).toBeUndefined();
		expect(providerPrompt).toContain("ORIGINAL_GOAL");
		expect(providerPrompt).toContain("NEW_GOAL");
		const compactionId = responses.find((response) => response.id === 1)?.result
			?.id;
		expect(compactionId).toBeTruthy();
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "context/compaction/approve",
			params: { sessionId: "long-chat", compactionId },
		});
		expect(
			responses.find((response) => response.id === 2)?.error,
		).toBeUndefined();
		const reopened = new SessionStore(join(root, "sessions.json"), {
			encryptionKey: "checkpoint-resume-test-key",
		});
		const replay = await reopened.prepareReplay("long-chat", 16_000);
		expect((await reopened.get("long-chat"))?.title).toBe("Retain this title");
		expect(
			replay.some((message) =>
				message.content.includes(
					"Keep database migration; verify CI before shipping",
				),
			),
		).toBe(true);
	});

	it("reuses a caller-supplied summary that covers the compaction prefix instead of calling the provider", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-compaction-reuse-"));
		let providerCompleteCalls = 0;
		const provider = {
			async *complete() {
				providerCompleteCalls++;
				yield { type: "text" as const, text: "fresh provider summary" };
				yield { type: "done" as const };
			},
		};
		const store = new SessionStore(join(root, "sessions.json"));
		await store.create({ id: "s1" });
		await store.addMessage("s1", { role: "user", content: "one" });
		const m2 = await store.addMessage("s1", {
			role: "assistant",
			content: "two",
		});
		const messages: Array<{ id?: number; result?: { content: string } }> = [];
		const server = new AgentServer(
			provider,
			(message) =>
				messages.push(message as { id?: number; result?: { content: string } }),
			store,
			{
				workspaceRoot: root,
				context: {
					allowProviderSummaries: true,
					globalLimits: { allowProviderSummaries: true, minRecentTurns: 0 },
				},
			},
		);
		// Summary covers through the very last message (m2), which is exactly
		// what minRecentTurns: 0 would compact through — full coverage.
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "context/compaction/preview",
			params: {
				sessionId: "s1",
				kind: "provider-summary",
				precomputedSummary: {
					text: "Already summarized.",
					coversThroughMessageId: m2.id,
				},
			},
		});
		expect(providerCompleteCalls).toBe(0);
		expect(messages[0]).toMatchObject({
			id: 1,
			result: { content: "Already summarized." },
		});
	});

	it("falls back to a fresh provider summary when the supplied summary doesn't cover the compaction prefix", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-compaction-fallback-"),
		);
		let providerCompleteCalls = 0;
		const provider = {
			async *complete() {
				providerCompleteCalls++;
				yield { type: "text" as const, text: "fresh provider summary" };
				yield { type: "done" as const };
			},
		};
		const store = new SessionStore(join(root, "sessions.json"));
		await store.create({ id: "s1" });
		const m1 = await store.addMessage("s1", { role: "user", content: "one" });
		await store.addMessage("s1", { role: "assistant", content: "two" });
		const messages: Array<{ id?: number; result?: { content: string } }> = [];
		const server = new AgentServer(
			provider,
			(message) =>
				messages.push(message as { id?: number; result?: { content: string } }),
			store,
			{
				workspaceRoot: root,
				context: {
					allowProviderSummaries: true,
					globalLimits: { allowProviderSummaries: true, minRecentTurns: 0 },
				},
			},
		);
		// Summary only covers the first message, but compaction (minRecentTurns:
		// 0) wants to summarize through the second — not fully covered.
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "context/compaction/preview",
			params: {
				sessionId: "s1",
				kind: "provider-summary",
				precomputedSummary: {
					text: "Partial summary.",
					coversThroughMessageId: m1.id,
				},
			},
		});
		expect(providerCompleteCalls).toBe(1);
		expect(messages[0]).toMatchObject({
			id: 1,
			result: { content: "fresh provider summary" },
		});
	});

	it("runs a capability-gated image workflow and returns export disclosure", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-image-workflow-"));
		const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
		const messages: Array<{
			id?: number;
			result?: {
				path?: string;
				metadataPath?: string;
				privacyDisclosure?: string;
				artifact?: { kind?: string };
			};
			error?: { message?: string };
		}> = [];
		const server = new AgentServer(
			{
				kind: "openai-compatible",
				id: "design-provider",
				baseUrl: "https://images.example.test/v1",
				defaultModel: "image-1",
				imageGenerationModels: ["image-1"],
				auth: { type: "none" },
			},
			(message) => messages.push(message as (typeof messages)[number]),
			undefined,
			{
				workspaceRoot: root,
				policy: {
					allowedEffects: ["read", "write", "network"],
					allowedHosts: ["images.example.test"],
				},
				fetch: async (url) =>
					String(url).endsWith("/models")
						? new Response(JSON.stringify({ data: [{ id: "image-1" }] }))
						: new Response(
								JSON.stringify({
									data: [{ b64_json: png.toString("base64") }],
								}),
							),
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 901,
			method: "image/workflow",
			params: {
				operation: "generate",
				prompt: "Create a private product icon",
				model: "image-1",
				outputPath: "design/icon.png",
				provider: {
					kind: "openai-compatible",
					id: "design-provider",
					baseUrl: "https://images.example.test/v1",
					defaultModel: "image-1",
					imageGenerationModels: ["image-1"],
					auth: { type: "none" },
				},
			},
		});
		expect(messages[0]?.error).toBeUndefined();
		expect(messages[0]?.result).toMatchObject({
			path: "design/icon.png",
			metadataPath: "design/icon.png.hitchquill.json",
			artifact: { kind: "screenshot" },
		});
		expect(messages[0]?.result?.privacyDisclosure).toContain(
			"images.example.test",
		);
		expect(await readFile(join(root, "design/icon.png"))).toEqual(png);
		const metadata = await readFile(
			join(root, "design/icon.png.hitchquill.json"),
			"utf8",
		);
		expect(metadata).not.toContain("private product icon");
	});

	it("fails closed when notebook execution has no sandboxed kernel adapter", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-notebook-policy-"));
		const messages: Array<{ id?: number; error?: { message?: string } }> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as (typeof messages)[number]),
			undefined,
			{
				workspaceRoot: root,
				policy: { allowedEffects: ["read", "write", "execute"] },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 902,
			method: "notebook/execute",
			params: {
				path: "analysis.ipynb",
				cell: { index: 0 },
				expectedDigest: "a".repeat(64),
			},
		});
		expect(messages[0]?.error?.message).toContain(
			"host-provided sandboxed kernel adapter",
		);
	});
});
