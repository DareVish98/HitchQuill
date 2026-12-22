import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const source = (name) =>
	readFileSync(new URL(`../extension/src/${name}`, import.meta.url), "utf8");
const module = { exports: {} };
new Function(
	"require",
	"module",
	"exports",
	transformSync(source("startupFailure.ts"), {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code,
)(require, module, module.exports);
const { historyKeyFingerprint, startupFailureApplies } = module.exports;

test("a recorded startup failure stops a launch only while the same key is in use", () => {
	const record = {
		startupFailureCode: "SESSION_STORE_KEY_MISMATCH",
		startupFailureKeyId: historyKeyFingerprint("old-key"),
	};
	// The key it failed with: stay stopped, as before.
	assert.equal(startupFailureApplies(record, "old-key"), true);
	// A different key (the one it needed is back): try again.
	assert.equal(startupFailureApplies(record, "new-key"), false);
	// No key at all is a case of its own, not the same as a key.
	assert.equal(startupFailureApplies(record, undefined), false);
	const withoutKey = {
		startupFailureCode: "SESSION_STORE_KEY_MISSING",
		startupFailureKeyId: historyKeyFingerprint(undefined),
	};
	assert.equal(startupFailureApplies(withoutKey, undefined), true);
	assert.equal(startupFailureApplies(withoutKey, "a-key"), false);
});

test("a marker from before keys were recorded, or none, never stops a launch", () => {
	// Written on 30 September, with no key: it kept a window from starting.
	assert.equal(
		startupFailureApplies(
			{ startupFailureCode: "SESSION_STORE_KEY_MISMATCH" },
			"k",
		),
		false,
	);
	assert.equal(startupFailureApplies({}, "k"), false);
});

test("the fingerprint is a hash: it never contains the key", () => {
	const id = historyKeyFingerprint("super-secret-history-key");
	assert.match(id, /^[0-9a-f]{24}$/);
	assert.ok(!id.includes("super-secret"));
	assert.equal(historyKeyFingerprint("a"), historyKeyFingerprint("a"));
	assert.notEqual(historyKeyFingerprint("a"), historyKeyFingerprint("b"));
});

test("the launch, the record and the cross-repo scan all use it", () => {
	const rpc = source("rpc.ts");
	// The failure is recorded with the key it happened with ...
	assert.match(
		rpc,
		/startupFailureKeyId: historyKeyFingerprint\(\s*credentials\.sessionEncryptionKey,?\s*\)/,
	);
	// ... a launch stops only while that key is still in use, otherwise the
	// out-of-date marker is cleared and the daemon tries again.
	assert.match(rpc, /startupFailureApplies\(\s*current,/);
	assert.match(rpc, /startupFailureKeyId: undefined,\s*\}\)\.catch/);
	// An explicit restart clears the key too.
	assert.match(
		readFileSync(
			new URL("../../../packages/client/src/index.ts", import.meta.url),
			"utf8",
		),
		/startupFailedAt: undefined,\s*startupFailureKeyId: undefined,/,
	);
	// Folders with a marker that has no key are tried again, not written off
	// (the registry scan the cross-repo list and the app share).
	assert.match(
		source("repoCandidates.ts"),
		/value\.startupFailureCode === "SESSION_STORE_KEY_MISMATCH" &&\s*typeof value\.startupFailureKeyId === "string"/,
	);
});
