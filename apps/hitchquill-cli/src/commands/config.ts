import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	AutoModelPreferences,
	defaultAutoModelPreferences,
	ReasoningEffort,
} from "@hitchquill/protocol";

/**
 * The CLI's own saved choices: the default reasoning effort and how Auto picks
 * models. The editor keeps the same choices in its settings; the CLI has no
 * settings UI, so they live in one small file, `~/.hitchquill/cli.json`
 * (HITCHQUILL_CLI_CONFIG moves it). Nothing here is a credential or anything the
 * person typed into a chat.
 */
export type CliConfig = {
	effort?: ReasoningEffort;
	auto?: {
		enabled?: boolean;
		strategy?: "weighted" | "economy";
		preferences?: AutoModelPreferences;
	};
};

export function cliConfigPath(env: NodeJS.ProcessEnv): string {
	return (
		env.HITCHQUILL_CLI_CONFIG ??
		join(env.HITCHQUILL_STATE_HOME ?? homedir(), ".hitchquill", "cli.json")
	);
}

export function readCliConfig(env: NodeJS.ProcessEnv): CliConfig {
	try {
		const raw = JSON.parse(readFileSync(cliConfigPath(env), "utf8")) as unknown;
		if (!raw || typeof raw !== "object") return {};
		const source = raw as Record<string, unknown>;
		const config: CliConfig = {};
		const effort = ReasoningEffort.safeParse(source.effort);
		if (effort.success) config.effort = effort.data;
		const auto = source.auto as Record<string, unknown> | undefined;
		if (auto && typeof auto === "object") {
			const preferences = AutoModelPreferences.safeParse(auto.preferences);
			config.auto = {
				...(typeof auto.enabled === "boolean" ? { enabled: auto.enabled } : {}),
				...(auto.strategy === "economy" || auto.strategy === "weighted"
					? { strategy: auto.strategy }
					: {}),
				...(preferences.success ? { preferences: preferences.data } : {}),
			};
		}
		return config;
	} catch {
		return {};
	}
}

export function writeCliConfig(
	env: NodeJS.ProcessEnv,
	config: CliConfig,
): void {
	const path = cliConfigPath(env);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

/** What a run uses: --effort, then HITCHQUILL_EFFORT, then the saved default. */
export function resolveEffort(
	flag: string | boolean | string[] | undefined,
	env: NodeJS.ProcessEnv,
): ReasoningEffort | undefined {
	const candidate = typeof flag === "string" ? flag : env.HITCHQUILL_EFFORT;
	if (candidate) {
		const parsed = ReasoningEffort.safeParse(candidate.toLowerCase());
		if (!parsed.success)
			throw new Error(
				`effort must be one of ${ReasoningEffort.options.join(", ")}: ${candidate}`,
			);
		return parsed.data;
	}
	return readCliConfig(env).effort;
}

/**
 * The environment a local daemon starts with, plus the saved Auto choices. An
 * explicit HITCHQUILL_* variable always wins over the file.
 */
export function withSavedAuto(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const auto = readCliConfig(env).auto;
	if (!auto) return env;
	const next = { ...env };
	if (
		auto.enabled !== undefined &&
		next.HITCHQUILL_MODEL_SELECTION === undefined
	)
		next.HITCHQUILL_MODEL_SELECTION = auto.enabled ? "auto" : "manual";
	if (auto.strategy && next.HITCHQUILL_AUTO_MODEL_STRATEGY === undefined)
		next.HITCHQUILL_AUTO_MODEL_STRATEGY = auto.strategy;
	if (
		auto.preferences &&
		next.HITCHQUILL_AUTO_MODEL_PREFERENCES_JSON === undefined
	)
		next.HITCHQUILL_AUTO_MODEL_PREFERENCES_JSON = JSON.stringify(
			auto.preferences,
		);
	return next;
}

export { defaultAutoModelPreferences };
