import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
	followUpRouteLine,
	isCloudWake,
	normalizeChatMode,
	SLASH_COMMANDS,
} from "../extension/media/chat-ui.mjs";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");
const [client, host, rpc, styles, manifest] = await Promise.all([
	read("media/chat.js"),
	read("src/chat.ts"),
	read("src/rpc.ts"),
	read("media/chat.css"),
	read("package.json"),
]);

test("there are no Ask/Agent/Debug modes; /plan stays as a hint", () => {
	const commands = SLASH_COMMANDS.map((item) => item.command);
	for (const removed of ["/ask", "/agent", "/debug"])
		assert.ok(!commands.includes(removed), removed);
	assert.ok(commands.includes("/plan"));
	for (const stored of ["Ask", "Agent", "Debug", undefined, "nonsense"])
		assert.equal(normalizeChatMode(stored), "Agent");
	assert.equal(normalizeChatMode("Plan"), "Plan");
	// No mode suggestions, mode picker or Debug/Ask menu entries.
	assert.doesNotMatch(client, /MODE_DETECTORS|detectSuggestedMode/);
	assert.doesNotMatch(client, /openModeMenu|MODE_PICKER_ITEMS/);
	assert.doesNotMatch(client, /mode: "Debug"|mode: "Ask"/);
	// There is no Plan first chip or select any more; only /plan arms the
	// one-shot hint, and sending the message clears it.
	assert.doesNotMatch(host, /id="mode-chip"|id="mode"/);
	assert.doesNotMatch(client, /modeChip|mode-chip/);
	// `mode` is a plain `{ value }` object now. Treating it as an element throws
	// while the webview script loads and leaves the chat on "Loading chat settings…".
	assert.match(client, /const mode = \{ value: "Agent" \};/);
	assert.doesNotMatch(
		client,
		/(?<![\w.])mode\.(?:addEventListener|classList|dataset|style|disabled)\b/,
	);
	assert.match(
		client,
		/mode: item\.command === "\/plan" \? "Plan" : undefined/,
	);
	assert.match(client, /if \(chosenMode === "Plan"\) setMode\("Agent"\)/);
	assert.doesNotMatch(host, /<option>Debug<\/option>|<option>Ask<\/option>/);
	// The host no longer tells the model which mode it is in, and only the
	// plan hint reaches the daemon.
	assert.doesNotMatch(host, /Interaction mode: \$\{item\.mode\}/);
	assert.match(host, /item\.mode === "Plan" \? "plan" : undefined/);
	assert.match(host, /mode: message\.mode === "Plan" \? "Plan" : "Agent"/);
});

test("the route line names where a follow-up went", () => {
	assert.match(
		followUpRouteLine({ route: "steer" }).text,
		/Steering this run · waits for the current step/,
	);
	assert.equal(
		followUpRouteLine({ route: "steer", delivered: true }).text,
		"Read by the agent",
	);
	assert.deepEqual(
		followUpRouteLine({ route: "subagent", taskTitle: "Bump the version" }),
		{ text: "Started a sub-agent", title: "Bump the version", tone: "info" },
	);
	assert.equal(
		followUpRouteLine({ route: "side_question" }).text,
		"Answering on the side…",
	);
	assert.equal(
		followUpRouteLine({ route: "side_question", side: { status: "done" } })
			.text,
		"Answered on the side",
	);
	assert.deepEqual(
		followUpRouteLine({
			route: "side_question",
			side: { status: "failed", error: "Stopped" },
		}),
		{ text: "Couldn't answer on the side: Stopped", tone: "failed" },
	);
	assert.equal(
		followUpRouteLine({ route: "queue" }).text,
		"Queued for after this run",
	);
	assert.equal(followUpRouteLine({}).tone, "working");
});

function fakeElement(tagName = "div") {
	return {
		tagName,
		children: [],
		dataset: {},
		attributes: {},
		listeners: {},
		className: "",
		textContent: "",
		innerHTML: "",
		title: "",
		append(...children) {
			for (const child of children) {
				child.parent = this;
				this.children.push(child);
			}
		},
		insertBefore(child, before) {
			child.parent = this;
			const index = before ? this.children.indexOf(before) : -1;
			if (index < 0) this.children.push(child);
			else this.children.splice(index, 0, child);
		},
		after(child) {
			this.parent?.insertBefore(
				child,
				this.parent.children[this.parent.children.indexOf(this) + 1],
			);
		},
		remove() {
			if (!this.parent) return;
			this.parent.children = this.parent.children.filter(
				(item) => item !== this,
			);
			this.parent = undefined;
		},
		setAttribute(name, value) {
			this.attributes[name] = String(value);
		},
		addEventListener(name, listener) {
			this.listeners[name] = listener;
		},
		querySelector(selector) {
			const match = /\.([\w-]+)/.exec(selector);
			return (
				this.children.find((child) =>
					child.className.split(" ").includes(match?.[1]),
				) || null
			);
		},
		querySelectorAll() {
			return [];
		},
		focus() {},
	};
}

function routingHarness() {
	const start = client.indexOf("const followUpRoutes = new Map();");
	const end = client.indexOf("let lastCompaction", start);
	assert.ok(start >= 0 && end > start);
	const userMessage = fakeElement("article");
	userMessage.className = "message user";
	userMessage.classList = { add: () => undefined };
	const actionsRow = fakeElement();
	actionsRow.className = "message-actions";
	userMessage.append(actionsRow);
	const posted = [];
	const announcer = fakeElement();
	const state = {
		Map,
		String,
		setTimeout: () => undefined,
		CSS: { escape: (value) => value },
		followUpRouteLine,
		isCloudWake,
		renderMarkdown: (text) => `<p>${text}</p>`,
		iconSvg: (name) => `<svg data-icon="${name}"></svg>`,
		vscode: { postMessage: (message) => posted.push(message) },
		chatCapabilities: { followUpRouting: true },
		// No run going: the route line has no Change menu.
		running: false,
		turns: new Map(),
		icon: (name) => fakeElement(`icon-${name}`),
		choiceMenu: ({ trigger, choices, onPick }) => {
			const wrap = fakeElement("span");
			wrap.className = "choice-menu-wrap";
			wrap.append(trigger);
			wrap.choices = choices;
			wrap.pick = onPick;
			return { wrap, close() {} };
		},
		taskCards: new Map(),
		queuedUserMessages: new Map([["m1", { text: "hi" }]]),
		durableSteeringQueue: [],
		shown: [],
		renderSteeringQueue() {},
		messages: {
			querySelector: () => (state.inTranscript ? userMessage : null),
		},
		inTranscript: false,
		document: {
			createElement: fakeElement,
			getElementById: () => announcer,
			querySelector: () => null,
			addEventListener() {},
			removeEventListener() {},
		},
	};
	state.showQueuedUserMessage = (id) => {
		state.shown.push(id);
		state.inTranscript = true;
	};
	state.addMessage = () => {
		state.inTranscript = true;
	};
	const historyStart = client.indexOf("function renderHistoryItem(data) {");
	const historyEnd = client.indexOf("\n}\n", historyStart) + 3;
	assert.ok(historyStart >= 0 && historyEnd > historyStart);
	const api = runInNewContext(
		`${client.slice(start, end)}\n${client.slice(historyStart, historyEnd)}\n({ followUpRouted, sideAnswer, followUpRoutes, renderHistoryItem, renderFollowUpLine })`,
		state,
	);
	return { api, state, userMessage, posted, announcer };
}

test("a sub-agent follow-up moves into the transcript with its line and no menu", () => {
	const { api, state, userMessage, announcer } = routingHarness();
	api.followUpRouted({
		messageId: "m1",
		route: "subagent",
		reason: "Independent task",
		subagentId: "task-1",
		taskTitle: "Bump the version",
	});
	assert.deepEqual(state.shown, ["m1"]);
	const line = userMessage.querySelector(".followup-route");
	assert.ok(line, "route line rendered");
	// Inserted before the message actions, in reading order.
	assert.equal(userMessage.children.indexOf(line), 0);
	assert.equal(line.children[0].textContent, "Started a sub-agent: ");
	assert.equal(line.children[1].textContent, "Bump the version");
	// With no run going there is nothing left to change.
	assert.equal(line.children.length, 2);
	assert.equal(announcer.textContent, "Started a sub-agent: Bump the version");
	// No line of reasoning under it: just where it went.
	assert.equal(userMessage.querySelector(".followup-why"), null);
});

test("while the run works a routed follow-up can be sent somewhere else", () => {
	const { api, state, userMessage, posted } = routingHarness();
	state.running = true;
	api.followUpRouted({
		messageId: "m1",
		route: "subagent",
		reason: "Independent task",
		subagentId: "task-1",
		taskTitle: "Bump the version",
	});
	const line = userMessage.querySelector(".followup-route");
	const menu = line.children.find((child) =>
		child.className.includes("choice-menu-wrap"),
	);
	assert.ok(menu, "Change menu beside the line");
	// It offers every route but the one taken.
	const routes = [...menu.choices().map((choice) => choice.route)];
	assert.deepEqual(routes, ["steer", "side_question", "queue"]);
	menu.pick({ route: "steer" });
	assert.deepEqual(JSON.parse(JSON.stringify(posted.at(-1))), {
		type: "rerouteFollowUp",
		messageId: "m1",
		route: "steer",
	});
	// A steer the agent already read cannot be changed.
	api.followUpRoutes.set("m1", { route: "steer", delivered: true });
	api.renderFollowUpLine("m1");
	const after = userMessage.querySelector(".followup-route");
	assert.ok(
		!after.children.some((child) =>
			child.className.includes("choice-menu-wrap"),
		),
	);
});

test("a side answer renders inline under the message", () => {
	const { api, userMessage } = routingHarness();
	api.followUpRouted({
		messageId: "m1",
		route: "side_question",
		reason: "Question",
	});
	api.sideAnswer({ messageId: "m1", status: "running" });
	assert.equal(
		userMessage.querySelector(".followup-route").children[0].textContent,
		"Answering on the side…",
	);
	api.sideAnswer({ messageId: "m1", status: "done", text: "It returns 42." });
	assert.equal(
		userMessage.querySelector(".followup-route").children[0].textContent,
		"Answered on the side",
	);
	const reply = userMessage.querySelector(".side-answer");
	assert.equal(reply.innerHTML, "<p>It returns 42.</p>");
	assert.equal(reply.attributes["aria-label"], "Answer on the side");
});

test("steered and queued follow-ups stay in the queue with the chosen delivery", () => {
	const { api, state } = routingHarness();
	state.durableSteeringQueue = [{ id: "m1", prompt: "hi", delivery: "auto" }];
	api.followUpRouted({ messageId: "m1", route: "queue", reason: "x" });
	assert.deepEqual(state.shown, []);
	assert.equal(state.durableSteeringQueue[0].delivery, "after_run");
	assert.equal(state.queuedUserMessages.get("m1").delivery, "after_run");
	api.followUpRouted({ messageId: "m1", route: "steer", reason: "x" });
	assert.equal(state.durableSteeringQueue[0].delivery, "next_step");
});

test("the host and client wire delivery auto, reroute and the router setting", () => {
	assert.match(
		client,
		/return chatCapabilities\.followUpRouting \? "auto" : "next_step"/,
	);
	assert.match(
		client,
		/event\.type === "followup_routed"\) followUpRouted\(event\)/,
	);
	assert.match(client, /event\.type === "side_answer"\) sideAnswer\(event\)/);
	assert.match(client, /data\.metadata\?\.sideAnswer/);
	assert.match(client, /item\.delivery === "auto"\s*\? "Routing…"/);
	// The page can send a routed follow-up somewhere else; the host passes it on.
	assert.match(host, /message\.type === "rerouteFollowUp"/);
	assert.match(host, /this\.daemon\.rerouteFollowUp\(/);
	assert.match(rpc, /rerouteFollowUp\(\s*sessionId: string,/);
	// "Interrupt and send now" and moving a queued message reach the daemon too.
	assert.match(host, /message\.type === "interruptSteering"/);
	assert.match(host, /item\.interruptNow/);
	assert.match(host, /message\.type === "moveQueued"/);
	assert.match(host, /interruptSteering: \(this\.activeHarnessId/);
	assert.match(host, /message\.delivery === "auto" \|\|/);
	assert.match(host, /followUpRouting:\s*\(this\.activeHarnessId/);
	assert.match(host, /get<string>\("followUpRouter\.model"\)/);
	assert.match(
		rpc,
		/followUpRouting: keys\(PromptSchema\)\.has\("followUpRouterModel"\)/,
	);
	assert.match(styles, /\.followup-route \{/);
	assert.match(styles, /\.side-answer \{/);
	const settings = JSON.parse(manifest).contributes.configuration;
	const properties = Object.assign(
		{},
		...(Array.isArray(settings) ? settings : [settings]).map(
			(entry) => entry.properties,
		),
	);
	assert.equal(
		properties["hitchquill.chat.followUpRouter.model"]?.type,
		"string",
	);
});

test("history replay rebuilds the route line for every route", () => {
	const lines = {
		steer: "Read by the agent",
		queue: "Queued for after this run",
		subagent: "Started a sub-agent",
		side_question: "Answering on the side…",
	};
	for (const [route, text] of Object.entries(lines)) {
		const { api, userMessage } = routingHarness();
		api.renderHistoryItem({
			id: "m1",
			role: "user",
			text: "hi",
			metadata: { followUpRoute: route, followUpReason: "Because" },
		});
		const line = userMessage.querySelector(".followup-route");
		assert.ok(line, route);
		assert.ok(line.children[0].textContent.startsWith(text), route);
		assert.equal(line.children[0].title, "Because");
	}
	const { api, userMessage } = routingHarness();
	api.renderHistoryItem({
		id: "m1",
		role: "user",
		text: "what is foo?",
		metadata: { followUpRoute: "side_question" },
	});
	api.renderHistoryItem({
		id: "a1",
		role: "assistant",
		text: "foo is 42",
		metadata: {
			sideAnswer: true,
			replyToMessageId: "m1",
			backgroundTask: true,
		},
	});
	assert.equal(
		userMessage.querySelector(".side-answer").innerHTML,
		"<p>foo is 42</p>",
	);
});

test("late side answers and reports reach the chat; queued routes name themselves", () => {
	// The client hands events for an ended run to the chat listeners.
	assert.match(rpc, /this\.client\.onLateSessionEvent\(/);
	// A routed queue row reads "Queued for after this run".
	assert.match(
		client,
		/routed\s*\? followUpRouteLine\(\{\s*route: item\.delivery === "next_step" \? "steer" : "queue",/,
	);
	// sideAnswer renders by message id, whatever run it belongs to.
	const { api, state, userMessage } = routingHarness();
	state.inTranscript = true;
	api.sideAnswer({
		messageId: "m1",
		runId: "finished-run",
		status: "done",
		text: "late",
	});
	assert.equal(
		userMessage.querySelector(".side-answer").innerHTML,
		"<p>late</p>",
	);
});

test("a wait says what it waits for and keeps showing that it is alive", () => {
	// The step is titled after what it waits for, not "waitFor · glab".
	assert.match(client, /function waitSubject\(request = \{\}\)/);
	assert.match(
		client,
		/case "waitFor":\s*return \(?\s*waitDescription\(request\)/,
	);
	assert.match(
		client,
		/described = waitDescription\(request\);\s*verb = described;[\s\S]*?code = waitSubject\(request\);/,
	);
	// How it checks and when it stops, from the request.
	assert.match(client, /checks every \$\{span\(interval\)\}/);
	// How far into its limit it is ("12 of 30 min"), kept moving by the run
	// timer, and what happens at the limit, in the tooltip.
	assert.match(
		client,
		/\$\{minutes\} of \$\{Math\.round\(limit \/ 60_000\)\} min/,
	);
	assert.match(client, /function tickLiveWait\(\)/);
	assert.match(client, /if it never sees the result/);
	assert.match(client, /A message also ends the wait\./);
	// A button ends only the wait; it shows while the run sits in one.
	assert.match(client, /stopWait\.textContent = "Stop waiting"/);
	assert.match(client, /vscode\.postMessage\(\{ type: "endWait" \}\)/);
	assert.match(client, /\{ waiting: true, title: record\.waitTitle \}/);
	// Each status it reports is shown on the live line (and the row) instead of
	// being held back in a buffer nothing ever read.
	assert.match(client, /if \(record\?\.waitHint !== undefined\) \{/);
	assert.match(
		client,
		/setRunningActivity\(\s*record\.waitSentence,\s*"running",/,
	);
	assert.match(client, /record\.waitDetail = text;/);
	assert.match(client, /running-indicator-detail/);
	assert.match(
		client,
		/event\.request\?\.tool !== "waitFor" \|\| !showLiveWait\(\)/,
	);
});

test("a note for the next step waits in the conversation; the queue keeps only what waits for the end", () => {
	// Split by delivery: next step (or still routing) in the transcript, the rest below.
	assert.match(
		client,
		/item\.delivery === "next_step" \|\| item\.delivery === "auto"/,
	);
	assert.match(client, /renderWaitingNotes\(waiting\)/);
	// A waiting note: interrupt now, edit in place; Change comes with its route line.
	assert.match(client, /type: "interruptSteering", messageId: item\.id/);
	assert.match(client, /editWaitingNote\(element, item\)/);
	// Once read it stays where it was, marked as read, not moved to the work log.
	assert.match(client, /element\.classList\.remove\("waiting-steer"\)/);
	assert.doesNotMatch(client, /addMessage\(text, "steer", \{/);
	// The queue: numbered, draggable, Steer now, and Combine into one.
	assert.match(client, /place\.textContent = String\(index \+ 1\)/);
	assert.match(
		client,
		/vscode\.postMessage\(\{ type: "moveQueued", messageId, position \}\)/,
	);
	assert.match(client, /rerouteFollowUp\(item\.id, "steer"\)/);
	assert.match(client, /function combineQueued\(items\)/);
	assert.match(client, /\.join\("\\n\\n"\)/);
});

test("the pencil on a queued message puts it, pictures included, in the main box", () => {
	const from = client.indexOf(
		"/** A queued message to change goes back into the main box",
	);
	const to = client.indexOf("function renderSteeringQueue");
	assert.ok(from > 0 && to > from);
	const posted = [];
	const prompt = {
		value: "",
		focus() {},
		setSelectionRange() {},
	};
	const context = {
		prompt,
		queuedUserMessages: new Map([["a", {}]]),
		durableSteeringQueue: [
			{
				id: "a",
				prompt: "reword me",
				images: [{ name: "s.png", mimeType: "image/png", dataBase64: "AAA" }],
			},
			{ id: "b", prompt: "later" },
		],
		renderSteeringQueue() {},
		autoGrowPrompt() {},
		saveState() {},
		vscode: { postMessage: (message) => posted.push(message) },
	};
	const api = runInNewContext(
		`${client.slice(from, to)}\n({ moveQueuedToComposer, editLastQueued })`,
		context,
	);
	const plain = (value) => JSON.parse(JSON.stringify(value));
	// The text and the picture move to the box and the message leaves the queue.
	assert.equal(api.moveQueuedToComposer(context.durableSteeringQueue[0]), true);
	assert.equal(prompt.value, "reword me");
	assert.deepEqual(plain(context.durableSteeringQueue.map((item) => item.id)), [
		"b",
	]);
	assert.deepEqual(
		plain(posted).map((message) => message.type),
		["removeQueued", "attachPastedImage"],
	);
	assert.equal(posted[1].dataBase64, "AAA");
	// What was already typed stays above it.
	prompt.value = "typed";
	api.moveQueuedToComposer(context.durableSteeringQueue[0]);
	assert.equal(prompt.value, "typed\n\nlater");
	// One still being sent cannot be taken back.
	assert.equal(
		api.moveQueuedToComposer({ id: "c", prompt: "x", sending: true }),
		false,
	);
	// No queued message to take back.
	assert.equal(api.editLastQueued(), false);
	// The inline editor and its Add image button are gone.
	assert.doesNotMatch(
		client,
		/steering-add-image|add\.textContent = "Add image"/,
	);
	assert.doesNotMatch(client, /queueEdit/);
});

test("combining queued messages keeps every picture, once each, in order", () => {
	const from = client.indexOf("/** The pictures of several messages, in order");
	const to = client.indexOf("/** Notes for the next step");
	assert.ok(from > 0 && to > from);
	const posted = [];
	// Messages the page sent and the host has not confirmed yet: the queue shows
	// any of them it no longer lists as "Sending…".
	const pendingText = (value) => ({ text: value, images: [] });
	const context = {
		queuedUserMessages: new Map([
			["a", pendingText("first")],
			["b", pendingText("second")],
			["c", pendingText("")],
		]),
		durableSteeringQueue: [
			{ id: "a", prompt: "first", images: [{ id: "1", dataBase64: "AAA" }] },
			{
				id: "b",
				prompt: "second",
				images: [
					{ id: "2", dataBase64: "BBB" },
					{ id: "3", dataBase64: "AAA" },
				],
			},
			{ id: "c", prompt: "", images: [{ id: "4", dataBase64: "CCC" }] },
		],
		renderSteeringQueue() {},
		vscode: { postMessage: (message) => posted.push(message) },
		document: { getElementById: () => ({}) },
	};
	const combineQueued = runInNewContext(
		`${client.slice(from, to)}\ncombineQueued`,
		context,
	);
	combineQueued(context.durableSteeringQueue);
	// The folded-in messages are forgotten, so they cannot come back as
	// "Sending…"; the first one keeps the combined text.
	assert.deepEqual([...context.queuedUserMessages.keys()], ["a"]);
	assert.equal(context.queuedUserMessages.get("a").text, "first\n\nsecond");
	// One message is left in the queue, holding everything.
	assert.equal(context.durableSteeringQueue.length, 1);
	assert.equal(context.durableSteeringQueue[0].id, "a");
	// Built in another context: compare plain data, not its array objects.
	const plain = (value) => JSON.parse(JSON.stringify(value));
	const edit = plain(posted.find((message) => message.type === "editQueued"));
	assert.equal(edit.messageId, "a");
	// A message of only pictures adds no empty paragraph to the words.
	assert.equal(edit.text, "first\n\nsecond");
	// The same picture twice is sent once; the order is the queue's.
	assert.deepEqual(
		edit.images.map((image) => image.id),
		["1", "2", "4"],
	);
	assert.deepEqual(
		plain(posted.filter((m) => m.type === "removeQueued")).map(
			(m) => m.messageId,
		),
		["b", "c"],
	);
	// Combining counts a message that is only pictures.
	assert.match(client, /item\.prompt \|\| item\.images\?\.length/);
});

test("a steered message says when it also went to a running sub-agent, or ended a wait", () => {
	assert.equal(
		followUpRouteLine({ route: "steer", forwardedTo: ["Review MR 3685"] }).text,
		"Sent to this run and the running sub-agent",
	);
	assert.equal(
		followUpRouteLine({
			route: "steer",
			forwardedTo: ["a", "b"],
			delivered: true,
		}).text,
		"Read by the agent and the running sub-agents",
	);
	assert.match(
		followUpRouteLine({ route: "steer", wokeWait: true }).text,
		/it stopped waiting to read this/,
	);
	// Unchanged: a plain steer still says it waits for the step.
	assert.match(
		followUpRouteLine({ route: "steer" }).text,
		/waits for the current step to finish/,
	);
});
