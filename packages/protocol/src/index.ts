import { z } from "zod";

/** Short, URL-safe identifier assigned by the artifact server. */
/** The longest mockup (HTML or SVG) the agent may draw inline in the chat. */
export const MOCKUP_MAX_CHARS = 120_000;

export const ArtifactId = z.string().regex(/^[A-Za-z0-9_-]{6,64}$/);

export const CliSchemaVersion = z.literal("1.0");
export const CliEnvelope = z.object({
	schemaVersion: CliSchemaVersion,
	kind: z.enum(["result", "event", "error"]),
	sequence: z.number().int().nonnegative(),
	data: z.unknown(),
});
export type CliEnvelope = z.infer<typeof CliEnvelope>;

export const BudgetBumpScope = z.enum([
	"organization",
	"user",
	"team",
	"project",
	"provider",
	"model",
]);
export type BudgetBumpScope = z.infer<typeof BudgetBumpScope>;

export const BudgetBumpStatus = z.enum([
	"pending",
	"approved",
	"denied",
	"cancelled",
	"expired",
]);
export type BudgetBumpStatus = z.infer<typeof BudgetBumpStatus>;

export const BudgetBumpCreate = z
	.object({
		idempotencyKey: z.string().min(1).max(200),
		scopeType: BudgetBumpScope,
		scopeId: z.string().min(1),
		amountMicros: z.string().regex(/^[1-9]\d*$/),
		currency: z.string().length(3).default("USD"),
		periodType: z.enum(["daily", "monthly", "custom"]),
		reason: z.string().trim().min(3).max(2_000),
		permanent: z.boolean().default(false),
		effectiveAt: z.string().datetime().optional(),
		expiresAt: z.string().datetime().optional(),
	})
	.strict();
export type BudgetBumpCreate = z.infer<typeof BudgetBumpCreate>;

export const BudgetBumpDecision = z.object({
	action: z.enum(["approve", "deny", "comment", "cancel"]),
	comment: z.string().trim().max(2_000).optional(),
	expectedVersion: z.number().int().positive(),
});
export type BudgetBumpDecision = z.infer<typeof BudgetBumpDecision>;

export const BudgetBumpAction = z.object({
	id: z.string().uuid(),
	actorId: z.string(),
	actorRole: z.enum(["user", "admin", "service"]),
	action: z.enum(["request", "approve", "deny", "comment", "cancel", "expire"]),
	stage: z.number().int().positive(),
	comment: z.string().nullable().optional(),
	metadata: z.record(z.string(), z.unknown()),
	createdAt: z.string(),
});
export type BudgetBumpAction = z.infer<typeof BudgetBumpAction>;

export const BudgetBumpRequest = z.object({
	id: z.string().uuid(),
	requester_id: z.string(),
	scope_type: BudgetBumpScope,
	scope_id: z.string(),
	amount_micros: z.string().regex(/^[1-9]\d*$/),
	currency: z.string().length(3),
	period_type: z.enum(["daily", "monthly", "custom"]),
	reason: z.string(),
	permanent: z.boolean(),
	effective_at: z.string().nullable().optional(),
	expires_at: z.string().nullable().optional(),
	status: BudgetBumpStatus,
	required_stages: z.number().int().positive(),
	current_stage: z.number().int().positive(),
	version: z.number().int().positive(),
	created_at: z.string(),
	updated_at: z.string(),
	actions: z.array(BudgetBumpAction),
});
export type BudgetBumpRequest = z.infer<typeof BudgetBumpRequest>;

export const BudgetBumpList = z.object({
	requests: z.array(BudgetBumpRequest),
});
export type BudgetBumpList = z.infer<typeof BudgetBumpList>;

export const JsonRpcId = z.union([z.string(), z.number()]);
export type JsonRpcId = z.infer<typeof JsonRpcId>;

export const ImageAttachment = z.object({
	id: z.string(),
	mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
	dataBase64: z.string().min(1),
	name: z.string().optional(),
	sizeBytes: z.number().int().nonnegative().optional(),
});
export type ImageAttachment = z.infer<typeof ImageAttachment>;

export const Message = z.object({
	id: z.string(),
	role: z.enum(["user", "assistant", "system", "tool"]),
	content: z.string(),
	images: z.array(ImageAttachment).optional(),
	createdAt: z.string(),
	toolCallId: z.string().optional(),
	runId: z.string().optional(),
	toolRequest: z
		.object({
			id: z.string(),
			tool: z.enum([
				"readFile",
				"writeFile",
				"applyPatch",
				"searchReplace",
				"editBatch",
				"run",
				"task",
				"taskOutput",
				"chatTask",
				"askUser",
				"mcpTool",
				"createCanvas",
				"updateCanvas",
				"showMockup",
				"publishArtifact",
				"semanticSearch",
				"listDir",
				"grepSearch",
				"historySearch",
				"chatHistory",
				"glob",
				"fileOps",
				"gitInfo",
				"gitRebasePush",
				"prepareWorktree",
				"mergeRequest",
				"webFetch",
				"webSearch",
				"browser",
				"screen",
				"appInput",
				"ci",
				"dataQuery",
				"kubectl",
				"readDocument",
				"readFolder",
				"writeDocument",
				"useSkill",
				"updatePlan",
				"proposePlan",
				"proposeCloudTask",
				"proposeScheduledTask",
				"manageScheduledTask",
				"readCloudTaskLog",
				"appView",
				"appData",
				"appAction",
				"waitFor",
			]),
			arguments: z.record(z.string(), z.unknown()),
		})
		.optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
});
export type Message = z.infer<typeof Message>;

export const ContextStrategy = z.enum(["auto", "manual", "off"]);
export type ContextStrategy = z.infer<typeof ContextStrategy>;

export const AutoModelTaskCategory = z.enum([
	"planning",
	"implementation",
	"documentation",
	"exploration",
]);
export type AutoModelTaskCategory = z.infer<typeof AutoModelTaskCategory>;

export const ContextLimits = z.object({
	maxInputTokens: z.number().int().positive().optional(),
	reservedOutputTokens: z.number().int().positive().optional(),
	compactionThresholdPercent: z.number().min(10).max(100).optional(),
	targetPostCompactionTokens: z.number().int().positive().optional(),
	minRecentTurns: z.number().int().nonnegative().max(100).optional(),
	totalAttachmentTokens: z.number().int().nonnegative().optional(),
	perAttachmentTokens: z.number().int().positive().optional(),
	strategy: ContextStrategy.optional(),
	allowProviderSummaries: z.boolean().optional(),
});
export type ContextLimits = z.infer<typeof ContextLimits>;

export const ContextLimitLayers = z.object({
	global: ContextLimits.default({}),
	workspace: ContextLimits.default({}),
	chat: ContextLimits.default({}),
});
export type ContextLimitLayers = z.infer<typeof ContextLimitLayers>;

export const EffectiveContextLimits = z.object({
	model: z.string(),
	modelContextWindow: z.number().int().positive(),
	modelOutputLimit: z.number().int().positive(),
	maxInputTokens: z.number().int().positive(),
	reservedOutputTokens: z.number().int().positive(),
	compactionThresholdPercent: z.number().min(10).max(100),
	compactionThresholdTokens: z.number().int().positive(),
	targetPostCompactionTokens: z.number().int().positive(),
	minRecentTurns: z.number().int().nonnegative(),
	totalAttachmentTokens: z.number().int().nonnegative(),
	perAttachmentTokens: z.number().int().positive(),
	strategy: ContextStrategy,
	allowProviderSummaries: z.boolean(),
	sources: z.record(z.string(), z.string()),
	explanations: z.array(z.string()),
});
export type EffectiveContextLimits = z.infer<typeof EffectiveContextLimits>;

export const CompactionRecord = z.object({
	id: z.string().min(1),
	kind: z.enum(["deterministic-compaction", "provider-summary"]),
	content: z.string(),
	createdAt: z.string(),
	sourceMessageIds: z.array(z.string()),
	sourceRunIds: z.array(z.string()),
	fromMessageId: z.string(),
	throughMessageId: z.string(),
	parentSummaryIds: z.array(z.string()).default([]),
	model: z.string().optional(),
	strategy: z.string(),
	estimatedTokens: z.number().int().nonnegative(),
	version: z.number().int().positive(),
	integrityHash: z.string().regex(/^[a-f0-9]{64}$/),
	usage: z
		.object({
			inputTokens: z.number().int().nonnegative().optional(),
			outputTokens: z.number().int().nonnegative().optional(),
			cost: z.number().nonnegative().optional(),
			traceId: z.string().optional(),
		})
		.optional(),
	status: z
		.enum(["preview", "active", "superseded", "rolled-back"])
		.default("active"),
	approvedAt: z.string().optional(),
	editedAt: z.string().optional(),
});
export type CompactionRecord = z.infer<typeof CompactionRecord>;

/** What one chat has cost so far, its spend limit, and how well its prompt
 * cache has worked. Estimated from the daemon's model rates. */
export const ChatCost = z.object({
	spentUsd: z.number().nonnegative(),
	/** The chat's spend limit; absent when none is set. */
	budgetUsd: z.number().positive().optional(),
	calls: z.number().int().nonnegative(),
	/** Share of input read from the cache; absent before any input. */
	cacheHitRate: z.number().min(0).max(1).optional(),
	/** Calls whose cached prefix was rebuilt unplanned: the prompt changed or
	 * the cache expired between calls. Deliberate prunes are not counted. */
	cacheBreaks: z.number().int().nonnegative(),
	/** Estimated extra cost of those rebuilds over reading from the cache. */
	breakCostUsd: z.number().nonnegative(),
	/** True when some calls were priced at list rates, not the rate table. */
	approximate: z.boolean().default(false),
	/** Part of `spentUsd` spent by the run still in progress. The Library lists
	 * a run once it has finished, so this part is not in its totals yet. */
	runningUsd: z.number().nonnegative().optional(),
	/** Part of `spentUsd` spent by the chat's sub-agents, and their model calls;
	 * absent when it has had none. */
	subagentUsd: z.number().nonnegative().optional(),
	subagentCalls: z.number().int().nonnegative().optional(),
	/** For an orchestrator's chat: what the whole orchestration has cost (this
	 * chat and every step), and the steps' part of it. Absent for other chats. */
	orchestrationUsd: z.number().nonnegative().optional(),
	orchestrationStepsUsd: z.number().nonnegative().optional(),
	orchestrationSteps: z.number().int().nonnegative().optional(),
});
export type ChatCost = z.infer<typeof ChatCost>;

export const ContextUsage = z.object({
	estimatedInputTokens: z.number().int().nonnegative(),
	historyTokens: z.number().int().nonnegative(),
	historyUserTokens: z.number().int().nonnegative().optional(),
	historyAssistantTokens: z.number().int().nonnegative().optional(),
	historyToolTokens: z.number().int().nonnegative().optional(),
	attachmentTokens: z.number().int().nonnegative(),
	availableInputTokens: z.number().int().positive(),
	thresholdTokens: z.number().int().positive(),
	percent: z.number().nonnegative(),
	willCompact: z.boolean(),
	effective: EffectiveContextLimits,
	activeCompactionId: z.string().optional(),
	/** Spend, limit and cache health of the chat this usage is for. */
	chatCost: ChatCost.optional(),
	/** What every model call carries besides the conversation and attachments,
	 * estimated from the request about to be sent. */
	overhead: z
		.object({
			systemPromptTokens: z.number().int().nonnegative(),
			toolTokens: z.number().int().nonnegative(),
			mcpTokens: z.number().int().nonnegative(),
			skillTokens: z.number().int().nonnegative(),
			instructionTokens: z.number().int().nonnegative(),
			knowledgeTokens: z.number().int().nonnegative(),
		})
		.optional(),
});
export type ContextUsage = z.infer<typeof ContextUsage>;

export const RunStatus = z.enum([
	"queued",
	"running",
	"waiting_approval",
	/** Blocked on the user answering a clarification or deciding a proposed
	 * plan. Approvals keep using `waiting_approval`. */
	"waiting_input",
	"completed",
	"cancelled",
	"failed",
	"interrupted",
]);
export type RunStatus = z.infer<typeof RunStatus>;

/** Statuses of a run that is still in flight (not terminal). */
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
	"queued",
	"running",
	"waiting_approval",
	"waiting_input",
];

/** A plan the model thinks is worth running as an orchestration: two to eight
 * stages, each a chat of its own. A stage may depend on earlier ones (build,
 * then test, then review); `after` names the stages it waits for. */
export const OrchestrationOffer = z.object({
	reason: z.string().trim().max(400).optional(),
	stages: z
		.array(
			z.object({
				title: z.string().trim().min(1).max(120),
				goal: z.string().trim().max(600).optional(),
				/** A model id for this stage; the orchestrator uses it when the
				 * person let it choose children's models and the id is listed. */
				model: z.string().trim().min(1).max(200).optional(),
				after: z.array(z.string().trim().min(1).max(120)).max(8).optional(),
			}),
		)
		.min(2)
		.max(8),
});
export type OrchestrationOffer = z.infer<typeof OrchestrationOffer>;

export const PlanItemStatus = z.enum(["pending", "in_progress", "completed"]);
export type PlanItemStatus = z.infer<typeof PlanItemStatus>;
export const PlanItem = z.object({
	id: z.string().trim().min(1).max(100),
	text: z.string().trim().min(1).max(500),
	status: PlanItemStatus,
});
export type PlanItem = z.infer<typeof PlanItem>;
/** The latest to-do list the agent published for one run (update_plan). */
export const RunPlan = z.object({
	items: z.array(PlanItem).max(50),
	explanation: z.string().max(2_000).optional(),
	updatedAt: z.string(),
});
export type RunPlan = z.infer<typeof RunPlan>;

/** Per-call cache and context-efficiency facts (see the daemon's
 * prompt-cache and context-prune modules). All optional and additive. */
export const CallEfficiencyFields = {
	/** Hash of the stable prefix (tools + system) this call sent. */
	prefixHash: z.string().max(64).optional(),
	/** Which prefix segment changed since the previous call, when it did. */
	prefixBreak: z
		.enum(["tools", "system", "messages", "prune", "idle", "miss"])
		.optional()
		// A value a newer build adds must not make an older one reject the whole
		// chat: it reads as "not recorded".
		.catch(undefined),
	/** For a `messages` break: where the first changed message sits (after the
	 * system message), its role, and how many messages the request had. */
	prefixBreakIndex: z.number().int().nonnegative().optional(),
	prefixBreakRole: z.string().max(24).optional(),
	prefixBreakOf: z.number().int().nonnegative().optional(),
	/** Cache breakpoints requested on this call. */
	cacheMarkers: z.number().int().nonnegative().optional(),
	/** Part of cacheWriteTokens written with the 1-hour TTL (2× input). */
	cacheWrite1hTokens: z.number().int().nonnegative().optional(),
	/** This call followed a sleep/status-poll tool round. */
	pollingLoop: z.boolean().optional(),
	/** Tool results elided or condensed by a prune pass before this call. */
	prunedResults: z.number().int().nonnegative().optional(),
	prunedTokens: z.number().int().nonnegative().optional(),
	/** Model calls a wait_for before this call avoided, and their estimated
	 * input tokens (polls avoided × context size). */
	waitPollsAvoided: z.number().int().nonnegative().optional(),
	waitSavedTokens: z.number().int().nonnegative().optional(),
	/** Milliseconds from sending the request to the first streamed token, and
	 * to the end of the stream. */
	firstTokenMs: z.number().int().nonnegative().optional(),
	durationMs: z.number().int().nonnegative().optional(),
};

const RunUsage = z.object({
	inputTokens: z.number().int().nonnegative(),
	outputTokens: z.number().int().nonnegative(),
	cachedInputTokens: z.number().int().nonnegative().optional(),
	cacheWriteTokens: z.number().int().nonnegative().optional(),
	reasoningTokens: z.number().int().nonnegative().optional(),
	modelCalls: z.number().int().nonnegative().optional(),
	model: z.string().optional(),
	calls: z
		.array(
			z.object({
				inputTokens: z.number().int().nonnegative(),
				outputTokens: z.number().int().nonnegative(),
				cachedInputTokens: z.number().int().nonnegative().optional(),
				cacheWriteTokens: z.number().int().nonnegative().optional(),
				reasoningTokens: z.number().int().nonnegative().optional(),
				model: z.string().optional(),
				serviceTier: z.string().optional(),
				callId: z.string().optional(),
				requestId: z.string().optional(),
				...CallEfficiencyFields,
			}),
		)
		.optional(),
});

export const SessionRun = z.object({
	id: z.string(),
	sessionId: z.string(),
	status: RunStatus,
	startedAt: z.string(),
	updatedAt: z.string(),
	completedAt: z.string().optional(),
	error: z.string().optional(),
	/** Model id that ran this turn (resolved, so "Auto" records its pick).
	 * Optional: runs persisted before it was recorded have none. */
	model: z.string().optional(),
	usage: RunUsage.optional(),
	contextUsage: ContextUsage.optional(),
	primaryUsage: RunUsage.optional(),
	subagentUsages: z
		.array(z.object({ subagentRunId: z.string(), usage: RunUsage }))
		.optional(),
	auxiliaryUsages: z
		.array(z.object({ purpose: z.string(), usage: RunUsage }))
		.optional(),
	criteria: z.array(z.string()).default([]),
	evidence: z
		.array(
			z.object({
				criterion: z.string(),
				kind: z.enum(["test", "inspection", "diff", "log", "review"]),
				artifact: z.string(),
				digest: z.string(),
				recordedAt: z.string(),
			}),
		)
		.default([]),
	/** Latest update_plan state for this run (the run record's live to-do). */
	plan: RunPlan.optional(),
});
export type SessionRun = z.infer<typeof SessionRun>;

export const ReasoningEffort = z.enum([
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

/**
 * One permission vocabulary shared by primary runs, child runs and every
 * brokered effect surface. The legacy values remain accepted on the wire so
 * persisted drafts and older clients can be resumed safely; new clients must
 * send one of the four product-facing modes.
 */
export const PermissionMode = z.enum([
	"review",
	"sandbox",
	"allowlist",
	"unrestricted",
]);
export type PermissionMode = z.infer<typeof PermissionMode>;
export const CompatiblePermissionMode = z.union([
	PermissionMode,
	z.enum(["auto", "acceptEdits", "bypass"]),
]);
export type CompatiblePermissionMode = z.infer<typeof CompatiblePermissionMode>;

/** When a follow-up sent during a run is delivered: `next_step` injects it
 * as a user message at the next tool boundary of the active run (HitchQuill
 * Native only); `after_run` (the default) starts it as the next turn. */
export const SteeringDelivery = z.enum(["next_step", "after_run"]);
export type SteeringDelivery = z.infer<typeof SteeringDelivery>;
/** How a prompt sent while a run is active is delivered. `auto` lets the
 * daemon route it (steer, background sub-agent, side answer or queue). */
export const PromptDelivery = z.enum(["auto", "next_step", "after_run"]);
export type PromptDelivery = z.infer<typeof PromptDelivery>;
/** Where an `auto` follow-up went. `queue` is only chosen by the user. */
export const FollowUpRoute = z.enum([
	"steer",
	"subagent",
	"side_question",
	"queue",
]);
export type FollowUpRoute = z.infer<typeof FollowUpRoute>;
/** Starts the objective of the read-only helper that answers a side question.
 * Its run is not a task card: a reopened chat skips runs that start with it. */
export const SIDE_QUESTION_OBJECTIVE_PREFIX =
	"Answer the user's side question about the work in progress";

export const SteeringMessage = z
	.object({
		id: z.string().min(1),
		sessionId: z.string().min(1),
		runId: z.string().min(1),
		prompt: z.string(),
		createdAt: z.string(),
		updatedAt: z.string(),
		position: z.number().int().nonnegative(),
		context: z
			.array(
				z.object({
					path: z.string(),
					content: z.string(),
					reason: z.string().default("user-selected"),
					id: z.string().optional(),
					source: z.string().optional(),
					freshness: z.string().optional(),
					contentHash: z.string().optional(),
					grantReadPath: z.string().min(1).optional(),
				}),
			)
			.default([]),
		images: z.array(ImageAttachment).default([]),
		contextQuery: z.string().optional(),
		model: z.string().optional(),
		reasoningEffort: ReasoningEffort.optional(),
		profileId: z.string().optional(),
		mode: z.string().optional(),
		taskCategory: AutoModelTaskCategory.optional(),
		contextMetadata: z.record(z.string(), z.unknown()).optional(),
		maxTokens: z.number().int().positive().optional(),
		inputTokenBudget: z.number().int().positive().optional(),
		contextLimits: ContextLimits.optional(),
		criteria: z.array(z.string()).default([]),
		maxFixIterations: z.number().int().nonnegative().max(100).default(3),
		unattendedEligible: z.boolean().optional(),
		/** The app itself wrote this prompt (a finished background sub-agent
		 * waking the chat): the model reads it, the person is not shown it. */
		hidden: z.boolean().optional(),
		/** A scheduled task whose owner approved it to post chat messages (Slack)
		 * while nobody is there. Only a person's own prompt sets it; every other
		 * run asks before each post, in every permission mode. */
		allowMessagePosting: z.boolean().optional(),
		permissionMode: CompatiblePermissionMode.default("review"),
		delivery: SteeringDelivery.optional(),
		/** Set when an "auto" follow-up was routed here (steer or queue); copied
		 * onto the user message when it is delivered so replay can show it. */
		followUp: z
			.object({ route: FollowUpRoute, reason: z.string().optional() })
			.optional(),
		rollingSummary: z
			.object({
				text: z.string().min(1),
				updatedAt: z.string().datetime(),
			})
			.optional(),
	})
	.refine(
		(message) => message.prompt.trim().length > 0 || message.images.length > 0,
		{
			message: "A message needs text or an image attachment.",
			path: ["prompt"],
		},
	);
export type SteeringMessage = z.infer<typeof SteeringMessage>;

/** Persisted location for a session's Git work. Paths are absolute. */
export const WorkLocation = z.object({
	mode: z.enum(["new", "existing", "shared"]),
	path: z.string().min(1),
	branch: z.string().min(1),
	baseRef: z.string().min(1),
	baseCommit: z.string().min(1),
	nameSource: z.enum(["auto", "user"]),
});
export type WorkLocation = z.infer<typeof WorkLocation>;

export const Session = z.object({
	workLocation: WorkLocation.optional(),
	id: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	title: z.string(),
	parentSessionId: z.string().optional(),
	rootSessionId: z.string(),
	sideChat: z.boolean().default(false),
	activeModel: z.string().optional(),
	activeProfileId: z.string().optional(),
	activeMode: z.string().optional(),
	contextMetadata: z.record(z.string(), z.unknown()).default({}),
	contextLimits: ContextLimits.default({}),
	compaction: z
		.object({
			kind: z.literal("deterministic-compaction"),
			throughMessageId: z.string(),
			content: z.string(),
			createdAt: z.string(),
			estimatedTokens: z.number().int().nonnegative(),
		})
		.optional(),
	compactions: z.array(CompactionRecord).default([]),
	activeCompactionId: z.string().optional(),
	/** Superseded compaction records are encrypted separately so they do not
	 * slow down normal chat opens. Full export reassembles them. */
	compactionSegments: z
		.array(
			z.object({
				sequence: z.number().int().nonnegative(),
				count: z.number().int().positive(),
				bytes: z.number().int().nonnegative(),
			}),
		)
		.optional(),
	/** Older transcript segments remain encrypted on disk while only the
	 * recent, writable tail is kept in the active session file. */
	historySegments: z
		.array(
			z.object({
				sequence: z.number().int().nonnegative(),
				firstMessageId: z.string(),
				throughMessageId: z.string(),
				messageCount: z.number().int().nonnegative(),
				bytes: z.number().int().nonnegative(),
				runIds: z.array(z.string()).default([]),
			}),
		)
		.optional(),
	historySummary: z
		.object({ text: z.string(), updatedAt: z.string() })
		.optional(),
	/** The chat's rolling summary: what it is about and where it stands. Kept
	 * apart from `historySummary` (compaction's own, never shown) so it can be
	 * listed and searched across chats without touching replay. */
	chatSummary: z.object({ text: z.string(), updatedAt: z.string() }).optional(),
	/** How many messages the chat has. Set on a list entry that carries only
	 * its newest few (`messageTail`), where `messages.length` is not the count. */
	messageCount: z.number().int().nonnegative().optional(),
	/** Durable, bounded handoff of the latest archived user request and work. */
	taskHandoff: z
		.object({
			user: z.string().optional(),
			assistant: z.string().optional(),
			assistantRunId: z.string().optional(),
			updatedAt: z.string(),
		})
		.optional(),
	messages: z.array(Message),
	runs: z.array(SessionRun),
	steeringQueue: z.array(SteeringMessage).default([]),
	/** Audit trail of session/rewind: each dropped transcript tail is kept
	 * here (not replayed to the model) so a rewind is never silent data loss. */
	rewinds: z
		.array(
			z.object({
				id: z.string(),
				rewoundAt: z.string(),
				toMessageId: z.string(),
				restoreCode: z.boolean(),
				restoredFiles: z.array(z.string()).default([]),
				runIds: z.array(z.string()).default([]),
				messages: z.array(Message),
			}),
		)
		.optional(),
});
export type Session = z.infer<typeof Session>;

export const InitializeParams = z.object({
	protocolVersion: z.string().default("0.1"),
	clientInfo: z.object({ name: z.string(), version: z.string() }),
	capabilities: z.record(z.string(), z.unknown()).default({}),
});

/** Which prompt-cache lifetime a chat asks for: HitchQuill picks ("auto"), always
 * the 5-minute one, or always the 1-hour one. */
export const CacheTtlChoice = z.enum(["auto", "5m", "1h"]);
export type CacheTtlChoice = z.infer<typeof CacheTtlChoice>;

export const PromptParams = z
	.object({
		sessionId: z.string().min(1),
		runId: z.string().min(1).optional(),
		clientMessageId: z.string().min(1).optional(),
		prompt: z.string(),
		context: z
			.array(
				z.object({
					path: z.string(),
					content: z.string(),
					reason: z.string().default("user-selected"),
					id: z.string().optional(),
					source: z.string().optional(),
					freshness: z.string().optional(),
					contentHash: z.string().optional(),
					// Absolute path of a file the user explicitly attached (and, for
					// paths outside the workspace, consented to). The daemon grants
					// the session's read_file tool access to exactly this file so
					// the agent can page through an attachment that was too large
					// to inline. Never widens access beyond that one path.
					grantReadPath: z.string().min(1).optional(),
				}),
			)
			.default([]),
		images: z.array(ImageAttachment).default([]),
		contextQuery: z.string().optional(),
		model: z.string().optional(),
		reasoningEffort: ReasoningEffort.optional(),
		profileId: z.string().optional(),
		mode: z.string().optional(),
		taskCategory: AutoModelTaskCategory.optional(),
		contextMetadata: z.record(z.string(), z.unknown()).optional(),
		maxTokens: z.number().int().positive().optional(),
		inputTokenBudget: z.number().int().positive().optional(),
		contextLimits: ContextLimits.optional(),
		history: z.array(Message).optional(),
		criteria: z.array(z.string()).default([]),
		maxFixIterations: z.number().int().nonnegative().max(100).default(3),
		unattendedEligible: z.boolean().optional(),
		/** Keep the turn open until its background Tasks finish. For a driver
		 * that reads one turn and stops (a cloud task, a headless CLI run): a
		 * chat's turn otherwise ends with its answer and the results come back
		 * as a note or a new turn. */
		waitForBackgroundTasks: z.boolean().optional(),
		/** A scheduled task whose owner approved it to post chat messages (Slack)
		 * while nobody is there. Only a person's own prompt sets it; every other
		 * run asks before each post, in every permission mode. */
		allowMessagePosting: z.boolean().optional(),
		// Ignored. Kept so older clients that still send it validate: a message sent
		// while a run is in flight is always delivered to that run.
		multitaskEnabled: z.boolean().optional(),
		// This chat's spend limit in US dollars; 0 turns the limit off for it.
		// Absent uses the workspace default (hitchquill.cost.chatBudgetUsd).
		chatBudgetUsd: z.number().nonnegative().optional(),
		// This chat's prompt-cache lifetime. Absent (or "auto") lets HitchQuill pick
		// from how the chat is used; "5m" and "1h" force one for this chat.
		cacheTtl: CacheTtlChoice.optional(),
		/** New sessions default to a dedicated worktree when the workspace is Git. */
		workLocationMode: WorkLocation.shape.mode.optional(),
		baseRef: z.string().trim().min(1).optional(),
		worktreeName: z.string().trim().min(1).max(200).optional(),
		branchPrefix: z.string().optional(),
		worktreeDefault: WorkLocation.shape.mode.optional(),
		takeover: z.boolean().optional(),
		// One approval posture across brokered effect types. Review asks, sandbox
		// requires enforced command isolation, allowlist honors scoped grants, and
		// unrestricted skips interactive asks where hard policy still permits the
		// effect. CompatiblePermissionMode keeps persisted legacy sessions readable.
		permissionMode: CompatiblePermissionMode.default("review"),
		// Only used when this prompt arrives while the session already has a
		// run in flight. See PromptDelivery; `auto` routes it (HitchQuill Native).
		delivery: PromptDelivery.optional(),
		// Optional cheaper model for the follow-up router (delivery "auto");
		// defaults to the active run's model.
		followUpRouterModel: z.string().trim().min(1).optional(),
		rollingSummary: z
			.object({
				text: z.string().min(1),
				updatedAt: z.string().datetime(),
			})
			.optional(),
	})
	.refine(
		(message) => message.prompt.trim().length > 0 || message.images.length > 0,
		{
			message: "A prompt needs text or an image attachment.",
			path: ["prompt"],
		},
	);

export const CancelParams = z.object({
	sessionId: z.string().min(1),
	runId: z.string().min(1).optional(),
	/** End the run now instead of waiting for it to notice the stop. Used when
	 * a run has not stopped after a plain cancel. */
	force: z.boolean().optional(),
});
export const SessionPermissionModeParams = z.object({
	sessionId: z.string().min(1),
	permissionMode: CompatiblePermissionMode,
});
export const FollowUpRerouteParams = z.object({
	sessionId: z.string().min(1),
	messageId: z.string().min(1),
	route: FollowUpRoute,
});
export type FollowUpRerouteParams = z.infer<typeof FollowUpRerouteParams>;
export const FollowUpRerouteResult = z.object({
	accepted: z.boolean(),
	route: FollowUpRoute,
	/** False when the original route had already taken effect (e.g. steering
	 * already delivered) and could not be undone; the new route still runs. */
	undone: z.boolean(),
	subagentId: z.string().optional(),
});
export type FollowUpRerouteResult = z.infer<typeof FollowUpRerouteResult>;
export const SteeringListParams = z.object({ sessionId: z.string().min(1) });
/**
 * Tell a chat something and have it answer: queued like a message the person
 * sent, then run. For when something the chat started has finished (a cloud
 * task). `messageId` makes it once: asking again with the same id does nothing.
 */
export const SessionWakeParams = z.object({
	sessionId: z.string().min(1),
	messageId: z.string().min(1).max(200),
	prompt: z.string().trim().min(1).max(12_000),
});
export const SteeringRemoveParams = z.object({
	sessionId: z.string().min(1),
	messageId: z.string().min(1),
});
export const SteeringUpdateParams = SteeringRemoveParams.extend({
	/** May be empty when the message keeps (or gains) images. */
	prompt: z.string().trim(),
	/** The images the message ends with; leave out to keep the ones it has. */
	images: z.array(ImageAttachment).optional(),
	delivery: SteeringDelivery.optional(),
}).refine(
	(update) => update.prompt.length > 0 || (update.images?.length ?? 0) > 0,
	{
		message: "A message needs text or an image attachment.",
		path: ["prompt"],
	},
);
/** Stop the step a run is in so it reads a note now. With `messageId`, that
 * message (queued for after the run) becomes a next-step note first. */
export const SteeringInterruptParams = z.object({
	sessionId: z.string().min(1),
	messageId: z.string().min(1).optional(),
});
/** End the wait_for a chat's run is in, without stopping the run: it goes on
 * and is told the person ended the wait. */
export const SessionEndWaitParams = z.object({
	sessionId: z.string().min(1),
});
export const SteeringReorderParams = SteeringRemoveParams.extend({
	position: z.number().int().nonnegative(),
});
export type SteeringListParams = z.infer<typeof SteeringListParams>;
export type SteeringRemoveParams = z.infer<typeof SteeringRemoveParams>;
export type SteeringUpdateParams = z.infer<typeof SteeringUpdateParams>;
export type SteeringReorderParams = z.infer<typeof SteeringReorderParams>;
export const SessionGetParams = z.object({ sessionId: z.string().min(1) });
export const SessionHistoryPageParams = SessionGetParams.extend({
	cursor: z
		.object({
			sequence: z.number().int().nonnegative(),
			index: z.number().int().nonnegative(),
		})
		.optional(),
	limit: z.number().int().min(1).max(100).default(50),
});
export type SessionHistoryPageParams = z.infer<typeof SessionHistoryPageParams>;
export const SessionHistoryPageResult = z.object({
	messages: z.array(Message),
	nextCursor: SessionHistoryPageParams.shape.cursor,
	hasMore: z.boolean(),
});
export type SessionHistoryPageResult = z.infer<typeof SessionHistoryPageResult>;
export const SessionCreateParams = z.object({
	sessionId: z.string().min(1).optional(),
	title: z.string().min(1).optional(),
	parentSessionId: z.string().min(1).optional(),
	sideChat: z.boolean().default(false),
	model: z.string().optional(),
	profileId: z.string().optional(),
	mode: z.string().optional(),
	contextMetadata: z.record(z.string(), z.unknown()).default({}),
	contextLimits: ContextLimits.default({}),
});
export const SessionListParams = z.object({
	query: z.string().optional(),
	parentSessionId: z.string().optional(),
	rootOnly: z.boolean().optional(),
	sideChat: z.boolean().optional(),
	model: z.string().optional(),
	profileId: z.string().optional(),
	mode: z.string().optional(),
	limit: z.number().int().positive().max(1000).default(100),
	offset: z.number().int().nonnegative().default(0),
	/** Only each chat's last N messages (a status view needs the newest, not a
	 * 1,800-message transcript). Absent: every message, as before. */
	messageTail: z.number().int().positive().max(500).optional(),
});
export const SessionSearchParams = SessionListParams.extend({
	query: z.string().min(1),
});
export const SessionRenameParams = z.object({
	sessionId: z.string().min(1),
	title: z.string().trim().min(1).max(200),
});
/** session/workLocation/get -> SessionWorkLocationResult */
export const SessionWorkLocationGetParams = SessionGetParams;
export const SessionWorkLocationResult = z.object({
	workLocation: WorkLocation.nullable(),
});
/** session/workLocation/set -> SessionWorkLocationResult */
export const SessionWorkLocationSetParams = SessionGetParams.extend({
	workLocation: WorkLocation,
	takeover: z.boolean().optional(),
});
/** session/workLocation/rename -> SessionWorkLocationResult */
export const SessionWorkLocationRenameParams = SessionGetParams.extend({
	worktreeName: z.string().trim().min(1).max(200),
});
/** session/workLocation/list -> SessionWorkLocationListResult */
export const SessionWorkLocationListParams = z.object({});
export const SessionWorkLocationListResult = z.object({
	locations: z.array(
		z.object({ sessionId: z.string().min(1), workLocation: WorkLocation }),
	),
});
export type SessionWorkLocationGetParams = z.infer<
	typeof SessionWorkLocationGetParams
>;
export type SessionWorkLocationSetParams = z.infer<
	typeof SessionWorkLocationSetParams
>;
export type SessionWorkLocationRenameParams = z.infer<
	typeof SessionWorkLocationRenameParams
>;
export type SessionWorkLocationListParams = z.infer<
	typeof SessionWorkLocationListParams
>;
export type SessionWorkLocationResult = z.infer<
	typeof SessionWorkLocationResult
>;
export type SessionWorkLocationListResult = z.infer<
	typeof SessionWorkLocationListResult
>;
export const SkillListParams = z.object({});
export const SkillSummary = z.object({
	id: z.string(),
	name: z.string(),
	description: z.string(),
	path: z.string(),
	scope: z.enum(["user", "project", "team", "plugin"]),
	version: z.string().default("0.0.0"),
	enabled: z.boolean().default(true),
	trusted: z.boolean().default(false),
	dependencies: z.array(z.string()).default([]),
	status: z
		.enum(["ready", "disabled", "untrusted", "invalid"])
		.default("ready"),
	diagnostics: z.array(z.string()).default([]),
	manifestDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
});
export const SkillListResult = z.object({
	skills: z.array(SkillSummary),
	diagnostics: z
		.array(z.object({ path: z.string(), message: z.string() }))
		.default([]),
});
export const SkillReadParams = z.object({
	id: z.string().min(1),
});
export const SkillReadResult = z.object({
	id: z.string(),
	name: z.string(),
	content: z.string(),
	version: z.string().default("0.0.0"),
	path: z.string(),
	manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
	resources: z.array(z.string()).default([]),
});
export const SkillStateParams = z.object({
	id: z.string().min(1),
	enabled: z.boolean().optional(),
	trusted: z.boolean().optional(),
});
export const SkillCreateParams = z.object({
	id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
	name: z.string().trim().min(1),
	description: z.string().default(""),
	version: z.string().default("0.1.0"),
	dependencies: z.array(z.string()).default([]),
	content: z.string().min(1).max(1_000_000),
});
export const GenerateTitleParams = z.object({
	prompt: z.string().min(1).max(20_000),
	sessionId: z.string().optional(),
	runId: z.string().optional(),
});
export const GenerateTitleResult = z.object({
	title: z.string(),
});
export const SuggestChatFolderParams = z.object({
	prompt: z.string().min(1).max(4_000),
	sessionId: z.string().optional(),
	runId: z.string().optional(),
	folders: z
		.array(
			z.object({
				id: z.string().min(1),
				name: z.string().min(1),
				parentName: z.string().optional(),
				recentTitles: z.array(z.string()).max(3),
			}),
		)
		.min(1)
		.max(50),
});
export const SuggestChatFolderResult = z.object({
	folderId: z.string().optional(),
	confidence: z.number().min(0).max(1),
});
export const SuggestNextPromptParams = z.object({
	sessionId: z.string().optional(),
	runId: z.string().optional(),
	/** What the person last asked, and how the run ended (its closing text). */
	request: z.string().max(4_000),
	answer: z.string().min(1).max(12_000),
});
export const SuggestNextPromptResult = z.object({
	/** What the person would most likely say next, or empty when nothing fits. */
	suggestion: z.string(),
});
export const OrchestrationCostParams = z.object({
	/** The orchestrator's (parent) chat. */
	sessionId: z.string().min(1),
});
export const OrchestrationCostResult = z.object({
	/** Orchestrator and every step together. */
	total: ChatCost,
	parent: ChatCost,
	/** How many automatic check-ins the orchestrator has been woken for. */
	checkIns: z.number().int().nonnegative(),
	children: z.array(
		z.object({ id: z.string(), title: z.string(), cost: ChatCost }),
	),
});
export const OrchestrationStopParams = z.object({
	/** The orchestrator's (parent) chat. */
	sessionId: z.string().min(1),
});
/** What the person does about a step: for one that stopped partial or
 * blocked, `accept` counts it as done (what waits for it starts) and
 * `continue` sends it back to finish what it said remains; for one gone quiet,
 * `nudge` asks it what it is waiting on and `restart` stops the run and starts
 * it again; `retry` starts a fresh attempt at the step, on `model` if given. */
export const OrchestrationStepParams = z.object({
	/** The orchestrator's (parent) chat. */
	sessionId: z.string().min(1),
	/** The step. */
	chatId: z.string().min(1),
	action: z.enum(["accept", "continue", "nudge", "restart", "retry"]),
	/** retry: the model for the fresh attempt (the step's own when left out). */
	model: z.string().trim().min(1).max(200).optional(),
});
export type OrchestrationStepParams = z.infer<typeof OrchestrationStepParams>;
export const OrchestrationStopResult = z.object({
	/** False when the orchestration had already been stopped. */
	stopped: z.boolean(),
	/** How it ended: "cancelled" (the person stopped it); for the spend limit,
	 * "completed" (every step had finished), "incomplete" (some had) or
	 * "failed" (none had). */
	outcome: z.enum(["completed", "incomplete", "failed", "cancelled"]),
	reason: z.enum(["user", "budget"]),
	/** Runs that were still going and were ended. */
	runsStopped: z.number().int().nonnegative(),
	/** Each step's work, saved as a commit on its own branch. */
	committed: z.array(
		z.object({
			chatId: z.string(),
			title: z.string(),
			branch: z.string().optional(),
			commit: z.string().optional(),
			/** True when there was uncommitted work and it was committed now. */
			committed: z.boolean(),
			error: z.string().optional(),
		}),
	),
});
export const SessionSetSummaryParams = z.object({
	sessionId: z.string().min(1),
	text: z.string().max(8_000),
	updatedAt: z.string(),
});
export const GenerateSummaryParams = z.object({
	sessionId: z.string().optional(),
	runId: z.string().optional(),
	priorSummary: z.string().max(4_000).optional(),
	newMessages: z
		.array(
			z.object({
				role: z.string().min(1),
				text: z.string(),
			}),
		)
		.min(1),
});
export const GenerateSummaryResult = z.object({
	summary: z.string(),
});
export const SessionDeleteParams = z.object({
	sessionId: z.string().min(1),
	includeChildren: z.boolean().default(false),
});
export const SessionForkParams = z.object({
	sessionId: z.string().min(1),
	newSessionId: z.string().min(1).optional(),
	throughMessageId: z.string().min(1).optional(),
	title: z.string().trim().min(1).max(200).optional(),
	sideChat: z.boolean().default(false),
});
/** A chat exported elsewhere (`session/export`, json), made a new chat here
 * (moving a chat between a computer and a cloud workspace). */
export const SessionImportParams = z
	.object({
		/** The export's `content`: the chat as JSON. */
		session: z
			.string()
			.min(2)
			.max(12 * 1024 * 1024)
			.optional(),
		/** Or a big one sent before in parts (`session/upload`). */
		uploadId: z.string().min(1).max(100).optional(),
		title: z.string().trim().min(1).max(200).optional(),
	})
	.refine((params) => (params.session === undefined) !== !params.uploadId, {
		message: "Give the chat, or the upload it was sent in",
	});
/** A big chat sent to the daemon in parts: more than one message holds.
 * The first part makes the upload; `session/import` or `session/sync` with
 * its `uploadId` takes it. */
export const SessionUploadParams = z.object({
	uploadId: z.string().min(1).max(100).optional(),
	part: z.string().max(8 * 1024 * 1024),
});
export const SessionUploadResult = z.object({
	uploadId: z.string(),
	/** Characters received so far. */
	size: z.number().int().nonnegative(),
});
/** Replace a chat's history with another place's newer copy of the same
 * chat (`exportSession`, json): its messages, compactions, steps and title,
 * keeping where it runs here. Turns made in the browser reach the app so. */
export const SessionSyncParams = z
	.object({
		sessionId: z.string().min(1).max(200),
		session: z
			.string()
			.min(2)
			.max(12 * 1024 * 1024)
			.optional(),
		/** Or a big one sent before in parts (`session/upload`). */
		uploadId: z.string().min(1).max(100).optional(),
		/** Made here under this id when there is none (docs/design/one-store.md). */
		create: z.boolean().optional(),
	})
	.refine((params) => (params.session === undefined) !== !params.uploadId, {
		message: "Give the chat, or the upload it was sent in",
	});
/** Truncate a conversation in place to just before `toMessageId`. The
 * dropped tail is archived in the session file (Session.rewinds). With
 * restoreCode, every checkpoint the dropped runs created is restored. */
export const SessionRewindParams = z.object({
	sessionId: z.string().min(1),
	toMessageId: z.string().min(1),
	restoreCode: z.boolean().default(false),
});
export const SessionRewindResult = z.object({
	sessionId: z.string(),
	removedMessages: z.number().int().nonnegative(),
	restoredFiles: z.array(z.string()),
});
export const SessionCompactParams = z.object({
	sessionId: z.string().min(1),
});
export const SessionCompactResult = z.object({
	sessionId: z.string(),
	compactionId: z.string(),
	beforeTokens: z.number().int().nonnegative(),
	afterTokens: z.number().int().nonnegative(),
});
export const PlanDecisionParams = z
	.object({
		sessionId: z.string().min(1),
		requestId: z.string().min(1),
		/** "reply" is a message the user sent while the plan waited: not a
		 * decision. The text is in `feedback`; the agent reads it and judges
		 * whether it is about the plan, a new request or a question. */
		decision: z.enum(["approve", "reject", "reply"]),
		feedback: z.string().trim().optional(),
		/** The user-edited plan (markdown) to implement instead of the proposal. */
		plan: z.string().trim().min(1).max(64_000).optional(),
		/** Images sent with a "reply". */
		images: z.array(ImageAttachment).optional(),
		/** The id of the user's message, for a "reply". */
		messageId: z.string().min(1).optional(),
	})
	.refine(
		(value) =>
			value.decision === "reply" || (value.feedback?.length ?? 0) <= 8_000,
		{
			message: "plan feedback must not exceed 8000 characters",
			path: ["feedback"],
		},
	)
	.refine(
		(value) =>
			value.decision !== "reply" ||
			Boolean(value.feedback?.length) ||
			Boolean(value.images?.length),
		{ message: "a reply needs text or an image", path: ["feedback"] },
	);
export const SessionResumeParams = z.object({
	sessionId: z.string().min(1),
	runId: z.string().min(1).optional(),
	newRunId: z.string().min(1).optional(),
	prompt: z.string().min(1).optional(),
	model: z.string().optional(),
	permissionMode: CompatiblePermissionMode.optional(),
	/** "resume" continues the stopped turn from where it ended; "retry" asks
	 * for the stopped turn's request again. Both keep every recorded step of
	 * the stopped turn in the model's history (only session/rewind drops it). */
	intent: z.enum(["resume", "retry"]).optional(),
});
export const SessionExportParams = z.object({
	sessionId: z.string().min(1),
	format: z.enum(["json", "markdown"]).default("json"),
	shareSafe: z.boolean().default(true),
	/** Asks for the export in parts of at most this many characters: one
	 * reply with a whole big chat is more than the daemon sends at once. */
	limit: z.number().int().positive().optional(),
	/** The export a later part comes from (the first part's `exportId`). */
	exportId: z.string().min(1).optional(),
	/** Where the part starts, in characters (the last part's `next`). */
	offset: z.number().int().nonnegative().optional(),
	/** The most characters a json export may come to (a copy sent to
	 * another place): a chat that would be longer has its longest messages
	 * cut, each saying so, until it fits. Absent: the whole chat. */
	budget: z.number().int().positive().optional(),
});
export const SessionExportResult = z.object({
	sessionId: z.string(),
	format: z.enum(["json", "markdown"]),
	shareSafe: z.boolean(),
	content: z.string(),
	/** With `limit`: the export the parts come from, its whole length, and
	 * where the next part starts (absent on the last part). */
	exportId: z.string().optional(),
	total: z.number().int().nonnegative().optional(),
	next: z.number().int().nonnegative().optional(),
});
export const ContextLimitsGetParams = z.object({
	sessionId: z.string().min(1).optional(),
	model: z.string().min(1).optional(),
	modelContextWindow: z.number().int().positive().optional(),
	modelOutputLimit: z.number().int().positive().optional(),
	attachmentTokens: z.number().int().nonnegative().default(0),
	/** This chat's spend limit, so the reply can say how much of it is used. */
	chatBudgetUsd: z.number().nonnegative().optional(),
});
export const ContextLimitsSetParams = z
	.object({
		scope: z.enum(["global", "workspace", "chat"]),
		sessionId: z.string().min(1).optional(),
		limits: ContextLimits,
	})
	.superRefine((value, context) => {
		if (value.scope === "chat" && !value.sessionId) {
			context.addIssue({
				code: "custom",
				message: "sessionId is required for chat context limits",
				path: ["sessionId"],
			});
		}
	});
export const CompactionPreviewParams = z.object({
	sessionId: z.string().min(1),
	model: z.string().min(1).optional(),
	kind: z
		.enum(["deterministic-compaction", "provider-summary"])
		.default("deterministic-compaction"),
	targetTokens: z.number().int().positive().optional(),
	// An already-maintained rolling summary (e.g. a chat's own running
	// summary) the caller offers in place of a fresh provider-summary call.
	// Used only when kind is "provider-summary" and coversThroughMessageId
	// is at or after the compaction boundary; otherwise ignored and a fresh
	// provider summary is generated as before.
	precomputedSummary: z
		.object({
			text: z.string().min(1),
			coversThroughMessageId: z.string().min(1),
		})
		.optional(),
});
export const CompactionEditParams = z.object({
	sessionId: z.string().min(1),
	compactionId: z.string().min(1),
	content: z.string().min(1),
});
export const CompactionDecisionParams = z.object({
	sessionId: z.string().min(1),
	compactionId: z.string().min(1),
});
export const CompactionRollbackParams = z.object({
	sessionId: z.string().min(1),
	compactionId: z.string().min(1).optional(),
});
export type SessionCreateParams = z.infer<typeof SessionCreateParams>;
export type SessionListParams = z.infer<typeof SessionListParams>;
export type SessionSearchParams = z.infer<typeof SessionSearchParams>;
export type SessionRenameParams = z.infer<typeof SessionRenameParams>;
export type GenerateTitleParams = z.infer<typeof GenerateTitleParams>;
export type SuggestChatFolderParams = z.infer<typeof SuggestChatFolderParams>;
export type SuggestChatFolderResult = z.infer<typeof SuggestChatFolderResult>;
export type SuggestNextPromptParams = z.infer<typeof SuggestNextPromptParams>;
export type SuggestNextPromptResult = z.infer<typeof SuggestNextPromptResult>;
export type OrchestrationCostParams = z.infer<typeof OrchestrationCostParams>;
export type OrchestrationCostResult = z.infer<typeof OrchestrationCostResult>;
export type OrchestrationStopParams = z.infer<typeof OrchestrationStopParams>;
export type OrchestrationStopResult = z.infer<typeof OrchestrationStopResult>;
export type SkillSummary = z.infer<typeof SkillSummary>;
export type SkillListResult = z.infer<typeof SkillListResult>;
export type SkillReadParams = z.infer<typeof SkillReadParams>;
export type SkillReadResult = z.infer<typeof SkillReadResult>;
export type SkillStateParams = z.infer<typeof SkillStateParams>;
export type SkillCreateParams = z.infer<typeof SkillCreateParams>;
export type GenerateTitleResult = z.infer<typeof GenerateTitleResult>;
export type SessionSetSummaryParams = z.infer<typeof SessionSetSummaryParams>;
export type GenerateSummaryParams = z.infer<typeof GenerateSummaryParams>;
export type GenerateSummaryResult = z.infer<typeof GenerateSummaryResult>;
export type SessionDeleteParams = z.infer<typeof SessionDeleteParams>;
export type SessionForkParams = z.infer<typeof SessionForkParams>;
export type SessionImportParams = z.infer<typeof SessionImportParams>;
export type SessionSyncParams = z.infer<typeof SessionSyncParams>;
export type SessionResumeParams = z.infer<typeof SessionResumeParams>;
export type SessionRewindParams = z.input<typeof SessionRewindParams>;
export type SessionRewindResult = z.infer<typeof SessionRewindResult>;
export type SessionCompactParams = z.infer<typeof SessionCompactParams>;
export type SessionCompactResult = z.infer<typeof SessionCompactResult>;
export type PlanDecisionParams = z.infer<typeof PlanDecisionParams>;
export type SessionExportParams = z.infer<typeof SessionExportParams>;
export type SessionExportResult = z.infer<typeof SessionExportResult>;
export type ContextLimitsGetParams = z.infer<typeof ContextLimitsGetParams>;
export type ContextLimitsSetParams = z.infer<typeof ContextLimitsSetParams>;
export type CompactionPreviewParams = z.infer<typeof CompactionPreviewParams>;
export type CompactionEditParams = z.infer<typeof CompactionEditParams>;
export type CompactionDecisionParams = z.infer<typeof CompactionDecisionParams>;
export type CompactionRollbackParams = z.infer<typeof CompactionRollbackParams>;

const HttpUrl = z
	.string()
	.url()
	.refine(
		(value) => value.startsWith("http://") || value.startsWith("https://"),
		{
			message: "must be an HTTP(S) URL",
		},
	);

export const ProviderAuth = z.discriminatedUnion("type", [
	z.object({ type: z.literal("none") }),
	z.object({
		type: z.literal("api-key"),
		apiKey: z.string().min(1),
		header: z.string().min(1).default("Authorization"),
		scheme: z.string().default("Bearer"),
	}),
	z.object({ type: z.literal("databricks-pat"), token: z.string().min(1) }),
	z.object({
		type: z.literal("databricks-oauth-m2m"),
		clientId: z.string().min(1),
		clientSecret: z.string().min(1),
		scope: z.string().min(1).default("all-apis"),
	}),
	z.object({
		type: z.literal("databricks-oauth-user"),
		clientId: z.string().min(1).default("databricks-cli"),
		refreshToken: z.string().min(1),
	}),
]);
export type ProviderAuth = z.infer<typeof ProviderAuth>;

export const OpenAICompatibleProfile = z.object({
	kind: z.literal("openai-compatible"),
	id: z.string().min(1),
	displayName: z.string().min(1).optional(),
	baseUrl: HttpUrl,
	defaultModel: z.string().min(1).optional(),
	imageGenerationModels: z.array(z.string().min(1)).optional(),
	imageEditingModels: z.array(z.string().min(1)).optional(),
	manualContextWindow: z.number().int().positive().optional(),
	manualOutputLimit: z.number().int().positive().optional(),
	auth: z
		.discriminatedUnion("type", [
			z.object({ type: z.literal("none") }),
			z.object({
				type: z.literal("api-key"),
				apiKey: z.string().min(1),
				header: z.string().min(1).default("Authorization"),
				scheme: z.string().default("Bearer"),
			}),
		])
		.default({ type: "none" }),
});
export type OpenAICompatibleProfile = z.infer<typeof OpenAICompatibleProfile>;

export const LocalServer = z.enum([
	"ollama",
	"lm-studio",
	"vllm",
	"llama-cpp",
	"openai-compatible",
]);
export type LocalServer = z.infer<typeof LocalServer>;

export const LocalProviderProfile = z.object({
	kind: z.literal("local"),
	id: z.string().min(1),
	displayName: z.string().min(1).optional(),
	server: LocalServer,
	baseUrl: HttpUrl,
	defaultModel: z.string().min(1).optional(),
	imageGenerationModels: z.array(z.string().min(1)).optional(),
	imageEditingModels: z.array(z.string().min(1)).optional(),
	manualContextWindow: z.number().int().positive().optional(),
	manualOutputLimit: z.number().int().positive().optional(),
	allowExternal: z.boolean().default(false),
	auth: z
		.discriminatedUnion("type", [
			z.object({ type: z.literal("none") }),
			z.object({
				type: z.literal("api-key"),
				apiKey: z.string().min(1),
				header: z.string().min(1).default("Authorization"),
				scheme: z.string().default("Bearer"),
			}),
		])
		.default({ type: "none" }),
});
export type LocalProviderProfile = z.infer<typeof LocalProviderProfile>;

export const ReasoningEffortModel = z.object({
	id: z.string().min(1),
	levels: z
		.array(ReasoningEffort)
		.min(1)
		.default(["none", "low", "medium", "high"]),
	// Some models (observed: OpenAI's GPT-5.4+ checkpoints, served through
	// Databricks) reject non-"none" reasoning_effort whenever function tools
	// are present on the Chat Completions endpoint, but support the full
	// combination on the OpenAI Responses API — a structurally different
	// request/response shape (POST /serving-endpoints/responses, not
	// /serving-endpoints/<id>/invocations). Defaults to "chat" for every
	// existing/unconfigured model.
	endpoint: z.enum(["chat", "responses"]).default("chat"),
});
export type ReasoningEffortModel = z.infer<typeof ReasoningEffortModel>;

export const DatabricksProfile = z.object({
	kind: z.literal("databricks"),
	id: z.string().min(1),
	displayName: z.string().min(1).optional(),
	workspaceUrl: HttpUrl,
	baseUrl: HttpUrl.optional(),
	apiMode: z
		.enum(["serving-endpoints", "unity-ai-gateway"])
		.default("serving-endpoints"),
	// Explicit overrides for endpoints not covered by HitchQuill's verified model
	// capability defaults. Databricks discovery omits reasoning-level metadata.
	reasoningEffortModels: z.array(ReasoningEffortModel).default([]),
	endpointNamePrefix: z.string().min(1).optional(),
	endpointTask: z.string().min(1).optional(),
	endpointTagKey: z.string().min(1).optional(),
	endpointTagValue: z.string().min(1).optional(),
	onlyReadyEndpoints: z.boolean().default(false),
	defaultModel: z.string().min(1).optional(),
	imageGenerationModels: z.array(z.string().min(1)).optional(),
	imageEditingModels: z.array(z.string().min(1)).optional(),
	manualContextWindow: z.number().int().positive().optional(),
	manualOutputLimit: z.number().int().positive().optional(),
	auth: z.union([
		z.object({ type: z.literal("databricks-pat"), token: z.string().min(1) }),
		z.object({
			type: z.literal("databricks-cli"),
			profile: z.string().min(1).default("DEFAULT"),
		}),
		z.object({
			type: z.literal("databricks-oauth-m2m"),
			clientId: z.string().min(1),
			clientSecret: z.string().min(1),
			scope: z.string().min(1).default("all-apis"),
		}),
		z.object({
			type: z.literal("databricks-oauth-user"),
			clientId: z.string().min(1).default("databricks-cli"),
			refreshToken: z.string().min(1),
		}),
		// A cloud task on the person's stored sign-in: its pod keeps a
		// short-lived access token in this file ({ accessToken, expiresAt }),
		// renewed from the control plane, and never holds a refresh token.
		z.object({
			type: z.literal("databricks-token-file"),
			path: z.string().min(1),
		}),
	]),
});
export type DatabricksProfile = z.infer<typeof DatabricksProfile>;

export const ProviderProfile = z.discriminatedUnion("kind", [
	OpenAICompatibleProfile,
	LocalProviderProfile,
	DatabricksProfile,
]);
export type ProviderProfile = z.infer<typeof ProviderProfile>;

export const ProviderModel = z.object({
	id: z.string().min(1),
	displayName: z.string().min(1).optional(),
	ownedBy: z.string().optional(),
	state: z.string().optional(),
	source: z.enum([
		"openai-model",
		"local-model",
		"databricks-endpoint",
		"unity-model-service",
	]),
	supportsChat: z.boolean().optional(),
	supportsStreaming: z.boolean().optional(),
	supportsTools: z.boolean().optional(),
	supportsImageInput: z.boolean().optional(),
	supportsImageGeneration: z.boolean().optional(),
	supportsImageEditing: z.boolean().optional(),
	supportsReasoningEffort: z.boolean().optional(),
	reasoningEffortLevels: z.array(ReasoningEffort).optional(),
	contextWindow: z.number().int().positive().optional(),
	outputLimit: z.number().int().positive().optional(),
	limitsSource: z
		.enum(["provider", "profile-override", "known-model"])
		.optional(),
	/** US dollars per million tokens in and out, for choosing between models. */
	pricePerMillion: z
		.object({
			input: z.number(),
			output: z.number(),
			basis: z.enum(["billing", "estimate"]),
		})
		.optional(),
});
export type ProviderModel = z.infer<typeof ProviderModel>;

export const ProviderModelsParams = z.object({ profile: ProviderProfile });
export type ProviderModelsParams = z.infer<typeof ProviderModelsParams>;
export const ProviderModelsResult = z.object({
	models: z.array(ProviderModel),
});
export type ProviderModelsResult = z.infer<typeof ProviderModelsResult>;

export const WeightedModelFamily = z.object({
	family: z.string().trim().min(1).max(100),
	weight: z.number().int().positive().max(1_000),
	// Applied only when a run doesn't already carry an explicit
	// reasoningEffort (e.g. from the user's model/effort picker) and
	// auto-routing lands on this family.
	reasoningEffort: ReasoningEffort.optional(),
});
export type WeightedModelFamily = z.infer<typeof WeightedModelFamily>;

export const WeightedModelFamilies = z
	.array(WeightedModelFamily)
	.min(1)
	.max(20)
	.superRefine((preferences, context) => {
		const seen = new Set<string>();
		for (const [index, preference] of preferences.entries()) {
			const family = preference.family.toLowerCase();
			if (seen.has(family)) {
				context.addIssue({
					code: "custom",
					message: `duplicate model family: ${preference.family}`,
					path: [index, "family"],
				});
			}
			seen.add(family);
		}
	});

/**
 * Finer task types for business work. Each is optional in the preferences: a
 * type with no entry routes like the general category it falls under.
 */
export const BusinessTaskCategory = z.enum([
	"spreadsheet",
	"document",
	"presentation",
	"dashboard",
	"campaign-review",
	"plan",
	"script",
	"quick-answer",
]);
export type BusinessTaskCategory = z.infer<typeof BusinessTaskCategory>;

export const AutoModelPreferences = z.object({
	planning: WeightedModelFamilies,
	implementation: WeightedModelFamilies,
	documentation: WeightedModelFamilies,
	exploration: WeightedModelFamilies,
	spreadsheet: WeightedModelFamilies.optional(),
	document: WeightedModelFamilies.optional(),
	presentation: WeightedModelFamilies.optional(),
	dashboard: WeightedModelFamilies.optional(),
	"campaign-review": WeightedModelFamilies.optional(),
	plan: WeightedModelFamilies.optional(),
	script: WeightedModelFamilies.optional(),
	"quick-answer": WeightedModelFamilies.optional(),
});
export type AutoModelPreferences = z.infer<typeof AutoModelPreferences>;
export const defaultAutoModelPreferences: AutoModelPreferences = {
	planning: [{ family: "gpt-5_6-sol", weight: 1, reasoningEffort: "medium" }],
	implementation: [{ family: "sonnet-5", weight: 1 }],
	documentation: [
		{ family: "gpt-5_6-sol", weight: 1, reasoningEffort: "medium" },
	],
	exploration: [
		{ family: "gpt-5_6-sol", weight: 1, reasoningEffort: "medium" },
	],
};

export const SubagentModelPreference = z.discriminatedUnion("type", [
	z.object({ type: z.literal("inherit") }).strict(),
	z
		.object({
			type: z.literal("model"),
			model: z.string().trim().min(1).max(300),
		})
		.strict(),
	z
		.object({
			type: z.literal("family"),
			family: z.string().trim().min(1).max(100),
		})
		.strict(),
	z
		.object({
			type: z.literal("auto"),
			preferences: WeightedModelFamilies,
		})
		.strict(),
]);
export type SubagentModelPreference = z.infer<typeof SubagentModelPreference>;

/** A kind of work the user named for Auto, in their own words: what counts as
 * it, and which models (by weight) do it. */
export const AutoCategory = z.object({
	/** Stable, lowercase: it is what the sorting model answers with. */
	id: z
		.string()
		.trim()
		.min(1)
		.max(40)
		.regex(/^[a-z0-9][a-z0-9-]*$/),
	name: z.string().trim().min(1).max(60),
	description: z.string().trim().min(1).max(300),
	preferences: WeightedModelFamilies,
});
export type AutoCategory = z.infer<typeof AutoCategory>;

/** How many categories Auto can sort between (the four defaults included). */
export const AUTO_CATEGORY_LIMIT = 10;

/** What each default category means, for the sorting model, until the user
 * words it their own way. */
export const defaultAutoCategoryDescriptions: Record<
	AutoModelTaskCategory,
	string
> = {
	planning: "Plans, architecture and hard bugs that need thinking first",
	exploration:
		"Questions about the code: reading, explaining, looking things up",
	implementation: "Changing code across files, fixing bugs, adding features",
	documentation: "READMEs, comments, changelogs and release notes",
};

/** How the daemon picks a model for a turn the user did not choose one for.
 * Sent to a running daemon when the edition changes (business routes every turn
 * through the admin's table), so no restart is needed. */
export const ModelRoutingConfig = z.object({
	enabled: z.boolean(),
	strategy: z.enum(["weighted", "economy", "chain"]).default("weighted"),
	priceHints: z.record(z.string(), z.number()).default({}),
	priceWarehouseId: z.string().optional(),
	/** Validated by the daemon against its own preference shape. */
	preferences: z.record(z.string(), z.unknown()),
	/** Auto reads each request with a small model and sorts it into one of the
	 * default categories or the user's own. Off, it sorts by rules as before. */
	sortWithModel: z.boolean().default(false),
	/** The small model that sorts ("" = the cheapest-class model listed). */
	classifierModel: z.string().max(200).default(""),
	/** The user's own kinds of work (the defaults are in `preferences`). */
	categories: z.array(AutoCategory).max(AUTO_CATEGORY_LIMIT).default([]),
	/** The user's wording of what each default category means. */
	descriptions: z.record(z.string(), z.string().max(300)).default({}),
});
export type ModelRoutingConfig = z.infer<typeof ModelRoutingConfig>;

/** Which category a sample request sorts into, and which models would do it:
 * the "Try a request" box of Configure Auto. */
export const AutoRoutingTestResult = z.object({
	/** "model" when the sorting model chose; "rules" when it could not and the
	 * built-in rules did. */
	by: z.enum(["model", "rules"]),
	categoryId: z.string(),
	categoryName: z.string(),
	/** The next closest category, when the sorting model named one. */
	runnerUp: z.string().optional(),
	models: z.array(z.object({ family: z.string(), share: z.number() })),
	classifierModel: z.string().optional(),
	/** Why it fell back to the rules, in a few words. */
	reason: z.string().optional(),
});
export type AutoRoutingTestResult = z.infer<typeof AutoRoutingTestResult>;
export const AutoRoutingTestParams = z.object({
	prompt: z.string().trim().min(1).max(2_000),
});
export type AutoRoutingTestParams = z.infer<typeof AutoRoutingTestParams>;

/** Settings a running daemon reads when it needs them (per turn or per call),
 * so changing them never needs a restart. Every field is optional: only what
 * is present is applied. The daemon holds them as the `HITCHQUILL_*` values it was
 * started with. */
export const RuntimeConfig = z
	.object({
		/** hitchquill.models.utility ("" = auto, "same", or a model id). */
		utilityModel: z.string().max(200).optional(),
		/** hitchquill.cost.runBudgetUsd (0 = none). */
		runBudgetUsd: z.number().min(0).max(1_000_000).optional(),
		/** hitchquill.cost.chatBudgetUsd, the default per-chat limit (0 = none). */
		chatBudgetUsd: z.number().min(0).max(1_000_000).optional(),
		/** hitchquill.cleanup.taskFolderDays: remove finished task folders with nothing
		 * uncommitted after this many days (0 = never). */
		taskFolderDays: z.number().min(0).max(3650).optional(),
		/** hitchquill.cost.stopAtBudgetMultiple (0 = never stop a run). */
		runBudgetStopMultiple: z.number().min(0).max(1_000).optional(),
		/** hitchquill.subagents.exploreOnUtilityModel: "auto" or "same". */
		subagentExploreModel: z.enum(["auto", "same"]).optional(),
		/** The window's edition. It changes how the agent talks (plain language
		 * for business), never what it may do. */
		edition: z.enum(["business", "developer"]).optional(),
		/** hitchquill.computerUse.grantMinutes: how long an allowed app or tab stays
		 * allowed after its last use. */
		appGrantMinutes: z.number().int().min(5).max(480).optional(),
		/** hitchquill.computerUse.trustedHosts: comma-separated host patterns
		 * (`*.example.org`) that are asked about like any other site, with no
		 * public/internal mix warning. */
		trustedHosts: z.string().max(4_000).optional(),
	})
	.strict();
export type RuntimeConfig = z.infer<typeof RuntimeConfig>;

export const SubagentModelPolicy = z
	.object({
		default: SubagentModelPreference.default({ type: "inherit" }),
		roles: z
			.record(z.string().regex(/^[a-zA-Z0-9._-]+$/), SubagentModelPreference)
			.default({}),
		taskCategories: z
			.object({
				planning: SubagentModelPreference.optional(),
				implementation: SubagentModelPreference.optional(),
				documentation: SubagentModelPreference.optional(),
				exploration: SubagentModelPreference.optional(),
			})
			.strict()
			.default({}),
	})
	.strict();
export type SubagentModelPolicy = z.infer<typeof SubagentModelPolicy>;
export const defaultSubagentModelPolicy: SubagentModelPolicy = {
	default: { type: "inherit" },
	roles: {},
	taskCategories: {},
};

export const ProviderTestParams = z.object({
	profile: ProviderProfile,
});
export type ProviderTestParams = z.infer<typeof ProviderTestParams>;

export const ProviderHealthStatus = z.enum([
	"healthy",
	"degraded",
	"unavailable",
	"misconfigured",
	"unauthorized",
	"offline",
]);
export type ProviderHealthStatus = z.infer<typeof ProviderHealthStatus>;

export const ProviderDiagnostic = z.object({
	code: z.enum([
		"configuration",
		"authentication",
		"network",
		"model-unavailable",
		"capability-degraded",
		"provider-response",
	]),
	severity: z.enum(["info", "warning", "error"]),
	message: z.string().min(1),
	retryable: z.boolean(),
});
export type ProviderDiagnostic = z.infer<typeof ProviderDiagnostic>;

/**
 * Capabilities which are authoritative for a selected provider/model pair.
 * Defaults keep protocol 0.1 peers able to parse the original chat/streaming/
 * tools-only provider test response while treating new capabilities
 * conservatively until they have been negotiated.
 */
export const ProviderCapabilityMatrix = z.object({
	chat: z.boolean(),
	streaming: z.boolean(),
	tools: z.boolean(),
	imageInput: z.boolean().default(false),
	imageGeneration: z.boolean().default(false),
	imageEditing: z.boolean().default(false),
	reasoningEffort: z.boolean().default(false),
	inlineCompletion: z.boolean().default(false),
	modelDiscovery: z.boolean().default(true),
	localOffline: z.boolean().default(false),
});
export type ProviderCapabilityMatrix = z.infer<typeof ProviderCapabilityMatrix>;

export const ProviderCapabilitiesParams = z.object({
	profile: ProviderProfile,
	model: z.string().trim().min(1).optional(),
	refresh: z.boolean().default(false),
});
export type ProviderCapabilitiesParams = z.infer<
	typeof ProviderCapabilitiesParams
>;

export const ProviderCapabilitiesResult = z.object({
	protocolVersion: z.literal("1.0"),
	profileId: z.string().min(1),
	providerKind: z.enum(["openai-compatible", "local", "databricks"]),
	selectedModel: z.string().optional(),
	health: ProviderHealthStatus,
	capabilities: ProviderCapabilityMatrix,
	models: z.array(ProviderModel),
	checkedAt: z.string().datetime(),
	source: z.enum(["probe", "discovery", "cache"]),
	issues: z.array(ProviderDiagnostic).default([]),
});
export type ProviderCapabilitiesResult = z.infer<
	typeof ProviderCapabilitiesResult
>;

export const ProviderTestResult = z.object({
	ok: z.boolean(),
	message: z.string(),
	latencyMs: z.number().nonnegative(),
	modelsDiscovered: z.number().int().nonnegative().optional(),
	selectedModel: z.string().optional(),
	capabilities: ProviderCapabilityMatrix.optional(),
	health: ProviderHealthStatus.optional(),
	issues: z.array(ProviderDiagnostic).default([]),
	diagnostics: z.array(z.string()).default([]),
});
export type ProviderTestResult = z.infer<typeof ProviderTestResult>;

export const ClarificationQuestion = z.object({
	id: z.string().trim().min(1).max(100),
	question: z.string().trim().min(1).max(2_000),
	/** Short chip label (e.g. "Auth method"). */
	header: z.string().trim().max(40).optional(),
	options: z
		.array(
			z.object({
				label: z.string().trim().min(1).max(200),
				description: z.string().trim().max(500).optional(),
			}),
		)
		.min(2)
		.max(5),
	multiSelect: z.boolean().optional(),
	/** Exact label of the recommended option. */
	recommended: z.string().trim().min(1).max(200).optional(),
});
export type ClarificationQuestion = z.infer<typeof ClarificationQuestion>;

/** The thinking efforts a scheduled task's runs can be given. */
export const ScheduledEffort = z.enum([
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

/** When the person is told about a scheduled task's run. */
export const ScheduledNotify = z.enum([
	"failures",
	"always",
	"changes",
	"never",
]);

/** What the agent can do to a scheduled task, as the tab's buttons can. */
export const ScheduledManageAction = z.enum([
	"update",
	"run",
	"stop",
	"pause",
	"resume",
	"delete",
	"new_link",
	"copy_template",
	"open_form",
]);

/**
 * What else the Scheduled tab's form sets, for the agent's scheduled-task
 * tools: the thinking effort, which chat the results go to, the folder new
 * chats are filed in, the project, posting messages, and (when created)
 * whether it starts paused. Secrets, sign-ins and a cloud task's files are
 * the form's alone.
 */
export const ScheduledTaskOptions = z.object({
	effort: ScheduledEffort.optional(),
	/** new: a chat of its own each run; existing: always one chat (chatId, or
	 * the chat the first run starts); none: no chat (cloud only). */
	chatMode: z.enum(["new", "existing", "none"]).optional(),
	/** existing: the chat; "this" is the chat the agent is in. */
	chatId: z.string().trim().min(1).max(200).optional(),
	/** new: the chat folder each run's chat is filed in. */
	filingFolderId: z.string().trim().min(1).max(200).optional(),
	/** The project folder it runs in (a path or an open folder's name). */
	folder: z.string().trim().min(1).max(4_000).optional(),
	/** May post messages with nobody there (asks the person again). */
	postMessages: z.boolean().optional(),
	/** false: created or kept paused. */
	enabled: z.boolean().optional(),
	/** When the person hears about a run. */
	notify: ScheduledNotify.optional(),
	/** Cloud: a run is stopped once it has cost this many dollars. 0 clears it. */
	spendCapUsd: z.number().min(0).max(1_000).optional(),
	/** Cloud: a private link that also starts a run (asks the person). */
	webhook: z.boolean().optional(),
	/** Which sends to the link start a run. */
	webhookFilter: z.enum(["any", "gitlab-merge-request-opened"]).optional(),
	/** new: file each run's chat in a new "Scheduled tasks / <name>" folder. */
	fileInNewFolder: z.boolean().optional(),
	/** Created: run it once as soon as it is saved. */
	runAfterSave: z.boolean().optional(),
});
export type ScheduledTaskOptions = z.infer<typeof ScheduledTaskOptions>;

export const ToolRequest = z.discriminatedUnion("tool", [
	z.object({
		id: z.string(),
		tool: z.literal("prepareWorktree"),
		task: z.string().trim().min(1).max(500),
		existingPath: z.string().trim().min(1).max(4096).optional(),
		/** Make a new worktree even when the chat already has one. */
		fresh: z.boolean().optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("readFile"),
		path: z.string().min(1),
		/** 1-based first line to read. */
		offset: z.number().int().positive().optional(),
		/** Maximum number of lines to read (default 2000). */
		limit: z.number().int().positive().optional(),
		/** Page or section range of extracted document text, e.g. "3" or "3-7" (max 20). */
		pages: z.string().trim().min(1).max(40).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("writeFile"),
		path: z.string().min(1),
		content: z.string(),
		expectedHash: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("applyPatch"),
		path: z.string().min(1),
		patch: z.string().min(1),
		expectedHash: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("searchReplace"),
		path: z.string().min(1),
		search: z.string().min(1),
		replace: z.string(),
		replaceAll: z.boolean().default(false),
		expectedHash: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("editBatch"),
		edits: z
			.array(
				z.discriminatedUnion("kind", [
					z.object({
						kind: z.literal("writeFile"),
						path: z.string().min(1),
						content: z.string(),
						expectedHash: z
							.string()
							.regex(/^[a-f0-9]{64}$/)
							.optional(),
					}),
					z.object({
						kind: z.literal("applyPatch"),
						path: z.string().min(1),
						patch: z.string().min(1),
						expectedHash: z
							.string()
							.regex(/^[a-f0-9]{64}$/)
							.optional(),
					}),
					z.object({
						kind: z.literal("searchReplace"),
						path: z.string().min(1),
						search: z.string().min(1),
						replace: z.string(),
						replaceAll: z.boolean().default(false),
						expectedHash: z
							.string()
							.regex(/^[a-f0-9]{64}$/)
							.optional(),
					}),
				]),
			)
			.min(1),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("run"),
		// Bounded so one malformed or hostile call cannot carry megabytes into
		// an approval prompt, the audit log or a process table.
		command: z.string().min(1).max(4096),
		/** What the command does, in a few words, past tense ("Listed the test
		 * files"): the step's title in the chat. Display only, never run. */
		description: z.string().trim().min(1).max(120).optional(),
		args: z.array(z.string().max(262_144)).max(1024).default([]),
		cwd: z.string().max(4096).optional(),
		env: z
			.record(z.string().max(256), z.string().max(32_768))
			.refine((value) => Object.keys(value).length <= 256, {
				message: "too many environment variables",
			})
			.optional(),
		timeoutMs: z.number().int().positive().max(86_400_000).optional(),
		outputCapBytes: z.number().int().positive().max(268_435_456).optional(),
		/** Start it and return at once; its output keeps streaming to the chat
		 * and wait_for (condition process) waits for it. */
		runInBackground: z.boolean().optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("task"),
		description: z.string().min(1),
		subagentType: z.enum([
			"explore",
			"shell",
			"generalPurpose",
			"browser",
			"verifier",
			"test-runner",
		]),
		prompt: z.string().min(1),
		definitionId: z
			.string()
			.regex(/^[a-zA-Z0-9._-]+$/)
			.optional(),
		model: z.string().trim().min(1).max(300).optional(),
		runInBackground: z.boolean().default(false),
		/** Start from the parent's conversation and cached prompt prefix. */
		fork: z.boolean().optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("taskOutput"),
		taskId: z.string().min(1),
		includeTranscript: z.boolean().default(false),
	}),
	/** Wait inside the daemon (no model calls) for a condition: a read-only
	 * status command to succeed or settle, a file to appear or change, or a
	 * background process/task to finish. */
	z.object({
		id: z.string(),
		tool: z.literal("waitFor"),
		condition: z.enum(["command", "file", "process", "task", "ci_job"]),
		/** ci_job: the GitLab project ("group/sub/project" or its id), the
		 * pipeline, and the job's name. HitchQuill finds the job in the pipeline or
		 * any child (downstream) pipeline it started. */
		ciProject: z.string().min(1).max(300).optional(),
		ciPipelineId: z.string().min(1).max(300).optional(),
		ciJob: z.string().min(1).max(200).optional(),
		/** What is being waited on, in a few plain words ("the Anchor build
		 * pipeline"): the person sees this, not the command that polls. */
		description: z.string().max(120).optional(),
		command: z.string().min(1).optional(),
		args: z.array(z.string()).default([]),
		cwd: z.string().optional(),
		/** command: done when output matches this regex; file: when the
		 * file's content does. */
		successPattern: z.string().min(1).max(500).optional(),
		/** command / file: stop early (failed) when output matches this regex. */
		failurePattern: z.string().min(1).max(500).optional(),
		/** command: done when the exit code equals this. */
		successExitCode: z.number().int().optional(),
		/** command: `success` (pattern/exit code), `stable` (output stops
		 * changing for two polls) or `change` (output differs from the first). */
		until: z.enum(["success", "stable", "change"]).default("success"),
		/** file: path to wait for (appear, or change when it already exists;
		 * with a pattern, until its content matches). */
		path: z.string().min(1).optional(),
		processId: z.string().min(1).optional(),
		taskId: z.string().min(1).optional(),
		intervalSeconds: z.number().int().min(5).max(600).default(30),
		timeoutSeconds: z.number().int().min(10).max(3_600).default(1_800),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("chatTask"),
		/** `start` releases a waiting step now; `cancel` drops one that has not started. */
		action: z.enum([
			"create",
			"status",
			"message",
			"start",
			"cancel",
			"rename",
			"delete",
			"fork",
			"rewind",
			"compact",
			"set_permission_mode",
			"archive",
			"unarchive",
			"pin",
			"unpin",
			"mark_read",
			"mark_unread",
			"move_to_folder",
			"remove_from_folder",
		]),
		chatId: z.string().optional(),
		/** move_to_folder: the sidebar folder to put the chat in (created when new). */
		folder: z.string().trim().min(1).max(120).optional(),
		/** fork: copy through this message; rewind: drop this message and everything after. */
		messageId: z.string().trim().min(1).max(200).optional(),
		/** rewind: also restore the files the dropped runs changed. */
		restoreCode: z.boolean().optional(),
		/** set_permission_mode: a more restrictive mode for another chat. */
		permissionMode: z.enum(["review", "sandbox", "allowlist"]).optional(),
		title: z.string().trim().min(1).max(120).optional(),
		prompt: z.string().trim().min(1).max(20_000).optional(),
		/** Create only: child chats this one waits for. It starts by itself when they have all finished. */
		after: z.array(z.string().trim().min(1).max(200)).max(8).optional(),
		/** Create only: the plan stages this child carries out, by number or title. Empty for work the plan did not name. */
		stages: z.array(z.string().trim().min(1).max(200)).max(8).optional(),
		/** Only honoured when the user let the parent pick child models. */
		model: z.string().trim().min(1).max(200).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("askUser"),
		// The first (or only) question. With `questions`, these mirror
		// questions[0] so clients that only know single questions still work.
		question: z.string().trim().min(1).max(2_000),
		options: z.array(z.string().trim().min(1).max(200)).min(2).max(5),
		recommendedOption: z.string().trim().min(1).max(200),
		questions: z.array(ClarificationQuestion).min(1).max(4).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("updatePlan"),
		items: z.array(PlanItem).max(50),
		explanation: z.string().trim().max(2_000).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("proposePlan"),
		/** The whole plan. Left out when `edits` revise the plan already proposed. */
		plan: z.string().trim().min(1).max(64_000).optional(),
		/** Replacements applied in order to the plan already proposed, so a
		 * revision does not resend the whole plan. */
		edits: z
			.array(
				z.object({
					oldText: z.string().min(1).max(64_000),
					newText: z.string().max(64_000),
				}),
			)
			.min(1)
			.max(30)
			.optional(),
		orchestration: OrchestrationOffer.optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("proposeCloudTask"),
		objective: z.string().trim().min(1).max(20_000),
		spendBudgetUsd: z.number().positive().max(10_000).optional(),
		modelId: z.string().trim().min(1).max(200).optional(),
		/** The folder of the repository this task is for, when it is not the
		 * chat's own. A cloud task covers one repository. */
		repository: z.string().trim().min(1).max(2_000).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("proposeScheduledTask"),
		name: z.string().trim().min(1).max(120),
		/** What the new chat is started with each time it runs. */
		prompt: z.string().trim().min(1).max(100_000),
		/** The schedule, as the Scheduled tab's form sends it (checked again by
		 * parseSchedule when the person presses Create). */
		schedule: z.record(z.string(), z.unknown()),
		place: z.enum(["computer", "cloud"]).optional(),
		permissions: z.enum(["read-only", "trusted"]).optional(),
		modelId: z.string().trim().min(1).max(200).optional(),
		/** The rest of the Scheduled tab's form (see ScheduledTaskOptions). */
		...ScheduledTaskOptions.shape,
	}),
	z.object({
		id: z.string(),
		tool: z.literal("manageScheduledTask"),
		action: ScheduledManageAction,
		/** The task's id or its name, as scheduled_tasks lists them. */
		task: z.string().trim().min(1).max(200),
		/** update: the fields to change; the rest stay as they are. */
		name: z.string().trim().min(1).max(120).optional(),
		prompt: z.string().trim().min(1).max(100_000).optional(),
		schedule: z.record(z.string(), z.unknown()).optional(),
		place: z.enum(["computer", "cloud"]).optional(),
		permissions: z.enum(["read-only", "trusted"]).optional(),
		modelId: z.string().trim().min(1).max(200).optional(),
		/** The rest of the Scheduled tab's form (see ScheduledTaskOptions). */
		...ScheduledTaskOptions.shape,
	}),
	z.object({
		id: z.string(),
		tool: z.literal("readCloudTaskLog"),
		/** One of this chat's cloud tasks. Left out: list them. */
		task: z.string().trim().min(1).max(200).optional(),
		/** Search the log; returns matching lines. */
		query: z.string().trim().min(1).max(200).optional(),
		/** Newest text first when reading (the default); false reads from the start. */
		tail: z.boolean().default(true),
		/** Continue from this chunk number (the `next` a previous read gave). */
		after: z.number().int().nonnegative().optional(),
		limit: z.number().int().positive().max(100).default(40),
		/** Which log: what the agent did and printed (the default), or what the
		 * pod itself wrote to its output, as `kubectl logs` shows. */
		stream: z.enum(["activity", "pod"]).default("activity"),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("appView"),
		/** `list` the app's views, `open` one from a fixed list, `read` its text. */
		action: z.enum(["list", "open", "read"]),
		/** Which view (a kind from `list`, or an id from `list`). */
		view: z.string().trim().min(1).max(100).optional(),
		/** For the Review panel: which tab. */
		tab: z.string().trim().min(1).max(40).optional(),
		/** Return only the lines of the view that contain this, with a little context. */
		query: z.string().trim().min(1).max(200).optional(),
		maxChars: z.number().int().positive().max(24_000).optional(),
		offset: z.number().int().nonnegative().optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("appData"),
		/** Which listing of what is true in the app (not what is displayed). */
		name: z.enum([
			"usage_summary",
			"app_status",
			"cloud_tasks",
			"app_library",
			"app_settings",
			"scheduled_tasks",
		]),
		/** usage_summary: how to group, and over what time. */
		groupBy: z.enum(["workspace", "model", "day", "chat", "none"]).optional(),
		range: z.enum(["today", "7d", "30d", "month", "all"]).optional(),
		/** Keep only rows or lines containing this. */
		query: z.string().trim().min(1).max(200).optional(),
		limit: z.number().int().positive().max(200).optional(),
		/** cloud_tasks: this chat's tasks, or the person's others (status only). */
		scope: z.enum(["chat", "mine"]).optional(),
		/** app_library: which kind of thing. */
		kind: z
			.enum(["skills", "plugins", "connectors", "agents", "all"])
			.optional() /** scheduled_tasks: one task (id or name) in full, with its recent runs. */,
		task: z.string().trim().min(1).max(200).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("appAction"),
		/** list: what the app can do (its own requests, as the page sends them);
		 * call: do one, as the person would from the window. */
		action: z.enum(["list", "call"]),
		/** call: the request's name, as list gives it (for example chat.rename). */
		request: z
			.string()
			.trim()
			.regex(/^[A-Za-z][\w.]{0,80}$/)
			.optional(),
		/** call: the request's fields. */
		args: z.record(z.string(), z.unknown()).optional(),
		/** list: keep only requests whose name or description contains this. */
		query: z.string().trim().min(1).max(200).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("mcpTool"),
		serverId: z.string().min(1),
		name: z.string().min(1),
		arguments: z.record(z.string(), z.unknown()).default({}),
		/** Return the tool's description and input schema instead of calling it. */
		describe: z.boolean().optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("semanticSearch"),
		query: z.string().min(1),
		limit: z.number().int().positive().max(50).default(10),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("listDir"),
		path: z.string().min(1).default("."),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("grepSearch"),
		pattern: z.string().min(1),
		path: z.string().optional(),
		caseSensitive: z.boolean().default(false),
		limit: z.number().int().positive().max(500).default(100),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("historySearch"),
		query: z.string().trim().min(2).max(200),
		limit: z.number().int().positive().max(20).default(8),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("chatHistory"),
		action: z.enum(["list", "search", "read"]),
		query: z.string().trim().min(2).max(200).optional(),
		sessionId: z.string().min(1).optional(),
		since: z.string().optional(),
		until: z.string().optional(),
		detail: z.enum(["summary", "transcript"]).default("summary"),
		limit: z.number().int().positive().max(50).default(20),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("glob"),
		pattern: z.string().min(1).max(300),
		path: z.string().min(1).default("."),
		limit: z.number().int().positive().max(500).default(200),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("fileOps"),
		action: z.enum(["move", "delete", "makeDir"]),
		path: z.string().min(1),
		/** For move: where it goes. */
		to: z.string().min(1).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("gitInfo"),
		action: z.enum(["status", "diff", "log", "branches", "show", "grep"]),
		/** The repository folder, when it is not the workspace. */
		cwd: z.string().min(1).optional(),
		ref: z.string().max(200).optional(),
		path: z.string().max(1000).optional(),
		staged: z.boolean().optional(),
		limit: z.number().int().positive().max(100).default(20),
		/** For grep: what to look for (a regular expression, or text with fixed). */
		pattern: z.string().min(1).max(300).optional(),
		fixed: z.boolean().optional(),
		ignoreCase: z.boolean().optional(),
		/** For grep: lines of context around each match. */
		context: z.number().int().min(0).max(10).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("gitRebasePush"),
		/** What to rebase onto; default: the remote's default branch. */
		onto: z.string().max(200).optional(),
		remote: z.string().max(200).optional(),
		/** The repository folder, when it is not the workspace. */
		cwd: z.string().min(1).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("mergeRequest"),
		/** summary (default), the review discussions, or the changed files. */
		action: z.enum(["summary", "discussions", "changes"]).default("summary"),
		url: z.string().max(2000).optional(),
		project: z.string().max(300).optional(),
		iid: z.number().int().positive().optional(),
		/** For discussions: only threads that are still open. */
		unresolvedOnly: z.boolean().optional(),
		/** For changes: show this file's diff instead of the file list. */
		path: z.string().max(1000).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("ci"),
		action: z.enum(["pipelines", "jobs", "log", "retry"]),
		/** A pipeline, job or merge request link, or give project and ref. */
		url: z.string().max(2000).optional(),
		project: z.string().max(300).optional(),
		/** The branch (default: the current one). */
		ref: z.string().max(200).optional(),
		/** The repository folder, when it is not the workspace. */
		cwd: z.string().min(1).optional(),
		pipelineId: z.number().int().positive().optional(),
		jobId: z.number().int().positive().optional(),
		/** For log and retry: the job by name, in the latest pipeline. */
		jobName: z.string().max(200).optional(),
		tailLines: z.number().int().positive().max(500).default(80),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("kubectl"),
		/** What follows `kubectl`: the subcommand and its arguments, one per item. */
		args: z.array(z.string().max(2000)).min(1).max(100),
		context: z.string().max(200).optional(),
		namespace: z.string().max(200).optional(),
		/** Folder to run in (for relative manifest paths). */
		cwd: z.string().min(1).optional(),
		timeoutMs: z.number().int().positive().max(600_000).optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("readDocument"),
		path: z.string().min(1),
		/** Spreadsheets: a sheet name or number (1 is the first). */
		sheet: z.string().max(200).optional(),
		/** Spreadsheets: an A1 range such as B2:F40. */
		range: z.string().max(50).optional(),
		/** PDFs and slide decks: pages, such as "1-3,7". */
		pages: z.string().max(100).optional(),
		maxChars: z.number().int().positive().max(200_000).default(40_000),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("readFolder"),
		path: z.string().min(1),
		recursive: z.boolean().optional(),
		/** "excerpt" reads the start of each document; "list" only names and sizes them. */
		detail: z.enum(["excerpt", "list"]).default("excerpt"),
		/** Total characters of text across every document. */
		maxChars: z.number().int().positive().max(120_000).default(30_000),
		maxFiles: z.number().int().positive().max(200).default(40),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("writeDocument"),
		/** Where to save it; the extension (.xlsx or .docx) says which kind. */
		path: z.string().min(1),
		/** .xlsx: one entry per sheet, rows of cells (text, number, true/false, {formula}, {date}). */
		sheets: z
			.array(
				z.object({
					name: z.string().min(1).max(31),
					rows: z
						.array(
							z
								.array(
									z.union([
										z.string(),
										z.number(),
										z.boolean(),
										z.null(),
										z.object({
											formula: z.string().max(8000),
											value: z
												.union([z.string(), z.number(), z.boolean()])
												.optional(),
										}),
										z.object({ date: z.string().max(40) }),
									]),
								)
								.max(16_384),
						)
						.max(100_000),
					header: z.boolean().optional(),
				}),
			)
			.max(50)
			.optional(),
		/** .docx: the document's blocks, in order. */
		blocks: z
			.array(
				z.discriminatedUnion("type", [
					z.object({ type: z.literal("title"), text: z.string().max(2000) }),
					z.object({
						type: z.literal("heading"),
						text: z.string().max(2000),
						level: z.number().int().min(1).max(6).optional(),
					}),
					z.object({
						type: z.literal("paragraph"),
						text: z.string().max(50_000),
					}),
					z.object({
						type: z.literal("bullets"),
						items: z.array(z.string().max(5000)).max(500),
					}),
					z.object({
						type: z.literal("numbered"),
						items: z.array(z.string().max(5000)).max(500),
					}),
					z.object({
						type: z.literal("table"),
						rows: z.array(z.array(z.string().max(5000)).max(50)).max(1000),
						header: z.boolean().optional(),
					}),
					z.object({ type: z.literal("pageBreak") }),
				]),
			)
			.max(2000)
			.optional(),
		/** Replace a file that is already there (otherwise that is an error). */
		overwrite: z.boolean().optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("dataQuery"),
		path: z.string().min(1),
		/** A path into the data: a.b[0].c, a[*].name, a[?status=failed].id. */
		query: z.string().max(500).optional(),
		/** For a list of records: keep only these fields. */
		fields: z.array(z.string().max(100)).max(30).optional(),
		format: z.enum(["auto", "json", "yaml", "csv"]).default("auto"),
		limit: z.number().int().positive().max(500).default(50),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("webSearch"),
		query: z.string().trim().min(1).max(400),
		limit: z.number().int().positive().max(20).default(8),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("browser"),
		action: z.enum([
			"tabs",
			"select",
			"open",
			"navigate",
			"screenshot",
			"read",
			"click",
			"type",
			"key",
			"scroll",
			"record_start",
			"record_stop",
			"close",
		]),
		url: z.string().max(2000).optional(),
		/** Existing signed-in tabs on macOS; omit for the separate browser. */
		browser: z.enum(["chrome", "edge", "brave", "chromium"]).optional(),
		tabId: z.string().max(100).optional(),
		/** For open: a page file in the workspace, instead of a web address. */
		path: z.string().max(2000).optional(),
		x: z.number().optional(),
		y: z.number().optional(),
		text: z.string().max(2000).optional(),
		key: z.string().max(40).optional(),
		deltaX: z.number().optional(),
		deltaY: z.number().optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("screen"),
		action: z.enum(["windows", "capture", "record_start", "record_stop"]),
		/** For capture and record_start: an id from the windows list. */
		windowId: z.number().int().optional(),
		/** For capture: the whole main display instead of one window. */
		display: z.boolean().optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("appInput"),
		action: z.enum([
			"focus",
			"read",
			"click",
			"type",
			"key",
			"scroll",
			"release",
		]),
		/** The window to act in, from the screen tool's windows list. */
		windowId: z.number().int().optional(),
		x: z.number().optional(),
		y: z.number().optional(),
		text: z.string().max(1000).optional(),
		key: z.string().max(40).optional(),
		deltaY: z.number().optional(),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("webFetch"),
		url: z.string().min(1).max(2000),
		maxChars: z.number().int().positive().max(100_000).default(20_000),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("useSkill"),
		/** A skill id from the available-skills list. */
		skill: z.string().trim().min(1).max(200),
		/** Who loaded it: the agent calling the tool, or you attaching it in
		 * the composer (recorded so the transcript can say which). */
		source: z.enum(["agent", "user"]).default("agent"),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("createCanvas"),
		path: z.string().min(1).max(1_024),
		source: z.string().min(1).max(256_000),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("updateCanvas"),
		path: z.string().min(1).max(1_024),
		source: z.string().min(1).max(256_000),
		expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("showMockup"),
		/** A short name shown above the preview. */
		title: z.string().trim().max(200).optional(),
		/** An HTML fragment or document, or an SVG, drawn in a sandboxed frame
		 * inside the chat. It cannot reach the network or the app. */
		html: z.string().min(1).max(MOCKUP_MAX_CHARS),
	}),
	z.object({
		id: z.string(),
		tool: z.literal("publishArtifact"),
		path: z.string().min(1).max(1_024),
		title: z.string().trim().min(1).max(200).optional(),
		description: z.string().trim().max(1_000).optional(),
		visibility: z.enum(["private", "org"]).optional(),
		artifactId: ArtifactId.optional(),
	}),
]);
export type ToolRequest = z.infer<typeof ToolRequest>;

export const ApprovalDecision = z.object({
	sessionId: z.string().min(1),
	runId: z.string().min(1),
	requestId: z.string().min(1),
	decision: z.enum(["approve", "deny"]),
	reason: z.string().optional(),
	choice: z.enum(["this-time", "always", "sandbox", "deny"]).optional(),
	/** For an approval that carries a `post`: the message as the person left
	 * it. Sent only when they changed it; the daemon posts this text. */
	editedMessage: z.string().max(40_000).optional(),
	/** For an app or tab approval: how long this chat keeps it allowed after its
	 * last use. Remembered for this chat only; sent with an approval. */
	grantMinutes: z.number().int().min(5).max(480).optional(),
	editSelection: z
		.object({
			acceptedHunks: z
				.array(
					z.object({
						path: z.string().min(1),
						hunkIndexes: z.array(z.number().int().nonnegative()),
					}),
				)
				.default([]),
		})
		.optional(),
	grant: z
		.object({
			// Usually one of the approval_request's grantOptions.
			commandPattern: z.string().min(1),
			// Inferred from the command when omitted.
			effects: z
				.array(z.enum(["execute", "write", "network", "git", "secret"]))
				.optional(),
			expiresAt: z.string().datetime().optional(),
		})
		.optional(),
});
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

/** A scoped "Always allow" choice the daemon offers for a command approval. */
export const CommandGrantOption = z.object({
	label: z.string(),
	commandPattern: z.string().min(1),
});
export type CommandGrantOption = z.infer<typeof CommandGrantOption>;

export const ClarificationAnswer = z
	.object({
		sessionId: z.string().min(1),
		runId: z.string().min(1),
		requestId: z.string().min(1),
		answer: z.string().trim().min(1).max(4_000).optional(),
		/** Per-question answers keyed by ClarificationQuestion.id. */
		answers: z
			.record(
				z.string(),
				z.union([
					z.string().trim().max(4_000),
					z.array(z.string().trim().max(4_000)).max(10),
				]),
			)
			.optional(),
	})
	.refine(
		(value) =>
			value.answer !== undefined ||
			(value.answers !== undefined && Object.keys(value.answers).length > 0),
		{ message: "An answer is required.", path: ["answer"] },
	);
export type ClarificationAnswer = z.infer<typeof ClarificationAnswer>;

/** The app's answer to a `cloud_log_request`: text for the model (a log, a list
 * of tasks, or why it cannot be read). */
export const CloudLogAnswer = z.object({
	sessionId: z.string().min(1),
	runId: z.string().min(1),
	requestId: z.string().min(1),
	text: z.string().max(60_000),
});
export type CloudLogAnswer = z.infer<typeof CloudLogAnswer>;

/** The app's answer to an `app_view_request`: text for the model (the list of
 * views, what a view shows, or why it cannot be shown). */
export const AppViewAnswer = z.object({
	sessionId: z.string().min(1),
	runId: z.string().min(1),
	requestId: z.string().min(1),
	text: z.string().max(60_000),
});
export type AppViewAnswer = z.infer<typeof AppViewAnswer>;

export const ApprovalEffect = z.enum([
	"write",
	"execute",
	"network",
	"git",
	"secret",
	"mcp",
	"browser",
	"integration",
	/** The chat reached its spend limit and asks whether to go on. */
	"budget",
]);
export type ApprovalEffect = z.infer<typeof ApprovalEffect>;
/**
 * What an approval is about, when its effect alone would mislead. Looking at
 * or controlling another app on the person's computer is approved under the
 * "browser" effect (it is the same permission gate), but is not the browser,
 * so the chat titles it from this instead. Older windows ignore it.
 */
export const ApprovalSubject = z.enum([
	"app-view",
	"app-control",
	"browser-tabs",
]);
export type ApprovalSubject = z.infer<typeof ApprovalSubject>;
export const PendingApprovalInfo = z.object({
	requestId: z.string().min(1),
	sessionId: z.string().min(1),
	runId: z.string().min(1),
	parentRunId: z.string().min(1).optional(),
	effect: ApprovalEffect,
	subject: ApprovalSubject.optional(),
	reason: z.string().min(1),
	command: z.string().optional(),
	args: z.array(z.string()).optional(),
	permissionMode: CompatiblePermissionMode,
	permissionSource: z.enum(["inherited", "override"]),
	createdAt: z.string().datetime(),
	grantOptions: z.array(CommandGrantOption).optional(),
});
export type PendingApprovalInfo = z.infer<typeof PendingApprovalInfo>;
export const ApprovalListParams = z.object({});
/** The questions and plan proposals a chat is waiting on the person for, so a
 * page that opens after they were asked can show them. */
export const PendingInputsParams = z.object({ sessionId: z.string().min(1) });
export const PendingInputsResult = z.object({
	items: z.array(
		z.object({
			runId: z.string(),
			/** The event as it was emitted: a clarification_request or a plan_proposal. */
			event: z.record(z.string(), z.unknown()),
		}),
	),
});
export type PendingInputsResult = z.infer<typeof PendingInputsResult>;
export const ApprovalListResult = z.object({
	items: z.array(PendingApprovalInfo),
});
export type ApprovalListResult = z.infer<typeof ApprovalListResult>;

export const CommandExecutionPolicy = z.enum([
	"always-ask",
	"sandbox",
	"always-run",
]);
export type CommandExecutionPolicy = z.infer<typeof CommandExecutionPolicy>;
export const CommandSource = z.enum([
	"agent",
	"steering",
	"mcp",
	"subagent",
	"hook",
	"automation",
	"process",
	"test",
]);
export const CommandGrant = z.object({
	id: z.string().min(1),
	workspaceRoot: z.string().min(1),
	commandPattern: z.string().min(1),
	effects: z.array(z.enum(["execute", "write", "network", "git", "secret"])),
	createdAt: z.string().datetime(),
	expiresAt: z.string().datetime().optional(),
	source: CommandSource.optional(),
});
export type CommandGrant = z.infer<typeof CommandGrant>;
export const CommandPolicyGetParams = z.object({});
export const CommandPolicySetParams = z.object({
	mode: CommandExecutionPolicy,
});
export const CommandGrantRevokeParams = z.object({
	grantId: z.string().min(1),
});

export const UnattendedPowerSettings = z.object({
	enabled: z.boolean().default(false),
	acPowerOnly: z.boolean().default(true),
	maxDurationMs: z
		.number()
		.int()
		.positive()
		.max(24 * 60 * 60_000),
});
export type UnattendedPowerSettings = z.infer<typeof UnattendedPowerSettings>;
export const UnattendedPowerConfigureParams = UnattendedPowerSettings.partial();
export const UnattendedPowerStatusParams = z.object({});
export const UnattendedPowerStopParams = z.object({
	runId: z.string().min(1).optional(),
});
export const UnattendedPowerTelemetryParams = z.object({
	onAcPower: z.boolean().optional(),
	batteryPercent: z.number().min(0).max(100).optional(),
	thermalState: z.enum(["normal", "warm", "hot", "critical"]).optional(),
	networkAvailable: z.boolean().optional(),
	vpnConnected: z.boolean().optional(),
	screenLocked: z.boolean().optional(),
});

export const EditPreview = z.object({
	requestId: z.string(),
	path: z.string(),
	diff: z.string(),
	checkpointId: z.string().optional(),
	files: z
		.array(
			z.object({
				path: z.string(),
				beforeHash: z.string(),
				afterHash: z.string(),
				before: z.string(),
				after: z.string(),
				unified: z.string(),
			}),
		)
		.optional(),
});
export type EditPreview = z.infer<typeof EditPreview>;

export const CheckpointInfo = z.object({
	id: z.string(),
	createdAt: z.string(),
	paths: z.array(z.string()),
});
export type CheckpointInfo = z.infer<typeof CheckpointInfo>;

export const TaskEvent = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("started"),
		taskId: z.string(),
		title: z.string(),
		model: z.string().optional(),
	}),
	z.object({
		type: z.literal("progress"),
		taskId: z.string(),
		// Every event carries the task's title, not just "started": a chat that
		// reconnects mid-run never saw "started" and would otherwise name the
		// card after its id.
		title: z.string().optional(),
		message: z.string(),
		// "thinking" marks the sub-agent's own reasoning, shown in its card but
		// never used as the card's status line.
		kind: z.enum(["progress", "thinking"]).optional(),
	}),
	z.object({
		type: z.literal("completed"),
		taskId: z.string(),
		title: z.string().optional(),
		result: z.string().optional(),
	}),
	z.object({
		type: z.literal("failed"),
		taskId: z.string(),
		title: z.string().optional(),
		error: z.string(),
	}),
]);
export type TaskEvent = z.infer<typeof TaskEvent>;

export const AgentEvent = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("work_location_changed"),
		sessionId: z.string().min(1),
		workLocation: WorkLocation.nullable(),
	}),
	z.object({
		type: z.literal("run_started"),
		messageId: z.string(),
		queued: z.boolean(),
	}),
	z.object({
		type: z.literal("message_queued"),
		messageId: z.string(),
		position: z.number().int().positive(),
		prompt: z.string(),
	}),
	z.object({
		type: z.literal("message_started"),
		messageId: z.string(),
	}),
	z.object({
		type: z.literal("message_removed"),
		messageId: z.string(),
	}),
	z.object({
		type: z.literal("queue_reordered"),
		messageIds: z.array(z.string()),
	}),
	z.object({ type: z.literal("text"), text: z.string() }),
	// A show_mockup call's html as the model writes it: only the new characters
	// (so the run log holds the design once), keyed by the call's id. The chat
	// draws a live preview from these; the tool_request that follows carries the
	// whole design and replaces it.
	z.object({
		type: z.literal("mockup_draft"),
		id: z.string(),
		title: z.string().optional(),
		append: z.string(),
	}),
	// A streamed reasoning/thinking delta — only sent by providers whose API
	// actually exposes one (e.g. an OpenAI-compatible endpoint emitting
	// `delta.reasoning_content`). Most providers never send this event.
	z.object({ type: z.literal("reasoning"), text: z.string() }),
	z.object({
		type: z.literal("tool_request"),
		request: ToolRequest,
		reason: z.string(),
	}),
	z.object({
		type: z.literal("tool_result"),
		requestId: z.string(),
		result: z.string(),
		/** How long the call took, from its request to its result. */
		durationMs: z.number().int().nonnegative().optional(),
	}),
	z.object({
		type: z.literal("tool_process"),
		requestId: z.string(),
		processId: z.string(),
		/** Started with runInBackground: it outlives its step. */
		background: z.boolean().optional(),
	}),
	z.object({
		/** A command started in the background finished. */
		type: z.literal("tool_process_exit"),
		requestId: z.string(),
		processId: z.string(),
		exitCode: z.number().nullable(),
		timedOut: z.boolean().optional(),
		cancelled: z.boolean().optional(),
	}),
	z.object({
		type: z.literal("tool_output"),
		requestId: z.string(),
		sequence: z.number().int().nonnegative(),
		stream: z.enum(["stdout", "stderr"]),
		data: z.string(),
	}),
	z.object({
		type: z.literal("approval_request"),
		requestId: z.string(),
		reason: z.string(),
		effect: ApprovalEffect,
		subject: ApprovalSubject.optional(),
		permissionMode: CompatiblePermissionMode.default("review"),
		permissionSource: z.enum(["inherited", "override"]).default("override"),
		parentRunId: z.string().optional(),
		createdAt: z.string().datetime().optional(),
		command: z.string().optional(),
		args: z.array(z.string()).optional(),
		choices: z
			.array(z.enum(["this-time", "always", "sandbox", "deny"]))
			.optional(),
		/** Scoped "Always allow" patterns, narrowest first. */
		grantOptions: z.array(CommandGrantOption).optional(),
		/** For an app or tab approval: how long this chat keeps it allowed now. */
		grantMinutes: z.number().int().optional(),
		/** A message about to be posted as the person: shown in a box they can
		 * edit before approving. */
		post: z
			.object({ message: z.string(), where: z.string().optional() })
			.optional(),
	}),
	z.object({
		type: z.literal("approval"),
		requestId: z.string(),
		decision: z.enum(["approved", "denied"]),
		reason: z.string().optional(),
	}),
	z.object({
		type: z.literal("clarification_request"),
		requestId: z.string(),
		// First question (legacy single-question shape).
		question: z.string(),
		options: z.array(z.string()),
		recommendedOption: z.string(),
		questions: z.array(ClarificationQuestion).optional(),
	}),
	z.object({
		type: z.literal("clarification_answer"),
		requestId: z.string(),
		answer: z.string(),
		answers: z
			.record(z.string(), z.union([z.string(), z.array(z.string())]))
			.optional(),
	}),
	z.object({
		type: z.literal("plan"),
		sessionId: z.string(),
		runId: z.string().optional(),
		items: z.array(PlanItem),
		explanation: z.string().optional(),
		updatedAt: z.string(),
	}),
	z.object({
		// The model suggests running a task in the cloud. Nothing starts until
		// the person presses Start on the card the chat shows for this.
		type: z.literal("cloud_task_proposal"),
		sessionId: z.string(),
		runId: z.string(),
		requestId: z.string(),
		objective: z.string(),
		spendBudgetUsd: z.number().optional(),
		modelId: z.string().optional(),
		/** The repository folder, when it is not the chat's own. */
		repository: z.string().optional(),
		/** Set when a cloud task cannot target that repository: the card says
		 * why and offers running it locally instead of Start. */
		unreachable: z.string().optional(),
	}),
	z.object({
		// The model suggests a scheduled task. Nothing is saved until the person
		// presses Create on the card the chat shows for this.
		type: z.literal("scheduled_task_proposal"),
		sessionId: z.string(),
		runId: z.string(),
		requestId: z.string(),
		name: z.string(),
		prompt: z.string(),
		schedule: z.record(z.string(), z.unknown()),
		/** The schedule in words ("Every weekday at 9:00 AM"), time zone apart. */
		when: z.string().optional(),
		place: z.enum(["computer", "cloud"]).optional(),
		permissions: z.enum(["read-only", "trusted"]).optional(),
		modelId: z.string().optional(),
		/** The rest of the Scheduled tab's form (see ScheduledTaskOptions). */
		...ScheduledTaskOptions.shape,
	}),
	z.object({
		// The agent changes or runs a scheduled task the person already has. The
		// daemon asked them first; the app does it (the tasks live there) and
		// answers through app-view/answer.
		// "app_scheduled_describe": the same request, asked before the person
		// is: the app only says what it would do, in words, for the approval
		// (the task by name, each setting from and to), and changes nothing. Its
		// own type, so an app that does not know it ignores it.
		type: z.enum(["app_scheduled_request", "app_scheduled_describe"]),
		requestId: z.string(),
		action: ScheduledManageAction,
		task: z.string(),
		name: z.string().optional(),
		prompt: z.string().optional(),
		schedule: z.record(z.string(), z.unknown()).optional(),
		place: z.enum(["computer", "cloud"]).optional(),
		permissions: z.enum(["read-only", "trusted"]).optional(),
		modelId: z.string().optional(),
		/** The rest of the Scheduled tab's form (see ScheduledTaskOptions). */
		...ScheduledTaskOptions.shape,
	}),
	z.object({
		// The agent asks to read the log of one of this chat's cloud tasks. The
		// app answers (cloud-log/answer): it holds the sign-in, and decides which
		// tasks belong to this chat. Nothing here carries a chat id from the model.
		type: z.literal("cloud_log_request"),
		requestId: z.string(),
		task: z.string().optional(),
		query: z.string().optional(),
		tail: z.boolean(),
		after: z.number().int().nonnegative().optional(),
		limit: z.number().int().positive(),
		stream: z.enum(["activity", "pod"]).default("activity"),
	}),
	z.object({
		// The agent asks to look at the app's own interface (a list of its views,
		// opening one, or what one shows). The app answers (app-view/answer): it
		// owns the windows. Read only, except opening a view from a fixed list.
		type: z.literal("app_view_request"),
		requestId: z.string(),
		action: z.enum(["list", "open", "read"]),
		view: z.string().optional(),
		tab: z.string().optional(),
		query: z.string().optional(),
		maxChars: z.number().int().positive().optional(),
		offset: z.number().int().nonnegative().optional(),
	}),
	z.object({
		// The agent changes how the chat list shows a chat (archive, pin, read
		// state, folder). The sidebar keeps that state, so the app does it and
		// answers through app-view/answer.
		type: z.literal("app_chat_request"),
		requestId: z.string(),
		op: z.enum([
			"archive",
			"unarchive",
			"pin",
			"unpin",
			"mark_read",
			"mark_unread",
			"move_to_folder",
			"remove_from_folder",
		]),
		chatId: z.string(),
		folder: z.string().optional(),
	}),
	z.object({
		// The agent asks for a fact about the app (usage, status, cloud tasks, the
		// Library, settings). The app answers through the same app-view/answer as
		// app_view: it owns the data. Read only. Nothing here names a chat: the
		// app takes it from the session.
		type: z.literal("app_data_request"),
		requestId: z.string(),
		name: z.enum([
			"usage_summary",
			"app_status",
			"cloud_tasks",
			"app_library",
			"app_settings",
			"scheduled_tasks",
		]),
		groupBy: z.enum(["workspace", "model", "day", "chat", "none"]).optional(),
		range: z.enum(["today", "7d", "30d", "month", "all"]).optional(),
		query: z.string().optional(),
		limit: z.number().int().positive().optional(),
		scope: z.enum(["chat", "mine"]).optional(),
		kind: z
			.enum(["skills", "plugins", "connectors", "agents", "all"])
			.optional(),
		task: z.string().optional(),
	}),
	z.object({
		// The agent uses the app as the person does (hitchquill_app): lists what
		// it can do, checks one request (whether it only reads, changes
		// something, or is the person's own to do) and runs it. The app answers
		// through app-view/answer. The chat is the session the event came from.
		type: z.literal("app_action_request"),
		requestId: z.string(),
		phase: z.enum(["list", "check", "run"]),
		/** The app's request, as list names it. */
		name: z.string().optional(),
		args: z.record(z.string(), z.unknown()).optional(),
		query: z.string().optional(),
		/** check: the chat is in a read-only mode (ask, plan). */
		readOnly: z.boolean().optional(),
	}),
	z.object({
		type: z.literal("plan_proposal"),
		sessionId: z.string(),
		runId: z.string(),
		requestId: z.string(),
		plan: z.string(),
		orchestration: OrchestrationOffer.optional(),
		/** Other repositories the plan reaches into. A cloud task covers one, so
		 * the card offers one cloud task per repository instead. */
		splitInstruction: z.string().optional(),
		repositories: z
			.array(
				z.object({
					path: z.string(),
					name: z.string(),
					reachable: z.boolean(),
					reason: z.string().optional(),
				}),
			)
			.optional(),
	}),
	z.object({
		type: z.literal("plan_decision"),
		sessionId: z.string(),
		runId: z.string(),
		requestId: z.string(),
		decision: z.enum(["approve", "reject", "reply"]),
	}),
	z.object({
		type: z.literal("followup_routed"),
		sessionId: z.string(),
		runId: z.string(),
		messageId: z.string(),
		route: FollowUpRoute,
		reason: z.string(),
		subagentId: z.string().optional(),
		taskTitle: z.string().optional(),
		/** A steered message was also passed to these running sub-agents. */
		forwardedTo: z.array(z.string()).optional(),
		/** A steered message ended the wait the run was in, so it reads it now. */
		wokeWait: z.boolean().optional(),
		/** The message text, so a view that lost its pending copy (reloaded
		 * mid-run) can still show a sub-agent or side-question message. */
		prompt: z.string().optional(),
	}),
	z.object({
		/** A read-only side answer to a follow-up, attached to its message. */
		type: z.literal("side_answer"),
		sessionId: z.string(),
		runId: z.string(),
		messageId: z.string(),
		status: z.enum(["running", "done", "failed"]),
		text: z.string().optional(),
		error: z.string().optional(),
		/** The read-only helper answering it, so the chat can show its card. */
		subagentId: z.string().optional(),
	}),
	z.object({
		type: z.literal("steering_delivered"),
		sessionId: z.string(),
		runId: z.string(),
		steeringId: z.string(),
	}),
	z.object({
		type: z.literal("context_manifest"),
		provider: z.object({
			profileId: z.string().optional(),
			kind: z.string(),
			model: z.string(),
			destination: z.enum(["local", "external"]),
			disclosure: z.string(),
		}),
		items: z.array(
			z.object({
				id: z.string(),
				path: z.string(),
				reason: z.string(),
				source: z.string().optional(),
				freshness: z.string().optional(),
				contentHash: z.string().optional(),
				content: z.string(),
				estimatedTokens: z.number().int().nonnegative(),
				originalEstimatedTokens: z.number().int().nonnegative(),
				truncated: z.boolean(),
				redacted: z.boolean(),
			}),
		),
		omitted: z.array(
			z.object({
				id: z.string(),
				path: z.string(),
				reason: z.literal("context-budget"),
				originalEstimatedTokens: z.number().int().nonnegative(),
			}),
		),
		totalEstimatedTokens: z.number().int().nonnegative(),
		images: z.array(
			z.object({
				id: z.string(),
				name: z.string().optional(),
				mimeType: z.string(),
				sizeBytes: z.number().int().nonnegative(),
			}),
		),
	}),
	z.object({ type: z.literal("edit_preview"), preview: EditPreview }),
	z.object({
		type: z.literal("canvas"),
		action: z.enum(["created", "updated", "opened"]),
		path: z.string(),
		digest: z.string(),
	}),
	z.object({
		type: z.literal("artifact"),
		action: z.enum(["published", "updated"]),
		sessionId: z.string(),
		runId: z.string().optional(),
		path: z.string(),
		title: z.string(),
		url: z.string().url(),
		artifactId: z.string(),
		version: z.number().int().positive(),
		visibility: z.enum(["private", "org"]),
		publishedAt: z.string().datetime(),
	}),
	z.object({
		type: z.literal("image"),
		operation: z.enum(["generate", "edit"]),
		path: z.string(),
		metadataPath: z.string(),
		digest: z.string().regex(/^[a-f0-9]{64}$/),
		providerId: z.string(),
		privacyDisclosure: z.string(),
	}),
	z.object({ type: z.literal("checkpoint"), checkpoint: CheckpointInfo }),
	z.object({ type: z.literal("task"), event: TaskEvent }),
	z.object({
		type: z.literal("task_report"),
		messageId: z.string(),
		text: z.string(),
	}),
	z.object({
		type: z.literal("evidence"),
		criterion: z.string(),
		kind: z
			.enum(["test", "inspection", "diff", "log", "review"])
			.default("inspection"),
		artifact: z.string(),
		digest: z.string().optional(),
	}),
	z.object({
		type: z.literal("chat_cost"),
		cost: ChatCost,
	}),
	z.object({
		type: z.literal("context_usage"),
		usage: ContextUsage,
	}),
	z.object({
		type: z.literal("model_usage"),
		usage: z.object({
			inputTokens: z.number().int().nonnegative(),
			outputTokens: z.number().int().nonnegative(),
			cachedInputTokens: z.number().int().nonnegative().optional(),
			cacheWriteTokens: z.number().int().nonnegative().optional(),
			reasoningTokens: z.number().int().nonnegative().optional(),
			modelCalls: z.number().int().positive(),
			model: z.string(),
			calls: z.array(
				z.object({
					inputTokens: z.number().int().nonnegative(),
					outputTokens: z.number().int().nonnegative(),
					cachedInputTokens: z.number().int().nonnegative().optional(),
					cacheWriteTokens: z.number().int().nonnegative().optional(),
					reasoningTokens: z.number().int().nonnegative().optional(),
					model: z.string().optional(),
					serviceTier: z.string().optional(),
					callId: z.string().optional(),
					requestId: z.string().optional(),
					...CallEfficiencyFields,
				}),
			),
		}),
	}),
	z.object({
		type: z.literal("process_chunk"),
		processId: z.string(),
		stream: z.enum(["stdout", "stderr"]),
		data: z.string(),
		sequence: z.number().int().nonnegative(),
	}),
	z.object({
		type: z.literal("done"),
		usage: z
			.object({
				inputTokens: z.number(),
				outputTokens: z.number(),
				// Populated only when the provider's own response reports a
				// prompt-cache hit (e.g. OpenAI-compatible
				// `usage.prompt_tokens_details.cached_tokens`) -- optional and
				// additive so older clients that don't know about it just ignore
				// it. Lets us observe, from real traffic, whether prompt caching
				// is actually happening on a given serving endpoint instead of
				// guessing from the outside.
				cachedInputTokens: z.number().optional(),
				cacheWriteTokens: z.number().int().nonnegative().optional(),
				reasoningTokens: z.number().int().nonnegative().optional(),
				modelCalls: z.number().int().positive().optional(),
				model: z.string().optional(),
				calls: z
					.array(
						z.object({
							inputTokens: z.number().int().nonnegative(),
							outputTokens: z.number().int().nonnegative(),
							cachedInputTokens: z.number().int().nonnegative().optional(),
							cacheWriteTokens: z.number().int().nonnegative().optional(),
							reasoningTokens: z.number().int().nonnegative().optional(),
							serviceTier: z.string().optional(),
							callId: z.string().optional(),
							requestId: z.string().optional(),
							...CallEfficiencyFields,
						}),
					)
					.optional(),
			})
			.optional(),
	}),
	z.object({
		type: z.literal("error"),
		message: z.string(),
		cancelled: z.boolean().default(false),
		/** Why, when the app should treat it specially. `budget_exhausted`: the
		 * run stopped because the person reached their usage limit. */
		code: z.string().optional(),
	}),
	z.object({
		type: z.literal("notice"),
		message: z.string(),
		level: z.enum(["info", "warning"]).default("info"),
		/** Structured notices. Absent for plain informational text. */
		kind: z
			.enum([
				"compacted",
				"provider_retry",
				"provider_recovered",
				"run_budget",
				"chat_budget",
				"long_chat",
				"screen_recording",
				"app_control",
			])
			.optional(),
		sessionId: z.string().optional(),
		runId: z.string().optional(),
		// kind: "compacted"
		beforeTokens: z.number().int().nonnegative().optional(),
		afterTokens: z.number().int().nonnegative().optional(),
		// kind: "provider_retry"
		reason: z
			.enum(["rate_limited", "server_error", "network", "timeout"])
			.optional(),
		retryAfterMs: z.number().int().nonnegative().optional(),
		attempt: z.number().int().positive().optional(),
		maxAttempts: z.number().int().positive().optional(),
		status: z.number().int().optional(),
		// kind: "run_budget" (approximate, list-rate estimate)
		costUsd: z.number().nonnegative().optional(),
		budgetUsd: z.number().positive().optional(),
	}),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;

export const SessionUpdate = z.object({
	sessionId: z.string(),
	runId: z.string(),
	sequence: z.number().int().nonnegative(),
	event: AgentEvent,
});
export type SessionUpdate = z.infer<typeof SessionUpdate>;
export const SessionEventsParams = z.object({
	sessionId: z.string().min(1),
	runId: z.string().min(1),
	cursor: z.number().int().nonnegative().default(0),
	limit: z.number().int().positive().max(10_000).default(1_000),
});
export const SessionEventsResult = z.object({
	events: z.array(SessionUpdate),
	nextCursor: z.number().int().nonnegative(),
	complete: z.boolean(),
});

/** Canonical identity used by every projection of a unit of work. Legacy
 * session/task identifiers remain optional aliases rather than competing
 * primary keys. */
export const RunIdentity = z.object({
	projectId: z.string().min(1),
	threadId: z.string().min(1),
	runId: z.string().min(1),
	kind: z.enum(["primary", "child"]),
	parentRunId: z.string().min(1).optional(),
	taskId: z.string().min(1).optional(),
	legacySessionId: z.string().min(1).optional(),
});
export type RunIdentity = z.infer<typeof RunIdentity>;

export const RunLifecycleStatus = z.enum([
	"queued",
	"running",
	"waiting",
	"completed",
	"failed",
	"cancelled",
	"recovering",
]);
export type RunLifecycleStatus = z.infer<typeof RunLifecycleStatus>;

export const RunArtifact = z.object({
	id: z.string().min(1),
	kind: z.enum([
		"diff",
		"commit",
		"branch",
		"merge-request",
		"test",
		"log",
		"screenshot",
		"video",
		"canvas",
		"notebook",
		"report",
		"other",
	]),
	uri: z.string().min(1),
	/** Shareable https URL when the artifact was published off-machine. */
	url: z.string().url().optional(),
	label: z.string().optional(),
	digest: z.string().optional(),
	createdAt: z.string().datetime(),
	mediaType: z.string().optional(),
	sizeBytes: z.number().int().nonnegative().optional(),
	retention: z
		.object({
			expiresAt: z.string().datetime().optional(),
			policy: z.enum(["run", "workspace", "pinned"]),
			share: z.enum(["private", "workspace", "link"]),
		})
		.optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
});
export type RunArtifact = z.infer<typeof RunArtifact>;

export const RunLifecycleEventKind = z.enum([
	"run.queued",
	"run.started",
	"run.waiting",
	"run.completed",
	"run.failed",
	"run.cancelled",
	"run.recovering",
	"run.output",
	"run.child-linked",
	"run.artifact-attached",
]);
export type RunLifecycleEventKind = z.infer<typeof RunLifecycleEventKind>;

export const RunLifecycleEvent = z.object({
	schemaVersion: z.literal(1),
	id: z.string().min(1),
	sequence: z.number().int().positive(),
	commandId: z.string().min(1),
	kind: RunLifecycleEventKind,
	identity: RunIdentity,
	recordedAt: z.string().datetime(),
	payload: z.object({
		status: RunLifecycleStatus.optional(),
		error: z.string().optional(),
		reason: z.string().optional(),
		childRunId: z.string().min(1).optional(),
		artifact: RunArtifact.optional(),
		agentEvent: AgentEvent.optional(),
	}),
	previousHash: z.string().min(1),
	hash: z.string().min(1),
});
export type RunLifecycleEvent = z.infer<typeof RunLifecycleEvent>;

export const RunProjection = z.object({
	identity: RunIdentity,
	status: RunLifecycleStatus,
	cursor: z.number().int().nonnegative(),
	lastEventHash: z.string().min(1),
	createdAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
	completedAt: z.string().datetime().optional(),
	error: z.string().optional(),
	recoveryReason: z.string().optional(),
	artifacts: z.array(RunArtifact),
	childRunIds: z.array(z.string()),
	outputEventCount: z.number().int().nonnegative(),
});
export type RunProjection = z.infer<typeof RunProjection>;
export const RunGetResult = RunProjection.nullable();

export const RunGetParams = z.object({ runId: z.string().min(1) });
export const RunListParams = z.object({
	projectId: z.string().min(1).optional(),
	threadId: z.string().min(1).optional(),
	parentRunId: z.string().min(1).optional(),
	status: RunLifecycleStatus.optional(),
	limit: z.number().int().positive().max(1_000).default(100),
	offset: z.number().int().nonnegative().default(0),
});
export const RunEventsParams = z.object({
	runId: z.string().min(1),
	cursor: z.number().int().nonnegative().default(0),
	limit: z.number().int().positive().max(10_000).default(1_000),
});
export const RunEventsResult = z.object({
	events: z.array(RunLifecycleEvent),
	cursor: z.number().int().nonnegative(),
	nextCursor: z.number().int().nonnegative(),
	hasMore: z.boolean(),
	gap: z
		.object({ expected: z.number().int(), actual: z.number().int() })
		.nullable(),
});

export const JsonRpcRequest = z.object({
	jsonrpc: z.literal("2.0"),
	id: JsonRpcId,
	method: z.string(),
	params: z.unknown().optional(),
});

export const JsonRpcNotification = z.object({
	jsonrpc: z.literal("2.0"),
	method: z.string(),
	params: z.unknown().optional(),
});

export const JsonRpcSuccess = z.object({
	jsonrpc: z.literal("2.0"),
	id: JsonRpcId,
	result: z.unknown(),
});
export const JsonRpcError = z.object({
	jsonrpc: z.literal("2.0"),
	id: JsonRpcId.nullable(),
	error: z.object({
		code: z.number().int(),
		message: z.string(),
		data: z.unknown().optional(),
	}),
});
export const JsonRpcMessage = z.union([
	JsonRpcRequest,
	JsonRpcNotification,
	JsonRpcSuccess,
	JsonRpcError,
]);

export type InitializeParams = z.infer<typeof InitializeParams>;
export type PromptParams = z.infer<typeof PromptParams>;
export type CancelParams = z.infer<typeof CancelParams>;

export const ContextRange = z.object({
	startLine: z.number().int().positive(),
	startColumn: z.number().int().nonnegative().default(0),
	endLine: z.number().int().positive(),
	endColumn: z.number().int().nonnegative().default(0),
});
export type ContextRange = z.infer<typeof ContextRange>;

export const ContextKind = z.enum([
	"file",
	"folder",
	"symbol",
	"selection",
	"terminal",
	"diagnostic",
	"codebase",
	"recent-edit",
	"git-state",
	"chat",
	"instruction",
	"skill",
]);
export type ContextKind = z.infer<typeof ContextKind>;

export const ContextProvenance = z.object({
	path: z.string(),
	range: ContextRange.optional(),
	source: z.string().min(1),
	reason: z.string().min(1),
	freshness: z.string(),
	contentHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ContextProvenance = z.infer<typeof ContextProvenance>;

export const ContextAttachment = z.object({
	id: z.string().min(1),
	kind: ContextKind,
	label: z.string().min(1),
	content: z.string(),
	provenance: ContextProvenance,
	sensitivity: z.enum(["normal", "sensitive", "secret"]),
	estimatedTokens: z.number().int().nonnegative(),
	score: z.number().finite().default(0),
	truncated: z.boolean().default(false),
	originalEstimatedTokens: z.number().int().nonnegative().optional(),
	metadata: z.record(z.string(), z.unknown()).default({}),
});
export type ContextAttachment = z.infer<typeof ContextAttachment>;

export const ClientDiagnostic = z.object({
	path: z.string(),
	message: z.string(),
	severity: z.enum(["error", "warning", "information", "hint"]),
	range: ContextRange.optional(),
	updatedAt: z.string().optional(),
});
export type ClientDiagnostic = z.infer<typeof ClientDiagnostic>;

export const ClientRecentEdit = z.object({
	path: z.string(),
	content: z.string().optional(),
	range: ContextRange.optional(),
	editedAt: z.string(),
});
export type ClientRecentEdit = z.infer<typeof ClientRecentEdit>;

export const ContextSearchParams = z.object({
	query: z.string().trim().min(1),
	limit: z.number().int().positive().max(200).default(20),
	exclusions: z.array(z.string()).default([]),
	includeGitState: z.boolean().default(false),
	diagnostics: z.array(ClientDiagnostic).default([]),
	recentEdits: z.array(ClientRecentEdit).default([]),
});
export type ContextSearchParams = z.infer<typeof ContextSearchParams>;

export const ContextResolveParams = ContextSearchParams.extend({
	ids: z.array(z.string()).default([]),
	tokenBudget: z.number().int().positive().default(16_000),
	perItemTokenBudget: z.number().int().positive().default(4_000),
});
export type ContextResolveParams = z.infer<typeof ContextResolveParams>;

export const ContextResult = z.object({
	items: z.array(ContextAttachment),
	omitted: z.array(
		z.object({
			id: z.string(),
			reason: z.enum([
				"global-budget",
				"per-item-budget",
				"duplicate",
				"unsafe",
			]),
			estimatedTokens: z.number().int().nonnegative(),
		}),
	),
	estimatedTokens: z.number().int().nonnegative(),
	tokenBudget: z.number().int().positive().optional(),
});
export type ContextResult = z.infer<typeof ContextResult>;

export type ContextManifestItem = {
	path: string;
	reason: string;
	freshness: string;
	sensitivity: "normal" | "sensitive";
	estimatedTokens: number;
};

export type DelegationContract = {
	id: string;
	objective: string;
	dependsOn: string[];
	tools: string[];
	model?: string;
	budgetTokens: number;
	acceptance: string[];
};

export type McpServerRegistration = {
	id: string;
	transport:
		| { type: "stdio"; command: string; args: string[]; cwd?: string }
		| { type: "sse"; url: string }
		| { type: "streamable-http"; url: string };
	allowedTools: string[];
	allowedCapabilities?: Array<
		"tools" | "prompts" | "resources" | "roots" | "apps"
	>;
	environmentKeys: string[];
	team?: {
		name: string;
		version?: string;
		distributionUrl?: string;
		signature?: string;
	};
};

export const FileHash = z.string().regex(/^[a-f0-9]{64}$/);
export const FileEdit = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("writeFile"),
		path: z.string().min(1),
		content: z.string(),
		expectedHash: FileHash.optional(),
	}),
	z.object({
		kind: z.literal("applyPatch"),
		path: z.string().min(1),
		patch: z.string().min(1),
		expectedHash: FileHash.optional(),
	}),
	z.object({
		kind: z.literal("searchReplace"),
		path: z.string().min(1),
		search: z.string().min(1),
		replace: z.string(),
		replaceAll: z.boolean().default(false),
		expectedHash: FileHash.optional(),
	}),
]);
export type FileEdit = z.infer<typeof FileEdit>;
export const EditBatchParams = z.object({
	id: z.string().optional(),
	edits: z.array(FileEdit).min(1),
});
export const EditBatchDecisionParams = z.object({
	batchId: z.string().min(1),
	decision: z.enum(["accept", "reject"]),
});
export const CheckpointListParams = z.object({});
export const CheckpointRestoreParams = z.object({
	checkpointId: z.string().min(1),
	/** Restore only these checkpointed files (default: all of them). */
	paths: z.array(z.string().min(1)).min(1).optional(),
});

export const ProcessStartParams = z.object({
	command: z.string().min(1),
	args: z.array(z.string()).default([]),
	cwd: z.string().optional(),
	env: z.record(z.string(), z.string()).optional(),
	timeoutMs: z.number().int().positive().optional(),
	outputCapBytes: z.number().int().positive().optional(),
});
export const ProcessCancelParams = z.object({ processId: z.string().min(1) });
export const ProcessInputParams = z.object({
	sessionId: z.string().min(1),
	processId: z.string().min(1),
	data: z.string().min(1).max(16_384),
});
export const ProcessChatListParams = z.object({ sessionId: z.string().min(1) });
export const TerminalOwner = z.enum(["user", "agent"]);
export const TerminalStatus = z.enum([
	"starting",
	"running",
	"exited",
	"cancelled",
	"failed",
]);
export const TerminalCreateParams = ProcessStartParams.extend({
	title: z.string().trim().min(1).max(200).optional(),
	owner: TerminalOwner.default("agent"),
	columns: z.number().int().positive().max(1_000).default(80),
	rows: z.number().int().positive().max(1_000).default(24),
	reuseKey: z.string().trim().min(1).max(200).optional(),
	runId: z.string().min(1).optional(),
});
export const TerminalIdParams = z.object({ terminalId: z.string().min(1) });
export const TerminalSnapshotParams = TerminalIdParams.extend({
	cursor: z.number().int().nonnegative().default(0),
	limitBytes: z.number().int().positive().max(4_000_000).default(1_000_000),
});
export const TerminalWriteParams = TerminalIdParams.extend({
	data: z.string().max(1_000_000),
});
export const TerminalResizeParams = TerminalIdParams.extend({
	columns: z.number().int().positive().max(1_000),
	rows: z.number().int().positive().max(1_000),
});
export const TerminalSignalParams = TerminalIdParams.extend({
	signal: z.enum([
		"SIGINT",
		"SIGTERM",
		"SIGHUP",
		"SIGQUIT",
		"SIGUSR1",
		"SIGUSR2",
	]),
});
export const TerminalShareParams = z.object({
	title: z.string().trim().min(1).max(200),
	content: z.string().max(1_000_000).default(""),
	cwd: z.string().optional(),
	commandLine: z.string().max(10_000).optional(),
	runId: z.string().min(1).optional(),
});
export const TerminalListParams = z.object({
	owner: TerminalOwner.optional(),
	includeExited: z.boolean().default(true),
});

export const BrowserViewport = z.object({
	width: z.number().int().min(320).max(7680),
	height: z.number().int().min(200).max(4320),
	deviceScaleFactor: z.number().min(0.5).max(4).default(1),
	mobile: z.boolean().default(false),
});
export const BrowserSessionParams = z.object({
	runId: z.string().min(1),
	allowedHosts: z.array(z.string().min(1)).min(1),
	viewport: BrowserViewport.optional(),
	retentionDays: z.number().int().positive().max(3650).default(30),
	share: z.enum(["private", "workspace", "link"]).default("private"),
});
export const BrowserIdParams = z.object({ browserId: z.string().min(1) });
export const BrowserNavigateParams = BrowserIdParams.extend({
	url: z.string().url(),
});
export const BrowserActionParams = BrowserIdParams.extend({
	action: z.discriminatedUnion("type", [
		z.object({ type: z.literal("click"), selector: z.string().min(1) }),
		z.object({
			type: z.literal("type"),
			selector: z.string().min(1),
			text: z.string(),
		}),
		z.object({
			type: z.literal("scroll"),
			x: z.number().finite(),
			y: z.number().finite(),
		}),
	]),
});
export const BrowserInspectParams = BrowserIdParams.extend({
	kind: z.enum(["dom", "accessibility", "console", "network", "runtime"]),
});
export const BrowserViewportParams = BrowserIdParams.extend({
	viewport: BrowserViewport,
});
export const BrowserCaptureParams = BrowserIdParams.extend({
	kind: z.enum(["screenshot", "video", "log", "trace", "accessibility"]),
	label: z.string().max(200).optional(),
	dataBase64: z.string().min(1).optional(),
	mediaType: z.string().max(100).optional(),
});
export const BrowserCompareParams = z.object({
	beforeArtifactId: z.string().min(1),
	afterArtifactId: z.string().min(1),
});
export const CanvasCreateParams = z.object({
	path: z.string().min(1).max(1_024),
	// The renderer independently enforces this UTF-8 byte budget. This schema
	// cap rejects pathological RPC payloads before they reach storage/rendering.
	source: z.string().min(1).max(256_000),
});
export const CanvasUpdateParams = CanvasCreateParams.extend({
	expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export const CanvasPathParams = z.object({
	path: z.string().min(1).max(1_024),
});
export const CanvasResult = z.object({
	path: z.string(),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export const CanvasGetResult = CanvasResult.extend({
	source: z.string().max(256_000),
});
export const ArtifactVisibility = z.enum(["private", "org"]);
export type ArtifactVisibility = z.infer<typeof ArtifactVisibility>;
export const ArtifactPublishParams = z.object({
	path: z.string().min(1).max(1_024),
	title: z.string().trim().min(1).max(200).optional(),
	description: z.string().trim().max(1_000).optional(),
	visibility: ArtifactVisibility.optional(),
	artifactId: ArtifactId.optional(),
	/** The file this was made from, when `path` is a generated stand-in (an
	 * exported canvas). Names the publish in the registry so republishing
	 * finds it again. */
	sourcePath: z.string().min(1).max(1_024).optional(),
});
export type ArtifactPublishParams = z.infer<typeof ArtifactPublishParams>;
export const ArtifactPublishResult = z.object({
	action: z.enum(["published", "updated"]),
	artifactId: z.string(),
	url: z.string().url(),
	version: z.number().int().positive(),
	visibility: ArtifactVisibility,
	title: z.string(),
	path: z.string(),
	publishedAt: z.string().datetime(),
	files: z.array(z.string()),
	/** Relative references that were not uploaded (missing, outside the folder, unsupported). */
	skipped: z.array(z.string()).optional(),
	sizeBytes: z.number().int().nonnegative(),
});
export type ArtifactPublishResult = z.infer<typeof ArtifactPublishResult>;
export const ArtifactSummary = z.object({
	id: z.string(),
	url: z.string().url(),
	title: z.string(),
	description: z.string().optional(),
	visibility: ArtifactVisibility,
	/** The live version: what people open. */
	version: z.number().int().positive(),
	/** The highest version number; above `version` when the owner went back. */
	latestVersion: z.number().int().positive().optional(),
	owner: z.string(),
	createdAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
	/** Workspace-relative source path when this workspace published it. */
	path: z.string().optional(),
	/** Size in bytes of that source file when it was published. */
	sourceSizeBytes: z.number().int().nonnegative().optional(),
	/** When that source file was last changed, as of publishing. */
	sourceModifiedAt: z.string().datetime().optional(),
	/** SHA-256 of that source file, as of publishing. */
	sourceSha256: z.string().optional(),
	/** When the file was first published (later publishes update the same link). */
	firstPublishedAt: z.string().datetime().optional(),
});
export type ArtifactSummary = z.infer<typeof ArtifactSummary>;
export const ArtifactListParams = z.object({
	cursor: z.string().max(200).optional(),
	limit: z.number().int().positive().max(100).optional(),
});
export const ArtifactListResult = z.object({
	items: z.array(ArtifactSummary),
	nextCursor: z.string().optional(),
});
export type ArtifactListResult = z.infer<typeof ArtifactListResult>;
export const ArtifactDeleteParams = z.object({ id: ArtifactId });
export const ArtifactDeleteResult = z.object({
	id: z.string(),
	deleted: z.boolean(),
});
export type ArtifactDeleteResult = z.infer<typeof ArtifactDeleteResult>;
export const ArtifactSetVisibilityParams = z.object({
	id: ArtifactId,
	visibility: ArtifactVisibility,
});
export const ArtifactSetVisibilityResult = z.object({
	id: z.string(),
	visibility: ArtifactVisibility,
});
export type ArtifactSetVisibilityResult = z.infer<
	typeof ArtifactSetVisibilityResult
>;
export const ArtifactVersionsParams = z.object({ id: ArtifactId });
export const ArtifactVersionEntry = z.object({
	version: z.number().int().positive(),
	live: z.boolean(),
	sizeBytes: z.number().int().nonnegative(),
	fileCount: z.number().int().nonnegative(),
	createdAt: z.string().datetime(),
});
export const ArtifactVersionsResult = z.object({
	id: z.string(),
	live: z.number().int().positive(),
	latest: z.number().int().positive(),
	/** The versions still kept, newest first. */
	versions: z.array(ArtifactVersionEntry),
});
export type ArtifactVersionsResult = z.infer<typeof ArtifactVersionsResult>;
export const ArtifactSetLiveVersionParams = z.object({
	id: ArtifactId,
	version: z.number().int().positive(),
});
export const ArtifactSetLiveVersionResult = z.object({
	id: z.string(),
	version: z.number().int().positive(),
	latestVersion: z.number().int().positive(),
});
export type ArtifactSetLiveVersionResult = z.infer<
	typeof ArtifactSetLiveVersionResult
>;
export const ArtifactSignInResult = z.object({
	authorizeUrl: z.string().url(),
	expiresAt: z.string().datetime(),
});
export type ArtifactSignInResult = z.infer<typeof ArtifactSignInResult>;
export const ArtifactAuthStatus = z.object({
	serverUrl: z.string().url(),
	signedIn: z.boolean(),
	expiresAt: z.string().datetime().optional(),
});
export type ArtifactAuthStatus = z.infer<typeof ArtifactAuthStatus>;
/** Daemon -> host notification so the host can persist the token in OS secure storage. */
export const ArtifactCredentialUpdated = z.object({
	serverUrl: z.string().url(),
	token: z.string().min(1).nullable(),
	expiresAt: z.string().datetime().optional(),
});
export type ArtifactCredentialUpdated = z.infer<
	typeof ArtifactCredentialUpdated
>;
export const NotebookCellReference = z.union([
	z.object({ id: z.string().min(1) }).strict(),
	z.object({ index: z.number().int().nonnegative() }).strict(),
]);
export const NotebookPathParams = z.object({ path: z.string().min(1) });
export const NotebookReadResult = z.object({
	path: z.string(),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	notebook: z.object({
		nbformat: z.number().int().min(4),
		nbformat_minor: z.number().int().nonnegative(),
		metadata: z.record(z.string(), z.unknown()),
		cells: z.array(
			z.object({
				id: z.string().optional(),
				cell_type: z.enum(["code", "markdown", "raw"]),
				source: z.array(z.string()),
				metadata: z.record(z.string(), z.unknown()),
				execution_count: z.number().int().nonnegative().nullable().optional(),
				outputs: z.array(z.unknown()).optional(),
			}),
		),
	}),
});
export const NotebookCellEdit = z.union([
	z.object({ id: z.string().min(1), source: z.string() }).strict(),
	z
		.object({ index: z.number().int().nonnegative(), source: z.string() })
		.strict(),
]);
export const NotebookEditParams = NotebookPathParams.extend({
	edits: z.array(NotebookCellEdit).min(1),
	expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
	apply: z.boolean().default(false),
});
export const NotebookEditResult = z.object({
	path: z.string(),
	beforeDigest: z.string().regex(/^[a-f0-9]{64}$/),
	afterDigest: z.string().regex(/^[a-f0-9]{64}$/),
	applied: z.boolean(),
	cells: z.array(
		z.object({
			cellId: z.string().optional(),
			index: z.number().int().nonnegative(),
			cellType: z.enum(["code", "markdown", "raw"]),
			before: z.string(),
			after: z.string(),
			outputsInvalidated: z.boolean(),
		}),
	),
});
export const NotebookExecuteParams = NotebookPathParams.extend({
	cell: NotebookCellReference,
	expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
	language: z.string().min(1).optional(),
	maxOutputBytes: z
		.number()
		.int()
		.positive()
		.max(10_000_000)
		.default(1_000_000),
	sessionId: z.string().min(1).optional(),
	runId: z.string().min(1).optional(),
}).refine((value) => Boolean(value.sessionId) === Boolean(value.runId), {
	message: "sessionId and runId must be provided together",
});
export const NotebookExecuteResult = z.object({
	path: z.string(),
	cellId: z.string().optional(),
	index: z.number().int().nonnegative(),
	beforeDigest: z.string().regex(/^[a-f0-9]{64}$/),
	afterDigest: z.string().regex(/^[a-f0-9]{64}$/),
	executionCount: z.number().int().positive(),
	outputs: z.array(z.unknown()),
	evidence: z.object({
		criterion: z.string(),
		artifact: z.string(),
		digest: z.string().regex(/^[a-f0-9]{64}$/),
	}),
});
export const DesignAnnotation = z.object({
	id: z.string().trim().min(1).max(200),
	label: z.string().trim().min(1).max(2_000),
	x: z.number().min(0).max(1),
	y: z.number().min(0).max(1),
	source: z
		.object({
			path: z.string().min(1),
			line: z.number().int().positive().optional(),
			column: z.number().int().positive().optional(),
		})
		.optional(),
});
export type DesignAnnotation = z.infer<typeof DesignAnnotation>;
export const ImageWorkflowReference = z.object({
	mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
	dataBase64: z.string().min(1),
	label: z.string().trim().min(1).max(500).optional(),
	sourceUri: z.string().max(4_000).optional(),
	annotations: z.array(DesignAnnotation).max(200).default([]),
});
export type ImageWorkflowReference = z.infer<typeof ImageWorkflowReference>;
export const ImageWorkflowParams = z
	.object({
		operation: z.enum(["generate", "edit"]),
		prompt: z.string().trim().min(1).max(32_000),
		model: z.string().trim().min(1).optional(),
		size: z
			.enum(["256x256", "512x512", "1024x1024", "1024x1536", "1536x1024"])
			.default("1024x1024"),
		outputPath: z.string().min(1),
		references: z.array(ImageWorkflowReference).max(16).default([]),
		annotations: z.array(DesignAnnotation).max(200).default([]),
		provider: ProviderProfile,
		sessionId: z.string().min(1).optional(),
		runId: z.string().min(1).optional(),
	})
	.superRefine((value, context) => {
		if (value.operation === "edit" && value.references.length === 0) {
			context.addIssue({
				code: "custom",
				path: ["references"],
				message: "image editing requires at least one reference image",
			});
		}
		if ((value.sessionId === undefined) !== (value.runId === undefined)) {
			context.addIssue({
				code: "custom",
				path: ["runId"],
				message: "sessionId and runId must be supplied together",
			});
		}
	});
export type ImageWorkflowParams = z.infer<typeof ImageWorkflowParams>;
export const ImageWorkflowResult = z.object({
	operation: z.enum(["generate", "edit"]),
	path: z.string().min(1),
	metadataPath: z.string().min(1),
	mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	provider: z.object({
		id: z.string().min(1),
		kind: z.string().min(1),
		host: z.string().min(1),
	}),
	privacyDisclosure: z.string().min(1),
	artifact: RunArtifact,
});
export type ImageWorkflowResult = z.infer<typeof ImageWorkflowResult>;
export const VerificationPlanParams = z.object({
	base: z.string().min(1).default("HEAD"),
});
export const VerificationRunParams = VerificationPlanParams.extend({
	checkIds: z.array(z.string().min(1)).default([]),
});
export const TestDiscoverParams = z.object({ path: z.string().default(".") });
export const TestRunParams = z.object({
	framework: z.enum(["vitest", "jest", "node", "dotnet", "gradle"]),
	path: z.string(),
	command: z.string(),
	args: z.array(z.string()),
	timeoutMs: z.number().int().positive().optional(),
});

const McpTransport = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("stdio"),
		command: z.string().min(1),
		args: z.array(z.string()).default([]),
		cwd: z.string().optional(),
	}),
	z.object({ type: z.literal("sse"), url: HttpUrl }),
	z.object({ type: z.literal("streamable-http"), url: HttpUrl }),
]);
export const McpRegistration = z.object({
	id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
	configSignature: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	transport: McpTransport,
	allowedTools: z.array(z.string()).default([]),
	autoDiscoverTools: z.boolean().default(false),
	allowedCapabilities: z
		.array(z.enum(["tools", "prompts", "resources", "roots", "apps"]))
		.default(["tools"]),
	environmentKeys: z.array(z.string()).default([]),
	headers: z.record(z.string(), z.string()).optional(),
	oauthTokenRef: z.string().optional(),
	/** The header the saved token is sent in, as is, instead of
	 * `Authorization: Bearer <token>` (the Acme Platform gateway reads `X-Api-Token`). */
	tokenHeader: z
		.string()
		.regex(/^[A-Za-z0-9-]{1,64}$/)
		.refine(
			(name) =>
				![
					"host",
					"content-length",
					"content-type",
					"connection",
					"transfer-encoding",
					"cookie",
				].includes(name.toLowerCase()),
		)
		.optional(),
	enabled: z.boolean().default(true),
	scope: z.enum(["user", "workspace", "agent", "team"]).default("workspace"),
	trusted: z.boolean().default(false),
	configPath: z.string().optional(),
	agentIds: z.array(z.string()).default([]),
	team: z
		.object({
			name: z.string().min(1),
			version: z.string().optional(),
			distributionUrl: HttpUrl.optional(),
			signature: z.string().optional(),
		})
		.optional(),
});
export type McpRegistration = z.infer<typeof McpRegistration>;
export const McpIdParams = z.object({ id: z.string().min(1) });
export const McpStateParams = McpIdParams.extend({
	action: z.enum([
		"enable",
		"disable",
		"restart",
		"reconnect",
		"auth-required",
		"degraded",
	]),
});
export const McpCallParams = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	arguments: z.record(z.string(), z.unknown()).default({}),
	sessionId: z.string().min(1).optional(),
	runId: z.string().min(1).optional(),
	requestId: z.string().min(1).optional(),
});
export const McpCapabilityCallParams = z.object({
	id: z.string().min(1),
	capability: z.enum(["prompts", "resources", "roots", "apps"]),
	method: z.string().min(1),
	params: z.record(z.string(), z.unknown()).default({}),
});

export const PluginCapability = z.enum([
	"rules",
	"skills",
	"agents",
	"commands",
	"mcp",
	"hooks",
	"assets",
]);
export const PluginInstallParams = z.object({
	sourceDirectory: z.string().min(1),
	reviewedCapabilities: z.array(PluginCapability).default([]),
});
export const PluginIdParams = z.object({ id: z.string().min(1) });
export const PluginStateParams = PluginIdParams.extend({
	enabled: z.boolean(),
});
export const PluginRollbackParams = PluginIdParams.extend({
	version: z.string().min(1).optional(),
});

export const WorktreeCreateParams = z.object({
	taskId: z.string().regex(/^[a-zA-Z0-9._-]+$/),
	base: z.string().default("HEAD"),
});
export const WorktreeRemoveParams = z.object({
	path: z.string().min(1),
	force: z.boolean().default(false),
});
/** worktree/list includes the main checkout as well as managed worktrees. */
export const WorktreeListParams = z.object({});
export const WorktreeInfo = z.object({
	path: z.string().min(1),
	head: z.string().optional(),
	branch: z.string().optional(),
	bare: z.boolean(),
	inUse: z.boolean(),
	dirty: z.boolean(),
	ahead: z.number().int().nonnegative(),
	behind: z.number().int().nonnegative(),
});
export const WorktreeListResult = z.object({
	worktrees: z.array(WorktreeInfo),
});
export type WorktreeListParams = z.infer<typeof WorktreeListParams>;
export type WorktreeInfo = z.infer<typeof WorktreeInfo>;
export type WorktreeListResult = z.infer<typeof WorktreeListResult>;
export const WorktreeStatusParams = z.object({ path: z.string().min(1) });
/** Remove finished task folders with nothing uncommitted. Absent days uses
 * the daemon's own setting (`hitchquill.cleanup.taskFolderDays`); 0 removes every
 * unused, clean one now. */
export const WorktreeTidyParams = z.object({
	olderThanDays: z.number().min(0).max(3650).optional(),
});
export const GitWorkspaceStatusParams = z.object({
	base: z.string().min(1).optional(),
});
export const GitMutationKind = z.enum([
	"create-branch",
	"switch-branch",
	"open-worktree",
	"commit",
	"push",
	"rebase-push",
]);
export const GitMutationProposal = z.object({
	id: z.string().uuid(),
	kind: GitMutationKind,
	summary: z.string().min(1),
	repository: z.string().min(1),
	targetHead: z.string().min(1),
	targetStateDigest: z.string().min(1),
	details: z.record(z.string(), z.unknown()),
	createdAt: z.string().datetime(),
	expiresAt: z.string().datetime(),
	digest: z.string().min(1),
});
export const GitBranchPrepareParams = z.object({
	action: z.enum(["create", "switch"]),
	branch: z.string().trim().min(1).max(255),
	startPoint: z.string().trim().min(1).optional(),
});
export const GitWorktreePrepareParams = z.object({
	taskId: z.string().regex(/^[a-zA-Z0-9._-]+$/),
	base: z.string().min(1).default("HEAD"),
});
export const GitCommitPrepareParams = z.object({
	message: z.string().trim().min(1).max(10_000),
	/** Exact reviewed patch; unrelated workspace bytes are excluded. */
	patch: z.string().min(1),
});
export const GitCommitSuggestParams = z.object({
	sessionId: z.string().min(1),
	/** Draft from the files this run changed; default: the working tree. */
	runId: z.string().min(1).optional(),
});
export const GitCommitSuggestResult = z.object({
	subject: z.string(),
	body: z.string(),
	/** "model" when the session's model drafted it, else "heuristic". */
	source: z.enum(["model", "heuristic"]).optional(),
	files: z.array(z.string()).optional(),
});
export type GitCommitSuggestParams = z.infer<typeof GitCommitSuggestParams>;
export type GitCommitSuggestResult = z.infer<typeof GitCommitSuggestResult>;
export const ReviewRunParams = z.object({
	sessionId: z.string().min(1).optional(),
	scope: z.enum(["working-tree", "run"]).default("working-tree"),
	runId: z.string().min(1).optional(),
});
export const ReviewFindingSchema = z.object({
	id: z.string(),
	path: z.string(),
	line: z.number().int().nonnegative(),
	severity: z.enum(["critical", "high", "medium", "low"]),
	title: z.string(),
	body: z.string(),
	fix: z.string().optional(),
	fingerprint: z.string(),
	anchor: z
		.object({ path: z.string(), line: z.number(), contextHash: z.string() })
		.optional(),
});
export const ReviewRunResult = z.object({
	scope: z.enum(["working-tree", "run"]),
	files: z.array(z.string()),
	findings: z.array(ReviewFindingSchema),
	summary: z.string(),
	source: z.enum(["model", "unavailable"]),
});
export type ReviewRunParams = z.input<typeof ReviewRunParams>;
export type ReviewRunResult = z.infer<typeof ReviewRunResult>;
export const GitPushPrepareParams = z.object({
	remote: z.string().trim().min(1).max(255).default("origin"),
	branch: z.string().trim().min(1).max(255).optional(),
});
export const GitRebasePushPrepareParams = z.object({
	remote: z.string().trim().min(1).max(255).optional(),
	/** Must be the checked-out branch; omitted means that branch. */
	branch: z.string().trim().min(1).max(255).optional(),
	/** What to rebase onto; default: the remote's default branch. */
	onto: z.string().trim().min(1).max(255).optional(),
});
export const GitMutationConfirmParams = z.object({
	proposalId: z.string().uuid(),
	digest: z.string().min(1),
	confirmed: z.literal(true),
});
export const GitMutationExecuteParams = z.object({
	proposalId: z.string().uuid(),
	confirmationId: z.string().uuid(),
});
export type GitMutationProposal = z.infer<typeof GitMutationProposal>;
export const IntegrationTestEvidence = z.object({
	command: z.string().min(1),
	status: z.enum(["passed", "failed", "not-run"]),
	summary: z.string().optional(),
	recordedAt: z.string().datetime(),
});
export const GitLabMergeRequestCreateParams = z.object({
	sourceBranch: z.string().trim().min(1),
	targetBranch: z.string().trim().min(1),
	title: z.string().trim().min(1).max(500),
	description: z.string().max(100_000).optional(),
	draft: z.boolean().default(true),
	removeSourceBranch: z.boolean().default(false),
	squash: z.boolean().default(false),
	verificationEvidence: z.array(IntegrationTestEvidence).default([]),
	approved: z.literal(true),
});
export const GitLabMergeRequestFindParams = z.object({
	sourceBranch: z.string().trim().min(1),
});
export const GitLabPipelineParams = z.object({
	id: z.number().int().positive(),
});
export const GitLabJobTraceParams = z.object({
	id: z.number().int().positive(),
	maxBytes: z.number().int().positive().max(1_048_576).default(65_536),
});
export const GitLabJobRetryParams = z.object({
	id: z.number().int().positive(),
	approved: z.literal(true),
});
export const WorktreeIntegrationProposal = z.object({
	id: z.string().uuid(),
	worktreePath: z.string().min(1),
	branch: z.string().optional(),
	baseCommit: z.string().min(1),
	headCommit: z.string().min(1),
	targetHead: z.string().min(1),
	targetStateDigest: z.string().min(1),
	changedFiles: z.array(z.string()),
	patch: z.string(),
	commits: z.array(z.object({ sha: z.string().min(1), subject: z.string() })),
	testEvidence: z.array(IntegrationTestEvidence),
	conflicts: z.array(z.string()),
	hasUncommittedChanges: z.boolean(),
	createdAt: z.string().datetime(),
	digest: z.string().min(1),
});
export const WorktreeIntegrationInspectParams = z.object({
	taskId: z.string().min(1),
	testEvidence: z.array(IntegrationTestEvidence).default([]),
});
export const WorktreeIntegrationDecision = z.enum([
	"inspect",
	"apply-working-tree",
	"cherry-pick",
	"keep-branch",
	"open-separately",
	"discard",
]);
export const WorktreeIntegrationDecideParams = z.object({
	proposal: WorktreeIntegrationProposal,
	decision: WorktreeIntegrationDecision,
	/** Set only after a user has confirmed a mutating decision. */
	confirmed: z.boolean().optional(),
});
export type IntegrationTestEvidence = z.infer<typeof IntegrationTestEvidence>;
export type WorktreeIntegrationProposal = z.infer<
	typeof WorktreeIntegrationProposal
>;
export type WorktreeIntegrationDecision = z.infer<
	typeof WorktreeIntegrationDecision
>;

export const SubagentKind = z.enum([
	"explore",
	"shell",
	"browser",
	"verifier",
	"test-runner",
	"generalPurpose",
	"custom",
]);
export const SubagentDefinition = z.object({
	id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
	name: z.string().min(1),
	description: z.string().optional(),
	kind: SubagentKind,
	instructions: z.string(),
	tools: z.array(z.string()),
	mcpServers: z.array(z.string()).default([]),
	skills: z.array(z.string()).default([]),
	readOnly: z.boolean(),
	executionProfile: z.enum(["read-only", "verifier", "writable"]).optional(),
	permissionMode: z.enum(["auto", "acceptEdits", "bypass"]).default("auto"),
	requireIsolation: z.boolean().default(true),
	defaultModel: z.string().optional(),
	reasoningEffort: ReasoningEffort.optional(),
	maxTokens: z.number().int().positive(),
	maxRuntimeMs: z.number().int().positive(),
});
export const SubagentStartParams = z
	.object({
		commandId: z.string().min(1),
		parentRunId: z.string().min(1),
		sessionId: z.string().min(1).optional(),
		definitionId: z.string().min(1),
		objective: z.string().min(1),
		mode: z.enum(["foreground", "background"]).default("background"),
		model: z.string().trim().min(1).max(300).optional(),
		modelFamily: z.string().trim().min(1).max(100).optional(),
		taskCategory: AutoModelTaskCategory.optional(),
		tools: z.array(z.string()).optional(),
		tokenBudget: z.number().int().positive().optional(),
		isolateWorktree: z.boolean().default(true),
		checkpointId: z.string().optional(),
	})
	.strict()
	.refine((value) => !(value.model && value.modelFamily), {
		message: "model and modelFamily are mutually exclusive",
		path: ["modelFamily"],
	});
export const SubagentIdParams = z.object({
	runId: z.string().min(1),
	commandId: z.string().min(1).optional(),
});
export const SubagentMessageParams = z.object({
	runId: z.string().min(1),
	text: z.string().trim().min(1).max(4000),
});
export const SubagentListParams = z.object({
	parentRunId: z.string().min(1).optional(),
	/** Shorten each run's objective and report for a status view. The full
	 * report is `subagent/get`. */
	compact: z.boolean().optional(),
});
export const SubagentEventsParams = SubagentIdParams.extend({
	cursor: z.number().int().nonnegative().default(0),
	limit: z.number().int().positive().max(1_000).default(100),
});
export type SubagentDefinition = z.infer<typeof SubagentDefinition>;

export const CustomAgentDocument = z
	.object({
		schemaVersion: z.literal(1),
		id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
		name: z.string().trim().min(1),
		description: z.string().optional(),
		instructions: z.string().min(1),
		tools: z.array(z.string().min(1)),
		mcpServers: z.array(z.string().min(1)).default([]),
		skills: z.array(z.string().min(1)).default([]),
		readOnly: z.boolean(),
		executionProfile: z.enum(["read-only", "verifier", "writable"]).optional(),
		permissionMode: z.enum(["auto", "acceptEdits", "bypass"]).default("auto"),
		requireIsolation: z.boolean().default(true),
		defaultModel: z.string().optional(),
		reasoningEffort: ReasoningEffort.optional(),
		maxTokens: z.number().int().positive(),
		maxRuntimeMs: z.number().int().positive(),
	})
	.strict();
export const CustomAgentSaveParams = z
	.object({ agent: CustomAgentDocument })
	.strict();
export const CustomAgentValidateParams = z
	.object({ agent: z.unknown() })
	.strict();
export const CustomAgentDuplicateParams = z
	.object({
		id: z.string().min(1),
		newId: z.string().regex(/^[a-zA-Z0-9._-]+$/),
		newName: z.string().trim().min(1).optional(),
	})
	.strict();
export type CustomAgentDocument = z.infer<typeof CustomAgentDocument>;
export type SubagentStartParams = z.infer<typeof SubagentStartParams>;

export const TaskSubagentType = z.enum([
	"explore",
	"shell",
	"generalPurpose",
	"browser",
	"verifier",
	"test-runner",
]);
export type TaskSubagentType = z.infer<typeof TaskSubagentType>;

export const TASK_SUBAGENT_DEFINITION_IDS: Record<TaskSubagentType, string> = {
	explore: "explore",
	shell: "shell",
	generalPurpose: "general-purpose",
	browser: "browser",
	verifier: "verifier",
	"test-runner": "test-runner",
};

export function taskSubagentTypeToDefinitionId(type: TaskSubagentType): string {
	return TASK_SUBAGENT_DEFINITION_IDS[type];
}

export const TaskSpawnParams = z
	.object({
		commandId: z.string().min(1),
		parentRunId: z.string().min(1),
		sessionId: z.string().min(1),
		description: z.string().min(1),
		subagentType: TaskSubagentType,
		definitionId: z
			.string()
			.regex(/^[a-zA-Z0-9._-]+$/)
			.optional(),
		prompt: z.string().min(1),
		model: z.string().trim().min(1).max(300).optional(),
		runInBackground: z.boolean().default(true),
		dependsOn: z.array(z.string()).default([]),
	})
	.strict();
export type TaskSpawnParams = z.infer<typeof TaskSpawnParams>;

export const TaskIdParams = z.object({
	taskId: z.string().min(1),
	parentRunId: z.string().min(1).optional(),
});
export const TaskStatusParams = TaskIdParams;
export const TaskCancelParams = TaskIdParams.extend({
	commandId: z.string().min(1).optional(),
});
export const TaskResultParams = TaskIdParams.extend({
	includeTranscript: z.boolean().default(false),
});
export type TaskStatusParams = z.infer<typeof TaskStatusParams>;
export type TaskCancelParams = z.infer<typeof TaskCancelParams>;
export type TaskResultParams = z.infer<typeof TaskResultParams>;

export const CompletionParams = z.object({
	requestId: z.string().min(1),
	path: z.string().min(1),
	language: z.string().min(1),
	prefix: z.string(),
	suffix: z.string(),
	model: z.string().optional(),
	maxTokens: z.number().int().positive().max(1_024).default(128),
	multiline: z.boolean().default(true),
});
export type CompletionParams = z.infer<typeof CompletionParams>;
export const CompletionCancelParams = z.object({
	requestId: z.string().min(1),
});
export const CompletionFeedbackParams = z.object({
	requestId: z.string().min(1),
	acceptedCharacters: z.number().int().nonnegative(),
	suggestedCharacters: z.number().int().nonnegative(),
});
export const CompletionResult = z.object({
	requestId: z.string(),
	text: z.string(),
	model: z.string().optional(),
	latencyMs: z.number().nonnegative(),
	cached: z.boolean(),
	usage: z
		.object({
			inputTokens: z.number().int().nonnegative(),
			outputTokens: z.number().int().nonnegative(),
		})
		.optional(),
});
export type CompletionResult = z.infer<typeof CompletionResult>;
export const DiagnosticsExportParams = z.object({
	includeSessions: z.boolean().default(false),
});
export const DiagnosticsExportResult = z.object({
	generatedAt: z.string(),
	capabilities: z.record(z.string(), z.unknown()),
	audit: z.object({
		valid: z.boolean(),
		records: z.number().int().nonnegative(),
	}),
	activeRuns: z.number().int().nonnegative(),
	activeProcesses: z.number().int().nonnegative(),
	sessions: z
		.array(z.object({ id: z.string(), status: z.string() }))
		.optional(),
});

export type AutomationTrigger =
	| { type: "schedule"; cron: string }
	| { type: "webhook"; event: string; secretRef: string }
	| {
			type: "gitlab";
			project: string;
			events: Array<"merge_request" | "pipeline">;
	  };

export type Automation = {
	id: string;
	name: string;
	enabled: boolean;
	trigger: AutomationTrigger;
	delegation: DelegationContract;
};

export const capabilities = {
	unifiedPermissionModes: true,
	harnesses: {
		protocolVersion: "1.0.0",
		native: true,
		customRegistration: true,
		customExecution: true,
		brokeredExecution: true,
		usageAuthority: "reported-unverified",
		outOfProcessOnly: true,
		transports: ["stdio", "socket", "https", "container"],
		scopes: ["team", "user", "workspace", "chat"],
		perChatMigration: true,
		silentActiveRunSwitch: false,
		opencodeExperimental: false,
		defaultHarness: "opencode",
		opencode: {
			minimumVersion: "1.18.9",
			capabilityDiscovery: true,
			directToolsBrokered: false,
		},
	},
	streaming: true,
	cancellation: true,
	contextManifest: true,
	repositoryContext: true,
	taskGraph: true,
	delegation: true,
	subagents: {
		foreground: true,
		background: true,
		custom: true,
		worktreeIsolation: true,
		reviewedWorktreeIntegration: true,
		cursorReplay: true,
		modelPolicy: true,
		perSpawnModel: true,
		perSpawnModelFamily: true,
		taskCategories: true,
		builtIns: [
			"explore",
			"shell",
			"browser",
			"verifier",
			"test-runner",
			"general-purpose",
		],
		multitasking: {
			maxConcurrency: null,
			backgroundDefault: true,
			taskRpc: true,
		},
	},
	approvals: true,
	commandExecutionPolicy: {
		modes: ["always-ask", "sandbox", "always-run"],
		scopedGrants: true,
		expiry: true,
		failClosedSandbox: true,
	},
	unattendedPower: {
		defaultEnabled: false,
		acPowerOnly: true,
		maxDuration: true,
	},
	sessions: true,
	editPreviews: true,
	checkpoints: true,
	recovery: true,
	durableConversations: true,
	gracefulSteering: true,
	durableSteeringQueue: true,
	steeringQueueManagement: true,
	idempotentClientMessages: true,
	sessionLifecycle: true,
	sessionFork: true,
	sessionRewind: true,
	sessionCompact: true,
	agenticLoop: {
		// update_plan / plan event / SessionRun.plan.
		planTool: true,
		// ask & plan modes gate tools server-side; propose_plan + plan/decide.
		// Read-only gating also applies to brokered custom-harness proposals;
		// update_plan and propose_plan exist only in HitchQuill Native.
		planMode: true,
		// No user-facing Ask/Agent/Debug modes: the agent infers intent and
		// may call propose_plan in the default mode; "plan" is an optional
		// hint. "ask" stays an internal read-only mode (side answers).
		inferredIntent: true,
		readOnlyModes: ["ask", "plan"],
		midTurnSteering: "native",
		followUpRouting: {
			deliveries: ["auto", "next_step", "after_run"],
			routes: ["steer", "subagent", "side_question", "queue"],
			reroute: true,
			harness: "native",
		},
		multiQuestionClarification: true,
		approvalDenyReason: true,
		approvalGrantOptions: true,
		providerRetryMetadata: true,
		compactionNotice: true,
	},
	sessionExport: true,
	deterministicCompaction: true,
	contextLimits: {
		modelAware: true,
		scopes: ["global", "workspace", "chat"],
		strategies: ["auto", "manual", "off"],
		previewEditApproveRollback: true,
		providerSummariesPolicyControlled: true,
		localOnly: true,
	},
	providerDiscovery: true,
	providerConnectionTest: true,
	autoModelRouting: {
		categories: ["planning", "implementation", "documentation", "exploration"],
		weightedPreferences: true,
		providerAvailability: true,
		deterministic: true,
	},
	localProviders: {
		servers: ["ollama", "lm-studio", "vllm", "llama-cpp", "openai-compatible"],
		externalExecution: true,
		bundledModels: false,
		capabilityProbing: true,
	},
	atomicEdits: true,
	staleEditChecks: true,
	structuredProcesses: true,
	agentTerminals: {
		ownership: true,
		orderedScrollback: true,
		reconnect: true,
		write: true,
		resize: true,
		signals: true,
		explicitUserSharing: true,
		portDiscovery: true,
		namedServers: true,
		pty: true,
		adapters: {
			darwin: "unix98",
			linux: "unix98",
			win32: "conpty",
		},
	},
	canvas: {
		create: true,
		update: true,
		sandboxedTsx: true,
		reactRuntime: true,
	},
	notebooks: {
		cellAwareRead: true,
		cellAwareDiff: true,
		staleCheckedAtomicEdit: true,
		outputInvalidation: true,
		kernelExecution: true,
		outputCapture: true,
		runEvidence: true,
	},
	images: {
		providerGeneration: true,
		providerEditing: true,
		capabilityGated: true,
		designReferences: true,
		annotations: true,
		sourceLinks: true,
		privacyDisclosure: true,
		workspaceExport: true,
		runArtifacts: true,
	},
	structuredTests: true,
	affectedVerification: {
		deterministic: true,
		dependencyAware: true,
		explainable: true,
	},
	evidenceLedger: true,
	mcp: {
		transports: ["stdio", "sse", "streamable-http"],
		capabilities: ["tools", "prompts", "resources", "roots", "apps"],
		interactiveOAuth: false,
	},
	worktrees: true,
	gitDelivery: {
		workspaceSnapshot: true,
		serverAuthoredMutationProposals: true,
		explicitConfirmation: true,
		exactPatchCommit: true,
		pushWithoutForce: true,
		unifiedChangeReview: true,
		agentReviewCore: true,
		agentReviewRpc: true,
		commitMessageSuggestion: true,
		mergeRequestCreation: false,
		boundedCiRepairCore: true,
		ciRepairRpc: false,
	},
	inlineCompletion: {
		cancellation: true,
		multiline: true,
		feedback: true,
		routing: true,
	},
} as const;
export * from "./step-result.js";

/** What a chat that was deleted had spent: its runs' usage only, no history. */
export const UsageLedgerEntry = z.object({
	v: z.literal(1),
	deletedAt: z.string(),
	session: z.object({
		id: z.string(),
		title: z.string(),
		createdAt: z.string(),
		updatedAt: z.string(),
		activeModel: z.string().optional(),
		parentSessionId: z.string().optional(),
	}),
	runs: z.array(z.unknown()),
});
export type UsageLedgerEntry = z.infer<typeof UsageLedgerEntry>;

/** What the server counts for the signed-in person over a period. */
export const ServerUsageParams = z.object({
	/** Whole days back; absent means the calendar month so far. */
	days: z.number().int().min(1).max(366).optional(),
	/** Where "this month" starts for the person asking (their local midnight
	 * on the 1st), so every page's month is the same month. Without it the
	 * server's month is UTC's. */
	since: z.string().datetime({ offset: true }).optional(),
});
export type ServerUsageParams = z.infer<typeof ServerUsageParams>;
export const ServerUsageResult = z.object({
	/** False when the server could not be asked (signed out, offline). */
	available: z.boolean(),
	costUsd: z.number().nonnegative().optional(),
	requests: z.number().int().nonnegative().optional(),
	/** Of that, what cloud task runs spent (they report from the cloud, not
	 * from the person's computer), and how many runs. */
	cloudCostUsd: z.number().nonnegative().optional(),
	cloudRuns: z.number().int().nonnegative().optional(),
});
export type ServerUsageResult = z.infer<typeof ServerUsageResult>;
export type SessionUploadParams = z.infer<typeof SessionUploadParams>;
