/** Add only standard OAuth/MCP parameters to a discovered authorization URL. */
export function addMcpAuthorizationParameters(
	authorizationUrl: URL,
	resource: URL | undefined,
	scopes: readonly string[],
): void {
	if (resource)
		authorizationUrl.searchParams.set("resource", resource.toString());
	if (scopes.length)
		authorizationUrl.searchParams.set("scope", scopes.join(" "));
	if (scopes.includes("offline_access"))
		authorizationUrl.searchParams.set("prompt", "consent");
}
