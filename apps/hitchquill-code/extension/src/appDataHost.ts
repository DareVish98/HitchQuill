import { homedir } from "node:os";
import * as vscode from "vscode";
import {
	type AppDataName,
	type AppDataRequest,
	type AppDataSources,
	answerAppData,
	type CloudFacts,
	type LibraryEntry,
	type ScheduledFacts,
	type SettingFact,
} from "./appData";
import { budgetService } from "./budgetService";
import type { CloudView } from "./cloudTasks";
import { currentEdition, isBusiness } from "./edition";
import type { AgentEvent } from "./rpc";
import type { UsageSnapshot } from "./usage";

/** A run as the Scheduled tab's snapshot carries it. */
type ScheduledRunSnapshot = {
	id: string;
	status: string;
	kind: string;
	startedAt: string;
	finishedAt?: string;
	reason?: string;
	result?: string;
	mergeRequestUrl?: string;
	costMicros?: number;
};

/** What the data tools read from. Each is what the app's own views read. */
export type AppDataHostDeps = {
	context: vscode.ExtensionContext;
	usage: {
		snapshot(): UsageSnapshot;
		refresh(force?: boolean): Promise<void>;
	};
	daemon: {
		running: boolean;
		daemonHealth(): Promise<{
			uptimeMs: number;
			pressure: string;
			warnings: string[];
			chats: Array<{ state: string }>;
		}>;
		listPlugins(): Promise<unknown[]>;
	};
	cloud: { refresh(): Promise<void>; view(): CloudView };
	chats: { openChatCount(): number };
	skills: {
		list(): Array<{
			name: string;
			description: string;
			enabled: boolean;
			scope: string;
			status: string;
		}>;
	};
	agents: {
		catalog(): Promise<{
			definitions: Array<{
				id: string;
				name: string;
				kind?: string;
				readOnly?: boolean;
				description?: string;
			}>;
			custom?: Array<{ id?: string; name?: string; description?: string }>;
		}>;
	};
	mcps: { list(): Array<{ id: string; state: string; tools: string[] }> };
	scheduled: {
		snapshot(): Promise<{
			tasks: Array<{
				id: string;
				name: string;
				prompt: string;
				folder?: string;
				folderName: string;
				place: "computer" | "cloud";
				schedule?: { timezone?: string };
				when: string;
				next?: string;
				enabled: boolean;
				permissions: "read-only" | "trusted";
				postMessages?: boolean;
				model?: string;
				effort?: string;
				chatMode?: "new" | "existing" | "none";
				chatId?: string;
				chatTitle?: string;
				filingFolderId?: string;
				notify?: string;
				spendCapUsd?: number;
				webhook?: boolean;
				webhookFilter?: string;
				pausedReason?: string;
				notice?: string;
				retryAt?: string;
				costMicros30d?: number;
				last?: ScheduledRunSnapshot;
				runs?: ScheduledRunSnapshot[];
			}>;
			chatFolders?: Array<{
				project: string;
				folders: Array<{ id: string; label: string }>;
			}>;
		}>;
	};
	edition: {
		snapshot(): {
			entries: Array<{
				kind: string;
				name: string;
				description: string;
				enabled: boolean;
			}>;
		};
	};
};

const wait = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Gives a refresh a few seconds, then carries on with what there is. */
const within = (work: Promise<unknown>, ms: number) =>
	Promise.race([work.catch(() => undefined), wait(ms)]);

/** The settings HitchQuill contributes, with where each value comes from. */
function contributedSettings(context: vscode.ExtensionContext): SettingFact[] {
	const raw = (
		context.extension.packageJSON as {
			contributes?: { configuration?: unknown };
		}
	).contributes?.configuration;
	const sections = Array.isArray(raw) ? raw : raw ? [raw] : [];
	const config = vscode.workspace.getConfiguration();
	const facts: SettingFact[] = [];
	for (const section of sections as Array<{
		properties?: Record<
			string,
			{ description?: string; markdownDescription?: string }
		>;
	}>) {
		for (const [key, schema] of Object.entries(section.properties ?? {})) {
			const found = config.inspect(key);
			if (!found) continue;
			const source =
				found.workspaceFolderValue !== undefined ||
				found.workspaceValue !== undefined
					? "workspace"
					: found.globalValue !== undefined
						? "user"
						: "default";
			facts.push({
				key,
				description: schema.description ?? schema.markdownDescription,
				value:
					found.workspaceFolderValue ??
					found.workspaceValue ??
					found.globalValue ??
					found.defaultValue,
				defaultValue: found.defaultValue,
				source,
			});
		}
	}
	return facts.sort((a, b) => a.key.localeCompare(b.key));
}

export function appDataSources(deps: AppDataHostDeps): AppDataSources {
	return {
		async usage() {
			let snapshot = deps.usage.snapshot();
			if (snapshot.state === "loading" || snapshot.state === "preview") {
				await within(deps.usage.refresh(false), 8_000);
				snapshot = deps.usage.snapshot();
			}
			return { snapshot, home: homedir() };
		},

		async status() {
			const config = vscode.workspace.getConfiguration("hitchquill");
			const budget = budgetService()?.status;
			const view = deps.cloud.view();
			let daemon: Awaited<ReturnType<AppDataSourcesStatus>>["daemon"] = {
				state: deps.daemon.running ? "unknown" : "disconnected",
			};
			try {
				const health = await deps.daemon.daemonHealth();
				daemon = {
					state: "connected",
					uptimeMs: health.uptimeMs,
					pressure: health.pressure,
					warnings: health.warnings,
					runningChats: health.chats.filter((chat) => chat.state === "running")
						.length,
				};
			} catch {
				// Not answering: the state says so.
			}
			return {
				version: String(
					(deps.context.extension.packageJSON as { version?: string })
						.version ?? "",
				),
				edition: currentEdition(),
				daemon,
				signedIn:
					view.state === "signed-out" ||
					(view.state === "unavailable" && view.fix === "sign-in")
						? false
						: view.state === "ready"
							? true
							: undefined,
				budget: budget
					? {
							limitUsd: Number(budget.limitMicros) / 1e6,
							usedUsd: Number(budget.usedMicros) / 1e6,
							usedPercent: budget.usedPercent,
							level: budget.level,
							resetsAt: budget.resetsAt,
						}
					: budgetService()
						? null
						: undefined,
				model:
					config.get<string>("defaultModel") ||
					config.get<string>("model") ||
					undefined,
				provider:
					vscode.workspace
						.getConfiguration("hitchquill.provider")
						.get<string>("kind") || undefined,
				workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map(
					(folder) => folder.name,
				),
				openChats: deps.chats.openChatCount(),
				runningCloudTasks: isBusiness()
					? undefined
					: view.tasks.filter((task) => task.live).length,
			};
		},

		async cloud(scope, chatId): Promise<CloudFacts> {
			if (isBusiness()) return { state: "business", rows: [] };
			await within(deps.cloud.refresh(), 5_000);
			const view = deps.cloud.view();
			if (view.state !== "ready")
				return {
					state: view.state,
					...(view.message ? { message: view.message } : {}),
					rows: [],
				};
			// Status only: no activity, no log, no error text, no objective.
			const rows = view.tasks
				.filter((task) => scope === "mine" || task.fromChat === chatId)
				.map((task) => ({
					title: task.title,
					status: task.status,
					label: task.label,
					live: task.live,
					branch: task.branch,
					...(task.spend ? { spend: task.spend } : {}),
					...(task.createdAt ? { createdAt: task.createdAt } : {}),
					...(task.mergeRequestUrl
						? { mergeRequestUrl: task.mergeRequestUrl }
						: {}),
					...(task.fromChat ? { fromChat: task.fromChat } : {}),
					hidden: task.hidden,
				}));
			return { state: "ready", rows };
		},

		async library(kind) {
			const entries: LibraryEntry[] = [];
			const notes: string[] = [];
			const want = (name: string) => kind === "all" || kind === name;
			if (want("skills")) {
				for (const skill of deps.skills.list())
					entries.push({
						kind: "skill",
						name: skill.name,
						description: skill.description,
						enabled: skill.enabled,
						detail: `${skill.scope}${skill.status === "ready" ? "" : `, ${skill.status}`}`,
					});
				for (const entry of deps.edition.snapshot().entries)
					if (entry.kind === "skill")
						entries.push({
							kind: "skill",
							name: entry.name,
							description: entry.description,
							enabled: entry.enabled,
							detail: "team catalog",
						});
			}
			if (want("connectors")) {
				for (const server of deps.mcps.list())
					entries.push({
						kind: "connector",
						name: server.id,
						detail: `${server.state}${server.tools.length ? `, ${server.tools.length} tools` : ""}`,
					});
				for (const entry of deps.edition.snapshot().entries)
					if (entry.kind === "mcp")
						entries.push({
							kind: "connector",
							name: entry.name,
							description: entry.description,
							enabled: entry.enabled,
							detail: "team catalog",
						});
			}
			if (want("agents")) {
				if (!deps.daemon.running)
					notes.push(
						"The agent daemon is not running, so agents are not listed.",
					);
				else {
					const catalog = await deps.agents.catalog().catch(() => undefined);
					for (const definition of catalog?.definitions ?? [])
						entries.push({
							kind: "agent",
							name: definition.name,
							...(definition.description
								? { description: definition.description }
								: {}),
							detail: `${definition.kind ?? "built in"}${definition.readOnly ? ", read only" : ""}`,
						});
					for (const custom of catalog?.custom ?? [])
						if (custom.name)
							entries.push({
								kind: "agent",
								name: custom.name,
								...(custom.description
									? { description: custom.description }
									: {}),
								detail: "custom",
							});
				}
			}
			if (want("plugins")) {
				if (!deps.daemon.running)
					notes.push(
						"The agent daemon is not running, so plugins are not listed.",
					);
				else {
					const plugins = (await deps.daemon
						.listPlugins()
						.catch(() => [])) as Array<{
						id?: string;
						enabled?: boolean;
						activeVersion?: string;
					}>;
					for (const plugin of plugins)
						if (plugin.id)
							entries.push({
								kind: "plugin",
								name: plugin.id,
								enabled: plugin.enabled,
								...(plugin.activeVersion
									? { detail: `version ${plugin.activeVersion}` }
									: {}),
							});
				}
			}
			return { entries, notes };
		},

		settings: () => contributedSettings(deps.context),

		async scheduled(): Promise<ScheduledFacts> {
			try {
				const { tasks, chatFolders } = await deps.scheduled.snapshot();
				return {
					state: "ready",
					rows: tasks.map((task) => ({
						id: task.id,
						name: task.name,
						when: task.when,
						place: task.place,
						enabled: task.enabled,
						permissions: task.permissions,
						folderName: task.folderName,
						...(task.folder ? { folder: task.folder } : {}),
						...(task.schedule?.timezone
							? { timezone: task.schedule.timezone }
							: {}),
						...(task.next ? { next: task.next } : {}),
						...(task.last
							? {
									lastStatus: task.last.status,
									lastAt: task.last.startedAt,
									...(task.last.reason ? { lastReason: task.last.reason } : {}),
								}
							: {}),
						...(task.postMessages ? { postMessages: true } : {}),
						...(task.model ? { model: task.model } : {}),
						...(task.effort ? { effort: task.effort } : {}),
						chatMode: task.chatMode ?? "new",
						...(task.chatId ? { chatId: task.chatId } : {}),
						...(task.chatTitle ? { chatTitle: task.chatTitle } : {}),
						...(task.filingFolderId
							? { filingFolderId: task.filingFolderId }
							: {}),
						...(task.notify ? { notify: task.notify } : {}),
						...(task.spendCapUsd ? { spendCapUsd: task.spendCapUsd } : {}),
						...(task.webhook
							? { webhook: true, webhookFilter: task.webhookFilter ?? "any" }
							: {}),
						...(task.pausedReason ? { pausedReason: task.pausedReason } : {}),
						...(task.notice ? { notice: task.notice } : {}),
						...(task.retryAt ? { retryAt: task.retryAt } : {}),
						...(task.costMicros30d
							? { costMicros30d: task.costMicros30d }
							: {}),
						promptText: task.prompt,
						runs: (task.runs ?? []).slice(0, 10).map((run) => {
							// The latest run's answer is read from its chat for the tab.
							const result =
								run.result ??
								(task.last && run.id === task.last.id
									? task.last.result
									: undefined);
							return {
								status: run.status,
								kind: run.kind,
								startedAt: run.startedAt,
								...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
								...(run.reason ? { reason: run.reason } : {}),
								...(run.costMicros ? { costMicros: run.costMicros } : {}),
								...(result ? { result } : {}),
								...(run.mergeRequestUrl
									? { mergeRequestUrl: run.mergeRequestUrl }
									: {}),
							};
						}),
					})),
					...(chatFolders?.length
						? {
								chatFolders: chatFolders.map((project) => ({
									project: project.project,
									folders: project.folders,
								})),
							}
						: {}),
				};
			} catch (error) {
				return {
					state: "unavailable",
					message: error instanceof Error ? error.message : String(error),
					rows: [],
				};
			}
		},
	};
}

type AppDataSourcesStatus = AppDataSources["status"];

/** Answers the agent's `app_data_request` events (through the same
 * app-view/answer as app_view). The chat is the session the event came from. */
export function answerAppDataRequests(
	daemon: {
		onUpdate(
			listener: (sessionId: string, runId: string, event: AgentEvent) => void,
		): vscode.Disposable;
		answerAppView(
			sessionId: string,
			runId: string,
			requestId: string,
			text: string,
		): Promise<void>;
	},
	sources: AppDataSources,
): vscode.Disposable {
	return daemon.onUpdate((sessionId, runId, event) => {
		if (event.type !== "app_data_request") return;
		const request: AppDataRequest = {
			name: event.name as AppDataName,
			chatId: sessionId,
			...(event.groupBy ? { groupBy: event.groupBy } : {}),
			...(event.range ? { range: event.range } : {}),
			...(event.query ? { query: event.query } : {}),
			...(event.limit !== undefined ? { limit: event.limit } : {}),
			...(event.scope ? { scope: event.scope } : {}),
			...(event.kind ? { kind: event.kind } : {}),
			...(event.task ? { task: event.task } : {}),
		};
		void answerAppData(sources, request)
			.then((text) =>
				daemon.answerAppView(
					sessionId,
					runId,
					event.requestId,
					text.slice(0, 60_000),
				),
			)
			.catch(() => undefined);
	});
}
