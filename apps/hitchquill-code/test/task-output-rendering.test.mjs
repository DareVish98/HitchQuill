import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const extensionSource = readFileSync(
	new URL("../extension/src/extension.ts", import.meta.url),
	"utf8",
);

class Element {
	constructor(tagName = "div") {
		this.tagName = tagName;
		this.children = [];
		this.dataset = {};
		this.textContent = "";
		this.innerHTML = "";
		this.className = "";
		this.open = false;
		this.hidden = false;
		this.disabled = false;
	}

	addEventListener() {}

	replaceChildren(...elements) {
		this.children = [...elements];
	}

	postMessage() {}

	scrollIntoView() {}

	append(...elements) {
		this.children.push(...elements);
	}

	remove() {
		this.removed = true;
	}

	/** Just enough for the page: the first descendant element of that tag. */
	querySelector(tag) {
		for (const child of this.children) {
			if (typeof child === "string") continue;
			if (child.tagName === tag) return child;
			const nested = child.querySelector?.(tag);
			if (nested) return nested;
		}
		return null;
	}
}

function taskOutputPage(initialEntries) {
	const inlineScript = extensionSource.match(
		/<script>\n([\s\S]*?)\n<\/script>/,
	)?.[1];
	assert.ok(inlineScript, "task output webview script exists");
	const script = inlineScript
		.replace(
			"const initialEntries = $" + "{initialEntries};",
			`const initialEntries = ${JSON.stringify(initialEntries)};`,
		)
		.replace(
			"const state = $" + "{meta};",
			`const state = ${JSON.stringify({ status: "running", live: true })};`,
		);
	const steps = new Element();
	const final = new Element();
	const elements = new Map([
		["steps", steps],
		["result", final],
	]);
	let onMessage;
	const posted = [];
	const scrollCalls = [];
	const window = {
		scrollY: 0,
		innerHeight: 100,
		addEventListener: (type, listener) => {
			if (type === "message") onMessage = listener;
		},
		scrollTo: (...args) => scrollCalls.push(args),
	};
	const document = {
		documentElement: { scrollHeight: 1000 },
		body: new Element("body"),
		getElementById: (id) => {
			if (!elements.has(id)) elements.set(id, new Element());
			return elements.get(id);
		},
		createElement: (tag) => new Element(tag),
	};
	runInNewContext(script, {
		document,
		window,
		Map,
		Date,
		Number,
		String,
		acquireVsCodeApi: () => ({
			postMessage: (message) => posted.push(message),
			getState: () => undefined,
			setState() {},
		}),
		setInterval: () => 0,
	});
	return {
		posted,
		steps,
		final,
		elements,
		window,
		scrollCalls,
		message: (data) => onMessage({ data }),
	};
}

test("sub-agent output groups tools, updates completed calls, and renders thinking as markdown", () => {
	const page = taskOutputPage([
		{
			kind: "tool-start",
			description: "run: git status",
			label: "Running git",
		},
		{
			kind: "tool-end",
			description: "run: git status",
			label: "Ran git",
			body: "$ git status\n\nclean",
		},
		{ kind: "tool-start", description: "run: rg foo", label: "Running rg" },
		{
			kind: "thinking",
			markdown: "<p><strong>Checking</strong> the result.</p>",
		},
	]);
	assert.equal(page.steps.children.length, 2);
	const [group, thinking] = page.steps.children;
	assert.equal(group.open, false, "tool groups start collapsed");
	assert.equal(group.children[1].children.length, 2);
	assert.equal(
		group.children[1].children[0].open,
		false,
		"tool calls start collapsed",
	);
	assert.equal(
		group.children[1].children[0].children[0].children[0].textContent,
		"Ran git",
	);
	assert.equal(
		group.children[1].children[0].children[1].textContent,
		"$ git status\n\nclean",
	);
	assert.equal(thinking.open, false, "thinking starts as one folded line");
	assert.equal(
		thinking.children[1].innerHTML,
		"<p><strong>Checking</strong> the result.</p>",
	);
	page.message({
		type: "appendSteps",
		entries: [
			{
				kind: "tool-end",
				description: "run: rg foo",
				label: "Ran rg",
				body: "match",
			},
			{
				kind: "tool-start",
				description: "run: git diff",
				label: "Running git",
			},
		],
	});
	assert.equal(
		group.children[1].children.length,
		2,
		"completion reuses the running card",
	);
	assert.equal(
		group.children[1].children[1].children[0].children[0].textContent,
		"Ran rg",
	);
	assert.equal(page.steps.children[2].children[1].children.length, 1);
});

test("the final result is expandable and starts open", () => {
	assert.match(
		extensionSource,
		/<section class="result"><div class="result-head"><h2>Result<\/h2>/,
	);
});

test("live output follows only when already near the bottom", () => {
	const page = taskOutputPage([]);
	page.message({
		type: "appendSteps",
		entries: [
			{ kind: "tool-start", description: "run: pwd", label: "Running pwd" },
		],
	});
	page.message({ type: "final", html: "<p>Done</p>" });
	assert.equal(
		page.scrollCalls.length,
		0,
		"reading earlier output is not interrupted",
	);
	page.window.scrollY = 900;
	page.message({
		type: "appendSteps",
		entries: [
			{
				kind: "tool-end",
				description: "run: pwd",
				label: "Ran pwd",
				body: "/repo",
			},
		],
	});
	assert.equal(page.scrollCalls.length, 1);
	assert.equal(page.final.innerHTML, "<p>Done</p>");
	assert.equal(page.elements.get("now").hidden, false);
});

test("the output page leads with status, stats and the result, with steps folded after", () => {
	for (const piece of [
		'id="pill"',
		'id="stat-steps"',
		'id="stat-tokens"',
		'id="copy"',
		'id="cancel"',
		'id="jump"',
		'id="task-block"',
		'id="steps-block"',
	])
		assert.ok(extensionSource.includes(piece), piece);
	// Result renders above the task and steps; steps fold once it exists.
	assert.ok(
		extensionSource.indexOf('<div id="result">') <
			extensionSource.indexOf('<details class="block" id="steps-block"'),
	);
	assert.match(extensionSource, /steps-block"\)\.open = false/);
	assert.match(extensionSource, /type: "meta"/);
});

test("a page that was rebuilt asks for every step again and replaces what it shows", () => {
	// Hiding the tab used to discard the page; showing it rebuilt it from the
	// HTML written when it opened, so the steps since then were missing.
	const opening = [
		{ kind: "thinking", markdown: "<p>first</p>" },
		{ kind: "tool-start", description: "run: ls", label: "Running ls" },
	];
	const page = taskOutputPage(opening);
	assert.equal(
		page.posted.filter((message) => message.type === "ready").length,
		1,
		"the page says when it has loaded",
	);
	const before = page.steps.children.length;
	// The host replays the whole history: more steps than the opening snapshot.
	const full = [
		...opening,
		{ kind: "tool-end", description: "run: ls", label: "Ran ls", body: "a" },
		{ kind: "thinking", markdown: "<p>second</p>" },
		{ kind: "tool-start", description: "run: rg x", label: "Running rg" },
		{ kind: "thinking", markdown: "<p>third</p>" },
	];
	page.message({ type: "replaceSteps", entries: full });
	const rendered = page.steps.children.length;
	assert.ok(rendered > before, "the missing steps are back");
	// Replaying again does not stack a second copy.
	page.message({ type: "replaceSteps", entries: full });
	assert.equal(page.steps.children.length, rendered);
	// And later steps still append after a replay.
	page.message({
		type: "appendSteps",
		entries: [{ kind: "thinking", markdown: "<p>fourth</p>" }],
	});
	assert.equal(page.steps.children.length, rendered + 1);
});

test("the output tab keeps its page while hidden and replays history to a rebuilt one", () => {
	assert.match(
		extensionSource,
		/hitchquill\.taskOutput[\s\S]*?\{ enableScripts: true, retainContextWhenHidden: true \}/,
	);
	// A reload asks for everything; a poll in flight when it did is dropped.
	assert.match(extensionSource, /message\.type === "ready"[\s\S]*?replay\?\./);
	assert.match(
		extensionSource,
		/fetchEntriesSince\(0\)[\s\S]*?type: "replaceSteps"/,
	);
	assert.match(extensionSource, /startedAt !== generation/);
});

test("folded step previews keep their letters: regex escapes survive the page template", () => {
	// The page script is a template literal in extension.ts, so a regex needs
	// a doubled backslash there. A single one turned `\s` into `s`, and the
	// preview ate every "s" ("desktop" showed as "de ktop"). Evaluate the
	// template the way the extension does, then run the page's own plain().
	const raw = extensionSource.match(/<script>\n([\s\S]*?)\n<\/script>/)?.[1];
	assert.ok(raw, "task output webview script exists");
	const cooked = runInNewContext(`\`${raw}\``, {
		initialEntries: "[]",
		meta: "{}",
	});
	assert.doesNotMatch(cooked, /replace\(\/s\+\//);
	const source = cooked.match(/function plain\(html\) \{[\s\S]*?\n\t\}/)?.[0];
	assert.ok(source, "plain() exists in the page script");
	const document = {
		createElement: () => {
			let html = "";
			return {
				set innerHTML(value) {
					html = value;
				},
				get textContent() {
					return html.replace(/<[^>]*>/g, "");
				},
			};
		},
	};
	const plain = runInNewContext(`(${source})`, { document, String });
	assert.equal(
		plain("<p>There's a desktop   app,\n screenshots   here</p>"),
		"There's a desktop app, screenshots here",
	);
});
