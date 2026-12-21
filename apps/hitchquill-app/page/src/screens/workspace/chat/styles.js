// The chat's look is HitchQuill Code's own (its chat.css, with the shared
// tokens, diff and budget styles), not a copy. Those sheets are written for a
// page of their own (they style `body` and `html`), so the chat draws in a
// shadow root and their page rules become rules for that root's host.
import budgetCss from "@media/budget.css" with { type: "text" };
import chatCss from "@media/chat.css" with { type: "text" };
import diffCss from "@media/diff-render.css" with { type: "text" };
import tokensCss from "@media/tokens.css" with { type: "text" };
import appCss from "./chat.css" with { type: "text" };

/** A stylesheet written for a whole page, made to apply inside a shadow root.
 * @param {string} css */
export function forShadowRoot(css) {
	return css
		.replace(/(^|\n)(\s*)html,\s*\n?\s*body(?=\s*[{,])/g, "$1$2:host")
		.replace(/(^|\n)(\s*)body\[([^\]]+)\]/g, "$1$2:host([$3])")
		.replace(/(^|\n)(\s*)body\.([\w-]+)/g, "$1$2:host-context(.$3)")
		.replace(/(^|\n)(\s*)(?:body|html|:root)(?=\s*[{,])/g, "$1$2:host");
}

/** @type {CSSStyleSheet | undefined} */
let sheet;

/** One sheet for every chat view, built the first time one opens. */
export function chatStyles() {
	if (!sheet) {
		sheet = new CSSStyleSheet();
		sheet.replaceSync(
			[tokensCss, chatCss, diffCss, budgetCss, appCss]
				.map(forShadowRoot)
				.join("\n"),
		);
	}
	return sheet;
}
