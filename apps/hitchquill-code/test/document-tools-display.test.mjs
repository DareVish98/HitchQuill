import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (name) =>
	readFile(new URL(`../extension/${name}`, import.meta.url), "utf8");

test("folder summaries and saved documents have names in the chat's step list", async () => {
	const chat = await read("media/chat.js");
	const step = (name) => {
		const start = chat.indexOf(`case "${name}":`);
		assert.ok(start >= 0, name);
		return chat.slice(start, chat.indexOf("break;", start));
	};
	assert.match(step("readFolder"), /kind = "read"/);
	assert.match(step("writeDocument"), /kind = "edit"/);
	assert.match(step("writeDocument"), /openPath = path/);
});

test("the Chats and Grid work lines count them", async () => {
	const multi = await read("src/multiChat.ts");
	assert.match(multi, /"readFolder",\s*\]\.includes\(tool\)/);
	assert.match(multi, /"writeDocument",\s*\]\.includes\(tool\)/);
	const grid = await read("media/grid-ui.mjs");
	assert.match(grid, /readFolder: "reads"/);
	assert.match(grid, /writeDocument: "edits"/);
});
