import { describe, expect, it } from "vitest";
import {
	AgentEvent,
	ApprovalDecision,
	ApprovalListResult,
	AutoModelPreferences,
	BudgetBumpCreate,
	BudgetBumpDecision,
	CommandPolicySetParams,
	CustomAgentDuplicateParams,
	CustomAgentSaveParams,
	capabilities,
	GitBranchPrepareParams,
	GitCommitPrepareParams,
	GitMutationConfirmParams,
	McpRegistration,
	PermissionMode,
	PromptParams,
	ProviderCapabilitiesResult,
	ProviderProfile,
	ProviderTestResult,
	RunLifecycleEvent,
	RunProjection,
	SessionUpdate,
	SteeringMessage,
	SteeringReorderParams,
	SubagentModelPolicy,
	SubagentStartParams,
	TaskSpawnParams,
	ToolRequest,
	taskSubagentTypeToDefinitionId,
	UnattendedPowerSettings,
	WorktreeIntegrationDecideParams,
	WorktreeIntegrationInspectParams,
	WorktreeIntegrationProposal,
} from "../src/index.js";

describe("shared client contracts", () => {
	it("accepts image-only prompts and queued follow-ups but rejects empty messages", () => {
		const image = {
			id: "image-1",
			mimeType: "image/png",
			dataBase64: "aGVsbG8=",
		};
		expect(
			PromptParams.parse({ sessionId: "thread", prompt: "", images: [image] })
				.prompt,
		).toBe("");
		expect(() =>
			PromptParams.parse({ sessionId: "thread", prompt: "" }),
		).toThrow();
		expect(
			SteeringMessage.parse({
				id: "message-1",
				sessionId: "thread",
				runId: "run-1",
				prompt: "",
				images: [image],
				createdAt: "2026-10-08T00:00:00.000Z",
				updatedAt: "2026-10-08T00:00:00.000Z",
				position: 0,
			}).prompt,
		).toBe("");
	});
	it("uses one attributable permission model for runs and approvals", () => {
		for (const mode of [
			"review",
			"sandbox",
			"allowlist",
			"unrestricted",
		] as const) {
			expect(PermissionMode.parse(mode)).toBe(mode);
			expect(
				PromptParams.parse({
					sessionId: "thread",
					prompt: "hello",
					permissionMode: mode,
				}),
			).toMatchObject({ permissionMode: mode });
		}
		expect(
			ApprovalListResult.parse({
				items: [
					{
						requestId: "request",
						sessionId: "thread",
						runId: "child",
						parentRunId: "parent",
						effect: "mcp",
						reason: "tool requires approval",
						permissionMode: "allowlist",
						permissionSource: "inherited",
						createdAt: "2026-09-23T12:00:00.000Z",
					},
				],
			}),
		).toMatchObject({
			items: [{ runId: "child", parentRunId: "parent", effect: "mcp" }],
		});
	});
	it("validates versioned portable custom-agent documents strictly", () => {
		const agent = {
			schemaVersion: 1,
			id: "reviewer",
			name: "Reviewer",
			instructions: "Inspect safely",
			tools: ["read"],
			readOnly: true,
			maxTokens: 100,
			maxRuntimeMs: 1000,
		};
		expect(CustomAgentSaveParams.parse({ agent })).toMatchObject({ agent });
		expect(() =>
			CustomAgentSaveParams.parse({ agent: { ...agent, schemaVersion: 2 } }),
		).toThrow();
		expect(
			CustomAgentDuplicateParams.parse({
				id: "reviewer",
				newId: "reviewer-copy",
			}),
		).toMatchObject({ newId: "reviewer-copy" });
	});

	it("keeps budget stages server-derived and decisions versioned", () => {
		expect(
			BudgetBumpCreate.parse({
				idempotencyKey: "bump-1",
				scopeType: "user",
				scopeId: "user-1",
				amountMicros: "100",
				periodType: "daily",
				reason: "Temporary capacity",
			}),
		).not.toHaveProperty("requiredStages");
		expect(() =>
			BudgetBumpCreate.parse({
				idempotencyKey: "bump-1",
				scopeType: "user",
				scopeId: "user-1",
				amountMicros: "100",
				periodType: "daily",
				reason: "Temporary capacity",
				requiredStages: 1,
			}),
		).toThrow();
		expect(
			BudgetBumpDecision.parse({ action: "approve", expectedVersion: 2 }),
		).toEqual({ action: "approve", expectedVersion: 2 });
	});

	it("does not advertise runtime features that are not wired", () => {
		expect(capabilities).toMatchObject({
			streaming: true,
			cancellation: true,
			approvals: true,
			sessions: true,
			contextManifest: true,
			repositoryContext: true,
			taskGraph: true,
			delegation: true,
			subagents: {
				foreground: true,
				background: true,
				custom: true,
				cursorReplay: true,
			},
			evidenceLedger: true,
		});
	});

	it("validates complete weighted auto-model preferences", () => {
		const valid = {
			planning: [{ family: "opus", weight: 3 }],
			implementation: [{ family: "sonnet", weight: 2 }],
			documentation: [{ family: "gpt", weight: 1 }],
			exploration: [{ family: "gpt", weight: 1 }],
		};
		expect(AutoModelPreferences.parse(valid)).toEqual(valid);
		expect(() =>
			AutoModelPreferences.parse({
				...valid,
				planning: [
					{ family: "Opus", weight: 1 },
					{ family: "opus", weight: 2 },
				],
			}),
		).toThrow(/duplicate model family/);
		expect(() =>
			AutoModelPreferences.parse({
				...valid,
				exploration: [{ family: "gpt", weight: 0 }],
			}),
		).toThrow();
	});

	it("defines governed idempotent subagent launches", () => {
		expect(
			SubagentStartParams.parse({
				commandId: "command-1",
				parentRunId: "parent-1",
				definitionId: "explore",
				objective: "inspect repository",
			}),
		).toMatchObject({
			mode: "background",
			isolateWorktree: true,
		});
		expect(() =>
			SubagentStartParams.parse({
				commandId: "command-2",
				parentRunId: "parent-1",
				definitionId: "explore",
				objective: "inspect repository",
				model: "provider/model",
				modelFamily: "opus",
			}),
		).toThrow(/mutually exclusive/);
		expect(() =>
			SubagentStartParams.parse({
				commandId: "command-3",
				parentRunId: "parent-1",
				definitionId: "explore",
				objective: "inspect repository",
				unknown: true,
			}),
		).toThrow();
	});

	it("validates multitask spawn and Task tool requests", () => {
		expect(
			TaskSpawnParams.parse({
				commandId: "cmd-1",
				parentRunId: "run-1",
				sessionId: "session-1",
				description: "Explore codebase",
				subagentType: "explore",
				prompt: "Find auth middleware",
			}),
		).toMatchObject({
			runInBackground: true,
			dependsOn: [],
		});
		expect(taskSubagentTypeToDefinitionId("generalPurpose")).toBe(
			"general-purpose",
		);
		expect(
			ToolRequest.parse({
				id: "tool-1",
				tool: "task",
				description: "Find callers",
				subagentType: "explore",
				prompt: "Search for auth middleware callers",
			}),
		).toMatchObject({ runInBackground: false });
	});

	it("validates separate subagent model policies strictly", () => {
		const policy = {
			default: { type: "inherit" },
			roles: {
				explore: { type: "family", family: "opus" },
				shell: {
					type: "auto",
					preferences: [{ family: "sonnet", weight: 2 }],
				},
			},
			taskCategories: {
				planning: { type: "model", model: "provider/model-id" },
			},
		};
		expect(SubagentModelPolicy.parse(policy)).toEqual(policy);
		expect(() =>
			SubagentModelPolicy.parse({
				...policy,
				roles: {
					explore: { type: "family", family: "opus", model: "not-allowed" },
				},
			}),
		).toThrow();
	});

	it("parses approval updates identically for every client", () => {
		const event = AgentEvent.parse({
			type: "approval_request",
			requestId: "request-1",
			reason: "write access is required",
			effect: "write",
		});
		expect(
			SessionUpdate.parse({
				sessionId: "session-1",
				runId: "run-1",
				sequence: 3,
				event,
			}),
		).toEqual({
			sessionId: "session-1",
			runId: "run-1",
			sequence: 3,
			event,
		});
	});

	it("uses canonical command choices and safe unattended defaults", () => {
		expect(CommandPolicySetParams.parse({ mode: "always-ask" })).toEqual({
			mode: "always-ask",
		});
		expect(
			ApprovalDecision.parse({
				sessionId: "session",
				runId: "run",
				requestId: "request",
				decision: "approve",
				choice: "sandbox",
			}).choice,
		).toBe("sandbox");
		expect(
			ApprovalDecision.parse({
				sessionId: "session",
				runId: "run",
				requestId: "edit-request",
				decision: "approve",
				editSelection: {
					acceptedHunks: [{ path: "src/index.ts", hunkIndexes: [0, 2] }],
				},
			}).editSelection,
		).toEqual({
			acceptedHunks: [{ path: "src/index.ts", hunkIndexes: [0, 2] }],
		});
		expect(
			UnattendedPowerSettings.parse({
				maxDurationMs: 60_000,
			}),
		).toMatchObject({ enabled: false, acPowerOnly: true });
	});

	it("validates canonical provider profiles", () => {
		expect(
			ProviderProfile.parse({
				kind: "openai-compatible",
				id: "local",
				baseUrl: "http://localhost:11434/v1",
			}),
		).toMatchObject({ auth: { type: "none" } });
		expect(
			ProviderProfile.parse({
				kind: "local",
				id: "ollama",
				server: "ollama",
				baseUrl: "http://127.0.0.1:11434/v1",
			}),
		).toMatchObject({
			allowExternal: false,
			auth: { type: "none" },
		});
		expect(
			ProviderProfile.parse({
				kind: "databricks",
				id: "gateway",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "unity-ai-gateway",
				auth: { type: "databricks-pat", token: "secret" },
			}),
		).toMatchObject({ apiMode: "unity-ai-gateway" });
		expect(
			ProviderProfile.parse({
				kind: "databricks",
				id: "team",
				workspaceUrl: "https://workspace.example.com",
				endpointNamePrefix: "team_",
				endpointTask: "llm/v1/chat",
				endpointTagKey: "Team",
				endpointTagValue: "data-eng",
				onlyReadyEndpoints: true,
				auth: { type: "databricks-cli", profile: "work" },
			}),
		).toMatchObject({
			endpointNamePrefix: "team_",
			onlyReadyEndpoints: true,
			auth: { type: "databricks-cli", profile: "work" },
		});
	});

	it("keeps provider health negotiation typed and test responses backward compatible", () => {
		expect(
			ProviderCapabilitiesResult.parse({
				protocolVersion: "1.0",
				profileId: "local",
				providerKind: "local",
				selectedModel: "coder",
				health: "degraded",
				capabilities: {
					chat: true,
					streaming: true,
					tools: false,
				},
				models: [{ id: "coder", source: "local-model" }],
				checkedAt: "2026-09-22T12:00:00.000Z",
				source: "probe",
				issues: [
					{
						code: "capability-degraded",
						severity: "warning",
						message: "Tool calling is unavailable.",
						retryable: true,
					},
				],
			}),
		).toMatchObject({
			health: "degraded",
			capabilities: {
				tools: false,
				imageInput: false,
				modelDiscovery: true,
				localOffline: false,
			},
		});
		expect(
			ProviderTestResult.parse({
				ok: true,
				message: "legacy peer",
				latencyMs: 1,
				capabilities: { chat: true, streaming: true, tools: true },
			}),
		).toMatchObject({
			issues: [],
			diagnostics: [],
			capabilities: { imageInput: false, inlineCompletion: false },
		});
	});

	it("defines idempotent graceful steering lifecycle contracts", () => {
		expect(
			PromptParams.parse({
				sessionId: "session-1",
				clientMessageId: "client-message-1",
				prompt: "follow up safely",
			}),
		).toMatchObject({
			clientMessageId: "client-message-1",
			context: [],
		});
		expect(
			SessionUpdate.parse({
				sessionId: "session-1",
				runId: "run-2",
				sequence: 0,
				event: {
					type: "message_queued",
					messageId: "client-message-1",
					position: 2,
					prompt: "follow up safely",
				},
			}).event.type,
		).toBe("message_queued");
		expect(
			SteeringReorderParams.parse({
				sessionId: "session-1",
				messageId: "client-message-1",
				position: 0,
			}).position,
		).toBe(0);
		expect(capabilities).toMatchObject({
			gracefulSteering: true,
			durableSteeringQueue: true,
			idempotentClientMessages: true,
		});
	});

	it("requires an integrity-bound proposal for worktree integration decisions", () => {
		const proposal = WorktreeIntegrationProposal.parse({
			id: "123e4567-e89b-42d3-a456-426614174000",
			worktreePath: "/repo/.hitchquill/worktrees/task-1",
			branch: "hitchquill/task-1",
			baseCommit: "base",
			headCommit: "child",
			targetHead: "target",
			targetStateDigest: "state",
			changedFiles: ["src/index.ts"],
			patch: "diff --git a/src/index.ts b/src/index.ts",
			commits: [{ sha: "child", subject: "implement task" }],
			testEvidence: [
				{
					command: "pnpm test",
					status: "passed",
					recordedAt: "2026-09-22T12:00:00.000Z",
				},
			],
			conflicts: [],
			hasUncommittedChanges: false,
			createdAt: "2026-09-22T12:00:00.000Z",
			digest: "integrity-digest",
		});
		expect(
			WorktreeIntegrationInspectParams.parse({ taskId: "task-1" }),
		).toEqual({
			taskId: "task-1",
			testEvidence: [],
		});
		expect(
			WorktreeIntegrationDecideParams.parse({
				proposal,
				decision: "apply-working-tree",
			}),
		).toMatchObject({ decision: "apply-working-tree", proposal });
		expect(() =>
			WorktreeIntegrationDecideParams.parse({
				proposal,
				decision: "auto-merge",
			}),
		).toThrow();
	});

	it("requires a separate explicit confirmation for Git mutations", () => {
		expect(
			GitBranchPrepareParams.parse({
				action: "create",
				branch: "codex/safe-delivery",
			}),
		).toMatchObject({ action: "create", branch: "codex/safe-delivery" });
		expect(
			GitCommitPrepareParams.parse({
				message: "feat: reviewed",
				patch: "diff",
			}),
		).toMatchObject({ message: "feat: reviewed", patch: "diff" });
		expect(() =>
			GitMutationConfirmParams.parse({
				proposalId: "123e4567-e89b-42d3-a456-426614174000",
				digest: "digest",
				confirmed: false,
			}),
		).toThrow();
	});

	it("versions canonical run lifecycle identity and projections", () => {
		const identity = {
			projectId: "project",
			threadId: "thread",
			runId: "run",
			kind: "child" as const,
			parentRunId: "parent",
			taskId: "task",
		};
		expect(
			RunLifecycleEvent.parse({
				schemaVersion: 1,
				id: "event",
				sequence: 1,
				commandId: "command",
				kind: "run.recovering",
				identity,
				recordedAt: "2026-09-22T12:00:00.000Z",
				payload: { status: "recovering", reason: "daemon restart" },
				previousHash: "GENESIS",
				hash: "digest",
			}),
		).toMatchObject({ schemaVersion: 1, identity, kind: "run.recovering" });
		expect(
			RunProjection.parse({
				identity,
				status: "waiting",
				cursor: 2,
				lastEventHash: "hash",
				createdAt: "2026-09-22T12:00:00.000Z",
				updatedAt: "2026-09-22T12:01:00.000Z",
				artifacts: [],
				childRunIds: [],
				outputEventCount: 1,
			}),
		).toMatchObject({ status: "waiting", cursor: 2 });
	});
});

describe("MCP registration token header", () => {
	const base = {
		id: "catalog-acme-platform",
		transport: {
			type: "streamable-http",
			url: "https://api.example.test/mcp/platform-management",
		},
		oauthTokenRef: "catalog-acme-platform",
	};

	it("accepts the name of the header a token travels in", () => {
		expect(
			McpRegistration.parse({ ...base, tokenHeader: "X-Api-Token" })
				.tokenHeader,
		).toBe("X-Api-Token");
		expect(McpRegistration.parse(base).tokenHeader).toBeUndefined();
	});

	it("refuses a name that is not a header name or can't carry a token", () => {
		for (const bad of ["Content-Type", "host", "a b", "x:y", "a\r\nb", ""])
			expect(
				() => McpRegistration.parse({ ...base, tokenHeader: bad }),
				bad,
			).toThrow();
	});
});
