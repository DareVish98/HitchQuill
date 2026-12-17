import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/session-store.js";

type Internals = {
	sessionFilePath(id: string): string;
	withFileLock<T>(path: string, operation: () => Promise<T>): Promise<T>;
};

describe("the queued-message count the health view asks for", () => {
	it("is answered without waiting for the chat's lock or reading its transcript", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-steering-count-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await store.beginRun("busy", "run-1", "work");
		await store.enqueueSteering({
			id: "m1",
			runId: "r2",
			sessionId: "busy",
			prompt: "next",
			context: [],
			criteria: [],
			maxFixIterations: 0,
		});
		const internals = store as unknown as Internals;
		// The chat is being written to (its lock is held), as it is in the middle
		// of a run. Asking for the count used to queue behind that.
		const answer = await internals.withFileLock(
			internals.sessionFilePath("busy"),
			() =>
				Promise.race([
					store.steeringCount("busy"),
					new Promise<string>((resolve) =>
						setTimeout(() => resolve("waited"), 500),
					),
				]),
		);
		expect(answer).toBe(1);
	}, 20_000);

	it("follows the queue as it changes", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-steering-count-"));
		const store = new SessionStore(join(root, "sessions.json"));
		await store.beginRun("chat", "run-1", "work");
		expect(await store.steeringCount("chat")).toBe(0);
		await store.enqueueSteering({
			id: "m1",
			runId: "r2",
			sessionId: "chat",
			prompt: "a",
			context: [],
			criteria: [],
			maxFixIterations: 0,
		});
		await store.enqueueSteering({
			id: "m2",
			runId: "r3",
			sessionId: "chat",
			prompt: "b",
			context: [],
			criteria: [],
			maxFixIterations: 0,
		});
		expect(await store.steeringCount("chat")).toBe(2);
		// A chat nobody has touched yet is read once, then remembered.
		expect(
			await new SessionStore(join(root, "sessions.json")).steeringCount("chat"),
		).toBe(2);
	});
});
