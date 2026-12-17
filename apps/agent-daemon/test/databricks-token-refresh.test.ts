import { beforeEach, describe, expect, it } from "vitest";
import { ProviderRuntime, resetDatabricksUserSignIn } from "../src/provider.js";

// The organisation rate tables the price lookup reads (none by default).
process.env.HITCHQUILL_DATABRICKS_COST_HISTORY_TABLE =
	"main.billing.cost_history";
process.env.HITCHQUILL_DATABRICKS_MODEL_PRICING_TABLE =
	"main.billing.model_pricing";

const jsonResponse = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});

const profile = (workspaceUrl: string) => ({
	kind: "databricks" as const,
	id: "refresh",
	workspaceUrl,
	apiMode: "serving-endpoints" as const,
	auth: {
		type: "databricks-oauth-user" as const,
		clientId: "databricks-cli",
		refreshToken: "kept",
	},
});

beforeEach(() => resetDatabricksUserSignIn());

/** A runtime whose token endpoint answers from `answer`, in order. */
function runtime(
	answer: (call: number, init?: RequestInit) => Response | Promise<Response>,
) {
	const needed: string[] = [];
	const sent: string[] = [];
	let calls = 0;
	const instance = new ProviderRuntime(
		async (url, init) => {
			if (!String(url).endsWith("/oidc/v1/token"))
				return jsonResponse({ status: { state: "SUCCEEDED" }, result: {} });
			sent.push(
				String(new URLSearchParams(String(init?.body)).get("refresh_token")),
			);
			return answer(calls++, init);
		},
		undefined,
		undefined,
		undefined,
		(reason) => needed.push(reason),
	);
	return { instance, needed, sent };
}

const read = (instance: ProviderRuntime, host: string) =>
	instance.listModelPrices(profile(host), "0123456789abcdef");

describe("refreshing the Databricks sign-in", () => {
	for (const status of [429, 403, 408]) {
		it(`keeps the sign-in when the service answers ${status}`, async () => {
			const { instance, needed, sent } = runtime((call) =>
				call === 0
					? jsonResponse({ error: "slow_down" }, status)
					: jsonResponse({ access_token: "ok", expires_in: 3600 }),
			);
			const host = `https://rate-${status}.example.com`;
			await expect(read(instance, host)).rejects.toThrow(/unavailable/);
			// Before: the refresh token was deleted and the user had to sign in again.
			expect(needed).toEqual([]);
			await read(instance, host);
			expect(sent).toEqual(["kept", "kept"]);
		});
	}

	it("keeps the sign-in when a 400 is about something other than the token", async () => {
		const { instance, needed, sent } = runtime((call) =>
			call === 0
				? jsonResponse({ error: "invalid_request" }, 400)
				: jsonResponse({ access_token: "ok", expires_in: 3600 }),
		);
		const host = "https://other-400.example.com";
		await expect(read(instance, host)).rejects.toThrow(/answered 400/);
		expect(needed).toEqual([]);
		await read(instance, host);
		expect(sent).toEqual(["kept", "kept"]);
	});

	it("ends the sign-in when the token itself is rejected", async () => {
		for (const [index, [status, error]] of (
			[
				[400, "invalid_grant"],
				[401, "invalid_client"],
				[401, undefined],
			] as const
		).entries()) {
			resetDatabricksUserSignIn();
			const { instance, needed } = runtime(() =>
				jsonResponse(error ? { error } : {}, status),
			);
			await expect(
				read(instance, `https://dead-${index}.example.com`),
			).rejects.toThrow(/sign-in expired/);
			expect(needed).toEqual(["expired"]);
		}
	});

	it("never waits longer than a timeout for the token service", async () => {
		const signals: Array<AbortSignal | null | undefined> = [];
		const { instance } = runtime((_call, init) => {
			signals.push(init?.signal);
			return jsonResponse({ access_token: "ok", expires_in: 3600 });
		});
		await read(instance, "https://timeout.example.com");
		// Before: no signal at all, so a hung connection held every run.
		expect(signals[0]).toBeInstanceOf(AbortSignal);
	});
});
