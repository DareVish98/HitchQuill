import type { SkillListResult } from "@hitchquill/protocol";
import * as vscode from "vscode";
import { showForm, showModalWarning } from "./dialogs";
import type { DaemonClient } from "./rpc";

export type Skill = SkillListResult["skills"][number];
/** A tree node, a skill id from the Library webview, or nothing. */
type SkillTarget = SkillNode | string | undefined;

export class SkillsTree
	implements vscode.TreeDataProvider<SkillNode>, vscode.Disposable
{
	private readonly changed = new vscode.EventEmitter<SkillNode | undefined>();
	readonly onDidChangeTreeData = this.changed.event;
	private skills: Skill[] = [];
	private readonly timer: NodeJS.Timeout;
	private readonly watcher: vscode.FileSystemWatcher | undefined;
	private refreshTimer: NodeJS.Timeout | undefined;

	constructor(
		private readonly daemon: DaemonClient,
		private readonly onSkillsChanged?: (skills: Skill[]) => void,
	) {
		this.timer = setInterval(() => void this.refresh(), 15_000);
		this.timer.unref();
		const root = vscode.workspace.workspaceFolders?.[0];
		if (root) {
			this.watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(
					root,
					"{.hitchquill,.agents,.claude,.cursor}/skills/**/SKILL.md",
				),
			);
			const scheduleRefresh = () => {
				if (this.refreshTimer) clearTimeout(this.refreshTimer);
				this.refreshTimer = setTimeout(() => void this.refresh(), 25);
			};
			this.watcher.onDidCreate(scheduleRefresh);
			this.watcher.onDidChange(scheduleRefresh);
			this.watcher.onDidDelete(scheduleRefresh);
		}
		void this.refresh();
	}

	async refresh(): Promise<void> {
		if (!this.daemon.running) return;
		try {
			const { skills } = await this.daemon.listSkills();
			this.skills = skills;
			this.changed.fire(undefined);
			this.onSkillsChanged?.(skills);
			void vscode.commands.executeCommand(
				"setContext",
				"hitchquill.hasSkills",
				this.skills.length > 0,
			);
		} catch {
			// Keep the last known list while the daemon is unavailable.
		}
	}

	/** Sorted skills for the Library webview and the tree. */
	list(): Skill[] {
		return this.skills.slice().sort((a, b) => a.name.localeCompare(b.name));
	}

	private resolve(target: SkillTarget): Skill | undefined {
		if (target instanceof SkillNode) return target.skill;
		if (typeof target === "string")
			return this.skills.find((skill) => skill.id === target);
		return undefined;
	}

	getTreeItem(node: SkillNode): vscode.TreeItem {
		return node;
	}

	getChildren(): SkillNode[] {
		return this.list().map((skill) => new SkillNode(skill));
	}

	async open(target: SkillTarget): Promise<void> {
		const skill = this.resolve(target);
		if (!skill) return;
		await vscode.window.showTextDocument(vscode.Uri.file(skill.path), {
			preview: false,
		});
	}

	async toggleEnabled(target: SkillTarget, enabled?: boolean): Promise<void> {
		const skill = this.resolve(target);
		if (!skill) return;
		await this.daemon.setSkillState({
			id: skill.id,
			enabled: enabled ?? !skill.enabled,
		});
		await this.refresh();
	}

	async reviewTrust(target: SkillTarget): Promise<void> {
		const skill = this.resolve(target);
		if (!skill) return;
		const decision = await showModalWarning(
			`Trust skill "${skill.name}" ${skill.version}? Review ${skill.path} and its listed resources first.`,
			{ modal: true },
			"Trust",
			"Block",
		);
		if (!decision) return;
		await this.daemon.setSkillState({
			id: skill.id,
			trusted: decision === "Trust",
		});
		await this.refresh();
	}

	async create(): Promise<void> {
		const form = await showForm({
			title: "Create HitchQuill skill",
			prompt: "A skill is a Markdown file of instructions HitchQuill can load.",
			accept: "Create",
			fields: [
				{
					id: "id",
					label: "Skill id",
					hint: "Letters, numbers, '.', '_' or '-'. Used as the folder name.",
					type: "text",
				},
				{
					id: "name",
					label: "Name",
					hint: "Shown in the Library. Defaults to the id.",
					type: "text",
					optional: true,
				},
			],
			validate: (values) =>
				/^[a-zA-Z0-9._-]+$/.test(values.id ?? "")
					? undefined
					: { id: "Use a portable id: letters, numbers, '.', '_' or '-'." },
		});
		if (!form) return;
		const id = form.id.trim();
		const name = form.name?.trim() || id;
		await this.daemon.createSkill({
			id,
			name,
			description: "",
			version: "0.1.0",
			dependencies: [],
			content: `# ${name}\n\nDescribe when and how this skill should be used.`,
		});
		await this.refresh();
		const created = this.skills.find((skill) => skill.id === id);
		if (created) await this.open(created.id);
	}

	dispose(): void {
		clearInterval(this.timer);
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.watcher?.dispose();
		this.changed.dispose();
	}
}

export class SkillNode extends vscode.TreeItem {
	constructor(readonly skill: Skill) {
		super(skill.name, vscode.TreeItemCollapsibleState.None);
		this.description = `${skill.scope} · ${skill.version} · ${skill.status}`;
		this.tooltip = `${skill.description}\n\n${skill.path}\nDependencies: ${skill.dependencies.join(", ") || "none"}\nDigest: ${skill.manifestDigest ?? "unavailable"}${skill.diagnostics.length ? `\n${skill.diagnostics.join("\n")}` : ""}`;
		this.iconPath = new vscode.ThemeIcon(
			skill.status === "ready"
				? "verified-filled"
				: skill.status === "disabled"
					? "circle-slash"
					: "warning",
		);
		this.contextValue = `hitchquillSkill.${skill.enabled ? "enabled" : "disabled"}.${skill.trusted ? "trusted" : "untrusted"}`;
		this.command = {
			command: "hitchquill.skills.open",
			title: "Open Skill",
			arguments: [this],
		};
	}
}
