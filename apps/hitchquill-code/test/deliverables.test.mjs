import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const compile = (name) => {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(
			readFileSync(
				new URL(`../extension/src/${name}.ts`, import.meta.url),
				"utf8",
			),
			{
				loader: "ts",
				format: "cjs",
				target: "node20",
			},
		).code,
	)(require, module, module.exports);
	return module.exports;
};
const d = compile("deliverables");

test("decks, documents, spreadsheets, canvases and pages count; source code does not", () => {
	assert.equal(d.kindOfPath("/x/Q3 review.pptx"), "presentation");
	assert.equal(d.kindOfPath("report.DOCX"), "document");
	assert.equal(d.kindOfPath("budget.xlsx"), "spreadsheet");
	assert.equal(d.kindOfPath("spend.canvas.tsx"), "canvas");
	assert.equal(d.kindOfPath("brief.pdf"), "pdf");
	assert.equal(d.kindOfPath("src/app.ts"), undefined);
	assert.equal(d.kindOfPath("package.json"), undefined);
	assert.equal(d.titleOfPath("/a/q3_results-deck.pptx"), "Q3 results deck");
	assert.equal(
		d.titleOfPath("spend-by-channel.canvas.tsx"),
		"Spend by channel",
	);
});

test("one row per file, newest first, and a created file stays created when touched again", () => {
	const list = new d.DeliverableList();
	list.addFile("/a/deck.pptx", "created", 1000);
	list.addFile("/a/notes.md", "created", 2000);
	list.addFile("/a/deck.pptx", "updated", 3000);
	assert.equal(list.size, 2);
	const [first, second] = list.list();
	assert.equal(first.id, "file:/a/deck.pptx");
	assert.equal(first.action, "created");
	assert.equal(second.title, "Notes");
	assert.equal(list.addFile("/a/main.ts", "created"), undefined);
});

test("a published page is one row per link and opens by URL", () => {
	const list = new d.DeliverableList();
	list.addPage(
		"https://x.example/artifact/1",
		"Client dashboard",
		"created",
		"/a/dash.html",
	);
	list.addPage("https://x.example/artifact/1", "Client dashboard", "updated");
	assert.equal(list.size, 1);
	assert.equal(list.list()[0].kind, "page");
	assert.equal(list.list()[0].url, "https://x.example/artifact/1");
});

test("the list is bounded", () => {
	const list = new d.DeliverableList(3);
	for (let i = 0; i < 6; i++) list.addFile(`/a/f${i}.docx`, "created", i);
	assert.equal(list.size, 3);
	assert.deepEqual(
		list.list().map((x) => x.title),
		["F5", "F4", "F3"],
	);
});

test("a scan of the chat folder finds what a command made, and skips code and hidden folders", () => {
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-deliv-"));
	try {
		mkdirSync(join(dir, "out"));
		mkdirSync(join(dir, "node_modules"));
		mkdirSync(join(dir, ".hitchquill"));
		writeFileSync(join(dir, "deck.pptx"), "x");
		writeFileSync(join(dir, "out", "numbers.xlsx"), "x");
		writeFileSync(join(dir, "make_deck.py"), "print(1)");
		writeFileSync(join(dir, "node_modules", "ignored.docx"), "x");
		writeFileSync(join(dir, ".hitchquill", "hidden.docx"), "x");
		const old = new Date(Date.now() - 3 * 86_400_000);
		utimesSync(join(dir, "out", "numbers.xlsx"), old, old);
		const found = d.scanForDeliverables(dir, {
			startedAt: Date.now() - 60_000,
		});
		assert.deepEqual(found.map((f) => f.path.replace(dir, "")).sort(), [
			"/deck.pptx",
			"/out/numbers.xlsx",
		]);
		assert.equal(
			found.find((f) => f.path.endsWith("deck.pptx")).action,
			"created",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a page a script builds from a variable is found by what changed, not by the command text", () => {
	// A dashboard assembled by `python3 -c "…"`: the folder is held in a variable
	// and the file name added to it, so the command text names no path that can
	// be searched for, and the chat showed no card for the page it made.
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-script-page-"));
	try {
		mkdirSync(join(dir, "artifacts", ".overview-parts"), { recursive: true });
		writeFileSync(join(dir, "artifacts", "old-page.html"), "<p>old</p>");
		const longAgo = new Date(Date.now() - 3 * 86_400_000);
		utimesSync(join(dir, "artifacts", "old-page.html"), longAgo, longAgo);
		const since = Date.now() - 2000;
		// The run the person's chat made: parts written, then a script joins them.
		writeFileSync(
			join(dir, "artifacts", ".overview-parts", "body.html"),
			"<p>part</p>",
		);
		const folder = `${join(dir, "artifacts")}/`;
		const code = `d=${JSON.stringify(folder)}\nopen(d+'hitchquill-overview.html','w').write('<h1>overview</h1>')`;
		execFileSync("python3", ["-c", code]);
		const command = `python3 -c ${JSON.stringify(code)}`;

		// The command text alone does not lead to the file (the old way).
		const named = d.deliverablePathsInCommand(command, dir, homedir());
		assert.equal(d.filesWrittenSince(named, since).length, 0);

		// What changed since the first command does: the new page, not the old
		// one and not the working part in the hidden folder.
		const found = d.scanForDeliverables(dir, {
			startedAt: since,
			modifiedSince: since,
			maxDepth: 3,
		});
		assert.deepEqual(
			found.map((file) => file.path.replace(dir, "")),
			["/artifacts/hitchquill-overview.html"],
		);
		assert.equal(found[0].action, "created");
		// (The temp folder this test runs in is scratch space, so the rule is checked
		// on a path like the one in the report.)
		assert.equal(
			d.isNotMadeForPerson(
				"/Users/someone/work/artifacts/hitchquill-overview.html",
				"created",
			),
			false,
		);

		// Without the filter a folder scan still lists everything, as a chat's own
		// folder needs.
		const all = d.scanForDeliverables(dir, { startedAt: since, maxDepth: 3 });
		assert.equal(all.length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a turn that ran commands looks for the pages they wrote, and shows a card for each", () => {
	const chat = readFileSync(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(chat, /this\.commandsRanSince \?\?= Date\.now\(\) - 2000/);
	assert.match(
		chat,
		/this\.noteFilesScriptsMade\(\);\s*void this\.scanChatFolder\(\)\.then\(\(\) => this\.showCardsForWhatWasMade\(\)\)/,
	);
	const scan = chat.slice(
		chat.indexOf("private noteFilesScriptsMade()"),
		chat.indexOf("private noteFilesCommandsWrote()"),
	);
	assert.match(scan, /pagesScriptsMade\(root, since,/);
	const helper = readFileSync(
		new URL("../extension/src/deliverables.ts", import.meta.url),
		"utf8",
	);
	assert.match(helper, /modifiedSince: since/);
	assert.match(helper, /\.html\?\$/);
	assert.match(scan, /isNotMadeForPerson\(file\.path, file\.action\)/);
	assert.match(scan, /this\.rememberForCard\(item\)/);
	// Reset each turn, so the next turn looks only at its own changes.
	assert.match(scan, /this\.commandsRanSince = undefined/);
});

test("the chat feeds the tab from events, writes and its own folder, and the panel shows it", () => {
	const chat = readFileSync(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		chat,
		/event\.type === "canvas" \|\|\s*event\.type === "artifact" \|\|\s*event\.type === "image"/,
	);
	assert.match(chat, /void this\.scanChatFolder\(\)/);
	assert.match(chat, /deliverables: this\.madeForYou\(\)/);
	// The first deliverable opens the panel for a business user.
	assert.match(chat, /hitchquill\.showMadeForYou/);
	const review = readFileSync(
		new URL("../extension/media/review.js", import.meta.url),
		"utf8",
	);
	assert.match(review, /\["made", "Made for you"\]/);
	assert.match(review, /if \(business\) return \[\["made", "Made for you"\]\]/);
	const pkg = JSON.parse(
		readFileSync(new URL("../extension/package.json", import.meta.url), "utf8"),
	);
	const view = pkg.contributes.views.hitchquillReview[0];
	assert.equal(view.when, undefined, "the panel is visible to business users");
});

test("a published file keeps its link when the chat touches it again", () => {
	const list = new d.DeliverableList();
	const made = list.addFile("/x/Q3 review.pptx", "created");
	list.markShared(made.id, "https://hitchquill.example.com/artifact/abc");
	list.addFile("/x/Q3 review.pptx", "updated");
	assert.equal(
		list.get(made.id).shared,
		"https://hitchquill.example.com/artifact/abc",
	);
});

test("the Made for you row can publish a file and copy its link", () => {
	const review = readFileSync(
		new URL("../extension/media/review.js", import.meta.url),
		"utf8",
	);
	assert.match(review, /publishDeliverable/);
	assert.match(review, /copyDeliverableLink/);
	const parser = readFileSync(
		new URL("../extension/src/review.ts", import.meta.url),
		"utf8",
	);
	assert.match(parser, /case "publishDeliverable":/);
	assert.match(parser, /case "copyDeliverableLink":/);
});

test("publishing from a chat card marks the file published in Made for you, and the row says so", () => {
	const chat = readFileSync(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		chat,
		/publishArtifact\(\{ path, artifactId \}\);\s*[\s\S]*?this\.noteDeliverableEvent\(\{ type: "artifact", \.\.\.result \}\);\s*markRecordedShared\(/,
	);
	const review = readFileSync(
		new URL("../extension/media/review.js", import.meta.url),
		"utf8",
	);
	assert.match(review, / · Edited since publishing/);
	// A row that has changed since it was published can still open the published page.
	assert.match(review, /type: "openDeliverableLink", id: item\.id/);
	const host = readFileSync(
		new URL("../extension/src/review.ts", import.meta.url),
		"utf8",
	);
	assert.match(host, /case "openDeliverableLink":/);
	assert.match(chat, /async openDeliverableLink\(id: string\)/);
	assert.match(review, /" · Published"/);
});

test("a file that was published is one row with its link, and shows when it changes", () => {
	const list = new d.DeliverableList();
	list.addFile("/w/artifacts/page.html", "created", 1000);
	list.addPage(
		"https://hitchquill.example/artifact/abc",
		"Adoption",
		"created",
		"/w/artifacts/page.html",
		2000,
	);
	assert.equal(list.size, 1);
	assert.equal(list.list()[0].url, "https://hitchquill.example/artifact/abc");
	assert.equal(list.list()[0].sharedAt, 2000);
	// Changing the file again keeps it one row, with the link, and newer than
	// the publish, which is what offers "Publish update".
	list.addFile("/w/artifacts/page.html", "updated", 9000);
	const rows = list.list();
	assert.equal(rows.length, 1);
	assert.equal(rows[0].url, "https://hitchquill.example/artifact/abc");
	assert.ok(rows[0].at > rows[0].sharedAt);
	// Publishing the update makes it current again.
	list.addPage(
		"https://hitchquill.example/artifact/abc",
		"Adoption",
		"updated",
		"/w/artifacts/page.html",
		9500,
	);
	assert.equal(list.list()[0].sharedAt, 9500);
});

test("what chats made is remembered across chats, with links kept", () => {
	const saved = new Map();
	d.useDeliverableStore({
		get: (key, fallback) => saved.get(key) ?? fallback,
		update: async (key, value) => void saved.set(key, value),
	});
	const first = new d.DeliverableList();
	first.addFile("/w/deck.pptx", "created", 1000);
	d.recordDeliverables(first.list());
	const second = new d.DeliverableList();
	second.addFile("/w/notes.md", "created", 2000);
	d.recordDeliverables(second.list());
	d.markRecordedShared("/w/deck.pptx", "https://hitchquill.example/artifact/x");
	const recorded = d.listRecordedDeliverables();
	assert.deepEqual(
		recorded.map((item) => item.path),
		["/w/notes.md", "/w/deck.pptx"],
	);
	assert.equal(recorded[1].shared, "https://hitchquill.example/artifact/x");
	d.useDeliverableStore(undefined);
});

test("only files a command names are considered, never whole folders", () => {
	const paths = d.deliverablePathsInCommand(
		`python make.py -o ~/Documents/q3.pptx "/tmp/My Report.docx" notes.md && ls ~/Documents src/app.ts`,
		"/work",
		"/home/me",
	);
	assert.deepEqual(paths.sort(), [
		"/home/me/Documents/q3.pptx",
		"/tmp/My Report.docx",
		"/work/notes.md",
	]);
});

test("a named file counts only if the command wrote it", () => {
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-made-"));
	try {
		const fresh = join(dir, "fresh.xlsx");
		const old = join(dir, "old.xlsx");
		writeFileSync(old, "x");
		utimesSync(old, new Date(1000), new Date(1000));
		writeFileSync(fresh, "x");
		const written = d.filesWrittenSince(
			[fresh, old, join(dir, "missing.xlsx")],
			Date.now() - 5000,
		);
		assert.deepEqual(
			written.map((file) => file.path),
			[fresh],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a TSX canvas is turned into one self-contained page", async () => {
	const { transformSync } = await import("esbuild");
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(
			readFileSync(
				new URL("../extension/src/canvasExport.ts", import.meta.url),
				"utf8",
			),
			{ loader: "ts", format: "cjs", target: "node20" },
		).code,
	)(require, module, module.exports);
	const html = module.exports.buildCanvasHtml({
		title: "Q3 <review>",
		source: 'export default () => <p>"</script><b>hi</b></p>',
		runtime: "window.HitchQuillCanvasRuntime={mount(){}};",
		worker: "self.onmessage=()=>{}; // </script>",
		css: "body{}",
	});
	assert.match(html, /<title>Q3 &lt;review&gt;<\/title>/);
	assert.match(html, /workerSource: workerSource/);
	// Nothing in the canvas can close the page's own script early.
	assert.equal(html.split("</script>").length - 1, 2);
	assert.doesNotMatch(html, /fetch\(/);
});

test("HitchQuill's own memory and rule files are never listed as made for the person", () => {
	const list = new d.DeliverableList();
	list.addFile("/Users/pat/.hitchquill/MEMORY.md", "updated", 1000);
	list.addFile("/work/repo/.hitchquill/rules/saved-memory.md", "created", 1000);
	list.addFile("/work/repo/AGENTS.md", "updated", 1000);
	list.addFile("/work/repo/CLAUDE.md", "updated", 1000);
	assert.equal(list.size, 0);
	list.addFile("/work/repo/notes.md", "created", 1000);
	assert.equal(list.size, 1);
	assert.equal(d.isNotMadeForPerson("/work/memory-plan.md"), false);
});

test("scratch, tool and build folders never count as made for the person", () => {
	for (const path of [
		"/tmp/review-notes.md",
		"/private/var/folders/ab/T/out.csv",
		"/work/repo/node_modules/pkg/README.md",
		"/work/repo/dist/report.html",
		"/work/repo/.cursor/rules.md",
		`${homedir()}/.claude/notes.md`,
	])
		assert.equal(d.isNotMadeForPerson(path), true, path);
	assert.equal(d.isNotMadeForPerson("/Users/pat/Documents/q3.docx"), false);
});

// These two build a repository next to the tests. A checkout that itself sits
// inside the system temp folder (a scratch worktree under /tmp) counts as
// scratch by definition, so there is nothing for them to measure there.
const checkoutInTemp = /^\/(private\/)?(tmp|var\/folders)\//.test(
	fileURLToPath(new URL("..", import.meta.url)),
);
const needsRealCheckout = checkoutInTemp
	? { skip: "the checkout is inside the system temp folder" }
	: {};

test(
	"developers see text files inside a repository as changes; deliverables stay",
	needsRealCheckout,
	() => {
		// Not under the system temp folder, which counts as scratch by itself.
		const repo = mkdtempSync(
			join(fileURLToPath(new URL("..", import.meta.url)), ".tmp-made-"),
		);
		try {
			mkdirSync(join(repo, ".git"));
			mkdirSync(join(repo, "docs"));
			mkdirSync(join(repo, "artifacts"));
			d.setDeveloperView(true);
			assert.equal(d.isNotMadeForPerson(join(repo, "docs", "api.md")), true);
			assert.equal(
				d.isNotMadeForPerson(join(repo, "artifacts", "plan.md")),
				false,
			);
			assert.equal(d.isNotMadeForPerson(join(repo, "deck.pptx")), false);
			assert.equal(d.isNotMadeForPerson(join(repo, "page.html")), false);
			// A plan or brief the chat has just created is made for the person...
			assert.equal(
				d.isNotMadeForPerson(join(repo, "docs", "plan.md"), "created"),
				false,
			);
			// ...but an edit to a document stays a change.
			assert.equal(
				d.isNotMadeForPerson(join(repo, "docs", "api.md"), "updated"),
				true,
			);
			const list = new d.DeliverableList();
			assert.ok(list.addFile(join(repo, "docs", "plan.md"), "created"));
			assert.equal(
				list.addFile(join(repo, "docs", "api.md"), "updated"),
				undefined,
			);
			d.setDeveloperView(false);
			assert.equal(d.isNotMadeForPerson(join(repo, "docs", "api.md")), false);
		} finally {
			d.setDeveloperView(false);
			rmSync(repo, { recursive: true, force: true });
		}
	},
);

test("what a chat made is recorded against the chat so reopening it can list it again", () => {
	const saved = new Map();
	d.useDeliverableStore({
		get: (key, fallback) => saved.get(key) ?? fallback,
		update: async (key, value) => void saved.set(key, value),
	});
	try {
		const first = new d.DeliverableList();
		first.addFile("/Users/pat/Documents/a.docx", "created", 1000);
		d.recordDeliverables(first.list(), "chat-1");
		const other = new d.DeliverableList();
		other.addFile("/Users/pat/Documents/b.docx", "created", 2000);
		d.recordDeliverables(other.list(), "chat-2");
		assert.deepEqual(
			d.listRecordedDeliverables("chat-1").map((item) => item.path),
			["/Users/pat/Documents/a.docx"],
		);
		const reopened = new d.DeliverableList();
		for (const item of d.listRecordedDeliverables("chat-1"))
			reopened.restore(item);
		assert.equal(reopened.size, 1);
	} finally {
		d.useDeliverableStore(undefined);
	}
});

test("a published file opens its hosted page, not the local copy", () => {
	const chat = readFileSync(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(chat, /reviewDeliverables\.linkFor\(/);
	assert.match(
		chat,
		/const hosted =[\s\S]{0,200}openExternal\(vscode\.Uri\.parse\(hosted, true\)\)/,
	);
});

test(
	"a rewritten document git already tracks stays a change, a new one is made for you",
	needsRealCheckout,
	() => {
		const repo = mkdtempSync(
			join(fileURLToPath(new URL("..", import.meta.url)), ".tmp-made-git-"),
		);
		try {
			execFileSync("git", ["init", "-q", repo]);
			mkdirSync(join(repo, "docs"));
			writeFileSync(join(repo, "docs", "api.md"), "old\n");
			execFileSync("git", ["-C", repo, "add", "."]);
			execFileSync("git", [
				"-C",
				repo,
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"-qm",
				"init",
			]);
			writeFileSync(join(repo, "docs", "plan.md"), "new\n");
			d.setDeveloperView(true);
			// writeFile reports "created" even when it overwrites a tracked file.
			assert.equal(
				d.isNotMadeForPerson(join(repo, "docs", "api.md"), "created"),
				true,
			);
			assert.equal(
				d.isNotMadeForPerson(join(repo, "docs", "plan.md"), "created"),
				false,
			);
		} finally {
			d.setDeveloperView(false);
			rmSync(repo, { recursive: true, force: true });
		}
	},
);

test("a checkout does not make every page in the repository look made by the turn", () => {
	// `git worktree add`, a pull or a checkout writes every file afresh, so by
	// their times they all look new. Only what really differs from git counts.
	const d = compile("deliverables");
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-scan-git-"));
	const git = (...args) =>
		execFileSync(
			"git",
			["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
			{ cwd: dir, stdio: "ignore" },
		);
	try {
		git("init", "-q");
		writeFileSync(join(dir, "tracked.html"), "<title>a</title>");
		writeFileSync(join(dir, "edited.html"), "<title>b</title>");
		writeFileSync(join(dir, "staged.html"), "<title>s</title>");
		git("add", ".");
		git("commit", "-qm", "base");
		const now = new Date();
		for (const name of ["tracked.html", "edited.html", "staged.html"])
			utimesSync(join(dir, name), now, now);
		// What the turn really did: changed one tracked page, staged a change to
		// another, and made a new one.
		writeFileSync(join(dir, "edited.html"), "<title>b, changed</title>");
		writeFileSync(join(dir, "staged.html"), "<title>s, changed</title>");
		git("add", "staged.html");
		writeFileSync(join(dir, "new.html"), "<title>c</title>");
		const since = Date.now() - 60_000;
		const found = d.scanForDeliverables(dir, {
			startedAt: since,
			modifiedSince: since,
		});
		assert.deepEqual(found.map((item) => item.path.replace(dir, "")).sort(), [
			"/edited.html",
			"/new.html",
			"/staged.html",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("when git cannot say, nothing is dropped", () => {
	const d = compile("deliverables");
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-scan-nogit-"));
	try {
		// A repository with no commit yet: there is nothing to compare with.
		execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
		writeFileSync(join(dir, "page.html"), "<title>p</title>");
		const found = d.scanForDeliverables(dir, {
			startedAt: Date.now() - 60_000,
			modifiedSince: Date.now() - 60_000,
		});
		assert.deepEqual(
			found.map((item) => item.path.replace(dir, "")),
			["/page.html"],
		);
		// And a plain folder, not a repository at all, is left exactly as before.
		const plain = mkdtempSync(join(tmpdir(), "hitchquill-scan-plain-"));
		try {
			writeFileSync(join(plain, "deck.pptx"), "x");
			assert.equal(
				d.scanForDeliverables(plain, { startedAt: Date.now() - 60_000 }).length,
				1,
			);
		} finally {
			rmSync(plain, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a page another chat wrote is not credited to this chat by the scan", () => {
	const d = compile("deliverables");
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-scan-chats-"));
	const saved = new Map();
	d.useDeliverableStore({
		get: (key, fallback) => saved.get(key) ?? fallback,
		update: async (key, value) => void saved.set(key, value),
	});
	try {
		mkdirSync(join(dir, "canvases"));
		const since = Date.now() - 60_000;
		// Another chat, running at the same time, wrote and recorded this page.
		// (Recorded directly: the temp folder is scratch space to the list itself.)
		const record = (name, chatId) => ({
			id: `file:${name}`,
			kind: "page",
			title: name,
			path: name,
			action: "created",
			at: 1,
			chatId,
		});
		writeFileSync(
			join(dir, "canvases", "made-for-you-delete.html"),
			"<title>x</title>",
		);
		saved.set("hitchquill.deliverables.v1", [
			record(join(dir, "canvases", "made-for-you-delete.html"), "chat-other"),
		]);
		// This chat's script built its own path, so no command names the file.
		writeFileSync(join(dir, "report.html"), "<title>r</title>");
		const mine = d
			.pagesScriptsMade(dir, since, ["chat-1", "draft-1"])
			.map((item) => item.path.replace(dir, ""));
		assert.deepEqual(mine, ["/report.html"]);
		// A page already recorded for this same chat is still its own.
		saved.set("hitchquill.deliverables.v1", [
			...saved.get("hitchquill.deliverables.v1"),
			record(join(dir, "report.html"), "chat-1"),
		]);
		assert.deepEqual(
			d
				.pagesScriptsMade(dir, since, ["chat-1", "draft-1"])
				.map((item) => item.path.replace(dir, "")),
			["/report.html"],
		);
		assert.equal(
			d.isRecordedForOtherChat(join(dir, "report.html"), ["chat-1"]),
			false,
		);
		assert.equal(
			d.isRecordedForOtherChat(
				join(dir, "canvases", "made-for-you-delete.html"),
				["chat-1"],
			),
			true,
		);
	} finally {
		d.useDeliverableStore(undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a file this chat's own command named is still found", () => {
	const d = compile("deliverables");
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-named-"));
	try {
		const since = Date.now() - 60_000;
		writeFileSync(join(dir, "dash.html"), "<title>d</title>");
		const named = d.deliverablePathsInCommand(
			"python3 build.py --out dash.html",
			dir,
			homedir(),
		);
		assert.deepEqual(named, [join(dir, "dash.html")]);
		assert.deepEqual(
			d.filesWrittenSince(named, since).map((item) => item.path),
			[join(dir, "dash.html")],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the scan after a turn never looks through the shared workspace", () => {
	const chat = readFileSync(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	const body = chat.match(
		/private noteFilesScriptsMade\(\): void \{[\s\S]*?\n\t\}\n/,
	)?.[0];
	assert.ok(body);
	assert.doesNotMatch(body, /workspaceRoot/);
	assert.match(body, /pagesScriptsMade\(/);
});
