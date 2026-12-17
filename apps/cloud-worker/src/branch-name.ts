import type { AgentDriver } from "./executor.js";

/** The longest the naming turn may take. It is one short answer. */
const NAMING_TIMEOUT_MS = 90_000;

/**
 * Whether a branch name the agent proposed can be used. A name that is not
 * safe to push, or that would take over a branch everyone already has, is
 * simply not used: the task keeps its default name.
 */
export function usableBranchName(name: string): boolean {
	if (name.length === 0 || name.length > 120) return false;
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)*$/.test(name))
		return false;
	if (name.includes("..") || /[./]$/.test(name) || name.endsWith(".lock"))
		return false;
	// Never the default branch's usual names, a release line, or our own.
	if (/^(HEAD|main|master|develop|trunk)$/i.test(name)) return false;
	if (/^(release|hotfix)\//i.test(name)) return false;
	return !name.startsWith("hitchquill/start-");
}

/** The branch name in what the agent said, or nothing when it said "default"
 * or anything that is not a name. */
export function parseBranchName(answer: string): string | undefined {
	const line = answer
		.split("\n")
		.map((text) => text.trim())
		.find(Boolean);
	if (!line) return undefined;
	const name = line
		.replace(/^(the )?branch( name)?\s*[:=-]\s*/i, "")
		.replace(/^[`'"“]+|[`'"”.,;]+$/g, "")
		.trim();
	if (/^default$/i.test(name)) return undefined;
	return usableBranchName(name) ? name : undefined;
}

/** Whether the person's memory says anything about branches. When it does not,
 * naming one would be a model call with nothing to follow. */
export function memoryMentionsBranches(memory: string | undefined): boolean {
	return Boolean(memory && /\bbranch(es)?\b/i.test(memory));
}

/**
 * Asks the agent, once and before the work, what to call the task's branch,
 * following whatever the person's memory says about branch names (an alias, a
 * Jira ticket in the task, a brief description). The memory is already in the
 * agent's instructions; this only asks the question. Best effort: a timeout,
 * an error or an answer that is not a usable name leaves the default name.
 */
export async function nameBranch(
	driver: AgentDriver,
	input: { runId: string; objective: string; log?: (line: string) => void },
): Promise<string | undefined> {
	const sessionId = `cloud-${input.runId}-branch`;
	const prompt = [
		"Name the git branch for this task. Follow any rule about branch names in my memory, for example what to do when a Jira ticket is mentioned.",
		"Reply with only the branch name: no quotes, no explanation. If my memory has no rule that applies, reply with exactly: default",
		"",
		"Task:",
		input.objective.slice(0, 2_000),
	].join("\n");
	let handle: Awaited<ReturnType<AgentDriver["start"]>> | undefined;
	const timer = setTimeout(
		() => void handle?.cancel().catch(() => undefined),
		NAMING_TIMEOUT_MS,
	);
	timer.unref?.();
	try {
		handle = await driver.start({
			sessionId,
			prompt,
			mode: "ask",
			permissionMode: "review",
		});
		let said = "";
		for await (const event of handle.events) {
			if (event.type === "text") said += event.text;
			// Nothing here may act: a request for approval is turned down.
			if (event.type === "approval_request")
				await driver
					.deny(
						handle.sessionId,
						handle.runId,
						event.requestId,
						"Only a branch name is wanted.",
					)
					.catch(() => undefined);
		}
		return parseBranchName(said);
	} catch (error) {
		input.log?.(
			`naming the branch failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}
