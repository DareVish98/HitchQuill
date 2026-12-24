import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repairBundle } from "./bundle-repair.js";

const mode = (path: string) => statSync(path).mode & 0o777;

describe("repairBundle", () => {
	it("gives the helper back its run permission and the plists their read", () => {
		const bundle = join(mkdtempSync(join(tmpdir(), "hq-bundle-")), "X.app");
		const contents = join(bundle, "Contents");
		const helper = join(contents, "Frameworks", "X Helper.app", "Contents");
		for (const dir of [join(contents, "MacOS"), join(helper, "MacOS")])
			mkdirSync(dir, { recursive: true });
		const files = {
			main: join(contents, "MacOS", "X"),
			plist: join(contents, "Info.plist"),
			helper: join(helper, "MacOS", "X Helper"),
			helperPlist: join(helper, "Info.plist"),
		};
		for (const path of Object.values(files)) writeFileSync(path, "x");
		chmodSync(files.main, 0o755);
		chmodSync(files.plist, 0o600);
		chmodSync(files.helper, 0o600);
		chmodSync(files.helperPlist, 0o600);
		const mended = repairBundle(bundle);
		expect(mended.sort()).toEqual(
			[files.plist, files.helper, files.helperPlist].sort(),
		);
		expect(mode(files.helper)).toBe(0o755);
		expect(mode(files.plist)).toBe(0o644);
		expect(mode(files.main)).toBe(0o755);
		expect(repairBundle(bundle)).toEqual([]);
	});
});
