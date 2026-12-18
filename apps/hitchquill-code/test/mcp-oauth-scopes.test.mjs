import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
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
const { requestedScopes } = module.exports;

test("a refresh token is requested whenever the authorization server offers one", () => {
	const url = new URL("https://mcp.example.com/mcp");
	assert.deepEqual(
		requestedScopes(url, [], null, undefined, ["openid", "offline_access"]),
		["offline_access"],
	);
	// Nothing to ask for when the server does not offer it.
	assert.deepEqual(requestedScopes(url, [], null, undefined, ["openid"]), []);
	// A scope the MCP server's own list does not allow is never added.
	assert.deepEqual(
		requestedScopes(url, [], null, { scopes_supported: ["mcp"] }, [
			"offline_access",
		]),
		["mcp"],
	);
	assert.deepEqual(
		requestedScopes(url, ["mcp"], null, undefined, ["offline_access"]),
		["mcp", "offline_access"],
	);
});

test("with no scope named, the scopes the server lists are asked for", () => {
	// A server behind Entra ID lists its API scope; asking for offline_access
	// alone is refused there.
	const url = new URL("https://search.example.com/mcp/mcp");
	const listed = [
		"openid",
		"profile",
		"email",
		"offline_access",
		"api://00000000-0000-0000-0000-000000000001/search.default",
	];
	assert.deepEqual(
		requestedScopes(url, [], null, { scopes_supported: listed }, listed),
		listed,
	);
	// A scope named in the challenge still wins.
	assert.deepEqual(
		requestedScopes(
			url,
			[],
			'Bearer scope="read"',
			{ scopes_supported: listed },
			listed,
		),
		["read", "offline_access"],
	);
});

test("servers in the user's own config are trusted, and sign-in is tried once", () => {
	const extension = readFileSync(
		path.join(root, "apps/hitchquill-code/extension/src/extension.ts"),
		"utf8",
	);
	assert.match(
		extension,
		/trusted: vscode\.workspace\.isTrusted \|\| scope === "user"/,
	);
	assert.match(
		extension,
		/if \(automaticMcpSignInAttempts\.has\(key\)\) return;/,
	);
	assert.doesNotMatch(extension, /AUTOMATIC_MCP_SIGN_IN_COOLDOWN_MS/);
});
