import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	sign,
} from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { prepareArtifactBundle } from "./artifact-store.js";
import {
	ARTIFACT_BODY_LIMIT_BYTES,
	ARTIFACT_INFLIGHT_BODY_BUDGET_BYTES,
	ARTIFACT_RAW_CSP,
	bodyReservation,
	InflightBudget,
	MAX_ARTIFACTS_PER_RUN,
} from "./artifacts.js";
import { OidcAuth } from "./auth.js";
import { InMemoryOperationalRepository } from "./operational-store.js";

const ISSUER = "https://identity.example.test";
const COOKIE_KEY = Buffer.alloc(32, 9).toString("base64");
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const authOptions = {
	issuer: ISSUER,
	audience: "hitchquill-control-plane",
	tenantId: "tenant-1",
	clientId: "client-1",
	redirectUri: "https://hitchquill.example.test/auth/callback",
	cookieKey: COOKIE_KEY,
	fetch: (async (input: string | URL | Request) =>
		String(input).endsWith("openid-configuration")
			? new Response(
					JSON.stringify({
						issuer: ISSUER,
						authorization_endpoint: `${ISSUER}/authorize`,
						token_endpoint: `${ISSUER}/token`,
						jwks_uri: `${ISSUER}/keys`,
					}),
				)
			: new Response(
					JSON.stringify({
						keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
					}),
				)) as typeof fetch,
};

function claims(sub: string, extra: Record<string, unknown> = {}) {
	return {
		iss: ISSUER,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 300,
		sub,
		tid: "tenant-1",
		preferred_username: `${sub}@example.test`,
		...extra,
	};
}

function bearer(sub: string, extra: Record<string, unknown> = {}): string {
	const encoded = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded(claims(sub, extra));
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return `Bearer ${header}.${payload}.${signature}`;
}

/** Builds a browser session cookie exactly as /auth/callback would. */
function sessionCookie(
	sub: string,
	extra: Record<string, unknown> = {},
): string {
	const sealer = new OidcAuth(authOptions);
	const session = sealer.sealValue(
		{
			claims: claims(sub, extra),
			csrf: "csrf",
			sessionId: "session-1",
			issuedAt: Date.now(),
			expiresAt: Date.now() + 60 * 60_000,
		},
		"session",
	);
	return `__Host-hitchquill-session=${encodeURIComponent(session)}`;
}

let app: FastifyInstance;
let operational: InMemoryOperationalRepository;
beforeEach(() => {
	operational = new InMemoryOperationalRepository();
	app = createApp({
		authOptions,
		operationalRepository: operational,
		publicBaseUrl: "https://hitchquill.example.test",
	});
});
afterEach(async () => app.close());

const page =
	"<!doctype html><title>Hi</title><link rel=stylesheet href=style.css><h1>Hello</h1>";

async function publish(
	user = "alice",
	body: Record<string, unknown> = {},
): Promise<{
	id: string;
	url: string;
	version: number;
	visibility: string;
}> {
	const response = await app.inject({
		method: "POST",
		url: "/v1/artifacts",
		headers: { authorization: bearer(user) },
		payload: {
			title: "Release notes",
			html: page,
			files: {
				"style.css": {
					contentType: "text/css",
					base64: Buffer.from("h1{color:red}").toString("base64"),
				},
			},
			...body,
		},
	});
	expect(response.statusCode, response.body).toBe(201);
	return response.json();
}

describe("HitchQuill Artifacts", () => {
	it("creates an artifact and republishes to the same id", async () => {
		const created = await publish();
		expect(created).toMatchObject({
			version: 1,
			visibility: "private",
			url: `https://hitchquill.example.test/artifact/${created.id}`,
		});
		expect(created.id).toMatch(/^[A-Za-z0-9_-]{12}$/);
		const updated = await app.inject({
			method: "PUT",
			url: `/v1/artifacts/${created.id}`,
			headers: { authorization: bearer("alice") },
			payload: { html: "<h1>v2</h1>", visibility: "org", expectedVersion: 1 },
		});
		expect(updated.statusCode, updated.body).toBe(200);
		expect(updated.json()).toMatchObject({
			id: created.id,
			url: created.url,
			version: 2,
			visibility: "org",
			title: "Release notes",
			owner: "alice@example.test",
		});
		const conflict = await app.inject({
			method: "PUT",
			url: `/v1/artifacts/${created.id}`,
			headers: { authorization: bearer("alice") },
			payload: { html: "<h1>v3</h1>", expectedVersion: 1 },
		});
		expect(conflict.statusCode).toBe(409);
		const listed = await app.inject({
			method: "GET",
			url: "/v1/artifacts",
			headers: { authorization: bearer("alice") },
		});
		expect(listed.json().items).toHaveLength(1);
		expect(listed.json().items[0]).toMatchObject({
			id: created.id,
			version: 2,
		});
		const audit = (await operational.listAudit("tenant-1")).filter(
			(record) => record.resourceType === "artifact",
		);
		expect(audit.map((record) => record.action).sort()).toEqual([
			"artifact.published",
			"artifact.updated",
		]);
	});

	it("enforces owner-only updates and private/org visibility", async () => {
		const privateArtifact = await publish("alice");
		const orgArtifact = await publish("alice", { visibility: "org" });
		const bob = { authorization: bearer("bob") };
		expect(
			(
				await app.inject({
					method: "GET",
					url: `/v1/artifacts/${privateArtifact.id}`,
					headers: bob,
				})
			).statusCode,
		).toBe(404);
		expect(
			(
				await app.inject({
					method: "GET",
					url: `/artifact/${privateArtifact.id}/raw/index.html`,
					headers: bob,
				})
			).statusCode,
		).toBe(404);
		expect(
			(
				await app.inject({
					method: "GET",
					url: `/v1/artifacts/${orgArtifact.id}`,
					headers: bob,
				})
			).statusCode,
		).toBe(200);
		const takeover = await app.inject({
			method: "PUT",
			url: `/v1/artifacts/${orgArtifact.id}`,
			headers: bob,
			payload: { html: "<h1>mine</h1>" },
		});
		expect(takeover.statusCode).toBe(403);
		const otherTenant = await app.inject({
			method: "GET",
			url: `/v1/artifacts/${orgArtifact.id}`,
			headers: { authorization: bearer("eve", { tid: "tenant-2" }) },
		});
		expect(otherTenant.statusCode).toBe(401);
		const deniedDelete = await app.inject({
			method: "DELETE",
			url: `/v1/artifacts/${orgArtifact.id}`,
			headers: bob,
		});
		expect(deniedDelete.statusCode).toBe(403);
		const unauthenticated = await app.inject({
			method: "GET",
			url: `/v1/artifacts/${orgArtifact.id}`,
		});
		expect(unauthenticated.statusCode).toBe(401);
	});

	it("hands the page's #section to the framed artifact", async () => {
		const created = await publish("alice", { visibility: "org" });
		const viewer = await app.inject({
			method: "GET",
			url: `/artifact/${created.id}`,
			headers: { cookie: sessionCookie("bob") },
		});
		const script =
			[...viewer.body.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
				.map((match) => match[1])
				.find((text) => text?.includes("hashchange")) ?? "";
		expect(script).not.toBe("");
		const rawSrc = (
			viewer.body.match(/<iframe[^>]*\ssrc="([^"]+)"/)?.[1] ?? ""
		).replaceAll("&amp;", "&");
		const attributes = new Map<string, string>([["src", rawSrc]]);
		const frame = {
			getAttribute: (name: string) => attributes.get(name) ?? null,
			setAttribute: (name: string, value: string) => {
				attributes.set(name, value);
			},
		};
		const listeners = new Map<string, () => void>();
		const location = {
			hash: "#audience",
			href: "https://host.test/artifact/x",
		};
		const run = (text: string) =>
			new Function("document", "location", "addEventListener", "URL", text)(
				{
					querySelector: (selector: string) =>
						selector === "iframe" ? frame : null,
				},
				location,
				(name: string, listener: () => void) => listeners.set(name, listener),
				URL,
			);
		run(script);
		expect(attributes.get("src")).toBe(`${rawSrc}#audience`);
		// Moving to another section updates the frame; clearing it removes the hash.
		location.hash = "#budget";
		listeners.get("hashchange")?.();
		expect(attributes.get("src")).toBe(`${rawSrc}#budget`);
		location.hash = "";
		listeners.get("hashchange")?.();
		expect(attributes.get("src")).toBe(rawSrc);
		// A hash cannot break out of the address it is appended to.
		location.hash = '#a"><script>x</script>';
		listeners.get("hashchange")?.();
		expect(attributes.get("src")?.startsWith(`${rawSrc}#a`)).toBe(true);
		expect(attributes.get("src")).not.toContain('"');
		expect(attributes.get("src")).not.toContain("<");
	});

	it("redirects unauthenticated viewers to login and renders a sandboxed shell", async () => {
		const created = await publish("alice", { visibility: "org" });
		const anonymous = await app.inject({
			method: "GET",
			url: `/artifact/${created.id}`,
		});
		expect(anonymous.statusCode).toBe(302);
		expect(anonymous.headers.location).toBe(
			`/auth/login?returnTo=${encodeURIComponent(`/artifact/${created.id}`)}`,
		);
		const viewer = await app.inject({
			method: "GET",
			url: `/artifact/${created.id}`,
			headers: { cookie: sessionCookie("bob") },
		});
		expect(viewer.statusCode, viewer.body).toBe(200);
		expect(viewer.headers["content-type"]).toContain("text/html");
		expect(viewer.headers["content-security-policy"]).toContain(
			"frame-ancestors 'none'",
		);
		const iframe = viewer.body.match(/<iframe[^>]*>/)?.[0] ?? "";
		expect(iframe).toContain(
			'sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-downloads"',
		);
		expect(iframe).not.toContain("allow-same-origin");
		expect(viewer.body).toContain("Release notes");
		expect(viewer.body).toContain("alice@example.test");
		// The same page unframed under a second URL added nothing to look at.
		expect(viewer.body).not.toContain("Open raw");
		// The address bar already holds the link, so the page has no copy button.
		expect(viewer.body).not.toContain("Copy link");
		// The raw iframe URL carries a short-lived view grant so supporting files
		// load even though the sandboxed (opaque-origin) frame sends no cookies.
		const src = iframe.match(/src="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
		expect(src).toMatch(new RegExp(`^/artifact/${created.id}/raw/@`));
		const entry = await app.inject({ method: "GET", url: src as string });
		expect(entry.statusCode).toBe(200);
		expect(entry.body).toBe(page);
		const css = await app.inject({
			method: "GET",
			url: (src as string).replace(/index\.html$/, "style.css"),
		});
		expect(css.statusCode).toBe(200);
		expect(css.headers["content-type"]).toContain("text/css");
		expect(css.headers["set-cookie"]).toBeUndefined();
		const forged = await app.inject({
			method: "GET",
			url: `/artifact/${created.id}/raw/@v1.forged.grant.value/index.html`,
		});
		expect(forged.statusCode).toBe(403);
		const privateArtifact = await publish("alice");
		const hidden = await app.inject({
			method: "GET",
			url: `/artifact/${privateArtifact.id}`,
			headers: { cookie: sessionCookie("bob") },
		});
		expect(hidden.statusCode).toBe(404);
		expect(hidden.body).not.toContain("Release notes");
	});

	it("shares a fixed in-flight budget between large publishes", () => {
		const budget = new InflightBudget(ARTIFACT_INFLIGHT_BODY_BUDGET_BYTES);
		const big = bodyReservation(String(ARTIFACT_BODY_LIMIT_BYTES));
		expect(bodyReservation(undefined)).toBe(ARTIFACT_BODY_LIMIT_BYTES);
		expect(bodyReservation("999999999999")).toBe(ARTIFACT_BODY_LIMIT_BYTES);
		expect(bodyReservation("1000")).toBe(1000);
		expect(budget.reserve(big)).toBe(true);
		expect(budget.reserve(big)).toBe(true);
		// 700 MiB holds two 350 MiB bodies, not three.
		expect(budget.reserve(big)).toBe(false);
		budget.release(big);
		expect(budget.reserve(1000)).toBe(true);
		expect(budget.reserve(big)).toBe(false);
		budget.release(1000);
		expect(budget.reserve(big)).toBe(true);
		budget.release(big);
		budget.release(big);
		expect(budget.inUse).toBe(0);
	});

	it("answers byte ranges so a video can play and seek", async () => {
		const video = Buffer.from("0123456789".repeat(10));
		const created = (
			await app.inject({
				method: "POST",
				url: "/v1/artifacts",
				headers: { authorization: bearer("alice") },
				payload: {
					title: "Clip",
					html: '<video src="clip.mp4"></video>',
					files: { "clip.mp4": { base64: video.toString("base64") } },
				},
			})
		).json() as { id: string };
		const get = (range?: string, extra: Record<string, string> = {}) =>
			app.inject({
				method: "GET",
				url: `/artifact/${created.id}/raw/clip.mp4`,
				headers: {
					authorization: bearer("alice"),
					...(range ? { range } : {}),
					...extra,
				},
			});
		const whole = await get();
		expect(whole.statusCode).toBe(200);
		expect(whole.headers["accept-ranges"]).toBe("bytes");
		const part = await get("bytes=10-19");
		expect(part.statusCode).toBe(206);
		expect(part.headers["content-range"]).toBe("bytes 10-19/100");
		expect(part.headers["content-length"]).toBe("10");
		expect(part.rawPayload.equals(video.subarray(10, 20))).toBe(true);
		const open = await get("bytes=90-");
		expect(open.headers["content-range"]).toBe("bytes 90-99/100");
		const suffix = await get("bytes=-5");
		expect(suffix.rawPayload.equals(video.subarray(95))).toBe(true);
		const clamped = await get("bytes=95-500");
		expect(clamped.headers["content-range"]).toBe("bytes 95-99/100");
		const beyond = await get("bytes=100-");
		expect(beyond.statusCode).toBe(416);
		expect(beyond.headers["content-range"]).toBe("bytes */100");
		const stale = await get("bytes=0-4", { "if-range": '"other"' });
		expect(stale.statusCode).toBe(200);
		expect(stale.rawPayload.length).toBe(100);
	});

	it("serves raw content with a CSP sandbox, nosniff and no cookies", async () => {
		const created = await publish();
		const raw = await app.inject({
			method: "GET",
			url: `/artifact/${created.id}/raw/index.html`,
			headers: { authorization: bearer("alice") },
		});
		expect(raw.statusCode).toBe(200);
		expect(raw.body).toBe(page);
		const csp = String(raw.headers["content-security-policy"]);
		expect(csp).toBe(ARTIFACT_RAW_CSP);
		expect(csp.startsWith("sandbox allow-scripts")).toBe(true);
		expect(csp).not.toContain("allow-same-origin");
		expect(csp).toContain("connect-src 'none'");
		expect(raw.headers["x-content-type-options"]).toBe("nosniff");
		expect(raw.headers["referrer-policy"]).toBe("no-referrer");
		expect(raw.headers["set-cookie"]).toBeUndefined();
		const traversal = await app.inject({
			method: "GET",
			url: `/artifact/${created.id}/raw/..%2F..%2Fetc%2Fpasswd`,
			headers: { authorization: bearer("alice") },
		});
		expect(traversal.statusCode).toBe(400);
		const missing = await app.inject({
			method: "GET",
			url: `/artifact/${created.id}/raw/nope.js`,
			headers: { authorization: bearer("alice") },
		});
		expect(missing.statusCode).toBe(404);
	});

	it("accepts any document as a download, shows PDFs unsandboxed, and refuses programs", async () => {
		const bytes = Buffer.from("PK-fake-office-bytes").toString("base64");
		const created = await app.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: { authorization: bearer("alice") },
			payload: {
				title: "deck",
				html: "<p>deck</p>",
				files: {
					"files/Q3-review.pptx": { base64: bytes },
					"files/model.xlsx": { base64: bytes },
					"files/notes.key": { base64: bytes },
					"files/preview.pdf": {
						base64: Buffer.from("%PDF-1.4").toString("base64"),
					},
					"files/odd.weirdext": { base64: bytes },
				},
			},
		});
		expect(created.statusCode).toBe(201);
		const id = created.json().id;
		const get = (path: string) =>
			app.inject({
				method: "GET",
				url: `/artifact/${id}/raw/${path}`,
				headers: { authorization: bearer("alice") },
			});
		// Office files and unknown types are saved, never rendered.
		const deck = await get("files/Q3-review.pptx");
		expect(deck.statusCode).toBe(200);
		expect(deck.headers["content-type"]).toContain(
			"presentationml.presentation",
		);
		expect(String(deck.headers["content-disposition"])).toMatch(
			/^attachment; filename\*=UTF-8''Q3-review\.pptx$/,
		);
		expect(deck.headers["x-content-type-options"]).toBe("nosniff");
		const odd = await get("files/odd.weirdext");
		expect(odd.headers["content-type"]).toContain("application/octet-stream");
		expect(String(odd.headers["content-disposition"])).toContain("attachment");
		// HTML stays inline inside the sandbox; a PDF is shown by the browser's viewer.
		expect(
			String((await get("index.html")).headers["content-disposition"]),
		).toBe("inline");
		const pdf = await get("files/preview.pdf");
		expect(pdf.headers["content-disposition"]).toBe("inline");
		expect(String(pdf.headers["content-security-policy"])).not.toContain(
			"sandbox",
		);
		expect(String(pdf.headers["content-security-policy"])).toContain(
			"frame-ancestors 'self'",
		);
		// Programs and installers are never distributed.
		for (const name of ["setup.exe", "run.sh.ps1", "tool.dmg", "x.msi"]) {
			const refused = await app.inject({
				method: "POST",
				url: "/v1/artifacts",
				headers: { authorization: bearer("alice") },
				payload: {
					title: "no",
					html: "<p>x</p>",
					files: { [`files/${name}`]: { base64: "eA==" } },
				},
			});
			expect(refused.statusCode, name).toBe(415);
		}
	});

	it("lists company-wide artifacts for everyone, and only your own otherwise", async () => {
		const shared = await publish("alice", {
			title: "Shared",
			visibility: "org",
		});
		await publish("alice", { title: "Private", visibility: "private" });
		const directory = await app.inject({
			method: "GET",
			url: "/v1/artifacts?scope=public",
			headers: { authorization: bearer("bob") },
		});
		expect(directory.statusCode).toBe(200);
		expect(
			directory.json().items.map((item: { id: string }) => item.id),
		).toEqual([shared.id]);
		const mine = await app.inject({
			method: "GET",
			url: "/v1/artifacts",
			headers: { authorization: bearer("bob") },
		});
		expect(mine.json().items).toHaveLength(0);
	});

	it("lets the owner make an artifact public or private again without a new version", async () => {
		const mine = await publish("alice", { title: "Benchmark" });
		const directory = async () =>
			(
				await app.inject({
					method: "GET",
					url: "/v1/artifacts?scope=public",
					headers: { authorization: bearer("bob") },
				})
			)
				.json()
				.items.map((item: { id: string }) => item.id);
		expect(await directory()).toEqual([]);
		// Only the owner can change it; someone else cannot even tell it exists.
		const other = await app.inject({
			method: "PATCH",
			url: `/v1/artifacts/${mine.id}/visibility`,
			headers: { authorization: bearer("bob") },
			payload: { visibility: "org" },
		});
		expect(other.statusCode).toBe(404);
		const made = await app.inject({
			method: "PATCH",
			url: `/v1/artifacts/${mine.id}/visibility`,
			headers: { authorization: bearer("alice") },
			payload: { visibility: "org" },
		});
		expect(made.statusCode).toBe(200);
		expect(made.json().visibility).toBe("org");
		expect(made.json().version).toBe(mine.version);
		expect(await directory()).toEqual([mine.id]);
		const bad = await app.inject({
			method: "PATCH",
			url: `/v1/artifacts/${mine.id}/visibility`,
			headers: { authorization: bearer("alice") },
			payload: { visibility: "everyone" },
		});
		expect(bad.statusCode).toBe(400);
		const back = await app.inject({
			method: "PATCH",
			url: `/v1/artifacts/${mine.id}/visibility`,
			headers: { authorization: bearer("alice") },
			payload: { visibility: "private" },
		});
		expect(back.json().visibility).toBe("private");
		expect(await directory()).toEqual([]);
	});

	it("lets you organize your own artifacts in folders nobody else sees", async () => {
		const mine = await publish("alice", { title: "Plan" });
		const create = await app.inject({
			method: "POST",
			url: "/v1/artifact-folders",
			headers: { authorization: bearer("alice") },
			payload: { path: " Campaigns / Q4 " },
		});
		expect(create.statusCode).toBe(201);
		expect(create.json().path).toBe("Campaigns/Q4");
		const folders = await app.inject({
			method: "GET",
			url: "/v1/artifact-folders",
			headers: { authorization: bearer("alice") },
		});
		// Creating Q4 also creates the folder above it.
		expect(folders.json().folders).toEqual(["Campaigns", "Campaigns/Q4"]);
		const moved = await app.inject({
			method: "PATCH",
			url: `/v1/artifacts/${mine.id}/folder`,
			headers: { authorization: bearer("alice") },
			payload: { folder: "Campaigns/Q4" },
		});
		expect(moved.statusCode).toBe(200);
		expect(moved.json().folder).toBe("Campaigns/Q4");
		const listed = await app.inject({
			method: "GET",
			url: "/v1/artifacts",
			headers: { authorization: bearer("alice") },
		});
		expect(listed.json().items[0].folder).toBe("Campaigns/Q4");
		// Someone else cannot file it, see the folder, or learn it exists.
		const other = await app.inject({
			method: "PATCH",
			url: `/v1/artifacts/${mine.id}/folder`,
			headers: { authorization: bearer("bob") },
			payload: { folder: null },
		});
		expect(other.statusCode).toBe(404);
		const bobFolders = await app.inject({
			method: "GET",
			url: "/v1/artifact-folders",
			headers: { authorization: bearer("bob") },
		});
		expect(bobFolders.json().folders).toEqual([]);
		// A folder with something in it (or below it) cannot be deleted.
		const busy = await app.inject({
			method: "DELETE",
			url: "/v1/artifact-folders?path=Campaigns",
			headers: { authorization: bearer("alice") },
		});
		expect(busy.statusCode).toBe(409);
		const missing = await app.inject({
			method: "PATCH",
			url: `/v1/artifacts/${mine.id}/folder`,
			headers: { authorization: bearer("alice") },
			payload: { folder: "Nope" },
		});
		expect(missing.statusCode).toBe(400);
		await app.inject({
			method: "PATCH",
			url: `/v1/artifacts/${mine.id}/folder`,
			headers: { authorization: bearer("alice") },
			payload: { folder: null },
		});
		for (const path of ["Campaigns/Q4", "Campaigns"]) {
			const gone = await app.inject({
				method: "DELETE",
				url: `/v1/artifact-folders?path=${encodeURIComponent(path)}`,
				headers: { authorization: bearer("alice") },
			});
			expect(gone.statusCode, path).toBe(200);
		}
		const bad = await app.inject({
			method: "POST",
			url: "/v1/artifact-folders",
			headers: { authorization: bearer("alice") },
			payload: { path: "a/../b" },
		});
		expect(bad.statusCode).toBe(400);
		// The public directory never carries anyone's folder.
		await publish("alice", { title: "Shared", visibility: "org" });
		const directory = await app.inject({
			method: "GET",
			url: "/v1/artifacts?scope=public",
			headers: { authorization: bearer("bob") },
		});
		expect(JSON.stringify(directory.json())).not.toContain("folder");
	});

	it("enforces size, file-count and content-type limits", async () => {
		const huge = Buffer.alloc(256 * 1024 * 1024 + 1).toString("base64");
		const tooBig = await app.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: { authorization: bearer("alice") },
			payload: {
				title: "big",
				html: "<p>x</p>",
				files: { "big.png": { base64: huge } },
			},
		});
		expect(tooBig.statusCode).toBe(413);
		const files = Object.fromEntries(
			Array.from({ length: 255 }, (_, index) => [
				`f${index}.txt`,
				{ base64: "eA==" },
			]),
		);
		const tooMany = await app.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: { authorization: bearer("alice") },
			payload: { title: "many", html: "<p>x</p>", files },
		});
		expect(tooMany.statusCode).toBe(413);
		const badType = await app.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: { authorization: bearer("alice") },
			payload: {
				title: "exe",
				html: "<p>x</p>",
				files: { "run.exe": { base64: "eA==" } },
			},
		});
		expect(badType.statusCode).toBe(415);
		const spoofedType = await app.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: { authorization: bearer("alice") },
			payload: {
				title: "spoof",
				html: "<p>x</p>",
				files: { "image.png": { contentType: "text/html", base64: "eA==" } },
			},
		});
		expect(spoofedType.statusCode).toBe(415);
		expect(() =>
			prepareArtifactBundle({
				html: "<p>x</p>",
				files: { "../escape.css": { base64: "eA==" } },
			}),
		).toThrow(/invalid artifact file path/);
	});

	it("honours managed policy toggles", async () => {
		await operational.putResource(
			"tenant-1",
			"policy",
			"*",
			{
				teamId: "*",
				maxTaskTokens: 1000,
				retentionDays: 0,
				artifactMaxVisibility: "private",
			},
			"admin",
		);
		const denied = await app.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: { authorization: bearer("alice") },
			payload: { title: "org", html: "<p>x</p>", visibility: "org" },
		});
		expect(denied.statusCode).toBe(403);
		expect(denied.json()).toMatchObject({ capability: "artifact visibility" });
		await publish("alice", { visibility: "private" });
	});

	it("deletes artifacts and purges served content", async () => {
		const created = await publish();
		const deleted = await app.inject({
			method: "DELETE",
			url: `/v1/artifacts/${created.id}`,
			headers: { authorization: bearer("alice") },
		});
		expect(deleted.statusCode).toBe(200);
		expect(deleted.json()).toEqual({ id: created.id, deleted: true });
		for (const url of [
			`/v1/artifacts/${created.id}`,
			`/artifact/${created.id}/raw/index.html`,
		]) {
			const response = await app.inject({
				method: "GET",
				url,
				headers: { authorization: bearer("alice") },
			});
			expect(response.statusCode).toBe(404);
		}
		const audit = await operational.listAudit("tenant-1");
		expect(audit.some((record) => record.action === "artifact.deleted")).toBe(
			true,
		);
	});

	it("issues artifact-scoped client tokens through the loopback PKCE flow", async () => {
		const verifier = randomBytes(32).toString("base64url");
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		const redirectUri = "http://127.0.0.1:51234/callback";
		const authorizeUrl = `/auth/cli/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=s1&code_challenge=${challenge}&code_challenge_method=S256`;
		const anonymous = await app.inject({ method: "GET", url: authorizeUrl });
		expect(anonymous.statusCode).toBe(302);
		expect(anonymous.headers.location).toContain("/auth/login?returnTo=");
		const rejected = await app.inject({
			method: "GET",
			url: authorizeUrl.replace(
				encodeURIComponent(redirectUri),
				encodeURIComponent("https://evil.example/callback"),
			),
			headers: { cookie: sessionCookie("alice") },
		});
		expect(rejected.statusCode).toBe(400);
		const consent = await app.inject({
			method: "GET",
			url: authorizeUrl,
			headers: { cookie: sessionCookie("alice") },
		});
		// No consent page: a signed-in browser goes straight to approval.
		expect(consent.statusCode).toBe(302);
		const approve = consent.headers.location as string;
		expect(approve).toBeDefined();
		const crossUser = await app.inject({
			method: "GET",
			url: approve as string,
			headers: { cookie: sessionCookie("mallory") },
		});
		expect(crossUser.statusCode).toBe(403);
		const approved = await app.inject({
			method: "GET",
			url: approve as string,
			headers: { cookie: sessionCookie("alice") },
		});
		expect(approved.statusCode).toBe(302);
		const callback = new URL(String(approved.headers.location));
		expect(callback.origin + callback.pathname).toBe(redirectUri);
		expect(callback.searchParams.get("state")).toBe("s1");
		const code = callback.searchParams.get("code") as string;
		const wrongVerifier = await app.inject({
			method: "POST",
			url: "/auth/cli/token",
			payload: {
				grant_type: "authorization_code",
				code,
				code_verifier: "x".repeat(43),
				redirect_uri: redirectUri,
			},
		});
		expect(wrongVerifier.statusCode).toBe(400);
		const token = await app.inject({
			method: "POST",
			url: "/auth/cli/token",
			payload: {
				grant_type: "authorization_code",
				code,
				code_verifier: verifier,
				redirect_uri: redirectUri,
			},
		});
		expect(token.statusCode, token.body).toBe(200);
		// A sign-in code is good once.
		const replay = await app.inject({
			method: "POST",
			url: "/auth/cli/token",
			payload: {
				grant_type: "authorization_code",
				code,
				code_verifier: verifier,
				redirect_uri: redirectUri,
			},
		});
		expect(replay.statusCode).toBe(400);
		const { access_token: accessToken, scope } = token.json();
		// `tasks` lets the CLI start and follow the user's own remote tasks.
		expect(scope).toBe("artifacts catalog usage tasks");
		const published = await app.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: { authorization: `Bearer ${accessToken}` },
			payload: { title: "From CLI", html: "<p>cli</p>" },
		});
		expect(published.statusCode, published.body).toBe(201);
		const outOfScope = await app.inject({
			method: "GET",
			url: "/v1/workers",
			headers: { authorization: `Bearer ${accessToken}` },
		});
		expect(outOfScope.statusCode).toBe(403);
		const index = accessToken.length - 10;
		const flipped = `${accessToken.slice(0, index)}${accessToken[index] === "A" ? "B" : "A"}${accessToken.slice(index + 1)}`;
		const tampered = await app.inject({
			method: "GET",
			url: "/v1/artifacts",
			headers: { authorization: `Bearer ${flipped}` },
		});
		expect(tampered.statusCode).toBe(401);
	});
});

describe("an admin's app token", () => {
	const tokenFor = async (sub: string, extra: Record<string, unknown> = {}) => {
		const verifier = randomBytes(32).toString("base64url");
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		const redirectUri = "http://127.0.0.1:51234/callback";
		const authorizeUrl = `/auth/cli/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=s1&code_challenge=${challenge}&code_challenge_method=S256`;
		const cookie = sessionCookie(sub, extra);
		const consent = await app.inject({
			method: "GET",
			url: authorizeUrl,
			headers: { cookie },
		});
		const approved = await app.inject({
			method: "GET",
			url: consent.headers.location as string,
			headers: { cookie },
		});
		const code = new URL(String(approved.headers.location)).searchParams.get(
			"code",
		) as string;
		const token = await app.inject({
			method: "POST",
			url: "/auth/cli/token",
			payload: {
				grant_type: "authorization_code",
				code,
				code_verifier: verifier,
				redirect_uri: redirectUri,
			},
		});
		return token.json() as { access_token: string; scope: string };
	};

	it("reaches the admin API for an admin, and only for an admin", async () => {
		const admin = await tokenFor("adele", { roles: ["HitchQuill.Admin"] });
		expect(admin.scope).toBe("artifacts catalog usage tasks admin");
		const workers = await app.inject({
			method: "GET",
			url: "/v1/workers",
			headers: { authorization: `Bearer ${admin.access_token}` },
		});
		expect(workers.statusCode).not.toBe(403);
		const user = await tokenFor("alice");
		expect(user.scope).toBe("artifacts catalog usage tasks");
		const refused = await app.inject({
			method: "GET",
			url: "/v1/workers",
			headers: { authorization: `Bearer ${user.access_token}` },
		});
		expect(refused.statusCode).toBe(403);
	});
});

describe("artifacts a cloud task's pod publishes", () => {
	const pod = (runId = "run-1") =>
		`Bearer ${new OidcAuth(authOptions).issueWorkerToken({
			tenantId: "tenant-1",
			userId: "alice",
			runId,
			ttlSeconds: 300,
		})}`;
	const create = (authorization: string, visibility = "org") =>
		app.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: { authorization },
			payload: { title: "Report", html: page, visibility },
		});

	it("keeps what a pod publishes private to the task's owner, whatever it asks for", async () => {
		const response = await create(pod());
		expect(response.statusCode, response.body).toBe(201);
		expect(response.json()).toMatchObject({
			visibility: "private",
			url: expect.stringMatching(
				/^https:\/\/hitchquill\.example\.test\/artifact\//,
			),
		});
		const updated = await app.inject({
			method: "PUT",
			url: `/v1/artifacts/${response.json().id}`,
			headers: { authorization: pod() },
			payload: { html: "<h1>v2</h1>", visibility: "org" },
		});
		expect(updated.statusCode).toBe(403);
		const kept = await app.inject({
			method: "PUT",
			url: `/v1/artifacts/${response.json().id}`,
			headers: { authorization: pod() },
			payload: { html: "<h1>v2</h1>" },
		});
		expect(kept.statusCode, kept.body).toBe(200);
		expect(kept.json()).toMatchObject({ version: 2, visibility: "private" });
	});

	it("will not let a pod change an artifact its owner shared", async () => {
		const shared = await publish("alice", { visibility: "org" });
		const response = await app.inject({
			method: "PUT",
			url: `/v1/artifacts/${shared.id}`,
			headers: { authorization: pod() },
			payload: { html: "<h1>defaced</h1>" },
		});
		expect(response.statusCode).toBe(403);
	});

	it("stops a run that publishes too many", async () => {
		for (let made = 0; made < MAX_ARTIFACTS_PER_RUN; made++)
			expect((await create(pod())).statusCode).toBe(201);
		expect((await create(pod())).statusCode).toBe(429);
		// Another run, and the person themselves, are not held back.
		expect((await create(pod("run-2"))).statusCode).toBe(201);
		expect((await create(bearer("alice"))).statusCode).toBe(201);
	});

	describe("versions", () => {
		const put = (id: string, html: string, user = "alice", extra = {}) =>
			app.inject({
				method: "PUT",
				url: `/v1/artifacts/${id}`,
				headers: { authorization: bearer(user) },
				payload: { html, ...extra },
			});
		const versions = async (id: string, user = "alice") =>
			app.inject({
				method: "GET",
				url: `/v1/artifacts/${id}/versions`,
				headers: { authorization: bearer(user) },
			});
		const goLive = (id: string, version: number, user = "alice") =>
			app.inject({
				method: "POST",
				url: `/v1/artifacts/${id}/live`,
				headers: { authorization: bearer(user) },
				payload: { version },
			});
		const raw = (id: string, user = "alice") =>
			app.inject({
				method: "GET",
				url: `/artifact/${id}/raw/index.html`,
				headers: { authorization: bearer(user) },
			});

		it("makes no new version when the files did not change", async () => {
			const created = await publish();
			const same = await put(created.id, page, "alice", {
				files: {
					"style.css": {
						contentType: "text/css",
						base64: Buffer.from("h1{color:red}").toString("base64"),
					},
				},
			});
			expect(same.statusCode, same.body).toBe(200);
			expect(same.json()).toMatchObject({ version: 1, unchanged: true });
			const changed = await put(created.id, "<h1>v2</h1>");
			expect(changed.json()).toMatchObject({ version: 2 });
			expect(changed.json().unchanged).toBeUndefined();
			// Same files again, but a new title: renamed, still no new version.
			const renamed = await put(created.id, "<h1>v2</h1>", "alice", {
				title: "Renamed",
			});
			expect(renamed.json()).toMatchObject({
				version: 2,
				title: "Renamed",
				unchanged: true,
			});
			expect((await versions(created.id)).json().versions).toHaveLength(2);
		});

		it("goes back to an older version and forward again", async () => {
			const created = await publish();
			for (const html of ["<h1>2</h1>", "<h1>3</h1>"])
				await put(created.id, html);
			const back = await goLive(created.id, 1);
			expect(back.statusCode, back.body).toBe(200);
			expect(back.json()).toMatchObject({ version: 1, latestVersion: 3 });
			expect((await raw(created.id)).body).toBe(page);
			const listed = (await versions(created.id)).json();
			expect(listed).toMatchObject({ live: 1, latest: 3 });
			expect(
				listed.versions.map((v: { version: number; live: boolean }) => [
					v.version,
					v.live,
				]),
			).toEqual([
				[3, false],
				[2, false],
				[1, true],
			]);
			// A new publish after a rollback takes the next number, not a reused one.
			const next = await put(created.id, "<h1>4</h1>");
			expect(next.json()).toMatchObject({ version: 4, latestVersion: 4 });
			expect((await goLive(created.id, 3)).json().version).toBe(3);
			expect((await raw(created.id)).body).toBe("<h1>3</h1>");
		});

		it("only lets the owner choose the live version", async () => {
			const created = await publish("alice", { visibility: "org" });
			await put(created.id, "<h1>2</h1>");
			expect((await goLive(created.id, 1, "bob")).statusCode).toBe(403);
			expect((await versions(created.id, "bob")).statusCode).toBe(403);
			expect((await goLive(created.id, 9)).statusCode).toBe(404);
			expect((await raw(created.id, "bob")).body).toBe("<h1>2</h1>");
		});

		it("keeps the newest versions and the live one, and drops the rest", async () => {
			const previous = process.env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS;
			process.env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS = "3";
			try {
				const created = await publish();
				await goLive(created.id, 1);
				for (let n = 2; n <= 6; n++) await put(created.id, `<h1>${n}</h1>`);
				// Each publish made its own version live, so v1 is no longer live.
				const listed = (await versions(created.id)).json();
				expect(
					listed.versions.map((v: { version: number }) => v.version),
				).toEqual([6, 5, 4]);
				// Going back to a kept version, then publishing more, keeps it.
				await goLive(created.id, 4);
				for (let n = 7; n <= 9; n++) await put(created.id, `<h1>${n}</h1>`);
				const after = (await versions(created.id)).json();
				expect(
					after.versions.map((v: { version: number }) => v.version),
				).toEqual([9, 8, 7]);
				expect((await goLive(created.id, 4)).statusCode).toBe(404);
			} finally {
				if (previous === undefined)
					delete process.env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS;
				else process.env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS = previous;
			}
		});
	});
});
