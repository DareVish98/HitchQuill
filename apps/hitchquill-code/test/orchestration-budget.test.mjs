import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

const offer = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read("../extension/src/orchestrationOffer.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports, require);
	return module.exports;
})();

test("a typed spend limit is dollars, above zero, or empty for none", () => {
	assert.equal(offer.parseSpendLimit(""), undefined);
	assert.equal(offer.parseSpendLimit("   "), undefined);
	assert.equal(offer.parseSpendLimit(undefined), undefined);
	assert.equal(offer.parseSpendLimit("15"), 15);
	assert.equal(offer.parseSpendLimit("$12.5"), 12.5);
	assert.equal(offer.parseSpendLimit("12.345"), 12.35);
	for (const bad of ["0", "-3", "abc", "10001", "NaN"])
		assert.equal(offer.parseSpendLimit(bad), undefined, bad);
	// Empty is fine; a number that is not usable is explained.
	assert.equal(offer.spendLimitProblem(""), undefined);
	assert.equal(offer.spendLimitProblem("20"), undefined);
	assert.match(offer.spendLimitProblem("abc"), /between 1 and 10,000/);
	assert.match(offer.spendLimitProblem("0"), /leave it empty/);
});

test("the form offers the limit to developers, records it on the parent, and tells the parent", () => {
	const multi = read("../extension/src/multiChat.ts");
	// A developer's form only: a business window has no dollars to set.
	assert.match(
		multi,
		/\.\.\.\(business\s*\?\s*\[\]\s*:\s*\[\s*\{\s*id: "budgetUsd",\s*label: "Spend limit \(\$\)"/,
	);
	assert.match(multi, /const budgetUsd = parseSpendLimit\(form\?\.budgetUsd\)/);
	assert.match(
		multi,
		/\.\.\.\(budgetUsd \? \{ orchestrationBudgetUsd: budgetUsd \} : \{\}\)/,
	);
	assert.match(multi, /The user set a spend limit of \$\$\{budgetUsd\}/);
	assert.match(multi, /the orchestration is stopped: every run ends/);
});

test("the view shows the cost against the limit, and when it is reached", () => {
	const page =
		read("../extension/media/orchestration.js") +
		read("../extension/media/orchestration-ui.mjs");
	assert.match(page, /function costLine\(cost, limit\)/);
	assert.match(page, /costLine\(data\.cost, data\.budgetUsd\)/);
	assert.match(page, /of \$\{usd\(Number\(limit\)\)\} limit/);
	assert.match(page, /limit reached: the orchestration was stopped/);
	const multi = read("../extension/src/multiChat.ts");
	assert.match(
		multi,
		/budgetUsd:\s*Number\(parent\?\.contextMetadata\?\.orchestrationBudgetUsd\)/,
	);
});

test("developers' parents are told to work out the toolchain once and pass it to every child", () => {
	assert.match(offer.TOOLCHAIN_GUIDANCE, /fresh worktree/);
	assert.match(offer.TOOLCHAIN_GUIDANCE, /check once, yourself/);
	assert.match(
		offer.TOOLCHAIN_GUIDANCE,
		/put those commands in every child's prompt/,
	);
	// Not for the business edition, which has no repository.
	const multi = read("../extension/src/multiChat.ts");
	assert.match(multi, /\$\{business \? "" : TOOLCHAIN_GUIDANCE\}/);
});
