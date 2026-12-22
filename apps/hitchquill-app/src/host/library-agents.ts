/**
 * Library → Agents (the developer view's section): sub-agent runs, newest
 * first, and the definitions a run can start from. The business view the
 * shell shows leaves it out; it answers here so a developer account works.
 */
import { id } from "./check.js";
import {
	errorText,
	failed,
	homeClient,
	ok,
	type Reply,
} from "./library-common.js";
import { type Handlers, type HostContext, handler } from "./types.js";

type Run = { createdAt?: unknown } & Record<string, unknown>;

export function newestFirst<T extends Run>(runs: T[]): T[] {
	return runs
		.slice()
		.sort((a, b) =>
			String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")),
		);
}

export async function agentsData(context: HostContext) {
	try {
		const client = await homeClient(context);
		const [runs, definitions, custom] = await Promise.all([
			client.listSubagents({ compact: true }).catch(() => []),
			client.listSubagentDefinitions().catch(() => []),
			(
				client.listCustomAgents() as unknown as Promise<{
					agents?: Array<{
						definition: Record<string, unknown>;
						path: string;
						scope: string;
					}>;
					diagnostics?: Array<{ path: string; message: string }>;
				}>
			).catch(() => ({ agents: [], diagnostics: [] })),
		]);
		return {
			runs: newestFirst(runs as Run[]),
			definitions: definitions.map((definition) => ({
				id: definition.id,
				name: definition.name,
				kind: definition.kind,
				readOnly: definition.readOnly,
				...(definition.description
					? { description: definition.description }
					: {}),
				instructions: definition.instructions,
			})),
			custom: (custom.agents ?? []).map((agent) => ({
				id: String(agent.definition.id ?? ""),
				name: String(agent.definition.name ?? agent.definition.id ?? ""),
				scope: agent.scope,
				path: agent.path,
			})),
			diagnostics: custom.diagnostics ?? [],
			daemonRunning: true,
		};
	} catch {
		return {
			runs: [],
			definitions: [],
			custom: [],
			diagnostics: [],
			daemonRunning: false,
		};
	}
}

export const agentHandlers: Handlers = {
	"library.cancelAgent": handler(
		(input) => ({ id: id(input.id, "id") }),
		async ({ id: run }, context): Promise<Reply> => {
			try {
				const { cancelled } = await (await homeClient(context)).cancelSubagent({
					id: run,
				});
				return cancelled
					? ok("Stopped the agent.", ["agents"])
					: failed("That agent had already finished.", ["agents"]);
			} catch (error) {
				return failed(`Couldn't stop the agent: ${errorText(error)}`, [
					"agents",
				]);
			}
		},
	),
	// Starting an agent needs a chat to run under; the app starts agents from
	// a chat, so the Library points there.
	"library.startAgent": handler(
		(input) => ({
			id: input.id === undefined ? undefined : id(input.id, "id"),
		}),
		(): Reply =>
			failed("Start an agent from a chat: ask the chat to use it.", []),
	),
	"library.manageCustomAgents": handler(
		(input) => ({
			id: input.id === undefined ? undefined : id(input.id, "id"),
		}),
		async ({ id: agent }, context): Promise<Reply> => {
			const data = await agentsData(context);
			const path = data.custom.find((item) => item.id === agent)?.path;
			if (!path)
				return failed(
					"Custom agents are files in your project's .hitchquill/agents folder.",
				);
			await context.openExternal(path);
			return {};
		},
	),
};
