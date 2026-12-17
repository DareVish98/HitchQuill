import assert from "node:assert/strict";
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
		path.join(root, "apps/hitchquill-code/extension/src/stopChat.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { stopChat } = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

const fast = { patienceMs: 400, forceMs: 400, pollMs: 20 };

/** A daemon that reports a run until `endsAt` calls later, or forever. */
function daemon({
	endsAfter = Number.POSITIVE_INFINITY,
	endsOnForce = false,
} = {}) {
	const calls = [];
	return {
		calls,
		cancel: async (force) => {
			calls.push(force ? "force" : "stop");
			if (force && endsOnForce) endsAfter = 0;
			if (endsAfter <= 0) return false;
			endsAfter -= 1;
			return true;
		},
	};
}

test("a run that stops promptly is reported stopped", async () => {
	const d = daemon({ endsAfter: 2 });
	assert.equal(await stopChat(d.cancel, { timing: fast }), "stopped");
	assert.ok(!d.calls.includes("force"), "no force needed");
});

test("the UI having ended is enough, without more asking", async () => {
	const d = daemon();
	let ended = false;
	setTimeout(() => (ended = true), 60);
	assert.equal(
		await stopChat(d.cancel, { timing: fast, uiEnded: () => ended }),
		"stopped",
	);
});

test("nothing running is reported idle at once", async () => {
	const d = daemon({ endsAfter: 0 });
	assert.equal(await stopChat(d.cancel, { timing: fast }), "idle");
	assert.deepEqual(d.calls, ["stop"]);
});

test("a run that ignores Stop is ended by force", async () => {
	const d = daemon({ endsOnForce: true });
	const stages = [];
	assert.equal(
		await stopChat(d.cancel, { timing: fast, onStage: (s) => stages.push(s) }),
		"force-stopped",
	);
	assert.deepEqual(stages, ["stopping", "forcing"]);
	assert.ok(d.calls.includes("force"));
});

test("pressing Stop again forces straight away", async () => {
	const d = daemon({ endsOnForce: true });
	const started = Date.now();
	assert.equal(
		await stopChat(d.cancel, {
			timing: { patienceMs: 5_000, forceMs: 400, pollMs: 20 },
			shouldForce: () => true,
		}),
		"force-stopped",
	);
	assert.ok(Date.now() - started < 1_000, "did not wait out the patience");
});

test("a run that survives even force is reported stuck, never stopped", async () => {
	const d = daemon();
	assert.equal(await stopChat(d.cancel, { timing: fast }), "stuck");
});

test("an unreachable daemon is reported, at the first ask and when it goes away mid-stop", async () => {
	assert.equal(
		await stopChat(
			async () => {
				throw new Error("request timed out");
			},
			{ timing: fast },
		),
		"unreachable",
	);
	let calls = 0;
	assert.equal(
		await stopChat(
			async () => {
				calls += 1;
				if (calls > 1) throw new Error("daemon socket closed");
				return true;
			},
			{ timing: fast },
		),
		"unreachable",
		"a daemon that goes away mid-stop is reported, never counted as stopped",
	);
});
