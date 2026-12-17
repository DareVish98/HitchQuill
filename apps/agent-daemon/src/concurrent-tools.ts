import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Runs read-only tool calls from one model response concurrently while
 * keeping their observable effects (session messages, client events) in the
 * original call order.
 *
 * A prefetched call runs inside its own sink. Effects it produces while
 * prefetched are queued instead of applied; when the run loop reaches that
 * call in order, `take` replays its queue (awaiting each effect) and lets the
 * rest of the call apply effects directly. A queued effect's promise
 * resolves only when it is replayed, so a call that waits on its own
 * persistence simply finishes after its turn comes.
 */

type Sink = { queue: Array<() => unknown>; flushed: boolean };

const sinks = new AsyncLocalStorage<Sink>();

/** Queues `effect` when running inside an unflushed prefetch; returns true
 * when queued (the caller must not apply it now). */
export function deferEffect(effect: () => void): boolean {
	const sink = sinks.getStore();
	if (!sink || sink.flushed) return false;
	sink.queue.push(effect);
	return true;
}

/** Runs an async effect now, or queues it until the prefetched call's turn. */
export function deferAsyncEffect<T>(effect: () => Promise<T>): Promise<T> {
	const sink = sinks.getStore();
	if (!sink || sink.flushed) return effect();
	return new Promise<T>((resolve, reject) => {
		sink.queue.push(() => effect().then(resolve, reject));
	});
}

/** Wraps `target[method]` so it goes through `deferAsyncEffect`. */
export function deferMethod<
	T extends Record<K, (...args: never[]) => Promise<unknown>>,
	K extends keyof T,
>(target: T, method: K): void {
	const original = target[method].bind(target) as (
		...args: unknown[]
	) => Promise<unknown>;
	target[method] = ((...args: unknown[]) =>
		deferAsyncEffect(() => original(...args))) as unknown as T[K];
}

export class ToolPrefetcher {
	private readonly started = new Map<
		string,
		{ sink: Sink; result: Promise<string> }
	>();

	/** Starts a call now. Its effects are held until its turn, unless it is
	 * `immediate`: then they apply as they happen, for a call whose progress
	 * should show while the calls before it are still running (sub-agents). */
	start(
		id: string,
		run: () => Promise<string>,
		options: { immediate?: boolean } = {},
	): void {
		if (this.started.has(id)) return;
		const sink: Sink = { queue: [], flushed: options.immediate === true };
		const result = options.immediate ? run() : sinks.run(sink, run);
		result.catch(() => {});
		this.started.set(id, { sink, result });
	}

	has(id: string): boolean {
		return this.started.has(id);
	}

	/** Replays the call's queued effects in order, then returns its result. */
	async take(id: string): Promise<string> {
		const entry = this.started.get(id);
		if (!entry) throw new Error(`tool call ${id} was not prefetched`);
		this.started.delete(id);
		for (;;) {
			const effect = entry.sink.queue.shift();
			if (!effect) break;
			await effect();
		}
		entry.sink.flushed = true;
		return entry.result;
	}
}
