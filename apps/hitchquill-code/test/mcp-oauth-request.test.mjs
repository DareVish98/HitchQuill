import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "../../../node_modules/esbuild/lib/main.js";

const source = await readFile(
	new URL("../extension/src/mcpOAuthRequest.ts", import.meta.url),
	"utf8",
);
const compiled = await transform(source, {
	loader: "ts",
	format: "esm",
	target: "node20",
});
const { addMcpAuthorizationParameters } = await import(
	`data:text/javascript;base64,${Buffer.from(compiled.code).toString("base64")}`
);

test("Atlassian MCP uses its resource indicator and offline consent without an invented audience", () => {
	const url = new URL("https://auth.atlassian.com/authorize");
	addMcpAuthorizationParameters(
		url,
		new URL("https://mcp.atlassian.com/v2/mcp"),
		[
			"read:jira:agent-interface",
			"write:jira:agent-interface",
			"offline_access",
		],
	);
	assert.equal(
		url.searchParams.get("resource"),
		"https://mcp.atlassian.com/v2/mcp",
	);
	assert.equal(
		url.searchParams.get("scope"),
		"read:jira:agent-interface write:jira:agent-interface offline_access",
	);
	assert.equal(url.searchParams.get("prompt"), "consent");
	assert.equal(url.searchParams.has("audience"), false);
});

test("servers without an offline scope do not get a consent override", () => {
	const url = new URL("https://issuer.example/authorize?existing=1");
	addMcpAuthorizationParameters(url, undefined, ["mcp"]);
	assert.equal(url.searchParams.get("existing"), "1");
	assert.equal(url.searchParams.get("scope"), "mcp");
	assert.equal(url.searchParams.has("prompt"), false);
	assert.equal(url.searchParams.has("resource"), false);
});

test("Atlassian v2 sign-in also asks for the Confluence scopes the catalog entry advertises", async () => {
	const oauth = await readFile(
		new URL("../extension/src/mcpOAuth.ts", import.meta.url),
		"utf8",
	);
	for (const scope of [
		"read:me",
		"read:account",
		"read:confluence:agent-interface",
		"write:confluence:agent-interface",
		"search:confluence:agent-interface",
		"read:jira:agent-interface",
		"offline_access",
	])
		assert.ok(oauth.includes(`"${scope}"`), scope);
});
