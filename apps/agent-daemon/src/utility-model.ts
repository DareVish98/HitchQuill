import type { ProviderModel } from "@hitchquill/protocol";

/**
 * The model for side work that does not need the chat's main model: chat
 * titles, folder suggestions, rolling summaries, commit messages and the
 * follow-up router. Configured with `hitchquill.models.utility`
 * (HITCHQUILL_UTILITY_MODEL):
 *  - an endpoint name: always use it;
 *  - "same": always use the caller's model (the chat's own);
 *  - empty / "auto" (default): the cheapest-class endpoint the provider
 *    lists (Haiku, then Flash, then a GPT mini/nano), else the caller's.
 *
 * Shared by every side-work call site so they all pick the same model.
 */

const CANDIDATES = [
	/haiku/i,
	/flash/i,
	/gpt[\w.-]*-(?:mini|nano)\b|gpt[\w.-]*(?:mini|nano)/i,
	/\b(?:mini|lite|small)\b|[_-](?:mini|lite|small)(?:[_-]|$)/i,
];

function available(state: string | undefined): boolean {
	return (
		!state ||
		!/not.?ready|offline|failed|stopped|deleted|unavailable/i.test(state)
	);
}

/** The cheapest-class chat endpoint in `models`, if any. */
export function cheapestUtilityCandidate(
	models: Array<Pick<ProviderModel, "id" | "state" | "supportsChat">>,
): string | undefined {
	const usable = models.filter(
		(model) =>
			model.supportsChat !== false &&
			available(model.state) &&
			!/embed|rerank|image|vision-only|tts|whisper|guard/i.test(model.id),
	);
	for (const pattern of CANDIDATES) {
		const match = usable.find((model) => pattern.test(model.id));
		if (match) return match.id;
	}
	return undefined;
}

function configured(env: NodeJS.ProcessEnv): string {
	return env.HITCHQUILL_UTILITY_MODEL?.trim() ?? "";
}

const LIST_WAIT_MS = 1_500;
let listed: Promise<ProviderModel[]> | undefined;
let listedFrom: unknown;

/**
 * Resolves the utility model. `fallback` is the model the call site would
 * otherwise use. Listing failures fall back silently: side work must never
 * fail because model discovery did.
 */
export async function utilityModel(
	fallback: string | undefined,
	provider?: { listModels?: () => Promise<ProviderModel[]> },
	env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
	const setting = configured(env);
	if (setting && setting !== "auto")
		return setting === "same" ? fallback : setting;
	if (!provider?.listModels) return fallback;
	if (listedFrom !== provider) {
		listedFrom = provider;
		listed = provider.listModels().catch(() => []);
	}
	try {
		// Never hold side work up on discovery: until the list arrives, use
		// the fallback (later calls get the cached list).
		let timer: NodeJS.Timeout | undefined;
		const models = await Promise.race([
			listed,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), LIST_WAIT_MS);
				timer.unref?.();
			}),
		]).finally(() => clearTimeout(timer));
		return cheapestUtilityCandidate(models ?? []) ?? fallback;
	} catch {
		return fallback;
	}
}

/** Test hook: forget the cached model list. */
export function resetUtilityModelCache(): void {
	listed = undefined;
	listedFrom = undefined;
}
