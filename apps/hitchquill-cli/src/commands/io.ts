/** What a command group needs from the CLI: where to print, and the process
 * context. Passed in so these files never import `index.ts` (which imports
 * them). */
export type CommandIo = {
	json: boolean;
	env: NodeJS.ProcessEnv;
	workspace: string;
	flags: Record<string, string | boolean | string[]>;
	/** Print a result: JSON through the CLI's envelope, or the text lines. */
	emit(value: unknown, text?: string): void;
};

export class CommandUsageError extends Error {}

export function requireArg(value: string | undefined, label: string): string {
	if (!value) throw new CommandUsageError(`missing ${label}`);
	return value;
}

/** Fixed-width table for human output. */
export function table(rows: string[][]): string {
	const widths = rows[0]?.map((_, column) =>
		Math.max(...rows.map((row) => (row[column] ?? "").length)),
	);
	return rows
		.map((row) =>
			row
				.map((cell, column) =>
					column === row.length - 1 ? cell : cell.padEnd(widths?.[column] ?? 0),
				)
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
}

/** One line of a longer text, for a table cell. */
export function clip(text: string, length = 60): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}
