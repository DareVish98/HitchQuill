import { type CiLogIngestion, ingestCiLog } from "./review.js";

export type GitLabClientConfig = {
	baseUrl: string;
	projectId: string;
	token: string;
	timeoutMs?: number;
};

export type GitLabMergeRequest = {
	id: number;
	iid: number;
	title: string;
	description?: string;
	state: string;
	draft?: boolean;
	web_url: string;
	source_branch: string;
	target_branch: string;
};

export type CreateGitLabMergeRequestInput = {
	sourceBranch: string;
	targetBranch: string;
	title: string;
	description?: string;
	draft?: boolean;
	removeSourceBranch?: boolean;
	squash?: boolean;
	/** Creating an MR is a remote mutation and must be explicitly confirmed. */
	approved: boolean;
};

export type GitLabPipeline = {
	id: number;
	status: string;
	ref?: string;
	sha?: string;
	web_url?: string;
};

export type GitLabPipelineJob = {
	id: number;
	name: string;
	stage: string;
	status: string;
	allow_failure?: boolean;
	web_url?: string;
};

export class GitLabClient {
	constructor(private readonly config: GitLabClientConfig) {
		const url = new URL(config.baseUrl);
		const loopback =
			url.hostname === "localhost" ||
			url.hostname === "::1" ||
			/^127(?:\.[0-9]{1,3}){3}$/.test(url.hostname);
		if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
			throw new Error("GitLab base URL must use HTTPS (HTTP is loopback-only)");
		if (url.username || url.password)
			throw new Error("GitLab base URL must not contain credentials");
		if (!config.projectId.trim())
			throw new Error("GitLab project ID is required");
		if (!config.token.trim()) throw new Error("GitLab token is required");
	}

	getMergeRequest(iid: number): Promise<GitLabMergeRequest> {
		return this.requestJson("GET", `/merge_requests/${positiveId(iid)}`);
	}

	/** The open merge request for a source branch, if there is one. */
	async findOpenMergeRequest(
		sourceBranch: string,
	): Promise<GitLabMergeRequest | undefined> {
		const found = await this.requestJson<GitLabMergeRequest[]>(
			"GET",
			`/merge_requests?state=opened&source_branch=${encodeURIComponent(sourceBranch)}&per_page=1`,
		);
		return Array.isArray(found) ? found[0] : undefined;
	}

	async createMergeRequest(
		input: CreateGitLabMergeRequestInput,
	): Promise<GitLabMergeRequest> {
		if (!input.approved)
			throw new Error("creating a GitLab merge request requires approval");
		const title =
			input.draft && !/^draft:\s/i.test(input.title)
				? `Draft: ${input.title}`
				: input.title;
		return await this.requestJson("POST", "/merge_requests", {
			source_branch: input.sourceBranch,
			target_branch: input.targetBranch,
			title,
			description: input.description,
			remove_source_branch: input.removeSourceBranch,
			squash: input.squash,
		});
	}

	getPipeline(id: number): Promise<GitLabPipeline> {
		return this.requestJson("GET", `/pipelines/${positiveId(id)}`);
	}

	getPipelineJobs(id: number): Promise<GitLabPipelineJob[]> {
		return this.requestJson("GET", `/pipelines/${positiveId(id)}/jobs`);
	}

	async getJobTrace(
		id: number,
		options: {
			maxBytes?: number;
			redactPatterns?: Array<string | RegExp>;
		} = {},
	): Promise<CiLogIngestion> {
		const response = await this.request("GET", `/jobs/${positiveId(id)}/trace`);
		const requestedBytes = Math.max(
			0,
			Math.min(options.maxBytes ?? 64 * 1024, 1024 * 1024),
		);
		return ingestCiLog({
			content: await readBoundedText(response, requestedBytes + 64 * 1024),
			maxBytes: requestedBytes,
			redactPatterns: [
				literalPattern(this.config.token),
				...(options.redactPatterns ?? []),
			],
		});
	}

	async retryJob(id: number, approved: boolean): Promise<GitLabPipelineJob> {
		if (!approved) throw new Error("retrying a GitLab job requires approval");
		return await this.requestJson("POST", `/jobs/${positiveId(id)}/retry`);
	}

	addMergeRequestNote(iid: number, body: string): Promise<unknown> {
		return this.requestJson(
			"POST",
			`/merge_requests/${positiveId(iid)}/notes`,
			{
				body,
			},
		);
	}

	private async requestJson<T>(
		method: string,
		path: string,
		body?: unknown,
	): Promise<T> {
		const response = await this.request(method, path, body);
		if (response.status === 204) return undefined as T;
		return (await response.json()) as T;
	}

	private async request(
		method: string,
		path: string,
		body?: unknown,
	): Promise<Response> {
		const base = this.config.baseUrl.replace(/\/$/, "");
		const project = encodeURIComponent(this.config.projectId);
		const response = await fetch(`${base}/api/v4/projects/${project}${path}`, {
			method,
			signal: AbortSignal.timeout(
				Math.max(1_000, Math.min(this.config.timeoutMs ?? 30_000, 120_000)),
			),
			headers: {
				"private-token": this.config.token,
				...(body ? { "content-type": "application/json" } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		});
		if (!response.ok) {
			const detail = ingestCiLog({
				content: await readBoundedText(response, 8_192),
				maxBytes: 4_096,
				redactPatterns: [literalPattern(this.config.token)],
			}).content;
			throw new Error(
				`GitLab returned ${response.status}${detail ? `: ${detail}` : ""}`,
			);
		}
		return response;
	}
}

async function readBoundedText(
	response: Response,
	maxBytes: number,
): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (size < maxBytes) {
			const { done, value } = await reader.read();
			if (done) break;
			const remaining = maxBytes - size;
			const chunk = value.subarray(0, remaining);
			chunks.push(chunk);
			size += chunk.byteLength;
			if (chunk.byteLength < value.byteLength) break;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	const combined = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(combined);
}

function positiveId(id: number): number {
	if (!Number.isSafeInteger(id) || id <= 0)
		throw new Error("invalid GitLab id");
	return id;
}

function literalPattern(value: string): RegExp {
	return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
}
