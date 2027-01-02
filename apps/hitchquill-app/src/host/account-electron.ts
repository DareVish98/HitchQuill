/**
 * The account service's ties to Electron: a private file for secrets, the system
 * browser, the clipboard, desktop notifications and the window. Loaded only in
 * the app (account.ts imports it on first use), so the host's tests never
 * need Electron.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	app,
	BrowserWindow,
	clipboard,
	Notification,
	safeStorage,
	shell,
} from "electron";
import { signInToDatabricks } from "../../../../packages/sdk-typescript/src/local.js";
import { loadBuildConfig, writeCliEnv } from "./account-config.js";
import { electronLegacyCipher, PrivateFileStore } from "./account-secrets.js";
import type { AccountDeps } from "./account-service.js";
import { isRemote, refuseOnComputer, remoteOpen } from "./remote.js";

/** dist/: the main bundle, with the build's config.json beside it. */
const here = dirname(fileURLToPath(import.meta.url));

function readJsonList(path: string): unknown[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

export function electronAccountDeps(): AccountDeps {
	const env = process.env;
	return {
		store: privateStore(resolve(app.getPath("userData"), "secrets.json")),
		build: loadBuildConfig(
			env.HITCHQUILL_APP_CONFIG ?? resolve(here, "config.json"),
			env,
		),
		bundledUpdateKeys:
			env.HITCHQUILL_SKIP_DEFAULT_CONFIG === "1"
				? []
				: readJsonList(resolve(here, "update-trusted-keys.json")),
		env,
		saveCliEnv: (daemonEnv) => {
			if (app.isPackaged)
				writeCliEnv(
					resolve(homedir(), ".hitchquill", "app-env.json"),
					daemonEnv,
				);
		},
		fetch: globalThis.fetch,
		async openBrowser(url) {
			if (isRemote()) return remoteOpen(url);
			if (!/^https:\/\/|^http:\/\/localhost[:/]/.test(url)) return false;
			try {
				await shell.openExternal(url);
				return true;
			} catch {
				return false;
			}
		},
		clipboard: async (text) => {
			refuseOnComputer("The clipboard");
			await clipboard.writeText(text);
		},
		notify(notice) {
			if (!Notification.isSupported()) return Promise.resolve("unsupported");
			return new Promise((done) => {
				const note = new Notification({
					title: notice.title,
					body: notice.body,
					silent: false,
				});
				note.on("click", () => done("clicked"));
				note.on("close", () => done("closed"));
				note.on("failed", () => done("unsupported"));
				note.show();
			});
		},
		focused: () =>
			BrowserWindow.getAllWindows().some(
				(window) => !window.isDestroyed() && window.isFocused(),
			),
		focusWindow() {
			const window = BrowserWindow.getAllWindows().find(
				(entry) => !entry.isDestroyed(),
			);
			if (!window) return;
			if (window.isMinimized()) window.restore();
			window.show();
			window.focus();
			if (process.platform === "darwin") app.focus({ steal: true });
		},
		quit: () => app.quit(),
		signInToDatabricks,
		platform: process.platform,
		arch: process.arch,
	};
}

/** A private file, carrying over (in the background, once) what an earlier
 * build kept encrypted with the keychain. */
function privateStore(path: string): PrivateFileStore {
	const store = new PrivateFileStore(path, electronLegacyCipher(safeStorage));
	void store.start();
	return store;
}
