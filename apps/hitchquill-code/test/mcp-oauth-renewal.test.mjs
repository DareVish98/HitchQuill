import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
// The cross-window lock writes under ~/.hitchquill; keep it out of the real home.
process.env.HOME = mkdtempSync(path.join(tmpdir(), "mcp-renewal-"));
const require = createRequire(import.meta.url);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/mcpOAuth.ts"),
	],
	bundle: true,
	platform: "node",
	format: "cjs",
	external: ["vscode"],
	write: false,
});
const module = { exports: {} };
new Function("require", "module", "exports", output.outputFiles[0].text)(
	(name) => (name === "vscode" ? {} : require(name)),
	module,
	module.exports,
);
const { adminSignInIsTrusted, callbackServer, mcpOAuthTokenStatus } =
	module.exports;

const resource = "https://mcp.example.com/mcp";
const saved = (over = {}) =>
	JSON.stringify({
		issuer: "https://auth.example.com",
		tokenEndpoint: "https://auth.example.com/token",
		clientId: "client",
		accessToken: "old-access",
		refreshToken: "old-refresh",
		expiresAt: Date.now() - 1_000,
		resource,
		...over,
	});

function secretsWith(value, { failStore = false } = {}) {
	const values = new Map([["hitchquill.mcp.oauth.srv", value]]);
	return {
		values,
		get: async (key) => values.get(key),
		store: async (key, next) => {
			if (failStore) throw new Error("keychain said no");
			values.set(key, next);
		},
	};
}

const realFetch = globalThis.fetch;
function answerWith(make) {
	globalThis.fetch = async () => make();
}
const reply = (status, body) => () =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
const ok = (body) => reply(200, body);
const refused = (error) => reply(400, { error });

test("automatic browser sign-ins are throttled across restarts and the rest are one notice", () => {
	// Every launch opened a browser tab for each server that could not renew.
	const source = readFileSync(
		path.join(root, "apps/hitchquill-code/extension/src/extension.ts"),
		"utf8",
	);
	assert.match(source, /MCP_SIGN_IN_PER_SERVER_MS = 24 \* 60 \* 60 \* 1_000/);
	assert.match(source, /MCP_SIGN_IN_ANY_SERVER_MS = 10 \* 60 \* 1_000/);
	assert.match(source, /context\.globalState\.update\(MCP_AUTO_SIGN_IN_KEY/);
	assert.match(source, /noteMcpNeedsSignIn\(id, context, output\);\s*return;/);
	assert.match(source, /"Manage MCP Servers"/);
	assert.match(source, /logMcpTokenReason\(output, id, status\)/);
	// The per-server "could not reconnect" popup is gone: it is the one notice.
	assert.doesNotMatch(source, /Could not reconnect \$\{id\} automatically/);
});

test("an expired token with no refresh token says why it needs a sign-in", async () => {
	const status = await mcpOAuthTokenStatus(
		"srv",
		secretsWith(saved({ refreshToken: undefined })),
		resource,
	);
	assert.equal(status.state, "auth-required");
	assert.match(status.reason, /never issued a refresh token/);
});

test("a refresh token the server rejects is reported as revoked, expired or used", async () => {
	answerWith(refused("invalid_grant"));
	const status = await mcpOAuthTokenStatus(
		"srv",
		secretsWith(saved()),
		resource,
	);
	assert.equal(status.state, "auth-required");
	assert.match(status.reason, /revoked, expired or already used/);
});

test("an expired token is renewed without any sign-in", async () => {
	answerWith(
		ok({
			access_token: "new-access",
			refresh_token: "new-refresh",
			expires_in: 3600,
		}),
	);
	const secrets = secretsWith(saved());
	const status = await mcpOAuthTokenStatus("srv", secrets, resource);
	assert.equal(status.state, "valid");
	assert.equal(status.token, "new-access");
	assert.equal(status.reason, undefined);
	assert.equal(
		JSON.parse(secrets.values.get("hitchquill.mcp.oauth.srv")).refreshToken,
		"new-refresh",
	);
});

test("a renewed token that cannot be saved is kept and saved on the next call", async () => {
	// The old refresh token is spent on servers that rotate them: dropping the
	// new one would force a browser sign-in for nothing.
	answerWith(
		ok({
			access_token: "kept-access",
			refresh_token: "kept-refresh",
			expires_in: 3600,
		}),
	);
	const refusing = secretsWith(saved(), { failStore: true });
	const first = await mcpOAuthTokenStatus("srv", refusing, resource);
	assert.equal(first.state, "valid");
	assert.equal(first.token, "kept-access");
	assert.match(first.reason, /could not save it/);

	// The keychain works again, and the server would now refuse the old token.
	answerWith(refused("invalid_grant"));
	const working = secretsWith(saved());
	const second = await mcpOAuthTokenStatus("srv", working, resource);
	assert.equal(second.state, "valid");
	assert.equal(second.token, "kept-access");
	assert.equal(
		JSON.parse(working.values.get("hitchquill.mcp.oauth.srv")).refreshToken,
		"kept-refresh",
	);
});

test("an admin's connector signs in without the 'open this external website?' question, nobody else's does", () => {
	const resource = new URL("https://mcp.atlassian.com/v1/mcp");
	const sameSite = new URL("https://auth.atlassian.com/authorize?x=1");
	// Catalog servers (the prefix only the catalog writes) with a sign-in page on their own site.
	assert.equal(
		adminSignInIsTrusted("catalog-atlassian", resource, sameSite),
		true,
	);
	assert.equal(
		adminSignInIsTrusted(
			"catalog-atlassian",
			resource,
			new URL("https://mcp.atlassian.com/authorize"),
		),
		true,
	);
	// A server the person added themselves still asks.
	assert.equal(adminSignInIsTrusted("atlassian", resource, sameSite), false);
	// A catalog server whose sign-in page is on another site still asks.
	assert.equal(
		adminSignInIsTrusted(
			"catalog-atlassian",
			resource,
			new URL("https://login.evil.example/authorize"),
		),
		false,
	);
	// And only over https.
	assert.equal(
		adminSignInIsTrusted(
			"catalog-atlassian",
			resource,
			new URL("http://auth.atlassian.com/authorize"),
		),
		false,
	);
});

test("the local link redirects to the sign-in page once and then refuses", async () => {
	const callback = await callbackServer();
	// Closing it rejects the pending code, as the real sign-in expects.
	void callback.code.catch(() => undefined);
	try {
		const link = callback.startUrl("https://auth.atlassian.com/authorize?x=1");
		assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/start\?t=/);
		const first = await realFetch(link, { redirect: "manual" });
		assert.equal(first.status, 302);
		assert.equal(
			first.headers.get("location"),
			"https://auth.atlassian.com/authorize?x=1",
		);
		const again = await realFetch(link, { redirect: "manual" });
		assert.equal(again.status, 400, "the link works once");
		const guessed = await realFetch(link.replace(/t=.*/, "t=guess"), {
			redirect: "manual",
		});
		assert.equal(guessed.status, 400);
	} finally {
		callback.close();
	}
});

test("the sign-in page is reached through a one-time local link, not opened directly", () => {
	const source = readFileSync(
		path.join(root, "apps/hitchquill-code/extension/src/mcpOAuth.ts"),
		"utf8",
	);
	assert.match(source, /parsed\.pathname === "\/start"/);
	assert.match(
		source,
		/hop = undefined;\s*response\.writeHead\(302, \{ location: target \}\)/,
	);
	assert.match(
		source,
		/adminSignInIsTrusted\(input\.id, resource, authUrl\)\s*\? callback\.startUrl\(authUrl\.toString\(\)\)/,
	);
});
