import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

const host = readFileSync(
	new URL("../extension/src/chat.ts", import.meta.url),
	"utf8",
);
const client = readFileSync(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);
function compile(source, globals = {}) {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		...Object.keys(globals),
		transformSync(source, { loader: "ts", format: "cjs" }).code,
	)(module, module.exports, ...Object.values(globals));
	return module.exports;
}
function method(name, next) {
	const start = host.indexOf(`private async ${name}(`);
	const end = host.indexOf(`private async ${next}(`, start);
	assert.ok(start >= 0 && end > start);
	return compile(
		`class View { ${host.slice(start, end)} } module.exports = View.prototype.${name};`,
		{
			randomUUID: () => "reply-id",
			errorText: String,
			ChatView: { invalidateTranscript() {} },
			pendingPromptDispatch,
			trackPromptDispatch,
			isWorktreeNameError: () => false,
			console: { error() {} },
			setTimeout: (callback, ms) => {
				const timer = setTimeout(callback, ms);
				timer.unref();
				return timer;
			},
		},
	);
}
const { trackPromptDispatch, pendingPromptDispatch, unsentDraftMessages } =
	compile(
		readFileSync(
			new URL("../extension/src/promptDispatch.ts", import.meta.url),
			"utf8",
		),
	);
function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("reopened views can follow a pending send; settling an older send preserves a newer one", async () => {
	const daemon = {};
	const first = deferred();
	const second = deferred();
	trackPromptDispatch(daemon, "chat", first.promise);
	assert.equal(pendingPromptDispatch(daemon, "chat"), first.promise);
	assert.equal(pendingPromptDispatch({}, "chat"), undefined);
	trackPromptDispatch(daemon, "chat", second.promise);
	first.resolve();
	await first.promise;
	assert.equal(pendingPromptDispatch(daemon, "chat"), second.promise);
	second.resolve();
	await second.promise;
	assert.equal(pendingPromptDispatch(daemon, "chat"), undefined);
});

for (const bound of [true, false]) {
	test(`reopened tab restores a ${bound ? "started session" : "failed dispatch"} when its pending send finishes`, async () => {
		const gate = deferred();
		const posts = [];
		const opened = [];
		const latest = {
			id: "chat",
			...(bound ? { sessionId: "chat" } : {}),
			history: [
				{ id: "prompt", role: "user", text: "work" },
				{ role: "error", text: "checkout failed", dispatchFailed: true },
			],
		};
		const view = {
			draft: { id: "chat", composer: "next draft" },
			daemon: {},
			draftStore: {
				async get() {
					return latest;
				},
			},
			post: (value) => posts.push(value),
			openSession: async (...args) => opened.push(args),
		};
		const restored = method("restoreAfterDispatch", "runPrompt").call(
			view,
			gate.promise,
		);
		assert.equal(posts.length + opened.length, 0);
		gate.resolve();
		await restored;
		assert.equal(view.draft.composer, "next draft");
		if (bound) assert.deepEqual(opened, [["chat", { reveal: false }]]);
		else {
			assert.equal(view.running, false);
			assert.equal(
				posts.find((post) => post.role === "error").dispatchFailed,
				true,
			);
			assert.equal(posts.at(-1).text, "Message not sent");
		}
	});
}

test("a closed view does not overwrite its replacement after dispatch finishes", async () => {
	const gate = deferred();
	const view = {
		disposed: true,
		draftStore: {
			get() {
				assert.fail("disposed view read its draft");
			},
		},
	};
	const restored = method("restoreAfterDispatch", "runPrompt").call(
		view,
		gate.promise,
	);
	gate.resolve();
	await restored;
});

test("bound chats keep refused messages on replay without duplicating accepted messages", () => {
	const failed = {
		id: "unsent",
		role: "user",
		text: "work",
		dispatchFailed: true,
	};
	const error = {
		id: "error",
		role: "error",
		text: "checkout failed",
		dispatchFailed: true,
		dispatchMessageId: "unsent",
	};
	const accepted = {
		id: "accepted",
		role: "user",
		text: "done",
		dispatchFailed: true,
	};
	const lostAck = {
		id: "lost-ack",
		role: "error",
		dispatchFailed: true,
		dispatchMessageId: "accepted",
	};
	assert.deepEqual(
		unsentDraftMessages(
			[failed, error, accepted, lostAck],
			new Set(["accepted"]),
		),
		[failed, error],
	);
});

test("a reopened view waits for a subsequent send before restoring history", async () => {
	const first = deferred();
	const second = deferred();
	const daemon = {};
	trackPromptDispatch(daemon, "chat", first.promise);
	const opened = [];
	const view = {
		daemon,
		sessionId: "chat",
		draft: { id: "chat" },
		draftStore: {
			async get() {
				return { id: "chat", sessionId: "chat" };
			},
		},
		openSession: async () => opened.push(true),
	};
	view.restoreAfterDispatch = method("restoreAfterDispatch", "runPrompt").bind(
		view,
	);
	const restored = view.restoreAfterDispatch(first.promise);
	trackPromptDispatch(daemon, "chat", second.promise);
	first.resolve();
	await first.promise;
	await Promise.resolve();
	assert.equal(opened.length, 0);
	second.resolve();
	await restored;
	assert.equal(opened.length, 1);
});

test("a discovery failure still saves the submitted prompt before returning", async () => {
	const saved = [];
	const view = {
		draftStore: { async get() {} },
		draft: { history: [] },
		daemon: {},
		sessionId: "chat",
		activeHarnessId: "native",
		settingsReady: Promise.resolve(),
		post() {},
		postAttachments() {},
		async persistDraft() {
			saved.push(structuredClone(this.draft.history));
		},
		context: {
			async resolve() {
				assert.equal(saved[0][0].text, "keep my message");
				throw new Error("context unavailable");
			},
		},
		onUpdate(_session, _run, event) {
			this.draft.history.push({
				role: "error",
				text: event.message,
				dispatchFailed: true,
			});
		},
	};
	await method("runPrompt", "showDaemonStartedPrompt").call(view, {
		requestId: "message",
		text: "keep my message",
		images: [],
		shouldQueue: false,
		mode: "Agent",
	});
	assert.equal(saved.at(-1)[0].text, "keep my message");
	assert.equal(saved.at(-1)[1].dispatchFailed, true);
});

for (const text of ["", "with a screenshot"]) {
	test(`retrying a refused ${text ? "mixed" : "image-only"} message preserves its images`, async () => {
		const images = [
			{ id: "image", mimeType: "image/png", dataBase64: "aGVsbG8=" },
		];
		let resent;
		const view = {
			daemon: {},
			sessionId: "chat",
			draft: {
				mode: "Agent",
				history: [
					{ id: "failed", role: "user", dispatchFailed: true, text, images },
				],
			},
			seenPromptRequests: new Set(),
			promptSequence: Promise.resolve(),
			running: false,
			post() {},
			async runPrompt(item) {
				resent = item;
			},
		};
		await method("retryFailedPrompt", "restoreAfterDispatch").call(
			view,
			"failed",
		);
		await view.promptSequence;
		assert.equal(resent.text, text);
		assert.deepEqual(resent.images, images);
	});
}

for (const fail of [false, true]) {
	test(`plan replies preserve long pasted text and attachments on ${fail ? "failure" : "success"}`, async () => {
		const text = `${"x".repeat(12_000)} KEEP_THE_END`;
		const original = {
			id: "original",
			mimeType: "image/png",
			dataBase64: "aGVsbG8=",
		};
		const images = new Map([[original.id, original]]);
		const removed = [];
		const posts = [];
		let sent;
		const view = {
			sessionId: "chat",
			draft: {},
			pendingInputs: new Set(),
			proposedPlans: new Map(),
			images: {
				get attachments() {
					return [...images.values()];
				},
				remove: (id) => images.delete(id),
			},
			context: {
				attachments: [
					{ id: "paste", metadata: { pastedText: true }, content: text },
				],
				remove: (id) => removed.push(id),
			},
			daemon: {
				async decidePlan(params) {
					sent = params;
					images.set("new", { id: "new" });
					if (fail) throw new Error("offline");
				},
			},
			post: (post) => posts.push(post),
			postImages() {},
			postAttachments() {},
			setNeedsAttention() {},
		};
		await method("replyToPlan", "decidePlan").call(view, {
			requestId: "plan",
			feedback: "typed",
			runId: "run",
		});
		assert.equal(sent.feedback, `typed\n\n${text}`);
		assert.equal(images.has("new"), true);
		assert.equal(images.has("original"), fail);
		assert.deepEqual(removed, fail ? [] : ["paste"]);
		assert.equal(posts[0].type, fail ? "planDecisionFailed" : "planReply");
	});
}

test("a dispatch failure offers a fresh send instead of resuming a nonexistent run", () => {
	const start = client.indexOf("function appendErrorActions(element)");
	const end = client.indexOf("function restartHitchQuillButton", start);
	const actions = [];
	const sent = [];
	const makeElement = () => ({
		dataset: {},
		children: [],
		append(...children) {
			this.children.push(...children);
		},
		addEventListener(_name, handler) {
			this.click = handler;
		},
	});
	const error = makeElement();
	error.dataset.dispatchFailed = "true";
	runInNewContext(`${client.slice(start, end)}; appendErrorActions(error);`, {
		document: { createElement: makeElement },
		error,
		precedingUserPrompt: () => ({
			dataset: { messageId: "failed", searchText: "" },
		}),
		vscode: { postMessage: (message) => sent.push(message) },
	});
	actions.push(...error.children[0].children);
	assert.equal(actions.length, 1);
	assert.equal(actions[0].textContent, "Retry sending");
	actions[0].click();
	assert.equal(sent[0].type, "retryDispatch");
	assert.equal(sent[0].messageId, "failed");
});
