import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "../../../node_modules/esbuild/lib/main.js";
import {
	gridLayoutState,
	resolveTileIds,
	restoreGridLayout,
} from "../extension/media/grid-ui.mjs";

// The Grid's tile layout persists per workspace and comes back exactly when
// the Grid window is restored or reopened (after a relaunch it used to come
// back empty: the first render pruned every tile before any chat had loaded).

async function loadTs(file) {
	const source = await readFile(
		new URL(`../extension/src/${file}`, import.meta.url),
		"utf8",
	);
	const { code } = await transform(source, {
		loader: "ts",
		format: "esm",
		target: "node20",
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
	);
}

const layout = await loadTs("gridLayout.ts");
const { DraftChatStore } = await loadTs("draftStore.ts");
const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

class MemorySecrets {
	values = new Map();
	get(key) {
		return Promise.resolve(this.values.get(key));
	}
	store(key, value) {
		this.values.set(key, value);
		return Promise.resolve();
	}
}

/** The workspace's extension state (a Memento) across a relaunch. */
class MemoryMemento {
	values = new Map();
	get(key) {
		return structuredClone(this.values.get(key));
	}
	update(key, value) {
		this.values.set(key, structuredClone(value));
		return Promise.resolve();
	}
}

// A draft tile (d1, bound to session s1) beside two session tiles stacked
// unevenly; s3 maximised, s2 focused, one saved layout.
const tile = {
	type: "split",
	dir: "row",
	sizes: [0.6, 0.4],
	children: [
		{ type: "leaf", id: "d1" },
		{
			type: "split",
			dir: "col",
			sizes: [0.3, 0.7],
			children: [
				{ type: "leaf", id: "s2" },
				{ type: "leaf", id: "s3" },
			],
		},
	],
};
const items = [{ id: "d1", sessionId: "s1" }, { id: "s2" }, { id: "s3" }];
const presets = [
	{ id: "p1", name: "Pair", draftIds: ["d1", "s2"], tile: undefined },
];

/** What the host does with the Grid's `state` message (saveGridLayout). */
async function hostSave(memento, store, root, message) {
	const saved = layout.gridLayoutFromMessage(message);
	await Promise.all([
		memento.update(layout.gridLayoutKey(root), saved),
		store.saveWorkspace(saved),
	]);
	return saved;
}

/** What the host posts as `workspaceState` (savedGridLayout + snapshot). */
async function hostRestore(memento, store, root, hidden = new Set()) {
	const raw = memento.get(layout.gridLayoutKey(root));
	const saved = raw
		? layout.gridLayoutFromMessage({ ...raw, sessionIds: raw.draftIds })
		: await store.workspace();
	return saved ? layout.gridLayoutWithout(saved, hidden) : undefined;
}

test("the grid layout round-trips: split tree, sizes, docked, maximised and focused tiles", () => {
	const state = gridLayoutState(
		{ tile, maximizedId: "s3", focusedId: "s2", presets },
		items,
	);
	assert.deepEqual(state.sessionIds, ["d1", "s2", "s3"]);
	assert.deepEqual(state.aliases, { d1: "s1" });
	const restored = restoreGridLayout(state, items);
	assert.deepEqual(restored.tile, tile);
	assert.equal(restored.maximizedId, "s3");
	assert.equal(restored.focusedId, "s2");
	// Through the host's sanitiser unchanged.
	const saved = layout.gridLayoutFromMessage({ type: "state", ...state });
	assert.deepEqual(saved.tile, tile);
	assert.deepEqual(saved.draftIds, ["d1", "s2", "s3"]);
	assert.equal(saved.maximizedId, "s3");
	assert.equal(saved.focusedId, "s2");
	assert.deepEqual(saved.aliases, { d1: "s1" });
	assert.equal(saved.presets[0].name, "Pair");
});

test("a relaunch restores the saved layout exactly through the host (extension state and draft store)", async () => {
	const secrets = new MemorySecrets();
	const memento = new MemoryMemento();
	const root = "/repo/alpha";
	await hostSave(memento, new DraftChatStore(secrets, root), root, {
		type: "state",
		...gridLayoutState(
			{ tile, maximizedId: "s3", focusedId: "s2", presets },
			items,
		),
	});

	// Relaunch: fresh stores over the same persisted data.
	const workspaceState = await hostRestore(
		memento,
		new DraftChatStore(secrets, root),
		root,
	);
	const restored = restoreGridLayout(workspaceState, items);
	assert.deepEqual(restored.tile, tile);
	assert.equal(restored.maximizedId, "s3");
	assert.equal(restored.focusedId, "s2");

	// Secret storage did not survive (in-memory): the extension state alone
	// restores it, and the draft tile follows its chat to the session id.
	const workspaceStateOnly = await hostRestore(
		memento,
		new DraftChatStore(new MemorySecrets(), root),
		root,
	);
	const sessionsOnly = [{ id: "s1" }, { id: "s2" }, { id: "s3" }];
	const followed = restoreGridLayout(workspaceStateOnly, sessionsOnly);
	assert.deepEqual(followed.tile.children[0], { type: "leaf", id: "s1" });
	assert.deepEqual(followed.tile.sizes, [0.6, 0.4]);
	assert.deepEqual(followed.tile.children[1], tile.children[1]);

	// Layouts saved by older builds (draft store only) still restore, and
	// another repository's layout is kept apart.
	const legacy = await hostRestore(
		new MemoryMemento(),
		new DraftChatStore(secrets, root),
		root,
	);
	assert.deepEqual(restoreGridLayout(legacy, items).tile, tile);
	assert.equal(
		await hostRestore(
			new MemoryMemento(),
			new DraftChatStore(secrets, "/repo/beta"),
			"/repo/beta",
		),
		undefined,
	);
	assert.notEqual(layout.gridLayoutKey("/a"), layout.gridLayoutKey("/b"));
});

test("before the daemon's chats load nothing is pruned; deleted chats keep the others' sizes", () => {
	// No chat loaded yet: leaves are kept as they are (the webview only
	// settles, i.e. prunes, against a snapshot with sessionsLoaded).
	assert.deepEqual(resolveTileIds(tile, [], { d1: "s1" }), tile);
	// A chat that is gone drops out; its sibling split keeps its own sizes.
	const withoutDraft = restoreGridLayout(
		{ tile, maximizedId: "d1", focusedId: "d1" },
		[{ id: "s2" }, { id: "s3" }],
	);
	assert.deepEqual(withoutDraft.tile, tile.children[1]);
	assert.equal(withoutDraft.maximizedId, undefined);
	assert.equal(withoutDraft.focusedId, "s2");
	// The host's filter keeps unrelated sizes (it used to equalise every
	// split on every snapshot).
	assert.equal(layout.withoutTiles(tile, new Set()), tile);
	assert.deepEqual(
		layout.gridLayoutWithout(
			{ draftIds: ["d1", "s2", "s3"], layout: "auto", tile, focusedId: "s3" },
			new Set(["s3"]),
		),
		{
			draftIds: ["d1", "s2"],
			layout: "auto",
			tile: {
				type: "split",
				dir: "row",
				sizes: [0.6, 0.4],
				children: [
					{ type: "leaf", id: "d1" },
					{ type: "leaf", id: "s2" },
				],
			},
			maximizedId: undefined,
			focusedId: undefined,
		},
	);
});

test("the host only persists a well-formed layout", () => {
	const saved = layout.gridLayoutFromMessage({
		tile: {
			type: "split",
			dir: "diagonal",
			sizes: [1],
			children: [{ type: "leaf", id: "a" }],
		},
		sessionIds: ["a", 7, "b"],
		maximizedId: "zzz",
		focusedId: "b",
		layout: "weird",
		aliases: { a: "s-a", stray: "s-x" },
	});
	assert.deepEqual(saved, {
		draftIds: ["a", "b"],
		layout: "auto",
		focusedId: "b",
		aliases: { a: "s-a" },
	});
	assert.deepEqual(
		layout.sanitizeTile({
			type: "split",
			dir: "row",
			sizes: [3, -1, "x"],
			children: [
				{ type: "leaf", id: "a" },
				{ type: "leaf", id: "b" },
				{ type: "leaf" },
			],
		}),
		{
			type: "split",
			dir: "row",
			sizes: [0.75, 0.25],
			children: [
				{ type: "leaf", id: "a" },
				{ type: "leaf", id: "b" },
			],
		},
	);
});

test("the restored Grid window gets the saved layout and settles it only once chats have loaded", async () => {
	const [host, workspace] = await Promise.all([
		read("src/multiChat.ts"),
		read("media/workspace.js"),
	]);
	// Restore path: the restored panel is bound, the daemon started, then a
	// snapshot carrying the saved layout and whether the sessions loaded.
	assert.match(
		host,
		/panel\.viewType === MultiChatManager\.workspaceType\)[\s\S]*?this\.bindWorkspace\(panel\);[\s\S]*?await this\.daemon\.start\(\)[\s\S]*?await this\.refreshWorkspace\(\);/,
	);
	assert.match(
		host,
		/this\.savedGridLayout\(\),[\s\S]*?gridLayoutWithout\(savedWorkspace, this\.hiddenDeletionIds\)[\s\S]*?workspaceState: workspace,[\s\S]*?sessionsLoaded: this\.sessionsLoaded,/,
	);
	// Saved to the workspace's extension state (and the legacy draft store);
	// read from it first.
	assert.match(
		host,
		/private async saveGridLayout\([\s\S]*?this\.extensionContext\.workspaceState\.update\(this\.gridLayoutKey, layout\)[\s\S]*?this\.draftStore\s*\.saveWorkspace\(layout\)/,
	);
	assert.match(
		host,
		/private async savedGridLayout\([\s\S]*?this\.extensionContext\.workspaceState\.get<unknown>\([\s\S]*?return this\.draftStore\.workspace\(\);/,
	);
	assert.match(
		host,
		/message\.type === "state"\) \{[\s\S]*?gridLayoutFromMessage\(message\);\s*await this\.saveGridLayout\(layout\);/,
	);
	// A Grid that rendered before the daemon came up refreshes once it has.
	assert.match(
		host,
		/const firstLoad = !this\.sessionsLoaded;[\s\S]*?if \(firstLoad && this\.workspacePanel\) void this\.refreshWorkspace\(\);/,
	);
	// The webview takes the host's copy on its first snapshot, settles it
	// against the first complete one, and never prunes before that.
	assert.match(
		workspace,
		/const complete = data\.sessionsLoaded !== false;[\s\S]*?if \(!selectionInitialized\) \{[\s\S]*?tile = host\.tile \|\| balancedGrid\(host\.draftIds\);[\s\S]*?focusedId = host\.focusedId \?\? focusedId;[\s\S]*?if \(complete && !layoutSettled\) \{\s*const restored = restoreGridLayout\(/,
	);
	assert.match(
		workspace,
		/const shown = pruneTile\(tile, availableIds\);\s*if \(layoutSettled\) \{\s*tile = shown;/,
	);
	assert.doesNotMatch(workspace, /tile = pruneTile\(tile, availableIds\);/);
	// Focus changes persist too (debounced).
	assert.match(
		workspace,
		/function setFocused\(id\) \{[\s\S]*?scheduleSave\(\);/,
	);
});

test("a new tile's fade-in cannot leave the grid looking dimmed", async () => {
	const [workspace, styles] = await Promise.all([
		read("media/workspace.js"),
		read("media/workspace.css"),
	]);
	assert.match(
		styles,
		/\.tile-leaf\.entering \{\s*animation: tile-enter var\(--t-base\) var\(--t-ease\);\s*\}/,
	);
	assert.match(styles, /@keyframes tile-enter \{\s*from \{\s*opacity: 0;/);
	assert.doesNotMatch(styles, /\.tile-leaf\.entering \{\s*opacity: 0;/);
	assert.doesNotMatch(
		workspace,
		/requestAnimationFrame\(\(\) => wrapper\.classList\.remove\("entering"\)\)/,
	);
});
