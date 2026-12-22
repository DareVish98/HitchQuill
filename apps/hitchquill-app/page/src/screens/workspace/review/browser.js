// The Browser tab: a browser inside the app, as HitchQuill Code's integrated
// browser was. Tabs, back and forward, reload, an address bar, and the page
// itself, which the app's host draws over the space kept for it here (a
// WebContentsView of its own, src/host/browser.ts). With no tab open, or on a
// new tab, it shows where to start: the chat's newest server, quick links and
// the servers the chat's commands started.
//
// The pane redraws often; the browser is drawn once and moved into each new
// drawing, so the address being typed and the page's place are kept.
import { el, icon, iconButton, textButton } from "./ui.js";

/** @typedef {import("./pane.js").ReviewPane} Pane */
/** @typedef {{ id: string, url: string, title: string, loading: boolean, canGoBack: boolean, canGoForward: boolean, error?: string }} Tab */

export const BROWSER_LINKS = [
	{ label: "Google", url: "https://www.google.com" },
	{ label: "Google Maps", url: "https://www.google.com/maps" },
];

/** The address "Open browser" goes to: the chat's newest running server, or
 * Google. @param {any} snapshot */
export function defaultBrowserUrl(snapshot) {
	return (
		(snapshot?.servers ?? []).find(
			(/** @type {any} */ server) => server.running !== false,
		)?.url ?? "https://www.google.com"
	);
}

/** Everything kept between drawings (one browser per window). */
const browser = {
	/** @type {{ tabs: Tab[], active?: string }} */
	state: { tabs: [] },
	/** Showing the start page although tabs are open ("+"). */
	starting: false,
	/** @type {Pane | undefined} */
	pane: undefined,
	/** @type {any} */
	snapshot: undefined,
	/** @type {ReturnType<typeof build> | undefined} */
	parts: undefined,
	subscribed: false,
	frame: 0,
	/** The last place sent to the host, so only changes are sent. */
	placed: "",
};

/** Asks the host, and takes the tabs it answers with. @param {string} kind @param {Record<string, unknown>} [fields] */
async function ask(kind, fields = {}) {
	const pane = browser.pane;
	if (!pane) return;
	try {
		const answer = await pane.context.request(kind, fields);
		if (answer && Array.isArray(answer.tabs)) take(answer);
	} catch (error) {
		pane.context.toast(String(/** @type {any} */ (error)?.message ?? error));
	}
}

/** @param {{ tabs: Tab[], active?: string }} state */
function take(state) {
	browser.state = { tabs: state.tabs ?? [], active: state.active };
	if (!browser.state.tabs.length) browser.starting = false;
	draw();
}

function activeTab() {
	return browser.state.tabs.find((tab) => tab.id === browser.state.active);
}

/** Opens an address in the app's browser, on the Browser tab.
 * @param {Pane} pane @param {string} url */
export async function openInBrowser(pane, url) {
	browser.pane = pane;
	subscribe(pane);
	browser.starting = false;
	if (pane.state.tab !== "browser") pane.selectTab("browser");
	await ask("browser.open", { url });
}

/** @param {Pane} pane */
function subscribe(pane) {
	if (browser.subscribed) return;
	browser.subscribed = true;
	pane.context.on("browser", (message) => {
		if (message?.state) take(message.state);
		if (typeof message?.notice === "string")
			browser.pane?.context.toast(message.notice);
		if (message?.focusAddress && browser.parts) {
			browser.parts.address.focus();
			browser.parts.address.select();
		}
	});
	void ask("browser.state");
}

/** The browser's parts, made once. */
function build() {
	const root = el("div", "hb");
	const strip = el("div", "hb-tabs");
	strip.setAttribute("role", "tablist");
	strip.setAttribute("aria-label", "Browser tabs");
	const bar = el("form", "hb-bar");
	bar.setAttribute("role", "search");
	const back = iconButton("chevron-left", "Back", () =>
		tabAction("browser.back"),
	);
	const forward = iconButton("chevron-right", "Forward", () =>
		tabAction("browser.forward"),
	);
	const reload = iconButton("refresh", "Reload", () => {
		const tab = activeTab();
		if (tab)
			void ask(tab.loading ? "browser.stop" : "browser.reload", {
				tabId: tab.id,
			});
	});
	const address = /** @type {HTMLInputElement} */ (el("input", "hb-address"));
	address.id = "hb-address";
	address.type = "text";
	address.spellcheck = false;
	address.autocomplete = "off";
	address.placeholder = "Search Google or type an address";
	address.setAttribute("aria-label", "Address");
	// Focus selects the address, unless it is being typed (the pane gives
	// focus back after each redraw).
	address.addEventListener("focus", () => {
		if (!address.dataset.editing) address.select();
	});
	address.addEventListener("input", () => {
		address.dataset.editing = "1";
	});
	address.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		delete address.dataset.editing;
		address.value = activeTab()?.url ?? "";
		address.blur();
	});
	address.addEventListener("blur", () => {
		if (!address.dataset.editing) address.value = shownUrl();
	});
	const external = iconButton("external", "Open in your browser", () =>
		tabAction("browser.external"),
	);
	bar.append(back, forward, reload, address, external);
	bar.addEventListener("submit", (event) => {
		event.preventDefault();
		const typed = address.value.trim();
		if (!typed) return;
		delete address.dataset.editing;
		const tab = browser.starting ? undefined : activeTab();
		browser.starting = false;
		address.blur();
		void ask("browser.go", { url: typed, ...(tab ? { tabId: tab.id } : {}) });
	});
	const progress = el("div", "hb-progress");
	progress.setAttribute("aria-hidden", "true");
	const stage = el("div", "hb-stage");
	const view = el("div", "hb-view");
	view.setAttribute("aria-label", "Web page");
	const notice = el("div", "hb-notice");
	view.append(notice);
	const start = el("div", "rv-browser hb-start");
	stage.append(view, start);
	root.append(strip, bar, progress, stage);
	return {
		root,
		strip,
		back,
		forward,
		reload,
		address,
		external,
		progress,
		view,
		notice,
		start,
	};
}

/** @param {string} kind */
function tabAction(kind) {
	const tab = activeTab();
	if (tab) void ask(kind, { tabId: tab.id });
}

function shownUrl() {
	return browser.starting ? "" : (activeTab()?.url ?? "");
}

/** The tab's name: its page's title, else its address's host. @param {Tab} tab */
function tabName(tab) {
	if (tab.title && tab.title !== tab.url) return tab.title;
	try {
		return new URL(tab.url).host || tab.url || "New tab";
	} catch {
		return tab.url || "New tab";
	}
}

/** Brings the browser's parts up to date with the tabs. */
function draw() {
	const parts = browser.parts;
	if (!parts) return;
	const { tabs } = browser.state;
	const tab = browser.starting ? undefined : activeTab();
	const showing = Boolean(tab);
	parts.root.dataset.showing = showing ? "page" : "start";
	// Tabs, and a new one.
	parts.strip.hidden = !tabs.length;
	const items = tabs.map((entry) => {
		const item = el("div", "hb-tab");
		const selected = !browser.starting && entry.id === browser.state.active;
		if (selected) item.dataset.selected = "1";
		if (entry.loading) item.dataset.loading = "1";
		const pick = el("button", "hb-tab-pick");
		pick.type = "button";
		pick.setAttribute("role", "tab");
		pick.setAttribute("aria-selected", selected ? "true" : "false");
		pick.title = `${tabName(entry)}\n${entry.url}`;
		pick.append(
			icon("globe", { size: "sm" }),
			el("span", "hb-tab-name", tabName(entry)),
		);
		pick.addEventListener("click", () => {
			browser.starting = false;
			void ask("browser.select", { tabId: entry.id });
		});
		const close = el("button", "hb-tab-close");
		close.type = "button";
		close.title = "Close tab";
		close.setAttribute("aria-label", `Close ${tabName(entry)}`);
		close.append(icon("close", { size: "sm" }));
		close.addEventListener(
			"click",
			() => void ask("browser.close", { tabId: entry.id }),
		);
		item.append(pick, close);
		return item;
	});
	if (browser.starting) {
		const item = el("div", "hb-tab");
		item.dataset.selected = "1";
		const pick = el("span", "hb-tab-pick");
		pick.append(
			icon("globe", { size: "sm" }),
			el("span", "hb-tab-name", "New tab"),
		);
		item.append(pick);
		items.push(item);
	}
	const add = iconButton("plus", "New tab", () => {
		browser.starting = true;
		draw();
		parts.address.focus();
	});
	add.classList.add("hb-tab-add");
	parts.strip.replaceChildren(...items, add);
	// The bar.
	parts.back.toggleAttribute("disabled", !tab?.canGoBack);
	parts.forward.toggleAttribute("disabled", !tab?.canGoForward);
	parts.reload.toggleAttribute("disabled", !tab);
	parts.external.toggleAttribute("disabled", !tab);
	const loading = Boolean(tab?.loading);
	const reloadLabel = loading ? "Stop" : "Reload";
	parts.reload.title = reloadLabel;
	parts.reload.setAttribute("aria-label", reloadLabel);
	parts.reload.replaceChildren(
		icon(loading ? "close" : "refresh", { size: "sm" }),
	);
	parts.progress.dataset.loading = loading ? "1" : "";
	const typing =
		parts.address.dataset.editing &&
		parts.address.getRootNode() instanceof ShadowRoot &&
		/** @type {ShadowRoot} */ (parts.address.getRootNode()).activeElement ===
			parts.address;
	if (!typing) {
		delete parts.address.dataset.editing;
		parts.address.value = shownUrl();
	}
	parts.notice.textContent = tab?.error ?? "";
	parts.notice.hidden = !tab?.error;
	parts.view.hidden = !showing;
	parts.start.hidden = showing;
	if (!showing) drawStart(parts.start);
	follow();
}

/** Where to start: the chat's server, quick links, and its servers.
 * @param {HTMLElement} start */
function drawStart(start) {
	const pane = browser.pane;
	if (!pane) return;
	const snapshot = browser.snapshot;
	const open = el("button", "t-btn t-primary rv-browser-open");
	open.append(icon("globe", { size: "sm" }), el("span", "", "Open browser"));
	open.type = "button";
	open.title = "Open the browser (on this chat's newest running server)";
	open.addEventListener("click", () => pane.act({ type: "openBrowser" }));
	const nodes = [open, el("h3", "rv-browser-label", "Quick links")];
	const links = el("div", "rv-browser-links");
	for (const link of BROWSER_LINKS) {
		const go = textButton(link.label, () =>
			pane.act({ type: "openBrowser", url: link.url }),
		);
		go.title = `Open ${link.label} in the browser`;
		links.append(go);
	}
	nodes.push(links, el("h3", "rv-browser-label", "Started by this chat"));
	const servers = snapshot?.servers || [];
	if (!servers.length)
		nodes.push(
			el(
				"p",
				"rv-muted",
				"When a command in this chat starts a server, it is listed here to open.",
			),
		);
	for (const server of servers) nodes.push(serverItem(pane, server));
	start.replaceChildren(...nodes);
}

/** @param {Pane} pane @param {any} server */
function serverItem(pane, server) {
	const item = el("div", "rv-browser-item");
	const row = el("button", "rv-browser-row");
	row.type = "button";
	const status =
		server.running === true
			? "running"
			: server.running === false
				? "stopped"
				: "";
	if (status === "stopped") row.dataset.stopped = "1";
	row.title =
		status === "stopped"
			? `${server.url} is not running now`
			: `Open ${server.url} in the browser`;
	const text = el("span", "rv-browser-text");
	const top = el("span", "rv-browser-top");
	top.append(el("span", "rv-browser-url", server.url));
	if (status) {
		const badge = el("span", "rv-browser-status", status);
		badge.dataset.status = status;
		top.append(badge);
	}
	text.append(top);
	if (server.command)
		text.append(el("span", "rv-muted rv-browser-command", server.command));
	row.append(text, icon("chevron-right", { size: "sm" }));
	const openServer = () => pane.act({ type: "openBrowser", url: server.url });
	row.addEventListener("click", openServer);
	const remove = el("button", "t-btn rv-browser-remove");
	remove.type = "button";
	remove.title = "Remove from this list";
	remove.setAttribute("aria-label", `Remove ${server.url} from this list`);
	remove.append(icon("close", { size: "sm" }));
	const removeServer = () =>
		pane.act({ type: "removeServer", url: server.url });
	remove.addEventListener("click", removeServer);
	item.addEventListener("contextmenu", (event) => {
		event.preventDefault();
		void pane.contextMenu(server.url, [
			{ label: "Open in browser", run: openServer },
			{ label: "Remove from list", run: removeServer },
		]);
	});
	item.append(row, remove);
	return item;
}

// ---------------------------------------------------------------------------
// Placing the page. The host's view is drawn over the window, so it is told
// each frame where the space kept for it is, and to hide when that space is
// gone (another tab, another screen), covered (a menu, a sheet) or off the
// pane.

/** The topmost element at a point, through shadow roots. @param {number} x @param {number} y */
function topmostAt(x, y) {
	let found = document.elementFromPoint(x, y);
	while (found?.shadowRoot) {
		const inner = found.shadowRoot.elementFromPoint(x, y);
		if (!inner || inner === found) break;
		found = inner;
	}
	return found;
}

/** Where the page should be, in the window's CSS pixels, or undefined.
 * @param {HTMLElement} view @param {HTMLElement} paneRoot */
export function placeOf(view, paneRoot) {
	if (!view.isConnected || view.hidden || paneRoot.hidden) return undefined;
	if (document.visibilityState === "hidden") return undefined;
	const rect = view.getBoundingClientRect();
	const clip = paneRoot.getBoundingClientRect();
	const left = Math.max(rect.left, clip.left, 0);
	const top = Math.max(rect.top, clip.top, 0);
	const right = Math.min(rect.right, clip.right, window.innerWidth);
	const bottom = Math.min(rect.bottom, clip.bottom, window.innerHeight);
	if (right - left < 2 || bottom - top < 2) return undefined;
	// Something drawn over the space (a menu, a sheet, a dialog) shows: the
	// page hides until it is gone.
	const inset = 6;
	const points = [
		[(left + right) / 2, (top + bottom) / 2],
		[left + inset, top + inset],
		[right - inset, top + inset],
		[left + inset, bottom - inset],
		[right - inset, bottom - inset],
	];
	for (const [x, y] of points) {
		const hit = topmostAt(x, y);
		if (hit && hit !== view && !view.contains(hit)) return undefined;
	}
	return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Keeps the page over its space while the browser is drawn. */
function follow() {
	if (browser.frame) return;
	const tick = () => {
		browser.frame = 0;
		const parts = browser.parts;
		const pane = browser.pane;
		if (!parts || !pane) return;
		// The space reaches the pane's bottom edge.
		if (
			!parts.view.hidden &&
			parts.view.isConnected &&
			pane.root.scrollTop === 0
		) {
			const room = Math.floor(
				pane.root.getBoundingClientRect().bottom -
					parts.view.getBoundingClientRect().top -
					12,
			);
			const height = `${Math.max(280, room)}px`;
			if (parts.view.style.height !== height) parts.view.style.height = height;
		}
		// A page that didn't load hides, so the reason under it shows.
		const failed = !browser.starting && Boolean(activeTab()?.error);
		const place = failed ? undefined : placeOf(parts.view, pane.root);
		const key = place
			? `${Math.round(place.x)},${Math.round(place.y)},${Math.round(place.width)},${Math.round(place.height)}`
			: "";
		if (key !== browser.placed) {
			browser.placed = key;
			void pane.context
				.request("browser.place", place ? { bounds: place } : {})
				.catch(() => undefined);
		}
		// Gone from the pane: stop following until it is drawn again.
		if (parts.root.isConnected) browser.frame = requestAnimationFrame(tick);
	};
	browser.frame = requestAnimationFrame(tick);
}

/** The Browser tab's content. @param {Pane} pane @param {any} snapshot */
export function browserPanel(pane, snapshot) {
	browser.pane = pane;
	browser.snapshot = snapshot;
	subscribe(pane);
	if (!browser.parts) browser.parts = build();
	draw();
	return browser.parts.root;
}
