/** How often, and for how long at most, a running tool call keeps its
 * sub-agent from being stopped for making no progress. */
export const KEEPALIVE_INTERVAL_MS = 30_000;
export const KEEPALIVE_MAX_MS = 60 * 60_000;

/**
 * Runs `work` and sends a heartbeat while it is pending. A command that prints
 * nothing for minutes (a test gate, a build) is working, not stuck, so the
 * five-minute no-progress limit must not stop it. The beats stop after
 * `maxMs`, when the run is cancelled, and when `work` settles, so a hung
 * command is still cut off.
 */
export async function withKeepAlive<T>(
	work: Promise<T>,
	heartbeat: () => void,
	signal: AbortSignal,
	options: { intervalMs?: number; maxMs?: number } = {},
): Promise<T> {
	const until = Date.now() + (options.maxMs ?? KEEPALIVE_MAX_MS);
	const timer = setInterval(() => {
		if (signal.aborted || Date.now() > until) clearInterval(timer);
		else heartbeat();
	}, options.intervalMs ?? KEEPALIVE_INTERVAL_MS);
	timer.unref();
	try {
		return await work;
	} finally {
		clearInterval(timer);
	}
}
