import {
	access,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

// A business chat has no project, so its window opened in the home folder and
// a relative path or a command started there. The chat now works in a folder
// of its own, and anywhere else is still reachable by its full path.

function writing(otherPath: string) {
	return {
		async *complete() {
			yield {
				type: "tool_request" as const,
				request: {
					id: "w1",
					tool: "writeFile",
					path: "note.txt",
					content: "from a relative path\n",
				},
				reason: "write",
			};
			yield {
				type: "tool_request" as const,
				request: {
					id: "r1",
					tool: "run",
					command: process.execPath,
					args: [
						"-e",
						"require('fs').writeFileSync('ran.txt', 'from a command')",
					],
				},
				reason: "run",
			};
			// A full path elsewhere is still reachable.
			yield {
				type: "tool_request" as const,
				request: {
					id: "w2",
					tool: "writeFile",
					path: otherPath,
					content: "from a full path\n",
				},
				reason: "write elsewhere",
			};
			yield { type: "done" as const };
		},
	};
}

async function exists(path: string) {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

describe("a chat that works in its own folder", () => {
	it("starts relative paths and commands there, and still reaches a full path elsewhere", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-chat-folder-"));
		const home = join(root, "home");
		const hitchquill = join(root, "HitchQuill");
		const folder = join(hitchquill, "chat-2026-11-13-abc123");
		const elsewhere = join(root, "Documents", "report.txt");
		await mkdir(home, { recursive: true });
		await mkdir(folder, { recursive: true });
		await mkdir(join(root, "Documents"), { recursive: true });
		const messages: Array<{ id?: number; error?: unknown }> = [];
		const server = new AgentServer(
			writing(elsewhere) as never,
			(message) => messages.push(message as { id?: number; error?: unknown }),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: home,
				workFolderRoots: [hitchquill],
				commandPolicy: "always-run",
			},
		);
		try {
			await server.receive({
				jsonrpc: "2.0",
				id: 1,
				method: "session/prompt",
				params: {
					sessionId: "business-chat",
					runId: "run-1",
					prompt: "Write me some files",
					permissionMode: "unrestricted",
					contextMetadata: { workspaceRoot: folder },
				},
			});
			const store = Reflect.get(server, "sessions") as SessionStore;
			await waitFor(
				async () =>
					["completed", "failed"].includes(
						(await store.get("business-chat"))?.runs.at(-1)?.status ?? "",
					),
				{ intervalMs: 20 },
			);
			const run = (await store.get("business-chat"))?.runs.at(-1);
			expect({ status: run?.status, error: run?.error }).toEqual({
				status: "completed",
				error: undefined,
			});
			// Relative paths and the command's working folder: the chat's folder.
			expect(await readFile(join(folder, "note.txt"), "utf8")).toBe(
				"from a relative path\n",
			);
			expect(await readFile(join(folder, "ran.txt"), "utf8")).toBe(
				"from a command",
			);
			// Not the home folder the window opened in.
			expect(await exists(join(home, "note.txt"))).toBe(false);
			expect(await exists(join(home, "ran.txt"))).toBe(false);
			// A full path elsewhere still works.
			expect(await readFile(elsewhere, "utf8")).toBe("from a full path\n");
			expect(
				(await store.get("business-chat"))?.contextMetadata.workspaceRoot,
			).toBe(await realpath(folder));
		} finally {
			await server.shutdown();
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});
});
