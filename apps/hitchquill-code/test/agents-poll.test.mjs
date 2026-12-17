import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const src = (file) =>
	path.join(root, "apps/hitchquill-code/extension/src", file);
const output = await build({
	entryPoints: [src("agentsPoll.ts")],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { agentsPollDelay } = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

// The Agents view used to ask the daemon for every sub-agent run every two
// seconds (about 70 MB a minute with a few hundred finished runs), and the
// chat list refreshed its full list on every chat event. Together they got the
// window disconnected for falling behind, over and over.

test("a run that can change is watched closely, one that cannot is not", () => {
	for (const status of ["queued", "running", "waiting-approval"])
		assert.equal(agentsPollDelay([{ status }], true), 2_000, status);
	assert.equal(
		agentsPollDelay([{ status: "completed" }, { status: "failed" }], true),
		15_000,
	);
	assert.equal(agentsPollDelay([], true), 15_000);
});

test("a window that is not in front is watched slowly", () => {
	assert.equal(agentsPollDelay([{ status: "running" }], false), 10_000);
	assert.equal(agentsPollDelay([{ status: "completed" }], false), 30_000);
});

test("the Agents view polls on that schedule and asks for the compact list", async () => {
	const agents = await readFile(src("agents.ts"), "utf8");
	// A chained timer, not a fixed interval, and it stops when disposed.
	assert.doesNotMatch(agents, /setInterval\(\(\) => void this\.refresh\(\)/);
	assert.match(agents, /agentsPollDelay\(this\.runs,/);
	assert.match(
		agents,
		/this\.disposed = true;[\s\S]*?clearTimeout\(this\.timer\)/,
	);
	assert.match(agents, /listSubagents\(undefined, \{\s*compact: true,?\s*\}\)/);
	const rpc = await readFile(src("rpc.ts"), "utf8");
	assert.match(rpc, /\.\.\.\(options\.compact \? \{ compact: true \} : \{\}\)/);
});

test("the chat list's background refresh is spaced out, not one per chat event", async () => {
	const multi = await readFile(src("multiChat.ts"), "utf8");
	assert.match(multi, /const SESSIONS_REFRESH_MIN_MS = 20_000;/);
	// refreshLauncherNow, which every chat event reaches, uses the spaced one.
	const start = multi.indexOf("private async refreshLauncherNow()");
	const launcher = multi.slice(start, multi.indexOf("const [allDrafts", start));
	assert.ok(start > -1 && launcher.length > 0, "refreshLauncherNow found");
	assert.match(launcher, /this\.refreshSessionsCacheSoon\(\);/);
	assert.doesNotMatch(launcher, /this\.refreshSessionsCache\(\)/);
	// A refresh after a rename or delete is awaited and still goes straight through.
	assert.match(multi, /await this\.refreshSessionsCache\(\);/);
	// A trailing refresh keeps a change from being lost.
	assert.match(multi, /this\.sessionsRefreshTrailing = setTimeout\(/);
});
