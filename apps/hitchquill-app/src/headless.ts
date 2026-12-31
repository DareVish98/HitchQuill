/**
 * The HitchQuill host without a window (docs/web-app.md, phase 3): the same
 * handlers the app answers its page with, on a computer with no HitchQuill
 * app (a Linux dev box, a build machine), used only from the browser.
 *
 *   HITCHQUILL_ARTIFACT_SERVER_URL=https://<team server> \
 *   HITCHQUILL_API_TOKEN=<your HitchQuill token> \
 *   node dist/headless.mjs [--name "Dev box"] [--folder <path>]...
 *
 * It keeps a line open to the team server for as long as it runs, so the
 * person who owns the token can open https://<team server>/app and work with
 * this computer's chats. Nothing here opens a browser, a window or a file
 * manager: those requests are refused, as for any browser tab.
 *
 * With `--workspace` (or HITCHQUILL_WORKSPACE=1) it is a person's cloud
 * workspace on the team server (docs/design/cloud-workspace.md): its token
 * is the server's workspace token (HITCHQUILL_API_TOKEN_FILE), there is no
 * pairing code (the server lets only the owner's tabs in), a tab may do what
 * the person could at the keyboard (remote.ts "cloud"), models go through
 * the server's model proxy, Git asks the server for tokens, and a heartbeat
 * tells the server whether the workspace is in use.
 */

import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CredentialKey } from "@shell/credentialBroker";
import { setAccountDeps } from "./host/account.js";
import { loadBuildConfig } from "./host/account-config.js";
import { MemoryStore, PrivateFileStore } from "./host/account-secrets.js";
import { AppActions } from "./host/app-actions.js";
import {
	setUpGitCredentials,
	setUpSigninHelper,
	signinEnv,
	startHeartbeat,
	type WorkspaceSignin,
	workspaceSignins,
} from "./host/cloud-workspace.js";
import { setConnectorDeps, watchMcpTokens } from "./host/connector-auth.js";
import { Folders } from "./host/folders.js";
import { allHandlers } from "./host/index.js";
import { keepConnectors, mcpConfigPath } from "./host/library-server.js";
import { defaultRoots, startLibrarySync } from "./host/library-sync.js";
import { syncMcpServers } from "./host/mcp-sync.js";
import { remoteOpen } from "./host/remote.js";
import { computerName, remoteControlService } from "./host/remote-service.js";
import { useScheduledCloud } from "./host/scheduled.js";
import { appScheduledCloud } from "./host/scheduled-cloud.js";
import { watchServerModels } from "./host/server-models.js";
import { SlackBridge } from "./host/slack-bridge.js";
import { startStoreSync } from "./host/store-sync.js";
import type { HostContext } from "./host/types.js";
import { Settings } from "./settings.js";

/** The app's version, set by scripts/build.mjs; "dev" when run from source. */
declare const HITCHQUILL_VERSION: string | undefined;
const VERSION =
	typeof HITCHQUILL_VERSION === "string" ? HITCHQUILL_VERSION : "dev";

const here = dirname(fileURLToPath(import.meta.url));
const ON_COMPUTER = " is not available on a computer with no HitchQuill window";

export type HeadlessOptions = {
	env: NodeJS.ProcessEnv;
	argv: string[];
	/** Where the daemon's bundle is (dist/hitchquill-agent.js). */
	daemonEntry?: string;
	log?: (message: string) => void;
};

/** Reads `--name`, every `--folder`, and `--workspace`. */
export function headlessArgs(argv: string[]): {
	name?: string;
	folders: string[];
	workspace: boolean;
} {
	const folders: string[] = [];
	let name: string | undefined;
	let workspace = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--name") name = argv[++i];
		else if (arg === "--workspace") workspace = true;
		else if (arg === "--folder" && argv[i + 1])
			folders.push(resolve(argv[++i] as string));
	}
	return { ...(name ? { name } : {}), folders, workspace };
}

/** The token: HITCHQUILL_API_TOKEN, or the file HITCHQUILL_API_TOKEN_FILE
 * names (a workspace's, from its Kubernetes Secret, read afresh each time). */
export function readToken(env: NodeJS.ProcessEnv): string | undefined {
	if (env.HITCHQUILL_API_TOKEN) return env.HITCHQUILL_API_TOKEN;
	if (!env.HITCHQUILL_API_TOKEN_FILE) return undefined;
	try {
		return (
			readFileSync(env.HITCHQUILL_API_TOKEN_FILE, "utf8").trim() || undefined
		);
	} catch {
		return undefined;
	}
}

/** The daemon's model settings in a workspace: the server's model proxy,
 * with the workspace token as its credential (as cloud tasks do). The proxy
 * records usage, so the daemon's own reporting is off. */
export function modelProxyEnv(
	env: NodeJS.ProcessEnv,
	token: string,
): Record<string, string> {
	const url = env.HITCHQUILL_MODEL_PROXY_URL;
	if (!url) return {};
	return {
		HITCHQUILL_PROVIDER: "databricks",
		DATABRICKS_HOST: url,
		DATABRICKS_TOKEN: token,
		DATABRICKS_CONFIG_PROFILE: "",
		HITCHQUILL_USAGE_REPORTING: "off",
	};
}

/** The heartbeat's interval: HITCHQUILL_WORKSPACE_HEARTBEAT_SECONDS, 10 s to
 * 10 min, a minute otherwise. */
export function heartbeatMs(value: string | undefined): number {
	const seconds = Number(value);
	return Number.isFinite(seconds) && seconds >= 10 && seconds <= 600
		? Math.round(seconds * 1000)
		: 60_000;
}

const hostsOf = (value: string | undefined) =>
	(value ?? "")
		.split(",")
		.map((host) => host.trim().toLowerCase())
		.filter((host) => /^[a-z0-9.-]+(:\d+)?$/.test(host));

/** Starts the host and its line; resolves once it is set up. */
export async function startHeadless(options: HeadlessOptions) {
	const { env } = options;
	const log = options.log ?? ((message: string) => console.log(message));
	const args = headlessArgs(options.argv);
	const workspace = args.workspace || env.HITCHQUILL_WORKSPACE === "1";
	const token = readToken(env);
	const serverUrl = env.HITCHQUILL_ARTIFACT_SERVER_URL;
	if (!serverUrl)
		throw new Error("Set HITCHQUILL_ARTIFACT_SERVER_URL to your team server");
	if (!token)
		throw new Error("Set HITCHQUILL_API_TOKEN to your HitchQuill token");
	const currentToken = async () => readToken(env) ?? token;
	const dataDir = resolve(
		env.HITCHQUILL_HEADLESS_DIR ??
			resolve(homedir(), ".hitchquill", "headless"),
	);
	const settings = new Settings(resolve(dataDir, "settings.json"));
	await settings.load();
	if (args.folders.length) await settings.set("folders", args.folders);
	// The sign-in lives in memory only, for as long as this runs.
	const store = new MemoryStore();
	await store.store(CredentialKey.artifactServerToken, token);
	setAccountDeps(async () => ({
		store,
		build: loadBuildConfig(
			env.HITCHQUILL_APP_CONFIG ?? resolve(here, "config.json"),
			env,
		),
		env,
		fetch: globalThis.fetch,
		// A tab's https links (the dashboard) go back to the tab.
		openBrowser: async (url) =>
			/^https:\/\//.test(url) ? remoteOpen(url) : false,
		clipboard: () => {
			throw new Error(`The clipboard${ON_COMPUTER}`);
		},
		focused: () => false,
		focusWindow: () => undefined,
		quit: () => process.exit(0),
		signInToDatabricks: async () => {
			throw new Error(`Signing in to Databricks${ON_COMPUTER}`);
		},
	}));
	// A workspace keeps its connector sign-ins on its own volume (0600), and
	// their redirects come back through the team server's public page.
	const publicUrl = (
		env.HITCHQUILL_WORKSPACE_PUBLIC_URL ??
		env.HITCHQUILL_PUBLIC_URL ??
		""
	).replace(/\/+$/, "");
	setConnectorDeps(async () => ({
		secrets: workspace
			? new PrivateFileStore(resolve(dataDir, "connector-secrets.json"))
			: new MemoryStore(),
		openBrowser: async () => false,
		...(workspace && /^https:\/\//.test(publicUrl)
			? { relayRedirect: `${publicUrl}/app/oauth-callback.html` }
			: {}),
	}));
	const handlers = allHandlers();
	// Chats use the app as the person does (host/app-actions.ts).
	const appActions = new AppActions(handlers, () => context);
	// The person's own sign-ins (Library, Sign-ins), read when a chat's
	// daemon starts; a minute's copy saves asking for each one.
	let signinBin: string | undefined;
	let signinCache: { at: number; list: WorkspaceSignin[] } | undefined;
	const signins = async (): Promise<WorkspaceSignin[]> => {
		if (signinCache && Date.now() - signinCache.at < 60_000)
			return signinCache.list;
		const list = serverUrl
			? await workspaceSignins({ serverUrl, token: await currentToken() })
			: [];
		signinCache = { at: Date.now(), list };
		return list;
	};
	let slack: SlackBridge | undefined;
	const gitHosts = hostsOf(env.HITCHQUILL_WORKSPACE_GIT_HOSTS);
	const personal = workspace
		? resolve(env.HITCHQUILL_APP_FOLDER ?? "/workspace/Personal")
		: undefined;
	if (personal) mkdirSync(personal, { recursive: true });
	const folders = new Folders({
		daemonEntry: options.daemonEntry ?? resolve(here, "hitchquill-agent.js"),
		execPath: env.HITCHQUILL_NODE ?? process.execPath,
		env: {
			...env,
			...(personal ? { HITCHQUILL_APP_FOLDER: personal } : {}),
			HITCHQUILL_COMMAND_POLICY:
				env.HITCHQUILL_COMMAND_POLICY === "sandbox" ? "sandbox" : "always-ask",
		},
		extraEnv: async () => ({
			...(await account()).daemonEnv(),
			...(workspace ? modelProxyEnv(env, await currentToken()) : {}),
			// The sign-ins the person defined, as the variables they named.
			...(workspace ? signinEnv(await signins(), signinBin, env.PATH) : {}),
		}),
		credentials: async () =>
			(await (await account()).daemonCredentials()) as
				| Record<string, unknown>
				| undefined,
		added: () => settings.get<string[]>("folders") ?? [],
		log: (message) => log(`[daemon] ${message}`),
	});
	const { accountService } = await import("./host/account.js");
	const account = () => accountService(context);
	const attaching = new Set<string>();
	const context: HostContext = {
		...(workspace && env.HITCHQUILL_MODEL_PROXY_URL
			? {
					modelProxyProfile: async () => ({
						workspaceUrl: String(env.HITCHQUILL_MODEL_PROXY_URL),
						token: await currentToken(),
					}),
				}
			: {}),
		async client(folder) {
			const client = await folders.client(folder);
			const key = folder ?? "";
			if (!attaching.has(key)) {
				attaching.add(key);
				void account()
					.then((service) => service.attach(folder))
					.catch(() => attaching.delete(key));
			}
			// Its MCP servers (the team's switched on, the person's own) and
			// their sign-ins, as the app gives its daemons: without them every
			// connector here stayed on "Connecting…" and no chat had its tools.
			watchMcpTokens(context, client, log, async () => {
				await keepConnectors(context);
				return syncMcpServers(
					client,
					folder ?? folders.home,
					folders.home,
					log,
					mcpConfigPath(context),
				);
			});
			return client;
		},
		folders: () => folders.list(),
		send(topic, payload = {}) {
			remote.event({ topic, ...payload });
			if (topic === "run") {
				slack?.onRun(payload);
				appActions.onRun(payload);
			}
		},
		settings,
		async openExternal(target) {
			// A browser tab's links go back to it (remote.ts); nothing else
			// opens here: nobody is sitting at this computer.
			remoteOpen(target);
		},
		dataDir,
		// As the Library is kept (library-sync.ts defaultRoots).
		stateHome: env.HITCHQUILL_STATE_HOME ?? env.HOME ?? homedir(),
		forgetFolders: () => folders.forget(),
		appVersion: VERSION,
		environment: workspace
			? { kind: "cloud", name: "Cloud" }
			: { kind: "computer", name: args.name ?? computerName() },
		...(workspace && personal
			? {
					cloud: {
						serverUrl,
						...(/^https:\/\//.test(publicUrl) ? { publicUrl } : {}),
						token: currentToken,
						gitHosts,
						reposDir: resolve(
							env.HITCHQUILL_WORKSPACE_REPOS ??
								resolve(personal, "..", "repos"),
						),
					},
				}
			: {}),
	};
	const remote = remoteControlService({
		context,
		handlers,
		log: (message) => log(`[browser] ${message}`),
		name: workspace ? "Cloud" : (args.name ?? computerName()),
		...(workspace
			? {
					cloud: true,
					// The server made this workspace for one person and gives the
					// line to their tabs only: the workspace token is that person.
					user: async () => "workspace",
					...(env.HITCHQUILL_WORKSPACE_COMPUTER_ID
						? { computerId: env.HITCHQUILL_WORKSPACE_COMPUTER_ID }
						: {}),
				}
			: {}),
	});
	context.remoteControl = remote;
	// The only way to use this host is from the browser: always on.
	await remote.set(true);
	// The person's Slack: messages about chats here, and their requests.
	slack = new SlackBridge({
		context,
		handlers,
		focused: () => false,
		log: (message) => log(`[slack] ${message}`),
	});
	slack.start();
	let stopHeartbeat: (() => void) | undefined;
	if (workspace) {
		if (gitHosts.length)
			await setUpGitCredentials({
				home: env.HOME ?? homedir(),
				serverUrl,
				tokenFile: env.HITCHQUILL_API_TOKEN_FILE ?? "",
				gitHosts,
			}).catch((error) =>
				log(`[git] credential helper not set up: ${String(error)}`),
			);
		if (serverUrl)
			signinBin = await setUpSigninHelper({
				home: env.HOME ?? homedir(),
				serverUrl,
				tokenFile: env.HITCHQUILL_API_TOKEN_FILE ?? "",
			}).catch((error) => {
				log(`[signins] hq-signin not set up: ${String(error)}`);
				return undefined;
			});
		stopHeartbeat = startHeartbeat({
			serverUrl,
			token: currentToken,
			read: async () => {
				const at = remote.lastActiveAt();
				return {
					busy: (await (await account()).workingRuns().catch(() => 0)) > 0,
					tabs: (await remote.state()).browsers,
					...(at ? { activeAt: new Date(at).toISOString() } : {}),
					// The image the pod runs: the server starts it afresh, once it
					// is idle, when a newer one is out.
					...(env.HITCHQUILL_WORKSPACE_IMAGE
						? { image: env.HITCHQUILL_WORKSPACE_IMAGE }
						: {}),
				};
			},
			everyMs: heartbeatMs(env.HITCHQUILL_WORKSPACE_HEARTBEAT_SECONDS),
			log: (message) => log(`[workspace] ${message}`),
			// Stopped on the server: the pod is going away, so the host exits
			// (its daemons are in the same container).
			stopped: () => process.exit(0),
		});
	}
	// The one store (docs/design/one-store.md), and the Library kept the same
	// in every place.
	const stopCopies = startStoreSync(context, { log });
	// Cloud tasks show in Scheduled here as in the app: they run on the server,
	// so this host only reads and changes them (it runs no schedule itself).
	useScheduledCloud(appScheduledCloud(context));
	if (workspace) watchServerModels(context);
	const stopLibrary = startLibrarySync(context, {
		roots: defaultRoots(context, env),
		log,
	});
	log(
		`HitchQuill is reachable from the browser at ${(await remote.state()).url ?? "your team server's /app"}`,
	);
	return {
		context,
		remote,
		folders,
		stop: () => {
			stopHeartbeat?.();
			stopCopies();
			stopLibrary();
		},
	};
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
	startHeadless({ env: process.env, argv: process.argv.slice(2) }).catch(
		(error) => {
			console.error(String(error instanceof Error ? error.message : error));
			process.exit(1);
		},
	);
