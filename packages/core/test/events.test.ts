import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const writes = vi.hoisted(() => ({ count: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...original,
		writeFile: ((...args: Parameters<typeof original.writeFile>) => {
			writes.count++;
			return original.writeFile(...args);
		}) as typeof original.writeFile,
	};
});

import { DurableEventStore } from "../src/events.js";

let path: string;

beforeEach(async () => {
	writes.count = 0;
	path = join(await mkdtemp(join(tmpdir(), "events-")), "events.json");
});
afterEach(() => vi.useRealTimers());

const event = (n: number) => [{ type: "note", payload: { n } }];

/** What a fresh process would see on disk. */
async function onDisk(): Promise<number[]> {
	const page = await new DurableEventStore(path).read<{ n: number }>(
		"stream",
		0,
		1_000,
	);
	return page.events.map((item) => item.payload.n);
}

describe("DurableEventStore writes", () => {
	it("has every event on disk when a durable append returns", async () => {
		const store = new DurableEventStore(path);
		await store.append("stream", "c1", event(1));
		expect(await onDisk()).toEqual([1]);
		await store.append("stream", "c2", event(2));
		expect(await onDisk()).toEqual([1, 2]);
		expect(await new DurableEventStore(path).verify("stream")).toEqual({
			valid: true,
			sequence: 2,
		});
	});

	it("shares writes between appends made at the same time", async () => {
		const store = new DurableEventStore(path);
		await Promise.all(
			Array.from({ length: 50 }, (_, i) =>
				store.append("stream", `c${i}`, event(i)),
			),
		);
		// One write for the first, one follow-up for everyone who arrived meanwhile.
		expect(writes.count).toBeLessThanOrEqual(3);
		const stored = await onDisk();
		expect(stored).toHaveLength(50);
		expect([...stored].sort((a, b) => a - b)).toEqual(
			Array.from({ length: 50 }, (_, i) => i),
		);
		expect((await new DurableEventStore(path).verify("stream")).valid).toBe(
			true,
		);
	});

	it("does not write for a lazy append, which is readable at once", async () => {
		const store = new DurableEventStore(path);
		await store.append("stream", "c1", event(1), { lazy: true });
		expect(writes.count).toBe(0);
		const page = await store.read<{ n: number }>("stream");
		expect(page.events.map((item) => item.payload.n)).toEqual([1]);
	});

	it("writes lazy appends together, within a second", async () => {
		vi.useFakeTimers();
		const store = new DurableEventStore(path);
		for (let i = 0; i < 20; i++)
			await store.append("stream", `c${i}`, event(i), { lazy: true });
		expect(writes.count).toBe(0);
		await vi.advanceTimersByTimeAsync(1_100);
		vi.useRealTimers();
		await store.flush();
		expect(writes.count).toBe(1);
		expect(await onDisk()).toHaveLength(20);
	});

	it("writes earlier lazy appends along with the next durable one", async () => {
		const store = new DurableEventStore(path);
		await store.append("stream", "c1", event(1), { lazy: true });
		await store.append("stream", "c2", event(2), { lazy: true });
		await store.append("stream", "c3", event(3));
		expect(await onDisk()).toEqual([1, 2, 3]);
		expect(writes.count).toBe(1);
	});

	it("flush writes what is waiting, and does nothing when nothing is", async () => {
		const store = new DurableEventStore(path);
		await store.flush();
		expect(writes.count).toBe(0);
		await store.append("stream", "c1", event(1), { lazy: true });
		await store.flush();
		expect(await onDisk()).toEqual([1]);
		await store.flush();
		expect(writes.count).toBe(1);
	});

	it("records a repeated command once", async () => {
		const store = new DurableEventStore(path);
		const [first, again] = await Promise.all([
			store.append("stream", "same", event(1)),
			store.append("stream", "same", event(1)),
		]);
		expect(first.duplicate).toBe(false);
		expect(again.duplicate).toBe(true);
		expect(await onDisk()).toEqual([1]);
	});

	it("keeps sequence numbers unbroken when lazy and durable appends mix", async () => {
		const store = new DurableEventStore(path);
		await Promise.all([
			store.append("stream", "a", event(1), { lazy: true }),
			store.append("stream", "b", event(2)),
			store.append("stream", "c", event(3), { lazy: true }),
			store.append("stream", "d", event(4)),
		]);
		await store.flush();
		const page = await new DurableEventStore(path).read("stream", 0, 100);
		expect(page.events.map((item) => item.sequence)).toEqual([1, 2, 3, 4]);
		expect(page.gap).toBeNull();
	});

	it("takes a snapshot that survives a restart", async () => {
		const store = new DurableEventStore(path);
		await store.append("stream", "c1", event(1));
		await store.snapshot("stream", 1, { total: 1 });
		const reopened = new DurableEventStore(path);
		const replayed = await reopened.replay<{ total?: number }>(
			"stream",
			(state) => state,
			{},
		);
		expect(replayed.state).toEqual({ total: 1 });
	});
});
