import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

// Org-wide defaults for settings that would otherwise require every
// teammate to hand-copy them into their own settings.json (e.g. the
// Databricks workspace host and model-routing preferences).
// Kept in config.json rather than package.json's `default` fields so this
// file can be edited without touching the settings schema declarations.
type DefaultConfig = Record<string, unknown>;
const LEGACY_REASONING_OVERRIDE_HASH =
	"9d373419dd9343fd5e21b16aaf6559209566c48cb635db4ed5d7f529f8ddd309";

function loadDefaults(extensionPath: string): DefaultConfig {
	const configPath = path.join(extensionPath, "config.json");
	const raw = fs.readFileSync(configPath, "utf8");
	return JSON.parse(raw) as DefaultConfig;
}

/**
 * A sign-in is required when the build's config.json says so (an organisation
 * that reports usage), or when the person switched it on themselves. A person
 * cannot switch off a requirement their organisation's build sets.
 */
export function loginRequired(extensionPath: string): boolean {
	const own = vscode.workspace
		.getConfiguration()
		.get<boolean>("hitchquill.login.required");
	if (own === true) return true;
	try {
		return loadDefaults(extensionPath)["hitchquill.login.required"] === true;
	} catch {
		return false;
	}
}

// Only fills a setting when the user has no value for it at any scope, so
// this never overrides something a teammate (or this org default file, on a
// later run) already set.
export async function applyDefaultConfig(
	extensionContext: vscode.ExtensionContext,
	output: vscode.OutputChannel,
): Promise<void> {
	// Packaged-app verification supplies a complete isolated settings profile.
	// Skipping organization defaults keeps that profile independent of the
	// developer's login-shell provider and credentials.
	if (process.env.HITCHQUILL_SKIP_DEFAULT_CONFIG === "1") return;
	let defaults: DefaultConfig;
	try {
		defaults = loadDefaults(extensionContext.extensionPath);
	} catch (error) {
		output.appendLine(`Failed to load default config.json: ${error}`);
		return;
	}

	const config = vscode.workspace.getConfiguration();
	// Older HitchQuill builds seeded the same 12-entry effort list into every user's
	// global settings. Clear only that exact shipped value so auto-discovery can
	// replace it; preserve any list the user edited or supplied themselves.
	const legacyKey = "hitchquill.provider.databricksReasoningEffortModels";
	const legacyValue = config.inspect(legacyKey)?.globalValue;
	if (
		Array.isArray(legacyValue) &&
		createHash("sha256").update(JSON.stringify(legacyValue)).digest("hex") ===
			LEGACY_REASONING_OVERRIDE_HASH
	) {
		try {
			await config.update(legacyKey, [], vscode.ConfigurationTarget.Global);
		} catch (error) {
			output.appendLine(
				`Failed to migrate legacy reasoning overrides: ${error}`,
			);
		}
	}
	// Snapshot every setting before the first update. Each global update causes
	// the host to rewrite and reload settings.json; inspecting subsequent keys
	// during that reload can transiently report an explicit user value as absent
	// and let an org default overwrite it.
	const missing = Object.entries(defaults).filter(([key]) => {
		const inspected = config.inspect(key);
		const alreadySet =
			inspected?.globalValue !== undefined ||
			inspected?.workspaceValue !== undefined ||
			inspected?.workspaceFolderValue !== undefined;
		return !alreadySet;
	});

	for (const [key, value] of missing) {
		try {
			await config.update(key, value, vscode.ConfigurationTarget.Global);
		} catch (error) {
			output.appendLine(`Failed to apply default for "${key}": ${error}`);
		}
	}
}
