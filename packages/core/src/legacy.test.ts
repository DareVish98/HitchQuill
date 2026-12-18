import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	adoptLegacyEnv,
	migrateLegacyBusinessFolder,
	migrateLegacyDir,
	migrateLegacyStateFolder,
} from "./legacy.js";

describe("adoptLegacyEnv", () => {
	it("copies TANDEM_* to HITCHQUILL_* only when the new name is unset", () => {
		const env: NodeJS.ProcessEnv = {
			TANDEM_TOOLSET: "full",
			TANDEM_LOCAL_ONLY: "1",
			HITCHQUILL_LOCAL_ONLY: "",
			PATH: "/bin",
		};
		expect(adoptLegacyEnv(env)).toEqual(["HITCHQUILL_TOOLSET"]);
		expect(env.HITCHQUILL_TOOLSET).toBe("full");
		expect(env.HITCHQUILL_LOCAL_ONLY).toBe("");
		expect(env.PATH).toBe("/bin");
	});
});

describe("migrateLegacyStateFolder", () => {
	const fixture = () => {
		const root = mkdtempSync(join(tmpdir(), "hq-legacy-"));
		mkdirSync(join(root, ".tandem", "sessions"), { recursive: true });
		mkdirSync(join(root, ".tandem", "trash", "1"), { recursive: true });
		writeFileSync(join(root, ".tandem", "MEMORY.md"), "remember this");
		writeFileSync(join(root, ".tandem", "sessions", "a.json"), "{}");
		writeFileSync(join(root, ".tandem", "trash", "1", "old.txt"), "gone");
		writeFileSync(join(root, ".tandem", "audit.jsonl.000000000015229"), "old");
		return root;
	};

	it("copies .tandem to .hitchquill once, leaves the old folder, skips trash", () => {
		const root = fixture();
		expect(migrateLegacyStateFolder(root)).toBe(true);
		expect(readFileSync(join(root, ".hitchquill", "MEMORY.md"), "utf8")).toBe(
			"remember this",
		);
		expect(existsSync(join(root, ".hitchquill", "sessions", "a.json"))).toBe(
			true,
		);
		expect(existsSync(join(root, ".hitchquill", "trash"))).toBe(false);
		expect(
			existsSync(join(root, ".hitchquill", "audit.jsonl.000000000015229")),
		).toBe(false);
		expect(existsSync(join(root, ".hitchquill", ".migrated-from-tandem"))).toBe(
			true,
		);
		expect(existsSync(join(root, ".tandem", "MEMORY.md"))).toBe(true);
		expect(migrateLegacyStateFolder(root)).toBe(false);
	});

	it("merges into a .hitchquill folder something already started, once", () => {
		const root = fixture();
		const hq = join(root, ".hitchquill");
		const tandem = join(root, ".tandem");
		mkdirSync(join(hq, "sessions"), { recursive: true });
		mkdirSync(join(hq, "daemon"), { recursive: true });
		writeFileSync(join(hq, "MEMORY.md"), "mine");
		writeFileSync(join(hq, "model-controls.json"), '{"serverUrl":"hq"}');
		writeFileSync(
			join(hq, "mcp.json"),
			'{"mcpServers":{"shared":{"url":"hq"}}}',
		);
		writeFileSync(join(hq, "session-events.sqlite"), "hq-db");
		writeFileSync(join(hq, "session-events.sqlite-wal"), "hq-wal");
		mkdirSync(join(tandem, "skills", "taste"), { recursive: true });
		mkdirSync(join(tandem, "daemon"), { recursive: true });
		writeFileSync(join(tandem, "skills", "taste", "SKILL.md"), "skill");
		writeFileSync(join(tandem, "daemon", "abc.json"), '{"port":1}');
		writeFileSync(join(tandem, "model-controls.json"), '{"serverUrl":"old"}');
		writeFileSync(
			join(tandem, "mcp.json"),
			'{"mcpServers":{"shared":{"url":"old"},"jira":{"url":"j"}}}',
		);
		writeFileSync(join(tandem, "sessions.json"), "index");
		writeFileSync(join(tandem, "session-events.sqlite"), "tandem-db");

		expect(migrateLegacyStateFolder(root)).toBe(true);
		const read = (...path: string[]) => readFileSync(join(hq, ...path), "utf8");
		expect(read("MEMORY.md")).toBe("remember this\n\nmine");
		expect(read("model-controls.json")).toBe('{"serverUrl":"hq"}');
		expect(JSON.parse(read("mcp.json")).mcpServers).toEqual({
			shared: { url: "hq" },
			jira: { url: "j" },
		});
		expect(read("skills", "taste", "SKILL.md")).toBe("skill");
		// Tandem's running daemons are never copied: HitchQuill would find them.
		expect(existsSync(join(hq, "daemon", "abc.json"))).toBe(false);
		// HitchQuill had no chats, so Tandem's history came over whole.
		expect(read("sessions.json")).toBe("index");
		expect(read("sessions", "a.json")).toBe("{}");
		expect(read("session-events.sqlite")).toBe("tandem-db");
		expect(existsSync(join(hq, "session-events.sqlite-wal"))).toBe(false);
		expect(existsSync(join(hq, "trash"))).toBe(false);

		writeFileSync(join(tandem, "MEMORY.md"), "later");
		expect(migrateLegacyStateFolder(root)).toBe(false);
		expect(read("MEMORY.md")).toBe("remember this\n\nmine");
	});

	it("adds Tandem's chats to the ones HitchQuill already has", () => {
		const root = fixture();
		const hq = join(root, ".hitchquill");
		const tandem = join(root, ".tandem");
		mkdirSync(join(hq, "sessions"), { recursive: true });
		writeFileSync(join(hq, "sessions", "mine.json"), "{}");
		writeFileSync(join(hq, "session-events.sqlite"), "hq-db");
		const index = (entries: Record<string, unknown>) =>
			JSON.stringify({ version: 1, entries });
		writeFileSync(
			join(hq, "sessions", "index.json"),
			index({ mine: { id: "mine" }, a: { id: "a", title: "hq" } }),
		);
		writeFileSync(
			join(tandem, "sessions", "index.json"),
			index({ a: { id: "a", title: "old" }, b: { id: "b" } }),
		);
		writeFileSync(join(tandem, "sessions", "b.json"), "b");
		writeFileSync(join(tandem, "session-events.sqlite"), "tandem-db");

		expect(migrateLegacyStateFolder(root)).toBe(true);
		const read = (...path: string[]) => readFileSync(join(hq, ...path), "utf8");
		expect(read("sessions", "mine.json")).toBe("{}");
		expect(read("sessions", "a.json")).toBe("{}");
		expect(read("sessions", "b.json")).toBe("b");
		expect(JSON.parse(read("sessions", "index.json")).entries).toEqual({
			a: { id: "a", title: "hq" },
			b: { id: "b" },
			mine: { id: "mine" },
		});
		expect(read("session-events.sqlite")).toBe("hq-db");
	});

	it("merges again over an older release's marker, adding only what is missing", () => {
		const root = fixture();
		const hq = join(root, ".hitchquill");
		const tandem = join(root, ".tandem");
		mkdirSync(join(hq, "sessions"), { recursive: true });
		writeFileSync(join(hq, "sessions", "mine.json"), "{}");
		writeFileSync(join(hq, "MEMORY.md"), "edited since");
		writeFileSync(join(hq, ".migrated-from-tandem"), '{"from":"x"}\n');
		writeFileSync(
			join(tandem, "chat-folders.json"),
			JSON.stringify({
				version: 1,
				folders: [{ id: "f1", name: "Reviews" }],
				membership: { a: "f1" },
			}),
		);

		expect(migrateLegacyStateFolder(root)).toBe(true);
		const read = (...path: string[]) => readFileSync(join(hq, ...path), "utf8");
		expect(read("sessions", "a.json")).toBe("{}");
		expect(read("MEMORY.md")).toBe("edited since");
		expect(JSON.parse(read("chat-folders.json")).folders).toEqual([
			{ id: "f1", name: "Reviews" },
		]);
		expect(JSON.parse(read(".migrated-from-tandem")).version).toBe(2);
		expect(migrateLegacyStateFolder(root)).toBe(false);
	});

	it("merges chat folders when both sides have some", () => {
		const root = fixture();
		const hq = join(root, ".hitchquill");
		mkdirSync(hq, { recursive: true });
		writeFileSync(
			join(hq, "chat-folders.json"),
			JSON.stringify({
				version: 1,
				folders: [{ id: "f2", name: "New" }],
				membership: { a: "f2" },
			}),
		);
		writeFileSync(
			join(root, ".tandem", "chat-folders.json"),
			JSON.stringify({
				version: 1,
				folders: [{ id: "f1", name: "Old" }],
				membership: { a: "f1", b: "f1" },
			}),
		);
		expect(migrateLegacyStateFolder(root)).toBe(true);
		const merged = JSON.parse(
			readFileSync(join(hq, "chat-folders.json"), "utf8"),
		);
		expect(merged.folders.map((f: { id: string }) => f.id)).toEqual([
			"f2",
			"f1",
		]);
		expect(merged.membership).toEqual({ a: "f2", b: "f1" });
	});

	it("brings the business view's folders from ~/Tandem", () => {
		const home = fixture();
		mkdirSync(join(home, "Tandem", ".tandem"), { recursive: true });
		writeFileSync(join(home, "Tandem", ".tandem", "chat-folders.json"), "{}");
		expect(migrateLegacyBusinessFolder(home)).toBe(true);
		expect(
			readFileSync(
				join(home, "HitchQuill", ".hitchquill", "chat-folders.json"),
				"utf8",
			),
		).toBe("{}");
	});

	it("leaves git checkouts (chat worktrees) where they are", () => {
		const root = fixture();
		const tandem = join(root, ".tandem");
		mkdirSync(join(tandem, "worktrees", "chat-1"), { recursive: true });
		writeFileSync(join(tandem, "worktrees", "chat-1", ".git"), "gitdir: x");
		mkdirSync(join(tandem, "review-1"), { recursive: true });
		writeFileSync(join(tandem, "review-1", ".git"), "gitdir: y");
		mkdirSync(join(tandem, "checkpoints", "c1", ".git"), { recursive: true });
		expect(migrateLegacyStateFolder(root)).toBe(true);
		const hq = join(root, ".hitchquill");
		expect(existsSync(join(hq, "worktrees"))).toBe(false);
		expect(existsSync(join(hq, "review-1"))).toBe(false);
		expect(existsSync(join(hq, "checkpoints"))).toBe(true);
		expect(existsSync(join(hq, "checkpoints", "c1", ".git"))).toBe(true);
		expect(existsSync(join(hq, "sessions", "a.json"))).toBe(true);
	});

	it("does nothing without a legacy folder", () => {
		const root = mkdtempSync(join(tmpdir(), "hq-legacy-"));
		expect(migrateLegacyDir(join(root, "new"), join(root, "old"))).toBe(false);
		expect(existsSync(join(root, "new"))).toBe(false);
	});
});
