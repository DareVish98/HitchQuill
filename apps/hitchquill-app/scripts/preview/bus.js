// The preview's stand-in for the app's event channel.
const listeners = new Set();

/** @param {Record<string, unknown>} message */
export function emit(message) {
	for (const listener of listeners) listener(message);
}

/** @param {(message: any) => void} listener */
export function listen(listener) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** @param {number} ms */
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const now = Date.now();
/** An ISO time `minutes` ago. @param {number} minutes */
export const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
