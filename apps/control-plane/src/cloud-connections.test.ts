import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	ConnectionError,
	ConnectionService,
	checkConnectionHost,
	checkConnectionName,
	InMemoryConnectionRows,
	type Refresher,
	revokeDatabricksToken,
	SLACK_HOST,
	slackRefresher,
} from "./cloud-connections.js";
import { parseSecretKeys, SecretBox } from "./secret-box.js";

const HOST = "https://acme-prod.cloud.databricks.com";
const keyText = () => `k1:${randomBytes(32).toString("base64")}`;

/** A Databricks that rotates refresh tokens the way the real one does: each
 * refresh token works once, and answers with the next. */
function fakeDatabricks(options: { life?: number } = {}) {
	let current = "rt-0";
	let counter = 0;
	const log: string[] = [];
	const refresher: Refresher = async (_host, _client, token) => {
		log.push(token);
		if (token !== current)
			return {
				ok: false,
				permanent: true,
				reason: "Databricks no longer accepts this sign-in.",
			};
		counter += 1;
		current = `rt-${counter}`;
		return {
			ok: true,
			grant: {
				accessToken: `at-${counter}`,
				expiresIn: options.life ?? 3600,
				refreshToken: current,
			},
		};
	};
	return {
		refresher,
		log,
		get current() {
			return current;
		},
		revoke(next = "revoked") {
			current = next;
		},
	};
}

function setup(options: { life?: number; clock?: { now: Date } } = {}) {
	const clock = options.clock ?? { now: new Date("2026-11-24T10:00:00Z") };
	const db = fakeDatabricks({ life: options.life });
	const rows = new InMemoryConnectionRows();
	const audit: Array<Record<string, unknown>> = [];
	const service = new ConnectionService({
		rows,
		box: new SecretBox(parseSecretKeys(keyText())),
		refresher: db.refresher,
		now: () => clock.now,
		audit: (event) => {
			audit.push(event);
		},
		env: {},
	});
	return { clock, db, rows, service, audit };
}

const input = {
	name: "prod",
	host: HOST,
	clientId: "databricks-cli",
	refreshToken: "rt-0",
};

describe("hosts and names", () => {
	it("only a Databricks workspace's own https name, or one the deployment added", () => {
		expect(checkConnectionHost(HOST, {})).toEqual({ ok: true, host: HOST });
		expect(checkConnectionHost("https://X.azuredatabricks.net/", {})).toEqual({
			ok: true,
			host: "https://x.azuredatabricks.net",
		});
		for (const bad of [
			"http://a.cloud.databricks.com",
			"https://localhost",
			"https://127.0.0.1",
			"https://169.254.169.254",
			"https://evil.example.com",
			"https://a.cloud.databricks.com.evil.com",
			"https://u:p@a.cloud.databricks.com",
			"https://a.cloud.databricks.com:8443",
			"https://a.cloud.databricks.com/path",
			"not a url",
		])
			expect(checkConnectionHost(bad, {}).ok, bad).toBe(false);
		expect(
			checkConnectionHost("https://dbx.corp.example", {
				HITCHQUILL_CONNECTION_HOSTS: "*.corp.example",
			}).ok,
		).toBe(true);
	});

	it("names are profile-safe", () => {
		expect(checkConnectionName("prod")).toBeUndefined();
		expect(checkConnectionName("my-prod_2")).toBeUndefined();
		for (const bad of ["", "1prod", "pro d", "a".repeat(33), "pr]od", "pro\nd"])
			expect(checkConnectionName(bad), bad).toBeDefined();
	});
});

describe("a connection", () => {
	it("takes over the sign-in with one refresh, so the app's copy is dead", async () => {
		const { service, db, rows } = setup();
		const view = await service.create("t", "alice", input);
		expect(view).toMatchObject({ name: "prod", host: HOST, status: "active" });
		expect(JSON.stringify(view)).not.toMatch(/rt-|at-/);
		// The refresh token the app held was used; the server's is the next one.
		expect(db.log).toEqual(["rt-0"]);
		expect(db.current).toBe("rt-1");
		// Stored sealed, never as text.
		const stored = await rows.get("t", view.id);
		expect(JSON.stringify(stored)).not.toMatch(/"rt-|"at-/);
		expect(stored?.refreshSealed).toMatch(/^v1\./);
	});

	it("refuses a sign-in Databricks does not accept, and keeps nothing", async () => {
		const { service, rows } = setup();
		await expect(
			service.create("t", "alice", { ...input, refreshToken: "wrong" }),
		).rejects.toThrow(/did not accept/);
		expect(await rows.list("t", "alice")).toEqual([]);
	});

	it("hands out the cached token while it has life, and renews it when it does not", async () => {
		const { service, db, clock } = setup({ life: 3600 });
		const view = await service.create("t", "alice", input);
		const a = await service.accessToken("t", view.id, {
			actor: "alice",
			purpose: "run-start",
		});
		const b = await service.accessToken("t", view.id, {
			actor: "alice",
			purpose: "run-start",
		});
		expect(a).toMatchObject({ ok: true, token: "at-1" });
		expect(b).toMatchObject({ ok: true, token: "at-1" });
		expect(db.log).toHaveLength(1);
		// 55 minutes on, 5 minutes are left: a pod would get a token about to
		// die, so it is renewed first.
		clock.now = new Date(clock.now.getTime() + 55 * 60_000);
		const c = await service.accessToken("t", view.id, {
			actor: "alice",
			purpose: "run-start",
		});
		expect(c).toMatchObject({ ok: true, token: "at-2" });
		expect(db.log).toEqual(["rt-0", "rt-1"]);
	});

	it("rotates the refresh token atomically: two runs starting together refresh once", async () => {
		const { service, db, clock } = setup({ life: 1200 });
		const view = await service.create("t", "alice", input);
		clock.now = new Date(clock.now.getTime() + 15 * 60_000);
		const results = await Promise.all(
			Array.from({ length: 5 }, () =>
				service.accessToken("t", view.id, {
					actor: "alice",
					purpose: "run-start",
				}),
			),
		);
		expect(results.every((r) => r.ok)).toBe(true);
		expect(new Set(results.map((r) => (r.ok ? r.token : ""))).size).toBe(1);
		// rt-0 at creation, one more for all five callers: never a reused token.
		expect(db.log).toEqual(["rt-0", "rt-1"]);
	});

	it("marks a refused sign-in as needing the person, drops its tokens, and tasks fail plainly", async () => {
		const { service, db, rows, clock, audit } = setup({ life: 1200 });
		const view = await service.create("t", "alice", input);
		db.revoke();
		clock.now = new Date(clock.now.getTime() + 15 * 60_000);
		const result = await service.accessToken("t", view.id, {
			actor: "alice",
			purpose: "run-start",
			runId: "r1",
		});
		expect(result).toMatchObject({ ok: false, needsSignIn: true });
		const stored = await rows.get("t", view.id);
		expect(stored).toMatchObject({ status: "needs_sign_in" });
		expect(stored?.refreshSealed).toBeUndefined();
		expect(stored?.accessSealed).toBeUndefined();
		const listed = await service.list("t", "alice");
		expect(listed[0]?.problem).toMatch(/no longer accepts/);
		// A later run does not even call Databricks.
		const before = db.log.length;
		const again = await service.accessToken("t", view.id, {
			actor: "alice",
			purpose: "run-start",
		});
		expect(again).toMatchObject({ ok: false, needsSignIn: true });
		expect(db.log).toHaveLength(before);
		expect(
			audit.some((e) => e.action === "cloud-connection.token-failed"),
		).toBe(true);
		// Signing in again makes it work, with the same name.
		const fresh = await service.signInAgain("t", "alice", view.id, db.current);
		expect(fresh?.status).toBe("active");
	});

	it("a network failure is not a revoked sign-in", async () => {
		const { rows, clock } = setup();
		let up = true;
		const flaky: Refresher = async () =>
			up
				? {
						ok: true,
						grant: { accessToken: "a", expiresIn: 1200, refreshToken: "r2" },
					}
				: { ok: false, permanent: false, reason: "could not reach Databricks" };
		const service = new ConnectionService({
			rows,
			box: new SecretBox(parseSecretKeys(keyText())),
			refresher: flaky,
			now: () => clock.now,
			env: {},
		});
		const view = await service.create("t", "alice", input);
		up = false;
		clock.now = new Date(clock.now.getTime() + 15 * 60_000);
		const result = await service.accessToken("t", view.id, {
			actor: "alice",
			purpose: "run-start",
		});
		expect(result).toMatchObject({ ok: false, needsSignIn: false });
		expect((await service.list("t", "alice"))[0]?.status).toBe("active");
		up = true;
		expect(
			await service.accessToken("t", view.id, {
				actor: "alice",
				purpose: "run-start",
			}),
		).toMatchObject({ ok: true });
	});

	it("keeps an unused sign-in alive by renewing it, and reports one that lapsed", async () => {
		const { service, db, clock } = setup();
		const view = await service.create("t", "alice", input);
		expect(await service.keepAlive()).toEqual({ checked: 0, needSignIn: 0 });
		clock.now = new Date(clock.now.getTime() + 13 * 3_600_000);
		expect(await service.keepAlive()).toEqual({ checked: 1, needSignIn: 0 });
		expect(db.log).toEqual(["rt-0", "rt-1"]);
		db.revoke();
		clock.now = new Date(clock.now.getTime() + 13 * 3_600_000);
		expect(await service.keepAlive()).toEqual({ checked: 1, needSignIn: 1 });
		expect((await service.list("t", "alice"))[0]?.status).toBe("needs_sign_in");
		expect(view.id).toBeDefined();
	});

	it("is owner-scoped: another person cannot see, re-sign or remove it", async () => {
		const { service, rows } = setup();
		const view = await service.create("t", "alice", input);
		expect(await service.list("t", "mallory")).toEqual([]);
		expect(await service.owned("t", "mallory", view.id)).toBeUndefined();
		expect(
			await service.signInAgain("t", "mallory", view.id, "x"),
		).toBeUndefined();
		expect(await service.remove("t", "mallory", view.id)).toBe(false);
		expect(await rows.get("t", view.id)).toBeDefined();
		// Another tenant's id is nothing either.
		expect(await service.owned("t2", "alice", view.id)).toBeUndefined();
	});

	it("limits the count and the names, and refuses a repeated name", async () => {
		const { service } = setup();
		await service.create("t", "alice", input);
		await expect(
			service.create("t", "alice", { ...input, refreshToken: "x" }),
		).rejects.toThrow(ConnectionError);
		await expect(
			service.create("t", "alice", { ...input, name: "bad name" }),
		).rejects.toThrow(/letters/);
		await expect(
			service.create("t", "alice", {
				...input,
				host: "https://evil.example.com",
			}),
		).rejects.toThrow(/may sign in to/);
	});

	it("removing deletes the stored credential and the links, and tries to revoke it", async () => {
		const { service, rows } = setup();
		const view = await service.create("t", "alice", input);
		await rows.setLinks(
			"t",
			"scheduled_task",
			"task-1",
			[{ connectionId: view.id, isDefault: true }],
			new Date(),
		);
		expect(await service.remove("t", "alice", view.id)).toBe(true);
		expect(await rows.get("t", view.id)).toBeUndefined();
		expect(await rows.links("t", "scheduled_task", "task-1")).toEqual([]);
	});

	it("rewraps stored values after a master key rotation", async () => {
		const first = keyText();
		const second = `k2:${randomBytes(32).toString("base64")}`;
		const rows = new InMemoryConnectionRows();
		const db = fakeDatabricks();
		const make = (text: string) =>
			new ConnectionService({
				rows,
				box: new SecretBox(parseSecretKeys(text)),
				refresher: db.refresher,
				env: {},
			});
		const view = await make(first).create("t", "alice", input);
		const rotated = make(`${second},${first}`);
		expect(await rotated.rewrapAll()).toBe(1);
		expect(await rotated.rewrapAll()).toBe(0);
		// The old key can now be dropped.
		const only = make(second);
		expect(
			await only.accessToken("t", view.id, {
				actor: "alice",
				purpose: "run-start",
			}),
		).toMatchObject({ ok: true });
	});

	it("a stored value that no longer opens makes the sign-in need doing again, not crash", async () => {
		const { service, rows } = setup();
		const view = await service.create("t", "alice", input);
		const stored = await rows.get("t", view.id);
		await rows.withLock("t", view.id, async (_row, save) => {
			await save({
				// Change a character well inside the last part. The very last
				// character of base64url can carry spare bits that decode the
				// same, and it may already be "A", so changing it did nothing.
				refreshSealed: stored?.refreshSealed
					? `${stored.refreshSealed.slice(0, -6)}${stored.refreshSealed.at(-6) === "A" ? "B" : "A"}${stored.refreshSealed.slice(-5)}`
					: undefined,
				accessSealed: undefined,
				accessExpiresAt: undefined,
			});
		});
		const result = await service.accessToken("t", view.id, {
			actor: "alice",
			purpose: "run-start",
		});
		expect(result).toMatchObject({ ok: false, needsSignIn: true });
	});
});

describe("revoking", () => {
	it("is best effort", async () => {
		expect(
			await revokeDatabricksToken(
				HOST,
				"c",
				"t",
				(async () => new Response("", { status: 200 })) as never,
			),
		).toBe(true);
		expect(
			await revokeDatabricksToken(HOST, "c", "t", (async () => {
				throw new Error("down");
			}) as never),
		).toBe(false);
	});
});

describe("a Slack sign-in", () => {
	const slackInput = {
		kind: "slack" as const,
		name: "slack",
		host: SLACK_HOST,
		clientId: "10924691317.12561452943302",
		refreshToken: "xoxe-1-first",
	};
	const reply = (body: unknown, status = 200) =>
		(async () =>
			new Response(JSON.stringify(body), { status })) as typeof fetch;

	it("renews from Slack's own address with only the client id and refresh token", async () => {
		const seen: Array<{ url: string; body: string }> = [];
		const refresher = slackRefresher(async (url, init) => {
			seen.push({ url: String(url), body: String(init?.body) });
			return new Response(
				JSON.stringify({
					ok: true,
					access_token: "xoxe.xoxp-new",
					refresh_token: "xoxe-1-next",
					expires_in: 43200,
				}),
			);
		});
		const outcome = await refresher(SLACK_HOST, "cid", "xoxe-1-old");
		expect(outcome).toEqual({
			ok: true,
			grant: {
				accessToken: "xoxe.xoxp-new",
				refreshToken: "xoxe-1-next",
				expiresIn: 43200,
			},
		});
		expect(seen[0]?.url).toBe("https://slack.com/api/oauth.v2.user.access");
		const sent = new URLSearchParams(seen[0]?.body);
		expect([...sent.keys()].sort()).toEqual([
			"client_id",
			"grant_type",
			"refresh_token",
		]);
	});

	it("tells a refused token (HTTP 200, ok:false) from a bad moment", async () => {
		for (const error of ["invalid_refresh_token", "token_revoked"])
			expect(
				await slackRefresher(reply({ ok: false, error }))("", "c", "r"),
			).toMatchObject({ ok: false, permanent: true });
		for (const refused of [
			reply({ ok: false, error: "ratelimited" }),
			reply({}, 500),
			reply({ ok: true }),
			(async () => {
				throw new Error("down");
			}) as typeof fetch,
		])
			expect(await slackRefresher(refused)("", "c", "r")).toMatchObject({
				ok: false,
				permanent: false,
			});
	});

	it("is taken over with Slack's refresher, at Slack's address only", async () => {
		const { rows, service } = setup();
		const slackLog: string[] = [];
		const slackService = new ConnectionService({
			rows,
			box: new SecretBox(parseSecretKeys(keyText())),
			refresher: async () => {
				throw new Error("the Databricks refresher must not be used");
			},
			slackRefresher: async (_host, client, token) => {
				slackLog.push(`${client}:${token}`);
				return {
					ok: true,
					grant: {
						accessToken: "xoxe.xoxp-1",
						expiresIn: 43200,
						refreshToken: "xoxe-1-second",
					},
				};
			},
			env: {},
		});
		const view = await slackService.create("t1", "alice", slackInput);
		expect(view).toMatchObject({ kind: "slack", host: SLACK_HOST });
		expect(slackLog).toEqual([`${slackInput.clientId}:xoxe-1-first`]);
		const token = await slackService.accessToken("t1", view.id, {
			actor: "alice",
			purpose: "run-start",
		});
		expect(token).toMatchObject({
			ok: true,
			kind: "slack",
			token: "xoxe.xoxp-1",
		});
		await expect(
			slackService.create("t1", "alice", {
				...slackInput,
				name: "other",
				host: "https://evil.example",
			}),
		).rejects.toBeInstanceOf(ConnectionError);
		// Removing it never calls Databricks' revoke.
		expect(await slackService.remove("t1", "alice", view.id)).toBe(true);
		void service;
	});

	it("remembers whether a task may post, per link", async () => {
		const rows = new InMemoryConnectionRows();
		await rows.setLinks(
			"t1",
			"scheduled_task",
			"task-1",
			[
				{ connectionId: "a", isDefault: true, mayPost: true },
				{ connectionId: "b", isDefault: false },
			],
			new Date(),
		);
		expect(await rows.links("t1", "scheduled_task", "task-1")).toEqual([
			{ connectionId: "a", isDefault: true, mayPost: true },
			{ connectionId: "b", isDefault: false },
		]);
	});
});
