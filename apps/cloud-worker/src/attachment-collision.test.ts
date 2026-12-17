import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packBundle } from "@hitchquill/core/task-bundle";
import { expect, it } from "vitest";
import { BundleWorkspaceProvider } from "./bundle-workspace.js";

it("keeps attached private files away from tracked attachment paths", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-attachment-audit-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	try {
		git("init", "-q");
		await mkdir(join(root, "attachments"));
		await writeFile(join(root, "attachments", "notes.txt"), "public fixture");
		git("add", "-A");
		git(
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-qm",
			"initial",
		);
		const { data } = packBundle([
			{ path: "notes.txt", data: Buffer.from("PRIVATE_ATTACHMENT") },
		]);
		const provider = new BundleWorkspaceProvider({
			control: {
				async downloadBundle() {
					return data;
				},
				async uploadOutputs() {},
			},
		});
		const attached = await provider.attach({
			runId: "run",
			repositoryPath: root,
		});
		const privateFolder = (await readdir(root)).find((name) =>
			name.startsWith("attachments-"),
		);
		expect(privateFolder).toBeDefined();
		expect(
			await readFile(join(root, privateFolder!, "notes.txt"), "utf8"),
		).toBe("PRIVATE_ATTACHMENT");
		expect(attached.note).toContain(join(root, privateFolder!));
		git("add", "-A");
		expect(git("diff", "--cached", "--name-only")).toBe("");
		expect(git("show", ":attachments/notes.txt")).toBe("public fixture");
		expect(await readFile(join(root, "attachments", "notes.txt"), "utf8")).toBe(
			"public fixture",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
