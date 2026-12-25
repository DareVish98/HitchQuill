// The app's page: the top bar, one screen at a time, and the footer.
import "./frame.css";
import { initials, searchItems } from "@shell/shellLogic";
import {
	account,
	footerParts,
	onAccountChange,
	profileItems,
	setProfileRunner,
	startAccount,
	toggleBell,
	toggleProfile,
	unread,
} from "./account/index.js";
import { COMMANDS, run, runnable } from "./commands.js";
import { makeContext } from "./context.js";
import { button, element, toast } from "./dom.js";
import { drawBar } from "./frame/bar.js";
import { Router } from "./frame/router.js";
import { on, pageHosts, request } from "./host.js";
import { onPeers, peerList, startCloud } from "./peers.js";
import { settled } from "./perf.js";
import { SCREENS } from "./screens/index.js";

const info = await request("app.info");
// Keyboard and title bar follow the machine the page is shown on: in a
// browser tab that is the browser's, not the computer's it drives.
const platform = info.remote
	? /mac/i.test(navigator.platform)
		? "darwin"
		: "other"
	: info.platform;
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const state = {
	theme: info.preferences.theme === "light" ? "light" : "dark",
	attention: 0,
	unread: 0,
	admin: false,
	/** @type {{ name?: string, email?: string } | undefined} */
	account: undefined,
	/** The app's own update: downloading, or ready for a restart. */
	update: /** @type {any} */ ({ status: "idle" }),
};

/** The account from src/host/account.ts: the button's initials, the bell's
 * unread count, Admin for admins and the footer's connection line. */
function accountChanged() {
	const current = account();
	state.account = current?.name
		? { name: current.name, ...(current.email ? { email: current.email } : {}) }
		: undefined;
	state.admin = current?.admin === true;
	state.unread = unread();
	bar();
	footer();
}

document.documentElement.dataset.theme = state.theme;
document.body.classList.add(
	state.theme === "light" ? "vscode-light" : "vscode-dark",
);
if (platform === "darwin" && !info.remote) $("app").classList.add("mac");

/** @typedef {{ route: string, root: HTMLElement, cleanup: () => void, screen: any }} Mounted */
/** The screen on show. @type {Mounted | undefined} */
let mounted;
/** Screens that stay mounted while another shows (those with `keep`), so
 * coming back is instant: each one reads again in the background when it is
 * shown, and pauses its polls while hidden. @type {Map<string, Mounted>} */
const kept = new Map();
let savedRoute =
	typeof info.preferences.route === "string" ? info.preferences.route : "";
const router = new Router(show);
const context = makeContext({
	navigate: (route, arg) => router.go(route, arg),
	setAttention(count) {
		state.attention = count;
		bar();
	},
	info,
});

/** @param {{ route: string, arg?: any }} place */
function show(place) {
	const screen = SCREENS[/** @type {keyof typeof SCREENS} */ (place.route)];
	if (mounted?.route === place.route && mounted.screen.update) {
		mounted.screen.update(place.arg);
	} else {
		if (mounted) leave(mounted);
		const waiting = kept.get(place.route);
		if (waiting) {
			waiting.root.hidden = false;
			$("screen").dataset.route = place.route;
			mounted = waiting;
			waiting.screen.show(place.arg);
		} else {
			// Each screen has an element of its own, so one screen's classes
			// never carry over into the next.
			const root = element("div", "screen");
			root.dataset.route = place.route;
			// What was there before the first screen (the browser's start
			// page, web/boot.js) goes.
			for (const child of [...$("screen").children])
				if (!child.matches(".screen[data-route]")) child.remove();
			$("screen").append(root);
			$("screen").dataset.route = place.route;
			mounted = {
				route: place.route,
				root,
				screen,
				cleanup: screen.mount(root, context, place.arg) ?? (() => {}),
			};
			if (screen.keep) kept.set(place.route, mounted);
		}
	}
	// Remembered for the next start; asked only when it changes.
	if (savedRoute !== place.route) {
		savedRoute = place.route;
		void request("app.setPreference", {
			key: "route",
			value: place.route,
		}).catch(() => {});
	}
	bar();
}

/** A screen that keeps is hidden; any other is taken down. @param {Mounted} screen */
function leave(screen) {
	if (screen.screen.keep) {
		screen.screen.hide?.();
		screen.root.hidden = true;
		return;
	}
	screen.cleanup();
	screen.root.remove();
}

function bar() {
	drawBar($("bar"), {
		route: router.place.route,
		canBack: router.history.canBack,
		canForward: router.history.canForward,
		attention: state.attention,
		admin: state.admin,
		theme: state.theme,
		unread: state.unread,
		initials: initials(state.account?.name),
		navigate: (route) => router.go(route),
		back: () => router.back(),
		forward: () => router.forward(),
		search: openSearch,
		toggleTheme,
		notifications: (anchor) => toggleBell(anchor),
		account: openAccount,
	});
}

function toggleTheme() {
	state.theme = state.theme === "light" ? "dark" : "light";
	document.documentElement.dataset.theme = state.theme;
	document.body.classList.toggle("vscode-light", state.theme === "light");
	document.body.classList.toggle("vscode-dark", state.theme !== "light");
	void request("app.setPreference", { key: "theme", value: state.theme });
	bar();
}

let searching = false;
async function openSearch() {
	if (searching) return;
	searching = true;
	try {
		const chats = await request("chat.list").catch(() => []);
		const items = searchItems({
			admin: state.admin,
			chats,
			now: Date.now(),
		}).filter(runnable);
		const menuItems = [];
		let group = "";
		for (const item of items) {
			if (item.group !== group) {
				group = item.group;
				menuItems.push({ label: group, separator: true });
			}
			menuItems.push({
				label: item.label,
				...(item.description ? { description: item.description } : {}),
			});
		}
		const chosen = await context.menu({
			placeholder: "Search chats, screens and Library",
			items: menuItems,
			search: true,
		});
		if (typeof chosen !== "number") return;
		const picked = menuItems[chosen];
		const item = items.find(
			(entry) => entry.label === picked?.label && !("separator" in picked),
		);
		if (item) await run(context, item);
	} finally {
		searching = false;
	}
}

function openAccount(anchor) {
	toggleProfile(anchor, {
		version: info.version,
		runnable,
		run: (item) => void run(context, item),
	});
}

/** Where this page's chats run: in the browser, the cloud workspace or the
 * computer this tab uses; with several places (cloud workspaces on), one
 * entry for each, and the computers still waiting for this browser's code. */
function computerPart() {
	const web = /** @type {any} */ (window).hqWeb;
	const hosts = pageHosts();
	const parts = [];
	if (hosts?.hosts.length) {
		// In the app this computer is the page itself; only the other places
		// need naming.
		for (const host of hosts
			.list()
			.filter((item) => info.remote || !item.primary)) {
			const entry = element(
				"span",
				"hq-footer-computer",
				`${host.environment === "cloud" ? "☁" : "💻"} ${host.name}`,
			);
			entry.title =
				host.environment === "cloud"
					? "Chats here run on the team server."
					: `Chats here run on ${host.name}.`;
			parts.push(entry);
		}
		for (const computer of web?.unpaired ?? []) {
			const pair = button(`💻 Show ${computer.name}`, () => web.pair(computer));
			pair.title = `Type the code ${computer.name} shows to see its chats here.`;
			parts.push(pair);
		}
		const cloud = peerList().find((peer) => peer.kind === "cloud");
		if (cloud && !cloud.online) {
			const go = button(
				cloud.workspace?.state === "starting"
					? "☁ Cloud is starting…"
					: "☁ Start cloud workspace",
				() =>
					void startCloud().catch((error) =>
						toast(`Couldn't start your workspace: ${error.message}`),
					),
			);
			go.title =
				"Chats in your cloud workspace keep running with this computer off.";
			parts.push(go);
		}
		return parts;
	}
	if (!info.remote || !web) return [];
	const which = button(`💻 ${web.computer.name}`, () => web.switchComputer());
	which.title = "Your chats run on this computer. Choose another computer.";
	which.classList.add("hq-footer-computer");
	return [which];
}

on("hosts", () => footer());
onPeers(() => footer());

function footer() {
	const home = info.folders.find((folder) => folder.home);
	const where = element("span", undefined, `📁 ${home?.name ?? "Personal"}`);
	where.title = home?.path ?? "";
	$("footer").replaceChildren(
		...computerPart(),
		where,
		element("span", "grow"),
		element("span", undefined, `v${info.version}`),
		...updatePart(),
		...footerParts((command) => void run(context, { command })),
		button("Usage", () => router.go("library", { tab: "usage" })),
	);
}

addEventListener("keydown", (event) => {
	const mod = platform === "darwin" ? event.metaKey : event.ctrlKey;
	if (mod && event.key.toLowerCase() === "k") {
		event.preventDefault();
		void openSearch();
	} else if (mod && event.key === "[") {
		event.preventDefault();
		router.back();
	} else if (mod && event.key === "]") {
		event.preventDefault();
		router.forward();
	} else if (event.altKey && event.key === "ArrowLeft" && platform !== "darwin")
		router.back();
	else if (event.altKey && event.key === "ArrowRight" && platform !== "darwin")
		router.forward();
});

addEventListener("unhandledrejection", (event) => {
	toast(String(event.reason?.message ?? event.reason));
});

/** The footer's update entry: a quiet download, then "Restart to update". */
function updatePart() {
	const update = state.update;
	// The computer updates itself; a browser tab cannot restart it.
	if (info.remote) return [];
	if (update.status === "downloading")
		return [
			element(
				"span",
				"hq-footer-status",
				`Downloading ${update.version}… ${update.percent}%`,
			),
		];
	if (update.status !== "ready") return [];
	const restart = button(`Restart to update to ${update.version}`, () => {
		void request("app.update.restart").catch((error) =>
			toast(`Couldn't restart: ${error.message}`),
		);
	});
	restart.classList.add("hq-footer-update");
	return [restart];
}
// A note the host has for the person (a sign-in that needs renewing).
on("toast", (message) => {
	if (typeof message?.message === "string") toast(message.message);
});

on("update", (message) => {
	state.update = message.state ?? { status: "idle" };
	footer();
});
void request("app.update.state")
	.then((update) => {
		state.update = update;
		footer();
	})
	.catch(() => {});

footer();
setProfileRunner((id) => {
	const item = profileItems(runnable).find((entry) => entry.id === id);
	if (item) void run(context, item);
});
onAccountChange(accountChanged);
void startAccount(context);
const start =
	typeof info.preferences.route === "string"
		? info.preferences.route
		: "headquarters";
router.go(start);
// For scripts/perf.mjs: go somewhere, then wait until it has drawn.
/** @type {any} */ (window).hqPerf.go = async (
	/** @type {string} */ route,
	/** @type {any} */ arg,
) => {
	const from = performance.now();
	router.go(route, arg);
	const sync = performance.now() - from;
	await settled();
	return { sync, total: performance.now() - from, from };
};
// The top bar's count, whichever screen opens first.
void request("headquarters.attention")
	.then((answer) => context.setAttention(Number(answer?.waiting) || 0))
	.catch(() => {});

export { COMMANDS };
