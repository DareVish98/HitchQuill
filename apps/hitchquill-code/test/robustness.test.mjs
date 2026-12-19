import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");

test("a failed session list is unknown, never an empty repo", () => {
	// An empty list makes the Agents window drop every chat in the repo,
	// and their pins and saved layouts with them.
	const bridge = read("src/hitchquillSessionsBridge.ts");
	const list = bridge.slice(
		bridge.indexOf("ExtensionCommand.List,"),
		bridge.indexOf("ExtensionCommand.GetHistory,"),
	);
	assert.match(list, /list failed for[\s\S]*return undefined;/);
	assert.doesNotMatch(list, /return \[\];/);
});

test("a typo in mcp.json keeps its servers and says why", () => {
	const source = read("src/extension.ts");
	const sync = source.slice(source.indexOf("async function syncMcpJson("));
	assert.match(sync, /unreadable\.add\(uri\.fsPath\);/);
	assert.match(sync, /if \(source && unreadable\.has\(source\)\) continue;/);
	assert.match(sync, /reportMcpProblem\(/);
});

test("mcp.json servers are registered together, not one behind another", () => {
	const source = read("src/extension.ts");
	const sync = source.slice(
		source.indexOf("async function syncMcpJson("),
		source.indexOf("async function registerMcpFromFile("),
	);
	assert.match(
		sync,
		/await Promise\.all\(\s*\[\.\.\.desired\]\.map\(\(\[id, entry\]\) =>\s*registerMcpFromFile\(/,
	);
	assert.doesNotMatch(
		sync,
		/for \(const \[id, \{ server, uri, scope \}\] of desired\)/,
	);
});

test("a chat that fails to reopen says why and offers Retry", () => {
	assert.match(
		read("src/multiChat.ts"),
		/\.catch\(\(error\) =>\s*controller\.showOpenFailure\(restoredSessionId, error\),?\s*\)/,
	);
	const chat = read("src/chat.ts");
	assert.match(chat, /Couldn't load this chat: /);
	assert.match(chat, /message\.type === "retryOpenSession"/);
});

test("provider and startup failures carry their reason, and re-alert after recovery", () => {
	const rpc = read("src/rpc.ts");
	assert.match(
		rpc,
		/The configured model provider is unavailable: \$\{briefError\(error\)\}/,
	);
	assert.match(
		rpc,
		/couldn't read the provider credential from secure storage/,
	);
	assert.match(
		read("src/daemonReadiness.ts"),
		/could not finish starting: \$\{firstLine\(message\)\}/,
	);
	assert.match(
		read("src/extension.ts"),
		/if \(readiness\.state === "ready"\) reportedStartupFailure = "";/,
	);
});

test("settings and keys reach every running repository daemon", () => {
	const extension = read("src/extension.ts");
	assert.match(read("src/rpc.ts"), /async restartRunning\(\): Promise</);
	// A settings change restarts every daemon, but only once nothing is running.
	assert.match(
		extension,
		/await daemon\.restart\(\)\.then\(refreshUnattendedStatus\);\s*await repoWorkspaces\?\.pool\.restartRunning\(\);/,
	);
	assert.match(extension, /new DeferredRestart\(\{/);
	assert.equal(
		extension.match(/await repoWorkspaces\?\.pool\.restartRunning\(\);/g)
			?.length,
		3,
		"the deferred settings restart, API key and OAuth client secret",
	);
});

test("MCP tokens: bearer changes reach every daemon; refreshes are one at a time", () => {
	const extension = read("src/extension.ts");
	assert.match(
		extension,
		/appSecrets\(context\)\.onDidChange\(\(\{ key \}\) => \{\s*if \(!key\.startsWith\(bearerPrefix\)/,
	);
	const oauth = read("src/mcpOAuth.ts");
	assert.match(oauth, /const refresh = fileLock\(/);
	assert.match(oauth, /invalid_grant\|invalid_client\|unauthorized_client/);
});

test("silent failures now say something", () => {
	const update = read("src/updateService.ts");
	assert.match(update, /HitchQuill update download failed: /);
	assert.match(update, /if \(action === "Download"\) await this\.download\(/);
	assert.match(
		read("src/languageModelProvider.ts"),
		/HitchQuill couldn't load models: /,
	);
	const broker = read("src/credentialBroker.ts");
	assert.match(broker, /this\.text\(CredentialKey\.gitlabToken\)\.catch\(/);
	assert.match(
		read("media/library.js"),
		/if \(!data\.databricksSignInNeeded\) return null;/,
	);
	assert.match(read("src/chat.ts"), /does not contain\|not in checkpoint/);
});

test("the Mac updater works out of the box and installs in place", () => {
	const update = read("src/updateService.ts");
	// No endpoint set (earlier builds wrote "" everywhere) means the
	// organization's control plane, or with no server, no checks at all.
	assert.match(update, /if \(!value && !hasServer\) return "";/);
	assert.match(update, /\(value \|\| artifactServerUrl\(\)\)/);
	assert.match(update, /"update-trusted-keys\.json"/);
	assert.match(update, /Restart to update\?/);
	assert.match(update, /workbench\.action\.quit/);
	const pkg = JSON.parse(read("package.json"));
	assert.ok(pkg.files.includes("update-trusted-keys.json"));
	assert.ok(Array.isArray(JSON.parse(read("update-trusted-keys.json"))));
});

test("restored chats mark only compactions that kept something, once per size", () => {
	const chat = read("src/chat.ts");
	assert.match(
		chat,
		/compaction\.estimatedTokens <= 64 \|\|\s*compaction\.estimatedTokens === previousKept/,
	);
});

test("the reasoning-effort control stays in the menu and greys out instead of disappearing", () => {
	const chat = read("src/chat.ts");
	const script = read("media/chat.js");
	// Never rendered hidden, and the script never hides the row again.
	assert.doesNotMatch(chat, /id="effort-row" hidden/);
	assert.doesNotMatch(script, /effortRow\.hidden = !/);
	assert.match(script, /function setEffortControl\(state, data = \{\}\)/);
	assert.match(script, /effort\.disabled = !supported;/);
	for (const text of [
		"Not supported",
		"Checking…",
		"Couldn't check",
		"Auto chooses",
	])
		assert.ok(script.includes(text), text);
});

test("choosing a model updates the effort control before the host answers", () => {
	const script = read("media/chat.js");
	// Both selection paths show it first, then tell the host.
	assert.equal(
		script.match(
			/showEffortForSelection\(item\);\s*vscode\.postMessage\(\{ type: "modelSelected"/g,
		)?.length,
		2,
	);
	const chat = read("src/chat.ts");
	// The host shows the new model's effort control before checking what the
	// model supports, and saves the choice with this chat only (never in a
	// setting that every other chat and daemon would react to).
	const handler = chat.slice(
		chat.indexOf('message.type === "modelSelected" && message.modelId) {'),
	);
	assert.ok(
		handler.indexOf("this.postEffort();") <
			handler.indexOf("await this.refreshReasoningEffortModels();"),
	);
	// A check that fails or times out never un-learns what a list said, and
	// a slow first-time probe is given room instead of 8 seconds.
	assert.match(chat, /rememberEffortSupport\(/);
	assert.doesNotMatch(chat, /this\.reasoningEffortModels = new Set\(/);
	assert.match(chat, /45_000,\s*"Model effort support"/);
});

test("the harness menu never says 'reconnecting': it shows Native and asks again", () => {
	const chat = read("src/chat.ts");
	assert.doesNotMatch(chat, /Harness \(reconnecting/);
	const post = chat.slice(chat.indexOf("private async postHarness()"));
	assert.match(post, /known === "native" \? "HitchQuill native" : known/);
	assert.match(
		post,
		/const delays = \[2_000, 5_000, 15_000, 30_000, 60_000\];/,
	);
	assert.match(post, /if \(this\.webviewReady\) void this\.postHarness\(\);/);
	assert.match(
		chat,
		/if \(this\.harnessRetryTimer\) clearTimeout\(this\.harnessRetryTimer\);\s*for \(const disposable/,
	);
});

test("a run shown as running without a start time says Running, not hours since 1970", () => {
	const script = read("media/chat.js");
	assert.match(
		script,
		/const elapsed = runStartedAt \? Date\.now\(\) - runStartedAt : Number\.NaN;/,
	);
});

test("the daemon trusts the system certificate store even when the app wasn't started from a shell", () => {
	assert.match(
		read("src/rpc.ts"),
		/NODE_USE_SYSTEM_CA: process\.env\.NODE_USE_SYSTEM_CA \?\? "1"/,
	);
});

test("one command restarts every agent daemon, asks first when chats are running, and has a button", () => {
	const extension = read("src/extension.ts");
	const command = extension.slice(
		extension.indexOf('command("hitchquill.restartDaemon"'),
		extension.indexOf('command("hitchquill.openTerminal"'),
	);
	assert.match(
		command,
		/daemon\.activeRunCount \+ \(repoWorkspaces\?\.pool\.activeRunCount \?\? 0\)/,
	);
	assert.match(command, /"Restart anyway"/);
	// It shows progress while it works and says how every daemon fared.
	assert.match(command, /ProgressLocation\.Notification/);
	assert.match(command, /Restarting HitchQuill agent daemons…/);
	assert.match(command, /repoWorkspaces\?\.pool\.restartRunning\(\)/);
	assert.match(command, /Restarted \$\{results\.length - failed\.length\} of/);
	assert.match(read("src/rpc.ts"), /get activeRunCount\(\): number/);
	assert.match(
		read("src/library.ts"),
		/case "restartDaemon": \{[\s\S]*?type: "busy", action: "restartDaemon", busy: true[\s\S]*?this\.notify\(outcome\.summary[\s\S]*?busy: false/,
	);
	assert.match(read("media/library.js"), /\(\) => act\("restartDaemon"\),/);
});

test("the Restart daemons button greys out and says Restarting… until the host finishes", () => {
	const script = read("media/library.js");
	assert.match(
		script,
		/state\.busy === "restartDaemon"\s*\?\s*"Restarting…"\s*:\s*"Restart daemons"/,
	);
	assert.match(script, /disabled: state\.busy === "restartDaemon"/);
	assert.match(script, /message\.type === "busy"/);
	// A restart waits for the old daemon to exit, instead of attaching to it
	// while it is still shutting down (which looked like nothing happened).
	const client = readFileSync(
		new URL("../../../packages/client/src/index.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		client,
		/if \(registry\?\.pid\) await stopDaemonProcess\(registry\.pid\);/,
	);
});

test("skill use shows as a step, in the tally, and a typed /skill is attached", () => {
	const script = read("media/chat.js");
	assert.match(script, /case "useSkill":\s*\/\/ A skill behind this turn/);
	assert.match(script, /"Skill you attached"/);
	assert.match(script, /"Used skill"/);
	assert.match(script, /else if \(kind === "skill"\) counts\.skills\+\+;/);
	assert.match(
		read("media/chat-ui.mjs"),
		/counts\.skills \? plural\(counts\.skills, "skill"\)/,
	);
	const chat = read("src/chat.ts");
	assert.match(
		chat,
		/let text = await this\.attachTypedSkill\(message\.text\.trim\(\)\);/,
	);
	assert.match(chat, /skill\.id === id && skill\.enabled && skill\.trusted/);
});

test("Stop registers at once, verifies, escalates and says so; a stale 'working' is reset", () => {
	const script = read("media/chat.js");
	// Both the button and Escape go through one handler that shows it.
	assert.match(script, /cancel\.addEventListener\("click", pressStop\);/);
	assert.match(
		script,
		/event\.key === "Escape" && running\) \{\s*event\.preventDefault\(\);\s*pressStop\(\);/,
	);
	assert.match(script, /data\.type === "stopping"/);
	const chat = read("src/chat.ts");
	assert.match(chat, /this\.daemon\.stopSession\(this\.sessionId, \{/);
	assert.match(chat, /this\.forceStopRequested = true;/);
	assert.match(
		chat,
		/action: \{ label: "Restart daemons", type: "restartDaemons" \}/,
	);
	// A chat that shows a run the daemon doesn't have is reset.
	assert.match(chat, /this\.daemon\.sessionActivity\(this\.sessionId\)/);
	assert.match(chat, /this\.idleChecks < 2/);
	// The grid's Stop gets the same guarantees.
	assert.match(
		read("src/multiChat.ts"),
		/this\.daemon\.stopSession\(message\.sessionId\)/,
	);
});

test("a new user's first daemon starts after the organisation defaults, and a sign-in-only provider is not a warning", () => {
	const extension = read("src/extension.ts");
	assert.match(
		extension,
		/void defaultsApplied\s*\.then\(\(\) => daemon\.start\(\)\)/,
	);
	// "Sign in with Databricks" is asked for by its own prompt; a warning toast
	// with an error code on top of it only alarms someone who has done nothing.
	assert.match(
		extension,
		/readiness\.state === "degraded" &&\s*DATABRICKS_SIGN_IN_ERROR\.test\(readiness\.message \?\? ""\)/,
	);
	// The model picker's provider also starts the daemon; it waits as well.
	assert.match(
		extension,
		/registerHitchQuillLanguageModelProvider\(\s*daemon,\s*repoWorkspaces,\s*output,\s*defaultsApplied,\s*\)/,
	);
	assert.match(
		read("src/languageModelProvider.ts"),
		/await defaultsReady;\s*const client = targetDaemon\(\);/,
	);
	// Each default is written on its own and several are read only at daemon
	// start; they must not each restart the daemon that has only just started.
	assert.match(
		extension,
		/if \(defaultsSettled\) configurationRestart\.request\(change\.restart\);\s*else\s*for \(const reason of change\.restart\) heldRestartReasons\.add\(reason\);/,
	);
	assert.match(
		extension,
		/void defaultsApplied\.then\(\(\) => \{\s*defaultsSettled = true;[\s\S]*?if \(heldRestartReasons\.size && daemon\.running\)/,
	);
	const wording = read("src/databricksSignInError.ts");
	assert.match(wording, /sign in with databricks/i);
});

test("an approval to look at or control an app is not titled as the browser", async () => {
	const chat = read("media/chat.js");
	// The daemon files these under the browser effect; the subject says what they are.
	assert.match(chat, /"app-view": "Allow screenshots of an app\?"/);
	assert.match(chat, /"app-control": "Allow HitchQuill to control an app\?"/);
	// Listing the tabs is not a screenshot: it has its own title.
	assert.match(
		chat,
		/"browser-tabs": "Allow HitchQuill to see your browser tabs\?"/,
	);
	assert.match(
		chat,
		/BUSINESS_SUBJECT_QUESTIONS\[event\.subject\] : undefined\) \|\|\s*SUBJECT_QUESTIONS\[event\.subject\] \|\|\s*\(BUSINESS \? BUSINESS_APPROVAL_QUESTIONS\[event\.effect\]/,
	);
	// Without a subject (a real browser action, or an older daemon) nothing changes.
	assert.match(chat, /browser: "Allow this browser action\?"/);
	assert.match(
		read("src/approvalInbox.ts"),
		/event\.subject \? \{ subject: event\.subject \} : \{\}/,
	);
});
