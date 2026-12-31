import { describe, expect, it } from "vitest";
import { whereNote } from "./slack-where.js";

describe("Chats from Slack run on", () => {
	it("says why it cannot be chosen while Slack may not use HitchQuill", () => {
		expect(whereNote({ remoteControl: false }, undefined)).toMatch(
			/Turn on “Use HitchQuill from Slack”/,
		);
	});

	it("gives the place's own reason first", () => {
		expect(
			whereNote({ remoteControl: true }, "Change this at the computer."),
		).toBe("Change this at the computer.");
	});

	it("can be chosen once Slack may use HitchQuill", () => {
		expect(whereNote({ remoteControl: true }, undefined)).toBeUndefined();
	});
});
