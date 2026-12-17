import * as vscode from "vscode";
import { artifactServerUrl } from "./artifacts";
import {
	BUDGET_REFRESH,
	type BudgetRequestResult,
	type BudgetStatus,
	msUntilReset,
	parseBudgetStatus,
	shouldRefresh,
} from "./budget";
import type { DaemonClient } from "./rpc";

type RefreshReason = "start" | "run-finished" | "focus" | "timer" | "forced";

/**
 * Reads the person's usage limit from the control plane and files their
 * requests. One per window; the chats and the Library listen for changes and
 * draw the banner, the card and the dialog. It uses the signed-in token the
 * daemon already holds, and it never blocks anything: a failed read leaves
 * the last status (or none), and a person who is not signed in sees nothing.
 */
export class BudgetService implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<
		BudgetStatus | undefined
	>();
	readonly onDidChange = this.changed.event;
	private current: BudgetStatus | undefined;
	private token: string | undefined;
	private lastAskedAt: number | undefined;
	private inFlight: Promise<void> | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private resetTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly daemon: DaemonClient,
		private readonly output: vscode.OutputChannel,
	) {}

	/** The last status read, or undefined when limits are off or unknown. */
	get status(): BudgetStatus | undefined {
		return this.current;
	}

	start(): void {
		this.disposables.push(
			this.changed,
			this.daemon.onArtifactAuthChanged((update) => {
				this.token = update.token ?? undefined;
				if (this.token) void this.refresh("start");
				else this.set(undefined);
			}),
			vscode.window.onDidChangeWindowState((state) => {
				if (state.focused) void this.refresh("focus");
			}),
			{ dispose: () => this.timer && clearInterval(this.timer) },
			{ dispose: () => this.resetTimer && clearTimeout(this.resetTimer) },
		);
		this.timer = setInterval(() => {
			if (vscode.window.state?.focused ?? true) void this.refresh("timer");
		}, BUDGET_REFRESH.intervalMs);
		this.timer.unref?.();
		void this.daemon.storedArtifactToken().then((token) => {
			this.token = token;
			if (token) void this.refresh("start");
		});
	}

	dispose(): void {
		for (const disposable of this.disposables) disposable.dispose();
	}

	/** A run finished: it probably spent something. */
	noteRunFinished(): void {
		void this.refresh("run-finished");
	}

	refresh(reason: RefreshReason = "forced"): Promise<void> {
		if (!shouldRefresh(Date.now(), this.lastAskedAt, reason))
			return this.inFlight ?? Promise.resolve();
		this.inFlight ??= this.read().finally(() => {
			this.inFlight = undefined;
		});
		return this.inFlight;
	}

	private async read(): Promise<void> {
		const token = this.token ?? (await this.daemon.storedArtifactToken());
		this.token = token;
		if (!token) return this.set(undefined);
		this.lastAskedAt = Date.now();
		try {
			const response = await fetch(`${artifactServerUrl()}/v1/budget/status`, {
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/json",
				},
				redirect: "manual",
				signal: AbortSignal.timeout(10_000),
			});
			// An older server (404) or a token without the scope (403): show nothing.
			if (!response.ok) return this.set(undefined);
			this.set(parseBudgetStatus(await response.json()));
		} catch (error) {
			// Keep what we had. A flaky connection must not make a warning vanish.
			this.output.appendLine(`[budget] ${String(error)}`);
		}
	}

	private set(status: BudgetStatus | undefined): void {
		const same = JSON.stringify(status) === JSON.stringify(this.current);
		this.current = status;
		this.scheduleReset();
		if (!same) this.changed.fire(status);
	}

	/**
	 * Asks again the moment the period ends, so a limit banner does not outlive
	 * the month it was for. Each answer sets the next one.
	 */
	private scheduleReset(): void {
		if (this.resetTimer) clearTimeout(this.resetTimer);
		this.resetTimer = undefined;
		const wait = msUntilReset(this.current?.resetsAt, Date.now());
		if (wait === undefined) return;
		this.resetTimer = setTimeout(() => void this.refresh("forced"), wait);
		this.resetTimer.unref?.();
	}

	/** Hides the warning at this level for the rest of the month. */
	async dismiss(level: number): Promise<void> {
		if (this.current && this.current.level === level)
			this.set({ ...this.current, dismissed: true });
		await this.post(`/v1/budget/alerts/${Math.trunc(level)}/dismiss`, {}).catch(
			(error) => this.output.appendLine(`[budget] dismiss: ${String(error)}`),
		);
	}

	/** Files a request. Returns the server's answer as it came, refusals included. */
	async request(input: {
		amountMicros: string;
		reason: string;
		idempotencyKey: string;
	}): Promise<BudgetRequestResult> {
		const result = await this.post("/v1/budget/requests", input);
		// The answer changes what the banner and the card say.
		await this.refresh("forced");
		return result;
	}

	/** Withdraws the person's own pending request. */
	async cancel(id: string, version: number): Promise<BudgetRequestResult> {
		const result = await this.post(
			`/v1/budget/requests/${encodeURIComponent(id)}/cancel`,
			{ expectedVersion: version },
		);
		await this.refresh("forced");
		return result;
	}

	private async post(
		path: string,
		body: unknown,
	): Promise<BudgetRequestResult> {
		const token = this.token ?? (await this.daemon.storedArtifactToken());
		if (!token) return { status: 401, body: { error: "not signed in" } };
		const response = await fetch(`${artifactServerUrl()}${path}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				accept: "application/json",
			},
			body: JSON.stringify(body),
			redirect: "manual",
			signal: AbortSignal.timeout(15_000),
		});
		let parsed: Record<string, unknown> = {};
		try {
			const json: unknown = await response.json();
			if (json && typeof json === "object" && !Array.isArray(json))
				parsed = json as Record<string, unknown>;
		} catch {
			// An empty or non-JSON body: the status alone tells the story.
		}
		return { status: response.status, body: parsed };
	}
}

let service: BudgetService | undefined;

/** Called once at start-up; the chats and the Library find it here. */
export function setBudgetService(next: BudgetService | undefined): void {
	service = next;
}

export function budgetService(): BudgetService | undefined {
	return service;
}
