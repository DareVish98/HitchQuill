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
	const open = async (page) => {
		try {
			await context.request("admin.open", { page });
			context.toast("Opened in your browser.");
		} catch (error) {
			context.toast(String(error?.message ?? error));
		}
	};
	const lead = element("p", "hq-admin-lead");
	lead.textContent = `Usage and policy for everyone on ${status.host}. Each page opens from the server in your browser.`;
	const grid = element("div", "hq-admin-grid");
	for (const page of status.pages ?? []) {
		const card = element("button", "hq-admin-card");
		card.type = "button";
		card.dataset.page = page.id;
		card.append(
			element("span", "hq-admin-card-title", page.label),
			element("span", "hq-admin-card-about", page.about),
		);
		card.addEventListener("click", () => void open(page.id));
		grid.append(card);
	}
	body.append(lead, grid);
}

export default {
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
		// Signing in or out elsewhere changes what this screen may show.
		const off = context.on("account", (message) => {
			if (message?.change === "status") void draw(body, context, () => gone);
		});
		return () => {
			gone = true;
			off?.();
			page.remove();
		};
	},
};
