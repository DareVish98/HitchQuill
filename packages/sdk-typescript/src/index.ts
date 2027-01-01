import { randomUUID } from "node:crypto";
import type { CloudMcpServer } from "./cloud-mcp.js";

export * from "./cloud-branch.js";
export * from "./cloud-mcp.js";
export * from "./cloud-view.js";
export * from "./local.js";

export type AgentRun = {
	id: string;
	status: string;
	objective: string;
	cursor: number;
	limitations?: string[];
	[key: string]: unknown;
};

export type RunEvent = {
	id: string;
	sequence: number;
	type: string;
	payload: unknown;
	recordedAt: string;
};

/** A GitLab credential for a cloud task: what `glab` holds for the host. */
export type GitCredential = {
	token: string;
	/** Present for an OAuth login; lets the cloud task renew the token itself. */
	refreshToken?: string;
	clientId?: string;
	expiresAt?: string;
	redirectUri?: string;
};

/** What the server says about a bundle of files it holds for a task. */
export type CloudBundle = {
	id: string;
	kind: "input" | "outputs";
	sizeBytes: number;
	uncompressedBytes: number;
	fileCount: number;
	sha256: string;
	/** The first files (paths and sizes). */
	files: Array<{ path: string; size: number }>;
	createdAt: string;
	/** Absent: kept until the scheduled task it belongs to is deleted. */
	expiresAt?: string;
};

/** How hard the model thinks on each turn: the ReasoningEffort values of
 * `@hitchquill/protocol`. */
export type CloudReasoningEffort =
	"none" | "low" | "medium" | "high" | "xhigh" | "max";

export type CloudTaskInput = {
	/** The repository the task runs on, the files it brings (`bundleId`, from
	 * `uploadTaskBundle`), both (the files go beside the clone), or neither:
	 * a task with neither must say so with `workspace: "empty"`, and the
	 * server refuses a body with no source and no marker. */
	repository?: string;
	bundleId?: string;
	workspace?: "empty";
	baseRef?: string;
	objective: string;
	modelId?: string;
	/** The thinking effort for every turn; absent lets the model decide. */
	effort?: CloudReasoningEffort;
	/** The chat the task belongs to. Its pod's name and labels carry a tag for
	 * it, so one chat can have several tasks and one user several chats. */
	chatId?: string;
	/** Who the commits are by (the user's own git name and email). */
	author?: { name: string; email: string };
	/** Which kind of pod to run in; see `listCloudProfiles`. */
	profile?: string;
	/** Credentials the task's commands need (package feed logins). Only the
	 * names `listCloudProfiles` reports are accepted. */
	forwardedEnv?: Record<string, string>;
	permissionMode?: "read-only" | "approval-required" | "workspace-write";
	/** This app shows the task's requests for approval and sends the answer, so
	 * the pod waits for the person instead of refusing at once. */
	liveApprovals?: boolean;
	/** What to call the task's branch (see `chooseCloudBranches`); the task
	 * uses `hitchquill/<id>` when none is given. */
	taskBranch?: string;
	/** The branch the task's merge request points at, when it finishes. */
	mergeTarget?: string;
	/** The snapshot of the person's work the task started from, for the
	 * merge request to say so. */
	startBranch?: string;
	tokenBudget?: number;
	/** The most the task may spend, in dollars (0 or missing: no dollar limit).
	 * The control plane counts what each model call costs and stops the task
	 * when the total reaches it; the work so far stays on the task's branch. */
	spendBudgetUsd?: number;
	idempotencyKey?: string;
	gitCredential?: GitCredential;
	/** The task's own Databricks sign-in, from `signInToDatabricks`. Never the
	 * app's own: Databricks revokes a refresh token when it renews, so sharing
	 * one would sign the app out the first time the pod renewed it. */
	modelCredential?: ModelCredential;
	/** The person's MCP servers that can work from a pod (see
	 * `chooseCloudMcpServers`). Their tokens go with them, to the pod only. */
	mcpServers?: CloudMcpServer[];
	/** The person's HitchQuill memory (see `readUserMemory`), for the task's agent
	 * to follow as the agent on their computer does. */
	memory?: string;
	/** The scheduled task this run is of: its saved secrets and sign-ins come
	 * with it. */
	scheduledTaskId?: string;
	/** Sign-ins (see `listCloudConnections`) this task uses. The pod gets
	 * short-lived access tokens, never the refresh token. Needs
	 * `connectionsConsent` for a task that is not a saved scheduled one. */
	connections?: Array<{ id: string; default?: boolean; post?: boolean }>;
	connectionsConsent?: boolean;
	/** Secrets for this one task: names (upper case, digits, underscore) and
	 * values. They reach the task's commands as environment variables and are
	 * deleted when the run ends. */
	secrets?: Record<string, string>;
};

/** A sign-in the server holds for the person's cloud tasks (no tokens). */
export type CloudConnection = {
	id: string;
	kind: "databricks" | "slack" | "gitlab" | "custom";
	name: string;
	host: string;
	status: "active" | "needs_sign_in";
	accessExpiresAt?: string;
	lastRefreshedAt?: string;
	lastUsedAt?: string;
	problem?: string;
	/** A sign-in the person defined: how it signs in, and the variable its
	 * token is set as for chats' and tasks' commands. */
	custom?: CustomSigninConfig;
	createdAt: string;
};

export type CustomSigninAuth = "bearer" | "basic" | "header" | "oauth";

export type CustomSigninConfig = {
	auth: CustomSigninAuth;
	env: string;
	header?: string;
	username?: string;
	authorizeUrl?: string;
	tokenUrl?: string;
	scopes?: string;
};

/** What the server says about adding sign-ins, beside the list. */
export type CloudConnectionsInfo = {
	connections: CloudConnection[];
	consent: string;
	/** Where an OAuth sign-in the person defines comes back to: they
	 * register it with the service. */
	oauthRedirectUri?: string;
	/** Opens the server's own GitLab sign-in, when it has one. */
	gitlabSignInUrl?: string;
	/** The GitLab hosts a GitLab sign-in may be for. */
	gitHosts?: string[];
};

/** A Databricks sign-in made for one cloud task. */
export type ModelCredential = {
	provider: "databricks";
	workspaceUrl: string;
	refreshToken: string;
	clientId: string;
};

/** A page of what a task's pod printed, oldest first. */
export type CloudTaskLogPage = {
	chunks: Array<{ seq: number; at: string; text: string }>;
	/** Read from here next (pass as `after`). */
	next: number;
	/** The oldest kept chunk; the start was dropped when it is above 1. */
	first: number;
	truncated: boolean;
};

/** The lines of a task's log that contain the search text. */
export type CloudTaskLogMatches = {
	matches: Array<{ seq: number; at: string; line: string }>;
	truncated: boolean;
};

export type CloudTask = AgentRun & {
	createdBy?: string;
	chatId?: string;
	/** The Kubernetes Job (and pod name prefix) running the task. */
	jobName?: string;
	/** The model the task is using (the last one asked for). */
	modelId?: string;
	/** The thinking effort its turns use, when it was given one. */
	effort?: CloudReasoningEffort;
	/** The merge request the task opened when it finished, and the branch it
	 * points at; or why it could not open one. */
	mergeRequestUrl?: string;
	mergeRequestError?: string;
	mergeTarget?: string;
	modelTokensUsed?: number;
	tokenBudget?: number;
	/** What the task's model calls have cost so far, in millionths of a dollar. */
	modelCostMicros?: number;
	spendBudgetUsd?: number;
	repository?: string;
	/** The files a task with no repository started from. */
	bundleId?: string;
	/** For a task with files: how many files it saved under outputs/, and how
	 * many bytes (the files themselves come from `downloadTaskOutputs`). */
	outputFiles?: number;
	outputBytes?: number;
	/** While the task waits for the person (status `waiting-approval`): the
	 * request, what the agent wants to do (secrets hidden), and the "always"
	 * it offers. */
	approvalRequestId?: string;
	approvalSummary?: string;
	approvalAlways?: string;
};

export class HitchQuillApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "HitchQuillApiError";
	}
}

export type AgentOptions = {
	baseUrl: string;
	token?: string;
	fetch?: typeof globalThis.fetch;
};

/** What `openCloudTerminal` reports. */
export type CloudTerminalHandlers = {
	/** Terminal output, as the shell wrote it. */
	onOutput(data: Uint8Array): void;
	/** The shell is attached. */
	onReady?(): void;
	/** It ended: the shell's exit code, or why it could not open or stopped. */
	onExit(info: { code?: number; message?: string }): void;
};

export type CloudTerminal = {
	write(data: string): void;
	resize(cols: number, rows: number): void;
	close(): void;
};

/** A task that runs in the cloud on a schedule (see docs for scheduled tasks). */
export type CloudScheduledTask = {
	id: string;
	name: string;
	prompt: string;
	/** The repository it runs on; null when it brings files instead. */
	repository: string | null;
	/** The files it brings (kept with the task for every run); null when it
	 * runs on a repository. */
	bundleId: string | null;
	/** "empty": it has neither, said outright; it starts in an empty folder. */
	workspace: "empty" | null;
	baseRef: string;
	modelId?: string;
	/** The thinking effort every run's turns use; null lets the model decide
	 * (absent from a server that predates it). */
	effort?: CloudReasoningEffort | null;
	profile: string;
	permissions: "read-only" | "trusted";
	/** The schedule as `@hitchquill/core/schedule` writes it. */
	schedule: Record<string, unknown>;
	scheduleText: string;
	enabled: boolean;
	nextRunAt?: string;
	createdAt: string;
	updatedAt: string;
	version: number;
	/** Each run's spending budget in USD; null when the deployment's applies
	 * (absent from a server that predates it). */
	spendCapUsd?: number | null;
	/** Whether the task has a webhook. Its secret URL is only ever returned
	 * when it is made (`enableScheduledTaskWebhook`). */
	webhook?: boolean;
	/** Which webhook deliveries start a run. */
	webhookFilter?: CloudScheduledWebhookFilter;
	/** Why the service paused the task by itself (its owner was away for 30
	 * days, or three runs failed in a row); null otherwise, and cleared when
	 * the person resumes it. */
	pausedReason?: string | null;
	/** What its runs' model calls cost over the last 30 days, in millionths of
	 * a dollar, for runs whose cloud task has ended. */
	costMicros30d?: number;
	costMicros7d?: number;
	costMicrosAll?: number;
	/** Started only when asked (Run now, the webhook, Slack), never on a
	 * schedule; its `schedule` is then ignored. False from a server that
	 * predates it. */
	onDemand?: boolean;
	/** Whether people may ask for it in Slack; null when they may not. */
	slackAsk?: CloudScheduledSlackAsk | null;
};

/** Asking for an on-demand task by tagging the Slack app in a thread. */
export type CloudScheduledSlackAsk = {
	enabled: boolean;
	/** What the task does, in plain words (at most 500 characters): what the
	 * model that reads the request goes by. */
	description: string;
	/** False: the run must not comment on the merge request itself; its
	 * findings go only to the Slack thread. */
	mayComment: boolean;
	/** Slack channel ids it may be asked for in; empty means any. */
	channels: string[];
};

/** "any": every delivery starts a run; "gitlab-merge-request-opened": only a
 * GitLab merge request event for a merge request being opened. */
export type CloudScheduledWebhookFilter = "any" | "gitlab-merge-request-opened";

/** How a scheduled run came to start. */
export type CloudScheduledTrigger =
	"schedule" | "catch-up" | "manual" | "webhook" | "retry" | "slack";

/** A scheduled task's webhook, shown once when it is made or replaced. */
export type CloudScheduledWebhook = {
	/** POST here to start a run (no sign-in; the token in it is the secret). */
	url: string;
	token: string;
};

export type CloudScheduledTaskInput = {
	name: string;
	prompt: string;
	/** A repository, files (`bundleId` from `uploadTaskBundle`), both, or
	 * neither with `workspace: "empty"` said outright. */
	repository?: string;
	bundleId?: string;
	workspace?: "empty";
	baseRef?: string;
	modelId?: string;
	/** The thinking effort every run's turns use. On an update, null or
	 * absent clears it (an update replaces the whole task). */
	effort?: CloudReasoningEffort | null;
	profile?: string;
	permissions?: "read-only" | "trusted";
	/** Required unless `onDemand` is true (then it may be left out, and is
	 * ignored). */
	schedule?: Record<string, unknown>;
	/** Started only when asked, never on a schedule. Absent means false (an
	 * update replaces the whole task). */
	onDemand?: boolean;
	/** Lets people ask for it in Slack (only for an on-demand task). Absent or
	 * null turns it off. */
	slackAsk?: CloudScheduledSlackAsk | null;
	enabled?: boolean;
	/** Each run's spending budget in USD (more than 0, at most 1000). On an
	 * update, null or absent clears it. */
	spendCapUsd?: number | null;
	/** False removes the task's webhook; absent leaves it as it is. True makes
	 * one where there is none, but its URL is only in the raw server answer:
	 * call `enableScheduledTaskWebhook` instead to get it. */
	webhook?: boolean;
	/** Absent keeps the task's own ("any" for a new task). */
	webhookFilter?: CloudScheduledWebhookFilter;
};

export type CloudScheduledRun = {
	id: string;
	slot: string;
	status: "started" | "skipped" | "waiting" | "failed";
	reason?: string;
	runId?: string;
	createdAt: string;
	updatedAt: string;
	/** How it started ("schedule" from a server that predates it). */
	trigger?: CloudScheduledTrigger;
	/** What its cloud task's model calls cost so far, in millionths of a
	 * dollar; null when unknown. */
	costMicros?: number | null;
	/** When it will be tried again: it failed before its agent started. */
	retryAt?: string;
	/** The merge request the run was asked about (Slack runs). */
	mergeRequest?: string | null;
	/** Who asked for it in Slack (their Slack display name). */
	askedBy?: string | null;
	/** The chat its result was brought into, by whichever place did (absent
	 * from a server that predates it). */
	deliveredSessionId?: string | null;
	/** How the run's cloud task is doing. `branch` is the branch it works on,
	 * which is on the remote only when `changed` (or while it runs, once it has
	 * saved something). What the agent said is in the task's activity log. */
	remote?: {
		status: string;
		branch?: string;
		error?: string;
		changed?: boolean;
		mergeRequestUrl?: string;
		/** Files the run saved on the server (its results), when it saved any. */
		outputFiles?: number;
		/** Artifacts the agent published, private to the owner. */
		artifactUrls?: string[];
	};
};

/** A run the server could not start without the person's computer. */
export type CloudWaitingRun = {
	task: CloudScheduledTask;
	run: CloudScheduledRun;
	/** Exactly what to start it with (the app adds its own credentials). */
	launch: {
		idempotencyKey: string;
		/** The scheduled task: send it back so its secrets and sign-ins come along. */
		scheduledTaskId?: string;
		repository?: string;
		bundleId?: string;
		workspace?: "empty";
		baseRef: string;
		objective: string;
		modelId?: string;
		effort?: CloudReasoningEffort;
		/** The task's spending cap, when it has one. */
		spendBudgetUsd?: number;
		profile: string;
		permissionMode: "read-only" | "approval-required" | "workspace-write";
	};
};

export class HitchQuillAgent {
	private readonly fetcher: typeof globalThis.fetch;
	private readonly baseUrl: string;

	private constructor(private readonly options: AgentOptions) {
		this.fetcher = options.fetch ?? globalThis.fetch;
		this.baseUrl = options.baseUrl.replace(/\/+$/, "");
	}

	static create(options: AgentOptions): HitchQuillAgent {
		const url = new URL(options.baseUrl);
		if (!["http:", "https:"].includes(url.protocol))
			throw new Error("HitchQuill API URL must use HTTP(S)");
		return new HitchQuillAgent(options);
	}

	async run(input: {
		repository: string;
		objective: string;
		owner: string;
		baseRef?: string;
		idempotencyKey?: string;
		execution?: "isolated-container" | "isolated-vm";
		networkPolicy?: string[];
		secretRefs?: string[];
		tokenBudget?: number;
		spendBudgetUsd?: number;
	}): Promise<AgentRun> {
		const response = await this.request("/v1/agent-runs", {
			method: "POST",
			body: JSON.stringify({
				...input,
				idempotencyKey: input.idempotencyKey ?? randomUUID(),
			}),
		});
		return ((await response.json()) as { run: AgentRun }).run;
	}

	async get(runId: string): Promise<AgentRun> {
		return (
			await this.request(`/v1/agent-runs/${encodeURIComponent(runId)}`)
		).json() as Promise<AgentRun>;
	}

	async cancel(runId: string, commandId = randomUUID()): Promise<void> {
		await this.request(`/v1/agent-runs/${encodeURIComponent(runId)}/events`, {
			method: "POST",
			body: JSON.stringify({ commandId, type: "cancelled", payload: {} }),
		});
	}

	async *stream(
		runId: string,
		options: { cursor?: number; signal?: AbortSignal; pollMs?: number } = {},
	): AsyncGenerator<RunEvent> {
		let cursor = options.cursor ?? 0;
		while (!options.signal?.aborted) {
			const response = await this.request(
				`/v1/agent-runs/${encodeURIComponent(runId)}/events?cursor=${cursor}&limit=100`,
				{ signal: options.signal },
			);
			const page = (await response.json()) as {
				events: RunEvent[];
				nextCursor: number;
				gap: { expected: number; actual: number } | null;
			};
			if (page.gap)
				throw new Error(
					`event gap: expected ${page.gap.expected}, got ${page.gap.actual}`,
				);
			for (const event of page.events) yield event;
			cursor = page.nextCursor;
			const run = await this.get(runId);
			if (["completed", "failed", "cancelled"].includes(run.status)) return;
			await delay(options.pollMs ?? 500, options.signal);
		}
	}

	/** Starts a task in the cloud. The control plane passes the GitLab credential
	 * to the task's pod and does not keep it. */
	async startCloudTask(
		input: CloudTaskInput,
	): Promise<{ run: CloudTask; warnings: string[]; jobName?: string }> {
		const body = await this.json<{
			run: CloudTask;
			warnings?: string[];
			jobName?: string;
		}>("/v1/remote-tasks", {
			method: "POST",
			body: JSON.stringify({
				...input,
				idempotencyKey: input.idempotencyKey ?? randomUUID(),
			}),
		});
		return {
			run: body.run,
			warnings: body.warnings ?? [],
			...(body.jobName ? { jobName: body.jobName } : {}),
		};
	}

	/**
	 * Uploads the files a task with no repository brings: a gzip tar built by
	 * `packBundle` (`@hitchquill/core/task-bundle`). Give the returned id as
	 * `bundleId` to `startCloudTask`, or to a scheduled task. The server checks
	 * the archive itself and keeps it for a limited time unless a scheduled task
	 * takes it over.
	 */
	async uploadTaskBundle(data: Uint8Array): Promise<CloudBundle> {
		const response = await this.fetcher(
			`${this.baseUrl}/v1/remote-tasks/bundles`,
			{
				method: "POST",
				headers: {
					"content-type": "application/gzip",
					...(this.options.token
						? { authorization: `Bearer ${this.options.token}` }
						: {}),
				},
				body: data as BodyInit,
			},
		);
		return (await this.readJson<{ bundle: CloudBundle }>(response)).bundle;
	}

	/** Deletes files uploaded for a task that will not be started. */
	async deleteTaskBundle(id: string): Promise<void> {
		const response = await this.fetcher(
			`${this.baseUrl}/v1/remote-tasks/bundles/${encodeURIComponent(id)}`,
			{
				method: "DELETE",
				headers: this.options.token
					? { authorization: `Bearer ${this.options.token}` }
					: {},
			},
		);
		if (!response.ok) await this.readJson(response);
	}

	/** What a task with files saved under outputs/ (null before it saved any). */
	async listTaskOutputs(taskId: string): Promise<CloudBundle | null> {
		const body = await this.json<{ outputs: CloudBundle | null }>(
			`/v1/remote-tasks/${encodeURIComponent(taskId)}/outputs/files`,
		);
		return body.outputs;
	}

	/** The saved outputs as one gzip tar (unpack with `extractBundle`). */
	async downloadTaskOutputs(taskId: string): Promise<Buffer> {
		const response = await this.fetcher(
			`${this.baseUrl}/v1/remote-tasks/${encodeURIComponent(taskId)}/outputs`,
			{
				headers: this.options.token
					? { authorization: `Bearer ${this.options.token}` }
					: {},
			},
		);
		if (!response.ok) await this.readJson(response);
		return Buffer.from(await response.arrayBuffer());
	}

	/** Answers the request a task is waiting on. `always` also lets it do the
	 * same kind of thing for the rest of the task. */
	async answerCloudApproval(
		taskId: string,
		answer: {
			requestId: string;
			decision: "approve" | "deny";
			always?: boolean;
		},
	): Promise<void> {
		await this.json(`/v1/remote-tasks/${encodeURIComponent(taskId)}/approval`, {
			method: "POST",
			body: JSON.stringify(answer),
		});
	}

	/** The kinds of pod a task can run in, and the variable names it may be sent. */
	async listCloudProfiles(): Promise<{
		profiles: Array<{ name: string; description?: string }>;
		forwardedEnv: string[];
	}> {
		return this.json("/v1/remote-tasks/profiles");
	}

	async listCloudTasks(
		options: { chatId?: string } = {},
	): Promise<CloudTask[]> {
		const query = options.chatId
			? `?chatId=${encodeURIComponent(options.chatId)}`
			: "";
		return (await this.json<{ tasks: CloudTask[] }>(`/v1/remote-tasks${query}`))
			.tasks;
	}

	async getCloudTask(id: string): Promise<{
		run: CloudTask;
		jobName?: string;
		job?: Record<string, unknown>;
	}> {
		return this.json(`/v1/remote-tasks/${encodeURIComponent(id)}`);
	}

	/** What a task's pod printed, kept after the pod is gone (its owner only).
	 * `q` searches and returns matching lines; otherwise it returns chunks of
	 * text in order (`after` continues from a chunk number, `tail` takes the
	 * newest). `chatId` narrows to one chat's tasks: a task from another chat
	 * is "not found". */
	async readCloudTaskLog(
		id: string,
		options: {
			after?: number;
			limit?: number;
			tail?: boolean;
			q?: string;
			chatId?: string;
			/** "activity" (the default): what the agent did and printed. "pod":
			 * what the pod itself wrote to its output, as `kubectl logs` shows. */
			stream?: "activity" | "pod";
		} = {},
	): Promise<CloudTaskLogPage | CloudTaskLogMatches> {
		const query = new URLSearchParams();
		if (options.q !== undefined) query.set("q", options.q);
		if (options.after !== undefined) query.set("after", String(options.after));
		if (options.limit !== undefined) query.set("limit", String(options.limit));
		if (options.tail) query.set("tail", "true");
		if (options.chatId) query.set("chatId", options.chatId);
		if (options.stream) query.set("stream", options.stream);
		const text = query.toString();
		return this.json(
			`/v1/remote-tasks/${encodeURIComponent(id)}/logs${text ? `?${text}` : ""}`,
		);
	}

	async cancelCloudTask(id: string): Promise<void> {
		await this.json(`/v1/remote-tasks/${encodeURIComponent(id)}/cancel`, {
			method: "POST",
			body: "{}",
		});
	}

	/** Changes the model a running task uses. It takes effect within seconds:
	 * the agent's current turn stops and carries on with the new one. A task
	 * that has finished is refused; start a new one instead. */
	async changeCloudTaskModel(id: string, modelId: string): Promise<void> {
		await this.json(`/v1/remote-tasks/${encodeURIComponent(id)}/model`, {
			method: "POST",
			body: JSON.stringify({ modelId }),
		});
	}

	/** A shell on the task's pod, in its checkout, for its owner. Output
	 * arrives as bytes for a terminal to draw; `write` sends what was typed. */
	async openCloudTerminal(
		id: string,
		handlers: CloudTerminalHandlers,
		options: { WebSocket?: typeof globalThis.WebSocket } = {},
	): Promise<CloudTerminal> {
		const Socket = options.WebSocket ?? globalThis.WebSocket;
		if (!Socket)
			throw new Error(
				"This runtime has no WebSocket support (Node 22 or later has).",
			);
		const { path, ticket } = await this.json<{ path: string; ticket: string }>(
			`/v1/remote-tasks/${encodeURIComponent(id)}/terminal`,
			{ method: "POST", body: "{}" },
		);
		const url = new URL(`${this.baseUrl}${path}`);
		url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
		url.searchParams.set("ticket", ticket);
		const socket = new Socket(url.toString());
		socket.binaryType = "arraybuffer";
		const pending: string[] = [];
		let exited = false;
		const exit = (info: { code?: number; message?: string }) => {
			if (exited) return;
			exited = true;
			handlers.onExit(info);
		};
		const send = (message: unknown) => {
			const text = JSON.stringify(message);
			if (socket.readyState === Socket.OPEN) socket.send(text);
			else if (socket.readyState === Socket.CONNECTING) pending.push(text);
		};
		socket.addEventListener("open", () => {
			for (const text of pending.splice(0)) socket.send(text);
		});
		socket.addEventListener("message", (event: MessageEvent) => {
			if (typeof event.data !== "string") {
				handlers.onOutput(new Uint8Array(event.data as ArrayBuffer));
				return;
			}
			try {
				const message = JSON.parse(event.data) as {
					type?: string;
					code?: number;
					message?: string;
				};
				if (message.type === "ready") handlers.onReady?.();
				else if (message.type === "exit")
					exit({
						...(typeof message.code === "number" ? { code: message.code } : {}),
						...(message.message ? { message: message.message } : {}),
					});
			} catch {}
		});
		socket.addEventListener("close", () =>
			exit({ message: "The connection to the task closed." }),
		);
		socket.addEventListener("error", () =>
			exit({ message: "Could not connect to the task's terminal." }),
		);
		return {
			write: (data) => send({ type: "input", data }),
			resize: (cols, rows) => send({ type: "resize", cols, rows }),
			close: () => socket.close(1000),
		};
	}

	/** Progress events of one of the user's tasks, until it ends. */
	async *followCloudTask(
		id: string,
		options: { cursor?: number; signal?: AbortSignal; pollMs?: number } = {},
	): AsyncGenerator<RunEvent> {
		let cursor = options.cursor ?? 0;
		while (!options.signal?.aborted) {
			const page = await this.json<{
				events: Array<{
					cursor: number;
					type: string;
					payload: unknown;
					timestamp: string;
				}>;
				cursor: number;
			}>(
				`/v1/remote-tasks/${encodeURIComponent(id)}/events?cursor=${cursor}&limit=100`,
			);
			for (const event of page.events)
				yield {
					id: String(event.cursor),
					sequence: event.cursor,
					type: event.type,
					payload: event.payload,
					recordedAt: event.timestamp,
				};
			cursor = page.cursor;
			const { run } = await this.getCloudTask(id);
			if (["completed", "failed", "cancelled"].includes(run.status)) return;
			await delay(options.pollMs ?? 2_000, options.signal);
		}
	}

	/** Like `request`, but reports the server's own message on failure. */
	// ---- scheduled tasks in the cloud ------------------------------------------

	async listScheduledTasks(): Promise<CloudScheduledTask[]> {
		return (
			await this.json<{ tasks: CloudScheduledTask[] }>("/v1/scheduled-tasks")
		).tasks;
	}

	async createScheduledTask(
		input: CloudScheduledTaskInput,
	): Promise<CloudScheduledTask> {
		return (
			await this.json<{ task: CloudScheduledTask }>("/v1/scheduled-tasks", {
				method: "POST",
				body: JSON.stringify(input),
			})
		).task;
	}

	async updateScheduledTask(
		id: string,
		input: CloudScheduledTaskInput & { version: number },
	): Promise<CloudScheduledTask> {
		return (
			await this.json<{ task: CloudScheduledTask }>(
				`/v1/scheduled-tasks/${encodeURIComponent(id)}`,
				{ method: "PUT", body: JSON.stringify(input) },
			)
		).task;
	}

	async deleteScheduledTask(id: string): Promise<void> {
		await this.request(`/v1/scheduled-tasks/${encodeURIComponent(id)}`, {
			method: "DELETE",
		});
	}

	async setScheduledTaskEnabled(
		id: string,
		enabled: boolean,
	): Promise<CloudScheduledTask> {
		return (
			await this.json<{ task: CloudScheduledTask }>(
				`/v1/scheduled-tasks/${encodeURIComponent(id)}/enabled`,
				{ method: "POST", body: JSON.stringify({ enabled }) },
			)
		).task;
	}

	async runScheduledTaskNow(id: string): Promise<CloudScheduledRun> {
		return (
			await this.json<{ run: CloudScheduledRun }>(
				`/v1/scheduled-tasks/${encodeURIComponent(id)}/run-now`,
				{ method: "POST", body: "{}" },
			)
		).run;
	}

	async listScheduledRuns(
		id: string,
		limit = 10,
		offset = 0,
	): Promise<CloudScheduledRun[]> {
		return (await this.scheduledRunsPage(id, limit, offset)).runs;
	}

	/** One page of a task's runs, newest first, with how many it has had
	 * (when the server says). */
	async scheduledRunsPage(
		id: string,
		limit = 10,
		offset = 0,
	): Promise<{ runs: CloudScheduledRun[]; total?: number }> {
		return this.json<{ runs: CloudScheduledRun[]; total?: number }>(
			`/v1/scheduled-tasks/${encodeURIComponent(id)}/runs?limit=${limit}${
				offset ? `&offset=${offset}` : ""
			}`,
		);
	}

	async listWaitingScheduledRuns(): Promise<CloudWaitingRun[]> {
		return (
			await this.json<{ waiting: CloudWaitingRun[] }>(
				"/v1/scheduled-tasks/waiting",
			)
		).waiting;
	}

	/** Stops a run: cancels its cloud task, or drops it while it waits for
	 * the person's computer (or for its retry), with the reason "Stopped". */
	async cancelScheduledRun(
		taskId: string,
		runId: string,
	): Promise<CloudScheduledRun> {
		return (
			await this.json<{ run: CloudScheduledRun }>(
				`/v1/scheduled-tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/cancel`,
				{ method: "POST", body: "{}" },
			)
		).run;
	}

	/** Brings a run's result into a chat once across every place: claims it
	 * for `place`, records the chat it went to (`sessionId`), or releases a
	 * claim that could not be delivered (`release`). `claimed` is false when
	 * another place holds it or it was already delivered. A server that
	 * predates it answers 404. */
	async scheduledRunDelivery(
		taskId: string,
		runId: string,
		body: { place: string; sessionId?: string; release?: boolean },
	): Promise<{ claimed: boolean; run: CloudScheduledRun }> {
		return this.json<{ claimed: boolean; run: CloudScheduledRun }>(
			`/v1/scheduled-tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/delivery`,
			{ method: "POST", body: JSON.stringify(body) },
		);
	}

	/** Makes the task's webhook, or replaces it (the old URL stops working).
	 * The URL and token are returned only here, so keep them now. */
	async enableScheduledTaskWebhook(id: string): Promise<CloudScheduledWebhook> {
		const answer = await this.json<CloudScheduledWebhook>(
			`/v1/scheduled-tasks/${encodeURIComponent(id)}/webhook`,
			{ method: "POST", body: "{}" },
		);
		return { url: answer.url, token: answer.token };
	}

	/** Turns the task's webhook off; its URL stops working. */
	async disableScheduledTaskWebhook(id: string): Promise<void> {
		await this.request(
			`/v1/scheduled-tasks/${encodeURIComponent(id)}/webhook`,
			{ method: "DELETE" },
		);
	}

	/** Tells the server the app started a waiting run, so it does not too. */
	async markScheduledRunStarted(
		taskId: string,
		runId: string,
		remoteRunId: string,
	): Promise<void> {
		await this.json(
			`/v1/scheduled-tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/started`,
			{ method: "POST", body: JSON.stringify({ remoteRunId }) },
		);
	}

	// ---- sign-ins and secrets for cloud tasks -----------------------------------

	/** The person's sign-ins, and the sentence they agree to when a task uses one. */
	async listCloudConnections(): Promise<CloudConnectionsInfo> {
		return this.json("/v1/cloud-connections");
	}

	/** A sign-in the person defines for any service, with a token they
	 * paste: sent as a bearer token, as basic auth's password, or in a header
	 * of its own. The server keeps it sealed. */
	async addCustomSignin(input: {
		name: string;
		host: string;
		auth: "bearer" | "basic" | "header";
		env: string;
		header?: string;
		username?: string;
		token: string;
	}): Promise<CloudConnection> {
		return (
			await this.json<{ connection: CloudConnection }>(
				"/v1/cloud-connections",
				{
					method: "POST",
					body: JSON.stringify({ kind: "custom", ...input }),
				},
			)
		).connection;
	}

	/** Starts an OAuth sign-in the person defines (or `{ id }` to sign an
	 * existing one in again): the address to open in the browser, and the
	 * callback the service must know. */
	async startCustomOauth(
		input:
			| {
					name: string;
					host: string;
					env: string;
					authorizeUrl: string;
					tokenUrl: string;
					clientId: string;
					clientSecret?: string;
					scopes?: string;
					returnTo?: string;
			  }
			| { id: string; returnTo?: string },
	): Promise<{ url: string; redirectUri: string }> {
		return this.json("/v1/cloud-connections/oauth/start", {
			method: "POST",
			body: JSON.stringify(input),
		});
	}

	/** A GitLab personal access token, for a cloud workspace's Git. */
	async addGitlabToken(host: string, token: string): Promise<CloudConnection> {
		return (
			await this.json<{ connection: CloudConnection }>(
				"/v1/cloud-connections",
				{
					method: "POST",
					body: JSON.stringify({ kind: "gitlab", host, token }),
				},
			)
		).connection;
	}

	/** Hands the server a sign-in: a Databricks one (from `signInToDatabricks`)
	 * or, with `kind: "slack"`, a Slack one made for this (the Slack app's own
	 * `clientId` is required; the address is always Slack's). The server holds
	 * it encrypted and renews it; the caller must discard its own copy. */
	async addCloudConnection(input: {
		kind?: "databricks" | "slack";
		name: string;
		host?: string;
		refreshToken: string;
		clientId?: string;
	}): Promise<CloudConnection> {
		return (
			await this.json<{ connection: CloudConnection }>(
				"/v1/cloud-connections",
				{ method: "POST", body: JSON.stringify(input) },
			)
		).connection;
	}

	async signInCloudConnectionAgain(
		id: string,
		refreshToken: string,
	): Promise<CloudConnection> {
		return (
			await this.json<{ connection: CloudConnection }>(
				`/v1/cloud-connections/${encodeURIComponent(id)}/sign-in`,
				{ method: "POST", body: JSON.stringify({ refreshToken }) },
			)
		).connection;
	}

	/** Changes a sign-in the person has: its name, address, a custom
	 * sign-in's settings, or a pasted token. The server checks a new address
	 * or token at once and changes nothing if the service refuses it. */
	async updateCloudConnection(
		id: string,
		change: {
			name?: string;
			host?: string;
			token?: string;
			env?: string;
			header?: string;
			username?: string;
			scopes?: string;
		},
	): Promise<CloudConnection> {
		return (
			await this.json<{ connection: CloudConnection }>(
				`/v1/cloud-connections/${encodeURIComponent(id)}`,
				{ method: "PATCH", body: JSON.stringify(change) },
			)
		).connection;
	}

	/** Revokes the sign-in at Databricks where it can and deletes it. */
	async removeCloudConnection(id: string): Promise<void> {
		await this.request(`/v1/cloud-connections/${encodeURIComponent(id)}`, {
			method: "DELETE",
		});
	}

	async getScheduledTaskConnections(
		id: string,
	): Promise<Array<{ id: string; default: boolean; post?: boolean }>> {
		return (
			await this.json<{
				connections: Array<{ id: string; default: boolean; post?: boolean }>;
			}>(`/v1/scheduled-tasks/${encodeURIComponent(id)}/connections`)
		).connections;
	}

	/** Sets which sign-ins a scheduled task uses. `consent` must be true when
	 * any are given: the person agreed to the sentence `listCloudConnections` gives. */
	async setScheduledTaskConnections(
		id: string,
		connections: Array<{ id: string; default?: boolean; post?: boolean }>,
		consent: boolean,
	): Promise<Array<{ id: string; default: boolean; post?: boolean }>> {
		return (
			await this.json<{
				connections: Array<{ id: string; default: boolean; post?: boolean }>;
			}>(`/v1/scheduled-tasks/${encodeURIComponent(id)}/connections`, {
				method: "PUT",
				body: JSON.stringify({ connections, consent }),
			})
		).connections;
	}

	/** The names of a scheduled task's secrets. Values are never returned. */
	async listScheduledTaskSecrets(
		id: string,
	): Promise<Array<{ name: string; updatedAt: string }>> {
		return (
			await this.json<{ secrets: Array<{ name: string; updatedAt: string }> }>(
				`/v1/scheduled-tasks/${encodeURIComponent(id)}/secrets`,
			)
		).secrets;
	}

	/** Sets or replaces secrets (others are left alone). Write-only. */
	async setScheduledTaskSecrets(
		id: string,
		values: Record<string, string>,
	): Promise<Array<{ name: string; updatedAt: string }>> {
		return (
			await this.json<{ secrets: Array<{ name: string; updatedAt: string }> }>(
				`/v1/scheduled-tasks/${encodeURIComponent(id)}/secrets`,
				{ method: "PUT", body: JSON.stringify({ values }) },
			)
		).secrets;
	}

	async deleteScheduledTaskSecret(id: string, name: string): Promise<void> {
		await this.request(
			`/v1/scheduled-tasks/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`,
			{ method: "DELETE" },
		);
	}

	private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
		const response = await this.fetcher(`${this.baseUrl}${path}`, {
			...init,
			headers: {
				// Only with a body: the server refuses an empty JSON body (400), so a
				// DELETE or a bare POST must not claim one.
				...(init.body != null ? { "content-type": "application/json" } : {}),
				...(this.options.token
					? { authorization: `Bearer ${this.options.token}` }
					: {}),
				...init.headers,
			},
		});
		return this.readJson<T>(response);
	}

	/** The JSON of an answer, or the server's own words when it refused. */
	private async readJson<T>(response: Response): Promise<T> {
		if (!response.ok) {
			let message = `HitchQuill API request failed (${response.status})`;
			try {
				const body = (await response.json()) as { error?: unknown };
				if (typeof body.error === "string") message = body.error;
			} catch {}
			throw new HitchQuillApiError(response.status, message);
		}
		return (await response.json()) as T;
	}

	private async request(
		path: string,
		init: RequestInit = {},
	): Promise<Response> {
		const response = await this.fetcher(`${this.baseUrl}${path}`, {
			...init,
			headers: {
				// Only with a body: the server refuses an empty JSON body (400), so a
				// DELETE or a bare POST must not claim one.
				...(init.body != null ? { "content-type": "application/json" } : {}),
				...(this.options.token
					? { authorization: `Bearer ${this.options.token}` }
					: {}),
				...init.headers,
			},
		});
		if (!response.ok)
			throw new Error(`HitchQuill API request failed (${response.status})`);
		return response;
	}
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true },
		);
	});
}
