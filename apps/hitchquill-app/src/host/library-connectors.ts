/**
 * Library → Connectors: the team's catalog (from its server) with an on/off
 * switch each, and the state of every MCP server the home folder's daemon
 * has (connected, needs a sign-in, failed), with restart, reconnect, a
 * bearer token, a browser sign-in, and removing one.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CATALOG_SERVER_PREFIX } from "@shell/edition";
import { flag, id, oneOf, optionalText, RequestError, text } from "./check.js";
import {
	checkHealthyServers,
	configPaths,
	connectorDeps,
	type McpSummary,
	readMcpServers,
	refreshMcpServers,
	saveBearerToken,
	signInWithBrowser,
	syncMcpTokens,
} from "./connector-auth.js";
import {
	errorText,
	failed,
	homeClient,
	ok,
	type Reply,
	redraw,
	serverUrl,
} from "./library-common.js";
import {
	catalog,
	catalogEntry,
	mcpConfigPath,
	setConnector,
	startSignIn,
} from "./library-server.js";
import { detached, remoteOpen } from "./remote.js";
import { type Handlers, type HostContext, handler } from "./types.js";

/** Tells the Library page a connector changed after its request answered
 * (a sign-in finished in another tab or in the browser): a note, and the
 * connectors as they are now. */
async function connectorsChanged(
	context: HostContext,
	text: string,
	tone: "ok" | "error",
): Promise<void> {
	context.send("library", { type: "notice", text, tone });
	try {
		context.send("library", {
			type: "data",
			section: "connectors",
			data: await connectorsData(context),
		});
	} catch {
		// The page asks again when it is next shown.
	}
}

/** A sign-in's outcome, for the page that started it. */
function reportSignIn(
	context: HostContext,
	serverId: string,
	outcome: { connected: boolean; error?: string },
): void {
	context.send("connectors.signIn", {
		server: serverId,
		connected: outcome.connected,
		...(outcome.error ? { error: outcome.error } : {}),
	});
	void connectorsChanged(
		context,
		outcome.connected
			? `Signed in to ${serverId}.`
			: `${serverId} didn't connect: ${outcome.error ?? "the sign-in did not finish"}`,
		outcome.connected ? "ok" : "error",
	);
}

/** Whether a sign-in page sends the browser back to a loopback address (a
 * provider that takes no other): on another computer nothing answers there,
 * so the person pastes the address they land on. */
export function redirectsToLoopback(url: string): boolean {
	try {
		const redirect = new URL(
			new URL(url).searchParams.get("redirect_uri") ?? "",
		);
		return (
			redirect.protocol === "http:" &&
			["127.0.0.1", "localhost"].includes(redirect.hostname)
		);
	} catch {
		return false;
	}
}

/**
 * A connector sign-in in a cloud workspace: nobody is at this host, so the
 * sign-in page opens in the person's tab (the answer carries it) and the
 * sign-in carries on after this request has answered, until the redirect
 * comes back through the team server (`connectors.oauthComplete`), or the
 * person pastes where a loopback redirect left their browser. The outcome
 * is a `connectors.signIn` event and fresh connectors for the page.
 */
async function signInFromTab(
	context: HostContext,
	client: Awaited<ReturnType<typeof homeClient>>,
	server: McpSummary,
): Promise<Reply> {
	let opened!: (url: string) => void;
	const page = new Promise<string>((resolve) => {
		opened = resolve;
	});
	const done = detached(() =>
		signInWithBrowser(context, client, server, async (url) => {
			opened(url);
			return true;
		}),
	).then(
		(outcome) => {
			reportSignIn(context, server.id, outcome);
			return undefined;
		},
		(error) => {
			reportSignIn(context, server.id, {
				connected: false,
				error: errorText(error),
			});
			return errorText(error);
		},
	);
	const first = await Promise.race([page, done]);
	if (typeof first !== "string" || !/^https:\/\//.test(first))
		return failed(
			`Could not sign in to ${server.id}: ${first ?? "the sign-in did not start"}`,
			["connectors"],
		);
	if (!remoteOpen(first))
		return failed(`Open this address to sign in to ${server.id}: ${first}`);
	if (redirectsToLoopback(first))
		return {
			notice: {
				text: `Sign in to ${server.id} in the new tab, then paste the address it ends on here.`,
				tone: "ok",
			},
			refresh: ["connectors"],
			pasteSignIn: server.id,
		};
	return ok(
		`Finish signing in to ${server.id} in the new tab. It connects once you're done.`,
		["connectors"],
	);
}

/** After a connector is switched on: when it turns out to need a sign-in,
 * the sign-in starts, since that is the person's next step anyway. Waits a
 * few seconds for the daemon's first try; a saved sign-in that works, or a
 * connector with a token instead, needs nothing. */
async function signInIfNeeded(
	context: HostContext,
	serverId: string,
): Promise<Reply | undefined> {
	const client = await homeClient(context);
	for (let tries = 0; tries < 16; tries++) {
		await new Promise((resolve) => setTimeout(resolve, 500));
		let list: McpSummary[];
		try {
			list = (await client.listMcp()) as McpSummary[];
			await syncMcpTokens(context, client, list);
			list = (await client.listMcp()) as McpSummary[];
		} catch {
			continue;
		}
		const server = list.find((item) => item.id === serverId);
		if (!server) continue;
		const state = mcpState(server);
		if (state === "auth-required") {
			if ((await connectorDeps(context)).relayRedirect)
				return signInFromTab(context, client, server);
			// Here the browser opens on this computer; the switch answers now and
			// the page hears when the sign-in ends.
			void signInWithBrowser(context, client, server).then(
				(outcome) => reportSignIn(context, serverId, outcome),
				(error) =>
					reportSignIn(context, serverId, {
						connected: false,
						error: errorText(error),
					}),
			);
			return ok(`Sign in to ${serverId} in your browser.`, ["connectors"]);
		}
		if (state !== "connecting" && state !== "disconnected") return undefined;
	}
	return undefined;
}

/** A server's state in one word, as the shell's tree has it. */
export function mcpState(server: McpSummary): string {
	return server.enabled === false
		? "disabled"
		: (server.health?.state ??
				(server.connected ? "connected" : "disconnected"));
}

/** The addresses of the HTTP servers in the person's MCP config, so the page
 * can tell their own copy of a catalog service from the team's. */
async function configUrls(servers: McpSummary[]): Promise<Map<string, string>> {
	const urls = new Map<string, string>();
	for (const [name, server] of await readMcpServers(configPaths(servers)))
		if (typeof server.url === "string") urls.set(name, server.url);
	return urls;
}

export function serverRows(servers: McpSummary[], urls: Map<string, string>) {
	return servers
		.slice()
		.sort((a, b) => a.id.localeCompare(b.id))
		.map((server) => {
			const state = mcpState(server);
			const healthy = state === "connected" || state === "healthy";
			return {
				...server,
				state,
				tools: (healthy ? (server.health?.tools ?? []) : [])
					.map((tool) => tool.name)
					.filter((name): name is string => typeof name === "string")
					.sort((a, b) => a.localeCompare(b)),
				...(urls.get(server.id) ? { url: urls.get(server.id) } : {}),
			};
		});
}

async function servers(context: HostContext): Promise<McpSummary[]> {
	return (await (await homeClient(context)).listMcp()) as McpSummary[];
}

export async function connectorsData(context: HostContext) {
	let list: McpSummary[] = [];
	let daemonRunning = true;
	try {
		list = await servers(context);
	} catch {
		daemonRunning = false;
	}
	if (list.length) list = await honestStates(context, list);
	const team = (await serverUrl(context))
		? await catalog(context)
		: { signedIn: false, entries: [] };
	const urls = await configUrls(list);
	return {
		edition: "developer",
		...team,
		servers: serverRows(list, urls),
		daemonRunning,
	};
}

/** The servers as they really are: saved sign-ins handed over (an expired one
 * that cannot be renewed marks its server as needing a sign-in), and a
 * "healthy" nobody here vouches for checked with the server. */
async function honestStates(
	context: HostContext,
	list: McpSummary[],
): Promise<McpSummary[]> {
	try {
		const client = await homeClient(context);
		const vouched = await syncMcpTokens(context, client, list);
		await checkHealthyServers(client, list, vouched);
		return (await client.listMcp()) as McpSummary[];
	} catch {
		return list;
	}
}

/** What the connector's menu asks for (the shell's MCP actions). */
const MCP_ACTIONS = [
	"Inspect tools",
	"Edit server",
	"Open MCP JSON",
	"Sign in with browser",
	"Set bearer token",
	"Enable",
	"Disable",
	"Restart",
	"Reconnect",
	"Remove server",
] as const;

async function manage(
	context: HostContext,
	serverId: string,
	action: (typeof MCP_ACTIONS)[number] | undefined,
): Promise<Reply> {
	const client = await homeClient(context);
	const server = (await servers(context)).find((item) => item.id === serverId);
	if (!server) throw new RequestError("That server is gone");
	switch (action) {
		case "Enable":
		case "Disable":
			await client.setMcpState({
				id: serverId,
				action: action === "Enable" ? "enable" : "disable",
			});
			return redraw("connectors");
		case "Restart":
		case "Reconnect":
			await client.setMcpState({
				id: serverId,
				action: action === "Restart" ? "restart" : "reconnect",
			});
			return redraw("connectors");
		case "Inspect tools": {
			const result = (await client.discoverMcp({ id: serverId })) as {
				tools?: Array<{ name?: string }>;
			};
			const names = (result.tools ?? [])
				.map((tool) => tool.name)
				.filter(Boolean);
			return ok(
				names.length
					? `${serverId} has ${names.length} tool${names.length === 1 ? "" : "s"}: ${names.join(", ")}.`
					: `${serverId} lists no tools.`,
				["connectors"],
			);
		}
		case "Edit server":
		case "Open MCP JSON": {
			const path = server.provenance?.path;
			if (!path)
				return failed("This server has no configuration file to open.");
			await context.openExternal(path);
			return ok("Its MCP JSON file is open in Finder.");
		}
		case "Remove server":
			await client.removeMcp({ id: serverId });
			return ok(`Removed ${serverId}.`, ["connectors"]);
		case "Sign in with browser": {
			if ((await connectorDeps(context)).relayRedirect)
				return signInFromTab(context, client, server);
			let outcome: Awaited<ReturnType<typeof signInWithBrowser>>;
			try {
				outcome = await signInWithBrowser(context, client, server);
			} catch (error) {
				return failed(`Could not sign in to ${serverId}: ${errorText(error)}`, [
					"connectors",
				]);
			}
			return outcome.connected
				? ok(`Signed in to ${serverId}.`, ["connectors"])
				: failed(
						`Signed in to ${serverId}, but it did not connect: ${outcome.error}`,
						["connectors"],
					);
		}
		case "Set bearer token":
		case undefined:
			return {};
	}
}

type McpConfig = { mcpServers?: Record<string, Record<string, unknown>> };

async function readMcpConfig(path: string): Promise<McpConfig> {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as McpConfig;
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		// Unreadable: never written over (the person's servers are in it).
		throw new RequestError(
			`Your MCP settings (${path}) could not be read: ${errorText(error)}`,
		);
	}
}

async function writeMcpConfig(path: string, config: McpConfig): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
		mode: 0o600,
	});
	await rename(temporary, path);
}

export const connectorHandlers: Handlers = {
	"library.setConnector": handler(
		(input) => ({
			id: id(input.id, "id"),
			enabled: flag(input.enabled, "enabled"),
		}),
		async ({ id: entry, enabled }, context): Promise<Reply> => {
			if (!(await setConnector(context, entry, enabled)))
				return failed("That connector is no longer in your team's list.", [
					"connectors",
				]);
			// Its daemons have it (or are rid of it) now, not in a minute.
			refreshMcpServers();
			const kind = catalogEntry(entry)?.authType;
			if (enabled && kind !== "token" && kind !== "databricks") {
				const signIn = await signInIfNeeded(
					context,
					`${CATALOG_SERVER_PREFIX}${entry}`,
				).catch(() => undefined);
				if (signIn) return signIn;
			}
			return redraw("connectors");
		},
	),
	"library.signIn": handler(
		() => ({}),
		async (_params, context): Promise<Reply> => {
			if (!(await serverUrl(context)))
				return failed("This app isn't connected to a team server.");
			await startSignIn(context);
			return ok("Finish signing in in your browser, then come back.");
		},
	),
	"library.manageMcp": handler(
		(input) => ({
			id: id(input.id, "id"),
			action:
				input.mcpAction === undefined
					? undefined
					: oneOf(input.mcpAction, "mcpAction", MCP_ACTIONS),
		}),
		({ id: server, action }, context) => manage(context, server, action),
	),
	"library.setMcpToken": handler(
		(input) => ({
			id: id(input.id, "id"),
			token: text(input.token, "token", { max: 8192 }).trim(),
		}),
		async ({ id: server, token }, context): Promise<Reply> => {
			try {
				await saveBearerToken(
					context,
					await homeClient(context),
					server,
					token,
				);
			} catch (error) {
				return failed(
					`${server} did not take that token: ${errorText(error)}`,
					["connectors"],
				);
			}
			return ok(`${server} has the token. It reconnects now.`, ["connectors"]);
		},
	),
	// Adding a server. From a browser tab (nobody at this host to edit a
	// file): its name and address, written into the MCP settings file. In the
	// app: that file every HitchQuill window reads, made if there is none
	// yet, opened in the editor the person uses.
	"library.addMcp": handler(
		(input) => ({
			note: optionalText(input.note, "note", 10),
			name:
				input.name === undefined
					? undefined
					: text(input.name, "name", { max: 64 }).trim(),
			url:
				input.url === undefined
					? undefined
					: text(input.url, "url", { max: 2048 }).trim(),
		}),
		async ({ name, url }, context): Promise<Reply> => {
			const path = mcpConfigPath(context);
			if (name !== undefined || url !== undefined) {
				if (!name || !/^[A-Za-z0-9._-]{1,64}$/.test(name))
					return failed(
						"Give the server a name of letters, digits, dots, dashes or underscores.",
					);
				let address: URL;
				try {
					address = new URL(url ?? "");
				} catch {
					return failed("Give the server's address, starting https://.");
				}
				if (address.protocol !== "https:")
					return failed("Give the server's address, starting https://.");
				const servers = await readMcpConfig(path);
				if (servers.mcpServers?.[name])
					return failed(`There is already a server called ${name}.`);
				await writeMcpConfig(path, {
					...servers,
					mcpServers: {
						...(servers.mcpServers ?? {}),
						[name]: { url: address.toString() },
					},
				});
				refreshMcpServers();
				return ok(
					`Added ${name}. HitchQuill connects to it and finds its tools; if it asks, sign in from its row.`,
					["connectors"],
				);
			}
			await mkdir(dirname(path), { recursive: true });
			await writeFile(
				path,
				`${JSON.stringify({ mcpServers: {} }, null, 2)}\n`,
				{
					flag: "wx",
				},
			).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EEXIST") throw error;
			});
			const failure = context.openPath ? await context.openPath(path) : "";
			if (failure) return failed(`Couldn't open ${path}: ${failure}`);
			return ok(
				"Opened your MCP settings. Add a server under mcpServers and save: HitchQuill connects to it and finds its tools.",
				["connectors"],
			);
		},
	),
};
