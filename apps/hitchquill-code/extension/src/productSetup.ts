import { randomUUID } from "node:crypto";
import type { ProviderCapabilitiesResult } from "@hitchquill/protocol";
import * as vscode from "vscode";
import { CredentialKey } from "./credentialBroker";
import {
	showForm,
	showInputBox,
	showModalWarning,
	showQuickPick,
} from "./dialogs";
import { isBusiness } from "./edition";
import { configuredChatModel } from "./modelConfiguration";
import type { DaemonClient, ProviderTestResult } from "./rpc";

const CONFIG_SCHEMA_VERSION = 1;
const EXPORTABLE_SETTINGS = [
	"hitchquill.model",
	"hitchquill.modelSelection",
	"hitchquill.provider.kind",
	"hitchquill.provider.localServer",
	"hitchquill.provider.baseUrl",
	"hitchquill.provider.allowExternal",
	"hitchquill.provider.databricksHost",
	"hitchquill.provider.databricksApiSurface",
	"hitchquill.provider.databricksAuth",
	"hitchquill.provider.databricksCliProfile",
	"hitchquill.provider.databricksClientId",
	"hitchquill.provider.databricksEndpointPrefix",
	"hitchquill.provider.databricksEndpointTask",
	"hitchquill.provider.databricksEndpointTagKey",
	"hitchquill.provider.databricksEndpointTagValue",
	"hitchquill.provider.databricksOnlyReadyEndpoints",
	"hitchquill.provider.manualContextWindow",
	"hitchquill.provider.manualOutputLimit",
	"hitchquill.harness.default",
	"hitchquill.context.strategy",
	"hitchquill.context.maxInputTokens",
	"hitchquill.context.reservedOutputTokens",
	"hitchquill.context.totalAttachmentTokens",
	"hitchquill.context.tokenBudget",
	"hitchquill.context.perItemTokenBudget",
	"hitchquill.context.includeActiveEditor",
	"hitchquill.commandExecutionPolicy",
] as const;

type ExportedConfiguration = {
	schemaVersion: 1;
	exportedAt: string;
	settings: Record<string, unknown>;
};

export function exportableConfiguration(): ExportedConfiguration {
	const settings: Record<string, unknown> = {};
	const configuration = vscode.workspace.getConfiguration();
	for (const key of EXPORTABLE_SETTINGS) {
		const value = configuration.get(key);
		if (value !== undefined) settings[key] = value;
	}
	return {
		schemaVersion: CONFIG_SCHEMA_VERSION,
		exportedAt: new Date().toISOString(),
		settings: Object.fromEntries(
			Object.entries(settings).sort(([left], [right]) =>
				left.localeCompare(right),
			),
		),
	};
}

export function validateImportedConfiguration(
	value: unknown,
): ExportedConfiguration {
	if (!value || typeof value !== "object")
		throw new Error("Configuration must be a JSON object.");
	const document = value as Partial<ExportedConfiguration>;
	if (document.schemaVersion !== CONFIG_SCHEMA_VERSION)
		throw new Error(
			`Unsupported configuration schema ${String(document.schemaVersion)}.`,
		);
	if (!document.settings || typeof document.settings !== "object")
		throw new Error("Configuration is missing its settings object.");
	if (Array.isArray(document.settings))
		throw new Error("Configuration settings must be a JSON object.");
	const allowed = new Set<string>(EXPORTABLE_SETTINGS);
	for (const [key, settingValue] of Object.entries(document.settings)) {
		if (!allowed.has(key)) throw new Error(`Setting is not importable: ${key}`);
		validateSettingValue(key, settingValue);
	}
	return {
		schemaVersion: 1,
		exportedAt:
			typeof document.exportedAt === "string"
				? document.exportedAt
				: new Date(0).toISOString(),
		settings: document.settings,
	};
}

const ENUM_SETTINGS: Record<string, readonly string[]> = {
	"hitchquill.modelSelection": ["manual", "auto"],
	"hitchquill.provider.kind": ["local", "openai-compatible", "databricks"],
	"hitchquill.provider.localServer": [
		"ollama",
		"lm-studio",
		"vllm",
		"llama-cpp",
		"openai-compatible",
	],
	"hitchquill.provider.databricksApiSurface": [
		"serving-endpoints",
		"unity-ai-gateway",
	],
	"hitchquill.provider.databricksAuth": [
		"cli",
		"pat",
		"oauth-m2m",
		"oauth-user",
	],
	"hitchquill.harness.default": ["opencode", "native"],
	"hitchquill.context.strategy": ["auto", "manual", "off"],
	"hitchquill.commandExecutionPolicy": ["always-ask", "sandbox", "always-run"],
};

const BOOLEAN_SETTINGS = new Set([
	"hitchquill.provider.allowExternal",
	"hitchquill.provider.databricksOnlyReadyEndpoints",
	"hitchquill.context.includeActiveEditor",
]);

const INTEGER_SETTINGS: Record<string, readonly [number, number]> = {
	"hitchquill.provider.manualContextWindow": [0, 2_000_000],
	"hitchquill.provider.manualOutputLimit": [0, 1_000_000],
	"hitchquill.context.maxInputTokens": [0, 2_000_000],
	"hitchquill.context.reservedOutputTokens": [0, 1_000_000],
	"hitchquill.context.totalAttachmentTokens": [0, 1_000_000],
	"hitchquill.context.tokenBudget": [1, 1_000_000],
	"hitchquill.context.perItemTokenBudget": [1, 1_000_000],
};

function validateSettingValue(key: string, value: unknown): void {
	const enumValues = ENUM_SETTINGS[key];
	if (enumValues) {
		if (typeof value !== "string" || !enumValues.includes(value))
			throw new Error(`Invalid value for ${key}.`);
		return;
	}
	if (BOOLEAN_SETTINGS.has(key)) {
		if (typeof value !== "boolean")
			throw new Error(`Invalid value for ${key}.`);
		return;
	}
	const integerRange = INTEGER_SETTINGS[key];
	if (integerRange) {
		if (
			typeof value !== "number" ||
			!Number.isInteger(value) ||
			value < integerRange[0] ||
			value > integerRange[1]
		)
			throw new Error(`Invalid value for ${key}.`);
		return;
	}
	if (typeof value !== "string" || value.length > 4096)
		throw new Error(`Invalid value for ${key}.`);
	if (key === "hitchquill.model" && !value.trim())
		throw new Error("hitchquill.model cannot be empty.");
	if (key === "hitchquill.provider.baseUrl" && !isSecureProviderUrl(value))
		throw new Error(
			"Provider base URLs must use HTTPS or a loopback HTTP host.",
		);
	if (key === "hitchquill.provider.databricksHost" && value) {
		const url = parseHttpUrl(value);
		if (!url || url.protocol !== "https:")
			throw new Error("Databricks workspace URLs must use HTTPS.");
	}
}

export async function openGuidedSettings(): Promise<void> {
	// Business users get a short menu in plain words: their model, provider and
	// configuration files are managed for them.
	if (isBusiness()) {
		const pick = await showQuickPick(
			[
				{
					label: "Check the connection",
					command: "hitchquill.providerHealth",
					detail:
						"See whether HitchQuill can reach its service, and what to do if not",
				},
				{
					label: "Actions you've approved",
					command: "hitchquill.inspectCommandPolicy",
					detail: "Review or take back approvals you gave HitchQuill earlier",
				},
			],
			{
				title: "Settings",
				placeHolder: "What would you like to look at?",
			},
		);
		if (pick) await vscode.commands.executeCommand(pick.command);
		return;
	}
	const choice = await showQuickPick(
		[
			{
				label: "$(plug) Provider setup",
				command: "hitchquill.setupProvider",
				detail:
					"Provider, credentials, model, privacy disclosure, and connection test",
			},
			{
				label: "$(pulse) Provider health",
				command: "hitchquill.providerHealth",
				detail: "Capabilities, limits, latency, health, and remediation",
			},
			{
				label: "$(symbol-enum) Select model",
				command: "hitchquill.selectModel",
				detail: "Only compatible discovered models are selectable",
			},
			{
				label: "$(shield) Permission allowlist",
				command: "hitchquill.inspectCommandPolicy",
				detail: "Review or revoke scoped workspace grants",
			},
			{
				label: "$(export) Export non-secret configuration",
				command: "hitchquill.exportConfiguration",
				detail: "Credentials and recovery keys are never exported",
			},
			{
				label: "$(import) Import non-secret configuration",
				command: "hitchquill.importConfiguration",
				detail: "Validate and preview changes before applying",
			},
			{
				label: "$(settings-gear) Advanced and diagnostics",
				command: "hitchquill.openAdvancedSettings",
				detail:
					"Raw settings remain available for expert and managed deployments",
			},
		],
		{
			title: "HitchQuill settings",
			placeHolder: "Everyday setup and safety controls",
		},
	);
	if (choice) await vscode.commands.executeCommand(choice.command);
}

export async function exportConfiguration(): Promise<void> {
	const uri = await vscode.window.showSaveDialog({
		title: "Export HitchQuill non-secret configuration",
		defaultUri: vscode.Uri.joinPath(
			vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file("."),
			"hitchquill-settings.json",
		),
		filters: { JSON: ["json"] },
	});
	if (!uri) return;
	const content = `${JSON.stringify(exportableConfiguration(), null, 2)}\n`;
	await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
	void vscode.window.showInformationMessage(
		"Exported HitchQuill settings without credentials, tokens, recovery keys, or conversation data.",
	);
}

export async function importConfiguration(): Promise<void> {
	const selection = await vscode.window.showOpenDialog({
		title: "Import HitchQuill non-secret configuration",
		canSelectMany: false,
		filters: { JSON: ["json"] },
	});
	const uri = selection?.[0];
	if (!uri) return;
	const parsed = validateImportedConfiguration(
		JSON.parse(
			Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8"),
		),
	);
	const configuration = vscode.workspace.getConfiguration();
	const changes = Object.entries(parsed.settings).filter(
		([key, value]) =>
			JSON.stringify(configuration.get(key)) !== JSON.stringify(value),
	);
	if (changes.length === 0) {
		void vscode.window.showInformationMessage(
			"The imported HitchQuill configuration already matches this workspace.",
		);
		return;
	}
	const preview = changes
		.map(
			([key, value]) =>
				`${key}: ${JSON.stringify(configuration.get(key))} → ${JSON.stringify(value)}`,
		)
		.join("\n");
	const decision = await showModalWarning(
		`Apply ${changes.length} validated non-secret setting change(s) to this workspace?\n\n${preview}`,
		{ modal: true },
		"Apply Import",
	);
	if (decision !== "Apply Import") return;
	const originals = changes.map(
		([key]) => [key, configuration.inspect(key)?.workspaceValue] as const,
	);
	try {
		for (const [key, value] of changes)
			await configuration.update(
				key,
				value,
				vscode.ConfigurationTarget.Workspace,
			);
	} catch (error) {
		for (const [key, value] of originals)
			await configuration.update(
				key,
				value,
				vscode.ConfigurationTarget.Workspace,
			);
		throw error;
	}
	void vscode.window.showInformationMessage(
		`Imported ${changes.length} HitchQuill setting(s). Credentials were not changed.`,
	);
}

export async function runProviderSetup(
	context: vscode.ExtensionContext,
	daemon: DaemonClient,
): Promise<void> {
	const selected = await showQuickPick(
		[
			{
				label: "Local model server",
				providerKind: "local",
				detail:
					"Ollama, LM Studio, vLLM, llama.cpp, or another loopback server · code stays local",
			},
			{
				label: "OpenAI-compatible endpoint",
				providerKind: "openai-compatible",
				detail:
					"A hosted or self-managed compatible API · selected context is sent to that endpoint",
			},
			{
				label: "Databricks",
				providerKind: "databricks",
				detail:
					"Your workspace serving endpoint · selected context is sent to that workspace",
			},
			{
				label: "Custom harness",
				providerKind: "harness",
				detail:
					"Configure an installed harness, then validate its selected provider",
			},
		],
		{
			title: "Set up HitchQuill",
			placeHolder:
				"Choose where prompts and selected context will be processed",
		},
	);
	if (!selected) return;
	if (selected.providerKind === "local") {
		await vscode.commands.executeCommand("hitchquill.configureLocalProvider");
	} else if (selected.providerKind === "openai-compatible") {
		if (!(await configureOpenAICompatible(daemon))) return;
	} else if (selected.providerKind === "databricks") {
		if (!(await configureDatabricks(daemon))) return;
	} else {
		await vscode.commands.executeCommand("hitchquill.manageHarnesses");
	}
	await daemon.restart();
	const test = await daemon.testProvider();
	if (!test.ok) {
		await showProviderFailure(test);
		return;
	}
	await vscode.commands.executeCommand("hitchquill.selectModel");
	const capabilities = await daemon.getProviderCapabilities(
		true,
		configuredChatModel(),
	);
	if (!capabilities.capabilities.chat || !capabilities.capabilities.streaming) {
		throw new Error(
			"The selected provider/model cannot complete a streaming chat prompt.",
		);
	}
	const answer = await runHarmlessPrompt(daemon);
	await context.globalState.update("hitchquill.providerSetup.v1", {
		completedAt: new Date().toISOString(),
		providerKind: selected.providerKind,
		model: capabilities.selectedModel,
	});
	const next = await vscode.window.showInformationMessage(
		`Provider ready. Harmless prompt completed${answer ? `: ${answer.slice(0, 80)}` : "."}`,
		"Open HitchQuill",
		"View sample tasks",
	);
	if (next === "Open HitchQuill")
		await vscode.commands.executeCommand("hitchquill.focus");
	if (next === "View sample tasks")
		await vscode.commands.executeCommand("hitchquill.newChat");
}

export async function showProviderHealth(daemon: DaemonClient): Promise<void> {
	const startedAt = Date.now();
	const [test, capabilities, models] = await Promise.all([
		daemon.testProvider(),
		daemon.getProviderCapabilities(true, configuredChatModel()),
		daemon.listModels(),
	]);
	const model = models.find((item) => item.id === capabilities.selectedModel);
	const harness = vscode.workspace
		.getConfiguration("hitchquill.harness")
		.get("default", "native");
	const choice = await showQuickPick(
		[
			{
				label: `${healthIcon(capabilities.health)} ${capabilities.health}`,
				detail:
					capabilities.issues.map((issue) => issue.message).join(" · ") ||
					test.message,
			},
			{
				label: `Provider: ${capabilities.providerKind}`,
				detail: `Profile ${capabilities.profileId} · harness ${harness} · checked ${capabilities.source}`,
			},
			{
				label: `Model: ${capabilities.selectedModel ?? "none"}`,
				detail: `Context ${formatTokens(model?.contextWindow)} · output ${formatTokens(model?.outputLimit)}`,
			},
			{ label: "Capabilities", detail: capabilitySummary(capabilities) },
			{
				label: `Latency: ${test.latencyMs || Date.now() - startedAt} ms`,
				detail: "Latest credential, discovery, and inference health check",
			},
			{ label: "$(refresh) Refresh", action: "refresh" },
			{ label: "$(tools) Configure provider", action: "configure" },
			{ label: "$(symbol-enum) Select model", action: "model" },
		],
		{
			title: "HitchQuill provider health",
			placeHolder: "Health details and remediation",
		},
	);
	if (choice?.action === "refresh") return showProviderHealth(daemon);
	if (choice?.action === "configure")
		await vscode.commands.executeCommand("hitchquill.setupProvider");
	if (choice?.action === "model")
		await vscode.commands.executeCommand("hitchquill.selectModel");
}

async function configureOpenAICompatible(
	daemon: DaemonClient,
): Promise<boolean> {
	const baseUrl = await promptHttpUrl(
		"OpenAI-compatible base URL",
		"https://api.openai.com/v1",
	);
	if (!baseUrl) return false;
	const acknowledged = await showModalWarning(
		`Prompts, explicitly selected repository context, images, and tool results will be sent to ${new URL(baseUrl).origin}. HitchQuill telemetry does not capture prompt or source content by default.`,
		{ modal: true },
		"I understand",
	);
	if (acknowledged !== "I understand") return false;
	const apiKey = await showInputBox({
		title: "API key (leave blank if the endpoint needs none)",
		password: true,
		ignoreFocusOut: true,
	});
	if (apiKey === undefined) return false;
	if (apiKey)
		await daemon.setCredential(CredentialKey.providerApiKey, apiKey, false);
	else await daemon.clearCredential(CredentialKey.providerApiKey, false);
	const provider = vscode.workspace.getConfiguration("hitchquill.provider");
	await provider.update(
		"kind",
		"openai-compatible",
		vscode.ConfigurationTarget.Workspace,
	);
	await provider.update(
		"baseUrl",
		baseUrl.replace(/\/+$/, ""),
		vscode.ConfigurationTarget.Workspace,
	);
	return true;
}

async function configureDatabricks(daemon: DaemonClient): Promise<boolean> {
	const form = await showForm({
		title: "Connect Databricks",
		prompt:
			"HitchQuill sends your prompts to a model serving endpoint in this workspace.",
		accept: "Continue",
		fields: [
			{
				id: "host",
				label: "Workspace URL",
				hint: "For example https://your-workspace.cloud.databricks.com",
				type: "text",
				value: "https://your-workspace.cloud.databricks.com",
			},
			{
				id: "auth",
				label: "How to sign in",
				type: "select",
				value: "oauth-user",
				options: [
					{ value: "oauth-user", label: "Browser sign-in (recommended)" },
					{ value: "cli", label: "Databricks CLI profile" },
					{ value: "pat", label: "Personal access token" },
				],
			},
			{
				id: "token",
				label: "Personal access token",
				hint: "Stored in the operating system's credential store.",
				type: "password",
				showWhen: { field: "auth", equals: "pat" },
			},
		],
		validate: (values) =>
			isSecureProviderUrl(values.host ?? "")
				? undefined
				: { host: "Use HTTPS, or HTTP only for a loopback host." },
	});
	if (!form) return false;
	const host = form.host.trim();
	const acknowledged = await showModalWarning(
		`Prompts, explicitly selected repository context, images, and tool results will be sent to ${new URL(host).origin} and the selected serving endpoint.`,
		{ modal: true },
		"I understand",
	);
	if (acknowledged !== "I understand") return false;
	const auth = { value: form.auth };
	const token = form.auth === "pat" ? form.token?.trim() : undefined;
	if (token)
		await daemon.setCredential(CredentialKey.providerApiKey, token, false);
	else await daemon.clearCredential(CredentialKey.providerApiKey, false);
	const provider = vscode.workspace.getConfiguration("hitchquill.provider");
	await provider.update(
		"kind",
		"databricks",
		vscode.ConfigurationTarget.Workspace,
	);
	await provider.update(
		"databricksHost",
		host.replace(/\/+$/, ""),
		vscode.ConfigurationTarget.Workspace,
	);
	await provider.update(
		"databricksAuth",
		auth.value,
		vscode.ConfigurationTarget.Workspace,
	);
	if (auth.value === "oauth-user")
		await vscode.commands.executeCommand("hitchquill.signInWithDatabricks");
	return true;
}

async function runHarmlessPrompt(daemon: DaemonClient): Promise<string> {
	const sessionId = `setup-check-${randomUUID()}`;
	let response = "";
	return new Promise<string>((resolve, reject) => {
		const timeout = setTimeout(
			() => finish(new Error("Harmless prompt timed out after 45 seconds.")),
			45_000,
		);
		const subscription = daemon.onUpdate((eventSessionId, _runId, event) => {
			if (eventSessionId !== sessionId) return;
			if (event.type === "text") response += event.text;
			if (event.type === "done") finish();
			if (event.type === "error") finish(new Error(event.message));
		});
		const finish = (error?: Error) => {
			clearTimeout(timeout);
			subscription.dispose();
			void daemon.deleteSession(sessionId, true).catch(() => undefined);
			if (error) reject(error);
			else resolve(response.trim());
		};
		void daemon
			.prompt(
				sessionId,
				"Reply with exactly: HitchQuill provider ready",
				[],
				configuredChatModel(),
				"ask",
				false,
				undefined,
				randomUUID(),
				"none",
				"review",
				[],
			)
			.catch((error) =>
				finish(error instanceof Error ? error : new Error(String(error))),
			);
	});
}

async function showProviderFailure(test: ProviderTestResult): Promise<void> {
	const action = await vscode.window.showErrorMessage(
		[
			test.message,
			...test.issues.map((issue) => issue.message),
			...test.diagnostics,
		]
			.filter(Boolean)
			.join(" · "),
		"Retry",
		"Open provider setup",
	);
	if (action === "Retry")
		await vscode.commands.executeCommand("hitchquill.providerHealth");
	if (action === "Open provider setup")
		await vscode.commands.executeCommand("hitchquill.setupProvider");
}

async function promptHttpUrl(
	title: string,
	value: string,
): Promise<string | undefined> {
	return showInputBox({
		title,
		value,
		validateInput: (candidate) =>
			isSecureProviderUrl(candidate)
				? undefined
				: "Use HTTPS, or HTTP only for a loopback host.",
	});
}

function parseHttpUrl(value: string): URL | undefined {
	try {
		const url = new URL(value);
		if (!/^https?:$/.test(url.protocol) || url.username || url.password)
			return undefined;
		return url;
	} catch {
		return undefined;
	}
}

export function isSecureProviderUrl(value: string): boolean {
	const url = parseHttpUrl(value);
	if (!url) return false;
	if (url.protocol === "https:") return true;
	const host = url.hostname.toLowerCase();
	return (
		host === "localhost" ||
		host === "::1" ||
		/^127(?:\.[0-9]{1,3}){3}$/.test(host)
	);
}

function capabilitySummary(snapshot: ProviderCapabilitiesResult): string {
	const capability = snapshot.capabilities;
	return [
		`chat ${yesNo(capability.chat)}`,
		`streaming ${yesNo(capability.streaming)}`,
		`tools ${yesNo(capability.tools)}`,
		`images ${yesNo(capability.imageInput)}`,
		`reasoning ${yesNo(capability.reasoningEffort)}`,
		`local/offline ${yesNo(capability.localOffline)}`,
	].join(" · ");
}

function yesNo(value: boolean): string {
	return value ? "yes" : "no";
}

function formatTokens(value: number | undefined): string {
	return value
		? `${value.toLocaleString("en-US")} tokens`
		: "provider did not report";
}

function healthIcon(health: ProviderCapabilitiesResult["health"]): string {
	return health === "healthy"
		? "$(pass-filled)"
		: health === "degraded"
			? "$(warning)"
			: "$(error)";
}
