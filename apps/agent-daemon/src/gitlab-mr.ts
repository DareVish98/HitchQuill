import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertKnownGitLabHost, workspaceGlabEnv } from "./glab-hosts.js";

const run = promisify(execFile);

const PROJECT = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
const HOST = /^[A-Za-z0-9.-]+(?::\d+)?$/;

export type MergeRequestTarget = {
	host?: string;
	project: string;
	iid: number;
};

/** The merge request an agent asked about, from a link or a project and number. */
export function mergeRequestTarget(input: {
	url?: string;
	project?: string;
	iid?: number;
}): MergeRequestTarget {
	if (input.url) {
		let parsed: URL;
		try {
			parsed = new URL(input.url);
		} catch {
			throw new Error("that is not a merge request link");
		}
		const match = /^\/(.+?)\/-\/merge_requests\/(\d+)\/?$/.exec(
			parsed.pathname,
		);
		if (!match?.[1] || !match[2])
			throw new Error("that link is not a GitLab merge request");
		const project = decodeURIComponent(match[1]);
		if (!PROJECT.test(project) || !HOST.test(parsed.host))
			throw new Error("that link has an unusual host or project path");
		return { host: parsed.host, project, iid: Number(match[2]) };
	}
	if (!input.project || !input.iid)
		throw new Error("give a merge request link, or a project and a number");
	if (!PROJECT.test(input.project))
		throw new Error("the project must look like group/subgroup/name");
	return { project: input.project, iid: input.iid };
}

export type MergeRequestSummary = {
	url: string;
	title: string;
	state: string;
	draft: boolean;
	sourceBranch: string;
	targetBranch: string;
	author: string;
	mergeStatus: string;
	hasConflicts: boolean;
	pipeline?: string;
	changes?: string;
	updatedAt: string;
	description: string;
};

export function summarizeMergeRequest(
	json: Record<string, unknown>,
): MergeRequestSummary {
	const text = (value: unknown) => (typeof value === "string" ? value : "");
	const author = json.author as { username?: unknown } | undefined;
	const pipeline = json.head_pipeline as
		| { status?: unknown }
		| null
		| undefined;
	const description = text(json.description).trim();
	return {
		url: text(json.web_url),
		title: text(json.title),
		state: text(json.state),
		draft: json.draft === true || json.work_in_progress === true,
		sourceBranch: text(json.source_branch),
		targetBranch: text(json.target_branch),
		author: text(author?.username),
		mergeStatus: text(json.detailed_merge_status) || text(json.merge_status),
		hasConflicts: json.has_conflicts === true,
		...(pipeline?.status ? { pipeline: text(pipeline.status) } : {}),
		...(json.changes_count ? { changes: text(json.changes_count) } : {}),
		updatedAt: text(json.updated_at),
		description:
			description.length > 600 ? `${description.slice(0, 600)}…` : description,
	};
}

/** Calls GitLab's API through the user's own glab sign-in. Injectable so the
 * parts built on it can be tested without a network or an account. */
export type GlabRunner = (
	endpoint: string,
	options: { host?: string; cwd?: string; method?: "GET" | "POST" },
) => Promise<string>;

export const runGlab: GlabRunner = async (endpoint, options) => {
	// glab would authenticate to whatever host it is given.
	if (options.host) await assertKnownGitLabHost(options.host, options.cwd);
	const args = [
		"api",
		...(options.host ? ["--hostname", options.host] : []),
		...(options.method === "POST" ? ["--method", "POST"] : []),
		endpoint,
	];
	try {
		const { stdout } = await run("glab", args, {
			cwd: options.cwd,
			timeout: 30_000,
			maxBuffer: 16 * 1024 * 1024,
			env: {
				...process.env,
				...(await workspaceGlabEnv(options.host)),
				GLAB_NO_PROMPT: "1",
				NO_COLOR: "1",
			},
		});
		return stdout;
	} catch (error) {
		const failure = error as NodeJS.ErrnoException & {
			stderr?: string;
			stdout?: string;
		};
		if (failure.code === "ENOENT")
			throw new Error("glab is not installed, so GitLab cannot be read");
		const detail = (failure.stderr || failure.stdout || failure.message || "")
			.trim()
			.split("\n")[0];
		throw new Error(`GitLab did not answer: ${detail || "glab failed"}`);
	}
};

async function getJson<T>(
	glab: GlabRunner,
	endpoint: string,
	options: { host?: string; cwd?: string },
): Promise<T> {
	return JSON.parse(await glab(endpoint, { ...options, method: "GET" })) as T;
}

const PAGE_SIZE = 100;
/** A merge request or pipeline with more than this many pages of results is
 * cut off, and the result says so, rather than reading without end. */
const MAX_PAGES = 30;

/** Every page of a GitLab list. The API returns at most 100 items per page
 * (`per_page=100`), so the later pages hold the rest: discussions after the
 * hundredth, files after the hundredth, jobs after the hundredth. */
export async function getAllPages<T>(
	glab: GlabRunner,
	endpoint: string,
	options: { host?: string; cwd?: string },
): Promise<{ items: T[]; complete: boolean }> {
	const items: T[] = [];
	const separator = endpoint.includes("?") ? "&" : "?";
	for (let page = 1; page <= MAX_PAGES; page++) {
		const batch = await getJson<T[]>(
			glab,
			`${endpoint}${separator}per_page=${PAGE_SIZE}&page=${page}`,
			options,
		);
		items.push(...batch);
		if (batch.length < PAGE_SIZE) return { items, complete: true };
	}
	return { items, complete: false };
}

const projectPath = (target: MergeRequestTarget) =>
	`projects/${encodeURIComponent(target.project)}/merge_requests/${target.iid}`;

/** Reads one merge request with the user's own glab sign-in (a GET only). */
export async function readMergeRequest(
	target: MergeRequestTarget,
	options: { cwd?: string; glab?: GlabRunner } = {},
): Promise<MergeRequestSummary> {
	return summarizeMergeRequest(
		await getJson<Record<string, unknown>>(
			options.glab ?? runGlab,
			projectPath(target),
			{
				host: target.host,
				cwd: options.cwd,
			},
		),
	);
}

export type ReviewThread = {
	resolved: boolean | null;
	file?: string;
	notes: Array<{ author: string; at: string; body: string }>;
};

/** GitLab's discussions as review threads: who said what, where, and whether
 * it is settled. System notes (labels, pushes) are left out. */
export function summarizeDiscussions(
	discussions: Array<Record<string, unknown>>,
	options: { unresolvedOnly?: boolean } = {},
): { threads: ReviewThread[]; open: number; resolved: number } {
	const threads: ReviewThread[] = [];
	let open = 0;
	let resolved = 0;
	for (const discussion of discussions) {
		const notes = (
			Array.isArray(discussion.notes) ? discussion.notes : []
		) as Array<Record<string, unknown>>;
		const human = notes.filter((note) => note.system !== true);
		if (!human.length) continue;
		const first = human[0] ?? {};
		const resolvable = human.some((note) => note.resolvable === true);
		const done =
			resolvable &&
			human
				.filter((n) => n.resolvable === true)
				.every((n) => n.resolved === true);
		if (resolvable) done ? resolved++ : open++;
		if (options.unresolvedOnly && (!resolvable || done)) continue;
		const position = first.position as
			| { new_path?: unknown; new_line?: unknown; old_line?: unknown }
			| undefined;
		const line = position?.new_line ?? position?.old_line;
		threads.push({
			resolved: resolvable ? done : null,
			...(position?.new_path
				? {
						file: `${String(position.new_path)}${line ? `:${String(line)}` : ""}`,
					}
				: {}),
			notes: human.map((note) => {
				const body = String(note.body ?? "").trim();
				return {
					author: String(
						(note.author as { username?: unknown } | undefined)?.username ?? "",
					),
					at: String(note.created_at ?? ""),
					body: body.length > 600 ? `${body.slice(0, 600)}…` : body,
				};
			}),
		});
	}
	return { threads, open, resolved };
}

export async function readMergeRequestDiscussions(
	target: MergeRequestTarget,
	options: { cwd?: string; unresolvedOnly?: boolean; glab?: GlabRunner } = {},
) {
	const { items, complete } = await getAllPages<Record<string, unknown>>(
		options.glab ?? runGlab,
		`${projectPath(target)}/discussions`,
		{ host: target.host, cwd: options.cwd },
	);
	return {
		...summarizeDiscussions(items, {
			unresolvedOnly: options.unresolvedOnly,
		}),
		...(complete
			? {}
			: {
					incomplete: `only the first ${items.length} discussions were read`,
				}),
	};
}

export type ChangedFile = {
	path: string;
	status: "added" | "deleted" | "renamed" | "modified";
	oldPath?: string;
	added: number;
	removed: number;
};

const MAX_PATCH_CHARS = 40_000;

/** The files a merge request changes, with line counts; or one file's diff. */
export function summarizeChanges(
	diffs: Array<Record<string, unknown>>,
	options: { path?: string } = {},
):
	| { files: ChangedFile[]; added: number; removed: number }
	| { path: string; diff: string; truncated: boolean } {
	if (options.path) {
		const match = diffs.find(
			(diff) =>
				diff.new_path === options.path || diff.old_path === options.path,
		);
		if (!match)
			throw new Error(`${options.path} is not changed in this merge request`);
		const diff = String(match.diff ?? "");
		return {
			path: options.path,
			diff: diff.slice(0, MAX_PATCH_CHARS),
			truncated: diff.length > MAX_PATCH_CHARS,
		};
	}
	const files = diffs.map((diff): ChangedFile => {
		const lines = String(diff.diff ?? "").split("\n");
		const status = diff.new_file
			? "added"
			: diff.deleted_file
				? "deleted"
				: diff.renamed_file
					? "renamed"
					: "modified";
		return {
			path: String(diff.new_path ?? diff.old_path ?? ""),
			status,
			...(status === "renamed" ? { oldPath: String(diff.old_path ?? "") } : {}),
			added: lines.filter(
				(line) => line.startsWith("+") && !line.startsWith("+++"),
			).length,
			removed: lines.filter(
				(line) => line.startsWith("-") && !line.startsWith("---"),
			).length,
		};
	});
	return {
		files,
		added: files.reduce((sum, file) => sum + file.added, 0),
		removed: files.reduce((sum, file) => sum + file.removed, 0),
	};
}

export async function readMergeRequestChanges(
	target: MergeRequestTarget,
	options: { cwd?: string; path?: string; glab?: GlabRunner } = {},
) {
	const glab = options.glab ?? runGlab;
	const base = { host: target.host, cwd: options.cwd };
	let diffs: Array<Record<string, unknown>>;
	let complete = true;
	try {
		({ items: diffs, complete } = await getAllPages<Record<string, unknown>>(
			glab,
			`${projectPath(target)}/diffs`,
			base,
		));
	} catch (error) {
		// Only a server without the endpoint (404) falls back to the older
		// combined "changes" one; a sign-in or network failure is reported as
		// what it is, not as a confusing error from the fallback.
		if (!/\b404\b|not found/i.test(String((error as Error).message)))
			throw error;
		const legacy = await getJson<{ changes?: Array<Record<string, unknown>> }>(
			glab,
			`${projectPath(target)}/changes`,
			base,
		);
		diffs = legacy.changes ?? [];
	}
	const summary = summarizeChanges(diffs, { path: options.path });
	return complete
		? summary
		: {
				...summary,
				incomplete: `only the first ${diffs.length} changed files were read`,
			};
}
