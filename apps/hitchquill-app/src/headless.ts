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
 */
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CredentialKey } from "@shell/credentialBroker";
import { setAccountDeps } from "./host/account.js";
import { loadBuildConfig } from "./host/account-config.js";
import { MemoryStore } from "./host/account-secrets.js";
import { setConnectorDeps } from "./host/connector-auth.js";
import { Folders } from "./host/folders.js";
import { allHandlers } from "./host/index.js";
import { remoteOpen } from "./host/remote.js";
import { computerName, remoteControlService } from "./host/remote-service.js";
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

/** Reads `--name` and every `--folder`. */
export function headlessArgs(argv: string[]): {
	name?: string;
	folders: string[];
} {
	const folders: string[] = [];
	let name: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--name") name = argv[++i];
		else if (arg === "--folder" && argv[i + 1])
			folders.push(resolve(argv[++i] as string));
	}
	return { ...(name ? { name } : {}), folders };
}

/** Starts the host and its line; resolves once it is set up. */
export async function startHeadless(options: HeadlessOptions) {
	const { env } = options;
	const log = options.log ?? ((message: string) => console.log(message));
	const token = env.HITCHQUILL_API_TOKEN;
	if (!env.HITCHQUILL_ARTIFACT_SERVER_URL)
		throw new Error("Set HITCHQUILL_ARTIFACT_SERVER_URL to your team server");
	if (!token)
		throw new Error("Set HITCHQUILL_API_TOKEN to your HitchQuill token");
	const args = headlessArgs(options.argv);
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
		openBrowser: async () => false,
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
	setConnectorDeps(async () => ({
		secrets: new MemoryStore(),
		openBrowser: async () => false,
	}));
	const handlers = allHandlers();
	const folders = new Folders({
		daemonEntry: options.daemonEntry ?? resolve(here, "hitchquill-agent.js"),
		execPath: env.HITCHQUILL_NODE ?? process.execPath,
		env: {
			...env,
			HITCHQUILL_COMMAND_POLICY:
				env.HITCHQUILL_COMMAND_POLICY === "sandbox" ? "sandbox" : "always-ask",
		},
		extraEnv: async () => (await account()).daemonEnv(),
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
		async client(folder) {
			const client = await folders.client(folder);
			const key = folder ?? "";
			if (!attaching.has(key)) {
				attaching.add(key);
				void account()
					.then((service) => service.attach(folder))
					.catch(() => attaching.delete(key));
			}
			return client;
		},
		folders: () => folders.list(),
		send(topic, payload = {}) {
			remote.event({ topic, ...payload });
		},
		settings,
		async openExternal(target) {
			// A browser tab's links go back to it (remote.ts); nothing else
			// opens here: nobody is sitting at this computer.
			remoteOpen(target);
		},
		dataDir,
		forgetFolders: () => folders.forget(),
		appVersion: VERSION,
	};
	const remote = remoteControlService({
		context,
		handlers,
		log: (message) => log(`[browser] ${message}`),
		name: args.name ?? computerName(),
	});
	context.remoteControl = remote;
	// The only way to use this host is from the browser: always on.
	await remote.set(true);
	log(
		`HitchQuill is reachable from the browser at ${(await remote.state()).url ?? "your team server's /app"}`,
	);
	return { context, remote, folders };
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
