import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadExtensionModule } from "./module-harness.mjs";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

/** The editor, as far as opening a page touches it. The module keeps the
 * object it was loaded with, so the object is fixed and a test re-aims it. */
let current = {};
class StubEmitter {
	listeners = [];
	event = (listener) => {
		this.listeners.push(listener);
		return { dispose() {} };
	};
	fire(value) {
		for (const listener of this.listeners) listener(value);
	}
	dispose() {}
}

globalThis.__hitchquillModuleTestVscode = {
	EventEmitter: StubEmitter,
	Disposable: class {
		dispose() {}
	},
	Uri: {
		parse: (value) => ({ toString: () => value, value }),
		file: (path) => ({
			toString: () => `file://${encodeURI(path)}`,
			fsPath: path,
		}),
	},
	ViewColumn: { Beside: -2 },
	// The workspaceTrust proposal. Absent unless a test gives the editor one.
	get workspace() {
		const trust = current.trust;
		if (!trust) return undefined;
		return {
			isResourceTrusted: async (uri) => {
				trust.asked.push(`is:${uri.fsPath}`);
				return trust.trusted.some(
					(root) => uri.fsPath === root || uri.fsPath.startsWith(`${root}/`),
				);
			},
			requestResourceTrust: async (options) => {
				trust.asked.push(`ask:${options.uri.fsPath}`);
				trust.messages.push(options.message);
				if (trust.answer) trust.trusted.push(options.uri.fsPath);
				return trust.answer;
			},
		};
	},
	commands: {
		executeCommand: async (command, ...args) => {
			current.calls.commands.push([command, ...args]);
			if (current.failCommand) throw new Error("no such command");
			if (current.failIntegrated && command === "workbench.action.browser.open")
				throw new Error("the integrated browser failed");
		},
		getCommands: async () => {
			if (current.noCommandList) throw new Error("not available");
			return current.integrated ? ["workbench.action.browser.open"] : [];
		},
	},
	env: {
		openExternal: async (uri) => {
			current.calls.external.push(uri.value);
		},
	},
	window: {
		showInputBox: async (options) => {
			current.calls.inputs.push(options);
			return current.typed;
		},
	},
};

function editor({
	typed,
	failCommand = false,
	integrated = false,
	failIntegrated = false,
	trust,
} = {}) {
	const calls = { commands: [], external: [], inputs: [] };
	const store = new Map();
	current = { calls, typed, failCommand, integrated, failIntegrated, trust };
	const state = {
		get: (key) => store.get(key),
		update: async (key, value) => {
			store.set(key, value);
		},
	};
	return { calls, state, store };
}

const browser = await loadExtensionModule("browserOpen");

test("a typed address becomes a web page, or nothing", () => {
	const normalize = browser.normalizeBrowserUrl;
	assert.equal(normalize("localhost:3000"), "http://localhost:3000/");
	assert.equal(normalize("127.0.0.1:8080/app"), "http://127.0.0.1:8080/app");
	assert.equal(normalize("example.com/docs"), "https://example.com/docs");
	assert.equal(normalize("https://example.com"), "https://example.com/");
	// Where a server listens is not where a browser goes.
	assert.equal(normalize("http://0.0.0.0:5173"), "http://localhost:5173/");
	assert.equal(
		normalize("  http://localhost:3000  "),
		"http://localhost:3000/",
	);
	for (const bad of [
		"",
		"   ",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"ftp://x.test",
		"http://",
	])
		assert.equal(normalize(bad), undefined, bad);
});

test("what counts as a link to this computer", () => {
	for (const url of [
		"http://localhost:3000",
		"http://127.0.0.1/x",
		"https://localhost",
		"http://[::1]:8000/",
	])
		assert.equal(browser.isLocalUrl(url), true, url);
	for (const url of [
		"https://example.com",
		"http://localhost.evil.test",
		"file:///x",
		"not a url",
	])
		assert.equal(browser.isLocalUrl(url), false, url);
});

test("opening a page uses the Simple Browser beside the chat, and falls back to the system browser", async () => {
	let vs = editor();
	await browser.openInHitchQuillBrowser("localhost:5173");
	assert.deepEqual(vs.calls.commands[0].slice(0, 1), [
		"simpleBrowser.api.open",
	]);
	assert.equal(vs.calls.commands[0][1].value, "http://localhost:5173/");
	assert.deepEqual(vs.calls.commands[0][2], {
		viewColumn: -2,
		preserveFocus: false,
	});
	assert.deepEqual(vs.calls.external, []);

	vs = editor({ failCommand: true });
	await browser.openInHitchQuillBrowser("http://localhost:5173");
	assert.deepEqual(vs.calls.external, ["http://localhost:5173/"]);

	await assert.rejects(() =>
		browser.openInHitchQuillBrowser("file:///etc/passwd"),
	);
});

test("with the integrated browser, a page opens in a real browser tab beside the chat", async () => {
	const vs = editor({ integrated: true });
	await browser.openInHitchQuillBrowser("localhost:5173");
	assert.deepEqual(vs.calls.commands, [
		[
			"workbench.action.browser.open",
			{ url: "http://localhost:5173/", openToSide: true },
		],
	]);
	assert.deepEqual(vs.calls.external, []);
	// If the integrated browser fails, the Simple Browser stands in.
	const broken = editor({ integrated: true, failIntegrated: true });
	await browser.openInHitchQuillBrowser("localhost:5173");
	assert.equal(broken.calls.commands.at(-1)[0], "simpleBrowser.api.open");
});

test("Open browser with no address opens the browser blank, and asks nothing", async () => {
	const vs = editor({ integrated: true });
	await browser.openBrowserCommand();
	assert.deepEqual(vs.calls.commands, [
		["workbench.action.browser.open", { openToSide: true }],
	]);
	assert.equal(vs.calls.inputs.length, 0);
	// An editor without it falls back to the Simple Browser, which asks itself.
	const plain = editor();
	await browser.openBrowserCommand();
	assert.deepEqual(plain.calls.commands, [["simpleBrowser.show"]]);
	// Something that is not a web address is not opened as one.
	const odd = editor({ integrated: true });
	await browser.openBrowserCommand("javascript:alert(1)");
	assert.deepEqual(odd.calls.commands, [
		["workbench.action.browser.open", { openToSide: true }],
	]);
});

test("Open browser given an address (from a chat's button) opens it", async () => {
	const vs = editor({ integrated: true });
	await browser.openBrowserCommand("http://localhost:5173/");
	assert.equal(vs.calls.commands.length, 1);
	assert.equal(vs.calls.commands[0][1].url, "http://localhost:5173/");
	assert.equal(vs.calls.inputs.length, 0);
});

test("a command that cannot list the editor's commands is treated as having no integrated browser", async () => {
	current = {
		...(editor().calls && {}),
		calls: { commands: [], external: [], inputs: [] },
		noCommandList: true,
	};
	assert.equal(await browser.integratedBrowserAvailable(), false);
});

test("pages, PDFs and pictures a chat makes open in the browser, and reload in the same tab", async () => {
	const vs = editor({ integrated: true });
	assert.equal(
		await browser.openFileInHitchQuillBrowser("/work/app/report.html"),
		true,
	);
	assert.deepEqual(vs.calls.commands[0], [
		"workbench.action.browser.open",
		{
			url: "file:///work/app/report.html",
			openToSide: true,
			reuseUrlFilter: "file:///work/app/report.html",
		},
	]);
	for (const name of [
		"a.pdf",
		"b.PNG",
		"c.jpeg",
		"d.svg",
		"e.webp",
		"f.htm",
		"g.gif",
	])
		assert.equal(
			await browser.openFileInHitchQuillBrowser(`/x/${name}`),
			true,
			name,
		);
	// A name a pattern would misread is opened, but never asked to reuse a tab.
	const odd = editor({ integrated: true });
	await browser.openFileInHitchQuillBrowser("/work/[draft]/page.html");
	assert.equal("reuseUrlFilter" in odd.calls.commands[0][1], false);
});

test("files a browser cannot show, and an editor with no browser, are left to the caller", async () => {
	const vs = editor({ integrated: true });
	for (const name of [
		"deck.pptx",
		"sheet.xlsx",
		"notes.docx",
		"clip.mp4",
		"data.zip",
		"x.txt",
	])
		assert.equal(
			await browser.openFileInHitchQuillBrowser(`/x/${name}`),
			false,
			name,
		);
	assert.deepEqual(vs.calls.commands, []);
	editor();
	assert.equal(await browser.openFileInHitchQuillBrowser("/x/a.html"), false);
	// A failing browser does not lose the file: the caller opens it as before.
	editor({ integrated: true, failIntegrated: true });
	assert.equal(await browser.openFileInHitchQuillBrowser("/x/a.html"), false);
});

test("a made file opens in the browser when a browser can show it, and as it did before when not", async () => {
	const files = await loadExtensionModule("openFile");
	const vs = editor({ integrated: true });
	await files.openFileForUser("/work/app/report.pdf");
	assert.equal(vs.calls.commands[0][0], "workbench.action.browser.open");
	assert.deepEqual(vs.calls.external, [], "not handed to the system's app");
	// Word documents stay with the system's app.
	await files.openFileForUser("/work/app/notes.docx");
	assert.equal(vs.calls.external.length, 1);
});

test("HTML and TSX canvases open in the browser, as a page that reloads in one tab", async () => {
	const canvas = read("../extension/src/canvas.ts");
	const at = canvas.indexOf("async open(path: string, repoRoot?: string)");
	const body = canvas.slice(at, canvas.indexOf("createWebviewPanel", at));
	// An HTML or SVG canvas is the page itself.
	assert.match(body, /\(html\?\|svg\)/);
	assert.match(body, /openFileInHitchQuillBrowser\(absolute\)/);
	// A TSX canvas becomes the self-contained page publishing makes, then opens.
	assert.match(body, /\.tsx\?\$/);
	assert.match(body, /exportCanvasHtml\(/);
	assert.match(body, /openFileInHitchQuillBrowser\(page\)/);
	// A page that cannot be made falls through to the canvas view.
	assert.match(body, /catch \{[\s\S]{0,120}show the canvas as before/);
	assert.ok(
		canvas.indexOf("openFileInHitchQuillBrowser(page)") <
			canvas.indexOf("createWebviewPanel", at),
		"tried before the canvas view is made",
	);
	assert.match(canvas, /import \{ exportCanvasHtml \} from "\.\/canvasExport"/);
});

test("a server's address in a command's output becomes a button, and localhost links open in HitchQuill", async () => {
	const ui = await import("../extension/media/chat-ui.mjs");
	assert.equal(
		ui.localServerUrl("  ➜  Local:   http://localhost:5173/\n"),
		"http://localhost:5173/",
	);
	assert.equal(
		ui.localServerUrl("Serving on http://0.0.0.0:8000."),
		"http://localhost:8000",
	);
	assert.equal(ui.localServerUrl("Listening on 0.0.0.0:8000"), undefined);
	assert.equal(ui.localServerUrl("see https://example.com"), undefined);
	// Source or docs that mention an address without a port started nothing.
	assert.equal(
		ui.localServerUrl(
			"const uri = `http://127.0.0.1:${address.port}/callback`;",
		),
		undefined,
	);
	assert.equal(ui.localServerUrl("open http://localhost/"), undefined);
	// A test, lint or build run, alone or inside `sh -c`, never offers one.
	for (const line of [
		"pnpm test",
		"node --test test/a.test.mjs",
		'sh -c "cd /x/y && pnpm vitest run 2>&1 | tail -20"',
		'sh -c "cd /x && pnpm --filter a build; pgrep -fl gate | head"',
		"sh -c 'tail -25 /tmp/gate.log; pgrep -fl gate'",
	])
		assert.equal(ui.commandMayStartServer(line), false, line);
	for (const line of [
		"npm run dev",
		"PORT=3000 node server.js",
		'sh -c "cd app && npm run dev"',
		"nohup python3 -m http.server 8000 &",
	])
		assert.equal(ui.commandMayStartServer(line), true, line);
	// Commands that only read or fetch never offer a server card.
	for (const line of [
		"git show FETCH_HEAD:apps/x.ts",
		"/usr/bin/grep -rn localhost src",
		"curl -i http://localhost:3000",
	])
		assert.equal(ui.isInspectionCommand(line), true, line);
	for (const line of [
		"npm run dev",
		"node server.js",
		"python3 -m http.server",
		"",
	])
		assert.equal(ui.isInspectionCommand(line), false, line);
	assert.match(
		read("../extension/media/chat.js"),
		/!commandMayStartServer\(record\.commandLine\)\) return;/,
	);
	const js = read("../extension/media/chat.js");
	assert.match(js, /offerBrowser\(record, event\.data\)/);
	assert.match(js, /type: "openBrowser", url/);
	const chat = read("../extension/src/chat.ts");
	assert.match(chat, /isLocalUrl\(uri\.toString\(\)\)/);
	assert.match(chat, /message\.type === "openBrowser"/);
	const manifest = JSON.parse(read("../extension/package.json"));
	assert.ok(
		manifest.contributes.commands.some(
			(c) => c.command === "hitchquill.openBrowser",
		),
	);
	assert.equal(
		manifest.contributes.configuration.properties[
			"hitchquill.browser.openLocalLinks"
		].default,
		"hitchquill",
	);
});

test("the address a command's output names, ready to visit", () => {
	assert.equal(
		browser.localServerUrlIn("  ➜  Local:   http://localhost:5173/\n"),
		"http://localhost:5173/",
	);
	assert.equal(
		browser.localServerUrlIn("Serving on http://0.0.0.0:8000."),
		"http://localhost:8000/",
	);
	assert.equal(
		browser.localServerUrlIn("Listening on 0.0.0.0:8000"),
		undefined,
	);
	assert.equal(
		browser.localServerUrlIn("docs at https://example.com"),
		undefined,
	);
	assert.equal(
		browser.localServerUrlIn("`http://127.0.0.1:${address.port}/callback`"),
		undefined,
	);
});

test("the Review panel has a Browser tab with one button, quick links and the servers this chat started", async () => {
	const review = await loadExtensionModule("review");
	// A server's or a quick link's button reaches the host with its address.
	assert.deepEqual(
		review.parseReviewAction({ type: "openBrowser", url: "localhost:3000" }),
		{ type: "openBrowser", url: "localhost:3000" },
	);
	// The Open browser button sends none: the browser opens blank.
	assert.deepEqual(review.parseReviewAction({ type: "openBrowser" }), {
		type: "openBrowser",
	});
	assert.deepEqual(review.parseReviewAction({ type: "openBrowser", url: 5 }), {
		type: "openBrowser",
	});
	const page = read("../extension/media/review.js");
	assert.match(page, /\["browser", "Browser"\]/);
	assert.match(
		page,
		/tab === "browser"\) panel\.append\(browserPanel\(snapshot\)\)/,
	);
	assert.match(page, /act\(\{ type: "openBrowser", url: server\.url \}\)/);
	assert.match(page, /"Open browser"/);
	assert.match(page, /act\(\{ type: "openBrowser" \}\)/);
	assert.match(page, /Google Maps/);
	// The address box is gone: addresses are typed in the browser itself.
	assert.doesNotMatch(
		page,
		/rv-browser-address|localhost:3000 or a web address/,
	);
	assert.match(page, /rv-browser-status/);
	assert.match(page, /server\.running === true/);
	const chat = read("../extension/src/chat.ts");
	assert.match(chat, /this\.noteLocalServer\(event\.requestId, event\.data\)/);
	assert.match(chat, /servers: \[\.\.\.this\.reviewServers\.values\(\)\]/);
	const multi = read("../extension/src/multiChat.ts");
	assert.match(
		multi,
		/case "openBrowser":[\s\S]{0,240}"hitchquill\.openBrowser",\s*action\.url/,
	);
});

test("a server a command starts gets a card with its page's own title and an Open button", async () => {
	const { createServer } = await import("node:http");
	const server = createServer((request, response) => {
		response.setHeader("content-type", "text/html");
		if (request.url === "/plain") {
			response.setHeader("content-type", "text/plain");
			response.end("<title>not html</title>");
		} else if (request.url === "/none") response.end("<h1>no title</h1>");
		else
			response.end(
				"<!doctype html><title>  Dashboard &amp; \n reports </title><h1>x</h1>",
			);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		assert.equal(
			await browser.localPageTitle(`${base}/`),
			"Dashboard & reports",
		);
		assert.equal(await browser.localPageTitle(`${base}/none`), undefined);
		assert.equal(await browser.localPageTitle(`${base}/plain`), undefined);
	} finally {
		server.close();
	}
	// Only an address on this computer is ever asked.
	assert.equal(await browser.localPageTitle("https://example.com/"), undefined);

	const js = read("../extension/media/chat.js");
	const host = read("../extension/src/chat.ts");
	// The card is made once per address, in the turn's footer, and opens the address.
	const at = js.indexOf("function offerBrowser(");
	const card = js.slice(at, js.indexOf("function finishStep("));
	assert.match(card, /stepKind !== "command"/);
	assert.match(card, /turn\?\.footer/);
	assert.match(card, /localServerKey\(card\.dataset\.serverUrl\) === key/);
	// Nothing is shown until the host finds something listening there.
	assert.match(card, /type: "serverProbe", url/);
	assert.match(card, /if \(!up \|\| !pending\) return;/);
	assert.match(card, /type: "serverTitle", url/);
	assert.match(card, /className = "server-card"/);
	assert.match(card, /textContent = "Open"/);
	assert.match(card, /type: "openBrowser", url/);
	// The page's own title replaces the placeholder when the host answers.
	assert.match(
		js,
		/data\.type === "serverTitle"[\s\S]{0,400}title\.textContent = data\.title/,
	);
	assert.match(
		host,
		/message\.type === "serverTitle"[\s\S]{0,300}localPageTitle\(message\.url\)/,
	);
	// The old button on the step's row is gone.
	assert.doesNotMatch(js, /step-browser/);
});

test("the chat's server card also treats one server as one, however it was named", async () => {
	const ui = await import("../extension/media/chat-ui.mjs");
	assert.equal(
		ui.localServerUrl("Local: http://localhost:5173//"),
		"http://localhost:5173/",
	);
	assert.equal(
		ui.localServerKey("http://localhost:5173/"),
		ui.localServerKey("http://127.0.0.1:5173/other"),
	);
	assert.notEqual(
		ui.localServerKey("http://localhost:5173/"),
		ui.localServerKey("http://localhost:8765/"),
	);
});

test("one server is one entry, whatever address it was named by", () => {
	assert.equal(
		browser.localServerUrlIn("Local: http://localhost:5173//"),
		"http://localhost:5173/",
	);
	const key = browser.serverKey;
	assert.equal(key("http://localhost:5173/"), "5173");
	assert.equal(key("http://127.0.0.1:5173/other"), "5173");
	assert.equal(key("http://localhost:8765/.tmp-harness/index.html"), "8765");
	assert.equal(key("http://localhost/"), "80");
	assert.equal(key("https://example.com:5173/"), undefined);
});

test("only a command that could start a server lists one, and the list says if it is up", async () => {
	assert.equal(
		browser.isInspectionCommand("curl -s http://localhost:8765/"),
		true,
	);
	assert.equal(
		browser.isInspectionCommand("/usr/bin/grep -rn localhost src"),
		true,
	);
	assert.equal(browser.isInspectionCommand("npm run dev"), false);
	assert.equal(
		browser.isInspectionCommand("python3 -m http.server 8765"),
		false,
	);
	const chat = read("../extension/src/chat.ts");
	const note = chat.slice(
		chat.indexOf("private noteLocalServer("),
		chat.indexOf("private async checkServers("),
	);
	// A result with no command of its own (a browser step, an artifact, a file
	// read) is not a server this chat started.
	assert.match(note, /!command \|\| !commandMayStartServer\(command\)/);
	assert.match(note, /serverKey\(url\)/);
	assert.match(chat, /probeLocalServer\(server\.url\)/);
	assert.match(chat, /running\?: boolean/);

	const { createServer } = await import("node:http");
	const server = createServer((_request, response) => response.end("ok"));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${server.address().port}/`;
	try {
		assert.equal(await browser.probeLocalServer(url), true);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
	assert.equal(await browser.probeLocalServer(url), false);
	// Only this computer is ever probed.
	assert.equal(
		await browser.probeLocalServer("https://example.com:443/"),
		false,
	);
});

test("a server's card and its Browser tab row can be removed, by button or right-click", async () => {
	const review = await loadExtensionModule("review");
	assert.deepEqual(
		review.parseReviewAction({
			type: "removeServer",
			url: "http://localhost:5173/",
		}),
		{ type: "removeServer", url: "http://localhost:5173/" },
	);
	assert.equal(review.parseReviewAction({ type: "removeServer" }), undefined);
	assert.equal(
		review.parseReviewAction({ type: "removeServer", url: 5 }),
		undefined,
	);

	const chat = read("../extension/src/chat.ts");
	assert.match(
		chat,
		/removeServer\(url: string\): void \{\s+if \(this\.reviewServers\.delete\(serverKey\(url\) \?\? url\)\)/,
	);
	assert.match(chat, /message\.type === "removeServer"/);
	assert.match(
		read("../extension/src/multiChat.ts"),
		/case "removeServer":\s+return controller\.removeServer\(action\.url\)/,
	);

	const js = read("../extension/media/chat.js");
	const card = js.slice(
		js.indexOf("function serverCard("),
		js.indexOf("function finishStep("),
	);
	assert.match(card, /addEventListener\("contextmenu"/);
	assert.match(card, /type: "removeServer", url/);
	const tab = read("../extension/media/review.js");
	assert.match(tab, /addEventListener\("contextmenu"/);
	assert.match(tab, /act\(\{ type: "removeServer", url: server\.url \}\)/);

	// The menu itself: it opens at the pointer, runs a choice, and closes.
	const { showContextMenu, closeContextMenu } = await import(
		"../extension/media/context-menu.mjs"
	);
	const made = [];
	const makeNode = (tag) => {
		const node = {
			tag,
			children: [],
			style: {},
			listeners: {},
			attrs: {},
			setAttribute(name, value) {
				this.attrs[name] = value;
			},
			addEventListener(type, fn) {
				this.listeners[type] = fn;
			},
			append(...nodes) {
				this.children.push(...nodes);
			},
			remove() {
				made.splice(made.indexOf(this), 1);
			},
			contains(other) {
				return other === this || this.children.includes(other);
			},
			querySelector() {
				return this.children[0];
			},
			focus() {},
			offsetWidth: 100,
			offsetHeight: 60,
		};
		return node;
	};
	const doc = {
		defaultView: {
			innerWidth: 300,
			innerHeight: 200,
			addEventListener() {},
			removeEventListener() {},
		},
		body: {
			append(node) {
				made.push(node);
			},
		},
		createElement: makeNode,
		querySelectorAll: () => [...made],
		addEventListener() {},
		removeEventListener() {},
	};
	const ran = [];
	let prevented = false;
	showContextMenu(
		{ preventDefault: () => (prevented = true), clientX: 290, clientY: 190 },
		[{ label: "Remove", run: () => ran.push("remove") }],
		doc,
	);
	assert.equal(prevented, true);
	assert.equal(made.length, 1);
	// Kept on screen: opened near the corner, it is pulled back inside.
	assert.equal(made[0].style.left, "196px");
	assert.equal(made[0].style.top, "136px");
	made[0].children[0].listeners.click();
	assert.deepEqual(ran, ["remove"]);
	assert.equal(made.length, 0);
	showContextMenu({ preventDefault() {}, clientX: 1, clientY: 1 }, [], doc);
	closeContextMenu(doc);
	assert.equal(made.length, 0);
});

test("a local server gets the Open card only when it serves a page, not an API", async () => {
	const browser = await loadExtensionModule("browserOpen");
	const chat = read("../extension/src/chat.ts");
	assert.match(
		chat,
		/\(await probeLocalServer\(message\.url\)\) &&\s*\(await servesWebPage\(message\.url\)\)/,
	);
	const { createServer } = await import("node:http");
	const answers = {
		// A dev server (vite, next, a static site).
		"/page": (response) => {
			response.setHeader("content-type", "text/html; charset=utf-8");
			response.end("<!doctype html><title>App</title>");
		},
		// A web app sending you to its login.
		"/redirect": (response) => {
			response.statusCode = 302;
			response.setHeader("location", "/login");
			response.end();
		},
		// The live chat's NOVA: an ASP.NET API with nothing at its root.
		"/api-root": (response) => {
			response.statusCode = 404;
			response.end();
		},
		"/json": (response) => {
			response.setHeader("content-type", "application/json");
			response.end('{"status":"ok"}');
		},
	};
	const server = createServer((request, response) =>
		answers[request.url](response),
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		assert.equal(await browser.servesWebPage(`${base}/page`), true);
		assert.equal(await browser.servesWebPage(`${base}/redirect`), true);
		assert.equal(await browser.servesWebPage(`${base}/api-root`), false);
		assert.equal(await browser.servesWebPage(`${base}/json`), false);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
	// Only this computer is ever asked.
	assert.equal(await browser.servesWebPage("https://example.com/"), false);
});
