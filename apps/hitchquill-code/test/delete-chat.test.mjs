import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
function load(relativePath, base = import.meta.url) {
	const url = new URL(relativePath, base);
	const source = readFileSync(url, "utf8");
	const compiled = transformSync(source, {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code;
	const module = { exports: {} };
	new Function("require", "module", "exports", compiled)(
		(name) =>
			name.startsWith("./")
				? load(`${name}.ts`, url)
				: name === "vscode"
					? {
							EventEmitter: class {
								event = () => {};
								fire() {}
							},
						}
					: require(name),
		module,
		module.exports,
	);
	return module.exports;
}

test("deleting a chat removes its saved workspace tiles and presets", async () => {
	const { DraftChatStore } = await load("../extension/src/draftStore.ts");
	let persisted;
	const secrets = {
		get: async () => persisted,
		store: async (_key, value) => {
			persisted = value;
		},
	};
	const store = new DraftChatStore(secrets, "/repo");
	const first = await store.create({
		title: "Delete me",
		model: "m",
		profile: "local",
	});
	const second = await store.create({
		title: "Keep me",
		model: "m",
		profile: "local",
	});
	const tile = {
		type: "split",
		dir: "row",
		sizes: [0.5, 0.5],
		children: [
			{ type: "leaf", id: first.id },
			{ type: "leaf", id: second.id },
		],
	};
	await store.saveWorkspace({
		draftIds: [first.id, second.id],
		layout: "two",
		maximizedId: first.id,
		tile,
		presets: [
			{ id: "p", name: "Saved", draftIds: [first.id, second.id], tile },
		],
	});
	await store.remove(first.id);
	const workspace = await store.workspace();
	assert.deepEqual(workspace.draftIds, [second.id]);
	assert.deepEqual(workspace.tile, { type: "leaf", id: second.id });
	assert.equal(workspace.maximizedId, undefined);
	assert.deepEqual(workspace.presets[0].draftIds, [second.id]);
	assert.deepEqual(workspace.presets[0].tile, { type: "leaf", id: second.id });
	assert.equal(await store.get(first.id), undefined);
	assert.ok(await store.get(second.id));
	await store.saveWorkspace({
		draftIds: ["session-only", second.id],
		layout: "two",
		tile: {
			type: "split",
			dir: "row",
			sizes: [0.5, 0.5],
			children: [
				{ type: "leaf", id: "session-only" },
				{ type: "leaf", id: second.id },
			],
		},
	});
	await store.remove("session-only");
	assert.deepEqual((await store.workspace()).draftIds, [second.id]);
	assert.deepEqual((await store.workspace()).tile, {
		type: "leaf",
		id: second.id,
	});
});

test("hidden sessions stay absent across a daemon refresh until Undo", async () => {
	const { SessionTree } = await load("../extension/src/sessions.ts");
	const sessions = [
		{
			id: "parent",
			title: "Parent",
			updatedAt: "2026-09-29T00:00:00Z",
			messages: [],
			runs: [],
		},
		{
			id: "child",
			title: "Child",
			parentSessionId: "parent",
			updatedAt: "2026-09-29T00:00:00Z",
			messages: [],
			runs: [],
		},
	];
	const tree = new SessionTree({ listSessions: async () => sessions });
	await tree.refresh();
	assert.equal(tree.getChildren().length, 1);
	tree.hide(["parent", "child"]);
	assert.deepEqual(tree.getChildren(), []);
	await tree.refresh();
	assert.deepEqual(tree.getChildren(), []);
	tree.unhide(["parent", "child"]);
	assert.equal(tree.getChildren().length, 1);
	assert.equal(tree.getChildren(tree.getChildren()[0]).length, 1);
});

test("the conversation tree asks for a chat's newest message, not its transcript", async () => {
	const { SessionTree } = await load("../extension/src/sessions.ts");
	const asked = [];
	const tree = new SessionTree({
		listSessions: async (params) => {
			asked.push(params);
			return [
				{
					id: "long",
					title: "Long chat",
					updatedAt: "2026-12-03T00:00:00Z",
					messages: [{ id: "m", role: "assistant", content: "last" }],
					messageCount: 1383,
					runs: [],
				},
			];
		},
	});
	await tree.refresh();
	assert.deepEqual(asked, [{ messageTail: 1 }]);
	assert.equal(tree.forest()[0].messages, 1383);
});

test("a fork moved to a folder appears there in the conversation tree", async () => {
	const repo = mkdtempSync(join(tmpdir(), "hitchquill-session-tree-"));
	try {
		const { createChatFolder, moveChatSession } = load(
			"../extension/src/chatFolders.ts",
		);
		const { SessionTree } = load("../extension/src/sessions.ts");
		const folder = createChatFolder(repo, "MR review");
		moveChatSession(repo, "child", folder.id);
		const sessions = [
			{
				id: "parent",
				title: "Parent",
				updatedAt: "2026-09-29T00:00:00Z",
				messages: [],
				runs: [],
			},
			{
				id: "child",
				title: "Child",
				parentSessionId: "parent",
				updatedAt: "2026-09-29T00:00:00Z",
				messages: [],
				runs: [],
			},
		];
		const tree = new SessionTree({
			workspaceRoot: repo,
			listSessions: async () => sessions,
		});
		await tree.refresh();
		assert.equal(tree.getChildren().length, 2);
		assert.equal(tree.findNode("parent").children.length, 0);
		assert.equal(tree.getParent(tree.findNode("child")).folder.id, folder.id);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
