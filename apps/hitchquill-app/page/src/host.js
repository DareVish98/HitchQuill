// The page's door to the app (src/preload.ts): `request(kind, fields)` and
// `on(topic, listener)`. Electron wraps a refused request as "Error invoking
// remote method 'hq:request': Error: …"; callers get only the reason.
//
// In the app, `window.hq.peers` (when the server has cloud workspaces) adds
// the person's cloud workspace and other computers: requests then go through
// a Hosts router (hosts.js), so the sidebar shows every place's chats. In the
// browser, web/boot.js sets up the router itself and `window.hq` is already it.

import { sharedReads } from "./dedupe.js";
import { Hosts } from "./hosts.js";
import { peerHosts } from "./peers.js";
import { noteCached, timeRequest } from "./perf.js";

const own = /** @type {any} */ (window).hq;
/** @type {Hosts | undefined} */
const appHosts = own?.peers ? new Hosts() : undefined;
if (appHosts) peerHosts(appHosts, own);
const bridge = appHosts ? appHosts.bridge() : own;
const listeners = new Map();

bridge.onEvent((message) => {
	for (const listener of listeners.get(message?.topic) ?? []) listener(message);
});

/** The router, when this page has several hosts (the app with peers, or the
 * browser's boot); otherwise undefined.
 * @returns {Hosts | undefined} */
export function pageHosts() {
	return appHosts ?? /** @type {any} */ (window).hqWeb?.hosts;
}

/** @param {string} kind @param {Record<string, unknown>} fields */
async function send(kind, fields) {
	const done = timeRequest(kind);
	try {
		return await bridge.request({ ...fields, kind });
	} finally {
		done();
	}
}
let sent = 0;
const shared = sharedReads((kind, fields) => {
	sent++;
	return send(kind, fields);
});

/** @param {string} kind @param {Record<string, unknown>} [fields] */
export async function request(kind, fields = {}) {
	const before = sent;
	const answer = shared(kind, fields);
	// The same read already on its way: this one waits for its answer.
	if (sent === before) noteCached(kind);
	try {
		return await answer;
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
