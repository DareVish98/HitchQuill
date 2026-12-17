import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "../../../node_modules/esbuild/lib/main.js";

const source = await readFile(
	new URL("../extension/src/mcpOAuthMetadata.ts", import.meta.url),
	"utf8",
);
const compiled = await transform(source, {
	loader: "ts",
	format: "esm",
	target: "node20",
});
const { authorizationServerMetadataUrls, isMissingMetadata } = await import(
	`data:text/javascript;base64,${Buffer.from(compiled.code).toString("base64")}`
);

test("a root issuer has only the standard metadata address", () => {
	assert.deepEqual(
		authorizationServerMetadataUrls(new URL("https://issuer.example/")).map(
			String,
		),
		["https://issuer.example/.well-known/oauth-authorization-server"],
	);
});

test("a path issuer tries RFC 8414 first, then under the issuer", () => {
	assert.deepEqual(
		authorizationServerMetadataUrls(
			new URL("https://internal.example.com/mcp"),
		).map(String),
		[
			"https://internal.example.com/.well-known/oauth-authorization-server/mcp",
			"https://internal.example.com/mcp/.well-known/oauth-authorization-server",
		],
	);
	// A trailing slash on the issuer does not double up.
	assert.equal(
		authorizationServerMetadataUrls(new URL("https://h.example/mcp/"))[1].href,
		"https://h.example/mcp/.well-known/oauth-authorization-server",
	);
});

test("only a 404 falls through to the next address", () => {
	assert.equal(
		isMissingMetadata(new Error("MCP OAuth metadata returned HTTP 404")),
		true,
	);
	for (const message of [
		"MCP OAuth metadata returned HTTP 401",
		"MCP OAuth metadata returned HTTP 500",
		"MCP OAuth metadata returned HTTP 4040",
		"OAuth endpoint did not return JSON",
	])
		assert.equal(isMissingMetadata(new Error(message)), false);
	assert.equal(
		isMissingMetadata("MCP OAuth metadata returned HTTP 404"),
		false,
	);
});
