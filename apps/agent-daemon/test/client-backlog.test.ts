import { expect, test } from "vitest";
import { boundMessage, writeWithinBacklog } from "../src/supervisor.js";

const fake = (writableLength: number, writable = true) => {
	const log: string[] = [];
	return {
		log,
		client: {
			writable,
			writableLength,
			write: (chunk: string) => {
				log.push(chunk);
				return true;
			},
			destroy: () => {
				log.push("destroyed");
			},
		} as never,
	};
};

test("writes to a client that is keeping up", () => {
	const { log, client } = fake(10);
	expect(writeWithinBacklog(client, "hi\n", 100)).toBe(true);
	expect(log).toEqual(["hi\n"]);
});

test("closes a client that fell too far behind instead of buffering", () => {
	const { log, client } = fake(101);
	expect(writeWithinBacklog(client, "hello\n", 100)).toBe(false);
	expect(log).toEqual(["destroyed"]);
});

test("skips a client that is already closed", () => {
	const { log, client } = fake(0, false);
	expect(writeWithinBacklog(client, "x", 100)).toBe(false);
	expect(log).toEqual([]);
});

test("a large message to a client that is keeping up is still delivered", () => {
	const { log, client } = fake(0);
	expect(writeWithinBacklog(client, "x".repeat(500), 100)).toBe(true);
	expect(log).toHaveLength(1);
});

test("a reply too large to send becomes an error for that request only", () => {
	const reply = boundMessage({ id: 7, result: "x" }, "x".repeat(500), 100);
	expect(JSON.parse(reply ?? "{}")).toMatchObject({
		id: 7,
		error: { code: -32001 },
	});
	expect(JSON.parse(reply ?? "{}").error.message).toContain("too large");
});

test("an oversized event is skipped, and a normal message is untouched", () => {
	expect(
		boundMessage({ method: "event" }, "x".repeat(500), 100),
	).toBeUndefined();
	expect(boundMessage({ id: 1, result: 1 }, "ok\n", 100)).toBe("ok\n");
});
