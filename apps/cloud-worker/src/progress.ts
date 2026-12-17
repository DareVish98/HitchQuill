import type { AgentEvent } from "@hitchquill/protocol";

/** Counters only. The control plane rejects run events that carry content
 * (prompts, responses, tool output), so progress is reported as numbers. */
export type ProgressSnapshot = {
	toolCalls: number;
	toolResults: number;
	approvalsDenied: number;
	textEvents: number;
	elapsedSeconds: number;
	/** Sub-agents the agent started, how many are still going, and how many of
	 * those are waiting for an approval (only when it started any). */
	subAgentsStarted?: number;
	subAgentsRunning?: number;
	subAgentsWaiting?: number;
};

export class ProgressTracker {
	private toolCalls = 0;
	private toolResults = 0;
	private approvalsDenied = 0;
	private textEvents = 0;
	private subAgentsStarted = 0;
	private subAgentsDone = 0;
	private subAgentsWaiting = 0;
	private dirty = false;

	constructor(
		private readonly startedAt: number,
		private readonly now: () => number = Date.now,
	) {}

	observe(event: AgentEvent): void {
		switch (event.type) {
			case "tool_request":
				this.toolCalls++;
				break;
			case "tool_result":
				this.toolResults++;
				break;
			case "text":
				this.textEvents++;
				break;
			case "task":
				if (event.event.type === "started") this.subAgentsStarted++;
				else if (
					event.event.type === "completed" ||
					event.event.type === "failed"
				)
					this.subAgentsDone++;
				else return;
				break;
			default:
				return;
		}
		this.dirty = true;
	}

	/** How many sub-agents are waiting for an approval right now. */
	setSubAgentsWaiting(count: number): void {
		if (count === this.subAgentsWaiting) return;
		this.subAgentsWaiting = count;
		this.dirty = true;
	}

	/** An action the agent asked for was refused (declined, or nobody answered). */
	noteDenied(): void {
		this.approvalsDenied++;
		this.dirty = true;
	}

	/** Returns a snapshot if anything changed since the last call. */
	take(): ProgressSnapshot | undefined {
		if (!this.dirty) return undefined;
		this.dirty = false;
		return {
			toolCalls: this.toolCalls,
			toolResults: this.toolResults,
			approvalsDenied: this.approvalsDenied,
			textEvents: this.textEvents,
			elapsedSeconds: Math.round((this.now() - this.startedAt) / 1000),
			...(this.subAgentsStarted > 0
				? {
						subAgentsStarted: this.subAgentsStarted,
						subAgentsRunning: Math.max(
							0,
							this.subAgentsStarted - this.subAgentsDone,
						),
						subAgentsWaiting: this.subAgentsWaiting,
					}
				: {}),
		};
	}
}
