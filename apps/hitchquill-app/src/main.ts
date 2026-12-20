/**
 * The HitchQuill app's main process. It opens one window and answers the
 * page's requests (host/*.ts, checked field by field) by talking to the
 * daemons of the folders the app works in. The page never talks to a daemon
 * itself and never sees credentials.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, shell } from "electron";
import { dispatch } from "./host/dispatch.js";
import { Folders } from "./host/folders.js";
import { allHandlers } from "./host/index.js";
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
	added: () => settings.get<string[]>("folders") ?? [],
	log: (message) => console.log(`[daemon] ${message}`),
});

const context: HostContext = {
	client: (folder) => folders.client(folder),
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
	app.on("activate", () => {
		if (!BrowserWindow.getAllWindows().length) openWindow();
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});
