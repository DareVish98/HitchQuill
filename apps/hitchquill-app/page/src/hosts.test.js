import { describe, expect, it } from "vitest";
import { Hosts, moveChat, startInCloud } from "./hosts.js";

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

describe("startInCloud", () => {
	/** @param {any} bundle */
	function withExport(bundle) {
		const { hosts, cloud, mac } = twoHosts();
		mac.host.bridge.request = async (message) => {
			mac.asked.push(message);
			if (message.kind === "chat.handoff.export") return { bundle };
			if (message.kind === "workspace.list")
				return list("personal", "/Users/me", "mac-chat");
			return { ok: true };
		};
		cloud.host.bridge.request = async (message) => {
			cloud.asked.push(message);
			if (message.kind === "workspace.list")
				return list("personal", "/workspace/Personal", "cloud-chat");
			return { folder: "/workspace/repos/a/b", sessionId: "in-cloud" };
		};
		return { hosts, cloud, mac };
	}

	it("runs a new chat in a repository in the cloud and deletes the empty one", async () => {
		const { hosts, cloud, mac } = withExport({
			version: 1,
			title: "New chat",
			repo: { remote: "https://git.example/a/b.git", commit: "abc1234" },
		});
		await hosts.request({ kind: "workspace.list" });
		const moved = await startInCloud(hosts, {
			folder: "/Users/me",
			sessionId: "mac-chat",
		});
		expect(moved).toEqual({
			host: "cloud",
			folder: "/workspace/repos/a/b",
			sessionId: "in-cloud",
		});
		expect(cloud.asked.at(-1)?.kind).toBe("chat.handoff.import");
		expect(mac.asked.at(-1)).toEqual({
			kind: "chat.delete",
			folder: "/Users/me",
			sessionId: "mac-chat",
		});
		expect(
			hosts.route({ kind: "chat.send", sessionId: "in-cloud" }).host.id,
		).toBe("cloud");
	});

	it("leaves a chat in a folder that is not a repository where it is", async () => {
		const { hosts, cloud, mac } = withExport({ version: 1, title: "New chat" });
		await hosts.request({ kind: "workspace.list" });
		expect(
			await startInCloud(hosts, { folder: "/Users/me", sessionId: "mac-chat" }),
		).toBeUndefined();
		expect(cloud.asked.some((m) => m.kind === "chat.handoff.import")).toBe(
			false,
		);
		expect(mac.asked.some((m) => m.kind === "chat.delete")).toBe(false);
	});

	it("does nothing without a cloud workspace", async () => {
		const hosts = new Hosts();
		hosts.add(fakeHost("here", "This computer", "computer", {}).host);
		expect(
			await startInCloud(hosts, { folder: "/Users/me", sessionId: "s" }),
		).toBeUndefined();
	});
});
