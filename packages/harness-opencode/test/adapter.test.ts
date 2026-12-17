import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import { describe, expect, it } from "vitest";
import {
	createOpenCodeHarnessAdapter,
	discoverOpenCodeCapabilities,
	type OpenCodeRuntimeFactory,
} from "../src/index.js";

function fakeRuntime(
	events: unknown[] = [],
	calls: Array<{ method: string; value: unknown }> = [],
): OpenCodeRuntimeFactory {
	return async () => ({
		version: "1.18.9",
		close: async () => {},
		client: {
			config: {
				get: async () => ({ data: {} }),
			},
			provider: {
				list: async () => ({
					data: {
						connected: ["test"],
						all: [
							{
								id: "test",
								name: "Test Provider",
								models: {
									"reasoning-model": {
										id: "reasoning-model",
										name: "Reasoning Model",
										capabilities: {
											reasoning: true,
											toolcall: true,
											attachment: true,
										},
										variants: { low: {}, high: {} },
									},
								},
							},
						],
					},
				}),
			},
			app: {
				agents: async () => ({
					data: [
						{ name: "build", mode: "primary", permission: [], options: {} },
						{ name: "explore", mode: "subagent", permission: [], options: {} },
					],
				}),
			},
			tool: {
				ids: async () => ({ data: ["read", "bash"] }),
			},
			mcp: {
				status: async () => ({
					data: { docs: { status: "connected" } },
				}),
			},
			event: {
				subscribe: async () => ({
					stream: (async function* () {
						for (const event of events) yield event;
					})(),
				}),
			},
			session: {
				create: async (value: unknown) => {
					calls.push({ method: "create", value });
					return { data: { id: "oc-session" } };
				},
				promptAsync: async (value: unknown) => {
					calls.push({ method: "prompt", value });
					return { data: undefined };
				},
				abort: async () => ({ data: true }),
				summarize: async () => ({ data: true }),
			},
			permission: {
				reply: async (value: unknown) => {
					calls.push({ method: "permission.reply", value });
					return { data: true };
				},
			},
		} as unknown as OpencodeClient,
	});
}

describe("OpenCode harness adapter", () => {
	it("discovers only runtime-reported providers, models, agents and MCP", async () => {
		const profile = await discoverOpenCodeCapabilities(
			{ workspaceRoot: "/workspace" },
			fakeRuntime(),
		);
		expect(profile).toMatchObject({
			available: true,
			version: "1.18.9",
			providers: [{ id: "test", connected: true }],
			models: [
				{
					id: "test/reasoning-model",
					reasoning: true,
					variants: ["low", "high"],
				},
			],
			agents: [
				{ id: "build", mode: "primary" },
				{ id: "explore", mode: "subagent" },
			],
			tools: [
				{ id: "read", available: false },
				{ id: "bash", available: false },
			],
			mcp: [{ id: "docs", status: "connected" }],
			features: { directTools: false, checkpoints: false },
		});
	});

	it("streams text and usage, brokering bash/edit/write but denying task/webfetch/websearch", async () => {
		const calls: Array<{ method: string; value: unknown }> = [];
		const adapter = createOpenCodeHarnessAdapter(
			{
				workspaceRoot: "/workspace",
				model: "test/reasoning-model",
				variant: "high",
			},
			fakeRuntime(
				[
					{
						type: "session.next.text.delta",
						data: { sessionID: "oc-session", delta: "hello" },
					},
					{
						type: "session.next.step.ended",
						data: {
							sessionID: "oc-session",
							tokens: {
								input: 7,
								output: 3,
								reasoning: 2,
								cache: { read: 4, write: 1 },
							},
						},
					},
					{
						type: "session.next.step.ended",
						data: {
							sessionID: "oc-session",
							tokens: { input: 11, output: 5 },
						},
					},
					{ type: "session.idle", data: { sessionID: "oc-session" } },
				],
				calls,
			),
		);
		const context = {
			workspaceRoot: ".",
			sessionId: "hitchquill-session",
			runId: "run-1",
			traceId: "trace-1",
			mode: "Agent",
		};
		await adapter.initialize({
			protocolRange: ">=1.0.0 <2.0.0",
			client: { name: "test", version: "1" },
			requestedCapabilities: adapter.manifest.capabilities,
			context,
		});
		await adapter.command({
			type: "run.prompt",
			commandId: "prompt-1",
			context,
			prompt: "hello",
			attachments: [],
		});
		const received = [];
		for await (const event of adapter.events(context, 0)) received.push(event);
		expect(received.map((event) => event.type)).toEqual([
			"run.started",
			"text.delta",
			"usage.reported",
			"run.completed",
		]);
		expect(received[1]?.data).toEqual({ text: "hello" });
		expect(received[2]?.data).toMatchObject({
			inputTokens: 23,
			outputTokens: 10,
			cachedInputTokens: 4,
			cacheWriteTokens: 1,
			reasoningTokens: 2,
			modelCalls: 2,
			model: "test/reasoning-model",
			calls: [
				{
					inputTokens: 12,
					outputTokens: 5,
					cachedInputTokens: 4,
					cacheWriteTokens: 1,
					reasoningTokens: 2,
				},
				{ inputTokens: 11, outputTokens: 5 },
			],
		});
		expect(calls).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					method: "create",
					value: expect.objectContaining({
						permission: [{ permission: "*", pattern: "*", action: "deny" }],
					}),
				}),
				expect.objectContaining({
					method: "prompt",
					value: expect.objectContaining({
						model: {
							providerID: "test",
							modelID: "reasoning-model",
						},
						variant: "high",
						tools: expect.objectContaining({
							bash: true,
							edit: true,
							write: true,
							task: false,
							webfetch: false,
							websearch: false,
						}),
					}),
				}),
			]),
		);
		await adapter.shutdown("test complete");
	});

	it("gates OpenCode's own bash calls through HitchQuill's approval instead of executing them itself", async () => {
		const calls: Array<{ method: string; value: unknown }> = [];
		const adapter = createOpenCodeHarnessAdapter(
			{ workspaceRoot: "/workspace" },
			fakeRuntime(
				[
					{
						type: "permission.asked",
						data: {
							id: "perm-1",
							sessionID: "oc-session",
							permission: "bash",
							patterns: ["ls -la"],
						},
					},
					{ type: "session.idle", data: { sessionID: "oc-session" } },
				],
				calls,
			),
		);
		const context = {
			workspaceRoot: ".",
			sessionId: "hitchquill-session",
			runId: "run-3",
			traceId: "trace-3",
			mode: "Agent",
		};
		await adapter.initialize({
			protocolRange: ">=1.0.0 <2.0.0",
			client: { name: "test", version: "1" },
			requestedCapabilities: adapter.manifest.capabilities,
			context,
		});
		await adapter.command({
			type: "run.prompt",
			commandId: "prompt-3",
			context,
			prompt: "hello",
			attachments: [],
		});
		const received: Array<{ type: string; data: Record<string, unknown> }> = [];
		const iterator = adapter.events(context, 0)[Symbol.asyncIterator]();
		while (true) {
			const next = await iterator.next();
			if (next.done) break;
			received.push(next.value);
			if (next.value.type === "tool.proposal") {
				const proposalId = String(next.value.data.id);
				// Approve it — this must NOT execute anything itself (there's no
				// executeTool call to fake here at all); it should just tell
				// OpenCode's own permission system to let its local bash call run.
				await adapter.command({
					type: "tool.result",
					commandId: `tool-result:${proposalId}`,
					context,
					proposalId,
					result: { value: { approved: true }, traceId: "trace-3" },
				});
			}
		}
		expect(received.map((event) => event.type)).toEqual([
			"run.started",
			"tool.proposal",
			"run.completed",
		]);
		expect(received[1]?.data).toMatchObject({
			tool: "terminal",
			executionOwner: "harness",
			reason: expect.stringContaining("ls -la"),
		});
		expect(calls).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					method: "permission.reply",
					value: expect.objectContaining({
						requestID: "perm-1",
						reply: "once",
					}),
				}),
			]),
		);
		await adapter.shutdown("test complete");
	});

	it("never surfaces interleaved reasoning deltas as visible text", async () => {
		const adapter = createOpenCodeHarnessAdapter(
			{ workspaceRoot: "/workspace" },
			fakeRuntime([
				{
					type: "message.part.delta",
					data: {
						sessionID: "oc-session",
						field: "reasoning_content",
						delta: "מ种类踵",
					},
				},
				{
					type: "message.part.delta",
					data: { sessionID: "oc-session", field: "text", delta: "answer" },
				},
				{ type: "session.idle", data: { sessionID: "oc-session" } },
			]),
		);
		const context = {
			workspaceRoot: ".",
			sessionId: "hitchquill-session",
			runId: "run-2",
			traceId: "trace-2",
			mode: "Agent",
		};
		await adapter.initialize({
			protocolRange: ">=1.0.0 <2.0.0",
			client: { name: "test", version: "1" },
			requestedCapabilities: adapter.manifest.capabilities,
			context,
		});
		await adapter.command({
			type: "run.prompt",
			commandId: "prompt-2",
			context,
			prompt: "hello",
			attachments: [],
		});
		const received = [];
		for await (const event of adapter.events(context, 0)) received.push(event);
		const textDeltas = received.filter((event) => event.type === "text.delta");
		expect(textDeltas.map((event) => event.data)).toEqual([{ text: "answer" }]);
		await adapter.shutdown("test complete");
	});

	it("surfaces OpenCode's own tool calls as tool.status events instead of inline text markers", async () => {
		const adapter = createOpenCodeHarnessAdapter(
			{ workspaceRoot: "/workspace" },
			fakeRuntime([
				{
					type: "message.part.delta",
					data: { sessionID: "oc-session", field: "text", delta: "planning" },
				},
				{
					type: "message.part.updated",
					data: {
						sessionID: "oc-session",
						part: {
							id: "call-1",
							type: "tool",
							tool: "read",
							state: { status: "running", title: "Reading pyproject.toml" },
						},
					},
				},
				{
					type: "message.part.updated",
					data: {
						sessionID: "oc-session",
						part: {
							id: "call-1",
							type: "tool",
							tool: "read",
							state: {
								status: "completed",
								title: "Reading pyproject.toml",
								output: '[project]\nname = "beacon"',
							},
						},
					},
				},
				{
					type: "message.part.updated",
					data: {
						sessionID: "oc-session",
						part: {
							id: "call-2",
							type: "tool",
							tool: "webfetch",
							state: { status: "running", title: "webfetch" },
						},
					},
				},
				{
					type: "message.part.updated",
					data: {
						sessionID: "oc-session",
						part: {
							id: "call-2",
							type: "tool",
							tool: "webfetch",
							state: { status: "error", error: "not allowed" },
						},
					},
				},
				{
					type: "message.part.delta",
					data: { sessionID: "oc-session", field: "text", delta: "done" },
				},
				{ type: "session.idle", data: { sessionID: "oc-session" } },
			]),
		);
		const context = {
			workspaceRoot: ".",
			sessionId: "hitchquill-session",
			runId: "run-4",
			traceId: "trace-4",
			mode: "Agent",
		};
		await adapter.initialize({
			protocolRange: ">=1.0.0 <2.0.0",
			client: { name: "test", version: "1" },
			requestedCapabilities: adapter.manifest.capabilities,
			context,
		});
		await adapter.command({
			type: "run.prompt",
			commandId: "prompt-4",
			context,
			prompt: "hello",
			attachments: [],
		});
		const received = [];
		for await (const event of adapter.events(context, 0)) received.push(event);
		// The answer text stays exactly what the model wrote — no markers
		// smuggled into it.
		const text = received
			.filter((event) => event.type === "text.delta")
			.map((event) => event.data.text)
			.join("");
		expect(text).toBe("planningdone");
		// Each tool call's lifecycle is its own event, carrying the real
		// output/error rather than a bare label.
		const toolStatuses = received.filter(
			(event) => event.type === "tool.status",
		);
		expect(toolStatuses.map((event) => event.data)).toEqual([
			{
				id: "call-1",
				tool: "read",
				status: "running",
				label: "Reading pyproject.toml",
				output: undefined,
				error: undefined,
			},
			{
				id: "call-1",
				tool: "read",
				status: "completed",
				label: "Reading pyproject.toml",
				output: '[project]\nname = "beacon"',
				error: undefined,
			},
			{
				id: "call-2",
				tool: "webfetch",
				status: "running",
				label: "webfetch",
				output: undefined,
				error: undefined,
			},
			{
				id: "call-2",
				tool: "webfetch",
				status: "error",
				label: "webfetch",
				output: undefined,
				error: "not allowed",
			},
		]);
		await adapter.shutdown("test complete");
	});

	it("reports missing or incompatible OpenCode without throwing", async () => {
		const profile = await discoverOpenCodeCapabilities(
			{ workspaceRoot: "/workspace" },
			async () => {
				throw new Error("OpenCode executable not found");
			},
		);
		expect(profile).toMatchObject({
			available: false,
			message: "OpenCode executable not found",
			models: [],
		});
	});
});
