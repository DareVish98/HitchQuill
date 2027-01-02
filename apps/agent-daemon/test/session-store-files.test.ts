import { randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/session-store.js";

type Internals = {
	saveJsonAtomic(path: string, value: unknown): Promise<number>;
	withFileLock<T>(path: string, operation: () => Promise<T>): Promise<T>;
};

async function store() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-store-files-"));
	const path = join(root, "sessions.json");
	return { root, path, store: new SessionStore(path) };
}

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

describe("temporary copies of the store", () => {
	it("a failed write does not leave its temporary file behind", async () => {
		const { root, store: instance } = await store();
		const target = join(root, "sessions", "a-directory");
		await mkdir(target, { recursive: true });
		await expect(
			(instance as unknown as Internals).saveJsonAtomic(target, { a: 1 }),
		).rejects.toThrow();
		const left = (await readdir(join(root, "sessions"))).filter((name) =>
			name.endsWith(".tmp"),
		);
		expect(left).toEqual([]);
	});

	it("startup removes old copies whose writer is gone, and nothing recent", async () => {
		const { root, store: instance } = await store();
		const sessions = join(root, "sessions");
		await mkdir(sessions, { recursive: true });
		const copy = (dir: string, base: string, pid: number) =>
			join(dir, `${base}.${pid}.${randomUUID()}.tmp`);
		const deadPid = 2_147_000_000;
		const oldDead = copy(sessions, "abc.json", deadPid);
		const oldDeadLegacy = copy(root, "sessions.json", deadPid);
		const recentDead = copy(sessions, "def.json", deadPid);
		const oldAlive = copy(sessions, "ghi.json", process.pid);
		const someoneElses = copy(root, "agent-events.json", deadPid);
		for (const path of [
			oldDead,
			oldDeadLegacy,
			recentDead,
			oldAlive,
			someoneElses,
		])
			await writeFile(path, "x".repeat(100));
		for (const path of [oldDead, oldDeadLegacy, oldAlive, someoneElses])
			await utimes(path, hoursAgo(2), hoursAgo(2));

		await instance.recoverInterrupted();

		const exists = (path: string) =>
			stat(path).then(
				() => true,
				() => false,
			);
		expect(await exists(oldDead)).toBe(false);
		expect(await exists(oldDeadLegacy)).toBe(false);
		// Too new to be sure it is abandoned.
		expect(await exists(recentDead)).toBe(true);
		// Its writer is alive (this process) and it is only two hours old.
		expect(await exists(oldAlive)).toBe(true);
		// A file another component wrote is never ours to delete.
		expect(await exists(someoneElses)).toBe(true);
	});
});

describe("the session lock", () => {
	it("is touched while its holder works, so a slow holder never looks abandoned", async () => {
		const { root, store: instance } = await store();
		instance.lockHeartbeatMs = 40;
		const target = join(root, "sessions", "slow.json");
		await mkdir(join(root, "sessions"), { recursive: true });
		const lockPath = `${target}.lock`;
		const age = await (instance as unknown as Internals).withFileLock(
			target,
			async () => {
				// Make the lock look an hour old, as if the holder had been working
				// for that long without anything touching it.
				await utimes(lockPath, hoursAgo(1), hoursAgo(1));
				await new Promise((resolve) => setTimeout(resolve, 250));
				return Date.now() - (await stat(lockPath)).mtimeMs;
			},
		);
		// Before: still an hour old, i.e. open to being removed from under it.
		expect(age).toBeLessThan(5_000);
	});
});

describe("a large chat kept in memory", () => {
	const words = "x".repeat(100_000);
	const large = async () => {
		const made = await store();
		const { id } = await made.store.create({});
		for (let n = 0; n < 30; n++)
			await made.store.addMessage(id, { role: "user", content: words });
		return { ...made, id };
	};

	it("is read again once another daemon has changed it", async () => {
		const { path, store: instance, id } = await large();
		expect((await instance.get(id))?.messages).toHaveLength(30);
		await new SessionStore(path).addMessage(id, {
			role: "user",
			content: "from elsewhere",
		});
		expect((await instance.get(id))?.messages.at(-1)?.content).toBe(
			"from elsewhere",
		);
	});

	it("forgets a change that never reached the disk", async () => {
		const { store: instance, id } = await large();
		const internals = instance as unknown as {
			saveTextAtomic: (...args: unknown[]) => Promise<unknown>;
		};
		const save = internals.saveTextAtomic;
		internals.saveTextAtomic = async () => {
			throw new Error("disk full");
		};
		await expect(instance.rename(id, "Never saved")).rejects.toThrow(
			"disk full",
		);
		internals.saveTextAtomic = save;
		expect((await instance.get(id))?.title).toBe("New conversation");
	});

	it("keeps its caller's copy apart from its own", async () => {
		const { store: instance, id } = await large();
		const copy = await instance.get(id);
		if (copy) copy.messages.length = 0;
		expect((await instance.get(id))?.messages).toHaveLength(30);
	});
});
