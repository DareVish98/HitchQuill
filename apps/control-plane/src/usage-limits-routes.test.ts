import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { clientScopeAllows } from "./auth.js";
import { isAdminOnly, isUserMutationRoute } from "./request-policy.js";

describe("who may reach the usage-limit routes", () => {
	it("keeps the settings routes admin-only and the person's own routes open", () => {
		expect(
			isAdminOnly("/v1/admin/usage-limits", "/v1/admin/usage-limits"),
		).toBe(true);
		for (const path of [
			"/v1/admin/usage-limits/people",
			"/v1/admin/usage-limits/people/:userId",
		])
			expect(isAdminOnly(path, path)).toBe(true);
		// Odd spellings of the path do not make it less restricted.
		expect(isAdminOnly(undefined, "/v1/%61dmin/usage-limits")).toBe(true);
		expect(isAdminOnly("/v1/budget/status", "/v1/budget/status")).toBe(false);
		expect(isUserMutationRoute("/v1/budget/requests")).toBe(true);
		expect(isUserMutationRoute("/v1/budget/alerts/:level/dismiss")).toBe(true);
	});

	it("lets the app's usage token read status, request and dismiss, and nothing wider", () => {
		const usage = ["usage"];
		expect(clientScopeAllows(usage, "GET", "/v1/budget/status")).toBe(true);
		expect(clientScopeAllows(usage, "POST", "/v1/budget/requests")).toBe(true);
		expect(
			clientScopeAllows(usage, "POST", "/v1/budget/alerts/95/dismiss"),
		).toBe(true);
		// A token without the usage scope gets none of it.
		expect(clientScopeAllows(["catalog"], "GET", "/v1/budget/status")).toBe(
			false,
		);
		expect(
			clientScopeAllows(["artifacts"], "POST", "/v1/budget/requests"),
		).toBe(false);
		const id = "0b7d3d0e-5f5b-4c43-8a3f-1d6f1f6f2a11";
		expect(
			clientScopeAllows(usage, "POST", `/v1/budget/requests/${id}/cancel`),
		).toBe(true);
		expect(
			clientScopeAllows(usage, "POST", "/v1/budget/requests/x/cancel"),
		).toBe(false);
		expect(
			clientScopeAllows(
				["catalog"],
				"POST",
				`/v1/budget/requests/${id}/cancel`,
			),
		).toBe(false);
		// The app checks the limit before each model call, with its own token.
		expect(clientScopeAllows(usage, "POST", "/v1/usage/preflight")).toBe(true);
		expect(clientScopeAllows(["catalog"], "POST", "/v1/usage/preflight")).toBe(
			false,
		);
		expect(
			clientScopeAllows(["artifacts"], "POST", "/v1/usage/preflight"),
		).toBe(false);
		expect(clientScopeAllows(usage, "GET", "/v1/usage/preflight")).toBe(false);
		expect(clientScopeAllows(usage, "POST", "/v1/usage/preflight/extra")).toBe(
			false,
		);
		// Reporting what a request really used, to replace the estimate it reserved.
		expect(
			clientScopeAllows(usage, "POST", "/v1/usage/reservations/settle"),
		).toBe(true);
		expect(
			clientScopeAllows(["catalog"], "POST", "/v1/usage/reservations/settle"),
		).toBe(false);
		expect(
			clientScopeAllows(usage, "GET", "/v1/usage/reservations/settle"),
		).toBe(false);
		expect(clientScopeAllows(usage, "POST", "/v1/usage/reservations")).toBe(
			false,
		);
		// Not the admin settings, not other methods, not odd level segments.
		expect(clientScopeAllows(usage, "GET", "/v1/admin/usage-limits")).toBe(
			false,
		);
		expect(clientScopeAllows(usage, "PUT", "/v1/admin/usage-limits")).toBe(
			false,
		);
		expect(clientScopeAllows(usage, "PUT", "/v1/budget/requests")).toBe(false);
		expect(clientScopeAllows(usage, "POST", "/v1/budget/status")).toBe(false);
		expect(
			clientScopeAllows(usage, "POST", "/v1/budget/alerts/abc/dismiss"),
		).toBe(false);
		expect(
			clientScopeAllows(usage, "POST", "/v1/budget/alerts/95/dismiss/extra"),
		).toBe(false);
		// The approval queue stays with admins.
		expect(clientScopeAllows(usage, "POST", "/v1/budget-bumps/x/actions")).toBe(
			false,
		);
	});
});

describe("usage-limit routes without a database", () => {
	let app: FastifyInstance;
	beforeEach(async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-usage-limits-"));
		app = createApp({
			eventStorePath: join(root, "events.json"),
			authOptions: { allowDevelopmentBypass: true },
		});
	});
	afterEach(async () => app.close());

	const send = (
		method: "GET" | "POST" | "PUT",
		url: string,
		payload?: unknown,
	) =>
		app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });

	it("answers 503 when the budget store is unavailable", async () => {
		for (const [method, url, payload] of [
			["GET", "/v1/budget/status", undefined],
			["POST", "/v1/budget/alerts/95/dismiss", {}],
			["GET", "/v1/admin/usage-limits", undefined],
		] as const) {
			const response = await send(method, url, payload);
			expect(response.statusCode, `${method} ${url}`).toBe(503);
			expect(response.json()).toEqual({ error: "budget store unavailable" });
		}
	});

	it("rejects a request that tries to choose its own duration or amount", async () => {
		const valid = {
			idempotencyKey: "k1",
			amountMicros: "200000000",
			reason: "Finishing the migration",
		};
		// A client cannot choose how long a bump lasts: the server fills that in.
		for (const extra of [
			{ expiresAt: "2026-12-31T00:00:00.000Z" },
			{ permanent: true },
			{ periodType: "daily" },
		])
			expect(
				(await send("POST", "/v1/budget/requests", { ...valid, ...extra }))
					.statusCode,
			).toBe(400);
		for (const bad of [
			{ ...valid, amountMicros: "0" },
			{ ...valid, amountMicros: "12.5" },
			{ ...valid, amountMicros: "-100" },
			{ ...valid, reason: "no" },
			{ ...valid, idempotencyKey: "" },
		])
			expect((await send("POST", "/v1/budget/requests", bad)).statusCode).toBe(
				400,
			);
		// A well-formed request reaches the store, which is unavailable here.
		expect((await send("POST", "/v1/budget/requests", valid)).statusCode).toBe(
			503,
		);
	});

	it("rejects settings that are out of order or out of range", async () => {
		const settings = {
			enabled: true,
			startingLimitMicros: "400000000",
			requestAmountsMicros: ["100000000", "200000000"],
			autoApproveMaxLimitMicros: "800000000",
			minRequestPercent: 40,
		};
		expect((await send("PUT", "/v1/admin/usage-limits", {})).statusCode).toBe(
			400,
		);
		for (const body of [
			{
				developer: {
					...settings,
					requestAmountsMicros: ["200000000", "100000000"],
				},
			},
			{ developer: { ...settings, minRequestPercent: 100 } },
			{ business: { ...settings, startingLimitMicros: "0" } },
			{
				shared: {
					firstWarningPercent: 95,
					secondWarningPercent: 85,
					showRequestAction: true,
				},
			},
			{
				shared: {
					firstWarningPercent: 40,
					secondWarningPercent: 85,
					showRequestAction: true,
				},
			},
			{ developer: settings, surprise: true },
		])
			expect(
				(await send("PUT", "/v1/admin/usage-limits", body)).statusCode,
				JSON.stringify(body),
			).toBe(400);
		// Valid settings pass validation and reach the (absent) store.
		expect(
			(await send("PUT", "/v1/admin/usage-limits", { developer: settings }))
				.statusCode,
		).toBe(503);
	});

	it("takes a settlement only in the shape it expects", async () => {
		const valid = {
			idempotencyKey: "gate:run-1:call-1",
			providerId: "databricks",
			modelId: "databricks-claude-opus-5-5",
			inputTokens: 100_000,
			outputTokens: 1_000,
		};
		for (const bad of [
			{ ...valid, inputTokens: -1 },
			{ ...valid, outputTokens: 1.5 },
			{ ...valid, cachedInputTokens: -5 },
			{ ...valid, idempotencyKey: "" },
			{ ...valid, modelId: "" },
			{ ...valid, userId: "someone-else" },
			{ ...valid, costMicros: "0" },
		])
			expect(
				(await send("POST", "/v1/usage/reservations/settle", bad)).statusCode,
				JSON.stringify(bad),
			).toBe(400);
		// Well formed, it reaches the store, which is unavailable here.
		expect(
			(await send("POST", "/v1/usage/reservations/settle", valid)).statusCode,
		).toBe(503);
	});

	it("takes a person's limit only as whole micros above zero, or null", async () => {
		const url =
			"/v1/admin/usage-limits/people/00000000-aaaa-4bbb-8ccc-000000000001";
		for (const bad of [
			{ limitMicros: "0" },
			{ limitMicros: "-5" },
			{ limitMicros: "12.5" },
			{ limitMicros: 400_000_000 },
			{ limitMicros: "" },
			{ limitMicros: "99999999999999" },
			{},
			{ limitMicros: "400000000", someoneElse: true },
			{ limitMicros: "400000000", expectedVersion: -1 },
		])
			expect(
				(await send("PUT", url, bad)).statusCode,
				JSON.stringify(bad),
			).toBe(400);
		// Well formed (a limit, or null to follow the edition), it reaches the store.
		for (const good of [
			{ limitMicros: "400000000" },
			{ limitMicros: null },
			{ limitMicros: "1000000000000", expectedVersion: 3 },
		])
			expect(
				(await send("PUT", url, good)).statusCode,
				JSON.stringify(good),
			).toBe(503);
		expect((await send("GET", url)).statusCode).toBe(503);
		expect(
			(await send("GET", "/v1/admin/usage-limits/people")).statusCode,
		).toBe(503);
	});

	it("refuses a non-numeric alert level", async () => {
		expect(
			(await send("POST", "/v1/budget/alerts/abc/dismiss", {})).statusCode,
		).toBe(400);
		expect(
			(await send("POST", "/v1/budget/alerts/101/dismiss", {})).statusCode,
		).toBe(400);
	});
});
