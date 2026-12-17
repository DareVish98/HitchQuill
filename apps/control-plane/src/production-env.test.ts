import { describe, expect, it } from "vitest";
import { checkProductionEnvironment } from "./production-env.js";

const base = {
	DATABASE_URL: "postgres://x",
	HITCHQUILL_COOKIE_ENCRYPTION_KEY: "k",
	HITCHQUILL_OIDC_REDIRECT_URI: "https://hq.example/auth/callback",
	HITCHQUILL_OIDC_LOGOUT_REDIRECT_URI: "https://hq.example/",
};

describe("what a production server needs to start", () => {
	it("starts with any OpenID Connect provider, no Entra and no GitLab token", () => {
		expect(() =>
			checkProductionEnvironment({
				...base,
				HITCHQUILL_OIDC_ISSUER: "https://accounts.example",
				HITCHQUILL_OIDC_CLIENT_ID: "id",
				HITCHQUILL_OIDC_CLIENT_SECRET: "secret",
			}),
		).not.toThrow();
	});

	it("starts with Microsoft Entra", () => {
		expect(() =>
			checkProductionEnvironment({
				...base,
				HITCHQUILL_ENTRA_TENANT_ID: "t",
				HITCHQUILL_ENTRA_CLIENT_ID: "id",
				HITCHQUILL_ENTRA_CLIENT_SECRET: "secret",
			}),
		).not.toThrow();
	});

	it("names what is missing", () => {
		expect(() => checkProductionEnvironment(base)).toThrow(
			/HITCHQUILL_OIDC_ISSUER/,
		);
		expect(() =>
			checkProductionEnvironment({
				...base,
				HITCHQUILL_OIDC_ISSUER: "https://accounts.example",
				HITCHQUILL_OIDC_CLIENT_ID: "id",
			}),
		).toThrow("HITCHQUILL_OIDC_CLIENT_SECRET is required");
		expect(() =>
			checkProductionEnvironment({ ...base, DATABASE_URL: "" }),
		).toThrow("DATABASE_URL is required");
	});

	it("needs the GitLab token only when updates come from a GitLab project", () => {
		const oidc = {
			...base,
			HITCHQUILL_OIDC_ISSUER: "https://accounts.example",
			HITCHQUILL_OIDC_CLIENT_ID: "id",
			HITCHQUILL_OIDC_CLIENT_SECRET: "secret",
		};
		expect(() =>
			checkProductionEnvironment({
				...oidc,
				HITCHQUILL_UPDATE_GITLAB_PROJECT_ID: "group%2Fproject",
			}),
		).toThrow("HITCHQUILL_UPDATE_GITLAB_TOKEN is required");
	});
});
