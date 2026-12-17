import { describe, expect, it } from "vitest";
import {
	applicablePolicies,
	enforceManagedRunPolicy,
	ManagedPolicy,
} from "./enterprise-policy.js";

const base = ManagedPolicy.parse({
	teamId: "team-a",
	allowedProviders: ["openai"],
	allowedModels: ["gpt-enterprise"],
	allowedTools: ["git", "terminal"],
	allowedPlugins: ["review"],
	allowedMcpServers: ["issues"],
	allowedHooks: ["pre-commit"],
	allowedPermissionModes: ["approval-required"],
	maxTaskTokens: 10_000,
	retentionDays: 30,
	allowedResidencies: ["eu-west"],
	allowedNetworkHosts: ["api.openai.com"],
	allowedUpdateChannels: ["stable"],
});

describe("managed enterprise policy", () => {
	it("enforces every managed capability and returns the strictest retention", () => {
		const decision = enforceManagedRunPolicy(
			[base, { ...base, teamId: "*", retentionDays: 7, version: 4 }],
			{
				providerId: "openai",
				modelId: "gpt-enterprise",
				tools: ["git"],
				plugins: ["review"],
				mcpServers: ["issues"],
				hooks: ["pre-commit"],
				permissionMode: "approval-required",
				networkPolicy: ["api.openai.com"],
				dataResidency: "eu-west",
				updateChannel: "stable",
			},
		);
		expect(decision.retentionDays).toBe(7);
		expect(decision.policyVersions).toContainEqual({ teamId: "*", version: 4 });
	});

	it("ignores zero as unmanaged when composing retention", () => {
		const decision = enforceManagedRunPolicy(
			[
				{ ...base, retentionDays: 0 },
				{ ...base, teamId: "*", retentionDays: 7 },
			],
			{
				providerId: "openai",
				modelId: "gpt-enterprise",
				tools: ["git"],
				plugins: ["review"],
				mcpServers: ["issues"],
				hooks: ["pre-commit"],
				permissionMode: "approval-required",
				networkPolicy: ["api.openai.com"],
				dataResidency: "eu-west",
				updateChannel: "stable",
			},
		);
		expect(decision.retentionDays).toBe(7);
	});

	it.each([
		["provider", { providerId: "unmanaged" }],
		["model", { modelId: "unmanaged" }],
		["tool", { tools: ["browser"] }],
		["plugin", { plugins: ["unsigned"] }],
		["MCP server", { mcpServers: ["shell"] }],
		["hook", { hooks: ["post-tool"] }],
		["permission mode", { permissionMode: "workspace-write" }],
		["network host", { networkPolicy: ["example.com"] }],
		["data residency", { dataResidency: "us-east" }],
		["update channel", { updateChannel: "nightly" }],
	])("denies an unmanaged %s", (capability, override) => {
		expect(() =>
			enforceManagedRunPolicy([base], {
				providerId: "openai",
				modelId: "gpt-enterprise",
				tools: ["git"],
				plugins: ["review"],
				mcpServers: ["issues"],
				hooks: ["pre-commit"],
				permissionMode: "approval-required",
				networkPolicy: ["api.openai.com"],
				dataResidency: "eu-west",
				updateChannel: "stable",
				...override,
			} as never),
		).toThrow(`managed policy denied ${capability}`);
	});

	it("applies only global and authenticated team policies", () => {
		expect(
			applicablePolicies(
				[base, { ...base, teamId: "team-b" }, { ...base, teamId: "*" }],
				["team-a"],
			).map((policy) => policy.teamId),
		).toEqual(["team-a", "*"]);
	});

	it("fails closed when a managed scalar capability is omitted", () => {
		expect(() =>
			enforceManagedRunPolicy([base], {
				modelId: "gpt-enterprise",
				tools: [],
				plugins: [],
				mcpServers: [],
				hooks: [],
				permissionMode: "approval-required",
				networkPolicy: [],
				dataResidency: "eu-west",
				updateChannel: "stable",
			}),
		).toThrow("managed policy denied provider: <unspecified>");
	});
});
