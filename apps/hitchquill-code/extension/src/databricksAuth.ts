import { signInToDatabricks } from "@hitchquill/sdk";
import * as vscode from "vscode";
import { CredentialKey } from "./credentialBroker";
import type { DaemonClient } from "./rpc";

/**
 * The editor's own Databricks sign-in ("Sign in with Databricks"). The
 * browser flow is shared with cloud tasks (`signInToDatabricks` in the SDK),
 * which each get a sign-in of their own so renewing one never revokes this.
 */
export class DatabricksSignInHandler implements vscode.Disposable {
	private busy = false;

	async authenticateWithDatabricks(daemon: DaemonClient): Promise<void> {
		if (this.busy) {
			throw new Error("A Databricks sign-in is already in progress");
		}
		const provider = vscode.workspace.getConfiguration("hitchquill.provider");
		const workspaceUrl = provider.get<string>("databricksHost", "").trim();
		if (!workspaceUrl) {
			throw new Error("Set the Databricks workspace host before signing in");
		}
		this.busy = true;
		let refreshToken: string;
		try {
			({ refreshToken } = await signInToDatabricks({
				workspaceUrl,
				openBrowser: (url) =>
					Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(url))),
			}));
		} finally {
			this.busy = false;
		}
		// Store the token before switching auth mode. The configuration change
		// can restart the daemon immediately; it must never start with the new
		// mode and the old (expired or absent) credential.
		await daemon.setCredential(
			CredentialKey.databricksOAuthRefreshToken,
			refreshToken,
			false,
		);
		await daemon.shareDatabricksRefreshToken(refreshToken);
		if (provider.get<string>("databricksAuth", "cli") !== "oauth-user") {
			await provider.update(
				"databricksAuth",
				"oauth-user",
				vscode.ConfigurationTarget.Global,
			);
		}
	}

	dispose(): void {}
}
