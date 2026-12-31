import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthContext } from "./auth.js";
import {
	type ChatCopyService,
	LIBRARY_KINDS,
	MAX_BUNDLE_CHARS,
	MAX_ITEM_CHARS,
} from "./chat-copies.js";
import type { ComputerRegistry } from "./web-relay.js";

/**
 * Routes for the server copy of a person's computer chats and for the
 * Library items their places keep in step (chat-copies.ts). Every route
 * answers "mine": another person's computer or chat is a 404. The person's
 * app token, browser session and cloud workspace may use them; a task's
 * token may not. A chat is copied under the computer it started on; a turn
 * taken in the cloud workspace writes the same copy (a newer `revision`),
 * which the computer brings in before its next turn.
 */

export type ChatCopyRouteDeps = {
	app: FastifyInstance;
	auth: (request: FastifyRequest) => AuthContext;
	/** Undefined without HITCHQUILL_SECRET_KEYS: the routes answer 503. */
	copies?: ChatCopyService;
	registry?: ComputerRegistry;
	/** The person's cloud workspace's computer id (never a copy's). */
	cloudId: (tenantId: string, userId: string) => string;
	now: () => Date;
	allow: (key: string, max: number, windowMs: number) => boolean;
};

const HOUR = 3_600_000;
const ID = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const ISO = z
	.string()
	.max(40)
	.refine((value) => !Number.isNaN(Date.parse(value)), "not a time");

const Summary = z
	.object({
		title: z.string().max(200),
		folder: z.string().max(4096),
		folderName: z.string().max(200),
		updatedAt: ISO,
		messages: z.number().int().min(0).max(10_000_000),
		lastText: z.string().max(300).optional(),
		branch: z.string().max(200).optional(),
		remote: z.string().max(2048).optional(),
		/** Turns written so far, counted by every place that writes the copy. */
		revision: z.number().int().min(0).max(100_000_000).optional(),
		/** Which place wrote this revision: a computer id or "cloud". */
		by: z.string().min(1).max(128).optional(),
	})
	.strict();

const CopyPut = z.object({
	summary: Summary,
	bundle: z.record(z.string(), z.unknown()),
});

const MovedBody = z.object({
	to: z
		.object({
			environment: z.enum(["cloud", "computer"]),
			name: z.string().min(1).max(80),
			sessionId: ID,
		})
		.strict(),
});

const ITEM_NAME = z
	.string()
	.min(1)
	.max(200)
	// "@team": which of the team's connectors are on (library-sync.ts).
	.regex(/^[A-Za-z0-9._\- /@]+$/)
	.refine(
		(name) => !name.split("/").includes("..") && !name.startsWith("/"),
		"not a name",
	);

const ItemsPut = z.object({
	from: z.string().min(1).max(64),
	items: z
		.array(
			z
				.object({
					kind: z.enum(LIBRARY_KINDS),
					name: ITEM_NAME,
					content: z.string().max(MAX_ITEM_CHARS).nullable(),
					deleted: z.boolean().optional(),
					updatedAt: ISO,
				})
				.strict(),
		)
		.max(200),
});

const BODY_LIMIT = 16 * 1024 * 1024;

export function registerChatCopyRoutes(deps: ChatCopyRouteDeps): void {
	const { app } = deps;
	const notSetUp = (reply: FastifyReply) =>
		reply.code(503).send({
			error:
				"chat copies are not set up on this server (no HITCHQUILL_SECRET_KEYS)",
		});
	/** The person, or a reply already sent. */
	const person = (
		request: FastifyRequest,
		reply: FastifyReply,
		options: { workspace?: boolean } = {},
	) => {
		const context = deps.auth(request);
		if (context.runId !== undefined) {
			void reply.code(403).send({ error: "not for task tokens" });
			return undefined;
		}
		if (context.workspace !== undefined && options.workspace === false) {
			void reply.code(403).send({ error: "not for workspace tokens" });
			return undefined;
		}
		if (!deps.copies) {
			void notSetUp(reply);
			return undefined;
		}
		return {
			context,
			copies: deps.copies,
			who: { tenantId: context.tenantId, userId: context.userId },
		};
	};
	/** One of the person's own computers (not the cloud), or a 404 sent. */
	const ownComputer = async (
		context: AuthContext,
		computerId: string,
		reply: FastifyReply,
	) => {
		const found =
			computerId === deps.cloudId(context.tenantId, context.userId)
				? undefined
				: await deps.registry?.find(
						{
							tenantId: context.tenantId,
							userId: context.userId,
							computerId,
						},
						deps.now(),
					);
		if (!found) {
			void reply.code(404).send({ error: "computer not found" });
			return false;
		}
		return true;
	};
	const limited = (reply: FastifyReply) =>
		reply.code(429).send({ error: "too many changes; try again later" });

	app.put(
		"/v1/chat-copies/:computerId/:sessionId",
		{ bodyLimit: BODY_LIMIT },
		async (request, reply) => {
			const me = person(request, reply);
			if (!me) return reply;
			const { computerId, sessionId } = z
				.object({ computerId: ID, sessionId: ID })
				.parse(request.params);
			const body = CopyPut.parse(request.body);
			const bundle = JSON.stringify(body.bundle);
			if (bundle.length > MAX_BUNDLE_CHARS)
				return reply.code(413).send({ error: "this chat is too long to copy" });
			if (!deps.allow(`chat-copy:${me.context.userId}`, 1_200, HOUR))
				return limited(reply);
			if (!(await ownComputer(me.context, computerId, reply))) return reply;
			await me.copies.put(
				{ ...me.who, computerId, sessionId },
				body.summary,
				bundle,
			);
			return { ok: true };
		},
	);

	app.delete(
		"/v1/chat-copies/:computerId/:sessionId",
		async (request, reply) => {
			const me = person(request, reply);
			if (!me) return reply;
			const { computerId, sessionId } = z
				.object({ computerId: ID, sessionId: ID })
				.parse(request.params);
			await me.copies.delete({ ...me.who, computerId, sessionId });
			return { ok: true };
		},
	);

	app.delete("/v1/chat-copies/:computerId", async (request, reply) => {
		const me = person(request, reply);
		if (!me) return reply;
		const { computerId } = z.object({ computerId: ID }).parse(request.params);
		return { deleted: await me.copies.deleteComputer(me.who, computerId) };
	});

	app.get("/v1/chat-copies", async (request, reply) => {
		const me = person(request, reply);
		if (!me) return reply;
		// One chat's summary (its revision), without its export: the quick
		// look a place takes before running a turn.
		const only = z
			.object({ computerId: ID.optional(), sessionId: ID.optional() })
			.parse(request.query ?? {});
		const computers = new Map(
			(
				(await deps.registry?.list(
					me.context.tenantId,
					me.context.userId,
					deps.now(),
				)) ?? []
			).map((computer) => [computer.computerId, computer]),
		);
		return {
			copies: (await me.copies.list(me.who))
				.filter(
					(copy) =>
						(!only.computerId || copy.computerId === only.computerId) &&
						(!only.sessionId || copy.sessionId === only.sessionId),
				)
				.map((copy) => {
					const computer = computers.get(copy.computerId);
					return {
						...copy,
						computerName: computer?.name ?? "A computer",
						online: computer?.online ?? false,
					};
				}),
		};
	});

	app.get("/v1/chat-copies/:computerId/moved", async (request, reply) => {
		const me = person(request, reply);
		if (!me) return reply;
		const { computerId } = z.object({ computerId: ID }).parse(request.params);
		return { moved: await me.copies.movedOn(me.who, computerId) };
	});

	app.get("/v1/chat-copies/:computerId/:sessionId", async (request, reply) => {
		const me = person(request, reply);
		if (!me) return reply;
		const { computerId, sessionId } = z
			.object({ computerId: ID, sessionId: ID })
			.parse(request.params);
		const found = await me.copies.get({ ...me.who, computerId, sessionId });
		if (!found) return reply.code(404).send({ error: "chat not found" });
		return found;
	});

	app.post(
		"/v1/chat-copies/:computerId/:sessionId/moved",
		async (request, reply) => {
			const me = person(request, reply);
			if (!me) return reply;
			const { computerId, sessionId } = z
				.object({ computerId: ID, sessionId: ID })
				.parse(request.params);
			const { to } = MovedBody.parse(request.body);
			if (!deps.allow(`chat-copy-moved:${me.context.userId}`, 200, HOUR))
				return limited(reply);
			if (!(await me.copies.setMoved({ ...me.who, computerId, sessionId }, to)))
				return reply.code(404).send({ error: "chat not found" });
			return { ok: true };
		},
	);

	app.get("/v1/library-items", async (request, reply) => {
		const me = person(request, reply);
		if (!me) return reply;
		const { since } = z
			.object({ since: ISO.optional() })
			.parse(request.query ?? {});
		return me.copies.items(me.who, since ? new Date(since) : undefined);
	});

	app.put(
		"/v1/library-items",
		{ bodyLimit: BODY_LIMIT },
		async (request, reply) => {
			const me = person(request, reply);
			if (!me) return reply;
			const body = ItemsPut.parse(request.body);
			if (!deps.allow(`library-items:${me.context.userId}`, 600, HOUR))
				return limited(reply);
			const result = await me.copies.applyItems(
				me.who,
				body.from,
				body.items.map((item) => ({
					...item,
					updatedAt: new Date(item.updatedAt),
				})),
			);
			if ("full" in result)
				return reply
					.code(413)
					.send({ error: "your Library has too many items to keep in step" });
			return result;
		},
	);
}
