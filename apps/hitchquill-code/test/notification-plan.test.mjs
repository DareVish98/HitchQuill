import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/notificationPlan.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const {
	routeNotification,
	notificationStyle,
	desktopNotificationCommand,
	NotificationDeduper,
	notificationKind,
	kindEnabled,
	isRoutineOrchestrationPrompt,
	orchestrationHasLiveSteps,
} = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

test("quiet style: status bar in front, desktop notification behind", () => {
	const base = { style: "quiet", desktopAvailable: true };
	assert.equal(routeNotification({ ...base, windowFocused: true }), "status");
	assert.equal(routeNotification({ ...base, windowFocused: false }), "desktop");
	assert.equal(
		routeNotification({
			style: "quiet",
			windowFocused: false,
			desktopAvailable: false,
		}),
		"popup",
	);
});

test("a notice with a button to press is a pop-up while the window is in front, and off still silences it", () => {
	const base = { style: "quiet", desktopAvailable: true, actionable: true };
	assert.equal(routeNotification({ ...base, windowFocused: true }), "popup");
	// Behind the window it is still the desktop notification.
	assert.equal(routeNotification({ ...base, windowFocused: false }), "desktop");
	assert.equal(
		routeNotification({ ...base, windowFocused: true, style: "off" }),
		"none",
	);
	// Without a button it stays in the status bar.
	assert.equal(
		routeNotification({ ...base, actionable: false, windowFocused: true }),
		"status",
	);
});

test("popups bring the toasts back and off silences them", () => {
	const input = { windowFocused: true, desktopAvailable: true };
	assert.equal(routeNotification({ ...input, style: "popups" }), "popup");
	assert.equal(routeNotification({ ...input, style: "off" }), "none");
	assert.equal(notificationStyle("popups"), "popups");
	assert.equal(notificationStyle("nonsense"), "quiet");
	assert.equal(notificationStyle(undefined), "quiet");
});

test("macOS never gets an osascript notification: it would open Script Editor", () => {
	assert.equal(
		desktopNotificationCommand("darwin", "HitchQuill", "Done"),
		undefined,
	);
	assert.deepEqual(desktopNotificationCommand("linux", "HitchQuill", "Done"), {
		command: "notify-send",
		args: ["--app-name=HitchQuill", "HitchQuill", "Done"],
	});
	assert.equal(
		desktopNotificationCommand("win32", "HitchQuill", "Done"),
		undefined,
	);
});

test("the same event is reported once within the window", () => {
	let now = 1_000;
	const deduper = new NotificationDeduper(15_000, () => now);
	assert.equal(deduper.firstTime("s:done:r1"), true);
	assert.equal(deduper.firstTime("s:done:r1"), false);
	assert.equal(deduper.firstTime("s:done:r2"), true);
	now += 16_000;
	assert.equal(deduper.firstTime("s:done:r1"), true);
});

test("the extension calls the notifier the app registers, and a click opens the chat", async () => {
	const { readFileSync } = await import("node:fs");
	const vendor = path.join(
		root,
		"vendor/code-oss/src/vs/workbench/electron-browser",
	);
	const app = readFileSync(
		path.join(vendor, "hitchquillDesktopNotification.ts"),
		"utf8",
	);
	const contribution = readFileSync(
		path.join(vendor, "desktop.contribution.ts"),
		"utf8",
	);
	const extension = readFileSync(
		path.join(root, "apps/hitchquill-code/extension/src/notifications.ts"),
		"utf8",
	);
	// Both sides name the same command, and the app loads the file that defines it.
	assert.match(app, /HITCHQUILL_DESKTOP_NOTIFY = 'hitchquill\.desktopNotify'/);
	assert.match(contribution, /import '\.\/hitchquillDesktopNotification\.js'/);
	assert.match(
		extension,
		/executeCommand<[^>]*>\(\s*"hitchquill\.desktopNotify"/s,
	);
	// The app's own notification, not a shell command, and a click focuses the window.
	assert.match(app, /nativeHostService\.showToast\(/);
	assert.match(app, /focusWindow\(\{ mode: FocusMode\.Force \}\)/);
	// A click opens the chat; anywhere the command is missing, the old path still runs.
	assert.match(extension, /if \(result\.clicked\) notice\.open\?\.\(\)/);
	assert.match(extension, /execFile\(fallback\.command/);
	// It never waits forever on a banner macOS did not report closing.
	assert.match(app, /clearToast\(options\.id\)/);
});

test("a desktop notification that cannot be shown falls back to a popup and says why", async () => {
	const { readFile } = await import("node:fs/promises");
	const source = await readFile(
		path.join(root, "apps/hitchquill-code/extension/src/notifications.ts"),
		"utf8",
	);
	assert.doesNotMatch(source, /execFile\(\s*["']osascript/);
	// The reason reaches the log, and with no command-line fallback the popup
	// (with its "Open chat" button) is shown.
	assert.match(
		source,
		/\[notify\] Desktop notification not shown: \$\{reason\}/,
	);
	assert.match(
		source,
		/if \(fallback\) execFile[\s\S]*else showPopup\(notice\)/,
	);
	assert.match(source, /desktopAvailable: true/);
});

test("event kinds can be switched off one by one", () => {
	assert.equal(notificationKind("done"), "finished");
	assert.equal(notificationKind("error"), "failed");
	assert.equal(notificationKind("approval"), "needs");
	assert.equal(notificationKind("input"), "needs");
	assert.equal(notificationKind("cloud", true), "failed");
	assert.equal(notificationKind("cloud"), "finished");
	assert.equal(notificationKind("model"), "other");
	assert.equal(kindEnabled({ finished: false }, "finished"), false);
	assert.equal(kindEnabled({ finished: false }, "needs"), true);
	assert.equal(kindEnabled({ finished: false }, "other"), true);
});

test("a pop-up's open button says where it goes: a cloud task points at Review, not the chat", async () => {
	const { readFile } = await import("node:fs/promises");
	const notifications = await readFile(
		new URL("../extension/src/notifications.ts", import.meta.url),
		"utf8",
	);
	const cloud = await readFile(
		new URL("../extension/src/cloudTasks.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		notifications,
		/const openLabel = notice\.openLabel \?\? "Open chat"/,
	);
	assert.match(
		notifications,
		/if \(choice === openLabel\) notice\.open\?\.\(\)/,
	);
	assert.match(cloud, /openLabel: "Show in Review"/);
});

test("an orchestrator answering its own routine prompts never notifies; the chat that started it does", () => {
	for (const id of [
		"orchestration-check-0123456789abcdef0123",
		"orchestration-held-0123456789abcdef0123",
		"orchestration-budget-session-1",
		"orchestration-0123456789abcdef0123",
	])
		assert.equal(isRoutineOrchestrationPrompt(id), true, id);
	assert.equal(
		isRoutineOrchestrationPrompt("orchestration-done-p1-orchestration-ab"),
		false,
	);
	assert.equal(isRoutineOrchestrationPrompt("a-run-id"), false);
	assert.equal(isRoutineOrchestrationPrompt(undefined), false);
});

test("the chat marks those runs routine and skips the finished notice for them", async () => {
	const { readFileSync } = await import("node:fs");
	const chat = readFileSync(
		path.join(root, "apps/hitchquill-code/extension/src/chat.ts"),
		"utf8",
	);
	assert.match(
		chat,
		/isRoutineOrchestrationPrompt\(event\.messageId\)\)\s*this\.routineRuns\.add\(runId\)/,
	);
	assert.match(
		chat,
		/event\.type === "done" &&\s*foreground &&\s*!this\.routineRuns\.has\(runId\)/,
	);
});

test("a step of an orchestration never says it finished or failed; the person hears about the whole orchestration or a step that needs them", async () => {
	const { readFileSync } = await import("node:fs");
	const chat = readFileSync(
		path.join(root, "apps/hitchquill-code/extension/src/chat.ts"),
		"utf8",
	);
	// The step check comes first in the run-end branch, ahead of both notices.
	const end = chat.indexOf("if (this.isOrchestrationStep())");
	assert.ok(end > 0);
	assert.ok(end < chat.indexOf("void this.notifyFinished(runId)"));
	assert.ok(end < chat.indexOf("`error:${runId}`"));
	// ...and the orchestrator is not "finished" while a step is still going.
	assert.match(
		chat,
		/private async notifyFinished[\s\S]*orchestrationHasLiveSteps\(steps\)/,
	);
	const host = readFileSync(
		path.join(root, "apps/hitchquill-code/extension/src/multiChat.ts"),
		"utf8",
	);
	assert.match(
		host,
		/event\.type === "done" && this\.endIsNotNews\(sessionId\)/,
	);
	assert.match(
		chat,
		/private isOrchestrationStep\(\): boolean \{\s*return this\.loadedSession\?\.contextMetadata\?\.orchestrationChild === true;/,
	);
	// Approvals and questions in a step still notify: they need the person.
	assert.match(chat, /`approval:\$\{runId\}:\$\{event\.requestId\}`/);
	assert.match(chat, /`input:\$\{key\}`/);
});

test("an orchestrator's turn ending is not 'finished' while a step runs, waits or has not started", () => {
	const done = { runs: [{ status: "completed" }] };
	assert.equal(orchestrationHasLiveSteps([done, done]), false);
	assert.equal(orchestrationHasLiveSteps([]), false);
	assert.equal(
		orchestrationHasLiveSteps([done, { runs: [{ status: "running" }] }]),
		true,
	);
	assert.equal(
		orchestrationHasLiveSteps([{ runs: [{ status: "waiting_input" }] }]),
		true,
	);
	// A step created to wait for others has no run yet.
	const held = { runs: [], contextMetadata: { orchestrationHeld: {} } };
	assert.equal(orchestrationHasLiveSteps([done, held]), true);
	// Held back for good (something it waited for failed): the orchestrator decides.
	assert.equal(
		orchestrationHasLiveSteps([
			{
				runs: [],
				contextMetadata: {
					orchestrationHeld: {},
					orchestrationBlocked: "It failed",
				},
			},
		]),
		false,
	);
	// The window's live state wins over the saved one.
	assert.equal(
		orchestrationHasLiveSteps(
			[{ id: "a", runs: [{ status: "completed" }] }],
			() => "running",
		),
		true,
	);
});
