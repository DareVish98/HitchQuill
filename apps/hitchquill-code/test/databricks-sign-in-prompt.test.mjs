import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const extension = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../extension",
);
const read = (name) => readFileSync(path.join(extension, name), "utf8");
const prompt = read("src/databricksSignInPrompt.ts");
const patternFile = read("src/databricksSignInError.ts");

test("the sign-in check matches what the daemon actually says", () => {
	const source = patternFile.match(
		/DATABRICKS_SIGN_IN_ERROR =\s*(\/.+\/i);/,
	)[1];
	// biome-ignore lint/security/noGlobalEval: evaluates the regex literal above
	const pattern = eval(source);
	for (const message of [
		'Databricks sign-in expired. Run "Sign in with Databricks" and retry. (400)',
		'Databricks sign-in required. Run "Sign in with Databricks" and retry.',
		'Databricks CLI authentication failed for profile "DEFAULT".',
		"sign in expired",
	])
		assert.match(message, pattern);
	assert.doesNotMatch("Databricks is unavailable (503)", pattern);
});

test("every daemon's sign-in failure opens the one shared prompt", () => {
	const rpc = read("src/rpc.ts");
	assert.match(
		rpc,
		/onDatabricksSignInNeeded\(\s*\(reason\) => void promptDatabricksSignIn\(reason\)/,
	);
	assert.match(read("src/extension.ts"), /databricksSignedIn\(\);/);
	// It opens a HitchQuill dialog once, then stays quiet after Cancel.
	assert.match(prompt, /showModalWarning\(/);
	assert.match(prompt, /if \(asking \|\| Date\.now\(\) < quietUntil\) return;/);
	assert.doesNotMatch(prompt, /vscode\.window\.show/);
});

test("no detection site keeps its own copy of the sign-in check", () => {
	const src = path.join(extension, "src");
	const copies = readdirSync(src)
		.filter(
			(name) => name.endsWith(".ts") && name !== "databricksSignInError.ts",
		)
		.filter((name) =>
			/sign-in required\|sign in expired/.test(
				readFileSync(path.join(src, name), "utf8"),
			),
		);
	assert.deepEqual(copies, []);
	assert.doesNotMatch(read("media/chat.js"), /command palette/);
});

test("an unavailable chat model doesn't turn a good sign-in into a failure", () => {
	const source = read("src/extension.ts");
	const start = source.indexOf('command("hitchquill.signInWithDatabricks"');
	const body = source.slice(start, source.indexOf("command(", start + 10));
	// Only "no models at all" fails the sign-in; a missing selected model warns.
	assert.match(body, /if \(result\.models\.length === 0\)\s*throw/);
	assert.match(body, /modelIssue =/);
	// Runs left unpriced while the sign-in was dead get priced straight away.
	assert.match(body, /usage\.refresh\(true\)/);
	assert.match(
		read("src/library.ts"),
		/run\("hitchquill\.signInWithDatabricks"\);\s*\} finally \{\s*await this\.refreshTab\("usage", true\);/,
	);
});
