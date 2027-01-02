import { describe, expect, it, vi } from "vitest";

vi.mock(
	"@shell/credentialBroker",
	async () =>
		await import("../../../hitchquill-code/extension/src/credentialBroker.js"),
);
vi.mock(
	"@shell/crashRecovery",
	async () =>
		await import("../../../hitchquill-code/extension/src/crashRecovery.js"),
);
vi.mock(
	"@shell/themeColors",
	async () =>
		await import("../../../hitchquill-code/extension/src/themeColors.js"),
);
vi.mock(
	"@hitchquill/core/support",
	async () => await import("../../../../packages/core/src/support.js"),
);
vi.mock(
	"@hitchquill/core/update",
	async () => await import("../../../../packages/core/src/update.js"),
);

import {
	accountHandlers,
	checkFeedback,
	checkProvider,
	setAccountDeps,
} from "./account.js";
import {
	accountConfig,
	daemonAccountEnv,
	loadBuildConfig,
	providerProfile,
	updateEndpoint,
} from "./account-config.js";
import { MemoryStore } from "./account-secrets.js";
import { safeSignInUrl, statusLine } from "./account-service.js";
import { dispatch } from "./dispatch.js";
import type { HostContext } from "./types.js";

function fakeClient() {
	const listeners: Record<string, Array<(value: unknown) => void>> = {};
	const on = (name: string) => (listener: (value: never) => void) => {
		const set = listeners[name] ?? [];
		listeners[name] = set;
		set.push(listener as (value: unknown) => void);
		return () => undefined;
	};
	const calls: Array<[string, unknown?]> = [];
	const client = {
		calls,
		emit: (name: string, value: unknown) => {
			for (const listener of listeners[name] ?? []) listener(value);
		},
		configureArtifacts: async (params: unknown) => {
			calls.push(["configure", params]);
			return {};
		},
		setDatabricksRefreshToken: async (token: string) => {
			calls.push(["databricks", token]);
			return { ok: true };
		},
		onArtifactCredentialUpdated: on("artifact"),
		onDatabricksOAuthRefreshTokenRotated: on("rotated"),
		onDatabricksSignInNeeded: on("needed"),
		signInArtifacts: async () => ({
			authorizeUrl: "https://server.example.test/auth/start?state=1",
			expiresAt: new Date().toISOString(),
		}),
		signOutArtifacts: async () => {
			calls.push(["signOut"]);
			return {};
		},
		listSessionSummaries: async () => [
			{ isRunning: true },
			{ isRunning: false },
		],
		rpc: {
			transport: {
				restart: async () => {
					calls.push(["restart"]);
				},
			},
		},
		initialize: async () => undefined,
		daemonHealth: async () => ({}),
		testProvider: async (params: unknown) => {
			calls.push(["test", params]);
			return {
				ok: true,
				message: "Ready",
				latencyMs: 12,
				issues: [],
				diagnostics: [],
			};
		},
		reconcileUsage: async () => ({ checked: 1 }),
	};
	return client;
}

function setup(build: Record<string, unknown> = {}) {
	const client = fakeClient();
	const values = new Map<string, unknown>();
	const sent: Array<Record<string, unknown>> = [];
	const opened: string[] = [];
	const clipboard: string[] = [];
	const context: HostContext = {
		client: async () => client as never,
		folders: async () => [{ path: "/home/you", name: "Personal", home: true }],
		send: (topic, payload) => sent.push({ topic, ...payload }),
		settings: {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: async (key, value) => {
				values.set(key, value);
			},
		},
		openExternal: async () => undefined,
		appVersion: "2.0.0",
	};
	// The browser line (remote-service.ts) is told of every change of person.
	const remoteChanges: number[] = [];
	context.remoteControl = {
		state: async () => ({
			enabled: false,
			available: true,
			connected: false,
			browsers: 0,
		}),
		set: async () => ({
			enabled: false,
			available: true,
			connected: false,
			browsers: 0,
		}),
		disconnectAll: async () => undefined,
		denyPairing: () => undefined,
		accountChanged: async () => {
			remoteChanges.push(Date.now());
		},
	};
	const store = new MemoryStore();
	const requests: string[] = [];
	setAccountDeps(async () => ({
		store,
		build,
		env: {},
		fetch: (async (url: string) => {
			requests.push(String(url));
			if (String(url).endsWith("/auth/me"))
				return new Response(
					JSON.stringify({
						tenantId: "tenant-1",
						userId: "sam",
						name: "Sam Rivera",
						email: "sam@example.test",
						roles: ["admin"],
						edition: "business",
					}),
				);
			if (String(url).endsWith("/v1/feedback"))
				return new Response("{}", { status: 201 });
			return new Response("{}", { status: 404 });
		}) as typeof fetch,
		openBrowser: async (url) => {
			opened.push(url);
			return true;
		},
		clipboard: async (text) => {
			clipboard.push(text);
		},
		focused: () => false,
		focusWindow: () => undefined,
		quit: () => undefined,
		signInToDatabricks: async () => ({ refreshToken: "db-refresh" }),
		signInTimeoutMs: 1000,
	}));
	const call = (kind: string, fields: Record<string, unknown> = {}) =>
		dispatch(accountHandlers, { kind, ...fields }, context);
	return {
		client,
		values,
		sent,
		opened,
		clipboard,
		store,
		requests,
		call,
		remoteChanges,
	};
}

const SERVER = {
	"hitchquill.artifacts.serverUrl": "https://server.example.test",
};

describe("account config", () => {
	it("reads the build's config, and skips it for isolated runs", () => {
		const read = () => JSON.stringify(SERVER);
		expect(loadBuildConfig("x", {}, read)).toEqual(SERVER);
		expect(
			loadBuildConfig("x", { HITCHQUILL_SKIP_DEFAULT_CONFIG: "1" }, read),
		).toEqual({});
		expect(loadBuildConfig("x", {}, () => "not json")).toEqual({});
	});

	it("lets provider setup override the build and the login gate stay on", () => {
		const config = accountConfig(
			{
				...SERVER,
				"hitchquill.login.required": true,
				"hitchquill.provider.kind": "databricks",
				"hitchquill.provider.databricksHost": "https://ws.example.test/",
			},
			{ kind: "local", baseUrl: "http://127.0.0.1:1234/v1" },
			{},
			false,
		);
		expect(config.loginRequired).toBe(true);
		expect(config.provider.kind).toBe("local");
		expect(config.provider.databricksHost).toBe("https://ws.example.test");
		expect(config.serverUrl).toBe("https://server.example.test");
		expect(
			accountConfig({ "hitchquill.login.required": true }, undefined, {
				HITCHQUILL_SKIP_LOGIN: "1",
			}).loginRequired,
		).toBe(false);
	});

	it("refuses a plain-http server that is not local", () => {
		expect(
			accountConfig(
				{ "hitchquill.artifacts.serverUrl": "http://server.example.test" },
				undefined,
				{},
			).serverUrl,
		).toBe("");
	});

	it("gives the daemon no secrets and says local-only without a server", () => {
		const env = daemonAccountEnv(accountConfig({}, undefined, {}), {});
		expect(env.HITCHQUILL_LOCAL_ONLY).toBe("1");
		expect(Object.keys(env).join(" ")).not.toMatch(/_TOKEN\b|API_KEY|SECRET/);
	});

	it("finds the update source like HitchQuill Code", () => {
		expect(updateEndpoint("", "")).toBe("");
		expect(updateEndpoint("", "https://s.example.test/")).toBe(
			"https://s.example.test",
		);
		expect(updateEndpoint("github:owner/repo", "")).toBe("github:owner/repo");
	});

	it("builds the provider profile only with the secret it needs", () => {
		const config = accountConfig(
			{},
			{
				kind: "databricks",
				databricksHost: "https://ws.example.test",
				databricksAuth: "pat",
			},
			{},
		);
		expect(() => providerProfile(config, {})).toThrow("personal access token");
		expect(providerProfile(config, { apiKey: "k" })).toMatchObject({
			auth: { type: "databricks-pat", token: "k" },
		});
	});
});

describe("account checks", () => {
	it("checks provider choices field by field", () => {
		expect(() =>
			checkProvider({
				provider: "openai-compatible",
				baseUrl: "http://example.test/v1",
			}),
		).toThrow("HTTPS");
		expect(() =>
			checkProvider({ provider: "local", baseUrl: "http://10.0.0.5:11434/v1" }),
		).toThrow("confirm");
		expect(
			checkProvider({
				provider: "local",
				baseUrl: "http://127.0.0.1:11434/v1/",
				localServer: "ollama",
				apiKey: "",
			}),
		).toEqual({
			settings: {
				kind: "local",
				baseUrl: "http://127.0.0.1:11434/v1",
				localServer: "ollama",
				allowExternal: false,
			},
			apiKey: undefined,
		});
		expect(
			checkProvider({
				provider: "databricks",
				databricksHost: "https://ws.example.test",
				databricksAuth: "oauth-user",
				apiKey: "ignored",
			}).apiKey,
		).toBeNull();
		expect(() =>
			checkProvider({
				provider: "databricks",
				databricksHost: "https://ws.example.test",
				databricksAuth: "pat",
			}),
		).toThrow("personal access token");
		expect(() => checkProvider({ provider: "shell" })).toThrow(
			"provider is not valid",
		);
	});

	it("checks feedback files", () => {
		expect(checkFeedback({ text: "Nice" })).toEqual({
			text: "Nice",
			files: [],
		});
		expect(() =>
			checkFeedback({
				text: "x",
				files: [{ name: "../a", contentType: "text/plain", base64: "YQ==" }],
			}),
		).toThrow("not a file name");
		expect(() =>
			checkFeedback({
				text: "x",
				files: [{ name: "a.txt", contentType: "text/plain", base64: "@@" }],
			}),
		).toThrow("not valid");
		expect(() =>
			checkFeedback({
				text: "x",
				files: Array.from({ length: 6 }, () => ({
					name: "a.txt",
					contentType: "text/plain",
					base64: "YQ==",
				})),
			}),
		).toThrow("too many");
	});

	it("only follows safe sign-in links", () => {
		expect(safeSignInUrl("https://s.example.test/x")).toContain("https://");
		expect(safeSignInUrl("http://localhost:4310/x")).toContain("localhost");
		expect(() => safeSignInUrl("http://s.example.test/x")).toThrow("unsafe");
		expect(() => safeSignInUrl("javascript:alert(1)")).toThrow("unsafe");
	});

	it("says how the person is signed in", () => {
		expect(statusLine({ name: "A" }, true, true)).toBe(
			"Signed in with Azure AD",
		);
		expect(statusLine({}, true, false)).toBe("Not signed in");
		expect(statusLine({}, false, false)).toBe("Working on this computer");
	});
});

describe("account requests", () => {
	it("signs in through the browser, keeps the token out of the page", async () => {
		const { call, client, opened, sent, store } = setup({
			...SERVER,
			"hitchquill.login.required": true,
		});
		expect(await call("account.status")).toMatchObject({
			workAccount: true,
			server: true,
			signedIn: false,
			status: "Not signed in",
		});
		const { url } = (await call("account.signIn")) as { url: string };
		expect(opened).toEqual([url]);
		client.emit("artifact", {
			serverUrl: "https://server.example.test",
			token: "secret-token",
		});
		await vi.waitFor(() =>
			expect(sent.some((message) => message.signIn === "done")).toBe(true),
		);
		const status = await call("account.status");
		expect(status).toMatchObject({
			signedIn: true,
			name: "Sam Rivera",
			email: "sam@example.test",
			admin: true,
			status: "Signed in with Azure AD",
		});
		expect(JSON.stringify(status)).not.toContain("secret-token");
		expect(store.values.get("hitchquill.artifacts.serverToken")).toBe(
			"secret-token",
		);
	});

	it("signs out of the server and Databricks, and restarts the daemons", async () => {
		const { call, client, store } = setup(SERVER);
		await store.store("hitchquill.provider.databricksOAuthRefreshToken", "r");
		await call("account.status");
		await call("account.signOut");
		expect(client.calls.map(([name]) => name)).toEqual(
			expect.arrayContaining(["signOut", "restart"]),
		);
		expect(
			store.values.get("hitchquill.provider.databricksOAuthRefreshToken"),
		).toBeUndefined();
		expect(await call("account.workingRuns")).toEqual({ count: 1 });
	});

	it("stops using this computer from the browser on sign-out", async () => {
		const { call, remoteChanges, values, store } = setup(SERVER);
		await store.store("hitchquill.artifacts.serverToken", "t");
		await values.set("account", { userId: "tenant-1/sam", name: "Sam" });
		const before = remoteChanges.length;
		await call("account.signOut");
		expect(remoteChanges.length).toBeGreaterThan(before);
		expect(values.get("account")).toBeUndefined();
	});

	it("saves a provider with its key in secure storage and tests it", async () => {
		const { call, client, store, values } = setup();
		await call("account.provider.save", {
			provider: "openai-compatible",
			baseUrl: "https://models.example.test/v1",
			apiKey: "sk-test",
		});
		expect(values.get("provider")).toEqual({
			kind: "openai-compatible",
			baseUrl: "https://models.example.test/v1",
		});
		expect(store.values.get("hitchquill.provider.apiKey")).toBe("sk-test");
		expect(JSON.stringify([...values.values()])).not.toContain("sk-test");
		expect(await call("account.provider.test")).toMatchObject({ ok: true });
		expect(client.calls.find(([name]) => name === "test")?.[1]).toMatchObject({
			profile: { kind: "openai-compatible", auth: { apiKey: "sk-test" } },
		});
	});

	it("signs in to Databricks and hands the sign-in to the daemons", async () => {
		const { call, client, store, values, sent } = setup();
		await expect(call("account.databricksSignIn")).rejects.toThrow(
			"workspace URL",
		);
		values.set("provider", {
			kind: "databricks",
			databricksHost: "https://ws.example.test",
			databricksAuth: "cli",
		});
		await call("account.status");
		await call("account.databricksSignIn");
		expect(
			store.values.get("hitchquill.provider.databricksOAuthRefreshToken"),
		).toBe("db-refresh");
		expect(values.get("provider")).toMatchObject({
			databricksAuth: "oauth-user",
		});
		expect(client.calls).toContainEqual(["databricks", "db-refresh"]);
		// The page takes down its "sign in again" notice, wherever the
		// sign-in was started from.
		expect(sent).toContainEqual({ topic: "account", databricksSignedIn: true });
	});

	it("copies support details and sends feedback only when signed in", async () => {
		const first = setup(SERVER);
		await first.call("account.copySupportDetails");
		expect(first.clipboard[0]).toContain("HitchQuill support details");
		await expect(
			first.call("account.feedback.send", { text: "Hi" }),
		).rejects.toThrow("Sign in");
		const { call, store, requests } = setup(SERVER);
		await store.store("hitchquill.artifacts.serverToken", "t");
		await call("account.feedback.send", { text: "Hi" });
		expect(requests).toContain("https://server.example.test/v1/feedback");
	});

	it("has nowhere to check for updates without a source", async () => {
		const { call } = setup();
		expect(await call("account.updates.check")).toEqual({
			status: "no-source",
		});
		await expect(
			call("account.updates.open", { which: "notes" }),
		).rejects.toThrow("Check for updates first");
		await expect(call("account.openDashboard")).rejects.toThrow(
			"no team server",
		);
	});

	it("refuses an unknown theme colour", async () => {
		const { call, values } = setup();
		await call("account.setThemeColours", { accent: "ember", grey: "slate" });
		expect(values.get("themeColours")).toEqual({
			accent: "ember",
			grey: "slate",
		});
		await expect(
			call("account.setThemeColours", { accent: "red;", grey: "slate" }),
		).rejects.toThrow("not valid");
	});
});
