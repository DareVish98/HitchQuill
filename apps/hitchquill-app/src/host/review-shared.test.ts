import { describe, expect, it } from "vitest";
import { findsToShare, takeSharedFinds } from "./review.js";
import type { HostContext } from "./types.js";

function place() {
	const values = new Map<string, unknown>();
	const context = {
		settings: {
			get: (key: string) => values.get(key),
			set: async (key: string, value: unknown) => {
				values.set(key, value);
			},
		},
	} as unknown as HostContext;
	return { context, values };
}

const mr = (n: number) =>
	`https://gitlab.example.test/team/atlas/-/merge_requests/${n}`;

describe("a chat's finds travel with its copy", () => {
	it("gives the other place the merge requests its older history held", async () => {
		const mac = place();
		mac.values.set("review.history", {
			chat: {
				mrs: [mr(1)],
				tickets: [{ key: "ATL-1" }],
				details: {},
				made: [{ path: "/Users/me/x.md", at: 1 }],
				published: [{ url: "https://pages.example.test/a", at: 2 }],
			},
		});
		mac.values.set("review.chats", { chat: { mrs: [mr(2)] } });
		const shared = findsToShare(mac.context, "chat");
		expect(shared?.mrs).toEqual([mr(1), mr(2)]);

		const cloud = place();
		cloud.values.set("review.history", {
			chat: {
				mrs: [mr(3)],
				tickets: [],
				details: {},
				made: [],
				published: [],
			},
		});
		// What doesn't look like a find is left out.
		await takeSharedFinds(cloud.context, "chat", {
			...shared,
			mrs: [...(shared?.mrs ?? []), "not a link"],
			tickets: [...(shared?.tickets ?? []), { key: "bad key" }],
		});
		const finds = (
			cloud.values.get("review.history") as Record<
				string,
				{
					mrs: string[];
					tickets: unknown[];
					published: unknown[];
					made: unknown[];
				}
			>
		).chat;
		expect(finds.mrs).toEqual([mr(3), mr(1), mr(2)]);
		expect(finds.tickets).toEqual([{ key: "ATL-1" }]);
		expect(finds.published).toEqual([
			{ url: "https://pages.example.test/a", at: 2 },
		]);
		// Files written on the other computer are not this place's to show.
		expect(finds.made).toEqual([]);
	});

	it("sends nothing for a chat with nothing found", () => {
		expect(findsToShare(place().context, "none")).toBeUndefined();
	});
});
