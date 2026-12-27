import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthContext } from "./auth.js";
import { MAX_BLOB_CHARS, SYNC_KINDS, type SyncService } from "./sync-store.js";

/**
 * The person's one store (sync-store.ts, docs/design/one-store.md). Every
 * route answers only "mine". The person's app token, browser session and
 * cloud workspace may use them; a task's token may not. A write names the
 * place that made it (a computer's id; the workspace is always "cloud"), so a
 * place can skip its own changes when it reads them back.
 */

export type SyncRouteDeps = {
	app: FastifyInstance;
	auth: (request: FastifyRequest) => AuthContext;
	/** Undefined without HITCHQUILL_SECRET_KEYS: the routes answer 503. */
	sync?: SyncService;
	allow: (key: string, max: number, windowMs: number) => boolean;
};

const HOUR = 3_600_000;
const KIND = z.enum(SYNC_KINDS);
const RECORD_ID = z
	.string()
	.min(1)
	.max(512)
	.regex(/^[A-Za-z0-9:._/@+ -]+$/);
const BLOB_NAME = z
	.string()
	.min(1)
	.max(600)
	.regex(/^[A-Za-z0-9:._/@+ -]+$/)
	.refine((name) => !name.split("/").includes(".."), "not a name");
const PLACE = z.string().regex(/^[A-Za-z0-9:_-]{1,128}$/);

const Write = z.object({
	by: PLACE.optional(),
	records: z
		.array(
			z
				.object({
					kind: KIND,
					id: RECORD_ID,
					body: z.unknown().optional(),
					deleted: z.boolean().optional(),
					ifSeq: z.number().int().min(0).optional(),
				})
				.strict(),
		)
		.min(1)
		.max(500),
});

const BODY_LIMIT = 16 * 1024 * 1024;

export function registerSyncRoutes(deps: SyncRouteDeps): void {
	const { app } = deps;
	const me = (request: FastifyRequest, reply: FastifyReply) => {
		const context = deps.auth(request);
		if (context.runId !== undefined) {
			void reply.code(403).send({ error: "not for task tokens" });
			return undefined;
		}
		if (!deps.sync) {
			void reply.code(503).send({
				error:
					"the store is not set up on this server (no HITCHQUILL_SECRET_KEYS)",
			});
			return undefined;
		}
		return {
			context,
			sync: deps.sync,
			who: { tenantId: context.tenantId, userId: context.userId },
			cloud: context.workspace !== undefined,
		};
	};
	const placeOf = (
		person: { cloud: boolean },
		by: string | undefined,
		reply: FastifyReply,
	) => {
		if (person.cloud) return "cloud";
		if (!by || by === "cloud") {
			void reply.code(400).send({ error: "name the computer that wrote it" });
			return undefined;
		}
		return by;
	};
	const limited = (reply: FastifyReply) =>
		reply.code(429).send({ error: "too many changes; try again later" });

	/** What changed after `since`, oldest first, a page at a time. */
	app.get("/v1/sync", async (request, reply) => {
		const person = me(request, reply);
		if (!person) return reply;
		const query = z
			.object({
				since: z.coerce.number().int().min(0).default(0),
				limit: z.coerce.number().int().min(1).max(1000).default(500),
			})
			.parse(request.query);
		return person.sync.since(person.who, query.since, query.limit);
	});

	app.put("/v1/sync", { bodyLimit: BODY_LIMIT }, async (request, reply) => {
		const person = me(request, reply);
		if (!person) return reply;
		const body = Write.parse(request.body);
		const by = placeOf(person, body.by, reply);
		if (!by) return reply;
		if (!deps.allow(`sync:${person.context.userId}`, 60_000, HOUR))
			return limited(reply);
		return {
			results: await person.sync.write(person.who, by, body.records),
		};
	});

	app.get("/v1/sync/record", async (request, reply) => {
		const person = me(request, reply);
		if (!person) return reply;
		const { kind, id } = z
			.object({ kind: KIND, id: RECORD_ID })
			.parse(request.query);
		const found = await person.sync.get(person.who, kind, id);
		if (!found) return reply.code(404).send({ error: "not found" });
		return found;
	});

	app.put(
		"/v1/sync/blob",
		{ bodyLimit: BODY_LIMIT },
		async (request, reply) => {
			const person = me(request, reply);
			if (!person) return reply;
			const { name } = z.object({ name: BLOB_NAME }).parse(request.query);
			const body = z
				.object({ by: PLACE.optional(), content: z.string() })
				.parse(request.body);
			if (body.content.length > MAX_BLOB_CHARS)
				return reply.code(413).send({ error: "too big to keep" });
			const by = placeOf(person, body.by, reply);
			if (!by) return reply;
			if (!deps.allow(`sync-blob:${person.context.userId}`, 6_000, HOUR))
				return limited(reply);
			if (!(await person.sync.putBlob(person.who, by, name, body.content)))
				return reply.code(507).send({ error: "the store is full" });
			return { ok: true };
		},
	);

	app.get("/v1/sync/blob", async (request, reply) => {
		const person = me(request, reply);
		if (!person) return reply;
		const { name } = z.object({ name: BLOB_NAME }).parse(request.query);
		const found = await person.sync.getBlob(person.who, name);
		if (!found) return reply.code(404).send({ error: "not found" });
		return found;
	});

	app.delete("/v1/sync/blob", async (request, reply) => {
		const person = me(request, reply);
		if (!person) return reply;
		const { name } = z.object({ name: BLOB_NAME }).parse(request.query);
		await person.sync.deleteBlob(person.who, name);
		return { ok: true };
	});
}
