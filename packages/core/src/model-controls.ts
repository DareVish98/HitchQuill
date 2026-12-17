/**
 * Which models an organisation lets its people use.
 *
 * An admin switches models off: one at a time, or a whole family (Anthropic,
 * OpenAI, xAI...) or "all open-source models". Everything not switched off stays
 * available, including models the provider adds later. That is the point of a
 * deny list here: the admin does not have to keep up with the provider's catalogue.
 *
 * Shared by the control plane (which stores and validates the setting), the
 * daemon (which hides and refuses disabled models) and the admin UI's server
 * side (which says which family a model belongs to), so all of them agree.
 */

export type ModelGroupKey =
	| "anthropic"
	| "openai"
	| "google"
	| "xai"
	| "meta"
	| "mistral"
	| "deepseek"
	| "qwen"
	| "open-other"
	| "other";

export type ModelGroup = {
	key: ModelGroupKey;
	label: string;
	/** What it covers, in a few words, for the admin screen. */
	description: string;
	/** Open-weights family: also switched off by the "open-source" umbrella. */
	openSource: boolean;
};

export const MODEL_GROUPS: readonly ModelGroup[] = [
	{
		key: "anthropic",
		label: "Anthropic",
		description: "Claude models",
		openSource: false,
	},
	{
		key: "openai",
		label: "OpenAI",
		description: "GPT and o-series models",
		openSource: false,
	},
	{
		key: "google",
		label: "Google",
		description: "Gemini models",
		openSource: false,
	},
	{
		key: "xai",
		label: "xAI",
		description: "Grok models",
		openSource: false,
	},
	{
		key: "meta",
		label: "Meta",
		description: "Llama models",
		openSource: true,
	},
	{
		key: "mistral",
		label: "Mistral",
		description: "Mistral and Mixtral models",
		openSource: true,
	},
	{
		key: "deepseek",
		label: "DeepSeek",
		description: "DeepSeek models",
		openSource: true,
	},
	{
		key: "qwen",
		label: "Qwen",
		description: "Alibaba's Qwen models",
		openSource: true,
	},
	{
		key: "open-other",
		label: "Other open-source",
		description: "Gemma, gpt-oss, DBRX, Phi, Kimi, GLM and similar",
		openSource: true,
	},
	{
		key: "other",
		label: "Unrecognised",
		description: "Models HitchQuill cannot place in a family",
		openSource: false,
	},
];

/** Switches off every open-weights family at once. */
export const OPEN_SOURCE_UMBRELLA = "open-source";

/** What an admin may put in `disabledGroups`. */
export const DISABLEABLE_GROUPS: readonly string[] = [
	...MODEL_GROUPS.map((group) => group.key),
	OPEN_SOURCE_UMBRELLA,
];

/** The setting itself. Empty lists mean nothing is switched off. */
export type ModelControls = {
	disabledGroups: string[];
	disabledModels: string[];
};

export const NO_MODEL_CONTROLS: ModelControls = {
	disabledGroups: [],
	disabledModels: [],
};

const PREFIXES =
	/^(?:databricks-|system\.ai\.|global\.|us\.|eu\.|apac\.|anthropic\.|openai\.|google\.|meta\.|mistral\.|xai\.|[a-z][a-z0-9_-]*?[_-](?=(?:claude|gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|meta-llama|qwen|mistral|mixtral)(?:[-_.\d]|$)))/;

/**
 * One spelling for a model, so the same model reached by different names is the
 * same model: `databricks-claude-opus-5-5`, a workspace's `team_claude-opus-5-5` and
 * `global.anthropic.claude-opus-5-5` and the Unity AI Gateway's
 * `system.ai.claude-opus-5-5` all become `claude-opus-5-5`, and
 * `gpt-5.6-sol` and `team_gpt-5_6-sol` both become `gpt-5-6-sol`.
 */
export function canonicalModelId(id: string): string {
	let value = String(id).trim().toLowerCase();
	for (let guard = 0; guard < 6; guard++) {
		const stripped = value.replace(PREFIXES, "");
		if (stripped === value) break;
		value = stripped;
	}
	return value
		.replace(/[._/\s]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-|-$/g, "");
}

/** The family a model belongs to. Open-weights lookalikes come before the
 * commercial family they resemble (gpt-oss is open, gpt-5 is not). */
export function modelGroupOf(id: string): ModelGroupKey {
	const model = canonicalModelId(id);
	if (
		/gpt-?oss|gemma|dbrx|(?:^|-)phi-?\d|olmo|falcon|glm|kimi|minimax|nemotron|granite|internlm/.test(
			model,
		)
	)
		return "open-other";
	if (/claude|anthropic/.test(model)) return "anthropic";
	if (/(?:^|-)gpt-?\d|chatgpt|openai|codex|(?:^|-)o[134](?:-|$)/.test(model))
		return "openai";
	if (/gemini|google/.test(model)) return "google";
	if (/grok|(?:^|-)xai(?:-|$)/.test(model)) return "xai";
	if (/llama/.test(model)) return "meta";
	if (/mistral|mixtral|codestral|pixtral/.test(model)) return "mistral";
	if (/deepseek/.test(model)) return "deepseek";
	if (/qwen|qwq/.test(model)) return "qwen";
	return "other";
}

/** The group keys that cover a model: its family, and the open-source umbrella
 * when the family is open-weights. */
export function modelGroupsOf(id: string): string[] {
	const family = modelGroupOf(id);
	const group = MODEL_GROUPS.find((item) => item.key === family);
	return group?.openSource ? [family, OPEN_SOURCE_UMBRELLA] : [family];
}

function matches(entry: string, model: string): boolean {
	const pattern = canonicalModelId(entry.replaceAll("*", "\u0000"));
	if (!pattern.includes("\u0000")) return pattern === model;
	// A "*" matches any run of characters: "claude-opus-*", "*-mini".
	const source = pattern
		.split("\u0000")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${source}$`).test(model);
}

export type DisabledBy = { by: "model" | "group"; match: string };

/** Why a model is switched off, or undefined when it may be used. */
export function modelDisabledBy(
	controls: ModelControls | undefined,
	id: string | undefined,
): DisabledBy | undefined {
	if (!controls || !id) return undefined;
	const model = canonicalModelId(id);
	if (!model) return undefined;
	for (const entry of controls.disabledModels)
		if (entry.trim() && matches(entry, model))
			return { by: "model", match: entry };
	const groups = modelGroupsOf(id);
	for (const group of controls.disabledGroups)
		if (groups.includes(group)) return { by: "group", match: group };
	return undefined;
}

export function isModelDisabled(
	controls: ModelControls | undefined,
	id: string | undefined,
): boolean {
	return modelDisabledBy(controls, id) !== undefined;
}

/** The models people may choose: the list with the switched-off ones removed. */
export function filterEnabledModels<T extends { id: string }>(
	controls: ModelControls | undefined,
	models: T[],
): T[] {
	if (!controls) return models;
	return models.filter((model) => !isModelDisabled(controls, model.id));
}

/** What a person is told when they reach a model that is switched off. */
export function modelDisabledMessage(
	id: string,
	why: DisabledBy | undefined,
): string {
	const label =
		why?.by === "group"
			? (MODEL_GROUPS.find((group) => group.key === why.match)?.label ??
				(why.match === OPEN_SOURCE_UMBRELLA ? "Open-source" : why.match))
			: undefined;
	return `${id} has been turned off by your administrator${
		label ? ` (${label} models)` : ""
	}. Choose another model.`;
}

/** Trims, de-duplicates and bounds an admin's input. */
export function normalizeModelControls(input: {
	disabledGroups?: string[];
	disabledModels?: string[];
}): ModelControls {
	const unique = (values: string[] | undefined, max: number) =>
		[
			...new Set((values ?? []).map((value) => value.trim()).filter(Boolean)),
		].slice(0, max);
	return {
		disabledGroups: unique(input.disabledGroups, 32).filter((group) =>
			DISABLEABLE_GROUPS.includes(group),
		),
		disabledModels: unique(input.disabledModels, 500),
	};
}
