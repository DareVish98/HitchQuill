// The headless host (src/headless.ts) runs without Electron. Its bundle
// still names the modules the app loads only on first use, so "electron"
// resolves here: anything that would reach a window, the system browser or
// the Keychain says so instead of crashing at start.
const missing = (name) =>
	new Proxy(
		{},
		{
			get(_target, key) {
				if (key === "then") return undefined;
				throw new Error(
					`${name}.${String(key)} is not available without the HitchQuill window`,
				);
			},
		},
	);

export const app = missing("app");
export const BrowserWindow = missing("BrowserWindow");
export const Notification = missing("Notification");
export const clipboard = missing("clipboard");
export const dialog = missing("dialog");
export const ipcMain = missing("ipcMain");
export const safeStorage = missing("safeStorage");
export const shell = missing("shell");
export default {
	app,
	BrowserWindow,
	Notification,
	clipboard,
	dialog,
	ipcMain,
	safeStorage,
	shell,
};
