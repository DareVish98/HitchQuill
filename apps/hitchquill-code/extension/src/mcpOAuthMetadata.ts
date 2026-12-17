/**
 * Where an authorization server's metadata may live, most standard first.
 *
 * RFC 8414 puts the well-known segment between the host and the issuer's path.
 * Some MCP servers that mount their auth under a path (for example an issuer of
 * https://host/mcp) publish only at `<issuer>/.well-known/...`, which is what
 * the older MCP drafts used, so that is tried second. Every candidate stays on
 * the issuer's origin; the caller still checks the returned issuer matches.
 */
export function authorizationServerMetadataUrls(issuer: URL): URL[] {
	const path = issuer.pathname.replace(/\/$/, "");
	const standard = new URL(
		`/.well-known/oauth-authorization-server${path}`,
		issuer.origin,
	);
	if (!path) return [standard];
	return [
		standard,
		new URL(`${path}/.well-known/oauth-authorization-server`, issuer.origin),
	];
}

/** Only a missing document moves on to the next candidate; any other failure
 * (auth, server error, bad JSON) is real and is reported as it is. */
export function isMissingMetadata(error: unknown): boolean {
	return error instanceof Error && /returned HTTP 404\b/.test(error.message);
}
