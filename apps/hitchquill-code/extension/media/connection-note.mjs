/**
 * The business window's connection note. It is a pure function of the
 * connection state and how long the outage has lasted, so it can never go stale:
 * when the state says connected there is nothing to show. A short reconnect
 * (the common case after a daemon restart) shows nothing at all.
 */
export const SHOW_AFTER_MS = 8_000;
export const OFFER_RESTART_AFTER_MS = 90_000;
export const BACK_VISIBLE_MS = 3_000;

const RESTART = { label: "Restart HitchQuill", type: "restartHitchQuill" };

/**
 * @param {{ state: "connected" | "disconnected" | "reconnecting";
 *           outageMs: number;
 *           startupFailure?: { text: string; actions?: Array<{ label: string; type: string }> } }} input
 * @returns {{ note?: { text: string; actions: Array<{ label: string; type: string }> };
 *             recheckInMs?: number }}
 */
export function connectionNote(input) {
	const { state, outageMs, startupFailure } = input;
	// A start that failed is shown until it has been fixed, whatever the socket says.
	if (startupFailure)
		return {
			note: {
				text: startupFailure.text,
				actions: startupFailure.actions ?? [RESTART],
			},
		};
	if (state === "connected") return {};
	if (state === "disconnected")
		return {
			note: {
				text: "HitchQuill can't reconnect right now. Your chats are safe. Restarting usually fixes it.",
				actions: [RESTART],
			},
		};
	if (outageMs < SHOW_AFTER_MS)
		return { recheckInMs: SHOW_AFTER_MS - outageMs };
	const offerRestart = outageMs >= OFFER_RESTART_AFTER_MS;
	return {
		note: {
			text: "HitchQuill lost its connection and is reconnecting. Your chats are safe.",
			actions: offerRestart ? [RESTART] : [],
		},
		...(offerRestart ? {} : { recheckInMs: OFFER_RESTART_AFTER_MS - outageMs }),
	};
}
