/**
 * A one-line, plain version of a markdown message, for a card's preview: no
 * heading marks, bold, code ticks, list bullets or link syntax.
 */
export function plainSnippet(markdown, max = 160) {
	const text = String(markdown ?? "")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		// "## Outcome" then text reads "Outcome: text".
		.replace(/^\s{0,3}#{1,6}\s+(.+?)[:.]?\s*$/gm, "$1:")
		.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
		.replace(/^\s*>\s?/gm, "")
		.replace(/(\*\*|__)(.*?)\1/g, "$2")
		// A message cut mid-phrase leaves its opening mark unclosed.
		.replace(/\*\*|__/g, "")
		.replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, "$1$2")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * What the host stored for a chat's last message can already be cut and
 * flattened ("## Outcome The best…"): the old one-line previews. Their heading
 * marks come back out the same way.
 */
export function plainFlattened(text, max = 160) {
	return plainSnippet(
		String(text ?? "").replace(/(^|\s)#{1,6}\s+(?=\S)/g, "$1"),
		max,
	);
}
