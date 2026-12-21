import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { artifactServerUrl } from "./artifacts";
import { trackPanel } from "./uiViews";
import { showInWindow } from "./windows";

export const ADMIN_VIEW = "hitchquill.adminScreen";

/** A call the Admin page asks the app to make. */
export type AdminRequest = {
	type: "adminRequest";
	id: number;
	path: string;
	method: string;
	contentType?: string;
	body?: string;
};

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

/** Whether the page may ask for this: the server's own API, nothing else. */
export function adminPathAllowed(path: unknown): path is string {
	if (typeof path !== "string" || !path.startsWith("/")) return false;
	if (path.startsWith("//") || path.includes("\\")) return false;
	const bare = path.split(/[?#]/, 1)[0] ?? "";
	if (bare.split("/").some((part) => part === ".." || part === "."))
		return false;
	return bare === "/auth/me" || bare.startsWith("/v1/");
}

export type AdminScreenOptions = {
	extensionUri: vscode.Uri;
	/** The person's HitchQuill sign-in, or undefined when signed out. */
	token(): Promise<string | undefined>;
	signIn(): Thenable<unknown>;
	fetch?: typeof fetch;
};

/**
 * Admin as a screen of the app: the admin pages, with every server call made
 * here with the person's own sign-in, so there is no browser, address bar or
 * second sign-in.
 */
export class AdminScreen implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;

	constructor(private readonly options: AdminScreenOptions) {}

	async open(): Promise<void> {
		if (this.panel) {
			this.panel.reveal();
			return;
		}
		const root = vscode.Uri.joinPath(this.options.extensionUri, "out", "admin");
		const { panel } = await showInWindow(
			{
				key: "admin",
				title: "HitchQuill Admin",
				viewType: ADMIN_VIEW,
				persist: false,
				screen: true,
			},
			undefined,
			(column) =>
				vscode.window.createWebviewPanel(ADMIN_VIEW, "Admin", column, {
					enableScripts: true,
					retainContextWhenHidden: true,
					localResourceRoots: [root],
				}),
		);
		this.panel = panel;
		trackPanel(panel, "admin");
		panel.webview.html = this.html(panel.webview, root);
		panel.webview.onDidReceiveMessage((message: unknown) =>
			this.receive(panel, message),
		);
		panel.onDidDispose(() => {
			if (this.panel === panel) this.panel = undefined;
		});
	}

	dispose(): void {
		this.panel?.dispose();
	}

	private async receive(
		panel: vscode.WebviewPanel,
		message: unknown,
	): Promise<void> {
		const item = message as Omit<Partial<AdminRequest>, "type"> & {
			type?: string;
		};
		if (item?.type === "signIn") {
			await this.options.signIn();
			// Signed in now: the page starts again with the new sign-in.
			panel.webview.html = this.html(
				panel.webview,
				vscode.Uri.joinPath(this.options.extensionUri, "out", "admin"),
			);
			return;
		}
		if (item?.type !== "adminRequest" || typeof item.id !== "number") return;
		const answer = await this.call(item).catch((error: unknown) => ({
			status: 502,
			contentType: "application/json",
			body: JSON.stringify({
				error: `HitchQuill couldn't reach the server: ${error instanceof Error ? error.message : String(error)}`,
			}),
		}));
		void panel.webview.postMessage({
			type: "adminResponse",
			id: item.id,
			...answer,
		});
	}

	/** Makes one call for the page, with the person's sign-in. */
	async call(
		item: Omit<Partial<AdminRequest>, "type">,
	): Promise<{ status: number; contentType?: string; body: string }> {
		const method = String(item.method ?? "GET").toUpperCase();
		if (!adminPathAllowed(item.path) || !METHODS.has(method))
			return {
				status: 400,
				contentType: "application/json",
				body: JSON.stringify({ error: "Admin can't ask for that" }),
			};
		const token = await this.options.token();
		if (!token)
			return {
				status: 401,
				contentType: "application/json",
				body: JSON.stringify({ error: "Sign in to HitchQuill" }),
			};
		const response = await (this.options.fetch ?? fetch)(
			`${artifactServerUrl()}${item.path}`,
			{
				method,
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/json",
					...(item.contentType ? { "content-type": item.contentType } : {}),
				},
				...(typeof item.body === "string" && method !== "GET"
					? { body: item.body }
					: {}),
				redirect: "manual",
				signal: AbortSignal.timeout(30_000),
			},
		);
		const body = await response.text();
		// A sign-in from before the app's token could reach the admin API: ask
		// for a fresh sign-in (Admin shows its sign-in), not a raw error.
		if (
			response.status === 403 &&
			body.includes("token scope does not permit this endpoint")
		)
			return {
				status: 401,
				contentType: "application/json",
				body: JSON.stringify({ error: "Sign in again to use Admin" }),
			};
		return {
			status: response.status,
			contentType: response.headers.get("content-type") ?? undefined,
			body,
		};
	}

	private html(webview: vscode.Webview, root: vscode.Uri): string {
		const nonce = randomBytes(16).toString("base64");
		const asset = (name: string) =>
			webview.asWebviewUri(vscode.Uri.joinPath(root, name)).toString();
		return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset("admin.css")}"><title>Admin</title></head>
<body><div id="root"></div><script nonce="${nonce}" src="${asset("admin.js")}"></script></body></html>`;
	}
}
