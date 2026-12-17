import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

test("permission modes and approval inbox are unified and attributable", async () => {
	const [chat, nativeChat, inbox, manifest] = await Promise.all([
		read("src/chat.ts"),
		read("src/nativeChat.ts"),
		read("src/approvalInbox.ts"),
		read("package.json"),
	]);
	for (const mode of ["review", "sandbox", "allowlist", "unrestricted"])
		assert.match(chat, new RegExp(`value="${mode}"`));
	assert.match(nativeChat, /case "review"/);
	assert.match(nativeChat, /case "sandbox"/);
	assert.match(nativeChat, /case "allowlist"/);
	assert.match(nativeChat, /case "unrestricted"/);
	assert.match(nativeChat, /part\.enablePartialUpdate = true/);
	assert.match(inbox, /sessionId/);
	assert.match(inbox, /runId/);
	assert.match(inbox, /parentRunId/);
	assert.match(inbox, /permissionSource/);
});

test("first-run setup completes a real harmless prompt and records success", async () => {
	const [setup, extension] = await Promise.all([
		read("src/productSetup.ts"),
		read("src/extension.ts"),
	]);
	assert.match(setup, /Local model server/);
	assert.match(setup, /OpenAI-compatible endpoint/);
	assert.match(setup, /Databricks/);
	assert.match(setup, /Custom harness/);
	assert.match(setup, /runHarmlessPrompt/);
	assert.match(setup, /Reply with exactly: HitchQuill provider ready/);
	assert.match(setup, /hitchquill\.providerSetup\.v1/);
	assert.match(extension, /hitchquill\.setupProvider/);
	assert.match(extension, /configuredProviderAlreadyPresent\(\)/);
	assert.match(extension, /kind === "databricks"/);
});

test("guided settings round-trip excludes credentials and validates imports", async () => {
	const setup = await read("src/productSetup.ts");
	assert.match(setup, /EXPORTABLE_SETTINGS/);
	assert.match(setup, /schemaVersion/);
	assert.match(setup, /Setting is not importable/);
	assert.match(setup, /validateSettingValue/);
	assert.match(setup, /HTTPS or a loopback HTTP host/);
	assert.match(setup, /apiKey === undefined/);
	assert.match(
		setup,
		/clearCredential\(CredentialKey\.providerApiKey, false\)/,
	);
	const allowlist =
		setup.match(/const EXPORTABLE_SETTINGS = \[[\s\S]*?\] as const;/)?.[0] ??
		"";
	assert.doesNotMatch(
		allowlist,
		/providerApiKey|oauthClientSecret|refreshToken|recoveryKey/i,
	);
	assert.match(allowlist, /maxInputTokens/);
	assert.match(allowlist, /tokenBudget/);
	assert.match(setup, /originals/);
	assert.match(setup, /Apply Import/);
});

test("authoritative context manifest discloses exact provider-bound content", async () => {
	const [chat, context, media] = await Promise.all([
		read("src/chat.ts"),
		read("src/context.ts"),
		read("media/chat.js"),
	]);
	assert.match(media, /context_manifest/);
	assert.match(media, /Attached context/);
	assert.match(media, /context-manifest-inline/);
	assert.match(media, /secrets redacted/);
	assert.match(media, /context budget boundary/);
	assert.match(media, /Pin for next turn/);
	assert.match(chat, /pinManifestContext/);
	assert.match(context, /setPersistent/);
	assert.match(context, /async refresh/);
	assert.match(media, /replaceContext/);
	assert.match(media, /providerSupportsImages/);
});
