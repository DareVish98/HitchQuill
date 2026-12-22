/**
 * The connector sign-ins' ties to Electron: the encrypted file they are kept
 * in and the system browser. Loaded only in the app (connector-auth.ts
 * imports it on first use), so the host's tests never need Electron.
 */
import { resolve } from "node:path";
import { app, safeStorage, shell } from "electron";
import { EncryptedFileStore } from "./account-secrets.js";
import { type ConnectorDeps, openableSignInUrl } from "./connector-auth.js";
import { refuseOnComputer } from "./remote.js";

export function electronConnectorDeps(): ConnectorDeps {
	return {
		// Apart from the account's secrets: each file has one writer, which
		// keeps the whole map, so two stores on one file would undo each other.
		secrets: new EncryptedFileStore(
			resolve(app.getPath("userData"), "connector-secrets.json"),
			{
				available: () => safeStorage.isEncryptionAvailable(),
				encrypt: (plain) => safeStorage.encryptString(plain),
				decrypt: (data) => safeStorage.decryptString(data),
			},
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
