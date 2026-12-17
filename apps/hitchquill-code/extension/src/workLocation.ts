// Pure helpers for the per-chat work location UI. Nothing here imports
// `vscode`, so the picker/chip/status-bar logic stays unit-testable.
import type { WorkLocation } from "@hitchquill/protocol";

/** The pre-send choice stored in a chat's draft and sent with its first prompt. */
export type WorkLocationChoice = {
	mode: WorkLocation["mode"];
	/** "I'll name it": the sanitized slug. Undefined means "Use issue and task name". */
	worktreeName?: string;
	baseRef?: string;
	/** For mode "existing": the worktree the user picked. */
	existingPath?: string;
	existingBranch?: string;
};

export type WorktreeEntry = {
	path: string;
	branch?: string;
	head?: string;
	detached: boolean;
	bare: boolean;
};

export type PromptWorkLocation = {
	mode?: WorkLocation["mode"];
	baseRef?: string;
	worktreeName?: string;
	branchPrefix?: string;
	worktreeDefault?: "new" | "shared";
	takeover?: boolean;
};

/** Restrict a user-typed worktree name to [a-z0-9-]. */
export function sanitizeWorktreeName(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60)
		.replace(/-+$/g, "");
}

/** Normalise an untrusted choice coming back from the webview. */
export function normalizeWorkLocationChoice(
	value: unknown,
): WorkLocationChoice | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	const mode = raw.mode;
	if (mode !== "new" && mode !== "existing" && mode !== "shared")
		return undefined;
	const text = (field: unknown, max = 200): string | undefined =>
		typeof field === "string" && field.trim()
			? field.trim().slice(0, max)
			: undefined;
	if (mode === "existing") {
		const existingPath = text(raw.existingPath, 4096);
		const existingBranch = text(raw.existingBranch);
		if (!existingPath || !existingBranch) return undefined;
		return { mode, existingPath, existingBranch };
	}
	if (mode === "shared") return { mode };
	const choice: WorkLocationChoice = { mode };
	const name =
		typeof raw.worktreeName === "string"
			? sanitizeWorktreeName(raw.worktreeName)
			: "";
	if (name) choice.worktreeName = name;
	const baseRef = text(raw.baseRef);
	if (baseRef && !/^-|\s/.test(baseRef)) choice.baseRef = baseRef;
	return choice;
}

/** Fields forwarded with the first prompt of a chat. */
export function promptWorkLocationFor(
	choice: WorkLocationChoice | undefined,
	settings: { worktreeDefault: "new" | "shared"; branchPrefix: string },
): PromptWorkLocation {
	const base: PromptWorkLocation = {
		branchPrefix: settings.branchPrefix,
		worktreeDefault: settings.worktreeDefault,
	};
	if (!choice || choice.mode === "existing") return base;
	// Choosing automatic isolation is a policy, not an immediate allocation.
	if (choice.mode === "new" && !choice.worktreeName)
		return {
			...base,
			worktreeDefault: "new",
			...(choice.baseRef ? { baseRef: choice.baseRef } : {}),
		};
	base.mode = choice.mode;
	if (choice.mode === "new") {
		if (choice.baseRef) base.baseRef = choice.baseRef;
		if (choice.worktreeName) base.worktreeName = choice.worktreeName;
	}
	return base;
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktreeList(output: string): WorktreeEntry[] {
	const entries: WorktreeEntry[] = [];
	for (const block of output.split(/\n\s*\n/)) {
		const entry: WorktreeEntry = { path: "", detached: false, bare: false };
		for (const line of block.split("\n")) {
			if (line.startsWith("worktree ")) entry.path = line.slice(9).trim();
			else if (line.startsWith("HEAD ")) entry.head = line.slice(5).trim();
			else if (line.startsWith("branch "))
				entry.branch = line
					.slice(7)
					.trim()
					.replace(/^refs\/heads\//, "");
			else if (line.trim() === "detached") entry.detached = true;
			else if (line.trim() === "bare") entry.bare = true;
		}
		if (entry.path) entries.push(entry);
	}
	return entries;
}

/** Where a worktree came from, so the picker can fold the ones that are noise. */
export type WorktreeGroup = "yours" | "codex" | "claude" | "automatic";

export type WorktreeOption = {
	path: string;
	branch: string;
	/** Another chat is attached to this worktree. */
	inUse: boolean;
	inUseBy?: string;
	current: boolean;
	group: WorktreeGroup;
	/** Short label for the row: a task name for automatic worktrees. */
	label: string;
	/** Path with the home folder shortened to `~`. */
	displayPath: string;
};

/**
 * Readable name for an automatic worktree: `hitchquill/task-fix-opener-tests-3f9a`
 * becomes "Fix opener tests". Old id-based names (`task-call_1LjANk…`) and
 * orchestration or follow-up ids have nothing to read, so they keep the branch.
 */
export function automaticWorktreeLabel(branch: string): string {
	const leaf = branch.replace(/^hitchquill\//, "");
	const match = /^task-((?:[a-z0-9]+-)*[a-z0-9]+)-[0-9a-f]{4}$/.exec(leaf);
	if (!match?.[1] || /^call/.test(match[1])) return branch;
	const words = match[1].replace(/-/g, " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Replace a leading home directory with `~`. */
export function shortenPath(path: string, home?: string): string {
	const base = home?.replace(/\/+$/, "");
	if (base && (path === base || path.startsWith(`${base}/`)))
		return `~${path.slice(base.length)}`;
	return path;
}

/**
 * Sort a worktree into a group. HitchQuill's own sub-agent, follow-up and
 * orchestration worktrees are "automatic"; folders under `.codex` or `.claude`
 * (or branches with those prefixes) belong to those tools; the rest are yours.
 */
export function classifyWorktree(entry: {
	path: string;
	branch: string;
}): WorktreeGroup {
	const branch = entry.branch;
	const leaf = branch.replace(/^hitchquill\//, "");
	if (
		/^(task|orchestration|followup)-/.test(leaf) &&
		(branch.startsWith("hitchquill/") ||
			/\/\.hitchquill\/worktrees\//.test(entry.path))
	)
		return "automatic";
	if (/\/\.codex\/worktrees\//.test(entry.path) || branch.startsWith("codex/"))
		return "codex";
	if (
		/\/\.claude\/worktrees\//.test(entry.path) ||
		branch.startsWith("claude/") ||
		/\/claude-[^/]*\//.test(entry.path)
	)
		return "claude";
	return "yours";
}

/** Match a worktree against a filter: every word must appear in branch, label or folder. */
export function matchesWorktreeFilter(
	option: Pick<WorktreeOption, "branch" | "label" | "path">,
	filter: string,
): boolean {
	const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return true;
	const haystack =
		`${option.branch} ${option.label} ${option.path}`.toLowerCase();
	return words.every((word) => haystack.includes(word));
}

export const WORKTREE_GROUP_ORDER: WorktreeGroup[] = [
	"yours",
	"codex",
	"claude",
	"automatic",
];

/** Group options in display order, applying the filter. Empty groups are dropped. */
export function groupWorktreeOptions(
	options: WorktreeOption[],
	filter = "",
): Array<{ group: WorktreeGroup; items: WorktreeOption[]; total: number }> {
	const result: Array<{
		group: WorktreeGroup;
		items: WorktreeOption[];
		total: number;
	}> = [];
	for (const group of WORKTREE_GROUP_ORDER) {
		const inGroup = options.filter((option) => option.group === group);
		const items = inGroup.filter((option) =>
			matchesWorktreeFilter(option, filter),
		);
		if (items.length) result.push({ group, items, total: inGroup.length });
	}
	return result;
}

/** Join Git's worktree list with the daemon's per-chat locations. */
export function buildWorktreeOptions(
	entries: WorktreeEntry[],
	locations: Array<{ sessionId: string; workLocation: { path: string } }>,
	currentSessionId?: string,
	currentPath?: string,
	home?: string,
	names: {
		/** Chat titles by session id, for "Used by ...". */
		chats?: ReadonlyMap<string, string>;
		/** Task descriptions by worktree path, for automatic rows. */
		tasks?: ReadonlyMap<string, string>;
	} = {},
): WorktreeOption[] {
	return entries
		.filter((entry) => !entry.bare && entry.branch)
		.map((entry) => {
			const owner = locations.find(
				(item) =>
					item.workLocation.path === entry.path &&
					item.sessionId !== currentSessionId,
			);
			const branch = entry.branch as string;
			const group = classifyWorktree({ path: entry.path, branch });
			return {
				path: entry.path,
				branch,
				inUse: Boolean(owner),
				inUseBy: owner
					? (names.chats?.get(owner.sessionId) ?? "another chat")
					: undefined,
				current: entry.path === currentPath,
				group,
				label:
					names.tasks?.get(entry.path) ??
					(group === "automatic" ? automaticWorktreeLabel(branch) : branch),
				displayPath: shortenPath(entry.path, home),
			};
		});
}

export type ChipState = {
	hidden: boolean;
	text: string;
	shared: boolean;
};

/** Text for the composer chip. `location` is the chat's real location once known. */
export function chipState(input: {
	isGit: boolean;
	location?: Pick<WorkLocation, "mode" | "branch"> | undefined;
	choice?: WorkLocationChoice | undefined;
	worktreeDefault?: "new" | "shared";
}): ChipState {
	if (!input.isGit) return { hidden: true, text: "", shared: false };
	if (input.location) {
		return {
			hidden: false,
			text: input.location.branch,
			shared: input.location.mode === "shared",
		};
	}
	const mode = input.choice?.mode ?? input.worktreeDefault ?? "new";
	if (mode === "shared")
		return { hidden: false, text: "Shared checkout", shared: true };
	if (mode === "existing")
		return {
			hidden: false,
			text: input.choice?.existingBranch ?? "Existing worktree",
			shared: false,
		};
	return {
		hidden: false,
		text: input.choice?.worktreeName ?? "New worktree",
		shared: false,
	};
}

/** Sidebar pill: undefined when the chat has no work location. */
export function branchPill(
	location: Pick<WorkLocation, "mode" | "branch"> | undefined,
): { label: string; tone: "blue" | "amber" } | undefined {
	if (!location?.branch) return undefined;
	return {
		label: location.branch,
		tone: location.mode === "shared" ? "amber" : "blue",
	};
}

export type BranchStatus = {
	ahead: number;
	behind: number;
	dirty: boolean;
};

/** Parse `rev-list --left-right --count @{u}...HEAD` => "<behind>\t<ahead>". */
export function parseAheadBehind(output: string): {
	ahead: number;
	behind: number;
} {
	const [behind, ahead] = output.trim().split(/\s+/).map(Number);
	return {
		ahead: Number.isFinite(ahead) ? (ahead as number) : 0,
		behind: Number.isFinite(behind) ? (behind as number) : 0,
	};
}

/** "⎇ hitchquill/foo  2↑ 0↓ *" */
export function formatStatusBarText(
	branch: string,
	status: Partial<BranchStatus> | undefined,
	shared: boolean,
): string {
	let text = `$(git-branch) ${branch}`;
	if (status) {
		const parts: string[] = [];
		if (status.ahead !== undefined || status.behind !== undefined)
			parts.push(`${status.ahead ?? 0}↑ ${status.behind ?? 0}↓`);
		if (status.dirty) parts.push("*");
		if (parts.length) text += `  ${parts.join(" ")}`;
	}
	if (shared) text += "  (shared)";
	return text;
}

/** Monotonic counter used to drop results of superseded async work. */
export class VersionGate {
	private version = 0;
	/** Start a new generation; every earlier token becomes stale. */
	next(): number {
		this.version += 1;
		return this.version;
	}
	get current(): number {
		return this.version;
	}
	isCurrent(token: number): boolean {
		return token === this.version;
	}
}

/**
 * Best-effort branch status. `run` executes git with the given args in the
 * worktree and rejects on failure. A missing upstream leaves ahead/behind
 * undefined; a failed status leaves dirty undefined.
 */
export async function collectBranchStatus(
	run: (args: string[]) => Promise<string>,
): Promise<Partial<BranchStatus>> {
	const [counts, porcelain] = await Promise.allSettled([
		run(["rev-list", "--left-right", "--count", "@{u}...HEAD"]),
		run(["status", "--porcelain"]),
	]);
	const status: Partial<BranchStatus> = {};
	if (counts.status === "fulfilled") {
		const parsed = parseAheadBehind(counts.value);
		status.ahead = parsed.ahead;
		status.behind = parsed.behind;
	}
	if (porcelain.status === "fulfilled")
		status.dirty = porcelain.value.trim().length > 0;
	return status;
}

/** Text, tooltip and styling for the active chat's status bar item. */
export function branchStatusBarModel(
	location: Pick<
		WorkLocation,
		"mode" | "branch" | "path" | "baseRef" | "baseCommit"
	>,
	status: Partial<BranchStatus> | undefined,
): { text: string; tooltip: string; shared: boolean } {
	const shared = location.mode === "shared";
	const lines = [
		`Branch: ${location.branch}${shared ? " (shared checkout)" : ""}`,
		`Worktree: ${location.path}`,
		`Base: ${location.baseRef} @ ${location.baseCommit.slice(0, 8)}`,
	];
	if (status?.ahead !== undefined || status?.behind !== undefined)
		lines.push(
			`Upstream: ${status.ahead ?? 0} ahead, ${status.behind ?? 0} behind`,
		);
	if (status?.dirty) lines.push("Uncommitted changes present");
	if (shared)
		lines.push(
			"Shared with your open checkout: edits land in your working tree.",
		);
	lines.push("Click for branch and worktree actions.");
	return {
		text: formatStatusBarText(location.branch, status, shared),
		tooltip: lines.join("\n"),
		shared,
	};
}

export type WorktreeMenuAction =
	| "switch"
	| "review"
	| "open"
	| "rename"
	| "discard";

export type WorktreeMenuItem = {
	action: WorktreeMenuAction;
	label: string;
	description?: string;
	disabled: boolean;
};

export const RUN_ACTIVE_DESCRIPTION = "Unavailable while a run is active";

/** Quick-pick entries; rename/discard exist only for chat-created worktrees. */
export function worktreeMenuItems(
	location: Pick<WorkLocation, "mode">,
	running: boolean,
): WorktreeMenuItem[] {
	const blocked = (
		action: WorktreeMenuAction,
		label: string,
		description?: string,
	): WorktreeMenuItem => ({
		action,
		label,
		description: running ? RUN_ACTIVE_DESCRIPTION : description,
		disabled: running,
	});
	const items: WorktreeMenuItem[] = [
		blocked("switch", "Switch branch/worktree"),
		{ action: "review", label: "Review changes", disabled: false },
		{ action: "open", label: "Open in editor", disabled: false },
	];
	if (location.mode === "new") {
		items.push(blocked("rename", "Rename…"));
		items.push(blocked("discard", "Discard worktree…"));
	}
	return items;
}

/** Modal body for discarding a chat worktree. */
export function discardWarning(branch: string, dirty: boolean): string {
	return [
		`Remove the worktree for ${branch}?`,
		dirty
			? "It has UNCOMMITTED changes (including untracked files) that will be permanently lost."
			: "It has no uncommitted changes.",
		"The chat will move to the shared checkout. The branch itself is kept.",
	].join("\n\n");
}

/** The compact location sent to the sidebar for a chat row. */
export function launcherWorkLocation(
	location: Pick<WorkLocation, "mode" | "branch"> | null | undefined,
): { branch: string; mode: WorkLocation["mode"] } | undefined {
	if (!location?.branch) return undefined;
	return { branch: location.branch, mode: location.mode };
}
