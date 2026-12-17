import { createHash, randomUUID, verify } from "node:crypto";
import {
	copyFile,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import type { SubagentDefinition } from "./agents.js";

export type RuleSource = {
	path: string;
	scope: "team" | "user" | "project" | "nested";
	format:
		| "hitchquill"
		| "agents-md"
		| "claude-md"
		| "gemini-md"
		| "copilot-instructions"
		| "cursor-rules";
	content: string;
	precedence: number;
};

export async function resolveRules(input: {
	workspaceRoot: string;
	targetPath: string;
	userRules?: RuleSource[];
	teamRules?: RuleSource[];
}): Promise<RuleSource[]> {
	const root = await realpath(input.workspaceRoot);
	const target = resolve(root, input.targetPath);
	if (target !== root && !target.startsWith(`${root}${sep}`))
		throw new Error("rule target is outside workspace");
	const directories: string[] = [];
	let cursor = (await stat(target).catch(() => undefined))?.isDirectory()
		? target
		: dirname(target);
	while (cursor === root || cursor.startsWith(`${root}${sep}`)) {
		directories.unshift(cursor);
		if (cursor === root) break;
		cursor = dirname(cursor);
	}
	const project: RuleSource[] = [];
	const loadedInstructionFiles = new Set<string>();
	for (const [depth, directory] of directories.entries()) {
		for (const [name, format] of [
			["AGENTS.md", "agents-md"],
			["CLAUDE.md", "claude-md"],
			["GEMINI.md", "gemini-md"],
		] as const) {
			const content = await readOptionalWithin(root, resolve(directory, name));
			if (content !== undefined) {
				const source = await realpath(resolve(directory, name));
				if (loadedInstructionFiles.has(source)) continue;
				loadedInstructionFiles.add(source);
				project.push({
					path: relative(root, resolve(directory, name)) || name,
					scope: depth === 0 ? "project" : "nested",
					format,
					content,
					precedence: RULE_PRECEDENCE.project + depth,
				});
			}
		}
	}
	// Widely-used root instruction files do not have directory scope.  They are
	// still applied after generic repository rules and before nested files.
	for (const [path, format] of [
		[".github/copilot-instructions.md", "copilot-instructions"],
		[".cursorrules", "cursor-rules"],
	] as const) {
		const content = await readOptionalWithin(root, resolve(root, path));
		if (content !== undefined)
			project.push({
				path,
				scope: "project",
				format,
				content,
				precedence: RULE_PRECEDENCE.project + 0.5,
			});
	}
	for (const rulesDirectory of [".hitchquill/rules", ".cursor/rules"]) {
		const directory = resolve(root, rulesDirectory);
		for (const name of await listOptionalWithin(root, directory)) {
			if (!/\.(?:md|mdc)$/i.test(name)) continue;
			const path = resolve(directory, name);
			const content = await readOptionalWithin(root, path);
			if (content === undefined) continue;
			project.push({
				path: relative(root, path),
				scope: "project",
				format: "hitchquill",
				content,
				precedence: RULE_PRECEDENCE.repositoryRules,
			});
		}
	}
	return [
		...(input.userRules ?? []).map((rule) => ({
			...rule,
			scope: "user" as const,
			precedence: RULE_PRECEDENCE.user,
		})),
		...project,
		...(input.teamRules ?? []).map((rule) => ({
			...rule,
			scope: "team" as const,
			precedence: RULE_PRECEDENCE.team,
		})),
	].sort((a, b) => a.precedence - b.precedence || a.path.localeCompare(b.path));
}

/** The explicit order in which instruction files are applied. Later entries win. */
export const RULE_PRECEDENCE = {
	user: 100,
	repositoryRules: 190,
	project: 200,
	nested: 201,
	team: 1_000,
} as const;

export type CustomAgentDiagnostic = {
	path: string;
	severity: "error" | "warning";
	message: string;
};

export type PortableCustomAgent = {
	schemaVersion: 1;
	id: string;
	name: string;
	description?: string;
	instructions: string;
	tools: string[];
	mcpServers?: string[];
	skills?: string[];
	readOnly: boolean;
	executionProfile?: "read-only" | "verifier" | "writable";
	permissionMode?: "auto" | "acceptEdits" | "bypass";
	requireIsolation?: boolean;
	defaultModel?: string;
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
	maxTokens: number;
	maxRuntimeMs: number;
};

export type CustomAgentPolicy = {
	allowedTools?: string[];
	allowedMcpServers?: string[];
	allowedSkills?: string[];
	allowedModels?: string[];
	allowedPermissionModes?: Array<"auto" | "acceptEdits" | "bypass">;
	maxReasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
	requireIsolation?: boolean;
	maxExecutionProfile?: "read-only" | "verifier" | "writable";
	maxTokens?: number;
	maxRuntimeMs?: number;
};

export type DiscoveredCustomAgent = {
	definition: SubagentDefinition;
	path: string;
	scope: "project" | "user" | "team";
	precedence: number;
};

export type CustomAgentDiscovery = {
	agents: DiscoveredCustomAgent[];
	diagnostics: CustomAgentDiagnostic[];
};

/**
 * Discovers portable JSON agents.  Project agents live in .hitchquill/agents;
 * callers may additionally provide user/team roots.  A higher-precedence
 * definition with the same id replaces a lower-precedence definition, while a
 * malformed file never prevents the remaining catalog from being usable.
 */
export async function discoverCustomAgents(input: {
	workspaceRoot: string;
	userRoot?: string;
	teamRoot?: string;
	policy?: CustomAgentPolicy;
}): Promise<CustomAgentDiscovery> {
	const roots: Array<{
		path: string;
		scope: DiscoveredCustomAgent["scope"];
		precedence: number;
	}> = [
		...(input.userRoot
			? [
					{
						path: input.userRoot,
						scope: "user" as const,
						precedence: RULE_PRECEDENCE.user,
					},
				]
			: []),
		{
			path: resolve(input.workspaceRoot, ".hitchquill", "agents"),
			scope: "project",
			precedence: RULE_PRECEDENCE.project,
		},
		...(input.teamRoot
			? [
					{
						path: input.teamRoot,
						scope: "team" as const,
						precedence: RULE_PRECEDENCE.team,
					},
				]
			: []),
	];
	const agents = new Map<string, DiscoveredCustomAgent>();
	const diagnostics: CustomAgentDiagnostic[] = [];
	const workspaceRoot = await realpath(input.workspaceRoot);
	for (const root of roots) {
		for (const name of (await listOptional(root.path)).sort()) {
			if (!/\.(?:json|md)$/i.test(name)) continue;
			const path = resolve(root.path, name);
			try {
				const actualPath = await realpath(path);
				if (
					root.scope === "project" &&
					actualPath !== workspaceRoot &&
					!actualPath.startsWith(`${workspaceRoot}${sep}`)
				)
					throw new Error("custom agent file resolves outside the workspace");
				const source = await readFile(actualPath, "utf8");
				const parsed = name.endsWith(".json")
					? (JSON.parse(source) as unknown)
					: parsePortableAgentMarkdown(source);
				const definition = validatePortableCustomAgent(parsed, input.policy);
				const existing = agents.get(definition.id);
				if (existing && existing.precedence === root.precedence) {
					diagnostics.push({
						path,
						severity: "error",
						message: `duplicate custom agent id '${definition.id}'`,
					});
					continue;
				}
				agents.set(definition.id, {
					definition,
					path,
					scope: root.scope,
					precedence: root.precedence,
				});
			} catch (error) {
				diagnostics.push({
					path,
					severity: "error",
					message:
						error instanceof Error ? error.message : "invalid custom agent",
				});
			}
		}
	}
	return {
		agents: [...agents.values()].sort((a, b) =>
			a.definition.name.localeCompare(b.definition.name),
		),
		diagnostics,
	};
}

export function validatePortableCustomAgent(
	value: unknown,
	policy: CustomAgentPolicy = {},
): SubagentDefinition {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("custom agent must be a JSON object");
	const agent = value as Partial<PortableCustomAgent>;
	if (agent.schemaVersion !== 1)
		throw new Error("custom agent schemaVersion must be 1");
	if (!agent.id || !/^[a-zA-Z0-9._-]+$/.test(agent.id))
		throw new Error(
			"custom agent id must use letters, numbers, '.', '_' or '-'",
		);
	if (!agent.name?.trim()) throw new Error("custom agent name is required");
	if (!agent.instructions?.trim())
		throw new Error("custom agent instructions are required");
	if (
		!Array.isArray(agent.tools) ||
		agent.tools.some((tool) => typeof tool !== "string" || !tool.trim())
	)
		throw new Error("custom agent tools must be non-empty strings");
	for (const [label, values] of [
		["MCP servers", agent.mcpServers ?? []],
		["skills", agent.skills ?? []],
	] as const) {
		if (
			!Array.isArray(values) ||
			values.some((item) => typeof item !== "string" || !item.trim())
		)
			throw new Error(`custom agent ${label} must be non-empty strings`);
	}
	if (typeof agent.readOnly !== "boolean")
		throw new Error("custom agent readOnly must be boolean");
	if (!Number.isInteger(agent.maxTokens) || (agent.maxTokens ?? 0) <= 0)
		throw new Error("custom agent maxTokens must be a positive integer");
	if (!Number.isInteger(agent.maxRuntimeMs) || (agent.maxRuntimeMs ?? 0) <= 0)
		throw new Error("custom agent maxRuntimeMs must be a positive integer");
	const profile: NonNullable<SubagentDefinition["executionProfile"]> =
		agent.executionProfile ?? (agent.readOnly ? "read-only" : "writable");
	if (!(["read-only", "verifier", "writable"] as string[]).includes(profile))
		throw new Error("custom agent executionProfile is invalid");
	if (agent.readOnly && profile === "writable")
		throw new Error(
			"read-only custom agent cannot use writable execution profile",
		);
	if (!agent.readOnly && profile === "read-only")
		throw new Error(
			"writable custom agent cannot claim read-only execution profile",
		);
	if (
		policy.allowedTools &&
		agent.tools.some((tool) => !policy.allowedTools?.includes(tool))
	)
		throw new Error("custom agent requests a tool disallowed by policy");
	if (
		policy.allowedMcpServers &&
		(agent.mcpServers ?? []).some(
			(server) => !policy.allowedMcpServers?.includes(server),
		)
	)
		throw new Error("custom agent requests an MCP server disallowed by policy");
	if (
		policy.allowedSkills &&
		(agent.skills ?? []).some((skill) => !policy.allowedSkills?.includes(skill))
	)
		throw new Error("custom agent requests a skill disallowed by policy");
	if (
		policy.allowedModels &&
		agent.defaultModel &&
		!policy.allowedModels.includes(agent.defaultModel)
	)
		throw new Error("custom agent defaultModel is disallowed by policy");
	const permissionMode = agent.permissionMode ?? "auto";
	if (!(["auto", "acceptEdits", "bypass"] as string[]).includes(permissionMode))
		throw new Error("custom agent permissionMode is invalid");
	if (
		policy.allowedPermissionModes &&
		!policy.allowedPermissionModes.includes(permissionMode)
	)
		throw new Error("custom agent permission mode is disallowed by policy");
	const reasoningEffort = agent.reasoningEffort;
	if (
		reasoningEffort !== undefined &&
		!(["none", "low", "medium", "high", "xhigh", "max"] as string[]).includes(
			reasoningEffort,
		)
	)
		throw new Error("custom agent reasoningEffort is invalid");
	const effortRank = (item: string) =>
		["none", "low", "medium", "high", "xhigh", "max"].indexOf(item);
	if (
		policy.maxReasoningEffort &&
		reasoningEffort &&
		effortRank(reasoningEffort) > effortRank(policy.maxReasoningEffort)
	)
		throw new Error("custom agent reasoning effort exceeds policy ceiling");
	const requireIsolation = agent.requireIsolation ?? true;
	if (typeof requireIsolation !== "boolean")
		throw new Error("custom agent requireIsolation must be boolean");
	if (policy.requireIsolation && !requireIsolation)
		throw new Error("custom agent isolation is required by policy");
	const rank = (item: string) =>
		["read-only", "verifier", "writable"].indexOf(item);
	if (
		policy.maxExecutionProfile &&
		rank(profile) > rank(policy.maxExecutionProfile)
	)
		throw new Error("custom agent execution profile exceeds policy ceiling");
	const maxTokens = agent.maxTokens as number;
	const maxRuntimeMs = agent.maxRuntimeMs as number;
	if (policy.maxTokens && maxTokens > policy.maxTokens)
		throw new Error("custom agent token budget exceeds policy ceiling");
	if (policy.maxRuntimeMs && maxRuntimeMs > policy.maxRuntimeMs)
		throw new Error("custom agent runtime exceeds policy ceiling");
	return {
		id: agent.id,
		name: agent.name.trim(),
		description: agent.description?.trim(),
		kind: "custom",
		instructions: agent.instructions,
		tools: [...agent.tools],
		mcpServers: [...(agent.mcpServers ?? [])],
		skills: [...(agent.skills ?? [])],
		readOnly: agent.readOnly,
		executionProfile: profile,
		permissionMode,
		requireIsolation,
		defaultModel: agent.defaultModel,
		reasoningEffort,
		maxTokens,
		maxRuntimeMs,
	};
}

export class CustomAgentCatalog {
	constructor(
		private readonly workspaceRoot: string,
		private readonly policy: CustomAgentPolicy = {},
	) {}
	private async safeRoot(): Promise<string> {
		const workspaceRoot = await realpath(this.workspaceRoot);
		const root = resolve(workspaceRoot, ".hitchquill", "agents");
		let ancestor = root;
		while (true) {
			try {
				const actualAncestor = await realpath(ancestor);
				if (
					actualAncestor !== workspaceRoot &&
					!actualAncestor.startsWith(`${workspaceRoot}${sep}`)
				)
					throw new Error(
						"custom agent directory resolves outside the workspace",
					);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				if (ancestor === workspaceRoot) throw error;
				ancestor = dirname(ancestor);
			}
		}
		await mkdir(root, { recursive: true });
		const actualRoot = await realpath(root);
		if (
			actualRoot !== workspaceRoot &&
			!actualRoot.startsWith(`${workspaceRoot}${sep}`)
		)
			throw new Error("custom agent directory resolves outside the workspace");
		return actualRoot;
	}
	async list(): Promise<CustomAgentDiscovery> {
		return discoverCustomAgents({
			workspaceRoot: this.workspaceRoot,
			policy: this.policy,
		});
	}
	async validate(value: unknown): Promise<SubagentDefinition> {
		return validatePortableCustomAgent(value, this.policy);
	}
	async save(agent: PortableCustomAgent): Promise<DiscoveredCustomAgent> {
		const definition = validatePortableCustomAgent(agent, this.policy);
		const root = await this.safeRoot();
		const path = resolve(root, `${definition.id}.json`);
		const temporary = resolve(root, `.${definition.id}.${randomUUID()}.tmp`);
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		try {
			handle = await open(temporary, "wx", 0o600);
			await handle.writeFile(
				`${JSON.stringify({ ...agent, schemaVersion: 1, id: definition.id, name: definition.name }, null, 2)}\n`,
			);
			await handle.close();
			handle = undefined;
			await rename(temporary, path);
		} finally {
			await handle?.close();
			await rm(temporary, { force: true });
		}
		return {
			definition,
			path,
			scope: "project",
			precedence: RULE_PRECEDENCE.project,
		};
	}
	async duplicate(
		id: string,
		newId: string,
		newName?: string,
	): Promise<DiscoveredCustomAgent> {
		const catalog = await this.list();
		const source = catalog.agents.find((agent) => agent.definition.id === id);
		if (!source) throw new Error(`unknown custom agent: ${id}`);
		if (catalog.agents.some((agent) => agent.definition.id === newId))
			throw new Error(`custom agent already exists: ${newId}`);
		return this.save({
			schemaVersion: 1,
			...source.definition,
			id: newId,
			name: newName?.trim() || `${source.definition.name} copy`,
		});
	}
}

export type SkillDescriptor = {
	id: string;
	name: string;
	description: string;
	path: string;
	scope: "user" | "project" | "team";
	version: string;
	dependencies: string[];
	enabled: boolean;
	trust: "trusted" | "unreviewed" | "blocked";
	health: "ready" | "review-required" | "disabled" | "blocked" | "invalid";
	issues: string[];
	provenance: {
		root: string;
		manifestDigest: string;
	};
	content?: string;
	assets: string[];
	scripts: string[];
	references: string[];
};

export type SkillDiagnostic = CustomAgentDiagnostic & { id?: string };
export type SkillDiscovery = {
	skills: SkillDescriptor[];
	diagnostics: SkillDiagnostic[];
};

export type SkillRoot = {
	path: string;
	scope: SkillDescriptor["scope"];
};

type SkillState = Record<
	string,
	{ enabled?: boolean; trust?: SkillDescriptor["trust"] }
>;

/**
 * Discovers skills without ever following a skill or resource outside its
 * declared root. Invalid entries are reported independently so one broken
 * skill cannot hide the rest of the catalog.
 */
export async function discoverSkillsDetailed(
	roots: SkillRoot[],
	loadContent = false,
	state: SkillState = {},
): Promise<SkillDiscovery> {
	const skills: SkillDescriptor[] = [];
	const diagnostics: SkillDiagnostic[] = [];
	const seenIds = new Set<string>();
	for (const root of roots) {
		let actualRoot: string;
		try {
			actualRoot = await realpath(root.path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			diagnostics.push({
				path: root.path,
				severity: "error",
				message:
					error instanceof Error ? error.message : "unreadable skill root",
			});
			continue;
		}
		for (const name of (await listOptional(actualRoot)).sort()) {
			const directory = resolve(actualRoot, name);
			const manifest = resolve(directory, "SKILL.md");
			try {
				const actualDirectory = await realpath(directory);
				assertWithin(actualRoot, actualDirectory, "skill directory");
				if (!(await stat(actualDirectory)).isDirectory()) continue;
				const actualManifest = await realpath(manifest);
				assertWithin(actualRoot, actualManifest, "skill manifest");
				const source = await readFile(actualManifest, "utf8");
				const metadata = frontmatter(source);
				const id = (metadata.id || name).trim();
				if (!/^[a-zA-Z0-9._-]+$/.test(id))
					throw new Error(
						"skill id must use letters, numbers, '.', '_' or '-'",
					);
				if (seenIds.has(id)) {
					diagnostics.push({
						id,
						path: manifest,
						severity: "warning",
						message: `duplicate skill id '${id}' ignored`,
					});
					continue;
				}
				const classify = async (child: string): Promise<string[]> => {
					const childDirectory = resolve(actualDirectory, child);
					let entries: string[];
					try {
						const actualChild = await realpath(childDirectory);
						assertWithin(
							actualDirectory,
							actualChild,
							`skill ${child} directory`,
						);
						entries = await readdir(actualChild);
						const safe: string[] = [];
						for (const entry of entries.sort()) {
							const actualEntry = await realpath(resolve(actualChild, entry));
							assertWithin(
								actualDirectory,
								actualEntry,
								`skill ${child} resource`,
							);
							safe.push(actualEntry);
						}
						return safe;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
						throw error;
					}
				};
				const persisted = state[`${root.scope}:${id}`] ?? state[id] ?? {};
				const enabled = persisted.enabled ?? true;
				const trust = persisted.trust ?? "unreviewed";
				const issues: string[] = [];
				if (!enabled) issues.push("skill is disabled");
				if (trust === "blocked")
					issues.push("skill is blocked by trust policy");
				if (trust === "unreviewed")
					issues.push("skill trust has not been reviewed");
				const assets = await classify("assets");
				const scripts = await classify("scripts");
				const references = await classify("references");
				seenIds.add(id);
				skills.push({
					id,
					name: metadata.name || name,
					description: metadata.description || "",
					path: actualManifest,
					scope: root.scope,
					version: metadata.version || "0.0.0",
					dependencies: parseList(metadata.dependencies),
					enabled,
					trust,
					health: !enabled
						? "disabled"
						: trust === "blocked"
							? "blocked"
							: trust === "unreviewed"
								? "review-required"
								: "ready",
					issues,
					provenance: {
						root: actualRoot,
						manifestDigest: createHash("sha256").update(source).digest("hex"),
					},
					content: loadContent ? source : undefined,
					assets,
					scripts,
					references,
				});
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				diagnostics.push({
					path: manifest,
					severity: "error",
					message: error instanceof Error ? error.message : "invalid skill",
				});
			}
		}
	}
	const byId = new Map(skills.map((skill) => [skill.id, skill]));
	for (const skill of skills) {
		for (const dependency of skill.dependencies) {
			const target = byId.get(dependency);
			if (!target) skill.issues.push(`missing dependency: ${dependency}`);
			else if (!target.enabled || target.trust !== "trusted")
				skill.issues.push(`unavailable dependency: ${dependency}`);
		}
		if (hasSkillDependencyCycle(skill.id, byId))
			skill.issues.push("dependency cycle detected");
		if (skill.issues.some((issue) => issue.includes("dependency")))
			skill.health = "invalid";
	}
	return { skills, diagnostics };
}

export async function discoverSkills(
	roots: SkillRoot[],
	loadContent = false,
): Promise<SkillDescriptor[]> {
	return (await discoverSkillsDetailed(roots, loadContent)).skills;
}

export class SkillCatalog {
	constructor(
		private readonly roots: SkillRoot[],
		private readonly statePath: string,
		private readonly workspaceRoot?: string,
		private readonly userStatePath?: string,
	) {}

	async list(loadContent = false): Promise<SkillDiscovery> {
		return discoverSkillsDetailed(
			this.roots,
			loadContent,
			await this.readState(),
		);
	}

	async setEnabled(id: string, enabled: boolean): Promise<SkillDescriptor> {
		return this.update(id, { enabled });
	}

	async setTrust(
		id: string,
		trust: SkillDescriptor["trust"],
	): Promise<SkillDescriptor> {
		return this.update(id, { trust });
	}

	async ready(loadContent = false): Promise<SkillDescriptor[]> {
		return (await this.list(loadContent)).skills.filter(
			(skill) =>
				skill.enabled && skill.trust === "trusted" && skill.health === "ready",
		);
	}

	async create(input: {
		id: string;
		name: string;
		description: string;
		version: string;
		dependencies: string[];
		content: string;
	}): Promise<SkillDescriptor> {
		if (!/^[a-zA-Z0-9._-]+$/.test(input.id))
			throw new Error("invalid skill id");
		const projectRoot = this.roots.find((root) => root.scope === "project");
		if (!projectRoot) throw new Error("project skill root is unavailable");
		const workspacePath = this.workspaceRoot
			? resolve(this.workspaceRoot)
			: undefined;
		const workspaceRoot = this.workspaceRoot
			? await realpath(this.workspaceRoot)
			: undefined;
		if (workspacePath)
			assertWithin(
				workspacePath,
				resolve(projectRoot.path),
				"project skill root",
			);
		await mkdir(projectRoot.path, { recursive: true });
		const actualRoot = await realpath(projectRoot.path);
		if (workspaceRoot)
			assertWithin(workspaceRoot, actualRoot, "project skill root");
		const directory = resolve(actualRoot, input.id);
		assertWithin(actualRoot, directory, "skill directory");
		try {
			await stat(directory);
			throw new Error(`skill already exists: ${input.id}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await mkdir(directory, { recursive: false, mode: 0o700 });
		const source = [
			"---",
			`id: ${input.id}`,
			`name: ${input.name}`,
			`description: ${input.description}`,
			`version: ${input.version}`,
			`dependencies: [${input.dependencies.join(", ")}]`,
			"---",
			input.content,
		].join("\n");
		await writeFile(resolve(directory, "SKILL.md"), `${source}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		const created = (await this.list()).skills.find(
			(skill) => skill.id === input.id,
		);
		if (!created) throw new Error(`failed to create skill: ${input.id}`);
		return created;
	}

	private async update(
		id: string,
		patch: SkillState[string],
	): Promise<SkillDescriptor> {
		const current = await this.list();
		const skill = current.skills.find((item) => item.id === id);
		if (!skill) throw new Error(`unknown skill: ${id}`);
		const statePath =
			skill.scope === "user" && this.userStatePath
				? this.userStatePath
				: this.statePath;
		const state = await this.readStatePath(statePath);
		state[id] = { ...state[id], ...patch };
		await writeJsonAtomic(statePath, state);
		const updated = (await this.list()).skills.find((skill) => skill.id === id);
		if (!updated) throw new Error(`unknown skill: ${id}`);
		return updated;
	}

	private async readState(): Promise<SkillState> {
		const project = await this.readStatePath(this.statePath);
		if (!this.userStatePath) return project;
		const user = await this.readStatePath(this.userStatePath);
		for (const [id, value] of Object.entries(user))
			project[`user:${id}`] = value;
		return project;
	}

	private async readStatePath(path: string): Promise<SkillState> {
		const source = await readOptional(path);
		if (!source) return {};
		const parsed = JSON.parse(source) as SkillState;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return {};
		const state: SkillState = {};
		for (const [id, item] of Object.entries(parsed)) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			state[id] = {
				enabled: typeof item.enabled === "boolean" ? item.enabled : undefined,
				trust: ["trusted", "unreviewed", "blocked"].includes(item.trust ?? "")
					? item.trust
					: undefined,
			};
		}
		return state;
	}
}

export type HookStage =
	| "prompt"
	| "read"
	| "edit"
	| "terminal"
	| "mcp"
	| "subagent"
	| "compaction"
	| "completion"
	| "workspace-open";
export type HookDecision = {
	action: "allow" | "block" | "approve";
	value?: unknown;
	reason?: string;
};
export type Hook = {
	id: string;
	stage: HookStage;
	priority: number;
	evaluate(value: unknown): HookDecision | Promise<HookDecision>;
};

export class HookEngine {
	private readonly hooks = new Map<string, Hook>();

	register(hook: Hook): void {
		if (this.hooks.has(hook.id)) throw new Error(`duplicate hook: ${hook.id}`);
		this.hooks.set(hook.id, hook);
	}

	async evaluate(stage: HookStage, value: unknown): Promise<HookDecision> {
		let current = value;
		for (const hook of [...this.hooks.values()]
			.filter((item) => item.stage === stage)
			.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))) {
			const decision = await hook.evaluate(current);
			if (decision.action !== "allow") return decision;
			if (decision.value !== undefined) current = decision.value;
		}
		return { action: "allow", value: current };
	}
}

export type PluginManifest = {
	id: string;
	version: string;
	publisher: string;
	capabilities: Array<
		"rules" | "skills" | "agents" | "commands" | "mcp" | "hooks" | "assets"
	>;
	files: Record<string, string>;
	signature?: string;
};

export type PluginPolicy = {
	allowedPublishers: string[];
	allowedCapabilities: PluginManifest["capabilities"];
	publicKeys: Record<string, string>;
	requireSignature: boolean;
};

export function verifyPlugin(
	manifest: PluginManifest,
	policy: PluginPolicy,
): { allowed: boolean; reason: string; digest: string } {
	const unsigned = { ...manifest, signature: undefined };
	const digest = createHash("sha256")
		.update(stableJson(unsigned))
		.digest("hex");
	if (!policy.allowedPublishers.includes(manifest.publisher))
		return { allowed: false, reason: "publisher is not allowed", digest };
	if (
		manifest.capabilities.some(
			(capability) => !policy.allowedCapabilities.includes(capability),
		)
	)
		return {
			allowed: false,
			reason: "plugin capability is not allowed",
			digest,
		};
	if (!manifest.signature)
		return {
			allowed: !policy.requireSignature,
			reason: policy.requireSignature
				? "signature is required"
				: "unsigned plugin allowed by policy",
			digest,
		};
	const publicKey = policy.publicKeys[manifest.publisher];
	if (!publicKey)
		return { allowed: false, reason: "publisher key is unavailable", digest };
	const valid = verify(
		null,
		Buffer.from(digest, "hex"),
		publicKey,
		Buffer.from(manifest.signature, "base64"),
	);
	return {
		allowed: valid,
		reason: valid ? "signature verified" : "signature is invalid",
		digest,
	};
}

export type InstalledPluginVersion = {
	manifest: PluginManifest;
	digest: string;
	installedAt: string;
};

export type InstalledPlugin = {
	id: string;
	enabled: boolean;
	activeVersion: string;
	versions: InstalledPluginVersion[];
};

type PluginState = { plugins: Record<string, InstalledPlugin> };

/** A local, policy-bounded plugin lifecycle over already-unpacked packages. */
export class PluginStore {
	private readonly statePath: string;

	constructor(
		private readonly root: string,
		private readonly policy: PluginPolicy,
		private readonly containmentRoot?: string,
	) {
		this.statePath = resolve(root, "state.json");
	}

	async list(): Promise<InstalledPlugin[]> {
		return Object.values((await this.readState()).plugins).map((plugin) =>
			structuredClone(plugin),
		);
	}

	async activeRoots(
		capability: PluginManifest["capabilities"][number],
		subdirectory: string,
	): Promise<string[]> {
		const installationRoot = await this.secureRoot();
		const roots: string[] = [];
		for (const plugin of await this.list()) {
			if (!plugin.enabled) continue;
			const active = plugin.versions.find(
				(version) => version.manifest.version === plugin.activeVersion,
			);
			if (!active?.manifest.capabilities.includes(capability)) continue;
			const root = resolve(
				installationRoot,
				plugin.id,
				"versions",
				plugin.activeVersion,
				subdirectory,
			);
			try {
				const actual = await realpath(root);
				assertWithin(installationRoot, actual, "active plugin root");
				roots.push(actual);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		return roots;
	}

	async install(
		sourceDirectory: string,
		options: { reviewedCapabilities?: PluginManifest["capabilities"] } = {},
	): Promise<InstalledPlugin> {
		const installationRoot = await this.secureRoot();
		const sourceRoot = await realpath(sourceDirectory);
		const manifestPath = resolve(sourceRoot, "plugin.json");
		const manifestActual = await realpath(manifestPath);
		assertWithin(sourceRoot, manifestActual, "plugin manifest");
		const manifest = validatePluginManifest(
			JSON.parse(await readFile(manifestActual, "utf8")) as unknown,
		);
		const verification = verifyPlugin(manifest, this.policy);
		if (!verification.allowed) throw new Error(verification.reason);
		await verifyPluginFiles(sourceRoot, manifest);

		const state = await this.readState();
		const existing = state.plugins[manifest.id];
		if (existing) {
			const active = existing.versions.find(
				(item) => item.manifest.version === existing.activeVersion,
			);
			if (active && active.manifest.publisher !== manifest.publisher)
				throw new Error("plugin publisher cannot change during update");
			if (
				existing.versions.some(
					(item) => item.manifest.version === manifest.version,
				)
			)
				throw new Error(
					`plugin version is already installed: ${manifest.version}`,
				);
			const previous = new Set(active?.manifest.capabilities ?? []);
			const escalation = manifest.capabilities.filter(
				(capability) => !previous.has(capability),
			);
			const reviewed = new Set(options.reviewedCapabilities ?? []);
			if (escalation.some((capability) => !reviewed.has(capability))) {
				throw new Error(
					`plugin update requests unreviewed capabilities: ${escalation.join(", ")}`,
				);
			}
		}

		const pluginRoot = resolve(installationRoot, manifest.id);
		assertWithin(installationRoot, pluginRoot, "plugin root");
		await rejectSymlink(pluginRoot, "plugin root");
		const versionRoot = resolve(pluginRoot, "versions", manifest.version);
		const staging = resolve(pluginRoot, `.staging-${randomUUID()}`);
		await mkdir(staging, { recursive: true });
		try {
			await copyFile(manifestActual, resolve(staging, "plugin.json"));
			for (const path of Object.keys(manifest.files).sort()) {
				const destination = resolve(staging, path);
				assertWithin(staging, destination, "plugin destination");
				await mkdir(dirname(destination), { recursive: true });
				await copyFile(resolve(sourceRoot, path), destination);
			}
			await rm(versionRoot, { recursive: true, force: true });
			await mkdir(dirname(versionRoot), { recursive: true });
			await rename(staging, versionRoot);
		} finally {
			await rm(staging, { recursive: true, force: true });
		}

		const installedVersion: InstalledPluginVersion = {
			manifest,
			digest: verification.digest,
			installedAt: new Date().toISOString(),
		};
		const versions = [
			...(existing?.versions.filter(
				(item) => item.manifest.version !== manifest.version,
			) ?? []),
			installedVersion,
		];
		const installed: InstalledPlugin = {
			id: manifest.id,
			enabled: existing?.enabled ?? false,
			activeVersion: manifest.version,
			versions,
		};
		state.plugins[manifest.id] = installed;
		await writeJsonAtomic(this.statePath, state);
		return structuredClone(installed);
	}

	async setEnabled(id: string, enabled: boolean): Promise<InstalledPlugin> {
		const state = await this.readState();
		const plugin = state.plugins[id];
		if (!plugin) throw new Error(`unknown plugin: ${id}`);
		plugin.enabled = enabled;
		await writeJsonAtomic(this.statePath, state);
		return structuredClone(plugin);
	}

	async rollback(id: string, version?: string): Promise<InstalledPlugin> {
		const state = await this.readState();
		const plugin = state.plugins[id];
		if (!plugin) throw new Error(`unknown plugin: ${id}`);
		const candidates = plugin.versions.filter(
			(item) => item.manifest.version !== plugin.activeVersion,
		);
		const target = version
			? plugin.versions.find((item) => item.manifest.version === version)
			: candidates.at(-1);
		if (!target)
			throw new Error(`no rollback version available for plugin: ${id}`);
		plugin.activeVersion = target.manifest.version;
		await writeJsonAtomic(this.statePath, state);
		return structuredClone(plugin);
	}

	async remove(id: string): Promise<boolean> {
		const state = await this.readState();
		if (!state.plugins[id]) return false;
		delete state.plugins[id];
		await writeJsonAtomic(this.statePath, state);
		const installationRoot = await this.secureRoot();
		const pluginRoot = resolve(installationRoot, id);
		assertWithin(installationRoot, pluginRoot, "plugin root");
		await rejectSymlink(pluginRoot, "plugin root");
		await rm(pluginRoot, { recursive: true, force: true });
		return true;
	}

	private async secureRoot(): Promise<string> {
		if (this.containmentRoot) {
			assertWithin(
				resolve(this.containmentRoot),
				resolve(this.root),
				"plugin installation root",
			);
		}
		await mkdir(this.root, { recursive: true, mode: 0o700 });
		const actual = await realpath(this.root);
		if (this.containmentRoot) {
			const container = await realpath(this.containmentRoot);
			assertWithin(container, actual, "plugin installation root");
		}
		return actual;
	}

	private async readState(): Promise<PluginState> {
		const source = await readOptional(this.statePath);
		if (!source) return { plugins: {} };
		const parsed = JSON.parse(source) as PluginState;
		if (!parsed?.plugins || typeof parsed.plugins !== "object")
			throw new Error("invalid plugin state");
		return parsed;
	}
}

function parseList(value: string | undefined): string[] {
	if (!value?.trim()) return [];
	const normalized = value.trim().replace(/^\[|\]$/g, "");
	return [
		...new Set(
			normalized
				.split(",")
				.map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
				.filter(Boolean),
		),
	];
}

function hasSkillDependencyCycle(
	start: string,
	byId: Map<string, SkillDescriptor>,
): boolean {
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const visit = (id: string): boolean => {
		if (visiting.has(id)) return true;
		if (visited.has(id)) return false;
		visiting.add(id);
		for (const dependency of byId.get(id)?.dependencies ?? []) {
			if (byId.has(dependency) && visit(dependency)) return true;
		}
		visiting.delete(id);
		visited.add(id);
		return false;
	};
	return visit(start);
}

function assertWithin(root: string, path: string, label: string): void {
	if (path !== root && !path.startsWith(`${root}${sep}`))
		throw new Error(`${label} resolves outside its root`);
}

async function rejectSymlink(path: string, label: string): Promise<void> {
	try {
		if ((await lstat(path)).isSymbolicLink())
			throw new Error(`${label} must not be a symbolic link`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function validatePluginManifest(value: unknown): PluginManifest {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("plugin manifest must be an object");
	const manifest = value as Partial<PluginManifest>;
	if (!manifest.id || !/^[a-zA-Z0-9._-]+$/.test(manifest.id))
		throw new Error("invalid plugin id");
	if (
		!manifest.version ||
		!/^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(manifest.version)
	)
		throw new Error("invalid plugin version");
	if (!manifest.publisher?.trim())
		throw new Error("plugin publisher is required");
	const capabilities = [
		"rules",
		"skills",
		"agents",
		"commands",
		"mcp",
		"hooks",
		"assets",
	] as const;
	if (
		!Array.isArray(manifest.capabilities) ||
		manifest.capabilities.some(
			(capability) => !capabilities.includes(capability),
		)
	)
		throw new Error("invalid plugin capabilities");
	if (
		!manifest.files ||
		typeof manifest.files !== "object" ||
		Array.isArray(manifest.files)
	)
		throw new Error("plugin files must be an object");
	for (const [path, digest] of Object.entries(manifest.files)) {
		validatePluginPath(path);
		if (!/^[a-f0-9]{64}$/.test(digest))
			throw new Error(`invalid SHA-256 digest for plugin file: ${path}`);
	}
	if (
		manifest.signature !== undefined &&
		typeof manifest.signature !== "string"
	)
		throw new Error("invalid plugin signature");
	return {
		id: manifest.id,
		version: manifest.version,
		publisher: manifest.publisher.trim(),
		capabilities: [...new Set(manifest.capabilities)],
		files: { ...manifest.files },
		signature: manifest.signature,
	};
}

function validatePluginPath(path: string): void {
	if (
		!path ||
		path.includes("\\") ||
		path.startsWith("/") ||
		path.split("/").some((part) => part === "" || part === "." || part === "..")
	)
		throw new Error(`invalid plugin file path: ${path}`);
}

async function verifyPluginFiles(
	sourceRoot: string,
	manifest: PluginManifest,
): Promise<void> {
	for (const [path, expected] of Object.entries(manifest.files)) {
		validatePluginPath(path);
		const declared = resolve(sourceRoot, path);
		assertWithin(sourceRoot, declared, "plugin file");
		const metadata = await lstat(declared);
		if (metadata.isSymbolicLink() || !metadata.isFile())
			throw new Error(`plugin file must be a regular file: ${path}`);
		const actual = await realpath(declared);
		assertWithin(sourceRoot, actual, "plugin file");
		const digest = createHash("sha256")
			.update(await readFile(actual))
			.digest("hex");
		if (digest !== expected)
			throw new Error(`plugin file digest mismatch: ${path}`);
	}
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	return `{${Object.entries(value as Record<string, unknown>)
		.filter(([, child]) => child !== undefined)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
		.join(",")}}`;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = resolve(dirname(path), `.${randomUUID()}.tmp`);
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(temporary, "wx", 0o600);
		await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
		await handle.close();
		handle = undefined;
		await rename(temporary, path);
	} finally {
		await handle?.close();
		await rm(temporary, { force: true });
	}
}

async function readOptional(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

async function readOptionalWithin(
	root: string,
	path: string,
): Promise<string | undefined> {
	try {
		const actual = await realpath(path);
		if (actual !== root && !actual.startsWith(`${root}${sep}`)) {
			throw new Error("repository instruction resolves outside workspace");
		}
		return await readFile(actual, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

async function listOptionalWithin(
	root: string,
	path: string,
): Promise<string[]> {
	try {
		const actual = await realpath(path);
		if (actual !== root && !actual.startsWith(`${root}${sep}`)) {
			throw new Error(
				"repository instruction directory resolves outside workspace",
			);
		}
		return await readdir(actual);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

async function listOptional(path: string): Promise<string[]> {
	try {
		return await readdir(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export function frontmatter(source: string): Record<string, string> {
	const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!match) return {};
	const lines = (match[1] ?? "").split(/\r?\n/);
	const values: Record<string, string> = {};
	for (let index = 0; index < lines.length; index++) {
		const item = lines[index]?.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
		if (!item) continue;
		const key = item[1] ?? "";
		const raw = (item[2] ?? "").trim();
		// A YAML block scalar ("description: >-" or "|") keeps its text on the
		// following indented lines; reading the marker as the value showed ">-"
		// as the description. Folded text joins with spaces, literal text keeps
		// its lines. Any other indented line is not part of a plain value.
		const block = /^([>|])[+-]?\d*$/.exec(raw);
		if (!block) {
			values[key] = raw.replace(/^['"]|['"]$/g, "");
			continue;
		}
		const text: string[] = [];
		while (index + 1 < lines.length) {
			const next = lines[index + 1] ?? "";
			if (!/^\s+\S/.test(next) && next.trim() !== "") break;
			text.push(next.trim());
			index++;
		}
		while (text.at(-1) === "") text.pop();
		values[key] =
			block[1] === ">"
				? text.join(" ").replace(/\s+/g, " ").trim()
				: text.join("\n").trim();
	}
	return values;
}

function parsePortableAgentMarkdown(source: string): PortableCustomAgent {
	const match = source.match(
		/^\+\+\+\r?\n([\s\S]*?)\r?\n\+\+\+\r?\n([\s\S]*)$/,
	);
	if (!match)
		throw new Error("custom agent Markdown requires TOML +++ frontmatter");
	const values = Object.fromEntries(
		(match[1] ?? "")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line && !line.startsWith("#"))
			.map((line) => {
				const separator = line.indexOf("=");
				if (separator < 1)
					throw new Error(`invalid custom agent TOML line: ${line}`);
				return [
					line.slice(0, separator).trim(),
					line.slice(separator + 1).trim(),
				];
			}),
	);
	const string = (key: string, required = false): string | undefined => {
		const raw = values[key];
		if (raw === undefined) {
			if (required) throw new Error(`custom agent TOML requires ${key}`);
			return undefined;
		}
		if (!/^(["']).*\1$/.test(raw))
			throw new Error(`custom agent TOML ${key} must be quoted`);
		return raw.slice(1, -1);
	};
	const boolean = (key: string, fallback: boolean): boolean => {
		const raw = values[key];
		if (raw === undefined) return fallback;
		if (raw !== "true" && raw !== "false")
			throw new Error(`custom agent TOML ${key} must be boolean`);
		return raw === "true";
	};
	const integer = (key: string): number => {
		const raw = values[key];
		if (!raw || !/^\d+$/.test(raw))
			throw new Error(`custom agent TOML ${key} must be a positive integer`);
		return Number(raw);
	};
	const array = (key: string): string[] => {
		const raw = values[key];
		if (raw === undefined) return [];
		if (!/^\[.*\]$/.test(raw))
			throw new Error(`custom agent TOML ${key} must be an array`);
		return raw
			.slice(1, -1)
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean)
			.map((item) => {
				if (!/^(["']).*\1$/.test(item))
					throw new Error(`custom agent TOML ${key} entries must be quoted`);
				return item.slice(1, -1);
			});
	};
	return {
		schemaVersion: 1,
		id: string("id", true) as string,
		name: string("name", true) as string,
		description: string("description"),
		instructions: (match[2] ?? "").trim(),
		tools: array("tools"),
		mcpServers: array("mcp_servers"),
		skills: array("skills"),
		readOnly: boolean("read_only", true),
		executionProfile: string(
			"execution_profile",
		) as PortableCustomAgent["executionProfile"],
		permissionMode: string(
			"permission_mode",
		) as PortableCustomAgent["permissionMode"],
		requireIsolation: boolean("require_isolation", true),
		defaultModel: string("model"),
		reasoningEffort: string(
			"reasoning_effort",
		) as PortableCustomAgent["reasoningEffort"],
		maxTokens: integer("max_tokens"),
		maxRuntimeMs: integer("max_runtime_ms"),
	};
}
