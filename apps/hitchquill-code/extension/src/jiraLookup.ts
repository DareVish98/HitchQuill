import {
	type JiraTicket,
	jiraTicketFromIssue,
	jsonFromToolResult,
} from "./jiraTickets";

/** What reading a ticket needs from the daemon: the connected tool servers,
 * and a way to call one's tool. */
export type JiraDaemon = {
	listMcp(): Promise<Array<Record<string, unknown>>>;
	callMcpTool(params: {
		id: string;
		name: string;
		arguments?: Record<string, unknown>;
	}): Promise<unknown>;
};

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

const cloudIds = new WeakMap<
	object,
	Map<string, { id: string; url?: string }>
>();

/** What the daemon said about its tool servers, for the message when none fits. */
export type AtlassianServerLookup = { id?: string; why: string };

/** The Atlassian server the person has connected, if any. A server counts
 * unless it is switched off; one that lists getJiraIssue wins, then one the
 * daemon calls connected. */
export async function findAtlassianServer(
	daemon: Pick<JiraDaemon, "listMcp">,
): Promise<AtlassianServerLookup> {
	let servers: Array<Record<string, unknown>>;
	try {
		servers = await daemon.listMcp();
	} catch (error) {
		return {
			why: `The list of tool servers could not be read: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const ids = servers.map((server) => String(server.id));
	const matches = servers.filter(
		(server) =>
			typeof server.id === "string" &&
			/atlassian|jira/i.test(server.id) &&
			server.enabled !== false,
	);
	const state = (server: Record<string, unknown>) =>
		(server.health as { state?: string } | undefined)?.state;
	const hasTool = (server: Record<string, unknown>) =>
		(
			server.health as { tools?: Array<{ name?: string }> } | undefined
		)?.tools?.some((tool) => tool.name === "getJiraIssue");
	const chosen =
		matches.find(hasTool) ??
		matches.find((server) => state(server) === "connected") ??
		matches[0];
	if (chosen) return { id: chosen.id as string, why: "" };
	return {
		why: `No enabled tool server named atlassian or jira was found (the daemon lists: ${ids.length ? ids.join(", ") : "none"}).`,
	};
}

export async function atlassianServerId(
	daemon: Pick<JiraDaemon, "listMcp">,
): Promise<string | undefined> {
	return (await findAtlassianServer(daemon)).id;
}

/** The id of the Jira site a ticket is on. The first site is used unless a
 * ticket link names its own. */
async function siteId(
	daemon: JiraDaemon,
	serverId: string,
	host: string | undefined,
): Promise<{ id: string; url?: string } | undefined> {
	const cache =
		cloudIds.get(daemon) ?? new Map<string, { id: string; url?: string }>();
	cloudIds.set(daemon, cache);
	const cacheKey = `${serverId}|${host ?? ""}`;
	const known = cache.get(cacheKey);
	if (known) return known;
	const json = jsonFromToolResult(
		await daemon.callMcpTool({
			id: serverId,
			name: "getAccessibleAtlassianResources",
			arguments: {},
		}),
	);
	// The server answers { data: { resources: [{ cloudId, url }] } }; an older
	// shape is a plain list of { id, url }.
	const listed = record(record(json)?.data)?.resources ?? json;
	const sites = (Array.isArray(listed) ? listed : []).map((site) => ({
		id:
			(site as { cloudId?: unknown; id?: unknown }).cloudId ??
			(site as { id?: unknown }).id,
		url: (site as { url?: unknown }).url,
	}));
	const chosen =
		sites.find((site) => {
			try {
				return (
					host !== undefined &&
					typeof site.url === "string" &&
					new URL(site.url).host === host
				);
			} catch {
				return false;
			}
		}) ?? sites[0];
	if (typeof chosen?.id !== "string") return undefined;
	const site = {
		id: chosen.id,
		url: typeof chosen.url === "string" ? chosen.url : undefined,
	};
	cache.set(cacheKey, site);
	return site;
}

function why(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/** Reads one ticket through the connected Atlassian server. When it cannot,
 * the answer says why (`error`), so the panel can show the reason. */
export async function fetchJiraTicket(
	daemon: JiraDaemon,
	key: string,
	url?: string,
): Promise<Omit<JiraTicket, "key" | "checkedAt"> & { error?: string }> {
	const step = { at: "listing servers" };
	try {
		const found = await findAtlassianServer(daemon);
		const serverId = found.id;
		if (!serverId) return { error: found.why };
		let host: string | undefined;
		try {
			host = url ? new URL(url).host : undefined;
		} catch {
			host = undefined;
		}
		step.at = "finding the Jira site";
		const site = await siteId(daemon, serverId, host);
		if (!site)
			return { error: `${serverId} listed no Jira site this account can use.` };
		const read = async (extra: Record<string, unknown>) =>
			jiraTicketFromIssue(
				jsonFromToolResult(
					await daemon.callMcpTool({
						id: serverId,
						name: "getJiraIssue",
						arguments: { cloudId: site.id, issueIdOrKey: key, ...extra },
					}),
				),
				key,
			);
		step.at = "reading the ticket";
		// The full view carries the custom fields the sprint is kept in.
		const ticket =
			(await read({ view: "full" }).catch(() => undefined)) ?? (await read({}));
		if (!ticket)
			return {
				error: `${serverId} answered, but not with a ticket HitchQuill could read.`,
			};
		// The answer carries no page link: it is the site's address and the key.
		return !ticket.url && site.url
			? { ...ticket, url: `${site.url.replace(/\/$/, "")}/browse/${key}` }
			: ticket;
	} catch (error) {
		return { error: `Failed ${step.at}: ${why(error)}` };
	}
}
