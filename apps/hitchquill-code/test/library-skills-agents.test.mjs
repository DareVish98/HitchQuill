import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const library = await readFile(
	new URL("../extension/media/library.js", import.meta.url),
	"utf8",
);

test("Skills splits what needs a trust review from what is ready, and says so once", () => {
	assert.match(library, /"Needs a trust review"/);
	assert.match(library, /section\("Ready"/);
	// The per-row repeat of the same sentence is gone.
	assert.match(
		library,
		/const TRUST_DIAGNOSTIC = \/\^skill trust has not been reviewed/,
	);
	assert.match(library, /reviewing && TRUST_DIAGNOSTIC\.test/);
	// A review-needed row is not painted as an error.
	assert.match(library, /tone: invalid \? "fail" : undefined/);
});

test("a skill row shows where it lives in words, under its description", () => {
	assert.match(library, /function skillOrigin\(skill\)/);
	assert.match(library, /"Personal"/);
	assert.match(library, /"Project"/);
	assert.match(library, /lib-row-sub lib-clamp/);
});

test("Agents explains itself and puts what is working first, past runs last", () => {
	assert.match(library, /Agents are helpers HitchQuill runs in the background/);
	const agents = library.slice(library.indexOf("function renderAgents"));
	assert.ok(
		agents.indexOf('"Working now"') < agents.indexOf('"Available agents"'),
	);
	assert.ok(
		agents.indexOf('"Available agents"') < agents.indexOf('"Past runs"'),
	);
	// The top-bar button that duplicated "New custom agent" is gone.
	assert.doesNotMatch(library, /button\("Custom agents…"/);
});
