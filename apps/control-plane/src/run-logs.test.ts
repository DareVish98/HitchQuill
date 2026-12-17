import { describe, expect, it } from "vitest";
import {
	InMemoryRunLogs,
	RUN_LOG_MAX_BYTES,
	RUN_LOG_MAX_CHUNK_BYTES,
} from "./run-logs.js";

const base = { tenantId: "t", runId: "r1", owner: "alice", retentionDays: 7 };

describe("the run log store", () => {
	it("numbers chunks in order and reads them back by owner only", async () => {
		const logs = new InMemoryRunLogs();
		await logs.append({ ...base, commandId: "a", text: "one\n" });
		await logs.append({ ...base, commandId: "b", text: "two\n" });
		const page = await logs.read("t", "r1", "alice", {});
		expect(page.chunks.map((c) => [c.seq, c.text])).toEqual([
			[1, "one\n"],
			[2, "two\n"],
		]);
		const stranger = await logs.read("t", "r1", "bob", {});
		expect(stranger.chunks).toEqual([]);
		const search = await logs.search("t", "r1", "bob", "one");
		expect(search.matches).toEqual([]);
		// Another tenant's task with the same id is a different task.
		expect((await logs.read("other", "r1", "alice", {})).chunks).toEqual([]);
	});

	it("keeps only the newest text within the size limit", async () => {
		const logs = new InMemoryRunLogs();
		const piece = "x".repeat(RUN_LOG_MAX_CHUNK_BYTES - 1) + "\n";
		const count = Math.ceil(RUN_LOG_MAX_BYTES / RUN_LOG_MAX_CHUNK_BYTES) + 5;
		for (let i = 0; i < count; i++)
			await logs.append({ ...base, commandId: `c${i}`, text: piece });
		const page = await logs.read("t", "r1", "alice", {
			tail: true,
			limit: 200,
		});
		const kept = page.chunks.reduce(
			(sum, c) => sum + Buffer.byteLength(c.text),
			0,
		);
		expect(kept).toBeLessThanOrEqual(RUN_LOG_MAX_BYTES);
		expect(page.chunks.at(-1)?.seq).toBe(count);
		expect(page.truncated).toBe(true);
		expect(page.first).toBeGreaterThan(1);
	});

	it("stores a repeated command id once", async () => {
		const logs = new InMemoryRunLogs();
		expect(
			(await logs.append({ ...base, commandId: "a", text: "x\n" })).duplicate,
		).toBe(false);
		expect(
			(await logs.append({ ...base, commandId: "a", text: "x\n" })).duplicate,
		).toBe(true);
		expect((await logs.read("t", "r1", "alice", {})).chunks).toHaveLength(1);
	});

	it("searches by line, ignoring case, and says when it stopped early", async () => {
		const logs = new InMemoryRunLogs();
		await logs.append({
			...base,
			commandId: "a",
			text: "Alpha\nbeta\nALPHA again\n",
		});
		const found = await logs.search("t", "r1", "alice", "alpha");
		expect(found.matches.map((m) => m.line)).toEqual(["Alpha", "ALPHA again"]);
		const capped = await logs.search("t", "r1", "alice", "alpha", 1);
		expect(capped).toMatchObject({ truncated: true });
		expect(capped.matches).toHaveLength(1);
	});

	it("deletes what has expired and nothing else", async () => {
		const logs = new InMemoryRunLogs();
		const old = new Date("2026-01-01T00:00:00Z");
		await logs.append({ ...base, commandId: "a", text: "old\n", now: old });
		await logs.append({ ...base, commandId: "b", text: "new\n" });
		expect(await logs.purge(new Date("2026-01-09T00:00:00Z"))).toBe(1);
		const left = await logs.read("t", "r1", "alice", {});
		expect(left.chunks.map((c) => c.text)).toEqual(["new\n"]);
	});
});

describe("a task's two logs", () => {
	it("numbers each log on its own and reads them apart", async () => {
		const logs = new InMemoryRunLogs();
		await logs.append({ ...base, commandId: "a1", text: "agent one\n" });
		await logs.append({
			...base,
			commandId: "p1",
			text: "pod one\n",
			stream: "pod",
		});
		await logs.append({ ...base, commandId: "a2", text: "agent two\n" });
		await logs.append({
			...base,
			commandId: "p2",
			text: "pod two\n",
			stream: "pod",
		});
		const activity = await logs.read("t", "r1", "alice", {});
		expect(activity.chunks.map((c) => [c.seq, c.text])).toEqual([
			[1, "agent one\n"],
			[2, "agent two\n"],
		]);
		const pod = await logs.read("t", "r1", "alice", { stream: "pod" });
		expect(pod.chunks.map((c) => [c.seq, c.text])).toEqual([
			[1, "pod one\n"],
			[2, "pod two\n"],
		]);
		// Paging in one log does not skip anything in the other.
		const after = await logs.read("t", "r1", "alice", {
			stream: "pod",
			after: 1,
		});
		expect(after.chunks.map((c) => c.text)).toEqual(["pod two\n"]);
		expect(pod.truncated).toBe(false);
	});

	it("searches one log, and only the owner sees either", async () => {
		const logs = new InMemoryRunLogs();
		await logs.append({
			...base,
			commandId: "a",
			text: "needle in activity\n",
		});
		await logs.append({
			...base,
			commandId: "p",
			text: "needle in pod\n",
			stream: "pod",
		});
		expect(
			(await logs.search("t", "r1", "alice", "needle")).matches.map(
				(m) => m.line,
			),
		).toEqual(["needle in activity"]);
		expect(
			(await logs.search("t", "r1", "alice", "needle", 50, "pod")).matches.map(
				(m) => m.line,
			),
		).toEqual(["needle in pod"]);
		expect(
			(await logs.read("t", "r1", "bob", { stream: "pod" })).chunks,
		).toEqual([]);
	});

	it("limits each log on its own, so a noisy pod does not push out the agent's activity", async () => {
		const logs = new InMemoryRunLogs();
		await logs.append({
			...base,
			commandId: "keep",
			text: "the agent said this\n",
		});
		const piece = `${"x".repeat(RUN_LOG_MAX_CHUNK_BYTES - 1)}\n`;
		const count = Math.ceil(RUN_LOG_MAX_BYTES / RUN_LOG_MAX_CHUNK_BYTES) + 5;
		for (let i = 0; i < count; i++)
			await logs.append({
				...base,
				commandId: `n${i}`,
				text: piece,
				stream: "pod",
			});
		const pod = await logs.read("t", "r1", "alice", {
			stream: "pod",
			tail: true,
			limit: 200,
		});
		expect(pod.truncated).toBe(true);
		expect(pod.first).toBeGreaterThan(1);
		const activity = await logs.read("t", "r1", "alice", {});
		expect(activity.chunks.map((c) => c.text)).toEqual([
			"the agent said this\n",
		]);
		expect(activity.truncated).toBe(false);
	});
});
