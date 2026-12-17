// usage.ts is transpiled on its own in some tests and handed a `require` that
// knows the editor. It now imports the shared pricing module, so those tests
// get it the same way: this file's exports are what `@hitchquill/core/pricing` is.
import { readFile } from "node:fs/promises";
import { transformSync } from "esbuild";

const source = await readFile(
	new URL("../../../packages/core/src/pricing.ts", import.meta.url),
	"utf8",
);
const module = { exports: {} };
new Function(
	"module",
	"exports",
	transformSync(source, {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code,
)(module, module.exports);

export const pricingModule = module.exports;

// `@hitchquill/core/usage-audit`: the Usage page's cost rule, shared with
// `hqai usage`. It imports the pricing module above.
const auditSource = await readFile(
	new URL("../../../packages/core/src/usage-audit.ts", import.meta.url),
	"utf8",
);
const auditModule = { exports: {} };
const nodeRequire = (await import("node:module")).createRequire(
	import.meta.url,
);
new Function(
	"require",
	"module",
	"exports",
	transformSync(auditSource, {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code,
)(
	(name) => (name === "./pricing.js" ? pricingModule : nodeRequire(name)),
	auditModule,
	auditModule.exports,
);

export const usageAuditModule = auditModule.exports;
