/**
 * Lets the agent read what a HitchQuill view shows (the `app_view` tool).
 *
 * Every HitchQuill webview page installs this once. The app asks a page for its
 * text with a `hitchquillUiSnapshot` message and the page answers with the text of
 * what the person sees, in reading order: headings, paragraphs, tables as lines
 * with " | ", button and link labels, and the values of form controls. Nothing
 * is clicked or changed. Secrets are masked, password fields and anything
 * marked `data-private` are left out.
 *
 * Walking the page (collectLines) and shaping what is sent back
 * (formatSnapshot) are kept apart so the second is plain string work that can be
 * tested without a browser.
 */

export const DEFAULT_MAX_CHARS = 12_000;
export const MAX_CHARS_CAP = 24_000;
/** How many outline entries a page reports. */
const MAX_OUTLINE = 60;
/** Lines of context kept around each match of a query. */
const CONTEXT_LINES = 1;

/** Hides what looks like a secret by its name or shape (the same idea as the
 * cloud worker's maskSecrets, kept local so the page needs nothing else). */
export function maskSecrets(text) {
	return (
		String(text ?? "")
			.replace(
				/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|CREDENTIAL)[A-Za-z0-9_]*)=\S+/gi,
				"$1=***",
			)
			.replace(
				/(--?[A-Za-z-]*(?:token|secret|password|passwd|key|auth)[A-Za-z-]*[= ])\S+/gi,
				"$1***",
			)
			.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 ***")
			.replace(/(:\/\/[^/\s:@]+:)[^/\s@]+@/g, "$1***@")
			.replace(/\b[A-Fa-f0-9]{32,}\b/g, "***")
			// A long token has digits and both cases; a long lowercase branch name does not.
			.replace(
				/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])[A-Za-z0-9_-]{40,}\b/g,
				"***",
			)
	);
}

// ------------------------------------------------------------- formatting

/**
 * Shapes the page's lines into what is sent back: only the lines that match
 * `query` (with a line of context each side), then `maxChars` of it from
 * `offset`. Pure.
 */
export function formatSnapshot(lines, options = {}) {
	const maxChars = Math.min(
		MAX_CHARS_CAP,
		Math.max(1, Math.floor(Number(options.maxChars) || DEFAULT_MAX_CHARS)),
	);
	const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
	const query = String(options.query ?? "")
		.trim()
		.toLowerCase();
	let chosen = lines;
	let matches;
	if (query) {
		const keep = new Set();
		matches = 0;
		lines.forEach((line, index) => {
			if (!line.toLowerCase().includes(query)) return;
			matches++;
			for (
				let at = Math.max(0, index - CONTEXT_LINES);
				at <= Math.min(lines.length - 1, index + CONTEXT_LINES);
				at++
			)
				keep.add(at);
		});
		chosen = [];
		let previous = -2;
		for (const index of [...keep].sort((left, right) => left - right)) {
			if (previous >= 0 && index !== previous + 1) chosen.push("…");
			chosen.push(lines[index]);
			previous = index;
		}
	}
	const all = maskSecrets(chosen.join("\n"));
	const text = all.slice(offset, offset + maxChars);
	return {
		text,
		total: all.length,
		from: all.length === 0 ? 0 : Math.min(offset, all.length),
		to: Math.min(all.length, offset + text.length),
		...(matches !== undefined ? { matches } : {}),
	};
}

// ------------------------------------------------------------- the walk

const SKIP = new Set([
	"SCRIPT",
	"STYLE",
	"NOSCRIPT",
	"SVG",
	"TEMPLATE",
	"HEAD",
	"LINK",
	"META",
	"TITLE",
]);
const BLOCK = new Set([
	"ADDRESS",
	"ARTICLE",
	"ASIDE",
	"BLOCKQUOTE",
	"DD",
	"DETAILS",
	"DIV",
	"DL",
	"DT",
	"FIELDSET",
	"FIGCAPTION",
	"FIGURE",
	"FOOTER",
	"FORM",
	"HEADER",
	"HR",
	"LI",
	"MAIN",
	"NAV",
	"OL",
	"P",
	"PRE",
	"SECTION",
	"SUMMARY",
	"UL",
]);
const NO_VALUE_INPUTS = new Set([
	"password",
	"hidden",
	"file",
	"button",
	"submit",
	"reset",
	"image",
]);

const attr = (node, name) =>
	typeof node.getAttribute === "function"
		? (node.getAttribute(name) ?? "")
		: "";
const has = (node, name) =>
	typeof node.hasAttribute === "function" ? node.hasAttribute(name) : false;

/** Whether the person cannot see this element. */
function hiddenByDefault(node) {
	if (node.hidden === true || has(node, "hidden")) return true;
	if (attr(node, "aria-hidden") === "true") return true;
	if (typeof globalThis.getComputedStyle === "function") {
		try {
			const style = globalThis.getComputedStyle(node);
			if (style.display === "none" || style.visibility === "hidden")
				return true;
		} catch {
			// Not an element a style can be read for.
		}
	}
	return false;
}

/**
 * The lines of text a person sees under `root`, in reading order, and an
 * outline of its headings. `options.isHidden` replaces the visibility test (for
 * tests). Never reads password fields or anything marked `data-private`.
 */
export function collectLines(root, options = {}) {
	const isHidden = options.isHidden ?? hiddenByDefault;
	const lines = [];
	const outline = [];
	let buffer = "";
	const flush = () => {
		const text = buffer.replace(/[ \t ]+/g, " ").trim();
		if (text) lines.push(text);
		buffer = "";
	};
	const skipped = (node) =>
		node.nodeType !== 1 ||
		SKIP.has(String(node.tagName).toUpperCase()) ||
		has(node, "data-private") ||
		isHidden(node);

	/** Text of an element on one line (a table cell, a label). */
	const inline = (node) => {
		if (node.nodeType === 3) return node.nodeValue ?? "";
		if (skipped(node)) return "";
		const tag = String(node.tagName).toUpperCase();
		if (tag === "BR") return " ";
		if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
			return controlText(node);
		}
		let text = "";
		for (const child of node.childNodes ?? []) text += inline(child);
		return BLOCK.has(tag) ? ` ${text} ` : text;
	};
	const squash = (text) => text.replace(/\s+/g, " ").trim();

	const label = (node) =>
		squash(
			attr(node, "aria-label") ||
				(node.labels?.[0] ? inline(node.labels[0]) : "") ||
				attr(node, "title") ||
				attr(node, "placeholder") ||
				attr(node, "name") ||
				attr(node, "id"),
		);
	function controlText(node) {
		const tag = String(node.tagName).toUpperCase();
		const type = (attr(node, "type") || node.type || "text").toLowerCase();
		if (NO_VALUE_INPUTS.has(type)) return "";
		const name = label(node);
		if (type === "checkbox" || type === "radio")
			return `${node.checked ? "[x]" : "[ ]"} ${name}`.trim();
		let value = "";
		if (tag === "SELECT") {
			const options = [...(node.options ?? [])];
			const selected = options.filter((option) => option.selected);
			value = selected
				.map((option) => squash(option.textContent ?? ""))
				.join(", ");
		} else value = String(node.value ?? "");
		value = value.replace(/\s+/g, " ").trim();
		return name ? `${name}: ${value}` : value;
	}

	function table(node) {
		const rows = [];
		const find = (parent) => {
			for (const child of parent.childNodes ?? []) {
				if (child.nodeType !== 1 || skipped(child)) continue;
				const tag = String(child.tagName).toUpperCase();
				if (tag === "TR") {
					const cells = [];
					for (const cell of child.childNodes ?? []) {
						if (cell.nodeType !== 1 || skipped(cell)) continue;
						const cellTag = String(cell.tagName).toUpperCase();
						if (cellTag === "TD" || cellTag === "TH")
							cells.push(squash(inline(cell)));
					}
					if (cells.some(Boolean)) rows.push(cells.join(" | "));
				} else find(child);
			}
		};
		find(node);
		for (const row of rows) lines.push(row);
	}

	const walk = (node) => {
		if (node.nodeType === 3) {
			buffer += node.nodeValue ?? "";
			return;
		}
		if (skipped(node)) return;
		const tag = String(node.tagName).toUpperCase();
		if (tag === "TABLE") {
			flush();
			table(node);
			return;
		}
		if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
			const text = controlText(node);
			if (text) {
				flush();
				lines.push(text);
			}
			return;
		}
		if (tag === "BR") {
			flush();
			return;
		}
		const heading = /^H([1-6])$/.exec(tag);
		const block = Boolean(heading) || BLOCK.has(tag);
		if (block) flush();
		const before = lines.length;
		// A closed <details> shows only its summary.
		const closed = tag === "DETAILS" && !node.open && !has(node, "open");
		for (const child of node.childNodes ?? []) {
			if (
				closed &&
				!(
					child.nodeType === 1 &&
					String(child.tagName).toUpperCase() === "SUMMARY"
				)
			)
				continue;
			walk(child);
		}
		if (block) flush();
		if (heading) {
			const text = lines.slice(before).join(" ");
			if (text && outline.length < MAX_OUTLINE)
				outline.push(`${"#".repeat(Number(heading[1]))} ${text}`);
		}
	};
	walk(root);
	flush();
	return { lines, outline };
}

// ------------------------------------------------------------- installing

/** Answers the app's `hitchquillUiSnapshot` requests for this page. Call once. */
export function installUiSnapshot(vscode, doc = globalThis.document) {
	globalThis.addEventListener("message", (event) => {
		const data = event?.data;
		if (data?.type !== "hitchquillUiSnapshot" || typeof data.reqId !== "string")
			return;
		try {
			const { lines, outline } = collectLines(doc.body);
			vscode.postMessage({
				type: "hitchquillUiSnapshot",
				reqId: data.reqId,
				title: doc.title || "",
				outline: outline.map(maskSecrets),
				...formatSnapshot(lines, {
					query: data.query,
					maxChars: data.maxChars,
					offset: data.offset,
				}),
			});
		} catch (error) {
			vscode.postMessage({
				type: "hitchquillUiSnapshot",
				reqId: data.reqId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});
}
