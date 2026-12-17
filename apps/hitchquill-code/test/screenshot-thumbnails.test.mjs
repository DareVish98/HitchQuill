import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";
import { screenshotUrisIn } from "../extension/media/chat-ui.mjs";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

const require = createRequire(import.meta.url);
const screenshots = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read("../extension/src/screenshots.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports, require);
	return module.exports;
})();

const id = "0b1f6c1e-4a52-4c3a-9d0e-5a1f2f9a7c11";
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
);

test("a tool result names its screenshots, and only the daemon's own folder counts", () => {
	const browser = `Screenshot of "Demo" (1280x800). The image follows this result. Saved as file:///work/.hitchquill/browser-artifacts/run1/${id}.png.`;
	assert.deepEqual(screenshotUrisIn(browser), [
		`file:///work/.hitchquill/browser-artifacts/run1/${id}.png`,
	]);
	// A path with spaces, and a JPEG.
	assert.deepEqual(
		screenshotUrisIn(
			"Saved as file:///Users/me/My Project/.hitchquill/browser-artifacts/r/x.jpeg.",
		),
		["file:///Users/me/My Project/.hitchquill/browser-artifacts/r/x.jpeg"],
	);
	// The same file named twice is one screenshot.
	assert.equal(screenshotUrisIn(`${browser} ${browser}`).length, 1);
	// Not a screenshot: other files, other folders, no "Saved as", nothing.
	assert.deepEqual(screenshotUrisIn("Saved as file:///work/notes.png."), []);
	assert.deepEqual(screenshotUrisIn("Saved as file:///etc/passwd.png."), []);
	assert.deepEqual(
		screenshotUrisIn("see file:///work/.hitchquill/browser-artifacts/r/a.png"),
		[],
	);
	assert.deepEqual(screenshotUrisIn(""), []);
	assert.deepEqual(screenshotUrisIn(undefined), []);
});

test("the host reads a saved screenshot, and nothing it should not", async () => {
	const root = mkdtempSync(join(tmpdir(), "hitchquill-shots-"));
	try {
		const folder = join(
			root,
			"My Project",
			".hitchquill",
			"browser-artifacts",
			"run1",
		);
		mkdirSync(folder, { recursive: true });
		const good = join(folder, `${id}.png`);
		writeFileSync(good, PNG);
		const url = (file) => pathToFileURL(file).href;

		// A real one, in a folder with a space in its name.
		const dataUrl = await screenshots.readScreenshot(url(good));
		assert.equal(dataUrl, `data:image/png;base64,${PNG.toString("base64")}`);
		const jpeg = join(folder, `${id.replace("0b1f", "1c2d")}.jpg`);
		writeFileSync(jpeg, PNG);
		assert.match(
			await screenshots.readScreenshot(url(jpeg)),
			/^data:image\/jpeg;base64,/,
		);

		// One that has expired.
		assert.equal(
			await screenshots.readScreenshot(
				url(join(folder, `${id.replace("0b1f", "ffff")}.png`)),
			),
			undefined,
		);
		// Not the daemon's shape: another name, another folder, another type.
		const other = join(root, "My Project", "notes.png");
		writeFileSync(other, PNG);
		assert.equal(await screenshots.readScreenshot(url(other)), undefined);
		const named = join(folder, "screenshot.png");
		writeFileSync(named, PNG);
		assert.equal(await screenshots.readScreenshot(url(named)), undefined);
		const wrongType = join(folder, `${id.replace("0b1f", "2d3e")}.txt`);
		writeFileSync(wrongType, "secret");
		assert.equal(await screenshots.readScreenshot(url(wrongType)), undefined);
		// Not a file URL, or no URL.
		assert.equal(
			await screenshots.readScreenshot("https://example.com/x.png"),
			undefined,
		);
		assert.equal(await screenshots.readScreenshot("not a url"), undefined);
		// A link with the right name that points outside the folder.
		writeFileSync(join(root, "secret.png"), PNG);
		const link = join(folder, `${id.replace("0b1f", "3e4f")}.png`);
		symlinkSync(join(root, "secret.png"), link);
		assert.equal(await screenshots.readScreenshot(url(link)), undefined);
		// One over the size limit.
		const huge = join(folder, `${id.replace("0b1f", "4f50")}.png`);
		writeFileSync(huge, Buffer.alloc(screenshots.SCREENSHOT_MAX_BYTES + 1));
		assert.equal(await screenshots.readScreenshot(url(huge)), undefined);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("every tool result asks for its screenshots, and they show as thumbnails under the work log", () => {
	const chat = read("../extension/media/chat.js");
	const host = read("../extension/src/chat.ts");
	const css = read("../extension/media/chat.css");
	// A tool's result, live or replayed, goes through finishStep: that asks.
	assert.match(
		chat,
		/setStepState\(record, failed \? "failed" : "done"\);\s*if \(!failed\) showScreenshots\(record, result\);/,
	);
	assert.match(
		chat,
		/vscode\.postMessage\(\{ type: "loadScreenshot", uri \}\)/,
	);
	// The strip sits between the work log and the answer, so it stays in view
	// when the log folds.
	assert.match(chat, /element\.append\(log, shots, body, live,/);
	// A thumbnail opens large in the lightbox the chat already has, among the
	// turn's other screenshots: arrows and the arrow keys step through them.
	assert.match(
		chat,
		/openImageGallery\(items, Math\.max\(0, shots\.indexOf\(button\)\)\)/,
	);
	assert.match(
		chat,
		/event\.key === "ArrowLeft" \|\| event\.key === "ArrowRight"/,
	);
	assert.match(chat, /lightboxArrow\("prev"\)/);
	assert.match(chat, /lightboxArrow\("next"\)/);
	assert.match(
		chat,
		/`Screenshot \$\{index \+ 1\} of \$\{lightboxItems\.length\}`/,
	);
	// The answer carries the image, or says nothing when the file has expired.
	assert.match(chat, /data\.type === "screenshotData"/);
	assert.match(
		css,
		/\.shot\.expired::after \{\s*content: "No longer on disk";/,
	);
	assert.match(css, /\.shot img:not\(\[src\]\) \{\s*visibility: hidden;/);
	// The host answers through the tested reader, and nothing else.
	assert.match(host, /message\.type === "loadScreenshot"/);
	assert.match(host, /await readScreenshot\(uri\)/);
	// The in-card image it replaces is gone.
	assert.doesNotMatch(chat, /showToolImage|toolImage/);
	assert.doesNotMatch(host, /showBrowserScreenshot|"toolImage"/);
});

test("a screenshot stays beside the step that took it while the run works, and moves under the log when it folds", async () => {
	const { runInNewContext } = await import("node:vm");
	const chat = read("../extension/media/chat.js");
	const from = chat.indexOf("/**\n * Where a screenshot's thumbnail goes.");
	const to = chat.indexOf("/** The host's answer: the image");
	assert.ok(from > 0 && to > from);
	// A small tree: enough of a DOM for parents, siblings and class names.
	const node = (name, classes = []) => {
		const self = {
			name,
			classList: { contains: (c) => self.classes.includes(c) },
			classes: [...classes],
			children: [],
			parentElement: undefined,
			hidden: true,
			set className(value) {
				self.classes = String(value).split(/\s+/);
			},
			setAttribute() {},
			get nextElementSibling() {
				const list = self.parentElement?.children ?? [];
				return list[list.indexOf(self) + 1];
			},
			append(...items) {
				for (const item of items) {
					item.parentElement?.children.splice(
						item.parentElement.children.indexOf(item),
						1,
					);
					item.parentElement = self;
					self.children.push(item);
				}
			},
			after(item) {
				const list = self.parentElement.children;
				item.parentElement = self.parentElement;
				list.splice(list.indexOf(self) + 1, 0, item);
			},
			remove() {
				const list = self.parentElement?.children ?? [];
				list.splice(list.indexOf(self), 1);
			},
			querySelectorAll() {
				return self.children.filter((child) =>
					child.classes.includes("turn-shots-inline"),
				);
			},
		};
		return self;
	};
	const steps = node("steps");
	const strip = node("strip", ["turn-shots"]);
	const turn = {
		state: "live",
		steps,
		shots: strip,
		log: { dataset: { expanded: "true" } },
		liveGroup: undefined,
	};
	const context = { document: { createElement: (tag) => node(tag) } };
	const api = runInNewContext(
		`${chat.slice(from, to)}\n({ shotStripFor, gatherInlineShots })`,
		context,
	);
	const step = (name) => {
		const item = node(name);
		steps.append(item);
		return item;
	};
	const shotStep = step("screenshot-step");
	const after = step("later-step");
	const order = () => steps.children.map((child) => child.name);
	// Live and open: the thumbnail goes right after its own step, not at the end.
	const inline = api.shotStripFor({ details: shotStep }, turn);
	assert.ok(inline.classes.includes("turn-shots-inline"));
	assert.deepEqual(order(), ["screenshot-step", "div", "later-step"]);
	// A second picture from the same step joins the same strip.
	assert.equal(api.shotStripFor({ details: shotStep }, turn), inline);
	// A step inside a group is found by its group, which then ends there.
	const group = step("group");
	const inner = node("inner");
	group.append(inner);
	turn.liveGroup = { element: group };
	const second = api.shotStripFor({ details: inner }, turn);
	assert.notEqual(second, inline);
	assert.equal(turn.liveGroup, undefined);
	assert.equal(group.nextElementSibling, second);
	// The log folds: the thumbnails come out, below it, in order.
	inline.append(node("one"));
	second.append(node("two"));
	api.gatherInlineShots(turn);
	assert.deepEqual(
		strip.children.map((child) => child.name),
		["one", "two"],
	);
	assert.equal(strip.hidden, false);
	assert.equal(
		steps.children.some((child) => child.classes.includes("turn-shots-inline")),
		false,
	);
	// A folded log, or a restored chat, uses the strip under the log.
	turn.log.dataset.expanded = "false";
	assert.equal(api.shotStripFor({ details: after }, turn), strip);
	turn.log.dataset.expanded = "true";
	turn.state = "history";
	assert.equal(api.shotStripFor({ details: after }, turn), strip);
	void after;
});

test("the page puts a live screenshot beside its step and gathers them when the log folds", () => {
	const chat = read("../extension/media/chat.js");
	const css = read("../extension/media/chat.css");
	assert.match(chat, /shotStripFor\(record, turn\)\.append\(button\)/);
	assert.match(
		chat,
		/if \(turn\.userExpanded === undefined\) gatherInlineShots\(turn\);\s*if \(turn\.userExpanded === undefined\) setWorklogExpanded\(turn, false\);/,
	);
	assert.match(css, /\.turn-shots-inline \{/);
});
