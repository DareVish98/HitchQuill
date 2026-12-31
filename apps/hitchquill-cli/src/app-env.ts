import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The HitchQuill app's own setup for a daemon (its provider, the Databricks
 * workspace and endpoint filters, how Auto picks models), which the app writes
 * to `~/.hitchquill/app-env.json` whenever it starts one. The CLI starts its
 * daemon with the same, so a chat in a terminal uses the models the app does.
 * Nothing in it is a secret: keys and tokens never reach the file, and a name
 * that looks like one is skipped here too. What the environment sets wins.
 */
export function appEnvPath(env: NodeJS.ProcessEnv): string {
	return join(
		env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"app-env.json",
	);
}

const ALLOWED = /^(HITCHQUILL_|DATABRICKS_)[A-Z0-9_]+$/;
const SECRET = /TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL/;
/** Tools only the app answers (its own window), never offered to the CLI. */
const APP_ONLY = /^HITCHQUILL_APP_/;

export function appEnvDefaults(
	env: NodeJS.ProcessEnv,
	read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): Record<string, string> {
	if (env.HITCHQUILL_APP_ENV === "off") return {};
	let raw: unknown;
	try {
		raw = JSON.parse(read(appEnvPath(env)));
	} catch {
		return {};
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const defaults: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (
			typeof value !== "string" ||
			!ALLOWED.test(key) ||
			SECRET.test(key) ||
			APP_ONLY.test(key)
		)
			continue;
		if (env[key] === undefined) defaults[key] = value;
	}
	return defaults;
}
