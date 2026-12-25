/**
 * The Admin screen's requests. Admin is the admin website's own pages, drawn
 * in the app (dist/admin, served as hq-admin://), with every server call made
 * here with the person's own sign-in, as HitchQuill Code's Admin screen does:
 * no browser, address bar or second sign-in. This host also says who may
 * open it, and can still open a page on the website.
 */
import { adminCall } from "@shell/adminCalls";
import { accountService } from "./account.js";
import { oneOf } from "./check.js";
import { serverUrl } from "./library-common.js";
import { isAdmin, serverToken, signedIn } from "./library-server.js";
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
	["slack", "Slack", "What HitchQuill may do in Slack"],
	["health", "Health", "The server and its services"],
	["budgets", "Budgets", "Usage limits and requests for more"],
	["feedback", "Feedback", "Notes people sent, and replies"],
] as const;
export type AdminPageId = (typeof ADMIN_PAGES)[number][0];

const PAGE_IDS = ADMIN_PAGES.map(([id]) => id) as AdminPageId[];

/** The link for one admin page on the website, as the website shows it:
 * its own top bar (Usage, Artifacts, Admin) and layout. `?in=app` is only
 * for a page drawn inside an app, and a browser tab kept it for good. */
export function adminLink(server: string, page: AdminPageId): string {
	const base = server.replace(/\/+$/, "");
	return page === "overview" ? `${base}/admin` : `${base}/admin/${page}`;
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

/** One call the Admin pages ask for: the server's API only, as the person. */
export async function adminRequest(
	context: HostContext,
	item: {
		path?: unknown;
		method?: unknown;
		contentType?: unknown;
		body?: unknown;
	},
) {
	const server = await serverUrl(context);
	if (!server)
		return {
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({ error: "This build has no team server" }),
		};
	return adminCall(
		{
			...(typeof item.path === "string" ? { path: item.path } : {}),
			...(typeof item.method === "string" ? { method: item.method } : {}),
			...(typeof item.contentType === "string"
				? { contentType: item.contentType }
				: {}),
			...(typeof item.body === "string" ? { body: item.body } : {}),
		},
		{ token: () => serverToken(context), baseUrl: server.replace(/\/+$/, "") },
	).catch((error: unknown) => ({
		status: 502,
		contentType: "application/json",
		body: JSON.stringify({
			error: `HitchQuill couldn't reach the server: ${error instanceof Error ? error.message : String(error)}`,
		}),
	}));
}

export const adminHandlers: Handlers = {
	"admin.call": handler(
		(input) => ({
			path: input.path,
			method: input.method,
			contentType: input.contentType,
			body: input.body,
		}),
		(params, context) => adminRequest(context, params),
	),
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
