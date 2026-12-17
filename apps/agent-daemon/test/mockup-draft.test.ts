import { describe, expect, it } from "vitest";
import {
	MOCKUP_DRAFT_INTERVAL_MS,
	type MockupDraftState,
	mockupDraftEvent,
} from "../src/mockup-draft.js";
import { partialJsonString } from "../src/partial-json-string.js";

describe("partialJsonString", () => {
	it("waits for the field's opening quote", () => {
		expect(partialJsonString('{"title":"A","ht', "html")).toBeUndefined();
		expect(partialJsonString('{"html"', "html")).toBeUndefined();
		expect(partialJsonString('{"html":"', "html")).toBe("");
	});

	it("returns what has arrived so far, decoding escapes", () => {
		expect(partialJsonString('{"html":"<b class=\\"x\\">hi', "html")).toBe(
			'<b class="x">hi',
		);
		expect(partialJsonString('{"html":"a\\nb\\\\c\\u00e9"}', "html")).toBe(
			"a\nb\\cé",
		);
	});

	it("leaves out a half-arrived escape until it completes", () => {
		expect(partialJsonString('{"html":"ab\\', "html")).toBe("ab");
		expect(partialJsonString('{"html":"ab\\u00', "html")).toBe("ab");
		expect(partialJsonString('{"html":"ab\\u00e9', "html")).toBe("abé");
	});

	it("stops at the closing quote and finds a field after another", () => {
		expect(partialJsonString('{"html":"x","title":"T', "html")).toBe("x");
		expect(partialJsonString('{"html":"x","title":"T', "title")).toBe("T");
	});

	it("does not mistake a quoted key inside another value", () => {
		expect(
			partialJsonString('{"title":"say \\"html\\":\\"no","html":"yes', "html"),
		).toBe("yes");
	});
});

describe("mockupDraftEvent", () => {
	const call = (args: string) => ({ id: "c1", arguments: args });

	it("sends only the new characters, keyed by the call", () => {
		const state: MockupDraftState = new Map();
		const first = mockupDraftEvent(
			call('{"title":"Hi","html":"<p>a'),
			state,
			1000,
		);
		expect(first).toEqual({
			type: "mockup_draft",
			id: "c1",
			title: "Hi",
			append: "<p>a",
		});
		const later = 1000 + MOCKUP_DRAFT_INTERVAL_MS;
		expect(
			mockupDraftEvent(call('{"title":"Hi","html":"<p>abc</p>'), state, later),
		).toMatchObject({ append: "bc</p>" });
	});

	it("holds back updates inside the interval and when nothing is new", () => {
		const state: MockupDraftState = new Map();
		mockupDraftEvent(call('{"html":"ab'), state, 1000);
		expect(mockupDraftEvent(call('{"html":"abc'), state, 1100)).toBeUndefined();
		expect(mockupDraftEvent(call('{"html":"ab'), state, 5000)).toBeUndefined();
	});

	it("says nothing before the html begins", () => {
		expect(
			mockupDraftEvent(call('{"title":"T"'), new Map(), 1),
		).toBeUndefined();
	});
});
