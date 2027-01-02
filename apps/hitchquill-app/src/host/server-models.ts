/**
 * Models for the person's other places. The browser (and cloud tasks) call
 * models through the team server with a Databricks sign-in the server keeps
 * for the person (Library, Sign-ins). Without one nothing there can think,
 * so each place asks: the app signs one in (in the browser, one click), and
 * a browser tab signs in on the server itself, with no computer involved.
 */
import { accountService } from "./account.js";
import { copiesEnabled } from "./chat-copies.js";
import { signIns } from "./library-signins.js";
import { type Handlers, type HostContext, handler } from "./types.js";

const FIRST_LOOK_MS = 20_000;
const LOOK_EVERY_MS = 6 * 3_600_000;
const watching = new WeakSet<HostContext>();

/** Whether the server has a working Databricks sign-in for this person:
 * "needed" when it has none, undefined when that can't be told here. */
export async function serverModels(
	context: HostContext,
	fetchImpl: typeof fetch = fetch,
): Promise<"ok" | "needed" | undefined> {
	if (context.cloud) {
		const proxy = await context.modelProxyProfile?.();
		if (!proxy) return undefined;
		const response = await fetchImpl(
			`${proxy.workspaceUrl.replace(/\/+$/, "")}/api/2.0/serving-endpoints`,
			{
				headers: { authorization: `Bearer ${proxy.token}` },
				signal: AbortSignal.timeout(20_000),
			},
		).catch(() => undefined);
		if (!response) return undefined;
		if (response.status !== 401) return response.ok ? "ok" : undefined;
		const body = (await response.json().catch(() => ({}))) as {
			code?: string;
		};
		return body.code === "model_sign_in_needed" ? "needed" : undefined;
	}
	if (!(await copiesEnabled(context))) return undefined;
	const snapshot = await signIns(context).snapshot();
	if (!snapshot.available) return undefined;
	return snapshot.connections.some(
		(connection) =>
			connection.kind === "databricks" && connection.status === "active",
	)
		? "ok"
		: "needed";
}

/** Asks once a while after start, then every few hours while it is needed. */
export function watchServerModels(context: HostContext): void {
	if (watching.has(context)) return;
	watching.add(context);
	const look = async () => {
		if ((await serverModels(context).catch(() => undefined)) !== "needed")
			return;
		const host = context.cloud
			? undefined
			: (await accountService(context)).config().provider.databricksHost ||
				undefined;
		context.send("account", {
			serverModelsNeeded: host ? { host } : {},
		});
	};
	setTimeout(() => void look(), FIRST_LOOK_MS).unref?.();
	setInterval(() => void look(), LOOK_EVERY_MS).unref?.();
}

export const serverModelHandlers: Handlers = {
	/** Whether the server has a working Databricks sign-in now: the app's
	 * notice goes once one is added anywhere else (the browser). */
	"account.serverModels": handler(
		() => ({}),
		async (_input, context) => ({
			state: (await serverModels(context).catch(() => undefined)) ?? "unknown",
		}),
	),
	/** Signs in to Databricks in the browser for the team server, and says
	 * whether the server now has a working sign-in. */
	"account.serverModelsSignIn": handler(
		(input) => ({
			host: typeof input.host === "string" ? input.host : "",
		}),
		async ({ host }, context) => {
			const access = signIns(context);
			await access.add("Databricks", host);
			const snapshot = await access.snapshot();
			if (
				snapshot.connections.some(
					(connection) =>
						connection.kind === "databricks" && connection.status === "active",
				)
			)
				return { ok: true };
			return { error: snapshot.error ?? "No Databricks sign-in came back." };
		},
	),
};
