import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setChatCopiesDeps } from "./chat-copies.js";
import {
	nudgingLibraryWrites,
	type SyncRoots,
	syncOnce,
	withoutSignIns,
} from "./library-sync.js";
import { type HostContext, handler } from "./types.js";

type Stored = {
	kind: string;
	name: string;
	content: string | null;
	deleted: boolean;
	updatedAt: string;
	updatedBy: string;
	seq: number;
};

/** The team server's Library items: last change wins per item. */
function fakeServer() {
	const items = new Map<string, Stored>();
	const puts: number[] = [];
	let seq = 0;
	const fetch = (async (url: string, init: RequestInit = {}) => {
		const { pathname, searchParams } = new URL(url);
		const json = (value: unknown) =>
			new Response(JSON.stringify(value), { status: 200 });
		if (pathname === "/v1/web/workspace") return json({ enabled: true });
		if (pathname !== "/v1/library-items")
			return new Response("{}", { status: 404 });
		if ((init.method ?? "GET") === "GET") {
			const since = Number(searchParams.get("since") ?? -1);
			return json({
				items: [...items.values()].filter((item) => item.seq > since),
				now: String(seq),
			});
		}
		// As the team server takes them (chat-copy-routes.ts): its body
		// limit, its item size and its names, or the whole request fails.
		if (String(init.body).length > 16 * 1024 * 1024)
			return new Response("{}", { status: 413 });
		const body = JSON.parse(String(init.body)) as {
			from: string;
			items: Array<Omit<Stored, "seq" | "updatedBy">>;
		};
		puts.push(body.items.length);
		if (
			body.items.length > 200 ||
			body.items.some(
				(item) =>
					!/^[A-Za-z0-9._\- /@]+$/.test(item.name) ||
					(item.content?.length ?? 0) > 6 * 1024 * 1024,
			)
		)
			return new Response("{}", { status: 400 });
		const applied: unknown[] = [];
		const stale: unknown[] = [];
		for (const item of body.items) {
			const key = `${item.kind}/${item.name}`;
			const current = items.get(key);
			if (current && current.updatedAt >= item.updatedAt) {
				stale.push(current);
				continue;
			}
			seq += 1;
			items.set(key, {
				...item,
				deleted: item.deleted === true,
				updatedBy: body.from,
				seq,
			});
			applied.push({ kind: item.kind, name: item.name });
		}
		return json({ applied, stale });
	}) as typeof globalThis.fetch;
	return { items, fetch, puts };
}

async function place(name: string) {
	const root = await mkdtemp(join(tmpdir(), `hq-sync-${name}-`));
	const roots: SyncRoots = {
		home: root,
		state: root,
		dataDir: join(root, "data"),
	};
	const values = new Map<string, unknown>();
	const context: HostContext = {
		client: async () => {
			throw new Error("no daemon");
		},
		folders: async () => [],
		send: () => undefined,
		settings: {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: async (key, value) => {
				values.set(key, value);
			},
		},
		openExternal: async () => undefined,
		appVersion: "9.9.9",
	};
	const file = (...parts: string[]) => join(root, ".hitchquill", ...parts);
	return { root, roots, values, context, file };
}

async function put(path: string, content: string, at?: number) {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, content);
	if (at) await utimes(path, at / 1000, at / 1000);
}

describe("keeping the Library the same in every place", () => {
	let server: ReturnType<typeof fakeServer>;
	const made: string[] = [];
	beforeEach(() => {
		server = fakeServer();
		setChatCopiesDeps({
			fetch: server.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "t" }),
		});
	});
	afterEach(async () => {
		for (const root of made.splice(0))
			await rm(root, { recursive: true, force: true });
	});

	it("sends a computer's memory, skills and connectors, and a new workspace takes them", async () => {
		const mac = await place("mac");
		const cloud = await place("cloud");
		made.push(mac.root, cloud.root);
		await put(mac.file("MEMORY.md"), "- I prefer short answers\n");
		await put(mac.file("skills", "release", "SKILL.md"), "# Release\n");
		await put(mac.file("skills", "release", "notes", "steps.md"), "1. tag\n");
		await put(
			mac.file("mcp.json"),
			JSON.stringify({
				mcpServers: {
					jira: {
						url: "https://jira.example.test/mcp",
						headers: { Authorization: "Bearer secret-1" },
					},
					local: {
						command: "node",
						args: ["server.js"],
						env: { API_TOKEN: "secret-2", MODE: "fast" },
						apiKey: "secret-3",
					},
					"catalog-team-docs": { url: "https://docs.example.test" },
				},
			}),
		);
		mac.values.set("connectors.enabled", ["team-docs"]);

		expect(await syncOnce(mac.context, mac.roots)).toMatchObject({
			pushed: 4,
		});
		const sent = JSON.stringify([...server.items.values()]);
		expect(sent).not.toContain("secret-");
		expect(sent).not.toContain("catalog-team-docs");
		expect([...server.items.keys()].sort()).toEqual([
			"connector/jira",
			"connector/local",
			"memory/MEMORY.md",
			"skill/release",
		]);

		expect(await syncOnce(cloud.context, cloud.roots)).toMatchObject({
			pulled: 4,
			pushed: 0,
		});
		expect(await readFile(cloud.file("MEMORY.md"), "utf8")).toBe(
			"- I prefer short answers\n",
		);
		expect(
			await readFile(
				cloud.file("skills", "release", "notes", "steps.md"),
				"utf8",
			),
		).toBe("1. tag\n");
		const mcp = JSON.parse(await readFile(cloud.file("mcp.json"), "utf8"));
		expect(mcp.mcpServers.local).toEqual({
			command: "node",
			args: ["server.js"],
			env: { API_TOKEN: "", MODE: "" },
		});
		// Which team connectors are on stays each place's own.
		expect(cloud.values.get("connectors.enabled")).toBeUndefined();
		// Nothing changed since: nothing goes either way.
		expect(await syncOnce(cloud.context, cloud.roots)).toEqual({
			pulled: 0,
			pushed: 0,
		});
		expect(await syncOnce(mac.context, mac.roots)).toEqual({
			pulled: 0,
			pushed: 0,
		});
	});

	it("sends a big skill whole, in requests the server takes", async () => {
		const mac = await place("mac");
		const cloud = await place("cloud");
		made.push(mac.root, cloud.root);
		// Like a design skill with its data: files of a few MB each.
		const data = "d".repeat(3 * 1024 * 1024);
		for (const name of ["one", "two", "three", "four"]) {
			await put(mac.file("skills", name, "SKILL.md"), `# ${name}\n`);
			await put(mac.file("skills", name, "library", "sites.json"), data);
		}
		mac.values.set("connectors.enabled", ["atlassian"]);
		expect(await syncOnce(mac.context, mac.roots)).toMatchObject({
			pushed: 4,
		});
		// More than one request: together they are past the body limit.
		expect(server.puts.length).toBeGreaterThan(1);
		expect(await syncOnce(cloud.context, cloud.roots)).toMatchObject({
			pulled: 4,
		});
		expect(
			(
				await readFile(
					cloud.file("skills", "four", "library", "sites.json"),
					"utf8",
				)
			).length,
		).toBe(data.length);
		expect(cloud.values.get("connectors.enabled")).toBeUndefined();
	});

	it("leaves which team connectors are on to each place, even from an older version", async () => {
		const mac = await place("mac");
		const cloud = await place("cloud");
		made.push(mac.root, cloud.root);
		mac.values.set("connectors.enabled", ["atlassian", "slack"]);
		cloud.values.set("connectors.enabled", ["atlassian"]);
		// What an older version sent stays on the server, untouched.
		server.items.set("connector/@team", {
			kind: "connector",
			name: "@team",
			content: JSON.stringify(["slack"]),
			updatedAt: new Date().toISOString(),
			deleted: false,
			updatedBy: "older",
			seq: 0,
		});
		await syncOnce(mac.context, mac.roots);
		await syncOnce(cloud.context, cloud.roots);
		expect(mac.values.get("connectors.enabled")).toEqual([
			"atlassian",
			"slack",
		]);
		expect(cloud.values.get("connectors.enabled")).toEqual(["atlassian"]);
		expect(server.items.get("connector/@team")?.content).toBe(
			JSON.stringify(["slack"]),
		);
	});

	it("carries a change and a deletion back, keeping each place's own sign-ins", async () => {
		const mac = await place("mac");
		const cloud = await place("cloud");
		made.push(mac.root, cloud.root);
		const old = Date.now() - 60_000;
		await put(mac.file("MEMORY.md"), "first\n", old);
		await put(mac.file("skills", "release", "SKILL.md"), "# Release\n", old);
		await put(
			mac.file("mcp.json"),
			JSON.stringify({
				mcpServers: { local: { command: "node", env: { API_TOKEN: "mac" } } },
			}),
			old,
		);
		await syncOnce(mac.context, mac.roots);
		await syncOnce(cloud.context, cloud.roots);
		// The workspace signs in on its own, then edits the memory.
		await put(
			cloud.file("mcp.json"),
			JSON.stringify({
				mcpServers: {
					local: {
						command: "node",
						args: ["--fast"],
						env: { API_TOKEN: "ws" },
					},
				},
			}),
		);
		await put(cloud.file("MEMORY.md"), "second\n");
		expect(await syncOnce(cloud.context, cloud.roots)).toMatchObject({
			pushed: 2,
		});
		// The computer drops the skill.
		await rm(mac.file("skills", "release"), { recursive: true });
		expect(await syncOnce(mac.context, mac.roots)).toMatchObject({
			pulled: 2,
			pushed: 1,
		});
		expect(await readFile(mac.file("MEMORY.md"), "utf8")).toBe("second\n");
		const mcp = JSON.parse(await readFile(mac.file("mcp.json"), "utf8"));
		expect(mcp.mcpServers.local).toEqual({
			command: "node",
			args: ["--fast"],
			env: { API_TOKEN: "mac" },
		});
		await syncOnce(cloud.context, cloud.roots);
		await expect(stat(cloud.file("skills", "release"))).rejects.toThrow();
	});

	it("keeps the newer change when both places changed the same item", async () => {
		const mac = await place("mac");
		const cloud = await place("cloud");
		made.push(mac.root, cloud.root);
		await put(mac.file("MEMORY.md"), "base\n", Date.now() - 120_000);
		await syncOnce(mac.context, mac.roots);
		await syncOnce(cloud.context, cloud.roots);
		await put(cloud.file("MEMORY.md"), "cloud, later\n", Date.now() - 10_000);
		await put(mac.file("MEMORY.md"), "mac, earlier\n", Date.now() - 60_000);
		await syncOnce(cloud.context, cloud.roots);
		await syncOnce(mac.context, mac.roots);
		expect(await readFile(mac.file("MEMORY.md"), "utf8")).toBe(
			"cloud, later\n",
		);
	});

	it("never writes a skill file outside its folder", async () => {
		const cloud = await place("cloud");
		made.push(cloud.root);
		server.items.set("skill/evil", {
			kind: "skill",
			name: "evil",
			content: JSON.stringify({
				files: { "../../escape.md": "x", "ok.md": "fine" },
			}),
			deleted: false,
			updatedAt: new Date().toISOString(),
			updatedBy: "other",
			seq: 1,
		});
		await syncOnce(cloud.context, cloud.roots);
		expect(await readFile(cloud.file("skills", "evil", "ok.md"), "utf8")).toBe(
			"fine",
		);
		await expect(stat(join(cloud.root, "escape.md"))).rejects.toThrow();
	});

	it("drops anything that looks like a sign-in from a server entry", () => {
		expect(
			withoutSignIns({
				url: "https://x.example.test",
				headers: { Authorization: "Bearer a" },
				bearerToken: "b",
				clientSecret: "c",
				timeout: 30,
			}),
		).toEqual({
			url: "https://x.example.test",
			headers: { Authorization: "" },
			timeout: 30,
		});
	});

	it("nudges the sync after a Library change", async () => {
		const ran: string[] = [];
		const wrapped = nudgingLibraryWrites({
			"library.memoryEdit": handler(
				() => ({}),
				() => {
					ran.push("edit");
					return { ok: true };
				},
			),
			"library.data": handler(
				() => ({}),
				() => "same",
			),
		});
		const context = {} as HostContext;
		expect(
			await wrapped["library.memoryEdit"]?.run({} as never, context),
		).toEqual({
			ok: true,
		});
		expect(ran).toEqual(["edit"]);
	});
});
