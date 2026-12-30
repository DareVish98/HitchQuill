import { describe, expect, it } from "vitest";
import { Hosts, moveChat } from "./hosts.js";

/** A host that answers from a table and records what it was asked. */
function fakeHost(id, name, environment, answers) {
	const asked = [];
	const listeners = new Set();
	return {
		asked,
		fire: (message) => {
			for (const listener of listeners) listener(message);
		},
		host: {
			id,
			name,
			environment,
			bridge: {
				async request(message) {
					asked.push(message);
					const answer = answers[message.kind];
					if (answer instanceof Error) throw answer;
					return typeof answer === "function" ? answer(message) : answer;
				},
				onEvent(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			},
		},
	};
}

const list = (city, folder, sessionId) => ({
	cities: [{ key: city, name: city, folder }],
	chats: [{ id: sessionId, sessionId, city, folder, title: sessionId }],
	folders: [{ id: `f-${sessionId}`, name: "Notes", city }],
	pinned: [sessionId],
	connection: "connected",
});

function twoHosts(macList = list("personal", "/Users/me", "mac-chat")) {
	const cloud = fakeHost("cloud", "Cloud", "cloud", {
		"workspace.list": list("personal", "/workspace/Personal", "cloud-chat"),
		"chat.open": (message) => ({ opened: message.sessionId, on: "cloud" }),
		"library.data": { from: "cloud" },
	});
	const mac = fakeHost("mac", "MacBook", "computer", {
		"workspace.list": macList,
		"chat.open": (message) => ({ opened: message.sessionId, on: "mac" }),
	});
	const hosts = new Hosts();
	hosts.add(cloud.host);
	hosts.add(mac.host);
	return { hosts, cloud, mac };
}

describe("Hosts", () => {
	it("merges every host's sidebar, prefixing other hosts' city keys", async () => {
		const { hosts } = twoHosts();
		const merged = await hosts.request({ kind: "workspace.list" });
		expect(merged.cities.map((city) => city.key)).toEqual([
			"personal",
			"mac~personal",
		]);
		expect(merged.cities[1]).toMatchObject({
			environment: "computer",
			environmentName: "MacBook",
			host: "mac",
		});
		expect(merged.chats.map((chat) => [chat.sessionId, chat.city])).toEqual([
			["cloud-chat", "personal"],
			["mac-chat", "mac~personal"],
		]);
		expect(merged.folders[1].city).toBe("mac~personal");
		expect(merged.pinned).toEqual(["cloud-chat", "mac-chat"]);
	});

	it("shows a computer's chat once when the cloud carries it on too", async () => {
		const cloudList = list("personal", "/workspace/Personal", "cloud-chat");
		cloudList.chats.push({
			id: "linked",
			sessionId: "linked",
			city: "personal",
			folder: "/workspace/Personal",
			title: "Plan",
			origin: { computerId: "mac-id", sessionId: "mac-chat" },
		});
		const cloud = fakeHost("cloud", "Cloud", "cloud", {
			"workspace.list": cloudList,
		});
		const mac = fakeHost("mac", "MacBook", "computer", {
			"workspace.list": list("personal", "/Users/me", "mac-chat"),
		});
		const both = new Hosts();
		both.add(mac.host);
		both.add(cloud.host);
		const ids = (await both.request({ kind: "workspace.list" })).chats.map(
			(chat) => chat.id,
		);
		expect(ids).toEqual(["mac-chat", "cloud-chat"]);
		// In the browser the cloud's is the only one: it shows.
		const alone = new Hosts();
		alone.add(
			fakeHost("cloud", "Cloud", "cloud", { "workspace.list": cloudList }).host,
		);
		expect(
			(await alone.request({ kind: "workspace.list" })).chats.map(
				(chat) => chat.id,
			),
		).toEqual(["cloud-chat", "linked"]);
	});

	it("sends a chat's requests to its own host", async () => {
		const { hosts, mac, cloud } = twoHosts();
		await hosts.request({ kind: "workspace.list" });
		expect(
			await hosts.request({ kind: "chat.open", sessionId: "mac-chat" }),
		).toEqual({ opened: "mac-chat", on: "mac" });
		expect(
			await hosts.request({
				kind: "chat.open",
				folder: "/workspace/Personal",
				sessionId: "x",
			}),
		).toEqual({ opened: "x", on: "cloud" });
		expect(mac.asked.at(-1)).toEqual({
			kind: "chat.open",
			sessionId: "mac-chat",
		});
		expect(cloud.asked.at(-1).kind).toBe("chat.open");
	});

	it("takes the host prefix off a city key before asking that host", async () => {
		const { hosts, mac } = twoHosts();
		await hosts.request({ kind: "workspace.list" });
		mac.host.bridge.request = async (message) => {
			mac.asked.push(message);
			return { ok: true };
		};
		await hosts.request({
			kind: "workspace.createFolder",
			city: "mac~personal",
			name: "Plans",
		});
		expect(mac.asked.at(-1)).toEqual({
			kind: "workspace.createFolder",
			city: "personal",
			name: "Plans",
		});
	});

	it("sends what names no chat to the primary host", async () => {
		const { hosts } = twoHosts();
		expect(await hosts.request({ kind: "library.data" })).toEqual({
			from: "cloud",
		});
	});

	it("keeps a sign-in's address, and sends it where the Library is", async () => {
		const { hosts, cloud } = twoHosts();
		const request = {
			kind: "library.signinAddGitlab",
			host: "https://gitlab.example.test",
			token: "x",
		};
		await hosts.request(request);
		expect(cloud.asked.at(-1)).toEqual(request);
		// Any request's address is not a computer either.
		await hosts.request({
			kind: "library.data",
			host: "https://a.example.test",
		});
		expect(cloud.asked.at(-1)).toMatchObject({
			host: "https://a.example.test",
		});
		// A computer that is not there still says so.
		await expect(
			hosts.request({ kind: "library.data", host: "gone" }),
		).rejects.toThrow("not connected");
	});

	it("draws headquarters from a computer when the first place is the cloud", async () => {
		const cloud = fakeHost("cloud", "Cloud", "cloud", {
			"headquarters.world": { from: "cloud" },
			"library.list": { from: "cloud" },
		});
		const mac = fakeHost("mac", "Mac", "computer", {
			"headquarters.world": { from: "mac" },
		});
		const hosts = new Hosts();
		hosts.add(cloud.host);
		expect(await hosts.request({ kind: "headquarters.world" })).toEqual({
			from: "cloud",
		});
		hosts.add(mac.host);
		expect(await hosts.request({ kind: "headquarters.world" })).toEqual({
			from: "mac",
		});
		expect(await hosts.request({ kind: "library.list" })).toEqual({
			from: "cloud",
		});
	});

	it("keeps the sidebar when another host cannot answer", async () => {
		const { hosts } = twoHosts(new Error("offline"));
		const merged = await hosts.request({ kind: "workspace.list" });
		expect(merged.chats.map((chat) => chat.sessionId)).toEqual(["cloud-chat"]);
		expect(merged.unreachable).toEqual(["MacBook"]);
	});

	it("tags events with their host and learns the chats they name", async () => {
		const { hosts, mac } = twoHosts();
		const seen = [];
		hosts.onEvent((message) => seen.push(message));
		mac.fire({ topic: "chat", sessionId: "new-mac-chat" });
		expect(seen.at(-1)).toEqual({
			topic: "chat",
			sessionId: "new-mac-chat",
			host: "mac",
		});
		expect(
			hosts.route({ kind: "chat.get", sessionId: "new-mac-chat" }).host.id,
		).toBe("mac");
	});

	it("forgets a host's chats when it goes", async () => {
		const { hosts } = twoHosts();
		await hosts.request({ kind: "workspace.list" });
		hosts.remove("mac");
		expect(
			hosts.route({ kind: "chat.get", sessionId: "mac-chat" }).host.id,
		).toBe("cloud");
	});
});

describe("moveChat", () => {
	it("exports, imports on the other host and marks the original", async () => {
		const { hosts, cloud, mac } = twoHosts();
		await hosts.request({ kind: "workspace.list" });
		mac.host.bridge.request = async (message) => {
			mac.asked.push(message);
			if (message.kind === "chat.handoff.export")
				return { bundle: { version: 1, title: "T" } };
			return { ok: true };
		};
		cloud.host.bridge.request = async (message) => {
			cloud.asked.push(message);
			return { folder: "/workspace/repos/a/b", sessionId: "moved" };
		};
		const moved = await moveChat(
			hosts,
			{ folder: "/Users/me", sessionId: "mac-chat" },
			"cloud",
		);
		expect(moved).toEqual({
			host: "cloud",
			folder: "/workspace/repos/a/b",
			sessionId: "moved",
		});
		expect(cloud.asked.at(-1)).toEqual({
			kind: "chat.handoff.import",
			bundle: { version: 1, title: "T" },
		});
		expect(mac.asked.at(-1)).toEqual({
			kind: "chat.handoff.done",
			folder: "/Users/me",
			sessionId: "mac-chat",
			to: { environment: "cloud", name: "Cloud", sessionId: "moved" },
		});
		expect(hosts.route({ kind: "chat.open", sessionId: "moved" }).host.id).toBe(
			"cloud",
		);
	});

	it("refuses a move to where the chat already is", async () => {
		const { hosts } = twoHosts();
		await hosts.request({ kind: "workspace.list" });
		await expect(
			moveChat(hosts, { folder: "/Users/me", sessionId: "mac-chat" }, "mac"),
		).rejects.toThrow("already there");
	});
});
