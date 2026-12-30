#!/usr/bin/env node
import "./legacy-boot.js";
import { createReadStream, readFileSync, watchFile } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelEvaluation } from "@hitchquill/core";
import {
	AUTO_CATEGORY_LIMIT,
	AutoCategory,
	AutoModelPreferences,
	type AutoModelPreferences as AutoModelPreferencesType,
	defaultAutoModelPreferences,
	defaultSubagentModelPolicy,
	type ProviderProfile,
	ReasoningEffortModel,
	type ReasoningEffortModel as ReasoningEffortModelType,
	SubagentModelPolicy,
	type SubagentModelPolicy as SubagentModelPolicyType,
} from "@hitchquill/protocol";
import { persistCacheStateIn } from "./cache-state-persist.js";
import { marketplacesFromEnv } from "./marketplace.js";
import { DeterministicFakeProvider } from "./provider.js";
import { type AgentServerOptions, serveStdio } from "./server.js";
import { serveSocket } from "./supervisor.js";

/** Fills `patterns` (in place, so a server holding the array sees the change)
 * with one pattern per secret value listed in a JSON file of strings. Values
 * under 4 characters are skipped: masking "1" would mask half of everything.
 * A missing or damaged file leaves what was there. */
export function loadRedactionValues(
	file: string,
	patterns: Array<string | RegExp>,
	read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): void {
	try {
		const values: unknown = JSON.parse(read(file));
		if (!Array.isArray(values)) return;
		const next = values
			.filter((value): value is string => typeof value === "string")
			.filter((value) => value.length >= 4)
			// Longest first, so a value that contains another is masked whole.
			.sort((left, right) => right.length - left.length)
			.map(
				(value) =>
					new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"),
			);
		patterns.length = 0;
		patterns.push(...next);
	} catch {
		// Keep the last good list.
	}
}

/** The values a cloud task's pod was given as secrets or sign-in tokens, to be
 * hidden from everything sent on to the model and from the audit trail. The
 * worker rewrites the file when a token is renewed, and the list follows. */
export function liveRedactions(
	file: string | undefined,
): Array<string | RegExp> {
	const patterns: Array<string | RegExp> = [];
	if (!file) return patterns;
	loadRedactionValues(file, patterns);
	watchFile(file, { interval: 5_000, persistent: false }, () =>
		loadRedactionValues(file, patterns),
	);
	return patterns;
}

export function providerFromEnv(
	env: NodeJS.ProcessEnv = process.env,
): ProviderProfile | DeterministicFakeProvider {
	if (env.HITCHQUILL_PROVIDER === "fake")
		return new DeterministicFakeProvider();
	const limitOverrides = {
		...(Number(env.HITCHQUILL_MODEL_CONTEXT_WINDOW) > 0
			? { manualContextWindow: Number(env.HITCHQUILL_MODEL_CONTEXT_WINDOW) }
			: {}),
		...(Number(env.HITCHQUILL_MODEL_OUTPUT_LIMIT) > 0
			? { manualOutputLimit: Number(env.HITCHQUILL_MODEL_OUTPUT_LIMIT) }
			: {}),
	};
	if (env.HITCHQUILL_PROVIDER === "databricks") {
		const workspaceUrl = env.DATABRICKS_HOST;
		if (!workspaceUrl) {
			throw new Error(
				"DATABRICKS_HOST is required for the Databricks provider",
			);
		}
		const auth = env.HITCHQUILL_DATABRICKS_TOKEN_FILE
			? ({
					type: "databricks-token-file",
					path: env.HITCHQUILL_DATABRICKS_TOKEN_FILE,
				} as const)
			: env.DATABRICKS_TOKEN
				? ({ type: "databricks-pat", token: env.DATABRICKS_TOKEN } as const)
				: env.DATABRICKS_REFRESH_TOKEN
					? ({
							type: "databricks-oauth-user",
							clientId: env.DATABRICKS_OAUTH_USER_CLIENT_ID ?? "databricks-cli",
							refreshToken: env.DATABRICKS_REFRESH_TOKEN,
						} as const)
					: env.DATABRICKS_CLIENT_ID && env.DATABRICKS_CLIENT_SECRET
						? ({
								type: "databricks-oauth-m2m",
								clientId: env.DATABRICKS_CLIENT_ID,
								clientSecret: env.DATABRICKS_CLIENT_SECRET,
								scope: env.DATABRICKS_OAUTH_SCOPE ?? "all-apis",
							} as const)
						: env.DATABRICKS_CONFIG_PROFILE
							? ({
									type: "databricks-cli",
									profile: env.DATABRICKS_CONFIG_PROFILE,
								} as const)
							: undefined;
		if (!auth) {
			throw new Error(
				"Set DATABRICKS_CONFIG_PROFILE, DATABRICKS_TOKEN, DATABRICKS_REFRESH_TOKEN, or DATABRICKS_CLIENT_ID and DATABRICKS_CLIENT_SECRET",
			);
		}
		return {
			kind: "databricks",
			id: env.HITCHQUILL_PROVIDER_PROFILE ?? "databricks",
			workspaceUrl,
			reasoningEffortModels: parseReasoningEffortModels(
				env.HITCHQUILL_DATABRICKS_REASONING_EFFORT_MODELS_JSON,
			),
			...(env.DATABRICKS_OPENAI_BASE_URL
				? { baseUrl: env.DATABRICKS_OPENAI_BASE_URL }
				: {}),
			apiMode:
				env.DATABRICKS_API_MODE === "unity-ai-gateway"
					? "unity-ai-gateway"
					: "serving-endpoints",
			endpointNamePrefix:
				env.HITCHQUILL_DATABRICKS_ENDPOINT_PREFIX === undefined
					? "databricks-"
					: env.HITCHQUILL_DATABRICKS_ENDPOINT_PREFIX || undefined,
			endpointTask:
				env.HITCHQUILL_DATABRICKS_ENDPOINT_TASK === undefined
					? "llm/v1/chat"
					: env.HITCHQUILL_DATABRICKS_ENDPOINT_TASK || undefined,
			endpointTagKey: env.HITCHQUILL_DATABRICKS_ENDPOINT_TAG_KEY || undefined,
			endpointTagValue:
				env.HITCHQUILL_DATABRICKS_ENDPOINT_TAG_VALUE || undefined,
			onlyReadyEndpoints:
				env.HITCHQUILL_DATABRICKS_ONLY_READY_ENDPOINTS !== "false",
			defaultModel: env.HITCHQUILL_MODEL,
			...limitOverrides,
			auth,
		};
	}
	if (!env.HITCHQUILL_PROVIDER || env.HITCHQUILL_PROVIDER === "local") {
		const server =
			env.HITCHQUILL_LOCAL_SERVER === "lm-studio" ||
			env.HITCHQUILL_LOCAL_SERVER === "vllm" ||
			env.HITCHQUILL_LOCAL_SERVER === "llama-cpp" ||
			env.HITCHQUILL_LOCAL_SERVER === "openai-compatible"
				? env.HITCHQUILL_LOCAL_SERVER
				: ("ollama" as const);
		return {
			kind: "local",
			id: env.HITCHQUILL_PROVIDER_PROFILE ?? `local-${server}`,
			server,
			baseUrl:
				env.HITCHQUILL_OPENAI_BASE_URL ??
				{
					ollama: "http://127.0.0.1:11434/v1",
					"lm-studio": "http://127.0.0.1:1234/v1",
					vllm: "http://127.0.0.1:8000/v1",
					"llama-cpp": "http://127.0.0.1:8080/v1",
					"openai-compatible": "http://127.0.0.1:8000/v1",
				}[server],
			defaultModel: env.HITCHQUILL_MODEL,
			...limitOverrides,
			allowExternal: env.HITCHQUILL_LOCAL_ALLOW_EXTERNAL === "true",
			auth: env.HITCHQUILL_OPENAI_API_KEY
				? {
						type: "api-key",
						apiKey: env.HITCHQUILL_OPENAI_API_KEY,
						header: "Authorization",
						scheme: "Bearer",
					}
				: { type: "none" },
		};
	}
	return {
		kind: "openai-compatible",
		id: env.HITCHQUILL_PROVIDER_PROFILE ?? "openai-compatible",
		baseUrl: env.HITCHQUILL_OPENAI_BASE_URL ?? "http://127.0.0.1:11434/v1",
		defaultModel: env.HITCHQUILL_MODEL ?? "qwen2.5-coder",
		...limitOverrides,
		auth: env.HITCHQUILL_OPENAI_API_KEY
			? {
					type: "api-key",
					apiKey: env.HITCHQUILL_OPENAI_API_KEY,
					header: "Authorization",
					scheme: "Bearer",
				}
			: { type: "none" },
	};
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
	const bootstrap = await readCredentialBootstrap(process.env);
	const env = applyCredentialBootstrap(process.env, bootstrap);
	// What the prompt cache depends on survives a restart (off: HITCHQUILL_CACHE_STATE=off).
	if (env.HITCHQUILL_CACHE_STATE !== "off")
		persistCacheStateIn(join(homedir(), ".hitchquill", "cache-state"));
	const options: AgentServerOptions = {
		modelControlsPath: join(homedir(), ".hitchquill", "model-controls.json"),
		// Plugin marketplaces come from HITCHQUILL_MARKETPLACES (a JSON list).
		...(marketplacesFromEnv(env.HITCHQUILL_MARKETPLACES).length
			? {
					marketplaces: {
						sources: marketplacesFromEnv(env.HITCHQUILL_MARKETPLACES),
					},
				}
			: {}),
		artifacts: {
			usageReporting: env.HITCHQUILL_USAGE_REPORTING !== "off",
			serverUrl: env.HITCHQUILL_ARTIFACT_SERVER_URL?.trim() || undefined,
			token:
				bootstrap?.artifactServerToken ??
				(env.HITCHQUILL_ARTIFACT_SERVER_TOKEN?.trim() || undefined),
		},
		...(env.HITCHQUILL_GITLAB_URL &&
		env.HITCHQUILL_GITLAB_PROJECT_ID &&
		env.HITCHQUILL_GITLAB_TOKEN
			? {
					gitlab: {
						baseUrl: env.HITCHQUILL_GITLAB_URL,
						projectId: env.HITCHQUILL_GITLAB_PROJECT_ID,
						token: env.HITCHQUILL_GITLAB_TOKEN,
					},
				}
			: {}),
		commandPolicy:
			env.HITCHQUILL_COMMAND_POLICY === "sandbox" ||
			env.HITCHQUILL_COMMAND_POLICY === "always-run"
				? env.HITCHQUILL_COMMAND_POLICY
				: ("always-ask" as const),
		unattendedPower: {
			enabled: env.HITCHQUILL_UNATTENDED_ENABLED === "true",
			acPowerOnly: env.HITCHQUILL_UNATTENDED_AC_ONLY !== "false",
			maxDurationMs: Math.max(
				60_000,
				Number(env.HITCHQUILL_UNATTENDED_MAX_MS ?? 60 * 60_000),
			),
		},
		mcpSecrets: parseSecretMap(env.HITCHQUILL_MCP_SECRETS_JSON),
		mcpOAuthTokens: parseSecretMap(env.HITCHQUILL_MCP_OAUTH_TOKENS_JSON),
		harnesses: {
			credentials: parseSecretMap(env.HITCHQUILL_HARNESS_CREDENTIALS_JSON),
			defaultHarnessId: env.HITCHQUILL_DEFAULT_HARNESS?.trim() || "native",
			opencode: {
				command: env.HITCHQUILL_OPENCODE_COMMAND?.trim() || "opencode",
				model: env.HITCHQUILL_OPENCODE_MODEL?.trim() || undefined,
				agent: env.HITCHQUILL_OPENCODE_AGENT?.trim() || undefined,
				variant: env.HITCHQUILL_OPENCODE_VARIANT?.trim() || undefined,
			},
		},
		routing: {
			evaluations: parseEvaluations(env.HITCHQUILL_MODEL_EVALUATIONS_JSON),
			autoMode: {
				// Auto unless the person picked a model: with neither, the first
				// endpoint by name was used, which may not answer at all.
				enabled:
					env.HITCHQUILL_MODEL_SELECTION === "auto" ||
					(env.HITCHQUILL_MODEL_SELECTION === undefined &&
						!env.HITCHQUILL_MODEL?.trim()),
				strategy:
					env.HITCHQUILL_AUTO_MODEL_STRATEGY === "economy"
						? "economy"
						: env.HITCHQUILL_AUTO_MODEL_STRATEGY === "chain"
							? "chain"
							: "weighted",
				priceHints: parsePriceHints(env.HITCHQUILL_AUTO_MODEL_PRICE_HINTS_JSON),
				priceWarehouseId: env.HITCHQUILL_AUTO_MODEL_PRICE_WAREHOUSE_ID?.trim(),
				preferences: parseAutoModelPreferences(
					env.HITCHQUILL_AUTO_MODEL_PREFERENCES_JSON,
				),
				sortWithModel: env.HITCHQUILL_AUTO_SORT_WITH_MODEL === "true",
				classifierModel: env.HITCHQUILL_AUTO_CLASSIFIER_MODEL?.trim() ?? "",
				categories: parseAutoCategories(env.HITCHQUILL_AUTO_CATEGORIES_JSON),
				descriptions: parseJsonRecord(env.HITCHQUILL_AUTO_DESCRIPTIONS_JSON),
			},
			allowedResidencies: (
				env.HITCHQUILL_ALLOWED_MODEL_RESIDENCIES ?? "any,local"
			)
				.split(",")
				.map((value) => value.trim())
				.filter(Boolean),
			maxCostPerMillionTokens: Number(
				env.HITCHQUILL_MAX_MODEL_COST_PER_MILLION ?? "Infinity",
			),
		},
		subagents: {
			modelPolicy: parseSubagentModelPolicy(
				env.HITCHQUILL_SUBAGENT_MODEL_POLICY_JSON,
				env.HITCHQUILL_SUBAGENT_MODEL,
			),
		},
		sessionStore: {
			path: env.HITCHQUILL_SESSION_STORE,
			// Chat history stays on this computer and is saved as plain JSON, so
			// nothing depends on a key held in the OS credential store. A key, when
			// one exists, only opens history an earlier version encrypted.
			encryptionKey:
				bootstrap?.sessionEncryptionKey ??
				env.HITCHQUILL_SESSION_ENCRYPTION_KEY,
			encryptWrites: false,
			installationId:
				bootstrap?.installationId ?? env.HITCHQUILL_INSTALLATION_ID,
			workspaceId: env.HITCHQUILL_WORKSPACE_ID,
			retentionDays: env.HITCHQUILL_SESSION_RETENTION_DAYS
				? Number(env.HITCHQUILL_SESSION_RETENTION_DAYS)
				: undefined,
		},
	};
	const provider = providerFromEnv(env);
	scrubInheritedSecrets();
	// A cloud task's secrets and sign-in tokens: hidden wherever they turn up in
	// what is sent to the model.
	if (env.HITCHQUILL_REDACT_VALUES_FILE)
		options.context = {
			...options.context,
			secretPatterns: liveRedactions(env.HITCHQUILL_REDACT_VALUES_FILE),
		};
	const registryIndex = argv.indexOf("--registry");
	if (registryIndex >= 0) {
		const registryPath = argv[registryIndex + 1];
		if (!registryPath) throw new Error("--registry requires a path");
		await serveSocket(provider, registryPath, options);
		return;
	}
	serveStdio(provider, options);
}

function parsePriceHints(value: string | undefined): Record<string, number> {
	if (!value) return {};
	const parsed: unknown = JSON.parse(value);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error("invalid auto model price hints");
	const result: Record<string, number> = {};
	for (const [pattern, price] of Object.entries(parsed)) {
		if (
			!pattern.trim() ||
			typeof price !== "number" ||
			!Number.isFinite(price) ||
			price < 0
		)
			throw new Error("invalid auto model price hint");
		result[pattern] = price;
	}
	return result;
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
	// The command line starts one daemon per workspace. Without a file shared
	// between them, every new daemon repeats the model capability checks (about
	// 18 s before the first run on GPT-6.1 Sol, whose endpoint name is not on
	// the built-in list). The app sets its own path; this is the default.
	process.env.HITCHQUILL_PROVIDER_CAPABILITY_CACHE ||= join(
		homedir(),
		".hitchquill",
		"provider-capabilities-v1.json",
	);
	void main().catch((error) => {
		process.stderr.write(
			`hitchquill-agent: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 1;
	});
}

function parseSecretMap(value: string | undefined): Record<string, string> {
	if (!value) return {};
	const parsed: unknown = JSON.parse(value);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("MCP secret maps must be JSON objects");
	}
	const entries = Object.entries(parsed);
	if (entries.some(([, item]) => typeof item !== "string")) {
		throw new Error("MCP secret map values must be strings");
	}
	return Object.fromEntries(entries) as Record<string, string>;
}

export type CredentialBootstrap = {
	/** Only opens history an earlier version encrypted; there may be none. */
	sessionEncryptionKey?: string;
	installationId: string;
	providerApiKey?: string;
	oauthClientSecret?: string;
	databricksRefreshToken?: string;
	gitlabToken?: string;
	/** Artifact-scoped HitchQuill client token from `artifact/credentialUpdated`. */
	artifactServerToken?: string;
};

export async function readCredentialBootstrap(
	env: NodeJS.ProcessEnv,
): Promise<CredentialBootstrap | undefined> {
	if (!env.HITCHQUILL_CREDENTIAL_FD) return undefined;
	const fd = Number(env.HITCHQUILL_CREDENTIAL_FD);
	if (!Number.isInteger(fd) || fd < 3) {
		throw new Error(
			"HITCHQUILL_CREDENTIAL_FD must identify a private inherited pipe",
		);
	}
	const stream = createReadStream("", { fd, autoClose: true });
	let encoded = "";
	for await (const chunk of stream) {
		encoded += chunk.toString("utf8");
		if (Buffer.byteLength(encoded, "utf8") > 65_536) {
			stream.destroy();
			throw new Error("credential bootstrap exceeds 64 KiB");
		}
	}
	const parsed: unknown = JSON.parse(encoded);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("credential bootstrap must be an object");
	}
	const value = parsed as Record<string, unknown>;
	if (
		(value.sessionEncryptionKey !== undefined &&
			typeof value.sessionEncryptionKey !== "string") ||
		typeof value.installationId !== "string" ||
		(value.providerApiKey !== undefined &&
			typeof value.providerApiKey !== "string") ||
		(value.oauthClientSecret !== undefined &&
			typeof value.oauthClientSecret !== "string") ||
		(value.databricksRefreshToken !== undefined &&
			typeof value.databricksRefreshToken !== "string") ||
		(value.gitlabToken !== undefined &&
			typeof value.gitlabToken !== "string") ||
		(value.artifactServerToken !== undefined &&
			typeof value.artifactServerToken !== "string")
	) {
		throw new Error("credential bootstrap contains invalid fields");
	}
	return {
		...(value.sessionEncryptionKey
			? { sessionEncryptionKey: value.sessionEncryptionKey as string }
			: {}),
		installationId: value.installationId,
		...(value.providerApiKey
			? { providerApiKey: value.providerApiKey as string }
			: {}),
		...(value.oauthClientSecret
			? { oauthClientSecret: value.oauthClientSecret as string }
			: {}),
		...(value.databricksRefreshToken
			? { databricksRefreshToken: value.databricksRefreshToken as string }
			: {}),
		...(value.gitlabToken ? { gitlabToken: value.gitlabToken as string } : {}),
		...(value.artifactServerToken
			? { artifactServerToken: value.artifactServerToken as string }
			: {}),
	};
}

export function applyCredentialBootstrap(
	source: NodeJS.ProcessEnv,
	bootstrap: CredentialBootstrap | undefined,
): NodeJS.ProcessEnv {
	if (!bootstrap) return source;
	const env = { ...source };
	delete env.HITCHQUILL_CREDENTIAL_FD;
	env.HITCHQUILL_INSTALLATION_ID = bootstrap.installationId;
	if (bootstrap.providerApiKey) {
		if (env.HITCHQUILL_PROVIDER === "databricks") {
			env.DATABRICKS_TOKEN = bootstrap.providerApiKey;
		} else {
			env.HITCHQUILL_OPENAI_API_KEY = bootstrap.providerApiKey;
		}
	}
	if (bootstrap.oauthClientSecret) {
		env.DATABRICKS_CLIENT_SECRET = bootstrap.oauthClientSecret;
	}
	if (bootstrap.databricksRefreshToken) {
		env.DATABRICKS_REFRESH_TOKEN = bootstrap.databricksRefreshToken;
	}
	if (bootstrap.gitlabToken)
		env.HITCHQUILL_GITLAB_TOKEN = bootstrap.gitlabToken;
	return env;
}

function scrubInheritedSecrets(): void {
	for (const name of [
		"HITCHQUILL_OPENAI_API_KEY",
		"HITCHQUILL_SESSION_ENCRYPTION_KEY",
		"HITCHQUILL_INSTALLATION_ID",
		"HITCHQUILL_MCP_SECRETS_JSON",
		"HITCHQUILL_MCP_OAUTH_TOKENS_JSON",
		"HITCHQUILL_API_TOKEN",
		"HITCHQUILL_DATABRICKS_CLIENT_SECRET",
		"DATABRICKS_TOKEN",
		"DATABRICKS_CLIENT_SECRET",
		"DATABRICKS_REFRESH_TOKEN",
		"HITCHQUILL_GITLAB_TOKEN",
		"HITCHQUILL_ARTIFACT_SERVER_TOKEN",
	]) {
		delete process.env[name];
	}
}

function parseEvaluations(value: string | undefined): ModelEvaluation[] {
	if (!value) return [];
	const parsed: unknown = JSON.parse(value);
	if (!Array.isArray(parsed)) {
		throw new Error("HITCHQUILL_MODEL_EVALUATIONS_JSON must be a JSON array");
	}
	return parsed as ModelEvaluation[];
}

/** The user's own categories; anything that is not a valid list is none. */
function parseAutoCategories(value: string | undefined): AutoCategory[] {
	if (!value) return [];
	try {
		const parsed = AutoCategory.array()
			.max(AUTO_CATEGORY_LIMIT)
			.safeParse(JSON.parse(value));
		return parsed.success ? parsed.data : [];
	} catch {
		return [];
	}
}

function stringRecord(value: unknown): Record<string, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return {};
	return Object.fromEntries(
		Object.entries(value).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}

function parseJsonRecord(value: string | undefined): Record<string, string> {
	if (!value) return {};
	try {
		return stringRecord(JSON.parse(value));
	} catch {
		return {};
	}
}

function parseAutoModelPreferences(
	value: string | undefined,
): AutoModelPreferencesType {
	if (!value) return structuredClone(defaultAutoModelPreferences);
	return AutoModelPreferences.parse(JSON.parse(value));
}

function parseReasoningEffortModels(
	value: string | undefined,
): ReasoningEffortModelType[] {
	if (!value) return [];
	const parsed: unknown = JSON.parse(value);
	if (!Array.isArray(parsed)) return [];
	return parsed.map((entry) => ReasoningEffortModel.parse(entry));
}

function parseSubagentModelPolicy(
	value: string | undefined,
	modelOverride: string | undefined,
): SubagentModelPolicyType {
	const policy = value
		? SubagentModelPolicy.parse(JSON.parse(value))
		: structuredClone(defaultSubagentModelPolicy);
	// HITCHQUILL_SUBAGENT_MODEL is the CLI-friendly sibling of HITCHQUILL_MODEL — a
	// plain env var for the common case of pointing every sub-agent at one
	// model, without having to hand-author the full modelPolicy JSON. It only
	// touches the "default" fallback; roles/taskCategories already set in the
	// JSON still win for the cases they cover.
	const model = modelOverride?.trim();
	if (!model) return policy;
	return { ...policy, default: { type: "model", model } };
}
