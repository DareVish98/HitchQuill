import { renderMarkdown } from "./markdown.js";
import { besideMascot, MASCOT_WIDTH, moodFor } from "./mascot.js";
import {
	compactNumber,
	displayWidth,
	elapsed,
	type Palette,
	padEndWidth,
	truncate,
	wrapLine,
	wrapText,
} from "./text.js";

/** Rows of a tool result shown before "… +N lines (ctrl+o to expand)". */
export const RESULT_ROWS = 4;
/** Rows of a diff shown before it is cut the same way. */
export const DIFF_ROWS = 24;

export type RenderOptions = {
	width: number;
	paint: Palette;
	expanded: boolean;
};

const TOOL_NAMES: Record<string, string> = {
	run: "Run",
	readFile: "Read",
	writeFile: "Write",
	applyPatch: "Update",
	searchReplace: "Update",
	editBatch: "Update",
	listDir: "List",
	grepSearch: "Search",
	glob: "Search",
	semanticSearch: "Search",
	task: "Task",
	chatTask: "Task",
	webSearch: "Web Search",
	webFetch: "Fetch",
	mcpTool: "MCP",
	useSkill: "Skill",
	fileOps: "Files",
	gitInfo: "Git",
	readDocument: "Read",
	readFolder: "List",
	historySearch: "History",
	chatHistory: "History",
	waitFor: "Wait",
	browser: "Browser",
};

export function toolName(tool: string): string {
	return TOOL_NAMES[tool] ?? tool;
}

/** "tool NAME(TARGET): SAID" or "tool NAME: SAID", as `toolLine` stores it. */
export function parseToolLine(
	line: string,
): { tool: string; target?: string; said: string } | undefined {
	if (line.startsWith("tool result: ")) return undefined;
	const match = line.match(/^tool ([\w.-]+)(?:\((.*?)\))?: ([\s\S]*)$/);
	if (!match) return undefined;
	return {
		tool: match[1] as string,
		...(match[2] ? { target: match[2] } : {}),
		said: match[3] ?? "",
	};
}

/** Indents every row after the first under a marker ("⏺ ", "  ⎿  "). */
export function hang(marker: string, lines: string[], width: number): string[] {
	const indent = " ".repeat(displayWidth(marker));
	const rows: string[] = [];
	lines.forEach((line, index) => {
		const wrapped = wrapLine(line, width - indent.length);
		wrapped.forEach((row, rowIndex) => {
			rows.push((index === 0 && rowIndex === 0 ? marker : indent) + row);
		});
	});
	return rows;
}

function cut(
	rows: string[],
	limit: number,
	options: RenderOptions,
	indent: string,
): string[] {
	if (options.expanded || rows.length <= limit) return rows;
	return [
		...rows.slice(0, limit),
		options.paint.dim(
			`${indent}… +${rows.length - limit} lines (ctrl+o to expand)`,
		),
	];
}

export function colorDiffLine(line: string, paint: Palette): string {
	if (line.startsWith("+++") || line.startsWith("---")) return paint.bold(line);
	if (line.startsWith("+")) return paint.green(line);
	if (line.startsWith("-")) return paint.red(line);
	if (line.startsWith("@@")) return paint.cyan(line);
	return paint.dim(line);
}

/** Whether a block starts with a blank row (a new turn or step), or sits
 * right under the one before it (a tool's result). */
export function opensBlock(entry: string): boolean {
	return !(
		entry.startsWith("tool result: ") ||
		entry.startsWith("diff ") ||
		entry.startsWith("  ")
	);
}

/** One transcript entry as rows on screen. `complete` false is an answer
 * still streaming: only its finished lines are drawn. */
export function entryRows(
	entry: string,
	options: RenderOptions,
	complete = true,
): string[] {
	const { width, paint } = options;
	const rows = blockRows(entry, options, complete);
	return opensBlock(entry) && rows.length ? ["", ...rows] : rows;
	function blockRows(text: string, _o: RenderOptions, done: boolean): string[] {
		if (text.startsWith("you: ")) {
			return hang(paint.dim("> "), text.slice(5).split("\n"), width).map(
				(row) => paint.dim(row),
			);
		}
		if (text.startsWith("assistant: ")) {
			const source = text.slice(11).split("\n");
			// A finished answer's trailing newlines are not rows.
			while (done && source.length > 1 && !source.at(-1)?.trim()) source.pop();
			const lines = done ? source : source.slice(0, -1);
			if (!lines.length) return [];
			return hang("⏺ ", renderMarkdown(lines, paint), width);
		}
		if (text.startsWith("side answer: ")) {
			return hang(
				paint.magenta("⏺ "),
				[
					paint.dim("(side answer)"),
					...renderMarkdown(text.slice(13).split("\n"), paint),
				],
				width,
			);
		}
		const tool = parseToolLine(text);
		if (tool) {
			const title = `${paint.bold(toolName(tool.tool))}${tool.target ? `(${tool.target})` : ""}`;
			const said =
				tool.said && tool.said !== tool.target
					? paint.dim(` ${tool.said}`)
					: "";
			return hang(paint.green("⏺ "), [`${title}${said}`], width);
		}
		if (text.startsWith("tool result: ")) {
			const body = text.slice(13).replace(/\s+$/, "");
			const lines = body ? body.split("\n") : ["(no output)"];
			const rows = hang(
				"  ⎿  ",
				lines.map((line) => paint.dim(line)),
				width,
			);
			return cut(rows, RESULT_ROWS, options, "     ");
		}
		if (text.startsWith("diff ")) {
			const [head = "", ...diff] = text.split("\n");
			const added = diff.filter((line) => /^\+(?!\+\+)/.test(line)).length;
			const removed = diff.filter((line) => /^-(?!--)/.test(line)).length;
			const summary = `Updated ${paint.bold(head.slice(5))} with ${added} addition${added === 1 ? "" : "s"} and ${removed} removal${removed === 1 ? "" : "s"}`;
			const body = diff
				.filter((line) => !line.startsWith("+++") && !line.startsWith("---"))
				.flatMap((line) => wrapLine(colorDiffLine(line, paint), width - 5))
				.map((row) => `     ${row}`);
			return [`  ⎿  ${summary}`, ...cut(body, DIFF_ROWS, options, "     ")];
		}
		if (text.startsWith("error: "))
			return hang(paint.red("⏺ "), [paint.red(text.slice(7))], width);
		if (text.startsWith("interrupted"))
			return [
				`  ⎿  ${paint.red("Interrupted")}${paint.dim(" · What should HitchQuill do instead?")}`,
			];
		if (text.startsWith("plan proposal:\n"))
			return planBox(text.slice(15), options);
		if (text.startsWith("todo:\n")) return todoRows(text.slice(6), options);
		if (text.startsWith("! "))
			return hang(paint.magenta("! "), text.slice(2).split("\n"), width);
		if (text.startsWith("notice: "))
			return hang(paint.dim("  ⎿  "), [paint.dim(text.slice(8))], width);
		// Command output and anything else: plain, a little quieter.
		return wrapText(text, width).map((row) =>
			row.startsWith("  ") ? row : `  ${row}`,
		);
	}
}

/**
 * The rows of an answer as it streams: what `entryRows(entry, options, false)`
 * gives, but each finished line is drawn once and only its rows are returned.
 * Drawing the whole answer for every piece made a long one crawl.
 */
export class StreamedAnswer {
	/** How much of the entry is drawn, and the end of that part. */
	private drawn = 0;
	private tail = "";
	private rows = 0;
	private fence: { fence?: string } = {};

	constructor(private readonly options: RenderOptions) {}

	/** Rows of the lines finished since the last call. */
	next(entry: string): string[] {
		const start = this.drawn || ANSWER.length;
		const end = entry.lastIndexOf("\n");
		if (end < start) return [];
		const lines = entry.slice(start, end).split("\n");
		this.drawn = end + 1;
		this.tail = entry.slice(Math.max(0, end - 200), end + 1);
		const { paint, width } = this.options;
		const added = hang(
			this.rows ? "  " : "⏺ ",
			renderMarkdown(lines, paint, this.fence),
			width,
		);
		if (!added.length) return [];
		const opening = this.rows === 0;
		this.rows += added.length;
		return opening ? ["", ...added] : added;
	}

	/** Whether this is still the answer being drawn. */
	continues(entry: string, options: RenderOptions): boolean {
		return (
			options.width === this.options.width &&
			options.paint === this.options.paint &&
			options.expanded === this.options.expanded &&
			entry.startsWith(this.tail, this.drawn - this.tail.length)
		);
	}
}

const ANSWER = "assistant: ";

function planBox(plan: string, options: RenderOptions): string[] {
	const { paint } = options;
	const inner = Math.max(10, options.width - 4);
	const body = renderMarkdown(plan.split("\n"), paint).flatMap((line) =>
		wrapLine(line, inner),
	);
	return [
		paint.cyan(`╭${"─".repeat(inner + 2)}╮`),
		`${paint.cyan("│")} ${padEndWidth(paint.bold("Ready to code? Here is HitchQuill's plan:"), inner)} ${paint.cyan("│")}`,
		`${paint.cyan("│")} ${" ".repeat(inner)} ${paint.cyan("│")}`,
		...body.map(
			(row) =>
				`${paint.cyan("│")} ${padEndWidth(row, inner)} ${paint.cyan("│")}`,
		),
		paint.cyan(`╰${"─".repeat(inner + 2)}╯`),
	];
}

export type TodoItem = {
	text: string;
	status: "pending" | "in_progress" | "completed";
};

export function todoText(items: readonly TodoItem[]): string {
	return items.map((item) => `${item.status}\t${item.text}`).join("\n");
}

function todoRows(text: string, options: RenderOptions): string[] {
	const items = text.split("\n").map((line) => {
		const [status, ...rest] = line.split("\t");
		return { status, text: rest.join("\t") } as TodoItem;
	});
	return todoLines(items, options);
}

/** The agent's to-do list, like Claude Code's: ☒ done, ☐ to do, the step in
 * hand in bold. */
export function todoLines(
	items: readonly TodoItem[],
	options: RenderOptions,
): string[] {
	const { paint, width } = options;
	return items.flatMap((item, index) => {
		const marker = index === 0 ? "  ⎿  " : "     ";
		const line =
			item.status === "completed"
				? `${paint.green("☒")} ${paint.dim(item.text)}`
				: item.status === "in_progress"
					? `${paint.accent("☐")} ${paint.bold(item.text)}`
					: `☐ ${item.text}`;
		return hang(marker, [line], width);
	});
}

// ---------------------------------------------------------------------------
// The live area under the transcript: spinner, prompt, menus, footer.

export const SPINNER = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

export type BusyView = {
	since: number;
	verb: string;
	outputTokens?: number;
	interrupting?: boolean;
};

export type MenuItem = { label: string; detail?: string };

export type DialogView = {
	title: string;
	/** Lines under the title: the command, the question, the reason. */
	body: string[];
	items: MenuItem[];
	selected: number;
	/** Multi-select ticks, by item index. */
	checked?: ReadonlySet<number>;
	hint: string;
	/** First body row shown, for a body taller than the box (a diff). */
	bodyOffset?: number;
	/** A text answer being typed (e.g. "Type something else"). */
	typing?: { prompt: string; value: string; cursor: number };
	tone?: "warning" | "normal";
};

export type LiveView = {
	/** Rows of the answer line still being written. */
	streaming?: string[];
	outputTail?: string[];
	todos?: TodoItem[];
	busy?: BusyView;
	/** A turn that ended a moment ago; the mascot shows it. */
	done?: { took: number };
	queued: string[];
	dialog?: DialogView;
	input: string;
	cursor: number;
	placeholder?: string;
	suggestions?: { items: MenuItem[]; selected: number };
	search?: { query: string; match?: string };
	shortcuts?: boolean;
	notice?: string;
	footerLeft: string;
	footerRight: string;
	footerWarning?: boolean;
	/** The person's status line command's output (`/statusline`), under the
	 * footer; colours kept, other control codes already removed. */
	statusLine?: string;
	frame: number;
};

/** The rows of the live area and where the cursor goes in them. */
export function liveRows(
	view: LiveView,
	width: number,
	height: number,
	paint: Palette,
): { rows: string[]; cursor: { row: number; column: number } } {
	const rows: string[] = [];
	const top: string[] = [];
	if (view.streaming?.length) top.push(...view.streaming);
	if (view.outputTail?.length)
		top.push(
			...view.outputTail
				.slice(-5)
				.map((line) => `     ${paint.dim(truncate(line, width - 6))}`),
		);
	if (view.busy) {
		const spin = SPINNER[view.frame % SPINNER.length] ?? "✻";
		const facts = [
			elapsed(Date.now() - view.busy.since),
			...(view.busy.outputTokens
				? [`↓ ${compactNumber(view.busy.outputTokens)} tokens`]
				: []),
			view.busy.interrupting ? "interrupting…" : "esc to interrupt",
		];
		const status = `${paint.accent(`${spin} ${view.busy.verb}…`)} ${paint.dim(`(${facts.join(" · ")})`)}`;
		if (width >= MASCOT_WIDTH + 30) {
			const mood = moodFor({
				verb: view.busy.verb,
				interrupting: view.busy.interrupting,
				waiting: Boolean(view.dialog),
			});
			top.push(
				"",
				...besideMascot(mood, paint, [
					"",
					truncate(status, width - MASCOT_WIDTH - 2),
				]),
			);
		} else top.push("", status);
	} else if (view.done && width >= MASCOT_WIDTH + 30) {
		top.push(
			"",
			...besideMascot("happy", paint, [
				"",
				paint.dim(`Done in ${elapsed(view.done.took)}`),
			]),
		);
	}
	if (view.todos?.length)
		top.push(
			...todoLines(view.todos, { width, paint, expanded: false }).slice(0, 12),
		);
	for (const queued of view.queued)
		top.push(
			paint.dim(truncate(`  ⎿  queued: ${queued.replace(/\s+/g, " ")}`, width)),
		);
	rows.push(...top, "");
	let cursor = { row: 0, column: 0 };
	if (view.dialog) {
		// The box's body gets what the terminal has left after the choices.
		const room = Math.max(
			6,
			height - rows.length - view.dialog.items.length * 2 - 9,
		);
		const dialog = dialogRows(view.dialog, width, paint, room);
		cursor = {
			row: rows.length + dialog.cursor.row,
			column: dialog.cursor.column,
		};
		rows.push(...dialog.rows);
	} else {
		const rule = paint.dim("─".repeat(width));
		rows.push(rule);
		const prompt = promptRows(view, width, paint);
		cursor = {
			row: rows.length + prompt.cursor.row,
			column: prompt.cursor.column,
		};
		rows.push(...prompt.rows, rule);
		if (view.search)
			rows.push(
				paint.dim(
					truncate(
						`(reverse-i-search)'${view.search.query}': ${view.search.match ?? "no match"}`,
						width,
					),
				),
			);
		else if (view.suggestions?.items.length)
			rows.push(...menuRows(view.suggestions, width, paint));
		else if (view.shortcuts) rows.push(...shortcutRows(width, paint));
		else rows.push(footer(view, width, paint));
		if (view.statusLine) rows.push(truncate(`  ${view.statusLine}`, width));
	}
	// Never taller than the terminal: the cursor could not get back up.
	const limit = Math.max(4, height - 1);
	if (rows.length > limit) {
		const drop = rows.length - limit;
		rows.splice(0, Math.min(drop, Math.max(0, cursor.row)));
		cursor.row = Math.max(0, cursor.row - Math.min(drop, cursor.row));
		rows.length = Math.min(rows.length, limit);
	}
	return { rows, cursor };
}

function promptRows(
	view: LiveView,
	width: number,
	paint: Palette,
): { rows: string[]; cursor: { row: number; column: number } } {
	const marker = paint.accent("> ");
	if (!view.input) {
		const hint = view.placeholder ?? 'Try "write a test for <filepath>"';
		return {
			rows: [`${marker}${paint.dim(truncate(hint, width - 3))}`],
			cursor: { row: 0, column: 2 },
		};
	}
	// Wrap the text ourselves so the cursor's row and column are known.
	const inner = Math.max(4, width - 2);
	const rows: string[] = [];
	let cursor = { row: 0, column: 2 };
	let offset = 0;
	for (const line of view.input.split("\n")) {
		const chunks = chunk(line, inner);
		chunks.forEach((piece, chunkIndex) => {
			const start = offset;
			const end = offset + piece.length;
			const isLast = chunkIndex === chunks.length - 1;
			if (
				view.cursor >= start &&
				(view.cursor < end || (isLast && view.cursor === end))
			)
				cursor = {
					row: rows.length,
					column: 2 + displayWidth(piece.slice(0, view.cursor - start)),
				};
			rows.push(`${rows.length === 0 ? marker : "  "}${piece}`);
			offset = end;
		});
		offset += 1;
	}
	// The cursor sits after a full row: put it at the start of the next one.
	if (cursor.column >= width) {
		rows.push("  ");
		cursor = { row: rows.length - 1, column: 2 };
	}
	return { rows, cursor };
}

/** Splits text into pieces of at most `width` columns (string offsets
 * kept: pieces join back to the line). */
function chunk(line: string, width: number): string[] {
	if (!line) return [""];
	const pieces: string[] = [];
	let piece = "";
	let used = 0;
	for (const char of line) {
		const size = displayWidth(char);
		if (used + size > width) {
			pieces.push(piece);
			piece = "";
			used = 0;
		}
		piece += char;
		used += size;
	}
	pieces.push(piece);
	return pieces;
}

function menuRows(
	menu: { items: MenuItem[]; selected: number },
	width: number,
	paint: Palette,
): string[] {
	const visible = 8;
	const start = Math.max(
		0,
		Math.min(menu.selected - visible + 1, menu.items.length - visible),
	);
	const slice = menu.items.slice(start, start + visible);
	const labelWidth = Math.min(
		Math.max(...slice.map((item) => displayWidth(item.label))) + 2,
		Math.floor(width / 2),
	);
	return slice.map((item, index) => {
		const chosen = start + index === menu.selected;
		const label = padEndWidth(truncate(item.label, labelWidth - 1), labelWidth);
		const detail = item.detail
			? truncate(item.detail, Math.max(0, width - labelWidth - 3))
			: "";
		const row = `  ${label}${detail}`;
		return chosen ? paint.accent(row) : `  ${label}${paint.dim(detail)}`;
	});
}

function footer(view: LiveView, width: number, paint: Palette): string {
	if (view.notice) return paint.dim(truncate(`  ${view.notice}`, width));
	const left = `  ${view.footerLeft}`;
	const right = view.footerRight;
	const leftText = truncate(left, width);
	const gap = width - displayWidth(leftText) - displayWidth(right);
	const line = gap >= 2 ? `${leftText}${" ".repeat(gap)}${right}` : leftText;
	return view.footerWarning ? paint.yellow(line) : paint.dim(line);
}

const SHORTCUTS: Array<[string, string]> = [
	["/ for commands", "@ for file paths"],
	["! for a shell command", "# to remember a rule"],
	["esc to interrupt", "esc esc to rewind"],
	["shift+tab permission mode", "ctrl+o expand output"],
	["ctrl+r search history", "ctrl+l redraw"],
	["\\⏎ or ctrl+j for a newline", "ctrl+c clear / exit"],
];

function shortcutRows(width: number, paint: Palette): string[] {
	const half = Math.floor(width / 2);
	return SHORTCUTS.map(([left, right]) =>
		paint.dim(truncate(`  ${padEndWidth(left, half - 2)}${right}`, width)),
	);
}

/** How many body rows a dialog shows before it scrolls. */
export const DIALOG_BODY_ROWS = 16;

function dialogRows(
	dialog: DialogView,
	width: number,
	paint: Palette,
	room = DIALOG_BODY_ROWS,
): { rows: string[]; cursor: { row: number; column: number } } {
	const color = dialog.tone === "warning" ? paint.yellow : paint.accent;
	const inner = Math.max(10, width - 4);
	const line = (text = "") =>
		`${color("│")} ${padEndWidth(text, inner)} ${color("│")}`;
	const rows = [
		color(`╭${"─".repeat(inner + 2)}╮`),
		line(paint.bold(truncate(dialog.title, inner))),
	];
	const body = dialog.body.flatMap((text) => wrapText(text, inner));
	const shown = dialog.bodyOffset === undefined ? DIALOG_BODY_ROWS : room;
	const offset = Math.max(
		0,
		Math.min(dialog.bodyOffset ?? 0, body.length - shown),
	);
	if (body.length) {
		rows.push(line());
		if (offset > 0) rows.push(line(paint.dim(`↑ ${offset} more lines (pgup)`)));
		rows.push(...body.slice(offset, offset + shown).map((row) => line(row)));
	}
	const below = body.length - offset - shown;
	if (below > 0)
		rows.push(
			line(
				paint.dim(
					dialog.bodyOffset === undefined
						? `… +${below} lines`
						: `↓ ${below} more lines (pgdn / space)`,
				),
			),
		);
	rows.push(line());
	let cursor = { row: rows.length - 1, column: 2 };
	dialog.items.forEach((item, index) => {
		const chosen = index === dialog.selected;
		const tick = dialog.checked
			? dialog.checked.has(index)
				? "[x] "
				: "[ ] "
			: "";
		const label = `${chosen ? "❯" : " "} ${index + 1}. ${tick}${item.label}`;
		const wrapped = wrapLine(label, inner);
		for (const [rowIndex, row] of wrapped.entries())
			rows.push(
				line(
					chosen
						? color(rowIndex ? `     ${row}` : row)
						: rowIndex
							? `     ${row}`
							: row,
				),
			);
		if (item.detail)
			for (const row of wrapLine(item.detail, inner - 6))
				rows.push(line(paint.dim(`      ${row}`)));
		if (chosen && dialog.typing === undefined)
			cursor = { row: rows.length - 1, column: 2 };
	});
	if (dialog.typing) {
		rows.push(line());
		const prompt = `${dialog.typing.prompt} `;
		const available = inner - displayWidth(prompt);
		const value = dialog.typing.value;
		const visible =
			displayWidth(value) > available ? value.slice(-available) : value;
		rows.push(line(`${paint.bold(prompt)}${visible}`));
		cursor = {
			row: rows.length - 1,
			column:
				2 +
				displayWidth(prompt) +
				displayWidth(
					visible.slice(
						0,
						Math.max(0, dialog.typing.cursor - (value.length - visible.length)),
					),
				),
		};
	}
	rows.push(
		color(`╰${"─".repeat(inner + 2)}╯`),
		paint.dim(`  ${truncate(dialog.hint, width - 2)}`),
	);
	return { rows, cursor };
}
