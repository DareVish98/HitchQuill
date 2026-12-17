/** Keep concrete GitLab MR identity even when the title model omits it. */
export function mergeRequestNumber(prompt: string): string | undefined {
	const ids = new Set<string>();
	for (const match of prompt.matchAll(/https?:\/\/[^\s<>"'()]+/g)) {
		try {
			const url = new URL(match[0].replace(/[.,;!?]+$/, ""));
			const id = /\/-\/merge_requests\/(\d+)(?:\/|$)/.exec(url.pathname)?.[1];
			if (id) ids.add(id);
		} catch {
			// Ignore malformed links.
		}
	}
	return ids.size === 1 ? [...ids][0] : undefined;
}

export function titleWithMergeRequestNumber(
	title: string,
	prompt: string,
	maxLength = 80,
): string {
	const id = mergeRequestNumber(prompt);
	const cleaned = title
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[.!?]+$/, "");
	if (!id) return cleaned.slice(0, maxLength);
	const reference = `MR !${id}`;
	let result = cleaned;
	const existing = /\b(?:merge request|MR)\s*[!#]?\d+\b/i;
	if (existing.test(result)) result = result.replace(existing, reference);
	else if (!new RegExp(`(?:!|#)?${id}\\b`).test(result)) {
		if (/\bmerge request\b/i.test(result))
			result = result.replace(/\bmerge request\b/i, reference);
		else if (/\bMR\b/i.test(result))
			result = result.replace(/\bMR\b/i, reference);
		else result = `${result} · ${reference}`;
	}
	if (result.length <= maxLength) return result;
	const suffix = ` · ${reference}`;
	return `${cleaned.slice(0, Math.max(0, maxLength - suffix.length)).trimEnd()}${suffix}`;
}
