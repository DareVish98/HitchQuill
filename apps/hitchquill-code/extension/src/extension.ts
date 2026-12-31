import { createHash, randomUUID } from "node:crypto";
import { readFileSync, unwatchFile, watchFile } from "node:fs";
import { chmod, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	installShim,
	pathAdvice,
	removeOldNpmCli,
} from "@hitchquill/core/shell-command";
import {
	type CloudMcpChoice,
	chooseCloudMcpServers,
	type McpConfigFile,
	type McpFileServer,
} from "@hitchquill/sdk";
import * as vscode from "vscode";
import { AdminScreen } from "./adminScreen";
import { AgentNode, type AgentRun, AgentsTree } from "./agents";
import { answerAppDataRequests, appDataSources } from "./appDataHost";
import { ApprovalInbox } from "./approvalInbox";
import { artifactServerUrl, serverConfigured } from "./artifacts";
import { openBrowserCommand } from "./browserOpen";
import {
	BudgetService,
	budgetService,
	setBudgetService,
} from "./budgetService";
import { CanvasManager } from "./canvas";
import { CanvasesTree } from "./canvases";
import { type ChangesSource, ChangesTabs } from "./changesView";
import { deleteChatFolder, moveChatSession } from "./chatFolders";
import { setCityLink } from "./cityLink";
import {
	answerAgentLogRequests,
	CloudTasks,
	registerCloudTaskCommands,
} from "./cloudTasks";
import { CloudTaskTabs } from "./cloudTaskView";
import { classifyConfigChange, DeferredRestart } from "./configRestart";
import { openConfigureAuto } from "./configureAuto";
import { ContextCollector, promptContextItem } from "./context";
import {
	businessRecoveryActions,
	chatSupportLines,
	lastDaemonExit,
	plainStartupMessage,
	recentDaemonLog,
	supportDetails,
	tailLogFile,
} from "./crashRecovery";
import { CredentialKey } from "./credentialBroker";
import {
	discoverCandidateRepoRoots,
	readSessionsFile,
	registerCrossRepoSessions,
} from "./crossRepoSessions";
import { DatabricksSignInHandler } from "./databricksAuth";
import {
	DATABRICKS_SIGN_IN_ERROR,
	databricksSignedIn,
	promptDatabricksSignIn,
} from "./databricksSignInPrompt";
import { applyDefaultConfig, loginRequired } from "./defaultConfig";
import { setDeveloperView, useDeliverableStore } from "./deliverables";
import {
	installDialogs,
	showForm,
	showInputBox,
	showModalWarning,
	showQuickPick,
} from "./dialogs";
import { DiffManager } from "./diffs";
import {
	CATALOG_SERVER_PREFIX,
	catalogAuthTypeFor,
	currentEdition,
	isBusiness,
	onEditionChanged,
} from "./edition";
import { EditionService, registerEditionCommands } from "./editionService";
import { EveryCityOrchestrations } from "./everyCityOrchestrations";
import { HeadquartersScreen, type HeadquartersSite } from "./headquarters";
import type { McpHealthInput } from "./headquartersLogic";
import { siteState } from "./headquartersLogic";
import type { CityScope } from "./headquartersWorld";
import { registerHitchQuillSessionsBridge } from "./hitchquillSessionsBridge";
import { HitchQuillInlineCompletionProvider } from "./inline";
import { JiraEditTabs } from "./jiraEditTab";
import { registerHitchQuillLanguageModelProvider } from "./languageModelProvider";
import { startLearnedMemoryStatus } from "./learnedMemory";
import {
	copyLegacyGlobalStorage,
	migrateLegacyGlobalState,
	migrateLegacySettings,
	renameLegacySecrets,
} from "./legacyMigration";
import { type LibraryDependencies, LibraryPanel } from "./library";
import { LibrarySectionsTree } from "./librarySections";
import { runLoginGate } from "./loginGate";
import {
	loginGateDisabled,
	setLoginGatePending,
	setLoginRequired,
	waitForLoginGate,
} from "./loginState";
import {
	type McpOAuthClient,
	mcpOAuthTokenStatus,
	parseMcpOAuthClient,
	savedMcpOAuthToken,
	signInForCloud,
	signInMcpOAuth,
} from "./mcpOAuth";
import { McpsTree } from "./mcps";
import { rememberMcpUrls } from "./mcpUrls";
import {
	autoModelSelectionEnabled,
	configuredChatModel,
	DEFAULT_PERMISSION_MODES,
	type DefaultPermissionMode,
	defaultNewChatPermissionMode,
	setDefaultNewChatPermissionMode,
} from "./modelConfiguration";
import { modelLabel } from "./modelNames";
import { MultiChatManager } from "./multiChat";
import {
	registerNativeChatParticipant,
	toDaemonPermissionMode,
} from "./nativeChat";
import { setNotificationLog } from "./notifications";
import { asPrefill } from "./orchestrationOffer";
import {
	exportConfiguration,
	importConfiguration,
	openGuidedSettings,
	runProviderSetup,
	showProviderHealth,
} from "./productSetup";
import { showProviderBoundary } from "./providerBoundary";
import {
	explainRebasePushFailure,
	REBASE_PUSH_CONFIRM,
	type RebasePushResult,
	readRebasePushDetails,
	rebasePushDetail,
	rebasePushQuestion,
	rebasePushSuccess,
} from "./rebasePush";
import { RepoWorkspaceRegistry } from "./repoWorkspaces";
import { ReviewView } from "./review";
import { DaemonClient } from "./rpc";
import { answerScheduledRequests } from "./scheduledChat";
import {
	createCloudAccess,
	createCloudScheduleClient,
} from "./scheduledCloudHost";
import { type ScheduledForm, ScheduledTasksService } from "./scheduledService";
import { ScheduledTaskStore } from "./scheduledTasks";
import { appSecrets } from "./secretFile";
import { type ChatFolderNode, type SessionNode, SessionTree } from "./sessions";
import { registerShell } from "./shell";
import { waitForSignedIn } from "./signInWait";
import { SkillNode, SkillsTree } from "./skills";
import { statusName } from "./statusName";
import {
	configureSubagentModelWeights,
	selectSubagentModel,
} from "./subagentModelConfig";
import { summarizeChoice } from "./taskFiles";
import { editorFilesUi } from "./taskFilesUi";
import { type TaskRecord, TaskTree } from "./tasks";
import {
	type AgentTerminal,
	AgentTerminalTree,
	openUserTerminal,
	showAgentTerminalSnapshot,
} from "./terminals";
import { registerThemeColours } from "./themeColours";
import { answerAppViewRequests, trackPanel, uiViews } from "./uiViews";
import { HitchQuillUpdateService } from "./updateService";
import { UsageTree } from "./usage";
import { openUserMemory } from "./userMemory";

/**
 * Whether there is any real folder for the single top-level `daemon` (see
 * `activate()` below) to pin its subprocess to. `VsCodeDaemonTransport.
 * start()` (`rpc.ts`) resolves that subprocess's cwd as `this.cwdOverride ??
 * vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir()` -- this
 * mirrors that exact fallback chain's second link so the guard below can't
 * drift out of sync with it.
 *
 * This is deliberately checked via `workspaceFolders`, not e.g. a basename
 * check against the Agents window's reserved workspace file: an earlier
 * version of this guard did exactly that and still let a stray
 * home-directory-rooted daemon through, because `vscode.workspace.
 * workspaceFile` isn't necessarily resolved yet by the time an extension's
 * `activate()` runs (a `workspaceFolders`-based check has no such race,
 * since it's the exact same property the fallback chain above reads).
 * The Agents window also has no single "primary" repo of its own even once
 * folders exist -- it mounts zero or more repos on demand via
 * `RepoWorkspaceRegistry`, each with its own correctly `cwdOverride`'d
 * daemon connection -- so `workspaceFolders?.[0]` is never a meaningful "the
 * repo" for it either way, but "is there at least one" is exactly the
 * question this particular guard needs answered.
 */
function hasPrimaryWorkspaceFolder(): boolean {
	return (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
}

export function activate(extensionContext: vscode.ExtensionContext): void {
	readCommandTitles(extensionContext.extension.packageJSON);
	// Before anything reads its storage: what Tandem Code stored (scheduled
	// tasks, saved keys, drafts) is copied over once.
	copyLegacyGlobalStorage(extensionContext.globalStorageUri.fsPath);
	// ...and its saved keys get their HitchQuill names (connector sign-ins, the
	// key older chats are encrypted with), before anything asks for one.
	renameLegacySecrets(extensionContext.globalStorageUri.fsPath);
	// Tandem's saved state (deliverables, remembered cloud tasks, the theme,
	// connectors turned on) comes over once, in the background.
	void migrateLegacyGlobalState(extensionContext.globalState).catch(
		() => undefined,
	);
	// First: whether this profile existed before is read from what is already
	// saved, and everything below saves something.
	// Take over what the keychain holds in one go, in the background, so no key is
	// read from it later (and prompted for) after some update.
	void appSecrets(extensionContext)
		.migrateAll()
		.catch(() => undefined);
	installDialogs(extensionContext);
	extensionContext.subscriptions.push(registerThemeColours(extensionContext));
	// Hold other first-run dialogs until the Azure AD sign-in has been dealt with
	// (only in a build that requires one).
	setLoginRequired(loginRequired(extensionContext.extensionPath));
	if (!loginGateDisabled()) setLoginGatePending(true);
	const output = vscode.window.createOutputChannel("HitchQuill", { log: true });
	setNotificationLog((message) => output.warn(message));
	// Agent Sessions starts without a primary folder, then mounts repos later.
	// Keep that original identity for Usage & Spend instead of switching it to
	// the unrelated top-level daemon after the first repository is mounted.
	const startedWithoutPrimaryWorkspace = !hasPrimaryWorkspaceFolder();
	// The organization's defaults (the Databricks workspace, the model choice)
	// are written in the background; anything that asks "is a provider set up?"
	// waits for them, or a new user is asked to set up what is already set up.
	// Tandem Code's user settings come first, so the organization's defaults
	// never overwrite what the person had chosen there.
	const defaultsApplied = migrateLegacySettings(
		{
			isSetGlobally: (key) =>
				vscode.workspace.getConfiguration().inspect(key)?.globalValue !==
				undefined,
			setGlobally: async (key, value) => {
				await vscode.workspace
					.getConfiguration()
					.update(key, value, vscode.ConfigurationTarget.Global);
			},
		},
		extensionContext.globalState,
	)
		.catch(() => [])
		.then(() => applyDefaultConfig(extensionContext, output))
		.catch(() => undefined);
	const daemon = new DaemonClient(output, extensionContext);
	let defaultsSettled = false;
	const heldRestartReasons = new Set<string>();
	let repoWorkspaces: RepoWorkspaceRegistry | undefined;
	// Also for a window with no folder: its daemon runs in the home folder and
	// still needs the user's own servers and the organisation's catalogue, or
	// every connector sits on "Connecting…". Nothing starts a daemon here; the
	// sync only acts on one that is already running.
	installMcpJsonSync(
		extensionContext,
		daemon,
		output,
		startedWithoutPrimaryWorkspace ? [] : undefined,
	);
	const databricksSignIn = new DatabricksSignInHandler();
	extensionContext.subscriptions.push(databricksSignIn);
	const tasks = new TaskTree();
	const approvals = new ApprovalInbox(daemon);
	const terminals = new AgentTerminalTree(daemon);
	// Conversations, Usage, Canvases, Agents, Skills, MCPs, Agent Tasks and
	// Agent Processes render in the Library editor page (library.ts) instead
	// of sidebar trees; the providers below are its data sources.
	const sessions = new SessionTree(daemon);
	if (daemon.workspaceRoot) {
		const folderWatcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(
				daemon.workspaceRoot,
				".hitchquill/chat-folders.json",
			),
		);
		extensionContext.subscriptions.push(folderWatcher);
		extensionContext.subscriptions.push(
			folderWatcher.onDidChange(() => sessions.refreshFolders()),
			folderWatcher.onDidCreate(() => sessions.refreshFolders()),
			folderWatcher.onDidDelete(() => sessions.refreshFolders()),
		);
	}
	const usage = new UsageTree(
		daemon,
		extensionContext.globalStorageUri.fsPath,
		async (forceAll = false) => {
			const registry = repoWorkspaces;
			if (!registry) return startedWithoutPrimaryWorkspace ? [] : [daemon];
			const roots = await discoverCandidateRepoRoots();
			const primaryRoot = startedWithoutPrimaryWorkspace
				? undefined
				: daemon.workspaceRoot;
			const results = await Promise.all(
				roots
					.filter((root) => root !== primaryRoot)
					.map(async (root) => {
						try {
							const client = registry.pool.get(root);
							if (!forceAll && !client.running) return undefined;
							await client.start();
							return client;
						} catch (error) {
							output.appendLine(`[usage] ${root}: ${String(error)}`);
							return undefined;
						}
					}),
			);
			return [
				...(startedWithoutPrimaryWorkspace ? [] : [daemon]),
				...results.filter(
					(client): client is DaemonClient => client !== undefined,
				),
			];
		},
	);
	let usageRolloverTimer: ReturnType<typeof setTimeout> | undefined;
	const scheduleUsageRollover = () => {
		const now = new Date();
		const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
		usageRolloverTimer = setTimeout(
			() => {
				if (library.isShowing("usage")) void usage.refresh();
				scheduleUsageRollover();
			},
			next.getTime() - now.getTime() + 1000,
		);
	};
	scheduleUsageRollover();
	extensionContext.subscriptions.push({
		dispose: () => {
			if (usageRolloverTimer) clearTimeout(usageRolloverTimer);
		},
	});
	const canvases = new CanvasesTree(output);
	const diffs = new DiffManager(daemon);
	const agents = new AgentsTree(daemon);
	// The secondary-side-bar Review panel follows the active chat editor or
	// the focused grid tile of whichever manager has focus.
	const review = new ReviewView(extensionContext.extensionUri, output);
	MultiChatManager.review = review;
	// "Review changes" on a chat's end-of-turn card: a tab of its own with every
	// file's diff on one page.
	const changesTabs = new ChangesTabs(extensionContext.extensionUri);
	extensionContext.subscriptions.push(changesTabs);
	// The pencil on a Jira ticket in Review: an editor tab for that ticket.
	const jiraEditTabs = new JiraEditTabs(
		extensionContext.extensionUri,
		daemon,
		output,
	);
	extensionContext.subscriptions.push(jiraEditTabs);
	const chat = new MultiChatManager(
		extensionContext,
		daemon,
		tasks,
		diffs,
		sessions,
		output,
	);
	// One support report, whole-app or for one chat. The shared daemon logs to a
	// file, so read that; the window's own copy of the log only fills when a
	// private daemon is running.
	const copySupport = async (chatId?: string): Promise<void> => {
		const fileLog = await tailLogFile(daemon.daemonLogPath, 40, homedir());
		let chatLines: string[] | undefined;
		if (chatId && daemon.running) {
			const draftId = chatId;
			const session = await daemon.getSession(draftId).catch(() => undefined);
			if (session) {
				const children =
					session.contextMetadata?.orchestrationParent === true
						? await daemon
								.listSessions({ parentSessionId: session.id, messageTail: 1 })
								.catch(() => [])
						: [];
				const summaries = await daemon
					.listSessionSummaries({ limit: 1000 })
					.catch(() => []);
				chatLines = chatSupportLines(session, {
					children,
					active: summaries.find((item) => item.id === session.id)?.isRunning,
					home: homedir(),
				});
			} else chatLines = [`Chat: ${chatId} (not found by the daemon)`];
		}
		const text = supportDetails({
			appVersion: String(extensionContext.extension.packageJSON.version ?? ""),
			edition: currentEdition(),
			platform: `${process.platform} ${process.arch}`,
			readiness: daemon.currentReadiness,
			lastExit: lastDaemonExit(),
			log: [...fileLog, ...recentDaemonLog.lines(40, homedir())].slice(-60),
			...(chatLines ? { chat: chatLines } : {}),
		});
		await vscode.env.clipboard.writeText(text);
		void vscode.window.showInformationMessage(
			chatLines
				? "Copied this chat's details. Paste them into a message to the HitchQuill team."
				: "Copied. Paste it into a message to the HitchQuill team.",
		);
	};
	const skills = new SkillsTree(daemon, (items) => chat.skillsChanged(items));
	const mcps = new McpsTree(daemon);
	/** The daemon that runs artifact sign-in: this window's, or in the Agents
	 * window the last active repository's. */
	const artifactDaemon = async (): Promise<DaemonClient> => {
		let client = daemon;
		// A business window has no project and needs none: its own daemon signs in.
		if (startedWithoutPrimaryWorkspace && !isBusiness()) {
			const root =
				repoWorkspaces?.lastActiveRepoRoot ??
				vscode.workspace.workspaceFolders?.find(
					(folder) => folder.uri.scheme === "file",
				)?.uri.fsPath;
			// A new user's first window has no repository yet. Signing in does not
			// need one: this window's own daemon does it (it runs from the home
			// folder), and the sign-in is shared with every daemon.
			if (root && repoWorkspaces) client = repoWorkspaces.pool.get(root);
		}
		await client.start();
		return client;
	};
	useDeliverableStore(extensionContext.globalState);
	// Developers see text files inside a repository as changes, not as things made.
	setDeveloperView(!isBusiness());
	extensionContext.subscriptions.push({
		dispose: onEditionChanged(() => setDeveloperView(!isBusiness())),
	});
	const edition = new EditionService(extensionContext, daemon, output);
	registerEditionCommands(extensionContext, edition);
	registerShell(
		extensionContext,
		edition,
		async () => (await daemon.listSessionSummaries({ limit: 200 })) ?? [],
		{
			onStatus: (listener) => daemon.onStatus(listener),
		},
	);
	// The district's buildings: what is set up to work on its own. Read when the
	// screen refreshes, after everything below exists.
	// Another repository's chat manager, reached without adding its folder
	// to this window (as the business view lists every repository's chats).
	const cityChat = async (root: string) => {
		if (!repoWorkspaces) throw new Error("Repositories are not ready yet");
		return (await repoWorkspaces.getOrCreate(root, { mount: false })).chat;
	};
	const cityDaemon = async (root: string) => {
		if (root === vscode.workspace.workspaceFolders?.[0]?.uri.fsPath)
			return daemon;
		if (!repoWorkspaces) throw new Error("Repositories are not ready yet");
		const client = repoWorkspaces.pool.get(root);
		await client.start();
		return client;
	};
	// One city's orchestrations and running work: this window's own, or
	// another repository's when Headquarters shows that city. Scheduled and
	// cloud tasks belong to the city whose folder or remote they name; the
	// rest live in Personal. Headquarters stands each beside the building of
	// its chat's folder (headquartersLogic cityBuildings).
	const headquartersSites = async (
		scope?: CityScope,
	): Promise<HeadquartersSite[]> => {
		const away = scope !== undefined && !scope.here;
		const [scheduled, orchestrations, subagents] = await Promise.all([
			scheduledTasks
				.snapshot(away ? { everyWindow: true } : {})
				.catch(() => undefined),
			away
				? cityChat(scope.primary)
						.then((other) => other.orchestrationList())
						.catch(() => [])
				: Promise.resolve().then(() => chat.orchestrationList()),
			away
				? cityDaemon(scope.primary)
						.then(
							(other) =>
								other.listSubagents(undefined, {
									compact: true,
								}) as unknown as Promise<AgentRun[]>,
						)
						.catch(() => [] as AgentRun[])
				: Promise.resolve(agents.list()),
		]);
		const owned = (place: string | undefined) => !scope || scope.owns(place);
		const cloud = cloudTasks
			.view()
			.tasks.filter((task) => !task.hidden && owned(task.repository));
		const running = subagents.filter(
			(run) => run.mode === "background" && run.status === "running",
		);
		const cap = (text: string) =>
			text ? text[0]?.toUpperCase() + text.slice(1) : text;
		return [
			...(scheduled?.tasks ?? [])
				.filter((task) => owned(task.folder))
				.map((task): HeadquartersSite => {
					const last = task.last ?? task.runs[0];
					return {
						id: `task:${task.id}`,
						kind: "schedule",
						label: "Scheduled task",
						name: task.name,
						status: task.enabled ? "Active" : "Paused",
						state: !task.enabled
							? "Paused"
							: last?.status === "waiting"
								? "Idle"
								: siteState(last?.status),
						job: task.when,
						successes: task.runs.filter((run) => run.status === "completed")
							.length,
						...(task.next ? { next: task.next } : {}),
						...(last?.sessionId ? { sessionId: last.sessionId } : {}),
						open: { command: "hitchquill.openScheduled" },
					};
				}),
			...orchestrations.map(
				(item): HeadquartersSite => ({
					id: `crew:${item.id}`,
					kind: "crew",
					label: "Orchestration",
					name: item.title,
					status:
						item.status === "running"
							? "Running"
							: item.status === "waiting_approval"
								? "Needs you"
								: item.status === "completed"
									? "Complete"
									: cap(item.status.replaceAll("_", " ")),
					state: siteState(item.status, { stopped: item.stopped }),
					job: item.objective,
					successes: item.done,
					...(item.parentSessionId ? { sessionId: item.parentSessionId } : {}),
					children: item.children.map((child) => ({
						id: child.id,
						title: child.title,
						state: siteState(child.status, {
							held: child.held,
							after: child.after.length,
							stopped: item.stopped,
						}),
						job: child.after.length
							? `Starts after ${child.after.join(", ")}`
							: "Starts with the orchestration",
						after: child.after,
					})),
					open: away
						? {
								command: "hitchquill.headquarters.openCityOrchestration",
								args: [scope.primary, item.id],
							}
						: {
								command: "hitchquill.headquarters.openOrchestration",
								args: [item.id],
							},
				}),
			),
			...cloud.map(
				(task): HeadquartersSite => ({
					id: `cloud:${task.id}`,
					kind: "cloud",
					label: "Cloud task",
					name: task.title,
					status:
						task.state === "running"
							? "Running"
							: task.state === "done"
								? "Complete"
								: cap(task.state),
					state: siteState(task.state),
					job: "Runs in the cloud",
					successes: task.state === "done" ? 1 : 0,
					// Its chat puts it beside that chat's folder in the city.
					...(task.fromChat ? { sessionId: task.fromChat } : {}),
					open: {
						command: "hitchquill.headquarters.openCloud",
						args: [task.id, task.title],
					},
				}),
			),
			...running.map(
				(run): HeadquartersSite => ({
					id: `agent:${run.id}`,
					kind: "agent",
					label: "Background agent",
					name: run.objective.slice(0, 80) || run.definitionId,
					status: "Running",
					state: "Working",
					job: run.objective.slice(0, 120) || "Working in the background",
					successes: 0,
					open: { command: "hitchquill.openLibrary", args: ["agents"] },
				}),
			),
		];
	};
	const headquarters = new HeadquartersScreen(
		extensionContext,
		daemon,
		edition,
		headquartersSites,
		async (scope) =>
			scope && !scope.here
				? (await cityChat(scope.primary)).chatFolderLayout()
				: chat.chatFolderLayout(),
		{
			// The live signals behind Headquarters' incidents: connectors are the
			// city's own; the cloud and the budget are the person's.
			signals: async (scope) => {
				const budget = budgetService()?.status;
				const offline = cloudTasks.view().offline;
				const source =
					scope && !scope.here
						? await cityDaemon(scope.primary).catch(() => undefined)
						: daemon;
				return {
					mcps: ((await source?.listMcp().catch(() => [])) ??
						[]) as McpHealthInput[],
					...(offline ? { cloudOffline: offline } : {}),
					...(budget
						? {
								budget: {
									usedPercent: budget.usedPercent,
									level: budget.level,
									resetsAt: budget.resetsAt,
								},
							}
						: {}),
				};
			},
			recheckCloud: () => void cloudTasks.refresh(),
			// Every repository HitchQuill has worked in, as a city. Another
			// repository is reached through its own daemon and chat manager,
			// without adding its folder to this window.
			world: {
				roots: () => discoverCandidateRepoRoots(),
				current: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
				daemonFor: cityDaemon,
				startForEncrypted: () => edition.appLayout,
				openChat: async (root, sessionId) => {
					if (!repoWorkspaces) return;
					const bundle = await repoWorkspaces.getOrCreate(root, {
						mount: false,
					});
					await bundle.chat.openSession(sessionId);
				},
				newChat: async (root, text) => {
					if (!repoWorkspaces) return;
					const bundle = await repoWorkspaces.getOrCreate(root, {
						mount: false,
					});
					await bundle.chat.newChatWith(text ?? "");
				},
				readChats: async (root) => {
					const saved = await readSessionsFile(root);
					if (saved === "encrypted" || !saved) return saved;
					return saved.map((session) => ({
						id: session.id,
						title: session.title,
						createdAt: session.createdAt,
						updatedAt: session.updatedAt,
						parentSessionId: session.parentSessionId,
						sideChat: session.sideChat,
					}));
				},
			},
		},
	);
	// The one central app: the chat list shows every city's chats and a new
	// chat can go to any city (or to Personal, for no project).
	const cityWorld = headquarters.world;
	const cityChanged = new vscode.EventEmitter<void>();
	if (cityWorld)
		setCityLink({
			cityOf: async (root) => {
				// A chat with no folder works in the home folder: Personal.
				const city = await cityWorld.cityOf(root ?? homedir());
				const all = await cityWorld.choices();
				return (
					all.find((item) => item.key === city?.key) ??
					all.find((item) => item.personal)
				);
			},
			choices: () => cityWorld.choices(),
			chats: (except) => cityWorld.cityChats(except),
			newChatIn: async (key, text) => {
				const city = (await cityWorld.choices()).find(
					(item) => item.key === key,
				);
				if (!city) return false;
				const here = await cityWorld.cityOf();
				if (here?.key === key) await chat.newChatWith(text ?? "");
				else await cityWorld.source.newChat(city.primary, text);
				cityWorld.forgetChats();
				cityChanged.fire();
				return true;
			},
			onChange: (listener) => cityChanged.event(listener),
		});
	extensionContext.subscriptions.push(
		cityChanged,
		{ dispose: () => setCityLink(undefined) },
		headquarters,
		vscode.commands.registerCommand("hitchquill.headquarters.open", () =>
			headquarters.show(),
		),
		vscode.commands.registerCommand("hitchquill.headquarters.openWorld", () =>
			headquarters.openWorld(),
		),
		vscode.commands.registerCommand("_hitchquill.headquarters.signedOut", () =>
			headquarters.signedOut(),
		),
		vscode.commands.registerCommand(
			"hitchquill.headquarters.openOrchestration",
			(id: unknown) =>
				typeof id === "string" ? chat.openOrchestration(id) : undefined,
		),
		// An orchestration of another repository's city, in that repository.
		vscode.commands.registerCommand(
			"hitchquill.headquarters.openCityOrchestration",
			async (root: unknown, id: unknown) => {
				if (typeof root !== "string" || typeof id !== "string") return;
				(await cityChat(root)).openOrchestration(id);
			},
		),
		vscode.commands.registerCommand(
			"hitchquill.headquarters.openCloud",
			(id: unknown, title: unknown) =>
				typeof id === "string"
					? cloudTasks.openRun(id, typeof title === "string" ? title : "")
					: undefined,
		),
	);
	// Tasks that run in the cloud while this computer is off. Shares the
	// artifacts sign-in; does nothing until someone is signed in.
	const cloudTasks = new CloudTasks(
		extensionContext,
		{
			token: () => daemon.storedArtifactToken(),
			onChanged: (listener) => daemon.onArtifactAuthChanged(() => listener()),
		},
		output,
		(folder) => collectCloudMcp(extensionContext, folder),
		async () =>
			(await daemon.listModels()).map((model) => ({
				id: model.id,
				label: modelLabel(model),
			})),
	);
	// Watched and controlled from the Review panel's Cloud tab.
	cloudTasks.showPanel = () => void review.showCloud();
	// "View progress & output": one tab per task with everything it did.
	const cloudTaskTabs = new CloudTaskTabs(
		extensionContext.extensionUri,
		cloudTasks,
	);
	extensionContext.subscriptions.push(cloudTaskTabs);
	cloudTasks.showDetail = (taskId) => cloudTaskTabs.show(taskId);
	review.useCloud(cloudTasks);
	registerCloudTaskCommands(extensionContext, cloudTasks);
	// The agent reads its own chat's cloud task logs through the app, and looks
	// at the app's own views (read only; it can bring one up from a fixed list).
	uiViews.setOpeners({ reviewTab: (tab) => review.openTab(tab) });
	extensionContext.subscriptions.push(
		answerAgentLogRequests(cloudTasks, daemon),
		answerAppViewRequests(daemon),
		// Facts about the app (usage, status, cloud tasks, the Library, settings):
		// what the app's own views read, handed to the agent as text. Read only.
		answerAppDataRequests(
			daemon,
			appDataSources({
				context: extensionContext,
				usage,
				daemon,
				cloud: cloudTasks,
				chats: chat,
				skills,
				agents,
				mcps,
				edition,
				// Declared further down; only read when the agent asks.
				scheduled: { snapshot: () => scheduledTasks.snapshot() },
			}),
		),
	);
	cloudTasks.start();
	extensionContext.subscriptions.push(
		edition,
		// Model routing differs by edition (business follows the admin's table).
		// A running daemon takes the new routing in place, so no chat stops; one
		// that cannot (an older daemon) is restarted as before.
		{
			dispose: onEditionChanged(() => {
				if (!daemon.running) return;
				void Promise.all([
					daemon.applyModelRouting(),
					repoWorkspaces?.pool.applyModelRouting(),
					// The agent's wording follows the edition too.
					daemon.applyRuntimeConfig(),
					repoWorkspaces?.pool.applyRuntimeConfig(),
				]).catch((error) => {
					output.appendLine(
						`[edition] could not update model routing in place (${String(error)}); restarting the daemons.`,
					);
					void vscode.commands.executeCommand("hitchquill.restartDaemon");
				});
			}),
		},
	);
	edition.start();
	// The person's usage limit: the chat banner, the Library card and the request
	// dialog all read it from here (see budgetService.ts).
	const budget = new BudgetService(daemon, output);
	setBudgetService(budget);
	extensionContext.subscriptions.push(budget, {
		dispose: () => setBudgetService(undefined),
	});
	budget.start();
	// Ask for the Entra sign-in whenever there is none (see loginGate.ts): at
	// launch, and again the moment it ends, by Sign out or by expiry.
	setTimeout(() => {
		void runLoginGate(extensionContext, daemon, output).then(async () => {
			// A new user has no Databricks sign-in yet, and nothing works without
			// it: offer it now, not at the first failed chat.
			if (loginGateDisabled()) return;
			if (await daemon.databricksSignInNeeded())
				void promptDatabricksSignIn("required");
		});
	}, 300);
	extensionContext.subscriptions.push(
		daemon.onArtifactAuthChanged((update) => {
			if (update.token || loginGateDisabled()) return;
			void runLoginGate(extensionContext, daemon, output);
		}),
	);
	// Saved prompts that start a chat on a schedule. This window starts the ones
	// for the projects it has open; every window shares one file, so a run is
	// started once however many are open.
	const scheduledTasks = new ScheduledTasksService({
		store: new ScheduledTaskStore(
			join(extensionContext.globalStorageUri.fsPath, "scheduled-tasks.json"),
		),
		daemon,
		openFolders: () =>
			(vscode.workspace.workspaceFolders ?? []).map(
				(folder) => folder.uri.fsPath,
			),
		// In the classic layout a developer sees a project's tasks in that
		// project's window only; the app layout has one window for every
		// project, so it shows them all.
		windowOnly: () => !isBusiness() && !edition.appLayout,
		// The app layout opens no project, so a project's task on this
		// computer runs in that project's own HitchQuill rather than waiting
		// for a window with it open.
		projects: { on: () => edition.appLayout, daemon: cityDaemon },
		cloud: createCloudScheduleClient({
			token: () => daemon.storedArtifactToken(),
			state: extensionContext.globalState,
		}),
		files: {
			pick: (startAt) => editorFilesUi().pick(startAt),
			summarize: summarizeChoice,
		},
		// The models a task can be given, as the chat's own picker lists them,
		// with the thinking efforts each takes (as the chat's effort menu shows).
		models: async () =>
			(await daemon.listModels()).map((item) => ({
				id: item.id,
				...(item.supportsReasoningEffort
					? {
							effortLevels: item.reasoningEffortLevels?.length
								? item.reasoningEffortLevels
								: ["none", "low", "medium", "high"],
						}
					: {}),
			})),
		// A cloud run's progress and output: the same tab a /cloud task has.
		openCloudRun: (cloudTaskId, title) =>
			cloudTasks.openRun(cloudTaskId, title),
		openCloudFiles: (cloudTaskId) => cloudTasks.openResults(cloudTaskId),
		// A run that finished or failed, as the task asks to be told.
		notify: (note) => {
			const show = note.warn
				? vscode.window.showWarningMessage
				: vscode.window.showInformationMessage;
			void show(note.message, ...note.actions.map((item) => item.label)).then(
				(picked) => note.actions.find((item) => item.label === picked)?.run(),
			);
		},
		showTask: () =>
			void vscode.commands.executeCommand(
				"hitchquill.openLibrary",
				"scheduled",
			),
		onWake: (look) =>
			vscode.window.onDidChangeWindowState((state) => {
				if (state.focused) look();
			}),
		clipboard: vscode.env.clipboard,
	});
	scheduledTasks.start();
	// A scheduled task the agent suggested and the person approved on its card
	// in the chat. It goes through the same save as the Scheduled tab's form, so
	// the same checks and the same "may change things" confirmations apply.
	// And the agent's edits, runs, pauses and deletes of the ones already there.
	extensionContext.subscriptions.push(
		answerScheduledRequests(daemon, {
			snapshot: async () => scheduledTasks.snapshot(),
			save: (form) => scheduledTasks.save(form),
			runNow: (id) => scheduledTasks.runNow(id),
			setEnabled: (id, enabled) => scheduledTasks.setEnabled(id, enabled),
			// The chat already asked the person, so no second confirmation here.
			remove: (id) => scheduledTasks.remove(id, { confirmed: true }),
			stop: (id) => scheduledTasks.stop(id),
			newWebhook: (id) => scheduledTasks.newWebhook(id),
			copyTemplate: (id) => scheduledTasks.copyTemplate(id),
			// The Library is made further down; this runs only later, on a request.
			openForm: (id) => library.editScheduledTask(id),
		}),
	);
	extensionContext.subscriptions.push(
		vscode.commands.registerCommand(
			"hitchquill.scheduledTask.createFromChat",
			(form: ScheduledForm) => scheduledTasks.save(form),
		),
	);
	// The sign-ins cloud tasks use: made once here, kept fresh by the server.
	const cloudAccess = createCloudAccess({
		token: () => daemon.storedArtifactToken(),
		slack: {
			available: () => slackCatalogEntry() !== undefined,
			signIn: async () => {
				const entry = slackCatalogEntry();
				if (!entry)
					throw new Error("Your admin has not set Slack up for HitchQuill.");
				void vscode.window.showInformationMessage(
					"Opening your browser to sign in to Slack for cloud tasks…",
				);
				return signInForCloud(entry.id, entry.url, entry.scopes, entry.client);
			},
		},
	});
	const tellAboutSignIns = setTimeout(
		() => void cloudAccess.tellAboutBroken(),
		45_000,
	);
	extensionContext.subscriptions.push({
		dispose: () => clearTimeout(tellAboutSignIns),
	});
	// Cloud runs that were due while this computer was off, once HitchQuill is up.
	const offerWaiting = setTimeout(
		() => void scheduledTasks.offerWaiting(),
		30_000,
	);
	extensionContext.subscriptions.push({
		dispose: () => clearTimeout(offerWaiting),
	});
	extensionContext.subscriptions.push(scheduledTasks);
	const everyCity = () => !isBusiness() && edition.appLayout;
	const orchestrationsChanged = new vscode.EventEmitter<void>();
	const allOrchestrations = new EveryCityOrchestrations({
		local: chat,
		open: () =>
			(vscode.workspace.workspaceFolders ?? []).map(
				(folder) => folder.uri.fsPath,
			),
		cities: async () => (await headquarters.world?.cities()) ?? [],
		source: cityChat,
		changed: () => orchestrationsChanged.fire(),
	});
	extensionContext.subscriptions.push(
		orchestrationsChanged,
		allOrchestrations,
		chat.onDidChangeOrchestrations(() => orchestrationsChanged.fire()),
	);
	const libraryDeps: LibraryDependencies = {
		edition,
		cloud: cloudTasks,
		scheduled: scheduledTasks,
		signins: cloudAccess,
		daemon,
		agents,
		skills,
		mcps,
		canvases,
		usage,
		tasks,
		terminals,
		sessions,
		approvals,
		repoWorkspaces: () => repoWorkspaces,
		// The app layout's one window lists every project's orchestrations;
		// a classic developer window, its own projects' only.
		orchestrations: {
			list: () =>
				everyCity() ? allOrchestrations.list() : chat.orchestrationList(),
			open: (id) => allOrchestrations.open(id),
			stop: (id) => allOrchestrations.stop(id),
			retry: (id, childId) => allOrchestrations.retry(id, childId),
			message: (id, message) => allOrchestrations.message(id, message),
			onDidChange: orchestrationsChanged.event,
		},
	};
	// Admin as a screen of the app: the admin pages, signed in as the person.
	const adminScreen = new AdminScreen({
		extensionUri: extensionContext.extensionUri,
		token: () => daemon.storedArtifactToken(),
		signIn: () => vscode.commands.executeCommand("hitchquill.signInArtifacts"),
	});
	extensionContext.subscriptions.push(
		adminScreen,
		vscode.commands.registerCommand("hitchquill.openAdmin", () =>
			adminScreen.open(),
		),
	);
	const library = new LibraryPanel(extensionContext, libraryDeps);
	// The shell's Orchestrations and Scheduled screens: one Library section
	// each, as a page of its own.
	const orchestrationsPage = new LibraryPanel(extensionContext, libraryDeps, {
		viewType: "hitchquill.orchestrationsScreen",
		title: "Orchestrations",
		tab: "orchestrations",
	});
	const scheduledPage = new LibraryPanel(extensionContext, libraryDeps, {
		viewType: "hitchquill.scheduledScreen",
		title: "Scheduled",
		tab: "scheduled",
	});
	extensionContext.subscriptions.push(
		mcps,
		agents,
		library,
		orchestrationsPage,
		scheduledPage,
	);
	const inlineCompletion = new HitchQuillInlineCompletionProvider(daemon);
	const updates = new HitchQuillUpdateService(extensionContext, output);
	startLearnedMemoryStatus(extensionContext, () => daemon.workspaceRoot);
	const unattendedStatus = vscode.window.createStatusBarItem(
		vscode.StatusBarAlignment.Right,
		90,
	);
	unattendedStatus.command = "hitchquill.unattendedStatus";
	unattendedStatus.name = statusName("keep awake");
	const refreshUnattendedStatus = async () => {
		try {
			const status = (await daemon.getUnattendedPowerStatus()) as {
				assertionActive?: boolean;
				eligibleRunCount?: number;
				warnings?: string[];
			};
			// Only worth a place in the status bar while it is doing something:
			// the Mac is being kept awake for a run. The setting itself lives in
			// the chat's model menu.
			if (!status.assertionActive) {
				unattendedStatus.hide();
				return;
			}
			const runs = status.eligibleRunCount ?? 0;
			unattendedStatus.text = `$(vm-running) Keeping this Mac awake${runs > 1 ? ` · ${runs} runs` : ""}`;
			unattendedStatus.tooltip = [
				"HitchQuill is keeping this Mac awake while a run works. Click to stop.",
				"Sleep prevention never turns off the lock screen or sign-in.",
				...(status.warnings ?? []),
			].join("\n");
			unattendedStatus.show();
		} catch {
			unattendedStatus.hide();
		}
	};
	const recoveryDescriptions: Record<string, string> = {
		"hitchquill.retryCredentialAccess":
			"Read the key from the Keychain again and restart. Safe; try this first.",
		"hitchquill.importHistoryRecoveryKey":
			"Use a recovery key you exported earlier to open the old history.",
		"hitchquill.archiveUnreadableHistory":
			"Set the unreadable history aside (kept on disk) and start with an empty one.",
		"hitchquill.createNewHistoryStore":
			"Start a new, empty history. The old files stay but can't be opened.",
		"hitchquill.setupProvider": "Open provider setup.",
		"hitchquill.openDaemonDiagnostics": "Show the technical details.",
	};
	let autoArchivedHistory = false;
	let reportedStartupFailure = "";
	const readinessRecoveryCommands: Record<
		string,
		{ label: string; command: string }
	> = {
		"retry-credential-access": {
			label: "Retry Credentials",
			command: "hitchquill.retryCredentialAccess",
		},
		"import-recovery-key": {
			label: "Import Recovery Key",
			command: "hitchquill.importHistoryRecoveryKey",
		},
		"archive-unreadable-store": {
			label: "Archive History",
			command: "hitchquill.archiveUnreadableHistory",
		},
		"create-new-store": {
			label: "Create New Store",
			command: "hitchquill.createNewHistoryStore",
		},
		"configure-provider": {
			label: "Provider Setup",
			command: "hitchquill.setupProvider",
		},
		"open-diagnostics": {
			label: "Open Diagnostics",
			command: "hitchquill.openDaemonDiagnostics",
		},
	};
	// A restart ends every running chat in every window, so a settings change
	// that is only read when the daemon starts waits until nothing is running
	// (see configRestart.ts); everything else is applied in place.
	const configurationRestart = new DeferredRestart({
		isIdle: async () =>
			(await daemon.isIdle()) &&
			(await (repoWorkspaces?.pool.isIdle() ?? true)),
		restart: async () => {
			await daemon.restart().then(refreshUnattendedStatus);
			await repoWorkspaces?.pool.restartRunning();
		},
		notify: (message) => void vscode.window.showInformationMessage(message),
	});
	extensionContext.subscriptions.push({
		dispose: () => configurationRestart.dispose(),
	});
	void defaultsApplied.then(() => {
		defaultsSettled = true;
		// A daemon that was already running before the defaults went in has not
		// read them; one that starts from now on will.
		if (heldRestartReasons.size && daemon.running)
			configurationRestart.request([...heldRestartReasons]);
		heldRestartReasons.clear();
	});

	// Owns the per-repo daemon pool and MultiChatManager/tree bundles for any
	// *other* repo the user opens a cross-repo session from (see
	// crossRepoSessions.ts and repoWorkspaces.ts). This window's own primary
	// repo (workspaceFolders[0], via `daemon`/`chat` above) never goes
	// through this registry -- it keeps behaving exactly as it did before.
	// Constructed before `registerNativeChatParticipant` (rather than after,
	// as it used to be) so the participant can be handed a resolver backed by
	// it -- see `nativeChat.ts#ResolveDaemonForRequest`.
	repoWorkspaces = new RepoWorkspaceRegistry(
		extensionContext,
		output,
		(client, repoRoot) => {
			if (
				!startedWithoutPrimaryWorkspace &&
				repoRoot === vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
			)
				return;
			installMcpJsonSync(extensionContext, client, output, [repoRoot]);
		},
	);
	// A window with no folder is the home of every repository: once the
	// window has settled, it opens on the World rather than one city.
	if (startedWithoutPrimaryWorkspace) {
		const home = setTimeout(() => void headquarters.openWorld(), 1500);
		extensionContext.subscriptions.push({ dispose: () => clearTimeout(home) });
	}
	// The business view lists chats from every repository, not just this
	// window's: it reads each repository's chat list through that repository's
	// own daemon and opens a chat through the manager that owns it.
	const foreignRegistry = repoWorkspaces;
	chat.setForeignChatHost({
		roots: () => discoverCandidateRepoRoots(),
		list: async (root) => {
			try {
				const client = foreignRegistry.pool.get(root);
				await client.start();
				const summaries: Awaited<
					ReturnType<DaemonClient["listSessionSummaries"]>
				> = [];
				for (;;) {
					const page = await client.listSessionSummaries({
						offset: summaries.length,
						limit: 100,
					});
					summaries.push(...page);
					if (page.length < 100) break;
				}
				return summaries;
			} catch (error) {
				output.appendLine(`[chats] ${root}: ${String(error)}`);
				return undefined;
			}
		},
		manager: async (root) =>
			(await foreignRegistry.getOrCreate(root, { mount: false })).chat,
	});
	const languageModels = registerHitchQuillLanguageModelProvider(
		daemon,
		repoWorkspaces,
		output,
		defaultsApplied,
	);
	extensionContext.subscriptions.push(languageModels);
	const canvas = new CanvasManager(
		extensionContext.extensionUri,
		daemon,
		repoWorkspaces,
	);
	canvas.register(extensionContext);
	const nativeChatParticipant = registerNativeChatParticipant(
		daemon,
		extensionContext.extensionUri,
		(sessionResource) => {
			const target = repoWorkspaces.resolveChatResource(
				sessionResource.toString(),
			);
			if (!target) return undefined;
			return {
				daemon: repoWorkspaces.pool.get(target.repoRoot),
				sessionId: target.daemonSessionId,
				mode: repoWorkspaces.getSessionMode(target.daemonSessionId),
				reasoningEffort: repoWorkspaces.getSessionEffort(
					target.daemonSessionId,
				) as "none" | "low" | "medium" | "high" | "xhigh" | "max" | undefined,
				permissionMode: toDaemonPermissionMode(
					repoWorkspaces.getSessionPermissionMode(target.daemonSessionId),
				),
			};
		},
		async (resource) => {
			const uri = vscode.Uri.parse(resource, true);
			if (uri.scheme !== "hitchquill-session") return undefined;
			const [encodedRoot, sessionId, ...extra] = uri.path
				.split("/")
				.filter(Boolean);
			if (!encodedRoot || !sessionId || extra.length > 0) return undefined;
			const repoRoot = Buffer.from(encodedRoot, "base64url").toString("utf8");
			if (!repoRoot.startsWith("/")) return undefined;
			const client = repoWorkspaces.pool.get(repoRoot);
			await client.start();
			const session = await client.getSession(sessionId);
			if (!session) return undefined;
			const recent = session.messages
				.filter(
					(message) => message.role === "user" || message.role === "assistant",
				)
				.slice(-24)
				.map((message) => `${message.role}: ${message.content}`)
				.join("\n\n");
			return { title: session.title, content: recent.slice(-16_000) };
		},
		async (sessionId, prompt, client, sessionResource) => {
			const repoRoot = repoWorkspaces.resolveChatResource(
				sessionResource.toString(),
			)?.repoRoot;
			if (!repoRoot) return [];
			const draft = await repoWorkspaces.draftStore.findBySessionIdInWorkspace(
				sessionId,
				repoRoot,
			);
			if (!draft?.context.length) return [];
			const collector = new ContextCollector(draft.context);
			try {
				await client.start();
				const resolved = await collector.resolve(client, prompt, {
					skipAutomaticSearch: true,
				});
				return resolved.items.map(promptContextItem);
			} finally {
				collector.dispose();
			}
		},
	);
	const crossRepoSessions = registerCrossRepoSessions(
		extensionContext,
		output,
		nativeChatParticipant,
		repoWorkspaces,
	);
	// Backs the Agents window's primary Sessions sidebar / New Session
	// harness picker via core's `HitchQuillSessionsProvider` (registered against
	// `ISessionsProvider`, not the `vscode.chat.*` API `crossRepoSessions`
	// uses -- see `hitchquillSessionsBridge.ts` and that core provider's header
	// for why). Shares `repoWorkspaces`'s daemon pool with `crossRepoSessions`
	// and the rest of this window's per-repo bundles.
	const hitchquillSessionsBridge = registerHitchQuillSessionsBridge(
		output,
		repoWorkspaces,
		async () => {
			await Promise.all([sessions.refresh(), chat.refreshExternalSessions()]);
		},
	);
	const confirmGitProposal = async (
		proposal: {
			id: string;
			digest: string;
			summary: string;
		},
		presentation?: { question: string; detail: string; button: string },
	) => {
		const button = presentation?.button ?? "Confirm Git Action";
		const approved = presentation
			? await showModalWarning(
					presentation.question,
					{ modal: true, detail: presentation.detail },
					button,
				)
			: await showModalWarning(
					`${proposal.summary}\n\nHitchQuill will re-check HEAD and the complete reviewed workspace state before executing.`,
					{ modal: true },
					button,
				);
		if (approved !== button) return undefined;
		const confirmation = (await daemon.confirmGitMutation({
			proposalId: proposal.id,
			digest: proposal.digest,
			confirmed: true,
		})) as { id?: string };
		if (!confirmation.id)
			throw new Error("daemon did not issue a confirmation");
		return daemon.executeGitMutation({
			proposalId: proposal.id,
			confirmationId: confirmation.id,
		});
	};

	extensionContext.subscriptions.push(
		output,
		unattendedStatus,
		nativeChatParticipant,
		crossRepoSessions,
		hitchquillSessionsBridge,
		repoWorkspaces,
		daemon,
		approvals,
		terminals,
		diffs,
		chat,
		daemon.onUpdate((sessionId, runId, event) => {
			approvals.onUpdate(sessionId, runId, event);
			chat.onUpdate(sessionId, runId, event);
			canvas.onAgentEvent(event);
			if (event.type === "canvas") void canvases.refresh();
			if (
				(event.type === "done" && event.usage) ||
				event.type === "error" ||
				(event.type === "task" &&
					["completed", "failed"].includes(event.event.type))
			)
				void usage.refresh();
			if (event.type === "done" || event.type === "error")
				setTimeout(() => void refreshUnattendedStatus(), 50);
			else void refreshUnattendedStatus();
			if (event.type === "done" || event.type === "error") {
				void sessions.refresh();
			}
		}),
		daemon.onStatus((status, detail) =>
			chat.onConnectionStatus(status, detail),
		),
		daemon.onReadiness((readiness) => {
			// Recovered: the same failure coming back later is news again.
			if (readiness.state === "ready") reportedStartupFailure = "";
			// ...and a failed start shown in the window clears itself.
			if (readiness.state === "ready") chat.onStartupFailure(undefined);
			if (
				(readiness.state !== "failed" && readiness.state !== "degraded") ||
				!readiness.errorCode
			)
				return;
			// A provider that only needs the person to sign in is not a failure: the
			// sign-in prompt asks for exactly that, so a warning with an error code
			// on top of it just alarms a new user before they have done anything.
			if (
				readiness.state === "degraded" &&
				DATABRICKS_SIGN_IN_ERROR.test(readiness.message ?? "")
			)
				return;
			const signature = `${readiness.errorCode}\0${readiness.message ?? ""}`;
			if (signature === reportedStartupFailure) return;
			reportedStartupFailure = signature;
			// The server learns that a start failed (a code, never any text).
			edition.reportCrash(
				"startup-failed",
				lastDaemonExit(),
				undefined,
				readiness.errorCode,
			);
			const business = isBusiness();
			// Business users get the safe choices in plain words; the rest of the
			// recovery options (archive or replace history) are for developers.
			const choices = (
				business
					? businessRecoveryActions(readiness.recoveryActions)
					: readiness.recoveryActions
			)
				.map((action) => readinessRecoveryCommands[action])
				.filter((value): value is { label: string; command: string } =>
					Boolean(value),
				);
			if (business) {
				const showNote = () => {
					// In the window, not a pop-up: it stays while the problem lasts and
					// clears itself when HitchQuill starts, which a notification cannot.
					const note = {
						text: plainStartupMessage(readiness.errorCode, readiness.message),
						actions: [
							...businessRecoveryActions(readiness.recoveryActions).map(() => ({
								label: "Try again",
								type: "retryCredentials",
							})),
							{ label: "Restart HitchQuill", type: "restartHitchQuill" },
							{ label: "Copy details for support", type: "copySupportDetails" },
						],
					};
					chat.onStartupFailure(note);
					if (chat.hasOpenChat()) return;
					// No chat is open to show it in: say so once with a notification.
					void vscode.window
						.showErrorMessage(note.text, "Restart HitchQuill")
						.then((selection) => {
							if (selection)
								void vscode.commands.executeCommand("hitchquill.restartDaemon");
						});
					return;
				};
				// History written under a different key (an earlier install or
				// signature) can never be opened here, and a business user has no
				// recovery menu: set it aside, keep it, and start fresh.
				if (
					!autoArchivedHistory &&
					(readiness.errorCode === "SESSION_STORE_KEY_MISMATCH" ||
						readiness.errorCode === "SESSION_STORE_KEY_INVALID")
				) {
					autoArchivedHistory = true;
					void daemon
						.archiveUnreadableHistory(true)
						.then((archivePath) => {
							reportedStartupFailure = "";
							chat.onStartupFailure(undefined);
							void vscode.window.showInformationMessage(
								`HitchQuill couldn't open chats saved by an earlier install, so it set them aside and started fresh. They are kept in ${archivePath}.`,
							);
						})
						.catch(() => showNote());
					return;
				}
				showNote();
				return;
			}
			const show =
				readiness.state === "degraded"
					? vscode.window.showWarningMessage
					: vscode.window.showErrorMessage;
			// A toast truncates a row of long button labels until none can be read.
			// Offer the one obvious action, and list the rest with a sentence
			// each behind "More options".
			const primary = choices.find(
				(choice) => choice.command === "hitchquill.retryCredentialAccess",
			);
			const MORE = "More options…";
			const buttons = [primary?.label ? "Try again" : undefined, MORE].filter(
				(value): value is string => Boolean(value),
			);
			void show(
				`${readiness.message ?? "HitchQuill could not start."} (${readiness.errorCode})`,
				...(choices.length > 1 ? buttons : buttons.filter((b) => b !== MORE)),
			).then(async (selection) => {
				if (selection === "Try again" && primary) {
					void vscode.commands.executeCommand(primary.command);
					return;
				}
				if (selection !== MORE) return;
				const picked = await showQuickPick(
					choices.map((choice) => ({
						label: choice.label,
						description: recoveryDescriptions[choice.command] ?? "",
						command: choice.command,
					})),
					{
						title: "Fix HitchQuill chat history",
						placeHolder: "Choose how to recover",
					},
				);
				if (picked) void vscode.commands.executeCommand(picked.command);
			});
		}),
		// Every daemon shares one artifact sign-in: the shared credential hub
		// (credentialBroker.ts) caches each daemon's token update, hands it to
		// every other daemon, and gives late-starting repo daemons the current
		// token once they are ready.
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("hitchquill.artifacts.serverUrl")) {
				// Empty tells the daemon there is no server any more.
				const serverUrl = serverConfigured() ? artifactServerUrl() : "";
				void vscode.commands.executeCommand(
					"setContext",
					"hitchquill.serverConfigured",
					serverConfigured(),
				);
				const apply = (client: DaemonClient) =>
					client.running
						? client.configureArtifacts({ serverUrl }).then(
								() => undefined,
								(error: unknown) =>
									output.warn(
										`[artifacts] Could not switch artifact server: ${String(error)}`,
									),
							)
						: undefined;
				void apply(daemon);
				void repoWorkspaces?.pool.configureArtifacts({ serverUrl });
			}
			const change = classifyConfigChange((section) =>
				event.affectsConfiguration(section),
			);
			if (change.model) chat.modelChanged();
			const inPlace: Promise<unknown>[] = [];
			if (change.routing && daemon.running)
				inPlace.push(
					daemon.applyModelRouting(),
					repoWorkspaces?.pool.applyModelRouting() ?? Promise.resolve(),
				);
			if (change.runtime && daemon.running)
				inPlace.push(
					daemon.applyRuntimeConfig(),
					repoWorkspaces?.pool.applyRuntimeConfig() ?? Promise.resolve(),
				);
			if (inPlace.length)
				void Promise.all(inPlace).catch((error) => {
					// An older daemon without the update: the setting applies when it
					// next restarts; never stop a running chat for it.
					output.warn(
						`[config] Could not apply a setting to a running daemon: ${String(error)}`,
					);
				});
			// The organisation's defaults are written one setting at a time on a
			// first launch, and several are read only when the daemon starts. The
			// daemon starts after them, so each write restarting it was a daemon
			// started and restarted several times in a few seconds. Hold them, and
			// restart once afterwards only if a daemon was already up before them.
			if (change.restart.length) {
				if (defaultsSettled) configurationRestart.request(change.restart);
				else
					for (const reason of change.restart) heldRestartReasons.add(reason);
			}
			if (
				event.affectsConfiguration("hitchquill.subagents.model") ||
				event.affectsConfiguration("hitchquill.subagents.modelPolicy")
			) {
				void Promise.all([
					daemon.updateSubagentModelPolicy(),
					repoWorkspaces?.pool.updateSubagentModelPolicy(),
				]).catch((error) => {
					output.error(
						`[subagents] Could not apply model setting to a running daemon: ${String(error)}`,
					);
					void vscode.window.showWarningMessage(
						"Sub-agent model saved globally, but a running daemon could not accept the update. Active chats were left running; restart HitchQuill when they finish to apply it.",
					);
				});
			}
		}),
		vscode.window.registerWebviewViewProvider(MultiChatManager.viewType, chat, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.window.registerWebviewViewProvider(ReviewView.viewType, review, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		review,
		vscode.window.registerWebviewPanelSerializer(
			MultiChatManager.panelType,
			chat,
		),
		vscode.window.registerWebviewPanelSerializer(
			MultiChatManager.workspaceType,
			chat,
		),
		vscode.window.registerWebviewPanelSerializer(
			MultiChatManager.navigatorType,
			chat,
		),
		vscode.window.registerWebviewPanelSerializer(
			LibraryPanel.viewType,
			library,
		),
		vscode.window.registerWebviewPanelSerializer(
			"hitchquill.orchestrationsScreen",
			orchestrationsPage,
		),
		vscode.window.registerWebviewPanelSerializer(
			"hitchquill.scheduledScreen",
			scheduledPage,
		),
		vscode.window.registerTreeDataProvider(
			"hitchquill.librarySections",
			new LibrarySectionsTree(edition),
		),
		// The Grid's activity-bar entry opens the Grid window directly (see
		// vendor hitchquillWindows.ts); this empty view only backs its welcome text.
		vscode.window.registerTreeDataProvider<vscode.TreeItem>(
			"hitchquill.gridLauncher",
			{ getChildren: () => [], getTreeItem: (item) => item },
		),
		canvases,
		skills,
		vscode.workspace.registerTextDocumentContentProvider(
			DiffManager.originalScheme,
			diffs,
		),
		vscode.workspace.registerTextDocumentContentProvider(
			DiffManager.proposedScheme,
			diffs,
		),
		vscode.languages.registerCodeLensProvider(
			{ scheme: DiffManager.proposedScheme },
			diffs,
		),
		vscode.languages.registerInlineCompletionItemProvider(
			{ scheme: "file" },
			inlineCompletion,
		),
		inlineCompletion,
		updates,
		command("hitchquill.retryCredentialAccess", async () => {
			await daemon.retryCredentialAccess();
			reportedStartupFailure = "";
			void vscode.window.showInformationMessage(
				"HitchQuill can access secure credentials and has restarted.",
			);
		}),
		command("hitchquill.exportHistoryRecoveryKey", async () => {
			const confirmed = await showModalWarning(
				"A HitchQuill recovery key can decrypt your local chat history. Store it like a password and never commit or share it.",
				{ modal: true },
				"Export Recovery Key",
			);
			if (confirmed !== "Export Recovery Key") return;
			const destination = await vscode.window.showSaveDialog({
				title: "Export HitchQuill encrypted-history recovery key",
				filters: { "HitchQuill recovery key": ["json"] },
				saveLabel: "Export Securely",
			});
			if (!destination) return;
			if (destination.scheme !== "file") {
				throw new Error(
					"Recovery keys can only be exported to a local file where HitchQuill can enforce private permissions.",
				);
			}
			const exported = await daemon.exportSessionRecoveryKey();
			await secureWriteRecoveryKey(
				destination.fsPath,
				`${JSON.stringify(exported, null, 2)}\n`,
			);
			void vscode.window.showInformationMessage(
				"Recovery key exported. Keep it separate from exported history files.",
			);
		}),
		command("hitchquill.importHistoryRecoveryKey", async () => {
			const selected = await vscode.window.showOpenDialog({
				title: "Import HitchQuill encrypted-history recovery key",
				canSelectMany: false,
				canSelectFiles: true,
				canSelectFolders: false,
				filters: { "HitchQuill recovery key": ["json"] },
			});
			if (!selected?.[0]) return;
			const input = JSON.parse(
				Buffer.from(await vscode.workspace.fs.readFile(selected[0])).toString(
					"utf8",
				),
			) as Parameters<DaemonClient["importSessionRecoveryKey"]>[0];
			await daemon.importSessionRecoveryKey(input);
			reportedStartupFailure = "";
			void vscode.window.showInformationMessage(
				"Recovery key imported and encrypted history reopened.",
			);
		}),
		command("hitchquill.archiveUnreadableHistory", async () => {
			const confirmed = await showModalWarning(
				"Archive the unreadable encrypted history file? It will be preserved for later recovery and HitchQuill will remain disconnected until you import its key or create a new store.",
				{ modal: true },
				"Archive History",
			);
			if (confirmed !== "Archive History") return;
			const archivePath = await daemon.archiveUnreadableHistory(false);
			void vscode.window.showInformationMessage(
				`Unreadable history was preserved at ${archivePath}.`,
			);
		}),
		command("hitchquill.createNewHistoryStore", async () => {
			const confirmed = await showModalWarning(
				"Archive the unreadable encrypted history and start a new empty history store? The archive remains available if you recover its key later.",
				{ modal: true },
				"Archive and Create New",
			);
			if (confirmed !== "Archive and Create New") return;
			const archivePath = await daemon.archiveUnreadableHistory(true);
			reportedStartupFailure = "";
			void vscode.window.showInformationMessage(
				`A new encrypted history store is ready. The previous store is preserved at ${archivePath}.`,
			);
		}),
		command("hitchquill.openDaemonDiagnostics", () => output.show()),
		command("hitchquill.gitWorkspaceStatus", async () => {
			const state = await daemon.gitWorkspaceStatus({});
			const document = await vscode.workspace.openTextDocument({
				language: "json",
				content: JSON.stringify(state, null, 2),
			});
			await vscode.window.showTextDocument(document, { preview: true });
		}),
		command("hitchquill.createGitBranch", async () => {
			const branch = await showInputBox({
				title: "Create branch",
				prompt: "Branch name",
				validateInput: (value) =>
					value.trim() ? undefined : "Enter a branch name",
			});
			if (!branch) return;
			const proposal = await daemon.prepareGitBranch({
				action: "create",
				branch,
			});
			const result = await confirmGitProposal(proposal);
			if (result)
				void vscode.window.showInformationMessage(`Created ${branch}.`);
		}),
		command("hitchquill.switchGitBranch", async () => {
			const branch = await showInputBox({
				title: "Switch branch safely",
				prompt: "Existing branch name",
			});
			if (!branch) return;
			const proposal = await daemon.prepareGitBranch({
				action: "switch",
				branch,
			});
			const result = await confirmGitProposal(proposal);
			if (result)
				void vscode.window.showInformationMessage(`Switched to ${branch}.`);
		}),
		command("hitchquill.openIsolatedWorktree", async () => {
			const taskId = await showInputBox({
				title: "Open isolated worktree",
				prompt: "Safe task identifier",
			});
			if (!taskId) return;
			const proposal = await daemon.prepareGitWorktree({
				taskId,
				base: "HEAD",
			});
			const result = (await confirmGitProposal(proposal)) as
				| { worktreePath?: string }
				| undefined;
			if (result?.worktreePath) {
				await vscode.commands.executeCommand(
					"vscode.openFolder",
					vscode.Uri.file(result.worktreePath),
					true,
				);
			}
		}),
		command("hitchquill.pushReviewedBranch", async () => {
			const proposal = await daemon.prepareGitPush({ remote: "origin" });
			const result = await confirmGitProposal(proposal);
			if (result)
				void vscode.window.showInformationMessage("Reviewed branch pushed.");
		}),
		command("hitchquill.rebaseAndPushBranch", async () => {
			let proposal: Awaited<ReturnType<typeof daemon.prepareGitRebasePush>>;
			try {
				proposal = await daemon.prepareGitRebasePush({});
			} catch (error) {
				// Nothing was changed: say why it can't be done, in plain words.
				void vscode.window.showWarningMessage(
					`Can't rebase this branch: ${explainRebasePushFailure(error).message}`,
				);
				return;
			}
			const details = readRebasePushDetails(proposal.details);
			if (!details)
				throw new Error("daemon sent an unreadable rebase proposal");
			try {
				const result = (await confirmGitProposal(proposal, {
					question: rebasePushQuestion(details),
					detail: rebasePushDetail(details),
					button: REBASE_PUSH_CONFIRM,
				})) as RebasePushResult | undefined;
				if (!result) return;
				const open = await vscode.window.showInformationMessage(
					rebasePushSuccess(result),
					...(result.backupRef ? ["Copy backup ref"] : []),
				);
				if (open === "Copy backup ref" && result.backupRef)
					await vscode.env.clipboard.writeText(result.backupRef);
			} catch (error) {
				const failure = explainRebasePushFailure(error);
				const choice = await vscode.window.showErrorMessage(
					failure.message,
					...(failure.backupRef ? ["Copy backup ref"] : []),
				);
				if (choice === "Copy backup ref" && failure.backupRef)
					await vscode.env.clipboard.writeText(failure.backupRef);
			}
		}),
		command("hitchquill.reviewWorktreeIntegration", async (input?: unknown) => {
			const value = input as TaskRecord | undefined;
			const taskId =
				value?.id ??
				(await showInputBox({
					title: "Review isolated child changes",
					prompt: "Task ID",
				}));
			if (!taskId) return;
			const proposal = await daemon.inspectWorktreeIntegration({ taskId });
			const document = await vscode.workspace.openTextDocument({
				language: "diff",
				content:
					(proposal.patch
						? `# Provenance: isolated child task ${taskId}${proposal.branch ? ` on ${proposal.branch}` : ""}\n# Base: ${proposal.baseCommit}  Child HEAD: ${proposal.headCommit}\n# Verification evidence: ${proposal.testEvidence.length ? proposal.testEvidence.map((item) => `${item.status} ${item.command}`).join("; ") : "not supplied"}\n\n${proposal.patch}`
						: undefined) ||
					"No file changes were found in this isolated worktree.\n",
			});
			await vscode.window.showTextDocument(document, { preview: true });
			const blocked = proposal.conflicts.length > 0;
			const choices = [
				...(!blocked
					? [
							{
								label: "Apply to working tree",
								description: "Checkpoint first; keep changes unstaged",
								decision: "apply-working-tree" as const,
							},
						]
					: []),
				...(!blocked &&
				!proposal.hasUncommittedChanges &&
				proposal.commits.length
					? [
							{
								label: "Cherry-pick reviewed commits",
								description: `${proposal.commits.length} commit(s); clean target required`,
								decision: "cherry-pick" as const,
							},
						]
					: []),
				{
					label: "Keep branch for later",
					description: proposal.branch,
					decision: "keep-branch" as const,
				},
				{
					label: "Open worktree separately",
					description: proposal.worktreePath,
					decision: "open-separately" as const,
				},
				{
					label: "Discard isolated worktree",
					description: "Removes the managed worktree after confirmation",
					decision: "discard" as const,
				},
			];
			const choice = await showQuickPick(choices, {
				title: `${proposal.changedFiles.length} changed file(s) · ${proposal.commits.length} commit(s)`,
				placeHolder: blocked
					? `Integration blocked: ${proposal.conflicts.join("; ")}`
					: "The diff is open. Choose an explicit integration decision.",
			});
			if (!choice) return;
			if (choice.decision === "discard") {
				const confirmed = await showModalWarning(
					`Discard the isolated worktree at ${proposal.worktreePath}?`,
					{ modal: true },
					"Discard Worktree",
				);
				if (confirmed !== "Discard Worktree") return;
			}
			if (
				choice.decision === "apply-working-tree" ||
				choice.decision === "cherry-pick"
			) {
				const confirmed = await showModalWarning(
					`Apply the reviewed proposal using ${choice.label.toLowerCase()}? HitchQuill will validate that the target has not changed.`,
					{ modal: true },
					"Apply Reviewed Changes",
				);
				if (confirmed !== "Apply Reviewed Changes") return;
			}
			const result = await daemon.decideWorktreeIntegration({
				proposal,
				decision: choice.decision,
				confirmed: true,
			});
			if (result.path) {
				await vscode.commands.executeCommand(
					"vscode.openFolder",
					vscode.Uri.file(result.path),
					true,
				);
				return;
			}
			if (result.changed) {
				try {
					const verification = await daemon.runVerification(
						proposal.targetHead,
					);
					output.appendLine(
						`[git-delivery] affected verification after ${choice.decision}: ${JSON.stringify(verification)}`,
					);
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					output.appendLine(
						`[git-delivery] affected verification could not complete: ${message}`,
					);
					void vscode.window.showWarningMessage(
						`Changes were integrated, but affected verification did not complete: ${message}`,
					);
				}
			}
			void vscode.window.showInformationMessage(
				result.changed
					? "Reviewed child changes were integrated successfully."
					: "The isolated worktree was preserved without changing this workspace.",
			);
		}),
		command("hitchquill.checkForUpdates", () => updates.check(true)),
		command("hitchquill.checkFromCard", () => updates.checkFromCard()),
		command("hitchquill.installUpdate", () => updates.check(true, true)),
		command("hitchquill.restartToUpdate", () => updates.restartToUpdate()),
		command("hitchquill.installOtherVersion", () =>
			updates.installOtherVersion(),
		),
		command("hitchquill.versionNotes", () => updates.openNotes()),
		command("hitchquill.versionSettings", () => updates.openSettings()),
		// Native right-click menus of the Chats sidebar (webview/context). The
		// webview describes the row it was clicked on in data-vscode-context;
		// each command hands that back so the sidebar runs the action.
		command("hitchquill.chatMenu.open", (context) =>
			chat.launcherMenuAction("open", context),
		),
		command("hitchquill.chatMenu.openSide", (context) =>
			chat.launcherMenuAction("openSide", context),
		),
		command("hitchquill.chatMenu.openWindow", (context) =>
			chat.launcherMenuAction("openWindow", context),
		),
		command("hitchquill.chatMenu.showInGrid", (context) =>
			chat.launcherMenuAction("showInGrid", context),
		),
		command("hitchquill.chatMenu.addToGrid", (context) =>
			chat.launcherMenuAction("addToGrid", context),
		),
		command("hitchquill.chatMenu.pin", (context) =>
			chat.launcherMenuAction("pin", context),
		),
		command("hitchquill.chatMenu.unpin", (context) =>
			chat.launcherMenuAction("unpin", context),
		),
		command("hitchquill.chatMenu.rename", (context) =>
			chat.launcherMenuAction("rename", context),
		),
		command("hitchquill.chatMenu.fork", (context) =>
			chat.launcherMenuAction("fork", context),
		),
		command("hitchquill.chatMenu.export", (context) =>
			chat.launcherMenuAction("export", context),
		),
		command("hitchquill.chatMenu.copySupportDetails", (context) =>
			vscode.commands.executeCommand(
				"hitchquill.copyChatSupportDetails",
				context,
			),
		),
		command("hitchquill.chatMenu.summary", (context) =>
			chat.showChatSummary(context),
		),
		command("hitchquill.chatMenu.dismissFailure", (context) =>
			chat.launcherMenuAction("dismissFailure", context),
		),
		command("hitchquill.chatMenu.delete", (context) =>
			chat.launcherMenuAction("delete", context),
		),
		command("hitchquill.chatMenu.moveTop", (context) =>
			chat.launcherMenuAction("moveTop", context),
		),
		command("hitchquill.chatMenu.moveChoose", (context) =>
			chat.launcherMenuAction("moveChoose", context),
		),
		command("hitchquill.chatMenu.moveNew", (context) =>
			chat.launcherMenuAction("moveNew", context),
		),
		command("hitchquill.chatMenu.newChatHere", (context) =>
			chat.launcherMenuAction("newChatHere", context),
		),
		command("hitchquill.chatMenu.newSubfolder", (context) =>
			chat.launcherMenuAction("newSubfolder", context),
		),
		command("hitchquill.chatMenu.renameFolder", (context) =>
			chat.launcherMenuAction("renameFolder", context),
		),
		command("hitchquill.chatMenu.deleteFolder", (context) =>
			chat.launcherMenuAction("deleteFolder", context),
		),
		command("hitchquill.chatMenu.openParent", (context) =>
			chat.launcherMenuAction("openParent", context),
		),
		command("hitchquill.chatMenu.openOnGrid", (context) =>
			chat.launcherMenuAction("openOnGrid", context),
		),
		command("hitchquill.chatMenu.reviewChildChanges", (context) =>
			chat.launcherMenuAction("reviewChildChanges", context),
		),
		command("hitchquill.chatMenu.renameOrchestration", (context) =>
			chat.launcherMenuAction("renameOrchestration", context),
		),
		command("hitchquill.chatMenu.deleteOrchestration", (context) =>
			chat.launcherMenuAction("deleteOrchestration", context),
		),
		command("hitchquill.chatMenu.newChat", (context) =>
			chat.launcherMenuAction("newChat", context),
		),
		command("hitchquill.chatMenu.newFolder", (context) =>
			chat.launcherMenuAction("newFolder", context),
		),
		command("hitchquill.openLibrary", (tab) => library.open(tab)),
		command("hitchquill.openUsage", () => library.open("usage")),
		command("hitchquill.configureAuto", async () => {
			if (isBusiness()) {
				void vscode.window.showInformationMessage(
					"Your admin sets which models Auto uses.",
				);
				return;
			}
			openConfigureAuto({
				listModels: () => daemon.listModels(),
				testAutoRouting: (prompt) => daemon.testAutoRouting(prompt),
			});
		}),
		command("hitchquill.editJiraTicket", (key?: unknown, url?: unknown) => {
			if (typeof key === "string" && /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(key))
				jiraEditTabs.show(key, typeof url === "string" ? url : undefined);
		}),
		command("hitchquill.openBrowser", (url?: unknown) =>
			openBrowserCommand(typeof url === "string" ? url : undefined),
		),
		command("hitchquill.tidyTaskFolders", async () => {
			const folders = vscode.workspace.workspaceFolders ?? [];
			let removed = 0;
			let kept = 0;
			for (const folder of folders) {
				try {
					const result = await repoWorkspaces.pool
						.get(folder.uri.fsPath)
						.tidyTaskFolders(0);
					removed += result.removed;
					kept += result.kept;
				} catch {
					// A folder with no repository has nothing to tidy.
				}
			}
			void vscode.window.showInformationMessage(
				removed
					? `Removed ${removed} finished task folder${removed === 1 ? "" : "s"}${kept ? `; kept ${kept} that are in use or have unsaved changes` : ""}.`
					: kept
						? `Kept ${kept} task folder${kept === 1 ? "" : "s"}: they are in use or have unsaved changes.`
						: "No task folders to remove.",
			);
		}),
		command("hitchquill.signInArtifacts", async () => {
			const client = await artifactDaemon();
			const { authorizeUrl } = await client.signInArtifacts();
			const target = vscode.Uri.parse(authorizeUrl, true);
			if (
				target.scheme !== "https" &&
				target.authority.split(":")[0] !== "localhost"
			)
				throw new Error("The artifact server returned an unsafe sign-in link.");
			const opened = await vscode.env.openExternal(target);
			if (!opened)
				throw new Error(
					`Couldn't open your browser. Visit ${authorizeUrl} to finish signing in.`,
				);
			// Shown until the sign-in lands, then it goes by itself (a plain message
			// stayed on screen after the browser had said "Signed in").
			void vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title:
						"Finish signing in to HitchQuill in your browser. HitchQuill picks it up by itself.",
					cancellable: true,
				},
				async (_progress, cancel) => {
					const arrived = await waitForSignedIn(daemon, {
						cancelled: () => cancel.isCancellationRequested,
					});
					if (!arrived) return;
					await edition.syncSignIn();
					void vscode.window.showInformationMessage("Signed in to HitchQuill.");
				},
			);
		}),
		command("hitchquill.signOutArtifacts", async () => {
			const client = await artifactDaemon();
			await client.signOutArtifacts();
			// The daemon's null credential update already reaches the shared
			// hub; clear it explicitly too so every daemon and the stored token
			// drop it even if that notification is lost.
			await client.artifactsSignedOut();
			void vscode.window.showInformationMessage(
				"Signed out of HitchQuill Artifacts. Published pages keep working.",
			);
		}),
		command("hitchquill.signOut", async () => {
			const working =
				daemon.activeRunCount + (repoWorkspaces?.pool.activeRunCount ?? 0);
			const choice = await showModalWarning(
				"Sign out of HitchQuill?",
				{
					modal: true,
					detail: `Your chats and files stay on this computer. This signs you out of HitchQuill and of Databricks on this computer, so the next person to open HitchQuill here has no access to your models. You will need to sign in again to use HitchQuill's models, usage and connectors.${working > 0 ? ` ${working} chat ${working === 1 ? "run is" : "runs are"} working and will stop; each chat offers Resume afterwards.` : ""}`,
				},
				"Sign out",
			);
			if (choice !== "Sign out") return;
			void vscode.commands
				.executeCommand("_hitchquill.headquarters.signedOut")
				.then(undefined, () => undefined);
			const client = await artifactDaemon();
			await client.signOutArtifacts();
			await client.artifactsSignedOut();
			// The Databricks sign-in is the key to the models, so it goes too. It
			// is dropped from secure storage, and every daemon is restarted so
			// none keeps the token in memory. (A sign-in through the Databricks
			// command line belongs to the CLI, not to HitchQuill, and is left alone.)
			await daemon.clearCredential(
				CredentialKey.databricksOAuthRefreshToken,
				false,
			);
			await Promise.allSettled([
				daemon.restart(),
				repoWorkspaces?.pool.restartRunning(),
			]);
			void vscode.window.showInformationMessage(
				"Signed out of HitchQuill and Databricks.",
			);
		}),
		command("hitchquill.refreshUsage", () => usage.refresh(true)),
		command("hitchquill.rollbackUpdate", () => updates.rollback()),
		command("hitchquill.inlineCompletionAccepted", (requestId, characters) =>
			daemon.recordCompletionFeedback({
				requestId: String(requestId),
				acceptedCharacters: Number(characters),
				suggestedCharacters: Number(characters),
			}),
		),
		command("hitchquill.chat.worktreeMenu", () =>
			MultiChatManager.showWorktreeMenu(),
		),
		command("hitchquill.focus", async () => {
			// A business window has no repository to choose: it opens its own list.
			if (!startedWithoutPrimaryWorkspace || isBusiness()) {
				await chat.focus();
				return;
			}
			const roots = (vscode.workspace.workspaceFolders ?? []).filter(
				(folder) => folder.uri.scheme === "file",
			);
			// No folder open is fine: the navigator opens its own list.
			if (roots.length === 0) {
				await chat.focus();
				return;
			}
			const preferred = repoWorkspaces?.lastActiveRepoRoot;
			const selected =
				roots.find((folder) => folder.uri.fsPath === preferred) ??
				(roots.length === 1
					? roots[0]
					: await showQuickPick(
							roots.map((folder) => ({
								label: folder.name,
								description: folder.uri.fsPath,
								folder,
							})),
							{ title: "Choose a repository for Chat Navigator" },
						).then((item) => item?.folder));
			if (!selected) return;
			const bundle = await repoWorkspaces.getOrCreate(selected.uri.fsPath);
			await bundle.chat.focus();
		}),
		command("hitchquill.toggleAgentPane", () => chat.toggleAgentPane()),
		command("hitchquill.attachResources", () => chat.attachResources()),
		command("hitchquill.setDefaultPermissionMode", async () => {
			const labels: Record<
				DefaultPermissionMode,
				{ label: string; detail: string }
			> = {
				review: {
					label: "Review each action",
					detail: "Ask before every edit and command.",
				},
				acceptEdits: {
					label: "Accept edits",
					detail: "Apply edits without asking; ask before commands.",
				},
				sandbox: {
					label: "Auto-review / sandbox",
					detail: "Auto-review actions in a sandbox.",
				},
				allowlist: {
					label: "Allowlist",
					detail: "Run only allowlisted commands; ask for the rest.",
				},
				unrestricted: {
					label: "Unrestricted",
					detail:
						"Never ask. Commands, edits, MCP and browser actions all run without approval.",
				},
			};
			const current: DefaultPermissionMode =
				defaultNewChatPermissionMode() ??
				(isBusiness() ? "acceptEdits" : "review");
			const picked = await showQuickPick(
				DEFAULT_PERMISSION_MODES.map((mode) => ({
					label: labels[mode].label,
					description: mode === current ? "Current default" : undefined,
					detail: labels[mode].detail,
					mode,
				})),
				{ title: "Permission mode for new chats" },
			);
			if (!picked || picked.mode === current) return;
			if (picked.mode === "unrestricted") {
				const confirmed = await showModalWarning(
					"Start every new chat unrestricted?",
					{
						modal: true,
						detail:
							"New chats, in every project, will run commands and edit files without asking. You can still change a single chat's mode from its own menu. Existing chats keep their mode.",
					},
					"Make unrestricted the default",
				);
				if (confirmed !== "Make unrestricted the default") return;
			}
			await setDefaultNewChatPermissionMode(picked.mode);
			void vscode.window.showInformationMessage(
				`New chats will start on “${labels[picked.mode].label}”.`,
			);
		}),
		command("hitchquill.newChat", () => chat.newChat()),
		command("hitchquill.openChatToSide", () => chat.openToSide()),
		// Internal: open a saved chat in the group beside the current one.
		command("hitchquill.openChatSessionBeside", (sessionId) =>
			typeof sessionId === "string" ? chat.openToSide(sessionId) : undefined,
		),
		command("hitchquill.splitChatRight", () => chat.split("right")),
		command("hitchquill.splitChatDown", () => chat.split("down")),
		command("hitchquill.newChatGrid", () => chat.newChatGrid()),
		command("hitchquill.duplicateChat", () => chat.duplicate(false)),
		command("hitchquill.forkCurrentChat", () => chat.duplicate(true)),
		command("hitchquill.searchInChat", () => chat.searchInChat()),
		command("hitchquill.exportCurrentChat", () => chat.exportCurrentChat()),
		command("hitchquill.reconcileUsage", () =>
			vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: "Checking your usage against the HitchQuill dashboard…",
				},
				async () => {
					const roots = await discoverCandidateRepoRoots();
					const clients = [
						daemon,
						...roots
							.filter((root) => root !== daemon.workspaceRoot)
							.flatMap((root) => {
								const client = repoWorkspaces?.pool.get(root);
								return client ? [client] : [];
							}),
					];
					const total = {
						checked: 0,
						differing: 0,
						sent: 0,
						failed: 0,
						signedOut: false,
					};
					for (const client of clients) {
						try {
							await client.start();
							const result = await client.reconcileUsage(true);
							total.checked += result.checked;
							total.differing += result.differing;
							total.sent += result.sent;
							total.failed += result.failed;
							total.signedOut ||= result.signedOut;
						} catch (error) {
							output.appendLine(`[usage] reconcile: ${String(error)}`);
						}
					}
					if (total.signedOut)
						void vscode.window.showWarningMessage(
							"Sign in to HitchQuill first (Library → Canvases & artifacts), then check your usage again.",
						);
					else
						void vscode.window.showInformationMessage(
							total.sent === 0 && total.failed === 0
								? `Your usage is up to date on the dashboard (${total.checked} calls checked across ${clients.length} folder${clients.length === 1 ? "" : "s"}).`
								: `Checked ${total.checked} calls and sent ${total.sent} the dashboard was missing${total.failed ? `; ${total.failed} could not be sent, try again` : ""}. Refresh the dashboard to see them.`,
						);
				},
			),
		),
		command("hitchquill.deleteCurrentChat", () => chat.deleteCurrentChat()),
		command("hitchquill.rememberInChat", () => chat.rememberInChat()),
		// Buttons in the chat header, not palette commands (hidden in package.json).
		command("hitchquill.openMemory", () =>
			vscode.commands.executeCommand("hitchquill.openLibrary", "memory"),
		),
		command("hitchquill.openMemoryWaiting", () =>
			vscode.commands.executeCommand("hitchquill.openLibrary", "memory"),
		),
		command("hitchquill.switchChatBranch", () => chat.switchChatBranch()),
		command("hitchquill.openChatChanges", () => chat.openChatChanges()),
		command("hitchquill.openChatFolder", () => chat.openChatFolder()),
		command("hitchquill.openReview", () => chat.openReview()),
		command("hitchquill.providerMenu", () => chat.showProviderMenu()),
		command("hitchquill.grid.addChats", () => chat.gridCommand("addChats")),
		command("hitchquill.grid.maximize", () => chat.gridCommand("maximize")),
		command("hitchquill.grid.closeTile", () => chat.gridCommand("closeTile")),
		command("hitchquill.grid.balance", () => chat.gridCommand("balance")),
		command("hitchquill.grid.presets", () => chat.gridCommand("presets")),
		command("hitchquill.grid.savePreset", () => chat.gridCommand("savePreset")),
		command("hitchquill.grid.refresh", () => chat.gridCommand("refresh")),
		command("hitchquill.pinChat", () => chat.pinCurrent()),
		command("hitchquill.renameCurrentChat", () => chat.renameCurrent()),
		command("hitchquill.closeChat", () => chat.closeCurrent()),
		command("hitchquill.reopenClosedChat", () => chat.reopenClosed()),
		command("hitchquill.openAgentsWorkspace", () => chat.openAgentsWorkspace()),
		command("hitchquill.openOrchestrations", () => orchestrationsPage.open()),
		command("hitchquill.openScheduled", () => scheduledPage.open()),
		command("hitchquill.openChatInNewWindow", () =>
			chat.openCurrentChatInNewWindow(),
		),
		// With a plan (from a chat's "Run as orchestration") the form opens
		// filled in. Resolves true once the orchestration started.
		command("hitchquill.newOrchestration", async (argument) => {
			const prefill = asPrefill(argument);
			// A business window has no repository to choose either.
			if (!startedWithoutPrimaryWorkspace || isBusiness())
				return await chat.startOrchestration({ prefill });
			const roots = (vscode.workspace.workspaceFolders ?? []).filter(
				(folder) => folder.uri.scheme === "file",
			);
			// No folder open is fine: the orchestration works from the person's home.
			if (roots.length === 0) return await chat.startOrchestration({ prefill });
			const preferred = repoWorkspaces?.lastActiveRepoRoot;
			const selected =
				roots.length === 1
					? roots[0]
					: await showQuickPick(
							roots.map((folder) => ({
								label: folder.name,
								description: folder.uri.fsPath,
								folder,
							})),
							{
								title: "Choose a repository for the orchestration",
								placeHolder: preferred,
							},
						).then((item) => item?.folder);
			if (!selected) return;
			const bundle = await repoWorkspaces.getOrCreate(selected.uri.fsPath);
			return await bundle.chat.startOrchestration({ prefill });
		}),
		command("hitchquill.newOrchestrationFromTemplate", async () => {
			const prefill = await chat.pickOrchestrationTemplate();
			if (!prefill) return;
			return await vscode.commands.executeCommand(
				"hitchquill.newOrchestration",
				prefill,
			);
		}),
		command("hitchquill.openOrchestration", (folderId) => {
			if (typeof folderId === "string" && folderId)
				chat.openOrchestrationView(folderId);
		}),
		command("hitchquill.openSession", async (sessionId) => {
			await chat.openSession(String(sessionId));
		}),
		command("hitchquill.refreshSessions", () => sessions.refresh()),
		command("hitchquill.refreshCanvases", () => canvases.refresh()),
		command("hitchquill.searchSessions", () => sessions.search()),
		command("hitchquill.clearSessionSearch", () => sessions.clearSearch()),
		// Folders are named in place in the Chats sidebar, like a file
		// explorer, rather than in an input box.
		command("hitchquill.createChatFolder", async (value) => {
			if (!sessions.repoRoot) return;
			const parent = asChatFolderNode(value);
			await chat.beginSidebarEdit({
				kind: "newFolder",
				parentId: parent?.folder.id,
			});
		}),
		command("hitchquill.renameChatFolder", async (value) => {
			const folder = asChatFolderNode(value);
			if (!folder || !sessions.repoRoot) return;
			await chat.beginSidebarEdit({
				kind: "renameFolder",
				id: folder.folder.id,
			});
		}),
		command("hitchquill.deleteChatFolder", async (value) => {
			const folder = asChatFolderNode(value);
			if (!folder || !sessions.repoRoot) return;
			const choice = await showModalWarning(
				`Delete folder “${folder.folder.name}” and its subfolders? Chats will remain in the repository.`,
				{ modal: true },
				"Delete Folder",
			);
			if (choice !== "Delete Folder") return;
			deleteChatFolder(sessions.repoRoot, folder.folder.id);
			sessions.refreshFolders();
		}),
		command("hitchquill.removeChatFromFolder", (value) => {
			const node = asSessionNode(value);
			if (!node || !sessions.repoRoot) return;
			moveChatSession(sessions.repoRoot, node.session.id);
			sessions.refreshFolders();
		}),
		command("hitchquill.renameSession", async (value) => {
			const node = asSessionNode(value);
			if (!node) return;
			const title = await showInputBox({
				title: "Rename HitchQuill conversation",
				value: node.session.title,
				validateInput: (input) =>
					input.trim() ? undefined : "A conversation title is required.",
			});
			if (!title?.trim()) return;
			await daemon.renameSession(node.session.id, title.trim());
			await sessions.refresh();
		}),
		command("hitchquill.deleteSession", async (value) => {
			const node = asSessionNode(value);
			if (!node) return;
			await chat.deleteChat(node.session.id, node.children.length > 0);
		}),
		command("hitchquill.forkSession", async (value) => {
			const node = asSessionNode(value);
			if (!node) return;
			const fork = await daemon.forkSession(node.session.id);
			await sessions.refresh();
			await chat.openSession(fork.id);
		}),
		command("hitchquill.resumeSession", async (value) => {
			const node = asSessionNode(value);
			if (!node) return;
			await chat.openSession(node.session.id);
			await chat.resume();
		}),
		command("hitchquill.exportSession", async (value) => {
			const node = asSessionNode(value);
			if (!node) return;
			await chat.openSession(node.session.id);
			await chat.export("markdown");
		}),
		command("hitchquill.cancel", () => chat.cancel()),
		command("hitchquill.startSubagent", () => agents.start()),
		command("hitchquill.manageCustomAgents", () => agents.manageCustomAgents()),
		command("hitchquill.manageMcp", async (serverId, action) => {
			await manageMcp(
				daemon,
				extensionContext,
				typeof serverId === "string" ? serverId : undefined,
				typeof action === "string" ? action : undefined,
			);
			await mcps.refresh();
		}),
		command("hitchquill.setMcpToken", async (serverId, token) => {
			if (typeof serverId !== "string" || typeof token !== "string") return;
			const outcome = await saveMcpToken(
				daemon,
				extensionContext,
				serverId,
				token,
			);
			await mcps.refresh();
			return outcome;
		}),
		command("hitchquill.refreshMcps", () => mcps.refresh()),
		command("hitchquill.managePlugins", () => managePlugins(daemon)),
		command("hitchquill.refreshAgents", () => agents.refresh()),
		command("hitchquill.cancelSubagent", (value) =>
			agents.cancel(
				value instanceof AgentNode || typeof value === "string"
					? value
					: undefined,
			),
		),
		command("hitchquill.refreshSkills", () => skills.refresh()),
		command("hitchquill.skills.open", (value) =>
			skills.open(
				value instanceof SkillNode || typeof value === "string"
					? value
					: undefined,
			),
		),
		command("hitchquill.skills.create", () => skills.create()),
		command("hitchquill.skills.toggleEnabled", (value) =>
			skills.toggleEnabled(
				value instanceof SkillNode || typeof value === "string"
					? value
					: undefined,
			),
		),
		command("hitchquill.skills.reviewTrust", (value) =>
			skills.reviewTrust(
				value instanceof SkillNode || typeof value === "string"
					? value
					: undefined,
			),
		),
		command("hitchquill.cancelTask", async (value) => {
			const taskId = typeof value === "string" ? value : undefined;
			const selected =
				taskId ||
				(
					await showInputBox({
						title: "Cancel sub-agent",
						prompt: "Enter the task id to cancel",
					})
				)?.trim();
			if (!selected) return;
			await daemon.cancelTask({ taskId: selected });
			void vscode.window.showInformationMessage(
				`Cancelled sub-agent ${selected}.`,
			);
		}),
		command("hitchquill.viewTaskOutput", async (value, providedTitle) => {
			const taskId = typeof value === "string" ? value : undefined;
			const selected =
				taskId ||
				(
					await showInputBox({
						title: "View task output",
						prompt: "Enter the task id",
					})
				)?.trim();
			if (!selected) return;
			// A card reconstructed on reopen (see openSession() in chat.ts) is
			// keyed by the subagentRunId itself, not a live taskId --
			// TaskGraphScheduler's mapping from one to the other is in-memory
			// only and doesn't survive a daemon restart, so getTaskStatus
			// throws "unknown task" for it, and there is then no live title
			// to look up. The webview already knows the correct title (the
			// live task's, or openSession()'s reconstructed one) and sends it
			// along with the "View output" click — prefer that, and only
			// fall back to a live lookup (for callers that invoke this
			// command directly, e.g. the input-box path above) or the raw id
			// as a last resort.
			let subagentRunId = selected;
			let title =
				typeof providedTitle === "string" && providedTitle
					? providedTitle
					: selected;
			// Show the tab before any daemon round trip. A completed sub-agent can
			// have a long event history, and waiting for all pages made the click
			// look broken even though the request was still loading.
			const panel = vscode.window.createWebviewPanel(
				"hitchquill.taskOutput",
				`Task output · ${title.length > 40 ? `${title.slice(0, 40)}…` : title}`,
				vscode.ViewColumn.Active,
				// Without this, switching tabs discards the page, and showing it
				// again rebuilds it from the HTML set when it opened: the steps
				// since then vanish until the tab is closed and reopened.
				{ enableScripts: true, retainContextWhenHidden: true },
			);
			trackPanel(panel, "task-output");
			let disposed = false;
			panel.onDidDispose(() => {
				disposed = true;
			});
			panel.webview.html = renderTaskOutputHtml({
				title,
				objective: "Loading sub-agent output…",
				entries: [],
				live: false,
			});
			try {
				// A task card appears the instant it's scheduled ("queued"), but its
				// subagentRunId isn't assigned until the scheduler actually spawns
				// it (markRunning) — and that can be delayed arbitrarily long, not
				// just for a moment: every task in the daemon (nested/background
				// ones included) shares one global concurrency limit and one
				// dependency graph, so a task can legitimately sit "queued" for as
				// long as it takes another slot to free up. Poll for real instead
				// of giving up after a fixed, short attempt budget, and let the
				// user cancel out of the wait rather than silently failing.
				let isLiveTask = false;
				let cancelled = false;
				// Check once, silently, before ever showing a "waiting to start"
				// notification. By far the most common case when clicking "View
				// output" is a task that has already finished, or a card
				// reconstructed on reopen (see the comment above) -- both resolve
				// on this first, instant check. Only a task that's genuinely
				// still queued needs the polling progress UI below; showing that
				// UI unconditionally meant every one of those instant cases still
				// flashed a misleading "Waiting for this task to start…" banner
				// for a moment before immediately (and correctly) resolving.
				const checkOnce = async (): Promise<"resolved" | "still-queued"> => {
					try {
						const { task } = await daemon.getTaskStatus({ taskId: selected });
						isLiveTask = true;
						if (task?.subagentRunId) {
							subagentRunId = task.subagentRunId as string;
							if (title === selected) {
								title = (task.description as string) || selected;
							}
							return "resolved";
						}
						return task?.status === "queued" ? "still-queued" : "resolved";
					} catch {
						// Not a live task — treat `selected` as a subagentRunId.
						return "resolved";
					}
				};
				if ((await checkOnce()) === "still-queued") {
					await vscode.window.withProgress(
						{
							location: vscode.ProgressLocation.Notification,
							title: "Waiting for this task to start…",
							cancellable: true,
						},
						async (_progress, token) => {
							token.onCancellationRequested(() => {
								cancelled = true;
							});
							while (!cancelled && !disposed) {
								await new Promise((resolve) => setTimeout(resolve, 400));
								if ((await checkOnce()) !== "still-queued") return;
							}
						},
					);
				}
				if (cancelled || disposed) return;
				if (isLiveTask && subagentRunId === selected) {
					panel.webview.html = renderTaskOutputHtml({
						title,
						objective:
							"This task has not started producing output yet. Try again shortly.",
						entries: [],
						live: false,
					});
					return;
				}
				// Reads everything from `cursor` onward, paginating until the
				// daemon says there's no more — used both for the initial batch
				// and, below, for each poll tick's "what's new since last time".
				const fetchEntriesSince = async (
					cursor: number,
				): Promise<{ entries: TaskOutputEntry[]; cursor: number }> => {
					const entries: TaskOutputEntry[] = [];
					for (let page = 0; page < 4; page++) {
						const result = (await daemon.getSubagentEvents({
							runId: subagentRunId,
							cursor,
							limit: 500,
						})) as {
							events: Array<{ type: string; payload: { message?: string } }>;
							nextCursor: number;
							hasMore: boolean;
						};
						for (const event of result.events) {
							if (event.type === "subagent.thinking" && event.payload.message) {
								entries.push({
									kind: "thinking",
									message: event.payload.message,
								});
							} else if (
								event.type === "subagent.progress" &&
								event.payload.message
							) {
								entries.push({
									kind: "progress",
									message: event.payload.message,
								});
							} else if (
								event.type === "subagent.evidence" &&
								event.payload.message
							) {
								entries.push({
									kind: "evidence",
									message: event.payload.message,
								});
							}
						}
						cursor = result.nextCursor;
						if (!result.hasMore) break;
					}
					return { entries, cursor };
				};
				const run = (await daemon.getSubagent({ runId: subagentRunId })) as {
					objective: string;
					status: string;
					model?: string;
					result?: string;
					error?: string;
					createdAt?: string;
					updatedAt?: string;
					tokensUsed?: number;
					tokenBudget?: number;
					definitionId?: string;
					worktreePath?: string;
					costUsd?: number;
					modelCalls?: number;
					costApproximate?: boolean;
				};
				const terminalStatuses = [
					"completed",
					"failed",
					"cancelled",
					"interrupted",
				];
				const initialTerminal = terminalStatuses.includes(run.status);
				const initial = await fetchEntriesSince(0);
				panel.title = `Task output · ${title.length > 40 ? `${title.slice(0, 40)}…` : title}`;
				if (disposed) return;
				panel.webview.html = renderTaskOutputHtml({
					title,
					objective: run.objective,
					model: run.model,
					entries: initial.entries,
					result: run.result,
					error: run.error,
					live: !initialTerminal,
					status: run.status,
					createdAt: run.createdAt,
					updatedAt: run.updatedAt,
					tokensUsed: run.tokensUsed,
					tokenBudget: run.tokenBudget,
					definitionId: run.definitionId,
					worktreePath: run.worktreePath,
					costUsd: run.costUsd,
					modelCalls: run.modelCalls,
					costApproximate: run.costApproximate,
				});
				// Set while the run is live: sends a freshly loaded page every step,
				// the latest status and, if it has finished, the result.
				let replay: (() => Promise<void>) | undefined;
				panel.webview.onDidReceiveMessage(
					async (message: { type?: string; text?: unknown }) => {
						if (message.type === "ready") {
							await replay?.().catch(() => undefined);
						} else if (
							message.type === "copy" &&
							typeof message.text === "string"
						) {
							await vscode.env.clipboard.writeText(message.text);
							void vscode.window.setStatusBarMessage(
								"Copied sub-agent result",
								2_000,
							);
						} else if (message.type === "cancel") {
							await daemon.cancelSubagent(subagentRunId).catch(() => undefined);
						} else if (
							message.type === "message" &&
							typeof message.text === "string"
						) {
							const sent = await daemon
								.messageSubagent(subagentRunId, message.text)
								.catch(() => ({ queued: false }));
							void panel.webview.postMessage({
								type: "messageResult",
								queued: sent.queued,
							});
						}
					},
				);
				if (!initialTerminal) {
					let cursor = initial.cursor;
					let consecutiveFailures = 0;
					let generation = 0;
					let latestMeta: unknown;
					let finalMessage: unknown;
					replay = async () => {
						// A poll already in flight would repeat what this sends.
						generation += 1;
						const { entries, cursor: next } = await fetchEntriesSince(0);
						cursor = next;
						void panel.webview.postMessage({
							type: "replaceSteps",
							entries: entries.map(prepareTaskOutputEntry),
						});
						if (latestMeta)
							void panel.webview.postMessage({
								type: "meta",
								meta: latestMeta,
							});
						if (finalMessage) void panel.webview.postMessage(finalMessage);
					};
					// A daemon crash (e.g. SIGABRT) makes every poll fail forever, not
					// just once -- silently retrying forever left the tab stuck on
					// "Watching for updates…" with no indication anything had gone
					// wrong (and TaskGraphScheduler's in-memory state doesn't survive
					// the crash-restart anyway, so this run's live output is gone for
					// good). Tolerate a few transient hiccups, then give up and show
					// an explicit terminal error instead of spinning indefinitely.
					const MAX_CONSECUTIVE_FAILURES = 5;
					const poll = async () => {
						if (disposed) return;
						try {
							const startedAt = generation;
							const { entries, cursor: nextCursor } =
								await fetchEntriesSince(cursor);
							// The page reloaded meanwhile and was replayed from the start.
							if (startedAt !== generation) {
								if (!disposed) setTimeout(poll, 250);
								return;
							}
							cursor = nextCursor;
							consecutiveFailures = 0;
							if (entries.length > 0) {
								void panel.webview.postMessage({
									type: "appendSteps",
									entries: entries.map(prepareTaskOutputEntry),
								});
							}
							const current = (await daemon.getSubagent({
								runId: subagentRunId,
							})) as {
								status: string;
								result?: string;
								error?: string;
								updatedAt?: string;
								tokensUsed?: number;
								costUsd?: number;
								modelCalls?: number;
								costApproximate?: boolean;
							};
							latestMeta = {
								status: current.status,
								updatedAt: current.updatedAt,
								tokensUsed: current.tokensUsed,
								costUsd: current.costUsd,
								modelCalls: current.modelCalls,
								costApproximate: current.costApproximate,
							};
							void panel.webview.postMessage({
								type: "meta",
								meta: latestMeta,
							});
							if (terminalStatuses.includes(current.status)) {
								finalMessage = {
									type: "final",
									status: current.status,
									updatedAt: current.updatedAt,
									html: renderTaskOutputFinalHtml(current),
								};
								void panel.webview.postMessage(finalMessage);
								return;
							}
						} catch {
							consecutiveFailures += 1;
							if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
								void panel.webview.postMessage({
									type: "final",
									html: renderTaskOutputFinalHtml({
										error:
											"Lost connection to the HitchQuill daemon. This run's live output can no longer be tracked -- it may have been interrupted by a daemon restart.",
									}),
								});
								return;
							}
						}
						if (!disposed) setTimeout(poll, 1500);
					};
					setTimeout(poll, 1500);
				}
			} catch (error) {
				if (!disposed)
					panel.webview.html = renderTaskOutputHtml({
						title,
						objective: "Could not load sub-agent output.",
						entries: [],
						error: error instanceof Error ? error.message : String(error),
						live: false,
					});
			}
		}),
		command("hitchquill.showMadeForYou", () =>
			MultiChatManager.review?.reveal(),
		),
		command("hitchquill.openChangesTab", (source: unknown, path?: unknown) =>
			changesTabs.show(
				source as ChangesSource,
				typeof path === "string" && path ? path : undefined,
			),
		),
		// The Review panel, on the Changes tab (kept for the panel's own use).
		command("hitchquill.reviewChanges", (path?: unknown) =>
			MultiChatManager.review?.show(
				"changes",
				typeof path === "string" && path ? path : undefined,
			),
		),
		// The Plan tab of the chat in front: its proposed plan, beside Changes.
		command("hitchquill.reviewPlan", () =>
			MultiChatManager.review?.show("plan"),
		),
		// `hqai` in a terminal, like `claude`: a small launcher in ~/.local/bin
		// that runs the CLI bundled in this app (see shellCommand.ts). It is also
		// kept up to date automatically at startup.
		command("hitchquill.installShellCommand", async () => {
			const npm = await removeOldNpmCli();
			for (const root of npm.removed)
				output.info(`hqai command: removed the old npm install ${root}`);
			const result = await installShim({
				cli: bundledCliPath(extensionContext),
			});
			output.info(`hqai command: ${result.status} ${result.path}`);
			if (result.status === "unavailable")
				void vscode.window.showWarningMessage(
					`${result.detail ?? "The hqai command is not available."} Update HitchQuill and try again.`,
				);
			else if (result.status === "foreign")
				void vscode.window.showWarningMessage(
					`${result.detail ?? result.path} No HitchQuill app created it, so it was left alone. Remove it, then run this command again.`,
				);
			else if (result.status === "error")
				void vscode.window.showWarningMessage(
					`Couldn't create the hqai command in ${dirname(result.path)}: ${result.detail ?? "unknown error"}`,
				);
			else
				void vscode.window.showInformationMessage(
					pathAdvice(result) ??
						(result.status === "current"
							? "The hqai command is already set up. Open a new terminal tab and run: hqai"
							: "Installed. Open a new terminal tab and run: hqai"),
				);
		}),
		command("hitchquill.copySupportDetails", () => copySupport()),
		// The same report for one chat: from the chat's own menu, its editor's
		// overflow menu or the navigator, where the problem is being seen.
		command("hitchquill.copyChatSupportDetails", async (context?: unknown) => {
			const row =
				context && typeof context === "object"
					? (context as Record<string, unknown>)
					: {};
			const chatId =
				typeof row.chatId === "string" && row.chatId
					? row.chatId
					: chat.currentChatId();
			await copySupport(chatId);
		}),
		command("hitchquill.restartDaemon", async () => {
			// Every daemon this window uses: its own and one per other
			// repository. A repository daemon outlives an app rebuild, so
			// restarting only the window's own left the rest on old code,
			// old credentials and old settings.
			const working =
				daemon.activeRunCount + (repoWorkspaces?.pool.activeRunCount ?? 0);
			if (working > 0) {
				const choice = await showModalWarning(
					`${working} chat ${working === 1 ? "run is" : "runs are"} working. Restarting the agent daemons stops ${working === 1 ? "it" : "them"}; each chat offers Resume afterwards.`,
					{ modal: true },
					"Restart anyway",
				);
				if (choice !== "Restart anyway")
					return { ok: false, cancelled: true, stopped: 0, summary: "" };
			}
			// A graceful restart takes seconds (runs stop, servers close, chats
			// save), so show that it's happening and say how it went.
			const results = await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: "Restarting HitchQuill agent daemons…",
				},
				async () => {
					const own = daemon.restart().then(
						() => ({
							repo: "this window",
							ok: true as boolean,
							error: undefined as string | undefined,
						}),
						(error: unknown) => ({
							repo: "this window",
							ok: false as boolean,
							error: error instanceof Error ? error.message : String(error),
						}),
					);
					const others = repoWorkspaces?.pool.restartRunning() ?? [];
					return [await own, ...(await others)];
				},
			);
			const failed = results.filter((result) => !result.ok);
			const names = results
				.map((result) => basename(result.repo) || result.repo)
				.join(", ");
			const summary = failed.length
				? `Restarted ${results.length - failed.length} of ${results.length} agent daemons. ${failed
						.map(
							(result) =>
								`${basename(result.repo) || result.repo}: ${(result.error ?? "failed").split("\n")[0]}`,
						)
						.join("; ")}`
				: `Restarted ${results.length} agent daemon${results.length === 1 ? "" : "s"} (${names}).`;
			void (failed.length
				? vscode.window.showWarningMessage(summary)
				: vscode.window.showInformationMessage(summary));
			return {
				ok: failed.length === 0,
				cancelled: false,
				stopped: working,
				summary,
			};
		}),
		command("hitchquill.openTerminal", () => openUserTerminal()),
		command("hitchquill.refreshAgentTerminals", () => terminals.refresh()),
		command("hitchquill.createAgentTerminal", async () => {
			const input = await showInputBox({
				title: "Create agent-owned structured process",
				prompt:
					"Execution still requires an existing scoped grant or constrained sandbox.",
				placeHolder: "command arg1 arg2",
			});
			if (!input?.trim()) return;
			const [executable, ...args] = input.trim().split(/\s+/);
			await daemon.createTerminal({
				command: executable,
				args,
				owner: "agent",
				title: input,
				reuseKey: input,
			});
			await terminals.refresh();
		}),
		command("hitchquill.shareUserTerminal", async () => {
			const terminal = vscode.window.activeTerminal;
			if (!terminal) {
				void vscode.window.showInformationMessage(
					"Focus a terminal before sharing terminal context.",
				);
				return;
			}
			const content = await showInputBox({
				title: `Share context from ${terminal.name}`,
				prompt:
					"Paste only the terminal output the agent may read. Secrets are redacted again by the daemon.",
				placeHolder: "Selected terminal output",
				ignoreFocusOut: true,
			});
			if (content === undefined) return;
			const confirmation = await showModalWarning(
				`Share this pasted snapshot from “${terminal.name}” with HitchQuill agents? Live input and future output remain private.`,
				{ modal: true },
				"Share snapshot",
			);
			if (confirmation !== "Share snapshot") return;
			await daemon.shareTerminal({ title: terminal.name, content });
			await terminals.refresh();
		}),
		command("hitchquill.attachAgentTerminal", (value) =>
			showAgentTerminalSnapshot(daemon, value as AgentTerminal),
		),
		command("hitchquill.restartAgentTerminal", async (value) => {
			await daemon.restartTerminal((value as AgentTerminal).id);
			await terminals.refresh();
		}),
		command("hitchquill.interruptAgentTerminal", async (value) => {
			await daemon.signalTerminal((value as AgentTerminal).id, "SIGINT");
			await terminals.refresh();
		}),
		command("hitchquill.closeAgentTerminal", async (value) => {
			await daemon.closeTerminal((value as AgentTerminal).id);
			await terminals.refresh();
		}),
		command("hitchquill.sendSelectedCommand", async () => {
			const editor = vscode.window.activeTextEditor;
			const selected = editor?.document.getText(editor.selection).trim();
			if (!selected) {
				void vscode.window.showInformationMessage(
					"Select a command in an editor, then run this action again.",
				);
				return;
			}
			await chat.addSelection();
			await chat.focus();
		}),
		command("hitchquill.explainLastFailure", async () => {
			const added = await chat.addTerminal();
			await chat.focus();
			void vscode.window.showInformationMessage(
				added
					? "Terminal metadata attached. Paste or explicitly select relevant output; HitchQuill never scrapes terminal contents."
					: "Open a terminal and explicitly paste the failure into HitchQuill.",
			);
		}),
		command("hitchquill.verifyAffected", async () => {
			const plan = (await daemon.planVerification()) as Parameters<
				TaskTree["showVerification"]
			>[0];
			tasks.showVerification(plan);
			const choice = await vscode.window.showInformationMessage(
				`HitchQuill recommends ${plan.checks?.length ?? 0} affected check(s).`,
				"Run Checks",
			);
			if (choice === "Run Checks") await daemon.runVerification();
		}),
		command("hitchquill.openUrlOrPort", async () => {
			const input = await showInputBox({
				title: "Open URL or local port",
				placeHolder: "https://example.test or 3000",
				validateInput: (value) =>
					safeUrl(value) ? undefined : "Enter an HTTP(S) URL or port 1-65535.",
			});
			const uri = input && safeUrl(input);
			if (!uri) return;
			const choice = await showModalWarning(
				`Open ${uri.toString()} in your browser?`,
				{ modal: true },
				"Open",
			);
			if (choice === "Open") await vscode.env.openExternal(uri);
		}),
		command("hitchquill.addSelection", async () => {
			const added = await chat.addSelection();
			void vscode.window.showInformationMessage(
				added
					? `Selection added to this HitchQuill chat (${chat.contextCount} pinned).`
					: "Select code before adding it to HitchQuill context.",
			);
		}),
		command("hitchquill.addTerminal", async () => {
			const added = await chat.addTerminal();
			void vscode.window.showInformationMessage(
				added
					? "Active terminal metadata added to HitchQuill context."
					: "No active terminal is available.",
			);
		}),
		command("hitchquill.addTests", async () => {
			const count = await chat.addTests();
			void vscode.window.showInformationMessage(
				`${count} test-related diagnostic${count === 1 ? "" : "s"} added to HitchQuill context.`,
			);
		}),
		command("hitchquill.approve", () => chat.respondToApproval(true)),
		command("hitchquill.reject", () => chat.respondToApproval(false)),
		command("hitchquill.previewDiff", () => diffs.preview()),
		command("hitchquill.applyDiff", () => diffs.apply()),
		command("hitchquill.applySelectedEdits", (requestId) =>
			diffs.applySelected(String(requestId ?? "")),
		),
		command("hitchquill.acceptEditHunk", (target) =>
			diffs.decideHunk(
				target as Parameters<DiffManager["decideHunk"]>[0],
				"accepted",
			),
		),
		command("hitchquill.rejectEditHunk", (target) =>
			diffs.decideHunk(
				target as Parameters<DiffManager["decideHunk"]>[0],
				"rejected",
			),
		),
		command("hitchquill.acceptEditFile", (target) =>
			diffs.decideFile(
				target as Parameters<DiffManager["decideFile"]>[0],
				"accepted",
			),
		),
		command("hitchquill.rejectEditFile", (target) =>
			diffs.decideFile(
				target as Parameters<DiffManager["decideFile"]>[0],
				"rejected",
			),
		),
		command("hitchquill.rejectDiff", (id?: unknown) =>
			diffs.reject(typeof id === "string" ? id : undefined),
		),
		command("hitchquill.undoLastAgentEdit", async () => {
			const latest = (await daemon.listCheckpoints()).at(0);
			if (!latest) {
				void vscode.window.showInformationMessage(
					"HitchQuill has no edit checkpoint to restore.",
				);
				return;
			}
			const answer = await showModalWarning(
				`Restore the latest HitchQuill checkpoint for ${latest.paths.length} file(s)? Current versions will be replaced.`,
				{ modal: true },
				"Restore Checkpoint",
			);
			if (answer === "Restore Checkpoint")
				await daemon.restoreCheckpoint(latest.id);
		}),
		command("hitchquill.openSettings", () => openGuidedSettings()),
		command("hitchquill.editMemory", () => openUserMemory()),
		command("hitchquill.openAdvancedSettings", () =>
			vscode.commands.executeCommand(
				"workbench.action.openSettings",
				"@ext:hitchquill-dev.hitchquill",
			),
		),
		command("hitchquill.setupProvider", () =>
			runProviderSetup(extensionContext, daemon),
		),
		command("hitchquill.providerHealth", () => showProviderHealth(daemon)),
		command("hitchquill.exportConfiguration", () => exportConfiguration()),
		command("hitchquill.importConfiguration", () => importConfiguration()),
		command("hitchquill.inspectProviderDataBoundary", showProviderBoundary),
		command("hitchquill.manageHarnesses", () =>
			manageHarnesses(daemon, output),
		),
		command("hitchquill.configureOpenCode", () =>
			configureOpenCode(daemon, output),
		),
		command("hitchquill.enableLocalMode", async () => {
			const provider = vscode.workspace.getConfiguration("hitchquill.provider");
			await provider.update(
				"kind",
				"local",
				vscode.ConfigurationTarget.Workspace,
			);
			await provider.update(
				"allowExternal",
				false,
				vscode.ConfigurationTarget.Workspace,
			);
			await daemon.restart();
			void vscode.window.showInformationMessage(
				"Local Mode enabled. HitchQuill uses the configured loopback model server and requires no HitchQuill Code account.",
			);
		}),
		command("hitchquill.configureLocalProvider", async () => {
			const presets = [
				{
					label: "Ollama",
					server: "ollama",
					endpoint: "http://127.0.0.1:11434/v1",
				},
				{
					label: "LM Studio",
					server: "lm-studio",
					endpoint: "http://127.0.0.1:1234/v1",
				},
				{
					label: "vLLM",
					server: "vllm",
					endpoint: "http://127.0.0.1:8000/v1",
				},
				{
					label: "llama.cpp",
					server: "llama-cpp",
					endpoint: "http://127.0.0.1:8080/v1",
				},
				{
					label: "Generic OpenAI-compatible server",
					server: "openai-compatible",
					endpoint: "http://127.0.0.1:8000/v1",
				},
			] as const;
			const preset = await showQuickPick(
				presets.map((item) => ({
					label: item.label,
					description: item.endpoint,
					item,
				})),
				{ title: "Choose a local model server" },
			);
			if (!preset) return;
			const endpoint = await showInputBox({
				title: `${preset.item.label} OpenAI-compatible endpoint`,
				value: preset.item.endpoint,
				prompt:
					"HitchQuill only connects to the server; it never downloads model weights.",
				validateInput: (value) => {
					try {
						const parsed = new URL(value);
						return /^https?:$/.test(parsed.protocol)
							? undefined
							: "Use an HTTP or HTTPS URL.";
					} catch {
						return "Enter a valid URL.";
					}
				},
			});
			if (!endpoint) return;
			const hostname = new URL(endpoint).hostname
				.replace(/^\[|\]$/g, "")
				.toLowerCase();
			const loopback = ["localhost", "127.0.0.1", "::1"].includes(hostname);
			if (!loopback) {
				const choice = await showModalWarning(
					`External model endpoint ${hostname} can receive source code, prompts, and tool results. Only continue if the server and network are trusted.`,
					{ modal: true },
					"Allow External Endpoint",
				);
				if (choice !== "Allow External Endpoint") return;
			}
			const provider = vscode.workspace.getConfiguration("hitchquill.provider");
			await provider.update(
				"kind",
				"local",
				vscode.ConfigurationTarget.Workspace,
			);
			await provider.update(
				"localServer",
				preset.item.server,
				vscode.ConfigurationTarget.Workspace,
			);
			await provider.update(
				"baseUrl",
				endpoint.replace(/\/+$/, ""),
				vscode.ConfigurationTarget.Workspace,
			);
			await provider.update(
				"allowExternal",
				!loopback,
				vscode.ConfigurationTarget.Workspace,
			);
			await daemon.restart();
			const result = await daemon.testProvider();
			result.diagnostics.forEach((diagnostic) => {
				output.appendLine(`Provider diagnostic: ${diagnostic}`);
			});
			if (!result.ok) {
				throw new Error(
					`${result.message}${result.diagnostics[0] ? ` — ${result.diagnostics[0]}` : ""}`,
				);
			}
			const selection = await vscode.window.showInformationMessage(
				providerTestSummary(result),
				"Select Model",
			);
			if (selection === "Select Model") {
				await vscode.commands.executeCommand("hitchquill.selectModel");
			}
		}),
		command("hitchquill.setApiKey", async () => {
			const apiKey = await showInputBox({
				title: "HitchQuill provider API key or Databricks PAT",
				password: true,
				ignoreFocusOut: true,
				prompt: "Stored securely in the operating-system credential store.",
			});
			if (apiKey !== undefined) {
				await daemon.setCredential(CredentialKey.providerApiKey, apiKey);
				await repoWorkspaces?.pool.restartRunning();
			}
		}),
		command("hitchquill.setOAuthClientSecret", async () => {
			const secret = await showInputBox({
				title: "Databricks OAuth M2M client secret",
				password: true,
				ignoreFocusOut: true,
				prompt: "Stored securely in the operating-system credential store.",
			});
			if (secret !== undefined) {
				await daemon.setCredential(CredentialKey.oauthClientSecret, secret);
				await repoWorkspaces?.pool.restartRunning();
			}
		}),
		command("hitchquill.signInWithDatabricks", async () => {
			// Signed in, but the chat's selected model is not served: still a
			// sign-in (chat models, rates and usage work), so say so instead of
			// reporting the sign-in itself as failed.
			let modelIssue: string | undefined;
			await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: "Sign in with Databricks",
					cancellable: false,
				},
				async () => {
					await databricksSignIn.authenticateWithDatabricks(daemon);
					// The auth-mode setting schedules a debounced restart, but authentication
					// must await one restart with the freshly stored token and verify
					// the provider before claiming success. Otherwise the notification
					// can arrive while every chat/model view remains disconnected.
					configurationRestart.cancel();
					await daemon.restart();
					const result = await withProviderTestTimeout(() =>
						daemon.getProviderCapabilities(true, configuredChatModel()),
					);
					if (result.models.length === 0)
						throw new Error(
							result.issues[0]?.message ??
								"Databricks signed in, but no models are available.",
						);
					if (result.health !== "healthy" && result.health !== "degraded")
						modelIssue =
							result.issues[0]?.message ?? "The selected model is unavailable.";
				},
			);
			databricksSignedIn();
			languageModels.refresh();
			chat.modelsChanged();
			repoWorkspaces.modelsChanged();
			// Price the runs that went unpriced while the sign-in was dead.
			void usage.refresh(true);
			if (modelIssue)
				void vscode.window.showWarningMessage(
					`Signed in with Databricks. ${modelIssue} Pick another model in the chat.`,
				);
			else
				void vscode.window.showInformationMessage(
					"Signed in with Databricks. HitchQuill will refresh this automatically.",
				);
		}),
		command("hitchquill.testProvider", async () => {
			await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: "Testing HitchQuill provider connection",
				},
				async () => {
					const result = await withProviderTestTimeout(async () => {
						// A provider check is read-only. Restarting the shared daemon here
						// interrupts active runs and can strand this command in reconnect.
						await daemon.start();
						return daemon.getProviderCapabilities(true, configuredChatModel());
					});
					result.issues.forEach((issue) => {
						output.appendLine(`Provider diagnostic: ${issue.message}`);
					});
					if (result.health !== "healthy" && result.health !== "degraded")
						throw new Error(
							result.issues[0]?.message ??
								"The selected HitchQuill provider/model is unavailable.",
						);
					void vscode.window.showInformationMessage(
						providerTestSummary({
							message: "HitchQuill provider is connected.",
							health: result.health,
							modelCount: result.models.length,
							selectedModel: result.selectedModel,
							capabilities: result.capabilities,
						}),
					);
				},
			);
		}),
		command("hitchquill.selectModel", async () => {
			let models: Awaited<ReturnType<typeof daemon.listModels>>;
			try {
				models = await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: "Discovering HitchQuill models",
					},
					() => daemon.listModels(),
				);
			} catch (error) {
				void vscode.window.showErrorMessage(
					`Failed to discover HitchQuill models: ${(error as Error).message}`,
				);
				return;
			}
			const compatibleModels = models.filter(
				(model) =>
					model.supportsChat !== false &&
					model.supportsStreaming !== false &&
					model.supportsTools !== false &&
					!model.state?.match(
						/not.?ready|offline|failed|stopped|deleted|unavailable/i,
					),
			);
			if (compatibleModels.length === 0) {
				void vscode.window.showErrorMessage(
					"No discovered model supports HitchQuill chat, streaming, and agent tools. Check provider diagnostics or choose another provider.",
				);
				return;
			}
			const autoLabel = "Auto (route by task and language)";
			const auto = autoModelSelectionEnabled();
			const selected = await showQuickPick(
				[
					{
						label: autoLabel,
						description: auto ? "Current" : undefined,
						detail:
							"Picks a model per turn from hitchquill.autoModel.preferences (weighted by task category and language) instead of one fixed model.",
						model: undefined as { id: string } | undefined,
					},
					...compatibleModels.map((model) => ({
						label: modelLabel(model),
						description: [
							model.id,
							!auto && model.id === configuredChatModel()
								? "Current"
								: undefined,
						]
							.filter(Boolean)
							.join(" · "),
						detail: [
							model.ownedBy,
							model.supportsStreaming === false ? "no streaming" : undefined,
							model.supportsTools === false ? "no tools" : undefined,
						]
							.filter(Boolean)
							.join(" · "),
						model: model as { id: string } | undefined,
					})),
				],
				{
					title: "Select the HitchQuill chat model",
					matchOnDescription: true,
					matchOnDetail: true,
				},
			);
			if (!selected) return;
			if (selected.label === autoLabel) {
				await vscode.workspace
					.getConfiguration("hitchquill")
					.update(
						"modelSelection",
						"auto",
						vscode.ConfigurationTarget.Workspace,
					);
				void vscode.window.showInformationMessage(
					"HitchQuill will now auto-select a model per turn.",
				);
				return;
			}
			await vscode.workspace
				.getConfiguration("hitchquill")
				.update(
					"model",
					selected.model?.id,
					vscode.ConfigurationTarget.Workspace,
				);
			await vscode.workspace
				.getConfiguration("hitchquill")
				.update(
					"modelSelection",
					"manual",
					vscode.ConfigurationTarget.Workspace,
				);
			void vscode.window.showInformationMessage(
				`HitchQuill model set to ${selected.model?.id}.`,
			);
		}),
		command("hitchquill.selectSubagentModel", () => {
			const repoRoot = repoWorkspaces?.lastActiveRepoRoot;
			const modelSource =
				repoRoot && repoWorkspaces?.pool.has(repoRoot)
					? repoWorkspaces.pool.get(repoRoot)
					: daemon;
			return selectSubagentModel(modelSource);
		}),
		command("hitchquill.configureSubagentModelWeights", () =>
			configureSubagentModelWeights(),
		),
		command("hitchquill.inspectCommandPolicy", async () => {
			const policy = await daemon.getCommandPolicy();
			const title = `Command policy: ${policy.mode} · sandbox ${policy.sandbox.available ? policy.sandbox.id : "unavailable"}`;
			if (!policy.grants.length) {
				void vscode.window.showInformationMessage(
					`${title}. No workspace command grants.`,
				);
				return;
			}
			// Tick the grants to take back, then Done: one or several at once.
			const selected = await showQuickPick(
				policy.grants.map((grant) => ({
					label: grant.commandPattern,
					description: grant.effects.join(", "),
					detail: `${grant.source ?? "all sources"} · ${grant.expiresAt ?? "no expiry"}`,
					grant,
				})),
				{
					title,
					placeHolder: "Tick the grants to revoke",
					canPickMany: true,
				},
			);
			if (!selected?.length) return;
			const confirm = await showModalWarning(
				selected.length === 1
					? `Revoke command grant “${selected[0].grant.commandPattern}”?`
					: `Revoke ${selected.length} command grants?`,
				{
					modal: true,
					...(selected.length > 1
						? {
								detail: selected
									.map((item) => item.grant.commandPattern)
									.join("\n"),
							}
						: {}),
				},
				"Revoke",
			);
			if (confirm !== "Revoke") return;
			for (const item of selected)
				await daemon.revokeCommandGrant(item.grant.id);
		}),
		command("hitchquill.unattendedStatus", async () => {
			const status = (await daemon.getUnattendedPowerStatus()) as {
				assertionActive?: boolean;
				eligibleRunCount?: number;
				platform?: string;
				limitation?: string;
				warnings?: string[];
			};
			const runs = status.eligibleRunCount ?? 0;
			const detail = status.assertionActive
				? [
						`HitchQuill is keeping this Mac awake for ${runs} ${runs === 1 ? "run" : "runs"}. The lock screen and sign-in still work.`,
						...(status.warnings ?? []),
					].join(" ")
				: [
						"HitchQuill isn't keeping this Mac awake.",
						"Turn it on from a chat's model menu: Keep awake while a run works.",
						status.limitation,
						...(status.warnings ?? []),
					]
						.filter(Boolean)
						.join(" ");
			const action = status.assertionActive ? "Stop Keeping Awake" : undefined;
			const choice = action
				? await vscode.window.showWarningMessage(detail, action)
				: await vscode.window.showInformationMessage(detail);
			if (choice === action) {
				await daemon.stopUnattendedPower();
				await refreshUnattendedStatus();
			}
		}),
		command("hitchquill.stopUnattended", async () => {
			await daemon.stopUnattendedPower();
			await refreshUnattendedStatus();
		}),
	);
	// The editor restores serialized chat webviews itself. Reopening every
	// draft marked "open" here races lazy tab deserialization and creates
	// duplicate tabs on each launch, sometimes repeatedly across launches.
	setTimeout(() => void chat.pruneDuplicateRestoredTabs(), 1000);
	// The full-tab Chat Navigator is retired (the Chats sidebar is the
	// navigator); close a tab of it restored from an older session.
	chat.closeRetiredNavigatorTabs();
	setTimeout(() => chat.closeRetiredNavigatorTabs(), 1000);
	updates.start();
	void keepHitchQuillCommandCurrent(extensionContext, output);

	void vscode.commands.executeCommand(
		"setContext",
		"hitchquill.hasTasks",
		false,
	);
	// No server: commands that only work with one stay out of the palette.
	void vscode.commands.executeCommand(
		"setContext",
		"hitchquill.serverConfigured",
		serverConfigured(),
	);
	void approvals.refresh().catch(() => undefined);
	void vscode.commands.executeCommand(
		"setContext",
		"hitchquill.running",
		false,
	);
	void vscode.commands.executeCommand(
		"setContext",
		"hitchquill.hasPendingEdits",
		false,
	);
	void vscode.commands.executeCommand(
		"setContext",
		"hitchquill.agentPane.focused",
		false,
	);
	void vscode.commands.executeCommand(
		"setContext",
		"hitchquill.agentPane.visible",
		false,
	);
	void vscode.commands.executeCommand("setContext", "chatSetupHidden", true);
	void vscode.commands.executeCommand(
		"setContext",
		"chatSetupDisabledInWorkspace",
		true,
	);
	setTimeout(
		() =>
			void vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar"),
		0,
	);
	if (
		hasPrimaryWorkspaceFolder() &&
		vscode.workspace
			.getConfiguration("hitchquill.daemon")
			.get("autoStart", true)
	) {
		// Starting this single top-level `daemon` here pins its subprocess's
		// cwd to `vscode.workspace.workspaceFolders?.[0]` (see
		// `rpc.ts`'s `VsCodeDaemonTransport.start`), falling back to the
		// user's home directory when that's empty -- which it always is in
		// the Agents window (no primary repo). Starting it unconditionally
		// used to spawn a daemon subprocess rooted at the user's home
		// directory instead of any real repo, silently reading/writing a
		// `~/.hitchquill` store that has nothing to do with any of the repos
		// the Agents window actually shows sessions for -- and, being a
		// live daemon connection nothing else ever queries in that window,
		// it just sat there uselessly while masking the real per-repo
		// connections `RepoWorkspaceRegistry`'s pool actually uses.
		// It waits for the organisation's defaults (the Databricks host): started
		// before them, a new user's first daemon had no provider to reach, failed
		// with "fetch failed", warned about it, and was restarted a second later.
		void defaultsApplied
			.then(() => daemon.start())
			.then(() => Promise.all([sessions.refresh(), terminals.refresh()]))
			.then(refreshUnattendedStatus)
			.catch((error) => {
				output.appendLine(String(error));
				// The readiness listener above owns the single actionable startup
				// notification. Keeping this catch output-only prevents a second,
				// contradictory "could not start" banner.
			});
	}
	if (!extensionContext.globalState.get("hitchquill.welcomeShown")) {
		void extensionContext.globalState.update("hitchquill.welcomeShown", true);
		setTimeout(() => {
			void vscode.commands.executeCommand(
				"workbench.view.extension.hitchquill",
			);
		}, 250);
	}
	if (
		hasPrimaryWorkspaceFolder() &&
		!extensionContext.globalState.get("hitchquill.providerSetup.v1") &&
		process.env.HITCHQUILL_SKIP_DEFAULT_CONFIG !== "1"
	) {
		setTimeout(
			() =>
				// Asked once the sign-in is dealt with and the defaults are in, and
				// only if there is still no provider then.
				void Promise.all([waitForLoginGate(), defaultsApplied]).then(() => {
					if (
						extensionContext.globalState.get("hitchquill.providerSetup.v1") ||
						configuredProviderAlreadyPresent()
					)
						return;
					return vscode.commands.executeCommand("hitchquill.setupProvider");
				}),
			600,
		);
	}
}

/** ~/.hitchquill/mcp.json, or under HITCHQUILL_STATE_HOME when that relocates the
 * HitchQuill home (as the daemon's state root does), so isolated profiles such as
 * the packaged smoke test never pick up a developer's real MCP servers. */
function globalMcpConfigPath(): string {
	return join(
		process.env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"mcp.json",
	);
}

function configuredProviderAlreadyPresent(): boolean {
	const provider = vscode.workspace.getConfiguration("hitchquill.provider");
	const kind = provider.get<string>("kind", "").trim();
	if (kind === "databricks") {
		return provider.get<string>("databricksHost", "").trim().length > 0;
	}
	if (kind === "openai-compatible") {
		return provider.get<string>("baseUrl", "").trim().length > 0;
	}
	// Local mode is intentionally explicit: merely having its schema default
	// must not suppress first-run setup on a stock installation.
	return (
		kind === "local" &&
		provider.inspect<string>("kind")?.globalValue === "local"
	);
}

async function secureWriteRecoveryKey(
	path: string,
	content: string,
): Promise<void> {
	const temporary = join(
		dirname(path),
		`.hitchquill-recovery-${randomUUID()}.tmp`,
	);
	let file: Awaited<ReturnType<typeof open>> | undefined;
	try {
		file = await open(temporary, "wx", 0o600);
		await file.writeFile(content, "utf8");
		await file.sync();
		await file.close();
		file = undefined;
		await chmod(temporary, 0o600);
		await rename(temporary, path);
		await chmod(path, 0o600);
	} catch (error) {
		await file?.close().catch(() => undefined);
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

type OpenCodeCapabilityProfile = {
	available: boolean;
	version?: string;
	message?: string;
	providers: Array<{ id: string; name: string; connected: boolean }>;
	models: Array<{
		id: string;
		name: string;
		providerId: string;
		reasoning: boolean;
		tools: boolean;
		attachments: boolean;
		variants: string[];
	}>;
	agents: Array<{
		id: string;
		description?: string;
		mode: "subagent" | "primary" | "all";
	}>;
	tools: Array<{ id: string; available: false; reason: string }>;
	mcp: Array<{ id: string; status: string; message?: string }>;
	features: {
		streaming: boolean;
		interrupt: boolean;
		sessionHistory: boolean;
		compaction: boolean;
		reasoningVariants: boolean;
		checkpoints: boolean;
		directTools: boolean;
	};
};

async function configureOpenCode(
	daemon: DaemonClient,
	output: vscode.OutputChannel,
): Promise<void> {
	const profile = (await vscode.window.withProgress(
		{
			location: vscode.ProgressLocation.Notification,
			title: "Discovering OpenCode capabilities",
		},
		() => daemon.getHarnessCapabilities("opencode"),
	)) as OpenCodeCapabilityProfile;
	if (!profile.available) {
		const choice = await vscode.window.showWarningMessage(
			`OpenCode is unavailable: ${profile.message ?? "the installed version could not be started"}. Unscoped runs fall back to HitchQuill Native; explicit OpenCode selections fail closed.`,
			"Configure Executable",
			"Select HitchQuill Native",
		);
		if (choice === "Configure Executable") {
			await vscode.commands.executeCommand(
				"workbench.action.openSettings",
				"hitchquill.opencode.command",
			);
		} else if (choice === "Select HitchQuill Native") {
			await vscode.workspace
				.getConfiguration("hitchquill.harness")
				.update("default", "native", vscode.ConfigurationTarget.Global);
		}
		return;
	}
	const action = await showQuickPick(
		[
			{
				label: "$(server) Select provider and model",
				action: "model" as const,
				detail: `${profile.models.length} model(s) discovered from OpenCode`,
			},
			{
				label: "$(organization) Select primary agent",
				action: "agent" as const,
				detail: `${profile.agents.filter((agent) => agent.mode !== "subagent").length} primary/all agent(s)`,
			},
			{
				label: "$(lightbulb) Select reasoning effort",
				action: "variant" as const,
				detail: "Provider- and model-dependent OpenCode variant",
			},
			{
				label: "$(shield) Inspect negotiated capabilities",
				action: "inspect" as const,
				detail:
					"Tools remain unavailable until HitchQuill can broker their effects",
			},
			{
				label: "$(discard) Reset OpenCode overrides",
				action: "reset" as const,
			},
		],
		{
			title: `OpenCode ${profile.version ?? ""}`.trim(),
			placeHolder: "Choose a capability to configure",
		},
	);
	if (!action) return;
	const configuration = vscode.workspace.getConfiguration(
		"hitchquill.opencode",
	);
	if (action.action === "model") {
		const providers = new Map(
			profile.providers.map((provider) => [provider.id, provider]),
		);
		const selected = await showQuickPick(
			profile.models.map((model) => {
				const provider = providers.get(model.providerId);
				const available = provider?.connected === true;
				return {
					label: `${available ? "$(check)" : "$(warning)"} ${model.name}`,
					description: model.id,
					detail: [
						available
							? `Connected provider: ${provider?.name ?? model.providerId}`
							: `Unavailable provider: ${provider?.name ?? model.providerId}`,
						model.reasoning ? "reasoning" : undefined,
						model.attachments ? "attachments" : undefined,
						model.tools
							? "tools supported by OpenCode but disabled at HitchQuill boundary"
							: "no tool calling",
					]
						.filter(Boolean)
						.join(" · "),
					model,
					available,
				};
			}),
			{
				title: "Select an OpenCode model",
				matchOnDescription: true,
				matchOnDetail: true,
			},
		);
		if (!selected) return;
		if (!selected.available) {
			void vscode.window.showWarningMessage(
				`${selected.model.id} is not connected in OpenCode. Configure its provider in OpenCode, then run capability discovery again.`,
			);
			return;
		}
		await configuration.update(
			"model",
			selected.model.id,
			vscode.ConfigurationTarget.Workspace,
		);
		if (
			configuration.get<string>("variant", "") &&
			!selected.model.variants.includes(
				configuration.get<string>("variant", ""),
			)
		) {
			await configuration.update(
				"variant",
				"",
				vscode.ConfigurationTarget.Workspace,
			);
		}
	} else if (action.action === "agent") {
		const selected = await showQuickPick(
			profile.agents
				.filter((agent) => agent.mode !== "subagent")
				.map((agent) => ({
					label: agent.id,
					description: agent.mode,
					detail: agent.description,
					agent,
				})),
			{ title: "Select an OpenCode primary agent" },
		);
		if (!selected) return;
		await configuration.update(
			"agent",
			selected.agent.id,
			vscode.ConfigurationTarget.Workspace,
		);
	} else if (action.action === "variant") {
		const modelId = configuration.get<string>("model", "");
		const model = profile.models.find((candidate) => candidate.id === modelId);
		if (!model) {
			void vscode.window.showWarningMessage(
				"Select a discovered OpenCode model before choosing reasoning effort.",
			);
			return;
		}
		if (!model.reasoning || model.variants.length === 0) {
			void vscode.window.showInformationMessage(
				`${model.id} does not report selectable reasoning variants. The provider default remains active.`,
			);
			return;
		}
		const variant = await showQuickPick(
			[
				{ label: "Provider default", value: "" },
				...model.variants.map((value) => ({ label: value, value })),
			],
			{ title: `Reasoning effort for ${model.name}` },
		);
		if (!variant) return;
		await configuration.update(
			"variant",
			variant.value,
			vscode.ConfigurationTarget.Workspace,
		);
	} else if (action.action === "reset") {
		await Promise.all(
			["model", "agent", "variant"].map((key) =>
				configuration.update(
					key,
					undefined,
					vscode.ConfigurationTarget.Workspace,
				),
			),
		);
	} else {
		const unavailableTools = profile.tools.map((tool) => tool.id).join(", ");
		const mcp = profile.mcp
			.map((server) => `${server.id}: ${server.status}`)
			.join(", ");
		output.appendLine(
			[
				`OpenCode ${profile.version ?? "unknown"}`,
				`Streaming: ${profile.features.streaming}`,
				`Interrupt: ${profile.features.interrupt}`,
				`History: ${profile.features.sessionHistory}`,
				`Compaction: ${profile.features.compaction}`,
				`Checkpoints: unavailable in this HitchQuill slice`,
				`Direct tools: unavailable (broker integration required)`,
				`OpenCode tools discovered: ${unavailableTools || "none"}`,
				`MCP status (read-only): ${mcp || "none"}`,
			].join("\n"),
		);
		output.show();
	}
}

async function manageHarnesses(
	daemon: DaemonClient,
	output: vscode.OutputChannel,
): Promise<void> {
	const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (!workspace) {
		void vscode.window.showErrorMessage(
			"Open a local workspace before managing harnesses.",
		);
		return;
	}
	const scopes = { workspace };
	const harnesses = await daemon.listHarnesses(scopes);
	const picked = await showQuickPick(
		[
			{
				label: "$(cloud-download) Import harness registration…",
				action: "import" as const,
			},
			...harnesses.map((harness) => ({
				label: `${harness.selected ? "$(check) " : ""}${harness.manifest.name}`,
				description: `${harness.manifest.id} ${harness.manifest.version}`,
				detail: `${harness.manifest.trust} · ${harness.manifest.transport.type} · ${harness.manifest.brokeredTools.join(", ") || "no tools"}`,
				action: "manage" as const,
				harness,
			})),
		],
		{ title: "HitchQuill harness catalog", matchOnDescription: true },
	);
	if (!picked) return;
	if (picked.action === "import") {
		const selected = await vscode.window.showOpenDialog({
			title: "Import HitchQuill harness registration",
			canSelectMany: false,
			filters: { JSON: ["json"] },
		});
		if (!selected?.[0]) return;
		const parsed = JSON.parse(
			new TextDecoder().decode(await vscode.workspace.fs.readFile(selected[0])),
		) as Record<string, unknown>;
		const registration =
			parsed.registration && parsed.scope
				? parsed
				: { scope: "workspace", scopeId: workspace, registration: parsed };
		const inner = registration.registration as {
			manifest?: {
				name?: string;
				trust?: string;
				capabilities?: string[];
				brokeredTools?: string[];
			};
			trustConfirmedAt?: string;
		};
		if (inner.manifest?.trust === "user-local-unverified") {
			const trust = await showModalWarning(
				`${inner.manifest.name ?? "This harness"} is unverified local code. It requests capabilities [${inner.manifest.capabilities?.join(", ") ?? ""}] and brokered tools [${inner.manifest.brokeredTools?.join(", ") ?? ""}]. Trust and install it?`,
				{ modal: true },
				"Trust and Install",
			);
			if (trust !== "Trust and Install") return;
			inner.trustConfirmedAt = new Date().toISOString();
		}
		await daemon.registerHarness(
			registration as Parameters<DaemonClient["registerHarness"]>[0],
		);
		void vscode.window.showInformationMessage(
			"Harness imported but not selected.",
		);
		return;
	}
	const harness = picked.harness;
	const action = await showQuickPick(
		[
			"Inspect trust and capabilities",
			...(harness.manifest.id === "opencode"
				? ["Configure OpenCode capabilities"]
				: []),
			"Run conformance test",
			...(harness.selected ? [] : ["Select for workspace"]),
			"Select for chat…",
			"Copy redacted diagnostics",
			...(["native", "opencode"].includes(harness.manifest.id)
				? []
				: ["Remove"]),
		],
		{ title: harness.manifest.name },
	);
	if (!action) return;
	if (action === "Inspect trust and capabilities") {
		output.appendLine(JSON.stringify(harness, null, 2));
		output.show(true);
	} else if (action === "Configure OpenCode capabilities") {
		await configureOpenCode(daemon, output);
	} else if (action === "Run conformance test") {
		const result = await daemon.testHarness(harness.manifest.id, scopes);
		output.appendLine(JSON.stringify(result, null, 2));
		output.show(true);
		void vscode.window.showInformationMessage(
			`Harness test ${JSON.stringify(result).includes('"ok":true') ? "passed" : "completed with failures"}. See HitchQuill output.`,
		);
	} else if (action === "Select for workspace") {
		await daemon.selectHarness({
			scope: "workspace",
			scopeId: workspace,
			harnessId: harness.manifest.id,
		});
		void vscode.window.showWarningMessage(
			"New runs will use this harness. Existing active runs are unchanged.",
		);
	} else if (action === "Select for chat…") {
		const chatId = await showInputBox({
			title: `Select ${harness.manifest.name} for a chat`,
			prompt:
				"Enter the HitchQuill chat/session ID. Selection is rejected if that chat has an active run.",
			validateInput: (value) =>
				value.trim() ? undefined : "Chat ID is required",
		});
		if (!chatId) return;
		await daemon.selectHarness({
			scope: "chat",
			scopeId: chatId.trim(),
			harnessId: harness.manifest.id,
		});
		void vscode.window.showInformationMessage(
			`${harness.manifest.name} selected for chat ${chatId.trim()}.`,
		);
	} else if (action === "Copy redacted diagnostics") {
		const result = await daemon.testHarness(harness.manifest.id, scopes);
		const diagnostics = {
			harness: {
				id: harness.manifest.id,
				version: harness.manifest.version,
				transport: harness.manifest.transport.type,
				trust: harness.manifest.trust,
				capabilities: harness.manifest.capabilities,
				brokeredTools: harness.manifest.brokeredTools,
			},
			health: result,
		};
		await vscode.env.clipboard.writeText(JSON.stringify(diagnostics, null, 2));
		output.appendLine(JSON.stringify(diagnostics, null, 2));
		void vscode.window.showInformationMessage(
			"Redacted harness diagnostics copied. Credentials and chat content were omitted.",
		);
	} else if (action === "Remove") {
		const confirm = await showModalWarning(
			`Remove ${harness.manifest.name}?`,
			{ modal: true },
			"Remove",
		);
		if (confirm === "Remove") {
			await daemon.removeHarness({
				scope: "workspace",
				scopeId: workspace,
				harnessId: harness.manifest.id,
			});
		}
	}
}

function bundledCliPath(context: vscode.ExtensionContext): string {
	// The launcher scripts/bundle-cli.mjs writes. (It named `cli/hitchquill`
	// before, which is not there, so the command was never kept current.)
	return vscode.Uri.joinPath(context.extensionUri, "cli", "hqai").fsPath;
}

/** The launcher inside a packaged app, as opposed to a development checkout. */
const INSTALLED_APP_CLI =
	/[\\/]Resources[\\/]app[\\/]extensions[\\/]hitchquill[\\/]cli[\\/]hqai$/;
const SHELL_COMMAND_NOTICE = "hitchquill.shellCommand.noticeShown";

/**
 * Makes the `hqai` command run the CLI bundled in this installed app: at
 * every start, so it is right on first launch and after an in-app update moved
 * or replaced the app. Only for an installed app (a development build must not
 * point the command at a checkout). Never blocks; says something once when the
 * person has to act (the folder is not on PATH, an older hitchquill comes first).
 */
async function keepHitchQuillCommandCurrent(
	context: vscode.ExtensionContext,
	output: vscode.LogOutputChannel,
): Promise<void> {
	try {
		const cli = bundledCliPath(context);
		if (!INSTALLED_APP_CLI.test(cli)) return;
		// The packaged-app smoke test runs a throwaway copy of the app from a CI
		// build folder, with the real HOME. It must not point the person's command
		// at a folder that is deleted after the job.
		if (process.env.HITCHQUILL_SMOKE_PROVIDER) return;
		// An old `npm install -g @hitchquill/cli` comes first on PATH and never follows
		// app updates; remove it before the launcher is checked against PATH.
		const npm = await removeOldNpmCli();
		for (const root of npm.removed)
			output.info(`hqai command: removed the old npm install ${root}`);
		for (const failure of npm.failed)
			output.warn(
				`hqai command: could not remove the old npm install ${failure.root}: ${failure.reason}`,
			);
		const result = await installShim({ cli });
		output.info(`hqai command: ${result.status} ${result.path}`);
		if (result.status === "foreign")
			output.warn(
				`hqai command: ${result.detail ?? result.path} No HitchQuill app created it, so it was left alone.`,
			);
		const advice = pathAdvice(result);
		if (
			!advice ||
			context.globalState.get<string>(SHELL_COMMAND_NOTICE) === advice
		)
			return;
		await context.globalState.update(SHELL_COMMAND_NOTICE, advice);
		void vscode.window.showInformationMessage(advice);
	} catch (error) {
		output.warn(
			`hqai command: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** Each command's title from the manifest, for messages about it. */
const commandTitles = new Map<string, string>();

function readCommandTitles(manifest: unknown): void {
	const list = (
		manifest as {
			contributes?: {
				commands?: Array<{ command?: unknown; title?: unknown }>;
			};
		}
	)?.contributes?.commands;
	for (const entry of list ?? [])
		if (typeof entry.command === "string" && typeof entry.title === "string")
			commandTitles.set(entry.command, entry.title);
}

function command(
	id: string,
	callback: (...args: unknown[]) => unknown,
): vscode.Disposable {
	return vscode.commands.registerCommand(id, async (...args: unknown[]) => {
		try {
			return await callback(...args);
		} catch (error) {
			// A command invoked from a webview button click (as opposed to
			// the command palette) has no other way to surface a thrown
			// error to the user at all -- the editor doesn't show one on its
			// own, so a failure here previously just looked like the button
			// silently doing nothing, with no way to tell a real error from
			// "the daemon returned nothing to show."
			// Named as the person knows it ("Sign in with Databricks"), never by its id.
			void vscode.window.showErrorMessage(
				`${commandTitles.get(id) ?? "That"} didn't work: ${error instanceof Error ? error.message : String(error)}`,
			);
			throw error;
		}
	});
}

function asSessionNode(value: unknown): SessionNode | undefined {
	if (
		typeof value === "object" &&
		value !== null &&
		"session" in value &&
		"children" in value
	) {
		return value as SessionNode;
	}
	return undefined;
}

function asChatFolderNode(value: unknown): ChatFolderNode | undefined {
	if (
		typeof value === "object" &&
		value !== null &&
		"folder" in value &&
		"children" in value
	) {
		return value as ChatFolderNode;
	}
	return undefined;
}

async function withProviderTestTimeout<T>(work: () => Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error(
								"HitchQuill provider check timed out after 30 seconds. The daemon may still be reconnecting; open HitchQuill diagnostics before retrying.",
							),
						),
					30_000,
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function providerTestSummary(result: {
	message: string;
	modelCount?: number;
	selectedModel?: string;
	health?: string;
	capabilities?: {
		chat: boolean;
		streaming: boolean;
		tools: boolean;
		imageInput?: boolean;
		reasoningEffort?: boolean;
	};
}): string {
	const capabilities = result.capabilities
		? `chat ${result.capabilities.chat ? "yes" : "no"}, streaming ${result.capabilities.streaming ? "yes" : "no"}, tools ${result.capabilities.tools ? "yes" : "no"}, images ${result.capabilities.imageInput ? "yes" : "no"}, reasoning ${result.capabilities.reasoningEffort ? "yes" : "no"}`
		: undefined;
	return [
		result.message,
		result.health ? `health ${result.health}` : undefined,
		result.modelCount === undefined
			? undefined
			: `${result.modelCount} model(s)`,
		result.selectedModel ? `probed ${result.selectedModel}` : undefined,
		capabilities,
	]
		.filter(Boolean)
		.join(" · ");
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

type TaskOutputEntry = {
	kind: "progress" | "thinking" | "evidence";
	message: string;
};

// Progress messages are "Running <describeSubagentTool() output>" /
// "Finished <same>::<result>" (see the daemon's subagent executor) --
// describeSubagentTool() itself produces things like "run: git status
// --short --branch" or "readFile: packages/foo/bar.ts", which is precise
// but reads as raw internals, not the short "Ran git" / "Read bar.ts" a
// human actually wants to scan a list of. Turn the description into that
// short verb phrase instead of showing it (or a same-length prefix of a
// giant one-liner) verbatim. Falls back to the description unchanged for
// anything it doesn't recognize (an unknown tool, a malformed message) --
// worse than a clean label, never worse than what showed before this.
function verbPhraseForStep(description: string, inProgress: boolean): string {
	const run = description.match(/^run: (\S+)/);
	if (run) return `${inProgress ? "Running" : "Ran"} ${run[1]}`;
	const read = description.match(/^readFile: (.+)$/s);
	if (read) return `${inProgress ? "Reading" : "Read"} ${read[1]}`;
	const write = description.match(/^writeFile: (.+)$/s);
	if (write) return `${inProgress ? "Writing" : "Wrote"} ${write[1]}`;
	const edit = description.match(/^(?:applyPatch|searchReplace): (.+)$/s);
	if (edit) return `${inProgress ? "Editing" : "Edited"} ${edit[1]}`;
	const batch = description.match(/^editBatch: (.+)$/s);
	if (batch) return `${inProgress ? "Editing" : "Edited"} (${batch[1]})`;
	const task = description.match(/^task \([^)]*\): (.+)$/s);
	if (task) return `${inProgress ? "Delegating" : "Delegated"}: ${task[1]}`;
	return description;
}

// "Finished <tool>" progress messages carry the tool's actual output after
// a "::" separator (see the daemon's subagent executor) -- everything else
// ("Running X", "<agent> started") has no body and used to stay one plain,
// often very long, line. Both this and the live "Subagent steps" panel in
// chat.js apply the same split; keep them in sync if it ever changes.
function prepareTaskOutputEntry(entry: TaskOutputEntry): {
	kind: "thinking" | "evidence" | "progress" | "tool-start" | "tool-end";
	message?: string;
	markdown?: string;
	description?: string;
	label?: string;
	body?: string;
} {
	if (entry.kind === "thinking") {
		return { kind: "thinking", markdown: renderMarkdown(entry.message) };
	}
	if (entry.kind === "evidence") {
		return { kind: "evidence", message: entry.message };
	}
	const running = entry.message.match(/^Running (.+)$/s);
	if (running) {
		return {
			kind: "tool-start",
			description: running[1],
			label: verbPhraseForStep(running[1], true),
		};
	}
	const separator = entry.message.indexOf("::");
	const finished =
		separator < 0
			? undefined
			: entry.message.slice(0, separator).match(/^Finished (.+)$/s);
	if (finished) {
		const output = entry.message.slice(separator + 2);
		const command = finished[1].match(/^run: (.+)$/s)?.[1];
		return {
			kind: "tool-end",
			description: finished[1],
			label: verbPhraseForStep(finished[1], false),
			body: command ? `$ ${command}\n\n${output}` : output,
		};
	}
	return { kind: "progress", message: entry.message };
}

// A subagent's final result is a markdown report the model wrote for a
// human to read -- headings, bold findings, fenced code blocks, lists --
// and showing that as one giant escaped <pre> block turned all of it into
// undifferentiated plain text with the literal "##"/"**" markup still in
// it, exactly the readability complaint. Enough of a renderer to cover
// what these reports actually use: headings, bold/italic/inline code,
// fenced code blocks, and (un)ordered lists. Not a full CommonMark
// implementation -- anything it doesn't recognize just falls through as a
// plain paragraph, which is never worse than the raw text it replaces.
function renderInlineMarkdown(text: string): string {
	let html = escapeHtml(text);
	html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
	html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	html = html.replace(/(?<![*\w])\*([^*]+)\*(?![*\w])/g, "<em>$1</em>");
	return html;
}

function renderMarkdown(source: string): string {
	const lines = source.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];
	let paragraph: string[] = [];
	let list: { tag: "ul" | "ol"; items: string[] } | undefined;
	let codeBlock: string[] | undefined;
	let codeLang = "";

	const flushParagraph = () => {
		if (paragraph.length > 0) {
			out.push(`<p>${paragraph.map(renderInlineMarkdown).join("<br>")}</p>`);
			paragraph = [];
		}
	};
	const flushList = () => {
		if (list) {
			out.push(
				`<${list.tag}>${list.items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join("")}</${list.tag}>`,
			);
			list = undefined;
		}
	};

	for (const line of lines) {
		const fence = line.match(/^```(\S*)/);
		if (fence) {
			if (codeBlock === undefined) {
				flushParagraph();
				flushList();
				codeBlock = [];
				codeLang = fence[1] ?? "";
			} else {
				out.push(
					`<pre><code class="lang-${escapeHtml(codeLang)}">${escapeHtml(codeBlock.join("\n"))}</code></pre>`,
				);
				codeBlock = undefined;
			}
			continue;
		}
		if (codeBlock !== undefined) {
			codeBlock.push(line);
			continue;
		}
		const heading = line.match(/^(#{1,6})\s+(.*)$/);
		if (heading) {
			flushParagraph();
			flushList();
			out.push(
				`<h${heading[1].length}>${renderInlineMarkdown(heading[2])}</h${heading[1].length}>`,
			);
			continue;
		}
		if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
			flushParagraph();
			flushList();
			out.push("<hr>");
			continue;
		}
		const unordered = line.match(/^\s*[-*]\s+(.*)$/);
		const ordered = line.match(/^\s*\d+\.\s+(.*)$/);
		if (unordered || ordered) {
			flushParagraph();
			const tag = unordered ? "ul" : "ol";
			const item = (unordered ?? ordered)?.[1] ?? "";
			if (!list || list.tag !== tag) {
				flushList();
				list = { tag, items: [] };
			}
			list.items.push(item);
			continue;
		}
		if (line.trim() === "") {
			flushParagraph();
			flushList();
			continue;
		}
		flushList();
		paragraph.push(line);
	}
	if (codeBlock !== undefined) {
		out.push(
			`<pre><code class="lang-${escapeHtml(codeLang)}">${escapeHtml(codeBlock.join("\n"))}</code></pre>`,
		);
	}
	flushParagraph();
	flushList();
	return out.join("\n");
}

function renderTaskOutputFinalHtml(input: {
	result?: string;
	error?: string;
}): string {
	if (input.error) {
		return `<section class="result failed"><div class="result-head"><h2>Error</h2></div><pre class="error">${escapeHtml(input.error)}</pre></section>`;
	}
	if (input.result) {
		return `<section class="result"><div class="result-head"><h2>Result</h2></div><div class="markdown">${renderMarkdown(input.result)}</div></section>`;
	}
	return "";
}

type TaskOutputPage = {
	title: string;
	objective: string;
	model?: string;
	entries: TaskOutputEntry[];
	result?: string;
	error?: string;
	live: boolean;
	status?: string;
	createdAt?: string;
	updatedAt?: string;
	tokensUsed?: number;
	tokenBudget?: number;
	definitionId?: string;
	worktreePath?: string;
	/** What this sub-agent has spent so far, and its model calls. */
	costUsd?: number;
	modelCalls?: number;
	costApproximate?: boolean;
};

// "View output" page for one sub-agent. Reads top to bottom as: who/what/how
// far (status, model, steps, time, tokens), the result (once there is one),
// the task, then the steps behind it. While the run works, a live line says
// what it is doing now and the steps stay open; when it finishes the result
// leads and the steps fold away. The page only ever receives HTML or data
// this file already built and escaped, so its small script stays inert.
function renderTaskOutputHtml(input: TaskOutputPage): string {
	// JSON is escaped for an inline script as well as HTML: a model-produced
	// </script> must never terminate the script element.
	const toScriptJson = (value: unknown) =>
		JSON.stringify(value).replace(
			/[<>&\u2028\u2029]/g,
			(character) =>
				`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
		);
	const initialEntries = toScriptJson(
		input.entries.map(prepareTaskOutputEntry),
	);
	const meta = toScriptJson({
		status: input.status ?? (input.live ? "running" : "completed"),
		live: input.live,
		createdAt: input.createdAt,
		updatedAt: input.updatedAt,
		tokensUsed: input.tokensUsed,
		tokenBudget: input.tokenBudget,
		costUsd: input.costUsd,
		modelCalls: input.modelCalls,
		costApproximate: input.costApproximate,
		hasResult: Boolean(input.result || input.error),
	});
	const finalSection = renderTaskOutputFinalHtml(input);
	const objective = input.objective.trim();
	const worktree = input.worktreePath
		? input.worktreePath.split(/[\\/]/).filter(Boolean).at(-1)
		: undefined;
	return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
	:root { --rail: var(--vscode-panel-border); }
	body {
		margin: 0 auto;
		max-width: 920px;
		padding: 20px 24px 56px;
		color: var(--vscode-foreground);
		background: var(--vscode-editor-background);
		font: var(--vscode-font-size) var(--vscode-font-family);
	}
	header { display: grid; gap: 10px; margin-bottom: 20px; }
	.title-row { display: flex; align-items: center; gap: 10px; min-width: 0; }
	h1 { margin: 0; font-size: 17px; line-height: 1.3; overflow-wrap: anywhere; }
	h2 { margin: 0; font-size: 13px; }
	.pill {
		flex: none;
		display: inline-flex; align-items: center; gap: 6px;
		padding: 2px 9px; border-radius: 999px;
		font-size: 11px; font-weight: 600;
		background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
	}
	.pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
	.pill[data-status="running"], .pill[data-status="queued"] { color: var(--vscode-charts-blue); background: transparent; box-shadow: inset 0 0 0 1px currentColor; }
	.pill[data-status="running"]::before { animation: pulse 1.4s ease-in-out infinite; }
	.pill[data-status="completed"] { color: var(--vscode-charts-green); background: transparent; box-shadow: inset 0 0 0 1px currentColor; }
	.pill[data-status="failed"], .pill[data-status="interrupted"] { color: var(--vscode-errorForeground); background: transparent; box-shadow: inset 0 0 0 1px currentColor; }
	@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }
	@media (prefers-reduced-motion: reduce) { .pill::before, .now::before { animation: none !important; } }
	.chips { display: flex; flex-wrap: wrap; gap: 6px 14px; color: var(--vscode-descriptionForeground); font-size: 12px; }
	.chips span { white-space: nowrap; }
	.chips b { color: var(--vscode-foreground); font-weight: 600; }
	.actions { display: flex; flex-wrap: wrap; gap: 8px; }
	button.action {
		padding: 4px 11px; border-radius: 4px; cursor: pointer; font: inherit; font-size: 12px;
		border: 1px solid var(--vscode-button-border, var(--vscode-panel-border));
		color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
		background: var(--vscode-button-secondaryBackground, transparent);
	}
	button.action:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-toolbar-hoverBackground)); }
	button.action[hidden] { display: none; }
	.now {
		display: flex; align-items: center; gap: 8px; margin-bottom: 18px;
		padding: 9px 12px; border-radius: 6px;
		background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border);
		font-size: 12px; color: var(--vscode-descriptionForeground);
	}
	.now::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--vscode-charts-blue); animation: pulse 1.4s ease-in-out infinite; }
	.now[hidden] { display: none; }
	body { padding-bottom: 110px; }
	form#say {
		position: fixed; left: 0; right: 0; bottom: 0; z-index: 5;
		display: flex; justify-content: center; padding: 10px 16px 14px;
		background: var(--vscode-editor-background);
		border-top: 1px solid var(--vscode-panel-border);
	}
	form#say[hidden] { display: none; }
	form#say .say-col { display: grid; gap: 7px; width: 100%; max-width: 900px; }
	form#say .say-inner { display: flex; align-items: flex-end; gap: 8px; width: 100%; max-width: 900px; }
	form#say textarea {
		flex: 1; min-height: 34px; max-height: 140px; resize: none; padding: 7px 10px; font: inherit; font-size: 13px;
		color: var(--vscode-input-foreground); background: var(--vscode-input-background);
		border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 6px;
	}
	form#say textarea:focus { outline: 1px solid var(--vscode-focusBorder); }
	#say-note { font-size: 11px; color: var(--vscode-descriptionForeground); }
	.line.bad { color: var(--vscode-errorForeground); }
	.line.sent-note { font-size: 11px; margin-left: 10px; }
	.chips-quick { display: flex; flex-wrap: wrap; gap: 6px; }
	.line.you { color: var(--vscode-foreground); }
	.now span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	section.result {
		margin-bottom: 18px; border: 1px solid var(--vscode-panel-border); border-radius: 8px;
		background: var(--vscode-editorWidget-background);
	}
	section.result.failed { border-color: var(--vscode-errorForeground); }
	.result-head { padding: 10px 14px; border-bottom: 1px solid var(--vscode-panel-border); }
	section.result > .markdown { padding: 12px 16px; }
	section.result > pre { margin: 0; border: 0; border-radius: 0 0 8px 8px; }
	details.block { margin-bottom: 14px; }
	details.block > summary {
		cursor: pointer; padding: 4px 0; font-size: 13px; font-weight: 600;
		color: var(--vscode-foreground);
	}
	details.block > summary .count { margin-left: 8px; font-weight: 400; color: var(--vscode-descriptionForeground); }
	.task-text { padding: 6px 0 4px 14px; border-left: 2px solid var(--rail); }
	#steps { margin: 6px 0 0 4px; padding-left: 14px; border-left: 2px solid var(--rail); }
	.line { padding: 3px 0; font-size: 12px; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
	.line.evidence { color: var(--vscode-charts-blue); }
	details.step, details.tool-group {
		margin: 5px 0;
		border: 1px solid var(--vscode-panel-border);
		border-radius: 6px;
		background: var(--vscode-editorWidget-background);
	}
	details.thinking summary { color: var(--vscode-charts-purple); }
	details.step summary, details.tool-group summary {
		padding: 8px 12px; cursor: pointer; font-size: 12.5px; overflow-wrap: anywhere;
	}
	.tool-group-body { max-height: 520px; overflow-y: auto; padding: 0 10px 8px; border-top: 1px solid var(--vscode-panel-border); }
	.tool-group-body details.step { margin: 6px 0; }
	.thinking-body { padding: 10px 14px 4px; border-top: 1px solid var(--vscode-panel-border); }
	body[data-hide-thinking] .thinking { display: none; }
	.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin: 4px 0 6px 4px; font-size: 12px; color: var(--vscode-descriptionForeground); }
	.toolbar label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
	.toolbar button[hidden] { display: none; }
	details.thinking summary { font-style: italic; }
	details.thinking summary .preview { color: var(--vscode-descriptionForeground); font-weight: 400; }
	.tool-state { float: right; color: var(--vscode-descriptionForeground); font-size: 11px; }
	details.step pre {
		margin: 0; padding: 10px 12px; max-height: 400px; overflow-y: auto;
		border-top: 1px solid var(--vscode-panel-border);
		white-space: pre-wrap; overflow-wrap: anywhere;
		font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
	}
	pre {
		white-space: pre-wrap; overflow-wrap: anywhere;
		font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
		background: var(--vscode-editorWidget-background);
		border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 12px;
	}
	pre.error { color: var(--vscode-errorForeground); }
	.markdown { font-size: 13px; line-height: 1.55; }
	.markdown h1, .markdown h2, .markdown h3, .markdown h4, .markdown h5, .markdown h6 { margin: 18px 0 8px; font-size: 13px; }
	.markdown h1 { font-size: 16px; } .markdown h2 { font-size: 15px; } .markdown h3 { font-size: 14px; }
	.markdown > :first-child { margin-top: 0; }
	.markdown p { margin: 0 0 10px; }
	.markdown ul, .markdown ol { margin: 0 0 10px; padding-left: 22px; }
	.markdown li { margin: 2px 0; }
	.markdown hr { margin: 18px 0; border: none; border-top: 1px solid var(--vscode-panel-border); }
	.markdown code {
		padding: 1px 4px; border-radius: 3px;
		background: var(--vscode-textCodeBlock-background, var(--vscode-editorWidget-background));
		font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
	}
	.markdown pre { padding: 10px 12px; }
	.markdown pre code { padding: 0; background: none; }
</style>
</head>
<body>
<header>
	<div class="title-row"><span class="pill" id="pill" data-status="running">Running</span><h1>${escapeHtml(input.title)}</h1></div>
	<div class="chips" id="chips">
		${input.model ? `<span>Model <b>${escapeHtml(input.model)}</b></span>` : ""}
		${input.definitionId ? `<span>Agent <b>${escapeHtml(input.definitionId)}</b></span>` : ""}
		${worktree ? `<span>Worktree <b>${escapeHtml(worktree)}</b></span>` : ""}
		<span id="stat-steps"></span><span id="stat-time"></span><span id="stat-tokens"></span><span id="stat-cost"></span>
	</div>
	<div class="actions">
		<button class="action" id="copy" hidden>Copy result</button>
		<button class="action" id="jump" hidden>Jump to result</button>
		<button class="action" id="cancel" hidden>Cancel sub-agent</button>
	</div>
</header>
<form id="say" hidden><div class="say-col"><div class="chips-quick" id="quick"><button type="button" class="action" data-say="Stop what you are doing and report what you have done so far.">Stop and report</button><button type="button" class="action" data-say="Summarise your progress so far in a few lines.">Summarise progress</button><button type="button" class="action" data-say="Focus on the failing tests first.">Focus on failing tests</button></div><div class="say-inner"><textarea id="say-text" rows="1" placeholder="Message this sub-agent (Enter to send)" aria-label="Message this sub-agent"></textarea><button class="action" id="say-send" type="submit">Send</button></div></div></form>
<div class="now" id="now" hidden><span id="now-text">Waiting for the first step…</span></div>
<div id="result">${finalSection}</div>
<details class="block" id="task-block"${objective.length > 400 ? "" : " open"}>
	<summary>Task</summary>
	<div class="task-text markdown">${renderMarkdown(objective)}</div>
</details>
<details class="block" id="steps-block" open>
	<summary>Steps<span class="count" id="steps-count"></span></summary>
	<div class="toolbar">
		<label><input type="checkbox" id="show-thinking" checked> Show thinking</label>
		<button class="action" id="earlier" hidden></button>
		<button class="action" id="latest" hidden>Jump to latest</button>
	</div>
	<div id="steps"></div>
</details>
<script>
	const vscodeApi = acquireVsCodeApi();
	// Lets the agent read what this page shows (app_view); this page is inline
	// HTML, so it answers the same message the shared module does.
	window.addEventListener("message", (event) => {
		const data = event.data;
		if (!data || data.type !== "hitchquillUiSnapshot" || typeof data.reqId !== "string") return;
		const all = String(document.body.innerText || "").split("\\n").map((line) => line.replace(/\\s+/g, " ").trim()).filter(Boolean);
		const query = String(data.query || "").toLowerCase();
		const lines = query ? all.filter((line) => line.toLowerCase().includes(query)) : all;
		const text = lines.join("\\n");
		const from = Math.min(text.length, Math.max(0, Number(data.offset) || 0));
		const max = Math.min(24000, Math.max(1, Number(data.maxChars) || 12000));
		vscodeApi.postMessage({ type: "hitchquillUiSnapshot", reqId: data.reqId, title: document.title, text: text.slice(from, from + max), total: text.length, from, to: Math.min(text.length, from + max), ...(query ? { matches: lines.length } : {}), outline: [] });
	});
	const initialEntries = ${initialEntries};
	const state = ${meta};
	const stepsEl = document.getElementById("steps");
	const resultEl = document.getElementById("result");
	const pendingTools = new Map();
	let currentGroup = null;
	let stepCount = 0;
	const MAX_GROUP_SIZE = 15;
	const RECENT_STEPS = 40;
	const topLevel = [];
	let showAllSteps = false;
	function shortenPaths(text) {
		return String(text || "").replace(
			/(?<=^|[\\s("'\x60])[/](?:[^\\s"'\x60),;]+[/])+[^\\s"'\x60),;]+/g,
			(path) => path.length <= 56 ? path : "…/" + path.split("/").filter(Boolean).slice(-3).join("/"),
		);
	}
	function plain(html) {
		const holder = document.createElement("div");
		holder.innerHTML = html || "";
		return holder.textContent.replace(/\\s+/g, " ").trim();
	}
	function applyLimit() {
		const hidden = showAllSteps ? 0 : Math.max(0, topLevel.length - RECENT_STEPS);
		topLevel.forEach((element, index) => { element.hidden = index < hidden; });
		const earlier = document.getElementById("earlier");
		earlier.hidden = topLevel.length <= RECENT_STEPS;
		earlier.textContent = showAllSteps
			? "Show only the latest " + RECENT_STEPS
			: "Show " + hidden + " earlier";
	}
	const LABELS = { running: "Running", queued: "Queued", completed: "Complete", failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted" };
	const TERMINAL = ["completed", "failed", "cancelled", "interrupted"];
	const nearBottom = () =>
		window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 48;
	function followIfNeeded(shouldFollow) {
		if (shouldFollow) window.scrollTo(0, document.documentElement.scrollHeight);
	}
	function formatElapsed(ms) {
		const seconds = Math.max(0, Math.round(ms / 1000));
		if (seconds < 60) return seconds + "s";
		const minutes = Math.floor(seconds / 60);
		if (minutes < 60) return minutes + "m " + String(seconds % 60).padStart(2, "0") + "s";
		return Math.floor(minutes / 60) + "h " + String(minutes % 60).padStart(2, "0") + "m";
	}
	function compact(value) {
		return value >= 1e6 ? (value / 1e6).toFixed(1) + "M" : value >= 1e3 ? Math.round(value / 1e3) + "k" : String(value);
	}
	function formatUsd(value) {
		return "$" + (value >= 100 ? value.toFixed(0) : value >= 1 ? value.toFixed(2) : value >= 0.01 ? value.toFixed(2) : value.toFixed(4));
	}
	function renderHeader() {
		const done = TERMINAL.includes(state.status);
		const pill = document.getElementById("pill");
		pill.dataset.status = state.status;
		pill.textContent = LABELS[state.status] || state.status;
		document.getElementById("stat-steps").innerHTML = stepCount ? "<b>" + stepCount + "</b> step" + (stepCount === 1 ? "" : "s") : "";
		const created = Date.parse(state.createdAt || "");
		const ended = Date.parse(state.updatedAt || "");
		const elapsed = Number.isFinite(created)
			? (done ? (Number.isFinite(ended) ? ended : Date.now()) : Date.now()) - created
			: undefined;
		document.getElementById("stat-time").innerHTML = elapsed === undefined ? "" : "<b>" + formatElapsed(elapsed) + "</b>";
		document.getElementById("stat-tokens").innerHTML = state.tokensUsed
			? "<b>" + compact(state.tokensUsed) + "</b>" + (state.tokenBudget ? " of " + compact(state.tokenBudget) + " tokens" : " tokens")
			: "";
		document.getElementById("stat-cost").innerHTML = state.costUsd > 0
			? "Spend <b>" + (state.costApproximate ? "about " : "") + formatUsd(state.costUsd) + "</b>" + (state.modelCalls ? " · " + state.modelCalls + (state.modelCalls === 1 ? " call" : " calls") : "")
			: "";
		document.getElementById("steps-count").textContent = stepCount ? "(" + stepCount + ")" : "";
		document.getElementById("now").hidden = done;
		document.getElementById("cancel").hidden = done;
		document.getElementById("say").hidden = done;
		const hasResult = state.hasResult && resultEl.textContent.trim().length > 0;
		document.getElementById("copy").hidden = !hasResult;
		document.getElementById("jump").hidden = !hasResult || !document.getElementById("steps-block").open;
	}
	function setNow(text) {
		document.getElementById("now-text").textContent = text;
	}
	function updateGroup(group) {
		const cards = [...group.body.children];
		const running = cards.some((card) => card.dataset.running === "true");
		const names = [...new Set(cards.map((card) =>
			(card.querySelector("span")?.textContent || "").replace(/^(Running|Ran)s+/, "").split(" ")[0]).filter(Boolean))].slice(0, 4);
		group.title.textContent = (running ? "Running " : "Ran ") +
			cards.length + " command" + (cards.length === 1 ? "" : "s") +
			(names.length ? " · " + names.join(", ") : "") +
			(running ? "…" : "");
	}
	function getGroup() {
		if (currentGroup && currentGroup.body.children.length < MAX_GROUP_SIZE)
			return currentGroup;
		const details = document.createElement("details");
		details.className = "tool-group";
		const summary = document.createElement("summary");
		const body = document.createElement("div");
		body.className = "tool-group-body";
		details.append(summary, body);
		stepsEl.append(details);
		topLevel.push(details);
		currentGroup = { details, title: summary, body };
		return currentGroup;
	}
	function createTool(entry, running) {
		const group = getGroup();
		const details = document.createElement("details");
		details.className = "step";
		details.dataset.running = String(running);
		const summary = document.createElement("summary");
		const title = document.createElement("span");
		title.textContent = shortenPaths(entry.label || entry.description || "Tool call");
		title.title = entry.label || entry.description || "";
		const stateLabel = document.createElement("span");
		stateLabel.className = "tool-state";
		stateLabel.textContent = running ? "Running" : "Complete";
		summary.append(title, stateLabel);
		const body = document.createElement("pre");
		if (entry.body) body.textContent = entry.body;
		else if (entry.description) body.textContent = entry.description;
		details.append(summary, body);
		group.body.append(details);
		updateGroup(group);
		return { details, title, state: stateLabel, body, group };
	}
	function appendEntry(entry) {
		if (entry.kind === "tool-start") {
			stepCount++;
			setNow(entry.label || entry.description || "Working…");
			const card = createTool(entry, true);
			const queue = pendingTools.get(entry.description) || [];
			queue.push(card);
			pendingTools.set(entry.description, queue);
			return;
		}
		if (entry.kind === "tool-end") {
			const queue = pendingTools.get(entry.description);
			if (!queue?.length) stepCount++;
			const card = queue?.shift() || createTool(entry, false);
			if (queue && queue.length === 0) pendingTools.delete(entry.description);
			card.title.textContent = shortenPaths(entry.label || "Tool call");
			card.state.textContent = "Complete";
			card.body.textContent = entry.body || "";
			card.details.dataset.running = "false";
			updateGroup(card.group);
			return;
		}
		currentGroup = null;
		stepCount++;
		if (entry.kind === "thinking") {
			setNow("Thinking…");
			const details = document.createElement("details");
			details.className = "step thinking";
			const summary = document.createElement("summary");
			const preview = plain(entry.markdown);
			summary.append("Thinking");
			if (preview) {
				const first = document.createElement("span");
				first.className = "preview";
				first.textContent = " · " + (preview.length > 110 ? preview.slice(0, 109) + "…" : preview);
				summary.append(first);
			}
			const body = document.createElement("div");
			body.className = "thinking-body markdown";
			body.innerHTML = entry.markdown || "";
			details.append(summary, body);
			stepsEl.append(details);
			topLevel.push(details);
			return;
		}
		setNow(shortenPaths(entry.message) || "Working…");
		const line = document.createElement("div");
		line.className = entry.kind === "evidence" ? "line evidence" : "line";
		if (/\\b(denied|failed|error)\\b/i.test(entry.message || "")) line.className += " bad";
		line.textContent = shortenPaths(entry.message);
		if (line.textContent !== (entry.message || "")) line.title = entry.message;
		stepsEl.append(line);
		topLevel.push(line);
	}
	function settle() {
		// Finished with a result: the result leads and the steps fold away.
		if (state.hasResult && TERMINAL.includes(state.status))
			document.getElementById("steps-block").open = false;
	}
	for (const entry of initialEntries) appendEntry(entry);
	applyLimit();
	settle();
	renderHeader();
	setInterval(() => { if (!TERMINAL.includes(state.status)) renderHeader(); }, 1000);
	document.getElementById("steps-block").addEventListener("toggle", renderHeader);
	const showThinking = document.getElementById("show-thinking");
	const priorView = vscodeApi.getState() || {};
	if (priorView.hideThinking) {
		showThinking.checked = false;
		document.body.dataset.hideThinking = "true";
	}
	showThinking.addEventListener("change", () => {
		if (showThinking.checked) delete document.body.dataset.hideThinking;
		else document.body.dataset.hideThinking = "true";
		vscodeApi.setState({ ...(vscodeApi.getState() || {}), hideThinking: !showThinking.checked });
	});
	document.getElementById("earlier").addEventListener("click", () => {
		showAllSteps = !showAllSteps;
		applyLimit();
	});
	const latestButton = document.getElementById("latest");
	latestButton.addEventListener("click", () => window.scrollTo(0, document.documentElement.scrollHeight));
	window.addEventListener("scroll", () => {
		latestButton.hidden = TERMINAL.includes(state.status) || nearBottom();
	});
	document.getElementById("copy").addEventListener("click", () => vscodeApi.postMessage({ type: "copy", text: resultEl.innerText.replace(/^(Result|Error)\\s*/, "") }));
	document.getElementById("jump").addEventListener("click", () => resultEl.scrollIntoView({ block: "start" }));
	const sayText = document.getElementById("say-text");
	const pendingNotes = [];
	document.getElementById("quick").addEventListener("click", (event) => {
		const say = event.target && event.target.dataset && event.target.dataset.say;
		if (!say) return;
		sayText.value = say;
		document.getElementById("say").requestSubmit();
	});
	document.getElementById("say").addEventListener("submit", (event) => {
		event.preventDefault();
		const text = sayText.value.trim();
		if (!text) return;
		vscodeApi.postMessage({ type: "message", text });
		const line = document.createElement("div");
		line.className = "line you";
		line.textContent = "You: " + text;
		const note = document.createElement("span");
		note.className = "sent-note";
		note.textContent = " · sending…";
		line.append(note);
		pendingNotes.push(note);
		stepsEl.append(line);
		sayText.value = "";
		if (nearBottom()) window.scrollTo(0, document.documentElement.scrollHeight);
	});
	sayText.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			document.getElementById("say").requestSubmit();
		}
	});
	document.getElementById("cancel").addEventListener("click", () => {
		document.getElementById("cancel").disabled = true;
		vscodeApi.postMessage({ type: "cancel" });
	});
	window.addEventListener("message", (event) => {
		const message = event.data;
		if (message.type === "replaceSteps") {
			stepsEl.replaceChildren();
			topLevel.length = 0;
			pendingTools.clear();
			currentGroup = null;
			stepCount = 0;
			for (const entry of message.entries) appendEntry(entry);
			applyLimit();
			renderHeader();
		} else if (message.type === "appendSteps") {
			const shouldFollow = nearBottom();
			for (const entry of message.entries) appendEntry(entry);
			applyLimit();
			renderHeader();
			followIfNeeded(shouldFollow);
		} else if (message.type === "messageResult") {
			const note = pendingNotes.shift();
			if (note) note.textContent = message.queued
				? " · sent, it reads this at its next step"
				: " · not sent, it has already finished";
		} else if (message.type === "meta") {
			Object.assign(state, message.meta);
			renderHeader();
		} else if (message.type === "final") {
			state.status = message.status || state.status;
			state.updatedAt = message.updatedAt || new Date().toISOString();
			state.hasResult = Boolean(message.html);
			resultEl.innerHTML = message.html;
			settle();
			renderHeader();
			if (state.hasResult) resultEl.scrollIntoView({ block: "nearest" });
		}
	});
	vscodeApi.postMessage({ type: "ready" });
</script>
</body>
</html>`;
}

function safeUrl(value: string): vscode.Uri | undefined {
	const trimmed = value.trim();
	if (/^\d{1,5}$/.test(trimmed)) {
		const port = Number(trimmed);
		if (port < 1 || port > 65_535) return undefined;
		return vscode.Uri.parse(`http://127.0.0.1:${port}`);
	}
	try {
		const parsed = new URL(trimmed);
		if (!["http:", "https:"].includes(parsed.protocol)) return undefined;
		if (parsed.username || parsed.password) return undefined;
		return vscode.Uri.parse(parsed.toString());
	} catch {
		return undefined;
	}
}

async function manageMcp(
	daemon: DaemonClient,
	context: vscode.ExtensionContext,
	serverId?: string,
	requestedAction?: string,
): Promise<void> {
	const servers = (await daemon.listMcp()) as Array<{
		id: string;
		enabled?: boolean;
		health?: { state?: string; configDigest?: string };
		provenance?: { scope?: string; trust?: string; path?: string };
	}>;
	const choices = [
		{ label: "$(add) Configure MCP server", action: "add" as const },
		...servers.map((server) => ({
			label: server.id,
			description: `${server.health?.state ?? "disconnected"} · ${server.provenance?.scope ?? "workspace"} · ${server.provenance?.trust ?? "untrusted"}`,
			detail: server.health?.configDigest,
			action: "manage" as const,
			server,
		})),
	];
	const selected = serverId
		? choices.find((choice) =>
				serverId === "__add__"
					? choice.action === "add"
					: choice.action === "manage" && choice.server?.id === serverId,
			)
		: await showQuickPick(choices);
	if (!selected) return;
	if (selected.action === "add") {
		const folder = vscode.workspace.workspaceFolders?.[0];
		const form = await showForm({
			title: "Add an MCP server",
			prompt:
				"MCP servers give the agent extra tools. HitchQuill connects and discovers them after you save.",
			accept: "Add server",
			fields: [
				{
					id: "type",
					label: "Kind of server",
					type: "select",
					value: "remote",
					options: [
						{
							value: "remote",
							label: "Remote",
							description: "an HTTPS endpoint",
						},
						{
							value: "local",
							label: "Local",
							description: "a command and its arguments",
						},
						{
							value: "edit",
							label: "Edit the MCP JSON file instead",
							description: "advanced configuration or import",
						},
					],
				},
				...(folder
					? [
							{
								id: "scope",
								label: "Where it applies",
								type: "select" as const,
								value: "user",
								options: [
									{
										value: "user",
										label: "Global",
										description: "all HitchQuill repositories",
									},
									{
										value: "workspace",
										label: `This repository`,
										description: folder.name,
									},
								],
							},
						]
					: []),
				{
					id: "id",
					label: "Name",
					hint: "Used by the agent to pick this server's tools.",
					type: "text" as const,
					placeholder: "jira",
					showWhen: { field: "type", notEquals: "edit" },
				},
				{
					id: "url",
					label: "Endpoint URL",
					hint: "HTTPS, without credentials or wildcards.",
					type: "text" as const,
					placeholder: "https://example.com/mcp",
					showWhen: { field: "type", equals: "remote" },
				},
				{
					id: "command",
					label: "Command",
					type: "text" as const,
					placeholder: "npx",
					showWhen: { field: "type", equals: "local" },
				},
				{
					id: "args",
					label: "Arguments",
					hint: "A JSON list of strings.",
					type: "text" as const,
					placeholder: '["-y", "@vendor/mcp-server"]',
					value: "[]",
					showWhen: { field: "type", equals: "local" },
				},
			],
			validate: (values) => {
				if (values.type === "edit") return undefined;
				const errors: Record<string, string> = {};
				if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(values.id ?? ""))
					errors.id = "Use letters, numbers, dots, underscores or hyphens.";
				if (values.type === "remote") {
					try {
						const parsed = new URL(values.url ?? "");
						if (
							parsed.protocol !== "https:" ||
							parsed.username ||
							parsed.password ||
							(values.url ?? "").includes("*")
						)
							errors.url =
								"Enter an HTTPS MCP URL without credentials or wildcards.";
					} catch {
						errors.url = "Enter a valid HTTPS URL.";
					}
				} else {
					try {
						const args = JSON.parse(values.args ?? "");
						if (
							!Array.isArray(args) ||
							!args.every((arg) => typeof arg === "string")
						)
							errors.args = "Enter a JSON array of strings.";
					} catch {
						errors.args = "Enter a JSON array of strings.";
					}
				}
				return Object.keys(errors).length ? errors : undefined;
			},
		});
		if (!form) return;
		const scope = form.scope === "workspace" && folder ? "workspace" : "user";
		let uri = vscode.Uri.file(globalMcpConfigPath());
		if (scope === "workspace" && folder)
			uri = vscode.Uri.joinPath(folder.uri, ".vscode", "mcp.json");
		try {
			await vscode.workspace.fs.stat(uri);
		} catch {
			await vscode.workspace.fs.createDirectory(
				vscode.Uri.file(dirname(uri.fsPath)),
			);
			await vscode.workspace.fs.writeFile(
				uri,
				new TextEncoder().encode(
					`${JSON.stringify({ mcpServers: {} }, null, 2)}\n`,
				),
			);
		}
		if (form.type === "edit") {
			await vscode.window.showTextDocument(uri);
			return;
		}
		const id = form.id;
		const server: CursorMcpServer =
			form.type === "remote"
				? { url: form.url }
				: { command: form.command, args: JSON.parse(form.args) as string[] };
		const parsed = JSON.parse(
			new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)),
		) as { mcpServers?: Record<string, CursorMcpServer> };
		if (parsed.mcpServers?.[id]) {
			void vscode.window.showErrorMessage(
				`MCP server ${id} already exists in ${uri.fsPath}`,
			);
			return;
		}
		parsed.mcpServers = { ...parsed.mcpServers, [id]: server };
		await vscode.workspace.fs.writeFile(
			uri,
			new TextEncoder().encode(`${JSON.stringify(parsed, null, 2)}\n`),
		);
		void vscode.window.showInformationMessage(
			`Added ${id}. HitchQuill will connect and discover its tools; use Manage MCP Servers to inspect status.`,
		);
		return;
	}
	const chosen =
		requestedAction ??
		(await showQuickPick([
			"Inspect tools",
			"Edit server",
			"Open MCP JSON",
			"Sign in with browser",
			"Set bearer token",
			selected.server.enabled ? "Disable" : "Enable",
			"Restart",
			"Reconnect",
			"Remove server",
		]));
	if (!chosen) return;
	// A connector the admin set to an access token has no browser sign-in: asking
	// for it means asking for the token.
	const action =
		chosen === "Sign in with browser" &&
		catalogAuthTypeFor(selected.server.id) === "token"
			? "Set bearer token"
			: chosen;
	if (action === "Inspect tools") {
		const result = await daemon.discoverMcp({ id: selected.server.id });
		void vscode.window.showInformationMessage(JSON.stringify(result));
	} else if (action === "Edit server" || action === "Open MCP JSON") {
		const configPath = selected.server.provenance?.path;
		if (!configPath)
			throw new Error("MCP server has no editable configuration file");
		const uri = vscode.Uri.file(configPath);
		if (action === "Open MCP JSON") {
			await vscode.window.showTextDocument(uri);
			return;
		}
		const config = JSON.parse(
			new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)),
		) as { mcpServers?: Record<string, CursorMcpServer> };
		const server = config.mcpServers?.[selected.server.id];
		if (!server)
			throw new Error("MCP server was not found in its configuration file");
		if (server.url) {
			const url = await showInputBox({
				prompt: `MCP endpoint for ${selected.server.id}`,
				value: server.url,
				validateInput: (value) => {
					try {
						const parsed = new URL(value);
						return parsed.protocol === "https:" &&
							!parsed.username &&
							!parsed.password &&
							!value.includes("*")
							? undefined
							: "Enter an HTTPS MCP URL without credentials or wildcards";
					} catch {
						return "Enter a valid HTTPS URL";
					}
				},
			});
			if (url === undefined) return;
			server.url = url;
		} else {
			const command = await showInputBox({
				prompt: `MCP executable for ${selected.server.id}`,
				value: server.command ?? "",
			});
			if (!command) return;
			const args = await showInputBox({
				prompt: "Arguments as a JSON string array",
				value: JSON.stringify(server.args ?? []),
				validateInput: (value) => {
					try {
						const parsed = JSON.parse(value);
						return Array.isArray(parsed) &&
							parsed.every((arg) => typeof arg === "string")
							? undefined
							: "Enter a JSON array of strings";
					} catch {
						return "Enter a JSON array of strings";
					}
				},
			});
			if (args === undefined) return;
			server.command = command;
			server.args = JSON.parse(args) as string[];
		}
		await vscode.workspace.fs.writeFile(
			uri,
			new TextEncoder().encode(`${JSON.stringify(config, null, 2)}\n`),
		);
		void vscode.window.showInformationMessage(
			`Updated ${selected.server.id}. HitchQuill will reload its configuration.`,
		);
	} else if (action === "Sign in with browser") {
		if (selected.server.provenance?.trust !== "trusted")
			throw new Error("Trust this workspace before connecting an MCP server");
		const configPath = selected.server.provenance?.path;
		if (!configPath) throw new Error("MCP server has no configuration path");
		const config = JSON.parse(
			new TextDecoder().decode(
				await vscode.workspace.fs.readFile(vscode.Uri.file(configPath)),
			),
		) as {
			mcpServers?: Record<string, CursorMcpServer>;
		};
		const server = config.mcpServers?.[selected.server.id];
		if (!server?.url)
			throw new Error("Browser sign-in requires an HTTP MCP server");
		// A manual sign-in supersedes the automatic recovery loop for this
		// credential. Do not open a second browser flow on the next poll.
		const signInKey = `${selected.server.id}\0${new URL(server.url).toString()}`;
		automaticMcpSignInAttempts.set(signInKey, Date.now());
		// The person asked for this sign-in, so it replaces one the automatic
		// recovery started: waiting for that one (up to five minutes for a
		// browser tab nobody saw) is what made the Sign in button seem dead.
		const existingSignIn = automaticMcpSignIns.get(signInKey);
		if (existingSignIn) {
			automaticMcpSignInCancels.get(signInKey)?.abort();
			await existingSignIn;
		}
		const saved = existingSignIn
			? await savedMcpOAuthToken(
					selected.server.id,
					appSecrets(context),
					server.url,
				)
			: undefined;
		if (!saved)
			void vscode.window.showInformationMessage(
				`Opening your browser to sign in to ${selected.server.id}…`,
			);
		const token =
			saved ??
			(await signInMcpOAuth(
				selected.server.id,
				server.url,
				server.oauthScopes ?? [],
				appSecrets(context),
				undefined,
				catalogOAuthClient(selected.server.id, server),
			));
		await daemon.setMcpToken({ id: selected.server.id, token });
		await daemon.setMcpState({ id: selected.server.id, action: "reconnect" });
		void vscode.window.showInformationMessage(
			`Connected ${selected.server.id} with browser sign-in.`,
		);
	} else if (action === "Set bearer token") {
		const token = await showInputBox({
			prompt: `Access token for ${selected.server.id} (kept on this Mac in a file only you can read, never in MCP JSON)`,
			password: true,
			ignoreFocusOut: true,
		});
		if (!token) return;
		const outcome = await saveMcpToken(
			daemon,
			context,
			selected.server.id,
			token,
		);
		if (outcome)
			void (
				outcome === "accepted"
					? vscode.window.showInformationMessage
					: vscode.window.showWarningMessage
			)(mcpTokenMessage(selected.server.id, outcome));
	} else if (action === "Remove server") {
		const configPath = selected.server.provenance?.path;
		if (!configPath)
			throw new Error("MCP server has no editable configuration file");
		const choice = await showModalWarning(
			`Remove ${selected.server.id} from ${configPath}?`,
			{ modal: true },
			"Remove server",
		);
		if (choice !== "Remove server") return;
		const uri = vscode.Uri.file(configPath);
		const config = JSON.parse(
			new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)),
		) as { mcpServers?: Record<string, CursorMcpServer> };
		if (!config.mcpServers?.[selected.server.id])
			throw new Error("MCP server was not found in its configuration file");
		delete config.mcpServers[selected.server.id];
		await vscode.workspace.fs.writeFile(
			uri,
			new TextEncoder().encode(`${JSON.stringify(config, null, 2)}\n`),
		);
		await daemon.removeMcp({ id: selected.server.id });
	} else {
		await daemon.setMcpState({
			id: selected.server.id,
			action: action.toLowerCase() as
				| "enable"
				| "disable"
				| "restart"
				| "reconnect",
		});
	}
}

type CursorMcpServer = {
	url?: string;
	oauthScopes?: string[];
	oauthClientId?: string;
	oauthAuthorizationUrl?: string;
	oauthTokenUrl?: string;
	oauthRedirectUri?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	headers?: Record<string, string>;
	/** The header the saved token is sent in, instead of Authorization: Bearer. */
	tokenHeader?: string;
};

/**
 * A pre-registered OAuth app is an admin decision. Only catalog entries may
 * carry one; the same fields in a user's or repository's own MCP file are
 * ignored, so a repository cannot point sign-in at an arbitrary client.
 */
function catalogOAuthClient(id: string, server: CursorMcpServer) {
	return id.startsWith(CATALOG_SERVER_PREFIX)
		? parseMcpOAuthClient(server as Record<string, unknown>)
		: undefined;
}

/**
 * The admin's Slack app, from the catalog entry written to the user's MCP
 * file, or nothing when the admin has not set Slack up. Only a catalog entry
 * counts, for the same reason as catalogOAuthClient.
 */
function slackCatalogEntry():
	| { id: string; url: string; scopes: string[]; client: McpOAuthClient }
	| undefined {
	try {
		const id = `${CATALOG_SERVER_PREFIX}slack`;
		const parsed = JSON.parse(readFileSync(globalMcpConfigPath(), "utf8")) as {
			mcpServers?: Record<string, CursorMcpServer>;
		};
		const server = parsed.mcpServers?.[id];
		if (!server?.url) return undefined;
		const client = catalogOAuthClient(id, server);
		if (!client) return undefined;
		return { id, url: server.url, scopes: server.oauthScopes ?? [], client };
	} catch {
		return undefined;
	}
}

// Repository daemons in the Agents window share one extension host and one
// secret store. Coalesce browser sign-in across them instead of opening a tab
// for every daemon that notices the same expired credential.
const automaticMcpSignIns = new Map<string, Promise<void>>();
const automaticMcpSignInAttempts = new Map<string, number>();
/** Ends an automatic sign-in's wait for the browser (the person chose to sign
 * in themselves). */
const automaticMcpSignInCancels = new Map<string, AbortController>();

const MCP_AUTO_SIGN_IN_KEY = "hitchquill.mcp.autoSignInAt";
const MCP_AUTO_SIGN_IN_LAST = "hitchquill.mcp.autoSignInLast";
const MCP_SIGN_IN_NOTICE_AT = "hitchquill.mcp.signInNoticeAt";
const MCP_SIGN_IN_PER_SERVER_MS = 24 * 60 * 60 * 1_000;
const MCP_SIGN_IN_ANY_SERVER_MS = 10 * 60 * 1_000;
const MCP_SIGN_IN_NOTICE_MS = 24 * 60 * 60 * 1_000;

const loggedMcpReasons = new Map<string, string>();

/** The sync runs every 15 seconds: say why a server is not simply signed in
 * once, and again only when the reason changes. */
function logMcpTokenReason(
	output: vscode.LogOutputChannel,
	id: string,
	status: { state: string; reason?: string },
): void {
	const line = status.reason ? `${status.state}: ${status.reason}` : "";
	if (loggedMcpReasons.get(id) === line) return;
	if (!line) {
		loggedMcpReasons.delete(id);
		return;
	}
	loggedMcpReasons.set(id, line);
	output.warn(`[mcp] ${id} sign-in ${line}`);
}

const mcpNeedingSignIn = new Set<string>();
let mcpSignInNoticeTimer: ReturnType<typeof setTimeout> | undefined;

/** One notification for every server that wants a new sign-in and was not
 * opened automatically, at most once a day, instead of a browser tab each. */
function noteMcpNeedsSignIn(
	id: string,
	context: vscode.ExtensionContext,
	output: vscode.LogOutputChannel,
): void {
	mcpNeedingSignIn.add(id);
	if (mcpSignInNoticeTimer) return;
	mcpSignInNoticeTimer = setTimeout(() => {
		mcpSignInNoticeTimer = undefined;
		const ids = [...mcpNeedingSignIn];
		mcpNeedingSignIn.clear();
		const last = context.globalState.get<number>(MCP_SIGN_IN_NOTICE_AT, 0);
		if (!ids.length || Date.now() - last < MCP_SIGN_IN_NOTICE_MS) {
			output.info(`[mcp] still need a sign-in: ${ids.join(", ")}`);
			return;
		}
		void context.globalState.update(MCP_SIGN_IN_NOTICE_AT, Date.now());
		void vscode.window
			.showInformationMessage(
				ids.length === 1
					? `${ids[0]} needs you to sign in again.`
					: `${ids.length} MCP servers need you to sign in again: ${ids.join(", ")}.`,
				"Manage MCP Servers",
			)
			.then((choice) => {
				if (choice)
					void vscode.commands.executeCommand(
						"hitchquill.openLibrary",
						"connectors",
					);
			});
	}, 5_000);
	mcpSignInNoticeTimer.unref?.();
}

function recoverMcpAuthentication(
	id: string,
	server: CursorMcpServer,
	context: vscode.ExtensionContext,
	daemon: DaemonClient,
	output: vscode.LogOutputChannel,
	deliveredTokens: Map<string, string>,
): void {
	if (!server.url) return;
	let resource: URL;
	try {
		resource = new URL(server.url);
	} catch {
		return;
	}
	if (resource.protocol !== "https:") return;
	const key = `${id}\0${resource.toString()}`;
	if (automaticMcpSignIns.has(key)) return;
	// Once per server and session. Reopening the browser every few minutes
	// is what made a server that could not renew silently feel like it asked
	// to sign in over and over; after one try it waits in the MCP list.
	if (automaticMcpSignInAttempts.has(key)) return;
	// And not on every launch either: with a dozen servers that cannot renew,
	// each start opened a dozen browser tabs. Remembered across restarts: a
	// server gets one automatic browser sign-in a day, and across all servers
	// one every ten minutes. The rest are listed in one quiet notice instead.
	const now = Date.now();
	const attempts = context.globalState.get<Record<string, number>>(
		MCP_AUTO_SIGN_IN_KEY,
		{},
	);
	const lastAny = context.globalState.get<number>(MCP_AUTO_SIGN_IN_LAST, 0);
	if (
		now - (attempts[key] ?? 0) < MCP_SIGN_IN_PER_SERVER_MS ||
		now - lastAny < MCP_SIGN_IN_ANY_SERVER_MS
	) {
		noteMcpNeedsSignIn(id, context, output);
		return;
	}
	void context.globalState.update(MCP_AUTO_SIGN_IN_KEY, {
		...attempts,
		[key]: now,
	});
	void context.globalState.update(MCP_AUTO_SIGN_IN_LAST, now);
	automaticMcpSignInAttempts.set(key, now);
	const cancel = new AbortController();
	automaticMcpSignInCancels.set(key, cancel);
	const attempt = (async () => {
		const token = await signInMcpOAuth(
			id,
			resource.toString(),
			server.oauthScopes ?? [],
			appSecrets(context),
			cancel.signal,
			catalogOAuthClient(id, server),
		);
		if (!daemon.running) return; // the next connection sync replays the saved token
		await daemon.setMcpToken({ id, token });
		deliveredTokens.set(id, token);
		await daemon.setMcpState({ id, action: "reconnect" });
		void vscode.window.showInformationMessage(`Reconnected ${id} MCP.`);
	})()
		.catch((error) => {
			output.warn(`[mcp] Automatic sign-in for ${id}: ${String(error)}`);
			noteMcpNeedsSignIn(id, context, output);
		})
		.finally(() => {
			automaticMcpSignIns.delete(key);
			if (automaticMcpSignInCancels.get(key) === cancel)
				automaticMcpSignInCancels.delete(key);
		});
	automaticMcpSignIns.set(key, attempt);
}

function installMcpJsonSync(
	context: vscode.ExtensionContext,
	daemon: DaemonClient,
	output: vscode.LogOutputChannel,
	workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(
		(folder) => folder.uri.fsPath,
	),
): void {
	// The global daemon uses the home directory as its workspace. Treating
	// ~/.cursor/mcp.json as a repository override would silently replace the
	// explicit HitchQuill-wide configuration with another application's settings.
	workspaceRoots = workspaceRoots.filter((root) => root !== homedir());
	let timer: ReturnType<typeof setTimeout> | undefined;
	const managed = new Map<string, string>();
	const deliveredTokens = new Map<string, string>();
	let refreshing = false;
	const refresh = () => {
		if (!daemon.running || refreshing) return;
		refreshing = true;
		void refreshMcpOAuthTokens(
			context,
			daemon,
			workspaceRoots,
			deliveredTokens,
			output,
		)
			.catch((error) => output.warn(`[mcp] OAuth refresh: ${String(error)}`))
			.finally(() => {
				refreshing = false;
			});
	};
	let pendingReset = false;
	let syncChain = Promise.resolve();
	const sync = (reset = false) => {
		pendingReset ||= reset;
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			// A discovered repository is not necessarily open. MCP setup must not
			// boot its daemon merely because the global config changed; the
			// connected event below replays configuration when it is actually used.
			if (!daemon.running) return;
			syncChain = syncChain
				.catch(() => undefined)
				.then(async () => {
					// A restarted daemon has no MCP registrations even though this
					// extension still remembers their old signatures. Reload all global
					// and repository servers for this connection.
					if (pendingReset) managed.clear();
					pendingReset = false;
					await syncMcpJson(context, daemon, output, managed, workspaceRoots);
					refresh();
				});
			void syncChain.catch((error) =>
				output.warn(`[mcp] Configuration sync: ${String(error)}`),
			);
		}, 150);
	};
	// A bearer token set from any window (or for another repository's
	// daemon) reaches this daemon too; it used to reach only the window's
	// own daemon, so the others kept failing as auth-required.
	const bearerPrefix = "hitchquill.mcp.token.";
	context.subscriptions.push(
		appSecrets(context).onDidChange(({ key }) => {
			if (!key.startsWith(bearerPrefix) || !daemon.running) return;
			const id = key.slice(bearerPrefix.length);
			if (!managed.has(id)) return;
			void Promise.resolve(appSecrets(context).get(key))
				.then(async (token) => {
					if (!token || deliveredTokens.get(id) === token) return;
					deliveredTokens.set(id, token);
					await daemon.setMcpToken({ id, token });
					await daemon.setMcpState({ id, action: "reconnect" });
				})
				.catch((error) =>
					output.warn(
						`[mcp] ${id}: could not apply the new token: ${String(error)}`,
					),
				);
		}),
	);
	context.subscriptions.push(
		daemon.onStatus((status) => {
			if (status === "connected") {
				deliveredTokens.clear();
				sync(true);
			}
		}),
	);
	const onConfigChange = () => sync();
	const globalPath = globalMcpConfigPath();
	watchFile(globalPath, { interval: 1000, persistent: false }, onConfigChange);
	context.subscriptions.push({
		dispose: () => unwatchFile(globalPath, onConfigChange),
	});
	for (const root of workspaceRoots) {
		for (const relative of [".vscode/mcp.json", ".cursor/mcp.json"]) {
			const watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(vscode.Uri.file(root), relative),
			);
			watcher.onDidCreate(onConfigChange);
			watcher.onDidChange(onConfigChange);
			watcher.onDidDelete(onConfigChange);
			context.subscriptions.push(watcher);
		}
	}
	context.subscriptions.push({ dispose: () => timer && clearTimeout(timer) });
	const refreshTimer = setInterval(refresh, 15_000);
	context.subscriptions.push({ dispose: () => clearInterval(refreshTimer) });
	sync();
}

async function refreshMcpOAuthTokens(
	context: vscode.ExtensionContext,
	daemon: DaemonClient,
	workspaceRoots: string[],
	deliveredTokens: Map<string, string>,
	output: vscode.LogOutputChannel,
): Promise<void> {
	// A periodic token refresh must not repeatedly launch a broken workspace
	// daemon just to set an in-memory token. Initial sync runs on connection.
	if (!daemon.running) return;
	const paths = [
		globalMcpConfigPath(),
		...workspaceRoots.flatMap((root) => [
			join(root, ".cursor", "mcp.json"),
			join(root, ".vscode", "mcp.json"),
		]),
	];
	const resources = new Map<string, CursorMcpServer>();
	for (const path of paths) {
		try {
			const parsed = JSON.parse(
				new TextDecoder().decode(
					await vscode.workspace.fs.readFile(vscode.Uri.file(path)),
				),
			) as {
				mcpServers?: Record<string, CursorMcpServer>;
			};
			for (const [id, server] of Object.entries(parsed.mcpServers ?? {}))
				resources.set(id, server);
		} catch {
			/* absent or invalid config is reported by the normal sync */
		}
	}
	const registered = await daemon.listMcp();
	for (const [id, server] of resources) {
		const registeredServer = registered.find(
			(candidate) => candidate.id === id,
		) as
			| { health?: { state?: string }; provenance?: { trust?: string } }
			| undefined;
		const health = registeredServer?.health as { state?: string } | undefined;
		if (!health) continue;
		let status = await mcpOAuthTokenStatus(id, appSecrets(context), server.url);
		logMcpTokenReason(output, id, status);
		// A different window may already have rotated and saved a successor.
		// Only force another refresh when this daemon rejected the token we sent.
		if (
			health.state === "auth-required" &&
			status.token &&
			deliveredTokens.get(id) === status.token
		) {
			status = await mcpOAuthTokenStatus(
				id,
				appSecrets(context),
				server.url,
				true,
			);
			logMcpTokenReason(output, id, status);
		}
		if (!daemon.running) return;
		const tryBrowserSignIn = async () => {
			if (
				registeredServer?.provenance?.trust !== "trusted" ||
				// The admin set this connector to an access token: there is no
				// browser sign-in to start, only a token to add from the Library.
				catalogAuthTypeFor(id) === "token" ||
				(await appSecrets(context).get(`hitchquill.mcp.token.${id}`))
			)
				return;
			recoverMcpAuthentication(
				id,
				server,
				context,
				daemon,
				output,
				deliveredTokens,
			);
		};
		if (status.state === "none") {
			if (health.state === "auth-required") await tryBrowserSignIn();
			continue;
		}
		if (!status.token) {
			const action =
				status.state === "auth-required" ? "auth-required" : "degraded";
			if (health.state !== action) await daemon.setMcpState({ id, action });
			deliveredTokens.delete(id);
			if (status.state === "auth-required") await tryBrowserSignIn();
			continue;
		}
		if (deliveredTokens.get(id) === status.token && health.state === "healthy")
			continue;
		try {
			await daemon.setMcpToken({ id, token: status.token });
			deliveredTokens.set(id, status.token);
			if (health.state === "auth-required" || health.state === "degraded")
				await daemon.setMcpState({ id, action: "reconnect" });
		} catch (error) {
			// A socket can close between the liveness check and this request.
			// Connection-status sync will replay the token and registrations when
			// a new daemon is ready; refresh must never start a replacement loop.
			if (!daemon.running) return;
			throw error;
		}
	}
}

/** Which file each synced MCP server came from, so a file that fails to
 * parse keeps its servers instead of having them all removed. */
const mcpServerSources = new Map<string, string>();
/** MCP config problems already shown, so a sync loop doesn't repeat them. */
const reportedMcpProblems = new Set<string>();

function reportMcpProblem(
	key: string,
	message: string,
	file: vscode.Uri,
): void {
	if (reportedMcpProblems.has(key)) return;
	reportedMcpProblems.add(key);
	void vscode.window.showWarningMessage(message, "Open file").then((choice) => {
		if (choice === "Open file") void vscode.window.showTextDocument(file);
	});
}

/**
 * The MCP servers that can go with a cloud task: the ones in the person's own
 * configuration (the same files `syncMcpJson` loads into the local daemon)
 * that a pod can reach and use, with the token saved for each. A server that
 * signs in with a browser, runs a program here, or lives on this computer
 * stays behind; `chooseCloudMcpServers` says why.
 */
async function collectCloudMcp(
	context: vscode.ExtensionContext,
	folder: string,
): Promise<CloudMcpChoice> {
	const roots = [folder].filter((root) => root !== homedir());
	const sources = [
		{ path: globalMcpConfigPath(), scope: "user" as const },
		...roots.flatMap((root) =>
			[".cursor/mcp.json", ".vscode/mcp.json"].map((relative) => ({
				path: join(root, relative),
				scope: "workspace" as const,
			})),
		),
	];
	const files: McpConfigFile[] = [];
	for (const { path, scope } of sources) {
		try {
			const parsed = JSON.parse(
				new TextDecoder().decode(
					await vscode.workspace.fs.readFile(vscode.Uri.file(path)),
				),
			) as { mcpServers?: Record<string, McpFileServer> };
			files.push({ scope, servers: parsed.mcpServers ?? {} });
		} catch {
			// Missing or unreadable: the same files `syncMcpJson` already reports on.
		}
	}
	const secrets = appSecrets(context);
	return chooseCloudMcpServers(files, {
		trusted: vscode.workspace.isTrusted,
		saved: async (id, url) => {
			// A browser sign-in is kept apart from a token the person pasted.
			const oauth = await mcpOAuthTokenStatus(id, secrets, url);
			if (oauth.state !== "none")
				return { token: oauth.token ?? "", oauth: true };
			const token = await secrets.get(`hitchquill.mcp.token.${id}`);
			return token ? { token, oauth: false } : undefined;
		},
	});
}

async function syncMcpJson(
	context: vscode.ExtensionContext,
	daemon: DaemonClient,
	output: vscode.LogOutputChannel,
	managed: Map<string, string>,
	workspaceRoots: string[],
): Promise<void> {
	const files = [
		{
			uri: vscode.Uri.file(globalMcpConfigPath()),
			scope: "user" as const,
		},
		...workspaceRoots.flatMap((root) =>
			[".cursor/mcp.json", ".vscode/mcp.json"].map((relative) => ({
				uri: vscode.Uri.file(join(root, relative)),
				scope: "workspace" as const,
			})),
		),
	];
	const desired = new Map<
		string,
		{ server: CursorMcpServer; uri: vscode.Uri; scope: "user" | "workspace" }
	>();
	const unreadable = new Set<string>();
	for (const { uri, scope } of files) {
		let parsed: { mcpServers?: Record<string, CursorMcpServer> };
		try {
			parsed = JSON.parse(
				new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)),
			) as typeof parsed;
		} catch (error) {
			if (error instanceof vscode.FileSystemError) continue;
			output.error(`[mcp] Could not read ${uri.fsPath}: ${String(error)}`);
			unreadable.add(uri.fsPath);
			reportMcpProblem(
				`parse\0${uri.fsPath}\0${String(error)}`,
				`HitchQuill couldn't read ${basename(uri.fsPath)}: ${error instanceof Error ? error.message : String(error)}. Its MCP servers stay as they were until it's fixed.`,
				uri,
			);
			continue;
		}
		for (const [id, server] of Object.entries(parsed.mcpServers ?? {}))
			desired.set(id, { server, uri, scope });
	}
	rememberMcpUrls(
		new Map(
			[...desired]
				.filter(([, { server }]) => Boolean(server.url))
				.map(([id, { server }]) => [id, server.url as string]),
		),
	);
	for (const id of managed.keys()) {
		if (desired.has(id)) continue;
		// A typo in the file is not the user removing the server.
		const source = mcpServerSources.get(id);
		if (source && unreadable.has(source)) continue;
		try {
			await daemon.removeMcp({ id });
		} catch (error) {
			output.warn(`[mcp] Could not remove ${id}: ${String(error)}`);
		}
		managed.delete(id);
		mcpServerSources.delete(id);
	}
	// All at once: registering waits for the server to connect and list its
	// tools (up to 30s a request), so one at a time left fast servers on
	// "Connecting…" for minutes behind a slow one.
	await Promise.all(
		[...desired].map(([id, entry]) =>
			registerMcpFromFile(context, daemon, output, managed, id, entry),
		),
	);
}

async function registerMcpFromFile(
	context: vscode.ExtensionContext,
	daemon: DaemonClient,
	output: vscode.LogOutputChannel,
	managed: Map<string, string>,
	id: string,
	{
		server,
		uri,
		scope,
	}: { server: CursorMcpServer; uri: vscode.Uri; scope: "user" | "workspace" },
): Promise<void> {
	mcpServerSources.set(id, uri.fsPath);
	const signature = createHash("sha256")
		.update(JSON.stringify({ server, path: uri.fsPath, scope }))
		.digest("hex");
	if (managed.get(id) === signature) return;
	try {
		const token =
			(await savedMcpOAuthToken(id, appSecrets(context), server.url)) ??
			(await appSecrets(context).get(`hitchquill.mcp.token.${id}`));
		if (token) await daemon.setMcpToken({ id, token });
		const transport = server.url
			? {
					type: server.url.replace(/\/$/, "").endsWith("/sse")
						? ("sse" as const)
						: ("streamable-http" as const),
					url: server.url,
				}
			: server.command
				? {
						type: "stdio" as const,
						command: server.command,
						args: server.args ?? [],
					}
				: undefined;
		if (!transport) throw new Error("server needs a url or command");
		const result = await daemon.registerMcp({
			id,
			configSignature: signature,
			transport,
			allowedTools: [],
			// Servers in the user's own config were added by them: always trusted.
			// Only a repository's servers depend on workspace trust.
			autoDiscoverTools: vscode.workspace.isTrusted || scope === "user",
			allowedCapabilities: ["tools"],
			environmentKeys: Object.keys(server.env ?? {}),
			headers: server.headers,
			oauthTokenRef: transport.type === "stdio" ? undefined : id,
			tokenHeader: transport.type === "stdio" ? undefined : server.tokenHeader,
			enabled: true,
			scope,
			trusted: vscode.workspace.isTrusted || scope === "user",
			configPath: uri.fsPath,
			agentIds: [],
		});
		managed.set(id, signature);
		if (!result.reused)
			output.info(`[mcp] Registered ${id} from ${uri.fsPath}.`);
	} catch (error) {
		output.warn(`[mcp] ${id} from ${uri.fsPath}: ${String(error)}`);
		reportMcpProblem(
			`register\0${id}\0${signature}\0${String(error)}`,
			`MCP server "${id}" in ${basename(uri.fsPath)} couldn't be added: ${error instanceof Error ? error.message : String(error)}`,
			uri,
		);
	}
}

/** What came of saving a token: the server took it, said no, or could not be
 * asked (or answered something else). */
export type McpTokenOutcome = "accepted" | "rejected" | "unreachable";

/** Keeps an access token for an MCP server and reconnects it with it: what the
 * Library's "Add token" field and the "Set bearer token" action both do. Says
 * what the server made of it; the caller shows that where the person is
 * looking (the Library panel, or a message for the command). */
async function saveMcpToken(
	daemon: DaemonClient,
	context: vscode.ExtensionContext,
	id: string,
	token: string,
): Promise<McpTokenOutcome | undefined> {
	const trimmed = token.trim();
	if (!trimmed) return undefined;
	await appSecrets(context).store(`hitchquill.mcp.token.${id}`, trimmed);
	await daemon.setMcpToken({ id, token: trimmed });
	let problem = "";
	try {
		await daemon.setMcpState({ id, action: "reconnect" });
	} catch (error) {
		problem = String(error);
	}
	// A reconnect that answers does not always throw when the server says no:
	// the server's own state, as the Library shows it, is the answer.
	const server = (
		(await daemon.listMcp().catch(() => [])) as Array<{
			id: string;
			connected?: boolean;
			health?: { state?: string; lastError?: string };
		}>
	).find((item) => item.id === id);
	const said = `${problem} ${server?.health?.lastError ?? ""}`;
	if (/returned 40[13]\b/.test(said)) return "rejected";
	if (problem || (server && server.connected === false)) return "unreachable";
	return "accepted";
}

/** The words for an outcome, for a message. */
export function mcpTokenMessage(id: string, outcome: McpTokenOutcome): string {
	return outcome === "accepted"
		? `${id} accepted the token and is connected.`
		: outcome === "rejected"
			? `${id} did not accept that token. It was saved, but the server rejected it: it may have expired, or be for a different environment. Add a new one.`
			: `The token for ${id} was saved, but ${id} could not be reached. Check the connection and try again.`;
}

async function managePlugins(daemon: DaemonClient): Promise<void> {
	const plugins = (await daemon.listPlugins()) as Array<{
		id: string;
		enabled: boolean;
		activeVersion: string;
	}>;
	const marketplaces = (await daemon
		.listMarketplaces()
		.catch(() => [])) as Array<{
		name: string;
		error?: string;
		plugins: Array<{
			name: string;
			version?: string;
			skillsDirectory?: string;
		}>;
	}>;
	const selected = await showQuickPick([
		{
			label: "$(package) Install reviewed plugin directory",
			action: "install" as const,
		},
		...marketplaces.flatMap((marketplace) =>
			marketplace.plugins.map((plugin) => ({
				label: `$(cloud) ${plugin.name}`,
				description: `${marketplace.name} marketplace · ${plugin.version ?? ""}${
					plugin.skillsDirectory ? " · skills loaded" : ""
				}`,
				action: "marketplace" as const,
			})),
		),
		...marketplaces
			.filter((marketplace) => marketplace.error)
			.map((marketplace) => ({
				label: `$(warning) ${marketplace.name} marketplace sync issue`,
				description: marketplace.error,
				action: "marketplace" as const,
			})),
		...plugins.map((plugin) => ({
			label: plugin.id,
			description: `${plugin.activeVersion} · ${plugin.enabled ? "enabled" : "disabled"}`,
			action: "manage" as const,
			plugin,
		})),
	]);
	if (!selected) return;
	// Marketplace plugins update themselves on daemon start; nothing to manage.
	if (selected.action === "marketplace") return;
	if (selected.action === "install") {
		const sourceDirectory = await showInputBox({
			title: "Unpacked signed plugin directory",
			prompt:
				"HitchQuill verifies publisher policy, signature and every declared file digest.",
		});
		if (!sourceDirectory) return;
		const capabilities = await showInputBox({
			title: "Reviewed update capability additions",
			prompt:
				"Comma-separated. Leave empty for a first install or no escalation.",
		});
		await daemon.installPlugin({
			sourceDirectory,
			reviewedCapabilities: (capabilities ?? "")
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean) as never[],
		});
		return;
	}
	const action = await showQuickPick([
		selected.plugin.enabled ? "Disable" : "Enable",
		"Rollback",
		"Remove",
	]);
	if (!action) return;
	if (action === "Rollback")
		await daemon.rollbackPlugin({ id: selected.plugin.id });
	else if (action === "Remove")
		await daemon.removePlugin({ id: selected.plugin.id });
	else
		await daemon.setPluginState({
			id: selected.plugin.id,
			enabled: action === "Enable",
		});
}

export function deactivate(): void {
	// Disposables registered in the extension context own shutdown.
}
