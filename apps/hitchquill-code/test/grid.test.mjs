import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	actionSessionId,
	balancedGrid,
	countTool,
	dropZoneLabel,
	excerptParts,
	focusTileMessage,
	itemIdFor,
	liveClock,
	minimumTileSize,
	orchestrationTileIds,
	outerDropZone,
	questionFromEvent,
	questionOptions,
	TILE_GUTTER,
	TILE_MIN,
	tileDropZone,
	tilePill,
	worklogTags,
} from "../extension/media/grid-ui.mjs";
import {
	collectTileIds,
	dockShare,
	insertTileLeaf,
	moveTileLeaf,
	moveTileToEdge,
} from "../extension/media/multi-chat-ui.mjs";

const read = (path) =>
	readFile(new URL(`../extension/media/${path}`, import.meta.url), "utf8");

test("balanced grid lays tiles out row by row", () => {
	assert.equal(balancedGrid([]), null);
	assert.deepEqual(balancedGrid(["a"]), { type: "leaf", id: "a" });
	const four = balancedGrid(["a", "b", "c", "d"]);
	assert.equal(four.dir, "col");
	assert.deepEqual(
		four.children.map((row) => collectTileIds(row)),
		[
			["a", "b"],
			["c", "d"],
		],
	);
	assert.deepEqual(
		balancedGrid(["a", "b", "c"]).children.map((row) => collectTileIds(row)),
		[["a", "b"], ["c"]],
	);
	assert.equal(balancedGrid(["a", "b"]).dir, "row");
	assert.deepEqual(collectTileIds(balancedGrid(["a", "a", "b"])), ["a", "b"]);
});

test("orchestrations fill the grid parent first, by grid item id", () => {
	const items = [
		{ id: "draft-parent", sessionId: "s-parent" },
		{ id: "s-child-1" },
		{ id: "s-child-2" },
	];
	assert.equal(itemIdFor(items, "s-parent"), "draft-parent");
	assert.equal(itemIdFor(items, "s-child-1"), "s-child-1");
	assert.equal(itemIdFor(items, "missing"), undefined);
	assert.deepEqual(
		orchestrationTileIds(
			{
				parentSessionId: "s-parent",
				children: [{ id: "s-child-2" }, { id: "gone" }, { id: "s-child-1" }],
			},
			items,
		),
		["draft-parent", "s-child-2", "s-child-1"],
	);
});

test("focused tiles name their session and draft for the review panel", () => {
	assert.deepEqual(focusTileMessage({ id: "d1", sessionId: "s1" }), {
		type: "focusTile",
		sessionId: "s1",
		draftId: "d1",
	});
	assert.deepEqual(focusTileMessage({ id: "d2", draft: true }), {
		type: "focusTile",
		sessionId: undefined,
		draftId: "d2",
	});
	assert.deepEqual(focusTileMessage({ id: "s3" }), {
		type: "focusTile",
		sessionId: "s3",
		draftId: undefined,
	});
	assert.equal(
		focusTileMessage({ id: "agent", subagent: true, parentSessionId: "s4" })
			.sessionId,
		"s4",
	);
	assert.equal(actionSessionId({ id: "d1", sessionId: "s1" }), "s1");
	assert.equal(actionSessionId({ id: "s3" }), "s3");
});

test("tile content: pill, live clock, worklog tags and code excerpts", () => {
	const now = Date.parse("2026-10-20T12:00:00Z");
	assert.deepEqual(
		tilePill({ status: "running", startedAt: "2026-10-20T11:56:00Z" }, now),
		{ text: "4m", state: "running" },
	);
	assert.deepEqual(tilePill({ status: "waiting" }), {
		text: "Approve",
		state: "waiting",
	});
	assert.deepEqual(tilePill({ status: "needs_input" }), {
		text: "Question",
		state: "waiting",
	});
	assert.equal(tilePill({ status: "failed" }).state, "failed");
	assert.equal(liveClock(192_000, 360_000), "3:12 / ~6:00");
	assert.equal(liveClock(5_000), "0:05");
	let worklog = {};
	for (let index = 0; index < 9; index += 1)
		worklog = countTool(worklog, "grepSearch");
	worklog = countTool(worklog, "readFile");
	assert.deepEqual(worklogTags(worklog), ["9 searches", "1 file read"]);
	assert.deepEqual(
		excerptParts("Renamed `LinkPath` to **`WithPortalUrl`**; reply_feedback"),
		[
			{ text: "Renamed ", code: false },
			{ text: "LinkPath", code: true },
			{ text: " to ", code: false },
			{ text: "WithPortalUrl", code: true },
			{ text: "; reply_feedback", code: false },
		],
	);
});

test("clarifications become inline options, multi-question ones open the chat", () => {
	const single = questionFromEvent(
		{
			requestId: "q1",
			question: "Search the PROJ space or the whole site?",
			options: ["PROJ", "Whole site"],
		},
		"run-1",
	);
	assert.equal(single.requestId, "q1");
	assert.equal(single.runId, "run-1");
	assert.deepEqual(questionOptions(single), ["PROJ", "Whole site"]);
	const multi = questionFromEvent({
		requestId: "q2",
		questions: [
			{ question: "One?", options: ["a"] },
			{ question: "Two?", options: ["b"] },
		],
	});
	assert.equal(multi.count, 2);
	assert.deepEqual(multi.options, []);
});

test("the grid is the only view and every tile action stays reachable", async () => {
	const workspace = await read("workspace.js");
	const grid = await read("grid-ui.mjs");
	// No Lanes, Watch switch, orchestration list or board toolbar.
	assert.doesNotMatch(
		workspace,
		/renderLanes|laneCard|setBoardLayout|renderOrchestrations|getElementById\("(select|layoutLanes|layoutWatch|dockZone|folderFilter|boardSummary)"\)/,
	);
	assert.match(workspace, /\.board-top, \.board-bar, #lanes, #orchestrations/);
	// Empty grid: one line and "Add chats".
	assert.match(workspace, /"No chats on the grid\./);
	assert.match(
		workspace,
		/element\("button", "t-btn t-primary", "Add chats"\)/,
	);
	// Inline approval, question options, Other…, and Steer….
	assert.match(workspace, /smallButton\(\s*"Allow",/);
	assert.match(workspace, /element\("summary", "t-btn t-ghost", "Deny…"\)/);
	assert.match(workspace, /decideApproval\(item, true, "always"\)/);
	assert.match(workspace, /decideApproval\(item, true, "sandbox"\)/);
	assert.match(workspace, /post\("answer", actionSessionId\(item\)/);
	assert.match(workspace, /"Other…"/);
	assert.match(
		workspace,
		/post\("steer", actionSessionId\(item\), \{ text, delivery \}\)/,
	);
	assert.match(
		workspace,
		/event\.altKey \|\| event\.metaKey \|\| event\.ctrlKey\s*\? "after_run"\s*: "next_step"/,
	);
	assert.match(workspace, /"Steer…"/);
	// Pending diffs and queued follow-ups.
	for (const type of ["previewDiff", "applyDiff", "rejectDiff", "removeQueued"])
		assert.match(workspace, new RegExp(`"${type}"`));
	// Focus drives the review panel; the tab title follows the count.
	assert.match(workspace, /vscode\.postMessage\(message\)/);
	assert.match(workspace, /focusTileMessage\(item\)/);
	assert.match(workspace, /type: "gridCount",\s*count: ids\.length/);
	// Grid actions: tile menus and host editor-title commands.
	for (const label of [
		"Add chats…",
		"Balance tiles",
		"Layout presets",
		"Save layout",
		"Delete layout",
		"Close tile",
		"Refresh",
		"New orchestration",
	])
		assert.match(workspace, new RegExp(`"${label}"`));
	assert.match(workspace, /"Restore tile" : "Maximise tile"/);
	for (const command of [
		"addChats",
		"balance",
		"maximize",
		"closeTile",
		"savePreset",
		"applyPreset",
		"presets",
		"refresh",
	])
		assert.match(workspace, new RegExp(`command === "${command}"`));
	assert.match(workspace, /data\.type === "gridCommand" && data\.command/);
	assert.match(workspace, /event\.key\.toLowerCase\(\) === "m"/);
	// Drag in, rearrange, split, attach as context, resize, keyboard.
	assert.match(workspace, /application\/x-hitchquill-chat/);
	assert.match(grid, /"Attach as context"/);
	assert.match(workspace, /type: "attachChat", sessionId: targetId, sourceId/);
	assert.match(workspace, /setPointerCapture\(pointerId\)/);
	assert.match(workspace, /moveTileToEdge\(tile, source, zone\)/);
	assert.match(workspace, /keyboardTargetIndex\(current, cards\.length/);
});

test("grid styles follow the Layout D mock", async () => {
	const styles = await read("workspace.css");
	const rule = (selector) => {
		const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const match = styles.match(new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`));
		assert.ok(match, `missing ${selector}`);
		return match[1];
	};
	assert.match(rule("#grid"), /padding: 6px;/);
	assert.match(rule(".tile-resizer.dir-row"), /width: 6px;/);
	assert.match(rule(".tile-resizer.dir-col"), /height: 6px;/);
	const tile = rule(".tile");
	assert.match(tile, /border-radius: 8px;/);
	// A window: title bar on a tone step, body inset 11px under it.
	assert.match(tile, /padding: 0 0 10px;/);
	assert.match(rule(".tile > :not(.ph)"), /margin-inline: 11px;/);
	assert.match(rule(".ph"), /background: var\(--t-surface-1\);/);
	assert.match(rule(".ph"), /cursor: grab;/);
	assert.match(tile, /background: var\(--t-surface-0\);/);
	assert.match(tile, /box-shadow: inset 0 0 0 1px var\(--t-line\);/);
	assert.match(rule(".tile.f"), /inset 0 0 0 1\.5px var\(--t-accent\)/);
	assert.match(rule(".tile.w"), /inset 0 0 0 1\.5px var\(--t-attn\)/);
	assert.match(
		rule(".appr"),
		/box-shadow: inset 0 0 0 1px color-mix\(in srgb, var\(--t-attn\)/,
	);
	assert.match(rule(".comp"), /border-radius: 9px;/);
	assert.match(rule(".live"), /border-radius: 7px;/);
	assert.match(styles, /\.tile:not\(\.f\):not\(:focus-within\) \.comp\.steer/);
	assert.doesNotMatch(styles, /#lanes|\.lane|\.board-top|\.orchestration-/);
});

test("tiles keep a minimum size and the grid scrolls instead of reflowing", async () => {
	const tall = {
		type: "split",
		dir: "row",
		sizes: [0.4, 0.6],
		children: [
			{ type: "leaf", id: "a" },
			{
				type: "split",
				dir: "col",
				sizes: [0.5, 0.5],
				children: [
					{ type: "leaf", id: "b" },
					{ type: "leaf", id: "c" },
				],
			},
		],
	};
	assert.deepEqual(minimumTileSize({ type: "leaf", id: "a" }), TILE_MIN);
	assert.deepEqual(minimumTileSize(tall), {
		width: TILE_MIN.width * 2 + TILE_GUTTER,
		height: TILE_MIN.height * 2 + TILE_GUTTER,
	});
	assert.deepEqual(minimumTileSize(null), { width: 0, height: 0 });
	const styles = await read("workspace.css");
	const workspace = await read("workspace.js");
	// The user's split layout always applies: no media query flattens it.
	assert.doesNotMatch(styles, /display: contents/);
	assert.doesNotMatch(styles, /max-width: 560px/);
	assert.match(styles, /#grid \{[^}]*overflow: auto;/);
	assert.match(
		workspace,
		/applyMinimumSize\(buildPane\(node, byId, newIds\), node\)/,
	);
	// Resizing never squeezes a side below its own tiles' minimum.
	assert.match(workspace, /pairTotal - minAfter/);
	assert.match(
		workspace,
		/resizer\.addEventListener\("dblclick", balanceTiles\)/,
	);
});

test("drop zones: tile edges split, centre attaches, outer edges dock", () => {
	const rect = { left: 0, top: 0, width: 400, height: 300 };
	assert.equal(tileDropZone(rect, 200, 150), "center");
	assert.equal(tileDropZone(rect, 20, 150), "left");
	assert.equal(tileDropZone(rect, 390, 150), "right");
	assert.equal(tileDropZone(rect, 200, 10), "top");
	assert.equal(tileDropZone(rect, 200, 295), "bottom");
	const grid = { left: 100, top: 50, width: 1000, height: 700 };
	assert.equal(outerDropZone(grid, 110, 400), "left");
	assert.equal(outerDropZone(grid, 1090, 400), "right");
	assert.equal(outerDropZone(grid, 600, 60), "top");
	assert.equal(outerDropZone(grid, 600, 740), "bottom");
	// Inside the band only: a tile's own edges stay reachable.
	assert.equal(outerDropZone(grid, 200, 400), null);
	assert.equal(outerDropZone(grid, 50, 400), null);
	assert.equal(dropZoneLabel("center"), "Attach as context");
	assert.equal(dropZoneLabel("right"), "Split right");
	assert.equal(dropZoneLabel("bottom"), "Split below");
	assert.equal(dropZoneLabel("bottom", true), "Dock along the bottom");
});

test("docking along an outer edge spans that whole side at a sensible share", () => {
	const one = { type: "leaf", id: "a" };
	const two = insertTileLeaf(one, "b");
	const three = moveTileLeaf(two, "b", "bottom", "c");
	assert.equal(dockShare(one), 0.5);
	assert.equal(dockShare(two), 1 / 3);
	assert.equal(dockShare(three), 0.25);
	const docked = moveTileToEdge(three, "d", "bottom");
	assert.equal(docked.dir, "col");
	assert.deepEqual(docked.children[1], { type: "leaf", id: "d" });
	assert.deepEqual(docked.sizes, [0.75, 0.25]);
	const left = moveTileToEdge(two, "c", "left");
	assert.equal(left.dir, "row");
	assert.deepEqual(left.children[0], { type: "leaf", id: "c" });
	assert.equal(left.sizes[0], 1 / 3);
	assert.ok(Math.abs(left.sizes[1] - 2 / 3) < 1e-9);
	// Inserting keeps the old half-and-half default.
	assert.deepEqual(insertTileLeaf(one, "b").sizes, [0.5, 0.5]);
});

test("one grid drop target handles sidebar drags: dock, split, attach", async () => {
	const workspace = await read("workspace.js");
	const launcher = await read("launcher.js");
	assert.match(
		launcher,
		/setData\("application\/x-hitchquill-chat", item\.id\)/,
	);
	assert.match(workspace, /grid\.addEventListener\("dragover"/);
	assert.match(workspace, /grid\.addEventListener\("drop"/);
	assert.match(
		workspace,
		/performDock\(sourceId, target\.itemId, target\.zone, target\.isOuterEdge\)/,
	);
	// Drop previews show the region the chat takes, with what will happen.
	assert.match(workspace, /dropZoneLabel\(zone, true\)/);
	assert.match(workspace, /dropZoneLabel\(zone\)/);
	// Saved layouts load into an empty grid too.
	assert.match(workspace, /"Load a saved layout…"/);
});
