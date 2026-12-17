import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoShares } from "@hitchquill/core";
import {
	AutoModelPreferences,
	defaultAutoModelPreferences,
	ReasoningEffort,
} from "@hitchquill/protocol";
import {
	type CliConfig,
	cliConfigPath,
	readCliConfig,
	writeCliConfig,
} from "./config.js";
import {
	type CommandHost,
	EXIT,
	listFlag,
	releaseSwitchWords,
	textFlag,
} from "./host.js";

type Preferences = Record<
	string,
	Array<{ family: string; weight: number; reasoningEffort?: string }>
>;

const CATEGORIES = Object.keys(AutoModelPreferences.shape);

/** "opus:3,fable:2" -> [{family:"opus",weight:3},...]; a bare name has weight 1. */
export function parseWeights(
	text: string,
): Array<{ family: string; weight: number }> {
	const items = text
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const [family, weight] = part.split(":").map((value) => value.trim());
			const parsed = weight === undefined ? 1 : Number(weight);
			if (!family || !Number.isInteger(parsed) || parsed < 1 || parsed > 1000)
				throw new Error(
					`"${part}" is not a model family with a whole weight from 1 to 1000 (like opus:3)`,
				);
			return { family, weight: parsed };
		});
	if (items.length === 0) throw new Error("name at least one model family");
	return items;
}

function showText(config: CliConfig, env: NodeJS.ProcessEnv): string {
	const auto = config.auto ?? {};
	const preferences = (auto.preferences ??
		defaultAutoModelPreferences) as Preferences;
	const lines = [
		`Auto: ${auto.enabled ? "on" : "off"} (strategy: ${auto.strategy ?? "weighted"})`,
		auto.preferences
			? `Saved in ${cliConfigPath(env)}`
			: "Using the built-in defaults (nothing saved yet)",
		"",
	];
	for (const category of CATEGORIES) {
		const items = preferences[category];
		if (!items) continue;
		const shares = autoShares(items);
		lines.push(
			`${category.padEnd(16)} ${items
				.map(
					(item, index) =>
						`${item.family} ${shares[index]?.share ?? 0}%${item.reasoningEffort ? ` (${item.reasoningEffort})` : ""}`,
				)
				.join(", ")}`,
		);
	}
	lines.push(
		"",
		"Change with: hqai auto edit --set planning=opus:3,fable:2 [--strategy economy] [--on|--off] [--reset]",
	);
	return lines.join("\n");
}

function editInEditor(
	host: CommandHost,
	current: AutoModelPreferences,
): AutoModelPreferences {
	const editor = host.env.VISUAL ?? host.env.EDITOR;
	if (!editor || !process.stdin.isTTY)
		throw host.usageError(
			"auto edit needs --set CATEGORY=family:weight,... (or a terminal with $EDITOR set)",
		);
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-auto-"));
	const file = join(dir, "auto-preferences.json");
	try {
		writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`, {
			mode: 0o600,
		});
		const [command = editor, ...args] = editor.split(/\s+/);
		const result = spawnSync(command, [...args, file], { stdio: "inherit" });
		if (result.status !== 0) throw new Error("the editor did not finish");
		return AutoModelPreferences.parse(JSON.parse(readFileSync(file, "utf8")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function autoCommand(
	host: CommandHost,
	rawArgs: string[],
): Promise<number> {
	const args = releaseSwitchWords(host, rawArgs);
	const action = args[0] ?? "show";
	const config = readCliConfig(host.env);
	if (action === "show") {
		host.print(
			{
				enabled: config.auto?.enabled ?? false,
				strategy: config.auto?.strategy ?? "weighted",
				preferences: config.auto?.preferences ?? defaultAutoModelPreferences,
				saved: Boolean(config.auto?.preferences),
				file: cliConfigPath(host.env),
			},
			showText(config, host.env),
		);
		return EXIT.success;
	}
	if (action !== "edit") throw host.usageError("auto supports: show, edit");

	const auto = { ...(config.auto ?? {}) };
	let preferences = (auto.preferences ??
		structuredClone(defaultAutoModelPreferences)) as Preferences;
	const sets = listFlag(host, "set");
	if (host.flags.reset === true) {
		preferences = structuredClone(
			defaultAutoModelPreferences,
		) as unknown as Preferences;
		delete auto.preferences;
	}
	for (const entry of sets) {
		const at = entry.indexOf("=");
		const category = entry.slice(0, at).trim();
		if (at < 1 || !CATEGORIES.includes(category))
			throw host.usageError(
				`--set needs CATEGORY=family:weight,... where CATEGORY is one of ${CATEGORIES.join(", ")}`,
			);
		const effort = textFlag(host, "effort");
		if (effort && !ReasoningEffort.safeParse(effort).success)
			throw host.usageError(`unknown effort: ${effort}`);
		preferences[category] = parseWeights(entry.slice(at + 1)).map((item) => ({
			...item,
			...(effort ? { reasoningEffort: effort } : {}),
		}));
	}
	const strategy = textFlag(host, "strategy");
	if (strategy !== undefined) {
		if (strategy !== "weighted" && strategy !== "economy")
			throw host.usageError("--strategy must be weighted or economy");
		auto.strategy = strategy;
	}
	if (host.flags.on === true) auto.enabled = true;
	if (host.flags.off === true) auto.enabled = false;
	const changedByFlags =
		sets.length > 0 ||
		strategy !== undefined ||
		host.flags.on === true ||
		host.flags.off === true ||
		host.flags.reset === true;
	if (!changedByFlags)
		preferences = editInEditor(
			host,
			AutoModelPreferences.parse(preferences),
		) as unknown as Preferences;
	if (sets.length > 0 || !changedByFlags)
		auto.preferences = AutoModelPreferences.parse(preferences);
	const next: CliConfig = { ...config, auto };
	writeCliConfig(host.env, next);
	host.print(
		{
			saved: true,
			enabled: auto.enabled ?? false,
			strategy: auto.strategy ?? "weighted",
			preferences: auto.preferences ?? defaultAutoModelPreferences,
			file: cliConfigPath(host.env),
		},
		`${showText(next, host.env)}\n\nSaved. A running HitchQuill daemon keeps the old choices until it restarts.`,
	);
	return EXIT.success;
}

export async function effortCommand(
	host: CommandHost,
	rawArgs: string[],
): Promise<number> {
	const args = releaseSwitchWords(host, rawArgs);
	const config = readCliConfig(host.env);
	const level = args[0]?.toLowerCase();
	if (!level) {
		host.print(
			{ effort: config.effort ?? null, levels: ReasoningEffort.options },
			config.effort
				? `Default effort: ${config.effort}`
				: `No default effort set (the model's own default applies). Levels: ${ReasoningEffort.options.join(", ")}`,
		);
		return EXIT.success;
	}
	if (level === "default" || level === "reset" || level === "unset") {
		const { effort: _removed, ...rest } = config;
		writeCliConfig(host.env, rest);
		host.print({ effort: null }, "Default effort cleared.");
		return EXIT.success;
	}
	const parsed = ReasoningEffort.safeParse(level);
	if (!parsed.success)
		throw host.usageError(
			`effort must be one of ${ReasoningEffort.options.join(", ")}, or default`,
		);
	writeCliConfig(host.env, { ...config, effort: parsed.data });
	host.print(
		{ effort: parsed.data },
		`Default effort is now ${parsed.data}. Override one run with --effort LEVEL.`,
	);
	return EXIT.success;
}
