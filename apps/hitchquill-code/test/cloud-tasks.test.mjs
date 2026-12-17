import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extension = join(here, "..", "extension");
const repo = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(...parts), "utf8");
const pkg = JSON.parse(read(extension, "package.json"));
const service = read(extension, "src", "cloudTasks.ts");
const host = read(extension, "src", "extension.ts");
const chatHost = read(extension, "src", "chat.ts");
const chatWebview = read(extension, "media", "chat.js");

const reviewHost = read(extension, "src", "review.ts");
const reviewWebview = read(extension, "media", "review.js");

test("one palette command, which opens the Cloud tab, hidden from the business view", () => {
	const cloud = pkg.contributes.commands.filter((c) =>
		c.command.startsWith("hitchquill.cloudTask."),
	);
	assert.deepEqual(
		cloud.map((c) => c.command),
		["hitchquill.cloudTask.show"],
	);
	assert.equal(cloud[0].category, "HitchQuill");
	const entry = pkg.contributes.menus.commandPalette.find(
		(item) => item.command === "hitchquill.cloudTask.show",
	);
	assert.equal(entry?.when, "hitchquill.edition != 'business'");
	assert.match(service, /"hitchquill\.cloudTask\.show"/);
	// The chat's /cloud goes through an internal command, not the palette.
	assert.match(service, /"hitchquill\.cloudTask\.start"/);
});

test("starting a task opens no dialog, tab, picker or progress toast: the one question it may ask is asked in the chat", () => {
	assert.doesNotMatch(
		service,
		/showInputBox|showModal|withProgress|createOutputChannel/,
	);
	// The question (a far-behind branch, the choice not made) is put to the chat
	// by the caller, never to a dialog tab or a picker of the service's own.
	assert.doesNotMatch(service, /showQuickPick|\.\/dialogs/);
	assert.match(
		service,
		/if \(local && !args\.base\) \{[\s\S]{0,260}isFarBehind\(\{ behindDefault: early\.behindDefault \}\)[\s\S]{0,260}args\.chooseBase/,
	);
});

test("files are optional and explicit: asked once with no repository, only on --files with one, and an empty task says so", () => {
	// No repository: ask once whether the task needs any files; no files is an
	// empty task, said outright to the server (never an accidental source-less run).
	assert.match(
		service,
		/if \(!local \|\| split\.withFiles\) \{[\s\S]{0,400}ui\.ask\(\{ hasRepository: Boolean\(local\) \}\)/,
	);
	assert.match(
		service,
		/answer === "cancel"[\s\S]{0,200}Cloud task not started/,
	);
	assert.match(
		service,
		/uploaded\s*\? \{ bundleId: uploaded \}\s*: \{ workspace: "empty" as const \}/,
	);
	// With a repository, files go beside the clone, only when asked for outright.
	assert.match(service, /local && split\.withFiles\s*\? "choose"/);
	assert.match(
		service,
		/\.\.\.\(alsoUploaded \? \{ bundleId: alsoUploaded \} : \{\}\)/,
	);
	// The instructions are checked against the chosen files before anything is sent.
	assert.match(service, /prompt: objective,/);
	// The wording is the same everywhere a cloud task is made.
	assert.match(service, /export const FILES_TASK_NOTE = CLOUD_FILES_NOTE/);
	const files = read(extension, "src", "taskFiles.ts");
	assert.match(
		files,
		/Runs in the cloud\. It starts empty unless you add files\. The answer comes back as a report\./,
	);
	// A task that brought files or none has no branch and opens its results.
	assert.match(service, /cloudOpenResults/);
});

test("the service is built from the artifacts sign-in, shown in Review, and started with the extension", () => {
	assert.match(
		host,
		/import \{\s*answerAgentLogRequests,\s*CloudTasks,\s*registerCloudTaskCommands,?\s*\} from "\.\/cloudTasks"/,
	);
	assert.match(host, /token: \(\) => daemon\.storedArtifactToken\(\)/);
	assert.match(
		host,
		/onChanged: \(listener\) => daemon\.onArtifactAuthChanged\(\(\) => listener\(\)\)/,
	);
	assert.match(
		host,
		/cloudTasks\.showPanel = \(\) => void review\.showCloud\(\);/,
	);
	assert.match(host, /review\.useCloud\(cloudTasks\);/);
	assert.match(
		host,
		/registerCloudTaskCommands\(extensionContext, cloudTasks\);[\s\S]*?answerAgentLogRequests\(cloudTasks, daemon\)[\s\S]*?cloudTasks\.start\(\);/,
	);
	assert.match(service, /artifactServerUrl\(\)/);
});

test("the Review panel has a Cloud tab with live activity and inline controls", () => {
	assert.match(reviewWebview, /\["cloud", "Cloud"\]/);
	assert.match(reviewWebview, /function cloudPanel\(cloud, snapshot\)/);
	for (const type of [
		"cloudTerminal",
		"cloudCancel",
		"cloudOpenBranch",
		"cloudCopyBranch",
		"cloudActivity",
		"cloudSignIn",
		"cloudRefresh",
	]) {
		assert.match(reviewWebview, new RegExp(`type: "${type}"`), type);
		assert.match(service, new RegExp(`case "${type}"`), type);
	}
	// A terminal on the pod opens as an editor terminal, not a dialog.
	assert.match(reviewWebview, /"Open terminal"/);
	assert.match(service, /vscode\.window\.createTerminal\(\{/);
	assert.match(service, /agent\s*\.openCloudTerminal\(task\.id/);
	// Cancelling asks in the panel itself, not in a modal.
	assert.match(
		reviewWebview,
		/Cancel it\? Its work so far stays on its branch\./,
	);
	// The host only acts on actions it parsed, and follows activity only
	// while the tab is on screen.
	assert.match(reviewHost, /parseCloudAction\(data\.action\)/);
	assert.match(reviewHost, /this\.tab === "cloud"/);
	assert.match(reviewWebview, /vscode\.postMessage\(\{ type: "tab", tab \}\)/);
	// The business window has no cloud tasks.
	assert.match(
		reviewHost,
		/cloud: isBusiness\(\) \? undefined : this\.cloud\?\.view\(\)/,
	);
});

test("the SDK resolves in both the typecheck and the release bundle", () => {
	const tsconfig = read(extension, "tsconfig.json");
	assert.match(
		tsconfig,
		/"@hitchquill\/sdk": \["\.\.\/\.\.\/\.\.\/packages\/sdk-typescript\/src\/index\.ts"\]/,
	);
	const bundler = read(repo, "scripts", "bundle-code-extension.mjs");
	assert.match(
		bundler,
		/"@hitchquill\/sdk": path\.join\(\s*root,\s*"packages",\s*"sdk-typescript"/,
	);
});

test("starting a task pushes what is here to a branch, and never logs the token", () => {
	// A pod only gets code from GitLab: unpushed commits and uncommitted work
	// are pushed as a snapshot, once the task can really start, and the task
	// starts from that commit. Never "push it first".
	assert.match(service, /snapshot = await pushSnapshot\(\s*folder,/);
	assert.match(service, /baseRef: snapshot\.commit/);
	assert.match(service, /It starts from a snapshot of your work, pushed to/);
	assert.doesNotMatch(service, /not been pushed|Push \$\{branch\} and Start/);
	assert.ok(
		service.indexOf("snapshot = await pushSnapshot(") >
			service.indexOf("signInToDatabricks({"),
		"the push comes after the checks that could still stop the task",
	);
	// The glab token is read here and passed on, never written to a log.
	assert.doesNotMatch(
		service,
		/output\.(info|warn|error|debug|trace|appendLine)\([^)]*credential/,
	);
	assert.doesNotMatch(
		service,
		/output\.(info|warn|error|debug|trace|appendLine)\([^)]*\.token/,
	);
});

test("it stops polling when the server says cloud tasks are not available", () => {
	// The cadence itself is tested with the shared helpers (pollDelay).
	assert.match(
		service,
		/pollDelay\(this\.tasks, Boolean\(this\.unavailable\)\)/,
	);
	assert.match(service, /if \(delay === undefined\) return;/);
	assert.match(
		service,
		/problem\.kind === "not-enabled" \|\|\s*problem\.kind === "developers-only"/,
	);
});

test("an old sign-in gets a Sign in button, not a Try again that can only fail the same way", () => {
	assert.match(service, /unavailableFix = problem\.kind === "sign-in"/);
	assert.match(
		service,
		/\.\.\.\(this\.unavailableFix \? \{ fix: this\.unavailableFix \} : \{\}\)/,
	);
	assert.match(reviewWebview, /cloud\.fix === "sign-in"/);
	assert.match(reviewWebview, /needsSignIn \? "Sign in" : "Try again"/);
});

test("/cloud is a suggestion, handled in the webview, and not one of the instant local commands", async () => {
	const { SLASH_COMMANDS } = await import(
		join(extension, "media", "chat-ui.mjs")
	);
	const entry = SLASH_COMMANDS.find((item) => item.command === "/cloud");
	assert.ok(entry, "/cloud is offered in the slash suggestions");
	assert.match(entry.description, /cloud/i);
	const local = chatWebview.match(
		/const LOCAL_SLASH_COMMANDS = new Set\(\[([\s\S]*?)\]\)/,
	)?.[1];
	assert.ok(local, "found the local command set");
	assert.doesNotMatch(
		local,
		/\/cloud/,
		"it takes the task after it, so it is not instant",
	);
});

test("/cloud parsing takes the task after the command and nothing else", () => {
	const source = chatWebview.match(
		/: (\/\^\\\/cloud[^\n]*\/)\.exec\(text\.trim\(\)\);/,
	)?.[1];
	assert.ok(source, "found the /cloud pattern in the webview");
	const pattern = new RegExp(source.slice(1, source.lastIndexOf("/")));
	const task = (text) => pattern.exec(text.trim())?.[1]?.trim() ?? "";
	assert.equal(task("/cloud fix the failing tests"), "fix the failing tests");
	assert.equal(task("  /cloud   spaced   out  "), "spaced   out");
	assert.equal(task("/cloud\nline one\nline two"), "line one\nline two");
	assert.equal(task("/cloud"), "", "alone, it keeps /cloud in the box");
	assert.ok(pattern.test("/cloud"));
	// Anything else is an ordinary message.
	for (const text of ["/cloudy day", "please /cloud this", "cloud", "/clou"])
		assert.equal(pattern.test(text.trim()), false, text);
	// Alone, it leaves "/cloud " to type after, and says so.
	assert.match(chatWebview, /return "keep";/);
	assert.match(chatWebview, /slash === "keep" \? "\/cloud " : ""/);
});

test("business users never see /cloud, and typing it does nothing special", () => {
	// Not in the suggestions the business window offers.
	assert.match(
		chatWebview,
		/BUSINESS\s*\?\s*SLASH_COMMANDS\.filter\([\s\S]*?"\/plan", "\/review", "\/init", "\/cloud"/,
	);
	// Typed out in full, it is not parsed as the cloud command there: it goes
	// on as an ordinary message.
	assert.match(
		chatWebview,
		/const cloud = BUSINESS\s*\? null\s*: \/\^\\\/cloud/,
	);
	// The host refuses it too, and the service neither asks the server about
	// tasks nor starts one in a business window.
	assert.match(
		chatHost,
		/startCloudTask\([\s\S]*?if \(isBusiness\(\)\) return false;/,
	);
	assert.match(service, /refresh\(\)[\s\S]*?if \(isBusiness\(\)\) \{/);
	assert.match(
		service,
		/startFromChat[\s\S]*?if \(isBusiness\(\)\)\s*return \{/,
	);
	assert.match(service, /onEditionChanged\(\(\) => void this\.refresh\(\)\)/);
});

test("the person's HitchQuill memory goes with the task, and a branch named from it is what the app shows", () => {
	// Sent from the file HitchQuill itself reads, never logged.
	assert.match(service, /readUserMemory\(\)/);
	assert.match(service, /\.\.\.\(memory \? \{ memory \} : \{\}\)/);
	assert.doesNotMatch(
		service,
		/output\.(info|warn|error|debug|trace|appendLine)\([^)]*memory/,
	);
	// The branch is what the run says it is, with hitchquill/<id> only as the default.
	assert.match(service, /typeof task\.branch === "string" && task\.branch/);
	assert.doesNotMatch(
		service,
		/branchOf\(task: \{ id: string \}\): string \{\s*return `hitchquill/,
	);
	// The banner does not promise a name the agent may change.
	assert.match(chatHost, /result\.namedByMemory/);
	assert.match(chatHost, /a branch named from your memory/);
});

test("the chat host starts it with its own id and folder, and answers in the banner", () => {
	assert.match(chatHost, /message\.type === "cloudTask"/);
	assert.match(
		chatHost,
		/"hitchquill\.cloudTask\.start", \{\s*objective,\s*progress,[\s\S]{0,1500}chatId: this\.sessionId,\s*folder: this\.cloudTaskFolder\(\),/,
	);
	// What it is doing is a spinner line in the chat, not a banner.
	assert.match(chatHost, /progress\("Starting the cloud task"\)/);
	assert.match(chatHost, /type: "cloudStartProgress"/);
	assert.match(chatHost, /label: "Show in Review", type: "openCloudTasks"/);
	assert.match(chatHost, /label: "Sign In", type: "cloudSignIn"/);
	// A fix that is a command is run for the person, in a terminal they can
	// see, and the task starts when it succeeds: never "run this yourself".
	assert.match(chatHost, /type: "cloudRunCommand"/);
	assert.match(chatHost, /"hitchquill\.cloudTask\.runCommand"/);
	assert.match(
		chatHost,
		/if \(code === 0\) \{[\s\S]*?await this\.startCloudTask\(fix\.objective/,
	);
	assert.match(service, /"hitchquill\.cloudTask\.runCommand"/);
	assert.match(service, /integration\.executeCommand\(command\)/);
	assert.doesNotMatch(
		service,
		/Run \$\{command\}|then \/cloud again|Copy Command/,
	);
	assert.match(
		chatHost,
		/message\.type === "openCloudTasks"\) \{\s*await vscode\.commands\.executeCommand\("hitchquill\.cloudTask\.show"\)/,
	);
	// The webview posts what the host reads.
	assert.match(
		chatWebview,
		/vscode\.postMessage\(\{ type: "cloudTask", objective \}\)/,
	);
});

test("/cloud is recorded in the chat: what was asked, and what became of it", () => {
	assert.match(chatHost, /private recordCloud\(\s*role: "user" \| "notice"/);
	assert.match(
		chatHost,
		/this\.recordCloud\("user", `\/cloud \$\{objective\}`\)/,
	);
	assert.match(
		chatHost,
		/"Cloud task not started: \$\{result\.message\}"|Cloud task not started: \$\{result\.message\}/,
	);
	// A retry from the banner does not repeat the person's line.
	assert.match(chatHost, /startCloudTask\(fix\.objective, \{ echo: false \}\)/);
	assert.match(chatWebview, /data\.type === "cloudEcho"/);
});

test("work that could not be pushed is flagged, and its pod is kept for hours", () => {
	assert.match(service, /export function workNotSaved/);
	assert.match(
		service,
		/workNotSaved\(task\)\s*\? UNSAVED_TERMINAL_AFTER_END_MS/,
	);
	// What is said about it lives with the rest of how a finished task is told.
	assert.match(
		readFileSync(
			new URL("../extension/src/cloudOutcome.ts", import.meta.url),
			"utf8",
		),
		/could not be saved to a branch/,
	);
});

test("a dollar budget is read from /cloud, sent with the task, and shown against its spend", () => {
	assert.match(service, /splitCloudOptions\(args\.objective\)/);
	assert.match(
		service,
		/\.\.\.\(spendBudgetUsd \? \{ spendBudgetUsd \} : \{\}\)/,
	);
	assert.match(service, /spend: describeSpend\(task\)/);
	assert.match(reviewWebview, /if \(task\.spend\)/);
});

test("the Usage page shows what cloud tasks cost apart from the chats on this computer", () => {
	assert.match(service, /usage\(\): CloudSpend \| undefined/);
	assert.match(service, /summarizeCloudSpend\(/);
	const library = readFileSync(join(extension, "src", "library.ts"), "utf8");
	assert.match(library, /deps\.cloud\?\.usage\(\)/);
	assert.match(library, /watch\(deps\.cloud\?\.onDidChange, "usage"\)/);
	const page = readFileSync(join(extension, "media", "library.js"), "utf8");
	assert.match(page, /function cloudSpendSection\(cloud, range, summary\)/);
	// Not offered in the business window, and shown even with no chats yet.
	assert.match(page, /EDITION === "business"\) return null/);
	assert.match(page, /cloudSpendSection\(data\.cloud, range, summary\)/);
});

test("a /cloud task uses the chat's model and names the chat, as a first prompt does", () => {
	// Without a model the pod picked the first endpoint its workspace listed and
	// failed with ENDPOINT_NOT_FOUND on the first call.
	assert.match(
		chatHost,
		/\.\.\.\(this\.chatModel\(\) \? \{ modelId: this\.chatModel\(\) \} : \{\}\)/,
	);
	assert.match(service, /\.\.\.\(modelId \? \{ modelId \} : \{\}\)/);
	assert.match(
		chatHost,
		/this\.renameFromFirstPrompt\(asked\.objective\)[\s\S]*?this\.recordCloud\("user"/,
	);
	// Only the first prompt names the chat.
	assert.match(
		chatHost,
		/this\.draft\.history\.length === 0 &&\s*!this\.loadedSession\?\.messages\.some/,
	);
});

test("a cloud task's model is --model, else the cloud-task setting, else the chat's", () => {
	assert.match(
		service,
		/split\.modelId \|\|[\s\S]*?getConfiguration\("hitchquill"\)[\s\S]*?"cloudTask\.model"[\s\S]*?args\.modelId/,
	);
	const manifest = JSON.parse(read(join(extension, "package.json")));
	const setting =
		manifest.contributes.configuration.properties["hitchquill.cloudTask.model"];
	assert.equal(setting?.type, "string");
	assert.equal(setting.default, "");
});

test("the Cloud tab is scoped to this chat, and finished tasks can be put away", () => {
	// This chat's tasks only; the rest, and the put-away ones, behind a click.
	assert.match(reviewWebview, /task\.fromChat === sessionId/);
	// A chat that has not started has no session, so it has no tasks: it must
	// not fall back to listing all of them.
	assert.match(
		reviewWebview,
		/const here = \(task\) => Boolean\(sessionId\) && task\.fromChat === sessionId;/,
	);
	assert.doesNotMatch(reviewWebview, /!sessionId \|\| task\.fromChat/);
	assert.match(reviewWebview, /Show \$\{elsewhere\.length\} from other chats/);
	assert.match(
		reviewWebview,
		/type: task\.hidden \? "cloudUnhide" : "cloudHide"/,
	);
	assert.match(reviewWebview, /"Clear finished"/);
	assert.match(service, /const HIDDEN_KEY = "hitchquill\.cloudTasks\.hidden"/);
	assert.match(service, /case "cloudHide":[\s\S]*?case "cloudUnhide":/);
	// A running task cannot be put away, and the server's chat id is used.
	assert.match(service, /action\.type === "cloudHide" && !live\.has\(id\)/);
	assert.match(service, /field\(task, "chatId"\) \?\? remembered/);
});

test("the Cloud tab shows a task's model and, while it runs, switches it to any available model", () => {
	// The host: every model the person can pick, the change itself, and the
	// model on each row.
	assert.match(service, /case "cloudModel":/);
	assert.match(
		service,
		/agent\.changeCloudTaskModel\(action\.id, action\.modelId\)/,
	);
	assert.match(service, /model: field\(task, "modelId"\) \?\? ""/);
	assert.match(service, /private async loadModels\(\)/);
	const host = readFileSync(join(extension, "src", "extension.ts"), "utf8");
	assert.match(host, /daemon\.listModels\(\)/);
	// The panel: the model in use, and a menu and a button only for a running task.
	assert.match(reviewWebview, /function cloudModelRow\(task, models\)/);
	assert.match(
		reviewWebview,
		/!task\.live \|\| task\.cancelling \|\| !models\?\.length/,
	);
	assert.match(reviewWebview, /type: "cloudModel"/);
	assert.match(reviewWebview, /chosen by the pod/);
});

test("the chat's agent is told about its cloud tasks, and the chat says when one ends", () => {
	// /cloud is handled by the app, so the agent had no record of the task and
	// answered "is it done?" with "I can't tell what 'it' refers to".
	assert.match(service, /async chatContext\(chatId: string\)/);
	assert.match(service, /"hitchquill\.cloudTask\.chatContext"/);
	assert.match(chatHost, /"hitchquill\.cloudTask\.chatContext"/);
	assert.match(chatHost, /source: "cloud-tasks"/);
	assert.match(chatHost, /context\.push\(\{[\s\S]*?cloud-tasks:/);
	// A task that ended is said in the chat that started it.
	assert.match(
		service,
		/cloudTaskEnded\.fire\(\{ chatId, taskId: task\.id, message, wake \}\)/,
	);
	assert.match(chatHost, /cloudTaskEnded\.event\(/);
	assert.match(chatHost, /ended\.chatId !== this\.sessionId\) return/);
});

test("a task works on a branch named for the chat's and opens a merge request back into it", () => {
	// Not hitchquill/<GUID>: the chat's branch plus what the task does.
	assert.match(
		service,
		/chooseCloudBranches\(\{[\s\S]*?currentBranch: baseChoice === "main" \? undefined : info\.branch/,
	);
	assert.match(
		service,
		/pushSnapshot\(folder, \{\s*\.\.\.\(names \? \{ branch: names\.startBranch \} : \{\}\),/,
	);
	assert.match(
		service,
		/\.\.\.\(names \? \{ taskBranch: names\.taskBranch \} : \{\}\)/,
	);
	assert.match(service, /\.\.\.\(mergeTarget \? \{ mergeTarget \} : \{\}\)/);
	assert.match(
		service,
		/chooseMergeTarget\(\{[\s\S]*?snapshotBranch: snapshot\.branch/,
	);
	// The person is told, up front, that nothing changes in this worktree.
	assert.match(service, /nothing changes in this worktree/);
	assert.match(
		service,
		/behind \$\{info\.defaultBranch\} \(fetched just now\)/,
	);
	// The link comes back to the tab, the notification, and the chat's agent.
	assert.match(service, /case "cloudOpenMergeRequest":/);
	// A finished task goes through the notifier (so the person's style and
	// per-event switches apply): a status bar message while the window is in
	// front, a desktop notification when away, and with pop-ups the same
	// buttons as before.
	assert.match(service, /notifyAttention\(\{/);
	assert.match(
		service,
		/kind: task\.status === "completed" \? "finished" : "failed"/,
	);
	assert.match(service, /openLabel: "Show in Review"/);
	assert.match(service, /label: "Open merge request"/);
	assert.match(service, /mergeRequestUrl: mergeRequestOf\(task\)/);
	assert.match(reviewWebview, /"Open merge request"/);
	assert.match(reviewWebview, /type: "cloudOpenMergeRequest"/);
});

test("a task's log can be opened in the Cloud tab: tail, search, refresh, for its owner only", () => {
	// The tab asks, the host reads it through the signed-in SDK (the server
	// checks the owner), and what comes back rides on the task's row.
	assert.match(service, /case "cloudLog":/);
	assert.match(service, /agent\.readCloudTaskLog\(/);
	assert.match(service, /\.\.\.\(this\.logs\.get\(this\.logKey\(task\.id\)\)/);
	// The tab holds a bounded amount of text, the newest end.
	assert.match(service, /LOG_VIEW_CHARS = 60_000/);
	// It sends only a task id and search text; nothing else is read from it.
	assert.match(service, /q: action\.q\.trim\(\)\.slice\(0, 200\)/);
	assert.match(reviewWebview, /type: "cloudLog"/);
	assert.match(reviewWebview, /"Search the log"/);
	assert.match(reviewWebview, /"Show log"/);
});

test("an open log only adds to its end, follows when at the bottom, and shows when each line was stored", () => {
	// Looking again asks only for what is after the last chunk held.
	assert.match(service, /after: next,\s*limit: 100,\s*stream,/);
	assert.match(service, /\.\.\.before\.chunks,/);
	// A running task's open log is looked at again on its own; closing stops it.
	assert.match(service, /LOG_POLL_MS = 4_000/);
	assert.match(service, /case "cloudLogClose":/);
	assert.match(service, /this\.logsOpen\.delete\(task\.id\)/);
	assert.match(service, /if \(this\.logPoll\) clearInterval\(this\.logPoll\)/);
	// The panel is rebuilt on every change, so the scroll position is kept per
	// log and a log at the bottom stays at the bottom.
	assert.match(reviewWebview, /const cloudLogScroll = new Map\(\)/);
	assert.match(
		reviewWebview,
		/box\.scrollTop = kept\.stick \? box\.scrollHeight : kept\.top/,
	);
	assert.match(reviewWebview, /LOG_STICK_PX = 24/);
	// Each chunk's first line carries its time, with seconds.
	assert.match(reviewWebview, /second: "2-digit"/);
	assert.match(reviewWebview, /"rv-cloud-logtime"/);
	// Typing in the search box survives a rebuild.
	assert.match(
		reviewWebview,
		/input\.addEventListener\("input", \(\) =>\s*cloudLogQuery\.set/,
	);
});

test("the log has two views: what the pod wrote, and what the agent did", () => {
	assert.match(service, /export type CloudLogStream = "pod" \| "activity"/);
	assert.match(
		service,
		/const stream = options\.stream \?\? this\.logStream\.get\(id\) \?\? "pod"/,
	);
	assert.match(reviewWebview, /pod: "Pod output"/);
	assert.match(reviewWebview, /activity: "Agent activity"/);
	assert.match(
		reviewWebview,
		/act\(\{ type: "cloudLog", id: task\.id, stream: id \}\)/,
	);
});

test("a scheduled task's runs stay out of the Cloud tab, and a read-only or unpushed run shows no branch", () => {
	assert.match(service, /\.filter\(\(task\) => !fromSchedule\(task\)\)/);
	assert.match(service, /key\.startsWith\("scheduled:"\)/);
	// Its own tab still finds it, so it is not "not in your list".
	assert.match(service, /task\.id === include &&/);
	assert.match(
		readFileSync(
			new URL("../extension/src/cloudTaskView.ts", import.meta.url),
			"utf8",
		),
		/this\.source\.view\(taskId\)\.tasks\.find/,
	);
	assert.match(
		service,
		/task\.permissionMode === "read-only" \|\| task\.branch === ""\) return "";/,
	);
});

test("a stored Databricks sign-in is used before asking for a browser one", () => {
	const cloud = readFileSync(
		new URL("../extension/src/cloudTasks.ts", import.meta.url),
		"utf8",
	);
	const stored = cloud.indexOf("await hasStoredDatabricksSignIn(agent)");
	const browser = cloud.indexOf("signInToDatabricks({");
	assert.ok(stored > 0 && stored < browser);
	// The browser sign-in only runs when none is stored, and a task without
	// its own credential sends none, so the server uses the stored one.
	assert.match(cloud, /if \(!storedModelSignIn\) \{/);
	assert.equal(cloud.split("...(modelCredential\n").length - 1, 2);
	assert.match(
		cloud,
		/connection\.kind === "databricks" && connection\.status === "active"/,
	);
});
