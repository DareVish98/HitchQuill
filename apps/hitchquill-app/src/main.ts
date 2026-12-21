/**
 * The HitchQuill app's main process. It opens one window and answers the
 * page's requests (host/*.ts, checked field by field) by talking to the
 * daemons of the folders the app works in. The page never talks to a daemon
 * itself and never sees credentials.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { accountService } from "./host/account.js";
import { dispatch } from "./host/dispatch.js";
import { Folders } from "./host/folders.js";
import { allHandlers } from "./host/index.js";
import { startScheduled } from "./host/scheduled.js";
import type { HostContext } from "./host/types.js";
import { Settings } from "./settings.js";

const here = dirname(fileURLToPath(import.meta.url));
const handlers = allHandlers();
const settings = new Settings(
	resolve(app.getPath("userData"), "settings.json"),
);

/** The daemon uses node-pty, built for Node rather than Electron, so it runs
 * with Node: HITCHQUILL_NODE when set, else the `node` on PATH. */
const folders = new Folders({
	daemonEntry: resolve(here, "hitchquill-agent.js"),
	execPath: process.env.HITCHQUILL_NODE ?? "node",
	env: {
		...process.env,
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
		return client;
	},
	folders: () => folders.list(),
	send(topic, payload = {}) {
		for (const window of BrowserWindow.getAllWindows())
			if (!window.isDestroyed())
				window.webContents.send("hq:event", { topic, ...payload });
	},
	settings,
	async openExternal(target) {
		if (/^https:\/\//.test(target)) await shell.openExternal(target);
		else if (target.startsWith("/")) shell.showItemInFolder(target);
	},
	openPath: (path) => shell.openPath(path),
	trashItem: (path) => shell.trashItem(path),
	showItemInFolder: (path) => shell.showItemInFolder(path),
	async pickFile(options = {}) {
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

ipcMain.handle("hq:request", async (event, input: unknown) => {
	if (!event.senderFrame?.url.startsWith("file://"))
		throw new Error("Not the HitchQuill page");
	return dispatch(handlers, input, context);
});

app.whenReady().then(async () => {
	await settings.load();
	openWindow();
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
