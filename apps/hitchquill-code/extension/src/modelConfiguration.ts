import {
	type AutoModelPreferences,
	defaultAutoModelPreferences,
	defaultSubagentModelPolicy,
	type SubagentModelPolicy,
} from "@hitchquill/protocol";
import * as vscode from "vscode";
import {
	currentRoutingTable,
	isBusiness,
	routingTableToPreferences,
} from "./edition";

// Sentinel model id for the synthetic "Auto" entry offered alongside real
// models in both the command-palette model picker (hitchquill.selectModel) and
// the chat composer's inline model dropdown -- never a real model.id, so
// there's no risk of colliding with an actual provider's model.
export const AUTO_MODEL_ID = "auto";

export function configuredChatModel(): string {
	const hitchquill = vscode.workspace.getConfiguration("hitchquill");
	return autoModelSelectionEnabled()
		? ""
		: hitchquill.get<string>("model", "").trim();
}

/**
 * The model a brand-new chat starts on. The user's own default
 * (`hitchquill.defaultModel`, user-level only) wins over a project's
 * `hitchquill.model`, so a repo that pins a team model does not silently override
 * what the user picked for themselves. Empty means "follow hitchquill.model".
 */
export function userDefaultChatModel(): string {
	if (isBusiness()) return "";
	return vscode.workspace
		.getConfiguration("hitchquill")
		.get<string>("defaultModel", "")
		.trim();
}

/** The thinking efforts a default can hold (the daemon's reasoning efforts). */
const DEFAULT_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];

/** The effort new chats start with, saved together with the default model; ""
 * when none was saved. */
export function userDefaultEffort(): string {
	if (isBusiness()) return "";
	const value = vscode.workspace
		.getConfiguration("hitchquill")
		.get<string>("defaultEffort", "")
		.trim();
	return DEFAULT_EFFORTS.includes(value) ? value : "";
}

export async function setUserDefaultEffort(effort: string): Promise<void> {
	await vscode.workspace
		.getConfiguration("hitchquill")
		.update(
			"defaultEffort",
			DEFAULT_EFFORTS.includes(effort) ? effort : "",
			vscode.ConfigurationTarget.Global,
		);
}

export function defaultNewChatModel(): string {
	return userDefaultChatModel() || configuredChatModel();
}

export async function setUserDefaultChatModel(modelId: string): Promise<void> {
	await vscode.workspace
		.getConfiguration("hitchquill")
		.update("defaultModel", modelId, vscode.ConfigurationTarget.Global);
}

/**
 * Writes the user's chosen model to the same setting `configuredChatModel()`
 * reads back, at User (Global) scope -- mirrors `chat.ts`'s `modelSelected`
 * webview-message handler so a model picked from the Agents window's native
 * picker (see `HitchQuillSessionsBridgeExtensionCommand.SetModel`) takes effect
 * the same way as picking one from the regular window's own composer.
 *
 * Deliberately `Global`, not `Workspace`: the Agents window's own
 * "workspace" is its internal multi-root `Agents.code-workspace` file, not
 * the repo folder a session actually belongs to, so a `Workspace`-scoped
 * write from there would land in a settings location the regular HitchQuill
 * Code window (opened directly on that repo folder) never reads -- the two
 * windows would silently disagree about the selected model. `hitchquill.model`/
 * `modelSelection` are declared `window`-scope in `package.json` (not
 * `resource`), i.e. already meant to be one value, not a per-folder one, so
 * `Global` is the scope that actually reaches every window.
 */
export async function setConfiguredChatModel(modelId: string): Promise<void> {
	const hitchquill = vscode.workspace.getConfiguration("hitchquill");
	if (modelId === AUTO_MODEL_ID) {
		await hitchquill.update(
			"modelSelection",
			"auto",
			vscode.ConfigurationTarget.Global,
		);
		return;
	}
	await hitchquill.update("model", modelId, vscode.ConfigurationTarget.Global);
	await hitchquill.update(
		"modelSelection",
		"manual",
		vscode.ConfigurationTarget.Global,
	);
}

export function autoModelSelectionEnabled(): boolean {
	// Business users never choose a model; the control plane routes every turn.
	if (isBusiness()) return true;
	return (
		vscode.workspace
			.getConfiguration("hitchquill")
			.get<"manual" | "auto">("modelSelection", "manual") === "auto"
	);
}

/** "chain" follows the admin routing table in order; otherwise the user's setting. */
export function autoModelStrategy(): string {
	if (isBusiness() && currentRoutingTable()) return "chain";
	return vscode.workspace
		.getConfiguration("hitchquill.autoModel")
		.get<string>("strategy", "weighted");
}

export function configuredAutoModelPreferences(): AutoModelPreferences {
	const table = isBusiness() ? currentRoutingTable() : null;
	if (table) return routingTableToPreferences(table) as AutoModelPreferences;
	return vscode.workspace
		.getConfiguration("hitchquill.autoModel")
		.get<AutoModelPreferences>(
			"preferences",
			structuredClone(defaultAutoModelPreferences),
		);
}

// A plain string setting for the common case (just pick one model for every
// sub-agent) layered on top of the full modelPolicy object below, which most
// users will never need to touch — it exists for the per-role/per-category
// cases that a single model string can't express.
export function configuredSubagentModel(): string {
	return (
		vscode.workspace
			.getConfiguration("hitchquill.subagents")
			.inspect<string>("model")?.globalValue ?? ""
	).trim();
}

export function configuredSubagentModelPolicy(): SubagentModelPolicy {
	const policy =
		vscode.workspace
			.getConfiguration("hitchquill.subagents")
			.inspect<SubagentModelPolicy>("modelPolicy")?.globalValue ??
		structuredClone(defaultSubagentModelPolicy);
	const model = configuredSubagentModel();
	if (!model) return policy;
	// The simple picker means "all sub-agents". A stale advanced role/category
	// override must not silently route a child back to the parent model.
	return {
		default: { type: "model", model },
		roles: {},
		taskCategories: {},
	};
}

export type DefaultPermissionMode =
	| "review"
	| "acceptEdits"
	| "sandbox"
	| "allowlist"
	| "unrestricted";

export const DEFAULT_PERMISSION_MODES: readonly DefaultPermissionMode[] = [
	"review",
	"acceptEdits",
	"sandbox",
	"allowlist",
	"unrestricted",
];

/** The permission mode a brand-new chat starts on (user-level only).
 * Business chats start on "accept edits" unless the person has chosen
 * otherwise, so there the answer is undefined until they do. */
export function defaultNewChatPermissionMode():
	| DefaultPermissionMode
	| undefined {
	const setting = vscode.workspace
		.getConfiguration("hitchquill")
		.inspect<string>("defaultPermissionMode");
	const valid = (value: string | undefined): value is DefaultPermissionMode =>
		DEFAULT_PERMISSION_MODES.includes(value as DefaultPermissionMode);
	if (isBusiness())
		return valid(setting?.globalValue) ? setting.globalValue : undefined;
	const value =
		setting?.globalValue ?? setting?.defaultValue ?? ("review" as string);
	return valid(value) ? value : "review";
}

export async function setDefaultNewChatPermissionMode(
	mode: DefaultPermissionMode,
): Promise<void> {
	await vscode.workspace
		.getConfiguration("hitchquill")
		.update("defaultPermissionMode", mode, vscode.ConfigurationTarget.Global);
}

/** Auto sorts each request with a small model (set by Configure Auto). The
 * business edition never does: the admin's routing table decides there. */
export function autoSortWithModel(): boolean {
	if (isBusiness()) return false;
	return vscode.workspace
		.getConfiguration("hitchquill.autoModel")
		.get<boolean>("sortWithModel", false);
}

/** The small model that sorts ("" = the cheapest-class model listed). */
export function autoClassifierModel(): string {
	return vscode.workspace
		.getConfiguration("hitchquill.autoModel")
		.get<string>("classifierModel", "")
		.trim();
}
