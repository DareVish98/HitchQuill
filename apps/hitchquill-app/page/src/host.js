// The page's door to the app (src/preload.ts): `request(kind, fields)` and
// `on(topic, listener)`. Electron wraps a refused request as "Error invoking
// remote method 'hq:request': Error: …"; callers get only the reason.

const bridge = /** @type {any} */ (window).hq;
const listeners = new Map();

bridge.onEvent((message) => {
	for (const listener of listeners.get(message?.topic) ?? []) listener(message);
});

/** @param {string} kind @param {Record<string, unknown>} [fields] */
export async function request(kind, fields = {}) {
	try {
		return await bridge.request({ ...fields, kind });
	} catch (error) {
		throw new Error(
			String(/** @type {any} */ (error)?.message ?? error).replace(
				/^Error invoking remote method '[^']+': (?:Error: )?/,
				"",
			),
		);
	}
}

/** @param {string} topic @param {(message: any) => void} listener */
export function on(topic, listener) {
	const set = listeners.get(topic) ?? new Set();
	set.add(listener);
	listeners.set(topic, set);
	return () => set.delete(listener);
}
