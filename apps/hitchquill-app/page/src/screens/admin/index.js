// The Admin screen: usage and policy for everyone. In the shell it is the
// team server's own admin page, shown to the workspace's admins; here it says
// who may open it and opens its pages from the server (admin.* requests in
// src/host/library-admin.ts). With no team server there is nothing to manage,
// and the screen says so.
import { button, element } from "../../dom.js";
import "./admin.css";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

/** @param {HTMLElement} body @param {string} title @param {string} detail @param {HTMLElement[]} [actions] */
function note(body, title, detail, actions = []) {
	const box = element("div", "hq-admin-note");
	box.append(element("h2", undefined, title), element("p", undefined, detail));
	if (actions.length) {
		const row = element("div", "hq-admin-actions");
		row.append(...actions);
		box.append(row);
	}
	body.append(box);
}

/** @param {HTMLElement} body @param {ScreenContext} context @param {() => boolean} gone */
async function draw(body, context, gone) {
	body.closest(".hq-admin")?.classList.remove("hq-admin-in");
	let status;
	try {
		status = await context.request("admin.status");
	} catch (error) {
		if (gone()) return;
		body.replaceChildren();
		note(body, "Admin is unavailable", String(error?.message ?? error), [
			button("Try again", () => void draw(body, context, gone), "t-btn"),
		]);
		return;
	}
	if (gone()) return;
	body.replaceChildren();
	if (!status.server) {
		note(
			body,
			"No team server",
			"Admin manages usage and policy for everyone on your team's HitchQuill server. This copy of HitchQuill works on this computer only, so there is nothing to manage here.",
		);
		return;
	}
	if (!status.signedIn) {
		note(
			body,
			"Sign in to open Admin",
			`Admin is on ${status.host ?? "your team's server"}. Sign in with your work account first.`,
			[
				button(
					"Sign in",
					async () => {
						try {
							await context.request("account.signIn");
						} catch (error) {
							context.toast(String(error?.message ?? error));
						}
					},
					"t-btn t-primary",
				),
			],
		);
		return;
	}
	if (!status.admin) {
		note(
			body,
			"Admin is for administrators",
			`${status.name ? `${status.name}, your` : "Your"} account is not one of this workspace's administrators. Ask one of them if you need a limit or policy changed.`,
		);
		return;
	}
	frame(body, context, gone);
}

/** The admin website's pages in the app (hq-admin://, src/admin-protocol.ts):
 * every call they make comes here and goes to the server with the person's
 * own sign-in (admin.call), so there is no browser or second sign-in.
 * @param {HTMLElement} body @param {ScreenContext} context @param {() => boolean} gone */
function frame(body, context, gone) {
	body.closest(".hq-admin")?.classList.add("hq-admin-in");
	const view = document.createElement("iframe");
	view.className = "hq-admin-frame";
	view.title = "Admin";
	// In a browser tab the website's own Admin page is on this same server,
	// signed in as this browser is.
	if (context.info.remote) {
		view.src = "/admin";
		body.append(view);
		return;
	}
	view.src = "hq-admin://app/admin";
	const answer = async (event) => {
		if (gone()) {
			window.removeEventListener("message", answer);
			return;
		}
		if (event.source !== view.contentWindow) return;
		const message = event.data;
		if (message?.type === "signIn") {
			try {
				await context.request("account.signIn");
			} catch (error) {
				context.toast(String(error?.message ?? error));
			}
			view.src = "hq-admin://app/admin";
			return;
		}
		if (message?.type !== "adminRequest" || typeof message.id !== "number")
			return;
		let reply;
		try {
			reply = await context.request("admin.call", {
				path: message.path,
				method: message.method,
				contentType: message.contentType,
				body: message.body,
			});
		} catch (error) {
			reply = {
				status: 502,
				contentType: "application/json",
				body: JSON.stringify({ error: String(error?.message ?? error) }),
			};
		}
		view.contentWindow?.postMessage(
			{ type: "adminResponse", id: message.id, ...reply },
			"*",
		);
	};
	window.addEventListener("message", answer);
	body.append(view);
}

/** How long a hidden Admin may show what it last read when it comes back.
 * The admin pages read usage and cost once per section, so past this they
 * load again (their own count of waiting requests refreshes this often). */
const KEEP_MS = 60_000;

/** @type {{ redraw: () => void, hiddenAt: number } | undefined} */
let current;

export default {
	/** Kept mounted while another screen shows (main.js), so a quick way back
	 * does not load the admin website again. */
	keep: true,
	hide() {
		if (current) current.hiddenAt = Date.now();
	},
	show() {
		if (current && Date.now() - current.hiddenAt > KEEP_MS) current.redraw();
	},
	/** @param {HTMLElement} root @param {ScreenContext} context */
	mount(root, context) {
		const page = element("div", "hq-admin");
		const head = element("header", "hq-admin-head");
		const title = element("div");
		title.append(
			element("h1", undefined, "Admin"),
			element("p", undefined, "Usage and policy for everyone"),
		);
		const refresh = button(
			"Refresh",
			() => void draw(body, context, () => gone),
			"t-btn t-ghost",
		);
		head.append(title, refresh);
		const body = element("div", "hq-admin-body");
		body.append(element("p", "hq-admin-loading", "Loading…"));
		page.append(head, body);
		root.append(page);
		let gone = false;
		void draw(body, context, () => gone);
		const mine = {
			redraw: () => void draw(body, context, () => gone),
			hiddenAt: 0,
		};
		current = mine;
		// Signing in or out elsewhere changes what this screen may show.
		const off = context.on("account", (message) => {
			if (message?.change === "status") void draw(body, context, () => gone);
		});
		return () => {
			gone = true;
			if (current === mine) current = undefined;
			window.dispatchEvent(new MessageEvent("message", { data: null }));
			off?.();
			page.remove();
		};
	},
};
