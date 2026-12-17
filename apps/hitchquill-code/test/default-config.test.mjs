import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) =>
	JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

// A default for a setting nobody registered cannot be written, so every new
// user's first launch logged a failure for it and the default never applied.
test("every organisation default is a setting the extension registers", () => {
	const defaults = read("../extension/config.json");
	const registered = new Set(
		Object.keys(
			read("../extension/package.json").contributes.configuration.properties,
		),
	);
	const unregistered = Object.keys(defaults).filter(
		(key) => !registered.has(key),
	);
	assert.deepEqual(unregistered, []);
});

test("an organisation default matches the type of the setting it fills", () => {
	const defaults = read("../extension/config.json");
	const properties = read("../extension/package.json").contributes.configuration
		.properties;
	const wrong = [];
	for (const [key, value] of Object.entries(defaults)) {
		const type = properties[key]?.type;
		if (!type) continue;
		const actual = Array.isArray(value)
			? "array"
			: value === null
				? "null"
				: typeof value;
		const expected = Array.isArray(type) ? type : [type];
		const ok = expected.some(
			(t) => t === actual || (t === "integer" && actual === "number"),
		);
		if (!ok) wrong.push(`${key}: ${actual}, expected ${expected.join("|")}`);
	}
	assert.deepEqual(wrong, []);
});

// The public build works for anyone: it names no organisation's workspace,
// asks for no sign-in, and leaves the provider to the first-run chooser (a
// provider written here would hide the chooser). An organisation's build sets
// these in its own config.json (HITCHQUILL_DISTRIBUTION_DIR, see code-oss-stage).
test("the shipped defaults belong to no organisation", () => {
	const defaults = read("../extension/config.json");
	assert.equal(defaults["hitchquill.provider.kind"], undefined);
	assert.equal(defaults["hitchquill.provider.databricksHost"], "");
	assert.equal(defaults["hitchquill.provider.databricksCliProfile"], "");
	assert.equal(defaults["hitchquill.provider.databricksSqlWarehouseId"], "");
	assert.equal(defaults["hitchquill.login.required"], false);
	assert.equal(defaults["hitchquill.updates.endpoint"], "");
});
