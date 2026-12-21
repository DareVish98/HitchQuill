import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const update = readFileSync(
	join(here, "..", "extension", "src", "updateService.ts"),
	"utf8",
);

test("a build download that drops part way asks for the rest instead of failing", () => {
	// The 277 MB build is cut off by a proxy after about 16 seconds; a single
	// plain download then ends in "terminated" every time.
	assert.match(update, /private async fetchResumable\(/);
	assert.match(update, /range: `bytes=\$\{have\}-`/);
	assert.match(update, /response\.status === 206/);
	assert.match(update, /flags: resumed \? "a" : "w"/);
	assert.match(update, /await this\.fetchResumable\(\s*artifact,\s*temporary,/);
});

test("a server that ignores Range gets a clean start, not a corrupted append", () => {
	assert.match(update, /have > 0 && !resumed\) await rm\(temporary/);
});

test("the status bar shows the release version; a click opens the card with the actions", () => {
	const extension = readFileSync(
		join(here, "..", "extension", "src", "extension.ts"),
		"utf8",
	);
	const manifest = JSON.parse(
		readFileSync(join(here, "..", "extension", "package.json"), "utf8"),
	);
	// A status bar item beside the provider one, showing v<version>; a newer
	// known version is shown on the item itself.
	assert.match(update, /`v\$\{version\}`/);
	assert.match(update, /\$\{newer\} available/);
	// A click opens a card with the actions attached to the item (no list
	// dialog): the editor's own "show the tooltip" command, which the editor
	// patched below recognises for an extension's item.
	assert.match(update, /statusItem\.command = "statusBar\.entry\.showTooltip"/);
	const editor = (path) =>
		readFileSync(
			join(here, "..", "..", "..", "vendor", "code-oss", "src", path),
			"utf8",
		);
	const mainThread = editor("vs/workbench/api/browser/mainThreadStatusBar.ts");
	assert.match(
		mainThread,
		/if \(command\?\.id === ShowTooltipCommand\.id\) \{\s*command = ShowTooltipCommand;/,
	);
	// Only HitchQuill's version item is click-only; every other item keeps its hover.
	const item = editor("vs/workbench/browser/parts/statusbar/statusbarItem.ts");
	assert.match(item, /function clickOnlyHoverDelegate\(/);
	assert.match(
		item,
		/entry\.command === ShowTooltipCommand && entry\.extensionId === 'hitchquill-dev\.hitchquill' && entry\.name === 'HitchQuill: version'/,
	);
	assert.match(update, /private hoverCard\(/);
	assert.match(update, /"hitchquill\.checkForUpdates"/);
	// "Update to X" downloads at once; it must not run a check that raises a
	// second banner behind the card.
	assert.match(update, /"hitchquill\.installUpdate"/);
	// A downloaded update restarts from the card without a check or a question,
	// and a second download of the same build cannot stand in the way.
	assert.match(update, /ready \? "hitchquill\.restartToUpdate"/);
	assert.match(
		update,
		/offerMacRestart\(staged\.version, staged\.path, true\)/,
	);
	assert.match(update, /if \(manual && !quiet && !install\)/);
	// The restart does not wait on the detached daemons (they outlive a quit and
	// held it for 60 s); it stops them once the app is gone.
	assert.match(update, /grep -v hitchquill-agent\.mjs/);
	assert.match(
		update,
		/pkill -TERM -f "\$APP\/Contents\/\.\*hitchquill-agent\.mjs"/,
	);
	// The card's own check shows its answer in the card: no banner either.
	assert.match(update, /"hitchquill\.checkFromCard"/);
	assert.match(update, /this\.quiet = quiet \|\| install;/);
	assert.match(
		update,
		/manual && !this\.quiet\)\s*void vscode\.window\.showInformationMessage\(\s*"HitchQuill Code is up to date/,
	);
	assert.match(update, /if \(install\) \{[^}]*await this\.download\(/);
	assert.match(update, /command:hitchquill\.versionNotes/);
	assert.match(update, /command:hitchquill\.versionSettings/);
	// The card's own actions are links, not a list dialog; the version picker is
	// its own flow, behind one of them (see update-versions.test.mjs).
	assert.equal((update.match(/showQuickPick\(/g) ?? []).length, 1);
	for (const id of ["hitchquill.versionNotes", "hitchquill.versionSettings"]) {
		assert.match(
			extension,
			new RegExp(`command\\("${id.replace(".", "\\.")}"`),
		);
		assert.ok(manifest.contributes.commands.some((c) => c.command === id));
	}
	// The card can only run commands it names.
	assert.match(update, /enabledCommands/);
	// What the last check found is remembered, so the card does not ask the server.
	assert.match(update, /status: "available"/);
	assert.match(update, /status: "up-to-date"/);
	assert.match(update, /status: "failed"/);
});

test("updates are checked every 10 minutes and a version is announced once", () => {
	const manifest = JSON.parse(
		readFileSync(join(here, "..", "extension", "package.json"), "utf8"),
	);
	const setting =
		manifest.contributes.configuration.properties[
			"hitchquill.updates.checkIntervalMinutes"
		];
	assert.equal(setting.default, 10);
	assert.ok(setting.minimum >= 5, "never hammer the update server");
	assert.match(update, /get<number>\("checkIntervalMinutes", 10\)/);
	// Every automatic check would otherwise show the same toast again.
	// One window announces it: of several that find it together, the first to
	// claim the version in the shared state does.
	assert.match(
		update,
		/else if \(!\(await this\.state\.claim\(NOTIFIED_KEY, manifest\.version\)\)\)/,
	);
	// The old hours setting is gone, not left half-working.
	assert.doesNotMatch(update, /checkIntervalHours/);
});

test("a download shows progress, in a notification and on the status bar item", () => {
	// Clicking Download used to show nothing until the restart question.
	assert.match(update, /private async downloadWithProgress\(/);
	assert.match(update, /ProgressLocation\.Notification/);
	assert.match(update, /title: `Downloading HitchQuill Code \$\{version\}`/);
	assert.match(
		update,
		/Downloading \$\{downloading\.version\} · \$\{downloading\.percent\}%/,
	);
	// The count comes from the bytes written, resumed ones included.
	assert.match(update, /let seen = resumed \? have : 0/);
	// The progress ends with the file, before the restart question.
	assert.match(
		update,
		/await this\.downloadWithProgress\(manifest\.version, artifact, temporary\)/,
	);
});

test("the restart counts the app as back only when it stays up, and logs what it does", () => {
	// The new app started and quit three seconds later with status 0. The script
	// stopped at the first sight of its process, so it never tried again.
	assert.match(update, /alive \|\| break/);
	// The crashpad handler lingers ~60s after the app quits; it must not hold the swap.
	assert.match(update, /grep -v chrome_crashpad_handler/);
	assert.match(
		update,
		/pkill -f "\$APP\/Contents\/\.\*chrome_crashpad_handler"/,
	);
	assert.match(update, /for TRY in 1 2 3 4 5 6 7 8; do/);
	assert.match(
		update,
		/elif \[ "\$TRY" = 2 \]; then open -n --stdout "\$APPLOG"/,
	);
	// From the third try the executable itself is started, and its output kept.
	assert.match(
		update,
		/"\$APP\/Contents\/MacOS\/HitchQuill Code" >> "\$APPLOG"/,
	);
	assert.match(update, /app output so far:/);
	assert.match(update, /a process appeared; checking that it stays up/);
	assert.match(update, /sleep 15/);
	assert.match(update, /it exited within 15s/);
	assert.match(update, /say "gave up: the app did not stay up"/);
	// Not the old shortcut: success on the first sight of a process.
	assert.doesNotMatch(
		update,
		/MacOS\/" >\/dev\/null; then say "the app is running"; exit 0; fi\n\s+done/,
	);
	assert.match(update, /install\.log/);
});

test("the status bar does not call the running version available", () => {
	// "1.0.6 is available" was remembered from before the update, so right after
	// updating to 1.0.6 the item read "v1.0.6 · 1.0.6 available".
	assert.match(update, /function isNewerVersion\(a: string, b: string\)/);
	// One rule for "newer" in the app: the update decision's own, in which a
	// beta is older than its release (a dotted-number split got that wrong).
	assert.match(update, /return isNewerSemver\(a, b\);/);
	assert.doesNotMatch(update, /split\(\/\[\.-\]\/\)/);
	assert.match(update, /private lastCheck\(\): LastCheck \| undefined/);
	assert.match(update, /const last = this\.lastCheck\(\);/);
	assert.match(
		update,
		/isNewerVersion\(last\.latest, this\.currentVersion\(\)\)/,
	);
});

test("the extracted update is removed with rm, and a staged update is offered again at launch", () => {
	// fs.rm inside Electron cannot delete node_modules.asar, so a second click
	// failed with ENOTEMPTY on the folder the first click extracted.
	assert.match(update, /execFileAsync\("\/bin\/rm", \["-rf", staging\]\)/);
	assert.doesNotMatch(update, /await rm\(staging/);
	assert.match(update, /private async offerStagedAtLaunch\(\)/);
	assert.match(
		update,
		/setTimeout\(\(\) => void this\.offerStagedAtLaunch\(\), 8_000\)/,
	);
});

test("the restart runs as a launchd job, records its context, and retries with a clean environment", () => {
	// A restart started as a child of the old app relaunched an app that quit
	// within seconds, from a shell it never did; the cause was not found.
	assert.match(update, /private async startRestartScript\(script: string\)/);
	assert.match(update, /"bootstrap",\s*`gui\/\$\{uid\}`/);
	assert.match(update, /<key>LimitLoadToSessionType<\/key><string>Aqua/);
	// Falls back to a detached child when launchctl refuses.
	assert.match(update, /spawn\("\/bin\/bash", \[script\], \{ detached: true/);
	// What it runs in, and what the system said about each failed launch.
	assert.match(update, /say "context: ppid=\$PPID/);
	assert.match(update, /launchctl managername/);
	assert.match(update, /\/usr\/bin\/log show --start "\$TRIED_AT"/);
	assert.match(update, /nohup env -i HOME="\$HOME"/);
});

test("a second restart request cannot delete the app the first one unpacked", () => {
	// The card's "Restart to update" ran rm -rf on the folder the open "Restart
	// now" prompt was about to install; the delete failed halfway and the prompt
	// installed a gutted app over the working one.
	assert.match(update, /private stageMacApp\(/);
	assert.match(
		update,
		/const pending = this\.stagingByZip\.get\(zip\);\s*if \(pending\) return pending;/,
	);
	// A finished unpacking is reused, not deleted and redone.
	assert.match(
		update,
		/const ready = await unpackedMacApp\(staging, name\);[\s\S]*?\.extracted[\s\S]*?return ready;/,
	);
	// offerMacRestart no longer clears the folder itself.
	const offer = update.slice(
		update.indexOf("private async offerMacRestart("),
		update.indexOf("private async startRestartScript("),
	);
	assert.doesNotMatch(offer.split("const script")[0], /\/bin\/rm/);
	assert.match(offer, /await this\.stageMacApp\(zip, bundle, version\)/);
});

test("the install script never replaces the app with an incomplete one", () => {
	const bundleChecks = readFileSync(
		join(here, "..", "extension", "src", "macBundle.ts"),
		"utf8",
	);
	assert.match(bundleChecks, /export async function macBundleComplete\(/);
	assert.match(bundleChecks, /Contents\/MacOS\/\$\{name\}/);
	assert.match(bundleChecks, /Electron Framework\.framework/);
	// It checks, unpacks again from the verified zip if needed, and otherwise
	// leaves the installed app alone.
	assert.match(update, /complete\(\) \{/);
	assert.match(update, /unpacking it again from the download/);
	assert.match(update, /ditto -x -k "\$ZIP" "\$STAGING"/);
	assert.match(update, /keeping the installed app/);
	// The swap, which discards the old app, only runs inside that check.
	const script = update.slice(update.indexOf("if complete; then"));
	assert.ok(
		script.indexOf('mv "$APP" "$APP.previous"') >= 0 &&
			script.indexOf('mv "$APP" "$APP.previous"') <
				script.indexOf("keeping the installed app"),
	);
	// If clearing an old folder fails, it unpacks beside it.
	assert.match(update, /app-\$\{Date\.now\(\)\}/);
});

test('a toast left unanswered cannot leave a check running, so "Update to X" always starts', () => {
	// The announcement of a new version was awaited inside the check. A toast
	// that slid into the notification center never resolves, so the check stayed
	// in flight and every click on the card's "Update to X" returned that
	// pending check and did nothing.
	const run = update.slice(
		update.indexOf("private async runCheck("),
		update.indexOf("private async announce("),
	);
	assert.match(run, /void this\.announce\(manifest, artifact, message,/);
	assert.doesNotMatch(run, /await \(urgent \|\| rollingBack/);
	assert.match(update, /private async announce\(/);
	// An install request waits for a running check, with a limit, and goes on.
	const check = update.slice(
		update.indexOf("async check("),
		update.indexOf("private downloadingElsewhere"),
	);
	assert.match(check, /if \(!install\) return this\.checkInFlight;/);
	assert.match(check, /Promise\.race\(\[[\s\S]*?15_000/);
});

test("while a downloaded build unpacks the status bar and card say so, and offer no restart", () => {
	// The build is 875 MB and takes several seconds to unpack. The card offered
	// "Restart to update" from the moment it was verified, so a click in that gap
	// did nothing visible.
	assert.match(update, /const PREPARING_KEY = "hitchquill\.update\.preparing"/);
	assert.match(update, /`\$\(sync~spin\) Unpacking \$\{preparing\.version\}…`/);
	assert.match(
		update,
		/Unpacking \$\{preparing\}…\*\* Restart will be offered in a moment\./,
	);
	assert.match(update, /"\$\(sync~spin\) Preparing to restart…"/);
	// It is announced for exactly as long as the unpacking runs, shared with the
	// other windows, and cleared however it ends.
	const stage = update.slice(
		update.indexOf("private stageMacApp("),
		update.indexOf("private async offerMacRestart("),
	);
	assert.match(stage, /this\.preparing = version;/);
	assert.match(stage, /\.update\(PREPARING_KEY, \{/);
	assert.match(
		stage,
		/finally \{\s*this\.preparing = undefined;[\s\S]*?update\(PREPARING_KEY, undefined\)/,
	);
	// A restart asked for from a window that is not the one unpacking waits.
	assert.match(update, /is still being unpacked in another window/);
});

test("a check from the card shows the card again when it found something new", () => {
	const extension = readFileSync(
		join(here, "..", "extension", "src", "extension.ts"),
		"utf8",
	);
	// The card is routed through checkFromCard, not straight to check().
	assert.match(
		extension,
		/"hitchquill\.checkFromCard",\s*\(\) => updates\.checkFromCard\(\)/,
	);
	assert.match(update, /async checkFromCard\(\): Promise<void>/);
	// Re-shown only when the status or the version found changed.
	assert.match(
		update,
		/before\?\.status === after\?\.status && before\?\.latest === after\?\.latest/,
	);
	assert.match(update, /executeCommand\("statusBar\.entry\.showTooltip"\)/);
});
