import { describe, expect, it } from "vitest";
import {
	daemonEnv,
	forwardedEnv,
	modelProxyEnv,
	storedModelEnv,
} from "./env.js";

describe("daemonEnv", () => {
	it("removes the worker's own credentials and keeps the rest", () => {
		const env = daemonEnv({
			PATH: "/bin",
			HITCHQUILL_WORKER_TOKEN: "a",
			HITCHQUILL_WORKER_TOKEN_FILE: "/secrets/a",
			HITCHQUILL_GIT_TOKEN: "b",
			HITCHQUILL_RUN_OBJECTIVE: "c",
			HITCHQUILL_RUN_OBJECTIVE_FILE: "/secrets/c",
			HITCHQUILL_MODEL_CREDENTIAL_FILE: "/run/hitchquill/model-credential",
			HITCHQUILL_API_URL: "https://cp",
		});
		expect(env).toEqual({
			PATH: "/bin",
			HITCHQUILL_API_URL: "https://cp",
			// A pod has no app window for the agent to look at.
			HITCHQUILL_APP_VIEW_TOOL: "off",
			HITCHQUILL_APP_TOOLS: "off",
			HITCHQUILL_CLOUD_TASK_TOOL: "off",
		});
	});
});

describe("modelProxyEnv", () => {
	it("does nothing without a proxy url", () => {
		expect(modelProxyEnv({}, "tok")).toEqual({});
	});
	it("points the daemon at the proxy with the run's token and turns off its own usage reporting", () => {
		expect(
			modelProxyEnv(
				{ HITCHQUILL_MODEL_PROXY_URL: "http://cp/v1/model-proxy" },
				"tok",
			),
		).toEqual({
			HITCHQUILL_PROVIDER: "databricks",
			DATABRICKS_HOST: "http://cp/v1/model-proxy",
			DATABRICKS_TOKEN: "tok",
			HITCHQUILL_USAGE_REPORTING: "off",
		});
	});
});

describe("forwardedEnv", () => {
	it("passes the variables the user sent", () => {
		expect(
			forwardedEnv(
				JSON.stringify({
					PACKAGE_FEED_USERNAME: "me",
					PACKAGE_FEED_TOKEN: "tok",
				}),
			),
		).toEqual({ PACKAGE_FEED_USERNAME: "me", PACKAGE_FEED_TOKEN: "tok" });
	});
	it("ignores names that could change how the worker runs or hand over its credentials", () => {
		expect(
			forwardedEnv(
				JSON.stringify({
					PATH: "/evil",
					HOME: "/evil",
					NODE_OPTIONS: "--require /evil",
					LD_PRELOAD: "/evil.so",
					HITCHQUILL_WORKER_TOKEN: "x",
					DATABRICKS_TOKEN: "x",
					lowercase: "x",
					OK_NAME: 5,
					KEPT: "yes",
				}),
			),
		).toEqual({ KEPT: "yes" });
	});
	it("is empty when nothing was sent", () => {
		expect(forwardedEnv(undefined)).toEqual({});
	});
});

describe("storedModelEnv", () => {
	it("points the daemon at the token file, with usage reported, and no refresh token", () => {
		const env = storedModelEnv(
			"https://acme-prod.cloud.databricks.com",
			"/home/w/.hitchquill/model-token.json",
			"http://127.0.0.1:9/relay",
			"worker-token",
		);
		expect(env).toMatchObject({
			HITCHQUILL_PROVIDER: "databricks",
			DATABRICKS_HOST: "https://acme-prod.cloud.databricks.com",
			HITCHQUILL_DATABRICKS_TOKEN_FILE: "/home/w/.hitchquill/model-token.json",
			HITCHQUILL_USAGE_REPORTING: "on",
		});
		expect(JSON.stringify(env)).not.toMatch(/REFRESH/);
		expect(() => storedModelEnv("http://plain", "/x", "http://r", "t")).toThrow(
			/https/,
		);
	});
});
