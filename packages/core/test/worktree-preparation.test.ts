import { execFileSync } from "node:child_process";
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
import { afterEach, describe, expect, it } from "vitest";
import { resolveRules, WorktreeManager } from "../src/index.js";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true });
});
function git(root: string, ...args: string[]) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}
async function fixture() {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "hitchquill-prepared-worktree-")),
	);
	roots.push(root);
	git(root, "init", "-q");
	git(root, "config", "user.name", "Test");
	git(root, "config", "user.email", "test@example.com");
	await mkdir(join(root, ".hitchquill", "rules"), { recursive: true });
	await mkdir(join(root, "src"));
	await writeFile(
		join(root, "instructions.txt"),
		"Committed repository policy",
	);
	await symlink("instructions.txt", join(root, "AGENTS.md"));
	await writeFile(join(root, "src", "AGENTS.md"), "Nested policy");
	await writeFile(join(root, ".hitchquill", "rules", "team.md"), "Team policy");
	await writeFile(join(root, "guide.txt"), "Project guidance");
	await writeFile(
		join(root, ".hitchquill", "knowledge.json"),
		JSON.stringify([{ path: "guide.txt", triggers: ["guide"] }]),
	);
	await writeFile(join(root, "src", "app.ts"), "committed source");
	git(root, "add", ".");
	git(root, "commit", "-qm", "initial");
	await writeFile(
		join(root, "instructions.txt"),
		"Uncommitted policy must not leak into isolated checkout",
	);
	return { root, manager: new WorktreeManager(root) };
}

describe("instruction-first worktree checkout", () => {
	it("resolves instruction targets through symlinked parent directories", async () => {
		const { root, manager } = await fixture();
		await mkdir(join(root, "policy-only"));
		await writeFile(
			join(root, "policy-only", "rules.txt"),
			"Policy reached through two symbolic links",
		);
		await symlink("policy-only", join(root, "links"));
		await rm(join(root, "AGENTS.md"));
		await symlink("links/rules.txt", join(root, "AGENTS.md"));
		git(root, "add", ".");
		git(root, "commit", "-qm", "linked policy parent");
		const { path } = await manager.prepare("linked-parent");
		expect(
			(await resolveRules({ workspaceRoot: path, targetPath: "." })).map(
				(rule) => rule.content,
			),
		).toContain("Policy reached through two symbolic links");
		await expect(readFile(join(path, "src", "app.ts"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		await manager.completeCheckout(path);
	});

	it("loads directory-aliased policies and a symlinked knowledge manifest before source checkout", async () => {
		const { root, manager } = await fixture();
		await mkdir(join(root, "policy", "rules"), { recursive: true });
		await writeFile(
			join(root, "policy", "rules", "security.mdc"),
			"Directory-linked required policy",
		);
		await symlink("policy", join(root, ".cursor"));
		await mkdir(join(root, "github-policy"));
		await writeFile(
			join(root, "github-policy", "copilot-instructions.md"),
			"Copilot policy",
		);
		await symlink("github-policy", join(root, ".github"));
		await mkdir(join(root, "config"));
		await writeFile(
			join(root, "config", "knowledge.json"),
			JSON.stringify([{ path: "guide.txt", triggers: ["guide"] }]),
		);
		await rm(join(root, ".hitchquill", "knowledge.json"));
		await symlink(
			"../config/knowledge.json",
			join(root, ".hitchquill", "knowledge.json"),
		);
		git(root, "add", ".");
		git(root, "commit", "-qm", "policy aliases");
		const { path } = await manager.prepare("aliases");
		const rules = await resolveRules({ workspaceRoot: path, targetPath: "." });
		expect(rules.map((rule) => rule.content)).toEqual(
			expect.arrayContaining([
				"Directory-linked required policy",
				"Copilot policy",
			]),
		);
		expect(await readFile(join(path, "guide.txt"), "utf8")).toBe(
			"Project guidance",
		);
		await expect(readFile(join(path, "src", "app.ts"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		await manager.completeCheckout(path);
	});

	it("handles abort with buffered checkout input without an unhandled pipe error", async () => {
		const { root, manager } = await fixture();
		const { path } = await manager.prepare("buffered-abort");
		const marker = git(
			path,
			"rev-parse",
			"--git-path",
			"hitchquill-checkout-pending.json",
		);
		await writeFile(
			marker,
			JSON.stringify(
				Array.from(
					{ length: 25000 },
					(_, n) => `pending-${n}-${"x".repeat(64)}.ts`,
				),
			),
		);
		await expect(
			manager.completeCheckout(path, AbortSignal.abort()),
		).rejects.toThrow();
		// The socket error arrives after the child process's AbortError.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(await manager.pendingCheckout(path)).toBeDefined();
		expect(git(root, "rev-parse", "--is-inside-work-tree")).toBe("true");
	});

	it("loads committed instructions including symlink targets before the remaining source", async () => {
		const { root, manager } = await fixture();
		const prepared = await manager.prepare("first");
		expect(await readFile(join(prepared.path, "AGENTS.md"), "utf8")).toBe(
			"Committed repository policy",
		);
		expect(await readFile(join(prepared.path, "guide.txt"), "utf8")).toBe(
			"Project guidance",
		);
		const rules = await resolveRules({
			workspaceRoot: prepared.path,
			targetPath: "src",
		});
		expect(rules.map((rule) => rule.content)).toEqual(
			expect.arrayContaining([
				"Committed repository policy",
				"Nested policy",
				"Team policy",
			]),
		);
		await expect(
			readFile(join(prepared.path, "src", "app.ts")),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(prepared.files).toContain("src/app.ts");
		expect(await manager.pendingCheckout(prepared.path)).toBeDefined();
		await manager.completeCheckout(prepared.path);
		expect(await readFile(join(prepared.path, "src", "app.ts"), "utf8")).toBe(
			"committed source",
		);
		expect(await manager.pendingCheckout(prepared.path)).toBeUndefined();
		expect(git(prepared.path, "status", "--porcelain")).toBe("");
		expect(await readFile(join(root, "instructions.txt"), "utf8")).toContain(
			"Uncommitted policy",
		);
	});
	it("preserves files a person changes while the rest of the tree is preparing", async () => {
		const { manager } = await fixture();
		const { path } = await manager.prepare("preserve");
		await writeFile(join(path, "instructions.txt"), "person's policy edit");
		await writeFile(join(path, "src", "app.ts"), "person's code edit");
		await manager.completeCheckout(path);
		expect(await readFile(join(path, "instructions.txt"), "utf8")).toBe(
			"person's policy edit",
		);
		expect(await readFile(join(path, "src", "app.ts"), "utf8")).toBe(
			"person's code edit",
		);
	});
	it("keeps interrupted checkout resumable and refuses moving or discarding it", async () => {
		const { root, manager } = await fixture();
		const { path } = await manager.prepare("resume");
		await expect(manager.remove(path, { discard: true })).rejects.toThrow(
			"still preparing",
		);
		await expect(
			manager.rename(path, "moved", {
				baseCommit: git(root, "rev-parse", "HEAD"),
				canRename: true,
			}),
		).rejects.toThrow("still preparing");
		await expect(
			manager.completeCheckout(path, AbortSignal.abort()),
		).rejects.toThrow();
		const restarted = new WorktreeManager(root);
		expect(await restarted.pendingCheckout(path)).toBeDefined();
		await restarted.completeCheckout(path);
		expect(await restarted.pendingCheckout(path)).toBeUndefined();
		expect(await readFile(join(path, "src", "app.ts"), "utf8")).toBe(
			"committed source",
		);
	});
});
