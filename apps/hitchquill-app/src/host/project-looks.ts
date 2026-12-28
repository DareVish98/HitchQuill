/**
 * What a project's city looks like, the same in every place. A city's look
 * (its kind of district and its colours) is worked out from its repository's
 * files, and a place that has no clone of the repository (the cloud before
 * a Git sign-in, say) would draw every city the same plain way. So the place
 * that has the files sends the look with the project's record (store-sync.ts),
 * and a place drawing that project uses it.
 */
import { type CityLook, cleanCityLook } from "@shell/cityIdentity";
import type { HostContext } from "./types.js";

/** Looks other places sent, by project key. Kept here, never sent on. */
export const PROJECT_LOOKS = "store.projectLooks";
/** store-sync.ts's own state: `aliases` maps a folder to the project it
 * stands in for. */
const STORE_STATE = "store.state";

export type ProjectLook = { look: CityLook; summary?: string };

/** A look as a record carries it, when it is one this app can draw. */
export function readProjectLook(value: unknown): ProjectLook | undefined {
	if (!value || typeof value !== "object") return undefined;
	const item = value as Record<string, unknown>;
	const look = item.look as Record<string, unknown> | undefined;
	if (!look || typeof look !== "object" || typeof look.purpose !== "string")
		return undefined;
	const palette = look.palette as Record<string, unknown> | undefined;
	if (!palette || typeof palette !== "object") return undefined;
	return {
		look: look as unknown as CityLook,
		...(typeof item.summary === "string" && item.summary
			? { summary: item.summary.slice(0, 500) }
			: {}),
	};
}

/** The look another place sent for the project a city is (or stands in for). */
export function projectLookFor(
	context: HostContext,
	key: string,
	roots: readonly string[],
): ProjectLook | undefined {
	const looks =
		context.settings.get<Record<string, ProjectLook>>(PROJECT_LOOKS) ?? {};
	const aliases =
		context.settings.get<{ aliases?: Record<string, string> }>(STORE_STATE)
			?.aliases ?? {};
	for (const root of roots) {
		const project = aliases[root];
		if (project && looks[project]) return looks[project];
	}
	return looks[key];
}

/**
 * A city drawn with its project's look from elsewhere, when this place could
 * only guess it (no facts from the files: the plain "general" look). A look
 * worked out here from the files, or one the person chose, is kept.
 */
export function withProjectLook<
	T extends {
		key: string;
		roots: readonly string[];
		look: CityLook;
		summary?: string;
	},
>(context: HostContext, city: T, chosen = false): T {
	if (chosen || city.look.purpose !== "general" || city.summary) return city;
	const sent = projectLookFor(context, city.key, city.roots);
	if (!sent) return city;
	return {
		...city,
		look: cleanCityLook(sent.look, city.look),
		...(sent.summary ? { summary: sent.summary } : {}),
	};
}

/** Keeps a project's look as another place sent it. */
export async function rememberProjectLook(
	context: HostContext,
	project: string,
	look: ProjectLook | undefined,
): Promise<void> {
	const looks =
		context.settings.get<Record<string, ProjectLook>>(PROJECT_LOOKS) ?? {};
	const before = JSON.stringify(looks[project] ?? null);
	if (look) looks[project] = look;
	else delete looks[project];
	if (JSON.stringify(looks[project] ?? null) === before) return;
	await context.settings.set(PROJECT_LOOKS, looks);
}
