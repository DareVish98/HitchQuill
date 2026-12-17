import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderRuntime, readTokenFile } from "../src/provider.js";

/**
 * A cloud task on the person's stored Databricks sign-in: its pod keeps a
 * short-lived token in a file and renews it; the daemon reads it on every call.
 */
describe("the Databricks token file", () => {
	const dirs: string[] = [];
	afterEach(async () => {
		await Promise.all(
			dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
		);
	});
	const file = async (value: unknown) => {
		const dir = await mkdtemp(join(tmpdir(), "token-file-"));
		dirs.push(dir);
		const path = join(dir, "model-token.json");
		await writeFile(path, JSON.stringify(value));
		return path;
	};

	it("is read on every call, so a renewed token is used at once", async () => {
		const path = await file({
			accessToken: "first",
			expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
		});
		const provider = new ProviderRuntime();
		const profile = {
			kind: "databricks",
			id: "databricks",
			workspaceUrl: "https://dbc.example.test",
			auth: { type: "databricks-token-file", path },
		} as never;
		expect(await provider.authorization(profile)).toEqual({
			authorization: "Bearer first",
		});
		await writeFile(
			path,
			JSON.stringify({
				accessToken: "renewed",
				expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
			}),
		);
		expect(await provider.authorization(profile)).toEqual({
			authorization: "Bearer renewed",
		});
	});

	it("says plainly when the token is missing or ran out", async () => {
		await expect(readTokenFile("/nowhere/model-token.json")).rejects.toThrow(
			/not there yet/,
		);
		const old = await file({
			accessToken: "old",
			expiresAt: new Date(Date.now() - 1_000).toISOString(),
		});
		await expect(readTokenFile(old)).rejects.toThrow(/Sign-ins/);
		await expect(readTokenFile(await file({}))).rejects.toThrow(/no token/);
	});
});
