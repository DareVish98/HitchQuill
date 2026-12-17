import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { memoryVisibleTo } from "./app.js";
import { safeReturnTo } from "./auth.js";
import {
	as,
	build,
	logLines,
	registeredRoutes,
	token,
} from "./security-harness.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
	await app?.close();
	app = undefined;
});
const server = (...args: Parameters<typeof build>) => {
	app = build(...args);
	return app;
};

/** `/v1/admin/x` with every letter of one segment percent-encoded. */
const encodeSegment = (path: string, segment: string) =>
	path.replace(
		segment,
		[...segment]
			.map((ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}`)
			.join(""),
	);

describe("admin gate", () => {
	it("denies every admin, policy and SCIM route to a non-admin, plain or percent-encoded", async () => {
		const instance = server();
		await instance.ready();
		const routes = registeredRoutes(instance).filter((route) =>
			/^\/(scim|v1\/admin|v1\/policies)/.test(route.pattern),
		);
		expect(routes.length).toBeGreaterThan(15);
		const operator = as({ oid: "operator", roles: ["HitchQuill.Operator"] });
		const failures: string[] = [];
		for (const route of routes) {
			const url = route.pattern.replace(/:[A-Za-z]+/g, "x");
			const segment = url.startsWith("/scim")
				? "scim"
				: url.startsWith("/v1/admin")
					? "admin"
					: "policies";
			for (const candidate of [url, encodeSegment(url, segment)]) {
				const response = await instance.inject({
					method: route.method as "GET",
					url: candidate,
					headers: operator,
					payload: route.method === "GET" ? undefined : {},
				});
				if (response.statusCode !== 403)
					failures.push(
						`${route.method} ${candidate} -> ${response.statusCode}`,
					);
			}
		}
		expect(failures).toEqual([]);
	});

	it("does not let an encoded admin path past the gate for a signed-in user", async () => {
		const instance = server();
		const headers = as({ oid: "plain-user" });
		for (const url of [
			"/v1/%61dmin/feedback",
			"/v1/%70olicies",
			"/%73cim/v2/Users",
		]) {
			const response = await instance.inject({ method: "GET", url, headers });
			expect(response.statusCode, url).toBe(403);
		}
	});
});

describe("tenant-wide reads", () => {
	const operator = () => as({ oid: "op", roles: ["HitchQuill.Operator"] });
	const plain = () => as({ oid: "alice" });

	it("keeps fleet and audit data from plain users", async () => {
		const instance = server();
		for (const url of [
			"/v1/audit",
			"/v1/agent-runs",
			"/v1/agent-runs/some-run",
			"/v1/agent-runs/some-run/events",
			"/v1/events",
			"/v1/workers",
			"/v1/automations",
		]) {
			const denied = await instance.inject({
				method: "GET",
				url,
				headers: plain(),
			});
			expect(denied.statusCode, url).toBe(403);
		}
		// Operators keep reading them.
		for (const url of [
			"/v1/audit",
			"/v1/agent-runs",
			"/v1/workers",
			"/v1/events",
		]) {
			const allowed = await instance.inject({
				method: "GET",
				url,
				headers: operator(),
			});
			expect(allowed.statusCode, url).toBe(200);
		}
	});

	it("shows memories only to the people they belong to", () => {
		const alice = {
			tenantId: "t",
			userId: "alice",
			roles: ["user"],
			teams: ["team-a"],
			edition: "developer",
			via: "bearer",
		} as never;
		const operatorContext = {
			...(alice as object),
			roles: ["operator"],
		} as never;
		expect(memoryVisibleTo(alice, { scope: "user", scopeId: "alice" })).toBe(
			true,
		);
		expect(memoryVisibleTo(alice, { scope: "user", scopeId: "bob" })).toBe(
			false,
		);
		expect(memoryVisibleTo(alice, { scope: "team", scopeId: "team-a" })).toBe(
			true,
		);
		expect(memoryVisibleTo(alice, { scope: "team", scopeId: "team-b" })).toBe(
			false,
		);
		expect(memoryVisibleTo(alice, { scope: "repository", scopeId: "r" })).toBe(
			true,
		);
		expect(memoryVisibleTo(alice, { scope: "run", scopeId: "x" })).toBe(false);
		expect(
			memoryVisibleTo(operatorContext, { scope: "user", scopeId: "bob" }),
		).toBe(true);
	});

	it("filters /v1/memories for a plain user", async () => {
		const instance = server();
		for (const [id, scope, scopeId] of [
			["m1", "user", "alice"],
			["m2", "user", "bob"],
			["m3", "run", "run-1"],
		] as const) {
			const put = await instance.inject({
				method: "PUT",
				url: `/v1/memories/${id}`,
				headers: operator(),
				payload: {
					scope,
					scopeId,
					content: `memory ${id}`,
					provenance: {
						source: "test",
						actor: "op",
						recordedAt: "2026-01-01T00:00:00Z",
					},
				},
			});
			expect(put.statusCode, put.body).toBe(200);
		}
		const mine = await instance.inject({
			method: "GET",
			url: "/v1/memories",
			headers: plain(),
		});
		expect(mine.json().map((m: { id: string }) => m.id)).toEqual(["m1"]);
		const all = await instance.inject({
			method: "GET",
			url: "/v1/memories",
			headers: operator(),
		});
		expect(all.json().length).toBe(3);
	});
});

describe("signing-key downloads", () => {
	it("does not fetch the identity provider's keys for every made-up key id", async () => {
		const fetches: string[] = [];
		const instance = server({}, {}, fetches);
		for (let index = 0; index < 25; index++) {
			const response = await instance.inject({
				method: "GET",
				url: "/v1/me/policy",
				headers: {
					authorization: `Bearer ${token({ oid: "mallory" }, `random-kid-${index}`)}`,
				},
			});
			expect(response.statusCode).toBe(401);
		}
		const keyDownloads = fetches.filter((url) => url.endsWith("/keys")).length;
		// One initial download plus the burst of forced refreshes, not 25.
		expect(keyDownloads).toBeLessThanOrEqual(4);
	});

	it("shares one download between simultaneous requests", async () => {
		const fetches: string[] = [];
		const instance = server({}, {}, fetches);
		const responses = await Promise.all(
			Array.from({ length: 10 }, () =>
				instance.inject({
					method: "GET",
					url: "/v1/me/policy",
					headers: as({ oid: "alice" }),
				}),
			),
		);
		expect(responses.every((response) => response.statusCode === 200)).toBe(
			true,
		);
		expect(fetches.filter((url) => url.endsWith("/keys")).length).toBe(1);
	});
});

describe("sign-in redirect and cookies", () => {
	it("only returns to a path on this site", () => {
		for (const bad of [
			"/\\evil.example",
			"//evil.example",
			"/\t/evil.example",
			"/\n/evil.example",
			"/\u0000x",
			"https://evil.example/",
			"javascript:alert(1)",
			"evil.example",
			"",
		])
			expect(safeReturnTo(bad), JSON.stringify(bad)).toBe("/");
		expect(safeReturnTo(undefined)).toBe("/");
		expect(safeReturnTo("/artifact/abc123?x=1#top")).toBe(
			"/artifact/abc123?x=1#top",
		);
		expect(safeReturnTo("/v1/artifacts")).toBe("/v1/artifacts");
	});

	it("answers a malformed cookie escape instead of failing the request", async () => {
		const instance = server();
		const response = await instance.inject({
			method: "GET",
			url: "/v1/me/policy",
			headers: { ...as({ oid: "alice" }), cookie: "stray=%E0%A4%A; other=1" },
		});
		expect(response.statusCode).toBe(200);
	});
});

describe("log redaction", () => {
	it("keeps view grants and sign-in codes out of request logs", async () => {
		logLines.length = 0;
		const instance = server();
		await instance.inject({
			method: "GET",
			url: "/artifact/abcdef123456/raw/@GRANTSECRET123/index.html",
		});
		await instance.inject({
			method: "GET",
			url: "/auth/callback?code=AUTHCODESECRET&state=STATESECRET",
		});
		await instance.inject({
			method: "GET",
			url: "/auth/cli/approve?request=APPROVALSECRET",
		});
		const text = logLines.join("\n");
		expect(text).toContain("/auth/callback");
		for (const secret of [
			"GRANTSECRET123",
			"AUTHCODESECRET",
			"STATESECRET",
			"APPROVALSECRET",
		])
			expect(text, secret).not.toContain(secret);
	});
});
