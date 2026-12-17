import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

// The chat's own function, compiled and run against fake settings.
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

test("the output reserve is automatic unless someone chose a number", () => {
	// Not sent, so the daemon uses the model's own output limit, up to 32,000.
	// At 8,192 tokens, thinking included, a reply that wrote a long file was cut
	// off in the middle of its tool call.
	assert.equal("reservedOutputTokens" in limits({}), false, "unset");
	assert.equal(
		"reservedOutputTokens" in limits({ reservedOutputTokens: 0 }),
		false,
		"0 means automatic",
	);
	// Earlier builds saved their default into people's settings, so 8192 is in
	// many of them without anyone having chosen it.
	assert.equal(
		"reservedOutputTokens" in limits({ reservedOutputTokens: 8192 }),
		false,
		"the old default saved in settings is read as automatic",
	);
});

test("a number someone did choose is honoured", () => {
	assert.equal(
		limits({ reservedOutputTokens: 16_000 }).reservedOutputTokens,
		16_000,
	);
	assert.equal(
		limits({ reservedOutputTokens: 8191 }).reservedOutputTokens,
		8191,
	);
});

test("the setting says 0 is automatic and accepts it", () => {
	const manifest = JSON.parse(
		readFileSync(new URL("../extension/package.json", import.meta.url), "utf8"),
	);
	const setting =
		manifest.contributes.configuration.properties[
			"hitchquill.context.reservedOutputTokens"
		];
	assert.equal(setting.default, 0);
	assert.equal(setting.minimum, 0);
	assert.match(
		setting.description,
		/0 \(the default\) uses the model's own output limit/,
	);
	const setup = readFileSync(
		new URL("../extension/src/productSetup.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		setup,
		/"hitchquill\.context\.reservedOutputTokens": \[0, 1_000_000\]/,
	);
});

test("a tool call cut off at the output limit is explained, to the model and the person", () => {
	const provider = readFileSync(
		new URL("../../agent-daemon/src/provider.ts", import.meta.url),
		"utf8",
	);
	assert.match(provider, /cut off at the output limit/);
	assert.match(provider, /Send the content in smaller calls instead/);
	assert.match(provider, /was cut off or malformed/);
	// The write tool says how long a call may be.
	assert.match(provider, /Keep one call under about 12,000 characters/);
});
