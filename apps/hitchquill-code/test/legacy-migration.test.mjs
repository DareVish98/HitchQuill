// HitchQuill was Tandem. On first start the app takes over Tandem Code's
// extension storage and user settings, renaming tandem.* keys, without ever
// overwriting what the person already set.
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, "../extension/src/legacyMigration.ts");
const out = path.join(
	mkdtempSync(path.join(tmpdir(), "hq-mig-build-")),
	"m.cjs",
);
await build({
	entryPoints: [source],
	bundle: true,
	platform: "node",
	format: "cjs",
	outfile: out,
	logLevel: "silent",
});
const m = createRequire(import.meta.url)(out);

test("finds Tandem Code's profile on each platform", () => {
	assert.equal(
		m.legacyUserDir("darwin", {}, "/Users/a"),
		"/Users/a/Library/Application Support/Tandem Code/User",
	);
	assert.equal(
		m.legacyUserDir("linux", {}, "/home/a"),
		"/home/a/.config/Tandem Code/User",
	);
	assert.equal(
		m.legacyUserDir("linux", { XDG_CONFIG_HOME: "/x" }, "/home/a"),
		"/x/Tandem Code/User",
	);
	assert.equal(
		m.legacyUserDir("win32", { APPDATA: "C:/R" }, "C:/U"),
		path.join("C:/R", "Tandem Code", "User"),
	);
});

test("reads settings.json with comments and trailing commas, renaming tandem.* keys", () => {
	const user = mkdtempSync(path.join(tmpdir(), "hq-user-"));
	writeFileSync(
		path.join(user, "settings.json"),
		'{\n  // my server\n  "tandem.artifacts.serverUrl": "https://x.test/a//b", /* note */\n  "editor.fontSize": 14,\n}\n',
	);
	assert.deepEqual(m.legacySettings(user), {
		"hitchquill.artifacts.serverUrl": "https://x.test/a//b",
		"editor.fontSize": 14,
	});
	assert.deepEqual(m.legacySettings(path.join(user, "missing")), {});
});

test("copies the extension's storage once, and never over existing files", () => {
	const user = mkdtempSync(path.join(tmpdir(), "hq-user-"));
	const legacy = path.join(user, "globalStorage", "tandem-dev.tandem");
	mkdirSync(legacy, { recursive: true });
	writeFileSync(path.join(legacy, "scheduled-tasks.json"), "[1]");
	// Tandem's own downloaded updates and updater state stay behind.
	mkdirSync(path.join(legacy, "updates", "3.4.0"), { recursive: true });
	writeFileSync(path.join(legacy, "updates", "3.4.0", "install.log"), "x");
	writeFileSync(path.join(legacy, "update-state.json"), "{}");
	mkdirSync(path.join(legacy, "usage-audit"), { recursive: true });
	writeFileSync(path.join(legacy, "usage-audit", "a.jsonl"), "{}");
	const target = path.join(
		mkdtempSync(path.join(tmpdir(), "hq-gs-")),
		"hitchquill-dev.hitchquill",
	);
	assert.equal(m.copyLegacyGlobalStorage(target, user), true);
	assert.equal(
		readFileSync(path.join(target, "scheduled-tasks.json"), "utf8"),
		"[1]",
	);
	assert.equal(existsSync(path.join(target, "updates")), false);
	assert.equal(existsSync(path.join(target, "update-state.json")), false);
	assert.equal(existsSync(path.join(target, "usage-audit", "a.jsonl")), true);
	writeFileSync(path.join(legacy, "scheduled-tasks.json"), "[2]");
	assert.equal(m.copyLegacyGlobalStorage(target, user), false);
	assert.equal(
		readFileSync(path.join(target, "scheduled-tasks.json"), "utf8"),
		"[1]",
	);
	assert.equal(
		m.copyLegacyGlobalStorage(path.join(target, "x"), path.join(user, "none")),
		false,
	);
	assert.equal(existsSync(path.join(target, "x")), false);
});

test("applies settings once, skipping what is already set and what cannot be written", async () => {
	const set = new Map([["editor.fontSize", 12]]);
	const memory = new Map();
	const target = {
		isSetGlobally: (key) => set.has(key),
		setGlobally: async (key, value) => {
			if (key === "unknown.key") throw new Error("not registered");
			set.set(key, value);
		},
	};
	const memo = {
		get: (k) => memory.get(k),
		update: async (k, v) => void memory.set(k, v),
	};
	const legacy = {
		"editor.fontSize": 14,
		"hitchquill.toolset": "full",
		"unknown.key": 1,
	};
	assert.deepEqual(await m.migrateLegacySettings(target, memo, legacy), [
		"hitchquill.toolset",
	]);
	assert.equal(set.get("editor.fontSize"), 12);
	assert.equal(memory.get(m.MIGRATED_KEY), true);
	set.delete("hitchquill.toolset");
	assert.deepEqual(await m.migrateLegacySettings(target, memo, legacy), []);
});

test("gives Tandem's saved keys their HitchQuill names, never over one set", () => {
	const storage = mkdtempSync(path.join(tmpdir(), "hq-mig-secrets-"));
	const file = path.join(storage, "secrets.json");
	writeFileSync(
		file,
		JSON.stringify({
			version: 1,
			values: {
				"tandem.mcp.oauth.atlassian": "oauth",
				"tandem.session.encryptionKey": "key",
				"tandem.provider.databricksOAuthRefreshToken": "old",
				"hitchquill.provider.databricksOAuthRefreshToken": "new",
			},
		}),
	);
	assert.deepEqual(m.renameLegacySecrets(storage).sort(), [
		"hitchquill.mcp.oauth.atlassian",
		"hitchquill.session.encryptionKey",
	]);
	const values = JSON.parse(readFileSync(file, "utf8")).values;
	assert.equal(values["hitchquill.session.encryptionKey"], "key");
	assert.equal(
		values["hitchquill.provider.databricksOAuthRefreshToken"],
		"new",
	);
	assert.equal(values["tandem.mcp.oauth.atlassian"], "oauth");
	assert.deepEqual(m.renameLegacySecrets(storage), []);
	assert.deepEqual(m.renameLegacySecrets(path.join(storage, "none")), []);
});

test("takes the Tandem extension's saved state once, only what is the person's", async () => {
	const user = mkdtempSync(path.join(tmpdir(), "hq-mig-state-"));
	mkdirSync(path.join(user, "globalStorage"), { recursive: true });
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(path.join(user, "globalStorage", "state.vscdb"));
	db.exec(
		"CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
	);
	db.prepare("INSERT INTO ItemTable VALUES (?, ?)").run(
		"tandem-dev.tandem",
		JSON.stringify({
			"tandem.deliverables.v1": [{ id: "d1" }],
			"tandem.theme.choice": "dusk",
			"tandem.edition.enabledConnectors": ["jira"],
			"tandem.edition.catalog": ["server's"],
			"tandem.update.lastCheck": 1,
			"tandem.login.state": "signed-in",
		}),
	);
	db.close();
	const state = m.legacyGlobalState(user);
	assert.deepEqual(Object.keys(state).sort(), [
		"hitchquill.deliverables.v1",
		"hitchquill.edition.enabledConnectors",
		"hitchquill.theme.choice",
	]);
	const saved = new Map([["hitchquill.theme.choice", "mine"]]);
	const memory = {
		get: (key) => saved.get(key),
		update: async (key, value) => void saved.set(key, value),
	};
	assert.deepEqual((await m.migrateLegacyGlobalState(memory, state)).sort(), [
		"hitchquill.deliverables.v1",
		"hitchquill.edition.enabledConnectors",
	]);
	assert.equal(saved.get("hitchquill.theme.choice"), "mine");
	assert.deepEqual(await m.migrateLegacyGlobalState(memory, state), []);
	assert.deepEqual(m.legacyGlobalState(path.join(user, "none")), {});
});
