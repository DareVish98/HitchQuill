import { generateKeyPairSync, sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
	ADMIN_USER_SORTS,
	type AdminUsageReader,
	resolveAdminRange,
	usersCsv,
} from "./admin-usage.js";
import { createApp } from "./app.js";
import { type AuthOptions, authOptionsFromEnvironment } from "./auth.js";

const issuer = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const encoded = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

function token(claims: Record<string, unknown>): string {
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: issuer,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 300,
		tid: "tenant-1",
		...claims,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return `${header}.${payload}.${signature}`;
}

const reader: AdminUsageReader = {
	overview: async (_tenant, range) => ({ range, totals: { requests: 3 } }),
	users: async () => [
		{
			userId: "user-1",
			edition: "business",
			costMicros: "2500000",
			inputTokens: 10,
			outputTokens: 5,
			requests: 2,
			topModel: "sonnet-5",
			lastActive: "2026-10-01T00:00:00.000Z",
		},
	],
	user: async (_tenant, userId, range) => ({ userId, range, daily: [] }),
	models: async () => [],
	features: async () => ({ topMcpServers: [] }),
	activity: async (_tenant, _range, options) => [
		{
			at: "2026-10-01T00:00:00.000Z",
			userId: options.userId ?? "user-1",
			kind: "model",
			modelId: "sonnet-5",
			providerId: "databricks",
			source: "agent",
			inputTokens: 10,
			outputTokens: 5,
			cachedTokens: 0,
			costMicros: "1000",
			latencyMs: 900,
			autoRouted: true,
			escalated: false,
			failed: false,
		},
	],
};

let app: FastifyInstance | undefined;
afterEach(async () => app?.close());

function build(extra: Partial<AuthOptions> = {}): FastifyInstance {
	app = createApp({
		adminUsage: reader,
		authOptions: {
			issuer,
			audience: "hitchquill-control-plane",
			tenantId: "tenant-1",
			clientId: "client-1",
			redirectUri: "https://hitchquill.example.test/auth/callback",
			cookieKey: Buffer.alloc(32, 7).toString("base64"),
			groupEditions: { "biz-group": "business", "dev-group": "developer" },
			adminUsers: ["jane.doe@example.com"],
			fetch: (async (input) =>
				String(input).endsWith("openid-configuration")
					? new Response(
							JSON.stringify({
								issuer,
								authorization_endpoint: `${issuer}/authorize`,
								token_endpoint: `${issuer}/token`,
								jwks_uri: `${issuer}/keys`,
							}),
						)
					: new Response(
							JSON.stringify({
								keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
							}),
						)) as typeof fetch,
			...extra,
		},
	});
	return app;
}

const as = (claims: Record<string, unknown>) => ({
	authorization: `Bearer ${token(claims)}`,
});

describe("edition and admin access", () => {
	it("maps Entra groups to an edition, business winning, default developer", async () => {
		const server = build();
		const edition = async (groups: string[]) =>
			(
				await server.inject({
					method: "GET",
					url: "/auth/me",
					headers: as({ oid: "u", groups }),
				})
			).json().edition;
		expect(await edition(["biz-group"])).toBe("business");
		expect(await edition(["dev-group", "biz-group"])).toBe("business");
		expect(await edition(["dev-group"])).toBe("developer");
		expect(await edition([])).toBe("developer");
	});

	it("matches group names exactly in meaning, not in case or spacing", async () => {
		const server = build({
			groupEditions: { "HitchQuill Business Users": "business" },
		});
		const edition = async (groups: string[]) =>
			(
				await server.inject({
					method: "GET",
					url: "/auth/me",
					headers: as({ oid: "u", groups }),
				})
			).json().edition;
		expect(await edition(["hitchquill business users"])).toBe("business");
		expect(await edition(["  HITCHQUILL BUSINESS USERS "])).toBe("business");
		expect(await edition(["HitchQuill Business"])).toBe("developer");
	});

	it("honours HITCHQUILL_DEFAULT_EDITION when no group matches", async () => {
		const server = build({ defaultEdition: "business" });
		const me = await server.inject({
			method: "GET",
			url: "/auth/me",
			headers: as({ oid: "u" }),
		});
		expect(me.json().edition).toBe("business");
	});

	it("grants admin to the allowlist only, matching email case-insensitively", async () => {
		const server = build();
		const roles = async (claims: Record<string, unknown>) =>
			(
				await server.inject({
					method: "GET",
					url: "/auth/me",
					headers: as(claims),
				})
			).json().roles;
		expect(
			await roles({
				oid: "a",
				preferred_username: "jane.doe@example.com",
			}),
		).toContain("admin");
		expect(
			await roles({ oid: "b", preferred_username: "someone@example.com" }),
		).not.toContain("admin");
	});

	it("returns 403 from admin usage endpoints to everyone else", async () => {
		const server = build();
		for (const url of [
			"/v1/admin/usage/overview",
			"/v1/admin/usage/users",
			"/v1/admin/usage/users.csv",
			"/v1/admin/usage/users/user-1",
			"/v1/admin/usage/models",
			"/v1/admin/usage/features",
			"/v1/admin/usage/activity",
		]) {
			const denied = await server.inject({
				method: "GET",
				url,
				headers: as({ oid: "u", roles: ["HitchQuill.Operator"] }),
			});
			expect(denied.statusCode, url).toBe(403);
		}
		const allowed = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/overview",
			headers: as({ oid: "u", roles: ["HitchQuill.Admin"] }),
		});
		expect(allowed.statusCode).toBe(200);
		expect(allowed.json().range.from).toBeTruthy();
	});

	it("exports the per-user table as CSV and rejects bad ranges", async () => {
		const server = build();
		const admin = as({ oid: "u", roles: ["HitchQuill.Admin"] });
		const csv = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/users.csv",
			headers: admin,
		});
		expect(csv.headers["content-type"]).toContain("text/csv");
		expect(csv.body.split("\n")[1]).toContain(
			'"user-1","","business","2.5000"',
		);
		const bad = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/users?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z",
			headers: admin,
		});
		expect(bad.statusCode).toBe(400);
		const sort = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/users?sort=prompt",
			headers: admin,
		});
		expect(sort.statusCode).toBe(400);
	});
});

describe("connector catalog and routing table", () => {
	const entry = {
		name: "Wiki",
		description: "Search the team wiki",
		url: "https://wiki.example.test/mcp",
		authType: "oauth",
		defaultEnabled: true,
	};

	it("keeps the header a token connector's token travels in, and refuses ones that can't carry it", async () => {
		const server = build();
		const admin = as({ oid: "a", roles: ["HitchQuill.Admin"] });
		const token = {
			name: "Platform",
			url: "https://api.example.test/mcp/platform-management",
			authType: "token",
			tokenHeader: "X-Api-Token",
		};
		const saved = await server.inject({
			method: "PUT",
			url: "/v1/mcp-servers/platform",
			headers: admin,
			payload: token,
		});
		expect(saved.statusCode).toBe(200);
		const list = await server.inject({
			method: "GET",
			url: "/v1/mcp-servers",
			headers: admin,
		});
		expect(list.json()[0]).toMatchObject({
			authType: "token",
			tokenHeader: "X-Api-Token",
		});
		for (const bad of ["Content-Type", "Host", "X Y", "a:b", "x".repeat(65)]) {
			const refused = await server.inject({
				method: "PUT",
				url: "/v1/mcp-servers/platform",
				headers: admin,
				payload: { ...token, tokenHeader: bad },
			});
			expect(refused.statusCode, bad).toBe(400);
		}
	});

	it("keeps a pre-registered OAuth app, and refuses partial or unsafe ones", async () => {
		const server = build();
		const admin = as({ oid: "a", roles: ["HitchQuill.Admin"] });
		const slack = {
			name: "Slack",
			url: "https://mcp.slack.com/mcp",
			authType: "oauth",
			oauthClientId: "123.456",
			oauthAuthorizationUrl: "https://slack.com/oauth/v2_user/authorize",
			oauthTokenUrl: "https://slack.com/api/oauth.v2.user.access",
			oauthScopes: ["channels:history"],
			oauthRedirectUri: "http://localhost:53682/callback",
		};
		const put = (payload: object) =>
			server.inject({
				method: "PUT",
				url: "/v1/mcp-servers/slack",
				headers: admin,
				payload,
			});
		expect((await put(slack)).statusCode).toBe(200);
		const list = await server.inject({
			method: "GET",
			url: "/v1/mcp-servers",
			headers: admin,
		});
		expect(list.json()[0]).toMatchObject({
			oauthClientId: "123.456",
			oauthScopes: ["channels:history"],
			oauthRedirectUri: "http://localhost:53682/callback",
		});
		const { oauthTokenUrl: _omitted, ...partial } = slack;
		const refused: Array<[string, object]> = [
			["a client ID without a token URL", partial],
			[
				"a non-https authorization URL",
				{ ...slack, oauthAuthorizationUrl: "http://slack.com/authorize" },
			],
			[
				"a redirect that is not loopback",
				{ ...slack, oauthRedirectUri: "http://evil.example:53682/callback" },
			],
			[
				"a redirect without a port",
				{ ...slack, oauthRedirectUri: "http://localhost/callback" },
			],
		];
		for (const [label, payload] of refused)
			expect((await put(payload)).statusCode, label).toBe(400);
	});

	it("lets only admins write the catalog, while everyone can read it", async () => {
		const server = build();
		const admin = as({ oid: "a", roles: ["HitchQuill.Admin"] });
		const user = as({ oid: "u", groups: ["biz-group"] });
		const denied = await server.inject({
			method: "PUT",
			url: "/v1/mcp-servers/wiki",
			headers: user,
			payload: entry,
		});
		expect(denied.statusCode).toBe(403);
		const saved = await server.inject({
			method: "PUT",
			url: "/v1/mcp-servers/wiki",
			headers: admin,
			payload: entry,
		});
		expect(saved.statusCode).toBe(200);
		const list = await server.inject({
			method: "GET",
			url: "/v1/mcp-servers",
			headers: user,
		});
		expect(list.json()).toHaveLength(1);
		expect(list.json()[0]).toMatchObject({ id: "wiki", defaultEnabled: true });
		const removed = await server.inject({
			method: "DELETE",
			url: "/v1/mcp-servers/wiki",
			headers: user,
		});
		expect(removed.statusCode).toBe(403);
		const invalid = await server.inject({
			method: "PUT",
			url: "/v1/mcp-servers/empty",
			headers: admin,
			payload: { name: "No target" },
		});
		expect(invalid.statusCode).toBe(400);
	});

	it("keeps suggested memory off for business users until an administrator turns it on", async () => {
		const server = build();
		const business = as({ oid: "u", groups: ["biz-group"] });
		const developer = as({ oid: "d", groups: ["dev-group"] });
		const policy = async (headers: Record<string, string>) =>
			(
				await server.inject({ method: "GET", url: "/v1/me/policy", headers })
			).json() as { learnedMemory: boolean };
		const previous = process.env.HITCHQUILL_LEARNED_MEMORY;
		try {
			delete process.env.HITCHQUILL_LEARNED_MEMORY;
			expect((await policy(business)).learnedMemory).toBe(false);
			expect((await policy(developer)).learnedMemory).toBe(true);
			process.env.HITCHQUILL_LEARNED_MEMORY = "enabled";
			expect((await policy(business)).learnedMemory).toBe(true);
			process.env.HITCHQUILL_LEARNED_MEMORY = "yes";
			expect((await policy(business)).learnedMemory).toBe(false);
		} finally {
			if (previous === undefined) delete process.env.HITCHQUILL_LEARNED_MEMORY;
			else process.env.HITCHQUILL_LEARNED_MEMORY = previous;
		}
	});

	it("lets an administrator decide suggested memory for each edition", async () => {
		const server = build();
		const admin = as({ oid: "a", roles: ["HitchQuill.Admin"] });
		const business = as({ oid: "u", groups: ["biz-group"] });
		const developer = as({ oid: "d", groups: ["dev-group"] });
		const learned = async (headers: Record<string, string>) =>
			(
				(
					await server.inject({ method: "GET", url: "/v1/me/policy", headers })
				).json() as { learnedMemory: boolean }
			).learnedMemory;
		const put = (headers: Record<string, string>, payload: unknown) =>
			server.inject({
				method: "PUT",
				url: "/v1/admin/memory-policy",
				headers,
				payload: payload as never,
			});
		const previous = process.env.HITCHQUILL_LEARNED_MEMORY;
		delete process.env.HITCHQUILL_LEARNED_MEMORY;
		try {
			const before = await server.inject({
				method: "GET",
				url: "/v1/admin/memory-policy",
				headers: admin,
			});
			expect(before.json()).toMatchObject({
				developer: true,
				business: false,
				version: 0,
			});
			expect(
				(await put(business, { developer: true, business: true })).statusCode,
			).toBe(403);
			expect((await put(admin, { developer: true })).statusCode).toBe(400);
			expect(
				(await put(admin, { developer: true, business: true })).statusCode,
			).toBe(200);
			expect(await learned(business)).toBe(true);
			expect(await learned(developer)).toBe(true);
			expect(
				(await put(admin, { developer: false, business: true })).statusCode,
			).toBe(200);
			expect(await learned(developer)).toBe(false);
			expect(await learned(business)).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.HITCHQUILL_LEARNED_MEMORY;
			else process.env.HITCHQUILL_LEARNED_MEMORY = previous;
		}
	});

	it("serves business users a forced-auto policy and rejects explicit models", async () => {
		const server = build();
		const admin = as({ oid: "a", roles: ["HitchQuill.Admin"] });
		const business = as({ oid: "u", groups: ["biz-group"] });
		const table = {
			planning: ["sonnet-5"],
			implementation: ["haiku-5", "sonnet-5"],
			documentation: ["haiku-5"],
			exploration: ["haiku-5"],
		};
		expect(
			(
				await server.inject({
					method: "PUT",
					url: "/v1/routing-table",
					headers: business,
					payload: table,
				})
			).statusCode,
		).toBe(403);
		expect(
			(
				await server.inject({
					method: "PUT",
					url: "/v1/routing-table",
					headers: admin,
					payload: table,
				})
			).statusCode,
		).toBe(200);
		const policy = await server.inject({
			method: "GET",
			url: "/v1/me/policy",
			headers: business,
		});
		expect(policy.json()).toMatchObject({
			edition: "business",
			modelSelection: "auto",
			routingTable: table,
		});
		const preflight = (headers: Record<string, string>, modelId: string) =>
			server.inject({
				method: "POST",
				url: "/v1/usage/preflight",
				headers,
				payload: {
					idempotencyKey: `k-${modelId}`,
					runId: "run",
					userId: "u",
					providerId: "p",
					modelId,
					estimatedInputTokens: 1,
					estimatedOutputTokens: 1,
				},
			});
		const rejected = await preflight(business, "opus-5-5");
		expect(rejected.statusCode).toBe(403);
		expect(rejected.json().error).toMatch(/automatic model routing/);
		// A routed model passes the edition check (the budget store is absent here).
		expect((await preflight(business, "claude-haiku-5-5")).statusCode).toBe(
			503,
		);
		// Developers are never restricted by the table.
		expect(
			(await preflight(as({ oid: "u", groups: ["dev-group"] }), "opus-5-5"))
				.statusCode,
		).toBe(503);
	});
});

describe("admin usage helpers", () => {
	it("defaults to 30 days and bounds the range", () => {
		const now = new Date("2026-10-23T00:00:00.000Z");
		expect(resolveAdminRange({}, now)).toEqual({
			from: "2026-09-23T00:00:00.000Z",
			to: "2026-10-23T00:00:00.000Z",
		});
		expect(() =>
			resolveAdminRange({ from: "2020-01-01T00:00:00Z" }, now),
		).toThrow(/exceed/);
		expect(ADMIN_USER_SORTS).toContain("lastActive");
	});

	it("neutralises spreadsheet formulas in CSV cells", () => {
		const csv = usersCsv([
			{
				userId: "=cmd()",
				edition: "developer",
				costMicros: "1000000",
				inputTokens: 1,
				outputTokens: 2,
				requests: 3,
				topModel: "m",
				lastActive: "2026-10-01T00:00:00.000Z",
			},
		]);
		expect(csv).toContain(`"'=cmd()"`);
		expect(csv).toContain('"1.0000"');
	});
});

describe("edition configuration from the environment", () => {
	it("ignores placeholder group names and parses the admin allowlist", () => {
		const saved = { ...process.env };
		try {
			process.env.HITCHQUILL_OIDC_EDITION_GROUP_MAP_JSON = JSON.stringify({
				PLACEHOLDER_BUSINESS_GROUP_NAME: "business",
				" HitchQuill Business Users ": "business",
			});
			process.env.HITCHQUILL_ADMIN_USERS = " a@x.test , b@x.test ,";
			process.env.HITCHQUILL_DEFAULT_EDITION = "business";
			const options = authOptionsFromEnvironment();
			expect(options.groupEditions).toEqual({
				"hitchquill business users": "business",
			});
			expect(options.adminUsers).toEqual(["a@x.test", "b@x.test"]);
			expect(options.defaultEdition).toBe("business");
			process.env.HITCHQUILL_OIDC_EDITION_GROUP_MAP_JSON = '{"g":"sales"}';
			expect(() => authOptionsFromEnvironment()).toThrow(/edition/);
		} finally {
			process.env = saved;
		}
	});
});

describe("names and feedback", () => {
	it("shows people by name on admin pages once they have used the service", async () => {
		const server = build();
		const admin = as({ oid: "u", roles: ["HitchQuill.Admin"] });
		await server.inject({
			method: "GET",
			url: "/v1/me/policy",
			headers: as({
				oid: "user-1",
				preferred_username: "pat@example.com",
			}),
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const users = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/users",
			headers: admin,
		});
		expect(users.json().users[0]).toMatchObject({
			userId: "user-1",
			name: "pat@example.com",
		});
		const csv = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/users.csv",
			headers: admin,
		});
		expect(csv.body).toContain('"user-1","pat@example.com"');
		const detail = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/users/user-1",
			headers: admin,
		});
		expect(detail.json().name).toBe("pat@example.com");
	});

	it("marks admins so the pages can show admin instead of the edition", async () => {
		const server = build();
		await server.inject({
			method: "GET",
			url: "/v1/me/policy",
			headers: as({
				oid: "user-1",
				preferred_username: "pat@example.com",
				roles: ["HitchQuill.Admin"],
			}),
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const users = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/users",
			headers: as({ oid: "u", roles: ["HitchQuill.Admin"] }),
		});
		expect(users.json().users[0]).toMatchObject({
			userId: "user-1",
			admin: true,
		});
		const activity = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/activity",
			headers: as({ oid: "u", roles: ["HitchQuill.Admin"] }),
		});
		expect(activity.json().activity[0].admin).toBe(true);
	});

	it("collects feedback from anyone and shows it to admins only", async () => {
		const server = build();
		const sent = await server.inject({
			method: "POST",
			url: "/v1/feedback",
			headers: as({
				oid: "user-1",
				preferred_username: "pat@example.com",
			}),
			payload: { text: "The deck export is great", appVersion: "0.2.0" },
		});
		expect(sent.statusCode).toBe(202);
		const empty = await server.inject({
			method: "POST",
			url: "/v1/feedback",
			headers: as({ oid: "user-1" }),
			payload: { text: "   " },
		});
		expect(empty.statusCode).toBe(400);
		const denied = await server.inject({
			method: "GET",
			url: "/v1/admin/feedback",
			headers: as({ oid: "user-1" }),
		});
		expect(denied.statusCode).toBe(403);
		const listed = await server.inject({
			method: "GET",
			url: "/v1/admin/feedback",
			headers: as({ oid: "u", roles: ["HitchQuill.Admin"] }),
		});
		expect(listed.json().feedback[0]).toMatchObject({
			userId: "user-1",
			name: "pat@example.com",
			text: "The deck export is great",
			appVersion: "0.2.0",
		});
	});

	it("lets admins reply and set a status, and shows the sender only their own", async () => {
		const server = build();
		await server.inject({
			method: "POST",
			url: "/v1/feedback",
			headers: as({ oid: "user-1" }),
			payload: { text: "Export fails" },
		});
		await server.inject({
			method: "POST",
			url: "/v1/feedback",
			headers: as({ oid: "user-2" }),
			payload: { text: "Someone else's note" },
		});
		const admin = as({
			oid: "u",
			roles: ["HitchQuill.Admin"],
			preferred_username: "lee@example.com",
		});
		const listed = await server.inject({
			method: "GET",
			url: "/v1/admin/feedback",
			headers: admin,
		});
		const mine = listed
			.json()
			.feedback.find((item: { userId: string }) => item.userId === "user-1");
		const url = `/v1/admin/feedback/${mine.id}`;
		expect(
			(
				await server.inject({
					method: "POST",
					url,
					headers: as({ oid: "user-1" }),
					payload: { status: "resolved" },
				})
			).statusCode,
		).toBe(403);
		expect(
			(
				await server.inject({
					method: "POST",
					url,
					headers: admin,
					payload: {},
				})
			).statusCode,
		).toBe(400);
		const updated = await server.inject({
			method: "POST",
			url,
			headers: admin,
			payload: { status: "in_progress", reply: "Looking into it" },
		});
		expect(updated.statusCode).toBe(200);
		const seen = await server.inject({
			method: "GET",
			url: "/v1/feedback/mine",
			headers: as({ oid: "user-1" }),
		});
		const items = seen.json().feedback;
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			text: "Export fails",
			status: "in_progress",
			replies: [{ text: "Looking into it", name: "lee@example.com" }],
		});
		expect(JSON.stringify(seen.json())).not.toContain("Someone else");
		const other = await server.inject({
			method: "GET",
			url: "/v1/feedback/mine",
			headers: as({ oid: "user-3" }),
		});
		expect(other.json().feedback).toEqual([]);
	});

	it("lets the sender answer the team, only on their own feedback", async () => {
		const server = build();
		await server.inject({
			method: "POST",
			url: "/v1/feedback",
			headers: as({ oid: "user-1" }),
			payload: { text: "Export fails" },
		});
		const admin = as({
			oid: "u",
			roles: ["HitchQuill.Admin"],
			preferred_username: "lee@example.com",
		});
		const listed = await server.inject({
			method: "GET",
			url: "/v1/admin/feedback",
			headers: admin,
		});
		const { id } = listed.json().feedback[0];
		await server.inject({
			method: "POST",
			url: `/v1/admin/feedback/${id}`,
			headers: admin,
			payload: { status: "resolved", reply: "Fixed in the next release" },
		});
		const url = `/v1/feedback/${id}/replies`;
		// Someone else's, an empty message and a made-up id are all refused.
		expect(
			(
				await server.inject({
					method: "POST",
					url,
					headers: as({ oid: "user-2" }),
					payload: { text: "me too" },
				})
			).statusCode,
		).toBe(404);
		expect(
			(
				await server.inject({
					method: "POST",
					url,
					headers: as({ oid: "user-1" }),
					payload: { text: "   " },
				})
			).statusCode,
		).toBe(400);
		expect(
			(
				await server.inject({
					method: "POST",
					url: "/v1/feedback/00000000-0000-4000-8000-000000000000/replies",
					headers: as({ oid: "user-1" }),
					payload: { text: "hello" },
				})
			).statusCode,
		).toBe(404);
		expect(
			(
				await server.inject({
					method: "POST",
					url,
					headers: as({ oid: "user-1" }),
					payload: { text: "Still failing on 2.2.1" },
				})
			).statusCode,
		).toBe(202);
		const mine = await server.inject({
			method: "GET",
			url: "/v1/feedback/mine",
			headers: as({ oid: "user-1" }),
		});
		// The answer reopens a resolved item and sits after the team's reply.
		expect(mine.json().feedback[0]).toMatchObject({
			status: "open",
			replies: [
				{ author: "team", text: "Fixed in the next release" },
				{ author: "user", text: "Still failing on 2.2.1" },
			],
		});
		const seenByAdmin = await server.inject({
			method: "GET",
			url: "/v1/admin/feedback",
			headers: admin,
		});
		expect(seenByAdmin.json().feedback[0].replies[1]).toMatchObject({
			author: "user",
		});
	});

	it("keeps attached files for admins and refuses oversized ones", async () => {
		const server = build();
		const sent = await server.inject({
			method: "POST",
			url: "/v1/feedback",
			headers: as({ oid: "user-2" }),
			payload: {
				text: "Screenshot attached",
				attachments: [
					{
						name: "../../shot.png",
						contentType: "image/png",
						base64: Buffer.from("png-bytes").toString("base64"),
					},
					{
						name: "notes.html",
						contentType: "text/html",
						base64: Buffer.from("<script>1</script>").toString("base64"),
					},
				],
			},
		});
		expect(sent.statusCode).toBe(202);
		const admin = as({ oid: "u", roles: ["HitchQuill.Admin"] });
		const listed = await server.inject({
			method: "GET",
			url: "/v1/admin/feedback",
			headers: admin,
		});
		const [item] = listed.json().feedback;
		expect(item.attachments).toHaveLength(2);
		expect(item.attachments[0]).toMatchObject({
			name: "shot.png",
			contentType: "image/png",
			sizeBytes: 9,
		});
		expect(item.attachments[1].contentType).toBe("application/octet-stream");
		expect(JSON.stringify(listed.json())).not.toContain("base64");
		const file = await server.inject({
			method: "GET",
			url: `/v1/admin/feedback/attachments/${item.attachments[0].id}`,
			headers: admin,
		});
		expect(file.statusCode).toBe(200);
		expect(file.body).toBe("png-bytes");
		expect(file.headers["content-disposition"]).toContain("attachment");
		const denied = await server.inject({
			method: "GET",
			url: `/v1/admin/feedback/attachments/${item.attachments[0].id}`,
			headers: as({ oid: "user-2" }),
		});
		expect(denied.statusCode).toBe(403);
		const big = await server.inject({
			method: "POST",
			url: "/v1/feedback",
			headers: as({ oid: "user-2" }),
			payload: {
				text: "too big",
				attachments: [
					{
						name: "big.bin",
						base64: Buffer.alloc(6 * 1024 * 1024).toString("base64"),
					},
				],
			},
		});
		expect(big.statusCode).toBe(413);
	});
});

describe("company-wide activity", () => {
	it("lists activity for everyone with names, for admins only", async () => {
		const server = build();
		const admin = as({ oid: "u", roles: ["HitchQuill.Admin"] });
		await server.inject({
			method: "GET",
			url: "/v1/me/policy",
			headers: as({
				oid: "user-1",
				preferred_username: "pat@example.com",
			}),
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const all = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/activity?limit=50",
			headers: admin,
		});
		expect(all.statusCode).toBe(200);
		expect(all.json().activity[0]).toMatchObject({
			userId: "user-1",
			name: "pat@example.com",
			kind: "model",
		});
		const one = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/activity?userId=user-9",
			headers: admin,
		});
		expect(one.json().activity[0].userId).toBe("user-9");
		const tooMany = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/activity?limit=5000",
			headers: admin,
		});
		expect(tooMany.statusCode).toBe(400);
	});
});

describe("harness policy", () => {
	it("answers 404 with a JSON body, never an empty 200, when none is published", async () => {
		const server = build();
		const response = await server.inject({
			method: "GET",
			url: "/v1/harness-policy",
			headers: as({ oid: "user-1" }),
		});
		expect(response.statusCode).toBe(404);
		expect(response.headers["content-type"]).toContain("json");
		expect(response.json().error).toBeTruthy();
	});
});

describe("client token scopes", () => {
	it("lets the app read the catalog and post its own usage, nothing more", async () => {
		const { clientScopeAllows } = await import("./auth.js");
		const scopes = ["artifacts", "catalog", "usage"];
		expect(clientScopeAllows(scopes, "GET", "/v1/me/policy")).toBe(true);
		// A terminal ticket for one's own remote task needs the tasks scope.
		expect(
			clientScopeAllows(["tasks"], "POST", "/v1/remote-tasks/abc-1/terminal"),
		).toBe(true);
		expect(
			clientScopeAllows(
				["artifacts"],
				"POST",
				"/v1/remote-tasks/abc-1/terminal",
			),
		).toBe(false);
		expect(clientScopeAllows(scopes, "GET", "/v1/mcp-servers?x=1")).toBe(true);
		expect(clientScopeAllows(scopes, "POST", "/v1/usage/events")).toBe(true);
		expect(clientScopeAllows(scopes, "PUT", "/v1/mcp-servers/wiki")).toBe(
			false,
		);
		expect(clientScopeAllows(scopes, "GET", "/v1/admin/usage/users")).toBe(
			false,
		);
		expect(clientScopeAllows(scopes, "PUT", "/v1/routing-table")).toBe(false);
		// Tokens issued before these scopes existed keep working for artifacts only.
		expect(clientScopeAllows(["artifacts"], "GET", "/v1/me/policy")).toBe(
			false,
		);
	});
});

describe("task-type routing", () => {
	it("stores optional task-type chains next to the general ones", async () => {
		const server = build();
		const admin = as({ oid: "a", roles: ["HitchQuill.Admin"] });
		const general = {
			planning: ["sonnet-5"],
			implementation: ["sonnet-5"],
			documentation: ["haiku-5"],
			exploration: ["haiku-5"],
		};
		const full = { ...general, presentation: ["opus-5", "sonnet-5"] };
		const saved = await server.inject({
			method: "PUT",
			url: "/v1/routing-table",
			headers: admin,
			payload: full,
		});
		expect(saved.statusCode).toBe(200);
		const policy = await server.inject({
			method: "GET",
			url: "/v1/me/policy",
			headers: as({ oid: "u", groups: ["biz-group"] }),
		});
		expect(policy.json().routingTable).toEqual(full);
		// An empty chain is refused; leave the type out instead.
		const empty = await server.inject({
			method: "PUT",
			url: "/v1/routing-table",
			headers: admin,
			payload: { ...general, dashboard: [] },
		});
		expect(empty.statusCode).toBe(400);
		// A model for a task type counts as routable for business users.
		const preflight = await server.inject({
			method: "POST",
			url: "/v1/usage/preflight",
			headers: as({ oid: "u", groups: ["biz-group"] }),
			payload: {
				idempotencyKey: "k-opus",
				runId: "run",
				userId: "u",
				providerId: "p",
				modelId: "claude-opus-5-5",
				estimatedInputTokens: 1,
				estimatedOutputTokens: 1,
			},
		});
		expect(preflight.statusCode).toBe(503);
	});
});

describe("model prices", () => {
	it("computes integer micro-dollars and detects unchanged prices", async () => {
		const { priceMicros, samePrice } = await import("./price-admin.js");
		const item = {
			providerId: "databricks",
			modelId: "databricks-claude-opus-5",
			inputPerMillion: 5,
			outputPerMillion: 25,
			cacheReadPerMillion: 0.5,
			cacheWritePerMillion: 6.25,
		};
		expect(priceMicros(item)).toEqual({
			input: 5_000_000n,
			output: 25_000_000n,
			cacheRead: 500_000n,
			cacheWrite: 6_250_000n,
		});
		// Unstated cache rates follow the input rate.
		expect(
			priceMicros({
				...item,
				cacheReadPerMillion: undefined,
				cacheWritePerMillion: undefined,
			}),
		).toMatchObject({ cacheRead: 500_000n, cacheWrite: 5_000_000n });
		const row = {
			input_micros_per_million: "5000000",
			output_micros_per_million: "25000000",
			cache_read_micros_per_million: "500000",
			cache_write_micros_per_million: "6250000",
		};
		expect(samePrice(row, item)).toBe(true);
		expect(samePrice(row, { ...item, outputPerMillion: 26 })).toBe(false);
	});

	it("ships a valid seed that prices the models people use", async () => {
		const { loadSeedPrices } = await import("./price-admin.js");
		const seed = await loadSeedPrices();
		const byModel = new Map(seed.map((item) => [item.modelId, item]));
		expect(byModel.get("databricks-claude-opus-5-5")).toMatchObject({
			inputPerMillion: 5,
			outputPerMillion: 25,
			providerId: "databricks",
		});
		expect(byModel.get("databricks-gpt-5-6-sol")?.outputPerMillion).toBe(30);
		expect(seed.length).toBeGreaterThan(50);
	});

	it("lets only admins read and import prices", async () => {
		const calls: unknown[] = [];
		app = createApp({
			adminUsage: reader,
			priceAdmin: {
				list: async () => [],
				importPrices: async (_tenant, actor, items, mode) => {
					calls.push({ actor, count: items.length, mode });
					return { added: items.length, changed: 0, unchanged: 0 };
				},
			},
			authOptions: {
				issuer,
				audience: "hitchquill-control-plane",
				tenantId: "tenant-1",
				clientId: "client-1",
				redirectUri: "https://hitchquill.example.test/auth/callback",
				cookieKey: Buffer.alloc(32, 7).toString("base64"),
				fetch: (async (input) =>
					String(input).endsWith("openid-configuration")
						? new Response(
								JSON.stringify({
									issuer,
									authorization_endpoint: `${issuer}/authorize`,
									token_endpoint: `${issuer}/token`,
									jwks_uri: `${issuer}/keys`,
								}),
							)
						: new Response(
								JSON.stringify({
									keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
								}),
							)) as typeof fetch,
			},
		});
		const payload = {
			prices: [
				{
					providerId: "databricks",
					modelId: "databricks-claude-opus-5",
					inputPerMillion: 5,
					outputPerMillion: 25,
				},
			],
		};
		const user = as({ oid: "u" });
		expect(
			(
				await app.inject({
					method: "PUT",
					url: "/v1/admin/prices",
					headers: user,
					payload,
				})
			).statusCode,
		).toBe(403);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/v1/admin/prices",
					headers: user,
				})
			).statusCode,
		).toBe(403);
		const admin = as({ oid: "a", roles: ["HitchQuill.Admin"] });
		const saved = await app.inject({
			method: "PUT",
			url: "/v1/admin/prices",
			headers: admin,
			payload,
		});
		expect(saved.json()).toEqual({ added: 1, changed: 0, unchanged: 0 });
		expect(calls).toEqual([{ actor: "a", count: 1, mode: "replace" }]);
		const bad = await app.inject({
			method: "PUT",
			url: "/v1/admin/prices",
			headers: admin,
			payload: { prices: [{ ...payload.prices[0], inputPerMillion: -1 }] },
		});
		expect(bad.statusCode).toBe(400);
	});
});

describe("routing seed", () => {
	it("ships a valid benchmark table covering all twelve categories", async () => {
		const { loadSeedRoutingTable } = await import("./routing-table.js");
		const table = await loadSeedRoutingTable();
		expect(table).toBeDefined();
		expect(Object.keys(table ?? {}).sort()).toEqual(
			[
				"campaign-review",
				"dashboard",
				"document",
				"documentation",
				"exploration",
				"implementation",
				"plan",
				"planning",
				"presentation",
				"quick-answer",
				"script",
				"spreadsheet",
			].sort(),
		);
		for (const chain of Object.values(table ?? {})) {
			expect(chain.length).toBeLessThanOrEqual(3);
			// Every chain ends with the reliable fallback.
			expect(chain[chain.length - 1]).toBe("claude-sonnet-5-5");
		}
	});

	it("is loaded once for a new tenant and never replaces an admin's table", async () => {
		const { InMemoryOperationalRepository } = await import(
			"./operational-store.js"
		);
		const repository = new InMemoryOperationalRepository(() => new Date());
		app = createApp({
			operationalRepository: repository,
			authOptions: { allowDevelopmentBypass: true, tenantId: "seeded" },
		});
		await app.ready();
		const seeded = await repository.getResource(
			"seeded",
			"routing-table",
			"default",
		);
		expect(seeded).toMatchObject({ presentation: expect.any(Array) });
		await app.close();
		await repository.putResource(
			"seeded",
			"routing-table",
			"default",
			{
				planning: ["x"],
				implementation: ["x"],
				documentation: ["x"],
				exploration: ["x"],
			},
			"admin",
		);
		app = createApp({
			operationalRepository: repository,
			authOptions: { allowDevelopmentBypass: true, tenantId: "seeded" },
		});
		await app.ready();
		expect(
			await repository.getResource("seeded", "routing-table", "default"),
		).toMatchObject({
			planning: ["x"],
		});
	});
});

describe("client crash reports", () => {
	const stubEvents = (record: unknown[]) => ({
		record: async (_tenant: string, userId: string, event: unknown) => {
			record.push({ userId, event });
		},
		health: async (_tenant: string, range: unknown) => ({
			range,
			totals: { crashes: 2 },
		}),
	});
	const appWith = (record: unknown[]) => {
		app = createApp({
			clientEvents: stubEvents(record),
			authOptions: {
				issuer,
				audience: "hitchquill-control-plane",
				tenantId: "tenant-1",
				clientId: "client-1",
				redirectUri: "https://hitchquill.example.test/auth/callback",
				cookieKey: Buffer.alloc(32, 7).toString("base64"),
				groupEditions: { "biz-group": "business" },
				fetch: (async (input) =>
					String(input).endsWith("openid-configuration")
						? new Response(
								JSON.stringify({
									issuer,
									authorization_endpoint: `${issuer}/authorize`,
									token_endpoint: `${issuer}/token`,
									jwks_uri: `${issuer}/keys`,
								}),
							)
						: new Response(
								JSON.stringify({
									keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
								}),
							)) as typeof fetch,
			},
		});
		return app;
	};
	const crash = {
		type: "daemon-crash",
		appVersion: "1.2.3",
		os: "darwinarm64",
		exitCode: 134,
		signal: "SIGABRT",
		phase: "ready",
	};

	it("accepts a crash from the signed-in user and records the server's edition", async () => {
		const seen: Array<{ userId: string; event: Record<string, unknown> }> = [];
		const server = appWith(seen);
		const response = await server.inject({
			method: "POST",
			url: "/v1/client-events",
			headers: as({ oid: "u1", groups: ["biz-group"] }),
			payload: { ...crash, edition: "developer" },
		});
		expect(response.statusCode).toBe(202);
		expect(seen[0]?.userId).toBe("u1");
		expect(seen[0]?.event.edition).toBe("business");
	});

	it("has nowhere to put text: unknown or free-form fields are refused", async () => {
		const server = appWith([]);
		const headers = as({ oid: "u1" });
		for (const payload of [
			{ ...crash, log: "Authorization: Bearer abc" },
			{ ...crash, message: "chat content" },
			{ ...crash, phase: "a phase with spaces and a prompt" },
			{ ...crash, type: "something-else" },
		])
			expect(
				(
					await server.inject({
						method: "POST",
						url: "/v1/client-events",
						headers,
						payload,
					})
				).statusCode,
			).toBe(400);
	});

	it("shows crash health to admins only", async () => {
		const server = appWith([]);
		expect(
			(
				await server.inject({
					method: "GET",
					url: "/v1/admin/health",
					headers: as({ oid: "u1" }),
				})
			).statusCode,
		).toBe(403);
		const admin = await server.inject({
			method: "GET",
			url: "/v1/admin/health",
			headers: as({ oid: "a", roles: ["HitchQuill.Admin"] }),
		});
		expect(admin.statusCode).toBe(200);
		expect(admin.json().totals.crashes).toBe(2);
	});

	it("lets the app's own token report crashes and nothing else new", async () => {
		const { clientScopeAllows } = await import("./auth.js");
		const scopes = ["artifacts", "catalog", "usage"];
		expect(clientScopeAllows(scopes, "POST", "/v1/client-events")).toBe(true);
		expect(clientScopeAllows(scopes, "GET", "/v1/admin/health")).toBe(false);
		expect(clientScopeAllows(["artifacts"], "POST", "/v1/client-events")).toBe(
			false,
		);
	});
});
