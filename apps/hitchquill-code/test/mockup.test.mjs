import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	clampMockupHeight,
	MOCKUP_CSP,
	MOCKUP_MAX_HEIGHT,
	MOCKUP_MIN_HEIGHT,
	mockupDocument,
	mockupFileName,
} from "../extension/media/mockup.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("a mockup frame can run its own script and style but make no requests", () => {
	for (const directive of [
		"default-src 'none'",
		"connect-src 'none'",
		"frame-src 'none'",
		"form-action 'none'",
		"object-src 'none'",
		"base-uri 'none'",
	])
		assert.ok(MOCKUP_CSP.includes(directive), directive);
	assert.match(MOCKUP_CSP, /script-src 'unsafe-inline'/);
	assert.doesNotMatch(MOCKUP_CSP, /https?:|\*/);
});

test("a fragment gets a full document with the policy, theme and height report", () => {
	const html = mockupDocument("<button>Go</button>", {
		theme: { bg: "#111", fg: "#eee", accent: "#7b8cff", scheme: "dark" },
		token: "abc",
	});
	assert.match(html, /^<!doctype html>/);
	assert.ok(html.includes(`content="${MOCKUP_CSP}"`));
	assert.match(html, /--bg:#111;/);
	assert.match(html, /color-scheme:dark/);
	assert.match(html, /"abc"/);
	assert.match(html, /<body><button>Go<\/button><\/body>/);
	// The policy comes before any of the agent's markup.
	assert.ok(html.indexOf("Content-Security-Policy") < html.indexOf("<button>"));
});

test("a full document keeps its own head, gets a doctype, and the policy first", () => {
	const html = mockupDocument(
		"<html><head><title>x</title></head><body><p>hi</p></body></html>",
		{ token: "t" },
	);
	assert.match(html, /^<!doctype html>/);
	assert.ok(html.indexOf("Content-Security-Policy") < html.indexOf("<title>"));
	assert.equal(html.match(/<head/g).length, 1);
	const bare = mockupDocument("<html><body>y</body></html>", { token: "t" });
	assert.match(bare, /<html><head>.*Content-Security-Policy.*<\/head><body>/s);
});

test("theme values cannot break out of the style rule", () => {
	const html = mockupDocument("<p>x</p>", {
		theme: { bg: "red;}</style><script>alert(1)</script>" },
		token: "t",
	});
	assert.doesNotMatch(html, /<script>alert\(1\)/);
	assert.doesNotMatch(html, /<\/style><script>alert/);
});

test("reported heights are bounded and junk is ignored", () => {
	assert.equal(clampMockupHeight(10), MOCKUP_MIN_HEIGHT);
	assert.equal(clampMockupHeight(10_000), MOCKUP_MAX_HEIGHT);
	assert.equal(clampMockupHeight(200.2), 201);
	for (const junk of [0, -4, "x", undefined, Number.NaN, Infinity])
		assert.equal(clampMockupHeight(junk), undefined);
});

test("a mockup saves as a plain .html or .svg file name", () => {
	assert.equal(mockupFileName("Login Screen!", "<div/>"), "login-screen.html");
	assert.equal(mockupFileName("", "<svg viewBox='0 0 1 1'/>"), "mockup.svg");
	assert.equal(mockupFileName("../../etc/passwd", "<p/>"), "etc-passwd.html");
	assert.match(
		mockupFileName("a".repeat(200), "<p/>"),
		/^[a-z0-9-]{1,48}\.html$/,
	);
});

test("the chat page allows only blob frames, and the card sandboxes without same-origin", async () => {
	const [host, chat] = await Promise.all([
		read("../extension/src/chat.ts"),
		read("../extension/media/chat.js"),
	]);
	assert.match(host, /connect-src data:; frame-src blob:;/);
	assert.match(chat, /next\.setAttribute\("sandbox", "allow-scripts"\)/);
	assert.doesNotMatch(chat, /allow-same-origin/);
	assert.match(chat, /event\.source !== next\.contentWindow/);
});

test("a live preview never runs the design's script, finished or not", () => {
	const finished = mockupDocument("<p>a</p><script>alert(1)</script><p>b</p>", {
		draft: true,
		token: "t",
	});
	const unfinished = mockupDocument("<p>a</p><script>alert(2", {
		draft: true,
		token: "t",
	});
	for (const html of [finished, unfinished]) {
		assert.doesNotMatch(html, /alert\(/);
		assert.match(html, /<p>a<\/p>/);
		// Its own height report is still there.
		assert.match(html, /hitchquillMockup/);
	}
	assert.match(
		mockupDocument("<script>alert(3)</script>", { token: "t" }),
		/alert\(3\)/,
	);
});

test("the chat draws live pieces and lets the finished card replace them", async () => {
	const chat = await read("../extension/media/chat.js");
	assert.match(chat, /event\.type === "mockup_draft"/);
	assert.match(chat, /draft\.element\.replaceWith\(element\)/);
	assert.match(chat, /dropMockupDrafts\(\);\s*backgroundRunIds\.delete/);
});
