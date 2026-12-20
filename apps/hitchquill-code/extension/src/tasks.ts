import * as vscode from "vscode";
import type { AgentEvent } from "./rpc";
import { stepFromRequest, stepLabel, type TaskStep } from "./taskLabels";

export type TaskState =
	"running" | "waiting" | "complete" | "failed" | "cancelled";

export interface TaskRecord {
	id: string;
	label: string;
	detail?: string;
	state: TaskState;
	kind: "session" | "task" | "verification";
	children: TaskRecord[];
	/** What a step under a chat did, so the Activity page can name it in the
	 * words of the view it is in. */
	step?: TaskStep;
}

/** The records with every step named for the view: plain words for a
 * business user, who also does not see a step's raw output. */
export function labelTasks(
	records: TaskRecord[],
	business: boolean,
): TaskRecord[] {
	return records.map((record) => ({
		...record,
		label: record.step ? stepLabel(record.step, business) : record.label,
		detail:
			business && record.step && record.step.kind !== "approval"
				? undefined
				: record.detail,
		children: labelTasks(record.children, business),
	}));
}

export class TaskTree implements vscode.TreeDataProvider<TaskRecord> {
	private readonly changed = new vscode.EventEmitter<TaskRecord | undefined>();
	readonly onDidChangeTreeData = this.changed.event;
	private readonly sessions = new Map<string, TaskRecord>();
	private readonly activeRuns = new Map<string, Set<string>>();

	/** A chat of another repository (business view) must not flip the window's
	 * own Stop button, so it keeps its state to itself. */
	constructor(private readonly options: { publishContext?: boolean } = {}) {}

	private publishContext(key: string, value: boolean): void {
		if (this.options.publishContext === false) return;
		void vscode.commands.executeCommand("setContext", key, value);
	}

	start(sessionId: string, label: string): void {
		const existing = this.sessions.get(sessionId);
		if (existing) {
			existing.label = label;
			existing.state = "running";
		} else
			this.sessions.set(sessionId, {
				id: sessionId,
				label,
				state: "running",
				kind: "session",
				children: [],
			});
		this.publishContext("hitchquill.hasTasks", true);
		this.publishContext("hitchquill.running", true);
		this.changed.fire(undefined);
	}

	update(sessionId: string, event: AgentEvent, runId?: string): void {
		const root = this.sessions.get(sessionId);
		if (!root) {
			return;
		}
		if (event.type === "run_started" && runId) {
			const active = this.activeRuns.get(sessionId) ?? new Set<string>();
			active.add(runId);
			this.activeRuns.set(sessionId, active);
			root.state = "running";
		}
		if (
			event.type === "tool_request" ||
			event.type === "tool_result" ||
			event.type === "task" ||
			event.type === "approval_request" ||
			event.type === "approval"
		) {
			let id: string;
			let label: string;
			let detail: string | undefined;
			let state: TaskState;
			let step: TaskStep | undefined;
			switch (event.type) {
				case "tool_request":
					id = event.request.id;
					step = stepFromRequest(event.request);
					label = stepLabel(step);
					detail = event.reason;
					state = "running";
					break;
				case "tool_result":
					id = event.requestId;
					step = { kind: "result" };
					label = stepLabel(step);
					detail = event.result;
					state = "complete";
					break;
				case "approval_request":
					id = event.requestId;
					step = { kind: "approval", effect: event.effect };
					label = stepLabel(step);
					detail = event.reason;
					state = "waiting";
					break;
				case "approval":
					id = event.requestId;
					label = event.decision === "approved" ? "Approved" : "Declined";
					detail = event.decision;
					state = event.decision === "approved" ? "complete" : "failed";
					break;
				case "task": {
					const task = event.event;
					id = task.taskId;
					label = ("title" in task && task.title) || task.taskId;
					detail =
						"message" in task
							? task.message
							: "error" in task
								? task.error
								: task.type;
					state =
						task.type === "completed"
							? "complete"
							: task.type === "failed"
								? "failed"
								: "running";
					break;
				}
			}
			const existing = root.children.find((item) => item.id === id);
			if (existing) {
				existing.state = state;
				existing.detail = detail;
			} else {
				root.children.push({
					id,
					label,
					detail,
					state,
					kind: "task",
					children: [],
					step,
				});
			}
		}
		if (event.type === "done" || event.type === "error") {
			if (runId) this.activeRuns.get(sessionId)?.delete(runId);
			const stillRunning = (this.activeRuns.get(sessionId)?.size ?? 0) > 0;
			root.state = stillRunning
				? "running"
				: event.type === "done"
					? "complete"
					: event.cancelled
						? "cancelled"
						: "failed";
			if (event.type === "error" && !stillRunning) root.detail = event.message;
			this.publishContext("hitchquill.running", stillRunning);
		}
		this.changed.fire(undefined);
	}

	showVerification(plan: {
		base?: string;
		confidence?: string;
		checks?: Array<{
			id: string;
			label: string;
			reason: string;
			confidence: string;
		}>;
	}): void {
		this.sessions.set("verification", {
			id: "verification",
			label: `Affected verification · ${plan.base ?? "HEAD"}`,
			detail: `${plan.checks?.length ?? 0} check(s) · ${plan.confidence ?? "unknown"} confidence`,
			state: "waiting",
			kind: "verification",
			children: (plan.checks ?? []).map((check) => ({
				id: check.id,
				label: check.label,
				detail: `${check.reason} · ${check.confidence} confidence`,
				state: "waiting",
				kind: "verification",
				children: [],
			})),
		});
		this.publishContext("hitchquill.hasTasks", true);
		this.changed.fire(undefined);
	}

	clear(): void {
		this.sessions.clear();
		this.activeRuns.clear();
		this.publishContext("hitchquill.hasTasks", false);
		this.publishContext("hitchquill.running", false);
		this.changed.fire(undefined);
	}

	/** Newest-first task records (plain data) for the Library webview. */
	list(): TaskRecord[] {
		return [...this.sessions.values()].reverse();
	}

	getTreeItem(element: TaskRecord): vscode.TreeItem {
		const item = new vscode.TreeItem(
			element.label,
			element.children.length
				? vscode.TreeItemCollapsibleState.Expanded
				: vscode.TreeItemCollapsibleState.None,
		);
		item.description = element.detail;
		item.contextValue = `hitchquillTask.${element.kind}.${element.state}`;
		item.iconPath = new vscode.ThemeIcon(
			{
				running: "loading~spin",
				waiting: "question",
				complete: "pass",
				failed: "error",
				cancelled: "circle-slash",
			}[element.state],
		);
		return item;
	}

	getChildren(element?: TaskRecord): TaskRecord[] {
		return element ? element.children : [...this.sessions.values()].reverse();
	}
}
