import { closeSync, openSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	applyCredentialBootstrap,
	readCredentialBootstrap,
} from "../src/index.js";

async function bootstrapFrom(value: unknown) {
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-bootstrap-"));
	const file = join(dir, "bootstrap.json");
	writeFileSync(file, JSON.stringify(value));
	const fd = openSync(file, "r");
	try {
		return await readCredentialBootstrap({
			HITCHQUILL_CREDENTIAL_FD: String(fd),
		});
	} finally {
		try {
			closeSync(fd);
		} catch {
			// The stream already closed it.
		}
	}
}

describe("credential bootstrap", () => {
	it("routes brokered provider secrets without mutating process environment", () => {
		const source = {
			HITCHQUILL_PROVIDER: "openai-compatible",
			HITCHQUILL_CREDENTIAL_FD: "3",
		};
		const result = applyCredentialBootstrap(source, {
			sessionEncryptionKey: "history-key",
			installationId: "installation-a",
			providerApiKey: "provider-secret",
			gitlabToken: "gitlab-secret",
		});

		expect(result).not.toBe(source);
		expect(result.HITCHQUILL_CREDENTIAL_FD).toBeUndefined();
		expect(result.HITCHQUILL_OPENAI_API_KEY).toBe("provider-secret");
		expect(result.HITCHQUILL_INSTALLATION_ID).toBe("installation-a");
		expect(result.HITCHQUILL_GITLAB_TOKEN).toBe("gitlab-secret");
		expect(source).toEqual({
			HITCHQUILL_PROVIDER: "openai-compatible",
			HITCHQUILL_CREDENTIAL_FD: "3",
		});
	});

	it("routes Databricks PAT and OAuth credentials to provider configuration", () => {
		expect(
			applyCredentialBootstrap(
				{ HITCHQUILL_PROVIDER: "databricks" },
				{
					sessionEncryptionKey: "history-key",
					installationId: "installation-a",
					providerApiKey: "pat",
					oauthClientSecret: "oauth-secret",
				},
			),
		).toMatchObject({
			DATABRICKS_TOKEN: "pat",
			DATABRICKS_CLIENT_SECRET: "oauth-secret",
		});
	});

	it("preserves CLI-only behavior when no broker pipe is configured", () => {
		const source = { HITCHQUILL_OPENAI_API_KEY: "explicit-cli-secret" };
		expect(applyCredentialBootstrap(source, undefined)).toBe(source);
	});

	it("starts without a history key: there may be no encrypted history to open", async () => {
		expect(await bootstrapFrom({ installationId: "installation-a" })).toEqual({
			installationId: "installation-a",
		});
	});

	it("still passes a history key along when one exists", async () => {
		expect(
			await bootstrapFrom({
				installationId: "installation-a",
				sessionEncryptionKey: "old-key",
			}),
		).toMatchObject({ sessionEncryptionKey: "old-key" });
	});

	it("rejects a history key that is not a string", async () => {
		await expect(
			bootstrapFrom({
				installationId: "installation-a",
				sessionEncryptionKey: 5,
			}),
		).rejects.toThrow("invalid fields");
	});
});
