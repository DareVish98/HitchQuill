/**
 * The merge requests a chat raised, shown in the Review panel as links
 * ("Beacon !3021 · Open"), whichever repository each one is in.
 */

export type MergeRequestState = "open" | "draft" | "merged" | "closed";

/** How a merge request's latest pipeline is going, in one word. */
export type MergeRequestCiStatus =
	| "passed"
	| "running"
	| "failed"
	| "warnings"
	/** Waiting for someone to start a manual job. */
	| "manual"
	| "none";

export type MergeRequestCiJob = {
	name: string;
	status: "failed" | "warning" | "running" | "pending" | "passed";
	/** How long it ran (so far, for a running job), when GitLab says. */
	seconds?: number;
};

/** One job's state in the pipeline graph: every GitLab status, folded to the
 * few the card draws. A failed job that is allowed to fail is a "warning". */
export type MergeRequestCiJobState =
	| "failed"
	| "warning"
	| "running"
	| "pending"
	| "created"
	| "passed"
	| "skipped"
	| "canceled"
	| "manual";

export type MergeRequestCiGraphJob = {
	/** GitLab's id for the job: what retrying or playing it needs. */
	id?: number;
	name: string;
	status: MergeRequestCiJobState;
	/** For a trigger job: the pipeline it started in this or another project. */
	downstream?: MergeRequestCiDownstream;
	/** The job's page on GitLab (http or https only). */
	url?: string;
	/** How long it ran (so far, for a running job), when GitLab says. */
	seconds?: number;
};

/** A child or multi-project pipeline a trigger job started, with its own
 * jobs (and any pipelines those trigger in turn). */
export type MergeRequestCiDownstream = {
	id: number;
	/** The project it runs in: its jobs are retried and played there. */
	projectId?: number;
	status: MergeRequestCiJobState;
	url?: string;
	stages: MergeRequestCiStage[];
};

/** A pipeline stage: a column of the graph. */
export type MergeRequestCiStage = {
	name: string;
	/** The stage as a whole, e.g. failed when any of its jobs failed. */
	status: MergeRequestCiJobState;
	/** Jobs that passed (an allowed failure counts) and all jobs in the stage. */
	passed: number;
	total: number;
	jobs: MergeRequestCiGraphJob[];
};

/** The head pipeline of a merge request, with the jobs worth a look. */
export type MergeRequestCi = {
	status: MergeRequestCiStatus;
	pipelineId?: number;
	pipelineUrl?: string;
	/** The pipeline's jobs, worst first: failed, allowed to fail, running,
	 * waiting, then passed. Capped, so a huge pipeline stays small. */
	jobs: MergeRequestCiJob[];
	/** Jobs beyond the cap. */
	moreJobs: number;
	/** Jobs that have not finished, and all jobs (0 when jobs were not read). */
	unfinished: number;
	total: number;
	/** Whether the merge request has all the approvals it needs. */
	approved?: boolean;
	/** Every job grouped by stage, in pipeline order, for the graph. Absent
	 * when the jobs were not read. */
	stages?: MergeRequestCiStage[];
};

export type MergeRequestRef = {
	url: string;
	/** Host and project path, e.g. gitlab.example.com and team/sub/nova. */
	host: string;
	project: string;
	iid: number;
	label: string;
	state?: MergeRequestState;
	title?: string;
	/** When the state was last read, in ms since the epoch. */
	checkedAt?: number;
	/** Undefined until the pipeline has been read. */
	ci?: MergeRequestCi;
};

const MR_URL = /https?:\/\/[^\s"'<>)]+?\/-\/merge_requests\/\d+/g;

/** "beacon" shows as "Beacon"; a name with capitals or dashes (NOVA,
 * web-app) is kept as written. */
export function projectLabel(project: string): string {
	const name = project.split("/").filter(Boolean).at(-1) ?? project;
	return /[A-Z\-_.]/.test(name)
		? name
		: `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

export function parseMergeRequestUrl(
	url: string,
): Omit<MergeRequestRef, "state" | "title" | "checkedAt" | "ci"> | undefined {
	try {
		const parsed = new URL(url);
		const match = /^\/(.+?)\/-\/merge_requests\/(\d+)\/?$/.exec(
			parsed.pathname,
		);
		if (!match?.[1] || !match[2]) return undefined;
		const iid = Number(match[2]);
		return {
			url: `${parsed.origin}${parsed.pathname.replace(/\/$/, "")}`,
			host: parsed.host,
			project: decodeURIComponent(match[1]),
			iid,
			label: `${projectLabel(decodeURIComponent(match[1]))} !${iid}`,
		};
	} catch {
		return undefined;
	}
}

export function mergeRequestUrlsIn(text: string): string[] {
	return [...new Set(text.match(MR_URL) ?? [])];
}

/** True for the command that opens a merge request. */
export function createsMergeRequest(command: unknown, args: unknown): boolean {
	if (typeof command !== "string" || !/(?:^|\/)glab$/.test(command))
		return false;
	const words = Array.isArray(args) ? args.map(String) : [];
	const mr = words.indexOf("mr");
	return mr >= 0 && (words[mr + 1] === "create" || words[mr + 1] === "new");
}

function commandWords(args: unknown): string[] {
	return Array.isArray(args) ? args.map(String) : [];
}

/** The script of a shell wrapper (`sh -c "cd repo && glab mr create ..."`),
 * which is how an agent often runs a command in another directory. */
function shellScript(command: unknown, args: unknown): string | undefined {
	if (typeof command !== "string" || !/(?:^|\/)(?:ba|z|da)?sh$/.test(command))
		return undefined;
	const words = commandWords(args);
	const flag = words.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
	return flag >= 0 ? words[flag + 1] : undefined;
}

const SCRIPT_MR_CREATE = /\bglab\s+(?:[^\n;&|]*\s)?mr\s+(?:create|new)\b/;
const SCRIPT_API = /\bglab\s+api\b/;
const SCRIPT_API_POST =
	/\bglab\s+api\b[^\n;&|]*?(?:-X\s*POST|--method\s+POST|-xpost)/i;
const SCRIPT_PUSH = /\bgit\b[^\n;&|]*\bpush\b/;

/** The links a push to a branch that has a merge request prints. */
function pushedMergeRequestUrls(output: string): string[] {
	return [
		...new Set(
			[
				...output.matchAll(
					/View merge request[^\n]*\n\s*(?:remote:\s*)?(https?:\/\/[^\s]+?\/-\/merge_requests\/\d+)/g,
				),
			].map((match) => match[1] ?? ""),
		),
	].filter(Boolean);
}

/** Commands whose output can name a merge request this chat opened or
 * pushed to: `glab mr create`, `glab api` and `git push`, run directly or
 * inside a shell wrapper. */
export function mayRaiseMergeRequest(command: unknown, args: unknown): boolean {
	const script = shellScript(command, args);
	if (script)
		return (
			SCRIPT_MR_CREATE.test(script) ||
			SCRIPT_API.test(script) ||
			SCRIPT_PUSH.test(script)
		);
	if (typeof command !== "string") return false;
	if (/(?:^|\/)glab$/.test(command))
		return (
			createsMergeRequest(command, args) || commandWords(args)[0] === "api"
		);
	return /(?:^|\/)git$/.test(command) && commandWords(args).includes("push");
}

/** The merge request links a finished command's output holds: what
 * `glab mr create` printed, what `glab api` returned for a new merge request,
 * or the "View merge request" line a push to a branch with one prints. */
export function raisedMergeRequestUrls(
	command: unknown,
	args: unknown,
	output: string,
): string[] {
	if (typeof command !== "string" || output.startsWith("Tool failed"))
		return [];
	const script = shellScript(command, args);
	if (script) {
		const urls = new Set<string>();
		if (SCRIPT_MR_CREATE.test(script))
			for (const url of mergeRequestUrlsIn(output)) urls.add(url);
		else if (SCRIPT_API_POST.test(script) && /merge_requests/.test(script))
			for (const url of mergeRequestUrlsIn(output)) urls.add(url);
		if (SCRIPT_PUSH.test(script))
			for (const url of pushedMergeRequestUrls(output)) urls.add(url);
		return [...urls];
	}
	const words = commandWords(args);
	if (/(?:^|\/)glab$/.test(command)) {
		if (createsMergeRequest(command, args)) return mergeRequestUrlsIn(output);
		const posts = words.some((word) => /^(?:post|-xpost)$/i.test(word));
		return words[0] === "api" &&
			posts &&
			words.some((word) => /merge_requests/.test(word))
			? mergeRequestUrlsIn(output)
			: [];
	}
	if (/(?:^|\/)git$/.test(command) && words.includes("push"))
		return pushedMergeRequestUrls(output);
	return [];
}

/** The merge requests a tool call or message was about, even when someone
 * else opened them: a `merge_request` read, a `glab` command (or a shell
 * script running one) that names a merge request link or its API path, or a
 * `ci` call given a merge request link. `fields` is the request itself (a live
 * event) or its saved arguments. */
export function workedOnMergeRequestUrls(
	tool: unknown,
	fields: unknown,
): string[] {
	const a = record(fields) ?? {};
	if (tool === "mergeRequest" || tool === "ci")
		return typeof a.url === "string" ? mergeRequestUrlsIn(a.url) : [];
	if (tool !== "run") return [];
	const script = shellScript(a.command, a.args);
	const direct =
		typeof a.command === "string" && /(?:^|\/)glab$/.test(a.command);
	if (!script && !direct) return [];
	const text = script ?? commandWords(a.args).join(" ");
	if (script && !/\bglab\b/.test(script)) return [];
	const urls = new Set(mergeRequestUrlsIn(text));
	// `glab api --hostname host projects/<encoded path>/merge_requests/<n>/...`
	const host = /--hostname[=\s]+([\w.-]+)/.exec(text)?.[1];
	if (host)
		for (const match of text.matchAll(
			/projects\/([^/\s"'?]+)\/merge_requests\/(\d+)/g,
		)) {
			let project: string;
			try {
				project = decodeURIComponent(match[1] ?? "");
			} catch {
				continue;
			}
			if (project.includes("/"))
				urls.add(`https://${host}/${project}/-/merge_requests/${match[2]}`);
		}
	return [...urls];
}

type SavedMessage = {
	role: string;
	content?: string;
	toolCallId?: string;
	toolRequest?: { id: string; tool: string; arguments?: unknown };
};

/** The merge requests a saved transcript opened or worked on: the links
 * `glab mr create` printed, found by pairing each tool result with its
 * request, plus the ones the chat's commands and the person's messages named. */
export function createdMergeRequests(messages: SavedMessage[]): string[] {
	const requests = new Map<string, SavedMessage["toolRequest"]>();
	const urls: string[] = [];
	for (const message of messages) {
		if (message.toolRequest) {
			requests.set(message.toolRequest.id, message.toolRequest);
			urls.push(
				...workedOnMergeRequestUrls(
					message.toolRequest.tool,
					message.toolRequest.arguments,
				),
			);
		}
		if (message.role === "user" && message.content)
			urls.push(...mergeRequestUrlsIn(message.content));
		if (message.role !== "tool" || !message.toolCallId || !message.content)
			continue;
		const request = requests.get(message.toolCallId);
		const args = request?.arguments as
			| { command?: unknown; args?: unknown }
			| undefined;
		if (request?.tool === "run")
			urls.push(
				...raisedMergeRequestUrls(args?.command, args?.args, message.content),
			);
		// A sub-agent the chat started (to push and open them, say) reports the
		// merge requests it opened; the chat's own commands never show them.
		else if (
			request?.tool === "task" &&
			!message.content.startsWith("Tool failed")
		)
			urls.push(...mergeRequestUrlsIn(message.content));
	}
	return urls;
}

/** GitLab's merge request JSON as a state. */
export function mergeRequestStateFrom(json: {
	state?: unknown;
	draft?: unknown;
	work_in_progress?: unknown;
}): MergeRequestState | undefined {
	if (json.state === "merged") return "merged";
	if (json.state === "closed") return "closed";
	if (json.state === "opened")
		return json.draft === true || json.work_in_progress === true
			? "draft"
			: "open";
	return undefined;
}

const CI_RUNNING = new Set([
	"created",
	"pending",
	"running",
	"preparing",
	"waiting_for_resource",
	"waiting_for_callback",
	"scheduled",
	"canceling",
]);
const CI_WAITING = new Set([
	"created",
	"pending",
	"preparing",
	"waiting_for_resource",
	"waiting_for_callback",
	"scheduled",
]);
const CI_MAX_JOBS = 60;

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: undefined;
}

/** The pipeline's status as one word. GitLab says "success" even when a job
 * that is allowed to fail did; its detailed status names that case. A
 * canceled, skipped or manual pipeline says nothing either way. */
export function mergeRequestCiStatusFrom(
	pipeline: unknown,
): MergeRequestCiStatus {
	const p = record(pipeline);
	if (!p) return "none";
	const status = typeof p.status === "string" ? p.status : "";
	if (status === "success") {
		const group = record(p.detailed_status)?.group;
		return group === "success-with-warnings" ? "warnings" : "passed";
	}
	if (status === "failed") return "failed";
	if (CI_RUNNING.has(status)) return "running";
	if (status === "manual") return "manual";
	return "none";
}

function wholeSeconds(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? Math.round(value)
		: undefined;
}

/** One GitLab job's state for the graph. Undefined for a status GitLab may
 * add later, so the job is left out rather than drawn wrongly. */
export function mergeRequestCiJobState(
	job: unknown,
): MergeRequestCiJobState | undefined {
	const j = record(job);
	const status = typeof j?.status === "string" ? j.status : "";
	if (status === "success") return "passed";
	if (status === "failed")
		return j?.allow_failure === true ? "warning" : "failed";
	if (status === "running") return "running";
	if (status === "created") return "created";
	if (status === "skipped") return "skipped";
	if (status === "manual") return "manual";
	if (status === "canceled" || status === "canceling") return "canceled";
	if (CI_WAITING.has(status)) return "pending";
	return undefined;
}

/** The stage's own state: the most pressing of its jobs' states. */
const STAGE_ORDER: MergeRequestCiJobState[] = [
	"failed",
	"running",
	"pending",
	"created",
	"manual",
	"canceled",
	"warning",
];

export function mergeRequestCiStageState(
	states: MergeRequestCiJobState[],
): MergeRequestCiJobState {
	for (const state of STAGE_ORDER) if (states.includes(state)) return state;
	return states.length > 0 && states.every((state) => state === "skipped")
		? "skipped"
		: "passed";
}

/** Jobs grouped by stage, as GitLab's pipeline graph does. GitLab lists jobs
 * newest first and creates them stage by stage, so jobs are put in id order
 * (when every job has one) and stages keep the order they first appear in.
 * Jobs within a stage are by name. A job without a stage goes in "other". */
export function mergeRequestCiStagesFrom(
	jobs: unknown,
	now: number = Date.now(),
	/** Trigger jobs (GitLab keeps them apart from ordinary jobs), and the
	 * pipelines they started by job id. */
	bridges: unknown = [],
	downstreams: ReadonlyMap<number, MergeRequestCiDownstream> = new Map(),
): MergeRequestCiStage[] {
	const raw = [
		...(Array.isArray(jobs) ? jobs : []),
		...(Array.isArray(bridges) ? bridges : []),
	]
		.map(record)
		.filter(
			(job): job is Record<string, unknown> =>
				job !== undefined && typeof job.name === "string",
		);
	if (raw.every((job) => typeof job.id === "number"))
		raw.sort((a, b) => (a.id as number) - (b.id as number));
	const stages = new Map<string, MergeRequestCiGraphJob[]>();
	for (const job of raw) {
		const status = mergeRequestCiJobState(job);
		if (!status) continue;
		const stage =
			typeof job.stage === "string" && job.stage.trim() ? job.stage : "other";
		const started =
			typeof job.started_at === "string" ? Date.parse(job.started_at) : NaN;
		const seconds =
			status === "running"
				? Number.isFinite(started)
					? Math.max(0, Math.round((now - started) / 1000))
					: undefined
				: status === "passed" || status === "failed" || status === "warning"
					? wholeSeconds(job.duration)
					: undefined;
		const downstream =
			typeof job.id === "number" ? downstreams.get(job.id) : undefined;
		const link = downstream?.url ?? job.web_url;
		const url =
			typeof link === "string" && /^https?:\/\//.test(link) ? link : undefined;
		const list = stages.get(stage) ?? [];
		list.push({
			...(typeof job.id === "number" ? { id: job.id } : {}),
			name: job.name as string,
			status,
			...(downstream ? { downstream } : {}),
			...(url ? { url } : {}),
			...(seconds === undefined ? {} : { seconds }),
		});
		stages.set(stage, list);
	}
	return [...stages].map(([name, list]) => {
		const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name));
		return {
			name,
			status: mergeRequestCiStageState(sorted.map((job) => job.status)),
			passed: sorted.filter(
				(job) => job.status === "passed" || job.status === "warning",
			).length,
			total: sorted.length,
			jobs: sorted,
		};
	});
}

/** GitLab's head pipeline (and, when read, its jobs) as a summary. */
export function mergeRequestCiFrom(
	pipeline: unknown,
	jobs?: unknown,
	extra: {
		approved?: boolean;
		now?: number;
		bridges?: unknown;
		downstreams?: ReadonlyMap<number, MergeRequestCiDownstream>;
	} = {},
): MergeRequestCi {
	const now = extra.now ?? Date.now();
	const p = record(pipeline);
	let status = mergeRequestCiStatusFrom(pipeline);
	const ranked: Array<MergeRequestCiJob & { rank: number }> = [];
	let unfinished = 0;
	let total = 0;
	for (const raw of Array.isArray(jobs) ? jobs : []) {
		const job = record(raw);
		if (!job || typeof job.name !== "string") continue;
		total += 1;
		const jobStatus = typeof job.status === "string" ? job.status : "";
		if (CI_RUNNING.has(jobStatus)) unfinished += 1;
		if (jobStatus === "failed") {
			const allowed = job.allow_failure === true;
			ranked.push({
				name: job.name,
				status: allowed ? "warning" : "failed",
				seconds: wholeSeconds(job.duration),
				rank: allowed ? 1 : 0,
			});
		} else if (jobStatus === "running") {
			const started =
				typeof job.started_at === "string" ? Date.parse(job.started_at) : NaN;
			ranked.push({
				name: job.name,
				status: "running",
				seconds: Number.isFinite(started)
					? Math.max(0, Math.round((now - started) / 1000))
					: undefined,
				rank: 2,
			});
		} else if (CI_WAITING.has(jobStatus)) {
			ranked.push({ name: job.name, status: "pending", rank: 3 });
		} else if (jobStatus === "success") {
			ranked.push({
				name: job.name,
				status: "passed",
				seconds: wholeSeconds(job.duration),
				rank: 4,
			});
		}
	}
	if (status === "passed" && ranked.some((job) => job.status === "warning"))
		status = "warnings";
	ranked.sort((a, b) => a.rank - b.rank);
	return {
		status,
		pipelineId: typeof p?.id === "number" ? p.id : undefined,
		pipelineUrl: typeof p?.web_url === "string" ? p.web_url : undefined,
		jobs: ranked
			.slice(0, CI_MAX_JOBS)
			.map(({ name, status: jobStatus, seconds }) => ({
				name,
				status: jobStatus,
				...(seconds === undefined ? {} : { seconds }),
			})),
		moreJobs: Math.max(0, ranked.length - CI_MAX_JOBS),
		unfinished,
		total,
		...((Array.isArray(jobs) && jobs.length > 0) ||
		(Array.isArray(extra.bridges) && extra.bridges.length > 0)
			? {
					stages: mergeRequestCiStagesFrom(
						jobs,
						now,
						extra.bridges,
						extra.downstreams,
					),
				}
			: {}),
		...(extra.approved === undefined ? {} : { approved: extra.approved }),
	};
}

/** The jobs are read for any pipeline that shows a pill with a card. */
export function mergeRequestCiNeedsJobs(pipeline: unknown): boolean {
	return mergeRequestCiStatusFrom(pipeline) !== "none";
}

/** Whether a job in this state can be started again from the panel (a failed
 * or canceled one: retry) or started for the first time (a manual one: play). */
export function mergeRequestCiJobAction(
	status: MergeRequestCiJobState,
): "retry" | "play" | undefined {
	if (status === "failed" || status === "warning" || status === "canceled")
		return "retry";
	if (status === "manual") return "play";
	return undefined;
}

export const MERGE_REQUEST_STATE_TEXT: Record<MergeRequestState, string> = {
	open: "Open",
	draft: "Draft",
	merged: "Merged",
	closed: "Closed",
};
