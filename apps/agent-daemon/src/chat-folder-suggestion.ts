/** Model output is untrusted. Never let it name a folder that was not offered. */
export function parseChatFolderSuggestion(
	raw: string,
	allowedIds: readonly string[],
): { folderId?: string; confidence: number } {
	let parsed: { folderId?: unknown; confidence?: unknown } = {};
	try {
		parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, "").trim());
	} catch {
		return { confidence: 0 };
	}
	const folderId =
		typeof parsed.folderId === "string" && allowedIds.includes(parsed.folderId)
			? parsed.folderId
			: undefined;
	return {
		folderId,
		confidence:
			folderId &&
			typeof parsed.confidence === "number" &&
			Number.isFinite(parsed.confidence)
				? Math.max(0, Math.min(1, parsed.confidence))
				: 0,
	};
}
