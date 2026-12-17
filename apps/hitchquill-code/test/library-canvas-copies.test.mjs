import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const page = readFileSync(
	new URL("../extension/media/library.js", import.meta.url),
	"utf8",
);

test("canvases are listed once per name, with every other copy folded under them", () => {
	const split = page.match(/function split\(canvases\) \{[\s\S]*?\n\}\n/)?.[0];
	assert.ok(split, "split() in the Library");
	// Copies are found by name, not by what the folder around them is called.
	assert.match(split, /groups\.get\(canvas\.label\)/);
	assert.doesNotMatch(split, /worktrees/);
	assert.match(
		page,
		/more \$\{[\s\S]*?"copy" : "copies"[\s\S]*?in other folders/,
	);
});
