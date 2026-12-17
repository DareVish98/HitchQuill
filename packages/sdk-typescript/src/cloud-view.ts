// How a cloud task is shown to a person. UI-free, so the editor and the CLI
// word things the same way and the wording is tested in one place.

/** A task that will not change any more. */
export function isFinishedStatus(status: string): boolean {
	return (
		status === "completed" || status === "failed" || status === "cancelled"
	);
}

/** A task that is still using a place against its owner's limit. */
export function isLiveStatus(status: string): boolean {
	return (
		status === "queued" || status === "running" || status === "waiting-approval"
	);
}

const LABELS: Record<string, string> = {
	queued: "Starting",
	running: "Running",
	"waiting-approval": "Waiting for approval",
	completed: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
	interrupted: "Interrupted",
};

export function statusLabel(status: string): string {
	return LABELS[status] ?? status;
}

/** A codicon name, for editor lists and status bars. */
export function statusIcon(status: string): string {
	switch (status) {
		case "queued":
			return "clock";
		case "running":
			return "sync~spin";
		case "waiting-approval":
			return "bell";
		case "completed":
			return "check";
		case "failed":
			return "error";
		case "cancelled":
			return "circle-slash";
		case "interrupted":
			return "debug-pause";
		default:
			return "question";
	}
}

/** The task's branch on the repository's own web page (GitLab's tree URL). */
export function branchUrl(
	repository: string,
	branch: string,
): string | undefined {
	try {
		const url = new URL(repository);
		if (url.protocol !== "https:") return undefined;
		const path = url.pathname.replace(/\.git$/, "").replace(/\/+$/, "");
		return `${url.origin}${path}/-/tree/${branch.split("/").map(encodeURIComponent).join("/")}`;
	} catch {
		return undefined;
	}
}

/** `5 minutes ago`, `2 hours ago`, `yesterday`. */
export function relativeTime(
	iso: string | undefined,
	now = Date.now(),
): string {
	const at = Date.parse(iso ?? "");
	if (!Number.isFinite(at)) return "";
	const seconds = Math.max(0, Math.round((now - at) / 1000));
	if (seconds < 45) return "just now";
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
	const days = Math.round(hours / 24);
	return days === 1 ? "yesterday" : `${days} days ago`;
}

/** What the person sees for a task: what they asked for when this computer
 * remembers it (the server keeps only a hash of the objective), else its id. */
export function taskTitle(
	task: { id: string },
	remembered?: { objective?: string },
): string {
	const text = remembered?.objective?.replace(/\s+/g, " ").trim();
	if (!text) return `Task ${task.id.slice(0, 8)}`;
	return text.length > 70 ? `${text.slice(0, 69)}…` : text;
}

export type TaskProblemKind =
	| "not-enabled"
	| "sign-in"
	| "developers-only"
	| "limit"
	| "unreachable"
	| "other";

/** Turns what the server or the network said into something a person can act
 * on. `kind` lets a caller decide what to offer (a sign-in button, say). */
export function describeTaskProblem(error: unknown): {
	kind: TaskProblemKind;
	message: string;
} {
	const status =
		typeof (error as { status?: unknown })?.status === "number"
			? (error as { status: number }).status
			: undefined;
	const text = error instanceof Error ? error.message : String(error);
	if (status === 503 && /not enabled/i.test(text))
		return {
			kind: "not-enabled",
			message:
				"Cloud tasks are not switched on for this HitchQuill server yet.",
		};
	if (status === 403 && /scope/i.test(text))
		return {
			kind: "sign-in",
			message:
				"Your HitchQuill sign-in is from before cloud tasks existed. Sign in again to use them.",
		};
	if (status === 401)
		return {
			kind: "sign-in",
			message: "Your HitchQuill sign-in has expired. Sign in again.",
		};
	if (status === 403 && /developer/i.test(text))
		return {
			kind: "developers-only",
			message: "Cloud tasks are available to developers.",
		};
	if (status === 429) return { kind: "limit", message: text };
	if (
		status === undefined &&
		/fetch failed|ECONN|ENOTFOUND|timed out|aborted/i.test(text)
	)
		return {
			kind: "unreachable",
			message: "Couldn't reach the HitchQuill server. Check your connection.",
		};
	return { kind: "other", message: text };
}

type Announceable = {
	id: string;
	status: string;
	createdAt?: unknown;
	updatedAt?: unknown;
};

/** Which ended tasks to tell the person about now. Only ones started on this
 * computer (the rest are someone else's, or another machine's), each once, only
 * recent ones so an old backlog does not appear all at once, and at most three
 * so a long absence is not a wall of messages. The caller decides what to say
 * for each status; a task the person cancelled is returned so it can be marked
 * as seen without a message. */
export function tasksToAnnounce<T extends Announceable>(
	tasks: readonly T[],
	remembered: Readonly<Record<string, unknown>>,
	announced: ReadonlySet<string>,
	now = Date.now(),
): T[] {
	const cutoff = now - 24 * 60 * 60_000;
	return tasks
		.filter((task) => {
			if (isLiveStatus(task.status)) return false;
			if (!remembered[task.id] || announced.has(task.id)) return false;
			const at = Date.parse(String(task.updatedAt ?? task.createdAt ?? ""));
			return Number.isFinite(at) && at > cutoff;
		})
		.slice(0, 3);
}

/** How long to wait before asking the server about tasks again: often while
 * something is running, rarely otherwise, and never (`undefined`) once the
 * server has said cloud tasks are not available to this person. */
export function pollDelay(
	tasks: ReadonlyArray<{ status: string }>,
	unavailable: boolean,
): number | undefined {
	if (unavailable) return undefined;
	return tasks.some((task) => isLiveStatus(task.status)) ? 30_000 : 300_000;
}

/** The most a person may ask a cloud task to spend; the server refuses more. */
export const MAX_CLOUD_BUDGET_USD = 10_000;

export type CloudOptions = {
	objective: string;
	spendBudgetUsd?: number;
	modelId?: string;
	/** `--files`: also send files with a repository task (asked for outright, so
	 * a task with a repository never asks). */
	withFiles?: boolean;
};

/** Takes the leading flags off what follows `/cloud`, in any order:
 * `--budget 20` (dollars; `--budget=$20.50` and `--budget $20` work too) and
 * `--model <name>`. Only at the start, so the task's own words are never
 * eaten. Each flag at most once. */
export function splitCloudOptions(
	text: string,
): CloudOptions | { error: string } {
	let rest = text.trim();
	const found: Omit<CloudOptions, "objective"> = {};
	for (;;) {
		const flagFiles = /^--files(?:\s+|$)([\s\S]*)$/.exec(rest);
		if (flagFiles) {
			found.withFiles = true;
			rest = (flagFiles[1] ?? "").trim();
			continue;
		}
		const match = /^--(budget|model)(?:=|\s+|$)(\S*)\s*([\s\S]*)$/.exec(rest);
		if (!match) break;
		const [, flag, value = "", after = ""] = match;
		if (flag === "budget") {
			if (found.spendBudgetUsd !== undefined)
				return { error: "--budget was given twice." };
			const raw = value.replace(/^\$/, "");
			const amount = /^\d+(?:\.\d{1,2})?$/.test(raw) ? Number(raw) : Number.NaN;
			if (!(amount > 0) || amount > MAX_CLOUD_BUDGET_USD)
				return {
					error: `The budget is a dollar amount up to $${MAX_CLOUD_BUDGET_USD.toLocaleString("en-US")}, like: /cloud --budget 20 fix the failing tests.`,
				};
			found.spendBudgetUsd = amount;
		} else {
			if (found.modelId !== undefined)
				return { error: "--model was given twice." };
			if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(value))
				return {
					error:
						"--model takes a model name, like: /cloud --model databricks-claude-sonnet-5-5 fix the failing tests.",
				};
			found.modelId = value;
		}
		rest = after.trim();
	}
	return { objective: rest, ...found };
}

const money = (value: number) =>
	`$${value.toFixed(value >= 100 ? 0 : 2).replace(/\.00$/, "")}`;

/** What a task has cost so far against its budget, for the Cloud tab:
 * "$3.20 of $20", or just the spend when there is no budget. Nothing before
 * any cost is known. */
export function describeSpend(task: {
	modelCostMicros?: unknown;
	spendBudgetUsd?: unknown;
}): string | undefined {
	const spent = Number(task.modelCostMicros ?? 0) / 1_000_000;
	const budget = Number(task.spendBudgetUsd ?? 0);
	if (budget > 0)
		return spent > 0
			? `$${spent.toFixed(2)} of ${money(budget)}`
			: `${money(budget)} budget`;
	return spent > 0 ? `$${spent.toFixed(2)} spent` : undefined;
}

/** A cloud task as the chat's own agent should know it. */
export type CloudTaskForChat = {
	id: string;
	/** What it was asked to do. */
	objective: string;
	status: string;
	branch: string;
	model?: string;
	/** The merge request it opened into `mergeTarget`, or why it could not. */
	mergeRequestUrl?: string;
	mergeRequestError?: string;
	mergeTarget?: string;
	/** "$3.20 of $20", when it has cost something or has a budget. */
	spend?: string;
	error?: string;
	/** When it last changed, ISO. */
	updatedAt?: string;
	createdAt?: string;
};

/** Tells the chat's agent about the cloud tasks started from this chat, so it
 * can answer "is it done?". The chat's conversation otherwise has no record of
 * them: `/cloud` is handled by the app, not sent to the agent. The status is
 * the server's, as of now. */
export function describeCloudTasksForChat(
	tasks: readonly CloudTaskForChat[],
	now = Date.now(),
): string | undefined {
	if (tasks.length === 0) return undefined;
	const age = (iso?: string) => {
		const at = Date.parse(iso ?? "");
		if (!Number.isFinite(at)) return "";
		const minutes = Math.max(0, Math.round((now - at) / 60_000));
		if (minutes < 1) return "just now";
		if (minutes < 60) return `${minutes} min ago`;
		const hours = Math.round(minutes / 60);
		return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
	};
	const lines = [
		"Cloud tasks started from this chat. The person started them with /cloud; each runs in its own pod, keeps going when their computer is off, and pushes its work to its own branch. They follow it in Review > Cloud. The status below is the server's, as of this message: use it to answer questions about a task, and do not guess. A task works on its own branch and never touches this chat's worktree. When one has finished with a merge request, tell the person it is ready and offer what they can do: review the merge request, merge it, bring its branch into this worktree (git fetch, then git merge), or ask for changes. Merging into this worktree is their decision; do not do it unasked.",
		"",
	];
	for (const task of [...tasks]
		.sort(
			(a, b) =>
				Date.parse(b.createdAt ?? b.updatedAt ?? "") -
				Date.parse(a.createdAt ?? a.updatedAt ?? ""),
		)
		.slice(0, 5)) {
		lines.push(
			`- Task ${task.id.slice(0, 8)}: ${task.objective.replace(/\s+/g, " ").slice(0, 200)}`,
			`  status: ${task.status.replace(/-/g, " ")}${age(task.updatedAt) ? ` (${age(task.updatedAt)})` : ""}`,
			`  branch: ${task.branch}${task.status === "completed" ? " (its work is pushed there)" : ""}`,
		);
		if (task.mergeRequestUrl)
			lines.push(
				`  merge request: ${task.mergeRequestUrl} (into ${task.mergeTarget ?? "the branch this chat was on"})`,
			);
		else if (task.mergeRequestError)
			lines.push(
				`  merge request: none opened (${task.mergeRequestError.slice(0, 200)})`,
			);
		if (task.model) lines.push(`  model: ${task.model}`);
		if (task.spend) lines.push(`  spend: ${task.spend}`);
		if (task.error) lines.push(`  error: ${task.error.slice(0, 300)}`);
	}
	return lines.join("\n");
}

export type CloudSpendRangeId = "24h" | "7d" | "30d" | "month" | "90d";

const RANGE_MS: Record<Exclude<CloudSpendRangeId, "month">, number> = {
	"24h": 24 * 60 * 60_000,
	"7d": 7 * 24 * 60 * 60_000,
	"30d": 30 * 24 * 60 * 60_000,
	"90d": 90 * 24 * 60 * 60_000,
};

/** When a range starts: a fixed span back from now, or for "month" the 1st of
 * this month on this computer's clock (as the Usage page's "This month"). */
function rangeStart(id: CloudSpendRangeId, now: number): number {
	if (id === "month") {
		const today = new Date(now);
		return new Date(today.getFullYear(), today.getMonth(), 1).getTime();
	}
	return now - RANGE_MS[id];
}

/** One cloud task's cost, for the Usage page. `usd` is null when no cost was
 * recorded (a task from before costs were counted, or one that made no call). */
export type CloudSpendTask = {
	id: string;
	title: string;
	status: string;
	usd: number | null;
	budgetUsd?: number;
	/** When the task last ran: the day its spend is counted on. */
	at: string;
};

export type CloudSpend = {
	/** Per range: what cloud tasks that last ran in it cost. `uncounted` is
	 * how many tasks there had no cost recorded. */
	ranges: Record<
		CloudSpendRangeId,
		{ usd: number; tasks: number; uncounted: number }
	>;
	/** Most recent first, with the range each falls in left to the page. */
	tasks: CloudSpendTask[];
};

/** What cloud tasks have cost, split off from the chats on this computer: the
 * Usage page shows both so a person can see what the tasks spent. A task is
 * counted on the day it last ran, in full. */
export function summarizeCloudSpend(
	tasks: ReadonlyArray<{
		id: string;
		title: string;
		status: string;
		modelCostMicros?: unknown;
		spendBudgetUsd?: unknown;
		updatedAt?: unknown;
		createdAt?: unknown;
	}>,
	now = Date.now(),
): CloudSpend {
	const rows: CloudSpendTask[] = tasks
		.map((task) => {
			const at = String(task.updatedAt ?? task.createdAt ?? "");
			const micros = Number(task.modelCostMicros ?? 0);
			const budget = Number(task.spendBudgetUsd ?? 0);
			return {
				id: task.id,
				title: task.title,
				status: task.status,
				usd: micros > 0 ? micros / 1_000_000 : null,
				...(budget > 0 ? { budgetUsd: budget } : {}),
				at,
			};
		})
		.filter((row) => Number.isFinite(Date.parse(row.at)))
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
	const ranges = Object.fromEntries(
		(["24h", "7d", "30d", "month", "90d"] as const).map((id) => {
			const start = rangeStart(id, now);
			const inRange = rows.filter((row) => Date.parse(row.at) >= start);
			return [
				id,
				{
					usd: inRange.reduce((sum, row) => sum + (row.usd ?? 0), 0),
					tasks: inRange.length,
					uncounted: inRange.filter((row) => row.usd === null).length,
				},
			];
		}),
	) as CloudSpend["ranges"];
	return { ranges, tasks: rows.slice(0, 50) };
}
