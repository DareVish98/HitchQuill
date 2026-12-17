/** Keys whose values are credentials, wherever they sit in a message. */
const SECRET_KEY =
	/token|secret|password|passwd|authorization|api[-_]?key|private[-_]?key|credential|refresh/i;

/**
 * A copy of `value` that is safe to print: every value under a key that names
 * a credential (a provider token, a client secret, an Authorization header) is
 * replaced. `--verbose` prints every message sent to and from the daemon, and
 * a provider profile built from DATABRICKS_TOKEN or DATABRICKS_CLIENT_SECRET
 * is one of them.
 */
export function redactForLog(value: unknown, depth = 0): unknown {
	if (depth > 12) return "[…]";
	if (Array.isArray(value))
		return value.map((item) => redactForLog(item, depth + 1));
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([key, inner]) => [
				key,
				SECRET_KEY.test(key) && inner !== null && inner !== undefined
					? "[redacted]"
					: redactForLog(inner, depth + 1),
			]),
		);
	if (typeof value === "string")
		return value.replace(
			/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
			"Bearer [redacted]",
		);
	return value;
}

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)$|\.localhost$/i;

/**
 * The control plane address, checked before a token is sent to it: the API
 * token goes in an Authorization header, so it must travel over https. Plain
 * http is accepted only for a machine's own address (a local server).
 */
export function secureApiUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`HITCHQUILL_API_URL is not a web address: ${raw}`);
	}
	if (url.protocol === "https:") return raw;
	if (url.protocol === "http:" && LOCAL_HOST.test(url.hostname)) return raw;
	throw new Error(
		"HITCHQUILL_API_URL must be an https address (plain http is only accepted for localhost), because the API token is sent to it",
	);
}
