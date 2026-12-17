/**
 * The same model has several endpoint names (databricks-gpt-5-6-sol, a
 * workspace's own team_gpt-5_6-sol, ...). A chat saved under one name should
 * keep working when the catalog HitchQuill lists changes to another.
 */

/** A gateway or workspace prefix in front of a known model family. */
export const ENDPOINT_PREFIX =
	/^(?:[a-z][a-z0-9_-]*?[_-](?=(?:claude|gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|meta-llama|qwen|mistral|mixtral)(?:[-_.\d]|$))|databricks-|hitchquill_)/i;

function stripPrefix(name: string): string {
	return name.replace(ENDPOINT_PREFIX, "");
}

function normalize(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** The listed endpoint that is the same model as `model`, when `model` itself
 * is not listed and exactly one listed name matches. */
export function renamedEndpoint(
	model: string,
	listed: readonly string[],
): string | undefined {
	if (listed.includes(model)) return undefined;
	const wanted = normalize(stripPrefix(model));
	if (!wanted) return undefined;
	const matches = listed.filter(
		(name) => normalize(stripPrefix(name)) === wanted,
	);
	return matches.length === 1 ? matches[0] : undefined;
}
