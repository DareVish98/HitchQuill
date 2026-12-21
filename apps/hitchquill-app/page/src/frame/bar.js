// The top bar: the wordmark, back and forward, the screens, search, the theme,
// notifications and the profile menu. Drawn with the shell's own art,
// stylesheet (shell.css) and menus, so it matches HitchQuill Code.
import { ICONS, TABS, WORDMARK } from "hq:shell-art";

const SVG = "http://www.w3.org/2000/svg";
const mac = navigator.platform.toLowerCase().includes("mac");

/** @param {string} tag @param {Record<string, string>} [attributes] */
function svg(tag, attributes = {}) {
	const node = document.createElementNS(SVG, tag);
	for (const [name, value] of Object.entries(attributes))
		node.setAttribute(name, value);
	return node;
}

/** @param {string} name */
export function icon(name) {
	const root = svg("svg", {
		viewBox: "0 0 16 16",
		class: "hq-shell-icon",
		"aria-hidden": "true",
	});
	for (const d of ICONS[name] ?? []) root.append(svg("path", { d }));
	return root;
}

function wordmark() {
	const root = svg("svg", {
		viewBox: "0 0 1042 198",
		class: "hq-shell-wordmark",
		"aria-hidden": "true",
	});
	for (const part of WORDMARK) {
		const path = svg("path", {
			d: part.d,
			"fill-rule": "evenodd",
			class: part.accent ? "hq-shell-wordmark-accent" : "",
		});
		if (part.at) path.setAttribute("transform", `translate(${part.at})`);
		root.append(path);
	}
	return root;
}

/** @param {string} className @param {string} label @param {() => void} onClick */
function control(className, label, onClick) {
	const node = document.createElement("button");
	node.type = "button";
	node.className = className;
	node.setAttribute("aria-label", label);
	node.title = label;
	node.addEventListener("click", onClick);
	return node;
}

/**
 * @param {HTMLElement} bar
 * @param {{
 *   route: string, canBack: boolean, canForward: boolean, attention: number,
 *   admin: boolean, theme: string, unread: number, initials: string,
 *   navigate: (route: string) => void, back: () => void, forward: () => void,
 *   search: () => void, toggleTheme: () => void, notifications: (anchor: HTMLElement) => void,
 *   account: (anchor: HTMLElement) => void,
 * }} state
 */
export function drawBar(bar, state) {
	bar.replaceChildren();
	const brand = control(
		"hq-shell-brand",
		"HitchQuill: go to Headquarters",
		() => state.navigate("headquarters"),
	);
	brand.append(wordmark());
	const history = document.createElement("div");
	history.className = "hq-shell-history";
	const back = control(
		"hq-shell-icon-button hq-shell-nav",
		`Back (${mac ? "⌘[" : "Alt+Left"})`,
		state.back,
	);
	back.append(icon("back"));
	back.disabled = !state.canBack;
	const forward = control(
		"hq-shell-icon-button hq-shell-nav",
		`Forward (${mac ? "⌘]" : "Alt+Right"})`,
		state.forward,
	);
	forward.append(icon("forward"));
	forward.disabled = !state.canForward;
	history.append(back, forward);

	const tabs = document.createElement("nav");
	tabs.className = "hq-shell-tabs";
	tabs.setAttribute("aria-label", "Screens");
	for (const tab of TABS) {
		if (tab.adminOnly && !state.admin) continue;
		const active = tab.id === state.route;
		const node = control(
			`hq-shell-tab${active ? " active" : ""}`,
			tab.label,
			() => state.navigate(tab.id),
		);
		if (active) node.setAttribute("aria-current", "page");
		const label = document.createElement("span");
		label.className = "hq-shell-tab-label";
		label.textContent = tab.label;
		node.append(icon(tab.icon), label);
		if (tab.id === "headquarters" && state.attention) {
			const badge = document.createElement("span");
			badge.className = "hq-shell-badge";
			badge.textContent = String(state.attention);
			node.append(badge);
			node.setAttribute(
				"aria-label",
				`${tab.label}, ${state.attention} need you`,
			);
		}
		tabs.append(node);
	}
	const spacer = document.createElement("div");
	spacer.className = "hq-shell-spacer";

	const search = control(
		"hq-shell-search",
		"Search chats, screens, Library and commands",
		state.search,
	);
	const searchLabel = document.createElement("span");
	searchLabel.className = "hq-shell-search-label";
	searchLabel.textContent = "Search";
	const kbd = document.createElement("kbd");
	kbd.textContent = mac ? "⌘ K" : "Ctrl K";
	search.append(icon("search"), searchLabel, kbd);

	const dark = state.theme !== "light";
	const theme = control(
		"hq-shell-icon-button",
		`Switch to the ${dark ? "light" : "dark"} theme`,
		state.toggleTheme,
	);
	theme.append(icon(dark ? "sun" : "moon"));
	const bell = control(
		`hq-shell-icon-button${state.unread ? " unread" : ""}`,
		state.unread ? `Notifications, ${state.unread} new` : "Notifications",
		() => state.notifications(bell),
	);
	bell.append(icon("bell"));
	const account = control(
		"hq-shell-account",
		"Account, preferences and the developer view",
		() => state.account(account),
	);
	account.setAttribute("aria-haspopup", "menu");
	account.textContent = state.initials || "?";
	bar.append(brand, history, tabs, spacer, search, theme, bell, account);
}
