import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { agentsPollDelay } from "./agentsPoll";
import { showForm, showInputBox, showQuickPick } from "./dialogs";
import type { DaemonClient } from "./rpc";

export type AgentRun = {
	id: string;
	parentRunId: string;
	definitionId: string;
	objective: string;
	mode: "foreground" | "background";
	status: string;
	model?: string;
	worktreePath?: string;
	result?: string;
	error?: string;
	createdAt: string;
};

export class AgentsTree
	implements vscode.TreeDataProvider<AgentNode>, vscode.Disposable
{
	private readonly changed = new vscode.EventEmitter<AgentNode | undefined>();
	readonly onDidChangeTreeData = this.changed.event;
	private runs: AgentRun[] = [];
	private timer?: NodeJS.Timeout;
	private disposed = false;
	private loaded = false;

	/** `poll: false` is for a chat list of another repository, which has no
	 * Agents view to keep fresh. */
	constructor(
		private readonly daemon: DaemonClient,
		private readonly options: { poll?: boolean; publishContext?: boolean } = {},
	) {
		if (options.poll === false) return;
		this.schedule();
	}

	/** The next refresh: quick while a run could still change, slow otherwise
	 * (see agentsPoll.ts). */
	private schedule(): void {
		if (this.disposed) return;
		this.timer = setTimeout(
			() => void this.refresh().finally(() => this.schedule()),
			// The list starts empty, which would look idle: load it promptly once.
			this.loaded
				? agentsPollDelay(this.runs, vscode.window.state?.focused ?? true)
				: 2_000,
		);
		this.loaded = true;
		this.timer.unref();
	}

	private publishContext(key: string, value: boolean): void {
		if (this.options.publishContext === false) return;
		void vscode.commands.executeCommand("setContext", key, value);
	}

	async refresh(): Promise<void> {
		try {
			// Compact: a status view needs who and how it ended, not every full
			// report; "View output" fetches the whole run.
			this.runs = (await this.daemon.listSubagents(undefined, {
				compact: true,
			})) as AgentRun[];
			this.changed.fire(undefined);
			this.publishContext("hitchquill.hasAgents", this.runs.length > 0);
		} catch {
			// The daemon may be disconnected; keep the last authoritative snapshot.
		}
	}

	getTreeItem(node: AgentNode): vscode.TreeItem {
		return node;
	}

	/** Newest-first subagent runs for the Library webview and the tree. */
	list(): AgentRun[] {
		return this.runs
			.slice()
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}

	getChildren(): AgentNode[] {
		return this.list().map((run) => new AgentNode(run));
	}

	/** Definitions (built-in and portable custom agents) a run can start from. */
	async catalog(): Promise<{
		definitions: Array<{
			id: string;
			name: string;
			kind?: string;
			readOnly?: boolean;
			description?: string;
			instructions?: string;
		}>;
		custom: Array<{ id: string; name: string; scope: string; path: string }>;
		diagnostics: Array<{ path: string; message: string }>;
	}> {
		const [definitions, custom] = await Promise.all([
			this.daemon.listSubagentDefinitions(),
			(
				this.daemon.listCustomAgents() as unknown as Promise<{
					agents: Array<{
						definition: Record<string, unknown>;
						path: string;
						scope: string;
					}>;
					diagnostics: Array<{ path: string; message: string }>;
				}>
			).catch(() => ({ agents: [], diagnostics: [] })),
		]);
		return {
			definitions: definitions.map((definition) => ({
				id: definition.id,
				name: definition.name,
				kind: definition.kind,
				readOnly: definition.readOnly,
				...(definition.description
					? { description: definition.description }
					: {}),
				instructions: definition.instructions,
			})),
			custom: custom.agents.map((agent) => ({
				id: String(agent.definition.id ?? ""),
				name: String(agent.definition.name ?? agent.definition.id ?? ""),
				scope: agent.scope,
				path: agent.path,
			})),
			diagnostics: custom.diagnostics,
		};
	}

	/** Starts a background run. With a definition id (from Library) the
	 * definition picker is skipped; the objective is always asked for. */
	async start(definitionId?: string): Promise<void> {
		const definitions = await this.daemon.listSubagentDefinitions();
		const preselected = definitionId
			? definitions.find((definition) => definition.id === definitionId)
			: undefined;
		const form = await showForm({
			title: preselected
				? `Start ${preselected.name}`
				: "Start a HitchQuill subagent",
			prompt: "Runs in the background in its own worktree.",
			accept: "Start",
			fields: [
				...(preselected
					? []
					: [
							{
								id: "definition",
								label: "Agent",
								type: "select" as const,
								value: definitions[0]?.id,
								options: definitions.map((definition) => ({
									value: definition.id,
									label: definition.name,
									description: definition.readOnly
										? "read-only"
										: definition.kind,
								})),
							},
						]),
				{
					id: "objective",
					label: "Objective",
					hint: "What the agent should do, and what done looks like.",
					type: "textarea" as const,
					rows: 6,
				},
			],
		});
		if (!form) return;
		const selected = {
			definition:
				preselected ??
				definitions.find((definition) => definition.id === form.definition) ??
				definitions[0],
		};
		if (!selected.definition) return;
		const objective = form.objective;
		await this.daemon.startSubagent({
			commandId: randomUUID(),
			parentRunId: "agents-window",
			definitionId: selected.definition.id,
			objective: objective.trim(),
			mode: "background",
			// Definitions may require isolation; defaulting all manually started
			// agents to a worktree keeps a UI caller from weakening that boundary.
			isolateWorktree: true,
		});
		await this.refresh();
	}

	async cancel(target: AgentNode | string | undefined): Promise<void> {
		const run =
			target instanceof AgentNode
				? target.run
				: this.runs.find((candidate) => candidate.id === target);
		if (!run || !["queued", "running", "waiting-approval"].includes(run.status))
			return;
		await this.daemon.cancelSubagent(run.id);
		await this.refresh();
	}

	/** Local portable-agent management is deliberately daemon-backed so policy
	 * validation and the persisted catalog are the same as execution. */
	async manageCustomAgents(agentId?: string): Promise<void> {
		const catalog = (await this.daemon.listCustomAgents()) as {
			agents: Array<{
				definition: Record<string, unknown>;
				path: string;
				scope: string;
			}>;
			diagnostics: Array<{ path: string; message: string }>;
		};
		const preselected = agentId
			? catalog.agents.find((agent) => agent.definition.id === agentId)
			: undefined;
		const selected = preselected
			? {
					label: String(preselected.definition.name ?? agentId),
					action: "existing" as const,
					agent: preselected,
				}
			: await showQuickPick<{
					label: string;
					description?: string;
					action: "create" | "existing";
					agent?: {
						definition: Record<string, unknown>;
						path: string;
						scope: string;
					};
				}>(
					[
						{
							label: "$(new-file) Create portable custom agent",
							action: "create" as const,
						},
						...catalog.agents.map((agent) => ({
							label: agent.definition.name as string,
							description: `${agent.scope} · ${agent.path}`,
							action: "existing" as const,
							agent,
						})),
					],
					{
						title: "HitchQuill custom agents",
						placeHolder: catalog.diagnostics.length
							? `${catalog.diagnostics.length} invalid custom agent file(s); open output for details.`
							: "Choose an agent to edit or duplicate",
					},
				);
		if (!selected) return;
		if (selected.action === "create") {
			await this.editCustomAgent();
			return;
		}
		const choice = await showQuickPick(["Edit", "Duplicate", "Validate"], {
			title: String(selected.label),
		});
		if (!choice) return;
		const definition = selected.agent?.definition;
		if (choice === "Validate") {
			await this.daemon.validateCustomAgent({
				agent: { schemaVersion: 1, ...definition },
			});
			void vscode.window.showInformationMessage(
				"Custom agent is valid under the active HitchQuill policy.",
			);
			return;
		}
		if (choice === "Duplicate") {
			const newId = await showInputBox({
				title: "New custom-agent id",
				validateInput: (value) =>
					/^[a-zA-Z0-9._-]+$/.test(value)
						? undefined
						: "Use letters, numbers, '.', '_' or '-'.",
			});
			if (!newId) return;
			await this.daemon.duplicateCustomAgent({
				id: String(definition?.id),
				newId,
			});
			void vscode.window.showInformationMessage(
				`Duplicated custom agent as ${newId}.`,
			);
			return;
		}
		await this.editCustomAgent({ schemaVersion: 1, ...definition });
	}

	private async editCustomAgent(
		initial?: Record<string, unknown>,
	): Promise<void> {
		const template = initial ?? {
			schemaVersion: 1,
			id: "repository-review",
			name: "Repository review",
			instructions: "Review the requested change and report evidence.",
			tools: ["read", "search", "process"],
			mcpServers: [],
			skills: [],
			readOnly: true,
			executionProfile: "read-only",
			permissionMode: "auto",
			requireIsolation: true,
			reasoningEffort: "medium",
			maxTokens: 16000,
			maxRuntimeMs: 900000,
		};
		const form = await showForm({
			title: "Portable custom agent",
			prompt: "Saved under .hitchquill/agents after policy validation.",
			accept: "Save",
			fields: [
				{
					id: "json",
					label: "Agent definition (JSON)",
					type: "textarea",
					rows: 16,
					code: true,
					value: JSON.stringify(template, null, 2),
				},
			],
			validate: (values) => {
				try {
					const parsed = JSON.parse(values.json ?? "");
					return parsed && typeof parsed === "object" && !Array.isArray(parsed)
						? undefined
						: { json: "The definition must be a JSON object." };
				} catch (error) {
					return { json: `Not valid JSON: ${(error as Error).message}` };
				}
			},
		});
		if (!form) return;
		const text = form.json;
		let agent: unknown;
		try {
			agent = JSON.parse(text);
		} catch {
			void vscode.window.showErrorMessage("Custom agent must be valid JSON.");
			return;
		}
		await this.daemon.saveCustomAgent({ agent: agent as never });
		void vscode.window.showInformationMessage(
			"Custom agent saved and available for new runs.",
		);
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.changed.dispose();
	}
}

export class AgentNode extends vscode.TreeItem {
	constructor(readonly run: AgentRun) {
		super(
			run.objective.length > 60
				? `${run.objective.slice(0, 57)}…`
				: run.objective,
			vscode.TreeItemCollapsibleState.None,
		);
		this.description = `${run.definitionId} · ${run.status}`;
		this.tooltip = [
			`Agent: ${run.definitionId}`,
			`Mode: ${run.mode}`,
			`Status: ${run.status}`,
			run.model ? `Model: ${run.model}` : undefined,
			run.worktreePath ? `Worktree: ${run.worktreePath}` : undefined,
			run.result ? `Result: ${run.result}` : undefined,
			run.error ? `Error: ${run.error}` : undefined,
		]
			.filter(Boolean)
			.join("\n");
		this.contextValue = `hitchquillAgent.${run.status}`;
		this.iconPath = new vscode.ThemeIcon(iconFor(run.status));
	}
}

function iconFor(status: string): string {
	if (status === "completed") return "pass";
	if (status === "failed") return "error";
	if (status === "cancelled") return "circle-slash";
	if (status === "waiting-approval") return "shield";
	return "sync~spin";
}
