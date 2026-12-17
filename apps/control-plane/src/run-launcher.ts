import type { KubeApi, KubeJobState } from "./kube-client.js";
import {
	buildInputsSecret,
	buildJob,
	type GitOAuth,
	jobNames,
	type ModelCredential,
	ownerPatch,
	type RemoteJobConfig,
	type RemoteJobInput,
	type RunIdentity,
	type TaskMcpServer,
	UNSAVED_WORK_SECONDS,
} from "./remote-job.js";

/** Supplies the token the pod uses to clone and push. How a token is minted
 * for a given user (OAuth, project access token) is a separate decision; the
 * launcher only needs this. */
export interface GitCredentialProvider {
	issue(input: {
		tenantId: string;
		userId: string;
		repository: string;
		runId: string;
	}): Promise<{ token: string }>;
}

/** One shared token from configuration. For development and staging only: it
 * acts as one account, not as the user. */
export class StaticGitCredentials implements GitCredentialProvider {
	constructor(private readonly token: string) {}
	async issue(): Promise<{ token: string }> {
		return { token: this.token };
	}
}

/** A GitLab credential the user supplied for this run. It goes straight into
 * the pod's Secret and is never stored by the control plane. */
export type UserGitCredential = {
	token: string;
	oauth?: GitOAuth;
};

export type LaunchInput = RunIdentity & {
	/** Absent for a task that brings files instead: it needs no git sign-in. */
	repository?: string;
	objective: string;
	/** The user's own credential; when absent the configured provider is used. */
	gitCredential?: UserGitCredential;
	profile?: string;
	/** The admin's decision about commands (see RemoteJobInput). */
	commandPolicy?: RemoteJobInput["commandPolicy"];
	forwardedEnv?: Record<string, string>;
	gitAuthor?: { name: string; email: string };
	/** The task's own Databricks sign-in (see RemoteJobInput). */
	modelCredential?: ModelCredential;
	mcpServers?: TaskMcpServer[];
	memory?: string;
};

export type RemoteRunLauncherOptions = {
	kube: KubeApi;
	config: RemoteJobConfig;
	/** Used for runs that bring no credential of their own. */
	git?: GitCredentialProvider;
	issueWorkerToken: (input: {
		tenantId: string;
		userId: string;
		runId: string;
		ttlSeconds: number;
	}) => string;
};

export class RemoteRunLauncher {
	constructor(private readonly options: RemoteRunLauncherOptions) {}

	/** Creates the run's Secret and Job. Safe to call again for the same run:
	 * an existing Secret or Job is reused. */
	async launch(input: LaunchInput): Promise<void> {
		const { kube, config } = this.options;
		// A task with no repository has nothing to clone or push, so the pod gets
		// no git credential at all.
		const gitToken = !input.repository
			? undefined
			: (input.gitCredential?.token ??
				(
					await this.requiredGit().issue({
						tenantId: input.tenantId,
						userId: input.userId,
						repository: input.repository,
						runId: input.runId,
					})
				).token);
		const workerToken = this.options.issueWorkerToken({
			tenantId: input.tenantId,
			userId: input.userId,
			runId: input.runId,
			// Outlives the pod's deadline by an hour so a late final report lands.
			ttlSeconds: config.activeDeadlineSeconds + UNSAVED_WORK_SECONDS + 3_600,
		});
		const job = {
			runId: input.runId,
			tenantId: input.tenantId,
			userId: input.userId,
			...(input.chatId ? { chatId: input.chatId } : {}),
			objective: input.objective,
			workerToken,
			...(gitToken ? { gitToken } : {}),
			...(input.gitCredential?.oauth && gitToken
				? { gitOauth: input.gitCredential.oauth }
				: {}),
			...(input.profile ? { profile: input.profile } : {}),
			...(input.commandPolicy ? { commandPolicy: input.commandPolicy } : {}),
			...(input.gitAuthor ? { gitAuthor: input.gitAuthor } : {}),
			...(input.forwardedEnv ? { forwardedEnv: input.forwardedEnv } : {}),
			...(input.modelCredential
				? { modelCredential: input.modelCredential }
				: {}),
			...(input.mcpServers && input.mcpServers.length > 0
				? { mcpServers: input.mcpServers }
				: {}),
			...(input.memory ? { memory: input.memory } : {}),
		};
		const names = jobNames(input);
		await kube.createSecret(config.namespace, buildInputsSecret(job, config));
		try {
			const { uid } = await kube.createJob(
				config.namespace,
				buildJob(job, config),
			);
			await kube.patchSecret(
				config.namespace,
				names.secret,
				ownerPatch(names.job, uid),
			);
		} catch (error) {
			// Do not leave credentials behind for a Job that never started.
			await kube
				.deleteSecret(config.namespace, names.secret)
				.catch(() => undefined);
			throw error;
		}
	}

	private requiredGit(): GitCredentialProvider {
		if (!this.options.git) throw new Error("no GitLab credential available");
		return this.options.git;
	}

	/** The kinds of pod a task may ask for, `default` first. */
	profiles(): Array<{ name: string; description?: string }> {
		return [
			{ name: "default", description: "git and Node only" },
			...Object.entries(this.options.config.profiles ?? {}).map(
				([name, profile]) => ({
					name,
					...(profile.description ? { description: profile.description } : {}),
				}),
			),
		];
	}

	hasProfile(name: string): boolean {
		return this.profiles().some((profile) => profile.name === name);
	}

	/** The variable names a user may send with a task. */
	/** Whether the deployment itself lets tasks run commands, for the admin's screen. */
	commandsAllowedByDeployment(): boolean {
		return this.options.config.allowCommands === true;
	}

	forwardedEnvNames(): string[] {
		return this.options.config.forwardedEnv ?? [];
	}

	/** Whether a repository may be used. With no host list configured only the
	 * shared token may be used, never a user's own. */
	allowsRepository(repository: string, withUserCredential: boolean): boolean {
		const hosts = this.options.config.gitHosts;
		if (!hosts) return !withUserCredential;
		try {
			return hosts.includes(new URL(repository).hostname.toLowerCase());
		} catch {
			return false;
		}
	}

	/** Whether a shared token is configured for runs that bring none. */
	hasSharedGitCredential(): boolean {
		return this.options.git !== undefined;
	}

	/** Stops the pod and removes its credentials. Best effort and idempotent. */
	async cancel(identity: RunIdentity): Promise<void> {
		const { kube, config } = this.options;
		const names = jobNames(identity);
		await kube.deleteJob(config.namespace, names.job);
		await kube.deleteSecret(config.namespace, names.secret);
	}

	/** The name of the run's Job, which is also its pod's name prefix. */
	jobName(identity: RunIdentity): string {
		return jobNames(identity).job;
	}

	/** The pod a terminal opens on: the run's running pod, if it has one. */
	async terminalTarget(
		identity: RunIdentity,
	): Promise<
		{ namespace: string; pod: string; container: string } | undefined
	> {
		const { kube, config } = this.options;
		if (!kube.findRunningPod) return undefined;
		const pod = await kube.findRunningPod(
			config.namespace,
			jobNames(identity).job,
		);
		return pod
			? { namespace: config.namespace, pod, container: "worker" }
			: undefined;
	}

	/** Why a task that never started is not going to: its Job has failed and
	 * nothing is running. Undefined while it may still start (or when there is
	 * nothing to say). The worker's own last line is in the message when the
	 * container left one. */
	async startupFailure(identity: RunIdentity): Promise<string | undefined> {
		const { kube, config } = this.options;
		const names = jobNames(identity);
		const job = await kube.getJob(config.namespace, names.job);
		if (!job || job.active > 0 || job.failed === 0 || job.succeeded > 0)
			return undefined;
		const why = await kube
			.podFailure?.(config.namespace, names.job)
			.catch(() => undefined);
		const detail = [
			why?.reason,
			why?.exitCode !== undefined ? `exit code ${why.exitCode}` : undefined,
		]
			.filter(Boolean)
			.join(", ");
		const last = why?.message?.trim().split("\n").at(-1)?.slice(0, 300);
		return `the task's pod stopped before it started${detail ? ` (${detail})` : ""}${last ? `: ${last}` : ""}`;
	}

	async describe(identity: RunIdentity): Promise<KubeJobState | undefined> {
		return this.options.kube.getJob(
			this.options.config.namespace,
			jobNames(identity).job,
		);
	}
}
