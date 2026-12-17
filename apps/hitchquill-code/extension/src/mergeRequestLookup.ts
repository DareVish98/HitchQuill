import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitReadOnly } from "./gitReadOnly";
import {
	type MergeRequestCi,
	type MergeRequestCiDownstream,
	type MergeRequestRef,
	type MergeRequestState,
	mergeRequestCiFrom,
	mergeRequestCiJobState,
	mergeRequestCiNeedsJobs,
	mergeRequestCiStagesFrom,
	mergeRequestStateFrom,
} from "./mergeRequestLinks";

const execFileAsync = promisify(execFile);

/** `refs/merge-requests/<iid>/head` lines from `git ls-remote`, as iid → sha. */
export function parseMergeRequestHeads(output: string): Map<number, string> {
	const heads = new Map<number, string>();
	for (const line of output.split("\n")) {
		const match = /^([0-9a-f]{40})\trefs\/merge-requests\/(\d+)\/head$/.exec(
			line.trim(),
		);
		if (match) heads.set(Number(match[2]), match[1] as string);
	}
	return heads;
}

/** The newest merge request whose head is one of `shas`. */
export function mergeRequestForCommits(
	heads: Map<number, string>,
	shas: string[],
): number | undefined {
	const wanted = new Set(shas.filter(Boolean));
	let found: number | undefined;
	for (const [iid, sha] of heads)
		if (wanted.has(sha) && (found === undefined || iid > found)) found = iid;
	return found;
}

/** The merge request page for a GitLab remote (ssh, scp-style or https). */
export function mergeRequestWebUrl(
	remote: string,
	iid: number,
): string | undefined {
	const trimmed = remote.trim();
	const scp = /^[^@/\s]+@([^:/\s]+):(.+?)(?:\.git)?\/?$/.exec(trimmed);
	if (scp) return `https://${scp[1]}/${scp[2]}/-/merge_requests/${iid}`;
	try {
		const url = new URL(trimmed);
		const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
		if (!url.hostname || !path) return undefined;
		return `https://${url.hostname}/${path}/-/merge_requests/${iid}`;
	} catch {
		return undefined;
	}
}

/**
 * Finds the merge request for the checked-out branch of any GitLab repository
 * using only Git access: GitLab keeps `refs/merge-requests/<iid>/head` at
 * each request's latest commit, so the request whose head is this branch's
 * pushed (or local) tip is the one for the branch. Needs no API token and
 * does not depend on which project the daemon was configured for.
 */
export async function findMergeRequestFromRemote(
	root: string,
	branch: string,
): Promise<{ iid: number; url: string } | undefined> {
	const git = async (args: string[], timeout: number) =>
		(
			await gitReadOnly(["-C", root, ...args], {
				timeout,
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			})
		).stdout;
	const [remote, local, listing] = await Promise.all([
		git(["remote", "get-url", "origin"], 5_000),
		git(["rev-parse", "HEAD"], 5_000),
		git(
			[
				"ls-remote",
				"origin",
				`refs/heads/${branch}`,
				"refs/merge-requests/*/head",
			],
			20_000,
		),
	]);
	const pushed = listing
		.split("\n")
		.map((line) => line.trim().split("\t"))
		.find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
	const iid = mergeRequestForCommits(parseMergeRequestHeads(listing), [
		pushed ?? "",
		local.trim(),
	]);
	if (iid === undefined) return undefined;
	const url = mergeRequestWebUrl(remote, iid);
	return url ? { iid, url } : undefined;
}

const GLAB_PATHS = ["glab", "/opt/homebrew/bin/glab", "/usr/local/bin/glab"];

/** `glab api <path>` as JSON, or undefined when it cannot be read. */
async function glabApi(
	host: string,
	path: string,
	method: "GET" | "POST" = "GET",
): Promise<unknown | undefined> {
	const args = [
		"api",
		"--hostname",
		host,
		...(method === "POST" ? ["--method", "POST"] : []),
		path,
	];
	for (const executable of GLAB_PATHS) {
		try {
			const { stdout } = await execFileAsync(executable, args, {
				timeout: 15_000,
				maxBuffer: 8 * 1024 * 1024,
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" },
			});
			return JSON.parse(stdout) as unknown;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			return undefined;
		}
	}
	return undefined;
}

/** Read every jobs page before computing totals and warning states. */
export async function fetchPipelineJobs(
	host: string,
	project: string,
	pipelineId: number,
	read: typeof glabApi = glabApi,
): Promise<unknown[] | undefined> {
	const jobs: unknown[] = [];
	for (let page = 1; ; page++) {
		const batch = await read(
			host,
			`projects/${project}/pipelines/${pipelineId}/jobs?per_page=100&page=${page}`,
		);
		if (!Array.isArray(batch)) return undefined;
		jobs.push(...batch);
		if (batch.length < 100) return jobs;
	}
}

/** Trigger jobs are not in a pipeline's job list; GitLab keeps them apart. */
export async function fetchPipelineBridges(
	host: string,
	project: string,
	pipelineId: number,
	read: typeof glabApi = glabApi,
): Promise<unknown[] | undefined> {
	const bridges: unknown[] = [];
	for (let page = 1; page <= 5; page++) {
		const batch = await read(
			host,
			`projects/${project}/pipelines/${pipelineId}/bridges?per_page=100&page=${page}`,
		);
		if (!Array.isArray(batch)) return bridges.length ? bridges : undefined;
		bridges.push(...batch);
		if (batch.length < 100) break;
	}
	return bridges;
}

/** How many downstream pipelines are read in all, and how deep: a pipeline
 * that triggers dozens of children stays a bounded number of requests. */
const DOWNSTREAM_MAX = 12;
const DOWNSTREAM_DEPTH = 3;

/**
 * The pipelines the trigger jobs in `bridges` started (child pipelines in
 * the same project, and multi-project ones), each with its own jobs and the
 * pipelines those trigger, keyed by the trigger job's id.
 */
export async function fetchDownstreams(
	host: string,
	project: string,
	bridges: unknown[],
	options: {
		read?: typeof glabApi;
		now?: number;
		budget?: { left: number };
		depth?: number;
	} = {},
): Promise<Map<number, MergeRequestCiDownstream>> {
	const read = options.read ?? glabApi;
	const budget = options.budget ?? { left: DOWNSTREAM_MAX };
	const depth = options.depth ?? 1;
	const found = new Map<number, MergeRequestCiDownstream>();
	const wanted: Array<{
		bridgeId: number;
		id: number;
		projectId?: number;
		status: string;
		url?: string;
	}> = [];
	for (const raw of bridges) {
		const bridge = raw as Record<string, unknown> | undefined;
		const down = bridge?.downstream_pipeline as
			| Record<string, unknown>
			| null
			| undefined;
		if (typeof bridge?.id !== "number" || typeof down?.id !== "number")
			continue;
		if (budget.left <= 0) break;
		budget.left -= 1;
		wanted.push({
			bridgeId: bridge.id,
			id: down.id,
			projectId:
				typeof down.project_id === "number" ? down.project_id : undefined,
			status: typeof down.status === "string" ? down.status : "",
			url: typeof down.web_url === "string" ? down.web_url : undefined,
		});
	}
	await Promise.all(
		wanted.map(async (item) => {
			// A multi-project pipeline lives in another project: its numeric id
			// reaches it; a child pipeline is in this one.
			const where =
				item.projectId === undefined ? project : String(item.projectId);
			const [jobs, inner] = await Promise.all([
				fetchPipelineJobs(host, where, item.id, read),
				depth < DOWNSTREAM_DEPTH
					? fetchPipelineBridges(host, where, item.id, read)
					: undefined,
			]);
			const nested =
				inner?.length && depth < DOWNSTREAM_DEPTH
					? await fetchDownstreams(host, where, inner, {
							read,
							now: options.now,
							budget,
							depth: depth + 1,
						})
					: new Map<number, MergeRequestCiDownstream>();
			found.set(item.bridgeId, {
				id: item.id,
				...(item.projectId === undefined ? {} : { projectId: item.projectId }),
				status: mergeRequestCiJobState({ status: item.status }) ?? "created",
				...(item.url && /^https?:\/\//.test(item.url) ? { url: item.url } : {}),
				stages: mergeRequestCiStagesFrom(
					jobs ?? [],
					options.now,
					inner ?? [],
					nested,
				),
			});
		}),
	);
	return found;
}

/** Starts a failed or canceled job again, or a manual job for the first
 * time. `project` is a project path or numeric id. Throws with GitLab's
 * answer when it refuses (not permitted, not retryable any more). */
export async function runPipelineJob(
	host: string,
	project: string,
	jobId: number,
	op: "retry" | "play",
	call: typeof glabApi = glabApi,
): Promise<void> {
	const result = (await call(
		host,
		`projects/${encodeURIComponent(project)}/jobs/${jobId}/${op}`,
		"POST",
	)) as { id?: unknown } | undefined;
	if (!result || typeof result.id !== "number")
		throw new Error(
			`GitLab did not ${op} the job (it may have changed, or you may not be allowed to ${op} it)`,
		);
}

/** Reads a merge request's current state, and how its latest pipeline is
 * going, through the GitLab CLI. The pipeline's jobs are read only when
 * there is something to list (a failure, a warning or work still going). */
export async function fetchMergeRequestState(
	ref: Pick<MergeRequestRef, "host" | "project" | "iid">,
): Promise<
	{ state?: MergeRequestState; title?: string; ci?: MergeRequestCi } | undefined
> {
	const project = encodeURIComponent(ref.project);
	const json = (await glabApi(
		ref.host,
		`projects/${project}/merge_requests/${ref.iid}`,
	)) as
		| {
				state?: unknown;
				draft?: unknown;
				work_in_progress?: unknown;
				title?: unknown;
				head_pipeline?: unknown;
				pipeline?: unknown;
		  }
		| undefined;
	if (!json || typeof json !== "object") return undefined;
	const pipeline = json.head_pipeline ?? json.pipeline ?? undefined;
	const pipelineId = (pipeline as { id?: unknown } | undefined)?.id;
	const state = mergeRequestStateFrom(json);
	const readJobs =
		typeof pipelineId === "number" && mergeRequestCiNeedsJobs(pipeline);
	const [jobs, bridges, approvals] = await Promise.all([
		readJobs ? fetchPipelineJobs(ref.host, project, pipelineId) : undefined,
		readJobs ? fetchPipelineBridges(ref.host, project, pipelineId) : undefined,
		glabApi(
			ref.host,
			`projects/${project}/merge_requests/${ref.iid}/approvals`,
		),
	]);
	const approved = (approvals as { approved?: unknown } | undefined)?.approved;
	const downstreams =
		typeof pipelineId === "number" && bridges?.length
			? await fetchDownstreams(ref.host, project, bridges)
			: undefined;
	return {
		state,
		title: typeof json.title === "string" ? json.title : undefined,
		ci: mergeRequestCiFrom(pipeline, jobs, {
			approved: typeof approved === "boolean" ? approved : undefined,
			bridges,
			downstreams,
		}),
	};
}
