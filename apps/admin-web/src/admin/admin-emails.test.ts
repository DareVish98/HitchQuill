import { describe, expect, it } from "vitest";
import {
	type AdminsDoc,
	addEmails,
	changeSummary,
	isDirty,
	readEmails,
	removeEmail,
	savePayload,
} from "./admin-emails";

const doc: AdminsDoc = {
	emails: ["lee@example.com"],
	version: 3,
	configured: ["pat@example.com"],
};

describe("reading emails", () => {
	it("splits on commas, semicolons, spaces and lines, and lower-cases", () => {
		expect(
			readEmails("Pat@X.com, lee@x.com;\nsam@x.com  PAT@x.com").good,
		).toEqual(["pat@x.com", "lee@x.com", "sam@x.com"]);
	});

	it("strips the angle brackets a mail client adds", () => {
		expect(readEmails("<pat@x.com>").good).toEqual(["pat@x.com"]);
	});

	it("reports what is not an address instead of dropping it", () => {
		expect(readEmails("pat@x.com nope @x.com a@b").bad).toEqual([
			"nope",
			"@x.com",
			"a@b",
		]);
	});

	it("reads nothing from blank text", () => {
		expect(readEmails("  \n ")).toEqual({ good: [], bad: [] });
	});
});

describe("the admin list draft", () => {
	it("adds each address once and says how many were new", () => {
		expect(addEmails(["b@x.com"], ["a@x.com", "b@x.com"])).toEqual({
			list: ["a@x.com", "b@x.com"],
			added: 1,
		});
	});

	it("is clean until something changes", () => {
		expect(isDirty(["lee@example.com"], doc)).toBe(false);
		expect(isDirty(addEmails(doc.emails, ["a@x.com"]).list, doc)).toBe(true);
		expect(isDirty(removeEmail(doc.emails, "lee@example.com"), doc)).toBe(true);
	});

	it("says what saving does, and sends the version it started from", () => {
		const list = ["new@x.com"];
		expect(changeSummary(list, doc)).toEqual([
			"Make new@x.com an admin",
			"Remove lee@example.com as an admin",
		]);
		expect(savePayload(list, doc)).toEqual({
			emails: list,
			expectedVersion: 3,
		});
	});
});
