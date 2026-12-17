/** The address of each HTTP MCP server HitchQuill has read from its config, so the
 * Library can tell that a server someone added is the same service as one in
 * their organisation's catalog. The daemon doesn't report addresses. */
let urls = new Map<string, string>();

export function rememberMcpUrls(next: Map<string, string>): void {
	urls = next;
}

export function mcpUrlFor(id: string): string | undefined {
	return urls.get(id);
}
