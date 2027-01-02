import { randomUUID } from "node:crypto";
import { dueRun, nextRun, type Schedule } from "@hitchquill/core/schedule";
import type pg from "pg";
import { StoreError } from "./usage-store.js";

/**
 * A person's saved prompt that starts a new cloud task each time it is due.
 * The server keeps the prompt and the schedule, never a credential: a run that
 * needs the person's own sign-in waits (status "waiting") until their app is
 * open and starts it with its own credentials.
 */

export const MAX_SCHEDULED_TASKS_PER_USER = 25;
/** A run that is still waiting for the person's computer after this long is
 * dropped: a day-old "run now" is not what they want any more. */
export const WAITING_EXPIRES_MS = 24 * 60 * 60_000;
/** How long finished run rows are kept. */
export const RUN_HISTORY_MS = 90 * 24 * 60 * 60_000;
/** A row that says it is starting is not offered to the app until it has been
 * at it this long (the instance that claimed it has probably died). */
export const STARTING_GRACE_MS = 10 * 60_000;
/** How long a place's claim to bring a run's result into a chat holds before
 * another place may take it over, when no chat was recorded for it. */
export const DELIVERY_CLAIM_MS = 10 * 60_000;
/** At most this many missed moments are written down after an outage. */
const MAX_RECORDED_MISSES = 10;

export const REASON_STARTING = "starting";
export const REASON_NEEDS_COMPUTER = "needs your computer to start";
export const REASON_MISSED = "missed while the service was down";
export const REASON_STOPPED = "Stopped";
export const REASON_FAILED_STREAK = "Paused after 3 failed runs in a row";
export const REASON_OWNER_AWAY =
	"you have not opened HitchQuill for 30 days, so this task is paused";

/** A moment started this much after it was due is a catch-up (after an outage
 * or a missed scan), not an ordinary scheduled start: the shared schedule
 * module's own line between on time and late. */
export const CATCH_UP_AFTER_MS = 90_000;
/** A run that failed before its agent started is tried again once, this much
 * later. */
export const RETRY_DELAY_MS = 5 * 60_000;
/** Agent failures in a row that pause a task. */
export const FAILED_RUNS_BEFORE_PAUSE = 3;
/** What settling a run that never started came to. */
export type FinishResult = { failed: boolean; paused: boolean };
/** How long a started run is watched for how its cloud task ended. */
export const SETTLE_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** The window the task view's spending total covers. */
export const COST_WINDOW_MS = 30 * 24 * 60 * 60_000;

/** How a run came to start. */
export const SCHEDULED_TRIGGERS = [
	"schedule",
	"catch-up",
	"manual",
	"webhook",
	"retry",
	"slack",
] as const;
export type ScheduledTrigger = (typeof SCHEDULED_TRIGGERS)[number];

/** Which webhook deliveries start a run. */
export const WEBHOOK_FILTERS = ["any", "gitlab-merge-request-opened"] as const;
export type WebhookFilter = (typeof WEBHOOK_FILTERS)[number];

/** How a started run's cloud task ended. "startup-failed": it ended before a
 * worker ever picked it up, so the agent never started. */
export const RUN_OUTCOMES = [
	"completed",
	"failed",
	"cancelled",
	"interrupted",
	"startup-failed",
] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** Triggers whose failed-to-start runs are tried again: a retry is not
 * retried, and a person who pressed "Run now" is there to press it again. */
const retries = (trigger: ScheduledTrigger) =>
	trigger !== "retry" && trigger !== "manual" && trigger !== "slack";
/** The same, as SQL: triggers whose failed starts are not tried again. A
 * Slack run is answered in its thread at once; the person can ask again. */
const NO_RETRY_SQL = "('retry','manual','slack')";

/** Asking for an on-demand task by tagging the Slack app. */
export type SlackAsk = {
	enabled: boolean;
	/** What the task does, for the model that reads the request. */
	description: string;
	/** False: the run may not comment on the merge request itself. */
	mayComment: boolean;
	/** Slack channel ids it may be asked for in; empty means any. */
	channels: string[];
};
export const SLACK_ASK_DESCRIPTION_MAX = 500;

/** Where a Slack-asked run answers, and who asked. */
export type SlackRunContext = {
	channel: string;
	threadTs: string;
	askedBy: { id: string; name: string; email?: string };
	/** What the person wanted looked at in particular (outside data). */
	focus: string | null;
};

/** A schedule kept for an on-demand task that was given none: it is never
 * used, only stored because the column needs one. */
export const ON_DEMAND_PLACEHOLDER_SCHEDULE = {
	kind: "daily",
	time: "09:00",
	timezone: "UTC",
} as unknown as Schedule;

/** When a task is next looked at by the scheduler: never for an on-demand
 * one. */
const nextFor = (
	fields: Pick<ScheduledTaskFields, "onDemand" | "schedule">,
	now: Date,
): Date | null => (fields.onDemand ? null : nextRun(fields.schedule, now));

export function slackAskOf(value: unknown): SlackAsk | null {
	if (typeof value !== "object" || value === null) return null;
	const raw = value as Record<string, unknown>;
	return {
		enabled: raw.enabled === true,
		description:
			typeof raw.description === "string"
				? raw.description.slice(0, SLACK_ASK_DESCRIPTION_MAX)
				: "",
		mayComment: raw.mayComment === true,
		channels: Array.isArray(raw.channels)
			? raw.channels.filter((item): item is string => typeof item === "string")
			: [],
	};
}

function slackContextOf(value: unknown): SlackRunContext | null {
	if (typeof value !== "object" || value === null) return null;
	const raw = value as Record<string, unknown>;
	const asked = (raw.askedBy ?? {}) as Record<string, unknown>;
	if (typeof raw.channel !== "string" || typeof raw.threadTs !== "string")
		return null;
	return {
		channel: raw.channel,
		threadTs: raw.threadTs,
		askedBy: {
			id: typeof asked.id === "string" ? asked.id : "",
			name: typeof asked.name === "string" ? asked.name : "",
			...(typeof asked.email === "string" ? { email: asked.email } : {}),
		},
		focus: typeof raw.focus === "string" ? raw.focus : null,
	};
}

export type ScheduledPermissions = "read-only" | "trusted";

/** How hard the model thinks on each turn: the same values as the
 * ReasoningEffort enum in @hitchquill/protocol. */
export const SCHEDULED_EFFORTS = [
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export type ScheduledEffort = (typeof SCHEDULED_EFFORTS)[number];

export type ScheduledTaskFields = {
	name: string;
	prompt: string;
	/** The repository the task runs on, or null when it brings files instead. */
	repository: string | null;
	/** The bundle of files a task with no repository brings (task_bundles). */
	bundleId: string | null;
	/** Neither a repository nor files, said outright when the task was made. */
	emptyWorkspace: boolean;
	baseRef: string;
	modelId: string | null;
	/** The thinking effort every run's turns use; null lets the model decide. */
	effort: ScheduledEffort | null;
	profile: string;
	permissions: ScheduledPermissions;
	schedule: Schedule;
	/** Each run's spending budget in USD; null leaves the deployment's. */
	spendCapUsd: number | null;
	/** Which webhook deliveries start a run (when the webhook is on). */
	webhookFilter: WebhookFilter;
	/** Started only when asked, never on the schedule (which is ignored). */
	onDemand: boolean;
	/** Whether people may ask for it in Slack; null when they may not. */
	slackAsk: SlackAsk | null;
};

export type ScheduledTask = ScheduledTaskFields & {
	tenantId: string;
	id: string;
	ownerUserId: string;
	enabled: boolean;
	/** When the scheduler next looks at it; null while paused. */
	nextRunAt: string | null;
	handledThrough: string;
	createdAt: string;
	updatedAt: string;
	version: number;
	/** Whether the task has a webhook (its token is never read back). */
	webhook: boolean;
	/** Why the service paused it by itself; null otherwise. */
	pausedReason: string | null;
	/** What its runs' model calls cost over the last 30 days, for the runs
	 * whose cloud task has ended. Absent where it was not worked out. */
	costMicros30d?: number;
	/** The same over the last 7 days, and over every run it has had. */
	costMicros7d?: number;
	costMicrosAll?: number;
};

export type ScheduledRunStatus = "started" | "skipped" | "waiting" | "failed";

export type ScheduledRun = {
	id: string;
	taskId: string;
	slot: string;
	status: ScheduledRunStatus;
	reason: string | null;
	/** The remote task's run id, once it was started. */
	runId: string | null;
	createdAt: string;
	updatedAt: string;
	trigger: ScheduledTrigger;
	/** What a webhook sent, kept only until the run is settled. Never shown. */
	triggerContext: string | null;
	/** How its cloud task ended, once it has. */
	outcome: RunOutcome | null;
	/** What its cloud task cost, once it ended. */
	costMicros: number | null;
	/** When it is to be tried again (it failed before its agent started). */
	retryAt: string | null;
	/** The merge request it was asked about (Slack runs). */
	mergeRequest: string | null;
	/** Where a Slack-asked run answers, and who asked. */
	slack: SlackRunContext | null;
	/** The chat its result was brought into, once one place did. */
	deliveredSessionId?: string | null;
};

/** What a place says about bringing a run's result into a chat: it is about
 * to (claim), it did (delivered, with the chat), or it could not (release). */
export type RunDelivery =
	| { kind: "claim"; place: string }
	| { kind: "delivered"; place: string; sessionId: string }
	| { kind: "release"; place: string };

export type RunDeliveryResult = {
	/** True when this place holds the delivery (or recorded its chat). */
	claimed: boolean;
	run: ScheduledRun;
};

/** What a Slack request starts. */
export type SlackRunRequest = {
	mergeRequest: string;
	/** The Slack event (or button press) and merge request: the same key
	 * twice is the same request. */
	requestKey: string;
	slack: SlackRunContext;
};

export type SlackRunResult =
	| { kind: "claimed"; claim: ScheduledClaim }
	/** A run of this task for this merge request is still going. */
	| { kind: "going"; run: ScheduledRun }
	/** This request already started a run. */
	| { kind: "duplicate"; run: ScheduledRun }
	/** The task is gone, paused, or not on demand. */
	| { kind: "gone" };

/** A task people may ask for in Slack, with what an unattended start needs. */
export type SlackAskTask = ScheduledTask & {
	ownerTeams: string[];
	ownerSeenAt: string;
};

/** A started run whose cloud task has not been seen to end. */
export type UnsettledRun = {
	tenantId: string;
	ownerUserId: string;
	ownerTeams: string[];
	run: ScheduledRun;
};

export type SettleResult = {
	/** False when another instance settled it first. */
	settled: boolean;
	/** The run will be tried again. */
	retry: boolean;
	/** The task was paused for failing too often. */
	paused: boolean;
	taskId?: string;
};

export type WebhookTask = ScheduledTask & {
	ownerTeams: string[];
	ownerSeenAt: string;
	webhookTokenHash: string;
};

export type ScheduledOwner = { userId: string; teams: string[] };

/** A moment the scheduler won and must now launch (or hold). */
export type ScheduledClaim = {
	task: ScheduledTask & { ownerTeams: string[]; ownerSeenAt: string };
	run: ScheduledRun;
};

export type ScheduledOutcome =
	| { status: "started"; runId: string }
	| { status: "waiting"; reason: string }
	| { status: "skipped"; reason: string }
	/** `retry`: it failed before the agent started (launch or infrastructure),
	 * so it is tried again once, unless it was itself a retry or a "Run now". */
	| { status: "failed"; reason: string; retry?: boolean };

export type WaitingRun = { task: ScheduledTask; run: ScheduledRun };

export interface ScheduledTaskStore {
	create(
		tenantId: string,
		owner: ScheduledOwner,
		fields: ScheduledTaskFields,
		now: Date,
	): Promise<ScheduledTask>;
	list(tenantId: string, userId: string): Promise<ScheduledTask[]>;
	get(
		tenantId: string,
		userId: string,
		id: string,
	): Promise<ScheduledTask | undefined>;
	update(
		tenantId: string,
		owner: ScheduledOwner,
		id: string,
		expectedVersion: number,
		fields: ScheduledTaskFields,
		now: Date,
	): Promise<ScheduledTask>;
	remove(
		tenantId: string,
		userId: string,
		id: string,
		now: Date,
	): Promise<boolean>;
	setEnabled(
		tenantId: string,
		owner: ScheduledOwner,
		id: string,
		enabled: boolean,
		now: Date,
	): Promise<ScheduledTask>;
	/** Remembers the owner's teams and that they were just seen. */
	touchOwner(tenantId: string, owner: ScheduledOwner, now: Date): Promise<void>;
	listRuns(
		tenantId: string,
		userId: string,
		taskId: string,
		limit: number,
		offset?: number,
	): Promise<ScheduledRun[] | undefined>;
	/** How many runs a task has had, for paging through them. */
	countRuns?(tenantId: string, taskId: string): Promise<number>;
	/** Starts a run now, whatever the schedule says. */
	runNow(
		tenantId: string,
		owner: ScheduledOwner,
		id: string,
		now: Date,
	): Promise<ScheduledClaim>;
	/** Takes every task that is due at `now`. Each due moment is won by exactly
	 * one caller, across instances: the moment's row is unique. */
	claimDue(now: Date, limit?: number): Promise<ScheduledClaim[]>;
	/** Settles a claimed run. Only a run still "waiting" can be settled. Says
	 * whether it failed for good (no retry to come) and whether that paused
	 * the task, so the owner can be told. */
	finishRun(
		tenantId: string,
		runRowId: string,
		outcome: ScheduledOutcome,
		now: Date,
	): Promise<FinishResult>;
	/** The remote run id of the task's newest started run. */
	latestStartedRunId(
		tenantId: string,
		taskId: string,
	): Promise<string | undefined>;
	/** The owner's runs that need their computer to start. */
	listWaiting(
		tenantId: string,
		userId: string,
		now: Date,
	): Promise<WaitingRun[]>;
	/** The owner's app started a waiting run with its own credentials. */
	markStarted(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
		remoteRunId: string,
		now: Date,
	): Promise<ScheduledRun>;
	/** Drops waiting runs that are a day old and old history. */
	tidy(now: Date): Promise<number>;
	/** Pauses a task on the service's own decision, once, with the reason the
	 * app shows. False when it was already paused or is gone. */
	pause(
		tenantId: string,
		taskId: string,
		reason: string,
		now: Date,
	): Promise<boolean>;
	/** Turns the task's webhook on (a new token's hash; any old one stops
	 * working) or off (null). */
	setWebhook(
		tenantId: string,
		userId: string,
		id: string,
		tokenHash: string | null,
		now: Date,
	): Promise<ScheduledTask>;
	/** The live task whose webhook token has this hash. */
	findByWebhook(tokenHash: string): Promise<WebhookTask | undefined>;
	/** Starts a webhook run, at most one a `minGapMs`. "too-soon" when one
	 * started within it; undefined when the webhook is gone. */
	webhookRun(
		tenantId: string,
		taskId: string,
		context: string | null,
		now: Date,
		minGapMs: number,
	): Promise<ScheduledClaim | "too-soon" | undefined>;
	/** One run of the owner's task. */
	getRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
	): Promise<ScheduledRun | undefined>;
	/** Stops a run on the scheduler's side: a waiting run is skipped with the
	 * reason "Stopped", and a planned retry is dropped. 404 when not theirs. */
	stopRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
		now: Date,
	): Promise<ScheduledRun>;
	/** Started runs, across tenants, whose cloud task has not been seen to end
	 * (started within SETTLE_WINDOW_MS). */
	listUnsettled(now: Date, limit?: number): Promise<UnsettledRun[]>;
	/** Records how a run's cloud task ended, once: plans the one retry of a run
	 * that ended before its agent started, and pauses a task whose agent failed
	 * FAILED_RUNS_BEFORE_PAUSE times in a row. */
	settleRun(
		tenantId: string,
		runRowId: string,
		outcome: RunOutcome,
		costMicros: number | null,
		now: Date,
	): Promise<SettleResult>;
	/** Takes the retries that are due; each becomes a new run (trigger
	 * "retry") of a task that is still enabled. */
	claimRetries(now: Date, limit?: number): Promise<ScheduledClaim[]>;
	/** Live, enabled, on-demand tasks people may ask for in Slack (every
	 * tenant's, or one tenant's). */
	listSlackAsk(tenantId?: string): Promise<SlackAskTask[]>;
	/** Starts a run asked for in Slack: one per merge request of a task at a
	 * time (`over`: run rows the caller saw had ended, which no longer count),
	 * and one per request key. */
	slackRun(
		tenantId: string,
		taskId: string,
		request: SlackRunRequest,
		now: Date,
		over?: string[],
	): Promise<SlackRunResult>;
	/** Marks a Slack run as answered in its thread; false when it already
	 * was (another instance got there first). */
	markSlackReplied(
		tenantId: string,
		runRowId: string,
		now: Date,
	): Promise<boolean>;
	/** One delivery of a run's result across every place: the first place to
	 * claim it holds it (the same place may claim again), a claim with no chat
	 * older than DELIVERY_CLAIM_MS may be taken over, the first chat recorded
	 * is kept, and a place releases a claim it could not deliver. Undefined
	 * when the run is not the owner's. */
	deliverRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
		delivery: RunDelivery,
		now: Date,
	): Promise<RunDeliveryResult | undefined>;
}

// ---- Schedule maths shared by both stores ----------------------------------

export type DuePlan =
	| { error: true; retryAt: Date }
	| {
			error?: false;
			/** The moment to start, or none when nothing is due after all. */
			slot?: Date;
			expired: boolean;
			/** Earlier moments passed over, newest last, at most a few. */
			missed: Date[];
			next: Date;
	  };

/** What is due for a task at `now`, after everything up to `handledThrough`
 * is dealt with. Never throws: a schedule that cannot be worked out is tried
 * again in an hour rather than hot-looping the scan. */
export function planDue(
	schedule: Schedule,
	handledThrough: Date,
	now: Date,
): DuePlan {
	try {
		const due = dueRun(schedule, handledThrough, now);
		if (!due)
			return { expired: false, missed: [], next: nextRun(schedule, now) };
		const missed: Date[] = [];
		let cursor = handledThrough;
		for (let guard = 0; guard < 1000; guard++) {
			const next = nextRun(schedule, cursor);
			if (next.getTime() >= due.slot.getTime()) break;
			missed.push(next);
			cursor = next;
		}
		return {
			slot: due.slot,
			expired: due.expired,
			missed: missed.slice(-MAX_RECORDED_MISSES),
			next: nextRun(schedule, due.slot),
		};
	} catch {
		return { error: true, retryAt: new Date(now.getTime() + 3_600_000) };
	}
}

const sameSchedule = (a: Schedule, b: Schedule) =>
	JSON.stringify(a) === JSON.stringify(b);

/** A due moment started on time is "schedule"; one started well after it was
 * due (the service was down or behind) is "catch-up". */
export const triggerFor = (slot: Date, now: Date): ScheduledTrigger =>
	now.getTime() - slot.getTime() > CATCH_UP_AFTER_MS ? "catch-up" : "schedule";

const iso = (value: unknown): string =>
	value instanceof Date ? value.toISOString() : String(value);

// ---- PostgreSQL ------------------------------------------------------------

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

const TASK_COLUMNS = `tenant_id,id,owner_user_id,name,prompt,repository,base_ref,model_id,
  profile,permissions,schedule,enabled,next_run_at,handled_through,owner_teams,
  owner_seen_at,created_at,updated_at,version,bundle_id,empty_workspace,effort,
  spend_cap_usd,webhook_filter,webhook_token_hash,paused_reason,on_demand,slack_ask`;
const RUN_COLUMNS =
	"id,task_id,slot,status,reason,run_id,created_at,updated_at,trigger,trigger_context,outcome,cost_micros,retry_at,merge_request,slack_context,delivered_session_id";
/** The task's columns, each prefixed with a table alias. */
const prefixed = (columns: string, alias: string) =>
	columns
		.split(",")
		.map((column) => `${alias}.${column.trim()}`)
		.join(",");
/** What a task's ended runs cost in the last 30 days; `table` is how the
 * scheduled_tasks row is named in the query. */
const costColumn = (table: string, name: string, days?: number) =>
	`(SELECT COALESCE(sum(cr.cost_micros),0) FROM scheduled_task_runs cr
	   WHERE cr.tenant_id=${table}.tenant_id AND cr.task_id=${table}.id${
				days ? ` AND cr.created_at > now() - interval '${days} days'` : ""
			}) AS ${name}`;
const TASK_SELECT = `${TASK_COLUMNS},${costColumn("scheduled_tasks", "cost_micros_30d", 30)},${costColumn("scheduled_tasks", "cost_micros_7d", 7)},${costColumn("scheduled_tasks", "cost_micros_all")}`;

function taskOf(row: Record<string, unknown>): ScheduledTask {
	const task: ScheduledTask = {
		tenantId: String(row.tenant_id),
		id: String(row.id),
		ownerUserId: String(row.owner_user_id),
		name: String(row.name),
		prompt: String(row.prompt),
		repository: row.repository === null ? null : String(row.repository),
		bundleId: row.bundle_id ? String(row.bundle_id) : null,
		emptyWorkspace: Boolean(row.empty_workspace),
		baseRef: String(row.base_ref),
		modelId: row.model_id === null ? null : String(row.model_id),
		effort: (SCHEDULED_EFFORTS as readonly unknown[]).includes(row.effort)
			? (row.effort as ScheduledEffort)
			: null,
		profile: String(row.profile),
		permissions: row.permissions === "trusted" ? "trusted" : "read-only",
		schedule: row.schedule as Schedule,
		enabled: Boolean(row.enabled),
		nextRunAt: row.next_run_at ? iso(row.next_run_at) : null,
		handledThrough: iso(row.handled_through),
		createdAt: iso(row.created_at),
		updatedAt: iso(row.updated_at),
		version: Number(row.version),
		spendCapUsd:
			row.spend_cap_usd === null || row.spend_cap_usd === undefined
				? null
				: Number(row.spend_cap_usd),
		webhookFilter:
			row.webhook_filter === "gitlab-merge-request-opened"
				? "gitlab-merge-request-opened"
				: "any",
		webhook: Boolean(row.webhook_token_hash),
		pausedReason:
			row.paused_reason === null || row.paused_reason === undefined
				? null
				: String(row.paused_reason),
		onDemand: Boolean(row.on_demand),
		slackAsk: slackAskOf(row.slack_ask),
	};
	if (row.cost_micros_30d !== undefined && row.cost_micros_30d !== null)
		task.costMicros30d = Number(row.cost_micros_30d);
	if (row.cost_micros_7d !== undefined && row.cost_micros_7d !== null)
		task.costMicros7d = Number(row.cost_micros_7d);
	if (row.cost_micros_all !== undefined && row.cost_micros_all !== null)
		task.costMicrosAll = Number(row.cost_micros_all);
	return task;
}

const nullableString = (value: unknown) =>
	value === null || value === undefined ? null : String(value);

function runOf(row: Record<string, unknown>): ScheduledRun {
	return {
		id: String(row.id),
		taskId: String(row.task_id),
		slot: iso(row.slot),
		status: row.status as ScheduledRunStatus,
		reason: nullableString(row.reason),
		runId: nullableString(row.run_id),
		createdAt: iso(row.created_at),
		updatedAt: iso(row.updated_at),
		trigger: (SCHEDULED_TRIGGERS as readonly unknown[]).includes(row.trigger)
			? (row.trigger as ScheduledTrigger)
			: "schedule",
		triggerContext: nullableString(row.trigger_context),
		outcome: (RUN_OUTCOMES as readonly unknown[]).includes(row.outcome)
			? (row.outcome as RunOutcome)
			: null,
		costMicros:
			row.cost_micros === null || row.cost_micros === undefined
				? null
				: Number(row.cost_micros),
		retryAt: row.retry_at ? iso(row.retry_at) : null,
		mergeRequest: nullableString(row.merge_request),
		slack: slackContextOf(row.slack_context),
		deliveredSessionId: nullableString(row.delivered_session_id),
	};
}

/** A run row read with a task's columns beside it (`r_` prefixed). */
const RUN_AS = (alias: string) =>
	RUN_COLUMNS.split(",")
		.map((column) => `${alias}.${column} AS r_${column}`)
		.join(",");
const runFromPrefixed = (row: Record<string, unknown>) =>
	runOf(
		Object.fromEntries(
			RUN_COLUMNS.split(",").map((column) => [column, row[`r_${column}`]]),
		),
	);

export class PostgresScheduledTasks implements ScheduledTaskStore {
	constructor(private readonly pool: pg.Pool) {}

	async touchOwner(
		tenantId: string,
		owner: ScheduledOwner,
		now: Date,
	): Promise<void> {
		await touch(this.pool, tenantId, owner, now);
	}

	async create(
		tenantId: string,
		owner: ScheduledOwner,
		fields: ScheduledTaskFields,
		now: Date,
	): Promise<ScheduledTask> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[tenantId],
			);
			// One creator at a time per person, so the limit cannot be passed
			// by two requests that each saw room.
			await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
				`scheduled-tasks:${tenantId}:${owner.userId}`,
			]);
			const count = Number(
				(
					await client.query(
						`SELECT count(*) AS n FROM scheduled_tasks
						  WHERE tenant_id=$1 AND owner_user_id=$2 AND deleted_at IS NULL`,
						[tenantId, owner.userId],
					)
				).rows[0]?.n ?? 0,
			);
			if (count >= MAX_SCHEDULED_TASKS_PER_USER)
				throw new StoreError(
					409,
					`you already have ${count} scheduled tasks (the limit is ${MAX_SCHEDULED_TASKS_PER_USER}); delete one first`,
				);
			const row = (
				await client.query(
					`INSERT INTO scheduled_tasks
					   (tenant_id,id,owner_user_id,name,prompt,repository,base_ref,model_id,
					    profile,permissions,schedule,enabled,next_run_at,handled_through,
					    owner_teams,owner_seen_at,created_at,updated_at,bundle_id,empty_workspace,
					    effort,spend_cap_usd,webhook_filter,on_demand,slack_ask)
					 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true,$12,$13,$14,$13,$13,$13,$15,$16,
					        $17,$18,$19,$20,$21)
					 RETURNING ${TASK_COLUMNS}`,
					[
						tenantId,
						randomUUID(),
						owner.userId,
						fields.name,
						fields.prompt,
						fields.repository,
						fields.baseRef,
						fields.modelId,
						fields.profile,
						fields.permissions,
						JSON.stringify(fields.schedule),
						nextFor(fields, now),
						now,
						JSON.stringify(owner.teams),
						fields.bundleId,
						fields.emptyWorkspace,
						fields.effort,
						fields.spendCapUsd,
						fields.webhookFilter,
						fields.onDemand === true,
						fields.slackAsk ? JSON.stringify(fields.slackAsk) : null,
					],
				)
			).rows[0];
			await client.query("COMMIT");
			return {
				...taskOf(row),
				costMicros30d: 0,
				costMicros7d: 0,
				costMicrosAll: 0,
			};
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async list(tenantId: string, userId: string): Promise<ScheduledTask[]> {
		const rows = (
			await this.pool.query(
				`SELECT ${TASK_SELECT} FROM scheduled_tasks
				  WHERE tenant_id=$1 AND owner_user_id=$2 AND deleted_at IS NULL
				  ORDER BY created_at, id`,
				[tenantId, userId],
			)
		).rows;
		return rows.map(taskOf);
	}

	async get(
		tenantId: string,
		userId: string,
		id: string,
	): Promise<ScheduledTask | undefined> {
		const row = (
			await this.pool.query(
				`SELECT ${TASK_SELECT} FROM scheduled_tasks
				  WHERE tenant_id=$1 AND owner_user_id=$2 AND id=$3 AND deleted_at IS NULL`,
				[tenantId, userId, id],
			)
		).rows[0];
		return row ? taskOf(row) : undefined;
	}

	/** Locks the owner's live task, or answers 404. */
	private async lockOwn(
		client: pg.PoolClient,
		tenantId: string,
		userId: string,
		id: string,
	): Promise<ScheduledTask> {
		const row = (
			await client.query(
				`SELECT ${TASK_COLUMNS} FROM scheduled_tasks
				  WHERE tenant_id=$1 AND owner_user_id=$2 AND id=$3 AND deleted_at IS NULL
				  FOR UPDATE`,
				[tenantId, userId, id],
			)
		).rows[0];
		if (!row) throw new StoreError(404, "scheduled task not found");
		return taskOf(row);
	}

	async update(
		tenantId: string,
		owner: ScheduledOwner,
		id: string,
		expectedVersion: number,
		fields: ScheduledTaskFields,
		now: Date,
	): Promise<ScheduledTask> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const current = await this.lockOwn(client, tenantId, owner.userId, id);
			if (current.version !== expectedVersion)
				throw new StoreError(
					409,
					"this task was changed somewhere else; reload it and try again",
				);
			const rescheduled =
				!sameSchedule(current.schedule, fields.schedule) ||
				current.onDemand !== (fields.onDemand === true);
			const row = (
				await client.query(
					`UPDATE scheduled_tasks SET
					    name=$4,prompt=$5,repository=$6,base_ref=$7,model_id=$8,profile=$9,
					    permissions=$10,schedule=$11,
					    handled_through=CASE WHEN $12 THEN $15::timestamptz ELSE handled_through END,
					    next_run_at=CASE WHEN NOT enabled OR $21 THEN NULL
					                     WHEN $12 THEN $13::timestamptz ELSE next_run_at END,
					    owner_teams=$14,owner_seen_at=$15,updated_at=$15,version=version+1,
					    bundle_id=$16,empty_workspace=$17,effort=$18,spend_cap_usd=$19,
					    webhook_filter=$20,on_demand=$21,slack_ask=$22
					  WHERE tenant_id=$1 AND owner_user_id=$2 AND id=$3
					  RETURNING ${TASK_SELECT}`,
					[
						tenantId,
						owner.userId,
						id,
						fields.name,
						fields.prompt,
						fields.repository,
						fields.baseRef,
						fields.modelId,
						fields.profile,
						fields.permissions,
						JSON.stringify(fields.schedule),
						rescheduled,
						nextFor(fields, now),
						JSON.stringify(owner.teams),
						now,
						fields.bundleId,
						fields.emptyWorkspace,
						fields.effort,
						fields.spendCapUsd,
						fields.webhookFilter,
						fields.onDemand === true,
						fields.slackAsk ? JSON.stringify(fields.slackAsk) : null,
					],
				)
			).rows[0];
			await client.query("COMMIT");
			return taskOf(row);
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async remove(
		tenantId: string,
		userId: string,
		id: string,
		now: Date,
	): Promise<boolean> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const done = await client.query(
				`UPDATE scheduled_tasks SET deleted_at=$4,enabled=false,next_run_at=NULL,
				        webhook_token_hash=NULL,updated_at=$4,version=version+1
				  WHERE tenant_id=$1 AND owner_user_id=$2 AND id=$3 AND deleted_at IS NULL`,
				[tenantId, userId, id, now],
			);
			if (done.rowCount)
				await client.query(
					`UPDATE scheduled_task_runs SET status='skipped',reason='the task was deleted',updated_at=$3
					  WHERE tenant_id=$1 AND task_id=$2 AND status='waiting'`,
					[tenantId, id, now],
				);
			await client.query("COMMIT");
			return Boolean(done.rowCount);
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async setEnabled(
		tenantId: string,
		owner: ScheduledOwner,
		id: string,
		enabled: boolean,
		now: Date,
	): Promise<ScheduledTask> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const current = await this.lockOwn(client, tenantId, owner.userId, id);
			if (current.enabled === enabled) {
				await client.query("COMMIT");
				return current;
			}
			// Resuming starts from now: the paused time is not a backlog, and
			// whatever paused it by itself is forgotten.
			const row = (
				await client.query(
					`UPDATE scheduled_tasks SET enabled=$4,
					    handled_through=CASE WHEN $4 THEN $5::timestamptz ELSE handled_through END,
					    next_run_at=CASE WHEN $4 THEN $6::timestamptz ELSE NULL END,
					    owner_teams=$7,owner_seen_at=$5,updated_at=$5,version=version+1,
					    paused_reason=NULL,failed_streak=0
					  WHERE tenant_id=$1 AND owner_user_id=$2 AND id=$3
					  RETURNING ${TASK_SELECT}`,
					[
						tenantId,
						owner.userId,
						id,
						enabled,
						now,
						nextFor(current, now),
						JSON.stringify(owner.teams),
					],
				)
			).rows[0];
			await client.query("COMMIT");
			return taskOf(row);
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async listRuns(
		tenantId: string,
		userId: string,
		taskId: string,
		limit: number,
		offset = 0,
	): Promise<ScheduledRun[] | undefined> {
		if (!(await this.get(tenantId, userId, taskId))) return undefined;
		const rows = (
			await this.pool.query(
				`SELECT ${RUN_COLUMNS} FROM scheduled_task_runs
				  WHERE tenant_id=$1 AND task_id=$2
				  ORDER BY slot DESC LIMIT $3 OFFSET $4`,
				[tenantId, taskId, limit, offset],
			)
		).rows;
		return rows.map(runOf);
	}

	async countRuns(tenantId: string, taskId: string): Promise<number> {
		const row = (
			await this.pool.query(
				"SELECT count(*)::int AS n FROM scheduled_task_runs WHERE tenant_id=$1 AND task_id=$2",
				[tenantId, taskId],
			)
		).rows[0];
		return Number(row?.n ?? 0);
	}

	async runNow(
		tenantId: string,
		owner: ScheduledOwner,
		id: string,
		now: Date,
	): Promise<ScheduledClaim> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const task = await this.lockOwn(client, tenantId, owner.userId, id);
			await touch(client, tenantId, owner, now);
			const row = (
				await client.query(
					`INSERT INTO scheduled_task_runs
					   (tenant_id,id,task_id,slot,status,reason,created_at,updated_at,trigger)
					 VALUES($1,$2,$3,$4,'waiting',$5,$4,$4,'manual')
					 ON CONFLICT (tenant_id,task_id,slot) DO NOTHING
					 RETURNING ${RUN_COLUMNS}`,
					[tenantId, randomUUID(), id, now, REASON_STARTING],
				)
			).rows[0];
			if (!row)
				throw new StoreError(
					409,
					"this task was only just started; wait a moment",
				);
			await client.query("COMMIT");
			return {
				task: {
					...task,
					ownerTeams: owner.teams,
					ownerSeenAt: now.toISOString(),
				},
				run: runOf(row),
			};
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async claimDue(now: Date, limit = 25): Promise<ScheduledClaim[]> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const due = (
				await client.query(
					`SELECT ${TASK_COLUMNS} FROM scheduled_tasks
					  WHERE deleted_at IS NULL AND enabled AND next_run_at IS NOT NULL
					    AND NOT on_demand AND next_run_at <= $1
					  ORDER BY next_run_at
					  FOR UPDATE SKIP LOCKED LIMIT $2`,
					[now, limit],
				)
			).rows;
			const claims: ScheduledClaim[] = [];
			for (const row of due) {
				const task = taskOf(row);
				const plan = planDue(task.schedule, new Date(task.handledThrough), now);
				if (plan.error) {
					await client.query(
						`UPDATE scheduled_tasks SET next_run_at=$3 WHERE tenant_id=$1 AND id=$2`,
						[task.tenantId, task.id, plan.retryAt],
					);
					continue;
				}
				for (const slot of plan.missed)
					await insertSkipped(client, task, slot, REASON_MISSED, now);
				let run: ScheduledRun | undefined;
				if (plan.slot && plan.expired) {
					await insertSkipped(client, task, plan.slot, REASON_MISSED, now);
				} else if (plan.slot) {
					const inserted = (
						await client.query(
							`INSERT INTO scheduled_task_runs
							   (tenant_id,id,task_id,slot,status,reason,created_at,updated_at,trigger)
							 VALUES($1,$2,$3,$4,'waiting',$5,$6,$6,$7)
							 ON CONFLICT (tenant_id,task_id,slot) DO NOTHING
							 RETURNING ${RUN_COLUMNS}`,
							[
								task.tenantId,
								randomUUID(),
								task.id,
								plan.slot,
								REASON_STARTING,
								now,
								triggerFor(plan.slot, now),
							],
						)
					).rows[0];
					if (inserted) run = runOf(inserted);
				}
				await client.query(
					`UPDATE scheduled_tasks SET handled_through=$3,next_run_at=$4
					  WHERE tenant_id=$1 AND id=$2`,
					[task.tenantId, task.id, now, plan.next],
				);
				if (run)
					claims.push({
						task: {
							...task,
							ownerTeams: arrayOfStrings(row.owner_teams),
							ownerSeenAt: iso(row.owner_seen_at),
						},
						run,
					});
			}
			await client.query("COMMIT");
			return claims;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async finishRun(
		tenantId: string,
		runRowId: string,
		outcome: ScheduledOutcome,
		now: Date,
	): Promise<FinishResult> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			// A failure before the agent started is tried again once; what a
			// webhook sent is kept while the run may still need it.
			const retryAt =
				outcome.status === "failed" && outcome.retry
					? new Date(now.getTime() + RETRY_DELAY_MS)
					: null;
			const row = (
				await client.query(
					`UPDATE scheduled_task_runs SET status=$3,reason=$4,run_id=$5,updated_at=$6,
					    retry_at=CASE WHEN trigger IN ${NO_RETRY_SQL} THEN NULL ELSE $7::timestamptz END,
					    trigger_context=CASE
					      WHEN $3 IN ('started','waiting') THEN trigger_context
					      WHEN $7::timestamptz IS NOT NULL AND trigger NOT IN ${NO_RETRY_SQL}
					        THEN trigger_context
					      ELSE NULL END
					  WHERE tenant_id=$1 AND id=$2 AND status='waiting'
					  RETURNING task_id,slot,trigger,retry_at`,
					[
						tenantId,
						runRowId,
						outcome.status,
						outcome.status === "started" ? null : outcome.reason,
						outcome.status === "started" ? outcome.runId : null,
						now,
						retryAt,
					],
				)
			).rows[0];
			// Only the newest run waits for the computer: the older ones are
			// what it replaces, not a queue to work through.
			// Slack runs are each about their own merge request: none replaces
			// another, and none is replaced.
			if (row && outcome.status === "waiting" && row.trigger !== "slack")
				await client.query(
					`UPDATE scheduled_task_runs SET status='skipped',
					        reason='a newer run took its place',updated_at=$5
					  WHERE tenant_id=$1 AND task_id=$2 AND status='waiting'
					    AND slot < $3 AND id <> $4 AND trigger <> 'slack'`,
					[tenantId, row.task_id, row.slot, runRowId, now],
				);
			// A run that could not start and will not be tried again (a sign-in
			// that must be done again, a refused request) counts as a failure:
			// otherwise a task keeps failing every time it is due.
			const failed = Boolean(
				row && outcome.status === "failed" && !row.retry_at,
			);
			const paused =
				failed &&
				(await this.countFailure(client, tenantId, String(row.task_id), now));
			await client.query("COMMIT");
			return { failed, paused };
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async latestStartedRunId(
		tenantId: string,
		taskId: string,
	): Promise<string | undefined> {
		const row = (
			await this.pool.query(
				`SELECT run_id FROM scheduled_task_runs
				  WHERE tenant_id=$1 AND task_id=$2 AND status='started' AND run_id IS NOT NULL
				    AND trigger <> 'slack'
				  ORDER BY slot DESC LIMIT 1`,
				[tenantId, taskId],
			)
		).rows[0];
		return row ? String(row.run_id) : undefined;
	}

	async listWaiting(
		tenantId: string,
		userId: string,
		now: Date,
	): Promise<WaitingRun[]> {
		const rows = (
			await this.pool.query(
				`SELECT ${prefixed(TASK_COLUMNS, "t")},${RUN_AS("r")}
				   FROM scheduled_task_runs r
				   JOIN scheduled_tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id
				  WHERE r.tenant_id=$1 AND t.owner_user_id=$2 AND t.deleted_at IS NULL
				    AND r.status='waiting' AND r.created_at > $3::timestamptz - $4 * interval '1 millisecond'
				    AND (r.reason IS DISTINCT FROM $5 OR r.updated_at < $3::timestamptz - $6 * interval '1 millisecond')
				  ORDER BY r.slot`,
				[
					tenantId,
					userId,
					now,
					WAITING_EXPIRES_MS,
					REASON_STARTING,
					STARTING_GRACE_MS,
				],
			)
		).rows;
		return rows.map((row) => ({
			task: taskOf(row),
			run: runFromPrefixed(row),
		}));
	}

	async markStarted(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
		remoteRunId: string,
		now: Date,
	): Promise<ScheduledRun> {
		const row = (
			await this.pool.query(
				`UPDATE scheduled_task_runs r SET status='started',reason=NULL,run_id=$5,updated_at=$6
				  WHERE r.tenant_id=$1 AND r.id=$3 AND r.task_id=$4 AND r.status='waiting'
				    AND EXISTS (SELECT 1 FROM scheduled_tasks t
				                 WHERE t.tenant_id=r.tenant_id AND t.id=r.task_id
				                   AND t.owner_user_id=$2 AND t.deleted_at IS NULL)
				  RETURNING ${RUN_COLUMNS.split(",")
						.map((column) => `r.${column}`)
						.join(",")}`,
				[tenantId, userId, runRowId, taskId, remoteRunId, now],
			)
		).rows[0];
		if (row) return runOf(row);
		const exists = (
			await this.pool.query(
				`SELECT r.status FROM scheduled_task_runs r
				   JOIN scheduled_tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id
				  WHERE r.tenant_id=$1 AND r.id=$3 AND r.task_id=$4
				    AND t.owner_user_id=$2 AND t.deleted_at IS NULL`,
				[tenantId, userId, runRowId, taskId],
			)
		).rows[0];
		if (!exists) throw new StoreError(404, "run not found");
		throw new StoreError(
			409,
			"this run is no longer waiting for your computer",
		);
	}

	async tidy(now: Date): Promise<number> {
		const expired = await this.pool.query(
			`UPDATE scheduled_task_runs SET status='skipped',
			        reason='not started within a day: it needed your computer',updated_at=$1
			  WHERE status='waiting' AND created_at <= $1::timestamptz - $2 * interval '1 millisecond'`,
			[now, WAITING_EXPIRES_MS],
		);
		await this.pool.query(
			`DELETE FROM scheduled_task_runs
			  WHERE status <> 'waiting' AND created_at <= $1::timestamptz - $2 * interval '1 millisecond'`,
			[now, RUN_HISTORY_MS],
		);
		// What a webhook sent is not kept past the time a run is watched.
		await this.pool.query(
			`UPDATE scheduled_task_runs SET trigger_context=NULL
			  WHERE trigger_context IS NOT NULL AND retry_at IS NULL
			    AND created_at <= $1::timestamptz - $2 * interval '1 millisecond'`,
			[now, SETTLE_WINDOW_MS],
		);
		return expired.rowCount ?? 0;
	}

	async pause(
		tenantId: string,
		taskId: string,
		reason: string,
		now: Date,
	): Promise<boolean> {
		const done = await this.pool.query(
			`UPDATE scheduled_tasks SET enabled=false,next_run_at=NULL,paused_reason=$3,
			        failed_streak=0,updated_at=$4,version=version+1
			  WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL AND enabled`,
			[tenantId, taskId, reason, now],
		);
		return Boolean(done.rowCount);
	}

	async setWebhook(
		tenantId: string,
		userId: string,
		id: string,
		tokenHash: string | null,
		now: Date,
	): Promise<ScheduledTask> {
		const row = (
			await this.pool.query(
				`UPDATE scheduled_tasks SET webhook_token_hash=$4,updated_at=$5,version=version+1
				  WHERE tenant_id=$1 AND owner_user_id=$2 AND id=$3 AND deleted_at IS NULL
				  RETURNING ${TASK_SELECT}`,
				[tenantId, userId, id, tokenHash, now],
			)
		).rows[0];
		if (!row) throw new StoreError(404, "scheduled task not found");
		return taskOf(row);
	}

	async findByWebhook(tokenHash: string): Promise<WebhookTask | undefined> {
		const row = (
			await this.pool.query(
				`SELECT ${TASK_COLUMNS} FROM scheduled_tasks
				  WHERE webhook_token_hash=$1 AND deleted_at IS NULL`,
				[tokenHash],
			)
		).rows[0];
		if (!row) return undefined;
		return {
			...taskOf(row),
			ownerTeams: arrayOfStrings(row.owner_teams),
			ownerSeenAt: iso(row.owner_seen_at),
			webhookTokenHash: String(row.webhook_token_hash),
		};
	}

	async webhookRun(
		tenantId: string,
		taskId: string,
		context: string | null,
		now: Date,
		minGapMs: number,
	): Promise<ScheduledClaim | "too-soon" | undefined> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const row = (
				await client.query(
					`SELECT ${TASK_COLUMNS},webhook_last_at FROM scheduled_tasks
					  WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL
					    AND webhook_token_hash IS NOT NULL
					  FOR UPDATE`,
					[tenantId, taskId],
				)
			).rows[0];
			if (!row) {
				await client.query("COMMIT");
				return undefined;
			}
			if (
				row.webhook_last_at &&
				now.getTime() - new Date(row.webhook_last_at).getTime() < minGapMs
			) {
				await client.query("COMMIT");
				return "too-soon";
			}
			await client.query(
				"UPDATE scheduled_tasks SET webhook_last_at=$3 WHERE tenant_id=$1 AND id=$2",
				[tenantId, taskId, now],
			);
			const inserted = (
				await client.query(
					`INSERT INTO scheduled_task_runs
					   (tenant_id,id,task_id,slot,status,reason,created_at,updated_at,trigger,trigger_context)
					 VALUES($1,$2,$3,$4,'waiting',$5,$4,$4,'webhook',$6)
					 ON CONFLICT (tenant_id,task_id,slot) DO NOTHING
					 RETURNING ${RUN_COLUMNS}`,
					[tenantId, randomUUID(), taskId, now, REASON_STARTING, context],
				)
			).rows[0];
			await client.query("COMMIT");
			if (!inserted) return "too-soon";
			return {
				task: {
					...taskOf(row),
					ownerTeams: arrayOfStrings(row.owner_teams),
					ownerSeenAt: iso(row.owner_seen_at),
				},
				run: runOf(inserted),
			};
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async getRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
	): Promise<ScheduledRun | undefined> {
		const row = (
			await this.pool.query(
				`SELECT ${prefixed(RUN_COLUMNS, "r")} FROM scheduled_task_runs r
				   JOIN scheduled_tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id
				  WHERE r.tenant_id=$1 AND r.id=$3 AND r.task_id=$4
				    AND t.owner_user_id=$2 AND t.deleted_at IS NULL`,
				[tenantId, userId, runRowId, taskId],
			)
		).rows[0];
		return row ? runOf(row) : undefined;
	}

	async stopRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
		now: Date,
	): Promise<ScheduledRun> {
		const row = (
			await this.pool.query(
				`UPDATE scheduled_task_runs r SET
				    status=CASE WHEN r.status='waiting' THEN 'skipped' ELSE r.status END,
				    reason=CASE WHEN r.status='waiting' THEN $5 ELSE r.reason END,
				    retry_at=NULL,
				    trigger_context=CASE WHEN r.status='started' THEN r.trigger_context ELSE NULL END,
				    updated_at=$6
				  WHERE r.tenant_id=$1 AND r.id=$3 AND r.task_id=$4
				    AND EXISTS (SELECT 1 FROM scheduled_tasks t
				                 WHERE t.tenant_id=r.tenant_id AND t.id=r.task_id
				                   AND t.owner_user_id=$2 AND t.deleted_at IS NULL)
				  RETURNING ${prefixed(RUN_COLUMNS, "r")}`,
				[tenantId, userId, runRowId, taskId, REASON_STOPPED, now],
			)
		).rows[0];
		if (!row) throw new StoreError(404, "run not found");
		return runOf(row);
	}

	async listUnsettled(now: Date, limit = 200): Promise<UnsettledRun[]> {
		const rows = (
			await this.pool.query(
				`SELECT r.tenant_id AS tenant,t.owner_user_id,t.owner_teams,${RUN_AS("r")}
				   FROM scheduled_task_runs r
				   JOIN scheduled_tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id
				  WHERE r.status='started' AND r.outcome IS NULL AND r.run_id IS NOT NULL
				    AND r.created_at > $1::timestamptz - $2 * interval '1 millisecond'
				  ORDER BY r.created_at LIMIT $3`,
				[now, SETTLE_WINDOW_MS, limit],
			)
		).rows;
		return rows.map((row) => ({
			tenantId: String(row.tenant),
			ownerUserId: String(row.owner_user_id),
			ownerTeams: arrayOfStrings(row.owner_teams),
			run: runFromPrefixed(row),
		}));
	}

	/** One more failure in a row; the task pauses at FAILED_RUNS_BEFORE_PAUSE.
	 * True when this paused it. */
	private async countFailure(
		client: pg.PoolClient,
		tenantId: string,
		taskId: string,
		now: Date,
	): Promise<boolean> {
		const streak = (
			await client.query(
				`UPDATE scheduled_tasks SET failed_streak=failed_streak+1
				  WHERE tenant_id=$1 AND id=$2
				  RETURNING failed_streak,enabled,deleted_at`,
				[tenantId, taskId],
			)
		).rows[0];
		if (
			!streak ||
			Number(streak.failed_streak) < FAILED_RUNS_BEFORE_PAUSE ||
			!streak.enabled ||
			streak.deleted_at
		)
			return false;
		await client.query(
			`UPDATE scheduled_tasks SET enabled=false,next_run_at=NULL,paused_reason=$3,
			        failed_streak=0,updated_at=$4,version=version+1
			  WHERE tenant_id=$1 AND id=$2`,
			[tenantId, taskId, REASON_FAILED_STREAK, now],
		);
		return true;
	}

	async settleRun(
		tenantId: string,
		runRowId: string,
		outcome: RunOutcome,
		costMicros: number | null,
		now: Date,
	): Promise<SettleResult> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const retryAt =
				outcome === "startup-failed"
					? new Date(now.getTime() + RETRY_DELAY_MS)
					: null;
			const row = (
				await client.query(
					`UPDATE scheduled_task_runs SET outcome=$3,cost_micros=$4,updated_at=$5,
					    retry_at=CASE WHEN trigger IN ${NO_RETRY_SQL} THEN NULL ELSE $6::timestamptz END,
					    trigger_context=CASE
					      WHEN $6::timestamptz IS NOT NULL AND trigger NOT IN ${NO_RETRY_SQL}
					        THEN trigger_context ELSE NULL END
					  WHERE tenant_id=$1 AND id=$2 AND outcome IS NULL
					  RETURNING task_id,retry_at`,
					[tenantId, runRowId, outcome, costMicros, now, retryAt],
				)
			).rows[0];
			if (!row) {
				await client.query("COMMIT");
				return { settled: false, retry: false, paused: false };
			}
			const taskId = String(row.task_id);
			let paused = false;
			if (outcome === "failed")
				paused = await this.countFailure(client, tenantId, taskId, now);
			else if (outcome === "completed")
				await client.query(
					"UPDATE scheduled_tasks SET failed_streak=0 WHERE tenant_id=$1 AND id=$2",
					[tenantId, taskId],
				);
			await client.query("COMMIT");
			return { settled: true, retry: Boolean(row.retry_at), paused, taskId };
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async claimRetries(now: Date, limit = 25): Promise<ScheduledClaim[]> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const due = (
				await client.query(
					`SELECT ${prefixed(TASK_COLUMNS, "t")},t.deleted_at AS task_deleted_at,${RUN_AS("r")}
					   FROM scheduled_task_runs r
					   JOIN scheduled_tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id
					  WHERE r.retry_at IS NOT NULL AND r.retry_at <= $1
					  ORDER BY r.retry_at
					  FOR UPDATE OF r SKIP LOCKED LIMIT $2`,
					[now, limit],
				)
			).rows;
			const claims: ScheduledClaim[] = [];
			for (const row of due) {
				const task = taskOf(row);
				const failed = runFromPrefixed(row);
				await client.query(
					`UPDATE scheduled_task_runs SET retry_at=NULL,trigger_context=NULL
					  WHERE tenant_id=$1 AND id=$2`,
					[task.tenantId, failed.id],
				);
				if (!task.enabled || row.task_deleted_at) continue;
				const inserted = (
					await client.query(
						`INSERT INTO scheduled_task_runs
						   (tenant_id,id,task_id,slot,status,reason,created_at,updated_at,trigger,trigger_context)
						 VALUES($1,$2,$3,$4,'waiting',$5,$4,$4,'retry',$6)
						 ON CONFLICT (tenant_id,task_id,slot) DO NOTHING
						 RETURNING ${RUN_COLUMNS}`,
						[
							task.tenantId,
							randomUUID(),
							task.id,
							now,
							REASON_STARTING,
							failed.triggerContext,
						],
					)
				).rows[0];
				if (inserted)
					claims.push({
						task: {
							...task,
							ownerTeams: arrayOfStrings(row.owner_teams),
							ownerSeenAt: iso(row.owner_seen_at),
						},
						run: runOf(inserted),
					});
			}
			await client.query("COMMIT");
			return claims;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async listSlackAsk(tenantId?: string): Promise<SlackAskTask[]> {
		const rows = (
			await this.pool.query(
				`SELECT ${TASK_COLUMNS} FROM scheduled_tasks
				  WHERE deleted_at IS NULL AND enabled AND on_demand
				    AND slack_ask IS NOT NULL AND (slack_ask->>'enabled')::boolean
				    AND ($1::text IS NULL OR tenant_id=$1)
				  ORDER BY created_at, id LIMIT 500`,
				[tenantId ?? null],
			)
		).rows;
		return rows.map((row) => ({
			...taskOf(row),
			ownerTeams: arrayOfStrings(row.owner_teams),
			ownerSeenAt: iso(row.owner_seen_at),
		}));
	}

	async slackRun(
		tenantId: string,
		taskId: string,
		request: SlackRunRequest,
		now: Date,
		over: string[] = [],
	): Promise<SlackRunResult> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			// The task's row is the lock: two requests for one task are
			// decided one after the other.
			const row = (
				await client.query(
					`SELECT ${TASK_COLUMNS} FROM scheduled_tasks
					  WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL AND enabled AND on_demand
					  FOR UPDATE`,
					[tenantId, taskId],
				)
			).rows[0];
			if (!row) {
				await client.query("COMMIT");
				return { kind: "gone" };
			}
			const same = (
				await client.query(
					`SELECT ${RUN_COLUMNS} FROM scheduled_task_runs
					  WHERE tenant_id=$1 AND task_id=$2 AND request_key=$3`,
					[tenantId, taskId, request.requestKey],
				)
			).rows[0];
			if (same) {
				await client.query("COMMIT");
				return { kind: "duplicate", run: runOf(same) };
			}
			const going = (
				await client.query(
					`SELECT ${RUN_COLUMNS} FROM scheduled_task_runs
					  WHERE tenant_id=$1 AND task_id=$2 AND merge_request=$3 AND outcome IS NULL
					    AND (status='waiting' OR (status='started' AND run_id IS NOT NULL))
					    AND created_at > $4::timestamptz - $5 * interval '1 millisecond'
					    AND NOT (id::text = ANY($6::text[]))
					  ORDER BY slot DESC LIMIT 1`,
					[tenantId, taskId, request.mergeRequest, now, SETTLE_WINDOW_MS, over],
				)
			).rows[0];
			if (going) {
				await client.query("COMMIT");
				return { kind: "going", run: runOf(going) };
			}
			// The moment is unique per task too: a run of the same task in the
			// same millisecond moves along by one.
			let inserted: Record<string, unknown> | undefined;
			for (let step = 0; step < 20 && !inserted; step++)
				inserted = (
					await client.query(
						`INSERT INTO scheduled_task_runs
						   (tenant_id,id,task_id,slot,status,reason,created_at,updated_at,trigger,
						    merge_request,request_key,slack_context)
						 VALUES($1,$2,$3,$4,'waiting',$5,$6,$6,'slack',$7,$8,$9)
						 ON CONFLICT DO NOTHING
						 RETURNING ${RUN_COLUMNS}`,
						[
							tenantId,
							randomUUID(),
							taskId,
							new Date(now.getTime() + step),
							REASON_STARTING,
							now,
							request.mergeRequest,
							request.requestKey,
							JSON.stringify(request.slack),
						],
					)
				).rows[0];
			await client.query("COMMIT");
			if (!inserted)
				throw new StoreError(409, "the task was only just started");
			return {
				kind: "claimed",
				claim: {
					task: {
						...taskOf(row),
						ownerTeams: arrayOfStrings(row.owner_teams),
						ownerSeenAt: iso(row.owner_seen_at),
					},
					run: runOf(inserted),
				},
			};
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async markSlackReplied(
		tenantId: string,
		runRowId: string,
		now: Date,
	): Promise<boolean> {
		const done = await this.pool.query(
			`UPDATE scheduled_task_runs SET slack_replied_at=$3
			  WHERE tenant_id=$1 AND id=$2 AND slack_replied_at IS NULL`,
			[tenantId, runRowId, now],
		);
		return Boolean(done.rowCount);
	}

	async deliverRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
		delivery: RunDelivery,
		now: Date,
	): Promise<RunDeliveryResult | undefined> {
		const owned = `r.tenant_id=$1 AND r.id=$3 AND r.task_id=$4
		    AND EXISTS (SELECT 1 FROM scheduled_tasks t
		                 WHERE t.tenant_id=r.tenant_id AND t.id=r.task_id
		                   AND t.owner_user_id=$2 AND t.deleted_at IS NULL)`;
		const base = [tenantId, userId, runRowId, taskId, delivery.place];
		const changed =
			delivery.kind === "claim"
				? await this.pool.query(
						`UPDATE scheduled_task_runs r SET delivered_by=$5,delivered_at=$6
						  WHERE ${owned} AND r.delivered_session_id IS NULL
						    AND (r.delivered_by IS NULL OR r.delivered_by=$5
						         OR r.delivered_at < $6::timestamptz - $7 * interval '1 millisecond')
						  RETURNING ${prefixed(RUN_COLUMNS, "r")}`,
						[...base, now, DELIVERY_CLAIM_MS],
					)
				: delivery.kind === "delivered"
					? await this.pool.query(
							`UPDATE scheduled_task_runs r
							    SET delivered_by=$5,delivered_at=$6,delivered_session_id=$7
							  WHERE ${owned}
							    AND (r.delivered_session_id IS NULL OR r.delivered_session_id=$7)
							  RETURNING ${prefixed(RUN_COLUMNS, "r")}`,
							[...base, now, delivery.sessionId],
						)
					: await this.pool.query(
							`UPDATE scheduled_task_runs r SET delivered_by=NULL,delivered_at=NULL
							  WHERE ${owned} AND r.delivered_by=$5
							    AND r.delivered_session_id IS NULL
							  RETURNING ${prefixed(RUN_COLUMNS, "r")}`,
							base,
						);
		const row = changed.rows[0];
		if (row) return { claimed: delivery.kind !== "release", run: runOf(row) };
		const run = await this.getRun(tenantId, userId, taskId, runRowId);
		return run ? { claimed: false, run } : undefined;
	}
}

function arrayOfStrings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

async function touch(
	queryable: Queryable,
	tenantId: string,
	owner: ScheduledOwner,
	now: Date,
): Promise<void> {
	// At most about once an hour per person unless their teams changed.
	await queryable.query(
		`UPDATE scheduled_tasks SET owner_teams=$3::jsonb,owner_seen_at=$4
		  WHERE tenant_id=$1 AND owner_user_id=$2 AND deleted_at IS NULL
		    AND (owner_teams IS DISTINCT FROM $3::jsonb
		         OR owner_seen_at < $4::timestamptz - interval '1 hour')`,
		[tenantId, owner.userId, JSON.stringify(owner.teams), now],
	);
}

async function insertSkipped(
	client: pg.PoolClient,
	task: ScheduledTask,
	slot: Date,
	reason: string,
	now: Date,
): Promise<void> {
	await client.query(
		`INSERT INTO scheduled_task_runs
		   (tenant_id,id,task_id,slot,status,reason,created_at,updated_at)
		 VALUES($1,$2,$3,$4,'skipped',$5,$6,$6)
		 ON CONFLICT (tenant_id,task_id,slot) DO NOTHING`,
		[task.tenantId, randomUUID(), task.id, slot, reason, now],
	);
}

// ---- In memory (tests, and a control plane run without a database) ---------

type MemoryTask = ScheduledTask & {
	ownerTeams: string[];
	ownerSeenAt: string;
	deleted: boolean;
	webhookTokenHash: string | null;
	webhookLastAt: string | null;
	failedStreak: number;
};

type MemoryRun = ScheduledRun & {
	tenantId: string;
	requestKey?: string;
	slackRepliedAt?: string;
	deliveredBy?: string | null;
	deliveredAt?: string | null;
};

export class InMemoryScheduledTasks implements ScheduledTaskStore {
	private readonly tasks = new Map<string, MemoryTask>();
	private readonly runs: MemoryRun[] = [];

	/** `now` is the clock the 30-day spending total is counted against. */
	constructor(private readonly now: () => Date = () => new Date()) {}

	private key = (tenantId: string, id: string) => `${tenantId}\0${id}`;

	private own(tenantId: string, userId: string, id: string) {
		const task = this.tasks.get(this.key(tenantId, id));
		return task && !task.deleted && task.ownerUserId === userId
			? task
			: undefined;
	}

	private costOf(task: MemoryTask, windowMs = COST_WINDOW_MS): number {
		const since = this.now().getTime() - windowMs;
		return this.runs
			.filter(
				(run) =>
					run.tenantId === task.tenantId &&
					run.taskId === task.id &&
					Date.parse(run.createdAt) > since,
			)
			.reduce((sum, run) => sum + (run.costMicros ?? 0), 0);
	}

	private view(task: MemoryTask): ScheduledTask {
		const {
			ownerTeams: _t,
			ownerSeenAt: _s,
			deleted: _d,
			webhookTokenHash: _h,
			webhookLastAt: _w,
			failedStreak: _f,
			...rest
		} = task;
		return {
			...rest,
			webhook: Boolean(task.webhookTokenHash),
			schedule: { ...rest.schedule } as Schedule,
			costMicros30d: this.costOf(task),
			costMicros7d: this.costOf(task, 7 * 24 * 60 * 60_000),
			costMicrosAll: this.costOf(task, Number.POSITIVE_INFINITY),
		};
	}

	private plainRun({
		tenantId: _tenant,
		requestKey: _key,
		slackRepliedAt: _replied,
		deliveredBy: _by,
		deliveredAt: _at,
		...run
	}: MemoryRun): ScheduledRun {
		return {
			...run,
			deliveredSessionId: run.deliveredSessionId ?? null,
			slack: run.slack
				? { ...run.slack, askedBy: { ...run.slack.askedBy } }
				: null,
		};
	}

	private claimOf(task: MemoryTask, run: ScheduledRun): ScheduledClaim {
		return {
			task: {
				...this.view(task),
				ownerTeams: [...task.ownerTeams],
				ownerSeenAt: task.ownerSeenAt,
			},
			run,
		};
	}

	private requireOwn(tenantId: string, userId: string, id: string) {
		const task = this.own(tenantId, userId, id);
		if (!task) throw new StoreError(404, "scheduled task not found");
		return task;
	}

	async touchOwner(tenantId: string, owner: ScheduledOwner, now: Date) {
		for (const task of this.tasks.values())
			if (
				task.tenantId === tenantId &&
				task.ownerUserId === owner.userId &&
				!task.deleted
			) {
				task.ownerTeams = [...owner.teams];
				task.ownerSeenAt = now.toISOString();
			}
	}

	async create(
		tenantId: string,
		owner: ScheduledOwner,
		fields: ScheduledTaskFields,
		now: Date,
	) {
		const count = [...this.tasks.values()].filter(
			(task) =>
				task.tenantId === tenantId &&
				task.ownerUserId === owner.userId &&
				!task.deleted,
		).length;
		if (count >= MAX_SCHEDULED_TASKS_PER_USER)
			throw new StoreError(
				409,
				`you already have ${count} scheduled tasks (the limit is ${MAX_SCHEDULED_TASKS_PER_USER}); delete one first`,
			);
		const stamp = now.toISOString();
		const task: MemoryTask = {
			...fields,
			tenantId,
			id: randomUUID(),
			ownerUserId: owner.userId,
			enabled: true,
			nextRunAt: nextFor(fields, now)?.toISOString() ?? null,
			handledThrough: stamp,
			createdAt: stamp,
			updatedAt: stamp,
			version: 1,
			webhook: false,
			pausedReason: null,
			ownerTeams: [...owner.teams],
			ownerSeenAt: stamp,
			deleted: false,
			webhookTokenHash: null,
			webhookLastAt: null,
			failedStreak: 0,
		};
		this.tasks.set(this.key(tenantId, task.id), task);
		return this.view(task);
	}

	async list(tenantId: string, userId: string) {
		return [...this.tasks.values()]
			.filter(
				(task) =>
					task.tenantId === tenantId &&
					task.ownerUserId === userId &&
					!task.deleted,
			)
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
			.map((task) => this.view(task));
	}

	async get(tenantId: string, userId: string, id: string) {
		const task = this.own(tenantId, userId, id);
		return task ? this.view(task) : undefined;
	}

	async update(
		tenantId: string,
		owner: ScheduledOwner,
		id: string,
		expectedVersion: number,
		fields: ScheduledTaskFields,
		now: Date,
	) {
		const task = this.requireOwn(tenantId, owner.userId, id);
		if (task.version !== expectedVersion)
			throw new StoreError(
				409,
				"this task was changed somewhere else; reload it and try again",
			);
		const rescheduled =
			!sameSchedule(task.schedule, fields.schedule) ||
			task.onDemand !== fields.onDemand;
		Object.assign(task, fields, {
			ownerTeams: [...owner.teams],
			ownerSeenAt: now.toISOString(),
			updatedAt: now.toISOString(),
			version: task.version + 1,
		});
		if (rescheduled) {
			task.handledThrough = now.toISOString();
			if (task.enabled)
				task.nextRunAt = nextFor(fields, now)?.toISOString() ?? null;
		}
		if (fields.onDemand) task.nextRunAt = null;
		return this.view(task);
	}

	async remove(tenantId: string, userId: string, id: string, now: Date) {
		const task = this.own(tenantId, userId, id);
		if (!task) return false;
		task.deleted = true;
		task.enabled = false;
		task.nextRunAt = null;
		task.webhookTokenHash = null;
		task.version += 1;
		for (const run of this.runs)
			if (
				run.tenantId === tenantId &&
				run.taskId === id &&
				run.status === "waiting"
			) {
				run.status = "skipped";
				run.reason = "the task was deleted";
				run.updatedAt = now.toISOString();
			}
		return true;
	}

	async setEnabled(
		tenantId: string,
		owner: ScheduledOwner,
		id: string,
		enabled: boolean,
		now: Date,
	) {
		const task = this.requireOwn(tenantId, owner.userId, id);
		if (task.enabled === enabled) return this.view(task);
		task.enabled = enabled;
		task.ownerTeams = [...owner.teams];
		task.ownerSeenAt = now.toISOString();
		task.updatedAt = now.toISOString();
		task.version += 1;
		task.pausedReason = null;
		task.failedStreak = 0;
		if (enabled) {
			task.handledThrough = now.toISOString();
			task.nextRunAt = nextFor(task, now)?.toISOString() ?? null;
		} else task.nextRunAt = null;
		return this.view(task);
	}

	async listRuns(
		tenantId: string,
		userId: string,
		taskId: string,
		limit: number,
		offset = 0,
	) {
		if (!this.own(tenantId, userId, taskId)) return undefined;
		return this.runs
			.filter((run) => run.tenantId === tenantId && run.taskId === taskId)
			.sort((a, b) => b.slot.localeCompare(a.slot))
			.slice(offset, offset + limit)
			.map((run) => this.plainRun(run));
	}

	async countRuns(tenantId: string, taskId: string): Promise<number> {
		return this.runs.filter(
			(run) => run.tenantId === tenantId && run.taskId === taskId,
		).length;
	}

	private addRun(
		task: MemoryTask,
		slot: Date,
		status: ScheduledRunStatus,
		reason: string,
		now: Date,
		trigger: ScheduledTrigger = "schedule",
		triggerContext: string | null = null,
	): ScheduledRun | undefined {
		const stamp = slot.toISOString();
		if (
			this.runs.some(
				(run) =>
					run.tenantId === task.tenantId &&
					run.taskId === task.id &&
					run.slot === stamp,
			)
		)
			return undefined;
		const run: MemoryRun = {
			tenantId: task.tenantId,
			id: randomUUID(),
			taskId: task.id,
			slot: stamp,
			status,
			reason,
			runId: null,
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
			trigger,
			triggerContext,
			outcome: null,
			costMicros: null,
			retryAt: null,
			mergeRequest: null,
			slack: null,
		};
		this.runs.push(run);
		return this.plainRun(run);
	}

	async runNow(
		tenantId: string,
		owner: ScheduledOwner,
		id: string,
		now: Date,
	): Promise<ScheduledClaim> {
		const task = this.requireOwn(tenantId, owner.userId, id);
		await this.touchOwner(tenantId, owner, now);
		const run = this.addRun(
			task,
			now,
			"waiting",
			REASON_STARTING,
			now,
			"manual",
		);
		if (!run)
			throw new StoreError(
				409,
				"this task was only just started; wait a moment",
			);
		return {
			task: {
				...this.view(task),
				ownerTeams: owner.teams,
				ownerSeenAt: now.toISOString(),
			},
			run,
		};
	}

	async claimDue(now: Date, limit = 25): Promise<ScheduledClaim[]> {
		const claims: ScheduledClaim[] = [];
		const due = [...this.tasks.values()]
			.filter(
				(task) =>
					!task.deleted &&
					task.enabled &&
					!task.onDemand &&
					task.nextRunAt !== null &&
					Date.parse(task.nextRunAt) <= now.getTime(),
			)
			.sort((a, b) => String(a.nextRunAt).localeCompare(String(b.nextRunAt)))
			.slice(0, limit);
		for (const task of due) {
			const plan = planDue(task.schedule, new Date(task.handledThrough), now);
			if (plan.error) {
				task.nextRunAt = plan.retryAt.toISOString();
				continue;
			}
			for (const slot of plan.missed)
				this.addRun(task, slot, "skipped", REASON_MISSED, now);
			let run: ScheduledRun | undefined;
			if (plan.slot && plan.expired)
				this.addRun(task, plan.slot, "skipped", REASON_MISSED, now);
			else if (plan.slot)
				run = this.addRun(
					task,
					plan.slot,
					"waiting",
					REASON_STARTING,
					now,
					triggerFor(plan.slot, now),
				);
			task.handledThrough = now.toISOString();
			task.nextRunAt = plan.next.toISOString();
			if (run) claims.push(this.claimOf(task, run));
		}
		return claims;
	}

	async finishRun(
		tenantId: string,
		runRowId: string,
		outcome: ScheduledOutcome,
		now: Date,
	) {
		const run = this.runs.find(
			(candidate) =>
				candidate.tenantId === tenantId &&
				candidate.id === runRowId &&
				candidate.status === "waiting",
		);
		if (!run) return { failed: false, paused: false };
		run.status = outcome.status;
		run.reason = outcome.status === "started" ? null : outcome.reason;
		run.runId = outcome.status === "started" ? outcome.runId : null;
		run.updatedAt = now.toISOString();
		run.retryAt =
			outcome.status === "failed" && outcome.retry && retries(run.trigger)
				? new Date(now.getTime() + RETRY_DELAY_MS).toISOString()
				: null;
		if (
			outcome.status !== "started" &&
			outcome.status !== "waiting" &&
			!run.retryAt
		)
			run.triggerContext = null;
		if (outcome.status === "waiting" && run.trigger !== "slack")
			for (const older of this.runs)
				if (
					older.tenantId === tenantId &&
					older.taskId === run.taskId &&
					older.trigger !== "slack" &&
					older.status === "waiting" &&
					older.id !== run.id &&
					older.slot < run.slot
				) {
					older.status = "skipped";
					older.reason = "a newer run took its place";
					older.updatedAt = now.toISOString();
				}
		// A run that could not start and will not be tried again counts as a
		// failure (see the Postgres store).
		const failed = outcome.status === "failed" && !run.retryAt;
		let paused = false;
		if (failed) {
			const task = this.tasks.get(this.key(tenantId, run.taskId));
			if (task) {
				task.failedStreak += 1;
				if (task.failedStreak >= FAILED_RUNS_BEFORE_PAUSE)
					paused = await this.pause(
						tenantId,
						task.id,
						REASON_FAILED_STREAK,
						now,
					);
			}
		}
		return { failed, paused };
	}

	async latestStartedRunId(tenantId: string, taskId: string) {
		return (
			this.runs
				.filter(
					(run) =>
						run.tenantId === tenantId &&
						run.taskId === taskId &&
						run.trigger !== "slack" &&
						run.status === "started" &&
						run.runId,
				)
				.sort((a, b) => b.slot.localeCompare(a.slot))[0]?.runId ?? undefined
		);
	}

	async listWaiting(tenantId: string, userId: string, now: Date) {
		const found: WaitingRun[] = [];
		for (const run of this.runs) {
			if (run.tenantId !== tenantId || run.status !== "waiting") continue;
			const task = this.own(tenantId, userId, run.taskId);
			if (!task) continue;
			if (Date.parse(run.createdAt) <= now.getTime() - WAITING_EXPIRES_MS)
				continue;
			if (
				run.reason === REASON_STARTING &&
				Date.parse(run.updatedAt) >= now.getTime() - STARTING_GRACE_MS
			)
				continue;
			found.push({ task: this.view(task), run: this.plainRun(run) });
		}
		return found.sort((a, b) => a.run.slot.localeCompare(b.run.slot));
	}

	async markStarted(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
		remoteRunId: string,
		now: Date,
	) {
		const run = this.runs.find(
			(candidate) =>
				candidate.tenantId === tenantId &&
				candidate.id === runRowId &&
				candidate.taskId === taskId,
		);
		if (!run || !this.own(tenantId, userId, taskId))
			throw new StoreError(404, "run not found");
		if (run.status !== "waiting")
			throw new StoreError(
				409,
				"this run is no longer waiting for your computer",
			);
		run.status = "started";
		run.reason = null;
		run.runId = remoteRunId;
		run.updatedAt = now.toISOString();
		return this.plainRun(run);
	}

	async tidy(now: Date) {
		let expired = 0;
		for (const run of this.runs) {
			if (
				run.status === "waiting" &&
				Date.parse(run.createdAt) <= now.getTime() - WAITING_EXPIRES_MS
			) {
				run.status = "skipped";
				run.reason = "not started within a day: it needed your computer";
				run.updatedAt = now.toISOString();
				expired++;
			}
			if (
				run.triggerContext !== null &&
				!run.retryAt &&
				Date.parse(run.createdAt) <= now.getTime() - SETTLE_WINDOW_MS
			)
				run.triggerContext = null;
		}
		return expired;
	}

	async pause(tenantId: string, taskId: string, reason: string, now: Date) {
		const task = this.tasks.get(this.key(tenantId, taskId));
		if (!task || task.deleted || !task.enabled) return false;
		task.enabled = false;
		task.nextRunAt = null;
		task.pausedReason = reason;
		task.failedStreak = 0;
		task.updatedAt = now.toISOString();
		task.version += 1;
		return true;
	}

	async setWebhook(
		tenantId: string,
		userId: string,
		id: string,
		tokenHash: string | null,
		now: Date,
	) {
		const task = this.requireOwn(tenantId, userId, id);
		task.webhookTokenHash = tokenHash;
		task.updatedAt = now.toISOString();
		task.version += 1;
		return this.view(task);
	}

	async findByWebhook(tokenHash: string): Promise<WebhookTask | undefined> {
		for (const task of this.tasks.values())
			if (!task.deleted && task.webhookTokenHash === tokenHash)
				return {
					...this.view(task),
					ownerTeams: [...task.ownerTeams],
					ownerSeenAt: task.ownerSeenAt,
					webhookTokenHash: tokenHash,
				};
		return undefined;
	}

	async webhookRun(
		tenantId: string,
		taskId: string,
		context: string | null,
		now: Date,
		minGapMs: number,
	): Promise<ScheduledClaim | "too-soon" | undefined> {
		const task = this.tasks.get(this.key(tenantId, taskId));
		if (!task || task.deleted || !task.webhookTokenHash) return undefined;
		if (
			task.webhookLastAt &&
			now.getTime() - Date.parse(task.webhookLastAt) < minGapMs
		)
			return "too-soon";
		task.webhookLastAt = now.toISOString();
		const run = this.addRun(
			task,
			now,
			"waiting",
			REASON_STARTING,
			now,
			"webhook",
			context,
		);
		return run ? this.claimOf(task, run) : "too-soon";
	}

	private ownRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
	) {
		if (!this.own(tenantId, userId, taskId)) return undefined;
		return this.runs.find(
			(run) =>
				run.tenantId === tenantId &&
				run.taskId === taskId &&
				run.id === runRowId,
		);
	}

	async getRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
	) {
		const run = this.ownRun(tenantId, userId, taskId, runRowId);
		return run ? this.plainRun(run) : undefined;
	}

	async stopRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
		now: Date,
	) {
		const run = this.ownRun(tenantId, userId, taskId, runRowId);
		if (!run) throw new StoreError(404, "run not found");
		if (run.status === "waiting") {
			run.status = "skipped";
			run.reason = REASON_STOPPED;
		}
		if (run.status !== "started") run.triggerContext = null;
		run.retryAt = null;
		run.updatedAt = now.toISOString();
		return this.plainRun(run);
	}

	async listUnsettled(now: Date, limit = 200): Promise<UnsettledRun[]> {
		const found: UnsettledRun[] = [];
		for (const run of this.runs) {
			if (
				run.status !== "started" ||
				run.outcome !== null ||
				!run.runId ||
				Date.parse(run.createdAt) <= now.getTime() - SETTLE_WINDOW_MS
			)
				continue;
			const task = this.tasks.get(this.key(run.tenantId, run.taskId));
			if (!task) continue;
			found.push({
				tenantId: run.tenantId,
				ownerUserId: task.ownerUserId,
				ownerTeams: [...task.ownerTeams],
				run: this.plainRun(run),
			});
			if (found.length >= limit) break;
		}
		return found;
	}

	async settleRun(
		tenantId: string,
		runRowId: string,
		outcome: RunOutcome,
		costMicros: number | null,
		now: Date,
	): Promise<SettleResult> {
		const run = this.runs.find(
			(candidate) =>
				candidate.tenantId === tenantId &&
				candidate.id === runRowId &&
				candidate.outcome === null,
		);
		if (!run) return { settled: false, retry: false, paused: false };
		run.outcome = outcome;
		run.costMicros = costMicros;
		run.updatedAt = now.toISOString();
		run.retryAt =
			outcome === "startup-failed" && retries(run.trigger)
				? new Date(now.getTime() + RETRY_DELAY_MS).toISOString()
				: null;
		if (!run.retryAt) run.triggerContext = null;
		const task = this.tasks.get(this.key(tenantId, run.taskId));
		let paused = false;
		if (task && outcome === "failed") {
			task.failedStreak += 1;
			if (task.failedStreak >= FAILED_RUNS_BEFORE_PAUSE)
				paused = await this.pause(tenantId, task.id, REASON_FAILED_STREAK, now);
		} else if (task && outcome === "completed") task.failedStreak = 0;
		return {
			settled: true,
			retry: Boolean(run.retryAt),
			paused,
			taskId: run.taskId,
		};
	}

	async claimRetries(now: Date, limit = 25): Promise<ScheduledClaim[]> {
		const claims: ScheduledClaim[] = [];
		const due = this.runs
			.filter(
				(run) =>
					run.retryAt !== null && Date.parse(run.retryAt) <= now.getTime(),
			)
			.sort((a, b) => String(a.retryAt).localeCompare(String(b.retryAt)))
			.slice(0, limit);
		for (const failed of due) {
			const context = failed.triggerContext;
			failed.retryAt = null;
			failed.triggerContext = null;
			const task = this.tasks.get(this.key(failed.tenantId, failed.taskId));
			if (!task || task.deleted || !task.enabled) continue;
			const run = this.addRun(
				task,
				now,
				"waiting",
				REASON_STARTING,
				now,
				"retry",
				context,
			);
			if (run) claims.push(this.claimOf(task, run));
		}
		return claims;
	}
	async listSlackAsk(tenantId?: string): Promise<SlackAskTask[]> {
		return [...this.tasks.values()]
			.filter(
				(task) =>
					!task.deleted &&
					task.enabled &&
					task.onDemand &&
					task.slackAsk?.enabled === true &&
					(tenantId === undefined || task.tenantId === tenantId),
			)
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
			.map((task) => ({
				...this.view(task),
				ownerTeams: [...task.ownerTeams],
				ownerSeenAt: task.ownerSeenAt,
			}));
	}

	async slackRun(
		tenantId: string,
		taskId: string,
		request: SlackRunRequest,
		now: Date,
		over: string[] = [],
	): Promise<SlackRunResult> {
		const task = this.tasks.get(this.key(tenantId, taskId));
		if (!task || task.deleted || !task.enabled || !task.onDemand)
			return { kind: "gone" };
		const mine = this.runs.filter(
			(run) => run.tenantId === tenantId && run.taskId === taskId,
		);
		const same = mine.find((run) => run.requestKey === request.requestKey);
		if (same) return { kind: "duplicate", run: this.plainRun(same) };
		const going = mine
			.filter(
				(run) =>
					run.mergeRequest === request.mergeRequest &&
					run.outcome === null &&
					(run.status === "waiting" ||
						(run.status === "started" && run.runId !== null)) &&
					Date.parse(run.createdAt) > now.getTime() - SETTLE_WINDOW_MS &&
					!over.includes(run.id),
			)
			.sort((a, b) => b.slot.localeCompare(a.slot))[0];
		if (going) return { kind: "going", run: this.plainRun(going) };
		let added: ScheduledRun | undefined;
		for (let step = 0; step < 20 && !added; step++)
			added = this.addRun(
				task,
				new Date(now.getTime() + step),
				"waiting",
				REASON_STARTING,
				now,
				"slack",
			);
		if (!added) throw new StoreError(409, "the task was only just started");
		const stored = this.runs.find((run) => run.id === added?.id) as MemoryRun;
		stored.mergeRequest = request.mergeRequest;
		stored.requestKey = request.requestKey;
		stored.slack = {
			...request.slack,
			askedBy: { ...request.slack.askedBy },
		};
		return {
			kind: "claimed",
			claim: this.claimOf(task, this.plainRun(stored)),
		};
	}

	async markSlackReplied(
		tenantId: string,
		runRowId: string,
		now: Date,
	): Promise<boolean> {
		const run = this.runs.find(
			(candidate) =>
				candidate.tenantId === tenantId && candidate.id === runRowId,
		);
		if (!run || run.slackRepliedAt) return false;
		run.slackRepliedAt = now.toISOString();
		return true;
	}

	async deliverRun(
		tenantId: string,
		userId: string,
		taskId: string,
		runRowId: string,
		delivery: RunDelivery,
		now: Date,
	): Promise<RunDeliveryResult | undefined> {
		const run = this.ownRun(tenantId, userId, taskId, runRowId);
		if (!run) return undefined;
		const session = run.deliveredSessionId ?? null;
		let claimed = false;
		if (delivery.kind === "claim") {
			const stale =
				!!run.deliveredAt &&
				Date.parse(run.deliveredAt) < now.getTime() - DELIVERY_CLAIM_MS;
			claimed =
				session === null &&
				(!run.deliveredBy || run.deliveredBy === delivery.place || stale);
		} else if (delivery.kind === "delivered") {
			claimed = session === null || session === delivery.sessionId;
			if (claimed) run.deliveredSessionId = delivery.sessionId;
		} else if (run.deliveredBy === delivery.place && session === null) {
			run.deliveredBy = null;
			run.deliveredAt = null;
		}
		if (claimed) {
			run.deliveredBy = delivery.place;
			run.deliveredAt = now.toISOString();
		}
		return { claimed, run: this.plainRun(run) };
	}
}
