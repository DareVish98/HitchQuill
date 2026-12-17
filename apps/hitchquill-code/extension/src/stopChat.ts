export type StopOutcome =
	| "stopped"
	| "idle"
	| "force-stopped"
	| "unreachable"
	| "stuck";

export type StopOptions = {
	/** The UI's own sign that the run ended, when it has one. */
	uiEnded?: () => boolean;
	/** The person pressed Stop again: end the run now. */
	shouldForce?: () => boolean;
	onStage?: (stage: "stopping" | "forcing") => void;
	timing?: { patienceMs?: number; forceMs?: number; pollMs?: number };
};

/**
 * Stops a chat and makes sure it did. Asks the daemon to stop, checks the
 * chat really went quiet, and escalates to ending the run when it doesn't (a
 * stop that quietly did nothing used to leave the chat looking busy for
 * good). "unreachable" and "stuck" are the only outcomes where it did not
 * stop, and the caller should say so.
 *
 * `cancel(force)` asks the daemon to stop the chat and says whether anything
 * was running; asking again is cheap and idempotent, so it doubles as the
 * check that nothing is left.
 */
export async function stopChat(
	cancel: (force: boolean) => Promise<boolean>,
	options: StopOptions = {},
): Promise<StopOutcome> {
	const {
		patienceMs = 8_000,
		forceMs = 5_000,
		pollMs = 600,
	} = options.timing ?? {};
	const sleep = (ms: number) =>
		new Promise<void>((resolve) => setTimeout(resolve, ms));
	// true: nothing is left running; false: still running.
	const quiet = async (force = false): Promise<boolean | "unreachable"> => {
		try {
			return !(await cancel(force));
		} catch {
			return "unreachable";
		}
	};
	options.onStage?.("stopping");
	const first = await quiet();
	if (first === "unreachable") return "unreachable";
	if (first) return "idle";
	const waitUntilQuiet = async (
		limitMs: number,
		patient: boolean,
	): Promise<boolean> => {
		const deadline = Date.now() + limitMs;
		while (Date.now() < deadline) {
			// Pressing Stop again cuts the patient wait short, once.
			if (patient && options.shouldForce?.()) return false;
			await sleep(pollMs);
			if (options.uiEnded?.()) return true;
			if ((await quiet()) === true) return true;
		}
		return false;
	};
	if (await waitUntilQuiet(patienceMs, true)) return "stopped";
	options.onStage?.("forcing");
	const forced = await quiet(true);
	if (forced === "unreachable") return "unreachable";
	if (forced) return "force-stopped";
	if (await waitUntilQuiet(forceMs, false)) return "force-stopped";
	return "stuck";
}
