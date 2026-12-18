import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
	type ArtifactRecord,
	type ArtifactRepository,
	type ArtifactVersionRecord,
	assertArtifactPath,
	normalizeFolderPath,
	parseByteRange,
	prepareArtifactBundle,
	servesInline,
} from "./artifact-store.js";
import { type AuthContext, escapeHtml, type OidcAuth } from "./auth.js";
import {
	applicablePolicies,
	enforceArtifactPolicy,
	ManagedPolicy,
	type ManagedPolicyDocument,
} from "./enterprise-policy.js";
import type { OperationalRepository } from "./operational-store.js";
import { StoreError } from "./usage-store.js";

/** Base64 of a 256 MiB version plus JSON framing. */
export const ARTIFACT_BODY_LIMIT_BYTES = 350 * 1024 * 1024;
/**
 * Request-body bytes the pod accepts across all publishes at once. A publish
 * holds about 3x its body in memory while it is parsed, so 700 MiB of bodies
 * is roughly 2 GiB of the pod's 4 GiB limit. Over it, a publish gets a 503
 * and retries rather than taking the pod down.
 */
export const ARTIFACT_INFLIGHT_BODY_BUDGET_BYTES = 700 * 1024 * 1024;
const GRANT_TTL_MS = 60 * 60_000;
const GRANT_PURPOSE = "artifact-grant";
const ID_PATTERN = "[A-Za-z0-9_-]{6,64}";

/** CDNs a published page may load scripts, styles and fonts from. */
export const ARTIFACT_ALLOWED_SOURCES = [
	"https://cdnjs.cloudflare.com",
	"https://cdn.jsdelivr.net",
	"https://unpkg.com",
	"https://cdn.tailwindcss.com",
	"https://fonts.googleapis.com",
	"https://fonts.gstatic.com",
];

/**
 * The `sandbox` directive (without allow-same-origin) gives the document an
 * opaque origin even when it is opened top-level, so user HTML can never read
 * control-plane cookies, storage, or call its API with the user's session.
 */
export const ARTIFACT_RAW_CSP = [
	"sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-downloads",
	`default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: ${ARTIFACT_ALLOWED_SOURCES.join(" ")}`,
	"connect-src 'none'",
	"form-action 'none'",
	"base-uri 'self'",
	"frame-ancestors 'self'",
].join("; ");

/**
 * A PDF is shown by the browser's own viewer, which refuses to run inside a
 * sandbox, so it gets a policy without one. It carries no script of the page's
 * own: the viewer is the browser's, and `nosniff` and the type are fixed by the
 * server from the extension.
 */
export const ARTIFACT_PDF_CSP = [
	"frame-ancestors 'self'",
	"form-action 'none'",
	"base-uri 'none'",
].join("; ");

export const ARTIFACT_IFRAME_SANDBOX =
	"allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-downloads";

const Visibility = z.enum(["private", "org"]);
const Files = z
	.record(
		z.string().max(512),
		z
			.object({
				contentType: z.string().max(100).optional(),
				base64: z.string(),
			})
			.strict(),
	)
	.optional();

/** How many artifacts one cloud task may publish. */
export const MAX_ARTIFACTS_PER_RUN = 20;

const ArtifactCreateBody = z
	.object({
		title: z.string().trim().min(1).max(200),
		description: z.string().trim().max(1_000).optional(),
		visibility: Visibility.default("private"),
		entryPath: z.string().max(512).optional(),
		html: z.string().min(1),
		files: Files,
	})
	.strict();

const ArtifactUpdateBody = z
	.object({
		title: z.string().trim().min(1).max(200).optional(),
		description: z.string().trim().max(1_000).optional(),
		visibility: Visibility.optional(),
		entryPath: z.string().max(512).optional(),
		html: z.string().min(1),
		files: Files,
		expectedVersion: z.number().int().positive().optional(),
	})
	.strict();

const IdParams = z.object({
	id: z.string().regex(new RegExp(`^${ID_PATTERN}$`)),
});

type Grant = { a: string; v: number; t: string; u: string; e: number };

export type ArtifactRouteDependencies = {
	repository: ArtifactRepository;
	auth: OidcAuth;
	operationalStore: OperationalRepository;
	authContext: (request: FastifyRequest) => AuthContext;
	publicBaseUrl?: string;
	now: () => Date;
};

/** 20 GiB: the live version of every artifact one person owns. */
export const ARTIFACT_QUOTA_DEFAULT_BYTES = 20 * 1024 * 1024 * 1024;

/**
 * Bytes of live artifact versions one person may keep (0 turns the limit off).
 * Older versions are capped by how many are kept, not by this.
 */
export function artifactQuotaBytes(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const configured = Number(env.HITCHQUILL_ARTIFACT_QUOTA_BYTES);
	return Number.isFinite(configured) &&
		configured >= 0 &&
		env.HITCHQUILL_ARTIFACT_QUOTA_BYTES !== undefined &&
		env.HITCHQUILL_ARTIFACT_QUOTA_BYTES !== ""
		? configured
		: ARTIFACT_QUOTA_DEFAULT_BYTES;
}

/** Paths under /artifact that authorise with a view grant instead of a session. */
export function isArtifactGrantPath(url: string): boolean {
	return new RegExp(`^/artifact/${ID_PATTERN}/raw/@`).test(url);
}

/** The viewer shell redirects browsers to login instead of returning 401. */
export function isArtifactViewerPath(url: string): boolean {
	return new RegExp(`^/artifact/${ID_PATTERN}/?(?:\\?|$)`).test(url);
}

export function isArtifactApiPath(url: string): boolean {
	return /^\/v1\/artifact(?:s(?:\/[^/?]+(?:\/folder)?)?|-folders)(?:\?|$)/.test(
		url,
	);
}

export function registerArtifactRoutes(
	app: FastifyInstance,
	deps: ArtifactRouteDependencies,
): void {
	const { repository, auth, operationalStore } = deps;

	// Raw artifact responses never carry cookies, even a rotated session.
	app.addHook("onSend", async (request, reply, payload) => {
		if (/^\/artifact\/[^/]+\/raw\//.test(request.url))
			reply.removeHeader("set-cookie");
		return payload;
	});

	/** Artifacts each cloud task's pod has made. Counted in this process only
	 * (a replica restart, or another replica, starts its own count): a guard
	 * against a runaway task, not a quota; the person's storage quota and the
	 * publish rate limit still apply to every artifact. */
	const podArtifacts = new Map<string, number>();

	const baseUrl = (request: FastifyRequest) => {
		if (deps.publicBaseUrl) return deps.publicBaseUrl.replace(/\/+$/, "");
		const host = request.host;
		const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
		return `${local ? request.protocol : "https"}://${host}`;
	};
	const viewerUrl = (request: FastifyRequest, id: string) =>
		`${baseUrl(request)}/artifact/${id}`;

	const loadPolicies = async (context: AuthContext) =>
		applicablePolicies(
			(
				await operationalStore.listResources<ManagedPolicyDocument>(
					context.tenantId,
					"policy",
				)
			).map(({ version, updatedAt: _updatedAt, ...document }) => ({
				...ManagedPolicy.parse(document),
				version,
			})),
			context.teams,
		);

	const audit = async (
		request: FastifyRequest,
		context: AuthContext,
		action: string,
		artifact: ArtifactRecord,
		version?: ArtifactVersionRecord,
	) =>
		operationalStore
			.recordAudit({
				tenantId: context.tenantId,
				actorId: context.userId,
				actorRole: context.roles.includes("admin")
					? "admin"
					: context.roles.includes("operator")
						? "operator"
						: "user",
				action,
				resourceType: "artifact",
				resourceId: artifact.id,
				outcome: "allowed",
				correlationId: request.id,
				metadata: {
					visibility: artifact.visibility,
					version: version?.version ?? artifact.currentVersion,
					...(version
						? {
								sizeBytes: version.sizeBytes,
								fileCount: version.fileCount,
								sha256: version.sha256,
							}
						: {}),
				},
			})
			.catch((error) =>
				app.log.error(
					{ error: error instanceof Error ? error.message : String(error) },
					"artifact audit write failed",
				),
			);

	/** One person cannot fill the storage: the live version of each artifact counts. */
	const enforceStorageQuota = async (
		context: AuthContext,
		incomingBytes: number,
		// A new version replaces the artifact's live one, so that one stops counting.
		replacing?: string,
	) => {
		const quota = artifactQuotaBytes();
		if (quota <= 0) return;
		const used = await repository.storageUsedBy(
			context.tenantId,
			context.userId,
			replacing,
		);
		if (used + incomingBytes > quota)
			throw new StoreError(
				413,
				`artifact storage quota exceeded (${Math.round(used / 1_048_576)} MB used of ${Math.round(quota / 1_048_576)} MB); delete some artifacts first`,
			);
	};

	const canView = (context: AuthContext, artifact: ArtifactRecord) =>
		artifact.tenantId === context.tenantId &&
		(artifact.visibility === "org" || artifact.ownerId === context.userId);

	const visibleArtifact = async (context: AuthContext, id: string) => {
		const artifact = await repository.get(id);
		// Private artifacts of other users are indistinguishable from missing ones.
		if (!artifact || !canView(context, artifact))
			throw new StoreError(404, "artifact not found");
		return artifact;
	};

	const tenantArtifact = async (context: AuthContext, id: string) => {
		const artifact = await repository.get(id);
		if (!artifact || artifact.tenantId !== context.tenantId)
			throw new StoreError(404, "artifact not found");
		return artifact;
	};

	const describe = (
		request: FastifyRequest,
		artifact: ArtifactRecord,
		version?: ArtifactVersionRecord,
		// Folders are the owner's private labels: only their own views send them.
		includeFolder = false,
	) => ({
		id: artifact.id,
		url: viewerUrl(request, artifact.id),
		title: artifact.title,
		...(artifact.description ? { description: artifact.description } : {}),
		visibility: artifact.visibility,
		version: artifact.currentVersion,
		latestVersion: artifact.latestVersion,
		...(includeFolder && artifact.folder ? { folder: artifact.folder } : {}),
		owner: artifact.ownerName ?? artifact.ownerId,
		ownerId: artifact.ownerId,
		createdAt: artifact.createdAt,
		updatedAt: artifact.updatedAt,
		...(version
			? {
					entryPath: version.entryPath,
					sizeBytes: version.sizeBytes,
					fileCount: version.fileCount,
					sha256: version.sha256,
				}
			: {}),
	});

	// Reserve a publish's declared size before its body is read; release it
	// exactly once when the request ends, however it ends.
	const budget = new InflightBudget(ARTIFACT_INFLIGHT_BODY_BUDGET_BYTES);
	const reserved = new WeakMap<object, number>();
	const reserveBody = async (request: FastifyRequest, reply: FastifyReply) => {
		const size = bodyReservation(request.headers["content-length"]);
		if (!budget.reserve(size))
			return reply
				.code(503)
				.header("retry-after", "15")
				.send({ error: "too many large publishes in progress; retry shortly" });
		reserved.set(request, size);
	};
	const releaseBody = (request: FastifyRequest) => {
		const size = reserved.get(request);
		if (size === undefined) return;
		reserved.delete(request);
		budget.release(size);
	};
	app.addHook("onResponse", async (request) => releaseBody(request));
	app.addHook("onRequestAbort", async (request) => releaseBody(request));

	app.post(
		"/v1/artifacts",
		{ bodyLimit: ARTIFACT_BODY_LIMIT_BYTES, onRequest: reserveBody },
		async (request, reply) => {
			const context = deps.authContext(request);
			const body = ArtifactCreateBody.parse(request.body);
			// A cloud task's pod runs code from its repository: what it publishes
			// is its owner's alone, and a run makes only so many.
			if (context.runId) {
				body.visibility = "private";
				const made = podArtifacts.get(context.runId) ?? 0;
				if (made >= MAX_ARTIFACTS_PER_RUN)
					return reply.code(429).send({
						error: `a cloud task publishes at most ${MAX_ARTIFACTS_PER_RUN} artifacts`,
					});
				podArtifacts.set(context.runId, made + 1);
				if (podArtifacts.size > 10_000)
					podArtifacts.delete(podArtifacts.keys().next().value as string);
			}
			enforceArtifactPolicy(await loadPolicies(context), body.visibility);
			const bundle = prepareArtifactBundle(body);
			await enforceStorageQuota(context, bundle.sizeBytes);
			const { artifact, version } = await repository.create({
				tenantId: context.tenantId,
				ownerId: context.userId,
				ownerName: context.name,
				title: body.title,
				description: body.description || undefined,
				visibility: body.visibility,
				bundle,
			});
			await audit(request, context, "artifact.published", artifact, version);
			return reply.code(201).send(describe(request, artifact, version));
		},
	);

	app.put(
		"/v1/artifacts/:id",
		{ bodyLimit: ARTIFACT_BODY_LIMIT_BYTES, onRequest: reserveBody },
		async (request, reply) => {
			const context = deps.authContext(request);
			const { id } = IdParams.parse(request.params);
			const body = ArtifactUpdateBody.parse(request.body);
			const existing = await visibleArtifact(context, id);
			if (existing.ownerId !== context.userId)
				return reply
					.code(403)
					.send({ error: "only the owner can publish a new version" });
			// A pod updates what it may publish: private artifacts, kept private.
			if (
				context.runId &&
				((body.visibility !== undefined && body.visibility !== "private") ||
					existing.visibility !== "private")
			)
				return reply.code(403).send({
					error: "a cloud task can only publish private artifacts",
				});
			enforceArtifactPolicy(
				await loadPolicies(context),
				body.visibility ?? existing.visibility,
			);
			const bundle = prepareArtifactBundle(body);
			// Identical to the live version: nothing is stored, so nothing to count.
			const live = await repository.getVersion(id, existing.currentVersion);
			const identical =
				live?.sha256 === bundle.sha256 && live.entryPath === bundle.entryPath;
			if (!identical) await enforceStorageQuota(context, bundle.sizeBytes, id);
			const { artifact, version, unchanged } = await repository.publish({
				tenantId: context.tenantId,
				id,
				actorId: context.userId,
				title: body.title,
				description: body.description,
				visibility: body.visibility,
				expectedVersion: body.expectedVersion,
				bundle,
			});
			if (!unchanged)
				await audit(request, context, "artifact.updated", artifact, version);
			return reply.send({
				...describe(request, artifact, version),
				...(unchanged ? { unchanged: true } : {}),
			});
		},
	);

	// The versions the owner can go back to (older ones are pruned).
	app.get("/v1/artifacts/:id/versions", async (request, reply) => {
		const context = deps.authContext(request);
		const { id } = IdParams.parse(request.params);
		const artifact = await visibleArtifact(context, id);
		if (artifact.ownerId !== context.userId)
			return reply
				.code(403)
				.send({ error: "only the owner can see an artifact's versions" });
		const versions = await repository.listVersions(id);
		return {
			live: artifact.currentVersion,
			latest: artifact.latestVersion,
			versions: versions.map((version) => ({
				version: version.version,
				live: version.version === artifact.currentVersion,
				entryPath: version.entryPath,
				sizeBytes: version.sizeBytes,
				fileCount: version.fileCount,
				sha256: version.sha256,
				createdAt: version.createdAt,
				createdBy: version.createdBy,
			})),
		};
	});

	// Makes a kept version the live one: what everyone opens. No new version is
	// made, so going back to v4 from v7 keeps v5-v7 to go forward again.
	app.post("/v1/artifacts/:id/live", async (request, reply) => {
		const context = deps.authContext(request);
		const { id } = IdParams.parse(request.params);
		const body = z
			.object({ version: z.number().int().positive() })
			.strict()
			.parse(request.body);
		const existing = await visibleArtifact(context, id);
		if (existing.ownerId !== context.userId)
			return reply
				.code(403)
				.send({ error: "only the owner can choose the live version" });
		const result = await repository.setLiveVersion(
			context.tenantId,
			id,
			context.userId,
			body.version,
		);
		if (!result) return reply.code(404).send({ error: "artifact not found" });
		await audit(
			request,
			context,
			"artifact.live_version_changed",
			result.artifact,
			result.version,
		);
		return describe(request, result.artifact, result.version, true);
	});

	app.get("/v1/artifacts", async (request) => {
		const context = deps.authContext(request);
		const query = z
			.object({
				cursor: z.string().max(200).optional(),
				limit: z.coerce.number().int().positive().max(100).default(25),
				// "public" is the company-wide directory; the default is your own.
				scope: z.enum(["mine", "public"]).default("mine"),
			})
			.parse(request.query);
		const page =
			query.scope === "public"
				? await repository.listPublic(context.tenantId, query)
				: await repository.listByOwner(context.tenantId, context.userId, query);
		return {
			items: page.items.map((artifact) =>
				describe(request, artifact, undefined, query.scope === "mine"),
			),
			...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
		};
	});

	app.get("/v1/artifact-folders", async (request) => {
		const context = deps.authContext(request);
		return {
			folders: await repository.listFolders(context.tenantId, context.userId),
		};
	});

	app.post("/v1/artifact-folders", async (request, reply) => {
		const context = deps.authContext(request);
		const body = z
			.object({ path: z.string().min(1).max(260) })
			.parse(request.body);
		const path = normalizeFolderPath(body.path);
		await repository.createFolder(context.tenantId, context.userId, path);
		return reply.code(201).send({ path });
	});

	app.delete("/v1/artifact-folders", async (request, reply) => {
		const context = deps.authContext(request);
		const query = z
			.object({ path: z.string().min(1).max(260) })
			.parse(request.query);
		const path = normalizeFolderPath(query.path);
		const result = await repository.deleteFolder(
			context.tenantId,
			context.userId,
			path,
		);
		if (result === "missing")
			return reply.code(404).send({ error: "folder not found" });
		if (result === "not-empty")
			return reply
				.code(409)
				.send({ error: "move or delete what is inside the folder first" });
		return { path, deleted: true };
	});

	app.patch("/v1/artifacts/:id/folder", async (request, reply) => {
		const context = deps.authContext(request);
		const { id } = IdParams.parse(request.params);
		const body = z
			.object({ folder: z.string().min(1).max(260).nullable() })
			.parse(request.body);
		const folder =
			body.folder === null ? null : normalizeFolderPath(body.folder);
		const artifact = await repository.setFolder(
			context.tenantId,
			id,
			context.userId,
			folder,
		);
		if (!artifact) return reply.code(404).send({ error: "artifact not found" });
		return describe(request, artifact, undefined, true);
	});

	// Who can open an artifact, changed on its own: no new version, so the
	// content people already have links to stays as it is.
	app.patch("/v1/artifacts/:id/visibility", async (request, reply) => {
		const context = deps.authContext(request);
		const { id } = IdParams.parse(request.params);
		const body = z
			.object({ visibility: Visibility })
			.strict()
			.parse(request.body);
		const existing = await visibleArtifact(context, id);
		if (existing.ownerId !== context.userId)
			return reply
				.code(403)
				.send({ error: "only the owner can change who can open it" });
		enforceArtifactPolicy(await loadPolicies(context), body.visibility);
		const artifact = await repository.setVisibility(
			context.tenantId,
			id,
			context.userId,
			body.visibility,
		);
		if (!artifact) return reply.code(404).send({ error: "artifact not found" });
		await audit(request, context, "artifact.visibility_changed", artifact);
		return describe(request, artifact, undefined, true);
	});

	app.get("/v1/artifacts/:id", async (request) => {
		const context = deps.authContext(request);
		const { id } = IdParams.parse(request.params);
		const artifact = await visibleArtifact(context, id);
		return describe(
			request,
			artifact,
			await repository.getVersion(id, artifact.currentVersion),
		);
	});

	app.delete("/v1/artifacts/:id", async (request, reply) => {
		const context = deps.authContext(request);
		const { id } = IdParams.parse(request.params);
		// Admins may take down any artifact in their tenant (moderation), private
		// ones included; everyone else only sees what they may view.
		const artifact = context.roles.includes("admin")
			? await tenantArtifact(context, id)
			: await visibleArtifact(context, id);
		if (artifact.ownerId !== context.userId && !context.roles.includes("admin"))
			return reply.code(403).send({ error: "only the owner can delete" });
		await repository.delete(id);
		await audit(request, context, "artifact.deleted", artifact);
		return { id, deleted: true };
	});

	const grantFor = (context: AuthContext, artifact: ArtifactRecord) =>
		auth.sealValue(
			{
				a: artifact.id,
				v: artifact.currentVersion,
				t: context.tenantId,
				u: context.userId,
				e: deps.now().getTime() + GRANT_TTL_MS,
			} satisfies Grant,
			GRANT_PURPOSE,
		);

	app.get("/artifact/:id", async (request, reply) => {
		const context = deps.authContext(request);
		const { id } = IdParams.parse(request.params);
		const artifact = await repository.get(id);
		if (!artifact || !canView(context, artifact))
			return reply
				.code(404)
				.header("cache-control", "no-store")
				.type("text/html; charset=utf-8")
				.send(notFoundPage());
		const version = await repository.getVersion(id, artifact.currentVersion);
		if (!version) throw new StoreError(404, "artifact version not found");
		const nonce = randomBytes(16).toString("base64");
		const grant = grantFor(context, artifact);
		const pdfPath = await inlinePdfPath(
			repository,
			id,
			version.entryPath,
			artifact.currentVersion,
		);
		const rawUrl = `/artifact/${id}/raw/@${grant}/${encodePath(pdfPath ?? version.entryPath)}`;
		return reply
			.header("cache-control", "private, no-store")
			.header(
				"content-security-policy",
				`default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src 'self' data:; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
			)
			.header("x-content-type-options", "nosniff")
			.header("referrer-policy", "same-origin")
			.type("text/html; charset=utf-8")
			.send(
				viewerPage({
					artifact,
					rawUrl,
					nonce,
					pdf: pdfPath !== undefined,
				}),
			);
	});

	const serveRaw = async (
		reply: FastifyReply,
		artifactId: string,
		version: number,
		path: string,
		immutable: boolean,
		forceDownload = false,
		rangeHeader?: string,
		ifRange?: string,
	) => {
		const meta = await repository.statFile(artifactId, version, path);
		if (!meta)
			return reply
				.code(404)
				.header("content-security-policy", ARTIFACT_RAW_CSP)
				.header("x-content-type-options", "nosniff")
				.type("text/plain; charset=utf-8")
				.send("Not found");
		const etag = `"${meta.sha256}"`;
		// A range for a stale copy (If-Range names another version) is ignored.
		const range =
			ifRange === undefined || ifRange === etag
				? parseByteRange(rangeHeader, meta.sizeBytes)
				: undefined;
		if (range === "invalid")
			return reply
				.code(416)
				.header("content-range", `bytes */${meta.sizeBytes}`)
				.header("x-content-type-options", "nosniff")
				.send();
		const file = await repository.openFile(artifactId, version, path, range);
		if (!file) return reply.code(404).send("Not found");
		const inline = servesInline(path) && !forceDownload;
		const isPdf = file.contentType.startsWith("application/pdf");
		return (
			reply
				.code(range ? 206 : 200)
				.header(
					"content-security-policy",
					isPdf ? ARTIFACT_PDF_CSP : ARTIFACT_RAW_CSP,
				)
				// Everything the browser should not display is saved, never rendered.
				.header(
					"content-disposition",
					inline
						? "inline"
						: `attachment; filename*=UTF-8''${encodeURIComponent(path.split("/").pop() ?? "file")}`,
				)
				.header("x-content-type-options", "nosniff")
				.header("referrer-policy", "no-referrer")
				.header(
					"permissions-policy",
					"camera=(), microphone=(), geolocation=(), usb=(), payment=()",
				)
				.header(
					"cache-control",
					immutable ? "private, max-age=3600, immutable" : "private, no-cache",
				)
				.header("etag", etag)
				.header("accept-ranges", "bytes")
				.header(
					"content-range",
					range
						? `bytes ${file.start}-${file.end}/${file.sizeBytes}`
						: undefined,
				)
				.header("content-length", file.end - file.start + 1)
				.type(file.contentType)
				.send(file.body)
		);
	};

	app.get("/artifact/:id/raw/*", async (request, reply) => {
		const { id } = IdParams.parse(request.params);
		const rest = (request.params as { "*": string })["*"] ?? "";
		if (rest.startsWith("@")) {
			const slash = rest.indexOf("/");
			const sealed = rest.slice(1, slash < 0 ? undefined : slash);
			const path = safeDecodePath(slash < 0 ? "" : rest.slice(slash + 1));
			let grant: Grant;
			try {
				grant = auth.openValue<Grant>(sealed, GRANT_PURPOSE);
			} catch {
				return reply.code(403).send({ error: "artifact grant invalid" });
			}
			if (grant.a !== id || grant.e <= deps.now().getTime())
				return reply.code(403).send({ error: "artifact grant expired" });
			const artifact = await repository.get(id);
			if (
				!artifact ||
				!canView(
					{
						tenantId: grant.t,
						userId: grant.u,
						roles: ["user"],
						edition: "developer",
						teams: [],
						via: "bearer",
					},
					artifact,
				)
			)
				return reply.code(404).send({ error: "artifact not found" });
			const version = await repository.getVersion(id, grant.v);
			if (!version) return reply.code(404).send({ error: "version not found" });
			return serveRaw(
				reply,
				id,
				grant.v,
				path || version.entryPath,
				true,
				(request.query as { download?: string }).download !== undefined,
				single(request.headers.range),
				single(request.headers["if-range"]),
			);
		}
		const context = deps.authContext(request);
		const artifact = await visibleArtifact(context, id);
		const requested = z.coerce
			.number()
			.int()
			.positive()
			.optional()
			.parse((request.query as { version?: string }).version);
		const versionNumber = requested ?? artifact.currentVersion;
		const version = await repository.getVersion(id, versionNumber);
		if (!version) throw new StoreError(404, "artifact version not found");
		return serveRaw(
			reply,
			id,
			versionNumber,
			safeDecodePath(rest) || version.entryPath,
			false,
			false,
			single(request.headers.range),
			single(request.headers["if-range"]),
		);
	});
}

/** Fastify has already URL-decoded wildcard params; only validate them. */
function safeDecodePath(value: string): string {
	if (!value) return "";
	assertArtifactPath(value);
	return value;
}

/**
 * An uploaded PDF is wrapped in a page that names the PDF in a meta tag. The
 * viewer shows that PDF directly, unsandboxed (the browser's viewer refuses a
 * sandbox), but only when the named file is a PDF in this very version, so the
 * marker can never unsandbox anything else.
 */
async function inlinePdfPath(
	repository: {
		getFile: (
			id: string,
			v: number,
			p: string,
		) => Promise<
			{ content: Uint8Array; contentType: string } | undefined | null
		>;
	},
	id: string,
	entryPath: string,
	version: number,
): Promise<string | undefined> {
	const entry = await repository.getFile(id, version, entryPath);
	if (!entry) return undefined;
	const head = Buffer.from(entry.content.subarray(0, 4096)).toString("utf8");
	const match = /<meta name="hitchquill-inline-pdf" content="([^"]+)">/.exec(
		head,
	);
	if (!match?.[1]) return undefined;
	const path = match[1];
	try {
		assertArtifactPath(path);
	} catch {
		return undefined;
	}
	const file = await repository.getFile(id, version, path);
	return file?.contentType.startsWith("application/pdf") ? path : undefined;
}

function encodePath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

const VIEWER_STYLES = `
:root{--bg:#f7f7f8;--surface:#fff;--text:#1a1a1e;--muted:#5f6068;--border:#e2e2e6;--accent:#2457d6;--accent-text:#fff;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#111114;--surface:#1b1b1f;--text:#ececf0;--muted:#a0a0aa;--border:#2c2c33;--accent:#6b93ff;--accent-text:#0b0b0d}}
*{box-sizing:border-box}html,body{margin:0;height:100%}
body{display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}
header{display:flex;align-items:center;gap:12px;padding:8px 16px;background:var(--surface);border-bottom:1px solid var(--border);min-height:52px;flex-wrap:wrap}
.meta{min-width:0;flex:1}
h1{font-size:15px;font-weight:600;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sub{color:var(--muted);font-size:12px;display:flex;gap:6px;flex-wrap:wrap}
.badge{border:1px solid var(--border);border-radius:999px;padding:0 6px}
.actions{display:flex;gap:8px}
a.button,button{font:inherit;font-size:13px;padding:5px 12px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);text-decoration:none;cursor:pointer}
button.primary{background:var(--accent);color:var(--accent-text);border-color:var(--accent)}
a.button:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
iframe{flex:1;width:100%;border:0;background:#fff}
`;

function viewerPage(input: {
	artifact: ArtifactRecord;
	rawUrl: string;
	nonce: string;
	pdf?: boolean;
}): string {
	const { artifact } = input;
	const title = escapeHtml(artifact.title);
	const owner = escapeHtml(artifact.ownerName ?? artifact.ownerId);
	const updated = escapeHtml(artifact.updatedAt);
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · HitchQuill Artifact</title>
${artifact.description ? `<meta name="description" content="${escapeHtml(artifact.description)}">` : ""}
<style>${VIEWER_STYLES}</style></head>
<body>
<header>
<div class="meta"><h1 title="${title}">${title}</h1>
<div class="sub"><span>${owner}</span><span aria-hidden="true">·</span><span class="badge">v${artifact.currentVersion}</span><span class="badge">${artifact.visibility === "org" ? "Organization" : "Private"}</span><span aria-hidden="true">·</span><span>Updated <time datetime="${updated}">${updated.replace("T", " ").slice(0, 16)} UTC</time></span></div></div>
</header>
<iframe src="${escapeHtml(input.rawUrl)}"${input.pdf ? "" : ` sandbox="${ARTIFACT_IFRAME_SANDBOX}"`} referrerpolicy="no-referrer" allow="clipboard-write; fullscreen" title="${title}"></iframe>
<script nonce="${input.nonce}">
(function(){var t=document.querySelector("time");if(t){var d=new Date(t.getAttribute("datetime"));if(!isNaN(d))t.textContent=d.toLocaleString();}})();
(function(){var f=document.querySelector("iframe");if(!f)return;var base=f.getAttribute("src");
function go(){var u=new URL(base,location.href);u.hash=location.hash;if(f.getAttribute("src")!==u.pathname+u.search+u.hash)f.setAttribute("src",u.pathname+u.search+u.hash);}
if(location.hash)go();addEventListener("hashchange",go);})();
</script>
</body></html>`;
}

function notFoundPage(): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Artifact not found</title><style>${VIEWER_STYLES}</style></head><body><main style="margin:auto;text-align:center;padding:16px"><h1>Artifact not found</h1><p class="sub" style="justify-content:center">It may have been deleted, or it is private to its owner.</p></main></body></html>`;
}

function single(value: string | string[] | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** A fixed pool of bytes that concurrent publishes reserve from. */
export class InflightBudget {
	private used = 0;
	constructor(private readonly capacity: number) {}
	reserve(bytes: number): boolean {
		if (this.used + bytes > this.capacity) return false;
		this.used += bytes;
		return true;
	}
	release(bytes: number): void {
		this.used = Math.max(0, this.used - bytes);
	}
	get inUse(): number {
		return this.used;
	}
}

/** The declared body size, or the whole body limit when it is not declared. */
export function bodyReservation(header: string | string[] | undefined): number {
	const declared = Number(single(header));
	return Number.isFinite(declared) && declared > 0
		? Math.min(declared, ARTIFACT_BODY_LIMIT_BYTES)
		: ARTIFACT_BODY_LIMIT_BYTES;
}
