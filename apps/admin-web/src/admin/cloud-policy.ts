/** What an admin decides about commands in cloud-task pods, for everyone. The
 * server reads it when a task starts. */
export type CommandsMode = "default" | "allow" | "deny";

export type CloudPolicyDoc = {
	commands: CommandsMode;
	/** The commands available in pods. Empty means no list. */
	programs: string[];
	/** How many days what a task printed is kept (0: not kept). */
	logRetentionDays: number;
	/** 0 until an admin saves for the first time. */
	version: number;
	updatedAt?: string;
	updatedBy?: string;
	/** What "use the deployment's setting" means right now. */
	deploymentAllowsCommands: boolean;
	remoteTasksEnabled: boolean;
};

export type Draft = {
	commands: CommandsMode;
	programs: string[];
	logRetentionDays: number;
};

/** The choices for keeping what a task printed, in days (0: not kept). */
export const LOG_RETENTION_CHOICES = [0, 3, 7, 14, 30] as const;

/** The same rule the server applies to each name. */
export const COMMAND_NAME = /^[A-Za-z0-9._+@-]{1,64}$/;
export const MAX_COMMANDS = 200;

/** Everyday build, test and file tools, as a starting point for a list. It
 * leaves out shells, `curl` and other things that can run or fetch anything. */
export const COMMON_COMMANDS = [
	"git",
	"node",
	"npm",
	"npx",
	"pnpm",
	"yarn",
	"corepack",
	"python3",
	"pip",
	"dotnet",
	"cargo",
	"go",
	"java",
	"mvn",
	"gradle",
	"make",
	"ls",
	"cat",
	"head",
	"tail",
	"grep",
	"find",
	"sed",
	"awk",
	"sort",
	"wc",
	"diff",
	"mkdir",
	"cp",
	"mv",
	"rm",
	"touch",
	"chmod",
	"tar",
] as const;

export const draftFromDoc = (doc: CloudPolicyDoc): Draft => ({
	commands: doc.commands,
	programs: [...doc.programs],
	logRetentionDays: doc.logRetentionDays,
});

export function isDirty(draft: Draft, doc: CloudPolicyDoc): boolean {
	return (
		draft.commands !== doc.commands ||
		draft.logRetentionDays !== doc.logRetentionDays ||
		draft.programs.length !== doc.programs.length ||
		draft.programs.some((name, index) => name !== doc.programs[index])
	);
}

/** Names typed or pasted, separated by spaces, commas or lines. */
export function parseEntries(text: string): {
	entries: string[];
	invalid: string[];
} {
	const entries: string[] = [];
	const invalid: string[] = [];
	for (const word of text.split(/[\s,]+/)) {
		if (!word) continue;
		// A path is fine to paste: the program is what is after the last slash.
		const name = word.replace(/^.*\//, "");
		if (COMMAND_NAME.test(name)) {
			if (!entries.includes(name)) entries.push(name);
		} else invalid.push(word);
	}
	return { entries, invalid };
}

export function addEntries(draft: Draft, names: readonly string[]): Draft {
	const programs = [...draft.programs];
	for (const name of names)
		if (!programs.includes(name) && programs.length < MAX_COMMANDS)
			programs.push(name);
	return { ...draft, programs };
}

export const removeEntry = (draft: Draft, name: string): Draft => ({
	...draft,
	programs: draft.programs.filter((entry) => entry !== name),
});

export const setMode = (draft: Draft, commands: CommandsMode): Draft => ({
	...draft,
	commands,
});

export const setLogRetention = (draft: Draft, days: number): Draft => ({
	...draft,
	logRetentionDays: days,
});

export function savePayload(draft: Draft, doc: CloudPolicyDoc) {
	return {
		commands: draft.commands,
		programs: draft.programs,
		logRetentionDays: draft.logRetentionDays,
		expectedVersion: doc.version,
	};
}

/** What the current choices mean for the next cloud task, in plain sentences. */
export function describeEffect(draft: Draft, doc: CloudPolicyDoc): string[] {
	return [...describeCommands(draft, doc), describeLogs(draft)];
}

export function describeLogs(draft: Draft): string {
	return draft.logRetentionDays === 0
		? "A task's log is not kept: once its machine is gone there is nothing to look back at."
		: `A task's log (what its pod wrote, and what the agent did and its commands printed) is kept for ${draft.logRetentionDays} days so its owner, and the agent in the chat that started it, can look back at it. Secrets are hidden before it is stored, and only the person who started the task can read it.`;
}

function describeCommands(draft: Draft, doc: CloudPolicyDoc): string[] {
	if (draft.commands === "deny")
		return [
			"No cloud task can run a command. Tasks can still read and edit files.",
		];
	if (draft.programs.length > 0)
		return [
			`Cloud tasks can run only ${draft.programs.length === 1 ? "this command" : `these ${draft.programs.length} commands`}, whatever the deployment says. Anything else is refused, and the person is not asked.`,
			"The list says what is available, not what is safe: if it includes something that runs other programs (a shell, node, python), a task can still use that to run anything.",
		];
	if (draft.commands === "allow")
		return [
			"Cloud tasks run commands without asking, with nothing held back. Anything a task runs can read what its machine holds, including the task's own sign-ins.",
		];
	return [
		doc.deploymentAllowsCommands
			? "The deployment lets cloud tasks run commands, so they do, without asking."
			: "The deployment does not let cloud tasks run commands, so a command is refused, or put to the person when their app can ask.",
	];
}

export function changeSummary(draft: Draft, doc: CloudPolicyDoc): string[] {
	const lines: string[] = [];
	if (draft.logRetentionDays !== doc.logRetentionDays)
		lines.push(
			`Keeping task logs: ${retentionLabel(doc.logRetentionDays)} → ${retentionLabel(draft.logRetentionDays)}`,
		);
	if (draft.commands !== doc.commands)
		lines.push(
			`Commands: ${modeLabel(doc.commands)} → ${modeLabel(draft.commands)}`,
		);
	const added = draft.programs.filter((name) => !doc.programs.includes(name));
	const removed = doc.programs.filter((name) => !draft.programs.includes(name));
	if (added.length) lines.push(`Added to the list: ${added.join(", ")}`);
	if (removed.length)
		lines.push(`Removed from the list: ${removed.join(", ")}`);
	return lines;
}

export const retentionLabel = (days: number): string =>
	days === 0 ? "not kept" : `${days} days`;

export function modeLabel(mode: CommandsMode): string {
	return mode === "allow"
		? "allow"
		: mode === "deny"
			? "don't allow"
			: "use the deployment's setting";
}
