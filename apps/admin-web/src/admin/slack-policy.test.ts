import { describe, expect, it } from "vitest";
import {
	changeSummary,
	draftFromDoc,
	isConnected,
	isDefault,
	isDirty,
	normaliseDoc,
	type SlackPolicyDoc,
	savePayload,
	setSwitch,
} from "./slack-policy";

const all = {
	enabled: true,
	asks: true,
	notifications: true,
	approvals: true,
	remoteControl: true,
	startChats: true,
};

const doc: SlackPolicyDoc = {
	...all,
	approvals: false,
	version: 3,
	updatedBy: "Pat",
	updatedAt: "2026-12-01T10:00:00Z",
	configured: { bot: true, socket: true },
	defaults: all,
};

describe("slack policy document", () => {
	it("fills in what the server left out", () => {
		const read = normaliseDoc({
			enabled: false,
			defaults: { ...all, startChats: false },
			configured: { bot: true },
		});
		expect(read).toEqual({
			...all,
			enabled: false,
			startChats: false,
			version: 0,
			configured: { bot: true, socket: false },
			defaults: { ...all, startChats: false },
		});
		expect(isConnected(read)).toBe(false);
		expect(normaliseDoc(null).enabled).toBe(true);
		expect(isConnected(normaliseDoc(doc))).toBe(true);
		expect(normaliseDoc(doc)).toEqual(doc);
	});
});

describe("slack policy draft", () => {
	it("starts clean and sends the version it was looking at", () => {
		const draft = draftFromDoc(doc);
		expect(isDirty(draft, doc)).toBe(false);
		expect(isDefault(draft, doc)).toBe(false);
		expect(isDefault(all, doc)).toBe(true);
		expect(savePayload({ ...draft, approvals: true }, doc)).toEqual({
			...all,
			expectedVersion: 3,
		});
	});

	it("turns starting chats off with remote control", () => {
		const draft = setSwitch(draftFromDoc(doc), "remoteControl", false);
		expect(draft.startChats).toBe(false);
		expect(setSwitch(draft, "remoteControl", true).startChats).toBe(false);
		expect(savePayload({ ...draft, startChats: true }, doc).startChats).toBe(
			false,
		);
	});

	it("says what changed", () => {
		const draft = { ...draftFromDoc(doc), enabled: false, approvals: true };
		expect(isDirty(draft, doc)).toBe(true);
		expect(changeSummary(draft, doc)).toEqual([
			"Slack for everyone: on → off",
			"Approvals from Slack: off → on",
		]);
	});
});
