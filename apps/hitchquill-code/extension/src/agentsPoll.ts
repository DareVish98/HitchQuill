/**
 * How often the Agents view asks the daemon for its sub-agent runs. It used
 * to ask every two seconds, always: with a few hundred finished runs each
 * answer is a couple of megabytes, about 70 MB a minute, which is what got the
 * window disconnected for falling behind. A run that is not going to change
 * does not need watching.
 */
const ACTIVE = new Set(["queued", "running", "waiting-approval"]);

export function agentsPollDelay(
	runs: ReadonlyArray<{ status: string }>,
	windowFocused: boolean,
): number {
	const active = runs.some((run) => ACTIVE.has(run.status));
	if (active) return windowFocused ? 2_000 : 10_000;
	return windowFocused ? 15_000 : 30_000;
}
