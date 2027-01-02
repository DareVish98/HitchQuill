import type { Palette } from "./text.js";

/** Markdown as a terminal shows it: headings bold, code coloured, bullets
 * drawn, links with their address. Works line by line so a streaming answer
 * can be printed as each line completes; the only state is an open code
 * fence. */
export function renderMarkdown(
	lines: readonly string[],
	paint: Palette,
	/** The open fence, carried from one part of a text to the next. */
	state: { fence?: string } = {},
): string[] {
	const out: string[] = [];
	let { fence } = state;
	for (const line of lines) {
		const opener = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)/);
		if (fence) {
			if (opener && line.trim().startsWith(fence)) {
				fence = undefined;
				continue;
			}
			out.push(`  ${paint.cyan(line)}`);
			continue;
		}
		if (opener?.[1]) {
			fence = opener[1];
			if (opener[2]) out.push(paint.dim(`  ${opener[2]}`));
			continue;
		}
		out.push(renderBlockLine(line, paint));
	}
	state.fence = fence;
	return out;
}

function renderBlockLine(line: string, paint: Palette): string {
	const heading = line.match(/^(#{1,6})\s+(.*)$/);
	if (heading) return paint.bold(inline(heading[2] ?? "", paint));
	if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return paint.dim("─".repeat(40));
	const quote = line.match(/^\s*>\s?(.*)$/);
	if (quote)
		return `${paint.dim("│")} ${paint.italic(inline(quote[1] ?? "", paint))}`;
	const bullet = line.match(/^(\s*)[-*+]\s+(\[[ xX]\]\s+)?(.*)$/);
	if (bullet) {
		const box = bullet[2]
			? /x/i.test(bullet[2])
				? `${paint.green("☒")} `
				: "☐ "
			: "";
		return `${bullet[1]}• ${box}${inline(bullet[3] ?? "", paint)}`;
	}
	const numbered = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
	if (numbered)
		return `${numbered[1]}${numbered[2]}. ${inline(numbered[3] ?? "", paint)}`;
	return inline(line, paint);
}

/** Bold, italics, inline code and links within one line. */
export function inline(text: string, paint: Palette): string {
	const parts = text.split(/(`[^`]+`)/);
	return parts
		.map((part) => {
			if (part.length > 2 && part.startsWith("`") && part.endsWith("`"))
				return paint.cyan(part.slice(1, -1));
			return part
				.replace(/\*\*([^*]+)\*\*/g, (_, inner: string) => paint.bold(inner))
				.replace(/__([^_]+)__/g, (_, inner: string) => paint.bold(inner))
				.replace(
					/(^|[^*\w])\*([^*\s][^*]*)\*(?!\*)/g,
					(_, before: string, inner: string) => before + paint.italic(inner),
				)
				.replace(
					/\[([^\]]+)\]\(([^)\s]+)\)/g,
					(_, label: string, url: string) =>
						label === url
							? paint.blue(url)
							: `${label} ${paint.dim(`(${url})`)}`,
				);
		})
		.join("");
}
