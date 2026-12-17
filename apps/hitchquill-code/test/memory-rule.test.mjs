import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(
	new URL("../extension/src/memoryRule.ts", import.meta.url),
	"utf8",
);
const compiled = transformSync(source, {
	loader: "ts",
	format: "cjs",
	target: "node20",
}).code;
const module = { exports: {} };
new Function("module", "exports", compiled)(module, module.exports);
const { memoryRuleDecision, prepareMemoryRule } = module.exports;

test("memory promotion turns edited text into one bounded rule", () => {
	assert.equal(
		prepareMemoryRule("  - Keep MR descriptions concise. \n  "),
		"- Keep MR descriptions concise.",
	);
	assert.throws(() => prepareMemoryRule("short"));
	assert.throws(() => prepareMemoryRule("x".repeat(501)));
});

test("memory promotion avoids duplicate and over-budget personal rules", () => {
	const rule = prepareMemoryRule("No routine Jira progress updates.");
	assert.equal(
		memoryRuleDecision(`# Memory\n${rule.toUpperCase()}`, rule, true),
		"duplicate",
	);
	assert.equal(memoryRuleDecision("x".repeat(3_990), rule, true), "full");
	assert.equal(memoryRuleDecision("x".repeat(3_990), rule, false), "append");
	assert.equal(memoryRuleDecision("# Memory\n", rule, true), "append");
});
