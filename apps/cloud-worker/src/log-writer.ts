import type { AgentEvent } from "@hitchquill/protocol";
import { maskSecrets, summarizeApproval } from "./approval.js";

/** The most one upload carries (the control plane refuses more than 64 000). */
const MAX_UPLOAD_BYTES = 48_000;
/** Text waiting to be sent when the control plane cannot be reached: past this,
 * the oldest is dropped, so a long outage cannot grow the pod's memory. */
const MAX_WAITING_BYTES = 512_000;
/** What one tool call may add to the log; the rest is skipped with a note. */
const MAX_TOOL_OUTPUT_BYTES = 200_000;
/** A line this long is cut where it is, rather than held back for its end. */
const MAX_LINE_CHARS = 4_000;
const RESULT_PREVIEW_CHARS = 800;
/** How a sub-agent's own thinking and steps are marked in the log; the task
 * view shows them under that sub-agent. */
const SUB_THOUGHT = "↳∴";
const SUB_STEP = "↳▶";
const SUB_STEP_DONE = "↳◀";
const SUB_THOUGHT_CHARS = 1_500;
const nowMs = () => Date.now();
/** Most of one thought kept in the log. */
const MAX_THINKING_CHARS = 8_000;

export type LogSender = (text: string) => Promise<{ stored: boolean }>;

export type LogWriterOptions = {
	send: LogSender;
	/** Values to hide wherever they appear (the pod's own tokens), on top of
	 * what looks like a secret by its name or shape. */
	secretValues?: readonly string[];
	log?: (message: string) => void;
};

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** What the pod prints, as lines of text: what the agent said, each step it
 * took, and what commands printed. Written for a person (or the agent) reading
 * it later, not as a record of the protocol. Secrets are hidden here, before
 * anything leaves the pod; whole lines only are sent, so one is never cut in
 * the middle of a token.
 *
 * Best effort: a failure to send never changes what the task does. */
export class LogWriter {
	/** Complete, masked lines waiting to be sent. */
	private ready: string[] = [];
	private readyBytes = 0;
	/** The agent's words so far on a line that is not finished. */
	private partial = "";
	private stopped = false;
	private flushing: Promise<void> | undefined;
	private readonly toolNames = new Map<string, string>();
	/** A sub-agent's name by its id, and when its progress was last written. */
	private readonly subAgents = new Map<string, { title: string; at: number }>();
	private readonly toolBytes = new Map<string, number>();
	private readonly streamed = new Set<string>();
	private sortedSecrets: readonly string[] = [];
	private sortedFrom = -1;
	private thinking = "";
	private thinkingCut = false;

	constructor(private readonly options: LogWriterOptions) {}

	/** The values to hide, longest first so a value that contains another is
	 * hidden whole. `options.secretValues` may grow while the task runs (a
	 * renewed sign-in token), so it is read again when its length changes. */
	private get secretValues(): readonly string[] {
		const source = this.options.secretValues ?? [];
		if (source.length !== this.sortedFrom) {
			this.sortedSecrets = [...source]
				.filter((value) => value.length >= 8)
				.sort((left, right) => right.length - left.length);
			this.sortedFrom = source.length;
		}
		return this.sortedSecrets;
	}

	/** True once the control plane said it keeps no logs: nothing more is sent. */
	get disabled(): boolean {
		return this.stopped;
	}

	observe(event: AgentEvent): void {
		if (this.stopped) return;
		// Thinking streams in pieces; it is written whole when what it led to
		// (words, a step, a sub-agent) arrives.
		if (event.type === "reasoning") {
			if (this.thinking.length < MAX_THINKING_CHARS)
				this.thinking += event.text;
			else this.thinkingCut = true;
			return;
		}
		this.endThinking();
		switch (event.type) {
			case "text":
				this.addText(event.text);
				return;
			case "tool_request": {
				const line = describeRequest(event.request);
				this.toolNames.set(event.request.id, line);
				this.endLine();
				this.addLine(`▶ ${line}`);
				return;
			}
			case "tool_output": {
				this.endLine();
				this.streamed.add(event.requestId);
				const used = this.toolBytes.get(event.requestId) ?? 0;
				if (used > MAX_TOOL_OUTPUT_BYTES) return;
				const size = bytes(event.data);
				this.toolBytes.set(event.requestId, used + size);
				if (used + size > MAX_TOOL_OUTPUT_BYTES) {
					this.addText(event.data.slice(0, 2_000));
					this.endLine();
					this.addLine("  … (more output from this step is not kept)");
					return;
				}
				this.addText(event.data);
				this.endLine();
				return;
			}
			case "tool_result": {
				this.endLine();
				const seconds =
					event.durationMs === undefined
						? ""
						: ` in ${(event.durationMs / 1_000).toFixed(1)}s`;
				if (this.streamed.has(event.requestId)) {
					// The output was already written line by line; the result line
					// says whether the command worked, so a reader can tell.
					const failure = streamedFailure(event.result);
					this.addLine(
						failure ? `◀ failed: ${failure}${seconds}` : `◀ done${seconds}`,
					);
				} else {
					const text = event.result.trim();
					const shown =
						text.length > RESULT_PREVIEW_CHARS
							? `${text.slice(0, RESULT_PREVIEW_CHARS)} … (${text.length - RESULT_PREVIEW_CHARS} more characters)`
							: text;
					this.addLine(
						`◀ ${shown ? shown.replace(/\n/g, "\n  ") : "done"}${seconds}`,
					);
				}
				this.toolNames.delete(event.requestId);
				this.toolBytes.delete(event.requestId);
				this.streamed.delete(event.requestId);
				return;
			}
			case "approval_request":
				this.endLine();
				this.addLine(`? asked for approval: ${summarizeApproval(event)}`);
				return;
			case "task": {
				// A sub-agent: when it starts, what it is doing now and then, and how
				// it ended, so the task does not look idle while its helpers work.
				const task = event.event;
				this.endLine();
				if (task.type === "started") {
					const title = task.title.replace(/\s+/g, " ").trim();
					this.subAgents.set(task.taskId, { title, at: 0 });
					this.addLine(`▷ sub-agent: ${title}`);
				} else if (task.type === "progress") {
					const known = this.subAgents.get(task.taskId);
					const message = task.message.replace(/\s+/g, " ").trim();
					if (!known || !message) {
						// Nothing to attach it to, or nothing to say.
					} else if (task.kind === "thinking") {
						// What the sub-agent is thinking, so it can be read as in a chat.
						this.addLine(
							`${SUB_THOUGHT} ${known.title}: ${message.slice(0, SUB_THOUGHT_CHARS)}`,
						);
					} else if (/^Running /.test(message)) {
						// Each step it takes, when it starts and when it is done.
						this.addLine(
							`${SUB_STEP} ${known.title}: ${message.slice("Running ".length).slice(0, 300)}`,
						);
					} else if (/^Finished /.test(message)) {
						const what = message.slice("Finished ".length).split("::")[0] ?? "";
						this.addLine(
							`${SUB_STEP_DONE} ${known.title}: ${what.trim().slice(0, 300)}`,
						);
					} else if (nowMs() - known.at >= 30_000) {
						// Anything else is chatty: one line per sub-agent every 30 seconds.
						known.at = nowMs();
						// One line: a message that carries a step's output (JSON, a
						// listing) would otherwise spill into the log as loose text.
						this.addLine(`↳ ${known.title}: ${message.slice(0, 200)}`);
					}
				} else {
					const title = this.subAgents.get(task.taskId)?.title ?? task.taskId;
					this.addLine(
						task.type === "completed"
							? `◁ sub-agent done: ${title}`
							: `◁ sub-agent failed: ${title}: ${task.error.replace(/\s+/g, " ").slice(0, 200)}`,
					);
				}
				return;
			}
			case "error":
				this.endLine();
				this.addLine(`! error: ${event.message}`);
				return;
			default:
				return;
		}
	}

	/** Text exactly as it was written (the pod's own output): split into lines,
	 * masked like the rest, with the last line held until it is finished. */
	text(raw: string): void {
		if (this.stopped) return;
		this.addText(raw);
	}

	/** A line of the worker's own, for something that is not an agent event. */
	note(text: string): void {
		if (this.stopped) return;
		this.endLine();
		this.addLine(`· ${text}`);
	}

	private addText(text: string): void {
		this.partial += text;
		let newline = this.partial.indexOf("\n");
		while (newline >= 0) {
			this.addLine(this.partial.slice(0, newline));
			this.partial = this.partial.slice(newline + 1);
			newline = this.partial.indexOf("\n");
		}
		while (this.partial.length > MAX_LINE_CHARS) {
			this.addLine(this.partial.slice(0, MAX_LINE_CHARS));
			this.partial = this.partial.slice(MAX_LINE_CHARS);
		}
	}

	/** The model's thinking since the last event, each line marked "∴ ". */
	private endThinking(): void {
		const text = this.thinking.slice(0, MAX_THINKING_CHARS).trim();
		const cut = this.thinkingCut;
		this.thinking = "";
		this.thinkingCut = false;
		if (!text) return;
		this.endLine();
		for (const line of text.split("\n"))
			this.addLine(`∴ ${line.slice(0, MAX_LINE_CHARS)}`.trimEnd());
		if (cut) this.addLine("∴ … (the rest of this thought is not kept)");
	}

	private endLine(): void {
		if (!this.partial) return;
		this.addLine(this.partial);
		this.partial = "";
	}

	private addLine(line: string): void {
		let masked = maskSecrets(line);
		for (const value of this.secretValues)
			masked = masked.split(value).join("***");
		this.ready.push(masked);
		this.readyBytes += bytes(masked) + 1;
		while (this.readyBytes > MAX_WAITING_BYTES && this.ready.length > 1) {
			const dropped = this.ready.shift() as string;
			this.readyBytes -= bytes(dropped) + 1;
		}
	}

	/** Bytes of finished lines waiting to go. */
	get waiting(): number {
		return this.readyBytes;
	}

	/** Sends what is waiting. `final` also sends a last line that is not
	 * finished. Never throws. */
	flush(final = false): Promise<void> {
		// One at a time, in order.
		const run = (this.flushing ?? Promise.resolve()).then(() =>
			this.sendAll(final),
		);
		this.flushing = run.catch(() => undefined);
		return run.catch(() => undefined);
	}

	private async sendAll(final: boolean): Promise<void> {
		if (final) {
			this.endThinking();
			this.endLine();
		}
		while (!this.stopped && this.ready.length > 0) {
			const lines: string[] = [];
			let size = 0;
			while (this.ready.length > 0) {
				const next = this.ready[0] as string;
				const nextSize = bytes(next) + 1;
				if (size > 0 && size + nextSize > MAX_UPLOAD_BYTES) break;
				// A single line over the limit is cut so it can go at all.
				const line =
					nextSize > MAX_UPLOAD_BYTES
						? next.slice(0, Math.floor(MAX_UPLOAD_BYTES / 4))
						: next;
				lines.push(line);
				size += bytes(line) + 1;
				this.ready.shift();
				this.readyBytes -= nextSize;
			}
			const text = `${lines.join("\n")}\n`;
			try {
				const result = await this.options.send(text);
				if (!result.stored) {
					this.stopped = true;
					this.ready = [];
					this.readyBytes = 0;
					this.options.log?.("logs are switched off; not sending any more");
				}
			} catch (error) {
				// Keep it for the next try (within the limit above) and stop for now.
				this.ready.unshift(...lines);
				this.readyBytes += size;
				this.options.log?.(
					`could not send the log: ${error instanceof Error ? error.message : String(error)}`,
				);
				return;
			}
		}
	}
}

/** Why a command whose output was streamed did not work, from its result;
 * nothing when it worked. */
export function streamedFailure(result: string): string | undefined {
	const head = result.trim().slice(0, 400);
	const failed = /^Tool failed:\s*(.*)/i.exec(head.split("\n", 1)[0] ?? "");
	if (failed) return (failed[1] || "the tool failed").slice(0, 200);
	const code = /exited with (-?\d+)/i.exec(head);
	if (code && code[1] !== "0") return `exited with ${code[1]}`;
	if (/timed out/i.test(head)) return "timed out";
	return undefined;
}

/** One line saying what a tool call is, without file contents. */
/** What a wait waits on and for how long at most, so a long wait can be told
 * from a stuck one: "waitFor $ gh pr checks 12 · until /pass/ · every 30s,
 * up to 30m". */
function describeWait(fields: Record<string, unknown>): string {
	const text = (value: unknown) =>
		typeof value === "string" && value ? value : undefined;
	const args = Array.isArray(fields.args) ? fields.args.map(String) : [];
	const command = text(fields.command)
		? [String(fields.command), ...args].join(" ")
		: undefined;
	const what =
		fields.condition === "file"
			? `file ${text(fields.path) ?? "?"}`
			: fields.condition === "process"
				? `process ${text(fields.processId) ?? "?"}`
				: fields.condition === "task"
					? `sub-agent ${text(fields.taskId) ?? "?"}`
					: `$ ${(command ?? "?").slice(0, 300)}`;
	const until =
		fields.condition === "command" || fields.condition === undefined
			? text(fields.successPattern)
				? ` · until /${text(fields.successPattern)}/`
				: typeof fields.successExitCode === "number"
					? ` · until it exits ${fields.successExitCode}`
					: fields.until === "stable"
						? " · until its output stops changing"
						: fields.until === "change"
							? " · until its output changes"
							: " · until it succeeds"
			: "";
	const every =
		typeof fields.intervalSeconds === "number" ? fields.intervalSeconds : 30;
	const most =
		typeof fields.timeoutSeconds === "number" ? fields.timeoutSeconds : 1_800;
	const span = (seconds: number) =>
		seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
	return `waitFor ${what}${until} · every ${span(every)}, up to ${span(most)}`;
}

export function describeRequest(
	request: Extract<AgentEvent, { type: "tool_request" }>["request"],
): string {
	const fields = request as Record<string, unknown>;
	if (request.tool === "run") {
		const args = Array.isArray(fields.args) ? (fields.args as unknown[]) : [];
		const line = [String(fields.command ?? ""), ...args.map(String)].join(" ");
		return `$ ${line.length > 600 ? `${line.slice(0, 597)}...` : line}`;
	}
	if (request.tool === "waitFor") return describeWait(fields);
	const target = [fields.path, fields.query, fields.pattern, fields.url]
		.find((value) => typeof value === "string" && value)
		?.toString();
	return `${request.tool}${target ? ` ${target.slice(0, 300)}` : ""}`;
}
