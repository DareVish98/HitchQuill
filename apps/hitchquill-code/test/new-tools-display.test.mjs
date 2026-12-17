import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chat = await readFile(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);
const multi = await readFile(
	new URL("../extension/src/multiChat.ts", import.meta.url),
	"utf8",
);
const grid = await readFile(
	new URL("../extension/media/grid-ui.mjs", import.meta.url),
	"utf8",
);

/** The body of one `case` in describeStep, up to its break. */
function stepCase(name) {
	const start = chat.indexOf(`case "${name}":`);
	assert.ok(start >= 0, `no case for ${name}`);
	return chat.slice(start, chat.indexOf("break;", start));
}

test("grep and semantic search still read as searches, not as past-chat reads", () => {
	// A chat_history case once sat in the middle of this group and renamed them.
	for (const name of ["grepSearch", "semanticSearch", "historySearch"]) {
		const body = chat.slice(
			chat.indexOf(`case "${name}":`),
			chat.indexOf("break;", chat.indexOf(`case "${name}":`)),
		);
		assert.match(body, /verb = "Searched"/, name);
		assert.doesNotMatch(body, /Looked through your chats/, name);
	}
});

test("every new tool has a name in the chat's step list", () => {
	assert.match(stepCase("glob"), /verb = "Found files"/);
	assert.match(stepCase("gitInfo"), /verb = "Checked git"/);
	assert.match(stepCase("fileOps"), /kind = "edit"/);
	assert.match(stepCase("mergeRequest"), /verb = "Read merge request"/);
	assert.match(stepCase("webFetch"), /verb = "Fetched"/);
	assert.match(stepCase("webSearch"), /verb = "Searched the web"/);
});

test("the Chats and Grid work lines count the new tools", () => {
	assert.match(
		multi,
		/"glob",\s*"dataQuery",\s*"webSearch",\s*\]\.includes\(tool\)/,
	);
	assert.match(multi, /"gitInfo",\s*"mergeRequest",\s*"webFetch"/);
	assert.match(multi, /"fileOps"/);
	assert.match(grid, /glob: "searches"/);
	assert.match(grid, /fileOps: "edits"/);
	assert.match(grid, /webFetch: "reads"/);
	assert.match(grid, /webSearch: "searches"/);
});

test("the second round of tools has names in the chat's step list", () => {
	assert.match(stepCase("ci"), /verb =[\s\S]*Checked CI/);
	assert.match(stepCase("dataQuery"), /verb = "Queried"/);
	assert.match(stepCase("kubectl"), /kind = "command"/);
	assert.match(stepCase("readDocument"), /verb = "Read document"/);
	assert.match(multi, /tool === "run" \|\| tool === "kubectl"/);
	assert.match(grid, /kubectl: "commands"/);
	assert.match(grid, /readDocument: "reads"/);
});
