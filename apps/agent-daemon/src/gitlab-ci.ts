import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type GlabRunner, getAllPages, runGlab } from "./gitlab-mr.js";
import { collapseRepeats } from "./tool-output-shape.js";

const run = promisify(execFile);

const PROJECT = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
const HOST = /^[A-Za-z0-9.-]+(?::\d+)?$/;
const REF = /^[A-Za-z0-9_./@+-]+$/;

export type CiTarget = {
	host?: string;
	project: string;
	ref?: string;
	pipelineId?: number;
	jobId?: number;
	mergeRequest?: number;
};

/** The GitLab project a folder's `origin` remote points at. */
export function parseRemote(
	remote: string,
): { host: string; project: string } | undefined {
	const text = remote.trim();
	const patterns = [
		/^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/,
		/^[^@\s]+@([^:\s]+):(.+?)(?:\.git)?\/?$/,
		/^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/,
	];
	for (const pattern of patterns) {
		const match = pattern.exec(text);
		if (match?.[1] && match[2] && PROJECT.test(match[2]))
			return { host: match[1], project: match[2] };
	}
	return undefined;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await run("git", args, { cwd, timeout: 10_000 });
	return stdout.trim();
}

export type CiInput = {
	url?: string;
	project?: string;
	ref?: string;
	pipelineId?: number;
	jobId?: number;
};

/**
 * What to look at: from a pipeline, job or merge request link, or a project
 * and branch, or (given nothing) the folder's own project and current branch.
 * `ask` reads git for the defaults and is injectable for tests.
 */
export async function ciTarget(
	input: CiInput,
	cwd: string,
	ask: (cwd: string, ...args: string[]) => Promise<string> = git,
): Promise<CiTarget> {
	if (input.url) {
		let parsed: URL;
		try {
			parsed = new URL(input.url);
		} catch {
			throw new Error("that is not a GitLab link");
		}
		const match = /^\/(.+?)\/-\/(pipelines|jobs|merge_requests)\/(\d+)/.exec(
			parsed.pathname,
		);
		if (!match?.[1] || !match[2] || !match[3])
			throw new Error(
				"that link is not a GitLab pipeline, job or merge request",
			);
		const project = decodeURIComponent(match[1]);
		if (!PROJECT.test(project) || !HOST.test(parsed.host))
			throw new Error("that link has an unusual host or project path");
		const number = Number(match[3]);
		return {
			host: parsed.host,
			project,
			...(match[2] === "pipelines" ? { pipelineId: number } : {}),
			...(match[2] === "jobs" ? { jobId: number } : {}),
			...(match[2] === "merge_requests" ? { mergeRequest: number } : {}),
			...(input.pipelineId ? { pipelineId: input.pipelineId } : {}),
			...(input.jobId ? { jobId: input.jobId } : {}),
		};
	}
	let host: string | undefined;
	let project = input.project;
	if (project) {
		if (!PROJECT.test(project))
			throw new Error("the project must look like group/subgroup/name");
	} else {
		try {
			const remote = parseRemote(await ask(cwd, "remote", "get-url", "origin"));
			if (!remote) throw new Error("unrecognised remote");
			({ host, project } = remote);
		} catch {
			throw new Error(
				"could not tell which GitLab project this folder is; give a link or a project",
			);
		}
	}
	let ref = input.ref;
	if (ref !== undefined && (ref.startsWith("-") || !REF.test(ref)))
		throw new Error(`"${ref}" is not a branch name`);
	if (!ref && !input.pipelineId && !input.jobId) {
		try {
			const branch = await ask(cwd, "rev-parse", "--abbrev-ref", "HEAD");
			if (
				branch &&
				branch !== "HEAD" &&
				!branch.startsWith("-") &&
				REF.test(branch)
			)
				ref = branch;
		} catch {
			/* no current branch: the project's latest pipelines are shown */
		}
	}
	return {
		...(host ? { host } : {}),
		project: project as string,
		...(ref ? { ref } : {}),
		...(input.pipelineId ? { pipelineId: input.pipelineId } : {}),
		...(input.jobId ? { jobId: input.jobId } : {}),
	};
}

const projectBase = (target: CiTarget) =>
	`projects/${encodeURIComponent(target.project)}`;

type Options = { cwd?: string; glab?: GlabRunner };

async function getJson<T>(
	endpoint: string,
	target: CiTarget,
	options: Options,
): Promise<T> {
	return JSON.parse(
		await (options.glab ?? runGlab)(endpoint, {
			host: target.host,
			cwd: options.cwd,
			method: "GET",
		}),
	) as T;
}

export type PipelineSummary = {
	id: number;
	status: string;
	ref: string;
	sha: string;
	createdAt: string;
	url: string;
};

export function summarizePipelines(
	list: Array<Record<string, unknown>>,
): PipelineSummary[] {
	return list.slice(0, 8).map((pipeline) => ({
		id: Number(pipeline.id),
		status: String(pipeline.status ?? ""),
		ref: String(pipeline.ref ?? ""),
		sha: String(pipeline.sha ?? "").slice(0, 8),
		createdAt: String(pipeline.created_at ?? ""),
		url: String(pipeline.web_url ?? ""),
	}));
}

export async function listPipelines(target: CiTarget, options: Options = {}) {
	const endpoint = target.mergeRequest
		? `${projectBase(target)}/merge_requests/${target.mergeRequest}/pipelines`
		: `${projectBase(target)}/pipelines?per_page=8${target.ref ? `&ref=${encodeURIComponent(target.ref)}` : ""}`;
	return summarizePipelines(await getJson(endpoint, target, options));
}

export type JobSummary = {
	id: number;
	name: string;
	stage: string;
	status: string;
	allowFailure: boolean;
	failureReason?: string;
	seconds?: number;
	url: string;
};

export function summarizeJobs(list: Array<Record<string, unknown>>): {
	jobs: JobSummary[];
	counts: Record<string, number>;
} {
	const counts: Record<string, number> = {};
	const jobs = list.map((job): JobSummary => {
		const status = String(job.status ?? "");
		counts[status] = (counts[status] ?? 0) + 1;
		return {
			id: Number(job.id),
			name: String(job.name ?? ""),
			stage: String(job.stage ?? ""),
			status,
			allowFailure: job.allow_failure === true,
			...(job.failure_reason
				? { failureReason: String(job.failure_reason) }
				: {}),
			...(typeof job.duration === "number"
				? { seconds: Math.round(job.duration) }
				: {}),
			url: String(job.web_url ?? ""),
		};
	});
	return { jobs, counts };
}

/** The pipeline to look at: the one asked for, else the newest. */
async function pipelineIdOf(
	target: CiTarget,
	options: Options,
): Promise<number> {
	if (target.pipelineId) return target.pipelineId;
	const [latest] = await listPipelines(target, options);
	if (!latest) throw new Error("there are no pipelines for that branch");
	return latest.id;
}

export async function listJobs(target: CiTarget, options: Options = {}) {
	const pipelineId = await pipelineIdOf(target, options);
	// Every page: a pipeline can have more than 100 jobs, and the ones past
	// the first page would otherwise be missing (and "no job named X" wrong).
	const { items: jobs, complete } = await getAllPages<Record<string, unknown>>(
		options.glab ?? runGlab,
		`${projectBase(target)}/pipelines/${pipelineId}/jobs`,
		{ host: target.host, cwd: options.cwd },
	);
	return {
		pipelineId,
		...summarizeJobs(jobs),
		...(complete
			? {}
			: { incomplete: `only the first ${jobs.length} jobs were read` }),
	};
}

/** A job given by id, or by name in the newest pipeline (a job that ran more
 * than once is the newest run). */
async function jobIdOf(
	target: CiTarget,
	jobName: string | undefined,
	options: Options,
	/** A change (retry) acts on exactly the job named, never a near match: the
	 * name is what the approval prompt showed. Reading accepts a part of it. */
	exactOnly = false,
): Promise<{ id: number; name?: string }> {
	if (target.jobId) return { id: target.jobId };
	if (!jobName) throw new Error("give a jobId or a jobName");
	const { jobs } = await listJobs(target, options);
	const matches = jobs.filter((job) => job.name === jobName);
	const exact =
		matches.sort((a, b) => b.id - a.id)[0] ??
		(exactOnly
			? undefined
			: jobs
					.filter((job) =>
						job.name.toLowerCase().includes(jobName.toLowerCase()),
					)
					.sort((a, b) => b.id - a.id)[0]);
	if (!exact)
		throw new Error(
			`no job named "${jobName}"; the jobs are ${jobs
				.slice(0, 12)
				.map((job) => job.name)
				.join(", ")}`,
		);
	return { id: exact.id, name: exact.name };
}

// Built from the escape character's code so the pattern holds no raw control character.
const ANSI = new RegExp(
	`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`,
	"g",
);
const SECTION = /section_(?:start|end):\d+:[^\r\n]*\r?/g;

/** A job log with colour codes and section markers removed, cut to its last
 * `tailLines` lines (the end is where a failure shows). */
export function tidyLog(
	raw: string,
	tailLines: number,
): { log: string; lines: number; shown: number } {
	const lines = raw
		.replace(ANSI, "")
		.replace(SECTION, "")
		.split(/\r?\n|\r/)
		.map((line) => line.trimEnd());
	while (lines.length && lines.at(-1) === "") lines.pop();
	const shown = lines.slice(-tailLines);
	const log = collapseRepeats(shown).lines.join("\n");
	return {
		log: log.length > 30_000 ? log.slice(-30_000) : log,
		lines: lines.length,
		shown: shown.length,
	};
}

export async function readJobLog(
	target: CiTarget,
	options: Options & { jobName?: string; tailLines: number },
) {
	const job = await jobIdOf(target, options.jobName, options);
	const raw = await (options.glab ?? runGlab)(
		`${projectBase(target)}/jobs/${job.id}/trace`,
		{ host: target.host, cwd: options.cwd, method: "GET" },
	);
	return {
		jobId: job.id,
		...(job.name ? { name: job.name } : {}),
		...tidyLog(raw, options.tailLines),
	};
}

/** Starts a job again (or, with no job given, the failed jobs of a pipeline).
 * A change on GitLab, so the caller asks first. */
export async function retryCi(
	target: CiTarget,
	options: Options & { jobName?: string },
): Promise<{
	retried: "job" | "pipeline";
	id: number;
	status?: string;
	url?: string;
}> {
	const glab = options.glab ?? runGlab;
	if (target.jobId || options.jobName) {
		const job = await jobIdOf(target, options.jobName, options, true);
		const started = JSON.parse(
			await glab(`${projectBase(target)}/jobs/${job.id}/retry`, {
				host: target.host,
				cwd: options.cwd,
				method: "POST",
			}),
		) as Record<string, unknown>;
		return {
			retried: "job",
			id: Number(started.id ?? job.id),
			status: String(started.status ?? ""),
			url: String(started.web_url ?? ""),
		};
	}
	const pipelineId = await pipelineIdOf(target, options);
	const started = JSON.parse(
		await glab(`${projectBase(target)}/pipelines/${pipelineId}/retry`, {
			host: target.host,
			cwd: options.cwd,
			method: "POST",
		}),
	) as Record<string, unknown>;
	return {
		retried: "pipeline",
		id: Number(started.id ?? pipelineId),
		status: String(started.status ?? ""),
		url: String(started.web_url ?? ""),
	};
}
