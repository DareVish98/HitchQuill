import { describe, expect, it } from "vitest";
import { appEnvDefaults } from "./app-env.js";

describe("the app's setup for the CLI", () => {
	const file = JSON.stringify({
		HITCHQUILL_PROVIDER: "databricks",
		HITCHQUILL_MODEL_SELECTION: "auto",
		DATABRICKS_HOST: "https://ws.example.test",
		DATABRICKS_TOKEN: "never",
		HITCHQUILL_OPENAI_API_KEY: "never",
		HITCHQUILL_APP_ACTIONS: "on",
		PATH: "/never",
		HITCHQUILL_LOCAL_ONLY: "",
	});
	it("fills what the environment leaves unset, never secrets", () => {
		const defaults = appEnvDefaults(
			{
				HITCHQUILL_STATE_HOME: "/home/me",
				DATABRICKS_HOST: "https://mine.example.test",
			},
			() => file,
		);
		expect(defaults).toEqual({
			HITCHQUILL_PROVIDER: "databricks",
			HITCHQUILL_MODEL_SELECTION: "auto",
			HITCHQUILL_LOCAL_ONLY: "",
		});
	});
	it("is nothing when the file is missing, broken or turned off", () => {
		expect(
			appEnvDefaults({}, () => {
				throw new Error("ENOENT");
			}),
		).toEqual({});
		expect(appEnvDefaults({}, () => "[1]")).toEqual({});
		expect(appEnvDefaults({ HITCHQUILL_APP_ENV: "off" }, () => file)).toEqual(
			{},
		);
	});
});
