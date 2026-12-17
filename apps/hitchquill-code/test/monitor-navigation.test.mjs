import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	attentionLine,
	boardLane,
	boardSummary,
	chatPhase,
	chatSubline,
	chatTime,
	dotState,
	formatElapsed,
	needsYou,
	orchestrationLine,
	orchestrationState,
} from "../extension/media/multi-chat-ui.mjs";

const now = Date.parse("2026-10-20T15:00:00Z");
const minutesAgo = (minutes) => new Date(now - minutes * 60_000).toISOString();

test("board lanes put live work first and collapse old failures", () => {
	const items = [
		{ id: "ask", status: "waiting", ask: "Approve: git push origin main" },
		{ id: "question", status: "needs_input", ask: "Asked: Which space?" },
		{ id: "live", status: "running", startedAt: minutesAgo(4) },
		{ id: "fresh-fail", status: "failed", needsAction: true, error: "429" },
		{ id: "old-fail", status: "failed", updatedAt: minutesAgo(60 * 48) },
		{ id: "cleared", status: "failed", dismissed: true },
		{ id: "done", status: "completed", updatedAt: minutesAgo(30) },
		{ id: "yesterday", status: "completed", updatedAt: minutesAgo(60 * 30) },
		{ id: "draft", status: "draft", draft: true },
	];
	assert.deepEqual(
		Object.fromEntries(items.map((item) => [item.id, boardLane(item, now)])),
		{
			ask: "needs",
			question: "needs",
			live: "running",
			"fresh-fail": "needs",
			"old-fail": "olderFailed",
			cleared: null,
			done: "done",
			yesterday: null,
			draft: null,
		},
	);
	assert.equal(
		boardSummary({ needs: 2, running: 2, done: 5 }),
		"2 need you · 2 running · 5 done today",
	);
	assert.equal(
		boardSummary({ needs: 1, running: 0, done: 0 }),
		"1 needs you · 0 done today",
	);
});

test("chat rows state the ask, the activity, or nothing for settled chats", () => {
	assert.equal(chatPhase({ status: "waiting_approval" }), "approval");
	assert.equal(dotState({ status: "waiting" }), "waiting");
	assert.equal(dotState({ status: "running" }), "running");
	assert.equal(dotState({ status: "completed" }), "done");
	assert.equal(dotState({ status: "failed" }), "failed");
	assert.equal(
		chatSubline({ status: "waiting", ask: "Approve: git push origin main" }),
		"Approve: git push origin main",
	);
	assert.equal(
		attentionLine({ status: "failed", error: "Databricks 429" }),
		"Failed: Databricks 429",
	);
	assert.equal(
		chatSubline({ status: "running", activity: "Reading chat.ts" }),
		"Reading chat.ts",
	);
	assert.equal(chatSubline({ status: "completed", preview: "Done" }), "");
	assert.equal(needsYou({ status: "failed" }), false, "history is not an ask");
	assert.equal(needsYou({ status: "failed", needsAction: true }), true);
	assert.match(
		chatTime({ status: "running", startedAt: minutesAgo(4) }, now),
		/^4\s?m/,
	);
	assert.match(formatElapsed(72 * 60_000), /^1\s?h 12\s?m$/);
});

test("a chat waiting on a plan review is amber and stops its timer", () => {
	const planWait = {
		status: "needs_input",
		ask: "Review the proposed plan",
		startedAt: minutesAgo(17),
		updatedAt: minutesAgo(1),
		step: {
			label: "Waiting for you to review the plan",
			startedAt: minutesAgo(17),
		},
	};
	assert.equal(dotState(planWait), "waiting");
	assert.equal(needsYou(planWait), true);
	assert.equal(chatSubline(planWait), "Review the proposed plan");
	assert.doesNotMatch(chatTime(planWait, now), /^17\s?m/);
});

test("orchestrations summarise child progress and surface children that need you", () => {
	const orchestration = {
		parentStatus: "running",
		children: [
			{ status: "completed" },
			{ status: "completed" },
			{ status: "running" },
			{ status: "waiting" },
		],
	};
	assert.equal(
		orchestrationLine(orchestration),
		"2 of 4 children done · 1 needs you",
	);
	assert.equal(orchestrationState(orchestration), "waiting");
	assert.equal(orchestrationLine({ children: [] }), "Planning child chats");
});

test("the grid is an editor tab, Review follows focus, and the status bar counts what needs you", async () => {
	const [host, manifest, extension, review, reviewView] = await Promise.all([
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/package.json", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/extension.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/review.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/review.js", import.meta.url), "utf8"),
	]);
	// No Monitor Board container: the grid opens in a window of its own
	// (created with the active column inside that window), titled "Grid · N".
	assert.doesNotMatch(
		host,
		/resolveMonitorView|hitchquillMonitor|monitor-side/,
	);
	assert.doesNotMatch(extension, /resolveMonitorView|"hitchquill\.monitor"/);
	assert.match(host, /MultiChatManager\.workspaceType,\s*"Grid",\s*column,/);
	assert.match(
		host,
		/gridWindow\(\s*MultiChatManager\.workspaceType,\s*vscode\.workspace\.name,?\s*\)/,
	);
	assert.match(host, /return tiles > 0 \? `Grid · \$\{tiles\}` : "Grid";/);
	assert.match(host, /this\.workspacePanel\.title = gridTitle\(/);
	// Chat tabs carry a state dot; the grid tab its grid icon.
	assert.match(
		host,
		/panel\.iconPath = vscode\.Uri\.joinPath\([\s\S]*?"tab",\s*`\$\{state\}\.svg`/,
	);
	assert.match(host, /"tab",\s*"grid\.svg"/);
	// Review follows the active chat editor, or the focused tile on the grid.
	assert.match(host, /message\.type === "focusTile"/);
	assert.match(
		host,
		/MultiChatManager\.review\?\.follow\(this\.chatReviewSource\(controller\), false\)/,
	);
	assert.match(host, /id \? this\.tileReviewSource\(id\) : undefined,\s*true,/);
	assert.match(host, /controller\.onDidChangeReview\(/);
	for (const call of ["openFileDiff", "setReviewScope", "openProcess"])
		assert.match(host, new RegExp(`return controller\\.${call}\\(`));
	// Reveal never steals focus, and a close is respected for the session.
	assert.match(review, /this\.view\.show\(true\)/);
	assert.match(review, /workbench\.action\.focusActiveEditorGroup/);
	assert.match(review, /if \(this\.dismissed\) return;/);
	// One identity header names the chat on every tab, in both modes.
	assert.match(reviewView, /"Showing the focused grid tile"/);
	assert.match(reviewView, /"Showing the active chat"/);
	assert.match(reviewView, /"Last active chat"/);
	assert.match(reviewView, /act\(\{ type: "focusChat" \}\)/);
	assert.match(
		reviewView,
		/"Nothing to review yet — this chat hasn't changed any files\."/,
	);
	assert.match(review, /tabGroups\.onDidChangeTabs/);
	assert.match(
		reviewView,
		/\["changes", "Changes"\],\s*\["files", "Files"\],\s*\["terminal", "Terminal"\],\s*\["browser", "Browser"\],\s*\["cloud", "Cloud"\],\s*\["details", "Details"\]/,
	);
	assert.doesNotMatch(reviewView, /"Commit…"|"Create MR"|"Undo all"|"Push"/);
	assert.match(reviewView, /function mergeRequestBox\(snapshot\)/);
	// A chat that changed no files itself still lists the merge requests it opened.
	assert.match(
		reviewView,
		/if \(chatHasNoEdits\(snapshot\)\) \{[\s\S]{0,400}const requests = mergeRequestBox\(snapshot\);\s*if \(requests\) panel\.append\(requests\);/,
	);
	assert.match(reviewView, /No files changed in this chat's own folder\./);
	const contributes = JSON.parse(manifest).contributes;
	assert.equal(
		contributes.configurationDefaults[
			"workbench.secondarySideBar.defaultVisibility"
		],
		"visibleInWorkspace",
	);
	// Native chat editor title actions keep the chat header minimal.
	const titleActions = contributes.menus["editor/title"]
		.filter(
			(entry) => entry.when === "activeWebviewPanelId == hitchquill.chatPanel",
		)
		.map((entry) => entry.command);
	for (const command of [
		"hitchquill.searchInChat",
		"hitchquill.forkCurrentChat",
		"hitchquill.exportCurrentChat",
		"hitchquill.rememberInChat",
	])
		assert.ok(titleActions.includes(command), command);
	// The grid's toolbar became editor title actions, with ⌘⇧M to maximise.
	const gridWhen = "activeWebviewPanelId == hitchquill.agentsWorkspace";
	const gridActions = contributes.menus["editor/title"]
		.filter((entry) => entry.when === gridWhen)
		.map((entry) => entry.command);
	for (const command of [
		"hitchquill.grid.addChats",
		"hitchquill.grid.maximize",
		"hitchquill.grid.balance",
		"hitchquill.grid.closeTile",
		"hitchquill.grid.presets",
		"hitchquill.grid.savePreset",
		"hitchquill.grid.refresh",
	]) {
		assert.ok(gridActions.includes(command), command);
		assert.match(
			extension,
			new RegExp(`command\\("${command.replaceAll(".", "\\.")}"`),
		);
	}
	assert.ok(
		contributes.keybindings.some(
			(binding) =>
				binding.command === "hitchquill.grid.maximize" &&
				binding.mac === "cmd+shift+m" &&
				binding.when === gridWhen,
		),
	);
	// Status bar: "2 need you" in amber (only when >0), "3 running"; the
	// HitchQuill activity badge counts what waits on you.
	assert.match(
		host,
		/this\.status\.command = "hitchquill\.openAgentsWorkspace"/,
	);
	assert.match(
		host,
		/this\.needStatus\.command = "hitchquill\.openAgentsWorkspace"/,
	);
	assert.match(host, /need\$\{needYou === 1 \? "s" : ""\} you/);
	assert.match(host, /"hitchquill\.statusBar\.needsYouForeground"/);
	assert.match(
		host,
		/if \(connected && needYou > 0\) this\.needStatus\.show\(\);/,
	);
	assert.match(host, /this\.launcher\.badge = needYou/);
	assert.equal(
		contributes.colors.find(
			(color) => color.id === "hitchquill.statusBar.needsYouForeground",
		).defaults.dark,
		"#D9B36C",
	);
});
