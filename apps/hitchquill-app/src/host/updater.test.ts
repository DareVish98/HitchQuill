import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	bundleOf,
	swapScript,
	type UpdateCandidate,
	UpdateInstaller,
	type UpdateState,
} from "./updater.js";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function candidate(
	content: Buffer,
	over: Partial<UpdateCandidate["artifact"]> = {},
) {
	return {
		version: "2.0.1",
		sequence: 41,
		artifact: {
			name: "hitchquill-app-macos-arm64.zip",
			component: "hitchquill-app",
			platform: "darwin",
			architecture: "arm64",
			url: "https://updates.example.test/v1/updates/assets/2.0.1/hitchquill-app-macos-arm64.zip",
			sha256: createHash("sha256").update(content).digest("hex"),
			size: content.byteLength,
			...over,
		},
	} satisfies UpdateCandidate;
}

function installer(
	content: Buffer,
	appBundle: string | null = "/Applications/HitchQuill.app",
) {
	const dir = mkdtempSync(join(tmpdir(), "hq-updater-"));
	made.push(dir);
	const runs: string[][] = [];
	const states: UpdateState[] = [];
	const scripts: string[] = [];
	let quits = 0;
	const it = new UpdateInstaller({
		fetch: (async () => new Response(new Uint8Array(content))) as typeof fetch,
		dir,
		appBundle: appBundle ?? undefined,
		async run(command, args) {
			runs.push([command, ...args]);
			// "Unpacks" a HitchQuill.app where ditto was told to.
			if (command === "ditto")
				mkdirSync(join(args[3] ?? "", "HitchQuill.app"), { recursive: true });
		},
		spawnDetached: (script) => scripts.push(script),
		pid: 4242,
		quit: () => {
			quits++;
		},
		changed: (state) => states.push(state),
	});
	return { it, dir, runs, states, scripts, quits: () => quits };
}

describe("the app's updater", () => {
	it("finds the .app a packaged binary runs from", () => {
		expect(
			bundleOf("/Applications/HitchQuill.app/Contents/MacOS/HitchQuill"),
		).toBe("/Applications/HitchQuill.app");
		expect(bundleOf("/usr/local/bin/node")).toBeUndefined();
	});

	it("downloads, checks and unpacks a build, then restarts into it", async () => {
		const zip = Buffer.from("a signed build");
		const { it: updater, dir, runs, states, scripts, quits } = installer(zip);
		await updater.prepare(candidate(zip));
		expect(updater.current()).toEqual({ status: "ready", version: "2.0.1" });
		expect(updater.ready()).toEqual({ version: "2.0.1", sequence: 41 });
		expect(runs[0]).toEqual([
			"ditto",
			"-x",
			"-k",
			join(dir, "2.0.1.zip"),
			join(dir, "2.0.1"),
		]);
		expect(runs[1]).toEqual([
			"codesign",
			"--verify",
			"--deep",
			"--strict",
			join(dir, "2.0.1", "HitchQuill.app"),
		]);
		expect(states.at(0)).toMatchObject({ status: "downloading" });
		updater.restart();
		expect(quits()).toBe(1);
		expect(scripts[0]).toContain("kill -0 4242");
		expect(scripts[0]).toContain("CURRENT='/Applications/HitchQuill.app'");
		expect(scripts[0]).toContain(
			`NEXT='${join(dir, "2.0.1", "HitchQuill.app")}'`,
		);
	});

	it("refuses a download that is not the signed build", async () => {
		const { it: updater, runs } = installer(Buffer.from("something else"));
		await expect(
			updater.prepare(candidate(Buffer.from("a signed build!!"))),
		).rejects.toThrow(/size|match/);
		expect(updater.current()).toMatchObject({
			status: "failed",
			version: "2.0.1",
		});
		expect(runs).toEqual([]);
		expect(() => updater.restart()).toThrow("No update is ready");
	});

	it("only a copy installed as an app replaces itself", async () => {
		const zip = Buffer.from("a signed build");
		const { it: updater } = installer(zip, null);
		await expect(updater.prepare(candidate(zip))).rejects.toThrow(
			/can't update itself/,
		);
		expect(updater.current().status).toBe("unsupported");
	});

	it("never takes an update over plain HTTP", async () => {
		const zip = Buffer.from("a signed build");
		const { it: updater } = installer(zip);
		await expect(
			updater.prepare(
				candidate(zip, { url: "http://updates.example.test/x.zip" }),
			),
		).rejects.toThrow(/HTTPS/);
	});

	it("keeps the running app when the new one cannot be moved in", () => {
		const root = mkdtempSync(join(tmpdir(), "hq-swap-"));
		made.push(root);
		const current = join(root, "HitchQuill.app");
		mkdirSync(join(current, "Contents"), { recursive: true });
		const script = swapScript({
			pid: 999_999_999,
			current,
			next: join(root, "missing", "HitchQuill.app"),
			backup: join(root, "previous.app"),
		}).replace(/\nopen .*\n$/, "\n");
		expect(spawnSync("bash", ["-c", script]).status).toBe(0);
		expect(spawnSync("test", ["-d", join(current, "Contents")]).status).toBe(0);
	});
});
