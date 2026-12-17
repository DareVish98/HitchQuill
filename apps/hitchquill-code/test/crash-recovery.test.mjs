import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const compile = (name, load = require) => {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(
			readFileSync(
				new URL(`../extension/src/${name}.ts`, import.meta.url),
				"utf8",
			),
			{
				loader: "ts",
				format: "cjs",
				target: "node20",
			},
		).code,
	)(load, module, module.exports);
	return module.exports;
};
// crashRecovery re-exports the support report from @hitchquill/core/support.
const compileCore = (file) => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		transformSync(
			readFileSync(
				new URL(`../../../packages/core/src/${file}.ts`, import.meta.url),
				"utf8",
			),
			{ loader: "ts", format: "cjs", target: "node20" },
		).code,
	)(module, module.exports);
	return module.exports;
};
const supportModule = compileCore("support");
const c = compile("crashRecovery", (id) =>
	id === "@hitchquill/core/support" ? supportModule : require(id),
);

test("nobody is left without a retry, and a developer backs off to 30 seconds", () => {
	assert.equal(c.retryPlan({ business: true, attempt: 40 }).retry, true);
	assert.equal(c.retryPlan({ business: true, attempt: 40 }).delayMs, 60_000);
	assert.deepEqual(c.retryPlan({ business: true, attempt: 1 }), {
		retry: true,
		delayMs: 2_000,
	});
	assert.equal(c.retryPlan({ business: false, attempt: 5 }).retry, true);
	assert.equal(c.retryPlan({ business: false, attempt: 40 }).retry, true);
	assert.equal(c.retryPlan({ business: false, attempt: 40 }).delayMs, 30_000);
	assert.equal(c.retryPlan({ business: false, attempt: 3 }).delayMs, 8_000);
});

test("failures a timer cannot fix are not retried, for anyone", () => {
	for (const business of [true, false])
		assert.equal(
			c.retryPlan({
				business,
				attempt: 1,
				failure: "SESSION_STORE_KEY_MISMATCH",
			}).retry,
			false,
		);
});

test("the connection banner is plain for business users and unchanged for developers", () => {
	const reconnecting = c.connectionBanner({
		business: true,
		state: "reconnecting",
		detail: "HitchQuill daemon exited (1)",
	});
	assert.match(reconnecting.text, /Your chats are safe/);
	assert.doesNotMatch(reconnecting.text, /daemon|exited/i);
	const stuck = c.connectionBanner({ business: true, state: "disconnected" });
	assert.equal(stuck.action.type, "restartHitchQuill");
	assert.doesNotMatch(stuck.text, /daemon|provider/i);
	assert.match(
		c.connectionBanner({
			business: true,
			state: "connected",
			reconnected: true,
		}).text,
		/back/,
	);
	assert.equal(
		c.connectionBanner({ business: true, state: "connected" }).text,
		"",
	);
	assert.equal(
		c.connectionBanner({ business: false, state: "reconnecting" }).text,
		"Reconnecting to the HitchQuill daemon…",
	);
	assert.equal(
		c.connectionBanner({ business: false, state: "disconnected" }).action.type,
		"provider",
	);
});

test("startup failures read plainly and only safe recovery choices are offered", () => {
	assert.match(
		c.plainStartupMessage("SESSION_STORE_KEY_MISSING"),
		/saved chats/,
	);
	assert.doesNotMatch(
		c.plainStartupMessage("DAEMON_INITIALIZATION_FAILED", "spawn node ENOENT"),
		/ENOENT/,
	);
	assert.deepEqual(
		c.businessRecoveryActions([
			"retry-credential-access",
			"archive-unreadable-store",
			"create-new-store",
			"open-diagnostics",
		]),
		["retry-credential-access"],
	);
});

test("support details never carry credentials or the home folder", () => {
	const tail = new c.LogTail(5);
	tail.push(
		"start ok\nAuthorization: Bearer abcDEF1234567890xyz\ntoken=ghp_abcdefghijklmnop1234\n",
	);
	tail.push(
		"opened /Users/pat/.hitchquill/sessions/abc\nsecret: 0123456789abcdef0123456789abcdef0123\nlast partial",
	);
	const lines = tail.lines(10, "/Users/pat");
	const joined = lines.join("\n");
	assert.doesNotMatch(joined, /abcDEF1234567890|ghp_abc|0123456789abcdef0123/);
	assert.doesNotMatch(joined, /\/Users\/pat/);
	assert.match(joined, /~\/\.hitchquill/);
	assert.equal(lines.at(-1), "last partial");
	const text = c.supportDetails({
		appVersion: "1.2.3",
		edition: "business",
		platform: "darwin arm64",
		readiness: { state: "failed", phase: "storage-open", errorCode: "X" },
		lastExit: {
			code: 134,
			signal: "SIGABRT",
			phase: "ready",
			at: "2026-10-23T12:00:00.000Z",
		},
		log: lines,
		now: new Date("2026-10-23T12:05:00.000Z"),
	});
	assert.match(text, /Version: 1.2.3/);
	assert.match(text, /exit 134, signal SIGABRT, during ready/);
});

test("crash events carry codes only, clipped, and are rate limited", () => {
	const event = c.crashEvent({
		type: "daemon-crash",
		appVersion: "1.2.3 (build 9)",
		edition: "business",
		os: "darwin/arm64",
		exit: { code: 134, signal: "SIGABRT", phase: "ready" },
		errorCode: "DAEMON_RESTART_LIMIT_REACHED",
		attempt: 3,
	});
	assert.deepEqual(event, {
		type: "daemon-crash",
		appVersion: "1.2.3build9",
		edition: "business",
		os: "darwinarm64",
		exitCode: 134,
		signal: "SIGABRT",
		phase: "ready",
		errorCode: "DAEMON_RESTART_LIMIT_REACHED",
		attempt: 3,
	});
	const limiter = new c.CrashReportLimiter(2, 1000);
	assert.equal(limiter.allow(0), true);
	assert.equal(limiter.allow(10), true);
	assert.equal(limiter.allow(20), false);
	assert.equal(limiter.allow(2000), true);
});

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("both transports keep retrying for business users and record every unexpected stop", () => {
	const rpc = read("../extension/src/rpc.ts");
	assert.match(rpc, /retryPlan\(/);
	assert.match(rpc, /recordDaemonExit\(/);
	assert.match(rpc, /recentDaemonLog\.push\(chunk\)/);
	// The shared-daemon reconnect used to try once and stop; it now reschedules itself.
	assert.match(rpc, /private scheduleReconnect\(\): void/);
	assert.match(
		rpc,
		/this\.reconnectAttempt\+\+;\s*this\.scheduleReconnect\(\)/,
	);
});

test("the window offers restart and support details, and reports crashes as codes", () => {
	const extension = read("../extension/src/extension.ts");
	assert.match(extension, /command\("hitchquill\.copySupportDetails"/);
	assert.match(extension, /businessRecoveryActions\(/);
	assert.match(extension, /edition\.reportCrash\(/);
	const chat = read("../extension/src/chat.ts");
	assert.match(chat, /message\.type === "restartHitchQuill"/);
	assert.match(chat, /connectionBanner\(/);
	const service = read("../extension/src/editionService.ts");
	assert.match(service, /\/v1\/client-events/);
	const manifest = JSON.parse(read("../extension/package.json"));
	assert.ok(
		manifest.contributes.commands.some(
			(c) => c.command === "hitchquill.copySupportDetails",
		),
	);
	// Reports carry only the fields of crashEvent(): no log text is ever sent.
	assert.doesNotMatch(service, /recentDaemonLog/);
});

test("after two failed reconnects the shared daemon is restarted, not retried as it was", () => {
	const source = readFileSync(
		new URL("../extension/src/rpc.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		source,
		/this\.reconnectAttempt >= 2\) \{[\s\S]{0,200}restarting it[\s\S]{0,120}this\.socket\.restart\(\)/,
	);
});

test("support details carry the shared daemon's log file, scrubbed and not empty", async () => {
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-log-"));
	try {
		const path = join(dir, "daemon.log");
		writeFileSync(
			path,
			[
				"[hitchquill-daemon] started",
				"[hitchquill-daemon] slow tool: run took 80s (run 1a2b3c4d)",
				"Authorization: Bearer abcDEF1234567890xyz",
				"opened /Users/pat/.hitchquill/sessions/abc",
				"",
			].join("\n"),
		);
		const lines = await c.tailLogFile(path, 40, "/Users/pat");
		assert.equal(lines.length, 4);
		const joined = lines.join("\n");
		assert.match(joined, /slow tool: run took 80s/);
		assert.doesNotMatch(joined, /abcDEF1234567890|\/Users\/pat/);
		const text = c.supportDetails({
			appVersion: "1.0.0",
			edition: "developer",
			platform: "darwin arm64",
			log: lines,
		});
		assert.match(
			text,
			/Recent log \(credentials removed\):\n\[hitchquill-daemon\] started/,
		);
		// Only the newest lines, and never a cut-off first line, from a big file.
		writeFileSync(
			path,
			Array.from(
				{ length: 5000 },
				(_, i) => `line ${i} ${"x".repeat(30)}`,
			).join("\n"),
		);
		const tail = await c.tailLogFile(path, 5, undefined, 1024);
		assert.equal(tail.length, 5);
		assert.match(tail.at(-1), /^line 4999 /);
		assert.match(tail[0], /^line \d+ x{30}$/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a missing or unset log file gives no lines instead of failing", async () => {
	assert.deepEqual(await c.tailLogFile(undefined), []);
	assert.deepEqual(await c.tailLogFile("/nonexistent/hitchquill/none.log"), []);
});

test("the copy command reads the same log file the shared daemon is launched with", () => {
	const extension = read("../extension/src/extension.ts");
	assert.match(extension, /tailLogFile\(daemon\.daemonLogPath/);
	const rpc = read("../extension/src/rpc.ts");
	// One definition of the path would be better; until then both must agree.
	const pattern =
		/resolve\(\s*(?:paths\.)?stateRoot,\s*`\$\{basename\((?:paths\.)?registryPath, "\.json"\)\}\.log`/g;
	assert.equal((rpc.match(pattern) ?? []).length, 2);
});

test("a chat's support details carry ids, run outcomes and steps, never text or titles", () => {
	const now = new Date("2026-11-24T12:00:00.000Z");
	const lines = c.chatSupportLines(
		{
			id: "chat-1",
			title: "Secret plan for Acme",
			updatedAt: "2026-11-24T11:40:00.000Z",
			messages: [{}, {}, {}],
			steeringQueue: [{}],
			contextMetadata: { orchestrationParent: true },
			runs: [
				{
					id: "run-1",
					status: "failed",
					model: "m",
					startedAt: "2026-11-24T11:00:00.000Z",
					updatedAt: "2026-11-24T11:05:00.000Z",
					error:
						"boom token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 in /Users/pat/x",
				},
			],
		},
		{
			active: false,
			now,
			home: "/Users/pat",
			children: [
				{
					id: "kid-1",
					updatedAt: "2026-11-24T11:00:00.000Z",
					runs: [{ id: "r", status: "interrupted" }],
				},
				{
					id: "kid-2",
					contextMetadata: { orchestrationHeld: { prompt: "x" } },
				},
			],
		},
	);
	const text = lines.join("\n");
	assert.match(text, /Chat: chat-1 \(orchestrator\)/);
	assert.match(text, /Messages: 3, queued: 1, last activity 20m ago/);
	assert.match(text, /Daemon is driving it now: no/);
	assert.match(text, /run-1 failed on m/);
	assert.match(text, /kid-1 interrupted, last activity 60m ago/);
	assert.match(text, /kid-2 queued waiting for earlier steps/);
	assert.doesNotMatch(text, /Secret plan|ghp_|\/Users\/pat/);
	const report = c.supportDetails({
		appVersion: "1",
		edition: "business",
		platform: "x",
		log: [],
		chat: lines,
	});
	assert.match(report, /\nThis chat:\nChat: chat-1/);
});

test("support details can be copied per chat, from the chat's own menus", () => {
	const manifest = JSON.parse(read("../extension/package.json"));
	assert.ok(
		manifest.contributes.commands.some(
			(item) => item.command === "hitchquill.copyChatSupportDetails",
		),
	);
	const menus = JSON.stringify(manifest.contributes.menus);
	assert.match(menus, /hitchquill\.copyChatSupportDetails/);
	assert.match(
		read("../extension/src/chat.ts"),
		/executeCommand\(\s*"hitchquill\.copyChatSupportDetails"/,
	);
});
