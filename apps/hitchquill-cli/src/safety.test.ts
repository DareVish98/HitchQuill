import { describe, expect, it } from "vitest";
import { redactForLog, secureApiUrl } from "./safety.js";

describe("--verbose never prints a credential", () => {
	it("redacts the provider profile built from DATABRICKS_TOKEN and the client secret", () => {
		const message = {
			jsonrpc: "2.0",
			id: 3,
			method: "provider/test",
			params: {
				profile: {
					kind: "databricks",
					workspaceUrl: "https://example.cloud.databricks.com",
					auth: { type: "databricks-pat", token: "dapi-very-secret-value" },
				},
				other: {
					auth: {
						type: "databricks-oauth-m2m",
						clientId: "id-123",
						clientSecret: "s3cr3t",
					},
				},
				headers: { Authorization: "Bearer abcdef0123456789" },
				note: "sent Bearer abcdef0123456789 to the server",
			},
		};
		const printed = JSON.stringify(redactForLog(message));
		for (const secret of [
			"dapi-very-secret-value",
			"s3cr3t",
			"abcdef0123456789",
		])
			expect(printed).not.toContain(secret);
		// Everything that is not a secret is still there to debug with.
		expect(printed).toContain("provider/test");
		expect(printed).toContain("https://example.cloud.databricks.com");
		expect(printed).toContain("id-123");
	});

	it("leaves ordinary messages alone", () => {
		const message = {
			method: "session/list",
			params: { limit: 5, items: [1, 2] },
		};
		expect(redactForLog(message)).toEqual(message);
	});
});

describe("the API token only travels over https", () => {
	it("accepts https and a machine's own http address", () => {
		for (const url of [
			"https://hitchquill.example.com",
			"https://hitchquill.example.com/api/",
			"http://localhost:8080",
			"http://127.0.0.1:3000",
			"http://[::1]:3000",
			"http://dev.localhost:3000",
		])
			expect(secureApiUrl(url)).toBe(url);
	});

	it("refuses plain http to anywhere else, and anything that is not an address", () => {
		for (const url of [
			"http://hitchquill.example.com",
			"http://10.0.0.5:3000",
			"http://localhost.evil.com",
			"ftp://hitchquill.example.com",
			"not a url",
		])
			expect(() => secureApiUrl(url), url).toThrow();
	});
});
