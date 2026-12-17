import { basename } from "node:path";

/** A cloud task covers one repository: one repository, one base ref, one task
 * branch and one merge request. A plan that reaches into other repositories
 * cannot be run as a single cloud task; it becomes one task per repository. */

export interface PlanRepo {
	/** The repository's folder (its top level), or the path the plan named when
	 * it is not a repository this computer has. */
	path: string;
	name: string;
	/** False when a cloud task cannot target it: not a checkout on this
	 * computer, or one without a remote the cloud can clone. */
	reachable: boolean;
	/** Why it is not reachable, as a sentence. */
	reason?: string;
}

/** Absolute (or ~/) paths a plan names, in order, once each. A path inside a
 * fenced or inline code span counts the same as one in prose. */
export function planAbsolutePaths(plan: string): string[] {
	const found = new Set<string>();
	const pattern =
		/(?:^|[\s`"'(<[=:,])((?:~|\/(?:Users|home|opt|srv|var|mnt|workspace|work|src|repos?)[^\s`"')>\],;:]*)?(?:\/[^\s`"')>\],;:*]+)+)/g;
	for (const match of plan.matchAll(pattern)) {
		const raw = match[1]?.replace(/[.,;:]+$/, "");
		if (!raw || raw.length < 4) continue;
		// A path with fewer than three segments is a system folder, not a repo.
		if (raw.split("/").filter(Boolean).length < 3 && !raw.startsWith("~"))
			continue;
		found.add(raw);
	}
	return [...found];
}

const inside = (path: string, root: string): boolean =>
	path === root || path.startsWith(`${root.replace(/\/+$/, "")}/`);

export interface RepoResolver {
	/** The top level of the repository holding a path, or undefined when the
	 * path is not inside one on this computer. */
	root(path: string): Promise<string | undefined>;
	/** True when the repository has a remote a cloud task can clone. */
	hasRemote(root: string): Promise<boolean>;
	home: string;
}

/** The repositories other than the chat's own that a plan names by path. The
 * chat's own checkouts (and its worktrees) never count. */
export async function otherReposInPlan(
	plan: string,
	ownRoots: string[],
	resolver: RepoResolver,
): Promise<PlanRepo[]> {
	const repos = new Map<string, PlanRepo>();
	for (const named of planAbsolutePaths(plan)) {
		const path = named.startsWith("~") ? resolver.home + named.slice(1) : named;
		if (ownRoots.some((root) => inside(path, root))) continue;
		const root = await resolver.root(path);
		if (root && ownRoots.some((own) => inside(root, own) || own === root))
			continue;
		if (!root) {
			// Not a checkout here: group by the first three segments, which is
			// where a repository usually sits (/Users/me/repo).
			const guess = `/${path.split("/").filter(Boolean).slice(0, 3).join("/")}`;
			if (!repos.has(guess))
				repos.set(guess, {
					path: guess,
					name: basename(guess),
					reachable: false,
					reason: `${guess} is not a Git checkout on this computer, so a cloud task cannot start from it.`,
				});
			continue;
		}
		if (repos.has(root)) continue;
		const remote = await resolver.hasRemote(root);
		repos.set(root, {
			path: root,
			name: basename(root),
			reachable: remote,
			...(remote
				? {}
				: {
						reason: `${basename(root)} has no remote the cloud can clone, so a cloud task cannot start from it.`,
					}),
		});
	}
	return [...repos.values()];
}

/** What the model is told when a plan reaches into other repositories. The
 * plan is still shown: the card's cloud option becomes "one task per repo". */
export const repoNames = (repos: PlanRepo[]): string =>
	repos.map((repo) => `${repo.name} (${repo.path})`).join(", ");

/** The instruction the card's "Split into cloud tasks" hands the model. */
export function splitIntoCloudTasksInstruction(
	repos: PlanRepo[],
	ownName: string,
): string {
	const lines = [
		`Run this plan as cloud tasks, one per repository. A cloud task covers exactly one repository, so it cannot do ${ownName} and ${repos.map((repo) => repo.name).join(", ")} together.`,
		"Call propose_cloud_task once for each repository that has changes in the plan, passing its folder as repository (leave it out for this chat's own repository). Each call gets its own objective with the files or area, the change, the verification steps and a budget_usd sized to that part. A cloud worker cannot see this chat or the other repositories, so copy every shared contract (schemas, event names, field and result shapes, rollout order) word for word into every brief, and state in each brief which task comes before or after it.",
	];
	const blocked = repos.filter((repo) => !repo.reachable);
	if (blocked.length)
		lines.push(
			`A cloud task cannot target ${blocked.map((repo) => `${repo.name} (${repo.reason ?? "unreachable"})`).join("; ")}. Still call propose_cloud_task for it with repository set, so the card flags it and offers running that part locally from a worktree in that repository; never drop it.`,
		);
	return lines.join(" ");
}
