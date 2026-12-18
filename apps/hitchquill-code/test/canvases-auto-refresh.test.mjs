import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (name) =>
	readFile(new URL(`../extension/src/${name}`, import.meta.url), "utf8");

test("the Canvases tab refreshes the published list by itself", async () => {
	const artifacts = await source("artifacts.ts");
	const library = await source("library.ts");
	// A publish, delete, visibility or live-version change anywhere in the window fires an event...
	assert.match(
		artifacts,
		/export const onArtifactsChanged = artifactsChanged\.event/,
	);
	assert.equal(
		(artifacts.match(/artifactsChanged\.fire\(\)/g) ?? []).length,
		4,
	);
	// ...the Library listens and redraws at once,
	assert.match(
		library,
		/onArtifactsChanged\(\(\) => void this\.refreshPublishedNow\(\)\)/,
	);
	// and checks every 20 seconds while the Canvases tab is on screen,
	assert.match(library, /publishedPollMs = 20_000/);
	assert.match(
		library,
		/if \(this\.isShowing\("canvases"\)\) await this\.refreshPublishedNow\(\)/,
	);
	// redrawing only when something visible changed, one load at a time.
	assert.match(
		library,
		/before !== artifactsSignature\(this\.artifacts \?\? \[\]\)/,
	);
	assert.match(library, /this\.publishedLoading/);
	// The timer is cleared with the panel.
	assert.match(library, /clearInterval\(this\.publishedTimer\)/);
});

test("the signature covers what the Canvases tab shows", async () => {
	// artifacts.ts imports vscode, which node cannot load, so check the helper's
	// source: every field the tab displays must be part of the signature.
	const artifacts = await source("artifacts.ts");
	const body = artifacts.slice(
		artifacts.indexOf("export function artifactsSignature"),
	);
	for (const field of [
		"id",
		"url",
		"version",
		"updatedAt",
		"visibility",
		"title",
	])
		assert.match(body.slice(0, 700), new RegExp(`item\\.${field}`));
});
