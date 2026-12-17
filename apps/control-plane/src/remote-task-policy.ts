import { z } from "zod";
import {
	RUN_LOG_DEFAULT_RETENTION_DAYS,
	RUN_LOG_MAX_RETENTION_DAYS,
} from "./run-logs.js";

/**
 * What an admin decides about commands in cloud-task pods, for everyone in the
 * organisation. It overrides the deployment's own setting
 * (`HITCHQUILL_REMOTE_TASKS_ALLOW_COMMANDS`), and is read when a task starts, so a
 * change applies to the next task, not to ones already running.
 *
 * - `commands`: "default" uses the deployment's setting, "allow" lets tasks run
 *   commands, "deny" refuses every command.
 * - `programs`: the commands available in pods. Empty means no list. With a list,
 *   only these programs run (and they run even where the deployment's setting
 *   would not have allowed commands); anything else is refused, not asked about,
 *   because the admin has already said what is available.
 * - `logRetentionDays`: how long what a task printed is kept after it runs,
 *   0 (keep none) to 30. Left out, it is the default (7 days).
 */
export const COMMAND_NAME = /^[A-Za-z0-9._+@-]{1,64}$/;

export const RemoteTaskPolicyInput = z
	.object({
		commands: z.enum(["default", "allow", "deny"]),
		programs: z.array(z.string().trim().regex(COMMAND_NAME)).max(200),
		logRetentionDays: z
			.number()
			.int()
			.min(0)
			.max(RUN_LOG_MAX_RETENTION_DAYS)
			.optional(),
		/** The version the admin was looking at; a newer one means someone else saved first. */
		expectedVersion: z.number().int().nonnegative().optional(),
	})
	.strict();

export type RemoteTaskPolicyInputType = z.infer<typeof RemoteTaskPolicyInput>;

export type RemoteTaskPolicy = {
	commands: "default" | "allow" | "deny";
	programs: string[];
	logRetentionDays: number;
};

export const DEFAULT_REMOTE_TASK_POLICY: RemoteTaskPolicy = {
	commands: "default",
	programs: [],
	logRetentionDays: RUN_LOG_DEFAULT_RETENTION_DAYS,
};

/** A stored document read back safely: anything unexpected is the default. */
export function readRemoteTaskPolicy(document: unknown): RemoteTaskPolicy {
	if (!document || typeof document !== "object")
		return DEFAULT_REMOTE_TASK_POLICY;
	const value = document as Record<string, unknown>;
	const commands =
		value.commands === "allow" || value.commands === "deny"
			? value.commands
			: "default";
	const programs = Array.isArray(value.programs)
		? [
				...new Set(
					value.programs.filter(
						(name): name is string =>
							typeof name === "string" && COMMAND_NAME.test(name),
					),
				),
			]
		: [];
	const days = value.logRetentionDays;
	const logRetentionDays =
		typeof days === "number" &&
		Number.isInteger(days) &&
		days >= 0 &&
		days <= RUN_LOG_MAX_RETENTION_DAYS
			? days
			: RUN_LOG_DEFAULT_RETENTION_DAYS;
	return { commands, programs, logRetentionDays };
}

/** The list as saved: no repeats, in the order the admin gave. */
export function cleanPrograms(programs: string[]): string[] {
	return [...new Set(programs)];
}
