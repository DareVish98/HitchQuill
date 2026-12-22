/**
 * The in-app browser: web pages in tabs inside the app's window, drawn where
 * the Browser tab of a chat's side panel asks (browser.place), as HitchQuill
 * Code's integrated browser had them. Each tab is an Electron WebContentsView
 * with the settings of browser-core.ts: no Node, no preload (so no way to the
 * app's requests), its own isolated world, the sandbox, and a session of its
 * own. Downloads and permission prompts are refused; only http and https
 * pages open here, mail and phone links go to the system, the rest nowhere.
 *
 * The app's page reaches it through `browser.*` requests (main.ts sends them
 * here with the window they came from) and hears back on the "browser" topic.
 */
import {
	BrowserWindow,
	Menu,
	type MenuItemConstructorOptions,
	type Session,
	session,
	shell,
	type WebContents,
	WebContentsView,
} from "electron";
import {
	type Bounds,
	BROWSER_PARTITION,
	type BrowserRequest,
	type BrowserState,
	browserUserAgent,
	browserWebPreferences,
	destinationOf,
	MAX_TABS,
	parseBrowserRequest,
	permissionAllowed,
	scaleBounds,
	type TabState,
} from "./browser-core.js";
import { RequestError } from "./check.js";

export { isBrowserRequest } from "./browser-core.js";

interface Tab {
	id: string;
	view: WebContentsView;
	error?: string;
}

let configured: Session | undefined;

/** The pages' session, set up once: what they may ask for and what happens
 * to a download. */
export function browserSession(notify: (notice: string) => void): Session {
	const pages = session.fromPartition(BROWSER_PARTITION);
	if (configured === pages) return pages;
	configured = pages;
	pages.setUserAgent(browserUserAgent(pages.getUserAgent()));
	pages.setPermissionRequestHandler((_contents, permission, callback) =>
		callback(permissionAllowed(permission)),
	);
	pages.setPermissionCheckHandler((_contents, permission) =>
		permissionAllowed(permission),
	);
	pages.setDevicePermissionHandler(() => false);
	pages.setDisplayMediaRequestHandler((_request, callback) => callback({}));
	pages.on("select-hid-device", (event, _details, callback) => {
		event.preventDefault();
		callback(null);
	});
	pages.on("select-serial-port", (event, _ports, _contents, callback) => {
		event.preventDefault();
		callback("");
	});
	pages.on("select-usb-device", (event, _details, callback) => {
		event.preventDefault();
		callback();
	});
	pages.on("will-download", (event, item) => {
		event.preventDefault();
		notify(
			`Downloads don't run in the app's browser. To download ${item.getFilename() || "this file"}, open the page in your browser.`,
		);
	});
	return pages;
}

/** Sends an address the app doesn't show to where it belongs. */
function sendAway(url: string): void {
	if (destinationOf(url) === "system") void shell.openExternal(url);
}

export class InAppBrowser {
	private tabs: Tab[] = [];
	private active: string | undefined;
	private bounds: Bounds | undefined;
	private next = 1;

	constructor(private readonly window: BrowserWindow) {
		window.on("closed", () => {
			for (const tab of this.tabs) this.destroy(tab);
			this.tabs = [];
			browsers.delete(window);
		});
		window.webContents.on("zoom-changed", () => this.layout());
	}

	state(): BrowserState {
		return {
			tabs: this.tabs.map((tab) => this.tabState(tab)),
			...(this.active ? { active: this.active } : {}),
		};
	}

	/** Runs one checked request from the app's page. */
	run(request: BrowserRequest): BrowserState {
		switch (request.kind) {
			case "browser.state":
				break;
			case "browser.open":
				this.open(request.url);
				break;
			case "browser.go": {
				const tab = request.tabId ? this.tab(request.tabId) : undefined;
				if (tab) {
					this.active = tab.id;
					void tab.view.webContents.loadURL(request.url).catch(() => undefined);
					this.layout();
				} else this.open(request.url, { reuse: false });
				break;
			}
			case "browser.back":
				this.tab(request.tabId).view.webContents.navigationHistory.goBack();
				break;
			case "browser.forward":
				this.tab(request.tabId).view.webContents.navigationHistory.goForward();
				break;
			case "browser.reload":
				this.tab(request.tabId).view.webContents.reload();
				break;
			case "browser.stop":
				this.tab(request.tabId).view.webContents.stop();
				break;
			case "browser.select":
				this.active = this.tab(request.tabId).id;
				this.layout();
				break;
			case "browser.close":
				this.close(this.tab(request.tabId));
				break;
			case "browser.external": {
				const url = this.tab(request.tabId).view.webContents.getURL();
				if (destinationOf(url) !== "app")
					throw new RequestError("This page has no web address to open");
				void shell.openExternal(url);
				break;
			}
			case "browser.place":
				this.bounds = request.bounds;
				this.layout();
				break;
		}
		return this.state();
	}

	/** Opens a page: in the tab already showing that address, or a new one. */
	open(url: string, { reuse = true } = {}): Tab {
		const same = reuse
			? this.tabs.find((tab) => tab.view.webContents.getURL() === url)
			: undefined;
		if (same) {
			this.active = same.id;
			this.layout();
			this.changed();
			return same;
		}
		if (this.tabs.length >= MAX_TABS)
			throw new RequestError(
				`The browser has ${MAX_TABS} tabs open: close one first`,
			);
		const view = new WebContentsView({
			webPreferences: browserWebPreferences(),
		});
		view.setBackgroundColor("#ffffff");
		const tab: Tab = { id: `tab-${this.next++}`, view };
		this.tabs.push(tab);
		this.active = tab.id;
		this.wire(tab);
		void view.webContents.loadURL(url).catch(() => undefined);
		this.layout();
		this.changed();
		return tab;
	}

	private tab(tabId: string): Tab {
		const tab = this.tabs.find((entry) => entry.id === tabId);
		if (!tab) throw new RequestError("That tab is closed");
		return tab;
	}

	private tabState(tab: Tab): TabState {
		const contents = tab.view.webContents;
		const url = contents.getURL();
		return {
			id: tab.id,
			url,
			title: contents.getTitle() || url,
			loading: contents.isLoading(),
			canGoBack: contents.navigationHistory.canGoBack(),
			canGoForward: contents.navigationHistory.canGoForward(),
			...(tab.error ? { error: tab.error } : {}),
		};
	}

	private close(tab: Tab): void {
		const at = this.tabs.indexOf(tab);
		this.tabs.splice(at, 1);
		this.destroy(tab);
		if (this.active === tab.id)
			this.active = (this.tabs[at] ?? this.tabs[at - 1])?.id;
		this.layout();
	}

	private destroy(tab: Tab): void {
		try {
			this.window.contentView.removeChildView(tab.view);
		} catch {
			// The window is already gone.
		}
		if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
	}

	/** Shows the active tab where the page asked, and no other. */
	private layout(): void {
		if (this.window.isDestroyed()) return;
		const zoom = this.window.webContents.getZoomFactor();
		for (const tab of this.tabs) {
			const shown = tab.id === this.active && this.bounds !== undefined;
			if (shown && this.bounds) {
				if (!this.window.contentView.children.includes(tab.view))
					this.window.contentView.addChildView(tab.view);
				tab.view.setBounds(scaleBounds(this.bounds, zoom));
				tab.view.setVisible(true);
			} else if (this.window.contentView.children.includes(tab.view)) {
				tab.view.setVisible(false);
				this.window.contentView.removeChildView(tab.view);
			}
		}
	}

	/** Tells the app's page what the tabs show now. */
	private changed(extra: Record<string, unknown> = {}): void {
		if (this.window.isDestroyed()) return;
		this.window.webContents.send("hq:event", {
			topic: "browser",
			state: this.state(),
			...extra,
		});
	}

	notify(notice: string): void {
		this.changed({ notice });
	}

	private wire(tab: Tab): void {
		const contents = tab.view.webContents;
		const update = () => this.changed();
		// New windows become tabs here; mail links go to the system.
		contents.setWindowOpenHandler(({ url }) => {
			const where = destinationOf(url);
			if (where === "app") {
				try {
					this.open(url, { reuse: false });
				} catch (error) {
					this.notify(String((error as Error).message ?? error));
				}
			} else sendAway(url);
			return { action: "deny" };
		});
		const guard = (event: { preventDefault(): void }, url: string) => {
			if (destinationOf(url) === "app") return;
			event.preventDefault();
			sendAway(url);
		};
		contents.on("will-navigate", (event) => guard(event, event.url));
		contents.on("will-redirect", (event) => guard(event, event.url));
		contents.on("will-frame-navigate", (event) => {
			if (!event.isMainFrame && destinationOf(event.url) !== "app")
				event.preventDefault();
		});
		contents.on("will-attach-webview", (event) => event.preventDefault());
		// A page that asks to stay open ("Leave site?") is closed anyway.
		contents.on("will-prevent-unload", (event) => event.preventDefault());
		contents.on("did-start-loading", () => {
			tab.error = undefined;
			update();
		});
		contents.on("did-stop-loading", update);
		contents.on("did-navigate", update);
		contents.on("did-navigate-in-page", update);
		contents.on("page-title-updated", update);
		contents.on(
			"did-fail-load",
			(_event, code, description, _url, isMainFrame) => {
				// -3 is a load the person (or a newer load) stopped.
				if (!isMainFrame || code === -3) return;
				tab.error = description || `The page didn't load (${code})`;
				update();
			},
		);
		contents.on("render-process-gone", () => {
			tab.error = "The page stopped working. Reload to try again.";
			update();
		});
		contents.on("before-input-event", (event, input) => {
			if (input.type !== "keyDown" || !(input.meta || input.control)) return;
			const key = input.key.toLowerCase();
			if (key === "r") contents.reload();
			else if (key === "[") contents.navigationHistory.goBack();
			else if (key === "]") contents.navigationHistory.goForward();
			else if (key === "l") {
				this.window.webContents.focus();
				this.changed({ focusAddress: true });
			} else if (key === "w") {
				this.close(tab);
				this.changed();
			} else return;
			event.preventDefault();
		});
		contents.on("context-menu", (_event, params) => {
			const items: MenuItemConstructorOptions[] = [];
			const link = params.linkURL;
			if (link && destinationOf(link) === "app")
				items.push(
					{
						label: "Open link in new tab",
						click: () => this.open(link, { reuse: false }),
					},
					{
						label: "Open link in your browser",
						click: () => void shell.openExternal(link),
					},
					{ type: "separator" },
				);
			if (params.isEditable)
				items.push(
					{ role: "cut" },
					{ role: "copy" },
					{ role: "paste" },
					{ type: "separator" },
				);
			else if (params.selectionText)
				items.push({ role: "copy" }, { type: "separator" });
			items.push(
				{
					label: "Back",
					enabled: contents.navigationHistory.canGoBack(),
					click: () => contents.navigationHistory.goBack(),
				},
				{
					label: "Forward",
					enabled: contents.navigationHistory.canGoForward(),
					click: () => contents.navigationHistory.goForward(),
				},
				{ label: "Reload", click: () => contents.reload() },
				{
					label: "Open page in your browser",
					enabled: destinationOf(contents.getURL()) === "app",
					click: () => void shell.openExternal(contents.getURL()),
				},
			);
			Menu.buildFromTemplate(items).popup({ window: this.window });
		});
	}
}

const browsers = new Map<BrowserWindow, InAppBrowser>();

/** The browser of the window a request came from. */
export function browserOf(window: BrowserWindow): InAppBrowser {
	let browser = browsers.get(window);
	if (!browser) {
		browser = new InAppBrowser(window);
		browsers.set(window, browser);
	}
	return browser;
}

/** One `browser.*` request from the app's page in `sender`'s window. */
export function browserRequest(
	sender: WebContents,
	input: unknown,
): BrowserState {
	const window = BrowserWindow.fromWebContents(sender);
	if (!window) throw new RequestError("No window for the browser");
	const browser = browserOf(window);
	browserSession((notice) => {
		for (const each of browsers.values()) each.notify(notice);
	});
	return browser.run(parseBrowserRequest(input));
}
