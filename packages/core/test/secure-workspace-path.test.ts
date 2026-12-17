import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CheckpointStore, secureWorkspacePath } from "../src/index.js";

describe("secureWorkspacePath with a symlinked workspace root", () => {
	it("accepts an absolute path that reaches the workspace through the link, even for a file that does not exist yet", async () => {
		const real = await realpath(await mkdtemp(join(tmpdir(), "swp-real-")));
		const link = `${real}-link`;
		await symlink(real, link);
		await mkdir(join(real, "docs"));
		await expect(
			secureWorkspacePath(link, join(link, "docs", "new.xlsx")),
		).resolves.toBe(join(real, "docs", "new.xlsx"));
	});

	it("still refuses paths that are really outside", async () => {
		const real = await realpath(await mkdtemp(join(tmpdir(), "swp-in-")));
		const other = await realpath(await mkdtemp(join(tmpdir(), "swp-out-")));
		await expect(
			secureWorkspacePath(real, join(other, "x.txt")),
		).rejects.toThrow(/outside the workspace/);
		await expect(secureWorkspacePath(real, "../x.txt")).rejects.toThrow(
			/outside the workspace/,
		);
	});
});

describe("secureWorkspacePath and links whose target does not exist yet", () => {
	const setup = async () => {
		const ws = await realpath(await mkdtemp(join(tmpdir(), "swp-dang-ws-")));
		const outside = await realpath(
			await mkdtemp(join(tmpdir(), "swp-dang-out-")),
		);
		return { ws, outside };
	};

	it("refuses a dangling link that points outside, and anything under it", async () => {
		const { ws, outside } = await setup();
		await symlink(join(outside, "new.txt"), join(ws, "dangling"));
		await symlink(join(outside, "missingdir", "x"), join(ws, "dangling2"));
		await expect(secureWorkspacePath(ws, "dangling")).rejects.toThrow(
			/escapes workspace through a symlink/,
		);
		await expect(secureWorkspacePath(ws, "dangling2")).rejects.toThrow(
			/escapes workspace through a symlink/,
		);
		await expect(secureWorkspacePath(ws, "dangling/sub")).rejects.toThrow(
			/escapes workspace through a symlink/,
		);
	});

	it("follows a chain of missing links and a relative target out of the workspace", async () => {
		const { ws, outside } = await setup();
		await symlink(join(outside, "x"), join(ws, "b"));
		await symlink("b", join(ws, "a"));
		await symlink(
			"../../../../../../../../../../../../tmp/zz-nope",
			join(ws, "rel"),
		);
		await expect(secureWorkspacePath(ws, "a")).rejects.toThrow(/symlink/);
		await expect(secureWorkspacePath(ws, "rel")).rejects.toThrow(/symlink/);
	});

	it("still allows a dangling link that stays inside the workspace", async () => {
		const { ws } = await setup();
		await symlink(join(ws, "later.txt"), join(ws, "inside"));
		await expect(secureWorkspacePath(ws, "inside")).resolves.toBe(
			join(ws, "inside"),
		);
	});

	it("checkpoint restore never writes through a link to somewhere else", async () => {
		const { ws, outside } = await setup();
		const store = new CheckpointStore(join(ws, ".cp"), ws);
		await writeFile(join(ws, "f.txt"), "original");
		const checkpoint = await store.create(["f.txt"]);
		await rm(join(ws, "f.txt"));
		// The file's place now holds a link to a file that is not there yet.
		await symlink(join(outside, "created.txt"), join(ws, "f.txt"));
		await expect(store.restore(checkpoint)).rejects.toThrow(/symlink/);
		await expect(
			readFile(join(outside, "created.txt"), "utf8"),
		).rejects.toThrow();
	});

	it("checkpoint restore replaces an inside link with the file", async () => {
		const { ws } = await setup();
		const store = new CheckpointStore(join(ws, ".cp"), ws);
		await writeFile(join(ws, "f.txt"), "original");
		const checkpoint = await store.create(["f.txt"]);
		await rm(join(ws, "f.txt"));
		await writeFile(join(ws, "other.txt"), "keep");
		await symlink(join(ws, "other.txt"), join(ws, "f.txt"));
		await store.restore(checkpoint);
		expect(await readFile(join(ws, "f.txt"), "utf8")).toBe("original");
		expect(await readFile(join(ws, "other.txt"), "utf8")).toBe("keep");
	});
});
