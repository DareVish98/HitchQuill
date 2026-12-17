import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(
	new URL("../extension/src/chatTitle.ts", import.meta.url),
	"utf8",
);
const compiled = transformSync(source, {
	loader: "ts",
	format: "cjs",
	target: "node20",
}).code;
const module = { exports: {} };
new Function("module", "exports", compiled)(module, module.exports);
const { mergeRequestNumber, titleWithMergeRequestNumber } = module.exports;

const prompt =
	"Can you review this MR?\nhttps://gitlab.example.com/acme/beacon/-/merge_requests/2772";

test("a GitLab MR URL gives the title its exact MR number", () => {
	assert.equal(mergeRequestNumber(prompt), "2772");
	assert.equal(
		titleWithMergeRequestNumber("Review beacon merge request", prompt),
		"Review beacon MR !2772",
	);
	assert.equal(
		titleWithMergeRequestNumber("Review Beacon MR !2772", prompt),
		"Review Beacon MR !2772",
	);
	assert.equal(
		titleWithMergeRequestNumber("Review Beacon MR 2773", prompt),
		"Review Beacon MR !2772",
	);
	assert.equal(
		titleWithMergeRequestNumber("Investigate Beacon changes", prompt),
		"Investigate Beacon changes · MR !2772",
	);
});

test("unrelated links and ambiguous multiple MRs do not force an identifier", () => {
	assert.equal(
		titleWithMergeRequestNumber(
			"Review merge request",
			"See https://example.com/issues/2772",
		),
		"Review merge request",
	);
	assert.equal(
		mergeRequestNumber(
			`${prompt}\nhttps://gitlab.example.com/group/repo/-/merge_requests/2773`,
		),
		undefined,
	);
});
