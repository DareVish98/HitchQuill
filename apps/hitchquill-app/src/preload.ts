/**
 * The page's only door to the app: `window.hq.request` for the calls
 * bridge.ts allows, and `window.hq.onEvent` for a run's streamed events.
 */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("hq", {
	request: (request: unknown) => ipcRenderer.invoke("hq:request", request),
	onEvent: (listener: (message: unknown) => void) => {
		const handler = (_event: unknown, message: unknown) => listener(message);
		ipcRenderer.on("hq:event", handler);
		return () => ipcRenderer.removeListener("hq:event", handler);
	},
});
