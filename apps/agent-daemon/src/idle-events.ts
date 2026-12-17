/** Longest a custom harness may go without sending any event before the run
 * stops waiting on it (outside an approval, which waits on the person). */
export const HARNESS_IDLE_MS = 30 * 60_000;

/**
 * Passes `source` through, but fails when no event arrives for `idleMs`.
 * The clock only runs while waiting for the next event, so time the caller
 * spends handling one (an approval card, say) never counts, and it stops
 * while `paused` says the source is waiting on the person.
 */
export async function* idleBounded<T>(
	source: AsyncIterable<T>,
	options: {
		idleMs: number;
		message: string;
		/** Called with each event; true while the source waits on the person. */
		paused?: (event: T) => boolean;
	},
): AsyncGenerator<T> {
	const iterator = source[Symbol.asyncIterator]();
	let paused = false;
	try {
		while (true) {
			let timer: NodeJS.Timeout | undefined;
			const next = iterator.next();
			const result = paused
				? await next
				: await Promise.race([
						next,
						new Promise<never>((_resolve, reject) => {
							timer = setTimeout(
								() => reject(new Error(options.message)),
								options.idleMs,
							);
							timer.unref?.();
						}),
					]).finally(() => clearTimeout(timer));
			if (result.done) return;
			if (options.paused) paused = options.paused(result.value);
			yield result.value;
		}
	} finally {
		// Ends the source too (its subscription, its reader), without waiting
		// on a source that is itself stuck.
		void Promise.resolve(iterator.return?.()).catch(() => undefined);
	}
}
