import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	canvasName,
	describeScheduledChange,
	looksLikeImagePath,
	mockupPage,
	unquotePath,
} from "../tui.js";
import {
	chatChanges,
	failureOf,
	jsonOf,
	parseDiff,
	patchOf,
	revertHunks,
} from "./app.js";

const DIFF = `diff --git a/a.txt b/a.txt
index 1111111..2222222 100644
--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
@@ -10,2 +10,3 @@
 ten
+ten and a half
 eleven
diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hello
`;

describe("parseDiff", () => {
	it("splits files and hunks and counts lines", () => {
		const files = parseDiff(DIFF);
		expect(files.map((file) => [file.path, file.status])).toEqual([
			["a.txt", "modified"],
			["new.txt", "added"],
		]);
		expect(files[0]?.hunks).toHaveLength(2);
		expect(files[0]?.added).toBe(2);
		expect(files[0]?.removed).toBe(1);
		expect(files[0]?.hunks[1]?.lines).toEqual([
			" ten",
			"+ten and a half",
			" eleven",
		]);
	});

	it("makes a patch of only the hunks asked for", () => {
		const [file] = parseDiff(DIFF);
		if (!file) throw new Error("no file");
		const patch = patchOf(file, [file.hunks[1] as never]);
		expect(patch).toContain("+++ b/a.txt");
		expect(patch).toContain("+ten and a half");
		expect(patch).not.toContain("+TWO");
	});
});

describe("revertHunks", () => {
	async function repo() {
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-changes-"));
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: dir, stdio: "pipe" });
		git("init", "-q");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "t");
		const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`);
		await writeFile(join(dir, "a.txt"), `${lines.join("\n")}\n`);
		git("add", ".");
		git("commit", "-qm", "base");
		lines[1] = "CHANGED 1";
		lines[15] = "CHANGED 15";
		await writeFile(join(dir, "a.txt"), `${lines.join("\n")}\n`);
		await writeFile(join(dir, "new.txt"), "brand new\n");
		return dir;
	}

	it("undoes one hunk and leaves the other", async () => {
		const dir = await repo();
		const files = await chatChanges(dir);
		const file = files.find((each) => each.path === "a.txt");
		expect(file?.hunks).toHaveLength(2);
		if (!file) return;
		const result = await revertHunks(
			dir,
			file,
			[file.hunks[0] as never],
			false,
		);
		expect(result.ok).toBe(true);
		const text = await readFile(join(dir, "a.txt"), "utf8");
		expect(text).toContain("line 1\n");
		expect(text).toContain("CHANGED 15");
	});

	it("lists a new file and removes it when all of it is undone", async () => {
		const dir = await repo();
		const files = await chatChanges(dir);
		const added = files.find((each) => each.path === "new.txt");
		expect(added?.status).toBe("added");
		if (!added) return;
		const result = await revertHunks(dir, added, added.hunks, true);
		expect(result.ok).toBe(true);
		await expect(readFile(join(dir, "new.txt"), "utf8")).rejects.toThrow();
	});

	it("diffs against a base commit, so committed work shows too", async () => {
		const dir = await repo();
		const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir })
			.toString()
			.trim();
		execFileSync("git", ["commit", "-qam", "more"], { cwd: dir });
		expect((await chatChanges(dir)).some((file) => file.path === "a.txt")).toBe(
			false,
		);
		expect(
			(await chatChanges(dir, base)).some((file) => file.path === "a.txt"),
		).toBe(true);
	});
});

describe("CLI output", () => {
	it("reads --json records and legacy JSON", () => {
		expect(
			jsonOf('{"schemaVersion":"1.0","kind":"result","data":{"taskId":"t1"}}'),
		).toEqual({ taskId: "t1" });
		expect(jsonOf('progress\n{"taskId":"t2"}')).toEqual({ taskId: "t2" });
		expect(jsonOf("")).toBeUndefined();
	});

	it("says why a command failed", () => {
		expect(
			failureOf({
				code: 1,
				stdout: "",
				stderr: '{"error":{"message":"HITCHQUILL_API_URL is required"}}',
			}),
		).toBe("HITCHQUILL_API_URL is required");
		expect(failureOf({ code: 1, stdout: "", stderr: "hqai: nope\n" })).toBe(
			"hqai: nope",
		);
	});
});

describe("chat helpers", () => {
	it("names a canvas as hqai canvas run takes it", () => {
		expect(canvasName("/w/canvases/sales-report.canvas.tsx")).toBe(
			"sales-report",
		);
	});

	it("cuts a mockup off from the network", () => {
		const page = mockupPage("<div>hi</div>", "Login <form>");
		expect(page).toContain("default-src 'none'");
		expect(page).toContain("<body><div>hi</div></body>");
		expect(page).toContain("Login &lt;form&gt;");
		const whole = mockupPage(
			"<html><head><style></style></head><body/></html>",
		);
		expect(whole.indexOf("Content-Security-Policy")).toBeLessThan(
			whole.indexOf("<style>"),
		);
	});

	it("knows a dropped image path", () => {
		expect(looksLikeImagePath("/Users/me/Desktop/shot.png")).toBe(true);
		expect(looksLikeImagePath("'/tmp/my shot.jpg'")).toBe(true);
		expect(looksLikeImagePath("look at shot.png please")).toBe(false);
		expect(looksLikeImagePath("/tmp/notes.txt")).toBe(false);
		expect(unquotePath("/tmp/my\\ shot.png")).toBe("/tmp/my shot.png");
	});

	it("says what a scheduled-task change would do", () => {
		expect(
			describeScheduledChange({
				action: "update",
				task: "Standup",
				name: "Daily standup",
				permissions: "read-only",
			}),
		).toBe(
			'Change the scheduled task "Standup": name to "Daily standup", permissions to read-only.',
		);
		expect(describeScheduledChange({ action: "delete", task: "X" })).toBe(
			'Delete the scheduled task "X".',
		);
	});
});
