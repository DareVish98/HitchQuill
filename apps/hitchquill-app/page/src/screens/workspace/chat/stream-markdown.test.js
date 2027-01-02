import { renderMarkdown, stableMarkdownBoundary } from "@media/chat-ui.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamMarkdown } from "./transcript.js";

/** Enough of an element to hold what is drawn. */
const element = () => ({
	innerHTML: "",
	children: [],
	insertAdjacentHTML(_where, html) {
		this.innerHTML += html;
	},
	replaceChildren(...children) {
		this.children = children;
	},
});

const ANSWER = `# Title

A paragraph with **bold** text.
It goes on.

- one
- two

\`\`\`ts
const a = 1;

const b = 2;
\`\`\`

    \`\`\`sh
ls
    \`\`\`


Last words.`;

describe("an answer drawn as it streams", () => {
	beforeEach(() => vi.stubGlobal("document", { createElement: element }));
	afterEach(() => vi.unstubAllGlobals());

	it("shows, at every length, its finished blocks and its open one", () => {
		const stream = { content: element() };
		for (let length = 1; length <= ANSWER.length; length++) {
			const text = ANSWER.slice(0, length);
			streamMarkdown(stream, text);
			// Looking on from the last block finds what looking from the top does.
			const boundary = stableMarkdownBoundary(text);
			expect(stream.drawn).toBe(boundary);
			expect(stream.live.innerHTML).toBe(renderMarkdown(text.slice(boundary)));
		}
		expect(stream.stable.innerHTML).toContain("<strong>bold</strong>");
		expect(stream.stable.innerHTML.match(/class="code-block"/g)).toHaveLength(
			2,
		);
		expect(stream.live.innerHTML).toContain("Last words.");
	});
});
