/**
 * The account requests: the profile menu's status, the work-account and
 * Databricks sign-ins, sign out, the model provider, feedback, support
 * details, updates, the team dashboard and desktop notifications. Every
 * field is checked here; tokens and keys never go back to the page.
 */
import {
	ACCENTS,
	DEFAULT_ACCENT,
	DEFAULT_GREY,
	GREYS,
} from "@shell/themeColors";
import {
	DATABRICKS_AUTHS,
	isLoopbackUrl,
	isSecureProviderUrl,
	LOCAL_SERVERS,
	PROVIDER_KINDS,
	type ProviderSettings,
} from "./account-config.js";
import { type AccountDeps, AccountService } from "./account-service.js";
import {
	flag,
	id,
	list,
	oneOf,
	optionalOneOf,
	optionalText,
	RequestError,
	record,
	text,
} from "./check.js";
import { isRemote } from "./remote.js";
import {
	type Handlers,
	type HostContext,
	handler,
	partialHandler,
} from "./types.js";

let makeDeps: () => Promise<AccountDeps> = async () =>
	(await import("./account-electron.js")).electronAccountDeps();
const services = new WeakMap<HostContext, Promise<AccountService>>();

/** The account service for the app (one per host context). */
export function accountService(context: HostContext): Promise<AccountService> {
	let service = services.get(context);
	if (!service) {
		service = makeDeps().then((deps) => new AccountService(context, deps));
		services.set(context, service);
	}
	return service;
}

/** For tests: what the service is built from. */
export function setAccountDeps(factory: () => Promise<AccountDeps>): void {
	makeDeps = factory;
}

const MAX_FILES = 5;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const CONTENT_TYPE = /^[a-z]+\/[a-z0-9.+-]{1,100}$/i;

/** An attached file for feedback: a plain name, a type and its bytes. */
function feedbackFile(value: unknown, name: string) {
	const file = record(value, name);
	const base64 = text(file.base64, `${name}.base64`, {
		max: Math.ceil((MAX_FILE_BYTES * 4) / 3) + 4,
	});
	if (!BASE64.test(base64)) throw new RequestError(`${name} is not valid`);
	const fileName = text(file.name, `${name}.name`, { max: 200 });
	if (/[\\/\0]/.test(fileName))
		throw new RequestError(`${name}.name is not a file name`);
	const contentType = text(file.contentType, `${name}.contentType`, {
		max: 120,
	});
	if (!CONTENT_TYPE.test(contentType))
		throw new RequestError(`${name}.contentType is not valid`);
	return { name: fileName, contentType, base64 };
}

const bytes = (base64: string) => Math.floor((base64.length * 3) / 4);

export function checkFeedback(input: Record<string, unknown>) {
	const files =
		input.files === undefined
			? []
			: list(input.files, "files", feedbackFile, MAX_FILES);
	if (files.some((file) => bytes(file.base64) > MAX_FILE_BYTES))
		throw new RequestError("A file is larger than 5 MB");
	if (
		files.reduce((sum, file) => sum + bytes(file.base64), 0) > MAX_TOTAL_BYTES
	)
		throw new RequestError("The files are larger than 8 MB together");
	return { text: text(input.text, "text", { max: 10_000 }), files };
}

/** A provider choice from the setup dialog. */
export function checkProvider(input: Record<string, unknown>): {
	settings: ProviderSettings;
	apiKey: string | null | undefined;
} {
	const kind = oneOf(input.provider, "provider", PROVIDER_KINDS);
	const settings: ProviderSettings = { kind };
	let apiKey: string | null | undefined;
	const key = optionalText(input.apiKey, "apiKey", 4096)?.trim();
	if (key && /\s/.test(key)) throw new RequestError("apiKey is not valid");
	if (kind === "local" || kind === "openai-compatible") {
		const baseUrl = text(input.baseUrl, "baseUrl", { max: 2048 }).trim();
		try {
			new URL(baseUrl);
		} catch {
			throw new RequestError("Enter a valid URL.");
		}
		if (kind === "openai-compatible" && !isSecureProviderUrl(baseUrl))
			throw new RequestError("Use HTTPS, or HTTP only for a loopback host.");
		if (kind === "local" && !/^https?:\/\//.test(baseUrl))
			throw new RequestError("Use an HTTP or HTTPS URL.");
		settings.baseUrl = baseUrl.replace(/\/+$/, "");
		if (kind === "local") {
			settings.localServer =
				optionalOneOf(input.localServer, "localServer", LOCAL_SERVERS) ??
				"ollama";
			settings.allowExternal = !isLoopbackUrl(baseUrl);
			if (settings.allowExternal && !flag(input.allowExternal, "allowExternal"))
				throw new RequestError(
					"An external model server can receive code and prompts: confirm it first.",
				);
		}
		apiKey = key || (flag(input.clearKey, "clearKey") ? null : undefined);
	} else {
		const host = text(input.databricksHost, "databricksHost", {
			max: 2048,
		}).trim();
		if (!isSecureProviderUrl(host))
			throw new RequestError("Use HTTPS, or HTTP only for a loopback host.");
		settings.databricksHost = host.replace(/\/+$/, "");
		settings.databricksAuth = oneOf(
			input.databricksAuth,
			"databricksAuth",
			DATABRICKS_AUTHS,
		);
		if (settings.databricksAuth === "cli")
			settings.databricksCliProfile =
				optionalText(input.databricksCliProfile, "databricksCliProfile", 200)
					?.trim()
					.replace(/[^\w.-]/g, "") || "DEFAULT";
		// A token is only for a personal access token; any other way of signing
		// in drops a stored one.
		if (
			settings.databricksAuth === "pat" &&
			!key &&
			!flag(input.keepKey, "keepKey")
		)
			throw new RequestError("Enter the personal access token.");
		apiKey = settings.databricksAuth === "pat" ? key || undefined : null;
	}
	return { settings, apiKey };
}

const service = (context: HostContext) => accountService(context);

/** The saved provider as account.provider.save's fields: a change that
 * names one field keeps the rest, and the stored key unless it names one. */
export function providerFields(
	provider: ProviderSettings,
): Record<string, unknown> {
	return {
		...(provider.kind ? { provider: provider.kind } : {}),
		...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
		...(provider.localServer ? { localServer: provider.localServer } : {}),
		...(provider.allowExternal ? { allowExternal: true } : {}),
		...(provider.databricksHost
			? { databricksHost: provider.databricksHost }
			: {}),
		...(provider.databricksAuth
			? { databricksAuth: provider.databricksAuth }
			: {}),
		...(provider.databricksCliProfile
			? { databricksCliProfile: provider.databricksCliProfile }
			: {}),
		keepKey: true,
	};
}
const done = { ok: true } as const;

export const accountHandlers: Handlers = {
	"account.status": handler(
		(input) => ({ fresh: flag(input.fresh, "fresh") }),
		async ({ fresh }, context) => {
			const account = await service(context);
			if (fresh && (await account.signedIn())) await account.refreshIdentity();
			return account.status();
		},
	),
	"account.signIn": handler(
		() => ({}),
		async (_params, context) => (await service(context)).signIn(),
	),
	"account.cancelSignIn": handler(
		() => ({}),
		async (_params, context) => {
			(await service(context)).cancelSignIn();
			return done;
		},
	),
	"account.workingRuns": handler(
		() => ({}),
		async (_params, context) => ({
			count: await (await service(context)).workingRuns(),
		}),
	),
	"account.signOut": handler(
		() => ({}),
		async (_params, context) => {
			await (await service(context)).signOut();
			return done;
		},
	),
	"account.databricksSignIn": handler(
		() => ({}),
		async (_params, context) => {
			await (await service(context)).signInToDatabricks();
			return done;
		},
	),
	"account.provider.save": partialHandler(
		async (context) =>
			providerFields((await service(context)).config().provider),
		checkProvider,
		async (params, context) => {
			const account = await service(context);
			await account.saveProvider(params.settings, params.apiKey);
			// Settings reach a daemon when it starts.
			const restart = await account.restartDaemons();
			return { ok: true, restarted: restart.restarted, failed: restart.failed };
		},
	),
	"account.provider.test": handler(
		() => ({}),
		async (_params, context) => (await service(context)).testProvider(),
	),
	"account.provider.done": handler(
		() => ({}),
		async (_params, context) => {
			await (await service(context)).markProviderDone();
			return done;
		},
	),
	"account.restartDaemons": handler(
		() => ({}),
		async (_params, context) => (await service(context)).restartDaemons(),
	),
	"account.connection": handler(
		() => ({}),
		async (_params, context) => ({
			status: await (await service(context)).connection(),
		}),
	),
	"account.copySupportDetails": handler(
		() => ({}),
		async (_params, context) => {
			// From a browser tab the details go back to the tab, which puts
			// them on its own clipboard; the computer's is not the person's.
			if (isRemote())
				return { text: await (await service(context)).supportDetails() };
			await (await service(context)).copySupportDetails();
			return done;
		},
	),
	"account.feedback.send": handler(checkFeedback, async (params, context) => {
		await (await service(context)).sendFeedback(params.text, params.files);
		return done;
	}),
	"account.feedback.mine": handler(
		() => ({}),
		async (_params, context) => (await service(context)).myFeedback(),
	),
	"account.feedback.reply": handler(
		(input) => ({
			id: id(input.id, "id"),
			text: text(input.text, "text", { max: 10_000 }),
		}),
		async (params, context) => {
			await (await service(context)).replyToFeedback(params.id, params.text);
			return done;
		},
	),
	"account.updates.check": handler(
		() => ({}),
		async (_params, context) => (await service(context)).checkForUpdates(),
	),
	"account.updates.open": handler(
		(input) => ({ which: oneOf(input.which, "which", ["notes", "download"]) }),
		async ({ which }, context) => {
			await (await service(context)).openUpdate(which);
			return done;
		},
	),
	"account.openDashboard": handler(
		() => ({}),
		async (_params, context) => {
			await (await service(context)).openDashboard();
			return done;
		},
	),
	"account.reconcileUsage": handler(
		() => ({}),
		async (_params, context) => (await service(context)).reconcileUsage(),
	),
	"account.notify": handler(
		(input) => {
			const open =
				input.open === undefined ? undefined : record(input.open, "open");
			return {
				title: text(input.title, "title", { max: 120 }),
				body: text(input.body, "body", { max: 400 }),
				test: flag(input.test, "test"),
				...(open
					? {
							open: {
								sessionId: id(open.sessionId, "open.sessionId"),
								...(open.folder === undefined
									? {}
									: {
											folder: text(open.folder, "open.folder", { max: 4096 }),
										}),
							},
						}
					: {}),
			};
		},
		async ({ test, ...notice }, context) =>
			(await service(context)).notify(notice, test),
	),
	"account.setThemeColours": partialHandler(
		(context) => ({
			accent: DEFAULT_ACCENT,
			grey: DEFAULT_GREY,
			...(context.settings.get<Record<string, unknown>>("themeColours") ?? {}),
		}),
		(input) => ({
			accent: oneOf(input.accent, "accent", Object.keys(ACCENTS)),
			grey: oneOf(input.grey, "grey", Object.keys(GREYS)),
		}),
		async (choice, context) => {
			await context.settings.set("themeColours", choice);
			return done;
		},
	),
	"account.quit": handler(
		() => ({}),
		async (_params, context) => {
			(await service(context)).quit();
			return done;
		},
	),
};
