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
	/** The person's cloud workspace and other computers, through the team
	 * server (host/peers.ts). */
	peers: {
		list: () => ipcRenderer.invoke("hq:peers", { action: "list" }),
		request: (peerId: string, message: unknown) =>
			ipcRenderer.invoke("hq:peers", { action: "request", peerId, message }),
		start: (peerId: string) =>
			ipcRenderer.invoke("hq:peers", { action: "start", peerId }),
		onEvent: (peerId: string, listener: (message: unknown) => void) => {
			const handler = (
				_event: unknown,
				payload: { peerId?: unknown; message?: unknown },
			) => {
				if (payload?.peerId === peerId) listener(payload.message);
			};
			ipcRenderer.on("hq:peer-event", handler);
			return () => ipcRenderer.removeListener("hq:peer-event", handler);
		},
	},
});
