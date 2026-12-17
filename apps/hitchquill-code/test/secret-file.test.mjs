import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const require = createRequire(import.meta.url);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/secretFile.ts"),
	],
	bundle: true,
	platform: "node",
	format: "cjs",
	external: ["vscode"],
	write: false,
});
const module = { exports: {} };
new Function("require", "module", "exports", output.outputFiles[0].text)(
	require,
	module,
	module.exports,
);
const { FileSecretStore, appSecrets } = module.exports;

/** The keychain-backed store, counting how often it is asked. */
function keychain(values = {}, { refuse = false } = {}) {
	const map = new Map(Object.entries(values));
	return {
		asked: [],
		get(key) {
			this.asked.push(key);
			if (refuse) return Promise.reject(new Error("user denied"));
			return Promise.resolve(map.get(key));
		},
		store: async () => {},
		delete: async () => {},
		keys: async () => [...map.keys()],
		onDidChange: () => ({ dispose() {} }),
	};
}

const fileIn = () =>
	path.join(mkdtempSync(path.join(tmpdir(), "secrets-")), "secrets.json");

test("a new profile keeps credentials in a private file and never asks the keychain", async () => {
	const legacy = keychain({ "hitchquill.provider.apiKey": "from-keychain" });
	const file = fileIn();
	const store = new FileSecretStore(file, legacy, false);
	assert.equal(await store.get("hitchquill.provider.apiKey"), undefined);
	await store.store("hitchquill.provider.apiKey", "new-key");
	assert.equal(await store.get("hitchquill.provider.apiKey"), "new-key");
	assert.deepEqual(legacy.asked, [], "the keychain was never read");
	assert.equal(statSync(file).mode & 0o777, 0o600, "readable by the user only");
	await store.delete("hitchquill.provider.apiKey");
	assert.equal(await store.get("hitchquill.provider.apiKey"), undefined);
});

test("an existing profile takes each credential over from the keychain once", async () => {
	const legacy = keychain({
		"hitchquill.session.encryptionKey": "old-history-key",
		"hitchquill.mcp.oauth.atlassian": '{"accessToken":"a"}',
	});
	const file = fileIn();
	const first = new FileSecretStore(file, legacy, true);
	assert.equal(
		await first.get("hitchquill.session.encryptionKey"),
		"old-history-key",
	);
	assert.equal(
		await first.get("hitchquill.session.encryptionKey"),
		"old-history-key",
	);
	assert.deepEqual(
		legacy.asked,
		["hitchquill.session.encryptionKey"],
		"asked once",
	);

	// Another window, or the next launch, reads the file and not the keychain.
	const second = new FileSecretStore(file, legacy, true);
	assert.equal(
		await second.get("hitchquill.session.encryptionKey"),
		"old-history-key",
	);
	assert.equal(
		await second.get("hitchquill.mcp.oauth.atlassian"),
		'{"accessToken":"a"}',
	);
	assert.deepEqual(legacy.asked, [
		"hitchquill.session.encryptionKey",
		"hitchquill.mcp.oauth.atlassian",
	]);
	// A key that was not there is not looked for again either.
	assert.equal(await second.get("hitchquill.gitlab.token"), undefined);
	assert.equal(await second.get("hitchquill.gitlab.token"), undefined);
	assert.equal(
		legacy.asked.filter((k) => k === "hitchquill.gitlab.token").length,
		1,
	);
});

test("a deleted credential does not come back from the keychain", async () => {
	const legacy = keychain({ "hitchquill.gitlab.token": "old" });
	const store = new FileSecretStore(fileIn(), legacy, true);
	await store.delete("hitchquill.gitlab.token");
	assert.equal(await store.get("hitchquill.gitlab.token"), undefined);
	assert.deepEqual(legacy.asked, []);
});

test("a keychain that refuses is asked again next time, not remembered as empty", async () => {
	const file = fileIn();
	const refusing = keychain(
		{ "hitchquill.provider.apiKey": "secret" },
		{ refuse: true },
	);
	const store = new FileSecretStore(file, refusing, true);
	assert.equal(await store.get("hitchquill.provider.apiKey"), undefined);
	const later = keychain({ "hitchquill.provider.apiKey": "secret" });
	const again = new FileSecretStore(file, later, true);
	assert.equal(await again.get("hitchquill.provider.apiKey"), "secret");
});

test("the keychain is not read once the file is old enough that unused keys were unused", async () => {
	const legacy = keychain({ "hitchquill.gitlab.token": "old" });
	const file = fileIn();
	const store = new FileSecretStore(file, legacy, true);
	await store.store("hitchquill.other", "x");
	const document = JSON.parse(readFileSync(file, "utf8"));
	document.legacy = true;
	document.createdAt = Date.now() - 46 * 86_400_000;
	writeFileSync(file, JSON.stringify(document));
	assert.equal(await store.get("hitchquill.gitlab.token"), undefined);
	assert.deepEqual(legacy.asked, []);
});

test("a write is announced to listeners in this window", async () => {
	const store = new FileSecretStore(fileIn(), undefined, false);
	const seen = [];
	const subscription = store.onDidChange(({ key }) => seen.push(key));
	await store.store("hitchquill.mcp.token.srv", "t");
	await store.delete("hitchquill.mcp.token.srv");
	subscription.dispose();
	assert.deepEqual(seen, [
		"hitchquill.mcp.token.srv",
		"hitchquill.mcp.token.srv",
	]);
});

test("whether the profile is an existing one is decided from what is saved, before anything is", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "secrets-ctx-"));
	const legacy = keychain({ "hitchquill.provider.apiKey": "k" });
	const fresh = appSecrets({
		globalStorageUri: { fsPath: dir },
		globalState: { keys: () => [] },
		secrets: legacy,
	});
	assert.equal(await fresh.get("hitchquill.provider.apiKey"), undefined);
	assert.deepEqual(legacy.asked, [], "a profile with no saved state is new");

	const dir2 = mkdtempSync(path.join(tmpdir(), "secrets-ctx-"));
	const existing = appSecrets({
		globalStorageUri: { fsPath: dir2 },
		globalState: { keys: () => ["hitchquill.update.sequence"] },
		secrets: legacy,
	});
	assert.equal(await existing.get("hitchquill.provider.apiKey"), "k");
});

test("everything the keychain holds is taken over in one go, and it is never read again", async () => {
	// The old history key is only asked for when an old chat is opened; left to
	// that, it would read the keychain after some later update and prompt again.
	const legacy = keychain({
		"hitchquill.session.encryptionKey": "old-history-key",
		"hitchquill.mcp.oauth.atlassian": '{"a":1}',
		"hitchquill.mcp.oauth.catalog-atlassian": '{"b":2}',
	});
	const file = fileIn();
	const store = new FileSecretStore(file, legacy, true);
	await store.migrateAll();
	assert.equal(legacy.asked.length, 3, "each key read once");
	const asked = legacy.asked.length;

	assert.equal(
		await store.get("hitchquill.session.encryptionKey"),
		"old-history-key",
	);
	assert.equal(await store.get("hitchquill.never.seen"), undefined);
	await store.migrateAll();
	const later = new FileSecretStore(file, legacy, true);
	assert.equal(await later.get("hitchquill.mcp.oauth.atlassian"), '{"a":1}');
	await later.migrateAll();
	assert.equal(legacy.asked.length, asked, "the keychain is not read again");
	assert.equal(JSON.parse(readFileSync(file, "utf8")).migrated, true);
});

test("a key the keychain refuses leaves the takeover to be finished on the next start", async () => {
	const file = fileIn();
	const refusing = keychain(
		{ "hitchquill.session.encryptionKey": "k" },
		{ refuse: true },
	);
	await new FileSecretStore(file, refusing, true).migrateAll();
	assert.equal(existsSync(file), false, "a refused read writes nothing");

	const working = keychain({ "hitchquill.session.encryptionKey": "k" });
	const next = new FileSecretStore(file, working, true);
	await next.migrateAll();
	assert.equal(await next.get("hitchquill.session.encryptionKey"), "k");
	assert.equal(JSON.parse(readFileSync(file, "utf8")).migrated, true);
});

test("a new profile has nothing to take over and never reads the keychain", async () => {
	const legacy = keychain({ "hitchquill.session.encryptionKey": "k" });
	await new FileSecretStore(fileIn(), legacy, false).migrateAll();
	assert.deepEqual(legacy.asked, []);
});
