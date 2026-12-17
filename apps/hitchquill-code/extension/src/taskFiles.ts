import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
	BUNDLE_MAX_COMPRESSED_BYTES,
	BUNDLE_MAX_UNCOMPRESSED_BYTES,
	type BundlePlan,
	bundleFromPlan,
	formatBytes,
	mergePlans,
	type PackedBundle,
	planBundle,
	planProblem,
} from "@hitchquill/core/task-bundle";

/**
 * Choosing the files a cloud task brings. A task needs none: files are
 * optional and explicit, everywhere a cloud task is made.
 *
 * Nothing leaves this computer until the person has seen the list: they pick
 * files and folders, are told exactly what would be sent, what would stay
 * behind and why, and say yes. The picking and asking are `FilesUi` (the editor
 * supplies the real one), so what is decided here can be tested without it.
 */

/** What every place that makes a cloud task says about its files. */
export const CLOUD_FILES_NOTE =
	"Runs in the cloud. It starts empty unless you add files. The answer comes back as a report.";

export type ConfirmAnswer =
	| "send"
	| "choose"
	| "cancel"
	| { add: string }
	| { skill: string };

export type FilesUi = {
	/** Does this task need any files? (Asked once, where a task has no
	 * repository to start from, or when files were asked for outright.) */
	ask(args: { hasRepository: boolean }): Promise<"none" | "choose" | "cancel">;
	/** Asks which files and folders the task needs; undefined if cancelled. */
	pick(startAt?: string): Promise<string[] | undefined>;
	/** Shows what would be sent and asks. */
	confirm(review: FilesReview): Promise<ConfirmAnswer>;
	/** Says why what was chosen cannot be sent, and offers to choose again.
	 * False: the person gave up. */
	refuse(message: string): Promise<boolean>;
};

export type FilesReview = {
	/** One sentence, as the first line of the dialog. */
	message: string;
	/** The list: what is sent, what is not, and where it goes. */
	detail: string;
	/** Labels for the answers. */
	send: string;
	choose: string;
	/** A file the instructions name that is not chosen but exists: one click adds it. */
	add?: { label: string; path: string };
	/** A skill the instructions name, found on this computer: one click includes it. */
	skill?: { label: string; name: string };
};

/** A path the instructions name that is not among the chosen files. */
export type MissingPath = {
	/** As written in the instructions. */
	mentioned: string;
	/** On this computer ("~/" resolved). */
	path: string;
	exists: boolean;
};

/** How many file names the review lists before saying "and N more". */
const LISTED = 25;

/** The words for a plan: what goes to HitchQuill's server and what stays here. */
export function describePlan(
	plan: BundlePlan,
	what = "cloud task",
	extra: {
		missing?: readonly MissingPath[];
		skills?: readonly string[];
		offerSkill?: string;
	} = {},
): FilesReview {
	const total = formatBytes(plan.totalBytes);
	const lines: string[] = [];
	for (const file of plan.files.slice(0, LISTED))
		lines.push(`  ${file.path}  (${formatBytes(file.size)})`);
	if (plan.files.length > LISTED)
		lines.push(`  …and ${plan.files.length - LISTED} more files`);
	const left = new Map<string, string[]>();
	for (const item of plan.left) {
		const list = left.get(item.reason) ?? [];
		list.push(item.path);
		left.set(item.reason, list);
	}
	const leftLines: string[] = [];
	for (const [reason, paths] of left) {
		const shown = paths.slice(0, 5).join(", ");
		leftLines.push(
			`  ${reason}: ${shown}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}`,
		);
	}
	const warnings = (extra.missing ?? []).map(
		(item) =>
			`  The instructions name ${item.mentioned}, which is not among the files you chose${item.exists ? "" : " (and it is not on this computer)"}.`,
	);
	const addable = extra.missing?.find((item) => item.exists);
	return {
		message: `Send ${plan.files.length} file${plan.files.length === 1 ? "" : "s"} (${total}) to HitchQuill's server for this ${what}?`,
		detail: [
			`These files are uploaded to HitchQuill's server and unpacked in a private pod, where the ${what} works on copies; for each, the task is told the path it has on your computer. Nothing else on this computer is sent, and what it saves comes back as a report and files, not a merge request.`,
			"",
			"Sent:",
			...lines,
			...(extra.skills?.length
				? ["", `Skills included: ${extra.skills.join(", ")}`]
				: []),
			...(leftLines.length
				? [
						"",
						"Not sent (secrets, dependencies and build output are left out):",
						...leftLines,
					]
				: []),
			...(warnings.length ? ["", "Check:", ...warnings] : []),
		].join("\n"),
		send: "Send and start",
		choose: "Choose different files",
		...(addable
			? {
					add: {
						label: `Add ${addable.mentioned}`.slice(0, 60),
						path: addable.path,
					},
				}
			: {}),
		...(extra.offerSkill
			? {
					skill: {
						label: `Include the ${extra.offerSkill} skill`,
						name: extra.offerSkill,
					},
				}
			: {}),
	};
}

// ----------------------------------------------- what the instructions name

/** Absolute and "~/" paths written in the instructions, resolved on this
 * computer. A path the pod cannot have, unless it is among the files. */
export function pathsNamed(prompt: string, home = homedir()): string[] {
	const found = new Set<string>();
	const pattern =
		/(?:^|[\s"'`([<])((?:~\/|\/(?:Users|home|Volumes|opt|var|tmp|mnt|srv|etc|private)\/)[^\s"'`)\]>},;]+)/g;
	for (const match of prompt.matchAll(pattern)) {
		const raw = (match[1] ?? "").replace(/[.:!?]+$/, "");
		if (raw.length < 3) continue;
		found.add(raw.startsWith("~/") ? join(home, raw.slice(2)) : resolve(raw));
	}
	return [...found];
}

/** The paths the instructions name that are not among the files, with whether
 * each exists here (so one click can add it). */
export async function missingPaths(
	prompt: string,
	plan: BundlePlan,
	home = homedir(),
): Promise<MissingPath[]> {
	const out: MissingPath[] = [];
	const shown = (path: string) =>
		path.startsWith(`${home}${sep}`)
			? `~/${path.slice(home.length + 1)}`
			: path;
	for (const path of pathsNamed(prompt, home)) {
		const covered = plan.files.some(
			(file) => file.absolute === path || file.absolute.startsWith(path + sep),
		);
		if (covered) continue;
		const exists = await stat(path).then(
			() => true,
			() => false,
		);
		out.push({ mentioned: shown(path), path, exists });
	}
	return out;
}

/** Where skills live on this computer. */
export const skillFolders = (home = homedir()) => [
	join(home, ".claude", "skills"),
	join(home, ".hitchquill", "skills"),
];

/** Skills the instructions name ("/review", "the review skill", "skill review")
 * that exist on this computer, each a folder with a SKILL.md. */
export async function skillsNamed(
	prompt: string,
	folders: readonly string[] = skillFolders(),
): Promise<Array<{ name: string; dir: string }>> {
	const names = new Set<string>();
	for (const match of prompt.matchAll(
		/(?:^|\s)\/([a-z][a-z0-9_-]{1,40})(?![\w/.-])/gi,
	))
		if (match[1]) names.add(match[1]);
	// "skill review" and "the review skill": two patterns, so one match cannot
	// swallow the other's word ("use skill review").
	for (const pattern of [
		/\bskill\s+[`"']?([a-z][a-z0-9_-]{1,40})\b/gi,
		/\b([a-z][a-z0-9_-]{1,40})\s+skill\b/gi,
	])
		for (const match of prompt.matchAll(pattern))
			if (match[1]) names.add(match[1]);
	const out: Array<{ name: string; dir: string }> = [];
	for (const name of names)
		for (const folder of folders) {
			const dir = join(folder, name);
			const has = await stat(join(dir, "SKILL.md")).then(
				() => true,
				() => false,
			);
			if (has) {
				out.push({ name, dir });
				break;
			}
		}
	return out;
}

// ------------------------------------------------------------- the whole flow

export type PreparedFiles =
	| {
			ok: true;
			/** What the person chose, to remember for next time. */
			paths: string[];
			plan: BundlePlan;
			packed: PackedBundle;
			/** Skills that were included, by name. */
			skills: string[];
	  }
	| { ok: false; cancelled?: true; message: string };

/**
 * Picks (or reuses the remembered choice), plans, shows the list and, on a
 * yes, packs. Reads file content only after the yes.
 */
export async function prepareTaskFiles(args: {
	ui: FilesUi;
	/** Where the picker opens. */
	startAt?: string;
	/** What was chosen last time for this task or folder. */
	remembered?: string[];
	what?: string;
	/** The task's instructions: paths and skills they name are checked. */
	prompt?: string;
	home?: string;
	skillFolders?: readonly string[];
	/** Tests: smaller limits. */
	maxVisited?: number;
}): Promise<PreparedFiles> {
	const home = args.home ?? homedir();
	let roots = args.remembered?.length ? args.remembered : undefined;
	const added: string[] = [];
	const skills = new Map<string, string>();
	const named = args.prompt
		? await skillsNamed(args.prompt, args.skillFolders ?? skillFolders(home))
		: [];
	for (let round = 0; round < 12; round++) {
		if (!roots) {
			roots = await args.ui.pick(args.startAt);
			if (!roots?.length)
				return { ok: false, cancelled: true, message: "No files were chosen." };
			added.length = 0;
		}
		const chosen = await planBundle([...roots, ...added], {
			...(args.maxVisited ? { maxVisited: args.maxVisited } : {}),
		});
		const parts: Array<{ plan: BundlePlan; prefix?: string }> = [
			{ plan: chosen },
		];
		for (const [name, dir] of skills)
			parts.push({
				plan: await planBundle([dir], { base: dir }),
				prefix: `skills/${name}`,
			});
		const plan = mergePlans(parts);
		const problem = planProblem(plan);
		if (problem) {
			if (!(await args.ui.refuse(problem)))
				return { ok: false, cancelled: true, message: problem };
			roots = undefined;
			continue;
		}
		const missing = args.prompt
			? await missingPaths(args.prompt, plan, home)
			: [];
		const offer = named.find((skill) => !skills.has(skill.name));
		const answer = await args.ui.confirm(
			describePlan(plan, args.what, {
				missing,
				skills: [...skills.keys()],
				...(offer ? { offerSkill: offer.name } : {}),
			}),
		);
		if (answer === "cancel")
			return {
				ok: false,
				cancelled: true,
				message: "Nothing was sent, and the task was not started.",
			};
		if (answer === "choose") {
			roots = undefined;
			continue;
		}
		if (typeof answer === "object") {
			if ("add" in answer) added.push(answer.add);
			else {
				const skill = named.find((item) => item.name === answer.skill);
				if (skill) skills.set(skill.name, skill.dir);
			}
			continue;
		}
		let packed: PackedBundle;
		try {
			packed = await bundleFromPlan(plan);
		} catch (error) {
			return {
				ok: false,
				message: `The files could not be packed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if (packed.data.length > BUNDLE_MAX_COMPRESSED_BYTES)
			return {
				ok: false,
				message: `The files come to ${formatBytes(packed.data.length)} once packed; a task can bring up to ${formatBytes(BUNDLE_MAX_COMPRESSED_BYTES)}. Choose fewer files.`,
			};
		return {
			ok: true,
			paths: [...roots, ...added],
			plan,
			packed,
			skills: [...skills.keys()],
		};
	}
	return {
		ok: false,
		cancelled: true,
		message: "No files were sent.",
	};
}

/** The one question where a task has no files to start from: does it need any? */
export async function askForFiles(
	ui: FilesUi,
	hasRepository: boolean,
): Promise<"none" | "choose" | "cancel"> {
	return ui.ask({ hasRepository });
}

/** A short line for the Library's form after files were chosen (nothing sent yet). */
export async function summarizeChoice(paths: readonly string[]): Promise<{
	text: string;
	problem?: string;
}> {
	const plan = await planBundle(paths);
	const problem = planProblem(plan);
	const left = plan.left.length
		? `; ${plan.left.length} left out (secrets, dependencies, build output)`
		: "";
	return {
		text: `${plan.files.length} file${plan.files.length === 1 ? "" : "s"}, ${formatBytes(plan.totalBytes)}${left}`,
		...(problem ? { problem } : {}),
	};
}

export { BUNDLE_MAX_COMPRESSED_BYTES, BUNDLE_MAX_UNCOMPRESSED_BYTES };
