/**
 * HitchQuill's two theme colours, each one a choice: an accent (buttons, links,
 * focus, selection) and a grey (every surface and line). The shipped themes are
 * the defaults; any other choice is the same theme recoloured and handed to the
 * editor as `workbench.colorCustomizations`, which also reaches every HitchQuill
 * panel because they read the editor's colour variables.
 *
 * Pure: no editor imports, so it can be tested on its own.
 */

export type ThemeMode = "dark" | "light";

type Accent = {
	/** Buttons, focus rings, the running dot, progress. */
	base: string;
	hover: string;
	/** Links and highlighted text: readable on the surface it sits on. */
	link: string;
	/** The selected row's background. */
	selection: string;
	/** Text on a button of the base colour. */
	onAccent: string;
};

type Grey = {
	activity: string;
	editor: string;
	side: string;
	input: string;
	hover: string;
	border: string;
	faint: string;
	muted: string;
	fg: string;
};

export type AccentChoice = {
	label: string;
	dark: Accent;
	light: Accent;
};

export type GreyChoice = {
	label: string;
	dark: Grey;
	light: Grey;
};

export const ACCENTS: Record<string, AccentChoice> = {
	ember: {
		label: "Ember",
		dark: {
			base: "#ff643e",
			hover: "#ff7957",
			link: "#ff9a7e",
			selection: "#2c2e33",
			onAccent: "#18110e",
		},
		light: {
			// Text on the warm paper needs the deeper coral to stay readable.
			base: "#ff643e",
			hover: "#ff7957",
			link: "#982e14",
			selection: "#e4e1db",
			onAccent: "#18110e",
		},
	},
	indigo: {
		label: "Indigo",
		dark: {
			base: "#7b8cff",
			hover: "#93a1ff",
			link: "#9aa7ff",
			selection: "#2b3160",
			onAccent: "#0c1030",
		},
		light: {
			base: "#4256d0",
			hover: "#3445b0",
			link: "#4256d0",
			selection: "#e6e9fb",
			onAccent: "#ffffff",
		},
	},
	sky: {
		label: "Sky",
		dark: {
			base: "#4aa8ff",
			hover: "#6bbaff",
			link: "#7cc2ff",
			selection: "#1d3a57",
			onAccent: "#07192b",
		},
		light: {
			base: "#1a73d9",
			hover: "#155fb5",
			link: "#1a73d9",
			selection: "#e3effc",
			onAccent: "#ffffff",
		},
	},
	violet: {
		label: "Violet",
		dark: {
			base: "#a78bfa",
			hover: "#bba3fb",
			link: "#c0aaff",
			selection: "#382a63",
			onAccent: "#170f33",
		},
		light: {
			base: "#6d4fd6",
			hover: "#5a3fb8",
			link: "#6d4fd6",
			selection: "#eee9fb",
			onAccent: "#ffffff",
		},
	},
	rose: {
		label: "Rose",
		dark: {
			base: "#f472a8",
			hover: "#f78fbb",
			link: "#f9a0c5",
			selection: "#5a2540",
			onAccent: "#2d0a1b",
		},
		light: {
			base: "#c2316f",
			hover: "#a42760",
			link: "#c2316f",
			selection: "#fbe6ef",
			onAccent: "#ffffff",
		},
	},
	coral: {
		label: "Coral",
		dark: {
			base: "#ff7a66",
			hover: "#ff9482",
			link: "#ffa595",
			selection: "#5c2b24",
			onAccent: "#2b0c07",
		},
		light: {
			base: "#d4432b",
			hover: "#b53722",
			link: "#d4432b",
			selection: "#fce8e4",
			onAccent: "#ffffff",
		},
	},
	amber: {
		label: "Amber",
		dark: {
			base: "#e8a93a",
			hover: "#f0ba5a",
			link: "#f2c36e",
			selection: "#4d3a12",
			onAccent: "#241800",
		},
		light: {
			base: "#b26a00",
			hover: "#935800",
			link: "#b26a00",
			selection: "#fbeed6",
			onAccent: "#ffffff",
		},
	},
	teal: {
		label: "Teal",
		dark: {
			base: "#2cc3b0",
			hover: "#4dd0bf",
			link: "#6ad8c9",
			selection: "#173f3a",
			onAccent: "#04201c",
		},
		light: {
			base: "#0d8a7b",
			hover: "#0b7266",
			link: "#0d8a7b",
			selection: "#dff3f0",
			onAccent: "#ffffff",
		},
	},
	green: {
		label: "Green",
		dark: {
			base: "#46b27c",
			hover: "#5bc08d",
			link: "#6fcf9a",
			selection: "#2c4a39",
			onAccent: "#0d1f15",
		},
		light: {
			base: "#0f7d45",
			hover: "#0b6a39",
			link: "#0f7d45",
			selection: "#edf6f0",
			onAccent: "#ffffff",
		},
	},
};

export const GREYS: Record<string, GreyChoice> = {
	graphite: {
		label: "Graphite",
		dark: {
			activity: "#141517",
			editor: "#151618",
			side: "#1b1c1f",
			input: "#222428",
			hover: "#2c2e33",
			border: "#303237",
			faint: "#8c919b",
			muted: "#adb1bb",
			fg: "#f5f3f0",
		},
		light: {
			activity: "#f8f7f4",
			editor: "#fffefa",
			side: "#f3f1ec",
			input: "#ebe8e1",
			hover: "#e4e1db",
			border: "#dbd8d1",
			faint: "#676963",
			muted: "#575951",
			fg: "#292825",
		},
	},
	charcoal: {
		label: "Charcoal",
		dark: {
			activity: "#181817",
			editor: "#1e1e1d",
			side: "#242423",
			input: "#2d2d2b",
			hover: "#313130",
			border: "#363634",
			faint: "#777572",
			muted: "#a2a09d",
			fg: "#e8e6e4",
		},
		light: {
			activity: "#e1dad7",
			editor: "#ffffff",
			side: "#f3efed",
			input: "#f6f2f0",
			hover: "#f1ecea",
			border: "#ddd6d2",
			faint: "#8b827d",
			muted: "#5f5753",
			fg: "#2b2622",
		},
	},
	slate: {
		label: "Slate",
		dark: {
			activity: "#13161b",
			editor: "#181c22",
			side: "#1e232b",
			input: "#272d37",
			hover: "#2a303b",
			border: "#323945",
			faint: "#6a7789",
			muted: "#93a0b2",
			fg: "#e4e8ee",
		},
		light: {
			activity: "#e1e6ed",
			editor: "#ffffff",
			side: "#f3f5f8",
			input: "#eef1f5",
			hover: "#e9edf2",
			border: "#d6dce5",
			faint: "#8793a3",
			muted: "#55606f",
			fg: "#1d232c",
		},
	},
	stone: {
		label: "Stone",
		dark: {
			activity: "#181715",
			editor: "#1e1d1b",
			side: "#252320",
			input: "#2e2c28",
			hover: "#33312c",
			border: "#3a3731",
			faint: "#78746d",
			muted: "#a39f98",
			fg: "#ebe8e3",
		},
		light: {
			activity: "#e6e1db",
			editor: "#fdfcfa",
			side: "#f4f1ec",
			input: "#f7f4ef",
			hover: "#efebe4",
			border: "#e0dad1",
			faint: "#8e877d",
			muted: "#625b52",
			fg: "#2a2620",
		},
	},
	ink: {
		label: "Ink",
		dark: {
			activity: "#0d0e10",
			editor: "#121316",
			side: "#17181c",
			input: "#202126",
			hover: "#25262c",
			border: "#2a2b31",
			faint: "#6d7078",
			muted: "#9a9da5",
			fg: "#eceef1",
		},
		light: {
			activity: "#e3e3e8",
			editor: "#ffffff",
			side: "#f6f6f8",
			input: "#f0f0f3",
			hover: "#ececf0",
			border: "#d9d9df",
			faint: "#8a8c94",
			muted: "#55575f",
			fg: "#16171a",
		},
	},
};

/** What the shipped themes use. */
export const DEFAULT_ACCENT = "ember";
export const DEFAULT_GREY = "graphite";

/** The editor's theme names, as `workbench.colorCustomizations` scopes them. */
export const THEME_SCOPES: Record<ThemeMode, string> = {
	dark: "[HitchQuill Soft Dark]",
	light: "[HitchQuill Light]",
};

/** Theme keys that are the accent, by the role the accent plays in them. */
export const ACCENT_KEYS: Record<keyof Accent, string[]> = {
	base: [
		"focusBorder",
		"sash.hoverBorder",
		"activityBar.activeFocusBorder",
		"activityBar.dropBorder",
		"activityBarTop.activeBorder",
		"editorCursor.foreground",
		"editorGutter.modifiedBackground",
		"editorInfo.foreground",
		"tab.dragAndDropBorder",
		"editorSuggestWidget.highlightForeground",
		"panelTitle.activeBorder",
		"terminalCursor.foreground",
		"statusBar.focusBorder",
		"statusBarItem.focusBorder",
		"list.highlightForeground",
		"listFilterWidget.outline",
		"button.background",
		"inputValidation.infoBorder",
		"notificationsInfoIcon.foreground",
		"progressBar.background",
		"gitDecoration.modifiedResourceForeground",
		"agentsChatInput.focusBorder",
	],
	hover: ["button.hoverBackground", "textLink.activeForeground"],
	link: ["textLink.foreground"],
	selection: ["list.activeSelectionBackground"],
	onAccent: ["button.foreground"],
};

type Rgb = [number, number, number];

function parse(value: string): { rgb: Rgb; alpha: string } | undefined {
	const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value.trim());
	if (!match) return undefined;
	const hex = match[1] as string;
	return {
		rgb: [
			Number.parseInt(hex.slice(0, 2), 16),
			Number.parseInt(hex.slice(2, 4), 16),
			Number.parseInt(hex.slice(4, 6), 16),
		],
		alpha: match[2] ?? "",
	};
}

function format(rgb: Rgb, alpha = ""): string {
	return `#${rgb
		.map((channel) =>
			Math.round(Math.min(255, Math.max(0, channel)))
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}${alpha}`;
}

function lightness([r, g, b]: Rgb): number {
	return (Math.max(r, g, b) + Math.min(r, g, b)) / 510;
}

function saturation([r, g, b]: Rgb): number {
	const max = Math.max(r, g, b) / 255;
	const min = Math.min(r, g, b) / 255;
	if (max === min) return 0;
	const l = (max + min) / 2;
	return l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
}

/** A grey's anchors from darkest to lightest, with where each sits. */
function ramp(grey: Grey): Array<{ at: number; rgb: Rgb }> {
	return Object.values(grey)
		.map((value) => {
			const parsed = parse(value) as { rgb: Rgb };
			return { at: lightness(parsed.rgb), rgb: parsed.rgb };
		})
		.sort((a, b) => a.at - b.at);
}

/** Where a neutral colour of the old grey lands in the new one: the same
 * place on the same ramp from darkest to lightest surface to text. */
function remapGrey(rgb: Rgb, from: Grey, to: Grey): Rgb {
	const source = ramp(from);
	const target = ramp(to);
	const at = lightness(rgb);
	const first = source[0] as { at: number };
	const last = source.at(-1) as { at: number };
	// Position along the old ramp, 0 at its first anchor and 1 at its last,
	// then the same position along the new one. Matching by rank keeps two
	// anchors that sit close together (a surface and its hover) apart.
	let position = 0;
	if (at <= first.at) position = 0;
	else if (at >= last.at) position = source.length - 1;
	else
		for (let index = 0; index < source.length - 1; index++) {
			const low = source[index] as { at: number };
			const high = source[index + 1] as { at: number };
			if (at >= low.at && at <= high.at) {
				position =
					index + (high.at === low.at ? 0 : (at - low.at) / (high.at - low.at));
				break;
			}
		}
	const whole = Math.floor(position);
	const part = position - whole;
	const low = (target[whole] as { rgb: Rgb }).rgb;
	const high = (target[Math.min(whole + 1, target.length - 1)] as { rgb: Rgb })
		.rgb;
	return [
		low[0] + (high[0] - low[0]) * part,
		low[1] + (high[1] - low[1]) * part,
		low[2] + (high[2] - low[2]) * part,
	];
}

const ACCENT_KEY_SET = new Set(Object.values(ACCENT_KEYS).flat());

/**
 * The colours of a theme, recoloured from one accent and grey to another.
 * Accent roles are set by key; every other neutral colour moves along the grey
 * ramp; saturated colours (errors, warnings, diff and chart colours) and
 * anything that is not a plain hex stay as they are.
 */
export function recolour(
	colors: Record<string, string>,
	from: { accent: Accent; grey: Grey },
	to: { accent: Accent; grey: Grey },
): Record<string, string> {
	const result: Record<string, string> = {};
	// Nothing about the grey is to change: leave every neutral colour exactly
	// as it is (a remap onto the same ramp would still nudge values that do
	// not sit on one of its anchors).
	const moveGrey = from.grey !== to.grey;
	for (const [key, value] of Object.entries(colors)) {
		const parsed = parse(value);
		if (!parsed) {
			result[key] = value;
			continue;
		}
		if (ACCENT_KEY_SET.has(key)) {
			const role = (Object.keys(ACCENT_KEYS) as Array<keyof Accent>).find(
				(candidate) => ACCENT_KEYS[candidate].includes(key),
			) as keyof Accent;
			const target = parse(to.accent[role]) as { rgb: Rgb };
			result[key] = format(target.rgb, parsed.alpha);
			continue;
		}
		if (moveGrey && saturation(parsed.rgb) < 0.3)
			result[key] = format(
				remapGrey(parsed.rgb, from.grey, to.grey),
				parsed.alpha,
			);
		else result[key] = value;
	}
	return result;
}

export type ThemeColorChoice = { accent: string; grey: string };

/** What a choice changes in the shipped theme of one mode: only the keys whose
 * colour differs, so the defaults change nothing. */
export function themeDifferences(
	base: Record<string, string>,
	mode: ThemeMode,
	choice: ThemeColorChoice,
): Record<string, string> {
	const accent = ACCENTS[choice.accent] ?? ACCENTS[DEFAULT_ACCENT];
	const grey = GREYS[choice.grey] ?? GREYS[DEFAULT_GREY];
	const recoloured = recolour(
		base,
		{
			accent: (ACCENTS[DEFAULT_ACCENT] as AccentChoice)[mode],
			grey: (GREYS[DEFAULT_GREY] as GreyChoice)[mode],
		},
		{
			accent: (accent as AccentChoice)[mode],
			grey: (grey as GreyChoice)[mode],
		},
	);
	const changed: Record<string, string> = {};
	for (const [key, value] of Object.entries(recoloured))
		if (value.toLowerCase() !== base[key]?.toLowerCase()) changed[key] = value;
	return changed;
}

/**
 * Rewrites `workbench.colorCustomizations` for a choice: removes the keys this
 * feature wrote before, adds what the choice changes, and leaves everything
 * else the person set alone. Returns the new value and the keys now owned.
 */
export function applyChoice(
	current: Record<string, unknown> | undefined,
	owned: Record<string, string[]>,
	bases: Record<ThemeMode, Record<string, string>>,
	choice: ThemeColorChoice,
): { value: Record<string, unknown>; owned: Record<string, string[]> } {
	const value: Record<string, unknown> = { ...(current ?? {}) };
	const nextOwned: Record<string, string[]> = {};
	for (const mode of ["dark", "light"] as const) {
		const scope = THEME_SCOPES[mode];
		const scoped = {
			...((value[scope] as Record<string, string> | undefined) ?? {}),
		};
		for (const key of owned[scope] ?? []) delete scoped[key];
		const changes = themeDifferences(bases[mode], mode, choice);
		for (const [key, color] of Object.entries(changes)) scoped[key] = color;
		nextOwned[scope] = Object.keys(changes);
		if (Object.keys(scoped).length) value[scope] = scoped;
		else delete value[scope];
	}
	return { value, owned: nextOwned };
}
