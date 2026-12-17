import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";

export const HOOK_STAGES = [
	"prompt",
	"read",
	"edit",
	"terminal",
	"mcp",
	"subagent",
	"compaction",
	"completion",
	"workspace-open",
] as const;
export type RuntimeHookStage = (typeof HOOK_STAGES)[number];
export type HookTrust = "untrusted" | "trusted" | "managed";

export type HookRuntimeConfig = {
	schemaVersion: 1;
	id: string;
	stage: RuntimeHookStage;
	priority: number;
	enabled: boolean;
	trust: HookTrust;
	command: string;
	args: string[];
	timeoutMs: number;
	maxOutputBytes: number;
};

export type HookProvenance = {
	path: string;
	scope: "user" | "project" | "team";
	digest: string;
	trust: HookTrust;
};

export type DiscoveredRuntimeHook = {
	config: HookRuntimeConfig;
	provenance: HookProvenance;
};

export type HookDiscoveryDiagnostic = {
	path: string;
	severity: "error";
	message: string;
};

export type HookDiscoveryResult = {
	hooks: DiscoveredRuntimeHook[];
	diagnostics: HookDiscoveryDiagnostic[];
};

export type RuntimeHookDecision = {
	action: "allow" | "modify" | "approve" | "block";
	value?: unknown;
	reason?: string;
};

export type HookDecisionTrace = {
	hookId: string;
	stage: RuntimeHookStage;
	priority: number;
	action: RuntimeHookDecision["action"];
	reason?: string;
	durationMs: number;
	inputDigest: string;
	outputDigest?: string;
	provenance: HookProvenance;
	error?: string;
};

export type HookEvaluation = RuntimeHookDecision & {
	trace: HookDecisionTrace[];
};

export type HookExecutableRunner = (
	hook: DiscoveredRuntimeHook,
	value: unknown,
	context: { signal: AbortSignal; maxOutputBytes: number },
) => Promise<unknown>;

const CONFIG_KEYS = new Set([
	"schemaVersion",
	"id",
	"stage",
	"priority",
	"enabled",
	"trust",
	"command",
	"args",
	"timeoutMs",
	"maxOutputBytes",
]);

export function parseHookRuntimeConfig(value: unknown): HookRuntimeConfig {
	if (!isRecord(value)) throw new Error("hook config must be a JSON object");
	const unknown = Object.keys(value).filter((key) => !CONFIG_KEYS.has(key));
	if (unknown.length)
		throw new Error(`unknown hook config field: ${unknown[0]}`);
	if (value.schemaVersion !== 1)
		throw new Error("hook schemaVersion must be 1");
	if (typeof value.id !== "string" || !/^[a-zA-Z0-9._-]+$/.test(value.id))
		throw new Error("hook id is invalid");
	if (!HOOK_STAGES.includes(value.stage as RuntimeHookStage))
		throw new Error("hook stage is invalid");
	if (!Number.isSafeInteger(value.priority))
		throw new Error("hook priority must be an integer");
	if (typeof value.enabled !== "boolean")
		throw new Error("hook enabled must be boolean");
	if (!(["untrusted", "trusted", "managed"] as unknown[]).includes(value.trust))
		throw new Error("hook trust is invalid");
	if (typeof value.command !== "string" || !value.command.trim())
		throw new Error("hook command is required");
	if (
		!Array.isArray(value.args) ||
		value.args.some((arg) => typeof arg !== "string")
	)
		throw new Error("hook args must be strings");
	if (!isPositiveInteger(value.timeoutMs) || value.timeoutMs > 300_000)
		throw new Error("hook timeoutMs must be between 1 and 300000");
	if (
		!isPositiveInteger(value.maxOutputBytes) ||
		value.maxOutputBytes > 1_000_000
	)
		throw new Error("hook maxOutputBytes must be between 1 and 1000000");
	return value as HookRuntimeConfig;
}

export async function discoverRuntimeHooks(input: {
	workspaceRoot: string;
	roots?: Array<{
		path: string;
		scope: HookProvenance["scope"];
		contained?: boolean;
	}>;
}): Promise<HookDiscoveryResult> {
	const workspaceRoot = await realpath(input.workspaceRoot);
	const roots = input.roots ?? [
		{
			path: resolve(workspaceRoot, ".hitchquill", "hooks"),
			scope: "project" as const,
			contained: true,
		},
	];
	const hooks: DiscoveredRuntimeHook[] = [];
	const diagnostics: HookDiscoveryDiagnostic[] = [];
	for (const root of roots) {
		let names: string[];
		try {
			names = await readdir(root.path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		for (const name of names.filter((item) => item.endsWith(".json")).sort()) {
			const path = resolve(root.path, name);
			try {
				const actual = await realpath(path);
				if (
					(root.contained ?? root.scope === "project") &&
					actual !== workspaceRoot &&
					!actual.startsWith(`${workspaceRoot}${sep}`)
				) {
					throw new Error("hook config resolves outside the workspace");
				}
				const source = await readFile(actual, "utf8");
				const config = parseHookRuntimeConfig(JSON.parse(source) as unknown);
				const trust = root.scope === "project" ? "untrusted" : config.trust;
				hooks.push({
					config: { ...config, trust },
					provenance: {
						path,
						scope: root.scope,
						digest: digest(source),
						trust,
					},
				});
			} catch (error) {
				diagnostics.push({
					path,
					severity: "error",
					message: safeError(error),
				});
			}
		}
	}
	const ids = new Set<string>();
	const unique = hooks.filter((hook) => {
		if (ids.has(hook.config.id)) {
			diagnostics.push({
				path: hook.provenance.path,
				severity: "error",
				message: `duplicate hook id: ${hook.config.id}`,
			});
			return false;
		}
		ids.add(hook.config.id);
		return true;
	});
	return { hooks: unique, diagnostics };
}

export class HookRuntime {
	constructor(
		private readonly hooks: DiscoveredRuntimeHook[],
		private readonly runner: HookExecutableRunner,
	) {}

	async evaluate(
		stage: RuntimeHookStage,
		value: unknown,
		signal?: AbortSignal,
	): Promise<HookEvaluation> {
		let current = value;
		const trace: HookDecisionTrace[] = [];
		for (const hook of this.hooks
			.filter((item) => item.config.enabled && item.config.stage === stage)
			.sort(
				(a, b) =>
					a.config.priority - b.config.priority ||
					a.config.id.localeCompare(b.config.id),
			)) {
			const started = Date.now();
			const inputDigest = digest(stableJson(current));
			if (hook.provenance.trust === "untrusted") {
				const reason = `hook ${hook.config.id} is not trusted`;
				trace.push({
					hookId: hook.config.id,
					stage,
					priority: hook.config.priority,
					action: "block",
					reason,
					durationMs: Date.now() - started,
					inputDigest,
					provenance: hook.provenance,
				});
				return { action: "block", value: current, reason, trace };
			}
			try {
				const raw = await runBounded(hook, current, this.runner, signal);
				const output = stableJson(raw);
				if (Buffer.byteLength(output) > hook.config.maxOutputBytes)
					throw new Error("hook output exceeded configured byte limit");
				const decision = parseDecision(raw);
				trace.push({
					hookId: hook.config.id,
					stage,
					priority: hook.config.priority,
					action: decision.action,
					reason: decision.reason,
					durationMs: Date.now() - started,
					inputDigest,
					outputDigest: digest(output),
					provenance: hook.provenance,
				});
				if (decision.action === "modify") {
					current = decision.value;
					continue;
				}
				if (decision.action !== "allow")
					return { ...decision, value: current, trace };
			} catch (error) {
				const reason = `hook ${hook.config.id} failed: ${safeError(error)}`;
				trace.push({
					hookId: hook.config.id,
					stage,
					priority: hook.config.priority,
					action: "block",
					reason,
					durationMs: Date.now() - started,
					inputDigest,
					provenance: hook.provenance,
					error: safeError(error),
				});
				return { action: "block", value: current, reason, trace };
			}
		}
		return { action: "allow", value: current, trace };
	}
}

async function runBounded(
	hook: DiscoveredRuntimeHook,
	value: unknown,
	runner: HookExecutableRunner,
	external?: AbortSignal,
): Promise<unknown> {
	const controller = new AbortController();
	const abort = () =>
		controller.abort(external?.reason ?? new Error("hook cancelled"));
	if (external?.aborted) abort();
	else external?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(
		() => controller.abort(new Error("hook timed out")),
		hook.config.timeoutMs,
	);
	try {
		const cancelled = new Promise<never>((_, reject) => {
			if (controller.signal.aborted) {
				reject(controller.signal.reason);
				return;
			}
			controller.signal.addEventListener(
				"abort",
				() => reject(controller.signal.reason),
				{ once: true },
			);
		});
		return await Promise.race([
			runner(hook, value, {
				signal: controller.signal,
				maxOutputBytes: hook.config.maxOutputBytes,
			}),
			cancelled,
		]);
	} finally {
		clearTimeout(timeout);
		external?.removeEventListener("abort", abort);
	}
}

function parseDecision(value: unknown): RuntimeHookDecision {
	if (!isRecord(value)) throw new Error("hook decision must be an object");
	const unknown = Object.keys(value).filter(
		(key) => !["action", "value", "reason"].includes(key),
	);
	if (unknown.length)
		throw new Error(`unknown hook decision field: ${unknown[0]}`);
	if (
		!(["allow", "modify", "approve", "block"] as unknown[]).includes(
			value.action,
		)
	)
		throw new Error("hook decision action is invalid");
	if (value.reason !== undefined && typeof value.reason !== "string")
		throw new Error("hook decision reason must be a string");
	if (value.action === "modify" && !("value" in value))
		throw new Error("modify hook decision requires value");
	return value as RuntimeHookDecision;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) > 0;
}

function stableJson(value: unknown): string {
	return (
		JSON.stringify(value, (_key, nested) => {
			if (!isRecord(nested)) return nested;
			return Object.fromEntries(
				Object.entries(nested).sort(([left], [right]) =>
					left.localeCompare(right),
				),
			);
		}) ?? "undefined"
	);
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function safeError(error: unknown): string {
	return String(error instanceof Error ? error.message : error)
		.replace(
			/(bearer|token|secret|password)(\s*[:=]?\s+)[^\s,;]+/gi,
			"$1$2[REDACTED]",
		)
		.slice(0, 1_000);
}
