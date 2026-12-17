import { HitchQuillClient, StdioDaemonTransport } from "@hitchquill/client";
import type { AgentDriver } from "./executor.js";
import { registerMcpServers, type TaskMcpServer } from "./mcp.js";

export type DaemonDriverOptions = {
	/** Path of the bundled daemon entry (`hitchquill-agent.js`). */
	daemonEntry: string;
	workspace: string;
	env: NodeJS.ProcessEnv;
	/** Daemon command policy. The daemon's `always-run` only runs commands
	 * that match an approval grant, so it is not a way to allow everything;
	 * that is the permission mode. */
	commandPolicy?: "always-ask" | "sandbox" | "always-run";
	onStderr?: (data: string) => void;
	/** MCP servers for the agent, registered before its first turn. A function
	 * is asked at that moment, for servers that need a sign-in made earlier. */
	mcpServers?: readonly TaskMcpServer[] | (() => readonly TaskMcpServer[]);
	/** The person approved this task to post messages as them (Slack). Without
	 * it the daemon asks before every post, and nobody is there to answer. */
	allowMessagePosting?: boolean;
	log?: (line: string) => void;
};

/** Drives a local daemon process over stdio, the same way the CLI does. */
export function createDaemonDriver(
	options: DaemonDriverOptions,
): AgentDriver & {
	/** Puts a renewed token where a registered server reads it. */
	setMcpToken(id: string, token: string): Promise<void>;
} {
	const transport = new StdioDaemonTransport({
		command: process.execPath,
		args: [options.daemonEntry],
		cwd: options.workspace,
		env: {
			...options.env,
			HITCHQUILL_COMMAND_POLICY: options.commandPolicy ?? "always-ask",
		},
		onStderr: options.onStderr,
	});
	const client = new HitchQuillClient(transport);
	let mcpReady: Promise<void> | undefined;
	return {
		async setMcpToken(id, token) {
			await mcpReady;
			await client.setMcpToken({ id, token });
		},
		async start(params) {
			// Once, before the first prompt, so the agent has them from turn one.
			const servers =
				typeof options.mcpServers === "function"
					? options.mcpServers()
					: options.mcpServers;
			mcpReady ??= servers?.length
				? registerMcpServers(client, servers, options.log ?? (() => {}))
				: Promise.resolve();
			await mcpReady;
			const handle = await client.prompt({
				sessionId: params.sessionId,
				// The worker already provisioned an isolated, exportable workspace.
				workLocationMode: "shared",
				prompt: params.prompt,
				mode: params.mode,
				permissionMode: params.permissionMode,
				...(params.model ? { model: params.model } : {}),
				...(params.reasoningEffort
					? { reasoningEffort: params.reasoningEffort }
					: {}),
				context: [],
				images: [],
				criteria: [],
				maxFixIterations: 0,
				unattendedEligible: true,
				// The worker reads one turn and stops: its end must be the end of
				// the work, background sub-agents included.
				waitForBackgroundTasks: true,
				...(options.allowMessagePosting ? { allowMessagePosting: true } : {}),
			});
			return {
				sessionId: handle.sessionId,
				runId: handle.runId,
				events: handle.events,
				cancel: () => handle.cancel(),
			};
		},
		async deny(sessionId, runId, requestId, reason) {
			await client.decideApproval({
				sessionId,
				runId,
				requestId,
				decision: "deny",
				choice: "deny",
				reason,
			});
		},
		async pendingApprovals() {
			const { items } = await client.listApprovals();
			return items.map((item) => ({
				sessionId: item.sessionId,
				runId: item.runId,
				requestId: item.requestId,
				effect: item.effect,
				reason: item.reason,
				...(item.command ? { command: item.command } : {}),
				...(item.args ? { args: item.args } : {}),
				...(item.grantOptions ? { grantOptions: item.grantOptions } : {}),
			}));
		},
		async approvePlan(sessionId, requestId) {
			await client.decidePlan({ sessionId, requestId, decision: "approve" });
		},
		async answerClarification(sessionId, runId, requestId, answer) {
			await client.answerClarification({
				sessionId,
				runId,
				requestId,
				...answer,
			});
		},
		async approve(sessionId, runId, requestId, grant) {
			await client.decideApproval({
				sessionId,
				runId,
				requestId,
				decision: "approve",
				choice: grant ? "always" : "this-time",
				...(grant ? { grant: { commandPattern: grant.commandPattern } } : {}),
			});
		},
		async close() {
			await client.stop();
		},
	};
}
