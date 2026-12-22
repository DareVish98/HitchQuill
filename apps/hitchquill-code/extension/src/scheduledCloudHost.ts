import * as vscode from "vscode";
import { artifactServerUrl } from "./artifacts";
import type { CloudAccessService } from "./cloudAccess";
import { isBusiness } from "./edition";
import type { CloudScheduleClient } from "./scheduledCloud";
import {
	createCloudAccessCore,
	createCloudScheduleCore,
} from "./scheduledCloudCore";
import type { FilesUi } from "./taskFiles";
import { editorFilesUi } from "./taskFilesUi";

/**
 * The editor's side of cloud scheduled tasks (scheduledCloudCore.ts, shared
 * with the HitchQuill app): the editor's server, settings, files dialogs and
 * browser.
 */
export function createCloudScheduleClient(options: {
	/** The stored HitchQuill sign-in token for the server. */
	token(): Promise<string | undefined>;
	/** Where the files chosen for each task are remembered, on this computer. */
	state: vscode.Memento;
	/** Asks about files; the editor's own unless a test passes others. */
	filesUi?: () => FilesUi;
}): CloudScheduleClient {
	return createCloudScheduleCore({
		token: options.token,
		baseUrl: artifactServerUrl,
		state: options.state,
		filesUi: options.filesUi ?? editorFilesUi,
		openFolders: () =>
			(vscode.workspace.workspaceFolders ?? []).map(
				(folder) => folder.uri.fsPath,
			),
		isBusiness,
		databricksHost: () =>
			vscode.workspace
				.getConfiguration("hitchquill.provider")
				.get<string>("databricksHost", ""),
		openBrowser: (url) =>
			Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(url))),
	});
}

/**
 * The editor's side of the Sign-ins tab: signs in to a workspace in the
 * browser and hands the result to the server, keeping nothing here.
 */
export function createCloudAccess(options: {
	token(): Promise<string | undefined>;
	/** Slack's app and server as the admin's catalog set them, or nothing. */
	slack?: {
		available(): boolean;
		signIn(): Promise<{ refreshToken: string; clientId: string }>;
	};
}): CloudAccessService {
	return createCloudAccessCore({
		token: options.token,
		baseUrl: artifactServerUrl,
		isBusiness,
		defaultHost: () =>
			vscode.workspace
				.getConfiguration("hitchquill.provider")
				.get<string>("databricksHost", ""),
		openBrowser: (url) =>
			Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(url))),
		notify: (message) => void vscode.window.showWarningMessage(message),
		...(options.slack ? { slack: options.slack } : {}),
	});
}
