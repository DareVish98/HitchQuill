// The app's page: the top bar, one screen at a time, and the footer.
import "./frame.css";
import { accountItems, initials, searchItems } from "@shell/shellLogic";
import { COMMANDS, run, runnable } from "./commands.js";
import { makeContext, openHitchQuillProfile } from "./context.js";
import { button, element, toast } from "./dom.js";
import { drawBar } from "./frame/bar.js";
import { Router } from "./frame/router.js";
import { request } from "./host.js";
import { SCREENS } from "./screens/index.js";

const info = await request("app.info");
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const state = {
	theme: info.preferences.theme === "light" ? "light" : "dark",
	attention: 0,
	unread: 0,
	admin: false,
	/** @type {{ name?: string, email?: string } | undefined} */
	account: undefined,
};

document.documentElement.dataset.theme = state.theme;
document.body.classList.add(
	state.theme === "light" ? "vscode-light" : "vscode-dark",
);
if (info.platform === "darwin") $("app").classList.add("mac");

/** @type {{ route: string, cleanup: () => void, screen: any } | undefined} */
let mounted;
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
		mounted?.cleanup();
		const root = $("screen");
		root.replaceChildren();
		root.dataset.route = place.route;
		mounted = {
			route: place.route,
			screen,
			cleanup: screen.mount(root, context, place.arg) ?? (() => {}),
		};
	}
	void request("app.setPreference", { key: "route", value: place.route }).catch(
		() => {},
	);
	bar();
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
		notifications: () => router.go("library", { tab: "notifications" }),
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

let closeProfile;
function openAccount(anchor) {
	if (closeProfile) {
		closeProfile();
		return;
	}
	const items = accountItems({
		canSwitchView: false,
		...(state.account?.name ? { name: state.account.name } : {}),
	}).filter(runnable);
	closeProfile = openHitchQuillProfile(
		anchor,
		{
			name: state.account?.name,
			email: state.account?.email,
			initials: initials(state.account?.name),
			status: state.account ? "Signed in" : "Not signed in",
			view: "business",
			version: info.version,
			items: items.map(({ id, label, description, section, danger }) => ({
				id,
				label,
				section,
				...(description ? { description } : {}),
				...(danger ? { danger } : {}),
			})),
		},
		(id) => {
			const item = items.find((entry) => entry.id === id);
			if (item) void run(context, item);
		},
		() => {
			closeProfile = undefined;
		},
	);
}

function footer() {
	const home = info.folders.find((folder) => folder.home);
	const where = element("span", undefined, `📁 ${home?.name ?? "Personal"}`);
	where.title = home?.path ?? "";
	$("footer").replaceChildren(
		where,
		element("span", "grow"),
		element("span", undefined, `v${info.version}`),
		button("Usage", () => router.go("library", { tab: "usage" })),
	);
}

addEventListener("keydown", (event) => {
	const mod = info.platform === "darwin" ? event.metaKey : event.ctrlKey;
	if (mod && event.key.toLowerCase() === "k") {
		event.preventDefault();
		void openSearch();
	} else if (mod && event.key === "[") {
		event.preventDefault();
		router.back();
	} else if (mod && event.key === "]") {
		event.preventDefault();
		router.forward();
	} else if (
		event.altKey &&
		event.key === "ArrowLeft" &&
		info.platform !== "darwin"
	)
		router.back();
	else if (
		event.altKey &&
		event.key === "ArrowRight" &&
		info.platform !== "darwin"
	)
		router.forward();
});

addEventListener("unhandledrejection", (event) => {
	toast(String(event.reason?.message ?? event.reason));
});

footer();
const start =
	typeof info.preferences.route === "string"
		? info.preferences.route
		: "headquarters";
router.go(start);

export { COMMANDS };
