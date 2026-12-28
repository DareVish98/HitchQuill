import { iconSvg } from "./icons.mjs";

const LANGUAGE_ALIASES = {
	js: "javascript",
	jsx: "javascript",
	ts: "typescript",
	tsx: "typescript",
	py: "python",
	rb: "ruby",
	sh: "shell",
	bash: "shell",
};

const KEYWORDS = new Set([
	"as",
	"async",
	"await",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"def",
	"do",
	"else",
	"enum",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"from",
	"function",
	"if",
	"import",
	"in",
	"interface",
	"let",
	"new",
	"null",
	"of",
	"return",
	"static",
	"super",
	"switch",
	"this",
	"throw",
	"true",
	"try",
	"type",
	"undefined",
	"var",
	"while",
	"with",
	"yield",
]);

export function escapeHtml(value) {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

export function normalizeLanguage(language = "") {
	const normalized = String(language)
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9+#.-]/g, "");
	return LANGUAGE_ALIASES[normalized] || normalized || "text";
}

export function highlightCode(source, language = "") {
	const normalized = normalizeLanguage(language);
	const tokenPattern =
		/(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g;
	let html = "";
	let cursor = 0;
	for (const match of String(source).matchAll(tokenPattern)) {
		const index = match.index ?? 0;
		html += escapeHtml(String(source).slice(cursor, index));
		const value = match[0];
		let kind = "";
		if (match[1]) kind = "comment";
		else if (match[2]) kind = "string";
		else if (match[3]) kind = "number";
		else if (KEYWORDS.has(value)) kind = "keyword";
		html += kind
			? `<span class="tok-${kind}">${escapeHtml(value)}</span>`
			: escapeHtml(value);
		cursor = index + value.length;
	}
	html += escapeHtml(String(source).slice(cursor));
	return { language: normalized, html };
}

// Matches a markdown [text](url) link, or a bare http(s):// URL run —
// checked in that order so a URL already wrapped in [text](...) doesn't
// also get caught (and double-wrapped) by the bare-URL branch. Common
// trailing punctuation (a period ending the sentence, a comma, a closing
// paren the URL itself didn't open, ...) is peeled off a bare URL match and
// placed back outside the link, so "...merge_requests/2687." doesn't link
// the trailing period along with it.
const LINK_PATTERN =
	/\[([^\]\n]+)\]\(((?:https?:\/\/|(?:hitchquill|tandem):\/\/canvas\/|file:\/\/\/|(?:\.{0,2}\/)?[^\s)]+\.[a-z0-9][a-z0-9._-]*)[^\s)]*)\)|(https?:\/\/[^\s<>"')\]]+)/gi;

const LOCAL_FILE_PATH_PATTERN =
	/^(?:file:\/\/\/)?[^\s`]+\.[a-z0-9][a-z0-9._-]*$/i;

/** `src/a.ts:12` or `src/a.ts:12-20` → the path plus its line range. A path
 * without a line suffix comes back unchanged with no line. */
export function splitFileLine(value = "") {
	const match = String(value).match(/^(.*?):(\d+)(?:-(\d+))?$/);
	if (!match?.[1]) return { path: String(value) };
	const line = Number(match[2]);
	const lineEnd = match[3] ? Number(match[3]) : undefined;
	return {
		path: match[1],
		line: line > 0 ? line : undefined,
		lineEnd: lineEnd && lineEnd >= line ? lineEnd : undefined,
	};
}

function safeLocalPath(value) {
	const { path } = splitFileLine(value);
	return (
		LOCAL_FILE_PATH_PATTERN.test(path) &&
		(!/^[a-z][a-z0-9+.-]*:\/\//i.test(path) || path.startsWith("file:///"))
	);
}

/** data-* attributes that open a local file (at a line, when one is given). */
function fileLinkAttributes(value) {
	const { path, line, lineEnd } = splitFileLine(value);
	return `data-open-file="${path}"${line ? ` data-line="${line}"` : ""}${lineEnd ? ` data-line-end="${lineEnd}"` : ""}`;
}

function safeCanvasPath(path) {
	return CANVAS_PATH_PATTERN.test(path) && safeLocalPath(path);
}

/** The file a canvas link names: hitchquill://canvas/<path>, or
 * tandem://canvas/<path> in chats from before the rename. */
function canvasLinkPath(url) {
	const match = /^(?:hitchquill|tandem):\/\/canvas\/(.+)$/.exec(url);
	return match ? match[1] : undefined;
}

const CANVAS_ONLY_LINE = /^\s*\[([^\]\n]+)\]\(([^\s)]+)\)\s*[.!]?\s*$/;

/**
 * A line that is nothing but a link to an HTML canvas becomes a card: what was
 * made, with Open and Publish beside it. A link inside a sentence stays a link.
 * Publishing is offered only for a file inside the workspace.
 */
function canvasCard(line) {
	const match = CANVAS_ONLY_LINE.exec(escapeHtml(line));
	if (!match) return null;
	const target = match[2];
	const path = canvasLinkPath(target) ?? target;
	if (/^https?:\/\//i.test(path) || !/\.html?$/i.test(path)) return null;
	if (!safeCanvasPath(path)) return null;
	return renderCanvasCard(path, !/^(?:file:|\.\.|\/)/.test(path) ? path : "");
}

/** True when two paths name the same canvas file. The reply's own link is
 * usually relative (`artifacts/x.html`) while the file the agent wrote is
 * absolute (`/Users/me/repo/artifacts/x.html`), and a file outside the
 * workspace has no relative form to match on, so a relative path also matches
 * the tail of an absolute one. */
export function sameCanvasPath(a, b) {
	const clean = (value) =>
		String(value ?? "")
			.replace(/^hitchquill:\/\/canvas\//, "")
			.replace(/^file:\/\//, "")
			.replace(/^\.\//, "");
	const left = clean(a);
	const right = clean(b);
	if (!left || !right) return false;
	if (left === right) return true;
	const isAbsolute = (value) => value.startsWith("/");
	if (isAbsolute(left) && !isAbsolute(right) && !right.startsWith(".."))
		return left.endsWith(`/${right}`);
	if (isAbsolute(right) && !isAbsolute(left) && !left.startsWith(".."))
		return right.endsWith(`/${left}`);
	return false;
}

/**
 * The card for a canvas on this computer. `publishPath` is the workspace path
 * Publish sends; with none, the card has Open only.
 */
export function canvasCardForPath(path, publishPath = "", published = null) {
	return renderCanvasCard(
		escapeHtml(String(path)),
		escapeHtml(String(publishPath)),
		published,
	);
}

/** Both paths are already escaped for HTML. */
function renderCanvasCard(path, publishPath, published = null) {
	if (!safeCanvasPath(path)) return null;
	// Titled the way the Made for you panel titles the same file.
	const stem = path
		.split("/")
		.pop()
		.replace(/\.(?:html?|canvas\.tsx)$/i, "");
	const spaced = stem.replace(/[_-]+/g, " ").trim() || stem;
	const name = spaced.charAt(0).toUpperCase() + spaced.slice(1);
	// Already published: no Publish button (it is published). If the file has
	// changed since, the one action is to publish the update.
	const label = published ? "Publish update" : "Publish";
	const publish =
		publishPath && (!published || published.changed)
			? `<button type="button" class="t-btn" data-publish-canvas="${publishPath}">${iconSvg("upload", { size: "sm" })}<span>${label}</span></button>`
			: "";
	return (
		`<div class="artifact-card canvas-card" data-publish-path="${publishPath}" role="group" aria-label="HTML canvas: ${name}">` +
		`<div class="artifact-thumb" aria-hidden="true"><i class="heading"></i><i></i><i></i><i class="short"></i><i></i><i class="short"></i></div>` +
		`<div class="artifact-meta"><h3 class="artifact-title">${name}</h3>` +
		`<p class="artifact-sub">HTML canvas · ${
			published
				? published.changed
					? "Published · changed since"
					: "Published"
				: "On this computer"
		}</p>` +
		`<code class="artifact-url">${path}</code>` +
		`<div class="artifact-actions"><a href="#" class="t-btn t-primary" data-open-canvas="${path}">${iconSvg("external", { size: "sm" })}<span>Open</span></a>${publish}</div>` +
		`</div></div>`
	);
}

function linkifyInline(html) {
	return html.replace(LINK_PATTERN, (match, mdText, mdUrl, bareUrl) => {
		if (mdUrl) {
			if (
				canvasLinkPath(mdUrl) !== undefined ||
				(!/^https?:\/\//i.test(mdUrl) && /\.html?$/i.test(mdUrl))
			) {
				const path = canvasLinkPath(mdUrl) ?? mdUrl;
				if (safeCanvasPath(path)) {
					return `<a href="#" data-open-canvas="${path}">${mdText}</a>`;
				}
				return match;
			}
			if (safeLocalPath(mdUrl)) {
				return `<a href="#" ${fileLinkAttributes(mdUrl)}>${mdText}</a>`;
			}
			return `<a href="#" data-external-link="${mdUrl}">${mdText}</a>`;
		}
		const trailing = bareUrl.match(/[.,;:!?)]+$/)?.[0] ?? "";
		const url = trailing ? bareUrl.slice(0, -trailing.length) : bareUrl;
		return `<a href="#" data-external-link="${url}">${url}</a>${trailing}`;
	});
}

// A canvas path (ending in .canvas.tsx or .html/.htm)
// mentioned in the model's own narration (e.g. "Created and opened
// `foo.canvas.tsx`.") was plain inline code with no way to act on it, even
// though the exact same path is already openable via the hitchquill.openCanvas
// command (see CanvasManager#open). Recognize it here and render it as a
// clickable link instead of inert `code` -- same click-to-open convention as
// the "View output" card button, minus the round trip through a card.
const CANVAS_PATH_PATTERN =
	/^(?:file:\/\/\/)?[^\s`]+(?:\.canvas\.tsx|\.html?)$/i;

// Pictures a plan shows, keyed by the path the plan wrote. The extension
// reads the files (the page cannot) and sends them as data addresses.
let markdownImages = {};
export function setMarkdownImages(images) {
	markdownImages = images && typeof images === "object" ? images : {};
}

function inlineMarkdown(value) {
	let result = escapeHtml(value);
	const pictures = [];
	result = result.replace(
		/!\[([^\]\n]*)\]\(\s*(?:&lt;)?([^)\s]+?)(?:&gt;)?\s*\)/g,
		(whole, caption, path) => {
			const key = Object.keys(markdownImages).find(
				(candidate) => escapeHtml(candidate) === path,
			);
			const source = key ? markdownImages[key] : undefined;
			if (
				typeof source !== "string" ||
				!/^data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/=]+$/.test(source)
			)
				return caption ? `<em>${caption}</em>` : whole;
			pictures.push(
				`<img class="markdown-image" src="${source}" alt="${caption}" loading="lazy">`,
			);
			return `@@hitchquill-image-${pictures.length - 1}@@`;
		},
	);
	result = result.replace(/`([^`\n]+)`/g, (_match, code) => {
		if (safeCanvasPath(code)) {
			return `<code><a href="#" data-open-canvas="${code}">${code}</a></code>`;
		}
		if (safeLocalPath(code)) {
			return `<code><a href="#" ${fileLinkAttributes(code)}>${code}</a></code>`;
		}
		return `<code>${code}</code>`;
	});
	result = result.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
	result = result.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
	result = result.replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>");
	result = linkifyInline(result);
	return result.replace(
		/@@hitchquill-image-(\d+)@@/g,
		(_whole, index) => pictures[Number(index)] ?? "",
	);
}

function splitTableRow(line) {
	let trimmed = line.trim();
	if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
	if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
	return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorRow(line) {
	const cells = splitTableRow(line);
	return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function renderProse(source) {
	const lines = String(source).split("\n");
	const output = [];
	let list = [];
	let listTag = "ul";
	let listStart = 1;
	const flushList = () => {
		if (!list.length) return;
		output.push(
			`<${listTag}${listTag === "ol" && listStart !== 1 ? ` start="${listStart}"` : ""}>${list.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</${listTag}>`,
		);
		list = [];
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		// GFM table: a "| a | b |" header row immediately followed by a
		// "|---|---|" separator row. Column alignment (":---:") is parsed but
		// not rendered — plain left-aligned cells cover the common case.
		if (
			line.includes("|") &&
			i + 1 < lines.length &&
			isTableSeparatorRow(lines[i + 1])
		) {
			flushList();
			const header = splitTableRow(line);
			const rows = [];
			let cursor = i + 2;
			while (
				cursor < lines.length &&
				lines[cursor].trim() &&
				lines[cursor].includes("|")
			) {
				rows.push(splitTableRow(lines[cursor]));
				cursor++;
			}
			output.push(
				`<table><thead><tr>${header
					.map((cell) => `<th>${inlineMarkdown(cell)}</th>`)
					.join("")}</tr></thead><tbody>${rows
					.map(
						(row) =>
							`<tr>${row.map((cell) => `<td>${inlineMarkdown(cell)}</td>`).join("")}</tr>`,
					)
					.join("")}</tbody></table>`,
			);
			i = cursor - 1;
			continue;
		}
		const listMatch = line.match(/^\s*[-*+]\s+(.+)$/);
		if (listMatch) {
			if (list.length && listTag !== "ul") flushList();
			listTag = "ul";
			list.push(listMatch[1]);
			continue;
		}
		const orderedMatch = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
		if (orderedMatch) {
			if (list.length && listTag !== "ol") flushList();
			if (!list.length) listStart = Number(orderedMatch[1]);
			listTag = "ol";
			list.push(orderedMatch[2]);
			continue;
		}
		flushList();
		const heading = line.match(/^(#{1,4})\s+(.+)$/);
		if (heading) {
			const level = heading[1].length;
			output.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
		} else if (/^\s*>\s?/.test(line)) {
			output.push(
				`<blockquote>${inlineMarkdown(line.replace(/^\s*>\s?/, ""))}</blockquote>`,
			);
		} else if (!line.trim()) {
			output.push("");
		} else {
			output.push(canvasCard(line) ?? `<p>${inlineMarkdown(line)}</p>`);
		}
	}
	flushList();
	return output.join("");
}

export function renderMarkdown(source) {
	const value = String(source).replace(/\r\n?/g, "\n");
	// CommonMark permits up to three leading spaces before a fenced block.
	// Model output frequently uses that indentation inside a numbered item;
	// treating it as prose exposed the literal ```text markers in chat.
	// Be liberal about leading indentation here. Providers commonly place a
	// fenced block under a numbered-list item using four or more spaces. That
	// is technically an indented CommonMark block, but displaying the literal
	// backticks is surprising in chat and makes otherwise valid JSON hard to
	// read. The fence still has to begin a line, so this does not reinterpret
	// inline backticks as a block.
	const fence = /^[ \t]*```([^\r\n`]*)\r?\n?/gm;
	let cursor = 0;
	let html = "";
	while (true) {
		fence.lastIndex = cursor;
		const opening = fence.exec(value);
		if (!opening) break;
		html += renderProse(value.slice(cursor, opening.index));
		const codeStart = fence.lastIndex;
		const closingExpression = /^[ \t]*```\s*$/gm;
		closingExpression.lastIndex = codeStart;
		const closing = closingExpression.exec(value);
		const codeEnd = closing?.index ?? value.length;
		const highlighted = highlightCode(
			value.slice(codeStart, codeEnd),
			opening[1],
		);
		html += `<div class="code-block"><div class="code-header"><span>${escapeHtml(highlighted.language)}</span><button type="button" class="code-copy" aria-label="Copy code">Copy</button></div><pre tabindex="0"><code>${highlighted.html}</code></pre></div>`;
		cursor = closing ? closingExpression.lastIndex : value.length;
		if (!closing) break;
	}
	html += renderProse(value.slice(cursor));
	return html;
}

const MCP_CODE_EXTENSIONS = new Set([
	"c",
	"cc",
	"cpp",
	"cs",
	"css",
	"go",
	"h",
	"html",
	"java",
	"js",
	"jsx",
	"kt",
	"mjs",
	"php",
	"py",
	"rb",
	"rs",
	"sh",
	"sql",
	"swift",
	"ts",
	"tsx",
	"vue",
	"xml",
	"yaml",
	"yml",
]);

function mcpFileKind(path, mimeType = "") {
	const mime = String(mimeType).toLowerCase().split(";")[0].trim();
	const extension = String(path || "")
		.split(/[?#]/)[0]
		.match(/\.([a-z0-9]+)$/i)?.[1]
		?.toLowerCase();
	if (
		mime === "text/markdown" ||
		extension === "md" ||
		extension === "markdown"
	)
		return "markdown";
	if (
		mime === "application/json" ||
		mime.endsWith("+json") ||
		extension === "json"
	)
		return "json";
	if (extension && MCP_CODE_EXTENSIONS.has(extension)) return extension;
	if (mime === "text/javascript") return "js";
	if (mime === "text/typescript") return "ts";
	return "text";
}

function mcpCodeBlock(source, language) {
	const highlighted = highlightCode(source, language);
	return `<div class="mcp-code-block"><div class="mcp-code-label">${escapeHtml(highlighted.language)}</div><pre tabindex="0"><code>${highlighted.html}</code></pre></div>`;
}

function mcpSourcegraphSearch(text) {
	const lines = String(text).split(/\r?\n/);
	if (
		!lines.some((line) => /^#\s+.+\.[a-z0-9]+\s*$/i.test(line)) ||
		!lines.some((line) => /^\s*\d+:/.test(line))
	)
		return null;
	let html = "";
	let snippet = [];
	let language = "text";
	const flush = () => {
		if (!snippet.length) return;
		html += `<div class="mcp-code-block"><div class="mcp-code-label">${escapeHtml(language)}</div><pre tabindex="0"><code>${snippet.join("\n")}</code></pre></div>`;
		snippet = [];
	};
	for (const line of lines) {
		const heading = /^#\s+(.+\.[a-z0-9]+)\s*$/i.exec(line);
		if (heading) {
			flush();
			const path = heading[1].trim();
			language = mcpFileKind(path);
			html += `<div class="mcp-file-title">${escapeHtml(path)}</div>`;
			continue;
		}
		const numbered = /^\s*(\d+):\s?(.*)$/.exec(line);
		if (numbered) {
			snippet.push(
				`<span class="mcp-line-number">${escapeHtml(numbered[1])}</span>  ${highlightCode(numbered[2], language).html}`,
			);
			continue;
		}
		flush();
		if (line.trim())
			html += `<div class="mcp-plain-text">${escapeHtml(line)}</div>`;
	}
	flush();
	return html;
}

function mcpTextBlock(text, path = "", mimeType = "") {
	const content = String(text);
	const sourcegraph = mcpSourcegraphSearch(content);
	if (sourcegraph) return sourcegraph;
	const kind = mcpFileKind(path, mimeType);
	if (kind === "markdown")
		return `<div class="mcp-markdown markdown">${renderMarkdown(content)}</div>`;
	if (kind === "json") {
		let formatted = content;
		try {
			formatted = JSON.stringify(JSON.parse(content), null, 2);
		} catch {
			/* Keep invalid JSON readable. */
		}
		return mcpCodeBlock(formatted, "json");
	}
	if (kind !== "text") return mcpCodeBlock(content, kind);
	return `<pre class="mcp-plain-text" tabindex="0">${escapeHtml(content)}</pre>`;
}

/** Format MCP content blocks without trusting the server's HTML or filenames. */
export function renderMcpResponse(raw, argumentsValue = {}) {
	let result;
	try {
		result = JSON.parse(String(raw));
	} catch {
		return mcpTextBlock(
			raw,
			argumentsValue.path || argumentsValue.filePath || argumentsValue.file,
		);
	}
	const path =
		argumentsValue.path ||
		argumentsValue.filePath ||
		argumentsValue.file ||
		argumentsValue.uri ||
		"";
	if (!result || typeof result !== "object")
		return mcpTextBlock(String(raw), path);
	if (result.isError) {
		const messages = Array.isArray(result.content)
			? result.content
					.filter((part) => part?.type === "text")
					.map((part) => part.text)
					.join("\n")
			: String(raw);
		return `<pre class="mcp-plain-text" tabindex="0">${escapeHtml(messages)}</pre>`;
	}
	const blocks = Array.isArray(result.content) ? result.content : [];
	const rendered = blocks.flatMap((part) => {
		if (!part || typeof part !== "object") return [];
		if (part.type === "text" && typeof part.text === "string")
			return [
				mcpTextBlock(part.text, part.path || part.uri || path, part.mimeType),
			];
		if (part.type === "resource" && typeof part.resource?.text === "string")
			return [
				mcpTextBlock(
					part.resource.text,
					part.resource.uri || path,
					part.resource.mimeType,
				),
			];
		if (part.type === "resource_link")
			return [
				`<div class="mcp-file-title">${escapeHtml(part.title || part.name || part.uri || "Resource")}</div>`,
			];
		return [];
	});
	if (rendered.length) return rendered.join("");
	if (result.structuredContent !== undefined)
		return mcpCodeBlock(
			JSON.stringify(result.structuredContent, null, 2),
			"json",
		);
	return mcpCodeBlock(JSON.stringify(result, null, 2), "json");
}

/**
 * The screenshots a tool result says it saved: the browser, screen and app tools
 * end their result with "Saved as file:///…/<id>.png." (a path may hold spaces).
 * Only the daemon's own screenshot folder counts, whatever else a result says.
 */
export function screenshotUrisIn(text = "") {
	const found = [];
	for (const match of String(text).matchAll(
		/Saved as (file:\/\/.+?\.(?:png|jpe?g))(?=[.\s]|$)/gi,
	)) {
		const uri = match[1];
		if (
			/[\\/]\.hitchquill[\\/]browser-artifacts[\\/]/.test(uri) &&
			!found.includes(uri)
		)
			found.push(uri);
	}
	return found;
}

export function formatRelativeTime(timestamp, now = Date.now()) {
	const then =
		typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
	if (!Number.isFinite(then)) return "";
	const diffSeconds = Math.round((now - then) / 1000);
	if (diffSeconds < 5) return "just now";
	if (diffSeconds < 60) return `${diffSeconds}s ago`;
	const diffMinutes = Math.round(diffSeconds / 60);
	if (diffMinutes < 60) return `${diffMinutes}m ago`;
	const diffHours = Math.round(diffMinutes / 60);
	if (diffHours < 24) return `${diffHours}h ago`;
	const diffDays = Math.round(diffHours / 24);
	if (diffDays < 7) return `${diffDays}d ago`;
	return new Date(then).toLocaleDateString();
}

// A turn can make several model calls as tools return results. Cached reads
// are included in provider input, so separate them to avoid presenting the
// same tokens as both fresh input and cache reads.
export function formatTokenUsage(usage) {
	if (!usage) return "";
	const calls = Array.isArray(usage.calls) ? usage.calls : [];
	const input = Number(
		usage.inputTokens ??
			(calls.length
				? calls.reduce((sum, call) => sum + call.inputTokens, 0)
				: NaN),
	);
	const output = Number(
		usage.outputTokens ??
			(calls.length
				? calls.reduce((sum, call) => sum + call.outputTokens, 0)
				: NaN),
	);
	if (
		!Number.isSafeInteger(input) ||
		input < 0 ||
		!Number.isSafeInteger(output) ||
		output < 0
	)
		return "";
	const cached = Number(usage.cachedInputTokens);
	const hasCacheRead =
		usage.cachedInputTokens !== undefined &&
		Number.isSafeInteger(cached) &&
		cached >= 0 &&
		cached <= input;
	const uncachedInput = hasCacheRead ? input - cached : input;
	const modelCalls =
		Number.isSafeInteger(usage.modelCalls) && usage.modelCalls > 0
			? usage.modelCalls
			: calls.length;
	return `This turn · ${modelCalls ? `${modelCalls} model call${modelCalls === 1 ? "" : "s"} · ` : ""}${uncachedInput.toLocaleString("en-US")} uncached input · ${output.toLocaleString("en-US")} output${hasCacheRead ? ` · ${cached.toLocaleString("en-US")} cache read` : ""}`;
}

export const DESCRIBE_RUN_USAGE =
	"Provider-reported tokens summed across all model calls in this turn, including tool round-trips. Uncached input can include previously written chat history, instructions, and tools sent again—not just this message. Cache reads are shown separately. The context meter estimates one next call against its window; it is not a cumulative token balance. Subagent usage and USD are in Usage & Spend.";

export function contextLabels(items = []) {
	return items.map((item) => ({
		id: String(item.id || ""),
		path: String(item.path || item.label || "Context"),
		reason: String(item.reason || item.provenance?.reason || "attached"),
		kind: String(item.kind || "context"),
		freshness: String(item.freshness || item.provenance?.freshness || ""),
		sensitivity: ["normal", "sensitive", "secret"].includes(item.sensitivity)
			? item.sensitivity
			: "normal",
		estimatedTokens: Math.max(0, Number(item.estimatedTokens) || 0),
		truncated: Boolean(item.truncated),
		originalEstimatedTokens: Math.max(
			0,
			Number(item.originalEstimatedTokens) || 0,
		),
		pinned: Boolean(item.pinned ?? item.metadata?.pinned),
	}));
}

export function contextTitle(item = {}) {
	const value = contextLabels([item])[0];
	const parts = [
		`${value.kind} · ${value.reason}`,
		value.freshness ? `fresh ${value.freshness}` : "",
		value.sensitivity,
		`${value.estimatedTokens.toLocaleString("en-US")} tokens`,
		value.truncated
			? `truncated${value.originalEstimatedTokens ? ` from ${value.originalEstimatedTokens.toLocaleString("en-US")} tokens` : ""}`
			: "",
	];
	return parts.filter(Boolean).join(" · ");
}

/** Number both sides of a unified diff, resetting at every hunk header. */
export function numberedDiffLines(unified = "") {
	const result = [];
	let oldLine;
	let newLine;
	for (const line of unified.split("\n")) {
		if (!line || line.startsWith("--- ") || line.startsWith("+++ ")) continue;
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			result.push({ kind: "hunk", text: line, oldLine: null, newLine: null });
			continue;
		}
		if (line.startsWith("@@") || line.startsWith("\\")) {
			result.push({ kind: "meta", text: line, oldLine: null, newLine: null });
			continue;
		}
		const kind = line[0] === "+" ? "add" : line[0] === "-" ? "del" : "context";
		const text = ["+", "-", " "].includes(line[0]) ? line.slice(1) : line;
		result.push({
			kind,
			text,
			oldLine: kind === "add" ? null : (oldLine ?? null),
			newLine: kind === "del" ? null : (newLine ?? null),
		});
		if (kind !== "add" && oldLine !== undefined) oldLine++;
		if (kind !== "del" && newLine !== undefined) newLine++;
	}
	return result;
}

export function contextBudgetLabel(budget = {}) {
	const estimated = Math.max(0, Number(budget.estimatedTokens) || 0);
	const limit = Math.max(0, Number(budget.tokenBudget) || 0);
	const omitted = Array.isArray(budget.omitted) ? budget.omitted : [];
	const omittedTokens = omitted.reduce(
		(total, item) => total + Math.max(0, Number(item?.estimatedTokens) || 0),
		0,
	);
	return [
		`Attached context: ${estimated.toLocaleString("en-US")}${limit ? ` / ${limit.toLocaleString("en-US")}` : ""} tokens`,
		omitted.length
			? `${omitted.length} omitted/redacted (${omittedTokens.toLocaleString("en-US")} tokens)`
			: "",
	]
		.filter(Boolean)
		.join(" · ");
}

/** Reasons for context HitchQuill adds on every turn without being asked. The
 * rest (attached files, pinned items, the person's memory, repository
 * instructions and project guides) is shown row by row. */
const HITCHQUILL_CONTEXT_REASONS = new Set([
	"workspace-policy",
	"multitask-isolation",
	"workspace-layout",
	"available-skills",
	"available-custom-agents",
	"mcp-tool-catalog",
	"mcp-authentication-pending",
]);
const HITCHQUILL_CONTEXT_SOURCES = new Set(["cloud-tasks", "business-edition"]);

/** Splits a sent-context manifest into what the person can act on and the
 * background HitchQuill adds itself, so six internal paths do not sit under every
 * message. Nothing is dropped: the background group is collapsed, not hidden. */
export function groupContextManifest(items = []) {
	const shown = [];
	const background = [];
	for (const item of items) {
		const internal =
			HITCHQUILL_CONTEXT_REASONS.has(item?.reason) ||
			HITCHQUILL_CONTEXT_SOURCES.has(item?.source);
		(internal ? background : shown).push(item);
	}
	const tokens = background.reduce(
		(total, item) => total + Math.max(0, Number(item?.estimatedTokens) || 0),
		0,
	);
	return { shown, background, backgroundTokens: tokens };
}

export function isChatMode(value) {
	return ["Ask", "Plan", "Agent", "Debug"].includes(value);
}

/** There are no Ask/Agent/Debug modes any more: the agent infers intent.
 * "Agent" is the default (inferred) value and "Plan" the optional
 * "plan this first" hint. Stored Ask/Debug drafts map to the default. */
export function normalizeChatMode(value) {
	return value === "Plan" ? "Plan" : "Agent";
}

/** The muted line under a routed follow-up. `side` is the side answer's
 * state ({status: "running"|"done"|"failed", error}). */
export function followUpRouteLine(state = {}) {
	const route = state.route;
	if (route === "subagent")
		return {
			text: "Started a sub-agent",
			title: String(state.taskTitle || "Follow-up task"),
			tone: "info",
		};
	if (route === "side_question") {
		const side = state.side || {};
		// Once the helper has a card, the line links to its steps.
		const link = state.subagentId ? { title: "view steps" } : {};
		if (side.status === "failed")
			return {
				text: `Couldn't answer on the side${side.error ? `: ${side.error}` : ""}`,
				tone: "failed",
				...link,
			};
		if (side.status === "done")
			return { text: "Answered on the side", tone: "info", ...link };
		return { text: "Answering on the side…", tone: "working", ...link };
	}
	if (route === "queue")
		return { text: "Queued for after this run", tone: "info" };
	if (route === "steer") {
		// A run that was only waiting (on a sub-agent) stops waiting to read the
		// message, and a running sub-agent gets it too.
		const forwarded = state.forwardedTo?.length
			? state.forwardedTo.length === 1
				? "the running sub-agent"
				: "the running sub-agents"
			: "";
		if (forwarded)
			return {
				text: state.delivered
					? `Read by the agent and ${forwarded}`
					: `Sent to this run and ${forwarded}`,
				title: undefined,
				tone: state.delivered ? "info" : "working",
			};
		// The agent reads a note before its next model call, so one sent during
		// a long command waits for that command. Say so, then confirm delivery.
		if (state.delivered) return { text: "Read by the agent", tone: "info" };
		return state.wokeWait
			? {
					text: "Steering this run · it stopped waiting to read this",
					tone: "working",
				}
			: {
					text: "Steering this run · waits for the current step to finish, or stops it after 45s",
					tone: "working",
				};
	}
	return { text: "Deciding where this goes…", tone: "working" };
}

export function transcriptMatches(items = [], query = "") {
	const needle = String(query).trim().toLocaleLowerCase();
	if (!needle) return [];
	return items.flatMap((item, index) =>
		String(item?.text || "")
			.toLocaleLowerCase()
			.includes(needle)
			? [index]
			: [],
	);
}

export function conversationMetadata(session = {}) {
	return [
		session.sideChat ? "Side chat" : session.parentSessionId ? "Fork" : "Root",
		session.mode ? `Mode: ${session.mode}` : "",
		session.model ? `Model: ${modelDisplayName(session.model)}` : "",
	].filter(Boolean);
}

export function modelDisplayName(value = "") {
	if (!value) return "Select model";
	if (/^auto$/i.test(value)) return "Auto";
	const match = value.match(
		/^(?:[a-z][a-z0-9_-]*?[_-](?=(?:claude|gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|meta-llama|qwen|mistral|mixtral)(?:[-_.\d]|$))|databricks-|hitchquill_)?gpt-(\d+)(?:[_.-](\d+))?-(sol|astra|luna|terra)$/i,
	);
	if (match)
		return `GPT-${match[1]}${match[2] ? `.${match[2]}` : ""} ${match[3][0].toUpperCase()}${match[3].slice(1)}`;
	// Claude family ids arrive in several spellings: "team_claude-opus-5-5",
	// "databricks-claude-sonnet-4-5", "claude-3-5-haiku". People know them by
	// family and version.
	const claude =
		value.match(
			/(?:^|[_/.-])claude-(opus|sonnet|haiku|fable)-(\d+)(?:[-._](\d+))?(?:$|[-_@])/i,
		) ??
		value.match(/(?:^|[_/.-])claude-(\d+)(?:[-._](\d+))?-(opus|sonnet|haiku)/i);
	if (claude) {
		const [family, major, minor] = /^\d/.test(claude[1])
			? [claude[3], claude[1], claude[2]]
			: [claude[1], claude[2], claude[3]];
		return `${family[0].toUpperCase()}${family.slice(1).toLowerCase()} ${major}${minor && minor.length < 3 ? `.${minor}` : ""}`;
	}
	return readableModelName(value) ?? value;
}

const NAME_WORDS = {
	gpt: "GPT",
	oss: "OSS",
	glm: "GLM",
	deepseek: "DeepSeek",
	llama: "Llama",
	meta: "",
	instruct: "Instruct",
};

/** "gemini-3-1-flash-lite" -> "Gemini 3.1 Flash Lite", "grok-4-7" -> "Grok 4.7",
 * "meta-llama-3-3-70b-instruct" -> "Llama 3.3 70B Instruct". Only for
 * the model families people know by name, so a custom id like "coder" stays
 * as written. */
function readableModelName(value) {
	const id = String(value)
		.replace(
			/^(?:[a-z][a-z0-9_-]*?[_-](?=(?:claude|gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|meta-llama|qwen|mistral|mixtral)(?:[-_.\d]|$))|databricks-|hitchquill_)/i,
			"",
		)
		.toLowerCase();
	if (
		!/^(?:meta-)?(?:gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|qwen\d*|mistral|mixtral)(?:[-_.]|$)/.test(
			id,
		)
	)
		return undefined;
	const tokens = id.split(/[-_]/).filter(Boolean);
	const words = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		const previous = words.at(-1);
		// "3", "1" -> "3.1"; "v4", "1" -> "v4.1"; "k3", "1" -> "K3.1"; but
		// not a date like "0813".
		if (
			/^\d{1,2}$/.test(token) &&
			previous &&
			/^[vk]?\d+(\.\d+)*$/i.test(previous) &&
			!/\./.test(previous.slice(1))
		) {
			words[words.length - 1] = `${previous}.${token}`;
			continue;
		}
		const qwen = token.match(/^qwen(\d)(\d)$/);
		if (qwen) {
			words.push(`Qwen${qwen[1]}.${qwen[2]}`);
			continue;
		}
		if (token in NAME_WORDS) {
			if (NAME_WORDS[token]) words.push(NAME_WORDS[token]);
			continue;
		}
		if (/^\d+b$/.test(token) || /^a\d+b$/.test(token))
			words.push(token.toUpperCase());
		else if (/^v\d/.test(token) || /^k\d/.test(token))
			words.push(token.toUpperCase());
		else if (/^\d/.test(token)) words.push(token);
		else words.push(`${token[0].toUpperCase()}${token.slice(1)}`);
	}
	// "GPT" and its version read as one word: "GPT-5.1", not "GPT 5.1".
	if (words[0] === "GPT" && words[1] && /^(\d|OSS$)/.test(words[1]))
		words.splice(0, 2, `GPT-${words[1]}`);
	return words.join(" ");
}

/** "<1s", "41s", "6m 12s", "1h 4m": elapsed time in the words people use. */
export function formatDuration(ms) {
	const total = Math.max(0, Math.round(Number(ms) / 1000) || 0);
	if (!Number.isFinite(Number(ms)) || Number(ms) < 1000) return "<1s";
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	if (hours) return `${hours}h${minutes ? ` ${minutes}m` : ""}`;
	if (minutes) return `${minutes}m${seconds ? ` ${seconds}s` : ""}`;
	return `${seconds}s`;
}

/** "3:12" for a live clock; tabular digits keep it from jittering. */
export function formatClock(ms) {
	const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = String(total % 60).padStart(2, "0");
	return hours
		? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
		: `${minutes}:${seconds}`;
}

const plural = (count, one, many = `${one}s`) =>
	`${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/** Ordered tally tags for a work log summary; zero counts are omitted. */
export function worklogTally(counts = {}) {
	return [
		counts.commands ? plural(counts.commands, "command") : "",
		counts.edits ? plural(counts.edits, "edit") : "",
		counts.commits ? plural(counts.commits, "commit") : "",
		counts.mcp ? plural(counts.mcp, "MCP call") : "",
		counts.skills ? plural(counts.skills, "skill") : "",
		counts.reads ? plural(counts.reads, "read") : "",
		counts.subagents ? plural(counts.subagents, "sub-agent") : "",
		counts.other ? plural(counts.other, "other step") : "",
	].filter(Boolean);
}

// A server that is running prints its port. Without one the text is a code or
// docs mention (`http://127.0.0.1:${port}/callback`), not a server.
const LOCAL_SERVER_URL =
	/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:\/[^\s"'<>)\]]*)?/i;

// Commands that only show or fetch something. Whatever address their output
// names (a source file, a config, a log) started nothing.
const INSPECTION_COMMANDS = new Set([
	"git",
	"cat",
	"head",
	"tail",
	"less",
	"grep",
	"rg",
	"sed",
	"awk",
	"ls",
	"find",
	"wc",
	"diff",
	"curl",
	"wget",
	"echo",
	"printf",
	"glab",
	"gh",
]);

/** True when a command line only reads or fetches (`git show`, `cat`, `grep`,
 * `curl`): its output cannot mean a server was started. */
export function isInspectionCommand(commandLine) {
	const first = String(commandLine ?? "")
		.trim()
		.split(/\s+/)[0]
		?.split("/")
		.pop();
	return INSPECTION_COMMANDS.has(first ?? "");
}

// Words that mark a command as checking, building or testing, never serving:
// a test run prints the address of the throwaway server it starts and stops.
const NOT_A_SERVER_WORDS = new Set([
	"test",
	"tests",
	"--test",
	"vitest",
	"jest",
	"pytest",
	"mocha",
	"playwright",
	"lint",
	"typecheck",
	"tsc",
	"build",
	"check",
	"biome",
	"eslint",
	"prettier",
]);

// Steps of a script that start nothing and wait for nothing.
const SETUP_COMMANDS = new Set([
	"cd",
	"export",
	"source",
	".",
	"set",
	"unset",
	"true",
	"sleep",
	"pgrep",
	"pkill",
	"ps",
	"lsof",
	"kill",
	"tee",
	"xargs",
]);

const COMMAND_WRAPPERS = new Set([
	"env",
	"nohup",
	"time",
	"exec",
	"command",
	"timeout",
]);

function baseName(word) {
	return String(word ?? "")
		.replace(/^["']|["']$/g, "")
		.split("/")
		.pop();
}

/** The commands inside a command line: `sh -c "cd x && pnpm test | tail"` is
 * `cd x`, `pnpm test` and `tail`. */
function commandSegments(commandLine) {
	let line = String(commandLine ?? "").trim();
	const words = line.split(/\s+/);
	if (["sh", "bash", "zsh"].includes(baseName(words[0]))) {
		const flag = words.findIndex(
			(word, index) => index > 0 && /^-[a-z]*c[a-z]*$/.test(word),
		);
		if (flag > 0) line = words.slice(flag + 1).join(" ");
	}
	return line
		.split(/&&|\|\||[;|\n]|(?<![>&])&(?![>&])/)
		.map((part) => part.trim())
		.filter(Boolean);
}

function segmentMayServe(segment) {
	const words = segment.split(/\s+/);
	while (
		words.length &&
		(/^\w+=/.test(words[0]) ||
			COMMAND_WRAPPERS.has(baseName(words[0])) ||
			(words[0] !== undefined && /^\d+[smhd]?$/.test(words[0])))
	)
		words.shift();
	const first = baseName(words[0]);
	if (!first || SETUP_COMMANDS.has(first) || INSPECTION_COMMANDS.has(first))
		return false;
	return !words.slice(0, 8).some((word) => NOT_A_SERVER_WORDS.has(word));
}

/** True when a command line could have started a server: not a read or a fetch
 * (`git show`, `grep`, `curl`), and not a test, lint or build run, including
 * inside `sh -c "cd dir && pnpm test | tail"`. */
export function commandMayStartServer(commandLine) {
	return commandSegments(commandLine).some(segmentMayServe);
}

/** The address of a server on this computer that some output mentions ("Local:
 * http://localhost:5173/"; "Listening on 0.0.0.0:8000" is not matched: it needs
 * a scheme, and so does an address with no port), tidied so a browser can visit
 * it; undefined when none. */
export function localServerUrl(text) {
	const found = LOCAL_SERVER_URL.exec(String(text ?? ""));
	if (!found) return undefined;
	// "http://localhost:5173//" is the same page as "http://localhost:5173/".
	return found[0]
		.replace(/[.,;:!?]+$/, "")
		.replace("//0.0.0.0", "//localhost")
		.replace(/([^:])\/{2,}/g, "$1/");
}

/** One server, however it was named: "localhost:5173", "127.0.0.1:5173" and
 * "localhost:5173/other" are the same server, told apart only by their port. */
export function localServerKey(url) {
	try {
		const parsed = new URL(url);
		return parsed.port || (parsed.protocol === "https:" ? "443" : "80");
	} catch {
		return String(url ?? "");
	}
}

/** Which bucket of the activity line a step falls in, by its tool. */
export function activityBucket(kind, tool = "") {
	if (kind === "command") return "commands";
	if (kind === "mcp") return "mcp";
	if (kind === "skill") return "skills";
	if (kind === "subagent") return "subagents";
	if (kind === "read") {
		if (["appView", "appData", "readCloudTaskLog"].includes(tool)) return "app";
		if (
			["grepSearch", "semanticSearch", "historySearch", "chatHistory"].includes(
				tool,
			)
		)
			return "searches";
		if (["webFetch", "webSearch", "browser", "mergeRequest"].includes(tool))
			return "web";
		if (tool === "screen") return "other";
		return "reads";
	}
	if (kind === "tool" || kind === "canvas" || kind === "artifact")
		return "other";
	return undefined;
}

const ACTIVITY_PHRASES = {
	created: ["created a file", (n) => `created ${n} files`],
	edited: ["edited a file", (n) => `edited ${n} files`],
	commands: ["ran a command", (n) => `ran ${n} commands`],
	reads: ["read a file", (n) => `read ${n} files`],
	searches: ["searched once", (n) => `searched ${n} times`],
	web: ["looked at a web page", (n) => `looked at ${n} web pages`],
	app: ["looked at the app", (n) => `looked at the app ${n} times`],
	mcp: ["made a connector call", (n) => `made ${n} connector calls`],
	skills: ["used a skill", (n) => `used ${n} skills`],
	subagents: ["started a sub-agent", (n) => `started ${n} sub-agents`],
	other: ["took another step", (n) => `took ${n} other steps`],
};

/** One line for a run of steps, the way a person would say it: "Created 2
 * files, ran 4 commands, edited a file". Buckets come in the order they were
 * first used; `failed` adds "1 failed". */
export function activitySummary(
	activity = {},
	order = [],
	failed = 0,
	names = {},
) {
	const keys = [
		...order.filter((key) => key in ACTIVITY_PHRASES),
		...Object.keys(ACTIVITY_PHRASES).filter((key) => !order.includes(key)),
	];
	const parts = [];
	for (const key of keys) {
		const count = Number(activity[key] || 0);
		if (count <= 0) continue;
		const [one, many] = ACTIVITY_PHRASES[key];
		// A lone command is named ("ran glab mr note 3685 --message /hal"): the
		// row used to say only "ran a command", which hid what had been done.
		const named = count === 1 ? shortName(names[key]) : "";
		const said =
			count === 1 && key === "commands"
				? shortName(names.commandsSaid).replace(/^\w/, (c) => c.toLowerCase())
				: "";
		parts.push(
			said
				? said
				: named && key === "commands"
					? `ran ${named}`
					: count === 1
						? one
						: many(count),
		);
	}
	if (failed > 0) parts.push(`${failed} failed`);
	const text = parts.join(", ");
	return text ? text[0].toUpperCase() + text.slice(1) : "";
}

/** A command on one line, cut at 60 characters. */
function shortName(text) {
	const line = String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}

/** The same line for the business edition, in words a person would use: no
 * commands, sub-agents or line counts. "Made changes to 3 files, looked through
 * files, ran 2 steps"; in the order things were first done, with "1 didn't
 * work" when a step failed. */
export function plainActivitySummary(activity = {}, order = [], failed = 0) {
	const group = {
		created: "changes",
		edited: "changes",
		reads: "looked",
		searches: "looked",
	};
	const merged = {
		changes: Number(activity.created || 0) + Number(activity.edited || 0),
		looked: Number(activity.reads || 0) + Number(activity.searches || 0),
		commands: Number(activity.commands || 0),
		mcp: Number(activity.mcp || 0),
		web: Number(activity.web || 0),
		skills: Number(activity.skills || 0),
		subagents: Number(activity.subagents || 0),
		other: Number(activity.other || 0),
	};
	const phrases = {
		changes: (n) => `made changes to ${n === 1 ? "a file" : `${n} files`}`,
		looked: () => "looked through files",
		commands: (n) => (n === 1 ? "ran a step" : `ran ${n} steps`),
		mcp: (n) => (n === 1 ? "used a connected tool" : "used connected tools"),
		web: () => "looked something up online",
		skills: (n) => (n === 1 ? "used a skill" : "used skills"),
		subagents: (n) => (n === 1 ? "asked a helper" : "asked helpers"),
		other: () => "did some other work",
	};
	const keys = [
		...new Set(
			order.map((key) => group[key] ?? key).filter((key) => key in phrases),
		),
		...Object.keys(phrases),
	].filter((key, index, all) => all.indexOf(key) === index);
	const parts = [];
	for (const key of keys) {
		const count = merged[key];
		if (count > 0) parts.push(phrases[key](count));
	}
	if (failed > 0)
		parts.push(failed === 1 ? "1 didn't work" : `${failed} didn't work`);
	const text = parts.join(", ");
	return text ? text[0].toUpperCase() + text.slice(1) : "";
}

/** Whether a unified diff creates its file. */
export function diffCreatesFile(file = {}) {
	if (file.status === "added" || file.kind === "create") return true;
	const unified = String(file.unified || "");
	return /^--- (a\/)?\/dev\/null/m.test(unified) || /^@@ -0,0 /m.test(unified);
}

/** The id the app gives the message that wakes a chat when its cloud task
 * ends (`cloud-done-<task id>`). The message is the app's instruction to the
 * model ("Tell the person the outcome…"), not something the person wrote, so
 * the transcript does not show it; the notice above it already says the task
 * ended. */
export const CLOUD_WAKE_PREFIX = "cloud-done-";
export const isCloudWake = (id) =>
	typeof id === "string" && id.startsWith(CLOUD_WAKE_PREFIX);

/** The work log's one-line title for a turn in a given state. */
export function worklogTitle(state, elapsedMs) {
	const known = Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) >= 1000;
	// Whole minutes once past one, like the header pill ("Worked for 6m").
	const span = known
		? Number(elapsedMs) >= 60_000
			? formatDuration(elapsedMs).replace(/ \d+s$/, "")
			: formatDuration(elapsedMs)
		: "";
	if (state === "live") return span ? `Working for ${span}` : "Working…";
	if (state === "waiting")
		return span ? `Waiting for you · ${span}` : "Waiting for you";
	if (state === "failed") return span ? `Failed after ${span}` : "Failed";
	if (state === "stopped") return span ? `Stopped after ${span}` : "Stopped";
	return span ? `Worked for ${span}` : "Work log";
}

/** Right-aligned result for a finished command: exit status and duration. */
/**
 * The title of a finished prepare_worktree step, from what the daemon did
 * (its result), not from what the agent asked for. Undefined when the result
 * is not the daemon's JSON (a failure, a plain-folder note), so the title the
 * step started with stays.
 */
export function worktreeStepTitle(result = "") {
	let data;
	try {
		data = JSON.parse(String(result));
	} catch {
		return undefined;
	}
	if (!data || typeof data !== "object" || !data.branch) return undefined;
	const verb =
		{
			created: "Created worktree",
			switched: "Switched to worktree",
			selected: "Using worktree",
			kept: "Kept worktree",
		}[data.outcome] ?? "Using worktree";
	return { verb, code: String(data.branch) };
}

export function commandResultSummary(result = "", durationMs) {
	const failed = String(result).startsWith("Tool failed:");
	const exit = String(result).match(/exited with (-?\d+)/)?.[1];
	const timedOut = /timed out/i.test(String(result));
	const time =
		Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0
			? formatDuration(durationMs)
			: "";
	const status = failed
		? timedOut
			? "timed out"
			: exit
				? `exit ${exit}`
				: "failed"
		: "";
	return [status, time].filter(Boolean).join(" · ");
}

/** Human labels for approval choices. "always" is workspace-scoped in the
 * daemon, so the label says so rather than implying a per-chat grant. */
export function approvalChoiceLabels(event = {}) {
	// The chat reached its spend limit: going on is the allow button.
	if (event.effect === "budget")
		return { allow: "Continue", deny: "Stop here" };
	const command = String(event.command || "").trim();
	const name = command.split(/[\\/]/).pop() || command;
	if (!command) return { allow: "Allow", deny: "Deny" };
	return {
		allow: "Allow once",
		always: `Always allow ${name} in this workspace`,
		sandbox: "Run in sandbox",
		deny: "Deny",
	};
}

export const CONTEXT_KINDS = [
	{ kind: "file", label: "@file", description: "Attach a workspace file" },
	{
		kind: "folder",
		label: "@folder",
		description: "Search files within a folder",
	},
	{
		kind: "symbol",
		label: "@symbol",
		description: "Attach a workspace symbol",
	},
	{
		kind: "selection",
		label: "@selection",
		description: "Attach the active editor selection",
	},
	{
		kind: "terminal",
		label: "@terminal",
		description: "Attach safe active-terminal metadata",
	},
	{
		kind: "codebase",
		label: "@codebase",
		description: "Search across the current codebase",
	},
];

// Kinds resolved directly from the extension host without a query round trip.
export const INLINE_CONTEXT_KINDS = new Set(["selection", "terminal"]);

export const SLASH_COMMANDS = [
	{
		command: "/plan",
		label: "/plan",
		description: "Plan this first: investigate, then propose a plan to approve",
	},
	{
		command: "/model",
		label: "/model",
		description: "Select the active model",
	},
	{
		command: "/provider",
		label: "/provider",
		description: "Configure a local model provider",
	},
	{
		command: "/attach",
		label: "/attach",
		description: "Attach @file, @folder, @symbol, @selection, or @terminal",
	},
	{ command: "/fork", label: "/fork", description: "Fork this conversation" },
	{
		command: "/cloud",
		label: "/cloud",
		description:
			"Run a task in the cloud, even when your computer is off. Add --budget 20 to cap its spend at $20",
	},
	{
		command: "/export",
		label: "/export",
		description: "Export this conversation as Markdown",
	},
	{
		command: "/settings",
		label: "/settings",
		description: "Open HitchQuill settings",
	},
	{
		command: "/cancel",
		label: "/cancel",
		description: "Interrupt the active run",
	},
	{ command: "/new", label: "/new", description: "Start a new chat" },
	{
		command: "/clear",
		label: "/clear",
		description: "Start a new chat (this one stays in your history)",
	},
	{
		command: "/compact",
		label: "/compact",
		description: "Summarize earlier turns to free up context",
	},
	{
		command: "/review",
		label: "/review",
		description: "Review the working tree changes for bugs",
	},
	{
		command: "/init",
		label: "/init",
		description: "Create or refresh AGENTS.md for this repository",
	},
	{
		command: "/undo",
		label: "/undo",
		description: "Undo the file changes from the last turn",
	},
	{
		command: "/rewind",
		label: "/rewind",
		description: "Rewind the conversation to an earlier message",
	},
	{
		command: "/todo",
		label: "/todo",
		description: "Show the current plan",
	},
];

export function filterSuggestions(list, query) {
	const needle = String(query || "")
		.trim()
		.toLocaleLowerCase();
	if (!needle) return list;
	return list.filter((item) =>
		[item.label, item.kind, item.command, item.description]
			.filter(Boolean)
			.some((value) => value.toLocaleLowerCase().includes(needle)),
	);
}

export function clarificationChoiceLabel(option, index, recommendedOption) {
	return index === 0 &&
		option === recommendedOption &&
		!/\(\s*recommended\s*\)/i.test(option)
		? `${option} (Recommended)`
		: option;
}

// Slack/Discord-style: only the very first token of the composer can be a
// slash command, and only while it has no embedded whitespace yet.
export function detectSlashTrigger(text, caret) {
	const head = String(text).slice(0, caret);
	if (!head.startsWith("/")) return null;
	const body = head.slice(1);
	if (/\s/.test(body)) return null;
	return { start: 0, end: caret, query: body };
}

// "/model " (note the trailing space) opens a second phase that browses the
// actual model list, mirroring the "@" mention's kind -> query transition —
// bare "/model" with no space yet still falls through to the generic slash
// command list above so it appears alongside /ask, /plan, etc.
export function detectModelPickTrigger(text, caret) {
	const head = String(text).slice(0, caret);
	const match = head.match(/^\/model[ \t]+([^\n]*)$/);
	if (!match) return null;
	const query = match[1] ?? "";
	return { start: head.length - query.length, end: caret, query };
}

// "@" opens a two-phase mention: first pick a context kind (no space typed
// yet after "@"), then — for kinds that need a search query — type free text
// until a result is chosen or the mention is abandoned.
export function detectMentionTrigger(text, caret) {
	const head = String(text).slice(0, caret);
	const at = head.lastIndexOf("@");
	if (at === -1) return null;
	if (at > 0 && !/\s/.test(head[at - 1])) return null;
	const tail = head.slice(at + 1);
	if (tail.includes("\n")) return null;
	const firstSpace = tail.indexOf(" ");
	if (firstSpace === -1) {
		return { phase: "kind", start: at, end: caret, query: tail };
	}
	const kindWord = tail.slice(0, firstSpace);
	const kind = CONTEXT_KINDS.find((item) => item.kind === kindWord);
	if (!kind || INLINE_CONTEXT_KINDS.has(kind.kind)) return null;
	return {
		phase: "query",
		start: at,
		end: caret,
		kind: kind.kind,
		query: tail.slice(firstSpace + 1),
	};
}

// ---------------------------------------------------------------------------
// Step duration estimates
//
// The daemon sends no progress for a long command, so the live status line
// compares it with the last finished run of the same command in this chat.

const POLLING_LOOP = /\b(?:while|until|for)\b[\s\S]*\bsleep\s+\d/;
const CI_POLL =
	/\b(?:glab\s+ci\s+(?:status|view)|gh\s+(?:run\s+watch|pr\s+checks))\b/;

/** Stable key for "the same command": whitespace collapsed, a leading
 * `cd … &&` dropped, and run-specific ids (pipeline numbers, SHAs) folded so
 * a retried poll still matches. Empty for nothing worth timing. */
export function stepDurationKey(commandLine = "") {
	let text = String(commandLine).replace(/\s+/g, " ").trim();
	text = text.replace(/^cd \S+ ?&& ?/, "");
	if (!text) return "";
	const folded = text
		.replace(/\b[0-9a-f]{7,40}\b/gi, (match) =>
			/\d/.test(match) ? "<id>" : match,
		)
		.replace(/\b\d{4,}\b/g, "<n>")
		.slice(0, 300);
	if (CI_POLL.test(text)) {
		const tool = /\bglab\b/.test(text) ? "glab" : "gh";
		return POLLING_LOOP.test(text) || /--watch|\bwatch\b|\bview\b/.test(text)
			? `poll:ci:${tool}`
			: `cmd:${folded}`;
	}
	return POLLING_LOOP.test(text) ? `poll:${folded}` : `cmd:${folded}`;
}

/** Human label for a polling command ("Waiting for CI pipeline"), or "".
 * Following one job's log names the job: "Waiting for the build job". */
export function pollingLabel(commandLine = "") {
	const text = String(commandLine);
	const job = /\bglab\s+ci\s+trace\s+(?:-\S+\s+)*([\w.:/-]+)/.exec(text)?.[1];
	if (job) return `Waiting for the ${job} job`;
	if (
		CI_POLL.test(text) &&
		(POLLING_LOOP.test(text) || /--watch|\bwatch\b/.test(text))
	)
		return "Waiting for CI pipeline";
	return "";
}

/** What a wait_for step is waiting on, as a person would say it ("Waiting on
 * the pipeline"), never the command that polls: a wait that names its command
 * reads as stuck. The agent's own words come first when it gave them. */
export function waitDescription(request = {}, processDescription = "") {
	const args = request.arguments || {};
	const pick = (key) => request[key] ?? args[key];
	const clip = (text, max) =>
		text.length > max ? `${text.slice(0, max - 1)}…` : text;
	const own = String(pick("description") || "")
		.trim()
		.replace(/^waiting (?:on|for)\s+/i, "")
		.replace(/[.\s]+$/, "");
	if (own) return `Waiting on ${clip(own, 60)}`;
	const condition = pick("condition");
	if (condition === "file") {
		const name = String(pick("path") || "")
			.split("/")
			.pop();
		return name ? `Waiting on ${clip(name, 40)}` : "Waiting on a file";
	}
	if (condition === "process") {
		// Named by the command it waits on ("Ran the V3 test suite" → "Waiting
		// on the V3 test suite"), not a generic "background process".
		const subject = describedSubject(processDescription);
		return subject
			? `Waiting on ${clip(subject, 60)}`
			: "Waiting on a background process";
	}
	if (condition === "task") return "Waiting on a sub-agent";
	if (condition === "ci_job") {
		const job = String(pick("ciJob") || "");
		return job
			? `Waiting on the ${clip(job, 50)} job`
			: "Waiting on the pipeline";
	}
	const line = [pick("command"), ...(pick("args") || [])]
		.filter(Boolean)
		.join(" ");
	const job = /^Waiting for the (.+) job$/.exec(pollingLabel(line))?.[1];
	if (job) return `Waiting on the ${job} job`;
	if (/\b(?:glab\s+(?:ci|mr)|gh\s+(?:run|pr\s+checks))\b/.test(line))
		return "Waiting on the pipeline";
	if (/\bkubectl\b.*\brollout\b/.test(line)) return "Waiting on the rollout";
	if (/\bcurl\b/.test(line)) return "Waiting on a URL to respond";
	return "Waiting on a status check";
}

export const STEP_DURATION_LIMIT = 100;
const STEP_DURATION_MAX_MS = 6 * 60 * 60 * 1000;

/** Remember how long `key` took; keeps the newest STEP_DURATION_LIMIT keys.
 * Returns a new record map, or `store` itself when nothing was recorded
 * (sub-second runs, and spans too long to be one command's run). */
export function recordStepDuration(store = {}, key, ms, at = Date.now()) {
	const duration = Number(ms);
	if (
		!key ||
		!Number.isFinite(duration) ||
		duration < 1000 ||
		duration > STEP_DURATION_MAX_MS
	)
		return store;
	// Older history pages replay after newer runs; the newest run wins.
	if (store[key] && store[key].at > at) return store;
	const next = { ...store, [key]: { ms: Math.round(duration), at } };
	const keys = Object.keys(next);
	if (keys.length > STEP_DURATION_LIMIT) {
		const oldest = keys
			.sort((a, b) => next[a].at - next[b].at)
			.slice(0, keys.length - STEP_DURATION_LIMIT);
		for (const old of oldest) delete next[old];
	}
	return next;
}

/** Last recorded duration for `key`, when long enough to be worth showing. */
export function stepEstimate(store = {}, key, minimumMs = 5000) {
	const entry = key ? store?.[key] : undefined;
	const ms = Number(entry?.ms);
	return Number.isFinite(ms) && ms >= minimumMs ? ms : undefined;
}

/** "3:12 of ~6:00" with the bar's fill, or "6:12 · longer than last time". */
export function estimateProgress(elapsedMs, estimateMs) {
	const elapsed = Math.max(0, Number(elapsedMs) || 0);
	const estimate = Number(estimateMs);
	if (!Number.isFinite(estimate) || estimate <= 0)
		return { text: formatClock(elapsed), fraction: undefined, over: false };
	if (elapsed > estimate)
		return {
			text: `${formatClock(elapsed)} · longer than last time`,
			fraction: 1,
			over: true,
		};
	return {
		text: `${formatClock(elapsed)} of ~${formatClock(estimate)}`,
		fraction: Math.min(1, elapsed / estimate),
		over: false,
	};
}

// ---------------------------------------------------------------------------
// Agentic loop helpers: plans, retries, compaction, clarifications, history.

const PLAN_STATUSES = new Set(["pending", "in_progress", "completed"]);

/** Plan items with a known status, and how far along they are. */
export function planProgress(items = []) {
	const list = (Array.isArray(items) ? items : [])
		.filter((item) => item && typeof item.text === "string" && item.text)
		.map((item, index) => ({
			id: String(item.id ?? index),
			text: item.text,
			status: PLAN_STATUSES.has(item.status) ? item.status : "pending",
		}));
	const done = list.filter((item) => item.status === "completed").length;
	const current = list.find((item) => item.status === "in_progress");
	return {
		items: list,
		done,
		total: list.length,
		current,
		label: list.length
			? `${done.toLocaleString("en-US")} of ${list.length.toLocaleString("en-US")} done`
			: "No steps yet",
		complete: list.length > 0 && done === list.length,
	};
}

const RETRY_REASONS = {
	rate_limited: (provider) => `Rate limited by ${provider}`,
	server_error: (provider) => `${provider} had a server error`,
	network: (provider) => `Couldn't reach ${provider}`,
	timeout: (provider) => `${provider} took too long to answer`,
};

/** "Rate limited by Databricks · retrying in 0:12 (attempt 2 of 5)" for a
 * provider retry notice; undefined when the notice carries no retry data. */
export function retryNoticeText(event = {}, now = Date.now()) {
	const reason = RETRY_REASONS[event.reason] ? event.reason : undefined;
	const retryAfterMs = Number(event.retryAfterMs);
	if (!reason && !Number.isFinite(retryAfterMs)) return undefined;
	const named =
		typeof event.provider === "string" && event.provider.trim()
			? event.provider.trim()
			: /databricks/i.test(String(event.message || ""))
				? "Databricks"
				: "the model provider";
	const subject = (RETRY_REASONS[reason] || RETRY_REASONS.server_error)(named);
	const headline = subject[0].toUpperCase() + subject.slice(1);
	const deadline = Number(event.retryAt);
	const remaining = Number.isFinite(deadline)
		? Math.max(0, deadline - now)
		: Number.isFinite(retryAfterMs)
			? Math.max(0, retryAfterMs)
			: undefined;
	const attempt = Number(event.attempt);
	const maxAttempts = Number(event.maxAttempts);
	const attempts =
		Number.isFinite(attempt) && attempt > 0
			? Number.isFinite(maxAttempts) && maxAttempts > 0
				? ` (attempt ${attempt} of ${maxAttempts})`
				: ` (attempt ${attempt})`
			: "";
	const when =
		remaining === undefined
			? "retrying"
			: remaining < 1000
				? "retrying now"
				: `retrying in ${formatClock(remaining)}`;
	return `${headline} · ${when}${attempts}`;
}

/** Divider copy for a context compaction notice. */
export function compactionLabel(event = {}) {
	const before = Number(event.beforeTokens);
	const after = Number(event.afterTokens ?? event.estimatedTokens);
	const compact = (value) =>
		value >= 1000
			? `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k`
			: String(Math.round(value));
	if (Number.isFinite(before) && Number.isFinite(after) && before > 0)
		return `Context compacted · messages ${compact(before)} → ${compact(after)} tokens`;
	if (Number.isFinite(after) && after > 0)
		return `Context compacted · ${compact(after)} tokens of messages kept`;
	return "Context compacted";
}

/** Normalized questions of a clarification request: the multi-question
 * `questions` list when present, otherwise the single legacy question. */
export function clarificationQuestions(event = {}) {
	if (Array.isArray(event.questions) && event.questions.length) {
		return event.questions
			.filter((item) => item && typeof item.question === "string")
			.map((item, index) => ({
				id: String(item.id ?? `q${index + 1}`),
				header: typeof item.header === "string" ? item.header : "",
				question: item.question,
				multiSelect: Boolean(item.multiSelect),
				recommended:
					typeof item.recommended === "string" ? item.recommended : "",
				options: (Array.isArray(item.options) ? item.options : [])
					.map((option) =>
						typeof option === "string"
							? { label: option, description: "" }
							: {
									label: String(option?.label ?? ""),
									description: String(option?.description ?? ""),
								},
					)
					.filter((option) => option.label),
			}));
	}
	return [
		{
			id: "answer",
			header: "",
			question: String(event.question || ""),
			multiSelect: false,
			recommended: String(event.recommendedOption || ""),
			options: (event.options || []).map((label) => ({
				label: String(label),
				description: "",
			})),
		},
	];
}

/** One readable line per answered question, for the legacy `answer` field. */
export function summarizeClarificationAnswers(questions = [], answers = {}) {
	const lines = [];
	for (const question of questions) {
		const value = answers[question.id];
		const text = Array.isArray(value) ? value.join(", ") : String(value ?? "");
		if (!text.trim()) continue;
		lines.push(
			questions.length > 1
				? `${question.header || question.question}: ${text}`
				: text,
		);
	}
	return lines.join("\n").slice(0, 4000);
}

function lineCount(text = "") {
	const value = String(text);
	if (!value) return 0;
	return value.replace(/\n$/, "").split("\n").length;
}

function unifiedFromReplacement(path, search = "", replace = "") {
	const removed = String(search)
		.replace(/\n$/, "")
		.split("\n")
		.map((line) => `-${line}`);
	const added = String(replace)
		.replace(/\n$/, "")
		.split("\n")
		.map((line) => `+${line}`);
	return [
		`--- a/${path}`,
		`+++ b/${path}`,
		`@@ -1,${removed.length} +1,${added.length} @@`,
		...(search ? removed : []),
		...(replace ? added : []),
	].join("\n");
}

function countPatch(patch = "") {
	let added = 0;
	let deleted = 0;
	for (const line of String(patch).split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) added += 1;
		else if (line.startsWith("-")) deleted += 1;
	}
	return { added, deleted };
}

/** File changes a persisted edit tool call made, rebuilt from its own
 * arguments so a reopened chat can show its change summary again. */
export function editFilesFromToolRequest(request = {}) {
	const args =
		request.arguments && typeof request.arguments === "object"
			? request.arguments
			: request;
	const one = (kind, edit) => {
		const path = typeof edit.path === "string" ? edit.path : "";
		if (!path) return undefined;
		if (kind === "writeFile" || kind === "write") {
			const content = String(edit.content ?? "");
			return {
				path,
				added: lineCount(content),
				deleted: 0,
				unified: "",
				created: true,
			};
		}
		if (kind === "applyPatch" || kind === "patch") {
			const patch = String(edit.patch ?? "");
			return { path, ...countPatch(patch), unified: patch };
		}
		if (kind === "searchReplace") {
			const search = String(edit.search ?? "");
			const replace = String(edit.replace ?? "");
			return {
				path,
				added: replace ? lineCount(replace) : 0,
				deleted: lineCount(search),
				unified: unifiedFromReplacement(path, search, replace),
			};
		}
		return undefined;
	};
	if (request.tool === "editBatch") {
		return (Array.isArray(args.edits) ? args.edits : [])
			.map((edit) => one(edit?.kind || "", edit || {}))
			.filter(Boolean);
	}
	const file = one(request.tool, args);
	return file ? [file] : [];
}

/** Deduplicated "always allow" choices, narrowest first, never a bare
 * wildcard on its own. */
export function grantChoices(options = []) {
	const seen = new Set();
	const result = [];
	for (const option of Array.isArray(options) ? options : []) {
		const pattern = String(option?.commandPattern || "").trim();
		if (!pattern || pattern === "*" || seen.has(pattern)) continue;
		seen.add(pattern);
		result.push({
			label: String(option.label || `Always allow ${pattern}`),
			commandPattern: pattern,
		});
	}
	return result;
}

/** The prompt `/init` sends to create or refresh the repository guide. */
export const INIT_PROMPT =
	"Create or refresh AGENTS.md at the repository root so future agents can work here quickly. Inspect the repository first (README, package manifests, build and test scripts, lint config, CI config, directory layout). Then write concise sections: Project overview; Setup; Build, test and lint commands (exact commands); Code layout; Conventions and style; Gotchas. Keep anything accurate that is already in AGENTS.md, fix what is stale, and keep it under about 150 lines. Show me a summary of what changed.";

/** The prompt `/review` falls back to when the daemon has no review RPC. */
export const REVIEW_PROMPT =
	"Review the uncommitted changes in this working tree for correctness bugs, regressions and missing tests. Do not edit files. List each finding with its severity, the file:line it applies to, what is wrong, and the fix. Say so plainly if you find nothing worth changing.";

const LIST_ITEM = /^(\s*)(?:(\d+)([.)])|([-*+•])(?: (\[[ xX]\]))?)( +)(.*)$/;

/**
 * Shift+Enter inside a list: what to insert so the list carries on.
 *
 * `1. one` continues as `2. `, `- a`/`* a`/`+ a`/`• a` as the same bullet,
 * `- [x] a` as `- [ ] `, with the line's indentation kept. On an empty item
 * the marker is removed instead, ending the list. Returns undefined when the
 * caret is not on a list item (so the keypress is an ordinary newline).
 *
 * `text` is the whole value, `caret` a collapsed caret position. The result
 * says which range to replace and with what.
 */
export function continueList(text, caret) {
	const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
	const lineEnd = text.indexOf("\n", caret);
	const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
	const match = LIST_ITEM.exec(line);
	if (!match) return undefined;
	const [, indent, number, delimiter, bullet, task, spaces, content] = match;
	const markerLength = line.length - content.length;
	// The caret must sit after the marker for this to be a list continuation.
	if (caret - lineStart < markerLength) return undefined;
	if (!content.trim())
		return { from: lineStart, to: lineStart + line.length, insert: indent };
	const marker =
		number !== undefined
			? `${Number(number) + 1}${delimiter}`
			: `${bullet}${task ? " [ ]" : ""}`;
	return { from: caret, to: caret, insert: `\n${indent}${marker}${spaces}` };
}

/**
 * Whether the transcript should keep following the newest text.
 *
 * Moving up always leaves the bottom, even while our own auto-scroll is in
 * flight: during a long stream the auto-scroll is almost always in flight, and
 * ignoring scrolls then made the scrollbar, keys and touch unable to leave.
 * Content growing or shrinking does not move scrollTop up on its own, so it
 * never counts as the reader leaving.
 */
export function nextStickToBottom({
	stick,
	movedUp,
	nearBottom,
	autoScrolling,
}) {
	if (movedUp && !nearBottom) return false;
	if (autoScrolling) return stick;
	return nearBottom;
}

/**
 * Where the still-changing end of a streaming Markdown text begins.
 *
 * Everything before the returned offset is a set of finished blocks (separated
 * by blank lines, outside code fences) that never changes again as more text
 * arrives, so it can be rendered once; only the text from the offset on needs
 * re-rendering per update. A single block, or text that is all one fenced code
 * block, returns 0.
 */
export function stableMarkdownBoundary(text) {
	let inFence = false;
	let pendingNewBlock = false;
	let lastBlockStart = 0;
	let started = false;
	let lineStart = 0;
	while (lineStart <= text.length) {
		let lineEnd = text.indexOf("\n", lineStart);
		if (lineEnd === -1) lineEnd = text.length;
		const line = text.slice(lineStart, lineEnd);
		const fence = /^[ \t]*```/.test(line);
		if (!inFence && line.trim() === "") pendingNewBlock = started;
		else {
			if (pendingNewBlock && !inFence) {
				lastBlockStart = lineStart;
				pendingNewBlock = false;
			}
			started = true;
			if (fence) inFence = !inFence;
		}
		if (lineEnd >= text.length) break;
		lineStart = lineEnd + 1;
	}
	return lastBlockStart;
}

const FINDINGS_HEADING =
	/^(?:what i found|findings?|context|background|summary|overview|analysis|goal|current state|(?:recommended |proposed )?(?:approach|plan)|steps|implementation|critical files|files|out of scope|verification|testing|risks?)\b/i;
const PLAN_HEADING = /\b(?:plan|steps|approach|implementation)\b/i;
const CONTEXT_HEADING = /^(?:context|background|goal|summary|overview)\b/i;

const plainText = (text) =>
	String(text)
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[*_`]/g, "")
		.replace(/\s+/g, " ")
		.trim();

/** A card title for a plan: its first heading that names the change (not a
 * section like Context or Approach), else "Proposed plan". */
export function planHeadline(plan = "") {
	for (const line of String(plan).split("\n")) {
		if (!/^#+\s/.test(line)) continue;
		const text = plainText(line.replace(/^#+\s*/, ""));
		if (!text || FINDINGS_HEADING.test(text)) continue;
		if (/^(?:the )?plan$/i.test(text)) return "Proposed plan";
		return text.length > 90 ? `${text.slice(0, 89)}…` : text;
	}
	return "Proposed plan";
}

/** The top-level numbered steps of a plan, from its approach section when it
 * has one (findings above it are not steps; sub-bullets are detail). */
function planStepLines(plan = "") {
	const lines = String(plan).split("\n");
	const start = lines.findIndex(
		(line) => /^#+\s/.test(line) && PLAN_HEADING.test(line),
	);
	const rest = lines.slice(start < 0 ? 0 : start + 1);
	// Under a plan heading the steps end at the next heading; with none, the
	// steps are whatever is numbered before a closing section.
	const end = rest.findIndex((line) =>
		start < 0
			? /^#+\s/.test(line) &&
				FINDINGS_HEADING.test(plainText(line.replace(/^#+\s*/, "")))
			: /^#+\s/.test(line),
	);
	const section = end < 0 ? rest : rest.slice(0, end);
	const numbered = section.filter((line) => /^\d+[.)]\s+\S/.test(line));
	if (numbered.length) return numbered;
	return section.filter((line) => /^[-*]\s+\S/.test(line));
}

/** How many steps the plan has: its numbered steps, not every sub-bullet and
 * verification line. */
export function planStepCount(plan = "") {
	return planStepLines(plan).length;
}

/** One line per step for the card: the bold lead-in or the first clause. */
export function planOutline(plan = "", limit = 9) {
	return planStepLines(plan)
		.slice(0, limit)
		.map((line) => {
			const body = line.replace(/^\d+[.)]\s+|^[-*]\s+/, "");
			const lead = body.match(/^\*\*([^*]+)\*\*/)?.[1];
			const text = plainText(
				lead ?? body.split(/(?<=[.:;])\s|\s[—–-]\s/)[0],
			).replace(/[;:,.]+$/, "");
			return text.length > 90 ? `${text.slice(0, 89)}…` : text;
		})
		.filter(Boolean);
}

/** The plan's reason in a sentence or two: the first paragraph of its Context
 * section (or of the plan), for the lead line of the card. */
export function planSummary(plan = "", max = 240) {
	const lines = String(plan).split("\n");
	const heading = lines.findIndex(
		(line) =>
			/^#+\s/.test(line) &&
			CONTEXT_HEADING.test(plainText(line.replace(/^#+\s*/, ""))),
	);
	if (heading < 0) return "";
	const paragraph = [];
	for (const line of lines.slice(heading + 1)) {
		if (/^#+\s/.test(line)) {
			if (paragraph.length) break;
			continue;
		}
		if (!line.trim()) {
			if (paragraph.length) break;
			continue;
		}
		if (/^\s*(?:\d+[.)]|[-*>|])\s/.test(line) && !paragraph.length) continue;
		paragraph.push(line.trim());
	}
	const text = plainText(paragraph.join(" "));
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const sentence = cut.match(/^[\s\S]*[.!?](?=\s)/)?.[0];
	return sentence && sentence.length > max / 2 ? sentence : `${cut.trimEnd()}…`;
}

/* ---------- Model list groups ---------- */

const MODEL_GROUPS = [
	"Claude",
	"OpenAI",
	"Google",
	"xAI",
	"Open source",
	"Other",
];
// A gateway or workspace prefix: one in front of a known model family
// (team_claude-opus-5-5), or Databricks' and HitchQuill's own.
const ENDPOINT_PREFIX =
	/^(?:[a-z][a-z0-9_-]*?[_-](?=(?:claude|gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|meta-llama|qwen|mistral|mixtral)(?:[-_.\d]|$))|(?:databricks|hitchquill)[_-](?=[a-z]))/i;

/** The vendor group a model's endpoint name belongs to. */
export function modelGroup(id = "") {
	const name = String(id).toLowerCase().replace(ENDPOINT_PREFIX, "");
	if (
		/gpt-?oss|gemma|llama|qwen|glm|kimi|deepseek|mistral|mixtral|phi-|olmo/.test(
			name,
		)
	)
		return "Open source";
	if (/claude|anthropic/.test(name)) return "Claude";
	if (/gpt|openai|codex|(^|[-_])o[1-9]([-_]|$)/.test(name)) return "OpenAI";
	if (/gemini/.test(name)) return "Google";
	if (/grok/.test(name)) return "xAI";
	return "Other";
}

/** Name part (no version numbers) and version numbers of a model id:
 * "databricks-claude-opus-5-5" is {name: "claude-opus", version: [5, 5]}. */
function modelParts(id = "") {
	const stripped = String(id).toLowerCase().replace(ENDPOINT_PREFIX, "");
	const version = (stripped.match(/\d+/g) ?? []).map(Number);
	const name = stripped
		.replace(/\d+/g, " ")
		.replace(/[^a-z]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return { name, version };
}

/** By name, then newest version first. */
export function compareModels(a, b) {
	const left = modelParts(a.id);
	const right = modelParts(b.id);
	if (left.name !== right.name) return left.name < right.name ? -1 : 1;
	const length = Math.max(left.version.length, right.version.length);
	for (let index = 0; index < length; index++) {
		const difference = (right.version[index] ?? 0) - (left.version[index] ?? 0);
		if (difference) return difference;
	}
	return String(a.id).localeCompare(String(b.id));
}

/** How much one endpoint of a model is preferred over another serving the
 * same model: Databricks' own endpoint, then one whose effort levels are
 * known, then the shortest name. Higher wins. */
function endpointRank(item) {
	const id = String(item.id ?? "");
	return (
		(/^databricks[-_]/i.test(id) ? 4 : 0) +
		(Array.isArray(item.efforts) && item.efforts.length ? 2 : 0) +
		1 / (1 + id.length)
	);
}

/**
 * One row a model. A workspace often serves one model under several
 * endpoints (its own, and a team's: "databricks-claude-opus-5-5",
 * "general_use_claude-opus-5-5"), which all read "Opus 5.5". The preferred
 * endpoint stays, with the others in `aliases`; `current` (the chat's
 * model) keeps its own endpoint so a chat never changes model by itself.
 */
export function uniqueModels(items = [], current = "") {
	const byName = new Map();
	for (const item of items) {
		const name = item.id === "auto" ? "auto" : modelDisplayName(item.id);
		const key = name && name !== item.id ? name.toLowerCase() : item.id;
		const list = byName.get(key) ?? [];
		list.push(item);
		byName.set(key, list);
	}
	const kept = [];
	for (const list of byName.values()) {
		const best =
			list.find((item) => item.id === current) ??
			[...list].sort((a, b) => endpointRank(b) - endpointRank(a))[0];
		const aliases = list.filter((item) => item !== best).map((item) => item.id);
		kept.push(aliases.length ? { ...best, aliases } : best);
	}
	return kept;
}

/** Items split into vendor groups, sorted, one row a model (`uniqueModels`);
 * "auto" stays outside any group. */
export function groupModels(items = [], current = "") {
	items = uniqueModels(items, current);
	const top = items.filter((item) => item.id === "auto");
	const grouped = new Map();
	for (const item of items) {
		if (item.id === "auto") continue;
		const group = modelGroup(item.id);
		if (!grouped.has(group)) grouped.set(group, []);
		grouped.get(group).push(item);
	}
	return {
		top,
		groups: MODEL_GROUPS.filter((group) => grouped.has(group)).map((group) => ({
			group,
			items: grouped.get(group).sort(compareModels),
		})),
	};
}

/** Dollar amounts the way a chat shows them: cents, and "<$0.01" for crumbs. */
export function formatChatUsd(value) {
	const amount = Number(value);
	if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
	if (amount < 0.01) return "<$0.01";
	return `$${amount.toFixed(2)}`;
}

/**
 * What the context popover says about a chat's cost: spend against its limit
 * (with a level for colouring), how much input came from the cache, and the
 * unplanned cache rebuilds with their estimated extra cost. Null when the
 * chat has no cost yet.
 */
/** The part of a chat's spend that is still being worked on, so a total that
 * is a moment ahead of the Library's reads as that and not as a mismatch. */
function runningNote(cost) {
	const running = Number(cost?.runningUsd);
	return running > 0
		? ` (includes ${formatChatUsd(running)} for the run in progress)`
		: "";
}

export function chatCostLines(cost) {
	if (!cost || !(cost.calls > 0 || cost.spentUsd > 0)) return null;
	const limit = Number(cost.budgetUsd) > 0 ? Number(cost.budgetUsd) : 0;
	const ratio = limit ? cost.spentUsd / limit : null;
	const level =
		ratio === null ? "ok" : ratio >= 1 ? "over" : ratio >= 0.8 ? "warn" : "ok";
	const approx = cost.approximate ? "about " : "";
	return {
		level,
		percent: ratio === null ? null : Math.min(100, Math.round(ratio * 100)),
		spend:
			(limit
				? `${approx}${formatChatUsd(cost.spentUsd)} of ${formatChatUsd(limit)} limit`
				: `${approx}${formatChatUsd(cost.spentUsd)} spent`) + runningNote(cost),
		cache:
			typeof cost.cacheHitRate === "number"
				? `${Math.round(cost.cacheHitRate * 100)}% of input read from cache`
				: null,
		subagents:
			cost.subagentUsd > 0
				? `Sub-agents: ${formatChatUsd(cost.subagentUsd)} of that${
						cost.subagentCalls
							? ` (${cost.subagentCalls} ${cost.subagentCalls === 1 ? "call" : "calls"})`
							: ""
					}`
				: null,
		orchestration:
			cost.orchestrationUsd > 0
				? `This orchestration in all: ${formatChatUsd(cost.orchestrationUsd)}, ${formatChatUsd(cost.orchestrationStepsUsd || 0)} of it in ${cost.orchestrationSteps} ${cost.orchestrationSteps === 1 ? "step" : "steps"}`
				: null,
		breaks: cost.cacheBreaks
			? `Cache rebuilt ${cost.cacheBreaks} ${cost.cacheBreaks === 1 ? "time" : "times"} without a plan${
					cost.breakCostUsd >= 0.01
						? `, about ${formatChatUsd(cost.breakCostUsd)} extra`
						: ""
				}`
			: null,
	};
}

/**
 * The business version of the cost block: spend, the limit, and at most one
 * plain sentence once the conversation is long. No tokens, cache or compaction
 * wording; those stay behind "Show detail". `contextPercent` is how full the
 * chat's context window is (0-100).
 */
export function plainChatCost(cost, contextPercent) {
	const limit = Number(cost?.budgetUsd) > 0 ? Number(cost.budgetUsd) : 0;
	const spentUsd = Number(cost?.spentUsd) || 0;
	const has = Boolean(cost && (cost.calls > 0 || spentUsd > 0));
	const ratio = limit ? spentUsd / limit : null;
	const approx = cost?.approximate ? "about " : "";
	const long = Number(contextPercent) >= 50;
	return {
		level:
			ratio === null
				? "ok"
				: ratio >= 1
					? "over"
					: ratio >= 0.8
						? "warn"
						: "ok",
		percent: ratio === null ? null : Math.min(100, Math.round(ratio * 100)),
		spend: !has
			? "Nothing spent yet."
			: limit
				? `${approx}${formatChatUsd(spentUsd)} of ${formatChatUsd(limit)} limit`
				: `${approx}${formatChatUsd(spentUsd)} spent`,
		longChat: long
			? "This chat is getting long, so starting a new chat for a new topic will cost less."
			: null,
	};
}

/** What the context ring says for a business user: how full the chat is, in
 * plain words, never a token count. */
export function plainContextRingText(percent) {
	const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
	return value >= 90
		? "This chat is almost full. Start a new chat for a new topic."
		: `This chat is ${value}% full.`;
}

/** What to send the extension for the limit field: a number, or null to
 * follow the workspace default. Returns undefined for input to ignore. */
export function parseChatBudgetInput(text) {
	const trimmed = String(text ?? "")
		.trim()
		.replace(/^\$/, "");
	if (trimmed === "") return null;
	const value = Number(trimmed);
	return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * True for files the agent writes only as scratch or as HitchQuill's own state:
 * anything inside a `.hitchquill` folder (the workspace's or `~/.hitchquill`, such as
 * request bodies in `.hitchquill/tmp` or MEMORY.md) and the operating system's
 * temporary folders. They are not changes to the user's work, so they stay out
 * of "Edited N files", the Changes list and the Files list (and clicking one
 * only ever failed: they are ignored by git).
 */
export function isAgentScratchPath(path) {
	if (typeof path !== "string" || !path) return false;
	const normal = path.replaceAll("\\", "/");
	return (
		/(^|\/)\.hitchquill(\/|$)/.test(normal) ||
		/^(\/private)?\/(tmp|var\/folders)\//.test(normal)
	);
}

/**
 * A sub-agent reports "Running x" when it starts a step and "Finished x" (or
 * "Reading p" then "Read p") when it ends, plus a "Thinking" line between
 * steps. Shown as they come, one action is two rows and a long run is a wall
 * of repeats. Merge each start with its finish into one row (at the place it
 * started, so parallel calls stay in order), drop an exact repeat, and keep
 * only the latest of a run of thinking lines.
 */
export function condenseSubagentSteps(entries = []) {
	const thinking = (entry) =>
		entry.kind === "thinking" || entry.thinking === true;
	const text = (entry) => String(entry?.message ?? "");
	const out = [];
	for (const entry of entries) {
		const previous = out.at(-1);
		if (thinking(entry)) {
			if (previous && thinking(previous)) out[out.length - 1] = entry;
			else out.push(entry);
			continue;
		}
		const message = text(entry);
		if (previous && !thinking(previous) && text(previous) === message) {
			out[out.length - 1] = entry;
			continue;
		}
		const finished = message
			.split("::")[0]
			.match(/^Finished ([\s\S]+)$/)?.[1]
			?.trim();
		const read = message.match(/^Read ([\s\S]+)$/)?.[1]?.trim();
		if (finished || read) {
			let start = -1;
			for (let index = out.length - 1; index >= 0; index--) {
				const candidate = out[index];
				if (thinking(candidate)) continue;
				const other = text(candidate);
				if (
					(finished &&
						other.match(/^Running ([\s\S]+)$/)?.[1]?.trim() === finished) ||
					(read && other.match(/^Reading ([\s\S]+)$/)?.[1]?.trim() === read)
				) {
					start = index;
					break;
				}
			}
			if (start >= 0) {
				out[start] = entry;
				continue;
			}
		}
		out.push(entry);
	}
	return out;
}

/** A long absolute path shown as "…/last/three/parts"; short ones stay whole. */
export function shortenPaths(text, max = 56) {
	return String(text ?? "").replace(
		/(?<=^|[\s("'`])\/(?:[^\s"'`),;]+\/)+[^\s"'`),;]+/g,
		(path) =>
			path.length <= max
				? path
				: `…/${path.split("/").filter(Boolean).slice(-3).join("/")}`,
	);
}

/** "8 reads", "3 commands", "2 searches" from a sub-agent's merged steps. */
export function subagentStepCounts(steps = []) {
	let reads = 0;
	let commands = 0;
	let searches = 0;
	for (const step of steps) {
		if (step.kind === "thinking" || step.thinking === true) continue;
		const message = String(step.message ?? "");
		if (/^(?:Read|Reading)\b/.test(message)) reads++;
		else if (/^(?:Running|Ran|Finished run)\b/.test(message)) commands++;
		else if (
			/^(?:grepSearch|Searched|Searching|Finished (?:grep|search))/i.test(
				message,
			)
		)
			searches++;
	}
	return [
		reads ? `${reads} read${reads === 1 ? "" : "s"}` : "",
		commands ? `${commands} command${commands === 1 ? "" : "s"}` : "",
		searches ? `${searches} search${searches === 1 ? "" : "es"}` : "",
	].filter(Boolean);
}

/** A step that reports a failure, for the red row. */
export function isFailedStep(step) {
	if (step.kind === "thinking" || step.thinking === true) return false;
	const head = String(step.message ?? "").split("::")[0];
	return /^(?:Failed|Error)\b|\bfailed\b|\bexit(?:ed)? (?:code )?[1-9]/i.test(
		head,
	);
}

const IRREGULAR_PAST = {
	ran: "Running",
	built: "Building",
	made: "Making",
	wrote: "Writing",
	read: "Reading",
	got: "Getting",
	took: "Taking",
	began: "Beginning",
	set: "Setting",
	put: "Putting",
	kept: "Keeping",
	brought: "Bringing",
	found: "Finding",
	spun: "Spinning",
};

/** The past-tense verb a step description starts with ("Ran", "Checked",
 * "Verified"), or undefined. */
function pastVerb(text) {
	const word = /^([A-Za-z]+)\b/.exec(text)?.[1];
	if (!word) return undefined;
	const lower = word.toLowerCase();
	if (IRREGULAR_PAST[lower]) return { word, present: IRREGULAR_PAST[lower] };
	if (lower.length > 4 && lower.endsWith("ied"))
		return { word, present: `${word.slice(0, -3)}ying` };
	if (lower.length > 3 && lower.endsWith("ed") && !lower.endsWith("eed"))
		return { word, present: `${word.slice(0, -2)}ing` };
	return undefined;
}

/** What a step description is about, without its verb: "Ran the V3 test
 * suite" → "the V3 test suite". */
export function describedSubject(text) {
	const value = String(text || "")
		.trim()
		.replace(/[.\s]+$/, "");
	const verb = pastVerb(value);
	// "Waited for the deploy" → "the deploy", not "for the deploy".
	return verb
		? value
				.slice(verb.word.length)
				.trim()
				.replace(/^(?:for|on|until)\s+/i, "")
		: value;
}
