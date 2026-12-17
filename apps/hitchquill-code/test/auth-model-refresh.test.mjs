import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const extensionRoot = new URL("../extension/", import.meta.url);

test("Databricks sign-in refreshes models in every live chat surface", async () => {
	const [extension, auth, provider, multiChat, chat, repoWorkspaces, client] =
		await Promise.all([
			readFile(new URL("src/extension.ts", extensionRoot), "utf8"),
			readFile(new URL("src/databricksAuth.ts", extensionRoot), "utf8"),
			readFile(new URL("src/languageModelProvider.ts", extensionRoot), "utf8"),
			readFile(new URL("src/multiChat.ts", extensionRoot), "utf8"),
			readFile(new URL("src/chat.ts", extensionRoot), "utf8"),
			readFile(new URL("src/repoWorkspaces.ts", extensionRoot), "utf8"),
			readFile(new URL("media/chat.js", extensionRoot), "utf8"),
		]);

	assert.match(
		extension,
		/await databricksSignIn\.authenticateWithDatabricks\(daemon\);[\s\S]*await daemon\.restart\(\);[\s\S]*getProviderCapabilities\(true, configuredChatModel\(\)\)[\s\S]*languageModels\.refresh\(\);[\s\S]*chat\.modelsChanged\(\);[\s\S]*repoWorkspaces\.modelsChanged\(\);/,
	);
	assert.ok(
		auth.indexOf("CredentialKey.databricksOAuthRefreshToken") <
			auth.indexOf("await provider.update("),
		"the new token must be stored before the auth-mode restart can fire",
	);
	assert.match(provider, /refresh:\s*\(\)\s*=>\s*onDidChange\.fire\(\)/);
	assert.match(multiChat, /modelsChanged\(\): void/);
	assert.match(chat, /this\.post\(\{ type: "modelsChanged" \}\)/);
	assert.match(repoWorkspaces, /bundle\.chat\.modelsChanged\(\)/);
	assert.match(
		client,
		/data\.type === "modelsChanged"[\s\S]*cachedModels = null;[\s\S]*requestModelResults/,
	);
});
