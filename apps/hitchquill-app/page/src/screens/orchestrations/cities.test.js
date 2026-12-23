import { describe, expect, it } from "vitest";
import { groupByCity, plainError } from "./cities.js";

const workspace = {
	cities: [
		{ key: "shop", name: "shop", personal: false, folder: "/work/shop" },
		{ key: "personal", name: "Personal", personal: true, folder: "/home/me" },
		{ key: "docs", name: "docs", personal: false, folder: "/work/docs" },
	],
	chats: [
		{ id: "c1", sessionId: "c1", city: "docs", activityAt: "2026-01-02" },
		{ id: "c2", sessionId: "c2", city: "shop", activityAt: "2026-01-01" },
	],
};

const where = {
	sessions: (item) => [item.parent],
	folder: (item) => item.folder,
	fallback: (item) => item.folderName,
};

describe("lists by city", () => {
	it("puts Personal first, then the cities in the chat list's order", () => {
		const groups = groupByCity(
			[
				{ id: "a", parent: "c2", folder: "/work/other" },
				{ id: "b", folder: "/home/me/" },
				{ id: "c", parent: "c1" },
				{ id: "d", folder: "/elsewhere", folderName: "elsewhere" },
			],
			workspace,
			where,
		);
		expect(
			groups.map((group) => [group.name, group.items.map((i) => i.id)]),
		).toEqual([
			["Personal", ["b"]],
			["docs", ["c"]],
			["shop", ["a"]],
			["elsewhere", ["d"]],
		]);
		expect(groups[0]?.personal).toBe(true);
	});

	it("falls back to folder names with no cities", () => {
		const groups = groupByCity(
			[{ id: "a", folderName: "shop" }, { id: "b" }],
			undefined,
			where,
		);
		expect(groups.map((group) => group.name)).toEqual(["No project", "shop"]);
	});
});

describe("the list's error banner", () => {
	it("says nothing for a store whose history key is missing", () => {
		expect(
			plainError(
				"Personal: SESSION_STORE_KEY_MISSING: The encrypted history key is unavailable on this computer.",
			),
		).toBe("");
		expect(plainError(undefined)).toBe("");
	});

	it("keeps other errors as one plain sentence, without codes", () => {
		const text = plainError(
			"Personal: SESSION_STORE_KEY_MISSING: The encrypted history key is unavailable.; shop: DAEMON_DOWN: HitchQuill is not running there",
		);
		expect(text).toBe(
			"Some orchestrations in shop could not be read: HitchQuill is not running there.",
		);
		expect(text).not.toMatch(/[A-Z]+_[A-Z]+/);
	});
});
