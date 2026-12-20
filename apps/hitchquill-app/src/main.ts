/**
 * The HitchQuill app's main process. It finds or starts the daemon for the
 * app's folder, opens one window, and answers the page's requests through
 * the allow-list in bridge.ts. The page never talks to the daemon itself.
 */
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	HitchQuillClient,
	type RunHandle,
	supervisedTransport,
} from "@hitchquill/client";
import { PromptParams } from "@hitchquill/protocol";
import { app, BrowserWindow, ipcMain, shell } from "electron";
import { type BridgeRequest, checkRequest } from "./bridge.js";

const here = dirname(fileURLToPath(import.meta.url));
const folder = resolve(process.env.HITCHQUILL_APP_FOLDER ?? homedir());

/** The daemon uses node-pty, built for Node rather than Electron, so it runs
 * with Node: HITCHQUILL_NODE when set, else the `node` on PATH. */
function daemonClient(): HitchQuillClient {
	return new HitchQuillClient(
		supervisedTransport({
			workspace: folder,
			daemonEntry: resolve(here, "hitchquill-agent.js"),
			execPath: process.env.HITCHQUILL_NODE ?? "node",
			env: {
				...process.env,
				HITCHQUILL_COMMAND_POLICY:
					process.env.HITCHQUILL_COMMAND_POLICY === "sandbox"
						? "sandbox"
						: "always-ask",
			},
			onLog: (message) => console.log(`[daemon] ${message}`),
		}),
	);
}

let client: HitchQuillClient | undefined;
const runs = new Map<string, RunHandle>();

function connected(): HitchQuillClient {
	client ??= daemonClient();
	return client;
}

async function stream(window: BrowserWindow, handle: RunHandle) {
	const { sessionId, runId } = handle;
	const send = (message: object) => {
		if (!window.isDestroyed())
			window.webContents.send("hq:event", { sessionId, runId, ...message });
	};
	runs.set(runId, handle);
	try {
		for await (const event of handle.events) send({ event });
		send({ end: true });
	} catch (error) {
		send({ end: true, error: (error as Error).message });
	} finally {
		runs.delete(runId);
	}
}

async function answer(window: BrowserWindow, request: BridgeRequest) {
	const hq = connected();
	await hq.initialize();
	switch (request.kind) {
		case "folder":
			return { folder, home: folder === resolve(homedir()) };
		case "chats":
			return (await hq.listSessionSummaries()).filter(
				(chat) => !chat.parentSessionId && !chat.sideChat,
			);
		case "chat":
			return (await hq.getSession(request.sessionId)) ?? null;
		case "newChat":
			return hq.createSession(request.title ? { title: request.title } : {});
		case "send": {
			const handle = await hq.prompt(
				PromptParams.parse({
					sessionId: request.sessionId,
					prompt: request.prompt,
				}),
			);
			void stream(window, handle);
			return { runId: handle.runId, queued: handle.queued };
		}
		case "stop": {
			const handle = runs.get(request.runId);
			if (handle) await handle.cancel();
			return { stopped: Boolean(handle) };
		}
		case "decide":
			return hq.decideApproval({
				sessionId: request.sessionId,
				runId: request.runId,
				requestId: request.requestId,
				decision: request.decision,
				choice: request.decision === "approve" ? "this-time" : "deny",
			});
	}
}

function openWindow() {
	const window = new BrowserWindow({
		width: 1280,
		height: 820,
		minWidth: 860,
		minHeight: 560,
		title: "HitchQuill",
		backgroundColor: "#151618",
		titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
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
	const window = BrowserWindow.fromWebContents(event.sender);
	if (!window || !event.senderFrame?.url.startsWith("file://"))
		throw new Error("Not the HitchQuill page");
	return answer(window, checkRequest(input));
});

app.whenReady().then(() => {
	openWindow();
	app.on("activate", () => {
		if (!BrowserWindow.getAllWindows().length) openWindow();
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});
