import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	addressBarUrl,
	BROWSER_PARTITION,
	boundsOf,
	browserUserAgent,
	browserWebPreferences,
	destinationOf,
	isBrowserRequest,
	normalizeBrowserUrl,
	parseBrowserRequest,
	permissionAllowed,
	scaleBounds,
} from "./browser-core.js";

// ---------------------------------------------------------------------------
// A stand-in for Electron: views, their pages, the window and the session.

type Listener = (...args: any[]) => void;

class FakeContents {
	listeners = new Map<string, Listener[]>();
	openHandler: ((details: { url: string }) => { action: string }) | undefined;
	url = "";
	loaded: string[] = [];
	destroyed = false;
	navigationHistory = {
		canGoBack: () => false,
		canGoForward: () => false,
		goBack: vi.fn(),
		goForward: vi.fn(),
	};
	on(name: string, listener: Listener) {
		this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
		return this;
	}
	emit(name: string, ...args: unknown[]) {
		for (const listener of this.listeners.get(name) ?? []) listener(...args);
	}
	setWindowOpenHandler(handler: FakeContents["openHandler"]) {
		this.openHandler = handler;
	}
	async loadURL(url: string) {
		this.loaded.push(url);
		this.url = url;
	}
	getURL = () => this.url;
	getTitle = () => "";
	isLoading = () => false;
	isDestroyed = () => this.destroyed;
	reload = vi.fn();
	stop = vi.fn();
	close = vi.fn(() => {
		this.destroyed = true;
	});
}

const electron = vi.hoisted(() => {
	const views: any[] = [];
	const sessions = new Map<string, any>();
	const shell = { openExternal: vi.fn(async () => undefined) };
	return { views, sessions, shell, window: undefined as any };
});

vi.mock("electron", () => {
	class WebContentsView {
		webContents = new FakeContents();
		bounds: unknown;
		visible = true;
		constructor(public options: any) {
			electron.views.push(this);
		}
		setBounds(bounds: unknown) {
			this.bounds = bounds;
		}
		setVisible(visible: boolean) {
			this.visible = visible;
		}
		setBackgroundColor() {}
	}
	const fromPartition = (partition: string) => {
		let found = electron.sessions.get(partition);
		if (!found) {
			const listeners = new Map<string, Listener>();
			found = {
				partition,
				listeners,
				getUserAgent: () =>
					"Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0 HitchQuill/2.0.3 Electron/42.11.16 Safari/537.36",
				setUserAgent: (agent: string) => listeners.set("agent", () => agent),
				setPermissionRequestHandler: (handler: Listener) =>
					listeners.set("permission-request", handler),
				setPermissionCheckHandler: (handler: Listener) =>
					listeners.set("permission-check", handler),
				setDevicePermissionHandler: (handler: Listener) =>
					listeners.set("device-permission", handler),
				setDisplayMediaRequestHandler: (handler: Listener) =>
					listeners.set("display-media", handler),
				on: (name: string, listener: Listener) => listeners.set(name, listener),
			};
			electron.sessions.set(partition, found);
		}
		return found;
	};
	return {
		WebContentsView,
		session: { fromPartition },
		shell: electron.shell,
		Menu: { buildFromTemplate: () => ({ popup() {} }) },
		BrowserWindow: { fromWebContents: () => electron.window },
	};
});

function fakeWindow() {
	const children: unknown[] = [];
	return {
		children,
		sent: [] as any[],
		contentView: {
			children,
			addChildView: (view: unknown) => children.push(view),
			removeChildView: (view: unknown) => {
				const at = children.indexOf(view);
				if (at >= 0) children.splice(at, 1);
			},
		},
		webContents: {
			getZoomFactor: () => 1.25,
			send(_channel: string, message: unknown) {
				electron.window.sent.push(message);
			},
			on() {},
			focus() {},
		},
		on() {},
		isDestroyed: () => false,
	};
}

const { browserRequest } = await import("./browser.js");
const sender = {} as never;

beforeEach(() => {
	electron.views.length = 0;
	electron.shell.openExternal.mockClear();
	electron.window = fakeWindow();
});

// ---------------------------------------------------------------------------

describe("addresses", () => {
	it("opens only web pages in the app", () => {
		expect(destinationOf("https://example.com")).toBe("app");
		expect(destinationOf("http://localhost:5173/")).toBe("app");
		expect(destinationOf("mailto:someone@example.com")).toBe("system");
		expect(destinationOf("tel:+15551234")).toBe("system");
		for (const url of [
			"file:///etc/passwd",
			"javascript:alert(1)",
			"data:text/html,<p>x</p>",
			"chrome://settings",
			"hq-admin://index.html",
			"vscode://open",
			"not a url",
		])
			expect(destinationOf(url)).toBe("blocked");
	});

	it("normalizes typed hosts", () => {
		expect(normalizeBrowserUrl("localhost:3000")).toBe(
			"http://localhost:3000/",
		);
		expect(normalizeBrowserUrl("127.0.0.1:8080/app")).toBe(
			"http://127.0.0.1:8080/app",
		);
		expect(normalizeBrowserUrl("http://0.0.0.0:4000")).toBe(
			"http://localhost:4000/",
		);
		expect(normalizeBrowserUrl("example.com/docs")).toBe(
			"https://example.com/docs",
		);
		expect(normalizeBrowserUrl("example.com:8443")).toBe(
			"https://example.com:8443/",
		);
		expect(normalizeBrowserUrl("file:///etc/passwd")).toBeUndefined();
		expect(normalizeBrowserUrl("javascript:alert(1)")).toBeUndefined();
		expect(normalizeBrowserUrl("   ")).toBeUndefined();
	});

	it("searches for what isn't an address", () => {
		expect(addressBarUrl("how to center a div")).toBe(
			"https://www.google.com/search?q=how%20to%20center%20a%20div",
		);
		expect(addressBarUrl("hitchquill")).toBe(
			"https://www.google.com/search?q=hitchquill",
		);
		expect(addressBarUrl("github.com")).toBe("https://github.com/");
		expect(addressBarUrl("localhost:5173")).toBe("http://localhost:5173/");
		expect(addressBarUrl("javascript:alert(1)")).toBeUndefined();
		expect(addressBarUrl("file:///Users")).toBeUndefined();
	});

	it("looks like Chrome to the pages", () => {
		const agent = browserUserAgent(
			"Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) @hitchquill/app/2.0.3 Chrome/140.0.0.0 Electron/42.11.16 Safari/537.36",
		);
		expect(agent).not.toMatch(/Electron|hitchquill/i);
		expect(agent).toContain("Chrome/140.0.0.0");
	});
});

describe("security settings", () => {
	it("runs pages with no Node, no preload, isolated and sandboxed", () => {
		const prefs = browserWebPreferences() as Record<string, unknown>;
		expect(prefs.nodeIntegration).toBe(false);
		expect(prefs.nodeIntegrationInSubFrames).toBe(false);
		expect(prefs.nodeIntegrationInWorker).toBe(false);
		expect(prefs.contextIsolation).toBe(true);
		expect(prefs.sandbox).toBe(true);
		expect(prefs.webSecurity).toBe(true);
		expect(prefs.webviewTag).toBe(false);
		expect(prefs.preload).toBeUndefined();
		expect(prefs.partition).toBe(BROWSER_PARTITION);
		expect(BROWSER_PARTITION).not.toBe("");
	});

	it("refuses permissions that reach the person or the computer", () => {
		for (const permission of [
			"media",
			"geolocation",
			"notifications",
			"midi",
			"midiSysex",
			"hid",
			"serial",
			"usb",
			"pointerLock",
			"display-capture",
			"clipboard-read",
			"openExternal",
		])
			expect(permissionAllowed(permission)).toBe(false);
		expect(permissionAllowed("fullscreen")).toBe(true);
	});
});

describe("requests", () => {
	it("checks what the page sends", () => {
		expect(isBrowserRequest({ kind: "browser.open" })).toBe(true);
		expect(isBrowserRequest({ kind: "review.snapshot" })).toBe(false);
		expect(isBrowserRequest(null)).toBe(false);
		expect(() =>
			parseBrowserRequest({ kind: "browser.open", url: "file:///etc" }),
		).toThrow(/http or https/);
		expect(() =>
			parseBrowserRequest({ kind: "browser.go", url: "javascript:alert(1)" }),
		).toThrow(/http or https/);
		expect(() => parseBrowserRequest({ kind: "browser.back" })).toThrow(
			/tabId/,
		);
		expect(() => parseBrowserRequest({ kind: "browser.eval" })).toThrow(
			/not allowed/,
		);
		expect(
			parseBrowserRequest({ kind: "browser.go", url: "cats", tabId: "tab-1" }),
		).toEqual({
			kind: "browser.go",
			url: "https://www.google.com/search?q=cats",
			tabId: "tab-1",
		});
	});

	it("checks the place it is drawn at", () => {
		expect(boundsOf(undefined)).toBeUndefined();
		expect(boundsOf({ x: 1, y: 2, width: 0, height: 9 })).toBeUndefined();
		expect(boundsOf({ x: -5, y: 2, width: 30, height: 9 })).toEqual({
			x: 0,
			y: 2,
			width: 30,
			height: 9,
		});
		expect(() => boundsOf({ x: "1", y: 2, width: 3, height: 4 })).toThrow();
		expect(
			scaleBounds({ x: 10, y: 10.4, width: 100, height: 50 }, 1.5),
		).toEqual({ x: 15, y: 16, width: 150, height: 75 });
	});
});

describe("the browser", () => {
	it("opens pages in secure views with a session of their own", () => {
		const state = browserRequest(sender, {
			kind: "browser.open",
			url: "http://localhost:5173",
		});
		expect(state.tabs).toHaveLength(1);
		expect(state.active).toBe(state.tabs[0]?.id);
		const view = electron.views[0];
		const prefs = view.options.webPreferences;
		expect(prefs.preload).toBeUndefined();
		expect(prefs.nodeIntegration).toBe(false);
		expect(prefs.contextIsolation).toBe(true);
		expect(prefs.sandbox).toBe(true);
		expect(prefs.partition).toBe(BROWSER_PARTITION);
		expect(view.webContents.loaded).toEqual(["http://localhost:5173/"]);
	});

	it("denies permissions and downloads in its session", () => {
		browserRequest(sender, {
			kind: "browser.open",
			url: "https://example.com",
		});
		const pages = electron.sessions.get(BROWSER_PARTITION);
		const request = pages.listeners.get("permission-request");
		const answers: boolean[] = [];
		request({}, "media", (allowed: boolean) => answers.push(allowed));
		request({}, "geolocation", (allowed: boolean) => answers.push(allowed));
		expect(answers).toEqual([false, false]);
		const check = pages.listeners.get("permission-check");
		expect(check({}, "notifications")).toBe(false);
		expect(pages.listeners.get("device-permission")()).toBe(false);
		const screens: unknown[] = [];
		pages.listeners.get("display-media")({}, (streams: unknown) =>
			screens.push(streams),
		);
		expect(screens).toEqual([{}]);
		expect(pages.listeners.get("agent")()).not.toMatch(/Electron/);
		const download = { preventDefault: vi.fn() };
		pages.listeners.get("will-download")(download, {
			getFilename: () => "setup.dmg",
		});
		expect(download.preventDefault).toHaveBeenCalled();
		expect(
			electron.window.sent.some((message: any) =>
				String(message.notice).includes("setup.dmg"),
			),
		).toBe(true);
	});

	it("opens new windows as tabs and sends other links away", () => {
		browserRequest(sender, {
			kind: "browser.open",
			url: "https://example.com",
		});
		const contents = electron.views[0].webContents as FakeContents;
		expect(contents.openHandler?.({ url: "https://example.org/" })).toEqual({
			action: "deny",
		});
		expect(electron.views).toHaveLength(2);
		contents.openHandler?.({ url: "mailto:a@example.com" });
		expect(electron.shell.openExternal).toHaveBeenCalledWith(
			"mailto:a@example.com",
		);
		contents.openHandler?.({ url: "file:///etc/passwd" });
		contents.openHandler?.({ url: "javascript:alert(1)" });
		expect(electron.shell.openExternal).toHaveBeenCalledTimes(1);
		expect(electron.views).toHaveLength(2);
	});

	it("stops pages navigating anywhere but the web", () => {
		browserRequest(sender, {
			kind: "browser.open",
			url: "https://example.com",
		});
		const contents = electron.views[0].webContents as FakeContents;
		const away = { url: "file:///etc/passwd", preventDefault: vi.fn() };
		contents.emit("will-navigate", away);
		expect(away.preventDefault).toHaveBeenCalled();
		const redirect = { url: "vscode://x", preventDefault: vi.fn() };
		contents.emit("will-redirect", redirect);
		expect(redirect.preventDefault).toHaveBeenCalled();
		const fine = { url: "https://example.com/next", preventDefault: vi.fn() };
		contents.emit("will-navigate", fine);
		expect(fine.preventDefault).not.toHaveBeenCalled();
		const webview = { preventDefault: vi.fn() };
		contents.emit("will-attach-webview", webview);
		expect(webview.preventDefault).toHaveBeenCalled();
	});

	it("draws the active tab where the page asks, zoomed, and hides it", () => {
		const state = browserRequest(sender, {
			kind: "browser.open",
			url: "https://example.com",
		});
		const view = electron.views[0];
		expect(electron.window.children).toEqual([]);
		browserRequest(sender, {
			kind: "browser.place",
			bounds: { x: 100, y: 200, width: 400, height: 300 },
		});
		expect(electron.window.children).toEqual([view]);
		expect(view.bounds).toEqual({ x: 125, y: 250, width: 500, height: 375 });
		browserRequest(sender, { kind: "browser.place" });
		expect(electron.window.children).toEqual([]);
		const closed = browserRequest(sender, {
			kind: "browser.close",
			tabId: state.tabs.at(-1)?.id,
		});
		expect(view.webContents.close).toHaveBeenCalled();
		expect(closed.tabs.some((tab) => tab.id === state.tabs.at(-1)?.id)).toBe(
			false,
		);
	});

	it("opens a page in the system browser only when it is a web page", () => {
		const state = browserRequest(sender, {
			kind: "browser.open",
			url: "https://example.com/page",
		});
		const tabId = state.active;
		browserRequest(sender, { kind: "browser.external", tabId });
		expect(electron.shell.openExternal).toHaveBeenCalledWith(
			"https://example.com/page",
		);
	});
});
