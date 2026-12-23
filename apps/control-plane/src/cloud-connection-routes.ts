import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthContext } from "./auth.js";
import {
	ConnectionError,
	type ConnectionRows,
	type ConnectionService,
	GITLAB_PAT_CLIENT,
	SLACK_HOST,
	type TaskConnectionLink,
} from "./cloud-connections.js";
import { SecretError, type TaskSecrets } from "./task-secrets.js";

/**
 * The routes for sign-ins cloud tasks use and for a scheduled task's secrets
 * (see cloud-connections.ts and task-secrets.ts). Every route answers "mine":
 * a connection, a task or a run of someone else is a 404, never a 403, so ids
 * cannot be probed. Tokens leave the server only through the worker route, to
 * the pod of a live run that declared the connection, and never in a log.
 */

export const MAX_CONNECTIONS_PER_TASK = 3;

export const CONSENT_TEXT =
	"This task will act as you on the sign-ins it uses (a Databricks workspace or Slack), with everything you can read there, for as long as the task exists. It can post Slack messages as you only if you also approve message posting for the task.";

export type ConnectionRouteDeps = {
	app: FastifyInstance;
	auth: (request: FastifyRequest) => AuthContext;
	connections?: ConnectionService;
	secrets?: TaskSecrets;
	rows: ConnectionRows;
	/** The person's own scheduled task, or undefined. */
	ownScheduledTask: (
		context: AuthContext,
		taskId: string,
	) => Promise<{ id: string } | undefined>;
	/** Why scheduled/remote tasks are not available to this person, if so. */
	refusal: (
		context: AuthContext,
	) => { code: number; error: string } | undefined;
	getRun: (
		tenantId: string,
		runId: string,
	) => Promise<Record<string, unknown> | undefined>;
	isLive: (run: { status: string; [key: string]: unknown }) => boolean;
	now: () => Date;
	/** Rate limiting: true while under the limit. */
	allow: (key: string, max: number, windowMs: number) => boolean;
	/** Whether the person has a cloud workspace: they may then keep a GitLab
	 * sign-in, and see and remove their sign-ins, even without cloud tasks. */
	workspaceUser?: (context: AuthContext) => boolean;
};

const notSetUp = (reply: FastifyReply) =>
	reply.code(503).send({
		error:
			"sign-ins and secrets for cloud tasks are not set up on this server (no HITCHQUILL_SECRET_KEYS)",
	});

const ConnectionCreate = z
	.object({
		kind: z.enum(["databricks", "slack"]).default("databricks"),
		name: z.string().min(1).max(40),
		/** A Databricks workspace; Slack signs in at one fixed address. */
		host: z.string().min(1).max(300).optional(),
		clientId: z.string().min(1).max(128).optional(),
		refreshToken: z.string().min(1).max(4096),
	})
	.strict()
	// Slack's app is the company's, so its client id must come with the sign-in;
	// Databricks' public client has a well-known default.
	.refine((value) => value.kind === "slack" || Boolean(value.host), {
		message: "a Databricks sign-in needs a workspace address",
	})
	.refine((value) => value.kind !== "slack" || Boolean(value.clientId), {
		message: "a Slack sign-in needs the app's client id",
	})
	.transform((value) => ({
		kind: value.kind,
		name: value.name,
		host: value.kind === "slack" ? SLACK_HOST : (value.host as string),
		clientId:
			value.clientId ?? (value.kind === "slack" ? "" : "databricks-cli"),
		refreshToken: value.refreshToken,
	}));

/** A GitLab personal access token pasted in Library, Sign-ins, for a cloud
 * workspace to clone and push with when the server has no GitLab OAuth app. */
const GitlabTokenCreate = z
	.object({
		kind: z.literal("gitlab"),
		host: z.string().min(1).max(300),
		token: z.string().min(1).max(512),
	})
	.strict();

const SignInAgain = z
	.object({ refreshToken: z.string().min(1).max(4096) })
	.strict();

const TaskConnections = z
	.object({
		connections: z
			.array(
				z
					.object({
						id: z.string().uuid(),
						default: z.boolean().optional(),
						/** Slack only: this task may post messages as the person. */
						post: z.boolean().optional(),
					})
					.strict(),
			)
			.max(MAX_CONNECTIONS_PER_TASK),
		/** The person agreed, in the app, to what CONSENT_TEXT says. */
		consent: z.boolean(),
	})
	.strict();

const TaskSecretValues = z
	.object({ values: z.record(z.string(), z.string()) })
	.strict();

function fail(reply: FastifyReply, error: unknown) {
	if (error instanceof ConnectionError || error instanceof SecretError)
		return reply.code(error.status).send({ error: error.message });
	throw error;
}

export function registerCloudConnectionRoutes(deps: ConnectionRouteDeps) {
	const { app } = deps;
	const gate = (
		request: FastifyRequest,
		reply: FastifyReply,
		forWorkspace = false,
	): AuthContext | undefined => {
		const context = deps.auth(request);
		if (forWorkspace && deps.workspaceUser?.(context)) return context;
		const refusal = deps.refusal(context);
		if (refusal) {
			void reply.code(refusal.code).send({ error: refusal.error });
			return undefined;
		}
		return context;
	};
	const idParam = (request: FastifyRequest): string | undefined => {
		const parsed = z
			.object({ id: z.string().uuid() })
			.safeParse(request.params);
		return parsed.success ? parsed.data.id : undefined;
	};

	// ------------------------------------------------------------ connections
	app.get("/v1/cloud-connections", async (request, reply) => {
		const context = gate(request, reply, true);
		if (!context) return reply;
		if (!deps.connections) return notSetUp(reply);
		return {
			connections: await deps.connections.list(
				context.tenantId,
				context.userId,
			),
			consent: CONSENT_TEXT,
		};
	});

	app.post("/v1/cloud-connections", async (request, reply) => {
		const gitlabKind =
			(request.body as { kind?: unknown } | undefined)?.kind === "gitlab";
		const context = gate(request, reply, gitlabKind);
		if (!context) return reply;
		if (!deps.connections) return notSetUp(reply);
		if (!deps.allow(`connection-create:${context.userId}`, 10, 3_600_000))
			return reply
				.code(429)
				.send({ error: "too many sign-ins; try again later" });
		if (gitlabKind) {
			const gitlab = GitlabTokenCreate.safeParse(request.body);
			if (!gitlab.success)
				return reply.code(400).send({ error: "the sign-in is not valid" });
			try {
				const connection = await deps.connections.replaceGitlab(
					context.tenantId,
					context.userId,
					{
						host: gitlab.data.host,
						clientId: GITLAB_PAT_CLIENT,
						refreshToken: gitlab.data.token,
					},
				);
				return reply.code(201).send({ connection });
			} catch (error) {
				return fail(reply, error);
			}
		}
		const parsed = ConnectionCreate.safeParse(request.body);
		if (!parsed.success)
			return reply.code(400).send({ error: "the sign-in is not valid" });
		try {
			const connection = await deps.connections.create(
				context.tenantId,
				context.userId,
				parsed.data,
			);
			return reply.code(201).send({ connection });
		} catch (error) {
			return fail(reply, error);
		}
	});

	app.post("/v1/cloud-connections/:id/sign-in", async (request, reply) => {
		const context = gate(request, reply);
		if (!context) return reply;
		if (!deps.connections) return notSetUp(reply);
		const id = idParam(request);
		if (!id) return reply.code(404).send({ error: "sign-in not found" });
		if (!deps.allow(`connection-create:${context.userId}`, 10, 3_600_000))
			return reply
				.code(429)
				.send({ error: "too many sign-ins; try again later" });
		const parsed = SignInAgain.safeParse(request.body);
		if (!parsed.success)
			return reply.code(400).send({ error: "the sign-in is not valid" });
		try {
			const connection = await deps.connections.signInAgain(
				context.tenantId,
				context.userId,
				id,
				parsed.data.refreshToken,
			);
			if (!connection)
				return reply.code(404).send({ error: "sign-in not found" });
			return { connection };
		} catch (error) {
			return fail(reply, error);
		}
	});

	app.delete("/v1/cloud-connections/:id", async (request, reply) => {
		const context = gate(request, reply, true);
		if (!context) return reply;
		if (!deps.connections) return notSetUp(reply);
		const id = idParam(request);
		if (
			!id ||
			!(await deps.connections.remove(context.tenantId, context.userId, id))
		)
			return reply.code(404).send({ error: "sign-in not found" });
		return reply.code(204).send();
	});

	// --------------------------------------------- what a scheduled task uses
	app.get("/v1/scheduled-tasks/:id/connections", async (request, reply) => {
		const context = gate(request, reply);
		if (!context) return reply;
		if (!deps.connections) return notSetUp(reply);
		const id = idParam(request);
		if (!id || !(await deps.ownScheduledTask(context, id)))
			return reply.code(404).send({ error: "scheduled task not found" });
		const links = await deps.rows.links(context.tenantId, "scheduled_task", id);
		return {
			connections: links.map((link) => ({
				id: link.connectionId,
				default: link.isDefault,
				...(link.mayPost ? { post: true } : {}),
			})),
		};
	});

	app.put("/v1/scheduled-tasks/:id/connections", async (request, reply) => {
		const context = gate(request, reply);
		if (!context) return reply;
		if (!deps.connections) return notSetUp(reply);
		const id = idParam(request);
		if (!id || !(await deps.ownScheduledTask(context, id)))
			return reply.code(404).send({ error: "scheduled task not found" });
		const parsed = TaskConnections.safeParse(request.body);
		if (!parsed.success)
			return reply.code(400).send({ error: "the sign-ins are not valid" });
		const wanted = parsed.data.connections;
		if (wanted.length > 0 && !parsed.data.consent)
			return reply.code(400).send({
				error: `the person must agree first: ${CONSENT_TEXT}`,
			});
		const seen = new Set<string>();
		const links: TaskConnectionLink[] = [];
		for (const item of wanted) {
			if (seen.has(item.id)) continue;
			seen.add(item.id);
			// Only the person's own sign-in; anything else is "not found".
			const row = await deps.connections.owned(
				context.tenantId,
				context.userId,
				item.id,
			);
			if (!row) return reply.code(404).send({ error: "sign-in not found" });
			links.push({
				connectionId: item.id,
				isDefault: item.default === true,
				// Posting means something only for Slack.
				...(item.post === true && row.kind === "slack"
					? { mayPost: true }
					: {}),
			});
		}
		if (links.length && !links.some((link) => link.isDefault))
			(links[0] as TaskConnectionLink).isDefault = true;
		let seenDefault = false;
		for (const link of links) {
			if (link.isDefault && seenDefault) link.isDefault = false;
			if (link.isDefault) seenDefault = true;
		}
		await deps.rows.setLinks(
			context.tenantId,
			"scheduled_task",
			id,
			links,
			deps.now(),
		);
		return {
			connections: links.map((link) => ({
				id: link.connectionId,
				default: link.isDefault,
				...(link.mayPost ? { post: true } : {}),
			})),
		};
	});

	// ----------------------------------------------------------------- secrets
	app.get("/v1/scheduled-tasks/:id/secrets", async (request, reply) => {
		const context = gate(request, reply);
		if (!context) return reply;
		if (!deps.secrets) return notSetUp(reply);
		const id = idParam(request);
		if (!id || !(await deps.ownScheduledTask(context, id)))
			return reply.code(404).send({ error: "scheduled task not found" });
		return { secrets: await deps.secrets.names(context.tenantId, id) };
	});

	app.put("/v1/scheduled-tasks/:id/secrets", async (request, reply) => {
		const context = gate(request, reply);
		if (!context) return reply;
		if (!deps.secrets) return notSetUp(reply);
		const id = idParam(request);
		if (!id || !(await deps.ownScheduledTask(context, id)))
			return reply.code(404).send({ error: "scheduled task not found" });
		if (!deps.allow(`task-secrets:${context.userId}`, 60, 3_600_000))
			return reply
				.code(429)
				.send({ error: "too many changes to secrets; try again later" });
		const parsed = TaskSecretValues.safeParse(request.body);
		if (!parsed.success)
			return reply.code(400).send({ error: "the secrets are not valid" });
		try {
			return {
				secrets: await deps.secrets.set(
					context.tenantId,
					context.userId,
					id,
					parsed.data.values,
				),
			};
		} catch (error) {
			return fail(reply, error);
		}
	});

	app.delete(
		"/v1/scheduled-tasks/:id/secrets/:name",
		async (request, reply) => {
			const context = gate(request, reply);
			if (!context) return reply;
			if (!deps.secrets) return notSetUp(reply);
			const parsed = z
				.object({ id: z.string().uuid(), name: z.string().min(1).max(64) })
				.safeParse(request.params);
			if (
				!parsed.success ||
				!(await deps.ownScheduledTask(context, parsed.data.id))
			)
				return reply.code(404).send({ error: "scheduled task not found" });
			const removed = await deps.secrets.remove(
				context.tenantId,
				context.userId,
				parsed.data.id,
				parsed.data.name,
			);
			return removed
				? reply.code(204).send()
				: reply.code(404).send({ error: "secret not found" });
		},
	);

	// ------------------------------------------------------- the pod's tokens
	// The pod asks for fresh access tokens for the sign-ins its task declared,
	// with its own run-scoped token, for as long as the run is live. It never
	// gets a refresh token, and a sign-in the task did not declare is not
	// there to be asked for.
	app.get("/v1/agent-runs/:id/connections", async (request, reply) => {
		const context = deps.auth(request);
		const { id } = z.object({ id: z.string() }).parse(request.params);
		if (context.runId !== id)
			return reply.code(403).send({ error: "not this task's pod" });
		if (!deps.connections) return notSetUp(reply);
		if (!deps.allow(`run-connections:${id}`, 120, 3_600_000))
			return reply.code(429).send({ error: "too many requests" });
		const run = await deps.getRun(context.tenantId, id).catch(() => undefined);
		if (
			!run ||
			typeof run.status !== "string" ||
			!deps.isLive(run as { status: string })
		)
			return reply.code(404).send({ error: "this task is not running" });
		const owner = String(run.createdBy ?? "");
		const links = await deps.rows.links(context.tenantId, "run", id);
		const out: Array<Record<string, unknown>> = [];
		for (const link of links) {
			const row = await deps.connections.owned(
				context.tenantId,
				owner,
				link.connectionId,
			);
			if (!row) {
				out.push({
					id: link.connectionId,
					error: "this sign-in was removed",
					needsSignIn: true,
				});
				continue;
			}
			const token = await deps.connections.accessToken(
				context.tenantId,
				link.connectionId,
				{ actor: owner, purpose: "run-refresh", runId: id },
			);
			out.push(
				token.ok
					? {
							id: link.connectionId,
							name: token.name,
							kind: token.kind,
							host: token.host,
							accessToken: token.token,
							expiresAt: token.expiresAt,
							default: link.isDefault,
							// The task's model calls use it; `modelOnly`: for nothing else.
							...(link.forModel ? { model: true } : {}),
							...(link.modelOnly ? { modelOnly: true } : {}),
							// Slack: the pod may send messages only when this is true.
							...(token.kind === "slack"
								? { mayPost: link.mayPost === true }
								: {}),
						}
					: {
							id: link.connectionId,
							name: row.name,
							error: token.reason,
							needsSignIn: token.needsSignIn,
						},
			);
		}
		return reply.header("cache-control", "no-store").send({ connections: out });
	});
}
