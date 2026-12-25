// The Library screen: HitchQuill Code's Library page (media/library.js and
// its stylesheets), shared as it is, with this app's host behind it. The page
// speaks the shell's webview messages; bridge.js turns each one into a
// checked `library.<what>` request (src/host/library.ts) and the answers back
// into the messages the page expects.
//
// The page is one module that draws into the element it finds when it first
// loads, so it is loaded once and its element is kept: leaving the screen
// takes the element out, coming back puts it in again and asks for fresh data.
import budgetCss from "@media/budget.css" with { type: "text" };
import libraryCss from "@media/library.css" with { type: "text" };
import orchestrationCss from "@media/orchestration.css" with { type: "text" };
import { LibraryBridge, normalTab } from "./bridge.js";
import screenCss from "./library.css" with { type: "text" };

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

/** The shell's page styles, for this screen only: the rules they set on the
 * whole page (html, body, every element) apply to the screen's element. */
export function scopeStyles(css) {
	return css
		.replace(/(^|\n)html,\s*body\s*\{/g, "$1.hq-library {")
		.replace(/(^|\n)body\s*\{/g, "$1.hq-library {")
		.replaceAll('body[data-shell="on"] ', ".hq-library ")
		.replaceAll('body[data-shell="on"]', ".hq-library")
		.replace(/(^|\n)\*\s*\{/g, "$1.hq-library * {")
		.replace(
			/(^|\n)button,\s*input,\s*select\s*\{/g,
			"$1.hq-library button, .hq-library input, .hq-library select {",
		)
		.replace(/(^|\n)code\s*\{/g, "$1.hq-library code {");
}

const STYLES = [libraryCss, budgetCss, orchestrationCss]
	.map(scopeStyles)
	.concat(screenCss)
	.join("\n");

/** @type {{ host: HTMLElement, bridge: LibraryBridge } | undefined} */
let loaded;
/** @type {Promise<void> | undefined} */
let loading;
const bridge = new LibraryBridge();

/** Loads the shared page once, into an element of its own. */
async function load() {
	const host = document.createElement("div");
	host.className = "hq-library";
	const main = document.createElement("main");
	main.className = "library";
	main.setAttribute("aria-busy", "true");
	const wait = document.createElement("p");
	wait.className = "lib-loading";
	wait.textContent = "Loading Library…";
	main.append(wait);
	host.append(main);
	host.hidden = true;
	document.body.append(host);
	// The page finds its element by the id "app", which the app's own frame
	// has: the frame gives it up while the page loads, then has it back.
	const frame = document.getElementById("app");
	if (frame) frame.id = "hq-frame";
	main.id = "app";
	/** @type {any} */ (window).acquireVsCodeApi = () => bridge.api;
	try {
		await import("@media/library.js");
	} finally {
		main.id = "hq-library-page";
		if (frame) frame.id = "app";
		delete (/** @type {any} */ (window).acquireVsCodeApi);
	}
	// The Slack section is this app's own: its tab and panel go in beside
	// the shared page's.
	bridge.slack.install(main);
	host.hidden = false;
	loaded = { host, bridge };
}

/** @type {HTMLStyleElement | undefined} */
let style;

export default {
	/** @param {HTMLElement} root @param {ScreenContext} context @param {any} arg */
	mount(root, context, arg) {
		style = document.createElement("style");
		style.dataset.screen = "library";
		style.textContent = STYLES;
		document.head.append(style);
		let gone = false;
		bridge.attach(context, normalTab(arg?.tab));
		loading ??= load();
		void loading.then(
			() => {
				if (gone || !loaded) return;
				root.append(loaded.host);
				bridge.shown();
			},
			(error) => context.toast(`The Library could not load: ${error.message}`),
		);
		return () => {
			gone = true;
			bridge.detach();
			loaded?.host.remove();
			style?.remove();
			style = undefined;
			// The shared page marks the whole document as the shell's; only
			// this screen is.
			delete document.body.dataset.shell;
			delete document.body.dataset.page;
		};
	},
	/** @param {any} arg */
	update(arg) {
		const tab = normalTab(arg?.tab);
		if (tab) bridge.showTab(tab);
	},
};
