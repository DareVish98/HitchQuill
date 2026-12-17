export function prepareMemoryRule(draft: string): string {
	const text = draft
		.trim()
		.replace(/^[-*]\s*/, "")
		.replace(/\s+/g, " ");
	if (text.length < 8 || text.length > 500)
		throw new Error("Memory rule must be between 8 and 500 characters.");
	return `- ${text}`;
}

export function memoryRuleDecision(
	previous: string,
	rule: string,
	personal: boolean,
): "duplicate" | "full" | "append" {
	if (
		previous
			.toLowerCase()
			.split("\n")
			.some((line) => line.trim() === rule.toLowerCase())
	)
		return "duplicate";
	if (personal && previous.length + rule.length + 2 > 4_000) return "full";
	return "append";
}
