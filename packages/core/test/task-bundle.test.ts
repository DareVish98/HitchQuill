import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
	BUNDLE_MAX_FILES,
	BundleError,
	bundleFromPlan,
	extractBundle,
	formatBytes,
	inspectBundle,
	looksLikeSecretFile,
	normalizeBundlePath,
	packBundle,
	planBundle,
	planProblem,
} from "../src/task-bundle.js";

const file = (path: string, text: string, mode?: number) => ({
	path,
	data: Buffer.from(text),
	...(mode ? { mode } : {}),
});

describe("bundle paths", () => {
	it("keeps a plain relative path", () => {
		expect(normalizeBundlePath("a/b//c.txt")).toBe("a/b/c.txt");
	});

	it("refuses anything that could leave the folder or be read as something else", () => {
		for (const bad of [
			"",
			"/etc/passwd",
			"C:/x",
			"../x",
			"a/../../x",
			"a/./b",
			"a\\b",
			"a\0b",
		])
			expect(() => normalizeBundlePath(bad), JSON.stringify(bad)).toThrow(
				BundleError,
			);
	});
});

describe("packing and inspecting", () => {
	it("round-trips files, and makes the same bytes for the same files", () => {
		const files = [
			file("notes/b.md", "second"),
			file("a.txt", "first"),
			file("run.sh", "echo hi", 0o755),
		];
		const one = packBundle(files);
		const two = packBundle([...files].reverse());
		expect(one.sha256).toBe(two.sha256);
		expect(one.entries.map((entry) => entry.path)).toEqual([
			"a.txt",
			"notes/b.md",
			"run.sh",
		]);
		const checked = inspectBundle(one.data);
		expect(checked.entries).toEqual(one.entries);
		expect(checked.uncompressedBytes).toBe(5 + 6 + 7);
	});

	it("handles a path longer than 100 characters", () => {
		const long = `${"d".repeat(60)}/${"e".repeat(60)}/file.txt`;
		const packed = packBundle([file(long, "x")]);
		expect(inspectBundle(packed.data).entries[0]?.path).toBe(long);
	});

	it("refuses a path that cannot be stored, and a file twice", () => {
		expect(() => packBundle([file("x".repeat(400), "x")])).toThrow(
			/too long a path/,
		);
		expect(() => packBundle([file("a", "1"), file("a", "2")])).toThrow(/twice/);
	});

	it("refuses too many files, too large a file and too much in all", () => {
		expect(() =>
			packBundle([file("a", "1"), file("b", "2")], { maxFiles: 1 }),
		).toThrow(/more than the 1/);
		expect(() =>
			packBundle([file("a", "x".repeat(2_000))], { maxFileBytes: 1_000 }),
		).toThrow(/over/);
		expect(() =>
			packBundle([file("a", "x".repeat(600)), file("b", "y".repeat(600))], {
				maxUncompressedBytes: 1_000,
			}),
		).toThrow(/more than a task can bring/);
		expect(BUNDLE_MAX_FILES).toBeGreaterThan(1_000);
	});

	it("refuses what is not a bundle", () => {
		expect(() => inspectBundle(Buffer.from("plain text"))).toThrow(
			/not a gzip file/,
		);
		expect(() => inspectBundle(gzipSync(Buffer.from("not a tar")))).toThrow(
			BundleError,
		);
		expect(() =>
			inspectBundle(packBundle([file("a", "1")]).data, {
				maxCompressedBytes: 10,
			}),
		).toThrow(/a task can bring up to/);
	});

	it("refuses a small archive that expands past the limit", () => {
		const big = packBundle([file("a", "0".repeat(50_000))]);
		expect(big.data.length).toBeLessThan(1_000);
		expect(() =>
			inspectBundle(big.data, { maxUncompressedBytes: 10_000 }),
		).toThrow(BundleError);
	});

	it("refuses a link, a device or a path that climbs out, written by someone else", () => {
		// Build the tar by hand, as a client that is not HitchQuill might.
		const packed = packBundle([file("a.txt", "hello")]);
		const corrupt = (change: (tar: Buffer) => void) => {
			const tar = Buffer.from(gunzipSync(packed.data));
			change(tar);
			return gzipSync(tar);
		};
		const rewrite = (tar: Buffer, at: number, value: string) => {
			tar.write(value, at, "latin1");
			tar.fill(0x20, 148, 156);
			let sum = 0;
			for (let i = 0; i < 512; i++) sum += tar[i] ?? 0;
			tar.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
		};
		expect(() =>
			inspectBundle(corrupt((tar) => rewrite(tar, 156, "2"))),
		).toThrow(/link or a special file/);
		expect(() =>
			inspectBundle(corrupt((tar) => rewrite(tar, 0, "../escape\0\0\0"))),
		).toThrow(/climbs out/);
		expect(() =>
			inspectBundle(corrupt((tar) => rewrite(tar, 0, "/abs\0\0\0\0\0"))),
		).toThrow(/absolute/);
		// A header whose check does not add up is damage, not a file.
		expect(() =>
			inspectBundle(
				corrupt((tar) => {
					tar[0] = (tar[0] ?? 0) ^ 0xff;
				}),
			),
		).toThrow(/damaged/);
	});
});

describe("unpacking", () => {
	it("writes the files, keeps whether one can run, and gives nobody else access", async () => {
		const dir = await mkdtemp(join(tmpdir(), "bundle-out-"));
		try {
			const packed = packBundle([
				file("a/b/c.txt", "deep"),
				file("run.sh", "echo", 0o755),
			]);
			await extractBundle(packed.data, join(dir, "work"));
			expect(await readFile(join(dir, "work/a/b/c.txt"), "utf8")).toBe("deep");
			const plain = (await stat(join(dir, "work/a/b/c.txt"))).mode & 0o777;
			const runs = (await stat(join(dir, "work/run.sh"))).mode & 0o777;
			expect(plain).toBe(0o600);
			expect(runs).toBe(0o700);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("never writes outside the folder it was given", async () => {
		const dir = await mkdtemp(join(tmpdir(), "bundle-out-"));
		try {
			const tar = Buffer.from(
				gunzipSync(packBundle([file("ok.txt", "x")]).data),
			);
			tar.write("../evil.txt\0", 0, "latin1");
			tar.fill(0x20, 148, 156);
			let sum = 0;
			for (let i = 0; i < 512; i++) sum += tar[i] ?? 0;
			tar.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
			await expect(
				extractBundle(gzipSync(tar), join(dir, "work")),
			).rejects.toThrow(BundleError);
			await expect(stat(join(dir, "evil.txt"))).rejects.toThrow();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("choosing what to send", () => {
	const tree = async () => {
		const dir = await mkdtemp(join(tmpdir(), "bundle-plan-"));
		await mkdir(join(dir, "digest/.claude"), { recursive: true });
		await mkdir(join(dir, "digest/node_modules/pkg"), { recursive: true });
		await mkdir(join(dir, "digest/build"), { recursive: true });
		await mkdir(join(dir, "other"), { recursive: true });
		await mkdir(join(dir, ".ssh"), { recursive: true });
		await writeFile(join(dir, "digest/PROMPT.md"), "do it");
		await writeFile(join(dir, "digest/run_sql.py"), "print(1)");
		await writeFile(join(dir, "digest/.env"), "TOKEN=abc");
		await writeFile(join(dir, "digest/.env.example"), "TOKEN=");
		await writeFile(join(dir, "digest/server.pem"), "key");
		await writeFile(join(dir, "digest/node_modules/pkg/index.js"), "x");
		await writeFile(join(dir, "digest/build/out.js"), "x");
		await writeFile(join(dir, "digest/big.bin"), Buffer.alloc(3_000));
		await writeFile(join(dir, "other/readme.md"), "other");
		await writeFile(join(dir, ".ssh/id_rsa"), "private");
		await symlink(join(dir, "digest/PROMPT.md"), join(dir, "digest/link.md"));
		return dir;
	};

	it("lists what goes and what stays behind, and why", async () => {
		const dir = await tree();
		try {
			const plan = await planBundle([join(dir, "digest")], {
				maxFileBytes: 2_000,
			});
			expect(plan.base).toBe(dir);
			expect(plan.files.map((f) => f.path)).toEqual([
				"digest/.env.example",
				"digest/PROMPT.md",
				"digest/run_sql.py",
			]);
			const left = Object.fromEntries(
				plan.left.map((item) => [item.path, item.reason]),
			);
			expect(left).toMatchObject({
				"digest/.env": "secret",
				"digest/server.pem": "secret",
				"digest/node_modules": "dependencies or build output",
				"digest/build": "dependencies or build output",
				"digest/big.bin": "too large",
				"digest/link.md": "link",
			});
			expect(planProblem(plan)).toBeUndefined();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("never takes a credential folder, even one chosen by name", async () => {
		const dir = await tree();
		try {
			const plan = await planBundle([join(dir, ".ssh"), join(dir, "other")]);
			expect(plan.files.map((f) => f.path)).toEqual(["other/readme.md"]);
			expect(plan.left).toContainEqual({ path: ".ssh", reason: "secret" });
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("names chosen files and folders from their common parent", async () => {
		const dir = await tree();
		try {
			const plan = await planBundle([
				join(dir, "digest/PROMPT.md"),
				join(dir, "other"),
			]);
			expect(plan.files.map((f) => f.path)).toEqual([
				"digest/PROMPT.md",
				"other/readme.md",
			]);
			const packed = await bundleFromPlan(plan);
			expect(inspectBundle(packed.data).entries.map((e) => e.path)).toEqual([
				"digest/PROMPT.md",
				"other/readme.md",
			]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps build folders when asked (a task's own outputs)", async () => {
		const dir = await tree();
		try {
			const plan = await planBundle([join(dir, "digest")], {
				base: join(dir, "digest"),
				skipBuildFolders: false,
				maxFileBytes: 2_000,
			});
			expect(plan.files.map((f) => f.path)).toContain("build/out.js");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("says in plain words when a choice cannot be sent", async () => {
		const dir = await tree();
		try {
			const none = await planBundle([join(dir, ".ssh")]);
			expect(planProblem(none)).toMatch(/None of the chosen files/);
			const plan = await planBundle([join(dir, "digest")], {
				maxFileBytes: 2_000,
			});
			expect(planProblem(plan, { maxUncompressedBytes: 10 })).toMatch(
				/a task can bring up to/,
			);
			const cut = await planBundle([join(dir, "digest")], {
				maxFileBytes: 2_000,
				maxVisited: 3,
			});
			expect(cut.truncated).toBe(true);
			expect(planProblem(cut)).toMatch(/more than/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("what looks like a secret", () => {
	it("catches the usual files and lets templates through", () => {
		for (const name of [
			".env",
			".env.local",
			".npmrc",
			".netrc",
			".pypirc",
			"id_rsa",
			"id_ed25519.pub",
			"server.pem",
			"signing.key",
			"store.p12",
			"credentials.json",
			"credentials",
			"secrets.yaml",
			"terraform.tfstate",
			"api.token",
			"token.json",
			"db-password.txt",
		])
			expect(looksLikeSecretFile(name), name).toBe(true);
		for (const name of [
			".env.example",
			".env.sample",
			"README.md",
			"tokenizer.py",
			"main.ts",
			"keyboard.md",
			"digest.sql",
		])
			expect(looksLikeSecretFile(name), name).toBe(false);
	});

	it("writes sizes people can read", () => {
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(2048)).toBe("2.0 KB");
		expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
		expect(formatBytes(30 * 1024 * 1024)).toBe("30 MB");
	});
});
