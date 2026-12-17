import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const source = (name) =>
	readFileSync(new URL(`../extension/${name}`, import.meta.url), "utf8");
const compile = (name) => {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(source(`src/${name}.ts`), {
			loader: "ts",
			format: "cjs",
			target: "node20",
		}).code,
	)(require, module, module.exports);
	return module.exports;
};

test("a user who has never signed in to Databricks is told the same way as one whose sign-in expired", () => {
	const { DATABRICKS_SIGN_IN_ERROR } = compile("databricksSignInError");
	for (const message of [
		'Run "HitchQuill: Sign in with Databricks" before connecting',
		"Databricks CLI authentication failed",
		"Databricks sign-in expired",
		"sign in required",
	])
		assert.match(message, DATABRICKS_SIGN_IN_ERROR, message);
	for (const message of [
		"Set the Databricks workspace host before connecting",
		"Set a Databricks PAT before connecting",
		"fetch failed",
	])
		assert.doesNotMatch(message, DATABRICKS_SIGN_IN_ERROR, message);
	// The chat page tests the same wording, without importing TypeScript.
	assert.match(
		source("media/chat.js"),
		/const DATABRICKS_SIGN_IN =\s*\/databricks cli authentication failed\|sign\[- \]in \(\?:required\|expired\)\|sign in with databricks\/i;/,
	);
});

test("the chat offers Sign in with Databricks before anyone tries to chat", () => {
	const page = source("media/chat.js");
	const host = source("src/chat.ts");
	// On the empty chat, and in the model menu where the failure is shown.
	assert.match(host, /id="empty-signin"/);
	assert.match(host, /id="empty-signin-button">Sign in with Databricks</);
	assert.match(page, /className = "t-btn t-primary model-menu-signin"/);
	assert.match(page, /vscode\.postMessage\(\{ type: "signInDatabricks" \}\)/);
	assert.match(page, /data\.type === "providerSignIn"/);
	// The host runs the sign-in and says whether it is still needed.
	assert.match(
		host,
		/message\.type === "signInDatabricks"[\s\S]*?hitchquill\.signInWithDatabricks[\s\S]*?postProviderSignIn\(\)/,
	);
	assert.match(host, /void this\.postProviderSignIn\(\);/);
	assert.match(
		source("src/rpc.ts"),
		/async databricksSignInNeeded\(\)[\s\S]*?databricksOAuthRefreshToken/,
	);
});

test("the Databricks sign-in is offered right after the Azure AD one", () => {
	const ext = source("src/extension.ts");
	assert.match(
		ext,
		/runLoginGate\(extensionContext, daemon, output\)\.then\(async \(\) => \{[\s\S]*?databricksSignInNeeded\(\)[\s\S]*?promptDatabricksSignIn\("required"\)/,
	);
});

test("the agent harness row works with no folder open", () => {
	const host = source("src/chat.ts");
	assert.doesNotMatch(host, /Open a workspace/);
	// The folder only adds harnesses; HitchQuill native and any installed one are listed without it.
	assert.match(
		host,
		/listHarnesses\(\{\s*\.\.\.\(workspace \? \{ workspace \} : \{\}\),\s*chat: this\.sessionId,/,
	);
});

test("a chat needs no folder or repository, in either edition", () => {
	const host = source("src/chat.ts");
	assert.match(
		host,
		/private usesOwnFolder\(\): boolean \{\s*return \(\s*isBusiness\(\) \|\|\s*\(!this\.draft\.workspaceRoot && !vscode\.workspace\.workspaceFolders\?\.length\)/,
	);
	// It gets a folder of its own to work in, is told so, and runs commands there.
	assert.match(
		host,
		/if \(this\.usesOwnFolder\(\)\) \{\s*const folder = await this\.businessChatFolder\(\);/,
	);
	assert.match(
		host,
		/this\.usesOwnFolder\(\) \? this\.chatFolderPath : undefined,/,
	);
	// And is offered starters that make sense without a codebase.
	assert.match(host, /emptyStarters\(this\.usesOwnFolder\(\)\)/);
});
