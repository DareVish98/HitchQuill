import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadExtensionModule } from "./module-harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const update = readFileSync(
	join(here, "..", "extension", "src", "updateService.ts"),
	"utf8",
);

const APP = "/Applications/HitchQuill Code.app";
const CLI = `${APP}/Contents/Resources/app/extensions/hitchquill/cli`;
// What `pgrep -fl` listed while an update waited on a `hqai` command left
// open in a terminal (Warp): the app had quit, only the CLI and its daemon
// were left, and they held the restart for its whole wait.
const cliOnly = [
	`69110 ${APP}/Contents/MacOS/HitchQuill Code ${CLI}/index.js`,
	`69132 ${APP}/Contents/MacOS/HitchQuill Code ${CLI}/hitchquill-agent.js --registry /Users/me/.hitchquill/daemon/760b.json`,
	`80653 ${APP}/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --no-rate-limit`,
];
const appUp = [`79778 ${APP}/Contents/MacOS/HitchQuill Code`, ...cliOnly];

/** Runs one of the install script's checks with `pgrep` answering from a fixed
 * process list, the way macOS pgrep -f matches a pattern against command lines. */
function check(name, processes) {
	const dir = mkdtempSync(join(tmpdir(), "hitchquill-update-"));
	const listing = join(dir, "processes.txt");
	writeFileSync(listing, `${processes.join("\n")}\n`);
	const pgrep = join(dir, "pgrep");
	writeFileSync(
		pgrep,
		`#!/bin/bash\npattern="\${!#}"\ngrep -E -- "$pattern" ${JSON.stringify(listing)}\n`,
	);
	chmodSync(pgrep, 0o755);
	const lines = update
		.split("\n")
		.filter((line) => /^(CLI_DIR=|alive\(\)|app_running\(\))/.test(line));
	assert.equal(
		lines.length,
		3,
		"the script defines CLI_DIR, alive and app_running",
	);
	const script = [
		`APP=${JSON.stringify(APP)}`,
		...lines,
		`${name} && echo yes || echo no`,
	].join("\n");
	return execFileSync("/bin/bash", ["-c", script], {
		env: { PATH: `${dir}:/usr/bin:/bin` },
		encoding: "utf8",
	}).trim();
}

test("a hqai command open in a terminal does not hold the update's wait for the app to quit", () => {
	assert.equal(check("alive", cliOnly), "no");
	// The app itself still counts.
	assert.equal(check("alive", appUp), "yes");
});

test("a hqai command open in a terminal is not mistaken for the new app having started", () => {
	assert.equal(check("app_running", cliOnly), "no");
	assert.equal(check("app_running", appUp), "yes");
	assert.doesNotMatch(
		update,
		/if pgrep -f "\$APP\/Contents\/MacOS\/" >\/dev\/null; then/,
	);
});

test("the restart stops terminal hitchquill commands with the daemons, since their files are replaced", () => {
	assert.match(update, /pkill -TERM -f "\$CLI_DIR"/);
	assert.match(
		update,
		/pkill -TERM -f "\$APP\/Contents\/\.\*hitchquill-agent\.mjs"/,
	);
});

test("the restart prompt counts terminal hitchquill commands, not their daemons", async () => {
	const { runningTerminalCommands } =
		await loadExtensionModule("updateTerminals");
	assert.equal(
		await runningTerminalCommands(APP, async () => cliOnly.join("\n")),
		1,
	);
	assert.equal(
		await runningTerminalCommands(
			APP,
			async () => `79778 ${APP}/Contents/MacOS/HitchQuill Code`,
		),
		0,
	);
	// pgrep exits 1 when nothing matches.
	assert.equal(
		await runningTerminalCommands(APP, async () => {
			throw new Error("exit 1");
		}),
		0,
	);
});
