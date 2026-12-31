import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dispatch } from "./dispatch.js";
import { connectorHandlers } from "./library-connectors.js";
import type { HostContext } from "./types.js";

const context = {
	client: async () => {
		throw new Error("no daemon");
	},
	folders: async () => [],
	send: () => undefined,
	settings: { get: () => undefined, set: async () => undefined },
	openExternal: async () => undefined,
	appVersion: "9.9.9",
} as unknown as HostContext;

const add = (input: Record<string, unknown>) =>
	dispatch(
		connectorHandlers,
		{ kind: "library.addMcp", ...input },
		context,
	) as Promise<{
		ok?: boolean;
		error?: string;
		message?: string;
	}>;

describe("adding a server from a browser tab", () => {
	let home: string;
	const before = process.env.HITCHQUILL_STATE_HOME;
	beforeEach(async () => {
		home = await mkdtemp(join(tmpdir(), "hq-add-mcp-"));
		process.env.HITCHQUILL_STATE_HOME = home;
	});
	afterEach(async () => {
		if (before === undefined) delete process.env.HITCHQUILL_STATE_HOME;
		else process.env.HITCHQUILL_STATE_HOME = before;
		await rm(home, { recursive: true, force: true });
	});
	const config = async () =>
		JSON.parse(await readFile(join(home, ".hitchquill", "mcp.json"), "utf8"));

	it("writes it into the MCP settings by name and address, keeping the rest", async () => {
		await add({ name: "docs", url: "https://docs.example.test/mcp" });
		await add({ name: "issues", url: "https://issues.example.test/mcp" });
		expect((await config()).mcpServers).toEqual({
			docs: { url: "https://docs.example.test/mcp" },
			issues: { url: "https://issues.example.test/mcp" },
		});
	});

	it("refuses a bad name, a plain-http address and a name already there", async () => {
		await add({ name: "docs", url: "https://docs.example.test/mcp" });
		for (const input of [
			{ name: "no spaces", url: "https://a.example.test" },
			{ name: "plain", url: "http://a.example.test" },
			{ name: "docs", url: "https://other.example.test" },
		])
			expect(JSON.stringify(await add(input))).toMatch(/error|failed/i);
		expect(Object.keys((await config()).mcpServers)).toEqual(["docs"]);
	});

	it("never writes over settings it cannot read", async () => {
		const path = join(home, ".hitchquill", "mcp.json");
		await add({ name: "docs", url: "https://docs.example.test/mcp" });
		await writeFile(path, "{ not json");
		await expect(
			add({ name: "more", url: "https://more.example.test" }),
		).rejects.toThrow(/could not be read/);
		expect(await readFile(path, "utf8")).toBe("{ not json");
	});
});
