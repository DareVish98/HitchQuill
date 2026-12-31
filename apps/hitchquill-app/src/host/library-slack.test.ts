import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vitest does not read tsconfig paths: point the shared modules at their files.
vi.mock(
	"@shell/credentialBroker",
	() => import("../../../hitchquill-code/extension/src/credentialBroker.js"),
);
vi.mock(
	"@shell/edition",
	() => import("../../../hitchquill-code/extension/src/edition.js"),
);

/** The sign-in, as the account service would hold it. */
const account = { serverUrl: "https://hq.example.test", on: true };
vi.mock("./account.js", () => ({
	accountService: async () => ({
		config: () => ({ serverUrl: account.serverUrl }),
		signedIn: async () => account.on,
		identity: () => ({}),
		broker: { text: async () => (account.on ? "token-1" : undefined) },
	}),
}));

import { RequestError } from "./check.js";
import { dispatch } from "./dispatch.js";
import { slackHandlers, slackPrefs } from "./library-slack.js";
import type { HostContext } from "./types.js";

const context = {} as HostContext;
const run = (kind: string, fields: Record<string, unknown> = {}) =>
	dispatch(slackHandlers, { kind, ...fields }, context);

const PREFS = {
	notify: {
		done: true,
		error: true,
		approval: true,
		input: true,
		plan: false,
		scheduled: true,
	},
	onlyWhenAway: false,
	quiet: { enabled: false, from: "22:00", to: "08:00", timeZone: "UTC" },
	approvals: true,
	remoteControl: false,
	startWhere: "computer-then-cloud",
	model: "",
	effort: "",
};

type Seen = { url: string; method: string; body?: unknown; auth?: string };
let seen: Seen[] = [];
let answer: (seen: Seen) => Response = () => new Response("{}");

beforeEach(() => {
	account.on = true;
	account.serverUrl = "https://hq.example.test";
	seen = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
		const entry: Seen = {
			url: String(url),
			method: init.method ?? "GET",
			...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
			auth: (init.headers as Record<string, string>)?.authorization,
		};
		seen.push(entry);
		return answer(entry);
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("Library → Slack", () => {
	it("says so when nobody is signed in, without asking the server", async () => {
		account.on = false;
		expect(await run("library.slack.state")).toEqual({
			available: false,
			signedIn: false,
		});
		expect(seen).toEqual([]);
	});

	it("says there is no server when the build has none", async () => {
		account.serverUrl = "";
		expect(await run("library.slack.state")).toMatchObject({
			available: false,
			server: false,
		});
		expect(seen).toEqual([]);
	});

	it("passes the server's answer through with the person's sign-in", async () => {
		const me = {
			available: true,
			policy: { enabled: true },
			linked: null,
			pending: null,
			prefs: PREFS,
			tasks: [],
		};
		answer = () => new Response(JSON.stringify(me));
		expect(await run("library.slack.state")).toEqual(me);
		expect(seen).toEqual([
			{
				url: "https://hq.example.test/v1/slack/me",
				method: "GET",
				auth: "Bearer token-1",
			},
		]);
	});

	it("says what went wrong when the server can't be reached", async () => {
		answer = () => new Response("down", { status: 502 });
		expect(await run("library.slack.state")).toMatchObject({
			available: false,
			problem: expect.stringContaining("Couldn't reach"),
		});
	});

	it("sends the code to confirm the link", async () => {
		answer = () => new Response(JSON.stringify({ available: true }));
		await run("library.slack.confirm", { code: " 123 456 " });
		expect(seen[0]).toMatchObject({
			url: "https://hq.example.test/v1/slack/link/confirm",
			method: "POST",
			body: { code: "123456" },
		});
	});

	it("refuses a code that is not 6 digits", async () => {
		await expect(
			run("library.slack.confirm", { code: "12ab" }),
		).rejects.toThrow(RequestError);
		expect(seen).toEqual([]);
	});

	it("shows the server's words when it refuses", async () => {
		answer = () =>
			new Response(JSON.stringify({ error: "That code has expired." }), {
				status: 400,
			});
		await expect(
			run("library.slack.confirm", { code: "123456" }),
		).rejects.toThrow("That code has expired.");
	});

	it("saves the whole settings object", async () => {
		answer = () => new Response(JSON.stringify({ available: true }));
		await run("library.slack.setPrefs", {
			prefs: { ...PREFS, extra: "dropped" },
		});
		expect(seen[0]).toMatchObject({
			url: "https://hq.example.test/v1/slack/prefs",
			method: "PUT",
			body: { prefs: PREFS },
		});
	});

	it("keeps the model and effort for Slack chats, and reads older settings", () => {
		expect(
			slackPrefs({ ...PREFS, model: "databricks-claude-opus", effort: "high" }),
		).toMatchObject({ model: "databricks-claude-opus", effort: "high" });
		const { model: _model, effort: _effort, ...older } = PREFS;
		expect(slackPrefs(older)).toMatchObject({ model: "", effort: "" });
	});

	it("refuses settings that are not right", async () => {
		const bad = [
			undefined,
			{ ...PREFS, onlyWhenAway: "yes" },
			{ ...PREFS, notify: { ...PREFS.notify, plan: undefined } },
			{ ...PREFS, quiet: { ...PREFS.quiet, from: "25:00" } },
			{ ...PREFS, quiet: { ...PREFS.quiet, to: "8:00" } },
			{ ...PREFS, quiet: { ...PREFS.quiet, timeZone: "x".repeat(65) } },
			{ ...PREFS, quiet: { ...PREFS.quiet, timeZone: "Europe/<b>" } },
			{ ...PREFS, startWhere: "anywhere" },
			{ ...PREFS, model: "a model; rm" },
			{ ...PREFS, effort: "huge" },
		];
		for (const prefs of bad) {
			expect(() => slackPrefs(prefs)).toThrow(RequestError);
			await expect(run("library.slack.setPrefs", { prefs })).rejects.toThrow(
				RequestError,
			);
		}
		expect(seen.filter((entry) => entry.method === "PUT")).toEqual([]);
	});

	it("changes only what it is given, the rest as saved", async () => {
		answer = (entry) =>
			new Response(
				JSON.stringify(
					entry.method === "GET"
						? { available: true, prefs: { ...PREFS, approvals: false } }
						: { available: true },
				),
			);
		await run("library.slack.setPrefs", {
			model: "databricks-claude-sonnet",
		});
		await run("library.slack.setPrefs", {
			prefs: { effort: "high", quiet: { enabled: true } },
		});
		const puts = seen.filter((entry) => entry.method === "PUT");
		expect(puts[0]?.body).toEqual({
			prefs: { ...PREFS, approvals: false, model: "databricks-claude-sonnet" },
		});
		expect(puts[1]?.body).toEqual({
			prefs: {
				...PREFS,
				approvals: false,
				effort: "high",
				quiet: { ...PREFS.quiet, enabled: true },
			},
		});
	});

	it("unlinks and asks for a link with the right calls", async () => {
		answer = () => new Response(JSON.stringify({}));
		await run("library.slack.link");
		await run("library.slack.unlink");
		expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
			"POST https://hq.example.test/v1/slack/link",
			"DELETE https://hq.example.test/v1/slack/link",
		]);
	});
});
