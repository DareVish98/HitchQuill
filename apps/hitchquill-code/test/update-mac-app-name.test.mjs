import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { unpackedMacApp } from "../extension/src/macBundle.ts";

const here = dirname(fileURLToPath(import.meta.url));
const update = readFileSync(
	join(here, "..", "extension", "src", "updateService.ts"),
	"utf8",
);

/** A minimal app bundle that passes macBundleComplete. */
function fakeApp(staging, name) {
	const app = join(staging, `${name}.app`);
	mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
	mkdirSync(
		join(app, "Contents", "Frameworks", "Electron Framework.framework"),
		{ recursive: true },
	);
	writeFileSync(join(app, "Contents", "MacOS", name), "");
	writeFileSync(join(app, "Contents", "Info.plist"), "");
	return app;
}

test("an update unpacks fine when the running app has another name than the zip's", async () => {
	// The running copy was HitchQuill.app; the release zip holds
	// HitchQuill Code.app. Looking under the running name found nothing and the
	// update said "could not be prepared" every time.
	const staging = mkdtempSync(join(tmpdir(), "hq-staging-"));
	const zipApp = fakeApp(staging, "HitchQuill Code");
	assert.equal(await unpackedMacApp(staging, "HitchQuill.app"), zipApp);
	assert.equal(await unpackedMacApp(staging, "HitchQuill Code.app"), zipApp);
});

test("an incomplete or missing unpacked app is never offered", async () => {
	const empty = mkdtempSync(join(tmpdir(), "hq-staging-"));
	assert.equal(await unpackedMacApp(empty, "HitchQuill.app"), undefined);
	assert.equal(
		await unpackedMacApp(join(empty, "missing"), "HitchQuill.app"),
		undefined,
	);
	const broken = mkdtempSync(join(tmpdir(), "hq-staging-"));
	mkdirSync(join(broken, "HitchQuill Code.app", "Contents"), {
		recursive: true,
	});
	assert.equal(await unpackedMacApp(broken, "HitchQuill.app"), undefined);
});

test("with more than one app unpacked, the one named like the running app is used", async () => {
	const staging = mkdtempSync(join(tmpdir(), "hq-staging-"));
	fakeApp(staging, "Other");
	const running = fakeApp(staging, "HitchQuill");
	assert.equal(await unpackedMacApp(staging, "HitchQuill.app"), running);
});

test("the install script checks the new app by its own name and moves it onto the running path", () => {
	const stage = update.slice(
		update.indexOf("private stageMacApp("),
		update.indexOf("private async offerMacRestart("),
	);
	assert.match(stage, /const fresh = await unpackedMacApp\(staging, name\);/);
	assert.doesNotMatch(stage, /path\.join\(staging, name\)/);
	assert.match(
		update,
		/FRESH_NAME=\$\{JSON\.stringify\(path\.basename\(fresh, "\.app"\)\)\}/,
	);
	assert.match(update, /\[ -x "\$FRESH\/Contents\/MacOS\/\$FRESH_NAME" \]/);
	assert.match(update, /mv "\$FRESH" "\$APP"/);
});
