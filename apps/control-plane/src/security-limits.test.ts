import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import { RateLimiter, rateLimitConfig } from "./rate-limit.js";
import { as, authOptions, build } from "./security-harness.js";

let app: FastifyInstance | undefined;
const restore: Array<() => void> = [];
afterEach(async () => {
	await app?.close();
	app = undefined;
	for (const undo of restore.splice(0)) undo();
});
const server = (...args: Parameters<typeof build>) => {
	app = build(...args);
	return app;
};
const setEnv = (name: string, value: string | undefined) => {
	const before = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	restore.push(() => {
		if (before === undefined) delete process.env[name];
		else process.env[name] = before;
	});
};

const alice = () => as({ oid: "alice" });
const operator = () => as({ oid: "op", roles: ["HitchQuill.Operator"] });
const admin = () => as({ oid: "root", roles: ["HitchQuill.Admin"] });
const page = { title: "Notes", html: "<h1>hello</h1>" };

describe("request limits", () => {
	it("counts per window, per key, and recovers", () => {
		const limiter = new RateLimiter();
		expect(limiter.take("a", 2, 1_000, 0).allowed).toBe(true);
		expect(limiter.take("a", 2, 1_000, 10).allowed).toBe(true);
		const refused = limiter.take("a", 2, 1_000, 20);
		expect(refused).toEqual({ allowed: false, retryAfterSeconds: 1 });
		expect(limiter.take("b", 2, 1_000, 20).allowed).toBe(true);
		expect(limiter.take("a", 2, 1_000, 1_001).allowed).toBe(true);
		expect(limiter.take("a", 0, 1_000, 0).allowed).toBe(true);
	});

	it("reads limits from the environment, falling back on nonsense", () => {
		expect(rateLimitConfig({}).perMinute).toBe(1_200);
		expect(
			rateLimitConfig({ HITCHQUILL_RATE_LIMIT_PER_MINUTE: "50" }).perMinute,
		).toBe(50);
		expect(
			rateLimitConfig({ HITCHQUILL_RATE_LIMIT_PER_MINUTE: "lots" }).perMinute,
		).toBe(1_200);
		expect(
			rateLimitConfig({ HITCHQUILL_RATE_LIMIT_PER_MINUTE: "0" }).perMinute,
		).toBe(0);
	});

	it("refuses a person who asks too often, and only that person", async () => {
		const instance = server({}, { rateLimits: { perMinute: 3 } });
		const get = (headers: Record<string, string>) =>
			instance.inject({ method: "GET", url: "/v1/me/policy", headers });
		for (let index = 0; index < 3; index++)
			expect((await get(alice())).statusCode).toBe(200);
		const refused = await get(alice());
		expect(refused.statusCode).toBe(429);
		expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
		expect((await get(as({ oid: "bob" }))).statusCode).toBe(200);
	});

	it("limits artifact publishing and feedback separately", async () => {
		const instance = server(
			{},
			{ rateLimits: { artifactPublishPerMinute: 2, feedbackPerHour: 1 } },
		);
		const publish = () =>
			instance.inject({
				method: "POST",
				url: "/v1/artifacts",
				headers: alice(),
				payload: page,
			});
		expect((await publish()).statusCode).toBe(201);
		expect((await publish()).statusCode).toBe(201);
		expect((await publish()).statusCode).toBe(429);
		const feedback = () =>
			instance.inject({
				method: "POST",
				url: "/v1/feedback",
				headers: alice(),
				payload: { text: "it is great" },
			});
		expect((await feedback()).statusCode).toBe(202);
		expect((await feedback()).statusCode).toBe(429);
	});

	it("stops one person filling the artifact store", async () => {
		setEnv("HITCHQUILL_ARTIFACT_QUOTA_BYTES", "100");
		const instance = server();
		const publish = (html: string, headers = alice()) =>
			instance.inject({
				method: "POST",
				url: "/v1/artifacts",
				headers,
				payload: { title: "x", html },
			});
		expect((await publish("a".repeat(60))).statusCode).toBe(201);
		const over = await publish("b".repeat(60));
		expect(over.statusCode).toBe(413);
		expect(over.json().error).toMatch(/quota exceeded/);
		// Someone else is unaffected.
		expect((await publish("c".repeat(60), as({ oid: "bob" }))).statusCode).toBe(
			201,
		);
	});

	it("counts only the live version, and a new version replaces it", async () => {
		setEnv("HITCHQUILL_ARTIFACT_QUOTA_BYTES", "100");
		const instance = server();
		const created = await instance.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: alice(),
			payload: { title: "x", html: "a".repeat(60) },
		});
		const put = (html: string) =>
			instance.inject({
				method: "PUT",
				url: `/v1/artifacts/${created.json().id}`,
				headers: alice(),
				payload: { html },
			});
		// 60 + 60 would be over 100 if the old version still counted.
		for (const letter of ["b", "c", "d"])
			expect((await put(letter.repeat(60))).statusCode).toBe(200);
		// Identical to the live version: nothing stored, so no quota check.
		expect((await put("d".repeat(60))).json().unchanged).toBe(true);
		// A second artifact does count next to the first one's live version.
		const second = await instance.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: alice(),
			payload: { title: "y", html: "e".repeat(60) },
		});
		expect(second.statusCode).toBe(413);
	});

	it("caps simultaneous event streams per person", async () => {
		const instance = server({}, { rateLimits: { eventStreamsPerUser: 2 } });
		await instance.listen({ port: 0, host: "127.0.0.1" });
		const base = `http://127.0.0.1:${(instance.server.address() as AddressInfo).port}`;
		const controllers: AbortController[] = [];
		const open = async () => {
			const controller = new AbortController();
			controllers.push(controller);
			return fetch(`${base}/v1/events/stream`, {
				headers: operator(),
				signal: controller.signal,
			});
		};
		try {
			const first = await open();
			const second = await open();
			expect([first.status, second.status]).toEqual([200, 200]);
			const third = await open();
			expect(third.status).toBe(429);
			// A closed stream frees its slot.
			controllers[0]?.abort();
			await new Promise((resolve) => setTimeout(resolve, 100));
			const fourth = await open();
			expect(fourth.status).toBe(200);
		} finally {
			for (const controller of controllers) controller.abort();
		}
	});
});

describe("audit trail", () => {
	it("records changes and refusals, not every successful read, and pages", async () => {
		const operational = new InMemoryOperationalRepository(() => new Date());
		const instance = server({}, { operationalRepository: operational });
		await instance.inject({
			method: "GET",
			url: "/v1/me/policy",
			headers: alice(),
		});
		await instance.inject({
			method: "GET",
			url: "/v1/audit",
			headers: alice(),
		});
		await instance.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: alice(),
			payload: page,
		});
		const actions = (await operational.listAudit("tenant-1")).map(
			(row) => `${row.action}`,
		);
		expect(actions).toContain("POST /v1/artifacts");
		// The refused read is kept; the successful one is not.
		expect(actions).toContain("GET /v1/audit");
		expect(actions).not.toContain("GET /v1/me/policy");
		// Paging: at most `limit`, and no more than 1000 may be asked for.
		for (let index = 0; index < 5; index++)
			await instance.inject({
				method: "POST",
				url: "/v1/feedback",
				headers: alice(),
				payload: { text: `note ${index}` },
			});
		const one = await instance.inject({
			method: "GET",
			url: "/v1/audit?limit=2",
			headers: operator(),
		});
		expect(one.statusCode).toBe(200);
		expect(one.json().length).toBe(2);
		const tooMany = await instance.inject({
			method: "GET",
			url: "/v1/audit?limit=5000",
			headers: operator(),
		});
		expect(tooMany.statusCode).toBe(400);
	});

	it("can keep reading reads when asked to", async () => {
		const operational = new InMemoryOperationalRepository(() => new Date());
		const instance = server(
			{},
			{ operationalRepository: operational, auditReads: true },
		);
		await instance.inject({
			method: "GET",
			url: "/v1/me/policy",
			headers: alice(),
		});
		expect(
			(await operational.listAudit("tenant-1")).map((row) => `${row.action}`),
		).toContain("GET /v1/me/policy");
	});
});

describe("update downloads", () => {
	const streaming = (chunks: string[], gate?: Promise<void>) =>
		(async () =>
			new Response(
				new ReadableStream({
					async start(controller) {
						if (gate) await gate;
						for (const chunk of chunks)
							controller.enqueue(new TextEncoder().encode(chunk));
						controller.close();
					},
				}),
				{ headers: { "content-length": String(chunks.join("").length) } },
			)) as unknown as typeof fetch;
	const config = {
		gitlabApiUrl: "https://gitlab.example.test/api/v4",
		projectId: "42",
		publicBaseUrl: "https://updates.example.test",
	};
	const assetUrl = "/v1/updates/assets/1.2.3/hitchquill.zip";

	it("streams a build, tells clients it is immutable, and answers a repeat with 304 without fetching", async () => {
		let fetches = 0;
		app = createApp({
			authOptions: authOptions(),
			updateConfig: config,
			updateFetch: ((...args: Parameters<typeof fetch>) => {
				fetches += 1;
				return streaming(["one-", "two-", "three"])(...args);
			}) as typeof fetch,
		});
		const first = await app.inject({ method: "GET", url: assetUrl });
		expect(first.statusCode).toBe(200);
		expect(first.body).toBe("one-two-three");
		expect(first.headers["content-length"]).toBe("13");
		expect(first.headers.etag).toBe('"1.2.3/hitchquill.zip"');
		const again = await app.inject({
			method: "GET",
			url: assetUrl,
			headers: { "if-none-match": first.headers.etag as string },
		});
		expect(again.statusCode).toBe(304);
		expect(fetches).toBe(1);
	});

	it("bounds how many builds are sent at once", async () => {
		setEnv("HITCHQUILL_UPDATE_MAX_CONCURRENT_DOWNLOADS", "1");
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		app = createApp({
			authOptions: authOptions(),
			updateConfig: config,
			updateFetch: streaming(["slow"], gate),
		});
		const slow = app.inject({ method: "GET", url: assetUrl });
		await new Promise((resolve) => setTimeout(resolve, 50));
		const second = await app.inject({
			method: "GET",
			url: "/v1/updates/assets/1.2.4/other.zip",
		});
		expect(second.statusCode).toBe(503);
		expect(second.headers["retry-after"]).toBe("5");
		release();
		expect((await slow).statusCode).toBe(200);
		// The slot is free again.
		const third = await app.inject({ method: "GET", url: assetUrl });
		expect(third.statusCode).toBe(200);
	});

	it("never writes an attacker's Host header into the install script in production", async () => {
		setEnv("NODE_ENV", "production");
		setEnv(
			"HITCHQUILL_OIDC_REDIRECT_URI",
			"https://hitchquill.example.test/auth/callback",
		);
		app = createApp({
			authOptions: authOptions(),
			updateConfig: { gitlabApiUrl: "", projectId: "" },
			operationalRepository: new InMemoryOperationalRepository(
				() => new Date(),
			),
		});
		const response = await app.inject({
			method: "GET",
			url: "/install",
			headers: { host: "evil.example" },
		});
		expect(response.statusCode).toBe(200);
		expect(response.body).toContain(
			"https://hitchquill.example.test/download/macos",
		);
		expect(response.body).not.toContain("evil.example");
	});

	it("refuses a Host header that is not a host name outside production", async () => {
		const instance = server();
		const response = await instance.inject({
			method: "GET",
			url: "/install",
			headers: { host: "a;b" },
		});
		expect(response.statusCode).toBe(400);
	});
});

describe("low-severity hardening", () => {
	it("answers a server error without its detail, and keeps the detail in the log", async () => {
		class Failing extends InMemoryOperationalRepository {
			override async listResources<T>(): Promise<never> {
				throw new Error("connection to server at 10.1.2.3:5432 refused");
			}
		}
		const instance = server(
			{},
			{ operationalRepository: new Failing(() => new Date()) },
		);
		const response = await instance.inject({
			method: "GET",
			url: "/v1/memories",
			headers: operator(),
		});
		expect(response.statusCode).toBe(500);
		expect(response.body).not.toContain("10.1.2.3");
		expect(response.json()).toMatchObject({ error: "internal error" });
	});

	it("still tells a client its own mistake", async () => {
		const instance = server();
		const response = await instance.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: { ...alice(), "content-type": "application/json" },
			payload: "{not json",
		});
		expect(response.statusCode).toBe(400);
	});

	it("rejects a non-numeric If-Match instead of failing", async () => {
		const instance = server();
		const response = await instance.inject({
			method: "PUT",
			url: "/v1/policies/team-a",
			headers: { ...admin(), "if-match": '"abc"' },
			payload: {},
		});
		expect(response.statusCode).toBe(400);
	});

	it("lets an admin take down another person's private artifact", async () => {
		const instance = server();
		const created = await instance.inject({
			method: "POST",
			url: "/v1/artifacts",
			headers: alice(),
			payload: page,
		});
		const { id } = created.json();
		const bystander = await instance.inject({
			method: "DELETE",
			url: `/v1/artifacts/${id}`,
			headers: as({ oid: "bob" }),
		});
		expect(bystander.statusCode).toBe(404);
		const moderated = await instance.inject({
			method: "DELETE",
			url: `/v1/artifacts/${id}`,
			headers: admin(),
		});
		expect(moderated.statusCode).toBe(200);
		expect(moderated.json()).toEqual({ id, deleted: true });
	});
});
