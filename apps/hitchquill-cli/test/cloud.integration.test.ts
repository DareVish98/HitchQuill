import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
// The real control plane, in memory, so the CLI is checked against the API it
// will actually talk to.
import { createApp } from "../../control-plane/src/app.js";
import { InMemoryOperationalRepository } from "../../control-plane/src/operational-store.js";
import { RemoteRunLauncher } from "../../control-plane/src/run-launcher.js";
import { InMemoryRunLogs } from "../../control-plane/src/run-logs.js";
import { ExitCode, main } from "../src/index.js";

const ISSUER = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const authOptions = {
	issuer: ISSUER,
	audience: "hitchquill-control-plane",
	tenantId: "tenant-1",
	clientId: "client-1",
	redirectUri: "https://hitchquill.example.test/auth/callback",
	cookieKey: Buffer.alloc(32, 9).toString("base64"),
	fetch: (async (input: string | URL | Request) =>
		String(input).endsWith("openid-configuration")
			? new Response(
					JSON.stringify({
						issuer: ISSUER,
						authorization_endpoint: `${ISSUER}/authorize`,
						token_endpoint: `${ISSUER}/token`,
						jwks_uri: `${ISSUER}/keys`,
					}),
				)
			: new Response(
					JSON.stringify({
						keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
					}),
				)) as typeof fetch,
};
function jwt(sub: string): string {
	const encoded = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: ISSUER,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 300,
		sub,
		tid: "tenant-1",
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return `${header}.${payload}.${signature}`;
}

let app: FastifyInstance | undefined;
afterEach(async () => app?.close());

/** The log store, with a switch that makes reading it fail. */
class FlakyRunLogs extends InMemoryRunLogs {
	failReads = false;
	override async read(
		...args: Parameters<InMemoryRunLogs["read"]>
	): ReturnType<InMemoryRunLogs["read"]> {
		if (this.failReads) throw new Error("log store down");
		return super.read(...args);
	}
}

async function setup() {
	const secrets: Array<{ stringData?: Record<string, string> }> = [];
	const runLogs = new FlakyRunLogs();
	const operational = new InMemoryOperationalRepository();
	app = createApp({
		runLogs,
		authOptions,
		// A CLI run from a script brings no Databricks sign-in of its own, so
		// this deployment has the model proxy.
		modelUpstream: {
			baseUrl: "https://dbc.example.test",
			authorization: async () => "Bearer proxy",
		},
		eventStorePath: join(mkdtempSync(join(tmpdir(), "cli-")), "e.json"),
		operationalRepository: operational,
		remoteRunLauncher: new RemoteRunLauncher({
			kube: {
				createSecret: async (_ns, body) => {
					secrets.push(body as never);
				},
				createJob: async () => ({ uid: "u" }),
				getJob: async () => undefined,
				patchSecret: async () => {},
				deleteJob: async () => {},
				deleteSecret: async () => {},
			},
			config: {
				namespace: "ns",
				image: "img",
				apiUrl: "http://cp",
				serviceAccountName: "w",
				activeDeadlineSeconds: 600,
				ttlSecondsAfterFinished: 60,
				cpuRequest: "1",
				cpuLimit: "1",
				memoryRequest: "1Gi",
				memoryLimit: "1Gi",
				ephemeralStorageLimit: "1Gi",
				gitHosts: ["gitlab.example"],
			},
			issueWorkerToken: () => "hitchquill-job.fake",
		}),
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
	return { secrets, url, runLogs, operational };
}

/** The `data` of the first JSON line the CLI printed. */
/** The CLI's own first JSON line. The server in this process logs to the
 * same stdout while the CLI runs, so the first line is not always the CLI's. */
const first = (out: string) =>
	JSON.parse(
		out
			.trim()
			.split("\n")
			.find((line) => line.startsWith('{"schemaVersion"')) ?? "{}",
	).data;

/** Runs the CLI and returns what it printed to stdout and stderr. */
/** A home with nothing in it, so a run never reads the real person's
 * ~/.hitchquill (memory, MCP servers) on the machine running the tests. */
const emptyHome = mkdtempSync(join(tmpdir(), "cli-home-"));

async function cli(argv: string[], env: NodeJS.ProcessEnv) {
	let out = "";
	let err = "";
	const stdout = process.stdout.write.bind(process.stdout);
	const stderr = process.stderr.write.bind(process.stderr);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		out += String(chunk);
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		err += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	try {
		const code = await main(argv, { HOME: emptyHome, ...env });
		return { code, out, err };
	} finally {
		process.stdout.write = stdout;
		process.stderr.write = stderr;
	}
}

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A real checkout whose origin is a bare repository, shown as a GitLab URL
 * that pushes land in. */
function checkout() {
	const base = mkdtempSync(join(tmpdir(), "cli-snap-"));
	const origin = join(base, "origin.git");
	git(base, "init", "--bare", "-b", "main", origin);
	const work = join(base, "work");
	git(base, "clone", origin, work);
	git(work, "config", "user.email", "ada@example.com");
	git(work, "config", "user.name", "Ada");
	writeFileSync(join(work, "a.txt"), "one\n");
	git(work, "add", "-A");
	git(work, "commit", "-m", "init");
	git(work, "push", "origin", "HEAD:main");
	git(work, "fetch", "origin");
	git(work, "remote", "set-url", "origin", "https://gitlab.example/g/p.git");
	git(
		work,
		"config",
		`url.${origin}.pushInsteadOf`,
		"https://gitlab.example/g/p.git",
	);
	return { work, origin };
}

describe("hqai cloud", () => {
	it("starts a task with the user's glab token, then lists, shows and cancels it", async () => {
		const { secrets, url } = await setup();
		const env = {
			HITCHQUILL_API_URL: url,
			HITCHQUILL_API_TOKEN: jwt("alice"),
			GITLAB_TOKEN: "glpat-from-glab",
		};
		const started = await cli(
			[
				"cloud",
				"run",
				"add a retry to the uploader",
				"--repository",
				"git@gitlab.example:g/p.git",
				"--base-ref",
				"abc123",
				"--chat",
				"chat-7",
				"--jsonl",
			],
			env,
		);
		expect(started.code).toBe(ExitCode.success);
		const taskId = first(started.out).taskId as string;
		// The pod is named after the user and the chat, and the CLI says which.
		expect(first(started.out).pod).toMatch(
			/^hitchquill-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{12}$/,
		);
		expect(taskId).toMatch(/^[0-9a-f-]{36}$/);
		// The token reached the pod's Secret as an https clone of the same project.
		expect(secrets[0]?.stringData?.["git-token"]).toBe("glpat-from-glab");
		expect(secrets[0]?.stringData?.objective).toBe(
			"add a retry to the uploader",
		);
		// ...and is not in anything the CLI printed.
		expect(started.out + started.err).not.toContain("glpat-from-glab");

		const otherChat = await cli(
			["cloud", "list", "--chat", "someone-else", "--jsonl"],
			env,
		);
		expect(first(otherChat.out).tasks).toEqual([]);
		const listed = await cli(
			["cloud", "list", "--chat", "chat-7", "--jsonl"],
			env,
		);
		expect(first(listed.out).tasks.map((t: { id: string }) => t.id)).toEqual([
			taskId,
		]);

		const status = await cli(["cloud", "status", taskId, "--jsonl"], env);
		expect(first(status.out).run.status).toBe("queued");

		const cancelled = await cli(["cloud", "cancel", taskId, "--jsonl"], env);
		expect(cancelled.code).toBe(ExitCode.success);

		// A cancelled task ends the follow, and its events read as lines.
		const followed = await cli(["cloud", "follow", taskId], env);
		expect(followed.out).toContain("cancelled");
	});

	it("starts from a snapshot of the checkout: unpushed work, uncommitted work, nothing left behind", async () => {
		const { secrets, url } = await setup();
		const { work, origin } = checkout();
		writeFileSync(join(work, "wip.txt"), "wip\n");
		const env = {
			HITCHQUILL_API_URL: url,
			HITCHQUILL_API_TOKEN: jwt("alice"),
			GITLAB_TOKEN: "glpat-from-glab",
		};
		const started = await cli(
			["cloud", "run", "carry on from here", "--workspace", work, "--jsonl"],
			env,
		);
		expect(started.err).not.toMatch(/hitchquill: /);
		expect(started.code).toBe(ExitCode.success);
		const note = started.err.match(
			/pushed a snapshot of your work to (hitchquill\/start-[0-9a-f]{8}) \(1 uncommitted file included\)/,
		);
		expect(note?.[1]).toBeTruthy();
		const branch = String(note?.[1]);
		expect(git(origin, "show", `${branch}:wip.txt`)).toBe("wip");
		expect(git(work, "status", "--porcelain")).toBe("?? wip.txt");
		const status = await cli(
			["cloud", "status", String(first(started.out).taskId), "--jsonl"],
			env,
		);
		expect(first(status.out).run.baseRef).toBe(
			git(origin, "rev-parse", branch),
		);
		expect(secrets).toHaveLength(1);
	});

	it("sends the person's HitchQuill memory with the task, and --no-memory sends none", async () => {
		const { secrets, url } = await setup();
		const { work } = checkout();
		const home = mkdtempSync(join(tmpdir(), "cli-memory-"));
		mkdirSync(join(home, ".hitchquill"));
		const memory = "My alias is jdoe. Name branches {alias}-{ticket}-{brief}.";
		writeFileSync(join(home, ".hitchquill", "MEMORY.md"), `${memory}\n`);
		const env = {
			HITCHQUILL_API_URL: url,
			HITCHQUILL_API_TOKEN: jwt("alice"),
			GITLAB_TOKEN: "glpat-from-glab",
			HOME: home,
		};
		const started = await cli(
			["cloud", "run", "PROJ-1234 fix it", "--workspace", work, "--jsonl"],
			env,
		);
		expect(started.code).toBe(ExitCode.success);
		expect(secrets[0]?.stringData?.memory).toBe(memory);
		expect(started.err).toContain(
			"sending your HitchQuill memory with the task",
		);
		expect(started.err).toContain("may name its branch by it");
		// It is in the Secret and in nothing the CLI printed.
		expect(started.out + started.err).not.toContain("My alias is jdoe");
		const without = await cli(
			["cloud", "run", "again", "--workspace", work, "--no-memory", "--jsonl"],
			env,
		);
		expect(without.code).toBe(ExitCode.success);
		expect(secrets[1]?.stringData?.memory).toBeUndefined();
		// An empty home sends none, and says nothing.
		const bare = await cli(
			["cloud", "run", "third", "--workspace", work, "--jsonl"],
			{ ...env, HOME: emptyHome },
		);
		expect(secrets[2]?.stringData?.memory).toBeUndefined();
		expect(bare.err).not.toContain("HitchQuill memory");
	});

	it("sends the MCP servers a pod can use from the config files, and leaves the rest", async () => {
		const { secrets, url } = await setup();
		const { work } = checkout();
		mkdirSync(join(work, ".vscode"));
		writeFileSync(
			join(work, ".vscode", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					wiki: {
						url: "https://wiki.example.test/mcp",
						headers: { "x-team": "payments" },
					},
					files: { command: "npx", args: ["some-server"] },
				},
			}),
		);
		git(work, "add", "-A");
		git(work, "commit", "-m", "mcp");
		git(work, "push", "origin", "HEAD:main");
		const env = {
			HITCHQUILL_API_URL: url,
			HITCHQUILL_API_TOKEN: jwt("alice"),
			GITLAB_TOKEN: "glpat-from-glab",
		};
		const started = await cli(
			["cloud", "run", "use the wiki", "--workspace", work, "--jsonl"],
			env,
		);
		expect(started.code).toBe(ExitCode.success);
		expect(JSON.parse(secrets[0]?.stringData?.mcp ?? "[]")).toEqual([
			{
				id: "wiki",
				url: "https://wiki.example.test/mcp",
				transport: "streamable-http",
				headers: { "x-team": "payments" },
			},
		]);
		expect(started.err).toContain("MCP: wiki goes with it.");
		expect(started.err).toContain("files (it runs a program on your computer)");
		// --no-mcp sends none.
		const without = await cli(
			["cloud", "run", "again", "--workspace", work, "--no-mcp", "--jsonl"],
			env,
		);
		expect(without.code).toBe(ExitCode.success);
		expect(secrets[1]?.stringData?.mcp).toBeUndefined();
	});

	it("starts from what the remote already has with --no-snapshot, and says what is missing", async () => {
		const { url } = await setup();
		const { work, origin } = checkout();
		writeFileSync(join(work, "wip.txt"), "wip\n");
		const env = {
			HITCHQUILL_API_URL: url,
			HITCHQUILL_API_TOKEN: jwt("alice"),
			GITLAB_TOKEN: "glpat-from-glab",
		};
		const dirty = await cli(
			["cloud", "run", "x", "--workspace", work, "--no-snapshot"],
			env,
		);
		expect(dirty.code).not.toBe(ExitCode.success);
		expect(dirty.err).toMatch(/uncommitted changes/);
		const allowed = await cli(
			[
				"cloud",
				"run",
				"x",
				"--workspace",
				work,
				"--no-snapshot",
				"--ignore-local-changes",
				"--jsonl",
			],
			env,
		);
		expect(allowed.code).toBe(ExitCode.success);
		git(work, "add", "-A");
		git(work, "commit", "-m", "not pushed");
		const unpushed = await cli(
			["cloud", "run", "x", "--workspace", work, "--no-snapshot"],
			env,
		);
		expect(unpushed.code).not.toBe(ExitCode.success);
		expect(unpushed.err).toMatch(/has not been pushed/);
		// Nothing was pushed anywhere in any of that.
		expect(git(origin, "for-each-ref", "refs/heads/hitchquill")).toBe("");
	});

	it("uses the commit it is given and pushes nothing when --base-ref is named", async () => {
		const { url } = await setup();
		const { work, origin } = checkout();
		writeFileSync(join(work, "wip.txt"), "wip\n");
		const started = await cli(
			[
				"cloud",
				"run",
				"x",
				"--workspace",
				work,
				"--base-ref",
				"main",
				"--jsonl",
			],
			{
				HITCHQUILL_API_URL: url,
				HITCHQUILL_API_TOKEN: jwt("alice"),
				GITLAB_TOKEN: "glpat-from-glab",
			},
		);
		expect(started.err).toBe("");
		expect(started.code).toBe(ExitCode.success);
		expect(git(origin, "for-each-ref", "refs/heads/hitchquill")).toBe("");
	});

	it("refuses to start when the repository host is not allowed", async () => {
		const { secrets, url } = await setup();
		const result = await cli(
			["cloud", "run", "do it", "--repository", "https://evil.example/g/p.git"],
			{
				HITCHQUILL_API_URL: url,
				HITCHQUILL_API_TOKEN: jwt("alice"),
				GITLAB_TOKEN: "t",
			},
		);
		expect(result.code).not.toBe(ExitCode.success);
		expect(secrets).toHaveLength(0);
	});

	it("tells the user to sign in to glab when there is no token", async () => {
		const { url } = await setup();
		const result = await cli(
			[
				"cloud",
				"run",
				"do it",
				"--repository",
				"https://gitlab.example/g/p.git",
			],
			{
				HITCHQUILL_API_URL: url,
				HITCHQUILL_API_TOKEN: jwt("alice"),
				// No GITLAB_TOKEN, and a PATH with no glab.
				PATH: "/nonexistent",
			},
		);
		expect(result.code).toBe(ExitCode.usage);
		expect(result.err).toContain("glab auth login");
	});

	it("needs the API address and token", async () => {
		const result = await cli(["cloud", "list"], {});
		expect(result.code).toBe(ExitCode.usage);
	});
});

describe("hqai cloud logs, and what status and follow say about a task", () => {
	const envFor = (url: string, user = "alice") => ({
		HITCHQUILL_API_URL: url,
		HITCHQUILL_API_TOKEN: jwt(user),
		GITLAB_TOKEN: "glpat-from-glab",
		HITCHQUILL_CLOUD_LOG_POLL_MS: "20",
	});

	/** A task the person started, and the id the log store files its text under. */
	async function started(url: string, user = "alice") {
		const run = await cli(
			[
				"cloud",
				"run",
				"fix the parser",
				"--repository",
				"git@gitlab.example:g/p.git",
				"--base-ref",
				"abc123",
				"--jsonl",
			],
			envFor(url, user),
		);
		const taskId = first(run.out).taskId as string;
		const status = await cli(
			["cloud", "status", taskId, "--jsonl"],
			envFor(url, user),
		);
		return { taskId, owner: first(status.out).run.createdBy as string };
	}
	const chunk = (
		runLogs: InstanceType<typeof FlakyRunLogs>,
		task: { taskId: string; owner: string },
		text: string,
		stream: "activity" | "pod" = "activity",
		id = `${stream}-${Math.random()}`,
	) =>
		runLogs.append({
			tenantId: "tenant-1",
			runId: task.taskId,
			owner: task.owner,
			commandId: id,
			text,
			stream,
			retentionDays: 7,
		});
	const clock = /^\d\d:\d\d:\d\d {2}/m;

	it("prints what the agent did, with the time of each chunk, and the pod's own output with --pod", async () => {
		const { url, runLogs } = await setup();
		const task = await started(url);
		await chunk(runLogs, task, "Reading the report.\n▶ $ git status\n");
		await chunk(runLogs, task, "On branch main\n◀ done in 0.1s\n");
		await chunk(runLogs, task, "[worker] claimed run\n", "pod");
		const activity = await cli(["cloud", "logs", task.taskId], envFor(url));
		expect(activity.code).toBe(ExitCode.success);
		expect(activity.out).toMatch(clock);
		expect(activity.out).toContain("Reading the report.");
		expect(activity.out).toContain("▶ $ git status");
		// Only the first line of a chunk carries the time; the rest line up under it.
		expect(activity.out).toMatch(/^ {10}◀ done in 0\.1s$/m);
		expect(activity.out).not.toContain("[worker]");
		const pod = await cli(["cloud", "logs", task.taskId, "--pod"], envFor(url));
		expect(pod.code).toBe(ExitCode.success);
		expect(pod.out).toMatch(/^\d\d:\d\d:\d\d {2}\[worker\] claimed run$/m);
		expect(pod.out).not.toContain("git status");
		// A flag with no value must not swallow the id.
		const flagFirst = await cli(
			["cloud", "logs", "--pod", task.taskId],
			envFor(url),
		);
		expect(flagFirst.out).toContain("[worker] claimed run");
	});

	it("shows the newest chunks with --tail, and the raw page as JSON", async () => {
		const { url, runLogs } = await setup();
		const task = await started(url);
		for (const text of ["one\n", "two\n", "three\n"])
			await chunk(runLogs, task, text);
		const tail = await cli(
			["cloud", "logs", task.taskId, "--tail", "1"],
			envFor(url),
		);
		expect(tail.out).toContain("three");
		expect(tail.out).not.toContain("two");
		const json = await cli(
			["cloud", "logs", task.taskId, "--jsonl"],
			envFor(url),
		);
		expect(first(json.out).chunks.map((c: { text: string }) => c.text)).toEqual(
			["one\n", "two\n", "three\n"],
		);
	});

	it("searches a log, and a log of the other kind, by line", async () => {
		const { url, runLogs } = await setup();
		const task = await started(url);
		await chunk(runLogs, task, "Alpha line\nbeta line\nALPHA again\n");
		await chunk(runLogs, task, "alpha in the pod\n", "pod");
		const found = await cli(
			["cloud", "logs", task.taskId, "--search", "alpha"],
			envFor(url),
		);
		expect(found.out.match(/^\d\d:\d\d:\d\d {2}.*alpha/gim)).toHaveLength(2);
		expect(found.out).not.toContain("beta");
		expect(found.out).not.toContain("in the pod");
		const pod = await cli(
			["cloud", "logs", task.taskId, "--pod", "--search", "alpha"],
			envFor(url),
		);
		expect(pod.out).toContain("alpha in the pod");
		const none = await cli(
			["cloud", "logs", task.taskId, "--search", "zebra"],
			envFor(url),
		);
		expect(none.code).toBe(ExitCode.success);
		expect(none.err).toContain('Nothing matches "zebra".');
	});

	it("says plainly when there is no such task or no log, and does not tell a stranger's task apart", async () => {
		const { url, runLogs } = await setup();
		const task = await started(url);
		await chunk(runLogs, task, "private to alice\n");
		const missing = await cli(
			["cloud", "logs", "00000000-0000-4000-8000-000000000000"],
			envFor(url),
		);
		expect(missing.code).toBe(ExitCode.failure);
		expect(missing.err).toContain(
			"No such cloud task, or its log was not kept",
		);
		// Someone else's task answers the same way, and none of its text appears.
		const stranger = await cli(
			["cloud", "logs", task.taskId],
			envFor(url, "mallory"),
		);
		expect(stranger.code).toBe(ExitCode.failure);
		expect(stranger.err).toContain(
			"No such cloud task, or its log was not kept",
		);
		expect(stranger.out + stranger.err).not.toContain("private to alice");
		// A task of your own with nothing kept.
		const empty = await started(url);
		const none = await cli(["cloud", "logs", empty.taskId], envFor(url));
		expect(none.code).toBe(ExitCode.failure);
		expect(none.err).toContain("No activity log was kept for this task");
	});

	it("refuses options that do not make sense together", async () => {
		const { url } = await setup();
		const task = await started(url);
		for (const argv of [
			["--follow", "--search", "x"],
			["--tail", "0"],
			["--limit", "many"],
			["--search"],
		]) {
			const result = await cli(
				["cloud", "logs", task.taskId, ...argv],
				envFor(url),
			);
			expect(result.code, argv.join(" ")).toBe(ExitCode.usage);
		}
	});

	it("follows new text and stops when the task has ended", async () => {
		const { url, runLogs } = await setup();
		const task = await started(url);
		await chunk(runLogs, task, "first thing\n");
		const following = cli(
			["cloud", "logs", task.taskId, "--follow"],
			envFor(url),
		);
		await new Promise((resolve) => setTimeout(resolve, 80));
		await chunk(runLogs, task, "second thing\n");
		await new Promise((resolve) => setTimeout(resolve, 80));
		// It ends; what it wrote last is still read before the command stops.
		await chunk(runLogs, task, "last words\n");
		await fetch(`${url}/v1/remote-tasks/${task.taskId}/cancel`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${jwt("alice")}`,
				"content-type": "application/json",
			},
			body: "{}",
		});
		const result = await following;
		expect(result.code).toBe(ExitCode.success);
		for (const text of ["first thing", "second thing", "last words"])
			expect(result.out.split(text).length - 1, text).toBe(1);
	});

	it("says a task's sub-agents and what it is doing now in status, beside the record", async () => {
		const { url, runLogs, operational } = await setup();
		const task = await started(url);
		await operational.appendRunEvent(
			"tenant-1",
			task.taskId,
			"sub-agents",
			"progress",
			{ subAgentsStarted: 7, subAgentsRunning: 7, subAgentsWaiting: 5 },
			"worker",
		);
		await chunk(runLogs, task, "Handing work out.\n▶ waitFor task task-673\n");
		const status = await cli(["cloud", "status", task.taskId], envFor(url));
		expect(status.code).toBe(ExitCode.success);
		// Standard output is still just the record, as JSON.
		const body = status.out.slice(status.out.indexOf('{\n  "run"'));
		expect(JSON.parse(body.slice(0, body.lastIndexOf("}") + 1)).run.id).toBe(
			task.taskId,
		);
		expect(status.out).not.toContain("Sub-agents:");
		expect(status.err).toContain(
			"Sub-agents: 7 sub-agents · 5 waiting for approval · 2 running",
		);
		expect(status.err).toContain(
			"waiting on an approval that nothing has answered",
		);
		expect(status.err).toMatch(
			/Now: waiting for a sub-agent to finish \(waiting \d+s\)/,
		);
		const json = await cli(
			["cloud", "status", task.taskId, "--jsonl"],
			envFor(url),
		);
		expect(first(json.out)).toMatchObject({
			subAgents: { started: 7, running: 7, waiting: 5 },
			now: expect.stringContaining("waiting for a sub-agent"),
		});
		expect(first(json.out).subAgents.summary).toBe(
			"7 sub-agents · 5 waiting for approval · 2 running",
		);
	});

	it("has no sub-agent or now line for a task without them, and survives a log it cannot read", async () => {
		const { url, runLogs } = await setup();
		const task = await started(url);
		const plain = await cli(["cloud", "status", task.taskId], envFor(url));
		expect(plain.code).toBe(ExitCode.success);
		expect(plain.err).not.toContain("Sub-agents:");
		expect(plain.err).not.toContain("Now:");
		await chunk(runLogs, task, "Thinking it over.\n");
		runLogs.failReads = true;
		const broken = await cli(
			["cloud", "status", task.taskId, "--jsonl"],
			envFor(url),
		);
		expect(broken.code).toBe(ExitCode.success);
		expect(first(broken.out).run.id).toBe(task.taskId);
		expect(first(broken.out)).not.toHaveProperty("now");
		runLogs.failReads = false;
		const fine = await cli(["cloud", "status", task.taskId], envFor(url));
		expect(fine.err).toContain("Now: working out what to do next");
		expect(fine.err).toContain('Last said: "Thinking it over."');
	});

	it("follow says the sub-agent counts when they change, once", async () => {
		const { url, operational } = await setup();
		const task = await started(url);
		const progress = (id: string, payload: Record<string, unknown>) =>
			operational.appendRunEvent(
				"tenant-1",
				task.taskId,
				id,
				"progress",
				payload,
				"worker",
			);
		await progress("a", {
			subAgentsStarted: 3,
			subAgentsRunning: 3,
			subAgentsWaiting: 3,
		});
		await progress("b", {
			subAgentsStarted: 3,
			subAgentsRunning: 3,
			subAgentsWaiting: 3,
		});
		await progress("c", {
			subAgentsStarted: 3,
			subAgentsRunning: 1,
			subAgentsWaiting: 0,
		});
		await fetch(`${url}/v1/remote-tasks/${task.taskId}/cancel`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${jwt("alice")}`,
				"content-type": "application/json",
			},
			body: "{}",
		});
		const result = await cli(["cloud", "follow", task.taskId], envFor(url));
		const said = result.out.match(/Sub-agents: .*/g) ?? [];
		expect(said).toEqual([
			"Sub-agents: 3 sub-agents · 3 waiting for approval",
			"Sub-agents: 3 sub-agents · 1 running",
		]);
		expect(result.out).toContain(
			"waiting on an approval that nothing has answered",
		);
	});
});
