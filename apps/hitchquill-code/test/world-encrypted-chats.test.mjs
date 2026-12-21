import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../../..");
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/headquartersWorld.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	external: ["vscode"],
	logLevel: "silent",
	// The daemon client is never reached here: the test gives the world its daemons.
	plugins: [
		{
			name: "no-packages",
			setup(b) {
				b.onResolve(
					{ filter: /^@hitchquill\/(harness-sdk|protocol)$/ },
					(args) => ({
						path: args.path,
						namespace: "stub",
					}),
				);
				b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: "module.exports = {};",
					loader: "js",
				}));
			},
		},
	],
});
const world = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

const context = {
	globalState: { get: () => undefined, update: async () => {} },
};

function harbour(folder) {
	return {
		key: "harbour",
		name: "Harbour",
		roots: [folder],
		primary: folder,
		live: [],
		personal: false,
		look: { palette: { accent: "#3a7" } },
	};
}

test("an encrypted city's chats are read by starting its HitchQuill in the app layout only", async () => {
	const folder = mkdtempSync(path.join(tmpdir(), "hitchquill-encrypted-city-"));
	try {
		const started = [];
		let appLayout = false;
		const source = {
			roots: async () => [folder],
			current: () => undefined,
			readChats: async () => "encrypted",
			startForEncrypted: () => appLayout,
			daemonFor: async (where) => {
				started.push(where);
				return {
					listSessionSummaries: async () => [
						{
							id: "c1",
							title: "Fix the build",
							updatedAt: new Date().toISOString(),
						},
					],
					listApprovals: async () => ({ items: [] }),
				};
			},
			openChat: async () => {},
			newChat: async () => {},
		};
		const classic = new world.HeadquartersWorld(context, source);
		classic.cached = [harbour(folder)];
		classic.cachedAt = Date.now();
		const [locked] = await classic.cityChats(undefined);
		assert.equal(locked.locked, true);
		assert.equal(locked.chats.length, 0);
		assert.deepEqual(started, []);

		appLayout = true;
		const app = new world.HeadquartersWorld(context, source);
		app.cached = [harbour(folder)];
		app.cachedAt = Date.now();
		const [open] = await app.cityChats(undefined);
		assert.notEqual(open.locked, true);
		assert.deepEqual(
			open.chats.map((chat) => chat.title),
			["Fix the build"],
		);
		assert.deepEqual(started, [folder]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

test("work that finished before the map watched still builds its bridge, once", async () => {
	const harbourDir = mkdtempSync(path.join(tmpdir(), "hitchquill-harbour-"));
	const labDir = mkdtempSync(path.join(tmpdir(), "hitchquill-lab-"));
	try {
		const state = new Map();
		const kept = {
			globalState: {
				get: (key) => state.get(key),
				update: async (key, value) => {
					state.set(key, value);
				},
			},
		};
		const finishedAt = new Date(Date.now() - 3_600_000).toISOString();
		const daemonOf = (dir) => ({
			listSessionSummaries: async () =>
				dir === harbourDir
					? [
							{
								id: "t1",
								title: "Read the lab's client",
								updatedAt: finishedAt,
							},
						]
					: Array.from({ length: 60 }, (_, n) => ({
							id: `l${n}`,
							title: `Lab chat ${n}`,
							updatedAt: finishedAt,
						})),
			listApprovals: async () => ({ items: [] }),
			listRuns: async ({ status }) =>
				status === "completed" && dir === harbourDir
					? [
							{
								identity: { runId: "r1", threadId: "t1" },
								createdAt: finishedAt,
								updatedAt: finishedAt,
								completedAt: finishedAt,
							},
						]
					: [],
			getRunEvents: async ({ cursor }) => ({
				events:
					cursor === 0
						? [
								{
									kind: "run.output",
									recordedAt: finishedAt,
									payload: {
										agentEvent: {
											type: "tool_request",
											request: {
												tool: "readFile",
												path: path.join(labDir, "src", "client.ts"),
											},
										},
									},
								},
							]
						: [],
				nextCursor: 1,
			}),
		});
		const source = {
			roots: async () => [harbourDir, labDir],
			current: () => undefined,
			readChats: async () => [],
			daemonFor: async (dir) => daemonOf(dir),
			openChat: async () => {},
			newChat: async () => {},
		};
		const city = (key, dir) => ({
			key,
			name: key,
			roots: [dir],
			primary: dir,
			live: [dir],
			personal: false,
			look: { palette: { accent: "#3a7" }, style: "Office", purpose: "x" },
			traits: [],
			provides: [],
			uses: [],
		});
		const map = new world.HeadquartersWorld(kept, source);
		map.cached = [city("harbour", harbourDir), city("lab", labDir)];
		map.cachedAt = Date.now();
		map.cityOf = async () => undefined;
		const view = await map.view({ key: "harbour", running: 0, waiting: 0 });
		const bridge = view.bridges.find((item) => item.a === "harbour");
		assert.ok(bridge, "a bridge from past work");
		assert.equal(bridge.b, "lab");
		assert.equal(bridge.worked[0].count, 1);
		// A city never opened here still stands as tall as its chats.
		const lab = view.cities.find((item) => item.key === "lab");
		assert.ok(lab.floors > 1);
		// Looking again counts nothing twice.
		map.scannedAt = 0;
		const again = await map.view({ key: "harbour", running: 0, waiting: 0 });
		assert.equal(
			again.bridges.find((item) => item.a === "harbour").worked[0].count,
			1,
		);
	} finally {
		rmSync(harbourDir, { recursive: true, force: true });
		rmSync(labDir, { recursive: true, force: true });
	}
});
