import { afterEach, describe, expect, it, vi } from "vitest";
import {
	DATABRICKS_RENEWED,
	pasteDatabricksSignIn,
} from "./databricks-paste.js";

const AUTHORIZE = "https://dbc-test.cloud.databricks.com/oidc/v1/authorize?x=1";

function browser(replies) {
	const calls = [];
	const tab = { opener: {}, location: { href: "about:blank" }, close: vi.fn() };
	const events = [];
	vi.stubGlobal("window", {
		open: vi.fn(() => tab),
		dispatchEvent: (event) => events.push(event.type),
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url, init) => {
			calls.push({ url, body: init?.body });
			const [status, json] = replies.shift();
			return new Response(JSON.stringify(json), { status });
		}),
	);
	return { calls, tab, events };
}

afterEach(() => vi.unstubAllGlobals());

describe("Databricks sign-in again from a browser tab", () => {
	it("opens Databricks in a new tab and finishes with the pasted address", async () => {
		const { calls, tab, events } = browser([
			[200, { url: AUTHORIZE }],
			[200, { connection: {} }],
		]);
		const prompt = vi.fn(async () => ({
			value: " http://localhost:8020/?code=c&state=s ",
		}));
		expect(
			await pasteDatabricksSignIn(
				{ prompt },
				{ id: "id-1", host: "https://dbc-test.cloud.databricks.com" },
			),
		).toBe(true);
		expect(calls[0].url).toBe(
			"/api/v1/cloud-connections/id-1/databricks-sign-in/start",
		);
		expect(tab.location.href).toBe(AUTHORIZE);
		expect(tab.opener).toBeNull();
		expect(prompt.mock.calls[0][0].prompt).toContain(
			"dbc-test.cloud.databricks.com",
		);
		expect(calls[1].url).toBe(
			"/api/v1/cloud-connections/databricks-sign-in/finish",
		);
		expect(JSON.parse(calls[1].body)).toEqual({
			address: "http://localhost:8020/?code=c&state=s",
		});
		expect(events).toEqual([DATABRICKS_RENEWED]);
	});

	it("does nothing more when the box is closed", async () => {
		const { calls, events } = browser([[200, { url: AUTHORIZE }]]);
		expect(
			await pasteDatabricksSignIn(
				{ prompt: async () => undefined },
				{ id: "id-1" },
			),
		).toBe(false);
		expect(calls).toHaveLength(1);
		expect(events).toEqual([]);
	});

	it("closes the tab and says why when the server refuses", async () => {
		const { tab } = browser([[404, { error: "sign-in not found" }]]);
		await expect(
			pasteDatabricksSignIn({ prompt: async () => undefined }, { id: "id-1" }),
		).rejects.toThrow("Sign-in not found.");
		expect(tab.close).toHaveBeenCalled();
	});
});
