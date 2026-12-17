import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const chat = readFileSync(
	new URL("../extension/src/chat.ts", import.meta.url),
	"utf8",
);
const handler = chat.slice(
	chat.indexOf('message.type === "openCanvas"'),
	chat.indexOf('message.type === "openFile"'),
);

test("Open on a canvas card looks in the folder the chat worked in", () => {
	// A canvas written by relative path lives in the chat's branch worktree or
	// chat folder, which is often not the folder the session was opened from.
	// It showed "Failed to Load Page" for a file that existed elsewhere.
	assert.ok(handler.length > 0);
	assert.match(handler, /this\.canvasPathFor\(requested\)/);
	// ...which starts from the same lookup the other deliverables use.
	assert.match(
		chat.slice(
			chat.indexOf("private canvasPathFor"),
			chat.indexOf("private noteDeliverableFile"),
		),
		/this\.deliverablePath\(requested\)/,
	);
	assert.doesNotMatch(handler, /this\.draft\.workspaceRoot/);
});

test("the path helper tries the chat folder and branch worktree before the opened folder", () => {
	const helper = chat.slice(
		chat.indexOf("private deliverablePath"),
		chat.indexOf("private noteDeliverableFile"),
	);
	const order = [
		"this.chatFolderPath",
		"this.draft.activeWorktreeRoot",
		"this.draft.workspaceRoot",
	].map((name) => helper.indexOf(name));
	assert.ok(order.every((i) => i >= 0));
	assert.deepEqual(
		order,
		[...order].sort((a, b) => a - b),
	);
	assert.match(helper, /existsSync\(candidate\)/);
});

test("a link to a file made in another checkout opens that file", () => {
	// The chat's folders may not hold the file at all (a build script wrote it in
	// another checkout): the files it made are listed under their full paths.
	assert.match(handler, /this\.canvasPathFor\(requested\)/);
	const finder = chat.slice(
		chat.indexOf("private canvasPathFor"),
		chat.indexOf("private noteDeliverableFile"),
	);
	assert.match(finder, /this\.madeForYou\(\)\.find/);
	assert.match(finder, /item\.path\.endsWith\(`\/\$\{tail\}`\)/);
	assert.match(finder, /existsSync\(item\.path\)/);
	// Not for an address that climbs out of the folder it was written in.
	assert.match(finder, /tail\.startsWith\("\.\."\)/);
});

test("a reopened chat still looks in the place it works", () => {
	const helper = chat.slice(
		chat.indexOf("private deliverablePath"),
		chat.indexOf("private canvasPathFor"),
	);
	assert.match(helper, /this\.workLocationDraft\.workLocation\?\.path/);
});
