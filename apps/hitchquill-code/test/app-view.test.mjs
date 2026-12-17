import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";
import {
	collectLines,
	formatSnapshot,
	maskSecrets as maskPage,
} from "../extension/media/ui-snapshot.mjs";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

const core = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read("../extension/src/uiViewsCore.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports, require);
	return module.exports;
})();

// ----------------------------------------------------------- a tiny DOM

const text = (value) => ({ nodeType: 3, nodeValue: value });
function el(tagName, attrs = {}, ...children) {
	const { hidden, value, checked, type, labels, options, open, ...rest } =
		attrs;
	return {
		nodeType: 1,
		tagName: tagName.toUpperCase(),
		hidden,
		value,
		checked,
		type,
		labels,
		options,
		open,
		childNodes: children.map((child) =>
			typeof child === "string" ? text(child) : child,
		),
		getAttribute: (name) => (name in rest ? String(rest[name]) : null),
		hasAttribute: (name) => name in rest,
	};
}

// ------------------------------------------------------------- the walk

test("reads a page as a person sees it: headings, text, tables, buttons", () => {
	const page = el(
		"body",
		{},
		el("h1", {}, "Usage & Spend"),
		el("div", {}, el("h2", {}, "By workspace"), el("p", {}, "Cost this month")),
		el(
			"table",
			{},
			el("tr", {}, el("th", {}, "Workspace"), el("th", {}, "Cost")),
			el("tr", {}, el("td", {}, "hitchquill"), el("td", {}, "$12.40")),
			el("tr", {}, el("td", {}, "HitchQuilllean"), el("td", {}, "$0.00")),
		),
		el("button", {}, "Reload"),
	);
	const { lines, outline } = collectLines(page, { isHidden: () => false });
	assert.deepEqual(lines, [
		"Usage & Spend",
		"By workspace",
		"Cost this month",
		"Workspace | Cost",
		"hitchquill | $12.40",
		"HitchQuilllean | $0.00",
		"Reload",
	]);
	assert.deepEqual(outline, ["# Usage & Spend", "## By workspace"]);
});

test("leaves out what is hidden, private, a script, or a password", () => {
	const page = el(
		"body",
		{},
		el("p", {}, "visible"),
		el("p", { hidden: true }, "hidden one"),
		el("p", { "aria-hidden": "true" }, "icon label"),
		el("p", { "data-private": "" }, "private note"),
		el("script", {}, "const secret = 1"),
		el("style", {}, ".x{}"),
		el("input", { type: "password", value: "hunter2hunter2" }),
		el("div", { class: "later" }, "also visible"),
	);
	const { lines } = collectLines(page);
	assert.deepEqual(lines, ["visible", "also visible"]);
});

test("shows the values of form controls and a closed details only by its summary", () => {
	const select = el("select", {
		"aria-label": "Range",
		options: [
			{ selected: false, textContent: "Today" },
			{ selected: true, textContent: "This month" },
		],
	});
	const page = el(
		"body",
		{},
		el("input", {
			type: "text",
			"aria-label": "Search",
			value: "hitchquilllean",
		}),
		el("input", {
			type: "checkbox",
			"aria-label": "Show hidden",
			checked: true,
		}),
		el("input", {
			type: "checkbox",
			"aria-label": "Show others",
			checked: false,
		}),
		select,
		el("details", {}, el("summary", {}, "More"), el("p", {}, "folded away")),
		el(
			"details",
			{ open: true },
			el("summary", {}, "Open one"),
			el("p", {}, "shown"),
		),
	);
	const { lines } = collectLines(page, { isHidden: () => false });
	assert.deepEqual(lines, [
		"Search: hitchquilllean",
		"[x] Show hidden",
		"[ ] Show others",
		"Range: This month",
		"More",
		"Open one",
		"shown",
	]);
});

// ------------------------------------------------------------ formatting

test("a query returns the matching lines with a line of context, in order", () => {
	const lines = ["a", "b", "needle one", "c", "d", "e", "f", "needle two", "g"];
	const out = formatSnapshot(lines, { query: "NEEDLE" });
	assert.equal(out.matches, 2);
	assert.equal(
		out.text,
		["b", "needle one", "c", "…", "f", "needle two", "g"].join("\n"),
	);
});

test("pages through long text with offset and a character limit", () => {
	const lines = Array.from(
		{ length: 50 },
		(_, index) => `line ${index} ${"x".repeat(20)}`,
	);
	const first = formatSnapshot(lines, { maxChars: 200 });
	assert.equal(first.text.length, 200);
	assert.equal(first.from, 0);
	assert.equal(first.to, 200);
	assert.ok(first.total > 200);
	const next = formatSnapshot(lines, { maxChars: 200, offset: first.to });
	assert.equal(next.from, 200);
	assert.equal(next.to, 400);
	// The limit has a cap, and an empty page reads as empty.
	assert.equal(
		formatSnapshot(["word ".repeat(7_000)], { maxChars: 99_999 }).text.length,
		24_000,
	);
	assert.deepEqual(formatSnapshot([], {}), {
		text: "",
		total: 0,
		from: 0,
		to: 0,
	});
});

test("secrets are masked on the page and again in the app", () => {
	const samples = [
		"API_TOKEN=abcd1234efgh5678",
		"Authorization: Bearer abcdefghijklmnop1234",
		"https://user:hunter2@example.test/path",
		"aB3xY9".repeat(8),
		"deadbeef".repeat(5),
	];
	for (const sample of samples) {
		for (const mask of [maskPage, core.maskSecrets]) {
			const masked = mask(sample);
			assert.ok(masked.includes("***"), `${sample} -> ${masked}`);
			assert.ok(!masked.includes("hunter2"));
			assert.ok(!masked.includes("abcd1234efgh5678"));
		}
	}
	assert.equal(
		formatSnapshot(["token KEY=sk-live-aaaaaaaaaaaa"], {}).text,
		"token KEY=***",
	);
	// Ordinary words are left alone.
	assert.equal(maskPage("Cost this month: $12.40"), "Cost this month: $12.40");
});

// ------------------------------------------------------- the request logic

const view = (over = {}) => ({
	id: "library-1",
	kind: "library",
	title: "Library",
	visible: true,
	...over,
});

function host(views, extras = {}) {
	const calls = { opened: [], read: [] };
	return {
		calls,
		views: () => views,
		open: async (kind, tab) => {
			calls.opened.push([kind, tab]);
			if (extras.openFails) throw new Error("no such command");
		},
		snapshot: async (id, options) => {
			calls.read.push([id, options]);
			return "reply" in extras
				? extras.reply
				: {
						title: "Library",
						text: "rows",
						total: 4,
						from: 0,
						to: 4,
						outline: ["# Usage"],
					};
		},
	};
}

test("lists the views, marks chats unreadable, and says what can be opened", async () => {
	const out = await core.answerAppView(
		host([
			view(),
			view({ id: "chat-2", kind: "chat", title: "Audit", visible: false }),
		]),
		{ action: "list" },
	);
	assert.match(out, /library · "Library" · id library-1 · visible/);
	assert.match(out, /chat · "Audit" · id chat-2 · not showing/);
	assert.match(out, /Chat transcripts are listed but cannot be read here/);
	assert.match(out, /usage, library, review, cloud, home or settings/);
	assert.match(
		await core.answerAppView(host([]), { action: "list" }),
		/No HitchQuill views are open/,
	);
});

test("opens only what is on the fixed list, with a valid review tab", async () => {
	const h = host([]);
	for (const bad of [
		"terminal",
		"chat",
		"dialog",
		"canvas",
		"../x",
		"settings; rm",
		"",
	])
		assert.match(
			await core.answerAppView(h, { action: "open", view: bad }),
			/Cannot open/,
			bad,
		);
	assert.equal(h.calls.opened.length, 0);
	assert.match(
		await core.answerAppView(h, {
			action: "open",
			view: "review",
			tab: "secrets",
		}),
		/Unknown review tab/,
	);
	assert.equal(h.calls.opened.length, 0);
	await core.answerAppView(h, { action: "open", view: "usage" });
	await core.answerAppView(h, {
		action: "open",
		view: "review",
		tab: "made-for-you",
	});
	await core.answerAppView(h, { action: "open", view: "cloud" });
	await core.answerAppView(h, { action: "open", view: "Home" });
	assert.deepEqual(h.calls.opened, [
		["usage", undefined],
		["review", "made"],
		["cloud", "cloud"],
		["home", undefined],
	]);
	const failing = host([], { openFails: true });
	assert.match(
		await core.answerAppView(failing, { action: "open", view: "library" }),
		/Could not open library: no such command/,
	);
});

test("reading a chat is refused, and the page is never asked", async () => {
	const h = host([
		view({ id: "chat-9", kind: "chat", title: "Someone's chat" }),
	]);
	const out = await core.answerAppView(h, { action: "read", view: "chat" });
	assert.match(out, /transcript is not readable/);
	assert.match(
		await core.answerAppView(h, { action: "read", view: "chat-9" }),
		/transcript is not readable/,
	);
	assert.equal(h.calls.read.length, 0);
});

test("reads a view by id, kind or alias, and says what it is showing", async () => {
	const h = host([view()]);
	const byKind = await core.answerAppView(h, {
		action: "read",
		view: "library",
	});
	assert.match(byKind, /View: Library \(library, id library-1\)/);
	assert.match(byKind, /Showing everything \(4 characters\)/);
	assert.match(byKind, /Outline:\n {2}# Usage/);
	assert.match(byKind, /\n\nrows$/);
	const alias = await core.answerAppView(h, { action: "read", view: "usage" });
	assert.match(alias, /usage is shown in the library view\./);
	assert.match(
		await core.answerAppView(h, { action: "read", view: "library-1" }),
		/View: Library/,
	);
	// Limits are clamped before they reach the page.
	await core.answerAppView(h, {
		action: "read",
		view: "library",
		maxChars: 999_999,
		offset: -5,
	});
	assert.deepEqual(h.calls.read.at(-1)[1], { maxChars: 24_000, offset: 0 });
});

test("says so when a view is missing, slow, broken, long, or matched by a query", async () => {
	assert.match(
		await core.answerAppView(host([]), { action: "read", view: "library" }),
		/No view "library" is open, and none are\. Bring it up first/,
	);
	assert.match(
		await core.answerAppView(host([view()]), {
			action: "read",
			view: "canvas",
		}),
		/No open view matches "canvas"[\s\S]*library-1/,
	);
	assert.match(
		await core.answerAppView(host([view()], { reply: undefined }), {
			action: "read",
			view: "library",
		}),
		/did not answer: it may still be loading/,
	);
	assert.match(
		await core.answerAppView(host([view()], { reply: { error: "boom" } }), {
			action: "read",
			view: "library",
		}),
		/could not be read: boom/,
	);
	const long = await core.answerAppView(
		host([view()], {
			reply: { text: "abc", total: 900, from: 0, to: 3, outline: [] },
		}),
		{ action: "read", view: "library" },
	);
	assert.match(long, /Showing characters 0-3 of 900\. Read on with offset 3\./);
	const query = await core.answerAppView(
		host([view()], {
			reply: {
				text: "HitchQuilllean | $0",
				total: 15,
				from: 0,
				to: 15,
				matches: 1,
			},
		}),
		{ action: "read", view: "library", query: "hitchquilllean" },
	);
	assert.match(query, /Lines matching "hitchquilllean": 1/);
	assert.doesNotMatch(query, /Outline:/);
	const none = await core.answerAppView(
		host([view()], {
			reply: { text: "", total: 0, from: 0, to: 0, matches: 0 },
		}),
		{ action: "read", view: "library", query: "hitchquilllean" },
	);
	assert.match(none, /Lines matching "hitchquilllean": 0 \(none\)/);
});

test("masks secrets in what a page sends, and mentions other views of the same kind", async () => {
	const h = host([view(), view({ id: "library-2", visible: false })], {
		reply: {
			text: "login API_KEY=abcdef0123456789",
			total: 30,
			from: 0,
			to: 30,
		},
	});
	const out = await core.answerAppView(h, { action: "read", view: "library" });
	assert.ok(!out.includes("abcdef0123456789"));
	assert.match(out, /API_KEY=\*\*\*/);
	assert.match(out, /1 other library view: library-2/);
});

// -------------------------------------------------- wiring, so none is missed

const srcDir = new URL("../extension/src/", import.meta.url);
const mediaDir = new URL("../extension/media/", import.meta.url);

test("every file that creates or resolves a webview registers it for app_view", () => {
	// Files whose webviews are reached through another file's registration, or
	// that only register providers (their resolveWebview* is in a class that does).
	const exceptions = new Set(["extension.ts"]);
	const creators = [];
	for (const file of readdirSync(srcDir).filter((name) =>
		name.endsWith(".ts"),
	)) {
		const source = readFileSync(new URL(file, srcDir), "utf8");
		const creates =
			/\bcreateWebviewPanel\(/.test(source) ||
			/\bresolveWebviewView\(/.test(source) ||
			/\bresolveWebviewPanel\(/.test(source);
		if (!creates) continue;
		creators.push(file);
		if (exceptions.has(file)) continue;
		assert.match(
			source,
			/\b(trackPanel|trackView)\(/,
			`${file} creates a webview but does not register it with trackPanel/trackView (src/uiViews.ts)`,
		);
	}
	// extension.ts creates the sub-agent output page and must register it.
	const extension = readFileSync(new URL("extension.ts", srcDir), "utf8");
	assert.match(extension, /trackPanel\(panel, "task-output"\)/);
	assert.ok(creators.length >= 10, `found ${creators.length}`);
});

test("every page script answers the app's request to read it", () => {
	for (const page of [
		"home.js",
		"changes.js",
		"cloud-task.js",
		"jira-edit.js",
		"orchestration.js",
		"library.js",
		"launcher.js",
		"review.js",
		"chat.js",
		"workspace.js",
	]) {
		const source = readFileSync(new URL(page, mediaDir), "utf8");
		assert.match(source, /from "\.\/ui-snapshot\.mjs"/, page);
		assert.match(source, /installUiSnapshot\(vscode\);/, page);
	}
	// Classic scripts cannot import: they load the module by a relative address.
	for (const [page, rel] of [
		["dialog.js", "./ui-snapshot.mjs"],
		["canvas/view.js", "../ui-snapshot.mjs"],
	]) {
		const source = readFileSync(new URL(page, mediaDir), "utf8");
		assert.ok(source.includes(`new URL("${rel}", here)`), page);
		assert.match(source, /module\.installUiSnapshot\(vscode\)/, page);
	}
	// The sub-agent output page is inline HTML and answers the message itself.
	const extension = readFileSync(new URL("extension.ts", srcDir), "utf8");
	assert.match(extension, /data\.type !== "hitchquillUiSnapshot"/);
});

test("the app answers the agent's requests, and only navigates to the fixed list", () => {
	const glue = readFileSync(new URL("uiViews.ts", srcDir), "utf8");
	assert.match(glue, /event\.type !== "app_view_request"/);
	// open() issues only these commands.
	const commands = [...glue.matchAll(/executeCommand\(\s*"([^"]+)"/g)].map(
		(m) => m[1],
	);
	assert.deepEqual([...new Set(commands)].sort(), [
		"hitchquill.cloudTask.show",
		"hitchquill.openDashboard",
		"hitchquill.openLibrary",
		"hitchquill.openReview",
		"hitchquill.openSettings",
		"hitchquill.openUsage",
	]);
	// It never posts anything but a read request to a page.
	assert.match(glue, /type: "hitchquillUiSnapshot"/);
	assert.doesNotMatch(
		glue,
		/executeCommand\([^)]*(approve|decide|apply|reject)/i,
	);
	const extension = readFileSync(new URL("extension.ts", srcDir), "utf8");
	assert.match(extension, /answerAppViewRequests\(daemon\)/);
	assert.match(extension, /uiViews\.setOpeners\(/);
	// The chat's own handlers ignore the page's reply.
	assert.match(
		readFileSync(new URL("chat.ts", srcDir), "utf8"),
		/=== "hitchquillUiSnapshot"\) return;/,
	);
});

test("a chat-list change is forwarded to the sidebar and its answer is reported as is", async () => {
	const calls = [];
	const said = await core.answerChatList(
		async (command, ...args) => {
			calls.push([command, ...args]);
			return 'Pinned "Plan".';
		},
		{ op: "pin", chatId: "chat-1" },
	);
	assert.equal(said, 'Pinned "Plan".');
	assert.deepEqual(calls, [
		["sessionsViewPane.agentChatOp", "chat-1", "pin", undefined],
	]);
	await core.answerChatList(async (...args) => calls.push(args), {
		op: "move_to_folder",
		chatId: "chat-2",
		folder: "MR Reviews",
	});
	assert.deepEqual(calls.at(-1).slice(1), [
		"chat-2",
		"move_to_folder",
		"MR Reviews",
	]);
});

test("a chat-list change never claims success the sidebar did not give", async () => {
	assert.match(
		await core.answerChatList(async () => undefined, {
			op: "archive",
			chatId: "chat-1",
		}),
		/did not confirm/,
	);
	assert.match(
		await core.answerChatList(
			async () => {
				throw new Error("That chat is not in the chat list.");
			},
			{ op: "unarchive", chatId: "gone" },
		),
		/Could not unarchive: That chat is not in the chat list\./,
	);
});
