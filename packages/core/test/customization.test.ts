import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	CustomAgentCatalog,
	discoverCustomAgents,
	discoverSkills,
	discoverSkillsDetailed,
	HookEngine,
	PluginStore,
	resolveRules,
	SkillCatalog,
	verifyPlugin,
} from "../src/index.js";

describe("customization", () => {
	it("loads AGENTS.md and CLAUDE.md with nested and team precedence", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-rules-"));
		await mkdir(join(root, "src", "feature"), { recursive: true });
		await writeFile(join(root, "AGENTS.md"), "project");
		await writeFile(join(root, "src", "CLAUDE.md"), "nested");
		await mkdir(join(root, ".github"), { recursive: true });
		await writeFile(
			join(root, ".github", "copilot-instructions.md"),
			"copilot",
		);
		const rules = await resolveRules({
			workspaceRoot: root,
			targetPath: "src/feature/file.ts",
			teamRules: [
				{
					path: "team://required",
					scope: "team",
					format: "hitchquill",
					content: "required",
					precedence: 0,
				},
			],
		});
		expect(rules.map((rule) => rule.format)).toEqual([
			"agents-md",
			"copilot-instructions",
			"claude-md",
			"hitchquill",
		]);
		expect(rules.at(-1)?.scope).toBe("team");
	});

	it("refuses repository instructions that resolve outside the workspace", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-rules-safe-root-"));
		const outside = await mkdtemp(join(tmpdir(), "hitchquill-rules-outside-"));
		await writeFile(join(outside, "AGENTS.md"), "external secret");
		await symlink(join(outside, "AGENTS.md"), join(root, "AGENTS.md"));
		await expect(
			resolveRules({ workspaceRoot: root, targetPath: "." }),
		).rejects.toThrow("outside workspace");
	});

	it("does not load an AGENTS.md symlink and its CLAUDE.md target twice", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-rules-alias-"));
		await writeFile(join(root, "CLAUDE.md"), "One canonical guide");
		await symlink("CLAUDE.md", join(root, "AGENTS.md"));
		const rules = await resolveRules({ workspaceRoot: root, targetPath: "." });
		expect(rules).toHaveLength(1);
		expect(rules[0]?.content).toBe("One canonical guide");
	});

	it("discovers versioned custom agents with source provenance and policy ceilings", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-custom-agents-"));
		const user = await mkdtemp(join(tmpdir(), "hitchquill-user-agents-"));
		await mkdir(join(root, ".hitchquill", "agents"), { recursive: true });
		const reviewer = {
			schemaVersion: 1,
			id: "review",
			name: "Project review",
			instructions: "Inspect safely",
			tools: ["read"],
			readOnly: true,
			maxTokens: 100,
			maxRuntimeMs: 1000,
		};
		await writeFile(
			join(user, "review.json"),
			JSON.stringify({ ...reviewer, name: "User review" }),
		);
		await writeFile(
			join(root, ".hitchquill", "agents", "review.json"),
			JSON.stringify(reviewer),
		);
		await writeFile(join(root, ".hitchquill", "agents", "broken.json"), "{");
		const catalog = await discoverCustomAgents({
			workspaceRoot: root,
			userRoot: user,
			policy: { allowedTools: ["read"], maxExecutionProfile: "verifier" },
		});
		expect(catalog.agents).toHaveLength(1);
		expect(catalog.agents[0]).toMatchObject({
			scope: "project",
			definition: {
				id: "review",
				name: "Project review",
				executionProfile: "read-only",
			},
		});
		expect(catalog.diagnostics[0]?.path).toContain("broken.json");
	});

	it("discovers portable Markdown agents with TOML metadata", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-markdown-agent-"));
		await mkdir(join(root, ".hitchquill", "agents"), { recursive: true });
		await writeFile(
			join(root, ".hitchquill", "agents", "review.md"),
			`+++\nid = "review"\nname = "Review"\ndescription = "Repository review"\ntools = ["read", "mcp"]\nmcp_servers = ["search"]\nskills = ["security"]\nread_only = true\nexecution_profile = "read-only"\npermission_mode = "auto"\nrequire_isolation = true\nreasoning_effort = "high"\nmax_tokens = 1000\nmax_runtime_ms = 10000\n+++\nInspect the repository safely.\n`,
		);
		const catalog = await discoverCustomAgents({ workspaceRoot: root });
		expect(catalog.diagnostics).toEqual([]);
		expect(catalog.agents[0]?.definition).toMatchObject({
			id: "review",
			description: "Repository review",
			instructions: "Inspect the repository safely.",
			mcpServers: ["search"],
			skills: ["security"],
			reasoningEffort: "high",
			requireIsolation: true,
		});
	});

	it("saves and duplicates portable custom agents atomically without bypassing policy", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-agent-catalog-"));
		const catalog = new CustomAgentCatalog(root, {
			allowedTools: ["read"],
			allowedMcpServers: ["gitlab"],
			allowedSkills: ["review"],
			allowedPermissionModes: ["auto"],
			maxReasoningEffort: "low",
			requireIsolation: true,
			maxExecutionProfile: "read-only",
			maxTokens: 200,
		});
		await catalog.save({
			schemaVersion: 1,
			id: "audit",
			name: "Audit",
			instructions: "Audit only",
			tools: ["read"],
			mcpServers: ["gitlab"],
			skills: ["review"],
			readOnly: true,
			permissionMode: "auto",
			requireIsolation: true,
			reasoningEffort: "low",
			maxTokens: 100,
			maxRuntimeMs: 1000,
		});
		const copy = await catalog.duplicate("audit", "audit-copy", "Audit copy");
		expect(copy.definition).toMatchObject({
			id: "audit-copy",
			mcpServers: ["gitlab"],
			skills: ["review"],
			permissionMode: "auto",
			requireIsolation: true,
			reasoningEffort: "low",
		});
		expect(
			await readFile(
				join(root, ".hitchquill", "agents", "audit-copy.json"),
				"utf8",
			),
		).toContain('"schemaVersion": 1');
		await expect(
			catalog.validate({
				schemaVersion: 1,
				id: "unsafe",
				name: "Unsafe",
				instructions: "write",
				tools: ["write"],
				readOnly: false,
				maxTokens: 100,
				maxRuntimeMs: 1000,
			}),
		).rejects.toThrow("disallowed");
		await expect(
			catalog.validate({
				schemaVersion: 1,
				id: "unisolated",
				name: "Unisolated",
				instructions: "Inspect",
				tools: ["read"],
				readOnly: true,
				requireIsolation: false,
				maxTokens: 100,
				maxRuntimeMs: 1000,
			}),
		).rejects.toThrow("isolation is required");
	});

	it("refuses to write through a symlinked custom-agent directory", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-agent-safe-root-"));
		const outside = await mkdtemp(join(tmpdir(), "hitchquill-agent-outside-"));
		await mkdir(join(root, ".hitchquill"));
		await symlink(outside, join(root, ".hitchquill", "agents"));
		const catalog = new CustomAgentCatalog(root);
		const agent = {
			schemaVersion: 1 as const,
			id: "audit",
			name: "Audit",
			instructions: "Audit only",
			tools: ["read"],
			readOnly: true,
			maxTokens: 100,
			maxRuntimeMs: 1000,
		};
		await expect(catalog.save(agent)).rejects.toThrow("outside the workspace");
		await expect(
			readFile(join(outside, "audit.json"), "utf8"),
		).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("progressively discovers portable skills", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-skills-"));
		await mkdir(join(root, "review", "references"), { recursive: true });
		await writeFile(
			join(root, "review", "SKILL.md"),
			"---\nid: review\nname: Review\n description: ignored\n---\nBody",
		);
		await writeFile(join(root, "review", "references", "guide.md"), "guide");
		const metadata = await discoverSkills([{ path: root, scope: "project" }]);
		expect(metadata[0]).toMatchObject({
			id: "review",
			name: "Review",
			content: undefined,
		});
		expect(metadata[0]?.references).toHaveLength(1);
		const loaded = await discoverSkills(
			[{ path: root, scope: "project" }],
			true,
		);
		expect(loaded[0]?.content).toContain("Body");
	});

	it("de-duplicates skills by id across compatible roots", async () => {
		const first = await mkdtemp(join(tmpdir(), "hitchquill-skills-first-"));
		const second = await mkdtemp(join(tmpdir(), "hitchquill-skills-second-"));
		await mkdir(join(first, "review"), { recursive: true });
		await mkdir(join(second, "review"), { recursive: true });
		await writeFile(join(first, "review", "SKILL.md"), "---\nname: First\n---");
		await writeFile(
			join(second, "review", "SKILL.md"),
			"---\nname: Second\n---",
		);

		const skills = await discoverSkills([
			{ path: first, scope: "project" },
			{ path: second, scope: "project" },
		]);

		expect(skills).toHaveLength(1);
		expect(skills[0]?.name).toBe("First");
	});

	it("contains skill manifests and resources within their declared root", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-skills-contained-"));
		const outside = await mkdtemp(join(tmpdir(), "hitchquill-skills-outside-"));
		await writeFile(join(outside, "SKILL.md"), "---\nid: escaped\n---\nsecret");
		await symlink(outside, join(root, "escaped"));
		await mkdir(join(root, "unsafe", "references"), { recursive: true });
		await writeFile(join(root, "unsafe", "SKILL.md"), "---\nid: unsafe\n---");
		await writeFile(join(outside, "secret.md"), "secret");
		await symlink(
			join(outside, "secret.md"),
			join(root, "unsafe", "references", "secret.md"),
		);

		const result = await discoverSkillsDetailed([
			{ path: root, scope: "project" },
		]);

		expect(result.skills).toEqual([]);
		expect(result.diagnostics.map((item) => item.message)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("skill directory resolves outside"),
				expect.stringContaining("skill references resource resolves outside"),
			]),
		);
	});

	it("persists skill enablement and trust and diagnoses dependencies", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-skill-catalog-"));
		const statePath = join(root, "state", "skills.json");
		await mkdir(join(root, "skills", "base"), { recursive: true });
		await mkdir(join(root, "skills", "review"), { recursive: true });
		await writeFile(
			join(root, "skills", "base", "SKILL.md"),
			"---\nid: base\nversion: 1.2.0\n---\nBase",
		);
		await writeFile(
			join(root, "skills", "review", "SKILL.md"),
			"---\nid: review\ndependencies: [base]\n---\nReview",
		);
		const catalog = new SkillCatalog(
			[{ path: join(root, "skills"), scope: "project" }],
			statePath,
		);
		expect(
			(await catalog.list()).skills.find((item) => item.id === "base"),
		).toMatchObject({
			version: "1.2.0",
			health: "review-required",
			provenance: {
				root: expect.stringContaining("hitchquill-skill-catalog-"),
			},
		});
		await catalog.setTrust("base", "trusted");
		await catalog.setTrust("review", "trusted");
		await catalog.setEnabled("base", false);

		const reloaded = new SkillCatalog(
			[{ path: join(root, "skills"), scope: "project" }],
			statePath,
		);
		const skills = (await reloaded.list()).skills;
		expect(skills.find((item) => item.id === "base")).toMatchObject({
			enabled: false,
			trust: "trusted",
			health: "disabled",
		});
		expect(skills.find((item) => item.id === "review")).toMatchObject({
			health: "invalid",
			issues: ["unavailable dependency: base"],
		});
		expect(await reloaded.ready()).toEqual([]);
	});

	it("keeps user skill trust across workspaces without trusting project skills", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-global-skills-"));
		const userRoot = join(root, "user", "skills");
		const userState = join(root, "user", "skill-state.json");
		await mkdir(join(userRoot, "design"), { recursive: true });
		await writeFile(
			join(userRoot, "design", "SKILL.md"),
			"---\nid: design\n---\nDesign skill",
		);
		const catalogFor = (workspace: string) =>
			new SkillCatalog(
				[
					{ path: join(workspace, ".hitchquill", "skills"), scope: "project" },
					{ path: userRoot, scope: "user" },
				],
				join(workspace, ".hitchquill", "skill-state.json"),
				workspace,
				userState,
			);
		const first = join(root, "first");
		const second = join(root, "second");
		await mkdir(join(first, ".hitchquill", "skills", "local"), {
			recursive: true,
		});
		await mkdir(second);
		await writeFile(
			join(first, ".hitchquill", "skills", "local", "SKILL.md"),
			"---\nid: local\n---\nLocal skill",
		);
		await catalogFor(first).setTrust("design", "trusted");
		expect(await catalogFor(second).ready()).toMatchObject([
			{ id: "design", scope: "user" },
		]);
		expect(
			(await catalogFor(first).list()).skills.find(
				(skill) => skill.id === "local",
			),
		).toMatchObject({ trust: "unreviewed" });
	});

	it("lets ordered hooks modify, approve, or block lifecycle operations", async () => {
		const engine = new HookEngine();
		engine.register({
			id: "sanitize",
			stage: "prompt",
			priority: 1,
			evaluate: (value) => ({
				action: "allow",
				value: String(value).replace("secret", "[redacted]"),
			}),
		});
		engine.register({
			id: "review",
			stage: "prompt",
			priority: 2,
			evaluate: (value) => ({
				action: String(value).includes("[redacted]") ? "approve" : "allow",
				value,
				reason: "sensitive prompt",
			}),
		});
		expect(await engine.evaluate("prompt", "a secret")).toMatchObject({
			action: "approve",
			reason: "sensitive prompt",
		});
	});

	it("enforces governed marketplace contracts", () => {
		const result = verifyPlugin(
			{
				id: "plugin",
				version: "1.0.0",
				publisher: "unknown",
				capabilities: ["hooks"],
				files: {},
			},
			{
				allowedPublishers: ["trusted"],
				allowedCapabilities: ["rules"],
				publicKeys: {},
				requireSignature: true,
			},
		);
		expect(result).toMatchObject({
			allowed: false,
			reason: "publisher is not allowed",
		});
	});

	it("installs verified plugins and governs update, rollback, disable, and removal", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-plugin-store-"));
		const store = new PluginStore(join(root, "installed"), {
			allowedPublishers: ["trusted"],
			allowedCapabilities: ["skills", "hooks"],
			publicKeys: {},
			requireSignature: false,
		});
		const makePackage = async (
			version: string,
			capabilities: Array<"skills" | "hooks">,
			content: string,
		) => {
			const directory = join(root, `source-${version}`);
			await mkdir(join(directory, "skills"), { recursive: true });
			await writeFile(join(directory, "skills", "review.md"), content);
			await writeFile(
				join(directory, "plugin.json"),
				JSON.stringify({
					id: "review-tools",
					version,
					publisher: "trusted",
					capabilities,
					files: {
						"skills/review.md": createHash("sha256")
							.update(content)
							.digest("hex"),
					},
				}),
			);
			return directory;
		};
		const first = await makePackage("1.0.0", ["skills"], "first");
		await store.install(first);
		await store.setEnabled("review-tools", true);
		const second = await makePackage("2.0.0", ["skills", "hooks"], "second");
		await expect(store.install(second)).rejects.toThrow(
			"unreviewed capabilities: hooks",
		);
		const updated = await store.install(second, {
			reviewedCapabilities: ["hooks"],
		});
		expect(updated).toMatchObject({ enabled: true, activeVersion: "2.0.0" });
		expect(updated.versions).toHaveLength(2);
		expect(
			await readFile(
				join(
					root,
					"installed",
					"review-tools",
					"versions",
					"2.0.0",
					"skills",
					"review.md",
				),
				"utf8",
			),
		).toBe("second");
		expect(await store.rollback("review-tools")).toMatchObject({
			activeVersion: "1.0.0",
		});
		expect(await store.setEnabled("review-tools", false)).toMatchObject({
			enabled: false,
		});
		expect(await store.remove("review-tools")).toBe(true);
		expect(await store.list()).toEqual([]);
	});

	it("rejects plugin path, symlink, and digest tampering", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-plugin-tamper-"));
		const source = join(root, "source");
		const outside = join(root, "outside.txt");
		await mkdir(source);
		await writeFile(outside, "outside");
		await symlink(outside, join(source, "payload.txt"));
		const store = new PluginStore(join(root, "installed"), {
			allowedPublishers: ["trusted"],
			allowedCapabilities: ["assets"],
			publicKeys: {},
			requireSignature: false,
		});
		await writeFile(
			join(source, "plugin.json"),
			JSON.stringify({
				id: "tampered",
				version: "1.0.0",
				publisher: "trusted",
				capabilities: ["assets"],
				files: {
					"payload.txt": createHash("sha256").update("outside").digest("hex"),
				},
			}),
		);
		await expect(store.install(source)).rejects.toThrow("regular file");

		await rm(join(source, "payload.txt"));
		await writeFile(join(source, "payload.txt"), "changed");
		await expect(store.install(source)).rejects.toThrow("digest mismatch");
		await writeFile(
			join(source, "plugin.json"),
			JSON.stringify({
				id: "tampered",
				version: "1.0.0",
				publisher: "trusted",
				capabilities: ["assets"],
				files: {
					"../outside.txt": createHash("sha256")
						.update("outside")
						.digest("hex"),
				},
			}),
		);
		await expect(store.install(source)).rejects.toThrow(
			"invalid plugin file path",
		);
	});

	it("contains project skill and plugin destinations against symlink escapes", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-customization-root-"),
		);
		const outside = await mkdtemp(
			join(tmpdir(), "hitchquill-customization-outside-"),
		);
		await mkdir(join(root, ".hitchquill"), { recursive: true });
		await symlink(outside, join(root, ".hitchquill", "skills"));
		const skills = new SkillCatalog(
			[{ path: join(root, ".hitchquill", "skills"), scope: "project" }],
			join(root, ".hitchquill", "skill-state.json"),
			root,
		);
		await expect(
			skills.create({
				id: "escaped",
				name: "Escaped",
				description: "must stay contained",
				version: "1.0.0",
				dependencies: [],
				content: "unsafe",
			}),
		).rejects.toThrow("project skill root resolves outside");

		const installed = join(root, ".hitchquill", "plugins");
		await mkdir(installed, { recursive: true });
		await symlink(outside, join(installed, "escaped-plugin"));
		const source = join(root, "plugin-source");
		await mkdir(source);
		await writeFile(
			join(source, "plugin.json"),
			JSON.stringify({
				id: "escaped-plugin",
				version: "1.0.0",
				publisher: "trusted",
				capabilities: [],
				files: {},
			}),
		);
		const plugins = new PluginStore(
			installed,
			{
				allowedPublishers: ["trusted"],
				allowedCapabilities: [],
				publicKeys: {},
				requireSignature: false,
			},
			root,
		);
		await expect(plugins.install(source)).rejects.toThrow(
			"plugin root must not be a symbolic link",
		);
	});
});
