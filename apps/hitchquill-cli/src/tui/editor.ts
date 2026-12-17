/** The prompt's text, cursor and history: the keys a shell's line editor
 * has (Ctrl-A/E/K/U/W, word moves, multi-line), plus pasted text kept as a
 * short placeholder until the message is sent. */
export class LineEditor {
	value = "";
	cursor = 0;
	private historyIndex: number;
	private draft = "";
	private pastes = new Map<string, string>();
	private pasteCount = 0;

	constructor(
		private readonly history: string[],
		private readonly completions: string[] = [],
	) {
		this.historyIndex = history.length;
	}

	set(value: string): void {
		this.value = value;
		this.cursor = value.length;
	}

	clear(): void {
		this.set("");
		this.pastes.clear();
		this.historyIndex = this.history.length;
	}

	insert(text: string): void {
		this.value =
			this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor);
		this.cursor += text.length;
	}

	/** A paste of several lines or a lot of text shows as a placeholder, like
	 * Claude Code; `expanded()` puts the text back when the message is sent. */
	paste(text: string): void {
		const normalized = text.replace(/\r\n?/g, "\n");
		const lines = normalized.split("\n").length;
		if (lines <= 2 && normalized.length <= 800) {
			this.insert(normalized);
			return;
		}
		this.pasteCount += 1;
		const label = `[Pasted text #${this.pasteCount} +${lines} lines]`;
		this.pastes.set(label, normalized);
		this.insert(label);
	}

	expanded(): string {
		let value = this.value;
		for (const [label, text] of this.pastes) value = value.replace(label, text);
		return value;
	}

	backspace(): void {
		if (this.cursor === 0) return;
		const before = this.value.slice(0, this.cursor);
		// A placeholder goes in one press, as it went in.
		for (const label of this.pastes.keys())
			if (before.endsWith(label)) {
				this.value =
					before.slice(0, -label.length) + this.value.slice(this.cursor);
				this.cursor -= label.length;
				this.pastes.delete(label);
				return;
			}
		const points = [...before];
		const removed = points.pop() ?? "";
		this.value = points.join("") + this.value.slice(this.cursor);
		this.cursor -= removed.length;
	}

	deleteForward(): void {
		if (this.cursor >= this.value.length) return;
		const next = String.fromCodePoint(this.value.codePointAt(this.cursor) ?? 0);
		this.value =
			this.value.slice(0, this.cursor) +
			this.value.slice(this.cursor + next.length);
	}

	move(delta: number): void {
		if (delta < 0) {
			const before = [...this.value.slice(0, this.cursor)];
			const step = before.slice(delta).join("").length;
			this.cursor = Math.max(0, this.cursor - step);
		} else {
			const after = [...this.value.slice(this.cursor)];
			const step = after.slice(0, delta).join("").length;
			this.cursor = Math.min(this.value.length, this.cursor + step);
		}
	}

	private lineBounds(): { start: number; end: number } {
		const start = this.value.lastIndexOf("\n", this.cursor - 1) + 1;
		const newline = this.value.indexOf("\n", this.cursor);
		return { start, end: newline === -1 ? this.value.length : newline };
	}

	lineStart(): void {
		this.cursor = this.lineBounds().start;
	}

	lineEnd(): void {
		this.cursor = this.lineBounds().end;
	}

	wordLeft(): void {
		const before = this.value.slice(0, this.cursor);
		const match = before.match(/(\w+|[^\w\s]+)\s*$/);
		this.cursor = match ? this.cursor - match[0].length : 0;
	}

	wordRight(): void {
		const after = this.value.slice(this.cursor);
		const match = after.match(/^\s*(\w+|[^\w\s]+)/);
		this.cursor = match ? this.cursor + match[0].length : this.value.length;
	}

	deleteWordBack(): void {
		const end = this.cursor;
		this.wordLeft();
		this.value = this.value.slice(0, this.cursor) + this.value.slice(end);
	}

	killToLineEnd(): void {
		const { end } = this.lineBounds();
		// At the end of a line, Ctrl-K joins the next one.
		const stop = end === this.cursor && end < this.value.length ? end + 1 : end;
		this.value = this.value.slice(0, this.cursor) + this.value.slice(stop);
	}

	killToLineStart(): void {
		const { start } = this.lineBounds();
		this.value = this.value.slice(0, start) + this.value.slice(this.cursor);
		this.cursor = start;
	}

	/** Row and column of the cursor within the (unwrapped) text. */
	position(): { row: number; column: number } {
		const before = this.value.slice(0, this.cursor).split("\n");
		return { row: before.length - 1, column: (before.at(-1) ?? "").length };
	}

	/** Up within a multi-line prompt; false when already on the first line, so
	 * the caller goes back in history instead. */
	lineUp(): boolean {
		const { row, column } = this.position();
		if (row === 0) return false;
		const lines = this.value.split("\n");
		const target = lines[row - 1] ?? "";
		const offset = lines
			.slice(0, row - 1)
			.reduce((sum, line) => sum + line.length + 1, 0);
		this.cursor = offset + Math.min(column, target.length);
		return true;
	}

	lineDown(): boolean {
		const { row, column } = this.position();
		const lines = this.value.split("\n");
		if (row >= lines.length - 1) return false;
		const target = lines[row + 1] ?? "";
		const offset = lines
			.slice(0, row + 1)
			.reduce((sum, line) => sum + line.length + 1, 0);
		this.cursor = offset + Math.min(column, target.length);
		return true;
	}

	historyMove(delta: number): void {
		if (delta < 0 && this.historyIndex === this.history.length) {
			this.draft = this.value;
		}
		this.historyIndex = Math.max(
			0,
			Math.min(this.history.length, this.historyIndex + delta),
		);
		this.value =
			this.historyIndex === this.history.length
				? this.draft
				: (this.history[this.historyIndex] ?? "");
		this.cursor = this.value.length;
	}

	/** The newest history entry containing `query` (default: the prompt's
	 * text), older than `before` when given, for Ctrl-R pressed again. */
	reverseSearch(
		query = this.value,
		before = this.history.length,
	): string | undefined {
		const lower = query.toLowerCase();
		for (
			let index = Math.min(before, this.history.length) - 1;
			index >= 0;
			index--
		) {
			const entry = this.history[index] as string;
			if (entry.toLowerCase().includes(lower)) {
				this.lastSearchIndex = index;
				this.value = entry;
				this.cursor = entry.length;
				return entry;
			}
		}
		return undefined;
	}

	lastSearchIndex = -1;

	/** The `/command` or `@path` word the cursor is in, for the suggestion
	 * menu. */
	token(): { kind: "/" | "@"; text: string; start: number } | undefined {
		const before = this.value.slice(0, this.cursor);
		const slash = before.match(/^\/([^\s]*)$/);
		if (slash) return { kind: "/", text: before, start: 0 };
		const at = before.match(/(?:^|\s)(@[^\s]*)$/);
		if (at?.[1])
			return { kind: "@", text: at[1], start: before.length - at[1].length };
		return undefined;
	}

	/** Replaces the current token with a chosen suggestion. */
	accept(choice: string): void {
		const token = this.token();
		if (!token) return;
		const after = this.value.slice(this.cursor).replace(/^[^\s]*/, "");
		const space = choice.endsWith("/") ? "" : " ";
		this.value =
			this.value.slice(0, token.start) +
			choice +
			space +
			after.replace(/^ /, "");
		this.cursor = token.start + choice.length + space.length;
	}

	/** Tab completion to the longest common prefix of the matches. */
	complete(): void {
		const prefix = this.value
			.slice(0, this.cursor)
			.match(/(?:^|\s)([/@][^\s]*)$/)?.[1];
		if (!prefix) return;
		const matches = this.completions.filter((item) => item.startsWith(prefix));
		if (matches.length === 0) return;
		let common = matches[0] as string;
		for (const match of matches.slice(1)) {
			while (!match.startsWith(common)) common = common.slice(0, -1);
		}
		const addition = (matches.length === 1 ? `${common} ` : common).slice(
			prefix.length,
		);
		this.insert(addition);
	}
}
