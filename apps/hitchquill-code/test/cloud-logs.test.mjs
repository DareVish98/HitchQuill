import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

const logs = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read("../extension/src/cloudLogs.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports, require);
	return module.exports;
})();

const task = (id, chatId, status = "completed") => ({
	id,
	status,
	chatId,
	title: `task ${id}`,
});

/** A server that has every task of two people, and does what the real one
 * does: lists only the asked chat's. A wrong one is also modelled: it returns
 * everything, to show the app does not rely on it. */
function deps({ chatId = "chat-1", leaky = false } = {}) {
	const all = [
		task("a1", "chat-1", "running"),
		task("a2", "chat-1"),
		task("b1", "chat-2"),
	];
	const reads = [];
	return {
		reads,
		deps: {
			chatId,
			tasks: async (id) => (leaky ? all : all.filter((t) => t.chatId === id)),
			read: async (taskId, options) => {
				reads.push({ taskId, options });
				if (options.q !== undefined)
					return {
						matches: [{ seq: 4, at: "t", line: "FAIL parser" }],
						truncated: false,
					};
				return {
					chunks: [
						{ seq: 3, at: "t", text: "one\n" },
						{ seq: 4, at: "t", text: "two\n" },
					],
					next: 4,
					first: 1,
					truncated: false,
				};
			},
		},
	};
}

const asking = (extra = {}) => ({ tail: true, limit: 40, ...extra });

test("with no task, it lists this chat's tasks and nobody else's", async () => {
	for (const leaky of [false, true]) {
		const { deps: d } = deps({ leaky });
		const text = await logs.readLogForAgent(d, asking());
		assert.match(text, /a1 · running \(still running\)/);
		assert.match(text, /a2 · completed/);
		assert.doesNotMatch(text, /b1/);
	}
});

test("a task of another chat is refused before anything is asked of the server", async () => {
	for (const leaky of [false, true]) {
		const { deps: d, reads } = deps({ leaky });
		const text = await logs.readLogForAgent(d, asking({ task: "b1" }));
		assert.equal(text, logs.NOT_FROM_THIS_CHAT);
		assert.deepEqual(reads, []);
	}
	// An id that exists nowhere reads the same, so it tells nothing about others.
	const { deps: d } = deps();
	assert.equal(
		await logs.readLogForAgent(d, asking({ task: "nope" })),
		logs.NOT_FROM_THIS_CHAT,
	);
});

test("a read always names the chat the request came from", async () => {
	const { deps: d, reads } = deps();
	await logs.readLogForAgent(d, asking({ task: "a1" }));
	assert.equal(reads.length, 1);
	assert.equal(reads[0].taskId, "a1");
	assert.equal(reads[0].options.chatId, "chat-1");
	// Whatever else is on the request, the chat is the session's.
	const { deps: other, reads: otherReads } = deps({ chatId: "chat-2" });
	await logs.readLogForAgent(other, asking({ task: "b1", chatId: "chat-1" }));
	assert.equal(otherReads[0].options.chatId, "chat-2");
	const refused = await logs.readLogForAgent(
		other,
		asking({ task: "a1", chatId: "chat-1" }),
	);
	assert.equal(refused, logs.NOT_FROM_THIS_CHAT);
});

test("the request has no way to carry a chat id", () => {
	const source = read("../extension/src/cloudLogs.ts");
	const shape = source.match(/export type AgentLogRequest = \{[^}]*\}/)?.[0];
	assert.ok(shape);
	assert.doesNotMatch(shape, /chat/i);
});

test("a chat with no id reads nothing", async () => {
	const { deps: d, reads } = deps({ chatId: "" });
	assert.match(
		await logs.readLogForAgent(d, asking({ task: "a1" })),
		/no cloud tasks/,
	);
	assert.deepEqual(reads, []);
});

test("reading the log says where it is, what is missing and how to go on", async () => {
	const { deps: d } = deps();
	const text = await logs.readLogForAgent(d, asking({ task: "a1" }));
	assert.match(text, /^Cloud task a1 \(running, still running/);
	assert.match(text, /Chunks 3–4\./);
	assert.match(text, /Secrets in the log are masked/);
	assert.match(text, /---\none\ntwo\n$/);
});

test("a search returns matching lines with chunk numbers", async () => {
	const { deps: d, reads } = deps();
	const text = await logs.readLogForAgent(
		d,
		asking({ task: "a2", query: "FAIL" }),
	);
	assert.match(text, /1 matching line\./);
	assert.match(text, /\[chunk 4\] FAIL parser/);
	assert.equal(reads[0].options.q, "FAIL");
});

test("a long page is cut to a size the model can use, and says how to read the rest", () => {
	const big = (seq) => ({
		seq,
		at: "t",
		text: `${"line of text\n".repeat(400)}`,
	});
	const page = {
		chunks: [big(1), big(2), big(3), big(4)],
		next: 4,
		first: 1,
		truncated: false,
	};
	const tail = logs.formatLogPage(task("a1", "c"), page, { tail: true });
	assert.ok(tail.length < logs.AGENT_LOG_MAX_CHARS + 1_000);
	assert.match(tail, /Earlier text exists/);
	const forward = logs.formatLogPage(task("a1", "c"), page, { tail: false });
	assert.ok(forward.length < logs.AGENT_LOG_MAX_CHARS + 1_000);
	assert.match(forward, /Read on with after \d+\./);
});

test("it says when the start of a log was dropped, and when there is none", () => {
	const dropped = logs.formatLogPage(
		task("a1", "c"),
		{
			chunks: [{ seq: 9, at: "t", text: "x\n" }],
			next: 9,
			first: 9,
			truncated: true,
		},
		{ tail: true },
	);
	assert.match(dropped, /begins at chunk 9/);
	const none = logs.formatLogPage(
		task("a1", "c"),
		{ chunks: [], next: 0, first: 0, truncated: false },
		{ tail: true },
	);
	assert.match(none, /No activity log has been recorded/);
});

test("a failed read is explained, never thrown", async () => {
	const d = deps().deps;
	d.read = async () => {
		throw Object.assign(new Error("task not found"), { status: 404 });
	};
	assert.match(
		await logs.readLogForAgent(d, asking({ task: "a1" })),
		/not available/,
	);
	d.read = async () => {
		throw new Error("network down");
	};
	assert.match(
		await logs.readLogForAgent(d, asking({ task: "a1" })),
		/could not be read: network down/,
	);
	d.tasks = async () => {
		throw Object.assign(new Error("no"), { status: 401 });
	};
	assert.match(await logs.readLogForAgent(d, asking()), /sign in/);
});

test("the agent can ask for the pod's own log, and the answer says which log it is", async () => {
	const { deps: d, reads } = deps();
	const activity = await logs.readLogForAgent(d, asking({ task: "a1" }));
	assert.equal(reads[0].options.stream, "activity");
	assert.match(activity, /activity log \(what the agent did and printed\)/);
	const pod = await logs.readLogForAgent(
		d,
		asking({ task: "a1", stream: "pod" }),
	);
	assert.equal(reads[1].options.stream, "pod");
	assert.match(pod, /pod log \(what the pod wrote to its output\)/);
	// A search names it too, and asks for the same log.
	const found = await logs.readLogForAgent(
		d,
		asking({ task: "a2", query: "FAIL", stream: "pod" }),
	);
	assert.equal(reads[2].options.stream, "pod");
	assert.match(found, /pod log/);
	// Anything but "pod" is the activity log.
	await logs.readLogForAgent(d, asking({ task: "a1", stream: "other" }));
	assert.equal(reads[3].options.stream, "activity");
	// The chat still comes from the session, whichever log is read.
	assert.equal(reads[1].options.chatId, "chat-1");
});

test("an empty log says which one, and points to the pod log for a task that never got going", async () => {
	const { deps: d } = deps();
	d.read = async () => ({ chunks: [], next: 0, first: 0, truncated: false });
	const activity = await logs.readLogForAgent(d, asking({ task: "a1" }));
	assert.match(activity, /No activity log has been recorded/);
	assert.match(activity, /try stream "pod"/);
	const pod = await logs.readLogForAgent(
		d,
		asking({ task: "a1", stream: "pod" }),
	);
	assert.match(pod, /No pod log has been recorded/);
	assert.doesNotMatch(pod, /try stream/);
});

test("the task list says each task has two logs", async () => {
	const { deps: d } = deps();
	const text = await logs.readLogForAgent(d, asking());
	assert.match(text, /two logs/);
	assert.match(text, /stream "activity"/);
	assert.match(text, /stream "pod"/);
});

test("the event the daemon sends becomes a request with only its own fields, and a log to read", () => {
	const request = logs.requestFromEvent({
		task: "a1",
		query: "FAIL",
		tail: false,
		after: 2,
		limit: 10,
		stream: "pod",
		chatId: "someone-elses-chat",
	});
	assert.deepEqual(request, {
		task: "a1",
		query: "FAIL",
		tail: false,
		after: 2,
		limit: 10,
		stream: "pod",
	});
	assert.equal(
		logs.requestFromEvent({ tail: true, limit: 40 }).stream,
		"activity",
	);
	assert.equal(
		logs.requestFromEvent({ tail: true, limit: 40, stream: "x" }).stream,
		"activity",
	);
});

test("the app's wiring takes the chat from the session and checks it for the viewer too", () => {
	const source = read("../extension/src/cloudTasks.ts");
	// The bridge answers with the session the event came from.
	// requestFromEvent reads only the event's own fields (task, query, tail,
	// after, limit, stream): there is no chat in it for the model to name.
	assert.match(
		source,
		/\.readLogForChat\(sessionId, requestFromEvent\(event\)\)/,
	);
	assert.doesNotMatch(source, /event\.chatId/);
	// The viewer's raw read enforces the chat when one is given.
	assert.match(
		source,
		/if \(chatId\) \{\s*const mine = await this\.tasksOfChat\(agent, chatId\);/,
	);
	assert.match(source, /"hitchquill\.cloudTask\.readLog"/);
	// Business and signed-out windows get a clear message, not a crash.
	assert.match(source, /Cloud task logs are not available in this window\./);
	assert.match(source, /not signed in to cloud tasks/);
});
