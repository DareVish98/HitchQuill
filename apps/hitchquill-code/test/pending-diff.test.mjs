import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	pendingDiff,
	routeAgentEvent,
} from "../extension/media/multi-chat-ui.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const tile = { id: "s", status: "running" };
const preview = {
	type: "edit_preview",
	preview: { requestId: "r1", path: "docs/api.md" },
};

test("a tile offers Preview, Apply and Reject only for an edit still waiting for a decision", () => {
	// An edit that ran without asking (Unrestricted, Accept edits) sends a preview
	// and no approval: nothing to decide, so no buttons (Apply was an error).
	const ran = routeAgentEvent([tile], {
		sessionId: "s",
		runId: "run",
		event: preview,
	})[0];
	assert.equal(ran.diff.requestId, "r1");
	assert.equal(pendingDiff(ran), undefined);
	// One that asked: the approval for the same request makes it a pending edit.
	const asked = routeAgentEvent([ran], {
		sessionId: "s",
		runId: "run",
		event: { type: "approval_request", requestId: "r1", reason: "Edit" },
	})[0];
	assert.equal(pendingDiff(asked)?.path, "docs/api.md");
	// An approval for some other request is not it.
	const other = routeAgentEvent([ran], {
		sessionId: "s",
		runId: "run",
		event: { type: "approval_request", requestId: "r2", reason: "Run" },
	})[0];
	assert.equal(pendingDiff(other), undefined);
	// Decided, it is gone, and so is the stale preview.
	const decided = routeAgentEvent([asked], {
		sessionId: "s",
		runId: "run",
		event: { type: "approval", requestId: "r1", decision: "approved" },
	})[0];
	assert.equal(pendingDiff(decided), undefined);
	assert.equal(decided.diff, undefined);
	assert.equal(pendingDiff({}), undefined);
});

test("the grid draws and acts on only a pending edit, and the host agrees", () => {
	const grid = read("../extension/media/workspace.js");
	assert.match(grid, /needsYou\(item\) \|\| pendingDiff\(item\)/);
	assert.match(
		grid,
		/if \(pendingDiff\(item\)\) card\.append\(diffBox\(item\)\);/,
	);
	assert.match(grid, /if \(pendingDiff\(item\)\) \{\s*const identity/);
	const host = read("../extension/src/multiChat.ts");
	assert.match(host, /private pendingDiff\(sessionId: string\)/);
	assert.match(host, /diff: this\.pendingDiff\(session\.id\)/);
	// the host refuses a click on anything else, and forgets a decided one
	assert.match(
		host,
		/const pending = this\.pendingDiff\(message\.sessionId\);/,
	);
	assert.match(
		host,
		/if \(state\.diff\?\.requestId === event\.requestId\) state\.diff = undefined;/,
	);
});
