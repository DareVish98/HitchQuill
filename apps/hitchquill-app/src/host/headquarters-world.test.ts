import { describe, expect, it } from "vitest";
import {
	arrangeIslands,
	groupsOf,
	plotDistance,
	worldBridges,
} from "./headquarters-world.js";

const TEAM = "git:gitlab.example.com/acme/teams/infra";
const ORDERS = `${TEAM}/orders`;
const METRICS = `${TEAM}/Metrics`;
const VECTOR = `${TEAM}/vectors`;
const TOOLS = `${TEAM}/misc/Tools`;
const OTHER = "git:gitlab.example.com/acme/teams/ads/bidder";
const LONE = "git:github.com/someone/dotfiles";

describe("groupsOf", () => {
	it("groups repositories of one Git group, a lone subgroup joining its parent", () => {
		expect(
			groupsOf(["personal", ORDERS, METRICS, VECTOR, TOOLS, OTHER]),
		).toEqual([
			{
				id: "gitlab.example.com/acme/teams/infra",
				name: "infra",
				keys: [METRICS, TOOLS, ORDERS, VECTOR].sort(),
			},
		]);
	});

	it("never groups by a host or an organisation's top level", () => {
		const ads = "git:gitlab.example.com/acme/teams/ads/x/bidder";
		const infra = "git:gitlab.example.com/acme/teams/infra/y/orders";
		expect(groupsOf([ads, infra, LONE, "local:/tmp/a"])).toEqual([]);
	});
});

describe("worldBridges", () => {
	it("draws Personal's work into a repository as a bridge", () => {
		const bridges = worldBridges({
			routes: [],
			log: {
				[`personal>${ORDERS}`]: {
					count: 2,
					lastAt: 1_000,
					chats: [{ threadId: "t1", title: "Look at orders", at: 1_000 }],
				},
			},
			lanes: [{ from: "personal", to: ORDERS, kind: "work", threads: ["t1"] }],
			cities: ["personal", ORDERS],
			now: 2_000,
		});
		expect(bridges).toHaveLength(1);
		const [bridge] = bridges;
		expect(new Set([bridge?.a, bridge?.b])).toEqual(
			new Set(["personal", ORDERS]),
		);
		expect(bridge?.worked).toEqual([
			{ from: "personal", to: ORDERS, count: 2, lastAt: 1_000 },
		]);
		expect(bridge?.chats[0]?.city).toBe("personal");
		expect(bridge?.lanes[0]).toMatchObject({ from: "personal", to: ORDERS });
	});
});

describe("arrangeIslands", () => {
	const keys = ["personal", ORDERS, METRICS, VECTOR, TOOLS, OTHER];

	it("puts Personal in the middle and every other city on its own plot nearby", () => {
		const plots = arrangeIslands({ keys, saved: {}, centre: "personal" });
		expect(plots.personal).toEqual({ x: 0, y: 0 });
		const spots = new Set(Object.values(plots).map((p) => `${p.x},${p.y}`));
		expect(spots.size).toBe(keys.length);
		for (const key of keys)
			expect(
				plotDistance(plots[key] ?? { x: 9, y: 9 }, { x: 0, y: 0 }),
			).toBeLessThan(460);
	});

	it("is the same every time, and the busiest city sits nearest", () => {
		const weight = { [TOOLS]: 30, [OTHER]: 0 };
		const one = arrangeIslands({ keys, saved: {}, centre: "personal", weight });
		const two = arrangeIslands({
			keys: [...keys].reverse(),
			saved: {},
			centre: "personal",
			weight,
		});
		expect(two).toEqual(one);
		const origin = { x: 0, y: 0 };
		expect(plotDistance(one[TOOLS] ?? origin, origin)).toBeLessThanOrEqual(
			plotDistance(one[OTHER] ?? origin, origin),
		);
	});

	it("keeps a person's own plots and puts linked cities side by side", () => {
		const saved = { [OTHER]: { x: 3, y: -3 } };
		const plots = arrangeIslands({
			keys,
			saved,
			centre: "personal",
			links: [{ a: OTHER, b: LONE, strength: 2 }],
		});
		expect(plots[OTHER]).toEqual({ x: 3, y: -3 });
		const withLone = arrangeIslands({
			keys: [...keys, LONE],
			saved,
			centre: "personal",
			links: [{ a: OTHER, b: LONE, strength: 2 }],
		});
		const unlinked = arrangeIslands({
			keys: [...keys, LONE],
			saved,
			centre: "personal",
		});
		const far = { x: 3, y: -3 };
		expect(plotDistance(withLone[LONE] ?? far, far)).toBeLessThan(
			plotDistance(unlinked[LONE] ?? far, far),
		);
		expect(plots.personal).toEqual({ x: 0, y: 0 });
	});
});
