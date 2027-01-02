/**
 * The HitchQuill app's main process. It opens one window and answers the
 * page's requests (host/*.ts, checked field by field) by talking to the
 * daemons of the folders the app works in. The page never talks to a daemon
 * itself and never sees credentials.
 */

// First, before anything connects: trust the keychain (system-ca.ts).
import "./system-ca.js";
import { execFile, spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { registerAdminScheme, serveAdmin } from "./admin-protocol.js";
import { repairBundle } from "./bundle-repair.js";
import { accountService } from "./host/account.js";
import { AppActions } from "./host/app-actions.js";
import { browserRequest, isBrowserRequest } from "./host/browser.js";
import { linkCliCommands } from "./host/cli-command.js";
import { watchMcpTokens } from "./host/connector-auth.js";
import { dispatch } from "./host/dispatch.js";
import { fileLog } from "./host/file-log.js";
import { Folders } from "./host/folders.js";
import { allHandlers } from "./host/index.js";
import { keepConnectors } from "./host/library-server.js";
import { startLibrarySync } from "./host/library-sync.js";
import { syncMcpServers } from "./host/mcp-sync.js";
import { PeersBridge, peersBrowserId } from "./host/peers.js";
import { isRemote, remoteOpen } from "./host/remote.js";
import { computerName, remoteControlService } from "./host/remote-service.js";
import {
	resumeAfterUpdate,
	resumeMarkerPath,
} from "./host/resume-after-update.js";
import { startScheduled, useScheduledCloud } from "./host/scheduled.js";
import { appScheduledCloud } from "./host/scheduled-cloud.js";
import { watchServerModels } from "./host/server-models.js";
import { SlackBridge } from "./host/slack-bridge.js";
import { startStoreSync } from "./host/store-sync.js";
import type { HostContext } from "./host/types.js";
import { bundleOf, UpdateInstaller } from "./host/updater.js";
import { Settings } from "./settings.js";

const here = dirname(fileURLToPath(import.meta.url));
// Before Electron starts its helpers: a copy whose helper lost its run
// permission quits at once, so put the modes back first.
if (app.isPackaged && process.platform === "darwin") {
	const bundle = bundleOf(process.execPath);
	const mended = bundle ? repairBundle(bundle) : [];
	if (mended.length)
		console.warn(
			`[startup] gave back file modes to ${mended.length} app files`,
		);
}
registerAdminScheme();
const handlers = allHandlers();
/** Chats use the app as the person does (host/app-actions.ts). */
const appActions = new AppActions(handlers, () => context);
let slack: SlackBridge | undefined;
const settings = new Settings(
	resolve(app.getPath("userData"), "settings.json"),
);

/** The daemon runs as Node. The installed app runs it on its own Electron
 * (node-pty is an N-API module, so one binary serves both), and needs no Node
 * on the Mac; a checkout runs it with the `node` on PATH. HITCHQUILL_NODE
 * picks another. */
const ownNode = !process.env.HITCHQUILL_NODE && app.isPackaged;
const folders = new Folders({
	daemonEntry: resolve(here, "hitchquill-agent.js"),
	execPath:
		process.env.HITCHQUILL_NODE ?? (ownNode ? process.execPath : "node"),
	env: {
		...process.env,
		...(ownNode ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
		HITCHQUILL_COMMAND_POLICY:
			process.env.HITCHQUILL_COMMAND_POLICY === "sandbox"
				? "sandbox"
				: "always-ask",
	},
	// The sign-in and model provider each daemon starts with: settings
	// in its environment, secrets through its private pipe.
	extraEnv: async () => (await accountService(context)).daemonEnv(),
	credentials: async () =>
		(await (await accountService(context)).daemonCredentials()) as
			| Record<string, unknown>
			| undefined,
	added: () => settings.get<string[]>("folders") ?? [],
	log: (message) => console.log(`[daemon] ${message}`),
});

const ON = " works only in HitchQuill on the computer, not from the browser";
/** For openPath, which answers with an error message rather than throwing. */
const onComputer = (what: string) => Promise.resolve(`${what}${ON}`);

const attaching = new Set<string>();
const context: HostContext = {
	async client(folder) {
		const client = await folders.client(folder);
		// Every daemon gets the sign-in, and its renewals from now on (once:
		// attaching asks for the client again).
		const key = folder ?? "";
		if (!attaching.has(key)) {
			attaching.add(key);
			void accountService(context)
				.then((account) => account.attach(folder))
				.catch(() => attaching.delete(key));
		}
		// Its MCP servers get the sign-ins kept here, now and as they renew.
		const log = (message: string) => console.log(`[connectors] ${message}`);
		watchMcpTokens(context, client, log, async () => {
			await keepConnectors(context);
			return syncMcpServers(client, folder ?? folders.home, folders.home, log);
		});
		return client;
	},
	folders: () => folders.list(),
	send(topic, payload = {}) {
		for (const window of BrowserWindow.getAllWindows())
			if (!window.isDestroyed())
				window.webContents.send("hq:event", { topic, ...payload });
		// And to the browser tabs using this computer, if any.
		remote.event({ topic, ...payload });
		// And what the person chose to hear about in Slack.
		if (topic === "run") {
			slack?.onRun(payload);
			appActions.onRun(payload);
		}
	},
	environment: { kind: "computer", name: computerName() },
	settings,
	async openExternal(target) {
		// From a browser tab: the tab opens links itself, and files are not
		// opened at a computer nobody is sitting at.
		if (remoteOpen(target)) return;
		if (/^https:\/\//.test(target)) await shell.openExternal(target);
		else if (target.startsWith("/")) shell.showItemInFolder(target);
	},
	openPath: async (path) =>
		isRemote() ? onComputer("Opening files") : shell.openPath(path),
	trashItem: async (path) => {
		if (isRemote()) throw new Error(`Moving files to the Trash${ON}`);
		await shell.trashItem(path);
	},
	showItemInFolder: (path) => {
		if (isRemote()) throw new Error(`Showing files in Finder${ON}`);
		shell.showItemInFolder(path);
	},
	async pickFile(options = {}) {
		if (isRemote()) throw new Error(`Choosing a file${ON}`);
		const window = BrowserWindow.getFocusedWindow();
		const pick = {
			...(options.title ? { title: options.title } : {}),
			properties: ["openFile" as const],
		};
		const result = window
			? await dialog.showOpenDialog(window, pick)
			: await dialog.showOpenDialog(pick);
		return result.canceled ? undefined : result.filePaths[0];
	},
	dataDir: app.getPath("userData"),
	forgetFolders: () => folders.forget(),
	appVersion: app.getVersion(),
};

/** Updates: the installed app replaces itself; a checkout never does. */
const installer = new UpdateInstaller({
	fetch: globalThis.fetch,
	dir: resolve(app.getPath("userData"), "updates"),
	appBundle:
		app.isPackaged && process.platform === "darwin"
			? bundleOf(process.execPath)
			: undefined,
	run: (command, args) =>
		new Promise((done, fail) =>
			execFile(command, args, (error) => (error ? fail(error) : done())),
		),
	spawnDetached(script) {
		const child = spawn("/bin/bash", ["-c", script], {
			detached: true,
			stdio: "ignore",
		});
		child.unref();
	},
	pid: process.pid,
	quit: () => app.quit(),
	changed: (state) => context.send("update", { state }),
});

async function installNewest(): Promise<void> {
	const account = await accountService(context);
	let candidate = account.updateCandidate();
	if (!candidate) {
		await account.checkForUpdates();
		candidate = account.updateCandidate();
	}
	if (!candidate) throw new Error("HitchQuill is up to date");
	await installer.prepare(candidate);
}

context.updates = {
	state: () => installer.current(),
	install: installNewest,
	async restart() {
		const ready = installer.ready();
		// Remembered until the new version runs: then its channel sequence is
		// the one checked against, so an older manifest is never accepted again.
		if (ready) await settings.set("updatePending", ready);
		installer.restart();
	},
};

/** In the background: at launch and every six hours, the newest version is
 * downloaded and waits for a restart (the footer offers it). */
function watchForUpdates(): void {
	if (!bundleOf(process.execPath) || !app.isPackaged) return;
	const look = async () => {
		if (installer.current().status === "ready") return;
		try {
			const account = await accountService(context);
			const result = await account.checkForUpdates();
			if (result.status === "available" && account.updateCandidate())
				await installNewest();
		} catch (error) {
			console.log(`[updates] ${String(error)}`);
		}
	};
	setTimeout(() => void look(), 45_000).unref();
	setInterval(() => void look(), 6 * 3_600_000).unref();
}

/** The version an update was restarted into: its sequence is now the one
 * this install has seen. */
async function settleUpdate(): Promise<void> {
	const pending = settings.get<{ version: string; sequence: number }>(
		"updatePending",
	);
	if (!pending) return;
	if (pending.version === app.getVersion())
		await settings.set("updateSequence", pending.sequence);
	await settings.set("updatePending", undefined);
}

function openWindow() {
	const window = new BrowserWindow({
		width: 1360,
		height: 880,
		minWidth: 900,
		minHeight: 600,
		title: "HitchQuill",
		backgroundColor: settings.get("theme") === "light" ? "#f7f5f2" : "#151618",
		titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
		trafficLightPosition: { x: 16, y: 24 },
		webPreferences: {
			preload: resolve(here, "preload.cjs"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
		},
	});
	window.webContents.on("will-navigate", (event) => event.preventDefault());
	window.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https:\/\//.test(url)) void shell.openExternal(url);
		return { action: "deny" };
	});
	void window.loadFile(resolve(here, "page/index.html"));
	return window;
}

// ---- Using this computer from the browser (docs/web-app.md) -----------
// Retired: the browser uses the cloud workspace, so no line to this computer
// opens, even for someone who had turned it on before (2.0.30).
const remote = remoteControlService({
	context,
	handlers,
	retired: true,
	log: (message) => console.log(`[browser] ${message}`),
});
context.remoteControl = remote;

// ---- HitchQuill in the person's Slack (slack-bridge.ts) ----------------
slack = new SlackBridge({
	context,
	handlers,
	focused: () =>
		BrowserWindow.getAllWindows().some(
			(window) => !window.isDestroyed() && window.isFocused(),
		),
	// Kept on disk too: why a message from Slack went unanswered can be read
	// after the fact.
	log: fileLog(join(app.getPath("userData"), "logs", "slack.log"), (line) =>
		console.log(`[slack] ${line}`),
	),
});
slack.start();

// ---- The person's other places (docs/design/cloud-workspace.md) -------
// Their cloud workspace and other computers, opened as a browser tab would
// open them, so the page lists their chats beside this computer's. Only to
// this app's own window: never to browser tabs using this computer.
const toWindows = (channel: string, payload: unknown) => {
	for (const window of BrowserWindow.getAllWindows())
		if (!window.isDestroyed()) window.webContents.send(channel, payload);
};
const peers = new PeersBridge({
	server: async () => (await accountService(context)).relayServer(),
	ownComputerId: () => settings.get<string>("computerId"),
	browserId: () => peersBrowserId(settings),
	event: (peerId, message) => toWindows("hq:peer-event", { peerId, message }),
	changed: (list) => toWindows("hq:event", { topic: "peers", peers: list }),
});

ipcMain.handle("hq:peers", async (event, input: unknown) => {
	if (!event.senderFrame?.url.startsWith("file://"))
		throw new Error("Not the HitchQuill page");
	const call =
		input && typeof input === "object"
			? (input as { action?: unknown; peerId?: unknown; message?: unknown })
			: {};
	const peerId = typeof call.peerId === "string" ? call.peerId : "";
	if (call.action === "list") return peers.list();
	if (call.action === "start") return peers.start(peerId);
	if (call.action === "request") return peers.request(peerId, call.message);
	throw new Error("Not a peers request");
});

ipcMain.handle("hq:request", async (event, input: unknown) => {
	if (!event.senderFrame?.url.startsWith("file://"))
		throw new Error("Not the HitchQuill page");
	// The in-app browser answers for the window the request came from.
	if (isBrowserRequest(input)) return browserRequest(event.sender, input);
	const result = await dispatch(handlers, input, context);
	// Library → Slack changed: look again at once.
	const kind = (input as { kind?: unknown }).kind;
	if (
		typeof kind === "string" &&
		kind.startsWith("library.slack.") &&
		kind !== "library.slack.state"
	)
		void slack?.state(true);
	return result;
});

app.whenReady().then(async () => {
	serveAdmin(resolve(here, "admin"));
	await settings.load();
	await settleUpdate();
	openWindow();
	watchForUpdates();
	// `hqai` in a terminal runs this app's CLI (host/cli-command.ts).
	if (app.isPackaged && process.platform === "darwin")
		void linkCliCommands(resolve(here, "hqai")).then((results) => {
			for (const result of results)
				if (result.status !== "current")
					console.log(
						`[cli] ${result.name}: ${result.status}${result.detail ? ` (${result.detail})` : ""}`,
					);
		});
	// The browser uses the cloud workspace, never this computer: the line
	// for browser tabs is not opened.
	// The installer stopped the folders' agents to update them: their chats
	// carry on now, in agents of this version.
	void resumeAfterUpdate({
		markerPath: resumeMarkerPath(),
		client: (folder) => context.client(folder),
		log: (message) => console.log(`[updates] ${message}`),
	})
		.then((count) => {
			if (count) console.log(`[updates] resumed ${count} chat(s)`);
		})
		.catch((error) => console.log(`[updates] ${String(error)}`));
	// The person's other places come and go (a workspace starts, a laptop
	// sleeps): the page hears of it through the `peers` event.
	setInterval(() => void peers.list().catch(() => undefined), 60_000).unref();
	// Cloud tasks a team server holds show in Scheduled, as in HitchQuill Code.
	useScheduledCloud(appScheduledCloud(context));
	// The one store, only with a team server (docs/design/one-store.md), and
	// the Library kept the same in every place.
	// On disk too: why a chat differs between places can be read afterwards.
	const syncLog = fileLog(
		join(app.getPath("userData"), "logs", "sync.log"),
		(line) => console.log(line),
	);
	startStoreSync(context, { log: syncLog });
	watchServerModels(context);
	startLibrarySync(context, { log: syncLog });
	// Scheduled tasks run from launch, not from when the screen first opens.
	void startScheduled(context).catch((error) =>
		console.log(`[scheduled] not started: ${String(error)}`),
	);
	app.on("activate", () => {
		if (!BrowserWindow.getAllWindows().length) openWindow();
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});
