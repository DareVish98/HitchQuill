import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A name used in a webview script that does not exist is a ReferenceError the
// first time that line runs. In the chat page a stray `section.append(label)`
// ran while the page started, so nothing after it did: no message could be
// sent. The released app's smoke test caught it; this catches it first, for
// every script the webviews load.

const media = fileURLToPath(new URL("../extension/media/", import.meta.url));
const root = fileURLToPath(new URL("../../../", import.meta.url));

test("no webview script uses a name that is not declared", () => {
	const scripts = readdirSync(media)
		.filter((name) => name.endsWith(".js") || name.endsWith(".mjs"))
		.map((name) => `apps/hitchquill-code/extension/media/${name}`);
	let output = "";
	try {
		output = execFileSync(
			"npx",
			[
				"biome",
				"lint",
				"--only=correctness/noUndeclaredVariables",
				"--reporter=json",
				"--max-diagnostics=200",
				...scripts,
			],
			{ cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
	} catch (error) {
		// Biome exits non-zero when it reports a problem; its report is on stdout.
		output = String(error.stdout ?? "");
	}
	const report = JSON.parse(output.slice(output.indexOf("{")));
	const unexpected = (report.diagnostics ?? [])
		.map((item) => ({
			file: item.location?.path?.file,
			message: String(item.description ?? item.message ?? ""),
		}))
		// The webview host supplies this one global.
		.filter((item) => !/acquireVsCodeApi/.test(item.message));
	assert.deepEqual(unexpected, []);
});
