/** What the worker process writes to its standard output and error is what
 * `kubectl logs` shows for the pod. This copies it, as it is written, to
 * whoever attaches (the pod's log, kept for the task's owner), without
 * changing what is printed. Text written before anyone attaches is held (up to
 * a limit) and passed on at attach, so the start-up lines are not lost. */
const MAX_HELD_CHARS = 256_000;

// biome-ignore lint/suspicious/noExplicitAny: matches both Node's stream write overloads
type Writer = (...args: any[]) => boolean;

export class PodOutputTap {
	private held = "";
	private sink: ((text: string) => void) | undefined;
	private readonly restore: Array<() => void> = [];

	/** Starts copying what `streams` write. Call once. */
	install(
		streams: Array<{ write: Writer }> = [process.stdout, process.stderr],
	): void {
		for (const stream of streams) {
			const original = stream.write;
			stream.write = ((chunk: unknown, ...rest: unknown[]) => {
				this.feed(chunk);
				return original.call(stream, chunk, ...rest);
			}) as Writer;
			this.restore.push(() => {
				stream.write = original;
			});
		}
	}

	/** Passes on what was held, then everything written from now on. */
	attach(sink: (text: string) => void): void {
		this.sink = sink;
		if (this.held) {
			const text = this.held;
			this.held = "";
			sink(text);
		}
	}

	/** Stops copying and puts the streams back as they were. */
	uninstall(): void {
		for (const undo of this.restore.splice(0)) undo();
		this.sink = undefined;
	}

	private feed(chunk: unknown): void {
		const text =
			typeof chunk === "string"
				? chunk
				: chunk instanceof Uint8Array
					? Buffer.from(chunk).toString("utf8")
					: "";
		if (!text) return;
		if (this.sink) {
			try {
				this.sink(text);
			} catch {
				// Copying output must never break printing it.
			}
			return;
		}
		this.held += text;
		if (this.held.length > MAX_HELD_CHARS)
			this.held = this.held.slice(this.held.length - MAX_HELD_CHARS);
	}
}
