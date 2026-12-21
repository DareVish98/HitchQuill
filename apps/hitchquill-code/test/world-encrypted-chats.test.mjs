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
