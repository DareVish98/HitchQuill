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
		path.join(root, "apps/hitchquill-code/extension/src/credentialBroker.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const brokerModule = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);
const { CredentialBroker, CredentialKey, acquireSharedCredentials } =
	brokerModule;

class FakeSecretStore {
	values = new Map();
	gets = [];
	stores = [];
	error;

	async get(key) {
		this.gets.push(key);
		if (this.error) throw this.error;
		return this.values.get(key);
	}

	async store(key, value) {
		this.stores.push(key);
		if (this.error) throw this.error;
		this.values.set(key, value);
	}

	async delete(key) {
		if (this.error) throw this.error;
		this.values.delete(key);
	}
}

test("never makes a history key, however many callers ask at once", async () => {
	const store = new FakeSecretStore();
	store.values.set(CredentialKey.providerApiKey, "provider-secret");
	const broker = new CredentialBroker(store);

	const [first, second] = await Promise.all([
		broker.daemonCredentials({
			providerKind: "openai-compatible",
			databricksAuth: "pat",
		}),
		broker.daemonCredentials({
			providerKind: "openai-compatible",
			databricksAuth: "pat",
		}),
	]);

	assert.deepEqual(first, second);
	assert.equal(first.providerApiKey, "provider-secret");
	// Chats are saved without encryption: no key is handed over, and none is
	// made or stored.
	assert.equal(first.sessionEncryptionKey, undefined);
	assert.equal(
		store.gets.filter((key) => key === CredentialKey.sessionEncryptionKey)
			.length,
		1,
	);
	assert.equal(
		store.gets.filter((key) => key === CredentialKey.providerApiKey).length,
		1,
	);
	assert.deepEqual(store.stores, [CredentialKey.installationId]);
	broker.dispose();
});

test("locked or cancelled access is attempted once until explicit change", async () => {
	for (const [message, reason] of [
		["User interaction is not allowed", "locked"],
		["User canceled", "cancelled"],
	]) {
		const store = new FakeSecretStore();
		store.error = new Error(message);
		const broker = new CredentialBroker(store);
		await assert.rejects(
			broker.daemonCredentials({
				providerKind: "local",
				databricksAuth: "pat",
			}),
			(error) => error.reason === reason,
		);
		await assert.rejects(
			broker.daemonCredentials({
				providerKind: "local",
				databricksAuth: "pat",
			}),
			(error) => error.reason === reason,
		);
		// The history key and the installation id are each read once; the second
		// call reuses the remembered refusal.
		assert.equal(store.gets.length, 2);
		broker.dispose();
	}
});

test("a key made by an earlier version is handed over unchanged and never replaced", async () => {
	const store = new FakeSecretStore();
	const stored = Buffer.alloc(32, 3).toString("base64");
	store.values.set(CredentialKey.sessionEncryptionKey, stored);
	const options = { providerKind: "local", databricksAuth: "pat" };

	const first = new CredentialBroker(store);
	const firstCredentials = await first.daemonCredentials(options);
	first.dispose();
	const second = new CredentialBroker(store);
	const secondCredentials = await second.daemonCredentials(options);
	second.dispose();

	assert.equal(firstCredentials.sessionEncryptionKey, stored);
	assert.equal(secondCredentials.sessionEncryptionKey, stored);
	assert.deepEqual(store.stores, [CredentialKey.installationId]);
	assert.equal(store.values.get(CredentialKey.sessionEncryptionKey), stored);
});

test("a key that cannot be read does not stop the daemon starting, and is not replaced", async () => {
	const store = new FakeSecretStore();
	const realGet = store.get.bind(store);
	store.get = async (key) => {
		if (key === CredentialKey.sessionEncryptionKey)
			throw new Error("User interaction is not allowed");
		return realGet(key);
	};
	const broker = new CredentialBroker(store);
	const credentials = await broker.daemonCredentials({
		providerKind: "local",
		databricksAuth: "pat",
	});
	assert.equal(credentials.sessionEncryptionKey, undefined);
	assert.ok(credentials.installationId);
	assert.ok(!store.stores.includes(CredentialKey.sessionEncryptionKey));
	broker.dispose();
});

test("exports and imports an explicit validated recovery key", async () => {
	const emptyStore = new FakeSecretStore();
	const nothing = new CredentialBroker(emptyStore);
	await assert.rejects(
		nothing.exportSessionRecoveryKey(),
		/no history key to export/,
	);
	assert.ok(!emptyStore.stores.includes(CredentialKey.sessionEncryptionKey));
	nothing.dispose();

	const source = new FakeSecretStore();
	source.values.set(
		CredentialKey.sessionEncryptionKey,
		Buffer.alloc(32, 11).toString("base64"),
	);
	const first = new CredentialBroker(source);
	const exported = await first.exportSessionRecoveryKey();
	assert.equal(exported.format, "hitchquill-session-recovery-key");
	assert.equal(exported.version, 1);
	assert.match(exported.securityGuidance, /like a password/i);
	first.dispose();

	const target = new FakeSecretStore();
	const second = new CredentialBroker(target);
	await second.importSessionRecoveryKey(exported);
	const credentials = await second.daemonCredentials({
		providerKind: "local",
		databricksAuth: "pat",
	});
	assert.equal(credentials.sessionEncryptionKey, exported.key);
	assert.match(credentials.installationId, /^[a-f0-9-]{36}$/);
	assert.equal(
		target.values.get(CredentialKey.sessionEncryptionKey),
		exported.key,
	);
	await assert.rejects(
		second.importSessionRecoveryKey("not-a-key"),
		/Invalid HitchQuill recovery key/,
	);
	second.dispose();
});

test("credential access retries only after an explicit user action", async () => {
	const store = new FakeSecretStore();
	store.error = new Error("User interaction is not allowed");
	const broker = new CredentialBroker(store);
	await assert.rejects(
		broker.daemonCredentials({
			providerKind: "local",
			databricksAuth: "pat",
		}),
		(error) => error.reason === "locked",
	);
	store.error = undefined;
	await assert.rejects(
		broker.daemonCredentials({
			providerKind: "local",
			databricksAuth: "pat",
		}),
		(error) => error.reason === "locked",
	);
	broker.retryCredentialAccess();
	await assert.doesNotReject(
		broker.daemonCredentials({
			providerKind: "local",
			databricksAuth: "pat",
		}),
	);
	// History key, installation id, provider key, GitLab token and the HitchQuill
	// Artifacts token are all re-read exactly once after the explicit retry
	// (the initial locked read is the first two recorded accesses).
	assert.equal(store.gets.length, 7);
	broker.dispose();
});

test("the HitchQuill Artifacts token rides the bootstrap pipe from secure storage", async () => {
	const store = new FakeSecretStore();
	const broker = new CredentialBroker(store);
	assert.equal(
		CredentialKey.artifactServerToken,
		"hitchquill.artifacts.serverToken",
	);
	await broker.userSet(
		CredentialKey.artifactServerToken,
		"hitchquill-cli.sealed",
	);
	const credentials = await broker.daemonCredentials({
		providerKind: "local",
		databricksAuth: "pat",
	});
	assert.equal(credentials.artifactServerToken, "hitchquill-cli.sealed");
	await broker.userDelete(CredentialKey.artifactServerToken);
	const after = await broker.daemonCredentials({
		providerKind: "local",
		databricksAuth: "pat",
	});
	assert.equal("artifactServerToken" in after, false);
	broker.dispose();
});

test("a value read just before it is replaced is never handed out as zeroes", async () => {
	const store = new FakeSecretStore();
	const broker = new CredentialBroker(store);
	await broker.userSet(
		CredentialKey.artifactServerToken,
		"hitchquill-cli.sealed",
	);
	// The read starts, and the value is replaced before the reader resumes:
	// the old copy is wiped from memory, but what the reader gets must be the
	// value it asked for, not a string of NUL bytes (a blank "Bearer" header).
	const pending = broker.text(CredentialKey.artifactServerToken);
	broker.setNow(CredentialKey.artifactServerToken, undefined);
	const value = await pending;
	assert.equal(value, "hitchquill-cli.sealed");
	assert.equal(String(value).includes("\u0000"), false);
	broker.dispose();
});

test("a read in flight when access is retried still returns its value", async () => {
	const store = new FakeSecretStore();
	store.values.set(CredentialKey.artifactServerToken, "hitchquill-cli.sealed");
	const broker = new CredentialBroker(store);
	assert.equal(
		await broker.text(CredentialKey.artifactServerToken),
		"hitchquill-cli.sealed",
	);
	const pending = broker.text(CredentialKey.artifactServerToken);
	broker.retryCredentialAccess();
	assert.equal(await pending, "hitchquill-cli.sealed");
	broker.dispose();
});

test("explicit credential changes update cache without another read", async () => {
	const store = new FakeSecretStore();
	const broker = new CredentialBroker(store);
	await broker.userSet(CredentialKey.providerApiKey, "replacement");
	assert.equal(await broker.text(CredentialKey.providerApiKey), "replacement");
	assert.equal(store.gets.length, 0);
	assert.deepEqual(store.stores, [CredentialKey.providerApiKey]);
	await broker.userDelete(CredentialKey.providerApiKey);
	assert.equal(await broker.text(CredentialKey.providerApiKey), undefined);
	assert.equal(store.values.has(CredentialKey.providerApiKey), false);
	broker.dispose();
});

class FakeDaemon {
	configured = [];
	constructor(running = true) {
		this.running = running;
	}
	async configureArtifacts(params) {
		this.configured.push(params);
	}
	databricks = [];
	async setDatabricksRefreshToken(refreshToken) {
		this.databricks.push(refreshToken);
	}
}

const serverUrl = () => "https://artifacts.example.test";

test("every daemon client shares one broker per secret store", async () => {
	const store = new FakeSecretStore();
	const first = acquireSharedCredentials(store, serverUrl);
	const second = acquireSharedCredentials(store, serverUrl);
	assert.equal(first.broker, second.broker);
	assert.equal(first.hub, second.hub);
	first.release();
	first.release();
	// Still usable while another client holds it.
	assert.equal(
		await second.broker.text(CredentialKey.artifactServerToken),
		undefined,
	);
	second.release();
	const fresh = acquireSharedCredentials(store, serverUrl);
	assert.notEqual(fresh.broker, first.broker);
	fresh.release();
});

test("a sign-in on any daemon reaches the cache, storage and other daemons", async () => {
	const store = new FakeSecretStore();
	const { broker, hub, release } = acquireSharedCredentials(store, serverUrl);
	const primary = new FakeDaemon();
	const repo = new FakeDaemon();
	const stopped = new FakeDaemon(false);
	for (const daemon of [primary, repo, stopped]) hub.register(daemon);
	const seen = [];
	hub.onChanged((update) => seen.push(update.token));

	// The repo daemon's bootstrap read happened before sign-in.
	assert.equal(await broker.text(CredentialKey.artifactServerToken), undefined);
	await hub.credentialUpdated(repo, {
		serverUrl: serverUrl(),
		token: "hitchquill-cli.sealed",
	});
	assert.deepEqual(seen, ["hitchquill-cli.sealed"]);
	assert.deepEqual(primary.configured, [{ token: "hitchquill-cli.sealed" }]);
	assert.deepEqual(repo.configured, [], "the source already has it");
	assert.deepEqual(stopped.configured, [], "stopped daemons get it on ready");
	assert.equal(
		await broker.text(CredentialKey.artifactServerToken),
		"hitchquill-cli.sealed",
	);
	assert.equal(
		store.values.get(CredentialKey.artifactServerToken),
		"hitchquill-cli.sealed",
	);
	const credentials = await broker.daemonCredentials({
		providerKind: "local",
		databricksAuth: "pat",
	});
	assert.equal(credentials.artifactServerToken, "hitchquill-cli.sealed");
	release();
});

test("a pool daemon that finishes starting after sign-in gets the token", async () => {
	const store = new FakeSecretStore();
	const { hub, release } = acquireSharedCredentials(store, serverUrl);
	const primary = new FakeDaemon();
	const late = new FakeDaemon(false);
	hub.register(primary);
	hub.register(late);
	await hub.credentialUpdated(primary, {
		serverUrl: serverUrl(),
		token: "fresh-token",
	});
	assert.deepEqual(late.configured, []);
	late.running = true;
	await hub.targetReady(late);
	assert.deepEqual(late.configured, [
		{ serverUrl: serverUrl(), token: "fresh-token" },
	]);
	release();
});

test("a daemon that starts in a fresh window reads the stored token", async () => {
	const store = new FakeSecretStore();
	store.values.set(CredentialKey.artifactServerToken, "stored-token");
	const { hub, release } = acquireSharedCredentials(store, serverUrl);
	const daemon = new FakeDaemon();
	hub.register(daemon);
	await hub.targetReady(daemon);
	assert.deepEqual(daemon.configured, [
		{ serverUrl: serverUrl(), token: "stored-token" },
	]);
	release();
});

test("sign-out reaches every daemon and clears the stored token", async () => {
	const store = new FakeSecretStore();
	store.values.set(CredentialKey.artifactServerToken, "old-token");
	const { broker, hub, release } = acquireSharedCredentials(store, serverUrl);
	const primary = new FakeDaemon();
	const repo = new FakeDaemon();
	hub.register(primary);
	const unregister = hub.register(repo);
	await hub.signedOut();
	assert.deepEqual(primary.configured, [{ token: null }]);
	assert.deepEqual(repo.configured, [{ token: null }]);
	assert.equal(store.values.has(CredentialKey.artifactServerToken), false);
	assert.equal(await broker.text(CredentialKey.artifactServerToken), undefined);
	// A daemon readied after sign-out is told explicitly.
	const late = new FakeDaemon();
	hub.register(late);
	await hub.targetReady(late);
	assert.deepEqual(late.configured, [{ serverUrl: serverUrl(), token: null }]);
	unregister();
	await hub.credentialUpdated(primary, { serverUrl: serverUrl(), token: "x" });
	assert.equal(repo.configured.length, 1, "unregistered daemons are skipped");
	release();
});

test("an update during a ready daemon's storage read wins over the stale value", async () => {
	const store = new FakeSecretStore();
	store.values.set(CredentialKey.artifactServerToken, "stale");
	let releaseRead;
	const gate = new Promise((resolve) => {
		releaseRead = resolve;
	});
	const get = store.get.bind(store);
	store.get = async (key) => {
		await gate;
		return get(key);
	};
	const { hub, release } = acquireSharedCredentials(store, serverUrl);
	const daemon = new FakeDaemon();
	hub.register(daemon);
	const ready = hub.targetReady(daemon);
	const updated = hub.credentialUpdated(undefined, {
		serverUrl: serverUrl(),
		token: "newest",
	});
	releaseRead();
	await Promise.all([ready, updated]);
	assert.deepEqual(daemon.configured.at(-1), {
		serverUrl: serverUrl(),
		token: "newest",
	});
	release();
});

test("a rotated Databricks sign-in is stored and handed to every other daemon", async () => {
	// Databricks revokes the old refresh token on rotation; a repo daemon still
	// holding it failed every rate lookup as "sign-in expired".
	const store = new FakeSecretStore();
	const { broker, hub, release } = acquireSharedCredentials(store, serverUrl);
	const primary = new FakeDaemon();
	const repo = new FakeDaemon();
	const stopped = new FakeDaemon(false);
	for (const daemon of [primary, repo, stopped]) hub.register(daemon);
	await hub.databricksRefreshTokenRotated(repo, "refresh-2");
	assert.deepEqual(primary.databricks, ["refresh-2"]);
	assert.deepEqual(repo.databricks, [], "the source already has it");
	assert.deepEqual(stopped.databricks, [], "a restart reads it from storage");
	assert.equal(
		await broker.text(CredentialKey.databricksOAuthRefreshToken),
		"refresh-2",
	);
	release();
});

test("two windows starting together never make a key", async () => {
	// Each window has its own broker over the same secure storage. Chats are
	// saved without encryption, so there is nothing for them to race over.
	const store = new FakeSecretStore();
	const windows = [new CredentialBroker(store), new CredentialBroker(store)];
	const options = { providerKind: "local", databricksAuth: "pat" };
	const [a, b] = await Promise.all(
		windows.map((broker) => broker.daemonCredentials(options)),
	);
	assert.equal(a.sessionEncryptionKey, undefined);
	assert.equal(b.sessionEncryptionKey, undefined);
	assert.equal(store.values.get(CredentialKey.sessionEncryptionKey), undefined);
});

test("a sign-in saved by another window reaches this window's daemons", async () => {
	// Secure storage is shared by every window; each window's cache and
	// daemons used to keep the old value until restarted.
	const listeners = new Set();
	const store = new FakeSecretStore();
	store.onDidChange = (listener) => {
		listeners.add(listener);
		return { dispose: () => listeners.delete(listener) };
	};
	const otherWindowStores = async (key, value) => {
		store.values.set(key, value);
		for (const listener of listeners) listener({ key });
		await new Promise((resolve) => setTimeout(resolve, 0));
	};
	store.values.set(CredentialKey.databricksOAuthRefreshToken, "refresh-1");
	const { broker, hub, release } = acquireSharedCredentials(store, serverUrl);
	const daemon = new FakeDaemon();
	hub.register(daemon);
	assert.equal(
		await broker.text(CredentialKey.databricksOAuthRefreshToken),
		"refresh-1",
	);

	await otherWindowStores(
		CredentialKey.databricksOAuthRefreshToken,
		"refresh-2",
	);
	assert.deepEqual(daemon.databricks, ["refresh-2"]);
	assert.equal(
		await broker.text(CredentialKey.databricksOAuthRefreshToken),
		"refresh-2",
		"a daemon started later is bootstrapped with the new one",
	);

	await otherWindowStores(CredentialKey.artifactServerToken, "artifact-2");
	assert.deepEqual(daemon.configured, [{ token: "artifact-2" }]);

	// Unrelated secrets (MCP tokens etc.) are ignored.
	await otherWindowStores("hitchquill.mcp.token.jira", "x");
	assert.equal(daemon.configured.length, 1);
	release();
	assert.equal(listeners.size, 0);
});

test("the installation id is kept in app storage, so the keychain is not asked for it", async () => {
	const store = new FakeSecretStore();
	const plain = new Map();
	const memento = {
		get: (key) => plain.get(key),
		update: async (key, value) => void plain.set(key, value),
	};
	const first = new CredentialBroker(store, memento);
	const credentials = await first.daemonCredentials({
		providerKind: "openai-compatible",
		databricksAuth: "pat",
	});
	assert.match(credentials.installationId, /^[a-f0-9-]{36}$/);
	// Nothing was written to the keychain for it...
	assert.deepEqual(store.stores, []);
	// ...and the same id comes back on the next start.
	const second = new CredentialBroker(store, memento);
	const again = await second.daemonCredentials({
		providerKind: "openai-compatible",
		databricksAuth: "pat",
	});
	assert.equal(again.installationId, credentials.installationId);
	assert.deepEqual(store.stores, []);
});
