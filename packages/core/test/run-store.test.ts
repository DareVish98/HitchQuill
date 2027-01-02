import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunIdentity, RunLifecycleEvent } from "@hitchquill/protocol";
import { describe, expect, it, vi } from "vitest";
import {
	RunStore,
	RunStoreConflictError,
	RunStoreEncryptionError,
	RunStoreGapError,
	reduceRunProjection,
} from "../src/run-store.js";

const identity: RunIdentity = {
	projectId: "project",
	threadId: "thread",
	runId: "run",
	kind: "primary",
	legacySessionId: "thread",
};

describe("RunStore", () => {
	it("deduplicates commands, enforces expected cursors, and pushes committed events", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const store = new RunStore(join(root, "runs.sqlite"));
		expect((await stat(join(root, "runs.sqlite"))).mode & 0o777).toBe(0o600);
		expect(store.getMetadata("legacy-import")).toBeUndefined();
		store.setMetadata("legacy-import", "started");
		expect(store.getMetadata("legacy-import")).toBe("started");
		const listener = vi.fn();
		store.subscribe(listener);
		const first = store.append("start", [
			{ kind: "run.queued", identity },
			{ kind: "run.started", identity },
		]);
		const duplicate = store.append("start", [
			{ kind: "run.failed", identity, payload: { error: "ignored" } },
		]);
		expect(duplicate.duplicate).toBe(true);
		expect(duplicate.events.map((event) => event.id)).toEqual(
			first.events.map((event) => event.id),
		);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(store.hasCommandPrefix("sta")).toBe(true);
		expect(store.hasCommandPrefix("missing")).toBe(false);
		expect(() =>
			store.append("stale", [{ kind: "run.output", identity }], {
				expectedSequence: 1,
			}),
		).toThrow(RunStoreConflictError);
		expect(store.get("run")).toMatchObject({ status: "running", cursor: 2 });
		expect(store.verify("run")).toEqual({ valid: true, sequence: 2 });
		store.close();
	});

	it("pages a run's agent events the same from any cursor", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const store = new RunStore(path);
		store.append("start", [{ kind: "run.started", identity }]);
		const expected: string[] = [];
		for (let index = 0; index < 60; index++) {
			expected.push(`piece ${index}`);
			store.append(`piece-${index}`, [
				{
					kind: "run.output",
					identity,
					payload: { agentEvent: { type: "text", text: `piece ${index}` } },
				},
			]);
			// Rows that are no agent event must not shift the numbering.
			if (index % 7 === 0)
				store.append(`child-${index}`, [
					{
						kind: "run.child-linked",
						identity,
						payload: { childRunId: `child-${index}` },
					},
				]);
		}
		const check = (reader: RunStore, cursor: number, limit: number) => {
			const page = reader.readAgentEvents("run", cursor, limit, 50);
			const start = Math.max(cursor, 10);
			expect(page.truncatedBefore).toBe(10);
			expect(
				page.events.map(({ sequence, event }) => [
					sequence,
					(event as { text: string }).text,
				]),
			).toEqual(
				expected
					.slice(start, start + limit)
					.map((text, offset) => [start + offset, text]),
			);
			expect(page.nextCursor).toBe(start + page.events.length);
		};
		for (const cursor of [0, 30, 55, 12, 59, 60, 61, 10, 45, 11])
			for (const limit of [1, 7, 100]) check(store, cursor, limit);
		// Each from a store that remembers nothing.
		for (const cursor of [0, 30, 55, 60]) {
			const fresh = new RunStore(path);
			check(fresh, cursor, 7);
			fresh.close();
		}
		store.close();
	});

	it("sees what another connection wrote to the same run", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const one = new RunStore(path);
		const two = new RunStore(path);
		const say = (store: RunStore, text: string) =>
			store.append(text, [
				{
					kind: "run.output",
					identity,
					payload: { agentEvent: { type: "text", text } },
				},
			]);
		one.append("start", [{ kind: "run.started", identity }]);
		say(one, "a");
		say(two, "b");
		say(one, "c");
		say(two, "d");
		expect(one.get("run")).toMatchObject({ cursor: 5, outputEventCount: 4 });
		expect(
			one
				.readAgentEvents("run")
				.events.map(({ event }) => (event as { text: string }).text),
		).toEqual(["a", "b", "c", "d"]);
		expect(one.verify("run")).toEqual({ valid: true, sequence: 5 });
		// What a caller does with its copy never reaches the store's own.
		const copy = one.get("run");
		if (copy) copy.status = "failed";
		expect(one.get("run")?.status).toBe("running");
		one.close();
		two.close();
	});

	it("projects waiting, recovery, children, artifacts, terminal states and restart replay", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const key = Buffer.alloc(32, 7);
		const store = new RunStore(path, { encryptionKey: key });
		store.append("queued", [{ kind: "run.queued", identity }]);
		store.append("running", [{ kind: "run.started", identity }]);
		store.append("waiting", [{ kind: "run.waiting", identity }]);
		store.append("resume", [{ kind: "run.started", identity }]);
		store.append("recover", [
			{
				kind: "run.recovering",
				identity,
				payload: { reason: "daemon restart" },
			},
		]);
		store.append("recovered", [{ kind: "run.started", identity }]);
		store.append("child", [
			{
				kind: "run.child-linked",
				identity,
				payload: { childRunId: "child" },
			},
		]);
		store.append("artifact", [
			{
				kind: "run.artifact-attached",
				identity,
				payload: {
					artifact: {
						id: "test-output",
						kind: "test",
						uri: "hitchquill://tests/1",
						label: "unit tests",
						createdAt: new Date().toISOString(),
					},
				},
			},
		]);
		store.append("done", [{ kind: "run.completed", identity }]);
		const snapshot = store.snapshot("run");
		expect(snapshot).toMatchObject({
			status: "completed",
			childRunIds: ["child"],
			artifacts: [{ id: "test-output" }],
		});
		store.close();

		const bytes = await readFile(path);
		expect(bytes.includes(Buffer.from("hitchquill://tests/1"))).toBe(false);
		const restarted = new RunStore(path, { encryptionKey: key });
		expect(restarted.replay("run")).toEqual(snapshot);
		expect(restarted.integrityCheck()).toEqual({ valid: true, detail: "ok" });
		restarted.close();
		expect(
			() => new RunStore(path, { encryptionKey: Buffer.alloc(32, 8) }),
		).toThrow(RunStoreEncryptionError);
	});

	it("restores a tail-bounded legacy run whose first retained event is waiting", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const store = new RunStore(join(root, "runs.sqlite"));
		store.append("legacy-approval", [{ kind: "run.waiting", identity }]);
		expect(store.get("run")).toMatchObject({ status: "waiting", cursor: 1 });
		store.close();
	});

	it("detects gaps, tampering, duplicates and out-of-order reducer input", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const store = new RunStore(path);
		const { events } = store.append("initial", [
			{ kind: "run.queued", identity },
			{ kind: "run.started", identity },
			{ kind: "run.output", identity },
		]);
		let projection = reduceRunProjection(
			undefined,
			events[0] as RunLifecycleEvent,
		);
		expect(
			reduceRunProjection(projection, events[0] as RunLifecycleEvent),
		).toEqual(projection);
		expect(() =>
			reduceRunProjection(projection, events[2] as RunLifecycleEvent),
		).toThrow(RunStoreGapError);
		projection = reduceRunProjection(
			projection,
			events[1] as RunLifecycleEvent,
		);
		expect(() =>
			reduceRunProjection(projection, events[0] as RunLifecycleEvent),
		).toThrow(RunStoreConflictError);
		store.close();

		const database = new DatabaseSync(path);
		database.exec(
			"DELETE FROM run_events WHERE run_id = 'run' AND sequence = 2",
		);
		database.close();
		const corrupted = new RunStore(path);
		expect(corrupted.read("run", 1).gap).toEqual({ expected: 2, actual: 3 });
		expect(corrupted.verify("run")).toEqual({ valid: false, sequence: 1 });
		expect(() => corrupted.replay("run")).toThrow(RunStoreGapError);
		corrupted.close();
	});

	it("atomically encrypts plaintext rows and clears legacy FTS content", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const plaintext = new RunStore(path);
		plaintext.append("artifact", [
			{
				kind: "run.artifact-attached",
				identity,
				payload: {
					artifact: {
						id: "sensitive",
						kind: "report",
						uri: "file:///private/roadmap.md",
						label: "private roadmap",
						createdAt: "2026-09-22T12:00:00.000Z",
					},
				},
			},
		]);
		plaintext.close();
		const before = new DatabaseSync(path);
		expect(
			(
				before.prepare("SELECT COUNT(*) AS count FROM run_search").get() as {
					count: number;
				}
			).count,
		).toBe(1);
		before.close();

		const encrypted = new RunStore(path, {
			encryptionKey: Buffer.alloc(32, 9),
		});
		expect(encrypted.get("run")?.artifacts[0]?.id).toBe("sensitive");
		encrypted.close();
		const after = new DatabaseSync(path);
		expect(
			(
				after.prepare("SELECT COUNT(*) AS count FROM run_search").get() as {
					count: number;
				}
			).count,
		).toBe(0);
		const content = (
			after.prepare("SELECT payload FROM run_events LIMIT 1").get() as {
				payload: string;
			}
		).payload;
		expect(content.startsWith("enc1:")).toBe(true);
		after.close();
	});

	it("migrates a v1 database to snapshot and FTS indexes", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const database = new DatabaseSync(path);
		database.exec(`
			CREATE TABLE run_store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE run_events (
				id TEXT PRIMARY KEY, run_id TEXT NOT NULL, sequence INTEGER NOT NULL,
				command_id TEXT NOT NULL, kind TEXT NOT NULL, project_id TEXT NOT NULL,
				thread_id TEXT NOT NULL, run_kind TEXT NOT NULL, parent_run_id TEXT,
				task_id TEXT, legacy_session_id TEXT, recorded_at TEXT NOT NULL,
				payload TEXT NOT NULL, previous_hash TEXT NOT NULL, hash TEXT NOT NULL,
				UNIQUE(run_id, sequence)
			);
			CREATE TABLE run_commands (
				run_id TEXT NOT NULL, command_id TEXT NOT NULL, event_ids TEXT NOT NULL,
				PRIMARY KEY(run_id, command_id)
			);
			CREATE TABLE run_index (
				run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT NOT NULL,
				run_kind TEXT NOT NULL, parent_run_id TEXT, task_id TEXT, status TEXT NOT NULL,
				created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT,
				sequence INTEGER NOT NULL, projection TEXT NOT NULL
			);
			PRAGMA user_version = 1;
		`);
		database.close();
		const store = new RunStore(path);
		expect(store.schemaVersion).toBe(2);
		store.append("start", [{ kind: "run.queued", identity }]);
		expect(store.snapshot("run").status).toBe("queued");
		store.close();
	});

	it.each(["failed", "cancelled"] as const)(
		"persists the %s terminal lifecycle",
		async (terminal) => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
			const runIdentity = { ...identity, runId: terminal };
			const store = new RunStore(join(root, `${terminal}.sqlite`));
			store.append("start", [{ kind: "run.started", identity: runIdentity }]);
			store.append("terminal", [
				{
					kind: terminal === "failed" ? "run.failed" : "run.cancelled",
					identity: runIdentity,
					payload: terminal === "failed" ? { error: "boom" } : {},
				},
			]);
			expect(store.get(terminal)).toMatchObject({ status: terminal });
			store.close();
		},
	);
});

describe("RunStore without encryption", () => {
	const key = Buffer.alloc(32, 11);

	async function until(check: () => boolean): Promise<void> {
		for (let attempt = 0; attempt < 400; attempt++) {
			if (check()) return;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error("timed out waiting for the run store");
	}

	const rawPayloads = (path: string) => {
		const database = new DatabaseSync(path);
		try {
			return (
				database.prepare("SELECT payload FROM run_events").all() as Array<{
					payload: string;
				}>
			).map((row) => row.payload);
		} finally {
			database.close();
		}
	};
	const keyRecorded = (path: string) => {
		const database = new DatabaseSync(path);
		try {
			return Boolean(
				database
					.prepare(
						"SELECT value FROM run_store_meta WHERE key = 'content_key_id'",
					)
					.get(),
			);
		} finally {
			database.close();
		}
	};

	async function legacyStore(events: number) {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const store = new RunStore(path, { encryptionKey: key });
		store.append("start", [{ kind: "run.started", identity }]);
		for (let index = 0; index < events; index++)
			store.append(`out-${index}`, [
				{ kind: "run.output", identity, payload: { n: index } },
			]);
		store.close();
		return path;
	}

	it("writes plain JSON even when a key is given", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const store = new RunStore(path, {
			encryptionKey: key,
			encryptWrites: false,
		});
		store.append("start", [
			{ kind: "run.failed", identity, payload: { error: "visible" } },
		]);
		expect(store.get("run")).toMatchObject({ status: "failed" });
		store.close();
		const payloads = rawPayloads(path);
		expect(payloads.length).toBeGreaterThan(0);
		for (const payload of payloads) {
			expect(payload.startsWith("enc1:")).toBe(false);
			expect(payload).toContain("visible");
		}
		expect(keyRecorded(path)).toBe(false);
	});

	it("opens and writes with no key at all", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const store = new RunStore(path, { encryptWrites: false });
		store.append("start", [{ kind: "run.started", identity }]);
		store.close();
		const again = new RunStore(path, { encryptWrites: false });
		expect(again.get("run")).toMatchObject({ status: "running" });
		again.close();
	});

	it("reads what an earlier version encrypted, and rewrites it as plain JSON", async () => {
		const path = await legacyStore(1_200);
		const before = new RunStore(path, { encryptionKey: key });
		const expected = before.get("run");
		before.close();
		expect(expected?.cursor).toBe(1_201);
		const store = new RunStore(path, {
			encryptionKey: key,
			encryptWrites: false,
		});
		// Readable at once, whatever the rewrite has reached.
		expect(store.get("run")).toEqual(expected);
		await until(() => !keyRecorded(path));
		store.close();
		const payloads = rawPayloads(path);
		expect(payloads.length).toBe(1_201);
		expect(payloads.some((payload) => payload.startsWith("enc1:"))).toBe(false);

		// With nothing encrypted left the store no longer needs the key, and
		// shows the same run.
		const keyless = new RunStore(path, { encryptWrites: false });
		expect(keyless.get("run")).toEqual(expected);
		keyless.close();
	});

	it("keeps a wrong key out: it neither opens nor rewrites an encrypted store", async () => {
		const path = await legacyStore(3);
		expect(
			() =>
				new RunStore(path, {
					encryptionKey: Buffer.alloc(32, 12),
					encryptWrites: false,
				}),
		).toThrow(RunStoreEncryptionError);
		expect(
			rawPayloads(path).every((payload) => payload.startsWith("enc1:")),
		).toBe(true);
	});

	it("still refuses an encrypted store when no key is available", async () => {
		const path = await legacyStore(2);
		expect(() => new RunStore(path, { encryptWrites: false })).toThrow(
			RunStoreEncryptionError,
		);
	});

	it("indexes artifacts for search once it is plain", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-run-store-"));
		const path = join(root, "runs.sqlite");
		const store = new RunStore(path, {
			encryptionKey: key,
			encryptWrites: false,
		});
		store.append("art", [
			{
				kind: "run.artifact-attached",
				identity,
				payload: {
					artifact: {
						id: "report",
						kind: "report",
						uri: "file:///tmp/report.md",
						label: "quarterly report",
						createdAt: new Date().toISOString(),
					},
				},
			},
		]);
		store.close();
		const database = new DatabaseSync(path);
		const count = (
			database.prepare("SELECT COUNT(*) AS count FROM run_search").get() as {
				count: number;
			}
		).count;
		database.close();
		expect(count).toBe(1);
	});
});
