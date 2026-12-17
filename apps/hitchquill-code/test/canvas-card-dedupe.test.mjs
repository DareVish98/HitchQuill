import assert from "node:assert/strict";
import test from "node:test";
import { sameCanvasPath } from "../extension/media/chat-ui.mjs";

test("a canvas written by relative path matches the reply's absolute path", () => {
	assert.equal(
		sameCanvasPath(
			"artifacts/mr-ci-indicator-mock.html",
			"/Users/me/repo/artifacts/mr-ci-indicator-mock.html",
		),
		true,
	);
	assert.equal(
		sameCanvasPath(
			"/Users/me/repo/artifacts/a.html",
			"hitchquill://canvas/artifacts/a.html",
		),
		true,
	);
});

test("different canvases do not match", () => {
	assert.equal(sameCanvasPath("artifacts/a.html", "artifacts/b.html"), false);
	assert.equal(
		sameCanvasPath("artifacts/a.html", "/Users/me/repo/other-a.html"),
		false,
	);
	assert.equal(sameCanvasPath("", "artifacts/a.html"), false);
});
