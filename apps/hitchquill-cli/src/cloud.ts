import { inspectLocalRepository as inspect } from "@hitchquill/sdk";

// The helpers live in the SDK so the editor shares them; the CLI re-exports them
// under the path it has always imported them from.
export {
	chooseCloudMcpServers,
	defaultRun,
	describeCloudMcp,
	describeEvent,
	httpsRepositoryUrl,
	inspectLocalRepository,
	type LocalRepository,
	MAX_CLOUD_BUDGET_USD,
	type McpConfigFile,
	memoryMentionsBranches,
	pickEnvironment,
	pushSnapshot,
	type Run,
	readGitAuthor,
	readGlabCredential,
	readUserMemory,
	signInToDatabricks,
	toolchainHint,
} from "@hitchquill/sdk";

/**
 * TODO: repo-less cloud tasks (input files uploaded to HitchQuill's server, no
 * clone, no branch) are being built on the server. Until they ship, a cloud
 * task needs a project with an origin; everything local needs no project.
 */
export const CLOUD_NEEDS_PROJECT =
	'A cloud task needs a project with an "origin" on an https address until repo-less cloud tasks ship. Run this inside such a project, or name one with --repository (cloud run) or --folder (schedule). Local work needs no project.';

/** The folder's repository, or undefined when it is not a project with an origin. */
export async function repositoryOrUndefined(
	folder: string,
): Promise<{ repository: string } | undefined> {
	try {
		const found = await inspect(folder);
		return found?.repository ? { repository: found.repository } : undefined;
	} catch {
		return undefined;
	}
}
