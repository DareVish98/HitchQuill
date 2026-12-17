import { randomUUID } from "node:crypto";
import type { PodConnection } from "./connections.js";

/** What the worker needs from a run record. The control plane stores only the
 * hash of the objective (it accepts operational metadata only), so the
 * objective text reaches the worker through the Job, not through this record. */
export type RunRecord = {
	id: string;
	status: string;
	/** Absent for a task that brings files instead (see `bundleId`). */
	repository?: string;
	/** The files a task with no repository starts from. */
	bundleId?: string;
	baseRef: string;
	owner: string;
	objectiveHash: string;
	permissionMode: "read-only" | "approval-required" | "workspace-write";
	modelId?: string;
	/** How hard the model thinks on each turn (a scheduled task's setting). */
	effort?: string;
	/** Tokens the model proxy has counted for this run so far. */
	modelTokensUsed?: number;
	spendBudgetUsd: number;
	networkPolicy: string[];
	leaseToken?: string;
	[key: string]: unknown;
};

export type RunEventType =
	| "claimed"
	| "started"
	| "progress"
	| "checkpoint"
	| "artifact"
	| "approval-requested"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

/** The slice of the control-plane API the worker uses. */
export interface ControlPlane {
	registerWorker(input: {
		id: string;
		labels: Record<string, string>;
		capacity: number;
		publicKey: string;
	}): Promise<void>;
	/** Marks the worker online and extends the lease of the run it holds. */
	heartbeat(workerId: string, leaseToken?: string): Promise<void>;
	getRun(runId: string): Promise<RunRecord>;
	claimRun(
		runId: string,
		workerId: string,
		leaseSeconds: number,
	): Promise<RunRecord>;
	appendEvent(
		runId: string,
		type: RunEventType,
		payload: Record<string, unknown>,
	): Promise<void>;
	/** Sends text the pod printed, to be kept for its owner. `stored: false`
	 * means the administrator keeps no logs. Optional so older fakes still fit. */
	appendLog?(
		runId: string,
		text: string,
		stream?: "activity" | "pod",
	): Promise<{ stored: boolean }>;
	/** The files a task with no repository starts from (a gzip tar). */
	downloadBundle?(runId: string): Promise<Buffer>;
	/** Fresh access tokens for the sign-ins this run's task declared. */
	connections?(runId: string): Promise<PodConnection[]>;
	/** Saves what the task wrote (a gzip tar), replacing the last save. */
	uploadOutputs?(
		runId: string,
		data: Buffer,
	): Promise<{ files: number; bytes: number }>;
}

export class ControlPlaneError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "ControlPlaneError";
	}
}

export type HttpControlPlaneOptions = {
	baseUrl: string;
	token: string;
	fetch?: typeof globalThis.fetch;
	/** Attempts for a request that fails with a network error or a 5xx. */
	attempts?: number;
	retryDelayMs?: number;
};

export class HttpControlPlane implements ControlPlane {
	private readonly baseUrl: string;
	private readonly fetcher: typeof globalThis.fetch;
	/** Event command ids must be stable across retries of the same event (the
	 * control plane de-duplicates on them) and unique across worker restarts. */
	private readonly nonce = randomUUID();
	private sequence = 0;

	constructor(private readonly options: HttpControlPlaneOptions) {
		const url = new URL(options.baseUrl);
		if (!["http:", "https:"].includes(url.protocol))
			throw new Error("control plane URL must use HTTP(S)");
		this.baseUrl = options.baseUrl.replace(/\/+$/, "");
		this.fetcher = options.fetch ?? globalThis.fetch;
	}

	async registerWorker(input: {
		id: string;
		labels: Record<string, string>;
		capacity: number;
		publicKey: string;
	}): Promise<void> {
		await this.request("/v1/workers/register", input);
	}

	async heartbeat(workerId: string, leaseToken?: string): Promise<void> {
		await this.request(
			`/v1/workers/${encodeURIComponent(workerId)}/heartbeat`,
			leaseToken ? { leaseToken } : {},
		);
	}

	async getRun(runId: string): Promise<RunRecord> {
		const response = await this.request(
			`/v1/agent-runs/${encodeURIComponent(runId)}`,
		);
		return (await response.json()) as RunRecord;
	}

	async claimRun(
		runId: string,
		workerId: string,
		leaseSeconds: number,
	): Promise<RunRecord> {
		const response = await this.request(
			`/v1/agent-runs/${encodeURIComponent(runId)}/claim`,
			{
				commandId: `claim:${workerId}:${this.nonce}`,
				workerId,
				leaseSeconds,
			},
		);
		return ((await response.json()) as { run: RunRecord }).run;
	}

	async appendEvent(
		runId: string,
		type: RunEventType,
		payload: Record<string, unknown>,
	): Promise<void> {
		await this.request(`/v1/agent-runs/${encodeURIComponent(runId)}/events`, {
			commandId: `${this.nonce}:${this.sequence++}`,
			type,
			payload,
		});
	}

	async appendLog(
		runId: string,
		text: string,
		stream: "activity" | "pod" = "activity",
	): Promise<{ stored: boolean }> {
		const response = await this.request(
			`/v1/agent-runs/${encodeURIComponent(runId)}/logs`,
			{
				commandId: `log:${this.nonce}:${this.sequence++}`,
				text,
				...(stream === "pod" ? { stream } : {}),
			},
		);
		const body = (await response.json().catch(() => ({}))) as {
			stored?: unknown;
		};
		return { stored: body.stored !== false };
	}

	async connections(runId: string): Promise<PodConnection[]> {
		const response = await this.request(
			`/v1/agent-runs/${encodeURIComponent(runId)}/connections`,
		);
		const body = (await response.json()) as { connections?: unknown };
		return Array.isArray(body.connections)
			? (body.connections as PodConnection[])
			: [];
	}

	async downloadBundle(runId: string): Promise<Buffer> {
		const response = await this.request(
			`/v1/agent-runs/${encodeURIComponent(runId)}/bundle`,
			undefined,
			{ timeoutMs: 120_000 },
		);
		return Buffer.from(await response.arrayBuffer());
	}

	async uploadOutputs(
		runId: string,
		data: Buffer,
	): Promise<{ files: number; bytes: number }> {
		const response = await this.request(
			`/v1/agent-runs/${encodeURIComponent(runId)}/outputs`,
			undefined,
			{ timeoutMs: 120_000, binary: data },
		);
		const body = (await response.json().catch(() => ({}))) as {
			files?: unknown;
			bytes?: unknown;
		};
		return { files: Number(body.files) || 0, bytes: Number(body.bytes) || 0 };
	}

	private async request(
		path: string,
		body?: unknown,
		extra: { timeoutMs?: number; binary?: Buffer } = {},
	): Promise<Response> {
		const attempts = this.options.attempts ?? 4;
		let lastError: unknown;
		for (let attempt = 1; attempt <= attempts; attempt++) {
			try {
				const response = await this.fetcher(`${this.baseUrl}${path}`, {
					method:
						body === undefined && extra.binary === undefined ? "GET" : "POST",
					headers: {
						"content-type": extra.binary
							? "application/gzip"
							: "application/json",
						authorization: `Bearer ${this.options.token}`,
					},
					...(extra.binary
						? { body: new Uint8Array(extra.binary) }
						: body === undefined
							? {}
							: { body: JSON.stringify(body) }),
					signal: AbortSignal.timeout(extra.timeoutMs ?? 30_000),
				});
				if (response.ok) return response;
				const text = await response.text().catch(() => "");
				const error = new ControlPlaneError(
					response.status,
					`control plane ${path} returned ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`,
				);
				if (response.status < 500) throw error;
				lastError = error;
			} catch (error) {
				if (error instanceof ControlPlaneError && error.status < 500)
					throw error;
				lastError = error;
			}
			if (attempt < attempts)
				await new Promise((resolve) =>
					setTimeout(resolve, (this.options.retryDelayMs ?? 500) * attempt),
				);
		}
		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	}
}
