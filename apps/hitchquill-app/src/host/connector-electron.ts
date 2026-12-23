/**
 * The connector sign-ins' ties to Electron: the private file they are kept
 * in and the system browser. Loaded only in the app (connector-auth.ts
 * imports it on first use), so the host's tests never need Electron.
 */
import { resolve } from "node:path";
import { app, safeStorage, shell } from "electron";
import { electronLegacyCipher, PrivateFileStore } from "./account-secrets.js";
import { type ConnectorDeps, openableSignInUrl } from "./connector-auth.js";
import { refuseOnComputer } from "./remote.js";

export function electronConnectorDeps(): ConnectorDeps {
	return {
		// Apart from the account's secrets: each file has one writer, which
		// keeps the whole map, so two stores on one file would undo each other.
		secrets: privateStore(
			resolve(app.getPath("userData"), "connector-secrets.json"),
		),
		async openBrowser(url) {
			refuseOnComputer("Signing in to a connector");
			if (!openableSignInUrl(url)) return false;
			try {
				await shell.openExternal(url);
				return true;
			} catch {
				return false;
			}
		},
	};
}

/** A private file, carrying over (in the background, once) what an earlier
 * build kept encrypted with the keychain. */
function privateStore(path: string): PrivateFileStore {
	const store = new PrivateFileStore(path, electronLegacyCipher(safeStorage));
	void store.start();
	return store;
}
