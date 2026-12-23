// Where this page's requests are answered, and so what they may do there
// (browser-limits.js). In the app the page's own host is "local": no limits.
import { REASON } from "./browser-limits.js";
import { pageHosts } from "./host.js";

/** Whether this page is a browser tab (the web app), not the app's window. */
export function inBrowserTab() {
	return Boolean(/** @type {any} */ (globalThis).hqWeb);
}

/**
 * The rules the host that answers a request about `target` (its folder,
 * chat, city or host) applies to it: "local" (the app's own host),
 * "computer" (a computer reached from a tab) or "cloud".
 * @param {Record<string, unknown>} [target]
 * @returns {"local" | "computer" | "cloud"}
 */
export function policyFor(target = {}) {
	const hosts = pageHosts();
	if (!hosts) return inBrowserTab() ? "computer" : "local";
	/** @type {any} */
	let host;
	try {
		host = hosts.route({ kind: "probe", ...target }).host;
	} catch {
		host = hosts.primary;
	}
	if (!host) return inBrowserTab() ? "computer" : "local";
	if (!inBrowserTab() && host === hosts.primary) return "local";
	return host.environment === "cloud" ? "cloud" : "computer";
}

/** A short reason a control is left out under `policy`, or undefined. */
export function reasonFor(/** @type {string} */ policy) {
	return policy === "local" ? undefined : REASON[policy];
}

/** Desktop-only (Finder, pickers, the app's own windows): never from a tab. */
export const DESKTOP_ONLY = "This needs HitchQuill on the computer";
