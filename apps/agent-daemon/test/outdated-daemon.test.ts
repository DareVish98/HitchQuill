import { describe, expect, it } from "vitest";
import { installedBuild } from "../src/supervisor.js";

describe("a daemon that outlived an update", () => {
	const file =
		"/Applications/HitchQuill Code.app/x/extensions/hitchquill/daemon/hitchquill-agent.mjs";
	const manifest = (version: string, name = "hitchquill") =>
		JSON.stringify({ name, version });

	it("is outdated once the files it runs from belong to another version", () => {
		let onDisk = manifest("1.2.5");
		const build = installedBuild(file, () => onDisk);
		expect(build.outdated()).toBe(false);
		onDisk = manifest("1.2.7");
		expect(build.outdated()).toBe(true);
	});

	it("is never outdated where there is no extension next to it", () => {
		const build = installedBuild(file, () => {
			throw new Error("ENOENT");
		});
		expect(build.outdated()).toBe(false);
		const other = installedBuild(file, () =>
			manifest("1.0.0", "something-else"),
		);
		expect(other.outdated()).toBe(false);
	});

	it("reads the package.json one level above the daemon directory", () => {
		const seen: string[] = [];
		installedBuild(file, (path) => {
			seen.push(path);
			return manifest("1.2.5");
		});
		expect(seen[0]).toBe(
			"/Applications/HitchQuill Code.app/x/extensions/hitchquill/package.json",
		);
	});
});
