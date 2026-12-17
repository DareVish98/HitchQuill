import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const extension = JSON.parse(
	await readFile(new URL("../extension/package.json", import.meta.url), "utf8"),
);
const rpc = await readFile(
	new URL("../extension/src/rpc.ts", import.meta.url),
	"utf8",
);
const implementation = await readFile(
	new URL("../../../packages/harness-opencode/src/index.ts", import.meta.url),
	"utf8",
);

test("OpenCode is a discoverable opt-in harness, and its bash/edit/write calls are gated by approval rather than fully open", () => {
	assert.equal(
		extension.contributes.configuration.properties["hitchquill.harness.default"]
			.default,
		"native",
	);
	assert.ok(
		extension.contributes.configuration.properties[
			"hitchquill.harness.default"
		].enum.includes("opencode"),
	);
	assert.ok(
		extension.contributes.commands.some(
			(command) => command.command === "hitchquill.configureOpenCode",
		),
	);
	assert.match(rpc, /HITCHQUILL_DEFAULT_HARNESS/);
	assert.match(rpc, /HITCHQUILL_OPENCODE_MODEL/);
	// bash/edit/write are enabled but require "ask" (routed through HitchQuill's
	// own approval UI as a "harness"-owned broker proposal — see
	// executionOwner in HarnessToolProposal) rather than running unchecked;
	// everything not yet brokered (task, webfetch, websearch, ...) stays
	// denied outright.
	assert.match(implementation, /bash:\s*"ask"/);
	assert.match(implementation, /edit:\s*"ask"/);
	assert.match(implementation, /write:\s*"ask"/);
	assert.match(implementation, /task:\s*"deny"/);
	assert.match(implementation, /webfetch:\s*"deny"/);
	assert.match(implementation, /websearch:\s*"deny"/);
	assert.match(implementation, /directTools: false/);
	assert.doesNotMatch(implementation, /apiKey\s*:/);
});
