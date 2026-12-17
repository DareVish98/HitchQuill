import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
		path.join(root, "apps/hitchquill-code/extension/src/historyArchive.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { archiveKeyBoundHistory, keyBoundHistoryPaths } = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

async function workspace(files) {
	const dir = await mkdtemp(path.join(tmpdir(), "hitchquill-archive-"));
	const state = path.join(dir, ".hitchquill");
	await mkdir(path.join(state, "sessions"), { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		await mkdir(path.dirname(path.join(state, name)), { recursive: true });
		await writeFile(path.join(state, name), content);
	}
	return { state, storePath: path.join(state, "sessions.json") };
}

test("everything a lost key guarded moves together, and nothing else", async () => {
	const { state, storePath } = await workspace({
		"sessions.json": "legacy",
		"sessions/index.json": "manifest",
		"sessions/chat.json": "chat",
		"session-events.sqlite": "db",
		"session-events.sqlite-wal": "wal",
		"session-events.sqlite-shm": "shm",
		"task-scheduler.json": "tasks",
		"audit.jsonl": "audit stays",
		"agent-events.json": "events stay",
	});
	const { archivePath, moved } = await archiveKeyBoundHistory(
		storePath,
		new Date("2026-11-12T13:00:00.000Z"),
	);
	assert.equal(moved.length, 6);
	assert.match(
		archivePath,
		/sessions\.json\.unreadable-2026-11-12T13-00-00-000Z$/,
	);
	assert.deepEqual((await readdir(archivePath)).sort(), [
		"session-events.sqlite",
		"session-events.sqlite-shm",
		"session-events.sqlite-wal",
		"sessions",
		"sessions.json",
		"task-scheduler.json",
	]);
	assert.equal(
		await readFile(path.join(archivePath, "sessions", "chat.json"), "utf8"),
		"chat",
	);
	// Moved, not deleted; and untouched where it does not belong to the key.
	const left = (await readdir(state)).sort();
	assert.deepEqual(
		left,
		["agent-events.json", "audit.jsonl", path.basename(archivePath)].sort(),
	);
});

test("works when the store has no legacy sessions.json, only per-chat files", async () => {
	const { storePath } = await workspace({ "sessions/index.json": "manifest" });
	const { archivePath, moved } = await archiveKeyBoundHistory(storePath);
	assert.equal(moved.length, 1);
	assert.deepEqual(await readdir(archivePath), ["sessions"]);
});

test("refuses when there is nothing to set aside", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "hitchquill-archive-empty-"));
	await assert.rejects(
		archiveKeyBoundHistory(path.join(dir, ".hitchquill", "sessions.json")),
		/no saved chat history to set aside/,
	);
});

test("lists the paths that belong to the key", () => {
	const paths = keyBoundHistoryPaths("/w/.hitchquill/sessions.json");
	assert.ok(paths.includes("/w/.hitchquill/sessions"));
	assert.ok(paths.includes("/w/.hitchquill/session-events.sqlite"));
	assert.ok(paths.includes("/w/.hitchquill/task-scheduler.json"));
	assert.ok(!paths.some((p) => p.endsWith("audit.jsonl")));
});

test("the editor sets history aside through it, after stopping the daemon", async () => {
	const rpc = await readFile(
		path.join(root, "apps/hitchquill-code/extension/src/rpc.ts"),
		"utf8",
	);
	assert.match(
		rpc,
		/await this\.transport\.stop\(\);[\s\S]*?archiveKeyBoundHistory\(storePath\)[\s\S]*?if \(createNew\) await this\.start\(\)/,
	);
});
