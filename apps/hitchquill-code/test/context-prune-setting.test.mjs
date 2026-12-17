import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const pkg = JSON.parse(read("../extension/package.json"));
const rpc = read("../extension/src/rpc.ts");

test("hitchquill.cost.contextPrune turns shortening of old tool results off", () => {
	const properties = []
		.concat(pkg.contributes.configuration)
		.reduce((all, section) => ({ ...all, ...(section.properties ?? {}) }), {});
	const setting = properties["hitchquill.cost.contextPrune"];
	assert.deepEqual(setting.enum, ["auto", "off"]);
	assert.equal(setting.default, "auto");
	// It reaches the daemon as HITCHQUILL_CONTEXT_PRUNE.
	assert.match(rpc, /HITCHQUILL_CONTEXT_PRUNE:/);
	assert.match(rpc, /"contextPrune", "auto"\) === "off"/);
});
