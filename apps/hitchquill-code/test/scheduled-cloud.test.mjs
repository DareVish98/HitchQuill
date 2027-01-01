import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const module = { exports: {} };
new Function(
	"require",
	"module",
	"exports",
	transformSync(
		await readFile(
			new URL("../extension/src/scheduledCloud.ts", import.meta.url),
			"utf8",
		),
		{ loader: "ts", format: "cjs", target: "node20" },
	).code,
)((name) => require(name), module, module.exports);
const { CloudScheduleClient, closingAnswer, repositoryName } = module.exports;

const schedule = { kind: "weekdays", time: "09:00", timezone: "UTC" };
const serverTask = (over = {}) => ({
	id: "11111111-1111-1111-1111-111111111111",
	name: "Dependency check",
	prompt: "Check for outdated dependencies",
	repository: "https://gitlab.example.com/team/app.git",
	baseRef: "HEAD",
	profile: "default",
	permissions: "read-only",
	schedule,
	scheduleText: "Every weekday at 9:00 AM",
	enabled: true,
	createdAt: "2026-11-20T10:00:00.000Z",
	updatedAt: "2026-11-20T10:00:00.000Z",
	version: 3,
	...over,
});

/** A server client that remembers what it was asked. */
function fakeAgent(state = {}) {
	const calls = [];
	const uploads = [];
	const removed = [];
	const agent = {
		calls,
		listScheduledTasks: async () => {
			if (state.fail)
				throw Object.assign(new Error("no"), { status: state.fail });
			return state.tasks ?? [];
		},
		listScheduledRuns: async (id) => state.runs?.[id] ?? [],
		uploads,
		removed,
		uploadTaskBundle: async (data) => {
			uploads.push(data);
			return { id: "99999999-9999-9999-9999-999999999999" };
		},
		deleteTaskBundle: async (id) => {
			removed.push(id);
		},
		createScheduledTask: async (input) => {
			if (state.failCreate) throw new Error("server said no");
			calls.push(["create", input]);
			return serverTask({
				repository: input.repository ?? null,
				bundleId: input.bundleId ?? null,
				...input,
				id: "22222222-2222-2222-2222-222222222222",
			});
		},
		updateScheduledTask: async (id, input) => {
			calls.push(["update", id, input]);
			return serverTask({ ...input, id });
		},
		deleteScheduledTask: async (id) => calls.push(["delete", id]),
		setScheduledTaskEnabled: async (id, enabled) =>
			calls.push(["enabled", id, enabled]),
		runScheduledTaskNow: async (id) => calls.push(["run-now", id]),
		listWaitingScheduledRuns: async () => state.waiting ?? [],
		markScheduledRunStarted: async (...args) =>
			calls.push(["started", ...args]),
	};
	return agent;
}

function client(agent, over = {}) {
	return new CloudScheduleClient({
		agent: async () => agent,
		isBusiness: () => false,
		openFolders: () => ["/work/app"],
		repositoryOf: async (folder) =>
			folder === "/work/app"
				? "https://gitlab.example.com/team/app"
				: undefined,
		startWithOwnSignIns: async () => ({ ok: true, remoteRunId: "remote-1" }),
		chooseFiles: async () => ({
			ok: true,
			data: new Uint8Array([1]),
			paths: ["/x"],
		}),
		rememberedFiles: () => undefined,
		rememberFiles: async () => {},
		...over,
	});
}

test("cloud tasks are available to signed-in developers, with a reason when not", async () => {
	assert.deepEqual(await client(fakeAgent()).availability(), { ok: true });
	assert.deepEqual(await client(undefined).availability(), {
		ok: false,
		reason: "Sign in to HitchQuill to use cloud tasks.",
	});
	assert.match(
		(await client(fakeAgent(), { isBusiness: () => true }).availability())
			.reason,
		/for developers/,
	);
	assert.match(
		(await client(fakeAgent({ fail: 403 })).availability()).reason,
		/for developers/,
	);
	assert.match(
		(await client(fakeAgent({ fail: 503 })).availability()).reason,
		/does not run cloud tasks/,
	);
	// A server that cannot be reached is an error to show, not "unavailable".
	await assert.rejects(client(fakeAgent({ fail: 500 })).availability());
});

test("a server task becomes a Library task, in the folder that has its repository", async () => {
	const task = serverTask();
	const rows = await client(
		fakeAgent({
			tasks: [task],
			runs: {
				[task.id]: [
					{
						id: "r1",
						slot: "2026-11-21T09:00:00Z",
						status: "started",
						createdAt: "2026-11-21T09:00:01Z",
						updatedAt: "2026-11-21T09:30:00Z",
						runId: "x",
						remote: { status: "completed" },
					},
					{
						id: "r2",
						slot: "2026-11-22T09:00:00Z",
						status: "started",
						createdAt: "2026-11-22T09:00:01Z",
						updatedAt: "2026-11-22T09:00:05Z",
						runId: "y",
						remote: { status: "running" },
					},
					{
						id: "r3",
						slot: "2026-11-23T09:00:00Z",
						status: "waiting",
						reason: "needs your computer to start",
						createdAt: "2026-11-23T09:00:01Z",
						updatedAt: "2026-11-23T09:00:01Z",
					},
					{
						id: "r4",
						slot: "2026-11-24T09:00:00Z",
						status: "skipped",
						reason: "missed while the service was down",
						createdAt: "2026-11-24T09:00:01Z",
						updatedAt: "2026-11-24T09:00:01Z",
					},
					{
						id: "r5",
						slot: "2026-11-25T09:00:00Z",
						status: "started",
						createdAt: "2026-11-25T09:00:01Z",
						updatedAt: "2026-11-25T09:10:00Z",
						runId: "z",
						remote: { status: "failed", error: "could not push the branch" },
					},
				],
			},
		}),
	).list();
	assert.equal(rows.length, 1);
	const { task: mapped, runs } = rows[0];
	assert.equal(mapped.place, "cloud");
	assert.equal(mapped.id, task.id);
	assert.equal(
		mapped.folder,
		"/work/app",
		"the open folder with the same repository",
	);
	assert.deepEqual(
		runs.map((run) => run.status),
		["completed", "running", "waiting", "skipped", "failed"],
	);
	assert.equal(runs[2].reason, "needs your computer to start");
	assert.equal(runs[4].reason, "could not push the branch");
});

test("a cloud run shows its answer, and names a branch only when it changed something", async () => {
	const task = serverTask();
	const run = (id, remote) => ({
		id,
		slot: "2026-11-21T09:00:00Z",
		status: "started",
		createdAt: "2026-11-21T09:00:01Z",
		updatedAt: "2026-11-21T09:30:00Z",
		runId: `cloud-${id}`,
		remote,
	});
	const rows = await client(
		fakeAgent({
			tasks: [task],
			runs: {
				[task.id]: [
					// Told its branch when it started, nothing pushed yet.
					run("running", { status: "running", branch: "hitchquill/a" }),
					// A review: no changes, so no branch to speak of.
					run("review", {
						status: "completed",
						branch: "hitchquill/b",
						changed: false,
					}),
					run("edit", {
						status: "completed",
						branch: "hitchquill/c",
						changed: true,
						mergeRequestUrl:
							"https://gitlab.example.com/team/app/-/merge_requests/9",
					}),
				],
			},
		}),
	).list();
	const [running, review, edit] = rows[0].runs;
	assert.equal(running.result, undefined, "no branch line for a running run");
	assert.equal(running.cloudTaskId, "cloud-running");
	assert.equal(review.result, undefined);
	assert.equal(
		edit.result,
		"Its changes are on hitchquill/c, with a merge request.",
	);
	assert.match(edit.mergeRequestUrl, /merge_requests\/9$/);
	for (const entry of rows[0].runs)
		assert.doesNotMatch(entry.result ?? "", /Pushed the branch/);
});

test("a cloud run's answer is what the agent said after its last step", () => {
	const log = [
		"I'll look at the merge requests in the channel.",
		"▶ Run: glab mr list",
		"!12 Fix login",
		"!13 Add tests",
		"◀ done in 1.2s",
		"▶ Read: README.md",
		"◀ # Beacon",
		"  more of the file",
		"## Review sweep",
		"",
		"- !12 needs tests.",
		"  - the login path has none",
		"- !13 looks good.",
		"",
		"· merge request: none",
		"",
	].join("\n");
	assert.equal(
		closingAnswer(log),
		"## Review sweep\n\n- !12 needs tests.\n  - the login path has none\n- !13 looks good.",
	);
	// The agent's reasoning lines come before its answer: they are not it.
	assert.equal(
		closingAnswer(
			[
				"▶ Run: glab mr list",
				"◀ done",
				"∴ I should be honest about what I know.",
				"∴",
				"∴ Those worktrees are not mine to delete.",
				"I reviewed all 11 MRs.",
				"",
				"| MR | Outcome |",
				"",
			].join("\n"),
		),
		"I reviewed all 11 MRs.\n\n| MR | Outcome |",
	);
	// Ending on a step: the agent said nothing after it.
	assert.equal(closingAnswer("Starting.\n▶ Run: ls\n◀ done\n"), undefined);
	// Only words, no steps: all of it.
	assert.equal(closingAnswer("All quiet today.\n"), "All quiet today.");
	assert.equal(closingAnswer(""), undefined);
});

test("a report longer than one page of the log is read whole", async () => {
	// 250 chunks: the steps, then a report in 240 one-line chunks.
	const all = [
		{ seq: 1, text: "▶ Run: glab mr list\n" },
		{ seq: 2, text: "◀ done\n" },
		...Array.from({ length: 248 }, (_, i) => ({
			seq: i + 3,
			text: `finding ${i + 1}\n`,
		})),
	].map((chunk) => ({ ...chunk, at: "t" }));
	const agent = fakeAgent();
	const asked = [];
	agent.readCloudTaskLog = async (_id, options) => {
		asked.push(options);
		const rows = options.tail
			? all.slice(-options.limit)
			: all.filter((c) => c.seq > options.after).slice(0, options.limit);
		return { chunks: rows, next: rows.at(-1).seq, first: 1, truncated: false };
	};
	const answer = await client(agent).answer("cloud-1");
	assert.equal(answer.split("\n").length, 248);
	assert.ok(answer.startsWith("finding 1\nfinding 2\n"));
	assert.ok(answer.endsWith("finding 248"));
	assert.ok(asked.length > 1, "older chunks were read");
});

test("a run's answer is read from the end of its activity log", async () => {
	const asked = [];
	const agent = fakeAgent();
	agent.readCloudTaskLog = async (id, options) => {
		asked.push([id, options]);
		return {
			chunks: [
				{ seq: 1, at: "t", text: "▶ Run: glab mr list\n◀ done\n" },
				{ seq: 2, at: "t", text: "Nothing new to review.\n" },
			],
			next: 3,
			first: 1,
			truncated: false,
		};
	};
	assert.equal(await client(agent).answer("cloud-1"), "Nothing new to review.");
	assert.deepEqual(asked, [
		["cloud-1", { tail: true, limit: 100, stream: "activity" }],
	]);
});

test("finding one task asks the server once, without its runs or sign-ins", async () => {
	const task = serverTask();
	const agent = fakeAgent({ tasks: [task] });
	const asked = [];
	for (const name of [
		"listScheduledRuns",
		"listScheduledTaskSecrets",
		"getScheduledTaskConnections",
	]) {
		const original = agent[name];
		agent[name] = async (...args) => {
			asked.push(name);
			return original?.(...args);
		};
	}
	const found = await client(agent).find(task.id);
	assert.equal(found?.id, task.id);
	assert.equal(found?.place, "cloud");
	assert.equal(await client(agent).find("missing"), undefined);
	assert.deepEqual(asked, []);
});

test("a task whose repository is not open keeps its address", async () => {
	const rows = await client(
		fakeAgent({
			tasks: [
				serverTask({ repository: "https://gitlab.example.com/team/other.git" }),
			],
		}),
	).list();
	assert.equal(
		rows[0].task.folder,
		"https://gitlab.example.com/team/other.git",
	);
	assert.equal(repositoryName(rows[0].task.folder), "other");
});

test("saving creates a task from the project's repository, or updates the one that exists", async () => {
	const agent = fakeAgent({ tasks: [serverTask()] });
	const cloud = client(agent);
	const input = {
		name: "New",
		prompt: "Do it",
		folder: "/work/app",
		schedule,
		permissions: "trusted",
		model: "claude-sonnet-5-5",
	};
	await cloud.save({ id: "33333333-3333-3333-3333-333333333333" }, input);
	const [kind, body] = agent.calls[0];
	assert.equal(kind, "create");
	assert.equal(body.repository, "https://gitlab.example.com/team/app");
	assert.equal(body.permissions, "trusted");
	assert.equal(body.modelId, "claude-sonnet-5-5");
	// Updating uses the version the server holds, so a stale edit is refused there.
	await cloud.save({ id: serverTask().id }, { ...input, name: "Renamed" });
	const [kind2, id2, body2] = agent.calls[1];
	assert.equal(kind2, "update");
	assert.equal(id2, serverTask().id);
	assert.equal(body2.version, 3);
	assert.equal(body2.enabled, true);
	// A project with an origin never asks about files.
	assert.equal(agent.uploads.length, 0);
});

const bundleId = "99999999-9999-9999-9999-999999999999";

test("a cloud task with no files and no repository is an empty task, said outright", async () => {
	const agent = fakeAgent();
	let asked = 0;
	const cloud = client(agent, {
		chooseFiles: async () => {
			asked++;
			return { ok: true, data: new Uint8Array([1]), paths: ["/x"] };
		},
	});
	await cloud.save(
		{ id: "new" },
		{ name: "Stock", prompt: "Check the price", folder: "", schedule },
	);
	// No files asked about, none sent: the default.
	assert.equal(asked, 0);
	assert.equal(agent.uploads.length, 0);
	const [, body] = agent.calls[0];
	assert.equal(body.workspace, "empty");
	assert.equal(body.repository, undefined);
	assert.equal(body.bundleId, undefined);
	// A project with no origin is the same: nothing to insist on.
	await cloud.save(
		{ id: "n2" },
		{ name: "S", prompt: "p", folder: "/work/none", schedule },
	);
	assert.equal(agent.calls[1][1].workspace, "empty");
});

test("files chosen in the form are listed, sent on a yes, and kept with the task", async () => {
	const agent = fakeAgent();
	const asked = [];
	const kept = {};
	const cloud = client(agent, {
		chooseFiles: async (args) => {
			asked.push(args);
			return {
				ok: true,
				data: new Uint8Array([1, 2, 3]),
				paths: ["/home/me/a"],
			};
		},
		rememberFiles: async (id, paths) => {
			kept[id] = paths;
		},
	});
	const saved = await cloud.save(
		{ id: "new" },
		{
			name: "Digest",
			prompt: "Follow ~/a",
			folder: "/work/none",
			schedule,
			files: { paths: ["/home/me/a"] },
		},
	);
	// The list is shown with the choice made in the form and the instructions.
	assert.deepEqual(asked, [
		{
			startAt: "/work/none",
			remembered: ["/home/me/a"],
			prompt: "Follow ~/a",
		},
	]);
	assert.equal(agent.uploads.length, 1);
	const [, body] = agent.calls[0];
	assert.equal(body.bundleId, bundleId);
	assert.equal(body.repository, undefined);
	assert.equal(body.workspace, undefined);
	assert.equal(saved.folder, "");
	assert.equal(saved.bundleId, bundleId);
	assert.deepEqual(kept[saved.id], ["/home/me/a"]);
});

test("a repository and files go together", async () => {
	const agent = fakeAgent();
	const cloud = client(agent);
	await cloud.save(
		{ id: "new" },
		{
			name: "n",
			prompt: "p",
			folder: "/work/app",
			schedule,
			files: { paths: ["/x"] },
		},
	);
	const [, body] = agent.calls[0];
	assert.equal(body.repository, "https://gitlab.example.com/team/app");
	assert.equal(body.bundleId, bundleId);
	assert.equal(body.workspace, undefined);
});

test("editing keeps the files a task has, or drops them when asked", async () => {
	const existing = serverTask({ repository: null, bundleId });
	const agent = fakeAgent({ tasks: [existing] });
	const cloud = client(agent);
	await cloud.save(
		{ id: existing.id },
		{ name: "R", prompt: "p", folder: "", schedule, files: "keep" },
	);
	assert.equal(agent.calls[0][2].bundleId, bundleId);
	assert.equal(agent.uploads.length, 0);
	// Cleared: no files, no repository, so an empty task.
	await cloud.save(
		{ id: existing.id },
		{ name: "R", prompt: "p", folder: "", schedule },
	);
	assert.equal(agent.calls[1][2].bundleId, undefined);
	assert.equal(agent.calls[1][2].workspace, "empty");
});

test("saying no to the list sends nothing and saves nothing", async () => {
	const agent = fakeAgent();
	const cloud = client(agent, {
		chooseFiles: async () => ({
			ok: false,
			message: "Not saved: no files were sent.",
		}),
	});
	await assert.rejects(
		cloud.save(
			{ id: "x" },
			{
				name: "n",
				prompt: "p",
				folder: "",
				schedule,
				files: { paths: ["/x"] },
			},
		),
		/no files were sent/,
	);
	assert.equal(agent.uploads.length, 0);
	assert.deepEqual(agent.calls, []);
});

test("files sent for a task that could not be saved are taken back", async () => {
	const agent = fakeAgent({ failCreate: true });
	const cloud = client(agent);
	await assert.rejects(
		cloud.save(
			{ id: "x" },
			{
				name: "n",
				prompt: "p",
				folder: "",
				schedule,
				files: { paths: ["/x"] },
			},
		),
		/server said no/,
	);
	assert.deepEqual(agent.removed, [bundleId]);
});

test("a files task is listed without a project", async () => {
	const agent = fakeAgent({
		tasks: [serverTask({ repository: null, bundleId })],
	});
	const [row] = await client(agent).list();
	assert.equal(row.task.folder, "");
	assert.equal(row.task.bundleId, bundleId);
});

test("pause, resume, delete and run now go to the server", async () => {
	const agent = fakeAgent();
	const cloud = client(agent);
	const task = { id: "t" };
	await cloud.setEnabled(task, false);
	await cloud.remove(task);
	await cloud.runNow(task);
	assert.deepEqual(agent.calls, [
		["enabled", "t", false],
		["delete", "t"],
		["run-now", "t"],
	]);
});

test("a run's delivery is claimed on the server, and its chat comes back with the run", async () => {
	const task = serverTask();
	const sent = [];
	const agent = fakeAgent({
		tasks: [task],
		runs: {
			[task.id]: [
				{
					id: "r1",
					slot: "2026-11-21T09:00:00Z",
					status: "started",
					createdAt: "2026-11-21T09:00:01Z",
					updatedAt: "2026-11-21T09:30:00Z",
					runId: "cloud-r1",
					remote: { status: "completed" },
					deliveredSessionId: "session-atlas",
				},
			],
		},
	});
	agent.scheduledRunDelivery = async (taskId, runId, body) => {
		sent.push([taskId, runId, body]);
		return { claimed: !body.release, run: {} };
	};
	const cloud = client(agent);
	const [row] = await cloud.list();
	assert.equal(row.runs[0].sessionId, "session-atlas");
	const run = { id: "r1" };
	assert.equal(await cloud.claimDelivery({ id: task.id }, run, "cloud"), true);
	await cloud.deliveredTo({ id: task.id }, run, "session-atlas", "cloud");
	await cloud.releaseDelivery({ id: task.id }, run, "cloud");
	assert.deepEqual(sent, [
		[task.id, "r1", { place: "cloud" }],
		[task.id, "r1", { place: "cloud", sessionId: "session-atlas" }],
		[task.id, "r1", { place: "cloud", release: true }],
	]);
	// A server that predates claims says 404: the app decides alone.
	agent.scheduledRunDelivery = async () => {
		throw Object.assign(new Error("not found"), { status: 404 });
	};
	assert.equal(
		await cloud.claimDelivery({ id: task.id }, run, "cloud"),
		undefined,
	);
	delete agent.scheduledRunDelivery;
	assert.equal(
		await cloud.claimDelivery({ id: task.id }, run, "cloud"),
		undefined,
	);
});

test("run now starts a run that is waiting for this computer, rather than queueing another", async () => {
	const task = serverTask();
	const waiting = {
		task,
		run: { id: "run-9" },
		launch: {
			idempotencyKey: "scheduled:t:slot",
			repository: "https://gitlab.example.com/team/app.git",
			baseRef: "HEAD",
			objective: "Do it",
			profile: "default",
			permissionMode: "read-only",
		},
	};
	const agent = fakeAgent({ waiting: [waiting] });
	const started = [];
	const cloud = client(agent, {
		startWithOwnSignIns: async (_agent, entry, folder) => {
			started.push([entry.launch.idempotencyKey, folder]);
			return { ok: true, remoteRunId: "remote-1" };
		},
	});
	assert.deepEqual(await cloud.waitingTaskIds(), [task.id]);
	await cloud.runNow({ id: task.id });
	// Started here with the project's folder, then reported back; nothing queued.
	assert.deepEqual(started, [["scheduled:t:slot", "/work/app"]]);
	assert.deepEqual(agent.calls, [["started", task.id, "run-9", "remote-1"]]);
	// If the sign-ins fail, the person is told why and the server is not told it started.
	const failing = fakeAgent({ waiting: [waiting] });
	await assert.rejects(
		client(failing, {
			startWithOwnSignIns: async () => ({
				ok: false,
				message: "needs your GitLab sign-in",
			}),
		}).runNow({ id: task.id }),
		/GitLab sign-in/,
	);
	assert.deepEqual(failing.calls, []);
});

test("run now that the server leaves waiting for this computer starts it on the same click", async () => {
	const task = serverTask();
	const waiting = {
		task,
		run: { id: "run-10" },
		launch: {
			idempotencyKey: "scheduled:t:manual",
			repository: "https://gitlab.example.com/team/app.git",
			baseRef: "HEAD",
			objective: "Do it",
			profile: "default",
			permissionMode: "read-only",
		},
	};
	const state = { waiting: [] };
	const agent = fakeAgent(state);
	// Nothing waits yet; the server's run-now answers that it now waits.
	agent.runScheduledTaskNow = async (id) => {
		agent.calls.push(["run-now", id]);
		state.waiting = [waiting];
		return { id: "run-10", status: "waiting" };
	};
	const started = [];
	await client(agent, {
		startWithOwnSignIns: async (_agent, entry) => {
			started.push(entry.run.id);
			return { ok: true, remoteRunId: "remote-2" };
		},
	}).runNow({ id: task.id });
	assert.deepEqual(started, ["run-10"]);
	assert.deepEqual(agent.calls, [
		["run-now", task.id],
		["started", task.id, "run-10", "remote-2"],
	]);
});

test("with nothing signed in, there is nothing waiting and nothing to list", async () => {
	const cloud = client(undefined);
	assert.deepEqual(await cloud.waitingTaskIds(), []);
	await assert.rejects(cloud.list(), /Sign in/);
});
