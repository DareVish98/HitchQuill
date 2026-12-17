// A unified diff as a readable view for the Review panel: line numbers on both
// sides, long unchanged stretches folded into one line you can open, and either
// one column (unified) or two (split). Pure DOM, no host calls.
import { highlightCode, numberedDiffLines } from "./chat-ui.mjs";

/** Unchanged lines kept on each side of a change before the rest folds. */
const CONTEXT = 3;

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** Diff lines, with each run of unchanged lines longer than the context
 * collapsed into a `{ kind: "fold", lines: [...] }` entry. */
export function foldDiff(unified = "") {
	const lines = numberedDiffLines(unified).filter(
		(line) => line.kind !== "meta",
	);
	const out = [];
	let index = 0;
	while (index < lines.length) {
		const line = lines[index];
		if (line.kind !== "context") {
			out.push(line);
			index++;
			continue;
		}
		let end = index;
		while (end < lines.length && lines[end].kind === "context") end++;
		const run = lines.slice(index, end);
		const before =
			index === 0 || lines[index - 1].kind === "hunk" ? 0 : CONTEXT;
		const after = end === lines.length ? 0 : CONTEXT;
		if (run.length > before + after + 2) {
			out.push(...run.slice(0, before));
			out.push({ kind: "fold", lines: run.slice(before, run.length - after) });
			out.push(...run.slice(run.length - after));
		} else out.push(...run);
		index = end;
	}
	return out;
}

function code(text, language) {
	const span = el("span", "dv-code");
	span.innerHTML = highlightCode(text, language).html;
	return span;
}

function number(value) {
	return el(
		"span",
		"dv-num",
		value === null || value === undefined ? "" : String(value),
	);
}

function foldRow(entry, redraw) {
	const row = el("button", "dv-fold");
	row.type = "button";
	row.textContent = `${entry.lines.length} unchanged line${entry.lines.length === 1 ? "" : "s"}`;
	row.addEventListener("click", () => {
		entry.open = true;
		redraw();
	});
	return row;
}

function unifiedRows(entries, language, redraw) {
	const rows = [];
	for (const entry of entries) {
		if (entry.kind === "fold" && !entry.open) {
			rows.push(foldRow(entry, redraw));
			continue;
		}
		for (const line of entry.kind === "fold" ? entry.lines : [entry]) {
			if (line.kind === "hunk") {
				rows.push(
					el(
						"div",
						"dv-hunk",
						line.text.replace(/^@@[^@]*@@\s*/, "") || line.text,
					),
				);
				continue;
			}
			const row = el("div", `dv-line dv-${line.kind}`);
			const marker = line.kind === "add" ? "+" : line.kind === "del" ? "−" : "";
			row.append(
				number(line.oldLine),
				number(line.newLine),
				el("span", "dv-mark", marker),
				code(line.text, language),
			);
			rows.push(row);
		}
	}
	return rows;
}

/** Pairs each removed line with the added line that replaces it, so the two
 * sides line up; a lone addition or removal leaves a blank on the other side. */
function splitRows(entries, language, redraw) {
	const rows = [];
	const flat = [];
	for (const entry of entries) {
		if (entry.kind === "fold" && !entry.open) flat.push(entry);
		else if (entry.kind === "fold") flat.push(...entry.lines);
		else flat.push(entry);
	}
	let index = 0;
	const side = (line, which) => {
		const cell = el("div", `dv-line dv-${line ? line.kind : "empty"}`);
		cell.append(
			number(line ? (which === "old" ? line.oldLine : line.newLine) : null),
			el(
				"span",
				"dv-mark",
				line?.kind === "add" ? "+" : line?.kind === "del" ? "−" : "",
			),
			line ? code(line.text, language) : el("span", "dv-code"),
		);
		return cell;
	};
	while (index < flat.length) {
		const line = flat[index];
		if (line.kind === "fold") {
			const wide = foldRow(line, redraw);
			wide.classList.add("dv-wide");
			rows.push(wide);
			index++;
		} else if (line.kind === "hunk") {
			const hunk = el(
				"div",
				"dv-hunk dv-wide",
				line.text.replace(/^@@[^@]*@@\s*/, "") || line.text,
			);
			rows.push(hunk);
			index++;
		} else if (line.kind === "context") {
			rows.push(side(line, "old"), side(line, "new"));
			index++;
		} else {
			const removed = [];
			const added = [];
			while (flat[index]?.kind === "del") removed.push(flat[index++]);
			while (flat[index]?.kind === "add") added.push(flat[index++]);
			const pairs = Math.max(removed.length, added.length);
			for (let at = 0; at < pairs; at++)
				rows.push(side(removed[at], "old"), side(added[at], "new"));
		}
	}
	return rows;
}

/**
 * The diff for one file. `mode` is "unified" or "split". Folded stretches open
 * when clicked and stay open across a redraw.
 */
export function renderDiff(file, mode = "unified") {
	const language =
		String(file.path || "")
			.split(".")
			.pop() || "text";
	const entries = foldDiff(file.unified || "");
	const host = el("div", `dv dv-${mode}`);
	host.setAttribute("role", "table");
	host.setAttribute("aria-label", `Changes in ${file.path}`);
	// The rows sit in one box as wide as the longest line, so a long line
	// scrolls sideways and every row's tint still reaches the end.
	const body = el("div", "dv-body");
	host.append(body);
	const draw = () => {
		body.replaceChildren(
			...(mode === "split"
				? splitRows(entries, language, draw)
				: unifiedRows(entries, language, draw)),
		);
	};
	draw();
	return host;
}
