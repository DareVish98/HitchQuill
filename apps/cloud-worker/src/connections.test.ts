import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	accessNote,
	ConnectionTokens,
	customEnv,
	databricksProfiles,
	databricksTokenCache,
	forTask,
	modelConnection,
	modelTokenPath,
	type PodConnection,
	RENEW_BEFORE_MS,
	writeDatabricksFiles,
} from "./connections.js";
import { LogWriter } from "./log-writer.js";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-24T10:00:00.000Z");
const conn = (extra: Partial<PodConnection> = {}): PodConnection => ({
	id: "c1",
	name: "prod",
	kind: "databricks",
	host: "https://acme-prod.cloud.databricks.com",
	accessToken: "dapi-access-token-1",
	expiresAt: new Date(NOW + HOUR).toISOString(),
	default: true,
	...extra,
});

const temporary: string[] = [];
const home = async () => {
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-conn-"));
	temporary.push(dir);
	return dir;
};
afterEach(async () => {
	await Promise.all(
		temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

describe("what the pod writes for the Databricks tools", () => {
	it("a profile per sign-in, with the person's own name, and nothing for one that failed", () => {
		const text = databricksProfiles([
			conn(),
			conn({
				id: "c2",
				name: "dev",
				host: "https://dev.cloud.databricks.com",
				accessToken: "dapi-two",
			}),
			conn({
				id: "c3",
				name: "broken",
				accessToken: undefined,
				error: "needs sign-in",
			}),
		]);
		expect(text).toContain(
			"[prod]\nhost = https://acme-prod.cloud.databricks.com\ntoken = dapi-access-token-1",
		);
		expect(text).toContain("[dev]");
		expect(text).not.toContain("[broken]");
	});

	it("the token cache is keyed by profile and by host, with the CLI's expiry format", () => {
		const cache = JSON.parse(databricksTokenCache([conn()]));
		expect(cache.version).toBe(1);
		expect(Object.keys(cache.tokens).sort()).toEqual([
			"https://acme-prod.cloud.databricks.com",
			"prod",
		]);
		expect(cache.tokens.prod).toEqual({
			access_token: "dapi-access-token-1",
			token_type: "Bearer",
			expiry: "2026-11-24T11:00:00.000Z",
		});
	});

	it("files are private to the pod's user", async () => {
		const dir = await home();
		await writeDatabricksFiles(dir, [conn()]);
		for (const path of [".databrickscfg", ".databricks/token-cache.json"])
			expect((await stat(join(dir, path))).mode & 0o777).toBe(0o600);
		expect((await stat(join(dir, ".databricks"))).mode & 0o777).toBe(0o700);
	});

	// The real thing: `databricks auth token -p prod` must find the token and
	// ask nobody to sign in. Skipped where the CLI is not installed.
	const cli = spawnSync("databricks", ["--version"]);
	it.skipIf(cli.status !== 0)(
		"the Databricks CLI itself returns the token for the profile, with no sign-in",
		async () => {
			const dir = await home();
			await writeDatabricksFiles(dir, [
				conn({ expiresAt: new Date(Date.now() + HOUR).toISOString() }),
			]);
			const output = execFileSync(
				"databricks",
				["auth", "token", "-p", "prod"],
				{
					env: {
						PATH: process.env.PATH ?? "",
						HOME: dir,
						// The model's own variables must not get in the way.
						DATABRICKS_HOST: "https://other.example.com",
						DATABRICKS_TOKEN: "not-this",
					},
					encoding: "utf8",
					timeout: 60_000,
				},
			);
			expect(JSON.parse(output).access_token).toBe("dapi-access-token-1");
		},
	);
});

describe("what the agent is told", () => {
	it("names the profiles and the secret names, never a token or a value", () => {
		const note = accessNote({
			connections: [conn()],
			secretNames: ["SLACK_TOKEN", "API_KEY"],
		});
		expect(note).toContain("prod (https://acme-prod.cloud.databricks.com)");
		expect(note).toContain("databricks auth token -p <profile>");
		expect(note).toContain("SLACK_TOKEN, API_KEY");
		expect(note).not.toContain("dapi-access-token-1");
		expect(accessNote({ connections: [], secretNames: [] })).toBe("");
	});
});

describe("a sign-in linked only for the model", () => {
	it("goes in the model's token file, and in no profile and nothing the agent is told", async () => {
		const dir = await home();
		const model = conn({
			id: "m1",
			name: "own",
			accessToken: "dapi-model-token",
			model: true,
			modelOnly: true,
			default: false,
		});
		const redactions: string[] = [];
		const tokens = new ConnectionTokens({
			control: { connections: async () => [model] },
			runId: "run-1",
			home: dir,
			redactions,
			log: () => {},
			setTimer: () => ({}),
			clearTimer: () => {},
		});
		const { connections, problem } = await tokens.start();
		expect(problem).toBeUndefined();
		expect(modelConnection(connections)?.id).toBe("m1");
		expect(forTask(connections)).toEqual([]);
		expect(
			JSON.parse(await readFile(modelTokenPath(dir), "utf8")),
		).toMatchObject({ accessToken: "dapi-model-token" });
		expect(await readFile(join(dir, ".databrickscfg"), "utf8")).not.toContain(
			"dapi-model-token",
		);
		expect(
			accessNote({ connections: forTask(connections), secretNames: [] }),
		).toBe("");
		// Hidden in logs like any other token.
		expect(redactions).toContain("dapi-model-token");
	});

	it("given to the task too, it is both a profile and the model's", async () => {
		const both = conn({ model: true });
		expect(forTask([both])).toEqual([both]);
		expect(modelConnection([both])?.id).toBe("c1");
		// A Slack sign-in is never the model's.
		expect(
			modelConnection([conn({ kind: "slack", model: true })]),
		).toBeUndefined();
	});
});

describe("keeping the tokens fresh", () => {
	function setup(
		responses: Array<PodConnection[] | Error>,
		clock = { now: NOW },
	) {
		const timers: Array<{ run: () => void; ms: number }> = [];
		const logs: string[] = [];
		const redactions: string[] = [];
		const calls: string[] = [];
		let changed = 0;
		const control = {
			connections: async (runId: string) => {
				calls.push(runId);
				const next = responses.shift();
				if (!next) throw new Error("no more answers");
				if (next instanceof Error) throw next;
				return next;
			},
		};
		return {
			timers,
			logs,
			redactions,
			calls,
			clock,
			get changed() {
				return changed;
			},
			make: async () => {
				const tokens = new ConnectionTokens({
					control,
					runId: "run-1",
					home: await home(),
					redactions,
					onRedactionsChanged: () => {
						changed += 1;
					},
					log: (m) => logs.push(m),
					now: () => clock.now,
					setTimer: (run, ms) => {
						timers.push({ run, ms });
						return {};
					},
					clearTimer: () => {},
				});
				return tokens;
			},
		};
	}

	it("writes at the start, renews 10 minutes before expiry, and hides every token it has held", async () => {
		const s = setup([
			[conn({ expiresAt: new Date(NOW + 20 * 60_000).toISOString() })],
			[
				conn({
					accessToken: "dapi-access-token-2",
					expiresAt: new Date(NOW + 2 * HOUR).toISOString(),
				}),
			],
		]);
		const tokens = await s.make();
		const started = await tokens.start();
		expect(started.problem).toBeUndefined();
		expect(s.redactions).toEqual(["dapi-access-token-1"]);
		// The first renewal is set for 10 minutes before the 20 are up.
		expect(s.timers[0]?.ms).toBe(20 * 60_000 - RENEW_BEFORE_MS);
		s.clock.now = NOW + 20 * 60_000 - RENEW_BEFORE_MS;
		await tokens.renew();
		const written = JSON.parse(
			await readFile(
				join(
					(tokens as unknown as { options: { home: string } }).options.home,
					".databricks",
					"token-cache.json",
				),
				"utf8",
			),
		);
		expect(written.tokens.prod.access_token).toBe("dapi-access-token-2");
		// The old token is still hidden (text printed a moment ago may hold it).
		expect(s.redactions).toEqual([
			"dapi-access-token-1",
			"dapi-access-token-2",
		]);
		expect(s.timers).toHaveLength(2);
	});

	it("keeps the tokens it has when a renewal fails, says so, and tries again", async () => {
		const s = setup([[conn()], new Error("control plane down")]);
		const tokens = await s.make();
		await tokens.start();
		await tokens.renew();
		expect(s.logs.join("\n")).toContain("could not renew");
		expect(s.logs.join("\n")).not.toContain("dapi-access-token");
		expect(tokens.current[0]?.accessToken).toBe("dapi-access-token-1");
		expect(s.timers.at(-1)?.ms).toBe(60_000);
	});

	it("a sign-in that needs doing again fails the start with a plain message", async () => {
		const s = setup([
			[
				conn({
					accessToken: undefined,
					expiresAt: undefined,
					error: "Databricks no longer accepts this sign-in.",
					needsSignIn: true,
				}),
			],
		]);
		const started = await (await s.make()).start();
		expect(started.problem).toMatch(/needs to be done again in HitchQuill/);
		expect(started.problem).toContain('"prod"');
		expect(s.timers).toHaveLength(0);
	});

	it("a task with no sign-ins does nothing at all", async () => {
		const s = setup([[]]);
		const tokens = await s.make();
		expect((await tokens.start()).connections).toEqual([]);
		expect(s.timers).toHaveLength(0);
		expect(s.redactions).toEqual([]);
	});

	it("never waits less than 30 seconds or more than 30 minutes between renewals", async () => {
		const near = setup([
			[conn({ expiresAt: new Date(NOW + 60_000).toISOString() })],
		]);
		await (await near.make()).start();
		expect(near.timers[0]?.ms).toBe(30_000);
		const far = setup([
			[conn({ expiresAt: new Date(NOW + 10 * HOUR).toISOString() })],
		]);
		await (await far.make()).start();
		expect(far.timers[0]?.ms).toBe(30 * 60_000);
	});

	it("the log writer hides a token added to the list after it was made", async () => {
		const lines: string[] = [];
		const secrets: string[] = [];
		const writer = new LogWriter({
			send: async (text) => {
				lines.push(text);
				return { stored: true };
			},
			secretValues: secrets,
		});
		writer.observe({
			type: "text",
			text: "token dapi-late-token-9999 here\n",
		} as never);
		secrets.push("dapi-late-token-9999");
		writer.observe({
			type: "text",
			text: "again dapi-late-token-9999 there\n",
		} as never);
		await writer.flush(true);
		const sent = lines.join("");
		expect(sent).toContain("token dapi-late-token-9999 here");
		expect(sent).toContain("again *** there");
	});
});

describe("a Slack sign-in next to the Databricks ones", () => {
	const slack = (extra: Partial<PodConnection> = {}): PodConnection => ({
		id: "s1",
		name: "slack",
		kind: "slack",
		host: "https://slack.com",
		accessToken: "xoxe.xoxp-slack-token-1",
		expiresAt: new Date(NOW + HOUR).toISOString(),
		...extra,
	});

	it("never ends up in a Databricks profile, the token cache or the default profile", async () => {
		const mixed = [slack(), conn()];
		const profiles = databricksProfiles(mixed);
		expect(profiles).toContain("[prod]");
		expect(profiles).not.toMatch(/slack|xoxe/);
		const cache = databricksTokenCache(mixed);
		expect(cache).not.toMatch(/slack|xoxe/);
		const dir = await home();
		await writeDatabricksFiles(dir, mixed);
		expect(await readFile(join(dir, ".databrickscfg"), "utf8")).not.toMatch(
			/xoxe/,
		);
	});

	it("an older server that names no kind still means Databricks", () => {
		const { kind: _kind, ...old } = conn();
		expect(databricksProfiles([old])).toContain("[prod]");
	});

	it("tells the agent whether it may post, without a token in it", () => {
		const read = accessNote({ connections: [slack()], secretNames: [] });
		expect(read).toMatch(/to read only/);
		expect(read).toMatch(/cannot post/);
		const post = accessNote({
			connections: [slack({ mayPost: true })],
			secretNames: [],
		});
		expect(post).toMatch(/slack_send_message/);
		expect(post).toMatch(/approved this task to post/);
		expect(read + post).not.toMatch(/xoxe/);
	});

	it("hands each renewed token on, so a running task keeps its Slack access", async () => {
		const handed: string[] = [];
		const answers = [
			[slack({ accessToken: "xoxe.first-slack-token" })],
			[slack({ accessToken: "xoxe.second-slack-token" })],
		];
		const tokens = new ConnectionTokens({
			control: { connections: async () => answers.shift() ?? [] },
			runId: "run-1",
			home: await home(),
			redactions: [],
			onApplied: (connections) => {
				for (const item of connections) handed.push(item.accessToken ?? "");
			},
			log: () => {},
			now: () => NOW,
			setTimer: () => ({}),
			clearTimer: () => {},
		});
		await tokens.start();
		await tokens.renew();
		expect(handed).toEqual([
			"xoxe.first-slack-token",
			"xoxe.second-slack-token",
		]);
	});
});

describe("a task's custom sign-ins", () => {
	const jira = {
		id: "c1",
		kind: "custom",
		name: "jira",
		host: "https://jira.example.test",
		accessToken: "tok-1",
		expiresAt: "2027-01-01T00:00:00Z",
		custom: {
			auth: "basic" as const,
			env: "JIRA_TOKEN",
			username: "pat@example.test",
		},
	};
	it("sets the token as the variable it names, and tells the agent how to use it", () => {
		expect(
			customEnv([
				jira,
				{ ...jira, id: "c2", custom: { auth: "bearer", env: "bad name" } },
				{
					...jira,
					id: "c3",
					error: "Sign in again.",
					custom: { auth: "bearer", env: "OTHER_TOKEN" },
				},
			]),
		).toEqual({ JIRA_TOKEN: "tok-1", JIRA_TOKEN_USER: "pat@example.test" });
		const note = accessNote({ connections: [jira], secretNames: [] });
		expect(note).toContain(
			"jira (https://jira.example.test): basic auth, user $JIRA_TOKEN_USER and password $JIRA_TOKEN",
		);
		expect(note).not.toContain("tok-1");
	});
});
