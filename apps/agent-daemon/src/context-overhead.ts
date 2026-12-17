import { estimateTokens } from "@hitchquill/core";
import type { ContextUsage } from "@hitchquill/protocol";

type ContextItem = { reason?: string; content: string };

/** Which part of the request a context item belongs to. Attachments the user
 * added are already counted as attachments, so they are not overhead. */
const GROUPS: Array<[RegExp, keyof NonNullable<ContextUsage["overhead"]>]> = [
	[/^repository-instructions/, "instructionTokens"],
	[/^project-knowledge/, "knowledgeTokens"],
	[/^available-(skills|custom-agents)/, "skillTokens"],
	[/^mcp-/, "mcpTokens"],
];

/**
 * Estimates what a model call carries besides the conversation: the system
 * prompt, the native tool schemas, and the catalogs the daemon injects (MCP
 * tools, skills and agents, repository instructions, project knowledge).
 */
export function contextOverhead(input: {
	systemPrompt: string;
	tools: unknown;
	context: ContextItem[];
}): NonNullable<ContextUsage["overhead"]> {
	const overhead = {
		systemPromptTokens: estimateTokens(input.systemPrompt),
		toolTokens: estimateTokens(JSON.stringify(input.tools ?? [])),
		mcpTokens: 0,
		skillTokens: 0,
		instructionTokens: 0,
		knowledgeTokens: 0,
	};
	for (const item of input.context) {
		const group = GROUPS.find(([pattern]) =>
			pattern.test(item.reason ?? ""),
		)?.[1];
		if (group) overhead[group] += estimateTokens(item.content);
	}
	return overhead;
}
