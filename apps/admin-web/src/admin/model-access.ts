/**
 * The Model access panel's logic, apart from how it is drawn: the admin's
 * unsaved choices, why a model is off, what saving would change, and the checks
 * that stop a slip from turning off everything.
 *
 * The control plane and every app enforce the saved list with one shared set of
 * rules (packages/core). What is here only has to *show* a draft, so it follows
 * those rules closely enough to label rows, never to decide anything.
 */

export const UMBRELLA = "open-source";

export type ModelGroupInfo = {
	key: string;
	label: string;
	description: string;
	openSource: boolean;
	/** The "all open-source" switch, not a family of its own. */
	umbrella?: boolean;
};

/** A model people have used in the last 90 days. */
export type CatalogRow = {
	/** One spelling per model, however the provider names it. */
	model: string;
	group: string;
	calls: number;
	lastUsedAt?: string;
};

/** What the control plane sends the admin. */
export type ModelControlsDoc = {
	disabledGroups: string[];
	disabledModels: string[];
	/** 0 until an admin saves for the first time. */
	version: number;
	updatedAt?: string;
	updatedBy?: string;
	groups: ModelGroupInfo[];
	catalog: CatalogRow[];
};

/** The admin's choices, saved or not. */
export type Draft = { groups: string[]; models: string[] };

export function draftFromDoc(doc: ModelControlsDoc): Draft {
	return { groups: [...doc.disabledGroups], models: [...doc.disabledModels] };
}

const same = (a: string[], b: string[]) =>
	a.length === b.length &&
	[...a].sort().join("\n") === [...b].sort().join("\n");

export function isDirty(draft: Draft, doc: ModelControlsDoc): boolean {
	return (
		!same(draft.groups, doc.disabledGroups) ||
		!same(draft.models, doc.disabledModels)
	);
}

export function setGroupOff(draft: Draft, key: string, off: boolean): Draft {
	const without = draft.groups.filter((group) => group !== key);
	return { ...draft, groups: off ? [...without, key] : without };
}

/** The same spelling the apps compare models by (display only). */
export function canonical(text: string): string {
	let value = text.trim().toLowerCase();
	for (let guard = 0; guard < 6; guard++) {
		const stripped = value.replace(
			/^(?:databricks-|global\.|us\.|eu\.|apac\.|anthropic\.|openai\.|google\.|meta\.|mistral\.|xai\.)/,
			"",
		);
		if (stripped === value) break;
		value = stripped;
	}
	return value
		.replace(/[._/\s]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-|-$/g, "");
}

/** Does a saved name or pattern ("claude-opus-*") cover this model? */
export function entryCovers(entry: string, model: string): boolean {
	const parts = entry.split("*").map((part) => canonical(part));
	const target = canonical(model);
	if (parts.length === 1) return parts[0] === target;
	const source = parts
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${source}$`).test(target);
}

export type Why =
	| { kind: "model" }
	| { kind: "pattern"; pattern: string }
	| { kind: "group"; label: string }
	| { kind: "umbrella" };

/** Why a model is off in this draft, or undefined when it is on. */
export function whyOff(
	row: CatalogRow,
	draft: Draft,
	groups: ModelGroupInfo[],
): Why | undefined {
	const info = groups.find((group) => group.key === row.group);
	if (draft.groups.includes(row.group))
		return { kind: "group", label: info?.label ?? row.group };
	if (info?.openSource && draft.groups.includes(UMBRELLA))
		return { kind: "umbrella" };
	for (const entry of draft.models)
		if (entryCovers(entry, row.model))
			return canonical(entry) === canonical(row.model) && !entry.includes("*")
				? { kind: "model" }
				: { kind: "pattern", pattern: entry };
	return undefined;
}

/** A family's switch: on, off, or off only because "all open-source" is. */
export function familyState(
	group: ModelGroupInfo,
	draft: Draft,
): "on" | "off" | "off-by-umbrella" {
	if (draft.groups.includes(group.key)) return "off";
	if (group.openSource && draft.groups.includes(UMBRELLA))
		return "off-by-umbrella";
	return "on";
}

export function setModelOff(draft: Draft, model: string, off: boolean): Draft {
	const rest = draft.models.filter(
		(entry) => entry.includes("*") || canonical(entry) !== canonical(model),
	);
	return { ...draft, models: off ? [...rest, model] : rest };
}

export const MAX_ENTRY_LENGTH = 200;

/** Checks a name or pattern the admin typed. Returns the text to keep, or what is wrong. */
export function checkEntry(
	text: string,
	draft: Draft,
): { entry: string } | { error: string } {
	const entry = text.trim();
	if (!entry) return { error: "Type a model name, or a pattern with *." };
	if (entry.length > MAX_ENTRY_LENGTH)
		return { error: `Keep it under ${MAX_ENTRY_LENGTH} characters.` };
	if (!/^[A-Za-z0-9._\-*/:]+$/.test(entry))
		return {
			error:
				"Use letters, digits and . _ - / : only. A * stands for any run of characters.",
		};
	if (entry.replace(/\*/g, "") === "")
		return { error: "That would turn off every model." };
	if (draft.models.some((item) => item.toLowerCase() === entry.toLowerCase()))
		return { error: "That one is already turned off." };
	return { entry };
}

export function addEntry(draft: Draft, entry: string): Draft {
	return { ...draft, models: [...draft.models, entry] };
}

export function removeEntry(draft: Draft, entry: string): Draft {
	return { ...draft, models: draft.models.filter((item) => item !== entry) };
}

/** Saved names and patterns that no model in the list accounts for: models not
 * used yet, and patterns. Shown on their own so they can be removed. */
export function customEntries(draft: Draft, catalog: CatalogRow[]): string[] {
	return draft.models.filter(
		(entry) =>
			entry.includes("*") ||
			!catalog.some((row) => canonical(row.model) === canonical(entry)),
	);
}

/** How many of the models in use this draft turns off. */
export function offCount(
	draft: Draft,
	doc: Pick<ModelControlsDoc, "catalog" | "groups">,
): number {
	return doc.catalog.filter((row) => whyOff(row, draft, doc.groups)).length;
}

/** True when nothing people have used would be left: a slip worth stopping. */
export function turnsOffEverything(
	draft: Draft,
	doc: Pick<ModelControlsDoc, "catalog" | "groups">,
): boolean {
	return (
		doc.catalog.length > 0 &&
		doc.catalog.every((row) => whyOff(row, draft, doc.groups))
	);
}

/** What saving would do, in the admin's words. */
export function changeSummary(draft: Draft, doc: ModelControlsDoc): string[] {
	const lines: string[] = [];
	const label = (key: string) =>
		key === UMBRELLA
			? "all open-source models"
			: `${doc.groups.find((group) => group.key === key)?.label ?? key} models`;
	for (const key of draft.groups)
		if (!doc.disabledGroups.includes(key)) lines.push(`Turn off ${label(key)}`);
	for (const key of doc.disabledGroups)
		if (!draft.groups.includes(key)) lines.push(`Turn on ${label(key)}`);
	for (const entry of draft.models)
		if (!doc.disabledModels.includes(entry)) lines.push(`Turn off ${entry}`);
	for (const entry of doc.disabledModels)
		if (!draft.models.includes(entry)) lines.push(`Turn on ${entry}`);
	return lines;
}

/** The body of the save request. */
export function savePayload(draft: Draft, doc: ModelControlsDoc) {
	return {
		disabledGroups: draft.groups,
		disabledModels: draft.models,
		expectedVersion: doc.version,
	};
}

export function describeWhy(why: Why): string {
	switch (why.kind) {
		case "group":
			return `Off with ${why.label}`;
		case "umbrella":
			return "Off with all open-source";
		case "pattern":
			return `Off by ${why.pattern}`;
		default:
			return "Off";
	}
}
