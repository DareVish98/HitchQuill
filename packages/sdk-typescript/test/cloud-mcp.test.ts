import { describe, expect, it } from "vitest";
import {
	chooseCloudMcpServers,
	describeCloudMcp,
	type McpConfigFile,
} from "../src/index.js";

const none = async () => undefined;

describe("chooseCloudMcpServers", () => {
	it("sends remote https servers, with the token and headers they need", async () => {
		const files: McpConfigFile[] = [
			{
				scope: "user",
				servers: {
					wiki: { url: "https://wiki.example.test/mcp" },
					jira: {
						url: "https://jira.example.test/mcp",
						tokenHeader: "X-Api-Token",
					},
					legacy: {
						url: "https://old.example.test/sse",
						headers: { "x-team": "payments" },
					},
				},
			},
		];
		const choice = await chooseCloudMcpServers(files, {
			trusted: true,
			saved: async (id) =>
				id === "jira" ? { token: "jira-token", oauth: false } : undefined,
		});
		expect(choice.skipped).toEqual([]);
		expect(choice.servers).toEqual([
			{
				id: "wiki",
				url: "https://wiki.example.test/mcp",
				transport: "streamable-http",
			},
			{
				id: "jira",
				url: "https://jira.example.test/mcp",
				transport: "streamable-http",
				token: "jira-token",
				tokenHeader: "X-Api-Token",
			},
			{
				id: "legacy",
				url: "https://old.example.test/sse",
				transport: "sse",
				headers: { "x-team": "payments" },
			},
		]);
	});

	it("leaves behind what a pod cannot use, and says why", async () => {
		const choice = await chooseCloudMcpServers(
			[
				{
					scope: "user",
					servers: {
						local: { command: "npx", args: ["-y", "some-server"] },
						here: { url: "https://localhost:3000/mcp" },
						loopback: { url: "https://127.0.0.1/mcp" },
						plain: { url: "http://wiki.example.test/mcp" },
						login: { url: "https://user:pw@wiki.example.test/mcp" },
						browser: { url: "https://slack.example.test/mcp" },
						"bad name!": { url: "https://x.example.test/mcp" },
						broken: { url: "not a url" },
						ok: { url: "https://ok.example.test/mcp" },
					},
				},
			],
			{
				trusted: true,
				saved: async (id) =>
					id === "browser" ? { token: "oauth", oauth: true } : undefined,
			},
		);
		expect(choice.servers.map((server) => server.id)).toEqual(["ok"]);
		expect(
			Object.fromEntries(choice.skipped.map((s) => [s.id, s.reason])),
		).toEqual({
			local: "it runs a program on your computer",
			here: "it is on your computer",
			loopback: "it is on your computer",
			plain: "it is not reached over https",
			login: "its address has a login in it",
			browser: "it signs in with a browser",
			"bad name!": "its name has characters the cloud cannot use",
			broken: "its address is not a valid URL",
		});
	});

	it("takes a repository's servers only when the repository is trusted, and lets it override the user's", async () => {
		const files: McpConfigFile[] = [
			{
				scope: "user",
				servers: { wiki: { url: "https://user.example.test/mcp" } },
			},
			{
				scope: "workspace",
				servers: {
					wiki: { url: "https://repo.example.test/mcp" },
					extra: { url: "https://extra.example.test/mcp" },
				},
			},
		];
		const trusted = await chooseCloudMcpServers(files, {
			trusted: true,
			saved: none,
		});
		expect(trusted.servers.map((s) => s.url)).toEqual([
			"https://repo.example.test/mcp",
			"https://extra.example.test/mcp",
		]);
		const untrusted = await chooseCloudMcpServers(files, {
			trusted: false,
			saved: none,
		});
		expect(untrusted.servers).toEqual([]);
		expect(untrusted.skipped.map((s) => s.reason)).toEqual([
			"it comes from a repository you have not trusted",
			"it comes from a repository you have not trusted",
		]);
	});

	it("caps how many go, in the order they were written", async () => {
		const servers = Object.fromEntries(
			Array.from({ length: 12 }, (_, index) => [
				`s${index}`,
				{ url: `https://s${index}.example.test/mcp` },
			]),
		);
		const choice = await chooseCloudMcpServers([{ scope: "user", servers }], {
			trusted: true,
			saved: none,
		});
		expect(choice.servers).toHaveLength(10);
		expect(choice.skipped.map((s) => s.id)).toEqual(["s10", "s11"]);
		expect(choice.skipped[0]?.reason).toBe("only 10 servers go with a task");
	});
});

describe("describeCloudMcp", () => {
	it("says what went and what stayed, briefly", () => {
		expect(
			describeCloudMcp({
				servers: [
					{ id: "wiki", url: "https://w", transport: "streamable-http" },
					{ id: "jira", url: "https://j", transport: "streamable-http" },
				],
				skipped: [
					{ id: "files", reason: "it runs a program on your computer" },
					{ id: "slack", reason: "it signs in with a browser" },
				],
			}),
		).toBe(
			"MCP: wiki, jira go with it. Staying behind: files (it runs a program on your computer); slack (it signs in with a browser).",
		);
		expect(describeCloudMcp({ servers: [], skipped: [] })).toBe("");
		expect(
			describeCloudMcp({
				servers: [{ id: "a", url: "https://a", transport: "sse" }],
				skipped: [],
			}),
		).toBe("MCP: a goes with it.");
	});
});
