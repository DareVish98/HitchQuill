/**
 * Wall-clock safety net for waiting on a run's real completion signal (a
 * `done`/`error` event, an RPC response, a persisted row).
 *
 * These are integration tests: a single prompt spawns Git, shell commands,
 * SQLite writes and loopback HTTP harnesses. That work takes ~0.4 s on an idle
 * machine and several times longer when the whole suite runs in parallel
 * workers. The old helpers counted a fixed number of 5 ms polls (200 polls,
 * roughly one second), so a correct run that simply finished late failed the
 * test. The deadline here is measured in real time and is generous on purpose:
 * it only turns a genuinely stuck run into a readable failure.
 */
const WAIT_DEADLINE_MS = 15_000;

export async function waitFor(
	predicate: () => boolean | Promise<boolean>,
	options: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<void> {
	const {
		timeoutMs = WAIT_DEADLINE_MS,
		intervalMs = 5,
		what = "server event",
	} = options;
	const deadline = Date.now() + timeoutMs;
	while (true) {
		if (await predicate()) return;
		if (Date.now() >= deadline)
			throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}
