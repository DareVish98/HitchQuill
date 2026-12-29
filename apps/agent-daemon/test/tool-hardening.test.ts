import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	realpath,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	boundForDisplay,
	expandedSize,
	MAX_EXPANDED_NODES,
	parseData,
	runQuery,
} from "../src/data-query.js";
import { assertEditablePath, trashPath } from "../src/file-ops.js";
import { runGitInfo } from "../src/git-info.js";
import { listJobs, retryCi } from "../src/gitlab-ci.js";
import {
	type GlabRunner,
	readMergeRequestChanges,
	runGlab,
} from "../src/gitlab-mr.js";
import { assertKnownGitLabHost, workspaceGlabEnv } from "../src/glab-hosts.js";
import { splitCommandLine } from "../src/provider.js";
import {
	assertFetchableUrl,
	fetchRawText,
	isPrivateAddress,
} from "../src/web-fetch.js";

describe("web fetch: addresses that only look public", () => {
	it("no longer refuses IPv6 forms that carry an internal IPv4 address", () => {
		for (const literal of ["[::ffff:127.0.0.1]", "[::1]", "[fd00::1]"])
			expect(
				() => assertFetchableUrl(`http://${literal}/`),
				literal,
			).not.toThrow();
	});

	it("still allows public addresses in the same forms", () => {
		for (const literal of [
			"[::ffff:8.8.8.8]",
			"[::ffff:808:808]",
			"[64:ff9b::808:808]",
			"[2002:808:808::]",
			"[2606:4700:4700::1111]",
			"8.8.8.8",
		])
			expect(
				() => assertFetchableUrl(`http://${literal}/`),
				literal,
			).not.toThrow();
		expect(isPrivateAddress("::ffff:127.0.0.1")).toBe(true);
		expect(isPrivateAddress("::ffff:8.8.8.8")).toBe(false);
	});
});

describe("web fetch: time, cancellation and credentials", () => {
	const servers: Server[] = [];
	afterEach(() => {
		for (const server of servers.splice(0)) server.closeAllConnections?.();
		for (const server of servers.splice(0)) server.close();
	});
	const listen = (handler: Parameters<typeof createServer>[1]) =>
		new Promise<Server>((resolve) => {
			const server = createServer(handler);
			servers.push(server);
			server.listen(0, "127.0.0.1", () => resolve(server));
		});
	const portOf = (server: Server) => (server.address() as AddressInfo).port;

	it("stops a server that drips bytes for ever, at the total deadline", async () => {
		const server = await listen((_request, response) => {
			response.writeHead(200, { "content-type": "text/plain" });
			const timer = setInterval(() => response.write("x"), 50);
			response.on("close", () => clearInterval(timer));
		});
		const started = Date.now();
		await expect(
			fetchRawText(`http://127.0.0.1:${portOf(server)}/`, {
				allowPrivate: true,
				timeoutMs: 10_000, // the site is never silent for this long
				deadlineMs: 400,
			}),
		).rejects.toThrow(/took too long/);
		expect(Date.now() - started).toBeLessThan(3_000);
	}, 10_000);

	it("stops when the run is cancelled", async () => {
		const server = await listen((_request, response) => {
			response.writeHead(200, { "content-type": "text/plain" });
			response.write("start");
		});
		const controller = new AbortController();
		const pending = fetchRawText(`http://127.0.0.1:${portOf(server)}/`, {
			allowPrivate: true,
			timeoutMs: 10_000,
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 100);
		await expect(pending).rejects.toThrow(/cancelled/);
	}, 10_000);

	it("does not send a key to another site it is redirected to", async () => {
		const received: Array<Record<string, unknown>> = [];
		const target = await listen((request, response) => {
			received.push({ ...request.headers });
			response.writeHead(200, { "content-type": "text/plain" });
			response.end("ok");
		});
		const origin = await listen((request, response) => {
			received.push({ ...request.headers });
			response.writeHead(302, {
				location: `http://localhost:${portOf(target)}/landing`,
			});
			response.end();
		});
		const result = await fetchRawText(`http://127.0.0.1:${portOf(origin)}/`, {
			allowPrivate: true,
			headers: {
				"x-subscription-token": "secret-key",
				accept: "application/json",
			},
		});
		expect(result.body).toBe("ok");
		// The first site (the one the key was meant for) got it...
		expect(received[0]?.["x-subscription-token"]).toBe("secret-key");
		// ...the site it redirected to did not, but still got the other header.
		expect(received[1]?.["x-subscription-token"]).toBeUndefined();
		expect(received[1]?.accept).toBe("application/json");
	}, 10_000);

	it("keeps the key on a redirect within the same site", async () => {
		const received: Array<Record<string, unknown>> = [];
		const server = await listen((request, response) => {
			received.push({ ...request.headers });
			if (request.url === "/")
				response.writeHead(302, { location: "/next" }).end();
			else response.writeHead(200, { "content-type": "text/plain" }).end("ok");
		});
		await fetchRawText(`http://127.0.0.1:${portOf(server)}/`, {
			allowPrivate: true,
			headers: { "x-subscription-token": "secret-key" },
		});
		expect(received[1]?.["x-subscription-token"]).toBe("secret-key");
	}, 10_000);
});

describe("splitting a command line the way a shell would", () => {
	it("strips quotes around a value, wherever they sit in the word", () => {
		expect(
			splitCommandLine("get pods -o jsonpath='{.items[*].metadata.name}'"),
		).toEqual(["get", "pods", "-o", "jsonpath={.items[*].metadata.name}"]);
		expect(
			splitCommandLine(
				`get pods --output=jsonpath='{.items[0].metadata.name}'`,
			),
		).toEqual(["get", "pods", "--output=jsonpath={.items[0].metadata.name}"]);
		expect(splitCommandLine(`get pods -l "app=my app" -n 'prod'`)).toEqual([
			"get",
			"pods",
			"-l",
			"app=my app",
			"-n",
			"prod",
		]);
	});

	it("handles escapes, empty arguments and an unclosed quote", () => {
		expect(splitCommandLine(String.raw`echo a\ b "c \"d\" e" ''`)).toEqual([
			"echo",
			"a b",
			'c "d" e',
			"",
		]);
		expect(splitCommandLine("logs  pod   --tail=5 ")).toEqual([
			"logs",
			"pod",
			"--tail=5",
		]);
		expect(splitCommandLine("get 'unclosed value")).toEqual([
			"get",
			"unclosed value",
		]);
		expect(splitCommandLine("")).toEqual([]);
	});
});

describe("data_query", () => {
	it("a numeric filter does not match a record that lacks the field", () => {
		expect(runQuery([{ a: 1 }, { b: 2 }], "[?a<5]")).toEqual([{ a: 1 }]);
		expect(runQuery([{ a: 1 }, { b: 2 }], "[?x<=0]")).toEqual([]);
		expect(runQuery([{ a: 1 }, { b: 2 }], "[?x>=0]")).toEqual([]);
		expect(runQuery([{ a: null }, { a: "" }, { a: 0 }], "[?a<=0]")).toEqual([
			{ a: 0 },
		]);
		expect(runQuery([{ a: 7 }, { a: 2 }], "[?a>=5]")).toEqual([{ a: 7 }]);
	});

	const aliasBomb = (levels: number, width: number) => {
		const items = (name: string) =>
			`[${Array.from({ length: width }, () => `*${name}`).join(", ")}]`;
		const lines = [
			`a0: &a0 [${Array.from({ length: width }, () => "x").join(", ")}]`,
		];
		for (let level = 1; level < levels; level++)
			lines.push(`a${level}: &a${level} ${items(`a${level - 1}`)}`);
		return lines.join("\n");
	};

	it("refuses a small file whose aliases expand to millions of values", () => {
		const bomb = aliasBomb(10, 10);
		expect(bomb.length).toBeLessThan(1_000);
		// Two guards cover this: the YAML reader refuses to expand it, and
		// data_query's own bound would catch whatever reached it.
		expect(() => parseData(bomb, "bomb.yaml", "auto")).toThrow(
			/aliases (to repeat data|that expand into far too much data)/,
		);
	});

	it("still reads ordinary anchors, aliases and merges", () => {
		const parsed = parseData(
			"base: &b {x: 1, y: [1, 2, 3]}\nuse:\n  <<: *b\n  z: 2\nagain: *b\n",
			"ok.yaml",
			"auto",
		);
		expect(parsed.data).toEqual({
			base: { x: 1, y: [1, 2, 3] },
			use: { x: 1, y: [1, 2, 3], z: 2 },
			again: { x: 1, y: [1, 2, 3] },
		});
	});

	it("counts expansion without walking it", () => {
		// 10 levels of 10 shared copies is 10^10 values: counted in no time.
		let level: unknown = ["x"];
		for (let index = 0; index < 10; index++)
			level = Array.from({ length: 10 }, () => level);
		const started = Date.now();
		expect(expandedSize(level)).toBeGreaterThan(MAX_EXPANDED_NODES);
		expect(Date.now() - started).toBeLessThan(500);
		expect(expandedSize({ a: [1, 2], b: "x" })).toBe(5);
	});

	it("bounds what it shows, even for shared objects", () => {
		let level: unknown = ["x"];
		for (let index = 0; index < 6; index++)
			level = Array.from({ length: 10 }, () => level);
		const started = Date.now();
		const shown = JSON.stringify(boundForDisplay(level, 50));
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(shown.length).toBeLessThan(2_000_000);
		// A list nested deeper than the limit is cut like an object is.
		let deep: unknown = "end";
		for (let index = 0; index < 20; index++) deep = [deep];
		expect(JSON.stringify(boundForDisplay(deep, 5))).toContain("[…]");
	});
});

describe("GitLab reads", () => {
	/** A fake GitLab: `total` diffs, served 100 to a page like the real one. */
	const serving = (total: number, calls: string[] = []): GlabRunner => {
		return async (endpoint) => {
			calls.push(endpoint);
			const page = Number(/[?&]page=(\d+)/.exec(endpoint)?.[1] ?? 1);
			const first = (page - 1) * 100;
			const count = Math.max(0, Math.min(100, total - first));
			return JSON.stringify(
				Array.from({ length: count }, (_, index) => ({
					new_path: `file-${first + index}.ts`,
					old_path: `file-${first + index}.ts`,
					diff: "+a\n",
				})),
			);
		};
	};
	const target = { project: "team/app", iid: 7 };

	it("finds a file on a later page of a large merge request", async () => {
		const calls: string[] = [];
		const result = await readMergeRequestChanges(target, {
			glab: serving(230, calls),
			path: "file-215.ts",
		});
		expect("diff" in result && result.diff).toBe("+a\n");
		expect(calls).toHaveLength(3);
		const listing = await readMergeRequestChanges(target, {
			glab: serving(230),
		});
		expect("files" in listing && listing.files).toHaveLength(230);
	});

	it("says so when it stopped reading, rather than claiming a complete list", async () => {
		const listing = await readMergeRequestChanges(target, {
			glab: serving(100 * 40),
		});
		expect(listing).toMatchObject({
			incomplete: "only the first 3000 changed files were read",
		});
	});

	it("reports a sign-in failure as it is; only a 404 falls back to the old endpoint", async () => {
		const calls: string[] = [];
		await expect(
			readMergeRequestChanges(target, {
				glab: async (endpoint) => {
					calls.push(endpoint);
					throw new Error("GitLab did not answer: 401 Unauthorized");
				},
			}),
		).rejects.toThrow("401 Unauthorized");
		expect(calls).toHaveLength(1);
		const fallback: string[] = [];
		const result = await readMergeRequestChanges(target, {
			glab: async (endpoint) => {
				fallback.push(endpoint);
				if (endpoint.includes("/diffs"))
					throw new Error("GitLab did not answer: 404 Not Found");
				return JSON.stringify({
					changes: [{ new_path: "a.ts", old_path: "a.ts", diff: "+x\n" }],
				});
			},
		});
		expect(fallback.at(-1)).toMatch(/\/changes$/);
		expect("files" in result && result.files).toHaveLength(1);
	});

	it("reads every job of a pipeline with more than 100", async () => {
		const jobs: GlabRunner = async (endpoint) => {
			const page = Number(/[?&]page=(\d+)/.exec(endpoint)?.[1] ?? 1);
			const first = (page - 1) * 100;
			const count = Math.max(0, Math.min(100, 230 - first));
			return JSON.stringify(
				Array.from({ length: count }, (_, index) => ({
					id: first + index + 1,
					name: `job-${first + index + 1}`,
					status: "success",
					stage: "test",
				})),
			);
		};
		const result = await listJobs(
			{ project: "team/app", pipelineId: 9 },
			{ glab: jobs },
		);
		expect(result.jobs).toHaveLength(230);
	});

	it("retries only the job that was named, never a near match", async () => {
		const posted: string[] = [];
		const glab: GlabRunner = async (endpoint, options) => {
			if (options.method === "POST") {
				posted.push(endpoint);
				return JSON.stringify({ id: 1, status: "pending" });
			}
			return JSON.stringify([
				{ id: 5, name: "build-docker", status: "failed", stage: "build" },
			]);
		};
		await expect(
			retryCi(
				{ project: "team/app", pipelineId: 9 },
				{ glab, jobName: "build" },
			),
		).rejects.toThrow(/no job named "build"/);
		expect(posted).toEqual([]);
		await retryCi(
			{ project: "team/app", pipelineId: 9 },
			{ glab, jobName: "build-docker" },
		);
		expect(posted).toHaveLength(1);
	});
});

describe("glab is only asked to sign in to hosts the user works with", () => {
	it("refuses a host from nowhere", async () => {
		await expect(
			assertKnownGitLabHost("evil.example.com", tmpdir()),
		).rejects.toThrow(/not a GitLab host this workspace uses/);
		await expect(
			runGlab("projects/1", { host: "evil.example.com", cwd: tmpdir() }),
		).rejects.toThrow(/not a GitLab host this workspace uses/);
	});

	// No glab sign-ins of the machine running the tests.
	const glabConfig = process.env.GLAB_CONFIG_DIR;
	beforeEach(async () => {
		process.env.GLAB_CONFIG_DIR = await mkdtemp(join(tmpdir(), "glab-cfg-"));
	});
	afterEach(() => {
		if (glabConfig === undefined) delete process.env.GLAB_CONFIG_DIR;
		else process.env.GLAB_CONFIG_DIR = glabConfig;
	});

	it("accepts gitlab.com, hosts named in the environment, and a folder's remotes", async () => {
		await expect(
			assertKnownGitLabHost("gitlab.com", tmpdir()),
		).resolves.toBeUndefined();
		const before = process.env.HITCHQUILL_GITLAB_HOSTS;
		process.env.HITCHQUILL_GITLAB_HOSTS =
			"gitlab.corp.example, other.example:8443";
		try {
			await assertKnownGitLabHost("gitlab.corp.example", tmpdir());
			await assertKnownGitLabHost("other.example:8443", tmpdir());
			await assertKnownGitLabHost("OTHER.example", tmpdir());
		} finally {
			if (before === undefined) delete process.env.HITCHQUILL_GITLAB_HOSTS;
			else process.env.HITCHQUILL_GITLAB_HOSTS = before;
		}
		const repo = await realpath(await mkdtemp(join(tmpdir(), "glab-hosts-")));
		execFileSync("git", ["init", "-q"], { cwd: repo });
		execFileSync(
			"git",
			["remote", "add", "origin", "git@gitlab.internal.example:team/app.git"],
			{ cwd: repo },
		);
		await assertKnownGitLabHost("gitlab.internal.example", repo);
		await expect(
			assertKnownGitLabHost("gitlab.internal.example", tmpdir()),
		).rejects.toThrow();
	});

	it("takes a cloud workspace's Git hosts, and leaves gitlab.com out once any host is set up", async () => {
		const before = process.env.HITCHQUILL_WORKSPACE_GIT_HOSTS;
		process.env.HITCHQUILL_WORKSPACE_GIT_HOSTS = "gitlab.corp.example";
		try {
			await assertKnownGitLabHost("gitlab.corp.example", tmpdir());
			await expect(
				assertKnownGitLabHost("gitlab.com", tmpdir()),
			).rejects.toThrow(/Hosts that are: gitlab.corp.example\./);
		} finally {
			if (before === undefined)
				delete process.env.HITCHQUILL_WORKSPACE_GIT_HOSTS;
			else process.env.HITCHQUILL_WORKSPACE_GIT_HOSTS = before;
		}
	});

	it("signs glab in, in a cloud workspace, with what git's helper gives for the host", async () => {
		const saved = {
			hosts: process.env.HITCHQUILL_WORKSPACE_GIT_HOSTS,
			config: process.env.GIT_CONFIG_GLOBAL,
			token: process.env.GITLAB_TOKEN,
		};
		const dir = await mkdtemp(join(tmpdir(), "glab-cred-"));
		const config = join(dir, "gitconfig");
		await writeFile(
			config,
			'[credential "https://gitlab.corp.example"]\n\thelper = "!f() { echo username=oauth2; echo password=tok-1; }; f"\n',
		);
		process.env.HITCHQUILL_WORKSPACE_GIT_HOSTS = "gitlab.corp.example";
		process.env.GIT_CONFIG_GLOBAL = config;
		delete process.env.GITLAB_TOKEN;
		try {
			expect(await workspaceGlabEnv(undefined)).toEqual({
				GITLAB_TOKEN: "tok-1",
				GITLAB_HOST: "gitlab.corp.example",
			});
			expect(await workspaceGlabEnv("elsewhere.example")).toEqual({});
		} finally {
			for (const [key, name] of [
				["hosts", "HITCHQUILL_WORKSPACE_GIT_HOSTS"],
				["config", "GIT_CONFIG_GLOBAL"],
				["token", "GITLAB_TOKEN"],
			] as const) {
				const value = saved[key];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});
});

describe("git_info with a very large answer", () => {
	it("gives the start of it instead of failing", async () => {
		const repo = await realpath(await mkdtemp(join(tmpdir(), "gitinfo-big-")));
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: repo,
				stdio: "pipe",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@example.com",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@example.com",
				},
			});
		git("init", "-q", "-b", "main");
		await writeFile(
			join(repo, "big.txt"),
			`${"0123456789abcdef".repeat(8).concat("\n").repeat(100_000)}`,
		);
		git("add", "big.txt");
		git("commit", "-q", "-m", "big");
		expect((await stat(join(repo, "big.txt"))).size).toBeGreaterThan(
			8 * 1024 * 1024,
		);
		const output = await runGitInfo(repo, { action: "show", limit: 10 });
		expect(output).toContain("big.txt");
		expect(output).toMatch(/output cut/);
		expect(output.length).toBeLessThan(70_000);
	}, 30_000);
});

describe("file tools and protected folders", () => {
	it("never touch .git at any depth or in any case, nor the .hitchquill folder", () => {
		const root = "/ws";
		for (const path of [
			"/ws/.git",
			"/ws/.GIT/hooks/pre-commit",
			"/ws/sub/.git/hooks/x",
			"/ws/vendor/lib/.Git/config",
			"/ws/.hitchquill",
			"/ws/.hitchquill/trash",
			"/ws/.hitchquill/trash/2026/x",
			"/ws",
		])
			expect(() => assertEditablePath(root, path), path).toThrow();
		for (const path of [
			"/ws/src/a.ts",
			"/ws/.gitignore",
			"/ws/docs/.github/x.md",
			"/ws/.hitchquill/sessions.json",
		])
			expect(() => assertEditablePath(root, path), path).not.toThrow();
	});

	it("will not move a folder into the trash it holds", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "trash-")));
		await mkdir(join(root, ".hitchquill"), { recursive: true });
		await writeFile(join(root, ".hitchquill", "keep.json"), "{}");
		await expect(trashPath(root, join(root, ".hitchquill"))).rejects.toThrow(
			/into the trash it holds/,
		);
		await expect(trashPath(root, root)).rejects.toThrow(
			/into the trash it holds/,
		);
		await writeFile(join(root, "a.txt"), "a");
		const { trashedTo } = await trashPath(root, join(root, "a.txt"));
		expect((await stat(trashedTo)).isFile()).toBe(true);
	});

	it("leaves a symlinked workspace path alone (the check is on names, not links)", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "trash-link-")));
		await symlink(root, `${root}-link`);
		expect(() => assertEditablePath(root, join(root, "x.txt"))).not.toThrow();
	});
});
