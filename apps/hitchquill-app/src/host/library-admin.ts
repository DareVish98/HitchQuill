/**
 * The Admin screen's requests. In the shell, Admin is the team server's own
 * admin page (`<server>/admin?in=app`), shown to the workspace's admins only.
 * This host says who may open it and opens its pages in the browser; the
 * page itself stays the server's.
 */
import { adminPage } from "@shell/shellLogic";
import { accountService } from "./account.js";
import { oneOf } from "./check.js";
import { serverUrl } from "./library-common.js";
import { isAdmin, signedIn } from "./library-server.js";
import { type Handlers, type HostContext, handler } from "./types.js";

/** The admin page's sections (apps/admin-web), in its order. */
export const ADMIN_PAGES = [
	["overview", "Overview", "Spend, people and chats at a glance"],
	["users", "Users", "Who uses HitchQuill, admins and developers"],
	["activity", "Activity", "What ran, and when"],
	["models", "Models", "Which models people may use"],
	["connectors", "Connectors", "The team's connector catalog"],
	["cloud", "Cloud tasks", "What may run in the cloud"],
	["memory", "Memory", "What HitchQuill may learn and keep"],
	["health", "Health", "The server and its services"],
	["budgets", "Budgets", "Usage limits and requests for more"],
	["feedback", "Feedback", "Notes people sent, and replies"],
] as const;
export type AdminPageId = (typeof ADMIN_PAGES)[number][0];

const PAGE_IDS = ADMIN_PAGES.map(([id]) => id) as AdminPageId[];

/** The link for one admin page, in the server's app view. */
export function adminLink(server: string, page: AdminPageId): string {
	const { url } = adminPage(server);
	return page === "overview" ? url : url.replace("/admin?", `/admin/${page}?`);
}

export async function adminStatus(context: HostContext) {
	const server = await serverUrl(context);
	const on = Boolean(server) && (await signedIn(context));
	const admin = on && (await isAdmin(context));
	const identity = on ? (await accountService(context)).identity() : {};
	return {
		server: Boolean(server),
		signedIn: on,
		admin,
		...(identity.name ? { name: identity.name } : {}),
		...(server ? { host: new URL(server).host } : {}),
		pages: ADMIN_PAGES.map(([id, label, about]) => ({ id, label, about })),
	};
}

export const adminHandlers: Handlers = {
	"admin.status": handler(
		() => ({}),
		(_params, context) => adminStatus(context),
	),
	"admin.open": handler(
		(input) => ({ page: oneOf(input.page ?? "overview", "page", PAGE_IDS) }),
		async ({ page }, context) => {
			const server = await serverUrl(context);
			if (!server) throw new Error("This build has no team server");
			if (!(await isAdmin(context)))
				throw new Error("Admin is for your workspace's administrators");
			await context.openExternal(adminLink(server, page));
			return { ok: true };
		},
	),
};
