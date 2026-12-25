import { describe, expect, it } from "vitest";
import { sharedReads } from "./dedupe.js";

/** A host that answers when told to, and counts what it was asked. */
function slowHost() {
	const asked = [];
	/** @type {Array<{ resolve: (value: any) => void, reject: (error: any) => void }>} */
	const answers = [];
	return {
		asked,
		answers,
		send: (kind, fields) => {
			asked.push({ kind, fields });
			return new Promise((resolve, reject) =>
				answers.push({ resolve, reject }),
			);
		},
	};
}

describe("sharedReads", () => {
	it("asks the host once for the same read on its way", async () => {
		const host = slowHost();
		const request = sharedReads(host.send, new Set(["workspace.list"]));
		const first = request("workspace.list", {});
		const second = request("workspace.list", {});
		expect(host.asked).toHaveLength(1);
		host.answers[0].resolve({ chats: [{ id: "a" }] });
		const [a, b] = await Promise.all([first, second]);
		expect(a).toEqual({ chats: [{ id: "a" }] });
		expect(b).toEqual(a);
		// Each asker has its own copy.
		expect(b).not.toBe(a);
		a.chats.push({ id: "b" });
		expect(b.chats).toHaveLength(1);
	});

	it("asks again once the answer is in", async () => {
		const host = slowHost();
		const request = sharedReads(host.send, new Set(["workspace.list"]));
		const first = request("workspace.list", {});
		host.answers[0].resolve(1);
		await first;
		const again = request("workspace.list", {});
		expect(host.asked).toHaveLength(2);
		host.answers[1].resolve(2);
		expect(await again).toBe(2);
	});

	it("keeps different fields apart", () => {
		const host = slowHost();
		const request = sharedReads(host.send, new Set(["chat.open"]));
		void request("chat.open", { sessionId: "a" });
		void request("chat.open", { sessionId: "b" });
		void request("chat.open", { sessionId: "a" });
		expect(host.asked.map((entry) => entry.fields.sessionId)).toEqual([
			"a",
			"b",
		]);
	});

	it("never shares what changes something", () => {
		const host = slowHost();
		const request = sharedReads(host.send, new Set(["workspace.list"]));
		void request("chat.send", { sessionId: "a", text: "hi" });
		void request("chat.send", { sessionId: "a", text: "hi" });
		expect(host.asked).toHaveLength(2);
	});

	it("gives every asker the refusal", async () => {
		const host = slowHost();
		const request = sharedReads(host.send, new Set(["workspace.list"]));
		const first = request("workspace.list", {});
		const second = request("workspace.list", {});
		host.answers[0].reject(new Error("offline"));
		await expect(first).rejects.toThrow("offline");
		await expect(second).rejects.toThrow("offline");
		// A refused read is asked again next time.
		void request("workspace.list", {});
		expect(host.asked).toHaveLength(2);
	});
});
