/**
 * What the build and the person decide about accounts: the team server, the
 * work-account sign-in, the model provider and the update source. The build's
 * config.json (HitchQuill Code's defaults with an organisation's distribution
 * config merged over them, copied next to the app's main bundle) gives the
 * defaults; provider setup in the app overrides the provider part. Nothing
 * here is a secret: keys and tokens live in account-secrets.ts.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ProviderProfile } from "@hitchquill/protocol";

export type BuildConfig = Readonly<Record<string, unknown>>;

export const PROVIDER_KINDS = [
	"local",
	"openai-compatible",
	"databricks",
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const DATABRICKS_AUTHS = ["oauth-user", "cli", "pat"] as const;
export type DatabricksAuth = (typeof DATABRICKS_AUTHS)[number];

export const LOCAL_SERVERS = [
	"ollama",
	"lm-studio",
	"vllm",
	"llama-cpp",
	"openai-compatible",
] as const;
export type LocalServer = (typeof LOCAL_SERVERS)[number];

/** What provider setup saved in the app's settings (key `provider`). */
export type ProviderSettings = {
	kind?: ProviderKind;
	baseUrl?: string;
	localServer?: LocalServer;
	allowExternal?: boolean;
	databricksHost?: string;
	databricksAuth?: DatabricksAuth;
	databricksCliProfile?: string;
	completedAt?: string;
};

export type ProviderConfig = {
	kind: ProviderKind;
	baseUrl: string;
	localServer: LocalServer;
	allowExternal: boolean;
	databricksHost: string;
	databricksAuth: DatabricksAuth;
	databricksCliProfile: string;
};

export type AccountConfig = {
	/** The build requires the work-account sign-in (what Sign out ends). */
	loginRequired: boolean;
	/** The team server; "" when there is none (everything stays local). */
	serverUrl: string;
	provider: ProviderConfig;
	updates: {
		enabled: boolean;
		/** "" when there is nowhere to ask. */
		endpoint: string;
		channel: "stable" | "beta" | "nightly";
		trustedKeys: unknown[];
	};
	/** The deterministic test model is in use (HITCHQUILL_PROVIDER=fake). */
	fakeProvider: boolean;
};

/** The build's config.json, or nothing when it is missing, unreadable or
 * skipped (HITCHQUILL_SKIP_DEFAULT_CONFIG=1, as for isolated test runs). */
export function loadBuildConfig(
	path: string,
	env: NodeJS.ProcessEnv,
	read: (path: string) => string = (file) => readFileSync(file, "utf8"),
): BuildConfig {
	if (env.HITCHQUILL_SKIP_DEFAULT_CONFIG === "1") return {};
	try {
		const parsed: unknown = JSON.parse(read(path));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as BuildConfig)
			: {};
	} catch {
		return {};
	}
}

const textOf = (value: unknown, fallback = ""): string =>
	typeof value === "string" ? value.trim() : fallback;

function pick<T extends string>(
	value: unknown,
	choices: readonly T[],
	fallback: T,
): T {
	return typeof value === "string" &&
		(choices as readonly string[]).includes(value)
		? (value as T)
		: fallback;
}

/** A server address: https, or http on localhost for a local server. */
export function cleanServerUrl(value: string): string {
	if (!value) return "";
	try {
		const url = new URL(value);
		if (
			(url.protocol === "https:" ||
				(url.protocol === "http:" &&
					["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) &&
			!url.username &&
			!url.password
		)
			return url.toString().replace(/\/+$/, "");
	} catch {
		// Not an address.
	}
	return "";
}

/** A provider address: https, or http only for a loopback host. */
export function isSecureProviderUrl(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (!/^https?:$/.test(url.protocol) || url.username || url.password)
		return false;
	if (url.protocol === "https:") return true;
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	return (
		host === "localhost" ||
		host === "::1" ||
		/^127(?:\.[0-9]{1,3}){3}$/.test(host)
	);
}

export function isLoopbackUrl(value: string): boolean {
	try {
		const host = new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase();
		return ["localhost", "127.0.0.1", "::1"].includes(host);
	} catch {
		return false;
	}
}

/** Where updates come from: the configured endpoint (`github:owner/repo` too),
 * else the team server, else nowhere. Same rule as HitchQuill Code. */
export function updateEndpoint(configured: string, serverUrl: string): string {
	const value = configured.trim();
	if (/^github:[\w.-]+\/[\w.-]+$/.test(value)) return value;
	if (!value && !serverUrl) return "";
	return (value || serverUrl).replace(/\/+$/, "");
}

/** The HitchQuill app's own channel manifest: the \`app-\` files beside
 * HitchQuill Code's (scripts/update-metadata.mjs), so it is never offered
 * HitchQuill Code's builds. */
export function updateUrl(endpoint: string, channel: string): string {
	const github = /^github:(.+)$/.exec(endpoint);
	if (github)
		return `https://github.com/${github[1]}/releases/download/channels/app-${channel}.json`;
	return `${endpoint}/v1/updates/app/${channel}`;
}

export function accountConfig(
	build: BuildConfig,
	saved: ProviderSettings | undefined,
	env: NodeJS.ProcessEnv,
	/** The person's own "require a sign-in" choice; cannot lift the build's. */
	ownLoginRequired = false,
): AccountConfig {
	const own = saved ?? {};
	const value = (key: keyof ProviderSettings, configKey: string) =>
		own[key] !== undefined
			? own[key]
			: build[`hitchquill.provider.${configKey}`];
	const serverUrl = cleanServerUrl(
		textOf(env.HITCHQUILL_ARTIFACT_SERVER_URL) ||
			textOf(build["hitchquill.artifacts.serverUrl"]),
	);
	const skipLogin =
		env.HITCHQUILL_SKIP_LOGIN === "1" ||
		env.HITCHQUILL_SKIP_DEFAULT_CONFIG === "1";
	return {
		loginRequired:
			!skipLogin &&
			(build["hitchquill.login.required"] === true || ownLoginRequired),
		serverUrl,
		provider: {
			kind: pick(value("kind", "kind"), PROVIDER_KINDS, "local"),
			baseUrl:
				textOf(value("baseUrl", "baseUrl")) || "http://127.0.0.1:11434/v1",
			localServer: pick(
				value("localServer", "localServer"),
				LOCAL_SERVERS,
				"ollama",
			),
			allowExternal: value("allowExternal", "allowExternal") === true,
			databricksHost: textOf(value("databricksHost", "databricksHost")).replace(
				/\/+$/,
				"",
			),
			databricksAuth: pick(
				value("databricksAuth", "databricksAuth"),
				DATABRICKS_AUTHS,
				"oauth-user",
			),
			databricksCliProfile:
				textOf(value("databricksCliProfile", "databricksCliProfile")) ||
				"DEFAULT",
		},
		updates: {
			enabled: build["hitchquill.updates.enabled"] !== false,
			endpoint: updateEndpoint(
				textOf(build["hitchquill.updates.endpoint"]),
				serverUrl,
			),
			channel: pick(
				build["hitchquill.updates.channel"],
				["stable", "beta", "nightly"] as const,
				"stable",
			),
			trustedKeys: Array.isArray(build["hitchquill.updates.trustedKeys"])
				? (build["hitchquill.updates.trustedKeys"] as unknown[])
				: [],
		},
		fakeProvider: env.HITCHQUILL_PROVIDER === "fake",
	};
}

/**
 * The account part of a daemon's environment: the server, the provider and
 * how it signs in. No secrets: keys and tokens reach a daemon through its
 * credential pipe or at runtime (artifact/configure, databricks/setRefreshToken).
 */
export function daemonAccountEnv(
	config: AccountConfig,
	build: BuildConfig,
): Record<string, string> {
	const { provider } = config;
	const text = (key: string, fallback = "") =>
		typeof build[key] === "string" ? (build[key] as string) : fallback;
	return {
		HITCHQUILL_ARTIFACT_SERVER_URL: config.serverUrl || "http://localhost:4310",
		// No server: the daemon offers nothing that needs one and sends nothing.
		HITCHQUILL_LOCAL_ONLY: config.serverUrl ? "" : "1",
		HITCHQUILL_PROVIDER: config.fakeProvider ? "fake" : provider.kind,
		HITCHQUILL_LOCAL_SERVER: provider.localServer,
		HITCHQUILL_LOCAL_ALLOW_EXTERNAL: String(provider.allowExternal),
		HITCHQUILL_OPENAI_BASE_URL: provider.baseUrl,
		DATABRICKS_HOST: provider.databricksHost,
		DATABRICKS_CONFIG_PROFILE: provider.databricksCliProfile,
		DATABRICKS_API_MODE: text(
			"hitchquill.provider.databricksApiSurface",
			"serving-endpoints",
		),
		DATABRICKS_CLIENT_ID: text("hitchquill.provider.databricksClientId"),
		HITCHQUILL_DATABRICKS_ENDPOINT_PREFIX: text(
			"hitchquill.provider.databricksEndpointPrefix",
			"databricks-",
		),
		HITCHQUILL_DATABRICKS_ENDPOINT_TASK: text(
			"hitchquill.provider.databricksEndpointTask",
			"llm/v1/chat",
		),
		HITCHQUILL_DATABRICKS_ENDPOINT_TAG_KEY: text(
			"hitchquill.provider.databricksEndpointTagKey",
		),
		HITCHQUILL_DATABRICKS_ENDPOINT_TAG_VALUE: text(
			"hitchquill.provider.databricksEndpointTagValue",
		),
		...autoModelEnv(build),
		// Chats use the app as the person does (host/app-actions.ts).
		HITCHQUILL_APP_ACTIONS: "on",
	};
}

/** How Auto picks a model, from the build's settings. The composer's Auto
 * sends no model, so without this the daemon took the first endpoint by name,
 * which may not answer at all. */
export function autoModelEnv(build: BuildConfig): Record<string, string> {
	const preferences = build["hitchquill.autoModel.preferences"];
	const strategy = build["hitchquill.autoModel.strategy"];
	return {
		HITCHQUILL_MODEL_SELECTION: "auto",
		...(preferences && typeof preferences === "object"
			? { HITCHQUILL_AUTO_MODEL_PREFERENCES_JSON: JSON.stringify(preferences) }
			: {}),
		...(strategy === "economy" ||
		strategy === "weighted" ||
		strategy === "chain"
			? { HITCHQUILL_AUTO_MODEL_STRATEGY: strategy }
			: {}),
	};
}

/** The provider profile `provider/test` checks, with the secrets it needs.
 * Built only in the main process and sent only to the local daemon. */
export function providerProfile(
	config: AccountConfig,
	secrets: { apiKey?: string; databricksRefreshToken?: string },
): ProviderProfile {
	const { provider } = config;
	const apiKeyAuth = secrets.apiKey
		? ({
				type: "api-key",
				apiKey: secrets.apiKey,
				header: "Authorization",
				scheme: "Bearer",
			} as const)
		: ({ type: "none" } as const);
	if (provider.kind === "local")
		return {
			kind: "local",
			id: "hitchquill-app-local",
			server: provider.localServer,
			baseUrl: provider.baseUrl,
			allowExternal: provider.allowExternal,
			auth: apiKeyAuth,
		};
	if (provider.kind === "openai-compatible")
		return {
			kind: "openai-compatible",
			id: "hitchquill-app",
			baseUrl: provider.baseUrl,
			auth: apiKeyAuth,
		};
	if (!provider.databricksHost)
		throw new Error("Set the Databricks workspace URL before connecting");
	const base = {
		kind: "databricks" as const,
		id: "databricks",
		workspaceUrl: provider.databricksHost,
		apiMode: "serving-endpoints" as const,
	};
	if (provider.databricksAuth === "cli")
		return {
			...base,
			auth: { type: "databricks-cli", profile: provider.databricksCliProfile },
		} as ProviderProfile;
	if (provider.databricksAuth === "pat") {
		if (!secrets.apiKey)
			throw new Error(
				"Set a Databricks personal access token before connecting",
			);
		return {
			...base,
			auth: { type: "databricks-pat", token: secrets.apiKey },
		} as ProviderProfile;
	}
	if (!secrets.databricksRefreshToken)
		throw new Error("Sign in with Databricks before connecting");
	return {
		...base,
		auth: {
			type: "databricks-oauth-user",
			clientId: "databricks-cli",
			refreshToken: secrets.databricksRefreshToken,
		},
	} as ProviderProfile;
}

/** Names never written for the CLI, whatever the daemon setup holds. */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL/;
/** The app answers these tools; the CLI has no app to answer them. */
const APP_ONLY = /^HITCHQUILL_APP_/;

/** Writes the daemon setup for the hqai CLI (hitchquill-cli app-env.ts):
 * only HITCHQUILL_ and DATABRICKS_ names, none that looks like a secret, and
 * only when it changed. Never throws. */
export function writeCliEnv(path: string, env: Record<string, string>): void {
	const kept: Record<string, string> = {};
	for (const [key, value] of Object.entries(env))
		if (
			/^(HITCHQUILL_|DATABRICKS_)/.test(key) &&
			!SECRET_NAME.test(key) &&
			!APP_ONLY.test(key)
		)
			kept[key] = value;
	const text = `${JSON.stringify(kept, null, "\t")}\n`;
	try {
		if (readFileSync(path, "utf8") === text) return;
	} catch {
		// Not written yet.
	}
	try {
		mkdirSync(dirname(path), { recursive: true });
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(temporary, text, { mode: 0o600 });
		renameSync(temporary, path);
	} catch {
		// The CLI then starts from its own defaults.
	}
}
