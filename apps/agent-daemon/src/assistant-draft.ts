import { randomUUID } from "node:crypto";

/**
 * Coalesced durable checkpoints of assistant text while it streams.
 *
 * A run used to keep streamed text only in memory until the next tool call
 * or the end of the reply, so a daemon crash lost everything the model had
 * written since its last step. The draft is written under one stable message
 * id at most once per `intervalMs`, never per token. At a boundary (tool
 * call, final reply, failure) the caller takes the id and writes the
 * finished message under it, which replaces the partial in place: a run that completes never leaves a partial behind, so
 * the replayed prefix of a finished turn is unchanged.
 */
export class AssistantDraft {
	private id: string | undefined;
	private text = "";
	private writtenLength = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private pending: Promise<void> = Promise.resolve();

	constructor(
		private readonly write: (id: string, content: string) => Promise<unknown>,
		private readonly intervalMs = 1_500,
	) {}

	/** Records the full text streamed so far. At most one checkpoint is
	 * written per interval, however many chunks arrive; a reply that ends
	 * within the interval is written once, as its final message. */
	update(text: string): void {
		this.text = text;
		if (!text) return;
		this.id ??= randomUUID();
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.checkpoint();
		}, this.intervalMs);
		this.timer.unref?.();
	}

	/** Writes the current text now. */
	checkpoint(): void {
		const id = this.id;
		const content = this.text;
		if (!id || !content || content.length === this.writtenLength) return;
		this.writtenLength = content.length;
		this.pending = this.pending
			.then(() => this.write(id, content))
			.then(
				() => undefined,
				() => undefined,
			);
	}

	/** Waits for queued checkpoints and returns the id the finished message
	 * must use (a fresh one when nothing was drafted), then starts over. */
	async take(): Promise<string> {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		await this.pending;
		const id = this.id ?? randomUUID();
		this.id = undefined;
		this.text = "";
		this.writtenLength = 0;
		return id;
	}
}
