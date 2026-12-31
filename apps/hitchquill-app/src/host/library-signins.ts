/**
 * Library → Sign-ins: the Databricks sign-ins the team server keeps for this
 * person's cloud tasks, as HitchQuill Code's tab has them (cloudAccess.ts).
 * A new one signs in in the browser and goes straight to the server; nothing
 * is kept on this computer.
 */
import type { CloudAccessService } from "@shell/cloudAccess";
import { createCloudAccessCore } from "@shell/scheduledCloudCore";
import { accountService } from "./account.js";
import { id as idOf } from "./check.js";
import { errorText, failed, redraw } from "./library-common.js";
import { serverToken } from "./library-server.js";
import { type Handlers, type HostContext, handler } from "./types.js";

const services = new WeakMap<HostContext, CloudAccessService>();

/** This window's Sign-ins service, made once. */
export function signIns(context: HostContext): CloudAccessService {
	const known = services.get(context);
	if (known) return known;
	let server = "";
	let databricks = "";
	const made = createCloudAccessCore({
		token: async () => {
			const config = (await accountService(context)).config();
			server = config.serverUrl || "";
			databricks = config.provider.databricksHost || "";
			return server ? await serverToken(context) : undefined;
		},
		baseUrl: () => server,
		isBusiness: () => false,
		defaultHost: () => databricks,
		openBrowser: async (url) => {
			await context.openExternal(url);
			return true;
		},
		notify: (message) => context.send("toast", { message }),
	});
	services.set(context, made);
	return made;
}

/** The tab's data: the server's sign-ins, or why there are none here. */
export async function signInsData(context: HostContext): Promise<unknown> {
	return signIns(context).snapshot();
}

const id = (input: Record<string, unknown>) => ({ id: idOf(input.id, "id") });

/** A failure comes back as the tab's error, as in HitchQuill Code. */
async function act(run: () => Promise<void>) {
	try {
		await run();
		return redraw("signins");
	} catch (error) {
		return failed(errorText(error), ["signins"]);
	}
}

export const signInHandlers: Handlers = {
	"library.signinAdd": handler(
		(input) => ({
			name: typeof input.name === "string" ? input.name : "",
			host: typeof input.host === "string" ? input.host : "",
		}),
		({ name, host }, context) => act(() => signIns(context).add(name, host)),
	),
	"library.signinAddSlack": handler(
		() => ({}),
		(_params, context) => act(() => signIns(context).addSlack()),
	),
	"library.signinAddCustom": handler(
		(input) => {
			const field = (key: string, max = 1000) =>
				typeof input[key] === "string"
					? (input[key] as string).slice(0, max)
					: undefined;
			const auth = field("auth");
			return {
				name: field("name", 40) ?? "",
				host: field("host", 300) ?? "",
				auth: (["bearer", "basic", "header", "oauth"].includes(auth ?? "")
					? auth
					: "bearer") as "bearer" | "basic" | "header" | "oauth",
				env: field("env", 64) ?? "",
				...(field("header", 64) ? { header: field("header", 64) } : {}),
				...(field("username", 200) ? { username: field("username", 200) } : {}),
				...(field("token", 4096) ? { token: field("token", 4096) } : {}),
				...(field("authorizeUrl")
					? { authorizeUrl: field("authorizeUrl") }
					: {}),
				...(field("tokenUrl") ? { tokenUrl: field("tokenUrl") } : {}),
				...(field("clientId", 256) ? { clientId: field("clientId", 256) } : {}),
				...(field("clientSecret")
					? { clientSecret: field("clientSecret") }
					: {}),
				...(field("scopes") ? { scopes: field("scopes") } : {}),
			};
		},
		(params, context) => act(() => signIns(context).addCustom(params)),
	),
	"library.signinAddGitlab": handler(
		(input) => ({
			host: typeof input.host === "string" ? input.host.slice(0, 300) : "",
			token: typeof input.token === "string" ? input.token.slice(0, 512) : "",
		}),
		({ host, token }, context) =>
			act(() => signIns(context).addGitlab(host, token)),
	),
	"library.signinToken": handler(
		(input) => ({
			id: idOf(input.id, "id"),
			token: typeof input.token === "string" ? input.token.slice(0, 4096) : "",
		}),
		({ id: entry, token }, context) =>
			act(() => signIns(context).replaceToken(entry, token)),
	),
	"library.signinEdit": handler(
		(input) => {
			const field = (key: string, max: number) =>
				typeof input[key] === "string"
					? { [key]: (input[key] as string).slice(0, max) }
					: {};
			return {
				id: idOf(input.id, "id"),
				change: {
					...field("name", 40),
					...field("host", 300),
					...field("token", 4096),
					...field("env", 64),
					...field("header", 64),
					...field("username", 200),
					...field("scopes", 1000),
				},
			};
		},
		({ id: entry, change }, context) =>
			act(() => signIns(context).update(entry, change)),
	),
	"library.signinOauthAgain": handler(id, ({ id: entry }, context) =>
		act(() => signIns(context).again(entry)),
	),
	"library.signinAgain": handler(id, ({ id: entry }, context) =>
		act(() => signIns(context).again(entry)),
	),
	"library.signinRemove": handler(id, ({ id: entry }, context) =>
		act(() => signIns(context).remove(entry)),
	),
};
