import { describe, expect, it } from "vitest";
import { DM_THREAD, InMemorySlackHubStore } from "./slack-hub-store.js";

describe("the Slack threads a person's chats answer in", () => {
	it("keeps the DM chat however many chats came after it", async () => {
		const store = new InMemorySlackHubStore();
		const who = { tenantId: "t", userId: "u" };
		const row = (sessionId: string, threadTs: string) => ({
			...who,
			sessionId,
			placeId: "mac",
			channel: "D1",
			threadTs,
		});
		await store.saveThread(row("dm-chat", DM_THREAD));
		await store.saveThread(row("first", "1.1"));
		for (let i = 0; i < 5_001; i++)
			await store.saveThread(row(`s${i}`, `2.${i}`));
		expect((await store.threadByTs("D1", DM_THREAD))?.sessionId).toBe(
			"dm-chat",
		);
		expect(await store.threadByTs("D1", "1.1")).toBeUndefined();
	});
});
