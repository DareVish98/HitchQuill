// Words and small calculations for the Library's Connectors tab, kept apart
// from the page so they can be tested without a browser.

/** The daemon gives up on one request after this long (packages/core/src/mcp.ts). */
export const MCP_REQUEST_SECONDS = 30;

/** True when the server was reached but never answered. */
export function isTimeoutError(raw) {
	return /timed out/i.test(String(raw ?? ""));
}

/**
 * A server's raw error as a sentence a person can act on, and a short hint on
 * what to try. The raw text itself belongs under "Technical details".
 */
export function plainMcpError(raw, options = {}) {
	const text = String(raw ?? "");
	if (isTimeoutError(text))
		return {
			summary: `The server didn't answer within ${MCP_REQUEST_SECONDS} seconds.`,
			hint: "Retry, or sign in again if your session may have expired.",
		};
	if (
		/\b(?:401|403|unauthorized|forbidden|invalid_token|insufficient_scope)\b/i.test(
			text,
		)
	) {
		// A server that has never been signed in to refuses its first try with
		// the same 401. There is no saved sign-in to reject: the browser opens to
		// make one, and this clears when it is done.
		if (options.neverSignedIn)
			return {
				summary: "Sign in to connect this server.",
				hint: "Your browser opens to sign in. This clears when you finish.",
			};
		return {
			summary: "The server rejected your saved sign-in.",
			hint: "Sign in again to get a fresh one.",
		};
	}
	if (/not trusted/i.test(text))
		return {
			summary:
				"This server isn't trusted yet, so HitchQuill won't connect to it.",
			hint: "Trust this workspace, then retry.",
		};
	if (
		/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|getaddrinfo|fetch failed|network/i.test(
			text,
		)
	)
		return {
			summary: "HitchQuill couldn't reach the server.",
			hint: "Check your connection or VPN, then retry.",
		};
	if (/\b5\d\d\b/.test(text))
		return {
			summary: "The server reported a problem on its side.",
			hint: "Try again in a moment.",
		};
	return {
		summary: "The connection failed.",
		hint: "Retry, or open Technical details for the exact error.",
	};
}

/** A status chip's label, as the end of "<name> …". */
export function attentionPhrase(label) {
	switch (label) {
		case "Not responding":
			return "isn't responding";
		case "Not connected":
			return "isn't connected";
		case "Session expired":
			return "needs you to sign in again";
		case "Sign-in needed":
			return "needs you to sign in";
		case "Token needed":
			return "needs an access token";
		case "Token rejected":
			return "rejected its access token";
		default:
			return "needs attention";
	}
}

/** An address without anything after the path: a query string can carry a key. */
export function safeAddress(url) {
	if (!url) return undefined;
	try {
		const parsed = new URL(url);
		return `${parsed.origin}${parsed.pathname}`;
	} catch {
		return undefined;
	}
}

/**
 * What the row shows, as plain text for a bug report or a chat message.
 * `status` is the row's status; nothing here is a secret (errors are already
 * redacted by the daemon and the address has no query).
 */
export function diagnosticsText(server, authType, status) {
	const health = server.health ?? {};
	const lines = [
		`Connector: ${server.id}`,
		`Status: ${status?.text ?? server.state ?? "unknown"}`,
		`State: ${server.state ?? "unknown"}`,
		`Sign-in: ${authType === "token" ? "access token" : "browser sign-in"}`,
		safeAddress(server.url) ? `Address: ${safeAddress(server.url)}` : null,
		`Tools: ${Array.isArray(server.tools) ? server.tools.length : 0}`,
		health.lastConnectedAt ? `Last connected: ${health.lastConnectedAt}` : null,
		health.lastDisconnectedAt
			? `Last disconnected: ${health.lastDisconnectedAt}`
			: null,
		health.lastError ? `Error: ${health.lastError}` : null,
	];
	return lines.filter(Boolean).join("\n");
}

/**
 * What a server looked like when Retry was pressed. When any of this changes
 * the daemon has said something new, and the local "Connecting…" gives way to it.
 */
export function serverSignature(server) {
	const health = server?.health ?? {};
	return [
		server?.state,
		health.lastError,
		health.lastConnectedAt,
		health.lastDisconnectedAt,
	].join("|");
}

/** "Trying for 12s", or "Waiting for sign-in · 12s" while the browser is open. */
export function elapsedText(kind, startedAt, now = Date.now()) {
	const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
	return kind === "signin"
		? `Waiting for the browser · ${seconds}s`
		: `Trying for ${seconds}s`;
}
