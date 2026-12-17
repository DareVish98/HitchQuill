import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStoreEncryptionError } from "@hitchquill/core";
import { describe, expect, it } from "vitest";
import type { AgentProvider } from "../src/provider.js";
import { SessionStoreRecoveryError } from "../src/session-store.js";
import {
	assertNoLiveDaemonSocket,
	checkProviderAvailability,
	classifyHistoryKeyError,
	createDaemonRegistry,
} from "../src/supervisor.js";

describe("daemon supervisor readiness", () => {
	it("never replaces a socket owned by another live daemon", async () => {
		if (process.platform === "win32") return;
		const root = await mkdtemp(join(tmpdir(), "hitchquill-live-socket-"));
		const endpoint = join(root, "daemon.sock");
		await expect(assertNoLiveDaemonSocket(endpoint)).resolves.toBeUndefined();
		const server = createServer((socket) => socket.end());
		await new Promise<void>((resolveReady, reject) => {
			server.once("error", reject);
			server.listen(endpoint, resolveReady);
		});
		try {
			await expect(assertNoLiveDaemonSocket(endpoint)).rejects.toThrow(
				"already owns this workspace socket",
			);
		} finally {
			await new Promise<void>((resolveClosed) =>
				server.close(() => resolveClosed()),
			);
		}
	});

	it("creates a non-ready registry in the spawning phase", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-readiness-registry-"),
		);
		const path = join(root, "daemon.json");
		const registry = await createDaemonRegistry(
			path,
			root,
			join(root, "daemon.sock"),
		);
		expect(registry).toMatchObject({
			phase: "spawning",
			state: "starting",
			ready: false,
		});
		expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject(registry);
	});

	it("does not claim a provider check for a configuration object", async () => {
		expect(
			await checkProviderAvailability({
				kind: "local",
				id: "local",
				server: "ollama",
				baseUrl: "http://127.0.0.1:11434/v1",
				auth: { type: "none" },
			}),
		).toBeUndefined();
	});

	it("reports real provider probes as available or unavailable", async () => {
		const provider = (
			listModels: AgentProvider["listModels"],
		): AgentProvider => ({
			listModels,
			async *complete() {
				yield* [];
				return undefined;
			},
		});
		expect(
			await checkProviderAvailability(
				provider(async () => [{ id: "available", ownedBy: "test" }]),
			),
		).toBe(true);
		expect(
			await checkProviderAvailability(
				provider(async () => {
					throw new Error("offline");
				}),
			),
		).toBe(false);
	});
});

describe("run history whose key is gone", () => {
	it("gets the same recovery menu as the chat files", () => {
		const missing = classifyHistoryKeyError(
			new RunStoreEncryptionError("RUN_STORE_KEY_MISSING", "no key"),
		);
		expect(missing).toBeInstanceOf(SessionStoreRecoveryError);
		expect(missing).toMatchObject({
			code: "SESSION_STORE_KEY_MISSING",
			recoveryActions: expect.arrayContaining([
				"import-recovery-key",
				"archive-unreadable-store",
				"create-new-store",
			]),
		});
		// The code leads the message, which is how the editor recognises it.
		expect((missing as Error).message).toMatch(/^SESSION_STORE_KEY_MISSING:/);

		const mismatch = classifyHistoryKeyError(
			new RunStoreEncryptionError("RUN_STORE_KEY_MISMATCH", "other key"),
		);
		expect(mismatch).toMatchObject({ code: "SESSION_STORE_KEY_MISMATCH" });
	});

	it("leaves every other failure as it was", () => {
		const invalid = new RunStoreEncryptionError(
			"RUN_STORE_CONTENT_INVALID",
			"bad row",
		);
		expect(classifyHistoryKeyError(invalid)).toBe(invalid);
		const other = new Error("disk full");
		expect(classifyHistoryKeyError(other)).toBe(other);
	});
});
