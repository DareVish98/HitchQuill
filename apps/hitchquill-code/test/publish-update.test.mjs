import assert from "node:assert/strict";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const source = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");
const module = { exports: {} };
new Function(
	"require",
	"module",
	"exports",
	transformSync(source("src/deliverables.ts"), {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code,
)(require, module, module.exports);
const d = module.exports;

// A canvas was published, then edited by another chat. Made for you kept
// saying "Published" (it heard of changes only from this chat's tool events),
// showed its only action as an icon that appears on hover, and the Library's
// Publish update opened a whole window to confirm, then showed nothing while
// it published.

test("a published file edited afterwards says so, whatever edited it", () => {
	const published = {
		id: "url:https://x.example/artifact/1",
		kind: "canvas",
		title: "Agent harness benchmark",
		path: "/a/bench.canvas.tsx",
		url: "https://x.example/artifact/1",
		shared: "https://x.example/artifact/1",
		action: "created",
		at: 1_000_000,
		sharedAt: 1_060_000,
	};
	const edited = d.reflectFileEdit(published, 2_600_000);
	assert.equal(edited.at, 2_600_000);
	assert.equal(edited.sharedAt, 1_060_000);
	assert.equal(edited.action, "updated");
	// The row's own test for "changed" (review.js) now holds.
	assert.ok(edited.at > edited.sharedAt + 1500);
	// Not edited since: left as it was, within the slack of the publish itself.
	assert.equal(d.reflectFileEdit(published, 1_061_000), published);
	assert.equal(d.reflectFileEdit(published, 1_000_000), published);
	// Nothing to say about a file never published, with no file, or no time.
	const never = { ...published, url: undefined, shared: undefined };
	assert.equal(d.reflectFileEdit(never, 9_000_000), never);
	assert.equal(
		d.reflectFileEdit({ ...published, path: undefined }, 9_000_000).at,
		1_000_000,
	);
	assert.equal(d.reflectFileEdit(published, undefined), published);
	// A published row with no recorded publish time uses when it was made.
	const unknown = { ...published, sharedAt: undefined };
	const later = d.reflectFileEdit(unknown, 2_000_000);
	assert.equal(later.sharedAt, 1_000_000);
	assert.ok(later.at > later.sharedAt + 1500);
});

test("a file's modification time is read, and a missing file is not an error", () => {
	const folder = mkdtempSync(join(tmpdir(), "hitchquill-mtime-"));
	try {
		const file = join(folder, "page.html");
		writeFileSync(file, "x");
		utimesSync(file, new Date(5_000_000), new Date(5_000_000));
		assert.equal(d.fileModifiedAt(file), 5_000_000);
		assert.equal(d.fileModifiedAt(join(folder, "gone.html")), undefined);
		assert.equal(d.fileModifiedAt(undefined), undefined);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

test("Made for you lists the file's real state and shows the publish in progress", () => {
	const chat = source("src/chat.ts");
	assert.match(chat, /applyPublishedState\(/);
	assert.match(chat, /this\.fileStates\.state\(item\.path\)/);
	assert.match(
		chat,
		/this\.publishingDeliverables\.has\(item\.id\)\s*\? \{ \.\.\.shown, publishing: true \}/,
	);
	// The row is told when the publish starts and when it ends, however it ends.
	assert.match(
		chat,
		/this\.publishingDeliverables\.add\(id\);\s*this\.fireReviewChange\(\);/,
	);
	assert.match(
		chat,
		/finally \{\s*this\.publishingDeliverables\.delete\(id\);\s*this\.fireReviewChange\(\);/,
	);
});

test("a changed file shows Publish update as a button, not a hover icon, and Publishing… while it runs", () => {
	const review = source("media/review.js");
	assert.match(review, / · Edited since publishing/);
	assert.match(review, /document\.createTextNode\("Publish update"\)/);
	assert.match(review, /document\.createTextNode\("Publishing…"\)/);
	assert.match(review, /share\.setAttribute\("aria-busy", "true"\)/);
	const css = source("media/review.css");
	// The always-visible button has no opacity:0 like the quiet icon beside it.
	const rule = css.match(/\.rv-made-update \{[^}]*\}/)?.[0] ?? "";
	assert.ok(rule.length > 0, "the button is styled");
	assert.doesNotMatch(rule, /opacity:\s*0/);
});

test("the Library publishes an update on the click, with no confirmation page, and says it is publishing", () => {
	const library = source("src/library.ts");
	const update = library.slice(
		library.indexOf("private async updateArtifact("),
		library.indexOf("private async removeArtifact("),
	);
	assert.ok(update.length > 0, "updateArtifact found");
	assert.doesNotMatch(update, /showModal/);
	assert.match(
		update,
		/action: key, busy: true[\s\S]*?publishArtifact\([\s\S]*?finally \{\s*void this\.post\(\{ type: "busy", action: key, busy: false/,
	);
	const page = source("media/library.js");
	assert.match(page, /state\.updating\.has\(artifact\.id\)\s*\? "Publishing…"/);
	assert.match(page, /message\.action\.startsWith\("updateArtifact:"\)/);
});

// Deleting what HitchQuill made: files go to the Trash (never a permanent delete),
// a published page is taken down only when the person says so, and a row whose
// file is gone keeps showing its live page.

test("a file that is gone leaves its live page, and nothing when it was never published", () => {
	const file = {
		id: "file:/a/budget.xlsx",
		kind: "spreadsheet",
		title: "Budget",
		path: "/a/budget.xlsx",
		action: "created",
		at: 1,
	};
	assert.equal(d.showWithoutFile(file), undefined);
	const published = {
		...file,
		shared: "https://x.example/a/1",
		sharedAt: 2,
		changed: true,
	};
	const page = d.showWithoutFile(published);
	assert.equal(page.path, undefined);
	assert.equal(page.url, "https://x.example/a/1");
	assert.equal(page.fileTrashed, true);
	assert.equal(page.changed, undefined);
	// A row that is only a page has no file to lose.
	const only = {
		id: "url:u",
		kind: "page",
		title: "P",
		url: "u",
		action: "created",
		at: 1,
	};
	assert.equal(d.showWithoutFile(only), only);
});

test("taking a page down leaves a file with no link, and removing a row forgets its link", () => {
	const back = d.withoutLink({
		id: "file:/a/b.pptx",
		kind: "presentation",
		title: "B",
		path: "/a/b.pptx",
		action: "created",
		at: 1,
		shared: "https://x.example/a/2",
		url: "https://x.example/a/2",
		sharedAt: 5,
	});
	assert.equal(back.shared, undefined);
	assert.equal(back.url, undefined);
	assert.equal(back.sharedAt, undefined);
	assert.equal(back.path, "/a/b.pptx");
	const list = new d.DeliverableList();
	list.addFile("/a/b.pptx", "created", 1);
	list.markShared("file:/a/b.pptx", "https://x.example/a/2");
	assert.equal(list.linkFor("/a/b.pptx"), "https://x.example/a/2");
	assert.equal(list.remove("file:/a/b.pptx")?.path, "/a/b.pptx");
	assert.equal(list.linkFor("/a/b.pptx"), undefined);
	assert.equal(list.size, 0);
	assert.equal(list.remove("file:/a/b.pptx"), undefined);
});

test("Made for you deletes with an in-row confirm, and the host never deletes without being told which choice", () => {
	const review = source("media/review.js");
	assert.match(review, /type: "deleteDeliverable"/);
	assert.match(review, /Move to Trash/);
	assert.match(review, /Move the file to the Trash and keep the page/);
	assert.match(review, /Publish update instead/);
	// A page that is up to date is taken down only if the box is ticked, and it starts unticked.
	assert.match(review, /askTakeDown = false/);
	const parse = source("src/review.ts");
	assert.match(
		parse,
		/page: action\.page === "takedown" \? "takedown" : "keep"/,
	);
	const chat = source("src/chat.ts");
	// The file is moved before the page is taken down: a move can be undone, a takedown cannot.
	const deleting = chat.slice(chat.indexOf("async deleteDeliverable("));
	assert.ok(
		deleting.indexOf("moveToTrash(") <
			deleting.indexOf("this.takeDownPage(link)"),
	);
	const trash = source("src/trash.ts");
	assert.match(trash, /useTrash: true/);
	assert.doesNotMatch(trash, /useTrash: false/);
});

test("the Library names the page takedown, and adds Move to Trash where a file can be deleted", () => {
	const page = source("media/library.js");
	assert.match(page, /label: "Take down page…"/);
	// The published row's old "Delete…" now says what it does.
	assert.doesNotMatch(
		page,
		/label: "Delete…",\s*icon: "trash",\s*danger: true,\s*run: \(\) => act\("deleteArtifact"/,
	);
	assert.match(page, /act\("trashArtifactFile"/);
	assert.match(page, /act\("trashMade"/);
	assert.match(page, /act\("trashCanvas"/);
	const library = source("src/library.ts");
	// A canvas path from the page must stay inside its repository.
	const canvas = library.slice(library.indexOf("private async trashCanvas("));
	assert.match(canvas, /inside\.startsWith\("\.\."\)/);
	assert.match(library, /Move to Trash, Keep Page/);
	assert.match(library, /Move to Trash, Take Down Page/);
});

// The Made for you row lost its publish time when the chat was reopened, so a
// canvas edited after publishing still said "Published" and Open link / Copy
// link went to the old hosted page. The server's record is the truth.

test("edited since publishing is decided by the server's fingerprint, or its size", () => {
	const pub = { url: "u", updatedAt: "2026-11-13T10:00:00Z" };
	assert.equal(
		d.editedSincePublished({ ...pub, sourceSha256: "a" }, { hash: "a" }),
		false,
	);
	assert.equal(
		d.editedSincePublished({ ...pub, sourceSha256: "a" }, { hash: "b" }),
		true,
	);
	assert.equal(
		d.editedSincePublished({ ...pub, sourceSizeBytes: 5 }, { size: 6 }),
		true,
	);
	assert.equal(
		d.editedSincePublished({ ...pub, sourceSizeBytes: 5 }, { size: 5 }),
		false,
	);
	assert.equal(d.editedSincePublished(pub, { hash: "a", size: 1 }), undefined);
	assert.equal(
		d.editedSincePublished({ ...pub, sourceSha256: "a" }, undefined),
		undefined,
	);
});

test("a row with no publish time of its own still shows the update from what the server holds", () => {
	const row = {
		id: "p",
		kind: "dashboard",
		title: "Bench",
		path: "/a/bench.html",
		shared: "u",
		action: "created",
		at: 1_000,
	};
	const pub = {
		url: "u",
		updatedAt: "2026-11-13T10:00:00.000Z",
		sourceSha256: "old",
	};
	const edited = d.applyPublishedState(row, pub, {
		hash: "new",
		modifiedAt: 9e12,
	});
	assert.equal(edited.changed, true);
	assert.equal(edited.action, "updated");
	assert.equal(edited.sharedAt, Date.parse(pub.updatedAt));
	assert.equal(d.changedSincePublishing(edited), true);
	const same = d.applyPublishedState(row, pub, {
		hash: "old",
		modifiedAt: 9e12,
	});
	assert.equal(same.changed, false);
	assert.equal(d.changedSincePublishing(same), false);
	// No server answer: the file's modification time decides, as before.
	assert.equal(d.applyPublishedState(row, undefined, undefined), row);
});

test("the file cache hashes a file again only when it changes", () => {
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-state-"));
	try {
		const file = join(dir, "a.html");
		writeFileSync(file, "one");
		const cache = new d.FileStateCache();
		const first = cache.state(file);
		assert.equal(first.size, 3);
		assert.equal(cache.state(file).hash, first.hash);
		writeFileSync(file, "three");
		utimesSync(file, new Date(), new Date(Date.now() + 5000));
		const next = cache.state(file);
		assert.notEqual(next.hash, first.hash);
		assert.equal(cache.state(join(dir, "missing")), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("publishing an update never changes who can open the artifact", () => {
	const chat = source("src/chat.ts");
	const start = chat.indexOf("async publishDeliverable(");
	const body = chat.slice(
		start,
		chat.indexOf("async openDeliverableLink", start),
	);
	// An update has no form, so visibility is sent only when the person chose one.
	assert.match(body, /\.\.\.\(form\.visibility\s*\?/);
	assert.doesNotMatch(body, /\n\t+visibility: form\.visibility/);
});

test("the Library's published list can make an artifact public or private", () => {
	const library = source("src/library.ts");
	assert.match(library, /case "setArtifactVisibility":/);
	// Making it public asks first; making it private again does not.
	assert.match(library, /Make “\$\{artifact\.title\}” public\?/);
	assert.match(
		library,
		/setArtifactVisibility\(this\.deps\.daemon, artifact\.id, visibility\)/,
	);
	const view = source("media/library.js");
	assert.match(view, /"Make private"/);
	assert.match(view, /"Make public…"/);
	assert.match(view, /act\("setArtifactVisibility"/);
	assert.match(source("src/rpc.ts"), /setArtifactVisibility\(id: string/);
});

test("opening an edited published row opens the file; the row says so", () => {
	const chat = source("src/chat.ts");
	assert.match(
		chat,
		/hosted && !\(item\.path && changedSincePublishing\(item\)\)/,
	);
	assert.match(chat, /applyPublishedState\(/);
	const review = source("media/review.js");
	assert.match(review, /typeof item\.changed === "boolean"/);
	assert.match(review, /with your latest edits \(not published yet\)/);
	assert.match(review, /Open the published page \(without your latest edits\)/);
	assert.match(source("src/deliverables.ts"), /sharedAt: at/);
});

test("a published row stops saying Publishing… before the notice is answered", () => {
	const chat = source("src/chat.ts");
	const start = chat.indexOf("async publishDeliverable(");
	const body = chat.slice(
		start,
		chat.indexOf("async openDeliverableLink", start),
	);
	const cleared = body.indexOf("this.publishingDeliverables.delete(id)");
	const notice = body.indexOf("showInformationMessage(");
	assert.ok(cleared > 0 && notice > 0);
	assert.ok(cleared < notice, "cleared only after the notice was dismissed");
});

test("a card drawn after the panel's last word still follows the panel", () => {
	const chat = source("media/chat.js");
	// The host posts states only when they change, so the page keeps the last
	// ones and applies them to cards that appear later.
	assert.match(chat, /let latestArtifactStates = \[\]/);
	assert.match(chat, /latestArtifactStates = items;/);
	assert.match(chat, /new MutationObserver\(/);
	assert.match(chat, /applyArtifactStates\(latestArtifactStates\)/);
	// A card already drawn for a state is not replaced again (no loop).
	assert.match(chat, /card\.dataset\.stateKey === stateKey/);
});
