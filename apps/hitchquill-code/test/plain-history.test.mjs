import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const read = (relative) => readFile(path.join(root, relative), "utf8");

test("the daemon saves chat history as plain JSON in production", async () => {
	const index = await read("apps/agent-daemon/src/index.ts");
	assert.match(index, /encryptWrites: false,/);
	// The key, when one exists, is still handed over so old history can open.
	assert.match(
		index,
		/bootstrap\?\.sessionEncryptionKey\s*\?\?\s*env\.HITCHQUILL_SESSION_ENCRYPTION_KEY/,
	);
});

test("every store the daemon creates is told to write plain JSON", async () => {
	const server = await read("apps/agent-daemon/src/server.ts");
	const supervisor = await read("apps/agent-daemon/src/supervisor.ts");
	// Session store, run store and task scheduler in the server, and the
	// store the supervisor opens first.
	assert.equal(
		server.match(/encryptWrites: options\.sessionStore\?\.encryptWrites/g)
			?.length,
		3,
	);
	assert.match(
		supervisor,
		/encryptWrites: options\.sessionStore\?\.encryptWrites/,
	);
	// Without a key, plain storage still lets tasks persist.
	assert.match(
		server,
		/schedulerEncryptionKey \|\| options\.sessionStore\?\.encryptWrites === false/,
	);
});

test("the editor never makes a history key", async () => {
	const broker = await read(
		"apps/hitchquill-code/extension/src/credentialBroker.ts",
	);
	assert.doesNotMatch(broker, /randomBytes\(32\)/);
	assert.doesNotMatch(broker, /createSessionKey/);
	assert.doesNotMatch(broker, /loadOrCreateSessionKey/);
	// Only the installation id may be made; the session key is only read.
	assert.match(broker, /existingSessionKey\(\)/);
	assert.equal(
		(broker.match(/store\.store\(CredentialKey\.sessionEncryptionKey/g) ?? [])
			.length,
		1,
		"only importing a recovery key may store a session key",
	);
});

test("the editor no longer deletes a secret because one read failed", async () => {
	const source = await read(
		"vendor/code-oss/src/vs/platform/secrets/common/secrets.ts",
	);
	// The implementation (the interface above it declares `get` without a body).
	const start = source.indexOf(
		"get(key: string): Promise<string | undefined> {",
	);
	assert.ok(start > 0, "get implementation found");
	const get = source.slice(
		start,
		source.indexOf("set(key: string, value: string): Promise<void>", start),
	);
	assert.match(get, /catch \(e\)/);
	assert.match(get, /this\._logService\.error\(e\)/);
	assert.doesNotMatch(get, /this\.delete\(/);
	assert.match(get, /return undefined/);
});
