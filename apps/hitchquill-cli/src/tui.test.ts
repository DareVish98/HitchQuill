import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./tui/markdown.js";
import { LiveScreen } from "./tui/screen.js";
import {
	fileSuggestions,
	fuzzyScore,
	slashSuggestions,
} from "./tui/suggest.js";
import {
	displayWidth,
	palette,
	stripAnsi,
	truncate,
	wrapLine,
} from "./tui/text.js";
import {
	entryRows,
	type LiveView,
	liveRows,
	parseToolLine,
} from "./tui/view.js";
import {
	flatEntry,
	LineEditor,
	shellArg,
	shellLine,
	summarizeToolResult,
	toolLine,
	toolTarget,
} from "./tui.js";

const plain = palette(false);
const colour = palette(true);
const options = { width: 60, paint: plain, expanded: false };

function view(extra: Partial<LiveView> = {}): LiveView {
	return {
		queued: [],
		input: "",
		cursor: 0,
		footerLeft: "? for shortcuts",
		footerRight: "Auto",
		frame: 0,
		...extra,
	};
}

describe("terminal text", () => {
	it("measures wide characters and ignores escape codes", () => {
		expect(displayWidth("abc")).toBe(3);
		expect(displayWidth("日本")).toBe(4);
		expect(displayWidth(colour.red("red"))).toBe(3);
	});

	it("wraps by columns and re-opens the style on the next row", () => {
		const rows = wrapLine(colour.green("x".repeat(25)), 10);
		expect(rows).toHaveLength(3);
		expect(rows.map(stripAnsi)).toEqual([
			"x".repeat(10),
			"x".repeat(10),
			"x".repeat(5),
		]);
		expect(rows[1]?.startsWith("\u001b[32m")).toBe(true);
		expect(wrapLine("日本語です", 4).map(displayWidth)).toEqual([4, 4, 2]);
	});

	it("cuts long text with an ellipsis", () => {
		expect(truncate("hello world", 6)).toBe("hello…");
		expect(truncate("short", 10)).toBe("short");
	});
});

describe("markdown", () => {
	it("draws headings, bullets, code and links", () => {
		const rows = renderMarkdown(
			[
				"# Title",
				"- item **bold**",
				"1. first",
				"```ts",
				"const a = 1;",
				"```",
				"see [docs](https://x.dev)",
			],
			plain,
		);
		expect(rows).toEqual([
			"Title",
			"• item bold",
			"1. first",
			"  ts",
			"  const a = 1;",
			"see docs (https://x.dev)",
		]);
	});

	it("colours inline code", () => {
		expect(renderMarkdown(["run `npm test`"], colour)[0]).toContain(
			"\u001b[36mnpm test",
		);
	});
});

describe("the line editor", () => {
	it("supports history, reverse search and completion", () => {
		const history = Array.from({ length: 150 }, (_, index) => `turn ${index}`);
		const editor = new LineEditor(history, ["/model", "/mode", "@src/"]);
		editor.historyMove(-1);
		expect(editor.value).toBe("turn 149");
		editor.set("turn 4");
		expect(editor.reverseSearch()).toBe("turn 49");
		// Ctrl-R again: the next older match.
		expect(editor.reverseSearch("turn 4", editor.lastSearchIndex)).toBe(
			"turn 48",
		);
		editor.set("/mo");
		editor.complete();
		expect(editor.value).toBe("/mode");
		editor.set("@sr");
		editor.complete();
		expect(editor.value).toBe("@src/ ");
	});

	it("moves and deletes by word and line, like a shell", () => {
		const editor = new LineEditor([]);
		editor.set("git commit --amend");
		editor.wordLeft();
		expect(editor.value.slice(editor.cursor)).toBe("amend");
		editor.deleteWordBack();
		expect(editor.value).toBe("git commit amend");
		editor.lineStart();
		editor.wordRight();
		expect(editor.cursor).toBe(3);
		editor.killToLineEnd();
		expect(editor.value).toBe("git");
		editor.insert(" log");
		editor.killToLineStart();
		expect(editor.value).toBe("");
	});

	it("moves between the lines of a multi-line prompt before history", () => {
		const editor = new LineEditor(["older"]);
		editor.set("first line\nsecond");
		expect(editor.position()).toEqual({ row: 1, column: 6 });
		expect(editor.lineUp()).toBe(true);
		expect(editor.position()).toEqual({ row: 0, column: 6 });
		expect(editor.lineUp()).toBe(false);
		expect(editor.lineDown()).toBe(true);
		expect(editor.lineDown()).toBe(false);
	});

	it("keeps a long paste as a placeholder and sends the text", () => {
		const editor = new LineEditor([]);
		editor.insert("look: ");
		editor.paste("a\nb\nc\nd");
		expect(editor.value).toBe("look: [Pasted text #1 +4 lines]");
		expect(editor.expanded()).toBe("look: a\nb\nc\nd");
		editor.backspace();
		expect(editor.value).toBe("look: ");
		editor.paste("one line");
		expect(editor.value).toBe("look: one line");
	});

	it("finds and replaces the word being completed", () => {
		const editor = new LineEditor([]);
		editor.set("explain @src/ind");
		expect(editor.token()).toEqual({ kind: "@", text: "@src/ind", start: 8 });
		editor.accept("@src/index.ts");
		expect(editor.value).toBe("explain @src/index.ts ");
		editor.set("/he");
		expect(editor.token()?.kind).toBe("/");
		editor.set("not /a command");
		expect(editor.token()).toBeUndefined();
	});

	it("processes ten thousand editor operations within the input budget", () => {
		const editor = new LineEditor([], ["/help"]);
		const started = performance.now();
		for (let index = 0; index < 10_000; index++) {
			editor.insert("x");
			editor.backspace();
		}
		expect(performance.now() - started).toBeLessThan(250);
	});
});

describe("suggestions", () => {
	it("lists slash commands with what they do", () => {
		const items = slashSuggestions("/re");
		expect(items.map((item) => item.value)).toEqual(
			expect.arrayContaining(["/resume", "/rewind"]),
		);
		expect(items[0]?.detail).toBeTruthy();
		expect(slashSuggestions("/").length).toBeGreaterThan(20);
	});

	it("ranks a file-name match above a folder match", () => {
		const files = [
			"docs/index.md",
			"src/tui/view.ts",
			"src/view/other.ts",
			"src/index.ts",
		];
		expect(fileSuggestions("@view", files)[0]?.value).toBe("@src/tui/view.ts");
		expect(fileSuggestions("@sidx", files).map((item) => item.value)).toContain(
			"@src/index.ts",
		);
		expect(fuzzyScore("abc", "x")).toBe(0);
	});
});

describe("transcript blocks", () => {
	it("folds long tool output and says how to expand it", () => {
		const result = `tool result: ${Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n")}`;
		const rows = entryRows(result, options);
		expect(rows[0]).toBe("  ⎿  line 0");
		expect(rows).toHaveLength(5);
		expect(rows.at(-1)).toContain("+6 lines (ctrl+o to expand)");
		expect(entryRows(result, { ...options, expanded: true })).toHaveLength(10);
	});

	it("titles tool calls by tool and target", () => {
		const line = toolLine(
			{ tool: "readFile" },
			"inspect",
			toolTarget({ tool: "readFile", path: "src/a.ts" }),
		);
		expect(line).toBe("tool readFile(src/a.ts): inspect");
		expect(parseToolLine(line)).toEqual({
			tool: "readFile",
			target: "src/a.ts",
			said: "inspect",
		});
		expect(entryRows(line, options)).toEqual(["", "⏺ Read(src/a.ts) inspect"]);
		expect(toolTarget({ tool: "run", command: "npm", args: ["test"] })).toBe(
			"npm test",
		);
	});

	it("summarises a diff and colours its lines", () => {
		const rows = entryRows(
			"diff a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new",
			{
				...options,
				paint: colour,
			},
		);
		expect(stripAnsi(rows[0] ?? "")).toBe(
			"  ⎿  Updated a.ts with 1 addition and 1 removal",
		);
		expect(rows.some((row) => row.includes("\u001b[32m+new"))).toBe(true);
		expect(rows.some((row) => row.includes("\u001b[31m-old"))).toBe(true);
	});

	it("prints only the finished lines of an answer still streaming", () => {
		expect(entryRows("assistant: first\nsecond half", options, false)).toEqual([
			"",
			"⏺ first",
		]);
		expect(entryRows("assistant: first\nsecond half", options, true)).toEqual([
			"",
			"⏺ first",
			"  second half",
		]);
	});

	it("shows the to-do list and reads plainly in flat mode", () => {
		const todo =
			"todo:\ncompleted\tRead the code\nin_progress\tFix it\npending\tTest it";
		expect(entryRows(todo, options)).toEqual([
			"",
			"  ⎿  ☒ Read the code",
			"     ☐ Fix it",
			"     ☐ Test it",
		]);
		expect(flatEntry(todo)).toBe(
			"to-do:\n  [x] Read the code\n  [>] Fix it\n  [ ] Test it",
		);
	});

	it("keeps the old tool line format", () => {
		expect(
			toolLine(
				{ tool: "run", description: "Showed the failing test details" },
				"run the tests",
			),
		).toBe("tool run: Showed the failing test details");
		expect(toolLine({ tool: "run" }, "run the tests")).toBe(
			"tool run: run the tests",
		);
		expect(
			toolLine({ tool: "task", description: "Check P2-04" }, "delegate"),
		).toBe("tool task: delegate");
	});
});

describe("the live area", () => {
	it("puts the cursor where the editor's cursor is, across wrapped lines", () => {
		const input = `${"a".repeat(30)}\nsecond`;
		const { rows, cursor } = liveRows(
			view({ input, cursor: input.length }),
			20,
			30,
			plain,
		);
		expect(rows[cursor.row]).toContain("second");
		expect(cursor.column).toBe(2 + "second".length);
		const start = liveRows(view({ input, cursor: 0 }), 20, 30, plain);
		expect(start.rows[start.cursor.row]?.startsWith("> a")).toBe(true);
		expect(start.cursor.column).toBe(2);
	});

	it("stays within the terminal's width and height", () => {
		for (const [columns, height] of [
			[30, 8],
			[80, 24],
			[160, 60],
		] as const) {
			const { rows, cursor } = liveRows(
				view({
					input: "x".repeat(500),
					cursor: 500,
					busy: { since: Date.now(), verb: "Working" },
					outputTail: ["building…", "y".repeat(400)],
					todos: [{ text: "z".repeat(300), status: "in_progress" }],
					queued: ["a follow-up"],
				}),
				columns,
				height,
				plain,
			);
			expect(rows.length).toBeLessThan(height);
			expect(Math.max(...rows.map(displayWidth))).toBeLessThanOrEqual(columns);
			expect(cursor.row).toBeLessThan(rows.length);
		}
	});

	it("shows the spinner with time, tokens and how to interrupt", () => {
		const { rows } = liveRows(
			view({
				busy: {
					since: Date.now() - 5_000,
					verb: "Reading",
					outputTokens: 1_234,
				},
			}),
			80,
			24,
			plain,
		);
		expect(rows.join("\n")).toMatch(
			/Reading… \(5s · ↓ 1\.2k tokens · esc to interrupt\)/,
		);
	});

	it("draws a dialog with numbered choices and a text answer", () => {
		const { rows, cursor } = liveRows(
			view({
				dialog: {
					title: "Run this command?",
					body: ["$ npm test"],
					items: [{ label: "Yes" }, { label: "No" }],
					selected: 1,
					hint: "esc to decline",
					typing: { prompt: "Reason:", value: "too slow", cursor: 8 },
				},
			}),
			60,
			30,
			plain,
		);
		const text = rows.join("\n");
		expect(text).toContain("Run this command?");
		expect(text).toContain("  1. Yes");
		expect(text).toContain("❯ 2. No");
		expect(rows[cursor.row]).toContain("Reason: too slow");
	});

	it("draws the footer amber in unrestricted mode only", () => {
		const warning = liveRows(
			view({ footerWarning: true }),
			80,
			24,
			colour,
		).rows.at(-1);
		expect(warning).toContain("\u001b[33m");
		expect(liveRows(view(), 80, 24, colour).rows.at(-1)).not.toContain(
			"\u001b[33m",
		);
	});

	it("opens a menu of suggestions under the prompt", () => {
		const { rows } = liveRows(
			view({
				input: "/re",
				cursor: 3,
				suggestions: {
					items: [{ label: "/resume", detail: "Pick up" }],
					selected: 0,
				},
			}),
			80,
			24,
			plain,
		);
		expect(rows.at(-1)).toContain("/resume");
		expect(rows.at(-1)).toContain("Pick up");
	});
});

describe("the screen", () => {
	it("prints into scrollback and redraws only the live area", () => {
		const writes: string[] = [];
		const screen = new LiveScreen({ write: (text) => writes.push(text) });
		screen.draw(["hello"], ["one", "two", "three"], { row: 1, column: 4 });
		expect(writes[0]).toContain("hello\u001b[0m\r\n");
		// The cursor goes up from the last row to row 1, then 4 columns right.
		expect(writes[0]).toContain("\u001b[1A\r\u001b[4C");
		screen.draw([], ["one"], { row: 0, column: 0 });
		// Back up to the top of the old live area first, then clear it.
		expect(
			writes[1]?.startsWith("\u001b[?2026h\u001b[?25l\r\u001b[1A\u001b[J"),
		).toBe(true);
		expect(screen.height).toBe(1);
	});

	it("rewrites only the rows that changed, and nothing when none did", () => {
		const writes: string[] = [];
		const screen = new LiveScreen({ write: (text) => writes.push(text) });
		screen.draw([], ["spin 1", "box", "prompt"], { row: 2, column: 2 });
		screen.draw([], ["spin 2", "box", "prompt"], { row: 2, column: 2 });
		// Up two rows to the spinner, rewrite it, back down to the prompt.
		expect(writes[1]).toContain("\u001b[2A\r\u001b[2Kspin 2");
		expect(writes[1]).not.toContain("box");
		expect(writes[1]).toContain("\u001b[2B\r\u001b[2C");
		screen.draw([], ["spin 2", "box", "prompt"], { row: 2, column: 2 });
		expect(writes).toHaveLength(2);
	});
});

describe("tool results and commands", () => {
	it("says what an edit saved instead of its change record", () => {
		const record = JSON.stringify({
			id: "f42598fd",
			checkpointId: "d9f1e98e-c68a-4c34",
			files: [{ path: "calc.py", before: "a", after: "b", beforeHash: "x" }],
		});
		expect(summarizeToolResult(record)).toBe(
			"Saved calc.py · checkpoint d9f1e98e, /undo reverts it",
		);
		expect(
			summarizeToolResult(
				JSON.stringify({ files: [{ path: "/work/repo/src/a.ts" }] }),
				"/work/repo",
			),
		).toBe("Saved src/a.ts");
		expect(summarizeToolResult("plain output")).toBe("plain output");
		expect(summarizeToolResult('{"ok":true}')).toBe('{"ok":true}');
	});

	it("keeps the quotes a command needs", () => {
		expect(
			shellLine("python3", ["-c", "from calc import add; print(add(2, 3))"]),
		).toBe("python3 -c 'from calc import add; print(add(2, 3))'");
		expect(shellLine("git", ["log", "--oneline", "-3"])).toBe(
			"git log --oneline -3",
		);
		expect(shellArg("it's")).toBe("'it'\\''s'");
		expect(shellArg("")).toBe("''");
	});
});
