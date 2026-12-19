import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { showQuickPick } from "./dialogs";
import {
	ACCENTS,
	applyChoice,
	DEFAULT_ACCENT,
	DEFAULT_GREY,
	GREYS,
	type ThemeColorChoice,
	type ThemeMode,
} from "./themeColors";

const OWNED_KEY = "hitchquill.theme.ownedKeys";
const CHOICE_KEY = "hitchquill.theme.choice";
type ModeColours = Record<ThemeMode, Record<string, string | undefined>>;

/**
 * HitchQuill's accent colour and grey are settings. A choice other than the
 * shipped one is written into `workbench.colorCustomizations` for HitchQuill's two
 * themes (the editor's own mechanism, so every part of the app follows, the
 * HitchQuill panels included). What a person set there themselves is left alone.
 */
export function registerThemeColours(
	context: vscode.ExtensionContext,
): vscode.Disposable {
	let bases: Record<ThemeMode, Record<string, string>> | undefined;
	const loadBases = () => {
		if (bases) return bases;
		const read = (file: string) =>
			(
				JSON.parse(
					readFileSync(join(context.extensionPath, "media", file), "utf8"),
				) as { colors: Record<string, string> }
			).colors;
		bases = {
			dark: read("hitchquill-soft-dark.json"),
			light: read("hitchquill-light.json"),
		};
		return bases;
	};

	// The choice lives in the settings (so it can be edited there), with a copy
	// in HitchQuill's own storage: if the editor does not know the settings yet, the
	// choice still sticks instead of failing.
	const current = (): ThemeColorChoice => {
		const config = vscode.workspace.getConfiguration("hitchquill.theme");
		const stored = context.globalState.get<Partial<ThemeColorChoice>>(
			CHOICE_KEY,
			{},
		);
		const accent =
			config.inspect<string>("accent")?.globalValue ??
			stored.accent ??
			DEFAULT_ACCENT;
		const grey =
			config.inspect<string>("grey")?.globalValue ??
			stored.grey ??
			DEFAULT_GREY;
		return {
			accent: accent in ACCENTS ? accent : DEFAULT_ACCENT,
			grey: grey in GREYS ? grey : DEFAULT_GREY,
		};
	};

	let applying: Promise<void> = Promise.resolve();
	const apply = () => {
		applying = applying
			.then(async () => {
				const config = vscode.workspace.getConfiguration();
				const inspected = config.inspect<Record<string, unknown>>(
					"workbench.colorCustomizations",
				);
				const result = applyChoice(
					inspected?.globalValue,
					context.globalState.get<Record<string, string[]>>(OWNED_KEY, {}),
					loadBases(),
					current(),
				);
				if (
					JSON.stringify(result.value) !==
					JSON.stringify(inspected?.globalValue ?? {})
				)
					await config.update(
						"workbench.colorCustomizations",
						Object.keys(result.value).length ? result.value : undefined,
						vscode.ConfigurationTarget.Global,
					);
				await context.globalState.update(OWNED_KEY, result.owned);
			})
			.catch(() => undefined);
		return applying;
	};

	const choose = async () => {
		const choice = current();
		const kind = vscode.window.activeColorTheme.kind;
		const mode: ThemeMode =
			kind === vscode.ColorThemeKind.Light ||
			kind === vscode.ColorThemeKind.HighContrastLight
				? "light"
				: "dark";
		const pick = async <T extends { label: string }>(
			title: string,
			prompt: string,
			options: Record<string, T>,
			selected: string,
			fallback: string,
			look: (option: T) => string[],
			about: (key: string) => string | undefined,
		) => {
			const items = Object.entries(options).map(([key, option]) => ({
				key,
				label: option.label,
				swatches: look(option),
				...(about(key) ? { description: about(key) } : {}),
				...(key === selected
					? { badge: "Current" }
					: key === fallback
						? { badge: "Default" }
						: {}),
			}));
			const picked = await showQuickPick(items, {
				title,
				placeHolder: prompt,
			});
			return (picked as { key?: string } | undefined)?.key;
		};
		const accent = await pick(
			"Accent colour",
			"Buttons, links, focus and the selected row. Step 1 of 2.",
			ACCENTS,
			choice.accent,
			DEFAULT_ACCENT,
			(option) => [(option as unknown as ModeColours)[mode].base ?? "#888"],
			(key) =>
				key === "amber"
					? "Also what HitchQuill uses for what is waiting on you"
					: undefined,
		);
		if (!accent) return;
		const grey = await pick(
			"Grey",
			"Every surface, line and text colour. Step 2 of 2.",
			GREYS,
			choice.grey,
			DEFAULT_GREY,
			(option) => {
				const c = (option as unknown as ModeColours)[mode];
				return [c.activity, c.editor, c.side, c.border, c.muted].filter(
					(v): v is string => typeof v === "string",
				);
			},
			(key) =>
				(
					({
						graphite: "Soft near-black; warm paper in light",
						charcoal: "A neutral grey",
						slate: "Cool, blue-tinted",
						stone: "Warm",
						ink: "Near black",
					}) as Record<string, string>
				)[key],
		);
		if (!grey) return;
		await context.globalState.update(CHOICE_KEY, { accent, grey });
		const config = vscode.workspace.getConfiguration("hitchquill.theme");
		// Keep the settings in step when the editor knows them; the stored
		// choice above is what counts either way.
		await Promise.allSettled([
			config.update("accent", accent, vscode.ConfigurationTarget.Global),
			config.update("grey", grey, vscode.ConfigurationTarget.Global),
		]);
		await apply();
	};

	void apply();
	return vscode.Disposable.from(
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("hitchquill.theme")) void apply();
		}),
		vscode.commands.registerCommand("hitchquill.chooseThemeColours", choose),
	);
}
