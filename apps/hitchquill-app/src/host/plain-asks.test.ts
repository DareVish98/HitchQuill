import { describe, expect, it } from "vitest";
import { plainAsk } from "./plain-asks.js";

const names = {
	chat: async (id: string) => (id === "c1" ? "Docs review" : undefined),
	task: async (id: string) => (id === "t1" ? "MR review sweep" : undefined),
	orchestration: async (id: string) =>
		id === "o1" ? "Release 2.1" : undefined,
};

describe("an approval in plain words", () => {
	it("names what it acts on, with no request name or ids", async () => {
		const line = await plainAsk(
			"scheduled.setEnabled",
			{ id: "t1", enabled: true },
			names,
		);
		expect(line).toBe('Turn on the scheduled task "MR review sweep".');
		expect(line).not.toContain("scheduled.setEnabled");
		expect(line).not.toContain("t1");
		expect(
			await plainAsk(
				"scheduled.setEnabled",
				{ id: "t1", enabled: false },
				names,
			),
		).toBe('Turn off the scheduled task "MR review sweep".');
		expect(await plainAsk("scheduled.runNow", { id: "zz" }, names)).toBe(
			"Run a scheduled task now.",
		);
		expect(
			await plainAsk(
				"chat.send",
				{ sessionId: "c1", prompt: "  look at\\nthe logs " },
				names,
			),
		).toBe('Send a message to the chat "Docs review": "look at\\nthe logs"');
		expect(
			await plainAsk(
				"workspace.archive",
				{ sessionIds: ["c1"], archived: true },
				names,
			),
		).toBe('Archive the chat "Docs review".');
		expect(await plainAsk("orchestrations.stop", { id: "o1" }, names)).toBe(
			'Stop the orchestration "Release 2.1", keeping its work.',
		);
		expect(
			await plainAsk("scheduled.save", { form: { name: "Nightly" } }, names),
		).toBe('Make a new scheduled task "Nightly".');
	});

	it("still says something when a name can't be found", async () => {
		const failing = {
			chat: async () => {
				throw new Error("gone");
			},
			task: async () => undefined,
			orchestration: async () => undefined,
		};
		expect(await plainAsk("chat.stop", { sessionId: "x" }, failing)).toBe(
			"Stop a chat from working.",
		);
		expect(await plainAsk("library.signinAgain", {}, failing)).toBe(
			"Library: signin again.",
		);
		expect(
			await plainAsk("library.other", {}, failing, "Do the other thing."),
		).toBe("Do the other thing.");
	});
});
