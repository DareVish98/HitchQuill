import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transform } from "../../../node_modules/esbuild/lib/main.js";

const source = await readFile(
	new URL("../extension/src/draftStore.ts", import.meta.url),
	"utf8",
);
const compiled = await transform(source, {
	loader: "ts",
	format: "esm",
	target: "node20",
});
const { DraftChatStore } = await import(
	`data:text/javascript;base64,${Buffer.from(compiled.code).toString("base64")}`
);

class MemorySecrets {
	values = new Map();
	writes = 0;

	get(key) {
		return Promise.resolve(this.values.get(key));
	}

	store(key, value) {
		this.writes++;
		this.values.set(key, value);
		return Promise.resolve();
	}
}

test("creates four independent blank chats without daemon state", async () => {
	const secrets = new MemorySecrets();
	const store = new DraftChatStore(secrets);
	const drafts = await Promise.all(
		Array.from({ length: 4 }, () =>
			store.create({ model: "fake-model", profile: "fake" }),
		),
	);

	assert.equal(new Set(drafts.map((draft) => draft.id)).size, 4);
	assert.ok(drafts.every((draft) => !draft.sessionId));
	assert.ok(drafts.every((draft) => draft.open && draft.composer === ""));
	assert.equal((await store.list()).length, 4);
});

test("restores encrypted extension draft state with composer metadata", async () => {
	const secrets = new MemorySecrets();
	const first = new DraftChatStore(secrets);
	const draft = await first.create({
		model: "coder",
		profile: "local",
		mode: "Plan",
		composer: "Keep this local draft",
		viewColumn: 3,
	});
	await first.update(draft.id, {
		pinned: true,
		workspaceSelected: true,
		activeWorktreeRoot: "/repo/.claude/worktrees/active-chat",
	});

	const restored = await new DraftChatStore(secrets).get(draft.id);
	assert.deepEqual(restored, {
		...restored,
		id: draft.id,
		model: "coder",
		profile: "local",
		mode: "Plan",
		composer: "Keep this local draft",
		viewColumn: 3,
		pinned: true,
		workspaceSelected: true,
		activeWorktreeRoot: "/repo/.claude/worktrees/active-chat",
	});
});

test("first-send binding preserves local draft identity and history", async () => {
	const store = new DraftChatStore(new MemorySecrets());
	const draft = await store.create({
		model: "fake",
		profile: "fake",
		history: [
			{
				id: "message-one",
				role: "user",
				text: "deterministic fake prompt",
				createdAt: new Date(0).toISOString(),
			},
		],
		viewColumn: 2,
	});
	const bound = await store.bind(draft.id, draft.id);

	assert.equal(bound.id, draft.id);
	assert.equal(bound.sessionId, draft.id);
	assert.equal(bound.history[0].id, "message-one");
	assert.equal(bound.viewColumn, 2);
});

test("concurrent draft updates serialize without cross-chat collisions", async () => {
	const store = new DraftChatStore(new MemorySecrets());
	const [one, two] = await Promise.all([
		store.create({ model: "one", profile: "local" }),
		store.create({ model: "two", profile: "local" }),
	]);
	await Promise.all([
		store.update(one.id, { composer: "alpha", mode: "Ask" }),
		store.update(two.id, { composer: "beta", mode: "Debug" }),
		store.bind(one.id, one.id),
	]);

	assert.match((await store.get(one.id)).composer, /^alpha$/);
	assert.equal((await store.get(one.id)).sessionId, one.id);
	assert.match((await store.get(two.id)).composer, /^beta$/);
	assert.equal((await store.get(two.id)).sessionId, undefined);
});

test("close, reopen, and workspace reflow retain selected mixed identities", async () => {
	const store = new DraftChatStore(new MemorySecrets());
	const [one, two] = await Promise.all([
		store.create({ model: "", profile: "local" }),
		store.create({ model: "", profile: "local" }),
	]);
	await store.bind(two.id, two.id);
	await store.saveWorkspace({
		draftIds: [one.id, two.id, "running-daemon-agent"],
		layout: "grid",
		maximizedId: two.id,
	});
	await store.close(one.id);
	assert.equal((await store.get(one.id)).open, false);
	assert.equal((await store.reopenLast()).id, one.id);
	assert.deepEqual(await store.workspace(), {
		draftIds: [one.id, two.id, "running-daemon-agent"],
		layout: "grid",
		maximizedId: two.id,
	});
});

test("monitor layouts and presets are isolated per project", async () => {
	const secrets = new MemorySecrets();
	const alpha = new DraftChatStore(secrets, "/work/alpha");
	const alphaDraft = await alpha.create({ model: "", profile: "local" });
	const beta = new DraftChatStore(secrets, "/work/beta");
	const betaDraft = await beta.create({ model: "", profile: "local" });
	await alpha.saveWorkspace({
		draftIds: [alphaDraft.id],
		layout: "grid",
		presets: [
			{
				id: "review",
				name: "Review focus",
				draftIds: [alphaDraft.id],
				tile: { type: "leaf", id: alphaDraft.id },
			},
		],
	});
	await beta.saveWorkspace({
		draftIds: [betaDraft.id],
		layout: "auto",
	});

	const restoredAlpha = new DraftChatStore(secrets, "/work/alpha");
	const restoredBeta = new DraftChatStore(secrets, "/work/beta");
	assert.deepEqual((await restoredAlpha.workspace()).draftIds, [alphaDraft.id]);
	assert.equal(
		(await restoredAlpha.workspace()).presets[0].name,
		"Review focus",
	);
	assert.deepEqual((await restoredBeta.workspace()).draftIds, [betaDraft.id]);
	assert.equal(
		(await restoredAlpha.get(alphaDraft.id)).workspaceSelected,
		true,
	);
	assert.equal((await restoredBeta.get(betaDraft.id)).workspaceSelected, true);
});

test("draft lookup, mutation, removal, and reopen are isolated per project", async () => {
	const secrets = new MemorySecrets();
	const alpha = new DraftChatStore(secrets, "/work/alpha");
	const alphaDraft = await alpha.create({ model: "alpha", profile: "local" });
	await alpha.bind(alphaDraft.id, "shared-session");
	await alpha.close(alphaDraft.id);

	const beta = new DraftChatStore(secrets, "/work/beta");
	const betaDraft = await beta.create({ model: "beta", profile: "local" });
	await beta.close(betaDraft.id);

	assert.equal(await beta.get(alphaDraft.id), undefined);
	assert.equal(await beta.findBySessionId("shared-session"), undefined);
	assert.equal(
		await beta.update(alphaDraft.id, { title: "cross-project mutation" }),
		undefined,
	);
	await beta.remove(alphaDraft.id);
	assert.equal((await beta.reopenLast()).id, betaDraft.id);

	const restoredAlpha = new DraftChatStore(secrets, "/work/alpha");
	assert.equal(
		(await restoredAlpha.get(alphaDraft.id)).title,
		"New HitchQuill chat",
	);
	assert.equal((await restoredAlpha.reopenLast()).id, alphaDraft.id);
});

test("Agents bridge reads and updates a chat only in its specified repository", async () => {
	let persisted;
	const secrets = {
		get: async () => persisted,
		store: async (_key, value) => {
			persisted = value;
		},
	};
	const repo = new DraftChatStore(secrets, "/work/alpha");
	const agents = new DraftChatStore(secrets, undefined);
	const draft = await repo.create({ model: "m", profile: "local" });
	await repo.bind(draft.id, "daemon-session");
	assert.equal(await agents.findBySessionId("daemon-session"), undefined);
	assert.equal(
		await agents.findBySessionIdInWorkspace("daemon-session", "/work/beta"),
		undefined,
	);
	assert.equal(
		(await agents.findBySessionIdInWorkspace("daemon-session", "/work/alpha"))
			.id,
		draft.id,
	);
	await agents.updateBySessionIdInWorkspace("daemon-session", "/work/alpha", {
		multitaskEnabled: true,
	});
	const restored = new DraftChatStore(secrets, "/work/alpha");
	assert.equal(
		(await restored.findBySessionId("daemon-session")).multitaskEnabled,
		true,
	);
});

test("drafts this build can't read are kept aside before the first save", async () => {
	// Every window's drafts share one key; a corrupt or newer-version document
	// used to be overwritten by the next save, losing them all.
	const secrets = new MemorySecrets();
	const unreadable = JSON.stringify({ version: 2, drafts: [{ id: "future" }] });
	secrets.values.set("hitchquill.localDraftChats.v1", unreadable);
	const store = new DraftChatStore(secrets);
	await store.create({ model: "coder", profile: "local" });
	assert.equal(
		secrets.values.get("hitchquill.localDraftChats.v1.unreadable"),
		unreadable,
	);
	assert.equal((await store.list()).length, 1);
});

test("drafts kept in a file take over from the keychain once and never read it again", async () => {
	// Every start used to read the keychain, and macOS asked for the password
	// after each update because each build is signed differently.
	const { mkdtemp, readFile: read } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const dir = await mkdtemp(`${tmpdir()}/drafts-`);
	const file = `${dir}/draft-chats.json`;
	let reads = 0;
	const secrets = new MemorySecrets();
	const originalGet = secrets.get.bind(secrets);
	secrets.get = (key) => {
		reads++;
		return originalGet(key);
	};
	secrets.delete = (key) => {
		secrets.values.delete(key);
		return Promise.resolve();
	};
	const legacy = new DraftChatStore(new MemorySecrets());
	const draft = await legacy.create({ model: "coder", profile: "local" });
	const document = JSON.stringify({
		version: 1,
		drafts: [draft],
		closedIds: [],
	});
	secrets.values.set("hitchquill.localDraftChats.v1", document);

	const first = new DraftChatStore(secrets, undefined, file);
	assert.equal((await first.list()).length, 1, "the old drafts survive");
	assert.equal(reads, 1, "one keychain read to take over");
	assert.equal(secrets.values.has("hitchquill.localDraftChats.v1"), false);

	await first.update(draft.id, { composer: "typed after the move" });
	const second = new DraftChatStore(secrets, undefined, file);
	assert.equal((await second.get(draft.id)).composer, "typed after the move");
	assert.equal(reads, 1, "never read again once the file exists");
	assert.equal(JSON.parse(await read(file, "utf8")).drafts.length, 1);

	// A first start with nothing to take over also leaves a file behind.
	const emptyFile = `${dir}/other/draft-chats.json`;
	await new DraftChatStore(new MemorySecrets(), undefined, emptyFile).list();
	assert.equal(JSON.parse(await read(emptyFile, "utf8")).drafts.length, 0);
});

test("two windows keep each other's chats: a save never drops what another window made", async () => {
	const secrets = new MemorySecrets();
	const windowA = new DraftChatStore(secrets, "/repo");
	const windowB = new DraftChatStore(secrets, "/repo");
	const chatA = await windowA.create({
		model: "a",
		profile: "local",
		title: "chat A",
	});
	const chatB = await windowB.create({
		model: "b",
		profile: "local",
		title: "chat B",
	});

	await windowA.update(chatA.id, { title: "chat A renamed" });

	const restored = new DraftChatStore(secrets, "/repo");
	assert.equal((await restored.get(chatA.id)).title, "chat A renamed");
	assert.equal((await restored.get(chatB.id)).title, "chat B");
});

test("the same holds for the file every window really uses", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-drafts-"));
	try {
		const file = join(dir, "draft-chats.json");
		const secrets = new MemorySecrets();
		const windowA = new DraftChatStore(secrets, "/repo", file);
		const windowB = new DraftChatStore(secrets, "/repo", file);
		const chatA = await windowA.create({
			model: "a",
			profile: "local",
			title: "chat A",
		});
		const chatB = await windowB.create({
			model: "b",
			profile: "local",
			title: "chat B",
		});
		await windowA.update(chatA.id, { composer: "typing in A" });
		await windowB.update(chatB.id, { composer: "typing in B" });

		const onDisk = JSON.parse(await readFile(file, "utf8"));
		const byId = new Map(onDisk.drafts.map((draft) => [draft.id, draft]));
		assert.equal(byId.get(chatA.id).composer, "typing in A");
		assert.equal(byId.get(chatB.id).composer, "typing in B");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a chat another window changed more recently is kept over this window's stale copy", async () => {
	const secrets = new MemorySecrets();
	const windowA = new DraftChatStore(secrets, "/repo");
	const chat = await windowA.create({
		model: "a",
		profile: "local",
		title: "shared",
	});
	const other = await windowA.create({
		model: "a",
		profile: "local",
		title: "other",
	});
	const windowB = new DraftChatStore(secrets, "/repo");
	await windowB.get(chat.id);
	await new Promise((resolve) => setTimeout(resolve, 5));
	await windowB.update(chat.id, { title: "renamed in B" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	// Window A still holds "shared" as it was, and saves something else.
	await windowA.update(other.id, { title: "other renamed" });

	const restored = new DraftChatStore(secrets, "/repo");
	assert.equal((await restored.get(chat.id)).title, "renamed in B");
	assert.equal((await restored.get(other.id)).title, "other renamed");
});

test("a chat deleted in one window stays deleted when another window saves", async () => {
	const secrets = new MemorySecrets();
	const windowA = new DraftChatStore(secrets, "/repo");
	const doomed = await windowA.create({
		model: "a",
		profile: "local",
		title: "doomed",
	});
	const kept = await windowA.create({
		model: "a",
		profile: "local",
		title: "kept",
	});
	const windowB = new DraftChatStore(secrets, "/repo");
	await windowB.list();

	await windowA.remove(doomed.id);
	// Window B still has the deleted chat in memory and saves something else.
	await windowB.update(kept.id, { title: "kept, renamed" });

	const restored = new DraftChatStore(secrets, "/repo");
	assert.equal(await restored.get(doomed.id), undefined);
	assert.equal((await restored.get(kept.id)).title, "kept, renamed");
});

test("reopening a closed chat is not undone by another window's save", async () => {
	const secrets = new MemorySecrets();
	const windowA = new DraftChatStore(secrets, "/repo");
	const chat = await windowA.create({
		model: "a",
		profile: "local",
		title: "closed once",
	});
	await windowA.close(chat.id);
	const windowB = new DraftChatStore(secrets, "/repo");
	await windowB.list();

	await windowA.reopenLast();
	await windowB.create({ model: "b", profile: "local", title: "new in B" });
	await windowA.update(chat.id, { composer: "back at it" });

	const stored = JSON.parse([...secrets.values.values()][0]);
	assert.deepEqual(stored.closedIds, []);
	const restored = new DraftChatStore(secrets, "/repo");
	assert.equal((await restored.get(chat.id)).open, true);
});

test("a rejected write is logged and does not stop the saves after it", async () => {
	const secrets = new MemorySecrets();
	let rejectNext = true;
	secrets.store = async function (key, value) {
		this.writes++;
		if (rejectNext) {
			rejectNext = false;
			throw new Error("keychain locked");
		}
		this.values.set(key, value);
	};
	const errors = [];
	const originalError = console.error;
	console.error = (...args) => errors.push(args);
	try {
		const store = new DraftChatStore(secrets, "/repo");
		await assert.rejects(
			store.create({ model: "failed", profile: "local" }),
			/keychain locked/,
		);
		const good = await store.create({ model: "good", profile: "local" });
		await store.update(good.id, { composer: "persisted" });

		const restored = new DraftChatStore(secrets, "/repo");
		assert.equal((await restored.get(good.id)).composer, "persisted");
		assert.equal(errors.length, 1);
		assert.equal(errors[0][0], "Failed to persist HitchQuill draft chats");
		assert.match(errors[0][1].message, /keychain locked/);
	} finally {
		console.error = originalError;
	}
});

test("opening an existing chat leaves one draft for it, not an empty one beside it", async () => {
	const secrets = new MemorySecrets();
	const store = new DraftChatStore(secrets);
	const opened = await store.ensure("child-session", {
		model: "fake-model",
		profile: "fake",
		sessionId: "child-session",
	});
	assert.equal(opened.id, "child-session");
	assert.equal(opened.sessionId, "child-session");
	// A later save (which merges what is stored) must not bring back a draft
	// made under another id on the way.
	await store.update("child-session", { open: false });
	const drafts = await new DraftChatStore(secrets).list();
	assert.deepEqual(
		drafts.map((draft) => [draft.id, draft.sessionId]),
		[["child-session", "child-session"]],
	);
});
