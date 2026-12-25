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

	describe("the server's copies of a computer that is off", () => {
		const copy = (computerId, computerName, sessionId, extra = {}) => ({
			computerId,
			computerName,
			online: false,
			sessionId,
			updatedAt: "2026-12-23T10:00:00.000Z",
			bytes: 100,
			summary: {
				title: `Copy ${sessionId}`,
				folder: "/Users/me/repo",
				folderName: "repo",
				updatedAt: "2026-12-23T10:00:00.000Z",
				messages: 4,
				lastText: "Last words",
			},
			...extra,
		});

		function cloudOnly(copies, more = {}) {
			const cloud = fakeHost("cloud", "Cloud", "cloud", {
				"workspace.list": list("personal", "/workspace/Personal", "cloud-chat"),
				"chatCopies.list": { copies },
				"chatCopies.view": (message) => ({
					title: "Copied",
					messages: [{ role: "user", content: "hi" }],
					seen: message,
				}),
				"chatCopies.get": { summary: {}, bundle: { version: 1, title: "T" } },
				"chatCopies.moved": { ok: true },
				"chat.handoff.import": {
					folder: "/workspace/repos/a",
					sessionId: "in-cloud",
				},
				...more,
			});
			const hosts = new Hosts();
			hosts.add(cloud.host);
			return { hosts, cloud };
		}

		it("lists them read-only, one offline city per computer and folder", async () => {
			const { hosts } = cloudOnly([
				copy("mac", "MacBook", "s1"),
				copy("mac", "MacBook", "s2"),
			]);
			const merged = await hosts.request({ kind: "workspace.list" });
			expect(merged.cities.map((city) => city.key)).toEqual([
				"personal",
				"copy:mac~/Users/me/repo",
			]);
			expect(merged.cities[1]).toMatchObject({
				name: "repo",
				environmentName: "MacBook · offline",
				offline: true,
				host: "copy:mac",
			});
			expect(merged.chats.slice(1)).toEqual([
				expect.objectContaining({
					sessionId: "s1",
					title: "Copy s1",
					city: "copy:mac~/Users/me/repo",
					host: "copy:mac",
					offline: true,
					preview: "Last words",
				}),
				expect.objectContaining({ sessionId: "s2" }),
			]);
		});

		it("leaves out a computer that is connected: its own list counts", async () => {
			const { hosts, cloud, mac } = twoHosts();
			cloud.host.bridge.request = async (message) =>
				message.kind === "chatCopies.list"
					? { copies: [copy("mac", "MacBook", "mac-chat")] }
					: list("personal", "/workspace/Personal", "cloud-chat");
			const merged = await hosts.request({ kind: "workspace.list" });
			expect(merged.chats.map((chat) => chat.sessionId)).toEqual([
				"cloud-chat",
				"mac-chat",
			]);
			expect(merged.chats[1].host).toBe("mac");
			expect(mac.asked.at(-1).kind).toBe("workspace.list");
		});

		it("still lists the sidebar when the copies can't be read", async () => {
			const { hosts } = cloudOnly([], {
				"chatCopies.list": new Error("unknown request"),
			});
			const merged = await hosts.request({ kind: "workspace.list" });
			expect(merged.chats.map((chat) => chat.sessionId)).toEqual([
				"cloud-chat",
			]);
		});

		it("opens one from the server and refuses anything that would change it", async () => {
			const { hosts, cloud } = cloudOnly([copy("mac", "MacBook", "s1")]);
			await hosts.request({ kind: "workspace.list" });
			const opened = await hosts.request({
				kind: "chat.open",
				folder: "/Users/me/repo",
				sessionId: "s1",
			});
			expect(opened).toMatchObject({
				title: "Copied",
				readOnly: true,
				offline: { computerId: "mac", name: "MacBook" },
			});
			expect(cloud.asked.at(-1)).toEqual({
				kind: "chatCopies.view",
				computerId: "mac",
				sessionId: "s1",
			});
			expect(
				await hosts.request({ kind: "chat.older", sessionId: "s1" }),
			).toEqual({ messages: [] });
			await expect(
				hosts.request({ kind: "chat.send", sessionId: "s1", prompt: "hi" }),
			).rejects.toThrow("MacBook is off. Continue in Cloud to carry on.");
			expect(cloud.asked.some((message) => message.kind === "chat.send")).toBe(
				false,
			);
		});

		it("continues one in the cloud from the copy, and tells the server", async () => {
			const { hosts, cloud } = cloudOnly([copy("mac", "MacBook", "s1")]);
			await hosts.request({ kind: "workspace.list" });
			const moved = await moveChat(
				hosts,
				{ folder: "/Users/me/repo", sessionId: "s1" },
				"cloud",
			);
			expect(moved).toEqual({
				host: "cloud",
				folder: "/workspace/repos/a",
				sessionId: "in-cloud",
			});
			expect(cloud.asked.slice(-3)).toEqual([
				{ kind: "chatCopies.get", computerId: "mac", sessionId: "s1" },
				{
					kind: "chat.handoff.import",
					bundle: { version: 1, title: "T" },
				},
				{
					kind: "chatCopies.moved",
					computerId: "mac",
					sessionId: "s1",
					to: { environment: "cloud", name: "Cloud", sessionId: "in-cloud" },
				},
			]);
			expect(
				hosts.route({ kind: "chat.open", sessionId: "in-cloud" }).host.id,
			).toBe("cloud");
		});

		it("shows a copy that was continued elsewhere with where it went", async () => {
			const { hosts } = cloudOnly([
				copy("mac", "MacBook", "s1", {
					movedTo: { name: "Cloud", sessionId: "in-cloud", at: "x" },
				}),
			]);
			const merged = await hosts.request({ kind: "workspace.list" });
			expect(merged.chats[1].movedTo).toEqual({
				name: "Cloud",
				sessionId: "in-cloud",
			});
		});
	});
});
