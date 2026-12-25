import { beforeEach, describe, expect, it } from "vitest";
import {
	clearSnapshots,
	dropSnapshot,
	keepSnapshot,
	sameHistory,
	snapshotKey,
	snapshotOf,
} from "./snapshots.js";

const chat = (fields = {}) => ({
	title: "Release notes",
	messages: [{ id: "m1", role: "user", text: "Hi" }],
	tasks: [],
	compactions: [],
	...fields,
});

describe("chat snapshots", () => {
	beforeEach(() => clearSnapshots());

	it("keeps the last answer for each chat and folder", () => {
		keepSnapshot(snapshotKey("/repo", "a"), chat());
		expect(snapshotOf(snapshotKey("/repo", "a"))?.title).toBe("Release notes");
		expect(snapshotOf(snapshotKey("/other", "a"))).toBeUndefined();
		expect(snapshotOf(snapshotKey(undefined, "a"))).toBeUndefined();
	});

	it("forgets a chat that is gone, and copies of an offline computer", () => {
		const key = snapshotKey(undefined, "a");
		keepSnapshot(key, chat());
		keepSnapshot(key, undefined);
		expect(snapshotOf(key)).toBeUndefined();
		keepSnapshot(key, chat({ readOnly: true }));
		expect(snapshotOf(key)).toBeUndefined();
		keepSnapshot(key, chat());
		dropSnapshot(key);
		expect(snapshotOf(key)).toBeUndefined();
	});

	it("keeps the 30 used last", () => {
		for (let index = 0; index < 31; index++)
			keepSnapshot(snapshotKey(undefined, `c${index}`), chat());
		expect(snapshotOf(snapshotKey(undefined, "c0"))).toBeUndefined();
		expect(snapshotOf(snapshotKey(undefined, "c1"))).toBeDefined();
		// Opening one makes it the latest used.
		keepSnapshot(snapshotKey(undefined, "c31"), chat());
		expect(snapshotOf(snapshotKey(undefined, "c1"))).toBeDefined();
		expect(snapshotOf(snapshotKey(undefined, "c2"))).toBeUndefined();
	});

	it("needs no redraw only for the same history with no run going", () => {
		expect(sameHistory(chat(), chat())).toBe(true);
		expect(sameHistory(undefined, chat())).toBe(false);
		expect(
			sameHistory(
				chat(),
				chat({
					messages: [
						{ id: "m1", role: "user", text: "Hi" },
						{ id: "m2", role: "assistant", text: "Hello" },
					],
				}),
			),
		).toBe(false);
		expect(sameHistory(chat(), chat({ title: "Renamed" }))).toBe(false);
		expect(sameHistory(chat(), chat({ activeRunId: "run-1" }))).toBe(false);
		expect(sameHistory(chat({ activeRunId: "run-1" }), chat())).toBe(false);
		// Approvals and cost are not history: they come from the fresh answer
		// whether or not the conversation is drawn again.
		expect(
			sameHistory(chat(), chat({ approvals: [{ requestId: "r1" }] })),
		).toBe(true);
	});
});
