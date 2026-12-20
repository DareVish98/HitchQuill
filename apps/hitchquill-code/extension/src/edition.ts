/**
 * Business and developer editions. Everything here is plain data and pure
 * functions, so it can be tested without the editor. The edition comes from
 * the control plane at sign-in; it changes what the window shows, never what
 * the agent is allowed to do.
 */

export type Edition = "business" | "developer";

export type CatalogEntry = {
	id: string;
	kind: "mcp" | "skill";
	name: string;
	description: string;
	url?: string;
	command?: string;
	args?: string[];
	authType: "none" | "oauth" | "token" | "databricks";
	/** For a token connector: the header the token travels in (X-Api-Token). */
	tokenHeader?: string;
	/**
	 * A pre-registered OAuth app, for servers without dynamic client
	 * registration (Slack). Public PKCE client: no secret is stored here.
	 */
	oauthClientId?: string;
	oauthAuthorizationUrl?: string;
	oauthTokenUrl?: string;
	oauthScopes?: string[];
	oauthRedirectUri?: string;
	defaultEnabled: boolean;
};

export const GENERAL_CATEGORIES = [
	"planning",
	"implementation",
	"documentation",
	"exploration",
] as const;
export const BUSINESS_CATEGORIES = [
	"spreadsheet",
	"document",
	"presentation",
	"dashboard",
	"campaign-review",
	"plan",
	"script",
	"quick-answer",
] as const;

/** The four general chains are required; business task types are optional. */
export type RoutingTable = Record<
	(typeof GENERAL_CATEGORIES)[number],
	string[]
> &
	Partial<Record<(typeof BUSINESS_CATEGORIES)[number], string[]>>;

export type EditionPolicy = {
	edition: Edition;
	roles: string[];
	routingTable: RoutingTable | null;
	/** Whether suggested memory may be used. Always on for developers; for
	 * business users an administrator turns it on. */
	learnedMemory: boolean;
};

let current: Edition = "developer";
const listeners = new Set<(edition: Edition) => void>();

/** The edition the window is in right now. Developer until sign-in says otherwise. */
export function currentEdition(): Edition {
	return current;
}

export function isBusiness(): boolean {
	return current === "business";
}

export function setEdition(edition: Edition): void {
	if (edition === current) return;
	current = edition;
	for (const listener of listeners) listener(edition);
}

export function onEditionChanged(
	listener: (edition: Edition) => void,
): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

let routing: RoutingTable | null = null;

/** The admin routing table last served by the control plane, if any. */
export function currentRoutingTable(): RoutingTable | null {
	return routing;
}

export function setRoutingTable(table: RoutingTable | null): void {
	routing = table;
}

let learnedMemory = true;

/** Whether the organisation allows suggested memory in this window. */
export function learnedMemoryAllowed(): boolean {
	return learnedMemory;
}

export function setLearnedMemoryAllowed(allowed: boolean): void {
	learnedMemory = allowed;
}

export function parseEdition(value: unknown): Edition {
	return value === "business" ? "business" : "developer";
}

export function parsePolicy(value: unknown): EditionPolicy {
	const body = (value ?? {}) as Record<string, unknown>;
	const table = body.routingTable as Record<string, unknown> | null | undefined;
	const chain = (key: string): string[] => {
		const models = table?.[key];
		return Array.isArray(models)
			? models.filter(
					(item): item is string => typeof item === "string" && item !== "",
				)
			: [];
	};
	const routing: RoutingTable | null = table
		? {
				planning: chain("planning"),
				implementation: chain("implementation"),
				documentation: chain("documentation"),
				exploration: chain("exploration"),
			}
		: null;
	if (routing)
		for (const category of BUSINESS_CATEGORIES) {
			const models = chain(category);
			if (models.length > 0) routing[category] = models;
		}
	const edition = parseEdition(body.edition);
	return {
		edition,
		learnedMemory:
			typeof body.learnedMemory === "boolean"
				? body.learnedMemory
				: edition !== "business",
		roles: Array.isArray(body.roles) ? body.roles.map(String) : [],
		routingTable:
			routing &&
			GENERAL_CATEGORIES.every((category) => routing[category].length > 0)
				? routing
				: null,
	};
}

function preregisteredOAuth(
	raw: Record<string, unknown>,
): Partial<CatalogEntry> {
	const text = (value: unknown) =>
		typeof value === "string" && value ? value : undefined;
	const clientId = text(raw.oauthClientId);
	const authorization = text(raw.oauthAuthorizationUrl);
	const token = text(raw.oauthTokenUrl);
	if (!clientId || !authorization || !token) return {};
	const redirect = text(raw.oauthRedirectUri);
	return {
		oauthClientId: clientId,
		oauthAuthorizationUrl: authorization,
		oauthTokenUrl: token,
		...(Array.isArray(raw.oauthScopes)
			? { oauthScopes: raw.oauthScopes.map(String) }
			: {}),
		...(redirect ? { oauthRedirectUri: redirect } : {}),
	};
}

export function parseCatalog(value: unknown): CatalogEntry[] {
	if (!Array.isArray(value)) return [];
	const entries: CatalogEntry[] = [];
	for (const raw of value as Array<Record<string, unknown>>) {
		if (typeof raw?.id !== "string" || !/^[A-Za-z0-9._-]+$/.test(raw.id))
			continue;
		const url = typeof raw.url === "string" ? raw.url : undefined;
		const command = typeof raw.command === "string" ? raw.command : undefined;
		if (!url && !command) continue;
		entries.push({
			id: raw.id,
			kind: raw.kind === "skill" ? "skill" : "mcp",
			name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
			description: typeof raw.description === "string" ? raw.description : "",
			...(url ? { url } : {}),
			...(command ? { command } : {}),
			...(Array.isArray(raw.args) ? { args: raw.args.map(String) } : {}),
			authType:
				raw.authType === "oauth" ||
				raw.authType === "token" ||
				raw.authType === "databricks"
					? raw.authType
					: "none",
			...(typeof raw.tokenHeader === "string" &&
			/^[A-Za-z0-9-]{1,64}$/.test(raw.tokenHeader)
				? { tokenHeader: raw.tokenHeader }
				: {}),
			...preregisteredOAuth(raw),
			defaultEnabled: raw.defaultEnabled === true,
		});
	}
	return entries.sort((a, b) => a.name.localeCompare(b.name));
}

/** Prefix for server ids the catalog owns, so it never touches the user's own. */
export const CATALOG_SERVER_PREFIX = "catalog-";

/** The same service, however its address is spelled: no trailing slash, no /v1. */
export function serverUrlKey(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.origin}${parsed.pathname}`
			.replace(/\/+$/, "")
			.replace(/\/v\d+$/, "")
			.toLowerCase();
	} catch {
		return url.toLowerCase();
	}
}

/** How each catalog connector signs in, by the id of its server, so the code
 * that opens a browser sign-in can leave a token connector alone. */
let catalogAuthTypes = new Map<string, CatalogEntry["authType"]>();

export function rememberCatalogAuthTypes(
	catalog: readonly Pick<CatalogEntry, "id" | "authType">[],
): void {
	catalogAuthTypes = new Map(
		catalog.map((entry) => [catalogServerId(entry), entry.authType]),
	);
}

/** "token" for a connector the admin set to an access token; undefined for any
 * server that is not from the catalog. */
export function catalogAuthTypeFor(
	serverId: string,
): CatalogEntry["authType"] | undefined {
	return catalogAuthTypes.get(serverId);
}

export function catalogServerId(entry: Pick<CatalogEntry, "id">): string {
	return `${CATALOG_SERVER_PREFIX}${entry.id}`;
}

type McpConfig = { mcpServers?: Record<string, Record<string, unknown>> };

/**
 * Applies the on/off choices to the user's MCP config. Catalog servers are
 * written under a reserved id; everything else in the file is left alone, and
 * a catalog server that was removed from the catalog is dropped.
 */
export function applyCatalogToMcpConfig(
	existing: McpConfig,
	catalog: readonly CatalogEntry[],
	enabled: ReadonlySet<string>,
): McpConfig {
	const servers = { ...(existing.mcpServers ?? {}) };
	for (const id of Object.keys(servers))
		if (id.startsWith(CATALOG_SERVER_PREFIX)) delete servers[id];
	const ownUrls = new Set(
		Object.entries(servers)
			.map(([, server]) => server.url)
			.filter((url): url is string => typeof url === "string")
			.map(serverUrlKey),
	);
	for (const entry of catalog) {
		if (entry.kind !== "mcp" || !enabled.has(entry.id)) continue;
		// The person already added this service themselves: use their copy, with
		// its sign-in, instead of a second connection with the same tools.
		if (entry.url && ownUrls.has(serverUrlKey(entry.url))) continue;
		servers[catalogServerId(entry)] = entry.url
			? {
					url: entry.url,
					...(entry.authType === "token" && entry.tokenHeader
						? { tokenHeader: entry.tokenHeader }
						: {}),
					...(entry.authType === "oauth" &&
					entry.oauthClientId &&
					entry.oauthAuthorizationUrl &&
					entry.oauthTokenUrl
						? {
								oauthClientId: entry.oauthClientId,
								oauthAuthorizationUrl: entry.oauthAuthorizationUrl,
								oauthTokenUrl: entry.oauthTokenUrl,
								...(entry.oauthScopes?.length
									? { oauthScopes: entry.oauthScopes }
									: {}),
								...(entry.oauthRedirectUri
									? { oauthRedirectUri: entry.oauthRedirectUri }
									: {}),
							}
						: {}),
				}
			: { command: entry.command, args: entry.args ?? [] };
	}
	return { ...existing, mcpServers: servers };
}

/** Entries on by default are switched on the first time the catalog is seen. */
export function initialEnabled(
	catalog: readonly CatalogEntry[],
	stored: readonly string[] | undefined,
	seen: readonly string[],
): { enabled: string[]; seen: string[] } {
	const enabled = new Set(stored ?? []);
	const known = new Set(seen);
	for (const entry of catalog)
		if (!known.has(entry.id) && entry.defaultEnabled) enabled.add(entry.id);
	return {
		enabled: [...enabled].filter((id) => catalog.some((e) => e.id === id)),
		seen: [...new Set([...seen, ...catalog.map((entry) => entry.id)])],
	};
}

/**
 * The admin routing table as daemon preferences: the first model of a chain is
 * tried first, the rest are the escalation order.
 */
export function routingTableToPreferences(
	table: RoutingTable,
): Record<string, Array<{ family: string; weight: number }>> {
	const chain = (models: string[]) =>
		[...new Set(models)].map((family) => ({ family, weight: 1 }));
	const preferences: Record<
		string,
		Array<{ family: string; weight: number }>
	> = {};
	for (const category of [...GENERAL_CATEGORIES, ...BUSINESS_CATEGORIES]) {
		const models = table[category];
		if (models && models.length > 0) preferences[category] = chain(models);
	}
	return preferences;
}

/**
 * What leaving the app layout puts back when the saved originals are missing.
 * The editor's extension state can drop a value saved moments before (a late
 * change notice overwrites it), and then nothing was restored: the classic
 * layout kept the hidden tab strip and the top bar. Only the settings that
 * still hold the app layout's own values are reset; one the person set
 * themselves stays.
 */
export function appLayoutLeftovers(
	current: (key: string) => unknown,
	skip: ReadonlySet<string> = new Set(),
): Record<string, null> {
	const same = (a: unknown, b: unknown) =>
		JSON.stringify(a) === JSON.stringify(b);
	return Object.fromEntries(
		Object.entries(BUSINESS_WORKBENCH_SETTINGS)
			.filter(([key, value]) => !skip.has(key) && same(current(key), value))
			.map(([key]) => [key, null]),
	);
}

/**
 * Workbench settings that make the window chat-first. Written to the user
 * profile on entering the business view and restored when leaving it.
 */
export const BUSINESS_WORKBENCH_SETTINGS: Record<string, unknown> = {
	// Shown, but the window itself keeps only the HitchQuill version in it (the other
	// entries are hidden while the activity bar is hidden; see statusbarModel.ts).
	"workbench.statusBar.visible": true,
	"workbench.activityBar.location": "hidden",
	// No tab strip: the top bar's screens are the way around, as in the design.
	"workbench.editor.showTabs": "none",
	"workbench.layoutControl.enabled": false,
	"workbench.startupEditor": "none",
	"window.commandCenter": false,
	// The app shell: the top bar with the screens, search and notifications.
	"workbench.hitchquill.shell": true,
	// The top bar's theme button switches between HitchQuill's two themes.
	"workbench.preferredDarkColorTheme": "HitchQuill Soft Dark",
	"workbench.preferredLightColorTheme": "HitchQuill Light",
	"breadcrumbs.enabled": false,
	"workbench.tips.enabled": false,
	"workbench.welcomePage.walkthroughs.openOnInstall": false,
	"terminal.integrated.enableMultiLinePasteWarning": false,
	// Business users never choose an agent harness: HitchQuill's own is always used.
	"hitchquill.harness.default": "native",
};

export const SAMPLE_PROMPTS = [
	"Summarise the document I attach and list the three decisions it needs.",
	"Turn this spreadsheet into a short weekly update for my team.",
	"Draft a reply to this email that is friendly and clear.",
];

/** Plain-language labels for work-log steps, so business users never see tool names. */
export function plainStepLabel(tool: string): string {
	const labels: Record<string, string> = {
		readFile: "Reading a file",
		writeFile: "Writing a file",
		applyPatch: "Editing a file",
		searchReplace: "Editing a file",
		editBatch: "Editing files",
		run: "Running a command",
		task: "Handing part of the work to a helper",
		grepSearch: "Searching your files",
		semanticSearch: "Searching your files",
		listDir: "Looking at a folder",
		mcpTool: "Using a connector",
		createCanvas: "Creating a canvas",
		updateCanvas: "Updating a canvas",
		showMockup: "Drawing a mockup",
		publishArtifact: "Publishing a page",
		askUser: "Asking you a question",
		proposePlan: "Proposing a plan",
	};
	return labels[tool] ?? "Working";
}

/**
 * Where a business chat saves what it makes unless the person picks another
 * folder. Named by date and a short id so it stays the same for the whole chat.
 */
export function defaultChatFolderName(sessionId: string, now: Date): string {
	const id = sessionId.replace(/[^A-Za-z0-9]/g, "").slice(0, 6) || "chat";
	return `Chat ${now.toISOString().slice(0, 10)} ${id}`;
}

/** The prompt context that tells the agent about its default folder. It is a hint, not a limit. */
export function defaultFolderNote(folder: string): string {
	return `Default folder for this chat: ${folder}\nSave files you create here unless the user names another place. You can read and write anywhere you are asked to.`;
}
