import { z } from "zod";

const Identifier = z.string().trim().min(1).max(200);

/**
 * The managed policy is deliberately allow-list based. An empty allow-list means
 * "not managed for this capability"; once populated, clients cannot expand it.
 */
export const ManagedPolicy = z
	.object({
		teamId: Identifier,
		allowedProviders: z.array(Identifier).default([]),
		allowedModels: z.array(Identifier).default([]),
		allowedTools: z.array(Identifier).default([]),
		allowedPlugins: z.array(Identifier).default([]),
		allowedMcpServers: z.array(Identifier).default([]),
		allowedHooks: z.array(Identifier).default([]),
		allowedPermissionModes: z
			.array(z.enum(["read-only", "approval-required", "workspace-write"]))
			.default([]),
		/** No longer enforced: tasks are limited by their dollar budget. Still
		 * accepted so a stored policy that sets it stays valid. */
		maxTaskTokens: z.number().int().positive().optional(),
		retentionDays: z.number().int().min(0).max(3650),
		allowedResidencies: z.array(Identifier).default([]),
		allowedNetworkHosts: z.array(Identifier).default([]),
		allowedUpdateChannels: z.array(Identifier).default([]),
		browserEnabled: z.boolean().default(false),
		/** HitchQuill Artifacts: whether members may publish pages to the control plane. */
		artifactsEnabled: z.boolean().default(true),
		/** Widest visibility a member may give a published artifact. */
		artifactMaxVisibility: z.enum(["private", "org"]).default("org"),
	})
	.strict();

export type ManagedPolicyDocument = z.infer<typeof ManagedPolicy>;

export type ManagedRunRequest = {
	providerId?: string;
	modelId?: string;
	tools: string[];
	plugins: string[];
	mcpServers: string[];
	hooks: string[];
	permissionMode: "read-only" | "approval-required" | "workspace-write";
	networkPolicy: string[];
	dataResidency?: string;
	updateChannel?: string;
};

export type PolicyDecision = {
	retentionDays?: number;
	policyVersions: Array<{ teamId: string; version?: number }>;
};

export class ManagedPolicyDenied extends Error {
	readonly statusCode = 403;
	constructor(
		readonly capability: string,
		readonly deniedValues: string[],
	) {
		super(`managed policy denied ${capability}: ${deniedValues.join(", ")}`);
	}
}

export function applicablePolicies(
	policies: Array<ManagedPolicyDocument & { version?: number }>,
	teams: string[],
): Array<ManagedPolicyDocument & { version?: number }> {
	return policies.filter(
		(policy) => policy.teamId === "*" || teams.includes(policy.teamId),
	);
}

export function enforceManagedRunPolicy(
	policies: Array<ManagedPolicyDocument & { version?: number }>,
	request: ManagedRunRequest,
): PolicyDecision {
	for (const policy of policies) {
		assertRequiredAllowed(
			policy.allowedProviders,
			request.providerId,
			"provider",
		);
		assertRequiredAllowed(policy.allowedModels, request.modelId, "model");
		assertAllowed(policy.allowedTools, request.tools, "tool");
		assertAllowed(policy.allowedPlugins, request.plugins, "plugin");
		assertAllowed(policy.allowedMcpServers, request.mcpServers, "MCP server");
		assertAllowed(policy.allowedHooks, request.hooks, "hook");
		assertRequiredAllowed(
			policy.allowedPermissionModes,
			request.permissionMode,
			"permission mode",
		);
		assertAllowed(
			policy.allowedNetworkHosts,
			request.networkPolicy,
			"network host",
		);
		assertRequiredAllowed(
			policy.allowedResidencies,
			request.dataResidency,
			"data residency",
		);
		assertRequiredAllowed(
			policy.allowedUpdateChannels,
			request.updateChannel,
			"update channel",
		);
		if (request.tools.includes("browser") && !policy.browserEnabled)
			throw new ManagedPolicyDenied("browser", ["browser"]);
	}
	const managedRetention = policies
		.map((policy) => policy.retentionDays)
		.filter((days) => days > 0);
	return {
		retentionDays:
			managedRetention.length > 0 ? Math.min(...managedRetention) : undefined,
		policyVersions: policies.map((policy) => ({
			teamId: policy.teamId,
			version: policy.version,
		})),
	};
}

function assertRequiredAllowed(
	allowed: readonly string[],
	requested: string | undefined,
	capability: string,
): void {
	if (allowed.length === 0) return;
	if (!requested || !allowed.includes(requested))
		throw new ManagedPolicyDenied(capability, [requested ?? "<unspecified>"]);
}

function assertAllowed(
	allowed: readonly string[],
	requested: Array<string | undefined>,
	capability: string,
): void {
	if (allowed.length === 0) return;
	const denied = requested.filter(
		(value): value is string =>
			Boolean(value) && !allowed.includes(value as string),
	);
	if (denied.length > 0) throw new ManagedPolicyDenied(capability, denied);
}

/**
 * Applies managed artifact policy. Any applicable policy can disable
 * publishing or narrow visibility; policies can never widen it.
 */
export function enforceArtifactPolicy(
	policies: Array<ManagedPolicyDocument & { version?: number }>,
	visibility: "private" | "org",
): void {
	for (const policy of policies) {
		if (policy.artifactsEnabled === false)
			throw new ManagedPolicyDenied("artifact publishing", [policy.teamId]);
		if (visibility === "org" && policy.artifactMaxVisibility === "private")
			throw new ManagedPolicyDenied("artifact visibility", [visibility]);
	}
}
