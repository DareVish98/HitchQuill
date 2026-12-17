import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");
const library = read("media/library.js");
const host = read("src/library.ts");
const rpc = read("src/rpc.ts");
const client = readFileSync(
	new URL("../../../packages/client/src/index.ts", import.meta.url),
	"utf8",
);

const renderHealth = library.slice(
	library.indexOf("function renderHealth("),
	library.indexOf("function renderActivity("),
);

test("the Activity tab leads with a chat health section", () => {
	assert.ok(renderHealth.length > 200);
	assert.match(
		library,
		/renderHealth\(data\.health\),\s*section\(\s*"Waiting for you"/,
	);
	assert.match(renderHealth, /"Chat health"/);
});

test("it covers connection, memory, running chats, queues and unfinished runs", () => {
	assert.match(renderHealth, /Not connected to the daemon/);
	assert.match(renderHealth, /memory is high/i);
	assert.match(
		renderHealth,
		/memory\.heapUsedMb\} of \$\{memory\.heapLimitMb\} MB/,
	);
	assert.match(renderHealth, /follow-up/);
	assert.match(renderHealth, /Waiting for your approval/);
	assert.match(
		renderHealth,
		/Cut off before it finished\. Everything it did is saved/,
	);
});

test("each row offers the button that fixes it: Restart, Stop, Resume, Open", () => {
	assert.match(renderHealth, /act\("restartDaemon"\)/);
	assert.match(renderHealth, /act\("stopChat", \{ sessionId/);
	assert.match(renderHealth, /act\("resumeChat", \{ sessionId/);
	assert.match(renderHealth, /act\("openSession", \{ sessionId/);
});

test("a chat that is running again is not offered Resume", () => {
	assert.match(renderHealth, /running = new Set\(chats\.map/);
	assert.match(
		renderHealth,
		/problems\.filter\(\(problem\) => !running\.has\(problem\.sessionId\)\)/,
	);
});

test("the host serves health, names chats by title, and survives a silent daemon", () => {
	assert.match(host, /health: await this\.health\(\)/);
	assert.match(host, /connected: false, reason: "The daemon is not running\."/);
	assert.match(
		host,
		/catch \(cause\) \{\s*return \{ connected: false, reason: errorText\(cause\) \}/,
	);
	assert.match(host, /findNode\(item\.sessionId\)\?\.session\.title/);
});

test("the host handles Stop and Resume, and says when a chat will not stop", () => {
	assert.match(host, /case "stopChat"/);
	assert.match(host, /stopSession\(message\.sessionId\)/);
	assert.match(host, /outcome === "unreachable" \|\| outcome === "stuck"/);
	assert.match(host, /case "resumeChat"/);
	assert.match(host, /run\("hitchquill\.resumeSession", node\)/);
});

test("the request travels client -> extension daemon wrapper -> daemon/health", () => {
	assert.match(client, /daemonHealth\(\): Promise<DaemonHealthSnapshot>/);
	assert.match(client, /"daemon\/health"/);
	assert.match(
		rpc,
		/daemonHealth\(\) \{\s*return this\.client\.daemonHealth\(\)/,
	);
});
