import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { inspectBundle, packBundle } from "@hitchquill/core/task-bundle";
import type { AgentEvent } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	type BundleWorkspace,
	BundleWorkspaceProvider,
} from "./bundle-workspace.js";
import {
	type ControlPlane,
	HttpControlPlane,
	type RunEventType,
	type RunRecord,
} from "./control-plane.js";
import {
	type AgentDriver,
	type AgentRunHandle,
	executeRun,
	objectiveHash,
} from "./executor.js";
import type { WorkspaceProvider } from "./git.js";

const OBJECTIVE = "run the digest";
const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});
const temp = async () => {
	const dir = await mkdtemp(join(tmpdir(), "bundle-run-"));
	dirs.push(dir);
	return dir;
};

const files = () =>
	packBundle([
		{ path: "digest/PROMPT.md", data: Buffer.from("do the digest") },
		{ path: "digest/run.sh", data: Buffer.from("echo hi"), mode: 0o755 },
	]).data;

/** A control plane that holds the files and keeps what the pod saves. */
class FakeControl implements ControlPlane {
	events: Array<{ type: RunEventType; payload: Record<string, unknown> }> = [];
	uploads: Buffer[] = [];
	failUpload = false;
	constructor(
		private readonly record: Partial<RunRecord> = {},
		private readonly bundle: Buffer = files(),
	) {}
	private run(): RunRecord {
		return {
			id: "run-1",
			status: "running",
			baseRef: "HEAD",
			owner: "u",
			objectiveHash: objectiveHash(OBJECTIVE),
			permissionMode: "workspace-write",
			spendBudgetUsd: 0,
			networkPolicy: [],
			leaseToken: "lease",
			bundleId: "11111111-1111-4111-8111-111111111111",
			...this.record,
		};
	}
	async registerWorker() {}
	async heartbeat() {}
	async getRun() {
		return this.run();
	}
	async claimRun() {
		return this.run();
	}
	async appendEvent(
		_id: string,
		type: RunEventType,
		payload: Record<string, unknown>,
	) {
		this.events.push({ type, payload });
	}
	downloadBundle: () => Promise<Buffer> = async () => this.bundle;
	async uploadOutputs(_id: string, data: Buffer) {
		if (this.failUpload) throw new Error("upload refused");
		this.uploads.push(data);
		const inspected = inspectBundle(data);
		return { files: inspected.entries.length, bytes: data.length };
	}
	types() {
		return this.events.map((event) => event.type);
	}
}

describe("a task that brings files", () => {
	it("unpacks them, makes an outputs folder, and starts a local repository with no remote", async () => {
		const root = await temp();
		const control = new FakeControl();
		const workspace = await new BundleWorkspaceProvider({
			control,
			root,
		}).prepare({ runId: "run-1" });
		expect(
			await readFile(join(workspace.path, "digest/PROMPT.md"), "utf8"),
		).toBe("do the digest");
		expect((await stat(join(workspace.path, "outputs"))).isDirectory()).toBe(
			true,
		);
		expect(workspace.files).toBe(2);
		// The agent works as in any checkout, but there is nowhere to push.
		expect((await stat(join(workspace.path, ".git"))).isDirectory()).toBe(true);
		const config = await readFile(join(workspace.path, ".git/config"), "utf8");
		expect(config).not.toContain("[remote");
	});

	it("starts with nothing at all when told to: an empty folder, an outputs folder, no download", async () => {
		const root = await temp();
		let downloads = 0;
		const control = new FakeControl();
		control.downloadBundle = async () => {
			downloads++;
			return files();
		};
		const workspace = await new BundleWorkspaceProvider({
			control,
			root,
			git: async () => undefined,
		}).prepare({ runId: "run-1", empty: true });
		expect(downloads).toBe(0);
		expect(workspace.files).toBe(0);
		expect(workspace.note).toContain("empty folder");
		expect(workspace.note).toContain("outputs/REPORT.md");
		expect((await readdir(workspace.path)).sort()).toEqual(["outputs"]);
	});

	it("tells the task, for each file, the path it had on the person's computer", async () => {
		const root = await temp();
		const bundle = packBundle([
			{ path: "ABC123.MD", data: Buffer.from("x") },
			{
				path: ".hitchquill-manifest.json",
				data: Buffer.from(
					JSON.stringify({
						version: 1,
						home: "/Users/x",
						files: [{ path: "ABC123.MD", from: "/Users/x/ABC123.MD" }],
					}),
				),
			},
		]).data;
		const workspace = await new BundleWorkspaceProvider({
			control: new FakeControl({}, bundle),
			root,
			git: async () => undefined,
		}).prepare({ runId: "run-1" });
		expect(workspace.note).toContain(
			`/Users/x/ABC123.MD -> ${workspace.path}/ABC123.MD`,
		);
		expect(workspace.note).toContain("outputs/REPORT.md");
		// The manifest is not one of the task's files.
		expect((await readdir(workspace.path)).sort()).toEqual([
			"ABC123.MD",
			"outputs",
		]);
	});

	it("unpacks extra files beside a repository, outside what git tracks", async () => {
		const root = await temp();
		const clone = join(root, "clone");
		await mkdir(clone, { recursive: true });
		execFileSync("git", ["init", "-q", clone]);
		const result = await new BundleWorkspaceProvider({
			control: new FakeControl(),
			root,
		}).attach({ runId: "run-1", repositoryPath: clone });
		expect(result.files).toBe(2);
		expect(
			await readFile(join(clone, "attachments/digest/PROMPT.md"), "utf8"),
		).toBe("do the digest");
		expect(await readFile(join(clone, ".git/info/exclude"), "utf8")).toContain(
			"/attachments/",
		);
		expect(result.note).toContain("Besides the repository");
		expect(result.note).toContain("never committed");
	});

	it("saves what the task wrote under outputs/, with its answer as the report", async () => {
		const root = await temp();
		const control = new FakeControl();
		const workspace = await new BundleWorkspaceProvider({
			control,
			root,
			git: async () => undefined,
		}).prepare({ runId: "run-1" });
		await writeFile(join(workspace.path, "outputs/digest.txt"), "the digest");
		await mkdir(join(workspace.path, "outputs/build"), { recursive: true });
		await writeFile(join(workspace.path, "outputs/build/a.js"), "x");
		// Something outside outputs/ is not handed back.
		await writeFile(join(workspace.path, "digest/scratch.txt"), "no");
		const saved = await workspace.saveOutputs("All done.\n");
		expect(saved).toMatchObject({ files: 3, uploaded: true });
		const uploaded = inspectBundle(control.uploads[0] as Buffer);
		expect(uploaded.entries.map((entry) => entry.path)).toEqual([
			"outputs/REPORT.md",
			"outputs/build/a.js",
			"outputs/digest.txt",
		]);
		// Saving again with nothing new does not upload again.
		expect(await workspace.saveOutputs()).toMatchObject({ uploaded: false });
		expect(control.uploads).toHaveLength(1);
	});

	it("keeps a report the task wrote itself", async () => {
		const root = await temp();
		const control = new FakeControl();
		const workspace = await new BundleWorkspaceProvider({
			control,
			root,
			git: async () => undefined,
		}).prepare({ runId: "run-1" });
		await writeFile(join(workspace.path, "outputs/REPORT.md"), "my own report");
		await workspace.saveOutputs("the closing answer");
		const tar = gunzipSync(control.uploads[0] as Buffer).toString("latin1");
		expect(tar).toContain("my own report");
		expect(tar).not.toContain("the closing answer");
	});

	it("saves nothing when the task wrote nothing and said nothing", async () => {
		const root = await temp();
		const control = new FakeControl();
		const workspace = await new BundleWorkspaceProvider({
			control,
			root,
			git: async () => undefined,
		}).prepare({ runId: "run-1" });
		expect(await workspace.saveOutputs()).toEqual({
			files: 0,
			bytes: 0,
			uploaded: false,
		});
		expect(control.uploads).toHaveLength(0);
	});

	it("gives a repository task a results folder git never sees, saved only when it holds something new", async () => {
		const root = await temp();
		const clone = join(root, "clone");
		execFileSync("git", ["init", "-q", clone]);
		const control = new FakeControl();
		const outputs = await new BundleWorkspaceProvider({
			control,
			root,
		}).outputsFor({ runId: "run-1", repositoryPath: clone });
		expect(outputs.path).toBe(join(clone, "hitchquill-outputs"));
		expect(await readFile(join(clone, ".git/info/exclude"), "utf8")).toContain(
			"/hitchquill-outputs/",
		);
		expect(await outputs.saveOutputs()).toEqual({
			files: 0,
			bytes: 0,
			uploaded: false,
		});
		await writeFile(join(outputs.path, "findings.md"), "three things");
		expect(await outputs.saveOutputs()).toMatchObject({
			files: 1,
			uploaded: true,
		});
		expect(await outputs.saveOutputs()).toMatchObject({ uploaded: false });
		expect(control.uploads).toHaveLength(1);
		expect(
			inspectBundle(control.uploads[0] as Buffer).entries.map(
				(entry) => entry.path,
			),
		).toEqual(["findings.md"]);
		// Nothing in it shows up as a change to commit.
		expect(
			execFileSync("git", ["status", "--porcelain"], { cwd: clone }).toString(),
		).toBe("");
	});

	it("never writes into a hitchquill-outputs folder the repository already has", async () => {
		const root = await temp();
		const clone = join(root, "clone");
		execFileSync("git", ["init", "-q", clone]);
		await mkdir(join(clone, "hitchquill-outputs"));
		await writeFile(join(clone, "hitchquill-outputs/keep.txt"), "theirs");
		execFileSync("git", ["add", "."], { cwd: clone });
		const outputs = await new BundleWorkspaceProvider({
			control: new FakeControl(),
			root,
		}).outputsFor({ runId: "run-1", repositoryPath: clone });
		expect(outputs.path).not.toBe(join(clone, "hitchquill-outputs"));
		expect(outputs.path.startsWith(join(clone, "hitchquill-outputs-"))).toBe(
			true,
		);
		await writeFile(join(outputs.path, "mine.txt"), "x");
		expect(
			execFileSync("git", ["status", "--porcelain"], { cwd: clone }).toString(),
		).toBe("A  hitchquill-outputs/keep.txt\n");
	});

	it("refuses files that carry a .git folder of their own", async () => {
		const root = await temp();
		const control = new FakeControl(
			{},
			packBundle([
				{ path: ".git/config", data: Buffer.from("[core]\n") },
				{ path: "a.txt", data: Buffer.from("x") },
			]).data,
		);
		await expect(
			new BundleWorkspaceProvider({ control, root }).prepare({
				runId: "run-1",
			}),
		).rejects.toThrow(/\.git folder/);
	});

	it("says so when its control plane cannot serve files", async () => {
		await expect(
			new BundleWorkspaceProvider({
				control: {},
			}).prepare({ runId: "run-1" }),
		).rejects.toThrow(/cannot run a task that brings files/);
	});
});

/** A bundle workspace that records what the executor asks of it. */
function fakeBundles(options: { failSave?: boolean } = {}) {
	const saves: Array<string | undefined> = [];
	const prepared: Array<{ runId: string; empty?: boolean }> = [];
	const attached: Array<{ runId: string; repositoryPath: string }> = [];
	const workspace: BundleWorkspace = {
		path: "/work",
		files: 2,
		note: "FILES NOTE",
		async saveOutputs(report) {
			saves.push(report);
			if (options.failSave) throw new Error("too big");
			return { files: 2, bytes: 40, uploaded: true };
		},
	};
	return {
		bundles: {
			prepare: async (input: { runId: string; empty?: boolean }) => {
				prepared.push(input);
				return workspace;
			},
			attach: async (input: { runId: string; repositoryPath: string }) => {
				attached.push(input);
				return { files: 2, note: "ATTACHED NOTE" };
			},
		},
		saves,
		prepared,
		attached,
	};
}

const noGit: WorkspaceProvider = {
	prepare: async () => {
		throw new Error("git must not be used for a task with files");
	},
};

function agent(events: AgentEvent[], prompts: string[] = []): AgentDriver {
	return {
		async start(params) {
			prompts.push(params.prompt);
			const handle: AgentRunHandle = {
				sessionId: params.sessionId,
				runId: "agent-run",
				events: (async function* () {
					for (const event of events) yield event;
				})(),
				async cancel() {},
			};
			return handle;
		},
		async deny() {},
		async close() {},
	};
}

const text = (value: string) => ({ type: "text", text: value }) as AgentEvent;
const done = {
	type: "done",
	usage: { inputTokens: 1, outputTokens: 1 },
} as AgentEvent;
const fast = {
	heartbeatMs: 10,
	cancelPollMs: 10,
	pushMs: 1_000_000,
	progressMs: 1_000_000,
};

const execute = (
	control: FakeControl,
	events: AgentEvent[],
	bundles: ReturnType<typeof fakeBundles>["bundles"] | undefined,
	extra: Record<string, unknown> = {},
) =>
	executeRun({
		control,
		workspaces: noGit,
		...(bundles ? { bundles } : {}),
		createDriver: () => agent(events),
		workerId: "w1",
		runId: "run-1",
		objective: OBJECTIVE,
		...fast,
		...extra,
	});

describe("running a task with files", () => {
	it("works without git, opens no merge request and reports what it saved", async () => {
		const control = new FakeControl({
			mergeTarget: "main",
			startBranch: "x",
		});
		const { bundles, saves } = fakeBundles();
		let mergeRequests = 0;
		const outcome = await execute(
			control,
			[text("Looking.\n"), text("The digest is ready.\n"), done],
			bundles,
			{
				openMergeRequest: async () => {
					mergeRequests++;
					return { url: "https://gitlab.example/mr/1" };
				},
			},
		);
		expect(outcome).toMatchObject({ status: "completed" });
		expect(mergeRequests).toBe(0);
		const started = control.events.find((event) => event.type === "started");
		expect(started?.payload).toEqual({});
		const completed = control.events.find(
			(event) => event.type === "completed",
		);
		expect(completed?.payload).toEqual({
			changed: true,
			outputFiles: 2,
			outputBytes: 40,
		});
		// Its closing answer becomes the report.
		expect(saves.at(-1)).toBe("Looking.\nThe digest is ready.\n");
	});

	it("takes only what it said after its last step as the answer", async () => {
		const control = new FakeControl();
		const { bundles, saves } = fakeBundles();
		await execute(
			control,
			[
				text("Let me check the files.\n"),
				{
					type: "tool_request",
					request: { id: "t1", tool: "readFile", path: "a" },
					reason: "read",
				} as AgentEvent,
				{ type: "tool_result", requestId: "t1", result: "..." } as AgentEvent,
				text("Here is the answer."),
				done,
			],
			bundles,
		);
		expect(saves.at(-1)).toBe("Here is the answer.");
	});

	it("saves outputs as it goes, so a pod that dies loses little", async () => {
		const control = new FakeControl();
		const { bundles, saves } = fakeBundles();
		await execute(control, [text("a"), done], bundles, { pushMs: 5 });
		expect(saves.length).toBeGreaterThanOrEqual(1);
		expect(control.types()[control.types().length - 1]).toBe("completed");
	});

	it("gives no report for a task that failed, but still saves what it wrote", async () => {
		const control = new FakeControl();
		const { bundles, saves } = fakeBundles();
		const outcome = await execute(
			control,
			[
				text("half an answer"),
				{
					type: "error",
					message: "model unavailable",
					cancelled: false,
				} as AgentEvent,
			],
			bundles,
		);
		expect(outcome).toMatchObject({ status: "failed" });
		expect(saves.at(-1)).toBeUndefined();
		const failed = control.events.find((event) => event.type === "failed");
		expect(failed?.payload).toMatchObject({
			error: "model unavailable",
			outputFiles: 2,
		});
		expect(failed?.payload.branch).toBeUndefined();
	});

	it("fails with the reason, keeping the pod for its owner, when the results cannot be saved", async () => {
		const control = new FakeControl();
		const { bundles } = fakeBundles({ failSave: true });
		const outcome = await execute(control, [text("ok"), done], bundles);
		expect(outcome).toMatchObject({
			status: "failed",
			unsaved: true,
			error: expect.stringContaining("could not save the results: too big"),
		});
	});

	it("starts a run with neither a repository nor files in an empty workspace, and still reports", async () => {
		const control = new FakeControl({ bundleId: undefined });
		const { bundles, prepared, saves } = fakeBundles();
		const prompts: string[] = [];
		const outcome = await executeRun({
			control,
			workspaces: noGit,
			bundles,
			createDriver: () => agent([text("42.10\n"), done], prompts),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome).toMatchObject({ status: "completed" });
		expect(prepared).toEqual([{ runId: "run-1", empty: true }]);
		expect(saves.at(-1)).toBe("42.10\n");
		expect(prompts[0]).toMatch(
			new RegExp(`^FILES NOTE\n\n[^]*\n\n${OBJECTIVE}$`),
		);
	});

	it("tells the task where its files are, before its instructions", async () => {
		const control = new FakeControl();
		const { bundles } = fakeBundles();
		const prompts: string[] = [];
		await executeRun({
			control,
			workspaces: noGit,
			bundles,
			createDriver: () => agent([done], prompts),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(prompts[0]).toMatch(
			new RegExp(`^FILES NOTE\n\n[^]*\n\n${OBJECTIVE}$`),
		);
	});

	it("clones the repository and unpacks extra files beside it, with the note", async () => {
		const control = new FakeControl({
			repository: "https://gitlab.example/g/p.git",
		});
		const { bundles, attached, prepared } = fakeBundles();
		const prompts: string[] = [];
		const outcome = await executeRun({
			control,
			workspaces: {
				prepare: async (input) => ({
					path: "/work/clone",
					branch: input.branch,
					commitAndPush: async () => ({ commit: "c1", committed: true }),
				}),
			},
			bundles,
			createDriver: () => agent([done], prompts),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome).toMatchObject({ status: "completed", commit: "c1" });
		expect(attached).toEqual([
			{ runId: "run-1", repositoryPath: "/work/clone" },
		]);
		// It is still a repository task: no outputs workspace was made.
		expect(prepared).toEqual([]);
		expect(prompts[0]).toMatch(
			new RegExp(`^ATTACHED NOTE\n\n[^]*\n\n${OBJECTIVE}$`),
		);
	});

	it("refuses to run files on a worker that cannot unpack them", async () => {
		const control = new FakeControl();
		const outcome = await execute(control, [done], undefined);
		expect(outcome).toMatchObject({
			status: "failed",
			error: expect.stringContaining("cannot run a task that brings files"),
		});
	});

	it("still clones a repository for a task that has one", async () => {
		const control = new FakeControl({
			repository: "https://gitlab.example/g/p.git",
			bundleId: undefined,
		});
		let cloned = "";
		const outcome = await executeRun({
			control,
			workspaces: {
				prepare: async (input) => {
					cloned = input.repository;
					return {
						path: "/work",
						branch: input.branch,
						commitAndPush: async () => ({ commit: "c1", committed: true }),
					};
				},
			},
			createDriver: () => agent([done]),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome).toMatchObject({ status: "completed", commit: "c1" });
		expect(cloned).toBe("https://gitlab.example/g/p.git");
	});
});

describe("the worker's calls for files", () => {
	it("downloads the run's files with its own token, and uploads outputs as gzip", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = [];
		const bundle = files();
		const fetcher = (async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			return String(url).endsWith("/bundle")
				? new Response(new Uint8Array(bundle), { status: 200 })
				: new Response(JSON.stringify({ files: 3, bytes: 99 }), {
						status: 201,
					});
		}) as unknown as typeof fetch;
		const control = new HttpControlPlane({
			baseUrl: "https://cp.example",
			token: "hitchquill-job.x",
			fetch: fetcher,
			attempts: 1,
		});
		const got = await control.downloadBundle("run-1");
		expect(Buffer.compare(got, bundle)).toBe(0);
		expect(calls[0]?.url).toBe("https://cp.example/v1/agent-runs/run-1/bundle");
		expect(calls[0]?.init.method).toBe("GET");
		const first = calls[0]?.init.headers as Record<string, string>;
		expect(first.authorization).toBe("Bearer hitchquill-job.x");
		const saved = await control.uploadOutputs("run-1", bundle);
		expect(saved).toEqual({ files: 3, bytes: 99 });
		expect(calls[1]?.url).toBe(
			"https://cp.example/v1/agent-runs/run-1/outputs",
		);
		expect(calls[1]?.init.method).toBe("POST");
		const second = calls[1]?.init.headers as Record<string, string>;
		expect(second["content-type"]).toBe("application/gzip");
	});

	it("says what went wrong when the files are not there", async () => {
		const fetcher = (async () =>
			new Response('{"error":"this task has no files"}', {
				status: 404,
			})) as unknown as typeof fetch;
		const control = new HttpControlPlane({
			baseUrl: "https://cp.example",
			token: "t",
			fetch: fetcher,
			attempts: 1,
		});
		await expect(control.downloadBundle("run-1")).rejects.toThrow(/no files/);
	});
});
