/**
 * Model access for remote-task pods.
 *
 * A pod runs code from a repository, so it must not hold a model credential.
 * Instead the daemon in the pod is pointed at this proxy and authenticates with
 * its run-scoped worker token. The proxy swaps in the control plane's own
 * Databricks credential, forwards only the few endpoints a task needs, and
 * records the usage against the user who started the run. The task's dollar
 * budget is enforced from that usage, not here.
 */
import { randomUUID } from "node:crypto";
import { pipeline, Readable, Transform } from "node:stream";
import {
	type ModelControls,
	modelDisabledBy,
	modelDisabledMessage,
} from "@hitchquill/core/model-controls";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthContext } from "./auth.js";
import type { RunRecord } from "./operational-store.js";
import type { UsageEventInput } from "./usage-store.js";

export type ModelUpstream = {
	/** Workspace URL, no trailing slash. */
	baseUrl: string;
	/** The Authorization header value to send upstream. */
	authorization(): Promise<string>;
	fetch?: typeof globalThis.fetch;
};

export type ProxyTarget =
	| { kind: "list" }
	| { kind: "describe"; model: string }
	| { kind: "invoke"; model?: string };

/** The only upstream endpoints a task may use: list and describe serving
 * endpoints, and invoke one, and the same for the models the workspace's AI
 * gateway offers alone (newer ones, such as the latest Claude models). Nothing
 * else (SQL, tokens, model management). */
export function classifyModelRequest(
	method: string,
	path: string,
): ProxyTarget | undefined {
	if (path.includes("//") || path.split("/").some((part) => part === ".."))
		return undefined;
	let decoded: string;
	try {
		decoded = decodeURIComponent(path);
	} catch {
		return undefined;
	}
	if (decoded.split("/").some((part) => part === ".." || part === "."))
		return undefined;
	if (method === "GET" && path === "/api/2.0/serving-endpoints")
		return { kind: "list" };
	const describe = path.match(/^\/api\/2\.0\/serving-endpoints\/([^/]+)$/);
	if (method === "GET" && describe?.[1])
		return { kind: "describe", model: decodeURIComponent(describe[1]) };
	if (method === "GET" && path === "/ai-gateway/mlflow/v1/models")
		return { kind: "list" };
	if (method !== "POST") return undefined;
	if (
		path === "/serving-endpoints/responses" ||
		path === "/serving-endpoints/chat/completions" ||
		path === "/ai-gateway/mlflow/v1/responses" ||
		path === "/ai-gateway/mlflow/v1/chat/completions"
	)
		return { kind: "invoke" };
	const invoke = path.match(/^\/serving-endpoints\/([^/]+)\/invocations$/);
	if (invoke?.[1])
		return { kind: "invoke", model: decodeURIComponent(invoke[1]) };
	return undefined;
}

export type ModelUsage = {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
};

/** Finds token usage in a completion. Handles chat completions and the
 * responses API, as one JSON document or as a server-sent event stream. */
export function extractUsage(
	contentType: string,
	text: string,
): ModelUsage | undefined {
	const fromObject = (value: unknown): ModelUsage | undefined => {
		if (!value || typeof value !== "object") return undefined;
		const object = value as Record<string, unknown>;
		const usage = (object.usage ??
			(object.response as Record<string, unknown> | undefined)?.usage) as
			| Record<string, unknown>
			| undefined;
		if (!usage || typeof usage !== "object") return undefined;
		const number = (key: string): number =>
			typeof usage[key] === "number" && Number.isFinite(usage[key])
				? Math.max(0, Math.round(usage[key] as number))
				: 0;
		const inputTokens = number("prompt_tokens") || number("input_tokens");
		const outputTokens = number("completion_tokens") || number("output_tokens");
		const details = (usage.prompt_tokens_details ??
			usage.input_tokens_details) as Record<string, unknown> | undefined;
		const cached = details?.cached_tokens;
		return {
			inputTokens,
			outputTokens,
			cacheReadTokens:
				typeof cached === "number" && Number.isFinite(cached)
					? Math.max(0, Math.round(cached))
					: 0,
		};
	};
	if (contentType.includes("event-stream")) {
		let found: ModelUsage | undefined;
		for (const line of text.split(/\r?\n/)) {
			if (!line.startsWith("data:") || !line.includes('"usage"')) continue;
			try {
				found = fromObject(JSON.parse(line.slice(5).trim())) ?? found;
			} catch {}
		}
		return found;
	}
	try {
		return fromObject(JSON.parse(text));
	} catch {
		return undefined;
	}
}

/** Keeps what is needed to read usage without holding a long stream in memory:
 * the whole body while it is small, and always the last chunk of it. */
export class UsageCollector {
	private whole: Buffer[] = [];
	private wholeBytes = 0;
	private overflow = false;
	private tail = Buffer.alloc(0);
	constructor(
		private readonly wholeLimit = 8 * 1024 * 1024,
		private readonly tailLimit = 256 * 1024,
	) {}
	push(chunk: Buffer): void {
		if (!this.overflow) {
			this.whole.push(chunk);
			this.wholeBytes += chunk.length;
			if (this.wholeBytes > this.wholeLimit) {
				this.overflow = true;
				this.whole = [];
			}
		}
		this.tail = Buffer.concat([this.tail, chunk]);
		if (this.tail.length > this.tailLimit)
			this.tail = this.tail.subarray(this.tail.length - this.tailLimit);
	}
	usage(contentType: string): ModelUsage | undefined {
		if (contentType.includes("event-stream"))
			return extractUsage(contentType, this.tail.toString("utf8"));
		if (this.overflow) return undefined;
		return extractUsage(
			contentType,
			Buffer.concat(this.whole).toString("utf8"),
		);
	}
}

/** Databricks credential held by the control plane: a token, or a service
 * principal whose short-lived tokens are fetched and cached. */
export function modelUpstreamFromEnvironment(
	env: NodeJS.ProcessEnv = process.env,
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): ModelUpstream | undefined {
	const host = env.HITCHQUILL_MODEL_PROXY_DATABRICKS_HOST?.replace(/\/+$/, "");
	if (!host) return undefined;
	if (!host.startsWith("https://"))
		throw new Error("HITCHQUILL_MODEL_PROXY_DATABRICKS_HOST must be https");
	const token = env.HITCHQUILL_MODEL_PROXY_DATABRICKS_TOKEN;
	if (token)
		return { baseUrl: host, authorization: async () => `Bearer ${token}` };
	const clientId = env.HITCHQUILL_MODEL_PROXY_DATABRICKS_CLIENT_ID;
	const clientSecret = env.HITCHQUILL_MODEL_PROXY_DATABRICKS_CLIENT_SECRET;
	if (!clientId || !clientSecret)
		throw new Error(
			"set HITCHQUILL_MODEL_PROXY_DATABRICKS_TOKEN, or _CLIENT_ID and _CLIENT_SECRET",
		);
	let cached: { value: string; expiresAt: number } | undefined;
	let inflight: Promise<string> | undefined;
	const fetchToken = async (): Promise<string> => {
		const response = await fetchImpl(`${host}/oidc/v1/token`, {
			method: "POST",
			headers: {
				authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: "grant_type=client_credentials&scope=all-apis",
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok)
			throw new Error(`Databricks token request returned ${response.status}`);
		const body = (await response.json()) as {
			access_token?: string;
			expires_in?: number;
		};
		if (!body.access_token) throw new Error("Databricks returned no token");
		cached = {
			value: body.access_token,
			// Renew a minute early so a request never carries an expired token.
			expiresAt:
				Date.now() + Math.max(60, body.expires_in ?? 3600) * 1000 - 60_000,
		};
		return cached.value;
	};
	return {
		baseUrl: host,
		authorization: async () => {
			if (cached && cached.expiresAt > Date.now())
				return `Bearer ${cached.value}`;
			inflight ??= fetchToken().finally(() => {
				inflight = undefined;
			});
			return `Bearer ${await inflight}`;
		},
	};
}

export type ModelProxyDeps = {
	upstream: ModelUpstream | undefined;
	/** A workspace's model calls without a deployment credential: the
	 * person's own Databricks sign-in (Library, Sign-ins), current now.
	 * Undefined when they have none that works. */
	personUpstream?(
		context: AuthContext,
	): Promise<{ baseUrl: string; authorization: string } | undefined>;
	context(request: FastifyRequest): AuthContext;
	getRun(tenantId: string, runId: string): Promise<RunRecord>;
	/** Adds to the run's running total of model tokens. */
	addTokens(
		who: { tenantId: string; userId: string; runId: string },
		tokens: number,
	): Promise<void>;
	/** Records the call against the user, for budgets and the usage dashboards. */
	recordUsage?(tenantId: string, event: UsageEventInput): Promise<void>;
	/** Which models the admin switched off. Unlike the desktop app, a pod has no
	 * way round this proxy, so it is enforced here, and fails closed. */
	modelControls?(tenantId: string): Promise<ModelControls | undefined>;
	/** Whether a cloud workspace's token belongs to a workspace that is
	 * running now (docs/design/cloud-workspace.md). Without it, workspace
	 * tokens are refused. */
	workspaceRunning?(context: AuthContext): Promise<boolean>;
	now?: () => Date;
};

const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"transfer-encoding",
	"content-length",
	"content-encoding",
]);

/** Registers `/v1/model-proxy/*`. Only a remote-task worker token reaches it;
 * the route guard in app.ts has already confined that token to this prefix and
 * the run's own routes. */
export function registerModelProxy(
	app: FastifyInstance,
	deps: ModelProxyDeps,
): void {
	app.route({
		method: ["GET", "POST"],
		url: "/v1/model-proxy/*",
		// Long contexts are several megabytes of JSON.
		bodyLimit: 64 * 1024 * 1024,
		handler: async (request, reply) => {
			const context = deps.context(request);
			const workspace = context.workspace !== undefined;
			if (context.runId === undefined && !workspace)
				return reply
					.code(403)
					.send({ error: "the model proxy is for remote task pods" });
			const rest = `/${(request.params as { "*": string })["*"] ?? ""}`;
			const target = classifyModelRequest(request.method, rest);
			if (!target)
				return reply
					.code(403)
					.send({ error: "this endpoint is not available to remote tasks" });
			// A workspace's calls are the person's own, like the app's: no run, no
			// run budget; the person's usage limits apply through the usage store.
			const runId = context.runId ?? `workspace-${context.workspace?.id}`;
			if (workspace) {
				if (!(await deps.workspaceRunning?.(context).catch(() => false)))
					return reply
						.code(409)
						.send({ error: "the workspace is not running" });
			} else {
				const run = await deps
					.getRun(context.tenantId, runId)
					.catch(() => undefined);
				if (!run || !["running", "waiting-approval"].includes(run.status))
					return reply.code(409).send({ error: "the task is not running" });
			}
			// The deployment's own credential, else (a workspace) the person's
			// Databricks sign-in, as their app uses their own.
			let upstreamFor = deps.upstream;
			if (!upstreamFor && workspace && deps.personUpstream) {
				const own = await deps.personUpstream(context).catch(() => undefined);
				if (!own)
					return reply.code(401).send({
						error: "Sign in to Databricks to use models here.",
						code: "model_sign_in_needed",
					});
				upstreamFor = {
					baseUrl: own.baseUrl,
					authorization: async () => own.authorization,
				};
			}
			if (!upstreamFor)
				return reply
					.code(503)
					.send({ error: "model access for remote tasks is not configured" });
			const upstreamUse = upstreamFor;
			if (deps.modelControls && target.kind !== "list") {
				const model =
					target.kind === "describe"
						? target.model
						: (target.model ??
							(typeof (request.body as { model?: unknown } | undefined)
								?.model === "string"
								? String((request.body as { model: string }).model)
								: undefined));
				let controls: ModelControls | undefined;
				try {
					controls = await deps.modelControls(context.tenantId);
				} catch (error) {
					request.log.error({ err: error, runId }, "model controls unreadable");
					return reply
						.code(503)
						.send({ error: "model controls are unavailable; try again" });
				}
				const why = modelDisabledBy(controls, model);
				if (why && model)
					return reply.code(403).send({
						error: modelDisabledMessage(model, why),
						code: "model_disabled",
						model,
					});
			}
			const search = request.url.includes("?")
				? request.url.slice(request.url.indexOf("?"))
				: "";
			const abort = new AbortController();
			reply.raw.on("close", () => {
				if (!reply.raw.writableEnded) abort.abort();
			});
			const started = Date.now();
			let upstream: Response;
			try {
				upstream = await (upstreamUse.fetch ?? globalThis.fetch)(
					`${upstreamUse.baseUrl}${rest}${search}`,
					{
						method: request.method,
						headers: {
							authorization: await upstreamUse.authorization(),
							"content-type": String(
								request.headers["content-type"] ?? "application/json",
							),
							accept: String(request.headers.accept ?? "application/json"),
						},
						...(request.method === "POST"
							? { body: JSON.stringify(request.body ?? {}) }
							: {}),
						signal: abort.signal,
					},
				);
			} catch (error) {
				request.log.error({ err: error, runId }, "model upstream unreachable");
				return reply
					.code(502)
					.send({ error: "the model service is unreachable" });
			}

			const contentType = upstream.headers.get("content-type") ?? "";
			for (const [name, value] of upstream.headers)
				if (!HOP_BY_HOP.has(name.toLowerCase())) reply.header(name, value);
			reply.header("cache-control", "no-store");
			if (!upstream.body) return reply.code(upstream.status).send();

			const collector = new UsageCollector();
			const model =
				target.kind === "invoke"
					? (target.model ??
						(typeof (request.body as { model?: unknown } | undefined)?.model ===
						"string"
							? String((request.body as { model: string }).model)
							: "unknown"))
					: "unknown";
			const tap = new Transform({
				transform(chunk: Buffer, _encoding, callback) {
					collector.push(chunk);
					callback(null, chunk);
				},
				flush(callback) {
					if (target.kind !== "invoke" || upstream.status >= 300)
						return callback();
					const usage = collector.usage(contentType);
					if (!usage) return callback();
					const tokens = usage.inputTokens + usage.outputTokens;
					const who = {
						tenantId: context.tenantId,
						userId: context.userId,
						runId,
					};
					// The caller already has its answer; metering must never fail it.
					void (async () => {
						if (!workspace)
							await deps
								.addTokens(who, tokens)
								.catch((error: unknown) =>
									request.log.error(
										{ err: error, runId },
										"token metering failed",
									),
								);
						await deps
							.recordUsage?.(context.tenantId, {
								idempotencyKey: newUsageKey(runId),
								occurredAt: (deps.now?.() ?? new Date()).toISOString(),
								userId: context.userId,
								runId,
								modelId: model,
								providerId: "databricks",
								source: "provider",
								localModel: false,
								estimatedInputTokens: usage.inputTokens,
								estimatedOutputTokens: usage.outputTokens,
								actualInputTokens: usage.inputTokens,
								actualOutputTokens: usage.outputTokens,
								cacheReadTokens: usage.cacheReadTokens,
								cacheWriteTokens: 0,
								latencyMs: Date.now() - started,
								edition: context.edition,
								featureKind: undefined,
							})
							.catch((error: unknown) =>
								request.log.error({ err: error, runId }, "usage record failed"),
							);
					})();
					callback();
				},
			});
			const body = Readable.fromWeb(upstream.body as never);
			pipeline(body, tap, () => undefined);
			return reply.code(upstream.status).send(tap);
		},
	});
}

export function newUsageKey(runId: string): string {
	return `remote:${runId}:${randomUUID()}`;
}
