/**
 * Waits for a browser sign-in to finish. The daemon tells this window when the
 * token arrives, but that message can be missed: the sign-in may have been
 * started in another window, or a daemon that was restarted meanwhile. So the
 * stored token is also looked for every couple of seconds, and whichever
 * shows up first ends the wait.
 */
export type SignInSource = {
	onArtifactAuthChanged(
		listener: (update: { serverUrl: string; token: string | null }) => void,
	): { dispose(): void };
	storedArtifactToken(): Promise<string | undefined>;
};

export const SIGN_IN_POLL_MS = 2_000;
export const SIGN_IN_WAIT_MS = 5 * 60_000;

export function waitForSignedIn(
	source: SignInSource,
	options: {
		timeoutMs?: number;
		pollMs?: number;
		/** True once the person gave up (a closed notification). */
		cancelled?: () => boolean;
	} = {},
): Promise<boolean> {
	const timeoutMs = options.timeoutMs ?? SIGN_IN_WAIT_MS;
	const pollMs = options.pollMs ?? SIGN_IN_POLL_MS;
	return new Promise((resolve) => {
		let settled = false;
		let poll: ReturnType<typeof setInterval> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const listener = source.onArtifactAuthChanged((update) => {
			if (update.token) finish(true);
		});
		function finish(result: boolean): void {
			if (settled) return;
			settled = true;
			if (poll) clearInterval(poll);
			if (timer) clearTimeout(timer);
			listener.dispose();
			resolve(result);
		}
		timer = setTimeout(() => finish(false), timeoutMs);
		poll = setInterval(() => {
			if (options.cancelled?.()) return finish(false);
			source.storedArtifactToken().then(
				(token) => {
					if (token) finish(true);
				},
				() => undefined,
			);
		}, pollMs);
	});
}
