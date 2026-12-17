import { describe, expect, it } from "vitest";
import { GitTokenSource } from "./git-token.js";

type Call = { url: string; body: URLSearchParams };

function fakeGitLab(
	responses: Array<{ status?: number; body?: unknown } | Error>,
) {
	const calls: Call[] = [];
	const fetch = (async (url: string, init: RequestInit) => {
		calls.push({ url, body: init.body as URLSearchParams });
		const next = responses.shift();
		if (!next) throw new Error("no more responses");
		if (next instanceof Error) throw next;
		return new Response(JSON.stringify(next.body ?? {}), {
			status: next.status ?? 200,
		});
	}) as unknown as typeof globalThis.fetch;
	return { fetch, calls };
}

const oauth = {
	refreshToken: "refresh-1",
	clientId: "glab-app",
	expiresAt: "2030-01-01T02:00:00.000Z",
};
const T0 = Date.parse("2030-01-01T00:00:00.000Z");

function source(
	responses: Parameters<typeof fakeGitLab>[0],
	overrides: { now?: () => number; oauth?: typeof oauth | undefined } = {},
) {
	const gitlab = fakeGitLab(responses);
	const tokens = new GitTokenSource({
		token: "access-1",
		oauth: "oauth" in overrides ? overrides.oauth : oauth,
		fetch: gitlab.fetch,
		now: overrides.now ?? (() => T0),
	});
	tokens.setOrigin("https://gitlab.example");
	return { tokens, gitlab };
}

describe("GitTokenSource", () => {
	it("does nothing while the token has plenty of time left", async () => {
		const { tokens, gitlab } = source([]);
		await tokens.renewIfDue();
		expect(gitlab.calls).toHaveLength(0);
		expect(tokens.current()).toBe("access-1");
	});

	it("renews near expiry, to the repository's host, and keeps the new pair", async () => {
		let now = Date.parse("2030-01-01T01:55:00.000Z");
		const { tokens, gitlab } = source(
			[
				{
					body: {
						access_token: "access-2",
						refresh_token: "refresh-2",
						expires_in: 7200,
					},
				},
				{ body: { access_token: "access-3", refresh_token: "refresh-3" } },
			],
			{ now: () => now },
		);
		await tokens.renewIfDue();
		expect(tokens.current()).toBe("access-2");
		expect(gitlab.calls[0]?.url).toBe("https://gitlab.example/oauth/token");
		expect(Object.fromEntries(gitlab.calls[0]?.body ?? [])).toEqual({
			grant_type: "refresh_token",
			client_id: "glab-app",
			refresh_token: "refresh-1",
		});
		// Two hours on, the next renewal uses the refresh token it was given.
		now += 7200_000 - 60_000;
		await tokens.renewIfDue();
		expect(gitlab.calls[1]?.body.get("refresh_token")).toBe("refresh-2");
		expect(tokens.current()).toBe("access-3");
	});

	it("shares one request between concurrent renewals", async () => {
		const { tokens, gitlab } = source([
			{ body: { access_token: "a2", refresh_token: "r2", expires_in: 100 } },
		]);
		const results = await Promise.all([tokens.renew(), tokens.renew()]);
		expect(results).toEqual([true, true]);
		expect(gitlab.calls).toHaveLength(1);
	});

	it("keeps the old token when GitLab refuses or is unreachable", async () => {
		const { tokens } = source([{ status: 400 }, new Error("down")]);
		expect(await tokens.renew()).toBe(false);
		expect(await tokens.renew()).toBe(false);
		expect(tokens.current()).toBe("access-1");
	});

	it("keeps the refresh token when GitLab does not send a new one", async () => {
		const { tokens, gitlab } = source([
			{ body: { access_token: "a2", expires_in: 100 } },
			{ body: { access_token: "a3", expires_in: 100 } },
		]);
		await tokens.renew();
		await tokens.renew();
		expect(gitlab.calls[1]?.body.get("refresh_token")).toBe("refresh-1");
	});

	it("cannot renew a plain token, or before it knows the host", async () => {
		const plain = source([], { oauth: undefined });
		expect(plain.tokens.renewable).toBe(false);
		expect(await plain.tokens.renew()).toBe(false);
		const gitlab = fakeGitLab([]);
		const noHost = new GitTokenSource({
			token: "t",
			oauth,
			fetch: gitlab.fetch,
		});
		expect(await noHost.renew()).toBe(false);
		expect(gitlab.calls).toHaveLength(0);
	});

	it("does not renew proactively when the expiry is unknown", async () => {
		const { tokens, gitlab } = source([], {
			oauth: { refreshToken: "r", clientId: "c" } as never,
		});
		await tokens.renewIfDue();
		expect(gitlab.calls).toHaveLength(0);
	});
});
