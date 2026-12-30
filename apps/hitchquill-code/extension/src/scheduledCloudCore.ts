import {
	HitchQuillAgent,
	inspectLocalRepository,
	readGitAuthor,
	readGlabCredential,
	signInToDatabricks,
} from "@hitchquill/sdk";
import { CloudAccessService } from "./cloudAccess";
import { CloudScheduleClient } from "./scheduledCloud";
import { type FilesUi, prepareTaskFiles } from "./taskFiles";

const FILES_KEY = "hitchquill.scheduledCloud.files";

/** What a cloud schedule client needs from the app it runs in. */
export type CloudScheduleHost = {
	/** The stored HitchQuill sign-in token for the server. */
	token(): Promise<string | undefined>;
	/** The server's address. */
	baseUrl(): string;
	/** Where the files chosen for each task are remembered, on this computer. */
	state: {
		get<T>(key: string, fallback: T): T;
		update(key: string, value: unknown): PromiseLike<void> | Promise<void>;
	};
	/** Asks about files. */
	filesUi: () => FilesUi;
	/** Project folders open where the person works. */
	openFolders(): string[];
	isBusiness(): boolean;
	/** The Databricks workspace a run signs in to, or "". */
	databricksHost(): string;
	openBrowser(url: string): PromiseLike<boolean> | Promise<boolean>;
};

/**
 * Cloud scheduled tasks for HitchQuill Code and the HitchQuill app: where the
 * server is, who is signed in, and how a run that waited for this computer is
 * started with this person's own GitLab and Databricks sign-ins (the same ones
 * `/cloud` uses). Nothing is kept: the sign-ins go to the task's pod and
 * nowhere else.
 */
export function createCloudScheduleCore(
	options: CloudScheduleHost,
): CloudScheduleClient {
	const agent = async (): Promise<HitchQuillAgent | undefined> => {
		const token = await options.token();
		if (!token) return undefined;
		try {
			return HitchQuillAgent.create({ baseUrl: options.baseUrl(), token });
		} catch {
			return undefined;
		}
	};
	return new CloudScheduleClient({
		agent,
		isBusiness: options.isBusiness,
		openFolders: options.openFolders,
		repositoryOf: async (folder) =>
			(await inspectLocalRepository(folder).catch(() => undefined))?.repository,
		chooseFiles: async ({ startAt, remembered, prompt }) => {
			const prepared = await prepareTaskFiles({
				ui: options.filesUi(),
				...(startAt ? { startAt } : {}),
				...(remembered ? { remembered } : {}),
				...(prompt ? { prompt } : {}),
				what: "scheduled task",
			});
			if (!prepared.ok)
				return {
					ok: false,
					message: prepared.cancelled
						? "Not saved: no files were sent."
						: prepared.message,
				};
			return {
				ok: true,
				data: prepared.packed.data,
				paths: prepared.paths,
			};
		},
		rememberedFiles: (taskId) =>
			options.state.get<Record<string, string[]>>(FILES_KEY, {})[taskId],
		rememberFiles: async (taskId, paths) => {
			await options.state.update(FILES_KEY, {
				...options.state.get<Record<string, string[]>>(FILES_KEY, {}),
				[taskId]: paths,
			});
		},
		startWithOwnSignIns: async (client, waiting, folder) => {
			const { launch } = waiting;
			// A task that brings files has no repository, so no GitLab sign-in:
			// the server already holds its files.
			const host = launch.repository
				? new URL(launch.repository).hostname
				: undefined;
			const git = host
				? await readGlabCredential(host).catch(() => undefined)
				: undefined;
			if (host && !git)
				return {
					ok: false,
					message: `This task pushes as you, so it needs your GitLab sign-in for ${host}. Run "glab auth login --hostname ${host}" and try again.`,
				};
			const author = folder
				? await readGitAuthor(folder).catch(() => undefined)
				: undefined;
			const start = (
				modelCredential?: Awaited<ReturnType<typeof signInToDatabricks>>,
			) =>
				client.startCloudTask({
					...(launch.repository
						? { repository: launch.repository, baseRef: launch.baseRef }
						: { bundleId: launch.bundleId }),
					objective: launch.objective,
					idempotencyKey: launch.idempotencyKey,
					// Its saved secrets and sign-ins come with the run.
					...(launch.scheduledTaskId
						? { scheduledTaskId: launch.scheduledTaskId }
						: {}),
					profile: launch.profile,
					permissionMode: launch.permissionMode,
					...(launch.modelId ? { modelId: launch.modelId } : {}),
					...(launch.effort ? { effort: launch.effort } : {}),
					...(git ? { gitCredential: git } : {}),
					...(modelCredential
						? {
								modelCredential: {
									provider: "databricks" as const,
									workspaceUrl: modelCredential.workspaceUrl,
									refreshToken: modelCredential.refreshToken,
									clientId: modelCredential.clientId,
								},
							}
						: {}),
					...(author ? { author } : {}),
				});
			// A Databricks sign-in kept in Library → Sign-ins does for the model:
			// the server links it to the run, and nothing opens the browser.
			const stored = await client
				.listCloudConnections()
				.then(({ connections }) =>
					connections.some(
						(item) => item.kind === "databricks" && item.status === "active",
					),
				)
				.catch(() => false);
			if (stored) {
				try {
					const started = await start();
					return { ok: true, remoteRunId: started.run.id };
				} catch {
					// An older server wants a sign-in of the task's own: make one.
				}
			}
			const workspaceUrl = options.databricksHost().trim();
			if (!workspaceUrl)
				return {
					ok: false,
					message:
						"A cloud task signs in to Databricks as you, and no Databricks workspace is set. Add a Databricks sign-in in Library → Sign-ins.",
				};
			let model: Awaited<ReturnType<typeof signInToDatabricks>>;
			try {
				model = await signInToDatabricks({
					workspaceUrl,
					openBrowser: async (url) => Boolean(await options.openBrowser(url)),
				});
			} catch (error) {
				return {
					ok: false,
					message: `The task could not get its own Databricks sign-in: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
			try {
				const started = await start(model);
				return { ok: true, remoteRunId: started.run.id };
			} catch (error) {
				return {
					ok: false,
					message: `The task could not be started: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
		},
	});
}

/**
 * The Sign-ins tab for HitchQuill Code and the HitchQuill app: signs in to a
 * workspace in the browser and hands the result to the server, keeping
 * nothing here.
 */
export function createCloudAccessCore(options: {
	token(): Promise<string | undefined>;
	baseUrl(): string;
	isBusiness(): boolean;
	/** The Databricks workspace a new sign-in starts from, or "". */
	defaultHost(): string;
	openBrowser(url: string): PromiseLike<boolean> | Promise<boolean>;
	notify(message: string): void;
	/** Slack's app and server as the admin's catalog set them, or nothing. */
	slack?: {
		available(): boolean;
		signIn(): Promise<{ refreshToken: string; clientId: string }>;
	};
}): CloudAccessService {
	const slack = options.slack;
	return new CloudAccessService({
		agent: async () => {
			const token = await options.token();
			if (!token) return undefined;
			try {
				return HitchQuillAgent.create({ baseUrl: options.baseUrl(), token });
			} catch {
				return undefined;
			}
		},
		isBusiness: options.isBusiness,
		signIn: (workspaceUrl) =>
			signInToDatabricks({
				workspaceUrl,
				openBrowser: async (url) => Boolean(await options.openBrowser(url)),
			}),
		...(slack
			? {
					signInSlack: () => slack.signIn(),
					slackAvailable: () => slack.available(),
				}
			: {}),
		defaultHost: () => options.defaultHost().trim(),
		notify: options.notify,
		openUrl: async (url) => {
			await options.openBrowser(url);
		},
	});
}
