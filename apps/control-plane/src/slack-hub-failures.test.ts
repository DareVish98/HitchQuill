import { describe, expect, it } from "vitest";
import { databricksRefresher } from "./cloud-connections.js";
import { chatGone, readableFailure } from "./slack-hub.js";

describe("a Slack request that failed", () => {
	it("starts a new DM chat only when the old one is gone", () => {
		expect(chatGone("That chat is not here any more")).toBe(true);
		expect(chatGone("session not found")).toBe(true);
		expect(
			chatGone(
				'HitchQuill could not use the selected model: provider discovery returned 401: {"code":"model_sign_in_needed"}',
			),
		).toBe(false);
	});

	it("says what to do when the cloud has no models", () => {
		expect(
			readableFailure(
				'provider discovery returned 401: {"error":"Sign in to Databricks to use models here.","code":"model_sign_in_needed"}',
			),
		).toMatch(/Library → Sign-ins → Databricks/);
		expect(readableFailure("something else")).toBe("something else");
	});
});

describe("renewing a Databricks sign-in", () => {
	const answer = (status: number, body: unknown) =>
		databricksRefresher(
			async () => new Response(JSON.stringify(body), { status }),
		)("https://db.example.test", "client", "refresh");

	it("asks to sign in again when Databricks refuses the grant", async () => {
		await expect(
			answer(400, { error: "invalid_grant" }),
		).resolves.toMatchObject({ ok: false, permanent: true });
		await expect(answer(401, {})).resolves.toMatchObject({
			ok: false,
			permanent: true,
		});
	});

	it("keeps the sign-in through any other refusal", async () => {
		await expect(
			answer(400, { error: "temporarily_unavailable" }),
		).resolves.toMatchObject({ ok: false, permanent: false });
	});
});
