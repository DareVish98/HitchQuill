import { generateKeyPairSync, sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { createApp } from "./app.js";
import type { AuthOptions } from "./auth.js";

/** A signed-token harness for the security regression tests: a real RS256 key,
 * a tiny OIDC discovery/JWKS stub, and `as(claims)` to make a request header. */
export const issuer = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const encoded = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

export function token(
	claims: Record<string, unknown>,
	kid = "test-key",
): string {
	const header = encoded({ alg: "RS256", kid });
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

export const as = (claims: Record<string, unknown>) => ({
	authorization: `Bearer ${token(claims)}`,
});

export type Fetches = string[];

export function authOptions(
	extra: Partial<AuthOptions> = {},
	fetches: Fetches = [],
): AuthOptions {
	return {
		issuer,
		audience: "hitchquill-control-plane",
		tenantId: "tenant-1",
		clientId: "client-1",
		redirectUri: "https://hitchquill.example.test/auth/callback",
		cookieKey: Buffer.alloc(32, 7).toString("base64"),
		fetch: (async (input) => {
			const url = String(input);
			fetches.push(url);
			return url.endsWith("openid-configuration")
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
					);
		}) as typeof fetch,
		...extra,
	};
}

/** Every registered route as `{ method, pattern }`, read from Fastify's route
 * tree (HEAD and OPTIONS are skipped). Patterns keep their `:param` segments. */
export function registeredRoutes(
	app: FastifyInstance,
): Array<{ method: string; pattern: string }> {
	const out: Array<{ method: string; pattern: string }> = [];
	const stack: string[] = [];
	for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
		const match = /^((?:[│ ]{3} | {4})*)[├└]── (.*?) \(([^)]*)\)$/.exec(line);
		if (!match) continue;
		const level = (match[1] ?? "").length / 4;
		stack.length = level;
		stack[level] = match[2] ?? "";
		const pattern = stack.join("");
		for (const method of (match[3] ?? "").split(",").map((m) => m.trim()))
			if (method && method !== "HEAD" && method !== "OPTIONS")
				out.push({ method, pattern });
	}
	return out;
}

/** Log lines written by apps built with {@link build}; clear it per test. */
export const logLines: string[] = [];

export function build(
	extra: Partial<AuthOptions> = {},
	options: Parameters<typeof createApp>[0] = {},
	fetches: Fetches = [],
): FastifyInstance {
	return createApp({
		authOptions: authOptions(extra, fetches),
		logStream: { write: (line) => void logLines.push(line) },
		...options,
	});
}
