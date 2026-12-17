import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import {
	createHash,
	createPublicKey,
	randomUUID,
	verify as verifySignature,
} from "node:crypto";
import { chmod, lstat, mkdir, readFile, rm, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

export const HARNESS_PROTOCOL_VERSION = "1.0.0";
export const HARNESS_PROTOCOL_RANGE = ">=1.0.0 <2.0.0";

const Identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const HttpUrl = z.string().url();

export const HarnessTrust = z.enum([
	"built-in",
	"org-signed",
	"user-local-unverified",
]);
export type HarnessTrust = z.infer<typeof HarnessTrust>;

export const HarnessCapability = z.enum([
	"workspace.lifecycle",
	"session.lifecycle",
	"run.lifecycle",
	"prompt",
	"steer",
	"interrupt",
	"resume",
	"replay",
	"context",
	"attachments",
	"tool-proposals",
	"approvals",
	"usage",
	"checkpoints",
	"tasks",
	"subagents",
	"compaction",
	"shutdown",
]);
export type HarnessCapability = z.infer<typeof HarnessCapability>;

export const BrokeredTool = z.enum([
	"file.read",
	"file.edit",
	"terminal",
	"git",
	"network",
	"mcp",
	"browser",
	"secret.reference",
	"subagent",
	"external-effect",
]);
export type BrokeredTool = z.infer<typeof BrokeredTool>;

export const HarnessTransport = z.discriminatedUnion("type", [
	z.looseObject({
		type: z.literal("builtin"),
		adapter: z.enum(["native", "opencode"]),
	}),
	z.looseObject({
		type: z.literal("executable"),
		executable: z.string().min(1),
		args: z.array(z.string()).default([]),
		cwd: z.string().optional(),
	}),
	z.looseObject({
		type: z.literal("container"),
		image: z.string().min(1),
		digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
		args: z.array(z.string()).default([]),
	}),
	z.looseObject({
		type: z.literal("socket"),
		url: HttpUrl.or(z.string().regex(/^(?:unix|npipe):\/\//)),
		credentialRef: z.string().min(1),
	}),
	z.looseObject({
		type: z.literal("https"),
		url: HttpUrl.refine((value) => value.startsWith("https://"), {
			message: "remote harness endpoints require HTTPS",
		}),
		credentialRef: z.string().min(1),
	}),
]);
export type HarnessTransport = z.infer<typeof HarnessTransport>;

export const HarnessManifest = z
	.looseObject({
		schemaVersion: z.literal("1"),
		id: Identifier,
		name: z.string().min(1).max(200),
		version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
		protocol: z.looseObject({
			range: z.string().min(1),
		}),
		transport: HarnessTransport,
		trust: HarnessTrust,
		capabilities: z.array(HarnessCapability).min(1),
		brokeredTools: z.array(BrokeredTool).default([]),
		models: z.array(z.string()).default([]),
		dataResidency: z.array(z.string()).default(["local"]),
		digest: Sha256.optional(),
		signature: z
			.looseObject({
				algorithm: z.literal("Ed25519"),
				keyId: Identifier,
				value: z.string().min(1),
			})
			.optional(),
		supplyChain: z
			.looseObject({
				sbomUrl: HttpUrl.optional(),
				license: z.string().min(1),
				sourceUrl: HttpUrl.optional(),
			})
			.optional(),
	})
	.superRefine((manifest, context) => {
		if (manifest.id === "native" && manifest.trust !== "built-in") {
			context.addIssue({
				code: "custom",
				path: ["trust"],
				message: "the native harness id is reserved",
			});
		}
		if (
			manifest.transport.type !== "builtin" &&
			manifest.trust === "built-in"
		) {
			context.addIssue({
				code: "custom",
				path: ["trust"],
				message: "external transports cannot claim built-in trust",
			});
		}
		if (
			manifest.transport.type === "socket" &&
			manifest.transport.url.startsWith("http")
		) {
			const hostname = new URL(manifest.transport.url).hostname;
			if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname)) {
				context.addIssue({
					code: "custom",
					path: ["transport", "url"],
					message: "socket HTTP transports must use a loopback host",
				});
			}
		}
		if (
			manifest.trust === "org-signed" &&
			(!manifest.digest || !manifest.signature)
		) {
			context.addIssue({
				code: "custom",
				path: ["signature"],
				message: "org-signed harnesses require a digest and Ed25519 signature",
			});
		}
	});
export type HarnessManifest = z.infer<typeof HarnessManifest>;

export const nativeHarnessManifest: HarnessManifest = {
	schemaVersion: "1",
	id: "native",
	name: "HitchQuill Native",
	version: "0.1.0",
	protocol: { range: HARNESS_PROTOCOL_RANGE },
	transport: { type: "builtin", adapter: "native" },
	trust: "built-in",
	capabilities: HarnessCapability.options,
	brokeredTools: BrokeredTool.options,
	models: [],
	dataResidency: ["local"],
	supplyChain: { license: "Apache-2.0" },
};

export const opencodeHarnessManifest: HarnessManifest = {
	schemaVersion: "1",
	id: "opencode",
	name: "OpenCode",
	version: "1.18.9",
	protocol: { range: HARNESS_PROTOCOL_RANGE },
	transport: { type: "builtin", adapter: "opencode" },
	trust: "built-in",
	capabilities: [
		"session.lifecycle",
		"run.lifecycle",
		"prompt",
		"interrupt",
		"replay",
		"context",
		"attachments",
		"usage",
		"tool-proposals",
		"approvals",
		"shutdown",
	],
	brokeredTools: ["terminal", "file.edit"],
	models: [],
	dataResidency: ["local"],
	supplyChain: {
		license: "MIT",
		sourceUrl: "https://github.com/anomalyco/opencode",
	},
};

export const HarnessLimits = z.looseObject({
	commandTimeoutMs: z
		.number()
		.int()
		.positive()
		.max(60 * 60_000)
		.default(60_000),
	startupTimeoutMs: z.number().int().positive().max(120_000).default(15_000),
	heartbeatMs: z.number().int().positive().max(60_000).default(10_000),
	maxFrameBytes: z.number().int().positive().max(16_000_000).default(1_000_000),
	maxBufferedBytes: z
		.number()
		.int()
		.positive()
		.max(64_000_000)
		.default(4_000_000),
	maxRunOutputBytes: z
		.number()
		.int()
		.positive()
		.max(256_000_000)
		.default(16_000_000),
	maxMemoryMb: z.number().int().positive().optional(),
	maxCpuPercent: z.number().positive().max(100).optional(),
});
export type HarnessLimits = z.infer<typeof HarnessLimits>;

export const HarnessRegistration = z
	.looseObject({
		manifest: HarnessManifest,
		enabled: z.boolean().default(true),
		workspaceRoots: z.array(z.string()).min(1),
		allowedHosts: z.array(z.string()).default([]),
		environmentKeys: z.array(z.string()).default([]),
		secretRefs: z.array(z.string()).default([]),
		sandboxProfile: z.string().default("harness-untrusted"),
		limits: HarnessLimits.default(HarnessLimits.parse({})),
		installedAt: z.string().datetime(),
		source: z.enum(["catalog", "file", "local", "admin"]),
		trustConfirmedAt: z.string().datetime().optional(),
	})
	.superRefine((registration, context) => {
		if (
			registration.manifest.trust === "user-local-unverified" &&
			!registration.trustConfirmedAt
		) {
			context.addIssue({
				code: "custom",
				path: ["trustConfirmedAt"],
				message:
					"local unverified harnesses require explicit trust confirmation",
			});
		}
	});
export type HarnessRegistration = z.infer<typeof HarnessRegistration>;

export const HarnessTeamPolicy = z.looseObject({
	customHarnesses: z.enum(["allow", "signed-only", "deny"]).default("allow"),
	allowedHarnessIds: z.array(Identifier).default([]),
	pinnedVersions: z.record(Identifier, z.string()).default({}),
	minimumVersions: z.record(Identifier, z.string()).default({}),
	revokedDigests: z.array(Sha256).default([]),
	allowedCapabilities: z
		.array(HarnessCapability)
		.default(HarnessCapability.options),
	allowedTools: z.array(BrokeredTool).default(BrokeredTool.options),
	allowedModels: z.array(z.string()).default([]),
	allowedResidencies: z.array(z.string()).default(["local"]),
	remoteEndpoints: z.boolean().default(false),
});
export type HarnessTeamPolicy = z.infer<typeof HarnessTeamPolicy>;

export const HarnessContext = z.looseObject({
	workspaceRoot: z.string().min(1),
	sessionId: z.string().min(1).optional(),
	runId: z.string().min(1).optional(),
	traceId: z.string().min(1),
	userId: z.string().min(1).optional(),
	teamId: z.string().min(1).optional(),
	mode: z.string().optional(),
});
export type HarnessContext = z.infer<typeof HarnessContext>;

export const HarnessToolProposal = z.looseObject({
	id: z.string().min(1),
	tool: BrokeredTool,
	operation: z.string().min(1),
	arguments: z.record(z.string(), z.unknown()).default({}),
	reason: z.string().min(1),
	idempotencyKey: z.string().min(1),
	// "daemon" (default): HitchQuill performs the actual effect itself via its own
	// tool runtime, and the proposal's result *is* that effect's return value —
	// this is the original, and still the normal, meaning of a proposal.
	// "harness": the harness will perform the effect itself locally (its own
	// tool has no way to accept a substitute result instead of really running)
	// — the daemon's role here is only to decide whether to allow it, using
	// the same approval UI as any other tool call, and the "result" is just
	// that decision ({approved}), not an executed value.
	executionOwner: z.enum(["daemon", "harness"]).default("daemon"),
});
export type HarnessToolProposal = z.infer<typeof HarnessToolProposal>;

export const HarnessRuntimeEvent = z.looseObject({
	protocolVersion: z.string(),
	sessionId: z.string().min(1),
	runId: z.string().min(1),
	cursor: z.number().int().nonnegative(),
	eventId: z.string().min(1),
	timestamp: z.string().datetime(),
	type: z.enum([
		"run.started",
		"text.delta",
		"tool.proposal",
		"tool.result",
		// Purely informational — a tool the harness is running (or already
		// ran) on its own, with no approval/execution decision for the daemon
		// to make (unlike tool.proposal). Lets a harness surface its own
		// internal tool activity as a real UI card instead of it either being
		// invisible or having to be smuggled into the visible answer text.
		"tool.status",
		"approval.requested",
		"approval.resolved",
		"usage.reported",
		"checkpoint",
		"task",
		"subagent",
		"compaction",
		"heartbeat",
		"run.completed",
		"run.failed",
	]),
	data: z.record(z.string(), z.unknown()).default({}),
});
export type HarnessRuntimeEvent = z.infer<typeof HarnessRuntimeEvent>;

export type HarnessInitializeRequest = {
	protocolRange: string;
	client: { name: string; version: string };
	requestedCapabilities: HarnessCapability[];
	context: HarnessContext;
};

export type HarnessInitializeResult = {
	protocolVersion: string;
	manifest: HarnessManifest;
	capabilities: HarnessCapability[];
	tools: BrokeredTool[];
	instanceId: string;
};

export type HarnessCommand =
	| { type: "workspace.open"; commandId: string; context: HarnessContext }
	| { type: "workspace.close"; commandId: string; context: HarnessContext }
	| { type: "session.create"; commandId: string; context: HarnessContext }
	| {
			type: "session.import";
			commandId: string;
			context: HarnessContext;
			data: unknown;
	  }
	| { type: "session.export"; commandId: string; context: HarnessContext }
	| {
			type: "run.prompt";
			commandId: string;
			context: HarnessContext;
			prompt: string;
			history?: Array<{
				id: string;
				role: "user" | "assistant" | "system" | "tool";
				content: string;
				runId?: string;
				toolCallId?: string;
				/** Present on an assistant tool call. `content` always also
				 * describes the call (and a tool message its result) as text, so
				 * a harness without structured tool history still sees it. */
				toolRequest?: {
					id: string;
					tool: string;
					arguments: Record<string, unknown>;
				};
			}>;
			mode?: string;
			model?: string;
			compaction?: unknown;
			attachments: Array<{
				id: string;
				path?: string;
				reason?: string;
				content: string;
				sensitivity: "normal" | "sensitive";
			}>;
	  }
	| {
			type: "run.steer";
			commandId: string;
			context: HarnessContext;
			prompt: string;
	  }
	| { type: "run.interrupt"; commandId: string; context: HarnessContext }
	| { type: "run.resume"; commandId: string; context: HarnessContext }
	| {
			type: "tool.result";
			commandId: string;
			context: HarnessContext;
			proposalId: string;
			result: unknown;
	  }
	| {
			type: "approval.result";
			commandId: string;
			context: HarnessContext;
			requestId: string;
			decision: "approved" | "denied";
	  }
	| { type: "compaction.request"; commandId: string; context: HarnessContext };

export interface HarnessAdapter {
	readonly manifest: HarnessManifest;
	initialize(
		request: HarnessInitializeRequest,
	): Promise<HarnessInitializeResult>;
	health(signal?: AbortSignal): Promise<{
		ok: boolean;
		latencyMs: number;
		message?: string;
	}>;
	command(command: HarnessCommand, signal?: AbortSignal): Promise<unknown>;
	events(
		context: HarnessContext & { sessionId: string; runId: string },
		cursor: number,
		signal?: AbortSignal,
	): AsyncIterable<HarnessRuntimeEvent>;
	shutdown(reason: string): Promise<void>;
}

export const HarnessScope = z.enum(["team", "user", "workspace", "chat"]);
export type HarnessScope = z.infer<typeof HarnessScope>;
export const ScopedHarnessRegistration = z.looseObject({
	scope: HarnessScope,
	scopeId: z.string().min(1),
	registration: HarnessRegistration,
});
export type ScopedHarnessRegistration = z.infer<
	typeof ScopedHarnessRegistration
>;
export const HarnessSelection = z.looseObject({
	scope: HarnessScope,
	scopeId: z.string().min(1),
	harnessId: Identifier,
	selectedAt: z.string().datetime(),
});
export type HarnessSelection = z.infer<typeof HarnessSelection>;

const SCOPE_PRECEDENCE: readonly HarnessScope[] = [
	"chat",
	"workspace",
	"user",
	"team",
];

export class HarnessRegistry {
	private readonly registrations = new Map<string, ScopedHarnessRegistration>();
	private readonly selections = new Map<string, HarnessSelection>();

	constructor(
		private readonly teamPolicy: HarnessTeamPolicy = HarnessTeamPolicy.parse(
			{},
		),
		private readonly defaultHarnessId = "native",
	) {
		this.register({
			scope: "team",
			scopeId: "builtin",
			registration: HarnessRegistration.parse({
				manifest: nativeHarnessManifest,
				workspaceRoots: ["*"],
				installedAt: new Date(0).toISOString(),
				source: "catalog",
			}),
		});
		this.register({
			scope: "team",
			scopeId: "builtin",
			registration: HarnessRegistration.parse({
				manifest: opencodeHarnessManifest,
				workspaceRoots: ["*"],
				installedAt: new Date(0).toISOString(),
				source: "catalog",
			}),
		});
	}

	register(entry: ScopedHarnessRegistration): void {
		const scoped = ScopedHarnessRegistration.parse(entry);
		const parsed = scoped.registration;
		enforceTeamPolicy(parsed, this.teamPolicy);
		const key = this.registrationKey(
			scoped.scope,
			scoped.scopeId,
			parsed.manifest.id,
		);
		if (
			["native", "opencode"].includes(parsed.manifest.id) &&
			key !== `team:builtin:${parsed.manifest.id}`
		) {
			throw new Error(
				`the ${parsed.manifest.id} harness registration cannot be replaced`,
			);
		}
		this.registrations.set(key, {
			...scoped,
			registration: structuredClone(parsed),
		});
	}

	remove(scope: HarnessScope, scopeId: string, harnessId: string): boolean {
		if (["native", "opencode"].includes(harnessId))
			throw new Error(`the ${harnessId} harness cannot be removed`);
		return this.registrations.delete(
			this.registrationKey(scope, scopeId, harnessId),
		);
	}

	select(selection: HarnessSelection): void {
		const parsed = HarnessSelection.parse(selection);
		const registered = [...this.registrations.values()].find(
			(entry) =>
				entry.registration.manifest.id === parsed.harnessId &&
				entry.registration.enabled,
		)?.registration;
		if (!registered?.enabled) {
			throw new Error(
				`harness is not registered in the active scopes: ${selection.harnessId}`,
			);
		}
		this.selections.set(`${parsed.scope}:${parsed.scopeId}`, {
			...parsed,
		});
	}

	resolve(input: Partial<Record<HarnessScope, string>>): HarnessRegistration {
		for (const scope of SCOPE_PRECEDENCE) {
			const scopeId = input[scope];
			if (!scopeId) continue;
			const selected = this.selections.get(`${scope}:${scopeId}`);
			if (!selected) continue;
			const found = this.resolveById(selected.harnessId, input);
			if (found) return found;
		}
		return (this.resolveById(this.defaultHarnessId, input) ??
			this.resolveById("native", input)) as HarnessRegistration;
	}

	list(
		input: Partial<Record<HarnessScope, string>> = {},
	): HarnessRegistration[] {
		const byId = new Map<string, HarnessRegistration>();
		for (const scope of [...SCOPE_PRECEDENCE].reverse()) {
			const scopeId = input[scope];
			for (const entry of this.registrations.values()) {
				if (
					entry.scope === scope &&
					(entry.scopeId === scopeId ||
						(entry.scope === "team" && entry.scopeId === "builtin"))
				) {
					byId.set(
						entry.registration.manifest.id,
						structuredClone(entry.registration),
					);
				}
			}
		}
		return [...byId.values()];
	}

	private resolveById(
		harnessId: string,
		input: Partial<Record<HarnessScope, string>>,
	): HarnessRegistration | undefined {
		for (const scope of SCOPE_PRECEDENCE) {
			const scopeId = input[scope];
			if (!scopeId) continue;
			const found = this.registrations.get(
				this.registrationKey(scope, scopeId, harnessId),
			)?.registration;
			if (found?.enabled) return structuredClone(found);
		}
		const builtin = this.registrations.get(
			`team:builtin:${harnessId}`,
		)?.registration;
		return builtin?.enabled ? structuredClone(builtin) : undefined;
	}

	private registrationKey(
		scope: HarnessScope,
		scopeId: string,
		harnessId: string,
	): string {
		return `${scope}:${scopeId}:${harnessId}`;
	}
}

export function enforceTeamPolicy(
	registration: HarnessRegistration,
	policy: HarnessTeamPolicy,
): void {
	const manifest = registration.manifest;
	if (manifest.trust === "built-in") return;
	if (policy.customHarnesses === "deny") {
		throw new Error("custom harnesses are disabled by team policy");
	}
	if (
		policy.customHarnesses === "signed-only" &&
		manifest.trust !== "org-signed"
	) {
		throw new Error("team policy requires an org-signed harness");
	}
	if (
		policy.allowedHarnessIds.length &&
		!policy.allowedHarnessIds.includes(manifest.id)
	) {
		throw new Error("harness is not in the team allowlist");
	}
	if (
		policy.pinnedVersions[manifest.id] &&
		policy.pinnedVersions[manifest.id] !== manifest.version
	) {
		throw new Error("harness version does not match the team pin");
	}
	const minimumVersion = policy.minimumVersions[manifest.id];
	if (
		minimumVersion &&
		compareVersion(
			parseVersion(manifest.version),
			parseVersion(minimumVersion),
		) < 0
	) {
		throw new Error("harness version rollback is denied by team policy");
	}
	if (manifest.digest && policy.revokedDigests.includes(manifest.digest)) {
		throw new Error("harness release has been revoked");
	}
	for (const capability of manifest.capabilities) {
		if (!policy.allowedCapabilities.includes(capability)) {
			throw new Error(`harness capability is denied: ${capability}`);
		}
	}
	for (const tool of manifest.brokeredTools) {
		if (!policy.allowedTools.includes(tool)) {
			throw new Error(`harness tool scope is denied: ${tool}`);
		}
	}
	if (
		policy.allowedModels.length &&
		manifest.models.some((model) => !policy.allowedModels.includes(model))
	) {
		throw new Error("harness claims a model outside team policy");
	}
	if (
		manifest.dataResidency.some(
			(residency) => !policy.allowedResidencies.includes(residency),
		)
	) {
		throw new Error("harness data residency is denied by team policy");
	}
	if (manifest.transport.type === "https" && policy.remoteEndpoints !== true) {
		throw new Error("remote harness endpoints are disabled by team policy");
	}
}

export function negotiateProtocol(
	localRange: string,
	remoteRange: string,
): string {
	const supported = [HARNESS_PROTOCOL_VERSION];
	const version = supported.find(
		(candidate) =>
			satisfiesRange(candidate, localRange) &&
			satisfiesRange(candidate, remoteRange),
	);
	if (!version) {
		throw new Error(
			`incompatible harness protocol ranges: ${localRange} vs ${remoteRange}`,
		);
	}
	return version;
}

export function satisfiesRange(version: string, range: string): boolean {
	const current = parseVersion(version);
	return range
		.trim()
		.split(/\s+/)
		.every((clause) => {
			const match = clause.match(/^(>=|<=|>|<|\^|~)?(\d+\.\d+\.\d+)$/);
			if (!match) return false;
			const operator = match[1] ?? "=";
			const target = parseVersion(match[2] as string);
			const compared = compareVersion(current, target);
			if (operator === ">=") return compared >= 0;
			if (operator === "<=") return compared <= 0;
			if (operator === ">") return compared > 0;
			if (operator === "<") return compared < 0;
			if (operator === "^") return compared >= 0 && current[0] === target[0];
			if (operator === "~")
				return (
					compared >= 0 && current[0] === target[0] && current[1] === target[1]
				);
			return compared === 0;
		});
}

export async function verifyHarnessArtifact(
	manifestInput: HarnessManifest,
	options: {
		artifactPath?: string;
		trustedKeys?: Record<string, string | Buffer>;
	},
): Promise<{ digest?: string; signatureVerified: boolean }> {
	const manifest = HarnessManifest.parse(manifestInput);
	let digest = manifest.digest;
	if (options.artifactPath) {
		digest = createHash("sha256")
			.update(await readFile(options.artifactPath))
			.digest("hex");
		if (manifest.digest && digest !== manifest.digest) {
			throw new Error("harness artifact SHA-256 mismatch");
		}
	}
	if (!manifest.signature) return { digest, signatureVerified: false };
	const key = options.trustedKeys?.[manifest.signature.keyId];
	if (!key) throw new Error("harness signing key is not trusted");
	const payload = canonicalManifest(manifest);
	const valid = verifySignature(
		null,
		Buffer.from(payload),
		createPublicKey(key),
		Buffer.from(manifest.signature.value, "base64"),
	);
	if (!valid) throw new Error("harness manifest signature is invalid");
	return { digest, signatureVerified: true };
}

export type HarnessProcessRecord = {
	harnessId: string;
	pid: number;
	instanceId: string;
	startedAt: string;
	exitedAt?: string;
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
	restartCount: number;
	status: "running" | "exited";
};

export class HarnessProcessRegistry {
	private readonly records = new Map<number, HarnessProcessRecord>();
	private readonly restarts = new Map<string, number>();
	private readonly starts = new Map<string, number[]>();

	assertCanStart(harnessId: string, now = Date.now()): void {
		const recent = (this.starts.get(harnessId) ?? []).filter(
			(timestamp) => now - timestamp < 60_000,
		);
		if (recent.length >= 5)
			throw new Error(
				`harness crash-loop protection blocked restart: ${harnessId}`,
			);
		recent.push(now);
		this.starts.set(harnessId, recent);
	}

	started(harnessId: string, pid: number): HarnessProcessRecord {
		const restartCount = this.restarts.get(harnessId) ?? 0;
		this.restarts.set(harnessId, restartCount + 1);
		const record: HarnessProcessRecord = {
			harnessId,
			pid,
			instanceId: `${harnessId}:${pid}:${Date.now()}`,
			startedAt: new Date().toISOString(),
			restartCount,
			status: "running",
		};
		this.records.set(pid, record);
		return structuredClone(record);
	}

	exited(
		pid: number,
		code: number | null,
		signal: NodeJS.Signals | null,
	): void {
		const record = this.records.get(pid);
		if (!record) return;
		record.status = "exited";
		record.exitedAt = new Date().toISOString();
		record.exitCode = code;
		record.signal = signal;
	}

	forHarness(harnessId: string): HarnessProcessRecord[] {
		return [...this.records.values()]
			.filter((record) => record.harnessId === harnessId)
			.map((record) => structuredClone(record));
	}

	snapshot(): HarnessProcessRecord[] {
		return [...this.records.values()].map((record) => structuredClone(record));
	}

	pruneExited(): number {
		let pruned = 0;
		for (const [pid, record] of this.records) {
			if (record.status === "exited") {
				this.records.delete(pid);
				pruned++;
			}
		}
		return pruned;
	}
}

export const harnessProcessRegistry = new HarnessProcessRegistry();

export class StdioHarnessAdapter implements HarnessAdapter {
	readonly manifest: HarnessManifest;
	private child?: ChildProcessWithoutNullStreams;
	private nextId = 0;
	private bufferedBytes = 0;
	private readonly pending = new Map<
		number,
		{
			resolve(value: unknown): void;
			reject(error: Error): void;
			timeout: NodeJS.Timeout;
		}
	>();
	private readonly streams = new Map<
		string,
		Array<(event: HarnessRuntimeEvent) => void>
	>();
	private readonly streamBytes = new Map<string, number>();

	constructor(
		manifest: HarnessManifest,
		private readonly environment: Record<string, string> = {},
		private readonly limits: HarnessLimits = HarnessLimits.parse({}),
		private readonly launch?: {
			command: string;
			args: string[];
			cwd?: string;
			env: NodeJS.ProcessEnv;
		},
		private readonly processes: HarnessProcessRegistry = harnessProcessRegistry,
	) {
		this.manifest = HarnessManifest.parse(manifest);
		if (
			this.manifest.transport.type !== "executable" &&
			!(this.manifest.transport.type === "container" && this.launch)
		) {
			throw new Error(
				"stdio adapter requires an executable or prepared container transport",
			);
		}
	}

	async initialize(
		request: HarnessInitializeRequest,
	): Promise<HarnessInitializeResult> {
		this.start();
		const result = (await this.call(
			"initialize",
			request,
		)) as HarnessInitializeResult;
		const parsedManifest = HarnessManifest.parse(result.manifest);
		if (
			parsedManifest.id !== this.manifest.id ||
			parsedManifest.version !== this.manifest.version
		) {
			throw new Error("runtime manifest does not match registered manifest");
		}
		const protocolVersion = negotiateProtocol(
			request.protocolRange,
			parsedManifest.protocol.range,
		);
		for (const capability of result.capabilities) {
			if (!this.manifest.capabilities.includes(capability)) {
				throw new Error(
					`runtime claimed an unregistered capability: ${capability}`,
				);
			}
		}
		for (const tool of result.tools) {
			if (!this.manifest.brokeredTools.includes(tool)) {
				throw new Error(
					`runtime claimed an unregistered brokered tool: ${tool}`,
				);
			}
		}
		return { ...result, protocolVersion };
	}

	async health(): Promise<{
		ok: boolean;
		latencyMs: number;
		message?: string;
	}> {
		const started = performance.now();
		const result = (await this.call("health", {})) as {
			ok: boolean;
			message?: string;
		};
		return { ...result, latencyMs: performance.now() - started };
	}

	command(command: HarnessCommand, signal?: AbortSignal): Promise<unknown> {
		return this.call("command", command, signal);
	}

	async *events(
		context: HarnessContext & { sessionId: string; runId: string },
		cursor: number,
		signal?: AbortSignal,
	): AsyncIterable<HarnessRuntimeEvent> {
		const streamKey = `${context.sessionId}:${context.runId}`;
		const queue: HarnessRuntimeEvent[] = [];
		let wake: (() => void) | undefined;
		const listener = (event: HarnessRuntimeEvent) => {
			queue.push(event);
			wake?.();
			wake = undefined;
		};
		const listeners = this.streams.get(streamKey) ?? [];
		listeners.push(listener);
		this.streams.set(streamKey, listeners);
		this.streamBytes.set(streamKey, 0);
		await this.call("events/subscribe", { context, cursor }, signal);
		let expected = cursor;
		let repairs = 0;
		try {
			while (!signal?.aborted) {
				if (queue.length === 0) {
					await new Promise<void>((resolve) => {
						wake = resolve;
						signal?.addEventListener("abort", () => resolve(), { once: true });
					});
				}
				const event = queue.shift();
				if (!event) continue;
				if (event.cursor < expected) continue;
				if (event.cursor > expected) {
					if (repairs++ >= 3) {
						throw new Error(
							`harness event gap could not be repaired: expected cursor ${expected}, received ${event.cursor}`,
						);
					}
					queue.unshift(event);
					await this.call(
						"events/subscribe",
						{ context, cursor: expected, replay: true },
						signal,
					);
					continue;
				}
				repairs = 0;
				expected += 1;
				yield event;
				if (event.type === "run.completed" || event.type === "run.failed")
					return;
			}
		} finally {
			this.streams.set(
				streamKey,
				(this.streams.get(streamKey) ?? []).filter((item) => item !== listener),
			);
			this.streamBytes.delete(streamKey);
		}
	}

	async shutdown(reason: string): Promise<void> {
		if (!this.child) return;
		await this.call("shutdown", { reason }).catch(() => undefined);
		this.child.kill("SIGTERM");
		const child = this.child;
		await Promise.race([
			new Promise<void>((resolve) => child.once("exit", () => resolve())),
			new Promise<void>((resolve) =>
				setTimeout(() => {
					child.kill("SIGKILL");
					resolve();
				}, 5_000),
			),
		]);
		this.child = undefined;
	}

	private start(): void {
		if (this.child) return;
		const transport = this.manifest.transport;
		const launch =
			this.launch ??
			(transport.type === "executable"
				? {
						command: transport.executable,
						args: transport.args,
						cwd: transport.cwd,
						env: this.environment,
					}
				: undefined);
		if (!launch) throw new Error("invalid stdio transport");
		this.processes.assertCanStart(this.manifest.id);
		this.child = spawn(launch.command, launch.args, {
			cwd: launch.cwd,
			env: launch.env,
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		const pid = this.child.pid;
		if (pid !== undefined) this.processes.started(this.manifest.id, pid);
		this.child.once("exit", (code, signal) => {
			if (pid !== undefined) this.processes.exited(pid, code, signal);
			const error = new Error(
				`harness exited code=${code ?? "none"} signal=${signal ?? "none"}`,
			);
			for (const pending of this.pending.values()) {
				clearTimeout(pending.timeout);
				pending.reject(error);
			}
			this.pending.clear();
			this.child = undefined;
		});
		const lines = createInterface({
			input: this.child.stdout,
			terminal: false,
		});
		lines.on("line", (line) => {
			try {
				this.receive(line);
			} catch {
				void this.shutdown("invalid or excessive harness output");
			}
		});
	}

	private call(
		method: string,
		params: unknown,
		signal?: AbortSignal,
	): Promise<unknown> {
		this.start();
		const child = this.child;
		if (!child)
			return Promise.reject(new Error("harness process is unavailable"));
		const id = this.nextId++;
		const encoded = `${JSON.stringify({
			jsonrpc: "2.0",
			id,
			method,
			params,
		})}\n`;
		if (Buffer.byteLength(encoded) > this.limits.maxFrameBytes) {
			return Promise.reject(new Error("harness request exceeds frame limit"));
		}
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`harness request timed out: ${method}`));
			}, this.limits.commandTimeoutMs);
			this.pending.set(id, { resolve, reject, timeout });
			const abort = () => {
				this.pending.delete(id);
				clearTimeout(timeout);
				reject(signal?.reason ?? new Error("harness request cancelled"));
			};
			signal?.addEventListener("abort", abort, { once: true });
			child.stdin.write(encoded, (error) => {
				if (error) abort();
			});
		});
	}

	private receive(line: string): void {
		const bytes = Buffer.byteLength(line);
		if (bytes > this.limits.maxFrameBytes) {
			void this.shutdown("oversized frame");
			return;
		}
		this.bufferedBytes += bytes;
		if (this.bufferedBytes > this.limits.maxBufferedBytes) {
			void this.shutdown("backpressure limit exceeded");
			return;
		}
		try {
			const message = JSON.parse(line) as {
				id?: number;
				result?: unknown;
				error?: { message?: string };
				method?: string;
				params?: unknown;
			};
			if (message.id !== undefined) {
				const pending = this.pending.get(message.id);
				if (!pending) return;
				this.pending.delete(message.id);
				clearTimeout(pending.timeout);
				if (message.error) {
					pending.reject(
						new Error(message.error.message ?? "harness RPC failed"),
					);
				} else pending.resolve(message.result);
				return;
			}
			if (message.method === "runtime/event") {
				const event = HarnessRuntimeEvent.parse(message.params);
				const streamKey = `${event.sessionId}:${event.runId}`;
				const streamBytes = (this.streamBytes.get(streamKey) ?? 0) + bytes;
				if (streamBytes > this.limits.maxRunOutputBytes) {
					throw new Error("harness run output cap exceeded");
				}
				this.streamBytes.set(streamKey, streamBytes);
				for (const listener of this.streams.get(streamKey) ?? []) {
					listener(event);
				}
			}
		} finally {
			this.bufferedBytes -= bytes;
		}
	}
}

export class HttpHarnessAdapter implements HarnessAdapter {
	readonly manifest: HarnessManifest;
	private nextId = 0;

	constructor(
		manifest: HarnessManifest,
		private readonly credential: () => Promise<string>,
		private readonly fetchImplementation: typeof globalThis.fetch = createHarnessFetch(),
		private readonly limits: HarnessLimits = HarnessLimits.parse({}),
	) {
		this.manifest = HarnessManifest.parse(manifest);
		if (
			this.manifest.transport.type !== "socket" &&
			this.manifest.transport.type !== "https"
		) {
			throw new Error("HTTP adapter requires a socket or HTTPS transport");
		}
	}

	async initialize(
		request: HarnessInitializeRequest,
	): Promise<HarnessInitializeResult> {
		const result = (await this.call(
			"initialize",
			request,
		)) as HarnessInitializeResult;
		const manifest = HarnessManifest.parse(result.manifest);
		if (
			manifest.id !== this.manifest.id ||
			manifest.version !== this.manifest.version
		) {
			throw new Error("runtime manifest does not match registered manifest");
		}
		const protocolVersion = negotiateProtocol(
			request.protocolRange,
			manifest.protocol.range,
		);
		if (
			result.capabilities.some(
				(capability) => !this.manifest.capabilities.includes(capability),
			) ||
			result.tools.some((tool) => !this.manifest.brokeredTools.includes(tool))
		) {
			throw new Error("runtime claimed capabilities beyond its registration");
		}
		return { ...result, protocolVersion };
	}

	async health(signal?: AbortSignal): Promise<{
		ok: boolean;
		latencyMs: number;
		message?: string;
	}> {
		const started = performance.now();
		const result = (await this.call("health", {}, signal)) as {
			ok: boolean;
			message?: string;
		};
		return { ...result, latencyMs: performance.now() - started };
	}

	command(command: HarnessCommand, signal?: AbortSignal): Promise<unknown> {
		return this.call("command", command, signal);
	}

	async *events(
		context: HarnessContext & { sessionId: string; runId: string },
		cursor: number,
		signal?: AbortSignal,
	): AsyncIterable<HarnessRuntimeEvent> {
		let expected = cursor;
		let reconnects = 0;
		let bytes = 0;
		while (!signal?.aborted && reconnects <= 3) {
			const response = await this.request(
				"events/subscribe",
				{ context, cursor: expected, replay: reconnects > 0 },
				signal,
				true,
			);
			if (!response.body) throw new Error("harness event response has no body");
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			let repair = false;
			while (!signal?.aborted) {
				const chunk = await reader.read();
				if (chunk.done) break;
				bytes += chunk.value.byteLength;
				if (bytes > this.limits.maxRunOutputBytes) {
					await reader.cancel("harness output cap exceeded");
					throw new Error("harness run output cap exceeded");
				}
				buffer += decoder.decode(chunk.value, { stream: true });
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim()) continue;
					if (Buffer.byteLength(line) > this.limits.maxFrameBytes) {
						throw new Error("harness event exceeds frame limit");
					}
					const event = HarnessRuntimeEvent.parse(JSON.parse(line));
					if (event.cursor < expected) continue;
					if (event.cursor > expected) {
						repair = true;
						await reader.cancel("repairing harness event gap");
						break;
					}
					expected += 1;
					yield event;
					if (event.type === "run.completed" || event.type === "run.failed")
						return;
				}
				if (repair) break;
			}
			reconnects += 1;
		}
		throw new Error(
			`harness event stream ended before completion at cursor ${expected}`,
		);
	}

	async shutdown(reason: string): Promise<void> {
		await this.call("shutdown", { reason }).catch(() => undefined);
	}

	private async call(
		method: string,
		params: unknown,
		signal?: AbortSignal,
	): Promise<unknown> {
		const response = await this.request(method, params, signal, false);
		const text = await response.text();
		if (Buffer.byteLength(text) > this.limits.maxFrameBytes) {
			throw new Error("harness response exceeds frame limit");
		}
		const message = JSON.parse(text) as {
			result?: unknown;
			error?: { message?: string };
		};
		if (message.error) {
			throw new Error(message.error.message ?? "harness RPC failed");
		}
		return message.result;
	}

	private async request(
		method: string,
		params: unknown,
		signal: AbortSignal | undefined,
		stream: boolean,
	): Promise<Response> {
		const transport = this.manifest.transport;
		if (transport.type !== "socket" && transport.type !== "https") {
			throw new Error("invalid HTTP harness transport");
		}
		const timeout = AbortSignal.timeout(this.limits.commandTimeoutMs);
		const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const body = JSON.stringify({
			jsonrpc: "2.0",
			id: this.nextId++,
			method,
			params,
		});
		if (Buffer.byteLength(body) > this.limits.maxFrameBytes) {
			throw new Error("harness request exceeds frame limit");
		}
		const response = await this.fetchImplementation(transport.url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${await this.credential()}`,
				"content-type": "application/json",
				accept: stream ? "application/x-ndjson" : "application/json",
			},
			body,
			signal: combined,
			redirect: "error",
		});
		if (!response.ok) {
			throw new Error(`harness endpoint failed with HTTP ${response.status}`);
		}
		return response;
	}
}

type HarnessRequestOptions = {
	url: string;
	socketPath?: string;
};

/**
 * Node fetch-compatible transport for HTTPS, loopback HTTP, Unix-domain sockets,
 * and Windows named pipes. Local endpoints are checked before every connection
 * so replacement sockets cannot inherit an already-authorized session.
 */
export function createHarnessFetch(
	maxResponseBytes = 64_000_000,
): typeof globalThis.fetch {
	return (async (input, init = {}) => {
		const rawUrl =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url;
		const options = await harnessRequestOptions(rawUrl);
		if (!options.socketPath) return globalThis.fetch(input, init);
		const body =
			typeof init.body === "string"
				? Buffer.from(init.body)
				: init.body instanceof Uint8Array
					? Buffer.from(init.body)
					: Buffer.alloc(0);
		const headers = Object.fromEntries(new Headers(init.headers).entries());
		return await new Promise<Response>((resolve, reject) => {
			const request = httpRequest(
				{
					socketPath: options.socketPath,
					path: "/",
					method: init.method ?? "POST",
					headers,
					signal: init.signal ?? undefined,
				},
				(response) => {
					const chunks: Buffer[] = [];
					let receivedBytes = 0;
					response.on("data", (chunk) => {
						const buffer = Buffer.from(chunk);
						receivedBytes += buffer.byteLength;
						if (receivedBytes > maxResponseBytes) {
							request.destroy(
								new Error("harness transport response exceeded byte limit"),
							);
							return;
						}
						chunks.push(buffer);
					});
					response.once("error", reject);
					response.once("end", () => {
						const responseHeaders = new Headers();
						for (const [name, value] of Object.entries(response.headers)) {
							if (Array.isArray(value)) {
								for (const item of value) responseHeaders.append(name, item);
							} else if (value !== undefined) responseHeaders.set(name, value);
						}
						resolve(
							new Response(Buffer.concat(chunks), {
								status: response.statusCode ?? 500,
								headers: responseHeaders,
							}),
						);
					});
				},
			);
			request.once("error", reject);
			request.end(body);
		});
	}) as typeof globalThis.fetch;
}

async function harnessRequestOptions(
	rawUrl: string,
): Promise<HarnessRequestOptions> {
	if (rawUrl.startsWith("unix://")) {
		if (process.platform === "win32")
			throw new Error("Unix-domain harness sockets are unavailable on Windows");
		const socketPath = decodeURIComponent(new URL(rawUrl).pathname);
		if (!socketPath.startsWith("/"))
			throw new Error("Unix-domain harness socket path must be absolute");
		const [endpoint, parent] = await Promise.all([
			stat(socketPath),
			stat(dirname(socketPath)),
		]);
		if (!endpoint.isSocket())
			throw new Error("Unix-domain harness endpoint is not a socket");
		const uid = process.getuid?.();
		if (uid !== undefined && (endpoint.uid !== uid || parent.uid !== uid))
			throw new Error("Unix-domain harness endpoint is not owned by this user");
		if ((endpoint.mode & 0o077) !== 0)
			throw new Error("Unix-domain harness endpoint permissions must be 0600");
		if ((parent.mode & 0o022) !== 0)
			throw new Error(
				"Unix-domain harness directory must not be group/world writable",
			);
		return { url: rawUrl, socketPath };
	}
	if (rawUrl.startsWith("npipe://")) {
		if (process.platform !== "win32")
			throw new Error("Windows named-pipe harnesses require a Windows runner");
		const name = decodeURIComponent(rawUrl.slice("npipe://".length))
			.replace(/^\/+/, "")
			.replaceAll("/", "\\");
		if (!name || name.includes(".."))
			throw new Error("invalid Windows named-pipe harness endpoint");
		return { url: rawUrl, socketPath: `\\\\.\\pipe\\${name}` };
	}
	const url = new URL(rawUrl);
	if (url.protocol === "http:") {
		if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname))
			throw new Error("plain HTTP harness endpoints must be loopback-only");
		return { url: rawUrl };
	}
	if (url.protocol !== "https:")
		throw new Error(`unsupported harness endpoint protocol: ${url.protocol}`);
	return { url: rawUrl };
}

export type LocalHarnessEndpointLease = {
	listenPath: string;
	secure(): Promise<void>;
	cleanup(): Promise<void>;
};

/**
 * Prepares a server-owned local endpoint. A dead Unix socket is removed only
 * after ownership/type checks and a failed connection probe; live or foreign
 * endpoints are never replaced. Call secure() after listen() and cleanup() on
 * every shutdown path.
 */
export async function prepareLocalHarnessEndpoint(
	rawUrl: string,
): Promise<LocalHarnessEndpointLease> {
	if (rawUrl.startsWith("npipe://")) {
		if (process.platform !== "win32")
			throw new Error("Windows named-pipe harnesses require a Windows runner");
		const name = decodeURIComponent(rawUrl.slice("npipe://".length))
			.replace(/^\/+/, "")
			.replaceAll("/", "\\");
		if (!name || name.includes(".."))
			throw new Error("invalid Windows named-pipe harness endpoint");
		return {
			listenPath: `\\\\.\\pipe\\${name}`,
			async secure() {
				// Windows pipe ACLs are established by the creating process token.
				// Release certification verifies the resulting DACL on Windows.
			},
			async cleanup() {
				// Named pipes disappear when the final server handle closes.
			},
		};
	}
	if (!rawUrl.startsWith("unix://"))
		throw new Error("local endpoint lease requires unix:// or npipe://");
	if (process.platform === "win32")
		throw new Error("Unix-domain harness sockets are unavailable on Windows");
	const socketPath = decodeURIComponent(new URL(rawUrl).pathname);
	const parentPath = dirname(socketPath);
	await mkdir(parentPath, { recursive: true, mode: 0o700 });
	await chmod(parentPath, 0o700);
	try {
		const existing = await lstat(socketPath);
		const uid = process.getuid?.();
		if (!existing.isSocket())
			throw new Error("refusing to replace a non-socket harness endpoint");
		if (uid !== undefined && existing.uid !== uid)
			throw new Error("refusing to replace a foreign-owned harness endpoint");
		const live = await probeLocalEndpoint(socketPath);
		if (live) throw new Error("harness endpoint is already active");
		await rm(socketPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return {
		listenPath: socketPath,
		async secure() {
			const endpoint = await lstat(socketPath);
			if (!endpoint.isSocket())
				throw new Error("created harness endpoint is not a socket");
			if (
				process.getuid?.() !== undefined &&
				endpoint.uid !== process.getuid?.()
			)
				throw new Error("created harness endpoint ownership mismatch");
			await chmod(socketPath, 0o600);
		},
		async cleanup() {
			try {
				const endpoint = await lstat(socketPath);
				if (
					endpoint.isSocket() &&
					(process.getuid?.() === undefined ||
						endpoint.uid === process.getuid?.())
				)
					await rm(socketPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		},
	};
}

async function probeLocalEndpoint(socketPath: string): Promise<boolean> {
	return await new Promise<boolean>((resolve) => {
		const socket = createConnection(socketPath);
		const finish = (live: boolean) => {
			socket.removeAllListeners();
			socket.destroy();
			resolve(live);
		};
		socket.setTimeout(250, () => finish(false));
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

export class DeterministicFakeHarness implements HarnessAdapter {
	readonly manifest: HarnessManifest = HarnessManifest.parse({
		schemaVersion: "1",
		id: "deterministic-fake",
		name: "Deterministic fake harness",
		version: "1.0.0",
		protocol: { range: HARNESS_PROTOCOL_RANGE },
		transport: {
			type: "executable",
			executable: process.execPath,
			args: [],
		},
		trust: "user-local-unverified",
		capabilities: [
			"run.lifecycle",
			"prompt",
			"interrupt",
			"replay",
			"shutdown",
		],
		brokeredTools: [],
		dataResidency: ["local"],
		supplyChain: { license: "CC0-1.0" },
	});
	private readonly eventsByRun = new Map<string, HarnessRuntimeEvent[]>();

	async initialize(
		request: HarnessInitializeRequest,
	): Promise<HarnessInitializeResult> {
		return {
			protocolVersion: negotiateProtocol(
				request.protocolRange,
				this.manifest.protocol.range,
			),
			manifest: this.manifest,
			capabilities: this.manifest.capabilities,
			tools: [],
			instanceId: "deterministic-fake",
		};
	}

	async health(): Promise<{ ok: boolean; latencyMs: number }> {
		return { ok: true, latencyMs: 0 };
	}

	async command(command: HarnessCommand): Promise<unknown> {
		if (command.type !== "run.prompt") return { accepted: true };
		const context = command.context as HarnessContext & {
			sessionId: string;
			runId: string;
		};
		const now = new Date(0).toISOString();
		this.eventsByRun.set(context.runId, [
			fakeEvent(context, 0, "run.started", {}, now),
			fakeEvent(
				context,
				1,
				"text.delta",
				{ text: `Echo: ${command.prompt}` },
				now,
			),
			fakeEvent(
				context,
				2,
				"usage.reported",
				{
					inputTokens: command.prompt.length,
					outputTokens: command.prompt.length + 6,
					verified: false,
				},
				now,
			),
			fakeEvent(context, 3, "run.completed", {}, now),
		]);
		return { accepted: true };
	}

	async *events(
		context: HarnessContext & { sessionId: string; runId: string },
		cursor: number,
	): AsyncIterable<HarnessRuntimeEvent> {
		for (const event of this.eventsByRun.get(context.runId) ?? []) {
			if (event.cursor >= cursor) yield event;
		}
	}

	async shutdown(): Promise<void> {}
}

export async function runHarnessConformance(
	adapter: HarnessAdapter,
	context: HarnessContext & { sessionId: string; runId: string },
): Promise<{
	passed: string[];
	failed: Array<{ test: string; error: string }>;
}> {
	const passed: string[] = [];
	const failed: Array<{ test: string; error: string }> = [];
	const test = async (name: string, run: () => Promise<void>) => {
		try {
			await run();
			passed.push(name);
		} catch (error) {
			failed.push({
				test: name,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	await test("handshake", async () => {
		const initialized = await adapter.initialize({
			protocolRange: HARNESS_PROTOCOL_RANGE,
			client: { name: "hitchquill-conformance", version: "1.0.0" },
			requestedCapabilities: adapter.manifest.capabilities,
			context,
		});
		negotiateProtocol(
			HARNESS_PROTOCOL_RANGE,
			initialized.manifest.protocol.range,
		);
	});
	await test("health", async () => {
		if (!(await adapter.health()).ok) throw new Error("health check failed");
	});
	await test("ordered replay", async () => {
		await adapter.command({
			type: "run.prompt",
			commandId: "conformance-prompt",
			context,
			prompt: "conformance",
			attachments: [],
		});
		let cursor = 0;
		for await (const event of adapter.events(context, 0)) {
			HarnessRuntimeEvent.parse(event);
			if (event.cursor !== cursor++) throw new Error("non-contiguous cursor");
		}
		if (cursor === 0) throw new Error("harness emitted no events");
	});
	await test("idempotent command", async () => {
		const command: HarnessCommand = {
			type: "run.interrupt",
			commandId: "conformance-interrupt",
			context,
		};
		await adapter.command(command);
		await adapter.command(command);
	});
	return { passed, failed };
}

function canonicalManifest(manifest: HarnessManifest): string {
	const value = structuredClone(manifest) as Record<string, unknown>;
	delete value.signature;
	return stableJson(value);
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

function parseVersion(value: string): [number, number, number] {
	const match = value.match(/^(\d+)\.(\d+)\.(\d+)/);
	if (!match) throw new Error(`invalid semantic version: ${value}`);
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersion(
	left: [number, number, number],
	right: [number, number, number],
): number {
	for (let index = 0; index < 3; index++) {
		const difference = (left[index] as number) - (right[index] as number);
		if (difference) return difference;
	}
	return 0;
}

function fakeEvent(
	context: HarnessContext & { sessionId: string; runId: string },
	cursor: number,
	type: HarnessRuntimeEvent["type"],
	data: Record<string, unknown>,
	timestamp: string,
): HarnessRuntimeEvent {
	return {
		protocolVersion: HARNESS_PROTOCOL_VERSION,
		sessionId: context.sessionId,
		runId: context.runId,
		cursor,
		eventId: randomUUID(),
		timestamp,
		type,
		data,
	};
}
