import { afterEach, describe, expect, it } from "vitest";
import { authOptionsFromEnvironment } from "./auth.js";

const NAMES = [
	"HITCHQUILL_OIDC_ISSUER",
	"OIDC_ISSUER",
	"HITCHQUILL_OIDC_CLIENT_ID",
	"HITCHQUILL_OIDC_CLIENT_SECRET",
	"HITCHQUILL_OIDC_AUDIENCE",
	"OIDC_AUDIENCE",
	"HITCHQUILL_ENTRA_TENANT_ID",
	"HITCHQUILL_ENTRA_CLIENT_ID",
	"HITCHQUILL_ENTRA_CLIENT_SECRET",
	"HITCHQUILL_TENANT_ID",
];
const saved = Object.fromEntries(
	NAMES.map((name) => [name, process.env[name]]),
);
function set(values: Record<string, string>) {
	for (const name of NAMES) delete process.env[name];
	Object.assign(process.env, values);
}
afterEach(() => {
	for (const name of NAMES)
		if (saved[name] === undefined) delete process.env[name];
		else process.env[name] = saved[name];
});

describe("sign-in settings from the environment", () => {
	it("uses Entra when compose passes the OIDC variables empty", () => {
		set({
			HITCHQUILL_OIDC_ISSUER: "",
			HITCHQUILL_OIDC_CLIENT_ID: "",
			HITCHQUILL_OIDC_CLIENT_SECRET: "",
			HITCHQUILL_ENTRA_TENANT_ID: "tenant-1",
			HITCHQUILL_ENTRA_CLIENT_ID: "client-1",
			HITCHQUILL_ENTRA_CLIENT_SECRET: "s",
		});
		const options = authOptionsFromEnvironment();
		expect(options.issuer).toBe(
			"https://login.microsoftonline.com/tenant-1/v2.0",
		);
		expect(options).toMatchObject({
			clientId: "client-1",
			clientSecret: "s",
			audience: "api://client-1",
			tenantId: "tenant-1",
			genericOidc: false,
		});
	});

	it("uses any OIDC provider when compose passes the Entra variables empty", () => {
		set({
			HITCHQUILL_OIDC_ISSUER: "https://accounts.example",
			HITCHQUILL_OIDC_CLIENT_ID: "app",
			HITCHQUILL_OIDC_CLIENT_SECRET: "s",
			HITCHQUILL_ENTRA_TENANT_ID: "",
			HITCHQUILL_ENTRA_CLIENT_ID: "",
			HITCHQUILL_ENTRA_CLIENT_SECRET: "",
		});
		expect(authOptionsFromEnvironment()).toMatchObject({
			issuer: "https://accounts.example",
			clientId: "app",
			audience: "app",
			tenantId: "default",
			genericOidc: true,
		});
	});
});
