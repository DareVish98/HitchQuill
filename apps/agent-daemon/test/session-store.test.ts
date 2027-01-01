import { createHash } from "node:crypto";
import {
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	estimateTokens,
	SESSION_STORE_VERSION,
	SessionStore,
	UnreadableSessionError,
} from "../src/session-store.js";

async function temporaryStore(prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const path = join(root, "sessions.json");
	return { root, path, store: new SessionStore(path) };
}

describe("durable session store", () => {
	it("persists a chat work location and does not inherit it on fork", async () => {
		const { path, store } = await temporaryStore(
			"hitchquill-work-location-store-",
		);
		await store.create({ id: "parent" });
		const location = {
			mode: "new" as const,
			path: "/tmp/worktree-a",
			branch: "hitchquill/worktree-a",
			baseRef: "HEAD",
			baseCommit: "abcdef",
			nameSource: "auto" as const,
		};
		await store.setWorkLocation("parent", location);
		expect((await new SessionStore(path).get("parent"))?.workLocation).toEqual(
			location,
		);
		const fork = await store.fork("parent", { id: "child" });
		expect(fork.workLocation).toBeUndefined();
	});
	it("imports an exported chat as a new chat with nothing of where it ran", async () => {
		const from = await temporaryStore("hitchquill-import-from-");
		await from.store.beginRun("moving", "run-1", "Fix the tests");
		await from.store.updateRun("moving", "run-1", "completed");
		await from.store.setWorkLocation("moving", {
			mode: "new" as const,
			path: "/tmp/worktree-b",
			branch: "hitchquill/worktree-b",
			baseRef: "HEAD",
			baseCommit: "abcdef",
			nameSource: "auto" as const,
		});
		const exported = JSON.parse(await from.store.export("moving", "json"));
		const to = await temporaryStore("hitchquill-import-to-");
		const imported = await to.store.importSession(exported);
		expect(imported.id).not.toBe("moving");
		expect(imported.workLocation).toBeUndefined();
		expect(imported.runs).toEqual([]);
		expect(imported.steeringQueue).toEqual([]);
		expect(imported.rootSessionId).toBe(imported.id);
		expect(imported.messages.map((message) => message.content)).toContain(
			"Fix the tests",
		);
		expect((await to.store.get(imported.id))?.title).toBe(imported.title);
		await expect(to.store.importSession({ title: "x" })).rejects.toThrow(
			"not an exported chat",
		);
	});
	it("brings another place's newer copy into the same chat, keeping where it runs", async () => {
		const here = await temporaryStore("hitchquill-sync-here-");
		await here.store.beginRun("kept", "run-1", "Write down the plan");
		await here.store.updateRun("kept", "run-1", "completed");
		const location = {
			mode: "new" as const,
			path: "/tmp/worktree-k",
			branch: "hitchquill/worktree-k",
			baseRef: "HEAD",
			baseCommit: "abcdef",
			nameSource: "auto" as const,
		};
		await here.store.setWorkLocation("kept", location);
		// The cloud's copy: the same chat with a turn taken in the browser.
		const there = await temporaryStore("hitchquill-sync-there-");
		const linked = await there.store.importSession(
			JSON.parse(await here.store.export("kept", "json", false)),
		);
		await there.store.beginRun(linked.id, "run-2", "From the browser");
		await there.store.updateRun(linked.id, "run-2", "running");
		const copy = JSON.parse(await there.store.export(linked.id, "json", false));
		const synced = await here.store.syncSession("kept", copy);
		expect(synced.id).toBe("kept");
		// It keeps the copy's times, so lists sort as where it was last used.
		expect(synced.updatedAt).toBe(copy.updatedAt);
		expect(synced.workLocation).toEqual(location);
		expect(synced.messages.map((message) => message.content)).toEqual(
			expect.arrayContaining(["Write down the plan", "From the browser"]),
		);
		// Nothing in a copy is still running here.
		expect(synced.runs.find((run) => run.id === "run-2")?.status).toBe(
			"interrupted",
		);
		expect((await here.store.get("kept"))?.messages).toHaveLength(
			synced.messages.length,
		);
		await expect(
			here.store.syncSession("kept", { title: "x" }),
		).rejects.toThrow("not an exported chat");
		await expect(here.store.syncSession("gone", copy)).rejects.toThrow();
		// Asked to, it makes another place's chat here under the same id.
		const made = await there.store.syncSession("kept", copy, { create: true });
		expect(made.id).toBe("kept");
		expect(made.updatedAt).toBe(copy.updatedAt);
		expect(made.workLocation).toBeUndefined();
		expect(made.messages.map((message) => message.content)).toContain(
			"From the browser",
		);
		expect((await there.store.get("kept"))?.rootSessionId).toBe(
			copy.rootSessionId,
		);
	});

	it("lists encrypted session summaries without loading transcripts", async () => {
		const { root, path } = await temporaryStore(
			"hitchquill-session-summaries-",
		);
		const store = new SessionStore(path, { encryptionKey: "summary-test-key" });
		await store.beginRun("first", "run-1", "First prompt");
		await store.beginRun("second", "run-2", "Second prompt");
		await store.updateRun("second", "run-2", "completed");
		const summaries = await new SessionStore(path, {
			encryptionKey: "summary-test-key",
		}).listSummaries();
		expect(
			summaries
				.map(({ id, isRunning }) => ({ id, isRunning }))
				.sort((a, b) => a.id.localeCompare(b.id)),
		).toEqual([
			{ id: "first", isRunning: true },
			{ id: "second", isRunning: false },
		]);
		// A damaged transcript cannot prevent the Agents sidebar from listing
		// healthy manifest entries; history loading reports that separately.
		await writeFile(join(root, "sessions", "first.json"), "invalid transcript");
		expect(await store.listSummaries()).toHaveLength(2);
	});

	it("lists when something last happened, apart from other writes", async () => {
		// Opening or renaming a chat writes it; only a message or a run
		// starting or ending is activity (an archived chat stays archived).
		const { store } = await temporaryStore("hitchquill-summary-activity-");
		await store.beginRun("chat", "run-1", "Hello");
		await store.updateRun("chat", "run-1", "completed");
		const before = (await store.listSummaries())[0];
		expect(before?.activityAt).toBeTruthy();
		await new Promise((resolve) => setTimeout(resolve, 5));
		await store.rename("chat", "Renamed");
		const after = (await store.listSummaries())[0];
		expect(after?.updatedAt > (before?.updatedAt ?? "")).toBe(true);
		expect(after?.activityAt).toBe(before?.activityAt);
	});

	it("lists each chat's parent in the lightweight list", async () => {
		// The sidebar loads only the newest chats in full; an older fork or
		// orchestration step is filed under its parent from this list.
		const { store } = await temporaryStore("hitchquill-summary-parents-");
		await store.create({ id: "parent", title: "Parent" });
		await store.create({
			id: "fork",
			title: "Fork",
			parentSessionId: "parent",
		});
		const byId = new Map(
			(await store.listSummaries()).map((entry) => [entry.id, entry]),
		);
		expect(byId.get("fork")?.parentSessionId).toBe("parent");
		expect(byId.get("parent")?.parentSessionId).toBeUndefined();
	});

	it("persists provider-reported run usage for the sidebar", async () => {
		const { path, store } = await temporaryStore("hitchquill-run-usage-");
		await store.beginRun("usage-session", "usage-run", "test usage");
		await store.recordRunUsage("usage-session", "usage-run", {
			inputTokens: 6_000_000,
			outputTokens: 30_000,
			cachedInputTokens: 5_000_000,
			modelCalls: 113,
		});
		await store.updateRun("usage-session", "usage-run", "completed");
		const reopened = new SessionStore(path);
		const session = await reopened.get("usage-session");
		expect(session?.runs[0]?.usage).toEqual({
			inputTokens: 6_000_000,
			outputTokens: 30_000,
			cachedInputTokens: 5_000_000,
			modelCalls: 113,
		});
	});

	it("records which model ran each turn, without touching older runs", async () => {
		const { path, store } = await temporaryStore("hitchquill-run-model-");
		await store.beginRun("model-session", "legacy-run", "before models");
		await store.beginRun("model-session", "chosen-run", "explicit", {
			model: "claude-opus-5-5",
		});
		await store.beginRun("model-session", "auto-run", "auto pick");
		await store.recordRunModel("model-session", "auto-run", "gpt-5_5-sol");
		await expect(
			store.recordRunModel("model-session", "missing-run", "x"),
		).rejects.toThrow(/unknown run/);
		await expect(
			store.recordRunModel("no-such-session", "run", "x"),
		).rejects.toThrow(/unknown run/);
		const session = await new SessionStore(path).get("model-session");
		expect(session?.runs.map((run) => [run.id, run.model])).toEqual([
			["legacy-run", undefined],
			["chosen-run", "claude-opus-5-5"],
			["auto-run", "gpt-5_5-sol"],
		]);
		expect(await store.get("no-such-session")).toBeUndefined();
	});

	it("includes subagent calls once, including when the child finishes after the parent", async () => {
		const { path, store } = await temporaryStore("hitchquill-child-usage-");
		await store.beginRun("usage-session", "parent-run", "Investigate issue");
		await store.recordRunUsage("usage-session", "parent-run", {
			inputTokens: 100,
			outputTokens: 10,
			modelCalls: 1,
			model: "team_gpt-5_6-sol",
			calls: [{ inputTokens: 100, outputTokens: 10 }],
		});
		await store.updateRun("usage-session", "parent-run", "completed");
		await store.recordSubagentRunUsage(
			"usage-session",
			"parent-run",
			"child-1",
			{
				inputTokens: 200,
				outputTokens: 20,
				modelCalls: 1,
				model: "team_gpt-5_6-luna",
				calls: [{ inputTokens: 200, outputTokens: 20 }],
			},
		);
		await store.recordSubagentRunUsage(
			"usage-session",
			"parent-run",
			"child-1",
			{
				inputTokens: 300,
				outputTokens: 30,
				modelCalls: 2,
				model: "team_gpt-5_6-luna",
				calls: [
					{ inputTokens: 200, outputTokens: 20 },
					{ inputTokens: 100, outputTokens: 10 },
				],
			},
		);
		const session = await new SessionStore(path).get("usage-session");
		expect(session?.runs[0]?.usage).toMatchObject({
			inputTokens: 400,
			outputTokens: 40,
			modelCalls: 3,
		});
		expect(session?.runs[0]?.usage?.calls).toHaveLength(3);
		expect(session?.runs[0]?.usage?.calls?.[1]?.model).toBe(
			"team_gpt-5_6-luna",
		);
	});

	it("includes every title and summary call in the parent request audit", async () => {
		const { path, store } = await temporaryStore("hitchquill-auxiliary-usage-");
		await store.beginRun("usage-session", "parent-run", "Investigate issue");
		await store.recordRunUsage("usage-session", "parent-run", {
			inputTokens: 100,
			outputTokens: 10,
			modelCalls: 1,
			model: "model-a",
			calls: [{ inputTokens: 100, outputTokens: 10 }],
		});
		await store.recordAuxiliaryRunUsage(
			"usage-session",
			"parent-run",
			"title",
			{
				inputTokens: 20,
				outputTokens: 5,
				modelCalls: 1,
				model: "model-b",
				calls: [{ inputTokens: 20, outputTokens: 5 }],
			},
		);
		await store.recordAuxiliaryRunUsage(
			"usage-session",
			"parent-run",
			"rolling-summary",
			{
				inputTokens: 30,
				outputTokens: 7,
				modelCalls: 1,
				model: "model-b",
				calls: [{ inputTokens: 30, outputTokens: 7 }],
			},
		);
		// A second summary in the same run is a second billed call: both count,
		// each at its own place (part of the key the server keeps it under).
		const position = await store.recordAuxiliaryRunUsage(
			"usage-session",
			"parent-run",
			"rolling-summary",
			{
				inputTokens: 35,
				outputTokens: 8,
				modelCalls: 1,
				model: "model-b",
				calls: [{ inputTokens: 35, outputTokens: 8 }],
			},
		);
		expect(position).toBe(2);
		const run = (await new SessionStore(path).get("usage-session"))?.runs[0];
		expect(run?.usage).toMatchObject({
			inputTokens: 185,
			outputTokens: 30,
			modelCalls: 4,
		});
		expect(run?.usage?.calls).toHaveLength(4);
		expect(run?.auxiliaryUsages?.map((item) => item.purpose)).toEqual([
			"title",
			"rolling-summary",
			"rolling-summary",
		]);
	});

	it("migrates the legacy prompt map into the versioned schema", async () => {
		const { root, path, store } = await temporaryStore("hitchquill-migration-");
		await writeFile(
			path,
			JSON.stringify({
				legacy: {
					sessionId: "legacy",
					updatedAt: "2026-01-02T00:00:00.000Z",
					prompts: [
						{
							prompt: "first durable prompt",
							timestamp: "2026-01-01T00:00:00.000Z",
						},
					],
				},
			}),
		);

		const session = await store.get("legacy");
		expect(session).toMatchObject({
			id: "legacy",
			title: "first durable prompt",
			rootSessionId: "legacy",
			messages: [{ role: "user", content: "first durable prompt" }],
		});
		await store.rename("legacy", "Migrated");
		// The legacy monolith itself is never rewritten -- it's a one-time
		// migration source, kept forever as a backup (still exactly its
		// original pre-migration content). The live record now lives in its
		// own per-session file.
		expect(
			JSON.parse(await readFile(path, "utf8")).legacy.prompts,
		).toHaveLength(1);
		const persisted = JSON.parse(
			await readFile(join(root, "sessions", "legacy.json"), "utf8"),
		);
		expect(persisted.version).toBe(1);
		expect(persisted.session.title).toBe("Migrated");
	});

	it("keeps an invalid legacy session aside and migrates the rest", async () => {
		const { root, path, store } = await temporaryStore(
			"hitchquill-invalid-session-migration-",
		);
		const valid = {
			id: "valid",
			title: "Valid",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			rootSessionId: "valid",
			sideChat: false,
			contextMetadata: {},
			contextLimits: {},
			compactions: [],
			messages: [],
			runs: [],
			steeringQueue: [],
		};
		const invalid = {
			...valid,
			id: "invalid",
			title: "Invalid",
			rootSessionId: "invalid",
			messages: [
				{
					id: "invalid-message",
					role: "user",
					content: 42,
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
		};
		await writeFile(
			path,
			JSON.stringify({
				version: SESSION_STORE_VERSION,
				sessions: { valid, invalid },
			}),
		);

		const errors: unknown[][] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => errors.push(args);
		try {
			// One bad session used to make every call fail.
			expect((await store.list()).map((session) => session.id)).toEqual([
				"valid",
			]);
		} finally {
			console.error = originalError;
		}
		expect(errors).toEqual([
			expect.arrayContaining([
				expect.stringContaining("Quarantined invalid legacy session invalid"),
			]),
		]);
		const quarantine = JSON.parse(
			await readFile(
				join(root, "sessions", "legacy-quarantine", "invalid.json"),
				"utf8",
			),
		);
		expect(quarantine).toMatchObject({ key: "invalid", value: invalid });
	});

	it("tries a failed migration again instead of failing until the daemon restarts", async () => {
		const { root, path, store } = await temporaryStore(
			"hitchquill-migration-retry-",
		);
		const session = {
			id: "legacy-one",
			title: "Legacy one",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			rootSessionId: "legacy-one",
			sideChat: false,
			contextMetadata: {},
			contextLimits: {},
			compactions: [],
			messages: [],
			runs: [],
			steeringQueue: [],
		};
		await writeFile(
			path,
			JSON.stringify({
				version: SESSION_STORE_VERSION,
				sessions: { "legacy-one": session },
			}),
		);
		// A migration that failed once (the disk was busy, say) and is memoised.
		Reflect.set(store, "migrated", Promise.reject(new Error("transient")));
		await expect(store.get("legacy-one")).rejects.toThrow("transient");
		// The next call migrates for real.
		expect((await store.get("legacy-one"))?.title).toBe("Legacy one");
		expect(
			(await readdir(join(root, "sessions"))).some((name) =>
				name.startsWith("legacy-one"),
			),
		).toBe(true);
	});

	it("does not migrate internal subagent transcripts into chat history", async () => {
		const { root, path, store } = await temporaryStore(
			"hitchquill-subagent-migration-",
		);
		await writeFile(
			path,
			JSON.stringify({
				"subagent:large-run": {
					sessionId: "subagent:large-run",
					updatedAt: "2026-01-02T00:00:00.000Z",
					prompts: [
						{
							prompt: "internal output",
							timestamp: "2026-01-01T00:00:00.000Z",
						},
					],
				},
			}),
		);

		expect(await store.list()).toEqual([]);
		expect(await readdir(join(root, "sessions"))).toEqual(["index.json"]);
	});

	it("migrates version 3 sessions to context-limit and compaction defaults", async () => {
		const { root, path, store } = await temporaryStore(
			"hitchquill-v3-migration-",
		);
		await writeFile(
			path,
			JSON.stringify({
				version: 3,
				sessions: {
					previous: {
						id: "previous",
						title: "Previous",
						createdAt: "2026-01-01T00:00:00.000Z",
						updatedAt: "2026-01-01T00:00:00.000Z",
						rootSessionId: "previous",
						sideChat: false,
						contextMetadata: {},
						messages: [],
						runs: [],
						steeringQueue: [],
					},
				},
			}),
		);
		expect(await store.get("previous")).toMatchObject({
			contextLimits: {},
			compactions: [],
		});
		await store.rename("previous", "Migrated v4");
		const persisted = JSON.parse(
			await readFile(join(root, "sessions", "previous.json"), "utf8"),
		);
		expect(persisted.session.title).toBe("Migrated v4");
		expect(persisted.session.contextLimits).toEqual({});
	});

	it("backs up a malformed store and recovers with valid data", async () => {
		const { root, path, store } = await temporaryStore("hitchquill-malformed-");
		await writeFile(path, "{ definitely not json");
		expect(await store.list()).toEqual([]);
		expect(
			(await readdir(root)).some((name) => name.includes(".corrupt-")),
		).toBe(true);
		await store.create({ id: "recovered" });
		expect((await store.get("recovered"))?.id).toBe("recovered");
	});

	it("opens a chat whose diagnostic fields hold values this build does not know", async () => {
		const { root, path, store } = await temporaryStore("hitchquill-repair-");
		await store.create({ id: "kept", title: "Kept chat" });
		await store.addMessage("kept", { role: "user", content: "hello" });
		const file = join(root, "sessions", "kept.json");
		const written = JSON.parse(await readFile(file, "utf8"));
		const call = {
			inputTokens: 1,
			outputTokens: null,
			prefixBreak: "from-a-newer-build",
		};
		written.session.runs = [
			{
				id: "r1",
				sessionId: "kept",
				status: "completed",
				startedAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
				usage: { inputTokens: 1, outputTokens: 0, calls: [call] },
			},
		];
		await writeFile(file, JSON.stringify(written));
		const reopened = new SessionStore(path);
		expect((await reopened.get("kept"))?.title).toBe("Kept chat");
		expect((await reopened.get("kept"))?.messages).toHaveLength(1);
		// Opened again before it is saved: still one copy of the original.
		await writeFile(file, JSON.stringify(written));
		expect((await new SessionStore(path).get("kept"))?.title).toBe("Kept chat");
		const names = await readdir(join(root, "sessions"));
		expect(names.some((name) => name.includes(".corrupt-"))).toBe(false);
		expect(names.filter((name) => name.includes(".before-repair"))).toEqual([
			"kept.json.before-repair",
		]);
	});

	it("never moves aside or replaces a chat it cannot read", async () => {
		const { root, path, store } = await temporaryStore(
			"hitchquill-unreadable-",
		);
		await store.create({ id: "locked", title: "Locked chat" });
		const file = join(root, "sessions", "locked.json");
		const written = JSON.parse(await readFile(file, "utf8"));
		written.session.messages = "not a list";
		const text = JSON.stringify(written);
		await writeFile(file, text);
		const reopened = new SessionStore(path);
		await expect(
			reopened.addMessage("locked", { role: "user", content: "hi" }),
		).rejects.toBeInstanceOf(UnreadableSessionError);
		expect(await readFile(file, "utf8")).toBe(text);
		expect(
			(await readdir(join(root, "sessions"))).some((name) =>
				name.includes(".corrupt-"),
			),
		).toBe(false);
	});

	it("encrypts local history and requires the credential-store key", async () => {
		const { root, path } = await temporaryStore("hitchquill-encrypted-");
		const key = Buffer.alloc(32, 7).toString("base64");
		const store = new SessionStore(path, { encryptionKey: key });
		await store.addMessage("private", {
			role: "user",
			content: "local transcript body",
		});
		const sessionFile = join(root, "sessions", "private.json");
		const disk = await readFile(sessionFile, "utf8");
		expect(disk).toContain("hitchquill-encrypted-session-store");
		expect(disk).not.toContain("local transcript body");
		expect(
			(await new SessionStore(path, { encryptionKey: key }).get("private"))
				?.messages[0]?.content,
		).toBe("local transcript body");
		await expect(
			new SessionStore(path, {
				encryptionKey: Buffer.alloc(32, 8),
			}).get("private"),
		).rejects.toMatchObject({
			code: "SESSION_STORE_KEY_MISMATCH",
			diagnosticsReference: "hitchquill://diagnostics/session-store",
			recoveryActions: expect.arrayContaining([
				"retry-credential-access",
				"import-recovery-key",
				"archive-unreadable-store",
				"create-new-store",
			]),
		});
		expect(await readFile(sessionFile, "utf8")).toBe(disk);
	});

	it("classifies missing and invalid history keys without changing the store", async () => {
		const { root, path } = await temporaryStore(
			"hitchquill-key-classification-",
		);
		const key = Buffer.alloc(32, 5).toString("base64");
		await new SessionStore(path, { encryptionKey: key }).create({ id: "kept" });
		const sessionFile = join(root, "sessions", "kept.json");
		const before = await readFile(sessionFile, "utf8");

		for (const [candidate, code] of [
			[undefined, "SESSION_STORE_KEY_MISSING"],
			["", "SESSION_STORE_KEY_INVALID"],
		] as const) {
			await expect(
				new SessionStore(path, { encryptionKey: candidate }).open(),
			).rejects.toMatchObject({ code });
			expect(await readFile(sessionFile, "utf8")).toBe(before);
		}
	});

	it("lists the readable chats when one needs a history key that is gone", async () => {
		// An older chat encrypted with a key this computer no longer has,
		// beside chats saved in plain form: the store HitchQuill moved to.
		const locked = await temporaryStore("hitchquill-key-gone-source-");
		await new SessionStore(locked.path, {
			encryptionKey: Buffer.alloc(32, 6).toString("base64"),
		}).addMessage("locked", { role: "user", content: "secret" });
		const { root, path } = await temporaryStore("hitchquill-key-gone-list-");
		const store = new SessionStore(path);
		await store.addMessage("plain", { role: "user", content: "readable" });
		await store.addMessage("locked", { role: "user", content: "placeholder" });
		await writeFile(
			join(root, "sessions", "locked.json"),
			await readFile(join(locked.root, "sessions", "locked.json"), "utf8"),
		);
		const reader = new SessionStore(path);
		const listed = (await reader.list({ limit: 10 })).map(
			(session) => session.id,
		);
		expect(listed).toContain("plain");
		expect(listed).not.toContain("locked");
		await expect(reader.get("locked")).rejects.toMatchObject({
			code: "SESSION_STORE_KEY_MISSING",
		});
	});

	it("associates encrypted history with safe stable metadata", async () => {
		const { root, path } = await temporaryStore("hitchquill-store-metadata-");
		const store = new SessionStore(path, {
			encryptionKey: Buffer.alloc(32, 4),
			installationId: "install-a",
			workspaceId: "workspace-a",
		});
		await store.addMessage("metadata-session", {
			role: "user",
			content: "transcript-marker-that-must-stay-encrypted",
		});
		const first = await store.readMetadata();
		expect(first).toMatchObject({
			installationId: "install-a",
			workspaceId: "workspace-a",
			keyId: expect.stringMatching(/^[a-f0-9]{32}$/),
		});
		const disk = await readFile(
			join(root, "sessions", "metadata-session.json"),
			"utf8",
		);
		expect(disk).not.toContain("transcript-marker-that-must-stay-encrypted");
		await store.rename("metadata-session", "Updated");
		expect(await store.readMetadata()).toEqual(first);
	});

	it("archives an unreadable store before a new store is created", async () => {
		const { root, path } = await temporaryStore("hitchquill-store-archive-");
		const originalKey = Buffer.alloc(32, 2);
		await new SessionStore(path, {
			encryptionKey: originalKey,
			installationId: "install-a",
			workspaceId: "workspace-a",
		}).addMessage("recoverable", {
			role: "user",
			content: "must remain recoverable",
		});
		const original = await readFile(
			join(root, "sessions", "recoverable.json"),
			"utf8",
		);
		const replacementKey = Buffer.alloc(32, 3);
		const replacement = new SessionStore(path, {
			encryptionKey: replacementKey,
		});
		const archived = await replacement.archiveUnreadableStore();
		expect(archived.reason).toBe("SESSION_STORE_KEY_MISMATCH");
		expect(
			await readFile(join(archived.archivePath, "recoverable.json"), "utf8"),
		).toBe(original);
		await replacement.create({ id: "fresh" });
		expect((await replacement.get("fresh"))?.id).toBe("fresh");
		const recovery = await temporaryStore("hitchquill-store-recovery-");
		await rename(archived.archivePath, join(recovery.root, "sessions"));
		expect(
			(
				await new SessionStore(recovery.path, {
					encryptionKey: originalKey,
				}).get("recoverable")
			)?.messages[0]?.content,
		).toBe("must remain recoverable");
	});

	it("refuses to archive a readable store", async () => {
		const { path } = await temporaryStore("hitchquill-store-no-archive-");
		const store = new SessionStore(path, {
			encryptionKey: Buffer.alloc(32, 6),
		});
		await store.create({ id: "healthy" });
		await expect(store.archiveUnreadableStore()).rejects.toThrow(
			"session store is readable; refusing to archive it",
		);
		expect((await store.get("healthy"))?.id).toBe("healthy");
	});

	it("applies configured local retention without affecting recent sessions", async () => {
		const { path } = await temporaryStore("hitchquill-retention-");
		await writeFile(
			path,
			JSON.stringify({
				version: SESSION_STORE_VERSION,
				sessions: {
					old: {
						id: "old",
						title: "Old",
						createdAt: "2025-01-01T00:00:00.000Z",
						updatedAt: "2025-01-01T00:00:00.000Z",
						rootSessionId: "old",
						sideChat: false,
						contextMetadata: {},
						messages: [],
						runs: [],
						steeringQueue: [],
					},
				},
			}),
		);
		const store = new SessionStore(path, { retentionDays: 30 });
		await store.create({ id: "recent" });
		expect(
			await store.applyRetention(new Date("2026-01-01T00:00:00.000Z")),
		).toBe(1);
		expect((await store.list()).map((session) => session.id)).toEqual([
			"recent",
		]);
	});

	it("serializes atomic writes across independent store instances", async () => {
		const { path } = await temporaryStore("hitchquill-concurrency-");
		const stores = Array.from({ length: 4 }, () => new SessionStore(path));
		await Promise.all(
			Array.from({ length: 40 }, (_, index) =>
				stores[index % stores.length]?.addMessage("shared", {
					role: "user",
					content: `message-${index}`,
				}),
			),
		);
		const session = await new SessionStore(path).get("shared");
		expect(session?.messages).toHaveLength(40);
		expect(
			new Set(session?.messages.map((message) => message.content)).size,
		).toBe(40);
	});

	it("deduplicates concurrent compaction previews across store instances", async () => {
		const { path, store } = await temporaryStore(
			"hitchquill-compaction-concurrency-",
		);
		for (let index = 0; index < 4; index++) {
			await store.addMessage("shared-preview", {
				role: index % 2 ? "assistant" : "user",
				content: `message-${index}-${"x".repeat(100)}`,
			});
		}
		const previews = await Promise.all(
			Array.from({ length: 4 }, () =>
				new SessionStore(path).previewCompaction("shared-preview", {
					targetTokens: 40,
					minRecentTurns: 1,
				}),
			),
		);
		expect(new Set(previews.map((preview) => preview.id)).size).toBe(1);
		expect((await store.get("shared-preview"))?.compactions).toHaveLength(1);
	});

	it("creates deterministic sliding-window compaction and replays it", async () => {
		const { store } = await temporaryStore("hitchquill-compaction-");
		for (let index = 0; index < 8; index++) {
			await store.addMessage("compact", {
				role: index % 2 ? "assistant" : "user",
				content: `${index}-${"x".repeat(120)}`,
			});
		}
		const replay = await store.prepareReplay("compact", 80);
		expect(replay[0]).toMatchObject({
			role: "system",
			metadata: { compactionKind: "deterministic-compaction" },
		});
		expect(replay[0]?.content).toContain("not a semantic summary");
		expect(replay.at(-1)?.content).toContain("7-");
		const session = await store.get("compact");
		expect(session?.compaction?.kind).toBe("deterministic-compaction");
		expect(estimateTokens("1234")).toBe(1);
	});

	it("undoes a compaction that kept nothing and replays the real history", async () => {
		// Under a too-small assumed window, a long chat was compacted to a bare
		// heading ("32 tokens kept") and kept replaying that.
		const { store } = await temporaryStore("hitchquill-empty-compaction-");
		for (let index = 0; index < 12; index++) {
			await store.addMessage("empty", {
				role: index % 2 ? "assistant" : "user",
				content: `turn ${index} ${"detail ".repeat(20)}`,
			});
		}
		const preview = await store.previewCompaction("empty", {
			targetTokens: 8,
			minRecentTurns: 1,
		});
		expect(preview.estimatedTokens).toBeLessThanOrEqual(64);
		await store.approveCompaction("empty", preview.id);
		expect((await store.get("empty"))?.activeCompactionId).toBe(preview.id);

		const replay = await store.prepareReplay("empty", 100_000);
		expect(replay.some((message) => message.metadata?.compactionKind)).toBe(
			false,
		);
		expect(replay.map((message) => message.content).join("\n")).toContain(
			"turn 0 ",
		);
		const session = await store.get("empty");
		expect(session?.activeCompactionId).toBeUndefined();
		expect(session?.compaction).toBeUndefined();
		expect(session?.compactions[0]?.status).toBe("rolled-back");
	});

	it("leaves a chat's time alone when it is only read back", async () => {
		// Opening a chat asks for its context meter, which prepares the replay
		// (and may compact it on the way): the chat list must not call that
		// activity and show the chat as changed "now".
		const { store } = await temporaryStore("hitchquill-replay-time-");
		for (let index = 0; index < 12; index++) {
			await store.addMessage("opened", {
				role: index % 2 ? "assistant" : "user",
				content: `turn ${index} ${"detail ".repeat(40)}`,
			});
		}
		const before = (await store.get("opened"))?.updatedAt;
		await new Promise((resolve) => setTimeout(resolve, 5));
		await store.prepareReplay("opened", 100_000);
		await store.prepareReplay("opened", 80);
		const after = await store.get("opened");
		expect(after?.activeCompactionId).toBeDefined();
		expect(after?.updatedAt).toBe(before);
		expect(
			(await store.list()).find((entry) => entry.id === "opened")?.updatedAt,
		).toBe(before);
	});

	it("keeps the latest work in a bounded deterministic compaction", async () => {
		const { store } = await temporaryStore("hitchquill-compaction-handoff-");
		for (let index = 0; index < 14; index++) {
			await store.addMessage("handoff", {
				role: index % 2 ? "assistant" : "user",
				content:
					index === 11
						? "NEWEST_DECISION: update the parser next"
						: `older step ${index} ${"x".repeat(80)}`,
			});
		}
		const record = await store.previewCompaction("handoff", {
			targetTokens: 120,
			minRecentTurns: 1,
		});
		expect(record.content).toContain("NEWEST_DECISION");
	});

	it("carries what was done and decided through a compaction, and through the next", async () => {
		const { store } = await temporaryStore("hitchquill-compaction-ledger-");
		const call = async (
			id: string,
			tool: string,
			args: Record<string, unknown>,
			output: string,
		) => {
			await store.addMessage("led", {
				role: "assistant",
				content: "",
				toolRequest: { id, tool, arguments: args } as never,
			});
			await store.addMessage("led", {
				role: "tool",
				content: output,
				toolCallId: id,
			});
		};
		await store.addMessage("led", {
			role: "user",
			content: "Use the staging cluster, never prod.",
		});
		await call(
			"c1",
			"readFile",
			{ path: "docs/rules.md" },
			"ids start QZ7-\n".repeat(30) + "pad ".repeat(1500),
		);
		await call("c2", "askUser", { question: "Which region?" }, "eu-north-2");
		await call("c3", "proposePlan", { plan: "Step 1: migrate" }, "approved");
		for (let i = 0; i < 6; i++)
			await store.addMessage("led", {
				role: i % 2 ? "assistant" : "user",
				content: `filler ${i} ${"x".repeat(80)}`,
			});
		const first = await store.compactNow("led", {
			targetTokens: 4_000,
			minRecentTurns: 1,
		});
		expect(first.record.content).toContain("read docs/rules.md");
		expect(first.record.content).toContain("Use the staging cluster");
		expect(first.record.content).toContain("eu-north-2");
		expect(first.record.content).toContain("Step 1: migrate");

		await call(
			"c4",
			"readFile",
			{ path: "docs/other.md" },
			"other ".repeat(1200),
		);
		for (let i = 0; i < 6; i++)
			await store.addMessage("led", {
				role: i % 2 ? "assistant" : "user",
				content: `more filler ${i} ${"y".repeat(80)}`,
			});
		const second = await store.compactNow("led", {
			targetTokens: 4_000,
			minRecentTurns: 1,
		});
		// the first compaction's facts survive the second one
		expect(second.record.content).toContain("read docs/rules.md");
		expect(second.record.content).toContain("read docs/other.md");
		expect(second.record.content).toContain("Use the staging cluster");
		expect(second.record.content).toContain("eu-north-2");
		expect(second.record.content).toContain("Step 1: migrate");
	});

	it("sizes automatic compaction around the retained recent tail", async () => {
		const { store } = await temporaryStore("hitchquill-fitted-compaction-");
		for (let index = 0; index < 12; index++) {
			await store.addMessage("fitted", {
				role: index % 2 ? "assistant" : "user",
				content: `${index}-${"x".repeat(index < 8 ? 600 : 240)}`,
			});
		}
		const replay = await store.prepareReplay("fitted", {
			limits: {
				model: "test",
				modelContextWindow: 720,
				modelOutputLimit: 120,
				maxInputTokens: 600,
				reservedOutputTokens: 120,
				compactionThresholdPercent: 65,
				compactionThresholdTokens: 390,
				targetPostCompactionTokens: 300,
				minRecentTurns: 2,
				totalAttachmentTokens: 0,
				perAttachmentTokens: 1,
				strategy: "auto",
				allowProviderSummaries: false,
				sources: {},
				explanations: [],
			},
		});
		const replayTokens = replay.reduce(
			(total, message) => total + estimateTokens(message.content) + 4,
			0,
		);
		expect(replayTokens).toBeLessThanOrEqual(600);
		expect(replay[0]?.metadata?.compactionKind).toBe(
			"deterministic-compaction",
		);
	});

	it("reduces retained turns when switching to a smaller model window", async () => {
		const { store } = await temporaryStore("hitchquill-model-switch-budget-");
		for (let index = 0; index < 10; index++) {
			await store.addMessage("switch", {
				role: index % 2 ? "assistant" : "user",
				content: `turn-${index} ${"x".repeat(1_200)}`,
			});
		}
		const replay = await store.prepareReplay("switch", {
			limits: {
				model: "smaller-model",
				modelContextWindow: 800,
				modelOutputLimit: 100,
				maxInputTokens: 700,
				reservedOutputTokens: 100,
				compactionThresholdPercent: 65,
				compactionThresholdTokens: 455,
				targetPostCompactionTokens: 120,
				minRecentTurns: 4,
				totalAttachmentTokens: 0,
				perAttachmentTokens: 1,
				strategy: "auto",
				allowProviderSummaries: false,
				sources: {},
				explanations: [],
			},
		});
		expect(replay[0]?.metadata?.compactionKind).toBe(
			"deterministic-compaction",
		);
		expect(
			replay.reduce(
				(total, message) => total + estimateTokens(message.content) + 4,
				0,
			),
		).toBeLessThanOrEqual(700);
	});

	it("preserves tool request/result pairs in replay", async () => {
		const { store } = await temporaryStore("hitchquill-tools-");
		await store.addMessage("tools", {
			role: "assistant",
			content: "I will inspect it.",
			toolRequest: {
				id: "call-1",
				tool: "readFile",
				arguments: { path: "README.md" },
			},
		});
		await store.addMessage("tools", {
			role: "tool",
			content: "contents",
			toolCallId: "call-1",
		});
		const replay = await store.prepareReplay("tools", 1);
		expect(replay.slice(-2).map((message) => message.role)).toEqual([
			"assistant",
			"tool",
		]);
		expect(replay.at(-2)?.toolRequest?.id).toBe("call-1");
	});

	it("compacts historical tool request/result pairs outside the recent tail", async () => {
		const { store } = await temporaryStore("hitchquill-old-tools-");
		await store.addMessage("tools", {
			role: "assistant",
			content: "I will inspect it.",
			toolRequest: {
				id: "old-call",
				tool: "readFile",
				arguments: { path: "large.log" },
			},
		});
		await store.addMessage("tools", {
			role: "tool",
			content: "x".repeat(4_000),
			toolCallId: "old-call",
		});
		for (let index = 0; index < 4; index++) {
			await store.addMessage("tools", {
				role: index % 2 === 0 ? "user" : "assistant",
				content: `recent-${index}`,
			});
		}
		const replay = await store.prepareReplay("tools", 80);
		expect(replay.some((message) => message.toolCallId === "old-call")).toBe(
			false,
		);
		expect(replay[0]?.metadata?.compactionKind).toBe(
			"deterministic-compaction",
		);
		expect(replay.at(-1)?.content).toBe("recent-3");
	});

	it("previews, edits, approves, hierarchically replaces, and rolls back summaries", async () => {
		const { store } = await temporaryStore("hitchquill-compaction-lifecycle-");
		for (let index = 0; index < 6; index++) {
			await store.addMessage("lifecycle", {
				role: index % 2 === 0 ? "user" : "assistant",
				content: `turn-${index}-${"x".repeat(80)}`,
				metadata: index === 1 ? { plan: true } : undefined,
			});
		}
		const first = await store.previewCompaction("lifecycle", {
			targetTokens: 80,
			minRecentTurns: 1,
		});
		expect(first.status).toBe("preview");
		expect(first.content).not.toContain("sk-this-must-not-leak");
		const edited = await store.editCompaction(
			"lifecycle",
			first.id,
			"Approved summary token=sk-this-must-not-leak",
		);
		expect(edited.content).toContain("[REDACTED]");
		await store.approveCompaction("lifecycle", first.id);
		const replay = await store.prepareReplay("lifecycle", {
			limits: {
				model: "test",
				modelContextWindow: 200,
				modelOutputLimit: 20,
				maxInputTokens: 150,
				reservedOutputTokens: 20,
				compactionThresholdPercent: 80,
				compactionThresholdTokens: 120,
				targetPostCompactionTokens: 80,
				minRecentTurns: 1,
				totalAttachmentTokens: 0,
				perAttachmentTokens: 1,
				strategy: "manual",
				allowProviderSummaries: false,
				sources: {},
				explanations: [],
			},
		});
		expect(replay[0]?.metadata?.compactionId).toBe(first.id);
		expect(replay.some((message) => message.metadata?.plan === true)).toBe(
			true,
		);

		await store.addMessage("lifecycle", {
			role: "user",
			content: `later-${"y".repeat(120)}`,
		});
		await store.addMessage("lifecycle", {
			role: "assistant",
			content: `answer-${"z".repeat(120)}`,
		});
		const second = await store.previewCompaction("lifecycle", {
			targetTokens: 80,
			minRecentTurns: 1,
		});
		expect(second.parentSummaryIds).toEqual([first.id]);
		await store.approveCompaction("lifecycle", second.id);
		await store.rollbackCompaction("lifecycle", second.id);
		const session = await store.get("lifecycle");
		expect(session?.activeCompactionId).toBe(first.id);
		expect(
			session?.compactions.find((item) => item.id === second.id)?.status,
		).toBe("rolled-back");
	});

	it("does not compact across an active steering boundary", async () => {
		const { store } = await temporaryStore("hitchquill-compaction-boundary-");
		await store.beginRun("boundary", "completed", "stable");
		await store.updateRun("boundary", "completed", "completed");
		await store.addMessage("boundary", {
			role: "assistant",
			content: "stable answer",
			runId: "completed",
		});
		await store.beginRun("boundary", "active", "do not summarize me");
		await expect(
			store.previewCompaction("boundary", {
				targetTokens: 20,
				minRecentTurns: 0,
			}),
		).resolves.toMatchObject({ throughMessageId: expect.any(String) });
		const session = await store.get("boundary");
		const preview = session?.compactions.at(-1);
		expect(preview?.sourceRunIds).not.toContain("active");
	});

	it("persists image attachments on the user message and through steering", async () => {
		const { store } = await temporaryStore("hitchquill-images-");
		const image = {
			id: "img1",
			mimeType: "image/png" as const,
			dataBase64: "Zm9vYmFy",
		};
		await store.beginRun("images", "run1", "what is this?", {
			images: [image],
		});
		const session = await store.get("images");
		expect(session?.messages).toMatchObject([
			{ role: "user", content: "what is this?", images: [image] },
		]);

		const queued = await store.enqueueSteering({
			id: "steer1",
			sessionId: "images",
			runId: "run2",
			prompt: "and this one?",
			context: [],
			images: [image],
			criteria: [],
			maxFixIterations: 3,
			permissionMode: "auto",
		});
		expect(queued.message.images).toEqual([image]);
		const started = await store.startNextSteering("images");
		expect(started?.images).toEqual([image]);
		const afterStart = await store.get("images");
		expect(afterStart?.messages.at(-1)).toMatchObject({
			content: "and this one?",
			images: [image],
		});
	});

	it("supports lifecycle, hierarchy, filtering, and share-safe export", async () => {
		const { store } = await temporaryStore("hitchquill-lifecycle-");
		await store.create({
			id: "root",
			title: "Root",
			model: "coder",
			profileId: "dbx",
			mode: "agent",
			contextMetadata: { token: "metadata-secret" },
		});
		await store.addMessage("root", {
			role: "user",
			content: "apiKey=do-not-share",
		});
		const child = await store.fork("root", {
			id: "side",
			title: "Side chat",
			sideChat: true,
		});
		expect(child).toMatchObject({
			parentSessionId: "root",
			rootSessionId: "root",
			sideChat: true,
		});
		expect(await store.list({ query: "do-not-share" })).toHaveLength(2);
		expect(await store.list({ rootOnly: true })).toHaveLength(1);
		const exported = await store.export("root", "json", true);
		expect(exported).not.toContain("do-not-share");
		expect(exported).not.toContain("metadata-secret");
		await expect(store.delete("root")).rejects.toThrow("has children");
		expect(await store.delete("root", true)).toBe(2);
	});

	it("gives back an unused side chat or fork instead of piling up copies", async () => {
		const { store } = await temporaryStore("hitchquill-fork-reuse-");
		await store.create({ id: "root", title: "Root", model: "coder" });
		await store.addMessage("root", { role: "user", content: "hello" });
		// Two quick clicks at once make one side chat, not two.
		const [a, b] = await Promise.all([
			store.fork("root", { sideChat: true }),
			store.fork("root", { sideChat: true }),
		]);
		expect(b.id).toBe(a.id);
		expect((await store.fork("root", { sideChat: true })).id).toBe(a.id);
		// A fork and a side chat are different things.
		const fork = await store.fork("root");
		expect(fork.id).not.toBe(a.id);
		expect((await store.fork("root")).id).toBe(fork.id);
		// Once someone uses it, the next click makes a fresh one.
		await store.beginRun(a.id, "run-1", "side question");
		const next = await store.fork("root", { sideChat: true });
		expect(next.id).not.toBe(a.id);
		// If the source moved on, the old copy is stale: a new one is made.
		await store.addMessage("root", { role: "assistant", content: "more" });
		expect((await store.fork("root", { sideChat: true })).id).not.toBe(next.id);
		// Explicit ids always create.
		const explicit = await store.fork("root", { id: "chosen", sideChat: true });
		expect(explicit.id).toBe("chosen");
	});

	it("recovers and explicitly resumes interrupted run prompts", async () => {
		const { store } = await temporaryStore("hitchquill-resume-");
		await store.beginRun("resume", "old", "continue this work");
		expect(await store.recoverInterrupted()).toBe(1);
		expect(await store.resumablePrompt("resume", "old")).toBe(
			"continue this work",
		);
	});

	it("bounds startup recovery without deleting oversized encrypted chats", async () => {
		const { path } = await temporaryStore("hitchquill-large-recovery-");
		const options = {
			encryptionKey: "large-recovery-test-key",
			startupRecoveryMaxSessionBytes: 4_096,
		};
		const writer = new SessionStore(path, options);
		await writer.beginRun("large", "large-run", "work in progress");
		await writer.addMessage("large", {
			role: "assistant",
			content: "x".repeat(8_192),
		});
		await writer.beginRun("small", "small-run", "another run");
		await writer.enqueueSteering({
			id: "queued-message",
			runId: "queued-run",
			sessionId: "small",
			prompt: "follow up",
			context: [],
			criteria: [],
			maxFixIterations: 0,
		});
		const reopened = new SessionStore(path, options);
		expect(await reopened.recoverInterrupted()).toBe(1);
		expect(reopened.deferredRecoverySessionIds()).toEqual(["large"]);
		expect(reopened.recoveredSteeringSessionIds()).toEqual(["small"]);
		expect(reopened.recoveredRunIds()).toEqual([
			{ sessionId: "small", runId: "small-run" },
		]);
		// A deferred chat is recovered when first opened, so it can be resumed.
		expect((await reopened.get("large"))?.runs[0]?.status).toBe("interrupted");
		expect(
			(await reopened.get("large"))?.messages.at(-1)?.content,
		).toHaveLength(8_192);
	});

	it("checkpoints long encrypted chats and resumes from the retained tail", async () => {
		const { root, path } = await temporaryStore(
			"hitchquill-history-checkpoints-",
		);
		const options = {
			encryptionKey: "checkpoint-test-key",
			historyChunkBytes: 1_000,
			activeSessionTargetBytes: 2_500,
			maxReadableSessionBytes: 10_000,
			startupRecoveryMaxSessionBytes: 1_000,
		};
		const writer = new SessionStore(path, options);
		await writer.beginRun("long", "run-1", "Original prompt");
		await writer.rename("long", "Keep this title");
		for (let index = 0; index < 8; index++) {
			await writer.addMessage("long", {
				role: "assistant",
				content: `step ${index} ${"x".repeat(800)}`,
				runId: "run-1",
			});
		}
		const activePath = join(root, "sessions", "long.json");
		const activeSize = (await stat(activePath)).size;
		expect(activeSize).toBeLessThan(options.maxReadableSessionBytes);
		const reopened = new SessionStore(path, options);
		await reopened.recoverInterrupted();
		expect(reopened.deferredRecoverySessionIds()).toContain("long");
		const session = await reopened.get("long");
		expect(session?.title).toBe("Keep this title");
		expect(session?.historySegments?.length).toBeGreaterThan(0);
		expect(session?.runs[0]?.status).toBe("interrupted");
		expect(session?.messages.at(-1)?.content).toContain("step 7");
		expect(await reopened.resumablePrompt("long", "run-1")).toBe(
			"Original prompt",
		);
		const replay = await reopened.prepareReplay("long", 16_000);
		expect(replay[0]?.metadata?.historyCheckpoint).toBe(true);
		expect(replay.at(-2)?.content).toContain("step 7");
		// The interrupted turn ends with a marked note of how it stopped.
		expect(replay.at(-1)).toMatchObject({
			role: "user",
			runId: "run-1",
			metadata: { runOutcome: true },
		});
		expect(replay.at(-1)?.content).toContain(
			"[Previous turn stopped: it was interrupted",
		);
		const exported = JSON.parse(await reopened.export("long", "json", false));
		expect(exported.messages[0]?.content).toBe("Original prompt");
		expect(exported.messages.at(-1)?.content).toContain("step 7");
		const loadedPages: string[][] = [];
		let cursor: { sequence: number; index: number } | undefined;
		for (let attempt = 0; attempt < 20; attempt++) {
			const page = await reopened.historyPage("long", cursor, 2);
			expect(page.messages.length).toBeLessThanOrEqual(2);
			loadedPages.push(page.messages.map((message) => message.id));
			if (!page.hasMore) break;
			expect(page.nextCursor).toBeDefined();
			cursor = page.nextCursor;
		}
		const archivedIds = exported.messages
			.filter(
				(message: { id: string }) =>
					!session?.messages.some((active) => active.id === message.id),
			)
			.map((message: { id: string }) => message.id);
		expect(loadedPages.reverse().flat()).toEqual(archivedIds);
		const segmentNames = await readdir(join(root, "sessions", "long.history"));
		expect(segmentNames.length).toBe(session?.historySegments?.length);
		// A slow archive read must not hold the active session's write lock.
		let archiveReadStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			archiveReadStarted = resolve;
		});
		let finishArchiveRead!: () => void;
		const archiveGate = new Promise<void>((resolve) => {
			finishArchiveRead = resolve;
		});
		const loadSegment = Reflect.get(reopened, "loadHistorySegmentUnsafe").bind(
			reopened,
		) as (id: string, sequence: number) => Promise<unknown>;
		Reflect.set(
			reopened,
			"loadHistorySegmentUnsafe",
			async (id: string, sequence: number) => {
				archiveReadStarted();
				await archiveGate;
				return loadSegment(id, sequence);
			},
		);
		const pendingPage = reopened.historyPage("long", undefined, 1);
		await started;
		const writeCompleted = await Promise.race([
			reopened
				.addMessage("long", {
					role: "assistant",
					content: "progress during scrollback",
					runId: "run-1",
				})
				.then(() => true),
			new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000)),
		]);
		finishArchiveRead();
		await pendingPage;
		expect(writeCompleted).toBe(true);
		expect(replay[0]?.content).toContain("Original prompt");
		expect(
			(await reopened.searchHistory("long", "step 0", 2))[0],
		).toMatchObject({ role: "assistant" });
	});

	it("recovers the latest failed run's progress across encrypted checkpoints", async () => {
		const { path } = await temporaryStore("hitchquill-failed-run-recovery-");
		const options = {
			encryptionKey: "failed-run-recovery-test-key",
			historyChunkBytes: 1_000,
			activeSessionTargetBytes: 2_500,
			maxReadableSessionBytes: 10_000,
		};
		const store = new SessionStore(path, options);
		await store.beginRun("failed-chat", "failed-run", "Review the MR");
		await store.addMessage("failed-chat", {
			role: "assistant",
			content:
				"Quality checks passed; next commit, push, and reply to review threads.",
			runId: "failed-run",
		});
		for (let index = 0; index < 5; index++) {
			await store.addMessage("failed-chat", {
				role: "assistant",
				content: "",
				runId: "failed-run",
				toolRequest: {
					id: `call-${index}`,
					tool: "run",
					arguments: { secret: "PRIVATE_ARGUMENT" },
				},
			});
			await store.addMessage("failed-chat", {
				role: "tool",
				content: `PRIVATE_RESULT ${"x".repeat(800)}`,
				toolCallId: `call-${index}`,
				runId: "failed-run",
			});
		}
		await store.updateRun(
			"failed-chat",
			"failed-run",
			"failed",
			"provider 503",
		);
		expect(
			(await store.get("failed-chat"))?.historySegments?.length,
		).toBeGreaterThan(0);
		await store.beginRun("failed-chat", "resume-run", "resume");
		const reopened = new SessionStore(path, options);
		const replay = await reopened.prepareReplay("failed-chat", 16_000);
		const recovery = replay.find(
			(message) => message.metadata?.failureRecovery === true,
		);
		expect(recovery?.content).toContain("Quality checks passed");
		expect(recovery?.content).toContain("Tool called: run");
		expect(recovery?.content).toContain("provider 503");
		expect(recovery?.content).not.toContain("PRIVATE_ARGUMENT");
		expect(recovery?.content).not.toContain("PRIVATE_RESULT");
		expect(replay.at(-1)?.content).toBe("resume");
		await reopened.updateRun("failed-chat", "resume-run", "completed");
		expect(
			(await reopened.prepareReplay("failed-chat", 16_000)).some(
				(message) => message.metadata?.failureRecovery === true,
			),
		).toBe(false);
	});

	it("migrates an oversized legacy session on first read without dropping its history", async () => {
		const { root, path } = await temporaryStore(
			"hitchquill-legacy-checkpoint-",
		);
		const common = { encryptionKey: "legacy-checkpoint-test-key" };
		const writer = new SessionStore(path, {
			...common,
			activeSessionTargetBytes: 100_000,
		});
		await writer.beginRun("legacy-large", "old-run", "Start here");
		for (let index = 0; index < 8; index++) {
			await writer.addMessage("legacy-large", {
				role: "assistant",
				content: `old ${index} ${"y".repeat(800)}`,
				runId: "old-run",
			});
		}
		const before = (await stat(join(root, "sessions", "legacy-large.json")))
			.size;
		const reader = new SessionStore(path, {
			...common,
			historyChunkBytes: 1_000,
			activeSessionTargetBytes: 2_500,
			maxReadableSessionBytes: 20_000,
		});
		const recent = await reader.get("legacy-large");
		expect(recent?.historySegments?.length).toBeGreaterThan(0);
		expect(recent?.messages.at(-1)?.content).toContain("old 7");
		expect(
			(await stat(join(root, "sessions", "legacy-large.json"))).size,
		).toBeLessThan(before);
		const exported = JSON.parse(
			await reader.export("legacy-large", "json", false),
		);
		expect(exported.messages).toHaveLength(9);
		expect(exported.messages[0]?.content).toBe("Start here");
	});

	it("archives superseded compactions without losing export or rollback", async () => {
		const { root, path } = await temporaryStore(
			"hitchquill-compaction-checkpoints-",
		);
		const common = { encryptionKey: "compaction-checkpoint-test-key" };
		const writer = new SessionStore(path, {
			...common,
			activeSessionTargetBytes: 100_000,
		});
		await writer.addMessage("many-summaries", {
			role: "user",
			content: "initial prompt",
		});
		await writer.addMessage("many-summaries", {
			role: "assistant",
			content: "initial answer",
		});
		const ids: string[] = [];
		for (let index = 0; index < 4; index++) {
			await writer.addMessage("many-summaries", {
				role: "user",
				content: `prompt ${index}`,
			});
			await writer.addMessage("many-summaries", {
				role: "assistant",
				content: `answer ${index}`,
			});
			const record = await writer.previewCompaction("many-summaries", {
				targetTokens: 1_500,
				minRecentTurns: 1,
				kind: "provider-summary",
				content: `summary ${index} ${"x".repeat(3_000)}`,
			});
			ids.push(record.id);
			await writer.approveCompaction("many-summaries", record.id);
		}
		const activePath = join(root, "sessions", "many-summaries.json");
		const before = (await stat(activePath)).size;
		const reader = new SessionStore(path, {
			...common,
			activeSessionTargetBytes: 8_000,
			maxReadableSessionBytes: 100_000,
		});
		const active = await reader.get("many-summaries");
		expect(active?.activeCompactionId).toBe(ids[3]);
		expect(active?.compactionSegments?.length).toBeGreaterThan(0);
		expect(active?.compactions.some((record) => record.id === ids[0])).toBe(
			false,
		);
		expect((await stat(activePath)).size).toBeLessThan(before);
		const exported = JSON.parse(
			await reader.export("many-summaries", "json", false),
		);
		expect(
			exported.compactions.map((record: { id: string }) => record.id),
		).toEqual(ids);
		await reader.rollbackCompaction("many-summaries", ids[3]);
		await reader.rollbackCompaction("many-summaries", ids[2]);
		expect((await reader.get("many-summaries"))?.activeCompactionId).toBe(
			ids[1],
		);
		await reader.rollbackCompaction("many-summaries", ids[1]);
		expect((await reader.get("many-summaries"))?.activeCompactionId).toBe(
			ids[0],
		);
	});

	it("settles a large chat: a later daemon start or background usage record changes nothing", async () => {
		const { root, path } = await temporaryStore("hitchquill-settles-");
		const writer = new SessionStore(path, {
			activeSessionTargetBytes: 10_000_000,
		});
		await writer.beginRun("atlas", "run-1", "Plan the Atlas launch");
		await writer.rename("atlas", "Atlas launch");
		for (let index = 0; index < 80; index++) {
			await writer.addMessage("atlas", {
				role: index % 2 ? "assistant" : "user",
				content: `step ${index} ${"x".repeat(900)}`,
				runId: "run-1",
			});
		}
		await writer.updateRun("atlas", "run-1", "completed");
		const usage = (index: number) => ({
			inputTokens: 2_000 + index,
			outputTokens: 500,
			modelCalls: 1,
			model: "small-model",
			calls: [{ inputTokens: 2_000 + index, outputTokens: 500 }],
		});
		// Small enough that the chat is too big for the startup sweep and is
		// archived the first time it is read, as a real oversized chat is.
		const options = {
			activeSessionTargetBytes: 40_000,
			startupRecoveryMaxSessionBytes: 20_000,
		};
		const activePath = join(root, "sessions", "atlas.json");
		const historyDir = join(root, "sessions", "atlas.history");
		const snapshot = async () => ({
			file: await readFile(activePath, "utf8"),
			segments: (await readdir(historyDir).catch(() => [])).sort(),
		});

		// First start: the chat is deferred, then archived when it is opened.
		const first = new SessionStore(path, options);
		await first.recoverInterrupted();
		expect(first.deferredRecoverySessionIds()).toEqual(["atlas"]);
		const opened = await first.get("atlas");
		expect(opened?.historySegments?.length).toBeGreaterThan(0);
		const settled = await snapshot();

		// Second start: nothing is left to do, so nothing is written.
		const second = new SessionStore(path, options);
		await second.recoverInterrupted();
		await second.get("atlas");
		expect(await snapshot()).toEqual(settled);

		// Background helpers (the memory learner) record their usage without
		// making the chat look changed, and the chat, now just under its limit,
		// is not archived again a message at a time.
		const before = await second.get("atlas");
		for (let index = 0; index < 10; index++)
			await second.recordAuxiliaryRunUsage(
				"atlas",
				"run-1",
				"memory-learn",
				usage(index),
				{ background: true },
			);
		const after = await new SessionStore(path, options).get("atlas");
		expect(after?.updatedAt).toBe(before?.updatedAt);
		expect(after?.runs[0]?.updatedAt).toBe(before?.runs[0]?.updatedAt);
		expect(after?.runs[0]?.auxiliaryUsages).toHaveLength(10);
		expect(after?.historySegments).toEqual(before?.historySegments);
		expect(after?.historySummary).toEqual(before?.historySummary);
		expect(after?.messages).toHaveLength(before?.messages.length ?? -1);
		expect((await snapshot()).segments).toEqual(settled.segments);
	});

	it("streams an encrypted oversized chat into resumable checkpoints", async () => {
		const { root, path } = await temporaryStore("hitchquill-stream-migration-");
		const common = { encryptionKey: "stream-migration-test-key" };
		const writer = new SessionStore(path, {
			...common,
			activeSessionTargetBytes: 100_000,
		});
		await writer.beginRun("oversized", "run-1", "Exact original prompt");
		await writer.rename("oversized", "Preserved chat title");
		for (let index = 0; index < 40; index++) {
			await writer.addMessage("oversized", {
				role: "assistant",
				content: `answer ${index} ${"x".repeat(800)}`,
				runId: "run-1",
			});
		}
		await writer.updateRun("oversized", "run-1", "interrupted");
		const activePath = join(root, "sessions", "oversized.json");
		const originalSize = (await stat(activePath)).size;
		expect(originalSize).toBeGreaterThan(25_000);
		const reader = new SessionStore(path, {
			...common,
			maxReadableSessionBytes: 25_000,
			migrateOversizedSessions: true,
			activeSessionTargetBytes: 2_500,
			historyChunkBytes: 2_000,
		});
		const active = await reader.get("oversized");
		expect(active?.title).toBe("Preserved chat title");
		expect(active?.historySummary?.text).toContain("Exact original prompt");
		expect(active?.historySegments?.length).toBeGreaterThan(0);
		expect((await stat(activePath)).size).toBeLessThan(originalSize);
		const files = await readdir(join(root, "sessions"));
		expect(
			files.some((name) =>
				name.startsWith("oversized.json.pre-stream-migration-"),
			),
		).toBe(true);
		expect(await reader.resumablePrompt("oversized", "run-1")).toBe(
			"Exact original prompt",
		);
		const exported = JSON.parse(
			await reader.export("oversized", "json", false),
		);
		expect(exported.messages).toHaveLength(41);
		expect(exported.messages[0]?.content).toBe("Exact original prompt");
	});

	it("streams old compaction records while retaining the active summary", async () => {
		const { root, path } = await temporaryStore(
			"hitchquill-stream-compactions-",
		);
		const common = { encryptionKey: "stream-compactions-test-key" };
		const writer = new SessionStore(path, {
			...common,
			activeSessionTargetBytes: 200_000,
		});
		await writer.addMessage("summaries", { role: "user", content: "initial" });
		await writer.addMessage("summaries", {
			role: "assistant",
			content: "answer",
		});
		const ids: string[] = [];
		for (let index = 0; index < 10; index++) {
			await writer.addMessage("summaries", {
				role: "user",
				content: `prompt ${index}`,
			});
			await writer.addMessage("summaries", {
				role: "assistant",
				content: `answer ${index}`,
			});
			const record = await writer.previewCompaction("summaries", {
				targetTokens: 1_500,
				minRecentTurns: 1,
				kind: "provider-summary",
				content: `summary ${index} ${"y".repeat(3_000)}`,
			});
			ids.push(record.id);
			await writer.approveCompaction("summaries", record.id);
		}
		const file = join(root, "sessions", "summaries.json");
		expect((await stat(file)).size).toBeGreaterThan(35_000);
		const reader = new SessionStore(path, {
			...common,
			maxReadableSessionBytes: 35_000,
			migrateOversizedSessions: true,
			activeSessionTargetBytes: 8_000,
			historyChunkBytes: 2_000,
		});
		const session = await reader.get("summaries");
		expect(session?.activeCompactionId).toBe(ids.at(-1));
		expect(session?.compactionSegments?.length).toBeGreaterThan(0);
		const exported = JSON.parse(
			await reader.export("summaries", "json", false),
		);
		expect(
			exported.compactions.map((record: { id: string }) => record.id),
		).toEqual(ids);
	});

	it("keeps the recent messages when the rest of the file is over the limit by itself", async () => {
		const { path } = await temporaryStore("hitchquill-overhead-checkpoint-");
		const store = new SessionStore(path, {
			encryptionKey: "overhead-test-key",
			historyChunkBytes: 1_000,
			activeSessionTargetBytes: 4_000,
		});
		await store.beginRun("busy", "run-1", "Original prompt");
		for (let index = 0; index < 6; index++) {
			await store.addMessage("busy", {
				role: "assistant",
				content: `step ${index} ${"x".repeat(300)}`,
				runId: "run-1",
			});
		}
		const session = await store.get("busy");
		if (!session) throw new Error("missing session");
		// Run usage records and the segment index can outgrow the limit alone.
		session.runs[0] = {
			...session.runs[0]!,
			diagnostics: "y".repeat(6_000),
		} as (typeof session.runs)[number];
		const before = session.messages.length;
		await (
			store as unknown as {
				checkpointSessionUnsafe(value: typeof session): Promise<boolean>;
			}
		).checkpointSessionUnsafe(session);
		// More than one message stays, not just the newest.
		expect(session.messages.length).toBeGreaterThan(2);
		expect(session.messages.length).toBeLessThanOrEqual(before);
		expect(session.messages.at(-1)?.content).toContain("step 5");
	});

	it("archives a single oversized message but can still resume its exact prompt", async () => {
		const { path } = await temporaryStore(
			"hitchquill-single-message-checkpoint-",
		);
		const options = {
			encryptionKey: "single-message-test-key",
			historyChunkBytes: 1_000,
			activeSessionTargetBytes: 2_500,
			startupRecoveryMaxSessionBytes: 1_000,
		};
		const prompt = `Investigate ${"z".repeat(8_000)}`;
		const writer = new SessionStore(path, options);
		await writer.beginRun("single", "run-1", prompt);
		const reopened = new SessionStore(path, options);
		await reopened.recoverInterrupted();
		const session = await reopened.get("single");
		expect(session?.messages[0]?.metadata?.archivedContent).toBe(true);
		expect(await reopened.resumablePrompt("single", "run-1")).toBe(prompt);
		const exported = JSON.parse(await reopened.export("single", "json", false));
		expect(exported.messages).toHaveLength(1);
		expect(exported.messages[0]?.content).toBe(prompt);
	});

	it("keeps other chats listable when one legacy file exceeds the migration ceiling", async () => {
		const { path } = await temporaryStore("hitchquill-oversized-list-");
		const writer = new SessionStore(path, {
			encryptionKey: "oversized-list-key",
			activeSessionTargetBytes: 100_000,
		});
		await writer.beginRun("huge", "huge-run", "x".repeat(25_000));
		await writer.beginRun("healthy", "healthy-run", "Find healthy chat");
		const reader = new SessionStore(path, {
			encryptionKey: "oversized-list-key",
			maxReadableSessionBytes: 20_000,
		});
		expect((await reader.list()).map((session) => session.id)).toEqual([
			"healthy",
		]);
		expect(
			(await reader.list({ query: "Find healthy chat" })).map(
				(session) => session.id,
			),
		).toEqual(["healthy"]);
		await expect(reader.get("huge")).rejects.toThrow(
			/configured active-file ceiling/,
		);
	});

	it("edits the pictures of a queued message, and still needs words or a picture", async () => {
		const { store } = await temporaryStore("hitchquill-steering-images-");
		await store.beginRun("steer", "active", "initial");
		const picture = (id: string) => ({
			id,
			mimeType: "image/png" as const,
			dataBase64: `data-${id}`,
			name: `${id}.png`,
		});
		await store.enqueueSteering({
			sessionId: "steer",
			context: [],
			criteria: [],
			maxFixIterations: 0,
			id: "m1",
			runId: "r1",
			prompt: "look at this",
			images: [picture("a"), picture("b")],
		});
		const images = async () =>
			(await store.listSteering("steer"))[0]?.images.map((image) => image.id);
		// Editing only the words keeps the pictures.
		await store.updateSteering("steer", "m1", "look again");
		expect(await images()).toEqual(["a", "b"]);
		// Taking one off and adding another replaces the set.
		await store.updateSteering("steer", "m1", "look again", undefined, [
			picture("b"),
			picture("c"),
		]);
		expect(await images()).toEqual(["b", "c"]);
		// Pictures alone are a message.
		await store.updateSteering("steer", "m1", "", undefined, [picture("c")]);
		expect((await store.listSteering("steer"))[0]?.prompt).toBe("");
		// But nothing at all is not.
		await expect(
			store.updateSteering("steer", "m1", "  ", undefined, []),
		).rejects.toThrow(/text or an image/);
		expect(await images()).toEqual(["c"]);
		// When it starts, the message that runs carries the pictures it ended with.
		await store.startNextSteering("steer");
		const session = await store.get("steer");
		expect(session?.messages.at(-1)?.images?.map((image) => image.id)).toEqual([
			"c",
		]);
	});

	it("persists, deduplicates, edits, reorders, and starts steering FIFO", async () => {
		const { path, store } = await temporaryStore("hitchquill-steering-");
		await store.beginRun("steer", "active", "initial");
		expect(await store.hasQueuedSteering("steer")).toBe(false);
		const base = {
			sessionId: "steer",
			context: [],
			criteria: [],
			maxFixIterations: 0,
		};
		await store.enqueueSteering({
			...base,
			id: "message-1",
			runId: "run-1",
			prompt: "first",
		});
		await store.enqueueSteering({
			...base,
			id: "message-2",
			runId: "run-2",
			prompt: "second",
		});
		expect(await store.hasQueuedSteering("steer")).toBe(true);
		const duplicate = await new SessionStore(path).enqueueSteering({
			...base,
			id: "message-1",
			runId: "run-1",
			prompt: "first",
		});
		expect(duplicate.created).toBe(false);
		await store.updateSteering("steer", "message-2", "second edited");
		await store.reorderSteering("steer", "message-2", 0);
		expect(
			(await store.listSteering("steer")).map((item) => item.prompt),
		).toEqual(["second edited", "first"]);
		expect(await store.startNextSteering("steer", "message-1")).toBeUndefined();
		expect((await store.listSteering("steer")).map((item) => item.id)).toEqual([
			"message-2",
			"message-1",
		]);
		expect((await store.startNextSteering("steer"))?.id).toBe("message-2");
		const session = await new SessionStore(path).get("steer");
		expect(session?.messages.at(-1)).toMatchObject({
			id: "message-2",
			content: "second edited",
			runId: "run-2",
		});
		expect(session?.runs.find((run) => run.id === "run-2")?.status).toBe(
			"running",
		);
		expect(await store.recoverInterrupted()).toBe(2);
		expect((await store.listSteering("steer")).map((item) => item.id)).toEqual([
			"message-1",
		]);
	});

	it("never deletes the legacy monolith and re-migrates idempotently if interrupted partway", async () => {
		const { root, path } = await temporaryStore("hitchquill-migration-resume-");
		await writeFile(
			path,
			JSON.stringify({
				version: SESSION_STORE_VERSION,
				sessions: {
					alpha: {
						id: "alpha",
						title: "Alpha",
						createdAt: "2026-01-01T00:00:00.000Z",
						updatedAt: "2026-01-01T00:00:00.000Z",
						rootSessionId: "alpha",
						sideChat: false,
						contextMetadata: {},
						contextLimits: {},
						compactions: [],
						messages: [
							{
								id: "m1",
								role: "user",
								content: "hi",
								createdAt: "2026-01-01T00:00:00.000Z",
							},
						],
						runs: [],
						steeringQueue: [],
					},
					beta: {
						id: "beta",
						title: "Beta",
						createdAt: "2026-01-01T00:00:00.000Z",
						updatedAt: "2026-01-01T00:00:00.000Z",
						rootSessionId: "beta",
						sideChat: false,
						contextMetadata: {},
						contextLimits: {},
						compactions: [],
						messages: [],
						runs: [],
						steeringQueue: [],
					},
				},
			}),
		);

		// Simulate a daemon that crashed after migrating "alpha" but before
		// writing the manifest (which is what marks migration complete) --
		// a fresh store must still notice the manifest is missing and redo
		// the whole migration from the untouched legacy file, rather than
		// treating the partial output as done or as a reason to give up.
		const firstAttempt = new SessionStore(path);
		await firstAttempt.get("alpha"); // triggers migration, including "beta"
		await rm(join(root, "sessions", "index.json"), { force: true });
		await rm(join(root, "sessions", "beta.json"), { force: true });

		const secondAttempt = new SessionStore(path);
		expect(await secondAttempt.get("alpha")).toMatchObject({
			title: "Alpha",
			messages: [{ content: "hi" }],
		});
		expect(await secondAttempt.get("beta")).toMatchObject({ title: "Beta" });
		expect(await secondAttempt.list()).toHaveLength(2);
		// The legacy file itself was never touched -- still there, still the
		// original pre-migration content, forever.
		expect(JSON.parse(await readFile(path, "utf8")).sessions.alpha.id).toBe(
			"alpha",
		);
	});

	it("rebuilds a corrupt manifest from the real per-session files", async () => {
		const { root, store } = await temporaryStore(
			"hitchquill-manifest-rebuild-",
		);
		await store.create({ id: "one", title: "One" });
		await store.create({ id: "two", title: "Two" });
		await writeFile(join(root, "sessions", "index.json"), "{ not json");

		const rebuilt = await new SessionStore(join(root, "sessions.json")).list();
		expect(rebuilt.map((session) => session.id).sort()).toEqual(["one", "two"]);
		expect(
			(await readdir(join(root, "sessions"))).some((name) =>
				name.includes(".corrupt-"),
			),
		).toBe(true);
	});
});

describe("agentic session state", () => {
	const limits = {
		model: "test",
		modelContextWindow: 720,
		modelOutputLimit: 120,
		maxInputTokens: 600,
		reservedOutputTokens: 120,
		compactionThresholdPercent: 65,
		compactionThresholdTokens: 390,
		targetPostCompactionTokens: 300,
		minRecentTurns: 2,
		totalAttachmentTokens: 0,
		perAttachmentTokens: 1,
		strategy: "auto" as const,
		allowProviderSummaries: false,
		sources: {},
		explanations: [],
	};

	it("reports automatic compaction with before and after token estimates", async () => {
		const { store } = await temporaryStore("hitchquill-compaction-notice-");
		for (let index = 0; index < 12; index++)
			await store.addMessage("notice", {
				role: index % 2 ? "assistant" : "user",
				content: `${index}-${"x".repeat(index < 8 ? 600 : 240)}`,
			});
		const notices: Array<{ beforeTokens: number; afterTokens: number }> = [];
		await store.prepareReplay("notice", {
			limits,
			onCompaction: (info) => notices.push(info),
		});
		expect(notices).toHaveLength(1);
		expect(notices[0]?.beforeTokens).toBeGreaterThan(
			notices[0]?.afterTokens ?? 0,
		);
		// Replaying again reuses the active compaction: no second notice.
		await store.prepareReplay("notice", {
			limits,
			onCompaction: (info) => notices.push(info),
		});
		expect(notices).toHaveLength(1);
	});

	it("compacts on demand and refuses when nothing is compactable", async () => {
		const { store } = await temporaryStore("hitchquill-compact-now-");
		await store.addMessage("short", { role: "user", content: "hi" });
		await expect(
			store.compactNow("short", { targetTokens: 100, minRecentTurns: 1 }),
		).rejects.toThrow("Nothing to compact");
		for (let index = 0; index < 8; index++)
			await store.addMessage("long", {
				role: index % 2 ? "assistant" : "user",
				content: `${index} ${"y".repeat(400)}`,
			});
		const result = await store.compactNow("long", {
			targetTokens: 60,
			minRecentTurns: 1,
		});
		expect(result.afterTokens).toBeLessThan(result.beforeTokens);
		expect((await store.get("long"))?.activeCompactionId).toBe(
			result.record.id,
		);
	});

	it("compacts a chat that is one huge turn by keeping fewer recent turns", async () => {
		const { store } = await temporaryStore("hitchquill-one-huge-turn-");
		await store.beginRun("huge", "run-1", "do the work", { messageId: "u1" });
		for (let index = 0; index < 10; index++)
			await store.addMessage("huge", {
				role: "assistant",
				content: `step ${index} ${"z".repeat(600)}`,
				runId: "run-1",
			});
		await store.updateRun("huge", "run-1", "cancelled");

		// Manual compaction used to refuse: the one user turn was all "recent".
		const result = await store.compactNow("huge", {
			targetTokens: 100,
			minRecentTurns: 2,
		});
		expect(result.afterTokens).toBeLessThan(result.beforeTokens);

		// Automatic compaction falls back the same way.
		const { store: auto } = await temporaryStore(
			"hitchquill-one-huge-turn-auto-",
		);
		await auto.beginRun("huge", "run-1", "do the work", { messageId: "u1" });
		for (let index = 0; index < 10; index++)
			await auto.addMessage("huge", {
				role: "assistant",
				content: `step ${index} ${"z".repeat(600)}`,
				runId: "run-1",
			});
		await auto.updateRun("huge", "run-1", "cancelled");
		await auto.prepareReplay("huge", { limits });
		expect((await auto.get("huge"))?.activeCompactionId).toBeDefined();
	});

	it("still refuses to compact a small chat with nothing before its recent turns", async () => {
		const { store } = await temporaryStore("hitchquill-small-no-fallback-");
		await store.addMessage("tiny", { role: "user", content: "hi" });
		await expect(
			store.compactNow("tiny", { targetTokens: 100, minRecentTurns: 2 }),
		).rejects.toThrow("Nothing to compact");
	});

	it("persists the run plan and moves next-step steering into the active run", async () => {
		const { store } = await temporaryStore("hitchquill-next-step-");
		await store.beginRun("s", "active", "Do the work");
		await store.recordRunPlan("s", "active", {
			items: [{ id: "1", text: "Read", status: "in_progress" }],
			updatedAt: "2026-10-20T00:00:00.000Z",
		});
		const base = {
			sessionId: "s",
			context: [],
			images: [],
			criteria: [],
			maxFixIterations: 0,
			permissionMode: "review" as const,
		};
		await store.enqueueSteering({
			...base,
			id: "later",
			runId: "queued-later",
			prompt: "after the run",
		});
		await store.enqueueSteering({
			...base,
			id: "now",
			runId: "queued-now",
			prompt: "also check the README",
		});
		await store.updateSteering("s", "now", "also check README", "next_step");
		const taken = await store.takeNextStepSteering("s", "active");
		expect(taken.map((message) => message.id)).toEqual(["now"]);
		const session = await store.get("s");
		expect(session?.steeringQueue.map((message) => message.id)).toEqual([
			"later",
		]);
		expect(session?.runs.map((run) => run.id)).toEqual([
			"active",
			"queued-later",
		]);
		expect(session?.runs[0]?.plan?.items[0]?.text).toBe("Read");
		expect(session?.messages.at(-1)).toMatchObject({
			id: "now",
			role: "user",
			content: "also check README",
			runId: "active",
			metadata: { steeredMidTurn: true },
		});
		expect(await store.takeNextStepSteering("s", "active")).toEqual([]);
	});

	it("rewinds in place, archives the dropped tail and rolls back its compaction", async () => {
		const { store } = await temporaryStore("hitchquill-rewind-");
		await store.beginRun("r", "run-1", "first", { messageId: "u1" });
		await store.addMessage("r", {
			role: "assistant",
			content: "one",
			runId: "run-1",
		});
		await store.updateRun("r", "run-1", "completed");
		await store.beginRun("r", "run-2", "second", { messageId: "u2" });
		await store.addMessage("r", {
			role: "assistant",
			content: "two",
			runId: "run-2",
		});
		await store.updateRun("r", "run-2", "completed");
		const compaction = await store.compactNow("r", {
			targetTokens: 50,
			minRecentTurns: 0,
		});
		expect(compaction.record.sourceMessageIds).toContain("u2");
		await expect(store.rewind("r", "missing")).rejects.toThrow(
			"not in the active transcript",
		);
		const result = await store.rewind("r", "u2", {
			restoreCode: true,
			restoredFiles: ["a.txt"],
		});
		expect(result.removed.map((message) => message.content)).toEqual([
			"second",
			"two",
		]);
		expect(result.runIds).toEqual(["run-2"]);
		const session = await store.get("r");
		expect(session?.id).toBe("r");
		expect(session?.messages.map((message) => message.content)).toEqual([
			"first",
			"one",
		]);
		expect(session?.runs.map((run) => run.id)).toEqual(["run-1"]);
		expect(session?.activeCompactionId).toBeUndefined();
		expect(session?.rewinds?.[0]).toMatchObject({
			toMessageId: "u2",
			restoreCode: true,
			restoredFiles: ["a.txt"],
			runIds: ["run-2"],
		});
		expect(session?.rewinds?.[0]?.messages).toHaveLength(2);
	});
});

describe("session store without encryption", () => {
	const key = Buffer.alloc(32, 9).toString("base64");

	it("writes plain JSON even when a key is given, and needs no key to read it back", async () => {
		const { root, path } = await temporaryStore("hitchquill-plain-");
		const store = new SessionStore(path, {
			encryptionKey: key,
			encryptWrites: false,
		});
		await store.addMessage("chat", {
			role: "user",
			content: "readable transcript body",
		});
		const disk = await readFile(join(root, "sessions", "chat.json"), "utf8");
		expect(disk).not.toContain("hitchquill-encrypted-session-store");
		expect(disk).toContain("readable transcript body");
		const manifest = await readFile(
			join(root, "sessions", "index.json"),
			"utf8",
		);
		expect(manifest).not.toContain("hitchquill-encrypted-session-store");

		// No key at all, no recovery menu: it just opens.
		const keyless = new SessionStore(path, { encryptWrites: false });
		expect((await keyless.get("chat"))?.messages[0]?.content).toBe(
			"readable transcript body",
		);
	});

	it("does not need a key for a brand-new store", async () => {
		const { path } = await temporaryStore("hitchquill-plain-new-");
		const store = new SessionStore(path, { encryptWrites: false });
		await store.open();
		await store.addMessage("fresh", { role: "user", content: "first" });
		expect((await store.get("fresh"))?.messages).toHaveLength(1);
	});

	it("reads a chat an earlier version encrypted and saves it back as plain JSON", async () => {
		const { root, path } = await temporaryStore("hitchquill-plain-legacy-");
		const legacy = new SessionStore(path, { encryptionKey: key });
		await legacy.addMessage("old", {
			role: "user",
			content: "saved while encrypted",
		});
		const file = join(root, "sessions", "old.json");
		expect(await readFile(file, "utf8")).toContain(
			"hitchquill-encrypted-session-store",
		);

		const store = new SessionStore(path, {
			encryptionKey: key,
			encryptWrites: false,
		});
		expect((await store.get("old"))?.messages[0]?.content).toBe(
			"saved while encrypted",
		);
		await store.addMessage("old", { role: "assistant", content: "and now" });
		const rewritten = await readFile(file, "utf8");
		expect(rewritten).not.toContain("hitchquill-encrypted-session-store");
		expect(rewritten).toContain("saved while encrypted");
		expect(rewritten).toContain("and now");

		// Once rewritten it opens with no key.
		const keyless = new SessionStore(path, { encryptWrites: false });
		expect((await keyless.get("old"))?.messages).toHaveLength(2);
	});

	it("opens a chat Tandem encrypted, with Tandem's format and key id", async () => {
		const { root, path } = await temporaryStore("hitchquill-tandem-encrypted-");
		const writer = new SessionStore(path, { encryptionKey: key });
		await writer.addMessage("tandem", {
			role: "user",
			content: "written by Tandem",
		});
		const file = join(root, "sessions", "tandem.json");
		const envelope = JSON.parse(await readFile(file, "utf8"));
		envelope.format = "tandem-encrypted-session-store";
		envelope.metadata.keyId = createHash("sha256")
			.update("tandem-session-store-key-id-v1\0")
			.update(Buffer.from(key, "base64"))
			.digest("hex")
			.slice(0, 32);
		await writeFile(file, JSON.stringify(envelope));

		const store = new SessionStore(path, {
			encryptionKey: key,
			encryptWrites: false,
		});
		expect((await store.get("tandem"))?.messages[0]?.content).toBe(
			"written by Tandem",
		);
	});

	it("still cannot open an encrypted chat without the key, and leaves it alone", async () => {
		const { root, path } = await temporaryStore("hitchquill-plain-nokey-");
		await new SessionStore(path, { encryptionKey: key }).addMessage("locked", {
			role: "user",
			content: "private",
		});
		const file = join(root, "sessions", "locked.json");
		const before = await readFile(file, "utf8");
		await expect(
			new SessionStore(path, { encryptWrites: false }).get("locked"),
		).rejects.toMatchObject({ code: "SESSION_STORE_KEY_MISSING" });
		expect(await readFile(file, "utf8")).toBe(before);
	});

	it("does not seal the manifest when it is not encrypting", async () => {
		const { root, path } = await temporaryStore("hitchquill-plain-seal-");
		const store = new SessionStore(path, {
			encryptionKey: key,
			encryptWrites: false,
		});
		await store.create({ id: "one" });
		await store.seal();
		expect(
			await readFile(join(root, "sessions", "index.json"), "utf8"),
		).not.toContain("hitchquill-encrypted-session-store");
	});
});
