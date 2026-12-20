#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "../vendor/code-oss/node_modules/ws/wrapper.mjs";
import {
	cleanupSmokeProfile,
	createSmokeEnvironment,
	redactDiagnostics,
} from "./hitchquill-code-smoke-harness.mjs";

const [appPath, requestedWorkspace] = process.argv.slice(2);
if (!appPath) {
	console.error(
		"usage: scripts/hitchquill-code-renderer-smoke.mjs <macOS .app> [workspace]",
	);
	process.exit(2);
}

const executable = path.join(
	path.resolve(appPath),
	"Contents",
	"MacOS",
	"HitchQuill Code",
);
const profile = await mkdtemp(path.join(tmpdir(), "hitchquill-code-smoke-"));
const extensionsDir = path.join(profile, "extensions");
const workspace = requestedWorkspace
	? path.resolve(requestedWorkspace)
	: path.join(profile, "workspace");
const smokeSettings = {
	...JSON.parse(
		await readFile(
			new URL("../apps/hitchquill-code/extension/config.json", import.meta.url),
			"utf8",
		),
	),
	"hitchquill.daemon.autoStart": true,
	"hitchquill.model": "deterministic-fake",
	"hitchquill.modelSelection": "manual",
	// Since 2.8.0 a chat in a git checkout (CI runs this on the repository) makes
	// its own worktree on the first prompt. This test checks the run store of the
	// workspace it opened, so keep the chat in that checkout.
	"hitchquill.chat.worktreeDefault": "shared",
};
await mkdir(extensionsDir);
await mkdir(path.join(profile, "User"), { recursive: true });
if (!requestedWorkspace) {
	await mkdir(workspace, { recursive: true });
	await writeFile(
		path.join(workspace, "README.md"),
		"# HitchQuill packaged smoke workspace\n",
	);
}
await writeFile(
	path.join(profile, "User", "settings.json"),
	JSON.stringify(smokeSettings),
);
const evidenceDir = path.resolve(
	process.env.HITCHQUILL_SMOKE_EVIDENCE_DIR ||
		path.join(
			path.dirname(new URL(import.meta.url).pathname),
			"..",
			"apps",
			"hitchquill-code",
			".build",
			"smoke-evidence",
		),
);
await mkdir(evidenceDir, { recursive: true });
const port = await reservePort();
const diagnostics = [];
let child;

/** Starts the app on the smoke profile (the same one on a relaunch). */
function launchApp() {
	const launched = spawn(
		executable,
		[
			`--user-data-dir=${profile}`,
			`--shared-data-dir=${path.join(profile, "shared-data")}`,
			`--extensions-dir=${extensionsDir}`,
			"--use-inmemory-secretstorage",
			`--remote-debugging-port=${port}`,
			"--remote-allow-origins=*",
			"--disable-workspace-trust",
			"--force-disable-user-env",
			"--verbose",
			"--new-window",
			workspace,
		],
		{
			stdio: ["ignore", "pipe", "pipe"],
			env: createSmokeEnvironment(
				process.env,
				path.join(profile, "sessions.json"),
			),
		},
	);
	launched.stdout.on("data", (chunk) => diagnostics.push(chunk.toString()));
	launched.stderr.on("data", (chunk) => diagnostics.push(chunk.toString()));
	return launched;
}

try {
	child = launchApp();

	const target = await waitForTarget(port, child, 15_000);
	const cdp = await connectCdp(target.webSocketDebuggerUrl);
	cdp.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
		diagnostics.push(
			`renderer exception: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`,
		);
	});
	cdp.on("Runtime.consoleAPICalled", ({ type, args }) => {
		if (type === "error") {
			diagnostics.push(
				`renderer console error: ${args.map((arg) => arg.value ?? arg.description).join(" ")}`,
			);
		}
	});
	await Promise.all([
		cdp.send("Runtime.enable"),
		cdp.send("Page.enable"),
		cdp.send("Log.enable"),
		cdp.send("DOM.enable"),
		cdp.send("Accessibility.enable"),
	]);
	// Synthetic CDP input never moves OS focus between windows, and the
	// editor follows the focused window once the Grid/Library windows exist.
	// Keep the main window focused for the steps that drive it.
	await cdp
		.send("Emulation.setFocusEmulationEnabled", { enabled: true })
		.catch(() => undefined);

	// Electron 42's sandbox preload startup data is single-use; reloading the
	// workbench target can null it and produce a false blank-renderer failure.
	// Attaching while the splash screen is active still captures bootstrap errors.
	const state = await waitForWorkbench(cdp, child, 30_000);
	const activityItems = await openHitchQuillLauncher(cdp, child);
	await assertNoSignIn(cdp);
	const launcherScreenshot = path.join(evidenceDir, "hitchquill-launcher.png");
	await captureScreenshot(cdp, launcherScreenshot);
	// The default window is the app shell: its top bar and screens.
	await waitForAppShell(cdp, child);
	const shellScreenshot = path.join(evidenceDir, "app-shell.png");
	await captureScreenshot(cdp, shellScreenshot);
	// A new profile opens in the app layout (top bar, no tab strip). The checks
	// below drive the classic editor window: its tabs, side-by-side chats and
	// activity bar, once HitchQuill has loaded. Switching also proves the classic layout comes back.
	// The command shows once HitchQuill has set its layout flags, a moment
	// after the sidebar loads.
	for (let attempt = 0; ; attempt++) {
		try {
			await runCommand(cdp, "HitchQuill: Use the Classic Editor Layout");
			break;
		} catch (error) {
			if (attempt >= 9) throw error;
			await delay(2_000);
		}
	}
	await waitForClassicLayout(cdp, child);
	await runCommand(cdp, "HitchQuill: New Chat");
	await waitForEditorTabs(cdp, 1, child);
	await delay(1_000);
	await runCommand(cdp, "HitchQuill: Open New Chat to Side");
	const chatTabs = await waitForEditorTabs(cdp, 2, child);
	const chatGroups = await waitForSideBySideChats(cdp, child);
	const uniqueChatTabs = new Set(
		chatTabs.filter((label) => /New chat · [a-f0-9]{6}/i.test(label)),
	);
	if (uniqueChatTabs.size < 2) {
		throw new Error(
			`Expected distinct HitchQuill chat titles, found ${JSON.stringify(chatTabs)}`,
		);
	}
	const isolatedDraftTab = [...uniqueChatTabs][1];
	const chatsScreenshot = path.join(evidenceDir, "multi-chat-side-by-side.png");
	await captureScreenshot(cdp, chatsScreenshot);

	// The Grid opens in a second BrowserWindow ("HitchQuill Grid · <workspace>",
	// its own CDP page target) and never as a tab in the main window.
	const pagesBeforeGrid = (await pageTargets(port)).length;
	await runCommand(cdp, "HitchQuill: Open Grid");
	const gridWindow = await waitForDedicatedWindow(
		port,
		/^HitchQuill Grid\b/,
		child,
	);
	if ((await pageTargets(port)).length !== pagesBeforeGrid + 1)
		throw new Error(
			`Open Grid did not add exactly one window: ${JSON.stringify(await pageTargets(port))}`,
		);
	await assertNoEditorTab(cdp, /^Grid(?: · \d+)?\b/, "Grid");
	await delay(4_000);
	// Opening it again focuses that window instead of opening a second one.
	await runCommand(cdp, "HitchQuill: Open Grid");
	await delay(800);
	await assertDedicatedWindowCount(port, /^HitchQuill Grid\b/, 1);
	await assertNoEditorTab(cdp, /^Grid(?: · \d+)?\b/, "Grid");
	const workspaceScreenshot = path.join(
		evidenceDir,
		"multi-agent-workspace.png",
	);
	await captureTargetScreenshot(gridWindow, workspaceScreenshot);
	await assertNoSignIn(cdp);
	if (process.env.HITCHQUILL_SMOKE_DESTINATIONS_ONLY === "1") {
		// "Open Chat Navigator" reveals the Chats sidebar; the full-tab
		// navigator is retired.
		await runCommand(cdp, "HitchQuill: Open Chat Navigator");
		await waitForChatNavigatorSidebar(cdp, child);
		await assertNoEditorTab(cdp, /Chat Navigator/, "Chat Navigator");
		const navigatorScreenshot = path.join(evidenceDir, "chat-navigator.png");
		await captureScreenshot(cdp, navigatorScreenshot);
		await cdp.close();
		console.log(
			`HitchQuill destination views verified: ${JSON.stringify([launcherScreenshot, chatsScreenshot, workspaceScreenshot, navigatorScreenshot])}`,
		);
	} else {
		// Both drafts are listed in the Chats sidebar. (The Grid is a window
		// of its own: its cards are not in the main window's tree.)
		await waitForSidebarChats(port, 2, child);
		await activateFirstDraftTab(cdp);
		const promptText = "HitchQuill deterministic fake smoke prompt";
		const storePath = path.join(profile, "sessions.json");
		const runStorePath = path.join(
			workspace,
			".hitchquill",
			"session-events.sqlite",
		);
		const initialRunStore = readCanonicalRunStore(runStorePath);
		await sendPromptToActiveChat(cdp, port, promptText);
		await waitForHitchQuillConnected(cdp, child);
		const canonicalBeforeRestart = await waitForCanonicalRunStore(
			runStorePath,
			promptText,
			child,
			initialRunStore,
			port,
		);
		const boundChatTab = await activeHitchQuillChatTab(cdp);
		const sessionStoreBeforeRestart = await readSessionStore(
			storePath,
			promptText,
		);
		await runCommand(cdp, "HitchQuill: Restart Agent Daemon");
		// The command starts the restart a moment after the palette closes: wait
		// for it to finish before checking the connection, or the follow-up is
		// sent into the restart and rejected.
		await waitForWorkbenchText(cdp, child, /Restarted \d+ agent daemon/i);
		await waitForHitchQuillConnected(cdp, child);
		await assertNoContradictoryDaemonStatus(cdp);
		await assertSessionStoreRetained(storePath, sessionStoreBeforeRestart);
		assertCanonicalRunStoreRetained(runStorePath, canonicalBeforeRestart);
		await activateHitchQuillChatTab(cdp, boundChatTab);
		const followUpPrompt =
			"HitchQuill deterministic fake restart recovery prompt";
		await sendPromptToActiveChat(cdp, port, followUpPrompt);
		await waitForHitchQuillConnected(cdp, child);
		await waitForCanonicalRunStore(
			runStorePath,
			followUpPrompt,
			child,
			canonicalBeforeRestart,
			port,
		);
		await assertEditorTabPresent(cdp, boundChatTab);
		const recoveryScreenshot = path.join(
			evidenceDir,
			"daemon-restart-recovery.png",
		);
		await captureScreenshot(cdp, recoveryScreenshot);
		await assertEditorTabPresent(cdp, isolatedDraftTab);
		await runCommand(cdp, "HitchQuill: Open Grid");
		await waitForSidebarChats(port, 2, child);
		const isolationScreenshot = path.join(
			evidenceDir,
			"draft-binding-isolation.png",
		);
		await captureScreenshot(cdp, isolationScreenshot);
		await runCommand(cdp, "HitchQuill: Open Chat Navigator");
		await waitForChatNavigatorSidebar(cdp, child);
		await assertNoEditorTab(cdp, /Chat Navigator/, "Chat Navigator");
		await delay(500);
		const navigatorScreenshot = path.join(evidenceDir, "chat-navigator.png");
		await captureScreenshot(cdp, navigatorScreenshot);
		await runCommand(cdp, "HitchQuill: Open or Reuse HitchQuill Terminal");
		await waitForTerminal(cdp, child);
		const terminalScreenshot = path.join(
			evidenceDir,
			"terminal-and-context.png",
		);
		await captureScreenshot(cdp, terminalScreenshot);
		const layoutScreenshots = await captureLayoutEvidence(cdp, port, child, {
			boundChatTab,
			isolatedDraftTab,
		});

		// Relaunch on the same profile: the Grid window comes back with the
		// layout it was left with (split tree, sizes, tiles, focused tile).
		const gridBefore = await prepareGridForRelaunch(
			cdp,
			port,
			child,
			boundChatTab,
		);
		await quitApp(cdp, child);
		child = launchApp();
		const relaunched = await connectCdp(
			(await waitForTarget(port, child, 30_000)).webSocketDebuggerUrl,
		);
		await Promise.all([
			relaunched.send("Runtime.enable"),
			relaunched.send("Page.enable"),
			relaunched.send("DOM.enable"),
		]);
		await relaunched
			.send("Emulation.setFocusEmulationEnabled", { enabled: true })
			.catch(() => undefined);
		await waitForWorkbench(relaunched, child, 30_000);
		const restoredTarget = await waitForDedicatedWindow(
			port,
			/^HitchQuill Grid\b/,
			child,
		);
		await waitForRestoredGridLayout(port, child, gridBefore);
		await assertNoEditorTab(relaunched, /^Grid(?: · \d+)?\b/, "Grid");
		const restoredShot = path.join(evidenceDir, "grid-restored.png");
		await captureTargetScreenshot(restoredTarget, restoredShot);
		layoutScreenshots.push(restoredShot);
		await relaunched.close();
		await cdp.close();

		console.log(
			`HitchQuill Code renderer loaded: title=${JSON.stringify(state.title)}, workbench=${state.workbench}, activityBar=${state.activityBar}, activityItems=${JSON.stringify(activityItems)}, chatTabs=${JSON.stringify(chatTabs)}, chatGroups=${JSON.stringify(chatGroups)}, prompt=${JSON.stringify(promptText)}, recoveryPrompt=${JSON.stringify(followUpPrompt)}, screenshots=${JSON.stringify([launcherScreenshot, chatsScreenshot, workspaceScreenshot, recoveryScreenshot, isolationScreenshot, terminalScreenshot, navigatorScreenshot, ...layoutScreenshots])}`,
		);
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	if (diagnostics.length) {
		console.error(redactDiagnostics(diagnostics.join("")).slice(-12_000));
	}
	process.exitCode = 1;
} finally {
	const leaveRunning = process.env.HITCHQUILL_SMOKE_LEAVE_RUNNING === "1";
	if (leaveRunning && child && child.exitCode === null) {
		child.stdout.destroy();
		child.stderr.destroy();
		child.unref();
	}
	if (!leaveRunning && child && child.exitCode === null) {
		child.kill("SIGTERM");
		await Promise.race([
			new Promise((resolve) => child.once("exit", resolve)),
			delay(5_000),
		]);
		if (child.exitCode === null) {
			child.kill("SIGKILL");
			await Promise.race([
				new Promise((resolve) => child.once("exit", resolve)),
				delay(2_000),
			]);
		}
	}
	// Electron helpers can inherit the launcher's stdout/stderr descriptors. A
	// helper that outlives the main process would otherwise keep this smoke-test
	// process open after every assertion and screenshot has completed.
	if (child) {
		child.stdout.destroy();
		child.stderr.destroy();
	}
	const cleanup = await cleanupSmokeProfile(profile, {
		leaveRunning,
		keepProfile: process.env.HITCHQUILL_SMOKE_KEEP_PROFILE === "1",
	});
	if (!cleanup.removed) {
		console.error(`Preserved smoke profile: ${profile}`);
	}
}

async function openHitchQuillLauncher(cdp, process) {
	const deadline = Date.now() + 20_000;
	let labels = [];
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression: `Array.from(document.querySelectorAll(".part.activitybar [aria-label], .part.activitybar [title]")).map((item) => item.getAttribute("aria-label") || item.getAttribute("title") || "").filter(Boolean)`,
			returnByValue: true,
		});
		labels = response.result.value || [];
		if (labels.some((label) => /^HitchQuill(?:\b|\s|$)/i.test(label))) break;
		await delay(200);
	}
	if (!labels.some((label) => /^HitchQuill(?:\b|\s|$)/i.test(label))) {
		throw new Error(
			`HitchQuill Activity Bar container did not activate: ${JSON.stringify(labels)}`,
		);
	}
	const clicked = await cdp.send("Runtime.evaluate", {
		expression: `(() => {
			const candidates = Array.from(document.querySelectorAll(".part.activitybar [aria-label], .part.activitybar [title]"));
			const target = candidates.find((item) => /^HitchQuill(?:\b|s|$)/i.test(item.getAttribute("aria-label") || item.getAttribute("title") || ""));
			(target?.closest(".action-item") || target)?.click();
			return Boolean(target);
		})()`,
		returnByValue: true,
	});
	if (!clicked.result.value)
		throw new Error("Unable to click HitchQuill Activity Bar item");
	// The HitchQuill rail item reveals the Chats sidebar; its full-tab main
	// view opens from "Open Chat Navigator" or the sidebar's More menu.
	await waitForChatNavigatorSidebar(cdp, process);
	await delay(800);
	const sidebarWidth = await cdp.send("Runtime.evaluate", {
		expression:
			'document.querySelector(".part.sidebar")?.getBoundingClientRect().width ?? 0',
		returnByValue: true,
	});
	if (sidebarWidth.result.value < 220)
		throw new Error(
			`Chats sidebar is missing (${sidebarWidth.result.value}px)`,
		);
	return labels;
}

async function clickVisibleAction(cdp, label, process) {
	const deadline = Date.now() + 8_000;
	let candidates = [];
	while (Date.now() < deadline) {
		assertRunning(process);
		const result = await cdp.send("Runtime.evaluate", {
			expression: `(() => {
				const visible = (element) => {
					const rect = element.getBoundingClientRect();
					return rect.width > 0 && rect.height > 0;
				};
				const candidates = Array.from(document.querySelectorAll("[aria-label], [title]")).filter(visible);
				const labels = candidates.map((item) => item.getAttribute("aria-label") || item.getAttribute("title") || "");
				const target = candidates.find((item) => (item.getAttribute("aria-label") || item.getAttribute("title") || "").includes(${JSON.stringify(label)}));
				if (target) (target.closest(".action-item, button, a") || target).click();
				return { clicked: Boolean(target), labels: labels.filter((value) => /HitchQuill|Chat|Agent/i.test(value)).slice(0, 80) };
			})()`,
			returnByValue: true,
		});
		candidates = result.result.value?.labels || [];
		if (result.result.value?.clicked) return;
		await delay(100);
	}
	throw new Error(
		`Visible action ${JSON.stringify(label)} was not clickable: ${JSON.stringify(candidates)}`,
	);
}

async function assertNoSignIn(cdp) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: `({
			text: document.body.innerText,
			activityLabels: Array.from(document.querySelectorAll(".part.activitybar [aria-label], .part.activitybar [title]")).map((item) => item.getAttribute("aria-label") || item.getAttribute("title") || "")
		})`,
		returnByValue: true,
	});
	const { text = "", activityLabels = [] } = response.result.value || {};
	if (
		/\bsign[\s-]?in\b|\bcontinue with (?:Google|Microsoft|GitHub)\b/i.test(text)
	) {
		throw new Error(
			`Clean local workbench exposed sign-in UI: ${JSON.stringify(text.slice(0, 2_000))}`,
		);
	}
	if (activityLabels.some((label) => /^Chat(?:\s*\(|$)/i.test(label))) {
		throw new Error(
			`Upstream Chat Activity Bar entry remained visible: ${JSON.stringify(activityLabels)}`,
		);
	}
}

async function waitForHitchQuillConnected(cdp, process) {
	const deadline = Date.now() + 15_000;
	let text = "";
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression: "document.body.innerText",
			returnByValue: true,
		});
		text = response.result.value || "";
		if (
			(await daemonLooksConnected(text)) &&
			!/Reconnecting|Restarting HitchQuill agent daemons|HitchQuill disconnected|could not start its agent daemon/i.test(
				text,
			)
		) {
			if (/sign in.{0,80}(GitHub|Microsoft|Google)/i.test(text)) {
				throw new Error(
					"Local HitchQuill workbench exposed an upstream sign-in gate",
				);
			}
			return;
		}
		if (/HitchQuill could not start its agent daemon/i.test(text)) break;
		await delay(200);
	}
	throw new Error(
		`HitchQuill daemon did not connect: ${JSON.stringify(text.slice(-2_000))}`,
	);
}

/** Layout A hides the HitchQuill status item while connected and idle (it only
 * says "3 running" / "2 need you"), so the Chats sidebar's connection row,
 * which is empty with data-state="connected", is the positive signal. */
async function daemonLooksConnected(workbenchText) {
	if (
		// Only the status item: the app's screens show counts such as
		// "0 running · 0 waiting" whether or not the daemon is connected.
		/HitchQuill (?:ready|\d+ (?:running|needs? you))/i.test(workbenchText)
	)
		return true;
	return Boolean(
		await evaluateInWebviews(
			port,
			`(doc) => doc.querySelector('#connection[data-state="connected"]') ? true : null`,
		),
	);
}

async function assertNoContradictoryDaemonStatus(cdp) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: "document.body.innerText",
		returnByValue: true,
	});
	const text = response.result.value || "";
	if (
		!(await daemonLooksConnected(text)) ||
		/Reconnecting|HitchQuill disconnected|could not start its agent daemon/i.test(
			text,
		)
	) {
		throw new Error(
			`Daemon restart left contradictory UI status: ${JSON.stringify(text.slice(-2_000))}`,
		);
	}
}

async function waitForWorkbench(cdp, process, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	let lastState;
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression: `({
				readyState: document.readyState,
				title: document.title,
				workbench: Boolean(document.querySelector(".monaco-workbench")),
				activityBar: (document.querySelector(".part.activitybar")?.offsetWidth ?? 0) > 0
			})`,
			returnByValue: true,
		});
		lastState = response.result.value;
		if (lastState?.workbench && lastState.activityBar && lastState.title) {
			return lastState;
		}
		await delay(200);
	}
	throw new Error(
		`Workbench renderer stayed blank or incomplete: ${JSON.stringify(lastState)}`,
	);
}

async function runCommand(cdp, label) {
	let opened = false;
	for (let attempt = 0; attempt < 3 && !opened; attempt++) {
		// The Grid and Library windows can hold focus; the palette opens in
		// the focused window, so bring the main window forward first.
		await focusMainWindow(cdp);
		await cdp.send("Runtime.evaluate", {
			expression:
				"window.focus(); document.activeElement?.blur(); document.body.focus();",
		});
		await cdp.send("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Escape",
			code: "Escape",
			windowsVirtualKeyCode: 27,
		});
		await cdp.send("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "Escape",
			code: "Escape",
			windowsVirtualKeyCode: 27,
		});
		await cdp.send("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "F1",
			code: "F1",
			windowsVirtualKeyCode: 112,
		});
		await cdp.send("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "F1",
			code: "F1",
			windowsVirtualKeyCode: 112,
		});
		opened = await waitForQuickInput(cdp);
	}
	if (!opened) throw new Error("Command palette did not open");
	await cdp.send("Runtime.evaluate", {
		expression: `(() => {
			const input = document.querySelector(".quick-input-widget input");
			if (!input) return false;
			input.focus();
			const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
			setValue.call(input, ${JSON.stringify(`>${label}`)});
			input.dispatchEvent(new Event("input", { bubbles: true }));
			return input.value;
		})()`,
		returnByValue: true,
	});
	const matches = await waitForCommandMatch(cdp, label);
	if (process.env.HITCHQUILL_SMOKE_DEBUG)
		console.log(`[smoke] ${label} → ${JSON.stringify(matches.slice(0, 5))}`);
	if (!matches.some((item) => item.toLowerCase().includes("hitchquill"))) {
		const diagnostic = await cdp.send("Runtime.evaluate", {
			expression: `({
				value: document.querySelector(".quick-input-widget input")?.value,
				text: document.querySelector(".quick-input-widget")?.innerText,
				rows: Array.from(document.querySelectorAll(".monaco-list-row")).slice(0, 20).map((row) => row.textContent || "")
			})`,
			returnByValue: true,
		});
		throw new Error(
			`Command palette did not resolve ${JSON.stringify(label)}: ${JSON.stringify({ matches, diagnostic: diagnostic.result.value })}`,
		);
	}
	// Fuzzy ranking can put a different command first (for example a longer
	// title sharing the same words), so move the selection onto the row whose
	// label is exactly the requested command before pressing Enter.
	const offset = await cdp.send("Runtime.evaluate", {
		expression: `(() => {
			const rows = Array.from(document.querySelectorAll(".quick-input-list .monaco-list-row"));
			const label = (row) => (row.querySelector(".label-name")?.textContent || row.getAttribute("aria-label") || "").trim();
			const target = rows.findIndex((row) => label(row) === ${JSON.stringify(label)});
			const focused = rows.findIndex((row) => row.classList.contains("focused"));
			return target < 0 ? 0 : target - Math.max(focused, 0);
		})()`,
		returnByValue: true,
	});
	for (let step = 0; step < (offset.result.value || 0); step++) {
		for (const type of ["keyDown", "keyUp"])
			await cdp.send("Input.dispatchKeyEvent", {
				type,
				key: "ArrowDown",
				code: "ArrowDown",
				windowsVirtualKeyCode: 40,
			});
	}
	await cdp.send("Input.dispatchKeyEvent", {
		type: "keyDown",
		key: "Enter",
		code: "Enter",
		windowsVirtualKeyCode: 13,
	});
	await cdp.send("Input.dispatchKeyEvent", {
		type: "keyUp",
		key: "Enter",
		code: "Enter",
		windowsVirtualKeyCode: 13,
	});
	await delay(800);
}

async function waitForQuickInput(cdp) {
	const deadline = Date.now() + 3_000;
	while (Date.now() < deadline) {
		const response = await cdp.send("Runtime.evaluate", {
			expression:
				'Boolean(document.querySelector(".quick-input-widget input"))',
			returnByValue: true,
		});
		if (response.result.value) return true;
		await delay(50);
	}
	return false;
}

async function waitForCommandMatch(cdp, label) {
	const deadline = Date.now() + 3_000;
	let matches = [];
	while (Date.now() < deadline) {
		const response = await cdp.send("Runtime.evaluate", {
			expression: `Array.from(document.querySelectorAll(".quick-input-list .monaco-list-row")).map((row) => row.textContent || "").filter((text) => text.toLowerCase().includes(${JSON.stringify(label.replace(/^HitchQuill:\\s*/i, "").toLowerCase())}))`,
			returnByValue: true,
		});
		matches = response.result.value || [];
		if (matches.length) return matches;
		await delay(50);
	}
	return matches;
}

async function waitForWorkbenchText(cdp, process, pattern) {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression: "document.body.innerText",
			returnByValue: true,
		});
		if (pattern.test(response.result.value || "")) return;
		await delay(200);
	}
	throw new Error(`The workbench never showed ${pattern}`);
}

async function waitForAppShell(cdp, process) {
	const screens = [
		"Headquarters",
		"Workspace",
		"Orchestrations",
		"Scheduled",
		"Library",
	];
	const deadline = Date.now() + 20_000;
	let labels = [];
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression:
				'[...document.querySelectorAll(".hq-shell-tab")].map((tab) => tab.getAttribute("aria-label") || "")',
			returnByValue: true,
		});
		labels = response.result.value || [];
		if (screens.every((screen) => labels.includes(screen))) return;
		await delay(200);
	}
	throw new Error(
		`The app shell's top bar did not show its screens: ${JSON.stringify(labels)}`,
	);
}

async function waitForClassicLayout(cdp, process) {
	const deadline = Date.now() + 12_000;
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression:
				'!document.querySelector(".hq-shell-tab") && (document.querySelector(".part.activitybar")?.offsetWidth ?? 0) > 0',
			returnByValue: true,
		});
		if (response.result.value === true) return;
		await delay(200);
	}
	throw new Error(
		"The classic editor layout did not come back: the app shell is still on",
	);
}

async function waitForEditorTabs(cdp, minimum, process) {
	const deadline = Date.now() + 12_000;
	let labels = [];
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression: `Array.from(document.querySelectorAll(".tabs-container .tab")).map((tab) => tab.getAttribute("aria-label") || tab.textContent || "").filter((label) => /New chat · [a-f0-9]{6}|Grid(?: · \\d+)?|Chat Navigator/i.test(label))`,
			returnByValue: true,
		});
		labels = response.result.value || [];
		if (labels.length >= minimum) return labels;
		await delay(200);
	}
	throw new Error(
		`Expected ${minimum} HitchQuill editor tab(s), found ${JSON.stringify(labels)}`,
	);
}

async function waitForChatNavigatorSidebar(cdp, process) {
	const deadline = Date.now() + 12_000;
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression:
				// The Chats view hides the native title strip and draws its own
				// header inside the webview, so check the mounted container.
				'(() => { const sidebar = document.querySelector(".part.sidebar"); const text = sidebar?.innerText || ""; return Boolean(sidebar?.querySelector(\'.composite[id="workbench.view.extension.hitchquill"] .webview, .composite[id="workbench.view.extension.hitchquill"] iframe, .composite[id="workbench.view.extension.hitchquill"] .pane-body\')) && !/There is no data provider registered/i.test(text); })()',
			returnByValue: true,
		});
		if (response.result.value) return;
		await delay(200);
	}
	throw new Error("The Chats sidebar did not become visible");
}

async function waitForSideBySideChats(cdp, process) {
	const deadline = Date.now() + 12_000;
	let groups = [];
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression: `Array.from(document.querySelectorAll(".editor-group-container")).map((group, index) => ({ index, labels: Array.from(group.querySelectorAll(".tabs-container .tab")).map((tab) => tab.getAttribute("aria-label") || tab.textContent || "").filter((label) => /New chat · [a-f0-9]{6}/i.test(label)) })).filter((group) => group.labels.length > 0)`,
			returnByValue: true,
		});
		groups = response.result.value || [];
		if (
			groups.length >= 2 &&
			new Set(groups.flatMap((group) => group.labels)).size >= 2
		) {
			return groups;
		}
		await delay(200);
	}
	throw new Error(
		`Expected two distinct HitchQuill chats in separate editor groups, found ${JSON.stringify(groups)}`,
	);
}

async function activateFirstDraftTab(cdp) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: `(() => {
			const tabs = Array.from(document.querySelectorAll(".tabs-container .tab"));
			const target = tabs.find((tab) => /New chat · [a-f0-9]{6}/i.test(tab.getAttribute("aria-label") || tab.textContent || ""));
			target?.click();
			return target?.getAttribute("aria-label") || target?.textContent || "";
		})()`,
		returnByValue: true,
	});
	if (!response.result.value)
		throw new Error("Unable to activate a blank HitchQuill draft");
	await delay(500);
}

// The editor appends the group to a tab's accessible name ("New chat · 1a2b3c,
// Editor Group 2"), so a tab is present under its own label or followed by ", ...".
async function assertEditorTabPresent(cdp, label) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: `(() => { const tabs = Array.from(document.querySelectorAll(".tabs-container .tab")).map((tab) => tab.getAttribute("aria-label") || tab.textContent || ""); return { found: tabs.some((name) => name === ${JSON.stringify(label)} || name.startsWith(${JSON.stringify(`${label}, `)})), tabs }; })()`,
		returnByValue: true,
	});
	if (!response.result.value?.found) {
		throw new Error(
			`Sending one draft replaced or closed isolated tab ${JSON.stringify(label)}; the open tabs are ${JSON.stringify(response.result.value?.tabs ?? [])}`,
		);
	}
}

async function activeHitchQuillChatTab(cdp) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: `(() => {
			const tabs = Array.from(document.querySelectorAll(".tabs-container .tab"));
			const active = tabs.find((tab) => {
				const label = tab.getAttribute("aria-label") || tab.textContent || "";
				return (tab.classList.contains("active") || tab.getAttribute("aria-selected") === "true") && /HitchQuill|New chat · [a-f0-9]{6}/i.test(label) && !/^Grid(?: · \\d+)?$|Chat Navigator/i.test(label);
			});
			return active?.getAttribute("aria-label") || active?.textContent || "";
		})()`,
		returnByValue: true,
	});
	if (!response.result.value) {
		throw new Error(
			"First prompt did not remain attached to an active HitchQuill chat",
		);
	}
	return response.result.value;
}

async function activateHitchQuillChatTab(cdp, label) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: `(() => {
			const tab = Array.from(document.querySelectorAll(".tabs-container .tab")).find((candidate) => (candidate.getAttribute("aria-label") || candidate.textContent || "") === ${JSON.stringify(label)});
			tab?.click();
			return Boolean(tab);
		})()`,
		returnByValue: true,
	});
	if (!response.result.value) {
		throw new Error(
			`Recovered HitchQuill chat tab was not visible: ${JSON.stringify(label)}`,
		);
	}
	await delay(500);
}

async function sendPromptToActiveChat(cdp, port, text) {
	// The Grid window may be in front; the chat is in the main window.
	await focusMainWindow(cdp);
	const response = await cdp.send("Runtime.evaluate", {
		expression: `(() => {
			const groups = Array.from(document.querySelectorAll(".editor-group-container"));
			const group = groups.find((candidate) => candidate.querySelector(".tab.active")) || groups.find((candidate) => candidate.querySelector('[aria-selected="true"]')) || groups[0];
			const rect = group?.getBoundingClientRect();
			return rect ? { left: rect.left, right: rect.right, bottom: rect.bottom } : undefined;
		})()`,
		returnByValue: true,
	});
	const rect = response.result.value;
	if (!rect)
		throw new Error("Active HitchQuill editor group had no visible bounds");
	const x = (rect.left + rect.right) / 2;
	// The composer sits above its model/permission controls and workspace strip.
	// Target the textarea centre, not the controls row beneath it.
	const y = rect.bottom - 118;
	await cdp.send("Input.dispatchMouseEvent", {
		type: "mousePressed",
		x,
		y,
		button: "left",
		clickCount: 1,
	});
	await cdp.send("Input.dispatchMouseEvent", {
		type: "mouseReleased",
		x,
		y,
		button: "left",
		clickCount: 1,
	});
	if (await submitPromptInVisibleWebview(port, text)) return;
	await cdp.send("Input.insertText", { text });
	await cdp.send("Input.dispatchKeyEvent", {
		type: "keyDown",
		key: "Enter",
		code: "Enter",
		windowsVirtualKeyCode: 13,
		modifiers: 4,
	});
	await cdp.send("Input.dispatchKeyEvent", {
		type: "keyUp",
		key: "Enter",
		code: "Enter",
		windowsVirtualKeyCode: 13,
		modifiers: 4,
	});
	await cdp.send("Input.dispatchKeyEvent", {
		type: "keyDown",
		key: "Enter",
		code: "Enter",
		windowsVirtualKeyCode: 13,
		modifiers: 2,
	});
	await cdp.send("Input.dispatchKeyEvent", {
		type: "keyUp",
		key: "Enter",
		code: "Enter",
		windowsVirtualKeyCode: 13,
		modifiers: 2,
	});
}

async function submitPromptInVisibleWebview(port, text) {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const response = await fetch(`http://127.0.0.1:${port}/json/list`);
		if (!response.ok) {
			await delay(100);
			continue;
		}
		const targets = await response.json();
		for (const target of targets) {
			if (!target.webSocketDebuggerUrl) continue;
			if (target.url.includes("/workbench/workbench.html")) continue;
			// Workers never answer DOM calls; chat composers live in webview
			// iframes (the Grid and Library windows are pages).
			if (target.type !== "iframe" && target.type !== "page") continue;
			let webview;
			try {
				webview = await connectCdp(target.webSocketDebuggerUrl);
				await webview.send("Runtime.enable");
				const result = await webview.send("Runtime.evaluate", {
					expression: `(async () => {
					const documents = [document, ...Array.from(document.querySelectorAll("iframe"), (frame) => {
						try { return frame.contentDocument; } catch { return undefined; }
					}).filter(Boolean)];
					const chatDocument = documents.find((candidate) => candidate.querySelector("#prompt"));
					const prompt = chatDocument?.querySelector("#prompt");
					const send = chatDocument?.querySelector("#send");
					if (document.visibilityState !== "visible" || !prompt || !send) {
						return prompt ? "composer " + document.visibilityState + " send=" + Boolean(send) : false;
					}
					const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
					setValue.call(prompt, ${JSON.stringify(text)});
					prompt.dispatchEvent(new Event("input", { bubbles: true }));
					send.click();
					// Mode suggestions intentionally require a second explicit choice.
					// The smoke prompt may trigger that heuristic, so exercise the
					// normal "Send as <current mode>" action. Rendering that action is
					// asynchronous, so wait for it instead of leaking keystrokes into
					// the outer workbench and reporting a false successful submission.
					for (let attempt = 0; attempt < 30 && prompt.value; attempt += 1) {
						await new Promise((resolve) => setTimeout(resolve, 100));
						const sendAs = Array.from(chatDocument.querySelectorAll("#action-banner-actions button"))
							.find((button) => /^Send as /i.test(button.textContent || ""));
						sendAs?.click();
					}
					return prompt.value === "" ? true : "not sent: disabled=" + send.disabled;
				})()`,
					returnByValue: true,
					awaitPromise: true,
				});
				if (result.result.value === true) return true;
				if (
					result.result.value &&
					globalThis.process.env.HITCHQUILL_SMOKE_DEBUG
				)
					console.log(`[smoke] submit: ${result.result.value}`);
			} catch (error) {
				if (globalThis.process.env.HITCHQUILL_SMOKE_DEBUG)
					console.log(`[smoke] submit ${target.type} ${String(error)}`);
				// Not every Electron debug target exposes a DOM Runtime. Keep
				// looking for the active HitchQuill webview.
			} finally {
				await webview?.close();
			}
		}
		await delay(100);
	}
	return false;
}

/**
 * Chat history is plain JSON, one file per chat plus an index (a history key
 * that can be lost would take the history with it). The prompt just sent must
 * be readable in it, and the files must still be there after a daemon restart.
 */
async function readSessionStore(legacyStorePath, promptText) {
	const sessionsDir = path.join(path.dirname(legacyStorePath), "sessions");
	const files = (await readdir(sessionsDir))
		.filter((name) => name.endsWith(".json"))
		.sort();
	if (!files.includes("index.json") || files.length < 2) {
		throw new Error("Canonical per-session history was not persisted");
	}
	const sizes = {};
	let promptFound = false;
	for (const name of files) {
		const bytes = await readFile(path.join(sessionsDir, name));
		try {
			JSON.parse(bytes.toString("utf8"));
		} catch {
			throw new Error(`Canonical session file ${name} is not valid JSON`);
		}
		sizes[name] = bytes.length;
		if (promptText && bytes.includes(Buffer.from(promptText)))
			promptFound = true;
	}
	if (promptText && !promptFound) {
		throw new Error(
			`The prompt ${JSON.stringify(promptText)} is not in the saved chat history`,
		);
	}
	return { sessionsDir, sizes };
}

async function assertSessionStoreRetained(storePath, beforeRestart) {
	const afterRestart = await readSessionStore(storePath);
	for (const [name, size] of Object.entries(beforeRestart.sizes)) {
		if (name === "index.json") continue;
		const after = afterRestart.sizes[name];
		if (after === undefined || after < size) {
			throw new Error(`Daemon restart lost saved chat history in ${name}`);
		}
	}
}

async function waitForCanonicalRunStore(
	storePath,
	promptText,
	process,
	baseline,
	port,
) {
	const deadline = Date.now() + 15_000;
	let state;
	while (Date.now() < deadline) {
		assertRunning(process);
		try {
			state = readCanonicalRunStore(storePath);
			const completedRun = state.completedRuns.find(
				(run) =>
					!baseline.completedRuns.some((prior) => prior.runId === run.runId),
			);
			if (state.eventCount > baseline.eventCount && completedRun) {
				if (
					completedRun.kinds[0] !== "run.started" ||
					completedRun.kinds.at(-1) !== "run.completed"
				) {
					throw new Error(
						`canonical run lifecycle was incomplete: ${JSON.stringify(completedRun)}`,
					);
				}
				return state;
			}
		} catch (error) {
			// An incomplete lifecycle is a real failure; a store that is still
			// being written is just not ready yet.
			if (
				error instanceof Error &&
				/lifecycle was incomplete/.test(error.message)
			)
				throw error;
		}
		await delay(200);
	}
	const webviews = await readWebviewTexts(port);
	throw new Error(
		`Prompt did not append canonical run events for ${JSON.stringify(promptText)}: ${JSON.stringify({ state, webviews })}`,
	);
}

/** Evaluate `source` (a function expression taking a Document) in every
 * webview document, returning the first non-null result. */
async function evaluateInWebviews(port, source) {
	const response = await fetch(`http://127.0.0.1:${port}/json/list`);
	if (!response.ok) return undefined;
	for (const target of await response.json()) {
		if (!target.webSocketDebuggerUrl) continue;
		if (target.url.includes("/workbench/workbench.html")) continue;
		let webview;
		try {
			// A hidden or busy target can leave a CDP call unanswered; never
			// let one stall the whole smoke run.
			const timeout = (promise) =>
				Promise.race([
					promise,
					delay(3_000).then(() => {
						throw new Error("webview target timed out");
					}),
				]);
			webview = await timeout(connectCdp(target.webSocketDebuggerUrl));
			const result = await timeout(
				webview.send("Runtime.evaluate", {
					expression: `(() => {
					const run = ${source};
					const documents = [document, ...Array.from(document.querySelectorAll("iframe"), (frame) => {
						try { return frame.contentDocument; } catch { return undefined; }
					}).filter(Boolean)];
					for (const candidate of documents) {
						const value = run(candidate);
						if (value !== undefined && value !== null) return value;
					}
					return null;
				})()`,
					returnByValue: true,
				}),
			);
			if (result.result.value !== null && result.result.value !== undefined)
				return result.result.value;
		} catch {
			// Not every target exposes a DOM Runtime.
		} finally {
			await webview?.close();
		}
	}
	return undefined;
}

/** The Review panel's identity header and changes text. */
function readReviewPanel(port) {
	return evaluateInWebviews(
		port,
		`(doc) => {
			const header = doc.getElementById("rv-identity");
			const review = doc.getElementById("review");
			if (!review) return null;
			return {
				title: header?.querySelector(".rv-identity-title")?.textContent || "",
				inactive: header?.dataset.inactive === "true",
				tooltip: header?.title || "",
				text: review.innerText,
				ship: Boolean(review.querySelector('[aria-label="Ship"]')),
			};
		}`,
	);
}

/** Wait until Review names `expected` (a chat title) in its header. */
async function waitForReviewTitle(port, expected, process) {
	const deadline = Date.now() + 8_000;
	let panel;
	while (Date.now() < deadline) {
		assertRunning(process);
		panel = await readReviewPanel(port);
		if (panel?.title === expected && !panel.inactive) return panel;
		await delay(200);
	}
	throw new Error(
		`Review did not follow ${JSON.stringify(expected)}: ${JSON.stringify(panel)}`,
	);
}

/** Activate an editor tab the way a person does: the workbench activates
 * tabs on mouse down, which a synthetic DOM click() never sends. */
async function clickEditorTab(cdp, label) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: `(() => {
			const tab = Array.from(document.querySelectorAll(".tabs-container .tab")).find((candidate) => (candidate.getAttribute("aria-label") || candidate.textContent || "") === ${JSON.stringify(label)});
			if (!tab) return null;
			tab.scrollIntoView({ block: "nearest", inline: "nearest" });
			const rect = tab.getBoundingClientRect();
			return { x: rect.left + Math.min(rect.width / 2, 40), y: rect.top + rect.height / 2 };
		})()`,
		returnByValue: true,
	});
	const point = response.result.value;
	if (!point) throw new Error(`Editor tab not found: ${JSON.stringify(label)}`);
	await clickPoint(cdp, point);
}

/** Raise the main window and keep it focused for synthetic input. */
async function focusMainWindow(cdp) {
	await cdp.send("Page.bringToFront").catch(() => undefined);
	await cdp
		.send("Emulation.setFocusEmulationEnabled", { enabled: true })
		.catch(() => undefined);
}

async function clickPoint(cdp, point) {
	// A person clicking a window also focuses it; synthetic CDP input does
	// not, and the editor follows the focused window (Grid/Library windows).
	await focusMainWindow(cdp);
	for (const type of ["mousePressed", "mouseReleased"])
		await cdp.send("Input.dispatchMouseEvent", {
			type,
			...point,
			button: "left",
			clickCount: 1,
		});
	// Park the pointer on the status bar so no hover tooltip lands in a
	// screenshot.
	await cdp.send("Input.dispatchMouseEvent", {
		type: "mouseMoved",
		x: 600,
		y: (await windowHeight(cdp)) - 4,
	});
	await delay(500);
}

async function windowHeight(cdp) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: "window.innerHeight",
		returnByValue: true,
	});
	return response.result.value || 800;
}

/** Hide the bottom panel (the terminal step leaves it open) so the evidence
 * shows chats, the grid and Library at full height. */
async function hideBottomPanel(cdp) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: `(() => {
			const button = Array.from(document.querySelectorAll(".part.panel [aria-label], .part.panel [title]")).find((item) => /^(?:Hide|Close) Panel|^Hide the Panel/i.test(item.getAttribute("aria-label") || item.getAttribute("title") || "") && item.getBoundingClientRect().width > 0);
			if (!button) return null;
			const rect = button.getBoundingClientRect();
			return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
		})()`,
		returnByValue: true,
	});
	if (response.result.value) await clickPoint(cdp, response.result.value);
	else if (globalThis.process.env.HITCHQUILL_SMOKE_DEBUG) {
		const labels = await cdp.send("Runtime.evaluate", {
			expression: `Array.from(document.querySelectorAll(".part.panel [aria-label], .part.panel [title]"), (item) => item.getAttribute("aria-label") || item.getAttribute("title")).slice(0, 40)`,
			returnByValue: true,
		});
		console.log(
			`[smoke] panel close not found: ${JSON.stringify(labels.result.value)}`,
		);
	}
}

/** A tab label without the workbench's ", Editor Group N" suffix. */
function tabTitle(label) {
	return label.replace(/, Editor Group \d+$/, "");
}

/** The header title Review shows for a chat tab ("New chat · ab12cd" is a
 * blank draft, which the header calls "New chat"). */
function reviewTitleForTab(label) {
	return tabTitle(label).replace(/^New chat · [a-f0-9]{6}$/i, "New chat");
}

/** The Chats sidebar and Review panel hide their native title strip; the
 * webview must then fill the part to its bottom edge (no blank band). */
async function assertPartsFillHeight(cdp) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: `(() => ["sidebar", "auxiliarybar"].map((name) => {
			const part = document.querySelector(".part." + name);
			const content = part?.querySelector(":scope > .content");
			if (!part || !content || part.getBoundingClientRect().height === 0) return { name, visible: false };
			const partRect = part.getBoundingClientRect();
			const contentRect = content.getBoundingClientRect();
			return { name, visible: true, titleHidden: part.classList.contains("title-hidden"), gap: Math.round(partRect.bottom - contentRect.bottom), top: Math.round(contentRect.top - partRect.top) };
		}))()`,
		returnByValue: true,
	});
	const parts = response.result.value || [];
	const bad = parts.filter(
		(part) => part.visible && (!part.titleHidden || part.gap > 1),
	);
	if (bad.length || !parts.some((part) => part.visible))
		throw new Error(
			`HitchQuill side bars leave a blank band or show the native title: ${JSON.stringify(parts)}`,
		);
	return parts;
}

async function editorTabLabels(cdp) {
	const response = await cdp.send("Runtime.evaluate", {
		expression: `Array.from(document.querySelectorAll(".tabs-container .tab")).map((tab) => tab.getAttribute("aria-label") || tab.textContent || "")`,
		returnByValue: true,
	});
	return response.result.value || [];
}

async function waitForGridTiles(cdp, port, minimum, process) {
	const deadline = Date.now() + 12_000;
	let state;
	while (Date.now() < deadline) {
		assertRunning(process);
		const labels = await editorTabLabels(cdp);
		// The Grid is a window of its own, never a main-window tab.
		const tabs = labels.filter((label) => /^Grid(?: · \d+)?\b/.test(label));
		const windows = (await pageTargets(port))
			.map((target) => target.title)
			.filter((title) => /^HitchQuill Grid\b/.test(title));
		const tiles = await evaluateInWebviews(
			port,
			`(doc) => doc.getElementById("grid") ? doc.querySelectorAll("#grid .tile").length : null`,
		);
		state = { tabs, windows, tiles };
		if (tabs.length === 0 && windows.length === 1 && tiles >= minimum)
			return state;
		await delay(300);
	}
	throw new Error(
		`Grid did not show ${minimum} tiles: ${JSON.stringify(state)}`,
	);
}

async function waitForSidebarChats(port, minimum, process) {
	const deadline = Date.now() + 12_000;
	let rows;
	while (Date.now() < deadline) {
		assertRunning(process);
		rows = await evaluateInWebviews(
			port,
			`(doc) => doc.querySelector(".chat-row") ? Array.from(doc.querySelectorAll(".chat-row .row-title"), (row) => row.textContent) : null`,
		);
		if (rows?.length >= minimum) break;
		await delay(300);
	}
	if (!(rows?.length >= minimum))
		throw new Error(
			`Chats sidebar shows ${JSON.stringify(rows)}, expected ${minimum}+ chats`,
		);
	if (rows.some((title) => /New HitchQuill chat/.test(title)))
		throw new Error(
			`Chats sidebar uses the old draft title: ${JSON.stringify(rows)}`,
		);
	return rows;
}

/** Layout A evidence from the real window: Review following split chats,
 * the Chats sidebar, a finished turn, the grid, and Library Usage. */
async function captureLayoutEvidence(cdp, port, process, tabs) {
	try {
		return await captureLayoutEvidenceSteps(cdp, port, process, tabs);
	} catch (error) {
		await captureScreenshot(cdp, path.join(evidenceDir, "layout-failure.png"));
		const labels = await editorTabLabels(cdp);
		throw new Error(
			`${error instanceof Error ? error.message : String(error)} (tabs: ${JSON.stringify(labels)})`,
		);
	}
}

async function captureLayoutEvidenceSteps(cdp, port, process, tabs) {
	const shots = [];
	const shot = async (name) => {
		if (globalThis.process.env.HITCHQUILL_SMOKE_DEBUG)
			console.log(`[smoke] capture ${name}`);
		const file = path.join(evidenceDir, name);
		await captureScreenshot(cdp, file);
		shots.push(file);
	};
	// Closing the Grid window disposes the Grid only: every chat tab stays.
	// (It also hands focus back to the main window for the steps below.)
	await closeDedicatedWindow(port, /^HitchQuill Grid\b/, process);
	await hideBottomPanel(cdp);
	// Two split chats: the one that ran the fake prompt and a blank draft.
	const chatTab = (label) =>
		/New chat · [a-f0-9]{6}|HitchQuill/i.test(label) &&
		!/^Grid\b|Chat Navigator|Library/.test(label);
	const labels = (await editorTabLabels(cdp)).filter(chatTab);
	if (labels.length < 2)
		throw new Error(
			`Closing the Grid window closed chats: ${JSON.stringify(labels)}`,
		);
	const draft =
		labels.find(
			(label) => tabTitle(label) === tabTitle(tabs.isolatedDraftTab),
		) ?? tabs.isolatedDraftTab;
	const bound = labels.find((label) => label !== draft) ?? tabs.boundChatTab;

	// Review names the chat it shows, and switches as focus moves between
	// split chat editors.
	await clickEditorTab(cdp, bound);
	const boundReview = await waitForReviewTitle(
		port,
		reviewTitleForTab(bound),
		process,
	);
	if (!/Showing the active chat/.test(boundReview.tooltip))
		throw new Error(`Review header tooltip: ${JSON.stringify(boundReview)}`);
	await assertPartsFillHeight(cdp);
	await shot("review-follows-chat-a.png");
	await clickEditorTab(cdp, draft);
	const draftReview = await waitForReviewTitle(
		port,
		reviewTitleForTab(draft),
		process,
	);
	if (draftReview.ship || !/Nothing to review yet/.test(draftReview.text))
		throw new Error(
			`Review shows Ship for a chat with no changes: ${JSON.stringify(draftReview)}`,
		);
	await shot("review-follows-chat-b.png");

	// A third chat, so the sidebar list has several rows.
	await runCommand(cdp, "HitchQuill: New Chat");
	await waitForSidebarChats(port, 3, process);
	await delay(500);
	await assertPartsFillHeight(cdp);
	await shot("chats-sidebar.png");

	// The chat that ran the fake prompt shows its finished turn.
	await clickEditorTab(cdp, bound);
	await delay(800);
	await shot("chat-finished-turn.png");

	// "Open Grid" opens exactly one grid tab and no new chat editors.
	const chatTabsBefore = (await editorTabLabels(cdp)).filter((label) =>
		/New chat · |HitchQuill/.test(label),
	).length;
	await runCommand(cdp, "HitchQuill: Open Grid");
	await delay(1_000);
	// A fresh grid starts empty: add every chat through its own picker.
	await evaluateInWebviews(
		port,
		`(doc) => {
			const grid = doc.getElementById("grid");
			if (!grid) return null;
			if (grid.querySelector(".tile")) return true;
			(doc.getElementById("empty-select") || Array.from(doc.querySelectorAll("#grid button")).find((button) => /^Add chats$/.test(button.textContent.trim())))?.click();
			for (const input of doc.querySelectorAll("#choices input[type=checkbox]")) if (!input.checked) input.click();
			doc.getElementById("apply")?.click();
			return true;
		}`,
	);
	const grid = await waitForGridTiles(cdp, port, 2, process);
	const chatTabsAfter = (await editorTabLabels(cdp)).filter((label) =>
		/New chat · |HitchQuill/.test(label),
	).length;
	if (chatTabsAfter !== chatTabsBefore)
		throw new Error(
			`Open Grid opened chat editors (${chatTabsBefore} → ${chatTabsAfter})`,
		);
	await delay(800);
	await shot("grid-tiles.png");
	if (globalThis.process.env.HITCHQUILL_SMOKE_DEBUG)
		console.log(`[smoke] grid ${JSON.stringify(grid)}`);

	// Drag a chat row from the Chats sidebar onto a tile's right edge: the
	// grid shows the split preview, then splits that tile with the chat.
	await dragChatIntoGrid(port, process, shot);
	// Drop a sidebar chat on a chat composer: it attaches as context.
	await dragChatIntoComposer(port, process);

	// Grid window evidence (the window's own page, not the main window).
	const gridTarget = await waitForDedicatedWindow(
		port,
		/^HitchQuill Grid\b/,
		process,
	);
	const gridShot = path.join(evidenceDir, "grid-window.png");
	await captureTargetScreenshot(gridTarget, gridShot);
	shots.push(gridShot);

	// Library opens (deep-linked at Usage) in a smaller window of its own.
	await runCommand(cdp, "HitchQuill: Open Usage & Spend");
	const libraryTarget = await waitForDedicatedWindow(
		port,
		/^HitchQuill Library$/,
		process,
	);
	await assertNoEditorTab(cdp, /^Library\b/, "Library");
	await delay(1_500);
	const librarySection = await evaluateInWebviews(
		port,
		`(doc) => doc.querySelector(".lib-nav [role=tab][aria-selected=true]")?.textContent ?? null`,
	);
	if (librarySection !== "Usage")
		throw new Error(
			`Open Usage & Spend did not select Usage: ${JSON.stringify(librarySection)}`,
		);
	const libraryShot = path.join(evidenceDir, "library-usage.png");
	await captureTargetScreenshot(libraryTarget, libraryShot);
	shots.push(libraryShot);
	await assertDedicatedWindowCount(port, /^HitchQuill Library$/, 1);
	return shots;
}

/** The Grid's layout as rendered: the split tree with each pane's share
 * (rounded), each tile's chat (its session id once it has one) and whether
 * it is an unsent draft, and the focused and maximised tiles' chats. */
function readGridLayout(port) {
	return evaluateInWebviews(
		port,
		`(doc) => {
			const grid = doc.getElementById("grid");
			if (!grid || !grid.querySelector(".tile")) return null;
			const share = (el) => Math.round(Number.parseFloat(el.style.flex) * 100) / 100 || 1;
			const node = (el) => {
				if (el.classList.contains("tile-split"))
					return { dir: el.classList.contains("dir-col") ? "col" : "row", children: Array.from(el.children).filter((child) => !child.classList.contains("tile-resizer")).map((child) => ({ share: share(child), node: node(child) })) };
				const card = el.classList.contains("tile-leaf") ? el.querySelector(".tile") : null;
				if (card) return { chat: card.dataset.chatId, draft: card.classList.contains("status-draft") };
				return el.firstElementChild ? node(el.firstElementChild) : null;
			};
			return {
				tree: node(grid.firstElementChild),
				focused: grid.querySelector(".tile.f")?.dataset.chatId ?? null,
				maximized: grid.querySelector(".tile.maximized")?.dataset.chatId ?? null,
			};
		}`,
	);
}

/** The layout's session-backed part, as pruneTile() leaves it. The smoke
 * runs with in-memory secret storage, so unsent drafts do not survive a
 * relaunch (in the app they do); every chat with a session must come back
 * exactly where it was. */
function sessionLayout(layout) {
	const prune = (node) => {
		if (!node) return null;
		if (!node.dir) return node.draft ? null : { chat: node.chat };
		const kept = node.children
			.map((child) => ({ share: child.share, node: prune(child.node) }))
			.filter((child) => child.node);
		if (!kept.length) return null;
		if (kept.length === 1) return kept[0].node;
		const total = kept.reduce((sum, child) => sum + child.share, 0);
		return {
			dir: node.dir,
			children: kept.map((child) => ({
				share: Math.round((child.share / total) * 100) / 100,
				node: child.node,
			})),
		};
	};
	return { tree: prune(layout?.tree), focused: layout?.focused ?? null };
}

function sameLayout(a, b) {
	const same = (x, y) => {
		if (!x || !y) return x === y;
		if (Boolean(x.dir) !== Boolean(y.dir)) return false;
		if (!x.dir) return x.chat === y.chat;
		return (
			x.dir === y.dir &&
			x.children.length === y.children.length &&
			x.children.every(
				(child, index) =>
					Math.abs(child.share - y.children[index].share) <= 0.02 &&
					same(child.node, y.children[index].node),
			)
		);
	};
	return a.focused === b.focused && same(a.tree, b.tree);
}

/** Two session-backed chats on the Grid (the bound chat and a fork of it),
 * an uneven split between them and the fork focused; returns the
 * session-backed layout once it has been saved. */
async function prepareGridForRelaunch(cdp, port, process, boundTab) {
	const label =
		(await editorTabLabels(cdp)).find(
			(candidate) => tabTitle(candidate) === tabTitle(boundTab),
		) ?? boundTab;
	await clickEditorTab(cdp, label);
	await delay(500);
	await runCommand(cdp, "HitchQuill: Fork Current Chat");
	await waitForSidebarChats(port, 4, process);
	await delay(1_000);
	await waitForDedicatedWindow(port, /^HitchQuill Grid\b/, process);
	// Add the chats not on the grid yet (so the fork) through the Grid's
	// own "Add chats" picker (its header button opens it asynchronously).
	await evaluateInWebviews(
		port,
		`(doc) => {
			if (!doc.getElementById("grid")) return null;
			(doc.querySelector(".grid-head-add") || doc.getElementById("empty-select"))?.click();
			return true;
		}`,
	);
	await delay(600);
	const added = await evaluateInWebviews(
		port,
		`(doc) => {
			if (!doc.getElementById("choices")) return null;
			const rows = Array.from(doc.querySelectorAll("#choices input[type=checkbox]"));
			for (const input of rows) if (!input.checked) input.click();
			doc.getElementById("apply")?.click();
			return rows.length;
		}`,
	);
	if (!added) throw new Error(`The Add chats picker listed no chats: ${added}`);
	await waitForGridTiles(cdp, port, 4, process);
	const prepared = await evaluateInWebviews(
		port,
		`(doc) => {
			const grid = doc.getElementById("grid");
			if (!grid) return null;
			const sessionTiles = () => Array.from(grid.querySelectorAll(".tile:not(.status-draft)"));
			const fork = sessionTiles().find((card) => /Fork/.test(card.getAttribute("aria-label") || ""));
			if (!fork || sessionTiles().length < 2) return { tiles: sessionTiles().length, fork: Boolean(fork) };
			// Widen the first pane of the fork's split.
			const split = fork.closest(".tile-split");
			const resizer = split && Array.from(split.children).find((child) => child.classList.contains("tile-resizer"));
			if (!resizer) return { resizer: false };
			const key = split.classList.contains("dir-col") ? "ArrowDown" : "ArrowRight";
			for (let step = 0; step < 2; step++)
				resizer.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
			Array.from(grid.querySelectorAll(".tile")).find((card) => card.dataset.chatId === fork.dataset.chatId)?.focus();
			return true;
		}`,
	);
	if (prepared !== true)
		throw new Error(
			`Could not prepare the Grid for the relaunch: ${JSON.stringify(prepared)}`,
		);
	// Focus the fork once the resize has re-rendered (and its separator
	// has taken keyboard focus), the way a click does.
	await delay(400);
	const focused = await evaluateInWebviews(
		port,
		`(doc) => {
			const grid = doc.getElementById("grid");
			if (!grid) return null;
			const fork = Array.from(grid.querySelectorAll(".tile:not(.status-draft)")).find((card) => /Fork/.test(card.getAttribute("aria-label") || ""));
			if (!fork) return false;
			fork.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
			fork.focus();
			return fork.dataset.chatId;
		}`,
	);
	// The focus change is saved after a short debounce.
	await delay(1_500);
	const layout = sessionLayout(await readGridLayout(port));
	if (!layout.tree?.dir || !focused || layout.focused !== focused)
		throw new Error(
			`Grid layout before relaunch has no session split or focused fork: ${JSON.stringify({ layout, focused })}`,
		);
	return layout;
}

/** Quit the app the way a person does (⌘Q), so window and workspace state
 * are saved, and wait for it to exit. */
async function quitApp(cdp, process) {
	await focusMainWindow(cdp);
	for (const type of ["keyDown", "keyUp"])
		await cdp
			.send("Input.dispatchKeyEvent", {
				type,
				key: "q",
				code: "KeyQ",
				windowsVirtualKeyCode: 81,
				modifiers: 4,
			})
			.catch(() => undefined);
	await cdp.close().catch(() => undefined);
	const exited = await Promise.race([
		new Promise((resolve) => {
			if (process.exitCode !== null || process.signalCode !== null)
				resolve(true);
			else process.once("exit", () => resolve(true));
		}),
		delay(60_000).then(() => false),
	]);
	if (!exited) throw new Error("HitchQuill Code did not quit on ⌘Q");
	process.stdout.destroy();
	process.stderr.destroy();
	// Helper processes release the profile shortly after the main one exits.
	await delay(1_500);
}

async function waitForRestoredGridLayout(port, process, expected) {
	const deadline = Date.now() + 30_000;
	let layout;
	while (Date.now() < deadline) {
		assertRunning(process);
		layout = sessionLayout(await readGridLayout(port));
		if (sameLayout(layout, expected)) return layout;
		await delay(400);
	}
	throw new Error(
		`The relaunched Grid did not restore its layout: expected ${JSON.stringify(expected)}, found ${JSON.stringify(layout)}`,
	);
}

/** Every top-level page (BrowserWindow) target except webviews' frames. */
async function pageTargets(port) {
	const response = await fetch(`http://127.0.0.1:${port}/json/list`);
	if (!response.ok) return [];
	return (await response.json()).filter(
		(target) =>
			target.type === "page" &&
			(target.url.includes("/workbench/workbench.html") ||
				target.url === "about:blank"),
	);
}

/** A dedicated window (Grid, Library) is an auxiliary BrowserWindow with
 * its own page target, titled by the editor ("HitchQuill Grid · repo"). */
async function waitForDedicatedWindow(port, title, process) {
	const deadline = Date.now() + 15_000;
	let titles = [];
	while (Date.now() < deadline) {
		assertRunning(process);
		const pages = await pageTargets(port);
		titles = pages.map((target) => target.title);
		const target = pages.find(
			(candidate) =>
				!candidate.url.includes("/workbench/workbench.html") &&
				title.test(candidate.title),
		);
		if (target?.webSocketDebuggerUrl) return target;
		await delay(200);
	}
	throw new Error(
		`No window titled ${title} opened (windows: ${JSON.stringify(titles)})`,
	);
}

async function closeDedicatedWindow(port, title, process) {
	const target = await waitForDedicatedWindow(port, title, process);
	const page = await connectCdp(target.webSocketDebuggerUrl);
	try {
		await page.send("Runtime.evaluate", { expression: "window.close()" });
	} catch {
		// The window may go away before it answers.
	} finally {
		await page.close();
	}
	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		const titles = (await pageTargets(port)).map((page) => page.title);
		if (!titles.some((value) => title.test(value))) return;
		await delay(200);
	}
	throw new Error(`Window titled ${title} did not close`);
}

async function assertDedicatedWindowCount(port, title, expected) {
	const titles = (await pageTargets(port))
		.map((target) => target.title)
		.filter((value) => title.test(value));
	if (titles.length !== expected)
		throw new Error(
			`Expected ${expected} window(s) titled ${title}, found ${JSON.stringify(titles)}`,
		);
}

async function assertNoEditorTab(cdp, pattern, name) {
	const labels = await editorTabLabels(cdp);
	const offending = labels.filter((label) => pattern.test(tabTitle(label)));
	if (offending.length)
		throw new Error(
			`${name} opened as a main-window tab: ${JSON.stringify(offending)}`,
		);
}

async function captureTargetScreenshot(target, destination) {
	const page = await connectCdp(target.webSocketDebuggerUrl);
	try {
		await captureScreenshot(page, destination);
	} finally {
		await page.close();
	}
}

/** Starts a real dragstart on a Chats sidebar row and returns the payload
 * the row puts on the drag (what the grid and chat composer read). */
async function sidebarDragPayload(port, index = 0) {
	const payload = await evaluateInWebviews(
		port,
		`(doc) => {
			const rows = Array.from(doc.querySelectorAll(".chat-row[draggable=true]"));
			if (!rows.length) return null;
			const row = rows[Math.min(${index}, rows.length - 1)];
			const dataTransfer = new DataTransfer();
			row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
			row.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer }));
			return {
				types: Array.from(dataTransfer.types),
				id: dataTransfer.getData("application/x-hitchquill-chat"),
				title: row.querySelector(".row-title")?.textContent || "",
			};
		}`,
	);
	if (!payload?.id || !payload.types.includes("application/x-hitchquill-chat"))
		throw new Error(
			`Chats sidebar row drag carries no chat payload: ${JSON.stringify(payload)}`,
		);
	return payload;
}

/** Grid-side half of a sidebar drag: dragover (preview) then drop, at a
 * point on a tile ("right" edge of the first other tile) or an outer edge. */
function gridDragScript(id, where, drop) {
	return `(doc) => {
		const grid = doc.getElementById("grid");
		if (!grid || !grid.querySelector(".tile-leaf")) return null;
		const view = doc.defaultView;
		const id = ${JSON.stringify(id)};
		let x;
		let y;
		let targetId = null;
		if (${JSON.stringify(where)} === "right") {
			const target = Array.from(grid.querySelectorAll(".tile-leaf")).find((leaf) => leaf.dataset.sessionId !== id);
			if (!target) return { error: "no other tile" };
			targetId = target.dataset.sessionId;
			const rect = target.getBoundingClientRect();
			x = rect.right - rect.width * 0.12;
			y = rect.top + rect.height / 2;
		} else {
			const rect = grid.getBoundingClientRect();
			x = rect.left + rect.width / 2;
			y = rect.bottom - 10;
		}
		const dataTransfer = new view.DataTransfer();
		dataTransfer.setData("application/x-hitchquill-chat", id);
		const send = (type) => doc.elementFromPoint(x, y).dispatchEvent(new view.DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer }));
		send("dragenter");
		send("dragover");
		const preview = doc.querySelector(".tile-drop-zone.active, .workspace-drop-zone.active");
		const label = preview?.textContent || "";
		if (${drop}) send("drop");
		else {
			// Hold the preview for a screenshot; a real drag repeats dragover.
			clearInterval(view.__smokeDrag);
			view.__smokeDrag = setInterval(() => send("dragover"), 100);
		}
		return { targetId, label };
	}`;
}

/** Where a tile sits in the grid's split tree, read from the DOM. */
function gridPlacementScript(id) {
	return `(doc) => {
		const grid = doc.getElementById("grid");
		if (!grid) return null;
		const leaf = Array.from(grid.querySelectorAll(".tile-leaf")).find((node) => node.dataset.sessionId === ${JSON.stringify(id)});
		if (!leaf) return { found: false };
		const panes = (split) => Array.from(split.children).filter((child) => !child.classList.contains("tile-resizer"));
		const parent = leaf.parentElement;
		const siblings = parent.classList.contains("tile-split") ? panes(parent) : [];
		const index = siblings.indexOf(leaf);
		const before = siblings[index - 1];
		return {
			found: true,
			parentDir: parent.classList.contains("dir-row") ? "row" : parent.classList.contains("dir-col") ? "col" : "",
			parentIsRoot: parent.parentElement === grid,
			last: index === siblings.length - 1,
			before: before?.dataset?.sessionId || null,
			tiles: grid.querySelectorAll(".tile-leaf").length,
		};
	}`;
}

async function dragChatIntoGrid(port, process, mainShot) {
	// The Grid lives in its own window: capture that window's page.
	const shot = async (name) => {
		const target = await waitForDedicatedWindow(
			port,
			/^HitchQuill Grid\b/,
			process,
		).catch(() => undefined);
		if (target)
			await captureTargetScreenshot(target, path.join(evidenceDir, name));
		else await mainShot(name);
	};
	const payload = await sidebarDragPayload(port, 0);
	// Mid-drag: the split preview over the target tile's right half.
	const preview = await evaluateInWebviews(
		port,
		gridDragScript(payload.id, "right", false),
	);
	if (preview?.label !== "Split right")
		throw new Error(`Grid drag preview: ${JSON.stringify(preview)}`);
	await delay(250);
	await shot("grid-drag-preview.png");
	await evaluateInWebviews(
		port,
		`(doc) => { if (!doc.getElementById("grid")) return null; clearInterval(doc.defaultView.__smokeDrag); return true; }`,
	);
	const dropped = await evaluateInWebviews(
		port,
		gridDragScript(payload.id, "right", true),
	);
	const deadline = Date.now() + 6_000;
	let placement;
	while (Date.now() < deadline) {
		assertRunning(process);
		placement = await evaluateInWebviews(port, gridPlacementScript(payload.id));
		if (
			placement?.found &&
			placement.parentDir === "row" &&
			placement.before === dropped?.targetId
		)
			break;
		await delay(250);
	}
	if (
		!placement?.found ||
		placement.parentDir !== "row" ||
		placement.before !== dropped?.targetId
	)
		throw new Error(
			`Dropping ${payload.title} on a tile's right edge did not split it: ${JSON.stringify({ dropped, placement })}`,
		);
	await delay(400);
	await shot("grid-drag-split.png");
	// The same chat dropped on the grid's bottom edge docks along the whole
	// bottom: a top-level column split with the chat last.
	await evaluateInWebviews(port, gridDragScript(payload.id, "bottom", true));
	const dockDeadline = Date.now() + 6_000;
	while (Date.now() < dockDeadline) {
		placement = await evaluateInWebviews(port, gridPlacementScript(payload.id));
		if (
			placement?.parentDir === "col" &&
			placement.parentIsRoot &&
			placement.last
		)
			break;
		await delay(250);
	}
	if (
		!(
			placement?.parentDir === "col" &&
			placement.parentIsRoot &&
			placement.last
		)
	)
		throw new Error(
			`Dropping ${payload.title} on the grid's bottom edge did not dock it: ${JSON.stringify(placement)}`,
		);
	await delay(400);
	await shot("grid-drag-docked.png");
}

async function dragChatIntoComposer(port, process) {
	const payload = await sidebarDragPayload(port, 1);
	// Every chat composer gets the drop; the source chat ignores itself and
	// every other chat attaches it.
	await evaluateInWebviews(
		port,
		`(doc) => {
			if (!doc.getElementById("composer") || !doc.getElementById("attachments")) return null;
			const view = doc.defaultView;
			const dataTransfer = new view.DataTransfer();
			dataTransfer.setData("application/x-hitchquill-chat", ${JSON.stringify(payload.id)});
			dataTransfer.setData("text/plain", ${JSON.stringify(payload.title)});
			const composer = doc.getElementById("composer");
			for (const type of ["dragenter", "dragover", "drop"])
				composer.dispatchEvent(new view.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
			return null;
		}`,
	);
	// A chat attachment chip (data-kind="chat") appears on the composer. Its
	// label is the source's stored title, which can differ from the row's
	// display title for a blank draft, so the kind is what is checked.
	const expected = payload.title;
	const deadline = Date.now() + 8_000;
	let chips;
	while (Date.now() < deadline) {
		assertRunning(process);
		chips = await evaluateInWebviews(
			port,
			`(doc) => {
				const chips = Array.from(doc.querySelectorAll('#attachments .attachment-chip[data-kind="chat"]'), (chip) => chip.textContent.trim());
				return chips.length ? chips : null;
			}`,
		);
		if (chips) return chips;
		await delay(300);
	}
	throw new Error(
		`Dropping sidebar chat ${payload.title} on a composer showed no chat chip for "${expected}"`,
	);
}

async function readWebviewTexts(port) {
	const response = await fetch(`http://127.0.0.1:${port}/json/list`);
	if (!response.ok) return [];
	const targets = await response.json();
	const texts = [];
	for (const target of targets) {
		if (!target.webSocketDebuggerUrl) continue;
		if (target.url.includes("/workbench/workbench.html")) continue;
		let webview;
		try {
			webview = await connectCdp(target.webSocketDebuggerUrl);
			await webview.send("Runtime.enable");
			const result = await webview.send("Runtime.evaluate", {
				expression: `JSON.stringify({
					href: location.href,
					text: document.body?.innerText || "",
					frames: Array.from(document.querySelectorAll("iframe"), (frame) => {
						try { return frame.contentDocument?.body?.innerText || ""; } catch { return "<cross-origin>"; }
					}),
				})`,
				returnByValue: true,
			});
			texts.push({
				type: target.type,
				url: target.url,
				text: String(result.result.value || "").slice(-2_000),
			});
		} catch (error) {
			texts.push({
				type: target.type,
				url: target.url,
				error: String(error),
			});
		} finally {
			await webview?.close();
		}
	}
	return texts;
}

function readCanonicalRunStore(storePath) {
	let database;
	try {
		database = new DatabaseSync(storePath, { readOnly: true });
		const eventCount = Number(
			database.prepare("SELECT count(*) AS count FROM run_events").get()
				?.count || 0,
		);
		// Run history is plain, like chat history: a store that was encrypted by
		// an older version is rewritten as plain rows in the background. Either
		// is fine here; what matters is that the lifecycle below was recorded.
		const completedRuns = database
			.prepare(
				"SELECT run_id AS runId, thread_id AS threadId, sequence FROM run_index WHERE status = 'completed' ORDER BY completed_at, run_id",
			)
			.all()
			.map((run) => ({
				...run,
				kinds: database
					.prepare(
						"SELECT kind FROM run_events WHERE run_id = ? ORDER BY sequence",
					)
					.all(run.runId)
					.map((event) => event.kind),
			}));
		return { eventCount, completedRuns };
	} catch {
		return { eventCount: 0, completedRuns: [] };
	} finally {
		database?.close();
	}
}

function assertCanonicalRunStoreRetained(storePath, beforeRestart) {
	const afterRestart = readCanonicalRunStore(storePath);
	if (
		afterRestart.eventCount < beforeRestart.eventCount ||
		beforeRestart.completedRuns.some(
			(run) =>
				!afterRestart.completedRuns.some(
					(restored) =>
						restored.runId === run.runId &&
						restored.threadId === run.threadId &&
						restored.sequence === run.sequence,
				),
		)
	) {
		throw new Error("Daemon restart lost canonical run history");
	}
}

async function waitForTerminal(cdp, process) {
	const deadline = Date.now() + 12_000;
	while (Date.now() < deadline) {
		assertRunning(process);
		const response = await cdp.send("Runtime.evaluate", {
			expression:
				'Boolean(document.querySelector(".terminal-wrapper, .terminal-instance"))',
			returnByValue: true,
		});
		if (response.result.value) return;
		await delay(200);
	}
	throw new Error("HitchQuill terminal view did not become visible");
}

async function captureScreenshot(cdp, destination) {
	const result = await cdp.send("Page.captureScreenshot", {
		format: "png",
		captureBeyondViewport: false,
	});
	await writeFile(destination, Buffer.from(result.data, "base64"));
}

async function waitForTarget(port, process, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	let lastError;
	while (Date.now() < deadline) {
		assertRunning(process);
		try {
			const response = await fetch(`http://127.0.0.1:${port}/json/list`);
			if (response.ok) {
				const targets = await response.json();
				const target = targets.find(
					(candidate) =>
						candidate.type === "page" &&
						candidate.url.includes("/workbench/workbench.html"),
				);
				if (target?.webSocketDebuggerUrl) {
					return target;
				}
			}
		} catch (error) {
			lastError = error;
		}
		await delay(100);
	}
	throw new Error(
		`Renderer debug target did not appear${lastError ? `: ${lastError}` : ""}`,
	);
}

function assertRunning(process) {
	if (process.exitCode !== null) {
		throw new Error(
			`HitchQuill Code exited early with code ${process.exitCode}`,
		);
	}
}

async function connectCdp(url) {
	const socket = new WebSocket(url);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener(
			"error",
			() => reject(new Error("Unable to connect to renderer debugger")),
			{ once: true },
		);
	});

	let nextId = 1;
	const pending = new Map();
	const listeners = new Map();
	socket.addEventListener("message", ({ data }) => {
		const message = JSON.parse(String(data));
		if (message.id) {
			const request = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) {
				request?.reject(new Error(message.error.message));
			} else {
				request?.resolve(message.result);
			}
			return;
		}
		for (const listener of listeners.get(message.method) ?? []) {
			listener(message.params);
		}
	});

	return {
		send(method, params = {}) {
			const id = nextId++;
			socket.send(JSON.stringify({ id, method, params }));
			return new Promise((resolve, reject) => {
				// An unanswered call (a window that went away) must fail the
				// smoke with its name, not leave the run hanging.
				const timer = setTimeout(() => {
					pending.delete(id);
					reject(new Error(`CDP ${method} got no answer in 45s`));
				}, 45_000);
				pending.set(id, {
					resolve: (value) => {
						clearTimeout(timer);
						resolve(value);
					},
					reject: (error) => {
						clearTimeout(timer);
						reject(error);
					},
				});
			});
		},
		on(method, listener) {
			const methodListeners = listeners.get(method) ?? [];
			methodListeners.push(listener);
			listeners.set(method, methodListeners);
		},
		close() {
			socket.close();
			return Promise.resolve();
		},
	};
}

function reservePort() {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => resolve(address.port));
		});
	});
}

function delay(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
