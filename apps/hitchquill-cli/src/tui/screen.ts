/** Draws like Claude Code: finished output is printed once into the
 * terminal's own scrollback (so it scrolls, selects and copies natively),
 * and only the live area at the bottom (spinner, prompt, menus) is redrawn
 * in place. No alternate screen. */
export class LiveScreen {
	/** Rows of the live area on screen now, and the one the cursor is on. */
	private rows = 0;
	private cursorRow = 0;

	constructor(private readonly out: { write(text: string): unknown }) {}

	/** Prints `committed` rows above the live area, then redraws it. Every
	 * row must already fit the terminal's width. */
	draw(
		committed: readonly string[],
		live: readonly string[],
		cursor: { row: number; column: number },
	): void {
		let text = "\u001b[?2026h\u001b[?25l\r";
		if (this.cursorRow > 0) text += `\u001b[${this.cursorRow}A`;
		text += "\u001b[J";
		for (const row of committed) text += `${row}\u001b[0m\r\n`;
		text += live.map((row) => `${row}\u001b[0m`).join("\r\n");
		const up = live.length - 1 - cursor.row;
		if (up > 0) text += `\u001b[${up}A`;
		text += "\r";
		if (cursor.column > 0) text += `\u001b[${cursor.column}C`;
		text += "\u001b[?25h\u001b[?2026l";
		this.rows = live.length;
		this.cursorRow = Math.max(0, Math.min(cursor.row, live.length - 1));
		this.out.write(text);
	}

	/** Clears the screen and scrollback, for a full reprint (resize,
	 * Ctrl-L, a rewound chat). */
	reset(): void {
		this.out.write("\u001b[2J\u001b[3J\u001b[H");
		this.rows = 0;
		this.cursorRow = 0;
	}

	/** Removes the live area and leaves the cursor on a fresh line, for exit
	 * or handing the terminal to another program. */
	release(): void {
		let text = "\r";
		if (this.cursorRow > 0) text += `\u001b[${this.cursorRow}A`;
		text += "\u001b[J\u001b[?25h";
		this.rows = 0;
		this.cursorRow = 0;
		this.out.write(text);
	}

	get height(): number {
		return this.rows;
	}
}
