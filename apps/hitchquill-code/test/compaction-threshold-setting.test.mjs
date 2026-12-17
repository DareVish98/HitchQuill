import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

// The chat panel sent its compaction threshold with every prompt, so the
// daemon read the default as the person's own trigger and never compacted the
// chat at its working size (150K): one chat started turns at 198-221K tokens.
const source = readFileSync(
	new URL("../extension/src/chat.ts", import.meta.url),
	"utf8",
);
const start = source.indexOf("const LEGACY_RESERVED_OUTPUT_TOKENS");
const end = source.indexOf(
	"/** The example buttons on a new chat's empty state. */",
);
assert.ok(start >= 0 && end > start);
const compiled = transformSync(source.slice(start, end), { loader: "ts" }).code;

function limits(settings) {
	return runInNewContext(`${compiled}\nconfiguredContextLimits()`, {
		vscode: {
			workspace: {
				getConfiguration: () => ({
					get: (key, fallback) => (key in settings ? settings[key] : fallback),
				}),
			},
		},
	});
}

test("the default threshold, and the old default saved in settings, are not sent", () => {
	assert.equal("compactionThresholdPercent" in limits({}), false, "unset");
	assert.equal(
		"compactionThresholdPercent" in limits({ compactionThresholdPercent: 65 }),
		false,
		"the default",
	);
	// Earlier builds saved their defaults, 80 among them, into settings.
	assert.equal(
		"compactionThresholdPercent" in limits({ compactionThresholdPercent: 80 }),
		false,
		"the old default",
	);
	// The rest of what the panel sends is unchanged.
	assert.equal(limits({}).strategy, "auto");
	assert.equal(limits({}).targetPostCompactionTokens, 16_000);
});

test("a threshold someone did choose is sent", () => {
	assert.equal(
		limits({ compactionThresholdPercent: 50 }).compactionThresholdPercent,
		50,
	);
	assert.equal(
		limits({ compactionThresholdPercent: 90 }).compactionThresholdPercent,
		90,
	);
});

test("the setting says what its default does", () => {
	const manifest = JSON.parse(
		readFileSync(new URL("../extension/package.json", import.meta.url), "utf8"),
	);
	const setting =
		manifest.contributes.configuration.properties[
			"hitchquill.context.compactionThresholdPercent"
		];
	assert.equal(setting.default, 65);
	assert.match(setting.description, /working size instead \(150K tokens/);
	assert.match(setting.description, /80, the old default/);
});
