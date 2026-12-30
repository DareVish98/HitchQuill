import {
	lstat,
	mkdtemp,
	readlink,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkCliCommands } from "./cli-command.js";

describe("the hqai command", () => {
	let dir: string;
	let launcher: string;
	let bin: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "hq-cli-"));
		launcher = join(dir, "HitchQuill.app/Contents/Resources/app/dist/hqai");
		await import("node:fs/promises").then((fs) =>
			fs.mkdir(join(launcher, ".."), { recursive: true }),
		);
		await writeFile(launcher, "#!/bin/sh\n", { mode: 0o755 });
		bin = join(dir, "bin");
	});
	afterEach(() => rm(dir, { recursive: true, force: true }));

	it("links every name, takes over HitchQuill Code's, leaves others alone", async () => {
		await import("node:fs/promises").then((fs) => fs.mkdir(bin));
		await symlink(
			"/Applications/HitchQuill Code.app/Contents/Resources/app/extensions/hitchquill/cli/hqai",
			join(bin, "hqai"),
		);
		await writeFile(
			join(bin, "hitchq"),
			"#!/bin/sh\n# hitchquill-shim-version: 1\n",
		);
		await writeFile(join(bin, "hquill"), "#!/bin/sh\necho someone else\n");
		const results = await linkCliCommands(launcher, bin);
		expect(results.map((r) => [r.name, r.status])).toEqual([
			["hqai", "updated"],
			["hitchquill", "installed"],
			["hitchq", "updated"],
			["hquill", "foreign"],
		]);
		expect(await readlink(join(bin, "hqai"))).toBe(launcher);
		expect((await lstat(join(bin, "hquill"))).isSymbolicLink()).toBe(false);
		const again = await linkCliCommands(launcher, bin);
		expect(again[0]?.status).toBe("current");
	});

	it("does nothing when this build has no CLI", async () => {
		expect(await linkCliCommands(join(dir, "missing"), bin)).toEqual([]);
	});
});
