import { createHash, randomBytes } from "node:crypto";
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
import {
	type CustomConfig,
	checkEnvName,
	checkHeaderName,
	checkServiceUrl,
	grantFrom,
	NO_REFRESH,
} from "./custom-signins.js";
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
	/** Custom OAuth sign-ins: this server's callback, and sealing the
	 * sign-in's state into its link (any replica can finish it). */
	oauth?: {
		redirectUri: string;
		/** `purpose` keeps one kind of sign-in's state from opening as another's. */
		seal: (value: unknown, purpose?: string) => string;
		open: <T>(value: string, purpose?: string) => T;
		returnTo: (value: string) => string;
		fetch?: typeof globalThis.fetch;
	};
	/** The server's own GitLab sign-in (browser), and the hosts it allows. */
	gitlab?: { signInUrl?: string; hosts: string[] };
};

/** What a custom OAuth sign-in carries through the service and back. */
type CustomOauthState = {
	tenantId: string;
	userId: string;
	verifier: string;
	returnTo: string;
	expiresAt: number;
	name: string;
	host: string;
	clientId: string;
	clientSecret?: string;
	config: CustomConfig;
	/** Signing an existing sign-in in again. */
	replaces?: string;
};

/** Databricks' public client ("databricks auth login"): it sends the browser
 * back only to this address. */
const DATABRICKS_PUBLIC_CLIENT = "databricks-cli";
export const DATABRICKS_PASTE_REDIRECT = "http://localhost:8020";
const DATABRICKS_PASTE_PURPOSE = "databricks-paste-state";

/** A Databricks sign-in again, started in a browser and finished by pasting
 * the address Databricks sent that tab to. */
type DatabricksPasteState = {
	tenantId: string;
	userId: string;
	id: string;
	host: string;
	clientId: string;
	verifier: string;
	expiresAt: number;
};

/** The code and state in a pasted address (or in its query alone). */
export function pastedCallback(
	text: string,
): { error: string } | { code: string; state: string } | undefined {
	const value = text.trim();
	const query = value.includes("?")
		? value.slice(value.indexOf("?") + 1)
		: value;
	const params = new URLSearchParams(query.split("#")[0]);
	const error = params.get("error");
	if (error) return { error: error.slice(0, 80) };
	const code = params.get("code");
	const state = params.get("state");
	return code && state ? { code, state } : undefined;
}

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

/** A sign-in the person defines for any service, with a token they paste
 * (an OAuth one starts at /v1/cloud-connections/oauth/start instead). */
const CustomTokenCreate = z
	.object({
		kind: z.literal("custom"),
		name: z.string().min(1).max(40),
		host: z.string().min(1).max(300),
		auth: z.enum(["bearer", "basic", "header"]),
		env: z.string().min(1).max(64),
		header: z.string().min(1).max(64).optional(),
		username: z.string().min(1).max(200).optional(),
		token: z.string().min(1).max(4096),
	})
	.strict();

/** An OAuth sign-in the person defines: the service's addresses and the
 * client they registered there, with this server's callback. */
export const CustomOauthStart = z
	.object({
		name: z.string().min(1).max(40),
		host: z.string().min(1).max(300),
		env: z.string().min(1).max(64),
		authorizeUrl: z.string().min(1).max(1000),
		tokenUrl: z.string().min(1).max(1000),
		clientId: z.string().min(1).max(256),
		clientSecret: z.string().min(1).max(1000).optional(),
		scopes: z.string().max(1000).optional(),
		returnTo: z.string().max(500).optional(),
	})
	.strict();

/** What's wrong with a custom sign-in's settings, or its config. */
export function customConfigOf(input: {
	auth: CustomConfig["auth"];
	env: string;
	header?: string;
	username?: string;
	tokenUrl?: string;
	scopes?: string;
}): { ok: true; config: CustomConfig } | { ok: false; error: string } {
	const envProblem = checkEnvName(input.env);
	if (envProblem) return { ok: false, error: envProblem };
	if (input.auth === "header") {
		const problem = input.header
			? checkHeaderName(input.header)
			: "say which header the token goes in";
		if (problem) return { ok: false, error: problem };
	}
	if (input.auth === "basic" && !input.username)
		return { ok: false, error: "basic sign-in needs a user name" };
	let tokenUrl: string | undefined;
	if (input.auth === "oauth") {
		const checked = checkServiceUrl(input.tokenUrl ?? "", {
			pathAllowed: true,
		});
		if (!checked.ok)
			return { ok: false, error: `token address: ${checked.error}` };
		tokenUrl = checked.url;
	}
	return {
		ok: true,
		config: {
			auth: input.auth,
			env: input.env,
			...(input.auth === "header" && input.header
				? { header: input.header }
				: {}),
			...(input.auth === "basic" && input.username
				? { username: input.username }
				: {}),
			...(tokenUrl ? { tokenUrl } : {}),
			...(input.scopes?.trim() ? { scopes: input.scopes.trim() } : {}),
		},
	};
}

/** What may change on a sign-in the person already has. */
const ConnectionUpdate = z
	.object({
		name: z.string().min(1).max(40).optional(),
		host: z.string().min(1).max(300).optional(),
		/** A pasted token (GitLab, or a custom sign-in that is not OAuth). */
		token: z.string().min(1).max(4096).optional(),
		/** A custom sign-in's settings. */
		env: z.string().min(1).max(64).optional(),
		header: z.string().min(1).max(64).optional(),
		username: z.string().min(1).max(200).optional(),
		scopes: z.string().max(1000).optional(),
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
			...(deps.oauth ? { oauthRedirectUri: deps.oauth.redirectUri } : {}),
			...(deps.gitlab?.signInUrl
				? { gitlabSignInUrl: deps.gitlab.signInUrl }
				: {}),
			...(deps.gitlab?.hosts.length ? { gitHosts: deps.gitlab.hosts } : {}),
		};
	});

	app.post("/v1/cloud-connections", async (request, reply) => {
		const bodyKind = (request.body as { kind?: unknown } | undefined)?.kind;
		const gitlabKind = bodyKind === "gitlab";
		const context = gate(request, reply, gitlabKind || bodyKind === "custom");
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
		if (bodyKind === "custom") {
			const custom = CustomTokenCreate.safeParse(request.body);
			if (!custom.success)
				return reply.code(400).send({ error: "the sign-in is not valid" });
			const config = customConfigOf(custom.data);
			if (!config.ok) return reply.code(400).send({ error: config.error });
			try {
				const connection = await deps.connections.create(
					context.tenantId,
					context.userId,
					{
						kind: "custom",
						name: custom.data.name,
						host: custom.data.host,
						clientId: "token",
						refreshToken: custom.data.token,
						config: config.config,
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

	// ------------------------------------------- a custom OAuth sign-in
	// Starts in the app or the browser; the service sends the person back to
	// the browser's callback, where their web session must be the same person.
	app.post("/v1/cloud-connections/oauth/start", async (request, reply) => {
		const context = gate(request, reply, true);
		if (!context) return reply;
		if (!deps.connections) return notSetUp(reply);
		const oauth = deps.oauth;
		if (!oauth)
			return reply.code(503).send({
				error: "this server has no web address for sign-ins to come back to",
			});
		if (!deps.allow(`connection-create:${context.userId}`, 10, 3_600_000))
			return reply
				.code(429)
				.send({ error: "too many sign-ins; try again later" });
		const again = z
			.object({
				id: z.string().uuid(),
				returnTo: z.string().max(500).optional(),
			})
			.strict()
			.safeParse(request.body);
		let state: Omit<CustomOauthState, "verifier" | "expiresAt">;
		let authorizeUrl: string;
		if (again.success) {
			const row = await deps.connections.owned(
				context.tenantId,
				context.userId,
				again.data.id,
			);
			if (row?.kind !== "custom" || row.config?.auth !== "oauth")
				return reply.code(404).send({ error: "sign-in not found" });
			const clientSecret = deps.connections.clientSecretOf(row);
			const { clientSecretSealed: _sealed, ...config } = row.config;
			if (!config.authorizeUrl)
				return reply.code(400).send({ error: "add this sign-in again" });
			authorizeUrl = config.authorizeUrl;
			state = {
				tenantId: context.tenantId,
				userId: context.userId,
				returnTo: oauth.returnTo(again.data.returnTo ?? "/app/"),
				name: row.name,
				host: row.host,
				clientId: row.clientId,
				...(clientSecret ? { clientSecret } : {}),
				config,
				replaces: row.id,
			};
		} else {
			const parsed = CustomOauthStart.safeParse(request.body);
			if (!parsed.success)
				return reply.code(400).send({ error: "the sign-in is not valid" });
			const host = checkServiceUrl(parsed.data.host);
			if (!host.ok) return reply.code(400).send({ error: host.error });
			const authorize = checkServiceUrl(parsed.data.authorizeUrl, {
				pathAllowed: true,
			});
			if (!authorize.ok)
				return reply
					.code(400)
					.send({ error: `sign-in address: ${authorize.error}` });
			const config = customConfigOf({ auth: "oauth", ...parsed.data });
			if (!config.ok) return reply.code(400).send({ error: config.error });
			authorizeUrl = authorize.url;
			state = {
				tenantId: context.tenantId,
				userId: context.userId,
				returnTo: oauth.returnTo(parsed.data.returnTo ?? "/app/"),
				name: parsed.data.name,
				host: host.url,
				clientId: parsed.data.clientId,
				...(parsed.data.clientSecret
					? { clientSecret: parsed.data.clientSecret }
					: {}),
				config: { ...config.config, authorizeUrl: authorize.url },
			};
		}
		const verifier = randomBytes(32).toString("base64url");
		const url = new URL(authorizeUrl);
		url.searchParams.set("client_id", state.clientId);
		url.searchParams.set("redirect_uri", oauth.redirectUri);
		url.searchParams.set("response_type", "code");
		if (state.config.scopes) url.searchParams.set("scope", state.config.scopes);
		url.searchParams.set(
			"state",
			oauth.seal({
				...state,
				verifier,
				expiresAt: deps.now().getTime() + 10 * 60_000,
			} satisfies CustomOauthState),
		);
		url.searchParams.set(
			"code_challenge",
			createHash("sha256").update(verifier).digest("base64url"),
		);
		url.searchParams.set("code_challenge_method", "S256");
		return { url: url.toString(), redirectUri: oauth.redirectUri };
	});

	app.get("/v1/web/oauth/custom/callback", async (request, reply) => {
		const context = deps.auth(request);
		if (context.scopes !== undefined)
			return reply
				.code(403)
				.send({ error: "finish signing in in the browser" });
		const oauth = deps.oauth;
		if (!oauth || !deps.connections)
			return reply
				.code(503)
				.send({ error: "sign-ins are not set up on this server" });
		const query = z
			.object({
				code: z.string().min(1).max(4096).optional(),
				state: z.string().min(1).max(8192),
				error: z.string().max(200).optional(),
			})
			.parse(request.query);
		let state: CustomOauthState;
		try {
			state = oauth.open<CustomOauthState>(query.state);
		} catch {
			return reply.code(400).send({ error: "this sign-in link is not valid" });
		}
		if (state.expiresAt <= deps.now().getTime())
			return reply
				.code(400)
				.send({ error: "this sign-in took too long; start it again" });
		if (state.tenantId !== context.tenantId || state.userId !== context.userId)
			return reply
				.code(403)
				.send({ error: "this sign-in was started by someone else" });
		if (query.error || !query.code)
			return reply
				.code(400)
				.send({ error: `${state.name} did not sign you in` });
		let outcome: ReturnType<typeof grantFrom> = {
			ok: false,
			permanent: false,
			reason: "no answer",
		};
		try {
			const response = await (oauth.fetch ?? fetch)(
				state.config.tokenUrl as string,
				{
					method: "POST",
					headers: {
						"content-type": "application/x-www-form-urlencoded",
						accept: "application/json",
					},
					body: new URLSearchParams({
						grant_type: "authorization_code",
						code: query.code,
						client_id: state.clientId,
						redirect_uri: oauth.redirectUri,
						code_verifier: state.verifier,
						...(state.clientSecret
							? { client_secret: state.clientSecret }
							: {}),
					}),
					redirect: "error",
					signal: AbortSignal.timeout(30_000),
				},
			);
			outcome = response.ok
				? grantFrom(await response.json().catch(() => ({})))
				: {
						ok: false,
						permanent: false,
						reason: `HTTP ${response.status}`,
					};
		} catch (error) {
			outcome = {
				ok: false,
				permanent: false,
				reason: error instanceof Error ? error.name : "error",
			};
		}
		if (!outcome.ok)
			return reply.code(502).send({
				error: `${state.name} did not finish the sign-in (${outcome.reason}); try again`,
			});
		try {
			if (state.replaces)
				await deps.connections.replaceTokens(
					context.tenantId,
					context.userId,
					state.replaces,
					outcome.grant,
				);
			else
				await deps.connections.create(context.tenantId, context.userId, {
					kind: "custom",
					name: state.name,
					host: state.host,
					clientId: state.clientId,
					refreshToken: outcome.grant.refreshToken ?? NO_REFRESH,
					config: state.config,
					...(state.clientSecret ? { clientSecret: state.clientSecret } : {}),
					initial: outcome.grant,
				});
		} catch (error) {
			return fail(reply, error);
		}
		return reply.redirect(state.returnTo, 302);
	});

	// ------------------------------------- the workspace's custom sign-ins
	// Current tokens for the person's own custom sign-ins, for their cloud
	// workspace's commands (headless.ts sets them as the variables they name).
	app.get("/v1/workspace/signins", async (request, reply) => {
		const context = deps.auth(request);
		if (context.workspace === undefined)
			return reply.code(403).send({ error: "only for a workspace" });
		if (!deps.connections) return reply.send({ signins: [] });
		if (!deps.allow(`workspace-signins:${context.userId}`, 240, 3_600_000))
			return reply.code(429).send({ error: "too many requests" });
		const out: Array<Record<string, unknown>> = [];
		for (const row of await deps.connections.list(
			context.tenantId,
			context.userId,
		)) {
			if (row.kind !== "custom" || !row.custom) continue;
			const token = await deps.connections.accessToken(
				context.tenantId,
				row.id,
				{ actor: context.userId, purpose: "workspace" },
			);
			out.push({
				name: row.name,
				host: row.host,
				...row.custom,
				...(token.ok
					? { token: token.token, expiresAt: token.expiresAt }
					: { error: token.reason }),
			});
		}
		return reply.header("cache-control", "no-store").send({ signins: out });
	});

	app.post("/v1/cloud-connections/:id/sign-in", async (request, reply) => {
		const context = gate(request, reply, true);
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

	// Databricks sign-in again from a browser, with no app on a computer:
	// the workspace's public client only sends the browser back to
	// localhost:8020, where nothing answers. The tab shows that it can't
	// reach the page, and its address (code and state) is pasted back here.
	app.post(
		"/v1/cloud-connections/:id/databricks-sign-in/start",
		async (request, reply) => {
			const context = gate(request, reply, true);
			if (!context) return reply;
			if (!deps.connections || !deps.oauth) return notSetUp(reply);
			const id = idParam(request);
			if (!id) return reply.code(404).send({ error: "sign-in not found" });
			if (!deps.allow(`connection-create:${context.userId}`, 10, 3_600_000))
				return reply
					.code(429)
					.send({ error: "too many sign-ins; try again later" });
			const row = await deps.connections.owned(
				context.tenantId,
				context.userId,
				id,
			);
			if (row?.kind !== "databricks")
				return reply.code(404).send({ error: "sign-in not found" });
			const host = row.host.replace(/\/+$/, "");
			if (!host.startsWith("https://"))
				return reply.code(400).send({ error: "add this sign-in again" });
			const verifier = randomBytes(32).toString("base64url");
			const state: DatabricksPasteState = {
				tenantId: context.tenantId,
				userId: context.userId,
				id: row.id,
				host,
				clientId: row.clientId || DATABRICKS_PUBLIC_CLIENT,
				verifier,
				expiresAt: deps.now().getTime() + 10 * 60_000,
			};
			const url = new URL(`${host}/oidc/v1/authorize`);
			url.searchParams.set("client_id", state.clientId);
			url.searchParams.set("redirect_uri", DATABRICKS_PASTE_REDIRECT);
			url.searchParams.set("response_type", "code");
			url.searchParams.set("scope", "all-apis offline_access");
			url.searchParams.set(
				"state",
				deps.oauth.seal(state, DATABRICKS_PASTE_PURPOSE),
			);
			url.searchParams.set(
				"code_challenge",
				createHash("sha256").update(verifier).digest("base64url"),
			);
			url.searchParams.set("code_challenge_method", "S256");
			return { url: url.toString(), redirectUri: DATABRICKS_PASTE_REDIRECT };
		},
	);

	app.post(
		"/v1/cloud-connections/databricks-sign-in/finish",
		async (request, reply) => {
			const context = gate(request, reply, true);
			if (!context) return reply;
			if (!deps.connections || !deps.oauth) return notSetUp(reply);
			const parsed = z
				.object({ address: z.string().min(1).max(8192) })
				.strict()
				.safeParse(request.body);
			if (!parsed.success)
				return reply.code(400).send({ error: "paste the whole address" });
			const pasted = pastedCallback(parsed.data.address);
			if (!pasted)
				return reply.code(400).send({
					error:
						"that address has no sign-in in it; paste the whole address of the tab Databricks sent you to",
				});
			if ("error" in pasted)
				return reply
					.code(400)
					.send({ error: `Databricks did not sign you in (${pasted.error})` });
			let state: DatabricksPasteState;
			try {
				state = deps.oauth.open<DatabricksPasteState>(
					pasted.state,
					DATABRICKS_PASTE_PURPOSE,
				);
			} catch {
				return reply
					.code(400)
					.send({ error: "this sign-in link is not valid; start it again" });
			}
			if (
				typeof state?.verifier !== "string" ||
				typeof state.id !== "string" ||
				typeof state.host !== "string"
			)
				return reply
					.code(400)
					.send({ error: "this sign-in link is not valid; start it again" });
			if (state.expiresAt <= deps.now().getTime())
				return reply
					.code(400)
					.send({ error: "this sign-in took too long; start it again" });
			if (
				state.tenantId !== context.tenantId ||
				state.userId !== context.userId
			)
				return reply
					.code(403)
					.send({ error: "this sign-in was started by someone else" });
			let refreshToken: string | undefined;
			let why = "";
			try {
				const response = await (deps.oauth.fetch ?? fetch)(
					`${state.host}/oidc/v1/token`,
					{
						method: "POST",
						headers: { "content-type": "application/x-www-form-urlencoded" },
						body: new URLSearchParams({
							grant_type: "authorization_code",
							code: pasted.code,
							client_id: state.clientId,
							redirect_uri: DATABRICKS_PASTE_REDIRECT,
							code_verifier: state.verifier,
						}),
						signal: AbortSignal.timeout(30_000),
					},
				);
				const json = (await response.json().catch(() => ({}))) as {
					refresh_token?: unknown;
					error?: unknown;
				};
				if (response.ok && typeof json.refresh_token === "string")
					refreshToken = json.refresh_token;
				else if (typeof json.error === "string") why = json.error.slice(0, 80);
			} catch {
				// Answered below.
			}
			if (!refreshToken)
				return reply.code(502).send({
					error: `Databricks did not finish the sign-in${why ? ` (${why})` : ""}; start it again`,
				});
			try {
				const connection = await deps.connections.signInAgain(
					context.tenantId,
					context.userId,
					state.id,
					refreshToken,
				);
				if (!connection)
					return reply.code(404).send({ error: "sign-in not found" });
				return { connection };
			} catch (error) {
				return fail(reply, error);
			}
		},
	);

	app.patch("/v1/cloud-connections/:id", async (request, reply) => {
		const context = gate(request, reply, true);
		if (!context) return reply;
		if (!deps.connections) return notSetUp(reply);
		const id = idParam(request);
		if (!id) return reply.code(404).send({ error: "sign-in not found" });
		if (!deps.allow(`connection-update:${context.userId}`, 30, 3_600_000))
			return reply
				.code(429)
				.send({ error: "too many changes; try again later" });
		const parsed = ConnectionUpdate.safeParse(request.body);
		if (!parsed.success)
			return reply.code(400).send({ error: "the change is not valid" });
		const row = await deps.connections.owned(
			context.tenantId,
			context.userId,
			id,
		);
		if (!row) return reply.code(404).send({ error: "sign-in not found" });
		const { env, header, username, scopes, ...rest } = parsed.data;
		let config: CustomConfig | undefined;
		const settings = [env, header, username, scopes].some(
			(value) => value !== undefined,
		);
		if (settings) {
			if (row.kind !== "custom" || !row.config)
				return reply
					.code(400)
					.send({ error: "only a custom sign-in has these settings" });
			const checked = customConfigOf({
				auth: row.config.auth,
				env: env ?? row.config.env,
				header: header ?? row.config.header,
				username: username ?? row.config.username,
				tokenUrl: row.config.tokenUrl,
				scopes: scopes ?? row.config.scopes,
			});
			if (!checked.ok) return reply.code(400).send({ error: checked.error });
			config = checked.config;
		}
		try {
			const connection = await deps.connections.update(
				context.tenantId,
				context.userId,
				id,
				{ ...rest, ...(config ? { config } : {}) },
			);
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
							// A custom sign-in: the variable it is set as, and how.
							...(token.custom ? { custom: token.custom } : {}),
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
