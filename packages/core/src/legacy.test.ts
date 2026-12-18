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

	it("keeps HitchQuill's own chat history when it has some", () => {
		const root = fixture();
		const hq = join(root, ".hitchquill");
		mkdirSync(join(hq, "sessions"), { recursive: true });
		writeFileSync(join(hq, "sessions", "mine.json"), "{}");
		expect(migrateLegacyStateFolder(root)).toBe(true);
		expect(existsSync(join(hq, "sessions", "mine.json"))).toBe(true);
		expect(existsSync(join(hq, "sessions", "a.json"))).toBe(false);
		expect(readFileSync(join(hq, "MEMORY.md"), "utf8")).toBe("remember this");
	});

	it("does nothing without a legacy folder", () => {
		const root = mkdtempSync(join(tmpdir(), "hq-legacy-"));
		expect(migrateLegacyDir(join(root, "new"), join(root, "old"))).toBe(false);
		expect(existsSync(join(root, "new"))).toBe(false);
	});
});
