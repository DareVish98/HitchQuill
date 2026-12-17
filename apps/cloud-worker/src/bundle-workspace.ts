import { execFile } from "node:child_process";
import {
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
	BUNDLE_OUTPUT_FOLDER,
	BUNDLE_OUTPUT_NOTE,
	BUNDLE_REPORT_FILE,
	BundleError,
	bundleFromPlan,
	describeFilesNote,
	EMPTY_TASK_NOTE,
	extractBundle,
	formatBytes,
	inspectBundle,
	planBundle,
	planProblem,
	readBundleManifest,
} from "@hitchquill/core/task-bundle";
import type { ControlPlane } from "./control-plane.js";

const execFileAsync = promisify(execFile);

/** Where files brought along with a repository are unpacked, in the clone's
 * folder but never tracked. */
export const ATTACHMENTS_FOLDER = "attachments";

function refuseGitFolder(entries: Array<{ path: string }>): void {
	if (
		entries.some(
			(entry) => entry.path === ".git" || entry.path.startsWith(".git/"),
		)
	)
		throw new BundleError(
			"the files include a .git folder, which is not allowed",
		);
}

/**
 * The workspace of a task that has no repository: the files the person
 * chose, unpacked into an empty folder, and an `outputs/` folder whose
 * content is what comes back. Nothing here talks to git's remotes; there is no
 * branch to push and no merge request.
 */
export interface BundleWorkspace {
	/** Absolute path of the folder the agent works in. */
	readonly path: string;
	/** What was in the bundle (none for an empty workspace). */
	readonly files: number;
	/** What the task is told about its files, added to its instructions. */
	readonly note: string;
	/**
	 * Saves what the task wrote under `outputs/` to the control plane. When the
	 * task did not write a report of its own, `report` (its final answer)
	 * becomes `outputs/REPORT.md`. Skips the upload when nothing changed since
	 * the last one.
	 */
	saveOutputs(report?: string): Promise<{
		files: number;
		bytes: number;
		/** The upload happened (something new was saved). */
		uploaded: boolean;
	}>;
}

export type BundleWorkspaceOptions = {
	control: Pick<ControlPlane, "downloadBundle" | "uploadOutputs">;
	/** The folder the workspace is made in; a temporary one by default. */
	root?: string;
	log?: (message: string) => void;
	/** Runs git, for tests that have none. */
	git?: (args: string[], cwd: string) => Promise<void>;
};

const defaultGit = async (args: string[], cwd: string) => {
	await execFileAsync("git", args, {
		cwd,
		env: {
			...process.env,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "HitchQuill",
			GIT_AUTHOR_EMAIL: "hitchquill@localhost",
			GIT_COMMITTER_NAME: "HitchQuill",
			GIT_COMMITTER_EMAIL: "hitchquill@localhost",
		},
	});
};

export class BundleWorkspaceProvider {
	constructor(private readonly options: BundleWorkspaceOptions) {}

	/**
	 * Files brought along with a repository: unpacked into `attachments/` of the
	 * clone, outside what git tracks (excluded, so no commit or push can carry
	 * them). Returns what the task is told about them.
	 */
	async attach(input: {
		runId: string;
		/** The clone's folder. */
		repositoryPath: string;
	}): Promise<{ files: number; note: string }> {
		const { control, log = () => undefined } = this.options;
		if (!control.downloadBundle)
			throw new Error("this worker cannot run a task that brings files");
		const data = await control.downloadBundle(input.runId);
		refuseGitFolder(inspectBundle(data).entries);
		let into = join(input.repositoryPath, ATTACHMENTS_FOLDER);
		// Ignore rules cannot protect tracked files. Never unpack over either
		// tracked paths or a directory already containing the person's files.
		const tracked = await execFileAsync(
			"git",
			["ls-files", "--", ATTACHMENTS_FOLDER],
			{
				cwd: input.repositoryPath,
			},
		);
		if (
			tracked.stdout.trim() ||
			(await lstat(into).then(
				() => true,
				() => false,
			))
		)
			into = await mkdtemp(
				join(input.repositoryPath, `${ATTACHMENTS_FOLDER}-`),
			);
		const attachmentFolder = basename(into);
		const entries = await extractBundle(data, into);
		log(`unpacked ${entries.length} attached files`);
		// Never committed by accident, whatever the agent stages.
		await excludeFromGit(input.repositoryPath, attachmentFolder);
		const manifest = readBundleManifest(data);
		return {
			files: entries.length,
			note: describeFilesNote({
				...(manifest ? { manifest } : {}),
				paths: entries.map((entry) => entry.path),
				root: into,
				withRepository: true,
			}),
		};
	}

	/**
	 * The workspace of a task with no repository: the files it brought
	 * unpacked, or (`empty`) nothing at all.
	 */
	async prepare(input: {
		runId: string;
		empty?: boolean;
	}): Promise<BundleWorkspace> {
		const { control, log = () => undefined } = this.options;
		if (!control.uploadOutputs || (!input.empty && !control.downloadBundle))
			throw new Error("this worker cannot run a task that brings files");
		const root =
			this.options.root ??
			(await mkdtemp(join(tmpdir(), "hitchquill-worker-")));
		await mkdir(root, { recursive: true, mode: 0o700 });
		const path = join(root, "workspace");
		let entries: Array<{ path: string; size: number }> = [];
		let note = EMPTY_TASK_NOTE;
		if (input.empty) {
			await mkdir(path, { recursive: true, mode: 0o700 });
		} else {
			const data = await (
				control.downloadBundle as NonNullable<typeof control.downloadBundle>
			)(input.runId);
			// The files come from the person, but the pod runs git in this folder:
			// a ".git" of their own (hooks, config) is not something to run.
			refuseGitFolder(inspectBundle(data).entries);
			entries = await extractBundle(data, path);
			log(`unpacked ${entries.length} files`);
			const manifest = readBundleManifest(data);
			note = `${describeFilesNote({
				...(manifest ? { manifest } : {}),
				paths: entries.map((entry) => entry.path),
				root: path,
			})} ${BUNDLE_OUTPUT_NOTE}`;
		}
		const outputs = join(path, BUNDLE_OUTPUT_FOLDER);
		await mkdir(outputs, { recursive: true, mode: 0o700 });
		// The folder is made a plain local repository, with the person's files as
		// its first commit and no remote. The agent then works as it does in any
		// checkout (sub-agents get their own worktrees, changes can be diffed),
		// and nothing can be pushed anywhere.
		const git = this.options.git ?? defaultGit;
		try {
			await git(["init", "--quiet"], path);
			await git(["add", "-A"], path);
			await git(
				["commit", "--quiet", "--allow-empty", "-m", "files from the person"],
				path,
			);
		} catch (error) {
			log(`working without a local repository: ${describe(error)}`);
		}
		const upload = outputUploader({
			runId: input.runId,
			folder: outputs,
			base: path,
			upload: async (id, data) => {
				await control.uploadOutputs?.(id, data);
			},
		});
		return {
			path,
			files: entries.length,
			note,
			saveOutputs: async (report) => {
				if (report?.trim()) {
					const reportPath = join(outputs, BUNDLE_REPORT_FILE);
					const exists = await stat(reportPath).then(
						() => true,
						() => false,
					);
					if (!exists)
						await writeFile(reportPath, `${report.trim()}\n`, { mode: 0o600 });
				}
				return upload();
			},
		};
	}

	/**
	 * A folder in a repository task's clone for what is not a change to the
	 * repository (a report, notes, data, generated files): never tracked, so no
	 * commit or push can carry it, and saved to the control plane as the run's
	 * results, as a task with no repository saves `outputs/`. Nothing is written
	 * for the agent: an empty folder saves nothing.
	 */
	async outputsFor(input: {
		runId: string;
		/** The clone's folder. */
		repositoryPath: string;
	}): Promise<RepositoryOutputs> {
		const { control } = this.options;
		if (!control.uploadOutputs)
			throw new Error("this worker cannot save a task's files");
		let folder = join(input.repositoryPath, REPOSITORY_OUTPUTS_FOLDER);
		// Never write into the person's own files: a tracked path or a folder
		// that is already there gets a name of its own.
		const tracked = await execFileAsync(
			"git",
			["ls-files", "--", REPOSITORY_OUTPUTS_FOLDER],
			{ cwd: input.repositoryPath },
		).catch(() => ({ stdout: "" }));
		if (
			tracked.stdout.trim() ||
			(await lstat(folder).then(
				() => true,
				() => false,
			))
		)
			folder = await mkdtemp(
				join(input.repositoryPath, `${REPOSITORY_OUTPUTS_FOLDER}-`),
			);
		else await mkdir(folder, { recursive: true, mode: 0o700 });
		await excludeFromGit(input.repositoryPath, basename(folder));
		return {
			path: folder,
			saveOutputs: outputUploader({
				runId: input.runId,
				folder,
				base: folder,
				upload: async (id, data) => {
					await control.uploadOutputs?.(id, data);
				},
			}),
		};
	}
}

/** Where a repository task puts what is not a change to the repository, in
 * its clone but never tracked. */
export const REPOSITORY_OUTPUTS_FOLDER = "hitchquill-outputs";

/** A repository task's results folder: what is in it is saved as the run's
 * results, beside the branch. */
export interface RepositoryOutputs {
	readonly path: string;
	/** Saves the folder (skipped when it is empty or unchanged). */
	saveOutputs(): Promise<SavedOutputs>;
}

export type SavedOutputs = {
	files: number;
	bytes: number;
	/** The upload happened (something new was saved). */
	uploaded: boolean;
};

/** Adds a folder of the clone to `.git/info/exclude`, once. */
async function excludeFromGit(
	repositoryPath: string,
	folder: string,
): Promise<void> {
	const exclude = join(repositoryPath, ".git", "info", "exclude");
	await mkdir(dirname(exclude), { recursive: true });
	const current = await readFile(exclude, "utf8").catch(() => "");
	if (!current.split("\n").includes(`/${folder}/`))
		await writeFile(
			exclude,
			`${current}${current && !current.endsWith("\n") ? "\n" : ""}/${folder}/\n`,
		);
}

/** Packs a folder and uploads it as the run's results, skipping an empty
 * folder and one that has not changed since the last upload. */
function outputUploader(input: {
	runId: string;
	folder: string;
	/** Paths in the upload are relative to this. */
	base: string;
	/** Bound to its control plane (the method uses `this`). */
	upload: (runId: string, data: Buffer) => Promise<void>;
}): () => Promise<SavedOutputs> {
	let lastSha = "";
	return async () => {
		const plan = await planBundle([input.folder], {
			base: input.base,
			skipBuildFolders: false,
		});
		if (plan.files.length === 0) return { files: 0, bytes: 0, uploaded: false };
		const problem = planProblem(plan);
		if (problem)
			throw new BundleError(
				`what the task wrote is more than can be handed back (${formatBytes(plan.totalBytes)}): ${problem}`,
			);
		const packed = await bundleFromPlan(plan);
		if (packed.sha256 === lastSha)
			return {
				files: plan.files.length,
				bytes: plan.totalBytes,
				uploaded: false,
			};
		await input.upload(input.runId, packed.data);
		lastSha = packed.sha256;
		return {
			files: plan.files.length,
			bytes: plan.totalBytes,
			uploaded: true,
		};
	};
}

/** The report the agent wrote, if it did, for tests and the final message. */
export async function readReport(
	workspace: string,
): Promise<string | undefined> {
	return readFile(
		join(workspace, BUNDLE_OUTPUT_FOLDER, BUNDLE_REPORT_FILE),
		"utf8",
	).catch(() => undefined);
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
