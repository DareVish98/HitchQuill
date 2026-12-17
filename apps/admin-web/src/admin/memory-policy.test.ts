import { describe, expect, it } from "vitest";
import {
	changeSummary,
	describeEffect,
	draftFromDoc,
	isDirty,
	type MemoryPolicyDoc,
	savePayload,
} from "./memory-policy";

const doc: MemoryPolicyDoc = {
	developer: true,
	business: false,
	version: 2,
	defaults: { developer: true, business: false },
};

describe("memory policy draft", () => {
	it("starts clean and sends the version it was looking at", () => {
		const draft = draftFromDoc(doc);
		expect(isDirty(draft, doc)).toBe(false);
		expect(savePayload({ ...draft, business: true }, doc)).toEqual({
			developer: true,
			business: true,
			expectedVersion: 2,
		});
	});

	it("says what changed and what it means", () => {
		const draft = { developer: false, business: true };
		expect(isDirty(draft, doc)).toBe(true);
		expect(changeSummary(draft, doc)).toEqual([
			"Developers: suggested memory on → off",
			"Business: suggested memory off → on",
		]);
		expect(describeEffect(draft).join(" ")).toMatch(
			/Developers cannot turn it on/,
		);
		expect(describeEffect({ developer: true, business: true })).toHaveLength(1);
	});
});
